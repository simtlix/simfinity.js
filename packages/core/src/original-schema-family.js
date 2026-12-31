import {
  GraphQLEnumType, GraphQLInputObjectType, GraphQLInterfaceType, GraphQLList, GraphQLNonNull,
  GraphQLObjectType, GraphQLScalarType, GraphQLUnionType, getNamedType, isListType, isNamedType, isNonNullType,
  isSpecifiedScalarType, specifiedScalarTypes,
} from 'graphql';
import SimfinityError from './errors/simfinity.error.js';
import { copyValidatedBase } from './scalars/factory.js';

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

export const createDeclarationGraph = (assertClean, parent) => {
  const configs = new Map(parent?.configs);
  const names = new Map(parent?.names);
  const localTokens = new WeakSet();
  // Inherit sealed token identities without adding member tokens to the sealed graph.
  const enumTokens = parent ? {
    has: value => parent.enumTokens.has(value) || localTokens.has(value),
    add: value => localTokens.add(value),
  } : localTokens;
  const copy = (value, mapType) => copyDeclaration(value, mapType, enumTokens);
  const takeConfig = (type, mapType) => {
    if (type instanceof GraphQLEnumType) rememberEnumTokens(type, enumTokens);
    const config = copy(type.toConfig(), mapType);
    // graphql-js omits baseScalarType. Keep private links outside the named graph, since
    // even the public scalar's own name may also be the name of its coercion base.
    if (type instanceof GraphQLScalarType && type.baseScalarType) {
      config.baseScalarType = type.baseScalarType;
      config.scalarBases = [];
      const seen = new Set([type]);
      for (let base = type.baseScalarType; base instanceof GraphQLScalarType && base.baseScalarType; base = base.baseScalarType) {
        if (seen.has(base)) break;
        seen.add(base);
        const declaration = copy(base.toConfig(), child => child);
        declaration.baseScalarType = base.baseScalarType;
        config.scalarBases.push([base, declaration]);
      }
    }
    return config;
  };
  const record = (type, added) => {
    if (isListType(type) || isNonNullType(type)) { record(type.ofType, added); return type; }
    // A sealed object can have storage behavior even if no root reaches it.
    if (parent?.configs.has(type) && !(type instanceof GraphQLScalarType || type instanceof GraphQLEnumType)) {
      throw invalid(`Conflicting declaration for ${type.name}`);
    }
    if (configs.has(type)) return type;
    if (parent && type instanceof GraphQLScalarType && !specifiedScalarTypes.includes(type)) {
      throw invalid(`Custom scalar ${type.name} must be declared before sealing`);
    }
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
    // Intermediate scalars need member-local links even when only the outer scalar is
    // exposed. Declared types take precedence and private terminal bases keep identity.
    const memberConfigs = new Map(configs);
    for (const config of configs.values()) {
      for (const [base, declaration] of config?.scalarBases ?? []) {
        if (!memberConfigs.has(base)) memberConfigs.set(base, declaration);
      }
    }
    const remap = (type) => {
      if (isListType(type)) return new GraphQLList(remap(type.ofType));
      if (isNonNullType(type)) return new GraphQLNonNull(remap(type.ofType));
      if (!types.has(type)) throw invalid(`Type ${type.name} is outside the sealed declaration graph`);
      return types.get(type);
    };
    for (const [type, config] of memberConfigs) {
      if (config === null) { types.set(type, type); continue; }
      const member = { ...config, extensions: {} };
      if (config.fields) member.fields = () => {
        const fields = copy(config.fields, remap);
        if (parent && !parent.configs.has(type)) {
          for (const [name, field] of Object.entries(fields)) field.resolve = bounded(field.type, passive(name));
        }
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
      // Private scalar subclasses may have application-specific constructor arguments.
      const Constructor = configs.has(type) ? type.constructor : GraphQLScalarType;
      types.set(type, new Constructor(member));
    }
    // Metadata can also point to application types. Resolve it only after every shell exists.
    const mapBase = base => types.get(base) ?? base;
    for (const [type, config] of memberConfigs) {
      if (!config) continue;
      const member = types.get(type);
      member.extensions = copy(config.extensions, configs.has(type) ? remap : mapBase);
      if (type instanceof GraphQLScalarType) {
        if (config.baseScalarType) member.baseScalarType = mapBase(config.baseScalarType);
        copyValidatedBase(type, member, mapBase);
      }
      if (config.values) {
        for (const entry of member.getValues()) entry.extensions = copy(config.values[entry.name].extensions, remap);
      }
    }
    return remap;
  };
  // New declarations belong to this build only. Sealed configs are read-only snapshots.
  const fork = () => createDeclarationGraph(assertClean, { configs, names, enumTokens });
  return { capture, copy, assertUnchanged, instantiate, fork };
};

const validName = name => typeof name === 'string' && /^[_A-Za-z][_0-9A-Za-z]*$/.test(name) && !name.startsWith('__');
const configKeys = (value, keys) => plain(value) && Reflect.ownKeys(value).every(key => keys.includes(key));

// Late declarations are output-only values. Validate the whole tree before allocating a member.
// Count expanded visits as well as distinct names so reusing a child cannot multiply work unboundedly.
const maxItems = 256;
const checkDeclarations = base => {
  const names = new Map();
  const path = new Set();
  let visits = 0;
  let outputs = 0;
  const visit = (type, depth, inList) => {
    if (isNonNullType(type)) return visit(type.ofType, depth, inList);
    if (isListType(type)) {
      if (inList) throw invalid('A published output path allows only one list');
      return visit(type.ofType, depth, true);
    }
    if (!isNamedType(type) || !validName(type.name)) throw invalid('Expected a named output value');
    if (++visits > 1024) throw invalid('Published field limit exceeded');
    const existing = base.getType(type.name);
    const leaf = type instanceof GraphQLScalarType || type instanceof GraphQLEnumType;
    if (existing) {
      if (existing !== type || !leaf) throw invalid(`Conflicting declaration for ${type.name}`);
      return;
    }
    if (specifiedScalarTypes.includes(type)) return;
    if (names.has(type.name) && names.get(type.name) !== type) throw invalid(`Conflicting declarations for ${type.name}`);
    names.set(type.name, type);
    if (names.size > 64) throw invalid('Published type limit exceeded');
    if (keys(type.extensions).length) throw invalid(`Unexpected output extensions on ${type.name}`);
    if (type instanceof GraphQLEnumType) {
      const values = type.getValues();
      if (values.length > 256) throw invalid('Published enum limit exceeded');
      if (!values.length || values.some(value => !validName(value.name) || keys(value.extensions).length)) {
        throw invalid(`Expected plain enum values on ${type.name}`);
      }
    }
    if (leaf) return;
    if (!(type instanceof GraphQLObjectType) || type.isTypeOf || type.getInterfaces().length || path.has(type)) {
      throw invalid(`Expected an acyclic value object for ${type.name}`);
    }
    if (depth === 4) throw invalid('Published object depth limit exceeded');
    path.add(type);
    const fields = Object.values(type.getFields());
    if (!fields.length) throw invalid(`Empty output object ${type.name}`);
    for (const field of fields) {
      if (!validName(field.name) || field.args.length || field.resolve || field.subscribe || keys(field.extensions).length) {
        throw invalid(`Expected a passive value field at ${type.name}.${field.name}`);
      }
      visit(field.type, depth + 1, inList);
    }
    path.delete(type);
  };
  return type => {
    if (++outputs > 256) throw invalid('Published output limit exceeded');
    if (isNonNullType(type)) throw invalid('Expected a nullable published output');
    visit(type, 0, false);
  };
};

const bounded = (type, resolve) => {
  if (!isListType(isNonNullType(type) ? type.ofType : type)) return resolve;
  return async (...args) => {
    const value = await resolve(...args);
    if (value != null && (!Array.isArray(value) || value.length > maxItems)) {
      throw invalid('Expected a published list within the item limit');
    }
    return value;
  };
};

// The GraphQL default resolver invokes functions. A value projection only exposes own data.
const passive = name => source => {
  const property = Object.getOwnPropertyDescriptor(source, name);
  return property && typeof property.value !== 'function' ? property.value : undefined;
};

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
      const revision = configKeys(manifest, ['revision', 'fields']) && manifest.revision;
      if (typeof revision !== 'string' || !revision || !Array.isArray(manifest.fields)) {
        throw invalid('Expected a revision and an output field list');
      }
      const extra = new Map();
      const check = checkDeclarations(base);
      for (const field of manifest.fields) {
        if (!plain(field) || !validName(field.name)) throw invalid('Invalid published field declaration');
        const { owner, name } = field;
        if (!endpoints.has(owner) || !base.getType(owner)) throw invalid(`Unknown published output owner: ${owner}`);
        const fields = extra.get(owner) ?? new Map();
        if (Object.hasOwn(base.getType(owner).getFields(), name) || fields.has(name)) throw invalid(`Field ${owner}.${name} already exists`);
        let output;
        if (configKeys(field, ['owner', 'name', 'binding', 'key']) && typeof field.key === 'string' && field.key) {
          const binding = bindings.get(owner)?.get(field.binding);
          if (!binding) throw invalid(`Unknown published output owner or binding: ${owner}`);
          const { key } = field;
          output = { type: binding.type, resolve: (source, args, context, info) => binding.resolve(source, args, context, info, key) };
        } else if (configKeys(field, ['owner', 'name', 'type', 'resolve']) && typeof field.resolve === 'function') {
          check(field.type);
          output = { type: field.type, resolve: bounded(field.type, field.resolve) };
        } else throw invalid('Invalid published field declaration');
        fields.set(name, { ...output, extensions: { virtual: { mcp: false } } });
        extra.set(owner, fields);
      }
      return issue(build(extra, revision), revision);
    },
  });
};

export { invalid as invalidSchemaVariant };
