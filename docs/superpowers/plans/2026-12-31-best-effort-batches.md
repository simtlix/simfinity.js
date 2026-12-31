# Independent native batch commits implementation plan

**Goal:** Support ordered, independent operations in a single optional asynchronous submission and expose confirmed progress with safe per-operation outcomes.

**Architecture:** Use the existing transaction resolver for each operation and the existing job store for the bounded receipt. Authorize the full submission and the actual single-operation transaction under fresh authority. Commit the new receipt and business write together.

**Tech stack:** Node.js 24, GraphQL 16, Vitest, MongoDB replica set and PostgreSQL.

**Spec:** The contract below extends [native job execution](../../guide/server-side-operations.md). Existing atomic requests keep their semantics and request fingerprints.

## Global constraints

- Require both server configuration `asyncMutations.bestEffort: true` and an explicit `bestEffort: true` on the generated asynchronous transaction. No change to synchronous operations.
- Reject cross-operation references and excessive counts before scheduling. Reuse native inputs, limits, permissions, scopes, retries, hooks and commit boundaries.
- Keep the ordered prefix on the existing owner-bound receipt. No additional table, executor, replay, business identity or payload storage.
- In this mode, expose processed and committed counts, ordered indexed results, public failure codes, and authorized IDs and managed versions from the write. Distinguish SUCCEEDED, PARTIAL, FAILED and uncertain work.

## Review focus

- An application may authorize only a paired, atomic transaction.
- A later write or a post-write hook may change the apparent version.
- A lost commit acknowledgement must not allow a failure to overwrite a success.
- A crash may occur immediately before or after the second commit.
- Permissions may change between operations and before a poll.

### Task 1. Admission and settlement

- [x] Exercise opting in, limits, references, key reuse, grant changes and progress in `tests/async-mutations.test.js`. Run `npm test -- async-mutation` and observe the missing option.
- [x] Extract shared preflight in `packages/core/src/runtime.js`. Reuse the generated root from `packages/core/src/async-mutations.js` for singleton transactions. Condition receipt replacement on the run and previous position.
- [x] Test the real stores in `tests/integration/async-best-effort-faults.test.js` and `tests/integration/async-mutation-crash.test.js`. Run the focused suites with disposable databases, then commit passing changes.

### Task 2. Authorized receipt and adoption

- [x] Exercise stale versions, controller failures, callbacks, scope and grants in `tests/integration/async-mutations.test.js`. Require exact write-time versions after a later edit.
- [x] Capture the original ID before post hooks and the final managed revision after them and protect each selected value in `packages/core/src/mutation-results.js`. Update core declarations and check descriptor, client and MCP behavior.
- [x] Update the README, server guide, compatibility notes and tests. Validate lint, full physical suite, packed consumers and VitePress. Record local review and draft the issue, PR and release notes before any remote work.
