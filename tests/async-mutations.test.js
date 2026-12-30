import { AsyncLocalStorage } from 'node:async_hooks';
import { GraphQLID, GraphQLObjectType, GraphQLSchema, GraphQLString, graphql } from 'graphql';
import { expect, it, vi } from 'vitest';
import { auth, createRuntime } from '@simtlix/simfinity-core';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const owner = ({ actorId, workspaceId }) => ({ actorId, workspaceId });
const actor = { actorId: 'a', workspaceId: 'w', token: 'secret' };
const add = 'mutation { additemAsync(input:{title:"private"}) {jobId} }';
const fixture = ({ plugin = true, context = owner, permissions = {}, hooks, dispose, enabled = true } = {}) => {
  const adapter = createOptimisticMemoryAdapter();
  const jobs = new Map();
  const store = {
    async create(job) { jobs.set(job.jobId, job); },
    async get(key) {
      const job = jobs.get(key.jobId);
      return Object.entries(key).every(([name, value]) => job?.[name] === value) ? job : null;
    },
    replace: vi.fn(async (job, expected) => {
      if (jobs.get(job.jobId)?.status !== expected) return false;
      jobs.set(job.jobId, job);
      return true;
    }),
  };
  adapter.mutationJobs = () => store;
  const api = createRuntime(adapter);
  const Item = new GraphQLObjectType({ name: 'Item', fields: { id: { type: GraphQLID }, title: { type: GraphQLString } } });
  api.connect(null, Item, 'item', 'items', hooks);
  const options = { transaction: { types: [Item] } };
  if (enabled) options.asyncMutations = { namespace: 'unit', owner, context, dispose };
  const schema = api.createSchema(null, null, null, options);
  if (plugin) auth.createAuthPlugin(permissions, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  const call = (source, contextValue = actor) => graphql({ schema, source, contextValue });
  const read = async (id, ctx) => {
    const result = await call(`{ mutationJob(jobId:"${id}") { status committed total errorCode operationIndex } }`, ctx);
    expect(result.errors).toBeUndefined();
    return result.data.mutationJob;
  };
  return { schema, call, read, adapter, jobs, store };
};

it('keeps the schema opt-in and requires native grants and a trusted owner', async () => {
  expect(fixture({ enabled: false }).schema.getMutationType().getFields().additemAsync).toBeUndefined();
  for (const params of [{ plugin: false }, { permissions: { Mutation: { additemAsync: false } } }]) {
    const { call, jobs } = fixture(params);
    expect((await call(add)).errors[0].extensions.code).toBe('FORBIDDEN');
    expect(jobs.size).toBe(0);
  }
  expect((await fixture().call(add, { actorId: { op: true }, workspaceId: 'w' })).errors).toBeDefined();
});

it('returns before execution, uses fresh authority, and isolates receipt reads and contents', async () => {
  let resume;
  const pending = new Promise(resolve => { resume = resolve; });
  const hook = vi.fn();
  const { call, jobs, read, store } = fixture({ context: async identity => { await pending; return identity; },
    hooks: { onSaved: hook } });
  const { jobId } = (await call(add)).data.additemAsync;
  expect(hook).not.toHaveBeenCalled();
  expect(jobs.get(jobId).status).toBe('PENDING');
  await vi.waitFor(async () => expect((await read(jobId)).status).toBe('RUNNING'));
  expect(await read(jobId, { ...actor, actorId: 'b' })).toBeNull();
  expect(await read(jobId, { ...actor, workspaceId: 'z' })).toBeNull();
  resume();
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ status: 'SUCCEEDED', committed: 1, total: 1 }));
  expect(hook.mock.calls[0][3]).toEqual(owner(actor));
  expect(store.replace.mock.calls.at(-1)[2]).toMatchObject({ memory: true });
  expect(JSON.stringify([...jobs.values()])).not.toMatch(/secret|private/);
});

it.each(['additem', 'additemAsync', 'identity'])('rechecks %s before executing', async key => {
  const { call, read, adapter } = fixture({
    permissions: { Mutation: { [key]: (p, args, ctx) => !ctx.revoked } },
    context: identity => ({ ...identity, revoked: true, ...(key === 'identity' && { actorId: 'b' }) }),
  });
  const { jobId } = (await call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ status: 'FAILED', committed: 0, errorCode: 'FORBIDDEN' }));
  expect(adapter.stored('Item', '1000')).toBeNull();
});

it('runs transaction entry checks, rolls back, and masks error contents', async () => {
  const { call, read, adapter, jobs } = fixture({ permissions: { Mutation: { updateitem: false } } });
  const { jobId } = (await call('mutation {transactionAsync(operations:[{additem:{title:"private"}},{updateitem:{id:"$0",title:"two"}}]){jobId}}')).data.transactionAsync;
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({
    status: 'FAILED', total: 2, committed: 0, errorCode: 'FORBIDDEN', operationIndex: 1,
  }));
  expect(adapter.stored('Item', '1000')).toBeNull();
  expect(JSON.stringify([...jobs.values()])).not.toContain('private');
});

it('never overwrites atomic success after a lost commit reply', async () => {
  const { call, adapter, read } = fixture();
  const original = adapter.withTransaction;
  adapter.withTransaction = async (...args) => {
    await original(...args);
    throw new Error('unknown outcome');
  };
  const { jobId } = (await call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ status: 'SUCCEEDED', committed: 1 }));
});

it('reports a confirmed rollback after an earlier attempt staged success', async () => {
  const { call, store, read, jobs, adapter } = fixture();
  adapter.withTransaction = async (session, body) => {
    const before = new Map(jobs);
    await body({ attempt: 1 });
    for (const [id, receipt] of before) jobs.set(id, receipt);
    throw new Error('not committed');
  };
  const { jobId } = (await call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ status: 'FAILED', committed: 0 }));
  expect(store.replace.mock.calls.at(-1)[1]).toBe('RUNNING');
});

it('preserves uncertainty when a terminal receipt cannot be persisted', async () => {
  const { call, read, store } = fixture({ context: () => { throw new Error('sensitive'); } });
  const original = store.replace.getMockImplementation();
  store.replace.mockImplementation((job, expected) => {
    if (job.status === 'FAILED') throw new Error('database down');
    return original(job, expected);
  });
  const { jobId } = (await call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ status: 'UNKNOWN', committed: null }));
});

it('rejects lossy workspace identifiers and releases temporary execution contexts', async () => {
  expect((await fixture().call(add, { ...actor, workspaceId: '\ud800' })).errors).toBeDefined();
  const dispose = vi.fn();
  await fixture({ dispose }).call(add);
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledWith(owner(actor)));
});

it('applies the same installed checks as synchronous execution in reverse plugin order', async () => {
  const permissions = { Mutation: { additem: false } };
  const { call, read } = fixture({ permissions });
  permissions.Mutation.additem = true;
  const job = (await call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await read(job.jobId)).toMatchObject({ errorCode: 'FORBIDDEN' }));
  const f = fixture({ permissions: { Mutation: { additem: (p, a, ctx) => !ctx.revoked } } });
  auth.createAuthPlugin({ Mutation: { additem: (p, a, ctx) => { ctx.revoked = true; } } },
    { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema: f.schema });
  const other = (await f.call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await f.read(other.jobId)).toMatchObject({ errorCode: 'FORBIDDEN' }));
});

it('does not transport request-local state into the new execution', async () => {
  const local = new AsyncLocalStorage();
  const seen = [];
  const { call } = local.run('build', () => fixture({ context: identity => {
    seen.push(local.getStore()); return identity;
  } }));
  await local.run('submit', () => call(add));
  await vi.waitFor(() => expect(seen).toEqual([undefined]));
});

it('refuses a copied schema with different root grants', async () => {
  const { schema, jobs } = fixture();
  const copy = new GraphQLSchema(schema.toConfig());
  auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema: copy });
  const result = await graphql({ schema: copy, source: add, contextValue: actor });
  expect(result.errors?.[0].extensions.code).toBe('FORBIDDEN');
  expect(jobs.size).toBe(0);
});

it.each(['PENDING', 'RUNNING'])('does not misclassify a %s receipt read across completion', async status => {
  let release;
  let disposed;
  const wait = new Promise(resolve => { release = resolve; });
  const done = new Promise(resolve => { disposed = resolve; });
  const { call, store, read, jobs } = fixture({
    context: async identity => { await wait; return identity; }, dispose: () => disposed(),
  });
  const { jobId } = (await call(add)).data.additemAsync;
  if (status === 'RUNNING') await vi.waitFor(() => expect(jobs.get(jobId).status).toBe('RUNNING'));
  const get = store.get;
  store.get = async key => {
    const snapshot = await get(key);
    release();
    await done;
    return snapshot;
  };
  expect((await read(jobId)).status).toBe(status);
  expect(await read(jobId)).toMatchObject({ status: 'SUCCEEDED', committed: 1 });
});
