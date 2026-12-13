import {
  GraphQLEnumType, GraphQLInputObjectType, GraphQLInterfaceType, GraphQLList, GraphQLNonNull,
  GraphQLObjectType, GraphQLScalarType, GraphQLUnionType, getNamedType, isListType, isNamedType, isNonNullType,
  isSpecifiedScalarType, specifiedScalarTypes,
} from 'graphql';
import SimfinityError from './errors/simfinity.error.js';

const invalid = (reason) => new SimfinityError(reason, 'INVALID_SCHEMA_VARIANT', 400);
const plain = (value) => value != null && typeof value === 'object'
  && [null, Object.prototype].includes(Object.getPrototypeOf(value));
const keys = value => Reflect.ownKeys(value).filter(key => Object.prototype.propertyIsEnumerable.call(value, key));
const sameDeclaration = (left, right, seen = new Map()) => {
  if (Object.is(left, right)) return true;
  if (isListType(left)) return isListType(right) && sameDeclaration(left.ofType, right.ofType, seen);
  if (isNonNullType(left)) return isNonNullType(right) && sameDeclaration(left.ofType, right.ofType, seen);
  if (!(Array.isArray(left) && Array.isArray(right)) && !(plain(left) && plain(right))) return false;
  if (seen.has(left)) return seen.get(left) === right;
  seen.set(left, right);
  const entries = keys(left);
  return entries.length === keys(right).length && entries.every(key =>
    Object.hasOwn(right, key) && sameDeclaration(left[key], right[key], seen));
};

// Copy declaration containers. GraphQL types are pointers into the graph, and callbacks and opaque
// scalar/driver objects are leaves. A field resolver's own closure stays the author's responsibility.
const copyDeclaration = (value, mapType, enumTokens, seen = new Map()) => {
  if (isListType(value)) return new GraphQLList(mapType(value.ofType));
  if (isNonNullType(value)) return new GraphQLNonNull(mapType(value.ofType));
  if (isNamedType(value)) return mapType(value);
  if (!Array.isArray(value) && !plain(value)) return value;
  if (enumTokens.has(value)) return value;
  // A graphql-js enum can use an object as its internal value. Its default is that exact object.
  const fieldType = getNamedType(value.type);
  if (fieldType instanceof GraphQLEnumType) rememberEnumTokens(fieldType, enumTokens);
  if (seen.has(value)) return seen.get(value);
  const copy = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value));
  seen.set(value, copy);
  for (const key of keys(value)) {
    Object.defineProperty(copy, key, { value: copyDeclaration(value[key], mapType, enumTokens, seen),
      enumerable: true, writable: true, configurable: true });
  }
  return copy;
};

const rememberEnumTokens = (type, tokens) => {
  for (const { value } of type.getValues()) {
    if (value != null && typeof value === 'object') tokens.add(value);
  }
};

const constructors = new Set([GraphQLObjectType, GraphQLInterfaceType, GraphQLUnionType,
  GraphQLInputObjectType, GraphQLEnumType, GraphQLScalarType]);

export const createDeclarationGraph = (assertClean) => {
  const configs = new Map();
  const names = new Map();
  const enumTokens = new WeakSet();
  const copy = (value, mapType) => copyDeclaration(value, mapType, enumTokens);
  const takeConfig = (type, mapType) => {
    if (type instanceof GraphQLEnumType) rememberEnumTokens(type, enumTokens);
    return copy(type.toConfig(), mapType);
  };
  const record = (type, added) => {
    if (isListType(type) || isNonNullType(type)) { record(type.ofType, added); return type; }
    if (configs.has(type)) return type;
    if (names.has(type.name) && names.get(type.name) !== type) throw invalid(`Conflicting declarations for ${type.name}`);
    if (!constructors.has(type.constructor)) throw invalid(`Unsupported declaration for ${type.name}`);
    names.set(type.name, type);
    configs.set(type, null); // A field or interface may point back to this declaration.
    added.push(type);
    if (isSpecifiedScalarType(type)) {
      if (!specifiedScalarTypes.includes(type)) throw invalid(`Expected the GraphQL specified scalar ${type.name}`);
      return type;
    }
    assertClean(type);
    configs.set(type, takeConfig(type, child => record(child, added)));
    return type;
  };

  const capture = (type) => {
    const added = [];
    try { return record(type, added); }
    catch (error) {
      for (const addedType of added) { configs.delete(addedType); names.delete(addedType.name); }
      throw error;
    }
  };
  const assertUnchanged = () => {
    for (const [type, config] of configs) {
      if (config !== null && !sameDeclaration(config, takeConfig(type, child => child))) {
        throw invalid(`Changed declaration before building the base original: ${type.name}`);
      }
    }
  };

  const instantiate = (extra) => {
    const types = new Map();
    const remap = (type) => {
      if (isListType(type)) return new GraphQLList(remap(type.ofType));
      if (isNonNullType(type)) return new GraphQLNonNull(remap(type.ofType));
      if (!types.has(type)) throw invalid(`Type ${type.name} is outside the sealed declaration graph`);
      return types.get(type);
    };
    for (const [type, config] of configs) {
      if (config === null) { types.set(type, type); continue; }
      const member = { ...config, extensions: {} };
      if (config.fields) member.fields = () => {
        const fields = copy(config.fields, remap);
        for (const [name, field] of extra.get(type.name) ?? []) {
          if (Object.hasOwn(fields, name)) throw invalid(`Field ${type.name}.${name} already exists`);
          fields[name] = { ...field, type: remap(field.type) };
        }
        return fields;
      };
      if (config.interfaces) member.interfaces = () => config.interfaces.map(remap);
      if (config.types) member.types = () => config.types.map(remap);
      if (config.values) member.values = Object.fromEntries(Object.entries(config.values)
        .map(([name, entry]) => [name, { ...entry, extensions: {} }]));
      types.set(type, new type.constructor(member));
    }
    // Metadata can also point to application types. Resolve it only after every shell exists.
    for (const [type, config] of configs) {
      if (!config) continue;
      const member = types.get(type);
      member.extensions = copy(config.extensions, remap);
      if (config.values) {
        for (const entry of member.getValues()) entry.extensions = copy(config.values[entry.name].extensions, remap);
      }
    }
    return remap;
  };
  return { capture, copy, assertUnchanged, instantiate };
};

const validName = name => typeof name === 'string' && /^[_A-Za-z][_0-9A-Za-z]*$/.test(name) && !name.startsWith('__');
const configKeys = (value, keys) => plain(value) && Reflect.ownKeys(value).every(key => keys.includes(key));

export const captureOutputBindings = (declarations, bindings) => {
  if (!plain(bindings)) throw invalid('schemaVariants requires a published output binding map');
  const owners = new Map();
  for (const [owner, entries] of Object.entries(bindings)) {
    if (!validName(owner) || !plain(entries)) throw invalid('Invalid published output owner');
    const byName = new Map();
    for (const [name, binding] of Object.entries(entries)) {
      if (!name || !configKeys(binding, ['type', 'resolve']) || typeof binding.resolve !== 'function'
        || !(binding.type instanceof GraphQLScalarType || binding.type instanceof GraphQLEnumType)) {
        throw invalid(`Invalid published output binding on ${owner}`);
      }
      byName.set(name, { type: declarations.capture(binding.type), resolve: binding.resolve });
    }
    owners.set(owner, byName);
  }
  return owners;
};

export const createOriginalFamily = (base, bindings, endpoints, build) => {
  const members = new WeakMap();
  const issue = (schema, revision) => {
    const member = Object.freeze({ schema, revision });
    members.set(schema, member);
    return member;
  };
  return Object.freeze({
    base: issue(base, null),
    memberFor: schema => members.get(schema),
    createVariant(manifest) {
      if (!configKeys(manifest, ['revision', 'fields']) || typeof manifest.revision !== 'string'
        || !manifest.revision || !Array.isArray(manifest.fields)) throw invalid('Expected a revision and an output field list');
      const extra = new Map();
      for (const field of manifest.fields) {
        if (!configKeys(field, ['owner', 'name', 'binding', 'key']) || !validName(field.name)
          || typeof field.key !== 'string' || !field.key) throw invalid('Invalid published field declaration');
        const { owner, name, key } = field;
        const binding = bindings.get(owner)?.get(field.binding);
        if (!binding || !endpoints.has(owner) || !base.getType(owner)) throw invalid(`Unknown published output owner or binding: ${owner}`);
        const fields = extra.get(owner) ?? new Map();
        if (Object.hasOwn(base.getType(owner).getFields(), name) || fields.has(name)) throw invalid(`Field ${owner}.${name} already exists`);
        fields.set(name, {
          type: binding.type, extensions: { virtual: { mcp: false } },
          resolve: (source, args, context, info) => binding.resolve(source, args, context, info, key),
        });
        extra.set(owner, fields);
      }
      return issue(build(extra), manifest.revision);
    },
  });
};

export { invalid as invalidSchemaVariant };
