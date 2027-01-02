---
title: Change data capture
description: "Polling, triggers, dual writes and log-based CDC compared: PostgreSQL slots, REPLICA IDENTITY and TOAST, MySQL binlog and GTID, DBLog watermark snapshots, schema evolution and the transactional outbox."
date: 2026-06-19
lastVerified: 2027-01-02
tags: [foundations, "distributed-systems", databases, "change-data-capture", debezium, "data-engineering"]
---
# Change data capture

## The short version

Application-level **dual writes** fail the moment a process crashes between the database `COMMIT` and the broker `publish()`, and they never see direct SQL, bulk imports or another service writing to the same tables. Polling needs no database configuration, but it misses hard deletes, fights clock skew and taxes the database continuously. Triggers run inside the write transaction and contend on shadow tables.

**Log-based change data capture (CDC)** reads the database's own durability log instead: PostgreSQL WAL through logical decoding, the MySQL binary log (`ROW` format with GTIDs), or MongoDB change streams. It emits committed changes in commit order, with no second write in the application. The price is that you now operate a pipeline attached to your primary database, and most of this note is about the ways that can hurt.

## The worked example

Northloom is a fictional direct-to-consumer commerce platform, used here to make WAL retention and recovery time concrete. It has 20,000 SKUs and 100,000 variants, and needs catalog changes to reach a search index, a Redis cache and a warehouse. **Every number below is an assumption chosen for the arithmetic, not a measurement.**

The recommendation, argued in the rest of the note:

- **Catalog to search, cache and warehouse:** log-based CDC (Debezium with `pgoutput` on a PostgreSQL logical replication slot), not dual writes or timestamp polling, so hard deletes, price edits and backfills cannot silently drift.
- **Domain events for other services:** split the stream. Raw table CDC goes only to internal warehouse and search topics, with PII columns excluded. Business events (`PriceChanged`, `VariantDiscontinued`) go through an insert-only **transactional outbox**.
- **Primary database protection:** cap retained WAL with `max_slot_wal_keep_size` (the default `-1` is unlimited), so a stalled connector loses its slot instead of filling `pg_wal` and stopping checkout.
- **Recovery and onboarding:** incremental snapshots, so backfills and resyncs interleave with live streaming without global table locks.

### Load and WAL numbers

| Quantity | Rate | Arithmetic |
| :--- | :--- | :--- |
| Catalog, price and stock mutations, average | 1,200 rows/min | 20 rows/s, 1.728M rows/day |
| Same, at peak (flash drops, repricing) | 6,000 rows/min | 5 × average, 100 rows/s |
| Bulk catalog import burst | 60,000 rows/min | 1,000 rows/s for 10–15 minutes |
| Raw CDC envelope (about 2,000 B: before, after, metadata) | 2.4 MB/min average, 12 MB/min peak | 3.456 GB/day on average |
| WAL from **all** OLTP tables on the primary | 100 MB/min average, 250 MB/min peak | 30 GB in two hours at peak |
| WAL during a bulk backfill | 400 MB/min | 48 GB in two hours, more than the 40 GB free for `pg_wal` |
| Catalog incremental snapshot, 100,000 rows | 10 chunks of 1,000 rows per minute | 100 chunks, 10 minutes |
| Re-snapshot of a 20M-row orders table | 10,000 rows/min | 2,000 minutes, about 33 hours |
| Kafka disk, 7 days, RF 3, 20 MB/min blended | 28.8 GB/day before replication | 604.8 GB before compression and compaction |

The WAL rows matter most. With a 20 GB cap, a dead connector can be repaired for about 80 minutes at peak and 50 minutes during a backfill before the slot is invalidated. Then you are re-snapshotting, and for the orders table that is more than a day.

### Questions that change the design

1. **Do consumers need row state or business intent?** A warehouse mirror wants every column change (`before` and `after`). An email service needs `PriceDroppedForVip`, not an ambiguous `UPDATE` touching four columns.
2. **Are rows hard-deleted?** Timestamp polling cannot see a `DELETE FROM`.
3. **Who controls the primary's configuration?** Log-based CDC needs logical WAL (PostgreSQL) or `binlog_format = ROW` (MySQL), replication privileges and slot-lag alerting.
4. **How much WAL does the whole cluster write while a connector is down?** A replication slot pins **every** WAL segment from `restart_lsn` onwards, including writes to tables that are not in the publication.

### What CDC does not give you

- **A distributed transaction.** Propagation happens after commit and is eventually consistent; search will not read your writes.
- **An API contract.** Raw table rows expose private columns, foreign-key internals and every refactor to consumers.
- **End-to-end exactly-once.** Broker guarantees stop at Kafka, so sinks must still apply changes idempotently.

### How success is measured

| Role | Metric | Target | Evidence |
| :--- | :--- | :--- | :--- |
| Primary | Catalog-to-search divergence | 0 undetected row or delete mismatches older than 5 minutes | Daily checksum by SKU hash between a replica and the search index |
| Guardrail: availability | `pg_wal` held by the CDC slot | Under half of free headroom (under 20 GB of 40 GB) | `pg_replication_slots` lag bytes and `wal_status` |
| Guardrail: latency | p99 commit-to-search lag | 2 s or less, 30 s or less during imports | Heartbeat `source.ts_ms` against sink write time |
| Guardrail: security | PII columns outside allow-listed topics | 0 | Schema field policy in CI, connector `column.exclude.list` |

## Capture mechanisms

Every database already maintains a durable write-ahead or binary log for crash recovery and physical replication. The four capture patterns differ on write-path coupling, delete fidelity, and database privileges ([Debezium: Advantages of Log-Based CDC](https://debezium.io/blog/2018/07/19/advantages-of-log-based-change-data-capture/)):

| Pattern | Mechanism | Hard deletes | Write-path impact | Direct SQL & migrations | Primary failure mode |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Dual write** | App commits to DB, then calls `broker.publish()` | Yes (if app remembers) | Extra network RTT + timeout | **Missed** | Crash between DB commit and publish causes silent drift |
| **Polling** | `SELECT ... WHERE updated_at > :hwm` on replica | **Missed** (needs soft deletes) | Continuous query + index scan tax | Captured if `updated_at` bumps | Long txn commits behind `:hwm`; clock skew |
| **Trigger-based** | `AFTER INSERT/UPDATE/DELETE` writes shadow table | Yes | Synchronous latency + hot-table locks | Captured | Shadow-table contention; trigger drift on DDL |
| **Log-based CDC** | Decodes WAL / binlog / oplog via replication stream | **Yes** (with tombstones) | No app-path write overhead | **Captured** in commit order | Pinned replication slot fills disk; schema/TOAST hazards |

Dual writes have no atomic boundary: the database and the broker commit independently, and no retry logic closes the gap without a coordinator. XA/2PC exists, adds blocking latency, and Kafka does not take part in it. [KIP-939](https://issues.apache.org/jira/browse/KAFKA-15370), which would let Kafka join an externally coordinated 2PC, is accepted but had not shipped as of Kafka 4.4.

## Log-based CDC internals

```mermaid
%% Diagram: Log-based CDC pipeline with a transactional outbox
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    APP[Application] -->|"one transaction:<br/>row change + outbox row"| DB[("PostgreSQL")]
    DB --> WAL[WAL]
    WAL --> SLOT[Replication slot<br/>and pgoutput]
    SLOT --> DBZ[Debezium on<br/>Kafka Connect]
    DBZ --> RAW[Raw table topics]
    DBZ --> EVT[Domain event topics]
    RAW --> SINKS[Search, cache,<br/>warehouse]
    EVT --> SVC[Other services]
```

*The application writes once. Everything downstream is derived from the log, and the slot is the only part that can push back on the primary.*

| Database | Log mechanism | Access protocol | Resumable position | Key config requirements |
| :--- | :--- | :--- | :--- | :--- |
| **PostgreSQL** | WAL (Write-Ahead Log) | Logical replication slot + output plugin | LSN (Log Sequence Number) | `wal_level = logical`, `max_replication_slots`, `max_wal_senders`, `max_slot_wal_keep_size` |
| **MySQL** | Binary log | Binlog replication client protocol | GTID (`server_uuid:tx_id`) or file:pos | `log_bin`, `binlog_format = ROW`, `binlog_row_image = FULL`, `binlog_expire_logs_seconds` |
| **MongoDB** | Oplog | Change Streams API (replica set / sharded) | Resume token (`_id`) | Replica set required; before-images need `changeStreamPreAndPostImages` on the collection (6.0+) and `fullDocumentBeforeChange` |
| **SQL Server** | Transaction log | CDC capture tables / log reader | LSN | Database + table-level CDC enabled via system stored procedures |

### PostgreSQL WAL, `pgoutput` and `REPLICA IDENTITY`

PostgreSQL [logical decoding](https://www.postgresql.org/docs/current/logicaldecoding.html) turns committed WAL records into row-level change events through an output plugin, which the [Debezium PostgreSQL connector](https://debezium.io/documentation/reference/stable/connectors/postgresql.html) consumes over a replication connection:

```ini
# postgresql.conf
wal_level = logical                # required for logical decoding
max_replication_slots = 4          # at least one per connector/consumer
max_wal_senders = 4                # concurrent replication connections
max_slot_wal_keep_size = '20GB'    # PG 13+; default is -1 (unlimited!)
```

```sql
-- Publication scopes which tables are decoded.
-- The connector can create the slot itself; it is shown manually here.
CREATE PUBLICATION dbz_catalog FOR TABLE public.catalog_variants, public.outbox;
SELECT pg_create_logical_replication_slot('debezium_catalog', 'pgoutput');
```

From PostgreSQL 19, a server left at `wal_level = replica` switches logical decoding on by itself when the first logical slot is created, with [no restart](https://www.postgresql.org/docs/19/logicaldecoding-explanation.html), and `effective_wal_level` shows what is in force. Dropping or invalidating the last logical slot switches it off again, which also invalidates slots on standbys. On PostgreSQL 18 and earlier, `wal_level = logical` is required and changing it means a restart.

- **Output plugins:** `pgoutput` is PostgreSQL's built-in binary logical replication plugin, so no third-party extension installation is required. It is not Debezium's default: `plugin.name` defaults to `decoderbufs`, so set `plugin.name=pgoutput` explicitly. `wal2json` emits JSON for external tools; `test_decoding` emits human-readable text for debugging.
- **Failover slots (PostgreSQL 17+):** [PostgreSQL 17](https://www.postgresql.org/docs/17/logical-replication-failover.html) added logical replication failover slot synchronization. Creating a slot with `failover = true` lets physical standbys with `sync_replication_slots = on` synchronize its position via the `slotsync` worker, so a promoted standby can resume CDC without a full re-snapshot (in Debezium, set `slot.failover=true`). Older releases required external tooling or re-snapshotting after primary failover.
- **`REPLICA IDENTITY` and `before` images:**

| Setting | Logged on `UPDATE`/`DELETE` | Trade-off |
| :--- | :--- | :--- |
| `DEFAULT` | Primary key columns only: on `DELETE`, and on `UPDATE` only when a key column changes | Smallest WAL; unchanged TOASTed columns omitted on `UPDATE` |
| `USING INDEX idx` | Columns of a unique, non-partial, non-deferrable `NOT NULL` index | Good when no PK exists or an alternate key is needed |
| `FULL` | Entire previous row (`before`) + full values including unchanged TOAST | Highest WAL amplification; required for full before-images and unchanged TOAST recovery |
| `NOTHING` | No old row identity logged | On a table in a publication that publishes them, `UPDATE`/`DELETE` statements fail with an error |

- **Idle slots and heartbeats:** when only low-traffic tables are in the publication, `confirmed_flush_lsn` can stall even while high-traffic unrelated tables generate gigabytes of WAL. Configuring Debezium's `heartbeat.interval.ms` with a periodic write (`heartbeat.action.query`) forces the slot to advance across unrelated cluster activity.

### MySQL binary log and GTID

Connectors read the [binary log](https://dev.mysql.com/doc/refman/8.0/en/binary-log.html) as a replication client and track their position by [GTID](https://dev.mysql.com/doc/refman/8.4/en/replication-gtids-concepts.html) or file and offset:

```ini
# my.cnf
server-id = 1
log_bin = mysql-bin
binlog_format = ROW                # the default; variable deprecated since 8.0.34
binlog_row_image = FULL            # include full before and after row images
binlog_expire_logs_seconds = 259200 # 3 days (replaces the removed expire_logs_days)
gtid_mode = ON
enforce_gtid_consistency = ON
```

`STATEMENT` format logs SQL text (non-deterministic functions and `LIMIT` updates cannot be reconstructed reliably); `MIXED` switches unpredictably. `ROW` logs exact row images. GTIDs (`server_uuid:transaction_id`) decouple connector offsets from rotating binlog filenames so failover to a replica resumes without duplicate or skipped commits.

## Transactional outbox: domain events instead of row diffs

Raw CDC answers *"which column changed on table `X`?"*. The [transactional outbox pattern](https://microservices.io/patterns/data/transactional-outbox.html) (Chris Richardson; [AWS Prescriptive Guidance](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)) answers *"which business event occurred?"* by inserting an event row into an `outbox` table inside the **same database transaction** as the business mutation:

```sql
CREATE TABLE outbox (
  id             UUID PRIMARY KEY,
  aggregatetype  VARCHAR(128) NOT NULL,  -- routes topic: events.<aggregatetype>
  aggregateid    VARCHAR(128) NOT NULL,  -- Kafka partition key for ordering
  type           VARCHAR(128) NOT NULL,  -- e.g. PriceChanged, VariantDiscontinued
  payload        JSONB NOT NULL,         -- versioned domain contract (no PII leak)
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

BEGIN;
UPDATE catalog_variants SET price_cents = 4900 WHERE id = 'var_8842';
INSERT INTO outbox (id, aggregatetype, aggregateid, type, payload)
VALUES (
  gen_random_uuid(),
  'CatalogVariant',
  'var_8842',
  'PriceChanged',
  '{"schemaVersion":1,"sku":"SKU-104","variantId":"var_8842","priceCents":4900,"previousPriceCents":5900}'::jsonb
);
COMMIT;
```

Debezium's [`EventRouter` SMT](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html) transforms each outbox `INSERT` into a clean domain event keyed by `aggregateid` and, with `route.topic.replacement=events.${routedByValue}` (the default is `outbox.event.${routedByValue}`), routed to `events.<aggregatetype>`—and because outbox rows are insert-only, they avoid `UPDATE` TOAST omission and decouple consumers from table column renames:

| Dimension | Raw table CDC | Outbox + CDC hybrid (`EventRouter`) |
| :--- | :--- | :--- |
| **Captures intent** | No — infers intent by diffing columns | **Yes** — explicit event type (`PriceChanged` vs typo fix) |
| **Schema coupling** | High — internal `ALTER TABLE` leaks to consumers | Low — versioned JSON/Avro payload contract |
| **Direct SQL / DBA fixes** | Captured automatically | Bypassed unless script also writes outbox row |
| **PII exposure risk** | High unless columns excluded per connector | Low — producer selects exact allowlisted fields |
| **TOAST `UPDATE` quirk** | Exposed unless `REPLICA IDENTITY FULL` | Avoided — outbox table is `INSERT`-only |
| **Best fit** | Warehouse mirrors, audit tables, search projections | Cross-service workflows, notifications, public event contracts |

**Pruning note:** keep the outbox table small by deleting or partitioning outbox rows. Because Debezium reads the insert from the WAL rather than from the persisted row, a row can be deleted as soon as its insert commits (even in the same transaction), and `EventRouter` automatically filters out the resulting `DELETE` events.

## Snapshots

A new connector—or one recovering from an invalidated replication slot—must read historical rows **and** switch over to the live log without missing or duplicating mutations.

- **Traditional initial snapshot (`snapshot.mode = initial`):** opens a consistent `REPEATABLE READ` snapshot (or brief table locks on MySQL), exports the entire table, then begins streaming from the snapshot LSN/GTID. On small tables this finishes in minutes, but on large tables a long-running snapshot holds back PostgreSQL `VACUUM` horizons (table/index bloat) and cannot be paused mid-flight.
- **DBLog incremental snapshot (watermark algorithm):** introduced in the [DBLog paper (Andreakis et al., 2020)](https://arxiv.org/abs/2010.12597) and adopted upstream in [Debezium 1.6+ incremental snapshots](https://debezium.io/blog/2021/10/07/incremental-snapshots/), it interleaves small primary-key chunks with live streaming using a signaling table (`signal.data.collection`):

```mermaid
%% Diagram: DBLog watermark chunk reconciliation
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Connector
    participant DB as Database
    participant L as Change log
    participant K as Kafka

    C->>DB: write LOW watermark
    C->>DB: SELECT one primary-key chunk
    C->>DB: write HIGH watermark
    L-->>C: LOW watermark
    L-->>C: live changes (drop matching keys from the chunk)
    C->>K: emit live changes
    L-->>C: HIGH watermark
    C->>K: emit surviving chunk rows as op = r
```

*Any row that changed while its chunk was being read is dropped from the chunk, so an older read never overwrites a newer change.*

1. An operator inserts an `execute-snapshot` signal row naming the target tables.
2. Connector writes a **`LOW` watermark** row to the signaling table (captured in the live WAL/binlog stream).
3. Connector runs a bounded query for one primary-key chunk: `SELECT * FROM t WHERE pk >= :start AND pk < :end ORDER BY pk` (e.g., `1,000` rows), holding chunk rows in memory keyed by PK.
4. Connector writes a **`HIGH` watermark** row to the signaling table.
5. While live log events between `LOW` and `HIGH` arrive, **any live event whose PK matches a row in the chunk buffer evicts the older chunk row** so the live mutation wins.
6. After `HIGH` arrives in the log, the connector emits the surviving chunk rows marked `op = "r"` (read), then advances to the next PK chunk.

**Why this matters operationally:** no global table lock, zero long-running `REPEATABLE READ` transaction pinning `VACUUM`, safe pause/resume between chunks, and full compatibility with live traffic. Note that chunked snapshots require a primary key (or a `surrogate-key` named in the `execute-snapshot` signal) and downstream consumers must tolerate `op = "r"` replay via idempotent upserts.

## Deletes, tombstones, and log compaction

When a row is hard-deleted in PostgreSQL (`DELETE FROM catalog_variants WHERE id = 'var_8842'`), Debezium emits **two** Kafka records by default for the same key:

1. **Delete envelope (`op: "d"`):** carries `before` (PK or full row per `REPLICA IDENTITY`), `after: null`, and `source` metadata.
2. **Tombstone record (`key = var_8842`, `value = null`):** signals **Kafka log compaction** to discard earlier records for this key; the tombstone itself is removed after `delete.retention.ms` (default 24 hours in Kafka).

If you apply Debezium's `ExtractNewRecordState` SMT to flatten envelopes for downstream sinks, choose `delete.tombstone.handling.mode` deliberately (it replaces the older `drop.tombstones` and `delete.handling.mode` options):

| `delete.tombstone.handling.mode` | Emitted on `DELETE` | Log compaction removes key? | Sink action |
| :--- | :--- | :--- | :--- |
| `tombstone` (default) | Only the null tombstone | Yes | Sink must map `null` value to delete (`behavior.on.null.values = delete`) |
| `drop` | Nothing (delete event and tombstone both removed) | No | Downstream never learns of the delete |
| `rewrite` | Flattened `before` row + `__deleted = "true"`; tombstone removed | No | Sink handles the soft-delete flag |
| `rewrite-with-tombstone` | Rewritten row, then tombstone | Yes | Sink handles flag and tombstone |
| `delete-to-tombstone` | Delete record converted into a tombstone | Yes | Same as `tombstone` |

**Cache and search trap:** an Elasticsearch/OpenSearch sink with `behavior.on.null.values = "delete"` translates the null tombstone directly into a document delete. If a developer sets `delete.tombstone.handling.mode = drop` to avoid `NullPointerException` in a consumer, **deleted products remain searchable forever** and compacted topics keep the last value of every deleted key.

## Schema evolution and DDL hazards

Raw CDC payloads change shape whenever DDL runs on the source database. Pairing Kafka Connect with a Schema Registry (Avro, Protobuf, or JSON Schema) attaches a compact schema ID to each message instead of repeating schemas per row.

| Compatibility mode | Rule | Safe deployment order |
| :--- | :--- | :--- |
| `BACKWARD` | New schema reads old records | Upgrade consumers before producers |
| `BACKWARD_TRANSITIVE` | Latest schema reads **all** prior versions | Recommended default for compacted/replayed CDC topics |
| `FORWARD` | Old schema reads new records | Upgrade producers before consumers |
| `FULL` | Both backward and forward | Safest; prohibits many structural changes |

**Expand-and-contract pattern for breaking DDL** (renaming `title` → `display_title`, changing column type, dropping a column):

1. **Expand:** `ALTER TABLE catalog_variants ADD COLUMN display_title TEXT NULL;` (backward compatible).
2. **Dual-write:** update application code to write both `title` and `display_title`.
3. **Backfill:** copy historical values in throttled batches (avoid one huge transaction that spikes CDC heap and WAL).
4. **Switch readers:** deploy downstream sinks/consumers reading `display_title` with fallback to `title`.
5. **Contract:** stop writing `title`, verify zero readers remain, then `ALTER TABLE ... DROP COLUMN title;`.

**Engine difference:** PostgreSQL logical decoding (`pgoutput`) emits relation metadata inline with WAL messages, so Debezium does not require a separate schema-history topic. MySQL/MariaDB connectors by default keep an internal schema history topic (`schema.history.internal.kafka.topic`) to replay DDL history across restarts. It must have a single partition, `cleanup.policy=delete` with effectively infinite retention, and must **never be compacted**; losing it forces a schema-history recovery before the connector can stream again. Debezium 3.8 added an opt-in mode that derives the schema from the binlog instead ([`binlog.metadata.based.schema=true`](https://debezium.io/documentation/reference/stable/connectors/mysql.html), which requires `binlog_row_metadata=FULL`).

## Ordering and consumer idempotency

Debezium guarantees commit-order emission within a source transaction, and Kafka preserves message order **only within a single partition**. Partitioning by primary key (`catalog_variants.id`) or outbox `aggregateid` ensures every mutation for one SKU lands on the same partition in order—while allowing parallel consumption across SKUs.

**Where exactly-once stops:** [KIP-618](https://cwiki.apache.org/confluence/display/KAFKA/KIP-618%3A+Exactly-Once+Support+for+Source+Connectors) added source-connector exactly-once semantics (EOS) to Kafka Connect 3.3+ (distributed mode, `exactly.once.source.support=enabled`, connector `exactly.once.support=required`), and [Debezium 3.3.0](https://debezium.io/blog/2025/10/01/debezium-3-3-final-released/) (Oct 2025) extended EOS across all core connectors ([Debezium EOS docs](https://debezium.io/documentation/reference/stable/configuration/eos.html)). That atomically commits **Kafka records + Connect source offsets** inside one Kafka transaction—it does **not** cover the sink hop into Elasticsearch, Redis, or Snowflake.

Close the loop at every sink with an idempotent version guard keyed on the source LSN (on MySQL use a row version column or binlog coordinates; GTIDs from different servers are not orderable):

```sql
-- Warehouse / projection sink upsert (PostgreSQL example)
INSERT INTO catalog_projection (variant_id, title, price_cents, source_lsn)
VALUES ($1, $2, $3, $4)
ON CONFLICT (variant_id) DO UPDATE
SET title       = EXCLUDED.title,
    price_cents = EXCLUDED.price_cents,
    source_lsn  = EXCLUDED.source_lsn
WHERE catalog_projection.source_lsn < EXCLUDED.source_lsn;
```

Events replayed after a connector failover or consumer rebalance are dropped, because their `source_lsn` is not newer than the stored one. Per row this comparison is safe: row locks mean a second writer cannot change the row until the first has committed, so its change lands later in the WAL. It is not a commit order across different rows.

Deletes need one more step. If the sink removes the row, it also forgets the LSN, and a replayed older upsert brings the row back until the delete is replayed after it. Keeping a soft-deleted row with its `source_lsn` for the replay window closes that hole.

## Choosing a tool

| Option | Latency | Operational footprint | Primary keys missing | Cost shape | Best fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Debezium + Kafka Connect** | Sub-second | High (Kafka + Connect + Registry + slot ops) | PostgreSQL without replica identity: only create events are emitted | Self-managed cluster + worker infra | Sub-second multi-sink fan-out, outbox + custom SMTs |
| **AWS DMS** | Seconds–minutes | Low (managed replication instance or Serverless) | **`UPDATE`/`DELETE` ignored** for PostgreSQL sources ([AWS DMS docs](https://docs.aws.amazon.com/dms/latest/userguide/CHAP_Source.PostgreSQL.html)) | Hourly instance or per-DCU-hour Serverless ([pricing](https://aws.amazon.com/dms/pricing/)) | AWS-native targets (S3, Redshift, Kinesis) without Kafka ops |
| **Maxwell's Daemon** | Sub-second | Medium (single process, JSON) | Keys messages by primary key; partitions by database [unless told otherwise](https://maxwells-daemon.io/producers/) | Lightweight self-managed compute | MySQL-only teams wanting JSON without Kafka Connect |
| **Managed ELT (e.g. Fivetran)** | Minutes (tier-dependent) | Lowest (SaaS) | Provider-dependent | MAR-based subscription ([pricing](https://www.fivetran.com/pricing)) | Warehouse-only analytics with zero sub-second search need |

### Prior art

- **LinkedIn Databus** (open-sourced 2013, in production earlier): relays hold a log of recent changes, and a bootstrap service keeps a moving snapshot for new or fallen-behind consumers, so they never go back to the OLTP primary ([LinkedIn Engineering](https://engineering.linkedin.com/data-replication/open-sourcing-databus-linkedins-low-latency-change-data-capture-system)).
- **Netflix DBLog:** watermark-bracketed chunk reads for MySQL and PostgreSQL that need no long table locks; Debezium later adopted the idea ([Netflix TechBlog](https://netflixtechblog.com/dblog-a-generic-change-data-capture-framework-69351fb9099b), [arXiv:2010.12597](https://arxiv.org/abs/2010.12597)).
- **Airbnb SpinalTap + Riverbed:** SpinalTap propagates MySQL, DynamoDB, and in-house storage mutations into Kafka ([Airbnb Engineering](https://medium.com/airbnb-engineering/capturing-data-evolution-in-a-service-oriented-architecture-72f7c643ee6f)); Riverbed consumes CDC events from Kafka online and uses Apache Spark for offline backfill, processing 2.4 billion events a day into 50+ materialized views across payments, search, and other features ([InfoQ, 2023](https://www.infoq.com/news/2023/10/airbnb-riverbed-introduction/)).
- **Shopify Debezium:** set out to replace batch extraction across its sharded MySQL monolith with Debezium on Kafka Connect + Schema Registry; as of its 2021 write-up, snapshots still held read locks and blocked binlog streaming, and incremental snapshotting was planned work ([Shopify Engineering](https://shopify.engineering/capturing-every-change-shopify-sharded-monolith)).
- **WePay Cassandra CDC:** deployed per-node commit-log agents that publish without deduplication or ordering, and resolved both at read time in BigQuery views (it considered primary-agent partition ownership and passed on it); the agent was open-sourced as a Debezium connector ([WePay Engineering](https://web.archive.org/web/20251208233738/https://wecode.wepay.com/posts/streaming-cassandra-at-wepay-part-1), [Debezium Cassandra docs](https://debezium.io/documentation/reference/stable/connectors/cassandra.html)).

## The recommendation for Northloom

The grades below are my judgement for this workload, not a benchmark.

| Criterion | Dual Write | Polling | Debezium + Raw CDC only | **Debezium + Raw CDC + Outbox (Selected)** | AWS DMS Serverless |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Eliminates crash-gap drift (`Risk`) | Fail | Partial | **Pass** | **Pass** | Pass |
| Hard-delete fidelity (`tombstones`) | Partial | Fail | **Pass** | **Pass** | Pass |
| Domain intent for other services | Pass | Fail | Fail | **Pass** | Fail |
| PII isolation on event bus | Pass | Partial | Fragile | **Pass** (outbox allowlist) | Partial |
| Sub-second cache/search lag | Pass | Fail | **Pass** | **Pass** | Fail (seconds–minutes) |
| Ops effort | Low | Low | Medium–High | Medium–High | Low |

### Rejected options

- **Dual writes:** violates atomicity on the first container crash between `COMMIT` and `publish()`, and misses direct SQL repairs.
- **Polling:** fails Northloom's hard-delete requirement and burns continuous replica I/O.
- **AWS DMS as primary catalog bus:** seconds-to-minutes latency violates the `≤ 2 s` search freshness target, ignores updates and deletes on PK-less PostgreSQL tables, and lacks `EventRouter` outbox semantics. DMS remains a viable option solely for secondary batch warehouse loads if Kafka Connect is ever retired.

### What would change the call

If Northloom drops sub-second search/cache invalidation and only needs hourly warehouse tables, retire Debezium + Kafka Connect and move to managed DMS/ELT. If database access is lost (locked third-party SaaS DB), fall back to trigger-based capture on bounded tables or vendor webhooks.

## Operating it

### Failure modes

| # | Failure mode | Root mechanism | Impact | Mitigation |
| :--- | :--- | :--- | :--- | :--- |
| 1 | **Abandoned slot fills disk** | PG default `max_slot_wal_keep_size = -1` pins all cluster WAL past `restart_lsn` | Primary `pg_wal` fills; OLTP writes halt | Set `max_slot_wal_keep_size` below free disk headroom (e.g. `20GB` on `40GB` free); alert on `NOT active` and lag bytes |
| 2 | **TOAST unchanged values (PG)** | On `UPDATE`, unchanged out-of-line TOAST columns (`> ~2 KB`) are omitted under `REPLICA IDENTITY DEFAULT` | Debezium emits `__debezium_unavailable_value`; naive sink wipes description | Use `REPLICA IDENTITY FULL` (accepting extra WAL), merge non-placeholder fields in sink, or route through `INSERT`-only outbox |
| 3 | **Missing primary key** | Table lacks PK / unique `NOT NULL` index | PostgreSQL rejects `UPDATE`/`DELETE` once the table is published (unless `REPLICA IDENTITY FULL`); AWS DMS ignores them | Enforce PK on all CDC-eligible tables in migration CI checks |
| 4 | **Breaking DDL breaks connector/sinks** | Rename/drop/type-change violates `BACKWARD_TRANSITIVE` compatibility | Task stalls or consumers crash on deserialization | Expand-and-contract DDL; test migrations in staging against live Debezium; keep outbox contracts decoupled |
| 5 | **Snapshot lock storm / vacuum bloat** | Initial consistent snapshot holds long `REPEATABLE READ` horizon or table locks | Dead tuples pile up; read latency spikes | Use DBLog incremental snapshots (`signal.data.collection`) with bounded chunk size and throttling |
| 6 | **PII leaked in raw CDC stream** | Raw table capture includes `email`, `phone`, `address` replicated to wide topics | Unauthorized PII sprawl across search/analytics | Mandatory `column.exclude.list` allow/deny audit, dedicated restricted topics, and outbox event projection |
| 7 | **Large single-transaction batch** | Updating millions of rows in one `BEGIN...COMMIT` forces connector to buffer entire txn | Connector heap OOM, restart loop, multi-minute lag | Chunk batch jobs (e.g., `5,000` rows/txn) and monitor uncommitted txn buffer size |

For slot sizing and behaviour in more depth, see Gunnar Morling's [Mastering PostgreSQL Replication Slots](https://www.morling.dev/blog/mastering-postgres-replication-slots/).

### Phased rollout and rollback

| Phase | Scope | Go / No-Go signal | Rollback procedure |
| :--- | :--- | :--- | :--- |
| **1. Shadow capture** | Enable `wal_level = logical`, `max_slot_wal_keep_size = '20GB'`, deploy Debezium writing to shadow Kafka topics only | Slot `active = true`, WAL lag `< 1 GB`, zero connector task restarts over 48 hr | Pause/delete connector and **drop replication slot** (`pg_drop_replication_slot`) so WAL never pins |
| **2. Canary sink (read-only diff)** | Consume shadow topic in comparator comparing CDC state vs live search index (no writes to prod index) | `0` unexplained diffs across 24 hr, including synthetic delete and TOAST-update tests | Disable comparator consumer; production search path untouched |
| **3. Dual-index cutover** | Index into new search alias from CDC + outbox; verify query parity, then swap alias atomically | p99 lag `≤ 2 s`, tombstone deletes verified, rollback alias kept warm 7 days | Repoint search alias to previous index; retain Kafka topics for replay |
| **4. Retire legacy write path** | Remove app-level dual write or polling cron after 14 days clean reconciliation | Zero manual backfills, Schema Registry checks green in CI | Re-enable feature-flagged write path if CDC is permanently retired |

### Monitoring and alerts

The thresholds are starting points for the Northloom cap, to be tuned against real traffic.

```sql
-- PostgreSQL slot health, retained WAL bytes, and invalidation status (PG 13+)
SELECT slot_name,
       active,
       wal_status, -- reserved | extended | unreserved | lost
       pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) AS lag_bytes,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS lag_pretty
FROM pg_replication_slots
WHERE slot_type = 'logical';
```

| Signal | Source metric / query | Alert threshold | On-call action |
| :--- | :--- | :--- | :--- |
| **Slot lag bytes** | `pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)` | Warn `> 5 GB` · Page `> 12 GB` (on `20 GB` cap) | Inspect connector logs / Kafka broker health; verify `heartbeat.interval.ms` |
| **Slot inactive or `lost`** | `NOT active` or `wal_status = 'lost'` | Page after `5 min` inactive · Immediate on `lost` | Restart task; if `lost`, recreate slot and trigger DBLog incremental snapshot |
| **Connector / task health** | Kafka Connect REST `/connectors/<name>/status` | Page if any task `state != RUNNING` for `> 2 min` | Check DLQ/exception trace (DDL, auth, OOM); do not ignore failed tasks |
| **End-to-end watermark age** | `now() - last_heartbeat.source.ts_ms` | Warn `> 30 s` · Page `> 2 min` | Trace lag split: DB decode vs Kafka produce vs sink apply |
| **Tombstone & DLQ rate** | Kafka Connect JMX + sink error topic rate | Warn on unexpected delete spike (`> 10×` baseline) or any DLQ message | Halt automated delete sink if mass accidental delete suspected |

**Ownership:** DB Platform owns `postgresql.conf`, `max_slot_wal_keep_size`, and failover slot sync; Data Platform owns Kafka Connect, Schema Registry, and connector upgrades; Catalog team owns the `outbox` event contract and search sink idempotency.

## Glossary

| Term | Definition |
| :--- | :--- |
| **WAL** | Write-Ahead Log — PostgreSQL's sequential transaction log used for durability and replication |
| **LSN** | Log Sequence Number — monotonically increasing 64-bit byte offset in PostgreSQL WAL |
| **Binlog** | MySQL's binary log recording committed row changes (`ROW` format) or SQL statements |
| **GTID** | Global Transaction Identifier (`server_uuid:tx_id`) — topology-wide MySQL transaction ID |
| **Logical replication slot** | PostgreSQL cursor pinning WAL from `restart_lsn` until the consumer acknowledges `confirmed_flush_lsn` |
| **`pgoutput`** | PostgreSQL's built-in binary logical decoding output plugin; set `plugin.name=pgoutput` in Debezium (its default is `decoderbufs`) |
| **`REPLICA IDENTITY`** | PostgreSQL table setting controlling which old-row columns are written to WAL on `UPDATE`/`DELETE` |
| **TOAST** | The Oversized-Attribute Storage Technique — PostgreSQL out-of-line storage for large column values |
| **Tombstone** | Kafka record with non-null key and `null` value signaling key deletion for log compaction |
| **DBLog watermark** | `LOW`/`HIGH` sentinel writes bracketing a primary-key chunk so live log events reconcile cleanly with chunk reads |
| **Transactional outbox** | Table written in the same ACID transaction as business state, tailed by CDC to publish domain events atomically |

## References

### Official documentation

- [Debezium Architecture](https://debezium.io/documentation/reference/stable/architecture.html) — connector runtime, snapshots, streaming, and envelope format
- [Debezium PostgreSQL Connector](https://debezium.io/documentation/reference/stable/connectors/postgresql.html) — `pgoutput`, replication slots, TOAST handling, heartbeats, and slot lag behavior
- [Debezium Outbox Event Router SMT](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html) — `EventRouter` configuration and routing semantics
- [Debezium Exactly-Once Semantics](https://debezium.io/documentation/reference/stable/configuration/eos.html) — Kafka Connect 3.3+ worker and connector EOS configuration
- [Debezium 3.3.0.Final Release Notes](https://debezium.io/blog/2025/10/01/debezium-3-3-final-released/) — EOS extended across core connectors
- [Debezium Cassandra Connector](https://debezium.io/documentation/reference/stable/connectors/cassandra.html) — standalone per-node commit-log agent
- [PostgreSQL Logical Replication](https://www.postgresql.org/docs/current/logical-replication.html) and [Logical Decoding](https://www.postgresql.org/docs/current/logicaldecoding.html)
- [PostgreSQL Runtime Replication Config](https://www.postgresql.org/docs/current/runtime-config-replication.html) — `wal_level`, `max_replication_slots`, `max_wal_senders`, `max_slot_wal_keep_size`
- [PostgreSQL 19 logical decoding](https://www.postgresql.org/docs/19/logicaldecoding-explanation.html): `effective_wal_level` and on-demand activation
- [Maxwell producers](https://maxwells-daemon.io/producers/): keys and partitioning
- [PostgreSQL 17 Logical Replication Failover](https://www.postgresql.org/docs/17/logical-replication-failover.html) — `failover = true` and `slotsync` worker
- [MySQL 8.0 Binary Log](https://dev.mysql.com/doc/refman/8.0/en/binary-log.html) and [MySQL 8.4 GTID Concepts](https://dev.mysql.com/doc/refman/8.4/en/replication-gtids-concepts.html)
- [MongoDB Change Streams](https://www.mongodb.com/docs/manual/changeStreams/) — oplog-backed resume tokens and before-images
- [AWS DMS Ongoing Replication (CDC)](https://docs.aws.amazon.com/dms/latest/userguide/CHAP_Task.CDC.html) and [AWS DMS Pricing](https://aws.amazon.com/dms/pricing/)
- [Fivetran Pricing](https://www.fivetran.com/pricing) — MAR-based SaaS pricing reference
- [Apache Kafka KIP-618: Exactly-Once Support for Source Connectors](https://cwiki.apache.org/confluence/display/KAFKA/KIP-618%3A+Exactly-Once+Support+for+Source+Connectors)

### Papers and engineering blogs

- Andreakis, A., et al. (2020). [*DBLog: A Watermark Based Change-Data-Capture Framework*](https://arxiv.org/abs/2010.12597) — original watermark chunking algorithm
- [Netflix TechBlog: DBLog](https://netflixtechblog.com/dblog-a-generic-change-data-capture-framework-69351fb9099b) — production incremental snapshots
- [Debezium Blog: Incremental Snapshots](https://debezium.io/blog/2021/10/07/incremental-snapshots/) — upstream adoption via signaling table
- [Shopify Engineering: Capturing Every Change](https://shopify.engineering/capturing-every-change-shopify-sharded-monolith) — Debezium at sharded MySQL scale
- [Airbnb Engineering: SpinalTap](https://medium.com/airbnb-engineering/capturing-data-evolution-in-a-service-oriented-architecture-72f7c643ee6f) — change-data propagation
- [InfoQ: Airbnb Riverbed](https://www.infoq.com/news/2023/10/airbnb-riverbed-introduction/) — distributed materialized views
- [WePay: Streaming Cassandra, Part 1](https://web.archive.org/web/20251208233738/https://wecode.wepay.com/posts/streaming-cassandra-at-wepay-part-1) — commit-log CDC design options
- [LinkedIn Engineering: Databus](https://engineering.linkedin.com/data-replication/open-sourcing-databus-linkedins-low-latency-change-data-capture-system) — relay + bootstrap-server pattern

### Patterns and operational guides

- [Transactional Outbox Pattern (microservices.io)](https://microservices.io/patterns/data/transactional-outbox.html) and [AWS Prescriptive Guidance: Transactional Outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)
- [Debezium Blog: Advantages of Log-Based CDC](https://debezium.io/blog/2018/07/19/advantages-of-log-based-change-data-capture/)
- [Gunnar Morling: Mastering PostgreSQL Replication Slots](https://www.morling.dev/blog/mastering-postgres-replication-slots/) — operational sizing and `max_slot_wal_keep_size` trade-offs
