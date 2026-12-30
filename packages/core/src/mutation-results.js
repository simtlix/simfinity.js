import { GraphQLID, GraphQLInt, GraphQLList, GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql';
import { requireNativeAuth } from './auth/native.js';
import { checkList, listDocuments } from './entity-changes.js';

// A committed ID is a candidate, not an enduring read grant. Resolve it
// only when selected, with this poll's schema, field permissions and scope.
export const createJobResults = (query, hasResolver) => {
  const lists = listDocuments(query, hasResolver);
  const result = new GraphQLObjectType({
    name: 'MutationJobResult',
    fields: {
      operationIndex: { type: new GraphQLNonNull(GraphQLInt) },
      operation: { type: new GraphQLNonNull(GraphQLString) },
      id: {
        type: GraphQLID,
        description: 'The current scoped record ID, or null if unavailable.',
        async resolve({ operation, typeName, id }, args, context, { schema }) {
          requireNativeAuth(schema);
          if (typeof id !== 'string' || !id) return null;
          const root = schema.getMutationType()?.getFields()[operation];
          const marker = root?.extensions.simfinityMutation;
          const list = lists.get(typeName);
          if (!list || root?.type !== list.type || marker?.typeName !== typeName
            || !['save', 'update', 'state_changed'].includes(marker.operation)) return null;
          try {
            const match = await checkList(schema, list.document, context, { id }, true);
            return match ? id : null;
          } catch {
            // A permission failure, a failed read and an absent record are
            // indistinguishable. Never return driver or policy error details.
            return null;
          }
        },
      },
    },
  });
  return {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(result))),
    description: 'Top-level record operations in commit order. Set updates report counts separately.',
    resolve: job => job.status === 'SUCCEEDED' ? job.results ?? [] : [],
  };
};
