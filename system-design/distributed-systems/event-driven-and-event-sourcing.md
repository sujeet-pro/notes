---
title: "Event-driven architecture and event sourcing"
description: "Commands, events and state transfer, sagas, the transactional outbox, and what event sourcing really costs: append-only store mechanics, CQRS projections, schema evolution and GDPR erasure."
date: 2026-08-02
lastVerified: 2027-01-02
tags: [foundations, "distributed-systems", "event-driven", "event-sourcing", cqrs, sagas, gdpr]
---
# Event-driven architecture and event sourcing

**Event-driven architecture (EDA)** is an integration pattern: services publish past-tense facts instead of blocking on synchronous call chains. **Event sourcing (ES)** is a storage pattern: an aggregate persists its state as an append-only log of immutable domain events, and current state is a fold over that log ([Martin Fowler, *What do you mean by "Event-Driven"?*, 2017](https://martinfowler.com/articles/201701-event-driven.html); [*Event Sourcing*](https://martinfowler.com/eaaDev/EventSourcing.html)). You can adopt either without the other, and confusing them is how teams end up paying for both when they wanted one. This note covers the messaging patterns first, then the mechanics and costs of event sourcing.

## The short version

The worked examples use Northloom, a fictional direct-to-consumer commerce platform.

- **Keep synchronous ACID writes on the user-facing edge** (checkout, payment authorization, stock reservation) and decouple downstream fan-out through a **transactional outbox**. Never dual-write to a database and a broker.
- **Default to CRUD plus an audit table.** Pay the event-sourcing tax (schema upcasting, snapshots, projection lag, erasure machinery) only where immutable history, replay or point-in-time queries pay it back.
- **Decide per bounded context.** Product catalog: CRUD plus outbox. Order lifecycle: mutable state plus append-only history events. Inventory movements and gift-card or store-credit ledgers: event-sourced streams, in PostgreSQL first.
- **Use Apache Kafka as the transport bus, not the event store.** It gives ordered fan-out and replayable retention, but no cheap per-stream read and no append-if-version-matches, and compaction (if enabled) deletes the history event sourcing needs.

## Design frame: Northloom's event volume

Assumed load: 20,000 page views a minute on average and 100,000 at peak, with 1% turning into orders. None of these are measurements.

| Stream | Events per order | Average | Peak |
| :--- | :--- | :--- | :--- |
| Orders placed | — | `200 / min` (`288,000 / day`) | `1,000 / min` (`≈ 16.7 / s`) |
| Order events (placed, authorised, reserved, shipped, delivered or refunded) | ~5 | `1,000 / min` | `5,000 / min` (`83 / s`) |
| Inventory events (multi-SKU carts, restocks, adjustments) | ~8 | `1,600 / min` | `8,000 / min` (`133 / s`) |
| Gift-card and credit events | ~0.2 | `40 / min` | `200 / min` (`3.3 / s`) |
| **All event-store writes** | | `2,640 / min` (`44 / s`) | `13,200 / min` (`220 / s`) |
| Catalog updates (CRUD plus outbox) | — | `≈ 0.7 / min` (1,000 admin edits a day) | — |

At an assumed 1 KB per serialized event with metadata, 3.8 million events a day is 3.8 GB of raw log a day, or 1.39 TB a year, and roughly 2.8 TB with table and B-tree indexes before any archival. At 44 writes a second on average and 220 at peak, a single partitioned PostgreSQL primary can carry this ledger without a specialised event-store cluster on day one.

## What these patterns are not

- **EDA is not a replacement for RPC.** If the caller needs an immediate `OK / rejected` answer (checkout, login, card authorization), a synchronous call with ACID semantics is simpler and faster to debug.
- **Event sourcing is not mandatory for publishing events.** A CRUD table plus a transactional outbox emits identical integration events downstream.
- **CQRS is not event sourcing.** Splitting read models from write models works over ordinary mutable tables and read replicas ([Martin Fowler, *CQRS*](https://martinfowler.com/bliki/CQRS.html)).
- **A message broker is not a query database.** Never treat a Kafka topic as an ad-hoc `find_by(customer_id)` store.

## Foundations

### 1. Request-driven vs event-driven communication

| Axis | Request-driven (sync) | Event-driven (async) |
| :--- | :--- | :--- |
| Communication | Caller blocks for response | Producer emits a fact and moves on |
| Coupling | Caller knows downstream addresses and contracts | Producer does not know who subscribes |
| Consistency | Strong inside one ACID boundary | Eventual (lag is bounded and measurable, never zero) |
| Failure blast | Cascading timeout up the call chain | Isolated per consumer with retries and DLQ |
| Adding a consumer | Coordinated producer code change and deploy | New consumer group subscribes to topic |
| Debugging | One call stack | Distributed trace joined via `correlation_id` and `causation_id` |

Eventual consistency is only usable when lag has a measured upper bound. As rough orientation, same-process views update in under a millisecond, intra-region asynchronous fan-out usually settles in tens to hundreds of milliseconds, and cross-region pipelines can take seconds. Measure your own topology rather than quoting these.

### 2. Message taxonomy: commands, events, notifications, and ECST

Hohpe and Woolf's [*Enterprise Integration Patterns*](https://www.enterpriseintegrationpatterns.com/patterns/messaging/MessageConstructionIntro.html) separates asynchronous messages into Command, Event, and Document messages. Fowler refines events by how much payload travels on the wire ([*What do you mean by "Event-Driven"?*, 2017](https://martinfowler.com/articles/201701-event-driven.html)):

| Message kind | Tense / intent | Sender knowledge | Coupling shape | Typical use |
| :--- | :--- | :--- | :--- | :--- |
| **Command message** | Imperative (`ReserveStock`, `ChargeCard`) | Sender names target handler | Tight point-to-point | Orchestrator directing a workflow step |
| **Event notification** | Past tense, thin (`OrderPlaced { orderId, href }`) | Sender oblivious to consumers | Low payload coupling; consumers call back for state | Cache invalidation, wake-up signals |
| **Event-carried state transfer (ECST)** | Past tense, full snapshot (`OrderPlaced { orderId, items, total, address }`) | Sender oblivious to consumers | Removes runtime callbacks; couples consumers to payload schema | Local read-model materialization, search sync |
| **Document message** | Neutral batch transfer | Bilateral contract | Point-to-point or object drop | ETL handoffs, partner feeds |

Three operational traps fall directly out of this table:

1. **Passive-aggressive commands.** Emitting `SendWelcomeEmail` disguised as an event re-introduces producer-to-consumer coupling ([Fowler, 2017](https://martinfowler.com/articles/201701-event-driven.html)). Emit the fact (`CustomerRegistered`) and let notification, fraud, and analytics services decide independently.
2. **Notification storms.** Thin notifications keep the producer authoritative, but 15 consumers calling `GET /orders/:id` on every burst can overload the producer during peak traffic (`1,000 orders/min × 15 = 15,000 callbacks/min`).
3. **ECST stale overwrites and payload sprawl.** ECST eliminates callbacks and lets consumers survive producer outages, at the cost of duplicated data, PII spread across topics, and out-of-order updates overwriting newer state. Always include a monotonic entity `version` in ECST payloads so consumers drop older versions.

Standardize the message envelope across boundaries using [CNCF CloudEvents 1.0.2](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md) (required `id`, `source`, `specversion`, `type`; optional `subject`, `time`, `dataschema`; plus the `correlationid` / `causationid` [correlation extension](https://github.com/cloudevents/spec/blob/main/cloudevents/extensions/correlation.md)) and document channels and payloads with [AsyncAPI 3.x](https://www.asyncapi.com/docs/reference/specification/v3.1.0) (`3.1.0`, January 2026). Use **Event Storming** ([Alberto Brandolini](https://www.eventstorming.com/book/)) before naming topics so teams agree on past-tense facts and aggregate boundaries before writing code.

### 3. Sagas: choreography vs orchestration

Distributed two-phase commit (2PC) turns a coordinator crash into a blocking outage. Multi-service workflows instead use a **saga**: a chain of local ACID transactions paired with **compensating actions** that semantically undo earlier steps on failure ([Garcia-Molina & Salem, 1987, *SAGAS*](https://www.cs.princeton.edu/techreports/1987/070.pdf); [AWS Prescriptive Guidance — Saga patterns](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/saga-patterns.html); [Microsoft Learn — Saga design pattern](https://learn.microsoft.com/en-us/azure/architecture/patterns/saga)).

Two recovery modes divide at the **pivot transaction** (the point of no return, such as payment captured or parcel handed to carrier):

- **Backward recovery (before the pivot):** execute compensating actions in reverse (`ReleaseReservation` after a declined payment).
- **Forward recovery (after the pivot):** retry forward until completion, or emit a new business action (`RefundPayment`, return shipment) because real-world side effects cannot be rolled back.

```mermaid
sequenceDiagram
    participant O as Checkout orchestrator
    participant I as Inventory
    participant P as Payments
    O->>I: ReserveStock
    I-->>O: StockReserved
    O->>P: CapturePayment
    P-->>O: PaymentDeclined
    Note over O: before the pivot, so compensate
    O->>I: ReleaseReservation
    I-->>O: ReservationReleased
```

| Dimension | Choreography (broker mesh) | Orchestration (hub-and-spoke coordinator) |
| :--- | :--- | :--- |
| Workflow location | Implicit across topic subscriptions | Explicit state machine in one service (e.g. Temporal, Step Functions, Camunda) |
| Steps fit | `2–3` simple, stable steps | `4+` steps, branches, timers, or partial rollbacks |
| Failure blast | No single coordinator; cyclic loops are easy to miss | Coordinator sits on the workflow critical path |
| Compensation & audit | Scattered across consumers; end-to-end tests need the full stack | Explicit, versioned, traced, and auditable in one place |
| Main failure mode | Event soup (workflow logic invisible without tailing N topics) | "Smart orchestrator, dumb services" (domain rules leak into coordinator) |

**Rules for every compensating action:**

- **Idempotent:** `RefundPayment(txn_123)` invoked five times produces one refund via a deterministic key.
- **Retryable:** transient failures retry with capped backoff, then escalate to a dead-letter queue (DLQ) for manual triage.
- **Order-tolerant:** commutativity avoids wedged recovery when coordinator restarts reorder messages.
- **Outbox-backed:** a compensation committed to a database without publishing its event leaves downstream consumers convinced the original step still holds.

Practical hybrid: use **choreography across bounded contexts** (`OrderPlaced` emitted by Orders, consumed independently by Analytics and Loyalty) and **orchestration inside a multi-step business workflow** (Checkout → Inventory Reserve → Payment Capture → Fulfillment).

## Transactional outbox: stopping dual writes

Publishing to a broker and committing to a database in two separate network calls produces the **dual-write bug**:

- Database commits, broker send fails → downstream services miss the event permanently.
- Broker send succeeds, database rolls back → downstream services act on a phantom order.

The **transactional outbox** commits business state and an `outbox` row inside one local ACID transaction, then a separate relay forwards committed rows to the broker ([microservices.io — Transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html); [AWS — Transactional outbox](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html)):

```sql
BEGIN;

UPDATE orders
SET status = 'placed', version = version + 1
WHERE order_id = $1;

INSERT INTO outbox (event_id, aggregate_type, aggregate_id, event_type, schema_version, payload, headers)
VALUES ($2, 'order', $1, 'OrderPlaced', 2, $3::jsonb, $4::jsonb);

COMMIT;
```

| Relay style | Mechanism | Trade-offs |
| :--- | :--- | :--- |
| **Polling publisher** | Worker runs `SELECT ... FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED` | Zero extra infrastructure; language-agnostic; adds periodic query load and `1 × poll_interval` publish lag |
| **Log-tailing CDC** | Debezium reads PostgreSQL WAL / MySQL binlog and routes via the [Outbox Event Router SMT](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html) | Near-zero polling load and commit-order delivery; requires Kafka Connect / Debezium operations and slot lag monitoring |

The outbox delivers **at-least-once**: if the relay crashes after publishing to Kafka but before marking the row sent, the next attempt re-publishes it. Every consumer must be idempotent (`INSERT INTO processed_events ... ON CONFLICT DO NOTHING` in the consumer's local transaction). Schedule a retention job (`DELETE FROM outbox WHERE published_at < now() - interval '7 days'` or partition drops) so the outbox does not outgrow business tables.

## When NOT to use event sourcing

Event sourcing turns every state change into a permanent contract. Default to **CRUD + an audit table** unless the domain forces event sourcing to earn its operating cost.

| Approach | What it gives up | Where it breaks | When it is the right pick |
| :--- | :--- | :--- | :--- |
| **Mutable rows (CRUD)** | History | Cannot answer "what was the state on Tuesday at 15:00?" | Product catalogs, settings, CMS copy, session profiles |
| **CRUD + application audit table** | Single source of truth | One forgotten code path writes state without an audit row | Standard business apps with simple compliance reporting |
| **CRUD + DB triggers for audit** | Domain intent | Sees `status: pending -> cancelled`, never *why* or which command triggered it | Basic row-change forensics where intent is optional |
| **Event sourcing** | Simple queries, cheap deletes, in-place fixes | Immutable schema debt, projection lag, snapshot maintenance, GDPR erasure complexity | Financial/credit ledgers, stock-movement ledgers, durable execution engines, regulatory audit trails |

**Skip event sourcing when:**

- Nobody routinely asks **"what was the exact state at timestamp T, and why did it change?"**
- Reads and writes fit one relational schema in PostgreSQL with straightforward joins and updates.
- You need fast ad-hoc reporting or frequent destructive deletes (user-editable drafts, expiring caches).
- The team has no tooling yet for event inspection, blue/green projection rebuilds, compensating-event playbooks, or schema compatibility gates.

[Chris Kiehl (*Don't Let the Internet Dupe You, Event Sourcing is Hard*)](https://chriskiehl.com/article/event-sourcing-is-hard) reports from experience that nearly all of the "bad states" in the ledger were bad events caused by ordinary human error, no different from bad rows. Fixing them still takes compensating events and runbooks. Time travel shows how the mistake arrived; it does not prevent it.

## Event store mechanics: append-only streams, concurrency, and snapshots

Event sourcing rests on one pure left fold:

```ts
currentState = events.reduce(applyEvent, initialState);
```

Four invariants keep that fold trustworthy:

1. **Append-only.** No `UPDATE` or `DELETE` on domain event rows; errors are fixed with compensating events (`OrderCorrected`, `InventoryAdjusted`).
2. **Deterministic `evolve`.** No `Date.now()`, no UUID generation, no external HTTP lookups, and no locale-sensitive calls inside the reducer.
3. **Total order inside a stream; causal order across streams.** One aggregate gets one ordered stream. Never assume a global wall-clock order across unrelated streams.
4. **Idempotent projections.** Consumers tolerate duplicates and full replays from sequence `0`.

### Optimistic concurrency via expected version

When two commands load `order-1001` at version `4`, both compute decisions from version `4` and try to append version `5`. Enforce single-writer safety with an **expected version** check—no distributed lock required:

```sql
CREATE TABLE event_streams (
  stream_id      text        NOT NULL,
  version        bigint      NOT NULL,
  event_id       uuid        NOT NULL UNIQUE,
  event_type     text        NOT NULL,
  schema_version smallint    NOT NULL,
  occurred_at    timestamptz NOT NULL DEFAULT now(),
  correlation_id uuid        NOT NULL,
  causation_id   uuid,
  payload        jsonb       NOT NULL,
  PRIMARY KEY (stream_id, version)
);
```

The command handler executes `INSERT` with `version = expected_version + 1`. A concurrent writer hitting the same `(stream_id, version)` triggers PostgreSQL unique-violation error `23505` (or serialization failure `40001` under `SERIALIZABLE` isolation; [PostgreSQL Transaction Isolation docs](https://www.postgresql.org/docs/current/transaction-iso.html)). The handler reloads the new tail, re-runs `decide()`, and retries up to a bounded cap.

Add a monotonically increasing `global_position bigserial` column (or partitioned equivalent) if async projections tail all streams in commit order. Note the PostgreSQL subtlety: `bigserial` allocates values at insert time, not commit time (and never reuses rolled-back values), so an async reader scanning `WHERE global_position > $cursor` can briefly skip an uncommitted lower ID and miss it once committed. Solve that with transactional outbox + CDC, advisory locks / leader-serialized append batches, or a library like [Marten](https://martendb.io/events/projections/async-daemon) that handles high-water-mark tracking.

### Choosing the event store

| Option | Native stream reads | Optimistic concurrency | Compaction / retention | Ops fit |
| :--- | :--- | :--- | :--- | :--- |
| **PostgreSQL-backed** (custom or [Marten](https://martendb.io/)) | Yes (`PRIMARY KEY (stream_id, version)`) | Native unique constraint / `SERIALIZABLE` | Hash-partition by `stream_id`; archive cold streams (see the partitioning caveat below) | Best default when already running Postgres and peak writes stay moderate |
| **KurrentDB** (formerly **EventStoreDB**, renamed by [Kurrent](https://www.kurrent.io/) in 2024) | Yes (first-class streams) | Native `ExpectedRevision` | No key-based compaction; scavenging removes only deleted or expired events | Purpose-built for heavy event sourcing, but a new stateful cluster to operate. It is a single-leader replica set, so check write headroom ([forum discussion of scaling past a ~15k writes/s benchmark](https://discuss.kurrent.io/t/what-if-you-need-better-performance-than-15k-writes-per-second/4974)) |
| **Apache Kafka** | **No** (offset scan across partition; millions of topics unsupported) | **No** (no append-if-version-equals-N) | Compaction, if enabled, keeps only the latest value per key | Use strictly as the **transport bus** downstream of the event store ([Serialized.io, *Apache Kafka is not for Event Sourcing*](https://medium.com/serialized-io/apache-kafka-is-not-for-event-sourcing-81735c3cf5c)) |

*Partitioning caveat:* a PostgreSQL unique or primary-key constraint on a partitioned table must [include every partition-key column](https://www.postgresql.org/docs/current/ddl-partitioning.html). Range-partitioning `event_streams` by month would force `occurred_at` into the primary key and silently drop the `(stream_id, version)` concurrency guarantee. Hash-partitioning by `stream_id` keeps it, but the standalone `UNIQUE (event_id)` must then become `UNIQUE (stream_id, event_id)`.

*Note on Kafka EOS:* Kafka's idempotent producer and transactions ([KIP-98](https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging)) deduplicate broker-internal pipelines; they still do not supply per-aggregate stream reads or optimistic concurrency.

### Snapshots: bounded replay without premature caching

Snapshots persist materialized aggregate state at stream version `V` so load only folds events `V+1 .. tip`. Do **not** snapshot aggregates with a few dozen or few hundred events until measured load latency says otherwise.

| Trigger strategy | How it fires | Trade-off |
| :--- | :--- | :--- |
| **Event-count (`every N`)** | Save when `version - last_snapshot >= N` | Predictable tail replay cost; may snapshot idle streams too early |
| **Time-based** | Periodic job (hourly / nightly) | Simple schedule; tail length spikes during bursts |
| **State-triggered** | At lifecycle boundaries (`OrderDelivered`, `FiscalMonthClosed`) | Clean semantics; requires domain knowledge per aggregate |
| **On-demand** | When measured load exceeds latency threshold | Zero wasted snapshots; first slow load pays full replay |

**Rule for snapshot schema drift:** store `snapshot_schema_version` alongside every snapshot. When reducer logic or state shape changes, bump the version and **discard outdated snapshots** on read—rebuild from the event stream instead of writing fragile snapshot migrations.

## CQRS and eventual-consistency projections

**CQRS** separates the write model (optimized for invariants and transactions) from one or more read models (optimized for query shapes and scale) ([Martin Fowler, *CQRS*](https://martinfowler.com/bliki/CQRS.html)). Combined with an event store and an outbox-style relay, the data flows one way:

```mermaid
flowchart LR
    Cmd["Command"] --> Agg["Aggregate: load, decide"]
    Agg -->|"append, expected version"| ES[("Event store")]
    ES --> Relay["Relay or CDC"]
    Relay --> Bus["Kafka"]
    ES --> Proj["Projectors"]
    Bus --> Down["Other services"]
    Proj --> Read[("Read models")]
    Query["Query"] --> Read
```

Teams usually climb three tiers of complexity:

1. **Read replicas:** same schema, reads routed to replicas. Not strictly CQRS, but the cheapest first step.
2. **CQRS with separate read store:** PostgreSQL handles writes; events project into OpenSearch/Elasticsearch, Redis, or DynamoDB for faceted search or low-latency lookups.
3. **CQRS + event sourcing:** events are the write store; every read view is a disposable projection. Highest flexibility and highest operational tax.

### Projection execution modes

Using [Marten's projection taxonomy](https://martendb.io/events/projections/):

| Projection type | Execution | Consistency | Use case |
| :--- | :--- | :--- | :--- |
| **Inline (sync)** | Inside the same DB transaction as event append | Strong (read-your-writes) | Small, cheap views with moderate write throughput |
| **Async (eventual)** | Background subscriber checkpointing its position | Eventual (measured lag) | Fan-out, search indexes, cross-aggregate summaries, high write rates |
| **Live (on-demand)** | Folded at query time, never stored | Always current | Ad-hoc inspection, debugging, rare audits |

### Rebuildability and read-your-writes UX

- **Blue/green rebuilds only.** Never truncate and replay a live projection in place. Build `orders_v2` in parallel from sequence `0`, monitor until lag drops below your threshold, then atomically swap the read alias/view pointer. Keep `orders_v1` briefly for instant rollback.
- **No cross-projection reads.** A projection reading another projection risks inconsistent positions during replay ([Dennis Doomen, *The Ugly of Event Sourcing*, 2017](https://www.dennisdoomen.com/2017/11/the-ugly-of-event-sourcingreal-world.html)). Denormalize so every projection folds exclusively from events.
- **Handling eventual-consistency UX:** pair async projections with **optimistic UI** (client shows submitted state immediately), a **leader-read window** (route caller's reads to primary for a few seconds after write), or a **minimum version token** (API passes written `stream_version`; projection reader blocks briefly or falls back if `projection_version < required_version`).

## Schema evolution and upcasting

Events outlive the services that emitted them. Greg Young's rule ([*Versioning in an Event Sourced System*](https://leanpub.com/esversioning/read)) sets the bar: *"A new version of an event must be convertible from the old version of the event. If not, it is not a new version of the event but rather a new event."*

### Confluent Schema Registry compatibility matrix

The modes below follow the [Confluent Platform 8.4 schema evolution documentation](https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html). `BACKWARD` (non-transitive) is the registry default: it validates only against the immediately preceding version, which lets multi-step chains drift away from historical events still on disk or in long-lived topics. Use **`*_TRANSITIVE`** modes for replayable event logs.

| Mode | New consumer reads old? | Old consumer reads new? | Allowed change shape | Required deploy order |
| :--- | :--- | :--- | :--- | :--- |
| `BACKWARD` (default) | Yes (latest prior) | No | Add fields with defaults; delete fields | Consumers first, producers second |
| `BACKWARD_TRANSITIVE` | Yes (all prior versions) | No | Add fields with defaults; delete fields (checked against all history) | Consumers first, producers second |
| `FORWARD` | No | Yes (latest prior) | Add fields; delete fields with defaults | Producers first, consumers second |
| `FORWARD_TRANSITIVE` | No | Yes (all prior versions) | Add fields; delete fields with defaults (all history) | Producers first, consumers second |
| `FULL` / `FULL_TRANSITIVE` | Yes | Yes | Add or delete optional fields with defaults only | Either order |
| `NONE` | Unchecked | Unchecked | Arbitrary breaking edits (avoid on shared logs) | Coordinated freeze |

**Format-specific differences:**

- **Avro:** schema resolution matches fields by name and relies on explicit `default` values to add or remove fields cleanly; renaming a field without an alias breaks compatibility.
- **Protobuf:** field identity lives on numeric tags (`= 1`, `= 2`), never field names. Never reuse a deleted tag number (mark it `reserved`); changing wire type or cardinality breaks old readers.
- **JSON Schema:** open/closed content rules (`additionalProperties: false`, `oneOf`, `required`) make transitive compatibility harder to reason about than Avro or Protobuf. Prefer Avro or Protobuf for high-volume event streams governed by a registry.

### Four practical evolution strategies

1. **Additive optional-with-default (default path):** cover most schema changes without touching old events.
2. **Read-time upcasting:** chain pure functions (`v1 -> v2 -> v3`) in the deserializer so domain reducers only see the latest shape. Stored history never mutates; keep chains bounded by periodically snapshotting or graduating to strategy 4 when complexity compounds.
3. **New event type for structural breaks:** emit `OrderPlacedV2` alongside `OrderPlaced` when aggregate boundaries, currency units, or semantics change; drain consumers onto `V2`, then deprecate `V1` writes while keeping its upcaster for historical replay.
4. **Copy-and-transform stream migration:** create a brand-new stream with rewritten events preserving event IDs, timestamps, and ordering, verify projection parity, and cut readers over atomically. **Never edit events in place.**

## GDPR Article 17 deletion and PII

Event sourcing's append-only guarantee collides with the right to erasure under [GDPR Article 17 (Regulation (EU) 2016/679)](https://gdpr-info.eu/art-17-gdpr/). Two primary engineering patterns reconcile them ([Mathias Verraes, *Crypto-Shredding*, 2019](https://verraes.net/2019/05/eventsourcing-patterns-throw-away-the-key/) and [*Forgettable Payloads*, 2019](https://verraes.net/2019/05/eventsourcing-patterns-forgettable-payloads/)):

| Strategy | Mechanism | Erasure action | Strengths | Weaknesses & traps |
| :--- | :--- | :--- | :--- | :--- |
| **Separate PII vault (Forgettable Payloads)** — *recommended default* | Event stores opaque `customer_ref` + business facts only; mutable PII lives in a dedicated encrypted table/store | Standard SQL `DELETE` / tombstone on `customer_pii` row | Clear data minimization; no ciphertext lingering in immutable logs; straightforward regulator audit | Requires lookup/join at projection build time; one more table/service to protect |
| **Crypto-shredding** | Encrypt PII fields inside each event with a per-subject data encryption key (DEK) stored in a mutable key store | Permanently delete `dek:subject` so ciphertext becomes unreadable on replay | Event stays self-contained for offline replay without external joins | **Encrypted personal data can still be treated as personal data** if keys survive anywhere; KMS soft-delete queues and backups break immediacy |

### Key-backup and compliance traps

Treat crypto-shredding as a sharp instrument requiring legal sign-off—never as an automatic GDPR exemption:

1. **Key backup trap:** if `dek:cust_42` is replicated inside encrypted database backups, WAL archives, or KMS recovery windows (e.g., AWS KMS's 7–30 day pending deletion window), the data is still potentially recoverable until every backup holding that key expires or is destroyed.
2. **Stale unredacted projections:** shredding the key stops future decryptions, but OpenSearch indexes, analytics warehouses, DLQs, and cached snapshots still hold plaintext until an erasure handler sweeps every downstream read model and invalidates affected snapshots.
3. **Indirect re-identification:** shipping address hashes, exact order timestamps combined with postal codes, or free-text support notes stored outside the encrypted envelope can still identify a person. Keep raw free text out of event streams where feasible.
4. **Statutory retention carve-outs:** Article 17(3)(b) preserves legal obligations (such as tax invoices and financial ledgers). Split **accounting facts** (amount, tax, SKU, timestamp—retained) from **personal identity** (name, email, street address—erased).

## Northloom decision frame by bounded context

Instead of applying one dogma platform-wide, Northloom matches storage and messaging mechanics to each domain's actual invariants:

| Bounded context | Write rate (`ASSUMPTION:`) | Chosen pattern | Why this fits | Rejected option | What would change the call |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Product catalog** (`20K SKUs`, `100K variants`) | `≈ 0.7 / min` avg (`100K / min` peak reads) | **CRUD (PostgreSQL) + transactional outbox → OpenSearch** | Extreme read-heavy asymmetry; admins overwrite descriptions/prices; no replay requirement | Full event sourcing | Regulatory requirement to reproduce exact historical storefront copy for every past checkout |
| **Order lifecycle** (`placed → paid → shipped → refunded`) | `1,000 / min` avg · `5,000 / min` peak | **Hybrid:** mutable `orders` table + append-only `order_events` via outbox (CDC to Kafka) | Checkout stays ACID; downstream teams subscribe freely; supports dispute audit without full ES tax | Pure ES with async-only checkout reads | Frequent regulatory/dispute replays across divergent projections forcing event-only source of truth |
| **Inventory movements** (reserve, decrement, restock, return) | `1,600 / min` avg · `8,000 / min` peak | **Event-sourced ledger** partitioned by `<sku, warehouse>` + materialized availability view | Explains every unit delta for shrinkage, oversell forensics, and warehouse reconciliation (cf. [Walmart Inventory](https://medium.com/walmartglobaltech/design-inventory-availability-system-using-event-sourcing-1d0f022e399f)) | Overwriting a single `qty_on_hand` integer column | Single-warehouse low volume where simple row updates + stock-adjustment log suffice |
| **Gift cards & store credit** | `40 / min` avg · `200 / min` peak | **Pure append-only ledger (event sourced)**, zero PII in payload | Financial invariant: balance equals sum of immutable credits/debits with optimistic concurrency | Mutable `balance` column with ad-hoc updates | Never—double-spend and reconciliation risk earn append-only storage immediately |

For the write side, Northloom starts with CRUD plus outbox for the catalog and phase one of orders, and a partitioned PostgreSQL event table for inventory and gift cards, which reuses the database's existing high availability and backups. A dedicated engine such as KurrentDB means another stateful cluster, runbooks and team ramp-up, so it waits until measured Postgres contention or subscription limits justify it. Kafka as the event store is rejected for the reasons above.

## Production case studies

| System | Domain & scale | Architecture | Key trade-off & lesson |
| :--- | :--- | :--- | :--- |
| [**LMAX Exchange**](https://martinfowler.com/articles/lmax.html) | Financial exchange; `~6M orders/sec` on one thread in the business logic processor (published figure) | Pure ES in memory with [Disruptor](https://lmax-exchange.github.io/disruptor/disruptor.html) lock-free ring buffer, nightly snapshots, 2+1 replication | When state lives in memory and disk holds only the log, the DB leaves the critical path—at the cost of strict determinism |
| [**Netflix Downloads**](https://netflixtechblog.com/scaling-event-sourcing-for-netflix-downloads-episode-2-ce1b54d46eec) | Media license accounting | Event-sourced License, Downloaded Titles, and Device aggregates on a [Cassandra-backed event store](https://www.infoq.com/presentations/netflix-scale-event-sourcing/) | Deriving yearly download limits from every license aggregate was too much processing, so the team added a dedicated de-normalized aggregate |
| [**Walmart Inventory**](https://medium.com/walmartglobaltech/design-inventory-availability-system-using-event-sourcing-1d0f022e399f) | Retail availability across stores/FCs (high-level design write-up) | ES: Cosmos DB partitioned by `<product, node>` + Change Feed to materialized views; catalog updates arrive as feeds from a separate catalog system | Event source the availability inputs; rich catalog data stays in its own system |
| [**Uber Cadence / Temporal**](https://www.uber.com/us/en/blog/open-source-orchestration-tool-cadence-overview/) | Durable workflow execution | Event-sourced workflow history replayed deterministically on worker recovery | Deterministic replay generalizes well beyond data stores into saga orchestration |

## Failure modes, rollout, rollback, and day-2 observability

### Failure modes

| Failure mode | Mechanism | Mitigation |
| :--- | :--- | :--- |
| **Event soup** | Uncoordinated choreography spreads implicit workflows across dozens of topics; nobody knows what fires next or why | Use orchestration for `4+` step workflows; publish AsyncAPI specs; enforce `correlation_id` + `causation_id` tracing |
| **Dual writes** | App commits DB row and calls Kafka `send()` outside one atomic resource; transient failures silently diverge state | Mandatory transactional outbox (polling or Debezium CDC); ban direct broker publishes from mutation handlers |
| **Breaking schema changes** | Field renames, changed units, or deleted required fields crash lagging consumers or break historical replay | Enforce `BACKWARD_TRANSITIVE` (or `FULL_TRANSITIVE`) in Schema Registry CI gate; upcast reads; version event types on structural breaks |
| **Unbounded replay time** | Growing streams push cold-start aggregate loads and projection rebuilds into hours or days | Add `schemaVersion`-tagged snapshots once measured p99 load crosses budget; archive cold segments (`> 12 mo`) to object storage |
| **Hidden coupling via ECST** | Fat payloads duplicate producer internals and spread PII to unrelated teams, causing stale overwrites on out-of-order delivery | Carry monotonic aggregate `version`; keep payloads minimal to business facts; store PII in a forgettable vault instead of every topic |

### Phased rollout and rollback

1. **Phase 1 — Foundation (Outbox + tracing):** add `outbox`, `processed_events`, `correlation_id`/`causation_id`, CloudEvents envelope, and DLQs on existing CRUD services. Rollback: stop relay, keep ACID writes intact.
2. **Phase 2 — Shadow ledger & parity check:** dual-append inventory/gift-card movements into `event_streams` inside the same DB transaction as legacy writes. Run async shadow projections and compare balances hourly against legacy rows. Go/no-go gate: `0` unexplained drift across a full settlement cycle (`ASSUMPTION:` 14 consecutive days).
3. **Phase 3 — Blue/green read cutover:** switch reads behind a feature flag from legacy tables to the event-sourced projection. Rollback trigger: projection lag `> 5 s` sustained (`ASSUMPTION:`), balance mismatch, or error spike → flip read flag back to legacy view (zero data loss; append-only log continues recording).
4. **Phase 4 — Retire legacy writes + enable archival/erasure automation:** once rollback window closes, make `event_streams` authoritative, automate partition archival, and run scheduled GDPR erasure drills (key deletion + projection tombstone verification). **Data reversibility rule:** after cutover, never truncate committed events—correct errors via compensating events.

### Day-2 observability and runbooks

| Signal | Instrument | Alert threshold (`ASSUMPTION:`) | Runbook response |
| :--- | :--- | :--- | :--- |
| Projection / consumer lag | Event `occurred_at` vs checkpoint offset age | `> 2 s` warn · `> 10 s` page (order/inventory) | Inspect slow batch/DB lock, scale consumer group partitions, pause non-critical projections |
| Optimistic concurrency conflicts | Counter of `23505` / `40001` retries per `stream_type` | `> 2%` of appends over 5 min | Identify hot aggregate key; split aggregate boundary (e.g. per-warehouse SKU) or batch commands |
| Outbox backlog depth | Count + age of oldest `published_at IS NULL` row | Oldest row `> 30 s` | Check relay worker / Debezium connector status and PostgreSQL replication slot lag |
| DLQ message rate | Per-consumer DLQ topic/queue ingress rate | Any sustained rate `> 0 / min` for 5 min | Freeze alert-storm redrives, inspect poison payload schema/version, deploy fix, redrive idempotently |
| Snapshot tail length | Histogram of events replayed per aggregate load | p99 tail `> 200` events | Lower snapshot interval `N` for that stream type or check for invalidated `snapshot_schema_version` |
| GDPR erasure SLA | Unfulfilled erasure tickets age + unredacted cache hits | Any request open past an internal 14-day target | Re-run vault delete / key shred + projection sweep + cache purge; confirm backup expiration schedule |

Attach `traceparent` (OpenTelemetry), `event_id`, `correlation_id`, and `causation_id` to every event envelope from day one—backfilling distributed causation across topics after launch is slow and incomplete.

**Measures of success:** no unexplained balance or stock drift in a daily replay checksum; no erasure request open past its statutory deadline; order-status projection lag under 500 ms at p99 within a region (inventory search under 2 s); and a new consumer can ship without a producer change. These are targets, not measurements.

**Ownership:** Domain teams own event schemas, reducers, compensating-event playbooks, and projection SLOs for their bounded context. Platform Engineering owns Schema Registry enforcement, CDC/relay templates, Kafka cluster quotas, and erasure-sweep tooling.

## References

### Foundational patterns and papers

- [Martin Fowler — *What do you mean by "Event-Driven"?* (2017)](https://martinfowler.com/articles/201701-event-driven.html)
- [Martin Fowler — *Event Sourcing*](https://martinfowler.com/eaaDev/EventSourcing.html)
- [Martin Fowler — *CQRS*](https://martinfowler.com/bliki/CQRS.html)
- [Greg Young — *Versioning in an Event Sourced System*](https://leanpub.com/esversioning/read)
- [Hector Garcia-Molina & Kenneth Salem — *SAGAS* (Princeton tech report, 1987)](https://www.cs.princeton.edu/techreports/1987/070.pdf)
- [Gregor Hohpe & Bobby Woolf — *Enterprise Integration Patterns*](https://www.enterpriseintegrationpatterns.com/patterns/messaging/MessageConstructionIntro.html)
- [Alberto Brandolini — *Introducing Event Storming*](https://www.eventstorming.com/book/)
- [Microsoft patterns & practices — *Exploring CQRS and Event Sourcing*](https://learn.microsoft.com/en-us/previous-versions/msp-n-p/jj554200(v=pandp.10))

### Schemas, messaging, and storage documentation

- [Confluent Platform 8.4 — *Schema Evolution and Compatibility*](https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html)
- [CNCF CloudEvents 1.0.2 Specification](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md)
- [AsyncAPI 3.1.0 Specification](https://www.asyncapi.com/docs/reference/specification/v3.1.0)
- [PostgreSQL Documentation — *Transaction Isolation*](https://www.postgresql.org/docs/current/transaction-iso.html)
- [Kurrent (formerly EventStoreDB)](https://www.kurrent.io/) and a [forum discussion on write throughput](https://discuss.kurrent.io/t/what-if-you-need-better-performance-than-15k-writes-per-second/4974)
- [Marten — *Inline Projections* and *Projections Overview*](https://martendb.io/events/projections/inline)
- [microservices.io — *Transactional Outbox*](https://microservices.io/patterns/data/transactional-outbox.html)
- [AWS Prescriptive Guidance — *Transactional Outbox*](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/transactional-outbox.html) and [*Saga Patterns*](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/saga-patterns.html)
- [Microsoft Learn — *Saga Design Pattern*](https://learn.microsoft.com/en-us/azure/architecture/patterns/saga)
- [Debezium — *Outbox Event Router SMT*](https://debezium.io/documentation/reference/stable/transformations/outbox-event-router.html)
- [Apache Kafka — *KIP-98: Exactly Once Delivery and Transactional Messaging*](https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging)

### GDPR and privacy

- [Regulation (EU) 2016/679 — GDPR Article 17 (Right to erasure)](https://gdpr-info.eu/art-17-gdpr/)
- [Mathias Verraes — *Event Sourcing Patterns: Crypto-Shredding* (2019)](https://verraes.net/2019/05/eventsourcing-patterns-throw-away-the-key/)
- [Mathias Verraes — *Event Sourcing Patterns: Forgettable Payloads* (2019)](https://verraes.net/2019/05/eventsourcing-patterns-forgettable-payloads/)

### Production case studies and failure lessons

- [Martin Fowler — *The LMAX Architecture*](https://martinfowler.com/articles/lmax.html) and [LMAX Disruptor](https://lmax-exchange.github.io/disruptor/disruptor.html)
- [Netflix TechBlog — *Scaling Event Sourcing for Netflix Downloads (Episode 2)*](https://netflixtechblog.com/scaling-event-sourcing-for-netflix-downloads-episode-2-ce1b54d46eec) and the [InfoQ talk](https://www.infoq.com/presentations/netflix-scale-event-sourcing/)
- [Walmart Global Tech — *Design Inventory Availability System Using Event Sourcing*](https://medium.com/walmartglobaltech/design-inventory-availability-system-using-event-sourcing-1d0f022e399f)
- [Uber Engineering — *Cadence Overview*](https://www.uber.com/us/en/blog/open-source-orchestration-tool-cadence-overview/)
- [Serialized.io — *Apache Kafka is not for Event Sourcing*](https://medium.com/serialized-io/apache-kafka-is-not-for-event-sourcing-81735c3cf5c)
- [Dennis Doomen — *The Ugly of Event Sourcing* (2017)](https://www.dennisdoomen.com/2017/11/the-ugly-of-event-sourcingreal-world.html)
- [Chris Kiehl — *Don't Let the Internet Dupe You, Event Sourcing is Hard*](https://chriskiehl.com/article/event-sourcing-is-hard)
