import { GraphQLID, GraphQLObjectType, GraphQLSchema, GraphQLString, graphql } from 'graphql';
import { expect, it, vi } from 'vitest';
import { auth, createRuntime } from '@simtlix/simfinity-core';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const args = '(where: {conditions: [{field: "title", value: "old"}]}, patch: {title: "new"})';
const direct = `mutation { updateManyitem${args} { modifiedCount } }`;
const submit = `mutation { updateManyitemAsync${args} { jobId } }`;
const grants = { updateManyitem: true, updateManyitemAsync: true };
const withJobs = { asyncMutations: { namespace: 'unit', ownerKey: () => 'owner', context: () => ({}) } };
const entity = (name, extensions) => new GraphQLObjectType({
  name, extensions, fields: { id: { type: GraphQLID }, title: { type: GraphQLString } },
});

const fixture = (...permissions) => {
  const adapter = createOptimisticMemoryAdapter();
  const jobs = new Map();
  adapter.mutationJobs = () => ({
    create(job) { jobs.set(job.jobId, job); return true; },
    get({ jobId }) { return jobs.get(jobId); },
    replace(job, expected) {
      if (jobs.get(job.jobId)?.status !== expected) return false;
      jobs.set(job.jobId, job);
      return true;
    },
  });
  adapter.updateMany = vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 }));
  const api = createRuntime(adapter);
  const Item = new GraphQLObjectType({
    name: 'Item',
    extensions: { scope: { find({ args }) { args.visible = { value: 'yes' }; } } },
    fields: {
      id: { type: GraphQLID },
      title: { type: GraphQLString },
      visible: { type: GraphQLString, extensions: { readOnly: true } },
    },
  });
  api.connect(null, Item, 'item', 'items');
  api.registerMutation('updateManyLabels', 'Custom', null, GraphQLString, () => 'custom');
  api.registerMutation('updateManyLabelsAsync', 'Custom', null, GraphQLString, () => 'custom');
  const schema = api.createSchema(null, null, null, {
    asyncMutations: {
      namespace: 'unit', ownerKey: () => 'owner', context: () => ({ fresh: true }), onError() {},
    },
  });
  for (const permission of permissions) {
    auth.createAuthPlugin(permission, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  }
  const run = source => graphql({ schema, source, contextValue: {} });
  const receipt = async jobId => {
    const result = await run(`{mutationJob(jobId: "${jobId}") {status errorCode modifiedCount}}`);
    expect(result.errors).toBeUndefined();
    return result.data.mutationJob;
  };
  return { schema, run, adapter, jobs, receipt };
};

it.each([
  ['no native plugin', []],
  ['default ALLOW', [{}]],
  ['a wildcard', [{ Mutation: { '*': true } }]],
  ['an ordinary update grant', [{ Mutation: { updateitem: true } }]],
  ['a second plugin without a grant', [{ Mutation: grants }, { Mutation: { '*': true } }]],
  ['a denial before another plugin grants access', [
    { Mutation: { updateManyitem: false, updateManyitemAsync: false } }, { Mutation: grants },
  ]],
])('does not accept %s for generated set writes', async (_, permissions) => {
  const { run, adapter, jobs } = fixture(...permissions);
  for (const source of [direct, submit]) {
    expect((await run(source)).errors).toMatchObject([{ extensions: { code: 'FORBIDDEN' } }]);
  }
  expect(jobs.size).toBe(0);
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('keeps the exact direct grant separate from permission to submit a job', async () => {
  const { run, jobs } = fixture({ Mutation: { updateManyitem: true, '*': true } });
  expect((await run(direct)).data).toEqual({ updateManyitem: { modifiedCount: 1 } });
  expect((await run(submit)).errors).toMatchObject([{ extensions: { code: 'FORBIDDEN' } }]);
  expect(jobs.size).toBe(0);
});

it.each(['updateManyitem', 'updateManyitemAsync'])('never repurposes the permissions of a reserved custom root %s', name => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.updateMany = vi.fn();
  adapter.mutationJobs = () => ({ create() {}, get() {}, replace() {} });
  const api = createRuntime(adapter);
  api.connect(null, entity('Item'), 'item', 'items');
  api.registerMutation(name, 'Custom', null, GraphQLString, () => 'custom');
  for (const custom of [[name], []]) {
    const fields = api.createSchema(null, null, custom, withJobs).getMutationType().getFields();
    expect(fields[name]?.type).toBe(custom.length ? GraphQLString : undefined);
    expect(fields[name === 'updateManyitem' ? 'updateManyitemAsync' : 'updateManyitem']).toBeUndefined();
  }
});

it('keeps a grant on an ordinary mutation from turning into a set grant in a narrower schema', async () => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.updateMany = vi.fn(async () => ({ matchedCount: 1, modifiedCount: 1 }));
  const api = createRuntime(adapter);
  const Item = entity('Item');
  api.connect(null, Item, 'item', 'items');
  api.connect(null, entity('Many'), 'Manyitem', 'manyItems');
  const plugin = auth.createAuthPlugin({ Mutation: { updateManyitem: true } }, { defaultPolicy: 'ALLOW' });
  const full = api.createSchema();
  plugin.onSchemaChange({ schema: full });
  expect(full.getMutationType().getFields().updateManyitem.extensions.simfinityMutation.operation).toBe('update');
  const schema = api.createSchema(null, [Item]);
  plugin.onSchemaChange({ schema });
  expect((await graphql({ schema, source: direct })).errors?.[0].message).toContain('Cannot query field');
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('omits disabled types in both execution modes without affecting individual operations', () => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.updateMany = vi.fn();
  adapter.mutationJobs = () => ({ create() {}, get() {}, replace() {} });
  const api = createRuntime(adapter);
  api.connect(null, entity('Item', { updateMany: false }), 'item', 'items');
  const schema = api.createSchema(null, null, null, withJobs);
  const fields = schema.getMutationType().getFields();
  expect(fields.updateManyitem).toBeUndefined();
  expect(fields.updateManyitemAsync).toBeUndefined();
  expect(fields.updateitem).toBeDefined();
  expect(fields.updateitemAsync).toBeDefined();
});

it('preserves ordinary Async siblings when another endpoint ends in Async', () => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.updateMany = vi.fn();
  adapter.mutationJobs = () => ({ create() {}, get() {}, replace() {} });
  const api = createRuntime(adapter);
  api.connect(null, entity('Item'), 'itemAsync', 'items');
  api.connect(null, entity('Many'), 'Manyitem', 'manyItems');
  const fields = api.createSchema(null, null, null, withJobs).getMutationType().getFields();
  expect(fields.updateManyitemAsync.extensions.simfinityAsync.source).toBe('updateManyitem');
  expect(fields.updateManyitemAsyncAsync).toBeUndefined();
});

const revoked = (parent, args, ctx) => !ctx.fresh;
it.each([
  ['missing direct grant', { Mutation: { '*': true, updateManyitemAsync: true } }],
  ['revoked direct grant', { Mutation: { ...grants, updateManyitem: revoked } }],
  ['revoked submission grant', { Mutation: { ...grants, updateManyitemAsync: revoked } }],
  ['revoked ordinary update', { Mutation: { ...grants, updateitem: revoked } }],
  ['revoked list', { Mutation: grants, RootQueryType: { items: revoked } }],
  ['revoked field', { Mutation: grants, Item: { title: revoked } }],
])('rejects a %s at execution with rebuilt authority', async (_, permissions) => {
  const { run, adapter, receipt } = fixture(permissions);
  const { jobId } = (await run(submit)).data.updateManyitemAsync;
  await expect.poll(() => receipt(jobId)).toEqual({ status: 'FAILED', errorCode: 'FORBIDDEN', modifiedCount: null });
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('accepts both exact grants on every installed plugin', async () => {
  const { run, receipt } = fixture({ Mutation: grants }, { Mutation: grants });
  const { jobId } = (await run(submit)).data.updateManyitemAsync;
  await expect.poll(() => receipt(jobId)).toEqual({ status: 'SUCCEEDED', errorCode: null, modifiedCount: 1 });
});

it('keeps one check per root when the same plugin processes shared fields again', async () => {
  const { schema, run, receipt, adapter } = fixture();
  let allowed = true;
  const check = vi.fn(() => allowed);
  const plugin = auth.createAuthPlugin({
    Mutation: { '*': true, updateManyitem: check, updateManyitemAsync: check },
  }, { defaultPolicy: 'ALLOW' });
  plugin.onSchemaChange({ schema });
  plugin.onSchemaChange({ schema });
  plugin.onSchemaChange({ schema: new GraphQLSchema(schema.toConfig()) });
  const { jobId } = (await run(submit)).data.updateManyitemAsync;
  allowed = false;
  await expect.poll(() => receipt(jobId)).toMatchObject({ status: 'FAILED', errorCode: 'FORBIDDEN' });
  expect((await run(direct)).errors).toMatchObject([{ extensions: { code: 'FORBIDDEN' } }]);
  expect(check).toHaveBeenCalledTimes(3);
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('still denies a wildcard after reinstalling the same plugin with default DENY', async () => {
  const { schema, run, jobs, adapter } = fixture();
  const plugin = auth.createAuthPlugin({
    Mutation: { '*': true }, RootQueryType: { '*': true }, Item: { '*': true },
    UpdateManyResult: { '*': true }, MutationJobHandle: { '*': true },
  });
  plugin.onSchemaChange({ schema });
  plugin.onSchemaChange({ schema });
  for (const source of [direct, submit]) {
    expect((await run(source)).errors).toMatchObject([{ extensions: { code: 'FORBIDDEN' } }]);
  }
  expect(jobs.size).toBe(0);
  expect(adapter.updateMany).not.toHaveBeenCalled();
});

it('retains wildcard grants for custom names and ordinary updates', async () => {
  const { run, adapter } = fixture({ Mutation: { '*': true } });
  adapter.seed('Item', { _id: '1', title: 'old' });
  const result = await run(`mutation {
    updateManyLabels
    updateManyLabelsAsync
    updateitem(input: { id: "1", title: "new" }) { title }
  }`);
  expect(result.errors).toBeUndefined();
  expect(result.data).toEqual({ updateManyLabels: 'custom', updateManyLabelsAsync: 'custom', updateitem: { title: 'new' } });
});
