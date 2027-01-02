---
title: "Netflix: From Monolith to Microservices — A 7-Year Architecture Evolution"
description: "Trace Netflix's 7-year migration from a monolithic Oracle backend to hundreds of microservices on AWS — the phased approach, the OSS tools born from production pain (Eureka, Hystrix, Zuul, Simian Army), and the cultural shifts that made it possible."
date: 2026-10-29
lastVerified: 2027-01-02
tags: ["case-study", architecture, "system-design", "distributed-systems", "cloud-native", resilience]
---

# Netflix: From Monolith to Microservices — A 7-Year Architecture Evolution

In August 2008, a corruption event in Netflix's monolithic Oracle database prevented DVD shipments for three days — exposing a single point of failure that threatened the business. Rather than patching the existing architecture, Netflix leadership made a radical decision: migrate entirely to AWS and decompose the monolith into independent microservices.[^migration-announcement] Over the next seven years (2009 – 2016), Netflix grew from 9.4 million subscribers (mostly DVD-by-mail) at the end of 2008 to roughly 89 million paid streaming memberships at the end of 2016, saw API traffic grow to more than 2 billion requests a day (early 2013), and built an open-source ecosystem — Eureka, Hystrix, Zuul, the Simian Army —. This note follows the phases, the data migration, the tools that came out of it, and what happened to those tools afterwards.

[^migration-announcement]: Yury Izrailevsky, Stevan Vlaovic, Ruslan Meshenberg, [Completing the Netflix Cloud Migration](https://about.netflix.com/en/news/completing-the-netflix-cloud-migration), Netflix corporate blog, 11 February 2016.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Before["2008: Monolith"]
        Client1["Clients"] --> Mono["Monolith\n(Java)"]
        Mono --> Oracle["Oracle DB\n(Single SPOF)"]
    end

    subgraph Migration["2009–2016: 7-Year Migration"]
        direction TB
        P1["Phase 1\nNon-critical workloads\n(2009)"]
        P2["Phase 2\nStateless services\n(2010–2012)"]
        P3["Phase 3\nData tier migration\n(2010–2014)"]
        P4["Phase 4\nMulti-region active-active\n(2013–2016)"]
        P1 --> P2 --> P3 --> P4
    end

    subgraph After["2016: Microservices on AWS"]
        Client2["Clients"] --> Zuul["Zuul\n(API Gateway)"]
        Zuul --> MS1["Hundreds of microservices"]
        MS1 --> Cass["Cassandra\n(50+ clusters, 750+ nodes in 2013)"]
        MS1 --> EVC["EVCache\n(~400M ops/sec in 2024)"]
    end

    Before -->|"2008 DB corruption\ntriggers migration"| Migration
    Migration -->|"Jan 2016\nmigration complete"| After
```

*Netflix's 7-year journey from a monolithic Java/Oracle stack to hundreds of microservices on AWS, triggered by the 2008 database corruption incident.*

## The migration in brief

This was an evolution over years, not a single rewrite.

| Phase                       | Timeline  | What Changed                         | Key Challenge                      |
| --------------------------- | --------- | ------------------------------------ | ---------------------------------- |
| **Trigger**                 | Aug 2008  | Oracle DB corruption → 3-day outage  | Single point of failure exposed    |
| **Cloud pathfinders**       | 2009      | Non-critical workloads to AWS        | Proving cloud viability            |
| **Stateless decomposition** | 2010–2012 | API services extracted from monolith | Service discovery, fault isolation |
| **Data tier migration**     | 2010–2014 | Oracle → SimpleDB/S3 → Cassandra     | Data model denormalization         |
| **Multi-region resilience** | 2013–2016 | Active-active across AWS regions     | Chaos engineering at region scale  |

The phase boundaries are approximate and overlap. Adrian Cockcroft's [early-2012 account](https://www.usenix.org/system/files/login/articles/cockcroft_0.pdf) has the first customer-facing workloads moving in early 2010 and the "source of truth" systems during 2011; Netflix says [all customer-facing services were in the cloud before 2015](https://about.netflix.com/en/news/completing-the-netflix-cloud-migration).

## Context

### The system in 2008

- **Scale**: about 9.4 million subscribers and $1.36 billion in annual revenue.[^netflix-2008-10k]
- **Architecture**: a monolithic Java application serving client requests, over a few large Oracle servers in [one data center (later a pair of small ones)](https://www.usenix.org/system/files/login/articles/cockcroft_0.pdf).
- **Business**: mostly DVD-by-mail, with streaming launched in January 2007.

[^netflix-2008-10k]: [Netflix 2008 Annual Report (Form 10-K)](https://s22.q4cdn.com/959853165/files/doc_financials/annual_reports/Final_AR_10K.pdf): 9.39 million subscribers as of 31 December 2008; 2008 revenue $1,364,661 thousand.

### The trigger

**August 2008**: A major corruption event in Netflix's production Oracle database prevented DVD shipments to customers for approximately three days.[^migration-announcement] That stopped the core business of the time.

### Why not patch the monolith

The corruption was the trigger, but the problems had been building:

- **One database for everything**: schema changes needed downtime, and every team competed for the same window. In Adrian Cockcroft's words, ["every two weeks, we'd have at least 10 minutes of downtime to put in the new schema"](https://www.infoworld.com/article/2171162/big-movies-big-data-netflix-embraces-nosql-in-the-cloud.html).
- **Deployment coupling**: any change to the monolith meant redeploying all of it, and a bug in one area could take down the rest.
- **Vertical ceiling**: more capacity meant bigger, more expensive hardware, bought well in advance.
- **Blast radius**: if the database went down, everything went down. Every service read and wrote the same schema, so none could be scaled, deployed or isolated on its own.

Cockcroft, who led the cloud architecture, [explained in 2012](https://www.usenix.org/system/files/login/articles/cockcroft_0.pdf) that streaming needed large redundant data centers, that Netflix could not predict how much capacity it would need or where, and that it had to choose between investing heavily in its own infrastructure and using a cloud provider. Building data centers would also have tied up engineers in work outside the business ([Anand, 2010](https://media.amazonwebservices.com/Netflix_Transition_to_a_Key_v3.pdf)). The decision was to [rebuild cloud-native, not forklift](https://about.netflix.com/en/news/completing-the-netflix-cloud-migration).

## Options

> [!NOTE]
> This comparison is an editorial reconstruction. Netflix has described the build-versus-cloud choice and the rejection of a forklift move; it has not published an evaluation of Oracle high availability or a scoring of the options.

- **Make Oracle redundant** (RAC plus Data Guard). Little code change, existing expertise and the quickest way to shrink the single point of failure. It leaves deployment coupling, schema rigidity and the vertical ceiling where they were, and licence costs grow with capacity.
- **Lift and shift to AWS.** Elastic compute and less capital spend, sooner. The monolith and its single logical database come along unchanged. Netflix's [completion announcement](https://about.netflix.com/en/news/completing-the-netflix-cloud-migration) says of forklifting: "in doing so, you end up moving all the problems and limitations of the data center along with it."
- **Rebuild cloud-native** (chosen). Independent scaling, deployment and failure isolation, and room for many autonomous teams. The costs: years of work, tooling that did not yet exist, far more operational complexity and new failure modes such as partitions and eventual consistency.

## Phase 1: Cloud pathfinders (2009)

Netflix started with work customers would not notice if it broke: video encoding, Hadoop-based log analysis and other internal batch jobs. This was CPU-heavy, mostly stateless work that could prove AWS and the tooling without putting streaming at risk.

## Phase 2: Decomposing the stateless services (2010–2012)

From early 2010, Netflix began moving customer-facing services out of the monolith and onto AWS.

### Strangling the monolith

The approach is what Martin Fowler named the [strangler fig](https://martinfowler.com/bliki/StranglerFigApplication.html): a new system grows around the old one until the old one can be removed with no loss of function.

One bounded context at a time is rebuilt as a service, given a slice of traffic, then the whole of it, and the old code path is deleted. In general form:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph S1["Step 1: 100% monolith"]
        direction LR
        GW1["API gateway"] --> M1["Monolith"] --> DB1["Oracle DB"]
    end

    S1 --> S2

    subgraph S2["Step 2: extract one bounded context, canary"]
        direction LR
        GW2["API gateway"] -->|"99%"| M2["Monolith"]
        GW2 -->|"1% canary"| NS2["New service"]
        M2 --> DB2["Oracle"]
        NS2 --> NDB2["Service store"]
    end

    S2 --> S3

    subgraph S3["Step 3: cut over, repeat per bounded context"]
        direction LR
        GW3["API gateway"] -->|"shrinking"| M3["Monolith (legacy)"]
        GW3 -->|"growing"| NS3["Microservices"]
        M3 --> DB3["Oracle"]
        NS3 --> NDB3["Per-service stores"]
    end

    S3 --> S4

    subgraph S4["Step 4: monolith decommissioned"]
        direction LR
        GW4["API gateway"] --> NS4["Microservices"] --> NDB4["Per-service stores"]
    end
```

*Strangler fig migration: traffic shifts incrementally from the monolith to extracted microservices while both run in parallel until the legacy code path is decommissioned.*

### Growth during the migration

| Year | Subscribers (year-end)[^subs]  | API Requests/Day                                                  |
| ---- | ------------------------------ | ----------------------------------------------------------------- |
| 2010 | 20.0 million (DVD + streaming) | Not published                                                     |
| 2011 | 23.5 million streaming         | January 2011 was 37× January 2010[^cassandra-scale]               |
| 2012 | 33.3 million streaming         | 1 billion+ (February 2012); 2 billion+ (January 2013)[^api-scale] |

[^subs]: Netflix Form 10-K for [2010](https://www.sec.gov/Archives/edgar/data/1065280/000119312511040217/d10k.htm) and [2012](https://www.sec.gov/Archives/edgar/data/1065280/000106528013000008/nflx1231201210kdoc.htm) (which also restates 2011). The reporting basis changed when DVD and streaming were split, so the rows are not strictly comparable.
[^api-scale]: [Fault Tolerance in a High Volume, Distributed System](https://netflixtechblog.com/fault-tolerance-in-a-high-volume-distributed-system-91ab4faae74a), Netflix Tech Blog, 2012; [Optimizing the Netflix API](https://netflixtechblog.com/optimizing-the-netflix-api-5c9ac715cf19), Netflix Tech Blog, 15 January 2013.

### Tools that came out of it

Each recurring pain point produced a tool that Netflix later open-sourced:

| Pain Point                                                         | Tool Created  | Open-sourced[^oss-dates] | Purpose                                                       |
| ------------------------------------------------------------------ | ------------- | ------------------------ | ------------------------------------------------------------- |
| Cloud instances have ephemeral IPs; services can't find each other | **Eureka**    | 4 Sep 2012               | Service discovery — AP system (availability over consistency) |
| Need runtime configuration changes without redeployment            | **Archaius**  | 18 Jun 2012              | Dynamic distributed configuration management                  |
| A slow downstream service causes thread pool exhaustion in callers | **Hystrix**   | 26 Nov 2012              | Circuit breaker with thread-pool and semaphore isolation      |
| Need client-side load balancing without a central LB as SPOF       | **Ribbon**    | 28 Jan 2013              | Client-side IPC with pluggable load balancing algorithms      |
| Need dynamic edge routing, security, and monitoring                | **Zuul**      | 12 Jun 2013              | API gateway with a runtime-loadable filter pipeline           |

[^oss-dates]: Announcement dates are taken from the corresponding Netflix Tech Blog posts: [Eureka](https://netflixtechblog.com/netflix-shares-cloud-load-balancing-and-failover-tool-eureka-c10647ef95e5), [Archaius](https://netflixtechblog.com/announcing-archaius-dynamic-properties-in-the-cloud-bc8c51faf675), [Hystrix](https://netflixtechblog.com/introducing-hystrix-for-resilience-engineering-13531c1ab362), [Ribbon](https://netflixtechblog.com/announcing-ribbon-tying-the-netflix-mid-tier-services-together-a89346910a62), [Zuul](https://netflixtechblog.com/announcing-zuul-edge-service-in-the-cloud-ab3af5be08ee).

### Why Eureka rather than ZooKeeper

The choice is a CAP trade-off (consistency, availability, partition tolerance):

| Property                          | ZooKeeper (CP)                                       | Eureka (AP)                                           |
| --------------------------------- | ---------------------------------------------------- | ----------------------------------------------------- |
| During network partition          | Nodes that can't reach quorum become **unavailable** | All nodes continue serving **stale but useful** data  |
| Client behavior on server failure | Clients lose access to service registry              | Clients use local cache — **can still find services** |
| Consistency guarantee             | Strong consistency                                   | Eventual consistency                                  |
| Weight                            | General-purpose coordination (heavyweight)           | Purpose-built for discovery (lightweight)             |

**Netflix's rationale**: In cloud environments, network partitions are frequent. A service discovery system that becomes unavailable during a partition is worse than one that returns slightly stale data. If every Eureka server goes down, clients still have a cached registry and can communicate with services they already know about.[^eureka-rationale]

[^eureka-rationale]: Karthikeyan Ranganathan, [Netflix Shares Cloud Load Balancing And Failover Tool: Eureka!](https://netflixtechblog.com/netflix-shares-cloud-load-balancing-and-failover-tool-eureka-c10647ef95e5), Netflix Tech Blog, 4 September 2012 (client-side registry caching and resilience to server failure); [Eureka wiki](https://github.com/Netflix/eureka/wiki). The side-by-side ZooKeeper comparison is the usual CAP framing, not a quote from the announcement.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph ZK["ZooKeeper (CP) under partition"]
        direction TB
        ZkCli["Service client"] -->|"register / lookup"| ZkLB{"Has quorum?"}
        ZkLB -->|"majority side"| ZkOk["Reads/writes succeed"]
        ZkLB -->|"minority side"| ZkFail["Reject — clients lose registry"]
        ZkFail --> ZkOutage["Discovery unavailable"]
    end

    ZK --> EU

    subgraph EU["Eureka (AP) under partition"]
        direction TB
        EuCli["Service client"] -->|"register / lookup"| EuSrv["Local Eureka server"]
        EuSrv -->|"all sides keep serving"| EuStale["Returns slightly stale registry"]
        EuStale --> EuCache["Client local cache as last resort"]
        EuCache --> EuOk["Discovery degrades, never fully fails"]
    end
```

*Under a partition the minority side of a ZooKeeper ensemble stops serving; Eureka servers keep answering with slightly stale data.*

#### Leases and self-preservation

Registration is a lease. A client [sends a heartbeat every 30 seconds](https://github.com/Netflix/eureka/wiki/Understanding-eureka-client-server-communication), and a server that hears nothing for 90 seconds removes the instance. Clients fetch the registry and cache it locally.

Taken literally, that rule is dangerous during a partition: a server cut off from many clients would expire healthy instances in bulk. So if renewals [drop below 85% of the expected number over 15 minutes](https://github.com/Netflix/eureka/wiki/Understanding-Eureka-Peer-to-Peer-Communication), the server enters **self-preservation** and stops expiring anything. The cost is the mirror image: callers may be handed instances that really are gone, so they still need timeouts and retries.

### Hystrix: stopping cascading failures

Hystrix addressed a specific failure pattern observed in production:

1. Service C slows down (e.g. database overload).
2. Service B's thread pool fills with requests waiting on C.
3. Service B becomes unresponsive.
4. Service A's thread pool fills with requests waiting on B.
5. One slow service cascades into a total system failure.

**Hystrix's solution — the bulkhead pattern** (named after watertight compartments in a ship's hull):

Each dependency gets its own isolated resource pool. When Service C is slow, only C's pool fills up. Services A and B continue operating normally for their other dependencies.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph NoIso["Without bulkheads: cascading failure"]
        direction TB
        ClientA["Caller A"] --> SharedPool["Shared thread pool"]
        SharedPool --> DepX["Dep X (slow)"]
        SharedPool --> DepY["Dep Y (ok)"]
        SharedPool --> DepZ["Dep Z (ok)"]
        DepX -.->|"threads pile up"| SharedPool
        SharedPool ==>|"pool exhausted"| Fail["A unresponsive — cascade upstream"]
    end

    NoIso --> Iso

    subgraph Iso["With Hystrix bulkheads"]
        direction TB
        ClientB["Caller A"] --> PoolX["Pool for X"]
        ClientB --> PoolY["Pool for Y"]
        ClientB --> PoolZ["Pool for Z"]
        PoolX --> DX["Dep X (slow)"]
        PoolY --> DY["Dep Y (ok)"]
        PoolZ --> DZ["Dep Z (ok)"]
        DX -.->|"timeout, circuit may open"| Fallback["Fallback / fast-fail for X"]
        DY --> OkY["Y traffic unaffected"]
        DZ --> OkZ["Z traffic unaffected"]
    end
```

*With one shared pool a single slow dependency exhausts every thread; with a pool per dependency only calls to the slow one are affected.*

#### The circuit breaker

Isolation limits how much damage a slow dependency can do; the breaker stops calling it at all. It [works as a three-state machine](https://github.com/Netflix/Hystrix/wiki/How-it-Works), with these [defaults](https://github.com/Netflix/Hystrix/wiki/Configuration):

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: 20+ requests in the window<br/>and 50%+ errors
    Open --> HalfOpen: after 5 s
    HalfOpen --> Closed: trial request succeeds
    HalfOpen --> Open: trial request fails
```

The volume threshold matters: with fewer than 20 requests in the rolling window (10 seconds by default) the circuit stays closed even if every one fails. While open, calls skip the dependency and go straight to the fallback. A command wraps one dependency call:

```java
class ProfileCommand extends HystrixCommand<Profile> {
    private final String userId;

    ProfileCommand(String userId) {
        super(HystrixCommandGroupKey.Factory.asKey("Profile"));
        this.userId = userId;
    }

    @Override
    protected Profile run() {
        return profileService.fetch(userId); // runs on the group's thread pool
    }

    @Override
    protected Profile getFallback() {
        return Profile.anonymous(); // on error, timeout, full pool or open circuit
    }
}

Profile profile = new ProfileCommand("42").execute();
```

A fallback that itself makes a network call can fail for the same reason as the primary, so the useful ones return a cached value, a default or an empty result.

#### Two isolation strategies

| Strategy              | Mechanism                                      | Timeout Support                              | Best For                                                               |
| --------------------- | ---------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------- |
| Thread pool isolation | Separate fixed-size thread pool per dependency | Yes — threads can be reclaimed after timeout | Network calls, most remote dependencies                                |
| Semaphore isolation   | Counter limiting concurrent calls              | No — cannot timeout and reclaim              | Very high-volume, low-latency calls (hundreds per second per instance) |

By 2014 Netflix's API system was operating with **100+ HystrixCommand types and 40+ thread pools**, executing **tens of billions of thread-isolated and hundreds of billions of semaphore-isolated calls per day**.[^hystrix-scale]

> [!NOTE]
> Hystrix entered maintenance mode in November 2018. Netflix's official guidance now points new code at [resilience4j](https://resilience4j.readme.io/) and Netflix's own [`concurrency-limits`](https://github.com/Netflix/concurrency-limits) library, which replaces static thread-pool sizes with adaptive limits derived from TCP-style congestion control. See [Sunset of the original Netflix OSS stack](#sunset-of-the-original-netflix-oss-stack) below.

[^hystrix-scale]: [Hystrix wiki — Operations](https://github.com/Netflix/Hystrix/wiki/Operations) and [Home](https://github.com/Netflix/Hystrix/wiki) (Netflix, 2014–2015).

## Phase 3: Moving the data (2010–2014)

The hardest phase: moving the source of truth from Oracle to distributed stores.

### First stop: SimpleDB and S3

Oracle did not go straight to Cassandra. Sid Anand's [October 2010 paper](https://media.amazonwebservices.com/Netflix_Transition_to_a_Key_v3.pdf) describes moving data first to Amazon SimpleDB (most of it) and S3 (for values too large for SimpleDB), chosen largely because Amazon ran them.

While services moved in waves, data had to exist on both sides. A homegrown replication framework called **IR** (Item Replication) did two jobs: forklift whole Oracle tables into the cloud, then keep replicating changes, in both directions where both sides accepted writes. Streaming bookmarks are the clearest example. Devices moved to the cloud a few at a time, so a viewer could start a film on a device served by AWS and resume it on one still served by the data center.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    DC["Data center services"] --> Oracle[("Oracle")]
    Cloud["AWS services"] --> SDB[("SimpleDB / S3")]
    Oracle -->|"IR: forklift,\nthen changes"| SDB
    SDB -->|"IR: changes, where\nthe cloud writes"| Oracle
```

Leaving the relational database meant rebuilding what it had done for free:

| Lost                    | Replacement                                                          |
| ----------------------- | -------------------------------------------------------------------- |
| Joins and `GROUP BY`    | Do them in the application; denormalise to avoid them                |
| Transactions            | Optimistic concurrency with `ConditionalPut` and `ConditionalDelete` |
| Schema                  | A validator in a shared data access layer                            |
| Sequences               | Natural keys or UUIDs; a distributed sequence service for ordering   |
| Uniqueness, foreign keys | Check on read and repair as a side effect (read repair)             |
| Triggers, PL/SQL, database clock | Do without                                                  |

SimpleDB had traps of its own, and they are a good catalogue of what "eventually consistent key-value store" means in practice:

- Every value was a string, so comparisons were lexicographic: numbers had to be zero-padded and dates stored in ISO 8601.
- A misspelled or wrongly cased attribute name did not raise an error; it silently matched nothing.
- Deleting one attribute and updating another took two calls, so the team wrote `"NULL"` strings instead of deleting, at the cost of bloat.
- Write-heavy datasets had to be sharded across several domains for throughput.
- Reading immediately after writing could return stale data unless the more expensive consistent read was requested.
- Latency varied, as on any multi-tenant service, so caches went in front.

### Then Cassandra

A [January 2011 post](https://netflixtechblog.com/nosql-at-netflix-e937b660b4c) describes using SimpleDB, HBase and Cassandra for different needs; Cassandra went on to take most of the data.

#### Why Cassandra

| Factor                   | Oracle                         | Cassandra                             |
| ------------------------ | ------------------------------ | ------------------------------------- |
| Scaling model            | Vertical (bigger hardware)     | Horizontal (add nodes)                |
| Schema changes           | 10+ min downtime per migration | Online schema evolution               |
| Consistency model        | ACID, single-master            | Tunable consistency per query         |
| Cross-region replication | Complex, expensive             | Built-in multi-datacenter replication |
| Cost model               | Per-CPU licensing ($$$)        | Open-source, commodity hardware       |

#### Cassandra at Netflix, circa 2013

Figures as reported in 2013 and 2014:[^cassandra-scale]

| Metric                | Value                                                       |
| --------------------- | ----------------------------------------------------------- |
| Clusters              | 50+                                                         |
| Nodes                 | 750+                                                        |
| Peak throughput       | ~50,000 reads/second, ~100,000 writes/second (production)   |
| Daily reads           | 2.1 billion                                                 |
| Daily writes          | 4.3 billion                                                 |
| Data share            | ~95% of all Netflix data stored in Cassandra                |
| Benchmark (not prod)  | 1,000,000+ writes/second (2011, revisited 2014)             |

[^cassandra-scale]: Adrian Cockcroft and Christos Kalantzis quoted in [Big movies, big data: Netflix embraces NoSQL in the cloud](https://www.infoworld.com/article/2171162/big-movies-big-data-netflix-embraces-nosql-in-the-cloud.html), InfoWorld, 2 May 2013; [Benchmarking Cassandra Scalability on AWS — Over a million writes per second](https://netflixtechblog.com/benchmarking-cassandra-scalability-on-aws-over-a-million-writes-per-second-39f45f066c9e), Netflix Tech Blog, November 2011 and [Revisiting 1 Million Writes per second](https://netflixtechblog.com/revisiting-1-million-writes-per-second-c191a84864cc), July 2014.

#### Denormalising the data model

Moving from Oracle's normalized relational model to Cassandra required fundamentally rethinking data modeling. Cassandra optimizes for read patterns, not write normalization. Netflix teams had to:

1. Identify query patterns for each service
2. Denormalize data to support those queries without joins (Cassandra does not support joins)
3. Accept data duplication as a trade-off for read performance and horizontal scalability
4. Handle eventual consistency at the application layer

### EVCache: the caching layer

Netflix built EVCache, a distributed caching layer on top of Memcached, to handle hot-path reads:[^evcache-scale]

| Metric (published October 2024, well after the migration) | Value                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------- |
| Operations per second                                     | ~400 million                                                  |
| Total data                                                | 14.3 PB                                                       |
| Clusters                                                  | ~200 Memcached clusters                                       |
| Regions                                                   | 4 AWS regions                                                 |
| Use cases                                                 | Watch history, session metadata, personalized recommendations |

[^evcache-scale]: Sriram Rangarajan and Prudhviraj Karumanchi, [Building a Global Caching System at Netflix: a Deep Dive to Global Replication](https://www.infoq.com/articles/netflix-global-cache/), InfoQ, 11 October 2024; original announcement: [Announcing EVCache: Distributed in-memory datastore for Cloud](https://netflixtechblog.com/announcing-evcache-distributed-in-memory-datastore-for-cloud-c26a698c27f7), Netflix Tech Blog, 25 February 2013.

### Open Connect: a custom CDN

Launched on 4 June 2012, [Netflix Open Connect](https://about.netflix.com/news/announcing-the-netflix-open-connect-network) is a custom CDN with physical appliances deployed inside ISP networks. Rather than relying on third-party CDNs for video delivery, Netflix places storage appliances directly in ISP data centers — reducing transit costs and improving streaming quality. Open Connect appliances stream pre-positioned video bytes; the AWS-hosted microservices remain the control plane for browse, search, recommendations, billing, and authentication.

## Phase 4: Active-active and chaos engineering (2013–2016)

### The Christmas Eve 2012 outage

On 24 December 2012, an AWS maintenance process was inadvertently run against production ELB (Elastic Load Balancer) state data in the US-East region, deleting parts of it. A handful of Netflix's hundreds of ELBs lost the ability to forward traffic, causing a partial streaming outage on TV-connected devices in the US, Canada, and Latin America.[^xmas-postmortem]

**Impact (per Netflix's postmortem):** ELB problems began at 12:24 PM PT. Game consoles, mobile and several other device families lost the ability to start playback at around 3:30 PM PT and were restored at ~10:30 PM PT — a ~7-hour window for that device class. Final ELB state cleanup completed by ~8 AM PT on 25 December. The web on Mac/PC stayed up throughout, and devices already streaming when the outage started often kept playing.

**Netflix's response**: Rather than blaming AWS, Netflix invested in multi-region resilience: first Isthmus (surviving a regional ELB outage, mid-2013), then [full active-active across US regions](https://netflixtechblog.medium.com/active-active-for-multi-regional-resiliency-c47719f6685b) (late 2013), and by March 2016 a [global active-active deployment](https://netflixtechblog.com/global-cloud-active-active-and-beyond-a0fdfa2c3a45) that included Europe. It also built **Chaos Kong**, an exercise that simulates the failure of an entire AWS region to ensure Netflix can redirect all traffic to surviving regions.

[^xmas-postmortem]: Adrian Cockcroft, [A Closer Look at the Christmas Eve Outage](https://netflixtechblog.com/a-closer-look-at-the-christmas-eve-outage-d7b409a529ee), Netflix Tech Blog, 31 December 2012; AWS, [Summary of the December 24, 2012 Amazon ELB Service Event in the US-East Region](https://aws.amazon.com/message/680587/).

### The Simian Army

Netflix formalized chaos engineering with a suite of tools collectively called the Simian Army, described publicly in July 2011 (when much of it was still aspirational; Chaos Kong came later):[^simian-army]

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    A["2010–2011\nChaos Monkey\nrandom instance kill\nin business hours"]
    B["Jul 2011\nSimian Army\nLatency / Conformity / Doctor /\nJanitor / Security / Chaos Gorilla (AZ)"]
    C["2013–2015\nChaos Kong (Region)"]
    D["Oct 2014\nFIT — Failure Injection\nrequest-level via Zuul"]
    E["Sep 2015\nPrinciples of Chaos\n(Basiri, Hochstein, Rosenthal)"]
    F["Jul 2017\nChAP — Chaos\nAutomation Platform\ncanary-style experiments"]

    A --> B --> C --> D --> E --> F
```

*From killing single instances, to zone and region failures, to request-level injection and controlled experiments.*

| Tool                  | Purpose                                                             |
| --------------------- | ------------------------------------------------------------------- |
| **Chaos Monkey**      | Randomly terminates production instances during business hours      |
| **Latency Monkey**    | Injects artificial delays in REST client-server communication       |
| **Conformity Monkey** | Shuts down instances not conforming to best practices               |
| **Doctor Monkey**     | Monitors instance health (CPU, memory); removes unhealthy instances |
| **Janitor Monkey**    | Finds and disposes of unused cloud resources to reduce waste        |
| **Security Monkey**   | Finds security violations and misconfigured AWS security groups     |
| **Chaos Gorilla**     | Simulates outage of an entire AWS Availability Zone                 |
| **Chaos Kong**        | Simulates failure of an entire AWS Region                           |

[^simian-army]: [The Netflix Simian Army](https://netflixtechblog.com/the-netflix-simian-army-16e57fbab116), Netflix Tech Blog, 19 July 2011.

**Core philosophy**: In cloud environments, failures are inevitable and constant. Rather than hoping systems are resilient, proactively inject failures during business hours when engineers are present. This forces teams to build redundancy and graceful degradation from the start.

**An early test**: in April 2011 a major AWS US-East outage took down many customers. Netflix survived with minimal impact, crediting their resilience engineering practices.[^aws-2011] This validated the chaos engineering approach and accelerated its adoption across the organization.

Chaos engineering later evolved into Failure Injection Testing (FIT), introduced on 23 October 2014 by Kolton Andrus, Naresh Gopalani and Ben Schmaus.[^fit-post] Andrus subsequently co-founded Gremlin to commercialize chaos-engineering tooling. FIT provided more precise fault injection through Zuul at the request level, allowing targeted failure simulation rather than random instance termination.

In September 2015 the Netflix traffic and chaos team — Ali Basiri, Lorin Hochstein, Casey Rosenthal and others — codified the discipline as the [Principles of Chaos Engineering](https://principlesofchaos.org/), a four-step experimental method (define steady state → hypothesize it will hold in both control and experimental groups → introduce real-world events → try to disprove the hypothesis), with advanced principles such as running in production and minimizing blast radius.[^principles] By July 2017 this had matured into the **Chaos Automation Platform (ChAP)**, which runs canary-style chaos experiments against a small slice of live production traffic — comparing a control and an experimental cluster instead of randomly killing nodes.[^chap] Chaos Monkey itself remains available as an open-source project.[^chaos-monkey-oss]

[^aws-2011]: Adrian Cockcroft, [Lessons Netflix Learned from the AWS Outage](https://netflixtechblog.com/lessons-netflix-learned-from-the-aws-outage-deefe5fd0c04), Netflix Tech Blog, 29 April 2011.
[^fit-post]: Kolton Andrus, Naresh Gopalani, Ben Schmaus, [FIT: Failure Injection Testing](https://netflixtechblog.com/fit-failure-injection-testing-35d8e2a9bb2), Netflix Tech Blog, 23 October 2014.
[^principles]: Ali Basiri et al., [Chaos Engineering Upgraded](https://netflixtechblog.com/chaos-engineering-upgraded-878d341f15fa), Netflix Tech Blog, 25 September 2015; [Principles of Chaos Engineering](https://principlesofchaos.org/) (community spec, 2015).
[^chap]: Ali Basiri et al., [ChAP: Chaos Automation Platform](https://netflixtechblog.com/chap-chaos-automation-platform-53e6d528371f), Netflix Tech Blog, 26 July 2017.
[^chaos-monkey-oss]: [Netflix/chaosmonkey on GitHub](https://github.com/Netflix/chaosmonkey) — Spinnaker-integrated rewrite; its latest commit dates from October 2024.

## Delivery and completion

### Spinnaker: continuous delivery

Netflix's deployment system evolved through three generations:

1. **Manual deployments** → slow, error-prone.
2. **Asgard** → Netflix's first deployment tool, AWS-only, no end-to-end pipelines.
3. **Spinnaker** (open-sourced 16 November 2015)[^spinnaker] → multi-cloud continuous delivery platform with canary analysis, red/black (blue-green) deployments, and automated rollback.

Spinnaker replaced Asgard and was developed in partnership with Google, Microsoft, and Pivotal; it has since become a Continuous Delivery Foundation project.

[^spinnaker]: Andy Glover, [Global Continuous Delivery with Spinnaker](https://netflixtechblog.com/global-continuous-delivery-with-spinnaker-2a6896c23ba7), Netflix Tech Blog, 16 November 2015.

### Migration complete: January 2016

In early January 2016, Netflix shut down the last data-center components used by its streaming service.[^migration-announcement] The final pieces were billing, the most conservative workload because of the financial data, and customer and employee data management. On 6 January 2016, at CES, Netflix expanded service to over 130 new countries[^global-launch] — a global launch that leaned on capacity in multiple AWS regions.

[^global-launch]: Reed Hastings, [Netflix is Now Available Around the World](https://about.netflix.com/news/netflix-is-now-available-around-the-world), Netflix corporate blog, 6 January 2016.

### What got harder

#### The "Death Star" dependency graph

With hundreds of microservices, inter-service dependencies formed a dense, nearly impenetrable web — visualizations of the runtime call graph resembled the Death Star from Star Wars.

- **Impact**: Engineers could not reason about the blast radius of changes. A single service update could trigger unexpected failures in distant downstream services.
- **Resolution**: Netflix built internal tools such as **Vizceral** (real-time traffic visualization, [open-sourced in August 2016](https://netflixtechblog.com/vizceral-open-source-acc0c32113fe)) to make the dependency graph observable during incidents.

#### Testing at scale

Traditional integration testing became unmanageable with hundreds of microservices.

- **Impact**: End-to-end test suites became slow, flaky, and incomplete. Full-stack testing of all possible service interactions was combinatorially infeasible.
- **Resolution**: Netflix shifted from pre-production integration testing to production testing via canary deployments and chaos engineering. They built [Product Integration Testing](https://netflixtechblog.com/product-integration-testing-at-the-speed-of-netflix-72e4117734a7) to balance deployment velocity with quality assurance.

#### Organisational coupling

Microservices require organizational alignment. A team cannot deploy independently if its service shares a database or deployment pipeline with another team.

- **Impact**: [Conway's Law](https://en.wikipedia.org/wiki/Conway%27s_law) in action — the architecture could only be as decoupled as the organization.
- **Resolution**: Netflix teams adopted the "Full Cycle Developer" model (described in a 2018 post as one approach, not a company-wide mandate):[^fcd] a team owns the full lifecycle of its services — design, development, testing, deployment, operations, and support. Centralized platform teams provide shared "Paved Road" tooling rather than mandating specific technologies.

[^fcd]: Philip Fisher-Ogden, Greg Burrell, Dianne Marsh, [Full Cycle Developers at Netflix — Operate What You Build](https://netflixtechblog.com/full-cycle-developers-at-netflix-a08c31f83249), Netflix Tech Blog, 17 May 2018.

## Outcome

### Before and after

| Metric                  | 2008 (Monolith)         | 2016 (Microservices)                             | Change |
| ----------------------- | ----------------------- | ------------------------------------------------ | ------ |
| Subscribers             | 9.4 million (incl. DVD) | [89 million paid streaming](https://www.sec.gov/Archives/edgar/data/1065280/000162828017000496/nflx201610k.htm) (end of 2016) | ~9.5x  |
| API requests/day        | Not published           | 2+ billion (early 2013)                          | —      |
| Services                | 1 monolith              | Hundreds                                         | —      |
| Database technology     | Oracle                  | Mainly Cassandra (50+ clusters, 2013)            | —      |
| Deploy frequency        | Coordinated releases    | Hundreds per day (2015)[^principles]             | —      |

### Side effects

- **Netflix Open Connect CDN**: With the control plane on AWS, Netflix put its own hardware investment into video delivery (announced June 2012). By May 2015, Netflix accounted for ~36.5% of downstream North American internet traffic during peak evening hours.[^sandvine]
- **Netflix OSS influence**: The open-source tools Netflix built became the basis of Spring Cloud Netflix, which carried them to many Java teams outside the company.

[^sandvine]: Sandvine *Global Internet Phenomena* data, as reported on 28 May 2015 by [Variety](https://variety.com/2015/digital/news/netflix-bandwidth-usage-internet-traffic-1201507187/) and [The Washington Post](http://web.archive.org/web/20160405100149/https://www.washingtonpost.com/news/the-switch/wp/2015/05/28/netflix-now-accounts-for-almost-37-percent-of-our-internet-traffic/).

## After the migration: microservices to platform (2016–2026)

The 2016 milestone closed the migration project but opened a second arc: turning the microservices estate into a managed *platform*, federating the API surface with GraphQL, and quietly retiring the early Netflix OSS fat-client libraries that defined "cloud-native Java" between 2012 and 2018.

### Internal platforms (2014–2023)

| Platform      | Role                                                                                                         | Public dates                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| **Atlas**     | Multi-dimensional time-series telemetry; the metric backbone for every microservice                          | Open-sourced 12 Dec 2014[^atlas]                                                                                                        |
| **Mantis**    | Reactive stream-processing for operational and product telemetry; runs alerting and anomaly detection        | [Described publicly in 2016](https://netflixtechblog.com/stream-processing-with-mantis-78af913f51a6); open-sourced 21 Oct 2019[^mantis] |
| **Spinnaker** | Multi-cloud continuous delivery with canary, red/black, and automated rollback; replaced Asgard              | Open-sourced 16 Nov 2015[^spinnaker]; later a Continuous Delivery Foundation project                                                    |
| **Titus**     | Container scheduler over EC2 fleets; absorbed workloads previously baked by Asgard + Aminator into AMIs      | Open-sourced 18 Apr 2018[^titus]                                                                                                        |
| **Cosmos**    | Microservice-based media-compute platform that replaced the monolithic *Reloaded* video pipeline (2018–2023) | Internal; no OSS release[^cosmos]                                                                                                       |

[^atlas]: Brian Harrington, [Introducing Atlas: Netflix's Primary Telemetry Platform](https://netflixtechblog.com/introducing-atlas-netflixs-primary-telemetry-platform-bd31f4d8ed9a), Netflix Tech Blog, 12 December 2014.
[^mantis]: [Open Sourcing Mantis: A Platform For Building Cost-Effective, Realtime, Operations-Focused Applications](https://netflixtechblog.com/open-sourcing-mantis-a-platform-for-building-cost-effective-realtime-operations-focused-5b8ff387813a), Netflix Tech Blog, 21 October 2019.
[^titus]: Andrew Spyker et al., [Titus, the Netflix container management platform, is now open source](https://netflixtechblog.com/titus-the-netflix-container-management-platform-is-now-open-source-f868c9fb5436), Netflix Tech Blog, 18 April 2018.
[^cosmos]: [The Netflix Cosmos Platform: Orchestrated Functions as a Microservice](https://netflixtechblog.com/the-netflix-cosmos-platform-35c14d9351ad) and [Rebuilding Netflix Video Processing Pipeline with Microservices](https://netflixtechblog.com/rebuilding-netflix-video-processing-pipeline-with-microservices-4e5e6310e359), Netflix Tech Blog. Cosmos started in 2018 as the strangler around the *Reloaded* monolith; the cutover completed September 2023.

The earlier design decisions are only sustainable with this layer under them: Atlas instruments calls, Mantis processes operational events in real time, Spinnaker runs canary rollouts and Titus schedules the containers.

### Federated GraphQL and the Studio platform (2018–2024)

Netflix's *Studio Edge*, the API layer for its content production tools, became the proving ground for federated GraphQL. Per-domain teams ship their own subgraphs as **Domain Graph Services (DGS)**, and an Apollo-style federation gateway composes them into a single supergraph.[^dgs-fed] Netflix open-sourced the **DGS framework** in February 2021; in March 2024 it was integrated with Spring for GraphQL with comparable performance, and [version 10.0.0](https://github.com/Netflix/dgs-framework/releases/tag/v10.0.0) (December 2024) removed the legacy implementation.[^dgs-spring]

Federation matters here for the same reasons microservices did: it lets many domain teams own their own schema, deploy independently, and present a single coherent API to clients. It also softens the original "fat client" pain — the gateway, not each consumer service, owns cross-cutting concerns like auth, persisted queries, and field-level resolution.

[^dgs-fed]: Tejas Shikhare, [How Netflix Scales its API with GraphQL Federation (Part 1)](https://netflixtechblog.com/how-netflix-scales-its-api-with-graphql-federation-part-1-ae3557c187e2), Netflix Tech Blog, 2020; [How Netflix Content Engineering Makes a Federated Graph Searchable](https://netflixtechblog.com/how-netflix-content-engineering-makes-a-federated-graph-searchable-5c0c1c7d7eaf), Netflix Tech Blog, 2022.
[^dgs-spring]: [Open Sourcing the Netflix Domain Graph Service Framework: GraphQL for Spring Boot](https://netflixtechblog.com/open-sourcing-the-netflix-domain-graph-service-framework-graphql-for-spring-boot-92b9dcecda18), Netflix Tech Blog, February 2021; [A Tale of Two Frameworks: The DGS Framework Meets Spring GraphQL](https://netflixtechblog.medium.com/a-tale-of-two-frameworks-the-domain-graph-service-framework-meets-spring-graphql-f8237f09c389), Netflix Tech Blog, 8 April 2024.

### Sunset of the original Netflix OSS stack

The early Java fat-client stack — Eureka, Ribbon, Hystrix, Archaius, Zuul 1 — was a perfect fit for 2012's problem (cloud-native discovery and resilience inside a Java-only fleet) and a poor fit for 2020's problem (polyglot services, sidecar meshes, heterogeneous schedulers). Their fates differ. Hystrix entered maintenance mode in 2018, Ribbon is "on maintenance" (parts still run in production), Archaius 1.x and Zuul 1 were superseded by later versions, and **Eureka 1.x remains an active, core part of Netflix service discovery**.[^oss-sunset] What changed most is inter-process communication: Netflix has been moving it into Envoy sidecars that learn about services from Eureka through on-demand cluster discovery.[^netflix-mesh]

Where each tool ended up:

| Tool         | What changed                                                                                                               | Where it stands                                                                                                                     |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Eureka**   | The Eureka 2.0 read/write split rewrite was discontinued; a Java-first client library is harder to use from non-JVM stacks | 1.x is still active and is the source of truth for the Envoy mesh, via **on-demand cluster discovery** (2023)                       |
| **Ribbon**   | Bespoke Java client-side IPC is hard to keep at parity across languages and protocols (REST, GraphQL, gRPC)                | Envoy sidecar at Netflix; Spring Cloud LoadBalancer for Spring users                                                                |
| **Hystrix**  | Static thread-pool/semaphore sizes are hard to tune; project in maintenance since November 2018                            | **resilience4j** for new Java projects; **Netflix `concurrency-limits`** for adaptive in-process limits[^cc-limits]                 |
| **Archaius** | The 1.x line is an unmaintained snapshot                                                                                   | Development continues in the 2.x branch; Spring users typically use Spring Cloud Config                                             |
| **Zuul 1**   | Servlet/blocking model bottlenecked at edge scale; superseded by an async (Netty) rewrite                                  | **Zuul 2**, [open-sourced in May 2018](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3) as Netflix's cloud front door |

`Netflix/concurrency-limits` is worth singling out: instead of fixed pools, it estimates the maximum in-flight count using TCP-style congestion-control algorithms (Vegas, Gradient2). The limit moves with observed latency, so the service sheds load (HTTP 429 / gRPC `RESOURCE_EXHAUSTED`) before queues blow up — solving the same cascading-failure problem Hystrix did, without per-dependency tuning.[^cc-limits]

[^oss-sunset]: See the project pages: [Hystrix](https://github.com/Netflix/Hystrix#hystrix-status), [Ribbon](https://github.com/Netflix/ribbon#project-status-on-maintenance), [Archaius](https://github.com/Netflix/archaius), [Eureka wiki](https://github.com/Netflix/eureka/wiki); and Spring's [December 2018 announcement](https://spring.io/blog/2018/12/12/spring-cloud-greenwich-rc1-available-now) moving its Hystrix, Ribbon, Zuul 1 and Archaius 1 modules into maintenance mode.
[^netflix-mesh]: David Vroom et al., [Zero Configuration Service Mesh with On-Demand Cluster Discovery](https://netflixtechblog.com/zero-configuration-service-mesh-with-on-demand-cluster-discovery-ac6483b52a51), Netflix Tech Blog, August 2023.
[^cc-limits]: [Netflix/concurrency-limits on GitHub](https://github.com/Netflix/concurrency-limits); Eran Landau et al., [Performance Under Load — Adaptive Concurrency Limits @ Netflix](https://netflixtechblog.medium.com/performance-under-load-3e6fa9a60581), Netflix Tech Blog, 2018.

## Lessons

- **Migrate incrementally.** Monolith and services ran side by side for years; the monolith was starved of traffic, not switched off. Move the simple, stateless workloads first and the financially sensitive ones last. Netflix finished with billing.
- **The data is the hard part.** Source-of-truth systems moved after the first customer-facing services, went through an intermediate store, needed two-way replication while both worlds were live, and forced teams to relearn modelling without joins or transactions. Budget for that, not just for extracting services.
- **Let production problems justify tools.** Eureka, Hystrix and Zuul answered specific pain. Netflix built them because little else fitted in 2011-2013; today, check what Kubernetes, Envoy or a service mesh already give you before writing your own.
- **Inject failure deliberately, and early.** Chaos Monkey predates the April 2011 outage that Netflix rode out. Start with killing one instance in business hours, then work up to zones and regions. It is working when terminations become boring.
- **Cloud-native is a design property.** Assume instances vanish, addresses change and dependencies fail: timeouts, fallbacks and replication across zones are defaults, not extras.
- **The organisation has to match.** Services that share a database or a release pipeline are not independent. Netflix paired team ownership with a "paved road" of supported tooling that teams are encouraged, not required, to use.
- **Do not copy the architecture without the reason.** Netflix did this because streaming demand was outgrowing a data center. Its monolith had carried 9.4 million subscribers. A modular monolith is the better choice while teams can still ship without blocking each other, and microservices without tracing, logging and per-service metrics are harder to debug than what they replaced.

## References

### Netflix engineering

- [Completing the Netflix Cloud Migration](https://about.netflix.com/en/news/completing-the-netflix-cloud-migration) - Official announcement of migration completion, January 2016
- [A Closer Look at the Christmas Eve Outage](https://netflixtechblog.com/a-closer-look-at-the-christmas-eve-outage-d7b409a529ee) - Post-mortem of the December 2012 AWS ELB outage
- [NoSQL at Netflix](https://netflixtechblog.com/nosql-at-netflix-e937b660b4c) - Why Netflix chose SimpleDB, HBase and Cassandra, January 2011
- [Active-Active for Multi-Regional Resiliency](https://netflixtechblog.medium.com/active-active-for-multi-regional-resiliency-c47719f6685b) - US multi-region active-active, 2013
- [Global Cloud — Active-Active and Beyond](https://netflixtechblog.com/global-cloud-active-active-and-beyond-a0fdfa2c3a45) - Global multi-region deployment, March 2016
- [Benchmarking Cassandra Scalability on AWS — Over a Million Writes per Second](https://netflixtechblog.com/benchmarking-cassandra-scalability-on-aws-over-a-million-writes-per-second-39f45f066c9e) - Cassandra performance validation, November 2011
- [Introducing Hystrix for Resilience Engineering](https://netflixtechblog.com/introducing-hystrix-for-resilience-engineering-13531c1ab362) - Hystrix circuit breaker announcement, November 2012
- [Announcing Zuul: Edge Service in the Cloud](https://netflixtechblog.com/announcing-zuul-edge-service-in-the-cloud-ab3af5be08ee) - Zuul API gateway announcement, June 2013
- [Open Sourcing Zuul 2](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3) - Zuul 2 async architecture, May 2018
- [Netflix Shares Cloud Load Balancing And Failover Tool: Eureka!](https://netflixtechblog.com/netflix-shares-cloud-load-balancing-and-failover-tool-eureka-c10647ef95e5) - Eureka service discovery announcement, September 2012
- [The Netflix Simian Army](https://netflixtechblog.com/the-netflix-simian-army-16e57fbab116) - Chaos engineering tools announcement, July 2011
- [Full Cycle Developers at Netflix — Operate What You Build](https://netflixtechblog.com/full-cycle-developers-at-netflix-a08c31f83249) - Engineering culture and ownership model, May 2018
- [Global Continuous Delivery with Spinnaker](https://netflixtechblog.com/global-continuous-delivery-with-spinnaker-2a6896c23ba7) - Spinnaker announcement, November 2015
- [Lessons Netflix Learned from the AWS Outage](https://netflixtechblog.com/lessons-netflix-learned-from-the-aws-outage-deefe5fd0c04) - Resilience validation during April 2011 AWS outage
- [Zero Configuration Service Mesh with On-Demand Cluster Discovery](https://netflixtechblog.com/zero-configuration-service-mesh-with-on-demand-cluster-discovery-ac6483b52a51) - Netflix's shift toward Envoy-based service mesh
- [Introducing Atlas: Netflix's Primary Telemetry Platform](https://netflixtechblog.com/introducing-atlas-netflixs-primary-telemetry-platform-bd31f4d8ed9a) - Atlas open-source announcement, December 2014
- [Open Sourcing Mantis](https://netflixtechblog.com/open-sourcing-mantis-a-platform-for-building-cost-effective-realtime-operations-focused-5b8ff387813a) - Mantis stream-processing platform, October 2019
- [Titus, the Netflix container management platform, is now open source](https://netflixtechblog.com/titus-the-netflix-container-management-platform-is-now-open-source-f868c9fb5436) - Titus open-source announcement, April 2018
- [The Netflix Cosmos Platform](https://netflixtechblog.com/the-netflix-cosmos-platform-35c14d9351ad) and [Rebuilding Netflix Video Processing Pipeline with Microservices](https://netflixtechblog.com/rebuilding-netflix-video-processing-pipeline-with-microservices-4e5e6310e359) - Cosmos media compute platform
- [How Netflix Scales its API with GraphQL Federation (Part 1)](https://netflixtechblog.com/how-netflix-scales-its-api-with-graphql-federation-part-1-ae3557c187e2) - Federated GraphQL adoption
- [Open Sourcing the Netflix Domain Graph Service Framework](https://netflixtechblog.com/open-sourcing-the-netflix-domain-graph-service-framework-graphql-for-spring-boot-92b9dcecda18) - DGS framework, February 2021
- [Performance Under Load — Adaptive Concurrency Limits @ Netflix](https://netflixtechblog.medium.com/performance-under-load-3e6fa9a60581) - Rationale for `Netflix/concurrency-limits`
- [ChAP: Chaos Automation Platform](https://netflixtechblog.com/chap-chaos-automation-platform-53e6d528371f) - Canary-style chaos experiments, July 2017
- [Chaos Engineering Upgraded](https://netflixtechblog.com/chaos-engineering-upgraded-878d341f15fa) and [Principles of Chaos Engineering](https://principlesofchaos.org/) - Formal scientific method, September 2015

### Conference talks

- [Mastering Chaos — A Netflix Guide to Microservices](https://www.infoq.com/presentations/netflix-chaos-microservices/) - Josh Evans, QCon San Francisco, 2016
- [Microservices at Netflix Scale: Principles, Tradeoffs & Lessons Learned](http://web.archive.org/web/20170922105408/http://gotocon.com/amsterdam-2016/presentation/Microservices%20at%20Netflix%20Scale%20-%20First%20Principles,%20Tradeoffs%20&%20Lessons%20Learned) - Ruslan Meshenberg, GOTO Amsterdam, 2016

### AWS and external

- [Netflix's Transition to High-Availability Storage Systems](https://media.amazonwebservices.com/Netflix_Transition_to_a_Key_v3.pdf) - Sid Anand, October 2010
- [Big movies, big data: Netflix embraces NoSQL in the cloud](https://www.infoworld.com/article/2171162/big-movies-big-data-netflix-embraces-nosql-in-the-cloud.html) - InfoWorld, May 2013
- [AWS Case Study: Netflix](https://aws.amazon.com/solutions/case-studies/innovators/netflix/) - AWS's account of the Netflix migration
- [Adrian Cockcroft, Netflix Heads into the Clouds](https://www.usenix.org/system/files/login/articles/cockcroft_0.pdf) - USENIX ;login: article on Netflix's cloud architecture strategy

### Papers

- [Titus: Introducing Containers to the Netflix Cloud](https://queue.acm.org/detail.cfm?id=3158370) - ACM Queue paper on Netflix's container management platform
