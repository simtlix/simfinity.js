---
title: Core API
description: Public schema registration, model access, mutation, and configuration APIs.
---

# Core API

Import the MongoDB facade as an ES module:

```javascript
import * as simfinity from '@simtlix/simfinity-js';
```

For PostgreSQL, import `createPostgres` from `@simtlix/simfinity-postgres` and use the returned runtime instance. Both packages provide named exports and TypeScript declarations. Registrations and middleware belong to a runtime instance; register application types once during startup.

Shared examples can import the selected instance from [your application’s runtime module](/guide/databases#runtime-setup-for-shared-examples). Build the schema once after registrations; PostgreSQL must initialize its generated storage before serving operations.

## Find an operation

| Task | API | Result |
| --- | --- | --- |
| Register a domain type | [connect](#connect) | Type registration; no return value |
| Describe a schema for clients | [buildClientDescriptor](/reference/client-descriptor) in the optional descriptor package | Immutable format-v1 document |
| Serve client metadata | [createClientDescriptorHandler](/reference/client-descriptor#mount-the-http-handler) in the descriptor package | Explicitly authorized HTTP handler |
| Disable legacy metadata before runtime import | [configureIntrospection](/reference/client-descriptor#disable-the-legacy-extension-explicitly) in core `/introspection` | Early opt-out |
| Build the executable API | [createSchema](#createschema) | `GraphQLSchema` |
| Register a read whose result is not a stored record | [registerCustomQuery](#registercustomquery) | Custom query registration |
| Name a list read with params and a fixed predicate | [registerView](#registerview) | Named view registration |
| Register an application operation | [registerMutation](#registermutation) | Custom mutation registration |
| Retrieve a registered type | [getType](#gettype) | Type, `undefined`, or `null` as described below |
| Work with its model | [getModel](#getmodel) | Registered backend-native Model |
| Inspect a create input | [getInputType](#getinputtype) | Generated `GraphQLInputObjectType` |
| Create in an owned or existing transaction | [saveObject](#saveobject) | Saved object |
| Update, delete or run a state action through the lifecycle | [updateObject, deleteObject and transitionObject](#updateobject-deleteobject-and-transitionobject) | Updated or deleted record |
| Build an original with published output fields | [Original schema families](../guide/schema#original-schema-families) | An issued member with its schema and revision |
| Run several generated mutations in one transaction | [the `transaction` option of createSchema](#the-transaction-option) | A `transaction` mutation field |
| Set the maximum query page size and reference frames | [configureQueryLimits](#configurequerylimits) | Process-wide configuration |
| Cap nested collection operations and transaction operations | [configureMutationLimits](#configuremutationlimits) | Process-wide configuration |
| Notify connected clients after a commit | [configureEntityChanges](#configureentitychanges) | Per-runtime publisher and optional GraphQL subscription |
| Report failures of committed controller callbacks | [configureAfterCommit](#configureaftercommit) | Per-runtime configuration |
| Write a custom database adapter | [Custom database adapters](#custom-database-adapters) | Adapter contract for `createRuntime()` |
| Index a PostgreSQL column for case-insensitive filters | [caseFoldExpression](#casefoldexpression) | SQL expression text |

## createMongoAdapter

```javascript
const adapter = simfinity.createMongoAdapter({ referentialIntegrity: 'transactional' });
const runtime = simfinity.createRuntime(adapter);
// Connect MongoDB, register all types and call runtime.createSchema().
await adapter.initialize();
```

`createMongoAdapter(options?: MongoAdapterOptions): MongoAdapter` accepts `referentialIntegrity: 'off' | 'transactional'`, defaulting to `'off'`. The mode is immutable and exposed as readonly `adapter.referentialIntegrity`. Transactional mode checks references and restricts target deletion using coordinated MongoDB transactions. `initialize(): Promise<void>` validates startup and existing data; await it before serving protected operations. It is a no-op in off mode. See [the complete contract](../guide/mongodb-integrity).

`batchedCollections: boolean` (default `false`) and `collectionBatchSize: number` (an integer from 1 to 100, default 5) turn on [batched collection reads](/guide/relationships#batched-collection-reads): aggregate commands of up to `collectionBatchSize` parents each, sent concurrently. Both are fixed at creation. Invalid values throw `INVALID_MONGO_ADAPTER_OPTIONS` (400); unknown option names still throw `INVALID_MONGO_INTEGRITY_CONFIGURATION` (400). The package-root runtime keeps one read per parent.

`selectiveCollectionFrames: boolean` (default `true`; `false` keeps the 3.19.4 correlated frames) and `selectiveFrameLimit: number` (an integer from 1 to 100,000, default 1000) turn on [selective `ANY` reads](/guide/queries#selective-any-on-mongodb): a list or count whose filter requires `ANY` child of one collection of the queried record first reads at most `selectiveFrameLimit` + 1 matching admitted children, and when they fit, filters the parents by the `_id` values they reference instead of probing every parent. Both are fixed at creation; invalid values throw `INVALID_MONGO_ADAPTER_OPTIONS` (400).

## configureQueryLimits

```javascript
simfinity.configureQueryLimits({ maxPageSize: 500, maxReferenceFrames: 10, maxFrameNesting: 3 });
```

Sets the process-wide query limits. Configure them once at startup; every runtime and facade shares them. `configureQueryLimits(options?: QueryLimitsOptions): void` takes three options, each a positive safe integer:

- `maxPageSize`, default 1000, the maximum for explicit list and aggregate page sizes. Unpaged lists use `Math.min(100, maxPageSize)` and unpaged aggregate queries remain unbounded. See [pagination](/guide/queries#pagination-and-total-count) for request validation and compatibility details.
- `maxReferenceFrames`, default 10, the compiled client frames and scoped joins per resolver call. Shorthand frames count per group and absolute prefix, explicit frames separately, scoped joins per containing frame/path/scope chain, and emptiness frames per path and shape, independent of markers. More fail with `FILTER_DEPTH_EXCEEDED` before middleware, after all client 400 checks. Trusted constructs do not count toward this total. A named view checks its `where` groups against a separate budget of the same size after middleware, using the same compiled units.
- `maxFrameNesting`, default 3, the collection and reference frames nested along any one chain, including shorthand and trusted constructs. More fail with `FILTER_DEPTH_EXCEEDED`; explicit quantified groups also count toward the existing five-level Boolean-group depth, while implicit shorthand groups add no Boolean level.

The call checks every option before it sets any: an invalid one throws `INVALID_QUERY_LIMITS` (400) and keeps all limits. An option that a call omits takes its default again, so `configureQueryLimits({ maxPageSize: 500 })` also restores the default `maxReferenceFrames` and `maxFrameNesting`, and calling without arguments restores all defaults. The TypeScript type of the options is `QueryLimitsOptions`.

`valuePath` comparisons count scoped reads from both operands in the frame that owns each read. A generated outer binding adds no frame by itself. Core's `createQueryPlan(models, entityName, args, { valuePath, referenceEmptiness, quantifiers, elementFrames, operators, mode })` enables omitted feature flags when `operators` is omitted, and disables them when `operators` is supplied. Declare supported features explicitly for a custom compiler. It preserves literal predicate shapes and adds `operand?: QueryOperand` only for comparisons; see [query features](/guide/sql-plugins#query-features).

## configureMutationLimits

```javascript
simfinity.configureMutationLimits({ maxNestedOperations: 100 });
```

Caps the nested collection operations of one generated mutation and the operations of one generated transaction. Configure it once at startup. Like `configureQueryLimits`, the setting is process-wide: every runtime and facade shares it.

`maxNestedOperations` is a non-negative safe integer, or `null` for no limit, which is the default. `0` forbids nested operations while plain creates and updates still work. Calling the function without arguments, with `{}` or with `{ maxNestedOperations: null }` restores the default. Options that are not a plain object, any option other than `maxNestedOperations` or `maxTransactionOperations` (such as the misspelled `maxNestedOperation`), or an invalid value throw `INVALID_MUTATION_LIMITS` (400) and keep both current limits. The message for an unknown option reads ``Unknown mutation limit option maxNestedOperation; use maxNestedOperations or maxTransactionOperations``.

The limit applies to generated add, update and state-action mutations. Simfinity counts the `added`, `updated` and `deleted` entries of non-embedded collection fields at every nesting level, including `null` entries. It counts after root middleware and before the transaction starts, and a mutation over the limit fails with `NESTED_OPERATIONS_EXCEEDED` (400) without writing anything. Root deletes, custom mutations and embedded lists are not counted, and neither is `saveObject()`, except inside a transaction mutation. See [limit nested collection operations](/guide/mutations#limit-nested-collection-operations).

Since 3.16.0, the limit also applies to `updateObject()` and `transitionObject()`, which check their `input` as the update and action mutations do, with the limit configured when they are called. `maxTransactionOperations` is a positive safe integer and defaults to 100: the most operations one list of the `transaction` field may carry, checked before any adapter call, and a longer list fails with `TRANSACTION_OPERATIONS_EXCEEDED` (400). `null`, `0`, a negative number or a non-integer throw `INVALID_MUTATION_LIMITS` (400, `maxTransactionOperations must be a positive safe integer`). Each call replaces both values, so an omitted or `undefined` option takes its default again: `{ maxNestedOperations: 100 }` alone also restores `maxTransactionOperations` to 100. A transaction reads both limits once when it starts, counts the nested entries of the whole list against the nested limit, when it is not `null`, before it walks the inputs, and the nested limit is one joint budget for everything that runs on an attempt's session: the nested entries of its operations, of the middleware, state actions and hooks that add entries, and of the `saveObject()`, `updateObject()` and `transitionObject()` calls that hooks make with that session. Root records never count.

## configureEntityChanges

```javascript
runtime.configureEntityChanges({ namespace, revision, transport, onError });
const schema = runtime.createSchema(null, null, null, { entityChanges: true });
```

Available on the MongoDB and PostgreSQL facades and on `createRuntime()`, `createSQL()` and `createPostgres()` instances. Configure once to publish from confirmed lifecycle callbacks. Only `onError` is optional. Use `entityChanges: true` to expose `entityChanged(entityType: String!): EntityChangeKind!`. The `entityChanges: 'typed'` option requires [3.24.0 or later](../resources/compatibility). It adds a field per eligible singular endpoint, for example `serieChanged { event entity { id name } }`. The nullable `entity` comes from the authorized list read at delivery. A failing non-null entity field can leave `event` intact with `entity: null`. [Refresh the scoped view](/guide/entity-changes#keep-the-view-current) after a burst and independently of notifications. Grant access to the generated field and its result type as well as the selected entity fields. The root defaults to `Subscription`. When that name is taken, it uses `RootSubscriptionType` or the first free numbered alternative starting with `RootSubscriptionType2`. Configure its permissions under `schema.getSubscriptionType().name`. The enum name `EntityChangeKind` is reserved when enabled. The subscription uses its GraphQL context, generated list permissions and `scope.find`. The host closes affected streams on permission or schema changes. The only event kinds are `CREATED` and `UPDATED`, including state transitions as updates. [Deletes produce no event](/guide/entity-changes#why-deletes-have-no-event). See [entity change subscriptions](/guide/entity-changes) for the two transport methods, context lifetime, authorization, failure handling and capacity limits.

## configureAfterCommit

```javascript
simfinity.configureAfterCommit({ onError: async (error, details) => { /* report operational failure */ } });
simfinity.configureAfterCommit(); // Restore safe default logging on this runtime.
```

Available on `createRuntime()`/`createSQL()`/`createPostgres()` instances and the MongoDB/PostgreSQL facades. It accepts only the optional `onError` function. Invalid or unknown options throw `INVALID_AFTER_COMMIT_OPTIONS` (400) without changing the previous configuration. `AfterCommitOptions`, `AfterCommitErrorDetails` and `CommittedControllerCallbacks` are shared types exported by core and the database packages.

The reporter receives the original thrown value and `{ committed: true, typeName, operation, callbackName, context }`. Operations are `save`, `update`, `delete`, and `state_changed`. Callback/reporting failures do not fail the committed write or run transaction retries. Default/fallback logging includes static metadata only. See [after-commit callbacks](/guide/controllers#after-commit-callbacks) for the four controller signatures, ordering, snapshots, external-session limits and outbox requirements.

## connect

```javascript
simfinity.connect(
  model,
  gqltype,
  simpleEntityEndpointName,
  listEntitiesEndpointName,
  controller,
  onModelCreated,
  stateMachine,
);
```

Registers a `GraphQLObjectType` and its generated operations. Returns `undefined`. It throws `INVALID_SCOPE` (500) for an invalid [`extensions.scope`](/guide/query-scope#callback-contract) and `TYPE_BOUND_TO_OTHER_RUNTIME` (409) for a type that another runtime bound or reserved; a rejected type is not registered.

| Parameter | Type | Required | Behavior |
| --- | --- | --- | --- |
| `model` | Mongoose model or `null` | Yes | MongoDB accepts an existing model; pass `null` to generate storage. PostgreSQL requires `null`. |
| `gqltype` | `GraphQLObjectType` | Yes | The exact type instance to register. A type is bound to the first runtime whose schema generates its relation resolvers, or reserved by the first schema that reaches it with an unresolved relation field. |
| `simpleEntityEndpointName` | `string` | Yes | Single-record query name and CRUD suffix; no inferred default. |
| `listEntitiesEndpointName` | `string` | Yes | List query name and aggregation prefix; no inferred default. |
| `controller` | Controller object or `null` | No | [Lifecycle hooks](/guide/controllers); omitted hooks add no application behavior. |
| `onModelCreated` | `(model) => void` or `null` | No | Synchronous callback for a generated model, not a supplied model. |
| `stateMachine` | State machine object or `null` | No | [State transitions](/guide/state-machines); omitted means no configured machine. |

```javascript
simfinity.connect(null, SerieType, 'serie', 'series');
```

This creates `serie`, `series`, `series_aggregate`, `addserie`, `updateserie`, and `deleteserie`. Names are used as supplied; Simfinity does not pluralize them for you. Generated models/tables use the GraphQL type name, such as `Serie`.

## addNoEndpointType

```javascript
simfinity.addNoEndpointType(gqltype);
```

Registers an embedded value type, without root CRUD endpoints. It validates the type like `connect()`. An embedded value is stored inside the records of the types that embed it, including one whose own fields are embedded objects or lists, and gets no model, collection or table of its own: `getModel()` returns `null` for it, and on MongoDB nothing is compiled on the global `mongoose` instance for it. It can reference entities, and those references are stored inside it. It returns its declared `id` member.

No non-embedded relation may target it, and a type registered with `connect()` cannot be embedded: `createSchema()` rejects both with `INVALID_MODEL` (400). Register a referenced type, or the items of a referenced collection, with `connect()`, and leave it out of the `createSchema()` allowlists to give it no root fields. See [embedded values and entities](/guide/relationships#embedded-values-and-entities).

## createSchema

```javascript
const schema = simfinity.createSchema(
  includedQueryTypes,
  includedMutationTypes,
  includedCustomMutations,
  { includedCustomQueries, transaction, entityChanges, asyncMutations },
);
```

Builds models, generated resolvers, input types, and an executable `GraphQLSchema`. The query root is `RootQueryType`. When no mutation fields are included, the schema omits `Mutation` but still prepares generated inputs. Enabling [entity changes](#configureentitychanges) adds a subscription root named `Subscription` or the first free alternative (`RootSubscriptionType`, `RootSubscriptionType2` and so on).

Before it creates any model, `createSchema()` validates the scope of every registered type (`INVALID_SCOPE`) and rejects the schema with `TYPE_BOUND_TO_OTHER_RUNTIME` when it reaches, through fields, interfaces, union members or custom query and mutation results, a type that another runtime bound or reserved, or a field copied with `toConfig()` after another runtime generated its relation resolver. A list relation, embedded object or embedded list whose type is not registered throws `UNREGISTERED_RELATION_TARGET` (500). A writable non-embedded list relation whose child `connectionField` is missing or empty, and whose resolver Simfinity would generate, throws `INVALID_MODEL` (400, `Type.field requires a child connectionField`) before the adapter prepares storage. In default MongoDB mode and with custom adapters, such a collection with its own resolver, or marked `readOnly`, builds and logs a `Configuration issue` warning instead, except a `readOnly` one with its own resolver, which is silent; its nested writes fail with `INVALID_MODEL` (500). PostgreSQL and transactional MongoDB reject every collection without `connectionField`. Fields named like generated query arguments also log a warning; see [fields named like query arguments](/guide/queries#fields-named-like-query-arguments). Invalid [virtual field](/reference/extensions#virtual) declarations of any object type the schema reaches throw `INVALID_MODEL` (400) before the adapter prepares storage, and a `readOnly` field of a registered type with arguments and its own resolver that is not virtual, a reference or a collection logs a `Configuration issue` warning once. Interface and union fields build on default MongoDB and custom adapters as output-only fields, with a `Configuration issue` warning when they are not `readOnly`; PostgreSQL and transactional MongoDB reject them with `INVALID_MODEL`, unless they are virtual. See [what gets generated](/guide/schema#what-gets-generated). Generated inputs that would have no fields are left out with a warning, together with the `added` or `updated` collection operations, embedded fields and add, update or state-action mutations that would take them; a non-null embedded field whose embedded type has no writable fields throws `INVALID_MODEL` (400) instead when the generated mutations reach its owner. PostgreSQL and transactional MongoDB reject embedded types that contain each other with `INVALID_MODEL` (`Embedded cycle at …`); default MongoDB mode rejects them when Simfinity generates a model whose embedded fields reach them, and does not check a cycle that only supplied models reach. An application type named `FieldExtensionsType` or `RelationType` in the first Simfinity schema of a process renames Simfinity's introspection metadata types to `SimfinityFieldExtensionsType` and `SimfinityRelationType`. That first schema fixes the names: a later `createSchema()` with an application type that has one of the current names, `FieldExtensionsType` and `RelationType` or the fallback names after a rename, throws `RESERVED_TYPE_NAME` (500), before any model is created when the type is an included endpoint type, an included custom query's or a registered mutation's input or output type, an output type they reach or a field argument's type, and when the schema is constructed otherwise. The first schema binds the types whose relation resolvers it generates to this runtime. It also reserves reachable types that still have an unresolved relation field; see [types belong to one runtime](/guide/schema#types-belong-to-one-runtime).

| Argument | Matching behavior |
| --- | --- |
| `includedQueryTypes` | Array of the exact object-type instances passed to `connect()`. |
| `includedMutationTypes` | Array of the exact object-type instances passed to `connect()`. |
| `includedCustomMutations` | Array of registered custom mutation names. |
| `options` | Optional plain object. `includedCustomQueries` is an array of registered custom query names. Since 3.16.0, `transaction` adds the [transaction field](#the-transaction-option). Set `entityChanges` to `true` (3.23.0 or later) or `'typed'` (requires 3.24.0 or later) to enable [subscriptions](#configureentitychanges) on a configured runtime. It defaults to `false`. |

**Since 3.26.0.** `asyncMutations.bestEffort?: boolean` defaults to false. True requires `transaction` and exposes [independent commits](../guide/server-side-operations#commit-independent-operations) on its asynchronous sibling. Callers still choose the mode per submission.

For [distributed execution](../guide/server-side-operations#run-independent-operations-across-servers), add `distributed: { revision: string, key: Uint8Array }` to the enabled best-effort options. Supply a dedicated 32-byte secret. The revision follows the same string limits as the namespace. After initialization and native authorization, `api.startMutationWorker(schema, { pollMs: 500, leaseMs: 60000 })` starts one competing worker on this runtime's schema and returns an asynchronous stop function. Both timing options are optional integer milliseconds through 2147483647. Polling requires at least 10 and the lease must be positive. Use a worker per participating schema variant. Give variants with different policies distinct manifest revisions. Await the stop function before disconnecting. This host option changes only the execution of explicit best-effort submissions. It adds no GraphQL field or MCP tool.

**In source after 3.27.0.** [Renewal](../guide/server-side-operations#renew-an-independent-batch-schema) adds optional `distributed.renewal` with a stable `family`, positive integer `generation` and synchronous `contract({ operation, typeName, input }): string`. After storage initialization and authorization call `await api.activateMutationSchema(schema)` on the original. On that schema `mutationJob(jobId: ID, idempotencyKey: ID)` requires exactly one non-null argument. Ordinary schemas keep `mutationJob(jobId: ID!)`.

Since 3.25.0, [`asyncMutations`](../guide/server-side-operations#asynchronous-native-mutations) adds typed job handles, optional UUIDv4 submission keys and an owner-scoped `mutationJob` query with permission-checked result IDs. Supply `namespace`, `ownerKey(context): string | Promise<string>` and `context(ownerKey: string)`. The host derives the opaque key from authenticated state and returns a fresh execution context for that key, directly or through a promise. The store persists the key verbatim. The host can also provide `dispose`, `maxActive`, `onActiveChange` and `onError`. Async mutations require the native auth plugin.

**Breaking change in 3.25.1.** [Migrate the write restrictions](../resources/compatibility#upgrade-to-3-25-1) before removing the `updateMany` map from the fourth argument. Simfinity generates [set updates](../guide/server-side-operations#update-a-matching-set) for eligible entities with both list and update roots. Set `extensions.updateMany: false` on a type to omit its set mutation or on a field to exclude it from the patch. A type can instead declare `extensions.updateMany: { updatedAt: 'stamp' }` for a read-only `DateTime` field.

Set updates apply `extensions.scope.find` and any additional restrictions in `extensions.scope.update_many`. Grant the exact mutation name in the native auth plugin. With `asyncMutations`, grant the `Async` sibling separately. The 3.25.0 `asyncMutations` option is unchanged.

Omitting an allowlist or passing `null` includes all registered entries in that category, and so does omitting `includedCustomQueries` or setting it to `null`. An empty array excludes that category's fields. Names that are not registered are ignored. String type names do not work in the first two arrays.

A fourth argument that is not a plain object, such as an array or `null`, an unknown key, an invalid `entityChanges` option, duplicate singular endpoint names in typed mode or enabling subscriptions without configuration, and an `includedCustomQueries` that is not an array of strings, `null` or `undefined` throw `INVALID_SCHEMA_OPTIONS` (500) before any other check, so no model is prepared. Since 3.16.0, an invalid `transaction` option raises the same code, in two stages described [below](#the-transaction-option).

The allowlists select root fields only. Every type registered with `connect()`, and every type that a non-embedded relation of a registered type targets, resolves `id` to its stored identity wherever the schema reaches it, unless `id` has your own resolver: `_id`, falling back to `id`, which is `_id` on MongoDB. Types used only as embedded values return their declared `id` member. Embedded copies of an entity type return their declared `id` too, which is `null` for copies created through add inputs, except that on MongoDB copies in an embedded list report the automatic subdocument `_id`; see [supporting types without endpoints](/guide/schema#supporting-types-without-endpoints).

```javascript
const schema = simfinity.createSchema(
  [SerieType, SeasonType],
  [SerieType],
  ['importSeries'],
);
```

An executable schema needs at least one query field. Allowlists control exposed fields, not whether registered models are initialized; excluding every query still prepares storage, but leaves a query root that GraphQL rejects for execution.

An included custom query cannot take the name of an included generated single-record, list or aggregate query or an included view: `createSchema()` throws `QUERY_NAME_CONFLICT` (500) before model preparation. An included view cannot take an included generated query's name either. Exclude one of the conflicting fields with the allowlists, or choose another name.

```javascript
// Generated queries of SerieType only, no mutations, and one custom query.
const schema = simfinity.createSchema([SerieType], [], [], {
  includedCustomQueries: ['estimateServiceDuration'],
});
```

`createSchema()` validates [optimistic-concurrency declarations](/guide/concurrency#declare-a-protected-entity) before adapter preparation, then injects managed version fields before model/input generation. It rejects invalid extension shape, changed protection, protected types not registered here or not entities, embedded protection, field/storage collisions, other stored `RecordVersion` fields, missing adapter support and incompatible supplied models (`INVALID_MODEL`). Protected schemas reserve `RecordVersion` and `RecordVersionRef` (`RESERVED_TYPE_NAME`), checked before preparation and again during final schema construction. A failed build after injection leaves the field on the type object. Keep one copy of core and declare protection before the first `createSchema()`; a failed call that already built inputs or a generated model without the managed field also prevents enabling it later.

### The `transaction` option

```javascript
const schema = simfinity.createSchema(null, null, null, {
  transaction: { name: 'transaction', types: [SerieType, SeasonType] },
});
```

`transaction` adds one mutation field that runs a list of generated mutations in one database transaction; the [mutations guide](/guide/mutations#run-several-mutations-in-one-transaction) shows its use. `null` or omission adds none, and a schema without it is unchanged. The value is a plain object with these keys, and any other key is an error:

| Key | Contract |
| --- | --- |
| `types` | Required non-empty array of distinct `GraphQLObjectType`s registered in this runtime. A type that another runtime bound throws `TYPE_BOUND_TO_OTHER_RUNTIME` (409); one that is not registered here throws `INVALID_SCHEMA_OPTIONS`. |
| `name` | Optional GraphQL name that does not start with `__`; defaults to `transaction`. It names the field, and with its first letter in upper case the types `<Name>Operation`, a `@oneOf` input with one field per operation, `<Name>Result`, and `<Name>DeleteInput` (`{ id: ID! }`), which exists only when an included operation deletes a type without optimistic concurrency. A protected delete uses `RecordVersionRef`. |

The operations are the generated add, update, delete and state action mutations of `types` that the schema includes, named like their roots: `add<endpoint>`, `update<endpoint>`, `delete<endpoint>` and `<action>_<endpoint>`. The mutation allowlist still applies. A type without an endpoint, or a root that was not generated, is not an operation, and a registered mutation never is: one that replaces a generated root of the same name removes that key from the field, with a one-time `Configuration issue` warning. The field returns `[TransactionResult!]`, nullable, and an empty list returns `[]` without opening a transaction.

Every check raises `INVALID_SCHEMA_OPTIONS` (500, `Invalid transaction option: <reason>`), unless noted, in two stages:

1. Before any model is prepared: the shape, the key names, the `name`, `types`, registration and duplicate checks, the adapter's support (an adapter without `assertTransactionModels` throws `TRANSACTION_UNSUPPORTED`, 500), the name against the registered mutations and every root the included endpoint types can generate, and that at least one configured type is an included endpoint type.
2. After the generated mutations are built and before the schema is constructed: the name against the roots actually built, that at least one operation remains, and that the derived type names are free in every type reachable from the query and mutation roots, input fields included. An application type named `TransactionResult` fails here.

A failed call keeps no transaction configuration, type, field or authorization entry. A stage 2 failure leaves the prepared models, the injected versions and the generated inputs in place, as any failure of `createSchema()` after preparation does. A schema has at most one such field.

The field needs the adapter to implement [`assertTransactionModels`](#asserttransactionmodels); the bundled MongoDB, SQL and PostgreSQL adapters do. Each operation gets the checks of its root from the [authorization plugin](/guide/authorization#authorize-the-transaction-mutation), and the errors of an operation carry its position; see [errors of the transaction mutation](/reference/errors#errors-of-the-transaction-mutation).

## registerCustomQuery

```javascript
simfinity.registerCustomQuery(name, description, inputModel, outputModel, callback);
```

Registers a custom query, a field of `RootQueryType` whose result is not a stored record, such as a computation without storage, data from another source, a permission evaluation or a result assembled from several sources, and returns `undefined`. Register it before building the schema that should expose it. Reads of stored records belong to generated queries, query scopes, aggregates and [virtual fields](/guide/queries#virtual-fields). It takes the same arguments as [registerMutation](#registermutation); its result type needs no registration or storage model. See [custom queries](/guide/queries#custom-queries) for an example. It is available on core runtimes, SQL instances (`createSQL()`, `createPostgres()`), the MongoDB package and the PostgreSQL default instance.

| Parameter | Contract |
| --- | --- |
| `name` | A valid GraphQL field name without the `__` prefix, unique among this runtime's custom queries. |
| `description` | A string describing the query, or `null`/`undefined`. MCP uses it as the tool description. |
| `inputModel` | A `GraphQLInputObjectType`, or `null`/`undefined`. With a type, the root field has one required `input` argument. Without one, it has no arguments and the callback receives `undefined` as input. |
| `outputModel` | A GraphQL output type, including scalars, enums, objects, interfaces, unions, lists and nullability wrappers. |
| `callback` | `(input, context) => valueOrPromise`. Receives a copy of the input and the request context. |

Simfinity opens no transaction around the callback and passes it no session; unlike a custom mutation's `(input, session, context)`, a callback ported from `registerMutation()` drops its session parameter. A callback that needs a transaction opens it with the engine's API: `simfinity.withTransaction(null, callback)` on PostgreSQL, or the Mongoose connection's `transaction()` on MongoDB. Errors the callback throws reach the client with their code and status. The callback is engine-specific application code, like a custom mutation's.

The callback receives a typed copy of the input after middleware. GraphQL input objects, lists and scalar `Date` values are copied; enum values, other custom scalar values and request context keep their identity.

Middleware runs before the callback with `operation: 'custom_query'`, `entry: name`, `args` and `context`, without an entity `type`. Modify `args.input` on the existing arguments object; replacing `params.args` does not replace the callback's input. With the authorization plugin, the rule for `RootQueryType.<name>` authorizes the field before middleware runs, and the default policy applies without one; its output type's fields are authorized by their own rules. The callback authorizes its own reads: registration applies no query scopes, controllers, filters or pagination to them.

Custom query input and output types follow the [runtime ownership rules](/guide/schema#types-belong-to-one-runtime) and participate in schema name validation. Invalid registration arguments throw `INVALID_QUERY_REGISTRATION` (500), and a name already registered throws `QUERY_NAME_CONFLICT` (500); the entry is not registered or replaced. See [createSchema](#createschema) for `includedCustomQueries` and conflicts with generated queries.

## registerView

```javascript
simfinity.registerView(name, { type, description, params, where });
```

Registers a [named view](/guide/queries#named-views) over one connected type and returns `undefined`. Register it before `createSchema()`. It is available on core runtimes, SQL instances (`createSQL()`, `createPostgres()`), the MongoDB package and the PostgreSQL default instance.

`name` is a valid GraphQL field name without the `__` prefix or the reserved `_aggregate` suffix. It must be unique among the runtime's views and the other included root query fields.

| Option | Contract |
| --- | --- |
| `type` | Required `GraphQLObjectType`, registered with `connect()` in the same runtime. The view returns a list of this type with its generated list arguments. It is included exactly when this type is in `includedQueryTypes`. |
| `description` | Required non-empty string. Describes the root field. MCP appends its generated filter sentence to this description. |
| `params` | Optional object of `{ name: { type, description?, defaultValue? } }`. Each type is a GraphQL scalar, enum or list of those, with nullability wrappers allowed; input objects are rejected. A `NonNull` param without a default is required. Param names must be GraphQL names without the `__` prefix and cannot match any base-type field or `AND`, `OR`, `sort` or `pagination`. |
| `where` | Required function `({ params, context }) => groupsOrPromise`. Returns an array of `AND` groups in the generated filter language over stored fields. `[]` adds nothing. It receives no client list arguments. Keep it free of database reads and do not write to `context`. |

GraphQL coerces the params, then the resolver removes them from the list arguments. Middleware runs with `{ type, args, operation: 'find', entry: name, context }` before `where` runs. The returned groups are copied and appended after middleware, so replacing `params.args` cannot drop them. They are inspected as client paths and conditions: references receive joined scopes and hidden records read as missing. Their paths are the author's, so authorization field rules and `queryable` do not restrict them. Virtual fields still fail. The type's `find` scope runs with its usual payload. `pagination.count: true` uses the generated list's count sink.

There is no separate `includedViews` option. A view fixes no order or page size and creates no aggregate root. Clients can add generated filters, sorting and pagination to its predicate. The five-level group limit applies, and `maxReferenceFrames` holds the client's arguments and the `where` groups to the limit separately. The authorization plugin checks `RootQueryType.<name>` and the base type's returned fields as usual.

`INVALID_VIEW` (500) is raised synchronously at `registerView()` for an invalid declaration, including unknown options. At `createSchema()`, it rejects a type not registered with `connect()` in this runtime, an invalid param name or a param name collision. At request time, it rejects a `where` that does not return an array of groups, a group or condition that is not a plain object, an unknown structural key, a cyclic group, a condition without `field`, an unknown field, a path past a scalar, a virtual field or the reserved `__scope` key on conditions or quantified groups. Groups accept only `conditions`, `AND`, `OR`, `ANY`, `ALL` and `NONE`; quantified group members also require a non-empty `path` relative to their containing frame. Conditions accept only `field`, `operator`, `value` and `path`. Empty groups and shared acyclic groups are valid, and this structural check does not inspect the contents of `value`. Application errors thrown by `where` keep their code and status. Other condition and value errors follow the generated list.

`QUERY_NAME_CONFLICT` (500) rejects a duplicate view name at registration and keeps the first declaration. At `createSchema()`, it rejects a view named like an included generated root or custom query before any model is prepared.

## registerMutation

```javascript
simfinity.registerMutation(name, description, inputModel, outputModel, callback);
```

Registers a custom mutation before creating the schema. When `inputModel` is a `GraphQLInputObjectType`, the mutation receives a required `input` argument. Passing `null` or `undefined` omits that argument. `outputModel` is a GraphQL output type.

The callback runs as `callback(input, session, context)` inside the mutation transaction. Use the supplied session for related writes. On MongoDB, in the default `referentialIntegrity: 'off'` mode, a custom mutation's session uses the default Mongoose connection, or the one MongoDB client of the registered models while the default connection is unused; with transactional reference integrity it uses the first protected model's connection. See [which connection the session uses](/guide/mutations#which-connection-the-session-uses-on-mongodb).

```javascript
import { GraphQLInputObjectType, GraphQLNonNull, GraphQLString } from 'graphql';
import { simfinity } from './runtime.js';

const ImportSerieInput = new GraphQLInputObjectType({
  name: 'ImportSerieInput',
  fields: { name: { type: new GraphQLNonNull(GraphQLString) } },
});

simfinity.registerMutation(
  'importSeries',
  'Create a series through the import workflow.',
  ImportSerieInput,
  SerieType,
  (input, session, context) => simfinity.saveObject('Serie', input, session, context),
);
```

## getType

```javascript
simfinity.getType('Serie');
simfinity.getType({ name: 'Serie' });
```

Returns the registered `GraphQLObjectType`. A missing registered name returns `undefined`; an unsupported argument returns `null`. For circular imports, perform lookups inside GraphQL's lazy `fields: () => ({ ... })` function after the referenced types have been registered.

## getModel

```javascript
const SerieModel = simfinity.getModel(SerieType);
```

Returns the model associated with a registered type. Retrieve generated models after `createSchema()`. The argument must have a `name` property; this function does not take a string name.

The MongoDB facade returns a Mongoose model. PostgreSQL returns a `PostgresModel` with `findById`, `find`, `create`, `update`, and `delete`; records are plain objects with one UUID exposed as both `id` and `_id`. It has no Mongoose query chaining or `.lean()`. Direct native calls on either backend bypass generated GraphQL permissions, scopes, middleware, validators, and controller pipelines.

For a protected entity, the PostgreSQL handle creates at version 1 and requires `model.update(id, { ...changes, version: record.version }, { session })` or `model.delete(id, { session, version: record.version })`. An update advances even with no data fields; stale versions raise `VERSION_CONFLICT`, and an update at `MAX_RECORD_VERSION` raises `VERSION_EXHAUSTED`. The handle captures the version before retries without mutating `changes`. A missing version raises `REQUIRED_VALUE` with handle-specific guidance. For derived values maintained within the same revision, `model.update(id, changes, { session, version: false })` skips the check and increment and ignores `changes.version`; deletion also accepts `version: false`. These calls still bypass lifecycle and permissions. Unprotected handles retain their behavior and ignore the option. See [writes made by hooks](/guide/concurrency#writes-made-by-hooks).

## getInputType

```javascript
const SerieInput = simfinity.getInputType(SerieType);
```

Returns the registered create input type after schema generation. For a type without writable fields it has no fields, and generated schemas do not use it; give a registered mutation that creates such records no input or one of its own. For the generated update input, inspect the schema's `updateserie` field instead of assuming that `getInputType()` returns the update variant.

## saveObject

```javascript
await simfinity.saveObject('Serie', input, session, context);
```

Runs create materialization, field/type validators, collection processing, state initialization, and create controller hooks for a registered type. The type name is a string. Generated models must already exist.

Without `session`, `saveObject()` owns the backend transaction, including bounded retries and cleanup. Parent and nested writes commit or roll back together. MongoDB requires a transaction-capable deployment; PostgreSQL uses repeatable-read isolation.

With `session`, the caller must already have an active session valid for the selected backend and owns commit, retry and cleanup. In default Mongo mode the caller also owns abort. With [transactional Mongo reference integrity](../guide/mongodb-integrity), a reference violation or guarded-write error aborts even the supplied transaction; the mode requires snapshot read concern and majority write concern. MongoDB throws `ACTIVE_TRANSACTION_REQUIRED` (400) for an inactive session. PostgreSQL requires an active Simfinity session from the same runtime and throws `INVALID_SESSION` for inactive sessions, arbitrary `pg.Client` objects, or sessions from another runtime. Pass the provided session inside a controller or custom mutation to share its transaction.

MongoDB-owned transactions retry transient failures up to five times after the first attempt, each after a random delay of less than 10, 20, 40, 80 and 160 ms; uncertain commit results retry only commit up to five times. PostgreSQL retries confirmed serialization failures and deadlocks up to five times, after the same random delays, but never retries an unknown commit outcome. In either case an uncertain commit may already have succeeded. An owned transaction whose concurrent-write conflict outlasts the retries fails with `TRANSACTION_RETRY_EXCEEDED` (409); on MongoDB the driver error is `error.cause`. With a supplied session, these errors reach the caller unchanged, with MongoDB's `errorLabels`, because the caller owns retries. See [transaction boundaries](../guide/mutations#transaction-boundaries). Hooks run before commit and may repeat on a transient transaction retry. Calling `saveObject()` directly skips GraphQL input coercion, field authorization and the global middleware of the root record. Since 3.16.0, [`updateObject()`, `deleteObject()` and `transitionObject()`](#updateobject-deleteobject-and-transitionobject) skip the same steps for updates, deletes and state actions. Nested non-embedded collection children (`added`, `updated`, `deleted`) still run their target type's global middleware, controllers and ownership checks, with the `context` you pass, which is `undefined` when omitted. Without a session, a rejection rolls back the whole workflow; with a supplied session the error reaches the caller, who owns the abort in default MongoDB mode. The writes made before the failure, such as the root record and earlier nested entries, may stay in the supplied transaction because there are no savepoints (a MongoDB transactional abort or a failed PostgreSQL statement discards them), so rethrow the error or abort instead of catching it and committing a partial change; see [sessions, errors and limits](/guide/server-side-operations#sessions-errors-and-limits). Validate and authorize programmatic callers accordingly. Relation inputs need `{ id }`: on MongoDB a missing or malformed `id`, including a lean `{ _id }` document, fails with `NOT_VALID_ID` (400). Nested items through a collection without `connectionField` fail with `INVALID_MODEL` (500) before anything is written.

A protected `saveObject()` create initializes version 1 regardless of a version supplied by server code or middleware, including nested `added` items; `onSaving` cannot replace it. Nested protected `updated` items require their version and protected `deleted` items take `{ id, version }`. Because `saveObject()` bypasses GraphQL coercion, missing/null versions raise `REQUIRED_VALUE` and invalid versions raise `INVALID_VERSION` before the protected read. The existing supplied-session ownership rules still apply.

## updateObject, deleteObject and transitionObject

```javascript
await simfinity.updateObject('Serie', input, session, context);
await simfinity.deleteObject('Serie', { id, version }, session, context);
await simfinity.transitionObject('Season', 'activate', input, session, context);
```

Available since 3.16.0. They run the lifecycle of the generated update, delete and state action mutations from code, in one transaction, for a registered type. `session` and `context` are optional. They are methods of every runtime, and the MongoDB and PostgreSQL facades export them next to `saveObject()`. The [server-side operations guide](/guide/server-side-operations#update-delete-and-transition-from-code) explains when to use them.

| Call | Resolves to |
| --- | --- |
| `updateObject(typeName, input, session?, context?)` | The updated record, as the update mutation returns it. |
| `deleteObject(typeName, { id, version? }, session?, context?)` | The deleted record, or `null` when no record has that ID. `version` is required on a protected type and an unknown field on any other. |
| `transitionObject(typeName, actionName, input, session?, context?)` | The updated record, with `state` set to the action's target state. `actionName` is an own key of the type's `stateMachine.actions`. |

- **Target.** `typeName` must be a string naming a type registered in this runtime that stores records and has its model. `updateObject()` and `transitionObject()` also need the type's generated update input, which `createSchema()` prepares, with an `id` field: a `readOnly` id, or an update input without fields, has none. Anything else throws `INVALID_OPERATION_TARGET` (500), ``Type X is not a stored record type registered in this runtime`` or ``Type X has no prepared update input with an id field``, and an `actionName` the type's state machine does not declare, or a type without one, throws `UNKNOWN_ACTION` (500). These checks run before the input is read, and their messages never show input values. They do not depend on whether the schema exposes the matching root.
- **Input.** One walk validates `input` against the type's update input (`...InputForUpdate`, with `version: RecordVersion!` on a protected type) and copies it before any hook, middleware, read or write. Only plain objects, or objects with a null prototype, with own enumerable data properties are accepted; an unknown field, a `readOnly` field and `state` on a type with a state machine are errors, as are accessors, symbol or non-enumerable keys, cycles, objects and lists nested more than 256 levels deep, a list that is not a dense array and a bare value where a list is declared. An own `undefined` is omitted, and an omitted field stays absent. A missing or `null` `input`, top-level `id` or value for a non-null position throws `REQUIRED_VALUE` (400); everything else throws `INVALID_INPUT` (400) with a message such as ``Invalid input at input.lines.added[1].price: unsupported scalar value``, which names the path and never the value. The reasons are `unknown field`, `expected a plain object`, `expected a list`, `expected a dense list`, `accessor property`, `non-enumerable or symbol-keyed property`, `cycle`, `unsupported scalar value`, ``not a value of enum <Enum>``, `state changes only through transitionObject` and `input is nested too deeply`, plus the two record key hints below.
- **Values.** Nothing is coerced: enum positions take one of the enum's internal values, matched by identity; scalars take a primitive, a `Date` or plain data (objects with the `Object` or a null prototype and dense arrays, to 256 levels), and other objects, functions and symbols are rejected, including `ObjectId`, `Buffer`, `Map` and `Set`. Record keys are the `id` of the update and of nested `updated` entries, each nested `deleted` item, `RecordVersionRef.id`, the `id` of a single reference (`{ id }`) and `deleteObject()`'s `id`: where the declared type is `ID`, and always for a reference and `deleteObject()`, they must be strings (``pass the ID as a string, for example String(record._id)``), and for another declared scalar any primitive (``pass the ID as a primitive value``).
- **Copies.** The caller's input is never written to. Each attempt of a retried transaction works on its own copy of the validated snapshot, no two positions share an object, and a hook that rewrites its input cannot change another copy. The isolation covers input data only, not `context`, global constants or enum values.
- **Sessions.** Without `session`, the adapter owns the transaction, retries included. A supplied `session` must be active; MongoDB rejects an inactive one with `ACTIVE_TRANSACTION_REQUIRED` (400) and PostgreSQL an inactive or foreign one with `INVALID_SESSION`. The helper never commits, retries, aborts or cleans up a supplied session, although an adapter may abort it when a write fails, as MongoDB does with transactional reference integrity. Core errors from the target, input and limit checks introduce no new abort. A helper that fails during its run may already have written its root record and earlier nested entries in the supplied session, because helpers use no savepoints: the caller must end the transaction with the error, by rethrowing it or aborting, since catching it and committing stores a partial change. Even MongoDB with transactional reference integrity does not abort when the pre-read finds a `VERSION_CONFLICT` on a nested child. Native savepoints do not track the after-commit queue: rolling back lifecycle writes to a savepoint can leave their notifications queued. Let lifecycle failures propagate to the transaction owner. Statement-only savepoints remain usable when they do not undo queued lifecycle writes.
- **Middleware and hooks.** Like `saveObject()`, they skip GraphQL coercion, field authorization and the global middleware of the root record. Validators, controller hooks, nested collection entries with the child type's middleware, controllers and ownership checks, and the version precondition run, and `context` reaches nested middleware and controllers.
- **Committed callbacks.** Each helper queues its matching controller callback after its lifecycle succeeds. An owned helper call awaits callbacks after confirmed commit and cleanup; a supplied Simfinity-owned session defers them to the owner. An external native MongoDB session has no observed owner, so callbacks are skipped with a warning. Rollbacks and retries discard the attempt's queue. Callback failures go to `configureAfterCommit`, without rejecting or retrying committed writes. See [after-commit callbacks](/guide/controllers#after-commit-callbacks).
- **Versions.** The expected version is read from the snapshot before any hook and is kept across retries; see [optimistic concurrency](/guide/concurrency#versions-in-helpers-and-transactions).
- **Limits.** `updateObject()` and `transitionObject()` check their nested entries against `maxNestedOperations` before the transaction starts, with the live limit (`null` is no limit), and items for a collection without a `connectionField` fail with `INVALID_MODEL` (500) before anything is written. Inside a transaction mutation they use the attempt's remaining joint budget. `saveObject()` keeps no limit outside a transaction mutation.
- **Failures.** An update or transition of a missing ID throws `NOT_VALID_ID` (404), a stale version `VERSION_CONFLICT` (409), a transition from another state `BAD_REQUEST` (400), too many nested entries `NESTED_OPERATIONS_EXCEEDED` (400), and a present but invalid version `INVALID_VERSION` (400).

## Custom database adapters

For adapter authors. `createRuntime(adapter)` binds one adapter, which supplies model creation, identifiers, transactions, record reads and writes, queries, counts, aggregations, and inverse collection reads. The `DatabaseAdapter`, `Runtime`, controller, middleware, registration, and state-machine interfaces are exported in the TypeScript declarations of `@simtlix/simfinity-core`.

An adapter can also define these optional members:

| Member | Contract |
| --- | --- |
| `getByIds(model, ids, { context })` | Returns the records it finds in `getById` shape and any order. The runtime then batches generated single-reference reads per request and type, matching records by `castId`, splitting batches at `maxPageSize`, and reading an ID with `getById` when a batch read fails or when `castId` would normalize or reject it. A copy that overrides `getById` still inherits the base `getByIds` |
| `findChildrenBatch(model, type, connectionField, parentIds, args, { context })`, `batchesChildren(model, type, connectionField)` | The batch form of `findChildren`, described under [batched collection reads](../guide/relationships#batched-collection-reads). Records should show their parent under the connection field, or not show one. Assign `undefined` to opt out: deleting the member does nothing for a class whose method is on the prototype |
| `stateValue` | Define it when the persisted enum representation differs from GraphQL enum names |
| `queryFeatures` | The filter operators and query capabilities the adapter compiles. `createRuntime()` reads it once. Unknown operators on actual filter predicates fail with `INVALID_FILTER_OPERATOR` (400) before the adapter is called. An adapter that receives the text operators must apply their rules: literal values, a `String` field or list, and `INVALID_FILTER_VALUE` (400) for a value that is not a string or contains U+0000 |
| `writeFeatures` | Write capabilities such as `optimisticConcurrency`, with the contract in the [concurrency guide](../guide/concurrency#custom-operations-adapters-and-native-writers). `createRuntime()` snapshots and freezes the declaration |

`describeModels([{ gqltype, endpoint }])` discovers the persistent entity graph from `GraphQLObjectType` definitions and `extensions.relation`. A registration without a boolean `endpoint` is an entity, and so is every type that a non-embedded relation targets. As in `createSchema()`, it throws `INVALID_MODEL` (400) for a non-embedded relation whose target is registered with `endpoint: false`, and for an embedded field whose type is registered with `endpoint: true` ([#207](https://github.com/simtlix/simfinity.js/issues/207)). `createQueryPlan` and `resolveModelPath` turn Simfinity filter, sort, pagination, and aggregation inputs into a driver-neutral plan resolved against that metadata. See [SQL core and plugins](../guide/sql-plugins) for the relational runtime built on them.

## assertTransactionModels

For adapter authors. `DatabaseAdapter.assertTransactionModels?(models)` is optional and required only to enable the `transaction` option of `createSchema()`: without it, `createSchema()` throws `TRANSACTION_UNSUPPORTED` (500, ``The database adapter does not support generated transactions``) when the option is set. Existing adapters keep working for every other API.

Core calls it on each invocation of the `transaction` field with a non-empty list, after the operation count check and before the session opens, never at `createSchema()`, so a schema can be built before the connection opens. `models` is a frozen array of the models of the types that own an operation of the field in that schema, followed by the non-null models of the nested collection targets their inputs declare, at any depth, without duplicates. The method is synchronous, writes nothing and opens no session. It throws when the models cannot share one transaction, which core reports as it is; the bundled adapters throw `TRANSACTION_UNSUPPORTED` (500), ``Types A, B cannot share one database transaction``, naming two of the types involved, sorted, and never a connection string. Returning a promise throws `TRANSACTION_UNSUPPORTED` (``assertTransactionModels must be synchronous``).

- **MongoDB.** Models that all have a connection client must share one `MongoClient`; while a connection has none yet (before `connect()`, or a `useDb()` child created earlier), connections of the same `useDb()` family count as one client. A connection that is still connecting is not an error. It behaves the same in both `referentialIntegrity` modes, and `MongoAdapter` declares the method as required.
- **SQL and PostgreSQL.** Every model must be a handle of the instance that runs the transaction.
- **Sessions.** The adapter's `withTransaction` must hand its body an object, such as the session itself, because the joint nested budget follows it. An adapter that hands a `null` or primitive session to an attempt makes the transaction fail with `TRANSACTION_UNSUPPORTED` before any operation runs.

## RecordVersion and MAX_RECORD_VERSION

Core and the MongoDB, SQL and PostgreSQL facades export the shared `RecordVersion` scalar and `MAX_RECORD_VERSION` (`9007199254740991`). Import from the facade the application uses. `parseValue` accepts only JSON numbers that are safe integers from 1 to the maximum; literals must be GraphQL integer literals. Serialization accepts safe numbers or bigints in range and returns a number. Invalid input normally becomes `BAD_REQUEST` through GraphQL coercion. The scalar is reserved for Simfinity's injected stored field, though custom operations can use it in their own inputs/results. `RecordVersionRef` is the generated `{ id: ID!, version: RecordVersion! }` nested-delete input; it is not an additional public export. See [optimistic concurrency](/guide/concurrency).

## Configuration and helpers

| Export | Purpose |
| --- | --- |
| `use(middleware)` | Register a global [pre-operation middleware](/guide/middleware). Throws `INVALID_MIDDLEWARE` (500) for a non-function. |
| `preventCreatingCollection(prevent)` | MongoDB toggles explicit collection creation. On PostgreSQL, call it before `createSchema()` to force read-only storage validation during initialization. |
| `createValidatedScalar(name, description, baseScalarType, validate)` | Create a [validated scalar](/reference/scalars#createvalidatedscalar). |
| `buildErrorFormatter(callback)` | Create an [error formatter](/reference/errors#builderrorformatter) for your GraphQL server. The formatter returns a `GraphQLError` whose `originalError` is the classified Simfinity error. Since 3.16.0, a callback that masks `InternalServerError`s with a new one drops the position of a [transaction mutation](/reference/errors#errors-of-the-transaction-mutation) error unless it copies `operationIndex` and `operation`. |
| `buildQuery(input, gqltype, isCount = false)` | Build a MongoDB aggregation pipeline without executing scopes or middleware. Collection filter paths emit `__sf_qN` frames; marked client constructs can emit `__sf_jN` scoped joins, beside legacy `__sf_lN` lookups. Its trailing `$unset` removes every key in its `included` accumulator. Sorts through collections are rejected, also in count mode. `input.aggregation` filters a field named `aggregation`; this helper never builds the aggregate stage. Embedded IDs follow the [embedded ID rule](/guide/queries#ids-in-paths). |
| `buildFilterGroupMatch(group, gqltype, clauses, included, depth = 0)` | Low-level filter compiler; mutates lookup accumulators. Use one `included` per `clauses` array and `$unset` every reserved alias it adds, using `Object.keys(included)`, as `buildQuery` does. `__scope`, `__implicit` and `__anchor` are reserved internal rewrite metadata, never application input; a hand-built `__implicit` group must still pass the implicit path and anchor rules of [`INVALID_FILTER_PATH`](/reference/errors#core-error-codes), and since this call validates as a list query, it rejects every `__anchor`. |

The `auth`, `validators`, `scalars`, and `plugins` helper objects are shared by both database facades. The MongoDB facade retains its `mcp` compatibility namespace. PostgreSQL applications import MCP factories from the opt-in `@simtlix/simfinity-mcp` package; see the [MCP API](/reference/mcp).

Client metadata exports live in a separate optional package:

| Import | Exports |
| --- | --- |
| `@simtlix/simfinity-descriptor` | `buildClientDescriptor`, `createClientDescriptorHandler` and their descriptor/HTTP types |
| `@simtlix/simfinity-core/introspection` | `configureIntrospection` and `IntrospectionOptions`; no runtime is loaded |

Neither core nor the database facades re-export the descriptor functions. Direct
core imports require an exact matching core dependency. See the [descriptor
reference](/reference/client-descriptor) for the 3.15.0 API and limits.

`getRegistrations()` joins `getModel`, `getType` and `getInputType` for runtime inspection. The package root of `@simtlix/simfinity-core` also exports the GraphQL types `QLOperator`, `QLQuantifier`, `QLSort` and `QLValue`.

## PostgreSQL initialization and transactions

```javascript
import pg from 'pg';
import { createPostgres } from '@simtlix/simfinity-postgres';

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const postgres = createPostgres({ pool, schema: 'series_api' });
postgres.connect(null, SerieType, 'serie', 'series');
const schema = postgres.createSchema();
await postgres.initializeDatabase({ mode: 'create' });
```

`initializeDatabase({ mode: 'create' | 'validate' })` must be awaited after `createSchema()` and before operations are served. Create mode adds missing generated objects without altering incompatible existing objects; it locks no table when nothing is missing. Otherwise it locks the tables of roots whose keys it rebuilds, and its DDL locks the tables it changes and the existing tables that a new foreign key references. Validate mode performs no DDL. Both detect catalog drift and leave schema migrations to the operator. Other modes fail with `INVALID_INITIALIZATION_MODE` (400). After `preventCreatingCollection(true)`, a missing or false mode validates and every other mode except `validate` fails with `DATABASE_CREATION_DISABLED` (409) instead. A rejected request leaves readiness as it was; a ready instance keeps serving while it is initialized again, and any failure of the initialization started last makes operations fail with `DATABASE_NOT_INITIALIZED` (503) until a later one succeeds. `postgres.compileDatabaseSchema()` returns the instance's DDL for review or export without touching storage, and `postgres.describeDatabase()` its physical description. The caller owns `pool` and closes it with `await pool.end()`.

`postgres.withTransaction(session, callback)` joins an active supplied PostgreSQL session or owns a new repeatable-read transaction when `session` is null. The callback receives a `PostgresSession` with `query()`, `inTransaction()`, and a native `client` valid for the callback lifetime. Confirmed serialization failures and deadlocks are retried up to five times for owned transactions, each retry after a random delay of less than 10, 20, 40, 80 and 160 ms. Errors the callback throws propagate unchanged, and PostgreSQL errors are mapped as described in [PostgreSQL database errors](/reference/errors#postgresql-database-errors). A statement that fails aborts an owned transaction, even when the callback catches its error, and the call then fails with `DATABASE_ERROR` (500); roll back to a savepoint to continue after an expected error. See the [PostgreSQL quick start](/guide/postgresql) for a complete server and native API example.

### Module-level PostgreSQL functions

A default module instance is available when a singleton facade is preferable. Configure it once, then use the named exports:

```javascript
import {
  configure,
  connect,
  createSchema,
  initializeDatabase,
} from '@simtlix/simfinity-postgres';

configure({ pool, schema: 'library' });
connect(null, BookType, 'book', 'books');
const schema = createSchema();
await initializeDatabase({ mode: 'validate' });
```

### Low-level schema API

The schema functions are also available independently of a runtime, to review or export the generated DDL:

```javascript
import {
  compileDatabaseSchema,
  describeDatabase,
  initializeDatabase,
} from '@simtlix/simfinity-postgres';

const description = describeDatabase([{ gqltype: BookType }], { schema: 'library' });
const statements = compileDatabaseSchema(description);
await initializeDatabase(pool, description, { mode: 'validate' });
```

`describeDatabase(registrations, options)` takes the registrations as `{ gqltype }` objects. The low-level `initializeDatabase(pool, description, { mode })` creates or validates storage transactionally and never closes the pool.

### PostgreSQL options

`createPostgres(options)`, `postgresPlugin(options)` and the module's `configure(options)` take `pool`, `schema` and these optional settings, bound once per runtime:

| Option | Default | Effect |
| --- | --- | --- |
| `multiRowInserts` | `true` | The owned rows of a write are inserted with multi-row `INSERT` statements of at most 32,767 values. `false` keeps one `INSERT` per row. |
| `explicitNullsOrder` | `false` | Sorts on `id` and required root fields omit the `NULLS` clause, so indexes can serve them. `true` keeps the clause on every sort term, as 3.5.9 did. |
| `batchedCollections` | `false` | Each generated collection field is read with its own statement, as 3.6.0 did. `true` reads the collection fields of many parents that share their arguments with one statement per 100 parents, in a repeatable-read transaction that first runs `SET LOCAL jit = off`, so a batch whose plan crosses `jit_above_cost` is not JIT-compiled; unsorted and tied rows can come in another order. Only `true` enables it. It saves statements and pool connections, but each batch takes 4 round trips one after another on one connection and runs the parents one after another, so it pays off when the pool is saturated or much smaller than the number of parents per level; measure before enabling it. See [batched collection reads](/guide/relationships#batched-collection-reads). |
| `refreshTriggers` | `'perRow'` | For roots created while it is set, `'perRoot'` refreshes the owned shape and unique keys of each changed root once per transaction instead of once per changed row, as long as the root's guard trigger stays deferred (the default). |
| `ownerIndexes` | `'all'` | `'minimal'` leaves out the `(__owner_id)` index of new owned and guard tables, which their primary key or a unique index covers. |

`refreshTriggers` and `ownerIndexes` change the generated description and DDL, also through the low-level `describeDatabase(registrations, { schema, refreshTriggers, ownerIndexes })`. An unknown value throws `INVALID_DATABASE_SCHEMA` (400) from `createSchema()` or `describeDatabase()`. Initialization keeps each existing root on the refresh-trigger layout its database holds and accepts both layouts. With `ownerIndexes: 'minimal'` it accepts existing owner indexes; a database created with `'minimal'` fails validation under the default `'all'` (`SCHEMA_MISMATCH`, `index is missing`), and create mode adds the indexes back. Versions up to 3.5.9 cannot validate databases created with the opt-in values; read the [upgrade notes](/resources/compatibility#upgrade-to-3-6-0) before enabling them.

### caseFoldExpression

`caseFoldExpression(sqlExpression)`, exported by `@simtlix/simfinity-postgres`, returns the SQL text with which `ILIKE`, `ISTARTS_WITH`, `IENDS_WITH`, `IEQ` and `IIN` fold both sides of their comparison: `translate(lower((<sqlExpression>) COLLATE "pg_catalog"."und-x-icu"), from, to)`, where `from` and `to` are the 22 lowercase variants that ICU `lower()` keeps and their Unicode simple case foldings; see [case folding](/guide/queries#case-folding). PostgreSQL uses an index for these operators only when it is on exactly this expression, so build it with the function, as in `CREATE INDEX series_name_ci ON "app"."Serie" (${caseFoldExpression('"name"')} text_pattern_ops)`; [indexes for text filters](/guide/queries#indexes-for-text-filters) gives the statements. The expression is inserted as given, in parentheses, so that `COLLATE`, which binds more tightly than `->>` and the other binary operators, applies to all of it: `caseFoldExpression('"details" ->> \'label\'')` folds the whole jsonb member, with or without parentheses of its own, and an index on it serves the compiled conditions on that member. Pass trusted SQL with quoted identifiers, never request input. Anything other than a non-empty string throws a `TypeError`.

The 3.18.0 `elementFrames` feature follows the same default rule in `createQueryPlan`. It adds structural `QueryOperand.container?: { up: number; path: string[] }` while preserving existing `up` operands. See [embedded lists and parent origins](/guide/queries#embedded-object-lists-and-parent).
