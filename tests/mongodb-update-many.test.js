import { GraphQLEnumType, GraphQLID, GraphQLObjectType, GraphQLScalarType, GraphQLString } from 'graphql';
import mongoose from 'mongoose';
import { afterAll, describe, expect, it } from 'vitest';
import { createMongoAdapter, createRuntime } from '@simtlix/simfinity-js';

describe('MongoDB set update schema eligibility', () => {
  const db = mongoose.createConnection();
  let sequence = 0;
  const fixture = (configure) => {
    const name = `SetEligibility${sequence++}`;
    const runtime = createRuntime(createMongoAdapter());
    runtime.preventCreatingCollection(true);
    const DateTime = new GraphQLScalarType({ name: 'DateTime', serialize: value => value.toISOString() });
    const Category = new GraphQLEnumType({ name: 'Category', values: { A: { value: 1 }, B: { value: 2 } } });
    const type = new GraphQLObjectType({
      name, extensions: { concurrency: { mode: 'optimistic' }, updateMany: { updatedAt: 'timestamp' } },
      fields: {
        id: { type: GraphQLID }, title: { type: GraphQLString }, category: { type: Category },
        timestamp: { type: DateTime, extensions: { readOnly: true } },
      },
    });
    const shape = new mongoose.Schema({ title: String, timestamp: Date, version: Number, category: Number },
      { autoCreate: false, autoIndex: false });
    configure?.(shape);
    runtime.connect(configure ? db.model(name, shape) : null, type, 'entry', 'entries');
    return runtime.createSchema().getMutationType().getFields();
  };
  const patchFields = roots => {
    expect(roots.updateManyentry).toBeDefined();
    return Object.keys(roots.updateManyentry.args.find(arg => arg.name === 'patch').type.ofType.getFields());
  };

  afterAll(async () => {
    mongoose.deleteModel(/^SetEligibility/);
    await db.destroy();
  });

  it.each([
    ['trim', shape => shape.path('title').trim()],
    ['enum', shape => shape.path('title').enum('A', 'B')],
    ['validator', shape => shape.path('title').validate(() => false)],
    ['missing path', shape => shape.remove('title')],
    ['getter', shape => shape.path('title').get(value => value)],
    ['immutable path', shape => shape.path('title').immutable(true)],
    ['custom cast', shape => shape.path('title').castFunction(value => value)],
    ['reference', shape => shape.path('title').ref('Other')],
    ['reference selector', shape => shape.add({ target: { type: String, refPath: 'title' } })],
  ])('excludes just the field with a Mongoose %s from the generated patch', (_, configure) => {
    const roots = fixture(configure);
    expect(patchFields(roots)).toEqual(['category']);
    expect(roots.updateentry.args.find(arg => arg.name === 'input').type.ofType.getFields().title).toBeDefined();
  });

  it.each([
    ['timestamps', shape => shape.set('timestamps', true)],
    ['incompatible timestamp', shape => shape.add({ timestamp: String })],
    ['immutable timestamp', shape => shape.path('timestamp').immutable(true)],
    ['version validator', shape => shape.path('version').validate(() => false)],
    ['aggregate hook', shape => shape.pre('aggregate', function () {})],
    ['update hook', shape => shape.pre('findOneAndUpdate', function () {})],
    ['computed reference', shape => shape.add({ target: { type: String, refPath: () => 'title' } })],
    ['no eligible paths', shape => { shape.path('title').trim(); shape.path('category').min(1); }],
  ])('omits just the set mutation for a model with %s', (_, configure) => {
    const roots = fixture(configure);
    expect(roots.updateentry).toBeDefined();
    expect(roots.updateManyentry).toBeUndefined();
  });

  it('accepts generated scalar, numeric enum, timestamp and version paths', () => {
    expect(patchFields(fixture())).toEqual(['title', 'category']);
  });
});
