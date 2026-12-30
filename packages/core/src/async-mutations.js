import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  GraphQLEnumType, GraphQLError, GraphQLID, GraphQLInt, GraphQLNonNull, GraphQLObjectType, GraphQLString, parse,
} from 'graphql';
import { ForbiddenError } from './auth/errors.js';
import { requireNativeAuth } from './auth/native.js';
import { authorizeOperation, isGeneratedMutationRoot } from './auth/operation-entries.js';
import { createJobResults } from './mutation-results.js';
import { submission } from './mutation-submission.js';
import { snapshotArguments } from './operation-input.js';
import SimfinityError from './errors/simfinity.error.js';

const invalid = reason => new SimfinityError(`Invalid asyncMutations option: ${reason}`, 'INVALID_SCHEMA_OPTIONS', 500);
const validId = id => typeof id === 'string' && id.length <= 128 && id.trim() !== '' && !/[\uD800-\uDFFF]/u.test(id) && !id.includes('\0');
// Capture the server startup scope, never the ambient state of a schema
// builder or HTTP request. Load the runtime at server startup.
const resource = new AsyncResource('SimfinityMutation');
const statuses = ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'UNKNOWN'];
const optionalCallbacks = ['dispose', 'onActiveChange', 'onError'];
const keys = ['namespace', 'owner', 'context', 'maxActive', ...optionalCallbacks];

export const readAsyncOptions = option => {
  if (option === undefined) return null;
  if (!option || typeof option !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(option))
    || Reflect.ownKeys(option).some(key => !keys.includes(key))
    || optionalCallbacks.some(key => option[key] !== undefined && typeof option[key] !== 'function')
    || (option.maxActive !== undefined && (!Number.isSafeInteger(option.maxActive) || option.maxActive < 1))
    || !validId(option.namespace) || typeof option.owner !== 'function' || typeof option.context !== 'function') {
    throw invalid('expected namespace, owner, context, optional callbacks and a positive maxActive');
  }
  return Object.fromEntries(keys.map(key => [key, option[key]]));
};

const identify = async (owner, context) => {
  let identity;
  try { identity = await owner(context); } catch { throw new ForbiddenError(); }
  const { actorId, workspaceId, tenantId } = identity ?? {};
  if (!validId(actorId) || !validId(workspaceId) || (tenantId !== undefined && !validId(tenantId))) throw new ForbiddenError();
  return { actorId, workspaceId, ...(tenantId !== undefined && { tenantId }) };
};

const sameOwner = (a, b) => a.actorId === b.actorId && a.workspaceId === b.workspaceId && a.tenantId === b.tenantId;
const matches = (found, key) => found && found.jobId === key.jobId && found.namespace === key.namespace && sameOwner(found, key);
const lookup = async (store, key, options) => {
  const found = await persist(options, { jobId: key.jobId, operation: 'mutationJob' }, () => store.get(key));
  return matches(found, key) ? found : null;
};

// The insert may have committed before its reply was lost. Only this
// submission still has the matching run ID and the input to schedule it.
const insert = async (store, pending, key) => {
  try { return await store.create(pending); }
  catch (error) {
    const found = await store.get(key);
    if (!matches(found, key) || found.runId !== pending.runId || found.status !== 'PENDING'
      || found.operation !== pending.operation || found.requestHash !== pending.requestHash) throw error;
    return true;
  }
};

const jobTypes = (sets, query, hasApplicationResolver) => {
  const id = { type: new GraphQLNonNull(GraphQLID) };
  const handle = new GraphQLObjectType({ name: 'MutationJobHandle', fields: { jobId: id } });
  const status = new GraphQLEnumType({
    name: 'MutationJobStatus', values: Object.fromEntries(statuses.map(value => [value, {}])),
  });
  const job = new GraphQLObjectType({
    name: 'MutationJob',
    fields: {
      createdAt: { type: new GraphQLNonNull(GraphQLString) }, finishedAt: { type: GraphQLString },
      results: createJobResults(query, hasApplicationResolver),
      jobId: id, status: { type: new GraphQLNonNull(status) }, total: { type: new GraphQLNonNull(GraphQLInt) },
      committed: { type: GraphQLInt }, operation: { type: new GraphQLNonNull(GraphQLString) },
      ...(sets && { matchedCount: { type: GraphQLInt }, modifiedCount: { type: GraphQLInt } }),
      errorCode: { type: GraphQLString }, operationIndex: { type: GraphQLInt },
    },
  });
  return { handle, job };
};

// Only the native transaction boundary knows which operation failed.
// Never inspect a value thrown by application code for an index or a cause.
export class AsyncOperationFailure extends Error {
  constructor(cause, operationIndex) {
    super('Transaction operation failed', { cause });
    this.operationIndex = operationIndex;
  }
}

// Explicit 4xx Error extensions are public static domain codes. Use the
// runtime's normal classification for GraphQL errors and their precedence.
const publicCode = (error, store, classifyThrown) => {
  try {
    if (store.isDuplicateKey?.(error)) return 'DUPLICATE_KEY';
    if (error instanceof Error) {
      const reason = error instanceof GraphQLError ? classifyThrown(error) : error;
      const { code, status } = reason.extensions ?? {};
      if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
        && ((Number.isInteger(status) && status >= 400 && status < 500)
          || (reason instanceof SimfinityError && code === 'TRANSACTION_RETRY_EXCEEDED'))) return code;
    }
  } catch { /* An unreadable error has no public code. */ }
  return 'MUTATION_FAILED';
};

const report = (options, job, phase, errorCode = 'MUTATION_FAILED', operationIndex) => {
  const summary = Object.freeze({ jobId: job.jobId, operation: job.operation, phase, errorCode,
    ...(operationIndex !== undefined && { operationIndex }) });
  const fallback = () => {
    try { console.error('Asynchronous mutation error', summary); } catch { /* Best effort. */ }
  };
  if (!options.onError) return fallback();
  try { Promise.resolve(options.onError(summary)).catch(fallback); } catch { fallback(); }
};

const receiptUnavailable = 'MUTATION_RECEIPT_UNAVAILABLE';
const persist = async (options, job, action) => {
  try { return await action(); }
  catch {
    report(options, job, 'persistence', receiptUnavailable);
    throw new SimfinityError('Mutation receipt unavailable', receiptUnavailable, 503);
  }
};

const resultId = record => {
  try {
    const key = record._id ?? record.id;
    const id = key == null ? null : GraphQLID.serialize(key);
    return id && id.length <= 256 ? id : null;
  } catch {
    // An optional result identifier must not abort a valid write.
    return null;
  }
};

// Report actual record outcomes. A missing delete returns null. Set writes
// have one committed statement and independent matched / modified counts.
const summarize = (field, roots, value) => {
  if (field.extensions.simfinityMutation?.operation === 'update_many') {
    return { committed: 1, matchedCount: value.matchedCount, modifiedCount: value.modifiedCount };
  }
  const items = field.extensions.simfinityTransaction ? value : [{ operation: field.name, record: value }];
  const results = [];
  for (const [operationIndex, { operation, record }] of items.entries()) {
    if (record == null) continue;
    const marker = roots[operation].extensions.simfinityMutation;
    const id = marker.operation === 'delete' ? null : resultId(record);
    results.push({ operationIndex, operation, typeName: marker.typeName, id });
  }
  return { committed: results.length, results };
};

// A failed attempt can stage success and then roll back. Only report a
// failure that replaced this run's receipt, even after a lost commit reply.
const run = async (store, options, pending, identity, execute, classifyThrown) => {
  const running = { ...pending, status: 'RUNNING' };
  let claimed = false;
  let context;
  try {
    claimed = await store.replace(running, 'PENDING');
    if (!claimed) return;
    context = await options.context({ ...identity });
    if (context == null || !sameOwner(await identify(options.owner, context), pending)) throw new ForbiddenError();
    const finish = async (session, result) => {
      const success = { ...running, status: 'SUCCEEDED', finishedAt: new Date().toISOString(), ...result };
      if (!await store.replace(success, 'RUNNING', session)) throw new Error('Job status changed');
    };
    await execute(context, finish);
  } catch (error) {
    const indexed = error instanceof AsyncOperationFailure;
    const errorCode = publicCode(indexed ? error.cause : error, store, classifyThrown);
    const index = indexed ? error.operationIndex : undefined;
    const failure = { ...running, status: 'FAILED', errorCode, finishedAt: new Date().toISOString() };
    if (Number.isInteger(index) && index >= 0 && index < pending.total) failure.operationIndex = index;
    // Close PENDING first if the claim threw. A delayed claim then either
    // loses that race or has already moved this run to RUNNING.
    const recorded = (!claimed && await store.replace(failure, 'PENDING')) || await store.replace(failure, 'RUNNING');
    if (recorded) report(options, pending, 'execute', errorCode, failure.operationIndex);
  } finally {
    if (context != null) {
      try { await options.dispose?.(context); } catch { report(options, pending, 'dispose'); }
    }
  }
};

// Construct a single-operation auth view. Do not retain the request, its
// other variables, its root value or its original execution context.
const operationInfo = (schema, field, args) => {
  const parentType = schema.getMutationType();
  const names = Object.keys(args);
  const list = entries => entries.length ? `(${entries.join(', ')})` : '';
  const variables = list(names.map(name => `$${name}: ${field.args.find(a => a.name === name).type}`));
  const inputs = list(names.map(name => `${name}: $${name}`));
  const [operation] = parse(`mutation ${variables} { ${field.name}${inputs} { __typename } }`).definitions;
  return {
    fieldName: field.name, parentType, schema, operation, fieldNodes: operation.selectionSet.selections,
    fragments: Object.create(null), variableValues: args, returnType: field.type,
    path: { key: field.name, typename: parentType.name, prev: undefined }, rootValue: undefined,
  };
};

export const addAsyncMutations = ({ query, mutation, adapter, models, options, hasApplicationResolver, classifyThrown }) => {
  if (typeof adapter.mutationJobs !== 'function') throw invalid('adapter lacks mutation job storage');
  const store = adapter.mutationJobs(models);
  const active = new Map();
  let outstanding = 0;
  const activity = (delta, job) => {
    outstanding += delta;
    const failed = () => report(options, job, 'activity');
    try { Promise.resolve(options.onActiveChange?.(outstanding)).catch(failed); } catch { failed(); }
  };
  const sets = Object.values(mutation.getFields()).some(field => field.extensions.simfinityMutation?.operation === 'update_many');
  const { handle, job } = jobTypes(sets, query, hasApplicationResolver);
  const reads = query.toConfig();
  const writes = mutation.toConfig();
  if (Object.hasOwn(reads.fields, 'mutationJob')) throw invalid('mutationJob is reserved');
  reads.fields.mutationJob = {
    description: 'Read a mutation receipt for the current owner and workspace.',
    extensions: { simfinityMutationJob: true },
    type: job, args: { jobId: { type: new GraphQLNonNull(GraphQLID) } },
    async resolve(parent, { jobId }, context, info) {
      requireNativeAuth(info.schema);
      const identity = await identify(options.owner, context);
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(jobId)) return null;
      const key = { jobId, namespace: options.namespace, ...identity };
      // A read can take a PENDING or RUNNING snapshot and complete after
      // the executor has committed and retired. Sample activity before I/O.
      const executing = active.get(jobId);
      const found = await lookup(store, key, options);
      // Another executor may be about to claim PENDING. A read cannot
      // cancel that work or declare interruption from local absence.
      if (found?.status === 'RUNNING' && executing !== found.runId) {
        return { ...found, status: 'UNKNOWN', committed: null };
      }
      return found;
    },
  };
  for (const field of Object.values(mutation.getFields())) {
    const transaction = !!field.extensions.simfinityTransaction;
    if (!transaction && !isGeneratedMutationRoot(field)) continue;
    if (transaction) writes.fields[field.name].extensions.simfinityAsync = {};
    const name = `${field.name}Async`;
    if (Object.hasOwn(writes.fields, name)) throw invalid(`${name} is reserved`);
    const { resolve, args: config } = writes.fields[field.name];
    const execute = async (schema, args, idempotencyKey, context, finish) => {
      const roots = schema.getMutationType().getFields();
      const submitted = idempotencyKey === undefined ? args : { ...args, idempotencyKey };
      await authorizeOperation(roots[name], undefined, submitted, context, operationInfo(schema, roots[name], submitted));
      const info = operationInfo(schema, roots[field.name], args);
      await authorizeOperation(roots[field.name], undefined, args, context, info);
      await resolve(undefined, args, context, info, (session, value) => finish(session, summarize(field, roots, value)));
    };
    writes.fields[name] = {
      description: `Submit ${field.name} for asynchronous execution and return a job handle.`,
      type: handle, args: { ...config, idempotencyKey: { type: GraphQLID } }, extensions: { simfinityAsync: { source: field.name } },
      async resolve(parent, args, context, { schema }) {
        requireNativeAuth(schema);
        const identity = await identify(options.owner, context);
        const total = transaction ? args.operations.length : 1;
        if (total === 0) throw new SimfinityError('Expected at least one operation', 'INVALID_INPUT', 400);
        const input = snapshotArguments(args, field.args);
        const owner = { namespace: options.namespace, ...identity };
        const { jobId, requestHash } = submission(args.idempotencyKey, owner, field.name, input);
        const key = { jobId, ...owner };
        const pending = {
          ...key, runId: randomUUID(), createdAt: new Date().toISOString(),
          operation: field.name, status: 'PENDING', total, committed: 0, ...(requestHash && { requestHash }),
        };
        const recover = async () => {
          const prior = requestHash && await lookup(store, key, options);
          if (!prior) return null;
          if (prior.operation !== field.name || prior.requestHash !== requestHash) {
            throw new SimfinityError('Key already used for another submission', 'IDEMPOTENCY_CONFLICT', 409);
          }
          return { jobId };
        };
        if (options.maxActive !== undefined && outstanding >= options.maxActive) {
          const prior = await recover();
          if (prior) return prior;
          throw new SimfinityError('No mutation capacity available', 'MUTATION_CAPACITY_EXCEEDED', 503);
        }
        activity(1, pending);
        let scheduled = false;
        try {
          if (await persist(options, pending, () => insert(store, pending, key)) === false) {
            const prior = await recover();
            if (prior) return prior;
            throw new SimfinityError('Submission conflict', 'IDEMPOTENCY_CONFLICT', 409);
          }
          const perform = execute.bind(null, schema, input, args.idempotencyKey);
          active.set(jobId, pending.runId);
          resource.runInAsyncScope(() => setImmediate(() => {
            run(store, options, pending, identity, perform, classifyThrown)
              .catch(() => report(options, pending, 'persistence', receiptUnavailable))
              .finally(() => {
                if (active.get(jobId) === pending.runId) active.delete(jobId);
                activity(-1, pending);
              });
          }));
          scheduled = true;
          return { jobId };
        } finally {
          if (!scheduled) activity(-1, pending);
        }
      },
    };
  }
  return { query: new GraphQLObjectType(reads), mutation: new GraphQLObjectType(writes) };
};
