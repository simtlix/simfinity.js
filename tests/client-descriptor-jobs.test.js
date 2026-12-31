import { expect, test } from 'vitest';
import { GraphQLID, GraphQLObjectType, GraphQLString } from 'graphql';
import { createRuntime } from '@simtlix/simfinity-core';
import { buildClientDescriptor } from '@simtlix/simfinity-descriptor';
import SimfinityClient from '@simtlix/simfinity-js-client';
import { createMongoAdapter } from '@simtlix/simfinity-js';
import { createPostgres } from '@simtlix/simfinity-postgres';

const fixture = (runtime = createRuntime({ createModel: type => ({ name: type.name }) })) => {
  runtime.preventCreatingCollection(true);
  const Book = new GraphQLObjectType({
    name: 'Book',
    fields: {
      id: { type: GraphQLID }, title: { type: GraphQLString },
      isbn: { type: GraphQLString, extensions: { updateMany: false } },
    },
  });
  runtime.connect(null, Book, 'book', 'books');
  runtime.registerMutation('reportAsync', 'Application report', null, GraphQLString, () => 'custom');
  runtime.registerMutation('updateManyNotes', 'Application notes', null, GraphQLString, () => 'custom');
  return { runtime, Book };
};

test.each([
  ['MongoDB', () => createRuntime(createMongoAdapter())],
  ['PostgreSQL', () => createPostgres({ pool: {
    query() { throw new Error('Unexpected database query'); },
    connect() { throw new Error('Unexpected connection'); },
  } })],
])('describes generated sets and opt-in jobs without replacing CRUD or transaction metadata on %s', async (_, build) => {
  const { runtime, Book } = fixture(build());
  const schema = runtime.createSchema(null, null, null, {
    transaction: { name: 'saveBooks', types: [Book] },
    asyncMutations: { bestEffort: true, namespace: 'test', ownerKey: () => 'single', context: () => ({}) },
  });
  const descriptor = buildClientDescriptor(schema);
  expect(JSON.stringify(descriptor)).not.toMatch(/ownerKey|workspace|actorId|tenantId/);
  const { query, mutation } = descriptor.operations;
  expect(query.mutationJob).toMatchObject({ operation: 'mutationJob', type: null, returns: 'MutationJob', description: expect.any(String) });
  expect(mutation.updateManybook).toMatchObject({
    operation: 'updateMany', type: 'Book', returns: 'UpdateManyResult', description: expect.any(String),
    args: [{ name: 'where', type: 'QLFilterGroup!' }, { name: 'patch', type: 'BookSetPatch!' }],
  });
  const { types } = descriptor;
  expect(types.BookSetPatch.fields.map(field => field.name)).toEqual(['title']);
  expect(types[types.Book.inputs.update].fields.map(field => field.name)).toContain('isbn');
  expect(types.Book.fields.find(field => field.name === 'isbn').rootInputUsage.update).toBe('optional');
  for (const source of ['addbook', 'updatebook', 'deletebook', 'updateManybook', 'saveBooks']) {
    expect(mutation[source + 'Async']).toMatchObject({
      operation: 'asyncMutation', type: source === 'saveBooks' ? null : 'Book', source, returns: 'MutationJobHandle',
      description: expect.stringContaining(source),
      args: expect.arrayContaining([...mutation[source].args, expect.objectContaining({ name: 'idempotencyKey', type: 'ID' })]),
    });
  }
  expect(mutation.saveBooksAsync.args.find(arg => arg.name === 'bestEffort')).toMatchObject({
    type: 'Boolean!', hasDefault: true, defaultValue: 'false',
  });
  expect(mutation.saveBooks).toMatchObject({ operation: 'transaction', type: null });
  expect(mutation.reportAsync.operation).toBe('customMutation');
  expect(mutation.updateManyNotes.operation).toBe('customMutation');
  expect(descriptor.types.Book.endpoints).toEqual({
    get: 'book', list: 'books', aggregate: 'books_aggregate', add: 'addbook', update: 'updatebook', delete: 'deletebook',
  });
  expect(descriptor.formatVersion).toBe(1);
  const client = new SimfinityClient('/graphql', { descriptor: JSON.parse(JSON.stringify(descriptor)) });
  await client.init();
  expect(client.getQueries().mutationJob.category).toBe('mutationJob');
  expect(client.getMutations().updateManybookAsync).toMatchObject({
    category: 'asyncMutation', source: 'updateManybook', typeName: 'Book',
  });
  expect(client.getMutations().updatebook.category).toBe('update');
});

test('preserves a custom query named mutationJob and does not infer operations from names', () => {
  const { runtime } = fixture();
  runtime.registerCustomQuery('mutationJob', 'Application status', null, GraphQLString, () => 'custom');
  const { query, mutation } = buildClientDescriptor(runtime.createSchema()).operations;
  expect(query.mutationJob.operation).toBe('customQuery');
  expect(mutation.reportAsync.operation).toBe('customMutation');
  expect(mutation.updateManyNotes.operation).toBe('customMutation');
});
