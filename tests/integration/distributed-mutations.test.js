import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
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
    const config = typeof variant === 'string' ? variant : JSON.stringify(variant);
    const child = fork(script, [engine, namespace, nodes.length ? 'join' : 'create', config], { execArgv: [] });
    const exit = once(child, 'exit');
    const send = async (command, data = {}) => {
      const reply = once(child, 'message', { signal: AbortSignal.timeout(15000) });
      if (command) child.send({ command, ...data });
      const [message] = await reply;
      if (message.error) throw Object.assign(new Error(message.error), { code: message.code });
      return message;
    };
    const node = {
      activate: () => send('activate'),
      submit: (titles, key = randomUUID(), owner = 'owner') => send('submit', { titles, key, owner }).then(reply => reply.jobId),
      read: (jobId, owner = 'owner', hidden = false) => send('read', { jobId, owner, hidden }),
      recover: (key, owner = 'owner') => send('read', { key, owner }).then(reply => reply.mutationJob),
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
  it.skipIf(!uri)('renews twice and recovers indexed intent on a restart with only the newest schema', () => cluster(engine, async start => {
    const first = await start({ generation: 1 });
    await first.activate();
    const key = randomUUID();
    const titles = ['one', 'two', 'three'];
    const job = await first.submit(titles, key);
    // Claim order is independent of the source indices. Preserve the first
    // committed index and change the meaning of exactly one pending value.
    const { held } = await first.work('before');
    expect((await first.stop()).commits).toEqual([held]);
    const [changedTitle, compatible] = titles.filter(title => title !== held);
    const initial = (await first.read(job)).mutationJob;
    expect(initial).toMatchObject({ processed: 1, committed: 1, results: [result(titles.indexOf(held), expect.any(String))] });
    const lostKey = randomUUID();
    const retired = [{ title: 'retired-field', legacy: 'A' }, 'valid'];
    await first.submit(retired, lostKey); // Drop the acknowledgement.
    const denied = await first.submit(['denied'], randomUUID(), 'revoked');
    const second = await start({ generation: 2 });
    const rival = await start({ generation: 2, rival: true });
    const publications = await Promise.allSettled([second.activate(), rival.activate()]);
    expect(publications.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(publications.find(r => r.status === 'rejected')?.reason.code).toBe('SCHEMA_GENERATION_CONFLICT');
    await expect(first.activate()).rejects.toMatchObject({ code: 'SCHEMA_GENERATION_CONFLICT' });
    await expect(first.submit(['stale'])).rejects.toMatchObject({ code: 'SCHEMA_GENERATION_CONFLICT' });
    expect((await first.read(job)).mutationJob).toBeNull();
    await Promise.all([first.kill(), second.kill(), rival.kill()]);

    const newest = await start({ generation: 3, changedTitle });
    await newest.activate();
    await newest.activate();
    expect(await newest.submit(titles, key)).toBe(job);
    await expect(newest.submit(['other'], key)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
    expect(await newest.recover(key)).toEqual(initial);
    expect(await newest.recover(key, 'other')).toBeNull();
    await expect(newest.submit(retired, lostKey)).rejects.toThrow(/legacy/);
    const lost = await newest.recover(lostKey);
    expect(lost).toMatchObject({ total: 2, processed: 0 });
    const peer = await start({ generation: 3, changedTitle });
    await peer.activate();
    const pending = [compatible, 'valid'].sort();
    const writers = await Promise.all([newest.work('saved'), peer.work('saved')]);
    expect(writers.map(w => w.held).sort()).toEqual(pending);
    const settled = await Promise.all([newest.stop(), peer.stop()]);
    expect(settled.flatMap(w => w.commits).sort()).toEqual(pending);
    // Finish any failures behind the two independent writes in claim order.
    await newest.work();
    await waitFor(newest, job, { status: 'PARTIAL', processed: 3, committed: 2 });
    await waitFor(newest, lost.jobId, { status: 'PARTIAL', processed: 2, committed: 1 });
    await waitFor(newest, denied, { status: 'FAILED', results: [{ errorCode: 'FORBIDDEN' }] }, 'revoked');
    await newest.stop();
    const { mutationJob, items } = await newest.read(job);
    expect(items.map(item => item.title).sort()).toEqual([held, compatible, 'valid'].sort());
    const incompatible = operationIndex => ({ operationIndex, errorCode: 'SCHEMA_INCOMPATIBLE', committed: false, id: null, version: null });
    const idOf = title => items.find(item => item.title === title).id;
    expect(mutationJob.results[titles.indexOf(held)]).toEqual(initial.results[0]);
    expect(mutationJob.results).toEqual(titles.map((title, i) => title === changedTitle ? incompatible(i) : result(i, idOf(title))));
    expect((await newest.recover(lostKey)).results).toEqual([incompatible(0), result(1, idOf('valid'))]);
    const hidden = await newest.read(job, 'owner', true);
    expect(hidden.items).toEqual([]);
    expect(hidden.mutationJob.results).toEqual(mutationJob.results.map(r => ({ ...r, id: null, version: null })));

    const other = await start({ generation: 1, family: 'another' });
    await other.activate();
    expect(await other.recover(key)).toBeNull();
    expect((await other.read(job)).mutationJob).toBeNull();
    expect(await other.submit(titles, key)).not.toBe(job);
    expect(await newest.recover(key)).toEqual(mutationJob);
  }), 40000);

  it.skipIf(!uri).each(['saved', 'denied', 'before'])('orders renewal against the old worker at %s', stage => cluster(engine, async start => {
    const old = await start({ generation: 1 });
    const current = await start({ generation: 2 });
    await old.activate();
    const owner = stage === 'denied' ? 'stale-grant' : 'owner';
    const job = await old.submit(['once'], randomUUID(), owner);
    await old.work(stage, 3000);
    if (stage === 'before') {
      // The old transaction already staged both the effect and its receipt.
      const [, stopped] = await Promise.all([current.activate(), old.stop()]);
      expect(stopped.commits).toEqual(['once']);
    } else {
      // Publication wins while an old host callback is still in progress.
      await current.activate();
      expect((await old.stop()).commits).toEqual([]);
      const unresolved = await current.read(job, owner);
      expect(unresolved.items).toEqual([]);
      expect(unresolved.mutationJob).toMatchObject({ committed: 0, processed: 0, results: [] });
    }
    await current.work();
    await waitFor(current, job, { status: 'SUCCEEDED', committed: 1 }, owner);
    expect((await current.stop()).commits).toEqual(stage === 'before' ? [] : ['once']);
    const { items, mutationJob } = await current.read(job, owner);
    expect(items).toHaveLength(1);
    expect(mutationJob.results).toEqual([result(0, items[0].id)]);
  }), 40000);

  it.skipIf(!uri)('rejects expired settlement even before a competing renewed worker reclaims the row', () => cluster(engine, async start => {
    const old = await start({ generation: 1 });
    await old.activate();
    const job = await old.submit(['once']);
    await old.work('saved', 500);
    await delay(600);
    expect((await old.stop()).commits).toEqual([]);
    expect(await old.read(job)).toMatchObject({ items: [], mutationJob: { processed: 0, committed: 0 } });
    const current = await start({ generation: 3 });
    await current.activate();
    await current.work();
    await waitFor(current, job, { status: 'SUCCEEDED', committed: 1 });
    expect((await current.stop()).commits).toEqual(['once']);
    expect((await current.read(job)).items).toHaveLength(1);
  }), 40000);

  it.skipIf(!uri)('keeps a polling node that missed publication from claiming current work', () => cluster(engine, async start => {
    const old = await start({ generation: 1 });
    const current = await start({ generation: 2 });
    await old.activate();
    const sentinel = await old.submit(['original']);
    await old.work();
    await waitFor(old, sentinel, { status: 'SUCCEEDED' });
    await current.activate();
    const job = await current.submit(['current']);
    // Only the old node polls during this interval, at 25 ms per poll.
    await delay(200);
    expect((await old.stop()).commits).toEqual(['original']);
    expect((await current.read(job)).mutationJob).toMatchObject({ status: 'PENDING', processed: 0 });
    await current.work();
    await waitFor(current, job, { status: 'SUCCEEDED' });
    expect((await current.stop()).commits).toEqual(['current']);
    expect((await current.read(sentinel)).mutationJob).toMatchObject({ status: 'SUCCEEDED', committed: 1 });
  }), 40000);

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

  it.skipIf(!uri).each([
    ['before', false], ['after', false], ['before', true], ['after', true],
  ])('recovers without duplication after SIGKILL %s commit (renewal %s)', (boundary, renewal) => cluster(engine, async start => {
    const original = renewal ? { generation: 1 } : undefined;
    const writer = await start(original);
    const host = await start(original);
    if (renewal) await host.activate();
    const key = randomUUID();
    const job = await host.submit(['once'], key);
    const { mongoSession, held } = await writer.work(boundary, 1000);
    expect(held).toBe('once');
    expect(await writer.kill()).toEqual([null, 'SIGKILL']);
    const count = boundary === 'before' ? 0 : 1;
    try {
      const snapshot = await host.read(job);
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
    if (renewal) await host.kill();
    const survivor = renewal ? await start({ generation: 3 }) : host;
    if (renewal) await survivor.activate();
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
