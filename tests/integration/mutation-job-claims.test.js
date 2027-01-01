import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { GraphQLID, GraphQLObjectType } from 'graphql';
import mongoose from 'mongoose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongoAdapter } from '@simtlix/simfinity-js';
import { createSQLAdapter } from '../../packages/sql/src/adapter.js';
import { postgresPlugin } from '../../packages/postgres/src/index.js';

const token = () => `RUNNING:${randomUUID()}`;
const scope = () => randomUUID().replaceAll('-', '').repeat(2);
const pending = workScope => ({
  jobId: randomUUID(), namespace: 'test', ownerKey: 'é', runId: randomUUID(),
  operation: 'addbook', createdAt: new Date().toISOString(), total: 1, committed: 0, status: 'PENDING', workScope, readyAt: 0,
});

describe.each([['mongodb', process.env.SIMFINITY_MONGODB_URI], ['postgres', process.env.SIMFINITY_POSTGRES_URI]])(
  'mutation job claims on %s', (engine, uri) => {
    const schema = `claims_${randomUUID().replaceAll('-', '')}`;
    let jobs;
    let transaction;
    let db;
    let pool;

    beforeAll(async () => {
      if (!uri) return;
      let adapter;
      let model;
      if (engine === 'mongodb') {
        db = await mongoose.createConnection(uri, { dbName: schema, ignoreUndefined: true, monitorCommands: true }).asPromise();
        await db.db.createCollection('__simfinity_mutation_jobs', { collation: { locale: 'en', strength: 1 } });
        await db.db.collection('__simfinity_mutation_jobs').createIndex({ workScope: 1, createdAt: 1, _id: 1 }, {
          partialFilterExpression: { workScope: { $exists: true } }, collation: { locale: 'simple' },
        });
        adapter = createMongoAdapter();
        model = db.model('Book', new mongoose.Schema({ title: String }));
      } else {
        pool = new pg.Pool({ connectionString: uri });
        const gqltype = new GraphQLObjectType({ name: 'Book', fields: { id: { type: GraphQLID } } });
        adapter = createSQLAdapter(postgresPlugin({ pool, schema }));
        adapter.prepare([{ gqltype }], { mutationJobs: true });
        model = adapter.createModel(gqltype);
        await adapter.initialize();
        await pool.query(`CREATE INDEX simfinity_due_jobs ON "${schema}"."__simfinity_mutation_jobs"
          (((job->>'workScope') COLLATE "C"), ((job->>'createdAt') COLLATE "C"), id) WHERE job ? 'workScope'`);
        await adapter.initialize({ mode: 'validate' });
      }
      transaction = body => adapter.withTransaction(null, body, model);
      jobs = adapter.mutationJobs([model]);
    });

    afterAll(async () => {
      if (pool) {
        try { await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); } finally { await pool.end(); }
      }
      if (db) {
        try { await db.dropDatabase(); } finally { await db.close(); }
      }
    });

    it.skipIf(!uri || engine !== 'mongodb')('uses majority reads for distributed outcomes without changing ordinary reads', async () => {
      const reads = [];
      const record = ({ command }) => {
        if (command.find === '__simfinity_mutation_jobs') reads.push(command.readConcern?.level);
      };
      db.getClient().on('commandStarted', record);
      try {
        const job = pending(scope());
        await jobs.getMany([job]);
        await jobs.get(job);
        expect(reads).toEqual(['majority', db.getClient().options.readConcern?.level]);
      } finally {
        db.getClient().off('commandStarted', record);
      }
    });

    it.skipIf(!uri)('enqueues all records in the supplied transaction and rolls them back together', async () => {
      const workScope = scope();
      const items = [pending(workScope), pending(workScope)];
      const write = async session => {
        for (const job of items) expect(await jobs.create(job, session)).toBe(true);
        expect(await jobs.get(items[0])).toBeNull();
      };
      await expect(transaction(async session => {
        await write(session);
        throw new Error('rollback');
      })).rejects.toThrow('rollback');
      expect(await jobs.getMany(items)).toEqual([]);
      await transaction(write);
      expect(await jobs.getMany(items)).toEqual(expect.arrayContaining(items));
      expect(await jobs.getMany(items.map(job => ({ ...job, ownerKey: 'e' })))).toEqual([]);
      expect(await jobs.getMany(items.map(job => ({ ...job, namespace: 'TEST' })))).toEqual([]);
    });

    it.skipIf(!uri)('can claim different operations of one submission in parallel', async () => {
      const workScope = scope();
      const runId = randomUUID();
      const items = Array.from({ length: 6 }, (_, operationIndex) => ({ ...pending(workScope), runId, operationIndex }));
      await transaction(async session => {
        for (const item of items) await jobs.create(item, session);
      });
      const taken = await Promise.all(items.map(() => jobs.claim(workScope, 30000, token())));
      expect(taken.map(job => job.operationIndex).sort()).toEqual([0, 1, 2, 3, 4, 5]);
      expect(await jobs.getMany(items)).toEqual(expect.arrayContaining(taken));
      expect(await jobs.claim(workScope, 30000, token())).toBeNull();
    });

    it.skipIf(!uri)('rolls a claim back with the transaction that rejects a stale generation', async () => {
      const job = pending(scope());
      await jobs.create(job);
      await expect(transaction(async session => {
        const claim = await jobs.claim(job.workScope, 30000, token(), session);
        expect(claim.jobId).toBe(job.jobId);
        throw new Error('stale generation');
      })).rejects.toThrow('stale generation');
      expect(await jobs.get(job)).toEqual(job);
      const claim = await transaction(session => jobs.claim(job.workScope, 30000, token(), session));
      expect(await jobs.get(job)).toEqual(claim);
      expect(jobs.supportsRenewal).toBe(true);
    });

    it.skipIf(!uri)('checks the stored lease at settlement even before another worker reclaims the operation', async () => {
      const job = pending(scope());
      await jobs.create(job);
      const done = { ...job, status: 'SUCCEEDED', committed: 1 };
      delete done.workScope;
      delete done.readyAt;
      const settle = (status, session) => jobs.replace(done, status, session, { requireLease: true });
      const expired = await transaction(async session => {
        const claim = await jobs.claim(job.workScope, 1, token(), session);
        // Expiry is relative to settlement, even if the transaction began before the claim.
        await delay(10);
        expect(await settle(claim.status, session)).toBe(false);
        return claim;
      });
      expect(await jobs.get(job)).toEqual(expired);
      const current = await jobs.claim(job.workScope, 30000, token());
      expect(await transaction(session => settle(expired.status, session))).toBe(false);
      await expect(transaction(async session => {
        expect(await settle(current.status, session)).toBe(true);
        throw new Error('rollback');
      })).rejects.toThrow('rollback');
      expect(await jobs.get(job)).toEqual(current);
      expect(await transaction(session => settle(current.status, session))).toBe(true);
      expect(await jobs.get(job)).toEqual(done);
    });

    it.skipIf(!uri)('requires a live session and running token for lease-guarded replacement', async () => {
      const job = pending(scope());
      await jobs.create(job);
      const requireLease = { requireLease: true };
      const closed = await transaction(async session => session);
      await expect(jobs.claim(job.workScope, 30000, token(), closed)).rejects.toThrow();
      await expect(transaction(session => jobs.replace(job, 'PENDING', session, requireLease)))
        .rejects.toMatchObject({ extensions: { code: 'INVALID_RECORD_OPERATION' } });
      const claim = await jobs.claim(job.workScope, 30000, token());
      await expect(jobs.replace(job, claim.status, undefined, requireLease))
        .rejects.toMatchObject({ extensions: { code: 'INVALID_RECORD_OPERATION' } });
      await expect(jobs.replace(job, claim.status, closed, requireLease)).rejects.toThrow();
      expect(await jobs.get(job)).toEqual(claim);
    });

    it.skipIf(!uri)('new pending work cannot starve an older expired lease, with ties broken by ID', async () => {
      const workScope = scope();
      const expired = { ...pending(workScope), createdAt: '2026-01-01T00:00:00.000Z', status: token(), readyAt: 1 };
      await jobs.create(expired);
      const newer = { ...pending(workScope), createdAt: '2026-01-01T00:00:00.001Z' };
      const ids = [randomUUID(), randomUUID()].sort();
      for (const jobId of [...ids].reverse()) await jobs.create({ ...newer, jobId });
      for (const expected of [expired.jobId, ...ids]) {
        await jobs.create({ ...pending(workScope), createdAt: '2026-01-01T00:00:00.002Z' });
        expect((await jobs.claim(workScope, 30000, token())).jobId).toBe(expected);
      }
    });

    it.skipIf(!uri)('claims once across contenders, then fences a stale commit after lease expiry', async () => {
      const workScope = scope();
      const job = pending(workScope);
      const hidden = pending(scope());
      const terminal = { ...pending(workScope), status: 'FAILED' };
      for (const item of [hidden, terminal, job]) await jobs.create(item);
      const first = await jobs.claim(workScope, 1, token());
      expect(first).toMatchObject({ jobId: job.jobId });
      await delay(10);
      const tokens = Array.from({ length: 12 }, token);
      const winners = await Promise.all(tokens.map(status => jobs.claim(workScope, 30000, status)));
      const taken = winners.findIndex(Boolean);
      expect(winners.filter(Boolean)).toHaveLength(1);
      const current = winners[taken];
      expect(current).toEqual({ ...job, status: tokens[taken], readyAt: expect.any(Number) });
      expect(current.readyAt).toBeGreaterThan(first.readyAt);
      const done = { ...job, status: 'SUCCEEDED', committed: 1 };
      delete done.workScope;
      delete done.readyAt;
      expect(await transaction(session => jobs.replace(done, first.status, session))).toBe(false);
      expect(await jobs.get(job)).toEqual(current);
      expect(await transaction(session => jobs.replace(done, current.status, session))).toBe(true);
      expect(await jobs.getMany([job])).toEqual([done]);
      expect(await jobs.claim(workScope, 30000, token())).toBeNull();
      expect(await jobs.get(hidden)).toEqual(hidden);
    });

    it.skipIf(!uri)('fails closed on incomplete, mixed or invalid claim and read conditions', async () => {
      const job = pending(scope());
      const invalid = { extensions: { code: 'INVALID_RECORD_OPERATION' } };
      for (const keys of [[], [job, null], [{ ...job, jobId: 'invalid' }], [job, { ...job, ownerKey: 'e' }], [job, { ...job, namespace: 'TEST' }]]) {
        await expect(jobs.getMany(keys)).rejects.toMatchObject(invalid);
      }
      await expect(jobs.claim(null, 100, token())).rejects.toMatchObject(invalid);
      await expect(jobs.claim(scope(), 0, token())).rejects.toMatchObject(invalid);
      await expect(jobs.claim(scope(), 100, 'SUCCEEDED')).rejects.toMatchObject(invalid);
    });
  },
);
