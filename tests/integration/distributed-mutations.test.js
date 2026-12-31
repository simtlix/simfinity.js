import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import mongoose from 'mongoose';
import pg from 'pg';
import { describe, expect, it } from 'vitest';

const script = new URL('../fixtures/distributed-mutations.js', import.meta.url);
const mongo = process.env.SIMFINITY_MONGODB_URI;
const postgres = process.env.SIMFINITY_POSTGRES_URI;
const deadline = { interval: 30, timeout: 10000 };

// Each process owns a separate runtime, connection and authorization plugin.
// The parent only coordinates barriers, submits GraphQL requests and observes results.
const cluster = async (engine, body) => {
  const namespace = 'jobs_' + randomUUID().replaceAll('-', '');
  const nodes = [];
  const start = async (variant = 'original') => {
    const child = fork(script, [engine, namespace, nodes.length ? 'join' : 'create', variant], { execArgv: [] });
    const exit = once(child, 'exit');
    const send = async (command, data = {}) => {
      const reply = once(child, 'message', { signal: AbortSignal.timeout(15000) });
      if (command) child.send({ command, ...data });
      const [message] = await reply;
      if (message.error) throw new Error(message.error);
      return message;
    };
    const node = {
      submit: (titles, key = randomUUID(), owner = 'owner') => send('submit', { titles, key, owner }).then(reply => reply.jobId),
      read: (jobId, owner = 'owner') => send('read', { jobId, owner }),
      work: (pause, leaseMs = 30000) => send('work', { pause, leaseMs }),
      stop: () => send('stop'),
      kill: () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        return exit;
      },
    };
    nodes.push(node);
    await send();
    return node;
  };
  try {
    await body(start);
  } finally {
    await Promise.all(nodes.map(node => node.kill()));
    if (engine === 'postgres') {
      const pool = new pg.Pool({ connectionString: postgres });
      try { await pool.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`); } finally { await pool.end(); }
    } else {
      const connection = await mongoose.createConnection(mongo, { dbName: namespace }).asPromise();
      try { await connection.dropDatabase(); } finally { await connection.close(); }
    }
  }
};

const waitFor = (node, jobId, job, owner) => expect.poll(() => node.read(jobId, owner), deadline)
  .toMatchObject({ mutationJob: job });

const result = (operationIndex, id) => ({
  operationIndex, id, version: 1, committed: true, errorCode: null,
});

describe.each([['mongodb', mongo], ['postgres', postgres]])('distributed mutation processes on %s', (engine, uri) => {
  it.skipIf(!uri)('settles other rows and jobs while a different node holds one row after the host exits', () => cluster(engine, async start => {
    const host = await start();
    const left = await start();
    const right = await start();
    const titles = ['first', 'second', 'third'];
    const key = randomUUID();
    const [job, retry] = await Promise.all([host.submit(titles, key), right.submit(titles, key)]);
    expect(retry).toBe(job);
    expect((await host.read(job)).mutationJob).toMatchObject({ status: 'PENDING', processed: 0, committed: 0, results: [] });
    expect((await right.read(job, 'other')).mutationJob).toBeNull();
    const [{ held }, other] = await Promise.all([left.work('saved'), right.work('saved')]);
    expect(titles).toContain(held);
    expect(titles).toContain(other.held);
    expect(other.held).not.toBe(held);
    expect((await right.stop()).commits).toEqual([other.held]);
    expect((await host.read(job)).mutationJob).toMatchObject({ status: 'RUNNING', processed: 1, committed: 1 });
    const mixed = await host.submit(['fourth', 'invalid']);
    const revoked = await host.submit(['revoked'], randomUUID(), 'revoked');
    expect(await host.kill()).toEqual([null, 'SIGKILL']);
    expect(await right.submit(titles, key)).toBe(job);
    await right.work();
    await waitFor(right, job, { status: 'RUNNING', total: 3, processed: 2, committed: 2 });
    await waitFor(right, mixed, { status: 'PARTIAL', processed: 2, committed: 1 });
    await waitFor(right, revoked, {
      status: 'FAILED', processed: 1, committed: 0,
      results: [{ operationIndex: 0, committed: false, errorCode: 'FORBIDDEN', id: null, version: null }],
    }, 'revoked');
    const { mutationJob, items } = await right.read(job);
    const visible = [...titles.filter(item => item !== held), 'fourth'];
    expect(items.map(item => item.title).sort()).toEqual(visible.sort());
    const idOf = title => items.find(item => item.title === title).id;
    expect(mutationJob.results).toEqual(titles.flatMap((title, index) => title === held ? [] : [result(index, idOf(title))]));
    expect((await right.read(mixed)).mutationJob.results).toEqual([
      result(0, idOf('fourth')),
      { operationIndex: 1, committed: false, errorCode: 'INVALID_ITEM', id: null, version: null },
    ]);
    expect((await right.stop()).commits.sort()).toEqual(visible);
    expect((await left.stop()).commits).toEqual([held]);
    const done = await right.read(job);
    expect(done.mutationJob).toMatchObject({ status: 'SUCCEEDED', total: 3, processed: 3, committed: 3 });
    expect(done.items).toHaveLength(4);
    expect(done.mutationJob.results).toEqual(titles.map((title, index) =>
      result(index, done.items.find(item => item.title === title).id)));
  }), 40000);

  it.skipIf(!uri)('recovers the entire batch after a one-second authority lookup outage', () => cluster(engine, async start => {
    const host = await start();
    const worker = await start('outage');
    const titles = Array.from({ length: 100 }, (_, i) => 'entry-' + i);
    const job = await host.submit(titles);
    await worker.work();
    await expect.poll(async () => (await host.read(job)).mutationJob, { interval: 250, timeout: 25000 })
      .toMatchObject({ status: 'SUCCEEDED', processed: titles.length, committed: titles.length });
    const { items } = await host.read(job);
    expect((await worker.stop()).commits.sort()).toEqual(titles.sort());
    expect(items.map(item => item.title).sort()).toEqual(titles);
  }), 40000);

  it.skipIf(!uri)('keeps workers with different GraphQL schemas isolated even with the same revision and key', () => cluster(engine, async start => {
    const original = await start();
    const modified = await start('modified');
    const job = await original.submit(['original']);
    expect((await modified.read(job)).mutationJob).toBeNull();
    await modified.work();
    const sentinel = await modified.submit(['modified']);
    await waitFor(modified, sentinel, { status: 'SUCCEEDED' });
    expect((await modified.stop()).commits).toEqual(['modified']);
    expect((await original.read(job)).mutationJob).toMatchObject({ status: 'PENDING', processed: 0, committed: 0 });
    await original.work();
    await waitFor(original, job, { status: 'SUCCEEDED' });
    expect((await original.stop()).commits).toEqual(['original']);
  }), 40000);

  it.skipIf(!uri)('rolls back a stale in-flight writer after another worker reclaims and commits its operation', () => cluster(engine, async start => {
    const slow = await start();
    const next = await start();
    const job = await next.submit(['once']);
    expect(await slow.work('saved', 1000)).toMatchObject({ held: 'once' });
    await next.work();
    await waitFor(next, job, { status: 'SUCCEEDED', committed: 1 });
    expect((await next.stop()).commits).toEqual(['once']);
    const before = await next.read(job);
    expect((await slow.stop()).commits).toEqual([]);
    expect(await next.read(job)).toEqual(before);
    expect(before.items).toHaveLength(1);
    expect(before.mutationJob.results).toEqual([result(0, before.items[0].id)]);
  }), 40000);

  it.skipIf(!uri).each(['before', 'after'])('recovers without duplication after SIGKILL %s commit', boundary => cluster(engine, async start => {
    const writer = await start();
    const survivor = await start();
    const key = randomUUID();
    const job = await survivor.submit(['once'], key);
    const { mongoSession, held } = await writer.work(boundary, 1000);
    expect(held).toBe('once');
    expect(await writer.kill()).toEqual([null, 'SIGKILL']);
    const count = boundary === 'before' ? 0 : 1;
    try {
      const snapshot = await survivor.read(job);
      expect(snapshot.mutationJob).toMatchObject({ committed: count, processed: count });
      expect(snapshot.mutationJob.results).toHaveLength(count);
      expect(snapshot.items).toHaveLength(count);
    } finally {
      // A killed MongoDB client can leave its transaction open until session expiry.
      if (mongoSession) {
        const connection = await mongoose.createConnection(mongo).asPromise();
        const id = new mongoose.mongo.BSON.UUID(Buffer.from(mongoSession, 'hex'));
        try { await connection.db.admin().command({ killSessions: [{ id }] }); } finally { await connection.close(); }
      }
    }
    expect(await survivor.submit(['once'], key)).toBe(job);
    const sentinel = await survivor.submit(['sentinel']);
    await survivor.work();
    await waitFor(survivor, job, { status: 'SUCCEEDED', processed: 1, committed: 1 });
    await waitFor(survivor, sentinel, { status: 'SUCCEEDED' });
    const { commits } = await survivor.stop();
    expect(commits.sort()).toEqual(count ? ['sentinel'] : ['once', 'sentinel']);
    const final = await survivor.read(job);
    expect(final.items.map(item => item.title).sort()).toEqual(['once', 'sentinel']);
    expect(final.mutationJob.results).toEqual([result(0, final.items.find(item => item.title === 'once').id)]);
  }), 40000);
});
