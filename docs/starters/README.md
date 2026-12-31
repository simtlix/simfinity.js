# Simfinity {{version}} starters

Choose one starter for your application. Use Node.js 22.15.0 or newer.
`npm install` installs Simfinity {{version}} and its dependencies from npm.
The manifests override GraphQL Tools utilities to the patched `^12.0.1` range
until the Yoga dependency tree adopts it. Keep that override when copying these manifests.

Eligible types have exposed set mutations since 3.25.1. Both starters deny these writes
because they do not install a native authorization plugin. Before granting
access, review the row scope and field permissions. Set `extensions.updateMany`
to `false` on a type or field to exclude it. If upgrading from 3.25.0, migrate
the old schema option before removing it. See the breaking change guide at
https://simtlix.github.io/simfinity.js/resources/compatibility.html#upgrade-to-3-25-1

The starters leave asynchronous mutations and workers disabled. Before
enabling independent batches, configure native permissions and live owner
checks. For distributed execution, review the key and lease requirements at
https://simtlix.github.io/simfinity.js/guide/server-side-operations.html#run-independent-operations-across-servers

## MongoDB

From the extracted directory:

```sh
cd mongodb
npm install
export MONGODB_URI='mongodb://127.0.0.1:27017/series?replicaSet=rs0&directConnection=true'
npm start
```

MongoDB must be a replica set or sharded cluster for mutations. Open
http://127.0.0.1:4000/graphql. The example embeds seasons in each serie. Run
`npm run mcp` in another terminal to execute its generated read tool.

Full setup and GraphQL operations:
https://simtlix.github.io/simfinity.js/guide/getting-started.html

## PostgreSQL

From the extracted directory:

```sh
cd postgres
npm install
export DATABASE_URL='postgresql://postgres:simfinity@127.0.0.1:5432/series'
npm start
```

Use PostgreSQL 15, 16, or 18. Open http://127.0.0.1:4000/graphql. This starter
uses `createSQL` with `postgresPlugin` and creates the `series_api` schema, including the season-to-serie foreign key. The existing `createPostgres` facade remains available.
`SIMFINITY_SCHEMA_MODE=validate npm start` validates existing generated storage
without DDL. MCP is optional: install `@simtlix/simfinity-mcp@{{version}}`
only when needed; protocol transports also need `@modelcontextprotocol/sdk@^1.31.0`.

Full setup, GraphQL operations, storage rules and MCP integration:
https://simtlix.github.io/simfinity.js/guide/postgresql.html

## Release

Source, release notes, package archives and integrity manifest:
https://github.com/simtlix/simfinity.js/releases/tag/v{{version}}

The adapters share generated GraphQL operations, validation, authorization,
scopes, controllers and optional MCP. PostgreSQL uses UUID IDs, SQL constraints
and its own native Model/Session APIs. Choosing a backend is application setup;
this kit does not migrate data or switch a running application between engines.
