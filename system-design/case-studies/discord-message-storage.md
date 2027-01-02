---
title: "Discord: From Billions to Trillions of Messages — A Three-Database Journey"
description: "How Discord evolved message storage from MongoDB to Cassandra to ScyllaDB across trillions of messages — solving JVM GC pauses, hot partitions, and tombstone storms with Rust data services and request coalescing."
date: 2026-06-30
lastVerified: 2027-01-02
tags: ["case-study", data, databases, "distributed-systems", migrations]
---
# Discord: From Billions to Trillions of Messages — A Three-Database Journey

How Discord evolved its message storage from a single MongoDB replica set to Cassandra to ScyllaDB over 8 years, building Rust-based data services and a custom "super-disk" storage architecture along the way — reducing cluster size from 177 to 72 nodes while dropping p99 historical-read latency from 40–125ms to 15ms.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Phase1["Phase 1: MongoDB (2015)"]
        Mongo["Single MongoDB\nreplica set\n(messages + everything else)"]
        Rails1["Python API monolith\n(+ Elixir gateway)"]
        Rails1 --> Mongo
    end

    subgraph Phase2["Phase 2: Cassandra (late 2015-2022)"]
        Rails2["Python API monolith"]
        Cass["cassandra-messages\n12 -> 177 nodes\nRF=3, quorum reads/writes"]
        Model["((channel_id, bucket),\nmessage_id DESC)\n10-day buckets"]
        Rails2 --> Cass
        Cass --- Model
    end

    subgraph Phase3["Phase 3: ScyllaDB + Rust data services (2022+)"]
        Rails3["Python API monolith"]
        DS["Rust data services\n(Tokio, gRPC,\nrequest coalescing,\nconsistent-hash routing)"]
        Scylla["scylladb-messages\n72 nodes, ~9 TB/node\nshard-per-core, no GC"]
        SuperDisk["Super-disk\nLocal SSD RAID0 +\nPersistent Disk write-mostly\nvia md RAID1"]
        Rails3 --> DS --> Scylla
        Scylla --- SuperDisk
    end

    Phase1 ==>|"~100M msgs in Nov 2015:\nindex exceeds RAM,\nlatency unpredictable"| Phase2
    Phase2 ==>|"trillions of msgs by 2022:\nJVM GC pauses, compaction\nbacklog, hot partitions"| Phase3
```

*Discord's message storage evolution across three phases, from a MongoDB replica set to a ScyllaDB cluster with Rust data services.*

## Three databases at a glance

Discord outgrew a database twice, and built a layer in front of the third to make it work:

| Phase                           | Trigger                                                                                                             | Solution                                                                                                               | Key Insight                                                                                                                                           |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **MongoDB** (2015)              | 100M messages; index exceeded RAM; latency became unpredictable                                                     | Migrate to Cassandra for linear scalability and predictable performance                                                | Plan for migration from day one — Discord's MongoDB schema was designed to port cleanly                                                               |
| **Cassandra** (late 2015–2022)  | Trillions of messages; JVM GC pauses, compaction backlogs, hot partitions caused cascading latency and on-call toil | Migrate to ScyllaDB (C++, no GC) with Rust data services for request coalescing                                        | The database alone isn't the bottleneck — the access pattern layer above it (data services) determines whether hot partitions cascade or get absorbed |
| **ScyllaDB + Rust** (2020–2022) | Needed lower latency, better workload isolation, and reduced operational burden                                     | ScyllaDB's shard-per-core model + custom Rust migrator (3.2M msgs/sec) + super-disk (Local SSD + Persistent Disk RAID) | Rewriting the migration tool in Rust cut the timeline from 3 months to 9 days — sometimes the bottleneck is the migration itself                      |

The part that travels best is not the choice of database. It is the data services layer between the application and the database, which coalesces identical reads so that a popular channel does not turn into thousands of duplicate queries.

## Context

### The System

Discord is a real-time communication platform handling text, voice, and video across millions of servers (communities). Every text message — whether in a 5-person group chat or a 1-million-member server — passes through the same message storage infrastructure.

| Metric                   | 2017     | Early 2022           | Post-Migration (2022) |
| ------------------------ | -------- | -------------------- | --------------------- |
| Messages stored          | Billions | Trillions            | Trillions             |
| Messages per day         | 120M+    | —                    | ~4B (Aug 2022)        |
| Cassandra/ScyllaDB nodes | 12       | 177                  | 72 (ScyllaDB)         |
| Storage per node         | ~1 TB    | ~4 TB                | ~9 TB                 |
| Replication factor       | 3        | 3                    | 3                     |

### The Access Pattern

Discord's message access pattern is what makes storage hard. Three distinct workload profiles coexist in the same cluster:

1. **Voice-heavy servers**: Under 1,000 messages per year. Tiny partitions, rarely read.
2. **Private text channels**: 100K–1M messages per year. Moderate write volume, infrequent reads.
3. **Large public servers**: Millions of messages per year. Heavy writes, frequent reads of recent messages, with occasional jumps to historical messages.

The critical property: the read/write ratio is approximately 50/50, and reads are extremely random — users jump to arbitrary points in a channel's history, scroll backward, search, and pin messages. This rules out write-optimized stores that sacrifice random read performance.

### The Architecture

Discord's message storage sits behind an API monolith (originally Python, with Elixir for real-time gateway features). Messages flow through WebSocket gateways for real-time delivery, but every message is also persisted to the message store for retrieval. The persistence path — the focus of this case study — evolved through three database systems between 2015 and 2022, chronicled in two Discord engineering blog posts: ["How Discord Stores Billions of Messages"](https://discord.com/blog/how-discord-stores-billions-of-messages) (Stanislav Vishnevskiy, January 2017) and ["How Discord Stores Trillions of Messages"](https://discord.com/blog/how-discord-stores-trillions-of-messages) (Bo Ingram, March 2023).

## Phase 1: MongoDB (2015)

### The Starting Point

When Discord launched in May 2015, the team intentionally chose a single MongoDB replica set for all data, including messages. The engineering philosophy was explicit: build quickly, but design the schema for portability.

Messages were indexed on a compound key of `(channel_id, created_at)`, and the entire application — user data, server metadata, messages — lived in one replica set.

### Where It Broke

By November 2015 — six months after launch — Discord had stored 100 million messages. At this point, the data and indexes could no longer fit in RAM. MongoDB's performance became unpredictable: random reads that previously completed in milliseconds now hit disk, and latencies spiked erratically.

The team had anticipated this. Discord CTO and co-founder Stanislav Vishnevskiy had explicitly designed against MongoDB sharding ("complicated to use and not known for stability") and kept the schema portable from day one. The question wasn't whether to migrate — it was where.

### Requirements for the Next Database

The team identified concrete requirements:

- **Linear scalability**: Adding nodes should increase capacity proportionally, without resharding
- **Automatic failover**: No manual intervention for node failures
- **Low maintenance**: A team of 4 backend engineers with no dedicated operations staff could not afford a high-touch database
- **Proven at scale**: Netflix and Apple ran Cassandra clusters with thousands of nodes
- **Predictable performance**: Target of sub-80ms at p95 for API responses
- **Open source**: Avoiding vendor lock-in

Cassandra met every requirement. The switch from MongoDB to Cassandra happened around the turn of 2016: the January 2017 post says it had been "just over a year" since Discord made it.

## Phase 2: Cassandra (late 2015–2022)

### Data Model Design

The Cassandra data model is the heart of Discord's storage story. Every design decision here had consequences that played out over the next 5 years.

#### Message IDs: Snowflake Format

Discord assigns each message a **Snowflake ID** — a 64-bit integer that encodes the creation timestamp, making IDs chronologically sortable. This is the same approach Twitter pioneered. Using Snowflake IDs as the clustering key instead of raw timestamps eliminates collision risk: two messages sent in the same millisecond get distinct IDs, whereas timestamps would collide.

#### Initial Schema: Unbounded Partitions

The first Cassandra schema used `(channel_id, message_id)` as the primary key — channel ID as the partition key, message ID as the clustering key with descending sort order:

```sql title="Initial Cassandra Schema"
CREATE TABLE messages (
  channel_id bigint,
  message_id bigint,
  author_id bigint,
  content text,
  -- ... additional columns
  PRIMARY KEY (channel_id, message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);
```

This meant every message in a channel lived in a single partition. For small servers, this was fine. For large public servers with millions of messages, partitions grew unboundedly.

#### The Problem: Partition Size

While importing existing messages, Discord saw Cassandra warn about partitions over 100 MB. Cassandra advertised support for 2 GB partitions, but large partitions put heavy garbage collection (GC) pressure on the JVM during compaction and cluster expansion. A channel with years of chat history would keep growing.

#### The Solution: Time-Based Bucketing

Discord introduced a **bucket** — a static 10-day time window — as part of the partition key:

```sql title="Bucketed Cassandra Schema" mark={3}
CREATE TABLE messages (
  channel_id bigint,
  bucket int,
  message_id bigint,
  author_id bigint,
  content text,
  PRIMARY KEY ((channel_id, bucket), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);
```

The bucket value is derived from the message timestamp relative to a `DISCORD_EPOCH` (January 1, 2015). Even the busiest Discord channels generate partitions well under 100 MB in a 10-day window.

**The trade-off**: Fetching 50 messages from an inactive channel might require querying multiple buckets sequentially — the query generates bucket ranges from the timestamp and scans them in reverse chronological order until it collects enough messages. For active channels (the common case), a single bucket query returns results immediately. Discord accepted this trade-off: the vast majority of reads hit recent messages in active channels.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph naive["Original: PRIMARY KEY (channel_id, message_id)"]
        direction TB
        chN["channel_id = 42\n(years of history)"] --> partN["Single partition\ngrows unbounded\n→ 100 MB+ → GC pressure"]
        partN --> nodeN["Replica set on 3 nodes\n(hot when channel popular)"]
    end

    subgraph bucketed["Bucketed: PRIMARY KEY ((channel_id, bucket), message_id)"]
        direction TB
        chB["channel_id = 42"]
        chB --> b0["bucket 0\ndays 0–9"]
        chB --> b1["bucket 1\ndays 10–19"]
        chB --> bN["bucket N\ncurrent window"]
        b0 --> n0["nodes A B C"]
        b1 --> n1["nodes D E F"]
        bN --> nN["nodes J K L"]
    end

    naive ==>|"add bucket\nto partition key"| bucketed

    query["Read path:\n1. derive bucket from now()\n2. scan latest bucket\n3. fall back to older buckets\n   only if 50 messages\n   not yet collected"]
    bucketed -.-> query
```

*Bucketing the partition key bounds partition size and lets independent buckets land on different nodes.*

### Production at 12 Nodes

By early 2017, Discord's Cassandra cluster ran on 12 nodes with a replication factor of 3, storing approximately 1 TB of compressed data per node. Write latency was sub-millisecond; read latency was under 5 milliseconds. A team of 4 backend engineers — with no dedicated DevOps staff at the time — managed the cluster, per the [2017 Discord post](https://discord.com/blog/how-discord-stores-billions-of-messages).

### Production Issues

#### Tombstone Accumulation

Cassandra does not delete data immediately. A delete operation writes a **tombstone** — a special marker indicating the row is deleted. Tombstones persist for a configurable period (`gc_grace_seconds`, defaulting to 10 days) to ensure deletions propagate across all replicas before the data is physically removed during compaction.

Discord's message schema had 16 columns, but the average message only populated 4 of them. Because Cassandra treats all writes as upserts, writing `null` values for unused columns generated tombstones — 12 unnecessary tombstones per message insert. At more than 100 million messages per day, this created enormous tombstone accumulation.

**The fix**: Only write non-null columns. This required changing the write path to construct sparse inserts rather than full-row upserts.

#### The Tombstone Cascade (About 6 Months After the Switch)

The most dramatic incident hit the Puzzles & Dragons Subreddit public Discord server. A channel with only 1 visible message took 20 seconds to load. Investigation revealed millions of tombstones from bulk API deletions — users or bots had deleted massive numbers of messages, and every deletion created a tombstone that Cassandra had to scan on reads.

The tombstones triggered continuous 10-second stop-the-world GC pauses on the nodes serving that partition. Because Discord used quorum consistency (reads require responses from 2 of 3 replicas), GC pauses on one node propagated latency to every query hitting those replicas.

**Solutions implemented**:

1. Reduced `gc_grace_seconds` from 10 days to 2 days (safe because nightly repairs ensured tombstone propagation)
2. Modified query code to track empty buckets and skip them on subsequent reads, avoiding full tombstone scans

#### Eventual Consistency Race Conditions

Cassandra's "last write wins" conflict resolution created a subtle bug. When a user edited a message while another user simultaneously deleted it, the edit (an upsert of the `content` column) would resurrect the row — but only with the primary key and the edited column. All other columns (including `author_id`) remained null, creating ghost rows.

**The fix**: On read, if a message row was missing the `author_id` column, Discord treated it as deleted and issued a cleanup delete.

### Scaling Pains (2020–2022)

As Discord grew from billions to trillions of messages and the cluster expanded from 12 to 177 nodes, three problems became chronic:

#### Hot Partitions

Large public servers, such as big gaming communities, generated disproportionate traffic on specific `(channel_id, bucket)` partitions. When thousands of users simultaneously read from the same channel, the nodes holding that partition's replicas became overloaded. With quorum consistency, all queries to those nodes — including queries for unrelated channels that happened to hash to the same nodes — suffered latency spikes.

#### Compaction Backlog

Cassandra compacts SSTables in the background to merge data and remove tombstones, improving read performance. When compaction fell behind — common under sustained write load — reads had to scan more SSTables per query, increasing latency and disk I/O. This created a cascading effect: higher latency increased queue depth, which increased node load, which further delayed compaction.

The team developed a manual procedure called the **"gossip dance"**: take a node out of rotation to let it compact without serving traffic, bring it back to receive hinted handoff data from peers, and repeat until the compaction backlog cleared. This was time-consuming and required operator intervention.

#### JVM Garbage Collection

The most persistent operational burden was the JVM's garbage collector. Discord spent significant time tuning GC settings and heap sizes. Despite tuning, GC pauses caused latency spikes ranging from brief hiccups to multi-second stop-the-world pauses severe enough to require manual node reboots. These events were frequent enough to be a major source of on-call toil.

The cluster had become, in the team's words, a "high-toil system" — requiring constant babysitting to maintain acceptable performance.

## Why ScyllaDB

By 2020 Discord had moved every database except the message store to ScyllaDB, a Cassandra-compatible database written in C++. The case for moving the last and largest cluster:

- **No garbage collector.** The GC pauses that drove much of the on-call work cannot be tuned away on the JVM.
- **Shard-per-core execution**, which isolates a busy partition from work on other cores (details below).
- **CQL compatibility**, so the schema and queries carried over.
- **Existing operating experience** from Discord's other ScyllaDB clusters, and faster repairs.

One gap had to close first. ScyllaDB's reverse queries (reading against the table's clustering order, such as messages in ascending order) were too slow for Discord's needs. ScyllaDB prioritised the fix before the migration.

Discord did not publish a comparison of alternatives, so this is analysis. More Cassandra tuning carried no migration risk but could not remove GC pauses. Splitting the cluster would have shrunk the blast radius of a hot partition and shortened compaction, at the price of routing logic and more clusters to run, and each would still have had a garbage collector and hot partitions of its own.

## Implementation

### Architecture: Rust Data Services

Before migrating the database, Discord built an entirely new layer between the API monolith and the database: **data services**, written in Rust using the Tokio async runtime.

#### Why an Intermediate Layer?

The API monolith connected directly to Cassandra. Every user request that loaded messages generated a database query. When a popular channel was active, thousands of concurrent users might request the same messages simultaneously — each triggering an independent database read. This amplified hot partition pressure: the database didn't just handle one read for a popular channel, it handled thousands of identical reads.

Data services solved this with two mechanisms:

**1. Request Coalescing**

When the first request for a given piece of data (the same row) arrives at the data service, it spawns a worker task that executes the database query. Any subsequent requests for the same data that arrive while the worker is in-flight subscribe to the worker's result instead of issuing duplicate queries. When the database responds, all subscribers receive the result from that single query.

This transforms N concurrent reads for the same channel into 1 database query, dramatically reducing load on hot partitions.

**2. Consistent Hash Routing**

Each request to the data service includes a routing key (the `channel_id`). The system uses consistent hashing to route all requests for the same channel to the same data service instance. This concentrates coalescing opportunities — if requests for the same channel were spread across multiple instances, each instance would issue its own database query.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as Users A,B,C
    participant DS as Data Service
    participant DB as ScyllaDB

    U->>DS: 3 GETs\nchannel=42 (hash → same DS)
    Note over DS: First req spawns worker.\nB and C subscribe to it.
    DS->>DB: SELECT messages\n(channel_id=42, bucket=N)
    DB-->>DS: rows
    DS-->>U: fan-out same result\nto all 3 subscribers

    Note over DS,DB: 3 reads → 1 DB query
```

*Consistent-hash routing concentrates traffic for one channel on one data service instance, where coalescing collapses N concurrent identical reads into one DB query.*

#### Design Constraints

Data services are intentionally thin:

- Roughly one gRPC endpoint per database query
- No business logic — pure data access
- Stateless except for in-flight request tracking
- Written in Rust for predictable latency (no GC) and safe concurrency (ownership model prevents data races in the coalescing logic)

### ScyllaDB's Shard-Per-Core Architecture

ScyllaDB's key architectural difference from Cassandra is its **shard-per-core** model. Each CPU core is assigned a subset of the data and processes requests for that data independently, with its own memory allocator and I/O scheduler. There is no shared mutable state between cores, eliminating the locks and coordination overhead that cause contention in multi-threaded JVM applications.

For Discord, this meant a hot partition on one core did not degrade performance for queries served by other cores on the same node — a fundamental improvement over Cassandra, where GC pauses and lock contention affected the entire JVM process. It is isolation, not immunity: Discord's own post notes that hot partitions "can still be a thing in ScyllaDB", which is why the data services layer still matters.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph cass["Cassandra node — one JVM, all cores share state"]
        direction TB
        cores1["cores 0..N"]
        heap["Shared JVM heap\nmemtables, key cache,\noff-heap maps"]
        gc["Stop-the-world GC\nblocks every core"]
        cores1 --> heap --> gc
        gc -. "hot partition or\nGC pause degrades\nALL queries on this node" .-> cores1
    end

    subgraph scylla["ScyllaDB node — Seastar, shard-per-core, shared-nothing"]
        direction TB
        s0["core 0\nshard 0"] --> m0["dedicated\nmemtable + cache\n+ SSTables"]
        s1["core 1\nshard 1"] --> m1["dedicated\nmemtable + cache\n+ SSTables"]
        sN["core N\nshard N"] --> mN["dedicated\nmemtable + cache\n+ SSTables"]
        msg["explicit message passing\nfor cross-shard work\n(no shared mutable state,\nno GC)"]
        s0 -.- msg
        s1 -.- msg
        sN -.- msg
    end

    cass ==>|"migrate"| scylla
```

*Why ScyllaDB's shard-per-core architecture isolates hot partitions: each core has dedicated memory and storage, so workload pressure on one shard does not propagate.*

### Super-Disk: Hybrid Storage on GCP

Discord runs on Google Cloud Platform (GCP). Standard Persistent Disks deliver roughly 1–2 ms latency per I/O operation — adequate for many workloads, but insufficient for database clusters that were serving around 2 million requests per second. Local SSDs offer ~0.5 ms latency but are ephemeral: if any Local SSD fails GCP migrates the host and all Local SSD data on that host is gone.

Discord engineered a **super-disk** configuration combining both, leveraging the Linux kernel's `md` software RAID:

1. **RAID0** across multiple Local SSDs (375 GB each, NVMe on GCP) for aggregated capacity and parallel read throughput
2. **RAID1** (mirror) between the RAID0 array and a Persistent Disk, with the Persistent Disk marked `write-mostly` so the kernel excludes it from normal read balancing and only reads from it when there is no other option (for example, a bad sector or failed device on the fast leg)

This gives reads the latency of Local SSDs while writes still propagate to the Persistent Disk for durability and snapshot capability. If Local SSD data is lost during a host migration, the node rebuilds the RAID0 leg from the Persistent Disk mirror and ScyllaDB's cluster-level replication.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    db["ScyllaDB process\n(reads + writes)"]
    db --> md1["md RAID1 (mirror)\nread-balancing skipped\nfor write-mostly leg"]

    md1 -->|"reads served from\nfast leg (low latency)"| md0["md RAID0 stripe\n(aggregate capacity\n+ parallel I/O)"]
    md1 -.->|"writes mirrored\nto both legs\n(write-through)"| pd["GCP Persistent Disk\n(write-mostly,\n~1–2 ms latency,\nsnapshottable)"]

    md0 --> ssd0[("Local SSD #0\n375 GB NVMe")]
    md0 --> ssd1[("Local SSD #1\n375 GB NVMe")]
    md0 --> ssdN[("Local SSD #N\n375 GB NVMe")]

    note["On host migration\n(any Local SSD failure):\nGCP replaces the host;\nrebuild RAID0 from PD mirror\n+ ScyllaDB replication"]
    pd -.-> note
    md0 -.-> note
```

*Super-disk: a RAID0 stripe of Local SSDs gives near-NVMe read latency; a write-mostly Persistent Disk mirror via RAID1 supplies durability and snapshots.*

**Impact**: Discord reported that the database stopped queueing disk operations at peak load, eliminating the cascading I/O backlog they had seen on Persistent-Disk-only nodes — without sacrificing the snapshotting and replication properties that depend on the Persistent Disk leg.

### Migration Strategy

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    api["API monolith"]
    ds["Rust data services\n(coalescing + routing)"]

    subgraph cass_side["Cassandra (legacy primary)"]
        cass["cassandra-messages\n177 nodes"]
    end

    subgraph scylla_side["ScyllaDB (new primary)"]
        scylla["scylladb-messages\n72 nodes on super-disk"]
    end

    mig["Rust migrator\n(token range scan,\nSQLite checkpoints,\nfirehose inserts)"]

    api --> ds
    ds ==>|"dual-write\nnew messages"| cass
    ds ==>|"dual-write\nnew messages"| scylla

    ds -->|"reads (initially\nprimary path)"| cass
    ds -.->|"shadow / mirrored\nreads for validation"| scylla

    cass -->|"backfill\nhistorical token\nranges"| mig
    mig -->|"firehose insert\nup to 3.2M msgs/sec"| scylla

    cutover["Cutover (May 2022):\nScyllaDB becomes\nthe primary"]
    scylla -.-> cutover
```

*Dual-write topology during the Cassandra to ScyllaDB migration. The data services layer makes the database swap transparent to the API monolith.*

#### Phase 1: Dual Writes (New Data)

Discord's first plan was time-based: pick a cutover timestamp, write all newer messages to both Cassandra and ScyllaDB, start using ScyllaDB for the newer data, and migrate history behind it. The team began dual-writing while provisioning the Spark migrator. Once the Rust migrator (below) brought the estimate down to days, they dropped the time-based approach in favor of switching everything over at once.

#### Phase 2: Historical Migration (The Bottleneck)

The initial plan used **ScyllaDB's Spark migrator** (`scylla-migrator`) to read token ranges from Cassandra and write them to ScyllaDB. After tuning, the estimated timeline was **3 months**.

The team rejected this timeline and extended their existing Rust data services library into a purpose-built migrator. The Rust migrator:

- Read token ranges directly from Cassandra using their existing driver
- Checkpointed progress via SQLite (enabling restarts without re-scanning)
- "Firehosed" rows into ScyllaDB with high-throughput concurrent inserts
- Achieved **up to 3.2 million messages per second** migration throughput

Estimated timeline with the Rust migrator: **9 days**. Discord says they extended their data service library to do this in an afternoon; the existing library presumably supplied most of the heavy lifting.

#### Challenge: Tombstone Compaction

The migration appeared stuck at 99.9999% complete: the last few token ranges contained gigantic tombstone ranges in Cassandra — accumulated over years and never compacted away — that timed out the migrator's reads. The team manually triggered compaction on the offending token range, and the backfill completed seconds later (per Bo Ingram's [account](https://discord.com/blog/how-discord-stores-trillions-of-messages)).

#### Phase 3: Validation

Discord mirrored a small percentage of live read traffic to both databases simultaneously and compared responses; discrepancies were logged and investigated. The Bo Ingram blog post calls this an "automated data validation" step before flipping the primary.

#### Cutover

In **May 2022**, Discord switched the messages database over, making ScyllaDB the primary.

## Outcome

### Metrics Comparison

| Metric                  | Cassandra (Early 2022)          | ScyllaDB (Post-Migration) | Change                  |
| ----------------------- | ------------------------------- | ------------------------- | ----------------------- |
| Cluster nodes           | 177                             | 72                        | **59% reduction**       |
| Storage per node        | ~4 TB                           | ~9 TB                     | 2.25x density           |
| Historical reads p99    | 40–125 ms                       | 15 ms                     | **~3–8x improvement**   |
| Message inserts p99     | 5–70 ms                         | 5 ms (stable)             | **Eliminated variance** |
| GC-related incidents    | Frequent (major on-call burden) | None (no GC)              | **Eliminated**          |
| Compaction intervention | Regular ("gossip dance")        | No node juggling reported | **Eliminated**          |

### Operational Impact

The most significant outcome was not the latency improvement — it was the elimination of operational toil. After the migration:

- No weekend firefights related to the message database
- No manual compaction procedures
- No GC tuning cycles
- The on-call burden for the persistence team dropped dramatically

### World Cup Validation

In December 2022, the FIFA World Cup Final generated massive concurrent traffic on Discord. Discord's message-send graph showed 9 distinct traffic spikes correlating with match events (goals, halftime, penalty shootout). The system handled every spike without degradation — demonstrating the stability the team had been unable to achieve with Cassandra.

### Timeline

| Milestone                                  | Date          |
| ------------------------------------------ | ------------- |
| Discord launches on MongoDB                | May 2015      |
| MongoDB hits 100M messages, scaling limits | November 2015 |
| Switch from MongoDB to Cassandra           | Late 2015     |
| First blog post (12 Cassandra nodes)       | January 2017  |
| All other databases moved to ScyllaDB      | By 2020       |
| Super-disk architecture deployed           | 2022          |
| Rust data services layer built             | 2021–2022     |
| ScyllaDB migration for messages begins     | Early 2022    |
| Primary read path switched to ScyllaDB     | May 2022      |
| World Cup Final validation                 | December 2022 |
| Second blog post (72 ScyllaDB nodes)       | March 2023    |

## Lessons Learned

### The access-pattern layer matters as much as the database

Thousands of users reading the same channel at once will stress any partitioned store. Request coalescing with consistent hash routing reduced the spikes that reached the database. The mechanism is small: deduplicate in-flight requests by key and fan the result out. It is worth considering when latency spikes follow the popularity of specific content rather than overall load, the database shows the same query repeating within short windows, and adding replicas does not bring hot-spot latency down in proportion.

### Garbage collection was a constraint, not a setting

Discord spent a long time tuning JVM GC and still had pauses bad enough to need manual reboots. Moving to a database without a collector removed that class of problem. If GC tuning on a JVM datastore eats a steady share of engineering time, if outliers rather than sustained load break your latency targets, or if each tuning change helps one workload and hurts another, compare that cost with the cost of migrating.

### Question the migration estimate

A three-month Spark estimate had pushed Discord towards a complicated time-based cutover. A purpose-built migrator, extended from the data service library in an afternoon, brought the estimate to nine days and made a single switch practical. Shorter migrations mean less time running two systems, less room for them to diverge and an easier way back.

### Put the abstraction in before you swap what is behind it

The data services layer existed before the move, so the API did not care which database answered. Their experience with ScyllaDB also came first, from smaller clusters, and the largest one went last.

### Keep the schema portable

Discord kept its MongoDB schema easy to move from the start, and CQL compatibility meant the second move needed no redesign. The more a core data model leans on features unique to one store (MongoDB update operators, Cassandra counters, PostgreSQL JSONB operators), the more a move costs.

## A checklist for your own system

- [ ] How much of your p99 latency is GC pauses, and how much is query execution?
- [ ] Do hot partitions slow down unrelated queries on the same nodes?
- [ ] How many reads are identical to one already in flight? Log duplicates before building a coalescing layer.
- [ ] Is a migration estimate the only thing blocking a database change? Prototype the migrator and measure.

## References

- [How Discord Stores Billions of Messages](https://discord.com/blog/how-discord-stores-billions-of-messages) — Stanislav Vishnevskiy, Discord Blog, January 2017
- [How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages) — Bo Ingram, Discord Blog, March 2023
- [How Discord Supercharges Network Disks for Extreme Low Latency](https://discord.com/blog/how-discord-supercharges-network-disks-for-extreme-low-latency) — Glen Oakley, Discord Blog, August 2022
- [How Discord Migrated Trillions of Messages from Cassandra to ScyllaDB](https://www.scylladb.com/tech-talk/how-discord-migrated-trillions-of-messages-from-cassandra-to-scylladb/) — Bo Ingram, ScyllaDB Summit 2023
- [ScyllaDB Shard-per-Core Architecture](https://www.scylladb.com/product/technology/shard-per-core-architecture/) — ScyllaDB Documentation
- [Discord Migrates Trillions of Messages from Cassandra to ScyllaDB](https://www.infoq.com/news/2023/06/discord-cassandra-scylladb/) — InfoQ, June 2023
