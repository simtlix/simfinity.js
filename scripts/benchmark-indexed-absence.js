import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import mongoose from 'mongoose';
import { registerAbsenceDirectory } from '../tests/fixtures/absence-directory.js';

// Run against a disposable loopback replica set. Both plans read the same generated models.
const uri = new URL(process.env.SIMFINITY_MONGODB_URI);
assert.ok(uri.protocol === 'mongodb:' && ['127.0.0.1', 'localhost', '[::1]'].includes(uri.hostname) && uri.searchParams.has('replicaSet'));
const database = 'absence_bench_' + randomUUID().replaceAll('-', '');
const db = await mongoose.createConnection(uri.href, { dbName: database, monitorCommands: true }).asPromise();
const parents = 50000;
const perParent = 20;
const median = (samples) => {
  const sorted = [...samples].sort((a, b) => a - b);
  return (sorted[4] + sorted[5]) / 2;
};
const id = (n) => new mongoose.Types.ObjectId(n.toString(16).padStart(24, '0'));
let owned = false;
try {
  assert.ok((await db.db.admin().command({ hello: 1 })).setName);
  await db.db.createCollection('fixtureOwnership');
  await db.db.collection('fixtureOwnership').insertOne({ _id: database });
  owned = true;
  const Parent = db.model('BenchEntry', new mongoose.Schema({ label: String, visible: Boolean }));
  const Child = db.model('BenchAttribute', new mongoose.Schema({ parent: mongoose.Schema.Types.ObjectId, label: String, visible: Boolean }));
  await Parent.collection.createIndex({ visible: 1, label: 1, _id: 1 });
  await Child.collection.createIndex({ parent: 1, visible: 1, label: 1 });
  for (let offset = 0; offset < parents; offset += 1000) {
    const entries = Array.from({ length: 1000 }, (_, j) => ({
      _id: id(offset + j + 1), visible: (offset + j) % 3 !== 0,
      label: String(Math.floor((offset + j) / 7)).padStart(5, '0'),
    }));
    await Parent.collection.insertMany(entries);
    await Child.collection.insertMany(entries.flatMap((row, j) => Array.from({ length: perParent }, (_, k) => ({
      parent: row._id, label: k === 0 ? 'hit' : 'other', visible: k !== 0 || (offset + j) % 4 !== 0,
    }))));
  }

  const input = { AND: [{ NONE: [{ path: 'children', conditions: [{ field: 'label', operator: 'EQ', value: 'hit' }] }] }],
    sort: { terms: [{ field: 'label', order: 'ASC' }, { field: 'id', order: 'ASC' }] }, pagination: { page: 1, size: 25, count: false } };
  const expected = Array.from({ length: parents }, (_, i) => i).filter((i) => i % 3 !== 0 && i % 4 === 0);
  console.log(JSON.stringify({ parents, children: parents * perParent, pageSize: 25, samples: 10, node: process.version,
    mongoose: mongoose.version, mongo: (await db.db.admin().command({ buildInfo: 1 })).version }));
  for (const enabled of [false, true]) {
    const runtime = registerAbsenceDirectory(Parent, Child, enabled);
    const counted = await runtime.list({ ...input, pagination: { ...input.pagination, count: true } });
    assert.equal(counted.count, expected.length);
    const ids = expected.slice(0, 25).map((i) => String(id(i + 1)));
    assert.deepEqual(counted.ids, ids);
    let aggregate;
    const sample = { aggregate: 0, explain: 0 };
    const start = ({ command }) => { if (command.aggregate === Parent.collection.name) aggregate = command.pipeline; };
    const finish = ({ commandName, duration }) => { if (Object.hasOwn(sample, commandName)) sample[commandName] += duration; };
    const client = db.getClient();
    client.on('commandStarted', start).on('commandSucceeded', finish);
    const wall = [], data = [], planner = [];
    try {
      for (let index = 0; index <= 10; index++) {
        sample.aggregate = 0;
        sample.explain = 0;
        const before = performance.now();
        const result = await runtime.list(input);
        const elapsed = performance.now() - before;
        assert.deepEqual(result.ids, ids);
        if (index) { wall.push(elapsed); data.push(sample.aggregate); planner.push(sample.explain); }
      }
    } finally {
      client.off('commandStarted', start).off('commandSucceeded', finish);
    }
    const plan = await Parent.collection.aggregate(aggregate).explain('executionStats');
    const lookup = plan.stages.find((stage) => stage.$lookup);
    assert.equal(Object.keys(aggregate[0])[0], enabled ? '$sort' : '$lookup');
    console.log(JSON.stringify({ enabled, count: expected.length, medianWallMs: median(wall), maxWallMs: Math.max(...wall),
      medianAggregateDriverMs: median(data), medianExplainDriverMs: median(planner), serverExplainMs: plan.stages[0].$cursor.executionStats.executionTimeMillis,
      parentDocuments: plan.stages[0].$cursor.executionStats.totalDocsExamined, lookupParents: lookup.nReturned,
      lookupDocuments: lookup.totalDocsExamined, lookupKeys: lookup.totalKeysExamined, childIndexes: lookup.indexesUsed }));
  }
} finally {
  try {
    if (owned && await db.db.collection('fixtureOwnership').findOne({ _id: database })) await db.dropDatabase();
  } finally {
    await db.close();
  }
}
