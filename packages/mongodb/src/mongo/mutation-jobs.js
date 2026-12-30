import { SimfinityError } from '@simtlix/simfinity-core';

const COLLECTION = '__simfinity_mutation_jobs';
const standalone = { writeConcern: { w: 'majority' } };
// A collection provisioned by the host can have a case-insensitive default.
const collation = { locale: 'simple' };
// Never let driver options such as ignoreUndefined drop an owner or state predicate.
const token = value => {
  if (typeof value !== 'string' || !value) {
    throw new SimfinityError('Incomplete mutation job condition', 'INVALID_RECORD_OPERATION', 500);
  }
  return value;
};
const selector = ({ jobId, namespace, actorId, workspaceId }) => ({
  _id: token(jobId), namespace: token(namespace), actorId: token(actorId), workspaceId: token(workspaceId),
});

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
  return {
    async create(job) {
      await collection().insertOne({ ...job, ...selector(job) }, standalone);
    },
    async get(key) {
      return collection().findOne(selector(key), { projection: { _id: 0 }, collation, readPreference: 'primary' });
    },
    async replace(job, expectedStatus, session) {
      if (session && (!session.inTransaction() || session.client !== connection.getClient())) {
        throw new SimfinityError('Expected an active transaction on the mutation job database', 'ACTIVE_TRANSACTION_REQUIRED', 400);
      }
      const result = await collection().replaceOne(
        { ...selector(job), status: token(expectedStatus) }, { ...job }, { collation, ...(session ? { session } : standalone) },
      );
      return result.matchedCount === 1;
    },
  };
};
