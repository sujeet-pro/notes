---
title: "Dropbox Magic Pocket: Building Exabyte-Scale Blob Storage"
description: "How Dropbox built Magic Pocket, an exabyte-scale content-addressable block store, and moved most of its user data off S3 with SMR drives, erasure coding and continuous verification."
date: 2026-10-16
lastVerified: 2027-01-02
tags: ["case-study", storage, "distributed-systems", infrastructure, migrations, data]
---
# Dropbox Magic Pocket: Building Exabyte-Scale Blob Storage

How Dropbox moved over 90% of its users' data, more than 500 petabytes in total by early 2016, from AWS S3 onto its own infrastructure, and what that cost and saved. Its filings credit an infrastructure optimisation programme, mainly this migration, with \$74.6 million in savings. Magic Pocket is a content-addressable, immutable block store [originally built by a team of fewer than six engineers](https://dropbox.tech/infrastructure/inside-the-magic-pocket), and underpins a service with [700+ million registered users](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/collateral/case-study/case-study-dropbox-magic-pocket-achieves-exabyte-scale-with-smr-hdds.pdf) (Western Digital case study, January 2026), on [more than 600,000 storage drives](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) as of 2023.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    subgraph "Client / Metadata"
        C["Dropbox Client"] --> ES["FileJournal<br/>(file -> block hashes)"]
    end

    subgraph "Magic Pocket control plane"
        FE["Frontends<br/>(stateless gateway)"]
        BI["Block Index<br/>(sharded MySQL)<br/>hash -> cell, bucket, checksum"]
        CZ["Cross-zone<br/>Replication daemon<br/>(async, ~1s)"]
        FE --> BI
        FE -- "enqueue PUT" --> CZ
    end

    subgraph "Zone West (cell)"
        M1["Master<br/>(soft-state coordinator)"]
        RT1["Replication Table<br/>(cell-local MySQL)"]
        OSD1["OSDs / Volume Managers"]
        M1 -. "repair, GC" .-> OSD1
        RT1 --- M1
    end
    subgraph "Zone Central (cell)"
        OSD2["OSDs / Volume Managers"]
    end
    subgraph "Zone East (cell)"
        OSD3["OSDs / Volume Managers"]
    end

    ES --> FE
    FE -- "PUT/GET" --> OSD1
    FE -- "PUT/GET" --> OSD2
    FE -- "PUT/GET" --> OSD3
    CZ -- "mirror PUT" --> OSD2
    CZ -- "mirror PUT" --> OSD3
```

*Magic Pocket's core architecture: FileJournal maps files to block hashes, Frontends use the Block Index to find or choose a placement, and blocks are stored across three geographic zones.*

## Overview

Magic Pocket is a **content-addressable, immutable block store** where the key is a block's SHA-256 hash and the value is a compressed, encrypted blob [up to 4 MB](https://dropbox.tech/infrastructure/inside-the-magic-pocket). Think of it as three layers:

- **Metadata layer** ([FileJournal](https://dropbox.tech/infrastructure/inside-the-magic-pocket) + Block Index): FileJournal maps files to block hashes, and the Block Index maps block hashes to physical locations. Sharded MySQL under the hood.
- **Placement and routing layer** (Frontends + Master): Determines which cell and volume stores each block. Handles deduplication at write time via hash lookup. The Master orchestrates repair and garbage collection but holds no authoritative state — the Replication Table does.
- **Physical storage layer** (OSD nodes + Diskotech servers): roughly [100 Shingled Magnetic Recording (SMR) drives per chassis](https://dropbox.tech/infrastructure/extending-magic-pocket-innovation-with-the-first-petabyte-scale-smr-drive-deployment), [over 2 PB per machine](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/), written append-only with no filesystem. Blocks start as [4x replicas (hot)](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/), then get erasure-coded to ~1.5x overhead as they cool.

The design bets: immutable blocks eliminate consistency complexity, content-addressing enables deduplication, and SMR's sequential-write constraint aligns with append-only semantics. The verification system ([Pocket Watch](https://dropbox.tech/infrastructure/pocket-watch)) spends [more than 50% of disk and database I/O](https://dropbox.tech/infrastructure/pocket-watch) on continuous integrity checking — an unusual choice that reflects Dropbox's stance that detecting corruption matters more than optimizing throughput.

## Context

### The System

Dropbox's core product is file synchronization and storage. By early 2016 it [reported 500+ million signups and 500+ PB of user data](https://dropbox.tech/infrastructure/magic-pocket-infrastructure), and it had been an early, large-scale adopter of AWS S3.

| Metric                  | Value (2015 to early 2016)                         |
| ----------------------- | -------------------------------------------------- |
| Total data stored       | 500+ PB                                            |
| Users                   | 500+ million signups                               |
| Primary storage backend | AWS S3                                             |
| Data growth             | Over 12x, from ~40 PB in 2012                      |
| AWS relationship        | Early adopter of Amazon S3                         |

### Why leave S3

Storage is Dropbox's core product, not a supporting service, so the premium for renting it grows with the business. Three things drove the decision:

1. **Cost.** [Dropbox's S-1 filing](https://www.sec.gov/Archives/edgar/data/1467623/000119312518055809/d451946ds1.htm) attributes year-over-year infrastructure cost decreases of \$39.5 million (2016) and \$35.1 million (2017), **\$74.6 million combined**, to its "Infrastructure Optimization": mainly this migration, but also closing long-inactive accounts and other usage optimisations. In 2016, third-party data-center expense fell by \$92.5 million, offset by a \$53.0 million increase in depreciation, facility and support costs.
2. **Control.** Owning the stack allows hardware and software to be designed together for one workload: immutable blobs of up to 4 MB that are written once and rarely read.
3. **Performance.** Network, disk I/O and encoding can be tuned end to end, which a general-purpose service cannot do for one tenant.

### Constraints

- **Team size**: [Fewer than six engineers initially](https://dropbox.tech/infrastructure/inside-the-magic-pocket). James Cowling later noted that "most of MP was built by a team of less than half a dozen people, which required us to focus on the things that mattered."
- **Zero downtime**: Migration had to be invisible to users. No maintenance windows, no degraded service.
- **Durability guarantee**: Must match or exceed S3's 11 nines of annual data durability.
- **Geographic distribution**: US colocation in West, Central, and East regions. The 2016 announcement said AWS storage in Germany would follow for European business customers that request it.
- **Timeline**: [Major work began in summer 2013](https://dropbox.tech/infrastructure/magic-pocket-infrastructure); production serving by February 2015.

## Why the workload suits a custom store

- **Immutable, content-addressed blocks.** Dropbox splits files into blocks of up to 4 MB, compresses them and identifies each by its SHA-256 hash. A block never changes, so there are no in-place updates, write conflicts or data cache invalidation to handle.
- **Reads skew heavily to new data.** [Over 40% of file retrievals are for data uploaded in the last day, over 70% in the last month and over 90% in the last year](https://dropbox.tech/infrastructure/how-we-optimized-magic-pocket-for-cold-storage). Most stored data is cold and can be packed for density rather than latency.
- **Deduplication comes free.** Identical blocks share a hash and are stored once.

Owning the store also allows things a rented object store does not expose: choosing drives (including SMR, which needs the application to write sequentially), tuning erasure coding, and spending a large share of I/O on verification.

The [2016 announcement](https://dropbox.tech/infrastructure/magic-pocket-infrastructure) says only that nothing in open source had been proven to work reliably at this scale. Dropbox has not published a comparison with other options, so the following is analysis. Cheaper tiers or better rates would have cost no engineering but left the hardware and storage engine out of reach. Another provider, or Ceph or HDFS on leased hardware, would have been faster to stand up but would carry features this workload never uses (mutable objects, POSIX semantics, directory hierarchies). Building bought the best fit at the price of years of work, in-house operational skill and dependence on a small team.

## Implementation

### Architecture Overview

Magic Pocket's architecture reflects a single design principle: **immutable, content-addressed blocks eliminate most distributed systems complexity**. There are no distributed transactions, no consensus protocols, no cache invalidation for data. The system is a distributed key-value store where keys are SHA-256 hashes and values are compressed, encrypted blobs.

Blocks aggregate into buckets, buckets into volumes, and volumes are stored as extents on OSDs inside a cell. Cells belong to geographic zones.

| Level      | Size                | Description                                                                            |
| ---------- | ------------------- | -------------------------------------------------------------------------------------- |
| **Block**  | Up to 4 MB          | Compressed, encrypted chunk; identified by SHA-256 hash                                |
| **Bucket** | ~1 GB               | Logical container aggregating blocks uploaded around the same time                     |
| **Volume** | One or more buckets | Replicated or erasure-coded across multiple OSD nodes                                  |
| **Extent** | 1-2 GB              | Physical on-disk unit; written append-only, immutable once sealed                      |
| **Cell**   | ~50-100+ PB raw     | Self-contained storage cluster with its own frontends, coordinators, and storage nodes |
| **Zone**   | Multiple cells      | Geographic region (US West, Central, East)                                             |

The original architecture sized cells at ~50 PB of raw storage, with a per-cell ceiling around 100 PB before the Master coordinator's memory and CPU became a bottleneck. By 2023, Tech Lead Facundo Agriel reported [cells "can be over 100 PBs"](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) as the design has matured.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    subgraph "Cell (50-100+ PB raw)"
        direction TB
        FE["Cell-facing Frontends"]
        M["Master<br/>(soft-state, single per cell)"]
        RT["Replication Table<br/>bucket -> volume<br/>volume -> OSDs, open/closed,<br/>type, generation"]
        VM["Volume Managers<br/>(co-located on OSD hosts;<br/>copy + erasure code)"]

        subgraph "Storage racks (8 chassis/rack, ~20+ PB/rack)"
            direction LR
            OSD1["OSD host A<br/>~100 SMR drives<br/>>=2 PB"]
            OSD2["OSD host B<br/>~100 SMR drives"]
            OSD3["OSD host C<br/>~100 SMR drives"]
            OSDn["... hundreds of OSDs"]
        end

        FE --> RT
        FE -- "PUT/GET<br/>(all OSDs in volume)" --> OSD1
        FE --> OSD2
        FE --> OSD3
        M -. "monitor health" .-> OSD1
        M -. "monitor health" .-> OSD2
        M -. "monitor health" .-> OSD3
        M -. "monitor health" .-> OSDn
        M --> VM
        VM --> OSD1
        VM --> OSDn
        RT --- M
    end
```

*Inside a single Magic Pocket cell: stateless frontends, a Master that holds no authoritative state, the Replication Table that does, Volume Managers co-located with OSDs, and racks of ~100-drive Diskotech chassis.*

A cell is the unit of deployment, the unit of failure isolation, and the unit of capacity addition. Adding storage to Magic Pocket usually means [bringing up a new cell rather than growing an existing one](https://dropbox.tech/infrastructure/inside-the-magic-pocket); each cell stripes its volumes across racks for physical diversity, and the Volume Managers run on the same hardware as the OSDs so the heavy network demand of repair amortises across otherwise-idle storage hosts.

### Core Components

#### Block Index

The Block Index is a sharded MySQL (InnoDB) cluster fronted by an RPC (Remote Procedure Call) service layer. It maps `block_hash -> (cell, bucket_id, checksum)`. The primary key is the SHA-256 hash of each block.

**Why MySQL?** At write time, the only coordination required is checking whether a block hash already exists (deduplication) and recording where it was placed. This is a simple key-value lookup and insert---exactly what sharded MySQL excels at. The immutability of blocks means no updates, no conflicting writes, and no consistency concerns beyond initial placement.

#### Replication Table

A smaller MySQL database within each cell that maps `bucket -> volume` and `volume -> (OSDs, open/closed, type, generation)`. The entire working set fits in memory for fast lookups. This is the authoritative record of where data physically lives within a cell.

**Design choice:** The Replication Table is the source of truth, not the Master coordinator. The Master is entirely soft-state---it can be restarted without losing any placement information. This avoids the complexity of distributed consensus for coordination.

#### Object Storage Devices (OSDs)

Custom storage machines running the Diskotech server chassis. The first table reflects the SMR design Dropbox shipped in [June 2018](https://dropbox.tech/infrastructure/extending-magic-pocket-innovation-with-the-first-petabyte-scale-smr-drive-deployment); the second reflects the [sixth-generation "Scooby" platform shipped in 2022](https://dropbox.tech/infrastructure/sixth-generation-server-hardware).

| Specification        | SMR launch (2018)                          | Sixth-generation "Scooby" (2022) |
| -------------------- | ------------------------------------------ | -------------------------------- |
| Form factor          | 4U chassis                                 | 4U chassis                       |
| Drives per chassis   | ~100 Large Form Factor (LFF)               | 100+ LFF                         |
| Capacity per chassis | ~1.4 PB (at 14 TB drives)                  | 2+ PB                            |
| Chassis per rack     | 8                                          | 8                                |
| Capacity per rack    | ~11 PB                                     | 20+ PB                           |
| Memory               | 96 GB per host                             | (see source)                     |
| CPU                  | 20 cores, 40 threads                       | (see source)                     |
| Network              | 50 Gbps NIC                                | 100 Gb NIC                       |
| Controller           | Host Bus Adapter (HBA), no RAID controller | Same                             |
| Disk access          | Direct via [libzbc](https://github.com/hgst/libzbc) (now [libzbd](https://github.com/westerndigitalcorporation/libzbd)), no filesystem | Same |

Performance-critical components — the OSD daemon and the Volume Manager — were [rewritten from Go to Rust](https://qconsf.com/sf2016/sf2016/presentation/going-rust-optimizing-storage-dropbox.html) (Jamie Turner presented the work at QCon SF 2016). The main driver was resource efficiency, not garbage-collection pauses: Turner [wrote on Hacker News](https://news.ycombinator.com/item?id=11283688) that memory (heap size) was the primary reason and CPU savings a secondary one, and that pause times were not an issue for this service. Rust's explicit control over memory let the team handle [more and larger disks without increased CPU and memory costs](https://dropbox.tech/infrastructure/extending-magic-pocket-innovation-with-the-first-petabyte-scale-smr-drive-deployment). Turner also [reported on Hacker News](https://news.ycombinator.com/item?id=11283758) 3-5x better tail latencies; this number has not been published in a primary Dropbox blog post, so treat it as a practitioner-reported figure rather than a benchmarked one.

> [!NOTE]
> **Organizational lesson:** [Cowling later reflected](https://news.convex.dev/a-tale-of-three-codebases/) that the Rust components worked well and needed little maintenance, but by the time the original authors left the team there were not many engineers with deep expertise in them, which slowed innovation on those components for a period. He calls keeping the Rust work in a separate sub-team a mistake — a useful warning for any small team putting critical infrastructure on a niche stack.

#### Master Coordinator

The cell-level coordinator handles OSD health monitoring, triggering repair operations, creating storage buckets, and orchestrating garbage collection. Critically, the Master holds **no authoritative state**---the Replication Table is the source of truth. The Master can crash and restart without data loss or placement confusion.

This design avoids Paxos, Raft, or any quorum-based consensus for the coordination layer. The trade-off: recovery after Master failure requires rebuilding soft state from the Replication Table, but this is fast since the working set fits in memory.

#### Frontends

Gateway nodes that accept storage requests, determine block placement by balancing cell load and network traffic, and route read/write commands to appropriate OSD nodes.

#### Cross-Zone Replication Daemon

Asynchronously replicates all PUTs to at least one other geographic zone within approximately **one second**. Each block exists in at least two zones, ensuring zone-level fault tolerance.

#### Metadata outside Magic Pocket

Magic Pocket stores blocks; the product's metadata lives elsewhere. Mapping files to blocks is the job of [FileJournal](https://dropbox.tech/infrastructure/inside-the-magic-pocket). General application metadata goes to [Edgestore](https://dropbox.tech/infrastructure/reintroducing-edgestore), a strongly consistent, read-optimised, geo-distributed store:

- **Data model:** entities (objects with attributes) and associations (relationships between them), on MySQL (InnoDB).
- **Request path:** language SDKs (Go, Python) → stateless Cores → caching layer → Engines → MySQL.
- **Consistency:** strong by default, through cache invalidation on writes, with eventual consistency as an opt-in.
- **Scale:** thousands of machines, [several trillion entries, millions of queries per second and five nines of availability](https://dropbox.tech/infrastructure/reintroducing-edgestore).

Growing Edgestore by splitting shards meant doubling the MySQL fleet each time. Dropbox later put [Panda](https://dropbox.tech/infrastructure/panda-metadata-stack-petabyte-scale-transactional-key-value-store), a petabyte-scale transactional key-value store, between Edgestore and sharded MySQL. Panda offers ACID transactions using two-phase commit and hybrid logical clocks, MVCC for non-blocking reads and range rebalancing across storage nodes, so capacity can grow incrementally.

### Write Path

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant FE as Frontend
    participant BI as Block Index
    participant RT as Repl Table
    participant O as OSDs
    participant CZ as Cross-Zone

    C->>FE: PUT(hash, block)
    FE->>BI: lookup hash
    alt block exists
        BI-->>FE: cell, bucket
        FE-->>C: 200 OK (deduped)
    else new block
        FE->>RT: pick open volume
        RT-->>FE: volume + OSDs
        FE->>O: store to all OSDs
        O-->>FE: fsync ack from each
        FE->>BI: insert mapping
        FE-->>C: 200 OK
        FE-)CZ: enqueue (~1s to second zone)
    end
```

*Write path: deduplicate against the Block Index, store to every OSD in an open volume, record the mapping, then replicate to a second zone asynchronously.*

1. Frontend checks the Block Index for the block hash (deduplication via SHA-256).
2. If absent, the frontend selects a target volume from a list of currently open volumes, balancing cell load and network traffic.
3. It issues store commands to **all OSDs in the volume**; each OSD must [`fsync` to disk before responding](https://dropbox.tech/infrastructure/inside-the-magic-pocket).
4. On success, the frontend writes the new entry to the Block Index and acknowledges the client.
5. If an OSD fails, the frontend retries on a different volume, possibly in another cell; if the Block Index fails, it forwards the request to the other zone.
6. The Cross-Zone Replication daemon asynchronously replicates the block to at least one other zone, [typically within one second](https://dropbox.tech/infrastructure/inside-the-magic-pocket).

**Why synchronous replication within a volume?** Data loss from a partial write (acknowledged to the client but not durable on all replicas) would violate the immutability contract. By requiring every replica to fsync before acknowledging, the system guarantees that a successful write is immediately durable at the volume's replication factor. Cowling notes a quorum scheme would have lower tail latency at the cost of significantly more protocol complexity — they preferred careful timeout management on a simpler all-or-nothing path.

### Read Path

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant FE as Frontend
    participant BI as Block Index
    participant RT as Repl Table
    participant O as OSDs

    C->>FE: GET(hash)
    FE->>BI: lookup hash
    BI-->>FE: cell, bucket, checksum
    FE->>RT: lookup volume
    RT-->>FE: volume + OSDs
    alt replicated volume
        FE->>O: read from one OSD
        O-->>FE: block
    else erasure-coded volume
        FE->>O: read shard from primary OSD
        O-->>FE: block (or trigger reconstruction)
    end
    FE-->>C: block bytes
```

*Magic Pocket's read path: the frontend resolves the block hash through the Block Index and Replication Table, then reads from a single OSD for replicated volumes or reconstructs from shards for erasure-coded volumes.*

1. Frontend queries the Block Index for `(cell, bucket_id, checksum)`.
2. It consults the Replication Table inside that cell for the bucket's volume and OSD set.
3. For **replicated volumes**: fetches from a single OSD; retries on another OSD on failure.
4. For **erasure-coded volumes**: the encoding is structured so the entire block is normally readable from a single OSD; if that OSD is down, the frontend reconstructs the block from the surviving shards with Volume Manager assistance.

### Block Lifecycle and Erasure Coding

A block's redundancy scheme is not static. New blocks land as full replicas optimized for read latency; as access cools, background processes re-encode them into denser formats.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    U["Upload<br/>(4 MB block, SHA-256)"] --> H["Hot tier<br/>4x intra-zone replicas<br/>+ async second-zone copy<br/>(~8x effective overhead)"]
    H -- "volume fills,<br/>access cools" --> V["Volume closed,<br/>buckets aggregated"]
    V --> WRS["Warm: Reed-Solomon 6+3<br/>1.5x intra-zone<br/>(x 2 zones)"]
    V --> WLRC["Warm: LRC ~12+2+2<br/>~1.33x intra-zone<br/>tolerates 3 failures<br/>(x 2 zones)"]
    WRS -- "access cools further" --> CT["Cold tier<br/>2+1 XOR fragments<br/>striped across 3 regions<br/>1.5x cross-zone factor"]
    WLRC -- "access cools further" --> CT
```

*A block's redundancy lifecycle: replicated while hot, erasure-coded once its volume closes, then fragmented across regions when cold.*

Magic Pocket uses two erasure-coding schemes — classical Reed-Solomon and a [Local Reconstruction Codes (LRC) variant](https://dropbox.tech/infrastructure/pocket-watch) that trades a small overhead penalty for cheaper single-shard repair:

| Scheme           | Configuration                              | Intra-zone overhead | Use case                                    |
| ---------------- | ------------------------------------------ | ------------------- | ------------------------------------------- |
| **Replicated**   | [4x within zone](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) | 4x | Recently uploaded (hot) data; single-OSD reads |
| **Reed-Solomon** | 6+3 (6 data, 3 parity)                     | 1.5x                | Standard encoding for warm data             |
| **LRC**          | ~12+2+2                                    | ~1.33x              | Optimized reads, tolerates 3 failures       |

Each of these is then stored in [at least two geographic zones](https://dropbox.tech/infrastructure/inside-the-magic-pocket), so the cross-zone factor multiplies the intra-zone overhead — until cold-tier migration replaces full cross-zone replication with regional fragmentation (next section).

**Why start with replication?** Over 40% of file retrievals target data uploaded in the last 24 hours. High-redundancy replication ensures fast single-OSD reads for the hottest data. As blocks cool (access frequency drops), they are aggregated into a closed volume and erasure-coded — trading some read complexity for far better storage efficiency. The system never pays the full 4x intra-zone cost for the 90%+ of data that is rarely accessed.

### Cold Storage Optimization

Introduced [in 2019](https://dropbox.tech/infrastructure/how-we-optimized-magic-pocket-for-cold-storage), the cold tier replaces full cross-zone replication with **fragment-based striping across geographic regions**:

- **2+1 scheme**: A block is split into 2 data fragments plus 1 XOR parity fragment, each placed in a different geographic zone.
- Cross-zone factor drops from 2x to 1.5x — **a 25% disk reduction** with 3 zones; a 4-region 3+1 model would cut another 8 points to 33%. Each fragment is still internally erasure-coded inside its region.
- Reads (as described in 2019) issue requests to all three regions in parallel, use the fastest two responses, and cancel the rest. A [2023 description](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) says requests now go to the two closest zones first, with the third fetched only if necessary, to save backbone bandwidth.

Counter-intuitively, the [99th-percentile read latency for cold storage was *lower* than warm storage](https://dropbox.tech/infrastructure/how-we-optimized-magic-pocket-for-cold-storage). The parallel cross-region reads with hedged cancellation reduced tail latency even though average single-region latency was higher. Dropbox later applied the same hedging technique to the warm tier.

> [!IMPORTANT]
> Cold-tier writes are migrations, not user-facing. The system can pause cold-tier writes during a regional outage without affecting the user-facing write path that still hits the warm tier.

### SMR Drive Deployment

Dropbox says it was the [first major tech company to adopt Shingled Magnetic Recording (SMR) drives](https://dropbox.tech/infrastructure/extending-magic-pocket-innovation-with-the-first-petabyte-scale-smr-drive-deployment). SMR drives overlap write tracks like roof shingles, increasing areal density but requiring sequential writes aligned to zone boundaries.

**Why this is a perfect fit:** Magic Pocket's append-only, immutable write pattern naturally produces sequential writes. The OSD daemon manages sequential zones directly via libzbc/libzbd, bypassing the filesystem entirely.

| Milestone                              | Date           |
| -------------------------------------- | -------------- |
| First petabyte-scale SMR deployment    | June 2018      |
| All new drives deployed as SMR         | September 2018 |
| ~25% of HDD fleet on SMR               | 2019           |
| ~90% of HDD fleet on SMR               | 2023           |
| Over 99% of storage fleet on SMR       | 2025           |

> [!NOTE]
> The 2019 [first-year SMR retrospective](https://dropbox.tech/infrastructure/smr-what-we-learned-in-our-first-year) projected ~40% by year-end; the [2023 four-year retrospective](https://dropbox.tech/infrastructure/four-years-of-smr-storage-what-we-love-and-whats-next) reported the actual 2019 number at ~25%, growing to 90% by 2023.

**Drive capacity progression:** 4 TB → 8 TB → 14 TB → 18 TB → 20 TB → [32 TB UltraSMR (seventh generation, 2025)](https://dropbox.tech/infrastructure/seventh-generation-server-hardware), with [HAMR-based 50+ TB drives projected next](https://dropbox.tech/infrastructure/four-years-of-smr-storage-what-we-love-and-whats-next).

**Power efficiency gains:** 5-6x reduction in power per terabyte since the original 4 TB deployment. The latest 18-20 TB drives operate at ~0.30 watts/TB idle and ~0.50 watts/TB under random reads. The [sixth-generation server requires five fewer megawatts and one third the rack space to serve one exabyte](https://dropbox.tech/infrastructure/four-years-of-smr-storage-what-we-love-and-whats-next) versus the fourth generation.

**What comes next: HAMR.** Dropbox is preparing for [Heat-Assisted Magnetic Recording](https://dropbox.tech/infrastructure/four-years-of-smr-storage-what-we-love-and-whats-next) drives, whose write head heats the medium to about 450 °C in nanosecond pulses, so that smaller, thermally stable grains can be written, with 50+ TB per drive projected. HAMR is transparent to the host, so it should not require the kind of rework SMR did. Denser chassis also strain repair: while designing the seventh generation, Dropbox described [re-architecting the network so one chassis could support more than 6 PB](https://dropbox.tech/infrastructure/four-years-of-smr-storage-what-we-love-and-whats-next) without breaking repair SLAs. The [seventh-generation platform](https://dropbox.tech/infrastructure/seventh-generation-server-hardware), announced in July 2025, includes the Sonic storage system.

### Encryption

[Data at rest is encrypted](https://dropbox.tech/infrastructure/magic-pocket-infrastructure) inside Magic Pocket, using [256-bit AES](https://www.dropbox.com/security). A [2025 Dropbox post](https://dropbox.tech/security/file-encryption-teams-advanced-key-management) explains that each block has its own data encryption key, stored wrapped by a higher-level key; for teams using advanced key management it describes a three-tier hierarchy (team key → namespace key → block key). The architectural consequences (the first and third are this article's inferences) are:

- **Deduplication** depends on identifying identical blocks before per-block keys obscure them, so it is tied to how the upper layers hash and encrypt blocks, not to ciphertext comparison.
- **Key rotation** works on wrapped keys — rotating a higher-level key never requires rewriting an exabyte of block ciphertext.
- **Deletion** could be implemented by destroying the key metadata that decrypts a block, with physical garbage collection of the ciphertext following asynchronously.

### Network Architecture

Dropbox's data center network evolved to a [**quad-plane, 3-tier Clos fabric**](https://dropbox.tech/infrastructure/the-scalable-fabric-behind-our-growing-data-center-network):

| Specification    | Value                                |
| ---------------- | ------------------------------------ |
| Racks per pod    | 16                                   |
| Pods per fabric  | 16 (expandable to 31 for ~500 racks) |
| Spine switches   | 64 (16 per plane × 4 planes)         |
| Link speed       | 100G everywhere                      |
| Oversubscription | 1:1 (non-blocking)                   |
| Routing          | eBGP per device, ECMP per flow       |
| Uplink per rack  | 4x100G (one per plane)               |

The non-blocking fabric is essential for Magic Pocket's repair operations, which must move terabytes of data across hundreds of OSD nodes simultaneously when a drive fails. The four planes are physically routed across two main distribution frames (MDFs) so that a single MDF or power event takes out at most 50% of fabric capacity.

### SSD Cache Removal (2021-2022)

When Magic Pocket adopted SMR drives (2017, publicly announced 2018), [each storage host had a single SSD acting as a write-back cache](https://dropbox.tech/infrastructure/extending-magic-pocket-innovation-with-the-first-petabyte-scale-smr-drive-deployment) for live writes — both block metadata and raw block data landed on the SSD first, then were lazily flushed to SMR as sequential writes. As drive density grew (14-20 TB per disk, 100+ drives per host), [the single SSD became the host's write-throughput bottleneck at ~15-20 Gbps](https://dropbox.tech/infrastructure/increasing-magic-pocket-write-throughput-by-removing-our-ssd-cache-disks), regardless of cumulative SMR throughput.

A 2020 incident in which many SSDs reached their write-endurance limit at roughly the same time made the bottleneck a durability concern, not just a performance one.

**Solution:** Store both metadata and raw data inline on SMR disks using [a new extent format](https://dropbox.tech/infrastructure/increasing-magic-pocket-write-throughput-by-removing-our-ssd-cache-disks) that serializes blocks with their metadata directly to disk. On startup the storage engine parses the extent and rebuilds an in-memory hash → offset index.

| Metric                                  | Before   | After              |
| --------------------------------------- | -------- | ------------------ |
| Peak write throughput (load test)       | Baseline | 2-2.5x improvement |
| Production write throughput             | Baseline | 15-20% improvement |
| P95 write latency (load test, peak)     | Baseline | 15-20% improvement |
| P95 last-mile disk write (avg load)     | Baseline | 10-15% **regression** |
| End-to-end P95 write (avg load)         | Baseline | ~2% regression     |
| Monthly SSD failure repairs per fleet   | 8-10     | 0                  |

The trade-off was deliberate: the 2-2.5x peak throughput gain and the elimination of the SSD failure mode were worth a 2% increase in end-to-end P95 latency under average load. Rollout completed [fleet-wide by Q1 2022](https://dropbox.tech/infrastructure/increasing-magic-pocket-write-throughput-by-removing-our-ssd-cache-disks).

## Migration

### Timeline

[Akhil Gupta's 2016 announcement](https://dropbox.tech/infrastructure/magic-pocket-infrastructure) lays out the schedule:

| Date              | Milestone                                                          |
| ----------------- | ------------------------------------------------------------------ |
| Summer 2013       | Small team (fewer than 6 engineers) begins coding prototype        |
| August 2014       | **Dark launch**: mirroring data between two regional locations     |
| February 27, 2015 | **Launch**: production serving exclusively from own infrastructure |
| April 30, 2015    | **BASE Jump**: rapid scale-out phase begins                        |
| October 7, 2015   | **90% milestone**: 90% of user data on Magic Pocket (~3 weeks ahead of the October 30 internal goal) |
| March 14, 2016    | Public announcement via engineering blog                           |

### Migration Strategy

**Dual-stack mirroring:** During the dark-launch period (August 2014 → February 2015), data was [mirrored between two regional locations](https://dropbox.tech/infrastructure/magic-pocket-infrastructure) and Dropbox kept "extra backups for another six months" before retiring the safety net.

**Peak transfer rate:** Over [**half a terabit per second**](https://dropbox.tech/infrastructure/magic-pocket-infrastructure) on the internal network during bulk migration. The team noted they were pushing up against the physical limit of how many racks could fit through the loading dock at once.

**Gradual cutover:** [The system grew from "double-digit-petabyte prototypes to a multi-exabyte behemoth within the span of around 6 months."](https://dropbox.tech/infrastructure/inside-the-magic-pocket)

### Post-Migration

The 2016 announcement put [over 90% of users' data on Dropbox's own infrastructure](https://dropbox.tech/infrastructure/magic-pocket-infrastructure); Dropbox said it would keep partnering with AWS where it made sense, including storage in Germany for European business customers that request it. In 2020, Dropbox built the [**Object Store** abstraction layer](https://dropbox.tech/infrastructure/abstracting-cloud-storage-backends-with-object-store), providing a unified API (PUT, GET, DELETE, LIST) that routes requests transparently between S3 and Magic Pocket. Object Store added write batching, range-based reads, and encryption, and let Dropbox deprecate most HDFS (Hadoop Distributed File System) usage by late 2021.

## Verification: Pocket Watch

[More than **50% of the workload on disks and databases** is internal verification traffic](https://dropbox.tech/infrastructure/pocket-watch). This is an unusual design choice — most storage systems optimize for user-facing throughput. Dropbox chose to dedicate half their I/O capacity to catching corruption before it becomes data loss.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    subgraph "Continuous Verification"
        DS[Disk Scrubber<br/>Full sweep every 1-2 weeks] --> |"bit rot, bad sectors"| REPAIR[Re-replication<br/>& Remediation]
        MS[Metadata Scanner<br/>1M blocks/sec] --> |"missing blocks"| REPAIR
        SW[Storage Watcher<br/>1% sample at intervals] --> |"end-to-end failures"| ALERT[Alert & Investigate]
        TI[Trash Inspector] --> |"verify safe deletion"| GC[Garbage Collection]
        ER[Extent Referee] --> |"unjustified unlinks"| ALERT
        CZV[Cross-Zone Verifier] --> |"zone replication gaps"| REPAIR
    end
```

*Pocket Watch's six verification subsystems, each targeting a different failure mode.*

### Disk Scrubber

Continuously reads back every bit on disk and validates against checksums. Full disk sweep every **1-2 weeks**, with recently modified areas scanned more frequently. On detecting corruption it schedules re-replication and pushes the disk into the remediation workflow. The scrubber is the only verifier whose normal-operation graph is *not* a flat zero line — disks routinely surface bit rot.

### Metadata Scanner

Iterates through the Block Index at approximately **1 million blocks per second**, confirming that each block actually exists on the storage nodes the index claims. Full scans complete roughly weekly per zone, gating code releases between zones.

### Storage Watcher

Independent black-box verification, written by an engineer outside the storage team to avoid shared blind spots. It samples [**1% of all blocks written**](https://dropbox.tech/infrastructure/pocket-watch), enqueues their hashes in Kafka, then re-fetches each one after 1 minute, 1 hour, 1 day, 1 week, and 1 month. The multi-interval cadence catches different failure modes — immediate write loss, short-term disk degradation, and long-term bit rot.

### Trash Inspector and Extent Referee

The Trash Inspector iterates over deleted extents and confirms that every block in them was either safely re-replicated elsewhere or itself marked for deletion. Trash extents survive an extra day on disk after inspection passes, as a last-chance recovery window. The Extent Referee watches filesystem transitions on storage nodes and alerts on any unlink that did *not* go through Trash Inspector and a corresponding Master instruction — a guard against rogue scripts or operator error.

### Cross-Zone Verifier

Walks Dropbox's File Journal (the source of truth for which file maps to which blocks) and confirms that every block exists in every zone it should. Catches cross-zone replication gaps that the one-second async replication might miss during transient failures.

## Repair Operations

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant SD as Service Discovery
    participant M as Master
    participant RT as Replication Table
    participant VM as Volume Managers
    participant SRC as Source OSDs<br/>(hundreds, fanned out)
    participant DST as Destination OSDs

    SD->>M: OSD X unreachable
    Note over M: wait 15 min<br/>(absorb routine restart)
    M->>RT: close all volumes on X<br/>(no new writes)
    M->>M: build reconstruction plan<br/>(spread reads across<br/>hundreds of OSDs)
    M->>VM: dispatch copy/EC tasks
    VM->>SRC: read replicas / EC shards
    SRC-->>VM: data
    VM->>DST: write reconstructed volumes<br/>(EC where needed)
    DST-->>VM: fsync ack
    VM->>M: tasks complete
    M->>DST: increment generation number
    M->>RT: commit new volume->OSD mapping<br/>(atomic repair commit)
    Note over M,RT: stale X coming back<br/>is detected as out-of-date<br/>via generation number
```

*Repair: wait 15 minutes, close the affected volumes, rebuild across many OSDs, then commit the new mapping in the Replication Table.*

When an OSD has been unreachable for [15 minutes](https://dropbox.tech/infrastructure/inside-the-magic-pocket) — [Cowling's stated balance between absorbing routine restarts and minimising the window of vulnerability](https://dropbox.tech/infrastructure/inside-the-magic-pocket):

1. Master closes every volume on the failed OSD so they will accept no new writes.
2. Master builds a reconstruction plan that spreads the read load across **hundreds of OSD nodes** to avoid creating a new hotspot.
3. Volume Managers run the data transfer, doing erasure-coded reconstruction where needed.
4. Master increments the generation number on the new volumes (so a stale OSD coming back to life will be detected as out-of-date).
5. Master updates the Replication Table — that update is the atomic commit point of the repair.

The open/closed volume distinction is what makes this safe: a volume that has been closed will not accept new writes, so the data is free to move around the cell without coordinating with the live PUT path. The same property is what lets the Master crash mid-repair without leaving the cell in an inconsistent state — a recovering Master simply re-derives soft state from the Replication Table and either reissues or rolls back the in-flight repair via the Reconcile background task.

**Repair rate:** [~4 extents per second](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) (each 1-2 GB).

**Repair SLA:** [Less than 48 hours for a full OSD reconstruction](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/).

**Auto-repair volume:** [Hundreds of hardware failures are repaired automatically per day](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) across the fleet.

## Disaster Readiness

On [November 18, 2021 at 5:00 PM PT](https://dropbox.tech/infrastructure/disaster-readiness-test-failover-blackhole-sjc), Dropbox physically unplugged its San Jose (SJC) metro from the network for 30 minutes. Three Dropboxers stood by in each of SJC's three data-center facilities and pulled the network fiber on command.

**Result:** Zero impact to global availability. Magic Pocket's active-active multi-zone design (and a year of metadata-stack work to multi-home critical services) handled the loss transparently. Dropbox reports that this and the broader DR program reduced its [Recovery Time Objective (RTO) by more than an order of magnitude](https://dropbox.tech/infrastructure/disaster-readiness-test-failover-blackhole-sjc) versus pre-2020 capabilities.

This was not a simulated failover — it was a real disconnection of production infrastructure serving user traffic.

## Outcome

### Financial Impact

| Year      | Gross third-party data-center savings | New infra costs (depreciation + facilities + support) | Net savings |
| --------- | ----------------- | ------------------------------------------ | ----------- |
| 2016      | \$92.5M            | \$53.0M                                     | \$39.5M      |
| 2017      | —                 | —                                          | \$35.1M (vs. 2016) |
| **Total** | —                 | —                                          | **\$74.6M**  |

Source: [Dropbox S-1 filing, 2018](https://www.sec.gov/Archives/edgar/data/1467623/000119312518055809/d451946ds1.htm).

### Durability and Availability

| Metric                                | Value              | Source |
| ------------------------------------- | ------------------ | ------ |
| Theoretical durability (Markov model) | 27 nines           | [Pocket Watch](https://dropbox.tech/infrastructure/pocket-watch) |
| Published design durability (annual)  | Over 12 nines      | [Magic Pocket announcement](https://dropbox.tech/infrastructure/magic-pocket-infrastructure) |
| Availability                          | 99.99%             | [Magic Pocket announcement](https://dropbox.tech/infrastructure/magic-pocket-infrastructure) |
| Cross-zone replication latency        | ~1 second          | [Inside the Magic Pocket](https://dropbox.tech/infrastructure/inside-the-magic-pocket) |
| Repair SLA (full OSD)                 | Less than 48 hours | [InfoQ 2023](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) |

### Scale (2023, with 2025-2026 updates)

| Metric                          | Value                                     |
| ------------------------------- | ----------------------------------------- |
| Storage drives deployed         | [600,000+](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) |
| SMR fleet percentage            | [~90% of HDD fleet](https://dropbox.tech/infrastructure/four-years-of-smr-storage-what-we-love-and-whats-next) (2023); [over 99% of storage fleet](https://dropbox.tech/infrastructure/seventh-generation-server-hardware) (2025) |
| Registered users                | [700+ million](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/collateral/case-study/case-study-dropbox-magic-pocket-achieves-exabyte-scale-with-smr-hdds.pdf) |
| Request throughput              | Tens of millions per second               |
| Auto-repaired hardware failures | Hundreds per day                          |
| Geographic zones                | 3 US (West, Central, East) + AWS for Europe |
| Latest drive capacity in fleet  | Up to 32 TB (2025); HAMR 50+ TB on roadmap |
| Hardware generation             | 7th, [announced July 2025](https://dropbox.tech/infrastructure/seventh-generation-server-hardware) |

### Remaining Limitations

- **Not everything is on Magic Pocket.** The 2016 figure was "over 90%" of user data, with AWS retained for some needs, such as European business customers who ask for in-region storage.
- **Rust expertise concentration.** The Rust components ran reliably, but innovation on them slowed for a period after their original authors moved on.
- **Vendor dependency.** SMR, and later HAMR, rely on close firmware work with drive makers.

## Lessons Learned

### A narrow workload removes whole classes of problems

Because blocks are immutable and named by their content, the block store needs no distributed transactions, no consensus on the data path and no data cache invalidation. That is why a team of fewer than six engineers could build the first version. Before building general-purpose infrastructure, ask which properties of your workload let you skip things. The reverse is a warning sign: paying for POSIX semantics or mutable objects your application never uses.

### Co-design compounds

Custom chassis, SMR drives, a storage engine with no filesystem and a non-blocking network each make the next step worthwhile. Gains such as the drop in power per terabyte and the removal of the SSD cache depend on controlling the whole stack. The other side: this pays off only when the fleet is large enough to carry a permanent hardware and storage team.

### Verify continuously

Pocket Watch spends more than half of disk and database I/O on checking data. At this scale, corruption is a routine event, and a durability number that nothing checks is a hope. Re-reading written blocks after a minute, an hour, a day, a week and a month catches failures that a single check would miss.

### Plan for who maintains the clever part

James Cowling's [retrospective](https://news.convex.dev/a-tale-of-three-codebases/) is the useful warning: the Rust rewrite worked, and keeping it with a separate group of specialists left a gap when they moved on.

## Takeaway

The design rests on immutable, content-addressed blocks. That makes writes append-only, append-only writes suit SMR drives, and dense drives justify custom hardware and networking. The savings were real, but so was the price: several years of engineering, an in-house hardware operation and an I/O budget that is half verification.

## References

- [Inside the Magic Pocket](https://dropbox.tech/infrastructure/inside-the-magic-pocket) - Architecture deep-dive by James Cowling (2016)
- [Scaling to Exabytes and Beyond](https://dropbox.tech/infrastructure/magic-pocket-infrastructure) - Migration announcement and timeline (2016)
- [Pocket Watch: Verifying Exabytes of Data](https://dropbox.tech/infrastructure/pocket-watch) - Durability verification systems (2016)
- [Extending Magic Pocket Innovation with SMR](https://dropbox.tech/infrastructure/extending-magic-pocket-innovation-with-the-first-petabyte-scale-smr-drive-deployment) - First petabyte-scale SMR deployment (2018)
- [How We Optimized Magic Pocket for Cold Storage](https://dropbox.tech/infrastructure/how-we-optimized-magic-pocket-for-cold-storage) - Cold tier design (2019)
- [SMR: What We Learned in Our First Year](https://dropbox.tech/infrastructure/smr-what-we-learned-in-our-first-year) - SMR lessons (2019)
- [Four Years of SMR Storage](https://dropbox.tech/infrastructure/four-years-of-smr-storage-what-we-love-and-whats-next) - SMR evolution and HAMR preview (2022)
- [Increasing Write Throughput by Removing SSD Cache Disks](https://dropbox.tech/infrastructure/increasing-magic-pocket-write-throughput-by-removing-our-ssd-cache-disks) - SSD cache removal (2022)
- [Object Store: Cloud Storage Abstraction](https://dropbox.tech/infrastructure/abstracting-cloud-storage-backends-with-object-store) - Unified storage API (2022)
- [(Re)Introducing Edgestore](https://dropbox.tech/infrastructure/reintroducing-edgestore) - Metadata system architecture
- [Panda: Petabyte-Scale Transactional Key-Value Store](https://dropbox.tech/infrastructure/panda-metadata-stack-petabyte-scale-transactional-key-value-store) - Metadata evolution
- [Disaster Readiness Test: Failover Blackhole SJC](https://dropbox.tech/infrastructure/disaster-readiness-test-failover-blackhole-sjc) - Data center disconnection test (2021)
- [The Scalable Fabric Behind Our Growing Data Center Network](https://dropbox.tech/infrastructure/the-scalable-fabric-behind-our-growing-data-center-network) - Network architecture
- [Dropbox S-1 Filing](https://www.sec.gov/Archives/edgar/data/1467623/000119312518055809/d451946ds1.htm) - Financial data and infrastructure cost savings (2018)
- [Magic Pocket: Dropbox's Exabyte-Scale Blob Storage System (QCon 2022)](https://www.infoq.com/presentations/magic-pocket-dropbox/) - Facundo Agriel conference talk
- [Dropbox Magic Pocket at Exabyte Scale (InfoQ 2023)](https://www.infoq.com/articles/dropbox-magic-pocket-exabyte-storage/) - Detailed architecture article by Facundo Agriel
- [Software Engineering Daily: Dropbox's Magic Pocket with James Cowling (2016)](https://softwareengineeringdaily.com/2016/05/17/dropboxs-magic-pocket-james-cowling/) - Podcast interview
- [SE Radio Episode 285: James Cowling on Distributed Storage (2017)](https://se-radio.net/2017/03/se-radio-episode-285-james-cowling-on-dropboxs-distributed-storage-system/) - Podcast interview
- [A look inside our sixth generation of server hardware](https://dropbox.tech/infrastructure/sixth-generation-server-hardware) - Scooby storage platform (2022)
- [Seventh-generation server hardware at Dropbox](https://dropbox.tech/infrastructure/seventh-generation-server-hardware) - Sonic storage platform, SMR fleet share (2025)
- [A Tale of Three Rust Codebases](https://news.convex.dev/a-tale-of-three-codebases/) - James Cowling's retrospective on Rust in Magic Pocket (2021)
- [Western Digital Case Study: Dropbox Magic Pocket with SMR HDDs](https://documents.westerndigital.com/content/dam/doc-library/en_us/assets/public/western-digital/collateral/case-study/case-study-dropbox-magic-pocket-achieves-exabyte-scale-with-smr-hdds.pdf) - Vendor case study
