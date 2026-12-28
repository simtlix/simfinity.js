# Entity change subscriptions

Use this opt-in feature to refresh an authorized list when a Simfinity create or update commits on any API node. MongoDB and PostgreSQL use the same GraphQL contract. Clients select one registered GraphQL type by its exact name.

```graphql
subscription RefreshSeries {
  entityChanged(entityType: "Serie")
}
```

A successful delivery contains only an enum value, for example
`{"data":{"entityChanged":"UPDATED"}}`. Treat both values as instructions to invalidate the view. Run your usual generated queries with the current credentials to replace the list, refresh counts and discard inaccessible selections. Refetch on initial connection and after **every** reconnect, including a clean completion. Clear sensitive cached data immediately if access is lost. There is no replay.

Also refresh independently of broker traffic, for example on a client timer and when the tab regains focus. Choose the interval according to how long the UI can tolerate stale data. A row can be deleted or leave the scope without a signal, and a disconnect can miss writes. A refresh should replace the displayed results, including removing rows that disappeared. Never use a cached view to authorize an operation.

```graphql
enum EntityChangeKind { CREATED UPDATED }

type Subscription {
  entityChanged(entityType: String!): EntityChangeKind!
}
```

## Configure the runtime

Configure the runtime that handles writes. The example assumes you have registered `Serie` with list endpoint `series`, a queryable `id: ID` and its usual [find scope](./query-scope). Keep authorization in your existing schema and auth plugin.

```javascript
runtime.configureEntityChanges({
  namespace: 'series-production',
  revision: deployedRevision,
  transport,
  onError(error, phase) {
    metrics.increment('entity_change_failure', { phase });
  },
});

const schema = runtime.createSchema(null, null, null, { entityChanges: true });
const plugin = auth.createAuthPlugin({
  ...permissions, // Includes RootQueryType.series and Serie.id.
  [schema.getSubscriptionType().name]: { entityChanged: auth.requireAuth() },
});

// For graphql-js. In Yoga, install the plugin through plugins instead.
plugin.onSchemaChange({ schema });
```

Call `configureEntityChanges` once per runtime, including on nodes that only write. The boolean schema flag separately exposes the generated subscription. Omitting both preserves existing behavior. Core, SQL and the database packages export `EntityChangeOptions`, `EntityChangeTransport` and `EntityChangeKind`.

By default, the generated root is `Subscription`. If your domain already uses that name, Simfinity keeps the domain type and tries `RootSubscriptionType`, `RootSubscriptionType2` and so on until a name is free. Use the actual root name for permissions on each schema as shown above. Keep grants for a domain type named `Subscription` separate. The enum name `EntityChangeKind` is reserved when the feature is enabled.

## Authorization and visibility

Use the exact schema and authenticated context you would use to read the list. For example, with graphql-js the server can open a subscription as follows.

```javascript
import { parse, subscribe } from 'graphql';

const stream = await subscribe({
  schema,
  document: parse('subscription { entityChanged(entityType: "Serie") }'),
  contextValue: { user },
});
if (stream.errors) throw stream.errors[0];
```

Before listening, Simfinity checks the subscription root’s `entityChanged` field and executes the generated list's authorization, middleware and `scope.find` with that same context. The check selects and sorts by `id` on page one with size one, so the root and ID path permissions apply even to an empty list. The original generated field, auth plugin and readable, unmasked identity are required. Leave the sort and pagination intact.

Each create or update reruns the same checks. The adapter adds a mandatory ID condition to the scoped read. The resulting GraphQL row must have that exact ID after field authorization. A restricted or missing row produces no signal. A separate `get_by_id` scope only governs by-ID queries. Subscribers watch a type, independent of any particular client filter or page. Awareness of a change to a visible entity includes changes to protected fields. Deny subscriptions if that awareness is sensitive.

For example, suppose `Task` has a relation to `Team`. Its existing list scope can restrict reads through the relation.

```javascript
const scope = {
  find({ args, context }) {
    args.team = { terms: [{ path: 'area', operator: 'EQ', value: context.user.area }] };
  },
};
```

A reader in area A gets a task update only if the task's team currently belongs to A. Moving the team to B changes the next task visibility check, even if the task itself was untouched. A team update generates a signal for `Team` only. The transport has no knowledge of areas, teams, users or access rules.

### Revocation and schema changes

**The server owns the subscription lifetime.** The context passed to `subscribe` persists. Captured claims do not refresh automatically. Close affected iterators on every node when access expires, the user or permissions change, the active schema is replaced, or the client disconnects. Cancel even when `next()` is pending. Authenticate again before accepting a replacement subscription.

```javascript
await stream.return();
```

Keep the host's session invalidation and subscription registration coordinated so a grant revoked during setup cannot leave a stale listener. A native rule on the subscription root’s `entityChanged` field can also check current session validity and compare `info.schema` with the active schema. Simfinity rechecks the rule before delivering a result, including after an asynchronous list lookup. Each pull and an independent 30-second timer while waiting recheck access. An independent denial ends the stream. A denial triggered by a broker event produces no public error, result or disconnect.

Use the same `revision` across nodes serving the same deployment. Change it when schema or policy definitions change. Different revisions have separate routes. A route cannot retire old connections. Install the auth plugin on each newly issued [original schema or variant](./schema#original-schema-families) and retire the old streams.

### Why deletes have no event

A physical delete removes the row before the subscription can check it. A node receiving the change after commit would get the same empty result from `scope.find` whether the subscriber could previously see the row or never had access. Even an ID-free signal could reveal activity outside that reader's scope. The usual query also cannot retrieve the deleted record.

For this reason, **there is no `DELETED` event**. A direct or nested delete sends nothing to the broker, even for an unrestricted reader. A separate update to the parent can still produce `UPDATED` for that parent. The server-side [`onDeleteCommitted` callback](./controllers#after-commit-callbacks) remains available for a successful removal.

Checking historical visibility would require a separate retention policy, such as keeping an archived row or marking it deleted, together with rules for reading that retained state. Simfinity does not change the application's storage model for subscriptions. If your application models archival as a state transition, it follows the usual `UPDATED` rule. Readers whose list now excludes the record receive no signal.

Refresh the initiating client's list after a successful delete mutation. Other clients should replace their lists on reconnect and on an independent schedule. This also removes records that moved out of scope and covers missed events. The server's authorization timer does not refresh the view.

## Transport contract

Inject a server-side adapter with two methods. The [runnable adapters](https://github.com/simtlix/simfinity.js/tree/master/examples/entity-changes) use Core NATS or PostgreSQL LISTEN/NOTIFY. A MongoDB application can use NATS without installing or running PostgreSQL. The NATS client belongs to the private example. Neither broker adds a dependency to the Simfinity runtime.

| Method | Contract |
| --- | --- |
| `publish(route, { kind, id })` | Broadcast the internal candidate to **every** listening node, including the publisher. Return void or a promise. Throw or reject on failure. |
| `subscribe(route, receive, fail)` | Register an exact-route listener. Return a cleanup function, or a promise for it once ready. Call `receive(candidate)` for each message and `fail(error)` on loss. Cleanup may be asynchronous. Release partial resources before rejecting setup. |

The route encodes `[namespace, revision, entityType]` as JSON. Treat it as an opaque string. Map it safely to an exact subject in the adapter. Each node checks each listener's access locally. Restrict broker reads and writes to trusted services because internal messages carry IDs. Separate environments with different namespaces. Namespace, revision and serialized ID must be nonblank strings of at most 256 characters.

Use ordinary [Core NATS subscriptions](https://docs.nats.io/learn/core-nats/) with local echo enabled. A queue group would split changes across listeners. The reference adapter reports connection loss so the UI can reconnect and refetch. A flush confirms broker communication only.

A future adapter for [Amazon MQ for RabbitMQ](https://docs.aws.amazon.com/amazon-mq/latest/developer-guide/working-with-rabbitmq.html) could bind an independent queue per API node to a [fanout exchange](https://www.rabbitmq.com/docs/exchanges#fanout). With [SNS and SQS](https://docs.aws.amazon.com/sns/latest/dg/sns-sqs-as-subscriber.html), each listening node needs its own subscription and queue. Preserve exact routing and handle resource lifetimes, permissions and transport deadlines in the host. AWS adapters are design options only.

## Commit boundary, cost and limits

| Confirmed operation | Internal signal |
| --- | --- |
| Save, including initial state assignment | `CREATED` |
| Update or successful state transition | `UPDATED` |

The existing [after-commit lifecycle](./controllers#after-commit-callbacks) captures these operations, including nested entities. A transition uses only the transition callback path. Only the confirmed outer attempt publishes. A failed attempt, rollback, unconfirmed commit or externally owned native session emits nothing. Direct driver writes and embedded values have no independent lifecycle. No controller boilerplate or application-managed database transaction is needed.

Publication captures only the serialized ID, type and operation. Controller callbacks retain their usual detached records. The mutation can wait for send capacity after commit. It never waits for client consumption. Keep transport entry points and error reporting nonblocking. Delivery latency includes broker transit, permission checks and any scoped read.

Opening and renewing a subscription execute the list policies without fetching rows. Each create or update requires at most one candidate lookup per active reader. Both bundled adapters pin the ID alongside the native scope and limit the result to one row. A custom adapter must honor `find`'s `requiredId` in addition to all predicates. There is no authorized-ID cache or list-size ceiling. Costs still depend on listener count, broker traffic, indexes, joins and policy work. The [physical scale test](https://github.com/simtlix/simfinity.js/blob/master/tests/integration/entity-changes-scale.test.js) checks the actual database commands with 5,000 visible rows.

- Each runtime allows 64 concurrent sends. When all are busy, up to 64 transactions can pause their existing after-commit callbacks until a slot opens. This happens after database cleanup. A large nested write can wait several times, increasing response latency. If no slot opens within one second, the runtime drops and reports excess signals until a send settles. Further callers beyond the waiting limit also drop excess signals. Set transport deadlines so stalled sends eventually settle.
- Each subscription holds up to 256 distinct pending pairs of change kind and ID. Repeats coalesce until the lookup starts. Each lookup uses the reader's current permissions and scope. Cancellation clears the buffer.
- Candidates share a route before authorization. Traffic outside a reader's scope, including another tenant's changes, can fill the buffer and cause a later visible change to be missed. A full buffer drops new candidates and reports the overflow privately. It never signals or disconnects a client because of hidden activity. Limit simultaneous subscriptions and keep the independent client refresh.
- `onError(error, phase)` receives server-side failures during `publish`, `subscribe`, `delivery` or `cleanup`. By default only the phase is logged. Keep operational errors private. Publishing failures cannot change a committed response.
- UI invalidations are best effort. Messages can be lost, duplicated or reordered. A crash between commit and publication can lose a change. There is no atomic database-to-broker delivery, exactly-once guarantee, retry worker, outbox or durable business effect. Use an independently designed durable integration when a business operation requires one.
