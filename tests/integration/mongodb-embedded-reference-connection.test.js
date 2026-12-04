import {
  afterAll, beforeAll, beforeEach, describe, expect, test,
} from 'vitest';
import mongoose from 'mongoose';
import {
  GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString, graphql,
} from 'graphql';
import { createMongoAdapter, createRuntime } from '../../packages/mongodb/src/index.js';

// #207: a no-endpoint value with a reference of its own (Phone.owner), embedded in an entity whose model
// the application compiles on its own connection. The value is stored inside the entity's documents and
// its reference resolves through Owner's model, so Simfinity compiles no model for it on the global
// mongoose instance. The block opts in with a disposable replica-set URI, never opens the default
// connection, and afterAll drops the database it used whether or not the tests passed.
const uri = process.env.SIMFINITY_MONGODB_URI;
const dbName = `simfinity_embedded_reference_${process.pid}`;
const prefix = 'EmbRef';

const buildRuntime = (connection) => {
  const Owner = new GraphQLObjectType({ name: `${prefix}Owner`, fields: { id: { type: GraphQLID }, name: { type: GraphQLString } } });
  const Phone = new GraphQLObjectType({
    name: `${prefix}Phone`,
    fields: {
      number: { type: GraphQLString },
      owner: { type: Owner, extensions: { relation: { connectionField: 'ownerId' } } },
    },
  });
  const Person = new GraphQLObjectType({
    name: `${prefix}Person`,
    fields: {
      id: { type: GraphQLID },
      name: { type: GraphQLString },
      phones: { type: new GraphQLList(Phone), extensions: { relation: { embedded: true } } },
    },
  });
  const options = { autoCreate: false, autoIndex: false };
  const OwnerModel = connection.model(Owner.name, new mongoose.Schema({ name: String }, options), Owner.name);
  const PersonModel = connection.model(Person.name, new mongoose.Schema({
    name: String, phones: [{ number: String, ownerId: mongoose.Schema.Types.ObjectId }],
  }, options), Person.name);
  const runtime = createRuntime(createMongoAdapter());
  runtime.preventCreatingCollection(true);
  runtime.addNoEndpointType(Phone);
  runtime.connect(OwnerModel, Owner, 'embrefowner', 'embrefowners');
  runtime.connect(PersonModel, Person, 'embrefperson', 'embrefpeople');
  // A custom mutation passes no model, so its owned session comes from the registered models' client
  // only while nothing is compiled on the default connection.
  runtime.registerMutation('EmbRefImport', 'Saves a person with the owned session', null, GraphQLString,
    async (_input, session, context) => {
      await runtime.saveObject(Person.name, { name: 'Imported', phones: [] }, session, context);
      return 'imported';
    });
  const schema = runtime.createSchema();
  return {
    runtime, schema, Phone, OwnerModel, PersonModel,
  };
};

describe.skipIf(!uri)('a no-endpoint value with a reference, inside an entity on its own connection (#207)', () => {
  let connection;
  let fixture;
  let bufferTimeoutMS;
  const selection = 'id name phones { number owner { id name } }';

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
    fixture = buildRuntime(connection);
    await fixture.OwnerModel.createCollection();
    await fixture.PersonModel.createCollection();
  }, 30000);

  beforeEach(async () => {
    await fixture.PersonModel.deleteMany({});
    await fixture.OwnerModel.deleteMany({});
  });

  afterAll(async () => {
    if (connection) {
      await connection.dropDatabase().catch(() => {});
      await connection.close();
    }
    mongoose.set('bufferTimeoutMS', bufferTimeoutMS);
  });

  test('creates, updates, reads and filters through the reference without a model for the value', async () => {
    expect(fixture.runtime.getModel(fixture.Phone)).toBeNull();
    const [ann, bob] = await fixture.OwnerModel.create([{ name: 'Ann' }, { name: 'Bob' }]);

    const { addembrefperson: added } = await expectData(`mutation { addembrefperson(input: {
      name: "Carla", phones: [{ number: "123", owner: { id: "${ann.id}" } }]
    }) { ${selection} } }`);
    expect(added.phones).toEqual([{ number: '123', owner: { id: ann.id, name: 'Ann' } }]);

    const { updateembrefperson: updated } = await expectData(`mutation { updateembrefperson(input: {
      id: "${added.id}", phones: [{ number: "456", owner: { id: "${bob.id}" } }, { number: "789", owner: { id: "${ann.id}" } }]
    }) { ${selection} } }`);
    const expected = {
      id: added.id,
      name: 'Carla',
      phones: [{ number: '456', owner: { id: bob.id, name: 'Bob' } }, { number: '789', owner: { id: ann.id, name: 'Ann' } }],
    };
    expect(updated).toEqual(expected);

    const stored = await fixture.PersonModel.collection.findOne({ _id: new mongoose.Types.ObjectId(added.id) });
    expect(stored.phones.map(({ ownerId }) => String(ownerId))).toEqual([bob.id, ann.id]);
    expect((await expectData(`{ embrefperson(id: "${added.id}") { ${selection} } }`)).embrefperson).toEqual(expected);
    expect((await expectData('{ embrefpeople(phones: { terms: [{ path: "owner.name", operator: EQ, value: "Bob" }] }) { name } }'))
      .embrefpeople).toEqual([{ name: 'Carla' }]);

    // Only the entities' collections exist, and the default connection was never opened or given a model.
    const collections = (await connection.db.listCollections().toArray()).map(({ name }) => name).sort();
    expect(collections).toEqual([`${prefix}Owner`, `${prefix}Person`]);
    expect(mongoose.connection.readyState).toBe(0);
    expect(mongoose.modelNames().filter((name) => name.startsWith(prefix))).toEqual([]);
  });

  test('runs a custom mutation with a session on the connection of the supplied models', async () => {
    expect((await expectData('mutation { EmbRefImport }')).EmbRefImport).toBe('imported');
    expect((await fixture.PersonModel.collection.find({}).toArray()).map(({ name }) => name)).toEqual(['Imported']);
    expect(mongoose.connection.readyState).toBe(0);
  });
});
