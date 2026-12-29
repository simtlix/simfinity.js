import { EventEmitter, once } from 'node:events';
import { GraphQLID, GraphQLObjectType, GraphQLString, graphql, parse, subscribe } from 'graphql';
import mongoose from 'mongoose';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';

// Each process owns its schema, authenticated context, database and broker connections.
const createNode = async (dbName, broker, sql) => {
  const runtime = sql?.runtime ?? createRuntime(createMongoAdapter());
  const published = new EventEmitter();
  let publishCalls = 0;
  let user = { id: 'viewer', role: 'reader', tenant: 'alpha', area: 'public' };
  let stream;
  const errors = broker.errors;
  runtime.configureEntityChanges({
    namespace: dbName,
    revision: 'v1',
    transport: {
      subscribe: (...args) => broker.transport.subscribe(...args),
      async publish(...args) {
        publishCalls++;
        await broker.transport.publish(...args);
        published.emit('sent');
      },
    },
    onError: (error) => errors.push(error.message),
  });
  const scope = ({ args, context }) => {
    if (context.user.role === 'admin') return;
    args.tenant = { value: context.user.tenant };
    args.area = { value: context.user.area };
  };
  const Item = new GraphQLObjectType({
    name: 'Item',
    fields: {
      id: { type: GraphQLID }, title: { type: GraphQLString },
      tenant: { type: GraphQLString }, area: { type: GraphQLString },
    },
    extensions: { scope: { find: scope } },
  });
  const connection = sql ? null : mongoose.createConnection();
  const model = connection?.model('Item', new mongoose.Schema({ title: String, tenant: String, area: String })) ?? null;
  if (connection) runtime.preventCreatingCollection(true);
  runtime.connect(model, Item, 'item', 'items');
  const read = auth.requireRole(['reader', 'admin']);
  const policy = auth.createAuthPlugin({
    Subscription: { entityChanged: auth.requireAuth(), itemChanged: auth.requireRole('reader') },
    ItemChange: { '*': auth.allow() },
    Mutation: { '*': auth.requireRole('writer') },
    RootQueryType: { items: read },
    Item: { id: auth.requireAuth(), title: read },
  });
  const build = (mutations) => {
    const result = runtime.createSchema(undefined, mutations, undefined, { entityChanges: 'typed' });
    policy.onSchemaChange({ schema: result });
    return result;
  };
  let schema = build();
  if (connection) {
    await connection.openUri(process.env.SIMFINITY_MONGODB_URI, { dbName, autoCreate: false, autoIndex: false });
    await model.createCollection();
  } else await runtime.initializeDatabase();

  const cancel = async () => {
    await stream?.return();
    stream = undefined;
    return { listeners: broker.listeners(), errors };
  };
  return {
    async open(source = 'subscription { entityChanged(entityType: "Item") }') {
      const result = await subscribe({
        schema, document: parse(source), contextValue: { user },
      });
      if (result.errors) return result.errors.map((error) => error.message);
      stream = result;
      return [];
    },
    next: () => stream.next(),
    disconnect: () => broker.disconnect(),
    malformed: () => broker.malformed(),
    listeners: () => broker.listeners(),
    async change(values) {
      await cancel();
      user = { ...user, ...values };
    },
    async useReadOnlySchema() {
      await cancel();
      schema = build([]);
    },
    read: (source) => graphql({ schema, source, contextValue: { user } }),
    async write(source, expectPublication = true) {
      // A mutation does not await its publication. Synchronize test steps on
      // broker acceptance so an offline write precedes the next subscription.
      const before = publishCalls;
      const [result] = await Promise.all([
        graphql({ schema, source, contextValue: { user: { role: 'writer' } } }),
        expectPublication && once(published, 'sent', { signal: AbortSignal.timeout(5000) }),
      ]);
      if (result.errors) throw result.errors[0];
      return expectPublication ? result.data : { data: result.data, publications: publishCalls - before };
    },
    cancel,
    async close(drop = false) {
      await cancel();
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
