import { describe, expect, it, vi } from 'vitest';
import {
  GraphQLID, GraphQLObjectType, GraphQLSchema, GraphQLString, execute, introspectionFromSchema,
  parse, printSchema, subscribe, validate,
} from 'graphql';
import { auth, createRuntime } from '@simtlix/simfinity-core';
import { buildClientDescriptor } from '@simtlix/simfinity-descriptor';
import * as mongo from '@simtlix/simfinity-js';
import * as postgres from '@simtlix/simfinity-postgres';

const document = parse('subscription Watch($type: String!) { entityChanged(entityType: $type) }');
const request = (schema, type = 'Book') => ({ schema, document, variableValues: { type } });
const change = (kind) => ({ done: false, value: { data: { entityChanged: kind } } });
const enabled = { entityChanges: true };
const build = (api) => api.createSchema(null, null, null, enabled);
const book = (name = 'Book', id = { type: GraphQLID }) => new GraphQLObjectType({
  name,
  fields: { id, title: { type: GraphQLString }, team: { type: GraphQLString } },
  extensions: { scope: { find: ({ args, context }) => {
    if (context.all) return;
    if (!context.team) throw new Error('private policy details');
    args.team = { value: context.team };
  } } },
});

const fixture = ({ name, id, configure = true, plugin = true, options, adapter } = {}) => {
  const rows = [];
  const listeners = new Set();
  const errors = [];
  const current = { context: { allowed: true, list: true, readId: true, team: 'alpha' } };
  const open = (schema, type, contextValue = current.context) => subscribe({ ...request(schema, type), contextValue });
  const transport = {
    publish(route, event) {
      for (const listener of listeners) if (listener.route === route) listener.receive(event);
    },
    subscribe(route, receive, fail) {
      const listener = { route, receive, fail };
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  const configuration = {
    transport, namespace: 'app', revision: 'r1',
    onError: (error, phase) => { errors.push({ error, phase }); }, ...options,
  };
  const api = createRuntime({
    createModel: () => ({}), enqueueAfterCommit: () => false,
    find: (_model, _type, args, _session, { requiredId } = {}) => rows.filter(row => (!args.team || row.team === args.team.value)
      && (!requiredId || row._id === requiredId) && (!args.id || row._id === args.id.value)).slice(0, args.pagination.size),
    ...adapter,
  });
  const type = book(name, id);
  api.connect(null, type, 'book', 'books');
  if (configure) api.configureEntityChanges(configuration);
  const authorize = (schema) => {
    current.schema = schema;
    if (plugin) auth.createAuthPlugin({
      Subscription: { entityChanged: (_parent, _args, ctx, info) => ctx.allowed && info.schema === current.schema },
      RootQueryType: { books: (_parent, _args, ctx) => ctx.list },
      [type.name]: { id: auth.requireAuth('readId'), title: auth.deny() },
    }).onSchemaChange({ schema });
    return schema;
  };
  const emit = (kind, key, revision = 'r1') =>
    transport.publish(JSON.stringify(['app', revision, type.name]), { kind, id: key });
  return { api, type, rows, current, configuration, authorize, open, build: () => authorize(build(api)), emit, listeners, errors };
};

describe('generated entity changes', () => {
  it('adds only one typed subscription, leaving descriptors and disabled schemas alone', () => {
    const f = fixture();
    const ordinary = f.api.createSchema();
    const schema = f.build();
    expect(ordinary.getSubscriptionType()).toBeUndefined();
    expect(printSchema(f.api.createSchema(null, null, null, { entityChanges: false }))).toBe(printSchema(ordinary));
    expect(validate(schema, document)).toEqual([]);
    const result = introspectionFromSchema(schema).__schema;
    expect(result.subscriptionType.name).toBe('Subscription');
    expect(result.types.find(t => t.name === 'EntityChangeKind').enumValues.map(v => v.name))
      .toEqual(['CREATED', 'UPDATED', 'DELETED']);
    expect(Object.keys(schema.getSubscriptionType().getFields())).toEqual(['entityChanged']);
    expect(printSchema(schema)).toContain('entityChanged(entityType: String!): EntityChangeKind!');
    expect(buildClientDescriptor(schema)).toEqual(buildClientDescriptor(ordinary));
    expect(f.listeners.size).toBe(0);
  });

  it('applies the same field and policies to an original dynamic schema variant', async () => {
    const f = fixture({ configure: false });
    const api = createRuntime({ enqueueAfterCommit: () => false, createModel: () => ({}), find: () => f.rows },
      { schemaVariants: {} });
    api.configureEntityChanges(f.configuration);
    api.connect(null, book(), 'book', 'books');
    const original = f.authorize(build(api));
    const family = api.sealSchemaFamily(original);
    const variant = f.authorize(family.createVariant({ revision: 'new-output',
      fields: [{ owner: 'Book', name: 'newField', type: GraphQLString, resolve: () => 'hidden' }] }).schema);
    expect((await f.open(original)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    const stream = await f.open(variant);
    expect(stream.errors).toBeUndefined();
    f.rows.push({ _id: 'v', team: 'alpha' });
    f.emit('CREATED', 'v');
    expect(await stream.next()).toEqual(change('CREATED'));
    await stream.return();
  });

  it.each([mongo, postgres])('exposes startup configuration through the facade', (facade) => {
    expect(facade.configureEntityChanges).toBeTypeOf('function');
  });

  it('rejects missing configuration, invalid options and name clashes before preparing models', () => {
    const prepare = vi.fn();
    const { api, configuration } = fixture({ name: 'EntityChangeKind', configure: false, adapter: { prepare } });
    expect(() => build(api)).toThrow(/entityChanges/);
    for (const invalid of [null, 1, {}, 'true']) {
      expect(() => api.createSchema(null, null, null, { entityChanges: invalid })).toThrow(/entityChanges/);
    }
    for (const invalid of [null, {}, { revision: '' }, { namespace: ' ' }, { transport: {} },
      { partition: () => 'manual' }, { refresh: () => ({}) }, { onError: 'log' }, { inbox: true }]) {
      expect(() => api.configureEntityChanges(invalid === null || !Object.keys(invalid).length
        ? invalid : { ...configuration, ...invalid })).toThrow();
    }
    api.configureEntityChanges(configuration);
    expect(() => api.configureEntityChanges(configuration)).toThrow();
    expect(() => build(api)).toThrow(/EntityChangeKind/);
    expect(prepare).not.toHaveBeenCalled();
    expect(api.createSchema().getType('EntityChangeKind')).toBeDefined();
  });

  it('accepts only an included generated list with an unmasked identity and a processed original schema', async () => {
    for (const f of [fixture({ plugin: false }), fixture({ id: { type: GraphQLID, resolve: () => 'fake', extensions: { queryable: true } } }),
      fixture({ id: { type: GraphQLID, extensions: { queryable: false } } })]) {
      expect((await f.open(f.build())).errors?.[0].extensions.code).toBe('FORBIDDEN');
      expect(f.listeners.size).toBe(0);
    }
    const f = fixture();
    const schema = f.build();
    for (const type of ['Missing', 'books', 'Book.*', 'constructor', '__proto__']) {
      expect((await f.open(schema, type)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    }
    expect((await f.open(f.authorize(new GraphQLSchema(schema.toConfig())))).errors?.[0].extensions.code).toBe('FORBIDDEN');
    f.api.registerCustomQuery('books', '', null, GraphQLString, () => 'hidden');
    const excluded = f.authorize(f.api.createSchema([], [], [], enabled));
    expect((await f.open(excluded)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
    const forged = await execute({ ...request(schema), rootValue: { entityChanged: 'CREATED' } });
    expect(forged.data).toBeNull();
  });

  it.each(['allowed', 'list', 'readId', 'team'])('checks %s before opening even on an empty list', async (key) => {
    const f = fixture();
    f.current.context[key] = false;
    const result = await f.open(f.build());
    expect(result.errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(result.errors[0].message).not.toContain('private');
    expect(f.listeners.size).toBe(0);
  });

  it('filters by current scope and route without signaling a missing or formerly visible row', async () => {
    const f = fixture();
    f.rows.push({ _id: 'a', team: 'alpha' }, { _id: 'b', team: 'beta' });
    const stream = await f.open(f.build());
    expect(stream.errors).toBeUndefined();
    const pending = stream.next();
    f.emit('UPDATED', 'a', 'r2');
    f.emit('UPDATED', 'b');
    f.emit('DELETED', 'never-visible');
    f.rows.push({ _id: 'c', team: 'alpha', title: 'classified' });
    f.emit('CREATED', 'c');
    expect(await pending).toEqual(change('CREATED'));
    f.rows[0].team = 'beta';
    f.emit('UPDATED', 'a');
    f.emit('DELETED', 'a');
    f.rows.pop();
    f.emit('DELETED', 'c');
    f.rows.push({ _id: 'd', team: 'alpha' });
    f.emit('CREATED', 'd');
    expect(await stream.next()).toEqual(change('CREATED'));
    const cancelled = stream.next();
    await stream.return();
    expect(await cancelled).toMatchObject({ done: true });
    expect(f.listeners.size).toBe(0);
    expect(f.errors).toEqual([]);
  });

  it('respects a host schema guard in the native subscription rule and isolates deployment revisions', async () => {
    const f = fixture({ plugin: false });
    const active = auth.createAuthPlugin({
      Subscription: { entityChanged: (_parent, _args, _ctx, info) => info.schema === f.current.schema },
    }, { defaultPolicy: 'ALLOW' });
    const original = f.build();
    active.onSchemaChange({ schema: original });
    const old = await f.open(original);
    const newType = book('NewType');
    f.api.connect(null, newType, 'item', 'items');
    const current = f.build();
    active.onSchemaChange({ schema: current });
    f.emit('UPDATED', 'a');
    expect(await old.next()).toMatchObject({ done: true });
    expect((await f.open(original)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
    const stream = await f.open(current, 'NewType');
    expect(stream.errors).toBeUndefined();
    f.rows.push({ _id: 'b', team: 'alpha' });
    f.emit('UPDATED', 'b');
    f.configuration.transport.publish('["app","old","NewType"]', { kind: 'UPDATED', id: 'b' });
    f.configuration.transport.publish('["app","r1","NewType"]', { kind: 'CREATED', id: 'b' });
    expect(await stream.next()).toEqual(change('CREATED'));
    await stream.return();
  });

  it.each(['allowed', 'list', 'readId', 'team'])('revalidates %s at consumption even for buffered events', async (key) => {
    const f = fixture();
    const schema = f.build();
    const stream = await f.open(schema);
    f.rows.push({ _id: 'a', team: 'alpha' });
    f.emit('CREATED', 'a');
    f.current.context[key] = false;
    expect(await stream.next()).toMatchObject({ done: true });
    expect(f.listeners.size).toBe(0);
  });
});

describe('entity change delivery boundaries', () => {
  it('uses the original context and native find scope for each reader on one shared route', async () => {
    const f = fixture();
    const alpha = Object.freeze({ ...f.current.context });
    const beta = Object.freeze({ ...alpha, team: 'beta' });
    const scope = vi.fn(f.type.extensions.scope.find);
    f.type.extensions.scope.find = scope;
    const schema = f.build();
    const a = await f.open(schema, 'Book', alpha);
    const b = await f.open(schema, 'Book', beta);
    expect([...f.listeners].map(listener => listener.route)).toEqual(['["app","r1","Book"]', '["app","r1","Book"]']);
    expect(scope.mock.calls[0][0].context).toBe(alpha);
    expect(scope.mock.calls[1][0].context).toBe(beta);
    f.rows.push({ _id: 'a', team: 'alpha' }, { _id: 'b', team: 'beta' });
    f.emit('UPDATED', 'a');
    f.emit('CREATED', 'b');
    expect(await Promise.all([a.next(), b.next()])).toEqual([change('UPDATED'), change('CREATED')]);
    expect(scope.mock.calls.filter(([params]) => params.context === beta).length).toBeGreaterThanOrEqual(3);
    await Promise.all([a.return(), b.return()]);
  });

  it('delivers a delete only for a reader with unrestricted list visibility', async () => {
    const f = fixture();
    const schema = f.build();
    const reader = await f.open(schema);
    const all = await f.open(schema, 'Book', { ...f.current.context, all: true });
    f.emit('DELETED', 'gone');
    f.rows.push({ _id: 'other', team: 'alpha' });
    f.emit('CREATED', 'other');
    expect(await Promise.all([reader.next(), all.next()])).toEqual([change('CREATED'), change('DELETED')]);
    await Promise.all([reader.return(), all.return()]);
  });

  it('treats a literal true ID grant like allow() for an unrestricted reader', async () => {
    const f = fixture({ plugin: false });
    f.current.context.all = true;
    const schema = f.build();
    auth.createAuthPlugin({
      Subscription: { entityChanged: true }, RootQueryType: { books: true }, Book: { id: true },
    }).onSchemaChange({ schema });
    const stream = await f.open(schema);
    f.emit('DELETED', 'gone');
    f.rows.push({ _id: 'other', team: 'alpha' });
    f.emit('CREATED', 'other');
    expect(await stream.next()).toEqual(change('DELETED'));
    await stream.return();
  });

  it('allows the host to revoke a subscription and reopen with a different context', async () => {
    const f = fixture();
    const schema = f.build();
    const old = await f.open(schema);
    f.rows.push({ _id: 'a', team: 'alpha' }, { _id: 'b', team: 'beta' });
    f.emit('UPDATED', 'a');
    await old.return();
    expect(await old.next()).toMatchObject({ done: true });
    expect(f.listeners.size).toBe(0);
    const fresh = await f.open(schema, 'Book', { ...f.current.context, team: 'beta' });
    f.emit('UPDATED', 'a');
    f.emit('CREATED', 'b');
    expect(await fresh.next()).toEqual(change('CREATED'));
    await fresh.return();
  });

  it.each(['*', 'id'])('suppresses deletion when any plugin may depend on the row for %s', async field => {
    const f = fixture();
    f.current.context.all = true;
    const schema = f.build();
    // This rule authorizes the sort path, but the deleted row might have been private.
    auth.createAuthPlugin({ Book: { [field]: parent => !parent?.private } },
      { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
    const stream = await f.open(schema);
    expect(stream.errors).toBeUndefined();
    f.emit('DELETED', 'private');
    f.rows.push({ _id: 'four', team: 'alpha' });
    f.emit('CREATED', 'four');
    expect(await stream.next()).toEqual(change('CREATED'));
    await stream.return();
  });

  it.each([{ title: { value: 'private' } }, { team: { operator: 'NE', value: 'alpha' } },
    { team: { value: 'alpha', operator: 'EQ', terms: [] } }])('suppresses deletions under additional or unsupported predicates %j', async extra => {
    const f = fixture();
    f.type.extensions.scope.find = ({ args }) => Object.assign(args, { team: { value: 'alpha' } }, extra);
    const stream = await f.open(f.build());
    expect(stream.errors).toBeUndefined();
    const pending = stream.next();
    f.emit('DELETED', 'gone');
    await new Promise(resolve => { setImmediate(resolve); });
    await stream.return();
    expect(await pending).toMatchObject({ done: true });
  });

  it('ignores malformed transport messages without closing a listener or leaking their contents', async () => {
    const f = fixture();
    const stream = await f.open(f.build());
    const [listener] = f.listeners;
    const pending = stream.next();
    listener.receive({ kind: 'DELETED', id: 'private', payload: 'sensitive' });
    listener.receive({ kind: 'DELETED' });
    listener.receive({ kind: 'UNKNOWN', id: 'private' });
    listener.receive(null);
    f.rows.push({ _id: 'visible', team: 'alpha' });
    f.emit('UPDATED', 'visible');
    expect(await pending).toEqual(change('UPDATED'));
    expect(f.errors.map(({ phase }) => phase)).toEqual(Array(4).fill('delivery'));
    await stream.return();
  });

  it('never renews membership by scanning a list, even after visibility loss or a missed signal', async () => {
    vi.useFakeTimers();
    try {
      const find = vi.fn(() => []);
      const f = fixture({ adapter: { find } });
      const stream = await f.open(f.build());
      const received = vi.fn();
      const pending = stream.next().then(received);
      await vi.advanceTimersByTimeAsync(30000);
      expect(find).not.toHaveBeenCalled();
      f.emit('UPDATED', 'a');
      await vi.advanceTimersByTimeAsync(30000);
      expect(find).toHaveBeenCalledTimes(1);
      expect(received).not.toHaveBeenCalled();
      await stream.return();
      await pending;
    } finally { vi.useRealTimers(); }
  });

  it('rejects an unawaited context and consumes a native rejection', async () => {
    const f = fixture();
    const schema = f.build();
    f.current.context = Promise.reject(new Error('private identity failure'));
    expect((await f.open(schema)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
    await new Promise(resolve => { setImmediate(resolve); });
  });

  it.each([true, false])('terminates a revoked idle stream on an independent check (hidden traffic: %s)', async (traffic) => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const stream = await f.open(f.build());
      const received = vi.fn();
      const pending = stream.next().then(received);
      await vi.advanceTimersByTimeAsync(5000);
      f.current.context.list = false;
      if (traffic) f.emit('CREATED', 'hidden');
      await vi.advanceTimersByTimeAsync(20000);
      expect(received).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ done: true }));
      await pending;
      expect(f.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('rechecks permission on schedule even if the candidate lookup is stalled', async () => {
    vi.useFakeTimers();
    const lookup = Promise.withResolvers();
    try {
      const find = vi.fn(() => lookup.promise);
      const f = fixture({ adapter: { find } });
      const stream = await f.open(f.build());
      const received = vi.fn();
      const pending = stream.next().then(received);
      f.emit('UPDATED', 'a');
      await vi.advanceTimersByTimeAsync(5000);
      expect(find).toHaveBeenCalledTimes(1);
      f.current.context.allowed = false;
      await vi.advanceTimersByTimeAsync(25000);
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ done: true }));
      expect(f.listeners.size).toBe(0);
      await pending;
    } finally {
      lookup.resolve([]);
      vi.useRealTimers();
    }
  });

  it.each(['cancel', 'stale', 'revoked'])('handles a pending visibility check during %s', async (mode) => {
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    let blocked = false;
    const f = fixture({ adapter: { find() {
      if (!blocked) return [];
      entered.resolve();
      return result.promise;
    } } });
    const stream = await f.open(f.build());
    blocked = true;
    f.emit('CREATED', 'a');
    const pending = stream.next();
    await entered.promise;
    if (mode === 'cancel') {
      await stream.return();
      const state = await Promise.race([pending, new Promise(resolve => { setImmediate(() => resolve('blocked')); })]);
      result.resolve([{ _id: 'a' }]);
      expect(state).toMatchObject({ done: true });
    } else {
      if (mode === 'revoked') f.current.context.allowed = false;
      else f.current.schema = f.build();
      result.resolve([{ _id: 'a' }]);
      // A stale candidate is suppressed silently. Revocation cannot close the stream on broker timing.
      const state = await Promise.race([pending, new Promise(resolve => { setImmediate(() => resolve('waiting')); })]);
      expect(state).toBe('waiting');
      await stream.return();
    }
    expect(await pending).toMatchObject({ done: true });
    expect(f.listeners.size).toBe(0);
  });

  it('bounds a stalled reader and never closes it for a flood of unverified messages', async () => {
    const f = fixture();
    f.rows.push({ _id: 'ok', team: 'alpha' });
    const stream = await f.open(f.build());
    f.emit('UPDATED', 'ok');
    for (let i = 0; i < 100; i++) f.emit('DELETED', String(i));
    expect(f.errors.some(({ error }) => error.extensions?.code === 'ENTITY_CHANGE_LIMIT')).toBe(true);
    expect(await stream.next()).toEqual(change('UPDATED'));
    expect(f.listeners.size).toBe(1);
    await stream.return();
  });

  it('keeps the complete native scope, including non-enumerable boolean groups', async () => {
    const find = vi.fn((_model, _type, args, _session, { requiredId } = {}) => {
      if (args.AND && requiredId === 'private') return [];
      return [{ _id: requiredId }];
    });
    const f = fixture({ adapter: { find } });
    f.type.extensions.scope.find = ({ args }) => {
      args.team = { value: 'alpha' };
      Object.defineProperty(args, 'AND', { value: [{ conditions: [{ field: 'title', value: 'public' }] }] });
    };
    const stream = await f.open(f.build());
    expect(stream.errors).toBeUndefined();
    f.emit('UPDATED', 'private');
    f.emit('DELETED', 'private');
    f.emit('CREATED', 'visible');
    expect(await stream.next()).toEqual(change('CREATED'));
    expect(find).toHaveBeenCalledTimes(2);
    await stream.return();
  });

  it('rejects a scope that rewrites the list window instead of overriding its constraints', async () => {
    const f = fixture();
    f.type.extensions.scope.find = ({ args }) => { args.pagination.page = 2; };
    expect((await f.open(f.build())).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
  });

  it('pins each native read to one candidate independently of list size and never trusts another result ID', async () => {
    const find = vi.fn((_model, _type, _args, _session, { requiredId } = {}) => [{ _id: requiredId === 'hidden' ? 'other' : requiredId }]);
    const f = fixture({ adapter: { find } });
    const stream = await f.open(f.build());
    expect(stream.errors).toBeUndefined();
    expect(find).not.toHaveBeenCalled();
    f.emit('UPDATED', 'hidden');
    f.emit('CREATED', 'ok');
    expect(await stream.next()).toEqual(change('CREATED'));
    expect(find.mock.calls.map(call => [call[2].pagination, call[4].requiredId])).toEqual([
      [{ page: 1, size: 1 }, 'hidden'], [{ page: 1, size: 1 }, 'ok'],
    ]);
    await stream.return();
  });

  it('accepts thousands of visible rows without holding the IDs', async () => {
    const f = fixture();
    f.rows.push(...Array.from({ length: 5000 }, (_, index) => ({ _id: String(index), team: 'alpha' })));
    const stream = await f.open(f.build());
    expect(stream.errors).toBeUndefined();
    f.emit('UPDATED', '4999');
    expect(await stream.next()).toEqual(change('UPDATED'));
    await stream.return();
  });

  it('rejects mixed plugin denials and invalid sessions before subscribe', async () => {
    const f = fixture();
    const schema = f.build();
    expect((await subscribe({ ...request(schema), contextValue: {} })).errors?.[0].extensions.code).toBe('FORBIDDEN');
    auth.createAuthPlugin({ Subscription: { entityChanged: auth.deny() } }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
    expect((await f.open(schema)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
  });

  it('waits for outstanding asynchronous cleanup when returning a disconnected iterator', async () => {
    const release = Promise.withResolvers();
    const stop = vi.fn(() => release.promise);
    let disconnect;
    const transport = { publish() {}, subscribe(_route, _receive, fail) { disconnect = fail; return stop; } };
    const f = fixture({ options: { transport } });
    const stream = await f.open(f.build());
    disconnect(new Error('closed'));
    const returned = stream.return();
    const state = await Promise.race([returned, new Promise(resolve => { setImmediate(() => resolve('cleaning')); })]);
    release.resolve();
    expect(state).toBe('cleaning');
    expect(await returned).toMatchObject({ done: true });
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('handles loss during setup, listener faults and asynchronous cleanup failure exactly once', async () => {
    const stop = vi.fn(async () => { throw new Error('cleanup'); });
    let disconnect;
    const transport = {
      publish() {},
      async subscribe(_route, receive, fail) {
        if (!disconnect) fail(new Error('early'));
        disconnect = fail;
        return stop;
      },
    };
    const f = fixture({ options: { transport } });
    const schema = f.build();
    expect((await f.open(schema)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    const stream = await f.open(schema);
    const waiting = stream.next();
    disconnect(new Error('lost'));
    expect(await waiting).toMatchObject({ done: true });
    await stream.return();
    expect(stop).toHaveBeenCalledTimes(2);
    expect(f.errors.filter(({ phase }) => phase === 'cleanup')).toHaveLength(2);
  });
});

it.each([true, false])('keeps copied schemas from changing authorization on the original (copy first: %s)', async (copyFirst) => {
  const f = fixture({ plugin: false });
  const original = f.build();
  const copy = new GraphQLSchema(original.toConfig());
  const plugin = auth.createAuthPlugin({ Subscription: { entityChanged: (_parent, _args, ctx) => ctx.allowed } },
    { defaultPolicy: 'ALLOW' });
  for (const schema of copyFirst ? [copy, original] : [original, copy]) plugin.onSchemaChange({ schema });
  const stream = await f.open(original);
  expect(stream.errors).toBeUndefined();
  f.rows.push({ _id: 'a', team: 'alpha' });
  f.emit('CREATED', 'a');
  expect(await stream.next()).toEqual(change('CREATED'));
  await stream.return();
  f.current.schema = copy;
  expect((await f.open(copy)).errors?.[0].extensions.code).toBe('FORBIDDEN');
});
