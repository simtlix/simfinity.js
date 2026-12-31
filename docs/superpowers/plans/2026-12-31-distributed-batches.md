# Database-backed independent batch execution plan

A host wants its running servers to compete for individual changes within one import. The accepting process can disappear immediately after submitting the request. No central assignment, message service or application-specific identity is needed.

## Contract

Keep ordinary jobs and sequential independent execution unchanged by default. In a separately configured distributed schema, every explicit best-effort transaction contains mutually independent operations that may run concurrently. Use the existing job handle and owner boundary. Store a sealed request and one claimable receipt per index in the same database transaction. Derive progress from confirmed receipts in index order. Each attempt rebuilds current authority and reuses the native resolver.

## Implementation and verification

1. Exercise storage on both databases in mutation-job-claims tests. Add transactional insert, scoped multi-read and one atomic database-clock claim to the existing job stores. Keep engine-specific queries in the adapters.
2. Exercise admission, recovery, isolation, schema revision, grant changes, failed checkpoints and shutdown in distributed-mutations tests. Reuse the job runtime, native grants, limits and lifecycle. Compare a fresh claim token at settlement in the business transaction.
3. Run independent processes against MongoDB and PostgreSQL, race for individual operations, kill the writer on both sides of commit and reclaim an expired attempt. Verify no false receipt, repeated commit or stale-owner write.
4. Document host configuration, key custody, scope, ordering, uncertainty, cleanup and compatibility. Check public types, facades, full tests, archives, installed HTTP clients and VitePress. Review locally before any remote work.

## Limits

The host picks a stable, non-secret opaque owner key, maintains a shared encryption key and changes the execution revision for non-SDL changes. The database and the application servers form one trust boundary. Current grants and controllers remain authoritative. External effects require independent idempotency. No automatic retry of settled application failures, job cancellation, ordering, weighted distribution or atomic grouping across entries.
