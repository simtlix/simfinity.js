import { GraphQLID, GraphQLObjectType } from 'graphql';
import { expect, it } from 'vitest';
import { createSQLAdapter } from '../packages/sql/src/adapter.js';
import { postgresPlugin } from '../packages/postgres/src/index.js';

it('a SQL plugin supporting only the original receipt operations does not advertise distributed claims', () => {
  const plugin = postgresPlugin({ pool: { connect() {}, query() {} } });
  const compile = plugin.compileMutationJob;
  plugin.compileMutationJob = (...args) => compile(...args);
  const adapter = createSQLAdapter(plugin);
  const gqltype = new GraphQLObjectType({ name: 'Book', fields: { id: { type: GraphQLID } } });
  adapter.prepare([{ gqltype }], { mutationJobs: true });
  const store = adapter.mutationJobs([adapter.createModel(gqltype)]);
  expect(store.claim).toBeUndefined();
  expect(store.getMany).toBeUndefined();
});
