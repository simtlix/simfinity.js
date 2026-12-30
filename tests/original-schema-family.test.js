import { afterEach, describe, expect, test, vi } from 'vitest';
import mongoose from 'mongoose';
import { GraphQLFloat, GraphQLID, GraphQLObjectType, GraphQLString, graphql, printSchema } from 'graphql';
import { auth, createRuntime } from '../packages/core/src/index.js';
import { buildClientDescriptor } from '../packages/descriptor/src/index.js';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';
import { createMongoAdapter } from '../packages/mongodb/src/index.js';

const entity = () => new GraphQLObjectType({
  name: 'VariantControlNote', fields: { id: { type: GraphQLID }, title: { type: GraphQLString } },
});
const published = (binding, name = 'labelForThisMember') => ({
  owner: 'VariantControlNote', name, binding, key: 'local',
});

const fixture = () => {
  const adapter = createMongoAdapter();
  const prepare = vi.spyOn(adapter, 'prepare');
  const createModel = vi.spyOn(adapter, 'createModel');
  const bind = vi.spyOn(adapter, 'bind');
  const runtime = createRuntime(adapter, { schemaVariants: { VariantControlNote: {
    text: { type: GraphQLString, resolve: () => 'sample' }, numeric: { type: GraphQLFloat, resolve: () => 0 },
  } } });
  runtime.preventCreatingCollection(true);
  const base = entity();
  runtime.connect(null, base, 'fixtureNote', 'fixtureNotes');
  const original = runtime.createSchema();
  const model = runtime.getModel(base);
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(createModel).toHaveBeenCalledTimes(1);
  expect(model).toBeDefined();

  const family = runtime.sealSchemaFamily(original);
  const buildMember = () => family.createVariant({ revision: 'text', fields: [published('text')] }).schema;
  return { runtime, base, model, original, family, buildMember, prepare, createModel, bind, adapter };
};

describe('original schema variants', () => {
  afterEach(() => mongoose.deleteModel(/^VariantControlNote$/));

  test('fresh declarations rebuild on the prepared adapter and omission removes the output', () => {
    const { runtime, base, model, original, family, prepare, createModel, bind } = fixture();
    const field = { owner: base.name, name: 'price', type: GraphQLFloat, resolve: () => 0 };
    const first = family.createVariant({ revision: 'one', fields: [field] });
    const empty = family.createVariant({ revision: 'two', fields: [] });
    expect(family.memberFor(first.schema)).toBe(first);
    expect(first.schema.getType(base.name).getFields().price.type).toBe(GraphQLFloat);
    for (const schema of [original, empty.schema]) {
      expect(schema.getType(base.name).getFields().price).toBeUndefined();
      expect(printSchema(first.schema).replace('  price: Float\n', '')).toBe(printSchema(schema));
    }
    expect(runtime.getModel(base)).toBe(model);
    expect(bind).toHaveBeenCalledTimes(1);
    expect(createModel).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  test('the variant advertises a new virtual output without changing the base descriptor', () => {
    const { original, buildMember } = fixture();
    const member = buildMember();
    const names = (schema) => buildClientDescriptor(schema).types.VariantControlNote.fields.map((field) => field.name);
    expect(names(member)).toContain('labelForThisMember');
    expect(names(original)).not.toContain('labelForThisMember');
  });

  test('a variant authorizes its own set root but writes with the original storage type', async () => {
    const { original, base, model, buildMember, adapter } = fixture();
    const schema = buildMember();
    const calls = vi.spyOn(adapter, 'updateMany').mockImplementation(async (Model, gqltype, args, patch, session, options) => {
      adapter.assertUpdateManyModel(Model, gqltype, Object.keys(patch), options);
      return { matchedCount: 0, modifiedCount: 0 };
    });
    vi.spyOn(adapter, 'withTransaction').mockImplementation((session, run) => run({}));
    auth.createAuthPlugin({ Mutation: { updateManyfixtureNote: true } }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
    const source = 'mutation { updateManyfixtureNote(where:{conditions:[{field:"title",value:"old"}]},patch:{title:"new"}) { matchedCount } }';
    expect((await graphql({ schema: original, source })).errors[0].extensions.code).toBe('FORBIDDEN');
    expect(Object.keys(schema.getType('VariantControlNoteSetPatch').getFields())).toEqual(['title']);
    expect((await graphql({ schema, source })).data).toEqual({ updateManyfixtureNote: { matchedCount: 0 } });
    expect(calls).toHaveBeenCalledOnce();
    expect(calls.mock.calls[0][0]).toBe(model);
    expect(calls.mock.calls[0][1]).toBe(base);
  });

  test('building a member reuses the prepared Mongo model without preparing storage again', () => {
    const { runtime, base, model, buildMember, prepare, createModel, bind, adapter } = fixture();
    const methods = Object.keys(adapter).filter(key => typeof adapter[key] === 'function').map(key => vi.spyOn(adapter, key));
    const calls = methods.map(method => method.mock.calls.length);
    buildMember();
    expect(methods.map(method => method.mock.calls.length)).toEqual(calls);
    expect(runtime.getModel(base)).toBe(model);
    expect(bind).toHaveBeenCalledTimes(1);
    expect(createModel).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  test('keeps embedded registrations model-free in both originals', () => {
    const adapter = createMongoAdapter();
    const prepare = vi.spyOn(adapter, 'prepare');
    const createModel = vi.spyOn(adapter, 'createModel');
    const runtime = createRuntime(adapter, { schemaVariants: {} });
    runtime.preventCreatingCollection(true);
    const detail = new GraphQLObjectType({ name: 'VariantDetail', fields: { value: { type: GraphQLString } } });
    const note = new GraphQLObjectType({ name: 'VariantControlNote', fields: {
      id: { type: GraphQLID }, detail: { type: detail, extensions: { relation: { embedded: true } } },
    } });
    runtime.addNoEndpointType(detail);
    runtime.connect(null, note, 'note', 'notes');
    const base = runtime.createSchema();
    const member = runtime.sealSchemaFamily(base).createVariant({ revision: 'two', fields: [] }).schema;
    expect(member.getType(note.name).getFields().detail.type).toBe(member.getType(detail.name));
    expect(member.getType(detail.name)).not.toBe(detail);
    expect(runtime.getType(detail.name)).toBe(detail);
    expect(runtime.getModel(detail)).toBeNull();
    expect(mongoose.models.VariantDetail).toBeUndefined();
    expect(createModel).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  test('building a member leaves the base runtime type lookup unchanged', () => {
    const { runtime, base, buildMember } = fixture();
    const member = buildMember();
    expect(member.getType(base.name)).not.toBe(base);
    expect(runtime.getType(base.name)).toBe(base);
  });
  test('identifies only originals of its own family and keeps descriptor and introspection aligned', async () => {
    const { family, original } = fixture();
    expect(family.memberFor(original)).toBe(family.base);
    const other = createRuntime(createOptimisticMemoryAdapter(), { schemaVariants: {} });
    other.connect({ name: 'Other' }, entity(), 'other', 'others');
    const otherOriginal = other.createSchema();
    expect(family.memberFor(otherOriginal)).toBeUndefined();
    const numeric = family.createVariant({ revision: 'one', fields: [published('numeric')] });
    const text = family.createVariant({ revision: 'two', fields: [published('text')] });
    for (const [member, type] of [[numeric, 'Float'], [text, 'String'], [numeric, 'Float']]) {
      expect(family.memberFor(member.schema)).toBe(member);
      const descriptor = buildClientDescriptor(member.schema);
      const field = descriptor.types.VariantControlNote.fields.find(entry => entry.name === 'labelForThisMember');
      expect(field).toMatchObject({ type, readOnly: true, queryable: false, virtual: { mcp: false } });
      const result = await graphql({ schema: member.schema, source: '{ __type(name:"VariantControlNote") { fields { name type { name kind } } } }' });
      expect(result.errors).toBeUndefined();
      expect(result.data.__type.fields.find(entry => entry.name === field.name).type).toEqual({ name: type, kind: 'SCALAR' });
    }
    expect(family.memberFor({})).toBeUndefined();
  });

  test('refuses name conflicts, invalid output names and an unknown binding before issue', () => {
    const { family, original } = fixture();
    for (const fields of [[published('text', 'id')], [published('text', '__local')], [published('missing')],
      [published('text'), published('numeric')]]) {
      expect(() => family.createVariant({ revision: 'draft', fields })).toThrow(expect.objectContaining({ extensions: expect.objectContaining({ code: 'INVALID_SCHEMA_VARIANT' }) }));
    }
    expect(family.memberFor(original)).toBe(family.base);
    expect(original.getType('VariantControlNote').getFields().labelForThisMember).toBeUndefined();
  });

  test('rejects a changed declaration before preparing storage or issuing a different base', () => {
    const adapter = createOptimisticMemoryAdapter();
    const prepare = vi.fn();
    const runtime = createRuntime({ ...adapter, prepare }, { schemaVariants: {} });
    const type = entity();
    runtime.connect(null, type, 'note', 'notes');
    type.getFields().title.description = 'A later declaration';
    expect(() => runtime.createSchema()).toThrow(/changed.*VariantControlNote/i);
    expect(prepare).not.toHaveBeenCalled();
  });

  test('a rejected output binding leaves the adapter available for a valid runtime', () => {
    const adapter = createOptimisticMemoryAdapter();
    adapter.bind = vi.fn();
    expect(() => createRuntime(adapter, { schemaVariants: { Note: { wrong: { type: GraphQLString } } } })).toThrow(/binding/);
    expect(adapter.bind).not.toHaveBeenCalled();
    createRuntime(adapter, { schemaVariants: {} });
    expect(adapter.bind).toHaveBeenCalledTimes(1);
  });

  test('an already enriched type cannot become a clean declaration', () => {
    const { base } = fixture();
    const runtime = createRuntime(createOptimisticMemoryAdapter(), { schemaVariants: {} });
    expect(() => runtime.connect(null, base, 'note', 'notes')).toThrow(/clean declaration/);
  });

});
