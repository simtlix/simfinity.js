# Entity change subscriptions

Use this opt-in feature to refresh an authorized list when a Simfinity write commits on any API node. MongoDB and PostgreSQL use the same GraphQL contract. Clients select one registered GraphQL type by its exact name.

```graphql
subscription RefreshSeries {
  entityChanged(entityType: "Serie")
}
```

A successful delivery contains only an enum value, for example
`{"data":{"entityChanged":"UPDATED"}}`. Treat all three values as instructions to invalidate the view. Run your usual generated queries with the current credentials to replace the list, refresh counts and discard inaccessible selections. Refetch on initial connection and after **every** reconnect, including a clean completion. Clear sensitive cached data immediately if access is lost. There is no replay.

Also refresh independently of broker traffic, for example on a client timer and when the tab regains focus. Choose the interval according to how long the UI can tolerate stale data. A row can leave the scope without an authorized signal, and a disconnect can miss writes. A refresh should replace the displayed results, including removing rows that disappeared. Never use a cached view to authorize an operation.

```graphql
enum EntityChangeKind { CREATED UPDATED DELETED }

type Subscription {
  entityChanged(entityType: String!): EntityChangeKind!
}
```

## Configure the runtime

Use the same runtime as the writes. The example assumes you have already registered `Serie` with endpoints `serie` and `series`, a queryable `id: ID` and an immutable, server-assigned `tenantId`. In this example the [find scope](./query-scope) restricts the list to exactly `args.tenantId = { value: context.user.tenantId }` on a stored String field. See [deletions and visibility loss](#deletions-and-visibility-loss) before choosing a partition for other scopes. Use your existing write permissions and ownership rules to protect the partition key.

```javascript
// runtime can be the MongoDB facade or an instance returned by createPostgres().
runtime.configureEntityChanges({
  namespace: 'series-production',
  revision: deployedRevision,
  transport,
  partition: ({ record }) => ({ tenantId: record.tenantId }),
  async refresh(openingContext, entityType) {
    const user = await identities.lookupActiveUser(openingContext.sessionId);
    if (!user || !user.canWatch(entityType)) return null;
    return {
      subject: user.id,
      partition: { tenantId: user.tenantId },
      scopeKey: user.grantsVersion,
      context: { user },
      schema: schemas.currentFor(user.tenantId),
      revision: await deployments.currentRevision(user.tenantId),
    };
  },
  onError(error, phase) {
    metrics.increment('entity_change_failure', { phase });
  },
});

const schema = runtime.createSchema(null, null, null, { entityChanges: true });
const plugin = auth.createAuthPlugin({
  ...permissions, // Includes RootQueryType.series and Serie.id, e.g. auth.requireAuth().
  Subscription: { entityChanged: auth.requireAuth() },
});

// For graphql-js. In Yoga, install the plugin through plugins instead.
plugin.onSchemaChange({ schema });
```

Here `auth` is the facade's auth export, `permissions` is the existing map, and the identity, deployment and schema lookups belong to the host. Keep normal database initialization and serve the **exact** schema using a GraphQL server with subscription support. In graphql-js use `subscribe({ schema, document, contextValue })`. Cancel the iterator with `return()` when the client goes away, including if the first result has yet to arrive.

Call `configureEntityChanges` once at startup on each runtime. This enables publication for lifecycle writes, including helpers, even on nodes that only write. The boolean `createSchema` flag separately exposes the subscription on that schema. Omitting both preserves existing behavior. Core, SQL and the database packages export the shared types `EntityChangeOptions`, `EntityChangeTransport` and `EntityChangeKind`.

## Authorization and visibility

- `partition({ entityType, record, context })` runs synchronously on the server. Return the trusted partition or `null` to skip the write. A deleted record contributes its pre-deletion data. Use stable keys. An update publishes on the resulting partition only. The client never supplies a broker subject, ID or tenant.
- `refresh` uses the opening context only as a handle to **current** identity and policy state. Return a fresh query context or deny with `null`. Change `scopeKey` whenever the reader's effective grants or scope inputs change, including a switch of workspace or role. Use an authoritative grant revision or a stable encoding of the relevant values. Never reuse a captured user object as proof of authorization.
- Use a deployment-wide `revision` for the schema and policy definitions. Fetch its current value from an authoritative source on every refresh. Also return the exact active local `schema` object for the reader. A stale node, old schema, copy or replaced [schema variant](./schema#original-schema-families) cannot deliver on the new schema's behalf. Install the auth plugin on each newly issued original. Publish each revision with the same configuration on all nodes, then reconnect and refetch. Types come from the generated list fields in that schema.
- Before listening, Simfinity checks `Subscription.entityChanged` and runs the generated list's authorization, middleware and `scope.find`. The query selects `id`, sorted by `id`, on page one with size one. This exercises the native `RootQueryType` permission and ID path checks even on an empty list. A custom query, view, excluded list, missing auth plugin or masked identity cannot substitute for the original field. Leave the sort and pagination intact. Put visibility restrictions in the list scope. The separate `get_by_id` scope only governs by-ID queries.
- Each create or update uses the same checks with current access. The adapter restricts the scoped read to the candidate's ID via `requiredId`. The result must contain exactly that ID after GraphQL field authorization. Simfinity checks subject, grants, partition, schema, revision and the subscription rule again after the read.
- A subscription grants awareness of changes to **visible entities**, including changes only to protected fields. No field names, IDs, counts, timestamps, values or record versions are sent to the client. Deny the subscription if even awareness of such a change is sensitive. Enforce field permissions again in ordinary queries.
- An inaccessible candidate or failed check during event processing produces no public message, error or disconnect. Each pull and a separate 30-second timer while waiting recheck access independently of broker traffic, including during a slow read. A failed independent check ends the stream. Changing identity, grants, partition, schema or revision requires a fresh subscription. The timer does not refresh the client's data.

### Deletions and visibility loss

A missing row could have been private all along. Simfinity never interprets absence as evidence of previous access. Choose one partition form consistently on the publishing and receiving nodes.

| Partition form | Delivery |
| --- | --- |
| A string, e.g. `user.tenantId` and `record.tenantId` | General routing for arbitrary list scopes. Only currently authorized creates and updates can signal. Deletions are suppressed. |
| A nonempty object, e.g. `{ tenantId, area }` | Explicit assertion that the stored string equalities define the **entire** audience for a deletion. The publisher verifies each own field against the committed record. The receiver requires the exact same keys and values in the current native list scope. |

For the object form, each key must be a stored scalar `String` field. Use only top-level filters of the form `{ value }` or `{ operator: 'EQ', value }`. Additional predicates, relations, groups or different operators suppress `DELETED`. The ID rule must be independent of the deleted row in every installed auth plugin. Simfinity recognizes `allow()`, `requireAuth()`, `requireRole()`, `requirePermission()`, arrays of these rules and implicit default allow. Custom rules, expressions and other compositions suppress deletion, even if a rule accepts a path with no parent.

Use a string route if the application cannot make that assertion. In particular, Simfinity cannot infer additional restrictions in database row security, native hooks, custom adapter filters, record transforms or getters. The object form requires faithful stored partition values and no additional source of row visibility. Both forms rely on trusted broker writers and exact routing. Namespace tenants that cannot safely share a broker separately.

An update that moves a row out of scope gives the old viewer no signal. The new viewer may receive `UPDATED` after the ordinary visibility check. The old view converges through the independent client refresh described above. This also covers changes to related entities and lost messages. There is no fourth event kind or speculative deletion.

## Transport contract

Inject a server-side adapter with two methods. The [runnable adapters](https://github.com/simtlix/simfinity.js/tree/master/examples/entity-changes) use Core NATS or PostgreSQL LISTEN/NOTIFY. A MongoDB application can use NATS without installing or running PostgreSQL. The NATS client belongs to the private example. Neither broker adds a dependency to the Simfinity runtime.

| Method | Contract |
| --- | --- |
| `publish(route, { kind, id })` | Broadcast the internal candidate to **every** listening node, including the publisher. Return void or a promise. Throw or reject on failure. |
| `subscribe(route, receive, fail)` | Register an exact-route listener. Return a cleanup function, or a promise for it once ready. Call `receive(candidate)` for each message and `fail(error)` on loss. Cleanup may be asynchronous. Release partial resources before rejecting setup. |

The route encodes `[namespace, revision, partition, entityType]` as JSON. Treat it as an opaque string. Map it safely to an exact subject in the adapter. Protect the broker from untrusted readers and writers because it carries internal IDs. Namespace environments separately. Namespace, revision, subject, scope key, serialized ID and each partition string or object entry must be nonblank strings of at most 256 characters. Object keys are sorted for routing. Protect route names as well as message bodies.

Use ordinary [Core NATS subscriptions](https://docs.nats.io/learn/core-nats/) with local echo enabled. A queue group would split changes across listeners. The reference adapter reports connection loss so the UI can reconnect and refetch. A flush confirms broker communication only.

A future adapter for [Amazon MQ for RabbitMQ](https://docs.aws.amazon.com/amazon-mq/latest/developer-guide/working-with-rabbitmq.html) could bind an independent queue per API node to a [fanout exchange](https://www.rabbitmq.com/docs/exchanges#fanout). With [SNS and SQS](https://docs.aws.amazon.com/sns/latest/dg/sns-sqs-as-subscriber.html), each listening node needs its own subscription and queue. Preserve exact routing and handle resource lifetimes, permissions and transport deadlines in the host. AWS adapters are design options only.

## Commit boundary, cost and limits

| Confirmed operation | Internal signal |
| --- | --- |
| Save, including initial state assignment | `CREATED` |
| Update or successful state transition | `UPDATED` |
| Delete that removed a record | `DELETED` |

The existing [after-commit lifecycle](./controllers#after-commit-callbacks) captures each operation, including nested entities. A transition uses only the transition callback path. Only the confirmed outer attempt publishes. A failed attempt, rollback, unconfirmed commit or externally owned native session emits nothing. Direct driver writes and embedded values have no independent lifecycle. No controller boilerplate or application-managed database transaction is needed.

The mutation captures the operation result and selects the partition synchronously. It does not await broker I/O or listeners. Keep transport entry points and error reporting nonblocking. Delivery latency includes broker transit, identity refreshes and any scoped read.

Opening, renewing and checking a deletion execute the list policies without fetching rows. Each create or update requires at most one candidate lookup per active reader. Both bundled adapters pin the ID alongside the native scope and limit the result to one row. A custom adapter must honor `find`'s `requiredId` in addition to all predicates. There is no authorized-ID cache or list-size ceiling. Costs still depend on listener count, broker traffic, indexes, joins and policy work. The [physical scale test](https://github.com/simtlix/simfinity.js/blob/master/tests/integration/entity-changes-scale.test.js) checks the actual database commands with 5,000 visible rows.

- Each subscription buffers up to 32 unverified candidates. Each runtime allows up to 64 outstanding publications. Excess work is dropped and reported. A slow client cannot cause unbounded buffering or receive a previously authorized result after revocation. Limit simultaneous subscriptions at the host.
- `onError(error, phase)` receives server-side failures during `publish`, `subscribe`, `delivery` or `cleanup`. By default only the phase is logged. Keep operational errors private. Publishing failures cannot change a committed response.
- UI invalidations are best effort. Messages can be lost, duplicated or reordered. A crash between commit and publication can lose a change. There is no atomic database-to-broker delivery, exactly-once guarantee, retry worker, outbox or durable business effect. Use an independently designed durable integration when a business operation requires one.
