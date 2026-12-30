import { isDeepStrictEqual } from 'node:util';
import {
  GraphQLInputObjectType, GraphQLInt, GraphQLNonNull, GraphQLObjectType, getNullableType, isEnumType,
} from 'graphql';
import { requireNativeAuth } from './auth/native.js';
import { authorizeOperation } from './auth/operation-entries.js';
import SimfinityError from './errors/simfinity.error.js';
import { effectiveScalarName, isEmptinessOperator, isQueryOperator, takesListValue } from './query-operators.js';
import { getFieldStorageName, getListShape, isVirtualField, normalizeConnectionField } from './relation-storage.js';

const invalid = reason => new SimfinityError(`Invalid updateMany option: ${reason}`, 'INVALID_SCHEMA_OPTIONS', 500);
const unsupported = () => new SimfinityError('Expected a complete set predicate on stored scalar fields', 'UNSUPPORTED_QUERY', 400);
const invalidPatch = () => new SimfinityError('Expected non-null assignments on eligible fields', 'INVALID_INPUT', 400);
const plain = value => value && typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const only = (value, keys) => plain(value) && Reflect.ownKeys(value).every(key => keys.includes(key));
const list = value => Array.isArray(value) && value.length > 0;
const scalar = value => typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value);
const writable = ['String', 'Boolean', 'Int', 'Float'];

export const readSetOptions = options => {
  if (options === undefined) return null;
  if (!plain(options) || !Object.keys(options).length) throw invalid('expected an entity map');
  return Object.entries(options).map(([name, spec]) => {
    if (!only(spec, ['fields', 'scope', 'updatedAt']) || !list(spec.fields)
      || spec.fields.some(field => typeof field !== 'string') || new Set(spec.fields).size !== spec.fields.length
      || typeof spec.scope !== 'function' || (spec.updatedAt !== undefined && typeof spec.updatedAt !== 'string')) {
      throw invalid(`expected eligible fields and a write scope for ${name}`);
    }
    return { name, fields: [...spec.fields], scope: spec.scope, updatedAt: spec.updatedAt };
  });
};

const checkLifecycle = ({ controller, gqltype }) => {
  if (controller?.onUpdating || controller?.onUpdated || controller?.onUpdateCommitted
    || gqltype.extensions.validations?.UPDATE?.length) throw invalid(`${gqltype.name} requires individual updates`);
};

// A scalar can name the same storage slot as a singular reference or
// the child side of another type's collection. Neither is a scalar write.
const linkNames = (types, target) => {
  const names = new Set();
  for (const { gqltype } of Object.values(types)) {
    for (const field of Object.values(gqltype.getFields())) {
      const relation = field.extensions.relation;
      if (!relation || relation.embedded) continue;
      const listShape = getListShape(field.type);
      if (!listShape && gqltype === target) names.add(getFieldStorageName(field.name, field));
      if (listShape?.itemType === target) {
        names.add(normalizeConnectionField(target, relation.connectionField || field.name).storageFieldName);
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

const combine = (read, caller, write, storage) => {
  if (!plain(read)) throw unsupported();
  for (const [key, value] of Object.entries(read)) {
    if (key === 'AND' || key === 'OR') {
      if (!list(value)) throw unsupported();
      for (const group of value) checkGroup(group, storage);
    } else {
      if (!only(value, ['operator', 'value']) || ['pagination', 'sort'].includes(key)) throw unsupported();
      checkCondition(key, value, storage);
    }
  }
  checkGroup(write, storage);
  const and = [...(read.AND ?? [])];
  if (!isDeepStrictEqual(and[0], caller)) and.push(caller);
  return { ...read, AND: [...and, write] };
};

const resultType = () => new GraphQLObjectType({
  name: 'UpdateManyResult',
  fields: { matchedCount: { type: new GraphQLNonNull(GraphQLInt) }, modifiedCount: { type: new GraphQLNonNull(GraphQLInt) } },
});

export const addSetUpdates = ({ mutation, query, adapter, options, types, updates, group,
  isProtected, hasApplicationResolver, prepareRead, executeMiddleware, materializeModel, assertQueryConditions, afterCommit }) => {
  if (!mutation || typeof adapter.updateMany !== 'function') throw invalid('expected an adapter with set updates');
  const config = mutation.toConfig();
  const result = resultType();
  for (const { name, fields, scope, updatedAt } of options) {
    const type = types[name];
    const update = updates[name];
    const gqltype = type?.gqltype;
    const root = `updateMany${type?.simpleEntityEndpointName}`;
    const original = `update${type?.simpleEntityEndpointName}`;
    const marker = config.fields[original]?.extensions?.simfinityMutation;
    const source = query.getFields()[type?.listEntitiesEndpointName];
    const listQuery = source?.extensions.simfinityQuery;
    if (!gqltype || !update || marker?.operation !== 'update' || marker.typeName !== name
      || listQuery?.operation !== 'find' || listQuery.typeName !== name || listQuery.view || Object.hasOwn(config.fields, root)) {
      throw invalid(`expected generated list and update roots for ${name} and a free ${root} name`);
    }
    checkLifecycle(type);
    afterCommit.validate(type.controller, true);
    const storage = key => storageType(gqltype, key, hasApplicationResolver);
    const links = linkNames(types, gqltype);
    if (fields.some(key => links.has(key)) || links.has(updatedAt)) throw invalid(`${name} cannot set a relationship key`);
    const inputs = update.inputType.getFields();
    const patchType = new GraphQLInputObjectType({
      name: `${name}SetPatch`,
      fields: Object.fromEntries(fields.map(key => {
        const stored = storage(key);
        if (!stored || !inputs[key] || ['id', 'version'].includes(key) || key.startsWith('_')
          || (key === 'state' && type.stateMachine) || gqltype.getFields()[key].extensions.readOnly
          || (!isEnumType(stored) && !writable.includes(effectiveScalarName(stored)))) throw invalid(`${name}.${key} is not eligible`);
        return [key, { type: getNullableType(inputs[key].type) }];
      })),
    });
    if (updatedAt !== undefined && (storage(updatedAt)?.name !== 'DateTime'
      || !gqltype.getFields()[updatedAt].extensions.readOnly)) throw invalid('updatedAt must name a read-only DateTime');
    adapter.assertUpdateManyModel?.(type.model, gqltype, updatedAt ? [...fields, updatedAt] : fields, {
      versioned: isProtected(gqltype),
    });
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
          checkLifecycle(type);
          const read = await prepareRead(type, { AND: [structuredClone(caller)] }, context, 'find');
          const write = await scope({ context, session, patch });
          const filter = combine(read.args, caller, write, storage);
          assertQueryConditions(gqltype, filter, 'find');
          const { modelArgs } = await materializeModel(patch, gqltype, null, 'UPDATE', session);
          if (!isDeepStrictEqual(modelArgs, patch)) throw invalidPatch();
          if (updatedAt) modelArgs[updatedAt] = new Date();
          const versioned = isProtected(gqltype);
          const { matchedCount, modifiedCount } = await adapter.updateMany(type.model, gqltype, filter, modelArgs, session, { versioned });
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
  return new GraphQLObjectType(config);
};
