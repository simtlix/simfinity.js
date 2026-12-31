import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { GraphQLError, GraphQLID, GraphQLObjectType, GraphQLSchema, GraphQLString, graphql } from 'graphql';
import { expect, it, vi } from 'vitest';
import { auth, configureMutationLimits, createRuntime, SimfinityError } from '@simtlix/simfinity-core';
import { submission } from '../packages/core/src/mutation-submission.js';
import { createOptimisticMemoryAdapter, transientError } from './helpers/optimistic-memory-adapter.js';

const ownerKey = context => context.subject;
const restore = subject => ({ subject });
const actor = { subject: 'account:α', token: 'secret' };
const add = 'mutation { additemAsync(input:{title:"private"}) {jobId} }';
const fixture = ({ plugin = true, context = restore, permissions = {}, hooks, middleware, dispose, enabled = true, settings = {} } = {}) => {
  const adapter = createOptimisticMemoryAdapter();
  const jobs = new Map();
  const store = {
    async create(job) {
      if (jobs.has(job.jobId)) return false;
      jobs.set(job.jobId, job);
      return true;
    },
    async get(key) {
      const job = jobs.get(key.jobId);
      return Object.entries(key).every(([name, value]) => job?.[name] === value) ? job : null;
    },
    replace: vi.fn(async (job, expected) => {
      const current = jobs.get(job.jobId);
      if (current?.status !== expected || current.runId !== job.runId) return false;
      jobs.set(job.jobId, job);
      return true;
    }),
  };
  adapter.mutationJobs = () => store;
  const api = createRuntime(adapter);
  if (middleware) api.use(middleware);
  const Item = new GraphQLObjectType({ name: 'Item', fields: { id: { type: GraphQLID }, title: { type: GraphQLString } } });
  api.connect(null, Item, 'item', 'items', hooks);
  const options = { transaction: { types: [Item] } };
  if (enabled) options.asyncMutations = { namespace: 'unit', ownerKey, context, dispose, ...settings };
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
  for (const settings of [{ ownerKey: undefined }, { ownerKey: 'static' }, { owner: () => ({}) }]) {
    expect(() => fixture({ settings })).toThrow(/ownerKey/);
  }
});

it.each([null, undefined, false, 0, {}, '', '  ', 'x'.repeat(129), '\ud800', 'key\0value'])(
  'rejects invalid owner key %j before storage on submit and poll', async subject => {
    const { call, store, jobs } = fixture();
    const get = vi.spyOn(store, 'get');
    for (const source of [add, `{mutationJob(jobId:"${randomUUID()}"){status}}`]) {
      expect((await call(source, { subject })).errors[0].extensions.code).toBe('FORBIDDEN');
    }
    expect(jobs.size).toBe(0);
    expect(get).not.toHaveBeenCalled();
  },
);

it('passes only the exact opaque key to the host and revalidates the fresh context', async () => {
  const subject = ' ' + '📖'.repeat(63) + ' ';
  const resolve = vi.fn(async ctx => ctx.subject);
  const context = vi.fn(async key => ({ subject: key, fresh: true }));
  const { call, jobs, schema } = fixture({ settings: { ownerKey: resolve, context } });
  const request = { subject, token: 'secret', extra: 'private' };
  const { jobId } = (await call(add, request)).data.additemAsync;
  await vi.waitFor(() => expect(jobs.get(jobId).status).toBe('SUCCEEDED'));
  expect(context.mock.calls).toEqual([[subject]]);
  expect(resolve.mock.calls).toEqual([[request], [{ subject, fresh: true }]]);
  expect(jobs.get(jobId)).toMatchObject({ ownerKey: subject, namespace: 'unit' });
  expect(JSON.stringify(jobs.get(jobId))).not.toMatch(/secret|private|actorId|workspaceId|tenantId/);
  expect(schema.getType('MutationJob').getFields().ownerKey).toBeUndefined();
  expect(schema.getMutationType().getFields().additemAsync.args.map(a => a.name)).toEqual(['input', 'idempotencyKey']);
});

it('returns before execution, uses fresh authority, and isolates receipt reads and contents', async () => {
  let resume;
  const pending = new Promise(resolve => { resume = resolve; });
  const hook = vi.fn();
  const { call, jobs, read, store } = fixture({ context: async identity => { await pending; return restore(identity); },
    hooks: { onSaved: hook } });
  const { jobId } = (await call(add)).data.additemAsync;
  expect(hook).not.toHaveBeenCalled();
  expect(jobs.get(jobId).status).toBe('PENDING');
  await vi.waitFor(async () => expect((await read(jobId)).status).toBe('RUNNING'));
  expect(await read(jobId, { ...actor, subject: 'b' })).toBeNull();
  resume();
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ status: 'SUCCEEDED', committed: 1, total: 1 }));
  expect(hook.mock.calls[0][3]).toEqual(restore(actor.subject));
  expect(store.replace.mock.calls.at(-1)[2]).toMatchObject({ memory: true });
  expect(JSON.stringify([...jobs.values()])).not.toMatch(/secret|private/);
});

it.each(['additem', 'additemAsync', 'identity'])('rechecks %s before executing', async key => {
  const { call, read, adapter } = fixture({
    permissions: { Mutation: { [key]: (p, args, ctx) => !ctx.revoked } },
    context: subject => ({ subject: key === 'identity' ? 'b' : subject, revoked: true }),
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
  const onError = vi.fn();
  const idle = Promise.withResolvers();
  const { call, adapter, read } = fixture({ settings: { onError, onActiveChange: count => { if (!count) idle.resolve(); } } });
  const original = adapter.withTransaction;
  adapter.withTransaction = async (...args) => {
    await original(...args);
    throw new Error('unknown outcome');
  };
  const { jobId } = (await call(add)).data.additemAsync;
  await idle.promise;
  expect(await read(jobId)).toMatchObject({ status: 'SUCCEEDED', committed: 1 });
  expect(onError).not.toHaveBeenCalled();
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
  const onError = vi.fn();
  const { call, read, store } = fixture({ context: () => { throw new Error('sensitive'); }, settings: { onError } });
  const original = store.replace.getMockImplementation();
  store.replace.mockImplementation((job, expected) => {
    if (job.status === 'FAILED') throw new Error('database down');
    return original(job, expected);
  });
  const { jobId } = (await call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ status: 'UNKNOWN', committed: null }));
  expect(onError.mock.calls).toEqual([[{ jobId, operation: 'additem', phase: 'persistence', errorCode: 'MUTATION_RECEIPT_UNAVAILABLE' }]]);
});

it('releases temporary execution contexts', async () => {
  const dispose = vi.fn();
  await fixture({ dispose }).call(add);
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledWith(restore(actor.subject)));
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
    seen.push(local.getStore()); return restore(identity);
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
    context: async identity => { await wait; return restore(identity); }, dispose: () => disposed(),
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

it.each([
  ['INVALID_VAT', 400, 'INVALID_VAT'], ['DUPLICATE_KEY', 409, 'DUPLICATE_KEY'],
  ['VAT=private', 400, 'MUTATION_FAILED'], ['SENSITIVE', 500, 'MUTATION_FAILED'],
  ['A'.repeat(65), 400, 'MUTATION_FAILED'], ['INVALID_VAT', undefined, 'MUTATION_FAILED'],
])('reports only safe public error codes for %s %s', async (code, status, expected) => {
  const onError = vi.fn();
  const { call, read, jobs } = fixture({ hooks: { onSaving() {
    throw Object.assign(new Error('private data'), { extensions: { code, status, details: 'secret' } });
  } }, settings: { onError } });
  const { jobId } = (await call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ status: 'FAILED', errorCode: expected }));
  expect(onError).toHaveBeenCalledWith({ jobId, operation: 'additem', phase: 'execute', errorCode: expected });
  expect(JSON.stringify([jobs.get(jobId), onError.mock.calls])).not.toMatch(/secret|private|stack|SENSITIVE/);
});

it('keeps an indexed public transaction error and logs a safe summary if the reporter fails', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const { call, read } = fixture({
      hooks: { onSaving() { throw new SimfinityError('secret', 'INVALID_VAT', 422); } },
      settings: { onError: async () => { throw new Error('more secret data'); } },
    });
    const { jobId } = (await call('mutation {transactionAsync(operations:[{additem:{title:"private"}}]) {jobId}}')).data.transactionAsync;
    await vi.waitFor(async () => expect(await read(jobId)).toMatchObject({ errorCode: 'INVALID_VAT', operationIndex: 0 }));
    expect(JSON.stringify(log.mock.calls)).toContain('INVALID_VAT');
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/secret|private|stack/);
  } finally { log.mockRestore(); }
});

it('a delayed pending job is still pending to an observer and the poll cannot cancel it', async () => {
  const { call, jobs, read, store } = fixture();
  const other = fixture();
  other.store.get = store.get;
  const jobId = randomUUID();
  jobs.set(jobId, { jobId, namespace: 'unit', runId: randomUUID(), ownerKey: ownerKey(actor),
    status: 'PENDING', operation: 'additem', committed: 0, total: 1 });
  expect(await other.read(jobId)).toMatchObject({ status: 'PENDING', committed: 0 });
  expect(await read(jobId)).toMatchObject({ status: 'PENDING' });
  expect((await call(add)).errors).toBeUndefined();
});

it('checks the pending claim before running and snapshots shared GraphQL inputs', async () => {
  const saved = [];
  const f = fixture({ hooks: { onSaved(row) { saved.push(row.title); } } });
  const original = f.store.replace.getMockImplementation();
  f.store.replace.mockImplementationOnce(() => false);
  await f.call(add);
  await vi.waitFor(() => expect(f.store.replace).toHaveBeenCalled());
  expect(saved).toEqual([]);
  f.store.replace.mockImplementation(original);
  const mutable = { title: 'original' };
  const { data } = await graphql({ schema: f.schema, source: 'mutation($input: ItemInput!) { additemAsync(input:$input){jobId} }',
    variableValues: { input: mutable }, contextValue: actor });
  mutable.title = 'changed';
  await vi.waitFor(async () => expect(await f.read(data.additemAsync.jobId)).toMatchObject({ status: 'SUCCEEDED' }));
  expect(saved).toEqual(['original']);
});

const retry = (key, title = 'text') => `mutation { additemAsync(input:{title:"${title}"}, idempotencyKey:"${key}") {jobId} }`;

it('atomically deduplicates equal submissions, distinguishes owners and rejects a changed operation or input', async () => {
  const key = randomUUID();
  const f = fixture();
  const first = { ...actor, subject: 'Nórth' };
  const attempts = await Promise.all(Array.from({ length: 12 }, () => f.call(retry(key), first)));
  expect(attempts[0].errors).toBeUndefined();
  const ids = new Set(attempts.map(result => result.data.additemAsync.jobId));
  expect(ids.size).toBe(1);
  const [id] = ids;
  await vi.waitFor(async () => expect(await f.read(id, first)).toMatchObject({ status: 'SUCCEEDED', committed: 1 }));
  expect(f.adapter.stored('Item', '1001')).toBeNull();
  for (const attempt of [retry(key, 'different'), `mutation { deleteitemAsync(id:"1000",idempotencyKey:"${key}") {jobId} }`]) {
    const result = await f.call(attempt, first);
    expect(result.errors[0].extensions.code).toBe('IDEMPOTENCY_CONFLICT');
    expect(JSON.stringify(result)).not.toContain('different');
  }
  for (const subject of ['nórth', 'Nórth ', 'No\u0301rth']) {
    const ctx = { subject };
    expect(await f.read(id, ctx)).toBeNull();
    const next = await f.call(retry(key), ctx);
    expect(next.data.additemAsync.jobId).not.toBe(id);
  }
  const other = fixture({ settings: { namespace: 'other' } });
  other.store.get = f.store.get;
  expect(await other.read(id, first)).toBeNull();
  expect((await other.call(retry(key), first)).data.additemAsync.jobId).not.toBe(id);
  expect(await f.read(id, actor)).toBeNull();
  const content = JSON.stringify([...f.jobs.values()]);
  expect(content).not.toContain(key);
  expect(content).not.toMatch(/secret|text/);
});

it('limits admissions, reports outstanding work through cleanup and timestamps the receipt', async () => {
  const hold = Promise.withResolvers();
  const onActiveChange = vi.fn();
  const f = fixture({ settings: { maxActive: 1, onActiveChange }, dispose: () => hold.promise });
  const key = randomUUID();
  try {
    const { jobId } = (await f.call(retry(key))).data.additemAsync;
    await vi.waitFor(async () => expect(await f.read(jobId)).toMatchObject({ status: 'SUCCEEDED' }));
    expect((await f.call(retry(key))).data.additemAsync.jobId).toBe(jobId);
    expect((await f.call(add)).errors[0].extensions.code).toBe('MUTATION_CAPACITY_EXCEEDED');
    expect(onActiveChange.mock.calls).toEqual([[1]]);
    const { createdAt, finishedAt } = f.jobs.get(jobId);
    expect(Date.parse(finishedAt)).toBeGreaterThanOrEqual(Date.parse(createdAt));
  } finally { hold.resolve(); }
  await vi.waitFor(() => expect(onActiveChange.mock.calls).toEqual([[1], [0]]));
});

it('counts a missing delete as zero and keeps a bounded receipt of actual top-level writes', async () => {
  const f = fixture();
  const { jobId } = (await f.call('mutation { deleteitemAsync(id:"123"){jobId} }')).data.deleteitemAsync;
  await vi.waitFor(async () => expect(await f.read(jobId)).toMatchObject({ status: 'SUCCEEDED', committed: 0 }));
  const tx = (await f.call('mutation { transactionAsync(operations:[{additem:{title:"made"}},{deleteitem:{id:"999"}}]) {jobId} }')).data.transactionAsync;
  await vi.waitFor(async () => expect(await f.read(tx.jobId)).toMatchObject({ status: 'SUCCEEDED', total: 2, committed: 1 }));
  expect(f.jobs.get(tx.jobId).results).toEqual([{ operationIndex: 0, operation: 'additem', id: '1000', typeName: 'Item' }]);
});

it('requires native auth even to poll an unknown receipt and denies a missing owner on reconstruction', async () => {
  const poll = `{mutationJob(jobId:"${randomUUID()}"){status}}`;
  expect((await fixture({ plugin: false }).call(poll)).errors[0].extensions.code).toBe('FORBIDDEN');
  const f = fixture({ context: () => null });
  const { jobId } = (await f.call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await f.read(jobId)).toMatchObject({ status: 'FAILED', errorCode: 'FORBIDDEN' }));
  expect(f.adapter.stored('Item', '1000')).toBeNull();
});

it('rechecks polling permission and refuses an unscoped adapter result', async () => {
  const f = fixture({ permissions: { RootQueryType: { mutationJob: (_, args, ctx) => !ctx.revoked } } });
  const { jobId } = (await f.call(add)).data.additemAsync;
  await vi.waitFor(async () => expect((await f.read(jobId)).status).toBe('SUCCEEDED'));
  f.store.get = vi.fn(async () => f.jobs.get(jobId));
  const denied = await f.call(`{mutationJob(jobId:"${jobId}"){status}}`, { ...actor, revoked: true });
  expect(denied.errors[0].extensions.code).toBe('FORBIDDEN');
  expect(f.store.get).not.toHaveBeenCalled();
  expect(await f.read(jobId, { subject: 'another' })).toBeNull();
  expect(await f.read(jobId)).toMatchObject({ status: 'SUCCEEDED' });
});

it('isolates a shared variable when a later synchronous root mutates its input in place', async () => {
  let counter = 0;
  const titles = [];
  const f = fixture({ hooks: { onSaved(row) { titles.push(row.title); } },
    middleware: ({ operation, args }, next) => {
      if (operation === 'save') args.input.title += String(++counter);
      return next();
    } });
  const result = await graphql({ schema: f.schema, contextValue: actor, variableValues: { i: { title: 'x' } },
    source: 'mutation ($i: ItemInput!) { a:additemAsync(input:$i){jobId} b:additem(input:$i){id} }' });
  expect(result.errors).toBeUndefined();
  await vi.waitFor(async () => expect(await f.read(result.data.a.jobId)).toMatchObject({ status: 'SUCCEEDED' }));
  expect(titles).toEqual(['x1', 'x2']);
});

it.each(['create', 'get'])('sanitizes %s receipt failures before GraphQL and host reporting', async method => {
  const onError = vi.fn();
  const f = fixture({ settings: { onError } });
  f.store[method] = () => { throw new Error('private driver details'); };
  const result = await f.call(method === 'create' ? add : `{mutationJob(jobId:"${randomUUID()}"){status}}`);
  expect(result.errors[0].extensions.code).toBe('MUTATION_RECEIPT_UNAVAILABLE');
  expect(onError).toHaveBeenCalledWith({ jobId: expect.any(String), operation: method === 'create' ? 'additem' : 'mutationJob',
    phase: 'persistence', errorCode: 'MUTATION_RECEIPT_UNAVAILABLE' });
  expect(JSON.stringify([result, onError.mock.calls])).not.toMatch(/private|stack/);
});

it('does not expose exceptions while deriving the receipt owner', async () => {
  const f = fixture({ settings: { ownerKey() { throw new Error('private credentials'); } } });
  const result = await f.call(add);
  expect(result.errors[0].extensions.code).toBe('FORBIDDEN');
  expect(JSON.stringify(result)).not.toContain('private');
});

it.each([
  [{ extensions: { status: 400, code: 'PRIVATE' } }, 'MUTATION_FAILED'],
  [Object.assign(new Error('hidden', { cause: new SimfinityError('hidden', 'PRIVATE', 400) }),
    { extensions: { operationIndex: 0 } }), 'MUTATION_FAILED'],
  [new GraphQLError('message', { originalError: new SimfinityError('hidden', 'INVALID_VAT', 422),
    extensions: { code: 'PRIVATE' } }), 'INVALID_VAT'],
  [new GraphQLError('hidden', { extensions: { code: 'INTERNAL_SERVER_ERROR' } }), 'MUTATION_FAILED'],
  [new GraphQLError('hidden', { extensions: { code: 'INVALID_VAT' } }), 'INVALID_VAT'],
])('respects public application error boundaries, case %#', async (cause, expected) => {
  const onError = vi.fn();
  const f = fixture({ hooks: { onSaving() { throw cause; } }, settings: { onError } });
  const { jobId } = (await f.call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await f.read(jobId)).toMatchObject({ errorCode: expected, operationIndex: null }));
  expect(onError.mock.calls[0][0]).not.toHaveProperty('operationIndex');
  expect(JSON.stringify([f.jobs.get(jobId), onError.mock.calls])).not.toMatch(/PRIVATE|hidden/);
});

it('does not roll back a successful operation for an unrepresentable optional result ID', async () => {
  const f = fixture();
  f.adapter.newRecord = (model, input) => ({ ...input, _id: 1.25 });
  const { jobId } = (await f.call(add)).data.additemAsync;
  await vi.waitFor(async () => expect(await f.read(jobId)).toMatchObject({ status: 'SUCCEEDED', committed: 1 }));
  expect(f.jobs.get(jobId).results[0].id).toBeNull();
  expect(f.adapter.stored('Item', '1.25')).toBeTruthy();
});

it.each(['null', '"same"', '123', '"01234567-abcd-1abc-8def-0123456789ab"', '"01234567-abcd-4abc-0def-0123456789ab"'])('rejects invalid idempotency key %s before acceptance', async key => {
  const f = fixture();
  const result = await f.call(`mutation {additemAsync(input:{title:"x"}, idempotencyKey:${key}){jobId}}`);
  expect(result.errors[0].extensions.code).toBe('INVALID_INPUT');
  expect(f.jobs.size).toBe(0);
});

it('uses the actual transaction position even if an application error supplies its own', async () => {
  const onError = vi.fn();
  const f = fixture({ settings: { onError }, hooks: { onSaving(row, input) {
    if (input.title !== 'bad') return;
    const error = new SimfinityError('private', 'INVALID_VAT', 422);
    error.extensions.operationIndex = 0;
    throw error;
  } } });
  const { jobId } = (await f.call('mutation {transactionAsync(operations:[{additem:{title:"ok"}},{additem:{title:"bad"}}]){jobId}}')).data.transactionAsync;
  const expected = { operationIndex: 1, errorCode: 'INVALID_VAT' };
  await vi.waitFor(async () => expect(await f.read(jobId)).toMatchObject({ ...expected, status: 'FAILED', committed: 0 }));
  expect(f.jobs.get(jobId)).toMatchObject(expected);
  expect(onError).toHaveBeenCalledWith(expect.objectContaining(expected));
  expect(f.adapter.stored('Item', '1000')).toBeNull();
});

it('normalizes UUID case without changing the submission or repeating the write', async () => {
  const key = '01234567-abcd-4abc-8def-0123456789ab';
  const onSaved = vi.fn();
  const f = fixture({ hooks: { onSaved } });
  const first = await f.call(retry(key));
  expect(first.errors).toBeUndefined();
  expect(await f.call(retry(key.toUpperCase()))).toEqual(first);
  await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
});

it('preserves scalar types and list order but ignores nested object key order in request fingerprints', () => {
  const key = randomUUID();
  const hash = input => submission(key, { ownerKey: ownerKey(actor), namespace: 'unit' }, 'additem', { input }).requestHash;
  expect(hash({ data: { a: 1, b: 2 } })).toBe(hash({ data: { b: 2, a: 1 } }));
  const date = new Date(0);
  const inputs = [1, '1', 1n, date, date.toISOString(), {}, { field: null }, [1, 2], [2, 1], 0, -0];
  expect(new Set(inputs.map(hash)).size).toBe(inputs.length);
});

it.each([
  'jobId', 'runId', 'namespace', 'ownerKey', 'operation', 'requestHash', 'status', 'read failure',
])('refuses an unverified insert after %s mismatch or failure', async mismatch => {
  const onError = vi.fn();
  const f = fixture({ settings: { onError } });
  f.store.create = async job => {
    const stored = mismatch === 'read failure' ? job : { ...job, [mismatch]: mismatch === 'status' ? 'SUCCEEDED' : 'other' };
    f.jobs.set(job.jobId, stored);
    throw new Error('private insert error');
  };
  f.store.get = async key => {
    if (mismatch === 'read failure') throw new Error('private read error');
    return f.jobs.get(key.jobId);
  };
  const response = await f.call(retry(randomUUID()));
  expect(response.errors[0].extensions.code).toBe('MUTATION_RECEIPT_UNAVAILABLE');
  expect(onError.mock.calls).toEqual([[expect.objectContaining({ phase: 'persistence', operation: 'additem' })]]);
  expect(JSON.stringify([response, onError.mock.calls])).not.toContain('private');
  expect(f.store.replace).not.toHaveBeenCalled();
});

it('closes a pending receipt before a delayed claim can leave it running', async () => {
  const onError = vi.fn();
  const idle = Promise.withResolvers();
  const f = fixture({ settings: { onError, onActiveChange: count => { if (!count) idle.resolve(); } } });
  const replace = f.store.replace.getMockImplementation();
  let delayed;
  f.store.replace.mockImplementation(async (job, expected) => {
    if (job.status === 'RUNNING') {
      delayed = () => replace(job, expected);
      throw new Error('lost response');
    }
    const changed = await replace(job, expected);
    await delayed();
    return changed;
  });
  const { jobId } = (await f.call(add)).data.additemAsync;
  await idle.promise;
  expect(await f.read(jobId)).toMatchObject({ status: 'FAILED', committed: 0 });
  expect(f.adapter.stored('Item', '1000')).toBeNull();
  expect(onError.mock.calls).toEqual([[expect.objectContaining({ jobId, phase: 'execute' })]]);
});

it('leaves pending work unconfirmed when both the claim and the failure write are unavailable', async () => {
  const onError = vi.fn();
  const f = fixture({ settings: { onError } });
  f.store.replace.mockRejectedValue(new Error('private outage'));
  const key = randomUUID();
  const first = await f.call(retry(key));
  const { jobId } = first.data.additemAsync;
  await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.objectContaining({ phase: 'persistence' })));
  expect(await f.call(retry(key))).toEqual(first);
  expect(await f.read(jobId)).toMatchObject({ status: 'PENDING', committed: 0 });
  expect(f.adapter.stored('Item', '1000')).toBeNull();
  expect(onError.mock.calls).toEqual([[expect.objectContaining({ jobId, phase: 'persistence', errorCode: 'MUTATION_RECEIPT_UNAVAILABLE' })]]);
  expect(JSON.stringify(onError.mock.calls)).not.toContain('private');
});

const bestEffort = { bestEffort: true, onError: vi.fn() };
const batch = (operations, args = 'bestEffort:true') => `mutation {transactionAsync(${args} operations:[${operations}]){jobId}}`;
const pair = '{additem:{title:"first"}},{additem:{title:"second"}}';
const progress = async (f, jobId) => {
  const response = await f.call(`{mutationJob(jobId:"${jobId}"){
    status total processed committed results { operationIndex operation committed errorCode }
  }}`);
  expect(response.errors).toBeUndefined();
  return response.data.mutationJob;
};

it('offers independent writes only on an explicitly enabled asynchronous transaction', async () => {
  for (const value of [null, 'true', 1]) expect(() => fixture({ settings: { bestEffort: value } })).toThrow(/bestEffort/);
  for (const settings of [{}, { bestEffort: false }]) {
    const f = fixture({ settings });
    expect((await f.call(batch(pair))).errors[0].message).toMatch(/Unknown argument "bestEffort"/);
    expect(f.schema.getType('MutationJob').getFields().processed).toBeUndefined();
    expect(f.schema.getType('MutationJobStatus').getValue('PARTIAL')).toBeUndefined();
    expect(f.schema.getType('MutationJob').getFields().results.description)
      .toBe('Top-level record operations in commit order. Set updates report counts separately.');
    expect(f.jobs.size).toBe(0);
  }
  const f = fixture({ settings: bestEffort });
  const fields = f.schema.getMutationType().getFields();
  expect(Object.values(fields).filter(field => field.args.some(arg => arg.name === 'bestEffort'))).toEqual([fields.transactionAsync]);
  expect((await f.call(batch(pair, 'bestEffort:null'))).errors).toBeDefined();
  expect(f.jobs.size).toBe(0);
});

it('keeps omission and false atomic, preserves old fingerprints and rejects a changed mode', async () => {
  const f = fixture({ settings: bestEffort, permissions: { Mutation: { updateitem: false } } });
  const key = randomUUID();
  const args = 'idempotencyKey:"' + key + '"';
  const operations = '{additem:{title:"private"}},{updateitem:{id:"1000",title:"two"}}';
  const first = await f.call(batch(operations, args));
  const { jobId } = first.data.transactionAsync;
  await vi.waitFor(() => expect(f.jobs.get(jobId).status).toBe('FAILED'));
  expect(f.adapter.stored('Item', '1000')).toBeNull();
  expect(await progress(f, jobId)).toMatchObject({ committed: 0, processed: null, results: [] });
  const input = { operations: [{ additem: { title: 'private' } }, { updateitem: { id: '1000', title: 'two' } }] };
  expect(f.jobs.get(jobId).requestHash).toBe(submission(key, { namespace: 'unit', ownerKey: actor.subject }, 'transaction', input).requestHash);
  expect(await f.call(batch(operations, args + ',bestEffort:false'))).toEqual(first);
  expect((await f.call(batch(operations, args + ',bestEffort:true'))).errors[0].extensions.code).toBe('IDEMPOTENCY_CONFLICT');
});

it('validates the original operation count and cross-operation references before accepting any independent write', async () => {
  const f = fixture({ settings: bestEffort });
  configureMutationLimits({ maxTransactionOperations: 1 });
  try {
    expect((await f.call(batch(pair))).errors[0].extensions.code).toBe('TRANSACTION_OPERATIONS_EXCEEDED');
  } finally { configureMutationLimits({}); }
  const ref = '{additem:{title:"ok"}},{updateitem:{id:"$0",title:"bad"}}';
  expect((await f.call(batch(ref))).errors[0].extensions.code).toBe('INVALID_OPERATION_REFERENCE');
  expect(f.jobs.size).toBe(0);
  expect(f.adapter.stored('Item', '1000')).toBeNull();
  const atomic = await f.call(batch(ref, 'bestEffort:false'));
  await vi.waitFor(() => expect(f.jobs.get(atomic.data.transactionAsync.jobId).status).toBe('SUCCEEDED'));
});

it('refreshes the owner per step, checks the full submission and the actual singleton, and disposes failed contexts', async () => {
  let attempt = 0;
  const context = subject => ({ subject: ++attempt === 2 ? 'someone else' : subject, attempt });
  const dispose = vi.fn();
  const asyncRule = vi.fn((p, args) => args.bestEffort && args.operations.length === 3);
  const syncRule = vi.fn((p, args) => args.operations.length === 1 && !('bestEffort' in args));
  const settings = { ...bestEffort, onError: vi.fn() };
  const f = fixture({ context, dispose, settings, permissions: { Mutation: { transaction: syncRule, transactionAsync: asyncRule } } });
  const submit = batch(pair + ',{additem:{title:"last"}}', `bestEffort:true,idempotencyKey:"${randomUUID()}"`);
  const [first, duplicate] = await Promise.all([f.call(submit), f.call(submit)]);
  expect(duplicate).toEqual(first);
  const { jobId } = first.data.transactionAsync;
  await vi.waitFor(() => expect(dispose).toHaveBeenCalledTimes(3));
  expect(asyncRule).toHaveBeenCalledTimes(4);
  expect(syncRule).toHaveBeenCalledTimes(2);
  expect(await progress(f, jobId)).toMatchObject({
    status: 'PARTIAL', processed: 3, committed: 2,
    results: [
      { operationIndex: 0, committed: true, errorCode: null },
      { operationIndex: 1, committed: false, errorCode: 'FORBIDDEN' },
      { operationIndex: 2, committed: true, errorCode: null },
    ],
  });
  expect(settings.onError.mock.calls).toEqual([[{ jobId, operation: 'transaction', operationIndex: 1, phase: 'execute', errorCode: 'FORBIDDEN' }]]);
  expect(JSON.stringify([...f.jobs.values()])).not.toMatch(/secret|first|second|last|someone else/);
});

it('cannot split an atomic-only grant into two individually forbidden operations', async () => {
  const f = fixture({ settings: bestEffort, permissions: { Mutation: { transaction: (p, args) => args.operations.length === 2 } } });
  const { jobId } = (await f.call(batch(pair))).data.transactionAsync;
  await vi.waitFor(() => expect(f.jobs.get(jobId).status).toBe('FAILED'));
  expect((await progress(f, jobId)).results.map(r => r.errorCode)).toEqual(['FORBIDDEN', 'FORBIDDEN']);
  expect(f.adapter.stored('Item', '1000')).toBeNull();
});

it('counts a missing delete as processed, retries only its own operation and keeps application errors private', async () => {
  const calls = [];
  const f = fixture({ settings: bestEffort, hooks: {
    onSaved({ title }) {
      calls.push(title);
      if (calls.length === 2) throw transientError();
      if (title === 'bad') throw Object.assign(new Error('sensitive'), { operationIndex: 0 });
    },
  } });
  const { jobId } = (await f.call(batch(pair + ',{deleteitem:{id:"999"}},{additem:{title:"bad"}}'))).data.transactionAsync;
  await vi.waitFor(() => expect(f.jobs.get(jobId).status).toBe('PARTIAL'));
  expect(calls).toEqual(['first', 'second', 'second', 'bad']);
  expect(await progress(f, jobId)).toMatchObject({
    committed: 2, processed: 4, results: [
      { operationIndex: 0, committed: true }, { operationIndex: 1, committed: true },
      { operationIndex: 2, committed: false, errorCode: null },
      { operationIndex: 3, committed: false, errorCode: 'MUTATION_FAILED' },
    ],
  });
  expect(JSON.stringify([...f.jobs.values()])).not.toContain('sensitive');
});

it('recovers an existing independent receipt if limits changed after the response was lost', async () => {
  const f = fixture({ settings: bestEffort });
  const args = `bestEffort:true, idempotencyKey:"${randomUUID()}"`;
  const first = await f.call(batch(pair, args));
  await vi.waitFor(() => expect(f.jobs.get(first.data.transactionAsync.jobId).status).toBe('SUCCEEDED'));
  configureMutationLimits({ maxTransactionOperations: 1 });
  try {
    expect(await f.call(batch(pair, args))).toEqual(first);
    expect((await f.call(batch(pair.replace('first', 'different'), args))).errors[0].extensions.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await f.call(batch(pair, `bestEffort:true, idempotencyKey:"${randomUUID()}"`))).errors[0].extensions.code)
      .toBe('TRANSACTION_OPERATIONS_EXCEEDED');
    expect(f.jobs.size).toBe(1);
  } finally { configureMutationLimits({}); }
});

it('requires a generated transaction when opting into independent batches', () => {
  const api = createRuntime(createOptimisticMemoryAdapter());
  expect(() => api.createSchema(null, null, null, {
    asyncMutations: { namespace: 'unit', context: restore, ownerKey, bestEffort: true },
  })).toThrow(/bestEffort requires a transaction/);
});
