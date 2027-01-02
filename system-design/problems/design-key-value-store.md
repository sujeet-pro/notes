---
title: "Design a Distributed Key-Value Store"
description: "Distributed key-value store design exploring the Dynamo/Cassandra AP model with consistent hashing, quorum replication, vector clocks, gossip protocols, and LSM-tree storage, contrasted against CP alternatives such as etcd."
date: 2026-09-24
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", "distributed-systems", databases, storage]
---
# Design a Distributed Key-Value Store

A distributed key-value store offers minimal `get`/`put`/`delete` semantics while hiding partitioning, replication, failure detection, and storage-engine mechanics behind a simple API. This article walks the design space through the Dynamo lineage[^dynamo] (Amazon Dynamo, Apache Cassandra, Riak)---availability- and partition-tolerance-first systems with tunable consistency---and contrasts with CP alternatives like [etcd](https://etcd.io/docs/v3.5/learning/why/) where linearizability is the product. The focus is the non-obvious mechanisms a senior engineer needs to defend in a design review: how consistent hashing actually places replicas, why R + W > N is necessary but not sufficient, where vector clocks beat last-write-wins, and how an LSM engine's compaction strategy decides whether your reads will fly or thrash.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients
        C1[Client 1]
        C2[Client 2]
        C3[Client N]
    end

    subgraph "Coordinator Layer"
        COORD[Any Node Can Coordinate]
    end

    subgraph "Storage Ring"
        direction LR
        N1[Node A<br/>vnodes: 0-63]
        N2[Node B<br/>vnodes: 64-127]
        N3[Node C<br/>vnodes: 128-191]
        N4[Node D<br/>vnodes: 192-255]
    end

    subgraph "Per-Node Storage"
        WAL[Write-Ahead Log<br/>append-only]
        MEM[Memtable<br/>in-memory, sorted]
        SST[SSTables<br/>immutable, on-disk]
    end

    C1 & C2 & C3 --> COORD
    COORD --> N1 & N2 & N3 & N4
    N1 --> WAL
    WAL --> MEM
    MEM -- "flush when full" --> SST
```

*Clients contact any node, which acts as coordinator and routes to the replicas chosen by consistent hashing. Each node runs an LSM-tree storage engine.*

## Mental model

A distributed key-value store is fundamentally about **choosing where to sit on the CAP spectrum**[^cap-brewer][^cap-gilbertlynch] and then implementing the mechanisms to deliver that choice end-to-end:

- **AP systems** (Dynamo, Cassandra, Riak): accept eventual consistency in exchange for always-on availability. Leaderless replication, sloppy / strict quorums, and conflict resolution via vector clocks or LWW.
- **CP systems** ([etcd](https://etcd.io/docs/v3.5/learning/api/), [Consul](https://developer.hashicorp.com/consul/docs/architecture/consensus), [ZooKeeper](https://zookeeper.apache.org/doc/current/)): the side of a partition without a majority stops serving, which preserves linearizability. Leader-based consensus (Raft / Multi-Paxos / ZAB).

> [!IMPORTANT]
> CAP is a worst-case partition statement, not a steady-state one. AP systems can still read the latest acknowledged write with overlapping quorums (`R + W > N`), which is weaker than linearizability; CP systems still serve reads with low latency when the leader is reachable. The split is about *what happens when the network breaks*, not about average behavior.

The five mechanisms that recur in every Dynamo-style design:

1. **Consistent hashing with virtual nodes** distributes data so that only `k/n` keys move when topology changes.[^karger-consistent-hashing]
2. **Quorum replication** (`R + W > N`) gives the operator a per-call lever between availability and consistency.
3. **Vector clocks or LWW timestamps** detect and resolve concurrent writes.
4. **Gossip + an accrual failure detector** propagate cluster membership and suspect liveness without a central coordinator.[^demers-gossip][^hayashibara-phi]
5. **LSM-tree storage** turns random writes into sequential I/O at the cost of read amplification you then claw back with bloom filters and compaction.[^oneill-lsm]

Throughout the article, "the Dynamo paper" refers to the 2007 SOSP paper[^dynamo]; "DynamoDB" refers to the AWS service whose 2022 USENIX ATC paper[^dynamodb-atc22] documents how its current architecture has diverged from that paper (notably toward Multi-Paxos-based replication and strong consistency as an option).

## Requirements

### Functional Requirements

| Requirement       | Priority     | Notes                                               |
| ----------------- | ------------ | --------------------------------------------------- |
| `put(key, value)` | Core         | Store a value, return success/version               |
| `get(key)`        | Core         | Retrieve value(s), handle conflicts                 |
| `delete(key)`     | Core         | Tombstone-based deletion                            |
| Range queries     | Extended     | Only if ordered storage (not covered in AP designs) |
| TTL expiration    | Extended     | Automatic key expiry                                |
| Transactions      | Out of scope | Requires coordination, changes CAP position         |

### Non-Functional Requirements

| Requirement   | Target                       | Rationale                                |
| ------------- | ---------------------------- | ---------------------------------------- |
| Availability  | 99.99%                       | Writes must succeed even during failures |
| Write latency | p99 < 10ms                   | Local disk + async replication           |
| Read latency  | p99 < 5ms                    | Cache hits, single disk seek             |
| Throughput    | 100K+ ops/sec per cluster    | LSM-tree optimized for writes            |
| Durability    | No acknowledged write lost   | Logged on several replicas before the ACK |
| Consistency   | Tunable (eventual to strong) | Application chooses per-operation        |

### Scale Estimation

**Cluster sizing example for a 10 TB dataset:**

```text
Data size: 10 TB
Replication factor: 3
Total storage needed: 30 TB

Per-node capacity: 2 TB (leaving headroom for compaction)
Nodes required: 30 TB / 2 TB = 15 nodes

Traffic assumptions:
- 80% reads, 20% writes
- Average value size: 1 KB
- Target: 100K ops/sec total

Per-node throughput: 100K / 15 ~ 6,700 ops/sec
- Reads:  5,400 ops/sec
- Writes: 1,300 ops/sec
```

These are client operations. Replica-level work is higher: with RF = 3 every write lands on 3 replicas and a `QUORUM` read touches 2, so each node handles about (20K × 3 + 80K × 2) / 15 ≈ 14,700 replica operations/sec.

## Design Paths

### Path A: AP with Leaderless Replication (Dynamo Model)

**Best when:**

- Availability is paramount (e-commerce carts, session stores)
- Application can handle conflict resolution
- Writes must succeed even during network partitions

**Architecture:**

- All nodes are peers—no leader election
- Any node can coordinate any request
- Replication is synchronous to quorum, async to remaining replicas
- Conflicts detected via vector clocks or resolved via LWW

**Trade-offs:**

- Writes succeed as long as enough nodes are reachable
- No single point of failure
- Application must handle conflicting versions
- Weaker consistency guarantees

**Real-world examples:** Amazon Dynamo (shopping cart), Riak, Cassandra (with eventual consistency)

### Path B: CP with Leader-Based Consensus (Raft/Paxos)

**Best when:**

- Strong consistency required (configuration stores, coordination)
- Reads must return the latest write
- Can tolerate unavailability during leader election

**Architecture:**

- Single leader handles all writes
- Raft/Paxos ensures log replication before acknowledgment
- Leader election on failure (typically 1-10 seconds)

**Trade-offs:**

- Linearizable reads and writes
- Unavailable during leader election
- Write throughput limited by leader
- Simpler conflict model (no concurrent writes)

**Real-world examples:** etcd (Kubernetes), Consul, ZooKeeper

### Path Comparison

| Factor             | AP (Dynamo)              | CP (Raft)                     |
| ------------------ | ------------------------ | ----------------------------- |
| Write availability | While W nodes respond    | Needs a leader and a majority |
| Read consistency   | Eventual or quorum       | Linearizable                  |
| Conflict handling  | Vector clocks/LWW        | None (single writer)          |
| Latency            | Lower (no consensus)     | Higher (consensus round-trip) |
| Throughput         | Higher (any node writes) | Lower (leader bottleneck)     |
| Cluster size       | 100s-1000s nodes         | 3-7 nodes typical             |
| Use case           | User data, caches        | Config, coordination, locks   |

The rest of this note follows Path A. Its mechanisms (consistent hashing, vector clocks, gossip, anti-entropy) are where the interesting failure modes are. For Path B, start with the [Raft paper](https://raft.github.io/raft.pdf) and etcd's documentation.

## High-Level Design

### Component Overview

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Client Layer"
        SDK[Client SDK<br/>Consistent hashing<br/>Retry logic]
    end

    subgraph "Coordinator Layer"
        ANY[Any Node<br/>Routes to replicas<br/>Handles quorum]
    end

    subgraph "Cluster Membership"
        GOSSIP[Gossip Protocol<br/>Failure detection<br/>Membership changes]
    end

    subgraph "Replication"
        REP[Replica Set<br/>N replicas per key<br/>Quorum R/W]
    end

    subgraph "Storage Engine"
        MEM[Memtable]
        WAL[WAL]
        SST[SSTables]
        COMPACT[Compaction]
    end

    subgraph "Anti-Entropy"
        MERKLE[Merkle Trees]
        REPAIR[Read Repair]
        HINT[Hinted Handoff]
    end

    SDK --> ANY
    ANY --> REP
    ANY <--> GOSSIP
    REP --> WAL --> MEM --> SST
    SST --> COMPACT
    REP <--> MERKLE
    REP <--> REPAIR
    REP <--> HINT
```

*The coordinator routes requests, gossip maintains membership, the storage engine persists data, and anti-entropy keeps replicas converging.*

### Request Flow

**Write path:**

1. Client SDK hashes key, identifies coordinator node
2. Coordinator determines N replica nodes from preference list
3. Coordinator sends write to all N replicas in parallel
4. Each replica: writes to WAL → updates memtable → acknowledges
5. Coordinator waits for W acknowledgments
6. Returns success to client (remaining replicas receive async)

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CL as Client
    participant CO as Coordinator
    participant R1 as Replica 1
    participant R2 as Replica 2
    participant R3 as Replica 3

    CL->>CO: PUT(key, value, ctx=vc_seen)
    Note over CO: hash(key) -> N=3 preference list

    par fan-out to N replicas
        CO->>R1: write(k, v, vc)
        CO->>R2: write(k, v, vc)
        CO->>R3: write(k, v, vc)
    end

    Note over R1: 1) append to commit log<br/>2) update memtable
    R1-->>CO: ACK
    Note over R2: 1) WAL  2) memtable
    R2-->>CO: ACK

    Note over CO: W=2 satisfied -> respond now
    CO-->>CL: 200 OK + new vector clock

    R3-->>CO: ACK (arrives async)
    Note over CO: if R3 missed, hint stored<br/>(or sloppy-quorum substitute)
```

*Quorum write path: the coordinator fans the write out to all N replicas, returns once W have ACKed (WAL + memtable), and hints / sloppy-quorum-substitutes any replica that misses.*

**Read path:**

1. Client SDK hashes key, contacts coordinator
2. Coordinator sends read to all N replicas in parallel
3. Coordinator waits for R responses
4. If versions conflict: return all versions (or resolve via LWW)
5. Trigger read repair if replicas diverged

This is the Dynamo shape. Cassandra always sends writes to every replica, but for reads it normally contacts only as many replicas as the consistency level needs, plus an extra one when [speculative retry](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html) fires because a replica is slow.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CL as Client
    participant CO as Coordinator
    participant R1 as Replica 1
    participant R2 as Replica 2
    participant R3 as Replica 3

    CL->>CO: GET(key)
    Note over CO: hash(key) -> N=3 preference list

    par fan-out to N replicas
        CO->>R1: read(k)
        CO->>R2: read(k)
        CO->>R3: read(k)
    end

    R1-->>CO: (v_a, vc_a)
    R2-->>CO: (v_b, vc_b)
    Note over CO: R=2 satisfied -> resolve

    alt vc_a dominates vc_b (or equal)
        CO-->>CL: 200 OK, value=v_a
    else concurrent (siblings)
        CO-->>CL: 300 Multiple Choices, [v_a, v_b]
    end

    R3-->>CO: (v_c, vc_c) (late)
    Note over CO: async read repair:<br/>write winning value to stale replicas
    CO->>R3: write-back(winning value)
```

*Quorum read path: fan-out to N, return once R respond, resolve dominance / siblings, async write-back to stale replicas (read repair).*

## Data Partitioning

### Consistent Hashing

Consistent hashing[^karger-consistent-hashing] maps both keys and nodes to positions on a hash ring (for example 0 to $2^{128}-1$ with MD5, as in Dynamo, or the signed 64-bit token range of Cassandra's default Murmur3 partitioner). A key is stored on the first `N` *distinct physical nodes* walked clockwise from its hash position.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Ring["Hash Ring 0..2^64-1 (logical)"]
        direction LR
        P0["pos 0<br/>vnode A1"]
        P1["pos 25%<br/>vnode B1"]
        P2["pos 35%<br/>vnode A2"]
        P3["pos 50%<br/>vnode C1"]
        P4["pos 60%<br/>vnode A3"]
        P5["pos 70%<br/>vnode B2"]
        P6["pos 80%<br/>vnode D1"]
        P7["pos 90%<br/>vnode C2"]
        P0 --> P1 --> P2 --> P3 --> P4 --> P5 --> P6 --> P7 --> P0
    end

    K["hash(key) = 32%"] -. lands at .-> P2

    subgraph Pref["Preference list for key (RF=3)"]
        R1["replica 1: vnode A2 -> Node A"]
        R2["replica 2: vnode C1 -> Node C (next vnode not on Node A)"]
        R3["replica 3: vnode B2 -> Node B (skip A3: Node A already taken)"]
    end

    P2 -. walk clockwise, skip vnodes on physical nodes already in list .-> Pref

    subgraph Phys["Physical nodes own multiple vnodes"]
        NA["Node A: A1, A2, A3"]
        NB["Node B: B1, B2"]
        NC["Node C: C1, C2"]
        ND["Node D: D1"]
    end

    Phys -.- Ring
```

*Hash ring with virtual nodes. The preference list is built by walking clockwise from the key's position and skipping vnodes whose physical node is already listed, so the N replicas always sit on N distinct machines.*

**Why consistent hashing?**

When nodes join or leave, only $k/n$ keys need to move (`k` = total keys, `n` = nodes). With naive modulo hashing, nearly all keys would remap.

```text
Traditional: hash(key) % num_nodes  -> Node changes cause ~100% key movement
Consistent:  next_node(hash(key))   -> Node changes cause ~1/n key movement
```

### Virtual Nodes (vnodes)

Physical nodes own multiple positions on the ring. Each position is a "virtual node" responsible for a range of the hash space.

**Design rationale:**

1. **Load balancing**: A single physical node token can create hotspots if keys cluster. Virtual nodes spread load.
2. **Heterogeneous hardware**: Assign more vnodes to powerful machines.
3. **Faster recovery**: When a node fails, its vnodes are distributed across many physical nodes, enabling parallel recovery.

**Configuration trade-offs:**

| vnodes per node        | Pros                                   | Cons                                  |
| ---------------------- | -------------------------------------- | ------------------------------------- |
| 1 (legacy)             | Fewer ring neighbors, simpler          | Uneven distribution, slow rebalancing |
| 16 (modern default)    | Good balance, deterministic allocation | Moderate neighbor count               |
| 256 (legacy Cassandra) | Fine-grained distribution              | High memory overhead, slow streaming  |

Cassandra 4.0+ defaults `num_tokens` to 16 with the replica-aware token allocator (`allocate_tokens_for_local_replication_factor`) enabled, down from 256 random tokens in 2.0–3.x.[^cassandra-vnodes-blog] The reduction improves repair and streaming performance while keeping the distribution balanced. The change is tracked in [CASSANDRA-13701](https://issues.apache.org/jira/browse/CASSANDRA-13701).

### Replication Strategy

Keys are replicated to N consecutive nodes on the ring (the "preference list"). With virtual nodes, consecutive ring positions may map to the same physical node, so the preference list skips to ensure N distinct physical nodes.

**Replication factor selection:**

| RF  | Fault tolerance | Storage overhead | Typical use             |
| --- | --------------- | ---------------- | ----------------------- |
| 1   | None            | 1x               | Caches, ephemeral data  |
| 3   | 1 node failure  | 3x               | Standard production     |
| 5   | 2 node failures | 5x               | Critical data, cross-DC |

Fault tolerance here means replicas that can be down while `QUORUM` still succeeds.

### Multi-datacenter replication

Cassandra's `NetworkTopologyStrategy` sets a replica count per datacenter and spreads those replicas across racks, so that one rack or zone failure takes out at most one copy:

```text
dc1: 3 replicas (across 3 racks)
dc2: 3 replicas (across 3 racks)
Total copies of each key: 6
```

### Hot Key and Hot Partition Mitigation

Consistent hashing balances the *key space*, not the *request space*. A single very popular key (or a single fat partition under a wide-row schema) still pins all reads/writes to one preference list of `N` replicas, capping throughput at one machine's IOPS regardless of cluster size. The mitigations split into client-side and server-side flavours.

**Schema-level (Cassandra-style, manual).** Add a *bucket* / *salt* component to the partition key — `(natural_key, bucket)` where `bucket = hash(payload) mod K` or a time-rounded suffix.[^cassandra-hot-partition] Reads then scatter-gather across `K` partitions, trading extra coordinator work for parallelism across `N × K` replicas. Pick `K` against the observed skew, not the cluster size; oversharding wastes coordinator round-trips on cold keys.

**Read-side coalescing and caching.** Since the same hot key is being requested concurrently, single-flight the read at the coordinator (or in the client SDK) so `R` replica reads are issued once per in-flight wave instead of once per client request. A short TTL local cache in front of the coordinator (or a dedicated edge cache like Redis) absorbs the rest.

**Adaptive partitioning (managed-service style).** DynamoDB's *adaptive capacity* and *split-for-heat* automatically isolate a hot item or a hot partition into its own physical partition with elevated throughput.[^dynamodb-adaptive] The catch: it cannot fix monotonically increasing keys (e.g., `created_at`-only partitioning) because splitting still leaves all writes on the newest shard. Self-hosted Dynamo-style stores rarely ship this; they rely on the schema-level fix.

**Operational signals.** Watch p99 per coordinator/replica, per-table compaction throughput, and per-partition tombstone counts. Cassandra surfaces hot partitions with `nodetool toppartitions` (and oversized ones through the `MaxPartitionSize` table metric); DynamoDB reports the most accessed and most throttled keys through CloudWatch Contributor Insights.

## Quorum Reads and Writes

### Quorum Formula

For a replication factor `N`, if `R` (read replicas) + `W` (write replicas) > `N`, the read and write quorums must intersect at at least one node:

```text
R + W > N  ->  At least one node in the read set acked the write

Example with N=3:
- R=2, W=2: Standard quorum (R+W=4 > 3)
- R=1, W=3: Read-heavy   (fast reads; all replicas must ack writes)
- R=3, W=1: Write-heavy  (fast writes; reads must hear from all replicas)
```

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    W["Write, W = 2"]
    R["Read, R = 2"]
    R1["Replica 1"]
    R2["Replica 2<br/>(overlap)"]
    R3["Replica 3"]

    W -- "ACK" --> R1
    W -- "ACK" --> R2
    R -- "response" --> R2
    R -- "response" --> R3
```

*Quorum overlap with N=3, W=2, R=2: the write and read sets share at least one replica, so any successful read contacts a node that acknowledged the latest write.*

> [!CAUTION]
> `R + W > N` only guarantees that a read set overlaps the write set of the latest acknowledged write. It does **not** give you linearizability: two clients writing concurrently can both succeed, leaving siblings (or, under LWW, a silent loser). Nor does it say anything about failed writes: a write that reached fewer than `W` replicas returns an error but is not rolled back, so it can surface later. Cassandra's default blocking read repair at least stops a value from appearing in one quorum read and vanishing from the next ("monotonic quorum reads").[^cassandra-read-repair]

### Consistency Levels (Cassandra Model)

| Level        | Nodes contacted | Use case                                   |
| ------------ | --------------- | ------------------------------------------ |
| ONE          | 1               | Lowest latency, highest availability       |
| QUORUM       | ⌊N/2⌋ + 1       | Standard consistency                       |
| LOCAL_QUORUM | ⌊local_N/2⌋ + 1 | Cross-DC deployments                       |
| ALL          | N               | Strongest consistency, lowest availability |

**Operational guidance:**

- Use QUORUM for most operations
- Use LOCAL_QUORUM for latency-sensitive cross-DC reads
- Avoid ALL in production (one dead replica fails every request for the ranges it holds)
- ONE is acceptable for time-series data where some loss is tolerable

### Sloppy Quorum and Hinted Handoff

**Problem:** a strict quorum only counts the `N` *designated* replicas of a key. With `N = 3` and `W = 2`, one of them can be down. With two down the write fails, however healthy the rest of the cluster is.

**Dynamo's sloppy quorum:** when a designated replica is unreachable, the coordinator writes to the *next* healthy node on the ring with a "hint" to forward later, and **counts that write toward `W`**.[^dynamo] Availability wins; the trade-off is that the temporary holder is not in the read preference list, so a subsequent read may miss the write.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Coordinator
    participant A as Node A (replica)
    participant B as Node B (replica)
    participant D as Node D (stand-in)

    C->>A: Write(key, value)
    A-->>C: ACK
    C-xB: Write(key, value)
    Note over C,B: B is unreachable
    C->>D: Write(key, value, hint_for=B)
    D-->>C: ACK (hint stored)
    Note over C: W=2 satisfied (A + D), return success

    Note over B: B recovers
    D->>B: Hinted handoff(key, value)
    B-->>D: ACK
    D->>D: Delete hint
```

*Sloppy quorum: when replica B is unavailable, the coordinator writes to node D with a hint. When B recovers, D forwards the data.*

> [!IMPORTANT]
> Cassandra implements hinted handoff but **uses strict quorum**: a hint does not count toward `W`. It only helps a replica that missed a write catch up later. The exception is `CL=ANY`, where a stored hint is enough to acknowledge the write.[^cassandra-hints] So Cassandra's `QUORUM` is a *strict quorum plus best-effort catch-up*, not Dynamo's sloppy quorum.

**Hint storage limits.** Cassandra defaults `max_hint_window` to 3 hours (`max_hint_window_in_ms = 10800000` before 4.1).[^cassandra-hints] Hints for replicas down longer than this are discarded; restoring consistency then requires full anti-entropy repair. This bound is what prevents unbounded hint accumulation during long outages — and is also why operators watch the hint metrics and `nodetool listpendinghints`.

**Trade-off.** Sloppy quorum (Dynamo-style) improves availability but temporarily lifts the quorum guarantee. Strict quorum (Cassandra-style) preserves the guarantee at the cost of failing writes when too few designated replicas are reachable. Pick deliberately; both ship.

## Conflict Detection and Resolution

### The Concurrent Write Problem

Without a single leader, two clients can write to the same key simultaneously via different coordinators. Both writes may succeed (each reaching W replicas), but replicas now have different values.

### Vector Clocks

Vector clocks track causal relationships between versions. Each write increments a `(node, counter)` pair, and the *context* a client sends with a write is the version it most recently observed.[^dynamo]

```plaintext
Initial state: {} (empty)

Client A writes via Node1: [(Node1, 1)]
Client B reads [(Node1, 1)], writes via Node2: [(Node1, 1), (Node2, 1)]
Client C reads [(Node1, 1)], writes via Node3: [(Node1, 1), (Node3, 1)]

Now we have concurrent versions:
  V1: [(Node1, 1), (Node2, 1)]  - Client B's write
  V2: [(Node1, 1), (Node3, 1)]  - Client C's write

Neither dominates the other -> SIBLINGS (concurrent)
```

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Client A
    participant N1 as Node 1 (coord)
    participant N2 as Node 2 (coord)
    participant B as Client B

    A->>N1: put(k, v0)
    N1-->>A: ok, vc=[(N1,1)]
    Note over N1,N2: vc=[(N1,1)] replicates

    par concurrent reads, both see vc=[(N1,1)]
        A->>N1: get(k) -> (v0, [(N1,1)])
        B->>N2: get(k) -> (v0, [(N1,1)])
    end

    par concurrent writes
        A->>N1: put(k, v1, ctx=[(N1,1)])
        N1-->>A: ok, vc=[(N1,2)]
    and
        B->>N2: put(k, v2, ctx=[(N1,1)])
        N2-->>B: ok, vc=[(N1,1),(N2,1)]
    end

    Note over N1,N2: Replicas now hold two versions
    Note over N1,N2: vc1=[(N1,2)] vs vc2=[(N1,1),(N2,1)]
    Note over N1,N2: Neither dominates -> SIBLINGS, surface to reader for merge
```

*Two clients read the same version, then write through different coordinators. The resulting vector clocks are concurrent (neither dominates), so the system stores both as siblings until a reader merges them.*

**Detecting relationships:**

- **V1 dominates V2:** every `(node, counter)` in V2 is ≤ the corresponding entry in V1, and V1 has at least one strictly greater entry. Discard V2.
- **Concurrent (siblings):** neither dominates. Return both versions.

**Resolution strategies:**

1. **Application-level merge.** Return both versions to the client; the application merges (Dynamo's classic shopping-cart example takes the *union* of items, which is why deleted items occasionally reappear under partition).[^dynamo]
2. **Last-Write-Wins (LWW).** Use wall-clock timestamps, discard the older version.
3. **CRDTs.** Use conflict-free data structures (counters, OR-sets, RGAs) that merge automatically; trades data-model flexibility for automatic convergence.[^shapiro-crdt]

### Vector Clock Truncation

Vector clocks grow unboundedly as more coordinators write to a key. Dynamo truncates at a configurable threshold (the paper reports 10) by dropping the oldest `(node, counter)` pair based on the auxiliary timestamp it stores per entry.[^dynamo]

**Risk:** truncation drops causal history, so reconciliation may no longer see that one version descends from another and keeps both as siblings. The paper says this had not surfaced in production and therefore had not been thoroughly investigated, which is an honest sentence that is doing a lot of work. Clocks stay short in normal operation because one of the first `N` nodes in the preference list coordinates the write; partitions and multiple failures are what grow them.[^dynamo] A related problem, sibling explosion from imprecise causality tracking, is what led Riak 2.0 to add *dotted version vectors*[^riak-dvvs]; they do not remove the need to bound clock size.

### Last-Write-Wins (LWW)

Cassandra resolves conflicts with microsecond client- or server-supplied timestamps instead of vector clocks. The cell with the highest timestamp wins; on a tie a delete beats a write, and between two writes the lexicographically larger value wins.[^cassandra-write-path]

```text
Write 1: value="A", timestamp=1000
Write 2: value="B", timestamp=1001

Resolution: value="B" wins (higher timestamp)
```

**Advantages.** Simpler implementation, no vector-clock growth, constant per-cell metadata, and no sibling-merge plumbing for the application.

Reconciliation is per cell, so concurrent updates to *different* columns of a row both survive; only writes to the same cell compete.

**Risks.** LWW assumes globally comparable timestamps, which assumes well-synced clocks. With even ~10 ms of skew between writers, a "later" write can lose to an earlier one, silently: the system *will* discard a more-recent write if the clock that stamped it is behind.[^kingsbury-lww]

**Mitigation.** Run NTP with tight synchronization (target sub-millisecond skew within a DC; ~10 ms cross-DC), prefer server-side timestamps unless you have a strong reason for client-side, and reach for a CRDT or a CP store when you cannot tolerate silent loss.[^kingsbury-lww] Spanner's TrueTime[^spanner-truetime] is the canonical example of bounded-skew clocks — it costs dedicated GPS and atomic-clock hardware, which is why most KV stores do not adopt it.

## Failure Detection

### Gossip Protocol

Nodes exchange state information periodically with random peers (epidemic-style). Information propagates exponentially — reaching all nodes in $O(\log n)$ rounds with high probability, the classic result from Demers et al.[^demers-gossip]

**Gossip protocol details:**

1. Every second, each node picks one (or a few) random peers.
2. They exchange: membership list, heartbeat counters, schema version, application state.
3. Merge received state with local state, picking the entry with the higher version per key.

**Convergence.** With `n` nodes, gossip reaches all nodes in roughly $\log_2(n)$ rounds. A 1,000-node cluster converges in ~10 gossip rounds (≈10 seconds at the typical 1-second period). These are expected values for random peer selection, not a deadline.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Node A (initiator)
    participant B as Node B (random peer)
    participant C as Node C (3rd party)

    Note over A: every ~1s: pick random live peer
    A->>B: SYN(digest of known endpoints + versions)
    B-->>A: ACK(diff: entries B has newer + digest of what B wants)
    A->>B: ACK2(entries A has newer)

    Note over A,B: each merges by max(version) per (endpoint, app-state-key)<br/>O(log N) rounds to fully propagate

    Note over A: per-peer phi accrual:<br/>track inter-heartbeat distribution<br/>phi(t) = -log10(1 - F(t - t_last))<br/>if phi(C) > 8 -> mark C suspect/convicted
    Note over A,C: UP/DOWN is a local decision:<br/>only heartbeat state is gossiped, not the verdict
```

*Gossip membership: 3-phase SYN/ACK/ACK2 exchange of versioned endpoint state with a random peer each round; phi accrual on top of the same heartbeats decides when to convict a peer as down.*

### Phi Accrual Failure Detector

Rather than a binary alive/dead signal, the φ-accrual detector[^hayashibara-phi] outputs a continuous "suspicion level" (φ) based on the empirical distribution of inter-heartbeat arrival times:

$$\phi(t) = -\log_{10}\bigl(1 - F\bigl(t - t_\text{last}\bigr)\bigr)$$

where $F$ is the CDF of observed heartbeat intervals from that peer.

**Threshold configuration** (`phi_convict_threshold` in `cassandra.yaml`, default 8):[^cassandra-yaml]

| φ threshold | Meaning              | Use case                       |
| ----------- | -------------------- | ------------------------------ |
| 5           | Aggressive detection | Low-latency networks           |
| 8           | Default              | Standard deployments           |
| 10-12       | Conservative         | AWS/cloud (network congestion) |

Cassandra does not build the empirical CDF. It assumes heartbeat intervals are exponentially distributed, which reduces φ to `t / (mean × ln 10)`, about `0.434 × t / mean`.[^cassandra-failure-detector] With a mean interval of 1 s, φ passes 8 after about 18.4 s of silence. That sounds slow, but a false conviction is expensive too (writes turn into hints and reads move to other replicas), so a short network blip should not trigger one.

**Why phi accrual over fixed timeout?** Fixed timeouts have to be tuned per environment and break when the environment changes (autoscaling, region, time-of-day load). Phi accrual adapts to the *observed* per-peer distribution, so the same threshold ports across very different latency profiles.

## Anti-Entropy Mechanisms

### Merkle Trees for Replica Synchronization

Merkle trees enable efficient comparison of large datasets. Each leaf is a hash of a token range; internal nodes are hashes of their children.

```mermaid
%%{init: {'htmlLabels': false}}%%
graph TB
    ROOT[Root Hash: abc123]
    L1[Hash: def456]
    L2[Hash: ghi789]
    L1A[Hash: 111]
    L1B[Hash: 222]
    L2A[Hash: 333]
    L2B[Hash: 444]

    ROOT --> L1
    ROOT --> L2
    L1 --> L1A
    L1 --> L1B
    L2 --> L2A
    L2 --> L2B

    L1A --> D1[Token range 1]
    L1B --> D2[Token range 2]
    L2A --> D3[Token range 3]
    L2B --> D4[Token range 4]
```

*Equal root hashes mean the replicas match. Otherwise, following the mismatched branches finds the divergent ranges.*

**Synchronization algorithm:**

1. Compare root hashes between replicas
2. If equal: replicas are identical
3. If different: recursively compare child hashes
4. Only exchange data for leaf nodes with different hashes

**Cost:** if only a few ranges differ, the comparison walks just the paths to those leaves, and transfer is proportional to the divergent ranges, not to the dataset. The catch is granularity: a leaf covers many partitions, so one stale row streams its whole range.

**Two ways to keep the trees.** [Riak](https://docs.riak.com/riak/kv/latest/learn/concepts/active-anti-entropy/) keeps persistent on-disk hash trees, updates them as writes arrive, and by default clears and rebuilds them from the stored data every week, which also catches silent disk corruption. Cassandra builds trees on demand during a repair session, so the cost (disk reads and CPU) lands when you repair.

### Read Repair

When a read finds divergent replicas, the coordinator picks the winning version (by vector clock or timestamp) and writes it to the stale ones.

- **Dynamo style:** return to the client first, repair asynchronously (the sequence diagram above).
- **Cassandra's default, `read_repair = 'BLOCKING'`:** hold the response until the repair writes satisfy the consistency level. This gives monotonic quorum reads.
- **`read_repair = 'NONE'`:** reconcile the response but write nothing back. This keeps partition-level write atomicity, since a blocking repair only rewrites the data the query touched, but gives up monotonic reads.[^cassandra-read-repair]

Older releases also ran probabilistic background repair: `read_repair_chance` and `dclocal_read_repair_chance` triggered it on a fraction of reads. Both options were [removed in Cassandra 4.0](https://issues.apache.org/jira/browse/CASSANDRA-13910).

### Full Anti-Entropy Repair

Read repair only fixes what gets read and hints expire, so cold data needs a separate pass that:

1. Builds a Merkle tree for each token range
2. Compares it with the other replicas' trees
3. Streams missing or divergent data

In Cassandra this is `nodetool repair`, traditionally run from cron or an external scheduler. Cassandra 5.0.8 added an opt-in [auto-repair scheduler](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/auto_repair.html) inside the database.

**Frequency.** Run within `gc_grace_seconds` (default 864000 = 10 days in Cassandra)[^cassandra-tombstones] to prevent zombie data resurrection: a node missing the original delete will resurrect the row once the tombstone is GC'd elsewhere if it is not repaired in time.

## Storage Engine: LSM Tree

### Why LSM Tree for Write-Heavy Workloads

LSM (Log-Structured Merge) trees convert random writes to sequential I/O:

1. All writes go to in-memory buffer (memtable)
2. When full, memtable flushes to immutable on-disk file (SSTable)
3. Background compaction merges SSTables

**Trade-off comparison:**

| Aspect              | LSM tree                                            | B-tree                                          |
| ------------------- | --------------------------------------------------- | ----------------------------------------------- |
| Write amplification | Compaction rewrites data; leveled more than tiered  | Whole pages rewritten for small updates, plus WAL |
| Read amplification  | May consult several SSTables                        | One tree traversal                              |
| Space amplification | Stale versions until compacted; depends on strategy | Partly filled pages and fragmentation           |
| Write I/O pattern   | Sequential                                          | Random                                          |
| Point reads         | Bloom filters skip most SSTables                    | Usually more predictable                        |

### Write Path Details

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Coordinator
    participant W as Commit log (WAL)
    participant M as Memtable
    participant S as SSTable

    C->>W: 1. Append
    C->>M: 2. Update
    M-->>C: 3. ACK
    Note over M: Memtable fills up
    M->>S: 4. Flush
    Note over S: Immutable, sorted file
```

*Write path on one replica: log append, memtable update, acknowledgement; the flush to an SSTable happens later.*

**Appended is not fsynced.** Cassandra's default `commitlog_sync: periodic` acknowledges writes immediately and syncs the log every `commitlog_sync_period` (10 s). The `batch` and `group` modes hold the acknowledgement until the fsync, at a latency cost.[^cassandra-yaml-5] Under `periodic`, "no acknowledged write lost" rests on replication: a correlated power failure across all replicas inside that window loses acknowledged writes. Rack-aware placement is what makes that failure unlikely.

**Memtable sizing.** Cassandra gives memtables 1/4 of the JVM heap by default (`memtable_heap_space`, or `memtable_heap_space_in_mb` before 4.1).[^cassandra-yaml-5] Larger memtables cut flush frequency (fewer SSTables, less compaction pressure) but increase replay time on restart and risk OOM if you also keep a large bloom-filter / row-cache footprint.

### Read Path Details

1. Check the memtable (in-memory; fastest hit).
2. For each SSTable, newest to oldest, consult the bloom filter; skip if it answers "definitely not present".
3. On a "maybe", read the partition index, then the data block.
4. Merge versions across SSTables and return the newest (or surface siblings).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    GET["GET key"] --> MEM["Check memtable,<br/>collect any version"]
    MEM --> LOOP["For each SSTable, newest to oldest"]
    LOOP --> BF{"Bloom filter says 'maybe'?"}
    BF -- "no" --> NEXT["Skip this SSTable"]
    NEXT --> LOOP
    BF -- "yes" --> IDX["Read partition index<br/>+ data block"]
    IDX -- "key present" --> COLLECT["Collect version,<br/>continue searching"]
    IDX -- "false positive" --> NEXT
    COLLECT --> LOOP
    LOOP -- "all SSTables checked" --> MERGE["Merge collected versions,<br/>return newest (or all if conflict)"]
    MERGE --> RET2["Return"]
```

*LSM read path: memtable, then SSTables newest first, each guarded by a bloom filter. The filter skips files that cannot hold the key; the merge step reconciles versions found in more than one place. Versions in the memtable are merged the same way.*

**Bloom filter tuning.** Cassandra defaults `bloom_filter_fp_chance` to 0.01 (1% false positive rate; 0.1 for tables using LCS), which costs roughly $-\log_2(p)/\ln 2 \approx 9.6$ bits per key at 0.01 — a useful number to memorize when sizing memory for hot tables.[^cassandra-bloom] Smaller `fp_chance` cuts false-positive disk reads at the cost of bloom-filter memory; for cold tables you can raise it (e.g., 0.1) and trade a few extra reads for a lot less RAM.

### Compaction Strategies

Compaction merges SSTables to:

- Reclaim space from deleted/overwritten keys
- Reduce read amplification (fewer files to check)
- Enforce tombstone expiration

**Strategy comparison:**

| Strategy           | SSTable sizing   | Read amp | Write amp | Best for          |
| ------------------ | ---------------- | -------- | --------- | ----------------- |
| Size-Tiered (STCS) | Variable buckets | Higher   | Lower     | Write-heavy       |
| Leveled (LCS)      | Fixed 160MB      | Lower    | Higher    | Read-heavy        |
| Time-Window (TWCS) | Time buckets     | Moderate | Low       | Time-series + TTL |

**STCS mechanics.** Groups SSTables of similar size into buckets. When a bucket contains `min_threshold` (default 4) files, they are compacted into one larger file.[^cassandra-stcs] Read amplification grows because a single key can live in multiple tiers; write amplification stays low because each row is rewritten only when its tier compacts.

**LCS mechanics.** Organizes SSTables into levels (L0, L1, L2, …). Each level holds non-overlapping SSTables of `sstable_size_in_mb` (default 160 MB), and each level is roughly 10× larger than the previous. The non-overlapping invariant means a read touches at most one SSTable in each level above L0, and in the steady state about 90% of reads are served from a single SSTable. The price is noticeably higher write amplification than STCS.[^cassandra-lcs]

> [!NOTE]
> Cassandra 5.0 (Sep 2024) ships **Unified Compaction Strategy (UCS)**, an adaptive strategy that subsumes STCS, LCS, and TWCS via a single `scaling_parameters` knob (e.g. `T4` mimics STCS, `L10` mimics LCS) plus density-based sharding for parallel compactions.[^cassandra-ucs] STCS remains the *default* in 5.0 for backwards compatibility, but UCS is the recommended target for new tables — so there is no need to pick one of the three up front.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph STCS["Size-Tiered Compaction (STCS)"]
        direction TB
        T1["Tier 1: 4x small SSTables (~5 MB)"] -- "compact when 4 similar-sized" --> T2["Tier 2: 1x medium SSTable (~20 MB)"]
        T2x["3 more medium SSTables"] -.- T2
        T2 -- "compact when 4 similar-sized" --> T3["Tier 3: 1x large SSTable (~80 MB)"]
        S_NOTE["Read may touch many tiers<br/>Write amp low"]
    end

    subgraph LCS["Leveled Compaction (LCS)"]
        direction TB
        L0["L0: a few overlapping SSTables (write buffer)"] -- "compact into L1" --> L1["L1: ~10 non-overlapping SSTables, 160 MB each"]
        L1 -- "compact into L2 when full" --> L2["L2: ~100 non-overlapping SSTables (10x L1)"]
        L2 -- "..." --> Ln["Ln: 10x prior level"]
        L_NOTE["~90% of reads served from one SSTable<br/>Write amp higher"]
    end
```

*STCS keeps similar-sized SSTables in tiers (lower write amplification, higher read amplification). LCS keeps non-overlapping SSTables per level, so a read touches at most one per level, at the cost of more rewriting.*

## API Design

### Core Operations

```http
PUT /kv/{key}
Content-Type: application/octet-stream
X-Consistency-Level: QUORUM
X-Version: [(node1,4),(node2,3)]
X-Client-Timestamp: 1699900000000

<binary value>

HTTP/1.1 201 Created
X-Version: [(node1,5),(node2,3)]
```

```http
GET /kv/{key}
X-Consistency-Level: QUORUM

HTTP/1.1 200 OK
X-Version: [(node1,5),(node2,3)]
<binary value>
```

```http
GET /kv/{key}
X-Consistency-Level: QUORUM

HTTP/1.1 300 Multiple Choices
Content-Type: multipart/mixed; boundary=siblings

--siblings
X-Version: [(node1,5),(node2,3)]
<value A>
--siblings
X-Version: [(node1,4),(node3,2)]
<value B>
--siblings--
```

```http
DELETE /kv/{key}
X-Consistency-Level: QUORUM
X-Version: [(node1,5),(node2,3)]

HTTP/1.1 204 No Content
```

`X-Version` on `PUT` and `DELETE` is the context from the client's last read. Without it, a vector-clock store cannot tell an update from a concurrent write.

### Pagination for Key Listing

Hashing destroys key order, so a prefix listing has to scan every token range and returns keys in token order. Treat it as an administrative operation, not something on a request path. The cursor encodes a ring position, not a key:

```http
GET /kv?prefix=user:&limit=100&cursor=eyJ0b2tlbiI6LTMwMTJ9

HTTP/1.1 200 OK
Content-Type: application/json

{
  "keys": ["user:8812", "user:17", "..."],
  "next_cursor": "eyJ0b2tlbiI6OTE3fQ==",
  "has_more": true
}
```

### Error Responses

| Status | Meaning                                                   |
| ------ | --------------------------------------------------------- |
| 400    | Invalid key (too long, invalid characters)                |
| 404    | Key not found                                             |
| 409    | Write conflict (for conditional writes)                   |
| 503    | Insufficient replicas available for requested consistency |
| 504    | Timeout waiting for replica responses                     |

A 504 on a write means "unknown", not "failed": some replicas may have applied it. Conditional writes (the 409 case) cannot be built from plain quorums; they need consensus on the key, which is what Cassandra's lightweight transactions use Paxos for.

## Infrastructure Design

### Cloud-Agnostic Components

| Component         | Purpose             | Options                     |
| ----------------- | ------------------- | --------------------------- |
| Compute           | Node processes      | VMs, containers, bare metal |
| Block storage     | SSTable persistence | Local SSD, network SSD      |
| Object storage    | Backups, cold tier  | S3-compatible               |
| Load balancer     | Optional; token-aware clients connect to nodes directly | HAProxy, cloud LB |
| Service discovery | Node membership     | Gossip (built-in), Consul   |

### AWS Reference Architecture

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    SDK["Token-aware clients"]

    subgraph AZ1["Availability Zone 1 (rack 1)"]
        N1["5 x i4i.4xlarge<br/>about 2 TB data each"]
    end

    subgraph AZ2["Availability Zone 2 (rack 2)"]
        N2["5 x i4i.4xlarge<br/>about 2 TB data each"]
    end

    subgraph AZ3["Availability Zone 3 (rack 3)"]
        N3["5 x i4i.4xlarge<br/>about 2 TB data each"]
    end

    S3[("S3 backups")]

    SDK --> N1 & N2 & N3
    N1 & N2 & N3 --> S3
```

*The 15-node example across three AZs. Rack-aware placement puts one copy of every key in each AZ, so each AZ holds the full 10 TB (2 TB per node).*

**Instance selection** (specs per the [AWS I4i page](https://aws.amazon.com/ec2/instance-types/i4i/)):

| Instance        | Storage              | Memory  | Use case                                |
| --------------- | -------------------- | ------- | --------------------------------------- |
| i4i.xlarge      | 1 x 937 GB NVMe SSD  | 32 GiB  | Small clusters                          |
| i4i.2xlarge     | 1 x 1,875 GB NVMe SSD | 64 GiB | Standard nodes, up to about 1 TB of data |
| i4i.4xlarge     | 1 x 3,750 GB NVMe SSD | 128 GiB | The 2 TB-per-node example above        |
| r5.xlarge + gp3 | EBS                  | 32 GiB  | Lower cost, higher and noisier latency  |

**Why local NVMe?** It gives consistent sub-millisecond I/O, which dominates p99 in a busy LSM workload. EBS adds a network round trip and is throttled per volume, so p99 grows under bursts even when the instance has spare CPU. The newer `i7i` and Graviton `i8g` families are also worth benchmarking.

### Managed Alternatives

| Build vs Buy | Option                    | Trade-off                                  |
| ------------ | ------------------------- | ------------------------------------------ |
| Self-hosted  | Cassandra, ScyllaDB (source-available since 2025), Riak | Full control, operational burden           |
| Managed      | Amazon DynamoDB           | No ops, vendor lock-in, cost at scale      |
| Managed      | Azure Cosmos DB           | Multi-model, global distribution           |
| Managed      | DataStax Astra DB (IBM)   | Managed Cassandra, Cassandra compatibility |

> [!NOTE]
> **DynamoDB ≠ Dynamo paper.** Despite the name, AWS DynamoDB has diverged significantly from the 2007 Dynamo design. The 2022 USENIX ATC paper "Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service"[^dynamodb-atc22] documents the current architecture: Multi-Paxos-based replication with a partition leader, strong consistency as a per-request option, transactional API, and an autoadmin control plane. The Dynamo lineage in this article (leaderless, sloppy/strict quorums, vector clocks) maps to *Cassandra and Riak today*, not to current DynamoDB.

## Conclusion

Designing a distributed key-value store requires explicit CAP positioning. This design chose AP (availability + partition tolerance) with tunable consistency, following the Dynamo lineage:

**Key architectural decisions:**

1. **Consistent hashing with vnodes** for incremental scaling and load distribution.
2. **Quorum replication** (N = 3, R = W = 2 default) for per-call consistency tuning.
3. **Strict quorum + hinted handoff** (Cassandra-style) for availability during transient failures, with sloppy quorum (Dynamo-style) as an alternative when availability outranks consistency.
4. **LWW timestamps** for conflict resolution by default (simpler than vector clocks, but only safe with tightly-synced clocks); vector clocks or CRDTs when silent loss is unacceptable.
5. **LSM-tree storage** for write-optimized performance, with bloom filters and compaction strategy chosen against the read/write mix.
6. **Gossip with phi accrual** for membership, and hints, read repair and Merkle-tree repair for convergence.

**What this design sacrifices:**

- Strong consistency (use etcd/Consul if required)
- Range queries (add secondary index or use ordered storage like Bigtable)
- Multi-key transactions (requires coordination, changes CAP position)

**When to choose this design:**

- Session stores, shopping carts, user preferences
- Cache layers with persistence
- Time-series data (with TWCS compaction)
- Any workload where availability > consistency

## Further reading

- [Google Bigtable paper (OSDI 2006)](https://static.googleusercontent.com/media/research.google.com/en//archive/bigtable-osdi06.pdf): origin of the SSTable format.
- [Raft consensus paper](https://raft.github.io/raft.pdf): leader-based consensus for CP key-value stores.
- [etcd API documentation](https://etcd.io/docs/v3.5/learning/api/): a Raft-based key-value store.
- [Redis Cluster specification](https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/): hash slots as an alternative to consistent hashing.
- [LSM tree vs B-tree (TiKV deep dive)](https://tikv.org/deep-dive/key-value-engine/b-tree-vs-lsm/): storage engine trade-offs.

[^dynamo]: DeCandia et al., [_Dynamo: Amazon's Highly Available Key-value Store_](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf), SOSP 2007.
[^dynamodb-atc22]: Elhemali et al., [_Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service_](https://www.usenix.org/system/files/atc22-elhemali.pdf), USENIX ATC 2022.
[^cap-brewer]: Brewer, [_Towards Robust Distributed Systems_](https://www.cs.berkeley.edu/~brewer/cs262b-2004/PODC-keynote.pdf), PODC 2000 keynote.
[^cap-gilbertlynch]: Gilbert and Lynch, [_Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services_](https://www.comp.nus.edu.sg/~gilbert/pubs/BrewersConjecture-SigAct.pdf), SIGACT 2002.
[^karger-consistent-hashing]: Karger et al., [_Consistent Hashing and Random Trees_](https://www.cs.princeton.edu/courses/archive/fall09/cos518/papers/chash.pdf), STOC 1997.
[^demers-gossip]: Demers et al., [_Epidemic Algorithms for Replicated Database Maintenance_](https://bitsavers.org/pdf/xerox/parc/techReports/CSL-89-1_Epidemic_Algorithms_for_Replicated_Database_Maintenance.pdf), PODC 1987.
[^hayashibara-phi]: Hayashibara, Defago, Yared, Katayama, [_The φ Accrual Failure Detector_](https://ieeexplore.ieee.org/document/1353018), SRDS 2004.
[^oneill-lsm]: O'Neill et al., [_The Log-Structured Merge-Tree (LSM-Tree)_](https://www.cs.umb.edu/~poneil/lsmtree.pdf), Acta Informatica 1996.
[^shapiro-crdt]: Shapiro, Preguiça, Baquero, Zawirski, [_Conflict-free Replicated Data Types_](https://hal.inria.fr/inria-00609399), INRIA RR-7687, 2011.
[^cassandra-vnodes-blog]: TheLastPickle, [_The Impacts of Changing the Number of VNodes in Apache Cassandra_](http://web.archive.org/web/20260419112958/http://thelastpickle.com/blog/2021/01/29/impacts-of-changing-the-number-of-vnodes.html), 2021 (archived copy).
[^cassandra-hints]: Apache Cassandra docs, [Hinted Handoff](https://cassandra.apache.org/doc/4.0/cassandra/operating/hints.html).
[^cassandra-yaml-5]: Apache Cassandra source, [`cassandra.yaml` on the 5.0 branch](https://github.com/apache/cassandra/blob/cassandra-5.0/conf/cassandra.yaml).
[^cassandra-yaml]: Apache Cassandra docs, [`cassandra.yaml` configuration](https://cassandra.apache.org/doc/4.0/cassandra/configuration/cass_yaml_file.html).
[^cassandra-failure-detector]: Apache Cassandra source, [`FailureDetector.java`](https://github.com/apache/cassandra/blob/trunk/src/java/org/apache/cassandra/gms/FailureDetector.java).
[^cassandra-read-repair]: Apache Cassandra docs, [Read repair](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/read_repair.html).
[^cassandra-tombstones]: Apache Cassandra docs, [Compaction and tombstones](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/tombstones.html).
[^cassandra-bloom]: Apache Cassandra docs, [Bloom filters](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/bloom_filters.html).
[^cassandra-stcs]: Apache Cassandra docs, [Size-Tiered Compaction Strategy](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/stcs.html).
[^cassandra-lcs]: Apache Cassandra docs, [Leveled Compaction Strategy](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/lcs.html).
[^cassandra-write-path]: Apache Cassandra source, [`Cells.java` cell reconciliation](https://github.com/apache/cassandra/blob/trunk/src/java/org/apache/cassandra/db/rows/Cells.java).
[^kingsbury-lww]: Kingsbury, [_The trouble with timestamps_](https://aphyr.com/posts/299-the-trouble-with-timestamps), 2013 — what LWW loses under clock skew.
[^spanner-truetime]: Corbett et al., [_Spanner: Google's Globally-Distributed Database_](https://research.google.com/archive/spanner-osdi2012.pdf), OSDI 2012.
[^riak-dvvs]: Preguiça, Baquero, Almeida et al., [_Dotted Version Vectors: Logical Clocks for Optimistic Replication_](https://arxiv.org/abs/1011.5808), 2010.
[^cassandra-ucs]: Apache Cassandra docs, [Unified Compaction Strategy (UCS)](https://cassandra.apache.org/doc/stable/cassandra/managing/operating/compaction/ucs.html); see also the [Apache Cassandra 5.0 UCS feature post](https://cassandra.apache.org/_/blog/Apache-Cassandra-5.0-Features-Unified-Compaction-Strategy.html).
[^cassandra-hot-partition]: Apache Cassandra docs, [Data modeling — evaluating and refining partition size](https://cassandra.apache.org/doc/latest/cassandra/developing/data-modeling/data-modeling_refining.html); AWS re:Post, [Identifying and Resolving Hot Partition Issues in Amazon Keyspaces](https://repost.aws/articles/ARf97b9AgYT3mF9AAR-ekpCA/identifying-and-resolving-hot-partition-issues-in-amazon-keyspaces).
[^dynamodb-adaptive]: AWS docs, [DynamoDB burst and adaptive capacity](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/burst-adaptive-capacity.html); AWS Database Blog, [Scaling DynamoDB: How partitions, hot keys, and split for heat impact performance](https://aws.amazon.com/blogs/database/part-2-scaling-dynamodb-how-partitions-hot-keys-and-split-for-heat-impact-performance/).
