import { randomUUID } from 'node:crypto';
import { GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, graphql, parse, subscribe, validate } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

const configureChanges = (api, namespace) => {
  const listeners = new Map();
  const published = [];
  const errors = [];
  api.configureEntityChanges({
    namespace, revision: 'v1',
    transport: {
      subscribe(route, receive) {
        const readers = listeners.get(route) ?? new Set();
        readers.add(receive);
        listeners.set(route, readers);
        return () => {
          readers.delete(receive);
          if (!readers.size) listeners.delete(route);
        };
      },
      publish(route, event) {
        published.push({ route, event });
        for (const receive of listeners.get(route) ?? []) receive(event);
      },
    },
    onError: (error) => { errors.push(error); },
  });
  return { listeners, published, errors };
};

// Suppression is checked with a differently typed, authorized event behind the candidate.
// A missing authorized event should still run the subscription and database cleanup.
const next = async (stream) => {
  let timer;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('No subscription result')), 5000);
    });
    return await Promise.race([stream.next(), timeout]);
  } finally {
    clearTimeout(timer);
  }
};

const change = kind => ({ done: false, value: { data: { entityChanged: kind } } });

for (const engine of ['mongodb', 'postgres']) {
  const isMongo = engine === 'mongodb';
  describe.skipIf(!(isMongo ? mongo : postgres))(`generated ${engine} change visibility`, () => {
    let namespace;
    let connection;
    let pool;
    let stream;
    const createApi = options => {
      if (!isMongo) return createPostgres({ pool, schema: namespace });
      const api = createRuntime(createMongoAdapter(), options);
      api.preventCreatingCollection(true);
      return api;
    };
    beforeEach(async () => {
      namespace = 'changes_' + randomUUID().replaceAll('-', '');
      stream = undefined;
      connection = isMongo ? await mongoose.createConnection(mongo,
        { dbName: namespace, autoCreate: false, autoIndex: false, monitorCommands: true }).asPromise() : null;
      pool = isMongo ? null : new pg.Pool({ connectionString: postgres });
    });
    afterEach(async () => {
      await stream?.return?.();
      if (connection) {
        try { await connection.dropDatabase(); } finally { await connection.close(); }
      }
      if (pool) {
        try { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); } finally { await pool.end(); }
      }
    });

    it('checks only the event candidate in a large scoped list', async () => {
      const api = createApi();
      const rows = 5000;
      const reads = [];
      const model = isMongo ? connection.model('ScaleItem', new mongoose.Schema({ area: String, title: String })) : null;
      const Item = new GraphQLObjectType({
        name: 'ScaleItem',
        fields: { id: { type: GraphQLID }, area: { type: GraphQLString }, title: { type: GraphQLString } },
        extensions: { scope: { find: ({ args, context }) => { args.area = { value: context.user.area }; } } },
      });
      const user = Object.freeze({ id: 'Ada', area: 'public' });
      const readers = new Set([user.id]);
      const { listeners, errors } = configureChanges(api, namespace);
      api.connect(model, Item, 'item', 'items');
      const schema = api.createSchema(null, null, null, { entityChanges: 'typed' });
      auth.createAuthPlugin({
        Subscription: { entityChanged: auth.requireAuth(), itemChanged: auth.requireAuth() },
        ScaleItemChange: { '*': auth.allow() },
        Mutation: { '*': auth.requireRole('writer') },
        RootQueryType: { items: (_parent, _args, context) => readers.has(context.user.id) },
        ScaleItem: { id: auth.requireAuth(), title: auth.requireAuth() },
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
      const document = parse('subscription { entityChanged(entityType: "ScaleItem") }');
      const contextValue = { user };
      const page = await graphql({ schema, contextValue, source: '{ items(pagination:{page:1,size:1,count:true}) {id} }' });
      expect(page.errors).toBeUndefined();
      expect(contextValue.count).toBe(rows);

      reads.length = 0;
      stream = await subscribe({ schema, document, contextValue: { user } });
      expect(stream.errors).toBeUndefined();
      expect(reads).toEqual([]);
      expect([...listeners.keys()]).toEqual([JSON.stringify([namespace, 'v1', Item.name])]);

      await update();
      expect(await next(stream)).toEqual(change('UPDATED'));
      expect(reads).toHaveLength(1);
      expect(reads[0].rows).toBe(1);
      checkCandidate(reads[0], id);

      // A hidden create shares the route. Only the visible update may reach the client.
      reads.length = 0;
      const { additem: hidden } = await write('mutation { additem(input:{area:"private"}) { id } }');
      await update();
      expect(await next(stream)).toEqual(change('UPDATED'));
      expect(reads.map(read => read.rows)).toEqual([0, 1]);
      checkCandidate(reads[0], hidden.id);
      checkCandidate(reads[1], id);
      expect(errors).toEqual([]);

      // The singular endpoint is "item" even though the type is ScaleItem.
      // Selecting entity fields reuses the one scoped read, without a second lookup.
      await stream.return();
      stream = await subscribe({ schema, contextValue: { user },
        document: parse('subscription { itemChanged { event entity { id title } } }') });
      expect(stream.errors).toBeUndefined();
      reads.length = 0;
      await update();
      expect(await next(stream)).toEqual({ done: false, value: { data: {
        itemChanged: { event: 'UPDATED', entity: { id, title: 'changed' } },
      } } });
      expect(reads).toHaveLength(1);
      checkCandidate(reads[0], id);

      reads.length = 0;
      await update();
      readers.delete(user.id);
      expect(await next(stream)).toMatchObject({ done: true });
      expect(reads).toEqual([]);
      await stream.return();
      expect(listeners.size).toBe(0);
    }, 30000);

    it('applies the same relation scope as the list, including after a related row changes', async () => {
      const api = createApi();
      const { listeners, published, errors } = configureChanges(api, namespace);
      const Team = new GraphQLObjectType({
        name: 'Team', fields: { id: { type: GraphQLID }, area: { type: GraphQLString } },
      });
      let scopeChecks = 0;
      const Task = new GraphQLObjectType({
        name: 'Task',
        fields: {
          id: { type: GraphQLID }, title: { type: GraphQLString },
          team: { type: Team, extensions: { relation: { connectionField: 'teamId' } } },
        },
        extensions: { scope: { find: ({ args, context }) => {
          scopeChecks++;
          args.team = { terms: [{ path: 'area', operator: 'EQ', value: context.user.area }] };
        } } },
      });
      const team = connection?.model('Team', new mongoose.Schema({ area: String }));
      const task = connection?.model('Task', new mongoose.Schema({ title: String, teamId: mongoose.Schema.Types.ObjectId }));
      api.connect(team ?? null, Team, 'team', 'teams');
      api.connect(task ?? null, Task, 'task', 'tasks', {
        onSaving(record) { if (record.title === 'reject') throw new Error('rejected task'); },
      });
      const schema = api.createSchema(null, null, null, { entityChanges: 'typed', transaction: { types: [Task] } });
      auth.createAuthPlugin({
        Subscription: { entityChanged: auth.requireAuth(), taskChanged: auth.requireAuth() },
        TaskChange: { '*': auth.allow() },
        Mutation: { '*': auth.requireRole('writer') },
        RootQueryType: { tasks: auth.requireRole('reader') },
        Task: { id: auth.requireAuth(), title: auth.requireRole('reader'), team: auth.requireRole('reader') },
        Team: { id: auth.requireRole('writer'), area: auth.requireRole('reader') },
      }).onSchemaChange({ schema });
      if (isMongo) await Promise.all([team.createCollection(), task.createCollection()]);
      else await api.initializeDatabase();

      const reader = { user: { role: 'reader', area: 'A' } };
      const writer = { user: { role: 'writer' } };
      const run = async (source, contextValue = writer) => {
        const result = await graphql({ schema, source, contextValue });
        expect(result.errors).toBeUndefined();
        return result.data;
      };
      const list = async () => (await run('{ tasks { id } }', reader)).tasks.map(row => row.id);
      const add = async id => (await run(`mutation { addtask(input:{team:{id:"${id}"},title:"new"}){id} }`)).addtask.id;
      const edit = id => run(`mutation { updatetask(input:{id:"${id}",title:"changed"}){id} }`);
      const { a, b } = await run('mutation { a:addteam(input:{area:"A"}){id} b:addteam(input:{area:"B"}){id} }');
      const first = await add(a.id);
      const second = await add(b.id);
      expect(await list()).toEqual([first]);

      const route = JSON.stringify([namespace, 'v1', Task.name]);
      stream = await subscribe({ schema, document: parse('subscription { entityChanged(entityType:"Task") }'), contextValue: reader });
      expect(stream.errors).toBeUndefined();
      expect([...listeners.keys()]).toEqual([route]);
      published.length = 0;
      const rollback = await graphql({ schema, contextValue: writer, source: `mutation {
        transaction(operations:[
          {addtask:{title:"rollback",team:{id:"${a.id}"}}},
          {addtask:{title:"reject",team:{id:"${a.id}"}}}
        ]) { __typename }
      }` });
      expect(rollback.errors?.[0].message).toContain('rejected task');
      expect(await list()).toEqual([first]);
      expect(published).toEqual([]);

      await edit(second);
      const visible = await add(a.id);
      expect(published.map(entry => entry.route)).toEqual([route, route]);
      expect(await next(stream)).toEqual(change('CREATED'));
      expect((await list()).sort()).toEqual([first, visible].sort());

      await stream.return();
      stream = await subscribe({ schema, contextValue: reader,
        document: parse('subscription { taskChanged { event entity { id title team { area } } } }') });
      expect(stream.errors).toBeUndefined();
      const selected = (event, id, title) => ({ done: false, value: { data: {
        taskChanged: { event, entity: { id, title, team: { area: 'A' } } },
      } } });

      // Only the related row changes. The next task delivery must honor its current value.
      await run(`mutation { updateteam(input:{id:"${a.id}",area:"B"}){id} }`);
      expect(await list()).toEqual([]);
      await edit(first);
      const { addteam: other } = await run('mutation { addteam(input:{area:"A"}){id} }');
      const surviving = await add(other.id);
      expect(await next(stream)).toEqual(selected('CREATED', surviving, 'new'));
      expect(await list()).toEqual([surviving]);

      // Deleting a visible or hidden row neither publishes nor checks subscriber visibility.
      published.length = 0;
      scopeChecks = 0;
      const removed = await run(`mutation {
        visible: deletetask(id:"${surviving}"){id}
        hidden: deletetask(id:"${second}"){id}
      }`);
      expect(removed).toEqual({ visible: { id: surviving }, hidden: { id: second } });
      expect(published).toEqual([]);
      expect(scopeChecks).toBe(0);
      expect(await list()).toEqual([]);
      const replacement = await add(other.id);
      expect(await next(stream)).toEqual(selected('CREATED', replacement, 'new'));
      await edit(replacement);
      expect(await next(stream)).toEqual(selected('UPDATED', replacement, 'changed'));
      expect(published).toEqual([
        { route, event: { kind: 'CREATED', id: replacement } },
        { route, event: { kind: 'UPDATED', id: replacement } },
      ]);
      expect(errors).toEqual([]);
      const pending = next(stream);
      await stream.return();
      expect(await pending).toMatchObject({ done: true });
      expect(listeners.size).toBe(0);
    }, 30000);

    it('matches the generated list for two typed readers when a versioned task changes scope', async () => {
      const api = createApi({ schemaVariants: {} });
      const { listeners, errors } = configureChanges(api, namespace);
      const scope = { find: ({ args, context }) => { args.area = { value: context.user.area }; } };
      const Detail = new GraphQLObjectType({ name: 'Detail', fields: { note: { type: GraphQLString } } });
      const Comment = new GraphQLObjectType({
        name: 'Comment', extensions: { scope },
        fields: () => ({
          id: { type: GraphQLID }, area: { type: GraphQLString }, text: { type: GraphQLString },
          task: { type: Task, extensions: { relation: { connectionField: 'task' } } },
        }),
      });
      const Task = new GraphQLObjectType({
        name: 'Task', extensions: { scope, concurrency: { mode: 'optimistic' } },
        fields: {
          id: { type: GraphQLID }, area: { type: GraphQLString }, title: { type: GraphQLString },
          detail: { type: Detail, extensions: { relation: { embedded: true } } },
          comments: { type: new GraphQLList(Comment), extensions: { relation: { connectionField: 'task' } } },
          label: {
            type: GraphQLString, args: { prefix: { type: GraphQLString } }, extensions: { virtual: true },
            resolve: (row, { prefix }, { user }) => `${prefix} ${user.area}: ${row.title}`,
          },
        },
      });
      const comment = connection?.model('Comment', new mongoose.Schema({
        text: String, area: String, task: mongoose.Schema.Types.ObjectId,
      }));
      const task = connection?.model('Task', new mongoose.Schema({
        title: String, area: String, version: Number, detail: { note: String },
      }));
      api.addNoEndpointType(Detail);
      api.connect(comment ?? null, Comment, 'comment', 'comments');
      api.connect(task ?? null, Task, 'task', 'tasks');
      const schema = api.createSchema(null, null, null, { entityChanges: 'typed' });
      // The MongoDB runtime can serve a second original schema on these same models.
      const other = isMongo ? api.sealSchemaFamily(schema).createVariant({
        revision: 'extra', fields: [{ owner: 'Task', name: 'upper', type: GraphQLString, resolve: row => row.title.toUpperCase() }],
      }).schema : schema;
      const read = auth.requireRole('reader');
      const plugin = auth.createAuthPlugin({
        Subscription: { taskChanged: read }, TaskChange: { '*': read },
        RootQueryType: { tasks: read }, Mutation: { '*': auth.requireRole('writer') },
        Task: { id: auth.requireAuth(), version: read, label: read, detail: read, comments: read, upper: read },
        Comment: { text: read }, Detail: { note: read },
      });
      for (const active of new Set([schema, other])) plugin.onSchemaChange({ schema: active });
      if (isMongo) await Promise.all([comment.createCollection(), task.createCollection()]);
      else await api.initializeDatabase();

      const run = async (source, active = schema, contextValue = { user: { role: 'writer' } }) => {
        const result = await graphql({ schema: active, source, contextValue });
        expect(result.errors).toBeUndefined();
        return result.data;
      };
      const streams = [];
      const watch = async (active, area) => {
        const contextValue = { user: { role: 'reader', area } };
        const fields = `id version label(prefix:"Area") detail { note }
          comments(sort:{terms:[{field:"text",order:ASC}]}) { text } ${active === schema ? '' : 'upper'}`;
        const document = parse(`subscription { taskChanged { event entity { ${fields} } } }`);
        expect(validate(active, document)).toEqual([]);
        if (active !== schema) expect(validate(schema, document)).toHaveLength(1);
        const reader = await subscribe({ schema: active, document, contextValue });
        expect(reader.errors).toBeUndefined();
        streams.push(reader);
        return async (event, id) => {
          const { tasks } = await run(`{ tasks(id:{value:"${id}"}) { ${fields} } }`, active, contextValue);
          expect(tasks).toHaveLength(1);
          const [entity] = tasks;
          expect(await next(reader)).toEqual({ done: false, value: { data: { taskChanged: { event, entity } } } });
          return entity;
        };
      };
      try {
        const a = await watch(schema, 'A');
        const b = await watch(other, 'B');
        const { first, second } = await run(`mutation {
          first:addtask(input:{area:"A", title:"draft", detail:{note:"embedded"}, comments:{added:[
            {area:"A",text:"z"}, {area:"B",text:"private"}, {area:"A",text:"a"}
          ]}}){id}
          second:addtask(input:{area:"B", title:"other"}){id}
        }`);
        expect(await a('CREATED', first.id)).toEqual({
          id: first.id, version: 1, label: 'Area A: draft', detail: { note: 'embedded' }, comments: [{ text: 'a' }, { text: 'z' }],
        });
        await b('CREATED', second.id);

        // Only B may see the update. A's next visible create detects any leaked signal.
        const { last } = await run(`mutation {
          updatetask(input:{id:"${first.id}", version:1, area:"B", title:"moved"}){id}
          last:addtask(input:{area:"A", title:"next"}){id}
        }`);
        expect(await b('UPDATED', first.id)).toEqual({
          id: first.id, version: 2, label: 'Area B: moved', detail: { note: 'embedded' }, comments: [{ text: 'private' }],
          ...(isMongo && { upper: 'MOVED' }),
        });
        await a('CREATED', last.id);
      } finally {
        await Promise.all(streams.map(reader => reader.return()));
      }
      expect(listeners.size).toBe(0);
      expect(errors).toEqual([]);
    }, 30000);
  });
}
