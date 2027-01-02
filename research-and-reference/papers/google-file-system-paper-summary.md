---
title: "Paper Summary: Google File System (GFS)"
description: "How GFS stored very large files on failure-prone commodity machines: one metadata master, 64 MB replicated chunks, primary leases, atomic record append and a deliberately relaxed consistency model."
date: 2025-01-20
lastVerified: 2027-01-02
tags: ["research-and-reference", papers]
---
# Paper Summary: Google File System (GFS)

[The Google File System](https://research.google/pubs/the-google-file-system/) (Ghemawat, Gobioff and Leung, SOSP 2003) describes the storage layer Google built for huge files on cheap machines. It is worth reading because of what it gives up: POSIX semantics, strong consistency and a distributed metadata layer. Each sacrifice buys a much simpler system.

## Assumptions that shape the design

- **Failure is normal.** With enough commodity disks and machines, something is always broken. Detection, fault tolerance and automatic repair have to be part of the system.
- **Files are huge.** Multi-gigabyte files are common. Small files are supported but not optimised for.
- **Writes are mostly appends.** Random writes are supported but rare.
- **Reads are mostly large and sequential,** with some small random reads.
- **Many clients append to one file at once,** for example as a producer-consumer queue. This needs atomicity without expensive locking.
- **Sustained bandwidth beats low latency.**

The interface looks familiar (create, delete, open, close, read, write) but does not implement POSIX. GFS adds two operations: **snapshot**, a cheap copy of a file or directory tree, and **record append**, a concurrent append without client-side locking.

## Architecture

```mermaid
flowchart LR
    C["Client library"] -->|"file name, chunk index"| M["Master"]
    M -->|"chunk handle, replica locations"| C
    C <-->|"chunk data"| S1["Chunkserver"]
    C <-->|"chunk data"| S2["Chunkserver"]
    M <-->|"heartbeats, instructions"| S1
    M <-->|"heartbeats, instructions"| S2
```

- A **file** is split into fixed-size **chunks** of 64 MB, each with an immutable 64-bit chunk handle.
- **Chunkservers** store chunks as ordinary Linux files. Each chunk is replicated, three times by default.
- A single **master** holds all metadata: the namespace, access control, the file-to-chunk mapping and chunk locations.
- **Clients** ask the master where data lives, cache the answer and then talk to chunkservers directly. File data never passes through the master.

Neither clients nor chunkservers keep a file data cache of their own. Streaming workloads would gain little from one, and chunkservers already get the Linux page cache.

### Why 64 MB chunks

Large for a file system, and deliberate:

- Clients ask the master for locations less often and can cache the locations for a multi-terabyte working set.
- A client can keep one TCP connection to a chunkserver busy for longer.
- The master has far less metadata, so it fits in memory.

The cost is hot spots on small files: a single-chunk file has only three servers behind it. The paper's example is an executable launched on hundreds of machines at once. The fix was a higher replication factor and staggered start times.

## Master metadata

The master keeps three things in memory:

| Metadata | Persisted by the master? |
| :--- | :--- |
| File and chunk namespaces | Yes, through the operation log |
| File-to-chunk mapping | Yes, through the operation log |
| Chunk replica locations | No, collected from chunkservers |

It stores less than 64 bytes per 64 MB chunk, and typically less than 64 bytes of namespace data per file thanks to prefix compression. By that arithmetic, 1 GB of memory covers the chunk metadata for about 1 PB.

**Why not persist locations?** The chunkserver has the final word on what is on its disks. Disks die, chunkservers get renamed, restarted or removed. Keeping a second copy on the master in sync was harder than asking at startup and then following along with heartbeats.

### Operation log and checkpoints

The operation log is the only persistent record of the metadata, and it doubles as the logical timeline that orders concurrent operations.

- The master replicates it to remote machines and answers a client only after the record is flushed locally and remotely. Records are batched to keep that affordable.
- To keep replay short, the master periodically checkpoints its state in a compact B-tree form that can be memory-mapped without parsing.
- It switches to a new log file and builds the checkpoint in a separate thread, so mutations keep flowing.
- Recovery loads the latest complete checkpoint and replays the log after it. A half-written checkpoint is detected and skipped.

## Consistency model

Namespace changes (such as file creation) are atomic, because only the master performs them. For file data, the paper defines two properties:

- A region is **consistent** if every client sees the same bytes whichever replica it reads.
- A region is **defined** if it is consistent and shows what a mutation wrote in its entirety.

| Outcome | Write at an offset | Record append |
| :--- | :--- | :--- |
| Success, no concurrency | Defined | Defined, possibly with inconsistent regions in between |
| Concurrent successes | Consistent but undefined: mingled fragments | Defined, possibly with inconsistent regions in between |
| Failure | Inconsistent | Inconsistent |

GFS pushes the rest to applications, and Google's applications coped with a few habits: append instead of overwrite, write to a temporary name and rename when complete, checkpoint progress, and make records self-validating (checksums) and self-identifying (unique IDs, to drop duplicates).

## Reading

1. The client turns a byte offset into a chunk index (easy, since chunks are fixed size).
2. It asks the master for that file name and index, and gets the chunk handle and replica locations. The reply usually covers the following chunks too.
3. It caches the answer and reads from a replica, usually the closest.

Further reads of the same chunk skip the master until the cache entry expires or the file is reopened. A cached location can point at a stale replica in that window. Because files are mostly append-only, such a replica usually returns an early end of chunk rather than old data.

## Writing: leases and data flow

Replicas must apply mutations in the same order. The master grants a **lease** on a chunk to one replica, the **primary**, which chooses the order. A lease starts at 60 seconds and can be extended through heartbeat messages while writes continue. If the primary disappears, the master waits for the lease to expire and picks another.

```mermaid
sequenceDiagram
    participant C as Client
    participant M as Master
    participant P as Primary
    participant S as Secondaries
    C->>M: Who holds the lease?
    M-->>C: Primary and secondary locations
    C->>P: Push data (buffered)
    C->>S: Push data (buffered)
    P-->>C: Data received
    S-->>C: Data received
    C->>P: Write request
    P->>P: Assign serial number, apply
    P->>S: Apply in this order
    S-->>P: Done
    P-->>C: Success or error
```

1. The client asks the master for the primary and secondaries, and caches them.
2. It pushes the data to all replicas, in any order. Each holds it in an LRU buffer.
3. Once **all** replicas have acknowledged the data, the client sends the write request to the primary. A majority is not enough.
4. The request identifies the data pushed earlier, which is how every replica knows what the serial number refers to. The primary assigns serial numbers, applies the mutations and forwards the order to the secondaries.
5. The primary replies to the client. Any replica error fails the request and leaves the region inconsistent.
6. The client retries steps 2 to 5 a few times before starting the write again.

A write that crosses a chunk boundary is split into several writes, which can interleave with other clients' writes.

### Separating data flow from control flow

Control goes client → primary → secondaries. Data is instead pipelined along a chain of chunkservers, each forwarding to the closest one that does not have it yet, and starting to forward as soon as bytes arrive. Every machine then uses its full outbound bandwidth. On the paper's 100 Mbps links, 1 MB reaches all replicas in about 80 ms in the ideal case.

## Record append

With record append the client supplies only the data. GFS picks the offset, writes the record **at least once** as one contiguous unit and returns the offset.

- The primary checks whether the record fits in the last chunk. If not, it pads that chunk on all replicas and tells the client to retry on the next one.
- A record is limited to a quarter of the chunk size, to bound the wasted padding.
- If any replica fails, the client retries. Replicas can end up with different bytes, including duplicate or partial records.

GFS therefore does not promise byte-identical replicas. It promises that a successful record exists at the same offset on all of them.

## Snapshot

Snapshots use copy-on-write:

1. The master revokes outstanding leases on the affected chunks, so the next write has to come back to it.
2. It logs the operation and duplicates the metadata. Both files now point to the same chunks.
3. On the first write to a shared chunk, the master has each chunkserver holding it make a local copy, then grants a lease on the new chunk.

## Master operations

### Namespace locking

GFS has no per-directory data structure; the namespace is a lookup table from full path to metadata. An operation takes read locks on each parent path and a read or write lock on the target. Many files can therefore be created in one directory at the same time.

### Placement, re-replication and rebalancing

- Replicas are spread **across racks**, which survives a rack failure and lets reads use several racks' bandwidth. Writes pay by crossing racks.
- New chunks go to chunkservers with spare disk and few recent creations, since a new chunk is about to receive heavy writes.
- When replicas drop below target, the master re-replicates, most urgent first: chunks furthest below target, chunks of live files and chunks blocking a client. Clone traffic is throttled.
- The master periodically moves replicas to even out disk use and load. A new chunkserver fills gradually instead of being swamped.

### Garbage collection

Deleting a file only renames it to a hidden name with a timestamp. After three days (configurable) the master's background scan removes it, and until then it can be undeleted. Chunks no file references are reported back to chunkservers in heartbeat replies, and the chunkservers delete them. This also cleans up leftovers from half-failed operations without tracking lost delete messages.

### Stale replicas

Each chunk has a **version number**. The master increases and persists it whenever it grants a new lease, so a replica that was offline falls behind. Stale replicas are never given to clients and are garbage collected.

## Fault tolerance

- **Fast recovery.** Master and chunkservers start in seconds and do not distinguish a crash from a normal shutdown.
- **Master replication.** The log and checkpoints live on several machines. External monitoring starts a new master process if needed, and clients follow a DNS alias.
- **Shadow masters** serve read-only metadata that may lag by fractions of a second.
- **Checksums.** Each chunkserver checks its own data with a 32-bit checksum per 64 KB block, and verifies before returning it. Replicas cannot be compared with each other, since legal ones may differ. A bad block is reported and the chunk is cloned from a good replica. Idle chunks are scanned too.

The single master is still a single point for all mutations. GFS makes it quick to replace rather than making it distributed.

## Performance reported

Micro-benchmarks used 16 chunkservers and 16 clients on 100 Mbps links:

| Operation, 16 clients | Aggregate throughput |
| :--- | :--- |
| Random reads | 94 MB/s, about 75% of the 125 MB/s network limit |
| Writes to separate files | 35 MB/s, about half the 67 MB/s limit |
| Record appends to one file | 4.8 MB/s, down from 6.0 MB/s with one client |

Two production clusters:

| Measure | Cluster A (research) | Cluster B (production) |
| :--- | :--- | :--- |
| Chunkservers | 342 | 227 |
| Disk space used / available | 55 / 72 TB | 155 / 180 TB |
| Master operations per second | about 200–380 | about 350–530 |

The master kept up comfortably. In a recovery test, killing one chunkserver holding 600 GB restored all its chunks in 23.2 minutes, an effective 440 MB/s.

## What came after

The single master was the part that did not last. Google describes [Colossus](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system) as the successor to GFS: metadata moved into a distributed service backed by Bigtable, built to get past the metadata scaling limits of GFS.

The ideas worth keeping: separate metadata from data, design repair as a routine background activity, verify data where it lives, and relax guarantees only where applications can genuinely absorb it.

## References

- [The Google File System](https://research.google/pubs/the-google-file-system/), Ghemawat, Gobioff and Leung, SOSP 2003. All figures above come from the paper unless linked otherwise.
- [A peek behind Colossus, Google's file system](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system), Google Cloud Blog.
