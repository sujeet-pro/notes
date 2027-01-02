---
title: "LinkedIn and the Birth of Apache Kafka: Solving the O(N²) Data Integration Problem"
description: "How LinkedIn's O(N squared) data pipeline problem led to the creation of Apache Kafka — a distributed commit log that replaced fragile point-to-point integrations with a unified, scalable data bus."
date: 2026-10-26
lastVerified: 2027-01-02
tags: ["case-study", architecture, "system-design", "distributed-systems", "data-engineering"]
---

# LinkedIn and the Birth of Apache Kafka: Solving the O(N²) Data Integration Problem

By 2010, LinkedIn's data plumbing was failing: every new data source meant another bespoke pipeline to every downstream system, and the wiring grew with the *square* of the system count. Activity data moved as XML files through a batch pipeline that served only the warehouse and Hadoop, and despite significant engineering effort, [data coverage in Hadoop was still very low](https://www.linkedin.com/blog/engineering/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying). In traditional JMS-style messaging each message required a full TCP/IP roundtrip — [not feasible for the throughput requirements of log-style traffic](https://notes.stephenholiday.com/Kafka.pdf). Jay Kreps, Neha Narkhede, and Jun Rao built Kafka to collapse this complexity: a distributed commit log that decouples producers from consumers, turning N×M point-to-point integrations into N+M attachments to a shared bus. This note covers the problem, the design decisions, how LinkedIn ran it, and what has changed since.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Before["Before: O(N x M) point-to-point pipelines"]
        direction LR
        subgraph BSrc["Sources"]
            BS1[App events]
            BS2[Oracle OLTP]
            BS3[Server logs]
            BS4[Search clicks]
        end
        subgraph BSink["Sinks"]
            BD1[Hadoop]
            BD2[Data warehouse]
            BD3[Search index]
            BD4[Monitoring]
        end
        BS1 --> BD1
        BS1 --> BD2
        BS1 --> BD3
        BS1 --> BD4
        BS2 --> BD1
        BS2 --> BD2
        BS2 --> BD3
        BS3 --> BD1
        BS3 --> BD4
        BS4 --> BD1
        BS4 --> BD3
    end

    subgraph After["After: O(N + M) attachments to a shared log"]
        direction LR
        subgraph ASrc["Sources"]
            AS1[App events]
            AS2[Oracle OLTP]
            AS3[Server logs]
            AS4[Search clicks]
        end
        K[("Kafka<br/>shared log")]
        subgraph ASink["Sinks"]
            AD1[Hadoop]
            AD2[Data warehouse]
            AD3[Search index]
            AD4[Monitoring]
        end
        AS1 --> K
        AS2 --> K
        AS3 --> K
        AS4 --> K
        K --> AD1
        K --> AD2
        K --> AD3
        K --> AD4
    end
```

*Before and after. With N sources and M sinks, point-to-point wiring needs up to N×M pipelines; a shared log needs N+M attachments. When every system is both a source and a sink, N×M is the O(N²) of the title.*

## The design in one page

Kafka is a distributed commit log used as a shared data bus. Producers append without knowing who reads; consumers read at their own pace without affecting producers. It provides ordering within a partition, durability through disk and replication, scale through partitioning, and decoupling through pull.

| Decision                        | Why                                                          | Trade-off                                        |
| ------------------------------- | ------------------------------------------------------------ | ------------------------------------------------ |
| **Log-based storage**           | Sequential disk I/O is far faster than random I/O            | Keeping only the latest value needs compaction   |
| **Pull-based consumers**        | The consumer sets the pace, so a slow one is not overwhelmed | The consumer has to poll                         |
| **Partitioned topics**          | Work spreads across brokers and consumers                    | A group's parallelism is capped by partitions    |
| **Stateless brokers**           | Little per-consumer state to keep or fail over               | Consumers must manage their offsets              |
| **Leader-follower replication** | f+1 replicas tolerate f failures (quorums need 2f+1)         | Assumes a low-latency network between replicas   |

Volume at LinkedIn grew by a factor of about 7,000 in eight years:

| Date     | Messages per day | Growth   | Source                                                                                                                        |
| -------- | ---------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Jul 2011 | 1 billion        | Baseline | [LinkedIn Engineering](https://engineering.linkedin.com/apache-kafka/how-we_re-improving-and-advancing-kafka-linkedin)        |
| 2012     | 20 billion       | 20×      | [LinkedIn Engineering](https://engineering.linkedin.com/apache-kafka/how-we_re-improving-and-advancing-kafka-linkedin)        |
| Jul 2013 | 200 billion      | 200×     | [LinkedIn Engineering](https://engineering.linkedin.com/apache-kafka/how-we_re-improving-and-advancing-kafka-linkedin)        |
| Sep 2015 | 1.1 trillion     | 1,100×   | [Confluent / LinkedIn](https://www.confluent.io/blog/apache-kafka-hits-1-1-trillion-messages-per-day-joins-the-4-comma-club/) |
| Oct 2019 | 7 trillion       | 7,000×   | [LinkedIn Engineering](https://www.linkedin.com/blog/engineering/open-source/apache-kafka-trillion-messages)                  |

## Context

### The system

In 2010, LinkedIn's data infrastructure consisted of multiple specialized systems:

| Component          | Purpose                                                 | Scale               |
| ------------------ | ------------------------------------------------------- | ------------------- |
| **Oracle**         | Transactional data (profiles, connections)              | Primary OLTP        |
| **Hadoop**         | Batch analytics and batch-computed product features     | Incomplete coverage |
| **Voldemort**      | Key-value store (also built at LinkedIn)                | Serving tier        |
| **Azkaban**        | Workflow orchestration                                  | ETL scheduling      |
| **Data Warehouse** | Business analytics                                      | Offline queries     |

The team needed to track activity events: page views, search queries, ad impressions, profile views, connection requests, and content interactions. These events fed both offline analytics (Hadoop, data warehouse) and emerging real-time use cases (monitoring, personalization, fraud detection).

### The trigger

Between 2008 and 2010 the pipelines stopped keeping up.

**Batch files**: Applications posted small batches of XML to an HTTP logging service; the files were copied to ETL servers, parsed, and loaded into the warehouse and Hadoop ([Goodhope et al., 2012](http://sites.computer.org/debull/a12june/pipeline.pdf)). It was batch-only, fed a single destination, and broke when event schemas changed. Pulling data out of Oracle quickly was, in Kreps' words, ["something of a dark art"](https://www.linkedin.com/blog/engineering/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying).

**Integration work multiplied**: each new source needed custom pipelines to its consumers, and each new consumer needed to be wired to its sources.

> "Third, we still had very low data coverage. That is, if you looked at the overall percentage of the data LinkedIn had that was available in Hadoop, it was still very incomplete."
> — Jay Kreps, ["The Log"](https://www.linkedin.com/blog/engineering/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying) (2013)

**No real-time path**: Real-time use cases needed data with [delays of no more than a few seconds](https://notes.stephenholiday.com/Kafka.pdf). The batch-oriented infrastructure delivered it hours later.

### Constraints

| Constraint               | Impact                                                        |
| ------------------------ | ------------------------------------------------------------- |
| **Throughput**           | By 2012: 10B+ writes/day, ~172,000 msg/sec in the peak hour   |
| **Latency**              | Batch was hours; needed seconds                               |
| **Consumer variety**     | Hadoop (batch), real-time search, monitoring—different speeds |
| **Operational overhead** | No budget for per-consumer custom infrastructure              |
| **Fault tolerance**      | Multi-datacenter replication required                         |

## Why existing tools did not fit

The root problem was that there was no common abstraction for data in motion. Every flow had its own serialization format, transport, error handling, backpressure behaviour and monitoring, so fixing pipelines one at a time never converged.

**Traditional message brokers** (ActiveMQ, RabbitMQ and other JMS-style systems):

| Issue                          | Impact                                                                 |
| ------------------------------ | ---------------------------------------------------------------------- |
| Full TCP round trip per message | [No producer-side batching](https://notes.stephenholiday.com/Kafka.pdf); per-message overhead caps throughput far below what logs need |
| Weak distributed support       | No native partitioning of a topic across machines                      |
| Memory-buffered queues         | A performance cliff when consumers fall behind and queues spill        |
| Acknowledgement per message    | CPU and I/O costs grow with message count, not bytes                   |

**Log aggregators** (Facebook Scribe and similar):

| Issue                   | Impact                                                  |
| ----------------------- | ------------------------------------------------------- |
| Push-based              | Consumers cannot set their own pace                     |
| Built for batch loading | Aimed at Hadoop and the warehouse, not live consumers   |
| Leaky implementation    | Details such as per-minute files exposed to consumers   |

## Options

> [!NOTE]
> This comparison is an editorial reconstruction. The documented part is the ActiveMQ prototype.

- **Fix each pipeline.** No new infrastructure and incremental progress, but the effort still grows with N×M and every new system still needs its own integrations.
- **Route everything through one database** (Oracle or Hadoop). One integration point and a familiar operating model, but databases are built to manage state and answer queries, not to move high-volume streams, and getting data out of Oracle quickly was already hard.
- **Adopt an off-the-shelf broker.** Mature and JMS-compatible. The team [prototyped ActiveMQ under full production load](http://sites.computer.org/debull/a12june/pipeline.pdf): it handled several thousand messages per second in real-time tests, but degraded badly once backlogs spilled out of memory, and brokers hung, leaked connections or ran out of memory, sometimes blocking web servers. Their analysis showed that even a subset of activity data would have needed several hundred servers.
- **Build a distributed commit log** (chosen). Designed for high-throughput ingestion, durable retention, many independent consumers and horizontal scale. The price was real engineering investment, a new system to learn to operate, and the risk nobody would use it.

| Factor             | ActiveMQ              | Scribe         | New system (Kafka)    |
| ------------------ | --------------------- | -------------- | --------------------- |
| Throughput         | Low (per-message)     | High (batched) | High (batched)        |
| Real-time          | Yes                   | No             | Yes                   |
| Multiple consumers | Limited               | Limited        | Native                |
| Horizontal scale   | Manual                | Yes            | Partitioning built in |

## Architecture

Before Kafka, three separate paths carried data, each built for one job:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    App["Applications"] -->|"XML over HTTP"| Log["Logging service"] -->|"files"| ETL["ETL servers"] --> DW["Warehouse and Hadoop"]
    App -->|"JMX scraping"| Mon["Monitoring (Zenoss)"]
    DB["Databases"] -->|"Databus (CDC)"| Serve["Search index, social graph"]
```

After, producers and consumers meet at the log:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Producers
        App[App Servers]
        DB[Database CDC]
        Log[Log Collectors]
    end

    subgraph Kafka["Kafka Cluster"]
        T1[Topic: activity-events]
        T2[Topic: db-changes]
        T3[Topic: logs]
    end

    subgraph Consumers
        Hadoop[Hadoop]
        RT[Real-time Processing]
        Search[Search Indexing]
        Mon[Monitoring]
    end

    App --> T1
    DB --> T2
    Log --> T3

    T1 --> Hadoop
    T1 --> RT
    T2 --> Search
    T2 --> Hadoop
    T3 --> Mon
    T3 --> Hadoop
```

*Kafka architecture: producers publish to topics, consumers subscribe independently. Each consumer maintains its own offset.*

## Core design decisions

### Log-based storage

**The insight**: Sequential disk I/O is fast—comparable to network I/O. The [Kafka design documentation](https://kafka.apache.org/41/design/design/) cites about 600 MB/s for linear writes against about 100 KB/s for random writes on a six-disk 7200 rpm array, a gap of over 6,000×. A commit log (append-only writes, sequential reads) exploits this asymmetry.

**Implementation**:

- Messages appended to segment files in offset order
- Segment files immutable after closing (simplifies replication, caching)
- OS page cache handles read caching (no application-level cache needed)
- Linear reads can prefetch efficiently

**Lean I/O path** ([NetDB paper, 2011](https://notes.stephenholiday.com/Kafka.pdf)). A partition is a logical log stored as segment files of roughly 1 GB; the broker only ever appends to the last one. Kafka keeps no message cache of its own and relies on the file system page cache, which avoids buffering everything twice, keeps the cache warm across broker restarts and leaves little for the JVM's garbage collector to do. Sending data to a consumer uses `sendfile`, which moves bytes from the file to the socket and, compared with reading into the application and writing back out, saves two of the four copies and one of the two system calls.

Messages have no separate ID and no index from ID to location: a message is addressed by its offset. In the 2011 design that offset was a byte position; later versions number records sequentially. A CRC on every message catches corruption, both on disk during recovery and across the network.

**Benchmark result (2014)**: [821,557 records/sec](https://engineering.linkedin.com/kafka/benchmarking-apache-kafka-2-million-writes-second-three-cheap-machines) (≈78 MB/sec) from a single producer thread on commodity hardware, no replication, 100-byte records. Adding 3× asynchronous replication and three concurrent producers pushed the same cluster past 2 million writes/sec.

**Trade-off**: Log-based storage requires periodic compaction for key-based workloads. Kafka added log compaction in 0.8.1 to retain only the latest value per key.

The other consequence of "log as the storage primitive" is that *position* — not message identity — is how consumers track progress. Each topic partition is a single append-only sequence; every consumer group records its own offset into that sequence and can move forward, backward, or sideways independently of the producers and of the other consumers.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    P[Producer] -- append --> Log

    subgraph Log["Topic partition (append-only log)"]
        direction LR
        R0["offset 0"] --> R1["offset 1"] --> R2["offset 2"] --> R3["offset 3"] --> R4["offset 4"] --> Tail["..."]
    end

    Log --> CA["Group A: real-time alerts\nposition 4"]
    Log --> CB["Group B: stream processor\nposition 2"]
    Log --> CC["Group C: Hadoop batch\nposition 0"]

```

*A topic partition is an append-only log. Each consumer group tracks its own offset, so heterogeneous consumers can read the same records at completely different positions without affecting the producer or one another.*

### Pull-based consumers

**The insight**: Push-based systems must choose between overwhelming slow consumers or implementing complex per-consumer flow control. Pull lets consumers control their own pace.

**Implementation**:

- Consumers issue fetch requests specifying topic, partition, and offset
- Broker returns available messages up to configured batch size
- Consumer commits offsets after processing (at-least-once) or before (at-most-once)

**What this buys**:

| Benefit                      | Explanation                                        |
| ---------------------------- | -------------------------------------------------- |
| **Batching efficiency**      | Consumer fetches many messages per request         |
| **Consumer-controlled pace** | Slow consumers don't affect producers              |
| **Catch-up capability**      | Lagging consumer can catch up without backpressure |
| **Replay**                   | Consumer can re-read from any offset               |

**Trade-off**: Pull adds latency (consumer must poll). Kafka mitigates with long-polling: a consumer request blocks until data is available or a timeout expires. The 2014 LinkedIn benchmark measured [end-to-end latency at ≈2 ms median and ≈3 ms p99](https://engineering.linkedin.com/kafka/benchmarking-apache-kafka-2-million-writes-second-three-cheap-machines) for a producer/broker/consumer round trip on a same-rack cluster.

### Partitioned topics

**The insight**: A single log can't scale beyond one broker's capacity. Partitioning distributes data across brokers while maintaining order within each partition.

**Implementation**:

- Topic divided into N partitions
- Producer chooses partition (hash of key, round-robin, or custom)
- Each partition is an independent, ordered log
- Consumer group assigns partitions to consumers

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Prod[Producer] -- "partition = hash(key) mod N" --> Router{{Partitioner}}

    subgraph Topic["Topic: user-events (3 partitions)"]
        direction TB
        P0["Partition 0<br/>append-only log"]
        P1["Partition 1<br/>append-only log"]
        P2["Partition 2<br/>append-only log"]
    end

    Router --> P0
    Router --> P1
    Router --> P2

    subgraph CG["Consumer group A (2 members)"]
        direction TB
        C0["Consumer 0<br/>owns P0 and P1"]
        C1["Consumer 1<br/>owns P2"]
    end

    P0 --> C0
    P1 --> C0
    P2 --> C1
```

*Partitioning enables parallelism. Consumer group distributes partitions across members. Messages with the same key always go to the same partition, preserving per-key ordering.*

**Trade-off**: Consumer parallelism is bounded by partition count. A topic with 10 partitions can have at most 10 consumers in a group processing in parallel. Choose partition count based on expected peak parallelism. Since Kafka 4.2 (February 2026), [share groups](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/) are a production-ready alternative for queue-style workloads that need more consumers than partitions, at the cost of per-partition ordering.

### Stateless brokers

**The insight**: Tracking consumer offsets in brokers adds complexity and coupling. If brokers are stateless (from a consumer perspective), failover is simpler.

**Implementation**:

- Brokers do not track what each consumer has processed (since 0.8.2 they can store committed offsets, but the consumer still chooses its position)
- Consumers track their own offsets (originally in ZooKeeper, later in Kafka itself)
- Broker failure doesn't lose consumer progress

Retention follows from this. A broker does not know when every consumer has read a message, so it deletes by age instead (typically 7 days in the [2011 paper](https://notes.stephenholiday.com/Kafka.pdf)). That also lets a consumer rewind and reprocess, which a traditional queue cannot offer. The 2011 design had no master for consumers either: members of a group watched ZooKeeper and rebalanced partition ownership among themselves.

**Trade-off**: Consumers must commit offsets explicitly. Failure between processing and commit can cause reprocessing (at-least-once semantics). Exactly-once requires additional coordination (added in Kafka 0.11 with idempotent producers and transactions).

### Leader-follower replication

**The insight**: Quorum-based replication (like Paxos/Raft) requires 2f+1 replicas to tolerate f failures. Leader-follower only requires f+1 replicas—half the hardware cost.

The first releases did not replicate at all: a broker that went down took its unconsumed messages offline, and lost them if its disks were damaged.

**Implementation** (added in [Kafka 0.8.0, December 2013](https://lists.apache.org/thread/mzbgy2f5ywnq9ov5d1xgtpfx0d5vnfv8); design write-up by Jun Rao published [in February 2013](http://web.archive.org/web/20260612112945/https://engineering.linkedin.com/kafka/intra-cluster-replication-apache-kafka)):

- Each partition has one leader and N-1 followers.
- Producers write only to the leader; followers fetch from the leader on the same protocol consumers use.
- The In-Sync Replica (ISR) set tracks followers within `replica.lag.time.max.ms` of the leader.
- A record is "committed" when every replica in the ISR has appended it; only committed records are exposed to consumers (the high-watermark).
- Leader failure triggers controller-driven leader election from the ISR. Out-of-sync replicas are not elected unless `unclean.leader.election.enable=true`.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant P as Producer
    participant L as Leader (broker A)
    participant F1 as Follower (broker B, in ISR)
    participant F2 as Follower (broker C, in ISR)

    P->>L: produce(key, value), acks=all
    L->>L: append to local log at offset N
    par Followers fetch
        F1->>L: fetch(offset = N)
        L-->>F1: records from N
        F1->>F1: append to local log (page cache)
        F1->>L: fetch(offset = N+1) — implicit ack of N
    and
        F2->>L: fetch(offset = N)
        L-->>F2: records from N
        F2->>F2: append to local log (page cache)
        F2->>L: fetch(offset = N+1) — implicit ack of N
    end
    L->>L: advance high-watermark to N once all ISR replicate
    L-->>P: ack (offset = N committed)

    Note over L,F2: If a follower lags beyond replica.lag.time.max.ms,<br/>leader removes it from the ISR set.<br/>If the leader fails, controller elects a new leader<br/>from the surviving ISR — never from out-of-sync replicas<br/>(unless unclean.leader.election.enable = true).
```

*Followers fetch from the leader with the same protocol consumers use. The high-watermark advances only once every in-sync replica has the record.*

**The edge case that loses data**: "all in-sync replicas" can mean just the leader. If followers have dropped out of the ISR, `acks=all` still succeeds with one copy, and losing that broker loses the record. The [`min.insync.replicas`](https://kafka.apache.org/41/design/design/) topic setting makes the broker reject such writes instead, trading availability for durability. Unclean leader election is the same trade in the other direction: it restores availability by accepting an out-of-sync replica, and any records it never received are gone.

**Trade-off**: Leader-follower assumes a low-latency, low-partition environment — typically a single datacenter or availability zone. For multi-datacenter, Kafka relies on asynchronous mirroring (MirrorMaker / MirrorMaker 2) rather than synchronous replication, which trades RPO for partition tolerance.

## API design

**Three core design principles** (listed in Jun Rao's announcement; the detail after each is added context):

1. **Simple API**: Producers send messages to topics. Consumers read messages from topics. No complex transaction semantics.
2. **Low overhead**: Batch messages in network transfers. Use efficient binary protocol. Zero-copy transfer from disk to network.
3. **Scale-out architecture**: Horizontal scaling via partition count. No single-node bottlenecks.

**Producer API** (modern Java client, simplified):

```java
// Modern Java client: partition is derived from the key
producer.send(new ProducerRecord<>("user-events", userId, eventJson));

// Send to specific partition
producer.send(new ProducerRecord<>("user-events", partition, userId, eventJson));
```

**Consumer API** (simplified; this commits after processing, so a crash in between replays records):

```java
consumer.subscribe(Arrays.asList("user-events"));
while (true) {
    ConsumerRecords<String, String> records = consumer.poll(Duration.ofMillis(100));
    for (ConsumerRecord<String, String> record : records) {
        process(record.key(), record.value(), record.offset());
    }
    consumer.commitSync();
}
```

## Running it at LinkedIn

Kafka was in production at large scale by July 2011, at about [1 billion messages a day](https://engineering.linkedin.com/apache-kafka/how-we_re-improving-and-advancing-kafka-linkedin). The [2012 pipeline paper](http://sites.computer.org/debull/a12june/pipeline.pdf) shows that the broker was only part of the work.

### Schemas

Although Kafka does not care what bytes it carries, LinkedIn standardised on Avro with a schema per topic. Uncompressed Avro was about 7 times smaller than the XML it replaced. A schema registry accepts only compatible changes (a new field must have a default), and the same check runs at compile time, so a producer cannot silently break downstream readers, which had been a constant problem with the XML pipeline.

### Auditing for data loss

"It seems to be working" is not a delivery guarantee. Every producer and consumer tier reports how many messages it handled per topic in each ten-minute window to a dedicated audit topic, bucketed by the timestamp in the message, not the processing time, so late data still counts against the right window. If the counts for a window match across tiers, nothing was lost. A monitoring application reconciles them, and the SLA is phrased as the time to reach 99.9% completeness at each tier.

### Across datacentres and into Hadoop

Clusters in the offline datacenter consume from the online ones through the ordinary consumer API, giving a single aggregated view. Average end-to-end latency to an offline consumer was about 10 seconds (worst case 32), mostly from batching chosen for throughput. One Hadoop load job picks up new topics automatically, with no per-topic configuration, and creates Hive tables from the Avro schemas.

### Moving a consumer safely

Two properties of the log make an incremental migration practical: retention lets a new or fixed consumer rewind and replay, and independent consumer groups let a shadow consumer read alongside the old path without slowing producers or other consumers.

## Outcome

### Before and after

| Metric                            | Before Kafka | After Kafka                                                                                                                                    | Improvement       |
| --------------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| Data latency to analytics         | Hours        | [~10 s average end-to-end to the offline data center, 2012](http://sites.computer.org/debull/a12june/pipeline.pdf)                             | Hours → seconds   |
| Activity data coverage in Hadoop  | Very low     | One automated job loads every topic                                                                                                            | —                 |
| Integration effort per new system | O(N) wiring  | O(1) attachment to the bus                                                                                                                     | Linear → constant |
| Sustained throughput              | n/a          | [172K msg/sec sustained, peak hour, 2012](http://sites.computer.org/debull/A12june/p33.pdf)                                                    | —                 |
| Peak throughput                   | n/a          | [4.5M msg/sec across the LinkedIn fleet, 2015](https://engineering.linkedin.com/apache-kafka/how-we_re-improving-and-advancing-kafka-linkedin) | —                 |

### Timeline

| Date                   | Milestone                                                                                                                                                                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **2010**               | Kafka is created at LinkedIn by Kreps, Narkhede, and Rao; first production use late in the year                                                                                               |
| **January 11, 2011**   | Kafka open-sourced                                                                                                                                                                            |
| **July 4, 2011**       | Kafka enters Apache Incubator                                                                                                                                                                 |
| **July 2011**          | 1 billion messages/day in LinkedIn production                                                                                                                                                 |
| **October 23, 2012**   | Kafka graduates to Apache Top-Level Project                                                                                                                                                   |
| **February 2013**      | [Intra-cluster replication design published](http://web.archive.org/web/20260612112945/https://engineering.linkedin.com/kafka/intra-cluster-replication-apache-kafka)                         |
| **December 3, 2013**   | [Apache Kafka 0.8.0 released with replication](https://lists.apache.org/thread/mzbgy2f5ywnq9ov5d1xgtpfx0d5vnfv8)                                                                              |
| **September 23, 2014** | [Confluent founded](https://en.wikipedia.org/wiki/Confluent) by Kreps, Narkhede, Rao                                                                                                          |
| **June 28, 2017**      | Kafka 0.11 — idempotent producer, transactions, exactly-once semantics                                                                                                                        |
| **October 2019**       | LinkedIn surpasses [7 trillion messages/day](https://www.linkedin.com/blog/engineering/open-source/apache-kafka-trillion-messages)                                                            |
| **October 2022**       | [KRaft marked production-ready](https://cwiki.apache.org/confluence/display/KAFKA/KIP-833%3A+Mark+KRaft+as+Production+Ready) in Kafka 3.3, removing the ZooKeeper dependency for new clusters |
| **November 2024**      | [Tiered storage (KIP-405)](https://cwiki.apache.org/confluence/display/KAFKA/KIP-405%3A+Kafka+Tiered+Storage) reaches GA in Kafka 3.9 — old segments offload to object storage                |
| **March 2025**         | Kafka 4.0 ships KRaft-only; ZooKeeper support fully removed                                                                                                                                   |
| **February 2026**      | [Kafka 4.2](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/) marks share groups (queue semantics, KIP-932) production-ready                                 |

### What the log enabled

**Stream processing foundation**: Kafka's ordered, durable log became the foundation for [Apache Samza](https://en.wikipedia.org/wiki/Apache_Samza) — donated to Apache in 2013, first 0.7.0 release in mid-2014 — and later for Kafka Streams, KSQL/ksqlDB, and the Kafka-on-Flink integrations, all of which treat the log as a database changelog.

**Change Data Capture (CDC)**: The same architecture that handled activity events could capture database changes, unifying application events and database mutations in a single infrastructure.

**Multi-datacenter replication**: Kafka's MirrorMaker enabled cross-datacenter data replication, supporting LinkedIn's global deployment without fundamental architecture changes.

## What changed since

Today's Kafka is the same *abstraction* as Kafka in 2011 — a partitioned, replicated, append-only log with consumer-driven offsets — but almost every major implementation choice has been revisited.

### Coordination: ZooKeeper → KRaft

The original 2011 design parked all cluster metadata, controller election, and consumer offsets in ZooKeeper. That coupling capped partition counts and made operations a two-system problem. Two staged moves removed it:

- **0.8.2 (early 2015)** added consumer offset storage in an internal `__consumer_offsets` compacted topic, and the new consumer in 0.9 (Nov 2015) relied on it — Kafka started using its own log to store its own state.
- **[KIP-500](https://cwiki.apache.org/confluence/display/KAFKA/KIP-500%3A+Replace+ZooKeeper+with+a+Self-Managed+Metadata+Quorum)** reified that idea for *all* metadata: a Raft-replicated metadata log inside Kafka itself. KRaft was marked production-ready in 3.3 (Oct 2022), and Kafka 4.0 (Mar 2025) removed ZooKeeper entirely.

### Delivery: at-least-once → exactly-once

Original Kafka guaranteed at-least-once at best — producer retries could duplicate, and consumers had to be idempotent. Kafka [0.11 (June 2017)](https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/) added two primitives that, together, gave the system end-to-end exactly-once semantics inside the Kafka boundary:

- **Idempotent producer** — broker assigns a producer ID and deduplicates on `(PID, sequence)` per partition.
- **Transactions** — atomic writes across multiple partitions plus the consumer's offset commit, with `read_committed` consumers skipping uncommitted records.

### Storage: local disks → tiered

[KIP-405](https://cwiki.apache.org/confluence/display/KAFKA/KIP-405%3A+Kafka+Tiered+Storage) (GA in 3.9, Nov 2024) lets brokers offload sealed log segments to object storage (S3, GCS, ABS) while keeping recent segments local. The hot path keeps its sequential-I/O bet; cold retention scales independently of broker disks.

### Databus and Brooklin

Kafka was never the *only* data-movement system at LinkedIn — it was the activity-event piece of a wider story:

- **[Databus](https://engineering.linkedin.com/data-replication/open-sourcing-databus-linkedins-low-latency-change-data-capture-system)** (first developed in 2005, latest revision in production since 2011, open-sourced 2013) was LinkedIn's database-log-mining CDC system, feeding row-level changes from Oracle and MySQL into search, graph, and cache tiers. It is the spiritual ancestor of every modern Debezium-style CDC pipeline.
- **[Brooklin](https://www.linkedin.com/blog/engineering/open-source/brooklin-open-source)** (open-sourced 2019) generalized that pattern: a multi-tenant streaming bridge that mirrors Kafka clusters (replacing MirrorMaker for many use cases) and shuttles data between heterogeneous systems (Kafka, Kinesis, Event Hubs, Espresso CDC).

The architectural lesson is that "the log" became the *integration contract* — Databus, Kafka, and Brooklin all expose ordered, replayable streams, so any consumer can attach without producers needing to know about it.

### Stream processing on top

Once the log was the source of truth, *processing* the log became the next layer:

- **[Apache Samza](https://samza.apache.org/)** (LinkedIn, donated 2013) — the first stream processor designed natively against Kafka partitions.
- **Kafka Streams** (Confluent, 2016) — a library, not a cluster; treats every state store as a Kafka changelog.
- **ksqlDB** (Confluent, 2017) — SQL over Kafka topics.
- **Apache Flink** + Kafka — a common pairing for stateful, exactly-once stream processing.

Each of these treats Kafka as a database changelog rather than as a queue, which is the core argument of [Jay Kreps' *I Heart Logs*](https://www.oreilly.com/library/view/i-heart-logs/9781491909379/) (O'Reilly, 2014).

## Lessons

- **Sequential I/O is a design choice you can bet on.** The same bet sits under database write-ahead logs and LSM trees. It pays off when writes can be appends and reads are mostly scans.
- **Decouple producers from consumers.** The win is not only N+M instead of N×M: each side can change, fail or be added without the other noticing. The warning sign is that every new source needs work in every consumer.
- **Pull suits consumers that run at different speeds.** Batch and real-time readers share one log without throttling each other. It fits badly when consumers cannot poll, cannot open connections to the broker, or need sub-millisecond delivery.
- **The log is a general tool.** An ordered, append-only sequence can carry database changes, messages between services and the input to a replicated state machine.
- **Throughput is a requirement, so estimate it early.** Editorial reading: the ActiveMQ prototype answered the question empirically; a sizing exercise would have shown the gap sooner.
- **Open-sourcing early cut both ways.** Kafka was public in January 2011, before it had replication. Outside users accelerated it, and also created compatibility obligations.
- **Run internal infrastructure as a product.** Schemas, audit, self-serve topics and an automatic Hadoop load are what made the bus something teams could adopt without asking for help.

## References

### LinkedIn engineering

- [Open-sourcing Kafka, LinkedIn's distributed message queue](https://www.linkedin.com/blog/member/archive/open-source-linkedin-kafka) - Jun Rao, January 2011. Original announcement
- [The Log: What every software engineer should know about real-time data's unifying abstraction](https://www.linkedin.com/blog/engineering/distributed-systems/log-what-every-software-engineer-should-know-about-real-time-datas-unifying) - Jay Kreps, December 2013. Foundational post on log abstraction
- [Benchmarking Apache Kafka: 2 Million Writes Per Second](https://engineering.linkedin.com/kafka/benchmarking-apache-kafka-2-million-writes-second-three-cheap-machines) - Jay Kreps, April 2014. Performance characteristics
- [Intra-cluster Replication in Apache Kafka](http://web.archive.org/web/20260612112945/https://engineering.linkedin.com/kafka/intra-cluster-replication-apache-kafka) - LinkedIn Engineering, February 2013. Replication design rationale
- [How We're Improving and Advancing Kafka at LinkedIn](https://engineering.linkedin.com/apache-kafka/how-we_re-improving-and-advancing-kafka-linkedin) - LinkedIn Engineering, 2015. Scale numbers

### Papers

- [Kafka: a Distributed Messaging System for Log Processing](https://cwiki.apache.org/confluence/download/attachments/27822226/Kafka-netdb-06-2011.pdf) - Kreps, Narkhede, Rao. NetDB Workshop 2011. Original paper
- [Building LinkedIn's Real-time Activity Data Pipeline (IEEE)](http://sites.computer.org/debull/a12june/pipeline.pdf) - Goodhope et al. IEEE Data Engineering Bulletin, June 2012. Previous pipelines, the ActiveMQ prototype, and production deployment details

### Books

- [I Heart Logs: Event Data, Stream Processing, and Data Integration](https://www.oreilly.com/library/view/i-heart-logs/9781491909379/) - Jay Kreps. O'Reilly, 2014. Extended treatment of log abstraction

### Kafka documentation

- [Kafka Papers and Presentations](https://cwiki.apache.org/confluence/display/KAFKA/Kafka+papers+and+presentations) - Apache Wiki. Comprehensive list of talks and papers
- [Consumer Design](https://docs.confluent.io/kafka/design/consumer-design.html) - Confluent. Pull-based consumer rationale

### Interviews and podcasts

- [Software Engineering Radio Episode 219: Apache Kafka with Jun Rao](https://se-radio.net/2015/02/episode-219-apache-kafka-with-jun-rao/) - February 2015. Design decisions discussion
