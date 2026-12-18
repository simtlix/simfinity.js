import { GraphQLInterfaceType, GraphQLUnionType, GraphQLInputObjectType, GraphQLEnumType, GraphQLFloat, GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import { describe, expect, test, vi } from 'vitest';
import { auth, createRuntime } from '../packages/core/src/index.js';
import { buildClientDescriptor } from '../packages/descriptor/src/index.js';
import { createOptimisticMemoryAdapter } from './helpers/optimistic-memory-adapter.js';

const label = { type: GraphQLString, resolve: (_row, _args, _context, _info, key) => key };

function fixture() {
  const adapter = createOptimisticMemoryAdapter();
  const find = adapter.find;
  adapter.find = (model, type, args, ...rest) => {
    if (!Array.isArray(args.AND) || args.AND.length) return find(model, type, args, ...rest);
    const ordinary = { ...args };
    delete ordinary.AND;
    return find(model, type, ordinary, ...rest);
  };
  const runtime = createRuntime(adapter, { schemaVariants: { FamilyGroup: { text: label } } });
  const origins = [];
  runtime.use(async (params, next) => {
    params.context?.observe?.(params.type.gqltype);
    if (params.operation === 'find' && params.type.gqltype.name === 'FamilyLine') await params.context?.pause?.();
    await next();
  });
  const state = new GraphQLEnumType({ name: 'FamilyState', values: { OPEN: {}, CLOSED: {} } });
  const machine = {
    initialState: { name: 'OPEN', value: 'OPEN' },
    actions: { close: { from: { name: 'OPEN', value: 'OPEN' }, to: { name: 'CLOSED', value: 'CLOSED' }, action: vi.fn() } },
  };
  function declare() {
    const group = new GraphQLObjectType({
      name: 'FamilyGroup',
      extensions: { concurrency: { mode: 'optimistic' }, scope: { find({ type }) { origins.push(type.gqltype); } } },
      fields: () => ({
        id: { type: GraphQLID }, name: { type: GraphQLString }, state: { type: state },
        lines: { type: new GraphQLList(line), extensions: { relation: { connectionField: 'group', embedded: false } } },
      }),
    });
    const line = new GraphQLObjectType({ name: 'FamilyLine', fields: () => ({
      id: { type: GraphQLID }, name: { type: GraphQLString }, group: { type: group, extensions: { relation: { embedded: false } } },
    }) });
    return { group, line };
  }
  const base = declare();
  function register({ group, line }, models = {}) {
    runtime.connect(models.group ?? null, group, 'group', 'groups', {}, null, machine);
    runtime.connect(models.line ?? null, line, 'line', 'lines', {});
    return runtime.createSchema(null, null, null, { transaction: { types: [group, line] } });
  }
  runtime.registerView('selectedGroups', { type: base.group, description: 'Fixture groups', where: () => [] });
  const schema = register(base, { group: { name: 'FamilyGroup' }, line: { name: 'FamilyLine' } });
  const family = runtime.sealSchemaFamily(schema);
  const buildMember = () => family.createVariant({ revision: 'one', fields: [{ owner: 'FamilyGroup', name: 'display', binding: 'text', key: 'current' }] }).schema;
  return { schema, buildMember, origins, adapter, machine };
}

async function run(schema, source, contextValue = {}) {
  const result = await graphql({ schema, source, contextValue });
  expect(result.errors).toBeUndefined();
  return result.data;
}

describe('ordinary operations on retained original schemas', () => {
  test('a pending query completes on its own original after the output definition changes', async () => {
    const adapter = createOptimisticMemoryAdapter();
    const runtime = createRuntime(adapter, { schemaVariants: {} });
    runtime.connect(null, new GraphQLObjectType({ name: 'Record', fields: { id: { type: GraphQLID } } }), 'record', 'records');
    adapter.seed('Record', { _id: '1' });
    const family = runtime.sealSchemaFamily(runtime.createSchema());
    const issue = (revision, type, resolve) => family.createVariant({
      revision, fields: [{ owner: 'Record', name: 'value', type, resolve }],
    }).schema;
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const paused = new Promise(resolve => { release = resolve; });
    const observed = [];
    const first = issue('r1', GraphQLFloat, async (_row, _args, _ctx, info) => {
      enter();
      await paused;
      observed.push(info.schema);
      return 0;
    });
    const read = schema => run(schema, '{ record(id:"1") { value } }');
    const pending = read(first);
    await entered;
    const second = issue('r2', GraphQLString, (_row, _args, _ctx, info) => {
      observed.push(info.schema);
      return 'current';
    });
    expect(await read(second)).toEqual({ record: { value: 'current' } });
    release();
    expect(await pending).toEqual({ record: { value: 0 } });
    expect(observed[0]).toBe(second);
    expect(observed[1]).toBe(first);
    expect(family.base.schema.getType('Record').getFields().value).toBeUndefined();
  });

  test('copies the declared graph and resolves named targets on the executing original', async () => {
    const f = fixture();
    const query = '{ lines(sort:{terms:[{field:"group.name",order:ASC}]}) { id group { name } } }';
    f.adapter.seed('FamilyGroup', { _id: '1', name: 'Example', state: 'OPEN', version: 1 });
    f.adapter.seed('FamilyLine', { _id: '2', name: 'Row', group: '1' });
    expect((await run(f.schema, query)).lines).toEqual([{ id: '2', group: { name: 'Example' } }]);
    const member = f.buildMember();
    for (const schema of [member, f.schema, member]) {
      f.origins.length = 0;
      expect((await run(schema, query)).lines).toHaveLength(1);
      expect(f.origins.length).toBeGreaterThan(0);
      expect(f.origins.every(type => type === schema.getType('FamilyGroup'))).toBe(true);
      expect(schema.getType('FamilyLine').getFields().group.type).toBe(schema.getType('FamilyGroup'));
    }
  });

  test('nested updates, transitions and generated transaction keep their original type and version', async () => {
    const f = fixture();
    f.adapter.seed('FamilyGroup', { _id: '1', name: 'Example', state: 'OPEN', version: 1 });
    f.adapter.seed('FamilyLine', { _id: '2', name: 'Before', group: '1' });
    const member = f.buildMember();
    async function observe(schema, source) {
      const types = [];
      const data = await run(schema, source, { observe: type => types.push(type) });
      expect(types.length).toBeGreaterThan(0);
      for (const type of types) expect(type).toBe(schema.getType(type.name));
      return data;
    }
    const update = await observe(member, 'mutation { updategroup(input:{id:"1",version:1,lines:{updated:[{id:"2",name:"After"}]}}) { id version display } }');
    expect(update.updategroup).toEqual({ id: '1', version: 2, display: 'current' });
    expect((await run(f.schema, '{line(id:"2"){name}}')).line.name).toBe('After');
    expect((await observe(member, 'mutation {close_group(input:{id:"1",version:2}){state version display}}')).close_group)
      .toEqual({ state: 'CLOSED', version: 3, display: 'current' });
    const tx = await observe(member, 'mutation { transaction(operations:[{updategroup:{id:"1",version:3,name:"Final"}}]){updategroup{name version display}} }');
    expect(tx.transaction[0].updategroup).toEqual({ name: 'Final', version: 4, display: 'current' });
    expect((await run(f.schema, '{group(id:"1"){name version state}}')).group)
      .toEqual({ name: 'Final', version: 4, state: 'CLOSED' });
    const stale = await graphql({ schema: member, source: 'mutation {updategroup(input:{id:"1",version:1,name:"Stale"}){id}}', contextValue: {} });
    expect(stale.errors?.[0].extensions.code).toBe('VERSION_CONFLICT');
    expect((await run(member, '{group(id:"1"){version name}}')).group).toEqual({ version: 4, name: 'Final' });
    expect(f.machine.actions.close.action).toHaveBeenCalledTimes(1);
    expect(f.adapter.update.mock.calls.filter(([model]) => model.name === 'FamilyGroup').map(call => call[4].expectedVersion))
      .toEqual([1, 2, 3]);
  });

  test('the base can still transition its fixture after issuing a member', async () => {
    const f = fixture();
    f.adapter.seed('FamilyGroup', { _id: '1', name: 'Base control', state: 'OPEN', version: 1 });
    const member = f.buildMember();
    const observed = [];
    const data = await run(f.schema, 'mutation { close_group(input:{id:"1",version:1}){state version} }',
      { observe: type => observed.push(type) });
    expect(data.close_group).toEqual({ state: 'CLOSED', version: 2 });
    expect(observed).toContain(f.schema.getType('FamilyGroup'));
    expect(observed).not.toContain(member.getType('FamilyGroup'));
    expect((await run(member, '{group(id:"1"){state version display}}')).group)
      .toEqual({ state: 'CLOSED', version: 2, display: 'current' });
  });

  test('suspended reads and ordinary member views keep the right target after another build', async () => {
    const f = fixture();
    f.adapter.seed('FamilyGroup', { _id: '1', name: 'Base', state: 'OPEN', version: 1 });
    f.adapter.seed('FamilyLine', { _id: '2', name: 'Row', group: '1' });
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const resume = new Promise(resolve => { release = resolve; });
    const reading = run(f.schema, '{lines(sort:{terms:[{field:"group.name",order:ASC}]}){id}}',
      { pause: () => { enter(); return resume; } });
    try {
      await entered;
      const member = f.buildMember();
      expect((await run(member, '{selectedGroups{name display}}')).selectedGroups).toEqual([{ name: 'Base', display: 'current' }]);
      f.origins.length = 0;
    } finally { release(); }
    expect((await reading).lines).toEqual([{ id: '2' }]);
    expect(f.origins).toHaveLength(1);
    expect(f.origins[0]).toBe(f.schema.getType('FamilyGroup'));
  });

  test('concurrent member reads keep their own published scalar, value and descriptor', async () => {
    const adapter = createOptimisticMemoryAdapter();
    const numeric = { type: GraphQLFloat, resolve: row => row.score };
    const text = { type: GraphQLString, resolve: row => row.caption };
    const runtime = createRuntime(adapter, { schemaVariants: { ReadingNote: { numeric, text } } });
    runtime.use(async ({ type, context }, next) => {
      context.types.push(type.gqltype);
      await context.onRead();
      await next();
    });
    runtime.connect(null, new GraphQLObjectType({ name: 'ReadingNote', fields: {
      id: { type: GraphQLID }, score: { type: GraphQLFloat }, caption: { type: GraphQLString },
    } }), 'note', 'notes');
    adapter.seed('ReadingNote', { _id: '1', score: 4.5, caption: 'four and a half' });
    const base = runtime.createSchema();
    const family = runtime.sealSchemaFamily(base);
    const create = binding => family.createVariant({ revision: binding, fields: [
      { owner: 'ReadingNote', name: 'rating', binding, key: 'rating' },
    ] }).schema;
    const read = async (schema, onRead) => {
      const types = [];
      const data = await run(schema, '{note(id:"1"){rating}}', { types, onRead });
      expect(types).toContain(schema.getType('ReadingNote'));
      expect(types.every(type => type === schema.getType(type.name))).toBe(true);
      const field = buildClientDescriptor(schema).types.ReadingNote.fields.find(entry => entry.name === 'rating');
      return [data.note.rating, schema.getType('ReadingNote').getFields().rating.type, field.type];
    };
    let enter, release;
    const entered = new Promise(resolve => { enter = resolve; });
    const resume = new Promise(resolve => { release = resolve; });
    const first = create('numeric');
    const pending = read(first, () => { enter(); return resume; });
    try {
      await entered;
      const second = create('text');
      const results = await Promise.all([pending, read(second, release)]);
      expect(results).toEqual([[4.5, GraphQLFloat, 'Float'], ['four and a half', GraphQLString, 'String']]);
    } finally {
      release();
    }
    expect(base.getType('ReadingNote').getFields().rating).toBeUndefined();
  });

  test('rewires interfaces, unions, wrapped fields, arguments and cyclic input types in the same graph', async () => {
    const adapter = createOptimisticMemoryAdapter();
    const runtime = createRuntime(adapter, { schemaVariants: {} });
    const resolveType = row => row.kind;
    const nested = { kind: 'GraphNote', name: 'Nested' };
    const node = new GraphQLInterfaceType({ name: 'FamilyNode', fields: { name: { type: GraphQLString } }, resolveType });
    const filter = new GraphQLInputObjectType({ name: 'FamilySelection', fields: () => ({ next: { type: filter } }) });
    const note = new GraphQLObjectType({ name: 'GraphNote', interfaces: [node], extensions: { audienceInterface: node }, fields: () => ({
      id: { type: GraphQLID }, name: { type: GraphQLString }, related: {
        type: new GraphQLList(result), args: { filter: { type: filter } }, extensions: { virtual: true }, resolve: () => [nested],
      },
      node: { type: node, extensions: { virtual: true }, resolve: () => nested },
    }) });
    const result = new GraphQLUnionType({ name: 'FamilyChoice', types: [note], resolveType });
    runtime.connect(null, note, 'note', 'notes');
    const original = runtime.createSchema();
    const member = runtime.sealSchemaFamily(original).createVariant({ revision: 'empty', fields: [] }).schema;
    const current = member.getType('GraphNote');
    expect(current).not.toBe(note);
    expect(current.extensions.audienceInterface).toBe(member.getType(node.name));
    expect(note.extensions.audienceInterface).toBe(node);
    expect(current.getInterfaces()).toEqual([member.getType(node.name)]);
    expect(current.getInterfaces()[0]).not.toBe(node);
    expect(current.getFields().related.type.ofType).toBe(member.getType(result.name));
    expect(member.getType(result.name).getTypes()[0]).toBe(current);
    const argument = current.getFields().related.args[0].type;
    expect(argument).not.toBe(filter);
    expect(argument.getFields().next.type).toBe(argument);
    expect(current.getFields().name.type).toBe(GraphQLString);
    adapter.seed('GraphNote', { _id: '1' });
    for (const schema of [original, member]) {
      const data = await run(schema, '{note(id:"1"){node{__typename name} related{... on FamilyNode {__typename name}}}}');
      const expected = { __typename: 'GraphNote', name: 'Nested' };
      expect(data.note).toEqual({ node: expected, related: [expected] });
    }
  });

  test('base and member use the registered view parameter and the original enum token', async () => {
    const token = { state: 'ready' };
    const status = new GraphQLEnumType({ name: 'ViewStatus', values: { READY: { value: token } } });
    const runtime = createRuntime(createOptimisticMemoryAdapter(), { schemaVariants: {} });
    const note = new GraphQLObjectType({ name: 'ViewNote', fields: { id: { type: GraphQLID } } });
    runtime.connect(null, note, 'note', 'notes');
    const param = { type: status, description: 'At registration', defaultValue: token };
    runtime.registerView('chosenNotes', { type: note, description: 'Notes', params: { status: param }, where: () => [] });
    param.description = 'After registration';
    const base = runtime.createSchema();
    const member = runtime.sealSchemaFamily(base).createVariant({ revision: 'one', fields: [] }).schema;
    for (const schema of [base, member]) {
      const argument = schema.getQueryType().getFields().chosenNotes.args.find(arg => arg.name === 'status');
      expect(argument.description).toBe('At registration');
      expect(argument.defaultValue).toBe(token);
      expect(argument.type.serialize(argument.defaultValue)).toBe('READY');
    }
  });

  test('default denial and field resolvers stay local to each protected original', async () => {
    const adapter = createOptimisticMemoryAdapter();
    const title = row => row.name;
    const detail = vi.fn((_row, _args, _context, _info, key) => key);
    const unlisted = vi.fn(() => 'fixture only');
    const runtime = createRuntime(adapter, { schemaVariants: { PolicyNote: {
      text: { type: GraphQLString, resolve: detail }, other: { type: GraphQLString, resolve: unlisted },
    } } });
    runtime.connect(null, new GraphQLObjectType({ name: 'PolicyNote', fields: {
      id: { type: GraphQLID }, name: { type: GraphQLString },
      title: { type: GraphQLString, resolve: title, extensions: { virtual: true } },
    } }), 'note', 'notes');
    adapter.seed('PolicyNote', { _id: '1', name: 'Fixture' });
    const base = runtime.createSchema();
    const family = runtime.sealSchemaFamily(base);
    const fields = schema => schema.getType('PolicyNote').getFields();
    const create = revision => family.createVariant({ revision, fields: [
      { owner: 'PolicyNote', name: 'detail', binding: 'text', key: revision },
      { owner: 'PolicyNote', name: 'unlisted', binding: 'other', key: 'local' },
    ] }).schema;
    const protect = (schema, rules) => auth.createAuthPlugin({
      RootQueryType: { note: () => true }, PolicyNote: rules,
    }, { defaultPolicy: 'DENY' }).onSchemaChange({ schema });

    protect(base, { title: () => true });
    const baseResolver = fields(base).title.resolve;
    expect(baseResolver).not.toBe(title);
    const first = create('a');
    expect(fields(first).title.resolve).toBe(title);
    const second = create('b');
    expect(fields(second).title.resolve).toBe(title);
    const secondDetail = fields(second).detail.resolve;
    const ruleFor = key => (_row, _args, context) => context.grants.includes(key);
    protect(first, { title: () => true, detail: ruleFor('a') });
    const firstTitle = fields(first).title.resolve;
    const firstDetail = fields(first).detail.resolve;
    expect(firstTitle).not.toBe(title);
    expect(fields(second).title.resolve).toBe(title);
    expect(fields(second).detail.resolve).toBe(secondDetail);
    protect(second, { title: () => true, detail: ruleFor('b') });
    expect(fields(second).detail.resolve).not.toBe(secondDetail);
    expect(fields(first).title.resolve).toBe(firstTitle);
    expect(fields(first).detail.resolve).toBe(firstDetail);
    expect(fields(base).title.resolve).toBe(baseResolver);

    const read = (schema, selection, grants) => graphql({
      schema, source: '{ note(id:"1") { title ' + selection + ' } }', contextValue: { grants },
    });
    for (const [schema, grant] of [[first, 'a'], [second, 'b']]) {
      detail.mockClear();
      const allowed = await read(schema, 'detail', [grant]);
      expect(allowed.errors).toBeUndefined();
      expect(allowed.data.note).toEqual({ title: 'Fixture', detail: grant });
      expect(detail).toHaveBeenCalledTimes(1);

      const rootOnly = await read(schema, 'detail', []);
      expect(rootOnly.data.note).toEqual({ title: 'Fixture', detail: null });
      expect(rootOnly.errors?.map(error => [error.path, error.extensions.code])).toEqual([[['note', 'detail'], 'FORBIDDEN']]);
      expect(detail).toHaveBeenCalledTimes(1);
      const withoutRule = await read(schema, 'unlisted', [grant]);
      expect(withoutRule.data.note).toEqual({ title: 'Fixture', unlisted: null });
      expect(withoutRule.errors?.map(error => [error.path, error.extensions.code])).toEqual([[['note', 'unlisted'], 'FORBIDDEN']]);
      expect(unlisted).not.toHaveBeenCalled();
    }
  });

  test('two opted-in owners keep independent fields and ordinary per-original auth rules', async () => {
    const adapter = createOptimisticMemoryAdapter();
    const binding = { type: GraphQLString, resolve: (_source, _args, _ctx, _info, key) => key };
    const runtime = createRuntime(adapter, { schemaVariants: { Note: { text: binding }, Shelf: { text: binding } } });
    for (const name of ['Note', 'Shelf']) {
      runtime.connect(null, new GraphQLObjectType({ name, fields: { id: { type: GraphQLID } } }),
        name.toLowerCase(), name.toLowerCase() + 's');
      adapter.seed(name, { _id: '1' });
    }
    const original = runtime.createSchema();
    const family = runtime.sealSchemaFamily(original);
    const create = revision => family.createVariant({ revision, fields: ['Note', 'Shelf'].map(owner => ({
      owner, name: 'detail', binding: 'text', key: owner + '-' + revision,
    })) }).schema;
    const first = create('a');
    const seen = [];
    const protect = schema => {
      const allowed = (_parent, _args, context, info) => { seen.push(info.schema); return context.reader === true; };
      auth.createAuthPlugin({
        RootQueryType: { note: allowed, shelf: allowed }, Note: { detail: allowed }, Shelf: { detail: allowed },
      }, { defaultPolicy: 'DENY' }).onSchemaChange({ schema });
    };
    protect(first);
    const second = create('b');
    protect(second);
    for (const [member, revision] of [[first, 'a'], [second, 'b'], [first, 'a']]) {
      seen.length = 0;
      const result = await run(member, '{note(id:"1"){detail} shelf(id:"1"){detail}}', { reader: true });
      expect(result).toEqual({ note: { detail: 'Note-' + revision }, shelf: { detail: 'Shelf-' + revision } });
      expect(seen.length).toBeGreaterThan(0);
      expect(seen.every(schema => schema === member)).toBe(true);
    }
    expect(original.getType('Shelf').getFields().detail).toBeUndefined();
  });

});
