---
title: Server-side operations
description: Read and write data from jobs, workers, webhooks, internal commands and seed scripts through nested mutations, controllers, in-process GraphQL, custom mutations and native models.
---

# Server-side operations

The generated GraphQL schema is Simfinity's interface to your data. It is the same on MongoDB and PostgreSQL, and its operations run your middleware, query scopes, validators, controllers and transactions. Server code that does not answer a client request, such as a scheduled job, a queue worker, a webhook handler, an internal command or a seed script, should reach the data through the same paths. This guide shows which path fits which task and what each one runs. For approaches that look convenient and cause trouble later, see [usage anti-patterns](./anti-patterns).

Examples use the selected runtime from [database setup](./databases#runtime-setup-for-shared-examples). After `createSchema()`, PostgreSQL also requires awaited storage initialization before operations are served.

## Choose the path

- A record and the child records that change with it, such as an order and its lines: one [generated mutation with nested collection writes](#write-a-parent-and-its-children-together).
- Writes that must accompany an entity change, such as audit rows, outbox events, counters or derived totals: [controller hooks](#work-inside-the-transaction-with-controllers) that use the session they receive.
- Best-effort external notifications after an entity commits: [after-commit callbacks](./controllers#after-commit-callbacks). Keep a transactional outbox and worker when delivery must survive a process failure.
- A job, worker or webhook that reads data or runs an existing generated operation: [execute the generated schema in-process](#execute-the-generated-schema-in-process).
- A read that generated filters, scopes and aggregates cannot express, for clients and server code alike: a [virtual field](./queries#virtual-fields) on the type it belongs to, read through the generated queries.
- A frequent list read with a fixed predicate and typed params, shared by web, MCP and in-process callers: a [named view](./queries#named-views).
- A read whose result is not a stored record, such as a price preview, data from another service, a permission evaluation or an export: a [custom query](./queries#custom-queries), registered with `registerCustomQuery()`. Its callback opens its own transaction when it needs one.
- One command that creates several records, of one type or several, in a single transaction: a [custom mutation with `saveObject()`](#create-several-records-in-one-custom-mutation).
- Since 3.16.0, updating, deleting or running a state action on a record with its validators, controller hooks, nested writes and version checks, from a job, a hook or a custom mutation: [`updateObject()`, `deleteObject()` and `transitionObject()`](#update-delete-and-transition-from-code).
- Since 3.16.0, a client or an agent that sends several generated writes, of several types, that must commit together: the opt-in [transaction mutation](./mutations#run-several-mutations-in-one-transaction), which server code can also execute [in-process](#execute-the-generated-schema-in-process).
- Since 3.25.0, one uniform scalar change within a write scope can [update a matching set](#update-a-matching-set). For a handle and a persistent receipt, use [asynchronous native mutations](#asynchronous-native-mutations).
- Conditional updates, counters, upserts, leases, bulk changes and infrastructure rows without a business lifecycle: the [native model with the session](#use-the-native-model-for-atomic-operations).

## Asynchronous native mutations

Available since 3.25.0 ([#255](https://github.com/simtlix/simfinity.js/issues/255)). Use the fourth argument when building the schema at server startup. Both database facades use the same option.

```js
let active = 0;
const schema = api.createSchema(null, null, null, {
  transaction: { types: [Serie] },
  asyncMutations: {
    namespace: 'catalog-v1',
    ownerKey: context => context.principal.key,
    context: key => loadAuthorizedContext(key),
    dispose: context => context.close(),
    maxActive: 8,
    onActiveChange: count => { active = count; },
    onError: summary => logger.warn(summary),
  },
});
```

The host defines who owns a receipt. In this example the host authenticates the caller and sets `context.principal.key`. A single account ID can work when it uniquely identifies the owner. If the same account acts in separate partitions, use a distinct stable key for each membership. Simfinity treats the key as opaque and requires no particular fields on the context. Keep keys unique within the namespace and never reassign one to a different owner. Give incompatible applications or schemas separate namespaces.

Both `namespace` and the value returned by `ownerKey(context)` must be strings of at most 128 UTF-16 code units, nonempty after trimming, with no NUL or unpaired surrogate. Simfinity persists the owner key verbatim and compares it exactly, including case and whitespace. Derive it only from trusted server state. Never use a token, credential or client-supplied field. Keep credentials out of mutation arguments too.

Both callbacks can be asynchronous. At submission and on every poll, `ownerKey(context)` must identify the currently authorized owner or throw. At execution, the host's `loadAuthorizedContext(key)` must check account status, membership and current grants, then return a fresh context or throw on denial. Simfinity verifies that `ownerKey` on that context returns the same key before running the mutation. Import the runtime at server startup outside request-local storage.

Install the native [authorization plugin](./authorization) on each original schema. Grant the async root, the original mutation root, `RootQueryType.mutationJob`, `MutationJobHandle.jobId` and the allowed `MutationJob` and `MutationJobResult` fields. The submission checks the async root. Execution checks it again and checks the original root with the fresh identity. Transactions also check each entry as usual. Rules see the operation's own coerced arguments and a single synthetic operation selecting only `__typename` during execution. Rules that require a client result selection must explicitly support this case. Keep business authorization in the native grants and lifecycle. HTTP-only checks and additional wrappers around synchronous resolvers cannot enforce the execution policy.

### Submit and recover a handle

```graphql
mutation Start($key: ID!) {
  addserieAsync(input: { name: "Pilot" }, idempotencyKey: $key) { jobId }
}
query Progress($id: ID!) {
  mutationJob(jobId: $id) {
    jobId operation status total committed errorCode operationIndex
    createdAt finishedAt
    results { operationIndex operation id }
  }
}
```

Append `Async` to a generated add, update, delete, state action, set update or transaction root, including a custom transaction name. For example, `transactionAsync(operations: [{addserie: {name: "Pilot"}}]) { jobId }` submits one atomic transaction. Empty async transactions are rejected. Registered custom operations are excluded. Reserve the generated field names, `MutationJobHandle`, `MutationJobStatus`, `MutationJob` and `MutationJobResult`. Omitting the option leaves the schema unchanged. The [descriptor](../reference/client-descriptor) identifies each sibling's source. Since 3.27.0, the [JavaScript helpers](./client#native-jobs-and-set-updates) and [opt-in MCP tools](./mcp#native-jobs-and-set-updates) use the same resolvers.

The original arguments keep their types. The extra `idempotencyKey: ID` is optional. Generate a UUIDv4 with `crypto.randomUUID()` once per logical action and keep it until you receive the handle. If the HTTP response gets lost, resubmit the **same** operation and variables with that key. Omitting it creates an independent job every time. Explicit null and malformed keys fail with `INVALID_INPUT`.

- A unique insert claims the submission key within the namespace and owner key. Concurrent requests and retries return the same job ID while the receipt exists. By default, the accepting server alone schedules the work. If the insert reply is lost, that server continues only after verifying its own pending receipt, including the execution ID. A retry that finds an existing receipt recovers the handle without scheduling it again.
- Reusing a submission key for another source operation or different coerced input returns `IDEMPOTENCY_CONFLICT`. Input object order and response selections do not matter. List order and omitted versus null values do. Use stable plain-data scalar values. The store retains the owner key, a derived identifier and a request fingerprint. Local execution keeps the input and submission key in memory only. [Distributed batches](#run-independent-operations-across-servers) store the request encrypted. Neither mode stores the HTTP request, context or raw exceptions.
- A retry still requires current submission permission. Polling requires a current authenticated owner and field grants. An unknown ID or another owner's ID returns null. A new key after a timeout can duplicate the business operation. Reconcile before starting a new action.

### Commit independent operations

**Since 3.26.0.** Use this mode for an import where accepting the first row is useful even when the next row fails. Keep the default atomic transaction for dependent steps such as a debit and a credit. For one uniform patch by filter, consider a [set update](#update-a-matching-set) instead.

Enable `bestEffort` inside the server's `asyncMutations` options. It requires a configured transaction. Review the grants for each participating operation before enabling it. Here `Serie` is a registered [optimistically protected type](./concurrency) with a writable `name`.

```js
const schema = api.createSchema(null, null, null, {
  transaction: { types: [Serie] },
  asyncMutations: {
    namespace: 'catalog-import-v1',
    bestEffort: true,
    ownerKey: context => context.principal.key,
    context: key => loadAuthorizedContext(key),
  },
});
```

Install the native authorization plugin as above. Only the generated asynchronous transaction accepts `bestEffort: Boolean! = false`. A renamed transaction such as `importSeries` exposes the option on `importSeriesAsync`. Synchronous transactions stay atomic. Omission and explicit false have the same meaning and the same request fingerprint as before. Changing the mode with the same submission key raises `IDEMPOTENCY_CONFLICT`.

```graphql
mutation Import($key: ID!, $id: ID!, $revision: RecordVersion!) {
  transactionAsync(bestEffort: true, idempotencyKey: $key, operations: [
    { addserie: { name: "First" } }
    { updateserie: { id: $id, version: $revision, name: "Revised" } }
    { addserie: { name: "Last" } }
  ]) { jobId }
}
query ImportProgress($job: ID!) {
  mutationJob(jobId: $job) {
    status total processed committed errorCode
    results { operationIndex operation committed errorCode id version }
  }
}
```

If the update fails with a visible version conflict and both inserts succeed, the final status is `PARTIAL`, with `total: 3`, `processed: 3` and `committed: 2`. Entries 0 and 2 have the new IDs and version 1 when visible. Entry 1 has `committed: false`, `errorCode: "VERSION_CONFLICT"`, and null ID and version.

The remaining rules in this section describe sequential execution. [Distributed batches](#run-independent-operations-across-servers) also check the same permissions and limits, but completion can arrive out of order.

**Admission and execution**

- GraphQL validates the entire request. The server checks the whole operation and nested input counts and rejects references to other entries such as `$0` before accepting work. The usual `$$` escape still works in ID positions. Keep batches bounded. The default top-level limit is 100.
- One accepting process runs entries sequentially. Each entry rebuilds and checks its owner's authority. The async grant sees the original batch and mode. The synchronous transaction grant sees only the current operation. Each generated operation runs its usual grants, middleware, validators, controllers, state changes and concurrency checks. Keep application write ownership checks in place.
- Each operation and its nested changes share one transaction. A failure rolls back just that transaction. A retryable abort retries just that operation. Nested changes added at runtime consume that transaction's budget. Committed callbacks and change events follow each successful commit. Later entries observe earlier commits and can also observe concurrent edits.
- Grant read access to each receipt field explicitly. A protected non-delete result uses a point read in the same session after the hooks finish, so the stored version includes any further edits in that transaction. At poll time each selected ID or version requires a current scoped list lookup with entity ID access. Version also requires entity version access. A later edit cannot change the stored revision. An inaccessible or missing record returns null. The version field exists only on enabled schemas with managed versions. Unprotected records and deletes have no managed revision.

**Progress and recovery**

| Field | Meaning for independent operations |
| --- | --- |
| `processed` | Length of the confirmed prefix of `results`, including failures. Zero before the first outcome. Null for an atomic submission. |
| `committed` | Count of confirmed record writes. A successful delete has a null ID. A missing delete is processed with `committed: false` and no error. |
| `results` | One entry per settled top-level operation in original order. Use the zero-based index to match a row. Check the entry's error code for a refusal. A claim failure can instead set the job's error code before any row starts. |
| `status` | `SUCCEEDED` when all entries finished without errors, `PARTIAL` for mixed outcomes and `FAILED` when all failed or the server failed to claim the job. `RUNNING` and `UNKNOWN` show only the confirmed prefix. |

The successful outcome and its business changes commit together. A failure advances the receipt only if it still points to that operation. A lost commit reply cannot erase the confirmed prefix. If the server cannot establish the next outcome it stops and reports a persistence alert. A restart never replays the unconfirmed suffix. Another process may still be executing a job shown as `UNKNOWN`. Reconcile with authoritative reads before deciding whether to submit anything again. A new key represents a new action. There is no automatic resume, cancellation or failed-only retry.

Use compatible schemas and options on every node reading the same namespace. Upgrade all readers first or use a fresh namespace. The existing store replaces the bounded receipt at each step. Custom adapters must compare the full run and expected status token, including intermediate `RUNNING:<processed>` values, and persist the successful replacement in the supplied session. MongoDB and PostgreSQL need no additional collection or table for this mode.

### Run independent operations across servers

**Since 3.26.0.** Choose this additional host option only for independent operations that may run concurrently and finish in any order. Each participating server uses the same database, original schema, namespace, revision and secret. One server can both accept and execute jobs. Adding servers requires no assignment service.

```js
// Read the same dedicated, randomly generated 32 bytes on each server.
// Load them from protected server configuration. Keep them out of source code.
const schema = api.createSchema(null, null, null, {
  transaction: { types: [Serie] },
  asyncMutations: {
    namespace: 'catalog-import-distributed',
    ownerKey: context => context.principal.key,
    context: key => loadAuthorizedContext(key),
    bestEffort: true,
    distributed: { revision: 'catalog-import-v1', key: batchEncryptionKey },
  },
});

// After database initialization and native authorization on this schema
const stop = api.startMutationWorker(schema, { pollMs: 500, leaseMs: 60000 });

// In the host's shutdown handler, before closing the database
async function stopImports() {
  await stop();
}
```

Use the same [GraphQL submission and progress query](#commit-independent-operations). Only requests explicitly setting `bestEffort: true` use distributed execution on this schema. Synchronous operations, atomic batches and individual asynchronous mutations retain their behavior. Keep dependent writes together in one atomic transaction. An independent entry can include its own nested writes. Two entries editing the same record can race, so use protected versions and handle conflicts.

**Admission and authority**

- Admission commits one parent and one pending row per operation together in the existing job store. The server returns a handle after admission. An accepting process can exit without losing the pending work. If no worker is running, the work waits in the database.
- The parent stores the operation input, original positions and optional submission key in an authenticated, encrypted envelope. The serialized request is limited to 4 MiB before encryption and the normal operation limits still apply. Use simple scalar data, dates and big integers. The envelope uses Node's V8 serialization and AES-256-GCM. Keep the Node runtime compatible across the fleet. Database metadata includes the namespace, non-secret owner key, operation, timestamps and receipt identities. Never put credentials, bearer tokens, session data or a serialized context in the batch or owner key. Protect the database, backup copies and the key separately.
- The owner key is the opaque lookup descriptor. Load live authority from it for **each** operation, including reclaimed ones. The runtime checks that the key still matches. Both transaction grants and the individual operation run again with current policies. Keep write ownership checks in native controllers. On polling, record IDs and protected versions still require current list visibility and field access.
- An execution scope binds the namespace, key, printed schema, explicit revision and original schema variant revision. The base schema is separate. Start a worker for each variant that accepts distributed work. Give variants with different policies distinct, stable manifest revisions even when their printed schemas match. Incompatible workers skip these rows and incompatible readers return null. A different submission fingerprint with the same key conflicts. Change the revision whenever behavior outside the schema changes, including controller, enum, scalar, policy or storage semantics. Stop serving stale authority and drain old workers before an incompatible rollout. Finish outstanding batches and retain compatible readers through the recovery window before rotating the key or retiring the revision. A lost key makes pending inputs unreadable.

**Competition, progress and failure**

- Start at most one worker per schema on a server. Each worker takes one eligible row at a time, then looks for another. Empty polls and storage failures wait `pollMs` (minimum 10 ms). Eligible rows sort by creation time and then internal ID. Execution order has no relationship to the input index. There is no weighted scheduling or fairness guarantee.
- The database clock determines lease expiry. Another server can take an expired row with a new token. The previous token then cannot confirm either success or failure. Each successful business write and its indexed receipt commit together in the same transaction. A stale writer rolls back. A transaction left open by a killed client can block reclamation until the database releases its locks. MongoDB can also block claims for other rows behind a locked receipt. PostgreSQL skips locked rows. An application failure is recorded only after rollback and only by the current claimant.
- If a native transaction rolls back with `TRANSACTION_RETRY_EXCEEDED` after the adapter exhausts its own retries, the worker defers the row. A temporary failure loading `context(ownerKey)` before execution also defers that row. The worker can immediately claim another eligible row, including one from a different owner. No business write runs without fresh authorization. Return null or throw an explicit authorization error such as `ForbiddenError` for a definitive denial. An owner mismatch, a denial, a version conflict or an application validation error settles the row immediately.
- Each row can be deferred up to ten times across workers and restarts. The delay starts at 250 ms, doubles and caps at 30 seconds. The current claim token guards the reschedule. The job stays `RUNNING` and the row contributes nothing to `processed` or `committed` while waiting. Each new attempt rebuilds authority. The ten scheduled delays total about two minutes, plus execution and polling time. A prolonged identity outage can exhaust the budget for an entire batch. Heavy contention on one record can also exhaust it. These failures settle with a sanitized error. A connection loss during a PostgreSQL operation can fail that row without a deferral. Inspect the receipt and reconcile current data before submitting another action. A lost worker can still leave an unfinished claim for lease recovery.
- Choose a positive `leaseMs` longer than the worst expected authority lookup, hooks, retries, database waits and commit combined. The worker does not renew a lease. Very slow operations may run more than once and repeatedly lose their reservation. Application code may execute during an abandoned attempt. Use transactional changes for invariants and idempotent external effects. A crash can lose an after-commit effect. There is no exactly-once guarantee for external services.
- `PENDING` indicates that no row has been claimed. `RUNNING` includes incomplete work waiting for another attempt or reclamation. It makes no assertion that a worker is alive. `processed` counts confirmed outcomes and `committed` counts successful writes. The returned results are sorted by `operationIndex` and **can have gaps**. For example, index 2 may be the only settled result. Never use the result array position to infer a row. The terminal statuses follow the same success, mixed and failure rules as sequential execution. Counts and status are derived from the individual durable receipts on every read. There is no extra finalization step.
- A polling or storage failure reports `MUTATION_RECEIPT_UNAVAILABLE` through the sanitized persistence callback. Before identifying a row, the callback uses an empty job ID and operation `claim`. A corrupted envelope will not execute. Investigate persistent alerts. The same submission key recovers the existing handle. Only unfinished work is eligible for reclamation. Settled refusals are final. No cancellation or failed-only retry API is provided. Reconcile current data before submitting a new action.

**Operations and retention**

`maxActive` limits local work, including a slot reserved while a claim is in flight. Empty polls do not trigger activity callbacks. It does not cap the number of pending rows in storage. Rate-limit admission as needed. Stop accepting requests, await the worker's stop function to drain any pending claim and active operation, and drain local jobs before closing connections. Stopping one server leaves the other nodes free to continue.

Use a replica set with majority writes on MongoDB. Distributed result reads use the primary with majority read concern. Use a writable PostgreSQL primary with durable commits. An optional index can reduce idle polling costs on a large receipt store. Provision it through the application's database migration process, adapting the schema name.

```js
// mongosh
db.getCollection('__simfinity_mutation_jobs').createIndex(
  { workScope: 1, createdAt: 1, _id: 1 },
  { partialFilterExpression: { workScope: { $exists: true } }, collation: { locale: 'simple' } },
);
```

```sql
CREATE INDEX simfinity_due_jobs ON my_schema.__simfinity_mutation_jobs
  (((job->>'workScope') COLLATE "C"), ((job->>'createdAt') COLLATE "C"), id)
  WHERE job ? 'workScope';
```

Keep batches small. Each entry requires a full request read for authorization. A poll reads the child receipts by indexed ID and selected record metadata uses scoped queries. Keep parent and children together through the retry window. The stored parent is immutable, so use all child outcomes to establish completion. Remove a completed group together by its unique run identity, including the encrypted payload. Never expire unfinished rows. Deletion also ends idempotency protection.

### Renew an independent batch schema

**In source after 3.27.0.** By default, a distributed batch still requires the exact original schema binding. For independent imports, a host can explicitly allow a newer schema to finish pending work in the same logical family. The host must know how to identify the meaning of each operation and must be able to authorize each row independently.

The following example assumes a registered `Serie` type, a published generation from the host and a stable implementation for `addserie` with a single `name` input. The contract deliberately rejects every other shape. Keep the secret, namespace, family, owner lookup and storage identity stable across generations.

```javascript
const schema = api.createSchema(null, null, null, {
  transaction: { types: [Serie] },
  asyncMutations: {
    namespace: 'catalog-imports',
    ownerKey: context => context.principal.key,
    context: key => loadAuthorizedContext(key),
    bestEffort: true,
    distributed: {
      key: batchEncryptionKey,
      revision: manifest.executionRevision,
      renewal: {
        family: 'catalog-series',
        generation: manifest.generation,
        contract({ operation, typeName, input }) {
          if (operation !== 'addserie' || typeName !== 'Serie'
            || Object.keys(input).length !== 1 || typeof input.name !== 'string') {
            throw new Error('Unsupported operation');
          }
          return 'create-series-by-name-v1';
        },
      },
    },
  },
});

// Initialize storage and apply the native auth plugin to this exact schema first.
await api.activateMutationSchema(schema);
const stop = api.startMutationWorker(schema);
```

**Activation.** The host chooses a positive safe integer `generation` from one authoritative publication sequence. Call `activateMutationSchema` only with an approved manifest. Await it before routing renewable submissions or reads to the new schema. All nodes can repeat the same activation. A lower generation, a different binding at the same generation or a different key conflicts. A higher generation can skip intermediate generations. If another publisher wins, reload the authoritative manifest and check it again. Never manufacture a higher number on a stale node. After a lost response, repeating the same activation is safe.

- Give each distinct policy and data boundary its own opaque `family`. Never reuse one for a different record population. The execution binding includes the generation, revision, schema variant and printed schema. Change `revision` and advance the generation whenever application behavior or permissions change outside the schema. The runtime cannot detect two different implementations that claim the same revision and print the same schema.
- The job store keeps one permanent generation record per namespace and family. An admission, claim, deferral or settlement must write that exact generation inside its transaction. This shared record can add contention. A successful settlement also checks the exact claim and the database lease in the business transaction. If publication wins, the old attempt rolls back and releases its claim or lets it expire. If settlement wins, the effect and receipt commit together before publication. No broadcast, historical runtime or background migration is needed. Drain old workers with `await stop()`.
- Activation controls renewable work only. The host still routes ordinary requests, refreshes discovery, rebuilds live authority and coordinates any physical schema changes. Use compatible database migrations. A controller may run in a rolled-back attempt. Use committed hooks and independent idempotency for external effects.

**Operation meaning.** The synchronous `contract` function receives a copy of one operation's input, with public enum names. It must be pure and return a stable non-secret string under the same limits as `namespace`. Use the immutable definitions of that schema. Include the meaning of every relevant field, default, option, relation, validation rule, action, controller and storage mapping. For dynamic input, use an unambiguous identity for the definitions used by this row. Include server defaults even for omitted fields. An unchanged label or ordinal alone is insufficient. If the host cannot prove equivalence, change the identity or reject the operation. Do not use this option for dependencies between entries or policies requiring the entire original batch at execution.

At admission the normal async grant sees the batch. Each row also needs both transaction grants on the singleton and the generated operation grant. A denied row stays denied even if permissions broaden. The encrypted request retains the original indices and compatibility signatures. A worker reconstructs current authority for each claim, re-coerces the single pending operation, compares the typed shape, defaults, enum interpretation and host contract, then runs current singleton grants and the usual native operation, scopes and controllers. Use scalar inputs that round-trip through GraphQL input coercion. A field removal, a changed meaning or a newly required input can fail just that row with `SCHEMA_INCOMPATIBLE`. A new optional field can leave earlier inputs valid. No names, values or permissions are migrated. Failures keep their original index. Confirmed siblings are immutable. For independent results, each selected ID or version requires both current visibility and an active generation after the scoped read. Activation cannot retract values already resolved.

**Recover a missing acknowledgement.** Save a random UUIDv4 per submission before sending it. With renewal enabled, the existing `mutationJob` query requires exactly one selector. The key selector only finds independent distributed submissions. It works even when the old input can no longer be parsed.

```graphql
query RecoverImport($key: ID!) {
  mutationJob(idempotencyKey: $key) {
    jobId status total processed committed
    results { operationIndex committed errorCode id version }
  }
}
```

Use [the client helper](./client#native-jobs-and-set-updates) or [the existing MCP tool](./mcp#native-jobs-and-set-updates) with the active schema. A missing or inaccessible receipt can return null. Reconcile before attempting a write. Reusing the key with the same source, mode and coerced request recovers the existing handle while retained. Changed arguments conflict. A deliberate retry of a failed row is a new submission.

**Rollout.** Start with a fresh namespace and no outstanding old keys. Enabling renewal adds the family to keyed submission identity on this schema, including mode-conflict detection. A direct receipt lookup also respects that family for atomic jobs, which still execute locally. It does not adopt previous strict jobs. Finish those on their original schemas and keep the original readers through their recovery windows. Keep the generation record out of receipt cleanup. Deleting a completed group ends its recovery window. Use the bundled transactional stores or an adapter implementing `supportsRenewal`, transactional claims and lease-checked replacements. No new database table is needed.

### Read the outcome

The table below describes the default atomic mode. See [independent operations](#commit-independent-operations) for partial results.

| Status | What the caller knows |
| --- | --- |
| PENDING | The receipt exists and shows no claim. A crash, an unconfirmed insert or an outage that prevents recording a failed claim can leave it pending indefinitely. Reading it never cancels a live submission. |
| RUNNING | The local executor claimed it. No partial transaction commits are visible. |
| UNKNOWN | The stored state is RUNNING and this schema has no matching local execution. Another process may still be working. The committed count is null. Poll again and reconcile against current data. |
| SUCCEEDED | The receipt and writes committed together. Post-commit effects may still be running. |
| FAILED | The server recorded a failed claim or execution. No business changes committed. A conditional failure update cannot overwrite committed success. |

`total` counts requested top-level operations. On success `committed` counts non-null record results. A missing delete contributes zero. A successful deletion contributes one with a null ID. Each returned entry has the zero-based `operationIndex` and source `operation`. Nested writes add no entries. The transaction's existing operation limit bounds the result. Set updates report counts separately and have an empty `results` list.

An ID in storage grants no read access. Selecting `results.id` can add one point lookup per eligible result. It requires the current generated list on this schema, its `scope.find`, and permission to use and select the ID, including checks without a parent. The check uses the list path, independently of `scope.get_by_id`. It returns null for missing or inaccessible records, incompatible or custom ID resolvers, unrepresentable IDs, IDs longer than 256 characters, and failed lookups. Use current primary reads when visibility depends on recent writes or revocations. Replicas can lag. Grant access to operation names and counts separately. Query business fields through the ordinary scoped queries.

A failure reports a [safe error code](../reference/errors) and, when known, the failing transaction index. Use a static uppercase domain code such as `INVALID_VAT` with a 4xx status on an application Error's `extensions`. GraphQL errors use Simfinity's normal classification. Codes begin with a letter and contain at most 64 uppercase letters, digits and underscores. Never encode user data in a code. Native duplicate-key failures report `DUPLICATE_KEY`. Other private errors become `MUTATION_FAILED`. The optional `onError` receives only the job ID, source operation, phase, error code and optional index. Phases cover execution, persistence, disposal and activity reporting. Without a reporter, or if it fails, the same safe summary goes to the error console.

The `execute` phase is reported only after confirming an atomic failure or persisting an independent operation failure with its original index. A lost commit reply cannot turn a committed success into an execution alert. If the server cannot confirm the insert or record the failure, it reports `persistence` with `MUTATION_RECEIPT_UNAVAILABLE`. Check the receipt and reconcile against current data before taking further action. A persistence alert alone cannot tell you whether the business change committed.

### Operate the server

For local jobs only the submitting process has the input. Restarting never resumes or replays those jobs. Another server with the same schema and receipt store can recover the handle and poll. Neither a stale timestamp nor local absence proves a terminal failure. Only explicitly configured [distributed batches](#run-independent-operations-across-servers) can be reclaimed after restart.

Use the optional positive integer `maxActive` to bound outstanding submissions per schema through context disposal. By default there is no limit. At capacity a new submission returns `MUTATION_CAPACITY_EXCEEDED`. Back off and use the same key. The optional `onActiveChange` receives the current count. For graceful shutdown, stop accepting requests, let in-flight requests finish, then wait for the count to reach zero before closing the database. The optional `dispose` releases each rebuilt context.

`createdAt` and `finishedAt` are UTC ISO strings. The success timestamp is staged inside the transaction before commit. Keep terminal receipts for at least the supported retry window. Deleting a receipt ends deduplication for its submission key. Do not expire pending or running receipts automatically. Restrict storage access since receipts include owner keys and candidate record IDs.

MongoDB requires a replica set and one registered connection. Reserve `__simfinity_mutation_jobs` and precreate the collection if the service cannot create it. PostgreSQL requires the option on the first schema build. Apply the generated job table with the usual initialization or migration before serving, and include `mutationJobs: true` when exporting its DDL from registrations. The same operation still uses the existing transaction retries, hooks and best-effort subscriptions.

## Update a matching set

**Breaking change in 3.25.1.** The [published 3.25.0 contract](https://github.com/simtlix/simfinity.js/blob/v3.25.0/docs/guide/server-side-operations.md#update-a-matching-set) takes a schema option. The code below uses the [new type and field declarations](../resources/compatibility#upgrade-to-3-25-1).

A staff member wants to update the description of every editable company in their current list. Put the shared list restriction in `scope.find`. Here `editable` adds a restriction just for this write. If every visible row is editable, omit `update_many`. The application supplies the authenticated context and stores the two read-only fields.

```js
const Contact = new GraphQLObjectType({
  name: 'Contact',
  extensions: {
    scope: {
      find({ args, context }) {
        args.workspace = { value: context.workspace.id };
      },
      // Optional extra restriction for writes to a set.
      update_many({ args }) {
        args.editable = { value: true };
      },
    },
  },
  fields: {
    id: { type: GraphQLID },
    workspace: { type: GraphQLString, extensions: { readOnly: true, queryable: false } },
    editable: { type: GraphQLBoolean, extensions: { readOnly: true, queryable: false } },
    kind: { type: GraphQLString, extensions: { updateMany: false } },
    description: { type: GraphQLString },
  },
});
api.connect(null, Contact, 'contact', 'contacts');
const schema = api.createSchema();
```

A field with `extensions: { updateMany: false }` remains available to ordinary updates. Here a client may filter by `kind`, but the patch accepts only `description`. To omit both set roots for an entire type, put `updateMany: false` beside `scope` in that type's `extensions`. Neither switch affects ordinary updates.

```graphql
mutation DescribeCompanies {
  updateManycontact(
    where: { conditions: [{ field: "kind", value: "company" }] }
    patch: { description: "Annual review" }
  ) {
    matchedCount
    modifiedCount
  }
}
```

**Who can write.** Install the native [authorization plugin](./authorization) on the original schema. Every installed plugin must grant the exact operation. A wildcard or default allowance alone denies the request. This example uses a host permission function for a synchronous edit with the selection above.

```js
const canEdit = (_, args, context) => context.canEditContacts === true;
const plugin = createAuthPlugin({
  Mutation: { updateManycontact: canEdit, updatecontact: canEdit },
  RootQueryType: { contacts: canEdit },
  Contact: { kind: canEdit, description: canEdit },
  UpdateManyResult: { matchedCount: canEdit, modifiedCount: canEdit },
});
```

The normal update check receives `{ input: patch }` without an ID or version. The list check receives the caller's filter under `AND`. Field rules check the caller's filters and assignments without a parent. Grant selected result fields too. Resolving the response can fail after commit.

**Which rows change.** Each transaction attempt intersects the original caller group, the effective list filters including `scope.find` and any additional `scope.update_many` predicate. An `OR` inside one of them cannot override the others. Server predicates can constrain fields marked `queryable: false`. Without a `find` scope, there is no implicit list restriction. A `get_by_id` scope alone cannot constrain this set. Grant the operation only when the resulting predicate enforces the entire write policy.

An optional `update_many({ type, args, operation, context, session, patch })` receives empty query arguments, the active session and the frozen patch. Add at least one condition to `args` or throw. Simfinity awaits the function and ignores its return value. The usual list middleware and scope run per attempt. Update middleware receives frozen input without an ID. Field `UPDATE` validators run once per attempt on the uniform input. Use individual updates for rules requiring the previous row or per-row approval.

| Capability | Contract |
| --- | --- |
| Filter | A nonempty `QLFilterGroup!` over direct stored scalars or enums. Use literal values and the native operators for the field. `IN []` matches nothing. Missing values, nulls, other empty lists, comparisons between paths, emptiness tests, quantified groups, joins, sort and pagination are rejected. Use scalar filters or groups in list scopes. |
| Patch | A nonempty `ContactSetPatch!` derived from eligible fields of the generated update input, excluding fields marked `updateMany: false`. Set non-null strings, numbers, booleans or primitive enum values. Omission leaves a field untouched. IDs, versions, read-only or computed fields, state actions, lists, embedded values and all relationships are excluded. This also excludes scalar fields used as reference or inverse collection keys. |
| Lifecycle | Types with `onUpdating`, `onUpdated`, `onUpdateCommitted` or type-level update validators require individual operations. Use ordinary mutations for normalization based on prior values, protected references, per-row audit or side effects. To stamp a read-only `DateTime`, set `extensions: { updateMany: { updatedAt: 'updatedAt' } }` on the type. A managed stamp is never a client assignment. Setting `updateMany: false` on the named stamp rejects the configuration. |
| Counts | Zero matches succeeds. Equal values on an unversioned row produce zero modifications unless another value, such as the timestamp, changes. Each count must fit a nonnegative GraphQL Int. |
| Optimistic concurrency | Every match advances its current version even for equal values. An exhausted or invalid version aborts the entire set. An older individual edit then conflicts after a successful set update. This operation has no per-row expected versions. It acts on the set matching at execution time. |

One native transaction owns the update. On MongoDB it issues a single multi-update in the active replica-set session. Use binary collection collation and ordinary scalar paths. The command uses simple collation. Non-simple schema collation, discriminators, custom casts, reference assignments or selector changes, function-based references, relevant query or aggregate hooks, and assignment paths with setters, getters, immutability or custom validators are unsupported. Mongoose-managed timestamps can install such hooks. Simfinity omits unsupported fields at schema creation, for example a path with a trim setter. An incompatible model or an empty patch type omits the operation. The adapter checks the actual assignment again at execution and can reject it with `UNSUPPORTED_UPDATE_MANY`. Use ordinary mutations when the model requires these features.

On PostgreSQL one parameterized statement counts matches and applies the same predicate in an `UPDATE`. PostgreSQL may scan the predicate twice. Neither path reads IDs into the application. The ordinary transaction mutation does not contain a set operation.

**Contention.** Transaction retries can repeat the scope, middleware and validators. A retry evaluates the predicates again. An exhausted write conflict can yield `TRANSACTION_RETRY_EXCEEDED` with zero committed changes. Re-read the scoped data before deciding whether to apply another edit. A deliberate new submission after a confirmed failure needs a fresh key.

**After commit.** An optional controller `onUpdateManyCommitted({ matchedCount, modifiedCount }, context)` runs once when the set changed something, with the existing best-effort [callback guarantees](./controllers#after-commit-callbacks). Use it for trusted cache invalidation. A callback failure cannot reverse the commit or replace a successful receipt. No individual subscription event or global count is published. Requery the scoped list after success, including filters, totals and pagination. Rows can enter or leave a filtered page. Other tabs must refresh independently.

**Asynchronous execution.** Enable [asyncMutations](#asynchronous-native-mutations) in `createSchema`. Grant `Mutation.updateManycontactAsync` explicitly in addition to the synchronous operation and job fields. The same resolver runs with renewed authority. A single set is one operation. On success `committed` is 1 and the receipt has both counts. Other operations and unsuccessful sets have null counts.

```graphql
mutation StartEdit($where: QLFilterGroup!, $patch: ContactSetPatch!) {
  updateManycontactAsync(where: $where, patch: $patch) { jobId }
}
query EditProgress($id: ID!) {
  mutationJob(jobId: $id) { status committed matchedCount modifiedCount errorCode }
}
```

## Write a parent and its children together

Model the children as a referenced collection. In this schema, each order line links back to its order through `order`:

```javascript
import {
  GraphQLEnumType,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  GraphQLString,
} from 'graphql';
import { validators } from '@simtlix/simfinity-core';
import { simfinity } from './runtime.js';

const OrderStatusType = new GraphQLEnumType({
  name: 'OrderStatus',
  values: { DRAFT: {}, PLACED: {}, CLOSED: {} },
});

export const OrderType = new GraphQLObjectType({
  name: 'Order',
  fields: () => ({
    id: { type: GraphQLID },
    number: { type: new GraphQLNonNull(GraphQLString), extensions: { unique: true } },
    status: { type: OrderStatusType },
    total: { type: GraphQLInt, extensions: { readOnly: true } },
    lineSequence: { type: GraphQLInt, extensions: { readOnly: true } },
    lines: {
      type: new GraphQLList(OrderLineType),
      extensions: { relation: { embedded: false, connectionField: 'order' } },
    },
  }),
});

export const OrderLineType = new GraphQLObjectType({
  name: 'OrderLine',
  fields: () => ({
    id: { type: GraphQLID },
    sku: { type: new GraphQLNonNull(GraphQLString) },
    quantity: {
      type: new GraphQLNonNull(GraphQLInt),
      extensions: { validations: validators.positive('Quantity') },
    },
    unitPrice: { type: new GraphQLNonNull(GraphQLInt) },
    position: { type: GraphQLInt, extensions: { readOnly: true } },
    order: {
      type: new GraphQLNonNull(OrderType),
      extensions: { relation: { embedded: false, connectionField: 'order' } },
    },
  }),
});

simfinity.connect(null, OrderType, 'order', 'orders');
simfinity.connect(null, OrderLineType, 'orderline', 'orderlines');
```

Create an order and its lines with one mutation:

```graphql
mutation {
  addorder(input: {
    number: "SO-1001"
    status: DRAFT
    lines: {
      added: [
        { sku: "A-100", quantity: 1, unitPrice: 1200 }
        { sku: "B-200", quantity: 2, unitPrice: 450 }
      ]
    }
  }) {
    id
  }
}
```

Add, change and remove lines of an existing order with another:

```graphql
mutation EditOrder($id: ID!, $lineId: ID!, $removedLineId: ID!) {
  updateorder(input: {
    id: $id
    lines: {
      added: [{ sku: "C-300", quantity: 5, unitPrice: 200 }]
      updated: [{ id: $lineId, quantity: 3 }]
      deleted: [$removedLineId]
    }
  }) {
    id
  }
}
```

Each mutation runs in one backend transaction. Simfinity writes the order first: a create validates its input, runs the order's `onSaving` hook and inserts it; an update validates, runs `onUpdating` and updates it. It then processes each collection field's `added`, `updated` and `deleted` entries, in that order and one at a time. Every entry runs the line type's global middleware with the request context, as a `save`, `update` or `delete` operation. An `updated` or `deleted` entry then reads its line in the transaction, locking the row on PostgreSQL, and fails with `ForbiddenError` (403) when the line belongs to another order. Added and updated lines run the line type's validators, and every entry runs the line type's controller hooks with the same session and context. The order's `onSaved` or `onUpdated` hook runs last, after every line. An error anywhere rolls back the order and all of its lines, and a retried transaction runs every step again. See [update a collection](./relationships#update-a-collection) and [transaction boundaries](./mutations#transaction-boundaries).

Server code runs these mutations the same way as a client, through [in-process execution](#execute-the-generated-schema-in-process). To cap how many nested entries one generated mutation may carry, set `configureMutationLimits({ maxNestedOperations })` at startup; see [limit nested collection operations](./mutations#limit-nested-collection-operations).

Three limits shape these inputs. An `added` item has no `id`, because generated create inputs exclude the entity ID: Simfinity assigns it, so keep an external or client reference in a field of its own, with `extensions.unique` when it must be unique. Items added in the same mutation cannot refer to each other, since their IDs do not exist yet; link them in the parent's `onSaved` or `onUpdated` hook, with the session. Root mutation permissions of the [authorization plugin](./authorization) do not authorize nested entries, so authorize them in the child type's middleware or controller.

## Work inside the transaction with controllers

Controller hooks run inside the mutation's transaction and receive its session and the request context; see [hook signatures](./controllers#hook-signatures). Use them for writes that must commit or roll back with the entity: audit rows, outbox events, counters and derived values. This controller recomputes the order total whenever a mutation creates or updates an order, after its lines, and records an outbox event:

::: code-group

```javascript [MongoDB]
import mongoose from 'mongoose';
import { simfinity } from './runtime.js';
import { OrderLineType, OrderType } from './order.js';

// An application-owned collection without a business lifecycle.
const OutboxModel = mongoose.model('Outbox', new mongoose.Schema({
  topic: String,
  orderId: mongoose.Schema.Types.ObjectId,
  actor: String,
}));

const refreshOrder = async (topic, order, session, context) => {
  // Reads the lines as this transaction left them.
  const lines = await simfinity.getModel(OrderLineType)
    .find({ order: order._id })
    .session(session)
    .lean();
  const total = lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0);
  await simfinity.getModel(OrderType).updateOne(
    { _id: order._id },
    { $set: { total } },
    { session },
  );
  order.total = total; // The mutation returns this record.
  await OutboxModel.create(
    [{ topic, orderId: order._id, actor: context?.user?.id }],
    { session },
  );
};

export const orderController = {
  onSaved: (order, args, session, context) => refreshOrder('order.created', order, session, context),
  onUpdated: (order, session, context) => refreshOrder('order.updated', order, session, context),
};
```

```javascript [PostgreSQL]
import pg from 'pg';
import { simfinity } from './runtime.js';
import { OrderType } from './order.js';

// Generated tables are named after their types, in the schema given to createPostgres().
const table = (name) => `${pg.escapeIdentifier('series_api')}.${pg.escapeIdentifier(name)}`;

const refreshOrder = async (topic, order, session, context) => {
  // Reads the lines as this transaction left them.
  const { rows } = await session.query(
    `SELECT COALESCE(SUM(quantity * "unitPrice"), 0)::int AS total
       FROM ${table('OrderLine')} WHERE "order" = $1`,
    [order.id],
  );
  await simfinity.getModel(OrderType).update(order.id, { total: rows[0].total }, { session, version: false });
  order.total = rows[0].total; // The mutation returns this record.
  await session.query(
    'INSERT INTO app.outbox (topic, entity_id, actor) VALUES ($1, $2, $3)',
    [topic, order.id, context?.user?.id],
  );
};

export const orderController = {
  onSaved: (order, args, session, context) => refreshOrder('order.created', order, session, context),
  onUpdated: (order, session, context) => refreshOrder('order.updated', order, session, context),
};
```

:::

Pass the controller as the fifth argument of `connect()`, as in `simfinity.connect(null, OrderType, 'order', 'orders', orderController)`. `OutboxModel` and the `app.outbox` table are application-defined.

These derived-total writes deliberately preserve the current revision: MongoDB `updateOne` leaves `version` untouched, and PostgreSQL uses `{ session, version: false }`. This option is ignored on unprotected handles; see [writes made by hooks](./concurrency#writes-made-by-hooks).

A derived value needs both hooks. `onSaved` runs after a create, including `addorder` with its lines and a `saveObject()` call, and `onUpdated` after an update; each receives the stored record, with `_id` on MongoDB and `id` on PostgreSQL. The mutation returns that same record after the hook, so the hook also sets `total` on it; without that line, a client that selects `total` from `addorder`, `updateorder` or `checkout` receives the total as it was before the hook ran. The order's hooks run only when a mutation writes the order. The `addorderline`, `updateorderline` and `deleteorderline` mutations that `connect()` generates for `OrderLineType` change lines without them and leave the total stale. Leave those mutations out of the schema, so that lines change only through their order:

```javascript
// Generated queries for every type, generated mutations only for orders.
const schema = simfinity.createSchema(null, [OrderType]);
```

Nested `lines` entries of `addorder` and `updateorder` still work, because the allowlist selects root fields only; see [`createSchema()`](../reference/api#createschema). If the line mutations must stay, recompute the order's total from the line controller's hooks as well.

On MongoDB, pass the session to every Mongoose call: `.session(session)` on a query, or `{ session }` in the options. On PostgreSQL the hook's `session` runs SQL on the transaction's connection with `session.query(sql, values)`, and the native model's `findById`, `find`, `create`, `update` and `delete` join the transaction when you pass `{ session }`. Generated tables and columns use the GraphQL type and field names, and a reference column uses its `connectionField`; `simfinity.describeDatabase()` returns the exact physical names. The native `find()` takes generated filter arguments, such as `{ order: { terms: [{ path: 'id', operator: 'EQ', value: order.id }] } }`, and without `pagination` returns at most `Math.min(100, maxPageSize)` records, like a list query, so aggregate in SQL instead of loading every row. See [native Model and Session APIs](./postgresql#native-model-and-session-apis).

Reads made with the session see the transaction's own uncommitted writes. A nested line's `onSaving` hook already holds the parent link, so `simfinity.getModel(OrderType).findById(line.order).session(session)` on MongoDB, or `findById(line.order, { session })` on PostgreSQL, returns the order that the same mutation has just written. The order's `onSaved` and `onUpdated` hooks see every line the mutation added, changed or removed. Generated GraphQL reads never run in the caller's transaction: root queries pass no session to the database adapter, so inside a hook a GraphQL query, [in-process](#execute-the-generated-schema-in-process) or not, sees only committed data. Read through the model and the session there.

Await each database call of a session before starting the next one, rather than starting several with `Promise.all()`: Mongoose does not support parallel operations inside a transaction, and a PostgreSQL session is a single connection that runs one statement at a time. Hooks can run again when the transaction is retried, so keep their database work on the session and leave email, webhooks and other external calls to an outbox processed after commit; see [transactions and side effects](./controllers#transactions-and-side-effects).

## Execute the generated schema in-process

A job, worker or webhook that needs to read data or run a generated operation can execute the schema directly with graphql-js, without an HTTP round trip. The operation then runs as a client request does, apart from your GraphQL server's request plugins: GraphQL coerces the variables, so enum names become their internal values and scalars are validated, and the generated resolvers run middleware, scopes, validators, controllers, nested writes, limits and transactions. This helper prepares each document once and runs operations with a new context object each time:

```javascript
// run-operation.js
import { execute, parse, validate } from 'graphql';

// Runs operations of one schema from server code. Each document is parsed and
// validated once; values travel in variables.
export const createOperationRunner = (schema) => {
  const documents = new Map();
  const prepare = (source) => {
    let document = documents.get(source);
    if (!document) {
      document = parse(source);
      const errors = validate(schema, document);
      if (errors.length > 0) throw errors[0];
      documents.set(source, document);
    }
    return document;
  };

  return async (source, variables, context) => {
    // A new context object per operation: the list count lands on it, and
    // batched reads are grouped by it.
    const contextValue = { ...context };
    const result = await execute({
      schema, document: prepare(source), variableValues: variables, contextValue,
    });
    if (result.errors?.length) throw result.errors[0].originalError ?? result.errors[0];
    return { data: result.data, count: contextValue.count };
  };
};
```

A billing job can then list placed orders and close one of them:

```javascript
import { schema } from './schema.js';
import { createOperationRunner } from './run-operation.js';

const runOperation = createOperationRunner(schema);
const billingJob = { user: { id: 'billing-job', role: 'system' } };

const { data, count } = await runOperation(
  `query PlacedOrders($page: Int!) {
    orders(
      status: { operator: EQ, value: "PLACED" }
      sort: { terms: [{ field: "number", order: ASC }] }
      pagination: { page: $page, size: 50, count: true }
    ) { id number }
  }`,
  { page: 1 },
  billingJob,
);

await runOperation(
  `mutation CloseOrder($id: ID!) {
    updateorder(input: { id: $id, status: CLOSED }) { id }
  }`,
  { id: data.orders[0].id },
  billingJob,
);
```

Keep operation sources constant and pass every value in variables, so each document is parsed and validated once and no value is ever spliced into GraphQL text. graphql-js's `execute()` does not validate documents itself, which is why the helper calls `validate()` before caching one. The MCP package runs its in-process tools the same way: each tool's operation is parsed and validated on its first call and then reused, and every call runs graphql-js's `execute()`; see [execution and context](../reference/mcp#execution-and-context).

The context identifies the caller. A system actor, such as the billing job, is a context like any other: your middleware, query scopes, controllers and permission rules must recognize it and grant it what it needs, as they would a user. Pass a new object for every operation, as the helper does. With `pagination: { count: true }`, the generated list resolver writes the matching total to `context.count`, which the helper returns as `count`; one context object holds one count, so request one counted list per operation. Batched relationship reads are also grouped by context object, and middleware may store per-request data on it.

The helper throws the first error. Errors raised by Simfinity are `SimfinityError`s with a code in `extensions.code`, also returned by `getCode()`, such as `VALIDATION_ERROR`, or `DUPLICATE_KEY` on PostgreSQL; document and variable errors are `GraphQLError`s.

Select only `id` from a mutation run by server code. A generated mutation resolver returns after its transaction has committed, and GraphQL resolves the selected fields afterwards. A field that fails then, because a permission rule denies it or a relationship read fails, is reported as an error although the write is already stored, so the helper throws and a caller that retries on errors writes twice. Read whatever else you need with a separate query.

Each root mutation field runs in its own transaction, and several root fields in one document are not one transaction; see [transaction boundaries](./mutations#transaction-boundaries). Since 3.16.0, an opt-in [transaction mutation](./mutations#run-several-mutations-in-one-transaction) runs a list of generated writes in one. Do not run operations from inside a hook or a custom mutation: a query there does not see the caller's uncommitted writes, and a mutation opens another transaction, which commits on its own and can conflict with or wait for the caller's.

The [authorization plugin](./authorization) wraps the schema's resolvers in place when its `onSchemaChange` hook runs. When your GraphQL server applied the plugin to the same schema object, in-process operations run the same rules. In a process without a GraphQL server, such as a worker, call the hook once at startup, as the MCP package does with its `schemaPlugins` option:

```javascript
import { createAuthPlugin } from '@simtlix/simfinity-core/auth';
import { permissions } from './permissions.js';

createAuthPlugin(permissions, { defaultPolicy: 'DENY' }).onSchemaChange({ schema });
```

Server request hooks do not run, because the helper calls graphql-js directly rather than through Envelop, Yoga or Apollo Server. The count plugins do not add `extensions.count`, which is why the helper reads `context.count`; error masking, depth or cost limits and tracing plugins do not run either. Add equivalent checks to the helper when server code needs them.

## Create several records in one custom mutation

When one command creates several records, register a custom mutation and create each record with `saveObject()` and the mutation's session. This checkout creates an order with its lines and an invoice for it. It assumes an `Invoice` type with an `amount` and a single reference `order`:

The example uses the `orderController` above, which calculates `order.total` from the stored lines in `onSaved`. The invoice uses that total, including any price or quantity changes made by the line hooks or middleware.

```javascript
import {
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLString,
} from 'graphql';
import { SimfinityError } from '@simtlix/simfinity-core';
import { simfinity } from './runtime.js';
import { OrderType } from './order.js';

const CheckoutLineInput = new GraphQLInputObjectType({
  name: 'CheckoutLineInput',
  fields: {
    sku: { type: new GraphQLNonNull(GraphQLString) },
    quantity: { type: new GraphQLNonNull(GraphQLInt) },
    unitPrice: { type: new GraphQLNonNull(GraphQLInt) },
  },
});

const CheckoutInput = new GraphQLInputObjectType({
  name: 'CheckoutInput',
  fields: {
    number: { type: new GraphQLNonNull(GraphQLString) },
    lines: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(CheckoutLineInput))) },
  },
});

const MAX_CHECKOUT_LINES = 100;

simfinity.registerMutation(
  'checkout',
  'Create a placed order with its lines and its invoice.',
  CheckoutInput,
  OrderType,
  async (input, session, context) => {
    if (input.lines.length > MAX_CHECKOUT_LINES) {
      throw new SimfinityError(`A checkout takes at most ${MAX_CHECKOUT_LINES} lines`, 'BAD_REQUEST', 400);
    }
    const order = await simfinity.saveObject('Order', {
      number: input.number,
      status: 'PLACED',
      lines: { added: input.lines },
    }, session, context);
    const amount = order.total;
    await simfinity.saveObject('Invoice', { amount, order: { id: String(order._id) } }, session, context);
    return order;
  },
);
```

The callback runs inside one transaction, which Simfinity retries on transient conflicts. `saveObject()` with the supplied session joins it, so if the invoice fails, the order and its lines are not stored either. Each `saveObject()` call runs create materialization, field and type validators, nested collection writes with the child type's middleware and ownership checks, and the create controller hooks. It skips GraphQL input coercion, field authorization, the global middleware of the record itself and the nested operations limit of `configureMutationLimits()`, which counts neither `saveObject()` nor custom mutations (since 3.16.0, it does count the nested entries that `saveObject()` calls made by hooks run inside a [transaction mutation](./mutations#run-several-mutations-in-one-transaction)); the custom mutation's own `custom_mutation` middleware has already run. Bound client-supplied lists in the callback before writing, as the checkout does with `MAX_CHECKOUT_LINES`. Pass values in their stored form, such as internal enum values and `{ id }` for references, and pass the `context` so that nested children's middleware sees it. On MongoDB, the session must belong to the MongoDB client of the models you write; see [which connection the session uses](./mutations#which-connection-the-session-uses-on-mongodb). See [add a custom mutation](./mutations#add-a-custom-mutation) and [`saveObject()`](../reference/api#saveobject).

`saveObject()` creates records. Use [`updateObject()`, `deleteObject()` and `transitionObject()`](#update-delete-and-transition-from-code) for existing records through the lifecycle, or the [native model and the session](#use-the-native-model-for-atomic-operations) for atomic storage operations with your own checks. Jobs can also execute generated mutations [in-process](#execute-the-generated-schema-in-process) to include GraphQL coercion, root middleware and authorization. `saveObject()` without a session owns a transaction of its own, so a job can also call it directly, with the same skipped steps.

## Update, delete and transition from code

::: info Available since 3.16.0
`updateObject()`, `deleteObject()` and `transitionObject()` are available since 3.16.0. They are `Runtime` methods, so SQL and PostgreSQL runtimes inherit them, and the MongoDB and PostgreSQL facades export them next to `saveObject()`.
:::

The three helpers run the lifecycle of the generated update, delete and state action mutations from server code, in one transaction, with the same code that the root mutations run:

```javascript
// The updated record: validators, onUpdating, nested entries, onUpdated and the version check all run.
const order = await simfinity.updateObject('Order', {
  id: String(orderId),
  status: 'PLACED',
  lines: { updated: [{ id: String(lineId), quantity: 3 }] },
}, session, context);

// The deleted record, or null when no record has that ID. onDelete runs first.
const removed = await simfinity.deleteObject('Order', { id: String(orderId) }, session, context);

// The updated record, in the action's target state. The type is the Season of the state machines guide.
const season = await simfinity.transitionObject('Season', 'activate', { id: String(seasonId), year: 2026 }, session, context);
```

`session` and `context` are optional. For a type with [optimistic concurrency](./concurrency#versions-in-helpers-and-transactions), `updateObject()` and `transitionObject()` take the `version` you read in `input`, and `deleteObject()` takes it in its second argument: `{ id, version }`.

### What they run

Like `saveObject()`, they skip GraphQL input coercion, field authorization and the global middleware of the record itself, so authorize the caller before calling them. They run everything below that: validators, the controller hooks of the type, nested collection entries with the child type's middleware, ownership checks and hooks, the version precondition, and, for `transitionObject()`, the check of the current state and the action's callback. Nested middleware and controllers receive the `context` you pass, which may be `undefined`. The helpers are not an authorization boundary and do not depend on whether a schema exposes the matching root: `typeName` names any type that the runtime registered and stores records.

The helpers also queue the corresponding [after-commit callback](./controllers#after-commit-callbacks). Without a session, they await the confirmed attempt's callbacks before returning. With a Simfinity-owned session, callbacks wait for the outer commit; an external native MongoDB transaction has no observed owner, so callbacks are skipped with a warning. A failed or retried attempt dispatches nothing, and a callback failure is reported without failing or retrying committed writes. `transitionObject()` queues `onTransitionCommitted`, not `onUpdateCommitted`; a missing delete queues no callback.

### Pass the stored form

The caller's input is checked structurally before any hook, middleware, read or write, and then copied. The caller's object is never written to, each attempt of a retried transaction works on its own copy, and hooks that rewrite the input they receive cannot change the original or each other's copies. The rules:

- `input` has the shape of the type's generated update input (`SerieInputForUpdate`), version included on a protected type. Objects must be plain objects, or have a null prototype, with their own enumerable data properties. Accessors, symbol keys, non-enumerable properties, cycles and instances of other classes are rejected.
- Only declared fields are accepted. A field that generated inputs leave out, such as a `readOnly` field, is an unknown field, and so is `state` on a type with a state machine, which changes only through `transitionObject()`. An own property whose value is `undefined` counts as omitted; a field you leave out stays untouched.
- Where the input declares a list, pass a dense array. A bare value is not wrapped into a list.
- A required value that is missing or `null` fails with `REQUIRED_VALUE`. The top-level `id` is always required, even when the type declares it nullable.
- Values are not coerced. Enum fields take their internal values, scalars are not parsed or serialized, and `Date` values and dates in plain data are copied. A scalar accepts primitives, `Date` and plain data (objects and arrays, up to 256 levels deep); class instances such as `ObjectId`, `Buffer` or `Map` are rejected.
- Record keys are strings: the `id` of the update, of a nested `updated` entry, of a nested `deleted` item, of a reference such as `customer: { id: ... }` and of `deleteObject()`'s target. Pass `String(record._id)`, not the `ObjectId`, and not an object such as `{ $ne: null }`. A key declared with another scalar than `ID`, such as an `Int` identifier, takes any primitive, except that `deleteObject()`'s `id` is always a string.

A violation throws `INVALID_INPUT` (400) with a message that names the path, such as ``Invalid input at input.lines.added[1].price: unsupported scalar value``, and never a value.

### Sessions, errors and limits

Without a session, the helper owns its transaction and the adapter retries it. With one, the helper joins the active session you supply, such as the one a hook or custom mutation receives: it never commits, retries or ends it, and a failed helper leaves the rest of the transaction to its owner. An adapter can still abort a supplied session when a write fails; MongoDB does so with [transactional reference integrity](./mongodb-integrity). On MongoDB the session must belong to the MongoDB client of the model the helper writes, as for `saveObject()`; see [which connection the session uses](./mutations#which-connection-the-session-uses-on-mongodb).

A helper that fails inside your session may already have written its root record and earlier nested entries there, because helpers use no savepoints, and `saveObject()` behaves the same. Errors that core raises, such as the `VERSION_CONFLICT` that the pre-read finds for a stale nested child, leave the session usable on every backend, MongoDB with transactional reference integrity included, which aborts only on its own write errors. A caller that catches such an error and commits stores a partial change, so end the transaction with the error instead: rethrow it, or abort. Native savepoints do not track the after-commit queue: rolling back lifecycle writes to a savepoint can leave their notifications queued. Let lifecycle failures propagate to the transaction owner. Statement-only savepoints remain usable when they do not undo queued lifecycle writes.

| Situation | Code | Status |
| --- | --- | --- |
| `typeName` is not a stored record type registered in this runtime, or an update or transition target has no prepared update input with an `id` field | `INVALID_OPERATION_TARGET` | 500 |
| `actionName` is not an action of the type's state machine | `UNKNOWN_ACTION` | 500 |
| `input`, `id`, a required `version` or a required value is missing or `null` | `REQUIRED_VALUE` | 400 |
| Any other violation of the input rules above | `INVALID_INPUT` | 400 |
| A version that is present but not a safe integer from 1 up | `INVALID_VERSION` | 400 |
| An update or transition of an ID that has no record (404), or a malformed ID (400) | `NOT_VALID_ID` | 404 or 400 |
| A stale version | `VERSION_CONFLICT` | 409 |
| A transition from a state other than the action's `from` | `BAD_REQUEST` | 400 |
| More nested entries than `configureMutationLimits({ maxNestedOperations })` allows | `NESTED_OPERATIONS_EXCEEDED` | 400 |

The type and input checks happen before anything runs, so a rejected call has no side effects. `updateObject()` and `transitionObject()` apply `maxNestedOperations` like the generated update and action mutations, with the limit configured when you call them; `deleteObject()` has no nested entries. Items for a collection without a `connectionField` fail with `INVALID_MODEL` (500) before anything is written. Inside a [transaction mutation](./mutations#run-several-mutations-in-one-transaction), a helper called from a hook counts its nested entries against that transaction's joint budget instead.

## Use the native model for atomic operations

`getModel(Type)` returns the type's Mongoose model on MongoDB and its `PostgresModel` on PostgreSQL. Native access with the session is a supported boundary, not a workaround: use it for conditional updates, counters, upserts, leases and claims, bulk changes, and collections or tables of your own without a business lifecycle, such as outbox events, idempotency receipts or sessions. This line controller numbers each new line within its order:

::: code-group

```javascript [MongoDB]
import { simfinity } from './runtime.js';
import { OrderType } from './order.js';

export const orderLineController = {
  onSaving: async (line, args, session) => {
    const order = await simfinity.getModel(OrderType).findOneAndUpdate(
      { _id: line.order },
      { $inc: { lineSequence: 1 } },
      { session, returnDocument: 'after', projection: { lineSequence: 1 } },
    );
    line.position = order.lineSequence;
  },
};
```

```javascript [PostgreSQL]
import pg from 'pg';

const table = (name) => `${pg.escapeIdentifier('series_api')}.${pg.escapeIdentifier(name)}`;

export const orderLineController = {
  onSaving: async (line, args, session) => {
    const { rows } = await session.query(
      `UPDATE ${table('Order')} SET "lineSequence" = COALESCE("lineSequence", 0) + 1
         WHERE id = $1 RETURNING "lineSequence"`,
      [line.order],
    );
    line.position = rows[0].lineSequence;
  },
};
```

:::

The counter changes in the same transaction as the line, so a rollback undoes both. Mutations that add lines to the same order at the same time conflict on the order and are retried, running the hook again, so every line gets its own number.

Simfinity adds nothing to a native call. GraphQL input coercion, global middleware, query scopes, field and type validators, controller hooks, permission rules, state machine transitions, nested-write ownership checks and mutation limits do not run, and on MongoDB [transactional reference integrity](./mongodb-integrity#existing-databases-and-native-writes) does not check native writes. PostgreSQL still enforces its foreign keys, `NOT NULL` columns and unique keys, and maps their violations to the [PostgreSQL database errors](../reference/errors#postgresql-database-errors). The calling code must therefore authorize and validate the change itself, and write values in their stored form: reference fields under their storage names, internal enum values and the backend's identifiers.

Inside a hook or a custom mutation, pass the session you received. A call without it runs outside the transaction: it commits even when the operation later rolls back. A single native statement from a job needs no transaction; to make several native writes atomic, open one with `simfinity.withTransaction(null, callback)` on PostgreSQL, or with Mongoose's `connection.transaction(callback)` on MongoDB, or put them in a custom mutation.

Lifecycle writes inside a registered mutation or SQL's `withTransaction(null, callback)` join the outer owner's [after-commit notification queue](./controllers#after-commit-callbacks). Sessionless `saveObject()`, `updateObject()`, `deleteObject()` and `transitionObject()` each own their queue. An external native MongoDB session does not provide observable commit ownership: new callbacks are skipped, while existing hooks keep their session semantics. There is no public arbitrary-closure enqueue or manual-flush API. Keep durable delivery intents in the transaction's outbox and process them with a worker.

## What Simfinity does not provide

- Each root mutation field runs in its own transaction. To update or delete unrelated records together, use the opt-in [transaction mutation](./mutations#run-several-mutations-in-one-transaction), or a custom mutation that passes its session to the [lifecycle helpers](#update-delete-and-transition-from-code). Nested writes reach the children of one parent.
- No generated read inside a caller's transaction. Generated queries never receive a session, so read uncommitted data through the native model. Virtual field resolvers receive no session either.
- No custom root reads of stored records outside a [named view](./queries#named-views): a view names a list read with a fixed predicate and params and runs the type's scope; a [custom query](./queries#custom-queries) is for results that are not stored records, and its callback bypasses the generated scopes and rules. Expose a read of stored records that generated filters, scopes and aggregates cannot express as a [virtual field](./queries#virtual-fields) on the type it belongs to, and read it from server code through [in-process execution](#execute-the-generated-schema-in-process); see [reading stored records through a custom mutation](./anti-patterns#reading-stored-records-through-a-custom-mutation).
- No IDs in nested `added` items, and no references between records added in the same mutation.
- No arbitrary caller-supplied condition on generated updates or deletes. Simfinity provides an expected-version precondition through declarative [optimistic concurrency](./concurrency); other conditions still require application checks with the session or a native conditional write.

Continue with [usage anti-patterns](./anti-patterns) for the approaches these paths replace.
