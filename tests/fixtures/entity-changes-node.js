import { EventEmitter, once } from 'node:events';
import { GraphQLID, GraphQLObjectType, GraphQLString, graphql, parse, subscribe } from 'graphql';
import mongoose from 'mongoose';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';

// Each process owns its schema, identity store, database and broker connections.
const createNode = async (dbName, broker, sql) => {
  const runtime = sql?.runtime ?? createRuntime(createMongoAdapter());
  const published = new EventEmitter();
  let user = { id: 'viewer', role: 'reader', tenant: 'alpha', area: 'public', revision: 'v1' };
  let stream;
  const errors = broker.errors;
  runtime.configureEntityChanges({
    namespace: dbName,
    revision: 'v1',
    transport: {
      subscribe: (...args) => broker.transport.subscribe(...args),
      async publish(...args) {
        await broker.transport.publish(...args);
        published.emit('sent');
      },
    },
    partition: ({ record }) => ({ tenant: record.tenant, area: record.area }),
    refresh: async (context) => context.user.id === user.id ? {
      schema, subject: user.id, scopeKey: JSON.stringify([user.area, user.role]), context: { user },
      partition: { tenant: user.tenant, area: user.area }, revision: user.revision,
    } : null,
    onError: (error) => errors.push(error.message),
  });
  const scope = ({ args, context }) => {
    args.tenant = { value: context.user.tenant };
    args.area = { value: context.user.area };
  };
  const Item = new GraphQLObjectType({
    name: 'Item',
    fields: {
      id: { type: GraphQLID }, title: { type: GraphQLString },
      tenant: { type: GraphQLString }, area: { type: GraphQLString },
    },
    extensions: { scope: { find: scope, get_by_id: scope } },
  });
  const connection = sql ? null : mongoose.createConnection();
  const model = connection?.model('Item', new mongoose.Schema({ title: String, tenant: String, area: String })) ?? null;
  if (connection) runtime.preventCreatingCollection(true);
  runtime.connect(model, Item, 'item', 'items');
  const schema = runtime.createSchema(undefined, undefined, undefined, { entityChanges: true });
  auth.createAuthPlugin({
    Subscription: { entityChanged: auth.requireAuth() },
    Mutation: { '*': auth.requireRole('writer') },
    RootQueryType: { items: auth.requireRole('reader') },
    Item: { id: auth.requireAuth(), title: auth.requireRole('reader') },
  }).onSchemaChange({ schema });
  if (connection) {
    await connection.openUri(process.env.SIMFINITY_MONGODB_URI, { dbName, autoCreate: false, autoIndex: false });
    await model.createCollection();
  } else await runtime.initializeDatabase();

  return {
    async open() {
      const result = await subscribe({
        schema, document: parse('subscription { entityChanged(entityType: "Item") }'), contextValue: { user },
      });
      if (result.errors) return result.errors.map((error) => error.message);
      stream = result;
      return [];
    },
    next: () => stream.next(),
    disconnect: () => broker.disconnect(),
    malformed: () => broker.malformed(),
    listeners: () => broker.listeners(),
    change: (values) => { user = { ...user, ...values }; },
    read: (source) => graphql({ schema, source, contextValue: { user } }),
    async write(source) {
      // A mutation does not await its publication. Synchronize test steps on
      // broker acceptance so an offline write precedes the next subscription.
      const [result] = await Promise.all([
        graphql({ schema, source, contextValue: { user: { role: 'writer' } } }),
        once(published, 'sent', { signal: AbortSignal.timeout(5000) }),
      ]);
      if (result.errors) throw result.errors[0];
      return result.data;
    },
    async cancel() {
      await stream?.return();
      stream = undefined;
      return { listeners: broker.listeners(), errors };
    },
    async close(drop = false) {
      await stream?.return();
      await broker.close();
      if (connection) {
        if (drop) await connection.dropDatabase();
        await connection.close();
      } else await sql.close(drop);
    },
  };
};

// Initialize lazily so the writer finishes setting up storage before the reader connects.
export const serveNode = (setup) => {
  const [, , dbName, engine] = process.argv;
  let node;
  process.on('message', async ([method, ...args]) => {
    try {
      if (!node && method !== 'close') {
        const { broker, sql } = await setup(dbName, engine);
        node = await createNode(dbName, broker, sql);
      }
      const result = await node?.[method](...args);
      process.send({ result });
      if (method === 'close') process.disconnect();
    } catch (error) {
      process.send({ error: error.stack });
    }
  });
};
