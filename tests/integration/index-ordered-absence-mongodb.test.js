import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import mongoose from 'mongoose';
import { registerAbsenceDirectory } from '../fixtures/absence-directory.js';

const uri = process.env.SIMFINITY_MONGODB_URI;
const id = (n) => new mongoose.Types.ObjectId(n.toString(16).padStart(24, '0'));
const ordered = (direction = 'ASC') => [{ field: 'label', order: direction }, { field: 'id', order: direction }];
const input = (terms = ordered(), page = 1, count = true) => ({
  AND: [{ NONE: [{ path: 'children', conditions: [{ field: 'label', operator: 'EQ', value: 'hit' }] }] }],
  sort: { terms }, pagination: { page, size: 3, count },
});

describe.skipIf(!uri)('indexed absence with real MongoDB parent collections', () => {
  const database = 'indexed_absence_' + randomUUID().replaceAll('-', '');
  let db;
  let owned = false;
  const commands = [];
  const monitor = ({ commandName, command }) => {
    if (commandName === 'explain' || commandName === 'aggregate') commands.push(command);
  };

  beforeAll(async () => {
    db = await mongoose.createConnection(uri, { dbName: database, monitorCommands: true }).asPromise();
    await db.db.createCollection('fixtureOwnership');
    await db.db.collection('fixtureOwnership').insertOne({ _id: database });
    owned = true;
    db.getClient().on('commandStarted', monitor);
  });
  afterAll(async () => {
    if (!db) return;
    try {
      db.getClient().off('commandStarted', monitor);
      if (owned && await db.db.collection('fixtureOwnership').findOne({ _id: database })) await db.dropDatabase();
    } finally {
      await db.close();
    }
  });

  async function fixture(prefix, { stringId = false, hook, collation } = {}) {
    const key = stringId ? String : mongoose.Schema.Types.ObjectId;
    const keyFor = stringId ? (n) => 'key' + String(n).padStart(4, '0') : id;
    const schema = new mongoose.Schema({ _id: key, label: String, visible: Boolean }, { autoCreate: false });
    if (hook) schema.pre('aggregate', hook);
    const Parent = db.model(prefix + 'Parent', schema);
    const Child = db.model(prefix + 'Child', new mongoose.Schema({ parent: key, label: String, visible: Boolean }));
    await db.db.createCollection(Parent.collection.name, collation ? { collation } : {});
    await Parent.collection.createIndex({ visible: 1, label: 1, _id: 1 });
    await Child.collection.createIndex({ parent: 1, visible: 1, label: 1 });
    const fast = registerAbsenceDirectory(Parent, Child, true);
    const plain = registerAbsenceDirectory(Parent, Child, false);
    const labels = ['b', null, undefined, 'a', 'A', 'B', 'hidden parent', 'aa', 'aA'];
    const rows = Array.from({ length: 300 }, (_, i) => {
      const label = i < labels.length ? labels[i] : 'zz' + i;
      return { _id: keyFor(i + 1), visible: i !== 6, ...(label !== undefined && { label }) };
    });
    await Parent.collection.insertMany(rows);
    await Child.collection.insertMany([{ parent: keyFor(8), label: 'hit', visible: true },
      { parent: keyFor(9), label: 'hit', visible: false }]);
    return { fast, plain, Parent, keyFor };
  }

  function assertPlan(Parent, early, count) {
    const aggregates = commands.filter((cmd) => cmd.aggregate === Parent.collection.name);
    const explains = commands.filter((cmd) => cmd.explain?.aggregate === Parent.collection.name);
    expect(explains).toHaveLength(early ? 1 : 0);
    if (early) expect(explains[0].verbosity).toBe('queryPlanner');
    expect(aggregates).toHaveLength(count ? 2 : 1);
    const data = aggregates.find((cmd) => cmd.pipeline.some((stage) => stage.$sort));
    const positions = ['$lookup', '$sort', '$limit'].map((op) => data.pipeline.findIndex((stage) => op in stage));
    expect(positions[0]).toBeGreaterThanOrEqual(0);
    expect(positions[1] < positions[0]).toBe(early);
    expect(positions[2]).toBeGreaterThan(positions[0]);
    if (count) expect(aggregates.find((cmd) => cmd.pipeline.some((stage) => stage.$count)).pipeline[0]).toHaveProperty('$lookup');
    return data;
  }

  test('default collection collation streams ascending and reverse index scans across null, missing and tied labels', async () => {
    const { fast, plain, Parent } = await fixture('Localized', { collation: { locale: 'en', strength: 2 } });
    const expected = [2, 3, 4, 5, 9, 1].map((n) => String(id(n)));
    for (const direction of ['ASC', 'DESC']) {
      const ids = [];
      for (const page of direction === 'ASC' ? [1, 2] : [99, 100]) {
        const args = input(ordered(direction), page);
        commands.length = 0;
        const reference = await plain.list(args);
        assertPlan(Parent, false, true);
        commands.length = 0;
        expect(await fast.list(args)).toEqual(reference);
        const data = assertPlan(Parent, true, true);
        expect(data.pipeline[0].$sort).toEqual({ label: direction === 'ASC' ? 1 : -1, _id: direction === 'ASC' ? 1 : -1 });
        expect(reference.count).toBe(298);
        ids.push(...reference.ids);
      }
      if (direction === 'ASC') expect(ids).toEqual(expected);
      else expect(ids).toEqual([5, 4, 3, 2].map((n) => String(id(n))));
    }
  });

  test.each([['String identifier', true, ordered()], ['no identifier tie-breaker', false, ordered().slice(0, 1)]])(
    '%s keeps the ordinary aggregate even with a compatible index', async (_name, stringId, terms) => {
      const { fast, plain, Parent } = await fixture(stringId ? 'StringKey' : 'Ties', { stringId });
      const args = input(terms);
      const reference = await plain.list(args);
      commands.length = 0;
      expect(await fast.list(args)).toEqual(reference);
      assertPlan(Parent, false, true);
    });

  test('parent aggregate middleware runs exactly once per operation', async () => {
    let calls = 0;
    const { fast, plain, Parent } = await fixture('Middleware', { hook() {
      calls++;
      this.pipeline().push({ $match: {} });
    } });
    const reference = await plain.list(input());
    calls = 0;
    commands.length = 0;
    expect(await fast.list(input())).toEqual(reference);
    assertPlan(Parent, false, true);
    expect(calls).toBe(2);
  });

  test('an explicit session stays on the ordinary data and count commands', async () => {
    const { fast, plain, Parent } = await fixture('Session');
    const session = await db.startSession();
    try {
      // Call the adapter entry points that receive an explicit session. Include the parent filter.
      const args = { ...input(), visible: { value: true } };
      const reference = await plain.adapter.find(Parent, plain.parentType, structuredClone(args), session);
      const total = await plain.adapter.count(Parent, plain.parentType, structuredClone(args), session);
      commands.length = 0;
      const data = await fast.adapter.find(Parent, fast.parentType, structuredClone(args), session);
      expect(data.map((row) => row._id)).toEqual(reference.map((row) => row._id));
      expect(await fast.adapter.count(Parent, fast.parentType, structuredClone(args), session)).toBe(total);
      assertPlan(Parent, false, true);
      for (const cmd of commands) expect(cmd.lsid).toEqual(session.id);
    } finally {
      await session.endSession();
    }
  });

  test('an ambient transaction uses the ordinary generated read with its pending parent', async () => {
    const { fast, Parent } = await fixture('Ambient');
    const pending = { _id: id(999), visible: true, label: '' };
    const previous = mongoose.get('transactionAsyncLocalStorage');
    mongoose.set('transactionAsyncLocalStorage', true);
    try {
      await db.transaction(async (session) => {
        await Parent.collection.insertOne(pending, { session });
        commands.length = 0;
        const result = await fast.list(input(ordered(), 1, false));
        const data = assertPlan(Parent, false, false);
        expect(data.autocommit).toBe(false);
        expect(data.lsid).toEqual(session.id);
        expect(result.ids).toContain(String(pending._id));
        await session.abortTransaction();
      });
      expect(await Parent.collection.findOne({ _id: pending._id })).toBeNull();
    } finally {
      mongoose.set('transactionAsyncLocalStorage', previous ?? false);
    }
  });
});
