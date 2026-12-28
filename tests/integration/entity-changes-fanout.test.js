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
  it.skipIf(!enabled)('fans out authorized changes, revokes access and refetches after reconnecting', async () => {
    const dbName = 'fanout_' + randomUUID().replaceAll('-', '');
    const a = startApi(broker, dbName, engine);
    const b = startApi(broker, dbName, engine);
    const event = (kind) => ({ done: false, value: { data: { entityChanged: kind } } });
    const add = (tenant, area, title) => a('write', `mutation {
      additem(input: { tenant: "${tenant}", area: "${area}", title: "${title}" }) { id }
    }`);
    const edit = (id, title) => a('write', `mutation { updateitem(input: { id: "${id}", title: "${title}" }) { id } }`);
    const both = async (kind) => expect(await Promise.all([a('next'), b('next')])).toEqual([event(kind), event(kind)]);
    const idle = { listeners: 0, errors: [] };
    try {
      expect(await a('open')).toEqual([]);
      expect(await b('open')).toEqual([]);
      expect(await Promise.all([a('listeners'), b('listeners')])).toEqual([1, 1]);
      // An unparseable message on this exact subject must neither wake nor close either stream.
      await b('malformed');
      const { additem: { id } } = await add('alpha', 'public', 'initial');
      await both('CREATED');

      // A leak from another tenant or area on a different route
      // would deliver CREATED before the authorized UPDATED sentinel.
      await add('beta', 'public', 'different tenant');
      const { additem: hidden } = await add('alpha', 'private', 'different scope');
      await edit(id, 'changed');
      await both('UPDATED');
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'changed' }] } });
      expect((await b('read', '{ items { tenant } }')).errors).toHaveLength(1);
      await a('write', `mutation { deleteitem(id: "${id}") { id } }`);
      await both('DELETED');
      expect(await a('cancel')).toEqual(idle);

      // A has no listeners. B can still subscribe and obtain current data.
      const { additem: current } = await add('alpha', 'public', 'new');
      expect(await b('next')).toEqual(event('CREATED'));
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
      await a('write', `mutation { deleteitem(id: "${moving.id}") { id } }`);
      const { additem: marker } = await add('alpha', 'public', 'visible');
      expect(await b('next')).toEqual(event('CREATED'));
      await a('write', `mutation { deleteitem(id: "${marker.id}") { id } }`);
      expect(await b('next')).toEqual(event('DELETED'));

      // Changing the reader's scope requires a fresh subscription even within one tenant.
      await b('change', { area: 'private' });
      await edit(current.id, 'no longer visible');
      expect(await b('next')).toEqual({ done: true });
      expect((await b('cancel')).listeners).toBe(0);
      expect(await b('open')).toEqual([]);
      await edit(hidden.id, 'new scope');
      expect(await b('next')).toEqual(event('UPDATED'));
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'new scope' }] } });
      await edit(current.id, 'old scope');
      await add('alpha', 'private', 'visible');
      expect(await b('next')).toEqual(event('CREATED'));

      await b('change', { role: 'revoked' });
      await edit(hidden.id, 'revoked');
      expect(await b('next')).toEqual({ done: true });
      expect((await b('cancel')).listeners).toBe(0);
      expect(await b('open')).toHaveLength(1);
      expect(await b('listeners')).toBe(0);

      await b('change', { role: 'reader' });
      expect(await b('open')).toEqual([]);
      await b('change', { tenant: 'beta' });
      await edit(hidden.id, 'lost tenant');
      expect(await b('next')).toEqual({ done: true });
      expect((await b('cancel')).listeners).toBe(0);
      await b('change', { tenant: 'alpha' });
      expect(await b('open')).toEqual([]);
      await b('change', { revision: 'v2' });
      await edit(hidden.id, 'stale');
      expect(await b('next')).toEqual({ done: true });
      expect((await b('cancel')).listeners).toBe(0);
    } finally {
      await Promise.all([a.close(true), b.close()]);
    }
  }, 30000);
});
