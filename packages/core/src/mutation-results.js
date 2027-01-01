import { GraphQLBoolean, GraphQLID, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { requireNativeAuth } from './auth/native.js';
import { checkList, listDocuments } from './entity-changes.js';
import { RecordVersion } from './record-version.js';

// A receipt is not an enduring read grant. Selecting the historical version
// requires current permission for both id and version on the same visible row.
// A denied version must not mask a separately authorized ID.
const resolveCandidate = (lists, field, current) => async (item, args, context, { schema }) => {
  requireNativeAuth(schema);
  const { operation, typeName, id } = item;
  if (typeof id !== 'string' || !id || item[field] == null) return null;
  const root = schema.getMutationType()?.getFields()[operation];
  const marker = root?.extensions.simfinityMutation;
  const list = lists.get(typeName);
  if (!list || root?.type !== list.type || marker?.typeName !== typeName
    || !['save', 'update', 'state_changed'].includes(marker.operation)) return null;
  try {
    const match = await checkList(schema, list.document, context, { id }, true);
    // Activation can overtake the scoped read after the parent receipt resolved.
    if (match && item.committed && current && !await current()) return null;
    return match ? item[field] : null;
  } catch {
    // A permission failure, a failed read and an absent record are
    // indistinguishable. Never return driver or policy error details.
    return null;
  }
};

export const createJobResults = (query, hasResolver, bestEffort, versioned, current) => {
  const result = new GraphQLObjectType({
    name: 'MutationJobResult',
    fields: {
      operationIndex: { type: new GraphQLNonNull(GraphQLInt) },
      operation: { type: new GraphQLNonNull(GraphQLString) },
      id: {
        type: GraphQLID,
        description: 'The current scoped record ID, or null if unavailable.',
        resolve: resolveCandidate(listDocuments(query, hasResolver), 'id', current),
      },
      ...(bestEffort && {
        committed: { type: GraphQLBoolean },
        errorCode: { type: GraphQLString },
        ...(versioned && { version: {
          type: RecordVersion,
          description: 'The revision written by this independent operation, if still authorized.',
          resolve: resolveCandidate(listDocuments(query, hasResolver, true), 'version', current),
        } }),
      }),
    },
  });
  return {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(result))),
    description: bestEffort
      ? 'Top-level record operations in order. Independent batches include settled failures.'
      : 'Top-level record operations in commit order. Set updates report counts separately.',
    resolve: job => job.status === 'SUCCEEDED' || job.bestEffort ? job.results ?? [] : [],
  };
};
