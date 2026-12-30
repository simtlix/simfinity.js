import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import mongoose from 'mongoose';
import pg from 'pg';
import { describe, expect, it } from 'vitest';

const script = new URL('../fixtures/async-mutation-crash.js', import.meta.url);
const mongo = process.env.SIMFINITY_MONGODB_URI;
const postgres = process.env.SIMFINITY_POSTGRES_URI;

const launch = async (args, writer) => {
  const child = fork(script, args, { execArgv: [] });
  const exit = once(child, 'exit');
  try {
    const [message] = await once(child, 'message', { signal: AbortSignal.timeout(15000) });
    if (message.error) throw new Error(message.error);
    if (writer) child.kill('SIGKILL');
    expect(await exit).toEqual(writer ? [null, 'SIGKILL'] : [0, null]);
    return message;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
};

const drop = async (engine, namespace, mongoSession) => {
  if (engine === 'postgres') {
    const pool = new pg.Pool({ connectionString: postgres });
    try { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); } finally { await pool.end(); }
  } else {
    const connection = await mongoose.createConnection(mongo, { dbName: namespace }).asPromise();
    try {
      // SIGKILL leaves a server-side transaction holding locks until expiry.
      // Release only the dead writer's session, after the cold GraphQL reads.
      if (mongoSession) {
        const id = new mongoose.mongo.BSON.UUID(Buffer.from(mongoSession, 'hex'));
        await connection.db.admin().command({ killSessions: [{ id }] });
      }
      await connection.dropDatabase();
    } finally { await connection.close(); }
  }
};

describe.each([['mongodb', mongo], ['postgres', postgres]])('async mutation process death on %s', (engine, uri) => {
  it.skipIf(!uri).each([
    ['before execution', 'INTERRUPTED', 0],
    ['before commit', 'UNKNOWN', null],
    ['after commit', 'SUCCEEDED', 1],
  ])('does not replay after SIGKILL %s', async (stage, status, committed) => {
    const namespace = 'crash_' + randomUUID().replaceAll('-', '');
    let writer;
    try {
      writer = await launch([engine, namespace, stage], true);
      expect(writer.jobId).toBeTruthy();
      expect(writer.saved).toBe(stage === 'before execution' ? 0 : 1);
      const reader = await launch([engine, namespace, 'read', writer.jobId], false);
      expect(reader.first.mutationJob).toMatchObject({ jobId: writer.jobId, status, total: 1, committed });
      expect(reader.first.items).toEqual(committed === 1 ? [{ title: 'once' }] : []);
      expect(reader.second).toEqual(reader.first);
      expect(reader.saved).toBe(0);
    } finally {
      await drop(engine, namespace, writer?.mongoSession);
    }
  }, 40000);
});
