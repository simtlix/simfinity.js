import { describe, expect, test, vi } from 'vitest';
import {
  GraphQLFloat, GraphQLID, GraphQLInt, GraphQLObjectType, GraphQLScalarType, GraphQLString, Kind, graphql,
} from 'graphql';
import { createRuntime, createValidatedScalar, describeModels } from '@simtlix/simfinity-core';
import { buildClientDescriptor } from '@simtlix/simfinity-descriptor';
import { generateMCPTools } from '@simtlix/simfinity-mcp';

const fixture = (fields = {}) => {
  const label = createValidatedScalar('Label', 'Short text', GraphQLString, value => {
    if (value.length < 3) throw new Error('Label too short');
  });
  const item = new GraphQLObjectType({ name: 'Item', fields: {
    id: { type: GraphQLID }, name: { type: label }, plain: { type: GraphQLString }, ...fields,
  } });
  const find = vi.fn(async () => [{ name: 'Row', plain: 'Row' }]);
  const runtime = createRuntime({
    queryFeatures: { operators: ['EQ', 'ILIKE', 'STARTS_WITH', 'IIN', 'GT'], referenceEmptiness: true, valuePath: true },
    createModel: type => ({ name: type.name }),
    find,
    withTransaction: (_, body) => body({}),
    newRecord: (_, data) => ({ _id: '1', ...data }),
    saveRecord: (_, row) => row,
    toObject: row => ({ ...row }),
  }, { schemaVariants: {} });
  runtime.connect(null, item, 'item', 'items');
  const base = runtime.createSchema();
  const family = runtime.sealSchemaFamily(base);
  const empty = family.createVariant({ revision: 'empty', fields: [] }).schema;
  const extended = family.createVariant({ revision: 'extended', fields: [
    { owner: 'Item', name: 'score', type: GraphQLFloat, resolve: () => 1 },
  ] }).schema;
  return { label, find, base, empty, extended, schemas: [base, empty, extended] };
};

const read = (schema, condition) => graphql({ schema, source: `{
  items(AND: [{conditions: [{${condition}}]}] pagination: {page: 1, size: 1, count: false}) { name }
}` });

describe('validated scalars on original schema variants', () => {
  test.each([['ILIKE', 'Row'], ['STARTS_WITH', 'R'], ['IIN', ['row', 'x']]])(
    'dispatches the same %s filter on validated and plain strings', async (operator, value) => {
      const { find, base, empty, extended } = fixture();
      for (const schema of [base, empty, extended, base]) {
        for (const field of ['plain', 'name']) {
          find.mockClear();
          const result = await read(schema, `field: "${field}", operator: ${operator}, value: ${JSON.stringify(value)}`);
          expect(result).toEqual({ data: { items: [{ name: 'Row' }] } });
          expect(find).toHaveBeenCalledTimes(1);
          expect(find.mock.lastCall[2].AND).toEqual([{ conditions: [{ field, operator, value }] }]);
        }
      }
    },
  );

  test('uses the member scalar for generated input, output and metadata without changing the original', () => {
    const { schemas, label, base, empty, extended } = fixture();
    expect(base.getType(label.name)).toBe(label);
    expect(new Set(schemas.map(schema => schema.getType(label.name))).size).toBe(3);
    expect(base.getType('Item').getFields().score).toBeUndefined();
    expect(empty.getType('Item').getFields().score).toBeUndefined();
    expect(extended.getType('Item').getFields().score.type).toBe(GraphQLFloat);
    for (const schema of schemas) {
      const scalar = schema.getType(label.name);
      expect(schema.getType('Item').getFields().name.type).toBe(scalar);
      expect(schema.getType('ItemInput').getFields().name.type).toBe(scalar);
      expect(scalar.baseScalarType).toBe(GraphQLString);
      expect(buildClientDescriptor(schema).types[label.name].baseScalar).toBe('String');
      const { entities } = describeModels([{ gqltype: schema.getType('Item') }]);
      expect(entities[0].fields).toContainEqual(expect.objectContaining({ name: 'name', scalar: 'String' }));
    }
  });

  test('accepts valid values and rejects short labels and wrong kinds in literals and variables', async () => {
    const { schemas } = fixture();
    for (const schema of schemas) {
      const literal = value => graphql({
        schema,
        source: `mutation { additem(input: {name: ${JSON.stringify(value)}}) { name } }`,
      });
      const variable = value => graphql({
        schema,
        source: 'mutation($name: Label_String!) { additem(input: {name: $name}) { name } }',
        variableValues: { name: value },
      });
      for (const add of [literal, variable]) {
        expect(await add('Row')).toEqual({ data: { additem: { name: 'Row' } } });
        expect((await add('x')).errors[0].message).toContain('Label too short');
        expect((await add(123)).errors[0].message).toContain('String');
      }
    }
  });

  test('preserves custom coercion and the literal kind check when wrapping a rebuilt scalar', () => {
    const code = createValidatedScalar('Code', 'Code', GraphQLString, () => {});
    code.parseValue = value => value.trim();
    code.parseLiteral = node => node.value.trim();
    code.serialize = value => value.toUpperCase();
    const { schemas } = fixture({ code: { type: code } });
    for (const schema of schemas) {
      const member = schema.getType(code.name);
      const wrapped = createValidatedScalar('Wrapped', 'Wrapped', member, () => {});
      expect(wrapped.parseValue(' ab ')).toBe('ab');
      expect(wrapped.parseLiteral({ kind: Kind.STRING, value: ' ab ' })).toBe('ab');
      expect(wrapped.serialize('ab')).toBe('AB');
      expect(() => wrapped.parseLiteral({ kind: Kind.INT, value: '12' })).toThrow();
    }
  });

  test('keeps a private coercion base out of the schema even when its name is already in use', async () => {
    const instant = new GraphQLScalarType({ name: 'DateTime', serialize: date => date.toISOString() });
    const start = createValidatedScalar('Start', 'Start', instant, () => {});
    const end = createValidatedScalar('End', 'End', instant, () => {});
    start.name = instant.name;
    const { schemas, find } = fixture({ start: { type: start }, end: { type: end } });
    for (const schema of schemas) {
      expect(await read(schema, 'field: "end", operator: GT, valuePath: "start"'))
        .toEqual({ data: { items: [{ name: 'Row' }] } });
      expect(schema.getType(start.name).baseScalarType).toBe(instant);
      expect(schema.getType(end.name).baseScalarType).toBe(instant);
      expect(buildClientDescriptor(schema).types[end.name].baseScalar).toBe('DateTime');
    }
    expect(find).toHaveBeenCalledTimes(3);
  });

  test('detects a changed base before issuing the original', () => {
    const label = createValidatedScalar('Label', 'Short text', GraphQLString, () => {});
    const runtime = createRuntime({}, { schemaVariants: {} });
    runtime.registerCustomQuery('label', 'A label', null, label, () => 'Row');
    label.baseScalarType = GraphQLInt;
    expect(() => runtime.createSchema()).toThrow(/changed.*Label_String/i);
  });

  test('isolates private links to declared scalars without publishing the intermediate type', () => {
    const inner = createValidatedScalar('Inner', 'Inner', GraphQLString, () => {});
    const middle = createValidatedScalar('Middle', 'Middle', inner, () => {});
    const outer = createValidatedScalar('Outer', 'Outer', middle, () => {});
    const { schemas } = fixture({ outer: { type: outer }, inner: { type: inner } });
    const links = schemas.map(schema => schema.getType(outer.name).baseScalarType);
    expect(new Set(links).size).toBe(3);
    for (const schema of schemas) {
      expect(schema.getType(middle.name)).toBeUndefined();
      expect(schema.getType(outer.name).baseScalarType.baseScalarType).toBe(schema.getType(inner.name));
      expect(buildClientDescriptor(schema).types[outer.name].baseScalar).toBe('String');
    }
  });

  test('snapshots private extensions without requiring their type hints to be registered', () => {
    const inner = createValidatedScalar('Inner', 'Inner', GraphQLString, () => {});
    inner.extensions.hint = { type: GraphQLInt, text: 'original' };
    const outer = createValidatedScalar('Outer', 'Outer', inner, () => {});
    const runtime = createRuntime({}, { schemaVariants: {} });
    runtime.registerCustomQuery('label', 'A label', null, outer, () => 'Row');
    const family = runtime.sealSchemaFamily(runtime.createSchema());
    inner.extensions.hint.text = 'changed';
    const hint = revision => family.createVariant({ revision, fields: [] }).schema
      .getType(outer.name).baseScalarType.extensions.hint;
    const first = hint('first');
    expect(first.text).toBe('original');
    expect(first.type).toBe(GraphQLInt);
    first.text = 'edited';
    expect(hint('second').text).toBe('original');
    expect(inner.extensions.hint.text).toBe('changed');
  });

  test('rebuilds private links without invoking application-specific scalar constructors', () => {
    class PrivateScalar extends GraphQLScalarType {
      constructor(name) {
        super({ name, serialize: value => value.toUpperCase() });
        this.baseScalarType = GraphQLString;
      }
    }
    const inner = new PrivateScalar('Inner');
    const outer = createValidatedScalar('Outer', 'Outer', inner, () => {});
    const { schemas } = fixture({ outer: { type: outer } });
    for (const schema of schemas) {
      const member = schema.getType(outer.name).baseScalarType;
      expect(member.baseScalarType).toBe(GraphQLString);
      expect(member.serialize('row')).toBe('ROW');
    }
  });

  test('preserves cyclic hints for model rejection and descriptor cycle detection', () => {
    const label = new GraphQLScalarType({ name: 'Circular' });
    const other = new GraphQLScalarType({ name: 'Other' });
    other.baseScalarType = label;
    label.baseScalarType = other;
    const { schemas } = fixture({ circular: { type: other } });
    for (const schema of schemas) {
      expect(buildClientDescriptor(schema).types.Other.baseScalar).toBeNull();
      expect(() => describeModels([{ gqltype: schema.getType('Item') }])).toThrow(/cyclic base scalar/i);
    }
  });

  test('remaps declared scalar chains and keeps storage hints distinct from validated output', async () => {
    const count = createValidatedScalar('Count', 'Count', GraphQLInt, () => {});
    const total = createValidatedScalar('Total', 'Total', count, () => {});
    const opaque = new GraphQLScalarType({ name: 'Opaque', serialize: String });
    opaque.baseScalarType = GraphQLInt;
    const { schemas, find } = fixture({ total: { type: total }, count: { type: count }, opaque: { type: opaque } });
    for (const schema of schemas) {
      const tool = generateMCPTools(schema).tools.find(entry => entry.name === 'item');
      const output = tool.outputSchema.properties.item.properties;
      expect(output.total.type).toEqual(['integer', 'null']);
      expect(output.opaque).not.toHaveProperty('type');
      const inner = schema.getType(count.name);
      expect(schema.getType(total.name).baseScalarType).toBe(inner);
      expect(inner.baseScalarType).toBe(GraphQLInt);
      expect(schema.getType(opaque.name).baseScalarType).toBe(GraphQLInt);
      const { types } = buildClientDescriptor(schema);
      expect(types[total.name].baseScalar).toBe('Int');
      expect(types[opaque.name].baseScalar).toBe('Int');
      const invalid = await read(schema, 'field: "total", operator: ILIKE, value: "1"');
      expect(invalid.errors[0].extensions.code).toBe('INVALID_FILTER_VALUE');
      expect(find).not.toHaveBeenCalled();
    }
  });
});
