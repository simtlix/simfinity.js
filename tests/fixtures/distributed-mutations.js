import { GraphQLID, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { postgresPlugin } from '@simtlix/simfinity-postgres';
import { createSQLAdapter } from '../../packages/sql/src/adapter.js';

const [, , engine, namespace, mode, config] = process.argv;
const variant = config.startsWith('{') ? JSON.parse(config) : config;
const { generation, family = 'independent', rival, changedTitle } = variant;
const pool = engine === 'postgres' && new pg.Pool({ connectionString: process.env.SIMFINITY_POSTGRES_URI });
const adapter = pool
  ? createSQLAdapter(postgresPlugin({ pool, schema: namespace }))
  : createMongoAdapter({ referentialIntegrity: 'transactional' });
const commits = [];
let stop;
let barrier;
let held;
let release;
let offlineUntil;

// Let the other node run against a live, uncommitted write or stop this
// process just before or after its physical commit. Pause only once on retry.
const pause = async (stage, session) => {
  if (!held || barrier !== stage) return;
  barrier = null;
  await new Promise(resolve => {
    release = resolve;
    process.send({ held, mongoSession: !pool && session?.id.id.toString('hex') });
  });
};
const transact = adapter.withTransaction;
adapter.withTransaction = async (session, body, model) => {
  if (session) return transact(session, body, model);
  const result = await transact(null, async attempt => {
    const value = await body(attempt);
    await pause('before', attempt);
    return value;
  }, model);
  await pause('after');
  return result;
};

const run = async () => {
  if (!pool) await mongoose.connect(process.env.SIMFINITY_MONGODB_URI, { dbName: namespace });
  const api = createRuntime(adapter);
  const Item = new GraphQLObjectType({
    name: 'Item',
    extensions: {
      concurrency: { mode: 'optimistic' },
      scope: { find({ args, context }) { if (context.hidden) args.title = { value: 'not-visible' }; } },
    },
    fields: {
      id: { type: GraphQLID }, title: { type: GraphQLString },
      ...(generation && { legacy: { type: GraphQLString, extensions: { readOnly: generation >= 2 } } }),
    },
  });
  api.connect(null, Item, 'item', 'items', {
    async onSaved(record) {
      if (record.title === 'invalid') throw Object.assign(new Error('Private reason'), {
        extensions: { code: 'INVALID_ITEM', status: 400 },
      });
      held = record.title;
      await pause('saved');
    },
    onSaveCommitted(record) { commits.push(record.title); },
  });
  if (variant === 'modified') api.registerCustomQuery('extra', 'A different schema', null, GraphQLString, () => 'ok');
  const schema = api.createSchema(null, null, null, {
    transaction: { types: [Item] },
    asyncMutations: {
      bestEffort: true, namespace,
      distributed: {
        revision: generation ? `v${generation}${rival ? '-alternate' : ''}` : 'v1', key: Buffer.alloc(32, 1),
        ...(generation && { renewal: {
          family, generation,
          contract: ({ input }) => input.title === changedTitle ? 'replacement-option' : 'original-option',
        } }),
      },
      ownerKey: context => context.id,
      async context(id) {
        if (generation === 1 && id === 'stale-grant') {
          held = id;
          await pause('denied');
          return null;
        }
        if (variant === 'outage') {
          offlineUntil ??= Date.now() + 1000;
          if (Date.now() < offlineUntil) throw new Error('Identity service unavailable');
        }
        return { id, allowed: id !== 'revoked' };
      },
      onError() {},
    },
  });
  auth.createAuthPlugin({
    Mutation: { additem: (_, args, context) => context.allowed },
  }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  await adapter.initialize(pool && mode === 'join' ? { mode: 'validate' } : undefined);
  const request = async (source, owner, variableValues, hidden) => {
    const contextValue = { id: owner, allowed: true, hidden };
    const { data, errors } = await graphql({ schema, source, variableValues, contextValue });
    if (errors) throw errors[0];
    return data;
  };
  const handle = async ({ command, owner, titles, key, jobId, pause: stage, leaseMs, hidden }) => {
    if (command === 'activate') {
      await api.activateMutationSchema(schema);
      return { active: true };
    }
    if (command === 'submit') {
      const operations = titles.map(title => ({ additem: typeof title === 'string' ? { title } : title }));
      const data = await request(`mutation Submit($key: ID!, $operations: [TransactionOperation!]!) {
        transactionAsync(bestEffort:true,idempotencyKey:$key,operations:$operations) { jobId }
      }`, owner, { key, operations });
      return data.transactionAsync;
    }
    if (command === 'read') {
      return request(`query Read($value: ID!) {
        mutationJob(${key ? 'idempotencyKey' : 'jobId'}:$value) {
          jobId status total processed committed results { operationIndex id version committed errorCode }
        }
        items { title id }
      }`, owner, { value: key ?? jobId }, hidden);
    }
    if (command === 'work') {
      barrier = stage;
      stop = await api.startMutationWorker(schema, { pollMs: 25, leaseMs });
      if (!stage) return { started: true };
      return; // The barrier sends this command's reply.
    }
    if (command === 'stop') {
      release?.();
      await stop();
      return { commits };
    }
    throw new Error('Unknown command');
  };
  process.on('message', message => {
    handle(message).then(response => { if (response) process.send(response); }, report);
  });
  process.send({ ready: true });
};

const report = error => process.send({ error: error.stack, code: error.extensions?.code });
run().catch(report);
