# Scoped set update implementation plan

> Execute after #255 with TDD and independent review of each compiler and authorization boundary.

**Goal.** [#256](https://github.com/simtlix/simfinity.js/issues/256) sets eligible scalar fields on matching records in one atomic database command.

**Revised contract after 3.25.0.** The [migration guide](../../resources/compatibility.md#unreleased-set-updates) supersedes the original map below. Use type and field exclusions, the existing list scope, optional additional constraints under `scope.update_many` and exact grants for each generated root. Preserve single-statement writes and the lifecycle constraints.

**Design shipped in 3.25.0.** A per-schema type allowlist names writable fields and requires a trusted write policy. Compose a validated native filter group with independent server predicates under AND. Each policy must be expressible at write time. Deny relations, non-compilable checks and per-record lifecycles. A controller may only participate via a deliberately defined set contract that preserves its obligations. A first use case is a plain company description change within an editable workspace. Existing per-row version receipts, relationship checks, state transitions and external effects remain on ordinary mutations.

**Constraints.** MongoDB replica set and PostgreSQL 15+, GraphQL 16, Node 18.18+. Reuse the native session, auth and #255. No ID enumeration. No per-record publication or global cross-scope hints. One trusted batch callback after commit supports safe invalidation.

## Tasks and review focus

- [x] Add failing physical adapter tests under `tests/integration/` for `updateMany(model, gqltype, args, patch, session, { versioned })`. Implement a single guarded update in Mongo and the SQL planner / PostgreSQL compiler. Prove no-op counts, exhaustion rollback, stale ordinary writers and command shape.
- [x] Add denied root, patch, filter and unrestricted OR cases in `tests/update-many.test.js`. Build the typed patch from update inputs in `packages/core/src/update-many.js`. Reject unknown paths, unsafe operators, empty groups, untrusted workspace fields and hooks without set semantics. Validate before storage and preserve trusted audit values.
- [x] Exercise sync and async GraphQL in `tests/integration/update-many.test.js` with a large real set, restrictive scope, concurrent change and post-commit invalidation. Run `npm test -- update-many` with disposable URIs. Check the single statement and zero forbidden writes.
- [x] Update declarations, README, public guides and compatibility notes. Run lint, full database and package tests, host examples and docs. Commit the reviewed #256 boundary separately without publishing.
