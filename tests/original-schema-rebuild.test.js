import { describe, expect, test, vi } from 'vitest';
import {
  GraphQLBoolean, GraphQLEnumType, GraphQLFloat, GraphQLID, GraphQLList,
  GraphQLNonNull, GraphQLObjectType, GraphQLScalarType, GraphQLString, graphql,
} from 'graphql';
import { auth, createRuntime } from '../packages/core/src/index.js';
import { buildClientDescriptor } from '../packages/descriptor/src/index.js';
import SimfinityClient from '../packages/client/src/SimfinityClient.js';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const choice = (...keys) => new GraphQLEnumType({ name: 'Choice', values: Object.fromEntries(keys.map(key => [key, {}])) });
const amount = () => new GraphQLObjectType({ name: 'Amount', fields: {
  quantity: { type: GraphQLFloat }, unit: { type: GraphQLString }, paid: { type: GraphQLBoolean },
} });
const field = (name, type, resolve = () => null) => ({ owner: 'Report', name, type, resolve });
const fixture = () => {
  const adapter = createOptimisticMemoryAdapter();
  const runtime = createRuntime(adapter, { schemaVariants: {} });
  const baseType = new GraphQLObjectType({ name: 'Report', fields: {
    id: { type: GraphQLID }, name: { type: GraphQLString },
  } });
  runtime.connect(null, baseType, 'report', 'reports');
  adapter.seed('Report', { _id: '1', name: 'A' });
  const base = runtime.createSchema();
  const family = runtime.sealSchemaFamily(base);
  const build = (fields, revision = 'one') => family.createVariant({ revision, fields }).schema;
  return { family, base, baseType, build };
};
const read = (schema, fields) => graphql({ schema, source: '{ report(id:"1") { ' + fields + ' } }' });

describe('late output declarations', () => {
  test('rebuilds value objects and lists on the generated root, preserving empty, missing, false and zero', async () => {
    const { build } = fixture();
    const value = amount();
    const item = { quantity: 0, unit: 'm', paid: false };
    const schema = build([
      field('price', value, () => item), field('prices', new GraphQLList(new GraphQLNonNull(value)), async () => [item]),
      field('empty', new GraphQLList(value), () => []), field('missing', new GraphQLList(value)),
    ]);
    const result = await read(schema, 'price { quantity paid unit } prices { quantity paid unit } empty { unit } missing { unit }');
    expect(result).toEqual({ data: { report: { price: item, prices: [item], empty: [], missing: null } } });
    const descriptor = buildClientDescriptor(schema);
    const prices = descriptor.types.Report.fields.find(f => f.name === 'prices');
    expect(prices).toMatchObject({ type: '[Amount!]', readOnly: true, queryable: false, rootInputUsage: {} });
    expect(prices.relation).toBeUndefined();
    expect(descriptor.types.Amount.fields.map(f => f.name)).toEqual(['quantity', 'unit', 'paid']);
    const client = new SimfinityClient('/graphql', { descriptor, fetch: () => { throw Error('Unexpected request'); } });
    await client.init();
    expect(client.getFieldsOfType('Report').find(f => f.name === 'prices').rawType).toMatchObject({
      kind: 'LIST', ofType: { kind: 'NON_NULL', ofType: { kind: 'OBJECT', name: 'Amount' } },
    });
  });

  test('does not retain fresh types across builds, revisions or descriptor projections', async () => {
    const { build, base } = fixture();
    const colors = choice('RED', 'BLUE');
    const publish = (revision, type, value) => build([field('tags', new GraphQLList(type), () => [value])], revision);
    const a = publish('a', colors, 'RED');
    const b = publish('b', choice('BLACK'), 'BLACK');
    const c = publish('c', colors, 'BLUE');
    colors.getValues()[0].description = 'changed after publication';
    expect(a.getType('Choice')).not.toBe(colors);
    expect(a.getType('Choice')).not.toBe(c.getType('Choice'));
    expect(a.getType('Choice').getValues()[0].description).toBeUndefined();
    expect(base.getType('Choice')).toBeUndefined();
    for (const [schema, options] of [[a, ['RED', 'BLUE']], [b, ['BLACK']]]) {
      const descriptor = buildClientDescriptor(schema);
      expect(descriptor.types.Choice.values.map(v => v.name)).toEqual(options);
      const data = await graphql({ schema, source: '{ __type(name:"Choice") { enumValues { name } } }' });
      expect(data.data.__type.enumValues.map(v => v.name)).toEqual(options);
      expect(await read(schema, 'tags')).toEqual({ data: { report: { tags: [options[0]] } } });
    }
  });

  test('does not invoke accessors or methods on projected values, including inherited data', async () => {
    const { build } = fixture();
    const method = vi.fn(() => 'unused');
    const row = Object.create({ paid: true });
    Object.defineProperties(row, { quantity: { get: method }, unit: { value: method } });
    const schema = build([field('price', amount(), () => row)]);
    expect(await read(schema, 'price { quantity unit paid }')).toEqual({
      data: { report: { price: { quantity: null, unit: null, paid: null } } },
    });
    expect(method).not.toHaveBeenCalled();
  });

  test('protects both the outer field and named value fields on the actual member', async () => {
    const { build } = fixture();
    const resolve = vi.fn(() => ({ quantity: 12, unit: 's' }));
    const schema = build([field('price', amount(), resolve)]);
    auth.createAuthPlugin({
      RootQueryType: { report: () => true }, Report: { price: (_row, _args, ctx) => ctx.read === true },
      Amount: { quantity: () => true },
    }, { defaultPolicy: 'DENY' }).onSchemaChange({ schema });
    const source = '{report(id:"1"){price{quantity unit}}}';
    const denied = await graphql({ schema, source, contextValue: { read: false } });
    expect(denied.errors[0].path).toEqual(['report', 'price']);
    expect(resolve).not.toHaveBeenCalled();
    const allowed = await graphql({ schema, source, contextValue: { read: true } });
    expect(allowed.data.report.price).toEqual({ quantity: 12, unit: null });
    expect(allowed.errors[0].path).toEqual(['report', 'price', 'unit']);
  });

  test('refuses conflicting shapes before issue, without poisoning the next build', async () => {
    const { baseType, base, build, family } = fixture();
    const data = (entry, name = 'Value') => new GraphQLObjectType({ name, fields: { item: entry } });
    const cycle = new GraphQLObjectType({ name: 'Loop', fields: () => ({ next: { type: cycle } }) });
    const invalid = [
      baseType, data({ type: baseType }), cycle, new GraphQLNonNull(GraphQLString),
      data({ type: GraphQLFloat, resolve: () => 1 }), data({ type: GraphQLFloat, args: { x: { type: GraphQLFloat } } }),
      data({ type: GraphQLString, extensions: { relation: { embedded: true } } }),
      data({ type: GraphQLString }, base.getQueryType().name),
      new GraphQLList(new GraphQLList(GraphQLString)),
    ];
    for (const type of invalid) expect(() => build([field('extra', type)])).toThrow();
    expect(() => build([field('a', amount()), field('b', amount())])).toThrow(/conflict/i);
    expect(() => build([{ ...field('x', GraphQLString), binding: 'label', key: 'x' }])).toThrow();
    expect(family.memberFor(base)).toBe(family.base);
    expect((await read(build([field('extra', amount())]), 'extra { unit }')).data.report.extra).toBeNull();
  });

  test('sealed enum tokens used in extensions keep their original identity in both declaration forms', () => {
    const token = { state: 'active' };
    const state = new GraphQLEnumType({ name: 'State', values: { ACTIVE: { value: token } } });
    const runtime = createRuntime(createOptimisticMemoryAdapter(), { schemaVariants: {
      Report: { state: { type: state, resolve: () => token } },
    } });
    const report = new GraphQLObjectType({
      name: 'Report', fields: { id: { type: GraphQLID } }, extensions: { preferred: token },
    });
    runtime.connect(null, report, 'report', 'reports');
    const family = runtime.sealSchemaFamily(runtime.createSchema());
    for (const output of [
      { owner: 'Report', name: 'choice', binding: 'state', key: 'k' }, field('choice', state, () => token),
    ]) {
      const { schema } = family.createVariant({ revision: 'test', fields: [output] });
      expect(schema.getType('Report').extensions.preferred).toBe(token);
      expect(schema.getType('State').serialize(schema.getType('Report').extensions.preferred)).toBe('ACTIVE');
    }
  });

  test('a custom scalar must be sealed before use even in a nested value', () => {
    const scalar = new GraphQLScalarType({ name: 'Measure', serialize: String });
    const { build } = fixture();
    for (const type of [scalar, new GraphQLObjectType({ name: 'Length', fields: { value: { type: scalar } } })]) {
      expect(() => build([field('size', type)])).toThrow(expect.objectContaining({
        extensions: expect.objectContaining({ code: 'INVALID_SCHEMA_VARIANT' }),
      }));
    }
    const runtime = createRuntime(createOptimisticMemoryAdapter(), { schemaVariants: {
      Report: { size: { type: scalar, resolve: () => 1 } },
    } });
    runtime.connect(null, new GraphQLObjectType({ name: 'Report', fields: { id: { type: GraphQLID } } }), 'report', 'reports');
    const family = runtime.sealSchemaFamily(runtime.createSchema());
    const member = family.createVariant({ revision: 'one', fields: [field('size', scalar)] });
    expect(member.schema.getType('Measure').serialize(12)).toBe('12');
  });

  test('reserves even unreferenced registered object names and allows sealed leaves', async () => {
    const adapter = createOptimisticMemoryAdapter();
    const runtime = createRuntime(adapter, { schemaVariants: {} });
    const embedded = amount();
    const unit = choice('METERS');
    runtime.addNoEndpointType(embedded);
    runtime.connect(null, new GraphQLObjectType({
      name: 'Report', fields: { id: { type: GraphQLID }, unit: { type: unit } },
    }), 'report', 'reports');
    const family = runtime.sealSchemaFamily(runtime.createSchema());
    const publish = type => family.createVariant({ revision: 'new', fields: [field('published', type)] }).schema;
    expect(() => publish(embedded)).toThrow(/conflict/i);
    expect(() => publish(amount())).toThrow(/conflict/i);
    const schema = publish(new GraphQLList(unit));
    const { unit: own, published } = schema.getType('Report').getFields();
    expect(published.type.ofType).toBe(own.type);
    expect(own.type).not.toBe(unit);
  });

  test('bounds new types and expanded paths independently, including lists inside objects', async () => {
    const { build } = fixture();
    const object = (name, fields) => new GraphQLObjectType({ name, fields });
    const leaf = { type: GraphQLString };
    const wide = object('Wide', Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['f' + i, leaf])));
    const names = Array.from({ length: 65 }, (_, i) => 'n' + i);
    expect(() => build(names.map(name => field(name, object(name, { value: leaf }))))).toThrow(/type limit/i);
    expect(() => build(names.map(name => field(name, wide)))).toThrow(/field limit/i);
    const deep = names.slice(0, 5).reduce((type, name) => object(name, { value: { type } }), GraphQLString);
    expect(() => build([field('deep', deep)])).toThrow(/depth limit/i);
    const nested = object('Options', { list: { type: new GraphQLNonNull(new GraphQLList(GraphQLString)) } });
    expect(() => build([field('lists', new GraphQLList(nested))])).toThrow(/one list/i);
    const schema = build([field('value', nested, () => ({ list: new Array(257).fill('v') }))]);
    expect((await read(schema, 'value { list }')).errors[0].path).toEqual(['report', 'value', 'list']);
  });

  test('rejects oversized definitions and oversized lists without truncating results', async () => {
    const { build } = fixture();
    const entries = count => Array.from({ length: count }, (_, i) => 'V' + i);
    expect(() => build(entries(257).map(name => field(name, GraphQLString)))).toThrow(/limit/i);
    expect(() => build([field('tags', choice(...entries(257)))])).toThrow(/limit/i);
    const type = new GraphQLList(GraphQLString);
    const schema = build([field('good', type, () => entries(256)), field('large', type, async () => entries(257))]);
    const response = await read(schema, 'good large');
    expect(response.data.report).toEqual({ good: entries(256), large: null });
    expect(response.errors[0].path).toEqual(['report', 'large']);
  });
});
