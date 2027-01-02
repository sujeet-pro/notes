---
title: Task Scheduler Design
description: "Designing distributed task schedulers — coordination via database row locks vs. consensus, cron / interval / delay / event-triggered models, at-least-once + idempotency for effectively-once execution, heartbeat-based recovery, and how Airflow, Temporal, Celery, and Google's distributed cron make those trade-offs."
date: 2026-09-13
lastVerified: 2027-01-02
tags: ["system-design", "distributed-systems", "reliability-engineering", "task-scheduler"]
---
# Task Scheduler Design

Distributed task scheduling is fundamentally about **coordination without contention**: multiple scheduler instances must agree on which tasks to run, when to run them, and which worker executes each one — without becoming a bottleneck and without allowing duplicate execution. This note walks through the design space, the guarantees you can actually buy, and how production systems (Airflow, Temporal, Celery, Google's distributed cron) chose their trade-offs.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    SUBMIT["Submit task"] --> STORE["Persist (DB or broker)"]
    STORE --> CLAIM["Scheduler claims work<br/>(row lock / leader / hash)"]
    CLAIM --> ASSIGN["Assign to worker"]
    ASSIGN --> EXEC["Worker executes<br/>(emits heartbeats)"]
    EXEC --> SUCCESS["Success → ack"]
    EXEC --> FAIL["Failure / timeout"]
    FAIL --> RETRY{"Retry budget<br/>left?"}
    RETRY -->|Yes, with backoff| STORE
    RETRY -->|No| DLQ["Dead-letter queue"]
```

*How a task moves through a distributed scheduler — coordination, storage, and recovery shown together.*

## Mental model

Hold these four ideas before reading the rest:

- **Scheduling and execution are separate concerns.** The scheduler decides _what_ runs and _when_; workers do the work. This separation is what lets you scale them independently and replace either one without rewriting the other.
- **Exactly-once is impossible. Effectively-once is not.** Distributed systems can't deliver each task exactly once because of the [Two Generals Problem](https://en.wikipedia.org/wiki/Two_Generals%27_Problem). What they _can_ do is **at-least-once delivery + idempotent processing**, which is observably indistinguishable from exactly-once when handlers are designed for it.
- **The database is a legitimate coordination primitive.** Modern schedulers (Airflow 2+, [`db-scheduler`](https://github.com/kagkarlsson/db-scheduler), Quartz JDBC) use `SELECT ... FOR UPDATE SKIP LOCKED` instead of Raft or Paxos. The operational simplicity often beats the theoretical elegance — Airflow's design document is explicit about this[^aip15].
- **Time is unreliable.** Clocks drift, NTP corrects them in jumps, virtual machines pause, and leap seconds make minutes 59 or 61 seconds long. Robust schedulers use monotonic clocks to measure delays, and sequence numbers or an event log (not wall-clock timestamps) to order events.

The headline trade-off space:

| Guarantee     | Cost                                       | Use when                        |
| ------------- | ------------------------------------------ | ------------------------------- |
| At-most-once  | Lowest latency, no retries, no idempotency | Best-effort metrics, cache fill |
| At-least-once | Requires idempotent handlers + dedup       | Most production workloads       |
| Exactly-once  | Coordination overhead, lower throughput    | Billing, payments, ledger writes |

## Scheduling models

### Cron-based (time-triggered)

Tasks fire at specific times defined by cron expressions (`0 9 * * *` for 9 AM daily). The scheduler evaluates each expression against the current time and enqueues matching jobs. Cron has been the default since [Version 7 Unix in 1979](https://en.wikipedia.org/wiki/Cron#History) and the syntax — five space-separated fields for minute, hour, day-of-month, month, and day-of-week — is standardised in `man 5 crontab`[^cron5] and POSIX[^posixcron]. Most modern schedulers extend that base format with seconds, year, or symbolic ranges (Quartz adds both[^quartzcron]).

**Best when:** predictable, recurring workloads (daily reports, hourly aggregations) that align with calendar boundaries and where execution time should not drift based on the previous run.

**Trade-offs:**

- ✅ Human-readable schedules, well-understood semantics.
- ✅ Natural fit for business-process schedules (close-of-day, billing cycles).
- ❌ Clock skew can cause duplicate or missed runs across replicas.
- ❌ "Catch-up" behaviour after downtime varies by implementation (Airflow can backfill, with `catchup` off by default [since 3.0](https://airflow.apache.org/docs/apache-airflow/stable/installation/upgrading_to_airflow3.html); most others skip).
- ❌ Overlapping runs if a previous execution exceeds the interval — handled by an explicit overlap policy (see below).

> [!NOTE]
> Kubernetes CronJob `spec.timeZone` reached general availability in v1.27, accepting IANA zone names instead of inheriting `kube-controller-manager`'s local time[^k8sgaCron]. Without `spec.timeZone`, the schedule follows the `kube-controller-manager`'s local time zone (often UTC), which is a common production trap when migrating from a non-UTC host cron.

### Interval-based (fixed delay)

Tasks run at a fixed delay _from the completion of the previous run_ ("30 minutes after the last success"). The next execution time is `previous_completion + interval`.

**Best when:** task duration varies significantly, you need a guaranteed gap between runs, or you want to spread load evenly without piling up.

**Trade-offs:**

- ✅ Prevents overlap by construction.
- ✅ Self-adjusts to task duration.
- ❌ Execution times drift through the day; no "9 AM" guarantee.
- ❌ The first run requires separate configuration.

Note that an `every <duration>` schedule is often a different thing: Temporal Schedules align intervals to the Unix epoch (with an optional phase offset), so an "every 30 minutes" schedule fires on the half hour regardless of how long the previous run took[^tsched]. For a true fixed delay, have the task schedule its own successor when it completes.

### Delay-based (one-shot future)

Task executes once after a specified delay ("run in 30 seconds"). Common for deferred processing: reminder email 24 hours after signup, retry a failed payment in 1 hour.

**Best when:** one-time future execution where the delay is computed at submission time (e.g. retry backoff).

**Trade-offs:**

- ✅ Simple mental model, dynamic per task.
- ❌ Wall-clock adjustments can fire early or late.
- ❌ Long delays (days, weeks) require durable storage.

Brokers have their own trap here. With Celery on Redis, a task not acknowledged within the [visibility timeout](https://docs.celeryq.dev/en/stable/getting-started/backends-and-brokers/redis.html) (1 hour by default) is delivered again, so a countdown or a long task beyond that window can run more than once.

> [!IMPORTANT]
> Compute deadlines using monotonic clocks or scheduler-relative offsets, not `time.time() + delay`. NTP corrections can step the wall clock forward or backward at any moment, which on a wall-clock implementation looks like a task firing minutes early or arriving minutes late.

### Event-triggered (reactive)

Tasks fire in response to external events: file uploads, database changes, webhook calls, message arrivals. There is no fixed schedule — execution is purely reactive.

**Best when:** processing depends on external data availability, the workload is bursty or unpredictable, or you need near-real-time responsiveness.

**Trade-offs:**

- ✅ Minimal latency; no wasted polling cycles.
- ✅ Natural fit for event-driven architectures.
- ❌ Thundering herd if many events arrive simultaneously.
- ❌ Requires robust event-delivery infrastructure (durable broker, dead-letter handling).

Airflow 3 (released 2025) added explicit event-driven scheduling on top of its renamed "Asset" concept (formerly Datasets). DAGs can now be scheduled on `AssetWatcher` triggers that listen to message queues such as SQS or Kafka, rather than only on time intervals[^airflow3event].

## Coordination mechanisms

This is the core design decision: how do multiple scheduler instances agree on who runs what, without becoming the bottleneck themselves?

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    START([Pick coordination]) --> Q1{"Throughput?"}
    Q1 -->|< 10K/s| Q2{"Strict global<br/>ordering?"}
    Q1 -->|10K-100K/s| Q3{"Affinity needed?"}
    Q1 -->|> 100K/s| Q4{"Heterogeneous<br/>workers?"}

    Q2 -->|Yes| LEADER["Leader election<br/>Raft / etcd / ZK"]
    Q2 -->|No| LOCKS["DB row locks<br/>SKIP LOCKED"]

    Q3 -->|Yes| HASH["Consistent hashing"]
    Q3 -->|No| BROKER["Broker pull queue<br/>Kafka / NATS"]

    Q4 -->|Yes| STEAL["Work stealing"]
    Q4 -->|No| BROKER
```

*Pick the simplest coordination primitive that still meets your throughput and ordering requirements.*

### Option 1: database row locks (no consensus)

Schedulers use database row-level locks (`SELECT ... FOR UPDATE SKIP LOCKED`) to claim tasks. There is no inter-scheduler communication — the database _is_ the coordination primitive.

```sql title="claim.sql"
BEGIN;

SELECT id, payload FROM scheduled_tasks
WHERE status = 'pending'
  AND scheduled_at <= NOW()
ORDER BY priority DESC, scheduled_at ASC
LIMIT 1
FOR UPDATE SKIP LOCKED;

UPDATE scheduled_tasks
SET status = 'running', picked_by = $worker_id, picked_at = NOW(), last_heartbeat = NOW()
WHERE id = $task_id;

COMMIT;  -- release the row lock before running the task
```

`SKIP LOCKED` is what makes this scale — without it, every concurrent claim would block on the same row at the head of the queue. With it, each transaction simply skips rows already locked by another transaction and grabs the next available one.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant W1 as Worker A
    participant W2 as Worker B
    participant DB as Postgres / MySQL 8.0.1+
    Note over DB: tasks(id, status) — rows 101 + 102 ready
    W1->>DB: SELECT pending FOR UPDATE SKIP LOCKED LIMIT 1
    W2->>DB: SELECT pending FOR UPDATE SKIP LOCKED LIMIT 1
    DB-->>W1: row 101 (locks it)
    DB-->>W2: skips 101, returns row 102
    W1->>DB: UPDATE 101 SET status=running, picked_by=A
    W2->>DB: UPDATE 102 SET status=running, picked_by=B
    W1->>DB: COMMIT
    W2->>DB: COMMIT
    Note over W1,W2: No blocking, no duplicate claim.<br/>Throughput scales with index selectivity, not consensus round-trips.
```

*SKIP LOCKED lets concurrent claims walk past each other without blocking — each worker takes the next free row.*

**Best when:** operational simplicity matters, you already run PostgreSQL or MySQL, throughput is below ~10K tasks/second, or your team does not want to operate ZooKeeper / etcd / Consul just for the scheduler.

**Trade-offs:**

- ✅ No additional infrastructure.
- ✅ Familiar SQL semantics; ACID guarantees on state transitions.
- ✅ Scales horizontally by adding scheduler instances.
- ❌ Database becomes the bottleneck at extreme scale.
- ❌ Requires PostgreSQL 9.5+[^pgskip] or MySQL 8.0.1+[^myskip] for `SKIP LOCKED`.
- ❌ Lock contention under very high concurrency, especially with low-cardinality `ORDER BY` columns.

> [!TIP]
> Apache Airflow 2+ uses active-active schedulers backed exclusively by row-level locks. From the official scheduler docs: _"by not using direct communication or consensus algorithm between schedulers (Raft, Paxos, etc.) nor another consensus tool (Apache Zookeeper, or Consul for instance) we have kept the 'operational surface area' to a minimum"_[^aip15].

### Option 2: leader election (single active scheduler)

One scheduler is elected leader; only the leader assigns tasks. If the leader fails, another instance takes over via a consensus protocol (Raft) or a coordination service (ZooKeeper, etcd).

**Best when:** you need strict global ordering, a single scheduler can handle the throughput, you already operate ZooKeeper or etcd for other purposes, or you require single-writer semantics for compliance reasons.

**Trade-offs:**

- ✅ No duplicate scheduling by construction.
- ✅ Simpler reasoning about task order.
- ❌ Single-leader bottleneck on throughput.
- ❌ Failover latency during leader election.
- ❌ Extra operational surface (the consensus service itself).

Leader election is usually lease-based: the leader holds a lease for a fixed window (often 10–30 s) and must renew before expiry. If renewal fails (crash, network partition, GC pause longer than the lease), other candidates compete for the lease. Set the lease longer than your worst-case stop-the-world pause to avoid pathological flapping.

### Option 3: work stealing (distributed load balancing)

Each worker holds local task state; idle workers "steal" work from busier ones. Stealing rebalances load dynamically without a central assigner.

**Best when:** task durations are highly variable, workers have different capacities, or minimising tail latency matters.

**Trade-offs:**

- ✅ Self-balancing, good for heterogeneous workloads.
- ✅ Reduces idle time on faster workers.
- ❌ More complex to implement correctly than pull-from-queue.
- ❌ Stealing has overhead — pure short-task workloads do not benefit.

Dask Distributed implements a centralised variant: the scheduler ranks each task by a computation-to-communication ratio and biases stealing toward saturated workers. Tasks that are cheap to move (high compute, low data) are stolen first; tasks dominated by data-transfer cost stay put[^daskwork]. This is closer to "rebalancing the rich" than to classical per-worker deque stealing.

### Option 4: consistent hashing (partitioned scheduling)

Tasks are assigned to schedulers / workers by hashing the task ID. Each node owns a partition of the hash ring; adding or removing nodes only re-shuffles neighbouring partitions instead of the entire keyspace.

**Best when:** task affinity matters (cache locality, sticky session state), you need predictable distribution, or you want horizontal scaling without rehashing all in-flight work.

**Trade-offs:**

- ✅ Deterministic assignment — same task always goes to the same node.
- ✅ Minimal disruption when nodes join or leave.
- ✅ Good cache utilisation.
- ❌ Hot partitions if task IDs are not uniformly distributed.
- ❌ Cluster changes still trigger some rebalancing.
- ❌ Doesn't natively handle variable per-task complexity.

Virtual nodes (each physical node owning many positions on the ring) significantly improve distribution. The exact ratio is workload-dependent — Cassandra defaulted to 256 vnodes per node through 3.x and dropped that to 16 in 4.0 (CASSANDRA-13701) once availability analysis showed lower vnode counts reduce the probability of multi-token-range outages on node failure[^cassvnodes]. Tune this with measured load variance, not a number copied from a blog post.

## Task storage

### Database-only (PostgreSQL or MySQL)

A canonical pattern looks like this:

```sql title="schema.sql" showLineNumbers
CREATE TABLE scheduled_tasks (
    id              BIGSERIAL PRIMARY KEY,
    task_name       VARCHAR(255) NOT NULL,
    payload         JSONB,
    scheduled_at    TIMESTAMPTZ NOT NULL,
    priority        SMALLINT DEFAULT 0,
    status          VARCHAR(20) DEFAULT 'pending',
    picked_by       VARCHAR(255),
    picked_at       TIMESTAMPTZ,
    attempts        INT DEFAULT 0,
    max_attempts    INT DEFAULT 3,
    last_heartbeat  TIMESTAMPTZ,
    created_at      TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_pending_tasks
    ON scheduled_tasks (priority DESC, scheduled_at)
    WHERE status = 'pending';
```

The index matches the claim query's `ORDER BY`. The catch: a large backlog of high-priority tasks scheduled for the future has to be walked past on every claim. If you schedule far ahead, use a separate queue per priority, or promote tasks into a "ready" set when they fall due.

**Best when:** durability is critical, you already run PostgreSQL, throughput is under ~10K tasks/second, and you want to enqueue tasks atomically with business writes (transactional outbox).

**Trade-offs:**

- ✅ Single source of truth; SQL for ad-hoc queries and operational debugging.
- ✅ Atomic enqueue together with business transactions.
- ✅ Built-in persistence and replication.
- ❌ Higher latency than in-memory brokers.
- ❌ Connection pool exhaustion under high load.
- ❌ Index maintenance overhead at high churn.

The [`db-scheduler`](https://github.com/kagkarlsson/db-scheduler) library is a clean reference implementation: a single table, a partial index on pending tasks, heartbeat tracking via `last_heartbeat`, and reclamation of stalled tasks by another worker.

### Message broker (Redis / RabbitMQ / Kafka)

**Best when:** throughput exceeds ~10K tasks/second, fire-and-forget semantics are acceptable, you already run a broker, or you need real-time fan-out to many consumers.

**Trade-offs:**

- ✅ Sub-millisecond latency.
- ✅ Built-in pub/sub, fan-out, and partitioning.
- ✅ Natural backpressure via queue depth.
- ❌ Separate durability story (Redis RDB/AOF, RabbitMQ quorum queues since classic mirroring was removed in 4.0, Kafka replication).
- ❌ Two systems to operate alongside the primary database.

| Broker       | Model                | Durability                | Typical throughput | Best for                     |
| ------------ | -------------------- | ------------------------- | ------------------ | ---------------------------- |
| **Redis**    | Pull (lists/streams) | Optional (RDB/AOF)        | 100K+ ops/sec      | Low-latency, simple queues   |
| **RabbitMQ** | Push (AMQP)          | Quorum queues             | 50K+ msg/sec       | Complex routing, reliability |
| **Kafka**    | Pull (log)           | Replicated partitions     | 1M+ msg/sec        | High volume, replayable log  |

Sidekiq is the canonical Redis-backed example in the Ruby ecosystem and a useful concrete reference for how a "broker only" design handles durability: open-source Sidekiq fetches jobs with `BRPOP`, which removes them from Redis, so a job is lost if the process crashes mid-execution; recovering in-flight jobs requires Sidekiq Pro's `super_fetch`[^sidekiq]. Redis durability is also bounded by RDB/AOF settings, so for hard-money workloads you either run Redis with `appendfsync always` or push the durable record into your primary database.

### Hybrid (database + broker)

Database stores task definitions, history, and durable state; broker handles real-time distribution and worker fan-out.

**Best when:** you need both durability and low latency, workflows have complex state, you have audit-trail requirements, or scale demands broker-class throughput.

**Trade-offs:**

- ✅ Database for queries, broker for speed.
- ❌ Two systems to operate _and_ keep consistent.
- ❌ More failure modes (broker-DB skew, message-DB skew, partial failures).

A common shape: PostgreSQL holds job definitions and execution history (often time-partitioned), while Redis Sorted Sets index jobs by scheduled timestamp for fast polling and Redis Streams hand off to workers.

## Delivery guarantees

### At-most-once

Fire the task, do not track outcome. If the worker crashes mid-execution, the task is lost.

**Implementation:** no acknowledgement, no retries, no persistence.

**Use when:** task loss is acceptable (best-effort metrics, opportunistic cache warm-up), duplicate execution is worse than missed execution, or maximum throughput is the only goal.

### At-least-once

The task remains "in-flight" until the worker acknowledges completion. Crashes before acknowledgement trigger re-delivery.

```text title="at-least-once flow"
1. Worker claims task   → status = 'running'
2. Worker executes
3. Worker acknowledges  → status = 'completed'
4. If heartbeat missed or visibility timeout expires, task returns to queue
```

At-least-once means tasks **may run more than once**. Handlers must be idempotent:

```python title="payment_handler.py"
def process_payment(order_id: str, amount_cents: int) -> None:
    # idempotency_key uniquely identifies this payment intent
    key = f"order:{order_id}"
    insert_payment_attempt(idempotency_key=key, amount_cents=amount_cents)  # no-op if it exists
    if payment_attempt_completed(key):
        return  # already processed, treat as success

    # The provider dedupes on the same key, so a retry after a crash cannot double-charge
    charge_credit_card(order_id, amount_cents, idempotency_key=key)
    mark_order_paid(order_id)
    mark_payment_attempt_completed(key)
```

The unique constraint on `idempotency_key` gives every attempt one shared record, and passing the same key to the payment provider is what prevents a duplicate charge. The record must distinguish *started* from *completed*: treating its mere existence as success would silently skip the charge after a crash between the insert and the side effect. This pattern generalises: **record intent under a unique key, run a side effect that deduplicates on that key, mark complete, ack** — in that order — turns at-least-once into effectively-once.

### Exactly-once (effectively-once)

True exactly-once delivery is impossible in distributed systems; what production systems provide is **at-least-once delivery + idempotent processing**, which is observably equivalent.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    P["Producer<br/>scheduler"] --> Q[("Durable<br/>queue")]
    Q --> W1["Worker A<br/>attempt 1"]
    Q --> W2["Worker B<br/>attempt 2 (retry)"]
    W1 --> DB[("State store<br/>UNIQUE on key")]
    W2 --> DB
    DB --> ACT["First call:<br/>charge card"]
    DB --> NOOP["Second call:<br/>key already completed,<br/>treat as success"]
    ACT --> ACK["ACK to queue"]
    NOOP --> ACK
```

*Two delivery attempts hit the state store. The unique key turns the second one into a no-op without losing the ack.*

**Implementation strategies:**

1. **Idempotency keys** — store processed task IDs and short-circuit duplicates.
2. **Transactional outbox** — record completion atomically with business state.
3. **Deduplication window** — remember recent task IDs for a TTL.

Exactly-once semantics cost throughput, and how much depends on the workload. Confluent's [original Kafka measurement](https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/) (2017) put transactional producers about 3% below at-least-once for 1 KB messages and 100 ms transactions, with more overhead at short commit intervals in stream processing. Measure your own.

Production examples worth knowing:

- **Temporal** — Workflow code achieves effectively-once via deterministic event-history replay. Every workflow step is recorded; replaying the history reconstructs exact state. Activities (external calls) remain at-least-once and require idempotent implementations.
- **Kafka** — Combines idempotent producers (per-producer ID + per-partition sequence numbers) with transactions that atomically commit messages and consumer offsets[^kafkaeos].
- **AWS Step Functions Standard Workflows** — Exactly-once execution per step in the internal state machine, up to one year of execution duration[^sfnstd].

## Failure handling

### Heartbeat-based recovery

The scheduler must detect stalled or crashed workers before retrying — otherwise tasks sit forever in `running` state.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant W as Worker
    participant DB as Tasks table
    participant J as Janitor / scheduler
    W->>DB: claim row 42 (status=running, last_heartbeat=t0)
    loop every 2-3 s while running
        W->>DB: UPDATE last_heartbeat=now() WHERE id=42
    end
    Note over W: Worker process crashes
    J->>DB: SELECT WHERE status='running'<br/>AND last_heartbeat older than 30s
    DB-->>J: row 42
    J->>DB: UPDATE status='pending',<br/>attempts=attempts+1, picked_by=NULL WHERE id=42
    Note over J,DB: Detection = interval × missed-beat threshold.<br/>Set window > worst-case GC pause to avoid false reclaims.
```

*A janitor sweep reclaims rows whose heartbeat is older than the detection window.*

| Parameter          | Typical value  | Rationale                                            |
| ------------------ | -------------- | ---------------------------------------------------- |
| Heartbeat interval | 2–3 seconds    | Frequent enough to detect failures quickly           |
| Failure threshold  | 3 missed beats | Avoids false positives from transient hiccups       |
| Time to detection  | ~6–9 seconds   | Interval × threshold                                 |

The 6–9 s figure is the aggressive end; the examples here use a more conservative 30 s window.

Two models exist:

- **Push (worker → scheduler):** worker sends periodic "I'm alive" updates. Simpler, but the scheduler must track every worker.
- **Pull (scheduler → worker):** scheduler polls worker status. More control, but adds latency and a discovery problem.

A janitor sweep then reclaims stalled rows:

```sql title="reclaim.sql"
UPDATE scheduled_tasks
SET status = 'pending',
    picked_by = NULL,
    picked_at = NULL,
    attempts = attempts + 1
WHERE status = 'running'
  AND last_heartbeat < NOW() - INTERVAL '30 seconds'
  AND attempts < max_attempts;
-- Stalled rows already at max_attempts need a second sweep that moves them to the dead-letter queue
```

Reclaiming does not stop the old worker. It may only have been paused, and can come back and report success for a task someone else now owns. Make completion conditional on still holding the claim:

```sql title="complete.sql"
UPDATE scheduled_tasks
SET status = 'completed'
WHERE id = $task_id
  AND status = 'running'
  AND picked_by = $worker_id
  AND attempts = $attempt_claimed;  -- zero rows updated: you lost the claim
```

The attempt number acts as a fencing token. It protects the task table, not the outside world: side effects still need their own idempotency key.

> [!CAUTION]
> Set the detection window comfortably larger than your worst-case GC pause (or VM live-migration freeze, or kubelet eviction grace period). A reclaim during a long pause produces a duplicate execution _while the original is still running_ — exactly the case your idempotency layer needs to handle.

### Retry strategies

**Exponential backoff with jitter:**

$$
\text{delay} = \min\bigl(\text{base} \cdot 2^{\text{attempt} - 1} + \text{jitter},\; \text{max\_delay}\bigr)
$$

| Attempt | Base delay | With ±20% jitter |
| ------- | ---------- | ---------------- |
| 1       | 1s         | 0.8–1.2s         |
| 2       | 2s         | 1.6–2.4s         |
| 3       | 4s         | 3.2–4.8s         |
| 4       | 8s         | 6.4–9.6s         |
| 5       | 16s        | 12.8–19.2s       |

Jitter matters because without it, every task that failed in the same outage retries at the same instant — a synchronised thundering herd that often re-triggers the original failure. AWS's analysis of [exponential backoff and jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) is the canonical reference and includes simulation results. The table uses a narrow ±20% band; AWS's "full jitter" (a random delay between zero and the exponential value) spreads retries much further and is a good default.

**Distinguish error classes:**

| Error class    | Retryable        | Example                                                 |
| -------------- | ---------------- | ------------------------------------------------------- |
| **Transient**  | Yes              | Network timeout, rate limit, temporary unavailability   |
| **Permanent**  | No               | Invalid input, missing resource, authentication failure |
| **Unknown**    | Conservative yes | Unexpected exceptions, ambiguous error codes            |

Returning a typed result (or wrapping exceptions into transient / permanent buckets) is what makes the retry policy mechanical instead of ad-hoc.

### Dead-letter queue (DLQ)

After exhausting retries, failed tasks move to a DLQ for inspection, replay, or specialised re-processing.

**Best practices:**

1. **Don't auto-consume.** Blindly reprocessing the DLQ repeats the same failure; only drain it once you've fixed the root cause.
2. **Preserve context.** Store the original payload, every error message, attempt timestamps, and worker IDs.
3. **Alert on growth.** DLQ accumulation is a leading indicator of systemic issues.
4. **Set a TTL.** Old DLQ entries (weeks or months) are usually stale; archive or delete.

```sql title="dlq.sql"
CREATE TABLE dead_letter_queue (
    id                BIGSERIAL PRIMARY KEY,
    original_task_id  BIGINT,
    task_name         VARCHAR(255),
    payload           JSONB,
    error_message     TEXT,
    error_stack       TEXT,
    attempts          INT,
    failed_at         TIMESTAMPTZ DEFAULT NOW(),
    worker_id         VARCHAR(255),
    metadata          JSONB
);
```

## Clock skew and time synchronisation

Distributed systems have unreliable clocks for several reasons:

- **NTP accuracy.** Internet NTP commonly delivers tens of milliseconds of synchronisation in steady state, with worse spikes during reconvergence. Sub-millisecond accuracy needs PTP or dedicated hardware references.
- **VM live migration.** Hypervisors may freeze a guest for hundreds of milliseconds and the wall clock skips forward when the guest unfreezes.
- **NTP step corrections.** When drift exceeds the slew threshold, NTP corrects the wall clock instantly, which can move time backward.
- **Leap seconds.** Real minutes can have 59 or 61 seconds; Google famously chose to "smear" leap seconds across a window to dodge bugs.

The impact on schedulers:

- A task scheduled for `T` may execute at `T ± skew` across replicas.
- Two scheduler replicas may both decide a cron job is due and run it twice.
- Logs across nodes can show effects appearing before causes when sorted by wall clock.

### Mitigation

**Use monotonic clocks for delays:**

```python title="delay.py"
import time

start = time.monotonic()
deadline = start + 30  # seconds in monotonic time

# never use time.time() + 30 for a deadline — wall clock can step
```

**Detect clock anomalies and fail loudly:**

```python title="clock_health.py"
import logging
import time

log = logging.getLogger(__name__)

class ClockSkewError(RuntimeError):
    pass

def check_clock_health(last_timestamp: float, expected_interval: float) -> None:
    current = time.time()
    drift = current - last_timestamp
    if drift < 0:
        raise ClockSkewError(f"clock regressed by {-drift:.3f}s")
    if drift > expected_interval * 2:
        log.warning("large clock jump: %.3fs", drift)
```

**Use event sourcing instead of clocks for correctness.** Temporal records every workflow step as an immutable event; replay reconstructs state from the event log, making execution deterministic regardless of clock variations.

**Use bounded-uncertainty time when consistency matters.** Google's Spanner uses GPS receivers and atomic clocks to bound clock uncertainty; the published 2012 paper reports the steady-state uncertainty `ε` as a sawtooth typically in the 1–7 ms range, with occasional spikes during master maintenance[^spanner]. TrueTime returns an interval `[earliest, latest]` and Spanner waits out the uncertainty before committing. This is infrastructure-heavy and impractical outside hyperscalers.

## Handling concurrent executions

When a scheduled task runs longer than its interval, multiple instances may overlap. Schedulers expose explicit overlap policies so this isn't accidental:

| Policy             | Behaviour                                       | Use when                              |
| ------------------ | ----------------------------------------------- | ------------------------------------- |
| **Allow**          | Multiple concurrent runs                        | Tasks are independent; parallel is OK |
| **Forbid / Skip**  | Skip if previous still running                  | Idempotency concerns, resource limits |
| **Replace / Cancel** | Cancel previous, start new                    | Latest data more important            |
| **Buffer**         | Queue for after current finishes                | Must process every trigger            |

Temporal's overlap policies — directly from the docs[^tsched]:

- `Skip` (default) — don't start if previous is still running.
- `BufferOne` — buffer at most one execution to start after the current completes.
- `BufferAll` — queue every missed execution and run them one after another (also makes a backfill run sequentially).
- `CancelOther` — cancel the running execution, then start the new one.
- `TerminateOther` — terminate (no graceful cancel) the running execution, then start the new one.
- `AllowAll` — no limits on concurrent executions.

Quartz separates *overlap* (handled via `@DisallowConcurrentExecution`) from *missed firings*, which it controls with explicit **misfire instructions** per trigger — `MISFIRE_INSTRUCTION_FIRE_NOW`, `MISFIRE_INSTRUCTION_DO_NOTHING`, `MISFIRE_INSTRUCTION_RESCHEDULE_NEXT_WITH_REMAINING_COUNT`, etc. The misfire threshold (default 60 s) defines how late a fire is allowed to be before it is treated as a misfire instead of just a delayed execution[^quartzmisfire]. Picking the wrong default is one of the more common Quartz footguns: a long downtime followed by `FIRE_NOW` on every trigger produces an instant thundering herd against whatever the jobs touch.

Kubernetes CronJob exposes a smaller set:

```yaml title="cronjob.yaml"
spec:
  concurrencyPolicy: Forbid       # Allow | Forbid | Replace
  startingDeadlineSeconds: 200    # skip a run that cannot start within 200s
  timeZone: "America/New_York"    # GA in 1.27
```

The controller is not exactly-once either. The [documentation](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/) asks for jobs to be idempotent, and after an outage it does not replay every missed run: it starts only the most recent one.

## Real-world case studies

### Apache Airflow — database-centric HA

**Problem:** run thousands of DAGs reliably without single points of failure.

**Architecture:** multiple scheduler instances active-active, PostgreSQL or MySQL row-level locks for coordination, no inter-scheduler RPC; Celery or Kubernetes for execution.

**Key insight:** the database that already holds the state can also arbitrate between schedulers, so there is no separate consensus system to run[^aip15].

**Trade-off accepted:** the database is the bottleneck at extreme scale. Mitigation is replicas, partitioning, and accepting that horizontal scheduler scaling has a ceiling determined by your database tier.

**Operational guidance:** Astronomer recommends at least two schedulers in production for HA, scaling beyond that for throughput[^astro].

### Temporal — durable execution via event sourcing

**Problem:** long-running workflows (hours to a year) that must survive infrastructure failures.

**Architecture:**

- **History service** stores an immutable event log per workflow execution.
- **Matching service** manages task queues for worker polling.
- **Workers** are stateless processes executing workflow / activity code.

**Key insight:** workflow state is reconstructed by replaying events, not stored explicitly. Code must be deterministic — identical inputs must always produce identical outputs.

**Exactly-once guarantee:** workflow code is effectively-once even when replayed; activity code is at-least-once and must be made idempotent by the application.

**Production usage:** Temporal describes Stripe using it as a durability layer for payment workflows[^stripeTemp]; Datadog uses Temporal for Database Reliability Engineering — automating database operations and remediation that previously relied on hand-rolled scripts[^ddtemp].

### Celery — broker-based task distribution

**Problem:** distribute Python tasks across worker pools with minimal latency.

**Architecture:** clients submit tasks to a broker (Redis or RabbitMQ); workers poll the broker, execute, and return results to a result backend.

**Trade-off:** simplicity over durability. Tasks held only in Redis can be lost on a Redis crash; for critical workloads, use RabbitMQ with persistent messages and late acknowledgement (`task_acks_late`) (or move the durable record to your primary database).

**Manageability gap:** Celery is famously hard to introspect once a worker pool misbehaves — there is no first-class concept of workflow state to query. For complex workflow needs, either a workflow engine (Airflow, Temporal) or a durable-execution platform is usually a better fit.

### Google's distributed cron — reliability via Paxos

**Problem:** run cron jobs reliably as a datacenter-scale service that survives machine failures.

**Key lessons from the Google SRE book**[^googcron]:

1. **Idempotency or state lookup.** If a leader dies mid-launch, its successor needs one of two properties: operations on external systems that "must be idempotent (i.e., we can safely perform the operations again)", or the ability to "look up the state of all operations on external systems". Google chose to construct deterministic operation names ahead of time so a recovering leader can ask "did this name actually launch?" instead of risking a duplicate.
2. **Replicate state with Paxos.** The cron replicas keep launch state in the service itself, agreed through Paxos, rather than in a distributed filesystem, so leader handover does not lose state.
3. **Decouple scheduling from execution.** The cron service decides _when_ to launch; separate infrastructure handles _how_ to run the work.

## Common pitfalls

| Pitfall | How it happens | What you see | Fix |
| :------ | :------------- | :----------- | :-- |
| Non-idempotent handlers | Duplicates are invisible until the first one in production | Double charges, duplicate notifications | Idempotency keys, unique constraints, or check-then-act under a lock |
| Unbounded retries | Optimism that the failure is transient | Permanent failures eat worker capacity and the retry queue grows | Backoff, an attempt limit, a DLQ and a transient/permanent error split |
| No heartbeats | Happy-path tests never kill a worker mid-task | Tasks stuck in `running` for ever | Heartbeats, time-based reclaim, worker dashboards |
| Wall-clock assumptions | Laptops have well-synced clocks | Duplicate or missed cron runs, early firing after an NTP step | Monotonic clocks for delays, skew detection, tolerance in schedule matching |
| Work inside the scheduler | Inlining a "small" task is convenient | Scheduling latency rises and delays cascade downstream | Schedulers schedule; workers compute |

## How to choose

Start with these questions:

1. **What is the throughput requirement?**
   - < 10K tasks/s — database-only (PostgreSQL).
   - 10K–100K tasks/s — database + broker hybrid.
   - Over 100K tasks/s — dedicated message broker, sharded scheduling.

2. **How critical is task completion?**
   - Best-effort — at-most-once on a simple broker.
   - Must complete — at-least-once with idempotent handlers.
   - Financial / billing — effectively-once via durable execution or transactional outbox.

3. **How long do tasks run?**
   - Seconds — simple queue (Celery, RQ, BullMQ).
   - Minutes to hours — workflow engine with checkpointing.
   - Days to a year — durable execution (Temporal, AWS Step Functions Standard).

4. **What operational capacity do you have?**
   - Small team — managed services (AWS Step Functions, Google Cloud Tasks / Cloud Scheduler, Temporal Cloud). Cloud Tasks in particular is a managed at-least-once HTTP-target queue with per-queue rate and concurrency limits and built-in retry backoff[^cloudtasks]; Cloud Scheduler is the managed cron front-end that targets HTTP endpoints, Pub/Sub topics, or App Engine[^cloudsched].
   - Dedicated SRE — self-hosted Temporal, Airflow.

| Requirement            | Celery     | Airflow      | Temporal    | DB-only   |
| ---------------------- | ---------- | ------------ | ----------- | --------- |
| Simple async tasks     | ✅ Best    | ⚠️ Overkill  | ⚠️ Overkill | ✅ Good   |
| Complex workflows      | ⚠️ Limited | ✅ Best      | ✅ Best     | ❌ Poor   |
| Long-running (hours+)  | ❌ Poor    | ⚠️ Limited   | ✅ Best     | ❌ Poor   |
| Exactly-once needed    | ❌ Poor    | ⚠️ Via hooks | ✅ Best     | ⚠️ Manual |
| Operational simplicity | ✅ Good    | ⚠️ Medium    | ⚠️ Medium   | ✅ Best   |

Two patterns cover most systems:

- **Simple tasks:** the database as a queue with `SELECT FOR UPDATE SKIP LOCKED`. No extra infrastructure, and with a partial index and disciplined connection pooling PostgreSQL goes a long way (around ten thousand jobs per second is often quoted; measure it).
- **Complex workflows:** durable-execution engines such as Temporal or AWS Step Functions Standard, which bring long-running support and recovery from an event history.

In both, operational simplicity beats theoretical optimality: pick the simplest mechanism that meets the requirement, and make handlers idempotent anyway.

## Further reading

- [`db-scheduler`](https://github.com/kagkarlsson/db-scheduler) — Java reference implementation of the database-as-queue pattern.
- [PostgreSQL job queue gist (Chanks)](https://gist.github.com/chanks/7585810) — implementation hitting ~10K jobs/second with PostgreSQL.
- [The Definitive Guide to Durable Execution](https://temporal.io/blog/what-is-durable-execution) — Temporal's own primer on event sourcing for workflows.
- [AWS exponential backoff and jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) — analysis and simulations.
- [Reliable Cron across the Planet (ACM Queue)](https://queue.acm.org/detail.cfm?id=2745840) — companion ACM Queue article to the SRE book chapter.

[^aip15]: ["Scheduler — Apache Airflow"](https://airflow.apache.org/docs/apache-airflow/stable/administration-and-deployment/scheduler.html). Official scheduler docs covering AIP-15 (multi-scheduler HA without consensus).
[^pgskip]: ["SELECT — PostgreSQL 9.5"](https://www.postgresql.org/docs/9.5/sql-select.html#SQL-FOR-UPDATE-SHARE). `FOR UPDATE SKIP LOCKED` was introduced in 9.5.
[^myskip]: ["MySQL 8.0.1: Using SKIP LOCKED and NOWAIT to handle hot rows"](https://dev.mysql.com/blog-archive/mysql-8-0-1-using-skip-locked-and-nowait-to-handle-hot-rows/). MySQL added `SKIP LOCKED` to InnoDB in 8.0.1.
[^k8sgaCron]: ["CronJob — Kubernetes"](https://kubernetes.io/docs/concepts/workloads/controllers/cron-jobs/) and [KEP-3140](https://github.com/kubernetes/enhancements/issues/3140). `spec.timeZone` reached GA in v1.27.
[^tsched]: ["Schedule — Temporal Platform Documentation"](https://docs.temporal.io/schedule). Overlap policies, catchup, and pause behaviour.
[^kafkaeos]: ["Kafka Transactional Support"](https://developer.confluent.io/courses/architecture/transactions/) — Confluent's reference on EOS via idempotent producers and transactional commits.
[^sfnstd]: ["Choosing workflow type in Step Functions"](https://docs.aws.amazon.com/step-functions/latest/dg/choosing-workflow-type.html). Standard workflows: exactly-once execution, up to one year duration.
[^googcron]: ["Distributed Periodic Scheduling with Cron — Google SRE Book"](https://sre.google/sre-book/distributed-periodic-scheduling/). Chapter 24 of the SRE book.
[^spanner]: Corbett et al., ["Spanner: Google's Globally-Distributed Database" (OSDI 2012)](https://research.google.com/archive/spanner-osdi2012.pdf). TrueTime ε behaviour described in §5.3 and Figure 6.
[^astro]: ["Benefits of the Airflow 2.0 Scheduler — Astronomer"](https://www.astronomer.io/blog/airflow-2-scheduler/) and [Astro deployment resources](https://www.astronomer.io/docs/astro/deployment-resources).
[^stripeTemp]: ["Stripe Sessions: Payments Without Speed Bumps"](https://temporal.io/resources/on-demand/stripe-sessions). Stripe's use of Temporal as a resilience layer for payment workflows.
[^ddtemp]: ["How Datadog Ensures Database Reliability with Temporal"](https://temporal.io/resources/case-studies/how-datadog-ensures-database-reliability-with-temporal). Datadog's use of Temporal for Database Reliability Engineering.
[^airflow3event]: ["Event-driven scheduling — Airflow"](https://airflow.apache.org/docs/apache-airflow/stable/authoring-and-scheduling/event-scheduling.html) and ["Asset-Aware Scheduling"](https://airflow.apache.org/docs/apache-airflow/stable/authoring-and-scheduling/asset-scheduling.html).
[^daskwork]: ["Work Stealing — Dask.distributed"](https://distributed.dask.org/en/stable/work-stealing.html). Computation-to-communication ratio binning and saturated-worker rebalancing.
[^cassvnodes]: ["The Impacts of Changing the Number of VNodes in Apache Cassandra"](https://web.archive.org/web/20260419112958/http://thelastpickle.com/blog/2021/01/29/impacts-of-changing-the-number-of-vnodes.html) and [CASSANDRA-13701](https://issues.apache.org/jira/browse/CASSANDRA-13701) — default `num_tokens` lowered from 256 to 16 in 4.0 alongside `allocate_tokens_for_local_replication_factor` to control replica placement.
[^cron5]: ["crontab(5) — Linux manual page"](https://man7.org/linux/man-pages/man5/crontab.5.html). Five-field syntax, supported ranges, environment variables, and `@reboot` / `@daily` macros.
[^posixcron]: ["crontab — POSIX.1-2024"](https://pubs.opengroup.org/onlinepubs/9799919799/utilities/crontab.html). Normative POSIX definition of `crontab` and the cron file format.
[^quartzcron]: ["CronTrigger Tutorial — Quartz Scheduler"](https://www.quartz-scheduler.org/documentation/quartz-2.3.0/tutorials/crontrigger.html). Quartz extends Unix cron with a leading seconds field and an optional trailing year field.
[^quartzmisfire]: ["Lesson 4: More About Triggers — Misfire Instructions"](https://www.quartz-scheduler.org/documentation/quartz-2.3.0/tutorials/tutorial-lesson-04.html) and [`org.quartz.jobStore.misfireThreshold`](https://www.quartz-scheduler.org/documentation/quartz-2.3.0/configuration/ConfigMain.html). Per-trigger misfire policies and the global threshold (default 60 s) that decides what counts as "late".
[^sidekiq]: ["Sidekiq Best Practices"](https://github.com/sidekiq/sidekiq/wiki/Best-Practices) and ["Reliability"](https://github.com/sidekiq/sidekiq/wiki/Reliability) wiki pages — Redis-backed job queue, idempotent-job guidance, `BRPOP` loss window, and `super_fetch`.
[^cloudtasks]: ["Overview of Cloud Tasks — Google Cloud"](https://cloud.google.com/tasks/docs/dual-overview). Managed HTTP/App Engine target queues with rate, concurrency, and retry configuration; at-least-once delivery semantics.
[^cloudsched]: ["Overview of Cloud Scheduler — Google Cloud"](https://cloud.google.com/scheduler/docs/overview). Managed cron service supporting HTTP, Pub/Sub, and App Engine targets with at-least-once delivery and configurable retry policy.
