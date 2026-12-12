import { GraphQLBoolean, GraphQLID, GraphQLList, GraphQLObjectType, GraphQLString } from 'graphql';
import { createMongoAdapter, createRuntime } from '../../packages/mongodb/src/index.js';

export function registerAbsenceDirectory(Parent, Child, enabled) {
  const adapter = createMongoAdapter({ selectiveCollectionFrames: enabled });
  const runtime = createRuntime(adapter);
  const visible = { scope: { find: ({ args }) => { args.visible = { value: true }; } } };
  const parentType = new GraphQLObjectType({
    name: 'AbsenceParent', extensions: visible,
    fields: () => ({
      id: { type: GraphQLID }, label: { type: GraphQLString }, visible: { type: GraphQLBoolean },
      children: { type: new GraphQLList(childType), extensions: { relation: { connectionField: 'parent' } } },
    }),
  });
  const childType = new GraphQLObjectType({
    name: 'AbsenceChild', extensions: visible,
    fields: () => ({
      id: { type: GraphQLID }, label: { type: GraphQLString }, visible: { type: GraphQLBoolean },
      parent: { type: parentType, extensions: { relation: { connectionField: 'parent' } } },
    }),
  });
  runtime.connect(Parent, parentType, 'absenceParent', 'absenceParents');
  runtime.connect(Child, childType, 'absenceChild', 'absenceChildren');
  const field = runtime.createSchema().getQueryType().getFields().absenceParents;
  return {
    adapter, parentType,
    async list(args) {
      const context = {};
      const rows = await field.resolve(null, structuredClone(args), context);
      return { ids: rows.map((row) => String(row._id)), count: context.count };
    },
  };
}
