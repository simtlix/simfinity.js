import { ForbiddenError } from './errors.js';

// Only native schemas with these opt-ins need a second authorization pass.
// Keep each plugin module's deferral state separate.
const originals = new WeakMap();
export const registerNativeSchema = schema => originals.set(schema, false);
export const markNativeAuth = (schema) => {
  if (originals.has(schema)) originals.set(schema, true);
};
export const requireNativeAuth = (schema) => {
  if (!originals.get(schema)) throw new ForbiddenError();
};
