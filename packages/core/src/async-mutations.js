import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  GraphQLBoolean, GraphQLEnumType, GraphQLError, GraphQLID, GraphQLInt, GraphQLNonNull, GraphQLObjectType, GraphQLString, parse,
} from 'graphql';
import { ForbiddenError } from './auth/errors.js';
import { requireNativeAuth } from './auth/native.js';
import { authorizeOperation, isGeneratedMutationRoot } from './auth/operation-entries.js';
import { distributedMutations, readDistributedOptions } from './distributed-mutations.js';
import { createJobResults } from './mutation-results.js';
import { GenerationConflict, GenerationUnavailable, operationContract } from './mutation-renewal.js';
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
const keys = ['namespace', 'ownerKey', 'context', 'maxActive', 'bestEffort', 'distributed', ...optionalCallbacks];

export const readAsyncOptions = option => {
  if (option === undefined) return null;
  if (!option || typeof option !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(option))
    || Reflect.ownKeys(option).some(key => !keys.includes(key))
    || optionalCallbacks.some(key => option[key] !== undefined && typeof option[key] !== 'function')
    || (option.bestEffort !== undefined && typeof option.bestEffort !== 'boolean')
    || (option.maxActive !== undefined && (!Number.isSafeInteger(option.maxActive) || option.maxActive < 1))
    || !validId(option.namespace) || typeof option.ownerKey !== 'function' || typeof option.context !== 'function') {
    throw invalid('expected namespace, ownerKey, context, optional callbacks, boolean bestEffort and a positive maxActive');
  }
  const result = Object.fromEntries(keys.map(key => [key, option[key]]));
  result.distributed = readDistributedOptions(result.distributed, result.bestEffort, validId);
  return result;
};

const identify = async (ownerKey, context) => {
  let key;
  try { key = await ownerKey(context); } catch { throw new ForbiddenError(); }
  if (!validId(key)) throw new ForbiddenError();
  return key;
};

const matches = (found, key) => found && found.jobId === key.jobId
  && found.namespace === key.namespace && found.ownerKey === key.ownerKey;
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

const jobTypes = (sets, query, hasApplicationResolver, bestEffort, versioned, current) => {
  const id = { type: new GraphQLNonNull(GraphQLID) };
  const handle = new GraphQLObjectType({ name: 'MutationJobHandle', fields: { jobId: id } });
  const status = new GraphQLEnumType({
    name: 'MutationJobStatus',
    values: Object.fromEntries((bestEffort ? [...statuses, 'PARTIAL'] : statuses).map(value => [value, {}])),
  });
  const job = new GraphQLObjectType({
    name: 'MutationJob',
    fields: {
      createdAt: { type: new GraphQLNonNull(GraphQLString) }, finishedAt: { type: GraphQLString },
      results: createJobResults(query, hasApplicationResolver, bestEffort, versioned, current),
      ...(bestEffort && { processed: {
        type: GraphQLInt, description: 'Confirmed independent outcomes, including failures. Null for atomic jobs.',
        resolve: receipt => receipt.bestEffort ? receipt.results?.length ?? 0 : null,
      } }),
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
  const summary = Object.freeze({ jobId: job.parentId ?? job.jobId, operation: job.operation, phase, errorCode,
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
  catch (error) {
    if (error instanceof GenerationConflict) throw error;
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

// The previous position is part of the store's existing run + status CAS.
// A late failure can never replace the next step, even after a lost commit reply.
const advance = (job, outcome) => {
  const results = [...(job.results ?? []), outcome];
  const committed = job.committed + Number(outcome.committed);
  if (results.length < job.total) return { ...job, results, committed, status: `RUNNING:${results.length}` };
  const failures = results.filter(entry => entry.errorCode).length;
  const status = failures === 0 ? 'SUCCEEDED' : failures === job.total ? 'FAILED' : 'PARTIAL';
  return { ...job, results, committed, status, finishedAt: new Date().toISOString() };
};

const run = async (store, options, pending, execute, classifyThrown, operations, defer, replace = store.replace.bind(store)) => {
  // A distributed child arrives already claimed. Its exact lease token
  // must survive until the conditional success or failure replacement.
  let claimed = !!pending.parentId;
  let job = claimed ? pending : { ...pending, status: 'RUNNING' };
  // Atomic submissions (including transactions) own one execution. Only an
  // independent batch rebuilds authority and settles once per top-level item.
  for (let index = 0; index < (operations?.length ?? 1); index++) {
    const step = operations?.[index];
    let context;
    let success;
    try {
      if (!claimed) {
        claimed = await store.replace(job, 'PENDING');
        if (!claimed) return;
      }
      context = await options.context(pending.ownerKey);
      if (context == null || await identify(options.ownerKey, context) !== pending.ownerKey) throw new ForbiddenError();
      const finish = async (session, result) => {
        // A retry stages a fresh candidate from the same confirmed prefix.
        success = step ? advance(job, { ...step, ...result })
          : { ...job, status: 'SUCCEEDED', finishedAt: new Date().toISOString(), ...result };
        if (!await replace(success, job.status, session)) throw new Error('Job status changed');
      };
      await execute(context, finish, step);
      job = success;
    } catch (error) {
      // A retired generation or an unavailable generation record cannot
      // authorize a terminal outcome. Let the claim owner handle handover.
      if (error instanceof GenerationConflict || error instanceof GenerationUnavailable) throw error;
      const indexed = error instanceof AsyncOperationFailure;
      const cause = indexed ? error.cause : error;
      const errorCode = publicCode(cause, store, classifyThrown);
      // Only a distributed worker has a durable request. An unavailable context
      // precedes all writes. The adapters report contention after rollback.
      // Explicit refusals, application failures and ambiguous commits stay out.
      if (defer) {
        const unavailable = context === undefined && errorCode === 'MUTATION_FAILED';
        const conflict = errorCode === 'TRANSACTION_RETRY_EXCEEDED' && cause instanceof SimfinityError;
        if ((unavailable || conflict) && await defer()) return;
      }
      const operationIndex = step?.operationIndex ?? (indexed ? error.operationIndex : undefined);
      const failure = step && claimed ? advance(job, { ...step, committed: false, id: null, errorCode })
        : { ...job, status: 'FAILED', errorCode, finishedAt: new Date().toISOString() };
      if (!step && Number.isInteger(operationIndex) && operationIndex >= 0 && operationIndex < pending.total) {
        failure.operationIndex = operationIndex;
      }
      // Close PENDING first if the claim threw. A delayed claim then either
      // loses that race or has already moved this run to RUNNING.
      const recorded = (!claimed && await store.replace(failure, 'PENDING')) || await replace(failure, job.status);
      if (recorded) {
        report(options, pending, 'execute', errorCode, step && claimed ? step.operationIndex : failure.operationIndex);
        if (!claimed) return;
        job = failure;
      } else if (step && !pending.parentId) {
        // Never infer a commit from a callback or a failed CAS. Resume only
        // from this run's durable next position, never by replaying the step.
        const found = await store.get({ jobId: job.jobId, ownerKey: job.ownerKey, namespace: job.namespace });
        if (!success || !matches(found, job) || found.runId !== job.runId || found.status !== success.status
          || found.results?.length !== index + 1) throw new Error('Unconfirmed batch progress');
        job = found;
      }
    } finally {
      if (context != null) {
        try { await options.dispose?.(context); } catch { report(options, pending, 'dispose'); }
      }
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

const restoreOperation = (schema, field, renewal, input, step, contracts, validateBatch) => {
  if (contracts?.[step.operationIndex] === null) throw new ForbiddenError();
  const { signature, restored } = operationContract(schema, field, renewal, input, step, validId);
  if (contracts?.[step.operationIndex] !== signature) {
    throw new SimfinityError('Operation incompatible with current schema', 'SCHEMA_INCOMPATIBLE', 409);
  }
  validateBatch([restored]);
  return { operations: [restored] };
};

export const addAsyncMutations = ({
  query, mutation, adapter, models, options, hasApplicationResolver, classifyThrown, validateBatch, authorizeStep, batchIdentity, versioned,
}) => {
  if (typeof adapter.mutationJobs !== 'function') throw invalid('adapter lacks mutation job storage');
  const store = adapter.mutationJobs(models);
  const active = new Map();
  let outstanding = 0;
  const activity = (delta, job) => {
    outstanding += delta;
    const failed = () => report(options, job, 'activity');
    try { Promise.resolve(options.onActiveChange?.(outstanding)).catch(failed); } catch { failed(); }
  };
  const available = () => options.maxActive === undefined || outstanding + (distributed?.reserving ? 1 : 0) < options.maxActive;
  const distributed = options.distributed && distributedMutations({
    store, options, adapter, model: models[0], capacity: available,
    alert: (row = { jobId: '', operation: 'claim' }) => report(options, row, 'persistence', receiptUnavailable),
  });
  const renewal = options.distributed?.renewal;
  let startWorker;
  const sets = Object.values(mutation.getFields()).some(field => field.extensions.simfinityMutation?.operation === 'update_many');
  const { handle, job } = jobTypes(sets, query, hasApplicationResolver, options.bestEffort, versioned, distributed?.generation?.current);
  const reads = query.toConfig();
  const writes = mutation.toConfig();
  if (Object.hasOwn(reads.fields, 'mutationJob')) throw invalid('mutationJob is reserved');
  reads.fields.mutationJob = {
    description: 'Read a mutation receipt for the current owner.',
    extensions: { simfinityMutationJob: true },
    type: job,
    args: renewal ? { jobId: { type: GraphQLID }, idempotencyKey: { type: GraphQLID } }
      : { jobId: { type: new GraphQLNonNull(GraphQLID) } },
    async resolve(parent, args, context, info) {
      requireNativeAuth(info.schema);
      const ownerKey = await identify(options.ownerKey, context);
      if (renewal && (Object.keys(args).length !== 1 || (args.jobId ?? args.idempotencyKey) == null)) {
        throw new SimfinityError('Expected one receipt selector', 'INVALID_INPUT', 400);
      }
      const jobId = args.jobId ?? submission(args.idempotencyKey, {
        namespace: options.namespace, ownerKey, family: renewal.family,
      }).jobId;
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(jobId)) return null;
      const key = { jobId, namespace: options.namespace, ownerKey };
      // A read can take a PENDING or RUNNING snapshot and complete after
      // the executor has committed and retired. Sample activity before I/O.
      const executing = active.get(jobId);
      const found = await lookup(store, key, options);
      // Another executor may be about to claim PENDING. A read cannot
      // cancel that work or declare interruption from local absence.
      if (found?.parentId || found?.generation !== undefined || (args.idempotencyKey && !found?.batchScope)) return null;
      if (found?.batchScope) {
        if (!distributed) return null;
        return persist(options, found, () => distributed.read(found));
      }
      if (found && found.familyScope !== distributed?.generation?.scope) return null;
      if (found?.bestEffort) {
        if (!options.bestEffort) return null;
        if (found.status === 'RUNNING' || found.status.startsWith('RUNNING:')) {
          return { ...found, status: executing === found.runId ? 'RUNNING' : 'UNKNOWN' };
        }
      }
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
    const independent = transaction && options.bestEffort;
    const authorize = async (schema, input, idempotencyKey, context, step) => {
      const roots = schema.getMutationType().getFields();
      // Strict workers present the original batch to the async grant. Renewal
      // requires independent grants on the singleton at admission and execution.
      const submitted = step ? snapshotArguments(input, field.args) : { ...input };
      if (independent) submitted.bestEffort = !!step;
      if (idempotencyKey !== undefined) submitted.idempotencyKey = idempotencyKey;
      await authorizeOperation(roots[name], undefined, submitted, context, operationInfo(schema, roots[name], submitted));
      const args = step ? snapshotArguments({ operations: [input.operations[renewal ? 0 : step.operationIndex]] }, field.args) : input;
      const info = operationInfo(schema, roots[field.name], args);
      await authorizeOperation(roots[field.name], undefined, args, context, info);
      return { args, info, roots };
    };
    const execute = async (schema, input, idempotencyKey, context, finish, step) => {
      const { args, info, roots } = await authorize(schema, input, idempotencyKey, context, step);
      if (!step) return resolve(undefined, args, context, info, (session, value) => finish(session, summarize(field, roots, value)));
      let id = null;
      const capture = record => { id = resultId(record); };
      return resolve(undefined, args, context, info, async (session, [item]) => finish(session, {
        committed: item.record != null, ...await batchIdentity(step.typeName, id, session),
      }), capture);
    };
    if (transaction && distributed) {
      startWorker = schema => {
        const start = distributed.bind(schema, async (row, { input, steps, idempotencyKey, contracts }, defer, replace) => {
          const step = steps[row.operationIndex];
          const perform = async (context, finish) => {
            requireNativeAuth(schema);
            if (renewal && !await distributed.generation.current()) throw new GenerationConflict();
            const restored = renewal
              ? restoreOperation(schema, field, renewal, input, step, contracts, validateBatch)
              : snapshotArguments(input, field.args, (type, value) => type.parseValue(value));
            if (!renewal) validateBatch(restored.operations);
            return execute(schema, restored, idempotencyKey, context, finish, step);
          };
          activity(1, row);
          try { await run(store, options, row, perform, classifyThrown, [step], defer, replace); }
          finally { activity(-1, row); }
        });
        return { start: (...args) => resource.runInAsyncScope(start, undefined, ...args), activate: distributed.generation?.activate };
      };
    }
    writes.fields[name] = {
      description: `Submit ${field.name} for asynchronous execution and return a job handle.`,
      type: handle,
      args: {
        ...config, idempotencyKey: { type: GraphQLID },
        ...(independent && { bestEffort: { type: new GraphQLNonNull(GraphQLBoolean), defaultValue: false } }),
      },
      extensions: { simfinityAsync: { source: field.name } },
      async resolve(parent, args, context, { schema }) {
        requireNativeAuth(schema);
        const ownerKey = await identify(options.ownerKey, context);
        const total = transaction ? args.operations.length : 1;
        if (total === 0) throw new SimfinityError('Expected at least one operation', 'INVALID_INPUT', 400);
        const input = snapshotArguments(args, field.args);
        const batch = independent && args.bestEffort === true;
        const owner = { namespace: options.namespace, ownerKey };
        const durable = batch && distributed;
        // Object-valued enum tokens are local to a schema. Persist their public
        // names and restore the worker's own tokens before authorization.
        const request = durable ? snapshotArguments(input, field.args, (type, value) => type.serialize(value)) : input;
        const { jobId, requestHash } = submission(args.idempotencyKey, renewal ? { ...owner, family: renewal.family } : owner, field.name,
          batch ? { ...request, bestEffort: true, ...(durable && { scope: distributed.scope }) } : input);
        const key = { jobId, ...owner };
        const pending = {
          ...key, runId: randomUUID(), createdAt: new Date().toISOString(),
          operation: field.name, status: 'PENDING', total, committed: 0, ...(requestHash && { requestHash }),
          ...(batch && { bestEffort: true }),
          ...(renewal && !durable && { familyScope: distributed.scope }),
        };
        const recover = async () => {
          const prior = requestHash && await lookup(store, key, options);
          if (!prior) return null;
          if (prior.operation !== field.name || prior.requestHash !== requestHash || prior.familyScope !== pending.familyScope) {
            throw new SimfinityError('Key already used for another submission', 'IDEMPOTENCY_CONFLICT', 409);
          }
          return { jobId };
        };
        if (durable && renewal) {
          if (!await persist(options, pending, distributed.generation.current)) throw new GenerationConflict();
          const prior = await recover();
          if (prior) return prior;
        }
        let operations;
        if (batch) {
          try { operations = validateBatch(input.operations); }
          catch (error) {
            // A lost response may be retried on a server with tighter limits.
            const prior = await recover();
            if (prior) return prior;
            throw error;
          }
        }
        if (!available()) {
          const prior = await recover();
          if (prior) return prior;
          throw new SimfinityError('No mutation capacity available', 'MUTATION_CAPACITY_EXCEEDED', 503);
        }
        activity(1, pending);
        let scheduled = false;
        try {
          let create = () => insert(store, pending, key);
          if (durable) {
            const contracts = [];
            if (renewal) {
              for (const step of operations) {
                const { signature, restored } = operationContract(schema, field, renewal, request, step, validId);
                try {
                  const single = { operations: [restored] };
                  const { args: checked, info } = await authorize(schema, single, args.idempotencyKey, context, step);
                  await authorizeStep(checked.operations, context, info);
                  contracts.push(signature);
                } catch (error) {
                  if (!(error instanceof ForbiddenError)) throw new ForbiddenError();
                  // A later permission expansion cannot authorize a denied row.
                  contracts.push(null);
                }
              }
            }
            const admit = distributed.prepare(pending, {
              input: request, steps: operations, idempotencyKey: args.idempotencyKey, ...(renewal && { contracts }),
            });
            create = async () => {
              try { return await admit(); }
              catch (error) {
                // A concurrent insert or a lost admission reply can leave a
                // complete committed request. The submitter never schedules it.
                const found = await store.get(key);
                if (!matches(found, key)) throw error;
                return found.runId === pending.runId;
              }
            };
          }
          if (await persist(options, pending, create) === false) {
            const prior = await recover();
            if (prior) return prior;
            throw new SimfinityError('Submission conflict', 'IDEMPOTENCY_CONFLICT', 409);
          }
          if (durable) return { jobId };
          const perform = execute.bind(null, schema, input, args.idempotencyKey);
          active.set(jobId, pending.runId);
          resource.runInAsyncScope(() => setImmediate(() => {
            run(store, options, pending, perform, classifyThrown, operations)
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
  return { query: new GraphQLObjectType(reads), mutation: new GraphQLObjectType(writes), startWorker };
};
