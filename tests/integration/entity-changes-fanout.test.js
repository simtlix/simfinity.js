import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';

const postgres = process.env.SIMFINITY_POSTGRES_URI;
const mongo = process.env.SIMFINITY_MONGODB_URI;
const nats = process.env.SIMFINITY_NATS_URL;

// Each child loads only its own broker implementation. IPC issues test commands
// and returns GraphQL results. All change signals travel over the real broker.
const startApi = (broker, dbName, engine) => {
  const script = broker === 'NATS'
    ? new URL('../../examples/entity-changes/test/nats-node.js', import.meta.url)
    : new URL('../fixtures/entity-changes-postgres-node.js', import.meta.url);
  const child = fork(script, [dbName, engine], { execArgv: [] });
  const request = async (...args) => {
    const reply = once(child, 'message', { signal: AbortSignal.timeout(10000) });
    child.send(args);
    const [{ error, result }] = await reply;
    if (error) throw new Error(error);
    return result;
  };
  request.close = async (drop = false) => {
    if (!child.connected) return;
    try { await request('close', drop); } finally { if (child.connected) child.kill(); }
  };
  return request;
};

describe.each([
  ['mongodb', 'NATS', mongo && nats],
  ['mongodb', 'PostgreSQL', mongo && postgres],
  ['postgres', 'PostgreSQL', postgres],
])('two API processes using %s storage and %s notifications', (engine, broker, enabled) => {
  it.skipIf(!enabled)('fans out by native scope and resubscribes after host invalidation or disconnect', async () => {
    const dbName = 'fanout_' + randomUUID().replaceAll('-', '');
    const a = startApi(broker, dbName, engine);
    const b = startApi(broker, dbName, engine);
    const event = (kind) => ({ done: false, value: { data: { entityChanged: kind } } });
    const typed = 'subscription { itemChanged { event entity { id title } } }';
    const bothForms = async (kind, id, title) => {
      const itemChanged = { event: kind, entity: { id, title } };
      expect(await Promise.all([a('next'), b('next')])).toEqual([
        event(kind), { done: false, value: { data: { itemChanged } } },
      ]);
    };
    const add = (tenant, area, title) => a('write', `mutation {
      additem(input: { tenant: "${tenant}", area: "${area}", title: "${title}" }) { id }
    }`);
    const edit = (id, title) => a('write', `mutation { updateitem(input: { id: "${id}", title: "${title}" }) { id } }`);
    const remove = async (id) => {
      const result = await a('write', `mutation { deleteitem(id: "${id}") { id } }`, false);
      expect(result).toEqual({ data: { deleteitem: { id } }, publications: 0 });
    };
    const both = async (kind) => expect(await Promise.all([a('next'), b('next')])).toEqual([event(kind), event(kind)]);
    const change = async (values) => {
      await b('change', values);
      expect(await b('listeners')).toBe(0);
    };
    const idle = { listeners: 0, errors: [] };
    try {
      expect(await a('open')).toEqual([]);
      expect(await b('open')).toEqual([]);
      expect(await Promise.all([a('listeners'), b('listeners')])).toEqual([1, 1]);
      // An unparseable message on this exact subject must neither wake nor close either stream.
      await b('malformed');
      const { additem: { id } } = await add('alpha', 'public', 'initial');
      await both('CREATED');

      // All tenants and areas share a route. Leaking either hidden create
      // would deliver CREATED before the authorized UPDATED sentinel.
      await add('beta', 'public', 'different tenant');
      const { additem: hidden } = await add('alpha', 'private', 'different scope');
      await edit(id, 'changed');
      await both('UPDATED');
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'changed' }] } });
      expect((await b('read', '{ items { tenant } }')).errors).toHaveLength(1);

      // A keeps the original signal while B selects fields from the authorized row.
      expect(await b('cancel')).toEqual(idle);
      expect(await b('open', typed)).toEqual([]);
      await edit(hidden.id, 'private update');
      await add('beta', 'public', 'other tenant');
      await edit(id, 'visible update');
      await bothForms('UPDATED', id, 'visible update');

      // Both scoped readers see the replacement as the next event after the deletion.
      await remove(id);
      const { additem: disposable } = await add('alpha', 'public', 'replacement');
      await bothForms('CREATED', disposable.id, 'replacement');
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'replacement' }] } });

      // A scoped reader and an unrestricted admin also see only the subsequent create.
      await change({ role: 'admin' });
      expect(await b('open')).toEqual([]);
      await remove(disposable.id);
      const { additem: current } = await add('alpha', 'public', 'new');
      await both('CREATED');
      await change({ role: 'reader' });
      expect(await b('open')).toEqual([]);

      // A has no listeners. B can still subscribe and obtain current data.
      expect(await a('cancel')).toEqual(idle);
      await edit(current.id, 'remote');
      expect(await b('next')).toEqual(event('UPDATED'));
      await b('disconnect');
      expect(await b('next')).toEqual({ done: true });
      expect(await b('cancel')).toEqual({ listeners: 0, errors: [expect.any(String)] });
      await edit(current.id, 'offline');
      expect(await b('open')).toEqual([]);
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'offline' }] } });

      // An update moves this row to another audience. The old viewer learns of
      // the loss through an independent refetch, without receiving subsequent events.
      const { additem: moving } = await add('alpha', 'public', 'movable');
      expect(await b('next')).toEqual(event('CREATED'));
      await a('write', `mutation { updateitem(input: { id: "${moving.id}", area: "private" }) { id } }`);
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'offline' }] } });
      await remove(moving.id);
      await add('alpha', 'public', 'visible');
      expect(await b('next')).toEqual(event('CREATED'));

      // The host closes before changing the connection's identity or permissions.
      await change({ area: 'private' });
      expect(await b('open')).toEqual([]);
      await edit(hidden.id, 'new scope');
      expect(await b('next')).toEqual(event('UPDATED'));
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'new scope' }] } });
      await edit(current.id, 'old scope');
      await add('alpha', 'private', 'visible');
      expect(await b('next')).toEqual(event('CREATED'));

      await change({ role: 'revoked' });
      await edit(hidden.id, 'revoked');
      expect(await b('open')).toHaveLength(1);
      expect(await b('open', typed)).toHaveLength(1);
      expect(await b('listeners')).toBe(0);

      await change({ role: 'reader' });
      expect(await b('open')).toEqual([]);
      await change({ id: 'other', tenant: 'beta', area: 'public' });
      expect(await b('open')).toEqual([]);
      await edit(hidden.id, 'old tenant');
      const { additem: beta } = await add('beta', 'public', 'new tenant');
      expect(await b('next')).toEqual(event('CREATED'));

      // Replace B's schema with a read-only variant of this deployment.
      const introspect = '{ __schema { mutationType { name } } }';
      expect((await b('read', introspect)).data.__schema.mutationType.name).toBe('Mutation');
      await b('useReadOnlySchema');
      expect(await b('listeners')).toBe(0);
      expect((await b('read', introspect)).data.__schema.mutationType).toBeNull();
      expect(await b('open')).toEqual([]);
      await edit(beta.id, 'visible after replacement');
      expect(await b('next')).toEqual(event('UPDATED'));
      // List access and permission to open the legacy signal grant no typed root access.
      await change({ role: 'admin' });
      expect(await b('open', typed)).toHaveLength(1);
      expect(await b('listeners')).toBe(0);
      expect(await b('open')).toEqual([]);
      expect((await b('cancel')).listeners).toBe(0);
    } finally {
      await Promise.all([a.close(true), b.close()]);
    }
  }, 30000);
});
