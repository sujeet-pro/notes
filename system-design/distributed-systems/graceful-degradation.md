---
title: Graceful Degradation
description: "Designing distributed systems to maintain partial functionality under failure through degradation hierarchies, circuit breakers, bulkheads, load shedding, and coordinated recovery — with explicit trade-offs between availability and correctness."
date: 2026-08-15
lastVerified: 2027-01-02
tags: [reliability, "distributed-systems", "system-design", patterns, architecture]
---
# Graceful Degradation

Graceful degradation is the discipline of keeping a system serving *something useful* when components fail, instead of returning a hard error to every caller. A degraded response for everyone almost always beats errors for most, provided the degradation is *deliberate*, *bounded* and *observable*. This note covers the degradation ladder, then the five patterns that implement it (circuit breakers, load shedding, bulkheads, timeouts with retries, fallback chains), production examples, and how to keep rarely-used paths alive. The internals of breakers, retry budgets and bulkheads, including their own failure modes, are in [Failure modes: timeouts, retries, circuit breakers, and bulkheads](failure-modes-and-resilience.md).

(Frontend developers use "graceful degradation" for something else: build the rich experience first, then make sure older browsers still get something usable, the mirror image of progressive enhancement. [^keith-pe] This note means the systems sense.)

## Mental model

Graceful degradation turns *hard* dependencies into *soft* dependencies through an ordered hierarchy of fallback behaviors. Four ideas carry most of the weight:

1. **Degradation hierarchy.** The system has named, ordered states between "fully healthy" and "completely down", each trading capability for availability. Operators and users know what each state looks like.
2. **Failure isolation.** Circuit breakers, bulkheads and aggressive timeouts contain a failing component so it cannot pull the rest of the request graph down with it. Michael Nygard's *Release It!* introduced much of this vocabulary. [^releaseit]
3. **Load management.** Admission control and load shedding reject excess work *early* so admitted requests still meet their latency target. [^sre-overload]
4. **Recovery coordination.** Exponential backoff with jitter, retry budgets and staggered restarts stop a recovering system from being flattened again by clients that all wake up at once. [^aws-jitter]

The tension underneath is **availability against correctness**. Aggressive fallbacks improve uptime but may serve stale or incomplete data. Conservative ones preserve correctness but invite cascades. Systems usually lean towards availability, with explicit objectives that bound how stale "stale" may be.

## Why naive approaches fail

Three patterns recur in postmortems of cascading outages:

**Fail-fast on every dependency.** Returning an error the moment any downstream call fails is honest, but the failure propagates upstream. A single slow database query becomes thousands of error responses, each one a blocked connection in the next service up.

**Unbounded retries.** Retrying until success looks resilient until you do the math. A service handling 10k req/s that fails for 10 seconds sees 100k failed requests; with naive 3-attempt retries that is up to 200k extra requests (3× load) during the outage and the recovery window — almost guaranteed to keep the dependency saturated. Microsoft's Azure architecture guidance catalogs this as the "retry storm" antipattern. [^azure-retry-storm]

**Generous timeouts.** A 30-second timeout that "lets things recover" exhausts thread and connection pools when the dependency does slow down. A service with 100 worker threads and a 30-second timeout can serve ~3.3 req/s during a slowdown — a 300× capacity reduction relative to a 100 ms target (1,000 req/s).

The escape from these patterns is not "try harder" — it is to make degradation a first-class state with its own monitoring and trade-offs.

## The degradation hierarchy

Graceful degradation works by defining an ordered list of fallback behaviors, activated as failures accumulate. Google's SRE books describe serving degraded results: cheaper to compute and explicitly less complete than the steady-state response. [^sre-cascading]

| Level | State       | Behavior                                                  | Trade-off                       |
| ----: | ----------- | --------------------------------------------------------- | ------------------------------- |
|     0 | Healthy     | Full functionality, real-time data                        | None                            |
|     1 | Degraded    | Serve cached or stale data                                | Staleness vs. availability      |
|     2 | Limited     | Disable non-critical features (recommendations, search)   | Functionality vs. stability     |
|     3 | Minimal     | Read-only mode; reject writes                             | Writes lost vs. reads preserved |
|     4 | Static      | Return default / cached responses; no personalization     | Personalization vs. uptime      |
|     5 | Unavailable | Return a clear error with `Retry-After`                   | Total failure                   |

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    L0["L0 Healthy<br/>full functionality, real-time data"]
    L1["L1 Degraded<br/>cached / stale data"]
    L2["L2 Limited<br/>non-critical features off"]
    L3["L3 Minimal<br/>read-only, writes rejected"]
    L4["L4 Static<br/>defaults, no personalization"]
    L5["L5 Unavailable<br/>error + Retry-After"]

    L0 -- "rising errors / latency" --> L1
    L1 -- "feature SLO breached" --> L2
    L2 -- "write path failing" --> L3
    L3 -- "primary stores unreachable" --> L4
    L4 -- "all fallbacks exhausted" --> L5

    L1 -. "dependency healthy" .-> L0
    L2 -. "feature SLO restored" .-> L1
    L3 -. "writes accepted" .-> L2
    L4 -. "personalization back" .-> L3
    L5 -. "any path returns" .-> L4
```

*Degradation ladder: each step trades capability for availability; recovery edges go back up explicitly, never silently.*

Three invariants make the hierarchy actually work in production:

1. **Ordered, not necessarily sequential.** A write-path failure can jump straight to read-only. What should never happen is a jump to "unavailable" while a cheaper level could still serve.
2. **Bounded blast radius.** A single component failure affects only the features that depend on it; unrelated functionality keeps working. This is what the cell, pod, and bulkhead patterns enforce structurally.
3. **Explicit recovery.** Systems do not silently re-promote themselves to "healthy" — circuit breakers probe with a small fraction of traffic, and full restoration may be human-gated for high-blast-radius systems.

### Failure modes the hierarchy must handle

| Failure              | Mechanism                                                       | Mitigation                                            |
| -------------------- | --------------------------------------------------------------- | ----------------------------------------------------- |
| Cascade failure      | One failure propagates up the dependency graph                  | Circuit breakers, timeouts, bulkheads                 |
| Retry storm          | Failed requests amplified by retry attempts                     | Exponential backoff + jitter, retry budgets           |
| Thundering herd      | Synchronous reconnect after recovery overwhelms the dependency  | Staggered recovery, jitter on the *first* request too |
| Stale data served    | Users act on outdated information                               | TTLs on cached fallbacks, "as of" UI indicators       |
| Split-brain state    | Different replicas in different degradation states              | Centralized health checks, shared degradation signal  |

## Pattern 1: Circuit breaker

**Choose this when** dependencies have distinct, repeated failure modes (timeout, error, slow), you need automatic recovery detection, and you can tolerate failing fast for a window. The pattern was named by Michael Nygard in *Release It!* [^releaseit] and popularized at scale by Netflix Hystrix [^hystrix-blog].

A circuit breaker monitors call results and *trips* — fails subsequent calls immediately — when failure rate exceeds a threshold over a sliding window. This buys the dependency time to recover without continued load.

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: Failure threshold exceeded
    Open --> HalfOpen: Wait duration elapsed
    HalfOpen --> Closed: Test calls succeed
    HalfOpen --> Open: Test calls fail
```

*Circuit breaker state machine: Closed (normal), Open (fail fast), Half-Open (test for recovery).*

- **Closed** — normal operation. Requests pass through; the breaker tracks failures.
- **Open** — failure threshold exceeded. Requests fail immediately without calling the dependency, returning either a fallback or an error.
- **Half-Open** — the configured wait elapsed. A small number of probe requests are admitted; success transitions to Closed, failure returns to Open.

### Reference implementation

```typescript title="circuit-breaker.ts"
type CircuitState = "closed" | "open" | "half-open"

interface CircuitBreakerConfig {
  failureThreshold: number // consecutive failures before opening (e.g., 5)
  successThreshold: number // successful probes needed to close (e.g., 2)
  timeout: number // time spent in the open state, ms (e.g., 30000)
}

class CircuitOpenError extends Error {}

class CircuitBreaker {
  private state: CircuitState = "closed"
  private failures = 0
  private successes = 0
  private probes = 0 // probe calls in flight while half-open
  private lastFailureTime = 0

  constructor(private readonly config: CircuitBreakerConfig) {}

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.state === "open") {
      if (Date.now() - this.lastFailureTime <= this.config.timeout) {
        throw new CircuitOpenError("Circuit is open")
      }
      this.state = "half-open"
      this.successes = 0
    }

    // Without a cap, every waiting caller becomes a "probe" at once.
    const isProbe = this.state === "half-open"
    if (isProbe) {
      if (this.probes >= this.config.successThreshold) {
        throw new CircuitOpenError("Probe limit reached")
      }
      this.probes++
    }

    try {
      const result = await fn()
      this.onSuccess()
      return result
    } catch (error) {
      this.onFailure()
      throw error
    } finally {
      if (isProbe) this.probes--
    }
  }

  private onSuccess(): void {
    this.failures = 0
    if (this.state === "half-open") {
      this.successes++
      if (this.successes >= this.config.successThreshold) {
        this.state = "closed"
      }
    }
  }

  private onFailure(): void {
    this.failures++
    this.lastFailureTime = Date.now()
    // Any failed probe reopens the circuit.
    if (this.state === "half-open" || this.failures >= this.config.failureThreshold) {
      this.state = "open"
    }
  }
}
```

This sketch counts consecutive failures to stay short. Production libraries use a sliding window and a failure *rate*, plus slow-call detection. One more trap: a single global breaker in front of a sharded service turns one bad shard into a full outage, so break per shard or per host. [Failure modes](failure-modes-and-resilience.md#circuit-breakers-and-adaptive-throttling) covers both.

### Production configuration

Starting points for a low-to-moderate-traffic dependency. They are deliberately tighter than the Resilience4j defaults (window 100, minimum 100 calls, 60 s open, 10 half-open probes) [^r4j-cb]:

| Parameter                               | Typical value | Why                                              |
| --------------------------------------- | ------------- | ------------------------------------------------ |
| `failureRateThreshold`                  | 50%           | Trip when half of recorded calls fail            |
| `slidingWindowSize`                     | 10–20 calls   | Enough samples for statistical significance      |
| `minimumNumberOfCalls`                  | 5–10          | Avoid tripping on the first few failures         |
| `waitDurationInOpenState`               | 10–30 s       | Give the dependency time to actually recover     |
| `permittedNumberOfCallsInHalfOpenState` | 2–3           | Enough probes to confirm recovery, few to harm   |

> [!IMPORTANT]
> The combination `failureThreshold=2` + `successThreshold=1` is the classic thrashing config: the breaker trips on two failures, closes on the next success, trips again immediately. Use `minimumNumberOfCalls ≥ 5`, a sliding *rate* (not raw count), and `permittedNumberOfCallsInHalfOpenState ≥ 2` to avoid this.

### Hystrix, Resilience4j and adaptive limits

The Hystrix operations wiki (last revised 2015) reported "10+ billion thread-isolated and 200+ billion semaphore-isolated command executions per day" across 100+ command types and 40+ thread pools at Netflix [^hystrix-ops]. Hystrix entered maintenance mode in November 2018; Netflix recommends [Resilience4j](https://github.com/resilience4j/resilience4j) for new projects [^hystrix-readme]. Resilience4j replaces Hystrix's command-object, thread-pool-centric model with functional decorators that can be composed (`Decorators.ofSupplier(s).withCircuitBreaker(cb).withRateLimiter(rl).withRetry(retry)`) and ship with first-class metrics integration:

```java title="Resilience4jExample.java"
import io.github.resilience4j.circuitbreaker.CircuitBreaker;
import io.github.resilience4j.circuitbreaker.CircuitBreakerConfig;
import io.vavr.control.Try;

import java.time.Duration;
import java.util.function.Supplier;

CircuitBreakerConfig config = CircuitBreakerConfig.custom()
    .failureRateThreshold(50)
    .waitDurationInOpenState(Duration.ofSeconds(10))
    .slidingWindowSize(10)
    .minimumNumberOfCalls(5)
    .permittedNumberOfCallsInHalfOpenState(3)
    .build();

CircuitBreaker circuitBreaker = CircuitBreaker.of("userService", config);

Supplier<User> decoratedSupplier = CircuitBreaker
    .decorateSupplier(circuitBreaker, () -> userService.getUser(userId));

Try<User> result = Try.ofSupplier(decoratedSupplier)
    .recover(throwable -> getCachedUser(userId));
```

Beyond Resilience4j, Netflix has progressively shifted toward [adaptive concurrency limits](https://netflixtechblog.com/performance-under-load-3e6fa9a60581) — measuring tail latency and dynamically adjusting in-flight request limits — which are a closer cousin of load shedding than of the binary trip-state circuit breaker.

### Trade-offs vs. simpler patterns

| Aspect             | Circuit breaker                 | Timeout only      | Retry only           |
| ------------------ | ------------------------------- | ----------------- | -------------------- |
| Failure detection  | Automatic via threshold         | Per-request       | None                 |
| Recovery detection | Automatic via half-open probe   | Manual            | None                 |
| Overhead           | State per dependency            | Minimal           | Minimal              |
| Configuration      | Multiple parameters             | Single timeout    | Retry count, backoff |
| Best for           | Repeatedly unstable dependency  | Single slow call  | Transient failure    |

## Pattern 2: Load shedding

**Choose this when** the system periodically receives more traffic than it can serve, some requests are more important than others, and you control the server-side admission logic.

Load shedding rejects excess requests *before* they consume CPU, memory, or downstream connections. The AWS Builders' Library article on the pattern (by David Yanacek) frames the goal as not wasting work in overload — throwing away requests that have already lost their TTL, preferring to fail closer to the front door than at the back end. [^aws-shed] Without shedding, the typical metastable pattern is: latency rises → clients time out and retry → effective load increases → latency rises further → throughput collapses to ~0 even though CPU is "only" at saturation.

> [!NOTE]
> Marc Brooker's *Good performance for bad days* argues the measurement side of the same point: know where each component saturates and how it behaves beyond that point, because overload pushes systems into regimes they are not used to handling. [^brooker-icpe]

### Server-side admission control

```typescript title="load-shedder.ts"
import { Request, Response, NextFunction } from "express"

interface LoadShedderConfig {
  maxConcurrent: number
  priorityHeader: string
}

class LoadShedder {
  private currentRequests = 0

  constructor(private readonly config: LoadShedderConfig) {}

  middleware = (req: Request, res: Response, next: NextFunction) => {
    const priority = this.getPriority(req)
    const capacity = this.getAvailableCapacity()

    const threshold = priority === "high" ? 0 : 0.3

    if (capacity <= threshold) {
      res.status(503).header("Retry-After", "5").send("Service overloaded")
      return
    }

    this.currentRequests++
    res.on("close", () => this.currentRequests--) // also fires when the client aborts
    next()
  }

  private getPriority(req: Request): "high" | "low" {
    if (req.path.includes("/checkout") || req.path.includes("/payment")) {
      return "high"
    }
    return (req.headers[this.config.priorityHeader] as "high" | "low") ?? "low"
  }

  private getAvailableCapacity(): number {
    return 1 - this.currentRequests / this.config.maxConcurrent
  }
}
```

The sketch trusts the priority header, so any caller can claim to be "high". In production, set or strip that header at the edge.

### Priority tiers and criticality classes

Random shedding sheds the wrong half of the traffic. Tag requests with a priority at the edge and shed the lowest tier first.

The Google SRE Book describes four **criticality classes** built into Google's RPC stack and propagates them downstream automatically — so a CRITICAL request that fans out to ten dependencies fans out as ten CRITICAL requests, not ten unlabelled ones. A backend rejects requests of class `N` only after it is already rejecting *all* classes below `N`. [^sre-overload]

| Class             | Examples (illustrative)                   | Provisioning                                              | Shed order            |
| ----------------- | ----------------------------------------- | --------------------------------------------------------- | --------------------- |
| `CRITICAL_PLUS`   | Auth, payments, health checks             | Provision for full traffic, including spikes              | Last (never under steady load) |
| `CRITICAL`        | User-facing reads, checkout flow          | Provision for full traffic                                | Only after SHEDDABLE classes are gone |
| `SHEDDABLE_PLUS`  | Batch jobs (Google's default), recommendations | Partial unavailability tolerated for minutes              | Second                |
| `SHEDDABLE`       | Prefetch, best-effort analytics           | Frequent partial loss expected; full outages tolerated    | First                 |

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge ["Edge: tag at ingress, propagate over RPC"]
        Tag["Auth + route + intent<br/>↓<br/>criticality header"]
    end

    subgraph Classes ["Criticality classes (Google SRE convention)"]
        CP["CRITICAL_PLUS<br/>auth, payments, health checks<br/>shed last; never under steady load"]
        C["CRITICAL<br/>user-facing reads, checkout flow<br/>provisioned for full traffic"]
        SP["SHEDDABLE_PLUS<br/>batch jobs, recommendations<br/>partial unavailability tolerated"]
        S["SHEDDABLE<br/>prefetch, best-effort analytics<br/>frequent partial loss expected"]
    end

    subgraph Shedder ["Per-task admission control"]
        Util["Local utilization<br/>(executor load avg / inflight)"]
        Order["Reject lowest class first<br/>only shed class N if all<br/>classes &lt; N already shed"]
    end

    Tag --> CP
    Tag --> C
    Tag --> SP
    Tag --> S

    CP --> Order
    C --> Order
    SP --> Order
    S --> Order

    Util --> Order
```

*Traffic-class hierarchy: tag at ingress, propagate over RPC, shed lowest class first.*

Netflix applies the same principle inside a single service. Their *Service-Level Prioritized Load Shedding* in PlayAPI uses the [Netflix/concurrency-limits](https://github.com/Netflix/concurrency-limits) library to assign user-initiated playback requests a higher class than pre-fetch requests, so a single API can shed the cheap traffic without sharding into separate clusters. [^netflix-prioritized]

### Adaptive concurrency limits

Static rate limits drift out of date the moment a node's CPU mix, JVM behavior, or downstream latency changes. Netflix's [concurrency-limits](https://github.com/Netflix/concurrency-limits) library and Envoy's `adaptive_concurrency` HTTP filter both treat a server's **inflight** count as a TCP-style congestion window: probe upward when latency is steady, back off when sampled latency exceeds `minRTT` by more than a margin. [^netflix-acl] [^envoy-acl]

The math is Little's Law. In steady state, `L = λW`: the number of requests in the system equals arrival rate times time in the system. If `W_min` is the latency with no contention and you observe `W_sample` now, the queue depth is roughly `L × (1 - W_min / W_sample)`. When that estimate exceeds a small threshold the controller shrinks the limit; while it stays small the limit grows. The result is a per-instance ceiling that tracks the real bottleneck instead of somebody's last guess.

> [!TIP]
> Adaptive concurrency is a load-shedding *primitive*, not a circuit breaker. It does not need a "tripped" state — it simply refuses new admissions once inflight ≥ limit, returning 503. Pair it with criticality-aware admission so the cap is spent on the highest-class traffic.

### Decision tree: what to do with the request

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Req["Incoming request"] --> Cap{"Headroom &gt; class threshold?"}

    Cap -- "Yes" --> Adm["Admit"]
    Cap -- "No" --> Crit{"Class = CRITICAL_PLUS?"}

    Crit -- "Yes" --> Adm
    Crit -- "No" --> Dead{"Deadline expired<br/>or near expiry?"}

    Dead -- "Yes" --> Drop["Drop fast<br/>(don't waste work)"]
    Dead -- "No" --> Coal{"Coalescable<br/>(GET, idempotent key)?"}

    Coal -- "Yes" --> Single["Attach to in-flight singleflight"]
    Coal -- "No" --> Q{"Queue under maxQueue<br/>and est. wait &lt; deadline?"}

    Q -- "Yes" --> Enq["Enqueue with deadline"]
    Q -- "No" --> Shed["503 + Retry-After<br/>+ jittered hint"]

    Adm --> Done["Serve"]
    Single --> Done
    Enq --> Done
```

*Load-shedding decision tree: by class, deadline, coalescability, and queue headroom.*

Two non-obvious rules:

- **Drop fast on expired deadlines.** A request whose client has already given up is pure waste — Yanacek's AWS Builders' Library article recommends a per-request time-to-live so servers can throw away doomed requests cheaply. [^aws-shed] Reject before any I/O.
- **Coalesce duplicates.** If a hundred clients request the same key, run one query and fan out the result. Discord's Rust data services do exactly this in front of ScyllaDB; Go's `golang.org/x/sync/singleflight` is the canonical reference implementation. Request coalescing converts a thundering herd of N reads into one. [^discord-data] [^go-singleflight]

### Trade-offs

| Aspect                | Load shedding              | No shedding                |
| --------------------- | -------------------------- | -------------------------- |
| Latency under load    | Stable for admitted        | Degrades for everyone      |
| Throughput under load | Maintained at capacity     | Collapses                  |
| User experience       | Some users see 503         | All users see slow         |
| Implementation        | Needs priority scheme      | Simpler                    |
| Capacity planning     | Less headroom required     | Need spike headroom        |

## Pattern 3: Bulkheads

**Choose this when** multiple independent workloads share resources, one workload's failure must not affect others, and you can pay the cost of duplicating capacity.

Named for ship compartments that prevent a hull breach from sinking the entire vessel, bulkheads isolate failures to the affected component. They show up at four levels of granularity:

| Level             | Isolation unit                       | Use case                       |
| ----------------- | ------------------------------------ | ------------------------------ |
| Thread pools      | Per-dependency thread pool           | Different latency profiles     |
| Connection pools  | Per-service connection pool/limit    | Database / cache isolation     |
| Process           | Separate processes / containers      | Memory-fault isolation         |
| Cell              | Independent infrastructure stacks    | Regional / tenant blast radius |

### Thread pool isolation

Node has no cheap per-dependency thread pool for I/O, so this sketch shows the semaphore form of the same idea: a hard cap on concurrent calls plus a bounded wait queue.

```typescript title="bulkhead.ts"
interface BulkheadConfig {
  maxConcurrent: number
  maxWait: number
  name: string
}

class BulkheadFullError extends Error {}
class BulkheadTimeoutError extends Error {}

class Bulkhead {
  private executing = 0
  private queue: Array<() => void> = []

  constructor(private readonly config: BulkheadConfig) {}

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    if (this.executing >= this.config.maxConcurrent) {
      if (this.queue.length >= this.config.maxConcurrent) {
        throw new BulkheadFullError(`${this.config.name} bulkhead full`)
      }
      await this.waitForCapacity() // a finishing call hands its slot over
    } else {
      this.executing++
    }

    try {
      return await fn()
    } finally {
      const next = this.queue.shift()
      if (next) next()
      else this.executing--
    }
  }

  private waitForCapacity(): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter = () => {
        clearTimeout(timeout)
        resolve()
      }
      const timeout = setTimeout(() => {
        this.queue.splice(this.queue.indexOf(waiter), 1)
        reject(new BulkheadTimeoutError(`${this.config.name} wait timeout`))
      }, this.config.maxWait)

      this.queue.push(waiter)
    })
  }
}
```

### Cell-based architecture (the largest bulkhead)

AWS uses cell-based architecture to bound blast radius across services [^aws-cells]. A cell is a fully independent stack — compute, storage, networking, observability — that handles a subset of customers (typically by hash on customer or tenant ID).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Cell 1"
        LB1[Load Balancer]
        S1[Services]
        DB1[(Database)]
    end

    subgraph "Cell 2"
        LB2[Load Balancer]
        S2[Services]
        DB2[(Database)]
    end

    subgraph "Cell 3"
        LB3[Load Balancer]
        S3[Services]
        DB3[(Database)]
    end

    Router[Global Router] --> LB1
    Router --> LB2
    Router --> LB3
```

*Cell-based architecture: a global router shards traffic across independent cells; each cell owns its full stack with no shared state.*

AWS's published guidance avoids prescribing a single "right" cell size; it is an explicit trade-off between operational overhead and blast radius [^aws-cell-size]:

- Each cell has a known *maximum* capacity (TPS, tenant count, throughput).
- Smaller cells reduce blast radius and are cheaper to stress-test, but increase the count of replicas to operate.
- Larger cells reduce operational overhead but make each outage hurt more.
- Start with **more than one** cell, so routing, deployment and migration tooling has to exist from the beginning.
- Cells must not share state. Shuffle sharding (each tenant gets a small random subset of resources) can isolate tenants further *within* a cell, but not across cells. [^aws-cells-faq]

### Pod-based isolation at Shopify

Shopify's "pod" model assigns each merchant to a pod with its own isolated datastores (MySQL shard, Redis, Memcached). Stateless app servers, job workers and load balancers are shared, and a Lua component in the load balancers called "Sorting Hat" matches each request to its pod. [^shopify-pods] Losing one pod's datastores affects only the merchants on it, and the shard-balancing tooling can move large merchants so they stop being noisy neighbours. [^shopify-shards]

### Trade-offs

| Aspect                 | Bulkhead             | Shared resources |
| ---------------------- | -------------------- | ---------------- |
| Resource efficiency    | Lower (duplication)  | Higher           |
| Blast radius           | Contained            | System-wide      |
| Operational complexity | Higher (more units)  | Lower            |
| Cost                   | Higher               | Lower            |
| Recovery time          | Faster (smaller scope) | Slower         |

Blast radius is structural. A single shared resource (one database, one cache cluster, one Kubernetes cluster) sets the upper bound on how well *any* runtime pattern can degrade. If the structure is wrong, no number of circuit breakers will save you.

## Pattern 4: Timeouts and retries

**Choose this when** failures are transient (network blips, brief overloads), the operation is idempotent, and you have a latency budget to spend on retry attempts.

Timeouts prevent slow dependencies from exhausting your resource pools. Retries handle transient failures. The pair is genuinely useful when configured well — and a primary cause of cascading failure when configured badly. The single best primer is Marc Brooker's "Timeouts, retries and backoff with jitter" in the AWS Builders' Library [^aws-jitter].

### Setting timeouts

A defensible default is *P99.9 latency + 20–30%*, not an arbitrary round number:

| Metric        | Observed | Suggested timeout  |
| ------------- | -------- | ------------------ |
| P50 latency   | 20 ms    | —                  |
| P90 latency   | 80 ms    | —                  |
| P99 latency   | 300 ms   | —                  |
| P99.9 latency | 800 ms   | 1000 ms (800 + 25%) |

If you do not have P99.9 data yet, picking timeouts from P50 will time out under any load spike; picking from worst-observed will exhaust your pool the moment something is slow.

### Exponential backoff with jitter

The helper below retries on any error. For a version that honours `Retry-After`, aborts cleanly and filters retryable errors, see [Failure modes](failure-modes-and-resilience.md#minimal-retry-helper-full-jitter--abortsignal--retry-after).

```typescript title="retry.ts"
interface RetryConfig {
  maxAttempts: number
  baseDelay: number
  maxDelay: number
  jitterFactor: number
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function retryWithBackoff<T>(fn: () => Promise<T>, config: RetryConfig): Promise<T> {
  let lastError: unknown

  for (let attempt = 0; attempt < config.maxAttempts; attempt++) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (attempt < config.maxAttempts - 1) {
        const delay = calculateDelay(attempt, config)
        await sleep(delay)
      }
    }
  }

  throw lastError
}

function calculateDelay(attempt: number, config: RetryConfig): number {
  const exponential = config.baseDelay * Math.pow(2, attempt)
  const capped = Math.min(exponential, config.maxDelay)
  const jitter = 1 - Math.random() * config.jitterFactor // 1.0 = full jitter, 0.5 = equal jitter
  return Math.floor(capped * jitter)
}
```

### Why jitter matters

Without jitter, every client retries on the same schedule and the recovering dependency sees synchronized spikes. Three clients that fail together with a 1 s base delay all return at 1 s, 3 s and 7 s. With jitter, each picks its own point inside the window and the same load is smeared across time.

Marc Brooker's foundational AWS Architecture post compares "no jitter / equal jitter / full jitter / decorrelated jitter" empirically and concludes that *full jitter* (sleep a uniform random value in `[0, capped]`) gives the best overall behavior for typical load patterns [^aws-jitter-blog].

> [!TIP]
> Sophia Willows' "Jitter the first request, too" makes the underrated point that jitter is also needed on the *initial* request when many clients start simultaneously — for example after a deploy, after a region failover, or after a cron-triggered job fires fan-out across thousands of workers. [^willows-jitter]
>
> ```typescript
> await sleep(Math.random() * initialJitterWindow)
> ```

### Retry budgets

Per-request retry caps (e.g. "max 3 attempts") are necessary but not sufficient — they bound a single client but not aggregate amplification. The Google SRE Book's *Handling Overload* chapter advocates a **per-client retry budget**: track retries as a fraction of all requests and refuse new retries once the budget is exceeded. With a 10% cap, the worst-case retry-induced amplification falls from ~3× to ~1.1×. [^sre-overload]

```typescript title="retry-budget.ts"
class RetryBudget {
  private requestCount = 0
  private retryCount = 0
  private readonly budgetPercent = 0.1 // 10% of traffic

  canRetry(): boolean {
    return this.retryCount < this.requestCount * this.budgetPercent
  }

  recordRequest(): void {
    this.requestCount++
  }

  recordRetry(): void {
    this.retryCount++
  }

  // Call on a rolling window, otherwise a long quiet history inflates the budget.
  reset(): void {
    this.requestCount = 0
    this.retryCount = 0
  }
}
```

### Defensible defaults

| Parameter     | Value   | Why                                  |
| ------------- | ------- | ------------------------------------ |
| Max attempts  | 3       | Diminishing returns beyond 3         |
| Base delay    | 100 ms  | Fast enough for user-facing paths    |
| Max delay     | 30–60 s | Cap unbounded waits                  |
| Jitter factor | 0.5–1.0 | "Full jitter" sleeps in `[0, cap]`   |
| Retry budget  | 10%     | Caps amplification (Google SRE)      |

## Pattern 5: Fallback chains

**Choose this when** *some* response is better than no response, the data has a sensible default or cached form, and you have a clear order of preference for what to serve.

Fallbacks define what to return when the primary path fails. The hierarchy is almost always: *fresh data → cached data → simplified data → static default → error*.

```typescript title="fallback-chain.ts"
interface FallbackChain<T> {
  primary: () => Promise<T>
  fallbacks: Array<{
    name: string
    fn: () => Promise<T>
    condition?: (error: Error) => boolean
  }>
  default: T
}

async function executeWithFallbacks<T>(chain: FallbackChain<T>): Promise<{
  result: T
  source: string
  degraded: boolean
}> {
  try {
    return { result: await chain.primary(), source: "primary", degraded: false }
  } catch (primaryError) {
    for (const fallback of chain.fallbacks) {
      if (fallback.condition && !fallback.condition(primaryError as Error)) {
        continue
      }
      try {
        const result = await fallback.fn()
        if (result == null) continue // a cache miss is not a successful fallback
        return { result, source: fallback.name, degraded: true }
      } catch {
        // continue to next fallback
      }
    }
    return { result: chain.default, source: "default", degraded: true }
  }
}

const productChain: FallbackChain<Product> = {
  primary: () => productService.getProduct(id),
  fallbacks: [
    { name: "cache", fn: () => cache.get(`product:${id}`) },
    { name: "cdn", fn: () => cdnCache.getProduct(id) },
  ],
  default: { id, name: "Product Unavailable", price: null },
}
```

### Common fallback shapes

| Pattern             | Use case                            | Trade-off                     |
| ------------------- | ----------------------------------- | ----------------------------- |
| Cached data         | Read-heavy paths                    | Staleness                     |
| Default values      | Configuration, feature flags        | Loss of personalization       |
| Simplified response | Complex aggregations                | Incomplete data               |
| Read-only mode      | Write-path failure                  | No updates accepted           |
| Static content      | Total backend failure               | No dynamic data               |

### Production examples

**Recommendations (illustrative chain).** When a personalized-recommendations service is slow or unavailable, fall back through cached recommendations → region-popular content → globally popular content → a static "Trending Now" list. The UI is the same in every case, so the user does not see "broken". Every extra step is also a path that needs testing; [Failure modes](failure-modes-and-resilience.md#graceful-degradation-and-fallbacks) has the case against fallbacks and the two rules that keep them honest.

**PostHog feature flags.** PostHog's server-side SDKs support [local evaluation](https://posthog.com/docs/feature-flags/local-evaluation): the SDK periodically downloads flag definitions and evaluates them in-process, falling back to a server call only when local evaluation cannot decide. PostHog reported this cutting server-side flag latency from about 500 ms to 10–20 ms by removing network I/O; flags whose definitions are already cached keep evaluating if PostHog is unreachable. [^posthog-resilience]

### Trade-offs

| Aspect                    | Rich fallbacks       | Simple fallbacks     |
| ------------------------- | -------------------- | -------------------- |
| User experience           | Better degraded UX   | Worse degraded UX    |
| Implementation complexity | Higher               | Lower                |
| Testing burden            | Higher (more paths)  | Lower                |
| Cache infrastructure      | Required             | Optional             |
| Staleness risk            | Higher               | Lower                |

## Choosing a pattern

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A[Dependency Failure Handling?] --> B{Failure mode?}

    B -->|"Slow/unresponsive"| C[Circuit Breaker + Timeout]
    B -->|"Overloaded"| D{Control admission?}
    B -->|"Transient errors"| E[Retry with Backoff]
    B -->|"Complete failure"| F[Fallback Chain]

    D -->|"Server-side"| G[Load Shedding]
    D -->|"Client-side"| H[Rate Limiting]

    C --> I{Need isolation?}
    I -->|"Yes"| J[Add Bulkhead]
    I -->|"No"| K[Circuit Breaker alone]

    E --> L{Idempotent?}
    L -->|"Yes"| M[Retry safe]
    L -->|"No"| N[Retry only reads]
```

*Decision tree: pick a primary pattern based on the dominant failure mode (slow, overloaded, transient errors, total failure).*

In practice, production systems compose several: a circuit breaker around a remote call, a bulkhead limiting in-flight requests, jittered retries for transient failures, a fallback chain when the breaker is open, and load shedding at the edge so the breaker rarely needs to trip at all. Start with timeouts and circuit breakers, add shedding and bulkheads when scale demands them, and reach for cells or pods only when a hard availability target has to hold across very different blast radii.

## Production case studies

### Slack: orchestration-level circuit breakers in CI/CD

Slack's *Checkpoint* CI/CD orchestrator added orchestration-level circuit breakers in 2020–2022 to break cascading failures between internal tools (Git, Jenkins, search clusters). The circuit breaker pulls health metrics from Prometheus via [Trickster](https://github.com/trickstercache/trickster) and decides whether to defer or shed jobs *before* enqueueing them downstream. One non-obvious choice: Checkpoint deliberately omitted the half-open state because the background-job retry mechanism already provides equivalent recovery probing. [^slack-cb]

The blog also emphasizes an "awareness phase" — surface the impending trip to service owners in metrics dashboards *before* the breaker opens — so teams can intervene before a hard cutover. This is a useful general pattern: a circuit breaker is more politically tolerable when its threshold is a *signal*, not a *surprise*.

### Shopify: pods, Semian, and Toxiproxy

Beyond pods, Shopify's open-sourced [Semian](https://github.com/Shopify/semian) library provides per-resource circuit breakers for MySQL, Redis and Memcached [^shopify-cb-misconfig], and [Toxiproxy](https://github.com/Shopify/toxiproxy) injects network failures in development and test environments, so failure paths run before production runs them for you. Non-essential features such as recommendations, recently viewed items and wish lists are the natural candidates to shed before checkout.

The scale numbers are useful as a forcing function. Shopify's BFCM 2024 infrastructure recap reported peak sales of $4.6 M/min, peak app-server traffic of 80 M req/min, and 12 TB/min of data on Black Friday [^shopify-bfcm-2024]; BFCM 2025 numbers were higher still — peak sales of $5.1 M/min and 489 M req/min at the edge [^shopify-bfcm-2025]. None of that is achievable without aggressive degradation rules.

### Discord: backpressure and request coalescing

Discord's push-notification pipeline uses Elixir's [GenStage](https://discord.com/blog/how-discord-handles-push-request-bursts-of-over-a-million-per-minute-with-elixirs-genstage) for explicit backpressure: a Push Collector producer buffers events and a Pusher consumer pulls demand-driven, with `buffer_size` controlling how aggressively to drop on sustained overload [^discord-genstage]. Their Rust data services, which sit between the API and ScyllaDB, implement request coalescing — multiple concurrent requests for the same row share one database query, with the result fanned out to every subscriber [^discord-data]. Both patterns are degradation primitives: rather than failing under spike load, the system slows admission and merges duplicate work.

## Observability of degraded state

A degradation that nobody can see is indistinguishable from a bug. Treat the degraded state as a first-class signal, not a side effect.

- **Per-level "% degraded" metric.** Emit a counter per degradation level keyed by feature and dependency. The dashboard answers "how much of our traffic is currently being served by the L1 cached path?" at a glance. The Google SRE book advises monitoring and alerting when too many servers enter degraded modes [^sre-cascading].
- **Source label on every response.** Tag responses with the path that produced them (`primary` / `cache` / `cdn` / `default`) and surface it as a structured log field, an HTTP header for internal callers, or both. Without this, a stale-data incident is unprovable after the fact.
- **User-visible "as-of" markers.** Any cached fallback that a user can act on — prices, balances, inventory — needs an "as-of *t*" indicator and an action gate. Picture a trading app that quietly falls back to cached prices: users see 30-minute-old numbers, assume they are current, and trade on them. Set a TTL on every fallback and disable the actions that need fresh data.
- **No silent fallbacks.** Picture a search endpoint that returns popular results whenever the personalized index is down, with no log, metric or header. Click-through drops, and the team spends two sprints "improving the model" before anyone notices the index has been failing all along.
- **Awareness phase before the trip.** Slack's *Checkpoint* circuit breaker explicitly surfaces an "approaching trip" signal in dashboards before opening, so on-call engineers can intervene before a hard cutover. [^slack-cb] A breaker that flips with no warning is politically expensive even when it is technically correct.
- **Synthetic monitors that exercise fallbacks.** Hit the L1 / L2 / L3 paths directly on a schedule. The "fallback throws because nobody has touched it in six months" failure mode has only two known fixes: keep using it, or test it.

## Tabletop exercises and game days

Degradation is the part of the system that gets used least, so it rots fastest. Production reality at every team that does this well is a regular cadence of deliberate failure injection.

- **Tabletop drills (low cost, high value).** Walk through a hypothetical incident at a whiteboard: "the recommendations service is returning 503 at 70% rate, what does each downstream do?" The drill exposes missing fallbacks, undocumented owners, and unclear escalation paths without touching production.
- **Forced fallbacks (low cost).** A fallback behind an always-warm cache never runs until the day it matters. Route a small fraction of production traffic through it on purpose.
- **Game days (medium cost, high value).** Inject a scoped failure in production-like environments using [Toxiproxy](https://github.com/Shopify/toxiproxy), [Chaos Monkey](https://github.com/Netflix/chaosmonkey), or a service-mesh fault rule. Verify that the documented degradation level activates, the right alerts fire, and the SLO holds.
- **Continuous overload (high cost, very high value).** The SRE book recommends regularly running a small subset of servers near overload, so the shed paths are exercised instead of going stale until the next incident. [^sre-cascading]
- **Recovery rehearsals.** Practising the failover is half the value; practising the *failback* is the other half. Coming back from "read-only mode" without a thundering herd is a learnable skill.

## Implementation guide

### Library and platform options

| Library / platform | Language     | Patterns covered                  | Notes                            |
| ------------------ | ------------ | --------------------------------- | -------------------------------- |
| Resilience4j       | Java/Kotlin  | CB, Retry, Bulkhead, RateLimiter  | Netflix-recommended successor    |
| Polly              | .NET         | CB, Retry, Timeout, Bulkhead      | Composable policy pipelines      |
| opossum            | Node.js      | Circuit Breaker                   | Simple, well-tested              |
| cockatiel          | Node.js      | CB, Retry, Timeout, Bulkhead      | TypeScript-first                 |
| go-resiliency      | Go           | CB, Retry, Semaphore              | Idiomatic Go                     |
| Semian             | Ruby         | CB per resource                   | Shopify, in-process resource CB  |
| pybreaker, tenacity | Python      | CB; retries                       | One library per concern          |
| Istio / Linkerd    | Service mesh | CB, Retry, Timeout, OutlierEject  | Sidecar — no code changes        |

### Service-mesh configuration (Istio)

Istio's `DestinationRule` exposes connection-pool limits and outlier ejection (a sidecar-level circuit breaker), and `VirtualService` exposes per-route timeouts and retry policy [^istio-dr]:

```yaml title="istio-destination-rule.yaml"
apiVersion: networking.istio.io/v1
kind: DestinationRule
metadata:
  name: user-service
spec:
  host: user-service
  trafficPolicy:
    connectionPool:
      tcp:
        maxConnections: 100
      http:
        h2UpgradePolicy: UPGRADE
        http1MaxPendingRequests: 100
        http2MaxRequests: 1000
    outlierDetection:
      consecutive5xxErrors: 5
      interval: 30s
      baseEjectionTime: 30s
      maxEjectionPercent: 50
```

```yaml title="istio-virtual-service.yaml"
apiVersion: networking.istio.io/v1
kind: VirtualService
metadata:
  name: user-service
spec:
  hosts:
    - user-service
  http:
    - route:
        - destination:
            host: user-service
      timeout: 5s
      retries:
        attempts: 3 # retries on top of the first call, so up to 4x load
        perTryTimeout: 2s
        retryOn: 5xx,reset,connect-failure
```

A service mesh is the quickest start for a mixed-language estate, since it needs no code changes; a language-native library gives finer control over fallbacks.

### Implementation checklist

- [ ] **Document the degradation hierarchy.** Each level, what it looks like, what users see.
- [ ] **Identify critical paths.** Which features must never degrade? (Payments, auth, health checks.)
- [ ] **Set timeouts from data**, not from round numbers. Use P99.9 + 20–30%.
- [ ] **Configure circuit breakers** with a sliding *rate* window and `minimumNumberOfCalls ≥ 5–10`.
- [ ] **Build and test fallbacks.** Untested fallbacks are not fallbacks.
- [ ] **Cap retry amplification** with budgets (≤ 10% of traffic) and jitter on first request.
- [ ] **Instrument every degradation level.** Surface "% requests degraded" in dashboards.
- [ ] **Run failure-mode tests** (Toxiproxy, Chaos Monkey, fault injection) before production.
- [ ] **Document recovery.** How does an operator confirm health and re-promote a service?

## References

[^releaseit]: Michael Nygard. *Release It! Design and Deploy Production-Ready Software*, 2nd ed. (Pragmatic Bookshelf, 2018). <https://pragprog.com/titles/mnee2/release-it-second-edition/>
[^sre-overload]: Alejandro Forero Cuervo et al. "Handling Overload," *Site Reliability Engineering* (O'Reilly / Google, 2016), Ch. 21. <https://sre.google/sre-book/handling-overload/>
[^aws-jitter]: Marc Brooker. "Timeouts, retries and backoff with jitter," AWS Builders' Library. <https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/>
[^aws-jitter-blog]: Marc Brooker. "Exponential Backoff And Jitter," AWS Architecture Blog. <https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/>
[^azure-retry-storm]: Microsoft Learn. "Retry storm antipattern." <https://learn.microsoft.com/en-us/azure/architecture/antipatterns/retry-storm/>
[^aws-shed]: David Yanacek. "Using load shedding to avoid overload," AWS Builders' Library. <https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/>
[^brooker-icpe]: Marc Brooker. "Good Performance for Bad Days," brooker.co.za, 2025-05-20. <https://brooker.co.za/blog/2025/05/20/icpe.html>
[^aws-cells]: AWS. "Reducing the Scope of Impact with Cell-Based Architecture," Well-Architected whitepaper. <https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/what-is-a-cell-based-architecture.html>
[^hystrix-blog]: Netflix Technology Blog. "Introducing Hystrix for Resilience Engineering," 2012-11. <http://techblog.netflix.com/2012/11/hystrix.html>
[^hystrix-readme]: Netflix Hystrix repository README — Hystrix entered maintenance mode in November 2018; Resilience4j recommended for new projects. <https://github.com/Netflix/Hystrix>
[^hystrix-ops]: Netflix Hystrix wiki, "Operations" — "10+ billion thread isolated and 200+ billion semaphore isolated command executions per day." <https://github.com/Netflix/Hystrix/wiki/Operations>
[^slack-cb]: Frank Chen. "Slowing Down to Speed Up — Circuit Breakers for Slack's CI/CD," Engineering at Slack, 2022-08-19. <https://slack.engineering/circuit-breakers/>
[^shopify-shards]: Shopify Engineering. "Shard Balancing: Moving Shops Confidently with Zero-Downtime at Terabyte-scale." <https://shopify.engineering/mysql-database-shard-balancing-terabyte-scale>
[^shopify-pods]: Xavier Denis. "A Pods Architecture To Allow Shopify To Scale," Shopify Engineering, 2018-03-02. <https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale>
[^aws-cells-faq]: AWS. "FAQ," Reducing the Scope of Impact with Cell-Based Architecture. <https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/faq.html>
[^shopify-cb-misconfig]: Shopify Engineering. "Your Circuit Breaker is Misconfigured." <https://shopify.engineering/circuit-breaker-misconfigured>
[^shopify-bfcm-2024]: Shopify. "BFCM 2024 by the numbers" — peak $4.6 M/min, 80 M app-server req/min, 12 TB/min on Black Friday. <https://www.shopify.com/news/bfcm-data-2024>
[^shopify-bfcm-2025]: Shopify. "Shopify Merchants Achieve Record-Breaking $14.6 Billion in BFCM 2025" — peak $5.1 M/min, 489 M edge req/min. <https://www.shopify.com/investors/press-releases/shopify-merchants-achieve-record-breaking-14-6-billion-in-black-friday-cyber-monday-sales>
[^discord-genstage]: Discord. "How Discord Handles Push Request Bursts of Over a Million per Minute with Elixir's GenStage." <https://discord.com/blog/how-discord-handles-push-request-bursts-of-over-a-million-per-minute-with-elixirs-genstage>
[^discord-data]: Discord. "How Discord Stores Trillions of Messages," 2023-03-06 — data services and request coalescing. <https://discord.com/blog/how-discord-stores-trillions-of-messages>
[^posthog-resilience]: PostHog. "How we made feature flags faster and more reliable." <https://posthog.com/blog/how-we-improved-feature-flags-resiliency>
[^willows-jitter]: Sophia Willows. "Jitter the first request, too," 2025-07-25. <https://sophiabits.com/blog/jitter-the-first-request>
[^sre-cascading]: Mike Ulrich. "Addressing Cascading Failures," *Site Reliability Engineering* (O'Reilly / Google, 2016), Ch. 22. <https://sre.google/sre-book/addressing-cascading-failures/>
[^netflix-prioritized]: Anirudh Mendiratta et al. "Enhancing Netflix Reliability with Service-Level Prioritized Load Shedding," Netflix Tech Blog, 2024. <https://netflixtechblog.com/enhancing-netflix-reliability-with-service-level-prioritized-load-shedding-e735e6ce8f7d>
[^netflix-acl]: Eran Landau, William Thurston, Tim Bozarth. "Performance Under Load — Adaptive Concurrency Limits @ Netflix," Netflix Tech Blog, 2018. <https://netflixtechblog.medium.com/performance-under-load-3e6fa9a60581>
[^envoy-acl]: Envoy Proxy. "Adaptive Concurrency HTTP filter — Gradient Controller." <https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter>
[^go-singleflight]: Go authors. "`golang.org/x/sync/singleflight`." <https://pkg.go.dev/golang.org/x/sync/singleflight>
[^keith-pe]: Jeremy Keith. *Resilient Web Design*. <https://resilientwebdesign.com/> — and "Be progressive," adactio.com, 2014. <https://adactio.com/journal/7706>
[^aws-cell-size]: AWS. "Cell sizing — Reducing the Scope of Impact with Cell-Based Architecture." <https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/cell-sizing.html>
[^r4j-cb]: Resilience4j Documentation, CircuitBreaker. <https://resilience4j.readme.io/docs/circuitbreaker>
[^istio-dr]: Istio. "DestinationRule reference." <https://istio.io/latest/docs/reference/config/networking/destination-rule/>
