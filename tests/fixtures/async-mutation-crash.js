import { once } from 'node:events';
import { GraphQLID, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { postgresPlugin } from '@simtlix/simfinity-postgres';
import { createSQLAdapter } from '../../packages/sql/src/adapter.js';

// Start a fresh runtime for every writer and every cold status read.
const [, , engine, namespace, boundary, key, originalJobId] = process.argv;
const bestEffort = boundary.startsWith('batch ');
const stage = bestEffort ? boundary.slice('batch '.length) : boundary;
const reader = stage === 'read' || stage === 'live reader';
const pool = engine === 'postgres' && new pg.Pool({ connectionString: process.env.SIMFINITY_POSTGRES_URI });
const adapter = pool
  ? createSQLAdapter(postgresPlugin({ pool, schema: namespace }))
  : createMongoAdapter({ referentialIntegrity: 'transactional' });
let jobId;
let saved = 0;
let atBoundary = false;

const pause = async message => {
  const resumed = once(process, 'message');
  process.send(message);
  await resumed;
};

// The SQL store becomes available only after preparation. Hold the writer
// after the durable insert but before it acknowledges or starts the work.
if (stage === 'live writer') {
  const prepare = adapter.prepare;
  adapter.prepare = (...args) => {
    prepare(...args);
    const jobs = adapter.mutationJobs;
    adapter.mutationJobs = models => {
      const store = jobs(models);
      const create = store.create;
      store.create = async job => {
        const inserted = await create(job);
        await pause({ jobId: job.jobId, saved });
        return inserted;
      };
      return store;
    };
  };
}

// Stop the event loop at the requested boundary until the parent kills us.
// In particular, let no timer or immediate start a pending mutation.
const stop = (attempt) => {
  const mongoSession = !pool && attempt?.id.id.toString('hex');
  process.send({ jobId, saved, mongoSession });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
  throw new Error('Parent never killed the writer');
};

const transact = adapter.withTransaction;
adapter.withTransaction = async (session, body, model) => {
  if (session) return transact(session, body, model);
  const result = await transact(null, async (attempt) => {
    const value = await body(attempt);
    if (atBoundary && stage === 'before commit') stop(attempt);
    return value;
  }, model);
  if (atBoundary && stage === 'after commit') stop();
  return result;
};

const run = async () => {
  if (!pool) await mongoose.connect(process.env.SIMFINITY_MONGODB_URI, { dbName: namespace });
  let drained;
  const idle = new Promise(resolve => { drained = resolve; });
  const runtime = createRuntime(adapter);
  const Item = new GraphQLObjectType({
    name: 'Item', fields: { id: { type: GraphQLID }, title: { type: GraphQLString } },
  });
  runtime.connect(null, Item, 'item', 'items', {
    onSaved(item) {
      saved++;
      atBoundary = !bestEffort || item.title === 'second';
    },
  });
  const schema = runtime.createSchema(undefined, undefined, undefined, {
    ...(bestEffort && { transaction: { types: [Item] } }),
    asyncMutations: {
      ...(bestEffort && { bestEffort: true }),
      namespace,
      onActiveChange: count => { if (!count) drained(); },
      ownerKey: ctx => ctx.id,
      context: id => ({ id }),
    },
  });
  auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  await adapter.initialize(pool && reader ? { mode: 'validate' } : undefined);
  const request = async (source, variableValues) => {
    const { data, errors } = await graphql({ schema, source, variableValues, contextValue: { id: 'owner' } });
    if (errors) throw errors[0];
    return data;
  };
  const submit = async () => {
    if (bestEffort) {
      const handle = await request(`mutation Batch($key: ID!) {
        transactionAsync(bestEffort: true, idempotencyKey: $key, operations: [
          { additem: { title: "first" } }
          { additem: { title: "second" } }
          { additem: { title: "third" } }
        ]) { jobId }
      }`, { key });
      return handle.transactionAsync.jobId;
    }
    const handle = await request(`mutation Add($key: ID!) {
      additemAsync(input: { title: "once" }, idempotencyKey: $key) { jobId }
    }`, { key });
    return handle.additemAsync.jobId;
  };
  jobId = stage === 'read' ? originalJobId : await submit();
  if (reader) {
    const query = `query($id: ID!) {
      mutationJob(jobId: $id) {
        jobId status total committed errorCode
        ${bestEffort ? 'processed results { operationIndex operation committed errorCode id }' : ''}
      }
      ${bestEffort ? 'items(sort: { terms: [{ field: "title", order: ASC }] }) { title id }' : 'items { title }'}
    }`;
    const first = await request(query, { id: jobId });
    await pause({ first, saved });
    // After a crash, obtain the handle again from the original submission.
    if (stage === 'read') jobId = await submit();
    await idle;
    const second = await request(query, { id: jobId });
    process.send({ jobId, second, saved });
    return;
  }
  if (stage === 'live writer') {
    await idle;
    process.send({ jobId, saved });
    return;
  }
  if (stage === 'before execution') stop();
  // The mutation must reach the requested point before we can release the connection.
  await new Promise(() => {});
};

run().catch((error) => process.send({ error: error.stack })).finally(() => (
  pool ? pool.end() : mongoose.disconnect()
));
