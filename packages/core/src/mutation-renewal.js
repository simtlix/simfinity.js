import { createHash, createHmac, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { coerceInputValue, getNamedType, isEnumType, isInputObjectType, isListType, isNonNullType } from 'graphql';
import SimfinityError from './errors/simfinity.error.js';
import { snapshotArguments } from './operation-input.js';

export class GenerationUnavailable extends Error {}

export class GenerationConflict extends SimfinityError {
  constructor() { super('Mutation schema is not current', 'SCHEMA_GENERATION_CONFLICT', 409); }
}

const digest = (key, data) => createHmac('sha256', key).update(JSON.stringify(data)).digest('hex');

// Independent of the encryption key so a mismatched deployment cannot activate a
// second generation stream. Version 5 is disjoint from random and keyed receipt IDs.
const markerId = identity => {
  const hex = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), '5' + hex.slice(13, 16), '8' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
};

// Only fields actually used by this operation bind its identity. A new optional
// field is harmless. Coercion separately detects missing required fields and
// defaults that would insert data. The host covers semantics absent from SDL.
const inputShape = (type, value) => {
  if (value == null) return String(type);
  if (isNonNullType(type)) return ['!', inputShape(type.ofType, value)];
  if (isListType(type)) return [String(type), value.map(item => inputShape(type.ofType, item))];
  if (isEnumType(type)) {
    const token = type.parseValue(value);
    // Object-valued tokens are local to a runtime. Their persistent meaning
    // must be supplied by the host, as for custom scalars and controllers.
    return [type.name, typeof token, typeof token === 'object' ? null : String(token)];
  }
  if (!isInputObjectType(type)) return String(type);
  const fields = type.getFields();
  return [type.name, Object.keys(value).sort().map(name => {
    const field = fields[name];
    return [name, field.defaultValue === undefined ? [] : [field.defaultValue], inputShape(field.type, value[name])];
  })];
};

const incompatible = () => new SimfinityError('Operation incompatible with current schema', 'SCHEMA_INCOMPATIBLE', 409);

export const operationContract = (schema, field, renewal, input, step, validId) => {
  try {
    const { operation, typeName } = step;
    const root = schema.getMutationType().getFields()[operation];
    const marker = root.extensions.simfinityMutation;
    const operationType = getNamedType(field.args.find(arg => arg.name === 'operations').type);
    const value = input.operations[step.operationIndex];
    const copy = structuredClone(value);
    const restored = coerceInputValue(copy, operationType);
    const single = snapshotArguments({ operations: [restored] }, field.args, (type, token) => type.serialize(token));
    if (!isDeepStrictEqual(single.operations[0], value) || marker.typeName !== typeName) throw incompatible();
    const semantic = renewal.contract({ operation, typeName, input: structuredClone(value[operation]) });
    if (!validId(semantic)) {
      // A mistaken async callback must not surface its rejection outside the job.
      if (semantic instanceof Promise) semantic.catch(() => {});
      throw incompatible();
    }
    const signature = createHash('sha256').update(JSON.stringify([
      field.name, operation, typeName, marker.operation, marker.action, marker.from, marker.to,
      inputShape(operationType, value), semantic,
    ])).digest('hex');
    return { signature, restored };
  } catch {
    throw incompatible();
  }
};

export const mutationGeneration = (store, options) => {
  const { namespace, distributed: { key, renewal: { family, generation } } } = options;
  const identity = ['simfinity-renewal-v1', namespace, family];
  const scope = digest(key, identity);
  const lookup = { namespace, jobId: markerId(identity), ownerKey: 'simfinity-generation' };
  let marker;
  const bind = execution => {
    marker = {
      ...lookup, generation, runId: scope, status: 'GENERATION:' + digest(key, [generation, execution]),
      operation: 'generation', total: 0, committed: 0, createdAt: new Date().toISOString(),
    };
  };
  const current = async () => {
    try { return (await store.get(lookup))?.status === marker.status; }
    catch { throw new GenerationUnavailable(); }
  };
  const activate = async () => {
    const prior = await store.get(lookup);
    if (!prior) {
      if (await store.create(marker)) return;
    } else if (prior.runId === scope && Number.isSafeInteger(prior.generation) && prior.generation < generation) {
      if (await store.replace(marker, prior.status)) return;
    }
    if (!await current()) throw new GenerationConflict();
  };
  // A read in a snapshot is insufficient. Force a physical write, including
  // on MongoDB, so publication and this transaction have one commit order.
  const fence = async session => {
    if (!await store.replace({ ...marker, fence: randomUUID() }, marker.status, session)) throw new GenerationConflict();
  };
  return { scope, activate, bind, current, fence };
};
