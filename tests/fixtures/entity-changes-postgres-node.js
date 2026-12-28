import pg from 'pg';
import { createPostgres } from '@simtlix/simfinity-postgres';
import { createPostgresTransport } from '../../examples/entity-changes/postgres-transport.js';
import { serveNode } from './entity-changes-node.js';

serveNode((dbName, engine) => {
  const connectionString = process.env.SIMFINITY_POSTGRES_URI;
  const db = engine === 'postgres' ? new pg.Pool({ connectionString }) : null;
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 3000 });
  const errors = [];
  let client;
  // The read-only second node only acquires its LISTEN connection.
  pool.on('acquire', (connection) => { client = connection; });
  pool.on('error', (error) => errors.push(error.message));
  return {
    broker: {
      transport: createPostgresTransport(pool),
      errors,
      listeners: () => pool.totalCount - pool.idleCount,
      async malformed() {
        const { rows: [route] } = await client.query('SELECT pg_listening_channels() AS channel');
        await client.query('SELECT pg_notify($1, $2)', [route.channel, '{']);
      },
      disconnect: () => client.end(),
      close: () => pool.end(),
    },
    sql: db && {
      runtime: createPostgres({ pool: db, schema: dbName }),
      async close(drop) {
        if (drop) await db.query(`DROP SCHEMA IF EXISTS "${dbName}" CASCADE`);
        await db.end();
      },
    },
  };
});
