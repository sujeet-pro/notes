---
title: "Uber: From Monolith to Domain-Oriented Microservices"
description: "Uber's three-phase architecture evolution — from a Python/Node.js monolith to 4,000+ microservices to Domain-Oriented Microservice Architecture (DOMA) — showing how each phase solved scaling bottlenecks while creating new organizational challenges."
date: 2026-08-12
lastVerified: 2027-01-02
tags: ["case-study", architecture, "system-design", microservices]
---
# Uber: From Monolith to Domain-Oriented Microservices

How Uber evolved from two monolithic services to 4,000+ microservices and then restructured into domain-oriented architecture, demonstrating that the hardest part of microservices is not splitting the monolith but managing what comes after. Each architectural phase solved real scaling bottlenecks while creating new organizational and operational challenges at the next order of magnitude.

```mermaid
%% Diagram: Uber's three architectural phases
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    P1["Phase 1: Monolith (2009-2013)<br/>2 services · 1 PostgreSQL · tens to hundreds of engineers"]
    P2["Phase 2: Microservices (2013-2018)<br/>1,000+ services · 8,000+ repos · ~2,000 engineers"]
    P3["Phase 3: DOMA (2018-2020)<br/>2,200 critical services · 70 domains · 5 layers · gateways"]

    P1 -->|"DB saturation,<br/>deploy queue,<br/>org scaling"| P2
    P2 -->|"'death star' graph,<br/>cascading failures,<br/>cognitive overload"| P3
```

*Uber's three architectural phases. Each transition was triggered by the previous architecture hitting its operational limits at the next order of magnitude.*

## Three phases at a glance

Uber's architecture evolution follows a pattern common to hypergrowth companies: the monolith works until organizational scaling demands decomposition, the resulting microservices work until their sheer number creates a new class of problems, and the response is not to go back but to add structure on top.

- **Monolith (2009-2013)**: Two services (Python API + Node.js Dispatch) sharing a single PostgreSQL instance. Worked while Uber was one product in a handful of cities. Failed when concurrent engineers and concurrent cities made single-deployment and single-database models untenable.
- **Microservices explosion (2013-2018)**: Aggressive decomposition drove service count from two monoliths to 4,000+ in about five years. Engineering grew tenfold (200 to 2,000 in 18 months) on top of it, at the price of a "death star" dependency graph, cascading failures across deep call chains, and cognitive overload from thousands of independently structured services.
- **DOMA (2018-2020)**: Domain-Oriented Microservice Architecture grouped 2,200 critical services into 70 domains with gateway interfaces, five dependency layers, and an extension model. Did not reduce service count but imposed structure that cut the time to onboard onto a platform by 25-50% and often cut platform support costs by an order of magnitude.

The key insight: microservices were Uber's answer to **organizational scaling**, not primarily a traffic-handling problem. As High Scalability summed up a 2016 talk by Matt Ranney, Uber's Chief Systems Architect, microservices are "[a way of replacing human communication with API coordination][hsranney]" — an attractive trade once you have hundreds of engineers on a single shared codebase, and a costly one once you have thousands of services nobody can fully reason about.

## Context

### The System

Uber's platform connects riders with drivers in real time across a global marketplace. The core technical challenge is a two-sided matching problem with tight latency budgets: hot-path geospatial services like geofence-lookup operate in single-digit milliseconds at the P95, dispatch decisions happen in real time, and supply/demand dynamics shift continuously across thousands of cities.

### Scale at Key Inflection Points

| Metric | 2013 (End of Monolith) | 2016 (Peak Microservices) | 2020-2023 (DOMA era) |
|--------|----------------------|--------------------------|-------------|
| Cities | — | ~400 across 70 countries | 10,000+ |
| Engineers | Tens to hundreds | ~2,000 | ~4,000 |
| Microservices | 2 (monoliths) | 1,000+ ([early March 2016][hsranney]) | 2,200 critical / 4,000+ total ([2019 monitoring][cncf-4000]) |
| Source repos | — | 8,000+ git repos ([Ranney, 2016][hsranney]) | Consolidated into language monorepos (Go monorepo: ~50M LoC, ~2,100 services by 2022[^uber-go-monorepo]) |
| Deployments/week | Whole monolith at once | — | 100,000+ across 4,500 services and 4,000 engineers (Sep 2023)[^uber-up-2023] |
| Trips milestone | — | 2 billionth ([18 Jun 2016][fortune-2b]) | 10 billionth ([10 Jun 2018][mashable-10b]) |

[hsranney]: https://highscalability.com/lessons-learned-from-scaling-uber-to-2000-engineers-1000-ser/
[cncf-4000]: https://www.cncf.io/blog/2019/02/05/how-uber-monitors-4000-microservices/
[fortune-2b]: https://fortune.com/2016/07/18/uber-two-billion-rides/
[mashable-10b]: https://mashable.com/article/uber-10-billion-trips-milestone

[^uber-go-monorepo]: ["Building Uber's Go Monorepo with Bazel"](https://www.uber.com/us/en/blog/go-monorepo-bazel/) and ["Data Race Patterns in Go"](https://www.uber.com/us/en/blog/data-race-patterns-in-go/), Uber Engineering.

[^uber-up-2023]: ["Up: Portable Microservices Ready for the Cloud"](https://www.uber.com/us/en/blog/up-portable-microservices-ready-for-the-cloud/), Uber Engineering, Sep 2023.

### The Trigger

Uber's architecture did not evolve on a planned schedule. Each phase transition was forced by a specific scaling crisis:

- **Early 2014**: The single PostgreSQL database was running out of space. Engineers [estimated](https://www.uber.com/blog/schemaless-part-one-mysql-datastore/) the infrastructure would fail to function by the end of that year.
- **2016**: The "death star" dependency graph made the system unpredictable. A latency spike in any of hundreds of dependencies could cascade across the entire platform.
- **2018**: Complexity was making even simple features difficult to build. Engineers needed to navigate ~50 services across 12 teams to investigate a single production issue.

## Phase 1: The Monolith (2009-2013)

### Architecture

The first version of Uber's app and backend was built by an outside company, according to Ranney's talk as [summarised on High Scalability][hsranney]. In-house, the system settled into two monolithic services[^uber-tech-stack]:

- **API service**: Python on Flask/uWSGI, owning all business logic — rider management, billing, payments, driver onboarding — backed by a single PostgreSQL instance.
- **Dispatch service**: Node.js, handling real-time driver-rider matching and location tracking.

[^uber-tech-stack]: ["The Uber Engineering Tech Stack, Part I: The Foundation"](https://www.uber.com/blog/tech-stack-part-one-foundation/), Uber Engineering Blog.

### Why It Worked Initially

For a single product (UberBLACK) in a single city (San Francisco), this architecture was sufficient. Uber's [2015 SOA post](https://www.uber.com/blog/service-oriented-architecture/) says one codebase seemed clean at the time and solved the core problems: connecting drivers with riders, billing and payments.

### Why It Broke

As Uber expanded from one city to many and from one product to several, the problems compounded:

**Database limits**: The single PostgreSQL instance was running out of room under trip growth. Uber's [later account of leaving Postgres](https://www.uber.com/blog/postgres-to-mysql-migration/) describes the structural costs: an update writes a new row tuple that every secondary index may need to point to, and shipping that write-ahead log between datacentres is expensive.

**Deployment coupling**: Continuous integration turned into a liability because deploying the codebase meant deploying everything at once. A regression anywhere could bring the whole system down.

**Organisational scaling**: Components became tightly coupled, and the SOA post puts it plainly: "Tribal knowledge was required before attempting to make a single change."

## Phase 2: The Microservices Explosion (2013-2018)

### The Decision

In 2013, following the well-publicised paths of Amazon, Netflix, and Twitter, Uber's engineering leadership decided to decompose the monolith. The [2015 SOA blog post](https://www.uber.com/blog/service-oriented-architecture/) is explicit about the goal: enabling teams to deploy independently without coordinating with every other team. Traffic was a constraint, but it was not _the_ constraint.

### Migration Approach

Uber did not do a big-bang rewrite. Services were extracted incrementally from the monolith, starting with the most painful coupling points:

**Timeline of service growth:**

| Date | Services | Key milestone |
|------|----------|---------------|
| October 2014 | — | [Schemaless](./uber-schemaless-datastore.md) replaces PostgreSQL for trip data |
| September 2015 | 500+ | SOA blog post published; goal to eliminate monolith repo by year end |
| Early 2016 | 1,000+ | Ranney reports about 1,000 services and 2,000 engineers |
| Early 2017 | — | Jaeger tracing integrated into hundreds of services |
| 2018-2019 | 4,000+ | [CNCF reports 4,000 microservices][cncf-4000] (4,500 stateless services by 2023[^uber-up-2023]) |

**Key technology choices:**

- **Apache Thrift** as the IDL (Interface Definition Language) for cross-service contracts, giving every service a typed schema instead of a hand-rolled JSON envelope.
- **[TChannel](https://github.com/uber/tchannel)**: A custom TCP multiplexing protocol for RPC, designed so that slow requests do not head-of-line-block faster ones on the same connection. Distributed tracing was promoted to a first-class protocol concern: every `call req` and `error` frame carries a 25-byte Dapper-style trace context (`spanid`, `parentid`, `traceid`, `traceflags`) embedded in the binary header[^tchannel-spec], which removed the "did you remember to propagate the trace?" failure mode that plagues HTTP-based stacks.
- **[Ringpop](https://www.uber.com/blog/ringpop-open-source-nodejs-library/)**: Application-layer consistent hashing library that used a SWIM-style gossip protocol for cluster membership, so services could self-organize into sharded clusters without an external coordinator. It became the substrate for many of Uber's high-throughput real-time services.
- **Hyperbahn**: An overlay network of routers built on Ringpop and TChannel. Services registered by name; consumers reached producers without knowing hosts or ports, and the routers provided fault tolerance, rate limiting, and circuit breaking. Hyperbahn's repository is [now archived][hyperbahn-archive]; by ~2016 Uber had moved on to an [on-host L7 service mesh][uber-mesh] — a sidecar reverse proxy on every host that owns service discovery, load balancing, authn/authz, traffic shaping, and observability for every RPC, decoupling those concerns from application code in any language.

[hyperbahn-archive]: https://github.com/uber-archive/hyperbahn
[uber-mesh]: https://www.uber.com/blog/better-load-balancing-real-time-dynamic-subsetting/

[^tchannel-spec]: [TChannel Protocol Specification](https://tchannel.readthedocs.io/en/latest/protocol/) — `tracing` block layout and frame types.

### Infrastructure Built During This Phase

The microservices explosion forced Uber to build an entire platform stack. Each system below solved a specific scaling bottleneck:

**Storage — [Schemaless (2014)](https://www.uber.com/blog/schemaless-part-one-mysql-datastore/)**: When PostgreSQL hit capacity, Uber built Schemaless: an append-only sparse three-dimensional hash map on top of sharded MySQL. Cells are addressed by `(row_key UUID, column_name string, ref_key integer)` and contain immutable JSON. Updates write a new cell with a higher `ref_key` rather than mutating in place, which sidesteps update amplification at the cost of keeping every version. Buffered writes went to both the primary and a randomly-chosen secondary cluster, so a master failure did not lose recent writes[^schemaless-arch] (the [Schemaless note](./uber-schemaless-datastore.md) covers the internals). Schemaless later [evolved into Docstore](https://www.uber.com/blog/schemaless-sql-database/), a general-purpose distributed SQL database with Raft-based replication and partition-level strict serializability. Together, these systems now store [tens of petabytes and serve tens of millions of requests per second](https://www.uber.com/blog/mysql-to-myrocks-migration-in-uber-distributed-datastores/).

**Tracing — [Jaeger (2015)](https://www.uber.com/blog/distributed-tracing/)**: Created by Yuri Shkuro to replace Merckx, a Python-monolith-era tracer that pulled spans from a Kafka stream and could not propagate context across services. Jaeger inverted the model: local agents on every host receive spans over UDP and forward them. Uber first built its own backend behind the Zipkin UI, because it lacked operational experience with Zipkin's then-dependencies (Scribe and Cassandra); it later replaced the UI too, since Zipkin's model did not support key-value logging or DAG-shaped traces. Jaeger [graduated from the CNCF in October 2019][cncf-jaeger] (the 7th top-level project). By early 2017 it was recording thousands of traces every second.

**Metrics — [M3 (2015)](https://www.uber.com/blog/m3/)**: Replaced a Graphite/Carbon/Whisper stack that lacked replication, required manual resharding, and lost data on any single-node disk failure. M3 stores over **6.6 billion time series**, aggregates **500 million metrics per second** in flight, and persists **20 million resulting datapoints per second** to storage. M3 first used Cassandra for time-series storage and later replaced it with Uber's own M3DB to cut operational burden and cost. Custom **M3TSZ** compression — an optimization of Facebook's Gorilla algorithm for `float64` values — further shrinks the hardware footprint.

**Workflow orchestration — [Cadence (open-sourced 2017)](https://www.uber.com/blog/open-source-orchestration-tool-cadence-overview/)**: Built by Maxim Fateev and Samar Abbas, who previously built AWS Simple Workflow Service. Traditional workflow engines exposed a DSL that became unwieldy past trivial flows; Cadence inverted that — workflows are written in native Go or Java and the engine handles persistence, queues, timers, retries, and recovery. By the [Cadence 1.0 announcement (June 2023)][cadence-1-0], Uber was running over 12 billion executions and 270 billion actions per month across more than 1,000 services. Fateev and Abbas left Uber in October 2019 to fork Cadence into [Temporal](https://temporal.io/blog/samars-journey).

[cadence-1-0]: https://www.uber.com/blog/announcing-cadence/

**Container distribution — [Kraken (2018)](https://www.uber.com/blog/introducing-kraken/)**: A P2P Docker registry inspired by BitTorrent. Standard registries could not feed deploys at Uber's cluster scale because every host was pulling from a small pool of registry servers. Kraken pushes blobs peer-to-peer: at peak it distributes **20,000 blobs (100 MB-1 GB each) in under 30 seconds** across clusters of 8,000+ hosts, with cluster size having minimal effect on per-host throughput.

[^schemaless-arch]: ["The Architecture of Schemaless"](https://www.uber.com/blog/schemaless-part-two-architecture/) describes the buffered-write protocol and master/replica topology.

[cncf-jaeger]: https://www.cncf.io/announcements/2019/10/31/cloud-native-computing-foundation-announces-jaeger-graduation/

### The Language Migration

Uber started with Python (Flask/uWSGI) for the API monolith and Node.js for dispatch. Both hit performance walls as services proliferated:

**Python problems**: Flask blocked on network calls and I/O. The uWSGI worker model required provisioning more capacity and more services than the workload warranted.

**Node.js problems**: Single-threaded event loop tied up CPUs during compute-intensive operations (geospatial calculations, serialization). Background data refreshes caused query latency spikes because both competed for the same thread.

**Go adoption (~2015)**: The geofence service — Uber's highest-QPS service — became the public proof point. On [New Year's Eve 2015](https://www.uber.com/blog/go-geofence-highest-query-per-second-service/), it handled **170,000 QPS on 40 machines at 35% CPU**, with P95 latency under 5 ms and P99 under 50 ms. Go's goroutines let background data refreshes run concurrently with foreground queries instead of competing for the same Node.js event-loop tick.

**Go and Java** became the main languages for new backend services. The Go monorepo has since grown to roughly 50 million lines of code and ~2,100 unique Go services, with monthly active Go developers growing from fewer than 10 in the early days to nearly 900 by the time of the Bazel migration writeup[^uber-go-monorepo].

### The "Death Star" Problem

By 2016, with 1,000+ services, the architecture had produced exactly the complexity it was supposed to eliminate. Uber's own [tech-stack post](https://www.uber.com/blog/tech-stack-part-one-foundation/) said that drawing a diagram of how Uber worked had become "wildly complicated" — the kind of tangled, opaque call graph often nicknamed a "death star".[^ranney-qcon]

[^ranney-qcon]: Matt Ranney discussed the problem in two 2016 talks: ["Scaling Uber to 1,000 Services"](https://www.infoq.com/presentations/uber-scalability-services/) and ["What Comes After Microservices?"](https://www.infoq.com/presentations/microservices-future/) (QCon SF). A [HighScalability summary](https://highscalability.com/lessons-learned-from-scaling-uber-to-2000-engineers-1000-ser/) of "What I Wish I Had Known Before Scaling Uber to 1000 Services" preserves the headline metrics and quotes.

**Cascading failures**: With 100 interdependent services each responding slowly 1% of the time, the probability of at least one slow response per request is $1 - 0.99^{100} \approx 63.4\%$. Retries then amplify rather than absorb the problem. A single slow dependency could surface as user-visible latency several call hops upstream.

**Cognitive overload**: Investigating a single production issue could require navigating tens of services across a dozen teams. Each service was structured differently, with no consistent patterns for discovery, error handling, or API contracts.

**Reliability paradox**: Uber was most reliable on weekends — the highest-traffic period for riders — because engineers were not deploying. As the summary of Ranney's talk puts it: ["Uber is most reliable on the weekends when engineers aren't making changes even though that's when Uber is the busiest."][hsranney]

**Repository explosion**: 8,000+ git repositories, up from 7,000 just a month earlier. Finding the right service, understanding its API, and knowing who owned it became significant engineering overhead.

**Technology fragmentation**: Multiple message queues, varying databases, different communication protocols, and multiple languages fragmented engineering culture into competing technical tribes.

Ranney's QCon SF 2016 talk, ["What Comes After Microservices?"][ranney-qcon-talk], openly questioned whether microservices were solving more problems than they created at this scale — a striking thing to hear from the Chief Systems Architect of one of the most-cited microservices success stories of the era.

By April 2020, that ambivalence had crystallised into a public, team-level term: ["macroservices"][macroservices-tweet]. Gergely Orosz, then an engineering manager at Uber, described his team consolidating many narrowly-scoped microservices into larger, single-team-owned services aligned to a single business capability — explicitly not a return to a monolith, but a deliberate move up the granularity ladder. DOMA (covered next) is Uber's company-wide answer to the same problem; "macroservices" is the team-level vocabulary for the same instinct.

[ranney-qcon-talk]: https://qconsf.com/sf2016/sf2016/presentation/what-comes-after-microservices.html
[macroservices-tweet]: https://highscalability.com/one-team-at-uber-is-moving-from-microservices-to-macroservic/

## Phase 3: DOMA -- Domain-Oriented Microservice Architecture (2018-2020)

### The Insight

The answer to microservice complexity was not fewer services or a return to monoliths. It was adding a layer of organizational structure on top of existing services.

Published in July 2020, DOMA was the result of two years of work by nearly 60 engineers. The key observation: microservices at Uber had a **1.5-year half-life** -- 50% of services were created or deprecated every 18 months. Imposing structure at the service level was futile because services were too ephemeral. Structure had to exist at a higher abstraction: **domains**.

### Architecture

DOMA introduced four concepts:

**Domains**: Collections of one or more microservices tied to a logical grouping of functionality. Uber classified 2,200 critical microservices into 70 domains. A domain represents a bounded context in Domain-Driven Design (DDD) terms -- a coherent unit of business capability.

**Layers**: Five dependency layers with strict rules about which layers can call which:

| Layer | Purpose | Example |
|-------|---------|---------|
| Edge | Safely exposes services to the outside world; mobile-aware | API gateways, partner APIs |
| Presentation | Consumer-facing application features | Mobile app screens, web views |
| Product | Functionality for a specific line of business | Rides, Eats, Freight |
| Business | Uber-wide logic not specific to a single product | Maps, payments, identity |
| Infrastructure | Generic engineering capabilities any org could use | Storage, networking, compute |

Dependencies flow downward: a layer depends only on the layers beneath it, from Edge down to Infrastructure, and any call that crosses a domain boundary goes through the target domain's gateway. Upward calls are prohibited — that one rule is what keeps blast radius bounded.

```mermaid
%% Diagram: DOMA Layered Architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph edge["Edge layer"]
        direction LR
        E1[API gateway] --- E2[Partner APIs]
    end

    subgraph presentation["Presentation layer"]
        direction LR
        P1[Mobile screens] --- P2[Web views]
    end

    subgraph product["Product layer"]
        direction LR
        PR1[Rides] --- PR2[Eats] --- PR3[Freight]
    end

    subgraph business["Business layer"]
        direction LR
        B1[Maps] --- B2[Payments] --- B3[Identity]
    end

    subgraph infra["Infrastructure layer"]
        direction LR
        I1[Storage] --- I2[Networking] --- I3[Compute]
    end

    edge --> presentation
    presentation --> product
    product --> business
    business --> infra
```

*DOMA's five dependency layers. Dependencies flow downward; calls into another domain go through its gateway; upward calls are prohibited.*

**Gateways**: A single entry point into each domain. Upstream consumers call the gateway — never individual services inside the domain. The gateway exposes three stable interface shapes: RPC APIs, messaging events, and queries. This indirection let two major Uber platform rewrites happen entirely "behind gateways" without forcing hundreds of upstream services to migrate.

```mermaid
%% Diagram: Pre vs Post DOMA call pattern
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph before["Before DOMA: direct calls"]
        direction LR
        C1[Consumer A] --> S1[svc 1]
        C1 --> S2[svc 2]
        C1 --> S3[svc 3]
        C2[Consumer B] --> S2
        C2 --> S4[svc 4]
        C2 --> S5[svc 5]
        C3[Consumer C] --> S1
        C3 --> S3
        C3 --> S5
        S1 --> S6[svc 6]
        S2 --> S6
        S3 --> S6
        S4 --> S6
        S5 --> S6
    end

    subgraph after["After DOMA: domain gateway"]
        direction LR
        D1[Consumer A] --> G[Domain gateway]
        D2[Consumer B] --> G
        D3[Consumer C] --> G
        G --> I1[svc 1]
        G --> I2[svc 2]
        G --> I3[svc 3]
        G --> I4[svc 4]
        G --> I5[svc 5]
        G --> I6[svc 6]
    end
```

*Direct service-to-service calls produce an N×M dependency graph (left). A domain gateway collapses N×M into N+M.*

**Extensions**: A mechanism allowing domains to be extended without modifying the domain's own code. Two types:

- **Logic extensions**: A plugin/provider pattern where the domain defines extension points and consumers register implementations.
- **Data extensions**: Uses Protocol Buffers' [`Any`](https://protobuf.dev/programming-guides/proto3/#any) type so callers can attach arbitrary, opaque context to domain entities without the domain having to know about (or deserialize) that data.

```mermaid
%% Diagram: Anatomy of a single DOMA domain
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    UP[Upstream consumers]

    subgraph domain["Domain (e.g. Payments)"]
        direction TB
        GW["Gateway<br/>RPC · events · queries"]
        EXT["Extension<br/>points"]
        subgraph internal["Internal services"]
            direction TB
            S1[Svc A]
            S2[Svc B]
            S3[Svc C]
        end
        DB[(Store)]
        GW --> EXT
        EXT --> internal
        internal --> DB
    end

    DOWN[Downstream gateways]

    UP -->|single entry| GW
    domain --> DOWN
```

*A single DOMA domain: the gateway is the only externally addressable surface; extension points let consumers add behaviour without forking the domain.*

### Implementation

DOMA did not require rewriting services. It imposed structure on top of existing ones:

1. **Domain classification**: Each of 2,200 services was assigned to one of 70 domains based on its business capability
2. **Gateway deployment**: Each domain received a gateway service that became the sole external interface
3. **Dependency rules**: Cross-domain calls go through gateways and respect layer ordering
4. **Extension registration**: Domains that needed cross-cutting behavior registered extension points rather than accepting direct calls

At the time of the July 2020 blog post, approximately 50% of domains had been implemented.

### Why Not Just Merge Services?

DOMA did not set out to consolidate microservices back into larger services. The reasoning: microservices' independent deployment, clear ownership, and technology flexibility were real benefits worth preserving. The problem was not the services themselves but the lack of structure in how they related to each other. Domains provided that structure without sacrificing service-level autonomy.

> [!NOTE]
> The concept of domain organization draws from DDD, Clean Architecture, Service-Oriented Architecture (SOA), and object-oriented interface design. DOMA is Uber's synthesis of these patterns for their specific scale and organizational structure.

### Organizational Mapping

Critically, domains do not always follow company org chart boundaries. The Uber Maps organization, for example, spans three domains with 80 microservices across three gateways. This reflects logical business boundaries rather than reporting hierarchies -- a deliberate choice to avoid Conway's Law forcing suboptimal technical architecture.

## Outcome

### Metrics Comparison

All numbers in this table come from the [July 2020 DOMA blog post](https://www.uber.com/blog/microservice-architecture/) unless otherwise noted; treat them as Uber-reported, not independently audited.

| Metric | Before DOMA (~2018) | After DOMA (~2020) | Improvement |
|--------|-------------------|-------------------|-------------|
| Feature integration time (early platform consumer of the extension model) | ~3 days | ~3 hours | Days to hours |
| Time to onboard a new feature onto a platform | Baseline | 25-50% less | 1.3-2× faster |
| Platform support cost | Baseline | Often an order of magnitude lower | Up to ~10× |
| Services to call for a new feature | Many downstream services | 1 domain gateway | Dramatic simplification |
| Microservice half-life | ~1.5 years | ~1.5 years (unchanged) | Structure tolerates churn rather than reducing it |

### Timeline

- **Total DOMA project duration**: ~2 years (2018-2020)
- **Engineering effort**: nearly 60 engineers contributed
- **Adoption at publication**: ~50% of domains implemented

### Unexpected Benefits

- **Extension model velocity**: Feature integration that previously required coordinating across multiple teams reduced to registering an extension with a single domain
- **Reduced tribal knowledge dependency**: Gateway APIs provided discoverable, documented entry points instead of requiring engineers to know which of thousands of services to call

### Remaining Limitations

- Service count remained high (4,000+) -- DOMA manages complexity, it does not eliminate it
- The 1.5-year half-life of services means domain assignments require continuous maintenance
- Extension points require upfront design investment that not all domain teams had completed
- Cross-domain transactions remain architecturally complex

## Lessons Learned

### Microservices Are an Organizational Tool, Not Primarily a Technical One

Uber decomposed into microservices not because the monolith could not handle the traffic but because the engineering organisation — growing from 200 to 2,000 engineers in roughly 18 months[^hs-engineers] — could not safely share a single codebase at the deployment rate the business demanded.

[^hs-engineers]: The 200 → 2,000 engineers in ~1.5 years figure is from Ranney's 2016 talk "What I Wish I Had Known Before Scaling Uber to 1000 Services", summarised on [HighScalability][hsranney].

**How it applies elsewhere:**

- Evaluate microservice adoption based on team size and deployment frequency, not request volume
- As a rule of thumb rather than a finding: a small team rarely benefits, and hundreds of engineers sharing one deploy pipeline usually do
- Microservices replace human communication with API contracts -- this is a feature when communication does not scale, and overhead when it does

**Warning signs:**

- Deployment queue wait times growing despite stable codebase size
- "Tribal knowledge" becoming a prerequisite for contributions
- Merge conflicts and test failures increasing with team size, not code complexity

### Service Count Will Exceed Your Ability to Reason About the System

Uber crossed 1,000 services in early 2016 -- just three years after starting decomposition. At that scale, no individual could hold the system model in their head. The "death star" was not a design failure but an inevitable consequence of unconstrained decomposition.

**How it applies elsewhere:**

- Plan for service-level structure (domains, bounded contexts, platform teams) before you need it
- Invest in observability (tracing, dependency mapping) before the graph becomes opaque
- The transition from "I can reason about this" to "nobody can reason about this" happens faster than expected

**Warning signs:**

- Engineers cannot explain the end-to-end request path for common user flows
- Incident investigation requires consulting more than three teams
- New services are created faster than documentation or runbooks can cover them

### Build Infrastructure Only When Forced

Uber built Schemaless when PostgreSQL ran out of space, Jaeger when Merckx could not trace across services, M3 when Graphite lost data on disk failures, and Kraken when Docker registries could not keep up. Each infrastructure investment was a response to a concrete, measured bottleneck -- not speculative future-proofing.

**How it applies elsewhere:**

- Adopt off-the-shelf solutions until they demonstrably fail at your scale
- When you must build custom infrastructure, solve the specific bottleneck, not a generalized problem
- Open-source your solutions -- Uber's Jaeger, Cadence, M3, and Kraken all became significant community projects

### Gateways Absorb Internal Architecture Changes

Two major Uber platform rewrites happened behind domain gateways without any upstream service migrations. The gateway pattern decoupled internal evolution from external contracts.

**How it applies elsewhere:**

- Place gateways at domain boundaries before you need to refactor behind them
- Design gateway APIs around business capabilities, not internal service structures
- Gateways trade latency (one extra hop) for evolvability -- at Uber's scale, this was clearly worth it

### Mandates to Migrate Are Counterproductive

Ranney advocated a "[pure carrots, no sticks][hsranney]" approach — provide tools so obviously superior that adoption becomes intuitive rather than mandated. Forced migrations create resentment and corner-cutting. The Go migration succeeded because Go demonstrably outperformed Python and Node.js for Uber's hottest workloads (the geofence service is the canonical proof point), not because the older languages were banned.

**Takeaway**: Standardize on a small set of languages early. Ranney listed language sprawl among the things he wished he had known: multiple languages fragmented engineering culture into competing "tribes" and complicated platform investment.

### Conway's Law Is a Force to Harness, Not Fight

Uber's microservice boundaries naturally mirrored team boundaries. DOMA worked because it aligned domain boundaries with business capabilities rather than org chart hierarchy. The Maps organization spanning three domains with three gateways shows that logical architecture should drive organizational grouping, not the reverse.

**How organization structure affected the outcome**: Ranney warned in 2016 that heavily decomposed services make room for politics, which he defined as any decision that violates the priority "Company > Team > Self".

### Architecture Follows the Organisation You Are Becoming

The monolith suited a handful of cities, the service explosion carried Uber through hundreds, and DOMA was built for thousands. None of these were mistakes at the time. The skill is noticing when the current shape has run out, and changing it without stopping the system. Scaling the team, so that thousands of engineers can ship without breaking each other's work, drove these decisions more than scaling traffic did.

## Applying This to Your System

Domain structure is worth the effort when the team is growing quickly, coordination rather than technology limits deploy frequency, safe changes need tribal knowledge, or nobody can trace a request end to end. It adds overhead without benefit for small teams, or where the deploy pipeline already copes. Systems that communicate mostly through asynchronous events feel the synchronous "death star" less.

Questions to ask:

- Can any engineer explain the path of the most common request?
- Do incidents regularly need more than two teams?
- Are services created without a clear domain owner?
- Can a feature ship without coordinating with more than one other team?

Places to start:

1. **Map the dependency graph** before restructuring. Jaeger, Zipkin or a commercial APM (application performance monitoring) tool can build service maps from production traffic.
2. **Find domain boundaries** by looking for services that always change together.
3. **Add gateways** at the busiest cross-team boundaries first. Even one makes later changes safer.
4. **Measure** deployment frequency, lead time, time to recovery and cross-team coordination, which show whether the architecture is serving the organisation.

## References

- [Service-Oriented Architecture: Scaling the Uber Engineering Codebase As We Grow](https://www.uber.com/blog/service-oriented-architecture/) - Uber Engineering Blog, September 2015
- [Introducing Domain-Oriented Microservice Architecture](https://www.uber.com/en-US/blog/microservice-architecture/) - Adam Gluck, Uber Engineering Blog, July 2020
- [What Comes After Microservices? (QCon SF 2016)](https://www.infoq.com/presentations/microservices-future/) - Matt Ranney, InfoQ
- [Scaling Uber to 1,000 Services (2016)](https://www.infoq.com/presentations/uber-scalability-services/) - Matt Ranney, InfoQ
- [Lessons Learned from Scaling Uber to 2000 Engineers, 1000 Services, and 8000 Git Repositories](https://highscalability.com/lessons-learned-from-scaling-uber-to-2000-engineers-1000-ser/) - High Scalability
- [The Uber Engineering Tech Stack, Part I: The Foundation](https://www.uber.com/blog/tech-stack-part-one-foundation/) - Uber Engineering Blog
- [The Uber Engineering postgres-to-MySQL account](https://www.uber.com/blog/postgres-to-mysql-migration/) - Evan Klitzke, July 2016
- [Designing Schemaless, Uber Engineering's Scalable Datastore Using MySQL](https://www.uber.com/blog/schemaless-part-one-mysql-datastore/) - Uber Engineering Blog
- [Evolving Distributed Tracing at Uber Engineering](https://www.uber.com/blog/distributed-tracing/) - Yuri Shkuro, Uber Engineering Blog
- [M3: Uber's Open Source, Large-scale Metrics Platform for Prometheus](https://www.uber.com/blog/m3/) - Uber Engineering Blog
- [Conducting Better Business with Uber's Open Source Orchestration Tool, Cadence](https://www.uber.com/blog/open-source-orchestration-tool-cadence-overview/) - Uber Engineering Blog (origin and 2017 open-sourcing) and [Announcing Cadence 1.0](https://www.uber.com/blog/announcing-cadence/) - Uber Engineering Blog, June 2023 (current scale numbers)
- [Introducing Kraken, an Open Source Peer-to-Peer Docker Registry](https://www.uber.com/blog/introducing-kraken/) - Uber Engineering Blog
- [How We Built Uber Engineering's Highest Query per Second Service Using Go](https://www.uber.com/blog/go-geofence-highest-query-per-second-service/) - Uber Engineering Blog
- [Up: Portable Microservices Ready for the Cloud](https://www.uber.com/blog/up-portable-microservices-ready-for-the-cloud/) - Uber Engineering Blog
- [Building Uber's Go Monorepo with Bazel](https://www.uber.com/blog/go-monorepo-bazel/) - Uber Engineering Blog
- [CNCF Announces Jaeger Graduation](https://www.cncf.io/announcements/2019/10/31/cloud-native-computing-foundation-announces-jaeger-graduation/) - CNCF, October 2019
- [Ringpop: Consistent Hashing Library](https://www.uber.com/blog/ringpop-open-source-nodejs-library/) - Uber Engineering Blog
