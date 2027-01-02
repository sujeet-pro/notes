---
title: "Queues, pub/sub, and backpressure"
description: "A decision-focused guide to point-to-point queues, publish-subscribe topics, and durable partitioned logs. Covers delivery semantics, ordering guarantees, visibility timeouts, DLQs and poison pills, consumer-group rebalancing, backpressure mechanics, a six-broker comparison matrix, and day-2 observability."
date: 2026-02-12
lastVerified: 2027-01-02
tags: [foundations, "distributed-systems", messaging, queues, "pub-sub", backpressure]
---
# Queues, pub/sub, and backpressure

Message brokers decouple producers from consumers, so the two sides can run at different speeds, fail independently and scale apart. "Queue or topic?" is rarely the real question. The decisions that matter are the **consumption model**, the **delivery and ordering contract**, what happens **when consumers fall behind**, and how a **failing message is isolated** instead of looping forever.

A queue does not remove overload, it postpones it. This note covers the three messaging models, what "exactly once" does and does not mean, leases and dead-letter queues, consumer lag, backpressure and a broker comparison, then applies them to one worked example.

Two things it is not about: synchronous request-reply (if the caller needs an answer in the same HTTP request, call directly with a timeout), and using a broker as a database.

## Messaging models: queues, pub/sub and durable logs

The smallest mental model worth keeping: **queues distribute work, topics broadcast events, and partitioned logs do both**.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    P1["Producer"] --> Q[("Queue")]
    Q -->|"each message to one"| W1["Worker 1"]
    Q --> W2["Worker 2"]

    P2["Producer"] --> T(("Topic"))
    T -->|"a copy each"| S1["Subscriber A"]
    T --> S2["Subscriber B"]

    P3["Producer"] --> L[["Partitioned log"]]
    L -->|"own offset"| G1["Group A"]
    L -->|"own offset"| G2["Group B"]
```

| Model | Message lifetime | Delivery fan-out | Ordering unit | Replay? | Typical fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Point-to-point work queue** (SQS, RabbitMQ) | Deleted upon consumer ack (or routed to DLQ) | `1` consumer per message (competing consumers) | Queue or message group | No (once acked, gone) | Email sending, PDF rendering, fulfillment jobs |
| **Pub/sub topic** (SNS, Pub/Sub push) | Ephemeral or subscription-retained | `N` subscribers (every subscription gets a copy) | Usually unordered; opt-in per key | Limited (broker retention window) | Event broadcast, multi-service notifications |
| **Durable append-only log** (Kafka, Pulsar, Valkey Streams) | Retained by time/size (`retention.ms` / `MAXLEN`) | `1` consumer per partition per group; `N` groups read independently | Partition (hashed by key) | Yes (rewind consumer offset) | Analytics pipelines, CDC, event sourcing, rebuilds |

### Competing consumers (work queues)

- Producers append tasks; workers pull (or receive pushed) tasks, execute work, and acknowledge completion.
- If a worker crashes before acknowledging, the broker makes the message visible again for another worker.
- Adding workers increases throughput horizontally—as long as ordering is not forced onto a single queue or single group key.
- **In production:** on its busiest days Slack's job queue handles over `1.4B` jobs, peaking at `33K` jobs/s. Jobs are written through a proxy (Kafkagate) into Kafka, which buffers spikes durably, and a relay (JQRelay) moves them into Redis, where workers execute them ([Slack Engineering](https://slack.engineering/scaling-slacks-job-queue/)).

### Publish-subscribe fan-out (topics)

- Producers publish domain events (`order.placed`) without knowing which downstream services care.
- Adding a new subscriber requires zero producer changes; each subscription tracks its own delivery state and failure backoff.
- Storage and egress multiply by subscriber count (`subscribers × messages`), and cross-subscriber ordering is not coordinated.
- **Common AWS composition:** **SNS + SQS fan-out** pairs an SNS topic with one dedicated SQS queue per consumer service, giving each consumer independent buffering, retries, visibility timeout, and a private DLQ.

### Durable append-only logs and consumer groups

- A topic is split into **partitions**—ordered, immutable commit logs written sequentially to disk (or segmented across BookKeeper in [Apache Pulsar](https://pulsar.apache.org/features/)).
- Inside one **consumer group**, each partition is assigned to exactly one consumer (work queue semantics).
- Across multiple **consumer groups** (`fulfillment`, `analytics`, `fraud`), every group keeps its own **offset** cursor and reads the entire stream independently (pub/sub semantics).
- **In production:** LinkedIn reported over `7T` messages/day across `100+` Kafka clusters, `4,000+` brokers, `100,000+` topics, and `7M` partitions ([LinkedIn Engineering](https://www.linkedin.com/blog/engineering/open-source/apache-kafka-trillion-messages)). Netflix's Real-Time Distributed Graph pipeline reads Kafka topics carrying up to roughly `1M` messages/s each into Apache Flink and writes more than `5M` records/s downstream ([Netflix TechBlog](https://netflixtechblog.com/how-and-why-netflix-built-a-real-time-distributed-graph-part-1-ingesting-and-processing-data-80113e124acc)).

## Delivery guarantees and ordering

Delivery guarantees are an end-to-end contract across **producer**, **broker**, and **consumer**. A mistake at any single link downgrades the whole pipeline.

### Delivery semantics

| Guarantee | Loss | Duplicates | Configuration / mechanism | Appropriate workload |
| :--- | :--- | :--- | :--- | :--- |
| **At-most-once** | Possible | Never | Fire-and-forget (`acks=0`), or commit offset *before* processing | Telemetry samples, heartbeats, ephemeral presence |
| **At-least-once** | Prevented within retention | Possible | `acks=all` + producer retries + ack/commit *after* processing | Most production workflows with idempotent consumers |
| **Effectively exactly-once** | Prevented within retention | Transport retries still occur | At-least-once + idempotent sink, or closed-boundary broker transactions | Ledger updates, billing, inventory adjustments |

**Why there is no exactly-once delivery across systems:** when a producer or consumer times out waiting for an ack, it cannot tell a lost message from a lost ack (the Two Generals problem). Brokers close the gap only *inside* their own boundary:

- **Apache Kafka (3.0–4.x):** `enable.idempotence=true` is enabled by default since Kafka 3.0 ([Kafka 4.1 producer configs](https://kafka.apache.org/41/configuration/producer-configs); requires `acks=all`, `retries > 0`, `max.in.flight.requests.per.connection <= 5`) and deduplicates the last `5` batches per producer-partition within a session. Transactions ([KIP-98](https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging); [Kafka 4.0 transaction protocol / KIP-890](https://kafka.apache.org/40/operations/transaction-protocol)) cover atomic read-process-write inside Kafka; consumers default to `read_uncommitted` and **must** set `isolation.level=read_committed` ([Kafka 4.1 consumer configs](https://kafka.apache.org/41/configuration/consumer-configs)).
- **AWS SQS FIFO:** `MessageDeduplicationId` or SHA-256 `ContentBasedDeduplication` (body only; attributes excluded) suppresses duplicates across a fixed **5-minute window** ([SQS FIFO exactly-once](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-exactly-once-processing.html); [MessageDeduplicationId](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/using-messagededuplicationid-property.html)). Note that **SNS FIFO** with subscription filter policies degrades to **at-most-once** for filtered-out deliveries ([SNS FIFO dedup](https://docs.aws.amazon.com/sns/latest/dg/fifo-message-dedup.html)).
- **Google Cloud Pub/Sub:** opt-in `exactly-once delivery` applies only to **pull / StreamingPull** subscriptions within a **single region**; push and export subscriptions are excluded ([Pub/Sub exactly-once delivery](https://docs.cloud.google.com/pubsub/docs/exactly-once-delivery)).
- **NATS JetStream:** deduplicates `Nats-Msg-Id` over a configurable window defaulting to **`2m0s`** ([JetStream first stream](https://docs.nats.io/learn/jetstream/your-first-stream)); consumer-side `AckSync` adds double-ack confirmation ([JetStream double ack](https://docs.nats.io/learn/jetstream/delivery-and-acknowledgment)).

Any write that leaves the broker (PostgreSQL, S3, Stripe, an email API) still needs **application-level idempotency**. The usual shape is to record the message ID in the same database transaction as the side effect, and let a unique constraint reject the replay:

```sql
BEGIN;
INSERT INTO processed_messages (consumer, message_id) VALUES ($1, $2)
ON CONFLICT DO NOTHING;
-- 0 rows inserted: already handled, so roll back and ack
UPDATE inventory SET reserved = reserved + $3 WHERE sku_id = $4;
COMMIT;
```

For side effects outside your database, pass an idempotency key to the remote API if it accepts one. The publishing side has the mirror-image problem: committing a row and publishing an event are two writes, and a crash between them loses one. A **transactional outbox** writes the event into a table in the same transaction and relays it to the broker afterwards, at least once.

### Ordering guarantees

| Ordering level | Mechanism | Throughput trade-off | Broker examples |
| :--- | :--- | :--- | :--- |
| **Unordered (best-effort)** | Parallel dispatch with no sequencing lock | Highest throughput and availability | SQS Standard, Pub/Sub default |
| **Partition / per-key** | Hash entity key (`order_id`, `user_id`) to one partition/group | Scales linearly with partitions; vulnerable to hot keys | Kafka keyed topics, SQS FIFO `MessageGroupId`, Pub/Sub ordering keys |
| **FIFO (per queue)** | Single queue sequencer and single active consumer | Bounded by one consumer path | Single-partition Kafka, RabbitMQ single queue, SQS FIFO single group |
| **Total global order** | Raft/Paxos consensus across all writes | Highest latency; coordination bottleneck | Coordination logs (etcd, ZooKeeper)—rarely used for bulk messaging |

- Per-key ordering covers most real workloads (`created → paid → shipped` per `order_id`) without serializing unrelated customers.
- In Google Cloud Pub/Sub, ordering is opt-in via ordering keys plus `--enable-message-ordering`, and publishers must co-locate in the same region to keep order ([Pub/Sub ordering](https://cloud.google.com/pubsub/docs/ordering)).

## Leases, retries and dead-letter queues

A queue broker separates **delivery** from **deletion** using an explicit lease:

1. **Receive / pull:** worker fetches a message; the broker hides it from other workers for the **visibility timeout** (SQS default `30 s`, configurable `0 s – 12 h` per [SQS visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html)) or **ack deadline** (Pub/Sub subscription property, extended automatically by client libraries; JetStream `AckWait` on [JetStream consumers](https://docs.nats.io/learn/jetstream/acknowledgment)).
2. **Ack:** worker finishes side effects and confirms success. The broker deletes the message (queues) or advances the group offset (logs).
3. **Nack / timeout expiry:** worker crashes or explicitly rejects the message. On an explicit nack, or once the lease expires, the broker redelivers the message and tracks the delivery attempt.
4. **Poison-pill isolation:** after `maxReceiveCount` failures (SQS redrive policy per [SQS dead-letter queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html)), `x-delivery-limit` (RabbitMQ quorum queues per [RabbitMQ quorum queues](https://www.rabbitmq.com/docs/quorum-queues)), or `MaxDeliver` (JetStream), the broker moves the message to a **dead-letter queue (DLQ)** so it stops blocking healthy traffic.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant B as Broker
    participant W1 as Worker 1
    participant W2 as Worker 2

    B->>W1: Deliver message, lease starts
    Note over W1: Slow call or crash
    Note over B: Lease expires without an ack
    B->>W2: Redeliver, attempt 2
    W2->>B: Ack
    W1-->>B: Late ack or late side effect
```

*The late side effect from worker 1 is why consumers have to be idempotent: a lease is a timeout, not a lock.*

### Retry backoff with full jitter

Fixed-interval retries synchronize failing workers into a thundering herd. Cap exponential backoff and apply full jitter:

```text
delay_ms = random(0, min(base_ms * 2^attempt, max_delay_ms))
```

### Distinguishing failure classes

| Class | Symptom | Correct action |
| :--- | :--- | :--- |
| **Transient dependency error** | Upstream `503`, DNS blip, socket reset | Retry with capped exponential backoff + jitter (extend lease if needed) |
| **Poison pill (bad single message)** | Same deserialization/schema error on every attempt | Route to DLQ quickly (low `maxReceiveCount`, e.g. `3–5`); preserve headers and error trace |
| **Systematic consumer bug** | Every message of a type fails simultaneously | Pause or halt consumer rollout, fix code, then redrive DLQ messages back to the source queue |

**Sizing the lease:** as a rule of thumb, set the visibility timeout to several times p99 processing time (`3×`–`6×`), **or** extend the lease from a heartbeat for long jobs (`ChangeMessageVisibility` on SQS, `modifyAckDeadline` on Pub/Sub). Too short and healthy work is duplicated; too long and a crashed worker's messages sit invisible.

**Running a DLQ:** its retention must be longer than the time you need to notice and fix an incident, and redrive must be safe to repeat, because a replayed batch overlaps with live traffic and may arrive out of order.

## Consumer groups, rebalancing and lag

In log-based brokers, parallelism inside a consumer group is hard-capped at the **partition count**:

```text
min_partitions = max(target_msg_per_min / single_consumer_msg_per_min, expected_workers)
```

More consumers than partitions leave extra pods idle. Fewer consumers than partitions assign multiple partitions to each worker.

### Rebalance protocols (Apache Kafka)

When a consumer joins, leaves, or misses `max.poll.interval.ms` / session heartbeats, the broker reassigns partitions:

- **Eager rebalancing (stop-the-world):** every consumer revokes all partitions before any new assignment begins. Long stalls duplicate in-flight work and amplify lag on large groups.
- **Incremental cooperative rebalancing ([KIP-429](https://cwiki.apache.org/confluence/display/KAFKA/KIP-429%3A+Kafka+Consumer+Incremental+Rebalance+Protocol)):** using `CooperativeStickyAssignor`, consumers revoke *only* the partitions that actually move; unaffected partitions keep processing.
- **Kafka 4.x next-generation consumer protocol & Share Groups:** Apache Kafka 4.0 made broker-side rebalance coordination (KIP-848) generally available, and [Kafka 4.2.0](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/) (February 2026) declared **KIP-932 (Queues for Kafka / Share Groups)** production-ready—bringing per-record ack and competing-consumer scaling beyond partition count onto Kafka topics.

Rebalances are normal during rolling deploys and autoscaling. Assume the last uncommitted batch can be processed twice during reassignment.

### Offset lag vs time lag

- **Offset lag** = `latest_offset - committed_offset` (message count). Easy to compute, misleading across topics with different arrival rates.
- **Time lag (oldest-message age)** = time elapsed since the oldest unconsumed message was produced. Directly measures user-visible staleness.

```text
Example: 10,000 messages queued, draining at the arrival rate
  • Analytics topic @ 1,000,000 msg/min  →  0.6 s lag (noise)
  • Email queue     @       500 msg/min  → 20.0 min lag (incident)
```

Track lag together with processing rate and rebalance events, since each explains the others ([Confluent: monitor consumer lag](https://docs.confluent.io/platform/current/monitor/monitor-consumer-lag.html)).

## Backpressure and flow control

Backpressure answers one question: **what happens when producers outpace consumers?** Without an explicit mechanism, the faster side fills memory until GC pauses cascade or a process dies with OOM. There are only four honest answers: buffer (up to a limit), slow the producer, drop something, or add consumers.

### Pull vs push pacing

| Dimension | Pull model (consumer-driven) | Push model (broker-driven) |
| :--- | :--- | :--- |
| **Mechanism** | Consumer polls with explicit batch size (`poll()`, `ReceiveMessage`, `fetch`) | Broker pushes immediately as messages arrive |
| **Backpressure** | Natural—slow consumers simply poll less frequently | Requires explicit credit/prefetch caps (`basic.qos`, HTTP `429`/timeout) |
| **Empty-poll cost** | Mitigated via long polling (`fetch.max.wait.ms`, SQS up to `20 s`) | None |
| **Individual-msg latency** | Slightly higher (poll + batch interval) | Lowest (immediate delivery) |
| **Broker state** | Minimal (offset or lease tracking) | Tracks per-consumer connection and inflight window |
| **Examples** | Kafka, SQS ([long polling](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-long-polling.html)), Pub/Sub pull, JetStream pull | RabbitMQ default push, Pub/Sub HTTP push, WebSockets/gRPC |

Push also needs a return path for acknowledgments. Uber's real-time push platform ran on server-sent events (SSE) at more than `1.5M` concurrent connections and over `250K` msg/s ([Uber Engineering, 2020](https://www.uber.com/us/en/blog/real-time-push-platform/)), then moved to gRPC bidirectional streaming over QUIC/HTTP3 so clients could acknowledge on the same stream, reporting at least `45%` better p95 connect latency and `1–2%` higher push success ([Uber Engineering, 2022](https://www.uber.com/us/en/blog/ubers-next-gen-push-platform-on-grpc/)).

### Standards across the stack

- **Reactive Streams 1.0:** standardizes non-blocking pull backpressure via `Subscription.request(n)`—a publisher must never emit more elements than the subscriber has demanded ([Reactive Streams spec](https://www.reactive-streams.org/)).
- **TCP flow control ([RFC 9293](https://www.rfc-editor.org/rfc/rfc9293)):** receivers advertise free buffer space in `RCV.WND`. When an application stops reading, the window drops to zero and the sender halts transmission rather than overflowing receiver memory—the exact mechanism RabbitMQ relies on during memory alarms.

### Six backpressure mechanisms

| Mechanism | How it works | When to apply | Risk if misconfigured |
| :--- | :--- | :--- | :--- |
| **1. Bounded buffers** | Hard cap on queue depth or bytes (in-memory ring buffer, `MAXLEN`, disk quota) | **Always**—every in-memory queue must have an upper bound | Unbounded buffers delay crashes until OOM kills the whole node |
| **2. Pull with demand** | Consumer requests `N` messages (`max.poll.records`, `request(n)`) only when slots free | Batch/worker pipelines, Kafka, SQS, JetStream pull | Setting `N` too high causes `max.poll.interval.ms` rebalance loops |
| **3. Prefetch limits** | Caps unacked messages pushed per consumer (RabbitMQ `prefetch_count`, JetStream `MaxAckPending`) | Push brokers and long-lived connections | Prefetch `1` under-utilizes WAN links; unlimited prefetch starves peers and OOMs workers |
| **4. Drop / load shed** | Rejects new writes (`429`/`503`) or drops oldest low-value messages (`DiscardPolicy: New` or `Old`) | Metrics, clickstream, real-time frames where stale data loses value | Dropping critical financial events if applied to order queues |
| **5. Producer slow-down** | Broker delays or blocks publishers, or clients back off with jitter on throttle signals | Soft overload, rate-limit recovery, RabbitMQ memory and disk alarms | Head-of-line blocking if upstream producers share threads with unrelated traffic |
| **6. Circuit breakers** | Consumers stop pulling (or pause partitions) when downstream DB/API error rate trips threshold | Downstream outage—prevents exhausting retries and filling DLQs with healthy messages | Forgetting to resume polling or tripping on too-small sample windows |

**RabbitMQ alarm behavior:** when a broker crosses its memory or disk threshold, [RabbitMQ resource alarms](https://www.rabbitmq.com/docs/alarms) block publisher connections using TCP backpressure—which protects the broker but can stall upstream services if producers lack timeouts and bounded local buffers. Pair this with explicit [consumer prefetch limits](https://www.rabbitmq.com/docs/consumer-prefetch) so one slow worker cannot hoard unacked messages.

### Backlog arithmetic

While arrivals exceed capacity, the backlog grows linearly, and it drains only with *spare* capacity:

```text
backlog     = (arrival_rate - capacity) × overload_duration
drain_time  = backlog / (capacity - arrival_rate_after)
```

Take email jobs with assumed numbers: `10` workers at `150` jobs/min each (`1,500/min`), and a `15` minute peak of `2,000/min` that falls back to `400/min`.

| Quantity | Value |
| :--- | :--- |
| Backlog at the end of the peak | `500 × 15 = 7,500` jobs |
| Wait for a job arriving at that moment (FIFO-like drain) | `7,500 / 1,500 = 5 min` |
| Time to clear after the peak | `7,500 / 1,100 ≈ 6.8 min` |

A 25% shortfall for a quarter of an hour turns into a five-minute email delay. A bounded queue would not have made the delay acceptable; it would have forced the decision about what to drop.

Poison messages eat capacity too. With a fraction `p` of messages that always fail and `N` delivery attempts before the DLQ, the work per message is `1 + p × (N - 1)`, assuming a failed attempt costs as much as a successful one. At `N = 5`, `p = 1%` costs `4%` extra capacity; `p = 10%` costs `40%`.

## Broker comparison

Vendor quotas change; check the linked documentation before you design against a limit.

| Broker | Primary model | Ordering | Retention | Replay | Backpressure primitive | Operational load |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Amazon SQS** | Managed queue (Standard / FIFO) | Best-effort (Std); per `MessageGroupId` (FIFO) | `60 s – 14 d` (default `4 d`) ([SQS config](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-queue-parameters.html)) | No | Pull + long poll (`≤ 20 s`) + `VisibilityTimeout` (`≤ 12 h`) | Zero (managed) |
| **Amazon SNS + SQS** | Managed topic fanning out to durable queues | Unordered (Std); per group (FIFO, watch filter caveat) | Queue retention (`≤ 14 d`) per subscriber | No | Independent queue buffering + DLQ per subscriber | Zero (managed) |
| **Apache Kafka** | Partitioned append-only log + consumer groups | Per-partition FIFO (key-routed) | Time/size (`retention.ms` / bytes) or compaction | Yes (offset rewind) | Consumer `poll()` (`max.poll.records`, `fetch.max.wait.ms`) | High (KRaft, partitions, rebalancing) |
| **RabbitMQ** | AMQP 0-9-1 exchange + quorum/classic queues | Per-queue FIFO | Until acked (or DLX / stream plugin) | No (except Streams) | `basic.qos` `prefetch_count` + memory/disk alarms | Medium (cluster, Erlang VM, quorum tuning) |
| **Google Cloud Pub/Sub** | Managed topic + pull/push subscriptions | Unordered default; opt-in ordering keys | Up to `31 d` ([Pub/Sub retention](https://docs.cloud.google.com/pubsub/docs/subscription-properties)) | Yes (within retention) | Pull flow control (msg/byte caps) + push backoff | Zero (managed) |
| **Valkey Streams** | In-memory append-only stream + consumer groups | Per-stream total order (monotonic ID) | Memory-bound (`MAXLEN` / `MINID` trim) | Yes (within trim cap) | Consumer `XREADGROUP` + `MAXLEN ~` cap + `XAUTOCLAIM` | Low–medium (RAM sizing, AOF persistence) |

### Broker-specific details

- **Amazon SQS throughput quotas:** Standard queues scale API calls elastically with no fixed TPS cap. FIFO queues default to `300 TPS` per API action (`3,000 msg/s` with 10-message batching); high-throughput FIFO raises the quota up to `70,000 TPS` per queue in the largest regions (`~700,000 msg/s` batched), spread across message groups ([SQS quotas](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html); [high-throughput FIFO](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/high-throughput-fifo.html)).
- **RabbitMQ quorum queues:** prefer quorum queues (Raft-replicated) for durable work (classic mirrored queues were removed in RabbitMQ 4.0); configure `x-delivery-limit` (default `20` since 4.0) plus a dead-letter exchange (`x-dead-letter-exchange`) to stop poison messages from looping forever. Since 4.3, a `basic.nack` requeue no longer counts toward the limit, so reject poison messages with `basic.reject`. 4.3 also added delayed retry with a backoff based on the delivery count ([RabbitMQ dead-letter exchanges](https://www.rabbitmq.com/docs/dlx); [RabbitMQ quorum queues](https://www.rabbitmq.com/docs/quorum-queues)).
- **Valkey Streams:** fit lightweight, low-latency fan-out and consumer-group coordination (`XADD`, `XREADGROUP`, `XACK`, `XPENDING`, `XAUTOCLAIM`) when a team already operates Valkey and retention fits in RAM ([Valkey Streams](https://valkey.io/topics/streams-intro/)). Do not treat RAM-trimmed streams as multi-day durable audit logs.
- **Also worth knowing (adjacent options):** **NATS JetStream** excels at low-footprint microservices/edge messaging with configurable `MaxAckPending`, `AckWait`, `MaxDeliver`, and `discard_new_per_subject` ([JetStream shaping](https://docs.nats.io/learn/jetstream/shaping-the-stream)); **Apache Pulsar** separates stateless brokers from BookKeeper storage for high topic counts and native tiered offload ([Pulsar features](https://pulsar.apache.org/features/)).

## Worked example: four streams, three brokers

Northloom is a fictional direct-to-consumer shop, used here to make the choice concrete. All rates are design assumptions, not measurements: `100,000` page views/min at peak, `1%` of views becoming orders, two notification jobs and six change-data-capture (CDC) mutations per order, and five analytics events per view.

| Stream | Average | Peak | Per day | Raw storage (`1 KB`/message) |
| :--- | :--- | :--- | :--- | :--- |
| Orders | `200/min` | `1,000/min` (`≈ 16.7/s`) | `288,000` | `4.03 GB` for 14 days |
| Email and notifications | `400/min` | `2,000/min` (`≈ 33.3/s`) | `576,000` | short-lived |
| Analytics and clickstream | `100,000/min` | `500,000/min` (`≈ 8,333/s`) | `144M` | `1.01 TB` for 7 days (`3.02 TB` at replication factor 3) |
| CDC and audit | `1,200/min` | `6,000/min` (`100/s`) | `1.73M` | depends on the rebuild window |

One broker rarely fits every workload. Map each stream to its actual contract rather than forcing everything through one cluster:

| Stream | Peak rate | Pattern and ordering | Replay needed? | Choice | Rejected alternative and why |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Order workflow** | `1,000 / min` (`≈ 16.7 / s`) | Competing consumers, per-`order_id` sequence | Short (reconcile from DB) | **SQS FIFO** (fed by DB outbox) + DLQ (`maxReceiveCount = 5`) | Self-managed Kafka — high ops overhead for `16.7 msg/s` |
| **Transactional email** | `2,000 / min` (`≈ 33.3 / s`) | Fan-out + isolated retries, unordered | No (retry/DLQ only) | **SNS topic → dedicated SQS Standard** + DLQ | Inline SMTP inside checkout — provider stalls block revenue path |
| **Analytics & clickstream** | `500,000 / min` (`≈ 8,333 / s`) | Multiple consumer groups (warehouse, funnel, A/B), unordered OK | Yes (7 days) | **Managed Kafka** (or equivalent partitioned log) | SQS Standard — no multi-group replay; costs rise with per-event API calls |
| **CDC & audit events** | `6,000 / min` (`100 / s`) | Partitioned log keyed by entity ID, multi-consumer | Yes (`14–30 d` rebuild window) | **Kafka** (keyed by entity ID, Debezium/outbox relay) | Valkey Streams — RAM cap breaks rebuild windows |

**Why not run one giant RabbitMQ cluster for all four?** RabbitMQ excels at low-latency routing and task queues, but lacks Kafka's long-retention multi-group replay for `1.01 TB/week` of analytics traffic, and adds unnecessary clustering overhead compared to zero-ops SQS/SNS for order/email queues.

**What would change the call:**

- Cross-cloud portability requirement or strict sub-`5 ms` internal RPC-style queues → evaluate **NATS JetStream** or **RabbitMQ quorum queues**.
- Order volume crossing `> 100,000 / min` (`> 1,667 / s`) with `5+` independent real-time fulfillment/fraud consumers needing replay → consolidate order events onto the **Kafka** cluster alongside CDC.
- Multi-tenant platform needing hundreds of thousands of isolated topics with native object-store tiering → evaluate **Apache Pulsar**.

## Running it in production

### Failure modes and mitigations

| Failure mode | Mechanism | Concrete mitigation |
| :--- | :--- | :--- |
| **Unbounded queue OOM** | Slow downstream lets in-memory buffer grow without limit until node crashes | Hard byte/message cap + pull backpressure or explicit load shedding (`429`/drop-oldest for telemetry) |
| **Poison-pill retry loop** | Malformed message fails repeatedly, consumes worker pool, and blocks healthy jobs | Set `maxReceiveCount` / `x-delivery-limit` / `MaxDeliver` (`3–5`), route to DLQ, alert on DLQ rate `> 0` |
| **Partition skew / hot key** | Celebrity SKU or tenant hashes all events to one partition, saturating one consumer | Monitor per-partition lag skew; salt hot keys (if ordering relaxes) or isolate noisy tenants onto dedicated queues/topics |
| **Visibility timeout `<` processing time** | Lease expires before worker finishes; broker redelivers to a second worker → duplicate work & retry storm | Size timeout `>= 3×`–`6×` p99 processing time, extend leases mid-flight, enforce idempotent consumers |
| **Rebalance storm** | Slow processing exceeds `max.poll.interval.ms` → worker kicked → reassign → next worker exceeds limit | Lower `max.poll.records`, decouple heavy IO, use cooperative/KIP-848 rebalancing, cap deploy surge |
| **Unmonitored DLQ** | Failed messages silently pile up until customers complain days later | Page on `dlq_messages_visible > 0` (critical queues) or sustained growth rate; build runbook for inspect + redrive |
| **Dual-write loss** | Service commits DB row, then crashes before publishing to broker (or publishes before DB rollback) | Transactional outbox in the same DB transaction, relayed at-least-once |

### Changing brokers without losing messages

1. Create queues, DLQs, alarms and permissions before any producer uses them.
2. Mirror events to a shadow consumer that logs intended side effects, and check idempotency and latency.
3. Move producers over behind a flag (`5% → 25% → 100%`), watching oldest-message age, receive counts above one and DLQ rate at each step. Rehearse a redrive before you need one.
4. To roll back, point producers at the old path and **keep the new consumers running until the new queue is empty**.

### What to watch (age beats depth)

The one unacceptable outcome is a message that is lost or silently stuck, so reconcile outbox rows against consumer records and alert on any DLQ entry for critical queues. Example targets for oldest-message age in the Northloom design: under `30 s` for orders, `120 s` for email, `300 s` for analytics. The thresholds below are starting assumptions.

| Signal / metric | Why it matters | Alert threshold | First action |
| :--- | :--- | :--- | :--- |
| **Oldest-message age** (`ApproximateAgeOfOldestMessage` / time lag) | Measures actual user-visible staleness regardless of topic volume | Warn `> 30 s` · page `> 120 s` (orders/email) | Check downstream latency, worker saturation, poison pills, and rebalance logs |
| **DLQ visible count & growth rate** | Exposes poison pills and systematic consumer bugs | Any `> 0` on orders (page); `> 10 / 5m` on email (warn) | Inspect sample payload + stack trace, fix root cause, run idempotent redrive |
| **Receive count `> 1` ratio** | Catches visibility timeout `<` processing time or crash loops early | `> 1%` of deliveries over `10 min` | Compare p99 processing duration against visibility timeout / `AckWait` |
| **Per-partition lag skew** | Hidden hot keys cause SLA breach while aggregate lag looks low | `max_partition_lag > 5× median` for `15 min` | Identify hot key/tenant; rebalance key scheme or isolate hot stream |
| **Rebalance rate (Kafka)** | Rolling restarts or `max.poll.interval.ms` thrashing stall throughput | `> 3` rebalances / `15 min` | Lower `max.poll.records`, verify probe timeouts, pause autoscaler thrash |
| **Broker memory / disk alarm** | Triggers silent producer blocking (RabbitMQ) or log-directory failure when the disk fills (Kafka) | `> 70%` disk/RAM (warn) · `> 85%` (page) | Expand storage, tune retention/compaction, shed non-critical producers |

## References

### Cloud brokers & messaging engines

- AWS, [Amazon SQS message quotas](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/quotas-messages.html), [High throughput for FIFO queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/high-throughput-fifo.html), [Configuring queue parameters (retention)](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-configure-queue-parameters.html), [Visibility timeout](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-visibility-timeout.html), [Long polling](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-long-polling.html), [Dead-letter queues](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/sqs-dead-letter-queues.html).
- AWS, [SQS FIFO exactly-once processing](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-exactly-once-processing.html), [Using MessageDeduplicationId](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/using-messagededuplicationid-property.html), and [Amazon SNS FIFO message deduplication](https://docs.aws.amazon.com/sns/latest/dg/fifo-message-dedup.html).
- Apache Kafka, [Producer Configs (4.1)](https://kafka.apache.org/41/configuration/producer-configs), [Consumer Configs (4.1)](https://kafka.apache.org/41/configuration/consumer-configs), [Transaction Protocol (4.0 / KIP-890)](https://kafka.apache.org/40/operations/transaction-protocol), [Kafka 4.1.0 Release Announcement (KIP-932, KIP-1050)](https://kafka.apache.org/blog/2025/09/04/apache-kafka-4.1.0-release-announcement), [Kafka 4.2.0 Release Announcement (KIP-932 GA)](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/), [KIP-98](https://cwiki.apache.org/confluence/display/KAFKA/KIP-98+-+Exactly+Once+Delivery+and+Transactional+Messaging), [KIP-429 Incremental Rebalance](https://cwiki.apache.org/confluence/display/KAFKA/KIP-429%3A+Kafka+Consumer+Incremental+Rebalance+Protocol).
- Confluent, [Monitor Consumer Lag](https://docs.confluent.io/platform/current/monitor/monitor-consumer-lag.html).
- RabbitMQ, [AMQP 0-9-1 specification (PDF)](https://www.rabbitmq.com/resources/specs/amqp0-9-1.pdf), [Dead-letter exchanges](https://www.rabbitmq.com/docs/dlx), [Quorum queues](https://www.rabbitmq.com/docs/quorum-queues), [Consumer prefetch](https://www.rabbitmq.com/docs/consumer-prefetch), [Resource alarms](https://www.rabbitmq.com/docs/alarms).
- Google Cloud, [Pub/Sub ordering](https://cloud.google.com/pubsub/docs/ordering), [Subscription properties (message retention)](https://docs.cloud.google.com/pubsub/docs/subscription-properties), [Exactly-once delivery](https://docs.cloud.google.com/pubsub/docs/exactly-once-delivery).
- NATS, [JetStream — Your first stream](https://docs.nats.io/learn/jetstream/your-first-stream), [Shaping the stream](https://docs.nats.io/learn/jetstream/shaping-the-stream), [Acknowledgment](https://docs.nats.io/learn/jetstream/acknowledgment), [Delivery and acknowledgment (double ack)](https://docs.nats.io/learn/jetstream/delivery-and-acknowledgment).
- Apache Pulsar, [Features](https://pulsar.apache.org/features/).
- Valkey, [Introduction to Valkey Streams](https://valkey.io/topics/streams-intro/).

### Flow control standards

- Reactive Streams Working Group, [Reactive Streams 1.0 Specification](https://www.reactive-streams.org/) (pull-based `Subscription.request(n)` backpressure).
- W. Eddy (ed.), [RFC 9293 — Transmission Control Protocol (TCP)](https://www.rfc-editor.org/rfc/rfc9293), August 2022 (sliding receive window flow control).

### Engineering case studies

- LinkedIn Engineering, [How LinkedIn customizes Apache Kafka for 7 trillion messages per day](https://www.linkedin.com/blog/engineering/open-source/apache-kafka-trillion-messages).
- Slack Engineering, [Scaling Slack's Job Queue](https://slack.engineering/scaling-slacks-job-queue/).
- Netflix TechBlog, [How and Why Netflix Built a Real-Time Distributed Graph (Part 1)](https://netflixtechblog.com/how-and-why-netflix-built-a-real-time-distributed-graph-part-1-ingesting-and-processing-data-80113e124acc).
- Uber Engineering, [Uber's Real-Time Push Platform](https://www.uber.com/us/en/blog/real-time-push-platform/) and [Uber's Next Gen Push Platform on gRPC](https://www.uber.com/us/en/blog/ubers-next-gen-push-platform-on-grpc/).
