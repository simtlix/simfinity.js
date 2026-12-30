import { randomUUID } from 'node:crypto';
import { GraphQLID, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { describe, expect, test } from 'vitest';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { postgresPlugin } from '@simtlix/simfinity-postgres';
import { createSQLAdapter } from '../../packages/sql/src/adapter.js';

const mongo = process.env.SIMFINITY_MONGODB_URI;
const postgres = process.env.SIMFINITY_POSTGRES_URI;

describe.each([['mongodb', mongo], ['postgres', postgres]])('receipt failures on %s', (engine, uri) => {
  test.skipIf(!uri).each([
    ['after create', 'SUCCEEDED', 1],
    ['before claim', 'FAILED', 0],
    ['after claim', 'FAILED', 0],
    ['after commit', 'SUCCEEDED', 1],
    ['during execution', 'FAILED', 0],
  ])('recovers by key without replay after failure %s', async (stage, status, committed) => {
    const namespace = 'receipt_' + randomUUID().replaceAll('-', '');
    const pool = engine === 'postgres' && new pg.Pool({ connectionString: uri });
    const connection = !pool && await mongoose.createConnection(uri, { dbName: namespace }).asPromise();
    try {
      const adapter = pool
        ? createSQLAdapter(postgresPlugin({ pool, schema: namespace }))
        : createMongoAdapter({ referentialIntegrity: 'transactional' });
      let jobId;
      let active = 0;
      let saved = 0;
      let failed = false;
      let faults = 0;
      const reports = [];
      const inject = point => {
        if (stage === point && !faults) {
          faults++;
          throw new Error('private driver details');
        }
      };
      // SQL installs the receipt store at prepare time. Keep the actual
      // database operations, including compare-and-set and transaction sessions.
      const prepare = adapter.prepare;
      adapter.prepare = (...args) => {
        prepare(...args);
        const jobs = adapter.mutationJobs;
        adapter.mutationJobs = models => {
          const store = jobs(models);
          return {
            ...store,
            async create(job) {
              const inserted = await store.create(job);
              if (inserted) {
                jobId ??= job.jobId;
                inject('after create');
              }
              return inserted;
            },
            async replace(job, expected, session) {
              if (job.status === 'RUNNING') inject('before claim');
              const changed = await store.replace(job, expected, session);
              if (changed && job.status === 'RUNNING') inject('after claim');
              if (changed && job.status === 'FAILED') failed = true;
              return changed;
            },
          };
        };
      };
      const transact = adapter.withTransaction;
      adapter.withTransaction = async (...args) => {
        const result = await transact(...args);
        if (!args[0] && saved) inject('after commit');
        return result;
      };
      const runtime = createRuntime(adapter);
      const Item = new GraphQLObjectType({
        name: 'Item', fields: { id: { type: GraphQLID }, title: { type: GraphQLString } },
      });
      const model = pool ? null : connection.model('Item', new mongoose.Schema({ title: String }));
      runtime.connect(model, Item, 'item', 'items', { onSaved() { saved++; inject('during execution'); } });
      const schema = runtime.createSchema(null, null, null, {
        asyncMutations: {
          namespace,
          ownerKey: ctx => ctx.grant,
          context: grant => ({ grant }),
          onActiveChange: count => { active = count; },
          onError: summary => reports.push({ ...summary, failed }),
        },
      });
      auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
      await model?.createCollection();
      await adapter.initialize();
      const key = randomUUID();
      const grant = randomUUID();
      const call = source => graphql({ schema, source, contextValue: { grant } });
      const submit = async () => {
        const response = await call(`mutation {
          additemAsync(idempotencyKey: "${key}", input: { title: "once" }) { jobId }
        }`);
        await expect.poll(() => active, { timeout: 5000 }).toBe(0);
        return response;
      };
      const first = await submit();
      expect(jobId).toEqual(expect.any(String));
      expect(faults).toBe(1);
      expect(first).toEqual({ data: { additemAsync: { jobId } } });
      const read = () => call(`{
        mutationJob(jobId: "${jobId}") { jobId status committed }
        items { title }
      }`);
      const before = await read();
      expect(await submit()).toEqual({ data: { additemAsync: { jobId } } });
      expect(await read()).toEqual(before);
      expect(before).toEqual({ data: {
        mutationJob: { jobId, status, committed },
        items: committed ? [{ title: 'once' }] : [],
      } });
      expect(saved).toBe(stage === 'during execution' ? 1 : committed);
      expect(reports.filter(report => report.phase === 'execute')).toEqual(status === 'FAILED'
        ? [expect.objectContaining({ jobId, failed: true })] : []);
      expect(JSON.stringify([first, reports])).not.toContain('private driver details');
    } finally {
      if (pool) {
        try { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); } finally { await pool.end(); }
      } else {
        try { await connection.dropDatabase(); } finally { await connection.close(); }
      }
    }
  }, 15000);
});
