import {
  GraphQLEnumType, GraphQLID, GraphQLNonNull, GraphQLObjectType, GraphQLString,
  execute, getNamedType, getNullableType, parse,
} from 'graphql';
import { authorizeChanges } from './auth/entity-changes.js';
import { ForbiddenError } from './auth/errors.js';
import { isVersionField } from './record-version.js';
import { discardThenable, isThenable } from './auth/thenable.js';
import SimfinityError from './errors/simfinity.error.js';

const kinds = { save: 'CREATED', update: 'UPDATED', state_changed: 'UPDATED' };
const allowed = new Set(Object.values(kinds));
const keys = new Set(['transport', 'namespace', 'revision', 'onError']);
const plain = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const token = value => typeof value === 'string' && value.length <= 256 && value.trim().length > 0;
const route = ({ namespace, revision }, type) => JSON.stringify([namespace, revision, type]);
const invalid = () => new SimfinityError('Invalid entity change configuration', 'INVALID_ENTITY_CHANGES', 400);
const overload = () => new SimfinityError('Entity change capacity exceeded', 'ENTITY_CHANGE_LIMIT', 503);
const deny = () => { throw new ForbiddenError(); };

const configuration = (options) => {
  if (!plain(options) || Reflect.ownKeys(options).some(key => !keys.has(key))) throw invalid();
  const { namespace, revision, transport, onError } = options;
  if (!token(namespace) || !token(revision)
    || typeof transport?.publish !== 'function' || typeof transport.subscribe !== 'function'
    || (onError !== undefined && typeof onError !== 'function')) throw invalid();
  const report = async (error, phase) => {
    if (onError) {
      try { await onError(error, phase); return; } catch { /* Fall back to a redacted diagnostic. */ }
    }
    try { console.error('Entity change failed', { phase }); } catch { /* Best effort. */ }
  };
  return { namespace, revision, report,
    publish: transport.publish.bind(transport), subscribe: transport.subscribe.bind(transport) };
};

const maxSends = 64;
const maxCandidates = 256;

// Pause the existing after-commit drain only when all send slots are busy.
// Concurrent drains share one wake-up. A stalled broker costs one timeout
// per saturation period, not another timeout for every remaining child.
const publisher = (config) => {
  let pending = 0;
  let waiting = 0;
  let capacity;
  let resume;
  const waitForSlot = () => new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), 1000);
    resume = () => {
      clearTimeout(timer);
      resume = capacity = undefined;
      resolve(true);
    };
  });
  return async ({ typeName, operation, id }) => {
    if (!token(id) || !allowed.has(kinds[operation])) throw invalid();
    if (pending >= maxSends) {
      if (waiting >= maxSends) throw overload();
      waiting++;
      try {
        while (pending >= maxSends) {
          capacity ??= waitForSlot();
          if (!await capacity) throw overload();
        }
      } finally {
        waiting--;
      }
    }
    const channel = route(config, typeName);
    const event = { kind: kinds[operation], id };
    pending++;
    Promise.resolve().then(() => config.publish(channel, event))
      .catch(error => { config.report(error, 'publish'); })
      .finally(() => {
        pending--;
        resume?.();
      });
  };
};

// Pick only actual generated lists of this schema. The sort applies id path authorization even
// on an empty list. A masked, custom or non-queryable identity cannot prove membership.
export const listDocuments = (query, hasResolver, includeVersion = false) => {
  const lists = new Map();
  for (const field of Object.values(query.getFields())) {
    const marker = field.extensions?.simfinityQuery;
    if (marker?.operation !== 'find' || marker.view) continue;
    const type = getNamedType(field.type);
    const id = type.getFields().id;
    if (type.name !== marker.typeName || getNullableType(id?.type) !== GraphQLID || hasResolver(type, 'id')
      || id.extensions?.queryable === false) continue;
    if (includeVersion && (!isVersionField(type.getFields().version) || hasResolver(type, 'version'))) continue;
    const document = parse(`query Visible {
      rows: ${field.name}(sort:{terms:[{field:"id",order:ASC}]}, pagination:{page:1,size:1}) { id${includeVersion ? ' version' : ''} }
    }`);
    lists.set(type.name, { type, document });
  }
  return lists;
};

// Private operation identity, never a GraphQL argument or client-supplied context flag.
// The generated resolver calls the probe only after normal path, middleware and scope checks.
const probes = new WeakMap();
export const changeProbe = info => probes.get(info?.operation);

export const checkList = async (schema, document, contextValue, candidate, typed) => {
  const operation = { ...document.definitions[0] };
  let checked = false;
  let row;
  probes.set(operation, {
    list(args, find) {
      const { pagination, sort } = args;
      if (pagination?.page !== 1 || pagination.size !== 1 || pagination.count
        || sort?.terms?.length !== 1 || sort.terms[0]?.field !== 'id' || sort.terms[0].order !== 'ASC') deny();
      checked = true;
      return candidate ? find(candidate.id) : [];
    },
    capture(parent) { if (typed) row = parent; },
  });
  let result;
  try {
    result = await execute({ schema, document: { ...document, definitions: [operation] }, contextValue });
  } finally {
    probes.delete(operation);
  }
  const rows = result.data?.rows;
  if (!checked || result.errors || !Array.isArray(rows)) deny();
  if (!candidate || rows.length !== 1 || rows[0]?.id !== candidate.id) return null;
  if (!typed) return candidate.kind;
  // The ordinary ID resolver must have observed the authorized row. Never
  // fall back to an object from before list middleware or another read.
  if (!row) {
    throw new SimfinityError(
      'The generated ID resolver did not capture the row. Forward all four resolver arguments, including info.',
      'ENTITY_CHANGE_ID_RESOLVER', 500,
    );
  }
  return { event: candidate.kind, entity: row };
};

// Only unverified candidates are buffered. Never close the stream or disclose a denial
// on the timing of a private event. Pulls and idle checks revalidate independently.
const listen = async (config, channel, read, source) => {
  // Coalesce identical pending invalidations, keeping the first arrival's
  // position. Once a check starts, another change needs its own fresh read.
  const buffer = new Map();
  const done = { done: true, value: undefined };
  let stop = null;
  let closing;
  let waiting;
  let timer;
  let checking = false;
  let renewal;
  const finish = (result) => {
    clearInterval(timer);
    waiting?.(result);
    waiting = undefined;
  };
  const cleanup = async () => {
    const release = stop;
    stop = null;
    try { await release?.(); } catch (error) { config.report(error, 'cleanup'); }
  };
  const close = () => {
    if (!closing) {
      buffer.clear();
      finish(done);
      closing = Promise.resolve().then(cleanup).then(() => done);
    }
    return closing;
  };

  const drain = async () => {
    if (checking || renewal || !waiting) return;
    checking = true;
    while (waiting && buffer.size) {
      const [key, candidate] = buffer.entries().next().value;
      buffer.delete(key);
      try {
        const value = await read(candidate);
        if (renewal) await renewal;
        if (waiting && value) finish({ done: false, value: { [source]: value } });
      } catch (error) {
        config.report(error, 'delivery');
      }
    }
    checking = false;
  };
  // A slow candidate lookup must not hold up an independent revocation check.
  const renew = () => {
    if (renewal || !waiting) return;
    renewal = read().catch(error => {
      config.report(error, 'delivery');
      return close();
    }).finally(() => {
      renewal = undefined;
      drain();
    });
  };
  const receive = event => {
    if (closing) return;
    try {
      if (!plain(event) || Reflect.ownKeys(event).length !== 2 || !Object.hasOwn(event, 'kind') || !Object.hasOwn(event, 'id')) {
        throw invalid();
      }
      const { kind, id } = event;
      if (!token(id) || !allowed.has(kind)) throw invalid();
      const key = kind + id;
      if (buffer.has(key)) return;
      if (buffer.size >= maxCandidates) throw overload();
      buffer.set(key, { kind, id });
      drain();
    } catch (error) {
      config.report(error, 'delivery');
    }
  };
  const fail = error => {
    if (closing) return;
    config.report(error, 'delivery');
    close();
  };
  stop = await config.subscribe(channel, receive, fail);
  if (typeof stop !== 'function') throw invalid();
  if (closing) {
    // A transport may report failure before returning its cleanup function.
    await closing;
    await cleanup();
    deny();
  }
  return {
    [Symbol.asyncIterator]() { return this; },
    return: close,
    async throw(error) { await close(); throw error; },
    next() {
      if (closing || waiting) return close();
      return new Promise(resolve => {
        waiting = resolve;
        timer = setInterval(renew, 30000);
        renew();
      });
    },
  };
};

const changeField = (config, lists, output, fixedType) => {
  // Never allow a source event from one field to resolve another field.
  const source = Symbol('authorized change');
  return {
    type: new GraphQLNonNull(output),
    args: fixedType ? {} : { entityType: { type: new GraphQLNonNull(GraphQLString) } },
    resolve: event => event?.[source] ?? deny(),
    async subscribe(parent, args, context, info) {
      const entityType = fixedType ?? args.entityType;
      const list = lists.get(entityType);
      if (!list) deny();
      if (isThenable(context)) {
        discardThenable(context);
        deny();
      }
      if (!context || typeof context !== 'object' || Array.isArray(context)) deny();
      const read = async candidate => {
        await authorizeChanges(parent, args, context, info);
        const value = await checkList(info.schema, list.document, context, candidate, !!fixedType);
        // The host can revoke a session or retire a schema during the lookup.
        if (value) await authorizeChanges(parent, args, context, info);
        return value;
      };
      try {
        await read();
        return await listen(config, route(config, entityType), read, source);
      } catch (error) {
        config.report(error, 'subscribe');
        return deny();
      }
    },
  };
};

const subscription = (config, lists, name, typedNames) => {
  const kind = new GraphQLEnumType({
    name: 'EntityChangeKind', values: { CREATED: {}, UPDATED: {} },
  });
  const fields = { entityChanged: changeField(config, lists, kind) };
  if (typedNames) {
    for (const { type } of lists.values()) {
      const { field, name: payloadName } = typedNames(type);
      if (!field) continue;
      const payload = new GraphQLObjectType({
        name: payloadName,
        fields: {
          event: { type: new GraphQLNonNull(kind) },
          entity: { type },
        },
      });
      fields[field] = changeField(config, lists, payload, type.name);
    }
  }
  return new GraphQLObjectType({ name, fields });
};

export const createEntityChanges = (afterCommit) => {
  let config;
  return {
    configured: () => !!config,
    configure(options) {
      if (config) throw invalid();
      const next = configuration(options);
      afterCommit.setPublisher(publisher(next), next.report);
      config = next;
    },
    build: (query, hasResolver, name, typedNames) => subscription(config, listDocuments(query, hasResolver), name, typedNames),
  };
};
