# Asynchronous native mutations implementation plan

> Execute with TDD and independent review of the shared and engine boundaries.

**Goal.** [#255](https://github.com/simtlix/simfinity.js/issues/255) lets a caller release its HTTP connection while a generated operation or native transaction runs.

**Design.** Add `asyncMutations: { namespace, ownerKey(context), context(ownerKey) }` to the fourth schema argument. An explicit sibling such as `updateitemAsync` has the existing arguments and returns a handle. Only the same process starts the work. The host supplies a stable, opaque key from authenticated state at submission and polling. A fresh execution context must resolve to the same key. Require native auth for the async root, its original root and the status query. Persist only a bounded receipt including the exact owner key, never mutation arguments, documents, credentials or raw failures. A transaction counts top-level operations and has a single commit.

**Constraints.** GraphQL 16, Node 18.18+ library, no new dependencies, independent engines. Only the accepting server schedules an execution. No replay. Pending stays pending even when the accepting process disappears. A running record without a matching local execution has unknown outcome. A committed success supersedes that observation.

## Tasks and review focus

- [x] In `tests/integration/mutation-jobs-mongodb.test.js and tests/integration/postgres-mutation-jobs.test.js` or corresponding engine suites, prove missing persistence, wrong owner, stale status and rollback before adding `adapter.mutationJobs(models)`. Implement create, scoped get and compare-and-replace in Mongo and SQL with PostgreSQL DDL. Verify a success written through the supplied session rolls back with it.
- [x] In `tests/async-mutations.test.js` fail first on absent roots. Test revoked authority, lookup with a different owner key, stale version, transaction rollback and redaction. In `packages/core/src/{runtime,async-mutations}.js` and auth, capture only coerced inputs, run the original native resolver and record SUCCEEDED inside its transaction. Check original root and transaction entry grants under the fresh context.
- [x] Exercise real MongoDB and PostgreSQL in `tests/integration/async-mutation*.test.js`. Kill the child before commit and just after commit. Verify durable counts, no replay, post-commit hooks and unchanged sync schemas. Run `npm test -- async-mutation mutation-jobs` with disposable URIs.
- [x] Update core types, README and the server guide. Run lint, package checks, docs and both engine suites. Commit the reviewed #255 boundary locally.

## Review follow-up

- [x] Reproduce cross-process polling, loss of the HTTP response, safe domain errors, missing-delete counts, scoped result IDs and generated MCP exposure.
- [x] Deduplicate an optional UUIDv4 within the namespace and owner key through the existing unique receipt key. Persist a request fingerprint and keep the submission key and payload out of storage. Check current native list grants for each selected ID. Keep worker-free execution with an optional per-schema limit and activity count.
