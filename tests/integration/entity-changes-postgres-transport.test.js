import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { describe, expect, it } from 'vitest';
import pg from 'pg';
import { createPostgresTransport } from '../../examples/entity-changes/postgres-transport.js';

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
