import { ForbiddenError } from './errors.js';

// Only the original generated field in its owning schema can use these checks.
// The source runs them before listening and on delivery with the subscription context.
const checks = new WeakMap();

export const registerChangeFields = (schema) => {
  for (const field of Object.values(schema.getSubscriptionType().getFields())) {
    checks.set(field, { schema, rules: [] });
  }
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
  for (const check of rules) await check(parent, args, context, info, () => undefined);
};
