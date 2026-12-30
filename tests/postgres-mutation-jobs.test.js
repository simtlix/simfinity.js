import { describe, expect, it } from 'vitest';
import { GraphQLID, GraphQLObjectType } from 'graphql';
import { createSQLAdapter } from '../packages/sql/src/adapter.js';
import { bindPlugin } from '../packages/sql/src/plugin.js';
import { describeDatabase, postgresPlugin } from '../packages/postgres/src/index.js';

const schema = 'jobs"schema';
const pool = { connect() {}, query() {} };
const registrations = [{ gqltype: new GraphQLObjectType({ name: 'Product', fields: { id: { type: GraphQLID } } }) }];

describe('SQL mutation job capability', () => {
  it('includes job storage in the managed and exported schema only when opted in at preparation', () => {
    const plain = createSQLAdapter(postgresPlugin({ pool, schema }));
    plain.prepare(registrations);
    expect(plain.describeDatabase().tables.map(({ name }) => name)).toEqual(['Product']);
    expect(() => plain.prepare(registrations, { mutationJobs: true })).toThrow(expect.objectContaining({ extensions: expect.objectContaining({ code: 'SCHEMA_ALREADY_CREATED' }) }));

    const adapter = createSQLAdapter(postgresPlugin({ pool, schema }));
    adapter.prepare(registrations, { mutationJobs: true });
    adapter.prepare(registrations);
    expect(adapter.describeDatabase()).toEqual(describeDatabase(registrations, { schema, mutationJobs: true }));
    expect(adapter.compileDatabaseSchema().join('\n')).toContain('CREATE TABLE "jobs""schema"."__simfinity_mutation_jobs"');
    expect(() => adapter.mutationJobs([{ name: 'foreign' }])).toThrow('transaction');
  });

  it('binds an optional compiler once and rejects missing support before any schema changes', () => {
    const plugin = postgresPlugin({ pool, schema });
    const bound = bindPlugin(plugin);
    expect(typeof bound.compileMutationJob).toBe('function');
    plugin.compileMutationJob = 42;
    expect(() => bindPlugin(plugin)).toThrow('compileMutationJob');
    delete plugin.compileMutationJob;
    const adapter = createSQLAdapter(plugin);
    expect(() => adapter.prepare(registrations, { mutationJobs: true })).toThrow(expect.objectContaining({ extensions: expect.objectContaining({ code: 'UNSUPPORTED_SQL_CAPABILITY' }) }));
    expect(() => adapter.prepare(registrations)).not.toThrow();
  });
});
