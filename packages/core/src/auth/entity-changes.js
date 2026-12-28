import { ForbiddenError } from './errors.js';

// Only the original generated field in its owning schema can use these checks. graphql-js
// supplies the opening context to resolve(), so the source runs them with a fresh context.
const checks = new WeakMap();

// Deletion has no parent on which to evaluate a field rule. Recognize only the
// built-in rules that cannot read it, by identity (including under wildcard grants).
export const contextRules = new WeakSet();

export const permitsDeletedId = (schema, type) => {
  const field = schema.getSubscriptionType().getFields().entityChanged;
  return changeRules(schema, field).every(({ guardedIds }) => !guardedIds.has(type.getFields().id));
};

export const registerChangeField = (schema) => {
  checks.set(schema.getSubscriptionType().getFields().entityChanged, { schema, rules: [] });
};

export const changeRules = (schema, field) => {
  const entry = checks.get(field);
  if (!entry) return undefined;
  // A schema copy may share the same field. Never install a stale-context wrapper on it.
  return entry.schema === schema ? entry.rules : null;
};

export const authorizeChanges = async (parent, args, context, info) => {
  const field = info.schema.getSubscriptionType().getFields()[info.fieldName];
  const rules = changeRules(info.schema, field);
  if (!rules?.length) throw new ForbiddenError();
  for (const { check } of rules) await check(parent, args, context, info, () => undefined);
};
