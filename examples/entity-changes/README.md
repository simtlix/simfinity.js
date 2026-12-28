# Entity changes over PostgreSQL LISTEN/NOTIFY

[postgres-transport.js](./postgres-transport.js) is an application-owned transport
for the generated `entityChanged` subscription. The same adapter works with
MongoDB or PostgreSQL entity storage. Each API process opens its own listeners
against the **same trusted PostgreSQL database**. Every listening process gets
the notification, including the sender when it has local subscribers.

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

Pass `transport` to `configureEntityChanges` on each runtime. Use consistent
namespace, revision and trusted partition rules across nodes. Each active
route shares one listener connection within its process. The last cancellation
discards that connection. Close all subscriptions before calling `await pool.end()`.

The channel name encodes a digest of the route to fit PostgreSQL identifiers.
Treat database access as privileged. Other database users can listen and send
notifications, and the internal JSON message includes the record ID and kind.
PostgreSQL's payload limit and connection capacity apply. Choose a different
fanout transport for deployments with many distinct active routes.

Publication uses an independent statement after the entity commit. Delivery
is best effort. A failed connection ends the affected streams. Resubscribe
and refetch the authorized view through generated queries after reconnecting.

[The fixture](../../tests/fixtures/entity-changes-node.js) shows the runtime,
policy and GraphQL setup. To run [the two-process test](../../tests/integration/entity-changes-fanout.test.js)
from the repository root, set `SIMFINITY_POSTGRES_URI` and `SIMFINITY_MONGODB_URI`
to disposable PostgreSQL and MongoDB replica-set databases. The test creates
and drops isolated schemas and databases.

```sh
npm test -- tests/integration/entity-changes-fanout.test.js
```
