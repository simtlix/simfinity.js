import { GraphQLID, GraphQLObjectType, GraphQLSchema, GraphQLString, graphql } from 'graphql';
import { expect, it, vi } from 'vitest';
import { auth, createRuntime } from '@simtlix/simfinity-core';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const jobId = '69dfb385-07a7-4433-b840-24253151f26b';
const result = { operationIndex: 0, operation: 'additem', typeName: 'Item', id: '2001' };
const viewer = { actorId: 'writer', workspaceId: 'workspace', team: 'sales', list: true, readId: true };
const poll = (schema, contextValue = viewer, fields = 'operationIndex operation id') => graphql({
  schema, contextValue, source: `{ mutationJob(jobId:"${jobId}") { results { ${fields} } } }`,
});
const onlyId = async (schema, context) => {
  const response = await poll(schema, context, 'id');
  expect(response.errors).toBeUndefined();
  return response.data.mutationJob.results[0].id;
};

const fixture = ({ id = { type: GraphQLID }, plugin = true, entries = [result], endpoint = 'item',
  includeQuery = true, includeMutation = true, resultId = true } = {}) => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.seed('Item', { _id: '2001', team: 'sales' });
  adapter.seed('Item', { _id: '2002', team: 'support' });
  const get = vi.fn(async key => ({ ...key, results: entries, status: 'SUCCEEDED', operation: 'transaction' }));
  adapter.mutationJobs = () => ({ get });
  const api = createRuntime(adapter);
  const Item = new GraphQLObjectType({
    name: 'Item',
    fields: { id, team: { type: GraphQLString } },
    extensions: { scope: { find: ({ args, context }) => {
      if (!context.team) throw new Error('private scope failure');
      args.team = { operator: 'EQ', value: context.team };
    } } },
  });
  const Other = new GraphQLObjectType({
    name: 'Other', fields: { id: { type: GraphQLID }, title: { type: GraphQLString } },
  });
  api.connect(null, Item, endpoint, 'items');
  api.connect(null, Other, 'other', 'others');
  const schema = api.createSchema(includeQuery ? null : [Other], includeMutation ? null : [Other], null, {
    asyncMutations: {
      namespace: 'catalog',
      owner: ({ actorId, workspaceId }) => ({ actorId, workspaceId }),
      context: owner => owner,
    },
  });
  if (plugin) auth.createAuthPlugin({
    RootQueryType: { mutationJob: true, items: (_, args, ctx) => ctx.list },
    MutationJob: { results: true },
    MutationJobResult: { operation: true, operationIndex: true, id: resultId },
    Item: { id: (parent, args, ctx) => ctx.readId && (!parent || parent.team === ctx.team) },
  }).onSchemaChange({ schema });
  return { adapter, get, schema };
};

it('checks only selected IDs through the generated list with a required key and the current scope', async () => {
  const { adapter, schema } = fixture({
    entries: [result, { ...result, operationIndex: 1, operation: 'updateitem', id: '2002' },
      { ...result, operationIndex: 2, operation: 'deleteitem', id: null }],
  });
  expect(await poll(schema, viewer, 'operationIndex')).toEqual({ data: { mutationJob: {
    results: [0, 1, 2].map(operationIndex => ({ operationIndex })),
  } } });
  expect(adapter.find).not.toHaveBeenCalled();
  const response = await poll(schema);
  expect(response).toEqual({ data: { mutationJob: { results: [
    { operationIndex: 0, operation: 'additem', id: '2001' },
    { operationIndex: 1, operation: 'updateitem', id: null },
    { operationIndex: 2, operation: 'deleteitem', id: null },
  ] } } });
  expect(adapter.find).toHaveBeenCalledTimes(2);
  for (const [, , args, , { requiredId }] of adapter.find.mock.calls) {
    expect(args).toMatchObject({ team: { value: 'sales' }, pagination: { page: 1, size: 1 } });
    expect(['2001', '2002']).toContain(requiredId);
  }
  expect(adapter.getById).not.toHaveBeenCalled();
});

it('redacts the result ID after grants change, visibility is lost or the row disappears', async () => {
  const { adapter, schema } = fixture();
  expect(await onlyId(schema)).toBe('2001');
  adapter.find.mockClear();
  for (const denied of [{ list: false }, { readId: false }, { team: null }]) {
    expect(await onlyId(schema, { ...viewer, ...denied })).toBeNull();
  }
  expect(adapter.find).not.toHaveBeenCalled();
  adapter.seed('Item', { _id: '2001', team: 'support' });
  expect(await onlyId(schema)).toBeNull();
  expect(await onlyId(schema, { ...viewer, team: 'support' })).toBe('2001');
  adapter.records.clear();
  expect(await onlyId(schema)).toBeNull();
});

it.each([
  { includeQuery: false }, { includeMutation: false }, { endpoint: 'renamed' },
  { entries: [{ ...result, operation: 'addother' }] },
  { entries: [{ ...result, operation: 'deleteitem' }] },
  { id: { type: GraphQLID, extensions: { queryable: false } } },
  { id: { type: GraphQLID, extensions: { queryable: true }, resolve: () => '2001' } },
])('does not use a different variant, type, deleted record or noncanonical ID %#', async options => {
  const { schema, adapter } = fixture(options);
  expect(await onlyId(schema)).toBeNull();
  expect(adapter.find).not.toHaveBeenCalled();
});

it('never substitutes an unverified or wrong row for the result ID', async () => {
  const { schema, adapter } = fixture();
  adapter.find.mockResolvedValueOnce([{ _id: '2000', team: 'sales' }]);
  expect(await onlyId(schema)).toBeNull();
  adapter.find.mockRejectedValueOnce(new Error('private driver details'));
  expect(await onlyId(schema)).toBeNull();
  // The real list resolver must run the query and the generated ID must see its result.
  const id = schema.getType('Item').getFields().id;
  const resolve = id.resolve;
  id.resolve = row => row._id;
  expect(await onlyId(schema)).toBeNull();
  id.resolve = resolve;
  schema.getQueryType().getFields().items.resolve = () => [{ _id: '2001', team: 'sales' }];
  expect(await onlyId(schema)).toBeNull();
});

it('returns no candidates for a receipt without confirmed results', async () => {
  const { schema, adapter, get } = fixture();
  for (const receipt of [{ status: 'FAILED', results: [result] }, { status: 'SUCCEEDED' }]) {
    get.mockImplementationOnce(async key => ({ ...key, ...receipt }));
    expect(await poll(schema)).toEqual({ data: { mutationJob: { results: [] } } });
  }
  expect(adapter.find).not.toHaveBeenCalled();
});

it('requires a grant on the result field itself before reading the business record', async () => {
  const { schema, adapter } = fixture({ resultId: false });
  const response = await poll(schema);
  expect(response.errors?.[0].extensions.code).toBe('FORBIDDEN');
  expect(response.data.mutationJob.results[0].id).toBeNull();
  expect(adapter.find).not.toHaveBeenCalled();
});

it('denies polling before storage on an unprotected schema and its authorized copy', async () => {
  const { schema, get } = fixture({ plugin: false });
  const copy = new GraphQLSchema(schema.toConfig());
  auth.createAuthPlugin({}, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema: copy });
  for (const candidate of [schema, copy]) {
    const response = await graphql({
      schema: candidate, contextValue: viewer, source: `{ mutationJob(jobId:"${jobId}") { status } }`,
    });
    expect(response.errors?.[0].extensions.code).toBe('FORBIDDEN');
  }
  expect(get).not.toHaveBeenCalled();
});
