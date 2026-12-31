import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { GraphQLEnumType, GraphQLID, GraphQLObjectType, GraphQLScalarType, GraphQLString, graphql } from 'graphql';
import { expect, it, vi } from 'vitest';
import { auth, createRuntime, ForbiddenError } from '@simtlix/simfinity-core';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const key = randomBytes(32);
const distributed = { key, revision: 'original' };
const shared = () => {
  const jobs = new Map();
  const adapter = createOptimisticMemoryAdapter();
  const store = {
    async create(job, session) {
      if (job.bestEffort) expect(session).toBeTruthy();
      if (jobs.has(job.jobId)) return false;
      jobs.set(job.jobId, structuredClone(job));
      return true;
    },
    async get({ jobId, namespace, ownerKey }) {
      const job = jobs.get(jobId);
      return job?.namespace === namespace && job.ownerKey === ownerKey ? structuredClone(job) : null;
    },
    async getMany(keys) { return (await Promise.all(keys.map(k => store.get(k)))).filter(Boolean).reverse(); },
    claim: vi.fn(async (scope, leaseMs, token) => {
      const row = [...jobs.values()].find(job => job.workScope === scope && job.readyAt <= Date.now());
      if (!row) return null;
      Object.assign(row, { status: token, readyAt: Date.now() + leaseMs });
      return structuredClone(row);
    }),
    async replace(job, expected) {
      const prior = jobs.get(job.jobId);
      if (prior?.runId !== job.runId || prior.status !== expected) return false;
      jobs.set(job.jobId, structuredClone(job));
      return true;
    },
  };
  adapter.mutationJobs = () => store;
  return { jobs, store, adapter };
};

const config = { pollMs: 15, leaseMs: 1000 };
const options = { bestEffort: true, distributed };
const node = ({ adapter }, { settings = options, field, permissions = {}, hooks, plugin = true, variant } = {}) => {
  const api = createRuntime(adapter, variant === undefined ? {} : { schemaVariants: {} });
  const Item = new GraphQLObjectType({
    name: 'Item', fields: { id: { type: GraphQLID }, title: { type: GraphQLString }, ...field },
  });
  api.connect(null, Item, 'item', 'items', hooks);
  const errors = [];
  const base = api.createSchema(null, null, null, {
    transaction: { types: [Item] },
    asyncMutations: {
      namespace: 'batch', ownerKey: context => context.owner, context: owner => ({ owner }),
      onError: summary => errors.push(summary), ...settings,
    },
  });
  const schema = variant ? api.sealSchemaFamily(base).createVariant({ revision: variant, fields: [] }).schema : base;
  if (plugin) auth.createAuthPlugin(permissions, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  const call = (source, owner = 'opaque') => graphql({ schema, source, contextValue: { owner, token: 'session-token' } });
  const submit = (uuid = randomUUID(), mode = true) => call(`mutation {
    transactionAsync(operations:[{additem:{title:"private A"}},{additem:{title:"private B"}}],
      bestEffort:${mode},idempotencyKey:"${uuid}") { jobId }
  }`);
  const read = async (id, owner) => (await call(`{mutationJob(jobId:"${id}"){
    processed committed status finishedAt results { operationIndex committed errorCode }
  }}`, owner)).data?.mutationJob;
  return { api, schema, submit, read, errors, start: (args = config) => api.startMutationWorker(schema, args) };
};

it('requires an explicit host contract, native grants, the original runtime and a bounded polling interval', async () => {
  const db = shared();
  for (const settings of [
    { distributed }, { ...options, distributed: {} }, { ...options, distributed: { ...distributed, key: 'password' } },
    { ...options, distributed: { ...distributed, key: randomBytes(31) } },
    { ...options, distributed: { ...distributed, revision: '' } },
    { ...options, distributed: { ...distributed, typo: true } },
  ]) expect(() => node(db, { settings })).toThrow(/distributed/i);
  expect(() => node(db, { plugin: false }).start()).toThrow();
  const server = node(db);
  expect(() => node(db).api.startMutationWorker(server.schema)).toThrow();
  expect(() => node(db, { settings: { bestEffort: true } }).start()).toThrow();
  for (const args of [{ pollMs: 0 }, { leaseMs: -1 }, { interval: 1 }, { pollMs: Infinity }]) expect(() => server.start(args)).toThrow();
  const stop = server.start();
  try { expect(() => server.start()).toThrow(); } finally { await stop(); }
  delete db.store.claim;
  expect(() => node(db)).toThrow(/claim/i);
});

it('seals the request, checks the entire original submission on the new node and hides row handles', async () => {
  const db = shared();
  const host = node(db);
  const uuid = randomUUID();
  const { jobId } = (await host.submit(uuid)).data.transactionAsync;
  const pending = await host.read(jobId);
  expect(pending).toMatchObject({ processed: 0, committed: 0, status: 'PENDING', results: [] });
  expect(await host.read(jobId, 'another')).toBeNull();
  expect(db.jobs.size).toBe(3);
  for (const secret of ['session-token', 'private A', 'private B', key.toString('base64'), uuid]) {
    expect(JSON.stringify([...db.jobs.values()])).not.toContain(secret);
  }
  for (const id of db.jobs.keys()) if (id !== jobId) expect(await host.read(id)).toBeNull();
  const observed = [];
  const other = node(db, { permissions: { Mutation: {
    transactionAsync: (p, a) => { observed.push([a.operations.length, a.idempotencyKey, a.bestEffort]); return true; },
    transaction: (p, a) => a.operations.length === 1,
  } } });
  const stop = other.start();
  try {
    await expect.poll(async () => (await host.read(jobId)).status).toBe('SUCCEEDED');
    expect(observed).toEqual([[2, uuid, true], [2, uuid, true]]);
    expect((await host.read(jobId)).results.map(r => r.operationIndex)).toEqual([0, 1]);
    expect((await host.submit(uuid)).data.transactionAsync.jobId).toBe(jobId);
    expect((await host.submit(uuid, false)).errors[0].extensions.code).toBe('IDEMPOTENCY_CONFLICT');
  } finally { await stop(); }
});

it('isolates revisions, schema shapes and keys and never makes an incompatible worker interpret the input', async () => {
  const db = shared();
  const server = node(db);
  const { jobId } = (await server.submit()).data.transactionAsync;
  const stops = [];
  try {
    for (const params of [
      { settings: { ...options, distributed: { ...distributed, key: randomBytes(32) } } },
      { settings: { ...options, distributed: { ...distributed, revision: 'next' } } },
      { field: { added: { type: GraphQLString } } },
    ]) {
      const foreign = node(db, params);
      expect(await foreign.read(jobId)).toBeNull();
      stops.push(foreign.start());
    }
    await expect.poll(() => db.store.claim.mock.calls.length).toBeGreaterThan(3);
    expect((await server.read(jobId)).status).toBe('PENDING');
  } finally { await Promise.all(stops.map(stop => stop())); }
  const calls = db.store.claim.mock.calls.length;
  await delay(45);
  expect(db.store.claim).toHaveBeenCalledTimes(calls);
});

it.each([null, 'public'])('keeps identical SDL on revision %s from executing a restricted variant’s batch', async variant => {
  const db = shared();
  const restricted = { variant: 'restricted', permissions: { Mutation: { additem: false } } };
  const host = node(db, restricted);
  const uuid = randomUUID();
  const { jobId } = (await host.submit(uuid)).data.transactionAsync;
  const allowed = node(db, { variant });
  const other = (await allowed.submit()).data.transactionAsync;
  const stop = allowed.start();
  try {
    await expect.poll(async () => (await allowed.read(other.jobId)).status).toBe('SUCCEEDED');
    expect(await host.read(jobId)).toMatchObject({ status: 'PENDING', processed: 0 });
    expect(await allowed.read(jobId)).toBeNull();
    expect((await allowed.submit(uuid)).errors?.[0].extensions.code).toBe('IDEMPOTENCY_CONFLICT');
  } finally { await stop(); }

  const matching = node(db, restricted);
  expect((await matching.submit(uuid)).data.transactionAsync.jobId).toBe(jobId);
  const finish = matching.start();
  try {
    await expect.poll(async () => (await host.read(jobId)).status).toBe('FAILED');
    expect(await host.read(jobId)).toMatchObject({
      committed: 0, results: [{ errorCode: 'FORBIDDEN' }, { errorCode: 'FORBIDDEN' }],
    });
  } finally { await finish(); }
});

it('drains a claimed row before stopping, then rechecks the owner on restart without replaying a confirmed row', async () => {
  const db = shared();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const context = vi.fn(async owner => { await held; return { owner }; });
  const server = node(db, { settings: { ...options, context } });
  const { jobId } = (await server.submit()).data.transactionAsync;
  const stop = server.start();
  await expect.poll(() => context.mock.calls.length).toBe(1);
  const stopped = stop();
  release();
  await stopped;
  expect(await server.read(jobId)).toMatchObject({ status: 'RUNNING', processed: 1, committed: 1 });
  context.mockResolvedValue({ owner: 'revoked' });
  const finish = server.start();
  try {
    await expect.poll(async () => (await server.read(jobId)).status).toBe('PARTIAL');
    expect(await server.read(jobId)).toMatchObject({ processed: 2, committed: 1, results: [
      { operationIndex: 0, committed: true }, { operationIndex: 1, committed: false, errorCode: 'FORBIDDEN' },
    ] });
    expect(server.errors).toEqual([{ jobId, operation: 'transaction', phase: 'execute', operationIndex: 1, errorCode: 'FORBIDDEN' }]);
  } finally { await finish(); }
});

it('rejects an oversized sealed request before admission without a persistence alert', async () => {
  const db = shared();
  const server = node(db);
  const result = await graphql({
    schema: server.schema, contextValue: { owner: 'opaque' }, variableValues: { title: 'x'.repeat(4 * 1024 * 1024) },
    source: 'mutation ($title: String!) { transactionAsync(bestEffort:true,operations:[{additem:{title:$title}}]) {jobId} }',
  });
  expect(result.errors[0].extensions).toMatchObject({ code: 'INVALID_INPUT', status: 400 });
  expect(db.jobs.size).toBe(0);
  expect(server.errors).toEqual([]);
});

it('reserves local capacity before a slow claim, but emits no activity for an empty poll', async () => {
  const db = shared();
  const active = [];
  const server = node(db, { settings: { ...options, maxActive: 1, onActiveChange: count => active.push(count) } });
  const uuid = randomUUID();
  const { jobId } = (await server.submit(uuid)).data.transactionAsync;
  active.length = 0;
  let release;
  const claim = db.store.claim.getMockImplementation();
  db.store.claim.mockImplementationOnce((...args) => new Promise(resolve => {
    release = () => resolve(claim(...args));
  }));
  const stop = server.start();
  try {
    await expect.poll(() => typeof release).toBe('function');
    expect((await server.submit(uuid)).data.transactionAsync.jobId).toBe(jobId);
    expect((await server.submit(randomUUID(), false)).errors?.[0].extensions.code).toBe('MUTATION_CAPACITY_EXCEEDED');
  } finally {
    release();
    await stop();
  }
  const finish = server.start();
  try {
    await expect.poll(async () => (await server.read(jobId)).status).toBe('SUCCEEDED');
    await expect.poll(() => db.store.claim.mock.calls.length).toBeGreaterThan(3);
    expect(active).toEqual([1, 0, 1, 0]);
  } finally { await finish(); }
});

it('does not execute a damaged payload and keeps claim failures private and retryable', async () => {
  const db = shared();
  const context = vi.fn(owner => ({ owner }));
  const server = node(db, { settings: { ...options, context } });
  const { jobId } = (await server.submit()).data.transactionAsync;
  const parent = db.jobs.get(jobId);
  parent.payload = 'invalid';
  db.store.claim.mockRejectedValueOnce(new Error('backend-secret'));
  const stop = server.start();
  try {
    await expect.poll(() => server.errors.length).toBeGreaterThanOrEqual(2);
    expect(await server.read(jobId)).toMatchObject({ processed: 0, committed: 0, results: [] });
    expect(context).not.toHaveBeenCalled();
    expect(server.errors.every(error => error.phase === 'persistence')).toBe(true);
    expect(JSON.stringify(server.errors)).not.toMatch(/secret|private|opaque/);
  } finally { await stop(); }
});

it('recovers an admission whose commit reply was lost, including the original scalar and local enum identity', async () => {
  const db = shared();
  const type = token => ({
    kind: { type: new GraphQLEnumType({ name: 'Category', values: { A: { value: token } } }) },
    stamp: { type: new GraphQLScalarType({
      name: 'Stamp', parseValue: () => ({ date: new Date('2001-01-01'), value: 12345678901234567890n }),
    }) },
  });
  const submitter = node(db, { field: type({ source: 'local' }) });
  const transact = db.adapter.withTransaction;
  const lost = vi.spyOn(db.adapter, 'withTransaction').mockImplementationOnce(async (...args) => {
    await transact(...args);
    throw new Error('admission response lost');
  });
  const request = () => graphql({
    schema: submitter.schema, contextValue: { owner: 'opaque' },
    source: 'mutation ($stamp:Stamp!) {transactionAsync(bestEffort:true,operations:[{additem:{kind:A,stamp:$stamp}}]) {jobId}}',
    variableValues: { stamp: 'parsed on the submitting node' },
  });
  const result = await request();
  expect(lost).toHaveBeenCalledOnce();
  lost.mockRestore();
  expect(result.errors).toBeUndefined();
  const workerToken = { source: 'worker' };
  const seen = [];
  const worker = node(db, {
    field: type(workerToken),
    permissions: { Mutation: { additem: (parent, { input }) => { seen.push(input); return true; } } },
  });
  const stop = worker.start();
  try {
    await expect.poll(async () => (await submitter.read(result.data.transactionAsync.jobId)).status).toBe('SUCCEEDED');
    expect(seen).toHaveLength(1);
    expect(seen[0].kind).toBe(workerToken);
    expect(seen[0].stamp).toEqual({ date: new Date('2001-01-01'), value: 12345678901234567890n });
    expect(submitter.errors).toEqual([]);
  } finally { await stop(); }
});

it('defers an unavailable authority lookup durably and checks live grants after restart', async () => {
  const db = shared();
  const owner = node(db);
  const { jobId } = (await owner.submit()).data.transactionAsync;
  const context = vi.fn(() => { throw new Error('private outage'); });
  const offline = node(db, { settings: { ...options, context } });
  const stop = offline.start();
  try {
    await expect.poll(() => context.mock.calls.length).toBeGreaterThanOrEqual(2);
  } finally { await stop(); }
  expect(await owner.read(jobId)).toMatchObject({ processed: 0, status: 'RUNNING', results: [] });
  expect(offline.errors).toEqual([]);
  const revoked = node(db, { permissions: { Mutation: { additem: () => false } } });
  const finish = revoked.start();
  try {
    await expect.poll(async () => (await owner.read(jobId)).status, { timeout: 3000 }).toBe('FAILED');
    expect((await owner.read(jobId)).results.map(r => r.errorCode)).toEqual(['FORBIDDEN', 'FORBIDDEN']);
  } finally { await finish(); }
});

it('settles explicit context denials immediately without deferring them', async () => {
  const db = shared();
  const context = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new ForbiddenError());
  const worker = node(db, { settings: { ...options, context } });
  const { jobId } = (await worker.submit()).data.transactionAsync;
  const stop = worker.start();
  try {
    await expect.poll(async () => (await worker.read(jobId)).status).toBe('FAILED');
    expect(context).toHaveBeenCalledTimes(2);
    expect(worker.errors.map(e => e.errorCode)).toEqual(['FORBIDDEN', 'FORBIDDEN']);
  } finally { await stop(); }
});

it('bounds deferred attempts per row and applies backoff using the store clock', async () => {
  const db = shared();
  const owner = node(db);
  const { jobId } = (await owner.submit()).data.transactionAsync;
  // Move the store clock to the next due time on each claim. The host clock stays put.
  let now = 1000000;
  const waits = [];
  db.store.claim.mockImplementation(async (scope, leaseMs, token) => {
    const row = [...db.jobs.values()].find(job => job.workScope === scope);
    if (!row) return null;
    if (row.readyAt) waits.push(row.readyAt - now);
    now = Math.max(now, row.readyAt);
    Object.assign(row, { status: token, readyAt: now + leaseMs });
    return structuredClone(row);
  });
  const context = vi.fn(() => { throw new Error('private lookup'); });
  const worker = node(db, { settings: { ...options, context } });
  const stop = worker.start();
  try {
    await expect.poll(async () => (await owner.read(jobId)).status, { timeout: 4000 }).toBe('FAILED');
    expect(context).toHaveBeenCalledTimes(22);
    expect(waits).toHaveLength(20);
    expect(waits.every(ms => ms >= 250)).toBe(true);
    expect(waits[4]).toBeGreaterThan(waits[0]);
    expect(worker.errors.map(e => e.errorCode)).toEqual(['MUTATION_FAILED', 'MUTATION_FAILED']);
    expect(JSON.stringify([...db.jobs.values()])).not.toContain('private lookup');
  } finally { await stop(); }
});

it.each(['denial', 'outage'])('a stale worker cannot replace a newer claim with its own %s', async reason => {
  const db = shared();
  const owner = node(db);
  const { jobId } = (await owner.submit()).data.transactionAsync;
  let release;
  const first = node(db, { settings: { ...options, context: () => new Promise((resolve, reject) => {
    release = () => reason === 'denial' ? resolve(null) : reject(new Error('offline'));
  }) } });
  const stop = first.start();
  try {
    await expect.poll(() => typeof release).toBe('function');
    const row = db.jobs.get(db.jobs.get(jobId).children[0]);
    // A second server reclaimed this row and is still executing it.
    const token = 'RUNNING:' + randomUUID();
    row.status = token;
    const drain = stop();
    release();
    await drain;
    expect(db.jobs.get(row.jobId).status).toBe(token);
    expect(first.errors).toEqual([]);
    expect((await owner.read(jobId)).processed).toBe(0);
  } finally { release?.(); await stop(); }
});

it('does not claim a row while a local job occupies the last active slot', async () => {
  const db = shared();
  const owner = node(db);
  const { jobId } = (await owner.submit()).data.transactionAsync;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const context = vi.fn(async owner => { await gate; return { owner }; });
  const worker = node(db, { settings: { ...options, context, maxActive: 1 } });
  expect((await worker.submit(randomUUID(), false)).errors).toBeUndefined();
  await expect.poll(() => context.mock.calls.length).toBe(1);
  const stop = worker.start();
  try {
    await delay(50);
    expect(db.store.claim).not.toHaveBeenCalled();
    release();
    await expect.poll(async () => (await owner.read(jobId)).status).toBe('SUCCEEDED');
  } finally { release(); await stop(); }
});

it('keeps processing another owner while an earlier batch waits for authority', async () => {
  const db = shared();
  const worker = node(db, { settings: { ...options, context(owner) {
    if (owner === 'offline') throw new Error('lookup unavailable');
    return { owner };
  } } });
  const unavailable = await graphql({
    schema: worker.schema, contextValue: { owner: 'offline' },
    source: 'mutation { transactionAsync(bestEffort:true, operations:[' +
      Array(12).fill('{additem:{title:"waiting"}}').join(',') + ']) { jobId } }',
  });
  const waiting = unavailable.data.transactionAsync.jobId;
  const { jobId } = (await worker.submit()).data.transactionAsync;
  // The idle polling interval should never delay other eligible rows.
  const stop = worker.start({ pollMs: 10000 });
  try {
    await expect.poll(async () => (await worker.read(jobId)).status, { timeout: 2000 }).toBe('SUCCEEDED');
    expect(await worker.read(waiting, 'offline')).toMatchObject({ status: 'RUNNING', processed: 0, committed: 0 });
  } finally { await stop(); }
});
