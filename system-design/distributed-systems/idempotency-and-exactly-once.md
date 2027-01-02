---
title: "Idempotency and exactly-once effects"
description: "Why true exactly-once delivery fails under Two Generals and FLP, how RFC 9110 defines idempotent HTTP methods, and how to engineer single observable effects with Stripe-style idempotency keys, PostgreSQL atomic phases, transactional outbox/inbox tables, and bounded broker EOS guarantees."
date: 2026-08-24
lastVerified: 2027-01-02
tags: [foundations, "distributed-systems", idempotency, reliability, messaging, payments]
---
# Idempotency and exactly-once effects

True **exactly-once delivery** across an unreliable network is impossible. The Two Generals' Problem (Akkoyunlu, Ekanadham and Huber, 1975; named by Gray, 1978) shows that no finite acknowledgement protocol lets both ends know the final message arrived over a lossy channel, and FLP (Fischer, Lynch and Paterson, 1985) shows that no deterministic asynchronous consensus protocol is guaranteed to terminate if even one process can fail.

What production systems can build is **effectively exactly-once processing**: at-least-once delivery combined with an idempotent sink or a transactional commit, so each logical operation has one observable effect however many times it is delivered. This note covers the theory briefly, then the patterns: idempotency keys, atomic phases, outbox and inbox tables, and what broker-level guarantees do and do not give you.

## The short version

The worked examples use Northloom, a fictional direct-to-consumer commerce platform.

- **Checkout and payment API:** a client-generated `Idempotency-Key` scoped by `(account_id, idempotency_key)` in PostgreSQL, a SHA-256 request fingerprint, `SERIALIZABLE` atomic phases, a forward-only `recovery_point` cursor, a derived key for the downstream provider, and cached responses replayed with `Idempotent-Replayed: true`.
- **Events and outbound jobs:** a transactional outbox (or staged job table) committed in the same transaction as the order change. Never a dual write to database then broker.
- **Inbound payment webhooks:** verify the `v1` HMAC signature, then `INSERT ... ON CONFLICT DO NOTHING` into an inbox table inside the handler's transaction.
- **Broker exactly-once and dedup windows:** defence in depth, never the only guarantee.

## Design frame

Assumed load: 20,000 page views a minute on average and 100,000 at peak, 1% of them checkout submissions. Everything in this table is an assumption.

| Quantity | Value | Arithmetic |
| :--- | :--- | :--- |
| Checkout `POST`s | `200 / min` average, `1,000 / min` peak (`≈ 16.7 / s`) | 1% of page views; `288,000 / day` |
| Duplicate or retried attempts (2%) | `4 / min` average, `20 / min` peak | double-taps and network retries |
| Cost of 0.1% of peak traffic escaping dedup | `1` duplicate charge a minute, `$4,800 / hour` | `60 × $80` average order, before refund and chargeback fees |
| Payment webhooks (~3 per order) | `600 / min` average, `3,000 / min` peak | created, succeeded or failed, refund |
| Key table, 24 h retention | `≈ 288 MB` raw, about double with indexes | `288,000` rows at 1 KB |
| Key table, 30 d retention | `≈ 8.6 GB` raw, about double with indexes | `8.64M` rows |
| Webhook inbox | `864,000` rows a day, `25.9M` in 30 days | prune past the 30-day resend horizon |

Four questions drive the design:

1. **What cannot repeat?** Charging a card, decrementing sellable inventory, and granting store credit cause real financial or operational loss. Analytics beacons and telemetry tolerate loss and do not earn an idempotency table.
2. **Who controls retry behavior?** Browsers double-submit, mobile clients drop sockets on tunnel handoffs, SDKs retry `5xx`/`429`, and payment providers replay webhooks for days.
3. **Is the downstream provider idempotent?** If a foreign API accepts an idempotency key (Stripe, Adyen, etc.), retries are safe with a derived key. If it does not, an indeterminate timeout must terminate in manual reconciliation rather than auto-retry.
4. **How long can a retry arrive late?** Retention must exceed the longest possible retry horizon—client retries, background completer queues, and manual replay windows.

**Scope boundary (what this is not):**

- **Not authorization or replay-attack protection:** idempotency keys deduplicate legitimate retries; HMAC webhook signatures, timestamps, and auth tokens authenticate callers.
- **Not distributed consensus:** idempotency keys serialize one logical operation against a single ACID authority, not multi-region state machines.
- **Not an audit ledger:** idempotency rows are bounded-retention operational state designed to be reaped, not immutable financial records.

The measure of success is zero duplicate external charges on replayed keys, without adding more than about 25 ms at p99 to `POST /v1/checkouts`.

## Foundations

### 1. Delivery semantics vs processing semantics

A network call fails in three ways that look identical to the caller:

1. The request never reached the server.
2. The server accepted the request, mutated state, and crashed before responding.
3. The server completed the request, and the response packet was lost in transit.

Only case 1 is safe to retry blindly. Cases 2 and 3 leave the client uncertain whether the side effect already landed. The **Two Generals' Problem** (Akkoyunlu, Ekanadham, Huber, 1975; named by Jim Gray, 1978) shows that over a lossy channel, no finite sequence of acknowledgements produces certainty that the final message arrived—an "exactly-once delivery" protocol would solve Two Generals, so none exists. **FLP impossibility** (Fischer, Lynch, Paterson, 1985) shows that even on reliable channels, no deterministic protocol guarantees consensus termination in an asynchronous system if one process may fail.

Practical coordinators (Kafka's transaction coordinator, Flink's JobManager, PostgreSQL's WAL) rely on partial synchrony, randomized backoff, or replicated logs (Paxos/Raft) inside a closed system. Outside that boundary, reliability forces retries, and retries force idempotency:

| Semantic | Message loss | Duplicates | Effect under retries | State required | Typical fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **At-most-once** | Possible | Never | 0 or 1 | None | Metrics, ephemeral logs, heartbeats |
| **At-least-once** | Never (within retention) | Possible | 1 or more unless sink deduplicates | Durable retry queue | Audit logs, events with idempotent consumers |
| **Effectively exactly-once** | Never (within retention) | Transport duplicates still occur | **Exactly 1 observable effect** | Dedup store or transactional offset commit | Payments, order creation, ledger postings |

### 2. HTTP method idempotency (RFC 9110 §9.2.2)

Per [RFC 9110 §9.2.2](https://www.rfc-editor.org/rfc/rfc9110#name-idempotent-methods) (June 2022), a request method is *idempotent* if the intended effect on the server of multiple identical requests with that method equals the effect of a single request:

| Method | Safe | Idempotent (RFC 9110) | Idempotency key needed? | Nuance |
| :--- | :--- | :--- | :--- | :--- |
| `GET`, `HEAD`, `OPTIONS`, `TRACE` | Yes | Yes | No (never attach) | Caching `GET` under an idempotency key serves stale reads indefinitely |
| `PUT` | No | Yes | Usually no | Full-resource replacement converges if retries do not interleave with newer edits (use `ETag` / `If-Match` for lost updates) |
| `DELETE` | No | Yes | Only if non-removal side effects exist | Stripe API v1 ignores keys on `DELETE`; Stripe API v2 accepts keys on `DELETE` |
| `POST` | No | **No** | **Yes** | Repeated `POST` creates duplicate resources or side effects unless guarded by an idempotency contract |

RFC 9110 notes that idempotency describes the *intended effect requested by the user*: servers may still log each attempt separately, emit metrics, or maintain revision history.

### 3. Why check-then-insert fails (`SERIALIZABLE` and unique constraints)

The most common broken implementation looks safe in sequential unit tests:

```ts
// ❌ BROKEN: TOCTOU race condition under concurrent retries
const existing = await redis.get(`idem:${key}`);
if (existing) {
  return JSON.parse(existing);
}
// Window here: Request B also saw a miss before Request A writes.
// Calling SET NX without checking its boolean return value fails silently!
await redis.set(`idem:${key}`, JSON.stringify({ status: 'processing' }), 'EX', 3600, 'NX');
await chargeCustomer(amount);
```

Under PostgreSQL's default `READ COMMITTED` isolation, separate `SELECT` and `INSERT` statements—or concurrent checks across related tables—suffer check-then-act races and write skew. [PostgreSQL `SERIALIZABLE` isolation](https://www.postgresql.org/docs/current/transaction-iso.html) uses non-blocking predicate locking (Serializable Snapshot Isolation) to guarantee that concurrent transactions behave as if executed in some serial order; conflicting transactions abort with **SQLSTATE `40001`**, which callers must retry or map to `409 Conflict`.

## Patterns and trade-offs

Production systems combine six patterns depending on who owns the consumer, whether operations are naturally idempotent, and which broker sits on the path.

### 1. Natural idempotency (operation design)

Transform relative mutations into absolute state transitions guarded by a version or state check.

```sql
-- ❌ Non-idempotent: retry withdraws twice
UPDATE accounts SET balance_cents = balance_cents - $1 WHERE id = $2;

-- ✅ Idempotent: optimistic version guard converges to one transition
UPDATE accounts
SET balance_cents = $1, version = $2
WHERE id = $3 AND version = $4;
```

- **Pros:** Zero extra dedup table storage; works across any transport.
- **Cons:** Not every domain verb is naturally idempotent (e.g., creating an external card charge or sending a receipt email).
- **Use when:** You own the full state model and transitions can be expressed as guarded `SET` operations or state-machine edges (`pending → paid`).

### 2. Idempotency keys at the API boundary

The client generates a unique opaque key per logical operation and sends it in `Idempotency-Key` on every retry. The server persists the key row scoped to the caller account, detects parameter mismatches via a canonical hash, serializes concurrent attempts, and replays the stored response.

**Reference schema (PostgreSQL):**

```sql
CREATE TABLE idempotency_keys (
  id                BIGSERIAL   PRIMARY KEY,
  account_id        TEXT        NOT NULL,
  idempotency_key   TEXT        NOT NULL CHECK (char_length(idempotency_key) <= 255),
  request_method    TEXT        NOT NULL,
  request_path      TEXT        NOT NULL,
  request_hash      BYTEA       NOT NULL, -- SHA-256 of canonical (method, path, body)
  recovery_point    TEXT        NOT NULL DEFAULT 'started',
  locked_at         TIMESTAMPTZ,
  response_code     INT,
  response_body     JSONB,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_run_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT idempotency_keys_account_key_uq UNIQUE (account_id, idempotency_key)
);

CREATE INDEX idx_idem_stuck_keys
  ON idempotency_keys (locked_at)
  WHERE recovery_point <> 'finished';
```

**Four load-bearing rules:**

1. **Scope by tenant/account:** `UNIQUE (account_id, idempotency_key)` prevents cross-tenant collisions and data leakage.
2. **Fingerprint the request:** store a SHA-256 digest of `(method, path, canonical_body)`. Reject reuse with a different payload (`409 Conflict`, `idempotency_error`). The IETF draft instead recommends `422` for a payload mismatch and reserves `409` for a request that is still in flight.
3. **Never leak PII in keys:** keys appear in logs, traces, and metrics. Use opaque random values (UUID v4), max 255 characters.
4. **Distinguish pre-execution from post-execution errors:** auth (`401`/`403`) and rate limits (`429`) execute before the idempotency layer and are not cached; business declines (`402`) are terminal and cached.

**How Stripe implements this, API v1 against API v2:**

| Dimension | Stripe API v1 | Stripe API v2 | Source |
| :--- | :--- | :--- | :--- |
| Accepted verbs | `POST` only (`GET` and `DELETE` are idempotent; no key needed) | `POST` and `DELETE` (`GET` ignores header) | [API v1 idempotent requests](https://docs.stripe.com/api/idempotent_requests), [API v2 overview](https://docs.stripe.com/api-v2-overview) |
| Key limit & format | Up to **255 chars**; UUID v4 or high-entropy random string recommended | Same; auto-generates UUID if omitted | [API v1 idempotent requests](https://docs.stripe.com/api/idempotent_requests), [API v2 overview](https://docs.stripe.com/api-v2-overview) |
| Retention / replay window | At least **24 hours**, then eligible for pruning | **30 days** (same key, same API, same account/sandbox) | [API v1 idempotent requests](https://docs.stripe.com/api/idempotent_requests), [API v2 overview](https://docs.stripe.com/api-v2-overview) |
| Failed-request replay | Saves and replays the first status & body **including `500` errors** once endpoint execution begins | **Re-executes** failed or partially failed requests without repeating completed work; returns updated result | [API v1 idempotent requests](https://docs.stripe.com/api/idempotent_requests), [API v2 overview](https://docs.stripe.com/api-v2-overview) |
| Replay signal | `Idempotent-Replayed: true` response header | Updated response for recovered/completed operation | [Advanced error handling](https://docs.stripe.com/error-low-level) |
| Retry guidance header | `Stripe-Should-Retry`: `true` / `false` / absent | Same HTTP contract | [Advanced error handling](https://docs.stripe.com/error-low-level) |

**HTTP status behavior at the idempotency layer:**

| Status | Meaning | Cached? | Client action |
| :--- | :--- | :--- | :--- |
| `200` / `201` | Succeeded | Yes (`Idempotent-Replayed: true` on replay) | Done |
| `400` | Bad Request | Yes if endpoint began execution; no if rejected pre-execution | Fix payload; mint a fresh key |
| `401` / `403` | Auth failure | No (runs before idempotency layer) | Fix credentials; same key remains safe |
| `402` | Payment declined | Yes (terminal business outcome) | Prompt customer for another payment method |
| `409` | Conflict | No | Either concurrent in-flight lock (backoff & retry same key) or parameter mismatch (fix client & mint new key) |
| `424` | External dependency failed | Treat like `5xx` | Retry with same key and backoff |
| `429` | Rate limit or `lock_timeout` | No (runs before idempotency layer; `lock_timeout` lacks `Stripe-Rate-Limited-Reason` — see [Stripe rate limits](https://docs.stripe.com/rate-limits)) | Exponential backoff with jitter; same key safe |
| `5xx` | Server error | v1: cached; v2: re-executed | Retry with same key; check `Stripe-Should-Retry` |

**Standardization status:** [`draft-ietf-httpapi-idempotency-key-header`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/history) is an IETF `httpapi` Working Group Internet-Draft, not an RFC. Revision `-07` expired in April 2026; the work resumed with `-08` (2026-10-22) and `-09` (2026-11-21). The draft leaves key uniqueness to the resource (per-tenant scoping is fine) and makes payload fingerprinting optional, so do not assume any two APIs behave alike.

### 3. Atomic phases and recovery points

When a single API request mixes local database writes with one or more foreign-state mutations (a payment provider, email service, or RPC), you cannot roll back the foreign call. The rule popularized by [Brandur Leach's PostgreSQL pattern](https://brandur.org/idempotency-keys) (`brandur/rocket-rides-atomic`) is: **commit local state before initiating any foreign-state mutation.**

**Phase-boundary rules:**

1. The idempotency-key upsert and lock acquisition is its own `SERIALIZABLE` atomic phase.
2. Every foreign-state mutation executes outside any DB transaction, bracketed by local atomic phases before and after it.
3. All local DB writes between two foreign calls commit in one atomic phase alongside the next `recovery_point`.

**Taking the key.** One statement can insert a new key or take over an abandoned one:

```sql
-- Run as its own SERIALIZABLE transaction.
INSERT INTO idempotency_keys
  (account_id, idempotency_key, request_method, request_path, request_hash, locked_at)
VALUES ($1, $2, $3, $4, $5, now())
ON CONFLICT (account_id, idempotency_key) DO UPDATE
  SET locked_at = now(), last_run_at = now()
  WHERE idempotency_keys.request_hash = EXCLUDED.request_hash
    AND idempotency_keys.recovery_point <> 'finished'
    AND (idempotency_keys.locked_at IS NULL
         OR idempotency_keys.locked_at < now() - interval '5 minutes')
RETURNING *;
```

A returned row means this request owns the key and resumes from its `recovery_point`. No row means the key exists and cannot be taken. Read it, then reject the request if the hash differs, replay the stored response if the key is `finished`, and otherwise answer `409` because another request holds the lock.

**Forward-only recovery points for checkout:**

```mermaid
flowchart TB
    S["started"] -->|"Phase 2: SERIALIZABLE, insert pending order"| O["order_created"]
    O -->|"foreign call, key nl-pay-ROW_ID"| C["charge_created"]
    C -->|"Phase 3: SERIALIZABLE, mark paid, cache response"| F["finished"]
    S -->|"validation error"| F
    O -->|"402 decline"| F
```

Each atomic phase returns one of three sentinels:

- `RecoveryPoint(next)`: updates `recovery_point` inside the same transaction as the domain mutations.
- `Response(status, body)`: sets `recovery_point = 'finished'`, clears `locked_at`, and persists `response_code` / `response_body`.
- `NoOp`: leaves the cursor unchanged (used on initial lock probes).

**Derived downstream key:** when calling Stripe (or another idempotent provider), derive its key deterministically from the local row primary key—for example `nl-pay-${idemRow.id}`. Both client retries and background completers transmit the exact same downstream key.

**When the foreign API is not idempotent:** if a non-idempotent external call returns an indeterminate timeout or connection reset, **do not auto-retry**. Transition the key to a terminal failed/needs-reconciliation state and page an operator.

**Background completer:** if a client abandons retries after a crash left `recovery_point != 'finished'`, a periodic worker claims rows where `locked_at < now() - grace_interval` (`ASSUMPTION:` 5-minute grace window, longer than worst-case handler latency) and resumes them through the exact same recovery-point switch statement.

### 4. Transactional outbox and staged job drains

Never write to PostgreSQL and publish to a broker (or enqueue a Redis/Sidekiq job) inside or immediately after the same handler:

- **Enqueue inside the DB transaction:** the fast worker can read Redis before Postgres commits and see "order not found."
- **Enqueue after the DB commit:** a crash between commit and enqueue silently drops the job or event (lost event).
- **Publish succeeds, DB rolls back:** downstream consumers act on an order that never existed (phantom event).

Write the event or job row into an `outbox` (or `staged_jobs`) table **in the same DB transaction** as the business mutation:

```sql
CREATE TABLE outbox_events (
  id             UUID        PRIMARY KEY,
  aggregate_type TEXT        NOT NULL,
  aggregate_id   TEXT        NOT NULL,
  event_type     TEXT        NOT NULL,
  payload        JSONB       NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at   TIMESTAMPTZ
);

CREATE INDEX idx_outbox_unpublished
  ON outbox_events (created_at)
  WHERE published_at IS NULL;
```

| Relay option | Mechanism | Latency | Complexity & trade-offs |
| :--- | :--- | :--- | :--- |
| **Polling publisher** | Worker selects unpublished batch (`FOR UPDATE SKIP LOCKED` or `REPEATABLE READ` snapshot delete for [staged job drains](https://brandur.org/job-drain)), publishes to broker, marks `published_at` | Polling interval (`ASSUMPTION:` 0.5–5 s) | Lowest ops overhead; right-sized for Northloom's `1,000 / min` peak |
| **CDC (e.g., Debezium)** | Reads DB WAL / logical replication stream and forwards outbox events to Kafka | Sub-second | Preserves commit order; higher infra and slot-monitoring overhead |
| **Log-only outbox** | Logical decoding emits events without keeping table rows | Sub-second | Zero table bloat; Postgres-specific coupling |

Every outbox relay is **at-least-once**: a crash after broker ack and before marking `published_at` republishes the event. Downstream consumers must still deduplicate.

### 5. Consumer-side deduplication (inbox table) and webhooks

For message consumers and inbound webhooks, store processed event IDs in the **same database transaction** as the state update.

```sql
CREATE TABLE processed_events (
  consumer_name TEXT        NOT NULL,
  event_id      TEXT        NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer_name, event_id)
);
```

Do **not** run `exists?` before opening the transaction (a TOCTOU race under concurrent webhook deliveries). Use the primary key atomically inside one transaction:

```ts
await client.query('BEGIN');
try {
  const inserted = await client.query(
    `INSERT INTO processed_events (consumer_name, event_id)
     VALUES ($1, $2)
     ON CONFLICT (consumer_name, event_id) DO NOTHING
     RETURNING event_id`,
    ['stripe-webhook', event.id],
  );
  const duplicate = inserted.rowCount === 0;
  if (!duplicate) await applyOrderStateTransition(client, event); // same transaction
  await client.query('COMMIT');
  return { status: 200, duplicate };
} catch (err) {
  await client.query('ROLLBACK'); // the event ID is not recorded, so the retry is processed
  throw err;
}
```

**Stripe webhook realities:**

- **At-least-once retries:** live mode retries non-`2xx` deliveries for up to **3 days** with exponential backoff; sandbox retries **3 times over a few hours** ([Stripe event destinations](https://docs.stripe.com/workbench/event-destinations)).
- **Manual resend caveat:** Dashboard Resend works up to **15 days** and CLI `stripe events resend` up to **30 days**; manual resends do **not** cancel automatic retries ([Stripe webhooks](https://docs.stripe.com/webhooks)).
- **No ordering guarantee:** events can arrive out of order; gate transitions with monotonic state checks rather than assuming arrival order.
- **Signature security:** verify the `v1` HMAC signature in `Stripe-Signature` over the **raw** request body. Default SDK timestamp tolerance is **5 minutes** (never set tolerance to `0`). Only a valid `v1` HMAC authenticates the request: tolerate other entries in the header, never trust them, and do not depend on their number or order ([Stripe webhooks](https://docs.stripe.com/webhooks)).
- **Return `2xx` fast:** stage heavy follow-up work in `outbox_events` / `staged_jobs` and acknowledge immediately.

### 6. Broker-level EOS and deduplication windows

Broker guarantees help reduce duplicate traffic inside a single platform, but **every window expires** and **most guarantees stop at the cluster boundary**:

| System | Mechanism | Dedup window | Key limits and gotchas | Primary source |
| :--- | :--- | :--- | :--- | :--- |
| **Apache Kafka (3.0–4.x)** | Idempotent producer (`PID` + per-partition seq) + transactions (`transactional.id`) | Last **5 record batches** per producer-partition (session-scoped without `transactional.id`) | Deduplicates inside one cluster only; details below | [Producer configs](https://kafka.apache.org/41/configuration/producer-configs), [Consumer configs](https://kafka.apache.org/41/configuration/consumer-configs), [Txn protocol (4.0)](https://kafka.apache.org/40/operations/transaction-protocol), [4.1.0 release notes](https://kafka.apache.org/blog/2025/09/04/apache-kafka-4.1.0-release-announcement) |
| **AWS SQS FIFO** | [`MessageDeduplicationId`](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/using-messagededuplicationid-property.html) or SHA-256 `ContentBasedDeduplication` | **5 minutes (fixed)** | Hash covers message **body only** (message attributes excluded). Explicit ID overrides content hash. Duplicates accepted, not delivered; tracking continues even after receive+delete. SNS FIFO with subscription filters degrades to **at-most-once** for filtered messages. | [SQS FIFO exactly-once](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-exactly-once-processing.html), [SNS FIFO dedup](https://docs.aws.amazon.com/sns/latest/dg/fifo-message-dedup.html) |
| **Azure Service Bus** | Application-controlled `MessageId` | **20 s – 7 d** (default **10 min**) | Considers `MessageId` only; duplicates accepted and silently dropped. Larger windows reduce queue/topic throughput because every ID must be checked. | [Service Bus duplicate detection](https://learn.microsoft.com/en-us/azure/service-bus-messaging/duplicate-detection) |
| **Google Cloud Pub/Sub** | Broker message-ID tracking + ack confirmation | **Single region only** | Supports **pull / StreamingPull** only; **push and export excluded**. Multi-region subscribers can see duplicates (use locational endpoints). Does not guarantee exactly-once side effects or filter publish-side duplicates. | [Pub/Sub exactly-once delivery](https://docs.cloud.google.com/pubsub/docs/exactly-once-delivery) |
| **NATS JetStream** | `Nats-Msg-Id` header on stream | Default **`2m0s`** (configurable) | Rejects duplicates within window. Per-subject cap rejection requires `DiscardPolicy: New` **and** `discard_new_per_subject` together. | [JetStream first stream](https://docs.nats.io/learn/jetstream/your-first-stream), [Shaping the stream](https://docs.nats.io/learn/jetstream/shaping-the-stream) |

Kafka has the most moving parts:

- `enable.idempotence=true` is the default since 3.0 (it requires `acks=all`, `retries > 0` and `max.in.flight.requests.per.connection <= 5`).
- Consumer `isolation.level` defaults to **`read_uncommitted`**. Set **`read_committed`** to see only committed transactions (reads stop at the last stable offset).
- Kafka 4.0 added KIP-890 (`transaction.version=2`, a server-side epoch bump per transaction); 4.1 added KIP-1050 (consistent transaction errors) and previewed share groups (KIP-932), which became generally available in 4.2.
- **Exactly-once stops at the cluster boundary.** [KIP-939](https://cwiki.apache.org/confluence/display/KAFKA/KIP-939:+Support+Participation+in+2PC) proposes participation in external two-phase commit; check your exact broker release before assuming native database-plus-Kafka 2PC.

**The golden rule of broker windows:** keep the total retry horizon, not just each delay, below the dedup window (`time_since_first_send < window`), and still keep an idempotent consumer sink as defense in depth.

## Decision matrix and Northloom recommendation

| Option | Prevents concurrent dupes? | Survives lost response? | Crosses HTTP / DB / broker boundary? | Ops complexity | Time to first value | Northloom verdict |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Natural idempotency only** | Only with version guard | Partially (no cached body) | No (fails for external charges) | Lowest | Days | **Use as baseline** for internal state updates |
| **Redis `GET` + `SET NX` cache** | Only with Lua/atomic check; weak durability on failover | Yes (until evicted) | No | Low–medium | Days | **Reject as sole store** for payments (eviction & split-brain risk) |
| **2PC / XA across HTTP + DB + Stripe** | Yes (if all speak XA) | Yes | N/A — Stripe does not expose XA | Very high (blocking locks under coordinator crash) | N/A | **Reject** — blocking protocol, unsupported by HTTP payment APIs |
| **Kafka EOS alone** | Inside Kafka only | Inside Kafka only | **No** (stops at cluster boundary) | Medium–high | Weeks | **Defer** for checkout; use only for internal stream-to-stream transforms |
| **Postgres `idempotency_keys` + atomic phases + inbox/outbox** | **Yes** (`UNIQUE` + `SERIALIZABLE`) | **Yes** (cached response) | **Yes** (paired with derived provider key + relay) | Medium (1 table + completer + reaper + relay) | ~1–2 sprints (`ASSUMPTION:`) | **Pick** for Northloom checkout, payment calls, and webhooks |

**Deciding constraint:** Northloom's peak checkout rate (`1,000 / min ≈ 16.7 / sec`) fits comfortably on one primary PostgreSQL instance, while a single unguarded retry wave can bill `$4,800/hr` in duplicate charges. Correctness and crash recovery dominate raw throughput.

**What would change the call:**

- Multi-region active-active checkout writes where single-primary `SERIALIZABLE` latency exceeds the checkout p99 budget → shard key storage by `account_id` region with home-region routing (sticky account affinity), not blind multi-master replication.
- Event volume requiring sub-second fan-out to 5+ downstream services → upgrade the outbox relay from polling to CDC (Debezium → Kafka).

## Phased delivery and scale breakpoints

| Phase | Scope | Deliberately deferred | Effort (`ASSUMPTION:`) | Exit signal |
| :--- | :--- | :--- | :--- | :--- |
| **0: Guardrails** | Monotonic order state transitions (`pending → paid`), unique constraint on `order_id` for payments | Key table, response caching, relay | 2–3 engineer-days, no new infrastructure | No duplicate `paid` transitions under replay tests |
| **1: Key and inbox** | `idempotency_keys` (24 h–30 d retention), fingerprint, response replay, `processed_events` webhook inbox | Multi-phase completer, CDC | ~1 sprint inside the existing Postgres | Every `POST /v1/checkouts` accepts a key; chaos test passes concurrent duplicates and a dropped response |
| **2: Recovery and outbox** | `recovery_point` cursor, derived provider key, completer loop, polling `outbox_events` relay | Debezium, Kafka EOS | ~1 sprint, one small worker | A crash between Phase 2 and the provider call converges to one order and one charge unaided |
| **3: Lifecycle** | Batched reaping of expired keys, reconciliation alerts | Cross-region active-active key store | 3–5 engineer-days | Table size bounded by the retention window |

**Scale breakpoints:**

- `1,000 checkouts/min` (`16.7 / sec`): single Postgres primary handles `idempotency_keys` + `outbox_events` with wide headroom.
- `> 10,000 checkouts/min` (`> 167 / sec`, `ASSUMPTION:`): hot index contention and autovacuum pressure justify hash partitioning on `(account_id, idempotency_key)` to spread vacuum work (the surrogate `id` primary key must then include both columns or be dropped), plus splitting the outbox relay to CDC. Avoid `PARTITION BY RANGE (created_at)` on the key table: PostgreSQL requires the partition key in every unique constraint, so `(account_id, idempotency_key, created_at)` would let the same key be inserted twice. Time partitioning with instant `DROP TABLE` is safe only for tables whose uniqueness does not depend on it (e.g. published outbox rows).

## Client retry strategy and HTTP contract

Idempotency makes retries **safe**; it does not make them **free**. Without backoff and jitter, a recovering endpoint gets hit by a synchronized thundering herd.

**Exponential backoff with full jitter:**

```text
ceiling = min(base_ms * 2^(attempt - 1), cap_ms)
sleep_ms = random(0, ceiling)
```

- **Know your SDK's retry default:** it differs by library and version. Current `stripe-node`, `-python`, `-go`, `-java`, `-ruby`, and `-dotnet` default to `2` network retries, while `stripe-php` defaults to `0` ([Stripe error handling](https://docs.stripe.com/error-low-level)). SDK-generated keys cover only that call's retries, so pass your own stable key to survive double-submits and process restarts.
- **Retry budget vs window:** keep total retry elapsed time strictly below the server's key retention (e.g., Stripe API v1 guarantees at least 24 hours; SQS FIFO enforces a fixed 5-minute window).
- **Client rules for `Idempotency-Key`:** generate once per logical user intent (persist before the first call if retrying across restarts); never derive from mutable timestamps; never include email addresses or PII; never attach to `GET`.

## Failure modes, rollout, rollback, and day-2 observability

### Failure modes and mitigations

| Failure mode | Mechanism | Concrete mitigation |
| :--- | :--- | :--- |
| **Zombie retries** | Client retry budget outlives broker dedup window (e.g., 10-min backoff into SQS FIFO's 5-min window) | Keep total retry elapsed time below the window and enforce consumer-side `processed_events` unique constraint |
| **Split-brain / TOCTOU writes** | `SELECT`/`GET` before `INSERT`/`SET`, or `exists?` before webhook transaction | Unique constraint + `ON CONFLICT DO NOTHING` or `SERIALIZABLE` (`SQLSTATE 40001`) |
| **Producer restart loses Kafka seq** | Idempotent Kafka producer without `transactional.id` gets a fresh PID on restart and resets seq to 0 | Set `transactional.id` when restart durability matters; keep sinks idempotent regardless |
| **Consumer rebalance dup** | Worker finishes side effect, then rebalances before committing offset | Transactional offset commit (Kafka EOS) or commit offset/event ID in the same DB txn as state |
| **Key collisions / tenant leak** | Predictable keys like bare `order_id` shared across accounts | Composite unique key `(account_id, idempotency_key)` + opaque UUID v4 |
| **Expired / reaped keys** | Late retry arrives after reaper deletes key row (e.g., `> 24h` on Stripe v1) | Retain keys longer than max retry + webhook window (30d for Northloom = 8.64 GB raw) + business-level check (`one active charge per order_id`) |
| **Partial external charge** | Timeout fires *after* payment provider commits charge, before local DB records `charge_id` | Derived provider key (`nl-pay-${idem_row_id}`) so retry replays provider result; if provider is non-idempotent, stop auto-retry and alert |
| **Wrong ack ordering** | `ack-then-process` loses messages on crash; `process-then-ack` duplicates non-idempotent work | Make side effect idempotent or commit state + event ID atomically |
| **Clock skew in LWW** | Wall-clock timestamps discard causally newer writes | Use monotonic version integers or state-machine guards, never wall-clock `updated_at` for conflict winning |
| **Silent mismatch replay** | Same key reused with modified amount; server ignores body hash | Store SHA-256 of `(method, path, canonical_body)`; return `409 Conflict` on mismatch |

### Rollout and rollback

1. **Shadow accept (canary 5% → 100%):** accept optional `Idempotency-Key`, populate `idempotency_keys`, log fingerprint mismatches and duplicate hits without blocking yet.
2. **Enforce behind feature flag:** require `Idempotency-Key` on `POST /v1/checkouts` for web/mobile SDKs first (after client release ships key persistence).
3. **Go / no-go gates:** zero serialization-retry loops exhausting client budgets, p99 checkout delta `≤ 25 ms` (`ASSUMPTION:`), zero stuck rows past grace window, passing chaos suite (kill worker mid-phase, drop response, fire 10 concurrent identical POSTs).
4. **Rollback trigger & procedure:** if checkout 5xx or 409 error rate breaches `ASSUMPTION:` `1%` for 5 consecutive minutes, toggle the enforcement flag off. Keep writing `processed_events` and DB unique constraints (additive schema—do not drop tables during rollback) so financial safety stays intact while investigating.

### Day-2 observability and alerts

| Signal / SLI | Alert threshold (`ASSUMPTION:`) | Runbook action | Owner |
| :--- | :--- | :--- | :--- |
| `ledger_duplicate_charge_count` | `> 0` in any 5-min window (page) | Freeze auto-retry on affected client version, refund duplicate, inspect `provider_key` linkage | Payments on-call |
| `idem_stuck_keys_age_seconds` (`recovery_point <> 'finished'`) | `> 600 s` for any key | Check completer health, upstream provider latency, and `locked_at` leases | Payments on-call |
| `idem_conflict_total{reason="fingerprint_mismatch"}` | `> 5 / min` sustained 10 min | Identify client release reusing keys across edited carts | Checkout team |
| `idem_serialization_failure_total` (`40001`) | `> 1%` of checkout requests | Check hot-key retry storms, lock contention, or oversized atomic phases | Database / Platform |
| `outbox_oldest_unpublished_seconds` | `> 60 s` (warn) · `> 300 s` (page) | Check relay worker lag, broker health, and DB replication slot retention | Platform / SRE |
| `webhook_signature_invalid_total` | Spike `> 10 / min` | Confirm secret rotation, raw-body middleware integrity, and NTP clock sync | Payments / Security |

**Daily reconciliation invariant:** query every charge created at the payment provider in the last 24 hours and verify a 1:1 mapping against local `orders` rows via the derived idempotency key. Any unmatched provider charge opens an automated incident ticket.

## References

### Theoretical foundations & standards

- E. A. Akkoyunlu, K. Ekanadham, R. V. Huber, "Some Constraints and Trade-offs in the Design of Network Communications," *Proc. 5th ACM SOSP*, 1975 (Two Generals' Problem origin, p. 73); named by Jim Gray, "Notes on Data Base Operating Systems," 1978.
- M. J. Fischer, N. A. Lynch, M. S. Paterson, ["Impossibility of Distributed Consensus with One Faulty Process"](https://www.cs.princeton.edu/courses/archive/fall07/cos518/papers/flp.pdf), *Journal of the ACM* 32(2):374–382, April 1985 (`doi:10.1145/3149.214121`).
- R. Fielding et al., [RFC 9110 §9.2.2 — Idempotent Methods](https://www.rfc-editor.org/rfc/rfc9110#name-idempotent-methods), June 2022.
- J. Jena, S. Dalal, D. Tishkin, [The Idempotency-Key HTTP Header Field (`draft-ietf-httpapi-idempotency-key-header-09`)](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/history), IETF Working Group Internet-Draft (revived `-08` 2026-10-22, `-09` 2026-11-21; work in progress).

### Payment APIs, atomic phases & databases

- Stripe, [API reference — Idempotent requests](https://docs.stripe.com/api/idempotent_requests) (v1 key length 255 chars, ≥24h retention, cached 500 replay).
- Stripe, [API v2 overview — Idempotency](https://docs.stripe.com/api-v2-overview) (`POST`/`DELETE`, 30-day window, failed-request re-execution).
- Stripe, [Advanced error handling](https://docs.stripe.com/error-low-level) (`Idempotent-Replayed: true`, `Stripe-Should-Retry`, status semantics).
- Stripe, [Rate limits](https://docs.stripe.com/rate-limits) (`429 lock_timeout` without `Stripe-Rate-Limited-Reason`).
- Stripe, [Receive Stripe events in your webhook endpoint](https://docs.stripe.com/webhooks) & [Manage event destinations](https://docs.stripe.com/workbench/event-destinations) (3-day live retry, HMAC `v1`, 5-minute tolerance).
- B. Leach, [Implementing Stripe-like Idempotency Keys in Postgres](https://brandur.org/idempotency-keys) (`brandur/rocket-rides-atomic`: atomic phases, recovery points, `SERIALIZABLE`) & [Transactionally Staged Job Drains in Postgres](https://brandur.org/job-drain).
- PostgreSQL Global Development Group, [PostgreSQL Documentation — 13.2 Transaction Isolation](https://www.postgresql.org/docs/current/transaction-iso.html) (SSI predicate locking, `SQLSTATE 40001`).

### Message brokers & streaming

- Apache Kafka, [Producer Configs (4.1)](https://kafka.apache.org/41/configuration/producer-configs), [Consumer Configs (4.1)](https://kafka.apache.org/41/configuration/consumer-configs), [Transaction Protocol (4.0 / KIP-890)](https://kafka.apache.org/40/operations/transaction-protocol), [Kafka 4.1.0 Release Announcement (KIP-1050, KIP-932)](https://kafka.apache.org/blog/2025/09/04/apache-kafka-4.1.0-release-announcement), and [KIP-939: Support Participation in 2PC](https://cwiki.apache.org/confluence/display/KAFKA/KIP-939:+Support+Participation+in+2PC).
- AWS, [Exactly-once processing in Amazon SQS FIFO](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-exactly-once-processing.html), [Using MessageDeduplicationId](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/using-messagededuplicationid-property.html), and [Amazon SNS FIFO message deduplication](https://docs.aws.amazon.com/sns/latest/dg/fifo-message-dedup.html).
- Microsoft Azure, [Azure Service Bus duplicate message detection](https://learn.microsoft.com/en-us/azure/service-bus-messaging/duplicate-detection) (20 s – 7 d, default 10 min).
- Google Cloud, [Pub/Sub exactly-once delivery](https://docs.cloud.google.com/pubsub/docs/exactly-once-delivery) (single region, pull/StreamingPull only).
- NATS, [JetStream — Your first stream](https://docs.nats.io/learn/jetstream/your-first-stream) & [Shaping the stream](https://docs.nats.io/learn/jetstream/shaping-the-stream) (`Nats-Msg-Id`, 2-minute default window, `discard_new_per_subject`).
