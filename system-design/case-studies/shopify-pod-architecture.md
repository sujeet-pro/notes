---
title: "Shopify: Pod Architecture for Multi-Tenant Isolation at Scale"
description: "How Shopify evolved from a sharded Rails monolith to pod-based isolation — containing blast radius per failure domain, failing a pod over in about a minute, and handling 13.1 million edge requests per second at the Black Friday 2026 peak."
date: 2026-11-04
lastVerified: 2027-01-02
tags: ["case-study", architecture, "system-design", "distributed-systems", "reliability-engineering", databases, migrations]
---
# Shopify: Pod Architecture for Multi-Tenant Isolation at Scale

Shopify runs billions of dollars of weekend commerce on a single Ruby on Rails monolith by isolating the *infrastructure beneath* the monolith, not by decomposing the application above it. A **pod** is a self-contained slice of stateful infrastructure — one MySQL shard, its own Redis, its own Memcached, its own cron — that serves a subset of shops with zero cross-pod runtime dependencies. Stateless workers stay shared. The Sorting Hat (Lua on OpenResty) maps each request to its pod by injecting an `X-Sorting-Hat-PodId` header, and Ghostferry (Go, with a TLA+ specification) live-migrates a shop between pods in seconds. This note covers why pods were needed, how each moving part works, and where the pattern generalises.

```mermaid
%% Diagram: Shopify pod overview
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    subgraph "Edge / Request path"
        LB["nginx + OpenResty<br/>load balancers"] --> SH["Sorting Hat<br/>(Lua)"]
        SH -->|"X-Sorting-Hat-PodId header"| APP["Shared application workers<br/>(Kubernetes / GKE)"]
    end

    subgraph "Pod 1..N (each fully isolated)"
        MYSQL["MySQL shard"]
        REDIS["Redis"]
        MEMCACHED["Memcached"]
        CRON["Cron / job runners"]
    end

    APP -->|"shop_id routing"| MYSQL
    APP --> REDIS
    APP --> MEMCACHED
    APP --> CRON

    subgraph "Cross-pod analytics (read-only, eventually consistent)"
        CDC["Debezium CDC<br/>(~150 connectors)"] --> KAFKA["Apache Kafka"]
        KAFKA --> DW["Data warehouse<br/>(Presto)"]
    end

    MYSQL -.->|"binlog"| CDC
```

*Pod overview: stateless workers are shared, every stateful store is replicated per pod, and cross-pod data flows only through an eventually consistent CDC pipeline.*

## The design in brief

Sharding MySQL solved write throughput but left shared services, Redis above all, able to take every shop down. A pod therefore isolates the whole stateful stack, not just the database[^pods]. In return:

- **Bounded blast radius.** A pod failure affects only the shops on that pod.
- **Independent failover.** Each pod has an active and a recovery datacentre, and moves between them in about a minute.
- **Live rebalancing.** [Ghostferry](https://github.com/Shopify/ghostferry) moves shops between pods with seconds of downtime, using batch copy plus binlog tailing.
- **Noisy-neighbour control.** A very large merchant can have a pod to itself.
- **No pod-to-pod queries.** Cross-pod analytics flow through change data capture into Kafka.

[^pods]: Xavier Denis, ["A Pods Architecture to Allow Shopify to Scale"](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale), Shopify Engineering, March 2018.

## Context

### The system

Shopify is a multi-tenant e-commerce platform built on Ruby on Rails. The monolith has been in continuous operation since 2006 — never rewritten, only restructured ([Shopify Engineering, 2020](https://shopify.engineering/shopify-monolith)).

| Metric                            | Value (2018)        | Value (2024–2026)               |
| --------------------------------- | ------------------- | ------------------------------- |
| Merchants                         | 600,000+            | Millions                        |
| Database pods                     | 100+                | Not published (100+ shards as of 2021) |
| Peak edge requests                | —                   | 13.1 million/second (BFCM 2026) |
| Peak app-server requests per minute | ~4.8 million (80K req/s) | 117 million+ (BFCM 2025) |
| Ruby codebase                     | 2.8 million+ lines (2019–2020) | Larger (continuous growth) |
| Developers                        | 1,000+              | Not published                   |
| Deploys per day                   | ~40                 | ~40                             |
| Production services               | 400+                | Not published                   |

**Tech stack**: Ruby on Rails (monolith), MySQL (primary datastore, petabyte-scale), Redis, Memcached, Apache Kafka, Elasticsearch, Kubernetes on Google Kubernetes Engine (GKE), nginx + OpenResty (internal load balancing), Go and Lua (infrastructure tooling) ([Shopify Engineering, 2018](https://shopify.engineering/e-commerce-at-scale-inside-shopifys-tech-stack)). The public edge — DNS, TLS termination, CDN, DDoS — sits on Cloudflare ([Cloudflare customer story](https://www.cloudflare.com/case-studies/shopify/)); pod routing happens behind that edge on Shopify-operated nginx/OpenResty.

> [!NOTE]
> Two different "edges" coexist at Shopify and are easy to confuse. The public edge that absorbs the BFCM request firehose is Cloudflare. **Pod routing** happens one layer in, on Shopify-operated nginx + OpenResty load balancers — that is where the Sorting Hat lives. Separately, the [Oxygen runtime](https://shopify.dev/docs/storefronts/headless/hydrogen/deployments/oxygen-runtime) for Hydrogen headless storefronts is a Cloudflare Workers–based platform; it is a sibling product to the pod-based monolith, not part of it ([Shopify Engineering, 2022](https://shopify.engineering/how-we-built-oxygen)).

### The trigger

**2015**: Shopify hit the vertical scaling ceiling — it was no longer possible to buy a larger database server. The team implemented horizontal database sharding using `shop_id` as the partition key.

Sharding solved write throughput. But it introduced a new class of risk: when any individual shard failed, the operation it handled became unavailable across the *entire* platform. As shard count grew, the probability of *at least one* shard being down at any given moment increased linearly. Worse, critical shared resources — Redis for caching and session storage, Memcached for content caching — remained un-sharded. Every shop on the platform shared these instances.

### The catalytic incident: Redismageddon

A single Redis instance failure took down all of Shopify. Every shop, every storefront, every checkout — offline because of one shared component. The team had sharded MySQL for throughput, but every shard still depended on the same Redis cluster. The architecture had traded one single point of failure (the database) for another (shared caching infrastructure).

> [!NOTE]
> "Redismageddon" is Shopify's own nickname for this outage. Kir Shatrov's [2018 tech-stack post](https://shopify.engineering/e-commerce-at-scale-inside-shopifys-tech-stack) says that all shards were still using a single Redis and that its outage took down all of Shopify, without giving a date.

This incident reframed the problem. The question shifted from "how do we scale throughput?" to "how do we contain blast radius?"

### Constraints

- **No rewrite.** Shopify's monolith is the product. Rewriting to microservices was not an option for a profitable, growing platform with 1,000+ developers shipping daily.
- **Zero-downtime requirement.** Merchants depend on Shopify for revenue 24/7. Any migration must be invisible to shop owners.
- **Multi-tenancy is the business model.** Shopify runs millions of shops on shared infrastructure. The architecture must handle extreme variance in tenant load, from a single-product hobby shop to a celebrity flash sale.
- **Organisational velocity.** Roughly 400 commits merged to master daily as of 2019 ([Shopify Engineering, 2019](https://shopify.engineering/successfully-merging-work-1000-developers)). The architecture cannot slow developer productivity.

## The problem

### Symptoms

Before pods, Shopify's sharded architecture exhibited three failure patterns:

1. **Cross-tenant blast radius.** A failure in any shared resource (Redis, Memcached, load balancer config) affected every shop on the platform. The impact of a single failure had no upper bound.
2. **Noisy-neighbour amplification.** Celebrity product launches (flash sales) generate traffic spikes far above normal. When a celebrity drops a new product, the traffic spike for that one shop competes for shared Redis connections, Memcached capacity, and cron scheduling with every other merchant.
3. **Failover granularity too coarse.** Failing over the entire platform between datacentres is slow, risky, and affects all merchants. There was no way to fail over just the affected shops.

### Root cause analysis

The root cause was architectural, not operational: **sharding partitions data; it does not partition failure domains**.

After database sharding, Shopify's architecture looked like this:

```mermaid
%% Diagram: Pre-pod (sharded monolith) architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    LB["Load balancer"] --> APP["Application workers"]

    subgraph "Sharded for write throughput"
        APP --> S1["MySQL shard 1"]
        APP --> S2["MySQL shard 2"]
        APP --> SN["MySQL shard N"]
    end

    subgraph "Shared single points of failure"
        APP --> R["Shared Redis"]
        APP --> MC["Shared Memcached"]
        APP --> CRON["Shared cron / jobs"]
    end
```

*Pre-pod architecture: MySQL shards scale write throughput, but Redis, Memcached, and cron remain shared single points of failure across all tenants.*

The MySQL shards were isolated from each other, but every other stateful component was shared. A shard failure affected operations for shops on that shard. A Redis failure affected *all* shops.

**Why it wasn't obvious**: database sharding is commonly treated as a complete horizontal scaling solution. The failure mode — shared auxiliary services becoming the new bottleneck — only manifests under specific failure conditions or extreme load variance between tenants. In normal operation, shared Redis and Memcached perform well. The problem is revealed by failures and extreme spikes, not by steady-state traffic.

## Options considered

The three options below are a reconstruction of the trade-off for this note, not a published Shopify decision record. The statement about rejecting microservices is Shopify's own.

### Option 1: Full microservices decomposition

**Approach.** Break the Rails monolith into independent services, each with its own datastore and scaling characteristics.

**Pros.**

- Independent scaling per service.
- Technology flexibility per service.
- Smaller blast radius per service failure.

**Cons.**

- Massive engineering effort for a 2.8-million-line codebase with 1,000+ developers.
- Distributed-systems complexity (distributed transactions, eventual consistency, service mesh).
- Loss of Rails productivity benefits (ActiveRecord associations, shared models, unified deployment).
- Years of migration work with uncertain payoff.

**Why not chosen.** Shopify's monolith is the product — the tight coupling enables rapid feature development. Shopify chose to evolve it into a modular monolith rather than adopt microservices, on the view that microservices "would bring their own set of challenges" ([Shopify Engineering, 2019](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity)), and isolated the infrastructure beneath it.

### Option 2: Database-level multi-tenancy (separate databases per tenant)

**Approach.** Give each merchant their own database, Salesforce-style.

**Pros.**

- Perfect tenant isolation.
- Simple mental model.

**Cons.**

- Millions of separate databases is operationally untenable.
- Schema migrations across millions of databases take weeks or months.
- Connection pooling and resource management at that scale is unsolved.
- Most shops are small — a dedicated database per hobby shop wastes resources.

**Why not chosen.** The variance in merchant size makes per-tenant databases impractical. A pod containing thousands of small shops, plus a handful of dedicated pods for outsized merchants, gives better resource utilisation.

### Option 3: Pod architecture (chosen)

**Approach.** Group shops into pods. Each pod gets its own complete set of stateful infrastructure (MySQL, Redis, Memcached, cron). Stateless workers remain shared and route to the correct pod per request.

**Pros.**

- Blast radius bounded to pod size (typically thousands of shops, not millions).
- Shared infrastructure benefits retained for stateless components.
- Incremental migration — shops move between pods without downtime.
- Noisy neighbours isolated by assigning them dedicated pods.
- Failover granularity at pod level (~1 minute) instead of platform level.

**Cons.**

- Cross-pod queries prohibited — analytics and reporting need separate solutions.
- Operational complexity of managing 100+ pods.
- Migration tooling must guarantee zero data loss during shop moves.
- Global features (platform-wide analytics, admin dashboards) require CDC pipelines.

**Why chosen.** Pods solve the blast-radius problem without abandoning the monolith. The architecture constrains *where* failures propagate rather than trying to prevent them entirely.

## Implementation

### Inside a pod

The pre-pod layout is shown under [root cause analysis](#root-cause-analysis). After the change:

```mermaid
%% Diagram: Post-pod architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    LB["nginx + OpenResty"] --> SH["Sorting Hat (Lua)"]
    SH --> APP["Shared application workers"]

    subgraph "Pod 1 (multi-tenant)"
        MY1["MySQL"] --- RD1["Redis"] --- MC1["Memcached"] --- CR1["Cron"]
    end
    subgraph "Pod 2 (multi-tenant)"
        MY2["MySQL"] --- RD2["Redis"] --- MC2["Memcached"] --- CR2["Cron"]
    end
    subgraph "Pod N (dedicated to one large merchant)"
        MYN["MySQL"] --- RDN["Redis"] --- MCN["Memcached"] --- CRN["Cron"]
    end

    APP --> MY1
    APP --> MY2
    APP --> MYN
```

*Pod architecture: each pod is a complete, isolated set of stateful infrastructure. Dedicated pods serve high-traffic merchants. Stateless workers are shared and route via shop_id.*

Key differences:

1. **Redis isolated per pod** — a Redis failure in Pod 1 affects only Pod 1's shops.
2. **Memcached isolated per pod** — cache invalidation storms are pod-scoped.
3. **Cron isolated per pod** — background jobs for one pod cannot starve another pod's jobs.
4. **Dedicated pods for large merchants** — a flash-sale tenant gets its own pod, so its spike cannot affect other shops.

### Request routing: the Sorting Hat

The Sorting Hat is a Lua script running on nginx + OpenResty load balancers. It determines which pod should handle each incoming request and stamps the decision into a header that downstream workers read to pick the right connection pool.

```mermaid
%% Diagram: Sorting Hat request routing
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant Client
    participant LB as nginx + OpenResty
    participant SH as Sorting Hat (Lua)
    participant CP as Routing control plane
    participant APP as Shared app workers
    participant POD as Pod (MySQL + Redis + Memcached)

    Client->>LB: HTTPS request to shop domain
    LB->>SH: Hand off request
    SH->>CP: Lookup pod by host / domain
    CP-->>SH: pod_id
    SH->>SH: Inject X-Sorting-Hat-PodId header
    SH->>APP: Forward request
    APP->>APP: Read pod header, pick connection pool
    APP->>POD: SQL / cache calls scoped to shop_id
    POD-->>APP: Response
    APP-->>Client: HTTP response
```

*Sorting Hat sequence: every request is mapped to a pod at the load balancer and tagged with an X-Sorting-Hat-PodId header before reaching shared application workers.*

**Routing flow.**

1. Request arrives at the nginx load balancer.
2. Sorting Hat looks up the request's host/domain in a routing table.
3. It injects a header (`X-Sorting-Hat-PodId`) identifying the target pod.
4. The shared application worker pool receives the request.
5. The worker reads the pod header and connects to the correct MySQL, Redis, and Memcached instances for that pod.

The mapping from domain to pod lives in a routing table held in a separate, unsharded database; the shop mover updates it when a shop changes pods ([Shopify Engineering, 2021](https://shopify.engineering/mysql-database-shard-balancing-terabyte-scale)). (Shopify's load-balancer chatbot, **spy**, and its JSON routing rules are documented for a different job: [shifting storefront traffic](https://shopify.engineering/dynamically-route-storefront-traffic) to the rewritten storefront renderer.)

### Additional load-balancer scripts

Shopify runs several other Lua scripts on their OpenResty load balancers — what the team has called their "secret weapon for surviving spikes" ([Shopify Engineering, 2021](https://shopify.engineering/dynamically-route-storefront-traffic); see also [Eskildsen, GOTO Copenhagen 2017](https://sirupsen.com/goto-copenhagen.md)).

| Script          | Function                                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Sorting Hat** | Routes requests to the correct pod.                                                                                 |
| **BotSquasher** | A Kafka stream consumer that spots bot patterns and tells a Lua ban module on the load balancers what to block.     |
| **EdgeCache**   | Bypasses the application stack entirely, serving cached content directly from Memcached at the load-balancer level. |
| **Pauser**      | Queues requests during pod failover to prevent error responses reaching merchants.                                  |

The **Pauser** script is the linchpin of failover: instead of returning errors while a pod moves between datacentres, the load balancer holds requests in a queue and replays them once the pod is available on the target datacentre. This turns an error page into a wait of a few seconds (about five in [Eskildsen's 2017 example](https://sirupsen.com/goto-copenhagen.md)).

### Database sharding strategy

MySQL is the primary datastore, operating at petabyte scale. The sharding key is `shop_id`, attached to every shop-owned table.

Design decisions:

- **Application-level sharding.** The Rails application determines which shard to query based on `shop_id`, not a database proxy. This keeps the routing logic in the same codebase where the queries are written.
- **One shard per pod.** Each pod contains exactly one MySQL shard. This simplifies the mapping — pod identity equals shard identity.
- **`shop_id` on every table.** Every table that stores shop-specific data includes a `shop_id` column. This is an invariant enforced across the codebase. Without it, the application cannot route queries to the correct pod.

### Cross-pod data: the CDC pipeline

The strict no-cross-pod-queries rule means global views of the data (analytics dashboards, platform-wide reporting) require a separate data path. Shopify built a Change Data Capture (CDC) pipeline using Debezium, Kafka, and Presto ([Shopify Engineering, 2021](https://shopify.engineering/capturing-every-change-shopify-sharded-monolith)).

| Component                     | Role                                                  |
| ----------------------------- | ----------------------------------------------------- |
| **Debezium**                  | Reads MySQL binlogs from each pod's shard.            |
| **Kafka Connect**             | ~150 connectors across 12 Kubernetes pods.            |
| **Confluent Schema Registry** | Avro schemas for change events.                       |
| **Apache Kafka**              | Central event bus.                                    |
| **Presto**                    | Cross-pod analytical queries on the data warehouse.   |

Pipeline numbers (throughput measured over BFCM 2020, on a subset of tables):

- ~65,000 records/second average throughput over the weekend.
- ~100,000 records/second at peak.
- P99 latency under 10 seconds from MySQL insertion to Kafka availability.

This pipeline is **read-only and eventually consistent**. There are no cross-pod writes. If an analytics dashboard shows data that is a few seconds stale, that is acceptable. If a transactional operation needs data from another pod, that is a sign the data model needs restructuring — not that the architecture needs cross-pod queries.

> [!IMPORTANT]
> Treat the no-cross-pod-write rule as an architectural invariant, not a guideline. Once you allow one cross-pod write you have re-introduced the failure-domain coupling that pods existed to break.

### Zero-downtime shop migration: Ghostferry

[Ghostferry](https://github.com/Shopify/ghostferry) is Shopify's open-source Go tool for moving shops between MySQL shards — and therefore between pods — without downtime ([Technical Overview](https://shopify.github.io/ghostferry/master/technicaloverview.html)).

```mermaid
%% Diagram: Ghostferry three-phase shop migration
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant GF as Shop mover (Ghostferry)
    participant SRC as Source pod (MySQL)
    participant DST as Target pod (MySQL)
    participant SH as Sorting Hat
    participant LK as Distributed write lock (Redis)

    Note over GF,DST: Phase 1 — batch copy + binlog tail
    par Batch copy
        GF->>SRC: SELECT rows WHERE shop_id = X
        GF->>DST: INSERT batched rows
    and Binlog stream
        GF->>SRC: Tail binary log, filter shop_id = X
        GF->>DST: Apply matching events
    end

    Note over GF,LK: Phase 2 — cutover (writes paused)
    GF->>LK: Acquire writer lock for shop X
    GF->>SRC: Read final binlog coordinate
    GF->>DST: Apply remaining events up to coordinate
    GF->>GF: Verify row checksums

    Note over SH,DST: Phase 3 — routing flip
    GF->>SH: Update routing table to target pod
    GF->>LK: Release writer lock
    Note over DST: Writes resume against new pod (~2.5s avg downtime)
```

*Ghostferry three-phase migration: a parallel batch copy and binlog tail run until lag is near-zero, then a brief writer-lock cutover, then a routing flip.*

**Three-phase migration.**

- **Phase 1 — batch copy + binlog tailing.** Ghostferry iterates through source tables, selecting rows by `shop_id`. Simultaneously, it streams the MySQL binary log, filtering for changes to the relevant shop's data. Both operations run concurrently across multiple tables.
- **Phase 2 — cutover.** When the binlog queue reaches near real-time (seconds of lag), Shopify's shop mover (the wrapper around Ghostferry) acquires an application-level lock (multi-reader-single-writer, backed by Redis) to halt writes to the shop being moved. It records the final binlog coordinate as the stopping point.
- **Phase 3 — routing update.** The Sorting Hat's routing table is updated to point the shop's domain at the target pod. Locks are released, writes resume against the new pod. A verification suite confirms data integrity.

**Performance.** ~2.5 seconds average downtime per shop in early reporting (2018, [Shopify Engineering](https://shopify.engineering/shopify-infrastructure-collaboration-with-google)). [Bart de Water's QCon Plus talk](https://www.youtube.com/watch?v=yvMFLsXzRig) reported that most stores experience under 10 seconds of downtime, with larger stores under 20 seconds.

**Scale.** Hundreds of thousands of shops are moved between pods every year ([Google Cloud, 2021](https://cloud.google.com/blog/topics/retail/shopify-and-google-cloud-team-up-for-an-epic-bfcm-weekend)).

**Correctness.** The central migration algorithm is specified in **TLA+** (Temporal Logic of Actions). The TLA+ specification lives in the [`tlaplus/` directory of the Ghostferry repo](https://github.com/Shopify/ghostferry) and is used to make the high-level design and its invariants reviewable — particularly the interleaving of batch copy, binlog tailing, and cutover, where event ordering at the boundary is easy to get wrong. The README itself flags that the spec is a design tool, not a machine-checked proof of the implementation; integration tests still carry that load.

### Pod balancer: automated rebalancing

As traffic patterns change and new merchants onboard, pods can become imbalanced. The **pod balancer** uses historical database utilisation and traffic data to:

1. Classify shops by resource requirements.
2. Identify overloaded pods.
3. Move resource-intensive shops to less crowded pods.
4. Assign prominent merchants to dedicated pods for complete isolation.

This is a continuous, data-driven process — not a one-time migration. The goal is to keep each pod's resource utilisation within acceptable bounds while ensuring noisy neighbours do not share pods with many small merchants.

### Disaster recovery: Pod Mover

Each pod is paired with two datacentres: active and recovery. The **Pod Mover** tool moves a pod to its recovery datacentre in approximately one minute.

```mermaid
%% Diagram: Pod Mover failover with Pauser request queue
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant SRE as On-call SRE
    participant Slack
    participant PM as Pod Mover
    participant LB as Load balancer (Pauser)
    participant DC1 as Active datacenter
    participant DC2 as Recovery datacenter

    SRE->>Slack: /podmover failover pod-42
    Slack->>PM: Trigger failover for pod-42
    PM->>LB: Activate Pauser for pod-42 traffic
    PM->>LB: Update routing → DC2 for pod-42
    LB->>LB: Queue requests that would write (do not error)
    PM->>DC1: Stop writes, drain in-flight
    PM->>DC2: Promote replica to primary
    LB->>DC2: Replay queued requests
    DC2-->>LB: Responses (success)
    LB-->>SRE: Failover complete (~1 min)
```

*Pod Mover failover: the Pauser script queues requests at the load balancer while writes drain at the active datacentre, the recovery replica is promoted, and the queued requests are replayed against the new active datacentre.*

**Operational model.** Failover is designed to be triggered via a **Slack command** ([Eskildsen, 2017](https://sirupsen.com/goto-copenhagen.md)). An SRE types a command, and the pod's traffic redirects to the recovery datacentre. The Pauser script queues in-flight requests during the switch, so merchants do not see errors.

**Datacentre evacuation.** Moving an entire datacentre means evacuating each pod one at a time. Since each pod moves independently in roughly a minute, a full datacentre evacuation takes minutes, not hours.

### Cloud migration

In 2018, Shopify partnered with Google Cloud to migrate from physical datacentres to GKE ([Shopify Engineering, 2018](https://shopify.engineering/shopify-infrastructure-collaboration-with-google)). Headline numbers:

- 50%+ of datacentre workloads moved to GCP by March 2018.
- 400+ production services, with a platform built to consolidate them on Kubernetes.
- The full migration eventually moved 800,000+ tenants ([SREcon 2019 abstract](https://www.usenix.org/conference/srecon19emea/presentation/li)).
- Dale Neufeld (VP of Production Engineering) led the effort.

The pod architecture made this migration tractable: each pod could be moved to GCP independently, validated, and rolled back if needed. Without pods, the migration would have been an all-or-nothing event.

### Resiliency toolkit

Shopify built and open-sourced several tools for pod-level and platform-level resilience.

| Tool                  | Purpose                                                | Notes                                                                                                                    |
| --------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| **[Semian](https://github.com/Shopify/semian)**            | Circuit breaker + bulkheading for Ruby                 | In production since October 2014. Prevents cascading failures by failing fast when downstream services are unhealthy.    |
| **[Toxiproxy](https://github.com/Shopify/toxiproxy)**         | Network condition simulation and fault injection (Go)  | Simulates latency, partitions, and failures in test and staging.                                                         |
| **Genghis**           | Internal load generator                                | Runs scripted user workflows using Lua scripts across multiple GCP regions. Used to validate pod capacity before BFCM.   |
| **Resiliency Matrix** | Operational playbook                                   | Documents service status, failure scenarios, recovery procedures with RTOs (Recovery Time Objectives), on-call coverage. |

### Modular monolith: componentisation

Parallel to the pod infrastructure work, Shopify restructured the monolith's internal code organisation using a "componentisation" approach (initially called "Break-Core-Up-Into-Multiple-Pieces").

- **2017.** The team catalogued all ~6,000 Ruby classes into a spreadsheet, manually labelling each class's target component. They reorganised from the default Rails structure (`models/views/controllers`) to domain-driven organisation. This was executed via automated scripts in a single large PR ([Shopify Engineering, 2019](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity)).
- **2020.** Shopify released [Packwerk](https://github.com/Shopify/packwerk), an open-source Ruby gem for static dependency analysis. The monolith was organised into 37 components with defined public entrypoints ([Shopify Engineering, 2020](https://shopify.engineering/shopify-monolith)).
- **2024 retrospective.** Packwerk became less central over time. A retrospective ([Rails at Scale, 2024](https://railsatscale.com/2024-01-26-a-packwerk-retrospective/)) noted that the tool identified problems faster than teams could fix them, and the domain-based component boundaries sometimes misaligned with actual code dependencies. Privacy checks were removed in Packwerk v3.0 due to architectural misalignment.

The componentisation story illustrates an important lesson: **infrastructure isolation (pods) and code organisation (components) are complementary but independent concerns**. Pods solved the operational blast-radius problem. Components addressed developer cognitive load. Both were necessary, but solving one did not solve the other.

## Outcome

### BFCM performance over time

Black Friday/Cyber Monday (BFCM) is Shopify's annual stress test.

| Metric                                | BFCM 2018    | BFCM 2024             | BFCM 2025             | BFCM 2026             |
| ------------------------------------- | ------------ | --------------------- | --------------------- | --------------------- |
| Total sales                           | \$1.5 billion | \$11.5 billion         | \$14.6 billion         | \$18.1 billion         |
| Peak sales rate                       | —            | \$4.6 million/minute   | \$5.1 million/minute   | \$6.8 million/minute   |
| Edge requests (peak)                  | —            | 284 million/minute    | 489 million/minute    | 13.1 million/second   |
| App-server requests per minute (peak) | —            | 80 million            | 117 million+          | Not published         |
| Edge requests (total)                 | —            | 1.19 trillion         | 2.2 trillion          | 3.6 trillion          |
| Database queries (total)              | —            | 10.5 trillion         | 14.8 trillion         | 20.8 trillion         |
| Database writes (total)               | —            | 1.17 trillion         | 1.75 trillion         | 3.5 trillion          |
| Data processed                        | —            | 57.3 petabytes        | 90 petabytes          | 117 petabytes         |
| Shoppers served                       | —            | 76+ million           | 81+ million           | 94+ million           |

Sources: [Preparing Shopify for BFCM (2018)](https://shopify.engineering/preparing-shopify-for-black-friday-cyber-monday); [Shopify BFCM 2024 results](https://www.shopify.com/news/bfcm-data-2024); [Shopify BFCM 2025 press release](https://www.shopify.com/investors/press-releases/shopify-merchants-achieve-record-breaking-14-6-billion-in-black-friday-cyber-monday-sales); [How we prepare Shopify for BFCM (2025)](https://shopify.engineering/bfcm-readiness-2025); [Shopify BFCM 2026 results](https://www.shopify.com/news/bfcm-data-2026).

### Operational improvements

| Concern                         | Before pods                 | With pods                                          |
| ------------------------------- | --------------------------- | -------------------------------------------------- |
| Blast radius of a Redis failure | All shops                   | One pod's shops                                    |
| Failover granularity            | Entire platform             | Per pod (about 1 minute)                           |
| Flash-sale isolation            | None (noisy neighbours)     | Dedicated pod                                      |
| Moving a shop between shards    | —                           | Live, seconds of downtime (about 2.5 s avg in 2018) |

### BFCM 2025 readiness testing

Shopify's readiness process demonstrates pod-architecture maturity. The team runs escalating load tests in the months before BFCM ([Shopify Engineering, 2025](https://shopify.engineering/bfcm-readiness-2025)).

| Test            | Peak RPM                  | Purpose                  |
| --------------- | ------------------------- | ------------------------ |
| Tests 1–2       | 2024 performance levels   | Validate the baseline    |
| Test 4          | 146 million RPM, 80,000+ checkouts/minute | Ramp to 2025 projections |
| Test 5 (final)  | 200 million RPM           | p99 scenario             |

These tests run against the actual production infrastructure, from three GCP regions, with flash-sale bursts layered on the baseline load.

### Unexpected benefits

- **Multi-region deployment.** A pod [can be spawned in any region](https://shopify.engineering/e-commerce-at-scale-inside-shopifys-tech-stack), which is much harder with a shared-everything architecture.
- **GCP migration tractability.** The cloud migration to GKE could proceed pod by pod, with independent validation and rollback per pod.
- **Compliance isolation.** In principle, merchants with data residency requirements can be placed on pods in compliant regions.

### Remaining limitations

- **No cross-pod transactions.** Features that need data from multiple pods require eventual consistency via the CDC pipeline. This constrains certain product features.
- **Operational complexity.** Managing 100+ pods requires sophisticated tooling. The pod balancer, Ghostferry, Pod Mover, and Sorting Hat are all critical infrastructure that must be maintained.
- **Schema migrations.** Altering MySQL schemas across 100+ shards requires coordination. Shopify uses online schema-change tools, but complex migrations still require careful orchestration.

## Lessons learned

### Sharding partitions data, not failure domains

Horizontal database sharding solves throughput scaling but does nothing for blast radius. Every shared resource above the shard layer (caches, queues, schedulers) remains a single point of failure. True multi-tenant isolation requires isolating the entire stateful stack — not just the database.

**How it applies elsewhere.**

- If you have sharded your database but share Redis/Memcached across shards, you have the same vulnerability Shopify had pre-pods.
- SaaS platforms with per-tenant databases but shared cache layers are exposed to the same cross-tenant blast radius.

**Warning signs.**

- A cache failure affects tenants on multiple shards.
- A single background job queue serves all shards.
- Failover is all-or-nothing, not per-shard.

### Isolation is more valuable than optimisation

Pods sacrifice some efficiency (duplicated Redis and Memcached per pod) for isolation. This is the correct trade-off for multi-tenant systems at Shopify's scale. The cost of duplicated caches is far less than the cost of a platform-wide outage caused by a shared cache failure.

**How it applies elsewhere.**

- Cell-based architecture (AWS, Azure) applies the same principle at cloud-provider scale.
- Kubernetes namespace isolation, while not as strong as Shopify's pods, follows a similar philosophy.

**Warning signs.**

- Cost-optimisation efforts that consolidate shared resources across tenants.
- Arguments that "cache hit rates will be lower with smaller pools" — true, but irrelevant if the alternative is global outages.

### Zero-downtime migration is a feature, not a luxury

Ghostferry's seconds-of-downtime shop migration enables continuous rebalancing. Without this capability, pod assignment would be static, leading to growing imbalances and eventually the same noisy-neighbour problem pods were designed to solve.

**How it applies elsewhere.**

- Any sharded system that cannot rebalance tenants between shards will develop hotspots.
- The investment in live migration tooling pays dividends in operational flexibility for years.

**Warning signs.**

- Shard rebalancing requires maintenance windows.
- Moving a tenant between shards takes hours or involves data-loss risk.
- Operations teams avoid rebalancing because it is too risky.

### Formal verification catches what testing misses

Shopify used TLA+ to specify Ghostferry's migration algorithm; the spec lives in `tlaplus/` in the public repo and model-checks concurrency invariants over a small finite model ([Ghostferry README](https://github.com/Shopify/ghostferry)). Independently, the later [Vitess migration for the Shop app](https://shopify.engineering/horizontally-scaling-the-rails-backend-of-shop-app-with-vitess) hit roughly 25 bugs — about six in Vitess itself — including a cross-shard ordering race: an `UPDATE row_1 → INSERT row_2 → DELETE row_1` sequence that worked on one shard broke reverse replication with a duplicate-key error once the rows lived on different shards, because events from different shards carry no ordering guarantee. Both stories point the same direction: ordering and concurrency failures in stateful migrations are subtle, and informal review is not enough to catch them.

**How it applies elsewhere.**

- Any data-migration tool handling concurrent reads and writes benefits from formal specification.
- TLA+ is especially suited to verifying invariants in distributed state machines.

### The monolith can scale — if you isolate beneath it

Shopify did not take the microservices path. It kept the monolith and isolated the infrastructure it runs on. This preserved developer productivity (~40 deploys/day, ~400 commits/day) while solving the operational isolation problem. The monolith provides a single deployment unit, unified type system, and shared abstractions that microservices sacrifice.

**How it applies elsewhere.**

- Not every scaling problem requires decomposing the application. Sometimes the problem is infrastructure isolation, not code organisation.
- The "modular monolith" pattern (pods + componentised code) provides many benefits of microservices without the distributed-systems overhead.

### Incident-driven architecture is effective

Redismageddon was the catalyst for pods. The most impactful architectural changes often emerge from specific production failures that reveal hidden assumptions. Shopify did not design pods in a vacuum — they designed pods because a concrete failure demonstrated that sharding alone was insufficient.

**What to do differently.** Shared resources are better identified as blast-radius risks before an outage than after one. The **Resiliency Matrix** that Shopify maintains is a systematic answer to this reactive pattern ([Shopify Engineering, 2020](https://shopify.engineering/resiliency-planning-for-high-traffic-events)).

### Chat-driven operations reduce mean time to recovery (MTTR)

Pod failover is a Slack command. Shopify built operational tooling that any on-call engineer can invoke without SSH access or deep infrastructure knowledge. This reduces MTTR by removing the "find the right person" bottleneck.

### Infrastructure and code organisation are orthogonal

Pods (infrastructure isolation) and Packwerk (code modularity) solved different problems. Pods contained blast radius. Packwerk reduced cognitive load. Solving one did not solve the other. Teams that assume "if we fix the infrastructure, the code will follow" (or vice versa) will be disappointed.

## Applying this to your system

A pod-like architecture is worth considering when tenant load varies by orders of magnitude, a single cache or queue failure currently reaches every tenant, failover is all-or-nothing, data-residency rules call for isolation, or a monolith is pleasant to develop but painful to operate.

It does not fit:

- **Single-tenant applications.** There is nothing to isolate tenants from.
- **Small scale or a small team.** A fleet of pods needs dedicated infrastructure engineering for routing, rebalancing and failover.
- **Systems already split into services with their own databases.** Those have a different set of problems.

To try it:

1. **Map shared stateful resources.** List every cache, queue, scheduler and session store that crosses tenant boundaries.
2. **Fail each one on paper, then for real.** Record which tenants are affected.
3. **Build routing first.** Without a tenant-to-pod lookup at the edge, nothing can be sent to isolated infrastructure.
4. **Prototype one pod.** Isolate a single resource, such as Redis, for a subset of tenants and measure the operational cost.
5. **Build migration tooling early.** If moving a tenant needs downtime, nobody will rebalance, and pods will drift out of balance.

## References

- [A Pods Architecture to Allow Shopify to Scale](https://shopify.engineering/a-pods-architecture-to-allow-shopify-to-scale) — Xavier Denis, Shopify Engineering, March 2018. Canonical blog post introducing the pod concept.
- [E-Commerce at Scale: Inside Shopify's Tech Stack](https://shopify.engineering/e-commerce-at-scale-inside-shopifys-tech-stack) — Kir Shatrov, Shopify Engineering, August 2018. Tech stack overview with scale numbers.
- [Shopify's Architecture to Handle 80K RPS Celebrity Sales](https://www.youtube.com/watch?v=N8NWDHgWA28) — Simon Eskildsen, GOTO Copenhagen 2017. Conference talk on pod architecture and flash-sale handling. [Slides](https://files.gotocon.com/uploads/slides/conference_5/161/original/goto-simon.pdf).
- [Shopify's Architecture to Handle the World's Biggest Flash Sales](https://www.youtube.com/watch?v=yvMFLsXzRig) — Bart de Water, QCon Plus (published by InfoQ in 2022). Updated architecture presentation with failover details ([InfoQ transcript](https://www.infoq.com/presentations/shopify-architecture-flash-sale/)).
- [Scaling Shopify's Multi-Tenant Architecture across Multiple Datacenters](https://www.usenix.org/conference/srecon16europe/program/presentation/weingarten) — Florian Weingarten, SREcon 2016 Europe. Multi-datacentre scaling approach.
- [Deconstructing the Monolith](https://shopify.engineering/deconstructing-monolith-designing-software-maximizes-developer-productivity) — Kirsten Westeinde, Shopify Engineering, February 2019. Componentisation and modular-monolith strategy.
- [Under Deconstruction: The State of Shopify's Monolith](https://shopify.engineering/shopify-monolith) — Philip Mueller, Shopify Engineering, September 2020. Monolith status update with Packwerk introduction.
- [Capturing Every Change From Shopify's Sharded Monolith](https://shopify.engineering/capturing-every-change-shopify-sharded-monolith) — John Martin and Adam Bellemare, Shopify Engineering, March 2021. CDC pipeline architecture and numbers.
- [Shard Balancing: Moving Shops Confidently with Zero-Downtime at Terabyte-scale](https://shopify.engineering/mysql-database-shard-balancing-terabyte-scale) — Paarth Madan, Shopify Engineering, September 2021. Ghostferry and shard rebalancing deep dive.
- [Horizontally Scaling the Rails Backend of Shop App with Vitess](https://shopify.engineering/horizontally-scaling-the-rails-backend-of-shop-app-with-vitess) — Shopify Engineering, January 2024. Vitess adoption for the Shop app.
- [A Packwerk Retrospective](https://railsatscale.com/2024-01-26-a-packwerk-retrospective/) — Gannon McGibbon and Chris Salzberg, Rails at Scale, January 2024. Retrospective on modular-monolith tooling.
- [Interview: Inside Shopify's Modular Monolith](https://kovyrin.net/2024/06/16/interview-inside-shopify-monolith/) — Oleksiy Kovyrin (Principal Engineer), June 2024. Pod architecture insights and dedicated-pod strategy.
- [How We Prepare Shopify for BFCM (2025)](https://shopify.engineering/bfcm-readiness-2025) — Kyle Petroski and Matthew Frail, Shopify Engineering, November 2025. BFCM readiness process and load-testing numbers.
- [Resiliency Planning for High-Traffic Events](https://shopify.engineering/resiliency-planning-for-high-traffic-events) — Ryan McIlmoyl, Shopify Engineering, December 2020. Resiliency matrix and planning process.
- [Shopify's Infrastructure Collaboration with Google](https://shopify.engineering/shopify-infrastructure-collaboration-with-google) — Dale Neufeld, Shopify Engineering, March 2018. GCP migration details.
- [Preparing Shopify for Black Friday Cyber Monday](https://shopify.engineering/preparing-shopify-for-black-friday-cyber-monday) — Camilo Lopez, Shopify Engineering, December 2018. BFCM 2018 preparation and results.
- [BFCM 2024 results](https://www.shopify.com/news/bfcm-data-2024) — Official Shopify BFCM 2024 results.
- [BFCM 2025 results](https://www.shopify.com/investors/press-releases/shopify-merchants-achieve-record-breaking-14-6-billion-in-black-friday-cyber-monday-sales) — Official Shopify BFCM 2025 press release.
- [Ghostferry](https://github.com/Shopify/ghostferry) — open-source zero-downtime MySQL data-migration tool (Go, with TLA+ specification).
- [Semian](https://github.com/Shopify/semian) — open-source circuit-breaker and bulkheading library for Ruby.
- [Toxiproxy](https://github.com/Shopify/toxiproxy) — open-source network fault-injection proxy.
- [Packwerk](https://github.com/Shopify/packwerk) — open-source static-dependency analysis for Rails applications.
- [Shopify BFCM 2026 results](https://www.shopify.com/news/bfcm-data-2026) — Official Shopify BFCM 2026 results and infrastructure totals.
