import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import mongoose from 'mongoose';
import { GraphQLFloat, GraphQLID, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import { createRuntime } from '../../packages/core/src/index.js';
import { createMongoAdapter } from '../../packages/mongodb/src/index.js';

// A member of an original schema family runs generated reads and writes on the base's prepared
// MongoDB models and resolves its published output on the normal field path.
const uri = process.env.SIMFINITY_MONGODB_URI;

describe.skipIf(!uri)('original schema variants on MongoDB', () => {
  const database = 'schema_variants_' + randomUUID().replaceAll('-', '');
  let base;
  let member;
  let runtime;

  beforeAll(async () => {
    await mongoose.connect(uri, { dbName: database });
    const Author = new GraphQLObjectType({ name: 'VariantAuthor', fields: () => ({
      id: { type: GraphQLID }, name: { type: GraphQLString },
      books: { type: new GraphQLList(Book), extensions: { relation: { connectionField: 'author' } } },
    }) });
    const Book = new GraphQLObjectType({ name: 'VariantBook', fields: () => ({
      id: { type: GraphQLID }, title: { type: new GraphQLNonNull(GraphQLString) }, pages: { type: GraphQLInt },
      author: { type: Author, extensions: { relation: { connectionField: 'author' } } },
    }) });
    runtime = createRuntime(createMongoAdapter(), { schemaVariants: { VariantBook: {
      score: { type: GraphQLFloat, resolve: (book, _args, context, _info, key) => context.offsets[key] + book.pages },
    } } });
    runtime.connect(null, Author, 'variantAuthor', 'variantAuthors');
    runtime.connect(null, Book, 'variantBook', 'variantBooks');
    base = runtime.createSchema();
    member = runtime.sealSchemaFamily(base).createVariant({
      revision: 'r1', fields: [{ owner: 'VariantBook', name: 'score', binding: 'score', key: 'audience' }],
    }).schema;
    await Promise.all(mongoose.modelNames().map((name) => mongoose.model(name).init()));
  }, 60000);
  afterAll(async () => {
    if (mongoose.connection.name === database) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  const run = (schema, source) => graphql({ schema, source, contextValue: { offsets: { audience: 1 } } });

  test('nested create, scoped reads, quantifiers and relations go through the prepared models', async () => {
    const created = await run(member, `mutation { addvariantAuthor(input: { name: "Ann",
      books: { added: [{ title: "A", pages: 10 }, { title: "B", pages: 20 }] } }) { name books { title score } } }`);
    expect(created.errors).toBeUndefined();
    expect(created.data.addvariantAuthor.books.map((book) => book.score).sort()).toEqual([11, 21]);

    const list = `{ variantBooks(author: { terms: [{ path: "name", operator: EQ, value: "Ann" }] },
      sort: { terms: [{ field: "pages", order: DESC }] }, pagination: { page: 1, size: 5, count: true }) {
      title SCORE author { name books { title } } } }`;
    const fromMember = await run(member, list.replace('SCORE', 'score'));
    expect(fromMember.errors).toBeUndefined();
    expect(fromMember.data.variantBooks).toEqual([
      { title: 'B', score: 21, author: { name: 'Ann', books: [{ title: 'A' }, { title: 'B' }] } },
      { title: 'A', score: 11, author: { name: 'Ann', books: [{ title: 'A' }, { title: 'B' }] } },
    ]);
    const fromBase = await run(base, list.replace('SCORE', ''));
    expect(fromBase.data.variantBooks.map((book) => book.title)).toEqual(['B', 'A']);
    expect((await run(base, '{ variantBooks { score } }')).errors).toBeDefined();

    const quantified = await run(member, `{
      some: variantAuthors(AND: [{ ANY: [{ path: "books", conditions: [{ field: "pages", operator: GT, value: 15 }] }] }]) { name }
      none: variantAuthors(AND: [{ NONE: [{ path: "books", conditions: [{ field: "pages", operator: GT, value: 15 }] }] }]) { name } }`);
    expect(quantified.errors).toBeUndefined();
    expect(quantified.data).toEqual({ some: [{ name: 'Ann' }], none: [] });
  });

  test('a published output is neither a filter nor a stored input', async () => {
    expect((await run(member, '{ variantBooks(score: { operator: EQ, value: 1 }) { title } }')).errors).toBeDefined();
    const write = await run(member, 'mutation { addvariantBook(input: { title: "X", score: 3 }) { title } }');
    expect(write.errors).toBeDefined();
    const Book = runtime.getModel(base.getType('VariantBook'));
    expect(await Book.collection.countDocuments({ score: { $exists: true } })).toBe(0);
  });
});
