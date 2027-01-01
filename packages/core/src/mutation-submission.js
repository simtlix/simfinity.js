import { createHmac, randomUUID } from 'node:crypto';
import SimfinityError from './errors/simfinity.error.js';

const invalid = () => new SimfinityError('Expected a random UUIDv4 idempotency key and stable scalar inputs', 'INVALID_INPUT', 400);

// Snapshot values have already passed the native input walk. Preserve types
// (including Date and bigint), list order and absent vs null. Input object
// order, aliases, response selections and other request variables are irrelevant.
const canonical = value => {
  if (value === null) return null;
  if (value instanceof Date) return ['date', value.toISOString()];
  if (Array.isArray(value)) return ['list', value.map(canonical)];
  if (typeof value === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    return ['object', Object.keys(value).sort().map(key => [key, canonical(value[key])])];
  }
  if (!['string', 'boolean', 'number', 'bigint', 'undefined'].includes(typeof value)) throw invalid();
  return [typeof value, Object.is(value, -0) ? '-0' : String(value)];
};

// A client retries with the same high-entropy key. Neither that key nor the
// payload goes to storage. Use separate domains for the owner-scoped UUID
// and the request fingerprint. A different submission cannot replace it.
export const submission = (key, owner, operation, args) => {
  if (key === undefined) return { jobId: randomUUID() };
  if (typeof key !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(key)) throw invalid();
  const digest = data => createHmac('sha256', key.toLowerCase()).update(JSON.stringify(data)).digest();
  const uuid = digest(['job', owner.namespace, owner.ownerKey, ...(owner.family ? [owner.family] : [])]);
  uuid[6] = 0x80 | (uuid[6] & 0x0f);
  uuid[8] = 0x80 | (uuid[8] & 0x3f);
  const hex = uuid.toString('hex', 0, 16);
  const jobId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  return { jobId, requestHash: digest(['input', jobId, operation, canonical(args)]).toString('hex') };
};
