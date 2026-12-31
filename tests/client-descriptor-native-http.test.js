import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, onTestFinished, test } from 'vitest';
import { GraphQLID, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import { createClientDescriptorHandler } from '@simtlix/simfinity-descriptor';
import { createPostgres } from '@simtlix/simfinity-postgres';

const serve = async handler => {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}/graphql-metadata`;
};

const fixture = (bestEffort, sets = true) => {
  const runtime = createPostgres({ pool: {
    query() { throw new Error('Metadata must not query storage'); },
    connect() { throw new Error('Metadata must not access storage'); },
  } });
  runtime.preventCreatingCollection(true);
  const Book = new GraphQLObjectType({
    name: 'Book', extensions: { concurrency: { mode: 'optimistic' }, ...(!sets && { updateMany: false }) },
    fields: {
      id: { type: GraphQLID }, title: { type: GraphQLString },
      barcode: { type: GraphQLString, extensions: { updateMany: false } },
    },
  });
  runtime.connect(null, Book, 'book', 'books');
  return runtime.createSchema(null, null, null, {
    transaction: { name: 'storeBooks', types: [Book] },
    asyncMutations: {
      bestEffort, namespace: 'private-namespace', ownerKey: ctx => ctx.subject, context: subject => ({ subject }),
    },
  });
};

test('gated metadata preserves host schema selectors on responses and conditional hits', async () => {
  const handler = createClientDescriptorHandler(fixture(true), { authorize: () => true });
  const url = await serve((req, res) => {
    res.setHeader('Vary', req.headers['x-schema'] === 'dynamic' ? '*' : ['Origin, X-Schema', 'authorization']);
    return handler(req, res);
  });
  const first = await fetch(url);
  expect(first.status).toBe(200);
  const cached = await fetch(url, { headers: { 'If-None-Match': first.headers.get('etag') } });
  expect(cached.status).toBe(304);
  for (const response of [first, cached]) {
    expect(response.headers.get('vary').toLowerCase().split(/,\s*/).sort()).toEqual(['authorization', 'cookie', 'origin', 'x-schema']);
  }
  const head = await fetch(url, { method: 'HEAD', headers: { 'X-Schema': 'dynamic' } });
  expect(head.headers.get('vary')).toBe('*');
});

test.each([[true, true], [true, false], [false, true]])(
  'HTTP receipt and input metadata match introspection with bestEffort=%s and sets=%s', async (bestEffort, sets) => {
    const schema = fixture(bestEffort, sets);
    const url = await serve(createClientDescriptorHandler(schema, {
      context: req => ({ subject: 'private-owner', token: req.headers.authorization, jobId: 'private-receipt' }),
      authorize: (_, ctx) => ctx.token === 'private-token',
    }));
    const response = await fetch(url, { headers: { Authorization: 'private-token' } });
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).not.toMatch(/private-|ownerKey|requestHash|runId/);
    const { types, operations: { mutation } } = JSON.parse(body);
    const { data, errors } = await graphql({ schema, source: `{
      __schema { mutationType { fields { name args { name defaultValue } } } }
      MutationJob: __type(name: "MutationJob") { fields { name } }
      MutationJobResult: __type(name: "MutationJobResult") { fields { name } }
      patch: __type(name: "BookSetPatch") { inputFields { name } }
    }` });
    expect(errors).toBeUndefined();
    const roots = data.__schema.mutationType.fields;
    expect(Object.keys(mutation).sort()).toEqual(roots.map(root => root.name).sort());
    expect(mutation.storeBooksAsync.source).toBe('storeBooks');
    const args = roots.find(root => root.name === 'storeBooksAsync').args;
    expect(mutation.storeBooksAsync.args.map(({ name, defaultValue = null }) => ({ name, defaultValue }))).toEqual(args);
    expect(args.find(arg => arg.name === 'bestEffort')?.defaultValue).toBe(bestEffort ? 'false' : undefined);
    const names = fields => fields.map(field => field.name);
    for (const type of ['MutationJob', 'MutationJobResult']) {
      expect(names(types[type].fields)).toEqual(names(data[type].fields));
    }
    expect(names(types.MutationJobResult.fields).includes('version')).toBe(bestEffort);
    expect(names(types.MutationJob.fields).includes('processed')).toBe(bestEffort);
    expect(names(types.MutationJob.fields).includes('matchedCount')).toBe(sets);
    expect(!!mutation.updateManybookAsync).toBe(sets);
    expect(data.patch && names(data.patch.inputFields)).toEqual(sets ? ['title'] : null);
    expect(types.BookSetPatch && names(types.BookSetPatch.fields)).toEqual(sets ? ['title'] : undefined);
  },
);
