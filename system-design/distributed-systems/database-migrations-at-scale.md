---
title: Database Migrations at Scale
description: "Changing MySQL and PostgreSQL schemas without downtime: shadow-table tools (pt-osc, gh-ost, Spirit), instant DDL, expand-contract, backfills, cut-over and rollback."
date: 2026-07-14
lastVerified: 2027-01-02
tags: ["distributed-systems", patterns, "system-design", databases, migrations]
---
# Database Migrations at Scale

Changing relational schemas in production systems without downtime requires coordinating schema changes, data transformations, and application code across replicas and services. Some changes only touch metadata and finish in milliseconds; others copy every row, and a naive `ALTER TABLE` of that kind on a 500 GB table can run for hours and leave queries queued behind it. This article covers the design paths, tool mechanisms, and production patterns that enable zero-downtime migrations on MySQL and PostgreSQL.

```mermaid
%% Diagram: Shadow Table Mechanism (pt-osc and gh-ost)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    W["Application reads / writes"]

    subgraph Primary["MySQL primary"]
        direction TB
        O["Original table<br/>orders"]
        BL["Binary log"]
        S["Shadow table<br/>_orders_new"]
        O -- "DML rows" --> BL
    end

    subgraph Sync["Change-capture path"]
        direction LR
        T["Triggers<br/>(pt-osc, sync)"]
        BLR["Binlog reader<br/>(gh-ost, async)"]
    end

    W --> O
    O -. "INSERT / UPDATE / DELETE" .-> T
    BL --> BLR
    T -- "REPLACE INTO" --> S
    BLR -- "Apply DML" --> S

    O == "Batched copy<br/>by primary key" ==> S
    S == "Atomic RENAME<br/>at cut-over" ==> O
```

*How shadow-table tools (pt-osc, gh-ost) keep a copy in sync via triggers or binlog and atomically swap it in.*

## Mental model

Online schema change boils down to three building blocks that get composed into every production migration:

1. **Shadow table swap.** Build a copy of the table with the new schema, keep it synchronized with live writes via triggers ([pt-osc](https://docs.percona.com/percona-toolkit/pt-online-schema-change.html)) or binlog tailing ([gh-ost](https://github.com/github/gh-ost), [Spirit](https://github.com/block/spirit)), then atomically `RENAME` the copy in place. This lets DDL run for hours while production traffic only ever sees a sub-second cut-over.
2. **Expand-contract** (also called "[parallel change](https://martinfowler.com/bliki/ParallelChange.html)" by Martin Fowler). Add new columns or tables alongside the old ones, dual-write, backfill, dual-read, then remove the legacy structures. Every step is independently reversible and independently deployable, so application teams can roll out at their own pace.
3. **Native instant DDL.** Metadata-only changes that avoid copying data entirely. MySQL's `ALGORITHM=INSTANT` (introduced in [8.0.12](https://dev.mysql.com/blog-archive/mysql-8-0-instant-add-and-drop-columns/) and broadened in 8.0.29) and PostgreSQL's [`ADD COLUMN ... DEFAULT`](https://www.postgresql.org/docs/current/sql-altertable.html) optimization (lazy fill since Postgres 11) turn many hour-long migrations into milliseconds.

In practice almost every non-trivial migration combines all three — for example, a column type change might use gh-ost for the schema change, expand-contract for the application rollout, and a throttled backfill job for the data transformation, with each stage independently rolled back.

## Why the naive approaches fail

### Direct `ALTER TABLE`

MySQL has had online DDL since 5.6 — many `ALTER TABLE` operations support `ALGORITHM=INPLACE, LOCK=NONE` and allow concurrent DML during the rebuild ([MySQL reference, online DDL operations](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html)). The trap is that "online" still means:

- A brief exclusive metadata lock that is always needed at commit (and may be needed during preparation) ([MySQL reference, online DDL performance](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-performance.html)). Any long-running transaction holding an MDL on the table blocks the DDL, and once the DDL is queued for its exclusive lock, every subsequent query queues behind it. On a busy table this looks indistinguishable from an outage.
- A table rebuild for unsupported operations (e.g., changing a column's type, dropping a primary key without adding a new one) silently falls back to `ALGORITHM=COPY`, which blocks DML for the duration of the copy.
- Replication impact — the DDL runs again on replicas. For non-instant operations on a 200 GB table, replicas can lag for hours.

```sql title="Blocks all conflicting DML on older MySQL versions"
ALTER TABLE orders ADD COLUMN shipping_estimate DATETIME;
```

### Manual blue-green table swap

```sql title="Race window between INSERT and RENAME"
CREATE TABLE orders_new LIKE orders;
ALTER TABLE orders_new ADD COLUMN shipping_estimate DATETIME;
INSERT INTO orders_new SELECT *, NULL FROM orders;
RENAME TABLE orders TO orders_old, orders_new TO orders;
```

The `RENAME` is atomic, but every write between the end of the `INSERT` and the start of the `RENAME` is lost. Even a 100 ms gap on a table doing 1 000 writes/sec drops 100 records.

### Application-level dual write without shadow sync

```python title="Two non-atomic writes can diverge"
def create_order(order_data):
    db.execute("INSERT INTO orders ...", order_data)
    db.execute("INSERT INTO orders_new ...", order_data)
```

Without distributed transactions, a crash between the two writes leaves the tables inconsistent; concurrent transactions can also observe different states. Dual-write only works as part of an end-to-end **expand-contract** plan with a backfill and a verification step — never on its own.

> [!IMPORTANT]
> The fundamental tension in every online migration: **schema changes need exclusive access; production needs continuous availability**. Online schema change (OSC) tools square this by maintaining a shadow copy that stays in sync with the original until a brief, sub-second cut-over.

## Design paths

### Path 1: Trigger-based — pt-online-schema-change

Percona's [pt-online-schema-change](https://docs.percona.com/percona-toolkit/pt-online-schema-change.html) (pt-osc) uses MySQL triggers to synchronously mirror DML into a shadow table.

**Mechanism**

1. Create the shadow table `_orders_new` with the new schema.
2. Install `AFTER INSERT`, `AFTER UPDATE`, `AFTER DELETE` triggers on `orders`.
3. Copy rows in batches (default chunk size 1 000 rows, auto-tuned by `--chunk-time`).
4. Triggers mirror every DML to `_orders_new` inside the same transaction.
5. Atomic swap: `RENAME TABLE orders TO _orders_old, _orders_new TO orders`.

```sql title="Trigger pt-osc installs (simplified)"
CREATE TRIGGER pt_osc_ins_orders AFTER INSERT ON orders
FOR EACH ROW
  REPLACE INTO _orders_new (id, ..., shipping_estimate)
  VALUES (NEW.id, ..., NULL);
```

The trigger uses `REPLACE INTO` (not plain `INSERT`) so that re-applying an event already copied during the chunked backfill is idempotent.

**Trade-offs**

| Aspect               | Behaviour                                                                          |
| -------------------- | ---------------------------------------------------------------------------------- |
| Consistency          | Strong — trigger and original write commit together                                |
| Performance overhead | ~12 % peak throughput drop in a 2017 [Percona benchmark](https://www.percona.com/blog/gh-ost-benchmark-against-pt-online-schema-change-performance/) under heavy load (where gh-ost added little overhead but never finished); workload dependent |
| Replication format   | Works with statement-, row-, or mixed-based replication                            |
| Foreign keys         | Supported via `--alter-foreign-keys-method` (`auto`, `rebuild_constraints`, `drop_swap`) |
| Cut-over             | Atomic `RENAME`; brief MDL needed to install/drop triggers                         |
| Required privileges  | `SELECT`, `INSERT`, `UPDATE`, `DELETE`, `CREATE`, `DROP`, `ALTER`, `TRIGGER`, plus `PROCESS`, `SUPER`, `REPLICATION SLAVE` (and a primary or unique key on the table) |

**When to choose**

- Tables with foreign-key relationships (`gh-ost` cannot follow them).
- Statement- or mixed-based replication environments where switching to RBR is not an option.
- Lower write throughput, where trigger overhead of very roughly 10–15 % is acceptable. Measure your own.
- Operations that need the simplest possible toolchain (single script, no replica required).

### Path 2: Binlog-based — gh-ost and Spirit

[gh-ost](https://github.com/github/gh-ost) (GitHub) and its modern reimplementation [Spirit](https://github.com/block/spirit) (Block) avoid triggers entirely by tailing the MySQL binary log.

**Mechanism**

1. Create the shadow table `_orders_gho` with the new schema.
2. Connect to a replica (or the primary) and pretend to be a replica itself, reading row-image events from the binlog.
3. Copy rows in batches from the original table.
4. Apply binlog events for `orders` to `_orders_gho` asynchronously, with a single-threaded applier so ordering is preserved.
5. Cut over via a [lock-and-rename coordination protocol](https://github.com/github/gh-ost/blob/master/doc/cut-over.md) using a sentry table.

**Why binlog over triggers?** Triggers compete with application queries for row locks and add parsing overhead to every DML statement. On busy tables (thousands of writes a second, as a loose marker), trigger contention shows up as deadlocks and latency spikes. Binlog consumption is asynchronous — it does not block application queries, and it can be paused at any time without leaving stale state behind.

**The cut-over challenge.** Historically MySQL did not let a single connection both hold a write lock on a table and `RENAME` it; MySQL 8.0.13 added support for `RENAME TABLES` under `LOCK TABLES` specifically for gh-ost, but gh-ost's maintainers concluded the new primitive complicated the logic rather than simplifying it and kept the original two-connection scheme ([gh-ost issue #82, comment by shlomi-noach, 2021](https://github.com/github/gh-ost/issues/82)).

The algorithm uses two connections (`C10` the holder, `C20` the renamer) and a sentry table whose only job is to fail the cut-over safely if anything goes wrong:

```mermaid
%% Diagram: gh-ost atomic cut-over with sentry table (per github/gh-ost issue #82)
%% Type: sequenceDiagram
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant App as Application
    participant C1 as gh-ost C10<br/>(holder)
    participant C2 as gh-ost C20<br/>(renamer)
    participant DB as MySQL primary

    Note over C1,DB: Binlog applier has caught up to within<br/>the cut-over lag budget on _orders_gho
    C1->>DB: CREATE TABLE _orders_old<br/>(id int) COMMENT='magic-be-here'
    C1->>DB: LOCK TABLES orders WRITE,<br/>_orders_old WRITE
    Note over App,DB: New writes on orders queue<br/>behind the metadata lock

    C2->>DB: RENAME TABLE orders TO _orders_old,<br/>_orders_gho TO orders
    Note over C2,DB: RENAME is blocked: lock + _orders_old exists<br/>but is queued ahead of any pending DML

    C1->>DB: Verify C20's RENAME is in SHOW PROCESSLIST
    C1->>DB: DROP TABLE _orders_old
    C1->>DB: UNLOCK TABLES
    DB-->>C2: RENAME proceeds atomically
    Note over App,DB: Replicas see a single RENAME event<br/>Queued DML resumes against the new orders
```

*gh-ost cut-over uses a sentry table held under MDL by one connection while a second connection issues the atomic RENAME.*

`C20`'s `RENAME` is blocked by `C10`'s lock **and** by the existence of `_orders_old`; MySQL prioritises a queued `RENAME` ahead of pending DML, so once `C10` drops the sentry and unlocks, the `RENAME` runs atomically before any waiting writes. The dual-block is also the safety net: if `C10` dies before dropping the sentry, the lock auto-releases but the `RENAME` still fails because `_orders_old` exists, and gh-ost simply retries the cut-over against the still-intact original table. Replicas only ever observe the single `RENAME` event in the binary log, which is why the swap appears instantaneous downstream.

**Trade-offs**

| Aspect               | Behaviour                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------- |
| Consistency          | Eventually consistent during migration (binlog applier lag)                                 |
| Performance overhead | Network and parsing for the binlog stream; no trigger overhead                              |
| Replication format   | Needs a server with row-based binlogs (`binlog_format=ROW`); the primary can stay statement-based if gh-ost reads from a row-based replica ([requirements](https://github.com/github/gh-ost/blob/master/doc/requirements-and-limitations.md)) |
| Foreign keys         | Not supported — binlog row events do not carry FK action information                        |
| Cut-over             | Coordinated lock-and-rename, usually brief, longer if something holds a metadata lock       |
| Pause / resume       | Throttling stops row writes and binlog processing; only small heartbeat and status writes continue |
| Lag detection        | Heartbeat written into a control table at sub-second cadence ([subsecond-lag](https://github.com/github/gh-ost/blob/master/doc/subsecond-lag.md), default 100 ms) |

**When to choose**

- High write throughput where trigger overhead is unacceptable.
- Long-running migrations that need throttling, true pause, or `--postpone-cut-over` to schedule the swap during a maintenance window.
- MySQL 5.7+ / 8.0+ with row-based replication enabled.
- Tables with no foreign-key dependencies (parent or child).

> [!NOTE]
> Spirit ([block/spirit](https://github.com/block/spirit)) is gh-ost's modern reimplementation by Block (Cash App) — MySQL 8.0+ only, with multi-threaded row copy **and** multi-threaded binlog application, dynamic chunking (copy chunks sized to a byte budget and checksum chunks to a time target, instead of a fixed row count), a checksum before cut-over, and resume-from-checkpoint. The trade-off, called out by Spirit's own README, is that it is unsuitable when read replicas must stay within ~10 s of the writer; the optimisations behind its stated goal of migrating a 10 TiB table in under five days assume the migration may push replicas farther behind than gh-ost would.

### Path 3: Native instant DDL — MySQL 8.0+ and PostgreSQL 11+

#### MySQL `ALGORITHM=INSTANT`

MySQL 8.0.12 introduced `ALGORITHM=INSTANT` for adding columns at the end of a row; 8.0.29 generalised this to add or drop columns at any position ([release notes](https://dev.mysql.com/blog-archive/mysql-8-0-instant-add-and-drop-columns/)). Currently supported instant operations include:

- `ADD COLUMN` / `DROP COLUMN` (any position, since 8.0.29).
- `RENAME COLUMN`.
- `SET DEFAULT` / `DROP DEFAULT`.
- Modify `ENUM` / `SET` definitions by appending members to the end, as long as the storage size does not change.
- `ALTER INDEX … VISIBLE/INVISIBLE`.

Instead of copying the table, MySQL records the change in metadata and stamps rows written afterwards with a row version; older rows are left as they are and return `NULL` (or the default) for the new column until they are updated and physically rewritten in the new format.

```sql title="Instant DDL completes in milliseconds regardless of table size"
ALTER TABLE orders ADD COLUMN shipping_estimate DATETIME, ALGORITHM=INSTANT;
```

**The 64-version limit.** Each instant `ADD COLUMN` / `DROP COLUMN` increments the table's `TOTAL_ROW_VERSIONS` counter (visible in `INFORMATION_SCHEMA.INNODB_TABLES`). MySQL caps this at **64** to bound the complexity of decoding row formats during reads ([8.4 reference](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html)). Beyond 64, the next instant operation fails with `ERROR 4092 (HY000)` and you must rebuild the table (`OPTIMIZE TABLE` or any table-rebuilding `ALTER`) to reset the counter. MySQL 9.1.0 and later (including the 9.7 LTS) raise the limit to 255; 8.4 LTS stays at 64.

| Aspect              | Behaviour                                                            |
| ------------------- | -------------------------------------------------------------------- |
| Speed               | Milliseconds for any table size                                      |
| Limitations         | 64 instant operations per table rebuild (255 from 9.1.0)               |
| Row format          | Compressed tables not supported                                      |
| Combined operations | An `ALTER` clause that mixes instant + non-instant runs as non-instant |
| Replication         | Replicas re-execute the DDL, which is also instant                   |

> [!WARNING]
> "Instant" only refers to the primary's metadata change. Replicas run the same DDL: instant operations stay instant; non-instant ones (a fallback `COPY`) re-block the replica's apply thread for the full table rebuild.

#### PostgreSQL `ADD COLUMN ... DEFAULT`

PostgreSQL has long supported `ADD COLUMN` without rewriting the table for nullable columns, and since [Postgres 11](https://www.postgresql.org/docs/release/11.0/) for columns with non-volatile defaults — the default is stored as table metadata and materialised lazily as rows are updated. `ADD COLUMN ... DEFAULT volatile_function()`, adding a stored generated or identity column, and `ALTER COLUMN TYPE` (to a non-binary-compatible type) still trigger a full table rewrite under `AccessExclusiveLock`; adding a `CHECK` or `NOT NULL` constraint does not rewrite the table but does scan it. For everything else, prefer expand-contract or [pgroll](https://github.com/xataio/pgroll).

**The lock is the problem, even when the work is tiny.** A metadata-only `ALTER` still needs `ACCESS EXCLUSIVE` for an instant. If it has to wait behind a long query, later queries wait behind it. Set a short `lock_timeout` and retry. For constraints, split the slow scan from the strong lock: add the constraint `NOT VALID`, then `VALIDATE CONSTRAINT`, which takes only `SHARE UPDATE EXCLUSIVE` and lets reads and writes continue. A validated `CHECK (col IS NOT NULL)` also lets a following `SET NOT NULL` skip its own scan ([`ALTER TABLE`](https://www.postgresql.org/docs/current/sql-altertable.html)).

```sql
SET lock_timeout = '2s';
ALTER TABLE orders
  ADD CONSTRAINT orders_estimate_present CHECK (shipping_estimate IS NOT NULL) NOT VALID;
ALTER TABLE orders VALIDATE CONSTRAINT orders_estimate_present;
ALTER TABLE orders ALTER COLUMN shipping_estimate SET NOT NULL;
ALTER TABLE orders DROP CONSTRAINT orders_estimate_present;
```

Run these as separate transactions (autocommit), or the first lock is held across the scan. Index builds have their own version of the same idea, `CREATE INDEX CONCURRENTLY`.

> [!TIP]
> When the goal is to reorganise a bloated table or rebuild an index without holding an `ACCESS EXCLUSIVE` lock for the duration, [pg_repack](https://reorg.github.io/pg_repack/) is Postgres's equivalent of pt-osc / gh-ost: it builds a copy via triggers and `INSERT INTO ... SELECT`, replays accumulated changes from a log table, then briefly takes an `ACCESS EXCLUSIVE` lock to swap. Unlike `VACUUM FULL` or `CLUSTER`, the original table stays readable and writable throughout. It does **not** perform schema changes — pair it with expand-contract for column-level work. PostgreSQL 19 also adds a built-in [`REPACK ... CONCURRENTLY`](https://www.postgresql.org/docs/19/sql-repack.html) for the same job (note that the docs warn it is not MVCC-safe).

### Path 4: Expand-Contract for data transformations

When the change is not just a schema change but also a data transformation (combining columns, splitting a column, populating a new computed value), the [expand-contract / parallel-change](https://martinfowler.com/bliki/ParallelChange.html) pattern decouples it into independently deployable stages.

```mermaid
%% Diagram: Expand-Contract migration phases
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Expand["1. Expand"]
        direction TB
        A["Add new column<br/>full_name"] --> B["Deploy v2:<br/>dual-write old + new"]
    end
    subgraph Migrate["2. Migrate"]
        direction TB
        C["Backfill in batches"] --> D["Deploy v3:<br/>read from new column"]
    end
    subgraph Contract["3. Contract"]
        direction TB
        E["Deploy v4:<br/>write only new"] --> F["DROP first_name,<br/>last_name"]
    end
    B --> C
    D --> E
```

*Three phases of an expand-contract migration: expand the schema, migrate the readers, contract the legacy.*

**Stage 1 — Expand (backward compatible).** Add the new structure; keep the old one intact. Application v2 dual-writes to both columns.

```sql
ALTER TABLE users ADD COLUMN full_name VARCHAR(255);
```

```python title="Application v2 — dual write"
def update_user_name(user_id, first, last):
    db.execute("""
        UPDATE users
        SET first_name = %s, last_name = %s, full_name = %s
        WHERE id = %s
    """, (first, last, f"{first} {last}", user_id))
```

**Stage 2 — Migrate (transition).** Backfill old rows in throttled batches, then deploy app v3 to read from the new column.

```sql title="Throttled, primary-key-ordered backfill"
UPDATE users
SET full_name = CONCAT(first_name, ' ', last_name)
WHERE full_name IS NULL
ORDER BY id
LIMIT 10000;
```

```python title="Application v3 — read new column"
def get_display_name(user_id):
    return db.query("SELECT full_name FROM users WHERE id = %s", user_id)
```

**Stage 3 — Contract (remove legacy).** Once nothing reads or writes the old columns, drop them.

```python title="Application v4 — write only new column"
def update_user_name(user_id, full_name):
    db.execute("UPDATE users SET full_name = %s WHERE id = %s", (full_name, user_id))
```

```sql
ALTER TABLE users DROP COLUMN first_name, DROP COLUMN last_name;
```

| Aspect                 | Behaviour                                                          |
| ---------------------- | ------------------------------------------------------------------ |
| Rollback capability    | Each stage is independently reversible                             |
| Deployment flexibility | Different services can be at different stages simultaneously       |
| Complexity             | Multiple deployments and temporary increase in storage             |
| Duration               | Days to weeks for full migration                                   |

Stripe describes a four-phase variant of this in [Online migrations at scale](https://stripe.com/blog/online-migrations) — dual-write → change reads → change writes → drop legacy — and explicitly emphasises keeping each rollout small ("we never attempt to change more than a few hundred lines of code at one time").

[pgroll](https://github.com/xataio/pgroll) is a productised expand-contract for Postgres 14+: it materialises every migration as a versioned view so applications can read and write through either schema until the contract phase deletes the old one.

## Production implementations

### GitHub: gh-ost

GitHub runs MySQL schema changes daily. With trigger-based tools, lock contention on busy tables caused near or complete lockdowns in production; GitHub built [gh-ost](https://github.blog/news-insights/company-news/gh-ost-github-s-online-migration-tool-for-mysql/) to remove triggers from the hot path.

Implementation choices that matter in production:

- **Read binlog from a replica**, not the primary, to keep migration overhead off the write path.
- `--postpone-cut-over-flag-file` to defer the final swap until an operator approves it, allowing the binlog applier to "catch up" indefinitely until off-peak hours.
- Dynamic configuration via Unix socket (`echo throttle | nc -U /tmp/gh-ost.sock`) for runtime throttling and pause without restarting the migration.
- Heartbeat injection at sub-second cadence ([default 100 ms](https://github.com/github/gh-ost/blob/master/doc/subsecond-lag.md)) for accurate replica-lag throttling.
- Test-on-replica mode — run the migration on a replica that serves no production traffic; gh-ost stops replication before cut-over so the two tables can be compared, without modifying data on the primary.

The hard parts:

- Single-threaded binlog application can fall behind sustained high write loads — gh-ost will lag indefinitely if writes exceed binlog applier throughput, and you have to either accept a longer migration or temporarily reduce write traffic.
- Network bandwidth can become the bottleneck when copying both the data and the binlog stream off a replica.
- The pre-8.0 cut-over relies on how MySQL prioritises queued locks, which is hard to test; [Block's Spirit](https://code.cash.app/introducing-spirit) instead designed its cut-over around MySQL 8.0's `RENAME TABLE` under `LOCK TABLES`.

### Slack: Vitess at 2.3 M QPS

Slack's messaging infrastructure scaled from a single MySQL shard to a fleet of [Vitess](https://vitess.io/) keyspaces between 2017 and 2020. By December 2020 Vitess served ~2.3 M QPS at peak (~2 M reads, ~300 k writes), with median query latency around 2 ms ([Slack engineering: Scaling Datastores at Slack with Vitess](https://slack.engineering/scaling-datastores-at-slack-with-vitess/)).

```mermaid
%% Diagram: Slack Vitess sharded MySQL architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Vitess["Slack Vitess sharded MySQL"]
        direction TB
        A["Application"] --> B["VTGate<br/>query router"]
        B --> C1["VTTablet<br/>shard 1"]
        B --> C2["VTTablet<br/>shard 2"]
        B --> C3["VTTablet<br/>shard N"]
        D["VReplication"] -. "stream changes,<br/>backfill" .-> C1
        D -. "stream changes,<br/>backfill" .-> C2
        E["Double-read diff"] -. "compare results<br/>before cut-over" .-> B
    end
```

*Vitess routes through VTGate to per-shard VTTablets, with VReplication backfilling and a double-read diff verifying correctness before cut-over.*

Pattern variant — VReplication-based cloning. For each table moving into Vitess, Slack:

- Used Vitess's [VReplication](https://vitess.io/docs/24.0/reference/vreplication/) to backfill from the source MySQL cluster.
- Double-wrote from the application to both the legacy table and the Vitess keyspace, gated behind feature flags.
- Ran a parallel double-read diffing system that compared every read result from both stores in production and alerted on mismatches before traffic was cut over.
- Moved away from its old workspace-per-shard layout: message data, for example, is sharded by channel ID so that large customers no longer concentrate load on one shard.

What worked: flexible per-keyspace sharding keys removed team hot spots, and Vitess's splitting workflows let Slack scale out one of its busiest keyspaces when query rates jumped 50 % in a single week in March 2020.

What was hard: a 3-year migration timeline forces backward compatibility for the entire window, and the application had to be retrofitted to work well with new sharding keys.

### Figma: horizontal sharding on Postgres with DBProxy

Figma had a single PostgreSQL primary on AWS's largest RDS instance and saw it approaching CPU and IOPS limits as the document graph grew. After vertical partitioning by use case ([growing pains, 2023](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/)) bought time but did not buy headroom, the team built horizontal sharding directly on Postgres ([how Figma's databases team lived to tell the scale, 2024](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/)).

```mermaid
%% Diagram: Figma DBProxy horizontal Postgres sharding
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Figma["Figma horizontal Postgres sharding"]
        direction TB
        A["Application"] --> B["DBProxy<br/>(Go)<br/>SQL parser, AST,<br/>logical + physical planner"]
        B --> P["PgBouncer<br/>connection pool"]
        P --> C1["Postgres shard 1"]
        P --> C2["Postgres shard 2"]
        P --> C3["Postgres shard N"]
        D["Shadow traffic /<br/>readiness testing"] -. "validate routing" .-> B
    end
```

*Figma's DBProxy parses SQL into an AST, routes to a physical shard via a logical/physical planner, and uses shadow traffic to validate routing before cut-over.*

Implementation choices:

- **DBProxy** — a Go service between the application and PgBouncer that parses SQL into an AST, runs a logical planner to determine the shard key, and a physical planner to route to the right Postgres shard.
- **Logical vs physical sharding split** — define logical shards first, implemented as Postgres views (one Postgres still hosting many "logical shards"), then move logical shards to physical Postgres instances later. This decoupled the high-risk routing change from the high-risk physical migration.
- **Shadow traffic / readiness testing** — run the logical planner over live traffic to predict how candidate shard keys would behave, and shadow-read live traffic through the sharded views to compare performance and correctness.
- **Failover with ~10 s of partial availability** on primaries during a physical shard split, and **no impact on replicas**. (For comparison, the earlier vertical-partitioning project was tuned for ~30 s of partial availability with ~2 % requests dropped.)

What worked: keeping rollback paths open at every stage; never doing a "one-way door" migration. Choosing custom-on-Postgres over CockroachDB / TiDB / Spanner / Vitess avoided cross-engine risk for the migration window, at the cost of carrying more long-term operational surface area.

What was hard: every cross-shard query becomes either a fan-out, a denormalised copy, or a forbidden pattern enforced at the proxy. Schema design has to anticipate sharding from the start — backfilling shard keys onto an unsharded table is itself a multi-month migration.

### Stripe: Scientist for verification during expand-contract

Stripe describes migrating hundreds of millions of Subscriptions objects while staying online ([Online migrations at scale](https://stripe.com/blog/online-migrations)). The signature pattern is expand-contract plus runtime comparison via the [Scientist](https://github.com/github/scientist) Ruby library, originally written at GitHub for refactoring critical paths.

```ruby title="Scientist runs old and new in parallel and compares results"
experiment = Scientist::Experiment.new("order-migration")
experiment.use { legacy_order_lookup(id) }     # control: returned to caller
experiment.try { new_order_lookup(id) }        # candidate: compared, never returned
experiment.run
```

Rules to apply, from that write-up and the Scientist library:

- Use Scientist to verify **read paths**; running side-effecting code through both branches would execute writes twice.
- Mismatches raise alerts so engineers can fix the new path before changing the read source.
- Finding the records to backfill (and re-checking that none were missed) runs offline (Hadoop / Scalding) instead of as production queries.
- Keep each rollout step small ("We never attempted to change more than a few hundred lines of code at one time").

What was hard: Stripe calls refactoring the write paths, spread over thousands of lines in multiple services, arguably the most challenging part. With Scientist itself, control and candidate run one after the other (in random order), so data can change between them and produce false-positive mismatches; comparing every request also adds overhead, so high-volume paths can sample a percentage.

### Implementation comparison

| Aspect       | GitHub (gh-ost)  | Slack (Vitess)             | Figma (custom)             | Stripe (expand-contract)             |
| ------------ | ---------------- | -------------------------- | -------------------------- | ----------------------------------- |
| Approach     | Binlog-based OSC | VReplication + double-read | DBProxy + horizontal shard | Expand-contract + Scientist verify  |
| Scale        | Daily migrations on busy tables | ~2.3 M QPS at peak (2020)  | Largest RDS → sharded fleet | Hundreds of millions of objects |
| Cut-over     | Brief sentry-table swap | Vitess `MoveTables` cut-over | ~10 s partial availability per shard split | Zero (per-stage app deploys) |
| Verification | Test-on-replica  | Parallel double-read diff  | Shadow traffic / readiness | Scientist runtime comparison        |
| Rollback     | Re-run migration | VReplication reverse       | Maintained per stage       | Per-stage app revert                |

## Implementation guide

### Picking the tool

```mermaid
%% Diagram: Migration approach decision tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    A["Need a schema<br/>or data change"] --> B{"Data transform<br/>required?"}
    B -- "No,<br/>schema only" --> C{"INSTANT DDL<br/>supported?"}
    C -- "Yes" --> C1["MySQL ALGORITHM=INSTANT<br/>or PG metadata-only ALTER"]
    C -- "No" --> D{"Table size and<br/>write load?"}
    D -- "Small,<br/>low writes" --> D1["Direct ALTER<br/>(INPLACE/COPY)"]
    D -- "Large,<br/>FK present" --> D2["pt-osc<br/>(triggers)"]
    D -- "Large,<br/>high writes,<br/>no FK" --> D3["gh-ost / Spirit<br/>(binlog)"]
    D -- "Postgres,<br/>bloat / reorg" --> D4["pg_repack"]
    B -- "Yes,<br/>data + schema" --> E["Expand-contract<br/>+ throttled backfill<br/>(or pgroll on PG)"]
    B -- "Cross-DB<br/>or sharding" --> F["CDC + strangler<br/>(Vitess, custom proxy)"]
```

*Decision tree for picking an online migration approach based on whether data is being transformed and on table size, write load, and FK presence.*

| Tool / approach | Best for                                                | Avoid when                                                |
| --------------- | ------------------------------------------------------- | --------------------------------------------------------- |
| **Direct ALTER (INPLACE/INSTANT)** | Supported operations on small-to-medium tables; INSTANT works at any size | Operations that fall back to `COPY`; tables near the row-version limit (64, or 255 from 9.1) |
| **pt-osc**      | Tables with foreign keys; SBR/mixed replication; lower throughput | Sustained high write load (trigger overhead)              |
| **gh-ost**      | High write throughput, true pause, test-on-replica needs | Tables with FK relationships; SBR-only environments       |
| **Spirit**      | MySQL 8.0+, want a maintained gh-ost successor          | MySQL 5.7 or earlier; need foreign-key support            |
| **Vitess (incl. Online DDL)** | Already on Vitess; want declarative cut-over          | Single-keyspace deployments where the operator overhead is not justified |
| **pgroll**      | PostgreSQL 14+, reversible expand-contract              | Older Postgres; cases where view-based abstraction breaks ORM tooling |
| **pg_repack**   | Postgres bloat / index reorganisation without `ACCESS EXCLUSIVE` | Schema changes (does not run `ALTER`); tables without a primary key or unique not-null constraint |

### Backfill rules

Backfill jobs are where almost every "we have a plan" migration falls over in production. Four invariants keep them safe (see also the [Stripe blog](https://stripe.com/blog/online-migrations) and [gh-ost's throttling docs](https://github.com/github/gh-ost/blob/master/doc/throttle.md)):

```python title="A safe backfill loop"
def backfill_column(batch_size=10000, sleep_between=0.5):
    last_id = load_checkpoint()
    delay = sleep_between
    while True:
        ids = db.query(
            "SELECT id FROM users WHERE id > %s ORDER BY id LIMIT %s",
            (last_id, batch_size))
        if not ids:
            break

        db.execute("""
            UPDATE users
            SET full_name = CONCAT(first_name, ' ', last_name)
            WHERE id > %s AND id <= %s AND full_name IS NULL
        """, (last_id, ids[-1].id))

        last_id = ids[-1].id
        save_checkpoint(last_id)

        delay = min(delay * 2, 30) if replica_lag_ms() > 1000 else sleep_between
        time.sleep(delay)
```

- **Idempotent.** Re-running on the same range must be safe (use `WHERE … IS NULL` predicates or `INSERT ... ON CONFLICT DO NOTHING`).
- **Resumable.** Persist a checkpoint per batch — never rely on memory.
- **Throttled.** Watch replica lag (and primary CPU); back off exponentially when it exceeds threshold.
- **Primary-key ordered.** Avoid full table scans; never `OFFSET / LIMIT` on a moving target.

### Cut-over checklist

Before:

- [ ] Shadow table row count matches original within the replication-lag window.
- [ ] Checksum verification passes (`pt-table-checksum`, Spirit's built-in checksum, or VReplication's `VDiff`).
- [ ] Replica lag is within the budget you set for the swap.
- [ ] No long-running queries on the table — `SHOW PROCESSLIST` and `performance_schema.metadata_locks` are clean.
- [ ] Rollback procedure documented and rehearsed.

During:

- [ ] Cut-over scheduled in a low-traffic window.
- [ ] Latency, error rate, and replica-lag dashboards visible.
- [ ] On-call engineer has the abort command in shell history.
- [ ] Pre-defined rollback trigger (e.g., p99 latency > 500 ms or 5xx rate > 1 %).

After:

- [ ] Application metrics stable for at least one full traffic cycle.
- [ ] Old table preserved for 24–48 h for emergency rollback.
- [ ] Cleanup scheduled to drop the old table after the validation window.

## Common pitfalls

### 1. Long-running queries block the cut-over

**Failure mode.** The shadow tools need a brief metadata lock to perform the final `RENAME`. A long-running `SELECT` (analytics, reporting, a forgotten cron) holds an MDL that blocks the cut-over; new queries queue behind that, and the application sees a stall.

**Mitigation.** Kill long-running queries in the cut-over window, use `--postpone-cut-over-flag-file` to hold the swap for a low-traffic window, and set `lock_wait_timeout` low enough that the migration aborts fast rather than queueing the world behind it.

### 2. Foreign keys with gh-ost / Spirit

**Failure mode.** gh-ost refuses tables with foreign keys, and so does Spirit by default. Since v0.19.0, Spirit has an experimental flag, [`--enable-experimental-foreign-keys`](https://github.com/block/spirit/releases/tag/v0.19.0), for altering child tables on MySQL 9.7+; tables referenced by another table's foreign key are still refused. Swapping tables underneath FK relationships would leave child tables pointing at the old table or silently drop the constraint.

**Mitigation.** Use pt-osc with `--alter-foreign-keys-method=auto`. If you must use a binlog tool, drop the FK before, run the migration, and recreate the FK after — accepting that referential integrity is application-enforced for the duration.

### 3. Underestimating backfill duration

**Failure mode.** Staging finishes the backfill in 2 h; production takes 2 days because of higher concurrency, larger transactions, replica lag, and throttling. The contract phase blocks behind it; engineers panic-rush it and break.

**Mitigation.** Estimate using production write rate × table size, not staging timing. Run the first 1 % of the backfill in production and extrapolate. Parallelise across partitions when the table is partitioned. Always keep aggressive throttling — better slow than blocking traffic.

### 4. Missing rollback plan

**Failure mode.** Migration completes; application deployed; data corruption discovered an hour later. The old schema is gone; the old data is gone; there is no clean path back.

**Mitigation.** Keep old columns/tables for 24–48 h after cut-over. Design for bidirectional compatibility during the expand phase (the dual-write should be reversible). Rehearse the rollback in staging before starting the real migration.

```mermaid
%% Diagram: Expand-Contract rollback sequence (reverse-order recovery)
%% Type: sequenceDiagram
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Op as Operator
    participant App as Application
    participant DB as Database

    Note over Op,DB: Rollback rule<br/>reverse the most recent forward step

    Note over Op,DB: 1. Mid-Expand rollback (cheapest)
    Op->>App: Revert to v1 (single-write old column)
    Op->>DB: ALTER TABLE ... DROP COLUMN new_column

    Note over Op,DB: 2. Mid-Migrate rollback
    Op->>App: Revert reads to old column (back to v2)
    Op->>App: Keep dual-write running
    Note over App,DB: Backfill paused<br/>Resume forward later or DROP new column

    Note over Op,DB: 3. Mid-Contract rollback (window-bound)
    Op->>App: Re-deploy v3 (read new, dual-write)
    alt Old columns still present (within 24-48 h)
        Note over Op,DB: Dual-write restored<br/>Backfill old columns from new
    else Old columns dropped, no backup
        Op->>DB: PITR or snapshot restore<br/>Cost: minutes to hours of data loss
    end

    Note over Op,DB: Invariant<br/>every forward step must keep its inverse step deployable
```

*Expand-contract rollback paths in reverse order, with cost rising as the migration progresses past the contract window.*

### 5. The 64-version INSTANT DDL limit

**Failure mode.** Several routine `ADD COLUMN`/`DROP COLUMN` operations have happened over a year. The next instant operation with an explicit `ALGORITHM=INSTANT` fails with `ERROR 4092`; the same `ALTER` without an `ALGORITHM` clause falls back to a potentially multi-hour table rebuild.

**Mitigation.** Track `TOTAL_ROW_VERSIONS` per table (set the alert below whichever limit your version has):

```sql
SELECT NAME, TOTAL_ROW_VERSIONS
FROM INFORMATION_SCHEMA.INNODB_TABLES
WHERE TOTAL_ROW_VERSIONS >= 50;
```

Schedule an `OPTIMIZE TABLE` (or any table-rebuilding ALTER) during a maintenance window when you cross ~50 versions.

### 6. Dual-write without verification

**Failure mode.** Application writes to both old and new tables, but no read path exercises the new one until cut-over day. Every bug in the dual-write has been silently building inconsistency.

**Mitigation.** Add a dual-read step (Scientist-style or Slack's diffing) before the cut-over. Run a pre-cut-over checksum/diff job (`pt-table-checksum`, VReplication `VDiff`, or a custom row-by-row hash) and only proceed when it converges.

## References

- [gh-ost — GitHub's online schema migration tool](https://github.com/github/gh-ost) — design docs, [cut-over algorithm](https://github.com/github/gh-ost/blob/master/doc/cut-over.md), [requirements & limitations](https://github.com/github/gh-ost/blob/master/doc/requirements-and-limitations.md), [sub-second lag](https://github.com/github/gh-ost/blob/master/doc/subsecond-lag.md), [throttling](https://github.com/github/gh-ost/blob/master/doc/throttle.md).
- [Spirit — block/spirit](https://github.com/block/spirit) — modern reimplementation of gh-ost, MySQL 8.0+.
- [pt-online-schema-change](https://docs.percona.com/percona-toolkit/pt-online-schema-change.html) — Percona Toolkit documentation.
- [MySQL 8.4 reference: online DDL operations](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html) and [performance & concurrency](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-performance.html).
- [MySQL 8.0 INSTANT ADD and DROP Column(s)](https://dev.mysql.com/blog-archive/mysql-8-0-instant-add-and-drop-columns/) — release notes for the 8.0.29 generalisation.
- [PostgreSQL `ALTER TABLE` documentation](https://www.postgresql.org/docs/current/sql-altertable.html).
- [pgroll — zero-downtime migrations for PostgreSQL](https://github.com/xataio/pgroll).
- [pg_repack — reorganize Postgres tables without `ACCESS EXCLUSIVE` locks](https://reorg.github.io/pg_repack/).
- [PostgreSQL 19 `REPACK`](https://www.postgresql.org/docs/19/sql-repack.html).
- [Vitess Online DDL](https://vitess.io/docs/24.0/user-guides/schema-changes/managed-online-schema-changes/) and [VReplication reference](https://vitess.io/docs/24.0/reference/vreplication/).
- [Stripe engineering — Online migrations at scale](https://stripe.com/blog/online-migrations).
- [GitHub Scientist](https://github.com/github/scientist).
- [Slack engineering — Scaling Datastores at Slack with Vitess](https://slack.engineering/scaling-datastores-at-slack-with-vitess/).
- [Figma — How Figma's databases team lived to tell the scale](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/) and [The growing pains of database architecture](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/).
- [Martin Fowler — ParallelChange](https://martinfowler.com/bliki/ParallelChange.html).
