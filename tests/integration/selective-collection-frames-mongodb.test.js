import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import mongoose from 'mongoose';
import { GraphQLBoolean, GraphQLID, GraphQLInt, GraphQLList, GraphQLObjectType, GraphQLString } from 'graphql';
import { createMongoAdapter, createRuntime } from '../../packages/mongodb/src/index.js';

// #212: a selective ANY over one stored collection reads its matching admitted children first
// and keeps every root and child predicate and scope.
const uri = process.env.SIMFINITY_MONGODB_URI;
const FILLERS = 300;

const directory = (prefix, options) => {
  const Entry = new GraphQLObjectType({
    name: `${prefix}Entry`,
    extensions: { scope: { find: ({ args: input }) => { input.partition = { value: 'p1' }; input.visible = { value: true }; } } },
    fields: () => ({
      id: { type: GraphQLID }, name: { type: GraphQLString }, state: { type: GraphQLString },
      partition: { type: GraphQLString }, visible: { type: GraphQLBoolean },
      attributes: { type: new GraphQLList(Attribute), extensions: { relation: { connectionField: 'entry' } } },
    }),
  });
  const Attribute = new GraphQLObjectType({
    name: `${prefix}Attribute`,
    extensions: { scope: { find: ({ args: input }) => {
      input.partition = { value: 'p1' };
      input.definition = { value: 'd1' };
      input.private = { value: false };
      input.entry = { terms: [{ path: 'visible', value: true }] };
    } } },
    fields: () => ({
      id: { type: GraphQLID }, partition: { type: GraphQLString }, definition: { type: GraphQLString },
      number: { type: GraphQLInt }, enabled: { type: GraphQLBoolean }, private: { type: GraphQLBoolean },
      entry: { type: Entry, extensions: { relation: { connectionField: 'entry' } } },
    }),
  });
  const adapter = createMongoAdapter(options);
  const runtime = createRuntime(adapter);
  runtime.connect(null, Entry, `${prefix.toLowerCase()}Entry`, `${prefix.toLowerCase()}Entries`);
  runtime.connect(null, Attribute, `${prefix.toLowerCase()}Attribute`, `${prefix.toLowerCase()}Attributes`);
  const schema = runtime.createSchema();
  const field = schema.getQueryType().getFields()[`${prefix.toLowerCase()}Entries`];
  const list = async (input) => {
    const context = {};
    const rows = await field.resolve(null, structuredClone(input), context);
    return { names: rows.map((row) => row.name), count: context.count };
  };
  return { Entry, Attribute, runtime, list, entries: () => runtime.getModel(Entry), attributes: () => runtime.getModel(Attribute) };
};

const id = (n) => new mongoose.Types.ObjectId(n.toString(16).padStart(24, '0'));
const ENTRIES = [
  [1, 'e01 admitted'], [2, 'e02 other definition'], [3, 'e03 private'], [4, 'e04 foreign partition'],
  [5, 'e05 hidden owner', { visible: false }], [6, 'e06 inactive', { state: 'INACTIVE' }],
  [7, 'e07 foreign parent', { partition: 'p2' }], [8, 'e08 two matches'], [9, 'e09 zero'], [10, 'e10 disabled'],
];
const attribute = (n, entry, number, extra = {}) => ({
  _id: id(1000 + n), entry: id(entry), partition: 'p1', definition: 'd1', number, enabled: true, private: false, ...extra,
});
const ATTRIBUTES = [
  attribute(1, 1, 15), attribute(2, 2, 15, { definition: 'd2' }), attribute(3, 3, 15, { private: true }),
  attribute(4, 4, 15, { partition: 'p2' }), attribute(5, 5, 15), attribute(6, 6, 15), attribute(7, 7, 15),
  attribute(8, 8, 15), attribute(9, 8, 15), attribute(10, 9, 0), attribute(11, 10, 7, { enabled: false }),
  // A child of a deleted parent.
  attribute(12, 99, 15),
];
const seed = async (fixture) => {
  await fixture.entries().collection.insertMany([
    ...ENTRIES.map(([n, name, extra]) => ({ _id: id(n), name, state: 'ACTIVE', partition: 'p1', visible: true, ...extra })),
    ...Array.from({ length: FILLERS }, (_, i) => ({ _id: id(100 + i), name: `f${String(i).padStart(3, '0')}`, state: 'ACTIVE', partition: 'p1', visible: true })),
  ]);
  await fixture.attributes().collection.insertMany([
    ...ATTRIBUTES,
    ...Array.from({ length: FILLERS }, (_, i) => attribute(2000 + i, 100 + i, 1)),
  ]);
  await fixture.attributes().collection.createIndex({ partition: 1, definition: 1, number: 1, entry: 1 });
};

const any = (conditions, extra = {}) => ({
  AND: [{ conditions: [{ field: 'state', operator: 'EQ', value: 'ACTIVE' }], ANY: [{ path: 'attributes', conditions }], ...extra }],
  sort: { terms: [{ field: 'name', order: 'ASC' }, { field: 'id', order: 'ASC' }] },
  pagination: { page: 1, size: 25, count: true },
});
const eq = (field, value) => ({ field, operator: 'EQ', value });

describe.skipIf(!uri)('MongoDB selective collection frames (#212)', () => {
  let fast;
  let tiny;
  let plain;
  const commands = [];
  const record = (event) => { if (event.commandName === 'aggregate' || event.commandName === 'explain') commands.push(event.command); };

  beforeAll(async () => {
    await mongoose.connect(uri, { dbName: `${new URL(uri).pathname.slice(1)}_selective_frames`, monitorCommands: true });
    await mongoose.connection.dropDatabase();
    fast = directory('SjFast');
    tiny = directory('SjTiny', { selectiveCollectionFrames: true, selectiveFrameLimit: 1 });
    plain = directory('SjPlain', { selectiveCollectionFrames: false });
    await Promise.all(mongoose.modelNames().map((name) => mongoose.model(name).init()));
    for (const fixture of [fast, tiny, plain]) await seed(fixture);
    mongoose.connection.getClient().on('commandStarted', record);
  }, 60000);
  afterAll(async () => {
    mongoose.connection.getClient().off('commandStarted', record);
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const cases = [
    ['exact value', any([eq('number', 15)]), ['e01 admitted', 'e08 two matches']],
    ['zero value', any([eq('number', 0)]), ['e09 zero']],
    ['false value', any([eq('enabled', false)]), ['e10 disabled']],
    ['no child condition', any([]), null],
    ['OR alternative keeps the frame', { ...any([eq('number', 15)]), AND: [{ OR: [{ ANY: [{ path: 'attributes', conditions: [eq('number', 0)] }] }, { conditions: [eq('name', 'e01 admitted')] }] }] }, ['e01 admitted', 'e09 zero']],
    ['nested quantifier keeps the frame', any([], { ANY: [{ path: 'attributes', conditions: [eq('number', 15)], ANY: [{ path: 'entry.attributes', conditions: [eq('number', 15)] }] }] }), ['e01 admitted', 'e08 two matches']],
    ['implicit dotted path', { AND: [{ conditions: [eq('state', 'ACTIVE'), eq('attributes.number', 15)] }], pagination: { page: 1, size: 25, count: true }, sort: { terms: [{ field: 'name', order: 'ASC' }] } }, ['e01 admitted', 'e08 two matches']],
  ];

  test.each(cases)('%s returns the correlated rows and exact count', async (_name, input, expected) => {
    const reference = await plain.list(input);
    if (expected) expect(reference.names).toEqual(expected);
    for (const fixture of [fast, tiny]) {
      expect(await fixture.list(input)).toEqual(reference);
    }
  });

  test('paginated absence streams an indexed parent order and retains both scopes and the count', async () => {
    const model = fast.entries();
    const index = { partition: 1, visible: 1, name: 1, _id: 1 };
    const input = any([eq('number', 15)]);
    const group = input.AND[0];
    group.NONE = group.ANY;
    delete group.ANY;
    input.pagination = { page: 1, size: 2, count: true };
    const reference = await plain.list(input);
    await model.collection.createIndex(index, { name: 'localized', collation: { locale: 'en', strength: 2 } });
    commands.length = 0;
    expect(await fast.list(input)).toEqual(reference);
    const dataCommand = () => commands.find((command) => command.aggregate === model.collection.collectionName
      && command.pipeline.some((stage) => stage.$sort));
    expect(dataCommand().pipeline[0]).toHaveProperty('$lookup');
    await model.collection.createIndex(index);
    commands.length = 0;
    expect(await fast.list(input)).toEqual(reference);
    expect(reference.names).toEqual(['e02 other definition', 'e03 private']);
    const roots = commands.filter((command) => command.aggregate === model.collection.collectionName);
    expect(roots).toHaveLength(2);
    const data = roots.find((command) => command.pipeline.some((stage) => stage.$sort)).pipeline;
    expect(data[0]).toEqual({ $sort: { name: 1, _id: 1 } });
    expect(data.findIndex((stage) => stage.$lookup)).toBeLessThan(data.findIndex((stage) => stage.$limit));
    expect(roots.find((command) => command.pipeline.some((stage) => stage.$count)).pipeline[0]).toHaveProperty('$lookup');

    const unavailable = vi.spyOn(mongoose.Aggregate.prototype, 'explain').mockRejectedValueOnce(new Error('Explain unavailable'));
    try {
      commands.length = 0;
      expect(await fast.list(input)).toEqual(reference);
      expect(unavailable).toHaveBeenCalledOnce();
      expect(dataCommand().pipeline[0]).toHaveProperty('$lookup');
    } finally {
      unavailable.mockRestore();
    }

    input.pagination.page = 2;
    expect(await fast.list(input)).toEqual(await plain.list(input));
    // This query cannot obtain its order from an index.
    input.sort.terms[0].field = 'state';
    input.sort.terms[0].order = 'DESC';
    delete group.conditions;
    commands.length = 0;
    await fast.list(input);
    expect(dataCommand().pipeline[0]).toHaveProperty('$lookup');
  });

  test('fixed sort and pagination keep their pages', async () => {
    const input = { ...any([eq('number', 15)]), pagination: { page: 2, size: 1, count: true } };
    expect(await fast.list(input)).toEqual(await plain.list(input));
    expect((await fast.list(input)).names).toEqual(['e08 two matches']);
  });

  test('a selective ANY leads the root pipeline with the referenced parents; a broad one keeps the frame', async () => {
    commands.length = 0;
    await fast.list(any([eq('number', 15)]));
    const entryCollection = fast.entries().collection.collectionName;
    const roots = commands.filter((command) => command.aggregate === entryCollection);
    expect(roots).toHaveLength(2);
    // Admitted children only: the hidden owner's child fails the child scope; root predicates remove the others.
    for (const root of roots) expect([...new Set(root.pipeline[0].$match._id.$in.map(String))].sort()).toEqual([id(1), id(6), id(7), id(8)].map(String));
    expect(commands.filter((command) => command.aggregate === fast.attributes().collection.collectionName)).toHaveLength(2);

    // More matching children than the limit: the probe stops and the correlated frame stays.
    commands.length = 0;
    await tiny.list(any([eq('number', 15)]));
    const broad = commands.filter((command) => command.aggregate === tiny.entries().collection.collectionName);
    expect(broad).toHaveLength(2);
    for (const root of broad) expect(root.pipeline[0].$match?._id).toBeUndefined();
  });

  test.each(cases.filter(([name]) => name.endsWith('keeps the frame')))('%s: no probe, no membership', async (_name, input) => {
    commands.length = 0;
    await fast.list(input);
    expect(commands.filter((command) => command.aggregate === fast.attributes().collection.collectionName)).toEqual([]);
    for (const command of commands) expect(command.pipeline[0].$match?._id).toBeUndefined();
  });

  test('unhinted executionStats: the semijoin examines only the matching parents and children', async () => {
    const stats = async (fixture) => {
      commands.length = 0;
      await fixture.list(any([eq('number', 15)]));
      const collection = fixture.entries().collection.collectionName;
      const [find] = commands.filter((command) => command.aggregate === collection && !command.pipeline.some((stage) => stage.$count));
      const explained = await mongoose.connection.db.command({
        explain: { aggregate: collection, pipeline: find.pipeline, cursor: {} }, verbosity: 'executionStats',
      });
      const cursor = explained.stages?.[0]?.$cursor ?? explained;
      const lookups = (explained.stages ?? []).filter((stage) => stage.$lookup);
      return {
        parents: cursor.executionStats.totalDocsExamined,
        children: lookups.reduce((sum, stage) => sum + (stage.totalDocsExamined ?? 0), 0),
      };
    };
    const correlated = await stats(plain);
    const semijoin = await stats(fast);
    expect(correlated.parents).toBeGreaterThan(FILLERS);
    expect(semijoin.parents).toBeLessThanOrEqual(5);
    expect(semijoin.children).toBeLessThan(correlated.children || Infinity);
  });
});
