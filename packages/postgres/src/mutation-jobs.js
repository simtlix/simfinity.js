import { SimfinityError } from '@simtlix/simfinity-core';
import { qualified } from './schema/sql.js';

export const MUTATION_JOBS_TABLE = '__simfinity_mutation_jobs';

// The UUID primary key selects at most one receipt. Compare the full key as JSONB
// so neither the database's default collation nor UUID normalization aliases owners.
export const compileMutationJob = (database, operation) => {
  const table = qualified(database.schema, MUTATION_JOBS_TABLE);
  const { kind, job, expectedStatus } = operation;
  const { jobId, namespace, actorId, workspaceId, tenantId } = kind === 'get' ? operation.key : job;
  const key = {
    jobId, namespace, actorId, workspaceId, ...(tenantId !== undefined && { tenantId }),
    ...(kind !== 'get' && { runId: job.runId }), ...(kind === 'replace' && { status: expectedStatus }),
  };
  // JSON.stringify omits undefined properties, which would broaden a containment test.
  if (Object.values(key).some((value) => typeof value !== 'string' || !value)) {
    throw new SimfinityError('Incomplete mutation job condition', 'INVALID_RECORD_OPERATION', 500);
  }
  if (kind === 'create') return {
    text: `INSERT INTO ${table} (id, job) VALUES ($1::uuid, $2::jsonb) ON CONFLICT (id) DO NOTHING RETURNING 1`,
    values: [job.jobId, JSON.stringify(job)],
  };
  // Containment alone lets an unpartitioned key match a tenant-owned job.
  const condition = 'id = $1::uuid AND job @> $2::jsonb AND (job ? \'tenantId\') = ($2::jsonb ? \'tenantId\')';
  if (kind === 'get') return {
    text: `SELECT job FROM ${table} WHERE ${condition}`,
    values: [jobId, JSON.stringify(key)],
  };
  if (kind === 'replace') return {
    text: `UPDATE ${table} SET job = $3::jsonb WHERE ${condition} RETURNING 1`,
    values: [jobId, JSON.stringify(key), JSON.stringify(job)],
  };
  throw new SimfinityError('Unknown mutation job operation', 'INVALID_RECORD_OPERATION', 500);
};
