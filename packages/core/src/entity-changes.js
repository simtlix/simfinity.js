import {
  GraphQLEnumType, GraphQLID, GraphQLNonNull, GraphQLObjectType, GraphQLString,
  execute, getNamedType, getNullableType, parse,
} from 'graphql';
import { authorizeChanges, permitsDeletedId } from './auth/entity-changes.js';
import { ForbiddenError } from './auth/errors.js';
import { discardThenable, isThenable } from './auth/thenable.js';
import SimfinityError from './errors/simfinity.error.js';
import { isVirtualField } from './relation-storage.js';

const kinds = { save: 'CREATED', update: 'UPDATED', state_changed: 'UPDATED', delete: 'DELETED' };
const allowed = new Set(Object.values(kinds));
const keys = new Set(['transport', 'namespace', 'revision', 'refresh', 'partition', 'onError']);
const plain = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const token = value => typeof value === 'string' && value.length <= 256 && value.trim().length > 0;
const route = ({ namespace, revision }, partition, type) => JSON.stringify([namespace, revision, partition, type]);
const invalid = () => new SimfinityError('Invalid entity change configuration', 'INVALID_ENTITY_CHANGES', 400);
const overload = () => new SimfinityError('Entity change capacity exceeded', 'ENTITY_CHANGE_LIMIT', 503);
const deny = () => { throw new ForbiddenError(); };

const configuration = (options) => {
  if (!plain(options) || Reflect.ownKeys(options).some(key => !keys.has(key))) throw invalid();
  const { namespace, revision, partition, refresh, transport, onError } = options;
  if (!token(namespace) || !token(revision) || typeof partition !== 'function' || typeof refresh !== 'function'
    || typeof transport?.publish !== 'function' || typeof transport.subscribe !== 'function'
    || (onError !== undefined && typeof onError !== 'function')) throw invalid();
  const report = async (error, phase) => {
    if (onError) {
      try { await onError(error, phase); return; } catch { /* Fall back to a redacted diagnostic. */ }
    }
    try { console.error('Entity change failed', { phase }); } catch { /* Best effort. */ }
  };
  return { namespace, revision, partition, refresh, report,
    publish: transport.publish.bind(transport), subscribe: transport.subscribe.bind(transport) };
};

// A string is only a routing hint. An object names the stored string columns that determine
// the entire audience. Never accept a value on publish that differs from the committed record.
const partitionKey = (value, record) => {
  if (token(value)) return value;
  if (!plain(value)) {
    discardThenable(value);
    throw invalid();
  }
  const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : 1);
  if (!entries.length || entries.length !== Reflect.ownKeys(value).length || entries.some(([key, item]) => !token(key) || !token(item)
    || (record && (!Object.hasOwn(record, key) || record[key] !== item)))) throw invalid();
  return Object.fromEntries(entries);
};

// No local work queue. Start bounded, independent sends only from confirmed callback jobs.
const publisher = (config) => {
  let pending = 0;
  return ({ typeName, operation, record, context }) => {
    const partition = config.partition({ entityType: typeName, record: { ...record }, context });
    if (partition === null) return;
    const key = partitionKey(partition, record);
    const id = GraphQLID.serialize(record._id ?? record.id);
    if (!token(id) || !allowed.has(kinds[operation])) throw invalid();
    if (pending >= 64) throw overload();
    const channel = route(config, key, typeName);
    const event = { kind: kinds[operation], id };
    pending++;
    Promise.resolve().then(() => config.publish(channel, event))
      .catch(error => { config.report(error, 'publish'); })
      .finally(() => { pending--; });
  };
};

// Pick only actual generated lists of this schema. The sort applies id path authorization even
// on an empty list. A masked, custom or non-queryable identity cannot prove membership.
const listDocuments = (query, hasResolver) => {
  const lists = new Map();
  for (const field of Object.values(query.getFields())) {
    const marker = field.extensions?.simfinityQuery;
    if (marker?.operation !== 'find' || marker.view) continue;
    const type = getNamedType(field.type);
    const id = type.getFields().id;
    if (type.name !== marker.typeName || getNullableType(id?.type) !== GraphQLID || hasResolver(type, 'id')
      || id.extensions?.queryable === false) continue;
    lists.set(type.name, parse(`query Visible {
      rows: ${field.name}(sort:{terms:[{field:"id",order:ASC}]}, pagination:{page:1,size:1}) { id }
    }`));
  }
  return lists;
};

// Only a complete conjunction of equalities on stored String fields is a deletion proof.
// Never infer visibility from an empty result, a former result or an opaque routing key.
const coversDeletion = (type, args, partition) => {
  if (typeof partition === 'string' || !plain(args)) return false;
  const filters = Reflect.ownKeys(args).filter(key => key !== 'sort' && key !== 'pagination');
  return filters.length === Object.keys(partition).length && filters.every(key => {
    const field = type.getFields()[key];
    const filter = args[key];
    return Object.hasOwn(partition, key) && field && getNullableType(field.type) === GraphQLString
      && !isVirtualField(field) && !field.extensions?.relation && plain(filter) && filter.value === partition[key]
      && (filter.operator === undefined || filter.operator === 'EQ')
      && Reflect.ownKeys(filter).every(name => name === 'value' || name === 'operator');
  });
};

// Private operation identity, never a GraphQL argument or client-supplied context flag.
// The generated resolver calls the probe only after normal path, middleware and scope checks.
const probes = new WeakMap();
export const changeProbe = info => probes.get(info?.operation);

const checkList = async (schema, document, contextValue, partition, candidate) => {
  const operation = { ...document.definitions[0] };
  let checked = false;
  let deletion = false;
  probes.set(operation, (type, args, find) => {
    const { pagination, sort } = args;
    if (pagination?.page !== 1 || pagination.size !== 1 || pagination.count
      || sort?.terms?.length !== 1 || sort.terms[0]?.field !== 'id' || sort.terms[0].order !== 'ASC') deny();
    checked = true;
    if (!candidate) return [];
    if (candidate.kind === 'DELETED') {
      deletion = permitsDeletedId(schema, type) && coversDeletion(type, args, partition);
      return [];
    }
    return find(candidate.id);
  });
  let result;
  try {
    result = await execute({ schema, document: { ...document, definitions: [operation] }, contextValue });
  } finally {
    probes.delete(operation);
  }
  const rows = result.data?.rows;
  if (!checked || result.errors || !Array.isArray(rows)) deny();
  if (!candidate) return true;
  return candidate.kind === 'DELETED' ? deletion : rows.length === 1 && rows[0]?.id === candidate.id;
};

// Only unverified candidates are buffered. Never close the stream or disclose a denial
// on the timing of a private event. Pulls and idle checks revalidate independently.
const listen = async (config, channel, read, source) => {
  const buffer = [];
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
      buffer.length = 0;
      finish(done);
      closing = Promise.resolve().then(cleanup).then(() => done);
    }
    return closing;
  };

  const drain = async () => {
    if (checking || renewal || !waiting) return;
    checking = true;
    while (waiting && buffer.length) {
      const candidate = buffer.shift();
      try {
        const visible = await read(candidate);
        if (renewal) await renewal;
        if (waiting && visible) finish({ done: false, value: { [source]: candidate.kind } });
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
      if (buffer.length >= 32) throw overload();
      buffer.push({ kind, id });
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

const subscription = (config, lists) => {
  const source = Symbol('authorized change');
  const kind = new GraphQLEnumType({
    name: 'EntityChangeKind', values: { CREATED: {}, UPDATED: {}, DELETED: {} },
  });
  return new GraphQLObjectType({
    name: 'Subscription',
    fields: {
      entityChanged: {
        type: new GraphQLNonNull(kind),
        args: { entityType: { type: new GraphQLNonNull(GraphQLString) } },
        resolve: event => event?.[source] ?? deny(),
        async subscribe(parent, args, original, info) {
          const { entityType } = args;
          const document = lists.get(entityType);
          if (!document) deny();
          let subject;
          let scopeKey;
          let partition;
          const authenticate = async () => {
            const access = await config.refresh(original, entityType);
            if (isThenable(access?.context)) {
              discardThenable(access.context);
              deny();
            }
            if (!access || access.schema !== info.schema || access.revision !== config.revision
              || !token(access.subject) || !token(access.scopeKey)
              || !access.context || typeof access.context !== 'object' || access.context === original
              || Array.isArray(access.context)) deny();
            subject ??= access.subject;
            const key = partitionKey(access.partition);
            partition ??= key;
            scopeKey ??= access.scopeKey;
            if (subject !== access.subject || JSON.stringify(partition) !== JSON.stringify(key) || scopeKey !== access.scopeKey) deny();
            await authorizeChanges(parent, args, access.context, info);
            return access.context;
          };
          const read = async candidate => {
            const context = await authenticate();
            const current = await checkList(info.schema, document, context, partition, candidate);
            // A schema or principal can change while the native read is outstanding.
            await authenticate();
            return current;
          };
          try {
            await read();
            return await listen(config, route(config, partition, entityType), read, source);
          } catch (error) {
            config.report(error, 'subscribe');
            return deny();
          }
        },
      },
    },
  });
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
    build: (query, hasResolver) => subscription(config, listDocuments(query, hasResolver)),
  };
};
