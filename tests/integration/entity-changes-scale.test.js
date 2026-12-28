import { randomUUID } from 'node:crypto';
import { GraphQLID, GraphQLObjectType, GraphQLString, graphql, parse, subscribe } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { expect, it } from 'vitest';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { createPostgres } from '@simtlix/simfinity-postgres';

// Observe the executed statements and their result sizes, including additional cursor batches.
const recordMongo = (client, reads) => {
  client.on('commandStarted', ({ commandName, command, requestId }) => {
    if (['aggregate', 'find', 'getMore'].includes(commandName)) reads.push({ command, requestId });
  });
  client.on('commandSucceeded', ({ requestId, reply }) => {
    const read = reads.find(entry => entry.requestId === requestId);
    if (read) read.rows = (reply.cursor.firstBatch ?? reply.cursor.nextBatch).length;
  });
};
const recordPostgres = (pool, reads) => {
  pool.on('connect', client => {
    const query = client.query.bind(client);
    client.query = (...args) => {
      const result = query(...args);
      const text = typeof args[0] === 'string' ? args[0] : args[0].text;
      if (!/^SELECT /i.test(text) || !text.includes('"ScaleItem"')) return result;
      const read = { text, values: args[1] };
      reads.push(read);
      // pg.Pool uses a callback for count queries. Only the adapter's acquired
      // client's promise supplies a row count, but every SELECT counts as a read.
      if (!result) return result;
      return result.then(response => {
        read.rows = response.rowCount;
        return response;
      });
    };
  });
};

const checkCandidate = ({ command, text, values }, id) => {
  if (command) {
    expect(String(command.pipeline[0].$match._id)).toBe(id);
    expect(command.pipeline.some(stage => stage.$match?.area === 'public')).toBe(true);
    expect(command.pipeline).toContainEqual({ $limit: 1 });
  } else {
    const idParameter = text.match(/"id" = \$(\d+)::uuid/);
    const sizeParameter = text.match(/LIMIT \$(\d+)/);
    expect(values[Number(idParameter[1]) - 1]).toBe(id);
    expect(values[Number(sizeParameter[1]) - 1]).toBe(1);
    expect(values).toContain('public');
  }
};

const mongo = process.env.SIMFINITY_MONGODB_URI;
const postgres = process.env.SIMFINITY_POSTGRES_URI;

for (const engine of ['mongodb', 'postgres']) {
  const isMongo = engine === 'mongodb';
  it.skipIf(!(isMongo ? mongo : postgres))(`checks only the event candidate in a large scoped ${engine} list`, async () => {
    const namespace = 'changes_' + randomUUID().replaceAll('-', '');
    const rows = 5000;
    const reads = [];
    const connection = isMongo ? await mongoose.createConnection(mongo,
      { dbName: namespace, autoCreate: false, autoIndex: false, monitorCommands: true }).asPromise() : null;
    const pool = isMongo ? null : new pg.Pool({ connectionString: postgres });
    let stream;
    try {
      const api = isMongo ? createRuntime(createMongoAdapter()) : createPostgres({ pool, schema: namespace });
      const model = isMongo ? connection.model('ScaleItem', new mongoose.Schema({ area: String, title: String })) : null;
      const Item = new GraphQLObjectType({
        name: 'ScaleItem',
        fields: { id: { type: GraphQLID }, area: { type: GraphQLString }, title: { type: GraphQLString } },
        extensions: { scope: { find: ({ args, context }) => { args.area = { value: context.user.area }; } } },
      });
      let user = { role: 'reader', area: 'public' };
      let receive;
      const errors = [];
      api.configureEntityChanges({
        namespace, revision: 'v1',
        partition: () => 'tenant',
        transport: {
          subscribe(_route, listener) {
            receive = listener;
            return () => { receive = undefined; };
          },
          publish(_route, event) { receive?.(event); },
        },
        refresh: () => ({ schema, context: { user }, subject: 'reader', scopeKey: 'public', partition: 'tenant', revision: 'v1' }),
        onError: (error) => { errors.push(error); },
      });
      if (isMongo) api.preventCreatingCollection(true);
      api.connect(model, Item, 'item', 'items');
      const schema = api.createSchema(null, null, null, { entityChanges: true });
      auth.createAuthPlugin({
        Subscription: { entityChanged: auth.requireAuth() },
        Mutation: { '*': auth.requireRole('writer') },
        RootQueryType: { items: auth.requireRole('reader') },
        ScaleItem: { id: auth.requireAuth() },
      }).onSchemaChange({ schema });

      let id;
      if (isMongo) {
        await model.createCollection();
        const { insertedIds } = await model.collection.insertMany(Array.from({ length: rows }, () => ({ area: 'public' })));
        id = String(insertedIds[rows - 1]);
        recordMongo(connection.getClient(), reads);
      } else {
        recordPostgres(pool, reads);
        await api.initializeDatabase();
        const result = await pool.query(`INSERT INTO "${namespace}"."ScaleItem" (area)
          SELECT 'public' FROM generate_series(1, $1) RETURNING id`, [rows]);
        id = result.rows.at(-1).id;
      }
      const write = async (source) => {
        const result = await graphql({ schema, source, contextValue: { user: { role: 'writer' } } });
        expect(result.errors).toBeUndefined();
        return result.data;
      };
      const update = () => write(`mutation { updateitem(input:{id:"${id}",title:"changed"}) { id } }`);
      const updated = { done: false, value: { data: { entityChanged: 'UPDATED' } } };
      const document = parse('subscription { entityChanged(entityType: "ScaleItem") }');
      const contextValue = { user };
      const page = await graphql({ schema, contextValue, source: '{ items(pagination:{page:1,size:1,count:true}) {id} }' });
      expect(page.errors).toBeUndefined();
      expect(contextValue.count).toBe(rows);

      reads.length = 0;
      stream = await subscribe({ schema, document, contextValue: { user } });
      expect(stream.errors).toBeUndefined();
      expect(reads).toEqual([]);

      await update();
      expect(await stream.next()).toEqual(updated);
      expect(reads).toHaveLength(1);
      expect(reads[0].rows).toBe(1);
      checkCandidate(reads[0], id);

      // A hidden create shares the transport partition. Only the visible update may reach the client.
      reads.length = 0;
      const { additem: hidden } = await write('mutation { additem(input:{area:"private"}) { id } }');
      await update();
      expect(await stream.next()).toEqual(updated);
      expect(reads.map(read => read.rows)).toEqual([0, 1]);
      checkCandidate(reads[0], hidden.id);
      checkCandidate(reads[1], id);
      expect(errors).toEqual([]);

      reads.length = 0;
      await update();
      user = { ...user, role: 'revoked' };
      expect(await stream.next()).toMatchObject({ done: true });
      expect(reads).toEqual([]);
      await stream.return();
      expect(receive).toBeUndefined();
    } finally {
      await stream?.return?.();
      if (connection) { await connection.dropDatabase(); await connection.close(); }
      if (pool) { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); await pool.end(); }
    }
  }, 30000);
}
