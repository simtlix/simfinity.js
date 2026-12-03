import {
  afterAll, beforeAll, beforeEach, describe, expect, test,
} from 'vitest';
import mongoose from 'mongoose';
import {
  GraphQLBoolean, GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, graphql,
} from 'graphql';
import { createMongoAdapter, createRuntime } from '../../packages/mongodb/src/index.js';

// #201: a no-endpoint container whose only relations are embedded lists, embedded in an entity whose
// model the application compiles on its own connection. The container is stored inside the entity's
// documents, so Simfinity must not compile a model for it on the global mongoose instance.
// The database block opts in with a disposable replica-set URI. It never opens the default
// connection, and afterAll drops the database it used whether or not the tests passed.
const uri = process.env.SIMFINITY_MONGODB_URI;
const dbName = `simfinity_embedded_container_${process.pid}`;
const embedded = { relation: { embedded: true } };

// Separate GraphQL types with the same names for each runtime, as a factory function gives them.
const buildTypes = (prefix) => {
  const EmailChannel = new GraphQLObjectType({
    name: `${prefix}EmailChannel`,
    fields: { address: { type: GraphQLString }, primary: { type: GraphQLBoolean } },
  });
  const PhoneChannel = new GraphQLObjectType({
    name: `${prefix}PhoneChannel`,
    fields: { number: { type: GraphQLString }, kind: { type: GraphQLString } },
  });
  const Channels = new GraphQLObjectType({
    name: `${prefix}Channels`,
    fields: {
      emails: { type: new GraphQLList(EmailChannel), extensions: embedded },
      phones: { type: new GraphQLList(PhoneChannel), extensions: embedded },
    },
  });
  const Contact = new GraphQLObjectType({
    name: `${prefix}Contact`,
    fields: {
      id: { type: GraphQLID },
      name: { type: GraphQLString },
      channels: { type: Channels, extensions: embedded },
    },
  });
  return {
    EmailChannel, PhoneChannel, Channels, Contact,
  };
};

// The application's own model, on its dedicated connection.
const contactModel = (connection, name) => connection.model(name, new mongoose.Schema({
  name: String,
  channels: {
    emails: [{ address: String, primary: Boolean }],
    phones: [{ number: String, kind: String }],
  },
}, { autoCreate: false, autoIndex: false }), name);

const buildRuntime = (connection, prefix, register = () => {}) => {
  const types = buildTypes(prefix);
  const Contact = contactModel(connection, types.Contact.name);
  const runtime = createRuntime(createMongoAdapter());
  runtime.preventCreatingCollection(true);
  runtime.addNoEndpointType(types.EmailChannel);
  runtime.addNoEndpointType(types.PhoneChannel);
  runtime.addNoEndpointType(types.Channels);
  const endpoint = prefix.toLowerCase();
  runtime.connect(Contact, types.Contact, `${endpoint}contact`, `${endpoint}contacts`);
  register(runtime, types);
  const schema = runtime.createSchema();
  return {
    runtime, schema, types, Contact, endpoint,
  };
};

const ownNames = (prefix) => mongoose.modelNames().filter((name) => name.startsWith(prefix));

describe('a no-endpoint container of embedded lists inside an entity on its own connection (#201)', () => {
  test('compiles no model on the global mongoose instance', () => {
    const connection = mongoose.createConnection();
    const { runtime, types } = buildRuntime(connection, 'ContainerGlobal');
    expect(ownNames('ContainerGlobal')).toEqual([]);
    expect(runtime.getModel(types.Channels)).toBeFalsy();
    expect(runtime.getModel(types.EmailChannel)).toBeFalsy();
    expect(runtime.getModel(types.PhoneChannel)).toBeFalsy();
    // Only the application's own model, on its own connection.
    expect(connection.modelNames()).toEqual(['ContainerGlobalContact']);
  });

  test('lets two runtimes in one process register the same container type', () => {
    const first = buildRuntime(mongoose.createConnection(), 'ContainerTwice');
    const second = buildRuntime(mongoose.createConnection(), 'ContainerTwice');
    expect(first.schema.getType('ContainerTwiceChannels')).toBe(first.types.Channels);
    expect(second.schema.getType('ContainerTwiceChannels')).toBe(second.types.Channels);
    expect(ownNames('ContainerTwice')).toEqual([]);
  });
});

describe.skipIf(!uri)('a no-endpoint container of embedded lists against a database (#201)', () => {
  let connection;
  let fixture;
  let bufferTimeoutMS;
  const selection = 'id name channels { emails { address primary } phones { number kind } }';

  const expectData = async (source) => {
    const result = await graphql({ schema: fixture.schema, source, contextValue: {} });
    expect(result.errors).toBeUndefined();
    return result.data;
  };

  beforeAll(async () => {
    bufferTimeoutMS = mongoose.get('bufferTimeoutMS');
    // A request that waits for the unopened default connection fails fast instead of hanging.
    mongoose.set('bufferTimeoutMS', 1500);
    connection = await mongoose.createConnection(uri, {
      dbName, autoCreate: false, autoIndex: false, serverSelectionTimeoutMS: 5000,
    }).asPromise();
    // A custom mutation passes no model, so its owned session comes from the registered models'
    // client only while nothing is compiled on the default connection.
    fixture = buildRuntime(connection, 'ContainerDb', (runtime, types) => {
      runtime.registerMutation('ContainerDbImport', 'Saves a contact with the owned session', null, GraphQLString,
        async (_input, session, context) => {
          await runtime.saveObject(types.Contact.name, {
            name: 'Imported', channels: { emails: [{ address: 'imported@example.com', primary: true }], phones: [] },
          }, session, context);
          return 'imported';
        });
    });
    await fixture.Contact.createCollection();
  }, 30000);

  beforeEach(async () => {
    await fixture.Contact.deleteMany({});
  });

  afterAll(async () => {
    if (connection) {
      await connection.dropDatabase().catch(() => {});
      await connection.close();
    }
    mongoose.set('bufferTimeoutMS', bufferTimeoutMS);
  });

  test('creates, updates the embedded lists and reads the entity without a container collection', async () => {
    const { endpoint } = fixture;
    const { [`add${endpoint}contact`]: added } = await expectData(`mutation { add${endpoint}contact(input: {
      name: "Ann",
      channels: {
        emails: [{ address: "ann@example.com", primary: true }],
        phones: [{ number: "123", kind: "home" }]
      }
    }) { ${selection} } }`);
    expect(added).toMatchObject({
      name: 'Ann',
      channels: {
        emails: [{ address: 'ann@example.com', primary: true }],
        phones: [{ number: '123', kind: 'home' }],
      },
    });

    const { [`update${endpoint}contact`]: updated } = await expectData(`mutation { update${endpoint}contact(input: {
      id: "${added.id}",
      channels: {
        emails: [{ address: "ann@example.org", primary: false }, { address: "ann@example.net", primary: true }],
        phones: [{ number: "456", kind: "work" }]
      }
    }) { ${selection} } }`);
    const expected = {
      id: added.id,
      name: 'Ann',
      channels: {
        emails: [{ address: 'ann@example.org', primary: false }, { address: 'ann@example.net', primary: true }],
        phones: [{ number: '456', kind: 'work' }],
      },
    };
    expect(updated).toEqual(expected);

    const stored = await fixture.Contact.collection.findOne({ _id: new mongoose.Types.ObjectId(added.id) });
    expect(stored.channels.emails.map(({ address }) => address)).toEqual(['ann@example.org', 'ann@example.net']);
    expect(stored.channels.phones.map(({ number }) => number)).toEqual(['456']);

    expect((await expectData(`{ ${endpoint}contact(id: "${added.id}") { ${selection} } }`))[`${endpoint}contact`])
      .toEqual(expected);
    expect((await expectData(`{ ${endpoint}contacts { ${selection} } }`))[`${endpoint}contacts`]).toEqual([expected]);

    // Only the entity's collection exists, with no index beyond _id, and the default connection was
    // never opened or given a model for the container.
    const collections = (await connection.db.listCollections().toArray()).map(({ name }) => name);
    expect(collections).toEqual(['ContainerDbContact']);
    expect((await fixture.Contact.collection.indexes()).map(({ key }) => key)).toEqual([{ _id: 1 }]);
    expect(mongoose.connection.readyState).toBe(0);
    expect(ownNames('ContainerDb')).toEqual([]);
  });

  test('runs a custom mutation with a session on the connection of the supplied model', async () => {
    expect((await expectData('mutation { ContainerDbImport }')).ContainerDbImport).toBe('imported');
    const stored = await fixture.Contact.collection.find({}).toArray();
    expect(stored.map(({ name, channels }) => [name, channels.emails.map(({ address }) => address)]))
      .toEqual([['Imported', ['imported@example.com']]]);
    expect(mongoose.connection.readyState).toBe(0);
  });
});
