import { getNamedType, isEnumType } from 'graphql';
import { SimfinityError } from '@simtlix/simfinity-core';
import { isVersionField, MAX_RECORD_VERSION } from '@simtlix/simfinity-core/internal/record-version';
import { getListShape, isVirtualField } from '@simtlix/simfinity-core/internal/relation-storage';
import { resolveStorageScalar } from './models.js';

// Every matching row must advance. A predicate on version would silently skip
// malformed or exhausted rows. $switch without a default instead aborts the
// write (40066). A distinct integer overflow signals exhaustion (241).
const numeric = { $in: [{ $type: '$version' }, ['int', 'long', 'double']] };
const nextVersion = { $switch: { branches: [
  { case: { $in: [{ $type: '$version' }, ['missing', 'null']] }, then: 2 },
  { case: { $and: [numeric, { $eq: ['$version', MAX_RECORD_VERSION] }] }, then: { $toInt: '$version' } },
  { case: { $and: [
    numeric, { $gte: ['$version', 1] }, { $lt: ['$version', MAX_RECORD_VERSION] },
    { $eq: ['$version', { $convert: { input: '$version', to: 'long', onError: null } }] },
  ] }, then: { $add: ['$version', 1] } },
] } };

export const unsupportedUpdateMany = () => new SimfinityError(
  'The MongoDB model or field cannot be written by a set update', 'UNSUPPORTED_UPDATE_MANY', 400,
);

// A pipeline is not cast or validated by Mongoose. Only plain scalar paths
// and the built-in unconditional required validator are supported.
const writablePath = (schema, name) => {
  const path = schema.path(name);
  if (!path || !['Boolean', 'String', 'Number', 'Date'].includes(path.instance) || path.options.immutable || path.castFunction()
    || path.options.ref != null || path.options.refPath != null
    || path.getters.length || path.setters.length || path.validators.some(({ validator }) =>
      path.options.required !== true || validator !== path.requiredValidator)) throw unsupportedUpdateMany();
  return path;
};

const storage = { Boolean: 'Boolean', String: 'String', Int: 'Number', Float: 'Number', DateTime: 'Date', Date: 'Date', Time: 'Date' };

// Validate the declared allowlist at schema creation and the actual assignment
// again before writing. A supplied model can change after startup.
export const assertUpdateManyPaths = (Model, type, names, versioned) => {
  const fields = type.getFields();
  // A case-insensitive collection default must never broaden a write grant.
  // Reject incompatible model settings and request binary comparison explicitly.
  const { collation, versionKey } = Model.schema.options;
  if ((collation && collation.locale !== 'simple') || !names.length
    || versioned !== isVersionField(fields.version)) throw unsupportedUpdateMany();
  for (const name of names) {
    const field = fields[name];
    if (!Object.hasOwn(fields, name) || name.startsWith('_') || name === 'id' || name === versionKey
      || isVirtualField(field) || field.extensions.relation || getListShape(field.type) || isVersionField(field)) {
      throw unsupportedUpdateMany();
    }
    const path = writablePath(Model.schema, name);
    const scalar = resolveStorageScalar(getNamedType(field.type));
    if (isEnumType(scalar) ? scalar.getValues().some(({ value }) => typeof value !== path.instance.toLowerCase())
      : storage[scalar.name] !== path.instance) throw unsupportedUpdateMany();
  }
  if (versioned) writablePath(Model.schema, 'version');
  // Changing a model selector also retargets a reference, even when the
  // reference value stays put. A function can depend on any record field.
  // A subdocument can read its owner. Visit each schema path once, even
  // in a recursive schema, without reading or traversing any documents.
  const paths = new Set(Object.values(Model.schema.paths));
  for (const path of paths) {
    const { ref, refPath } = path.options;
    if (typeof ref === 'function' || typeof refPath === 'function'
      || (refPath && (names.includes(refPath) || (versioned && refPath === 'version')))) throw unsupportedUpdateMany();
    const element = path.getEmbeddedSchemaType();
    if (element) paths.add(element);
    for (const nested of Object.values(path.schema?.paths ?? {})) paths.add(nested);
  }
};

export const updateMany = async (Model, filter, patch, session, versioned) => {
  const set = {};
  for (const [name, value] of Object.entries(patch)) {
    if (value == null || (typeof value === 'object' && !(value instanceof Date))) throw unsupportedUpdateMany();
    const path = Model.schema.path(name);
    let cast;
    try { cast = path.cast(value); } catch { throw unsupportedUpdateMany(); }
    if (cast !== value || (typeof value === 'number' && !Number.isFinite(value))) throw unsupportedUpdateMany();
    if (path.isRequired && !path.checkRequired(value)) {
      throw new SimfinityError(`Required value ${name} is missing`, 'REQUIRED_VALUE', 400);
    }
    set[name] = { $literal: value };
  }
  if (versioned) set.version = nextVersion;
  try {
    const { matchedCount, modifiedCount } = await Model.collection.updateMany(filter, [{ $set: set }], {
      session, collation: { locale: 'simple' },
    });
    return { matchedCount, modifiedCount };
  } catch (error) {
    if (error.code === 11000) throw new SimfinityError('Unique value already exists', 'DUPLICATE_KEY', 409);
    if (versioned && error.code === 241) throw new SimfinityError('A record has reached the maximum version', 'VERSION_EXHAUSTED', 409);
    if (versioned && error.code === 40066) throw new SimfinityError('A record stores an invalid version', 'DATABASE_ERROR', 500);
    throw error;
  }
};
