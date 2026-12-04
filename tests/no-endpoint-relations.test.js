// #207: a type registered with addNoEndpointType() is an embedded value, stored inside the type that
// embeds it. It may reference entities and gets no model of its own; no non-embedded relation may
// target it, and a type registered with connect() is never embedded.
import {
  afterEach, describe, expect, test, vi,
} from 'vitest';
import mongoose from 'mongoose';
import {
  GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString,
} from 'graphql';
import { createRuntime } from '../packages/core/src/index.js';
import { createMongoAdapter } from '../packages/mongodb/src/mongo/adapter.js';
import { createPostgres, describeDatabase } from '../packages/postgres/src/index.js';

let seq = 0;
const backends = {
  core: () => {
    const adapter = { prepare: vi.fn(), createModel: vi.fn((gqltype) => ({ name: gqltype.name })) };
    return { runtime: createRuntime(adapter), adapter };
  },
  mongodb: () => {
    const adapter = createMongoAdapter();
    vi.spyOn(adapter, 'prepare');
    const runtime = createRuntime(adapter);
    runtime.preventCreatingCollection(true);
    return { runtime, adapter: { prepare: adapter.prepare } };
  },
  'mongodb transactional': () => {
    const adapter = createMongoAdapter({ referentialIntegrity: 'transactional' });
    vi.spyOn(adapter, 'prepare');
    const runtime = createRuntime(adapter);
    runtime.preventCreatingCollection(true);
    return { runtime, adapter: { prepare: adapter.prepare } };
  },
  postgres: () => {
    const runtime = createPostgres({ pool: { connect: vi.fn(), query: vi.fn() }, schema: `no_endpoint_${seq}` });
    return { runtime, adapter: null };
  },
};

const ref = (connectionField) => ({ relation: { embedded: false, ...(connectionField ? { connectionField } : {}) } });
const embedded = { relation: { embedded: true } };
const object = (name, fields) => new GraphQLObjectType({ name, fields });
const lower = (type) => type.name.toLowerCase();
const connect = (runtime, ...types) => {
  for (const type of types) runtime.connect(null, type, lower(type), `${lower(type)}s`);
};
const invalidModel = (message) => expect.objectContaining({
  message, extensions: expect.objectContaining({ code: 'INVALID_MODEL', status: 400 }),
});
const referencesValue = (field, target) => invalidModel(`${field} references ${target}, which is registered with `
  + `addNoEndpointType(); register ${target} with connect(), or embed it`);
const embedsEntity = (field, target) => invalidModel(`${field} embeds ${target}, which is registered with connect(); `
  + `embed a type registered with addNoEndpointType(), or make ${field} a reference`);
const ownModels = (prefix) => mongoose.modelNames().filter((name) => name.startsWith(prefix));

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of ownModels('Ner')) mongoose.deleteModel(name);
});

describe.each(Object.keys(backends))('relations of no-endpoint types on %s', (backend) => {
  const build = () => {
    seq += 1;
    return backends[backend]();
  };
  const prefix = () => `Ner${seq}`;
  const expectRejected = ({ runtime, adapter }, error) => {
    expect(() => runtime.createSchema()).toThrow(error);
    // Rejected before the adapter prepares storage or any model is built.
    if (adapter) expect(adapter.prepare).not.toHaveBeenCalled();
    if (adapter?.createModel) expect(adapter.createModel).not.toHaveBeenCalled();
    expect(ownModels(prefix())).toEqual([]);
  };

  test('rejects a reference to a no-endpoint type', () => {
    const fixture = build();
    const Address = object(`${prefix()}Address`, { id: { type: GraphQLID }, street: { type: GraphQLString } });
    const Person = object(`${prefix()}Person`, {
      id: { type: GraphQLID }, name: { type: GraphQLString }, address: { type: Address, extensions: ref('addressId') },
    });
    fixture.runtime.addNoEndpointType(Address);
    connect(fixture.runtime, Person);
    expectRejected(fixture, referencesValue(`${Person.name}.address`, Address.name));
  });

  test('rejects a referenced collection whose items are a no-endpoint type', () => {
    const fixture = build();
    const Chapter = object(`${prefix()}Chapter`, () => ({
      id: { type: GraphQLID }, title: { type: GraphQLString }, book: { type: Book, extensions: ref() },
    }));
    const Book = object(`${prefix()}Book`, () => ({
      id: { type: GraphQLID }, title: { type: GraphQLString }, chapters: { type: new GraphQLList(Chapter), extensions: ref('book') },
    }));
    fixture.runtime.addNoEndpointType(Chapter);
    connect(fixture.runtime, Book);
    expectRejected(fixture, referencesValue(`${Book.name}.chapters`, Chapter.name));
  });

  test('rejects a reference between no-endpoint types', () => {
    const fixture = build();
    const Note = object(`${prefix()}Note`, () => ({
      text: { type: GraphQLString }, reply: { type: Note, extensions: ref('replyId') },
    }));
    const Ticket = object(`${prefix()}Ticket`, { id: { type: GraphQLID }, note: { type: Note, extensions: embedded } });
    fixture.runtime.addNoEndpointType(Note);
    connect(fixture.runtime, Ticket);
    expectRejected(fixture, referencesValue(`${Note.name}.reply`, Note.name));
  });

  test.each([['an object', false], ['a list', true]])('rejects a connect() type embedded as %s', (label, list) => {
    const fixture = build();
    const Part = object(`${prefix()}Part`, { id: { type: GraphQLID }, name: { type: GraphQLString } });
    const Machine = object(`${prefix()}Machine`, {
      id: { type: GraphQLID }, part: { type: list ? new GraphQLList(Part) : Part, extensions: embedded },
    });
    connect(fixture.runtime, Part, Machine);
    expectRejected(fixture, embedsEntity(`${Machine.name}.part`, Part.name));
  });

  test('keeps an embedded value that references entities, without a model of its own', () => {
    const { runtime } = build();
    const Owner = object(`${prefix()}Owner`, { id: { type: GraphQLID }, name: { type: GraphQLString } });
    const Phone = object(`${prefix()}Phone`, { number: { type: GraphQLString }, owner: { type: Owner, extensions: ref('ownerId') } });
    const Person = object(`${prefix()}Person`, {
      id: { type: GraphQLID }, name: { type: GraphQLString }, phones: { type: new GraphQLList(Phone), extensions: embedded },
    });
    runtime.addNoEndpointType(Phone);
    connect(runtime, Owner, Person);
    const schema = runtime.createSchema();

    expect(schema.getType(`${Person.name}Input`).getFields().phones).toBeDefined();
    expect(runtime.getModel(Phone)).toBeNull();
    expect(runtime.getModel(Owner)).toBeTruthy();
    if (backend.startsWith('mongodb')) expect(ownModels(prefix()).sort()).toEqual([Owner.name, Person.name]);
    if (backend === 'postgres') {
      const tables = runtime.describeDatabase().tables;
      expect(tables.map((table) => table.name).filter((name) => name.includes('Phone'))).toEqual([]);
      expect(tables.find((table) => table.name === `${Person.name}__phones`).columns.map((column) => column.name))
        .toContain('ownerId');
    }
  });
});

describe('low-level PostgreSQL description', () => {
  test('describeDatabase(registrations) rejects a reference to a no-endpoint registration', () => {
    const Address = object('NerLowAddress', { street: { type: GraphQLString } });
    const Person = object('NerLowPerson', { id: { type: GraphQLID }, address: { type: Address, extensions: ref('addressId') } });
    expect(() => describeDatabase([{ gqltype: Person, endpoint: true }, { gqltype: Address, endpoint: false }]))
      .toThrow(referencesValue('NerLowPerson.address', 'NerLowAddress'));
    expect(describeDatabase([{ gqltype: Person, endpoint: true }, { gqltype: Address, endpoint: true }]).tables
      .map((table) => table.name)).toEqual(expect.arrayContaining(['NerLowAddress', 'NerLowPerson']));
  });
});

describe('embedded values with references on MongoDB', () => {
  const types = (prefix, connectionField = 'ownerId') => {
    const Owner = object(`${prefix}Owner`, { id: { type: GraphQLID }, name: { type: GraphQLString } });
    const Phone = object(`${prefix}Phone`, { number: { type: GraphQLString }, owner: { type: Owner, extensions: ref(connectionField) } });
    const Person = object(`${prefix}Person`, {
      id: { type: GraphQLID }, phones: { type: new GraphQLList(Phone), extensions: embedded },
    });
    return { Owner, Phone, Person };
  };
  const register = (prefix, connectionField) => {
    const { Owner, Phone, Person } = types(prefix, connectionField);
    const connection = mongoose.createConnection();
    const runtime = createRuntime(createMongoAdapter());
    runtime.preventCreatingCollection(true);
    runtime.addNoEndpointType(Phone);
    for (const type of [Owner, Person]) {
      const model = connection.model(type.name, new mongoose.Schema({ name: String }, { autoCreate: false, autoIndex: false }));
      runtime.connect(model, type, lower(type), `${lower(type)}s`);
    }
    return { runtime, connection };
  };

  test('compiles nothing on the global mongoose instance, so two runtimes register the same types', () => {
    const first = register('NerTwice');
    const second = register('NerTwice');
    expect(() => first.runtime.createSchema()).not.toThrow();
    expect(() => second.runtime.createSchema()).not.toThrow();
    expect(ownModels('NerTwice')).toEqual([]);
    expect(first.connection.modelNames().sort()).toEqual(['NerTwiceOwner', 'NerTwicePerson']);
  });

  test('still checks the storage of an embedded value with references', () => {
    const { runtime } = register('NerConstructor', 'constructor');
    expect(() => runtime.createSchema()).toThrow(invalidModel(
      expect.stringMatching(/^NerConstructorPhone\.owner cannot be stored on MongoDB/),
    ));
    expect(ownModels('NerConstructor')).toEqual([]);
  });
});
