---
title: Entity change subscriptions
description: Subscribe to authorized creates and updates on MongoDB and PostgreSQL and keep your view current with scoped GraphQL queries.
---

<script setup>
import reconcileUrl from '../../examples/entity-changes/reconcile.js?url&no-inline';
import retirableUrl from '../../examples/entity-changes/retirable.js?url&no-inline';
import hostTestsUrl from '../../examples/entity-changes/test/retirable.test.js?url&no-inline';
</script>

# Entity change subscriptions

Subscribe to confirmed creates and updates on any API node. MongoDB and PostgreSQL use the same GraphQL contract. State transitions count as updates.

A [scoped set update](./server-side-operations#update-a-matching-set) in source after 3.24.0 has a separate batch callback. It emits no per-record candidates. Refresh your scoped query after the batch commits.

## Select entity fields

The `'typed'` option requires [3.24.0 or later](../resources/compatibility). On 3.23.0, use [the event alone](#receive-the-event-alone).

With `entityChanges: 'typed'`, a registration such as `runtime.connect(model, Serie, 'serie', 'series')` generates a `serieChanged` field. Each subscriber chooses which fields to receive.

```graphql
subscription WatchSeries {
  serieChanged {
    event
    entity { id name }
  }
}
```

A delivery can look like this.

```json
{
  "data": {
    "serieChanged": {
      "event": "UPDATED",
      "entity": { "id": "123", "name": "Northern Lights" }
    }
  }
}
```

Select just `entity { id }` if the client needs only the ID. GraphQL resolves each selection on the schema's existing entity type, including aliases, fragments, directives, virtual fields and relations. The root entity comes from the authorized list read at delivery time. Later writes may already be visible. A lagging replica can also return **older** values or stale visibility, with no corrective event when it catches up. Use primary reads for subscriptions, related scope checks and refresh queries when freshness or access depends on recent writes. For MongoDB, avoid `readPreference=secondary` on these paths. Delivery provides neither a historical snapshot nor a list of changed fields.

## Receive the event alone

`entityChanges: true` keeps the original signal-only schema. The typed mode also includes this field so clients can migrate independently. Use the exact registered GraphQL type name.

```graphql
subscription RefreshSeries {
  entityChanged(entityType: "Serie")
}
```

This field delivers only an enum value, for example `{"data":{"entityChanged":"UPDATED"}}`. Run the usual query when you need the current data.

The typed schema includes these definitions for the example.

```graphql
enum EntityChangeKind { CREATED UPDATED }

type Subscription {
  entityChanged(entityType: String!): EntityChangeKind!
  serieChanged: SerieChange!
}

type SerieChange {
  event: EntityChangeKind!
  entity: Serie
}
```

## Keep the view current

**The reader's usual scoped query is authoritative.** Even a single bulk write of visible rows can overflow the [256 pending candidates](#commit-boundary-cost-and-limits). Only the server sees the overflow. Both subscription modes are best effort, without replay. Applying a typed result can make a card update sooner, but patches alone can leave other cards stale indefinitely.

Use the <a :href="reconcileUrl" download="reconcile.js">browser example (reconcile.js)</a> once per authenticated view. Supply your normal query with current credentials, filters, ordering, pagination and counts. Reject errors or incomplete responses. Replace the view on success, including removing rows that disappeared. Never use cached data to authorize an operation.

```javascript
import { reconcile } from './reconcile.js';

const view = reconcile({
  query: loadCurrentPage,
  replace: renderPage,
  onError: handleReadFailure,
});

function onDelivery({ data, errors }) {
  view.invalidate(); // Also refresh on errors or a null entity.
  const row = data?.serieChanged?.entity;
  if (!errors?.length && row?.id) patchExistingCard(row);
}
```

Only patch when the selected fields suffice for the displayed card. For the event alone, call `view.invalidate()` without patching. The example starts a read immediately. It groups hints even during a read. A batch requests a refresh after 250 ms of quiet or one second from its first hint, whichever comes first.

Only one query runs at a time. After it settles, the example pauses for 250 ms on success or one second on failure. Any refresh requests due during the read or pause share one follow-up. A slow read can delay the next start beyond the one-second batching deadline. Give requests a timeout. A failure alone does not trigger a retry.

Refresh on every connection and reconnection. The client event depends on the transport.

- With Yoga SSE, call `view.refresh()` on the EventSource `open` event. In the tested Yoga setup the listener was already registered when the response headers arrived.
- With graphql-ws, call `view.refresh()` on `connected`. This acknowledges the **connection**. There is no acknowledgment that an individual subscription is listening. A write after that query and before authorization and listener setup finish can be missed. A later query can narrow the gap, but a fixed delay cannot guarantee readiness.

Keep the independent refresh on focus and every 30 seconds, including when the connection stays open. It recovers missed writes, deletes and loss of visibility even when no hints arrive. After a clean completion, check access before resubscribing and refreshing. Choose a refresh interval appropriate for your UI. Browser throttling and failed queries can delay recovery.

On access loss or a change of identity, stop handling deliveries, call `view.stop()` and clear sensitive data immediately. This also prevents late query results from repopulating the view. Reauthenticate before starting a new view.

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

const schema = runtime.createSchema(null, null, null, { entityChanges: 'typed' });
const plugin = auth.createAuthPlugin({
  ...permissions, // Includes RootQueryType.series, Serie.id and Serie.name.
  [schema.getSubscriptionType().name]: {
    entityChanged: auth.requireAuth(),
    serieChanged: auth.requireAuth(),
  },
  SerieChange: { event: auth.allow(), entity: auth.allow() },
});

// For graphql-js. In Yoga, install the plugin through plugins instead.
plugin.onSchemaChange({ schema });
```

Call `configureEntityChanges` once per runtime, including on nodes that only write. Omit `entityChanges` or set it to `false` to leave subscriptions off on a schema. Core, SQL and the database packages export `EntityChangeOptions`, `EntityChangeTransport` and `EntityChangeKind`.

The typed field uses the singular endpoint plus `Changed` for each eligible generated list. The singular name `entity` uses `entityChanged2` to preserve the generic field. Duplicate singular names in the included queries are rejected. The result type uses the GraphQL type name plus `Change`. If that name is already taken, a suffix starts at `2`. Use the actual generated names for permissions. In-place wrappers around the generated ID resolver must forward all four resolver arguments, including `info`. If the scoped read verifies the ID but cannot capture the authorized row, the server reports `ENTITY_CHANGE_ID_RESOLVER` to `onError` in phase `delivery` and suppresses that typed result.

Review permissions before enabling typed mode. Grant each field separately as above. The generic field receives `args.entityType`. Typed fields take **no arguments**. A wildcard rule like `args.entityType !== 'Payroll'` can allow `payrollChanged` because the missing argument is `undefined`. Use explicit grants with default deny, or check the actual `info.fieldName` as well. Aliases do not change this name. Under default deny, grant the result's `event` and `entity` fields as well.

The entity's existing permissions and field types still apply. A denied nullable `name` yields `name: null` and a field error on an otherwise visible row. The wrapper deliberately keeps `entity` nullable so a denied `name: String!` can propagate to `entity` while preserving the event. For example, an authorized update returns `{"data":{"serieChanged":{"event":"UPDATED","entity":null}}}` with an error at `["serieChanged","entity","name"]`. No ID survives that propagation. Skip the patch and refresh the scoped query with permitted fields. A missing or out-of-scope row produces no delivery at all.

Enforce field restrictions on the entity itself. The internal list query selects only `id` to check membership. A custom list wrapper that inspects the list's selection to decide which values to redact cannot see fields selected by the subscriber. Keep typed mode disabled if access depends on such a wrapper until you move those checks to field rules or field resolvers.

By default, the generated root is `Subscription`. If your domain already uses that name, Simfinity keeps the domain type and tries `RootSubscriptionType`, `RootSubscriptionType2` and so on until a name is free. Use the actual root name for permissions on each schema as shown above. Keep grants for a domain type named `Subscription` separate. The enum name `EntityChangeKind` is reserved when the feature is enabled.

## Authorization and visibility

Use the exact schema and authenticated context you would use to read the list. For example, with graphql-js the server can open a subscription as follows.

```javascript
import { parse, subscribe } from 'graphql';

const stream = await subscribe({
  schema,
  document: parse('subscription { serieChanged { event entity { id name } } }'),
  contextValue: { user },
});
if (stream.errors) throw stream.errors[0];
```

Before listening, Simfinity checks the selected subscription field and executes the generated list's authorization, middleware and `scope.find` with that same context. The check selects and sorts by `id` on page one with size one, so the root and ID path permissions apply even to an empty list and when the client omits `id`. The original generated field, auth plugin and readable, unmasked identity are required. Leave the sort and pagination intact.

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

Closing the source removes its listener, but GraphQL may still be resolving a relation. With graphql-ws, a pending result can arrive even after `await stream.return()`. Wrap the **final GraphQL result iterator** before giving it to the transport. Copy <a :href="retirableUrl" download="retirable.js">retirable.js</a> into the host. It marks the operation closed synchronously, discards results and rejections still pending in `next()`, and closes the source once.

```javascript
import { retirable } from './retirable.js';

// For one authenticated operation. Keep a separate handle for every operation.
const operation = retirable(stream);
// Give operation to the transport. On revocation or disconnect:
await operation.return();
```

In graphql-ws 6, return that wrapper from `onOperation`. For Yoga SSE, install it through `onSubscribeResult`. The host's `hold` function must register the wrapper for the authenticated operation, return it and remove the handle on completion. The <a :href="hostTestsUrl" download="retirable.test.js">loopback tests</a> in `examples/entity-changes/test/` exercise both hooks.

```javascript
// graphql-ws 6 server option. Version 5 passes (ctx, message, args, result).
function onOperation(ctx, id, payload, args, result) {
  if (result[Symbol.asyncIterator]) return hold(args.contextValue, retirable(result));
}

// Yoga plugin
const retirement = {
  onSubscribe({ args }) {
    return {
      onSubscribeResult({ result, setResult }) {
        if (result[Symbol.asyncIterator]) setResult(hold(args.contextValue, retirable(result)));
      },
    };
  },
};
```

On revocation, retire every affected wrapper before waiting for cleanup, for example `await Promise.all(operations.map(op => op.return()))`. The wrapper cannot interrupt a resolver or undo a result already handed to the transport. Bound resolver time, since completion may wait for the read. If the host queues or transforms results after pulling them, check that the operation is still active immediately before sending. Discard any unsent data for a retired operation. Bytes already sent cannot be recalled.

Keep the host's session invalidation and subscription registration coordinated so a grant revoked during setup cannot leave a stale listener. A native rule on the selected subscription field can check current session validity and compare `info.schema` with the active schema. Simfinity rechecks the rule after the asynchronous list lookup. Each pull and an independent 30-second timer while waiting recheck access. An independent denial ends the stream. A candidate outside the current scope produces no public error, result or disconnect.

Keep application loaders and caches fresh across deliveries. A generated reference uses the target's `get_by_id` scope and a collection uses its `find` scope. Selecting relations can issue their usual additional reads.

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
- Candidates share a route before authorization. A bulk write of visible rows or traffic outside the reader's scope can fill the buffer and cause later visible changes to be missed. A full buffer drops new candidates and reports `ENTITY_CHANGE_LIMIT` privately. It never signals or disconnects a client because of hidden activity. Limit simultaneous subscriptions and keep the independent client refresh.
- `onError(error, phase)` receives server-side failures during `publish`, `subscribe`, `delivery` or `cleanup`. By default only the phase is logged. Keep operational errors private. Publishing failures cannot change a committed response.
- UI invalidations are best effort. Messages can be lost, duplicated or reordered. A crash between commit and publication can lose a change. There is no atomic database-to-broker delivery, exactly-once guarantee, retry worker, outbox or durable business effect. Use an independently designed durable integration when a business operation requires one.
