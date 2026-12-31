import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import mongoose from 'mongoose';
import pg from 'pg';
import { describe, expect, it } from 'vitest';

const script = new URL('../fixtures/async-mutation-crash.js', import.meta.url);
const mongo = process.env.SIMFINITY_MONGODB_URI;
const postgres = process.env.SIMFINITY_POSTGRES_URI;

const start = args => {
  const child = fork(script, args, { execArgv: [] });
  const exit = once(child, 'exit');
  const receive = async () => {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(15000) });
    if (message.error) throw new Error(message.error);
    return message;
  };
  return {
    exit, first: receive(),
    resume() {
      const next = receive();
      child.send('resume');
      return next;
    },
    kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    },
  };
};

const crash = async args => {
  const child = start(args);
  try {
    const message = await child.first;
    child.kill();
    expect(await child.exit).toEqual([null, 'SIGKILL']);
    return message;
  } finally {
    child.kill();
  }
};

const withMongo = async (namespace, body) => {
  const connection = await mongoose.createConnection(mongo, { dbName: namespace }).asPromise();
  try { await body(connection); } finally { await connection.close(); }
};

const releaseSession = (namespace, session) => withMongo(namespace, async connection => {
  const id = new mongoose.mongo.BSON.UUID(Buffer.from(session, 'hex'));
  await connection.db.admin().command({ killSessions: [{ id }] });
});

const drop = async (engine, namespace) => {
  if (engine === 'postgres') {
    const pool = new pg.Pool({ connectionString: postgres });
    try { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); } finally { await pool.end(); }
  } else {
    await withMongo(namespace, connection => connection.dropDatabase());
  }
};

describe.each([['mongodb', mongo], ['postgres', postgres]])('async mutation processes on %s', (engine, uri) => {
  it.skipIf(!uri)('lets another server recover and poll a live pending job without cancelling or replaying it', async () => {
    const namespace = 'live_' + randomUUID().replaceAll('-', '');
    const key = randomUUID();
    const writer = start([engine, namespace, 'live writer', key]);
    let reader;
    try {
      const pending = await writer.first;
      expect(pending.saved).toBe(0);
      // Simulate losing the submission response. The second process knows
      // only the original request, including the client's idempotency key.
      reader = start([engine, namespace, 'live reader', key]);
      const { first, saved } = await reader.first;
      expect(first.mutationJob).toMatchObject({ jobId: pending.jobId, status: 'PENDING', total: 1, committed: 0 });
      expect(first.items).toEqual([]);
      expect(saved).toBe(0);
      expect(await writer.resume()).toEqual({ jobId: pending.jobId, saved: 1 });
      const completed = await reader.resume();
      expect(completed.second.mutationJob).toMatchObject({ jobId: pending.jobId, status: 'SUCCEEDED', committed: 1 });
      expect(completed.second.items).toEqual([{ title: 'once' }]);
      expect(completed.saved).toBe(0);
      expect(await writer.exit).toEqual([0, null]);
      expect(await reader.exit).toEqual([0, null]);
    } finally {
      writer.kill();
      reader?.kill();
      await Promise.all([writer.exit, reader?.exit]);
      await drop(engine, namespace);
    }
  }, 40000);

  it.skipIf(!uri).each([
    ['before execution', 'PENDING', 0],
    ['before commit', 'UNKNOWN', null],
    ['after commit', 'SUCCEEDED', 1],
    ['batch before commit', 'UNKNOWN', 1],
    ['batch after commit', 'UNKNOWN', 2],
  ])('recovers the original job by key without replay after SIGKILL %s', async (stage, status, committed) => {
    const namespace = 'crash_' + randomUUID().replaceAll('-', '');
    const key = randomUUID();
    const bestEffort = stage.startsWith('batch ');
    let reader;
    try {
      const writer = await crash([engine, namespace, stage, key]);
      let first;
      try {
        expect(writer.jobId).toBeTruthy();
        expect(writer.saved).toBe(bestEffort ? 2 : stage === 'before execution' ? 0 : 1);
        reader = start([engine, namespace, bestEffort ? 'batch read' : 'read', key, writer.jobId]);
        ({ first } = await reader.first);
        expect(first.mutationJob).toMatchObject({ jobId: writer.jobId, status, total: bestEffort ? 3 : 1, committed });
        if (bestEffort) {
          // The writer crashed either side of the second commit. Only
          // confirmed rows and their indexed receipts survive together.
          expect(first.items.map(item => item.title)).toEqual(['first', 'second'].slice(0, committed));
          expect(first.mutationJob.processed).toBe(committed);
          expect(first.mutationJob.results).toEqual(first.items.map(({ id }, operationIndex) => ({
            operationIndex, operation: 'additem', committed: true, errorCode: null, id,
          })));
        } else {
          expect(first.items).toEqual(committed === 1 ? [{ title: 'once' }] : []);
        }
      } finally {
        // A killed Mongo writer can retain locks until transaction expiry.
        // Observe the cold read first, then release just that session before retrying.
        if (writer.mongoSession) await releaseSession(namespace, writer.mongoSession);
      }
      const retried = await reader.resume();
      expect(retried.jobId).toBe(writer.jobId);
      expect(retried.second).toEqual(first);
      expect(retried.saved).toBe(0);
      expect(await reader.exit).toEqual([0, null]);
    } finally {
      reader?.kill();
      await reader?.exit;
      await drop(engine, namespace);
    }
  }, 40000);
});
