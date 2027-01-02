---
title: "Multi-Region Architecture"
description: "Active-passive, active-active and cell-based multi-region designs: replication, conflict resolution, global routing, data residency, and the approaches Netflix, Slack, Uber, CockroachDB and Spanner take."
date: 2026-09-01
lastVerified: 2027-01-02
tags: ["distributed-systems", patterns, "system-design", reliability]
---
# Multi-Region Architecture

Running a system in two or more geographic regions can lower user-perceived latency, survive the loss of a whole region and satisfy data-residency law. The bill arrives as coordination: every guarantee that spans regions costs round trips. This note covers the three reusable designs (active-passive, active-active, cell-based), the replication and conflict-resolution choices each forces on you, global traffic routing, what production systems do, and the legal constraints that shape all of it.

## The short version

The core decision is where to put the consistency boundary:

- **Active-passive:** one writer, simple consistency, slower failover.
- **Active-active:** several writers, fast failover, conflicts to resolve.
- **Cell-based:** isolated slices that limit blast radius, whichever of the above you pick.

Partitions between regions will happen, so during one you give up either consistency or availability for the affected data. Many systems choose eventual consistency with idempotent operations and reconciliation: replicas may diverge for a while and then converge.

Rough planning figures (measure your own paths; the failover times depend on how much is pre-provisioned):

| Metric                                | Rough value        |
| ------------------------------------- | ------------------ |
| Cross-region RTT (US-East to EU-West) | 70-90ms            |
| Cross-region RTT (US-East to Tokyo)   | 140-170ms          |
| Sync replication latency penalty      | ≥ 1 RTT per write  |
| Async replication lag (normal)        | 10ms - 1s          |
| Async replication lag (degraded)      | Minutes to hours   |
| Active-active failover                | Seconds            |
| Active-passive failover               | Minutes (scale-up) |
| Cell-based drain (Slack, design goal) | < 5 minutes        |

## Why one region is not enough

### What a single region cannot do

**Latency ceiling**: A user in Tokyo accessing servers in US-East experiences 150-200ms RTT before any processing. Delays beyond about 100 ms stop feeling instant in an interactive application.

**Availability ceiling**: A single region, even with multiple availability zones, shares failure domains: regional network issues, power grid problems, or cloud provider outages. AWS us-east-1 has had region-wide incidents that multiple AZs did not protect against, such as the [October 2025 DynamoDB disruption](https://aws.amazon.com/message/101925/).

**Compliance barriers**: GDPR does not itself mandate data localization, but Chapter V restricts cross-border transfers. Transfers to US organisations certified under the [EU–US Data Privacy Framework](https://commission.europa.eu/document/fa09cbad-dd7d-4684-ae60-be03fcb0fddf_en) are covered by an adequacy decision; most other transfers rely on tools such as Standard Contractual Clauses plus a Transfer Impact Assessment ([Schrems II](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX%3A62018CJ0311)). The Framework's durability is contested (an appeal, C-703/25 P, is pending and the [EDPB has asked the Commission to reassess it](https://www.edpb.europa.eu/system/files/2026-08/edpb_letter_20260731_us_supremecourt_judgment_trump_v_slaughter_en.pdf)), which pushes many teams to keep EU personal data on EU-hosted infrastructure. Russia 152-FZ and China PIPL/CSL go further with hard localization requirements for some data; India DPDP 2023 and UAE PDPL restrict transfers conditionally, with sectoral rules adding localization. A single-region architecture cannot satisfy conflicting jurisdiction requirements.

### Why naive multi-region fails

**Approach 1: Synchronous replication everywhere**

Write latency becomes `RTT-to-quorum + processing` (one RTT for a single remote ack, more if the protocol does prepare/commit phases). For US-to-EU replication that is at least 80–100 ms per write before any work happens; cross-continent paths quickly exceed 200 ms. Users experience this as application sluggishness. Under high load, write queues back up and cascade into failures.

**Approach 2: Read replicas only, single primary**

Reads are fast (local), but writes route to a single region. Users far from the primary experience write latency. During primary region failure, writes are unavailable until manual failover—RTO measured in minutes to hours.

**Approach 3: Multi-primary without conflict resolution**

Concurrent writes to the same data in different regions corrupt state. Last-write-wins by wall clock fails because clock skew between regions can reach seconds when time synchronization misbehaves. The system appears to work until edge cases surface in production.

### The core challenge

The fundamental tension: **coordination across regions requires communication, communication requires time, and time is latency**. Strong consistency demands coordination. Lower latency demands less coordination. You cannot have both.

Multi-region architecture exists to navigate this tension by:

1. Defining clear consistency boundaries (what must be consistent, what can be eventual)
2. Choosing replication strategies that match latency requirements
3. Designing conflict resolution for inevitable concurrent writes
4. Building isolation boundaries to limit failure propagation

## Design paths

### Path 1: Active-passive

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Primary Region (US-East)"
        PP[("Primary DB")]
        SP["Services"]
    end

    subgraph "Standby Region (US-West)"
        PS[("Standby DB")]
        SS["Services (idle)"]
    end

    Users -->|All traffic| SP
    SP --> PP
    PP -->|"Async replication"| PS

    style PS stroke-dasharray: 5 5
    style SS stroke-dasharray: 5 5
```

*Active-passive: all traffic goes to primary region; standby receives replicated data but serves no traffic until failover.*

**How it works:**

- One region (primary) handles all read and write traffic
- Standby region receives asynchronously replicated data
- Standby services may be scaled down or off to reduce cost
- Failover promotes standby to primary (manual or automated)

**When to choose:**

- Write latency is critical (single-writer means no cross-region coordination)
- Operational simplicity is prioritized
- Cost is a concern (standby can run minimal infrastructure)
- RTO of minutes is acceptable

**Key characteristics:**

- **RPO**: Depends on replication lag (typically seconds to minutes)
- **RTO**: Minutes to tens of minutes (standby scale-up, DNS propagation)
- **Consistency**: Strong within primary region
- **Cost**: Lower (standby runs minimal or no compute)

**Failover process:**

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Mon as Monitor
    participant DNS as Global DNS / LB
    participant Pri as Primary region
    participant Std as Standby region
    participant App as App services (standby)

    Mon->>Pri: Health checks fail (timeout / 5xx)
    Mon->>Mon: Confirm beyond suppression threshold
    Mon->>Pri: Fence (revoke writes, stop replication)
    Mon->>Std: Promote standby DB to primary
    Std-->>Mon: Promotion complete (new write endpoint)
    Mon->>App: Scale up to production capacity
    App-->>Mon: Ready (warm caches, dependencies healthy)
    Mon->>DNS: Repoint write traffic to standby region
    DNS-->>App: Production traffic begins
    App->>App: Smoke / synthetic checks pass
    Mon-->>Mon: Declare recovery complete (RTO clock stops)
```

*Active-passive failover sequence: detect, fence, promote, scale up, re-route, verify. Fencing comes before promotion to prevent split-brain writes. Scale-up is usually the long pole when the standby is warm rather than hot.*

**Trade-offs vs active-active:**

| Aspect                 | Active-Passive         | Active-Active                    |
| ---------------------- | ---------------------- | -------------------------------- |
| Write latency          | Lowest (single region) | Higher if sync, same if async    |
| RTO                    | Minutes                | Seconds                          |
| Operational complexity | Lower                  | Higher                           |
| Cost                   | Lower                  | Higher                           |
| Consistency model      | Strong                 | Eventually consistent or complex |
| Conflict handling      | None (single writer)   | Required                         |
| Min regions for safety | 2                      | 3 (for quorum-based writes)      |

**Real-world consideration:** [AWS Elastic Disaster Recovery](https://docs.aws.amazon.com/drs/latest/userguide/CloudEndure-Concepts.html) achieves an RTO of typically 5–20 minutes (dominated by OS boot time) and a sub-second RPO via continuous block-level replication. [Amazon Aurora Global Database](https://aws.amazon.com/rds/aurora/global-database/) advertises sub-second cross-region replication lag, RTO under one minute on unplanned failover, and RPO of zero on a [managed switchover](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-global-database-disaster-recovery.html) (RPO ≈ 1 s on unplanned failover). The Aurora PostgreSQL `rds.global_db_rpo` parameter even lets you cap the allowed lag — primary writes block once it is exceeded. These tools automate the mechanics; what they cannot eliminate is the scale-up time when the standby tier was kept warm rather than hot.

### Path 2: Active-active

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Region A"
        LBA["Load Balancer"]
        SA["Services"]
        DA[("Database")]
    end

    subgraph "Region B"
        LBB["Load Balancer"]
        SB["Services"]
        DB[("Database")]
    end

    GLB["Global LB"] --> LBA & LBB
    LBA --> SA --> DA
    LBB --> SB --> DB

    DA <-->|"Bidirectional<br/>Replication"| DB
```

*Active-active: both regions serve traffic simultaneously with bidirectional data replication.*

**How it works:**

- All regions actively serve production traffic
- Each region has full read/write capability
- Data replicates bidirectionally between regions
- Conflict resolution handles concurrent writes to same data

**When to choose:**

- Near-zero RTO is required (no failover delay)
- Users are globally distributed (each region serves local users)
- Write availability cannot be sacrificed during region failures
- Team can handle conflict resolution complexity

**Key characteristics:**

- **RPO**: Zero (no data loss if replication is synchronous) or near-zero (async)
- **RTO**: Seconds (traffic reroutes automatically)
- **Consistency**: Eventually consistent (async) or linearizable (sync with latency cost)
- **Cost**: Higher (full capacity in all regions)

**Conflict resolution strategies:**

| Strategy                | How It Works                          | Trade-offs                                  |
| ----------------------- | ------------------------------------- | ------------------------------------------- |
| Last-Write-Wins (LWW)   | Timestamp-based; later write wins     | Simple but loses earlier concurrent writes  |
| Application-level merge | Custom logic per data type            | Flexible but complex to implement correctly |
| CRDTs                   | Mathematically guaranteed convergence | Limited data structures, can grow unbounded |
| Quorum writes           | Majority must agree                   | Higher latency, reduced availability        |

Netflix is the best-known example: active-active across AWS regions since 2013, covered [below](#netflix-active-active-multi-region).

**Two regions vs three (active-active-active):**

A two-region active-active deployment cannot vote itself out of a partition: each side sees the other vanish and has no quorum to lean on. Anything stronger than CRDT/LWW semantics needs **three or more regions** so that a majority quorum can keep accepting writes when one region is unreachable. This is the topology Spanner, CockroachDB, and YugabyteDB recommend (Spanner's default is `2+2+1` voters, the last a witness). A managed DynamoDB analogue is [Multi-Region Strong Consistency (MRSC)](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-global-table-design.html), which spans exactly three Regions (three replicas, or two replicas plus a witness); the default Multi-Region Eventual Consistency mode runs across two or more Regions with last-writer-wins.

### Path 3: Cell-based architecture

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Router_A["Cell router<br/>(per-tenant / per-shard)"]

    subgraph Region["Region"]
        subgraph CellA1["Cell A1 (impaired)"]
            SA1["Services"]
            DA1[("Data")]
            SA1 --> DA1
        end
        subgraph CellA2["Cell A2"]
            SA2["Services"]
            DA2[("Data")]
            SA2 --> DA2
        end
        subgraph CellA3["Cell A3"]
            SA3["Services"]
            DA3[("Data")]
            SA3 --> DA3
        end
    end

    Router_A --> SA1 & SA2 & SA3

```

*Cell-based architecture: each cell is an isolated, complete deployment serving a subset of users; failure in Cell A1 doesn't affect A2 or A3.*

**How it works:**

- Workload is partitioned into isolated cells
- Each cell is a complete, independent deployment
- Cells don't share state with other cells
- Users are routed to a specific cell (by user ID, tenant, geography)
- Cell failure affects only users assigned to that cell

**When to choose:**

- Blast radius limitation is critical
- Multi-tenant systems where tenant isolation is required
- Gradual rollout of changes (per-cell deployment)
- High availability requirements where zone/region failures are unacceptable

**Key characteristics:**

- **Blast radius**: Limited to cell size (e.g., 1/N of users)
- **Independence**: Cells don't communicate with each other
- **Scaling**: Add more cells rather than scaling cell size
- **Complexity**: Cell routing, cross-cell operations (rare)

**Cell sizing considerations:**

| Cell Size             | Blast Radius | Cost Efficiency | Operational Overhead |
| --------------------- | ------------ | --------------- | -------------------- |
| Small (1% of users)   | Minimal      | Lower           | Higher (more cells)  |
| Medium (10% of users) | Moderate     | Balanced        | Moderate             |
| Large (25% of users)  | Higher       | Higher          | Lower                |

Slack's version, with availability zones as cells, is covered [below](#slack-cellular-architecture).

**Combining with active-active:**

Cell-based architecture is orthogonal to active-passive/active-active:

- **Active-passive cells**: Each cell has a primary and standby
- **Active-active cells**: Cells in different regions serve same user partition
- **Region-scoped cells**: Cells within a region, replicated to other regions

### Decision framework

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A["Multi-Region<br/>Decision"] --> B{"RTO requirement?"}
    B -->|"Minutes OK"| C["Active-Passive"]
    B -->|"Seconds required"| D{"Can handle<br/>conflict resolution?"}
    D -->|"No"| E["Active-Active<br/>with partitioned data"]
    D -->|"Yes"| F["Active-Active<br/>with conflict resolution"]

    G{"Blast radius<br/>concern?"}
    C --> G
    F --> G
    E --> G
    G -->|"Yes"| H["Add Cell-Based<br/>Isolation"]
    G -->|"No"| I["Single deployment<br/>per region"]
```

*Decision tree for multi-region architecture patterns based on RTO requirements, conflict handling capability, and blast radius concerns.*

## Data replication strategies

### Synchronous replication

**How it works:**

Write is not acknowledged until all (or quorum of) replicas confirm receipt.

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Primary
    participant N as Nearby replica
    participant R as Remote region
    C->>P: write
    alt synchronous
        P->>R: replicate
        R-->>P: ack after 1 cross-region RTT
        P-->>C: committed
    else asynchronous
        P-->>C: committed
        P-)R: replicate later
    else semi-synchronous
        P->>N: replicate
        N-->>P: ack
        P-->>C: committed
        P-)R: replicate later
    end
```

**Latency impact:**

Write latency ≈ `1 × RTT to the farthest replica whose ack is required + processing` (more for multi-round protocols such as 2PC)

For US-East to EU-West (80ms RTT):

- Minimum write latency: 80ms + processing; two round trips cost at least 160ms
- P99 can be several times higher under load

**When to use:**

- Zero RPO is mandatory (financial transactions, audit logs)
- Data loss is worse than latency
- Write volume is low enough to absorb latency

**Implementations:**

- **Google Spanner**: Synchronous Paxos-based replication; external consistency via TrueTime
- **CockroachDB**: Raft-based; write committed when majority of voting replicas acknowledges; uses Hybrid Logical Clocks rather than TrueTime
- **YugabyteDB**: Raft per tablet for synchronous multi-region; [xCluster](https://docs.yugabyte.com/stable/explore/going-beyond-sql/asynchronous-replication-ysql/) for async DR or active-active topologies
- **Calvin** (and the now-retired Fauna service): A different approach — replicate the *transaction input log* via Paxos and execute deterministically on every replica, eliminating 2PC[^calvin]

[^calvin]: Thomson, Diamond, Weng, Ren, Shao, Abadi, [_Calvin: Fast Distributed Transactions for Partitioned Database Systems_](https://cs.yale.edu/homes/thomson/publications/calvin-sigmod12.pdf) (SIGMOD 2012). FaunaDB (later Fauna) built a Calvin-inspired engine; the hosted service ended on May 30, 2025; later research (SLOG 2019, Detock 2023) extends it for multi-region.

### Asynchronous replication

**How it works:**

Primary acknowledges write immediately, replicates in background.

**Latency impact:**

Write latency = local processing only (microseconds to milliseconds)

**Replication lag:**

| Condition          | Typical Lag            |
| ------------------ | ---------------------- |
| Normal operation   | 10ms - 1s              |
| Network congestion | Seconds to minutes     |
| Region degradation | Minutes to hours       |
| Uber HiveSync P99  | ~20 minutes (batch)    |
| AWS Aurora Global  | Sub-second (streaming) |

**When to use:**

- Write throughput is critical
- Temporary inconsistency is acceptable
- RPO of seconds-to-minutes is tolerable

**Risk:**

Primary failure before replication completes = data loss. Committed writes may not have propagated.

### Semi-synchronous replication

**How it works:**

Synchronously replicate to N replicas; asynchronously to others.

**Trade-off:**

- Better durability than fully async (data exists in N+1 locations)
- Better latency than fully sync (only N replicas in critical path)
- Common pattern: sync to one replica in same region, async to others

**Implementations:**

- MySQL semi-sync replication
- PostgreSQL synchronous standby with async secondaries

### Replication topology patterns

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Star Topology"
        PS[("Primary")] --> RS1[("Replica 1")]
        PS --> RS2[("Replica 2")]
        PS --> RS3[("Replica 3")]
    end

    subgraph "Chain Topology"
        PC[("Primary")] --> RC1[("Replica 1")] --> RC2[("Replica 2")]
    end

    subgraph "Mesh Topology"
        PM1[("Node 1")] <--> PM2[("Node 2")]
        PM2 <--> PM3[("Node 3")]
        PM3 <--> PM1
    end
```

*Replication topologies: Star (primary to all replicas), Chain (reduces primary load), Mesh (multi-primary active-active).*

| Topology | Use Case                        | Trade-off                   |
| -------- | ------------------------------- | --------------------------- |
| Star     | Active-passive, read replicas   | Primary is bottleneck       |
| Chain    | Reduce primary replication load | Higher lag to end of chain  |
| Mesh     | Active-active multi-primary     | Complex conflict resolution |

## Conflict resolution

### The conflict problem

In active-active systems, concurrent writes to the same data in different regions create conflicts:

```text
Region A: SET user.name = "Alice" @ T1
Region B: SET user.name = "Bob" @ T1
```

Both writes succeed locally. When replication happens, which value wins?

### Last-Write-Wins (LWW)

**Mechanism:** Attach timestamp to each write; higher timestamp wins.

```typescript
type LWWValue<T> = {
  value: T
  timestamp: number // Hybrid logical clock recommended
  nodeId: string // deterministic tie-breaker
}

function merge<T>(local: LWWValue<T>, remote: LWWValue<T>): LWWValue<T> {
  if (local.timestamp !== remote.timestamp) {
    return local.timestamp > remote.timestamp ? local : remote
  }
  // Without a tie-breaker each replica would keep its own value and diverge.
  return local.nodeId > remote.nodeId ? local : remote
}
```

**Clock considerations:**

- Wall clock: skew between regions can be seconds in degraded conditions; NTP narrows but does not eliminate it
- Logical clocks (e.g. Lamport): monotonic per node, but two concurrent updates on different nodes are indistinguishable from each other
- [Hybrid Logical Clocks](https://cse.buffalo.edu/tech-reports/2014-04.pdf) (HLC): combine wall-clock time with a logical counter so timestamps stay close to physical time but never go backward; used by CockroachDB and by [MongoDB's causal consistency](https://www.mongodb.com/docs/manual/core/read-isolation-consistency-recency/)

**Trade-offs:**

- **Pro:** Simple to implement
- **Con:** Earlier concurrent write is silently lost
- **Use when:** Losing concurrent writes is acceptable (e.g., last-update-wins is the business rule)

**Production usage:** [DynamoDB Global Tables](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/V2globaltables_HowItWorks.html) in the default eventual-consistency (MREC) mode resolve inter-region conflicts by LWW using an internal system timestamp. Conditional writes and atomic counters do **not** prevent this, because they are evaluated against the local replica; when LWW is too lossy, AWS documents [routing writes to one Region or using MRSC](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-global-table-design.prescriptive-guidance.writemodes.html). [Cassandra's last-write-wins](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html) follows the same model — on by default unless you opt into [Lightweight Transactions (LWT)](https://cassandra.apache.org/doc/latest/cassandra/architecture/guarantees.html).

### Application-level merge

**Mechanism:** Custom merge function per data type.

```typescript
function mergeShoppingCart(local: Cart, remote: Cart): Cart {
  // Union of items; for duplicates keep the larger quantity.
  // Summing would double-count replicated items every time the merge re-runs.
  const merged = new Map<ItemId, CartItem>()

  for (const item of [...local.items, ...remote.items]) {
    const existing = merged.get(item.id)
    if (existing) {
      existing.quantity = Math.max(existing.quantity, item.quantity)
    } else {
      merged.set(item.id, { ...item })
    }
  }

  return { items: Array.from(merged.values()) }
}
```

This merge cannot express removal: an item deleted in one region comes back from the other. Removals need tombstones or an OR-Set (below).

**Trade-offs:**

- **Pro:** Full control over merge semantics
- **Con:** Must implement and test for each data type
- **Use when:** Business logic dictates specific merge behavior

### CRDTs (Conflict-Free Replicated Data Types)

**Mechanism:** Data structures mathematically guaranteed to converge without conflicts.

**Core CRDT types:**

| CRDT                     | Use Case               | Behavior                                           |
| ------------------------ | ---------------------- | -------------------------------------------------- |
| G-Counter                | Increment-only counter | Each node tracks own count; merge = max per node   |
| PN-Counter               | Counter with decrement | Two G-Counters (positive, negative); value = P - N |
| G-Set                    | Add-only set           | Union on merge                                     |
| OR-Set (Observed-Remove) | Set with remove        | Tracks add/remove per element with unique tags     |
| LWW-Register             | Single value           | Last-write-wins with timestamp                     |
| MV-Register              | Multi-value register   | Keeps all concurrent values                        |

**G-Counter example:**

```typescript
type GCounter = Map<NodeId, number>

function increment(counter: GCounter, nodeId: NodeId): GCounter {
  const newCounter = new Map(counter)
  newCounter.set(nodeId, (counter.get(nodeId) ?? 0) + 1)
  return newCounter
}

function merge(a: GCounter, b: GCounter): GCounter {
  const merged = new Map<NodeId, number>()
  for (const nodeId of new Set([...a.keys(), ...b.keys()])) {
    merged.set(nodeId, Math.max(a.get(nodeId) ?? 0, b.get(nodeId) ?? 0))
  }
  return merged
}

function value(counter: GCounter): number {
  return Array.from(counter.values()).reduce((sum, n) => sum + n, 0)
}
```

**Trade-offs:**

- **Pro:** Automatic convergence; no custom merge logic
- **Con:** Limited data structures; can grow unbounded (tombstones)
- **Use when:** Data model fits CRDT primitives

**Production usage:**

- **Riak:** State-based CRDTs (Riak Data Types; see [Shapiro et al. 2011 INRIA tech report](https://hal.inria.fr/inria-00555588v1/document) for the original classification)
- **Redis Software / Redis Cloud Active-Active (CRDB):** CRDTs for active-active geo-distribution
- **Figma:** [CRDT-inspired, server-authoritative multiplayer](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) — Figma states it is not using true CRDTs

See [CRDTs for Collaborative Systems](crdt-for-collaborative-systems.md) for the deep dive.

### Choosing a conflict resolution strategy

| Scenario                | Recommended Strategy                     |
| ----------------------- | ---------------------------------------- |
| User profile updates    | LWW (last update wins is expected)       |
| Shopping cart           | Application merge (union of items)       |
| Counters (likes, views) | G-Counter CRDT                           |
| Collaborative documents | Operation-based CRDTs or OT              |
| Financial balances      | Avoid conflict (single writer or quorum) |

## Global load balancing

### GeoDNS

**Mechanism:** DNS resolver returns different IP addresses based on client's geographic location.

A client in Tokyo gets the address of the Asia-Pacific region and a client in New York gets US-East.

**Limitations:**

- IP geolocation is imprecise (VPNs, corporate proxies, mobile networks)
- DNS caching delays failover (TTL typically minutes)
- No real-time health awareness

**When to use:**

- Coarse-grained geographic routing
- Latency optimization (not failover)
- Cost is a concern (simpler than anycast)

### Anycast

**Mechanism:** Multiple servers share the same IP address; BGP routing directs to "closest" server.

The same address is announced from US-East, EU-West and Asia-Pacific, and BGP delivers each client to the topologically closest site, which is not always the geographically closest.

**Advantages:**

- Fast failover (BGP reconverges without waiting for DNS TTLs)
- Works regardless of DNS caching
- True network proximity (based on routing, not geography)

**Limitations:**

- Running it yourself requires an AS number and upstream relationships; managed options such as AWS Global Accelerator or a CDN avoid that
- Complex to operate
- Stateful connections can break during route changes

**Production usage:**

Cloudflare announces service IPs from every data center worldwide. Traffic routes to the topologically closest data center. Regional Services feature passes traffic to region-specific processing after edge inspection.

### Latency-based routing

**Mechanism:** Route based on measured latency, not assumed geography.

AWS Route 53 latency-based routing:

1. AWS measures latency from DNS resolver networks to each region
2. Returns IP of region with lowest latency for that resolver
3. Periodic re-measurement adapts to network changes

**Advantages:**

- Actual performance, not assumed
- Adapts to network conditions

**Limitations:**

- Location is inferred from the resolver's address (or EDNS Client Subnet), not from a live per-user measurement
- Still subject to DNS caching

### Global server load balancing (GSLB)

**Mechanism:** Combines geographic awareness, health checks, and load balancing.

A global server load balancer weighs geography, active health checks, current load per region and measured latency.

**Typical decision flow:**

1. Client request arrives
2. GSLB checks health of all regions
3. Filters to healthy regions
4. Selects based on latency/load/geography
5. Returns appropriate endpoint

**Trade-off vs simpler approaches:**

| Approach | Failover Speed  | Health Awareness  | Complexity |
| -------- | --------------- | ----------------- | ---------- |
| GeoDNS   | Minutes (TTL)   | None              | Low        |
| Anycast  | Seconds (BGP)   | Route-level       | High       |
| GSLB     | Seconds-Minutes | Application-level | Medium     |

## Production implementations

### Netflix: Active-Active Multi-Region

**Context:** Streaming service with hundreds of millions of subscribers; downtime directly impacts revenue.

**Architecture:**

- Full stack deployed across multiple AWS regions (`us-east-1`, `us-west-2`, plus EU regions over time)
- All regions active, serving production traffic
- No synchronous cross-region calls on the request path (strict region autonomy[^netflix-aa]); service discovery returns only local instances

**Key design decisions:**

| Decision                   | Rationale                                      |
| -------------------------- | ---------------------------------------------- |
| Async replication          | Write latency critical for UX                  |
| Regional service discovery | Eliminates cross-region call latency           |
| Idempotent operations      | Safe to retry; handles duplicate processing    |
| Eventual consistency       | Accepted temporary divergence for availability |

**Data handling:**

- Writes occur locally; Cassandra replicates multi-directionally between regions. EVCache started with SQS-driven invalidation[^netflix-aa] and by 2016 replicated cross-region through a Kafka-fed relay and proxy[^netflix-evcache]
- User profiles and playback states may temporarily differ between regions and converge through asynchronous replication

**Routing and failover:**

- Enhanced Zuul edge proxy handles active-active routing and detects mis-routed requests
- Global routing layer shifts traffic between regions transparently during incidents

**Durability:**

- Each Cassandra replica set spans three AZs per region; cross-region replication adds further redundancy

**Testing:**

- [Chaos Kong](https://netflixtechblog.com/chaos-engineering-upgraded-878d341f15fa): drops a full AWS region in production
- [Chaos Gorilla](https://netflixtechblog.com/the-netflix-simian-army-16e57fbab116): drops a full availability zone
- Region evacuation is exercised routinely, not kept for emergencies

**Outcome:** Near-zero RTO, invisible failovers, routine region-drop tests in production.

[^netflix-aa]: Netflix Technology Blog, [_Active-Active for Multi-Regional Resiliency_](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b) (2013) and [_Global Cloud — Active-Active and Beyond_](https://netflixtechblog.com/global-cloud-active-active-and-beyond-7d33dd8d8e54) (2016).
[^netflix-evcache]: Netflix Technology Blog, [_Caching for a Global Netflix_](https://netflixtechblog.com/caching-for-a-global-netflix-7bcc457012f1) (2016) — describes the Kafka-based cross-region EVCache replication.

### Slack: Cellular Architecture

**Context:** Enterprise messaging; a 2021 `us-east-1` AZ network impairment cascaded across the previously monolithic deployment and triggered a multi-year architecture redesign[^slack-cellular].

**Motivation:**

Previously, components freely crossed AZ boundaries. When one AZ degraded, retries and timeouts piled up across services in healthy AZs, turning a partial failure into a global one — a classic "gray failure" pattern.

**Architecture:**

- Each AZ is a "cell" of siloed services, all inside one region
- Siloed services only call peers in their own AZ; some systems (notably the Vitess datastore) cannot be siloed this way
- Edge Envoy load balancers handle ingress; an in-house xDS control plane called Rotor distributes config[^slack-cellular]

**Cell isolation:**

```mermaid
flowchart LR
    Edge["Edge Envoy, per-AZ weights"] --> A1["Cell AZ-1: siloed services"]
    Edge --> A2["Cell AZ-2: siloed services"]
    Edge --> A3["Cell AZ-3: siloed services"]
    A1 --> V[("Vitess: primaries and replicas across AZs")]
    A2 --> V
    A3 --> V
```

Siloed services do not call across cells; datastore traffic can cross AZs.

**Failover capabilities:**

| Metric                        | Value               |
| ----------------------------- | ------------------- |
| Drain affected AZ (design goal) | < 5 minutes       |
| Traffic shift granularity     | 1%                  |
| Request handling during drain | Graceful completion |

**Implementation details:**

- Migration from HAProxy to Envoy at the edge, using xDS for dynamic config
- In-house xDS control plane (Rotor); per-AZ weights distributed via Envoy's [RTDS (Runtime Discovery Service)](https://www.envoyproxy.io/docs/envoy/latest/configuration/operations/runtime#runtime-discovery-service-rtds)
- Weighted clusters allow gradual drains; in-flight requests complete naturally
- Control plane is regionally replicated and resilient to single-AZ failure
- Engineers can drain an AZ without identifying the root cause first — bias toward action

**Outcome:** AZ failures contained; graceful degradation affects only the subset of users whose cell is impaired.

[^slack-cellular]: Cooper Bethea, [_Slack's Migration to a Cellular Architecture_](https://slack.engineering/slacks-migration-to-a-cellular-architecture/) (Slack Engineering, 2023); [InfoQ summary and presentation](https://www.infoq.com/presentations/slack-cellular-architecture/).

### Uber: Multi-Region Data Consistency

**Context:** Ride-sharing and delivery; the data lake exceeds 350 PB and replicates ~8 PB across regions every day from over 5 million Hive DDL/DML events[^uber-hivesync].

**HiveSync System:**

Cross-region batch replication for the data lake, which runs active/standby:

- Event-driven jobs capture Hive Metastore changes
- Change events are captured in MySQL; replication jobs are modeled as finite-state machines
- DAG-based orchestration with dynamic sharding to keep up with skewed partitions

**Performance:**

| Metric                | Target  | Actual      |
| --------------------- | ------- | ----------- |
| Replication SLA       | 4 hours | Met         |
| P99 lag               | —       | ~20 minutes |
| Cross-region accuracy | >99.99% | —           |

**Data Reparo Service:**

- Scans regions for anomalies and divergence
- Reconciles mismatches to bring replicas back in line
- Catches silent replication failures and metadata drift before they corrupt downstream pipelines

**Multi-region Kafka (uReplicator):**

- Open-source replicator that extends Kafka MirrorMaker with stronger reliability guarantees[^uber-kafka]
- Zero-data-loss design: replication of consumer offsets in addition to messages
- Supports both active/active and active/passive consumption topologies

**Failover handling:**

- Tracks consumption offset in the primary region
- Replicates offset metadata to other regions
- On primary failure, consumers resume from the replicated offset rather than re-processing from the start

> [!NOTE]
> The wider Kafka ecosystem now offers three replication tools, each with different operational and offset-translation guarantees:
>
> | Tool                                                                                                            | Architecture                              | Offsets                              | Notes                                                                                       |
> | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------- |
> | [MirrorMaker 2 (KIP-382)](https://cwiki.apache.org/confluence/display/KAFKA/KIP-382%3A+MirrorMaker+2.0)         | Kafka Connect-based; external workers     | Translated via checkpoints           | Open source; topic prefixes by default; consumer offset shift on failover unless tuned      |
> | [Confluent Cluster Linking](https://docs.confluent.io/platform/current/multi-dc-deployments/cluster-linking/)   | Native broker-to-broker log replication   | Byte-for-byte preserved              | Confluent Platform/Cloud only; identical topic names; designed for low-RTO failover         |
> | [Amazon MSK Replicator](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator.html)              | Managed service inside MSK                | Translated, optionally synchronized  | Cross-Region Kafka without running Connect yourself                                         |
>
> Choose by ecosystem fit and the exact RPO/RTO target — MM2 is the lowest-friction OSS choice; Cluster Linking gives the cleanest failover semantics; MSK Replicator is the managed AWS option, and uReplicator is Uber's self-operated alternative.

[^uber-hivesync]: Uber Engineering, [_Building Uber's Data Lake: Batch Data Replication Using HiveSync_](https://www.uber.com/us/en/blog/building-ubers-data-lake-batch-data-replication-using-hivesync/).
[^uber-kafka]: Uber Engineering, [_Disaster Recovery for Multi-Region Kafka at Uber_](https://www.uber.com/us/en/blog/kafka/) (uReplicator).

### CockroachDB: Multi-Active Availability

**Context:** Distributed SQL database designed for multi-region from the start.

**Approach:**

[Multi-Active Availability](https://www.cockroachlabs.com/docs/stable/multi-active-availability): every node can accept requests, and each range is coordinated by its Raft leader. There is no single "primary" region for the database; leadership is per range and moves automatically.

**Replication mechanism:**

- Consensus-based (Raft); a write commits when a majority of voting replicas acknowledge
- At least 3 replicas required per range; 5 is common in multi-region for surviving full region loss

**Key features:**

| Feature              | Description                                                         |
| -------------------- | ------------------------------------------------------------------- |
| Transparent failover | Region failure handled without application changes                  |
| Zero RPO             | Majority-commit means no committed data is lost                     |
| Near-zero RTO        | Automatic leader re-election within seconds                         |
| Non-voting replicas  | Follow the Raft log without voting, giving local follower reads without slowing writes  |

**Multi-region topology patterns:**

1. **Regional tables:** Data pinned to a specific region for compliance and low local-write latency
2. **Global tables:** Replicated everywhere for low-latency reads from any region
3. **Survival goals:** Configure whether a database survives a zone failure or a full region failure

**Availability:**

- Multi-region clusters on the Advanced plan target [99.999% availability](https://www.cockroachlabs.com/cloud-terms-and-conditions/cockroachcloud-technical-service-level-agreement/)
- Regional instances target 99.99%

> [!NOTE]
> CockroachDB uses Hybrid Logical Clocks rather than TrueTime, so it does not provide Spanner's _external_ consistency. Under adversarial clock skew it can exhibit a "causal reverse" anomaly that Spanner avoids; see [CockroachDB's consistency model](https://www.cockroachlabs.com/blog/consistency-model/) for the precise guarantee.

### Google Spanner: Multi-Region with External Consistency

**Context:** Google's globally distributed, strongly consistent database.

**Consistency guarantee:**

[External consistency](https://docs.cloud.google.com/spanner/docs/true-time-external-consistency) — equivalent to strict serializability. The order in which clients observe committed transactions matches the order they actually committed in real time. This is achieved by reading the TrueTime API (GPS + atomic clocks) at commit time and waiting out the uncertainty interval before acknowledging.

**Replication:**

- Synchronous, Paxos-based per data split
- A write commits when a majority of voting replicas acknowledge
- [Witness replicas](https://docs.cloud.google.com/spanner/docs/replication) participate in the vote but do not store full data and cannot serve reads — cheap quorum padding

**Architecture (typical multi-region instance):**

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Client["Client"]

    subgraph RW1["Default leader region (read-write)"]
        L["Leader replica"]
        F1["Voting replica"]
    end

    subgraph RW2["Second read-write region"]
        F2["Voting replica"]
        F3["Voting replica"]
    end

    subgraph WIT["Witness region"]
        W["Witness replica<br/>(votes, no data)"]
    end

    Client -->|"Write"| L
    L <-->|"Paxos"| F1
    L <-->|"Paxos"| F2
    L <-->|"Paxos"| F3
    L <-->|"Paxos"| W

    L -->|"Commit when 3 of 5 ack<br/>+ TrueTime wait"| Client
```

*Spanner default multi-region topology: two read-write regions × 2 voting replicas + 1 witness region = 5 voters; Paxos quorum is 3.*

On the write path the leader replica (in the default leader region) replicates through Paxos, commits once 3 of the 5 voters acknowledge, waits out TrueTime uncertainty, then answers the client. Read-only replicas in other regions are updated asynchronously.

A witness region only needs to store Paxos state, so it adds quorum redundancy at a fraction of the cost of a full read-write region.

**Availability:**

- [Multi-region instances](https://cloud.google.com/spanner/sla): 99.999% monthly uptime SLA
- Regional instances: 99.99% SLA

**Trade-off:**

Higher write latency (cross-region Paxos plus the TrueTime wait) in exchange for external consistency. Read-only and stale reads can be served by a nearby replica; strong reads may still need to consult the leader.

## Data residency and sovereignty

Multi-region architecture is where compliance constraints become physical. These decisions are very hard to retrofit: they shape topology, replication and key management. What follows is an engineering summary, not legal advice; check the current text and your own situation with counsel.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    EUUser["EU user"]
    USUser["US user"]
    Edge["Global edge / GeoDNS<br/>(tenant -> home region)"]

    subgraph EEA["EEA boundary (Schrems II scope)"]
        EURegion["EU region<br/>(eu-west-1)"]
        EUKMS["Customer-managed<br/>HSM / KMS (EU only)"]
        EURegion --- EUKMS
    end

    subgraph US["US boundary (CLOUD Act scope)"]
        USRegion["US region<br/>(us-east-1)"]
        USKMS["Customer-managed<br/>HSM / KMS (US)"]
        USRegion --- USKMS
    end

    Analytics[("Cross-region analytics<br/>(redacted / aggregated only)")]

    EUUser --> Edge --> EURegion
    USUser --> Edge --> USRegion

    EURegion -.->|"Pseudonymized stream"| Analytics
    USRegion -.->|"Aggregated metrics"| Analytics

    EURegion -. "No raw PII export" .-> USRegion
```

*Data-residency-aware multi-region routing: tenant home region pins data, customer-managed encryption keys stay in jurisdiction, and only redacted/aggregated streams cross borders.*

### What the regulations actually require

| Regime                         | What it constrains                                                                              | Architectural impact                                                            |
| ------------------------------ | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [GDPR](https://gdpr-info.eu/chapter-5/) + Schrems II | Cross-border transfers of EU personal data; SCCs need a Transfer Impact Assessment (DPF-certified recipients are covered by adequacy) | Pin EU personal data to EU regions; document supplementary technical measures   |
| [US CLOUD Act](https://www.justice.gov/criminal/cloud-act-resources) | Providers under US jurisdiction can be compelled to produce data they control, wherever it is stored | EU-only regions of a US cloud are not, by themselves, sufficient                |
| [China PIPL](http://en.npc.gov.cn.cdurl.cn/2021-12/29/c_694559.htm) / CSL | Localization for critical infrastructure operators, high-volume processors and "important data"; other exports are conditional | Separate PRC deployment and keys; replicate out only through an approved transfer mechanism |
| [India DPDP 2023](https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf) | Cross-border transfers permitted unless restricted; sectoral exceptions exist                   | Per-tenant home region; pseudonymize before any cross-region copy               |
| Russia 152-FZ                  | Initial collection of Russian citizens' personal data must use databases in Russia              | Region pinning at ingress, not just at storage                                  |

### Design patterns that hold up under audit

1. **Tenant home region**: At signup, assign each tenant a home region; route writes there; replicate only with policy-aware filters.
2. **Customer-managed encryption with in-jurisdiction KMS**: Encrypt before egress; keep keys in HSMs inside the legal boundary so a CLOUD Act order cannot return plaintext.
3. **Redaction-only cross-region streams**: Allow analytics replicas to leave the jurisdiction only after pseudonymization or aggregation.
4. **Field-level residency tags**: Annotate columns/records (`pii`, `phi`, `pci`) and let replication policy decide what crosses borders.
5. **Right-to-erasure plumbing**: Tombstone propagation must reach every replica, including derived caches and search indexes — not optional in GDPR-regulated tenants.

> [!CAUTION]
> "Hosted in eu-west-1" is **not**, on its own, a Schrems II answer. Where a transfer relies on SCCs or BCRs and the assessment shows the destination law undermines them, the European Data Protection Board's [Recommendations 01/2020 on supplementary measures](https://edpb.europa.eu/our-work-tools/our-documents/recommendations/recommendations-012020-measures-supplement-transfer_en) expect additional safeguards. Among technical measures, strong encryption with keys held outside the provider's reach and robust pseudonymisation are the ones that hold up best.

## Common pitfalls

### 1. Assuming cross-region calls are fast

**The mistake:** Designing services that make synchronous cross-region calls, assuming network is reliable.

**Example:** Authentication service in US-East calls authorization service in EU-West for every request. Under load, 100ms+ RTT cascades into timeouts.

**Why it happens:** Works fine in development (same region) and low traffic (no queue buildup).

**Solutions:**

- Enforce region autonomy: services only call local instances
- Replicate data needed for authorization to each region
- Design for async where possible

### 2. Underestimating replication lag

**The mistake:** Building features that assume immediate replication.

**Example:** User updates profile in Region A, immediately checks from Region B, sees stale data. Files support ticket about "lost" update.

**Why it happens:** Normal lag is sub-second; pathological cases (network issues, load) can be minutes.

**Solutions:**

- Read-your-own-writes: Route user to same region for reads after write
- Version tokens: Client includes version; server ensures that version is visible
- UI feedback: Show "saving..." until confirmation propagates

### 3. Clock skew in LWW

**The mistake:** Using wall clock time for last-write-wins without accounting for skew.

**Example:** Region A's clock is 5 seconds ahead. All its writes "win" against Region B, even if Region B's writes were actually later.

**Why it happens:** NTP reduces skew but doesn't eliminate it. Cloud providers have millisecond-level skew between regions under good conditions; seconds under bad.

**Solutions:**

- Hybrid Logical Clocks: Combine wall time with logical counter
- Centralized timestamp service: Single source of truth (but adds latency)
- Application-level versioning: Client-provided version numbers

### 4. Unbounded growth in CRDTs

**The mistake:** Using CRDTs without planning for garbage collection.

**Example:** OR-Set tracks tombstones for deleted elements. After a year, set has 100K tombstones, 1K actual elements. Memory explodes.

**Why it happens:** CRDTs guarantee convergence by keeping metadata. Without cleanup, metadata grows forever.

**Solutions:**

- Tombstone expiry: Remove tombstones after grace period (risk: resurrection if old replica reconnects)
- Periodic compaction: Checkpoint state, truncate history
- Bounded metadata: Cap actor IDs, merge old entries

### 5. Testing only the happy path

**The mistake:** Testing failover manually once; not testing regularly or under load.

**Example:** Failover works in staging. In production, DNS cache TTL is higher, standby takes longer to scale, dependent services timeout during transition.

**Why it happens:** Failover testing is expensive and scary. Teams avoid it.

**Solutions:**

- Chaos engineering: Regular production failure injection (Chaos Monkey, Chaos Kong)
- Game days: Scheduled failover exercises
- Automated failover testing: CI/CD pipeline includes failover scenarios

### 6. Split-brain without quorum

**The mistake:** Active-active with 2 regions; network partition leads to both accepting writes independently.

**Example:** US-East and EU-West can't communicate. Both continue serving traffic, writing conflicting data. When partition heals, data is corrupted beyond automatic merge.

**Why it happens:** 2-region active-active has no quorum; neither can determine if it's the "real" primary.

**Solutions:**

- 3+ regions so quorum requires a majority (2 of 3, 3 of 5, …)
- A witness region: cheap, does not serve traffic but participates in quorum (Spanner, MongoDB arbiters)
- Partition detection: the side that loses quorum drops to read-only or refuses writes until the partition heals

> [!CAUTION]
> "Just have both sides keep accepting writes and reconcile later" is only safe if every data type is a CRDT or your application explicitly tolerates lost concurrent writes. For anything resembling a financial balance, this is not a strategy — it is a future incident report.

## References

**Architecture Patterns:**

- [AWS Well-Architected: Multi-Region Active-Active](https://aws.amazon.com/blogs/architecture/disaster-recovery-dr-architecture-on-aws-part-iv-multi-site-active-active/) - AWS multi-region DR patterns
- [AWS Well-Architected: Cell-Based Architecture](https://docs.aws.amazon.com/wellarchitected/latest/reducing-scope-of-impact-with-cell-based-architecture/what-is-a-cell-based-architecture.html) - Cell-based architecture guidance
- [Azure Multi-Region Design](https://learn.microsoft.com/en-us/azure/well-architected/reliability/redundancy) - Azure multi-region strategies

**Production Case Studies:**

- [Netflix Active-Active for Multi-Regional Resiliency](https://netflixtechblog.com/active-active-for-multi-regional-resiliency-c47719f6685b) - Netflix's active-active architecture
- [Slack's Migration to Cellular Architecture](https://slack.engineering/slacks-migration-to-a-cellular-architecture/) - Slack's cell-based transformation
- [Uber's HiveSync for Cross-Region Data](https://www.uber.com/us/en/blog/building-ubers-data-lake-batch-data-replication-using-hivesync/) - Uber's data replication system
- [Uber's Kafka Disaster Recovery](https://www.uber.com/us/en/blog/kafka/) - uReplicator for multi-region Kafka

**Database Multi-Region:**

- [CockroachDB Multi-Active Availability](https://www.cockroachlabs.com/docs/stable/multi-active-availability) — CockroachDB's approach
- [Google Spanner Multi-Region](https://cloud.google.com/blog/topics/developers-practitioners/demystifying-cloud-spanner-multi-region-configurations) — Spanner replication and consistency
- [AWS Aurora Global Database](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-global-database-disaster-recovery.html) — switchover, unplanned failover, RPO controls
- [DynamoDB Global Tables](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/V2globaltables_HowItWorks.html) — multi-active LWW (MREC) and 3-Region strongly-consistent (MRSC) variants
- [YugabyteDB Multi-Region](https://docs.yugabyte.com/stable/explore/multi-region-deployments/) — synchronous Raft and asynchronous xCluster topologies

**Streaming Multi-Region:**

- [MirrorMaker 2 design (KIP-382)](https://cwiki.apache.org/confluence/display/KAFKA/KIP-382%3A+MirrorMaker+2.0) — Connect-based Kafka replication
- [Confluent Cluster Linking](https://docs.confluent.io/platform/current/multi-dc-deployments/cluster-linking/) — broker-to-broker replication with offset preservation
- [Amazon MSK Replicator](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator.html) — managed cross-Region replication

**Compliance:**

- [Schrems II judgment (CJEU C-311/18)](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX%3A62018CJ0311)
- [EDPB Recommendations 01/2020 on supplementary measures](https://edpb.europa.eu/our-work-tools/our-documents/recommendations/recommendations-012020-measures-supplement-transfer_en)
- [EU–US Data Privacy Framework adequacy decision](https://commission.europa.eu/document/fa09cbad-dd7d-4684-ae60-be03fcb0fddf_en)

**Distributed Systems Theory:**

- [CAP Theorem](https://en.wikipedia.org/wiki/CAP_theorem) — Brewer's theorem and practical implications
- [Hybrid Logical Clocks](https://cse.buffalo.edu/tech-reports/2014-04.pdf) — Kulkarni et al., the basis for HLC-based ordering in CockroachDB and MongoDB
- [Conflict-Free Replicated Data Types](https://hal.inria.fr/inria-00555588v1/document) — Shapiro et al., the canonical CRDT classification
- [crdt.tech](https://crdt.tech/) — community resources and reading list
- [Raft Consensus](https://raft.github.io/) — Raft algorithm specification (Ongaro & Ousterhout)
- [Spanner OSDI 2012 paper](https://research.google.com/archive/spanner-osdi2012.pdf) — the original Spanner paper

**Global Load Balancing:**

- [Cloudflare Anycast Primer](https://blog.cloudflare.com/a-brief-anycast-primer/) - How anycast works
- [AWS Route 53 Latency Routing](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/routing-policy-latency.html) - Latency-based routing
