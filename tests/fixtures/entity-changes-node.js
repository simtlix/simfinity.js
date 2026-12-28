import { EventEmitter, once } from 'node:events';
import { GraphQLID, GraphQLObjectType, GraphQLString, graphql, parse, subscribe } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { createPostgres } from '@simtlix/simfinity-postgres';
import { createPostgresTransport } from '../../examples/entity-changes/postgres-transport.js';
import { isEntryPoint } from '../../scripts/cli.js';

// Each process owns its schema, identity store, database connection and notification pool.
export const createNode = async (dbName, engine) => {
  const db = engine === 'postgres' ? new pg.Pool({ connectionString: process.env.SIMFINITY_POSTGRES_URI }) : null;
  const runtime = db ? createPostgres({ pool: db, schema: dbName }) : createRuntime(createMongoAdapter());
  const pool = new pg.Pool({ connectionString: process.env.SIMFINITY_POSTGRES_URI, connectionTimeoutMillis: 3000 });
  const transport = createPostgresTransport(pool);
  const published = new EventEmitter();
  let user = { id: 'viewer', role: 'reader', tenant: 'alpha', area: 'public', revision: 'v1' };
  let stream;
  let client;
  const errors = [];
  // On the read-only second node this pool acquires only the LISTEN connection.
  pool.on('acquire', (connection) => { client = connection; });
  pool.on('error', (error) => errors.push(error.message));
  runtime.configureEntityChanges({
    namespace: dbName,
    revision: 'v1',
    transport: {
      ...transport,
      async publish(...args) {
        await transport.publish(...args);
        published.emit('sent');
      },
    },
    partition: ({ record }) => record.tenant,
    refresh: async (context) => context.user.id === user.id ? {
      schema, subject: user.id, scopeKey: JSON.stringify([user.area, user.role]), context: { user }, partition: user.tenant, revision: user.revision,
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
  const connection = db ? null : mongoose.createConnection();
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
    disconnect: () => client.end(),
    change: (values) => { user = { ...user, ...values }; },
    read: (source) => graphql({ schema, source, contextValue: { user } }),
    async write(source) {
      // A mutation does not await its publication. Synchronize test steps on
      // broker acceptance so an offline write really precedes a new LISTEN.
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
      return { listeners: pool.totalCount - pool.idleCount, errors };
    },
    async close(drop = false) {
      await stream?.return();
      await pool.end();
      if (connection) {
        if (drop) await connection.dropDatabase();
        await connection.close();
      } else {
        if (drop) await db.query(`DROP SCHEMA IF EXISTS "${dbName}" CASCADE`);
        await db.end();
      }
    },
  };
};

// IPC drives the second GraphQL API. Notifications only travel over PostgreSQL.
if (isEntryPoint(import.meta.url)) {
  const node = createNode(process.argv[2], process.argv[3]);
  process.on('message', async ([method, ...args]) => {
    try {
      const result = await (await node)[method](...args);
      process.send({ result });
      if (method === 'close') process.disconnect();
    } catch (error) {
      process.send({ error: error.stack });
    }
  });
}
