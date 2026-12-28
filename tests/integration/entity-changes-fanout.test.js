import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { createPostgresTransport } from '../../examples/entity-changes/postgres-transport.js';
import { createNode } from '../fixtures/entity-changes-node.js';

const postgres = process.env.SIMFINITY_POSTGRES_URI;
const createPool = () => new pg.Pool({ connectionString: postgres, max: 3, connectionTimeoutMillis: 3000 });

it('rejects an invalid route limit before opening any connections', async () => {
  const pool = createPool();
  try {
    for (const limit of [0, 0.5, Infinity, NaN]) {
      expect(() => createPostgresTransport(pool, limit)).toThrow(RangeError);
    }
  } finally {
    await pool.end();
  }
});

describe.skipIf(!postgres)('external LISTEN/NOTIFY transport', () => {
  it('isolates long routes, shares a listener locally and frees it on the last cancellation', async () => {
    const pool = createPool();
    const transport = createPostgresTransport(pool, 1);
    const topic = `${randomUUID()}:${'tenant'.repeat(20)}"`;
    const events = new EventEmitter();
    const receive = (event) => events.emit('event', event);
    const fail = (error) => events.emit('error', error);
    const approvals = [];
    const stops = [];
    try {
      stops.push(...await Promise.all([
        transport.subscribe(topic, (event) => approvals.push(event), fail),
        transport.subscribe(topic, receive, fail),
      ]));
      await expect(transport.subscribe(topic + '2', receive, fail)).rejects.toThrow();
      expect(pool.totalCount).toBe(1);
      const pending = once(events, 'event');
      await transport.publish(topic + '2', { kind: 'UPDATED', id: 'private' });
      await transport.publish(topic, { kind: 'CREATED', id: 'visible' });
      expect(await pending).toEqual([{ kind: 'CREATED', id: 'visible' }]);
      await stops[0]();
      const remaining = once(events, 'event');
      await transport.publish(topic, { kind: 'UPDATED', id: 'visible' });
      expect(await remaining).toEqual([{ kind: 'UPDATED', id: 'visible' }]);
      expect(approvals).toEqual([{ kind: 'CREATED', id: 'visible' }]);
      await stops[1]();
      expect(pool.totalCount).toBe(pool.idleCount);
    } finally {
      for (const stop of stops) await stop();
      await pool.end();
    }
  });

  it('reports a lost connection to every local subscriber and accepts fresh subscriptions', async () => {
    const pool = createPool();
    const transport = createPostgresTransport(pool, 1);
    const topic = randomUUID();
    const failures = [];
    const stops = [];
    try {
      const connected = once(pool, 'acquire');
      for (let i = 0; i < 2; i++) {
        stops.push(await transport.subscribe(topic, () => {}, (error) => failures.push(error)));
      }
      const [client] = await connected;
      await client.end();
      expect(failures).toEqual([expect.any(Error), expect.any(Error)]);
      stops.push(await transport.subscribe(topic, () => {}, (error) => failures.push(error)));
      await stops[0]();
      expect(pool.totalCount - pool.idleCount).toBe(1);
    } finally {
      for (const stop of stops) await stop();
      await pool.end();
    }
  });
});

describe.each(['mongodb', 'postgres'])('two API processes using %s storage and PostgreSQL notifications', (engine) => {
  const enabled = postgres && (engine === 'postgres' || process.env.SIMFINITY_MONGODB_URI);
  it.skipIf(!enabled)('fans out authorized changes, revokes access and refetches after reconnecting', async () => {
    const dbName = `fanout_${randomUUID().replaceAll('-', '')}`;
    const a = await createNode(dbName, engine);
    const child = fork(new URL('../fixtures/entity-changes-node.js', import.meta.url), [dbName, engine], { execArgv: [] });
    const b = async (...args) => {
      const reply = once(child, 'message', { signal: AbortSignal.timeout(10000) });
      child.send(args);
      const [{ error, result }] = await reply;
      if (error) throw new Error(error);
      return result;
    };
    const event = (kind) => ({ done: false, value: { data: { entityChanged: kind } } });
    const add = (tenant, area, title) => a.write(`mutation {
      additem(input: { tenant: "${tenant}", area: "${area}", title: "${title}" }) { id }
    }`);
    const edit = (id, title) => a.write(`mutation { updateitem(input: { id: "${id}", title: "${title}" }) { id } }`);
    const both = async (kind) => expect(await Promise.all([a.next(), b('next')])).toEqual([event(kind), event(kind)]);
    const idle = { listeners: 0, errors: [] };
    try {
      expect(await a.open()).toEqual([]);
      expect(await b('open')).toEqual([]);
      const { additem: { id } } = await add('alpha', 'public', 'initial');
      await both('CREATED');

      // Any leak from the other tenant or the hidden row on the same route
      // would deliver CREATED before the authorized UPDATED sentinel.
      await add('beta', 'public', 'different tenant');
      const { additem: hidden } = await add('alpha', 'private', 'different scope');
      await edit(id, 'changed');
      await both('UPDATED');
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'changed' }] } });
      expect((await b('read', '{ items { tenant } }')).errors).toHaveLength(1);
      await a.write(`mutation { deleteitem(id: "${id}") { id } }`);
      await both('DELETED');
      expect(await a.cancel()).toEqual(idle);

      // A has no listeners. B can still subscribe and obtain current data.
      const { additem: current } = await add('alpha', 'public', 'new');
      expect(await b('next')).toEqual(event('CREATED'));
      await b('disconnect');
      expect(await b('next')).toEqual({ done: true });
      expect(await b('cancel')).toEqual({ listeners: 0, errors: [expect.any(String)] });
      await edit(current.id, 'offline');
      expect(await b('open')).toEqual([]);
      expect(await b('read', '{ items { title } }')).toEqual({ data: { items: [{ title: 'offline' }] } });

      // Changing the reader's scope requires a fresh baseline even within one tenant.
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
      await edit(current.id, 'revoked');
      expect(await b('next')).toEqual({ done: true });
      expect((await b('cancel')).listeners).toBe(0);
      expect(await b('open')).toHaveLength(1);

      await b('change', { role: 'reader' });
      expect(await b('open')).toEqual([]);
      await b('change', { tenant: 'beta' });
      await edit(current.id, 'lost tenant');
      expect(await b('next')).toEqual({ done: true });
      expect((await b('cancel')).listeners).toBe(0);
      await b('change', { tenant: 'alpha' });
      expect(await b('open')).toEqual([]);
      await b('change', { revision: 'v2' });
      await edit(current.id, 'stale');
      expect(await b('next')).toEqual({ done: true });
      expect((await b('cancel')).listeners).toBe(0);
      await b('close');
    } finally {
      if (child.connected) child.kill();
      await a.close(true);
    }
  }, 30000);
});
