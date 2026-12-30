import { GraphQLBoolean, GraphQLID, GraphQLList, GraphQLObjectType, GraphQLScalarType, GraphQLString, getNamedType, graphql } from 'graphql';
import { expect, it, vi } from 'vitest';
import { auth, createRuntime, SimfinityError } from '@simtlix/simfinity-core';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const visible = { conditions: [{ field: 'workspace', value: 'authorized' }] };
const valid = '{conditions:[{field:"active",value:true}]}';
const update = (where = valid, patch = '{name:"safe"}') =>
  `mutation {updateManyitem(where:${where}, patch:${patch}) { matchedCount modifiedCount }}`;
const fixture = ({ permissions = {}, scope, controller, plugin = true,
  find, validate, middleware, enabled = true, extensions, fieldExtensions } = {}) => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.enqueueAfterCommit = vi.fn();
  adapter.updateMany = vi.fn(async () => ({ matchedCount: 3, modifiedCount: 2 }));
  const api = createRuntime(adapter);
  const Item = new GraphQLObjectType({
    name: 'Item',
    fields: {
      id: { type: GraphQLID }, name: { type: GraphQLString, extensions: validate ? { validations: { UPDATE: [{ validate }] } } : fieldExtensions },
      workspace: { type: GraphQLString, extensions: { queryable: false, readOnly: true } },
      active: { type: GraphQLBoolean, extensions: { updateMany: false } }, protected: { type: GraphQLString, extensions: { readOnly: true } },
      virtual: { type: GraphQLString, resolve: () => 'x', extensions: { virtual: true } },
    },
    extensions: {
      scope: { ...(find && { find }), ...(scope && { update_many: scope }) },
      ...(!enabled && { updateMany: false }), ...extensions,
    },
  });
  api.connect(null, Item, 'item', 'items', controller);
  if (middleware) api.use(middleware);
  const schema = api.createSchema();
  if (plugin) auth.createAuthPlugin({
    ...permissions, Mutation: { updateManyitem: true, ...permissions.Mutation },
  }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  return { api, Item, schema, adapter, run: source => graphql({ schema, source, contextValue: { user: 'user' } }) };
};

it('derives the patch from writable inputs and leaves ordinary updates unchanged', async () => {
  const { schema, run } = fixture();
  expect(Object.keys(schema.getType('ItemSetPatch').getFields())).toEqual(['name']);
  const { updateitem } = schema.getMutationType().getFields();
  expect(getNamedType(updateitem.args[0].type).getFields().active).toBeDefined();
  expect((await run(update())).data.updateManyitem.matchedCount).toBe(3);
});

it('rejects the former schema map and directs hosts to migrate its write restrictions', () => {
  const { api, adapter } = fixture();
  const scope = vi.fn(() => visible);
  const updateMany = { Item: { fields: ['name'], scope } };
  expect(() => api.createSchema(null, null, null, { updateMany })).toThrow(expect.objectContaining({
    message: expect.stringMatching(/updateMany.*migrate.*restrictions.*extensions\.scope\.update_many/i),
    extensions: expect.objectContaining({ code: 'INVALID_SCHEMA_OPTIONS' }),
  }));
  expect(scope).not.toHaveBeenCalled();
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('keeps existing application types and custom roots when allocating set updates', () => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.updateMany = vi.fn();
  const api = createRuntime(adapter);
  for (const name of ['Entry', 'EntrySetPatch', 'UpdateManyResult']) {
    const type = new GraphQLObjectType({ name, fields: { id: { type: GraphQLID }, title: { type: GraphQLString } } });
    api.connect(null, type, name.toLowerCase(), name.toLowerCase() + 's');
  }
  api.registerMutation('updateManyentrysetpatch', 'Custom', null, GraphQLString, () => 'custom');
  const schema = api.createSchema();
  const fields = schema.getMutationType().getFields();
  expect(fields.updateManyentrysetpatch.type).toBe(GraphQLString);
  expect(fields.updateManyentry.type.name).toBe('UpdateManyResult2');
  expect(getNamedType(fields.updateManyentry.args.find(arg => arg.name === 'patch').type).name).toBe('EntrySetPatch2');
  expect(schema.getType('UpdateManyResult').getFields().title).toBeDefined();
});

it('omits set updates when disabled, lacking eligible fields or requiring individual hooks', () => {
  for (const options of [{ enabled: false }, { fieldExtensions: { updateMany: false } },
    { extensions: { validations: { UPDATE: [{ validate() {} }] } } },
    ...['onUpdating', 'onUpdated', 'onUpdateCommitted'].map(key => ({ controller: { [key]() {} } })),
  ]) {
    const { schema } = fixture(options);
    expect(schema.getMutationType().getFields().updateManyitem).toBeUndefined();
    expect(schema.getMutationType().getFields().updateitem).toBeDefined();
  }
});

it('applies a native find scope without a second declaration and keeps the original filter', async () => {
  const find = vi.fn(({ args }) => { args.AND = [visible]; });
  const { adapter, run } = fixture({ find });
  expect((await run(update())).data.updateManyitem.matchedCount).toBe(3);
  expect(find).toHaveBeenCalledOnce();
  const args = adapter.updateMany.mock.calls[0][2];
  expect(args.AND).toContainEqual(visible);
  expect(JSON.stringify(args)).toContain('active');
});

it('does not accept malformed extensions or a writable managed timestamp', () => {
  for (const extensions of [{ updateMany: 'no' }, { updateMany: { fields: ['name'] } }, { updateMany: { updatedAt: 'name' } }]) {
    expect(() => fixture({ extensions })).toThrow(/updateMany/);
  }
  expect(() => fixture({ fieldExtensions: { updateMany: 'false' } })).toThrow(/updateMany/);
});

it('never drops the find or write policy from an already built schema', async () => {
  for (const name of ['find', 'update_many']) {
    const { Item, run, adapter } = fixture({ find: ({ args }) => { args.AND = [visible]; },
      scope: ({ args }) => { args.active = { value: true }; } });
    delete Item.extensions.scope[name];
    expect((await run(update())).errors).toHaveLength(1);
    expect(adapter.updateMany).not.toHaveBeenCalled();
  }
});

it.each([
  { plugin: false },
  { permissions: { Mutation: { updateManyitem: false } } },
  { permissions: { Mutation: { updateitem: false } } },
  { permissions: { RootQueryType: { items: false } } },
  { permissions: { Item: { active: false } } },
  { permissions: { Item: { name: false } } },
  { scope: () => null },
  { scope: () => ({}) },
  { scope: ({ args }) => { args.workspace = { value: undefined }; } },
  { scope: ({ args }) => { args.missing = { value: true }; } },
  { scope: ({ args }) => { args.OR = [{}, visible]; } },
  { scope: ({ args }) => { args.AND = [{ conditions: [{ field: 'name', path: 'id', value: 'x' }] }]; } },
  { find: ({ args }) => { args.workspace = { terms: [{ path: 'id', value: 'x' }] }; } },
  { find: ({ args }) => { args.workspace = { value: undefined }; } },
])('fails closed for an absent or denied grant or incomplete predicate %#', async options => {
  const { run, adapter } = fixture(options);
  expect((await run(update())).errors).toHaveLength(1);
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it.each(['{}', '{OR:[]}', '{OR:[null]}', '{conditions:[{field:"active"}]}',
  '{conditions:[{field:"workspace",value:"user"}]}', '{conditions:[{field:"virtual",value:"x"}]}',
  '{conditions:[{field:"active",valuePath:"name"}]}', '{conditions:[{field:"name",path:"sub",value:"abc"}]}',
  '{conditions:[{field:"active",operator:NIN,value:[]}]}', '{conditions:[{field:"active",value:[true]}]}',
])('rejects malformed or non-compilable filter %s', async filter => {
  const { run, adapter } = fixture();
  expect((await run(update(filter))).errors).toHaveLength(1);
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('keeps caller filters, native read scope and explicit write policy in one write', async () => {
  const scope = vi.fn(({ args }) => { args.workspace = { value: 'authorized' }; });
  const { run, adapter } = fixture({ scope, find: ({ args }) => { args.workspace = { value: 'read' }; } });
  expect((await run(update())).data).toEqual({ updateManyitem: { matchedCount: 3, modifiedCount: 2 } });
  expect(adapter.updateMany).toHaveBeenCalledOnce();
  const [, , args, patch, session] = adapter.updateMany.mock.calls[0];
  expect(JSON.stringify(args)).toContain('active');
  expect(JSON.stringify(args)).toContain('authorized');
  expect(JSON.stringify(args)).toContain('read');
  expect(patch).toEqual({ name: 'safe' });
  expect(session.memory).toBe(true);
  expect(scope.mock.calls[0][0]).toMatchObject({ session, patch, operation: 'update_many', context: { user: 'user' } });
});

it('executes native update validation and denies empty, null or undeclared assignments', async () => {
  const validate = vi.fn(() => { throw new SimfinityError('invalid', 'INVALID_INPUT', 400); });
  const { run, adapter } = fixture({ validate });
  for (const patch of ['{}', '{name:null}', '{protected:"x"}', '{active:false}', '{name:"bad"}']) {
    expect((await run(update(valid, patch))).errors).toHaveLength(1);
  }
  expect(validate).toHaveBeenCalledOnce();
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('does not reserve a new controller callback unless set updates are enabled', () => {
  const controller = { onUpdateManyCommitted: 'unrelated' };
  expect(() => fixture({ enabled: false, controller })).not.toThrow();
  expect(() => fixture({ controller })).toThrow(/onUpdateManyCommitted/);
});

it('rejects contradictory declarations that would stamp a blocked field', () => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.updateMany = vi.fn();
  const api = createRuntime(adapter);
  const Item = new GraphQLObjectType({
    name: 'Item', extensions: { updateMany: { updatedAt: 'stamp' } },
    fields: {
      id: { type: GraphQLID }, name: { type: GraphQLString },
      stamp: { type: new GraphQLScalarType({ name: 'DateTime' }), extensions: { readOnly: true, updateMany: false } },
    },
  });
  api.connect(null, Item, 'item', 'items');
  expect(() => api.createSchema()).toThrow(/updatedAt/);
});

it('cannot add a record lifecycle after constructing the set field', async () => {
  const controller = {};
  const { run, adapter } = fixture({ controller });
  controller.onUpdating = vi.fn();
  expect((await run(update())).errors).toHaveLength(1);
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('runs update middleware and cannot write a replacement patch', async () => {
  const middleware = vi.fn(async (params, next) => {
    if (params.operation === 'update') params.args = { input: { protected: 'value' } };
    await next();
  });
  const { run, adapter } = fixture({ middleware });
  expect((await run(update())).errors).toHaveLength(1);
  expect(middleware).toHaveBeenCalledOnce();
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it.each(['company', 'companyKey', 'parentKey', 'fallback'])('does not set a protected relation or link through %s', field => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.updateMany = vi.fn();
  const api = createRuntime(adapter);
  const Company = new GraphQLObjectType({
    name: 'Company', fields: () => ({
      id: { type: GraphQLID }, name: { type: GraphQLString },
      ...(field === 'fallback' && { fallback: { type: new GraphQLList(Contact), extensions: { readOnly: true, relation: {} } } }),
      contacts: { type: new GraphQLList(Contact), extensions: { relation: { connectionField: 'parentKey' } } },
    }),
  });
  const Contact = new GraphQLObjectType({
    name: 'Contact', fields: {
      id: { type: GraphQLID }, name: { type: GraphQLString },
      company: { type: Company, extensions: { relation: { connectionField: 'companyKey' } } },
      companyKey: { type: GraphQLString }, parentKey: { type: GraphQLString }, fallback: { type: GraphQLString },
    },
  });
  api.connect(null, Company, 'company', 'companies');
  api.connect(null, Contact, 'contact', 'contacts');
  const patch = api.createSchema().getType('ContactSetPatch').getFields();
  expect(patch.name).toBeDefined();
  expect(patch[field]).toBeUndefined();
  expect(adapter.updateMany).not.toHaveBeenCalled();
});
