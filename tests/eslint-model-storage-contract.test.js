import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import {
  GraphQLBoolean, GraphQLEnumType, GraphQLID, GraphQLInt, GraphQLList, GraphQLObjectType, GraphQLScalarType, GraphQLString,
} from 'graphql';
import { createRuntime } from '../packages/core/src/index.js';
import { describeModels } from '../packages/core/src/metadata.js';
import { createMongoAdapter } from '../packages/mongodb/src/mongo/adapter.js';
import { createMongoModel } from '../packages/mongodb/src/mongo/models.js';
import { createPostgres, describeDatabase } from '../packages/postgres/src/index.js';

const names = [];
let counter = 0;
const object = (label, fields, extensions) => new GraphQLObjectType({ name: `LintStorage${counter++}${label}`, fields, extensions });
const scalar = { type: GraphQLString };
const relation = (type, connectionField, extra = {}) => ({ type, extensions: { relation: { connectionField }, ...extra } });
const embedded = (type, extra = {}) => ({ type, extensions: { relation: { embedded: true }, ...extra } });
const generated = (type) => {
  const model = createMongoModel(type, null, { createCollection: false });
  names.push(model.modelName);
  return model;
};
const supplied = (type) => {
  const model = mongoose.model(type.name, new mongoose.Schema({ label: String }));
  names.push(model.modelName);
  return model;
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of names.splice(0)) mongoose.deleteModel(name);
});

describe('ESLint modeling storage contract evidence', () => {
  it.each(['postgres', 'transactional'])('requires links even with readOnly and own resolver on %s', (engine) => {
    const runtime = engine === 'postgres'
      ? createPostgres({ pool: { connect: vi.fn(), query: vi.fn() } })
      : createRuntime(createMongoAdapter({ referentialIntegrity: engine }));
    runtime.preventCreatingCollection(true);
    const Child = object('Child', { label: scalar });
    const Root = object('Root', { label: scalar, children: { ...relation(new GraphQLList(Child), undefined, { readOnly: true }), resolve: () => [] } });
    runtime.connect(null, Root, 'root', 'roots');
    runtime.connect(null, Child, 'child', 'children');
    expect(() => runtime.createSchema()).toThrow(/requires a child connectionField/);
  });

  it('infers a singular ID inverse and synthesizes a private inverse', () => {
    const Child = object('Child', { ownerId: { type: GraphQLID }, label: scalar });
    const Private = object('Private', { label: scalar });
    const Root = object('Root', { label: scalar, children: relation(new GraphQLList(Child), 'ownerId'), private: relation(new GraphQLList(Private), 'ownerId') });
    const { entities } = describeModels([{ gqltype: Root }]);
    expect(entities.find((type) => type.name === Child.name).fields.find((field) => field.name === 'ownerId'))
      .toMatchObject({ kind: 'reference', target: Root.name, inferred: true });
    expect(entities.find((type) => type.name === Private.name).fields.find((field) => field.name === 'ownerId'))
      .toMatchObject({ kind: 'reference', target: Root.name, private: true });
  });

  it('rejects distinct parents claiming one inferred inverse', () => {
    const Child = object('Child', { ownerId: { type: GraphQLID }, label: scalar });
    const A = object('A', { children: relation(new GraphQLList(Child), 'ownerId') });
    const B = object('B', { children: relation(new GraphQLList(Child), 'ownerId') });
    expect(() => describeModels([{ gqltype: A }, { gqltype: B }])).toThrow(/Conflicting inverse relation/);
  });

  it('rejects nonreciprocal collection links in metadata', () => {
    const Child = object('Child', () => ({ label: scalar, ownerId: relation(new GraphQLList(Root), 'otherId') }));
    const Root = object('Root', { children: relation(new GraphQLList(Child), 'ownerId') });
    expect(() => describeModels([{ gqltype: Root }])).toThrow(/Implicit many-to-many/);
  });

  it('rejects storage aliases that collide but accepts independent embedded levels', () => {
    const Child = object('Child', { ownerId: scalar });
    const Root = object('Root', { ownerId: scalar, owner: relation(Child, 'ownerId') });
    expect(() => describeModels([{ gqltype: Root }])).toThrow(/Storage collision/);
    const Good = object('Good', { ownerId: scalar, value: embedded(Child) });
    expect(() => describeModels([{ gqltype: Good }])).not.toThrow();
  });

  it('rejects entities embedded in each other even with supplied Mongo models and a readOnly link', () => {
    const Child = object('Child', () => ({ label: scalar, back: embedded(Root, { readOnly: true }) }));
    const Root = object('Root', { label: scalar, child: embedded(Child) });
    const runtime = createRuntime(createMongoAdapter());
    runtime.preventCreatingCollection(true);
    runtime.connect(supplied(Root), Root, 'root', 'roots');
    runtime.connect(supplied(Child), Child, 'child', 'children');
    // A type registered with connect() is an entity, never an embedded value (#207).
    expect(() => runtime.createSchema()).toThrow(`${Root.name}.child embeds ${Child.name}, which is registered with connect()`);
    expect(() => describeModels([{ gqltype: Root }])).toThrow(/Embedded cycle/);
  });

  it('rejects embedded collections but permits singular embedded references', () => {
    const Child = object('Child', () => ({ label: scalar, children: relation(new GraphQLList(Root), 'ownerId') }));
    const Root = object('Root', { value: embedded(Child) });
    expect(() => describeModels([{ gqltype: Root }])).toThrow(/Non-embedded collections inside embedded objects/);
    const Target = object('Target', { label: scalar });
    const Value = object('Value', { owner: relation(Target, 'ownerId') });
    const Good = object('Good', { value: embedded(Value) });
    expect(describeDatabase([{ gqltype: Good }]).tables.some((table) => table.ownership)).toBe(true);
  });

  it('validates SQL index fields and resolves storage aliases', () => {
    const Bad = object('Bad', { label: scalar }, { indexes: [{ fields: ['label', 'label'] }] });
    expect(() => describeDatabase([{ gqltype: Bad }])).toThrow(/nonempty list of distinct/);
    const Lists = object('Lists', { tags: { type: new GraphQLList(GraphQLString) } }, { indexes: [{ fields: ['tags'] }] });
    expect(() => describeDatabase([{ gqltype: Lists }])).toThrow(/stored scalar or reference/);
    const Target = object('Target', { label: scalar });
    const Good = object('Good', { owner: relation(Target, 'ownerId'), label: scalar }, { indexes: [{ fields: ['ownerId', 'label'] }] });
    expect(describeDatabase([{ gqltype: Good }]).tables.find((table) => table.name === Good.name).indexes)
      .toEqual(expect.arrayContaining([expect.objectContaining({ columns: ['ownerId', 'label'] })]));
  });

  it('distinguishes SQL entity IDs, embedded IDs, JSON keys and physical private columns', () => {
    const Bad = object('Bad', { id: { type: GraphQLInt }, label: scalar });
    expect(() => describeDatabase([{ gqltype: Bad }])).toThrow(/Reserved identity/);
    const Value = object('Value', { id: { type: GraphQLInt }, __note: scalar });
    const Good = object('Good', { value: embedded(Value) });
    expect(() => describeDatabase([{ gqltype: Good }])).not.toThrow();
    const Target = object('Target', { label: scalar });
    const Owned = object('Owned', { id: { type: GraphQLInt }, owner: relation(Target, 'ownerId') });
    const Owner = object('Owner', { value: embedded(Owned) });
    expect(() => describeDatabase([{ gqltype: Owner }])).not.toThrow();
    const Private = object('Private', { owner: relation(Target, '__owner') });
    expect(() => describeDatabase([{ gqltype: Private }])).toThrow(/Reserved private column/);
  });

  it('rejects inverse inference or reference aliases that consume SQL entity identity', () => {
    const Child = object('Child', { id: { type: GraphQLID }, label: scalar });
    const Parent = object('Parent', { children: relation(new GraphQLList(Child), 'id') });
    expect(() => describeDatabase([{ gqltype: Parent }])).toThrow(/Reserved identity/);
    const Private = object('Private', { label: scalar });
    const Other = object('Other', { children: relation(new GraphQLList(Private), '_id') });
    expect(() => describeDatabase([{ gqltype: Other }])).toThrow(/Reserved identity/);
    const Alias = object('Alias', { owner: relation(Private, 'id') });
    expect(() => describeDatabase([{ gqltype: Alias }])).toThrow(/Column collision/);
  });

  it('rejects Mongo constructor storage but permits an aliased reference and other prototype scalars', () => {
    const Bad = object('Bad', { constructor: scalar });
    expect(() => generated(Bad)).toThrow(/Mongoose drops a stored path named constructor/);
    const Target = object('Target', { label: scalar });
    const Good = object('Good', { constructor: relation(Target, 'makerId'), toString: scalar });
    const model = generated(Good);
    expect(model.schema.path('makerId').instance).toBe('ObjectId');
    expect(model.schema.path('toString').instance).toBe('String');
  });

  it('keeps Mongo temporal fallback at repeated scalar and known non-scalar storage roots', () => {
    const DateValue = new GraphQLScalarType({ name: 'DateTime', serialize: (value) => value });
    DateValue.baseScalarType = DateValue;
    for (const type of [DateValue, new GraphQLList(DateValue)]) {
      expect(() => generated(object('DateConstructor', { constructor: { type } }))).toThrow(/Mongoose drops a stored path named constructor/);
    }
    const Temporal = object('Temporal', { date: { type: DateValue, extensions: { unique: true } } });
    const model = generated(Temporal);
    expect(model.schema.path('date').instance).toBe('Date');
    expect(model.schema.path('date').options.unique).toBeUndefined();
    expect(() => describeModels([{ gqltype: Temporal }])).toThrow(/Cyclic base scalar/);

    const Other = new GraphQLScalarType({ name: 'Other', serialize: (value) => value });
    DateValue.baseScalarType = Other;
    Other.baseScalarType = DateValue;
    expect(() => generated(object('LongDateCycle', { constructor: { type: DateValue } }))).toThrow(/Mongoose drops a stored path named constructor/);
    expect(generated(object('NonDateCycle', { constructor: { type: Other } })).schema.path('constructor')).toBeUndefined();

    DateValue.baseScalarType = new GraphQLEnumType({ name: 'DateTime', values: { ONE: {} } });
    expect(() => generated(object('EnumDateBase', { constructor: { type: DateValue } }))).toThrow(/Mongoose drops a stored path named constructor/);
  });

  it('demonstrates Mongo ignored unique versus SQL supported list uniqueness', () => {
    const Type = object('Unique', {
      key: { type: GraphQLID, extensions: { unique: true } },
      flag: { type: GraphQLBoolean, extensions: { unique: true } },
      tags: { type: new GraphQLList(GraphQLString), extensions: { unique: true } },
      label: { type: GraphQLString, extensions: { unique: true } },
    });
    const model = generated(Type);
    expect(model.schema.path('key').options.unique).toBeUndefined();
    expect(model.schema.path('flag').options.unique).toBeUndefined();
    expect(model.schema.path('tags').options.unique).toBeUndefined();
    expect(model.schema.path('label').options.unique).toBe(true);
    expect(describeDatabase([{ gqltype: Type }]).tables.some((table) => table.uniqueKeys)).toBe(true);
    const Whole = object('Whole', { value: embedded(Type, { unique: true }) });
    expect(() => describeDatabase([{ gqltype: Whole }])).toThrow(/Whole embedded-object uniqueness/);
  });

  it('rejects a type registered with connect() and embedded in another, and keeps the declared id of embedded values', () => {
    const Part = object('Part', { id: { type: GraphQLID }, label: scalar });
    const Root = object('Root', { label: scalar, value: embedded(Part) });
    const shared = createRuntime(createMongoAdapter());
    shared.preventCreatingCollection(true);
    for (const type of [Root, Part]) shared.connect(supplied(type), type, type.name.toLowerCase(), `${type.name.toLowerCase()}s`);
    expect(() => shared.createSchema()).toThrow(`${Root.name}.value embeds ${Part.name}, which is registered with connect()`);

    const Value = object('Value', { id: { type: GraphQLID }, label: scalar });
    const Owner = object('Owner', { label: scalar, value: embedded(Value) });
    const runtime = createRuntime(createMongoAdapter());
    runtime.preventCreatingCollection(true);
    runtime.addNoEndpointType(Value);
    runtime.connect(supplied(Owner), Owner, 'owner', 'owners');
    runtime.createSchema();
    expect(Value.getFields().id.resolve).toBeUndefined();
  });
});
