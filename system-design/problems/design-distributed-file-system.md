---
title: Design a Distributed File System
description: "Designing a GFS/HDFS-style distributed file system: single-master metadata, large chunks, leases, rack-aware replication, erasure coding and a relaxed consistency model for petabyte-scale batch processing."
date: 2026-07-20
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", "distributed-systems", storage]
---
# Design a Distributed File System

A working design for a GFS/HDFS-style distributed file system: how a single master can hold the metadata for a petabyte cluster, how chunk servers serve hundreds of MB/s per client, how rack-aware replication survives correlated failures, and where the relaxed consistency model leaks into application code. The shape we end up with is the one [Google's GFS](https://research.google.com/archive/gfs-sosp2003.pdf) introduced and [HDFS](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/HdfsDesign.html) productized, with notes on where Colossus and Tectonic eventually had to break the model.

```mermaid
%% Diagram: High-level architecture — metadata path vs data path
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENTS["Clients\nReader · Writer · Appender"]

    subgraph MetadataLayer["Metadata layer"]
        MASTER["Master\n(NameNode)"]
        SHADOW["Standby master"]
        OPLOG[("Operation log\n+ checkpoints")]
    end

    subgraph StorageLayer["Storage layer"]
        PRIMARY["Primary chunk server\n(lease holder)"]
        REPLICAS["Secondary replicas\n(rack-aware)"]
    end

    CLIENTS -->|"1. Metadata RPC (small)"| MASTER
    MASTER -->|"2. Chunk locations + lease"| CLIENTS
    CLIENTS -->|"3. Bulk data path"| PRIMARY
    PRIMARY -->|"4. Pipelined replication"| REPLICAS
    MASTER <-->|"Op-log replication"| SHADOW
    MASTER --> OPLOG
```

*Metadata path is small and synchronous via the master; data path is bulk and direct between client and chunk servers, with replication pipelined inside the storage layer.*

## Key decisions

The core tension is between **metadata scalability** (how many files and chunks one place can track) and **data throughput** (how fast clients can move bytes once they know where to go).

| Decision            | Choice                              | Rationale                                              |
| ------------------- | ----------------------------------- | ------------------------------------------------------ |
| Metadata management | Single master                       | Simplifies placement, enables global optimization      |
| Chunk size          | 64 MB (GFS) / 128 MB (HDFS default) | Amortizes metadata overhead, optimizes for large files |
| Replication         | 3 replicas, rack-aware              | Survives a rack failure with one cross-rack hop        |
| Consistency         | Relaxed (defined regions)           | Enables concurrent appends, simplifies implementation  |
| Write model         | Append-mostly                       | Avoids random-write coordination, enables atomic appends |

The price of these choices:

- A single master caps metadata throughput at thousands of operations per second: fine for batch workloads, painful for many-small-files workloads.[^gfs-paper]
- Large chunks suit neither small files nor small hot files, which pile reads onto a few chunk servers.
- Relaxed consistency pushes deduplication and validation into application code.

## Requirements

### Functional Requirements

| Requirement            | Priority | Notes                                   |
| ---------------------- | -------- | --------------------------------------- |
| File creation/deletion | Core     | Hierarchical namespace                  |
| Large file read        | Core     | Multi-GB to TB files, sequential access |
| Large file write       | Core     | Streaming writes, immutable after close |
| Record append          | Core     | Multiple clients appending concurrently |
| Snapshot               | Extended | Point-in-time copy for backups          |
| Namespace operations   | Extended | Rename, move, permissions               |
| Small file support     | Extended | Not optimized, but functional           |

### Non-Functional Requirements

| Requirement      | Target                    | Rationale                                    |
| ---------------- | ------------------------- | -------------------------------------------- |
| Availability     | 99.9% (3 nines)           | Batch processing tolerates brief outages     |
| Read throughput  | 100+ MB/s per client      | Saturate network, not disk                   |
| Write throughput | 50+ MB/s per client       | Pipeline replication caps single-client write speed |
| Append latency   | p99 < 100 ms              | Real-time log ingestion                      |
| Durability       | 99.9999%+                 | Survive multiple simultaneous failures       |
| Recovery time    | Full redundancy within ~1 h of declaring a node dead | Re-replication must not overwhelm the cluster; chunks down to one replica go first |

### Scale Estimation

> [!NOTE]
> All numbers below are sized for a "large but ordinary" deployment in the GFS/HDFS lineage — not for hyperscale (Colossus, Tectonic) which use distributed metadata.

**Data and cluster size:**

- 10 million files, average 1 GB → 10 PB of data, 30 PB with 3× replication.
- 12 × 4 TB disks per server → 48 TB raw per server.
- About 1,000 chunk servers hold 30 PB at roughly 63% full. The design should grow to 5,000 servers (240 PB raw, 80 PB usable).

**Master memory:**

- 16 chunks per 1 GB file at 64 MB → 160 million chunks.
- The GFS master stores **less than 64 bytes of metadata per chunk** and **less than 64 bytes per file** (prefix-compressed namespace),[^gfs-metadata] so about 11 GB at this scale. A 64 GB master has room for roughly 5× as many files of this size.
- Filling all 5,000 servers with such files would mean about 1.25 billion chunks and 80 GB of chunk metadata: a bigger master, larger chunks or larger files.

**Traffic:**

- Concurrent clients: 10,000, read-heavy (about 90% reads).
- Aggregate read throughput: 10,000 × 100 MB/s = 1 TB/s, or about 1 GB/s per server across 1,000 servers.
- Aggregate write throughput: 1,000 × 50 MB/s = 50 GB/s, which is 150 GB/s on disk after replication.

**Metadata operations:**

- 1 TB/s of 64 MB chunks is about 16,000 chunk reads per second. One lookup RPC per chunk would be too much for a single master.
- Clients ask for many chunks at once and cache the answers. GFS clients typically request several chunks in one call, and the master may volunteer the ones that follow.[^gfs-metadata-interaction]
- At 1 GB per file, 1 TB/s is about 1,000 whole-file reads per second. With one open and one batched lookup each, the master sees a few thousand RPCs per second, plus about 330 heartbeats per second from 1,000 servers.

## Choosing a metadata architecture

### Path A: Single Master (GFS Model)

**Best when:**

- Metadata operations are not the bottleneck (batch processing).
- Simplicity and operational ease are priorities.
- Global optimization of chunk placement is valuable.
- File count is under 100 million.

**Architecture:**

```mermaid
%% Diagram: Single-master GFS-style architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Master["Single Master (in-memory metadata)"]
        NS["Namespace tree"]
        FCM["File → chunk mapping"]
        CL["Chunk → server locations\n(rebuilt from heartbeats)"]
    end

    subgraph ChunkServers["Chunk servers (1000s)"]
        CS1["Server 1"]
        CS2["Server 2"]
        CSN["Server N"]
    end

    Client -->|"Metadata ops"| Master
    Client -->|"Data ops (read/write)"| CS1 & CS2 & CSN
    CS1 & CS2 & CSN -->|"Heartbeat + chunk report"| Master
```

*Single-master GFS-style architecture. Chunk locations are not persisted; the master rebuilds them from chunk-server heartbeats on startup.*

**Key characteristics:**

- All metadata in the master's memory.
- Chunk locations not persisted — rebuilt from heartbeats on startup.[^gfs-locations]
- Operation log replicated to other machines; GFS adds read-only shadow masters that follow it.
- Clients cache chunk locations heavily, so the master rarely sees a request per byte.

**Trade-offs:**

- Simple design, easy to reason about.
- Global knowledge enables optimal placement and rebalancing.
- Single coordination point makes lease and ordering decisions trivial.
- Memory footprint of metadata limits practical file count.
- Single CPU on the master limits metadata ops to a few thousand per second.[^gfs-paper]
- The master is a single point of failure (mitigated by a standby with manual or automated promotion).

**Real-world example:** GFS (2003-2010) used this model. The 2003 paper reports clusters of more than 1,000 storage nodes and over 300 TB; as clusters grew further the single master's metadata limits became painful, and Google eventually replaced it with [Colossus](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system).

### Path B: Federated Masters (HDFS Federation)

**Best when:**

- Multiple independent workloads share infrastructure.
- File count exceeds single-master memory limits.
- Namespace isolation is desirable.
- Gradual scaling without re-architecture is needed.

**Architecture:**

```mermaid
%% Diagram: HDFS Federation — independent namespaces, shared block pool
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Federation["NameNode tier"]
        NN1["NameNode 1\n(Namespace A)"]
        NN2["NameNode 2\n(Namespace B)"]
        NN3["NameNode 3\n(Namespace C)"]
    end

    subgraph SharedStorage["Shared DataNodes (multi-block-pool)"]
        DN1["DataNode 1\nBlock Pool A,B"]
        DN2["DataNode 2\nBlock Pool A,C"]
        DN3["DataNode 3\nBlock Pool B,C"]
    end

    NN1 --> DN1 & DN2
    NN2 --> DN1 & DN3
    NN3 --> DN2 & DN3
```

*HDFS Federation partitions the namespace across independent NameNodes. DataNodes are shared but block pools are private per NameNode, so there is no cross-namespace coordination.*

**Key characteristics:**

- Each NameNode manages an independent namespace.
- Block pools are isolated per NameNode.
- DataNodes serve all NameNodes.
- No coordination between NameNodes, by design.[^hdfs-federation]

**Trade-offs:**

- Scales metadata horizontally by partitioning the namespace.
- Namespace isolation is convenient for multi-tenancy.
- Incremental scaling — add a NameNode without re-balancing data.
- No cross-namespace operations (hardlinks, atomic moves).
- Uneven utilization across namespaces requires manual rebalancing.
- Clients must know which NameNode owns a path (typically via [ViewFs](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/ViewFs.html)).

**Real-world example:** HDFS Federation shipped in the Hadoop 2.x line (2012).

### Path C: Distributed Metadata (Colossus / Tectonic Model)

**Best when:**

- Exabyte-scale storage is required.
- Billions of files are expected.
- Multi-tenancy with strong isolation is critical.
- The team is comfortable operating a sharded transactional store.

**Architecture:**

```mermaid
%% Diagram: Colossus / Tectonic-style distributed metadata architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph MetadataService["Metadata service"]
        CURATOR["Curators\n(stateless control plane)"]
        BTABLE[("BigTable / Spanner\n(metadata store)")]
    end

    subgraph StorageService["Storage service"]
        CUSTODIAN["Custodians\n(background: GC, balance, RAID)"]
        DSERVER["D servers\n(disks behind RPC)"]
    end

    Client -->|"Metadata RPC"| CURATOR
    CURATOR --> BTABLE
    Client -->|"Data RPC"| DSERVER
    CUSTODIAN --> DSERVER
```

*Colossus and Tectonic both push metadata into a sharded store. The diagram uses Colossus names: curators (control plane) and D servers (storage), both horizontally scalable.*

**Key characteristics:**

- Metadata in a sharded transactional store ([BigTable](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system) for Colossus, a custom layer for Tectonic).
- Curators are stateless and scale horizontally.
- Custodians handle background operations (GC, balance, RAID/RS reconstruction).
- D servers expose disks behind a thin RPC.

**Trade-offs:**

- Exabyte scale, billions of files.
- No single point of failure.
- True horizontal scaling for both metadata and data.
- Multi-layer architecture is harder to operate and debug.
- Higher latency on cold metadata paths (hop through curator → BigTable).
- Requires operational maturity around sharded stores.

**Real-world examples:**

- **Google Colossus** has been the production successor to GFS since the early 2010s. It keeps the file system metadata in BigTable behind a tier of **curators**; **D servers** expose disks over RPC and **custodians** handle background durability and balancing. Google says this let Colossus scale "over 100x" beyond the largest GFS clusters.[^colossus]
- **Facebook's Tectonic** (FAST '21) consolidated Haystack, f4 and HDFS into one multi-tenant file system. One reported cluster had about 1.59 EB of capacity (about 1.25 EB used) across 4,208 storage nodes, holding 10.7 billion files and 15 billion blocks. Blob storage's effective replication factor is about 2.8× (Haystack's was 5.3×), encodings include `RS(10,4)` for warm blobs and `RS(9,6)` for long-lived warehouse data, and "hedged quorum" writes reserve 19 nodes and commit to the first 15 that respond.[^tectonic]

### Path Comparison

| Factor              | Single Master    | Federation              | Distributed  |
| ------------------- | ---------------- | ----------------------- | ------------ |
| Files               | ~100 M           | ~1 B (sum of namespaces) | Billions+   |
| Metadata ops/sec    | Low thousands   | Low thousands × N namespaces | 100K+   |
| Complexity          | Low              | Medium                  | High         |
| Cross-namespace ops | N/A              | No                      | Yes          |
| Operational burden  | Low              | Medium                  | High         |
| Best for            | Most deployments | Large enterprises       | Hyperscalers |

The rest of this note designs **Path A**. It is the foundational model that later systems inherit from, it is enough for clusters up to roughly 100 million files, and its mechanisms (leases, pipelined writes, rack placement, lazy garbage collection) carry over almost unchanged to federated and distributed designs.

## High-Level Design

### Component Overview

```mermaid
%% Diagram: Full component overview — client, master tier, storage tier, control plane
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph ClientLib["Client library"]
        CACHE["Chunk location cache"]
        LEASE["Lease tracking"]
        BUFFER["Write buffer"]
    end

    subgraph MasterCluster["Master cluster"]
        PRIMARY["Primary master"]
        SHADOW1["Standby master 1"]
        SHADOW2["Standby master 2"]
        OPLOG[("Operation log")]
        CKPT[("Checkpoints")]
    end

    subgraph ChunkServers["Chunk-server pool (rack-aware)"]
        direction TB
        RACK1["Rack 1\nCS1, CS2, CS3"]
        RACK2["Rack 2\nCS4, CS5, CS6"]
        RACK3["Rack 3\nCS7, CS8, CS9"]
    end

    subgraph Monitoring["Background services"]
        HB["Heartbeat collector"]
        REBALANCER["Chunk rebalancer"]
        GC["Garbage collector"]
    end

    ClientLib -->|"Metadata"| PRIMARY
    ClientLib -->|"Data"| RACK1 & RACK2 & RACK3
    PRIMARY --> OPLOG --> SHADOW1 & SHADOW2
    PRIMARY --> CKPT
    RACK1 & RACK2 & RACK3 -->|"Heartbeat"| HB
    HB --> PRIMARY
```

*A metadata mutation is acknowledged only after it is in the operation log locally and on the standbys; client traffic splits into a small metadata path and a bulk data path.*

### Master Server

The master manages all filesystem metadata and coordinates cluster-wide decisions.

**Responsibilities:**

- Namespace management (directory tree, file metadata).
- File-to-chunk mapping.
- Chunk-replica placement decisions.
- Lease management for write coordination.
- Garbage collection of orphaned chunks.
- Re-replication of under-replicated chunks.

**Design decisions:**

| Decision         | Choice                      | Rationale                                         |
| ---------------- | --------------------------- | ------------------------------------------------- |
| Metadata storage | In-memory                   | Sub-millisecond lookups; metadata is small per item |
| Persistence      | Operation log + checkpoints | Crash-consistent recovery, fast replay            |
| Chunk locations  | Not persisted               | Rebuilt from heartbeats in 30–60 s on startup     |
| Failover         | Standby masters, operator-triggered | Manual promotion avoids the split-brain footguns of automatic failover |

**Memory footprint (GFS-style, ~64 bytes/chunk and ~64 bytes/file):**[^gfs-metadata]

| Metadata                      | Per item            | At 100 M files / 500 M chunks |
| ----------------------------- | ------------------- | ----------------------------- |
| Namespace entries (compressed) | ~64 bytes/file      | ~6 GB                         |
| File → chunk mapping           | ~150 bytes/file (generous allowance for handles and attributes) | ~15 GB |
| Chunk metadata (handle, version, replicas) | ~64 bytes/chunk | ~32 GB                |
| **Total**                     |                     | **~53 GB (too tight for 64 GB; provision 128 GB)** |

> [!NOTE]
> The 100 M file column assumes 5 chunks per file on average. The 64 bytes/chunk figure is GFS's; a naive Go struct with replica slices and lease state is larger, so hold it compactly. The budget also assumes prefix-compressed paths, not a string per node.

### Chunk Server

A chunk server stores chunks as local files and serves read/write requests.

**Responsibilities:**

- Store chunks as files on local disks (one chunk = one file).
- Serve reads directly to clients.
- Accept writes and forward in the replication pipeline.
- Report chunk inventory via heartbeat.
- Compute and verify checksums.
- Participate in re-replication.

**Design decisions:**

| Decision           | Choice                      | Rationale                             |
| ------------------ | --------------------------- | ------------------------------------- |
| Chunk storage      | Local filesystem (ext4 / XFS) | Leverage OS page cache; nothing to invent |
| Checksumming       | 64 KB blocks, 32-bit CRC    | GFS default; HDFS uses CRC32C with `dfs.bytes-per-checksum=512` so SSE4.2 / `crc32c` instructions can verify in hardware[^checksums] |
| Heartbeat interval | 3 seconds                   | HDFS default; balance failure detection vs. overhead[^hdfs-heartbeat] |
| Block report       | Incremental reports (deltas) + full report every 6 h | Avoid resending the full inventory[^hdfs-blockreport] |

**Disk layout:**

```text title="chunk server disk layout"
/data/
├── disk1/
│   ├── chunks/
│   │   ├── chunk_abc123.dat    # 64 MB chunk data
│   │   ├── chunk_abc123.crc    # Checksums (4 KB for 64 MB at 64 KB blocks)
│   │   └── chunk_def456.dat
│   └── meta/
│       └── chunk_inventory.db  # Local SQLite for chunk metadata
├── disk2/
│   └── chunks/
└── disk12/
    └── chunks/
```

### Client Library

The client library provides the file-system interface and absorbs most of the distributed complexity.

**Responsibilities:**

- Translate file operations into master and chunk-server RPCs.
- Cache chunk locations (the single biggest reduction in master load).
- Buffer writes for efficiency.
- Handle retries and replica failover.
- Implement record-append semantics.

**Design decisions:**

| Decision              | Choice                         | Rationale                   |
| --------------------- | ------------------------------ | --------------------------- |
| Location cache        | LRU, ~10 K entries, 10-min TTL | Repeat I/O on a chunk needs no master round trip |
| Write buffer          | 64 MB (one chunk)              | Batch small writes          |
| Retry policy          | Exponential backoff, 3 retries | Handle transient replica or network failures |
| Checksum verification | On read                        | Catch corruption before returning data |

## API Design

### Master Server API

#### File Operations

**Create file:**

```text
CreateFile(path: string, replication: int) → FileHandle
```

- Validates path, creates namespace entry.
- Does not allocate chunks (lazy allocation on first append).
- Returns a handle the client can carry across calls.

**Open file:**

```text
OpenFile(path: string, mode: READ|WRITE|APPEND) → FileHandle
```

- Leases are per chunk, not per file: the master grants one to a replica when a chunk is about to be mutated (see [Leases and chunk versions](#leases-and-chunk-versions)).
- Returns current chunk locations for the working set.

**Delete file:**

```text
DeleteFile(path: string) → void
```

- Renames the file into a hidden, timestamped form.
- Actual chunk deletion is deferred to garbage collection (3-day default in GFS).[^gfs-gc]

#### Chunk Operations

**Get chunk locations:**

```text
GetChunkLocations(file: FileHandle, chunkIndex: int) → ChunkInfo
```

Response:

```json title="ChunkInfo response"
{
  "chunkId": "chunk_abc123",
  "version": 42,
  "replicas": [
    { "server": "cs1.example.com:9000", "rack": "rack1" },
    { "server": "cs4.example.com:9000", "rack": "rack2" },
    { "server": "cs7.example.com:9000", "rack": "rack2" }
  ],
  "primary": "cs4.example.com:9000",
  "leaseExpiry": "2026-04-21T10:05:00Z"
}
```

**Add chunk:**

```text
AddChunk(file: FileHandle) → ChunkInfo
```

- Allocates a new chunk handle.
- Picks replica servers (rack-aware).
- Grants a lease to one replica as primary.

### Chunk Server API

**Read chunk:**

```text
ReadChunk(chunkId: string, offset: int, length: int) → bytes
```

- Verifies checksum before returning data.
- On checksum mismatch, returns an error and reports the bad chunk to the master so the client can retry another replica.

**Write chunk:**

```text
WriteChunk(chunkId: string, offset: int, data: bytes, replicas: []Server) → void
```

- Accepts data (already pushed via the data pipeline), writes to disk.
- The primary forwards the write command to all secondaries, which apply it in the primary's order.
- Returns success only when all replicas acknowledge.

**Append chunk:**

```text
AppendChunk(chunkId: string, data: bytes) → (offset: int, error)
```

- Primary determines the offset.
- Broadcasts the assigned offset to replicas.
- Returns the offset where data was appended.
- If the chunk does not have space, returns `ChunkFull` and forces the client to retry on a freshly allocated chunk.

### Client API (User-Facing)

```python title="dfs.py"
class DistributedFileSystem:
    def create(path: str, replication: int = 3) -> File: ...
    def open(path: str, mode: str = "r") -> File: ...
    def delete(path: str) -> None: ...
    def rename(src: str, dst: str) -> None: ...
    def list(path: str) -> list["FileInfo"]: ...
    def mkdir(path: str) -> None: ...
    def exists(path: str) -> bool: ...

class File:
    def read(size: int = -1) -> bytes: ...
    def write(data: bytes) -> int: ...
    def append(data: bytes) -> int: ...  # returns offset
    def seek(offset: int) -> None: ...
    def close(self) -> None: ...
```

## Data Modeling

### Master Metadata Structures

**Namespace (in-memory tree):**

```go title="namespace.go"
type NamespaceNode struct {
    Name        string
    IsDirectory bool
    Children    map[string]*NamespaceNode  // For directories
    FileInfo    *FileMetadata               // For files
    Parent      *NamespaceNode

    Owner       string
    Group       string
    Permissions uint16
}

type FileMetadata struct {
    FileID      uint64
    Size        int64
    Replication int
    ChunkSize   int64  // Usually 64 MB (GFS) or 128 MB (HDFS)
    Chunks      []ChunkHandle
    CreatedAt   time.Time
    ModifiedAt  time.Time
}
```

**Chunk mapping (in-memory hash table):**

```go title="chunk_table.go"
type ChunkHandle uint64

type ChunkMetadata struct {
    Handle      ChunkHandle
    Version     uint64           // Bumped on each new lease; detects stale replicas
    Replicas    []ChunkServerID  // Current replica locations
    Primary     ChunkServerID    // Current lease holder
    LeaseExpiry time.Time
}

var chunkTable map[ChunkHandle]*ChunkMetadata
```

### Operation Log Format

The append-only log (plus checkpoints of it) is the only persistent record of metadata; the in-memory state is recovered by loading the latest checkpoint and replaying what follows. The master answers a mutating request only after the log record is flushed to disk locally and on remote replicas, and it batches records to make those flushes cheaper.[^gfs-oplog]

```text title="operation log entries"
[Timestamp][OpType][OpData]

[1706900000][CREATE_FILE]["/logs/2024/app.log", replication=3]
[1706900001][ADD_CHUNK][fileId=12345, chunkHandle=67890, version=1]
[1706900002][UPDATE_REPLICAS][chunkHandle=67890, replicas=[cs1,cs4,cs7]]
[1706900003][DELETE_FILE]["/tmp/old_file.dat"]
```

**Compaction:**

- Checkpoint: serialize the full in-memory state to disk in a B-tree-like format that can be `mmap`-ed on recovery.
- Truncate log entries before the checkpoint.
- Frequency: every 1 M operations or 1 hour, whichever comes first.

### Chunk Server Local Storage

**Chunk file format:**

```json title="chunk_<handle>.meta"
{
  "handle": 67890,
  "version": 42,
  "size": 67108864,
  "checksums": [
    {"offset": 0,     "crc32c": "a1b2c3d4"},
    {"offset": 65536, "crc32c": "e5f6a7b8"}
  ],
  "createdAt": "2026-04-21T10:00:00Z"
}
```

The data lives in `chunk_<handle>.dat` (≤ 64 MB), and one checksum per 64 KB block is stored alongside it.[^checksums]

### Heartbeat Protocol

**Chunk server → Master (every 3 seconds):**

```json title="heartbeat → master"
{
  "serverId": "cs1.example.com:9000",
  "timestamp": 1706900000,
  "diskUsage": {
    "total": 48000000000000,
    "used": 32000000000000,
    "available": 16000000000000
  },
  "chunkReports": [
    { "handle": 67890, "version": 42, "size": 67108864 },
    { "handle": 67891, "version": 15, "size": 33554432 }
  ],
  "corruptChunks": [67892],
  "load": {
    "readOps": 150,
    "writeOps": 20,
    "networkBytesIn": 1073741824,
    "networkBytesOut": 5368709120
  }
}
```

**Master → Chunk server (response):**

```json title="heartbeat ← master"
{
  "commands": [
    { "type": "DELETE", "chunks": [67893, 67894] },
    { "type": "REPLICATE", "chunk": 67895, "target": "cs5.example.com:9000" },
    { "type": "REPORT_FULL", "reason": "version_mismatch" }
  ]
}
```

> [!NOTE]
> In HDFS, block deltas go to the NameNode as incremental block reports (a separate RPC from the heartbeat), while a full block report is sent only every 6 hours by default (`dfs.blockreport.intervalMsec`).[^hdfs-blockreport] Without this split, full inventory reporting would dominate NameNode load on large clusters. The heartbeat JSON above is this design's simplification, not the HDFS wire format.

## Low-Level Design

### Read Operation Flow

Reads are the common case (90% of cluster traffic in batch workloads) and are designed to keep the master out of the byte path entirely.

```mermaid
%% Diagram: GFS-style read — client cache, master fallback, checksum verify
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client
    participant Cache as Client cache (LRU)
    participant Master
    participant CS1 as Closest CS
    participant CS2 as Alt CS

    Client->>Cache: 1. Lookup(file, chunkIndex)
    alt Cache hit (warm)
        Cache-->>Client: Locations + version (cached)
    else Cache miss
        Client->>Master: 2. GetChunkLocations(file, chunkIndex)
        Master-->>Client: ChunkInfo{replicas, version}
        Client->>Cache: Store (TTL 10 min)
    end

    Client->>CS1: 3. ReadChunk(handle, offset, len, version)
    CS1->>CS1: Verify CRC32C per 64 KB block
    alt OK
        CS1-->>Client: Bytes
    else Checksum mismatch / stale version
        CS1-->>Client: Error + report bad chunk to master
        Client->>CS2: 4. Retry on alt replica
        CS2-->>Client: Bytes
        Note over Master: Master schedules re-replication<br/>and deletion of the bad replica
    end
```

*Cached chunk locations let a healthy client read at line rate without talking to the master; only cache misses, version drift or checksum errors fall back to the metadata path.*

**Why this shape works:**

- The location cache turns the master into a control-plane participant, not a per-byte one: clients fetch locations for consecutive chunks up front and hit the cache afterwards.
- Each replica self-verifies CRC32C against its own checksum file before returning bytes; corruption is detected at the chunk server, not by the master.
- On checksum mismatch or stale chunk version, the client transparently retries another replica and the master is told to re-replicate the bad copy on the next heartbeat (see [Failure Handling](#failure-handling)).
- Reads can target **any** replica — there is no read leader. The client typically picks the network-closest one (rack-local first), which is what makes data locality so valuable for MapReduce / Spark schedulers.

### Write Operation Flow

#### Standard Write

```mermaid
%% Diagram: GFS-style write — separate data pipeline from control flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client
    participant Master
    participant Primary as Primary CS
    participant Sec1 as Secondary CS1
    participant Sec2 as Secondary CS2

    Client->>Master: 1. Open / AddChunk(file)
    Master->>Master: Pick replicas (rack-aware)
    Master->>Master: Grant lease to primary
    Master-->>Client: ChunkInfo{primary, secondaries, version}

    Note over Client,Sec2: Data flow — pipelined nearest-first
    Client->>Primary: 2. Push data (closest replica)
    Primary->>Sec1: 2a. Forward bytes
    Sec1->>Sec2: 2b. Forward bytes
    Note over Primary,Sec2: All replicas buffer in LRU memory<br/>and acknowledge receipt

    Note over Client,Sec2: Control flow — primary serializes
    Client->>Primary: 3. WriteChunk(offset)
    Primary->>Primary: Apply locally
    Primary->>Sec1: 4. Write at offset
    Primary->>Sec2: 4. Write at offset
    Sec1-->>Primary: 5. Ack
    Sec2-->>Primary: 5. Ack
    Primary-->>Client: 6. Success (or partial failure)
```

*Decoupling data flow (chained pipeline) from control flow (a single primary choosing the order) is what lets GFS-style writes use each link fully without sacrificing replica consistency.*

**Why separate data push from write command:**

1. Data flows through a chain (each server forwards while still receiving), so every machine spends its full outbound bandwidth on one destination instead of splitting it. Transferring `B` bytes to `R` replicas takes about `B/T + R·L` (throughput `T`, per-hop latency `L`): about 80 ms for 1 MB on the 100 Mbps links of the GFS paper.[^gfs-dataflow]
2. The client sends the write command only after every replica has the data. The command is small and serialized at the primary, which orders concurrent writers without involving the master.
3. Pushed-but-not-applied data is cheap to discard or retry on failure.

#### Leases and chunk versions

Ordering writes through a primary only works if there is exactly one primary, and reads are only safe if a replica that missed writes can be spotted. Two mechanisms do that.[^gfs-leases]

- **Leases.** The master grants one replica a lease with a 60-second initial timeout. The primary can keep extending it through heartbeats while the chunk is being mutated. If the master loses contact with a primary, it waits for the lease to expire before granting a new one, so a partitioned old primary and a new one never act at the same time.
- **Version numbers.** Each new lease bumps the chunk's version, which the master and the reachable replicas persist before any client hears about the lease. A replica that was offline misses the bump. When its server returns and reports its chunks, the master sees the old number, stops handing that replica to clients and garbage-collects it. If a server reports a higher version than the master has, the master assumes its own grant failed partway and adopts the higher one.

A client with cached locations can still read a stale replica until the cache entry expires or the file is reopened. For append-only files that usually means an early end of chunk, not wrong bytes; the retry fetches fresh locations.

#### Record Append

Atomic record append is the key differentiator from a traditional file system.

```mermaid
%% Diagram: Atomic record append — primary-chosen offset, at-least-once
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C1 as Client 1
    participant C2 as Client 2
    participant P as Primary CS
    participant S as Secondary CS

    Note over C1,S: Both clients append concurrently to the same chunk
    C1->>P: AppendChunk(data1)
    C2->>P: AppendChunk(data2)

    P->>P: If chunk would exceed 64 MB →\npad to chunk boundary, return ChunkFull
    P->>P: Assign offset1, offset2 in serial order

    P->>S: Apply data1 @ offset1
    P->>S: Apply data2 @ offset2
    S-->>P: Acks
    P-->>C1: Success @ offset1
    P-->>C2: Success @ offset2

    Note over C1,S: Failure mid-pipeline → at-least-once retry,\nresulting in defined regions + inconsistent padding
```

*Record append's at-least-once contract is the unusual but pragmatic guarantee that lets concurrent producers append to the same log without taking a distributed lock.*

GFS caps a single record append at one quarter of the chunk size (16 MB), so padding a chunk that cannot take the next record wastes a bounded amount of space.[^gfs-append]

**Append semantics:**

- **At-least-once guarantee:** if append returns success, the data is durably stored on every replica.
- **Atomicity:** each record is all-or-nothing within its assigned offset.
- **Ordering:** the primary determines the global order on this chunk.
- **Duplicates possible:** if any replica fails, or the acknowledgement is lost, the client retries and replicas that already had the record now hold it twice.

**Handling append failures:**

```text title="record-append failure handling"
If a replica fails during an append:
1. Primary returns failure to the client.
2. Client retries (may land on a freshly allocated chunk if the current one was padded to ChunkFull).
3. Some replicas may already have the data, some may not.
4. Result: a "defined" region followed by an "inconsistent" padding stretch, then the retry.
```

### Consistency Model

GFS-style file systems use a **relaxed consistency model**:[^gfs-consistency]

| After Operation            | Consistent | Defined              |
| -------------------------- | ---------- | -------------------- |
| Write (single client)      | Yes        | Yes                  |
| Write (concurrent clients) | Yes        | No (interleaved)     |
| Record append (success)    | Yes        | Yes (at some offset, interspersed with inconsistent regions) |
| Any failed mutation        | No         | No                   |

**Definitions:**

- **Consistent:** all replicas have identical bytes at this offset.
- **Defined:** the bytes reflect exactly one client's write — i.e., neither torn nor interleaved with another writer.

**Application implications:**

1. Writers should prefer record append over random writes.
2. Readers must handle:
   - Duplicate records — embed a unique ID and dedupe on read.
   - Partial / torn records — wrap each record in its own checksum.
   - Inconsistent padding — validate before processing.

**Example: log file with concurrent appenders:**

```text title="reader-side framing"
[Record 1: app_id=A, seq=1, checksum=valid]   ← Defined
[Record 2: app_id=B, seq=1, checksum=valid]   ← Defined
[Padding:  zeros or garbage]                  ← Inconsistent — skip
[Record 3: app_id=A, seq=2, checksum=valid]   ← Defined
[Record 1: app_id=A, seq=1, checksum=valid]   ← Duplicate — skip
```

### Namespace locking and snapshots

The master runs many namespace operations at once, so it locks paths, not the whole tree. GFS treats the namespace as a lookup table from full path to metadata, with a read-write lock per name. An operation on `/d1/d2/leaf` takes read locks on `/d1` and `/d1/d2`, then a read or write lock on `/d1/d2/leaf`. Creating two files in one directory needs only read locks on the directory, so they run in parallel, while renaming or snapshotting the directory takes its write lock and excludes both.[^gfs-locking]

Snapshots are copy-on-write:[^gfs-snapshot]

1. The master revokes outstanding leases on the affected chunks, so the next write has to come back to it.
2. It logs the operation and duplicates the metadata. The new files point at the same chunks.
3. On the first later write to a shared chunk (reference count above one), the master asks each server holding it to copy it locally into a new chunk, then grants a lease on the copy.

The copy stays on the same disks, so a snapshot of a huge tree costs almost nothing until data diverges.

### Replica Placement Algorithm

**Goals:**

1. Survive a rack failure.
2. Distribute load across racks.
3. Minimize cross-rack traffic for the bulk write path.

GFS spreads replicas across racks but does not strictly prescribe a "1 + 2" pattern; the master's placement policy considers free space, recent creates, and rack diversity.[^gfs-placement] A common practical layout is one replica on the writer-local rack and the remaining two on a single different rack — this gives one cross-rack hop in the pipeline and survives the loss of either rack.

```mermaid
%% Diagram: Rack-aware replica placement — survives rack failure with one cross-rack hop
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Rack1["Rack 1 (writer-local)"]
        R1A["Replica 1\n(closest to writer)"]
    end

    subgraph Rack2["Rack 2"]
        R2A["Replica 2"]
        R2B["Replica 3"]
    end

    subgraph Rack3["Rack 3"]
        SPACE["unused"]
    end

    Writer((Writer)) -->|"Push (intra-rack)"| R1A
    R1A -->|"Pipeline (cross-rack, 1 hop)"| R2A
    R2A -->|"Pipeline (intra-rack)"| R2B

    classDef ghost fill:transparent,stroke-dasharray:4 3
    class SPACE ghost
```

*Placing the second and third replicas in the same rack is a deliberate trade: two copies share a failure domain, but cross-rack write traffic halves compared with three racks.*

```python title="placement.py"
def select_replicas(num_replicas: int, client_rack: Rack) -> list[Server]:
    replicas: list[Server] = []

    # First replica: writer-local rack if the client is a chunk server,
    # otherwise the least-loaded server cluster-wide.
    if client_is_chunk_server and has_capacity(client_rack):
        replicas.append(select_server(client_rack))
    else:
        replicas.append(select_least_loaded_server())

    # Second replica: a different rack.
    rack2 = select_different_rack(replicas[0].rack)
    replicas.append(select_server(rack2))

    # Third replica: same rack as the second to minimize cross-rack writes.
    replicas.append(select_server(rack2, exclude=replicas[1]))
    return replicas


def select_server(rack: Rack, exclude: Server | None = None) -> Server:
    candidates = [
        s for s in rack.servers
        if s != exclude
        and s.available_space > THRESHOLD
        and s.recent_creates < RATE_LIMIT
    ]
    return weighted_random(candidates, weight="available_space")
```

**Write bandwidth analysis:**

| Replica placement       | Cross-rack transfers per write |
| ----------------------- | ------------------------------ |
| All in one rack         | 0 (but no rack survival)       |
| Spread across 3 racks   | 2                              |
| 1 in rack A + 2 in rack B | 1                            |

The third option is the HDFS default: one cross-rack hop, full rack survival.

### Replication vs. Erasure Coding

3× replication is the right default for hot data on a GFS-style cluster, but at petabyte/exabyte scale the 200% storage tax on cold data becomes the dominant cost. Modern systems pair replication for hot writes with **Reed–Solomon erasure coding** for cold/sealed data:

- HDFS supports striped erasure coding since Hadoop 3.0 (`RS(6,3)` and `RS(10,4)` are the common policies).[^hdfs-ec]
- Tectonic's blob storage uses replicated partial-block appends for low latency, then re-encodes sealed blocks into `RS(10,4)`; its data warehouse instead writes full blocks already RS-encoded, typically `RS(9,6)` for long-lived data.[^tectonic]
- Colossus's custodians run RAID/Reed–Solomon reconstruction in the background with the same goal — store hot data replicated, sealed/cold data encoded.[^colossus]

```mermaid
%% Diagram: 3x replication vs RS(10,4) erasure coding — overhead and recovery cost
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Replication["3x replication (GFS / HDFS default)"]
        R_BLK["1 block (64 MB)"] --> R_R1["Replica 1"]
        R_BLK --> R_R2["Replica 2"]
        R_BLK --> R_R3["Replica 3"]
        R_NOTE["Storage overhead: 3.0x<br/>Repair: copy 1 full block<br/>Survives: 2 disk losses"]
    end

    subgraph EC["Reed–Solomon RS(10,4) (HDFS EC, Tectonic warm)"]
        E_FILE["1 stripe split into<br/>10 data shards (k=10)"] --> E_ENC["Encoder"]
        E_ENC --> E_D["10 data shards"]
        E_ENC --> E_P["4 parity shards (m=4)"]
        E_NOTE["Storage overhead: 1.4x<br/>Repair: read k=10 shards to rebuild 1<br/>Survives: 4 shard losses"]
    end

    subgraph Recovery["Reconstruction on shard loss"]
        LOST["Lost shard S_i"] --> READ["Read 10 surviving shards<br/>(network amplification ≈ 10x vs replication)"]
        READ --> SOLVE["Solve linear system<br/>over GF(2^8)"]
        SOLVE --> WRITE["Write rebuilt shard<br/>to a new node in the failure domain"]
    end
```

*EC trades 3× storage for ~1.4× at the cost of a 10× read amplification on every single-shard repair, which is why hot data stays replicated and only sealed, cold data is encoded.*

**Trade-off summary:**

| Dimension                  | 3× replication            | RS(10,4) erasure coding             |
| -------------------------- | ------------------------- | ----------------------------------- |
| Storage overhead           | 3.0×                      | 1.4×                                |
| Failures tolerated (block) | 2 replicas                | 4 shards                            |
| Single-shard repair I/O    | 1× block                  | 10× block (read all data shards)    |
| Write CPU                  | Negligible                | Parity computation in GF(2⁸)        |
| Best fit                   | Hot data, small reads     | Cold/sealed data, large sequential  |

> [!IMPORTANT]
> The 10× read amplification on EC repair is the operationally painful number. A bad disk in an RS(10,4) pool reads 10 surviving shards across the network to reconstruct the lost one — which is why EC clusters need rich placement constraints (locality groups, rack/zone diversity) and why hot data stays replicated.

### Failure Handling

#### Chunk Server Failure

```mermaid
%% Diagram: Re-replication after chunk-server failure
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Detect["1. Detect"]
        START["Heartbeat missed\n(cs.dead after timeout)"] --> MARK["Master marks\nserver dead"]
    end

    subgraph Plan["2. Plan"]
        SCAN["Walk chunk → server map\nfor failed server"] --> CHECK{"Replica count\nbelow target?"}
        CHECK -->|No| SKIP["Skip — no action"]
        CHECK -->|Yes| QUEUE["Queue with priority\n1. 1 surviving replica\n2. 2 surviving replicas\n3. Hot / blocking files"]
    end

    subgraph Recover["3. Recover"]
        COPY["Copy from healthy replica\nto a new chunk server"] --> THROTTLE["Throttle source bandwidth\nto protect production reads"]
        THROTTLE --> VERIFY["Verify checksum\n+ register new replica"]
    end

    Detect --> Plan
    QUEUE --> COPY
```

*Re-replication is throttled per source server: slower recovery is a deliberate trade so it does not crowd out production reads.*

**How long does recovery take?** A dead server in this design held about 30 TB. Because its chunks have replicas spread over the whole cluster, roughly a thousand servers can source the copies in parallel. Capped at 10 MB/s each (a design choice), that is about 10 GB/s, or 50 minutes for everything. Chunks with a single surviving copy are a tiny fraction and finish far sooner.

GFS measured the same shape at small scale: restoring one chunk server's 600 GB took 23.2 minutes with each clone capped at 6.25 MB/s, and after killing two servers, the 266 chunks left with one replica were back to two within 2 minutes.[^gfs-recovery]

> [!IMPORTANT]
> HDFS's NameNode does not declare a DataNode dead after a single missed heartbeat. The default eviction is `2 × dfs.namenode.heartbeat.recheck-interval (5 min) + 10 × dfs.heartbeat.interval (3 s) ≈ 10 min 30 s`,[^hdfs-heartbeat] which avoids re-replication storms during transient network blips at the cost of slower correctness recovery.

#### Master Failure

In GFS itself, shadow masters are read-only followers and a new master process is started from the replicated operation log.[^gfs-paper] The promotable standby used here is closer to HDFS High Availability, where a quorum of JournalNodes accepts writes from only one NameNode at a time, and DataNodes send heartbeats and block locations to every NameNode so the standby is already warm.[^hdfs-ha]

**Recovery process:**

1. **Detect**: monitoring detects primary failure.
2. **Promote**: an operator (or automation) promotes a standby, after making sure the old master can no longer write the log.
3. **Replay**: the standby applies any log entries it has not applied yet.
4. **Wait for chunk reports**: 30–60 s if chunk servers report only to the active master; near zero if they report to standbys too.
5. **Resume**: master accepts client requests.

**Recovery time breakdown:**

| Phase              | Duration                       |
| ------------------ | ------------------------------ |
| Detection          | 10–30 s                        |
| Promotion decision | Manual: minutes; automated: seconds |
| Log replay         | Seconds (incremental)          |
| Chunk reports      | 0–60 s                         |
| **Total**          | 1–5 min                        |

#### Data Corruption Detection

Each chunk server independently verifies checksums on read; the master never sees the bytes.

```python title="checksum.py"
BLOCK_SIZE = 64 * 1024  # 64 KB — GFS default

def write_chunk(chunk_id: str, data: bytes) -> None:
    checksums = [
        crc32c(data[i:i+BLOCK_SIZE])
        for i in range(0, len(data), BLOCK_SIZE)
    ]
    write_file(f"{chunk_id}.dat", data)
    write_file(f"{chunk_id}.crc", checksums)


def read_chunk(chunk_id: str, offset: int, length: int) -> bytes:
    first_block = offset // BLOCK_SIZE
    last_block = (offset + length - 1) // BLOCK_SIZE

    # Checksums cover whole blocks, so read every block the range touches.
    start = first_block * BLOCK_SIZE
    data = read_file(f"{chunk_id}.dat", start, (last_block + 1) * BLOCK_SIZE - start)
    checksums = read_file(f"{chunk_id}.crc")

    for i in range(first_block, last_block + 1):
        pos = i * BLOCK_SIZE - start
        if crc32c(data[pos:pos+BLOCK_SIZE]) != checksums[i]:
            raise CorruptionError(chunk_id, i)
    return data[offset - start:offset - start + length]
```

**Corruption handling:**

1. Chunk server reports the corrupt chunk to the master via heartbeat.
2. Master marks the replica as bad.
3. Master initiates re-replication from a healthy replica.
4. Chunk server deletes the corrupt copy.

### Garbage Collection

**Lazy deletion design (GFS):**[^gfs-gc]

1. `DELETE /path/file` → file renamed to a hidden, timestamped name (`.deleted_<timestamp>_<filename>`).
2. After ~3 days, the master removes the file metadata.
3. During heartbeat, the master tells chunk servers to delete orphaned chunks.

**Why a multi-day delay:**

- Allows recovery from accidental deletion.
- Batches deletion work, reducing master load.
- Lets the cluster amortize the GC scan over many heartbeats.

**Orphan detection:**

```python title="garbage_collector.py"
def garbage_collect() -> None:
    referenced_chunks: set[ChunkHandle] = set()
    for file in all_files():
        referenced_chunks.update(file.chunks)

    for chunk_id in chunk_server.reported_chunks:
        if chunk_id not in referenced_chunks:
            commands.append(DeleteChunk(chunk_id))
```

## Clients, tooling and monitoring

### Data locality for batch jobs

The file system exposes chunk locations so that schedulers such as MapReduce and Spark can move computation to the data.

```python title="locality.py"
def get_input_splits(file_path: str) -> list[InputSplit]:
    """Return splits with location hints for the scheduler."""
    file = master.lookup(file_path)
    splits: list[InputSplit] = []
    for chunk in file.chunks:
        locations = master.get_chunk_locations(chunk)
        splits.append(InputSplit(
            chunk_id=chunk.id,
            offset=0,
            length=chunk.size,
            preferred_locations=[loc.host for loc in locations],
        ))
    return splits
```

The payoff is large. The MapReduce paper reports that when large jobs run on a significant fraction of a cluster, "most input data is read locally and consumes no network bandwidth".[^mapreduce] Node-local is best, rack-local costs only the top-of-rack switch, and off-rack reads compete for the scarce bandwidth between racks.

### CLI and admin tools

HDFS is the easiest place to see these operations:

```bash title="HDFS CLI"
# File operations
hdfs dfs -put local_file.txt /data/file.txt
hdfs dfs -get /data/file.txt local_file.txt
hdfs dfs -ls /data/
hdfs dfs -rm /data/file.txt

# Admin operations
hdfs fsck /data                 # File system health check
hdfs balancer                   # Rebalance blocks across DataNodes
hdfs dfsadmin -report           # Cluster utilization
hdfs dfsadmin -safemode enter   # Maintenance mode (leave to exit)
```

### Monitoring

Starting thresholds to tune against your own cluster:

| Metric                  | Warning threshold | Critical threshold |
| ----------------------- | ----------------- | ------------------ |
| Under-replicated blocks | > 100             | > 1,000            |
| Corrupt blocks          | > 0               | > 10               |
| Dead nodes              | > 0               | > N × 0.05         |
| Capacity used           | > 70%             | > 85%              |
| Pending replications    | > 10,000          | > 100,000          |
| Master heap usage       | > 70%             | > 85%              |

## Infrastructure

### Cloud-Agnostic Components

| Component      | Purpose                    | Options                             |
| -------------- | -------------------------- | ----------------------------------- |
| Master storage | Operation log, checkpoints | Local SSD, NFS, cloud block storage |
| Chunk storage  | Data storage               | Local HDD/SSD arrays                |
| Network        | Data transfer              | 25–100 Gbps, leaf-spine topology    |
| Monitoring     | Health, metrics            | Prometheus, Grafana, Datadog        |
| Configuration  | Cluster config             | ZooKeeper, etcd, Consul             |

### Hardware Recommendations

**Master server:**

| Component | Specification        | Rationale                         |
| --------- | -------------------- | --------------------------------- |
| CPU       | 32+ cores            | Metadata operations are CPU-bound |
| Memory    | 128–256 GB           | All metadata in RAM               |
| Storage   | 2 × NVMe SSD (RAID 1) | Operation-log durability          |
| Network   | 25 Gbps              | Heartbeat + client metadata RPCs  |

**Chunk server:**

| Component | Specification      | Rationale                   |
| --------- | ------------------ | --------------------------- |
| CPU       | 8–16 cores         | I/O bound, not CPU bound    |
| Memory    | 64–128 GB          | OS page cache               |
| Storage   | 12–24 × 4–16 TB HDD | Cost-effective bulk storage |
| Network   | 25–100 Gbps        | Saturate disk throughput    |

### Capacity Planning

```text title="cluster sizing"
Raw capacity needed = Data size × Replication factor
                    = 100 PB × 3 = 300 PB

Servers needed = Raw capacity / Capacity per server
               = 300 PB / 48 TB = 6,250 servers

Network capacity = Expected throughput × Headroom
                 = 1 TB/s × 2 = 2 TB/s aggregate
                 = ~160 servers at 100 Gbps each (network-limited)
```

### AWS Reference Architecture

```mermaid
%% Diagram: AWS reference architecture for a 300-node deployment
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph MasterTier["Master tier (3 AZs, hot standby)"]
        M1["Primary master\ni3en.12xlarge"]
        M2["Standby master 1\ni3en.12xlarge"]
        M3["Standby master 2\ni3en.12xlarge"]
    end

    subgraph StorageTier["Storage tier (rack ≈ AZ)"]
        subgraph AZ1["AZ 1"]
            CS1["d3en.12xlarge × 100"]
        end
        subgraph AZ2["AZ 2"]
            CS2["d3en.12xlarge × 100"]
        end
        subgraph AZ3["AZ 3"]
            CS3["d3en.12xlarge × 100"]
        end
    end

    subgraph Network["Network"]
        VPC["VPC + cluster placement groups (one per AZ)"]
    end

    M1 & M2 & M3 --> VPC
    CS1 & CS2 & CS3 --> VPC
```

*Treating an AZ as a rack means losing an AZ is the failure the placement algorithm already handles. 300 of these servers are about 100 PB raw. The catch: every cross-rack write hop is now a cross-AZ hop, which AWS bills per gigabyte.*

**Instance selection (illustrative):**

| Role         | Instance      | vCPUs | Memory | Storage       | Network |
| ------------ | ------------- | ----- | ------ | ------------- | ------- |
| Master       | i3en.12xlarge | 48    | 384 GB | 4 × 7.5 TB NVMe | 50 Gbps |
| Chunk Server | d3en.12xlarge | 48    | 192 GB | 24 × 14 TB HDD  | 75 Gbps |

> [!TIP]
> For sustained workloads, self-hosted hardware can be substantially cheaper than equivalent cloud capacity; model it with your own utilisation, staffing and discount numbers. The cloud wins for short experiments and for letting someone else replace the dead disks.

## Limits and alternatives

The design's limits follow directly from its choices:

- **The master is the metadata bottleneck.** Federation or distributed metadata is the way out.
- **Small files hurt.** In HDFS every file, directory and block is an object in NameNode memory, at about 150 bytes each as a rule of thumb: 10 million one-block files cost about 3 GB, and a billion is not feasible.[^small-files] Pack small files into larger containers or use a system built for them.
- **No strong consistency for concurrent writes.** Acceptable for batch pipelines, painful for OLTP.

When the requirements look different, use something else:

| Requirement                          | Better choice                          |
| ------------------------------------ | -------------------------------------- |
| Many small files (millions of < 1 MB) | Object storage (S3, MinIO, Tigris)     |
| POSIX semantics + dynamic metadata partitioning | [CephFS](https://docs.ceph.com/en/latest/architecture/) (CRUSH + active-active MDS) |
| HPC parallel I/O at extreme bandwidth | [Lustre](https://wiki.lustre.org/Introduction_to_Lustre) (MDS/MDT metadata that can span multiple MDTs, OSS/OST data plane) |
| NFS-compatible elastic file storage in the cloud | [Amazon EFS](https://docs.aws.amazon.com/efs/latest/ug/whatisefs.html) |
| Content-addressed, peer-to-peer storage | [IPFS](https://docs.ipfs.tech/) / [Filecoin](https://docs.filecoin.io/) (CIDs, CAR files, retrieval markets) |
| Real-time random reads               | Key-value stores (Cassandra, DynamoDB) |
| Exabyte scale, billions of files     | Colossus / Tectonic-style distributed metadata |

## Terminology

| Term               | Definition                                                       |
| ------------------ | ---------------------------------------------------------------- |
| **Chunk**          | Fixed-size unit of file data (64–128 MB), called "block" in HDFS |
| **Master**         | Server managing metadata, called "NameNode" in HDFS              |
| **Chunk server**   | Server storing chunk data, called "DataNode" in HDFS             |
| **Lease**          | Time-limited grant for a primary chunk server to coordinate writes |
| **Operation log**  | Append-only journal of metadata changes for recovery             |
| **Checkpoint**     | Snapshot of in-memory metadata state                             |
| **Rack-aware**     | Placement strategy considering physical rack topology            |
| **Re-replication** | Process of copying chunks to restore replication factor          |

## References

**Original Papers:**

- [The Google File System (SOSP 2003)](https://research.google.com/archive/gfs-sosp2003.pdf) — Ghemawat, Gobioff, Leung.
- [HDFS Architecture Guide](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/HdfsDesign.html) — Apache Hadoop.

**Production Systems:**

- [A Peek Behind Colossus, Google's File System](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system) — Google Cloud Blog (2021).
- [How Colossus optimizes data placement for performance](https://cloud.google.com/blog/products/storage-data-transfer/how-colossus-optimizes-data-placement-for-performance) — Google Cloud Blog.
- [Facebook's Tectonic Filesystem: Efficiency from Exascale (FAST '21)](https://www.usenix.org/system/files/fast21-pan.pdf) — Pan et al.
- [Tectonic file system: Consolidating storage infra](https://engineering.fb.com/2021/06/21/data-infrastructure/tectonic-file-system/) — Meta Engineering (2021).
- [HDFS Federation](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/Federation.html).
- [HDFS High Availability with QJM](https://hadoop.apache.org/docs/stable/hadoop-project-dist/hadoop-hdfs/HDFSHighAvailabilityWithQJM.html).
- [HDFS Erasure Coding](https://hadoop.apache.org/docs/stable/hadoop-project-dist/hadoop-hdfs/HDFSErasureCoding.html).
- [Ceph: A Scalable, High-Performance Distributed File System (OSDI '06)](https://ceph.io/assets/pdfs/weil-ceph-osdi06.pdf) — Weil et al.; CRUSH + dynamic subtree partitioning.
- [Lustre Object Storage Service](https://wiki.lustre.org/Lustre_Object_Storage_Service_(OSS)) — striping, OSS/OST data plane.
- [Amazon EFS — How it works](https://docs.aws.amazon.com/efs/latest/ug/how-it-works.html) — managed NFSv4 in the cloud.

**Architecture Analysis:**

- [MIT 6.824: GFS Lecture Notes](https://pdos.csail.mit.edu/6.824/notes/l-gfs.txt).
- [GFS FAQ](https://pdos.csail.mit.edu/6.824/papers/gfs-faq.txt) — MIT PDOS.

[^gfs-paper]: Ghemawat, Gobioff, Leung. *The Google File System*, SOSP 2003. [research.google.com/archive/gfs-sosp2003.pdf](https://research.google.com/archive/gfs-sosp2003.pdf), §2.6 (metadata) and §6.2.4 (master load). The paper observed 200–500 operations per second on production masters and notes that, after namespace data-structure changes, the master could support many thousands of file accesses per second.
[^gfs-metadata-interaction]: GFS, §2.5 (chunk size and client–master interaction): "the client typically asks for multiple chunks in the same request and the master can also include the information for chunks immediately following those requested."
[^gfs-metadata]: GFS, §2.6.1: "the master maintains less than 64 bytes of metadata for each 64 MB chunk… Similarly, the file namespace data typically requires less than 64 bytes per file because it stores file names compactly using prefix compression."
[^gfs-locations]: GFS, §2.6.2: "the master does not keep a persistent record of which chunkservers have a replica of a given chunk. It simply polls chunkservers for that information at startup."
[^gfs-oplog]: GFS, §2.6.3, operation log and checkpoints.
[^gfs-leases]: GFS, §3.1 (leases and mutation order) and §4.5 (stale replica detection); §2.7 covers the stale-read window.
[^gfs-dataflow]: GFS, §3.2, data flow.
[^gfs-append]: GFS, §3.3, record append. GFS guarantees the data is written *at least once* atomically as a contiguous sequence of bytes at an offset chosen by GFS itself.
[^gfs-locking]: GFS, §4.1, namespace management and locking.
[^gfs-snapshot]: GFS, §3.4, snapshot.
[^gfs-recovery]: GFS, §6.2.5, recovery time.
[^mapreduce]: Dean and Ghemawat, [MapReduce: Simplified Data Processing on Large Clusters](https://research.google.com/archive/mapreduce-osdi04.pdf), OSDI 2004, §3.4.
[^small-files]: Tom White, [The Small Files Problem](https://blog.cloudera.com/the-small-files-problem/), Cloudera blog.
[^hdfs-ha]: Apache Hadoop, [HDFS High Availability Using the Quorum Journal Manager](https://hadoop.apache.org/docs/stable/hadoop-project-dist/hadoop-hdfs/HDFSHighAvailabilityWithQJM.html).
[^gfs-consistency]: GFS, §2.7 — consistency model.
[^gfs-placement]: GFS, §4.2 — chunk creation, re-replication, and rebalancing.
[^gfs-gc]: GFS, §4.4 — garbage collection. The hidden file is removed three days after the rename by default; the timeout is configurable.
[^checksums]: GFS, §5.2: "a chunk is broken up into 64 KB blocks. Each has a corresponding 32-bit checksum." HDFS uses CRC32C as the default `dfs.checksum.type` over a much smaller `dfs.bytes-per-checksum` of 512 bytes (see [`hdfs-default.xml`](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/hdfs-default.xml)), so the verification path can use SSE4.2 / ARM `CRC32C` instructions on every read.
[^hdfs-heartbeat]: Apache Hadoop, [`hdfs-default.xml`](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/hdfs-default.xml): `dfs.heartbeat.interval` defaults to `3` (seconds); DataNode death is declared after `2 × dfs.namenode.heartbeat.recheck-interval (5 min) + 10 × dfs.heartbeat.interval (3 s)`.
[^hdfs-blockreport]: Apache Hadoop, [`hdfs-default.xml`](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/hdfs-default.xml): `dfs.blockreport.intervalMsec` defaults to `21,600,000` ms (6 hours).
[^hdfs-federation]: Apache Hadoop, [HDFS Federation](https://hadoop.apache.org/docs/current/hadoop-project-dist/hadoop-hdfs/Federation.html). Introduced in Hadoop 2.0 (2012).
[^hdfs-ec]: Apache Hadoop, [HDFS Erasure Coding](https://hadoop.apache.org/docs/stable/hadoop-project-dist/hadoop-hdfs/HDFSErasureCoding.html). Striped Reed–Solomon erasure coding for HDFS shipped in Hadoop 3.0; built-in policies include `RS-6-3-1024k` and `RS-10-4-1024k`.
[^colossus]: Dean Hildebrand, Denis Serenyi. *A peek behind Colossus, Google's file system*, Google Cloud Blog (2021). [cloud.google.com/blog/.../a-peek-behind-colossus-googles-file-system](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system) — "Storing file metadata in BigTable allowed Colossus to scale up by over 100x over the largest GFS clusters."
[^tectonic]: Pan et al. *Facebook's Tectonic Filesystem: Efficiency from Exascale*, FAST '21. [usenix.org/system/files/fast21-pan.pdf](https://www.usenix.org/system/files/fast21-pan.pdf), Tables 2–3 — a single multi-tenant Tectonic cluster had ~1.59 EB of capacity across 4,208 storage nodes managing 10.7 B files and 15 B blocks; effective replication factor for blob storage is ~2.8x (§6.2).
