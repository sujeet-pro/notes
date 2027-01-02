---
title: "Failure modes: timeouts, retries, circuit breakers, and bulkheads"
description: "How outages cascade, and the mechanics that contain them: timeouts and deadline propagation, backoff with jitter, retry budgets, hedging, circuit breakers, adaptive throttling and bulkheads, with library defaults and their own failure modes."
date: 2023-12-20
lastVerified: 2027-01-02
tags: [foundations, "distributed-systems", reliability, resilience, "circuit-breakers", retries]
---
# Failure modes: timeouts, retries, circuit breakers, and bulkheads

Distributed outages rarely end at the first broken node. They become incidents because callers keep waiting on slow dependencies, retry policies multiply load across call chains, shared pools drain unrelated traffic, and fallback paths share fate with the dependency they were meant to replace.

Every resilience pattern fixes one specific failure mechanism and introduces a new failure mode of its own. This note covers both sides: the ways systems fail, then the controls (timeouts, retries, breakers, bulkheads, fallbacks) and how each of them goes wrong. For deciding *what the product gives up* while those controls are active, see [Graceful degradation](graceful-degradation.md).

## The short version

The worked examples use Northloom, a fictional direct-to-consumer commerce platform.

- **Every network hop:** explicit connect, read and total timeouts derived from the propagated remaining deadline. Never an infinite default.
- **Retries:** in one layer only (immediately above the rejecting hop), capped exponential backoff with **full jitter**, `Retry-After` honoured with jitter, idempotency required for writes, and a **10% per-client retry budget** (`retries / (requests + retries) < 0.10`).
- **Checkout payment path:** a strict per-dependency bulkhead, per-host outlier detection or a per-endpoint circuit breaker around the retries, and **no automatic fallback** for charges or balances. Fail fast with `503`.
- **Recommendation path:** a tight deadline, its own semaphore or thread pool away from checkout, adaptive concurrency or a fast-tripping breaker, and an independent stale-cache or curated fallback that counts every use.

## The arithmetic of cascading load

Assumed load for Northloom: 200 checkouts a minute on average, 1,000 at peak, and 100,000 catalog views a minute at peak. These are design assumptions, not measurements.

| Effect | Result | Arithmetic |
| :--- | :--- | :--- |
| 3 hops, 3 retries per hop, uncapped | `64,000 / min` at the checkout leaf; `6,400,000 / min` at the catalog leaf | `(1 + 3)^3 = 64×` |
| 3 hops, 10% retry budget per hop | `1,372 / min` checkout; `137,174 / min` catalog | `(1 / 0.90)^3 ≈ 1.37×` |
| 100-worker service, dependency slows from 50 ms to 10 s | throughput falls from `2,000 / s` to `10 / s` | Little's Law (`L = λW`), a 200× drop |

Scope: client retries, breakers and bulkheads protect callers and bound amplification. They are not rate limiting (edge limiters enforce fairness and abuse controls), not multi-region disaster recovery, and not consistency: none of them repairs a lost update or a duplicated non-idempotent write. Idempotency keys must exist before retries are switched on.

## Cascading failures, gray failure, and metastability

### Failure taxonomy

Ordered roughly by increasing detection cost and cascade risk:

| Failure class | Behavior | Detection signal | Operational implication |
| :--- | :--- | :--- | :--- |
| **Fail-stop** | Process crashes and stays down | Missed heartbeats, supervisor exit | Cleanest to recover; crash-only design favors exiting over corrupting state |
| **Crash-recovery** | Restarts with partial or stale state | Epoch/generation cookies + WAL replay | Recovery handlers must be idempotent; in-flight work may replay |
| **Omission** | Drops outbound (send) or inbound (receive) messages | Missing ACKs, sequence gaps | Critical paths need acknowledgement and bounded retry |
| **Timing** | Correct answer arrives late | Caller deadline fires | Indistinguishable from omission once timeout expires |
| **Byzantine** | Arbitrary or corrupted output | Integrity checks, signatures, `3f + 1` quorum | Expensive; internal services assume crash-recovery plus auth/checksums |
| **Gray failure** | Partial degradation that passes synthetic probes | **Observer divergence** between probes and real traffic | Easy to miss: health checks stay green while callers burn out |

[Huang et al. (HotOS '17)](https://www.microsoft.com/en-us/research/publication/gray-failure-achilles-heel-cloud-scale-systems/) formalized **gray failure** around observer divergence: different vantage points disagree about health. A storage front-end or WAF can stall on one code path while replying `200 OK` to `/healthz`.

### Queueing collapse and metastability

Resource exhaustion bends sharply before hitting 100% capacity. In an idealized single-server M/M/1 queue with utilization `ρ = λ / μ`, expected time in system (queueing plus service) scales as:

```text
W = 1 / (μ × (1 - ρ))
```

Past `ρ ≈ 0.7`, latency curves upward; past `ρ ≈ 0.9`, waiting time spikes vertically. By **Little's Law** (`L = λW`), when per-request hold time `W` jumps 200× (from `50 ms` to `10 s`), a service holding constant arrival rate `λ` requires 200× more in-flight workers, sockets, or connection slots.

Once retries, timeouts, and queue backlog kick in, the system can enter a **metastable failure** ([Brooker, 2021](https://brooker.co.za/blog/2021/05/24/metastable.html); Google SRE [*Addressing Cascading Failures*](https://sre.google/sre-book/addressing-cascading-failures/)): even after the original trigger disappears, the accumulated feedback loop (retries + expired queued work + cold caches + lock contention) keeps the service stuck in degraded throughput until operators shed load or restart callers.

| Cascade mechanism | How it spreads | Documented incident example |
| :--- | :--- | :--- |
| **Retry storms** | Degraded dependency triggers synchronized retries, blocking recovery | [Discord (Mar 2017)](https://discordstatus.com/incidents/dj3l6lw926kl): a presence-node disconnect set off a reconnect thundering herd; a third of connected sessions stalled, queued events in memory, and session nodes crashed out of memory |
| **Non-idempotent retry loop** | Failed state update leaves retry condition true indefinitely | [Twilio (Jul 2013)](https://www.twilio.com/en-us/blog/company/communications/billing-incident-post-mortem-breakdown-analysis-and-root-cause-html): read-only Redis config made balance writes fail; auto-recharge billed ~1.4% of customers repeatedly |
| **Global config push** | One rule change reaches every node at once, bypassing staged rollout | [Cloudflare (Jul 2019)](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/): catastrophic regex backtracking in a WAF rule pinned CPUs and served `502`s for 27 min; [traffic dropped by up to 82%](https://blog.cloudflare.com/cloudflare-outage/) (synthetic tests paged within 3 minutes) |
| **Shared-fate dependency** | Control plane and recovery tooling depend on the failed system | [Meta (Oct 2021)](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/): backbone disconnect triggered BGP withdrawal of DNS; internal recovery tools lost reachability over the same backbone |
| **Recovery-time amplification** | Cold restarts, stuck automation and downstream backlog extend recovery long after the root trigger | [AWS S3 (Feb 2017)](https://aws.amazon.com/message/41926/): a mistyped command removed too much capacity and restarting the index subsystem took far longer than expected |
| **Dependency collapse** | A failed dependency leaves a backlog that overwhelms the services built on it | [AWS DynamoDB (Oct 2025)](https://aws.amazon.com/message/101925/): a DNS Planner/Enactor race emptied the regional endpoint record and needed manual repair; EC2's droplet manager, which depends on DynamoDB, then fell into congestive collapse |

### Detection: separate liveness from readiness

Health checks that mask gray failures or ping shared databases create cascades. Following [Kubernetes probe semantics](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/):

| Probe / signal | Question answered | Failure behavior | Anti-pattern |
| :--- | :--- | :--- | :--- |
| **Liveness** | Should this process be restarted? | Restart container | Pinging Postgres/Redis — a slow DB restarts the entire healthy fleet |
| **Readiness** | Should load balancers route traffic here? | Remove pod from endpoints | Passing unconditionally when queues are saturated or warm-up is incomplete |
| **Differential observability** | Do probes and real traffic disagree? | Page on `probe_pass && !real_traffic_healthy` | Trusting a single synthetic probe over per-route p99 and error rates |

## Timeouts and deadline propagation

Every outbound network call needs three distinct bounds:

| Timeout type | What it bounds | Failure if omitted or too large |
| :--- | :--- | :--- |
| **Connect timeout** | TCP handshake + TLS negotiation (fast; a few hundred milliseconds to 2 s inside a region is a common starting point) | Dropped SYN packets stall workers for OS default minutes |
| **Read / idle timeout** | Time waiting for bytes after connection opens | Half-open sockets or GC-paused servers pin threads indefinitely |
| **Total request deadline** | End-to-end budget across DNS, connect, retries, body read, and downstream hops | Chained retries keep callers waiting long after the upstream user gave up |

**Why default infinite timeouts kill services:** [gRPC sets no deadline by default](https://grpc.io/docs/guides/deadlines/), so a client can wait forever if you omit one. Several HTTP libraries likewise leave read timeouts unbounded unless configured; check the defaults of the exact client version you run (AWS Builders' Library, [*Timeouts, retries, and backoff with jitter*](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/)). One black-holed upstream quietly absorbs every worker thread and file descriptor until the caller collapses.

### Static sizing baseline

When latency is stable:

```text
timeout = healthy_p99 × safety_factor + network_jitter

Example (illustrative starting point):
  healthy_p99    = 100 ms
  safety_factor  = 2.5×
  network_jitter = 10 ms
  timeout        = 260 ms (round to 300 ms)
```

### Deadline propagation (avoid clock skew)

Independent per-hop timeouts waste capacity. If Service A calls B with a `2 s` budget and B calls C with its own `5 s` timeout, C keeps running `3 s` after A returned `DEADLINE_EXCEEDED` to the user.

```mermaid
sequenceDiagram
    participant C as Client
    participant A as API service
    participant B as Billing service
    C->>A: request, deadline 2000 ms
    Note over A: spends 500 ms
    A->>B: call with 1500 ms remaining
    Note over B: cancels its own work when the remaining time hits 0
    B-->>A: response or DEADLINE_EXCEEDED
    A-->>C: response
```

[gRPC deadline propagation](https://grpc.io/docs/guides/deadlines/) converts the incoming absolute deadline to a **relative remaining timeout** after deducting elapsed processing time. Sending relative duration instead of wall-clock timestamps shields services from NTP clock skew between hosts. Server handlers must still inspect cancellation signals (`context.Done()`, `AbortSignal`) and abort spawned database queries or downstream RPCs—otherwise cancelled work continues burning CPU.

## Retries, backoff, jitter, budgets, and hedging

### Precondition: idempotency before retries

Retries convert transient failures into duplicate requests. Repeating `GET`, `HEAD`, `PUT` or `DELETE` is normally safe under HTTP semantics, whereas `POST` writes (charge a card, send an SMS, create an order) need an explicit idempotency key so the server can deduplicate replays. The IETF has a draft for an [`Idempotency-Key` header](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/); the server-side design is covered in [Idempotency and exactly-once effects](idempotency-and-exactly-once.md).

### What to retry (and what to fail fast)

| Response / status | Retry? | Rationale / nuance |
| :--- | :--- | :--- |
| HTTP `500`, `502`, `503`, `504` | Conditional | Retry only if idempotent and within retry budget; `503` may carry `Retry-After` |
| HTTP `429 Too Many Requests` | Yes, honor `Retry-After` | Server requests slowdown; add jitter even on `Retry-After` ([RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3)) |
| HTTP `408 Request Timeout` | Yes, with backoff | Often transient connection/read stall |
| HTTP `4xx` (except `408`/`429`) | **No** | Malformed or rejected request; retrying wastes capacity and hides bugs |
| gRPC `UNAVAILABLE` | Yes | Transient; retry failing call on another backend ([gRPC status codes](https://github.com/grpc/grpc/blob/master/doc/statuscodes.md)) |
| gRPC `RESOURCE_EXHAUSTED` | **No immediate retry** | Quota/rate/capacity limit; retry only with backpressure and budget |
| gRPC `ABORTED` | Retry higher level | Concurrency conflict (e.g., transaction abort); re-run the sequence |
| gRPC `DEADLINE_EXCEEDED` | Caution | Server may still have committed the side effect; treat writes as indeterminate |
| Connection refused / reset | Limited yes | Host restart or transient packet drop |
| TLS handshake error | **Usually no** | Mostly a certificate or configuration fault that a retry repeats. A connection reset mid-handshake is the exception: treat it as a reset |

### Exponential backoff and jitter

Capped exponential backoff spreads attempts over time:

```text
delay = min(cap, base × 2^attempt)
```

Pure exponential backoff is deterministic: 1,000 clients that fail together at `t = 0` all retry together after `100 ms`, then after another `200 ms`, then `400 ms`, turning recovery into a repeating **thundering herd**. Jitter decorrelates clients. From Marc Brooker's 2015 AWS analysis ([*Exponential Backoff and Jitter*](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/)):

| Strategy | Formula | Spread & work profile | Caveat |
| :--- | :--- | :--- | :--- |
| **None** | `delay` | Zero spread; synchronized spikes | Keeps degraded services knocked over |
| **Full jitter** (default) | `random(0, delay)` | Maximum spread; lowest server work in Brooker's 100-client simulation (less than half the work of unjittered backoff) | Occasional near-zero waits |
| **Equal jitter** | `delay/2 + random(0, delay/2)` | Guarantees minimum sleep `delay/2`; halves spread | Higher peak contention than full jitter |
| **Decorrelated jitter** | `min(cap, random(base, prev_sleep × 3))` | Grows from previous sleep; slightly faster completion | Once `prev_sleep × 3 > cap`, clamping clusters draws near `cap`, re-correlating clients |

Use **full jitter** unless callers strictly require a minimum wait floor to release local buffers or sockets.

### Retry amplification and retry budgets

Uncoordinated retries across `h` hops with `r` retries per hop (`1 + r` max attempts) produce worst-case multiplicative load:

```text
worst_case_multiplier = (1 + r)^h

Example (h = 3 hops, r = 3 retries/hop):
  (1 + 3)^3 = 4^3 = 64× leaf load

At Northloom peak:
  Checkout (1,000 req/min) → 64,000 req/min hitting the payment/DB leaf
  Catalog  (100,000 req/min) → 6,400,000 req/min hitting the catalog leaf
```

Per [Google SRE *Handling Overload*](https://sre.google/sre-book/handling-overload/), three rules prevent combinatorial blow-ups:

1. **Per-request retry limit:** cap at **3 attempts** total per request; beyond that, bubble failure upward.
2. **Per-client retry budget:** allow retries only while `retries / (requests + retries) < 0.10`. Because `0.10 / 0.90 ≈ 0.111`, worst-case per-hop load stays at `1 / 0.90 ≈ 1.11×` (often approximated as `~1.1×`). Across 3 hops, `1.111^3 ≈ 1.37×`—a **98% reduction** from `64×`.
3. **Retry at one layer only:** retry solely at the layer immediately above the rejecting layer. When that layer exhausts its budget, return an explicit "overloaded; do not retry" signal upstream so outer layers fail fast rather than multiplying retries.

Envoy exposes a cluster-level retry budget in [`CircuitBreakers.Thresholds.RetryBudget`](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/cluster/v3/circuit_breaker.proto) defaulting to **`budget_percent = 20%`** and **`min_retry_concurrency = 3`**. The budget is opt-in (it limits concurrent retries, and replaces `max_retries` when set). AWS SDKs provide comparable token-bucket throttling in adaptive/standard retry modes ([AWS SDK retry behavior](https://docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html)).

### Minimal retry helper (full jitter + `AbortSignal` + `Retry-After`)

```ts title="retry-with-backoff.ts"
export type JitterFn = (delayMs: number) => number;

export const fullJitter: JitterFn = (delayMs) => Math.random() * delayMs;
export const equalJitter: JitterFn = (delayMs) => delayMs / 2 + Math.random() * (delayMs / 2);

export function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Math.max(0, Number(trimmed) * 1000);
  const ts = Date.parse(trimmed);
  return Number.isNaN(ts) ? null : Math.max(0, ts - Date.now());
}

export async function retryWithBackoff<T>(
  operation: (signal?: AbortSignal) => Promise<T>,
  opts: {
    maxRetries?: number;
    baseMs?: number;
    capMs?: number;
    jitter?: JitterFn;
    isRetryable?: (err: unknown) => boolean;
    getRetryAfterMs?: (err: unknown) => number | null;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const {
    maxRetries = 2, // three attempts in total
    baseMs = 100,
    capMs = 10_000,
    jitter = fullJitter,
    // Permissive default: pass your own to fail fast on 4xx and other permanent errors.
    isRetryable = (err) => !(err instanceof Error && err.name === 'AbortError'),
    getRetryAfterMs = () => null,
    signal,
  } = opts;

  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    try {
      return await operation(signal);
    } catch (err) {
      if (!isRetryable(err) || attempt === maxRetries || signal?.aborted) throw err;
      const backoffMs = Math.min(capMs, baseMs * Math.pow(2, attempt));
      const hintMs = getRetryAfterMs(err);
      // Never retry earlier than the server asked; give up if that exceeds our cap.
      if (hintMs !== null && hintMs > capMs) throw err;
      // Add jitter even when honoring Retry-After to prevent synchronized waves.
      const waitMs = hintMs !== null ? hintMs + jitter(baseMs) : jitter(backoffMs);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
  throw new Error('Retry loop exhausted');
}
```

### Request hedging vs retries

Retries handle **failures** serially; **hedging** masks **tail latency** by issuing a duplicate request to a different replica after the primary has been in flight past roughly **p95** latency, then cancelling the loser (Dean & Barroso, [*The Tail at Scale*](https://research.google/pubs/the-tail-at-scale/), 2013). Firing at p50 adds about 50% extra load; firing near p95 caps extra load at ~5% while trimming p99/p99.9 outliers.

Per [gRFC A6](https://github.com/grpc/proposal/blob/master/A6-client-retries.md) (see the gRPC [Request Hedging](https://grpc.io/docs/guides/request-hedging/) guide), a gRPC method uses **either** `retryPolicy` **or** `hedgingPolicy`, never both. Only hedge idempotent reads (or writes with deduplication keys).

## Circuit breakers and adaptive throttling

### State machine

A circuit breaker (popularized for production software by Nygard, *Release It!*, 2nd ed. 2018) converts slow dependency failures into fast local failures so caller threads and sockets return promptly:

| State | Behavior | Exit condition |
| :--- | :--- | :--- |
| **CLOSED** | Calls pass through; outcomes enter a sliding window | Sample count ≥ `minimumNumberOfCalls` AND (`failureRate` ≥ threshold OR `slowCallRate` ≥ threshold) → **OPEN** |
| **OPEN** | Calls rejected locally without touching dependency | `waitDurationInOpenState` elapses → **HALF_OPEN** |
| **HALF_OPEN** | Admits bounded probe set (`permittedNumberOfCallsInHalfOpenState`) | Probe failure or slow-call rate at or above threshold → **OPEN**; otherwise → **CLOSED** |

[Resilience4j](https://resilience4j.readme.io/docs/circuitbreaker) adds three operational overrides outside the steady-state loop: `METRICS_ONLY`, `DISABLED`, and `FORCED_OPEN` (useful for chaos tests and deploy kill switches).

```mermaid
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: failure or slow-call rate over threshold
    Open --> HalfOpen: wait duration elapsed
    HalfOpen --> Closed: probes healthy
    HalfOpen --> Open: probes fail or are slow
```

### Window type and slow-call detection

- **Count-based sliding window:** tracks the last `N` calls in a ring buffer (`O(1)` snapshot via running totals). Simple for steady traffic; under quiet traffic, stale errors vote for minutes or hours.
- **Time-based sliding window:** aggregates per-second buckets across the last `N` seconds. Preferred for diurnal or bursty workloads, paired with a `minimumNumberOfCalls` floor.
- **Slow-call threshold:** trips when calls stay below error status yet hang past a duration ceiling (e.g., `2 s` DB lock stalls), catching overload before timeouts flood the pool.

### Library and proxy defaults

| Implementation | Key defaults (from primary docs) | Notes |
| :--- | :--- | :--- |
| **[Resilience4j CircuitBreaker](https://resilience4j.readme.io/docs/circuitbreaker)** | `failureRateThreshold=50%`, `slowCallRateThreshold=100%`, `slowCallDurationThreshold=60,000 ms`, `slidingWindowSize=100`, `minimumNumberOfCalls=100`, `waitDurationInOpenState=60,000 ms`, `permittedNumberOfCallsInHalfOpenState=10` | Lower `minimumNumberOfCalls` for low-QPS routes; lower `slowCallDurationThreshold` below caller timeout |
| **[Envoy `circuit_breakers`](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/cluster/v3/circuit_breaker.proto)** | `max_connections=1024`, `max_pending_requests=1024`, `max_requests=1024`, `max_retries=3`, `retry_budget` (opt-in): `budget_percent=20%`, `min_retry_concurrency=3` | Hard concurrency caps (closer to a bulkhead than a state-machine breaker); no HALF_OPEN phase |
| **[Envoy `outlier_detection`](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/cluster/v3/outlier_detection.proto)** | `consecutive_5xx=5`, `interval=10s`, `base_ejection_time=30s`, `max_ejection_percent=10%` | Per-host passive breaker; ejection duration scales by `base_ejection_time × ejection_count` |
| **[Netflix Hystrix](https://github.com/Netflix/Hystrix)** | `requestVolumeThreshold=20`, `errorThresholdPercentage=50%`, `sleepWindowInMilliseconds=5,000 ms` | **Maintenance mode since Nov 2018**; single-probe HALF_OPEN is fragile |
| **[Polly v8 (.NET)](https://www.pollydocs.org/strategies/circuit-breaker.html)** | `FailureRatio`, `SamplingDuration`, `MinimumThroughput`, `BreakDuration` | Supports `BreakDurationGenerator` for exponential open-state backoff |
| **[Sony gobreaker v2 (Go)](https://github.com/sony/gobreaker)** | `MaxRequests=1` (half-open), `Timeout=60s`, custom `ReadyToTrip` callback | Typed generic `Execute` wrapper; zero-dependency Go idiom |

**Do not double-stack per-host breakers:** if Envoy/Istio already runs `outlier_detection` per endpoint, do not add another per-host breaker inside application code.

### The Shopify Semian calibration lesson (2020)

In Shopify's [*Your Circuit Breaker is Misconfigured*](https://shopify.engineering/circuit-breaker-misconfigured), a Rails worker with 2 threads talking to 42 Redis instances configured `error_timeout: 2 s` and `half_open_resource_timeout: 250 ms` (matching the normal call timeout). When all 42 instances degraded simultaneously, probe wait time pushed required worker utilization to **263%**—impossible on a 100%-bounded worker, locking the service in oscillation.

Two changes resolved it:
1. Lower `half_open_resource_timeout` from `250 ms` to **`50 ms`** (healthy Redis p99, not user SLA).
2. Raise `error_timeout` (OPEN cooldown) from `2 s` to **`30 s`**.

Required overhead dropped from **263% to 4%**. Add random jitter to OPEN cooldown across fleets so instances do not enter `HALF_OPEN` simultaneously.

### Error classification matters

Count infrastructure faults (`5xx`, connect failure, timeout). Exclude caller mistakes (`4xx`), business-domain exceptions (`NotFound`), and downstream `CallNotPermittedException` rejections unless explicitly modeled—otherwise one buggy client trips the breaker for every caller.

### Adaptive throttling vs hard circuit breakers

Marc Brooker's [*Will circuit breakers solve my problems?*](https://brooker.co.za/blog/2022/02/16/circuit-breakers.html) identifies a structural flaw: a global breaker turns a **partial failure** on a sharded or cell-based service into a **total failure**. With 3 shards and 1 down (~33% error rate), a 50% breaker never opens; lower the threshold to 25% and it drops the healthy 67%.

Two modern alternatives avoid binary modal behavior:

1. **Google SRE client-side adaptive throttling** ([*Handling Overload*](https://sre.google/sre-book/handling-overload/)): each client tracks `requests` (attempted) and `accepts` (backend-accepted) over a rolling **2-minute window**. Once `requests` exceeds `K × accepts` (commonly **`K = 2`**), the client probabilistically drops excess calls locally via `max(0, (requests - K × accepts) / (requests + 1))`. Unlike a hard breaker, traffic smoothly ramps down and up as `accepts` changes.
2. **Adaptive concurrency control** ([Netflix `concurrency-limits`](https://github.com/Netflix/concurrency-limits)): infers queue depth from RTT inflation (`VegasLimit`, `Gradient2Limit`, `AIMDLimit`) instead of static percentage thresholds.

Use hard breakers for non-sharded external APIs (payment gateway, legacy ERP) or specifically to gate the **retry path** while letting first-attempt traffic flow ([Brooker, 2022](https://brooker.co.za/blog/2022/02/28/retries.html)).

## Bulkheads and blast-radius isolation

A circuit breaker stops calling an unhealthy dependency; a **bulkhead** caps how many concurrent calls can hold resources while that dependency is slowing down—before the breaker even opens.

### Thread-pool vs semaphore isolation

| Dimension | Thread-pool bulkhead | Semaphore bulkhead |
| :--- | :--- | :--- |
| **Execution thread** | Dedicated pool per dependency | Caller's thread |
| **Timeout enforcement** | Hard caller release (`Future.get(timeout)`) | Cooperative only; hangs if client ignores interrupts |
| **Latency overhead** | Netflix's historical Hystrix figures: `0 ms` (p50), `~3 ms` (p90), `~9 ms` (p99); depends on workload and runtime | Sub-millisecond (atomic counter) |
| **Memory cost** | `O(pools × pool_size)` threads + context switches | Negligible |
| **[Resilience4j Bulkhead](https://resilience4j.readme.io/docs/bulkhead) defaults** | `maxThreadPoolSize = cores`, `coreThreadPoolSize = cores - 1`, `queueCapacity = 100`, `keepAliveDuration = 20 ms` | `maxConcurrentCalls = 25`, `maxWaitDuration = 0 ms` |
| **Best fit** | Unreliable remote network I/O | Fast in-memory caches or non-blocking async I/O |

### Connection-pool partitioning and per-tenant fairness

The most frequent production bulkhead failure is mis-sized database pools across scaled-out pods:

```text
App replicas:                    20
Per-replica Postgres pool size:  25
Total worst-case connections:    500
Postgres max_connections:        200  → exhaustion under traffic surge
```

Size pools against **dependency capacity**, not replica expectations. Place a multiplexer (e.g., PgBouncer) in front of Postgres, and split critical read/write pools from batch or analytics jobs so one long query cannot starve checkout.

For **noisy-neighbor fairness**, partition capacity across **per-tenant quotas**, **cells** (full-stack isolation per customer subset per [AWS Well-Architected](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/what-is-a-cell-based-architecture.html)), or **shuffle sharding** ([AWS Builders' Library](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/)): assigning each customer `k` random workers from a pool of `W` produces `C(W, k)` combinations (`W = 8, k = 2` → 28; `W = 100, k = 4` → 3.92M). Route 53 assigns 4 of 2,048 virtual nameservers per hosted zone.

### Zone capacity trade-off

To survive losing 1 of 3 availability zones at a peak of `1,000 req/s`:

- **Option A, just enough:** provision `500 req/s` per zone (`1,500 req/s` total). Losing a zone leaves exactly `1,000 req/s`, with no headroom, so any burst has to be shed ([AWS Builders' Library on load shedding](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/)).
- **Option B, comfortable:** provision `1,000 req/s` per zone (`3,000 req/s` total, three times peak). Losing a zone leaves `2,000 req/s`, twice the steady peak.

## Graceful degradation and fallbacks

| Strategy | Behavior | Fit | Risk |
| :--- | :--- | :--- | :--- |
| **Fail fast (`503`)** | Return explicit error immediately | Payments, account balances, auth | Honest UX; zero hidden corruption |
| **Cache fallback** | Serve stale cached payload | Product catalog metadata | Cache must live in a disjoint failure domain |
| **Degraded mode** | Return partial result (e.g., skip personalization) | Search/home rows | Requires explicit UI state and load testing |
| **Static default** | Hard-coded safe baseline (e.g., top-10 regional list) | Recommendations | Can drift stale or confuse users if unnoticed |
| **Fail silent** | Return empty and continue | Non-critical telemetry | Masks silent data loss without alerts |

Jacob Gabrielson's AWS Builders' Library article [*Avoiding fallback in distributed systems*](https://aws.amazon.com/builders-library/avoiding-fallback-in-distributed-systems/) "covers fallback strategies and why we almost never use them at Amazon". The reasons: fallback paths run rarely, get less testing than the primary path, can hide incidents from alerting, and often share dependencies or load triggers with the thing that just failed.

**Two hard rules for fallbacks:**
1. **Disjoint failure domain:** if the fallback hits the same cluster, pool, DNS zone, or control plane as the primary, drop it and fail fast.
2. **Always observable and exercised:** emit `fallback_invocations_total{service, reason}` on every fallback branch, never count fallback responses as primary successes, and run periodic fault injection to confirm the fallback survives peak load.

## Composition order and Northloom hop decisions

Order is mechanical, not cosmetic:

```mermaid
flowchart LR
    C["Caller"] --> B["Bulkhead"] --> CB["Circuit breaker"] --> R["Retry, budget, jitter"] --> T["Per-attempt timeout"] --> D["Dependency"]
```

- **Bulkhead outermost** prevents slow requests from draining shared caller threads before the breaker trips. The price is that a slot stays held during backoff sleeps, so size for that.
- **Circuit breaker wraps retries** so one failed retry chain records **one** dependency outcome, and an `OPEN` breaker stops retries immediately rather than letting the retry loop hammer a dead endpoint.
- **Per-attempt timeout innermost** bounds every individual attempt while remaining inside the propagated parent deadline.

Check what your framework does by default. The Resilience4j Spring annotations nest the other way round, [`Retry(CircuitBreaker(RateLimiter(TimeLimiter(Bulkhead(call)))))`](https://resilience4j.readme.io/docs/getting-started-3), so every attempt is recorded by the breaker unless you change the aspect order.

### Northloom hop policy matrix

*All timeout, retry-count, breaker-threshold, and bulkhead-size values below are illustrative `ASSUMPTION:` design-frame targets to calibrate via shadow metrics before enforcement.*

| Hop / path | Timeout & deadline | Retry policy | Breaker / throttling | Bulkhead | Fallback |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Checkout → Payment API** (`1,000/min` peak) | Connect `500 ms`, read `2 s`, total propagated deadline `4 s` | **1–2 retries** on transient `5xx`/reset **only with `Idempotency-Key`**; 10% budget; full jitter | Hard per-dependency breaker (`minCalls=20`, `fail=50%`, `wait=30s`, short half-open timeout) | Dedicated pool (`maxConcurrentCalls=40`, `ASSUMPTION:`) | **Fail fast (`503`)** — never fake or cache payment results |
| **Product page → Recommendations** (`100,000/min` peak) | Connect `150 ms`, total `250 ms` | **0 retries** (or 1 hedge at p95 if idempotent read) | Adaptive concurrency / Envoy outlier detection; fast shed under overload | Separate pool (`maxConcurrentCalls=60`, `ASSUMPTION:`) | Disjoint local static/popular list + `fallback_invocations_total` |
| **Checkout → Pricing / Tax** (`1,000/min` peak) | Connect `200 ms`, read `500 ms`, total `1.2 s` | Max 2 retries, full jitter, single layer, 10% budget | Per-host outlier detection + breaker on retry path | Dedicated semaphore / pool | Fail fast (never charge unverified prices) |
| **Order → Email / Analytics** (async queue) | Per-attempt `5 s` | Async queue consumer with exponential backoff + jitter + DLQ | Consumer pause / rate limit on `429` | Separate worker pool from HTTP serving | Dead-letter queue for replay; zero impact on checkout |

**Rejected alternatives:**
- **Retries at gateway + BFF + service mesh simultaneously:** rejected due to `(1 + r)^h` blow-up.
- **Global circuit breaker on sharded product catalog cluster:** rejected because one bad shard produces ~10–33% errors; switch to Envoy `outlier_detection` per host.
- **What would change the call:** if the payment provider honoured idempotency keys and answered within 250 ms at p99, the read timeout could come down. Hedging a charge would still need a guarantee that two concurrent requests with one key can never both capture, and an API that rejects the concurrent duplicate makes the hedge pointless.

## Failure modes, rollout, rollback, and day-2 observability

### Five failure modes of resilience controls themselves

| Failure mode | Mechanism | Mitigation |
| :--- | :--- | :--- |
| **Synchronized retry storms** | Deterministic backoff or unjittered `Retry-After` aligns failing clients | Full jitter everywhere, including on top of `Retry-After`; jittered OPEN cooldowns |
| **Retry at every layer** | Gateway, mesh, and SDK each retry 3× → `4^3 = 64×` leaf amplification | Single-layer retry ownership + explicit "overloaded; don't retry" header/status + 10% retry budget |
| **Mis-tuned breaker flapping** | Threshold near baseline noise, low `minimumNumberOfCalls`, or long half-open timeout (Shopify 263% trap) | Set half-open timeout to healthy `p99`, require `≥ 2` probes, alert on state-transition rate |
| **Shared pool exhaustion** | One slow non-critical endpoint consumes all threads/DB connections | Dedicated per-dependency bulkheads sized to downstream capacity, plus PgBouncer |
| **Untested or same-fate fallbacks** | Fallback shares DB/DNS with primary or fails under peak traffic because it never ran | Disjoint dependency graph, regular chaos tests (`FORCED_OPEN`), dedicated fallback counter |

### Phased rollout and rollback

| Phase | Scope | Go / no-go gate | Rollback procedure |
| :--- | :--- | :--- | :--- |
| **1. Deadlines & visibility** | Set explicit connect/read/total timeouts and propagate remaining deadline; ship metrics only (`METRICS_ONLY` mode) | Zero unexpected deadline cancellations on healthy p99.9 | Config revert to previous timeout ceiling; no schema impact |
| **2. Budgeted single-layer retries** | Remove duplicate retries from inner hops; enforce full jitter + 10% budget | Retry ratio `< 10%`; no increase in leaf request spikes during canary faults | Feature-flag retry layer back to bounded `maxRetries=0` on failing routes |
| **3. Bulkheads & breakers** | Enable dedicated bulkheads; flip breakers/outlier detection from `METRICS_ONLY` to active | Verified `FORCED_OPEN` chaos drill; checkout isolated from recommendation stall | Toggle breakers to `DISABLED` / `METRICS_ONLY` via config push (never `FORCED_OPEN`, which rejects every call) |
| **4. Game-day validation** | Periodic latency injection, partial-shard error injection, and fallback load tests | Checkout error rate stays within SLO during recommendation outage | Abort criteria stop fault injection automatically |

### Day-2 observability metrics and alerting

| Metric | Type | Alert trigger (ASSUMPTION:) |
| :--- | :--- | :--- |
| `http_retry_attempts_total` / total requests | Counter ratio | Sustained retry ratio `> 10%` or climbing without recovery |
| `circuit_breaker_state` | Gauge (`0/1/2`) | `OPEN` for `≥ 2 min` on critical path |
| `circuit_breaker_transitions_total` | Counter | `≥ 3` `CLOSED → OPEN` transitions in `5 min` (**flapping** alert) |
| `bulkhead_rejected_total` / `queue_wait_ms` | Counter / Histogram | Rising rejections or queue wait breaching p99 budget |
| `fallback_invocations_total{reason}` | Counter | Any sustained non-zero rate on non-optional paths |
| `observer_divergence_flag` | Gauge | Probe passes while real traffic error rate or p99 breaches threshold |

```text
Alert: payments-gateway circuit breaker flapping
Transitions: 4 CLOSED → OPEN in 5m (threshold: 3)
Window: 100 calls | Failure rate: 54% (threshold: 50%) | Slow-call rate: 62%
Action: inspect payments-gateway p99/error split, check half-open timeout vs healthy p99, verify retry budget < 10%
```

## References

**Standards and specifications**
- IETF. [RFC 9110 — HTTP Semantics, §10.2.3 `Retry-After`](https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3).
- IETF. [`draft-ietf-httpapi-idempotency-key-header`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) (Internet-Draft).
- gRPC. [gRFC A6 — Client Retries and Hedging](https://github.com/grpc/proposal/blob/master/A6-client-retries.md).

**Primary documentation and engineering guides**
- Brooker, M. / AWS Builders' Library. [Timeouts, retries, and backoff with jitter](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/).
- Brooker, M. (2015). [Exponential Backoff And Jitter](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) — AWS Architecture Blog.
- Gabrielson, J. / AWS Builders' Library. [Avoiding fallback in distributed systems](https://aws.amazon.com/builders-library/avoiding-fallback-in-distributed-systems/).
- Yanacek, D. / AWS Builders' Library. [Using load shedding to avoid overload](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/). MacCárthaigh, C. [Workload isolation using shuffle sharding](https://aws.amazon.com/builders-library/workload-isolation-using-shuffle-sharding/).
- AWS. [SDK retry behavior](https://docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html) and [Cell-Based Architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/what-is-a-cell-based-architecture.html).
- Google SRE Book. [Handling Overload (Ch. 21)](https://sre.google/sre-book/handling-overload/) and [Addressing Cascading Failures (Ch. 22)](https://sre.google/sre-book/addressing-cascading-failures/).
- Envoy Proxy. [`circuit_breaker.proto`](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/cluster/v3/circuit_breaker.proto) and [`outlier_detection.proto`](https://www.envoyproxy.io/docs/envoy/latest/api-v3/config/cluster/v3/outlier_detection.proto).
- Resilience4j. [CircuitBreaker](https://resilience4j.readme.io/docs/circuitbreaker) and [Bulkhead](https://resilience4j.readme.io/docs/bulkhead).
- gRPC. [Deadlines](https://grpc.io/docs/guides/deadlines/), [Request Hedging](https://grpc.io/docs/guides/request-hedging/) and [status codes](https://github.com/grpc/grpc/blob/master/doc/statuscodes.md).
- Kubernetes. [Configure Liveness, Readiness and Startup Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/).
- Polly. [Circuit breaker strategy](https://www.pollydocs.org/strategies/circuit-breaker.html); Sony. [`gobreaker`](https://github.com/sony/gobreaker); Netflix. [Hystrix](https://github.com/Netflix/Hystrix) (maintenance mode Nov 2018) and [`concurrency-limits`](https://github.com/Netflix/concurrency-limits).

**Papers and books**
- Huang, P. et al. (2017). [Gray Failure: The Achilles' Heel of Cloud-Scale Systems](https://www.microsoft.com/en-us/research/publication/gray-failure-achilles-heel-cloud-scale-systems/) (HotOS '17).
- Dean, J., & Barroso, L. A. (2013). [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) — Communications of the ACM, 56(2), 74–80.
- Nygard, M. *Release It! Design and Deploy Production-Ready Software* (Pragmatic Bookshelf, 2nd ed. 2018).

**Incident postmortems and practitioner analyses**
- Brooker, M. (2021). [Metastability and Distributed Systems](https://brooker.co.za/blog/2021/05/24/metastable.html).
- Brooker, M. (2022). [Will circuit breakers solve my problems?](https://brooker.co.za/blog/2022/02/16/circuit-breakers.html) and [Fixing retries with token buckets and circuit breakers](https://brooker.co.za/blog/2022/02/28/retries.html).
- Shopify Engineering (2020). [Your Circuit Breaker is Misconfigured](https://shopify.engineering/circuit-breaker-misconfigured).
- Meta Engineering (Oct 2021). [More details about the October 4 outage](https://engineering.fb.com/2021/10/05/networking-traffic/outage-details/).
- Cloudflare (Jul 2019). [Details of the Cloudflare outage on July 2, 2019](https://blog.cloudflare.com/details-of-the-cloudflare-outage-on-july-2-2019/).
- AWS (Feb 2017). [Summary of the Amazon S3 Service Disruption](https://aws.amazon.com/message/41926/).
- AWS (Oct 2025). [Summary of the Amazon DynamoDB Service Disruption](https://aws.amazon.com/message/101925/).
- Discord (Mar 2017). [Connectivity incident (`dj3l6lw926kl`)](https://discordstatus.com/incidents/dj3l6lw926kl); Twilio (Jul 2013). [Billing Incident Post-Mortem](https://www.twilio.com/en-us/blog/company/communications/billing-incident-post-mortem-breakdown-analysis-and-root-cause-html).
