import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { GraphQLID, GraphQLInt, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { createPostgres } from '@simtlix/simfinity-postgres';

const mongo = process.env.SIMFINITY_MONGODB_URI;
const postgres = process.env.SIMFINITY_POSTGRES_URI;

// Each worker has its own runtime, controller and database connection.
const cluster = async (engine, size, body) => {
  const namespace = 'conflict_' + randomUUID().replaceAll('-', '');
  const servers = [];
  const connections = [];
  const stop = [];
  let claimed = false;
  try {
    for (let i = 0; i < size; i++) {
      const pool = engine === 'postgres' && new pg.Pool({ connectionString: postgres });
      const db = !pool && await mongoose.createConnection(mongo, { dbName: namespace, autoCreate: false }).asPromise();
      connections.push({ pool, db });
      const adapter = !pool && createMongoAdapter({ referentialIntegrity: 'transactional' });
      const api = pool ? createPostgres({ pool, schema: namespace }) : createRuntime(adapter);
      const Group = new GraphQLObjectType({
        name: 'Group', fields: { id: { type: GraphQLID }, count: { type: GraphQLInt } },
      });
      const Item = new GraphQLObjectType({
        name: 'Item', extensions: { concurrency: { mode: 'optimistic' } },
        fields: {
          id: { type: GraphQLID }, title: { type: GraphQLString },
          group: { type: Group, extensions: { relation: { connectionField: 'group' } } },
        },
      });
      const groups = db ? db.model('Group', new mongoose.Schema({ count: Number })) : null;
      const items = db ? db.model('Item', new mongoose.Schema({
        title: String, version: Number, group: mongoose.Schema.Types.ObjectId,
      })) : null;
      if (db && !i) await Promise.all([groups.createCollection(), items.createCollection()]);
      api.connect(groups, Group, 'group', 'groups');
      api.connect(items, Item, 'item', 'items', {
        async onSaved(record, args, session) {
          if (!record.group) return;
          // MongoDB already holds the shared reference guard. In PostgreSQL
          // force competing writes by maintaining a transactional counter.
          if (pool) {
            const model = api.getModel(Group);
            const { count } = await model.findById(record.group, { session });
            await model.update(record.group, { count: count + 1 }, { session });
          }
          await sleep(45);
        },
      });
      const schema = api.createSchema(null, null, null, {
        transaction: { types: [Item] },
        asyncMutations: {
          namespace, bestEffort: true, ownerKey: context => context.owner,
          context(owner) {
            claimed = true;
            return { owner };
          },
          distributed: { revision: 'v1', key: Buffer.alloc(32, 1) }, onError() {},
        },
      });
      auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
      if (pool) await api.initializeDatabase({ mode: i ? 'validate' : 'create' });
      else await adapter.initialize();
      const run = async (source, variableValues) => {
        const { data, errors } = await graphql({ schema, source, variableValues, contextValue: { owner: 'owner' } });
        if (errors) throw errors[0];
        return data;
      };
      servers.push({ run, items, start: () => stop.push(api.startMutationWorker(schema, { pollMs: 20 })) });
    }
    const [{ run, items }] = servers;
    const read = async id => (await run(`query($id: ID!) {
      mutationJob(jobId: $id) { status processed committed }
    }`, { id })).mutationJob;
    const settle = async (id, count) => {
      await expect.poll(async () => (await read(id)).processed, { interval: 100, timeout: 40000 }).toBe(count);
      return (await run(`query($id: ID!) {
        mutationJob(jobId: $id) { status committed results { operationIndex committed errorCode id version } }
      }`, { id })).mutationJob;
    };
    const start = async () => {
      servers.forEach(server => server.start());
      // A short claim can be deferred between two polls. Wait for the first
      // authority lookup instead of trying to sample that transient status.
      await expect.poll(() => claimed, { timeout: 5000 }).toBe(true);
    };
    await body({ ...connections[0], run, read, settle, items, namespace, start });
  } finally {
    try {
      await Promise.all(stop.map(drain => drain()));
      const [host] = connections;
      if (host?.pool) await host.pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
      else await host?.db.dropDatabase();
    } finally {
      await Promise.all(connections.map(({ pool, db }) => pool ? pool.end() : db.close()));
    }
  }
};

describe.each([['mongodb', mongo], ['postgres', postgres]])('distributed write conflicts on %s', (engine, uri) => {
  it.skipIf(!uri)('keeps a valid operation unsettled while an abandoned write holds its record', () =>
    cluster(engine, 1, async ({ run, pool, db, namespace, items, start, read, settle }) => {
      const { additem: { id } } = await run('mutation { additem(input: { title: "before" }) { id } }');
      const client = pool ? await pool.connect() : await db.startSession();
      let jobId;
      try {
        if (pool) {
          await client.query('BEGIN');
          await client.query(`UPDATE "${namespace}"."Item" SET title = 'abandoned' WHERE id = $1`, [id]);
        } else {
          client.startTransaction();
          await items.updateOne({ _id: id }, { $set: { title: 'abandoned' } }, { session: client });
        }
        const data = await run(`mutation($id: ID!) { transactionAsync(bestEffort: true, operations: [
          { updateitem: { id: $id, title: "after", version: 1 } }
        ]) { jobId } }`, { id });
        jobId = data.transactionAsync.jobId;
        await start();
        await sleep(2500);
        expect(await read(jobId)).toMatchObject({ processed: 0, committed: 0 });
      } finally {
        if (pool) {
          try { await client.query('ROLLBACK'); } finally { client.release(); }
        } else await client.endSession();
      }
      expect(await settle(jobId, 1)).toEqual({
        status: 'SUCCEEDED', committed: 1,
        results: [{ operationIndex: 0, committed: true, errorCode: null, id, version: 2 }],
      });
      expect((await run('query($id: ID!) { item(id: $id) { title version } }', { id })).item)
        .toEqual({ title: 'after', version: 2 });
    }), 60000);

  it.skipIf(!uri)('commits all independent inserts contending for the same parent', () =>
    cluster(engine, 6, async ({ run, start, settle }) => {
      const { addgroup: { id: groupId } } = await run('mutation { addgroup(input: { count: 0 }) { id } }');
      const titles = Array.from({ length: 40 }, (_, i) => `row ${i}`);
      const entries = titles.map(title => `{ additem: { title: "${title}", group: { id: $id } } }`);
      const { transactionAsync } = await run(`mutation($id: String!) {
        transactionAsync(bestEffort: true, operations: [${entries.join(',')}]) { jobId }
      }`, { id: groupId });
      await start();
      const job = await settle(transactionAsync.jobId, titles.length);
      expect(job.results.filter(result => result.errorCode)).toEqual([]);
      expect(job).toMatchObject({ status: 'SUCCEEDED', committed: titles.length });
      const { items, group } = await run(`query($id: ID!) {
        items(pagination: { page: 1, size: 100 }) { id title version }
        group(id: $id) { count }
      }`, { id: groupId });
      expect(items).toHaveLength(titles.length);
      const byTitle = new Map(items.map(item => [item.title, item]));
      for (const [operationIndex, title] of titles.entries()) {
        const row = byTitle.get(title);
        expect(row).toMatchObject({ version: 1, id: expect.any(String) });
        expect(job.results[operationIndex]).toEqual({ operationIndex, id: row.id, version: 1, errorCode: null, committed: true });
      }
      if (engine === 'postgres') expect(group.count).toBe(titles.length);
    }), 60000);
});
