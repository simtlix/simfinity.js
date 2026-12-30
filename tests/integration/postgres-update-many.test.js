import { randomUUID } from 'node:crypto';
import { GraphQLBoolean, GraphQLEnumType, GraphQLID, GraphQLInt, GraphQLObjectType, GraphQLScalarType, GraphQLString } from 'graphql';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSQLAdapter } from '../../packages/sql/src/adapter.js';
import { postgresPlugin } from '../../packages/postgres/src/index.js';

const uri = process.env.SIMFINITY_POSTGRES_URI;
const condition = (field, value) => ({ conditions: [{ field, value }] });
const scope = { AND: [condition('workspace', 'mine'), condition('editable', true), {
  OR: [condition('kind', 1), condition('kind', 2)],
}] };

describe.skipIf(!uri)('PostgreSQL set updates', () => {
  let pool;
  const schemas = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: uri, max: 4 }); });
  afterAll(async () => {
    for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  });
  const setup = async (versioned = false) => {
    const schema = `batch_${randomUUID().replaceAll('-', '')}`;
    schemas.push(schema);
    const target = `"${schema}"."Product"`;
    const DateTime = new GraphQLScalarType({ name: 'DateTime' });
    const Category = new GraphQLEnumType({ name: 'Category', values: { OLD: { value: 'NEW' }, NEW: { value: 'stored' } } });
    const type = new GraphQLObjectType({
      name: 'Product', extensions: versioned ? { concurrency: { mode: 'optimistic' } } : {},
      fields: {
        id: { type: GraphQLID }, workspace: { type: GraphQLString }, editable: { type: GraphQLBoolean },
        kind: { type: GraphQLInt }, label: { type: GraphQLString }, ownerId: { type: GraphQLID }, _hidden: { type: GraphQLString },
        category: { type: Category }, state: { type: Category }, updatedAt: { type: DateTime, extensions: { readOnly: true } },
      },
    });
    const statements = [];
    const plugin = postgresPlugin({ pool, schema });
    const adapter = createSQLAdapter({ ...plugin, driver: {
      ...plugin.driver,
      query(config, statement, client) {
        statements.push({ ...statement, client });
        return plugin.driver.query(config, statement, client);
      },
    } });
    adapter.prepare([{ gqltype: type, stateMachine: { initialState: Category.getValue('OLD') } }]);
    const model = adapter.createModel(type);
    await adapter.initialize();
    const write = (session, patch, where = scope, options = { versioned }) => adapter.updateMany(model, type, where, patch, session, options);
    const apply = (...args) => adapter.withTransaction(null, session => write(session, ...args));
    return { adapter, model, target, write, apply, statements };
  };

  it('uses one parameterized, session-bound statement without selecting IDs and counts no-ops', async () => {
    const { target, apply, statements } = await setup();
    const label = 'don\'t interpolate this';
    await pool.query(`INSERT INTO ${target} (workspace, editable, kind, label)
      SELECT 'mine', true, n % 3, CASE WHEN n % 2 = 0 THEN $1::text ELSE NULL END FROM generate_series(1, 6000) n`, [label]);
    await pool.query(`INSERT INTO ${target} (workspace, editable, kind) VALUES ('other', true, 1), ('mine', false, 2)`);
    expect(await apply({ label })).toEqual({ matchedCount: 4000, modifiedCount: 2000 });
    expect(statements).toHaveLength(1);
    const [{ text, values, client }] = statements;
    expect(client).toBeTruthy();
    expect(text.match(/\bUPDATE\b/g)).toHaveLength(1);
    expect(text).not.toMatch(/\bid\b|\bLIMIT\b|\bOFFSET\b/i);
    expect(text).not.toContain(label);
    expect(values).toContain(label);
    expect((await pool.query(`SELECT count(*)::int AS n FROM ${target} WHERE label IS NOT NULL AND (workspace <> 'mine' OR NOT editable)`)).rows).toEqual([{ n: 0 }]);
    expect(await apply({ label })).toEqual({ matchedCount: 4000, modifiedCount: 0 });
    expect(await apply({ label }, { workspace: { value: 'missing' } })).toEqual({ matchedCount: 0, modifiedCount: 0 });
  });

  it('uses query enum names for filters and internal enum values and trusted timestamps for the actual write', async () => {
    const { model, target, adapter } = await setup();
    const initial = { workspace: 'mine', editable: true, kind: 2, category: 'stored' };
    await model.create(initial);
    await model.create({ ...initial, editable: false });
    await model.create({ ...initial, workspace: 'other' });
    const when = new Date('2026-11-10T22:11:00.025Z');
    const args = { AND: [condition('category', 'NEW'), scope] };
    const variant = new GraphQLObjectType(model.gqltype.toConfig());
    const counts = await adapter.withTransaction(null, session => adapter.updateMany(
      model, variant, args, { category: 'NEW', updatedAt: when }, session, { versioned: false },
    ));
    expect(counts).toEqual({ matchedCount: 1, modifiedCount: 1 });
    expect((await pool.query(`SELECT category, "updatedAt" FROM ${target} WHERE "updatedAt" IS NOT NULL`)).rows)
      .toEqual([{ category: 'NEW', updatedAt: when }]);
  });

  it('rejects invalid sessions, patch shapes, missing predicates and downgraded version options before I/O', async () => {
    const { write, apply, statements } = await setup(true);
    await expect(write(null, { label: 'after' })).rejects.toMatchObject({ extensions: { code: 'INVALID_SESSION' } });
    for (const patch of [{ state: 'stored' }, { ownerId: randomUUID() }, { _hidden: 'secret' }, { id: randomUUID() }, { version: 1 }, { label: null }, { unknown: 1 }, {}]) {
      await expect(apply(patch)).rejects.toMatchObject({ extensions: { code: 'UNSUPPORTED_UPDATE_MANY' } });
    }
    await expect(apply({ kind: '1' })).rejects.toThrow();
    await expect(apply({ label: 'after' }, scope, { versioned: false })).rejects.toMatchObject({ extensions: { code: 'UNSUPPORTED_UPDATE_MANY' } });
    await expect(apply({ label: 'after' }, {})).rejects.toThrow();
    await expect(apply({ label: 'after' }, { ...scope, pagination: { page: 1, size: 1 } })).rejects.toThrow();
    expect(statements).toHaveLength(0);
  });

  it('advances every matched managed version, including equal data, and makes a stale ordinary write fail', async () => {
    const { model, apply } = await setup(true);
    const old = await model.create({ workspace: 'mine', editable: true, kind: 1, label: 'unchanged' });
    await model.create({ workspace: 'mine', editable: true, kind: 2, label: 'before' });
    expect(await apply({ label: 'unchanged' })).toEqual({ matchedCount: 2, modifiedCount: 2 });
    expect(await model.findById(old.id)).toMatchObject({ version: 2 });
    await expect(model.update(old.id, { version: 1, label: 'stale' })).rejects.toMatchObject({ extensions: { code: 'VERSION_CONFLICT' } });
  });

  it.each([
    [Number.MAX_SAFE_INTEGER, 'VERSION_EXHAUSTED'],
    [0, 'DATABASE_ERROR'],
    ['9223372036854775807', 'DATABASE_ERROR'],
  ])('does not partially update when a matched version is %s, even if the caller catches the error', async (version, code) => {
    const { model, adapter, write, target } = await setup(true);
    const initial = { workspace: 'mine', editable: true, kind: 2, label: 'before' };
    const other = await model.create(initial);
    const broken = await model.create(initial);
    await pool.query(`UPDATE ${target} SET version = $1 WHERE id = $2`, [version, broken.id]);
    await adapter.withTransaction(null, async session => {
      await expect(write(session, { label: 'after' })).rejects.toMatchObject({ extensions: { code } });
    });
    expect(await model.findById(other.id)).toMatchObject({ version: 1, label: 'before' });
    expect((await pool.query(`SELECT label FROM ${target} WHERE id = $1`, [broken.id])).rows).toEqual([{ label: 'before' }]);
  });

  it('re-evaluates the complete predicate after losing a real serialization race', async () => {
    const { model, adapter, write } = await setup(true);
    const first = await model.create({ workspace: 'mine', editable: true, kind: 1, label: 'before' });
    let attempts = 0;
    const counts = await adapter.withTransaction(null, async session => {
      // Establish a repeatable-read snapshot, then let a concurrent transaction remove edit access.
      attempts++;
      if (attempts === 1) {
        await model.findById(first.id, { session });
        await model.update(first.id, { version: 1, editable: false });
      }
      return write(session, { label: 'forbidden' });
    });
    expect(attempts).toBe(2);
    expect(counts).toEqual({ matchedCount: 0, modifiedCount: 0 });
    expect(await model.findById(first.id)).toMatchObject({ editable: false, version: 2, label: 'before' });
  });
});
