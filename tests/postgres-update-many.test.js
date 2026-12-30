import { expect, it } from 'vitest';
import { bindPlugin } from '../packages/sql/src/plugin.js';
import { postgresPlugin } from '../packages/postgres/src/index.js';

it('binds a set compiler only to the query and record compilers it implements', () => {
  const plugin = postgresPlugin();
  expect(typeof bindPlugin(plugin).compileUpdateMany).toBe('function');
  expect(bindPlugin({ ...plugin, compileQuery() {} }).compileUpdateMany).toBeUndefined();
  expect(bindPlugin({ ...plugin, compileRecord() {} }).compileUpdateMany).toBeUndefined();
  expect(() => bindPlugin({ ...plugin, compileUpdateMany: null })).toThrow('compileUpdateMany');
});
