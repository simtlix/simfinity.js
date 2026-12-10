import { describe, expect, test } from 'vitest';
import { GraphQLID, GraphQLInt, GraphQLList, GraphQLObjectType, GraphQLString } from 'graphql';
import { createMongoAdapter, createRuntime } from '../packages/mongodb/src/index.js';
import { createMongoQueries } from '../packages/mongodb/src/mongo/queries.js';

// #212: the compiler offers a root ANY over one stored collection to the adapter's probe only where
// an `_id` membership is exactly equivalent to the correlated frame.
const Entry = new GraphQLObjectType({
  name: 'SjUnitEntry',
  fields: () => ({
    id: { type: GraphQLID }, name: { type: GraphQLString }, rank: { type: GraphQLInt },
    attributes: { type: new GraphQLList(Attribute), extensions: { relation: { connectionField: 'entry' } } },
  }),
});
const Attribute = new GraphQLObjectType({
  name: 'SjUnitAttribute',
  fields: () => ({
    id: { type: GraphQLID }, number: { type: GraphQLInt },
    entry: { type: Entry, extensions: { relation: { connectionField: 'entry' } } },
  }),
});
const runtime = createRuntime(createMongoAdapter());
runtime.preventCreatingCollection(true);
runtime.connect(null, Entry, 'sjUnitEntry', 'sjUnitEntries');
runtime.connect(null, Attribute, 'sjUnitAttribute', 'sjUnitAttributes');
runtime.createSchema();
const queries = createMongoQueries({ getModel: (type) => runtime.getModel(type), getRegistrations: () => runtime.getRegistrations() });
const attributes = runtime.getModel(Attribute).collection.collectionName;

const compile = async (input, answer = ['p1'], isCount = false) => {
  const calls = [];
  const pipeline = await queries.buildQuery(structuredClone(input), Entry, isCount, {
    semijoinProbe: async (candidate) => { calls.push(candidate); return answer; },
  });
  return { pipeline, calls };
};
const any = (conditions, extra = {}) => ({ AND: [{ ANY: [{ path: 'attributes', conditions }], ...extra }] });
const number = (value) => ({ field: 'number', operator: 'EQ', value });

describe('selective collection frames compiler (#212)', () => {
  test('a root ANY becomes a leading _id membership on the probed parents', async () => {
    const { pipeline, calls } = await compile(any([number(15)]));
    expect(calls).toHaveLength(1);
    expect(calls[0].model.collection.collectionName).toBe(attributes);
    expect(calls[0].connectionField).toBe('entry');
    expect(calls[0].pipeline).toEqual([{ $match: { number: 15 } }]);
    expect(pipeline[0]).toEqual({ $match: { _id: { $in: ['p1'] } } });
    expect(JSON.stringify(pipeline)).not.toContain('$lookup');
  });

  test('collection shorthand is the same implicit ANY', async () => {
    const { pipeline, calls } = await compile({ AND: [{ conditions: [{ field: 'attributes.number', operator: 'EQ', value: 15 }] }] });
    expect(calls).toHaveLength(1);
    expect(pipeline[0]).toEqual({ $match: { _id: { $in: ['p1'] } } });
  });

  test('a count gets the same membership', async () => {
    const { pipeline } = await compile(any([number(0)]), [], true);
    expect(pipeline[0]).toEqual({ $match: { _id: { $in: [] } } });
    expect(pipeline.at(-1)).toEqual({ $count: 'size' });
  });

  test('a declined probe keeps the correlated frame', async () => {
    const { pipeline, calls } = await compile(any([number(15)]), null);
    expect(calls).toHaveLength(1);
    expect(pipeline[0].$lookup.from).toBe(attributes);
  });

  test('the adapter probes by default and not with selectiveCollectionFrames: false', () => {
    expect(() => createMongoAdapter({ selectiveCollectionFrames: 'yes' })).toThrow(/selectiveCollectionFrames must be true or false/);
    expect(() => createMongoAdapter({ selectiveFrameLimit: 0 })).toThrow(/selectiveFrameLimit must be an integer/);
  });

  test('without a probe the pipeline is unchanged', async () => {
    const input = any([number(15)]);
    expect(await queries.buildQuery(structuredClone(input), Entry, false, {})).toEqual(await queries.buildQuery(structuredClone(input), Entry));
  });

  test.each([
    ['an OR alternative', { AND: [{ OR: [any([number(15)]).AND[0], { conditions: [{ field: 'name', operator: 'EQ', value: 'x' }] }] }] }],
    ['a top-level OR', { OR: [any([number(15)]).AND[0], { conditions: [{ field: 'name', operator: 'EQ', value: 'x' }] }] }],
    ['a nested quantifier', any([], { ANY: [{ path: 'attributes', ANY: [{ path: 'entry.attributes', conditions: [number(1)] }] }] })],
    ['a comparison with the containing record', { AND: [{ conditions: [{ field: 'attributes.number', operator: 'LT', valuePath: 'rank' }] }] }],
    ['a comparison inside the child', any([{ field: 'number', operator: 'LT', valuePath: 'entry.rank' }])],
    ['NONE', { AND: [{ NONE: [{ path: 'attributes', conditions: [number(15)] }] }] }],
    ['ALL', { AND: [{ ALL: [{ path: 'attributes', conditions: [number(15)] }] }] }],
  ])('%s keeps the correlated frame', async (_name, input) => {
    const { pipeline, calls } = await compile(input);
    expect(calls).toEqual([]);
    expect(pipeline[0].$match?._id).toBeUndefined();
  });
});
