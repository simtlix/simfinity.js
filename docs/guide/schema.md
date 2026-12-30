---
title: Schema definition
description: Define GraphQL object types, register models, configure field metadata, and build your Simfinity schema.
---

# Schema definition

A GraphQL object type is the starting point for both your API and generated storage. Simfinity reads its fields and extensions to create input types, queries, mutations, relationship resolvers, and either Mongoose models or PostgreSQL tables.

<DomainDiagram kind="schema" />

Examples use the selected runtime from [database setup](./databases#runtime-setup-for-shared-examples). After `createSchema()`, PostgreSQL also requires awaited storage initialization before operations are served.

## Define an entity

```javascript
import {
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';
import { simfinity } from './runtime.js';

const SerieType = new GraphQLObjectType({
  name: 'Serie',
  description: 'A television serie available in the catalog.',
  fields: {
    id: { type: GraphQLID },
    name: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'The name shown to viewers.',
    },
    year: { type: GraphQLInt },
    tags: { type: new GraphQLList(GraphQLString) },
    createdAt: {
      type: GraphQLString,
      extensions: { readOnly: true },
    },
  },
});

simfinity.connect(null, SerieType, 'serie', 'series');
const schema = simfinity.createSchema();
```

Use `id: { type: GraphQLID }` for the entity identifier. Simfinity supplies an `id` resolver for connected types. MongoDB reads `_id`; PostgreSQL exposes `id` and `_id` as the same UUID. The generated creation input omits `id`; the update input requires it.

Descriptions are part of your public API. Write them for the people using autocomplete, introspection, and [generated MCP tools](./mcp).

## Register types before building

Call `connect()` for each type that needs its own root operations, then call `createSchema()` after all types are registered:

```javascript
simfinity.connect(null, SerieType, 'serie', 'series');
simfinity.connect(null, SeasonType, 'season', 'seasons');

const schema = simfinity.createSchema();
```

Here `SeasonType` is another `GraphQLObjectType`, such as the one in the [relationships guide](./relationships). With the MongoDB facade, the first argument can be an existing Mongoose model or `null` to generate one. PostgreSQL registrations pass `null`. The optional arguments attach a controller, a model callback, and a state machine; see the [core API reference](../reference/api).

::: info Registration belongs to a runtime
Type registrations and middleware belong to the selected runtime instance. The default MongoDB and PostgreSQL module facades each expose one instance; `createPostgres()` creates a separate PostgreSQL runtime with its own registrations. Register the application's types during startup and reuse the built schema. Do not register types or create a new schema for each request.
:::

### Original schema families

An application can publish a nullable, named output field while requests on an earlier schema finish. Opt in when constructing the runtime. For fixed bindings, register them before connecting the entities. Each binding fixes the field's scalar or enum type and its resolver. The manifest selects a binding and supplies a stable application key. The option is available through `createRuntime` from `@simtlix/simfinity-core` with an engine adapter such as `createMongoAdapter()`. The package-root facades and `createPostgres()` do not accept it yet.

```javascript
import { GraphQLFloat } from 'graphql';
import { createRuntime } from '@simtlix/simfinity-core';
import { buildClientDescriptor } from '@simtlix/simfinity-descriptor';

const runtime = createRuntime(adapter, { schemaVariants: {
  Serie: {
    rating: {
      type: GraphQLFloat,
      resolve: (serie, _args, context, _info, key) =>
        context.ratings.load({ serieId: serie.id, key }),
    },
  },
} });
runtime.connect(null, SerieType, 'serie', 'series');
const base = runtime.createSchema();
const family = runtime.sealSchemaFamily(base);
const member = family.createVariant({
  revision: 'catalog-2',
  fields: [{ owner: 'Serie', name: 'viewerRating', binding: 'rating', key: 'audience' }],
});
const descriptor = buildClientDescriptor(member.schema);
// A query on member.schema can select { series { name viewerRating } }.
```

The runtime captures the reachable application declarations at registration. Declare relationship targets and field thunks before registering them. Build the base once. Each member has fresh application types and generated roots, inputs and reference resolvers. Storage preparation and model creation run once for the base. The adapter stays bound to those registrations and models. A member can therefore publish only virtual outputs with the same storage layout. Building it reuses the transaction driver and adds no mutation inputs, filters or sort keys.

Each member preserves the base type and coercion rules of [validated scalars](../reference/scalars). For example, a field that requires a complete email address on input still accepts a fragment such as `"example"` in an `ILIKE` filter. The client descriptor reports `String` as its base scalar in every revision.

For definitions that change after startup, opt in with `schemaVariants: {}` or keep the existing binding map. Trusted server code can declare an output directly when it builds a member. Supply the complete set of published fields for that revision. A new revision can omit a field, replace its type or use different enum values under the same type name.

```javascript
import { GraphQLEnumType, GraphQLList, GraphQLObjectType, GraphQLString } from 'graphql';

function publish(revision, allowedCodes) {
  const code = new GraphQLEnumType({
    name: 'RegionCode',
    values: Object.fromEntries(allowedCodes.map(name => [name, {}])),
  });
  const duration = new GraphQLObjectType({
    name: 'Duration',
    fields: { value: { type: GraphQLFloat }, unit: { type: GraphQLString } },
  });
  return family.createVariant({
    revision,
    fields: [
      { owner: 'Serie', name: 'regions', type: new GraphQLList(code),
        resolve: (serie, _args, ctx) => ctx.allowedRegions.load(serie.id) },
      { owner: 'Serie', name: 'duration', type: duration,
        resolve: (serie, _args, ctx) => ctx.duration.load(serie.id) },
    ],
  });
}
```

Build and protect a member before routing new requests to it. In-flight requests can finish on their original without stopping the runtime. A failed build issues no member. The core holds no current-revision pointer. Only include types, descriptions and options the audience may discover. Never accept resolver code from clients. Install a rule for each published field and each selected property of a value object under default denial. The owner must authorize returned values, including each list item.

Direct declarations take a nullable scalar, enum, passive object or list. An object exposes its own data properties. It cannot add resolvers, arguments, storage relationships, interfaces, executable extensions or cycles. Accessors and methods are ignored. Return plain data from trusted resolvers since JavaScript proxies can execute traps during property inspection. Use GraphQL specified scalars or custom scalars declared before sealing. Sealed scalar and enum declarations can be reused by identity. Registered objects remain reserved. Declare a fresh value type when its shape changes and share a single instance per name within the member.

A member allows 256 direct outputs, 64 new named types, 1,024 field visits across expanded paths, four object levels, 256 values per new enum and one list per path. List elements and nested properties can be non-null. A list resolver must return an array of at most 256 items or a permitted null value. An oversized result produces a field error without truncation. Invalid declarations fail with `INVALID_SCHEMA_VARIANT`. The existing binding/key form remains available for predeclared scalars and enums.

Select one issued member for a request. Pass its exact schema to GraphQL validation, execution and the [client descriptor](../reference/client-descriptor). `family.memberFor(schema)` returns the issued member for that object, including the base (revision `null`). The application owns the meaning, routing and retention of revision labels and installs its authorization rules, including rules for published fields, on each original before serving it. An issued member establishes its family identity only. Resolver callbacks keep their original closures and should use request context for request-specific data. For a union or interface, return the concrete type name from `resolveType` (for example, `value => value.kind` when `kind` holds that name). GraphQL resolves the name against the executing member; a callback that captures a base type object keeps that original pointer.

### Types belong to one runtime

`createSchema()` adds generated resolvers and filter arguments to the relation fields of your type objects. Those resolvers read through the runtime that created them: its adapter, registrations, middleware and scopes. When a runtime first creates a schema, it therefore claims two kinds of object types:

- **Bound types**: each type whose non-embedded relation fields receive this runtime's generated resolvers. These are usually the registered types that have relations. The resolvers that an adapter's `readEmbeddedValue` hook adds to nullable, singular embedded object fields (MongoDB's adapter defines it) read no data, so they do not bind their types; they also read as `null` an embedded object that holds no data and misses a required member, as described in [MongoDB embedded objects in hydrated documents](./mutations#update-selected-fields).
- **Reserved types**: each object type the schema reaches that still has a non-embedded relation field without a resolver, such as an unregistered custom mutation result with a relation field. Reserving it stops another runtime from later generating resolvers that this schema would execute.

A schema reaches a type through registered types, fields, interfaces, union members and custom mutation results, as GraphQL itself does. Another runtime cannot use a claimed type: registering it with `connect()` or `addNoEndpointType()`, or building a schema that reaches it, throws `TYPE_BOUND_TO_OTHER_RUNTIME` (409).

Copies are checked too. After a runtime generates a relation field's resolver, a copy of that field keeps the generated resolver, or the field's `extensions` object, or both. `createSchema()` rejects a reachable type with such a copy, with the message `Field Type.field was copied from a relation field that another Simfinity runtime generated, with its resolver or its extensions; …`. This covers `new GraphQLObjectType(BookType.toConfig())` and `fields: () => ({ ...BookType.toConfig().fields })`, including a `fields` thunk that is defined at startup but runs only when the second runtime builds its schema. `connect()` accepts such a copy; `createSchema()` rejects it before building anything. In detail:

- A copied field without a resolver is accepted, as in 3.5.2: the second runtime generates its own resolver for it.
- A copied field whose resolver the first runtime generated is rejected, also after `createAuthPlugin` wrapped that resolver, because the auth plugin's wrapper keeps its owner.
- On an object type, a copied field whose resolver Simfinity neither generated nor wrapped, such as your own resolver, is rejected when it keeps the copied `extensions` object. Simfinity cannot tell such a resolver apart from a generated resolver that other code wrapped in place. Give the field its own `extensions` object, or define the field for each runtime.
- Interface fields are not checked, because graphql-js never runs an interface field's resolver; the object types that implement the interface, and the types its fields reference, are checked.

The check has one known gap: a generated resolver that a third-party tool wrapped in place, such as Envelop or OpenTelemetry-style instrumentation, copied together with a rebuilt `extensions` object, is not detected, and the copy reads through the first runtime. Creating the type objects for each runtime avoids it.

To serve the same model from two runtimes, create the type objects once per runtime, for example with a factory function:

```javascript
const createTypes = () => {
  const SeasonType = new GraphQLObjectType({ name: 'Season', fields: () => ({ /* ... */ }) });
  const SerieType = new GraphQLObjectType({ name: 'Serie', fields: () => ({ /* ... */ }) });
  return { SerieType, SeasonType };
};

// first and second are two runtimes, such as two createPostgres() instances.
const catalog = createTypes();
first.connect(null, catalog.SerieType, 'serie', 'series');
first.connect(null, catalog.SeasonType, 'season', 'seasons');

const archive = createTypes();
second.connect(null, archive.SerieType, 'serie', 'series');
second.connect(null, archive.SeasonType, 'season', 'seasons');
```

These object types can be shared between runtimes:

- types without non-embedded relation fields, such as scalar-only types and types whose relation fields are all embedded;
- types whose non-embedded relation fields all have your own resolvers.

Resolvers that an adapter's `readEmbeddedValue` hook adds to nullable, singular embedded object fields do not prevent sharing: every runtime that shares the type reads those fields through the hooks (`readEmbeddedValue` and, when defined, `rawEmbeddedValue`) of the first runtime that added them, so runtimes without the hook, such as PostgreSQL, also read as `null` an embedded object that holds no data and misses a required member. A shared type also has a single `id` rule. Once a runtime that registers the type as an entity builds its schema, every runtime that shares the type reads and filters its `id` as an entity's, including runtimes that only embed it; see [supporting types without endpoints](#supporting-types-without-endpoints).

Another runtime can also use a copy made with `toConfig()` before the first runtime built its schema, because the copy's fields do not yet hold generated resolvers. The copy then belongs to that other runtime. A factory function is safer: a copy made too late fails at startup.

A custom mutation result type that is not registered and has a non-embedded relation field without a resolver cannot be shared. If two runtimes pass the same `CheckoutResult` type object, with an `order` relation, to `registerMutation()`, the first schema reserves it and the second runtime's `createSchema()` throws `TYPE_BOUND_TO_OTHER_RUNTIME`. That error message mentions generated relation resolvers even though none were generated. Create the result type for each runtime, or give its relation field your own resolver.

A runtime can rebuild its own schema from the types it claimed.

## What gets generated

For a connected `Serie` type:

| Artifact | Name or behavior |
| --- | --- |
| Output type | Your `Serie` object type |
| Creation input | `SerieInput` |
| Update input | `SerieInputForUpdate` |
| Collection operation inputs | `OneToManySerieAseasons`, `OneToManySerieUseasons`; see [generated collection input names](./relationships#generated-collection-input-names) |
| Storage model | Mongoose model/collection or PostgreSQL table named from `Serie` |
| Root queries | `serie`, `series`, `series_aggregate` |
| Root mutations | `addserie`, `updateserie`, `deleteserie` |
| Eligible types in unreleased source | [`updateManyserie`](./server-side-operations#update-a-matching-set) with `SerieSetPatch`. Requires an explicit grant. Use `extensions.updateMany: false` to omit the type or exclude a field. |

Scalar and enum fields become filters on the list query, except [virtual fields](./queries#virtual-fields), which get neither filters nor inputs. Object and collection fields receive relation-aware inputs. State machines add their own action mutations.

A GraphQL input object needs at least one field, so Simfinity leaves out a generated input that would have none, and logs a `Configuration issue` warning:

- A type without writable fields, such as one with only `id` and `readOnly` or virtual fields, has no `add<type>` mutation; create its records with a registered mutation whose input is not `getInputType(Type)`, which has no fields. A state machine type whose only writable field is its managed `state` has none either; that registered mutation must set the initial state, as `saveObject()` does. Without a writable `id` (none, or a `readOnly` one), the type also has no `update<type>` mutation or state machine actions, only `delete<type>`.
- A referenced collection whose child has no writable field besides its back-reference has no `added` operation, and one whose child's update input would be empty has no `updated` operation; see [create children with their parent](./relationships#create-children-with-their-parent).
- An embedded field whose embedded type has no writable fields is left out of the owner's create input, update input or both; an embedded type whose only writable field is `id` stays in update inputs only. When such a field is non-null (`stamp: Stamp!` or `stamps: [Stamp]!`), generated creates could not set it, so `createSchema()` throws `INVALID_MODEL` (400, `Doc.stamp is non-null but its embedded type Stamp has no writable fields, …`) when the schema's generated mutations reach the owner's create input; otherwise the field is only left out. Mark the field `readOnly` and set it in a controller, or make it nullable.

Interface and union fields are output-only on the default MongoDB runtime and with custom adapters:

- Generated inputs leave them out, so generated mutations cannot set them. A field that is not `readOnly` logs a `Configuration issue` warning once: `Type.field has an interface or union type, so generated inputs leave it out and generated mutations cannot set it; …`.
- A single interface or union field gets no filter argument on list, aggregate and collection queries. A list of them keeps the `QLTypeFilterExpression` argument it has always had; send it only as `null`.
- `AND`/`OR` conditions that name such a field reject non-null values with `INVALID_FILTER_VALUE`. A `null` condition matches every record, because nothing is stored. With your own resolver the field is rejected with `FORBIDDEN_FILTER_PATH` (403).
- Resolve these fields yourself and mark them `readOnly`.
- A type whose generated input would have no fields, such as a collection child with only `id`, the back-reference and `readOnly` or interface/union fields, loses the inputs and mutations that would take that input, with a warning, as described above. See the [upgrade notes](../resources/compatibility#generated-inputs-without-fields).

PostgreSQL and `referentialIntegrity: 'transactional'` MongoDB reject these fields with `INVALID_MODEL` (400, `Unsupported field type at Type.field`), unless they are [virtual](../reference/extensions#virtual): a virtual field stores nothing, so any output type, interfaces and unions included, works as its result on every backend.

Every schema also contains `RelationType` and `FieldExtensionsType`, which describe field extensions in introspection. When the first Simfinity schema of a process has an application type with either name, Simfinity names its own types `SimfinityFieldExtensionsType` and `SimfinityRelationType` instead, with a number appended when those names are taken too, in every schema the process constructs from then on, and logs a `Configuration issue` warning; use these names in named fragments and permission maps. The first Simfinity schema of the process fixes the names, so a later `createSchema()` with a type that has one of the current names throws `RESERVED_TYPE_NAME` (500), before models are created when the type is an included endpoint type, a registered mutation's input or output type, an output type they reach or a field argument's type, and when the schema is constructed otherwise, such as for a type inside an input object's fields: create the schema that has such a type first, or rename the type. Test suites and processes with several runtimes depend on that order. See the [upgrade notes](../resources/compatibility#application-types-named-relationtype-or-fieldextensionstype). An application scalar named `JSON` is reused for [aggregation results](../reference/aggregation#input-types); any other application type named `JSON` makes `createSchema()` fail with `Schema must contain uniquely named types`.

A generated Mongoose model stores enum internal values with their own type: numbers when every value is a number, booleans when every value is a boolean, strings when every value is a string, and any other combination of strings, numbers, booleans and `null` as given. Enums with other internal values (objects, dates) keep string storage, so writes of those values are rejected on MongoDB. Any scalar (non-list) enum field named `state` whose values are not all strings is also stored as given, at any level and whether or not its type has a state machine, because state machines persist state names there. Embedded types can declare a field named `type`.

MongoDB therefore compares, sorts and groups numeric and boolean enums by their own type, while PostgreSQL stores every enum as text and uses the text form. With `TWO: { value: 2 }` and `TEN: { value: 10 }`, filter `LT TEN` selects `TWO` on MongoDB and nothing on PostgreSQL, an ascending sort puts `TEN` first only on PostgreSQL, and aggregate `groupId` is `10` on MongoDB and `"10"` on PostgreSQL. Use string internal values when both backends must order an enum the same way.

Earlier versions stored every generated enum value as a string. Unscoped reads by ID convert legacy strings in number and boolean enum fields, but lists, aggregations and filters use the stored strings, so convert them once in the collection named after the type, for example `db.Task.updateMany({ priority: { $type: 'string' } }, [{ $set: { priority: { $toInt: '$priority' } } }])`. Use `$toDouble` for fractional values, `{ $eq: ['$flag', 'true'] }` for booleans and `{ $map: { input: '$priorities', in: { $toInt: '$$this' } } }` for lists; in embedded lists, merge the converted field into each item with `$mergeObjects`. Fields stored as given, such as mixed-value enums and non-string `state` fields without a state machine, keep legacy strings on every read, so update each legacy string to its value. If distinct internal values shared the same string representation (for example, `1` and `"1"` in a mixed enum), the stored text cannot recover the original type; choose the migration mapping using application-specific information. For a `unique` enum field, convert before accepting new writes (or resolve duplicates first): a new `1` can otherwise be stored next to a legacy `"1"`, and the conversion then stops with a duplicate-key error.

`GraphQLNonNull` makes scalar, enum, object, and list fields required in the creation input. Ordinary update fields have only their outer non-null wrapper removed so a partial update can omit them. List items keep their nullability: `[String!]!` becomes `[String!]` for updates. Supported validated scalars, date scalars, embedded lists, and referenced collections follow the same wrapper handling. Use [validation](./validation) for rules that must hold during updates; input optionality is not a substitute for a domain rule.

### Fields named like Object.prototype members

A field can be named like a member that every JavaScript object inherits: `constructor`, `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`, `toString` or `valueOf`. Simfinity reads only the value such a field holds, never the inherited member. An omitted field is stored as a field with another name would be: without a value, or as `[]` for a list. An update that does not mention it keeps the stored value, and an absent value reads `null`. For output fields with these names that have no resolver of their own, on registered types and the embedded types they reach, Simfinity installs a resolver that returns `null` for the inherited member and otherwise reads the value as graphql's default resolver does, so own values, methods and class getters still work. Custom mutation result types that are not registered do not get it. A reference named `constructor` reads its `connectionField`.

Some limits remain:

- graphql-js 16 reads variable input objects with plain property access. A JSON variable that omits such a field therefore passes the inherited function, and the request fails before Simfinity runs: `Variable "$input" got invalid value [function toString] at "input.toString"; String cannot represent a non string value: [function toString]`. Nothing is written. Inline literal arguments are not affected. Clients that send input as variables, including MCP tool calls, must include these fields: `null` stores nothing in a create, and clears the stored value in an update, so send the current value to keep it.
- On MongoDB, `createSchema()` rejects the fields that Mongoose cannot store, with `INVALID_MODEL` (400, `Type.field cannot be stored on MongoDB: …`), where `Type` is the type that declares the field. These are an embedded object or embedded list with one of these names, at any depth, and any field stored under the path `constructor`, which Mongoose drops from every write: a scalar or scalar list named `constructor`, a reference named `constructor` stored under its own name, and a reference whose `connectionField` is `constructor`. On MongoDB, use these names only for scalars, scalar lists and references, do not name a scalar or scalar list `constructor`, and store a reference named `constructor` under another `connectionField`. A collection whose `connectionField` is `constructor` and whose child type has no field of that name is rejected the same way, naming `Child.constructor`, because the private link field Simfinity would add to the child is dropped too. Models that you pass to `connect()` are not checked. PostgreSQL stores all these fields.
- On MongoDB, a document stored without a list with such a name, such as one written before the field was added or outside Simfinity, reads `null` for that list in by-ID reads and mutation results, where a missing list with another name reads `[]`; list queries read `null` for both. The next update of an embedded object stores `[]` for its missing list members, but a missing root list stays missing until a write sets it.

Versions before 3.5.6 stored the text of the inherited function, or an object built from it, for some of these fields; see the [upgrade notes](../resources/compatibility#fields-named-like-object-prototype-members).

## Field metadata

Use standard GraphQL `extensions` to configure Simfinity behavior:

| Extension | Purpose | Learn more |
| --- | --- | --- |
| `relation` | Describe embedded objects and references | [Relationships](./relationships) |
| `readOnly` | Exclude a field from create and update inputs | [Controllers](./controllers) |
| `virtual` | Compute a field with its own resolver and store nothing | [Virtual fields](./queries#virtual-fields) |
| `unique` | Add a unique index for supported generated string and number fields | [Field extensions](../reference/extensions) |
| `validations` | Run validators during create and update materialization | [Validation](./validation) |

A read-only field without its own resolver remains stored and queryable. Set its persisted value in a controller or through your own model logic:

```javascript
const controller = {
  onSaving: async (document) => {
    document.createdAt = new Date().toISOString();
  },
};

simfinity.connect(null, SerieType, 'serie', 'series', controller);
```

This registration replaces the earlier `connect()` line; perform it before building the schema.

A field that your resolver computes on every read, optionally from arguments, is a [virtual field](./queries#virtual-fields): declare it with `extensions: { virtual: true }`, and no backend stores it, no generated input contains it, and client filter, sort and aggregation paths cannot name it. Clients read it through the type's generated queries, after the type's scope. Use one for a read that the filter language cannot express.

## Supporting types without endpoints

Use `addNoEndpointType()` for a type that should appear inside another object without its own root CRUD operations:

```javascript
const DirectorType = new GraphQLObjectType({
  name: 'Director',
  fields: {
    name: { type: GraphQLString },
    country: { type: GraphQLString },
  },
});

simfinity.addNoEndpointType(DirectorType);
```

Then reference it from `SerieType` with `extensions.relation.embedded: true`. See the [embedded object example](./relationships#embedded-objects) for the complete definition.

A type registered with `addNoEndpointType()` is an embedded value: it is stored inside its owner, gets no storage of its own and returns its declared `id` member. It can reference entities, but nothing can reference it. Use `connect()` for a type that has its own storage: one that needs root CRUD operations, or that a reference or a referenced collection targets. An entity's `id` resolves to its stored identity (`_id` on MongoDB), whatever the `createSchema()` allowlists include, so leaving a referenced entity out of the allowlists gives it no root fields and keeps its identity.

One type cannot be both an entity and an embedded value. `createSchema()` rejects an embedded field whose type is registered with `connect()`, and a reference or a referenced collection whose target is registered with `addNoEndpointType()`, with `INVALID_MODEL` (400); see [embedded values and entities](./relationships#embedded-values-and-entities). When an entity's data should also be copied into another record, embed a separate embedded value type.

## Use an existing Mongoose model

This option applies to `@simtlix/simfinity-js`. PostgreSQL generates its storage description from GraphQL metadata and requires `null` as the model argument.

You can retain an existing Mongoose schema, indexes, and collection mapping:

```javascript
import mongoose from 'mongoose';

const serieSchema = new mongoose.Schema({
  name: String,
  year: Number,
  tags: [String],
  createdAt: String,
});

const SerieModel = mongoose.model('Serie', serieSchema, 'catalog_series');
simfinity.connect(SerieModel, SerieType, 'serie', 'series');
```

Place the import at the top of your module. Supply the model instead of `null`, before calling `createSchema()`. Keep the GraphQL fields and MongoDB storage fields aligned, particularly each relation's `connectionField`.

A supplied model may use another connection, such as one from `mongoose.createConnection()`. Generated mutations and `saveObject()` use the model's connection. In the default `referentialIntegrity: 'off'` mode, custom mutations use the default Mongoose connection unless it is unused and every registered model shares one MongoDB client; with transactional reference integrity they use the first protected model's connection. See [which connection the session uses](./mutations#which-connection-the-session-uses-on-mongodb).

PostgreSQL applications call and await `initializeDatabase()` after `createSchema()`. See the [PostgreSQL quick start](./postgresql) for create and read-only validation modes.

Models with application `_id` setters keep the read that generated mutations otherwise skip before a delete or an update, because setters can branch on the query operation before casting; Mongoose's built-in automatic ObjectId setter remains eligible for the optimization. The [3.6.0 upgrade notes](../resources/compatibility#upgrade-to-3-6-0) list every case that keeps the read.

## Work with the built schema

Pass the schema directly to your server. Extend it through custom resolvers, such as [virtual fields](./queries#virtual-fields) on registered types, Simfinity middleware, or Envelop plugins.

::: warning Preserve schema identity
Do not wrap a Simfinity schema with `graphql-middleware`'s `applyMiddleware()` or rebuild it with `mapSchema()`. Simfinity extends GraphQL introspection with relation metadata, and schema cloning can duplicate those types. Use the [Envelop authorization plugin](./authorization) and in-place resolver wrapping instead.
:::

## Managed record versions

Declare `extensions: { concurrency: { mode: 'optimistic' } }` before the first successful `createSchema()` containing an entity. Simfinity injects `version: RecordVersion!`, which is `readOnly` but required as an update/delete precondition, excluded from creates, and not queryable. Do not declare a business field or relationship storage path named `version` on a protected type, or use `RecordVersion` on another stored field. Protected types cannot be embedded and must be registered as entities in every runtime whose schema reaches them. Schemas containing protection reserve `RecordVersion` and `RecordVersionRef`. Protection is fixed after schema creation; a failed build after injection retains the field on the type object. Keep one copy of core and import its shared scalar through the application's facade.

Generated MongoDB models get a plain `version: Number` path without an index. A supplied model must already declare a Number path with no `immutable`, `select: false`, getters, setters or default other than 1; an absent default and an alias are allowed. `schema.options.versionKey` must not equal `'version'`. Simfinity does not change compiled schemas. Supplied native pre/post save middleware must preserve initialized version 1 and the returned value: core checks the controller's `onSaving` result before native middleware and has no post-save guard. Query middleware must preserve the atomic predicate and increment of protected `findOneAndUpdate` calls. See [optimistic concurrency](./concurrency), including migrations and the limits of result diagnostics.
