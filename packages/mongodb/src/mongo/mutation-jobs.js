import { SimfinityError } from '@simtlix/simfinity-core';

const COLLECTION = '__simfinity_mutation_jobs';
const standalone = { writeConcern: { w: 'majority' } };
// A collection provisioned by the host can have a case-insensitive default.
const collation = { locale: 'simple' };
// ignoreUndefined can drop a predicate. BSON replaces lone surrogates with U+FFFD.
const token = value => {
  if (typeof value !== 'string' || !value || /[\uD800-\uDFFF]/u.test(value)) {
    throw new SimfinityError('Incomplete mutation job condition', 'INVALID_RECORD_OPERATION', 500);
  }
  return value;
};
const selector = ({ jobId, namespace, ownerKey }) => ({
  _id: token(jobId), namespace: token(namespace), ownerKey: token(ownerKey),
});
const receipt = job => ({ ...job, ...selector(job), runId: token(job.runId) });
const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const jobIdPattern = new RegExp(`^${uuid}$`);
const running = new RegExp(`^RUNNING:${uuid}$`);
const read = { projection: { _id: 0 }, collation, readPreference: 'primary' };

export const mutationJobs = (models) => {
  const connection = models[0]?.db;
  if (!connection || models.some(model => model?.db !== connection)) {
    throw new SimfinityError('Mutation jobs require one MongoDB database connection', 'INVALID_SCHEMA_OPTIONS', 400);
  }
  if (models.some(model => model.collection.collectionName === COLLECTION)) {
    throw new SimfinityError(`${COLLECTION} is reserved for mutation jobs`, 'INVALID_SCHEMA_OPTIONS', 400);
  }

  // A schema may precede connection. No writes or DDL until the first submission.
  const collection = () => connection.db.collection(COLLECTION);
  const write = session => {
    if (!session) return standalone;
    if (!session.inTransaction() || session.client !== connection.getClient()) {
      throw new SimfinityError('Expected an active transaction on the mutation job database', 'ACTIVE_TRANSACTION_REQUIRED', 400);
    }
    return { session };
  };
  return {
    supportsRenewal: true,
    isDuplicateKey: error => error?.name === 'MongoServerError' && error.code === 11000,
    async create(job, session) {
      try {
        await collection().insertOne(receipt(job), write(session));
        return true;
      } catch (error) {
        // A duplicate in a transaction aborts it. Let its owner recover after rollback.
        if (!session && error.code === 11000 && error.keyPattern?._id === 1) return false;
        throw error;
      }
    },
    async get(key) {
      return collection().findOne(selector(key), read);
    },
    async getMany(keys) {
      if (!Array.isArray(keys) || !keys.length) throw new SimfinityError('Expected mutation job keys', 'INVALID_RECORD_OPERATION', 500);
      const { namespace, ownerKey } = selector(keys[0] ?? {});
      const ids = Array.from(keys, key => {
        if (key?.ownerKey !== ownerKey || key.namespace !== namespace || !jobIdPattern.test(token(key.jobId))) {
          throw new SimfinityError('Invalid mutation job keys', 'INVALID_RECORD_OPERATION', 500);
        }
        return key.jobId;
      });
      return collection().find({ _id: { $in: ids }, namespace, ownerKey }, {
        ...read, readConcern: { level: 'majority' },
      }).toArray();
    },
    async claim(scope, leaseMs, status, session) {
      if (!/^[a-f0-9]{64}$/.test(token(scope)) || !running.test(token(status))
        || !Number.isSafeInteger(leaseMs) || leaseMs <= 0 || leaseMs > 2147483647) {
        throw new SimfinityError('Invalid mutation job claim', 'INVALID_RECORD_OPERATION', 500);
      }
      const now = { $toLong: '$$NOW' };
      return collection().findOneAndUpdate({
        workScope: scope, status: { $in: ['PENDING', running] }, readyAt: { $gte: 0 },
        $expr: { $lte: ['$readyAt', now] },
      }, [{ $set: { status: { $literal: status }, readyAt: { $add: [now, leaseMs] } } }], {
        ...write(session), collation, sort: { createdAt: 1, _id: 1 }, projection: { _id: 0 },
        returnDocument: 'after', includeResultMetadata: false,
      });
    },
    async replace(job, expectedStatus, session, options) {
      const filter = { ...selector(job), runId: token(job.runId), status: token(expectedStatus) };
      if (options !== undefined) {
        if (options?.requireLease !== true || !session || !running.test(expectedStatus)) {
          throw new SimfinityError('Invalid mutation job lease condition', 'INVALID_RECORD_OPERATION', 500);
        }
        filter.$expr = { $and: [{ $isNumber: '$readyAt' }, { $gt: ['$readyAt', { $toLong: '$$NOW' }] }] };
      }
      const result = await collection().replaceOne(filter, receipt(job), { collation, ...write(session) });
      return result.matchedCount === 1;
    },
  };
};
