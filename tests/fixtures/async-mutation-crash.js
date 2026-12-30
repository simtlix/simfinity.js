import { GraphQLID, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { postgresPlugin } from '@simtlix/simfinity-postgres';
import { createSQLAdapter } from '../../packages/sql/src/adapter.js';

// Start a fresh runtime for every writer and every cold status read.
const [, , engine, namespace, stage, lookup] = process.argv;
const pool = engine === 'postgres' && new pg.Pool({ connectionString: process.env.SIMFINITY_POSTGRES_URI });
const adapter = pool
  ? createSQLAdapter(postgresPlugin({ pool, schema: namespace }))
  : createMongoAdapter({ referentialIntegrity: 'transactional' });
let jobId;
let saved = 0;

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
    if (saved && stage === 'before commit') stop(attempt);
    return value;
  }, model);
  if (saved && stage === 'after commit') stop();
  return result;
};

const run = async () => {
  if (!pool) await mongoose.connect(process.env.SIMFINITY_MONGODB_URI, { dbName: namespace });
  const runtime = createRuntime(adapter);
  const Item = new GraphQLObjectType({
    name: 'Item', fields: { id: { type: GraphQLID }, title: { type: GraphQLString } },
  });
  runtime.connect(null, Item, 'item', 'items', { onSaved() { saved++; } });
  const schema = runtime.createSchema(undefined, undefined, undefined, {
    asyncMutations: {
      namespace,
      owner: (ctx) => ({ actorId: ctx.id, workspaceId: 'workspace' }),
      context: (owner) => ({ id: owner.actorId }),
    },
  });
  auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  await adapter.initialize(pool && lookup ? { mode: 'validate' } : undefined);
  const request = async (source, variableValues) => {
    const { data, errors } = await graphql({ schema, source, variableValues, contextValue: { id: 'owner' } });
    if (errors) throw errors[0];
    return data;
  };
  if (lookup) {
    const query = `query($id: ID!) {
      mutationJob(jobId: $id) { jobId status total committed errorCode }
      items { title }
    }`;
    const first = await request(query, { id: lookup });
    const second = await request(query, { id: lookup });
    process.send({ first, second, saved });
    return;
  }
  const handle = await request('mutation { additemAsync(input: { title: "once" }) { jobId } }');
  jobId = handle.additemAsync.jobId;
  if (stage === 'before execution') stop();
  // The mutation must reach the requested point before we can release the connection.
  await new Promise(() => {});
};

run().catch((error) => process.send({ error: error.stack })).finally(() => (
  pool ? pool.end() : mongoose.disconnect()
));
