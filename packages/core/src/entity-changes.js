import {
  GraphQLEnumType, GraphQLID, GraphQLNonNull, GraphQLObjectType, GraphQLString,
  execute, getNamedType, parse,
} from 'graphql';
import { authorizeChanges } from './auth/entity-changes.js';
import { ForbiddenError } from './auth/errors.js';
import { discardThenable, isThenable } from './auth/thenable.js';
import SimfinityError from './errors/simfinity.error.js';
import { getQueryMaxPageSize } from './query-limits.js';

const kinds = { save: 'CREATED', update: 'UPDATED', state_changed: 'UPDATED', delete: 'DELETED' };
const allowed = new Set(Object.values(kinds));
const keys = new Set(['transport', 'namespace', 'revision', 'refresh', 'partition', 'onError']);
const token = value => typeof value === 'string' && value.length <= 256 && value.trim().length > 0;
const route = ({ namespace, revision }, partition, type) => JSON.stringify([namespace, revision, partition, type]);
const invalid = () => new SimfinityError('Invalid entity change configuration', 'INVALID_ENTITY_CHANGES', 400);
const overload = () => new SimfinityError('Entity change capacity exceeded', 'ENTITY_CHANGE_LIMIT', 503);
const deny = () => { throw new ForbiddenError(); };

const configuration = (options) => {
  if (!options || typeof options !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(options))
    || Reflect.ownKeys(options).some(key => !keys.has(key))) throw invalid();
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

// No local work queue. Start bounded, independent sends only from confirmed callback jobs.
const publisher = (config) => {
  let pending = 0;
  return ({ typeName, operation, record, context }) => {
    const partition = config.partition({ entityType: typeName, record, context });
    if (partition === null) return;
    if (!token(partition)) { discardThenable(partition); throw invalid(); }
    const id = GraphQLID.serialize(record._id ?? record.id);
    if (!token(id) || !allowed.has(kinds[operation])) throw invalid();
    if (pending >= 64) throw overload();
    const channel = route(config, partition, typeName);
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
    if (type.name !== marker.typeName || getNamedType(id?.type) !== GraphQLID || hasResolver(type, 'id')
      || id.extensions?.queryable === false) continue;
    lists.set(type.name, parse(`query Visible($size:Int!) {
      rows: ${field.name}(sort:{terms:[{field:"id",order:ASC}]}, pagination:{page:1,size:$size}) { id }
    }`));
  }
  return lists;
};

const visibleIds = async (schema, document, contextValue) => {
  const size = Math.min(getQueryMaxPageSize(), 1000);
  const result = await execute({ schema, document, contextValue, variableValues: { size } });
  if (result.errors || !Array.isArray(result.data?.rows)) deny();
  const { rows } = result.data;
  if (rows.length >= size) throw overload();
  const ids = new Set();
  for (const row of rows) {
    if (!token(row?.id) || ids.has(row.id)) deny();
    ids.add(row.id);
  }
  return ids;
};

// Only untrusted candidates are buffered. A fresh check when the reader asks for a result,
// and every 30 seconds while it waits, can end a revoked stream independently of traffic.
// A hidden candidate can never signal a denial, overflow or disconnect to the client.
const listen = async (config, channel, read, initial, source) => {
  let known = initial;
  let resync = false;
  const buffer = [];
  const done = { done: true, value: undefined };
  let stop = null;
  let closing;
  let waiting;
  let timer;
  let checking = false;
  let renewal = false;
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

  // One visibility read at a time. Only examine candidates received *before* that read.
  const drain = async () => {
    if (checking || !waiting) return;
    checking = true;
    while (waiting && (renewal || buffer.length)) {
      const independent = renewal;
      renewal = false;
      let count = buffer.length;
      try {
        const current = await read();
        while (waiting && count-- > 0) {
          const { kind, id } = buffer.shift();
          const eligible = current.has(id) ? kind !== 'DELETED' : known.has(id) && kind !== 'CREATED';
          if (!eligible) continue;
          // An invalidation refreshes the entire view. Forget all former members together.
          known = current;
          resync = false;
          finish({ done: false, value: { [source]: kind } });
        }
        // A lost signal or a change to a related entity can remove a row without a matching
        // event. Retire it now so later private changes cannot wake the reader. A candidate
        // that arrived during this query still needs its own fresh check.
        if (waiting) {
          for (const id of known) {
            if (current.has(id) || buffer.some(event => event.id === id)) continue;
            known.delete(id);
            resync = true;
          }
          if (independent && resync) await close();
        }
      } catch (error) {
        config.report(error, 'delivery');
        buffer.length = 0;
        if (independent) await close();
      }
    }
    checking = false;
  };
  const renew = () => {
    renewal = true;
    drain();
  };
  const receive = event => {
    if (closing) return;
    try {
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
              || !token(access.subject) || !token(access.partition) || !token(access.scopeKey)
              || !access.context || typeof access.context !== 'object' || access.context === original
              || Array.isArray(access.context)) deny();
            subject ??= access.subject;
            partition ??= access.partition;
            scopeKey ??= access.scopeKey;
            if (subject !== access.subject || partition !== access.partition || scopeKey !== access.scopeKey) deny();
            await authorizeChanges(parent, args, access.context, info);
            return access.context;
          };
          const read = async () => {
            const current = await visibleIds(info.schema, document, await authenticate());
            // A schema or principal can change while the native read is outstanding.
            await authenticate();
            return current;
          };
          try {
            const initial = await read();
            return await listen(config, route(config, partition, entityType), read, initial, source);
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
