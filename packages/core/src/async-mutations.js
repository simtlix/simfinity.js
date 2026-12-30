import { AsyncResource } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import {
  GraphQLEnumType, GraphQLID, GraphQLInt, GraphQLNonNull, GraphQLObjectType, GraphQLString, parse,
} from 'graphql';
import { ForbiddenError } from './auth/errors.js';
import { requireNativeAuth } from './auth/native.js';
import { authorizeOperation, isGeneratedMutationRoot } from './auth/operation-entries.js';
import { snapshotArguments } from './operation-input.js';
import SimfinityError from './errors/simfinity.error.js';

const invalid = reason => new SimfinityError(`Invalid asyncMutations option: ${reason}`, 'INVALID_SCHEMA_OPTIONS', 500);
const validId = id => typeof id === 'string' && id.length <= 128 && id.trim() !== '' && !/[\uD800-\uDFFF]/u.test(id) && !id.includes('\0');
// Capture the server startup scope, never the ambient state of a schema
// builder or HTTP request. Load the runtime at server startup.
const resource = new AsyncResource('SimfinityMutation');
const active = new Map();
const statuses = ['PENDING', 'RUNNING', 'SUCCEEDED', 'FAILED', 'INTERRUPTED', 'UNKNOWN'];
const publicCodes = new Set(['VERSION_CONFLICT', 'VERSION_EXHAUSTED', 'FORBIDDEN', 'UNAUTHENTICATED',
  'INVALID_INPUT', 'INVALID_VERSION', 'REQUIRED_VALUE', 'INVALID_FILTER_VALUE', 'INVALID_FILTER_PATH',
  'VALIDATION_ERROR', 'TRANSACTION_RETRY_EXCEEDED', 'UNSUPPORTED_QUERY', 'NOT_VALID_ID']);

export const readAsyncOptions = option => {
  if (option === undefined) return null;
  if (!option || typeof option !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(option))
    || Reflect.ownKeys(option).some(key => !['namespace', 'owner', 'context', 'dispose'].includes(key))
    || (option.dispose !== undefined && typeof option.dispose !== 'function')
    || !validId(option.namespace) || typeof option.owner !== 'function' || typeof option.context !== 'function') {
    throw invalid('expected namespace, owner and context');
  }
  return { namespace: option.namespace, owner: option.owner, context: option.context, dispose: option.dispose };
};

const identify = async (owner, context) => {
  const identity = await owner(context);
  const { actorId, workspaceId } = identity ?? {};
  if (!validId(actorId) || !validId(workspaceId)) throw new ForbiddenError();
  return { actorId, workspaceId };
};

const jobTypes = (sets) => {
  const id = { type: new GraphQLNonNull(GraphQLID) };
  const handle = new GraphQLObjectType({ name: 'MutationJobHandle', fields: { jobId: id } });
  const status = new GraphQLEnumType({
    name: 'MutationJobStatus', values: Object.fromEntries(statuses.map(value => [value, {}])),
  });
  const job = new GraphQLObjectType({
    name: 'MutationJob',
    fields: {
      jobId: id, status: { type: new GraphQLNonNull(status) }, total: { type: new GraphQLNonNull(GraphQLInt) },
      committed: { type: GraphQLInt }, operation: { type: new GraphQLNonNull(GraphQLString) },
      ...(sets && { matchedCount: { type: GraphQLInt }, modifiedCount: { type: GraphQLInt } }),
      errorCode: { type: GraphQLString }, operationIndex: { type: GraphQLInt },
    },
  });
  return { handle, job };
};

// A failed attempt can stage success and then roll back. A failure must
// win a database CAS against RUNNING. This serializes with a late commit,
// never overwrites a committed receipt and needs no attempt-local flags.
const run = async (store, options, pending, execute, args) => {
  const running = { ...pending, status: 'RUNNING' };
  let context;
  try {
    if (!await store.replace(running, 'PENDING')) return;
    const { actorId, workspaceId } = pending;
    context = await options.context({ actorId, workspaceId });
    if (context == null) throw new ForbiddenError();
    const current = await identify(options.owner, context);
    if (current.actorId !== actorId || current.workspaceId !== workspaceId) throw new ForbiddenError();
    const finish = async (session, result) => {
      const success = { ...running, status: 'SUCCEEDED', committed: pending.total, ...result };
      if (!await store.replace(success, 'RUNNING', session)) throw new Error('Job status changed');
    };
    await execute(args, context, finish);
  } catch (error) {
    const { code, operationIndex } = error?.extensions ?? {};
    const errorCode = publicCodes.has(code) ? code : 'MUTATION_FAILED';
    const failure = { ...running, status: 'FAILED', errorCode };
    if (Number.isInteger(operationIndex) && operationIndex >= 0 && operationIndex < pending.total) {
      failure.operationIndex = operationIndex;
    }
    await store.replace(failure, 'RUNNING');
  } finally {
    active.delete(pending.jobId);
    if (context != null) await options.dispose?.(context);
  }
};

const schedule = (...parameters) => resource.runInAsyncScope(() => {
  setImmediate(() => {
    // Failed status persistence leaves an observable interrupted/unknown
    // receipt. Never retry a business operation to repair its status.
    run(...parameters).catch(() => {});
  });
});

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

export const addAsyncMutations = ({ query, mutation, adapter, models, options }) => {
  if (typeof adapter.mutationJobs !== 'function') throw invalid('adapter lacks mutation job storage');
  const store = adapter.mutationJobs(models);
  const sets = Object.values(mutation.getFields()).some(field => field.extensions.simfinityMutation?.operation === 'update_many');
  const { handle, job } = jobTypes(sets);
  const reads = query.toConfig();
  const writes = mutation.toConfig();
  if (Object.hasOwn(reads.fields, 'mutationJob')) throw invalid('mutationJob is reserved');
  reads.fields.mutationJob = {
    type: job, args: { jobId: { type: new GraphQLNonNull(GraphQLID) } },
    async resolve(parent, { jobId }, context, info) {
      requireNativeAuth(info.schema);
      const identity = await identify(options.owner, context);
      if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(jobId)) return null;
      const key = { jobId, namespace: options.namespace, ...identity };
      // A read can take a PENDING or RUNNING snapshot and complete after
      // the executor has committed and retired. Sample activity before I/O.
      const executing = active.get(jobId);
      const found = await store.get(key);
      if (!found || Object.keys(key).some(k => found[k] !== key[k])) return null;
      if (!executing || executing !== found.runId) {
        if (found.status === 'PENDING') return { ...found, status: 'INTERRUPTED' };
        if (found.status === 'RUNNING') return { ...found, status: 'UNKNOWN', committed: null };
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
    const execute = async (schema, args, context, finish) => {
      const roots = schema.getMutationType().getFields();
      await authorizeOperation(roots[name], undefined, args, context, operationInfo(schema, roots[name], args));
      const info = operationInfo(schema, roots[field.name], args);
      await authorizeOperation(roots[field.name], undefined, args, context, info);
      await resolve(undefined, args, context, info, finish);
    };
    writes.fields[name] = {
      type: handle, args: config, extensions: { simfinityAsync: {} },
      async resolve(parent, args, context, { schema }) {
        requireNativeAuth(schema);
        const identity = await identify(options.owner, context);
        const total = transaction ? args.operations.length : 1;
        if (total === 0) throw new SimfinityError('Expected at least one operation', 'INVALID_INPUT', 400);
        const input = snapshotArguments(args, field.args);
        const pending = {
          jobId: randomUUID(), namespace: options.namespace, ...identity, runId: randomUUID(),
          operation: field.name, status: 'PENDING', total, committed: 0,
        };
        active.set(pending.jobId, pending.runId);
        try {
          await store.create(pending);
          schedule(store, options, pending, execute.bind(null, schema), input);
        } catch (error) {
          active.delete(pending.jobId);
          throw error;
        }
        return { jobId: pending.jobId };
      },
    };
  }
  return { query: new GraphQLObjectType(reads), mutation: new GraphQLObjectType(writes) };
};
