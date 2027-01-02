---
title: "Instagram: From Redis to Cassandra and the Rocksandra Storage Engine"
description: "How Instagram moved fraud-detection logs (≈75% cheaper) and the activity inbox from Redis to Cassandra, then built Rocksandra (a RocksDB storage engine) to cut P99 reads from 60 ms to 20 ms and GC stalls by ~10x — growing from 3 nodes to 1,000+."
date: 2026-10-24
lastVerified: 2027-01-02
tags: ["case-study", data, migrations, "distributed-systems", storage, databases]
---

# Instagram: From Redis to Cassandra and the Rocksandra Storage Engine

Instagram moved its fraud-detection log (2012) and activity inbox (2013) from Redis to Apache Cassandra to stop paying for RAM, grew that into a fleet of more than 1,000 nodes, and then built [Rocksandra](https://issues.apache.org/jira/browse/CASSANDRA-13474), a storage engine that puts [RocksDB](http://rocksdb.org/) under Cassandra to cut JVM garbage-collection stalls. Each time, the team replaced the layer that was failing and kept the rest. This note reconstructs that path from Cassandra Summit talks, Apache JIRA, Instagram's engineering blog and the OSDI 2018 Akkio paper.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Phase1["Phase 1 — Redis (2010-2012)"]
        R1["Activity inbox"] --> Redis[("Sharded Redis<br/>32 nodes, in-memory")]
        R2["Fraud / security logs"] --> Redis2[("Redis<br/>master/replica")]
    end

    subgraph Phase2["Phase 2 — Cassandra adoption (2012-2017)"]
        Redis2 -. "≈75% cost cut<br/>disk-backed LSM" .-> C1[("Cassandra 1.1 → 2.x<br/>3 → 1,000+ nodes")]
        Redis -. "memory-bound" .-> C1
        C1 --> U1["Feed: 1M+ write QPS"]
        C1 --> U2["Inbox & Direct"]
        C1 --> U3["Fraud detection"]
    end

    subgraph Phase3["Phase 3 — Rocksandra (2017-2018)"]
        C1 -. "P99 60ms → 20ms<br/>GC stalls 2.5% → 0.3%" .-> C2[("Rocksandra<br/>RocksDB engine on<br/>Cassandra 3.0")]
    end

    subgraph Phase4["Phase 4 — Geo-locality with Akkio (2018+)"]
        C2 --> DC1["5 US data centres"]
        C2 --> DC2["3 EU data centres"]
        Akkio["Akkio data<br/>placement service"] --> DC1
        Akkio --> DC2
    end
```

*Instagram's Cassandra journey: from Redis replacement to a globally distributed, custom-storage-engine deployment spanning US and EU data centres.*

## Three problems in seven years

- **The cost problem (2012)**: Redis stored everything in memory. Fraud-detection logs and then the activity inbox were growing faster than Instagram could justify paying for RAM. Cassandra's disk-backed LSM (Log-Structured Merge) tree storage cut the cost of the first, fraud-detection workload by ≈75% while adding horizontal scalability ([Branson, Planet Cassandra interview](https://web.archive.org/web/20160614122010/http://planetcassandra.org/blog/interview/facebooks-instagram-making-the-switch-to-cassandra-from-redis-a-75-insta-savings/)).
- **The latency problem (2017)**: With a fleet of 1,000+ nodes, JVM garbage collection (GC) stalls were a major contributor to P99 read latencies of 25–60 ms on a production cluster. Instagram designed a pluggable storage engine API ([CASSANDRA-13474](https://issues.apache.org/jira/browse/CASSANDRA-13474)) and slotted in a C++ RocksDB-based engine ([Rocksandra](https://issues.apache.org/jira/browse/CASSANDRA-13476)). P99 reads dropped to ≈20 ms, GC stalls from 2.5 % to 0.3 % ([Instagram Engineering, 2018](https://medium.com/instagram-engineering/open-sourcing-a-10x-reduction-in-apache-cassandra-tail-latency-d64f86b43589)), and the team reported "more than 10 times reduction" in P99 for some use cases ([CASSANDRA-13474](https://issues.apache.org/jira/browse/CASSANDRA-13474)).
- **The locality problem (2018)**: Full data replication across continents wasted storage and forced cross-ocean quorum requests. Akkio, Facebook's data placement service, let Instagram partition Cassandra data by where users access it — US users' data in US data centres, EU users' data in EU data centres. Across the services it manages, Akkio reports up to 50 % lower access latency, up to 50 % less cross-datacentre traffic, and up to 40 % smaller storage footprint ([Annamalai et al., OSDI 2018](https://www.usenix.org/system/files/osdi18-annamalai.pdf)).

## Context

### The starting stack

Instagram launched in October 2010 as an iOS photo-sharing app built by two engineers: Kevin Systrom and Mike Krieger. The early stack ran entirely on Amazon Web Services (AWS); as described in December 2011:

| Component            | Technology                 | Configuration                                                             |
| -------------------- | -------------------------- | ------------------------------------------------------------------------- |
| **Application**      | Django (Python) + Gunicorn | 25+ High-CPU Extra-Large EC2 instances                                    |
| **Primary database** | PostgreSQL                 | 12 Quadruple Extra-Large Memory instances + 12 replicas                   |
| **Caching**          | Redis + Memcached          | Multiple Quadruple Extra-Large instances (Redis), 6 instances (Memcached) |
| **Photo storage**    | Amazon S3 + CloudFront     | Several terabytes                                                         |
| **Async tasks**      | Gearman                    | ~200 Python workers                                                       |

Redis powered several critical data structures:

- **Photo-to-user ID mapping**: 300 million entries, optimized via hash bucketing to fit in ~5 GB (vs ~21 GB naive approach)
- **Activity feed**: A 32-node cluster (16 masters, 16 replicas) storing per-user activity timelines
- **Main feed**: Photo feed data for the home timeline
- **Sessions**: User authentication state

PostgreSQL handled users, photo metadata, tags, comments, and relationships, sharded using a custom scheme with PostgreSQL schemas as logical shards. Instagram's custom 64-bit ID generation used PL/pgSQL functions within each shard (41 bits for time, 13 bits for shard ID, 10 bits for sequence).

### The trigger

In September 2012, as Rick Branson's slides put it, Redis was "fillin' up". Instagram crossed 30 million users in early 2012 and was acquired by Facebook for \$1 billion in April 2012 with just 13 employees. In February 2013, monthly active users hit 100 million.

| Metric                      | Value                                         |
| --------------------------- | --------------------------------------------- |
| Registered users            | 30+ million (early 2012)                      |
| Monthly active users        | 100 million (February 2013)                   |
| Photos stored               | 150+ million (August 2011), 20 billion (2013) |
| Upload rate                 | 25+ photos/sec, 90+ likes/sec                 |
| Redis activity feed cluster | 32 nodes (16 masters, 16 replicas)            |

### Constraints

- **Memory cost**: Redis stored everything in RAM. It ran on large memory-optimised EC2 instances (m2.4xlarge, 68 GB), and the activity inbox cluster alone required 32 of them.
- **Workload mismatch**: The fraud-detection log had roughly a 1,000:1 write-to-read skew, so paying for in-memory speed was wasteful. The activity inbox was read far more often, but it was bound by memory while its CPUs sat mostly idle.
- **Durability**: Redis was designed as an in-memory store with persistence as a secondary feature. For security audit data used in fraud detection and spam fighting, stronger durability guarantees were needed.
- **Scaling model**: The inbox tier was already sharded, but resharding was painful and failover was manual. Adding capacity was not as simple as adding machines.
- **Team size**: the company had 13 employees when it was acquired, so operational complexity had to stay low.

## Why Redis stopped fitting

At Instagram's early scale Redis was a good choice: the working set fit in memory, feed rendering wanted low latency, and a small team could run it. The trouble started when data grew faster than the value of keeping it in RAM.

- **The fraud and security log** was centralised logging: about 1,000 writes per read, ever growing, and durability mattered a lot. Branson's summary was that it was ["dumb to store it in RAM"](https://www.slideshare.net/slideshow/c-summit-2013-cassandra-at-instagram-23756207/23756207).
- **The activity inbox** ran on sharded Redis on 32 `m2.4xlarge` instances (68 GB each). It was bound by memory while the CPUs had little to do, resharding was painful, and failover was manual and woke people up.
- **Durability** came from RDB snapshots and the append-only file, which are secondary features of an in-memory store. Audit data used for fraud and spam work wanted replication as a first-class property.

## Options

> [!NOTE]
> Instagram did not publish an options analysis. This section is an editorial reconstruction of the realistic alternatives, not a record of the team's deliberation.

- **Bigger Redis nodes.** No code changes and familiar operations, but cost still grows with every byte held in RAM, instance sizes have a ceiling, and a single-threaded server limits what one node can do.
- **HBase**, which Facebook used for some workloads. Proven at large scale and strongly consistent, but it brings ZooKeeper, HDFS and master failover: a lot of machinery for a very small team.
- **Cassandra** (chosen). Peer-to-peer with no master, tunable consistency, capacity added by adding nodes, and disk-based storage. The costs are eventual consistency, a JVM, and (in 2012) younger tooling. Having an engineer who had previously worked at DataStax lowered the adoption risk.

| Factor                  | Scale Redis        | HBase             | Cassandra             |
| ----------------------- | ------------------ | ----------------- | --------------------- |
| Cost per GB             | High (RAM)         | Low (disk)        | Low (disk)            |
| Horizontal scaling      | Manual resharding  | Good              | Good                  |
| Operational burden      | Low                | High (ZK + HDFS)  | Medium                |
| Single point of failure | Per shard          | Master, ZooKeeper | None                  |

## Phase 1: the first clusters (2012-2013)

### Cluster configuration

Cassandra arrived in two steps ([Branson, 2013](https://www.slideshare.net/slideshow/c-summit-2013-cassandra-at-instagram-23756207/23756207)). The first cluster, for the fraud-detection and security log, ran Cassandra 1.1 on 3 `m1.xlarge` instances (RF=3, 6 GB heap, 200 MB new size). It doubled to 6 nodes and then to 12, reaching about 3.4 TB.

The activity inbox followed in 2013 on a separate cluster, with this initial setup. It was rolled out in three dials: double writes, then shadow reads, then real reads.

| Parameter               | Value                                             |
| ----------------------- | ------------------------------------------------- |
| **Cassandra version**   | 1.2.3                                             |
| **Cluster size**        | 12 nodes                                          |
| **Instance type**       | EC2 hi1.4xlarge (8-core CPU, 60 GB RAM, 2 TB SSD) |
| **Availability zones**  | 3                                                 |
| **Replication factor**  | 3                                                 |
| **Write consistency**   | TWO                                               |
| **Read consistency**    | ONE                                               |
| **Compaction strategy** | LeveledCompactionStrategy                         |
| **Virtual nodes**       | Enabled                                           |
| **JVM heap**            | 8 GB                                              |
| **Young generation**    | 800 MB                                            |
| **Data stored**         | ~1.2 TB                                           |

**Why these choices:**

- **RF=3 across 3 AZs**: Every row existed in all three availability zones, providing AZ-level fault tolerance.
- **W=TWO, R=ONE**: Writes were durable (confirmed by two replicas) while reads were fast (single replica). This matched the write-heavy access pattern.
- **LeveledCompactionStrategy**: Optimizes read latency by maintaining sorted data at the cost of higher write amplification. Chosen because when reads did happen (e.g., rendering a user's activity feed), latency mattered.
- **hi1.4xlarge instances**: High I/O instances with SSD storage--critical for Cassandra's disk-heavy workload. The 60 GB RAM allowed large page caches while keeping the JVM heap small.

### Data model: the activity inbox

The primary data model replaced Redis lists with Cassandra wide rows:

**Redis (before):**

```redis
key: inbox:<user_id>
value: list of activity JSON blobs (LPUSH/LRANGE)
```

**Cassandra (after):**

```sql title="Activity feed schema (illustrative CQL equivalent)"
CREATE TABLE inbox_activities_by_user (
    user_id bigint,
    activity_id timeuuid,
    activity_data blob,
    PRIMARY KEY (user_id, activity_id)
) WITH CLUSTERING ORDER BY (activity_id DESC);
```

The production cluster used a Thrift column family (`InboxActivitiesByUserID`) rather than CQL, with composite "anti-columns" to record undos without a read-before-write.

**Why this model:**

- `user_id` as partition key co-located all activities for a single user on the same nodes, enabling efficient range scans.
- `activity_id` as a TimeUUID clustering column provided natural time ordering without a separate sort.
- `CLUSTERING ORDER BY DESC` meant the most recent activities were physically first on disk, optimizing the most common query: "show me the latest N activities."

### Throughput and consistency

Figures for the inbox cluster, from the [Planet Cassandra interview](https://web.archive.org/web/20160614122010/http://planetcassandra.org/blog/interview/facebooks-instagram-making-the-switch-to-cassandra-from-redis-a-75-insta-savings/) (throughput, data size) and the [2013 slides](https://www.slideshare.net/slideshow/c-summit-2013-cassandra-at-instagram-23756207/23756207) (consistency, measured by sampling read repair):

| Metric           | Value                                     |
| ---------------- | ----------------------------------------- |
| Peak writes      | ~20,000/sec                               |
| Peak reads       | ~15,000/sec                               |
| Data consistency | 99.63% (reads with replicas in agreement) |

### Undo without a read

About 10% of inbox actions are undos (an unlike, for instance). In Redis that was an `LREM`. The obvious Cassandra translation, read the row, find the matching activity, delete it, is a read-before-write with a race: if the insert reached only some replicas, a read at consistency ONE may not see it, the delete is skipped, and the replicas are left disagreeing.

Instagram's fix was the **anti-column** ([slides](https://www.slideshare.net/slideshow/c-summit-2013-cassandra-at-instagram-23756207/23756207)). The column name is a composite whose first component is `0` for an undo marker and `1` for an activity, so markers sort to the head of the row. An undo simply writes a marker carrying an MD5 hash of the activity it cancels; readers drop any activity that has a matching marker. Both operations are now plain writes, so they converge whatever order replicas receive them in. The talk's takeaway: model the data as a log of user intent instead of reading before writing.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Like["like: write activity\n(1, TimeUUID)"] --> Row
    Undo["unlike: write anti-column\n(0, TimeUUID, hash)"] --> Row
    Row[("inbox row\nanti-columns first")] --> Read["read: drop activities\nwith a matching marker"]
```

*Undo is an append, not a delete, so no replica has to know the current state first.*

Trimming had the opposite problem. Bounding each inbox by deleting old columns one at a time leaves a tombstone per column. Because each column's write timestamp matched its TimeUUID, one **row delete at the timestamp of the newest entry to discard** removed it and everything older, and SSTables whose newest data predates that tombstone could be skipped from their metadata alone. The team kept about 30% slack above the limit so trims could be occasional.

### What broke in the first year

The [2013 talk](https://www.slideshare.net/slideshow/c-summit-2013-cassandra-at-instagram-23756207/23756207) is candid about the operational failures:

- **Bootstrapping crawled** because Leveled Compaction with 5 MB SSTables produced around 10,000 of them to compact. Raising `sstable_size_in_mb` to 25, and later to 128, cut the count and the buffer garbage.
- **A node stopped flushing** over a weekend and piled up more than 8,000 commit log segments.
- **Rebuilding a vnode node in place** (wipe the data directory and restart) generated new random tokens. The cluster dropped the old tokens stored against that IP and ranges shifted massively. The safe procedure was to bootstrap a new node and then `nodetool removenode` the old one.
- **Vnodes plus Leveled Compaction made repair pathological**, scanning thousands of SSTables for every token. The fix (CASSANDRA-5569) landed in Cassandra 1.2.6, with roughly a 20x repair speed-up.
- **Inconsistency was invisible** until users reported it. Sampling read repair and watching the mismatch counters in `nodetool netstats` turned consistency into a metric.

## Phase 2: Scaling to 1,000+ nodes (2014-2016)

After Instagram migrated from AWS to Facebook's data centers in 2013-2014, Cassandra usage expanded dramatically. By Dikang Gu's [Cassandra Summit 2016 presentation](https://www.slideshare.net/DataStax/cassandra-at-instagram-2016), the deployment had grown to:

| Metric                     | Value                                                    |
| -------------------------- | -------------------------------------------------------- |
| **Total nodes**            | 1,000+                                                   |
| **Data stored**            | Hundreds of terabytes                                    |
| **Operations per second**  | Millions                                                 |
| **Largest single cluster** | 100+ nodes                                               |
| **Use cases**              | Feed, inbox, Direct messaging, counters, fraud detection |

### The feed (2016)

The feed system became Cassandra's highest-throughput use case:

| Metric                         | Value  |
| ------------------------------ | ------ |
| Write QPS (Queries Per Second) | 1M+    |
| Average read latency           | 20 ms  |
| P99 read latency               | 100 ms |

Write path: when a user posted a photo, the system performed fan-out-on-write, pushing the media id to each follower's feed store. This traded write amplification for read simplicity — rendering a feed became a single partition read rather than a scatter-gather across followed users.

**The celebrity problem.** The 2016 talk describes only the push model. Fan-out-on-write gets very expensive for accounts with millions of followers, and the common answer elsewhere is a hybrid: push ordinary accounts' posts, pull high-follower accounts' posts at read time, and merge. Instagram has not described that design for its Cassandra feed.

Another use of the same cluster family was a metadata store: lists of blobs under a key, over 100K QPS, average read 50 KB, with 7 ms average and 50 ms P99 read latency.

### Proxy nodes

Instagram's Thrift clients were not token-aware, so data nodes also coordinated requests, causing high latency and timeouts when a data node became hot. The solution: dedicated proxy nodes configured with `join_ring: false`, acting as coordinators without storing data locally. Clients connected exclusively to proxy nodes, which forwarded requests to the appropriate data nodes. This architectural change alone produced a 2x latency improvement.

### Counters

A separate Cassandra-backed counter service tracked likes, views, and engagement metrics:

| Metric               | Value |
| -------------------- | ----- |
| Read/Write QPS       | 50K+  |
| Average read latency | 3 ms  |
| P99 read latency     | 50 ms |

### JVM tuning

As clusters grew, GC tuning became increasingly critical:

| Period         | Heap  | Young Gen | Notes                                                          |
| -------------- | ----- | --------- | -------------------------------------------------------------- |
| 2013 (initial) | 8 GB  | 800 MB    | Default settings                                               |
| 2014           | 20 GB | 10 GB     | Addressed Young GC double-collection bug in JDK 1.7+           |
| 2016           | 64 GB | 16 GB     | MaxTenuringThreshold=6, young GC every 10 s, 2x P99 improvement |

The Instagram Direct cluster described in 2014 ran on 60 `hi1.4xlarge` instances, twice the highest estimate, and was shrunk once the real load was known. Its GC trouble came from read-driven young-generation garbage, a double-collection bug in JDK 1.7+, and published best practices written for write-heavier nodes; the answer was a 10 GB young generation in a 20 GB heap, plus CMS flags.

### Other fixes and open wounds at 1,000 nodes

The [2016 talk](https://www.slideshare.net/DataStax/cassandra-at-instagram-2016) lists the other changes that mattered:

- **Pending ranges** ([CASSANDRA-9258](https://issues.apache.org/jira/browse/CASSANDRA-9258)). While nodes bootstrapped, every request did an O(n) lookup of pending ranges, adding 30% CPU and causing latency jumps and timeouts. Replacing the multimap with two navigable maps let clusters grow and shrink without hurting requests.
- **Dynamic snitch** ([CASSANDRA-6908](https://issues.apache.org/jira/browse/CASSANDRA-6908)). Peak-time reads were crossing regions unnecessarily. Setting `dynamic_snitch_badness_threshold` to 50 cut P99 latency 10x.
- **Compaction** work to track write amplification, optimise overlap lookups and compact SSTables before they appear in L0.
- **Resumable rebuild** ([CASSANDRA-10406](https://issues.apache.org/jira/browse/CASSANDRA-10406)): rebuilds of multi-terabyte nodes could fail, so failed token ranges can be retried.

The same talk listed what still hurt: P99 reads (worse at the client than on the server), compaction using over 40% of CPU and failing to keep up, tombstones, gossip leaving nodes with different views of the ring, counter repair, and expansion taking 15 days to bootstrap 30 nodes.

## Phase 3: Rocksandra, a new storage engine (2017-2018)

### The latency problem

Despite years of JVM tuning, GC remained the dominant source of tail latency:

| Metric                               | Value                                        |
| ------------------------------------ | -------------------------------------------- |
| Average read latency                 | 5 ms                                         |
| P99 read latency                     | 25-60 ms (one cluster, varying with traffic) |
| GC stall rate (low traffic)          | 1.25%                                        |
| GC stall rate (high traffic)         | 2.5%                                         |
| Target SLA (Service Level Agreement) | Five nines (99.999%) reliability             |

The root cause was structural: Cassandra's memtable, compaction, read path, and write path all created short-lived objects on the Java heap. As data volume and throughput increased, so did GC pressure. No amount of tuning could eliminate the fundamental tension between JVM-managed memory and latency-sensitive storage workloads.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Cli as Client
    participant Coord as Cassandra coordinator (JVM)
    participant Mut as Mutator threads
    participant GC as JVM GC (stop-the-world)
    participant Disk as SSTable / page cache

    Note over Coord,Mut: Steady state — typical read ~5 ms
    Cli->>Coord: read(key)
    Coord->>Mut: schedule read task
    Mut->>Disk: fetch row from memtable + SSTable
    Disk-->>Mut: row bytes
    Mut-->>Coord: response
    Coord-->>Cli: 5 ms (avg case)

    Note over Mut,GC: Eden fills from row + iterator + buffer allocations
    GC->>Coord: STW Young GC begins
    Note over Coord,Mut: All mutator threads paused for tens of ms
    Cli->>Coord: read(key) (queued)
    Cli->>Coord: read(key) (queued)
    Cli->>Coord: read(key) (queued)
    GC-->>Coord: STW Young GC ends

    Note over Coord,Cli: Backlog drains — every queued read inherits the pause
    Coord-->>Cli: 25-60 ms (P99 spike)
    Coord-->>Cli: 25-60 ms (P99 spike)
    Coord-->>Cli: 25-60 ms (P99 spike)

    Note over GC,Disk: GC stalls consumed 1.25 % of wall time at low traffic, 2.5 % at peak<br/>→ dominant source of P99 variance, independent of disk or network
```

*GC pause impact on tail latency — stop-the-world Young GC freezes mutator threads, queued reads then inherit the full pause and surface as P99 spikes.*

### A pluggable storage engine

Cassandra had no pluggable storage engine architecture. Instagram designed one from scratch, defining a new `StorageEngine` API that separated Cassandra's distribution layer (gossip, replication, consistency) from its storage layer (memtables, SSTables, compaction).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Before["Before — stock Cassandra (all on JVM)"]
        direction TB
        BC["CQL client"] --> BCoord["Coordinator (JVM)<br/>gossip · routing · consistency"]
        BCoord --> BMem["Memtable (Java heap)"]
        BMem --> BSST["SSTables<br/>(Java heap buffers,<br/>frequent allocation)"]
        BSST --> BComp["Compaction (JVM threads,<br/>large short-lived objects)"]
        BGC{{"Java GC pressure<br/>P99 25-60 ms · stalls 1.25-2.5 %"}}
        BMem -. "object churn" .-> BGC
        BSST -. "object churn" .-> BGC
        BComp -. "object churn" .-> BGC
    end

    subgraph After["After — Rocksandra (storage offloaded to C++)"]
        direction TB
        AC["CQL client"] --> ACoord["Coordinator (JVM)<br/>gossip · routing · consistency"]
        ACoord --> AAPI[["StorageEngine API<br/>CASSANDRA-13474"]]
        AAPI --> AEnc["Schema encode/decode<br/>CASSANDRA-13553"]
        AEnc --> ARDB[("RocksDB engine (C++ via JNI)<br/>memtable · SST · compaction<br/>off-heap")]
        AGC{{"Storage hot path produces<br/>far less Java garbage<br/>P99 ~20 ms · stalls 0.3 %"}}
        ARDB -. "no churn" .-> AGC
    end

    Before -- "swap storage layer<br/>distribution layer unchanged" --> After
```

*Architecture before vs after Rocksandra — only the storage layer changes; gossip, replication, and consistency stay on the JVM.*

Three problems had to be solved:

1. **Storage engine API**: Define clean interfaces between Cassandra's coordination layer and the storage implementation. Filed as [CASSANDRA-13474](https://issues.apache.org/jira/browse/CASSANDRA-13474) in Apache JIRA.

2. **Data type encoding/decoding**: Cassandra supports rich data types (collections, UDTs, counters, frozen types). RocksDB is a pure key-value store. Instagram designed encoding algorithms that mapped Cassandra's table schemas and data types into RocksDB's byte-oriented key-value pairs while preserving the same query semantics. Tracked in [CASSANDRA-13553](https://issues.apache.org/jira/browse/CASSANDRA-13553), a sub-task of the RocksDB engine ticket.

3. **Streaming decoupling**: Cassandra's streaming (used for repairs, bootstrapping, and data movement) was tightly coupled to the SSTable format. Instagram re-implemented streaming using RocksDB APIs: incoming data streamed into temporary SST files first, then used RocksDB's ingest file API to bulk-load them--avoiding the overhead of individual writes during bootstrap and repair.

The pluggable engine API was defined at `org.apache.cassandra.engine.StorageEngine`, with Instagram's RocksDB implementation at `org.apache.cassandra.rocksdb.RocksDBEngine`. Configuration required three JVM parameters: `cassandra.rocksdb.keyspace` (target keyspace), `cassandra.rocksdb.dir` (data directory), and `cassandra.rocksdb.stream.dir` (temporary streaming directory).

**Feature scope**: Rocksandra supported most non-nested data types, table schemas, point and range queries, mutations, timestamps, TTL (Time To Live), and cell-level tombstones. It did not support multi-partition queries, nested data types, counters, range tombstones, materialized views, secondary indexes, or repair operations. These limitations were acceptable because Instagram's primary use cases were simple key-value and wide-column patterns.

### Why RocksDB

RocksDB is a C++ embeddable key-value store originally developed at Facebook, optimized for fast storage (SSDs and NVMe). It uses an LSM tree architecture--the same fundamental structure as Cassandra's storage engine--but implemented in C++ with arena-allocated memtables and off-heap iterators, so far less of the storage hot path allocates on the Java heap.

Facebook already operated RocksDB at scale, and Instagram already operated Cassandra. Combining two known technologies, rather than adopting a new distributed database like ScyllaDB, limits adoption risk. A commenter (`jjirsa`) in the [Hacker News thread on the announcement](https://news.ycombinator.com/item?id=16523064) argued the same way: a system you already understand and have run at very large scale is a lot to give up for a newer one that has not been.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Java["Cassandra write path (Java engine)"]
        direction TB
        JW["Client write<br/>(INSERT / UPDATE)"] --> JCL["Append to commit log<br/>(disk)"]
        JCL --> JMT["Insert into memtable<br/>(on Java heap,<br/>concurrent skip list of<br/>Java row objects)"]
        JMT -- "threshold reached" --> JFlush["Flush to SSTable<br/>(serialize Java objects<br/>through heap buffers)"]
        JFlush --> JSST[("SSTable on disk")]
        JSST --> JComp["Compaction<br/>(deserialize → merge → reserialize<br/>all on the Java heap)"]
        JComp --> JSST
        JGC{{"Each step allocates<br/>short-lived Java objects<br/>→ Young GC pressure<br/>→ stop-the-world stalls"}}
        JMT -. "row + cell objects" .-> JGC
        JFlush -. "buffer churn" .-> JGC
        JComp -. "iterator + buffer churn" .-> JGC
    end

    subgraph Rocks["Rocksandra write path (RocksDB engine)"]
        direction TB
        RW["Client write<br/>(INSERT / UPDATE)"] --> RAPI[["StorageEngine API<br/>encode row → bytes"]]
        RAPI --> RWAL["Append to RocksDB WAL<br/>(disk, C++)"]
        RWAL --> RMT["Insert into RocksDB memtable<br/>(off-heap, C++ skip list,<br/>arena-allocated)"]
        RMT -- "threshold reached" --> RFlush["Flush to SST file<br/>(C++ writer)"]
        RFlush --> RSST[("SST file on disk")]
        RSST --> RComp["Compaction<br/>(C++ background threads,<br/>off-heap iterators)"]
        RComp --> RSST
        RGC{{"Hot path stays in C++<br/>→ much less Java garbage<br/>→ fewer stop-the-world stalls"}}
        RMT -. "off-heap" .-> RGC
        RFlush -. "off-heap" .-> RGC
        RComp -. "off-heap" .-> RGC
    end
```

*Write-path comparison — Cassandra's Java path churns short-lived heap objects at every stage; Rocksandra moves memtable, flush, and compaction off-heap into RocksDB.*

### Performance results

After approximately one year of development and testing — the [CASSANDRA-13474 description](https://issues.apache.org/jira/browse/CASSANDRA-13474) confirms the timeline — Rocksandra was rolled into production clusters:

**Production metrics**: the [CASSANDRA-13474 description](https://issues.apache.org/jira/browse/CASSANDRA-13474) reports a "3-4X reduction on P99 read latency in general, even more than 10 times reduction for some use cases", and the engineering blog shows a step change in GC behaviour:

| Metric                                       | Before (Java engine) | After (Rocksandra) | Improvement             |
| -------------------------------------------- | -------------------- | ------------------ | ----------------------- |
| P99 read latency (one prod cluster)          | 60 ms                | 20 ms              | ≈3× reduction           |
| GC stall rate                                | 2.5 % (peak)         | 0.3 %              | ≈10× reduction          |
| Latency variance                             | High (GC-driven)     | Low                | Predictable across runs |
| Read-only throughput at P99 ≈ 2 ms (NDBench) | ≈30 K ops/s          | ≈300 K ops/s       | ≈10× higher throughput  |

> [!NOTE]
> The "10×" headline in [Instagram's open-source announcement](https://medium.com/instagram-engineering/open-sourcing-a-10x-reduction-in-apache-cassandra-tail-latency-d64f86b43589) actually points at two different numbers: the GC stall rate fell ≈10× (2.5 % → 0.3 %) and the read-only NDBench benchmark sustained ≈10× the throughput at the same ≈2 ms P99 (300 K/s vs 30 K/s on Cassandra 3.0). The single-cluster production P99 improvement was closer to 3× (60 ms → 20 ms). Cite the right number for the right workload.

**Benchmark environment** ([NDBench](https://github.com/Netflix/ndbench) on AWS, per the Instagram blog):

| Parameter   | Value                                                           |
| ----------- | --------------------------------------------------------------- |
| Instances   | 3 × i3.8xlarge EC2 (32-core, 244 GB RAM)                        |
| Storage     | RAID0 across 4 NVMe flash drives (≈500 GB of data per server)   |
| Schema      | NDBench default `emp` table (`emp_uname` PK + 3 text columns)   |
| Dataset     | 250 million rows, 6 KB each                                     |
| Concurrency | 128 readers + 128 writers                                       |

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Client["CQL client"] --> Coord

    subgraph JVM["Cassandra coordinator (JVM)"]
        Coord["Coordinator<br/>gossip · request routing"]
        Repl["Replication &<br/>consistency layer"]
        Stream["Streaming<br/>(repair, bootstrap)"]
        API[["StorageEngine API<br/>CASSANDRA-13474"]]
        Coord --> Repl
        Repl --> API
        Stream --> API
    end

    subgraph Engine["RocksDBEngine (C++ via JNI)"]
        Encode["Schema encode/decode<br/>CASSANDRA-13553"]
        SST["SST ingest API<br/>(bulk-load streams)"]
        RDB[("RocksDB<br/>LSM, no JVM heap")]
        Encode --> RDB
        SST --> RDB
    end

    API --> Encode
    API --> SST

    Note["Far less Java garbage from the storage path<br/>P99 ~20ms vs 60ms on one production cluster"]
    RDB --- Note
```

*Rocksandra internals — the StorageEngine API plus a re-implemented streaming layer that bulk-loads incoming SST files via RocksDB's ingest API, avoiding per-row writes during repair and bootstrap.*

The improvement was not just in absolute latency but in consistency. With the Java engine, P99 latency on the cluster Instagram graphed varied between 25 ms and 60 ms with client traffic. With Rocksandra the storage hot path produces far less Java garbage, removing a major source of that variance; the coordination layer still runs on the JVM.

### Open source

Instagram open-sourced Rocksandra on GitHub ([Instagram/cassandra](https://github.com/Instagram/cassandra), `rocks_3.0` branch, based on Cassandra 3.0). The beta was already on that branch in October 2017, when Dikang Gu [announced it on the dev@ list](https://www.mail-archive.com/dev@cassandra.apache.org/msg11632.html); the public announcement, with the [benchmark framework](https://github.com/Instagram/cassandra-aws-benchmark), followed in March 2018, and then the F8 2018 talk "[Cassandra on RocksDB at Instagram](https://developers.facebook.com/videos/f8-2018/cassandra-on-rocksdb-at-instagram/)". The repository was archived by Instagram on 28 September 2023.

## Phase 4: Geographic partitioning with Akkio (2018)

### The locality problem

By 2018, Instagram served over 1 billion monthly active users across multiple continents. The original approach--replicating all data across all data centers--created two problems:

1. **Storage waste**: Full replication meant every user's data existed in every region, even if that user only accessed their data from one continent.
2. **Cross-ocean latency**: Quorum consistency (requiring a majority of replicas to agree) meant some requests had to cross the Atlantic; the Akkio paper puts cross-ocean quorum latency above 100 ms.

### Akkio, Facebook's data placement service

Instagram integrated [Akkio](https://engineering.fb.com/2018/10/08/core-infra/akkio/), a Facebook-internal locality management service that had been in production since 2014 and, by the time of [the OSDI 2018 paper](https://www.usenix.org/system/files/osdi18-annamalai.pdf), managed roughly 100 PB across five different storage backends.

#### Microshards

Akkio sits between client applications and the underlying datastore. Each μ-shard is an application-defined unit of related data exhibiting access locality. Average μ-shard size at Facebook is ≈200 KB, with typical sizes ranging from a few hundred bytes to a few megabytes; for user-keyed data, the natural unit is a slice of one user's data. μ-shards never span shards — Akkio assigns each μ-shard to exactly one underlying shard and migrates it as a unit.

#### Placement and migration

1. **Access tracking**: An Akkio client library wraps every datastore call, asynchronously recording the requesting region against the μ-shard id in time-windowed counters (the look-back window is configurable).
2. **Placement scoring**: When the Akkio client detects a cross-region access, it hints the Data Placement Service (DPS). The DPS reads the access history, scores each candidate placement by access counts weighted toward recent activity (spare capacity breaks ties), and picks the highest-scoring one.
3. **Migration**: If the chosen placement differs from the current one, the DPS locks the μ-shard against concurrent migrations and moves it. The method depends on the datastore. For ZippyDB, it sets the source ACL read-only, copies, updates the location DB, and deletes the source. Facebook's Cassandra variant had no ACLs, so Akkio instead double-writes to source and destination, copies the older data (write timestamps resolve conflicts), switches reads, then switches writes, without blocking writes.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant App as Application client
    participant AC as Akkio client
    participant Loc as Location DB
    participant Acc as Access counter DB
    participant DPS as Data placement service
    participant Src as Source data centre
    participant Dst as Target data centre

    App->>AC: read/write μ-shard X
    AC->>Loc: lookup placement(X)
    Loc-->>AC: placement P (DC list)
    AC->>Src: forward request to local replica in P
    AC->>Acc: async record access(X, region)

    Note over AC,DPS: Cross-region access detected
    AC-->>DPS: hint: μ-shard X is suboptimally placed

    DPS->>Acc: read access history(X)
    DPS->>DPS: score placements by recency-weighted accesses
    alt new placement P' wins
        DPS->>Loc: acquire migration lock(X)
        DPS->>Loc: enable double writes (P and P')
        DPS->>Dst: copy older data of X (timestamps merge)
        DPS->>Loc: switch reads → P'
        DPS->>Loc: switch writes → P' only
        DPS->>Src: delete μ-shard X
        DPS->>Loc: release lock
    else current placement still optimal
        DPS-->>AC: no-op
    end
```

*Akkio microshard placement and migration flow — every cross-region access is a hint that triggers asynchronous re-evaluation by the DPS.*

### Connection-Info: the Cassandra case

The OSDI 2018 paper documents Instagram **Connection-Info** as the headline Cassandra deployment behind Akkio. Connection-Info stores per-user state (when and where each user was online, status, connection endpoints) and has roughly **30 billion μ-shards**. It runs on Cassandra with quorum reads and writes for strong consistency. The original deployment used 5× full replication across five datacentres on one continent; once usage in a second continent grew, some data had to live there. Alongside the 5× configuration, Akkio added a 3× configuration with two replicas in the second continent and one in the first — keeping a quorum within one continent and read/write latencies under 50 ms instead of the 100+ ms a cross-ocean quorum would impose. **Without Akkio, Instagram could not have expanded Connection-Info into the second continent at all.**

### The resulting layout

| Region | Data centres   | Data scope     |
| ------ | -------------- | -------------- |
| US     | 5 data centres | US users' data |
| EU     | 3 data centres | EU users' data |

Each region maintained 20 % capacity headroom for single-datacentre failover within the region ([Xiao, LISA 2018](https://www.infoq.com/news/2018/11/instagram-across-continents/)).

### Reported results

| Metric                                   | Improvement         | Source            |
| ---------------------------------------- | ------------------- | ----------------- |
| Access latency                           | Up to 50 % reduction | OSDI 2018 abstract |
| Cross-datacentre traffic                 | Up to 50 % reduction | OSDI 2018 abstract |
| Storage footprint                        | Up to 40 % reduction | OSDI 2018 abstract |
| Instagram Direct end-to-end p90 latency  | −90 ms              | OSDI 2018 §5.2.4   |
| Instagram Direct end-to-end p95 latency  | −150 ms             | OSDI 2018 §5.2.4   |
| Instagram Direct text message send rate  | +1.1 %              | OSDI 2018 §5.2.4   |

> [!IMPORTANT]
> The Direct numbers above describe **Iris**, the Facebook-internal queueing service that Instagram Direct uses (Iris persists to MySQL, not Cassandra). They illustrate Akkio's reach beyond Cassandra rather than the Cassandra read path itself. Cassandra-on-Akkio at Instagram is best characterised by Connection-Info: locality determines whether a quorum can stay on one continent.

Instagram also used Facebook's Social Hash partitioner to route requests to the right buckets, particularly for accounts with many followers. TAO, Facebook's social graph store, was modified for region-local masters but did **not** use Akkio: media objects are accessed globally, so locality-based μ-shard placement would have provided little benefit ([Xiao, LISA 2018](https://www.infoq.com/news/2018/11/instagram-across-continents/)).

## Outcome

### Across the phases

| Metric           | Redis (2012)        | Cassandra 1.2 (2013) | Cassandra at scale (2016) | Rocksandra (2018)    |
| ---------------- | ------------------- | -------------------- | ------------------------- | -------------------- |
| Nodes            | 32 (activity inbox) | 12 (inbox cluster)   | 1,000+                    | 1,000+               |
| Data stored      | In-memory only      | ~1.2 TB              | Hundreds of TB            | Hundreds of TB       |
| Cost (fraud log) | 100%                | ~25%                 | -                         | -                    |
| P99 read latency | -                   | -                    | 25-60 ms (one cluster)    | 20 ms (that cluster) |
| GC stall rate    | N/A                 | -                    | 1.25-2.5%                 | 0.3%                 |
| Peak write QPS   | -                   | 20K (inbox)          | 1M+ (feed)                | -                    |
| Geographic scope | Single region       | Single region        | Multi-DC (US)             | US + EU (8 DCs)      |

### Timeline

| Date           | Milestone                                                                                                                                                                                                                                                              |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| October 2010   | Instagram launches on PostgreSQL + Redis                                                                                                                                                                                                                               |
| April 2012     | Facebook acquires Instagram (13 employees)                                                                                                                                                                                                                             |
| September 2012 | Cassandra adoption begins for fraud detection                                                                                                                                                                                                                          |
| June 2013      | Rick Branson presents the fraud-log and inbox clusters at Cassandra Summit                                                                                                                                                                                             |
| 2013 - 2014    | Migration from AWS to Facebook data centers                                                                                                                                                                                                                            |
| 2014           | 60-node cluster for Instagram Direct; Cassandra Summit 2014 presentation                                                                                                                                                                                               |
| 2015           | Multi-datacenter expansion within the US                                                                                                                                                                                                                               |
| 2016           | 1,000+ nodes, Dikang Gu presents at Cassandra Summit 2016                                                                                                                                                                                                              |
| 2016-2017      | Rocksandra development (~1 year); CASSANDRA-13474/13476 filed Apr 2017                                                                                                                                                                                                 |
| 2017-2018      | Rocksandra open-sourced ([Instagram/cassandra `rocks_3.0`](https://github.com/Instagram/cassandra/tree/rocks_3.0)); F8 2018 talk in May                                                                                                                                |
| October 2018   | Geographic partitioning with Akkio ([LISA 2018](https://www.infoq.com/news/2018/11/instagram-across-continents/), [OSDI 2018](https://www.usenix.org/system/files/osdi18-annamalai.pdf))                                                                               |
| 2019           | Dikang Gu presents regional Cassandra placement with Akkio ([Dikang Gu, DataStax Accelerate 2019](http://web.archive.org/web/20250808015115/https://www.datastax.com/resources/video/datastax-accelerate-2019-solving-optimal-data-placement-instagrams-global-scale)) |
| September 2023 | Instagram archives the `Instagram/cassandra` GitHub repo                                                                                                                                                                                                               |

### Remaining limitations

- **Rocksandra adoption**: The pluggable storage engine API ([CASSANDRA-13474](https://issues.apache.org/jira/browse/CASSANDRA-13474)) was not merged into mainline Apache Cassandra — its status remains "Open" with no fix version, and Jeremiah Jordan's review feedback (2017) noted the API needs a second engine implementation to validate it. Instagram maintained a fork, which was [archived on GitHub on 28 September 2023](https://github.com/Instagram/cassandra).
- **JVM overhead persists**: Cassandra's coordination layer (gossip, request handling) still runs on the JVM. Rocksandra only replaced the storage path.
- **Consistency trade-offs**: Cassandra's strong-consistency option is quorum reads and writes (used by Connection-Info), which is costly across continents. Relational and social-graph data stayed on PostgreSQL and TAO.

## Lessons

- **Match storage cost to access pattern.** Write-heavy, rarely read data in RAM is money spent on latency nobody needs. The roughly 75% saving came from moving exactly that kind of log to disk ([Branson](https://web.archive.org/web/20160614122010/http://planetcassandra.org/blog/interview/facebooks-instagram-making-the-switch-to-cassandra-from-redis-a-75-insta-savings/)). Start such a move with a workload whose failure will not take the product down, as Instagram did with fraud detection.
- **A JVM store has a tail-latency floor.** Tuning bought a lot (heap sizes, proxy nodes, snitch settings) but could not remove GC from a Java storage path. Watch the GC stall percentage, not just average latency: a 2% stall rate is invisible in the mean and dominates the P99. Other JVM stores that allocate heavily per request, such as HBase and Elasticsearch, can meet the same wall.
- **Replace the layer, not the system.** Swapping the storage engine kept the replication layer, the operational tooling and the team's experience. The price was a fork, because the engine API was not merged upstream.
- **Rehearse upgrades on shadow clusters.** For the move from Cassandra 2.2 to 3.0, Dikang Gu described running shadow clusters that received copied traffic before production was cut over ([episode announcement](https://www.mail-archive.com/user@cassandra.apache.org/msg55506.html)).

## References

### Cassandra Summit and Instagram engineering

- [Cassandra at Instagram, Cassandra Summit 2013 — Rick Branson](https://www.slideshare.net/slideshow/c-summit-2013-cassandra-at-instagram-23756207/23756207) — the 3-node fraud-log cluster and the 12-node hi1.4xlarge inbox cluster (RF=3 / W=TWO / R=ONE).
- [Facebook's Instagram: Making the Switch to Cassandra from Redis — Planet Cassandra interview with Rick Branson (archived)](https://web.archive.org/web/20160614122010/http://planetcassandra.org/blog/interview/facebooks-instagram-making-the-switch-to-cassandra-from-redis-a-75-insta-savings/) — ≈75 % cost saving, inbox cluster size and throughput.
- [Cassandra at Instagram (August 2013) — Rick Branson](https://www.slideshare.net/rbranson/cassandra-at-instagram-aug-2013) — updated cluster configuration and data models.
- [Cassandra at Instagram 2014, Cassandra Summit 2014 — Rick Branson](https://www.slideshare.net/planetcassandra/cassandra-summit-2014-cassandra-at-instagram-2014) — scaling to 60+ nodes; JVM tuning lessons including the JDK 1.7 Young GC double-collection bug.
- [Cassandra at Instagram 2016, Cassandra Summit 2016 — Dikang Gu](https://www.slideshare.net/DataStax/cassandra-at-instagram-2016) — 1,000+ nodes, feed data model, proxy nodes, counter service.
- [Open-sourcing a 10x reduction in Apache Cassandra tail latency — Instagram Engineering](https://medium.com/instagram-engineering/open-sourcing-a-10x-reduction-in-apache-cassandra-tail-latency-d64f86b43589) — Rocksandra announcement, NDBench results, feature scope.
- [What Powers Instagram — Instagram Engineering](https://medium.com/instagram-engineering/what-powers-instagram-hundreds-of-instances-dozens-of-technologies-adf2e22da2ad) — original AWS stack: Django + Gunicorn, PostgreSQL, Redis, Memcached, Gearman, S3, CloudFront.
- [Sharding & IDs at Instagram — Instagram Engineering](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c) — 64-bit ID layout (41 bits time, 13 bits shard, 10 bits sequence) and PL/pgSQL implementation.
- [Instagration Pt. 2: Scaling to Multiple Data Centers — Instagram Engineering](https://medium.com/instagram-engineering/instagration-pt-2-scaling-our-infrastructure-to-multiple-data-centers-5745cbad7834) — multi-DC expansion within the US.

### Apache JIRA and Rocksandra source

- [CASSANDRA-13474 — Cassandra pluggable storage engine, Apache JIRA](https://issues.apache.org/jira/browse/CASSANDRA-13474) — umbrella ticket; status "Open"; sub-tasks include CASSANDRA-13475 (engine design), CASSANDRA-14115/16/18 (streaming, repair, write-path refactors).
- [CASSANDRA-13476 — RocksDB based storage engine, Apache JIRA](https://issues.apache.org/jira/browse/CASSANDRA-13476) — concrete RocksDB engine implementation.
- [Instagram/cassandra (`rocks_3.0` branch) — GitHub](https://github.com/Instagram/cassandra/tree/rocks_3.0) — open-source Rocksandra code; archived 28 September 2023.
- [Cassandra on RocksDB (OSCON 2018) — Dikang Gu](https://conferences.oreilly.com/oscon/oscon-or-2018/public/schedule/detail/67020.html) — technical deep-dive on Rocksandra architecture.
- [Cassandra on RocksDB at Instagram (F8 2018) — Meta for Developers](https://developers.facebook.com/videos/f8-2018/cassandra-on-rocksdb-at-instagram/) — F8 talk; coincides with broader open-source rollout.
- [Instagram Supercharges Cassandra with a Pluggable RocksDB Storage Engine — The New Stack](https://thenewstack.io/instagram-supercharges-cassandra-pluggable-rocksdb-storage-engine/) — interview with Francois Deliege and Dikang Gu on the storage engine API design.

### Akkio and geographic partitioning

- [Sharding the Shards: Managing Datastore Locality at Scale with Akkio — USENIX OSDI 2018](https://www.usenix.org/system/files/osdi18-annamalai.pdf) — Akkio architecture, μ-shards, Connection-Info (§5.2.3) and Direct (§5.2.4) production results.
- [Managing data store locality at scale with Akkio — Engineering at Meta](https://engineering.fb.com/2018/10/08/core-infra/akkio/) — DPS architecture, ZippyDB-backed metadata, capacity scoring.
- [Splitting Stateful Services across Continents at Instagram — InfoQ (LISA 2018, Sherry Xiao)](https://www.infoq.com/news/2018/11/instagram-across-continents/) — 5 US + 3 EU layout, 20 % regional headroom, why TAO does not use Akkio.
- [Solving Optimal Data Placement for Instagram's Global Scale, DataStax Accelerate 2019 — Dikang Gu](http://web.archive.org/web/20250808015115/https://www.datastax.com/resources/video/datastax-accelerate-2019-solving-optimal-data-placement-instagrams-global-scale) — operational view of Akkio integration.

### Context

- [Instagram: Making the Switch to Cassandra from Redis — Hacker News discussion](https://news.ycombinator.com/item?id=5845107) — Rick Branson's contemporaneous comments on the Redis-to-Cassandra decision.
- [Facebook to Buy Instagram (13 employees) for \$1 Billion — KQED](https://www.kqed.org/news/61601/facebook-to-buy-instagram-for-1-billion) — acquisition date and team size.
