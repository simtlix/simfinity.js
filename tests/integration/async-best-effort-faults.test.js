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

describe.each([['mongodb', mongo], ['postgres', postgres]])('best-effort receipt failures on %s', (engine, uri) => {
  test.skipIf(!uri).each([
    ['loses the first commit reply', 1],
    ['loses the last commit reply', 3],
    ['cannot persist the second operation failure', null],
  ])('keeps the confirmed prefix when the executor %s', async (_, lostReply) => {
    const namespace = 'batch_' + randomUUID().replaceAll('-', '');
    const pool = engine === 'postgres' && new pg.Pool({ connectionString: uri });
    const connection = !pool && await mongoose.createConnection(uri, { dbName: namespace }).asPromise();
    try {
      const adapter = pool
        ? createSQLAdapter(postgresPlugin({ pool, schema: namespace }))
        : createMongoAdapter({ referentialIntegrity: 'transactional' });
      const saved = [];
      const committed = [];
      const reads = [];
      const reports = [];
      let active = 0;
      let lost = false;
      const prepare = adapter.prepare;
      adapter.prepare = (...args) => {
        prepare(...args);
        const jobs = adapter.mutationJobs;
        adapter.mutationJobs = models => {
          const store = jobs(models);
          return { ...store, async get(key) {
            const receipt = await store.get(key);
            if (lost) reads.push({ saved: saved.length, status: receipt?.status });
            return receipt;
          } };
        };
      };
      // Lose only the response, after the real transaction has committed both writes.
      const transact = adapter.withTransaction;
      adapter.withTransaction = async (...args) => {
        const value = await transact(...args);
        if (!args[0] && !lost && saved.length === lostReply) {
          lost = true;
          throw new Error('private commit reply');
        }
        return value;
      };
      const runtime = createRuntime(adapter);
      const Item = new GraphQLObjectType({
        name: 'Item', fields: { id: { type: GraphQLID }, title: { type: GraphQLString } },
      });
      const model = pool ? null : connection.model('Item', new mongoose.Schema({ title: String }));
      runtime.connect(model, Item, 'item', 'items', {
        onSaved(record) {
          saved.push(record.title);
          if (lostReply === null && record.title === 'second') throw new Error('private row failure');
        },
        onSaveCommitted(record) { committed.push(record.title); },
      });
      const schema = runtime.createSchema(null, null, null, {
        transaction: { types: [Item] },
        asyncMutations: {
          namespace, bestEffort: true, ownerKey: ctx => ctx.grant, context: grant => ({ grant }),
          onActiveChange: count => { active = count; },
          onError: summary => reports.push(summary),
        },
      });
      auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
      await model?.createCollection();
      await adapter.initialize();
      if (lostReply === null) {
        // Keep reads available but make the database reject all later checkpoints.
        if (pool) await pool.query(`ALTER TABLE "${namespace}"."__simfinity_mutation_jobs"
          ADD CHECK (job->>'status' IN ('PENDING', 'RUNNING', 'RUNNING:1'))`);
        else await connection.db.createCollection('__simfinity_mutation_jobs', {
          validator: { status: { $in: ['PENDING', 'RUNNING', 'RUNNING:1'] } },
        });
      }
      const grant = randomUUID();
      const key = randomUUID();
      const call = async source => {
        const result = await graphql({ schema, source, contextValue: { grant } });
        expect(result.errors).toBeUndefined();
        return result.data;
      };
      const submit = async () => {
        const { transactionAsync } = await call(`mutation {
          transactionAsync(bestEffort:true, idempotencyKey:"${key}", operations:[
            {additem:{title:"first"}}, {additem:{title:"second"}}, {additem:{title:"third"}}
          ]) { jobId }
        }`);
        await expect.poll(() => active, { timeout: 5000 }).toBe(0);
        return transactionAsync.jobId;
      };
      const jobId = await submit();
      if (lostReply === 1) expect(reads).toContainEqual({ saved: 1, status: 'RUNNING:1' });
      expect(lost).toBe(lostReply !== null);
      const read = () => call(`{
        mutationJob(jobId:"${jobId}") {
          status total processed committed results { operationIndex operation id committed errorCode }
        }
        items { id title }
      }`);
      const titles = lost ? ['first', 'second', 'third'] : ['first'];
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) expect(await submit()).toBe(jobId);
        const { mutationJob, items } = await read();
        expect(items.map(item => item.title).sort()).toEqual(titles);
        expect(mutationJob).toEqual({
          status: lost ? 'SUCCEEDED' : 'UNKNOWN', total: 3, processed: titles.length, committed: titles.length,
          results: titles.map((title, operationIndex) => ({
            operationIndex, operation: 'additem', committed: true, errorCode: null,
            id: items.find(item => item.title === title).id,
          })),
        });
      }
      expect(saved).toEqual(lost ? titles : ['first', 'second']);
      expect(committed).toEqual(titles);
      expect(reports).toEqual(lost ? [] : [
        expect.objectContaining({ jobId, phase: 'persistence', errorCode: 'MUTATION_RECEIPT_UNAVAILABLE' }),
      ]);
      expect(JSON.stringify(reports)).not.toContain('private');
    } finally {
      if (pool) {
        try { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); } finally { await pool.end(); }
      } else {
        try { await connection.dropDatabase(); } finally { await connection.close(); }
      }
    }
  }, 15000);
});
