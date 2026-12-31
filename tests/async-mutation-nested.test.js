import { GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import { afterEach, expect, test, vi } from 'vitest';
import { auth, configureMutationLimits, createRuntime, SimfinityError } from '@simtlix/simfinity-core';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

afterEach(() => configureMutationLimits({}));

const fixture = () => {
  const adapter = createOptimisticMemoryAdapter();
  // Keep the receipt in the adapter's rollback snapshot alongside the two models.
  const { records } = adapter;
  adapter.mutationJobs = () => ({
    create(job) { records.set(job.jobId, job); return true; },
    get(key) { return records.get(key.jobId); },
    replace(job, expected) {
      const current = records.get(job.jobId);
      if (current.runId !== job.runId || current.status !== expected) return false;
      records.set(job.jobId, job);
      return true;
    },
  });
  const api = createRuntime(adapter);
  const Line = new GraphQLObjectType({
    name: 'Line',
    fields: () => ({
      id: { type: GraphQLID }, title: { type: GraphQLString },
      order: { type: Order, extensions: { relation: { embedded: false } } },
    }),
  });
  const Order = new GraphQLObjectType({
    name: 'Order',
    fields: {
      id: { type: GraphQLID }, title: { type: GraphQLString },
      lines: { type: new GraphQLList(Line), extensions: { relation: { embedded: false, connectionField: 'order' } } },
    },
  });
  const saved = [];
  api.connect(null, Line, 'line', 'lines', {
    onSaved({ title }) {
      saved.push(title);
      if (title === 'bad') throw new SimfinityError('Invalid line', 'INVALID_LINE', 400);
    },
  });
  api.connect(null, Order, 'order', 'orders');
  const schema = api.createSchema(null, null, null, {
    transaction: { types: [Order] },
    asyncMutations: {
      namespace: 'nested', bestEffort: true, ownerKey: ctx => ctx.key, context: key => ({ key }), onError: vi.fn(),
    },
  });
  const grant = vi.fn((_, { input }) => input.title !== 'denied');
  auth.createAuthPlugin({ Mutation: { addorder: grant } }, { defaultPolicy: 'ALLOW' }).onSchemaChange({ schema });
  const call = (source, variableValues) => graphql({ schema, source, variableValues, contextValue: { key: 'owner' } });
  const submit = operations => call(`mutation($steps: [TransactionOperation!]!) {
    transactionAsync(bestEffort:true, operations:$steps) { jobId }
  }`, { steps: operations });
  return { submit, call, saved, grant, records };
};

const order = (title, ...lines) => ({ addorder: { title, lines: { added: lines.map(name => ({ title: name })) } } });

test('checks the sum of nested entries before accepting any independent operation', async () => {
  configureMutationLimits({ maxNestedOperations: 2 });
  const { submit, records, grant } = fixture();
  const result = await submit([order('first', 'one'), order('second', 'two', 'three')]);
  expect(result.errors?.[0].extensions.code).toBe('NESTED_OPERATIONS_EXCEEDED');
  expect(records.size).toBe(0);
  expect(grant).not.toHaveBeenCalled();
});

test('a failed child rolls back its parent and siblings, preserving independent grants and commits', async () => {
  configureMutationLimits({ maxNestedOperations: 5 });
  const { submit, call, saved, records, grant } = fixture();
  const result = await submit([
    order('first', 'one'), order('invalid', 'sibling', 'bad'), order('denied', 'blocked'), order('last', 'two'),
  ]);
  expect(result.errors).toBeUndefined();
  const { jobId } = result.data.transactionAsync;
  await vi.waitFor(() => expect(records.get(jobId).status).toBe('PARTIAL'));
  expect(grant).toHaveBeenCalledTimes(4);
  expect(saved).toEqual(['one', 'sibling', 'bad', 'two']);
  expect(await call(`{
    mutationJob(jobId:"${jobId}") { processed committed results { operationIndex committed errorCode } }
    orders { title lines { title } }
    lines { title }
  }`)).toEqual({ data: {
    mutationJob: {
      processed: 4, committed: 2, results: [
        { operationIndex: 0, committed: true, errorCode: null },
        { operationIndex: 1, committed: false, errorCode: 'INVALID_LINE' },
        { operationIndex: 2, committed: false, errorCode: 'FORBIDDEN' },
        { operationIndex: 3, committed: true, errorCode: null },
      ],
    },
    orders: [{ title: 'first', lines: [{ title: 'one' }] }, { title: 'last', lines: [{ title: 'two' }] }],
    lines: [{ title: 'one' }, { title: 'two' }],
  } });
});
