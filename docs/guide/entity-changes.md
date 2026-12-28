# Entity change subscriptions

Use this opt-in feature to refresh a small, authorized list when a Simfinity write commits on any API node. MongoDB and PostgreSQL use the same GraphQL contract. Clients select one registered GraphQL type by its exact name.

```graphql
subscription RefreshSeries {
  entityChanged(entityType: "Serie")
}
```

A successful delivery contains only an enum value, for example
`{"data":{"entityChanged":"UPDATED"}}`. Treat all three values as instructions to invalidate the view. Run your usual generated queries with the current credentials to replace the list, refresh counts and discard inaccessible selections. Refetch on initial connection and after **every** reconnect, including a clean completion. Clear sensitive cached data immediately if access is lost. There is no replay.

```graphql
enum EntityChangeKind { CREATED UPDATED DELETED }

type Subscription {
  entityChanged(entityType: String!): EntityChangeKind!
}
```

## Configure the runtime

Use the same runtime as the writes. The example assumes you have already registered `Serie` with endpoints `serie` and `series`, a queryable `id: ID` and an immutable, server-assigned `tenantId`. Its [find scope](./query-scope) must restrict the list to the current reader's tenant and any other applicable visibility conditions. Use your existing write permissions and ownership rules to protect the partition key.

```javascript
// runtime can be the MongoDB facade or an instance returned by createPostgres().
runtime.configureEntityChanges({
  namespace: 'series-production',
  revision: deployedRevision,
  transport,
  partition: ({ record }) => record.tenantId,
  async refresh(openingContext, entityType) {
    const user = await identities.lookupActiveUser(openingContext.sessionId);
    if (!user || !user.canWatch(entityType)) return null;
    return {
      subject: user.id,
      partition: user.tenantId,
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
  ...permissions,
  Subscription: { entityChanged: auth.requireAuth() },
});

// For graphql-js. In Yoga, install the plugin through plugins instead.
plugin.onSchemaChange({ schema });
```

Here `auth` is the facade's auth export, `permissions` is the existing map, and the identity, deployment and schema lookups belong to the host. Keep normal database initialization and serve the **exact** schema using a GraphQL server with subscription support. In graphql-js use `subscribe({ schema, document, contextValue })`. Cancel the iterator with `return()` when the client goes away, including if the first result has yet to arrive.

Call `configureEntityChanges` once at startup on each runtime. This enables publication for lifecycle writes, including helpers, even on nodes that only write. The boolean `createSchema` flag separately exposes the subscription on that schema. Omitting both preserves existing behavior. Core, SQL and the database packages export the shared types `EntityChangeOptions`, `EntityChangeTransport` and `EntityChangeKind`.

## Authorization and visibility

- `partition({ entityType, record, context })` runs synchronously on the server. Return the trusted partition or `null` to skip the write. A deleted record contributes its pre-deletion data. Use a stable partition for a record's lifetime. Moving it across partitions requires a separate resync of the old view. The client never supplies a broker subject, ID or tenant.
- `refresh` uses the opening context only as a handle to **current** identity and policy state. Return a fresh query context or deny with `null`. Change `scopeKey` whenever the reader's effective grants or scope inputs change, including a switch of workspace or role. Use an authoritative grant revision or a stable encoding of the relevant values. Never reuse a captured user object as proof of authorization.
- Use a deployment-wide `revision` for the schema and policy definitions. Fetch its current value from an authoritative source on every refresh. Also return the exact active local `schema` object for the reader. A stale node, old schema, copy or replaced [schema variant](./schema#original-schema-families) cannot deliver on the new schema's behalf. Install the auth plugin on each newly issued original. Publish each revision with the same configuration on all nodes, then reconnect and refetch. Types come from the generated list fields in that schema.
- Before a broker listener opens, Simfinity checks `Subscription.entityChanged` and executes the actual generated list selecting only `id`, sorted by `id`. The native `RootQueryType` permission, field and path rules, middleware and `scope.find` run. This requires a readable, sortable, unmasked generated identity even for an empty list. Rules dependent on a parent cannot authorize a sort path. A custom query, view, excluded list or missing plugin cannot stand in for the generated list. Keep the ordinary list scope at least as restrictive as the intended subscription audience. A separate `get_by_id` scope only governs by-ID queries.
- A subscription grants awareness of changes to **visible entities**, including changes only to protected fields. No field names, IDs, counts, timestamps, values or record versions are sent. Deny the subscription if even awareness of such a change is sensitive. Enforce field permissions again in the client's ordinary queries.
- Before delivery the server refreshes access, reruns the authorized list and checks identity, grants, schema, revision and the subscription rule again after the read. A currently visible create or update can invalidate the view. A deletion must concern a previously visible ID that has disappeared. An update that removes a previously visible row can invalidate once as `UPDATED`. Each invalidation replaces the entire remembered membership. An unseen row outside the scope produces no result. If a row leaves the view without a matching signal, the server forgets it and ends the stream on an independent check for a safe resync. Intermediate signals can disappear as later writes change the view.
- Errors deny access. A pending reader checks independently on each pull and every 30 seconds while waiting. A denied check triggered by broker traffic suppresses delivery. Only independent checks terminate for failed authorization, so a hidden write cannot cause an immediate revocation message. Changing the subject, grants, partition, schema or revision requires a fresh subscription. The server cannot invalidate an idle client's local cache on its own.

## Transport contract

Inject a server-side adapter with two methods. The [runnable reference](https://github.com/simtlix/simfinity.js/tree/master/examples/entity-changes) uses PostgreSQL LISTEN/NOTIFY as an independent transport with either persistence engine. Broker SDKs stay outside the runtime.

| Method | Contract |
| --- | --- |
| `publish(route, { kind, id })` | Broadcast the internal candidate to **every** listening node, including the publisher. Return void or a promise. Throw or reject on failure. |
| `subscribe(route, receive, fail)` | Register an exact-route listener. Return a cleanup function, or a promise for it once ready. Call `receive(candidate)` for each message and `fail(error)` on loss. Cleanup may be asynchronous. Release partial resources before rejecting setup. |

The route encodes `[namespace, revision, partition, entityType]` as JSON. Treat it as an opaque string. Map it safely to an exact subject in the adapter. Protect the broker from untrusted readers and writers because it carries internal IDs. Namespace environments separately. The namespace, revision, partition, subject, scope key and serialized IDs are nonblank strings of at most 256 characters.

For NATS use ordinary subscriptions. For RabbitMQ, including Amazon MQ, use a fanout exchange with an independent binding per listening node. For SNS/SQS use independent subscriptions and queues per recipient node. A single shared work queue or queue group would send each change to only one node. Provision resources, set I/O deadlines, bound connections and close the transport in the host. Only the PostgreSQL example is exercised here.

## Commit boundary, cost and limits

| Confirmed operation | Internal signal |
| --- | --- |
| Save, including initial state assignment | `CREATED` |
| Update or successful state transition | `UPDATED` |
| Delete that removed a record | `DELETED` |

The existing [after-commit lifecycle](./controllers#after-commit-callbacks) captures each operation, including nested entities. A transition uses only the transition callback path. Only the confirmed outer attempt publishes. A failed attempt, rollback, unconfirmed commit or externally owned native session emits nothing. Direct driver writes and embedded values have no independent lifecycle. No controller boilerplate or application-managed database transaction is needed.

The mutation pays for snapshotting and synchronous partition selection. It does not await broker I/O or listeners. Keep transport entry points and error reporting nonblocking. Delivery latency includes broker transit, identity refreshes and the generated read. Expect a list read at opening, on pull, at idle checks and for arriving candidates. Several pending candidates can share one check for a single result. The cost scales with the number of listeners and the size of each authorized view.

- The complete view must fit in fewer than `min(maxPageSize, 1000)` rows, 999 by default. A full page is ambiguous and fails closed. Never truncate or rewrite pagination in list middleware or scopes. The server remembers IDs only for that bounded view.
- Each subscription buffers up to 32 unverified candidates. Each runtime allows up to 64 outstanding publications. Excess work is dropped and reported. A slow client cannot cause unbounded buffering or receive a previously authorized result after revocation. Limit simultaneous subscriptions at the host.
- `onError(error, phase)` receives server-side failures during `publish`, `subscribe`, `delivery` or `cleanup`. By default only the phase is logged. Keep operational errors private. Publishing failures cannot change a committed response.
- UI invalidations are best effort. Messages can be lost, duplicated or reordered. A crash between commit and publication can lose a change. There is no atomic database-to-broker delivery, exactly-once guarantee, retry worker, outbox or durable business effect. Use an independently designed durable integration when a business operation requires one.
