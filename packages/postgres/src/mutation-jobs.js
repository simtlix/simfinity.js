import { SimfinityError } from '@simtlix/simfinity-core';
import { qualified } from './schema/sql.js';

export const MUTATION_JOBS_TABLE = '__simfinity_mutation_jobs';
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const jobIdPattern = new RegExp(`^${uuid}$`);
const running = new RegExp(`^RUNNING:${uuid}$`);
const invalid = () => { throw new SimfinityError('Incomplete mutation job condition', 'INVALID_RECORD_OPERATION', 500); };
const missing = value => typeof value !== 'string' || !value || /[\uD800-\uDFFF]/u.test(value);

const claim = (table, { scope, leaseMs, status }) => {
  if (missing(scope) || !/^[a-f0-9]{64}$/.test(scope) || missing(status) || !running.test(status)
    || !Number.isSafeInteger(leaseMs) || leaseMs <= 0 || leaseMs > 2147483647) invalid();
  // The server clock establishes both eligibility and expiry. The row lock
  // lets other contenders immediately claim a different operation.
  return {
    text: `WITH due AS (
      SELECT id FROM ${table}
      WHERE job ? 'workScope' AND (job->>'workScope') COLLATE "C" = $1
        AND ((job->>'status') COLLATE "C" = 'PENDING' OR (job->>'status') COLLATE "C" ~ $2)
        AND (job->>'readyAt')::bigint BETWEEN 0 AND floor(extract(epoch FROM statement_timestamp()) * 1000)::bigint
      ORDER BY (job->>'createdAt') COLLATE "C", id LIMIT 1 FOR UPDATE SKIP LOCKED
    )
    UPDATE ${table} AS jobs SET job = jobs.job || jsonb_build_object(
      'status', $3::text, 'readyAt', floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint + $4::bigint
    ) FROM due WHERE jobs.id = due.id RETURNING jobs.job`,
    values: [scope, running.source, status, leaseMs],
  };
};

const getMany = (table, keys) => {
  if (!Array.isArray(keys) || !keys.length) invalid();
  const { namespace, ownerKey } = keys[0] ?? {};
  if (missing(namespace) || missing(ownerKey)) invalid();
  const ids = Array.from(keys, key => {
    if (key?.ownerKey !== ownerKey || key.namespace !== namespace || missing(key.jobId) || !jobIdPattern.test(key.jobId)) invalid();
    return key.jobId;
  });
  return {
    text: `SELECT job FROM ${table} WHERE id = ANY($1::uuid[])
      AND job @> $2::jsonb AND (job->>'jobId') COLLATE "C" = id::text`,
    values: [ids, JSON.stringify({ namespace, ownerKey })],
  };
};

// The UUID primary key selects at most one receipt. Compare the full key as JSONB
// so neither the database's default collation nor UUID normalization aliases owners.
export const compileMutationJob = (database, operation) => {
  const table = qualified(database.schema, MUTATION_JOBS_TABLE);
  const { kind, job, expectedStatus } = operation;
  if (kind === 'claim') return claim(table, operation);
  if (kind === 'getMany') return getMany(table, operation.keys);
  const { jobId, namespace, ownerKey } = kind === 'get' ? operation.key : job;
  const key = {
    jobId, namespace, ownerKey,
    ...(kind !== 'get' && { runId: job.runId }), ...(kind === 'replace' && { status: expectedStatus }),
  };
  // JSON.stringify omits undefined properties, which would broaden a containment test.
  if (Object.values(key).some(missing)) invalid();
  if (kind === 'create') return {
    text: `INSERT INTO ${table} (id, job) VALUES ($1::uuid, $2::jsonb) ON CONFLICT (id) DO NOTHING RETURNING 1`,
    values: [job.jobId, JSON.stringify(job)],
  };
  const condition = 'id = $1::uuid AND job @> $2::jsonb';
  if (kind === 'get') return {
    text: `SELECT job FROM ${table} WHERE ${condition}`,
    values: [jobId, JSON.stringify(key)],
  };
  if (kind === 'replace') {
    if (operation.requireLease !== undefined && (operation.requireLease !== true || !running.test(expectedStatus))) invalid();
    const lease = operation.requireLease ? ` AND jsonb_typeof(job->'readyAt') = 'number'
      AND (job->>'readyAt')::bigint > floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint` : '';
    return {
      text: `UPDATE ${table} SET job = $3::jsonb WHERE ${condition}${lease} RETURNING 1`,
      values: [jobId, JSON.stringify(key), JSON.stringify(job)],
    };
  }
  throw new SimfinityError('Unknown mutation job operation', 'INVALID_RECORD_OPERATION', 500);
};
compileMutationJob.supportsClaims = true;
compileMutationJob.supportsRenewal = true;
