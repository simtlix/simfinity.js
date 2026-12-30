import { randomUUID } from 'node:crypto';
import { GraphQLBoolean, GraphQLID, GraphQLObjectType, GraphQLScalarType, GraphQLString, graphql } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, createMongoAdapter, createRuntime, MAX_RECORD_VERSION } from '@simtlix/simfinity-js';
import { createPostgres } from '@simtlix/simfinity-postgres';

const mongo = process.env.SIMFINITY_MONGODB_URI;
const postgres = process.env.SIMFINITY_POSTGRES_URI;
const writer = { id: 'writer', workspace: 'north', tenant: 'one', grant: randomUUID() };
const eq = (field, value) => ({ conditions: [{ field, value }] });
const where = { OR: [
  eq('kind', 'company'),
  { AND: [eq('kind', 'person'), eq('role', 'partner')] },
] };
const eligible = {
  tenant: 'one', workspace: 'north', visible: true, editable: true,
  kind: 'company', role: 'client', description: 'old', version: 1,
};
const protectedData = {
  type: GraphQLString, extensions: { readOnly: true, queryable: false },
};
const DateTime = new GraphQLScalarType({ name: 'DateTime', serialize: value => new Date(value).toISOString() });

for (const engine of ['mongodb', 'postgres']) {
  const sql = engine === 'postgres';
  describe.skipIf(!(sql ? postgres : mongo))(`generated scoped set update on ${engine}`, () => {
    const namespace = 'sets_' + randomUUID().replaceAll('-', '');
    const table = `"${namespace}"."Contact"`;
    const statements = [];
    const events = [];
    const batches = [];
    const callbackErrors = [];
    let connection;
    let collection;
    let pool;
    let schema;
    let revoked;
    let committed;
    let failCallback;
    const execute = (source, variableValues, contextValue = writer) => graphql({ schema, source, variableValues, contextValue });
    const run = async (...args) => {
      const result = await execute(...args);
      expect(result.errors).toBeUndefined();
      return Object.values(result.data)[0];
    };
    const update = `mutation Set($where: QLFilterGroup!) {
      updateManycontact(where: $where, patch: { description: "new" }) { matchedCount modifiedCount }
    }`;
    const start = `mutation Start($where: QLFilterGroup!) {
      updateManycontactAsync(where: $where, patch: { description: "new" }) { jobId }
    }`;
    const waitFor = (jobId, expected) => expect.poll(() => run(`query Poll($jobId: ID!) {
      mutationJob(jobId: $jobId) { status committed matchedCount modifiedCount errorCode }
    }`, { jobId }), { interval: 20, timeout: 5000 }).toEqual(expected);

    // Trace every statement against the business table independently of the job store.
    const singleWrite = () => {
      expect(statements).toHaveLength(1);
      if (sql) {
        expect(statements[0].match(/\bUPDATE\b/g)).toHaveLength(1);
        expect(statements[0]).not.toMatch(/\bid\b|\bLIMIT\b|\bOFFSET\b/i);
      } else {
        expect(statements[0]).toMatchObject({ autocommit: false, updates: [{ multi: true }] });
        expect(JSON.stringify(statements[0].updates[0].q)).not.toContain('"_id"');
      }
    };
    const seed = async rows => {
      const input = rows.map(row => ({ ...eligible, ...row }));
      if (sql) {
        await pool.query(`INSERT INTO ${table} (tenant, workspace, visible, editable, kind, role, description, version)
          SELECT tenant, workspace, visible, editable, kind, role, description, version FROM jsonb_to_recordset($1)
            AS r(tenant text, workspace text, visible boolean, editable boolean, kind text, role text, description text, version bigint)`,
        [JSON.stringify(input)]);
      } else await collection.insertMany(input);
      statements.length = 0;
      committed = false;
    };
    const readAll = async () => sql
      ? (await pool.query(`SELECT tenant, workspace, visible, editable, kind, role, description,
          version::double precision, "updatedAt" FROM ${table}`)).rows
      : collection.find({}).toArray();

    beforeAll(async () => {
      const Contact = new GraphQLObjectType({
        name: 'Contact',
        fields: {
          id: { type: GraphQLID }, tenant: protectedData, workspace: protectedData,
          visible: { ...protectedData, type: GraphQLBoolean }, editable: { ...protectedData, type: GraphQLBoolean },
          kind: { type: GraphQLString, extensions: { updateMany: false } },
          role: { type: GraphQLString, extensions: { updateMany: false } },
          description: { type: GraphQLString, extensions: { validations: { UPDATE: [{
            validate(type, field, value) { if (value === 'invalid') throw new Error('Rejected by field validator'); },
          }] } } },
          updatedAt: { type: DateTime, extensions: { readOnly: true } },
        },
        extensions: {
          concurrency: { mode: 'optimistic' },
          updateMany: { updatedAt: 'updatedAt' },
          scope: {
            update_many: async ({ args, context, session }) => {
              await context.beforeScope?.(session);
              args.editable = { value: true };
              if (context.writableRole) args.role = { value: context.writableRole };
              if (context.allowedRoles) args.OR = context.allowedRoles.map(role => eq('role', role));
            },
            find: ({ args, context }) => {
              args.tenant = { value: context.tenant };
              args.workspace = { value: context.workspace };
              args.visible = { value: true };
              if (context.role) args.AND = [eq('role', context.role)];
              if (context.direct) args.AND.push({ OR: [
                { conditions: [{ field: 'kind', value: 'company' }, { field: 'role', operator: 'NIN', value: ['private'] }] },
                { conditions: [{ field: 'role', operator: 'IN', value: context.direct }] },
              ] });
            },
          },
        },
      });
      let model = null;
      if (sql) {
        pool = new pg.Pool({ connectionString: postgres });
        pool.on('connect', client => {
          const query = client.query.bind(client);
          client.query = (...args) => {
            const text = typeof args[0] === 'string' ? args[0] : args[0].text;
            if (text.includes(table)) statements.push(text);
            if (text === 'COMMIT') return query(...args).then(result => {
              committed = result.command === 'COMMIT';
              return result;
            });
            return query(...args);
          };
        });
      } else {
        connection = await mongoose.createConnection(mongo, {
          dbName: namespace, monitorCommands: true, autoCreate: false, autoIndex: false,
        }).asPromise();
        model = connection.model('Contact', new mongoose.Schema({
          tenant: String, workspace: String, visible: Boolean, editable: Boolean, kind: String, role: String,
          description: String, version: Number, updatedAt: Date,
        }));
        await model.createCollection();
        collection = model.collection;
        connection.getClient().on('commandStarted', ({ commandName, command }) => {
          if (command[commandName] === collection.name) statements.push(command);
        });
        connection.getClient().on('commandSucceeded', ({ commandName }) => {
          if (commandName === 'commitTransaction') committed = true;
        });
      }
      const adapter = !sql && createMongoAdapter({ referentialIntegrity: 'transactional' });
      const api = sql ? createPostgres({ pool, schema: namespace }) : createRuntime(adapter);
      const controller = {
        onUpdateManyCommitted(counts, context) {
          batches.push({ counts, actor: context.id, committed });
          if (failCallback) throw new Error('Delivery failed');
        },
      };
      api.connect(model, Contact, 'contact', 'contacts', controller);
      const Note = new GraphQLObjectType({
        name: 'Note',
        extensions: { scope: { find: ({ args, context }) => { args.workspace = { value: context.workspace }; } } },
        fields: { id: { type: GraphQLID }, workspace: protectedData, text: { type: GraphQLString } },
      });
      const noteModel = connection?.model('Note', new mongoose.Schema({ workspace: String, text: String }));
      if (noteModel) await noteModel.createCollection();
      api.connect(noteModel ?? null, Note, 'note', 'notes', controller);
      api.configureAfterCommit({ onError: (error, info) => { callbackErrors.push({ error, info }); } });
      api.configureEntityChanges({
        namespace, revision: 'v1',
        transport: { publish: (_, event) => { events.push(event); }, subscribe: () => () => {} },
      });
      schema = api.createSchema(null, null, null, {
        entityChanges: 'typed',
        asyncMutations: {
          namespace,
          ownerKey: ctx => ctx.grant,
          context: grant => grant === writer.grant ? { ...writer, deny: revoked } : null,
        },
      });
      const grant = key => (_, args, ctx) => ctx.deny !== key;
      auth.createAuthPlugin({
        RootQueryType: { contacts: grant('list') },
        Mutation: {
          updatecontact: grant('ordinary'), updateManycontact: grant('set'), updateManycontactAsync: true,
          updateManynote: true, updateManynoteAsync: true,
        },
        Contact: { kind: grant('filter'), role: grant('nested'), description: grant('patch') },
      }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
      if (sql) await api.initializeDatabase();
      else await adapter.initialize();
    }, 30000);

    beforeEach(async () => {
      revoked = undefined;
      failCallback = false;
      events.length = batches.length = callbackErrors.length = 0;
      if (sql) await pool.query(`TRUNCATE ${table}`);
      else await collection.deleteMany({});
    });

    afterAll(async () => {
      if (connection) { await connection.dropDatabase(); await connection.close(); }
      if (pool) { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); await pool.end(); }
    });

    it.each(['sync', 'async'])('executes one %s scoped command and invalidates once after commit', async mode => {
      const size = 3000;
      const counts = { matchedCount: size + 1, modifiedCount: size + 1 };
      await seed([
        ...Array.from({ length: size }, () => ({})),
        { kind: 'person', role: 'partner' },
        { kind: 'person' }, { visible: false }, { editable: false },
        { kind: 'person', role: 'partner', workspace: 'south' },
        { tenant: 'two', version: MAX_RECORD_VERSION },
      ]);
      if (mode === 'sync') expect(await run(update, { where })).toEqual(counts);
      else {
        const { jobId } = await run(start, { where });
        await waitFor(jobId, { status: 'SUCCEEDED', committed: 1, ...counts, errorCode: null });
      }
      singleWrite();
      await expect.poll(() => batches).toEqual([{ counts, actor: writer.id, committed: true }]);
      expect(events).toEqual([]);
      const all = await readAll();
      const changed = all.filter(row => row.description === 'new');
      expect(changed).toHaveLength(size + 1);
      expect(changed.every(row => row.tenant === writer.tenant && row.workspace === writer.workspace
        && row.editable && row.visible && (row.kind === 'company' || row.role === 'partner'))).toBe(true);
      expect(changed.every(row => row.version === 2 && row.updatedAt instanceof Date)).toBe(true);
      expect(new Set(changed.map(row => row.updatedAt.getTime())).size).toBe(1);
      const untouched = all.filter(row => row.description === 'old' && row.updatedAt == null);
      expect(untouched.map(row => row.version).sort()).toEqual([1, 1, 1, 1, MAX_RECORD_VERSION]);
    }, 15000);

    it('recovers one set by key, retaining array order and ignoring object order', async () => {
      await seed([{}]);
      const keyed = start.replace('where: $where', `idempotencyKey: "${randomUUID()}", where: $where`);
      const { jobId } = await run(keyed, { where });
      await waitFor(jobId, { status: 'SUCCEEDED', committed: 1, matchedCount: 1, modifiedCount: 1, errorCode: null });
      const reordered = { OR: [{ conditions: [{ value: 'company', field: 'kind' }] }, where.OR[1]] };
      expect(await run(keyed, { where: reordered })).toEqual({ jobId });
      const changed = await execute(keyed, { where: { OR: [...where.OR].reverse() } });
      expect(changed.errors[0].extensions.code).toBe('IDEMPOTENCY_CONFLICT');
      await expect.poll(() => batches).toHaveLength(1);
      singleWrite();
      expect((await readAll())[0].version).toBe(2);
    });

    it('makes ordinary optimistic writes stale, including after setting an equal value', async () => {
      await seed([{ description: 'new' }]);
      const [seen] = await run('{ contacts { id version } }');
      expect(await run(update, { where })).toEqual({ matchedCount: 1, modifiedCount: 1 });
      const stale = await execute(`mutation { updatecontact(input: {
        id: "${seen.id}", version: ${seen.version}, description: "stale"
      }) { id } }`);
      expect(stale.errors?.[0].extensions.code).toBe('VERSION_CONFLICT');
      expect(await run('{ contacts { description version } }')).toEqual([{ description: 'new', version: 2 }]);
    });

    it('a readable row outside write scope yields zero matches and no invalidation', async () => {
      await seed([{ editable: false }]);
      expect(await run('{ contacts { id } }')).toHaveLength(1);
      expect(await run(update, { where })).toEqual({ matchedCount: 0, modifiedCount: 0 });
      expect(batches).toEqual([]);
      expect(events).toEqual([]);
      expect(await readAll()).toMatchObject([{ description: 'old', version: 1 }]);
    });

    it.each(['sync', 'async'])('uses the existing find scope alone for %s sets', async mode => {
      const text = randomUUID();
      if (sql) await pool.query(`INSERT INTO "${namespace}"."Note" (workspace, text) VALUES ('north', $1), ('south', $1)`, [text]);
      else await connection.model('Note').collection.insertMany([{ workspace: 'north', text }, { workspace: 'south', text }]);
      const args = '(where: {conditions: [{field: "text", value: $text}]}, patch: {text: "changed"})';
      const counts = { matchedCount: 1, modifiedCount: 1 };
      if (mode === 'sync') {
        expect(await run(`mutation($text:QLValue!) { updateManynote${args} { matchedCount modifiedCount } }`, { text })).toEqual(counts);
      } else {
        const job = await run(`mutation($text:QLValue!) { updateManynoteAsync${args} { jobId } }`, { text });
        await waitFor(job.jobId, { status: 'SUCCEEDED', committed: 1, errorCode: null, ...counts });
      }
      // The success receipt can be visible before the post-commit callback runs.
      await expect.poll(() => batches).toEqual([{ counts, actor: writer.id, committed: true }]);
      const list = 'query($text:QLValue!) { notes(text:{value:$text}) { text } }';
      expect(await run(list, { text })).toEqual([]);
      expect(await run(list, { text }, { ...writer, workspace: 'south' })).toEqual([{ text }]);
    });

    it('excludes a blocked assignment from both roots while retaining filter access', async () => {
      await seed([{}]);
      for (const source of [update, start]) {
        const result = await execute(source.replace('description: "new"', 'kind: "person"'), { where });
        expect(result.errors[0].message).toContain('ContactSetPatch');
      }
      expect(statements).toEqual([]);
      expect(batches).toEqual([]);
    });

    it('reports an unversioned no-op without invalidating or publishing', async () => {
      if (sql) await pool.query(`INSERT INTO "${namespace}"."Note" (workspace, text) VALUES ('north', 'same')`);
      else await connection.model('Note').collection.insertOne({ workspace: writer.workspace, text: 'same' });
      const result = await run(`mutation {
        updateManynote(where: {conditions: [{field: "text", value: "same"}]}, patch: {text: "same"}) {
          matchedCount modifiedCount
        }
      }`);
      expect(result).toEqual({ matchedCount: 1, modifiedCount: 0 });
      expect(batches).toEqual([]);
      expect(events).toEqual([]);
    });

    it('retains the editable predicate when a concurrent writer removes permission mid-operation', async () => {
      await seed([{}]);
      let attempts = 0;
      const beforeScope = async session => {
        if (++attempts > 1) return;
        // Pin the first attempt's snapshot, then revoke edit access on a different connection.
        if (sql) {
          await session.query(`SELECT editable FROM ${table}`);
          await pool.query(`UPDATE ${table} SET editable = false, version = 2`);
        } else {
          await collection.findOne({}, { session });
          await collection.updateOne({}, { $set: { editable: false, version: 2 } });
        }
      };
      expect(await run(update, { where }, { ...writer, beforeScope })).toEqual({ matchedCount: 0, modifiedCount: 0 });
      expect(attempts).toBe(2);
      expect(await readAll()).toMatchObject([{ editable: false, description: 'old', version: 2 }]);
      expect(batches).toEqual([]);
    });

    it('preserves an empty direct grant under OR and excludes restricted records', async () => {
      await seed([{}, { role: 'private' }, { role: 'private', workspace: 'south' }, { role: 'partner', kind: 'person' }]);
      expect(await run(update, { where }, { ...writer, direct: [] })).toEqual({ matchedCount: 1, modifiedCount: 1 });
      singleWrite();
      expect((await readAll()).filter(row => row.description === 'new')).toMatchObject([{ role: 'client' }]);
    });

    it('requires both scalar conditions in the additional write scope', async () => {
      await seed([{ role: 'partner' }, { role: 'partner', editable: false }, { role: 'client' }]);
      expect(await run(update, { where }, { ...writer, writableRole: 'partner' })).toEqual({ matchedCount: 1, modifiedCount: 1 });
      singleWrite();
      const rows = await readAll();
      expect(rows.filter(row => row.description === 'new')).toMatchObject([{ role: 'partner', editable: true, version: 2 }]);
      expect(rows.filter(row => row.description === 'old').map(row => row.version)).toEqual([1, 1]);
    });

    it('intersects independent client, read and additional write disjunctions', async () => {
      await seed([{}, { role: 'private' }, { role: 'partner' }, { role: 'partner', kind: 'person' },
        { role: 'partner', editable: false }, { role: 'partner', workspace: 'south' }]);
      const context = { ...writer, direct: ['private'], allowedRoles: ['partner', 'other'] };
      expect(await run(update, { where }, context)).toEqual({ matchedCount: 1, modifiedCount: 1 });
      singleWrite();
      expect((await readAll()).filter(row => row.description === 'new')).toMatchObject([
        { role: 'partner', kind: 'company', workspace: 'north', editable: true },
      ]);
    });

    it('keeps the caller predicate even if a read scope replaces AND', async () => {
      await seed([{}, { kind: 'person' }, { role: 'partner' }, { editable: false }]);
      expect(await run(update, { where }, { ...writer, role: 'client' })).toEqual({ matchedCount: 1, modifiedCount: 1 });
      singleWrite();
      expect((await readAll()).filter(row => row.description === 'new')).toMatchObject([
        { kind: 'company', role: 'client', editable: true },
      ]);
    });

    it('applies the same field validation before persistence as an ordinary write', async () => {
      await seed([{}]);
      const invalid = await execute(update.replace('"new"', '"invalid"'), { where });
      expect(invalid.errors?.[0].message).toBe('Rejected by field validator');
      expect(statements).toEqual([]);
      expect(batches).toEqual([]);
    });

    it('rejects incomplete predicates and protected workspace filters before issuing a command', async () => {
      await seed([{}]);
      for (const invalid of [{ OR: [{}, where] }, eq('workspace', 'north'), eq('unknown', true)]) {
        expect((await execute(update, { where: invalid })).errors).toHaveLength(1);
      }
      expect(statements).toEqual([]);
      expect(batches).toEqual([]);
    });

    it.each(['list', 'ordinary', 'set', 'filter', 'nested', 'patch'])('requires the %s permission before writing', async deny => {
      await seed([{}]);
      const result = await execute(update, { where }, { ...writer, deny });
      expect(result.errors?.[0].extensions.code).toBe('FORBIDDEN');
      expect(statements).toEqual([]);
      expect(batches).toEqual([]);
    });

    it('checks the live field grant again when an async set runs', async () => {
      await seed([{}]);
      revoked = 'patch';
      const { jobId } = await run(start, { where });
      await waitFor(jobId, { status: 'FAILED', committed: 0, matchedCount: null, modifiedCount: null, errorCode: 'FORBIDDEN' });
      expect(statements).toEqual([]);
      expect(batches).toEqual([]);
    });

    it('keeps a successful job receipt if the post-commit callback fails', async () => {
      await seed([{}]);
      failCallback = true;
      const { jobId } = await run(start, { where });
      await waitFor(jobId, { status: 'SUCCEEDED', committed: 1, matchedCount: 1, modifiedCount: 1, errorCode: null });
      await expect.poll(() => callbackErrors).toMatchObject([{
        error: { message: 'Delivery failed' }, info: { operation: 'update_many', committed: true },
      }]);
      singleWrite();
      expect(batches).toHaveLength(1);
      expect(events).toEqual([]);
    });

    it('one exhausted revision rolls back the whole async write without a partial receipt', async () => {
      await seed([{}, { version: MAX_RECORD_VERSION }]);
      const { jobId } = await run(start, { where });
      await waitFor(jobId, { status: 'FAILED', committed: 0, matchedCount: null, modifiedCount: null, errorCode: 'VERSION_EXHAUSTED' });
      singleWrite();
      const rows = await readAll();
      expect(rows.every(row => row.description === 'old' && row.updatedAt == null)).toBe(true);
      expect(rows.map(row => row.version).sort()).toEqual([1, MAX_RECORD_VERSION]);
      expect(batches).toEqual([]);
      expect(events).toEqual([]);
    });
  });
}
