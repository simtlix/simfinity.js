import { randomUUID } from 'node:crypto';
import { GraphQLID, GraphQLObjectType, GraphQLString } from 'graphql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSQLAdapter } from '../../packages/sql/src/adapter.js';
import { postgresPlugin } from '../../packages/postgres/src/index.js';

const uri = process.env.SIMFINITY_POSTGRES_URI;
const schema = `jobs_${randomUUID().replaceAll('-', '')}`;
const key = { jobId: '7c4cd67b-4068-407d-a90f-2befb88cc793', namespace: 'app\'1', actorId: 'actor', workspaceId: 'space' };
const pending = { ...key, runId: randomUUID(), operation: 'addproduct', status: 'PENDING', total: 1, committed: 0 };
const active = { ...pending, status: 'RUNNING' };

describe.skipIf(!uri)('PostgreSQL native mutation jobs', () => {
  let pool;
  const setup = () => {
    const gqltype = new GraphQLObjectType({ name: 'Product', fields: { id: { type: GraphQLID }, label: { type: GraphQLString } } });
    const adapter = createSQLAdapter(postgresPlugin({ pool, schema }));
    adapter.prepare([{ gqltype }], { mutationJobs: true });
    const model = adapter.createModel(gqltype);
    return { adapter, model, jobs: adapter.mutationJobs([model]) };
  };
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: uri });
    const { adapter } = setup();
    await expect(adapter.initialize({ mode: 'validate' })).rejects.toMatchObject({ extensions: { code: 'SCHEMA_MISMATCH' } });
    await adapter.initialize();
  });
  afterAll(async () => {
    await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });

  it('persists ownership and uses a compare-and-set for every state change', async () => {
    const { adapter, jobs } = setup();
    await adapter.initialize({ mode: 'validate' });
    await jobs.create(pending);
    await expect(jobs.create(pending)).rejects.toMatchObject({ extensions: { code: 'DUPLICATE_KEY' } });
    for (const field of ['jobId', 'namespace', 'workspaceId', 'actorId']) {
      const other = { ...key, [field]: field === 'jobId' ? randomUUID() : key[field].toUpperCase() };
      expect(await jobs.get(other)).toBeNull();
      expect(await jobs.replace({ ...active, ...other }, 'PENDING')).toBe(false);
    }
    await expect(jobs.get({ ...key, actorId: undefined })).rejects.toMatchObject({ extensions: { code: 'INVALID_RECORD_OPERATION' } });
    await expect(jobs.replace(active, undefined)).rejects.toMatchObject({ extensions: { code: 'INVALID_RECORD_OPERATION' } });
    expect(await jobs.get({ ...key, jobId: key.jobId.toUpperCase() })).toBeNull();
    expect(await jobs.get(key)).toEqual(pending);
    expect((await Promise.all([jobs.replace(active, 'PENDING'), jobs.replace(active, 'PENDING')])).sort()).toEqual([false, true]);
    expect(await jobs.get(key)).toEqual(active);
  });

  it('commits status with the business write, or rolls both back', async () => {
    const { adapter, jobs, model } = setup();
    await adapter.initialize({ mode: 'validate' });
    const running = { ...active, jobId: randomUUID() };
    const success = { ...running, status: 'SUCCEEDED', committed: 1 };
    await jobs.create(running);
    await expect(jobs.replace(success, 'RUNNING', {})).rejects.toMatchObject({ extensions: { code: 'INVALID_SESSION' } });
    const work = async (session) => {
      await model.create({ label: 'committed' }, { session });
      expect(await jobs.replace(success, 'RUNNING', session)).toBe(true);
      expect(await jobs.get(running)).toEqual(running);
    };
    await expect(adapter.withTransaction(null, async (session) => {
      await work(session);
      throw new Error('abort');
    })).rejects.toThrow('abort');
    expect(await jobs.get(running)).toEqual(running);
    expect(await model.find()).toHaveLength(0);

    await adapter.withTransaction(null, work);
    const second = setup();
    await second.adapter.initialize({ mode: 'validate' });
    expect(await second.jobs.get(running)).toEqual(success);
    expect(await second.model.find()).toHaveLength(1);
    expect(await jobs.replace(running, 'RUNNING')).toBe(false);
  });
});
