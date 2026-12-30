import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import mongoose from 'mongoose';
import { createMongoAdapter } from '../../packages/mongodb/src/index.js';

const uri = process.env.SIMFINITY_MONGODB_URI;
const collection = '__simfinity_mutation_jobs';
const pending = () => ({
  jobId: randomUUID(), namespace: 'schedule', ownerKey: 'opaque',
  status: 'PENDING', runId: randomUUID(), operation: 'addbook', total: 1, committed: 0,
});

describe('MongoDB mutation job placement', () => {
  test('requires one unambiguous registered database and a dedicated collection', () => {
    const adapter = createMongoAdapter();
    const first = mongoose.createConnection();
    const second = mongoose.createConnection();
    const model = (db, name) => db.model(name, new mongoose.Schema({}, { autoCreate: false, autoIndex: false }), name);
    const books = model(first, 'Books');
    expect(() => adapter.mutationJobs([books])).not.toThrow();
    expect(() => adapter.mutationJobs([])).toThrow(/database/i);
    expect(() => adapter.mutationJobs([books, model(second, 'Log')])).toThrow(/database/i);
    expect(() => adapter.mutationJobs([books, model(first, collection)])).toThrow(/reserved/i);
  });
});

describe.skipIf(!uri)('MongoDB mutation job persistence', () => {
  let db;
  let Model;
  const adapter = createMongoAdapter();
  const store = () => adapter.mutationJobs([Model]);

  beforeAll(async () => {
    db = await mongoose.createConnection(uri, {
      dbName: `jobs_${randomUUID()}`, autoCreate: false, autoIndex: false, ignoreUndefined: true,
    }).asPromise();
    Model = db.model('Book', new mongoose.Schema({ title: String }));
    await Model.createCollection();
    expect(await db.db.listCollections({ name: collection }).toArray()).toEqual([]);
    // Owner comparison must remain exact even on a pre-provisioned collection with a non-simple default.
    await db.db.createCollection(collection, { collation: { locale: 'en', strength: 1 } });
  });

  test('a malformed owner or missing status cannot broaden the condition with ignoreUndefined enabled', async () => {
    const job = pending();
    await store().create(job);
    const invalid = { extensions: { code: 'INVALID_RECORD_OPERATION' } };
    for (const ownerKey of [undefined, null, '', { $ne: null }, '\ud800', '\udfff']) {
      await expect(store().create({ ...pending(), ownerKey })).rejects.toMatchObject(invalid);
      await expect(store().get({ ...job, ownerKey })).rejects.toMatchObject(invalid);
      await expect(store().replace({ ...job, ownerKey, status: 'RUNNING' }, 'PENDING')).rejects.toMatchObject(invalid);
    }
    await expect(store().replace({ ...job, runId: undefined }, 'PENDING')).rejects.toMatchObject(invalid);
    await expect(store().replace({ ...job, status: 'RUNNING' }, undefined)).rejects.toMatchObject(invalid);
    expect(await store().get(job)).toEqual(job);
  });

  afterAll(async () => {
    if (db) {
      await db.dropDatabase();
      await db.close();
    }
  });

  test('only a matching owner, namespace, job and prior state can read or move a persisted job', async () => {
    const job = pending();
    expect(await store().create(job)).toBe(true);
    expect(await store().create(job)).toBe(false);
    for (const field of ['ownerKey', 'namespace', 'jobId']) {
      const wrong = { ...job, [field]: field === 'jobId' ? randomUUID() : job[field].toUpperCase() };
      expect(await store().get(wrong)).toBeNull();
      expect(await store().replace({ ...wrong, status: 'RUNNING' }, 'PENDING')).toBe(false);
    }
    const running = { ...job, status: 'RUNNING' };
    expect(await store().replace(running, 'RUNNING')).toBe(false);
    expect(await store().get(job)).toEqual(job);
    const races = await Promise.all([store().replace(running, 'PENDING'), store().replace(running, 'PENDING')]);
    expect(races.sort()).toEqual([false, true]);
    expect(await store().get(job)).toEqual(running);
  });

  test('only one concurrent submission creates a job and a retry cannot replace it', async () => {
    const jobs = store();
    const job = pending();
    const contenders = Array.from({ length: 12 }, (_, index) => ({
      ...job, runId: randomUUID(), requestHash: String(index),
    }));
    const created = await Promise.all(contenders.map(candidate => jobs.create(candidate)));
    expect(created.filter(Boolean)).toHaveLength(1);
    const winner = contenders[created.indexOf(true)];
    expect(await jobs.get(winner)).toEqual(winner);
    expect(await jobs.replace({ ...winner, status: 'RUNNING', runId: randomUUID() }, 'PENDING')).toBe(false);
    const running = { ...winner, status: 'RUNNING' };
    expect(await jobs.replace(running, 'PENDING')).toBe(true);
    expect(await jobs.create(winner)).toBe(false);
    expect(await jobs.get(winner)).toEqual(running);
  });

  test('compares opaque owner keys exactly despite the collection collation', async () => {
    const jobs = store();
    const job = { ...pending(), ownerKey: 'é:$.\'🔑 ' };
    expect(await jobs.create(job)).toBe(true);
    for (const ownerKey of [job.ownerKey.normalize('NFD'), job.ownerKey.trim(), job.ownerKey.replace('é', 'e')]) {
      const other = { ...job, ownerKey };
      expect(await jobs.get(other)).toBeNull();
      expect(await jobs.replace({ ...other, status: 'RUNNING' }, 'PENDING')).toBe(false);
    }
    expect(await jobs.get(job)).toEqual(job);
    expect(await jobs.replace({ ...job, status: 'RUNNING' }, 'PENDING')).toBe(true);
  });

  test('the terminal status and the business operation share one commit, including on rollback', async () => {
    const job = { ...pending(), status: 'RUNNING' };
    const complete = { ...job, status: 'SUCCEEDED', committed: 1 };
    await store().create(job);
    const write = async (session) => {
      await Model.collection.insertOne({ title: job.jobId }, { session });
      expect(await store().replace(complete, 'RUNNING', session)).toBe(true);
      expect(await store().get(job)).toEqual(job);
    };
    await expect(adapter.withTransaction(undefined, async session => {
      await write(session);
      throw new Error('rollback');
    }, Model)).rejects.toThrow('rollback');
    expect(await store().get(job)).toEqual(job);
    expect(await Model.countDocuments({ title: job.jobId })).toBe(0);
    await adapter.withTransaction(undefined, write, Model);
    expect(await store().replace({ ...job, status: 'FAILED' }, 'RUNNING')).toBe(false);
    expect(await store().get(job)).toEqual(complete);
    expect(await Model.countDocuments({ title: job.jobId })).toBe(1);
  });

  test('a supplied session must not silently replace a job outside the transaction', async () => {
    const job = pending();
    await store().create(job);
    const session = await db.startSession();
    try {
      await expect(store().replace({ ...job, status: 'RUNNING' }, 'PENDING', session)).rejects.toMatchObject({
        extensions: { code: 'ACTIVE_TRANSACTION_REQUIRED' },
      });
    } finally {
      await session.endSession();
    }
    expect(await store().get(job)).toEqual(job);
  });
});
