import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { GraphQLEnumType, GraphQLID, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { auth, createMongoAdapter, createRuntime } from '../../packages/mongodb/src/index.js';
import { createPostgres } from '../../packages/postgres/src/index.js';

const actor = { grant: randomUUID(), allowed: true };
const other = { grant: randomUUID(), allowed: true };
const mongo = process.env.SIMFINITY_MONGODB_URI;
const postgres = process.env.SIMFINITY_POSTGRES_URI;

for (const mode of ['mongo', 'mongo-transactional', 'postgres']) {
  const sql = mode === 'postgres';
  describe.skipIf(!(sql ? postgres : mongo))(`native async mutations on ${mode}`, () => {
    const namespace = `jobs_${randomUUID().replaceAll('-', '')}`;
    const committed = [];
    const events = [];
    const controller = {
      onSaveCommitted: record => { committed.push(record.name); },
      onUpdateCommitted: record => { committed.push(record.name); },
      onTransitionCommitted: (_, action) => { committed.push(action); },
      onDeleteCommitted: () => { committed.push('delete'); },
    };
    let refreshed;
    const errors = [];
    let connection;
    let pool;
    let schema;
    let api;
    let alternate;
    const run = async (source, contextValue = actor, target = schema) => {
      const result = await graphql({ schema: target, source, contextValue });
      expect(result.errors).toBeUndefined();
      return Object.values(result.data)[0];
    };
    const submit = async (operation, ctx, target) => (await run(`mutation { ${operation} { jobId } }`, ctx, target)).jobId;
    const status = (jobId, ctx, target) => run(`{ mutationJob(jobId: "${jobId}") {
      jobId status total committed errorCode operationIndex
    } }`, ctx, target);
    const waitFor = (jobId, expected, ctx, target) => expect.poll(() => status(jobId, ctx, target), { interval: 20, timeout: 5000 })
      .toMatchObject({ jobId, ...expected });
    const rows = () => run('{ items { id name version } }');
    const progress = (jobId, ctx = actor) => run(`{ mutationJob(jobId:"${jobId}") {
      status total processed committed results { operationIndex operation id version committed errorCode }
    } }`, ctx);

    beforeAll(async () => {
      const State = new GraphQLEnumType({ name: 'WorkState', values: { OPEN: {}, CLOSED: {} } });
      const Item = new GraphQLObjectType({
        name: 'WorkItem',
        extensions: {
          concurrency: { mode: 'optimistic' },
          scope: { find: ({ args, context }) => {
            if (context.onlyName) args.name = { operator: 'EQ', value: context.onlyName };
          } },
        },
        fields: { id: { type: GraphQLID }, name: { type: GraphQLString }, state: { type: State } },
      });
      if (sql) pool = new pg.Pool({ connectionString: postgres });
      else connection = await mongoose.createConnection(mongo, { dbName: namespace }).asPromise();
      const adapter = !sql && createMongoAdapter({ referentialIntegrity: mode === 'mongo' ? 'off' : 'transactional' });
      api = sql ? createPostgres({ pool, schema: namespace }) : createRuntime(adapter);
      const model = connection?.model(Item.name, new mongoose.Schema({ name: String, state: String, version: Number }));
      api.connect(model ?? null, Item, 'item', 'items', controller, null, {
        initialState: State.getValue('OPEN'),
        actions: { close: { from: State.getValue('OPEN'), to: State.getValue('CLOSED') } },
      });
      api.configureEntityChanges({
        namespace, revision: 'v1',
        transport: { publish: (_, event) => { events.push(event.kind); }, subscribe: () => () => {} },
      });
      const build = name => api.createSchema(null, null, null, {
        transaction: { types: [Item] },
        asyncMutations: {
          namespace: name,
          bestEffort: true,
          onError: summary => errors.push(summary),
          ownerKey: async ctx => ctx.grant,
          context: grant => ({ grant, allowed: true, ...refreshed }),
        },
      });
      schema = build(namespace);
      alternate = build(`${namespace}_other`);
      const plugin = auth.createAuthPlugin({
        WorkItem: { id: (_, args, ctx) => !ctx.denied, version: (_, args, ctx) => !ctx.hideVersion },
        Mutation: { additem: (_, args, context) => context.allowed },
      }, { defaultPolicy: 'ALLOW' });
      plugin.onSchemaChange({ schema });
      plugin.onSchemaChange({ schema: alternate });
      if (sql) await api.initializeDatabase();
      else {
        await model.createCollection();
        await adapter.initialize();
      }
    }, 30000);

    beforeEach(async () => {
      committed.length = events.length = errors.length = 0;
      if (sql) await pool.query(`TRUNCATE "${namespace}"."WorkItem" CASCADE`);
      else await connection.model('WorkItem').deleteMany({});
    });

    afterAll(async () => {
      if (connection) { await connection.dropDatabase(); await connection.close(); }
      if (pool) { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); await pool.end(); }
    });

    test('persists public errors and metadata without exposing values from drivers or domain hooks', async () => {
      if (sql) await pool.query(`CREATE UNIQUE INDEX unique_name ON "${namespace}"."WorkItem" (name)`);
      else await connection.model('WorkItem').collection.createIndex({ name: 1 }, { unique: true });
      controller.onSaving = (row, args) => {
        if (args.name === 'invalid') throw Object.assign(new Error('protected VAT number'), {
          extensions: { code: 'INVALID_VAT', status: 400 },
        });
      };
      try {
        const command = 'additemAsync(input:{name:"unique-value"})';
        await waitFor(await submit(command), { status: 'SUCCEEDED' });
        await waitFor(await submit(command), { status: 'FAILED', errorCode: 'DUPLICATE_KEY' });
        for (const mutation of ['additemAsync(input:{name:"invalid"})', 'transactionAsync(operations:[{additem:{name:"invalid"}}])']) {
          await waitFor(await submit(mutation), { status: 'FAILED', errorCode: 'INVALID_VAT' });
        }
        // The receipt can already be visible while the writer still awaits its acknowledgement.
        await expect.poll(() => errors.map(x => x.errorCode).sort()).toEqual(['DUPLICATE_KEY', 'INVALID_VAT', 'INVALID_VAT']);
        expect(JSON.stringify(errors)).not.toMatch(/protected|unique-value|stack/);
      } finally {
        delete controller.onSaving;
        if (sql) await pool.query(`DROP INDEX "${namespace}".unique_name`);
        else await connection.model('WorkItem').collection.dropIndex('name_1');
      }
    });

    test('concurrent retries recover a single receipt and the current read policy governs its top-level IDs', async () => {
      const key = randomUUID();
      const command = `transactionAsync(idempotencyKey:"${key}",operations:[{additem:{name:"one"}},{additem:{name:"two"}}])`;
      const ids = await Promise.all(Array.from({ length: 8 }, () => submit(command)));
      expect(new Set(ids).size).toBe(1);
      const [jobId] = ids;
      await waitFor(jobId, { status: 'SUCCEEDED', committed: 2 });
      const query = `{mutationJob(jobId:"${jobId}"){ createdAt finishedAt results { id operationIndex operation } }}`;
      const receipt = await run(query);
      expect(Date.parse(receipt.finishedAt)).toBeGreaterThanOrEqual(Date.parse(receipt.createdAt));
      const byName = (await rows()).sort((a, b) => a.name.localeCompare(b.name));
      expect(byName).toHaveLength(2);
      expect(receipt.results).toEqual(byName.map(({ id }, operationIndex) => ({ id, operation: 'additem', operationIndex })));
      expect(await submit(command)).toBe(jobId);
      expect((await run(query, { ...actor, denied: true })).results.map(x => x.id)).toEqual([null, null]);
      expect(await run(query, other)).toBeNull();
      const gone = await submit(`deleteitemAsync(id:"${byName[0].id}", version:1)`);
      await waitFor(gone, { status: 'SUCCEEDED', committed: 1 });
      await waitFor(await submit(`deleteitemAsync(id:"${byName[0].id}", version:1)`), { status: 'SUCCEEDED', committed: 0 });
      expect((await run(query)).results.map(x => x.id)).toEqual([null, byName[1].id]);
      expect((await run(query.replace(jobId, gone))).results).toEqual([{ id: null, operationIndex: 0, operation: 'deleteitem' }]);
    });

    test('isolates the same submission key by opaque owner and namespace in one receipt store', async () => {
      const command = `additemAsync(idempotencyKey:"${randomUUID()}", input:{name:"shared"})`;
      const clients = [[actor, schema], [other, schema], [actor, alternate]];
      const ids = await Promise.all(clients.map(([ctx, target]) => submit(command, ctx, target)));
      expect(new Set(ids).size).toBe(3);
      for (const [index, [ctx, target]] of clients.entries()) {
        await waitFor(ids[index], { status: 'SUCCEEDED', committed: 1 }, ctx, target);
        expect(await submit(command, ctx, target)).toBe(ids[index]);
        for (const id of ids) {
          if (id === ids[index]) continue;
          expect(await run(`{ mutationJob(jobId:"${id}") {
            jobId operation status createdAt finishedAt committed errorCode results { id }
          } }`, ctx, target)).toBeNull();
        }
      }
      expect(await rows()).toHaveLength(3);
    });

    test('recovers an accepted job after an HTTP response is lost without a second insert', async () => {
      const key = randomUUID();
      let accepted;
      const server = createServer(async (request, response) => {
        let body = '';
        for await (const chunk of request) body += chunk;
        const { query: source } = JSON.parse(body);
        const result = await graphql({ schema, source, contextValue: actor });
        if (!accepted) {
          accepted = result;
          response.destroy();
          return;
        }
        response.end(JSON.stringify(result));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const post = title => fetch(`http://127.0.0.1:${server.address().port}/graphql`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: `mutation {additemAsync(idempotencyKey:"${key}", input:{name:"${title}"}){jobId}}` }),
      }).then(response => response.json());
      try {
        await expect(post('once')).rejects.toThrow();
        expect(accepted.errors).toBeUndefined();
        const retry = await post('once');
        expect(retry).toEqual(accepted);
        const { jobId } = retry.data.additemAsync;
        await waitFor(jobId, { status: 'SUCCEEDED', committed: 1 });
        expect((await post('other')).errors[0].extensions.code).toBe('IDEMPOTENCY_CONFLICT');
        expect(await rows()).toEqual([{ name: 'once', id: expect.any(String), version: 1 }]);
      } finally {
        server.close();
        server.closeAllConnections();
      }
    });

    test('returns a private handle before commit and publishes only once the write is visible', async () => {
      const hold = Promise.withResolvers();
      let inside = false;
      controller.onSaved = async () => { inside = true; await hold.promise; };
      let jobId;
      try {
        jobId = await submit('additemAsync(input:{name:"delayed"})');
        await expect.poll(() => inside, { timeout: 5000 }).toBe(true);
        expect(await status(jobId)).toMatchObject({ status: 'RUNNING', total: 1, committed: 0 });
        expect(await status(jobId, other)).toBeNull();
        expect(await status(jobId, actor, alternate)).toBeNull();
        expect(await rows()).toEqual([]);
        expect(committed).toEqual([]);
        expect(events).toEqual([]);
      } finally {
        hold.resolve();
        delete controller.onSaved;
      }
      await waitFor(jobId, { status: 'SUCCEEDED', committed: 1, errorCode: null });
      await expect.poll(() => committed).toEqual(['delayed']);
      await expect.poll(() => events).toEqual(['CREATED']);
      expect(await rows()).toEqual([{ id: expect.any(String), name: 'delayed', version: 1 }]);
      expect(await status(jobId, other)).toBeNull();
    }, 15000);

    test('shares version checks and post-commit semantics for updates, transitions and deletes', async () => {
      const { id } = await run('mutation { additem(input:{name:"created"}) { id } }');
      const update = `updateitemAsync(input:{id:"${id}", version:1, name:"updated"})`;
      await waitFor(await submit(update), { status: 'SUCCEEDED', committed: 1 });
      await waitFor(await submit(update), { status: 'FAILED', committed: 0, errorCode: 'VERSION_CONFLICT' });
      await waitFor(await submit(`close_itemAsync(input:{id:"${id}", version:2})`), { status: 'SUCCEEDED', committed: 1 });
      expect(await run('{ items { name state version } }')).toEqual([{ name: 'updated', state: 'CLOSED', version: 3 }]);
      await waitFor(await submit(`deleteitemAsync(id:"${id}", version:3)`), { status: 'SUCCEEDED', committed: 1 });
      await expect.poll(() => committed).toEqual(['created', 'updated', 'close', 'delete']);
      expect(events).toEqual(['CREATED', 'UPDATED', 'UPDATED']);
      expect(await rows()).toEqual([]);
    }, 15000);

    test('counts committed transaction entries and rolls the entire next transaction back on a stale revision', async () => {
      const { id } = await run('mutation { additem(input:{name:"initial"}) { id version } }');
      committed.length = events.length = errors.length = 0;
      const submitTransaction = version => submit(`transactionAsync(operations:[
        {additem:{name:"addition"}}, {updateitem:{id:"${id}", version:${version}, name:"revision"}}
      ])`);
      await waitFor(await submitTransaction(1), { status: 'SUCCEEDED', total: 2, committed: 2 });
      await expect.poll(() => committed).toEqual(['addition', 'revision']);
      await expect.poll(() => events).toEqual(['CREATED', 'UPDATED']);
      const items = await rows();
      expect(items.find(row => row.id === id)).toMatchObject({ name: 'revision', version: 2 });
      await waitFor(await submitTransaction(1), {
        status: 'FAILED', total: 2, committed: 0, errorCode: 'VERSION_CONFLICT', operationIndex: 1,
      });
      expect(await rows()).toHaveLength(items.length);
      expect(committed).toEqual(['addition', 'revision']);
      expect(events).toEqual(['CREATED', 'UPDATED']);
    }, 15000);

    test('best effort captures the final committed revision when a hook changes the same record', async () => {
      controller.onSaved = async (record, args, session, context) => {
        const id = String(record._id ?? record.id);
        await api.updateObject('WorkItem', { id, version: 1, name: 'normalized' }, session, context);
      };
      try {
        const jobId = await submit('transactionAsync(bestEffort:true, operations:[{additem:{name:"raw"}}])');
        await waitFor(jobId, { status: 'SUCCEEDED', committed: 1 });
        const [{ id }] = await rows();
        expect(await rows()).toEqual([{ id, name: 'normalized', version: 2 }]);
        await run(`mutation { updateitem(input:{id:"${id}",version:2,name:"later"}) { version } }`);
        expect((await progress(jobId)).results).toEqual([
          { operationIndex: 0, operation: 'additem', id, version: 2, committed: true, errorCode: null },
        ]);
      } finally {
        delete controller.onSaved;
      }
    }, 15000);

    test('best effort preserves each written revision across a stale row, a transition and a later edit', async () => {
      const { id } = await run('mutation { additem(input:{name:"initial"}) { id } }');
      committed.length = events.length = 0;
      // A controller can alter the object returned to the caller after the database write.
      controller.onUpdated = record => { record.version = 77; };
      controller.onSaved = record => { record.version = 88; };
      let jobId;
      try {
        jobId = await submit(`transactionAsync(bestEffort:true, operations:[
          {updateitem:{id:"${id}", version:1, name:"revision"}},
          {updateitem:{id:"${id}", version:1, name:"stale"}},
          {close_item:{id:"${id}", version:2}},
          {additem:{name:"addition"}}
        ])`);
        await waitFor(jobId, { status: 'PARTIAL', total: 4, committed: 3 });
        await expect.poll(() => committed).toEqual(['revision', 'close', 'addition']);
        await expect.poll(() => events).toEqual(['UPDATED', 'UPDATED', 'CREATED']);
      } finally {
        delete controller.onUpdated;
        delete controller.onSaved;
      }
      const items = await run('{ items { id name state version } }');
      expect(items).toHaveLength(2);
      expect(items).toContainEqual({ id, name: 'revision', state: 'CLOSED', version: 3 });
      const addition = items.find(row => row.name === 'addition');
      expect(addition).toMatchObject({ id: expect.any(String), version: 1 });
      expect(await run(`mutation { updateitem(input:{id:"${id}",version:3,name:"later"}) { version } }`)).toEqual({ version: 4 });
      expect(await progress(jobId)).toEqual({
        status: 'PARTIAL', total: 4, processed: 4, committed: 3,
        results: [
          { operationIndex: 0, operation: 'updateitem', id, version: 2, committed: true, errorCode: null },
          { operationIndex: 1, operation: 'updateitem', id: null, version: null, committed: false, errorCode: 'VERSION_CONFLICT' },
          { operationIndex: 2, operation: 'close_item', id, version: 3, committed: true, errorCode: null },
          { operationIndex: 3, operation: 'additem', id: addition.id, version: 1, committed: true, errorCode: null },
        ],
      });
    }, 15000);

    test('best effort shows only settled rows during execution and rolls back an onSaved refusal alone', async () => {
      const hold = Promise.withResolvers();
      let inside = false;
      controller.onSaved = async record => {
        if (record.name !== 'refused') return;
        inside = true;
        await hold.promise;
        throw Object.assign(new Error('private refusal'), { extensions: { status: 400, code: 'INVALID_ITEM' } });
      };
      let jobId;
      try {
        jobId = await submit(`transactionAsync(bestEffort:true, operations:[
          {additem:{name:"first"}}, {additem:{name:"refused"}}, {additem:{name:"last"}}
        ])`);
        await expect.poll(() => inside, { timeout: 5000 }).toBe(true);
        const initial = await rows();
        expect(initial).toEqual([{ id: expect.any(String), name: 'first', version: 1 }]);
        expect(await progress(jobId)).toEqual({
          status: 'RUNNING', total: 3, processed: 1, committed: 1,
          results: [{ operationIndex: 0, operation: 'additem', id: initial[0].id, version: 1, committed: true, errorCode: null }],
        });
        expect(committed).toEqual(['first']);
      } finally {
        hold.resolve();
        delete controller.onSaved;
      }
      await waitFor(jobId, { status: 'PARTIAL', committed: 2 });
      expect(await progress(jobId)).toMatchObject({
        processed: 3, results: [
          { operationIndex: 0, committed: true },
          { operationIndex: 1, committed: false, id: null, version: null, errorCode: 'INVALID_ITEM' },
          { operationIndex: 2, committed: true },
        ],
      });
      expect((await rows()).map(row => row.name).sort()).toEqual(['first', 'last']);
      await expect.poll(() => committed).toEqual(['first', 'last']);
      await expect.poll(() => events).toEqual(['CREATED', 'CREATED']);
    }, 15000);

    test('best effort rechecks current list scope, ID and version grants for every receipt read', async () => {
      const jobId = await submit('transactionAsync(bestEffort:true, operations:[{additem:{name:"visible"}}])');
      await waitFor(jobId, { status: 'SUCCEEDED', committed: 1 });
      const [{ id }] = await rows();
      const result = async changes => (await progress(jobId, { ...actor, ...changes })).results[0];
      expect(await result({})).toMatchObject({ id, version: 1 });
      expect(await result({ hideVersion: true })).toMatchObject({ id, version: null });
      expect(await result({ denied: true })).toMatchObject({ id: null, version: null });
      expect(await result({ onlyName: 'other' })).toMatchObject({ id: null, version: null });
      expect(await result({ onlyName: 'visible' })).toMatchObject({ id, version: 1 });
      expect(await progress(jobId, other)).toBeNull();
      await run(`mutation { deleteitem(id:"${id}", version:1) { id } }`);
      expect(await result({})).toMatchObject({ id: null, version: null });
    }, 15000);

    test('best effort records every failure when no operation succeeds', async () => {
      refreshed = { allowed: false };
      try {
        const jobId = await submit('transactionAsync(bestEffort:true, operations:[{additem:{name:"one"}},{additem:{name:"two"}}])');
        await waitFor(jobId, { status: 'FAILED', committed: 0 });
        expect(await progress(jobId)).toEqual({
          status: 'FAILED', total: 2, processed: 2, committed: 0,
          results: [0, 1].map(operationIndex => ({
            operationIndex, operation: 'additem', id: null, version: null, committed: false, errorCode: 'FORBIDDEN',
          })),
        });
        expect(await rows()).toEqual([]);
        expect(committed).toEqual([]);
        expect(events).toEqual([]);
      } finally {
        refreshed = undefined;
      }
    }, 15000);

    test('best effort refreshes mutation permission between commits', async () => {
      const original = controller.onSaveCommitted;
      const attempted = [];
      controller.onSaving = record => { attempted.push(record.name); };
      controller.onSaveCommitted = record => {
        original(record);
        refreshed = { allowed: false };
      };
      try {
        const jobId = await submit('transactionAsync(bestEffort:true, operations:[{additem:{name:"first"}},{additem:{name:"blocked"}}])');
        await waitFor(jobId, { status: 'PARTIAL', committed: 1 });
        expect(await progress(jobId)).toMatchObject({
          processed: 2, results: [
            { operationIndex: 0, committed: true, version: 1 },
            { operationIndex: 1, committed: false, id: null, version: null, errorCode: 'FORBIDDEN' },
          ],
        });
        expect(attempted).toEqual(['first']);
        expect(committed).toEqual(['first']);
        expect(await rows()).toEqual([{ id: expect.any(String), name: 'first', version: 1 }]);
      } finally {
        controller.onSaveCommitted = original;
        delete controller.onSaving;
        refreshed = undefined;
      }
    }, 15000);

    test.each([
      ['mutation permission', { allowed: false }],
      ['owner key', { grant: other.grant }],
    ])('rejects a changed %s in the fresh execution context before writing', async (_, change) => {
      refreshed = change;
      let attempts = 0;
      controller.onSaving = () => { attempts++; };
      try {
        const jobId = await submit('additemAsync(input:{name:"revoked"})');
        await waitFor(jobId, { status: 'FAILED', committed: 0, errorCode: 'FORBIDDEN' });
        expect(await status(jobId, other)).toBeNull();
        expect(attempts).toBe(0);
        expect(await rows()).toEqual([]);
        expect(committed).toEqual([]);
        expect(events).toEqual([]);
        await expect.poll(() => errors.filter(error => error.jobId === jobId)).toEqual([
          { jobId, operation: 'additem', phase: 'execute', errorCode: 'FORBIDDEN' },
        ]);
      } finally {
        refreshed = undefined;
        delete controller.onSaving;
      }
    }, 15000);

    test.skipIf(!sql)('a confirmed commit-time abort followed by a denied retry reports the final failure', async () => {
      // This deferred error aborts COMMIT after the first attempt has staged its success receipt.
      await pool.query(`
        CREATE FUNCTION "${namespace}".conflict() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'serialization failure' USING ERRCODE = '40001'; END $$;
        CREATE CONSTRAINT TRIGGER conflict AFTER INSERT ON "${namespace}"."WorkItem"
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "${namespace}".conflict()
      `);
      let attempts = 0;
      controller.onSaved = () => {
        attempts++;
        if (attempts > 1) throw new auth.ForbiddenError();
      };
      try {
        await waitFor(await submit('additemAsync(input:{name:"retry"})'), {
          status: 'FAILED', committed: 0, errorCode: 'FORBIDDEN',
        });
        expect(attempts).toBe(2);
        expect(await rows()).toEqual([]);
        expect(committed).toEqual([]);
        expect(events).toEqual([]);
      } finally {
        delete controller.onSaved;
        await pool.query(`DROP FUNCTION "${namespace}".conflict() CASCADE`);
      }
    }, 15000);
  });
}
