import { GraphQLBoolean, GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import { expect, it, vi } from 'vitest';
import { auth, createRuntime, SimfinityError } from '@simtlix/simfinity-core';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const visible = { conditions: [{ field: 'workspace', value: 'authorized' }] };
const valid = '{conditions:[{field:"active",value:true}]}';
const update = (where = valid, patch = '{name:"safe"}') =>
  `mutation {updateManyitem(where:${where}, patch:${patch}) { matchedCount modifiedCount }}`;
const fixture = ({ permissions = {}, scope = () => visible, controller, fields = ['name'], plugin = true,
  find, validate, middleware, enabled = true } = {}) => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.enqueueAfterCommit = vi.fn();
  adapter.updateMany = vi.fn(async () => ({ matchedCount: 3, modifiedCount: 2 }));
  const api = createRuntime(adapter);
  const Item = new GraphQLObjectType({
    name: 'Item',
    fields: {
      id: { type: GraphQLID }, name: { type: GraphQLString, extensions: validate && { validations: { UPDATE: [{ validate }] } } },
      workspace: { type: GraphQLString, extensions: { queryable: false, readOnly: true } },
      active: { type: GraphQLBoolean }, protected: { type: GraphQLString, extensions: { readOnly: true } },
      virtual: { type: GraphQLString, resolve: () => 'x', extensions: { virtual: true } },
    },
    extensions: find && { scope: { find } },
  });
  api.connect(null, Item, 'item', 'items', controller);
  if (middleware) api.use(middleware);
  const schema = api.createSchema(null, null, null, enabled ? { updateMany: { Item: { fields, scope } } } : {});
  if (plugin) auth.createAuthPlugin(permissions, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  return { schema, adapter, run: source => graphql({ schema, source, contextValue: { user: 'user' } }) };
};

it('does not generate a set mutation by default or allow a per-record lifecycle to be skipped', () => {
  expect(fixture({ enabled: false }).schema.getMutationType().getFields().updateManyitem).toBeUndefined();
  for (const key of ['onUpdating', 'onUpdated', 'onUpdateCommitted']) {
    expect(() => fixture({ controller: { [key]() {} } })).toThrow(/updateMany/);
  }
  for (const field of ['id', 'protected', 'workspace', 'virtual', 'missing']) {
    expect(() => fixture({ fields: [field] })).toThrow(/updateMany/);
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
  { scope: () => ({ conditions: [{ field: 'workspace', value: undefined }] }) },
  { scope: () => ({ conditions: [{ field: 'missing', value: true }] }) },
  { scope: () => ({ OR: [{}, visible] }) },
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
  const scope = vi.fn(() => visible);
  const { run, adapter } = fixture({ scope, find: ({ args }) => { args.workspace = { value: 'read' }; } });
  expect((await run(update())).data).toEqual({ updateManyitem: { matchedCount: 3, modifiedCount: 2 } });
  expect(adapter.updateMany).toHaveBeenCalledOnce();
  const [, , args, patch, session] = adapter.updateMany.mock.calls[0];
  expect(JSON.stringify(args)).toContain('active');
  expect(JSON.stringify(args)).toContain('authorized');
  expect(JSON.stringify(args)).toContain('read');
  expect(patch).toEqual({ name: 'safe' });
  expect(session.memory).toBe(true);
  expect(scope.mock.calls[0][0]).toMatchObject({ session, patch, context: { user: 'user' } });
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
  expect(() => api.createSchema(null, null, null, {
    updateMany: { Contact: { fields: [field], scope: () => visible } },
  })).toThrow(/updateMany/);
  expect(adapter.updateMany).not.toHaveBeenCalled();
});
