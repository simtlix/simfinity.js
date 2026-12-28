# Entity change transports

Use [Core NATS](#core-nats) with a MongoDB-only deployment or use
[PostgreSQL LISTEN/NOTIFY](#postgresql-listennotify) as the broker. Both
application-owned adapters implement the same entity change transport.
See [the two-process checks](#two-process-checks) to exercise the generated
GraphQL schema through either broker.

Configure each runtime before building its schema. Use the same application
namespace and schema revision on every participating process.

```javascript
runtime.configureEntityChanges({ namespace: 'inventory', revision: 'v1', transport });
const schema = runtime.createSchema(undefined, undefined, undefined, { entityChanges: 'typed' });
```

The adapters digest the route `[namespace, revision, typeName]` for safe
naming. All tenants of one entity type share a route. Restrict broker access
to trusted services because the internal JSON message includes a record ID.
Each node uses its own GraphQL authorization rules and the generated list's
`scope.find` with the original subscription context. Subscribers can select `itemChanged { event entity { id title } }` or use
`entityChanged(entityType: "Item")` for the event alone. Grant each root and
the selected output fields with the [auth plugin](../../docs/guide/entity-changes.md#configure-the-runtime).
The broker carries only the kind and ID. The two event kinds are
`CREATED` and `UPDATED`. A state transition counts as an update.
[Physical deletes](../../docs/guide/entity-changes.md#why-deletes-have-no-event)
publish nothing, even for administrators. The removed row can no longer be
checked through the subscriber's query.

The host owns authentication and the lifetime of each subscription. Cancel
affected streams with `await stream.return()` when the identity, role, scope
or schema changes. Open a new subscription with the current authenticated
context and schema. Retire old streams on every node during a revision change.

Delivery is best effort. Publication starts after commit. A broken listener
ends the affected streams. The adapters discard malformed JSON without
interrupting subscribers. Refetch the authorized view through generated queries
after subscribing or reconnecting. Also refetch independently to catch missed
events, deletions and rows that have left the authorized view.

## Core NATS

Use [nats-transport.js](./nats-transport.js) with the official Node client.
Each API process owns a connection. Keep echo enabled for subscribers on
the writing process. [Core NATS](https://docs.nats.io/learn/core-nats/)
delivers to every plain subscription on the exact subject. A queue group
would distribute work among nodes and miss connected clients.

```javascript
import { connect } from '@nats-io/transport-node';
import { createNatsTransport } from './nats-transport.js';

const connection = await connect({
  servers: process.env.SIMFINITY_NATS_URL,
  reconnect: false,
});
const transport = createNatsTransport(connection);
```

The adapter flushes after subscribing and publishing. A flush waits for a
broker round trip. It provides no recipient acknowledgment or replay.
Monitor `connection.status()` for asynchronous server errors. Disabling
transparent reconnect makes a delivery gap end the subscription. Supply a
fresh connection and transport before accepting new subscriptions as shown
in the [test process](./test/nats-node.js). On shutdown, cancel subscriptions
and call `await connection.close()`.

## PostgreSQL LISTEN/NOTIFY

Point [postgres-transport.js](./postgres-transport.js) at the same trusted
PostgreSQL database on every API process. The adapter can work independently
of the entity storage engine.

Copy the module into a Node application that uses `pg` 8. Give the transport a
dedicated pool with session affinity. Leave spare connections for publishing.
For example, this setup allows eight simultaneous routes per process.

```javascript
import pg from 'pg';
import { createPostgresTransport } from './postgres-transport.js';

const pool = new pg.Pool({
  connectionString: process.env.NOTIFICATION_DATABASE_URL,
  max: 12,
  connectionTimeoutMillis: 3000,
  query_timeout: 5000,
});
pool.on('error', (error) => console.error('Idle notification connection failed', error));
const transport = createPostgresTransport(pool, 8);
```

Each active route shares one listener connection within its process. The last cancellation
discards that connection. Close all subscriptions before calling `await pool.end()`.

Other database users can listen and send notifications. PostgreSQL's payload
limit and connection capacity apply. Choose a different fanout transport
for deployments with many distinct active routes.

## Two-process checks

[The fixture](../../tests/fixtures/entity-changes-node.js) shows the runtime,
policy and GraphQL setup. [The integration test](../../tests/integration/entity-changes-fanout.test.js)
starts two Node processes. Use disposable services only. The test creates
and drops isolated schemas and databases. Run these commands from the
repository root after installing the workspace dependencies with Node 24.

For the MongoDB and NATS case, set `SIMFINITY_MONGODB_URI` to a replica-set
database and `SIMFINITY_NATS_URL` to a Core NATS server such as
`nats://127.0.0.1:4222`. This path needs no PostgreSQL service. The private
example installs its own NATS client (Node 22+) using a separate lockfile.

```sh
npm ci --prefix examples/entity-changes
npm audit --prefix examples/entity-changes
npm test -- tests/integration/entity-changes-fanout.test.js -t NATS
```

For PostgreSQL notifications set `SIMFINITY_POSTGRES_URI`. Add
`SIMFINITY_MONGODB_URI` to exercise both persistence engines. These checks
use workspace dependencies alone.

```sh
npm test -- tests/integration/entity-changes-fanout.test.js tests/integration/entity-changes-postgres-transport.test.js
```
