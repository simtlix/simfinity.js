import { randomUUID } from 'node:crypto';
import { GraphQLObjectType, GraphQLString } from 'graphql';
import { describe, expect, test, vi } from 'vitest';
import { auth, createRuntime } from '@simtlix/simfinity-core';
import { buildClientDescriptor } from '@simtlix/simfinity-descriptor';
import SimfinityClient from '@simtlix/simfinity-js-client';
import { schemaFetch } from './helpers/client-schema.js';
import { clientWriteSchema } from './helpers/client-writes.js';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const setup = async (mode, { enabled = true, bestEffort = true, sets = true, reads = true } = {}) => {
  const jobs = new Map();
  const adapter = createOptimisticMemoryAdapter();
  adapter.mutationJobs = () => ({
    get: ({ jobId }) => jobs.get(jobId),
    create: job => !jobs.has(job.jobId) && !!jobs.set(job.jobId, job),
    replace: (job, status) => jobs.get(job.jobId)?.status === status && !!jobs.set(job.jobId, job),
  });
  if (sets) adapter.updateMany = vi.fn(async () => ({ matchedCount: 2, modifiedCount: 2 }));
  const { runtime, Entry } = clientWriteSchema(createRuntime(adapter));
  if (!enabled) {
    runtime.registerMutation('addentryAsync', 'Application mutation', null, GraphQLString, () => 'custom');
    runtime.registerCustomQuery('mutationJob', 'Application query', null, GraphQLString, () => 'custom');
  }
  if (!sets) runtime.registerMutation('updateManyentry', 'Application set', null, GraphQLString, () => 'custom');
  else for (const name of ['UpdateManyResult', 'ClientEntrySetPatch']) {
    const output = new GraphQLObjectType({ name, fields: { note: { type: GraphQLString } } });
    runtime.registerCustomQuery(`get${name}`, 'Application result', null, output, () => ({}));
  }
  const schema = runtime.createSchema(reads ? null : [], null, null, {
    transaction: { name: 'saveRecords', types: [Entry] },
    ...(enabled && { asyncMutations: { namespace: 'client', ownerKey: () => 'test', context: () => ({}), bestEffort, onError: vi.fn() } }),
  });
  auth.createAuthPlugin({ Mutation: { updateManyentry: true, updateManyentryAsync: true } },
    { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  const requests = [];
  const client = new SimfinityClient('/graphql', {
    fetch: schemaFetch(schema, undefined, requests),
    ...(mode === 'descriptor' ? { descriptor: buildClientDescriptor(schema) } : { introspection: mode }),
  });
  await client.init();
  requests.length = 0;
  const settle = async handle => {
    const { jobId } = await handle;
    await vi.waitFor(() => expect(jobs.get(jobId)?.finishedAt).toBeTruthy(), { interval: 2 });
    return client.mutationJob(jobId);
  };
  return { client, requests, settle, schema };
};

describe.each(['descriptor', 'standard', 'extended'])('native client helpers via %s', mode => {
  test('does not send a receipt key to a schema with job ID lookup only', async () => {
    const { client, requests } = await setup(mode);
    await expect(client.mutationJobByKey(randomUUID())).rejects.toThrow(/idempotencyKey/i);
    expect(requests).toHaveLength(0);
  });

  test('derives write roots even when record queries are omitted', async () => {
    const { client, settle } = await setup(mode, { reads: false });
    expect(client.getSingularQueryName('ClientEntry')).toBeNull();
    const job = await settle(client.addAsync('ClientEntry', { name: 'a', version: 7 }, { transform: true }));
    expect(job).toMatchObject({ status: 'SUCCEEDED', results: [{ id: null }] });
    expect(await settle(client.updateAsync('ClientEntry', '1000', { state: 'CLOSED', name: 'b', version: 1 }, { transform: true })))
      .toMatchObject({ status: 'SUCCEEDED', results: [{ id: null }] });
    expect(await settle(client.transitionAsync('ClientEntry', 'close', '1000', { version: 2 })))
      .toMatchObject({ status: 'SUCCEEDED', results: [{ id: null }] });
  });

  test('never targets a different type just because a root name matches', async () => {
    const { client, requests } = await setup(mode);
    await expect(client.addAsync('entry', { name: 'other' })).rejects.toThrow(/entry/);
    await expect(client.updateAsync('entry', '1000', { version: 1 })).rejects.toThrow(/entry/);
    await expect(client.deleteAsync('entry', '1000')).rejects.toThrow(/entry/);
    expect(requests).toHaveLength(0);
  });

  test('preserves the submission key, transformations, versions, state inputs and native errors', async () => {
    const { client, settle } = await setup(mode);
    const options = { transform: true, idempotencyKey: randomUUID() };
    const handle = await client.addAsync('ClientEntry', { name: 'a', __typename: 'ClientEntry' }, options);
    expect(handle).toEqual({ jobId: expect.any(String) });
    const receipt = await settle(handle);
    expect(await client.addAsync('ClientEntry', { name: 'a' }, options)).toEqual(handle);
    await expect(client.addAsync('ClientEntry', { name: 'b' }, options)).rejects.toMatchObject({
      graphQLErrors: [{ extensions: { code: 'IDEMPOTENCY_CONFLICT' } }],
    });
    expect(await client.mutationJob(handle.jobId, 'status')).toEqual({ status: 'SUCCEEDED' });
    expect(await client.mutationJob(randomUUID())).toBeNull();
    const { id } = receipt.results[0];
    expect(id).toEqual(expect.any(String));
    expect(await settle(client.updateAsync('ClientEntry', id, { version: 1, name: 'b', __status: 'changed' }, { transform: true })))
      .toMatchObject({ status: 'SUCCEEDED', operation: 'updateentry' });
    expect(await settle(client.transitionAsync('ClientEntry', 'close', id, { version: 2 })))
      .toMatchObject({ status: 'SUCCEEDED', operation: 'close_entry' });
    expect(await settle(client.deleteAsync('ClientEntry', id, { version: 3 })))
      .toMatchObject({ status: 'SUCCEEDED', operation: 'deleteentry', committed: 1 });
  });

  test('finds renamed transaction roots, defaults to atomic and selects independent outcomes only where present', async () => {
    const { client, requests, settle } = await setup(mode);
    const operations = [{ addentry: { name: 'a' } }, { updateentry: { id: '$0', name: 'b', version: 1 } }];
    const atomic = await settle(client.transactionAsync(operations));
    expect(JSON.parse(requests[0].body).variables).toEqual({ operations });
    expect(atomic).toMatchObject({ status: 'SUCCEEDED', operation: 'saveRecords', committed: 2, processed: null });
    const { id } = atomic.results[0];
    const batch = [{ updateentry: { id, name: 'c', version: 2 } }, { updateentry: { id, name: 'stale', version: 1 } }];
    const options = { name: 'saveRecords', bestEffort: true, idempotencyKey: randomUUID() };
    const receipt = await settle(client.transactionAsync(batch, options));
    expect(receipt).toMatchObject({
      status: 'PARTIAL', processed: 2, committed: 1,
      results: [
        { operationIndex: 0, committed: true, id, version: 3, errorCode: null },
        { operationIndex: 1, committed: false, id: null, version: null, errorCode: 'VERSION_CONFLICT' },
      ],
    });
    expect(await client.transactionAsync(batch, options)).toEqual({ jobId: receipt.jobId });
    await expect(client.transactionAsync(batch, { name: 'addentry' })).rejects.toThrow(/transaction/i);
  });

  test('explains which name to use if given the async sibling', async () => {
    const { client, requests } = await setup(mode);
    await expect(client.transactionAsync([], { name: 'saveRecordsAsync' }))
      .rejects.toThrow(/synchronous transaction name.*saveRecords'/);
    expect(requests).toHaveLength(0);
  });

  test('uses the actual set patch and result types even when their default names collide', async () => {
    const { client, requests, settle } = await setup(mode);
    const where = SimfinityClient.condition('name', 'EQ', 'old');
    const counts = { matchedCount: 2, modifiedCount: 2 };
    expect(await client.updateMany('ClientEntry', where, { name: 'new' })).toEqual(counts);
    expect(JSON.parse(requests[0].body).query).toContain('$patch: ClientEntrySetPatch2!');
    expect(await settle(client.updateManyAsync('ClientEntry', where, { name: 'again' }, { idempotencyKey: randomUUID() })))
      .toMatchObject({ ...counts, status: 'SUCCEEDED', results: [] });
    await expect(client.updateMany('ClientEntry', where, { version: 3 })).rejects.toThrow(/version.*ClientEntrySetPatch2/);
  });

  test('does not send unsupported arguments or select fields missing from an atomic-only schema', async () => {
    const { client, requests, settle } = await setup(mode, { bestEffort: false, sets: false });
    const operations = [{ addentry: { name: 'atomic' } }];
    await expect(client.transactionAsync(operations, { bestEffort: true })).rejects.toThrow(/bestEffort/);
    expect(requests).toHaveLength(0);
    const job = await settle(client.transactionAsync(operations));
    expect(job).toMatchObject({ status: 'SUCCEEDED', results: [{ operationIndex: 0, operation: 'addentry', id: expect.any(String) }] });
    expect(job).not.toHaveProperty('processed');
    expect(job).not.toHaveProperty('matchedCount');
    expect(job.results[0]).not.toHaveProperty('version');
  });

  test('never falls back to custom names or synchronous writes when capabilities are absent', async () => {
    const { client, requests } = await setup(mode, { enabled: false, sets: false });
    await expect(client.addAsync('ClientEntry', { name: 'a' })).rejects.toThrow(/async/i);
    await expect(client.transactionAsync([])).rejects.toThrow(/async/i);
    await expect(client.mutationJob('missing')).rejects.toThrow(/mutationJob/i);
    await expect(client.mutationJobByKey(randomUUID())).rejects.toThrow(/mutationJob/i);
    await expect(client.updateMany('ClientEntry', {}, {})).rejects.toThrow(/updateMany/i);
    await expect(client.updateManyAsync('ClientEntry', {}, {})).rejects.toThrow(/updateMany/i);
    expect(requests).toHaveLength(0);
    expect(await client.customMutation('addentryAsync')).toBe('custom');
    expect(await client.query('mutationJob')).toBe('custom');
  });
});

test('recovers by key with the advertised receipt name and a narrow selection, without a mutation', async () => {
  const { schema } = await setup('descriptor');
  const descriptor = structuredClone(buildClientDescriptor(schema));
  const queries = descriptor.operations.query;
  queries.receipt = { ...queries.mutationJob, args: [{ name: 'jobId', type: 'ID' }, { name: 'idempotencyKey', type: 'ID' }] };
  delete queries.mutationJob;
  const receipt = { jobId: randomUUID(), status: 'PENDING' };
  const fetch = vi.fn(async () => Response.json({ data: { receipt } }));
  const client = new SimfinityClient('/graphql', { descriptor, fetch });
  await client.init();
  const idempotencyKey = randomUUID().toUpperCase();
  expect(await client.mutationJobByKey(idempotencyKey, 'jobId status')).toEqual(receipt);
  expect(fetch).toHaveBeenCalledTimes(1);
  const { query, variables } = JSON.parse(fetch.mock.calls[0][1].body);
  expect(query).toMatch(/^query\(\$idempotencyKey: ID\) \{ receipt\(idempotencyKey: \$idempotencyKey\) \{ jobId status \}/);
  expect(variables).toEqual({ idempotencyKey });
});

test.each(['standard', 'extended'])('resolves an action through %s when update is filtered out', async introspection => {
  const { schema } = await setup('descriptor');
  const execute = schemaFetch(schema);
  const client = new SimfinityClient('/graphql', {
    introspection,
    fetch: async (...args) => {
      const response = await execute(...args);
      const result = await response.json();
      const mutation = result.data?.__schema?.types.find(type => type.name === 'Mutation');
      if (mutation) mutation.fields = mutation.fields.filter(field => !field.name.startsWith('updateentry'));
      return Response.json(result);
    },
  });
  await client.init();
  expect(client.getMutations().updateentry).toBeUndefined();
  const { id } = await client.add('ClientEntry', { name: 'test' }, 'id');
  expect(await client.transitionAsync('ClientEntry', 'close', id, { version: 1 })).toEqual({ jobId: expect.any(String) });
});

test('a missing set response is an uncertain outcome, never a successful count', async () => {
  const { schema } = await setup('descriptor');
  const fetch = vi.fn(async () => Response.json({ data: { updateManyentry: null } }));
  const client = new SimfinityClient('/graphql', { descriptor: buildClientDescriptor(schema), fetch });
  await client.init();
  await expect(client.updateMany('ClientEntry', { conditions: [{ field: 'name', value: 'old' }] }, { name: 'new' }))
    .rejects.toThrow(/outcome unknown/i);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test.each([null, { jobId: 7 }, { jobId: ' ' }])('uses the descriptor source and never retries a bad acknowledgement %j', async value => {
  const { schema } = await setup('descriptor');
  const descriptor = structuredClone(buildClientDescriptor(schema));
  const mutations = descriptor.operations.mutation;
  mutations.submit = mutations.addentryAsync;
  delete mutations.addentryAsync;
  const fetch = vi.fn(async () => Response.json({ data: { submit: value } }));
  const client = new SimfinityClient('/graphql', { descriptor, fetch });
  await client.init();
  const idempotencyKey = randomUUID();
  await expect(client.addAsync('ClientEntry', { name: 'a' }, { idempotencyKey })).rejects.toThrow(/handle/i);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
    query: expect.stringContaining('submit('), variables: { idempotencyKey },
  });
});
