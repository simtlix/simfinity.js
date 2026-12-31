import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { deserialize, serialize } from 'node:v8';
import { printSchema } from 'graphql';
import { requireNativeAuth } from './auth/native.js';
import SimfinityError from './errors/simfinity.error.js';

const invalid = detail => new SimfinityError(`Invalid distributed mutation configuration: ${detail}`, 'INVALID_SCHEMA_OPTIONS', 500);
const plain = value => value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const bounded = value => Number.isInteger(value) && value > 0 && value <= 2147483647;

export const readDistributedOptions = (value, bestEffort, validId) => {
  if (value === undefined) return;
  if (!bestEffort || !plain(value) || Reflect.ownKeys(value).some(k => !['revision', 'key'].includes(k))
    || !validId(value.revision) || !(value.key instanceof Uint8Array) || value.key.byteLength !== 32) {
    throw invalid('expected bestEffort, a revision and a 32-byte key');
  }
  return { key: Buffer.from(value.key), revision: value.revision };
};

// Each runtime owns only the workers for its own original schemas.
export const mutationWorkers = () => {
  const workers = new WeakMap();
  return {
    register(schema, start) { workers.set(schema, start); },
    start(schema, options = {}) {
      const start = workers.get(schema);
      if (!start) throw invalid('expected a distributed schema from this runtime');
      requireNativeAuth(schema);
      if (!plain(options) || Reflect.ownKeys(options).some(k => !['pollMs', 'leaseMs'].includes(k))) throw invalid('unknown worker option');
      const { pollMs = 500, leaseMs = 60000 } = options;
      if (!bounded(pollMs) || !bounded(leaseMs) || pollMs < 10) throw invalid('expected pollMs >= 10 and a positive leaseMs');
      return start(pollMs, leaseMs);
    },
  };
};

// Serialize only the bounded, already coerced operation input and submission metadata.
// Authentication of the entire envelope precedes deserialization. No request context is captured.
const binding = job => Buffer.from(JSON.stringify([
  job.batchScope, job.namespace, job.ownerKey, job.jobId, job.runId, job.operation, job.children,
]));
const seal = (key, job, request) => {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(binding(job));
  const bytes = serialize(request);
  if (bytes.length > 4 * 1024 * 1024) throw new SimfinityError('Distributed request exceeds 4 MiB', 'INVALID_INPUT', 400);
  return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]).toString('base64');
};
const open = (key, job) => {
  const bytes = Buffer.from(job.payload, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(binding(job));
  decipher.setAuthTag(bytes.subarray(-16));
  return deserialize(Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]));
};

const keyOf = ({ namespace, ownerKey }, jobId) => ({ namespace, ownerKey, jobId });
const unavailable = () => { throw new Error('Inconsistent distributed receipt'); };

// One immutable parent, one separately fenced receipt per operation. Progress is a
// projection of the committed rows. There is no shared counter or finalizer to lose.
export const distributedMutations = ({ store, adapter, model, options, alert, capacity }) => {
  if (typeof store.claim !== 'function' || typeof store.getMany !== 'function') throw invalid('adapter lacks transactional claims');
  const { key, revision, variantRevision } = options.distributed;
  let scope;
  let running = false;
  let reserving = false;
  const prepare = (pending, request) => {
    const { runId, namespace, ownerKey, createdAt, operation, total, jobId } = pending;
    const children = Array.from({ length: total }, () => randomUUID());
    const job = { ...pending, children, batchScope: scope };
    job.payload = seal(key, job, request);
    return () => adapter.withTransaction(null, async session => {
      if (!await store.create(job, session)) return false;
      for (const [operationIndex, id] of children.entries()) {
        if (!await store.create({
          namespace, ownerKey, jobId: id, runId, operation, createdAt, status: 'PENDING',
          total: 1, committed: 0, parentId: jobId, operationIndex, workScope: scope, readyAt: 0,
        }, session)) unavailable();
      }
      return true;
    }, model);
  };
  const read = async job => {
    if (job.batchScope !== scope) return null;
    const rows = await store.getMany(job.children.map(id => keyOf(job, id)));
    const byId = new Map(rows.map(row => [row.jobId, row]));
    const results = [];
    let started = false;
    let finishedAt;
    for (const [index, id] of job.children.entries()) {
      const row = byId.get(id);
      if (row?.parentId !== job.jobId || row.runId !== job.runId || row.operationIndex !== index
        || row.namespace !== job.namespace || row.ownerKey !== job.ownerKey) unavailable();
      if (row.status === 'PENDING') {
        if (row.deferrals) started = true;
        continue;
      }
      started = true;
      if (row.status.startsWith('RUNNING:')) continue;
      const outcome = row.results?.[0];
      if (!['SUCCEEDED', 'FAILED'].includes(row.status) || outcome?.operationIndex !== index || !row.finishedAt) unavailable();
      results.push(outcome);
      if (!finishedAt || finishedAt < row.finishedAt) finishedAt = row.finishedAt;
    }
    const done = results.length === job.total;
    const failed = results.filter(item => item.errorCode).length;
    const status = done ? (failed === 0 ? 'SUCCEEDED' : failed === results.length ? 'FAILED' : 'PARTIAL')
      : started ? 'RUNNING' : 'PENDING';
    return { ...job, status, results, committed: results.filter(item => item.committed).length, finishedAt: done ? finishedAt : null };
  };

  const bind = (schema, execute) => {
    // Two original schemas can print identically and enforce different grants.
    scope = createHmac('sha256', key).update(JSON.stringify([
      'simfinity-distributed-v1', options.namespace, revision, variantRevision, printSchema(schema),
    ])).digest('hex');
    const work = async leaseMs => {
      const token = 'RUNNING:' + randomUUID();
      let row;
      // An in-flight claim occupies one local slot until execution takes
      // over. An empty poll must not trigger onActiveChange.
      reserving = true;
      try {
        row = await store.claim(scope, leaseMs, token);
        if (!row) return false;
        const claimedAt = performance.now();
        const job = await store.get(keyOf(row, row.parentId));
        if (row.status !== token || row.workScope !== scope || job?.batchScope !== scope || job.runId !== row.runId
          || job.children[row.operationIndex] !== row.jobId || job.ownerKey !== row.ownerKey || job.namespace !== options.namespace
          || job.jobId !== row.parentId || row.operation !== job.operation) unavailable();
        const request = open(key, job);
        const { readyAt, deferrals = 0 } = row;
        let pause = false;
        const defer = async unavailable => {
          if (deferrals >= 10) return false;
          // Anchor the delay to the store's lease clock, even on skewed hosts.
          // Losing this CAS also ends our attempt. Only the new owner can settle.
          const elapsed = Math.trunc(performance.now() - claimedAt);
          const delay = Math.min(30000, 250 * 2 ** deferrals);
          await store.replace({
            ...row, status: 'PENDING', workScope: scope, deferrals: deferrals + 1,
            readyAt: readyAt - leaseMs + elapsed + delay,
          }, token);
          pause = unavailable;
          return true;
        };
        // Terminal rows no longer qualify for polling. The current status
        // remains the fence until replacement inside the business transaction.
        delete row.readyAt;
        delete row.workScope;
        reserving = false;
        await execute(row, request, defer);
        return !pause;
      } catch {
        alert(row);
        return false;
      } finally { reserving = false; }
    };
    return (pollMs, leaseMs) => {
      if (running) throw invalid('a worker is already running for this schema');
      running = true;
      let stopping = false;
      let timer;
      let wake;
      const drained = (async () => {
        try {
          while (!stopping) {
            if (capacity() && await work(leaseMs)) continue;
            if (!stopping) await new Promise(resolve => {
              wake = resolve;
              timer = setTimeout(resolve, pollMs);
              timer.unref();
            });
          }
        } finally { running = false; }
      })();
      return () => {
        stopping = true;
        clearTimeout(timer);
        wake?.();
        return drained;
      };
    };
  };
  return { prepare, read, bind, get scope() { return scope; }, get reserving() { return reserving; } };
};
