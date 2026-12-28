import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, graphql, parse, subscribe } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { auth, createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';
import { createPostgres } from '@simtlix/simfinity-postgres';

const expected = kind => ({ done: false, value: { data: { entityChanged: kind } } });
const document = parse('subscription($type: String!) { entityChanged(entityType: $type) }');
const lines = (count, area) => Array.from({ length: count }, (_, i) => ({ name: String(i), area }));

for (const [engine, uri] of [['mongodb', process.env.SIMFINITY_MONGODB_URI], ['postgres', process.env.SIMFINITY_POSTGRES_URI]]) {
  describe.skipIf(!uri)(`generated ${engine} subscription bursts`, () => {
    const streams = [];
    const listeners = new Map();
    const published = [];
    const failures = [];
    let namespace;
    let connection;
    let pool;
    let schema;
    let forward;

    const watch = async type => {
      const stream = await subscribe({
        schema, document, variableValues: { type }, contextValue: { user: { role: 'reader', area: 'B' } },
      });
      expect(stream.errors).toBeUndefined();
      streams.push(stream);
      return stream;
    };
    const write = async (source, input) => {
      const result = await graphql({
        schema, source, variableValues: { input }, contextValue: { user: { role: 'writer', area: 'B' } },
      });
      expect(result.errors).toBeUndefined();
      return result.data;
    };
    const add = added => write('mutation($input:BurstOrderInput!) { addorder(input:$input){id lines{id}} }',
      { name: 'Order', lines: { added } });

    beforeEach(async () => {
      namespace = 'burst_' + randomUUID().replaceAll('-', '');
      const Order = new GraphQLObjectType({ name: 'BurstOrder', fields: () => ({
        id: { type: GraphQLID }, name: { type: GraphQLString },
        lines: { type: new GraphQLList(Line), extensions: { relation: { connectionField: 'orderId' } } },
      }) });
      const Line = new GraphQLObjectType({
        name: 'BurstLine', fields: {
          id: { type: GraphQLID }, name: { type: GraphQLString }, area: { type: GraphQLString },
          order: { type: Order, extensions: { relation: { connectionField: 'orderId' } } },
        },
        extensions: { scope: { find: ({ args, context }) => { args.area = { value: context.user.area }; } } },
      });
      connection = engine === 'mongodb' ? await mongoose.createConnection(uri,
        { dbName: namespace, autoCreate: false, autoIndex: false }).asPromise() : null;
      pool = connection ? null : new pg.Pool({ connectionString: uri });
      const api = connection ? createRuntime(createMongoAdapter()) : createPostgres({ pool, schema: namespace });
      if (connection) api.preventCreatingCollection(true);
      const order = connection?.model(Order.name, new mongoose.Schema({ name: String }));
      const line = connection?.model(Line.name, new mongoose.Schema({ name: String, area: String, orderId: mongoose.Schema.Types.ObjectId }));
      api.connect(order ?? null, Order, 'order', 'orders');
      api.connect(line ?? null, Line, 'line', 'lines');
      forward = false;
      api.configureEntityChanges({
        namespace, revision: 'v1',
        transport: {
          subscribe(route, receive) {
            listeners.set(route, receive);
            return () => { listeners.delete(route); };
          },
          async publish(route, event) {
            published.push({ route, event });
            if (!forward) return;
            await delay(5);
            listeners.get(route)?.(event);
          },
        },
        onError: (error, phase) => { failures.push([phase, error.extensions?.code]); },
      });
      schema = api.createSchema(null, null, null, { entityChanges: true });
      auth.createAuthPlugin({
        Subscription: { entityChanged: auth.requireAuth() },
        RootQueryType: { orders: auth.requireRole('reader'), lines: auth.requireRole('reader') },
        Mutation: { '*': auth.requireRole('writer') },
        BurstOrder: { id: auth.requireAuth(), lines: auth.requireRole('writer') },
        BurstLine: { id: auth.requireAuth() },
      }).onSchemaChange({ schema });
      if (connection) await Promise.all([order.createCollection(), line.createCollection()]);
      else await api.initializeDatabase();
    });

    afterEach(async () => {
      await Promise.all(streams.splice(0).map(stream => stream.return()));
      if (connection) {
        try { await connection.dropDatabase(); } finally { await connection.close(); }
      }
      if (pool) {
        try { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); } finally { await pool.end(); }
      }
      published.length = failures.length = 0;
      expect(listeners.size).toBe(0);
    });

    it('delivers both child and parent changes after one save with 70 nested creates', async () => {
      forward = true;
      const order = await watch('BurstOrder');
      const line = await watch('BurstLine');
      const nextOrder = order.next();
      const nextLine = line.next();
      const { addorder } = await add(lines(70, 'B'));
      expect(addorder.lines).toHaveLength(70);
      await vi.waitFor(() => expect(published).toHaveLength(71), { timeout: 5000 });
      const created = (type, { id }) => ({
        route: JSON.stringify([namespace, 'v1', type]), event: { kind: 'CREATED', id },
      });
      expect(published).toEqual(expect.arrayContaining([
        ...addorder.lines.map(item => created('BurstLine', item)), created('BurstOrder', addorder),
      ]));
      expect(await Promise.all([nextOrder, nextLine])).toEqual([expected('CREATED'), expected('CREATED')]);
      expect(failures).toEqual([]);
    }, 15000);

    it('delivers the visible update after a burst of 60 hidden creates on the same route', async () => {
      const { addorder } = await add(lines(1, 'B'));
      await vi.waitFor(() => expect(published).toHaveLength(2));
      published.length = 0;
      const line = await watch('BurstLine');
      const received = vi.fn();
      const next = line.next().then(received);
      const id = addorder.lines[0].id;
      await write('mutation($input:BurstOrderInputForUpdate!) { updateorder(input:$input){id} }', {
        id: addorder.id, lines: { added: lines(60, 'A'), updated: [{ id, name: 'visible' }] },
      });
      await vi.waitFor(() => expect(published).toHaveLength(62));
      const route = JSON.stringify([namespace, 'v1', 'BurstLine']);
      const changes = published.filter(item => item.route === route);
      expect(changes).toHaveLength(61);
      expect(changes.at(-1).event).toEqual({ kind: 'UPDATED', id });
      // A remote broker can hand off the whole burst before the first scoped read completes.
      for (const { event } of changes) listeners.get(route)(event);
      await vi.waitFor(() => expect(received).toHaveBeenCalledWith(expected('UPDATED')), { timeout: 5000 });
      await next;
      expect(failures).toEqual([]);
    }, 15000);
  });
}
