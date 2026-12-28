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
const request = (schema, type = 'Book') => ({
  schema, document, variableValues: { type }, contextValue: { session: 'opaque', allowed: false },
});
const open = (schema, type) => subscribe(request(schema, type));
const change = (kind) => ({ done: false, value: { data: { entityChanged: kind } } });
const enabled = { entityChanges: true };
const build = (api) => api.createSchema(null, null, null, enabled);
const book = (name = 'Book', id = { type: GraphQLID }) => new GraphQLObjectType({
  name,
  fields: { id, title: { type: GraphQLString }, team: { type: GraphQLString } },
  extensions: { scope: { find: ({ args, context }) => {
    if (!context.team) throw new Error('private policy details');
    args.team = { value: context.team };
  } } },
});

const fixture = ({ name, id, configure = true, plugin = true, options, adapter } = {}) => {
  const rows = [];
  const listeners = new Set();
  const errors = [];
  const current = { subject: 'Ada', scopeKey: 'grant-1', partition: 'east', revision: 'r1',
    context: { allowed: true, list: true, readId: true, team: 'alpha' } };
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
    transport, namespace: 'app', revision: 'r1', partition: () => 'east',
    refresh: (ctx) => ctx.session === 'opaque' ? current : null,
    onError: (error, phase) => { errors.push({ error, phase }); }, ...options,
  };
  const api = createRuntime({
    createModel: () => ({}), enqueueAfterCommit: () => false,
    find: (_model, _type, args) => rows.filter(row => row.team === args.team.value
      && (!args.id || row._id === args.id.value)).slice(0, args.pagination.size),
    ...adapter,
  });
  const type = book(name, id);
  api.connect(null, type, 'book', 'books');
  if (configure) api.configureEntityChanges(configuration);
  const authorize = (schema) => {
    current.schema = schema;
    if (plugin) auth.createAuthPlugin({
      Subscription: { entityChanged: (_parent, _args, ctx) => ctx.allowed },
      RootQueryType: { books: (_parent, _args, ctx) => ctx.list },
      [type.name]: { id: (_parent, _args, ctx) => ctx.readId, title: auth.deny() },
    }).onSchemaChange({ schema });
    return schema;
  };
  const emit = (kind, key, partition = 'east') =>
    transport.publish(JSON.stringify(['app', 'r1', partition, type.name]), { kind, id: key });
  return { api, type, rows, current, configuration, authorize, build: () => authorize(build(api)), emit, listeners, errors };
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
    expect((await open(original)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    const stream = await open(variant);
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
      { partition: null }, { refresh: true }, { onError: 'log' }, { inbox: true }]) {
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
      expect((await open(f.build())).errors?.[0].extensions.code).toBe('FORBIDDEN');
      expect(f.listeners.size).toBe(0);
    }
    const f = fixture();
    const schema = f.build();
    for (const type of ['Missing', 'books', 'Book.*', 'constructor', '__proto__']) {
      expect((await open(schema, type)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    }
    expect((await open(f.authorize(new GraphQLSchema(schema.toConfig())))).errors?.[0].extensions.code).toBe('FORBIDDEN');
    f.api.registerCustomQuery('books', '', null, GraphQLString, () => 'hidden');
    const excluded = f.authorize(f.api.createSchema([], [], [], enabled));
    expect((await open(excluded)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
    const forged = await execute({ ...request(schema), rootValue: { entityChanged: 'CREATED' } });
    expect(forged.data).toBeNull();
  });

  it.each(['allowed', 'list', 'readId', 'team'])('checks %s before opening even on an empty list', async (key) => {
    const f = fixture();
    f.current.context[key] = false;
    const result = await open(f.build());
    expect(result.errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(result.errors[0].message).not.toContain('private');
    expect(f.listeners.size).toBe(0);
  });

  it('filters by current find scope and route, invalidates former members once and exposes only the kind', async () => {
    const f = fixture();
    f.rows.push({ _id: 'a', team: 'alpha' }, { _id: 'b', team: 'beta' });
    const stream = await open(f.build());
    expect(stream.errors).toBeUndefined();
    const pending = stream.next();
    f.emit('UPDATED', 'a', 'west');
    f.emit('UPDATED', 'b');
    f.emit('DELETED', 'never-visible');
    f.rows.push({ _id: 'c', team: 'alpha', title: 'classified' });
    f.emit('CREATED', 'c');
    expect(await pending).toEqual(change('CREATED'));
    f.rows[0].team = 'beta';
    f.emit('UPDATED', 'a');
    expect(await stream.next()).toEqual(change('UPDATED'));
    f.emit('UPDATED', 'a');
    f.emit('DELETED', 'a');
    f.rows.pop();
    f.emit('DELETED', 'c');
    expect(await stream.next()).toEqual(change('DELETED'));
    const cancelled = stream.next();
    await stream.return();
    expect(await cancelled).toMatchObject({ done: true });
    expect(f.listeners.size).toBe(0);
    expect(f.errors).toEqual([]);
  });

  it('binds the active published schema as well as its cross-node revision', async () => {
    const f = fixture({ plugin: false });
    const original = f.build();
    auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema: original });
    const old = await open(original);
    const newType = book('NewType');
    f.api.connect(null, newType, 'item', 'items');
    const current = f.build();
    auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema: current });
    f.emit('UPDATED', 'a');
    expect(await old.next()).toMatchObject({ done: true });
    expect((await open(original)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
    const stream = await open(current, 'NewType');
    expect(stream.errors).toBeUndefined();
    f.rows.push({ _id: 'b', team: 'alpha' });
    f.emit('UPDATED', 'b');
    f.configuration.transport.publish('["app","r1","east","NewType"]', { kind: 'CREATED', id: 'b' });
    expect(await stream.next()).toEqual(change('CREATED'));
    await stream.return();
  });

  it.each(['allowed', 'list', 'readId', 'team', 'partition', 'revision', 'subject', 'scopeKey'])('revalidates %s at consumption even for buffered events', async (key) => {
    const f = fixture();
    const schema = f.build();
    const stream = await open(schema);
    f.rows.push({ _id: 'a', team: 'alpha' });
    f.emit('CREATED', 'a');
    if (key in f.current) f.current[key] = 'changed';
    else f.current.context[key] = false;
    expect(await stream.next()).toMatchObject({ done: true });
    expect(f.listeners.size).toBe(0);
  });
});

describe('entity change delivery boundaries', () => {
  it('refreshes the whole membership after invalidation, including rows that left the scope together', async () => {
    const f = fixture();
    f.rows.push({ _id: 'one', team: 'alpha' }, { _id: 'two', team: 'alpha' }, { _id: 'three', team: 'alpha' });
    const stream = await open(f.build());
    f.rows.length = 1;
    f.emit('UPDATED', 'one');
    expect(await stream.next()).toEqual(change('UPDATED'));
    f.emit('DELETED', 'two');
    f.emit('DELETED', 'three');
    f.rows.push({ _id: 'four', team: 'alpha' });
    f.emit('CREATED', 'four');
    expect(await stream.next()).toEqual(change('CREATED'));
    await stream.return();
  });

  it('requires a resync when an independent check discovers a loss without a matching candidate', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.rows.push({ _id: 'a', team: 'alpha' });
      const stream = await open(f.build());
      const received = vi.fn();
      const pending = stream.next().then(received);
      await vi.advanceTimersByTimeAsync(1000);
      f.rows[0].team = 'private';
      await vi.advanceTimersByTimeAsync(29000);
      f.emit('UPDATED', 'a');
      await vi.advanceTimersByTimeAsync(1);
      expect(received).toHaveBeenCalledWith(expect.objectContaining({ done: true }));
      await pending;
      expect(f.listeners.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('rejects an unawaited context and consumes a native rejection', async () => {
    const f = fixture();
    const schema = f.build();
    f.current.context = Promise.reject(new Error('private identity failure'));
    expect((await open(schema)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
    await new Promise(resolve => { setImmediate(resolve); });
  });

  it.each([true, false])('terminates a revoked idle stream on an independent check (hidden traffic: %s)', async (traffic) => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      const stream = await open(f.build());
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

  it.each(['cancel', 'stale', 'scope'])('handles a pending visibility check during %s', async (mode) => {
    const entered = Promise.withResolvers();
    const result = Promise.withResolvers();
    let blocked = false;
    const f = fixture({ adapter: { find() {
      if (!blocked) return [];
      entered.resolve();
      return result.promise;
    } } });
    const stream = await open(f.build());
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
      if (mode === 'scope') f.current.scopeKey = 'other';
      else f.current.revision = 'replacement';
      result.resolve([{ _id: 'a' }]);
    }
    expect(await pending).toMatchObject({ done: true });
    expect(f.listeners.size).toBe(0);
  });

  it('bounds a stalled reader and never closes it for a flood of unverified messages', async () => {
    const f = fixture();
    f.rows.push({ _id: 'ok', team: 'alpha' });
    const stream = await open(f.build());
    f.emit('UPDATED', 'ok');
    for (let i = 0; i < 100; i++) f.emit('DELETED', String(i));
    expect(f.errors.some(({ error }) => error.extensions?.code === 'ENTITY_CHANGE_LIMIT')).toBe(true);
    expect(await stream.next()).toEqual(change('UPDATED'));
    expect(f.listeners.size).toBe(1);
    await stream.return();
  });

  it('rejects an incomplete baseline, mixed plugin denials and invalid sessions before subscribe', async () => {
    const f = fixture();
    const schema = f.build();
    f.rows.push(...Array.from({ length: 1001 }, (_, index) => ({ _id: String(index), team: 'alpha' })));
    expect((await open(schema)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.errors[0].error.extensions.code).toBe('ENTITY_CHANGE_LIMIT');
    f.rows.length = 0;
    expect((await subscribe({ ...request(schema), contextValue: {} })).errors?.[0].extensions.code).toBe('FORBIDDEN');
    auth.createAuthPlugin({ Subscription: { entityChanged: auth.deny() } }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
    expect((await open(schema)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    expect(f.listeners.size).toBe(0);
  });

  it('waits for outstanding asynchronous cleanup when returning a disconnected iterator', async () => {
    const release = Promise.withResolvers();
    const stop = vi.fn(() => release.promise);
    let disconnect;
    const transport = { publish() {}, subscribe(_route, _receive, fail) { disconnect = fail; return stop; } };
    const f = fixture({ options: { transport } });
    const stream = await open(f.build());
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
    expect((await open(schema)).errors?.[0].extensions.code).toBe('FORBIDDEN');
    const stream = await open(schema);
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
  const stream = await open(original);
  expect(stream.errors).toBeUndefined();
  f.rows.push({ _id: 'a', team: 'alpha' });
  f.emit('CREATED', 'a');
  expect(await stream.next()).toEqual(change('CREATED'));
  await stream.return();
  f.current.schema = copy;
  expect((await open(copy)).errors?.[0].extensions.code).toBe('FORBIDDEN');
});
