---
title: Rate limiting and load shedding
description: "A guide to the five rate limiting algorithms (token bucket, leaky bucket, fixed window, sliding window log, sliding window counter), distributed counter coordination, load shedding with priority tiers and adaptive concurrency, RFC 6585 and IETF RateLimit headers, multi-layer placement, and failure modes."
date: 2026-03-22
lastVerified: 2027-01-02
tags: [foundations, "distributed-systems", reliability, "rate-limiting", "load-shedding", http]
---
# Rate limiting and load shedding

Rate limiting and load shedding solve different problems. **Rate limiting** decides whether a *caller* may send another request under an agreed quota. **Load shedding** decides whether the *fleet* can take another request without collapsing into queueing delay or running out of memory.

Treating them as one thing causes predictable outages: static per-caller request caps when request cost varies wildly, or a limiter that fails closed when its counter store stalls and turns its own fault into a total API outage.

This note covers the five classic algorithms and what each really allows, shared counters, load shedding, the HTTP contract with clients, and how to run all of it. Three neighbours are out of scope: caller-side resilience (timeouts, backoff, circuit breakers), volumetric L3/L4 DDoS scrubbing, which has to happen upstream of HTTP parsing, and idempotency (a `429` does not prevent a double charge when a write is retried).

The examples use Northloom, a fictional online shop with an assumed peak of `100,000` page views and `1,000` checkouts a minute.

## Rate limiting vs load shedding

As the [Google SRE Book (*Handling Overload*)](https://sre.google/sre-book/handling-overload/) argues, modeling capacity solely as QPS breaks whenever request cost shifts (one expensive search query can burn 100× the CPU of a cache hit) or a subset of replicas slows down. **Rate limiting guards against noisy callers; load shedding guards the server itself.**

| Dimension | Rate limiting | Load shedding |
| :--- | :--- | :--- |
| **Signal** | Caller request count / token cost | Fleet utilization: CPU, executor load, queue delay, in-flight concurrency |
| **Question** | "Is this caller over quota?" | "Can this task stay healthy if it admits one more request?" |
| **Preferred HTTP status** | `429 Too Many Requests` ([RFC 6585 §4](https://www.rfc-editor.org/rfc/rfc6585)) | `503 Service Unavailable` ([RFC 9110 §15.6.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.4)) |
| **Typical layer** | Edge, API gateway | Service ingress, worker pool, RPC server |
| **Failure prevented** | Abuse, scraping, unfair multi-tenant contention | Queueing collapse, OOM, metastable retry loops |

## The five rate limiting algorithms

Every rate limiter is three independent choices: the **algorithm**, **where the state lives**, and **what the caller is told**. Start with the algorithm.

### 1. Token Bucket

Token bucket separates **sustained rate** (`r`) from **burst capacity** (`C`). A bucket holds up to `C` tokens and refills lazily whenever a request arrives:

```text
tokens(t) = min(C, tokens(t_last) + r × (t - t_last))
if tokens(t) >= cost: tokens -= cost; allow
else: reject (429)
```

- **Why lazy refill:** maintaining one timer per client fails at millions of keys. Computing elapsed refill on read makes Token Bucket `O(1)` time and `O(1)` space.
- **Burst sizing rule:** `C = sustained_rate × max_acceptable_queue_time`. If checkout runs at `1,000 / min` (`≈ 16.7 / s`) and the backend can absorb `1.5 s` of that arriving at once without breaching latency targets, `C ≈ 25` tokens.
- **Production examples:** [AWS API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-request-throttling.html) uses a hierarchical token bucket (per-client usage plan → per-method stage → per-account Region → AWS Regional ceiling). [Stripe](https://stripe.com/blog/rate-limiters) uses a token bucket for rate limiting, alongside a separate concurrent-requests limiter.
- **Accepted trade-off:** allows a full burst of `C` instantly when the bucket is full, so downstreams must survive short concurrency spikes up to `C + r × Δt`.

```ts title="token-bucket.ts"
type TokenBucket = { tokens: number; lastRefillMs: number };

export function tryConsumeToken(
  bucket: TokenBucket,
  capacity: number,
  refillPerSec: number,
  nowMs: number,
  cost = 1,
): boolean {
  const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
  bucket.tokens = Math.min(capacity, bucket.tokens + elapsedSec * refillPerSec);
  bucket.lastRefillMs = nowMs;
  if (bucket.tokens >= cost) {
    bucket.tokens -= cost;
    return true;
  }
  return false;
}
```

### 2. Leaky Bucket (queue vs counter)

Two distinct implementations share the name "leaky bucket" and behave differently under burst:

| Variant | Mechanism | Downstream traffic shape | Memory | Typical use |
| :--- | :--- | :--- | :--- | :--- |
| **Queue-based (traffic shaper)** | Enqueues requests into a bounded FIFO buffer of size `C`; drains strictly at rate `r`. Drops overflow when full. | Smooth constant output (`1.00×` max per window). | `O(C)` per key | Bank/SMS APIs, webhook dispatchers, DB write batching |
| **Counter-based (meter)** | Drains a single counter by `elapsed × r`; admits immediately if `counter + 1 <= C`, else rejects. | Bursty, the mirror image of a token bucket (the counter counts up where tokens count down). | `O(1)` per key | Edge proxies rejecting excess without holding sockets open |

[NGINX `ngx_http_limit_req_module`](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html) explicitly implements leaky bucket. Adding `nodelay` releases queued burst slots immediately while slots still free at the leak rate, making it look like a token bucket to callers while keeping leaky-bucket admission underneath. Without `nodelay`, excess requests wait in the queue and increase tail latency; without `burst`, excess requests immediately return `503` (configurable via `limit_req_status`).

### 3. Fixed Window Counter

Divides wall-clock time into discrete buckets (`window_id = floor(now / window_ms)`) and increments one integer counter per window.

```text
window_id = floor(now / window_ms)
counter[window_id] += 1
if counter[window_id] > limit: reject (429)
```

- **The 2× boundary burst:** a caller sends `limit` requests in the final second of window `N` and another `limit` requests in the first second of window `N + 1`. Both windows report `count == limit`, yet the backend absorbs `2 × limit` in roughly two seconds. For Northloom checkout at `1,000 / min`, that delivers `2,000` checkout hits in `~2 s` (`60×` the steady `16.7 / s` pace).
- **When acceptable:** internal trusted callers, or stacked with a narrower window (a per-second cap under a per-minute cap keeps the edge small).

### 4. Sliding Window Log

Stores every admitted request's timestamp (commonly in a Redis/Valkey Sorted Set via `ZREMRANGEBYSCORE` + `ZCARD` + `ZADD`).

- **Precision:** exact. No rolling window ever holds more than the limit.
- **Memory problem:** `O(n)` per key. At `100,000 / min` over a `60 s` window, a single global key holds `100,000` timestamps (`800 KB` raw `int64`; several times larger once Sorted Set overhead and member strings are counted). At `10,000 req/s` (`600,000 / min`) per tenant across `10,000` tenants, raw timestamps alone reach `48 GB`.
- **When to use:** low-volume high-stakes operations (admin actions, payout approvals, security lockouts) or as the oracle in offline accuracy tests.

### 5. Sliding Window Counter

Approximates Sliding Window Log in `O(1)` memory using two fixed counters: the current window (`count_N`) and the immediately preceding window (`count_{N-1}`).

```text
prev_weight = (window_ms - elapsed_in_window_ms) / window_ms
estimate    = count_(N-1) × prev_weight + count_N
if estimate < limit: increment count_N; allow
else: reject (429)
```

- **Critical edge case:** if a client is idle across more than one window (`currentWindow > storedWindow + 1`), reset `previousCount = 0`. Carrying a stale window `N` count into window `N + 2` wrongly rejects returning users.
- **Empirical accuracy:** on 400 million requests from 270,000 sources, [Cloudflare measured](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/) a **`0.003%` wrong-decision rate**, a `6%` mean difference between estimated and true rate, and all false allows within `15%` of the threshold.
- **The assumption:** weighting `count_(N-1)` linearly assumes the previous window's traffic was spread evenly. The instantaneous double burst disappears, but the result is still an estimate: a caller that bursts at the very end of one window and then sends steadily can get close to `2 × limit` into one rolling window.

### What one limit really allows

"12 per minute" means different things to different algorithms. Take a limit of `12` per `60 s` (burst `12` where it applies) and a caller who sends `12` requests at `0:59` and `12` more at `1:01`, straddling a window boundary:

| Algorithm | Admitted out of 24 | Why |
| :--- | :--- | :--- |
| Fixed window | `24` (`2.00×`) | The counter resets at `1:00` |
| Token bucket (`C = 12`, `r = 0.2/s`) | `12` (`1.00×`) | Only `0.4` of a token refills in two seconds |
| Sliding window log | `12` (`1.00×`) | All `12` earlier timestamps are still inside the window |
| Sliding window counter | `13` (`1.08×`) | The previous window weighs `59/60`, so the estimate is `11.8` |
| Leaky bucket queue (`C = 12`) | Output never exceeds one request per `5 s` | Excess waits or is dropped; nothing bursts downstream |

The token bucket looks perfect here only because the bucket was drained. Over any window of length `w` it can admit `C + r × w`, so with `C` equal to the per-window limit a patient caller gets twice the limit; the extra is just paced. If the quota is contractual, say which of these you mean.

### Algorithm comparison

| Factor | Token Bucket | Leaky Bucket (Queue) | Fixed Window | Sliding Window Log | Sliding Window Counter |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Burst tolerance** | Tunable via `C` | Buffers up to `C`, emits `1×` | Up to `2×` at boundary | Exact `1×` | Approximate, no hard edge |
| **Downstream output shape** | Bursty up to `C` | Smooth constant `r` | Bursty (`2×` edge) | Bounded over rolling `w` | Approximately bounded |
| **Memory per key** | `O(1)` (2 numbers) | `O(C)` queue (`O(1)` counter) | `O(1)` (1 integer) | `O(n)` timestamps | `O(1)` (2 integers) |
| **Time per check** | `O(1)` | `O(1)` | `O(1)` | `O(log n + expired)` | `O(1)` |
| **Distributed fit** | Good (Lua hash/string) | Hard (global FIFO order) | Trivial (`INCR` + `EXPIRE`) | Expensive (`ZSET` memory) | Good (2 keys + Lua) |
| **Best fit** | Public APIs, gateways | Outbound pacing, DB writes | Internal / stacked windows | Low-volume exact audits | General high-volume quotas |

### Keying strategies and cardinality

The quota key decides both fairness and memory cost. A key such as `user_id × sku_id`, with `50M` users and `20K` products, allows `1T` possible buckets.

| Key dimension | Fairness | Forgery risk | Cardinality | Typical use |
| :--- | :--- | :--- | :--- | :--- |
| **Sanitized client IP** | Poor behind NAT / mobile CGNAT | High if trusting raw `X-Forwarded-For` | Bounded by active IPs | Anonymous browse, login brute-force, bot defense |
| **API key / tenant** | High (matches contracts) | Low (secret token) | Small (active integrations) | B2B APIs, webhooks, usage plans |
| **User / account ID** | High | Requires auth first | Active signed-in users | Checkout, cart mutations, account APIs |
| **Composite (`user × route_group`)** | Sharp isolation | Low | `users × ~10–20 groups` | Separating expensive search from cheap reads |

## Distributed vs local rate limiting

With one instance, any algorithm works in memory. With `N` stateless pods, independent local limiters enforce `N × L` instead of `L`: `20` checkout pods with a local `1,000 / min` cap actually permit `20,000 / min`.

| Coordination model | Latency overhead | Accuracy | Failure blast radius | Operational cost |
| :--- | :--- | :--- | :--- | :--- |
| **Local in-process only** | Negligible | Exact per pod; `N × L` cluster-wide | Zero external dependency | Lowest |
| **Central Redis / Valkey + Lua** | One network round trip (about a millisecond in the same zone) | Exact per shard | Store outage requires fail-open/closed policy | Medium (cluster ops + HA) |
| **Hybrid (local burst + global sync)** | Negligible on the hot path; sync is asynchronous | Bounded overshoot (`N × sync_window`) | Falls back to local limit if global service drops | Medium-high |
| **Per-PoP edge (anycast + local store)** | Sub-millisecond inside PoP | Coherent per PoP, not global | Isolated to one PoP | Managed (CDN) or high (self-host) |

### Atomic Redis / Valkey Lua scripts

A naive `GET` → check in app → `SET` loses updates whenever two pods interleave:

```text
Time   Pod A                         Pod B
──────────────────────────────────────────────────────────
T1     GET key -> 99
T2                                   GET key -> 99
T3     99 < 100 -> allow             99 < 100 -> allow
T4     SET key = 100
T5                                   SET key = 100  (lost increment!)
```

Run the whole read-check-write inside a single [Redis/Valkey Lua script](https://redis.io/docs/latest/develop/interact/programmability/eval-intro/) via `EVALSHA`. A shard runs a script without interleaving other commands, so the race disappears without client-side locks:

```lua title="sliding-window-counter.lua"
-- KEYS[1] = {tenant}:<window_id>, KEYS[2] = {tenant}:<window_id - 1>
-- KEYS[3] = {tenant}:<window_id>:reset
-- ARGV[1] = limit, ARGV[2] = window_ms, ARGV[3] = now_ms, ARGV[4] = reset_at_sec
local limit = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local now_ms = tonumber(ARGV[3])
local reset_at = tonumber(ARGV[4])

local curr = tonumber(redis.call('GET', KEYS[1]) or '0')
local prev = tonumber(redis.call('GET', KEYS[2]) or '0')
local elapsed = now_ms % window_ms
local weight = (window_ms - elapsed) / window_ms
local estimate = prev * weight + curr

if estimate < limit then
  local new_curr = redis.call('INCR', KEYS[1])
  if new_curr == 1 then
    redis.call('SET', KEYS[3], reset_at, 'EX', math.ceil(window_ms / 1000) * 2)
    redis.call('PEXPIRE', KEYS[1], window_ms * 2)
  end
  return {1, math.max(0, math.floor(limit - (prev * weight + new_curr))), reset_at}
end

local stored_reset = tonumber(redis.call('GET', KEYS[3]) or reset_at)
return {0, 0, stored_reset}
```

### Cluster scaling and real-world architectures

- **Hash tags for slot affinity:** [Stripe migrated](https://brandur.org/redis-cluster) from a saturated single Redis node to a 10-node Redis Cluster. Wrapping the tenant or user identifier in braces (`{user_123}:requests`, `{user_123}:concurrent`) forces related keys onto the same CRC16 hash slot so multi-key Lua scripts never throw `CROSSSLOT`. Load scripts once via `SCRIPT LOAD` and invoke with `EVALSHA`.
- **Persist `reset_at` to eliminate timestamp wobble:** [GitHub Engineering documented](https://github.blog/engineering/infrastructure/how-we-scaled-github-api-sharded-replicated-rate-limiter-redis/) a subtle bug where deriving `X-RateLimit-Reset` from `TTL` plus app `Time.now` drifted by 1 second across consecutive requests when crossing a second boundary. Fix: persist `reset_at` inside Redis when the window opens, return it unchanged, and set Redis `EXPIRE` slightly longer strictly for garbage collection.
- **Hybrid local + global:** [Envoy](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/other_features/global_rate_limiting) combines the [`local_ratelimit` filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/local_rate_limit_filter) (in-process token bucket absorbing sharp bursts) with a per-request gRPC call to a [Rate Limit Service](https://github.com/envoyproxy/ratelimit) backed by Redis for cluster-wide caps. Set local caps higher than global quotas when local exists purely to shield the RLS from spikes.
- **Edge PoP autonomy & Count-Min Sketch:** [Cloudflare](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/) avoids cross-region sync on the hot path entirely: anycast routes a caller to one PoP, where Twemproxy + Memcached tracks per-PoP counts asynchronously and caches a local "blocked" mitigation flag once tripped. In its newer Pingora proxy, [`pingora-limits`](https://blog.cloudflare.com/how-pingora-keeps-count/) uses a **Count-Min Sketch** — fixed memory, lock-free updates, slight overcount bias, zero cross-node chatter.

### Sync batching and fail-open vs fail-closed

When you batch local counts to a central store every `Δt` seconds (for example, `1 s`), the worst-case overshoot equals `N × per_pod_burst_during_Δt`. Batching suits soft fairness caps (`100K/min` catalog reads), never strict billing or password-guess limits.

| Workload | Counter-store outage policy | Why |
| :--- | :--- | :--- |
| **Checkout & authenticated core APIs** | **Fail open** (plus local safety cap) | Rejecting paying users because Redis stalled creates a worse outage than briefly relaxing quotas. |
| **Public catalog / browse reads** | **Fail open** (CDN absorbs spikes) | Edge cache shields origin; availability beats strict per-IP fairness. |
| **Auth / OTP / password reset** | **Fail closed** (or strict local fallback) | Unlimited credential stuffing or SMS pumping is a direct security and cost loss. |
| **Paid third-party metered calls** | **Fail closed or hard local budget** | Prevents runaway vendor invoices during a counter outage. |

## Load shedding

### Priority and criticality tiers

When capacity shrinks, drop low-value traffic first instead of hurting every caller equally. [Google SRE](https://sre.google/sre-book/handling-overload/) standardizes four RPC criticality classes and propagates them automatically down call chains:

| Tier | Northloom mapping | Shed order | Provisioning rule |
| :--- | :--- | :--- | :--- |
| `CRITICAL_PLUS` | Payment capture, order confirmation | Last (never unless task is dying) | Full peak + reserve margin |
| `CRITICAL` | Cart updates, checkout page, auth | 3rd | Full expected peak |
| `SHEDDABLE_PLUS` | Recommendations, personalization, async exports | 2nd | Partial unavailability acceptable |
| `SHEDDABLE` | Search autocomplete, analytics beacons, batch crawls | First | Drop immediately on overload |

[Stripe](https://stripe.com/blog/rate-limiters) implements the same caller-vs-fleet split with four limiters in series: (1) request rate limiter, (2) concurrent requests limiter, (3) **fleet usage load shedder** (reserves a slice of capacity — ~20% in their published design — for critical calls like `Charges.create` and sheds non-critical traffic with `503`), and (4) **worker utilization shedder** (sheds GETs and test mode when worker pools approach saturation).

### CoDel and LIFO queue shedding

Under overload a FIFO queue works against you: the oldest request is the most likely to have already timed out at the caller, yet the server spends CPU completing work nobody will read.

- **LIFO queue order:** when a queue builds, pop the *newest* request first — it has the most remaining deadline budget and highest chance of completing usefully. Drop expired tail entries fast.
- **CoDel (Controlled Delay, [RFC 8289](https://www.rfc-editor.org/rfc/rfc8289)):** tracks the *minimum* sojourn time (time spent waiting in queue) over a sliding `interval`. Unlike fixed queue-length limits, CoDel handles transient bursts naturally: it sheds only when minimum queue delay stays continuously above `target` for a full `interval`. RFC 8289 defaults to `target = 5 ms` / `interval = 100 ms` for network packet queues; RPC queues tune those bounds to the endpoint's latency budget (for checkout workers, something like `target = 25–50 ms` and `interval = 250–500 ms` is a reasonable starting guess).

### Adaptive concurrency limits and client-side throttling

Static concurrency caps drift whenever instances resize or upstream latency changes. Two adaptive mechanisms track capacity automatically:

1. **Server-side gradient / adaptive concurrency** ([Envoy adaptive concurrency filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter), [Netflix Concurrency Limits](https://github.com/Netflix/concurrency-limits)): estimates the healthy no-load RTT (`min_rtt`) via periodic sampling and adjusts the in-flight concurrency limit as measured latency deviates from `min_rtt` (Envoy scales it by a gradient of roughly `min_rtt / sample_rtt`; the underlying intuition is Little's Law, `L = λW`). When latency climbs past the tolerance band, concurrency shrinks automatically until queueing clears.
2. **Client-side adaptive throttling** ([Google SRE *Handling Overload*](https://sre.google/sre-book/handling-overload/)): each client keeps a rolling **2-minute** window of `requests` and `accepts`. Once `requests` exceeds `K × accepts` (typically `K = 2`, or `K = 1.1` when rejection cost approaches serving cost), the client sheds locally with probability:

```text
p_reject = max(0, (requests - K × accepts) / (requests + 1))
```

Local shedding prevents overloaded servers from spending 100% of CPU just returning `503` responses.

## What to tell the client

A bare `429` or `503` with no timing hint forces blind retries that keep the limiter saturated.

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 12
RateLimit-Policy: "checkout";q=1000;w=60, "burst";q=25;w=1
RateLimit: "checkout";a=0;w=12
Content-Type: application/problem+json

{
  "type": "https://iana.org/assignments/http-problem-types#quota-exceeded",
  "title": "Request cannot be satisfied as assigned quota has been exceeded",
  "violated-policies": ["checkout"]
}
```

| Header / status | Specification | Key rule |
| :--- | :--- | :--- |
| **`429 Too Many Requests`** | [RFC 6585 §4](https://www.rfc-editor.org/rfc/rfc6585) | Caller exceeded a quota or secondary rate rule. |
| **`503 Service Unavailable`** | [RFC 9110 §15.6.4](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.4) | Fleet or dependency overload (load shedding). |
| **`Retry-After`** | [RFC 9110 §10.2.3](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3) | Prefer **delta-seconds** (`12`) over HTTP-date to eliminate client clock skew. |
| **`RateLimit-Policy` / `RateLimit`** | [`draft-ietf-httpapi-ratelimit-headers-12`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/) (active, updated `2026-11-20`, expires `2027-05-24`; [RFC 9651](https://www.rfc-editor.org/rfc/rfc9651) Structured Fields) | Separates policy (`q` quota, `w` window seconds) from current state (`a` available, `w` effective window seconds). It is still a draft and field names have changed: draft-12 replaced the older `r` and `t` with `a` and `w`, and added a cost parameter (`c`) and a `RateLimit-Partition` field. |
| **`X-RateLimit-*` (legacy)** | De facto (GitHub, Discord, older SDKs) | Emit alongside draft-12 only when existing SDKs require it; document precedence clearly. |

The problem type in the example comes from the same draft, and the body format is [RFC 9457 problem details](https://www.rfc-editor.org/rfc/rfc9457).

**Client retry contract:**

1. Honor `Retry-After` strictly — never retry before the interval elapses.
2. Add small random jitter (for example, `±10%` or full jitter) so synchronized callers do not wake up on the same millisecond.
3. Read `RateLimit: ...;a=...;w=...` proactively and pace outbound concurrency *before* hitting `a=0`.
4. Cap retries per request (Google SRE: max 3 attempts) and enforce a **10% per-client retry budget** (`retries / (requests + retries) < 0.10`), retrying only one layer above the rejecting hop.

## Where to put the limits

Apply independent defenses at each layer that can fail. The narrowest applicable limit wins.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    C["Client"] --> E["Edge: CDN and WAF<br/>approximate per-PoP limits"]
    E --> G["API gateway<br/>per-caller quotas: 429"]
    G --> S["Service<br/>priority shedding: 503"]
    S --> D["Database and vendors<br/>paced writes, bounded pools"]
    G <--> R[("Counter store")]
```

| Layer | Enforces | Algorithm | Failure posture | Example |
| :--- | :--- | :--- | :--- | :--- |
| **1. Edge (CDN / WAF)** | Bot spikes, anonymous IP scraping, login abuse | Approximate per-PoP sliding window / Count-Min Sketch | Allow static browse; challenge suspicious flows | [Cloudflare WAF rate limiting rules](https://developers.cloudflare.com/waf/rate-limiting-rules/), [Pingora `pingora-limits`](https://blog.cloudflare.com/how-pingora-keeps-count/) |
| **2. API Gateway** | Per-tenant, per-user, per-method quotas | Token Bucket or Sliding Window Counter (Redis/Valkey Lua) | Fail open for core revenue; fail closed for auth/costly ops | [AWS API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-request-throttling.html) (4 precedence levels), [Envoy global RLS](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/other_features/global_rate_limiting) |
| **3. Service runtime** | Local CPU/thread protection, priority degradation | Adaptive concurrency + criticality tiers + CoDel/LIFO queue | Shed `SHEDDABLE` first with `503` | [Stripe 4-layer stack](https://stripe.com/blog/rate-limiters), [Google SRE](https://sre.google/sre-book/handling-overload/) |
| **4. Database / external API** | Write pacing, connection ceiling, vendor caps | Queue-based Leaky Bucket + bounded pool | Backpressure upstream / enqueue async retries | [NGINX `limit_req`](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html) (without `nodelay`), PgBouncer / pool caps |

### Published vendor limits

- **AWS API Gateway** ([throttling docs](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-request-throttling.html), [quotas](https://docs.aws.amazon.com/apigateway/latest/developerguide/limits.html)): best-effort token bucket across 4 levels (narrowest wins: usage plan → stage method → account per Region → AWS Regional limit). Regional account defaults are documented at `10,000 RPS / 5,000 burst` (`2,500 / 1,250` in select Regions; verify your target Region's current Service Quotas entry).
- **GitHub REST API** ([rate limit docs](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)): layers primary hourly quotas (`60/hr` unauthenticated per IP, `5,000/hr` authenticated PAT/OAuth/App, `15,000/hr` Enterprise Cloud App installation) under secondary per-minute and concurrency caps to block short bursts even when hourly budget remains.
- **Discord REST API** ([rate limit docs](https://docs.discord.com/developers/topics/rate-limits)): dynamic per-bucket quotas signaled via `X-RateLimit-Bucket`, a separate `50 req/s` global cap per bot/IP, and an invalid-request cap (`10,000` `401`/`403`/`429` responses per `10 min` per IP) to stop abusive polling.
- **Stripe** ([rate limiters blog](https://stripe.com/blog/rate-limiters), [rate limits docs](https://docs.stripe.com/rate-limits)): separates caller quotas (rate + concurrency) from fleet protection (reserve capacity + worker shedder), with per-layer feature flags and dark-launch rollout.

## Worked example: Northloom

The assumed load is a `100,000/min` browse peak, a `1,000/min` checkout peak and a hostile scraper surge of `300,000/min`.

| Traffic class | Peak (`per min`) | Algorithm and layer | Key | Outage policy | Response |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Checkout (`POST /orders`)** | `1,000` | Global token bucket as a route guard (`burst=25`, refill above `16.7/s` for headroom) plus a small per-user sliding window at the gateway; `CRITICAL_PLUS` at the service | route, and `user_id` | **Fail open** (keep local safety cap) | `429` + `Retry-After` (delta-seconds) + `RateLimit` fields; `503` on fleet saturation |
| **Public API (partner reads/writes)** | `6,000` per partner tier | Sliding Window Counter (Redis/Valkey Lua + `{tenant}` hash tag) | `api_key × route_group` | **Fail open** on reads; **fail closed** on metered external writes | `429` + `RateLimit-Policy` + `RateLimit` + `Retry-After` |
| **Anonymous catalog & bot surge** | `100,000`, surge `300,000` | Edge per-PoP Sliding Window / Count-Min Sketch; `SHEDDABLE_PLUS` recs at Service | Sanitized edge IP + TLS/bot signals | **Fail open** for cached browse; challenge/block high-score bots | `429` or managed challenge; `503` for shed recommendations (stale fallback is fine) |
| **Auth / OTP / password reset** | `5` per IP, `3` per account | Sliding Window Log (low volume, exact) | Sanitized edge IP + normalized account hash | **Fail closed** (or strict local cap) | `429` + uniform body (avoid account enumeration) + `Retry-After` |

*What would change this:* with active-active checkout across regions, replace the single-region Redis script with per-region token buckets sized by regional share, reconciled asynchronously. A cross-region round trip on every checkout is too expensive.

## Running it in production

### Failure modes and mitigations

| Failure mode | Mechanism | Mitigation |
| :--- | :--- | :--- |
| **Boundary burst (`2×`)** | Fixed window resets hard on clock edge; callers double traffic across `:59 → :00`. | Migrate to Sliding Window Counter or Token Bucket; or stack a per-second cap beneath per-minute. |
| **Hot-key counter** | One global key or viral tenant pins a single Redis/Valkey shard CPU core. | Shard hot global keys (`K` sub-keys sampled randomly or local-burst hybrid like Envoy), keep per-tenant keys isolated via `{hash_tag}`. |
| **Clock skew / timestamp wobble** | Mixed app clocks make `Retry-After` HTTP-date or derived `reset_at` jump backward/forward. | Emit `Retry-After` as delta-seconds; store `reset_at` inside Redis at window creation (GitHub fix). |
| **Retry-into-429 storm** | Bare `429` or aggressive SDK loops multiply traffic and pin limiter CPU at 100%. | Always emit `Retry-After`; add client jitter + 10% retry budget; cache blocked flags at the edge to reject cheaply. |
| **Misconfigured IP behind NAT / CDN** | Keying on raw `X-Forwarded-For` lets attackers spoof headers; keying on egress proxy IP blocks all users behind one NAT/CDN. | Strip caller-supplied forwarding headers at the edge; trust only the edge-injected client IP; prefer `user_id` / `api_key` post-auth. |
| **Cardinality explosion** | Keying on `request_id`, UUID query params, or full URLs exhausts Redis memory. | Restrict keys to bounded dimensions (`tenant`, `user_id`, `ip`, `route_group`); always set explicit TTLs inside the Lua script. |
| **Failing closed on limiter outage** | Counter store stalls → every request returns `429`/`503`. | Default to fail open with circuit-breaker bypass for revenue/browse paths; reserve fail closed for auth/costly abuse surfaces. |

### Rollout and rollback (shadow mode first)

1. **Shadow mode (dark launch):** run the limiter inline on all production traffic, record would-reject decisions and sample keys, never block. This is where NAT collisions and bad keys show up.
2. **Headers only:** emit `RateLimit-Policy` and `RateLimit` without rejecting, so client SDKs can start pacing.
3. **Canary enforcement:** `5% → 25% → 100%`, or lowest-criticality routes first, with a per-rule kill switch.
4. **Rollback:** flip the rule back to shadow mode if false-positive `429`s exceed your budget (say `0.1%` of signed-in users), checkout conversion drops, or the limiter adds more than a few milliseconds at p99. No data migration is involved; counters expire by TTL.

### What to watch

Starting targets: checkout availability unaffected by catalog or bot surges, limiter overhead at p99 around `3 ms` or less, and an API that stays up when you cut one pod off from the counter store. Test the last one on purpose.

| Signal | Label breakdown | Alert / action |
| :--- | :--- | :--- |
| `ratelimit_decisions_total` | `layer`, `policy`, `outcome={allow,reject,shadow_reject,fail_open}` | Page on sustained `fail_open > 0`; watch sudden `reject` spikes for bot waves or mis-keying. |
| `loadshed_drops_total` | `service`, `criticality`, `reason={concurrency,codel,cpu}` | Page if `CRITICAL` or `CRITICAL_PLUS` drops exceed `0` for `> 1 min`. |
| `ratelimit_check_duration_ms` | `layer`, `store` (p50/p95/p99) | Warn when Redis Lua p99 exceeds `3 ms`; inspect hot-key CPU or network saturation. |
| `queue_sojourn_time_ms` | `service`, `pool` (min/p95) | Tracks CoDel trigger proximity before tail latency collapses. |
| `ratelimit_top_keys` (sampled) | `policy`, `key_prefix` (cardinality-safe) | Diagnoses single-tenant abuse vs shared-NAT false positives without exploding Prometheus cardinality. |

## References

### Standards and RFCs

- [RFC 6585 — *Additional HTTP Status Codes* (§4 `429 Too Many Requests`)](https://www.rfc-editor.org/rfc/rfc6585) — Nottingham & Fielding (2012).
- [RFC 9110 §10.2.3 — `Retry-After`](https://www.rfc-editor.org/rfc/rfc9110#section-10.2.3) and [§15.6.4 — `503 Service Unavailable`](https://www.rfc-editor.org/rfc/rfc9110#section-15.6.4) — HTTP Semantics.
- [IETF `draft-ietf-httpapi-ratelimit-headers-12`](https://datatracker.ietf.org/doc/draft-ietf-httpapi-ratelimit-headers/) — active WG draft defining `RateLimit-Policy` and `RateLimit` (updated `2026-11-20`, expires `2027-05-24`).
- [RFC 9651 — *Structured Field Values for HTTP*](https://www.rfc-editor.org/rfc/rfc9651) — serialization format for IETF `RateLimit` headers.
- [RFC 9457 — *Problem Details for HTTP APIs*](https://www.rfc-editor.org/rfc/rfc9457).
- [RFC 8289 — *Controlled Delay (CoDel) Active Queue Management*](https://www.rfc-editor.org/rfc/rfc8289) — Nichols, Jacobson, McGregor, Iyengar (2018).

### Overload, load shedding, and algorithms

- [Google SRE Book — *Handling Overload*](https://sre.google/sre-book/handling-overload/) — criticality tiers, utilization signals, client-side adaptive throttling (`K = 2`), retry budgets (`10%`), and connection load.
- [Netflix `concurrency-limits`](https://github.com/Netflix/concurrency-limits) — adaptive concurrency limiters based on Little's Law and RTT gradients.
- [Cloudflare — *How we built rate limiting capable of scaling to millions of domains*](https://blog.cloudflare.com/counting-things-a-lot-of-different-things/) — Sliding Window Counter empirical accuracy (`0.003%` error across 400M requests) and per-PoP architecture.
- [Cloudflare — *How Pingora keeps count*](https://blog.cloudflare.com/how-pingora-keeps-count/) — Count-Min Sketch in `pingora-limits`.

### Vendor and infrastructure documentation

- [AWS API Gateway — *Throttle requests to your REST APIs*](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-request-throttling.html) and [Quotas](https://docs.aws.amazon.com/apigateway/latest/developerguide/limits.html) — hierarchical token bucket precedence and defaults.
- [Envoy — *Global Rate Limiting*](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/other_features/global_rate_limiting), [Local Rate Limit Filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/local_rate_limit_filter), [Adaptive Concurrency Filter](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_filters/adaptive_concurrency_filter), and [`envoyproxy/ratelimit`](https://github.com/envoyproxy/ratelimit).
- [Cloudflare — *WAF Rate Limiting Rules*](https://developers.cloudflare.com/waf/rate-limiting-rules/).
- [Stripe — *Scaling your API with rate limiters*](https://stripe.com/blog/rate-limiters), [Rate limits docs](https://docs.stripe.com/rate-limits), and [Brandur Leach — *Redis Cluster migration*](https://brandur.org/redis-cluster).
- [GitHub Engineering — *Sharded, replicated rate limiter in Redis*](https://github.blog/engineering/infrastructure/how-we-scaled-github-api-sharded-replicated-rate-limiter-redis/) and [REST API rate limits docs](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
- [NGINX — `ngx_http_limit_req_module`](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html) — leaky bucket, `burst`, and `nodelay`.
- [Redis — *Programmability with Lua*](https://redis.io/docs/latest/develop/interact/programmability/eval-intro/) — atomic `EVAL` / `EVALSHA` execution.
- [Discord — *REST API Rate Limits*](https://docs.discord.com/developers/topics/rate-limits) — per-bucket limits, global cap, and invalid-request budget.
