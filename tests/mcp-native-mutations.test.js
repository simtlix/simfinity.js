import { randomUUID } from 'node:crypto';
import {
  GraphQLEnumType, GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, buildClientSchema,
  getIntrospectionQuery, graphqlSync, parse, validate,
} from 'graphql';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { afterEach, expect, test, vi } from 'vitest';
import { auth, createRuntime } from '@simtlix/simfinity-core';
import { generateMCPTools } from '@simtlix/simfinity-mcp';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const all = { asyncMutationTools: true, updateManyTools: true, transactionTools: true };
const names = (schema, options) => generateMCPTools(schema, options).tools.map(tool => tool.name);
const errors = result => JSON.parse(result.content[0].text).errors;
const bookTools = [
  'addbookAsync', 'updatebookAsync', 'deletebookAsync', 'updateManybook', 'updateManybookAsync', 'saveBooksAsync',
];
const fixture = ({ bestEffort = true, enabled = true } = {}) => {
  const adapter = createOptimisticMemoryAdapter();
  const jobs = new Map();
  adapter.mutationJobs = () => ({
    create(job) {
      if (jobs.has(job.jobId)) return false;
      jobs.set(job.jobId, job);
      return true;
    },
    get: key => jobs.get(key.jobId),
    replace(job, expected) {
      if (jobs.get(job.jobId)?.status !== expected) return false;
      jobs.set(job.jobId, job);
      return true;
    },
  });
  adapter.updateMany = vi.fn(() => ({ matchedCount: 2, modifiedCount: 2 }));
  const api = createRuntime(adapter);
  const Book = new GraphQLObjectType({
    name: 'Book', extensions: { concurrency: { mode: 'optimistic' } },
    fields: {
      id: { type: GraphQLID }, title: { type: GraphQLString },
      isbn: { type: GraphQLString, extensions: { updateMany: false } },
    },
  });
  const State = new GraphQLEnumType({ name: 'State', values: { OPEN: {}, CLOSED: {} } });
  const Loan = new GraphQLObjectType({
    name: 'Loan', extensions: { updateMany: false },
    fields: { id: { type: GraphQLID }, state: { type: State }, title: { type: GraphQLString } },
  });
  api.connect(null, Book, 'book', 'books');
  api.connect(null, Loan, 'loan', 'loans', null, null, {
    initialState: { name: 'OPEN', value: 'OPEN' },
    actions: { close: {
      from: { name: 'OPEN', value: 'OPEN' }, to: { name: 'CLOSED', value: 'CLOSED' },
      description: 'add', action: async () => {},
    } },
  });
  const schema = api.createSchema(null, null, null, {
    transaction: { name: 'saveBooks', types: [Book] },
    ...(enabled && { asyncMutations: {
      bestEffort, namespace: 'test', ownerKey: context => context.subject, context: subject => ({ subject }),
    } }),
  });
  return { schema, jobs, adapter };
};

// Core's __Field metadata is process-wide. Keep the local copy when rebuilding.
const rebuild = (schema, { descriptions = true, oneOf = true, drop, alter } = {}) => {
  const { data } = graphqlSync({ schema, source: getIntrospectionQuery({ descriptions, oneOf }) });
  const metadata = ['FieldExtensionsType', 'RelationType'];
  data.__schema.types = data.__schema.types.filter(type => !metadata.includes(type.name));
  if (drop) {
    const mutation = data.__schema.types.find(type => type.name === schema.getMutationType().name);
    mutation.fields = mutation.fields.filter(field => field.name !== drop);
  }
  if (alter) alter(name => data.__schema.types.find(type => type.name === name));
  return buildClientSchema(data);
};

afterEach(() => vi.unstubAllGlobals());

test('preserves unrelated custom queries with receipt names but no native arguments', () => {
  const api = createRuntime(createOptimisticMemoryAdapter());
  const output = new GraphQLObjectType({ name: 'MutationJob', fields: { label: { type: GraphQLString } } });
  api.registerCustomQuery('mutationJob', 'Application report', null, output, () => ({ label: 'custom' }));
  const schema = api.createSchema();
  expect(names(schema, {})).toContain('mutationJob');
  expect(names(rebuild(schema), {})).toContain('mutationJob');
});

test('rebuilt renewable receipt tools require exactly one selector and stay hidden on filtered metadata', () => {
  const { schema } = fixture();
  const renewable = (omit = []) => rebuild(schema, { alter(type) {
    const receipt = type(schema.getQueryType().name).fields.find(field => field.name === 'mutationJob');
    const [id] = receipt.args;
    id.type = id.type.ofType;
    receipt.args = [id, { ...id, name: 'idempotencyKey' }].filter(arg => !omit.includes(arg.name));
  } });
  const complete = renewable();
  expect(names(complete, {})).not.toContain('mutationJob');
  expect(names(complete, { ...all, includeTypes: 'Book' })).not.toContain('mutationJob');
  const { tools, getOperation } = generateMCPTools(complete, all);
  const tool = tools.find(entry => entry.name === 'mutationJob');
  expect(tool.description).toMatch(/idempotencyKey/);
  expect(validate(complete, parse(getOperation('mutationJob')))).toEqual([]);
  const accepts = new AjvJsonSchemaValidator().getValidator(tool.inputSchema);
  const jobId = randomUUID();
  const idempotencyKey = randomUUID().toUpperCase();
  expect(accepts({ jobId }).valid).toBe(true);
  expect(accepts({ idempotencyKey }).valid).toBe(true);
  for (const args of [{}, { jobId: null }, { idempotencyKey: 'bad' }, { jobId, idempotencyKey }]) {
    expect(accepts(args).valid).toBe(false);
  }
  for (const omit of [['jobId'], ['idempotencyKey'], ['jobId', 'idempotencyKey']]) {
    const filtered = renewable(omit);
    expect(names(filtered, {})).not.toContain('mutationJob');
    expect(names(filtered, all)).not.toContain('mutationJob');
  }
  expect(tools.find(entry => entry.name === 'saveBooksAsync').description).toMatch(/mutationJob by idempotencyKey/);
});

test.each([false, true])('gates native tools by capability and source (rebuilt %s)', rebuilt => {
  const source = fixture().schema;
  const schema = rebuilt ? rebuild(source) : source;
  const visible = names(schema, all);
  expect(visible).toEqual(expect.arrayContaining([...bookTools, 'close_loanAsync', 'mutationJob']));
  expect(visible).not.toContain('updateManyloan');
  const close = generateMCPTools(schema, all).tools.find(tool => tool.name === 'close_loanAsync');
  expect(close.annotations.destructiveHint).toBe(true);
  expect(names(schema, { asyncMutationTools: true }).filter(name => bookTools.includes(name))).toEqual([
    'addbookAsync', 'deletebookAsync', 'updatebookAsync',
  ]);
  expect(names(schema, { updateManyTools: true }).filter(name => bookTools.includes(name))).toEqual(['updateManybook']);
  expect(names(schema, { ...all, include: 'saveBooksAsync' })).toEqual(['saveBooksAsync']);
  for (const exclude of ['saveBooks', 'api_saveBooks', 'deletebook', 'api_addbook', 'api_addbookAsync']) {
    expect(names(schema, { ...all, toolNamePrefix: 'api_', exclude })).not.toContain('api_saveBooksAsync');
  }
  const hidden = names(schema, { ...all, exclude: 'updatebook' });
  for (const name of ['updatebookAsync', 'updateManybook', 'updateManybookAsync', 'saveBooksAsync']) {
    expect(hidden).not.toContain(name);
  }
  expect(names(schema, { ...all, exclude: 'updateManybook' })).not.toContain('updateManybookAsync');
  expect(names(schema, { ...all, includeTypes: 'Book' }).filter(name => /Async$|^updateMany|^mutationJob/.test(name)).sort())
    .toEqual([...bookTools].sort());
  const denied = names(schema, { ...all, excludeTypes: 'Book' });
  expect(denied.filter(name => [...bookTools, 'mutationJob'].includes(name))).toEqual([]);
  expect(denied).toContain('close_loanAsync');
});

test('async CRUD and transaction tools respect exclusions of nested collection targets', () => {
  const adapter = createOptimisticMemoryAdapter();
  adapter.mutationJobs = () => ({});
  const runtime = createRuntime(adapter);
  const Parent = new GraphQLObjectType({
    name: 'Parent',
    fields: () => ({
      id: { type: GraphQLID },
      children: { type: new GraphQLList(Child), extensions: { relation: { embedded: false, connectionField: 'parent' } } },
    }),
  });
  const Child = new GraphQLObjectType({
    name: 'Child',
    fields: {
      id: { type: GraphQLID }, title: { type: GraphQLString },
      parent: { type: Parent, extensions: { relation: { embedded: false } } },
    },
  });
  runtime.connect(null, Parent, 'parent', 'parents');
  runtime.connect(null, Child, 'child', 'children');
  const schema = runtime.createSchema(null, null, null, {
    transaction: { types: [Parent] },
    asyncMutations: { namespace: 'test', ownerKey: () => 'one', context: () => ({}) },
  });
  expect(names(schema, all)).toContain('addparentAsync');
  const limited = names(schema, { ...all, excludeTypes: 'Child' });
  expect(limited).not.toContain('transactionAsync');
  expect(limited).not.toContain('addparentAsync');
  expect(limited).not.toContain('updateparentAsync');
  expect(limited).toContain('deleteparentAsync');
});

test('fails closed on incomplete remote metadata and disabled capabilities', () => {
  const { schema } = fixture();
  expect(names(rebuild(schema, { descriptions: false }), all).filter(name => bookTools.includes(name))).toEqual([]);
  expect(names(rebuild(schema, { oneOf: false }), all)).not.toContain('saveBooksAsync');
  expect(names(rebuild(schema, { drop: 'addbook' }), all)).not.toContain('addbookAsync');
  expect(names(rebuild(schema, { drop: 'saveBooks' }), all)).not.toContain('saveBooksAsync');
  expect(names(rebuild(schema, { drop: 'updatebook' }), all)).not.toContain('updateManybookAsync');
  expect(names(fixture({ enabled: false }).schema, all).filter(name => bookTools.includes(name))).toEqual(['updateManybook']);
});

test('a damaged acknowledgement or set predicate cannot publish a write in a rebuilt schema', () => {
  const { schema } = fixture();
  const renamed = (type, field, kind = 'fields') => rebuild(schema, {
    alter: lookup => { lookup(type)[kind].find(item => item.name === field).name = 'other'; },
  });
  expect(names(renamed('MutationJobHandle', 'jobId'), all).filter(name => name.endsWith('Async'))).toEqual([]);
  for (const shape of [renamed('UpdateManyResult', 'matchedCount'), renamed('QLFilterGroup', 'conditions', 'inputFields')]) {
    expect(names(shape, all).filter(name => name.startsWith('updateMany'))).toEqual([]);
  }
});

test.each(['asyncMutationTools', 'updateManyTools'])('rejects ambiguous %s configuration', key => {
  const { schema } = fixture();
  expect(() => generateMCPTools(schema, { [key]: 'true' })).toThrow(/must be true, false or null/);
  expect(names(schema, { [key]: null })).toEqual(names(schema, {}));
});

test('publishes closed schema-derived contracts, default atomic execution and accurate hints', () => {
  const { schema } = fixture();
  const { tools, getOperation } = generateMCPTools(schema, all);
  const byName = name => tools.find(tool => tool.name === name);
  for (const name of [...bookTools, 'close_loanAsync', 'mutationJob']) {
    const tool = byName(name);
    expect(validate(schema, parse(getOperation(name)))).toEqual([]);
    expect(tool.outputSchema.additionalProperties).toBe(false);
    expect(tool.outputSchema.required).toEqual([name]);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(tool.annotations.readOnlyHint).toBe(name === 'mutationJob');
    if (name !== 'mutationJob') expect(tool.annotations.idempotentHint).toBe(false);
  }
  for (const name of ['close_loanAsync', 'deletebookAsync', 'saveBooksAsync', 'updateManybook', 'updateManybookAsync']) {
    expect(byName(name).annotations.destructiveHint).toBe(true);
  }
  expect(byName('addbookAsync').annotations.destructiveHint).toBe(false);
  const { inputSchema: batch, description } = byName('saveBooksAsync');
  expect(batch.properties.bestEffort).toMatchObject({ type: 'boolean', default: false });
  expect(batch.required).toEqual(['operations']);
  expect(description).toMatch(/bestEffort/);
  expect(description).toMatch(/UUIDv4/);
  const validateInput = new AjvJsonSchemaValidator().getValidator(batch);
  expect(validateInput({ operations: [{ addbook: { title: 'test' } }] }).valid).toBe(true);
  expect(validateInput({ operations: [{ addbook: { unknown: 'test' } }] }).valid).toBe(false);
  expect(validateInput({ operations: [{ addbook: {}, deletebook: { id: '1', version: 1 } }] }).valid).toBe(false);
  expect(validateInput({ operations: [{ addbook: {} }], idempotencyKey: null }).valid).toBe(false);
  expect(byName('updateManybookAsync').inputSchema.$defs.BookSetPatch).toMatchObject({
    properties: { title: {} }, additionalProperties: false, minProperties: 1,
  });
  expect(byName('updateManybook').inputSchema.$defs.BookSetPatch.properties).not.toHaveProperty('isbn');
  const receipt = byName('mutationJob').outputSchema.properties.mutationJob;
  expect(receipt.properties.results.items.properties.version.type).toEqual(['integer', 'null']);
  expect(receipt.properties.status.enum).toContain('PARTIAL');
  const legacy = byName('addbook').inputSchema;
  const inputName = legacy.properties.input.$ref.split('/').at(-1);
  expect(legacy.$defs[inputName]).not.toHaveProperty('additionalProperties');
  const set = new AjvJsonSchemaValidator().getValidator(byName('updateManybookAsync').inputSchema);
  const where = { conditions: [{ field: 'title', value: 'old' }] };
  expect(set({ where, patch: { title: 'new' } }).valid).toBe(true);
  expect(set({ where, patch: { title: null } }).valid).toBe(false);
  expect(set({ where: {}, patch: { title: 'new' } }).valid).toBe(false);
  expect(set({ where: { ANY: [] }, patch: { title: 'new' } }).valid).toBe(false);
  const atomic = generateMCPTools(fixture({ bestEffort: false }).schema, all);
  expect(atomic.getOperation('saveBooksAsync')).not.toMatch(/bestEffort/);
  expect(atomic.getOperation('mutationJob')).not.toMatch(/processed|version/);
});

test('recognizes intact rebuilt signatures even without extensions objects', () => {
  const schema = rebuild(fixture().schema);
  delete schema.getQueryType().getFields().mutationJob.extensions;
  delete schema.getMutationType().getFields().addbookAsync.extensions;
  expect(names(schema, all)).toEqual(expect.arrayContaining(['mutationJob', 'addbookAsync']));
  expect(names(schema, {})).not.toContain('addbookAsync');
});

test('a malformed remote success cannot lose the handle or hide a rejected submission', async () => {
  const { schema } = fixture();
  const jobId = randomUUID();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: { addbookAsync: {} } }))
    .mockResolvedValueOnce(Response.json({ data: { addbookAsync: { jobId: ' ' } } }))
    // The native receipt resolver rejects upper-case job IDs, unlike submission keys.
    .mockResolvedValueOnce(Response.json({ data: { addbookAsync: { jobId: 'ABCDEF12-3456-4789-ABCD-123456789000' } } }))
    .mockResolvedValueOnce(Response.json({ data: { updateManybook: { matchedCount: 1, modifiedCount: 2 } } }))
    .mockResolvedValueOnce(Response.json({ data: { addbookAsync: { jobId, ignored: 'unexpected' } } }))
    .mockResolvedValueOnce(Response.json({ data: { addbookAsync: { jobId } }, errors: [{ message: 'partial' }] }));
  vi.stubGlobal('fetch', fetch);
  const { callTool } = generateMCPTools(rebuild(schema), {
    ...all, limits: { maxResultBytes: 1 },
    execution: { mode: 'remote', endpoint: 'https://example.invalid/graphql', retry: { attempts: 1 } },
  });
  const submit = () => callTool('addbookAsync', { input: { title: 'test' } });
  expect(errors(await submit())[0].extensions.code).toBe('MCP_INVALID_RESPONSE');
  expect(errors(await submit())[0].extensions.code).toBe('MCP_INVALID_RESPONSE');
  expect(errors(await submit())[0].extensions.code).toBe('MCP_INVALID_RESPONSE');
  const malformed = await callTool('updateManybook', {
    where: { conditions: [{ field: 'title', value: 'old' }] }, patch: { title: 'new' },
  });
  expect(errors(malformed)[0].extensions.code).toBe('MCP_INVALID_RESPONSE');
  expect((await submit()).structuredContent).toEqual({ addbookAsync: { jobId } });
  expect(errors(await submit())[0].extensions).toMatchObject({ code: 'MCP_RESULT_TOO_LARGE', acknowledgement: { jobId } });
  expect(fetch).toHaveBeenCalledTimes(6);
});

test('a custom selection cannot suppress the job handle or change the bounded set acknowledgement', () => {
  const { schema } = fixture();
  for (const name of ['saveBooksAsync', 'updateManybook']) {
    expect(() => generateMCPTools(schema, { ...all, toolOverrides: { [name]: { selection: '__typename' } } }))
      .toThrow(/selection/);
  }
});

test('checks async transaction operations locally even in remote mode', async () => {
  const { schema } = fixture();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { callTool } = generateMCPTools(rebuild(schema), {
    ...all, execution: { mode: 'remote', endpoint: 'https://example.invalid/graphql' },
  });
  const result = await callTool('saveBooksAsync', { operations: [{ addloan: { title: 'x' } }] });
  expect(errors(result)[0].extensions.code).toBe('MCP_UNKNOWN_ARGUMENT');
  expect(fetch).not.toHaveBeenCalled();
});

test.each(['updateManybook', 'updateManybookAsync'])('%s cannot send an excluded assignment to a wider endpoint', async name => {
  const { schema } = fixture();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const { callTool } = generateMCPTools(rebuild(schema), {
    ...all, execution: { mode: 'remote', endpoint: 'https://example.invalid/graphql' },
    toolMiddleware(call, next) {
      if (call.extra?.addExcluded) call.args.patch.isbn = 'restricted';
      return next();
    },
  });
  const where = { conditions: [{ field: 'title', value: 'old' }] };
  for (const addExcluded of [false, true]) {
    const patch = addExcluded ? { title: 'new' } : { isbn: 'restricted' };
    const result = await callTool(name, { where, patch }, { addExcluded });
    expect(errors(result)[0].extensions.code).toBe('MCP_UNKNOWN_ARGUMENT');
    expect(result.content[0].text).not.toContain('restricted');
  }
  expect(fetch).not.toHaveBeenCalled();
});

test('keeps the fixed acknowledgement with a tiny cap and refuses to present omitted progress as empty', async () => {
  const { schema, jobs, adapter } = fixture();
  const plugin = auth.createAuthPlugin({ Mutation: { updateManybook: true } }, { defaultPolicy: 'ALLOW' });
  const { callTool, tools } = generateMCPTools(schema, {
    ...all, limits: { maxResultBytes: 1 }, schemaPlugins: [plugin], context: { subject: 'one' },
  });
  const input = { operations: [{ addbook: { title: 'hello' } }], idempotencyKey: randomUUID() };
  const result = await callTool('saveBooksAsync', input);
  expect(result.isError).toBe(false);
  const { jobId } = result.structuredContent.saveBooksAsync;
  expect(jobId).toBeTypeOf('string');
  expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
  expect(result.content[0].text).not.toMatch(/applied|committed/);
  const validateResult = new AjvJsonSchemaValidator().getValidator(tools.find(tool => tool.name === 'saveBooksAsync').outputSchema);
  expect(validateResult(result.structuredContent).valid).toBe(true);
  expect((await callTool('saveBooksAsync', input)).structuredContent).toEqual(result.structuredContent);
  expect(jobs.size).toBe(1);
  await vi.waitFor(() => expect(jobs.get(jobId).status).toBe('SUCCEEDED'));
  const large = await callTool('mutationJob', { jobId });
  expect(large.isError).toBe(true);
  expect(errors(large)[0].extensions.code).toBe('MCP_RESULT_TOO_LARGE');
  expect(errors(large)[0].message).toMatch(/receipt/);
  expect(errors(large)[0].message).not.toMatch(/retry|resubmit|again/i);
  const counters = await callTool('updateManybook', {
    where: { conditions: [{ field: 'title', operator: 'EQ', value: 'hello' }] }, patch: { title: 'done' },
  });
  expect(counters.structuredContent, counters.content[0].text).toEqual({ updateManybook: { matchedCount: 2, modifiedCount: 2 } });
  expect(adapter.updateMany).toHaveBeenCalledOnce();
  const failed = await callTool('addbookAsync', { input: {}, idempotencyKey: 'invalid' });
  expect(failed.isError).toBe(true);
  expect(errors(failed)[0].extensions).toMatchObject({ code: 'MCP_RESULT_TOO_LARGE', causeCode: 'INVALID_INPUT' });
  expect(errors(failed)[0].message).not.toMatch(/applied|committed/);
});
