---
title: Server-side operations
description: Read and write data from jobs, workers, webhooks, internal commands and seed scripts through nested mutations, controllers, in-process GraphQL, custom mutations and native models.
---

# Server-side operations

The generated GraphQL schema is Simfinity's interface to your data. It is the same on MongoDB and PostgreSQL, and its operations run your middleware, query scopes, validators, controllers and transactions. Server code that does not answer a client request, such as a scheduled job, a queue worker, a webhook handler, an internal command or a seed script, should reach the data through the same paths. This guide shows which path fits which task and what each one runs. For approaches that look convenient and cause trouble later, see [usage anti-patterns](./anti-patterns).

Examples use the selected runtime from [database setup](./databases#runtime-setup-for-shared-examples). After `createSchema()`, PostgreSQL also requires awaited storage initialization before operations are served.

## Choose the path

- A record and the child records that change with it, such as an order and its lines: one [generated mutation with nested collection writes](#write-a-parent-and-its-children-together).
- Writes that must accompany an entity change, such as audit rows, outbox events, counters or derived totals: [controller hooks](#work-inside-the-transaction-with-controllers) that use the session they receive.
- Best-effort external notifications after an entity commits: [after-commit callbacks](./controllers#after-commit-callbacks). Keep a transactional outbox and worker when delivery must survive a process failure.
- A job, worker or webhook that reads data or runs an existing generated operation: [execute the generated schema in-process](#execute-the-generated-schema-in-process).
- A read that generated filters, scopes and aggregates cannot express, for clients and server code alike: a [virtual field](./queries#virtual-fields) on the type it belongs to, read through the generated queries.
- A frequent list read with a fixed predicate and typed params, shared by web, MCP and in-process callers: a [named view](./queries#named-views).
- A read whose result is not a stored record, such as a price preview, data from another service, a permission evaluation or an export: a [custom query](./queries#custom-queries), registered with `registerCustomQuery()`. Its callback opens its own transaction when it needs one.
- One command that creates several records, of one type or several, in a single transaction: a [custom mutation with `saveObject()`](#create-several-records-in-one-custom-mutation).
- Since 3.16.0, updating, deleting or running a state action on a record with its validators, controller hooks, nested writes and version checks, from a job, a hook or a custom mutation: [`updateObject()`, `deleteObject()` and `transitionObject()`](#update-delete-and-transition-from-code).
- Since 3.16.0, a client or an agent that sends several generated writes, of several types, that must commit together: the opt-in [transaction mutation](./mutations#run-several-mutations-in-one-transaction), which server code can also execute [in-process](#execute-the-generated-schema-in-process).
- In source after 3.24.0, one uniform scalar change within a write scope can [update a matching set](#update-a-matching-set). For a handle and a persistent receipt, use [asynchronous native mutations](#asynchronous-native-mutations).
- Conditional updates, counters, upserts, leases, bulk changes and infrastructure rows without a business lifecycle: the [native model with the session](#use-the-native-model-for-atomic-operations).

## Asynchronous native mutations

Available in source after 3.24.0 ([#255](https://github.com/simtlix/simfinity.js/issues/255)). Use the fourth argument when building the schema at server startup. Both database facades use the same option.

```js
const schema = api.createSchema(null, null, null, {
  transaction: { types: [Serie] },
  asyncMutations: {
    namespace: 'catalog-v1',
    owner: context => ({
      actorId: context.user.id,
      workspaceId: context.workspace.id,
    }),
    context: ({ actorId, workspaceId }) => loadAuthorizedContext(actorId, workspaceId),
    dispose: context => context.close(),
  },
});
```

Here `loadAuthorizedContext` is the host's identity lookup. It must check live membership, grants and account status, return a fresh context for that exact actor and workspace, and throw on denial. The optional `dispose` releases that context after execution. Derive owner IDs from authenticated server state. Use stable nonempty strings up to 128 characters for each ID and namespace. Never put a token in these fields or in a mutation input. Import the runtime at server startup outside request-local storage.

Install the native [authorization plugin](./authorization) on each original schema. Grant the async root, the original mutation root, `RootQueryType.mutationJob`, `MutationJobHandle.jobId` and the allowed `MutationJob` fields. The submission checks the async root. Execution checks that root again and the original root with the fresh identity. Transactions also check each entry as usual. Rules see the operation's own coerced arguments and a single synthetic operation selecting only `__typename` during execution. Rules that require a client result selection must explicitly support this case. Keep business authorization in the actual native grants and lifecycle. Do not rely on HTTP-only checks or additional wrappers around synchronous resolvers.

```graphql
mutation Start {
  addserieAsync(input: { name: "Pilot" }) { jobId }
}
query Progress($id: ID!) {
  mutationJob(jobId: $id) {
    jobId operation status total committed errorCode operationIndex
  }
}
```

Append `Async` to a generated add, update, delete, state action or transaction root, including a custom transaction name. Input arguments keep their original types. For example, `transactionAsync(operations: [{addserie: {name: "Pilot"}}]) { jobId }` submits one atomic transaction. Empty async transactions are rejected. Registered custom operations are excluded. Reserve the generated field names, `MutationJobHandle`, `MutationJobStatus` and `MutationJob`. Omitting the option leaves the schema unchanged.

The status query checks the current owner. A missing job or different owner returns null. The bounded result describes the operation, total top-level steps and how many committed. A failed transaction reports one safe error code and, when available, the zero-based operation index. Other errors become `MUTATION_FAILED`. Read entities through their authorized queries. No input, document, token or raw error is persisted.

| Status | What the caller knows |
| --- | --- |
| PENDING / RUNNING | The server accepted the request or started execution. The transaction has no visible partial commits. |
| SUCCEEDED | The receipt and writes committed in the same transaction. Post-commit effects may still be running. |
| FAILED | The operation failed without committing. The failure update can only replace RUNNING and cannot overwrite committed success. |
| INTERRUPTED | The submitting process is gone before execution. Nothing started. |
| UNKNOWN | An active operation lost its executor without a confirmed outcome. The committed count is null. Reconcile before deciding whether to submit again. |

Use a single serving process per namespace. Route submissions and polling there. A different process cannot distinguish lost work from a live execution elsewhere. Only the submitting process schedules the in-memory input. Restarting never resumes or replays it. A request timeout can lose the handle even after acceptance. Use host admission limits for outstanding work and a retention policy for completed receipts. There is no durable queue or exactly-once delivery guarantee.

MongoDB requires a replica set and one registered connection. Reserve `__simfinity_mutation_jobs` and precreate the collection if the service cannot create it. PostgreSQL requires the option on the first schema build. Apply the generated job table with the usual initialization or migration before serving, and include `mutationJobs: true` when exporting its DDL from registrations. The same operation still uses the existing transaction retries, hooks and best-effort subscriptions.

## Update a matching set

Available in source after 3.24.0 ([#256](https://github.com/simtlix/simfinity.js/issues/256)). A uniform scalar assignment can run as one statement on MongoDB or PostgreSQL. For example, a staff member may edit a common description on every editable company visible in the active workspace. Register `Contact` with the singular endpoint `contact` and the list `contacts`. Keep `workspace` and `editable` server-controlled. This example assumes a read-only `DateTime` field called `updatedAt`.

```js
const schema = api.createSchema(null, null, null, {
  updateMany: {
    Contact: {
      fields: ['description'],
      updatedAt: 'updatedAt',
      scope: ({ context }) => ({
        conditions: [
          { field: 'workspace', value: context.workspace.id },
          { field: 'editable', value: true },
        ],
      }),
    },
  },
});
```

```graphql
mutation DescribeCompanies {
  updateManycontact(
    where: { conditions: [{ field: "kind", value: "company" }] }
    patch: { description: "Annual review" }
  ) {
    matchedCount
    modifiedCount
  }
}
```

**Who can write.** Install the native [authorization plugin](./authorization) on the original schema. Check the business permission on `Mutation.updateManycontact`. Simfinity also checks `Mutation.updatecontact` with `{ input: patch }` (no ID or version), `RootQueryType.contacts` with the caller's filter under `AND`, and the field permissions for every caller filter and assignment. Field rules run without a parent. Grant the selected `UpdateManyResult` fields as well. Like any GraphQL mutation, resolving the response can fail after the write commits.

**Which rows change.** The database applies the intersection of the original caller group, the generated list's effective filters including `scope.find`, and the mandatory write group. Each can contain nested `AND` and `OR`. Server predicates can constrain fields marked `queryable: false`. Derive the write group from current trusted authority. The optional async mode rebuilds that authority first. Simfinity has no built-in tenant fields. Include every required partition and editable-row condition in the write policy, even when the list already restricts reads. Omission of a business constraint in host code cannot be detected by the framework.

`scope({ context, session, patch })` may be asynchronous. It runs in each transaction attempt and must return a complete nonempty filter group or throw. Recheck contextual grants there when needed. The generated `update` middleware receives a frozen input without an ID. The usual list middleware and scope run on each attempt. Field `UPDATE` validators run once per attempt on the uniform input. Do not use rules requiring the current row, an individual approval or per-row history.

| Capability | Contract |
| --- | --- |
| Filter | A nonempty `QLFilterGroup!` over direct stored scalars or enums. Use literal values and the native operators for the field. `IN []` matches nothing. Missing values, nulls, other empty lists, comparisons between paths, emptiness tests, quantified groups, joins, sort and pagination are rejected. Use scalar filters or groups in list scopes. |
| Patch | A nonempty `ContactSetPatch!` derived from the generated update input and the explicit allowlist. Set non-null strings, numbers, booleans or primitive enum values. Omission leaves a field untouched. IDs, versions, read-only or computed fields, state actions, lists, embedded values and all relationships are excluded. This also excludes scalar fields used as reference or inverse collection keys. |
| Lifecycle | Types with `onUpdating`, `onUpdated`, `onUpdateCommitted` or type-level update validators require individual operations. Use ordinary mutations for normalization based on prior values, protected references, per-row audit or side effects. A timestamp can be managed through the optional `updatedAt` option. |
| Counts | Zero matches succeeds. Equal values on an unversioned row produce zero modifications unless another value, such as the timestamp, changes. Each count must fit a nonnegative GraphQL Int. |
| Optimistic concurrency | Every match advances its current version even for equal values. An exhausted or invalid version aborts the entire set. An older individual edit then conflicts after a successful set update. This operation has no per-row expected versions. It acts on the set matching at execution time. |

One native transaction owns the update. On MongoDB it issues a single multi-update in the active replica-set session. Use binary collection collation and ordinary scalar paths. The command uses simple collation. Non-simple schema collation, discriminators, custom casts, reference assignments or selector changes, function-based references, relevant query or aggregate hooks, and assignment paths with setters, getters, immutability or custom validators are unsupported. Mongoose-managed timestamps can install such hooks. On PostgreSQL one parameterized statement counts matches and applies the same predicate in an `UPDATE`. PostgreSQL may scan the predicate twice. Neither path reads IDs into the application. The ordinary transaction mutation does not contain a set operation.

**After commit.** An optional controller `onUpdateManyCommitted({ matchedCount, modifiedCount }, context)` runs once when the set changed something, with the existing best-effort [callback guarantees](./controllers#after-commit-callbacks). Use it for trusted cache invalidation. No individual subscription event or global count is published. Refresh the affected scoped queries after completion and reconcile independently on other clients.

**Asynchronous execution.** Enable [asyncMutations](#asynchronous-native-mutations) alongside `updateMany`. Grant the async sibling and job fields too. The same resolver runs with renewed authority. A single set is one operation. On success `committed` is 1 and the receipt has both counts. Other operations and unsuccessful sets have null counts.

```graphql
mutation StartEdit($where: QLFilterGroup!, $patch: ContactSetPatch!) {
  updateManycontactAsync(where: $where, patch: $patch) { jobId }
}
query EditProgress($id: ID!) {
  mutationJob(jobId: $id) { status committed matchedCount modifiedCount errorCode }
}
```

## Write a parent and its children together

Model the children as a referenced collection. In this schema, each order line links back to its order through `order`:

```javascript
import {
  GraphQLEnumType,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';
import { validators } from '@simtlix/simfinity-core';
import { simfinity } from './runtime.js';

const OrderStatusType = new GraphQLEnumType({
  name: 'OrderStatus',
  values: { DRAFT: {}, PLACED: {}, CLOSED: {} },
});

export const OrderType = new GraphQLObjectType({
  name: 'Order',
  fields: () => ({
    id: { type: GraphQLID },
    number: { type: new GraphQLNonNull(GraphQLString), extensions: { unique: true } },
    status: { type: OrderStatusType },
    total: { type: GraphQLInt, extensions: { readOnly: true } },
    lineSequence: { type: GraphQLInt, extensions: { readOnly: true } },
    lines: {
      type: new GraphQLList(OrderLineType),
      extensions: { relation: { embedded: false, connectionField: 'order' } },
    },
  }),
});

export const OrderLineType = new GraphQLObjectType({
  name: 'OrderLine',
  fields: () => ({
    id: { type: GraphQLID },
    sku: { type: new GraphQLNonNull(GraphQLString) },
    quantity: {
      type: new GraphQLNonNull(GraphQLInt),
      extensions: { validations: validators.positive('Quantity') },
    },
    unitPrice: { type: new GraphQLNonNull(GraphQLInt) },
    position: { type: GraphQLInt, extensions: { readOnly: true } },
    order: {
      type: new GraphQLNonNull(OrderType),
      extensions: { relation: { embedded: false, connectionField: 'order' } },
    },
  }),
});

simfinity.connect(null, OrderType, 'order', 'orders');
simfinity.connect(null, OrderLineType, 'orderline', 'orderlines');
```

Create an order and its lines with one mutation:

```graphql
mutation {
  addorder(input: {
    number: "SO-1001"
    status: DRAFT
    lines: {
      added: [
        { sku: "A-100", quantity: 1, unitPrice: 1200 }
        { sku: "B-200", quantity: 2, unitPrice: 450 }
      ]
    }
  }) {
    id
  }
}
```

Add, change and remove lines of an existing order with another:

```graphql
mutation EditOrder($id: ID!, $lineId: ID!, $removedLineId: ID!) {
  updateorder(input: {
    id: $id
    lines: {
      added: [{ sku: "C-300", quantity: 5, unitPrice: 200 }]
      updated: [{ id: $lineId, quantity: 3 }]
      deleted: [$removedLineId]
    }
  }) {
    id
  }
}
```

Each mutation runs in one backend transaction. Simfinity writes the order first: a create validates its input, runs the order's `onSaving` hook and inserts it; an update validates, runs `onUpdating` and updates it. It then processes each collection field's `added`, `updated` and `deleted` entries, in that order and one at a time. Every entry runs the line type's global middleware with the request context, as a `save`, `update` or `delete` operation. An `updated` or `deleted` entry then reads its line in the transaction, locking the row on PostgreSQL, and fails with `ForbiddenError` (403) when the line belongs to another order. Added and updated lines run the line type's validators, and every entry runs the line type's controller hooks with the same session and context. The order's `onSaved` or `onUpdated` hook runs last, after every line. An error anywhere rolls back the order and all of its lines, and a retried transaction runs every step again. See [update a collection](./relationships#update-a-collection) and [transaction boundaries](./mutations#transaction-boundaries).

Server code runs these mutations the same way as a client, through [in-process execution](#execute-the-generated-schema-in-process). To cap how many nested entries one generated mutation may carry, set `configureMutationLimits({ maxNestedOperations })` at startup; see [limit nested collection operations](./mutations#limit-nested-collection-operations).

Three limits shape these inputs. An `added` item has no `id`, because generated create inputs exclude the entity ID: Simfinity assigns it, so keep an external or client reference in a field of its own, with `extensions.unique` when it must be unique. Items added in the same mutation cannot refer to each other, since their IDs do not exist yet; link them in the parent's `onSaved` or `onUpdated` hook, with the session. Root mutation permissions of the [authorization plugin](./authorization) do not authorize nested entries, so authorize them in the child type's middleware or controller.

## Work inside the transaction with controllers

Controller hooks run inside the mutation's transaction and receive its session and the request context; see [hook signatures](./controllers#hook-signatures). Use them for writes that must commit or roll back with the entity: audit rows, outbox events, counters and derived values. This controller recomputes the order total whenever a mutation creates or updates an order, after its lines, and records an outbox event:

::: code-group

```javascript [MongoDB]
import mongoose from 'mongoose';
import { simfinity } from './runtime.js';
import { OrderLineType, OrderType } from './order.js';

// An application-owned collection without a business lifecycle.
const OutboxModel = mongoose.model('Outbox', new mongoose.Schema({
  topic: String,
  orderId: mongoose.Schema.Types.ObjectId,
  actor: String,
}));

const refreshOrder = async (topic, order, session, context) => {
  // Reads the lines as this transaction left them.
  const lines = await simfinity.getModel(OrderLineType)
    .find({ order: order._id })
    .session(session)
    .lean();
  const total = lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  await simfinity.getModel(OrderType).updateOne(
    { _id: order._id },
    { $set: { total } },
    { session },
  );
  order.total = total; // The mutation returns this record.
  await OutboxModel.create(
    [{ topic, orderId: order._id, actor: context?.user?.id }],
    { session },
  );
};

export const orderController = {
  onSaved: (order, args, session, context) => refreshOrder('order.created', order, session, context),
  onUpdated: (order, session, context) => refreshOrder('order.updated', order, session, context),
};
```

```javascript [PostgreSQL]
import pg from 'pg';
import { simfinity } from './runtime.js';
import { OrderType } from './order.js';

// Generated tables are named after their types, in the schema given to createPostgres().
const table = (name) => `${pg.escapeIdentifier('series_api')}.${pg.escapeIdentifier(name)}`;

const refreshOrder = async (topic, order, session, context) => {
  // Reads the lines as this transaction left them.
  const { rows } = await session.query(
    `SELECT COALESCE(SUM(quantity * "unitPrice"), 0)::int AS total
       FROM ${table('OrderLine')} WHERE "order" = $1`,
    [order.id],
  );
  await simfinity.getModel(OrderType).update(order.id, { total: rows[0].total }, { session, version: false });
  order.total = rows[0].total; // The mutation returns this record.
  await session.query(
    'INSERT INTO app.outbox (topic, entity_id, actor) VALUES ($1, $2, $3)',
    [topic, order.id, context?.user?.id],
  );
};

export const orderController = {
  onSaved: (order, args, session, context) => refreshOrder('order.created', order, session, context),
  onUpdated: (order, session, context) => refreshOrder('order.updated', order, session, context),
};
```

:::

Pass the controller as the fifth argument of `connect()`, as in `simfinity.connect(null, OrderType, 'order', 'orders', orderController)`. `OutboxModel` and the `app.outbox` table are application-defined.

These derived-total writes deliberately preserve the current revision: MongoDB `updateOne` leaves `version` untouched, and PostgreSQL uses `{ session, version: false }`. This option is ignored on unprotected handles; see [writes made by hooks](./concurrency#writes-made-by-hooks).

A derived value needs both hooks. `onSaved` runs after a create, including `addorder` with its lines and a `saveObject()` call, and `onUpdated` after an update; each receives the stored record, with `_id` on MongoDB and `id` on PostgreSQL. The mutation returns that same record after the hook, so the hook also sets `total` on it; without that line, a client that selects `total` from `addorder`, `updateorder` or `checkout` receives the total as it was before the hook ran. The order's hooks run only when a mutation writes the order. The `addorderline`, `updateorderline` and `deleteorderline` mutations that `connect()` generates for `OrderLineType` change lines without them and leave the total stale. Leave those mutations out of the schema, so that lines change only through their order:

```javascript
// Generated queries for every type, generated mutations only for orders.
const schema = simfinity.createSchema(null, [OrderType]);
```

Nested `lines` entries of `addorder` and `updateorder` still work, because the allowlist selects root fields only; see [`createSchema()`](../reference/api#createschema). If the line mutations must stay, recompute the order's total from the line controller's hooks as well.

On MongoDB, pass the session to every Mongoose call: `.session(session)` on a query, or `{ session }` in the options. On PostgreSQL the hook's `session` runs SQL on the transaction's connection with `session.query(sql, values)`, and the native model's `findById`, `find`, `create`, `update` and `delete` join the transaction when you pass `{ session }`. Generated tables and columns use the GraphQL type and field names, and a reference column uses its `connectionField`; `simfinity.describeDatabase()` returns the exact physical names. The native `find()` takes generated filter arguments, such as `{ order: { terms: [{ path: 'id', operator: 'EQ', value: order.id }] } }`, and without `pagination` returns at most `Math.min(100, maxPageSize)` records, like a list query, so aggregate in SQL instead of loading every row. See [native Model and Session APIs](./postgresql#native-model-and-session-apis).

Reads made with the session see the transaction's own uncommitted writes. A nested line's `onSaving` hook already holds the parent link, so `simfinity.getModel(OrderType).findById(line.order).session(session)` on MongoDB, or `findById(line.order, { session })` on PostgreSQL, returns the order that the same mutation has just written. The order's `onSaved` and `onUpdated` hooks see every line the mutation added, changed or removed. Generated GraphQL reads never run in the caller's transaction: root queries pass no session to the database adapter, so inside a hook a GraphQL query, [in-process](#execute-the-generated-schema-in-process) or not, sees only committed data. Read through the model and the session there.

Await each database call of a session before starting the next one, rather than starting several with `Promise.all()`: Mongoose does not support parallel operations inside a transaction, and a PostgreSQL session is a single connection that runs one statement at a time. Hooks can run again when the transaction is retried, so keep their database work on the session and leave email, webhooks and other external calls to an outbox processed after commit; see [transactions and side effects](./controllers#transactions-and-side-effects).

## Execute the generated schema in-process

A job, worker or webhook that needs to read data or run a generated operation can execute the schema directly with graphql-js, without an HTTP round trip. The operation then runs as a client request does, apart from your GraphQL server's request plugins: GraphQL coerces the variables, so enum names become their internal values and scalars are validated, and the generated resolvers run middleware, scopes, validators, controllers, nested writes, limits and transactions. This helper prepares each document once and runs operations with a new context object each time:

```javascript
// run-operation.js
import { execute, parse, validate } from 'graphql';

// Runs operations of one schema from server code. Each document is parsed and
// validated once; values travel in variables.
export const createOperationRunner = (schema) => {
  const documents = new Map();
  const prepare = (source) => {
    let document = documents.get(source);
    if (!document) {
      document = parse(source);
      const errors = validate(schema, document);
      if (errors.length > 0) throw errors[0];
      documents.set(source, document);
    }
    return document;
  };

  return async (source, variables, context) => {
    // A new context object per operation: the list count lands on it, and
    // batched reads are grouped by it.
    const contextValue = { ...context };
    const result = await execute({
      schema, document: prepare(source), variableValues: variables, contextValue,
    });
    if (result.errors?.length) throw result.errors[0].originalError ?? result.errors[0];
    return { data: result.data, count: contextValue.count };
  };
};
```

A billing job can then list placed orders and close one of them:

```javascript
import { schema } from './schema.js';
import { createOperationRunner } from './run-operation.js';

const runOperation = createOperationRunner(schema);
const billingJob = { user: { id: 'billing-job', role: 'system' } };

const { data, count } = await runOperation(
  `query PlacedOrders($page: Int!) {
    orders(
      status: { operator: EQ, value: "PLACED" }
      sort: { terms: [{ field: "number", order: ASC }] }
      pagination: { page: $page, size: 50, count: true }
    ) { id number }
  }`,
  { page: 1 },
  billingJob,
);

await runOperation(
  `mutation CloseOrder($id: ID!) {
    updateorder(input: { id: $id, status: CLOSED }) { id }
  }`,
  { id: data.orders[0].id },
  billingJob,
);
```

Keep operation sources constant and pass every value in variables, so each document is parsed and validated once and no value is ever spliced into GraphQL text. graphql-js's `execute()` does not validate documents itself, which is why the helper calls `validate()` before caching one. The MCP package runs its in-process tools the same way: each tool's operation is parsed and validated on its first call and then reused, and every call runs graphql-js's `execute()`; see [execution and context](../reference/mcp#execution-and-context).

The context identifies the caller. A system actor, such as the billing job, is a context like any other: your middleware, query scopes, controllers and permission rules must recognize it and grant it what it needs, as they would a user. Pass a new object for every operation, as the helper does. With `pagination: { count: true }`, the generated list resolver writes the matching total to `context.count`, which the helper returns as `count`; one context object holds one count, so request one counted list per operation. Batched relationship reads are also grouped by context object, and middleware may store per-request data on it.

The helper throws the first error. Errors raised by Simfinity are `SimfinityError`s with a code in `extensions.code`, also returned by `getCode()`, such as `VALIDATION_ERROR`, or `DUPLICATE_KEY` on PostgreSQL; document and variable errors are `GraphQLError`s.

Select only `id` from a mutation run by server code. A generated mutation resolver returns after its transaction has committed, and GraphQL resolves the selected fields afterwards. A field that fails then, because a permission rule denies it or a relationship read fails, is reported as an error although the write is already stored, so the helper throws and a caller that retries on errors writes twice. Read whatever else you need with a separate query.

Each root mutation field runs in its own transaction, and several root fields in one document are not one transaction; see [transaction boundaries](./mutations#transaction-boundaries). Since 3.16.0, an opt-in [transaction mutation](./mutations#run-several-mutations-in-one-transaction) runs a list of generated writes in one. Do not run operations from inside a hook or a custom mutation: a query there does not see the caller's uncommitted writes, and a mutation opens another transaction, which commits on its own and can conflict with or wait for the caller's.

The [authorization plugin](./authorization) wraps the schema's resolvers in place when its `onSchemaChange` hook runs. When your GraphQL server applied the plugin to the same schema object, in-process operations run the same rules. In a process without a GraphQL server, such as a worker, call the hook once at startup, as the MCP package does with its `schemaPlugins` option:

```javascript
import { createAuthPlugin } from '@simtlix/simfinity-core/auth';
import { permissions } from './permissions.js';

createAuthPlugin(permissions, { defaultPolicy: 'DENY' }).onSchemaChange({ schema });
```

Server request hooks do not run, because the helper calls graphql-js directly rather than through Envelop, Yoga or Apollo Server. The count plugins do not add `extensions.count`, which is why the helper reads `context.count`; error masking, depth or cost limits and tracing plugins do not run either. Add equivalent checks to the helper when server code needs them.

## Create several records in one custom mutation

When one command creates several records, register a custom mutation and create each record with `saveObject()` and the mutation's session. This checkout creates an order with its lines and an invoice for it. It assumes an `Invoice` type with an `amount` and a single reference `order`:

The example uses the `orderController` above, which calculates `order.total` from the stored lines in `onSaved`. The invoice uses that total, including any price or quantity changes made by the line hooks or middleware.

```javascript
import {
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
} from 'graphql';
import { SimfinityError } from '@simtlix/simfinity-core';
import { simfinity } from './runtime.js';
import { OrderType } from './order.js';

const CheckoutLineInput = new GraphQLInputObjectType({
  name: 'CheckoutLineInput',
  fields: {
    sku: { type: new GraphQLNonNull(GraphQLString) },
    quantity: { type: new GraphQLNonNull(GraphQLInt) },
    unitPrice: { type: new GraphQLNonNull(GraphQLInt) },
  },
});

const CheckoutInput = new GraphQLInputObjectType({
  name: 'CheckoutInput',
  fields: {
    number: { type: new GraphQLNonNull(GraphQLString) },
    lines: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(CheckoutLineInput))) },
  },
});

const MAX_CHECKOUT_LINES = 100;

simfinity.registerMutation(
  'checkout',
  'Create a placed order with its lines and its invoice.',
  CheckoutInput,
  OrderType,
  async (input, session, context) => {
    if (input.lines.length > MAX_CHECKOUT_LINES) {
      throw new SimfinityError(`A checkout takes at most ${MAX_CHECKOUT_LINES} lines`, 'BAD_REQUEST', 400);
    }
    const order = await simfinity.saveObject('Order', {
      number: input.number,
      status: 'PLACED',
      lines: { added: input.lines },
    }, session, context);
    const amount = order.total;
    await simfinity.saveObject('Invoice', { amount, order: { id: String(order._id) } }, session, context);
    return order;
  },
);
```

The callback runs inside one transaction, which Simfinity retries on transient conflicts. `saveObject()` with the supplied session joins it, so if the invoice fails, the order and its lines are not stored either. Each `saveObject()` call runs create materialization, field and type validators, nested collection writes with the child type's middleware and ownership checks, and the create controller hooks. It skips GraphQL input coercion, field authorization, the global middleware of the record itself and the nested operations limit of `configureMutationLimits()`, which counts neither `saveObject()` nor custom mutations (since 3.16.0, it does count the nested entries that `saveObject()` calls made by hooks run inside a [transaction mutation](./mutations#run-several-mutations-in-one-transaction)); the custom mutation's own `custom_mutation` middleware has already run. Bound client-supplied lists in the callback before writing, as the checkout does with `MAX_CHECKOUT_LINES`. Pass values in their stored form, such as internal enum values and `{ id }` for references, and pass the `context` so that nested children's middleware sees it. On MongoDB, the session must belong to the MongoDB client of the models you write; see [which connection the session uses](./mutations#which-connection-the-session-uses-on-mongodb). See [add a custom mutation](./mutations#add-a-custom-mutation) and [`saveObject()`](../reference/api#saveobject).

`saveObject()` creates records. Use [`updateObject()`, `deleteObject()` and `transitionObject()`](#update-delete-and-transition-from-code) for existing records through the lifecycle, or the [native model and the session](#use-the-native-model-for-atomic-operations) for atomic storage operations with your own checks. Jobs can also execute generated mutations [in-process](#execute-the-generated-schema-in-process) to include GraphQL coercion, root middleware and authorization. `saveObject()` without a session owns a transaction of its own, so a job can also call it directly, with the same skipped steps.

## Update, delete and transition from code

::: info Available since 3.16.0
`updateObject()`, `deleteObject()` and `transitionObject()` are available since 3.16.0. They are `Runtime` methods, so SQL and PostgreSQL runtimes inherit them, and the MongoDB and PostgreSQL facades export them next to `saveObject()`.
:::

The three helpers run the lifecycle of the generated update, delete and state action mutations from server code, in one transaction, with the same code that the root mutations run:

```javascript
// The updated record: validators, onUpdating, nested entries, onUpdated and the version check all run.
const order = await simfinity.updateObject('Order', {
  id: String(orderId),
  status: 'PLACED',
  lines: { updated: [{ id: String(lineId), quantity: 3 }] },
}, session, context);

// The deleted record, or null when no record has that ID. onDelete runs first.
const removed = await simfinity.deleteObject('Order', { id: String(orderId) }, session, context);

// The updated record, in the action's target state. The type is the Season of the state machines guide.
const season = await simfinity.transitionObject('Season', 'activate', { id: String(seasonId), year: 2026 }, session, context);
```

`session` and `context` are optional. For a type with [optimistic concurrency](./concurrency#versions-in-helpers-and-transactions), `updateObject()` and `transitionObject()` take the `version` you read in `input`, and `deleteObject()` takes it in its second argument: `{ id, version }`.

### What they run

Like `saveObject()`, they skip GraphQL input coercion, field authorization and the global middleware of the record itself, so authorize the caller before calling them. They run everything below that: validators, the controller hooks of the type, nested collection entries with the child type's middleware, ownership checks and hooks, the version precondition, and, for `transitionObject()`, the check of the current state and the action's callback. Nested middleware and controllers receive the `context` you pass, which may be `undefined`. The helpers are not an authorization boundary and do not depend on whether a schema exposes the matching root: `typeName` names any type that the runtime registered and stores records.

The helpers also queue the corresponding [after-commit callback](./controllers#after-commit-callbacks). Without a session, they await the confirmed attempt's callbacks before returning. With a Simfinity-owned session, callbacks wait for the outer commit; an external native MongoDB transaction has no observed owner, so callbacks are skipped with a warning. A failed or retried attempt dispatches nothing, and a callback failure is reported without failing or retrying committed writes. `transitionObject()` queues `onTransitionCommitted`, not `onUpdateCommitted`; a missing delete queues no callback.

### Pass the stored form

The caller's input is checked structurally before any hook, middleware, read or write, and then copied. The caller's object is never written to, each attempt of a retried transaction works on its own copy, and hooks that rewrite the input they receive cannot change the original or each other's copies. The rules:

- `input` has the shape of the type's generated update input (`SerieInputForUpdate`), version included on a protected type. Objects must be plain objects, or have a null prototype, with their own enumerable data properties. Accessors, symbol keys, non-enumerable properties, cycles and instances of other classes are rejected.
- Only declared fields are accepted. A field that generated inputs leave out, such as a `readOnly` field, is an unknown field, and so is `state` on a type with a state machine, which changes only through `transitionObject()`. An own property whose value is `undefined` counts as omitted; a field you leave out stays untouched.
- Where the input declares a list, pass a dense array. A bare value is not wrapped into a list.
- A required value that is missing or `null` fails with `REQUIRED_VALUE`. The top-level `id` is always required, even when the type declares it nullable.
- Values are not coerced. Enum fields take their internal values, scalars are not parsed or serialized, and `Date` values and dates in plain data are copied. A scalar accepts primitives, `Date` and plain data (objects and arrays, up to 256 levels deep); class instances such as `ObjectId`, `Buffer` or `Map` are rejected.
- Record keys are strings: the `id` of the update, of a nested `updated` entry, of a nested `deleted` item, of a reference such as `customer: { id: ... }` and of `deleteObject()`'s target. Pass `String(record._id)`, not the `ObjectId`, and not an object such as `{ $ne: null }`. A key declared with another scalar than `ID`, such as an `Int` identifier, takes any primitive, except that `deleteObject()`'s `id` is always a string.

A violation throws `INVALID_INPUT` (400) with a message that names the path, such as ``Invalid input at input.lines.added[1].price: unsupported scalar value``, and never a value.

### Sessions, errors and limits

Without a session, the helper owns its transaction and the adapter retries it. With one, the helper joins the active session you supply, such as the one a hook or custom mutation receives: it never commits, retries or ends it, and a failed helper leaves the rest of the transaction to its owner. An adapter can still abort a supplied session when a write fails; MongoDB does so with [transactional reference integrity](./mongodb-integrity). On MongoDB the session must belong to the MongoDB client of the model the helper writes, as for `saveObject()`; see [which connection the session uses](./mutations#which-connection-the-session-uses-on-mongodb).

A helper that fails inside your session may already have written its root record and earlier nested entries there, because helpers use no savepoints, and `saveObject()` behaves the same. Errors that core raises, such as the `VERSION_CONFLICT` that the pre-read finds for a stale nested child, leave the session usable on every backend, MongoDB with transactional reference integrity included, which aborts only on its own write errors. A caller that catches such an error and commits stores a partial change, so end the transaction with the error instead: rethrow it, or abort. Native savepoints do not track the after-commit queue: rolling back lifecycle writes to a savepoint can leave their notifications queued. Let lifecycle failures propagate to the transaction owner. Statement-only savepoints remain usable when they do not undo queued lifecycle writes.

| Situation | Code | Status |
| --- | --- | --- |
| `typeName` is not a stored record type registered in this runtime, or an update or transition target has no prepared update input with an `id` field | `INVALID_OPERATION_TARGET` | 500 |
| `actionName` is not an action of the type's state machine | `UNKNOWN_ACTION` | 500 |
| `input`, `id`, a required `version` or a required value is missing or `null` | `REQUIRED_VALUE` | 400 |
| Any other violation of the input rules above | `INVALID_INPUT` | 400 |
| A version that is present but not a safe integer from 1 up | `INVALID_VERSION` | 400 |
| An update or transition of an ID that has no record (404), or a malformed ID (400) | `NOT_VALID_ID` | 404 or 400 |
| A stale version | `VERSION_CONFLICT` | 409 |
| A transition from a state other than the action's `from` | `BAD_REQUEST` | 400 |
| More nested entries than `configureMutationLimits({ maxNestedOperations })` allows | `NESTED_OPERATIONS_EXCEEDED` | 400 |

The type and input checks happen before anything runs, so a rejected call has no side effects. `updateObject()` and `transitionObject()` apply `maxNestedOperations` like the generated update and action mutations, with the limit configured when you call them; `deleteObject()` has no nested entries. Items for a collection without a `connectionField` fail with `INVALID_MODEL` (500) before anything is written. Inside a [transaction mutation](./mutations#run-several-mutations-in-one-transaction), a helper called from a hook counts its nested entries against that transaction's joint budget instead.

## Use the native model for atomic operations

`getModel(Type)` returns the type's Mongoose model on MongoDB and its `PostgresModel` on PostgreSQL. Native access with the session is a supported boundary, not a workaround: use it for conditional updates, counters, upserts, leases and claims, bulk changes, and collections or tables of your own without a business lifecycle, such as outbox events, idempotency receipts or sessions. This line controller numbers each new line within its order:

::: code-group

```javascript [MongoDB]
import { simfinity } from './runtime.js';
import { OrderType } from './order.js';

export const orderLineController = {
  onSaving: async (line, args, session) => {
    const order = await simfinity.getModel(OrderType).findOneAndUpdate(
      { _id: line.order },
      { $inc: { lineSequence: 1 } },
      { session, returnDocument: 'after', projection: { lineSequence: 1 } },
    );
    line.position = order.lineSequence;
  },
};
```

```javascript [PostgreSQL]
import pg from 'pg';

const table = (name) => `${pg.escapeIdentifier('series_api')}.${pg.escapeIdentifier(name)}`;

export const orderLineController = {
  onSaving: async (line, args, session) => {
    const { rows } = await session.query(
      `UPDATE ${table('Order')} SET "lineSequence" = COALESCE("lineSequence", 0) + 1
         WHERE id = $1 RETURNING "lineSequence"`,
      [line.order],
    );
    line.position = rows[0].lineSequence;
  },
};
```

:::

The counter changes in the same transaction as the line, so a rollback undoes both. Mutations that add lines to the same order at the same time conflict on the order and are retried, running the hook again, so every line gets its own number.

Simfinity adds nothing to a native call. GraphQL input coercion, global middleware, query scopes, field and type validators, controller hooks, permission rules, state machine transitions, nested-write ownership checks and mutation limits do not run, and on MongoDB [transactional reference integrity](./mongodb-integrity#existing-databases-and-native-writes) does not check native writes. PostgreSQL still enforces its foreign keys, `NOT NULL` columns and unique keys, and maps their violations to the [PostgreSQL database errors](../reference/errors#postgresql-database-errors). The calling code must therefore authorize and validate the change itself, and write values in their stored form: reference fields under their storage names, internal enum values and the backend's identifiers.

Inside a hook or a custom mutation, pass the session you received. A call without it runs outside the transaction: it commits even when the operation later rolls back. A single native statement from a job needs no transaction; to make several native writes atomic, open one with `simfinity.withTransaction(null, callback)` on PostgreSQL, or with Mongoose's `connection.transaction(callback)` on MongoDB, or put them in a custom mutation.

Lifecycle writes inside a registered mutation or SQL's `withTransaction(null, callback)` join the outer owner's [after-commit notification queue](./controllers#after-commit-callbacks). Sessionless `saveObject()`, `updateObject()`, `deleteObject()` and `transitionObject()` each own their queue. An external native MongoDB session does not provide observable commit ownership: new callbacks are skipped, while existing hooks keep their session semantics. There is no public arbitrary-closure enqueue or manual-flush API. Keep durable delivery intents in the transaction's outbox and process them with a worker.

## What Simfinity does not provide

- Each root mutation field runs in its own transaction. To update or delete unrelated records together, use the opt-in [transaction mutation](./mutations#run-several-mutations-in-one-transaction), or a custom mutation that passes its session to the [lifecycle helpers](#update-delete-and-transition-from-code). Nested writes reach the children of one parent.
- No generated read inside a caller's transaction. Generated queries never receive a session, so read uncommitted data through the native model. Virtual field resolvers receive no session either.
- No custom root reads of stored records outside a [named view](./queries#named-views): a view names a list read with a fixed predicate and params and runs the type's scope; a [custom query](./queries#custom-queries) is for results that are not stored records, and its callback bypasses the generated scopes and rules. Expose a read of stored records that generated filters, scopes and aggregates cannot express as a [virtual field](./queries#virtual-fields) on the type it belongs to, and read it from server code through [in-process execution](#execute-the-generated-schema-in-process); see [reading stored records through a custom mutation](./anti-patterns#reading-stored-records-through-a-custom-mutation).
- No IDs in nested `added` items, and no references between records added in the same mutation.
- No arbitrary caller-supplied condition on generated updates or deletes. Simfinity provides an expected-version precondition through declarative [optimistic concurrency](./concurrency); other conditions still require application checks with the session or a native conditional write.

Continue with [usage anti-patterns](./anti-patterns) for the approaches these paths replace.
