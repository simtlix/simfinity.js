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
      name, extensions: { concurrency: { mode: 'optimistic' } },
      fields: {
        id: { type: GraphQLID }, title: { type: GraphQLString }, category: { type: Category },
        timestamp: { type: DateTime, extensions: { readOnly: true } },
      },
    });
    const shape = new mongoose.Schema({ title: String, timestamp: Date, version: Number, category: Number },
      { autoCreate: false, autoIndex: false });
    configure?.(shape);
    runtime.connect(configure ? db.model(name, shape) : null, type, 'entry', 'entries');
    const enable = fields => runtime.createSchema(null, null, null, { updateMany: {
      [name]: { fields, updatedAt: 'timestamp', scope: () => ({ conditions: [{ field: 'category', value: 'A' }] }) },
    } });
    return { runtime, enable };
  };

  afterAll(async () => {
    mongoose.deleteModel(/^SetEligibility/);
    await db.destroy();
  });

  it.each([
    ['timestamps', shape => shape.set('timestamps', true)],
    ['trim', shape => shape.path('title').trim()],
    ['enum', shape => shape.path('title').enum('A', 'B')],
    ['validator', shape => shape.path('title').validate(() => false)],
    ['missing path', shape => shape.remove('title')],
    ['incompatible timestamp', shape => shape.add({ timestamp: String })],
    ['immutable timestamp', shape => shape.path('timestamp').immutable(true)],
    ['version validator', shape => shape.path('version').validate(() => false)],
  ])('rejects %s before serving the generated field', (_, configure) => {
    const { enable } = fixture(configure);
    expect(() => enable(['title'])).toThrow(expect.objectContaining({
      extensions: expect.objectContaining({ code: 'UNSUPPORTED_UPDATE_MANY' }),
    }));
  });

  it('keeps ordinary mutations and unrelated fields available', () => {
    const { runtime, enable } = fixture(shape => shape.path('title').trim());
    expect(runtime.createSchema().getMutationType().getFields().updateentry).toBeDefined();
    expect(enable(['category']).getMutationType().getFields().updateManyentry).toBeDefined();
  });

  it('accepts generated scalar, numeric enum, timestamp and version paths', () => {
    expect(fixture().enable(['title', 'category']).getMutationType().getFields().updateManyentry).toBeDefined();
  });
});
