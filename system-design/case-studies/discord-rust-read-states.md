---
title: "Discord: Rewriting Read States from Go to Rust"
description: "Why Discord rewrote their Read States service from Go to Rust — Go's garbage collector caused unavoidable 2-minute latency spikes by scanning millions of live cache entries, and Rust's ownership model eliminated them entirely."
date: 2026-10-15
lastVerified: 2027-01-02
tags: ["case-study", reliability, performance, rust, go, "garbage-collection"]
---
# Discord: Rewriting Read States from Go to Rust

How Discord eliminated periodic latency spikes in a hot-path service by rewriting it from Go to Rust—and why the garbage collector, not the application code, was the bottleneck. The Read States service tracks which channels every user has read across billions of states, and its performance directly affects every connection, every message send, and every message acknowledgment on the platform.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Go["Go Implementation (~2017-2019)"]
        direction TB
        GoLRU["LRU Cache\n(HashMap, tens of millions of entries)"]
        GoGC["Go GC\ntri-color mark-and-sweep"]
        GoCass[("Cassandra")]
        GoLRU --> GoCass
        GoGC -.->|"scans entire cache\nevery ~2 min"| GoLRU
    end

    subgraph Rust["Rust Implementation (2019+)"]
        direction TB
        RustLRU["LRU Cache\n(BTreeMap, 8M entries)"]
        RustDrop["Ownership + Drop\ndeterministic deallocation"]
        RustCass[("Cassandra")]
        RustLRU --> RustCass
        RustDrop -.->|"freed immediately\non eviction"| RustLRU
    end

    Go ==>|"Rewrite ~May 2019"| Rust
```

*Discord's Read States service before and after the Rust rewrite. The Go GC had to scan the entire LRU cache every 2 minutes; Rust's ownership model frees evicted entries immediately with zero scanning overhead.*

## Overview

Discord's [Read States service](https://discord.com/blog/why-discord-is-switching-from-go-to-rust) is a cache-heavy, latency-sensitive system that tracks per-user, per-channel read positions across billions of states. The Go implementation suffered periodic latency spikes every ~2 minutes—not because of application bugs, but because Go's garbage collector must scan the entire live heap to determine reachability, and the service held tens of millions of live objects in an LRU (Least Recently Used) cache.

The difference in one table:

| Aspect               | Go (GC-managed)                                                     | Rust (ownership-managed)                             |
| -------------------- | ------------------------------------------------------------------- | ---------------------------------------------------- |
| Cache eviction       | Entry becomes garbage; freed at next GC cycle                       | Entry freed immediately when owner goes out of scope |
| Live heap scanning   | Every GC cycle scans all live objects—cost is linear with live heap | No scanning—no GC exists                             |
| Forced periodic GC   | sysmon forces GC every 2 min minimum                                | N/A                                                  |
| Cache size trade-off | Larger cache = worse GC pauses                                      | Larger cache = better hit rate, zero GC cost         |
| Latency pattern      | Sawtooth with periodic spikes                                       | Flat and deterministic                               |

The transferable insight: for services with large in-memory caches (millions of live objects), GC cost scales with _live_ heap size, not garbage volume. Tuning GOGC, shrinking the cache, or partitioning cannot remove this cost. The structural fixes are to hide the data from the collector (off-heap or pointer-free layouts) or to remove the collector; Discord chose the latter. Rust's ownership model provides deterministic deallocation at the exact point where the application knows the data is dead, with zero runtime overhead.

## Context

### The System

Discord's Read States service tracks which channels and messages each user has read. There is one Read State per user per channel. Discord's blog post explicitly names only one field — an **@mention counter** — and notes each Read State carries "several counters that need to be updated atomically and often reset to 0". The product behavior implies at minimum:

- A **last-acknowledged message reference** (a Snowflake ID, Discord's 64-bit ID that encodes timestamp, worker and sequence number) — drives the unread indicator (white dot on channels)
- A **mention counter** — drives the @mention badge counts on servers and channels
- Channel scoping (one Read State per user per channel)

This data powers the unread indicator, @mention badges, and notification state across all devices.

The service sits in the **hot path** of three critical flows:

1. **User connection**: the WebSocket `READY` event includes the full read states array
2. **Message send**: updates mention counts for @mentioned users
3. **Message acknowledgment**: updates the last-acknowledged message ID when a user reads a channel

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Hot-path callers"]
        direction TB
        Ready["Gateway READY\n(every WebSocket connect)"]
        Send["Message send\n(updates @mention counts)"]
        Ack["Message ack\n(updates last_message_id)"]
    end

    subgraph Node["Read States server node"]
        direction TB
        API["RPC handler"]
        LRU["In-process LRU cache\ntens of millions of entries"]
        Batcher["Dirty-entry batcher\ncommit +30s after update"]
        API --> LRU
        LRU --> Batcher
    end

    DB[("Cassandra\nbillions of Read States")]

    Ready --> API
    Send --> API
    Ack --> API
    Batcher -->|"~tens of thousands\nwrites/s"| DB
    LRU -.->|"miss → load"| DB
    LRU -.->|"eviction → flush"| DB
```

*Single Read States server node — clients hit an in-process LRU cache holding tens of millions of Read States, with deferred and eviction-time writes flushing to Cassandra.*

### Scale at the Time of Rewrite (~2019)

| Metric                                  | Value                 |
| --------------------------------------- | --------------------- |
| Total read states                       | Billions              |
| Read states per server node (LRU cache) | Tens of millions      |
| Cache updates per second                | Hundreds of thousands |
| Database writes per second              | Tens of thousands     |
| Backing store                           | Cassandra             |

### Architecture

Each Read States server node maintains an in-memory LRU cache backed by Cassandra:

1. **Read path**: Check the LRU cache first. On cache miss, load from Cassandra and insert into the cache.
2. **Write path**: Update the Read State atomically in the LRU cache. Schedule a Cassandra write 30 seconds in the future (batching dirty entries).
3. **Eviction path**: When the LRU evicts an entry, commit it to Cassandra immediately before freeing memory.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant App as Caller
    participant Svc as Read States
    participant LRU as LRU cache
    participant Q as Defer queue
    participant DB as Cassandra

    Note over App,DB: Read path — microsecond cache hits, fall back to Cassandra on miss
    App->>Svc: Get(user_id, channel_id)
    Svc->>LRU: lookup
    alt hit
        LRU-->>Svc: Read State
    else miss
        Svc->>DB: SELECT
        DB-->>Svc: Read State
        Svc->>LRU: insert (may evict tail)
    end
    Svc-->>App: Read State

    Note over App,DB: Write path — atomic in-cache update, defer Cassandra write by 30s
    App->>Svc: Update(user_id, channel_id, Δ)
    Svc->>LRU: atomic update
    Svc->>Q: schedule commit at now + 30s
    Svc-->>App: ack (microseconds)
    Q->>DB: batched write (when timer fires)

    Note over LRU,DB: Eviction path — flush before freeing memory
    LRU->>DB: write evicted entry
    LRU->>LRU: free entry (Go: GC later · Rust: Drop now)
```

*Read, write, and eviction paths through one Read States node. The write path acks the caller in microseconds and defers the Cassandra round-trip; eviction flushes before freeing memory.*

> [!NOTE]
> A predecessor Redis-cluster implementation is mentioned in the Hacker News discussion of the post (by a commenter writing as a Discord engineer), not in the primary blog. Treat it as supplementary context rather than a load-bearing claim.

### Constraints

- **Latency budget**: Microseconds for cache hits. The cache is in-process; an external cache like Redis or Memcached would add a network round trip to every lookup.
- **Cache size**: The LRU must hold millions of entries per node—fewer entries mean more cache misses and more Cassandra reads, directly increasing tail latency.
- **Availability**: Read States is accessed on every connection and every message—any degradation is immediately visible to all users.

## The Problem

### Symptoms

The Go implementation exhibited a distinctive **sawtooth latency pattern**: every roughly 2 minutes, response times spiked from microseconds into the **tens of milliseconds**, with corresponding CPU spikes. The pattern was perfectly periodic, independent of traffic volume, and affected every node identically.

> [!NOTE]
> Discord's blog reports the spikes as charts rather than precise percentile values. The pattern—periodic spikes correlated with GC, latency two-to-three orders of magnitude above baseline—is what matters; the exact magnitudes are visual reads from the published graphs.

```mermaid
%%{init: {'htmlLabels': false}}%%
xychart-beta
    title "Read States response time: Go (sawtooth) vs Rust (flat)"
    x-axis "Time (minutes)" [0, 1, 2, 3, 4, 5, 6]
    y-axis "Response time (ms)" 0 --> 50
    line "Go (forced GC every 2 min)" [1, 35, 1, 40, 1, 30, 1]
    line "Rust (no GC)" [0.5, 0.6, 0.5, 0.5, 0.6, 0.5, 0.5]
```

*Stylized read of Discord's published charts: Go's response time spikes into the tens of milliseconds every ~2 minutes; the Rust port's response time stays flat in the sub-millisecond range with no GC cycles.*

### Root Cause Analysis

**Investigation process:**

1. **Profiling the application**: Discord's engineers confirmed the service itself was well-optimized—minimal allocations, efficient data structures, and tight code paths. The spikes did not correlate with any application-level event.
2. **Correlating with GC activity**: The spikes aligned exactly with Go's garbage collection cycles. CPU usage spiked during GC, and latency returned to baseline once GC completed.
3. **The "aha" moment**: The spikes were not caused by a large volume of garbage to collect. They were caused by the GC **scanning the entire live heap**—tens of millions of LRU cache entries—to determine which memory was reachable.

**The actual root cause**: Go's tri-color mark-and-sweep GC (Garbage Collector) must trace every pointer in every live object during the mark phase. The cost of this phase is **linear with live heap size**, not garbage volume. With tens of millions of cache entries, the mark phase consumed significant CPU even though the amount of actual garbage was minimal.

"Tri-color" describes how marking keeps its place: objects start white (not yet seen), turn grey when discovered and black once everything they point to has been scanned. Whatever is still white at the end is garbage. Every surviving object therefore has to be visited to prove it survives. If goroutines allocate faster than the marker keeps up, the runtime also drafts them into marking work (**GC assist**), which lands directly on request latency.

### Why the 2-Minute Cycle Was Inescapable

Go's runtime includes a background monitor goroutine (`sysmon`) that forces a garbage collection if none has occurred in the last 2 minutes. The trigger is the [`forcegcperiod` variable](https://github.com/golang/go/blob/release-branch.go1.9/src/runtime/proc.go) defined as `2 * 60 * 1e9` nanoseconds in `runtime/proc.go`—the forced collection Discord's engineers found while digging through the Go source ([Howarth, 2020](https://discord.com/blog/why-discord-is-switching-from-go-to-rust)). Even if the service allocates almost no new memory—meaning the heap-growth-based GOGC trigger never fires—`sysmon` forces a full GC every 2 minutes regardless.

For a service with a massive live heap and minimal garbage production, this creates an unavoidable periodic penalty: the forced GC must walk the entire live heap even when there is almost nothing to collect.

### Go GC Tuning Attempts

Discord's team exhaustively tuned the Go runtime before considering a rewrite:

| Approach                                                                              | Result                                                                                                                              |
| ------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Dynamic GOGC tuning** (built an endpoint to adjust GC target percentage on the fly) | No improvement—the service produced too little garbage for GOGC thresholds to matter; the 2-minute forced GC was always the trigger |
| **Reducing LRU cache capacity**                                                       | Smaller GC spikes, but **higher p99 latency**—fewer cache entries meant more cache misses and more Cassandra reads                  |
| **Partitioning into many smaller LRU caches** per node                                | Spread GC overhead but did not eliminate it; total scan time remained proportional to total live objects                            |
| **Upgrading Go versions** (tested Go 1.8, 1.9, 1.10)                                  | No measurable improvement on this workload                                                                                          |
| **Off-heap data structures** (not mentioned in Discord's post)                       | A theoretical alternative; it would give up Go's memory safety guarantees and make code harder to maintain                          |

The team was running **Go 1.9.2** (October 2017). Go 1.12 (February 2019) later improved sweep performance for heaps with a large fraction of live data, but sweep is not the mark-phase cost described here, and Discord's post reports testing only 1.8, 1.9, and 1.10.

### Why It Wasn't Obvious

- **The service was "hyper hand-tuned"**: minimal allocations, efficient data structures and tight code paths. The problem was in the runtime, not the application code.
- **Go's collector is mostly concurrent**: marking runs alongside application goroutines, so the cost appears as CPU tax and GC assist work rather than one long pause.
- **A smaller cache made things worse**: fewer live objects meant cheaper scans, but the lower hit rate pushed more traffic to Cassandra.

## Options Considered

Discord's post describes Go tuning and the Rust rewrite; the comparison with an external cache and with memory ballast below is this article's reconstruction.

### Option 1: Continue Tuning Go

**Approach:** Further optimize the Go implementation—potentially using memory ballast (a large unused allocation that raises the heap baseline so collections trigger less often, popularised by Twitch), upgrading to newer Go versions with improved GC, or restructuring data to minimize pointer density.

**Pros:**

- No language migration risk
- Team already had Go expertise
- Twitch's memory ballast technique cut GC cycles by ~99% (on a high-allocation, small-heap API service, a different problem from this one)

**Cons:**

- The fundamental problem (GC scan cost proportional to live pointer-bearing heap) cannot be eliminated while the cache stays visible to the collector
- Memory ballast is a workaround, not a fix—it delays GC but does not reduce scan cost
- Larger cache capacity (the primary performance lever) would always be penalized by GC

**Why not chosen:** The team had already exhausted the primary tuning knobs. Even with ballast or newer Go versions, any service holding millions of live objects would pay a GC tax proportional to those objects. The problem was architectural, not configurational.

### Option 2: External Cache (Redis/Memcached)

**Approach:** Move the LRU cache out of the application process into a dedicated caching layer.

**Pros:**

- Eliminates in-process GC pressure
- Proven technology at scale

**Cons:**

- Adds a network round trip to every cache operation
- Read States requires microsecond-level latency for cache hits—external caches cannot provide this
- Increases operational complexity (another service to manage)
- Atomic counter updates become distributed operations

**Why not chosen:** The service's latency requirements made external caching nonviable. Discord had previously cached this data in a Redis cluster and hit scaling issues; according to [a Discord engineer on Hacker News](https://news.ycombinator.com/item?id=22238335), the Read States service exists because of them.

### Option 3: Rewrite in Rust

**Approach:** Port the service to Rust, leveraging its ownership model for deterministic memory management without GC.

**Pros:**

- Zero GC overhead—cache entries freed immediately on eviction
- Larger cache capacity improves hit rate without GC penalty
- Rust's type system and ownership model provide memory safety without runtime cost
- Discord already had positive experience with Rust (Elixir NIFs, video encoding pipeline)

**Cons:**

- Team needed to learn Rust (steeper learning curve than Go)
- Async Rust was immature in early 2019 (pre-stabilization of async/await)
- Smaller ecosystem than Go for certain libraries

**Why chosen:** Rust eliminates the structural cause of the problem. In Go, evicted cache entries linger as garbage until GC runs; in Rust, they are freed at the exact point of eviction via the `Drop` trait. There is no periodic scanning of live objects because there is no GC.

## Implementation

### Architecture: Before and After

The service architecture remained conceptually identical—an LRU cache backed by Cassandra with the same read/write/eviction paths. The critical difference was in memory management behavior.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Go["Go"]
        G1["LRU cache evicts an entry"] --> G2["Entry is now garbage"] --> G3["A later GC cycle marks the\nwhole live heap, then frees it"]
    end
    subgraph Rust["Rust"]
        R1["LRU cache evicts an entry"] --> R2["Last owner goes out of scope"] --> R3["Drop frees it at once"]
    end
```

### Technical Details

#### Why Rust's Ownership Model Solves This

In Go, when a cache entry is evicted from the LRU, the memory is not freed. The entry becomes _garbage_—memory that is no longer referenced but has not been reclaimed. The GC must scan the entire heap during the mark phase to confirm this. With tens of millions of live entries, the scan takes significant CPU time.

In Rust, memory is managed through ownership:

1. Each value has exactly one owner (a variable or data structure field)
2. When the owner goes out of scope, the compiler inserts a `Drop` call that frees the memory
3. There is no runtime scanner, no mark phase, no periodic GC

For the LRU cache, this means: when an entry is evicted, ownership transfers out of the cache. When the eviction function returns and the local variable goes out of scope, `Drop` runs and the memory is freed—at that exact instruction, deterministically.

#### Data Structure: HashMap to BTreeMap

The initial Rust port used a `HashMap` internally for O(1) lookups in the LRU cache, mirroring the Go implementation. After profiling, the team switched to a `BTreeMap` (B-tree with O(log n) lookups):

- **HashMaps** pre-allocate many empty slots to maintain their load factor. With millions of entries, the unused slot overhead was significant.
- **BTreeMaps** store entries in nodes, allocating only what is needed. The memory savings were substantial at the scale of millions of entries.
- The O(log n) lookup cost was acceptable because the constant factors are small and B-tree nodes give reasonable cache locality.

A nuance from [`jhgg` on Hacker News](https://news.ycombinator.com/item?id=22238335): the structure is a map of maps. The root is still a `HashMap`, pre-allocated to its maximum size; only the smaller inner maps are `BTreeMap`s.

#### Async Runtime: Tokio

The Rust rewrite used the **Tokio** async runtime. In early 2019, Rust's `async`/`await` syntax was not yet stabilized (it shipped in Rust 1.39, November 2019). The community libraries that offered async on stable Rust required, in the post's words, "a significant amount of ceremony and the error messages were extremely obtuse", so the team committed to nightly Rust and its new async features instead.

After launch, Tokio released version 0.2—a major rewrite of the runtime. Discord upgraded and received CPU performance improvements for free, without any application code changes.

A Discord engineer (HN handle `jhgg`), writing in 2022 about Rust at Discord generally, contrasted Rust's futures and channels with Go: bounded concurrency with a timeout composes in a few lines without passing a `context.Context` through goroutines, and sending on a channel with no receiver returns an error rather than blocking forever and leaking the goroutine.[^hn-jhgg]

#### Post-Launch Optimizations

After the initial port, the team made several optimizations that the Rust implementation enabled:

1. **Increased cache capacity to 8 million entries**: In Go, larger caches meant worse GC pauses. In Rust, larger caches meant better hit rates with zero GC penalty. (The post's own figures are hard to reconcile: it also says there are "tens of millions of Read States" in each cache.)
2. **Optimized data structures for memory efficiency**: Reduced unnecessary copies, switched to BTreeMap.
3. **Upgraded the metrics library**: Replaced the metrics implementation with one using modern Rust concurrency primitives.
4. **Increased server memory allocation**: With GC overhead eliminated, more memory could be dedicated to the cache itself rather than reserved as GC headroom.

### Migration Strategy

The Read States service was described as "small and self-contained," making it a tractable rewrite target. The initial Rust port was completed in **May 2019**, `jhgg` [says on Hacker News](https://news.ycombinator.com/item?id=22238335) that the switch happened in mid-2019, and the blog post was published in **February 2020**.

Discord's post says the launch was "fairly seamless" thanks to load testing: they deployed to a single canary node, fixed a few missing edge cases, and then rolled out to the entire fleet. It does not describe a rollback plan.

### Challenges Encountered

- **Immature async Rust.** The team depended on nightly-only features in a fast-moving ecosystem and dealt with problems as they came. `async`/`await` reached stable in Rust 1.39 (November 2019), Tokio 0.2 followed and Tokio 1.0 arrived in December 2020, so a team starting today would not face this.
- **Learning curve.** Ownership and borrowing are a different way of thinking from a garbage-collected language. Discord's post does not dwell on it. A Discord engineer later wrote on Hacker News that Go is much easier to pick up, but that Rust's compiler checks (thread safety, for example) repay the effort.

## Outcome

### Metrics Comparison

| Metric                  | Go                               | Rust                  | Change                         |
| ----------------------- | -------------------------------- | --------------------- | ------------------------------ |
| Average response time   | Low milliseconds                 | **Microseconds**      | Order of magnitude improvement |
| Periodic latency spikes | 10–40 ms every ~2 min            | **None**              | Eliminated                     |
| Latency pattern         | Sawtooth (periodic spikes)       | **Flat line**         | Deterministic performance      |
| LRU cache capacity      | Constrained (to limit GC impact) | **8 million entries** | Unconstrained by GC            |
| CPU spike during GC     | Visible every ~2 min             | **None**              | No GC exists                   |

> [!NOTE]
> Discord's post presents before/after as charts, not percentile tables. The improvement is qualitative — flat vs. sawtooth — and the post quotes the Rust steady-state as **microseconds for average and milliseconds for the @mention max**. Large speed-up multipliers sometimes quoted for Discord's Rust work come from the earlier Elixir → Rust [`SortedSet` NIF rewrite](https://discord.com/blog/using-rust-to-scale-elixir-for-11-million-concurrent-users), not Read States; do not attribute them to this service.

### Timeline

- **~2017–2018**: Go implementation in production, periodic latency spikes observed (approximate; Discord does not publish these dates)
- **2018–early 2019**: Extensive Go GC tuning attempts (GOGC, cache partitioning, version upgrades) (approximate)
- **May 2019**: Initial Rust port completed (switched over in mid-2019)
- **February 4, 2020**: Blog post published by Jesse Howarth (Staff Software Engineer, Infrastructure)

### Unexpected Benefits

- **The cache became a pure win.** In Go, a bigger cache meant worse spikes. In Rust, more memory for the cache meant a better hit rate and fewer Cassandra reads.
- **A free Tokio upgrade.** Moving to Tokio 0.2 cut CPU use without application changes.
- **Compile-time checks.** The compiler rules out data races, which Go only detects at runtime.

## Lessons Learned

### GC cost follows the live heap, not the garbage

In Go's [tri-color mark-and-sweep collector](https://tip.golang.org/doc/gc-guide), marking has to trace the live, pointer-bearing heap. A service that holds millions of entries and allocates very little still pays for all of them on every cycle, and the forced two-minute cycle guarantees there is a cycle.

### Tune first, and know when tuning cannot work

Tuning is cheaper than rewriting, so it goes first. What justified the rewrite was understanding why each attempt failed: no setting changes the relationship between live heap and mark cost. Separate configuration problems (a wrong setting) from structural ones (how the runtime works), and write down what you tried; it is the case for the rewrite.

### Start with a small, self-contained service

Read States had clear boundaries, and Discord already ran Rust elsewhere (Elixir NIFs and the video pipeline). That is a much smaller bet than rewriting the most complex service in an unfamiliar language.

## When this applies to you

It probably does if:

- Your service keeps millions of entries in an in-process cache.
- Latency spikes follow GC cycles rather than traffic.
- GC tuning has stopped helping, and you cap the cache size to protect latency rather than because memory ran out.

It probably does not if:

- Network or database latency dwarfs any GC effect.
- The live heap is modest, or tens of milliseconds at the tail are acceptable.
- A newer runtime solves it. Go has since added sweep improvements (1.12), `GOMEMLIMIT` (1.19) and the [Green Tea garbage collector](https://go.dev/doc/go1.26) (default since 1.26), which reduces marking and scanning overhead.

Before deciding:

- Measure mark-phase duration and CPU share, not only stop-the-world pauses (`runtime/metrics` or `GODEBUG=gctrace=1`).
- Line latency spikes up against GC cycles.
- Sweep `GOGC` across its full range. If no value changes the spikes, the problem is structural.
- Compare live heap with garbage produced per cycle. A large ratio means scanning dominates.
- Try `GOMEMLIMIT` if the problem is how *often* collection runs. It does not make each scan of the live heap cheaper.
- Prototype just the cache layer in the other language, as a NIF or a small RPC service, and compare latency profiles against the cost of a rewrite.

Rust is not the only way out. C++ or Zig also free memory deterministically, and a heap the collector does not have to scan attacks the same cost.

## Discord's Broader Rust Adoption

The Read States rewrite was one step in a broader pattern of Rust adoption at Discord:

| Year  | Rust Usage                                                                                                                                                                                  |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ~2018 | **Elixir NIFs**: Sorted set implementation for member list management (adds went from 4–640 µs in the pure-Elixir version to 0.61–3.68 µs). Open-sourced as `discord/sorted_set_nif`.                                        |
| ~2019 | **Read States service** rewritten from Go. **Video encoding pipeline** for Go Live feature.                                                                                                 |
| 2022  | **Data services layer**: Rust gRPC intermediaries between API and ScyllaDB with request coalescing. **Data migration tool** for Cassandra-to-ScyllaDB migration (3.2 million records/sec; 9 days end-to-end; cluster shrunk from 177 → 72 nodes). |
| 2022  | A Discord engineer [estimated on Hacker News](https://news.ycombinator.com/item?id=31019234) that roughly 40% of requests were handled directly by Rust services.                                                                                                      |
| 2025  | **Message indexing router**: Rust/Tokio `MessageRouter` streams from Google Cloud Pub/Sub and batches for Elasticsearch.                                                                    |

Discord's stack is polyglot: **Elixir** for distributed real-time messaging (WebSocket gateways, presence, voice signaling), **Python** for the API monolith, and **Rust** for performance-critical infrastructure. The Read States rewrite demonstrated that Rust could deliver production-grade performance improvements, building organizational confidence for broader adoption.

## Takeaway

The service design did not change: an LRU cache in front of Cassandra, with the same read, write and eviction paths. What changed was who frees memory and when. For most services a garbage collector is a fine trade. When the main data structure is a very large, long-lived cache, its scan cost can become the thing that sets your latency.

## References

- [Why Discord is switching from Go to Rust](https://discord.com/blog/why-discord-is-switching-from-go-to-rust) — Jesse Howarth, Discord Engineering Blog, February 2020. Primary source for Read States migration details.
- [Using Rust to Scale Elixir for 11 Million Concurrent Users](https://discord.com/blog/using-rust-to-scale-elixir-for-11-million-concurrent-users) — Discord Engineering Blog, May 2019. Earlier Rust adoption at Discord via Elixir NIFs.
- [How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages) — Discord Engineering Blog, March 2023. Broader Rust data services architecture and Cassandra-to-ScyllaDB migration.
- [How Discord Indexes Trillions of Messages](https://discord.com/blog/how-discord-indexes-trillions-of-messages) — Vicki Niu, Discord Engineering Blog, April 2025. Rust/Tokio message indexing router.
- [Real-time Communication at Scale with Elixir at Discord](https://elixir-lang.org/blog/2020/10/08/real-time-communication-at-scale-with-elixir-at-discord/) — Elixir Blog, October 2020. Discord's overall architecture context.
- [A Guide to the Go Garbage Collector](https://tip.golang.org/doc/gc-guide) — Go official documentation. GOGC, GOMEMLIMIT, and GC cost model.
- [Go Memory Ballast: How I Learnt to Stop Worrying and Love the Heap](https://blog.twitch.tv/en/2019/04/10/go-memory-ballast-how-i-learnt-to-stop-worrying-and-love-the-heap/) — Twitch Engineering, April 2019. Memory ballast technique for Go GC tuning.
- [Go's March to Low-Latency GC](https://blog.twitch.tv/en/2016/07/05/gos-march-to-low-latency-gc-a6fa96f06eb7/) — Twitch Engineering, July 2016. Go GC pause evolution across versions.
- [Hacker News Discussion: Why Discord is switching from Go to Rust](https://news.ycombinator.com/item?id=22238335) — February 2020. Contains comments from Discord engineer "jhgg" with supplementary technical details.
- [The Rust Programming Language — Ownership](https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html) — Official Rust documentation. Ownership model and deterministic deallocation.

[^hn-jhgg]: Discord engineer `jhgg`'s comments across the [2020 Hacker News thread](https://news.ycombinator.com/item?id=22238335) and the [2022 re-post thread](https://news.ycombinator.com/item?id=31019234) on the Read States internals (~20 µs in-process processing time, futures vs. `context.Context` cancellation, channel-send error semantics). Treat as primary-source-adjacent practitioner notes, not as the canonical blog.
