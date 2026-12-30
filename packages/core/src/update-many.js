import { isDeepStrictEqual } from 'node:util';
import {
  GraphQLInputObjectType, GraphQLInt, GraphQLNonNull, GraphQLObjectType, getNamedType, getNullableType, isEnumType,
} from 'graphql';
import { requireNativeAuth } from './auth/native.js';
import { authorizeOperation } from './auth/operation-entries.js';
import SimfinityError from './errors/simfinity.error.js';
import { effectiveScalarName, isEmptinessOperator, isQueryOperator, takesListValue } from './query-operators.js';
import { getFieldStorageName, getListShape, isVirtualField, normalizeConnectionField } from './relation-storage.js';

const invalid = reason => new SimfinityError(`Invalid updateMany extension: ${reason}`, 'INVALID_SCHEMA_OPTIONS', 500);
const unsupported = () => new SimfinityError('Expected a complete set predicate on stored scalar fields', 'UNSUPPORTED_QUERY', 400);
const invalidPatch = () => new SimfinityError('Expected non-null assignments on eligible fields', 'INVALID_INPUT', 400);
const plain = value => value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const only = (value, keys) => plain(value) && Reflect.ownKeys(value).every(key => keys.includes(key));
const list = value => Array.isArray(value) && value.length > 0;
const scalar = value => typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
const writable = ['String', 'Boolean', 'Int', 'Float'];

const requiresIndividualUpdate = ({ controller, gqltype }) => controller?.onUpdating
  || controller?.onUpdated || controller?.onUpdateCommitted || gqltype.extensions.validations?.UPDATE?.length;

// A model may have both ordinary paths and paths whose storage validators,
// setters or other invariants require individual updates. Only the adapter's
// explicit unsupported verdict can remove a path or the whole operation.
const supportedFields = (adapter, type, fields, updatedAt, versioned) => {
  if (!fields.length || !adapter.assertUpdateManyModel) return fields;
  const accepts = names => {
    try {
      adapter.assertUpdateManyModel(type.model, type.gqltype, updatedAt ? [...names, updatedAt] : names, { versioned });
      return true;
    } catch (error) {
      if (error?.extensions?.code !== 'UNSUPPORTED_UPDATE_MANY') throw error;
      return false;
    }
  };
  if (accepts(fields)) return fields;
  if (fields.length === 1) return [];
  const supported = fields.filter(name => accepts([name]));
  return supported.length > 1 && !accepts(supported) ? [] : supported;
};

// A scalar can name the same storage slot as a singular reference or
// the child side of another type's collection. Neither is a scalar write.
const linkNames = types => {
  const names = new Map();
  const add = (type, key) => {
    if (!names.has(type)) names.set(type, new Set());
    names.get(type).add(key);
  };
  for (const { gqltype } of Object.values(types)) {
    for (const field of Object.values(gqltype.getFields())) {
      const relation = field.extensions.relation;
      if (!relation || relation.embedded) continue;
      const listShape = getListShape(field.type);
      if (!listShape) add(gqltype, getFieldStorageName(field.name, field));
      else {
        const target = listShape.itemType;
        add(target, normalizeConnectionField(target, relation.connectionField || field.name).storageFieldName);
      }
    }
  }
  return names;
};

const storageType = (type, name, hasApplicationResolver) => {
  const field = type.getFields()[name];
  if (!field || field.extensions.relation || isVirtualField(field) || hasApplicationResolver(type, name)) return null;
  return getNullableType(field.type);
};

// Native list filters allow empty groups, implicit conditions and joins. A
// dropped term could widen a write, so check every branch, including server
// predicates, before handing the composed filter to the native compiler.
const checkCondition = (field, term, storage) => {
  const type = typeof field === 'string' && storage(field);
  const { operator = 'EQ', value } = term;
  if (!type || field === 'version' || !isQueryOperator(operator) || isEmptinessOperator(operator)
    || operator === 'CONTAINS_ALL') throw unsupported();
  const kind = effectiveScalarName(type);
  if (!isEnumType(type) && ![...writable, 'ID', 'Date', 'DateTime'].includes(kind)) throw unsupported();
  const values = takesListValue(operator) ? value : [value];
  // Empty direct access lists are common in a disjunction with inherited
  // grants. IN [] always matches nothing. Never turn NIN [] into a grant.
  if (!Array.isArray(values) || (!values.length && operator !== 'IN') || (operator === 'BTW' && values.length !== 2)) throw unsupported();
  for (const item of values) {
    if (!scalar(item) || (kind === 'Boolean' && typeof item !== 'boolean')
      || (kind === 'Int' && !Number.isInteger(item)) || (kind === 'Float' && !Number.isFinite(item))
      || (['String', 'ID', 'Date', 'DateTime'].includes(kind) && typeof item !== 'string')) throw unsupported();
  }
};

const checkGroup = (group, storage, depth = 1) => {
  if (depth > 5 || !only(group, ['conditions', 'AND', 'OR']) || !Object.keys(group).length) throw unsupported();
  for (const [key, terms] of Object.entries(group)) {
    if (!list(terms)) throw unsupported();
    for (const term of terms) {
      if (key !== 'conditions') checkGroup(term, storage, depth + 1);
      else {
        if (!only(term, ['field', 'operator', 'value'])) throw unsupported();
        checkCondition(term.field, term, storage);
      }
    }
  }
};

// A scope mutates native query arguments. Keep its own AND/OR tree and
// direct scalar terms together, independently of the original caller filter.
const asGroup = (args, storage) => {
  if (!plain(args)) throw unsupported();
  const group = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === 'AND' || key === 'OR') {
      if (!list(value)) throw unsupported();
      for (const child of value) checkGroup(child, storage);
      group[key] = value;
    } else {
      if (!only(value, ['operator', 'value']) || ['pagination', 'sort'].includes(key)) throw unsupported();
      checkCondition(key, value, storage);
      (group.conditions ??= []).push({ field: key, ...value });
    }
  }
  return group;
};

const combine = (read, caller, write, storage) => {
  asGroup(read, storage);
  const and = [...(read.AND ?? [])];
  if (!isDeepStrictEqual(and[0], caller)) and.push(caller);
  if (write) {
    const policy = asGroup(write, storage);
    if (!Object.keys(policy).length) throw unsupported();
    and.push(policy);
  }
  return { ...read, AND: and };
};

const resultType = name => new GraphQLObjectType({
  name,
  fields: { matchedCount: { type: new GraphQLNonNull(GraphQLInt) }, modifiedCount: { type: new GraphQLNonNull(GraphQLInt) } },
});

export const addSetUpdates = ({ mutation, query, adapter, getScope, prepared, generatedTypeNames, types, updates, group,
  registeredMutations, generatedMutationNames, asyncMutations, isProtected, hasApplicationResolver, prepareRead, executeMiddleware,
  materializeModel, assertQueryConditions, afterCommit }) => {
  if (!mutation || !query || typeof adapter.updateMany !== 'function') return null;
  const config = mutation.toConfig();
  // One permission map can serve multiple inclusion lists. Never repurpose
  // a grant for an omitted custom or ordinary operation (or its submission).
  const reserved = new Set([...Object.keys(config.fields), ...Object.keys(registeredMutations)]);
  for (const type of Object.values(types)) {
    if (type.endpoint) for (const key of generatedMutationNames(type)) reserved.add(key);
  }
  const submissions = new Set([...reserved].map(key => `${key}Async`));
  for (const type of Object.values(types)) {
    if (type.endpoint) submissions.add(`updateMany${type.simpleEntityEndpointName}Async`);
  }
  let result;
  let names;
  let references;
  for (const [name, type] of Object.entries(types)) {
    const { gqltype, simpleEntityEndpointName } = type;
    const declaration = gqltype.extensions.updateMany;
    if (declaration === false) continue;
    if (declaration !== undefined && (!only(declaration, ['updatedAt']) || typeof declaration.updatedAt !== 'string')) {
      throw invalid(`${name} expects false or a managed updatedAt field`);
    }
    const updatedAt = declaration?.updatedAt;
    const update = updates[name];
    const root = `updateMany${simpleEntityEndpointName}`;
    const original = `update${simpleEntityEndpointName}`;
    const marker = config.fields[original]?.extensions?.simfinityMutation;
    const source = query.getFields()[type.listEntitiesEndpointName];
    const listQuery = source?.extensions.simfinityQuery;
    if (!update || marker?.operation !== 'update' || marker.typeName !== name
      || listQuery?.operation !== 'find' || listQuery.typeName !== name || listQuery.view
      || requiresIndividualUpdate(type)) continue;
    if (reserved.has(root) || submissions.has(root) || (asyncMutations && reserved.has(`${root}Async`))) continue;

    const storage = key => storageType(gqltype, key, hasApplicationResolver);
    references ??= linkNames(types);
    const links = references.get(gqltype);
    const properties = gqltype.getFields();
    if (updatedAt !== undefined && (!updatedAt || links?.has(updatedAt) || storage(updatedAt)?.name !== 'DateTime'
      || !properties[updatedAt].extensions.readOnly || properties[updatedAt].extensions.updateMany !== undefined)) {
      throw invalid('updatedAt must name a read-only DateTime without a set exclusion');
    }
    const inputs = update.inputType.getFields();
    const candidates = Object.keys(inputs).filter(key => {
      const field = properties[key];
      if (!field || links?.has(key) || ['id', 'version'].includes(key) || key.startsWith('_')
        || (key === 'state' && type.stateMachine) || field.extensions.readOnly) return false;
      if (field.extensions.updateMany !== undefined && field.extensions.updateMany !== false) {
        throw invalid(`${name}.${key} expects false`);
      }
      if (field.extensions.updateMany === false) return false;
      const stored = storage(key);
      return stored && (isEnumType(stored) || writable.includes(effectiveScalarName(stored)));
    });
    // Variants add virtual outputs only. Reuse the original storage eligibility
    // and type identity while rebuilding the member's own roots and grants.
    const storageOwner = prepared ? prepared.getType(name) : gqltype;
    const base = prepared?.getMutationType()?.getFields()[root];
    if (prepared && base?.extensions.simfinityMutation?.operation !== 'update_many') continue;
    const basePatch = base && getNamedType(base.args.find(arg => arg.name === 'patch').type).getFields();
    const fields = prepared ? candidates.filter(key => basePatch && Object.hasOwn(basePatch, key))
      : supportedFields(adapter, type, candidates, updatedAt, isProtected(gqltype));
    if (!fields.length) continue;
    afterCommit.validate(type.controller, true);
    names ??= generatedTypeNames(query, mutation);
    result ??= resultType(names.available('UpdateManyResult'));
    const patchType = new GraphQLInputObjectType({
      name: names.available(`${name}SetPatch`),
      fields: Object.fromEntries(fields.map(key => [key, { type: getNullableType(inputs[key].type) }])),
    });
    const scopedRead = !!getScope(gqltype, 'find');
    const scopedWrite = !!getScope(gqltype, 'update_many');
    source.extensions.simfinitySetSource = {};
    config.fields[root] = {
      description: `Apply a uniform patch to the writable ${name} records matching the scoped filter.`,
      type: result,
      args: { where: { type: new GraphQLNonNull(group) }, patch: { type: new GraphQLNonNull(patchType) } },
      extensions: { simfinityMutation: { typeName: name, operation: 'update_many' } },
      async resolve(parent, args, context, info, finish) {
        requireNativeAuth(info.schema);
        const patch = Object.freeze({ ...args.patch });
        const keys = Object.keys(patch);
        if (!keys.length || keys.some(key => !fields.includes(key) || !scalar(patch[key]))) throw invalidPatch();
        checkGroup(args.where, storage);
        const caller = structuredClone(args.where);
        const input = Object.freeze({ input: patch });
        await authorizeOperation(info.schema.getMutationType().getFields()[original], parent, input, context, info);
        const queryType = info.schema.getQueryType();
        await authorizeOperation(queryType.getFields()[source.name], parent, { AND: [structuredClone(caller)] },
          context, { ...info, parentType: queryType }, keys);
        const params = { type: update, args: input, operation: 'update', context };
        await executeMiddleware(params);
        if (params.args !== input) throw invalidPatch();
        return adapter.withTransaction(null, async session => {
          if (requiresIndividualUpdate(type) || gqltype.extensions.updateMany === false
            || (updatedAt && properties[updatedAt].extensions.updateMany !== undefined)
            || keys.some(key => properties[key].extensions.updateMany !== undefined)) throw invalidPatch();
          if (scopedRead && !getScope(gqltype, 'find')) throw unsupported();
          const read = await prepareRead(type, { AND: [structuredClone(caller)] }, context, 'find');
          const scope = getScope(gqltype, 'update_many');
          if (scopedWrite && !scope) throw unsupported();
          const write = scope && {};
          if (scope) await scope({ type, operation: 'update_many', args: write, context, session, patch });
          const filter = combine(read.args, caller, write, storage);
          assertQueryConditions(gqltype, filter, 'find');
          const { modelArgs } = await materializeModel(patch, gqltype, null, 'UPDATE', session);
          if (!isDeepStrictEqual(modelArgs, patch)) throw invalidPatch();
          if (updatedAt) modelArgs[updatedAt] = new Date();
          const versioned = isProtected(gqltype);
          const { matchedCount, modifiedCount } = await adapter.updateMany(type.model, storageOwner, filter, modelArgs, session, { versioned });
          if (!Number.isInteger(matchedCount) || !Number.isInteger(modifiedCount) || matchedCount > 2147483647
            || modifiedCount < 0 || modifiedCount > matchedCount || (versioned && modifiedCount !== matchedCount)) {
            throw new SimfinityError('Invalid set update counts', 'DATABASE_ERROR', 500);
          }
          const counts = { matchedCount, modifiedCount };
          if (modifiedCount) afterCommit.queue({ typeName: name, controller: type.controller, operation: 'update_many',
            record: counts, session, context });
          if (finish) await finish(session, counts);
          return counts;
        }, type.model);
      },
    };
  }
  return result ? new GraphQLObjectType(config) : null;
};
