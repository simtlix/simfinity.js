import { GraphQLInterfaceType, GraphQLUnionType, GraphQLInputObjectType, GraphQLEnumType, GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, graphql } from 'graphql';
import { describe, expect, test, vi } from 'vitest';
import { auth, createRuntime } from '../packages/core/src/index.js';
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
    expect((await observe(f.schema, 'mutation {close_group(input:{id:"1",version:2}){state version}}')).close_group)
      .toEqual({ state: 'CLOSED', version: 3 });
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

  test('rewires interfaces, unions, wrapped fields, arguments and cyclic input types in the same graph', () => {
    const runtime = createRuntime(createOptimisticMemoryAdapter(), { schemaVariants: {} });
    const node = new GraphQLInterfaceType({ name: 'FamilyNode', fields: { name: { type: GraphQLString } } });
    const filter = new GraphQLInputObjectType({ name: 'FamilySelection', fields: () => ({ next: { type: filter } }) });
    const note = new GraphQLObjectType({ name: 'GraphNote', interfaces: [node], extensions: { audienceInterface: node }, fields: () => ({
      id: { type: GraphQLID }, name: { type: GraphQLString }, related: {
        type: new GraphQLList(result), args: { filter: { type: filter } }, extensions: { virtual: true }, resolve: () => [],
      },
    }) });
    const result = new GraphQLUnionType({ name: 'FamilyChoice', types: [note] });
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
