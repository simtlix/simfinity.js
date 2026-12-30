import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import mongoose from 'mongoose';
import { GraphQLBoolean, GraphQLEnumType, GraphQLID, GraphQLObjectType, GraphQLScalarType, GraphQLString, graphql } from 'graphql';
import { auth, createMongoAdapter, createRuntime, MAX_RECORD_VERSION } from '../../packages/mongodb/src/index.js';

const uri = process.env.SIMFINITY_MONGODB_URI;
const errorCode = code => ({ extensions: { code } });

describe.skipIf(!uri)('MongoDB native set writes', () => {
  let db;
  let sequence = 0;
  const fixture = async ({ versioned = true, configure, collectionCollation } = {}) => {
    const name = `SetRecord${sequence++}`;
    const State = new GraphQLEnumType({ name: 'State', values: { OPEN: { value: 1 }, CLOSED: { value: 2 } } });
    const DateTime = new GraphQLScalarType({ name: 'DateTime', serialize: value => value.toISOString() });
    const type = new GraphQLObjectType({
      name, extensions: {
        ...(versioned && { concurrency: { mode: 'optimistic' } }),
        updateMany: { updatedAt: 'timestamp' },
        scope: { find: ({ args, context }) => { args.workspaceId = { value: context.workspaceId }; } },
      },
      fields: {
        id: { type: GraphQLID }, name: { type: GraphQLString },
        workspaceId: { type: GraphQLID, extensions: { queryable: false, readOnly: true } },
        updatedAt: { type: GraphQLString, extensions: { readOnly: true } },
        timestamp: { type: DateTime, extensions: { readOnly: true } },
        state: { type: State }, category: { type: State },
        member: { type: GraphQLBoolean },
      },
    });
    const shape = new mongoose.Schema({
      workspaceId: { type: mongoose.Schema.Types.ObjectId, required: true },
      name: { type: String, required: true }, updatedAt: String, member: Boolean, timestamp: Date, state: String, category: Number,
      ...(versioned ? { version: { type: Number, required: true } } : {}),
    });
    configure?.(shape);
    const Model = db.model(name, shape);
    if (collectionCollation) await Model.createCollection({ collation: collectionCollation });
    const adapter = createMongoAdapter({ referentialIntegrity: 'transactional' });
    const runtime = createRuntime(adapter);
    runtime.connect(Model, type, 'record', 'records', null, null, {
      initialState: State.getValue('OPEN'),
      actions: { close: { from: State.getValue('OPEN'), to: State.getValue('CLOSED') } },
    });
    const workspaceId = new mongoose.Types.ObjectId();
    const scope = { AND: [{ conditions: [{ field: 'workspaceId', operator: 'EQ', value: String(workspaceId) }] }] };
    const schema = runtime.createSchema();
    await adapter.initialize();
    const execute = (patch, args = scope) => adapter.withTransaction(null, session =>
      adapter.updateMany(Model, type, args, patch, session, { versioned }), Model);
    return { adapter, type, Model, execute, workspaceId, scope, schema };
  };

  beforeAll(async () => {
    db = await mongoose.createConnection(uri, {
      dbName: `set_${randomUUID()}`, monitorCommands: true, autoCreate: false, autoIndex: false,
    }).asPromise();
  });

  afterAll(async () => {
    if (db) { await db.dropDatabase(); await db.close(); }
  });

  test('a Mongoose validator excludes its field while a scoped scalar patch still advances the version and timestamp', async () => {
    const { Model, schema, workspaceId } = await fixture({ configure: shape => shape.path('name').validate(value => value !== 'changed') });
    auth.createAuthPlugin({ Mutation: { updateManyrecord: auth.allow() } }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
    await Model.collection.insertMany([
      { workspaceId, name: 'kept', member: false, version: 1 },
      { workspaceId: new mongoose.Types.ObjectId(), name: 'kept', member: false, version: 1 },
    ]);
    const write = patch => graphql({ schema, contextValue: { workspaceId: String(workspaceId) }, source: `mutation {
      updateManyrecord(where: {conditions: [{field: "name", value: "kept"}]}, patch: ${patch}) { matchedCount modifiedCount }
    }` });
    expect((await write('{name: "changed", member: true}')).errors?.[0].message).toContain('Field "name" is not defined');
    expect(await write('{member: true}')).toEqual({ data: { updateManyrecord: { matchedCount: 1, modifiedCount: 1 } } });
    const rows = await Model.collection.find({}).sort({ _id: 1 }).toArray();
    expect(rows[0]).toMatchObject({ name: 'kept', member: true, timestamp: expect.any(Date), version: 2 });
    expect(rows[1]).toMatchObject({ name: 'kept', member: false, version: 1 });
    expect(rows[1]).not.toHaveProperty('timestamp');

    Model.schema.path('member').validate(value => value === true);
    expect((await write('{member: false}')).errors?.[0]).toMatchObject(errorCode('UNSUPPORTED_UPDATE_MANY'));
    expect(await Model.collection.find({}).sort({ _id: 1 }).toArray()).toEqual(rows);
  });

  test('one guarded command handles ObjectId scope, OR, legacy revisions, literal values and stale ordinary writes', async () => {
    const { Model, workspaceId, scope, adapter, execute } = await fixture();
    const { insertedIds } = await Model.collection.insertMany([
      { workspaceId, name: 'a' }, { workspaceId, name: 'b', version: null }, { workspaceId, name: 'b', version: 5 },
      { workspaceId, name: 'other', version: 1 }, { workspaceId: new mongoose.Types.ObjectId(), name: 'a', version: 1 },
    ]);
    const commands = [];
    const observe = ({ command }) => { if ([command.update, command.find, command.aggregate].includes(Model.collection.name)) commands.push(command); };
    db.getClient().on('commandStarted', observe);
    try {
      expect(await execute({ name: '$field', updatedAt: 'stamp' }, {
        AND: [...scope.AND, { OR: ['a', 'b'].map(value => ({ conditions: [{ field: 'name', operator: 'EQ', value }] })) }],
      })).toEqual({ matchedCount: 3, modifiedCount: 3 });
    } finally {
      db.getClient().off('commandStarted', observe);
    }
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ autocommit: false, updates: [{ multi: true }] });
    const rows = await Model.collection.find({}).sort({ _id: 1 }).toArray();
    expect(rows.map(({ name, version, updatedAt }) => [name, version, updatedAt])).toEqual([
      ['$field', 2, 'stamp'], ['$field', 2, 'stamp'], ['$field', 6, 'stamp'],
      ['other', 1, undefined], ['a', 1, undefined],
    ]);
    await expect(adapter.withTransaction(null, session =>
      adapter.update(Model, insertedIds[0], { name: 'stale' }, session, { expectedVersion: 1 }), Model))
      .rejects.toMatchObject(errorCode('VERSION_CONFLICT'));
    expect(await execute({ name: '$field' })).toEqual({ matchedCount: 4, modifiedCount: 4 });
  });

  test('a single bad revision aborts the whole write instead of silently omitting that row', async () => {
    const { Model, workspaceId, execute } = await fixture();
    await Model.collection.insertOne({ workspaceId, name: 'first', version: 3 });
    const { insertedId } = await Model.collection.insertOne({ workspaceId, name: 'last', version: 1 });
    for (const value of [MAX_RECORD_VERSION, MAX_RECORD_VERSION + 1, 0, -1, 1.5, '1', [1], new mongoose.Types.Decimal128('1')]) {
      await Model.collection.updateOne({ _id: insertedId }, { $set: { version: value } });
      await expect(execute({ member: true })).rejects.toMatchObject(errorCode(
        value === MAX_RECORD_VERSION ? 'VERSION_EXHAUSTED' : 'DATABASE_ERROR',
      ));
      expect(await Model.collection.countDocuments({ member: true })).toBe(0);
      expect((await Model.collection.findOne({ name: 'first' })).version).toBe(3);
    }
    await Model.collection.updateOne({ _id: insertedId }, { $set: { version: MAX_RECORD_VERSION - 1 } });
    expect(await execute({ member: true })).toEqual({ matchedCount: 2, modifiedCount: 2 });
    expect((await Model.collection.findOne({ _id: insertedId })).version).toBe(MAX_RECORD_VERSION);
  });

  test('state predicates match stored state names and a trusted DateTime is persisted as a BSON date', async () => {
    const { Model, workspaceId, scope, execute } = await fixture();
    await Model.collection.insertMany(['OPEN', 'CLOSED'].map(state => ({ workspaceId, name: state, state, version: 1 })));
    const timestamp = new Date('2026-03-25T13:54:20.100Z');
    const args = { AND: [...scope.AND, { conditions: [{ field: 'state', operator: 'EQ', value: 'OPEN' }] }] };
    expect(await execute({ timestamp, category: 2 }, args)).toEqual({ matchedCount: 1, modifiedCount: 1 });
    expect(await Model.collection.findOne({ state: 'OPEN' })).toMatchObject({ version: 2, timestamp, category: 2 });
    expect(await Model.collection.findOne({ state: 'CLOSED' })).not.toHaveProperty('timestamp');
  });

  test('unversioned writes distinguish no-op from zero matches and require an active session', async () => {
    const { adapter, Model, type, workspaceId, scope, execute } = await fixture({ versioned: false });
    expect(await execute({ member: false })).toEqual({ matchedCount: 0, modifiedCount: 0 });
    await Model.collection.insertOne({ workspaceId, name: 'unchanged', member: false });
    expect(await execute({ member: false })).toEqual({ matchedCount: 1, modifiedCount: 0 });
    await expect(adapter.updateMany(Model, type, scope, { member: true }, null, { versioned: false }))
      .rejects.toMatchObject(errorCode('ACTIVE_TRANSACTION_REQUIRED'));
    expect(await Model.collection.countDocuments({ member: false })).toBe(1);
  });

  test('refuses unguarded predicates, managed keys and attempts to suppress revision advancement', async () => {
    const { adapter, Model, type, workspaceId, scope, execute } = await fixture();
    await Model.collection.insertOne({ workspaceId, name: 'kept', version: 4 });
    await expect(execute({ name: 'changed' }, {})).rejects.toMatchObject(errorCode('UNSUPPORTED_QUERY'));
    await expect(execute({ version: 1 })).rejects.toMatchObject(errorCode('UNSUPPORTED_UPDATE_MANY'));
    await expect(execute({ workspaceId: String(workspaceId) })).rejects.toMatchObject(errorCode('UNSUPPORTED_UPDATE_MANY'));
    await expect(execute({ state: 'CLOSED' })).rejects.toMatchObject(errorCode('UNSUPPORTED_UPDATE_MANY'));
    await expect(execute({ member: 'false' })).rejects.toMatchObject(errorCode('UNSUPPORTED_UPDATE_MANY'));
    await expect(execute({ name: '' })).rejects.toMatchObject(errorCode('REQUIRED_VALUE'));
    await expect(adapter.withTransaction(null, session =>
      adapter.updateMany(Model, type, scope, { member: true }, session, { versioned: false }), Model))
      .rejects.toMatchObject(errorCode('UNSUPPORTED_UPDATE_MANY'));
    expect(await Model.collection.findOne({})).toMatchObject({ name: 'kept', version: 4 });
  });

  test.each([
    ['an absent path', shape => shape.remove('member')],
    ['a custom cast', shape => shape.path('member').castFunction(() => undefined)],
  ])('rejects a negative predicate with %s on a supplied schema', async (_, configure) => {
    const { Model, workspaceId, execute, scope } = await fixture({ configure });
    await Model.collection.insertOne({ workspaceId, name: 'kept', member: true, version: 1 });
    const args = { AND: [...scope.AND, { conditions: [{ field: 'member', operator: 'NE', value: true }] }] };
    await expect(execute({ name: 'changed' }, args)).rejects.toMatchObject(errorCode('UNSUPPORTED_QUERY'));
    expect(await Model.collection.findOne({})).toMatchObject({ name: 'kept', version: 1 });
  });

  test('a collection default cannot widen a binary write predicate', async () => {
    const { Model, workspaceId, execute, scope } = await fixture({ collectionCollation: { locale: 'en', strength: 1 } });
    await Model.collection.insertMany(['Alice', 'alice'].map(name => ({ workspaceId, name, version: 1 })));
    const args = { AND: [...scope.AND, { conditions: [{ field: 'name', value: 'Alice' }] }] };
    expect(await execute({ member: true }, args)).toEqual({ matchedCount: 1, modifiedCount: 1 });
    expect(await Model.collection.findOne({ member: true })).toMatchObject({ name: 'Alice', version: 2 });
  });

  test('a write conflict re-evaluates the predicate against the new record and no longer matches', async () => {
    const { adapter, Model, type, workspaceId, scope } = await fixture();
    await Model.collection.insertOne({ workspaceId, name: 'initial', version: 1 });
    let attempts = 0;
    const counts = await adapter.withTransaction(null, async session => {
      attempts++;
      if (attempts === 1) {
        // Pin the first attempt's snapshot, then let another writer move the row out of scope.
        await Model.collection.findOne({}, { session });
        await Model.collection.updateOne({}, { $set: { workspaceId: new mongoose.Types.ObjectId(), version: 2 } });
      }
      return adapter.updateMany(Model, type, scope, { name: 'outdated' }, session, { versioned: true });
    }, Model);
    expect(attempts).toBe(2);
    expect(counts).toEqual({ matchedCount: 0, modifiedCount: 0 });
    expect(await Model.collection.findOne({})).toMatchObject({ version: 2, name: 'initial' });
  });

  test('rechecks middleware installed after a successful schema build', async () => {
    const { Model, workspaceId, execute, schema } = await fixture();
    expect(schema.getMutationType().getFields().updateManyrecord).toBeDefined();
    await Model.collection.insertOne({ workspaceId, name: 'kept', version: 1 });
    Model.schema.pre('findOneAndUpdate', function () { throw new Error('late guard'); });
    await expect(execute({ name: 'changed' })).rejects.toMatchObject(errorCode('UNSUPPORTED_UPDATE_MANY'));
    expect(await Model.collection.findOne({})).toMatchObject({ name: 'kept', version: 1 });
  });

  test('a unique-key violation rolls back all prior changes and never exposes stored values', async () => {
    const { Model, workspaceId, execute } = await fixture();
    await Model.collection.createIndex({ name: 1 }, { unique: true });
    await Model.collection.insertMany(['first', 'second'].map(name => ({ name, workspaceId, version: 1 })));
    await expect(execute({ name: 'private' })).rejects.toMatchObject(errorCode('DUPLICATE_KEY'));
    expect(await Model.collection.countDocuments({ version: 1 })).toBe(2);
  });

  test.each([
    ['update hook', shape => shape.pre('findOneAndUpdate', function () { throw new Error('blocked'); })],
    ['set update hook', shape => shape.pre('updateMany', function () { throw new Error('blocked'); })],
    ['aggregate hook', shape => shape.pre('aggregate', function () { throw new Error('blocked'); })],
    ['string reference', shape => shape.path('name').ref('Company')],
    ['dynamic reference', shape => { shape.path('name').options.refPath = 'kind'; }],
    ['reference selector', shape => shape.add({ target: { type: String, refPath: 'name' } })],
    ['array reference selector', shape => shape.add({ targets: [{ type: String, refPath: 'name' }] })],
    ['computed target model', shape => shape.add({ target: { type: String, ref() { return this.name; } } })],
    ['nested reference selector', shape => shape.add({ targets: [[{ type: String, refPath: 'name' }]] })],
    ['subdocument target model', shape => shape.add({ detail: new mongoose.Schema({
      target: { type: String, ref() { return this.ownerDocument().name; } },
    }) })],
    ['computed reference selector', shape => shape.add({ target: { type: String, refPath: () => 'name' } })],
    ['write validator', shape => shape.path('name').validate(value => value !== 'changed')],
    ['timestamp middleware', shape => shape.set('timestamps', true)],
    ['custom setter', shape => shape.path('name').set(value => value.toUpperCase())],
    ['non-binary schema collation', shape => shape.set('collation', { locale: 'en', strength: 1 })],
  ])('never bypasses a Mongoose %s', async (_, configure) => {
    const { Model, workspaceId, execute } = await fixture({ configure });
    await Model.collection.insertOne({ workspaceId, name: 'kept', version: 1 });
    await expect(execute({ name: 'changed' })).rejects.toMatchObject(errorCode('UNSUPPORTED_UPDATE_MANY'));
    expect(await Model.collection.findOne({})).toMatchObject({ name: 'kept', version: 1 });
  });
});
