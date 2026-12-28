import { expect, it } from 'vitest';
import { GraphQLID, GraphQLObjectType, GraphQLString, graphql, parse, subscribe, validateSchema } from 'graphql';
import { auth, createRuntime } from '@simtlix/simfinity-core';

const entity = name => new GraphQLObjectType({
  name,
  fields: { id: { type: GraphQLID }, entityChanged: { type: GraphQLString } },
});
const build = api => api.createSchema(null, null, null, { entityChanges: true });
const fixture = () => {
  const api = createRuntime({
    createModel: () => ({}), enqueueAfterCommit: () => false,
    find: () => [{ _id: '1', entityChanged: 'renewed' }],
  }, { schemaVariants: {} });
  api.connect(null, entity('Subscription'), 'subscription', 'subscriptions');
  let listener;
  const transport = {
    publish(_route, event) { listener(event); },
    subscribe(_route, receive) {
      listener = receive;
      return () => { listener = undefined; };
    },
  };
  api.configureEntityChanges({ namespace: 'app', revision: 'v1', transport, onError() {} });
  return { api, emit: () => transport.publish(null, { kind: 'UPDATED', id: '1' }) };
};

it('keeps domain Subscription permissions separate from the subscription root in original schemas and variants', async () => {
  const { api, emit } = fixture();
  const original = build(api);
  const variant = api.sealSchemaFamily(original).createVariant({
    revision: 'v2', fields: [{ owner: 'Subscription', name: 'label', type: GraphQLString, resolve: () => 'plan' }],
  }).schema;
  const plugin = auth.createAuthPlugin({
    RootQueryType: { subscriptions: auth.allow() },
    Subscription: { id: auth.requireRole(['reader', 'watcher']), entityChanged: auth.requireRole('reader') },
    RootSubscriptionType: { entityChanged: auth.requireRole(['watcher', 'no-id']) },
  });
  for (const schema of [original, variant]) {
    expect(validateSchema(schema)).toEqual([]);
    expect(schema.getSubscriptionType().name).toBe('RootSubscriptionType');
    plugin.onSchemaChange({ schema });
    const read = role => graphql({ schema, source: '{ subscriptions { entityChanged } }', contextValue: { user: { role } } });
    const watch = role => subscribe({
      schema, document: parse('subscription { entityChanged(entityType: "Subscription") }'), contextValue: { user: { role } },
    });
    expect((await read('reader')).data).toEqual({ subscriptions: [{ entityChanged: 'renewed' }] });
    expect((await read('watcher')).errors[0].extensions.code).toBe('FORBIDDEN');
    expect((await watch('reader')).errors[0].extensions.code).toBe('FORBIDDEN');
    expect((await watch('no-id')).errors[0].extensions.code).toBe('FORBIDDEN');
    const stream = await watch('watcher');
    expect(stream.errors).toBeUndefined();
    emit();
    expect(await stream.next()).toEqual({ done: false, value: { data: { entityChanged: 'UPDATED' } } });
    await stream.return();
  }
});

it('skips occupied fallback names without changing the application types', () => {
  const { api } = fixture();
  const plan = entity('RootSubscriptionType');
  api.connect(null, plan, 'plan', 'plans');
  const schema = build(api);
  expect(validateSchema(schema)).toEqual([]);
  expect(schema.getType('RootSubscriptionType')).toBe(plan);
  expect(schema.getSubscriptionType().name).toBe('RootSubscriptionType2');
});
