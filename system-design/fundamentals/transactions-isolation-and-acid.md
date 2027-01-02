---
title: "Transactions, isolation, and anomalies"
description: "A practical engineering guide to database transactions: WAL, ARIES, and durability knobs; MVCC in PostgreSQL, MySQL InnoDB, SQL Server, and Oracle; ANSI SQL-92 vs Berenson (1995) and Adya (1999) anomaly taxonomies; optimistic vs pessimistic concurrency; SSI retry discipline (SQLSTATE 40001), deadlocks, and distributed boundaries."
date: 2023-12-30
lastVerified: 2027-01-02
tags: [foundations, databases, transactions, isolation, concurrency, "distributed-systems"]
---
# Transactions, isolation, and anomalies

## The short version

Default isolation levels are tuned for concurrency, not for your business invariants. PostgreSQL defaults to `READ COMMITTED`, MySQL InnoDB to `REPEATABLE READ`, and SQL Server and Oracle to `READ COMMITTED`. None of those defaults prevents **write skew**: two concurrent transactions read overlapping state, write different rows, and together commit a state neither would have allowed. Oracle's `SERIALIZABLE` does not prevent it either, because it is really Snapshot Isolation.

For a typical checkout on PostgreSQL, that leads to a short playbook:

- keep every checkout mutation inside one local transaction;
- decrement stock with a single conditional `UPDATE`;
- guard cross-row invariants (gift-card holds) with `SERIALIZABLE` plus a bounded retry on `SQLSTATE 40001`, or with `SELECT ... FOR UPDATE` on a shared anchor row;
- claim outbox rows with `SKIP LOCKED`;
- never hold a distributed (two-phase) commit across a payment provider or a broker.

The mental model in five lines:

1. **ACID is four different mechanisms:** write-ahead logging (WAL) and `fsync` deliver atomicity and durability; constraints plus application logic deliver consistency; multi-version concurrency control (MVCC), locking and Serializable Snapshot Isolation (SSI) deliver isolation.
2. **ANSI SQL-92 is incomplete:** it omits dirty writes (`P0`), lost updates (`P4`), read skew (`A5A`), and write skew (`A5B`), and permits stronger engine guarantees without specifying which anomaly must occur.
3. **Snapshot Isolation cannot stop write skew:** disjoint writes bypass First-Committer-Wins; stop it with SSI (`40001`), pessimistic row locks on a shared anchor row, or materialized conflict rows.
4. **Retries and lock ordering are mandatory code:** missing `40001` retry loops turn normal concurrency into 500s; inconsistent lock order turns normal traffic into `40P01` deadlocks.
5. **Local ACID beats distributed blocking:** avoid 2PC across services; bridge external side effects with the transactional outbox, idempotency keys, and sagas with semantic compensations.

This note covers single-node ACID, SQL isolation semantics, row, table and advisory locks, retries, and where local transactions end (two-phase commit versus outbox and saga). Replication topology and consensus are out of scope.

## Running example: a storefront's concurrency arithmetic

Northloom is a made-up direct-to-consumer storefront, used here to ground the decisions. None of its numbers is a measurement. Rates are **per minute**, with the arithmetic shown:

| Input | Value | Basis | Derived rate / arithmetic |
| :--- | :--- | :--- | :--- |
| Monthly active users | `50M` MAU | Assumed | Context only; does not determine write contention. |
| Average page views | `20,000` / min | Assumed | `20,000 / 60 = 333.3` views/s (`1.2M`/hr). |
| Peak page views | `100,000` / min | Assumed (5× average) | `100,000 / 60 = 1,666.7` views/s during drops. |
| Catalog size | `20,000` SKUs, `100,000` variants | Assumed | Small lock-table footprint; hot-SKU skew drives contention, not table size. |
| Checkout starts (if `1.5%` of views) | `300` / min avg; `1,500` / min peak | Assumed (conversion funnel) | `20,000 × 0.015 = 300/min` (`5/s`); `100,000 × 0.015 = 1,500/min` (`25/s`). |
| Hot-SKU share during a flash drop | `40%` of peak checkouts on `1` SKU | Assumed (skewed launch) | `1,500 × 0.40 = 600/min` (`10` attempts/s on one row). |
| Gift-card checkouts (if `8%` of checkouts) | `24` / min avg; `120` / min peak | Assumed (payment mix) | `300 × 0.08 = 24/min` (`0.4/s`); `1,500 × 0.08 = 120/min` (`2/s`). |

**Why these numbers force the design:** `10` checkouts/s on one hot SKU row is trivial for PostgreSQL's CPU, yet fatal for naive `SELECT` → compute → `UPDATE` code under `READ COMMITTED`—without row locking or an atomic conditional `UPDATE`, concurrent buyers can interleave between the read and the write and oversell. Conversely, `2` gift-card redemptions/s across thousands of cards has almost no contention between cards, so `SERIALIZABLE` or a lock on the card row costs almost no throughput and closes the double-spend race.

## ACID realities: four separate mechanisms

Each letter in ACID addresses a different failure mode and relies on a different subsystem:

| Property | Failure addressed | Primary mechanism | Common misconception |
| :--- | :--- | :--- | :--- |
| **Atomicity** | Crash or error mid-transaction leaving partial writes | Write-Ahead Logging (WAL) undo/redo, or shadow paging | Does not imply isolation from concurrent readers. |
| **Consistency** | Invalid state violating domain rules | DDL constraints (`PK`, `FK`, `UNIQUE`, `CHECK`) + application logic | The DB cannot infer business intent (e.g., crediting an account twice satisfies all types and constraints). |
| **Isolation** | Concurrent transactions observing anomalies | MVCC, Two-Phase Locking (2PL), SSI | "ACID database" does not mean `SERIALIZABLE` by default. |
| **Durability** | Losing committed writes on crash or power loss | `fsync()` on WAL + optional synchronous replication | OS `write()` success is only page cache, not durable storage. |

### Atomicity and recovery: WAL, ARIES, and shadow paging

**Core rule:** log first, apply later. A transaction's changes are appended sequentially to the WAL before dirty data pages are modified in place on disk, and the `COMMIT` record must reach durable storage before acknowledging the client. Sequential appends, **group commit** (batching multiple commits into one `fsync()`), and lazy data-page checkpointing make WAL substantially faster than synchronous random page writes.

- **PostgreSQL WAL specifics:** default WAL segments are `16 MB` (fixed at `initdb`, configurable via `--wal-segsize`; [PostgreSQL WAL Internals](https://www.postgresql.org/docs/current/wal-internals.html)). `wal_level` sets log detail (`minimal`, `replica`, or `logical`). `commit_delay` and `commit_siblings` tune synchronous group commit—ignored when `synchronous_commit = off` ([PostgreSQL Async Commit](https://www.postgresql.org/docs/current/wal-async-commit.html)).
- **ARIES recovery (Mohan et al., 1992):** the blueprint for many WAL engines executes three phases after a crash—"repeating history" before selective rollback:
  1. **Analysis:** scan forward from the last checkpoint to find active transactions and dirty pages at crash time.
  2. **Redo:** replay all logged changes (including uncommitted transactions) to rebuild the exact crash-time state.
  3. **Undo:** walk backward through uncommitted transactions, applying undo records and emitting **Compensation Log Records (CLRs)** so a second crash during recovery never re-undoes completed undo steps.
- **Not every WAL engine runs all three phases:** PostgreSQL replays redo but has no ARIES undo pass. Tuple versions written by aborted or crashed transactions are never visible under MVCC, and `VACUUM` removes them later.
- **Shadow paging alternative:** maintain a current page table and a stable shadow page table, swapping pointers atomically on commit (no undo phase). LMDB's copy-on-write B-tree uses this idea. SQLite's default rollback journal is the opposite arrangement: it saves the original pages (an undo log) and updates the database file in place. Most write-heavy OLTP engines prefer WAL to avoid page copying, fragmentation, and garbage-collection overhead.

### Durability knobs: `fsync`, `synchronous_commit`, and InnoDB log flush

OS page caches buffer writes; power loss wipes unflushed buffers. Calling `fsync()` forces data to stable media. Its cost varies enormously with the device (flash versus spinning disk, with or without a power-loss-protected write cache), so measure it on your own hardware with [`pg_test_fsync`](https://www.postgresql.org/docs/current/pgtestfsync.html).

**PostgreSQL durability matrix** ([PostgreSQL Async Commit](https://www.postgresql.org/docs/current/wal-async-commit.html)):

| Setting | Durability | Failure behavior | Where it belongs |
| :--- | :--- | :--- | :--- |
| `fsync = on`, `synchronous_commit = on` | Full (default) | Committed = durable on disk | Orders, payments, inventory, ledgers |
| `fsync = on`, `synchronous_commit = off` | Bounded loss (`≤ 3 × wal_writer_delay`, default `200 ms` → `~600 ms` window) | Loses recent commits on crash; **no corruption**. Utility DDL (`DROP TABLE`) and `PREPARE TRANSACTION` still force sync commit. | Non-financial telemetry or session updates where sub-second loss is acceptable |
| `fsync = off` | None | **Unrecoverable on-disk corruption** on OS crash/power loss | Throwaway CI / scratch benchmarks only |

**PostgreSQL's 2018 `fsync()` surprise:** Linux can mark dirty pages clean after a failed writeback, so retrying a failed `fsync()` can falsely return success while data is permanently lost ([LWN](https://lwn.net/Articles/752063/)). Since PostgreSQL 11.2 and the matching minor releases of older branches (Feb 2019), [`data_sync_retry`](https://www.postgresql.org/docs/current/runtime-config-error-handling.html#GUC-DATA-SYNC-RETRY) defaults to `off`—PostgreSQL immediately triggers `PANIC` on `fsync()` error and recovers from WAL instead of trusting page-cache state.

**MySQL InnoDB durability ([`innodb_flush_log_at_trx_commit`](https://dev.mysql.com/doc/refman/8.4/en/innodb-parameters.html#sysvar_innodb_flush_log_at_trx_commit)):**

| Value | Behavior at commit | Loss window on crash |
| :--- | :--- | :--- |
| `1` (default) | Writes redo log buffer and flushes to disk on every commit | None (full ACID) |
| `2` | Writes to OS page cache at commit; flushes ~once per second | Up to `~1 s` on OS crash or power loss (survives `mysqld` process crash) |
| `0` | Writes and flushes redo log ~once per second | Up to `~1 s` on `mysqld` or OS crash |

### Consistency vs isolation

DDL constraints guarantee structural validity (`balance >= 0`, foreign keys, uniqueness), while **application code** owns domain consistency across statements and business intent:

```sql
-- Satisfies every database constraint, still violates business intent
UPDATE accounts SET balance = balance + 100 WHERE id = 'A';
UPDATE accounts SET balance = balance + 100 WHERE id = 'A'; -- Duplicate credit!
```

Even with bug-free single-transaction logic, concurrent transactions can violate cross-row invariants unless **isolation** prevents interleavings that break serializability.

## MVCC mechanics across engines

Engines combine two concurrency-control families: **Two-Phase Locking (2PL)** (acquire shared/exclusive locks before access, hold until commit; readers block writers and writers block readers) and **Multi-Version Concurrency Control (MVCC)** (keep multiple row versions so readers inspect a consistent snapshot without blocking writers). Modern OLTP databases are **hybrids**: MVCC for read/write concurrency, locks for write/write conflicts (plus predicate/range locks where true serializability is required).

| Engine | Version storage | Hidden row metadata | Cleanup mechanism | Snapshot timing (default / RR) |
| :--- | :--- | :--- | :--- | :--- |
| **PostgreSQL** | In-table **heap** (old + new tuples share data pages) | `xmin`, `xmax`, `cmin`/`cmax` | `VACUUM` / autovacuum | RC: per statement · RR/SER: first non-control statement in tx |
| **MySQL InnoDB** | Separate **undo logs** (rollback segments) | `DB_TRX_ID`, `DB_ROLL_PTR` | Background purge threads | RC: per statement · RR: first consistent plain `SELECT` |
| **SQL Server** | Version store in **`tempdb`**, or in the user database when Accelerated Database Recovery is on (RCSI / Snapshot) | Version pointer in row header | Background cleanup task | RC locking (default) · RCSI: per statement · Snapshot: tx start |
| **Oracle** | **Undo tablespace** | Transaction/SCN rollback pointers | Automatic undo retention | RC: per statement · `SERIALIZABLE` (SI): tx start |

### PostgreSQL MVCC details

- Every tuple carries `xmin` (creating transaction ID) and `xmax` (deleting/updating transaction ID, `0` if live). Visibility checks compare `xmin`/`xmax` against the transaction's snapshot and commit log.
- Because dead tuples live inside table heap pages, heavy update workloads rely on `autovacuum` to reclaim space and freeze old transaction IDs (preventing 32-bit XID wraparound).
- Even an `UPDATE` that changes no values writes a new tuple version (MySQL, by contrast, [does not update a column set to its current value](https://dev.mysql.com/doc/refman/8.4/en/update.html)). A HOT (Heap-Only Tuple) update still writes that version; it only avoids new index entries, when no indexed column changes and the new version fits on the same page.

### MySQL InnoDB MVCC details

- Current rows stay clean in the clustered index B-tree; older versions live in undo log chains reached via `DB_ROLL_PTR`. Long-running transactions force readers to traverse long undo chains and block purge threads from freeing history.
- **Critical split between reads:** plain `SELECT` performs a **consistent nonlocking read** (uses MVCC snapshot), whereas `SELECT ... FOR UPDATE`, `SELECT ... FOR SHARE`, `UPDATE`, and `DELETE` are **locking reads** that read the latest committed version and acquire **record locks**, **gap locks**, or **next-key locks** (record + preceding gap).

### SQL Server and Oracle MVCC details

- **SQL Server:** defaults to pessimistic locking `READ COMMITTED`. Enabling `READ_COMMITTED_SNAPSHOT ON` switches default `READ COMMITTED` to optimistic MVCC using row versions; enabling `ALLOW_SNAPSHOT_ISOLATION ON` adds transaction-level Snapshot Isolation. Both add version-store I/O and space pressure, in `tempdb` by default or in the user database when [Accelerated Database Recovery](https://learn.microsoft.com/en-us/sql/relational-databases/accelerated-database-recovery-concepts) is on.
- **Oracle:** always uses MVCC undo segments (never blocks readers, never dirty-reads). It implements only `READ COMMITTED`, `SERIALIZABLE` (which is **Snapshot Isolation**, raising `ORA-08177` on write-write conflict; [Oracle Concepts](https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html)), and `READ ONLY`—not `READ UNCOMMITTED` or `REPEATABLE READ`.

## Isolation anomalies and formal taxonomies

ANSI SQL-92 tried to define four isolation levels by banning three anomalies (`A1`–`A3`). **Berenson et al. (1995)** (*A Critique of ANSI SQL Isolation Levels*) proved those prose definitions were ambiguous and missed critical anomalies like dirty writes, lost updates, read skew, and write skew. **Adya (1999)** replaced locking-flavored prose with implementation-independent **dependency graph cycles** (`G0`–`G2`).

| Anomaly | ANSI SQL-92 | Berenson (1995) | Adya (1999) | Concrete failure example |
| :--- | :--- | :--- | :--- | :--- |
| **Dirty Write** | Omitted | `P0` | `G0` (Write Cycle) | T1 sets `x=1, y=1`; T2 sets `x=2, y=2` interleaved → final state `x=1, y=2` (inconsistent pair). |
| **Dirty Read** | `A1` | `P1` (broad) | `G1a` (aborted), `G1b` (intermediate), `G1c` (circular info flow) | T1 writes `balance=500`, T2 reads `500`, T1 rolls back → T2 acted on phantom money. |
| **Non-Repeatable (Fuzzy) Read** | `A2` | `P2` | `G2-item` (subset) | T1 reads `price=100`, T2 commits `price=120`, T1 re-reads `120` in the same tx. |
| **Phantom Read** | `A3` | `P3` | `G2` (predicate anti-dep) | T1 runs `COUNT(*) WHERE amount > 100` (`1`), T2 inserts `200` and commits, T1 re-runs (`2`). |
| **Lost Update** | Omitted | `P4` | `G2-item` variant | T1 and T2 read `stock=10`, both compute `9` in app memory and write `9` (should be `8`). |
| **Read Skew** | Omitted | `A5A` | `G2-item` | T1 reads `x=50` (initially `x=50, y=50`); T2 transfers `10` (`x=40, y=60`) and commits; T1 reads `y=60` → sees sum `110`. |
| **Write Skew** | Omitted | `A5B` | `G2` (anti-dep cycle) | Two doctors check `COUNT(*) = 2`, both delete their own row → `0` on call; two gift-card holds check `SUM = 0`, both insert `$80` → `$160` held on a `$100` card. |

### Why Snapshot Isolation misses write skew

Berenson et al. showed that Snapshot Isolation prevents `P0`, `P1`, `P4`, `A5A`, and the strict re-read phantom `A3`, yet permits `A5B` and predicate-based (`P3`-style) write skew. **Fekete et al. (2005)** (*Making Snapshot Isolation Serializable*, ACM TODS) later characterized, with dependency graphs, when an SI execution is not serializable:

- Snapshot Isolation enforces **First-Committer-Wins** only on **write-write** conflicts (overlapping modified rows).
- Write skew creates an **rw-antidependency cycle** (`T1` reads what `T2` later overwrites, AND `T2` reads what `T1` later overwrites) with **disjoint write sets**.
The classic example is two doctors who may each go off call only if someone else stays:

```sql
-- on_call has Alice and Bob for shift 'tonight'. REPEATABLE READ is Snapshot Isolation in PostgreSQL.
-- T1
BEGIN ISOLATION LEVEL REPEATABLE READ;
-- T2
BEGIN ISOLATION LEVEL REPEATABLE READ;
-- T1
SELECT COUNT(*) FROM on_call WHERE shift = 'tonight';            -- 2
-- T2
SELECT COUNT(*) FROM on_call WHERE shift = 'tonight';            -- also 2
-- T1
DELETE FROM on_call WHERE doctor = 'Alice' AND shift = 'tonight';
-- T2
DELETE FROM on_call WHERE doctor = 'Bob' AND shift = 'tonight';  -- different row, no conflict
-- T1
COMMIT;                                                          -- succeeds
-- T2
COMMIT;                                                          -- also succeeds: nobody is on call
```

The same bug appears in PostgreSQL's own [13.2 documentation example](https://www.postgresql.org/docs/current/transaction-iso.html): transaction A reads `SUM(value) WHERE class = 1` (`30`) and inserts into `class = 2`, while transaction B reads `SUM(value) WHERE class = 2` (`300`) and inserts into `class = 1`. Under `REPEATABLE READ`, both commit; no serial order produces `(30, 300)`. Under `SERIALIZABLE`, one aborts with `ERROR: could not serialize access due to read/write dependencies among transactions` (`SQLSTATE 40001`).

## ANSI SQL-92 vs real-engine isolation matrix

The SQL standard defines the **minimum** anomalies each level must forbid—engines may be stricter, and implementations diverge sharply:

| Engine / Level | Dirty Read (`A1`) | Non-Repeatable (`A2`) | Phantom (`A3`) | Lost Update (`P4`) | Write Skew (`A5B`) | Default / Implementation note |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **ANSI SQL-92: Read Uncommitted** | Possible | Possible | Possible | Possible | Possible | Theoretical baseline |
| **ANSI SQL-92: Read Committed** | Prevented | Possible | Possible | Possible | Possible | Standard minimum |
| **ANSI SQL-92: Repeatable Read** | Prevented | Prevented | Possible | Possible | Possible | Standard minimum |
| **ANSI SQL-92: Serializable** | Prevented | Prevented | Prevented | Prevented | Prevented | Equivalent to serial execution |
| **PostgreSQL: Read Uncommitted** | **Prevented** | Possible | Possible | Possible | Possible | Internally identical to `READ COMMITTED` |
| **PostgreSQL: Read Committed** *(default)* | Prevented | Possible | Possible | Possible | Possible | Statement snapshot; re-eval on row lock wait |
| **PostgreSQL: Repeatable Read** | Prevented | Prevented | **Prevented** | Prevented (`40001`) | **Possible** | True Snapshot Isolation; no phantom reads |
| **PostgreSQL: Serializable** | Prevented | Prevented | Prevented | Prevented (`40001`) | **Prevented (`40001`)** | **SSI** (non-blocking `SIReadLock` predicate tracking) |
| **MySQL InnoDB: Read Uncommitted** | **Possible** | Possible | Possible | Possible | Possible | Nonlocking reads see uncommitted data |
| **MySQL InnoDB: Read Committed** | Prevented | Possible | Possible | Possible | Possible | Statement snapshot; gap locks disabled except FK/dup-key |
| **MySQL InnoDB: Repeatable Read** *(default)* | Prevented | Prevented | **Prevented** (gap/next-key on locking reads) | Possible (plain SELECT + blind UPDATE) | **Possible** (plain SELECT) | Snapshot plain reads + next-key locks for locking reads |
| **MySQL InnoDB: Serializable** | Prevented | Prevented | Prevented | Prevented | Prevented | Strict 2PL: plain `SELECT` becomes `FOR SHARE` when `autocommit=0` |
| **SQL Server: Read Committed** *(default)* | Prevented | Possible | Possible | Possible | Possible | Locking by default; MVCC with `READ_COMMITTED_SNAPSHOT ON` |
| **SQL Server: Snapshot** | Prevented | Prevented | Prevented | Prevented ([`3960`](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-transaction-isolation-level-transact-sql)) | **Possible** | Requires `ALLOW_SNAPSHOT_ISOLATION ON`; row versions in `tempdb` (user database with ADR) |
| **SQL Server: Serializable** | Prevented | Prevented | Prevented | Prevented | Prevented | Pessimistic key-range locks |
| **Oracle: Read Committed** *(default)* | Prevented | Possible | Possible | Possible | Possible | Undo-segment MVCC |
| **Oracle: Serializable** | Prevented | Prevented | Prevented | Prevented ([`ORA-08177`](https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html)) | **Possible** | **Snapshot Isolation, NOT true serializability** |

The PostgreSQL rows can be reproduced with two `psql` sessions; the other engines' rows follow their documentation.

Four surprises in that matrix:

1. **PostgreSQL `READ UNCOMMITTED`** silently executes as `READ COMMITTED`—you cannot get dirty reads in PostgreSQL ([PG 13.2](https://www.postgresql.org/docs/current/transaction-iso.html)).
2. **PostgreSQL `REPEATABLE READ`** prevents phantom reads (stronger than ANSI SQL-92) and rejects concurrent updates with `40001`, yet still permits write skew. (Prior to PostgreSQL 9.1, requesting `SERIALIZABLE` actually gave this SI behavior.)
3. **MySQL InnoDB `REPEATABLE READ`** prevents phantoms on locking reads via next-key/gap locks, **but plain `SELECT`s use MVCC snapshots without locks**—so write skew can still commit unless you add `FOR UPDATE` / `FOR SHARE` or switch to `SERIALIZABLE`.
4. **Oracle `SERIALIZABLE`** is Snapshot Isolation; it raises `ORA-08177` on concurrent row updates but permits disjoint-row write skew unless paired with `FOR UPDATE` or materialized conflict rows.

## Anomaly schedules in PostgreSQL

The matrix says what each level forbids. This is what actually happens when two connections, `T1` and `T2`, interleave their statements. The last column is `READ COMMITTED` with explicit `SELECT ... FOR UPDATE` on the rows read.

| Schedule | `READ COMMITTED` | `REPEATABLE READ` | `SERIALIZABLE` | `READ COMMITTED` + `FOR UPDATE` |
| :--- | :--- | :--- | :--- | :--- |
| **Dirty read** | Prevented | Prevented | Prevented | Prevented |
| **Non-repeatable read** | Happens | Prevented | Prevented | Prevented: the writer waits |
| **Lost update** (new value computed in the app) | Happens: both commit, one decrement vanishes | `T2` gets `40001` | `T2` gets `40001` | Prevented: `T2` waits, then reads `T1`'s value |
| **Phantom read** | Happens | Prevented | Prevented | Happens: no gap locks, so the insert goes through |
| **Write skew**, on-call doctors | Both commit: nobody on call | Both commit: nobody on call | `T2` gets `40001` | Prevented if both lock the rows they count |
| **Write skew**, gift-card holds | Both commit: `$160` held on `$100` | Both commit: `$160` held on `$100` | `T2` gets `40001` | Needs a lock on a parent (anchor) row |

The gift-card case is the nasty one, because `T1` and `T2` only ever insert new rows. There is nothing for `FOR UPDATE` to lock:

```mermaid
sequenceDiagram
    participant T1
    participant DB as PostgreSQL
    participant T2
    T1->>DB: BEGIN
    T2->>DB: BEGIN
    T1->>DB: SELECT SUM of holds on card 1
    DB-->>T1: 0
    T2->>DB: SELECT SUM of holds on card 1
    DB-->>T2: 0
    T1->>DB: INSERT hold of 80
    T2->>DB: INSERT hold of 80
    T1->>DB: COMMIT
    DB-->>T1: ok
    T2->>DB: COMMIT
    alt REPEATABLE READ or lower
        DB-->>T2: ok, 160 held on a 100 card
    else SERIALIZABLE
        DB-->>T2: 40001, retry from BEGIN
    end
```

Locking the card row gives the two transactions something to queue on:

```mermaid
sequenceDiagram
    participant T1
    participant DB as PostgreSQL
    participant T2
    T1->>DB: SELECT gift card 1 FOR UPDATE
    DB-->>T1: row locked
    T2->>DB: SELECT gift card 1 FOR UPDATE
    Note over DB,T2: T2 waits
    T1->>DB: SUM is 0, INSERT 80, COMMIT
    DB-->>T2: lock granted
    T2->>DB: SELECT SUM of holds on card 1
    DB-->>T2: 80
    T2->>DB: only 20 left, ROLLBACK
```

> [!WARNING]
> The anchor-row fix relies on `READ COMMITTED`, where the `SUM` is a new statement with a new snapshot. Under `REPEATABLE READ`, `T2` took its snapshot at its first statement, before `T1` committed. It gets the lock (the card row was locked, not changed, so there is no `40001`), reads a sum of `0`, and oversells the card. If you need the pattern there, have both transactions `UPDATE` the anchor row, for example a `reserved` column, which turns the race into a `40001`.

## Optimistic vs pessimistic concurrency control

Pick the **simplest** mechanism that enforces the invariant without adding unneeded blocking or retry overhead:

| Pattern | SQL shape | Best for | Tradeoff / trap |
| :--- | :--- | :--- | :--- |
| **Atomic conditional `UPDATE`** | `UPDATE inventory SET available = available - $2 WHERE sku_id = $1 AND available >= $2` | Single-row counters, balances, stock decrements | Zero extra round trip, minimal lock hold. Cannot span multi-table rules alone. |
| **Optimistic version column (CAS)** | `UPDATE items SET price = $p, version = version + 1 WHERE id = $1 AND version = $2` | Low-contention user edits across HTTP think-time | Check `rowCount === 1`; `0` means stale write (retry/409). Thrashing under hot-row contention. |
| **Pessimistic row lock (`FOR UPDATE`)** | `SELECT ... FROM gift_cards WHERE id = $1 FOR UPDATE` | Multi-step read-then-write within one DB tx; anchor-row write-skew fix | Marks locked tuples on disk in PG ([PG 13.3](https://www.postgresql.org/docs/current/explicit-locking.html)). Risk of lock waits and deadlocks. |
| **Weaker row lock (`FOR NO KEY UPDATE`)** | `SELECT ... FOR NO KEY UPDATE` | Updating non-key columns while allowing concurrent FK inserts (`FOR KEY SHARE`) | PostgreSQL's `UPDATE` takes it automatically when no column usable by a foreign key changes. |
| **Queue claim (`SKIP LOCKED`)** | `SELECT id FROM outbox WHERE status = 'pending' ORDER BY id LIMIT 10 FOR UPDATE SKIP LOCKED` | Concurrent workers draining independent jobs/outbox rows | **Intentionally inconsistent view**—never use for financial balances or inventory counts. |
| **Fail-fast lock (`NOWAIT`)** | `SELECT ... FOR UPDATE NOWAIT` | Interactive UX flows that should return `409 Conflict` instead of queuing | Must handle lock-not-available error (`55P03`). |
| **Advisory locks** | `pg_advisory_xact_lock(key)` / `pg_advisory_lock(key)` | Coordinating external resources or non-row keys without a backing row | Application-enforced only; shares memory pool sized by `max_locks_per_transaction × (max_connections + max_prepared_transactions)`. |
| **SSI (`SERIALIZABLE`)** | `BEGIN ISOLATION LEVEL SERIALIZABLE` | Complex cross-table invariants where finding every lock target is error-prone | Requires bounded `40001` retry loop; watch seq-scan `SIReadLock` escalation. |

### PostgreSQL row-level lock compatibility matrix

From [PostgreSQL 13.3 Table 13.3](https://www.postgresql.org/docs/current/explicit-locking.html) (`X` = conflict / waits):

| Requested \ Current | `FOR KEY SHARE` | `FOR SHARE` | `FOR NO KEY UPDATE` | `FOR UPDATE` |
| :--- | :--- | :--- | :--- | :--- |
| **`FOR KEY SHARE`** | — | — | — | `X` |
| **`FOR SHARE`** | — | — | `X` | `X` |
| **`FOR NO KEY UPDATE`** | — | `X` | `X` | `X` |
| **`FOR UPDATE`** | `X` | `X` | `X` | `X` |

### Subtle PostgreSQL traps to know

- **`READ COMMITTED` re-evaluation quirk:** when `UPDATE` / `DELETE` / `SELECT FOR UPDATE` waits on a row lock in `READ COMMITTED`, PostgreSQL re-evaluates the `WHERE` clause against the newly committed version of *that row*—not a fresh snapshot of other tables. A single `DELETE FROM website WHERE hits = 10` racing with a concurrent `UPDATE website SET hits = hits + 1` (initial rows: `hits=9` and `hits=10`) can skip both the old `9` and the updated `11`, deleting zero rows even though a row with `hits = 10` existed before and after ([PG 13.2](https://www.postgresql.org/docs/current/transaction-iso.html)).
- **`INSERT ... ON CONFLICT` & `MERGE`:** under `READ COMMITTED`, `ON CONFLICT DO UPDATE` (and `ON CONFLICT DO SELECT` in PostgreSQL 19+) guarantee returning or updating the conflicting row. `ON CONFLICT DO NOTHING` may skip a row because of a committed conflicting row that its snapshot cannot see, and `MERGE` does not carry the same atomic insert-or-update guarantee under concurrent conflicts.
- **Advisory lock `LIMIT` pitfall:** PostgreSQL does not guarantee `LIMIT` executes before a locking function in the `SELECT` list. Wrap it in a subquery ([PG 13.3](https://www.postgresql.org/docs/current/explicit-locking.html)):

```sql
-- DANGER: may acquire far more than 100 session locks before LIMIT applies
SELECT pg_advisory_lock(id) FROM jobs WHERE id > 12345 LIMIT 100;

-- SAFE: subquery bounds rows before acquiring advisory locks
SELECT pg_advisory_lock(q.id) FROM (
  SELECT id FROM jobs WHERE id > 12345 ORDER BY id LIMIT 100
) q;
```

- **Sequences are non-transactional:** `nextval()` / `serial` increments are immediately visible across sessions and never roll back on transaction abort. Never use raw sequences for gapless invoice numbering.
- **MySQL InnoDB gap locks under `REPEATABLE READ`:** a locking range read (`SELECT * FROM orders WHERE amount > 100 FOR UPDATE`) locks both matching index records **and** the gaps between them (next-key locks), blocking inserts into that range. Under `READ COMMITTED`, InnoDB disables gap locks except for foreign-key and duplicate-key checks.

## SSI retry discipline (`SQLSTATE 40001`)

PostgreSQL's **Serializable Snapshot Isolation (SSI)** (Cahill et al., 2008; Ports & Grittner, 2012) avoids strict 2PL read blocking by attaching non-blocking **`SIReadLock`** predicate locks to accessed tuples, index pages, or relations (visible in `pg_locks`), then aborting transactions that form a dangerous rw-antidependency structure.

Two SQLSTATEs are worth retrying, and `40001` arrives in two flavours ([Appendix A](https://www.postgresql.org/docs/current/errcodes-appendix.html)):

| SQLSTATE | Name / Message | When it fires | Retry? |
| :--- | :--- | :--- | :--- |
| **`40001`** | `serialization_failure` — *"could not serialize access due to concurrent update"* | `REPEATABLE READ` when modifying/locking a row changed after snapshot start | **Yes** — restart full tx from `BEGIN` |
| **`40001`** | `serialization_failure` — *"could not serialize access due to read/write dependencies among transactions"* | `SERIALIZABLE` (SSI) when an rw-antidependency cycle (or false positive) is detected | **Yes** — restart full tx from `BEGIN` |
| **`40P01`** | `deadlock_detected` | Lock-wait cycle between two or more transactions | **Yes** — bounded backoff; fix lock ordering root cause |

### Rules for a safe retry loop

1. **Always restart from `BEGIN`:** retrying a single statement after `40001` fails or keeps the stale snapshot.
2. **Never place irreversible external side effects inside the retry block:** charging a card, sending an email, or publishing to Kafka inside the DB transaction duplicates effects on retry. Commit an **outbox row** instead.
3. **Bound attempts + exponential backoff with jitter:** something like `3–5` attempts with jittered backoff, tuned against your latency budget, so contending retries do not synchronize into a retry storm.
4. **Never trust read results from a `SERIALIZABLE` transaction before `COMMIT` succeeds:** even read-only transactions can read anomalous values that would be invalidated by aborting a writer—unless opened with `BEGIN ISOLATION LEVEL SERIALIZABLE READ ONLY DEFERRABLE` (which may wait for a guaranteed-safe snapshot with zero abort risk).

### Every writer has to be `SERIALIZABLE`

SSI only tracks dependencies between serializable transactions. Run the gift-card schedule with `T1` at `SERIALIZABLE` and `T2` at `READ COMMITTED` and both commit: `$160` is held on a `$100` card. The guarantee holds when **all** writes, and all reads that need a consistent view, run `SERIALIZABLE` ([PG 13.4](https://www.postgresql.org/docs/current/applevel-consistency.html)). Setting `default_transaction_isolation` for the application role is safer than remembering it at each call site. The same page notes that this protection does not extend to hot standbys or logical replicas, so invariant checks belong on the primary.

### Reference retry wrapper (TypeScript)

```ts
type DbClient = {
  query(sql: string, params?: unknown[]): Promise<unknown>;
  release(): void;
};

const RETRYABLE_SQLSTATES = new Set(['40001', '40P01']);

export async function runSerializable<T>(
  pool: { connect(): Promise<DbClient> },
  fn: (client: DbClient) => Promise<T>,
  maxAttempts = 4,
): Promise<T> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const result = await fn(client); // Pure DB work only; write outbox row for side effects
      await client.query('COMMIT');
      return result;
    } catch (err: unknown) {
      await client.query('ROLLBACK').catch(() => undefined);
      const code = (err as { code?: string })?.code;
      if (!code || !RETRYABLE_SQLSTATES.has(code) || attempt === maxAttempts) {
        throw err;
      }
    } finally {
      client.release();
    }
    // Back off after releasing the pooled connection, so sleeping retries do not drain the pool.
    // Exponential backoff with full jitter. The 20 ms base is a starting guess: tune it.
    const capMs = Math.min(200, 20 * 2 ** (attempt - 1));
    await new Promise((r) => setTimeout(r, Math.random() * capMs));
  }
  throw new Error('unreachable');
}
```

### PostgreSQL SSI tuning checklist (from official docs)

- Declare read-only transactions `READ ONLY` (and `DEFERRABLE` for heavy reporting snapshots that must not abort).
- Pool connections tightly—high active concurrency amplifies conflict graphs.
- Keep transactions short; enforce `idle_in_transaction_session_timeout` so abandoned sessions do not pin snapshots or `SIReadLock`s.
- Remove redundant `SELECT ... FOR UPDATE` inside `SERIALIZABLE` transactions unless contention warrants pessimistic blocking.
- **Avoid sequential scans inside SSI:** a sequential scan always escalates to a **relation-level `SIReadLock`**, turning unrelated writes into false-positive `40001` aborts. Index predicates (and tune `random_page_cost` if needed).
- Monitor `max_pred_locks_per_transaction`—running out of predicate-lock memory coerces page locks into relation-level locks, spiking abort rates.

## Deadlocks and lock ordering

A deadlock occurs when two transactions hold locks the other requests in a cycle—either at row level or table level ([PG 13.3](https://www.postgresql.org/docs/current/explicit-locking.html)):

```sql
-- T1 updates 11111 then 22222; T2 updates 22222 then 11111 => 40P01 deadlock!
-- Fix: ALWAYS sort target IDs before locking or updating
SELECT id, balance FROM accounts
WHERE id IN ($1, $2)
ORDER BY id ASC
FOR UPDATE;
```

- **Table-level lock queue trap:** only `ACCESS EXCLUSIVE` blocks plain `SELECT` (`ACCESS SHARE`), but a waiting lock request generally makes later conflicting requests queue behind it, which prevents writer starvation. An `ALTER TABLE` requesting `ACCESS EXCLUSIVE` waits behind one slow reporting `SELECT`, and **every subsequent `SELECT` queues behind the `ALTER TABLE`**, stalling the whole table. Always set a short `lock_timeout` (e.g., `2s`) around DDL migrations and retry safely.
- **Defense stack:** (1) deterministic lock acquisition order across all services, (2) short transactions with zero network I/O while holding locks, (3) bounded `lock_timeout` and `statement_timeout`, (4) `deadlock_timeout` (detection interval, not a wait cap), and (5) `40P01` retry handling.

## Distributed transaction boundaries

When writes span multiple databases, brokers, or external APIs (e.g., Stripe + PostgreSQL + Kafka), a single local ACID transaction cannot cover them all.

| Approach | Consistency | Failure / blocking behavior | Typical latency penalty | Production fit |
| :--- | :--- | :--- | :--- | :--- |
| **Two-Phase Commit (2PC / XA)** | Strong atomic commit | **Blocking:** if coordinator crashes after `PREPARE`, `YES`-voters hold locks until recovery (Gray's blocking problem). | `2+` extra RTTs + durable fsyncs per phase | Narrow: tightly coupled batch/legacy XA; avoid across microservices. |
| **Three-Phase Commit (3PC, Skeen 1981)** | Strong under fail-stop + reliable network | **Still blocks or diverges under network partitions** and message delays. | `3+` RTTs | Rarely used in production. |
| **Spanner (TrueTime, [Corbett et al., 2012](https://research.google.com/archive/spanner-osdi2012.pdf))** | External consistency (strict serializability) | `TT.now()` returns `[earliest, latest]` (original paper: `1–7 ms` ε over 30 s poll); commit wait blocks until `earliest > commit_ts`. | `~2 × ε` commit wait + WAN Paxos RTT | Multi-region systems requiring global serializable SQL on managed/specialized clocks. |
| **CockroachDB ([HLC + NTP](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer.html))** | Serializable (global) | Uncertainty-window read restarts; nodes shut down if drift nears `max-offset` limit. | Higher restart rate than TrueTime under contention | Spanner-style SQL without atomic clock hardware. |
| **Calvin (Thomson et al., 2012)** | Deterministic serializability | Replicated sequencer log; no 2PC coordinator blocking. **Requires read/write sets known upfront** (no interactive SQL). | Batching interval + Raft/Paxos RTT | Partitioned non-interactive stored procedures. |
| **Transactional Outbox (+ CDC or poll)** | Local ACID + **at-least-once** async delivery | Zero 2PC blocking; broker outages queue rows safely in DB. Consumers must be idempotent. | Async relay lag (ms–s) | **Default for DB + message broker dual-writes.** |
| **Saga (orchestrated / choreographed)** | Eventual atomicity | **No cross-step isolation:** concurrent sagas see intermediate states. Requires semantic compensations (refund, cancel—not `DELETE`). | Sum of local steps | **Default for multi-service checkout/fulfillment flows.** |
| **Idempotency Keys** | Safe at-least-once retry | Client sends unique key per logical attempt; server caches outcome (e.g., [Stripe](https://docs.stripe.com/api/idempotent_requests) retains keys ≥ 24 h). | 1 key lookup | **Mandatory at payment/external HTTP boundaries.** |

### Two-Phase Commit (2PC) blocking failure

```mermaid
sequenceDiagram
    participant C as Coordinator
    participant P as Participants
    C->>P: Phase 1, PREPARE
    Note over P: Write the log, keep the locks
    P-->>C: VOTE YES
    Note over C: Coordinator crashes here
    Note over P: Cannot commit (no decision received)<br/>Cannot abort (others may have committed)<br/>Locks stay held until recovery
    C->>P: Phase 2 after recovery, COMMIT or ABORT
    P-->>C: ACK, locks released
```

### Transactional Outbox vs Dual-Write

```sql
-- ONE local ACID transaction: business row and event commit or roll back together
BEGIN;
  INSERT INTO orders (id, customer_id, status, total_cents)
  VALUES ($1, $2, 'PENDING', $3);

  INSERT INTO outbox (id, topic, payload, status)
  VALUES ($4, 'orders.created', $5::jsonb, 'pending');
COMMIT;
-- Separate poller (using SKIP LOCKED) or CDC (Debezium tailing WAL) publishes at-least-once.
```

Consumers record `event_id` in a `processed_events` table inside their own local transaction (`INSERT ... ON CONFLICT DO NOTHING`) to turn at-least-once delivery into idempotent state updates.

### Saga compensation rules

- **Orchestration** (central state machine, e.g., Temporal) simplifies observability and rollback order; **choreography** (event-driven) decouples small flows but obscures global state.
- **Design for semantic reversal, not mechanical undo:** you cannot un-send an email or un-charge a card; emit a cancellation email or issue a refund.
- **Guard missing isolation:** mark in-flight records with semantic locks (`status = 'PENDING_RESERVATION'`) so concurrent sagas do not double-commit the same inventory.

### Event sourcing (brief note)

Storing immutable domain events makes the event log itself the outbox and gives a full audit trail. Tradeoffs: projection lag for read models, replay cost, and careful event-schema evolution. Reserve it for audit-heavy ledgers or domains that query historical state transitions.

## Putting it together: inventory, checkout and gift cards

| Operation | Chosen strategy | Isolation level | Retry / failure policy | Rejected alternative & trigger to change |
| :--- | :--- | :--- | :--- | :--- |
| **Single-SKU inventory decrement** (up to `600`/min on the hot SKU) | Atomic conditional `UPDATE inventory SET available = available - $2 WHERE sku_id = $1 AND available >= $2` | `READ COMMITTED` | Check `rowCount === 1`; `0` → return out-of-stock immediately. | Rejected `SELECT` + app check (lost update race). Switch to pre-allocated shard buckets only if single-row lock wait exceeds p99 budget during flash drops. |
| **Multi-item cart reservation** | `SELECT ... FROM inventory WHERE sku_id = ANY($1) ORDER BY sku_id ASC FOR UPDATE` + conditional decrement | `READ COMMITTED` | Sort `sku_id` ascending to prevent `40P01`; retry `40P01` up to `3×`. | Rejected unsorted row updates (deadlocks under overlapping carts). |
| **Gift-card redemption** (disjoint `holds` inserts, `120`/min peak) | **`SERIALIZABLE` (SSI)** + `holds(card_id)` index (or `RC` + `SELECT ... FROM gift_cards WHERE id = $1 FOR UPDATE` anchor lock + atomic `reserved` column) | `SERIALIZABLE` (or `RC` + anchor lock) | Bounded `40001` retry loop (`max 4`, jittered backoff), restart from `BEGIN`. | Rejected `REPEATABLE READ` (commits write skew double-spend). Change anchor lock → `SERIALIZABLE` if cross-table coupon/loyalty rules join the invariant. |
| **Checkout + order + event publish** | Single local PG tx: order row + stock reservation + `idempotency_keys` row + `outbox` row; Stripe HTTP call **outside** DB tx using `Idempotency-Key` | `READ COMMITTED` (or `SERIALIZABLE` if gift card included) | Outbox relay polls with `SKIP LOCKED` (or WAL CDC). Saga compensation releases reservation on payment failure. | Rejected 2PC/XA across PG + Stripe + Kafka (blocking + external APIs do not speak XA). |
| **Catalog read & product page** | Plain MVCC `SELECT` (read replica acceptable if brief staleness tolerated) | `READ COMMITTED` | Never hold a transaction open across template rendering or downstream RPCs. | Rejected `SERIALIZABLE` (needless predicate-lock overhead on non-invariant reads). |

## Failure modes, rollout, and day-2 observability

### Failure modes and mitigations

| Failure mode | Mechanism | Mitigation |
| :--- | :--- | :--- |
| **Long transactions & MVCC bloat** | Open snapshot pins dead tuples (PostgreSQL) or undo history (InnoDB), blocking `VACUUM`/purge and risking XID wraparound. | Keep transactions short; enforce `statement_timeout` and `idle_in_transaction_session_timeout`; monitor autovacuum lag. |
| **`idle in transaction` lock/snapshot hold** | App fetches a DB row, then calls an HTTP API or waits on GC before committing. | Never perform network I/O inside an open transaction; set `idle_in_transaction_session_timeout` (for example `10–30s`). |
| **Missing `40001` retry loop** | Upgrading a path to `REPEATABLE READ` / `SERIALIZABLE` without catching `serialization_failure`. | Deploy and test retry middleware (including fault-injected `40001` tests) **before** raising isolation level. |
| **Relation-level `SIReadLock` storms** | Missing index forces a sequential scan inside `SERIALIZABLE`, coarsening predicate locks to the whole table. | Index every `WHERE` predicate in SSI queries; track abort rate and `pg_locks` (`mode = 'SIReadLock'`, `locktype = 'relation'`). |
| **Lock-order inversion deadlocks** | Two endpoints update rows `(A, B)` and `(B, A)` in opposite orders. | Canonical sorted ordering (`ORDER BY id ASC`) + `40P01` logging + retry. |
| **Assuming `REPEATABLE READ` stops write skew** | Teams treat PostgreSQL/InnoDB RR or Oracle `SERIALIZABLE` as true serializability. | Enforce explicit write-skew tests (two concurrent connections) in CI against the real engine. |
| **Disabling `fsync` in production** | Chasing write benchmarks with `fsync = off`. | Never disable `fsync`; evaluate `synchronous_commit = off` (or InnoDB `= 2`) only where bounded loss is approved. |
| **Treating `SKIP LOCKED` as consistent reporting** | Using `SKIP LOCKED` to sum balances or check stock quietly omits locked rows. | Restrict `SKIP LOCKED` strictly to work-queue claiming. |

### Safe rollout and rollback (raising isolation or changing locks)

1. **Deploy retry & telemetry first:** ship the `40001` / `40P01` retry wrapper, abort counter metrics, and structured deadlock logging while still running `READ COMMITTED`.
2. **Verify plans and indexes:** run `EXPLAIN (ANALYZE, BUFFERS)` on every statement in the target transaction and check for index scans (a sequential scan means a relation-level predicate lock). `ANALYZE` really executes the statement, so wrap writes in `BEGIN; ... ROLLBACK;`.
3. **Canary by key, not by request:** move `5%` → `25%` → `100%` of the target workflow to `SERIALIZABLE`, but choose by `card_id` (or whatever the invariant is keyed on). A request-level split lets a `READ COMMITTED` writer race a serializable one on the same card, which protects neither. The same applies while flipping back.
4. **Go/no-go & rollback trigger:** abort rollout and flip the flag back to `READ COMMITTED` + explicit `FOR UPDATE` anchor-row lock if `40001` retry exhaustion exceeds, say, `0.1%` (set it from your SLO), p99 commit latency breaks budget, or active lock wait queues grow monotonically. Rollback is immediate and requires **no schema migration or data rollback**.

### Day-2 observability

The thresholds below are starting guesses. Calibrate them against baseline traffic.

| Signal / metric | Engine source (PostgreSQL) | Actionable alert condition | Runbook action |
| :--- | :--- | :--- | :--- |
| **`40001` abort & retry-exhaustion rate** | App metrics + `pg_stat_database.xact_rollback` | Sustained retry exhaustion or spike in `40001` / committed ratio | Check for new seq scans (`SIReadLock` escalation), hot anchor rows, or missing `max_pred_locks_per_transaction`. |
| **Deadlock rate** | `pg_stat_database.deadlocks` + server logs (`log_lock_waits = on`) | Any recurring `40P01` pattern in checkout | Capture conflicting SQL pair from logs; enforce sorted lock order. |
| **Blocked & `idle in transaction` sessions** | `pg_stat_activity` (`state = 'idle in transaction'`, `wait_event_type = 'Lock'`) | Session `idle in transaction` `> 30s` or lock-wait queue climbing | Identify caller, terminate offending session if blocking checkout, fix HTTP-in-tx leak. |
| **Predicate locks (`SIReadLock`)** | `pg_locks WHERE mode = 'SIReadLock'` | Sudden jump in `locktype = 'relation'` entries | Add missing index or narrow transaction scope. |
| **Dead-tuple bloat & XID age** | `pg_stat_user_tables` (`n_dead_tup`), `age(datfrozenxid)` | Autovacuum falling behind on hot tables or XID age climbing toward wraparound | Find longest-running snapshot in `pg_stat_activity`, tune table autovacuum thresholds. |

```sql
-- Live lock/idle triage query (PostgreSQL)
SELECT pid, usename, state, wait_event_type, wait_event,
       now() - xact_start AS xact_age,
       left(query, 120) AS query
FROM pg_stat_activity
WHERE state <> 'idle'
  AND (wait_event_type = 'Lock' OR state = 'idle in transaction')
ORDER BY xact_start ASC;
```

## References

The PostgreSQL links point at `current`, which moves with each major release (`ON CONFLICT DO SELECT`, for example, needs PostgreSQL 19). Verify version-specific defaults, lock behavior, and error codes against the manual matching your deployed engine version.

### PostgreSQL official documentation

- [PostgreSQL 13.2: Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html) — `READ UNCOMMITTED` mapping, `REPEATABLE READ` SI, `SERIALIZABLE` SSI, `SIReadLock`, `READ ONLY DEFERRABLE`, `website.hits` re-eval example.
- [PostgreSQL 13.3: Explicit Locking](https://www.postgresql.org/docs/current/explicit-locking.html) — Table/row lock matrices, `FOR NO KEY UPDATE`, deadlocks, advisory locks & `LIMIT` pitfall.
- [PostgreSQL 13.4: Data Consistency Checks at the Application Level](https://www.postgresql.org/docs/current/applevel-consistency.html) — enforcing invariants with `SERIALIZABLE` or explicit locks.
- [PostgreSQL: Asynchronous Commit](https://www.postgresql.org/docs/current/wal-async-commit.html) — `synchronous_commit`, `fsync`, utility DDL forced sync, `commit_delay`.
- [PostgreSQL: WAL Internals](https://www.postgresql.org/docs/current/wal-internals.html) · [Error Handling (`data_sync_retry`)](https://www.postgresql.org/docs/current/runtime-config-error-handling.html#GUC-DATA-SYNC-RETRY) · [Appendix A: Error Codes (`40001`, `40P01`)](https://www.postgresql.org/docs/current/errcodes-appendix.html) · [`SELECT` (`SKIP LOCKED` / `NOWAIT`)](https://www.postgresql.org/docs/current/sql-select.html).
- [LWN: PostgreSQL's `fsync()` Surprise (2018)](https://lwn.net/Articles/752063/) · [PostgreSQL Wiki: Fsync Errors](https://wiki.postgresql.org/wiki/Fsync_Errors).

### Other database engines

- [MySQL 8.4: InnoDB Transaction Isolation Levels](https://dev.mysql.com/doc/refman/8.4/en/innodb-transaction-isolation-levels.html) · [InnoDB Parameters (`innodb_flush_log_at_trx_commit`)](https://dev.mysql.com/doc/refman/8.4/en/innodb-parameters.html#sysvar_innodb_flush_log_at_trx_commit).
- [Microsoft Learn: `SET TRANSACTION ISOLATION LEVEL` (SQL Server)](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-transaction-isolation-level-transact-sql).
- [Oracle Database Concepts: Data Concurrency and Consistency](https://docs.oracle.com/en/database/oracle/oracle-database/26/cncpt/data-concurrency-and-consistency.html).

### Foundational papers and specifications

- Berenson, Bernstein, Gray, Melton, O'Neil, O'Neil (1995), [*A Critique of ANSI SQL Isolation Levels*](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/02/tr-95-51.pdf) (SIGMOD 1995 / MSR-TR-95-51) — `P0`–`P4`, `A5A`, `A5B`.
- Adya (1999), *Weak Consistency: A Generalized Theory and Optimistic Implementations for Distributed Transactions* ([MIT PhD Thesis](https://publications.csail.mit.edu/lcs/pubs/pdf/MIT-LCS-TR-786.pdf); summarized in Adya, Liskov & O'Neil, [*Generalized Isolation Level Definitions*](https://web.archive.org/web/20210122030451/http://pmg.csail.mit.edu/papers/icde00.pdf), ICDE 2000) — `G0`, `G1a/b/c`, `G2-item`, `G2`.
- Fekete, Liarokapis, O'Neil, O'Neil, Shasha (2005), [*Making Snapshot Isolation Serializable*](https://dl.acm.org/doi/10.1145/1071610.1071615) (ACM TODS 30(2):492–528) — SI write-skew graph characterization and materializing conflicts.
- Cahill, Röhm, Fekete (2008), [*Serializable Isolation for Snapshot Databases*](https://web.archive.org/web/20240616060835/http://people.eecs.berkeley.edu/~kubitron/courses/cs262a-F13/handouts/papers/p729-cahill.pdf) (SIGMOD 2008) & Ports & Grittner (2012), [*Serializable Snapshot Isolation in PostgreSQL*](https://www.vldb.org/pvldb/vol5/p1850_danrkports_vldb2012.pdf) (VLDB 2012).
- Mohan et al. (1992), [*ARIES: A Transaction Recovery Method*](https://web.stanford.edu/class/cs345d-01/rl/aries.pdf) (IBM Research / ACM TODS).
- Skeen (1981), [*Nonblocking Commit Protocols*](https://web.eecs.umich.edu/~manosk/assets/papers/Ske81.pdf) (SIGMOD 1981).

### Distributed transactions and patterns

- Corbett et al. (2012), [*Spanner: Google's Globally-Distributed Database*](https://research.google.com/archive/spanner-osdi2012.pdf) (OSDI 2012) — TrueTime `[earliest, latest]`, `1–7 ms` ε, commit wait.
- [CockroachDB Docs: Transaction Layer](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer.html) · [Cockroach Labs: Living Without Atomic Clocks](https://www.cockroachlabs.com/blog/living-without-atomic-clocks/) — HLC + NTP uncertainty windows and read restarts.
- Thomson et al. (2012), [*Calvin: Fast Distributed Transactions for Partitioned Database Systems*](http://cs.yale.edu/homes/thomson/publications/calvin-sigmod12.pdf) (SIGMOD 2012).
- [Stripe Docs: Idempotent Requests](https://docs.stripe.com/api/idempotent_requests) · [Brandur Leach: Implementing Stripe-like Idempotency Keys in Postgres](https://brandur.org/idempotency-keys).
- [Microservices.io: Saga Pattern](https://microservices.io/patterns/data/saga.html) · [Transactional Outbox Pattern](https://microservices.io/patterns/data/transactional-outbox.html).
- Kleppmann (2017), [*Designing Data-Intensive Applications*](https://dataintensive.net/) (Chapter 7: Transactions) · Petrov (2019), [*Database Internals*](https://www.databass.dev/).
