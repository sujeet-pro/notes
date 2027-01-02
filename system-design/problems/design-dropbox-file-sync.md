---
title: Design Dropbox File Sync
description: "Designing Dropbox-style file sync: content-addressed blocks, the three-tree planner that detects conflicts, the server file journal, delta transfer and the Magic Pocket block store."
date: 2026-07-31
lastVerified: 2027-01-02
tags: ["system-design", "distributed-systems", storage, "case-study", "interview-prep"]
---
# Design Dropbox File Sync

Cross-device file sync looks deceptively simple — keep a folder identical on every device — but the design hides three hard distributed-systems problems: detecting *which* side changed without a coordinator, transferring the smallest possible delta over a flaky network, and storing exabytes of immutable content cheaply enough to sell it as a consumer subscription. This article reconstructs the design Dropbox shipped, with citations to its engineering write-ups, and uses it to ground the standard "design Dropbox" interview answer in real trade-offs. Team administration, compliance, mobile bandwidth scheduling, search, previews and the products built on top of sync are out of scope.

The scale it has to support, as of fiscal year 2025: more than 700 million registered users, 18.08 million paying users[^stats] and multiple exabytes of storage[^magic-pocket].

[^stats]: [Dropbox Q4 and fiscal 2025 results](https://investors.dropbox.com/news-releases/news-release-details/dropbox-announces-fourth-quarter-and-fiscal-2025-results).

```mermaid
%% Diagram: High-level Dropbox sync architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Client devices"]
        Desktop["Desktop (Nucleus, Rust)"]
        Mobile["Mobile"]
        Web["Web"]
    end

    subgraph Edge["Edge"]
        LB["Load balancer / TLS terminator"]
    end

    subgraph Control["Metadata plane"]
        API["API gateway"]
        Meta["Metadata service"]
        Notify["Notification service (long-poll)"]
        SFJ["Server File Journal (SFJ)<br/>append-only"]
        MetaDB[("Sharded SQL<br/>per-namespace")]
    end

    subgraph Data["Data plane"]
        Block["Block service"]
        MP["Magic Pocket<br/>(immutable 4MB blocks,<br/>SHA-256 keyed)"]
    end

    Clients --> LB
    LB --> API
    API --> Meta
    API --> Block
    API --> Notify
    Meta --> SFJ
    Meta --> MetaDB
    SFJ --> Notify
    Block --> MP
    Notify -. push hints .-> Clients
```

*Two planes: metadata operations dominate request count and require strong consistency; bulk block traffic is decoupled and content-addressed.*

## Three load-bearing ideas

File sync is a **distributed-state reconciliation** problem. Three ideas make it tractable:

1. **Content-addressed blocks** (block ID = SHA-256 of the bytes) make uploads idempotent and deduplication trivial, and leave the data plane oblivious to users, paths and namespaces. The metadata plane owns identity; the data plane owns bytes.
2. **An append-only journal per namespace.** Every change is one row with an increasing ID, so "what did I miss?" is a cursor and a range scan.
3. **A three-tree planner** that persists *observations* (Local, Remote, Synced) instead of *outstanding work*. The Synced tree is a merge base, as in git, so the engine can work out the direction of a change without either side declaring its intent.

The trade-off Dropbox accepted is **eventual consistency with conflict preservation**. When two clients edit a file before seeing each other's change, the engine never tries to merge bytes: it keeps the version already on the server at the original path and saves the other as a "conflicted copy". Predictable, no data loss, no format-specific merge code.

## Requirements

### Functional

| Capability             | Priority | Notes                                                        |
| ---------------------- | -------- | ------------------------------------------------------------ |
| Upload / download      | Core     | Block-based, resumable                                        |
| Cross-device sync      | Core     | Bidirectional, eventually consistent                          |
| File versioning        | Core     | 30-day history (Basic / Plus / Family); 180-day (Professional / Essentials / Business / Standard); 365-day (Business Plus / Advanced / Enterprise)[^versions] |
| Conflict handling      | Core     | Conflicted-copy strategy, never silent data loss              |
| Selective / Smart Sync | Core     | Some folders local, others on-demand placeholders              |
| Shared folders         | High     | Namespaces with their own permission set                      |
| Link sharing           | High     | Read-only and edit links, expiry, password                    |
| LAN sync               | Medium   | Peer-to-peer block fetch on the same network                  |
| Offline access         | Medium   | Read and write while disconnected, reconcile on reconnect     |

### Non-functional

| Requirement              | Target                  | Why                                                         |
| ------------------------ | ----------------------- | ----------------------------------------------------------- |
| Annual data durability   | ≥ 99.9999999999% (12 nines)[^durability] | Loss of user data is the only unrecoverable failure         |
| Service availability     | ≥ 99.99%[^durability]    | Sync should resume on reconnect, never require user retry   |
| Sync latency (intra-region) | p50 < 2 s for small files | Below the perceptual "did it work?" threshold              |
| Upload throughput        | Saturate the client uplink | Compression and chunking must not become the bottleneck    |
| Cross-user dedup ratio   | > 2:1                   | Dominant lever on storage cost at exabyte scale             |

[^versions]: [Version history overview (Dropbox help)](https://help.dropbox.com/delete-restore/version-history-overview).

[^durability]: [Extending Magic Pocket Innovation with the first petabyte-scale SMR drive deployment (Dropbox)](https://dropbox.tech/infrastructure/extending-magic-pocket-innovation-with-the-first-petabyte-scale-smr-drive-deployment) — Dropbox publicly cites "annual data durability of over 99.9999999999%, and availability of over 99.99%". As Magic Pocket designer James Cowling has [pointed out](https://medium.com/@jamesacowling/how-many-nines-is-my-storage-system-7d16e852d56d), these "nines" are upper-bound Markov-model numbers; competent providers actually lose data to bugs and operator error, not disk failure rates. Treat the published figure as a *lower bound on the engineering investment*, not a meaningful operational SLA.

> [!NOTE]
> Apart from the registered-user count, every number below is an assumption picked for a design exercise. None of them is a published Dropbox figure.

### Back-of-the-envelope

- **Users:** 700 M registered; assume 70 M daily active and 7 M connected at peak.
- **Files:** assume ~5,000 files per user, so ~3.5 trillion files, averaging ~1.5 MB.
- **Storage:** 3.5 trillion × 1.5 MB ≈ 5 EB logical, before dedup.
- **Ingress:** assume 1.2 billion new file revisions a day (~14,000 per second on average). At 1.5 MB each that is ~1.8 PB a day, ~21 GB/s, before delta sync and dedup.
- **Block traffic:** most files fit in one 4 MiB block, so plan for ~50,000 block puts per second at peak, and about three times that in gets because each change is fetched by other devices.
- **Metadata traffic:** at least two commit calls per upload, plus every other device listing the change, plus browsing. Assume reads outnumber commits about 20:1, so ~300,000 reads per second on average and ~1 M at peak.

The shape matters more than the values: **metadata requests far outnumber block requests, and most of them are reads**. That asymmetry drives most of the choices below.

## Mental model: two planes, one journal, three trees

Five concepts carry the rest of the article:

- **Block.** An immutable, content-addressed chunk of a file. Up to 4 MiB, keyed by `SHA-256(bytes)`[^block].
- **Blocklist.** The ordered list of block hashes that reconstructs a file. The file's identity on the wire and in storage.
- **Namespace.** The unit of access control. Every account has a root namespace; every shared folder is its own namespace mounted into one or more roots[^namespaces].
- **Server File Journal (SFJ).** Append-only metadata log, one row per file revision in a namespace. Each row carries the path, the blocklist and a `journal_id` (JID) that only increases within the namespace. Clients sync by tracking a cursor per namespace in this log[^streaming].
- **Three trees.** The Nucleus sync engine persists three filesystem snapshots — Local (last observed disk), Remote (last observed server), Synced (last fully-synced state) — and a Planner derives operations to converge them[^nucleus-test].

[^block]: [Streaming File Synchronization (Dropbox tech blog)](https://dropbox.tech/infrastructure/streaming-file-synchronization) — "Every file in Dropbox is partitioned into 4MB blocks… These blocks are hashed with SHA-256 and stored." Confirmed in [Inside the Magic Pocket](https://dropbox.tech/infrastructure/inside-the-magic-pocket).
[^namespaces]: [Streaming File Synchronization](https://dropbox.tech/infrastructure/streaming-file-synchronization) and [Inside LAN Sync](https://dropbox.tech/infrastructure/inside-lan-sync).
[^streaming]: [Streaming File Synchronization](https://dropbox.tech/infrastructure/streaming-file-synchronization) — defines the SFJ schema and the JID cursor.
[^nucleus-test]: [Testing sync at Dropbox](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine) — the canonical description of the three-tree model and the Planner.

The key separation of concerns: **the metadata plane owns identity (namespaces, paths, file IDs, blocklists) and consistency. The data plane owns bytes (immutable, content-addressed, oblivious to users).** Block servers don't know whose file a block belongs to; they only know the hash.

## Chunking and content-addressed dedup

The first design decision is how to cut files into blocks. With **fixed-size chunking**, a one-byte insertion at the start of a file shifts every byte of every subsequent block, so every block hash changes, and the entire file has to be re-uploaded. With **content-defined chunking** (CDC), boundaries are placed where a rolling hash over a sliding window matches a target pattern; an insertion shifts boundaries only locally, so most blocks stay identical.

```mermaid
%% Diagram: Why content-defined chunking survives an inserted byte
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Before["Before edit"]
        F1["Fixed: [ABCD] [EFGH] [IJKL]"]
        C1["CDC: [ABC | DEF | GHIJKL]<br/>boundaries from rolling hash"]
    end

    subgraph After["After: insert 'X' at position 2"]
        F2["Fixed: [ABXC] [DEFG] [HIJK] [L...]<br/>every block changes"]
        C2["CDC: [ABXC | DEF | GHIJKL]<br/>1 of 3 blocks changes"]
    end

    F1 -- "edit shifts byte stream" --> F2
    C1 -- "edit shifts byte stream" --> C2

    F2 --> FCost["Re-upload all blocks"]
    C2 --> CCost["Re-upload only ABXC"]
```

*Fixed chunking: insert one byte near the start, re-upload the whole file. CDC: re-upload one block.*

> [!IMPORTANT]
> Dropbox's production design uses **fixed 4 MiB blocks**, not CDC[^block][^content-hash]. CDC is covered here because it is the expected interview answer and the right starting point for a general delta-sync system (restic and borg use it). The case for fixed blocks is that *managing* a block costs something: a hash in a blocklist, a Block Index entry, a Magic Pocket put. Cutting at 8 KiB would find more duplicates but create about 500× as many of those. Inside a changed block, Dropbox recovers some of the difference with [rsync-style deltas](#sub-block-delta-with-rsync).

[^content-hash]: [Dropbox content_hash reference](https://docs.dropboxapi.com/dropbox-api/docs/technical-reference/content-hash) — defines the canonical hash as the SHA-256 of the concatenation of per-4 MiB-block SHA-256s, confirming the fixed 4 MiB block boundary at the public-API level.

### Picking a rolling hash: from Rabin to Gear

The original CDC design (LBFS, SOSP 2001) used **Rabin fingerprints** over a sliding window[^lbfs]. Rabin gives a strong rolling hash but costs roughly 2 XORs, 2 shifts, and 2 table lookups per byte — a real bottleneck on commodity client CPUs.

[^lbfs]: [LBFS: A Low-bandwidth Network File System (SOSP '01)](https://pdos.csail.mit.edu/papers/lbfs:sosp01/lbfs.pdf) — introduces Rabin-fingerprint CDC for network file systems.

**Gear hash** simplifies this dramatically. The fingerprint update is a single shift, an addition, and one array lookup per byte:

```ts title="gear.ts"
const GEAR: Uint32Array = new Uint32Array(256) // one random 32-bit constant per byte value

function findChunkBoundary(
  data: Uint8Array,
  minSize: number,
  maxSize: number,
  mask: number, // e.g. 0x1FFF for ~8 KiB average chunks
): number {
  let fp = 0
  // Cut-point skipping: neither hash nor test the bytes inside the minimum-size region.
  for (let i = minSize; i < Math.min(maxSize, data.length); i++) {
    fp = ((fp << 1) + GEAR[data[i]]) >>> 0
    if ((fp & mask) === 0) return i + 1
  }
  return Math.min(maxSize, data.length) // force a boundary at maxSize
}
```

The catch: with a low-bit mask such as `0x1FFF`, only the last 13 bytes influence the test, because older bytes have been shifted out of those bits. The full **FastCDC** algorithm (USENIX ATC 2016) layers three techniques on top of plain Gear: a mask padded with zero bits that widens that window, the sub-minimum cut-point skipping shown above, and a normalised chunk-size distribution that recovers the deduplication ratio lost to skipping. The headline result: ≈ **10× faster than Rabin-based CDC** at a comparable deduplication ratio, and ≈ **3× faster than vanilla Gear / AE-based CDC**[^fastcdc].

[^fastcdc]: [FastCDC: A Fast and Efficient Content-Defined Chunking Approach for Data Deduplication (USENIX ATC '16)](https://www.usenix.org/system/files/conference/atc16/atc16-paper-xia.pdf) — see Table 1 (hashing cost of Rabin, Adler and Gear) and the §5 evaluation (throughput and dedup ratio).

### How content-addressed dedup actually flows

Whether the cut is fixed or content-defined, the system effect is the same: each block is named by `SHA-256(bytes)`, and the storage layer keeps a global `hash → (cell, bucket)` index, so identical bytes are stored under one key. The client computes hashes locally, sends the blocklist, and uploads only what the server says it needs. The scoping matters: in Dropbox's published protocol the metadata server skips an upload only when the hash is known **and** the user or namespace already has access to it[^streaming]. Knowing a hash is not enough to claim a block that only someone else uploaded.

```mermaid
%% Diagram: Content-addressed chunk dedup against a global Block Index
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Client["Client"]
        File["Local file<br/>(modified region)"]
        Chunk["Chunker<br/>(fixed 4 MiB or CDC)"]
        Hash["SHA-256 each block<br/>=> blocklist [h1, h2, h3, h4]"]
    end

    File --> Chunk --> Hash

    subgraph Meta["Metadata service"]
        Idx[("Block Index<br/>hash -> cell, bucket<br/>global, sharded MySQL")]
        Diff["Diff blocklist vs blocks<br/>this user can access"]
    end

    Hash -- "commit(blocklist)" --> Diff
    Diff --> Idx
    Idx --> Diff
    Diff -- "missing = [h2, h4]" --> Client

    subgraph Upload["Upload only needed blocks"]
        PB["PutBlock(h2), PutBlock(h4)"]
        BS["Block service"]
        MP["Magic Pocket<br/>(immutable, content-addressed)"]
    end

    Client --> PB --> BS --> MP

    subgraph Commit["Re-commit"]
        SFJ["Append SFJ row<br/>bump JID"]
    end

    PB -- "all blocks present" --> SFJ
    SFJ --> Idx
```

*The Block Index is global and content-addressed. Two unrelated users uploading the same installer share one stored copy, although each still uploads it unless they already have access to those blocks.*

## Three-tree planner: deriving sync from observations

The legacy "Sync Engine Classic" persisted *outstanding work* — "upload this file", "delete that one". Nucleus, the Rust rewrite that replaced it in 2020, persists *observations*: three filesystem trees that each represent a single consistent state, and a planner that derives operations to converge them[^nucleus][^nucleus-test].

[^nucleus]: [Rewriting the heart of our sync engine (Dropbox)](https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine) — the rewrite story; covers Rust, the Control thread, and the redesigned client-server protocol.

```mermaid
%% Diagram: Nucleus three-tree model — Synced tree as merge base
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Trees["Nucleus persists three filesystem observations"]
        Local["Local tree<br/>(last observed disk state)"]
        Synced["Synced tree<br/>(last fully-synced state)"]
        Remote["Remote tree<br/>(last observed server state)"]
    end

    Local --- |"diff"| Synced
    Synced --- |"diff"| Remote

    subgraph Planner["Planner derives operations"]
        D1["Local == Synced, Remote != Synced<br/>=> apply remote change locally"]
        D2["Local != Synced, Remote == Synced<br/>=> apply local change to server"]
        D3["Local != Synced, Remote != Synced<br/>=> conflict (preserve both)"]
        D4["Local == Remote (any state)<br/>=> already converged"]
    end

    Trees --> Planner
    Planner --> Done["Sync complete when all three converge"]
```

*The Synced tree records what was last known to be in sync.*

The Synced tree is the load-bearing idea, and the parallel to git is intentional. With only Local and Remote, the engine cannot distinguish "the user deleted this file locally" from "this file was added on the server while the client was offline". Both look the same: present on one side, missing on the other. The last agreed state lets the planner derive the *direction* of every change[^nucleus-test].

The other Nucleus invariant worth absorbing: **nodes are keyed by a stable unique identifier, not by path**. In Sync Engine Classic, a directory rename was a delete + add for every descendant — O(n) operations, observable by any application reading the folder mid-sync. In Nucleus, a rename is a single attribute update on one node[^nucleus-test].

### What the planner actually emits

The planner output is a set of operations safe to execute concurrently, batched so dependencies (parent must exist before child) are respected. It also enforces an ordering invariant: a child node can never appear before its parent, even transiently. That single invariant — "no orphans, ever, even mid-sync" — was impossible to assert in Sync Engine Classic because the legacy protocol *could* send a metadata row for `/baz/cat` before `/baz`[^nucleus-test].

### Convergence and termination

The Planner runs in a loop: pick a batch of safe operations, apply, observe new tree state, repeat until all three trees match. This loop can fail in two ways: it never converges (livelock) or it converges to the wrong state. Both are checked by **CanopyCheck**, a randomised testing framework that generates the three trees randomly, drives the planner to fixpoint, and asserts that (a) it terminates in ≤ 200 iterations, (b) the trees are equal at the end, and (c) global invariants hold (e.g. "any unsynced server-side file is present in all three trees at the end")[^nucleus-test].

## Conflict resolution: keep both, merge nothing

When the planner sees Local *and* Remote both diverged from Synced and the changes aren't identical, it has a conflict. The decision tree is small enough to fit on one diagram:

```mermaid
%% Diagram: Conflict resolution decision tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["Compare Local, Remote against Synced"]) --> Q1{"Local changed?"}
    Q1 -- "no" --> ApplyR["Apply remote change locally"]
    Q1 -- "yes" --> Q2{"Remote changed?"}
    Q2 -- "no" --> ApplyL["Push local change to server"]
    Q2 -- "yes" --> Q3{"Local change == Remote change?"}
    Q3 -- "yes" --> Skip["No-op (idempotent)"]
    Q3 -- "no" --> Q4{"Either side a delete?"}
    Q4 -- "both delete" --> SkipD["No-op (delete already applied)"]
    Q4 -- "edit + delete" --> Restore["Restore the edited side, drop delete"]
    Q4 -- "edit + edit" --> Conflict["Keep remote at original path<br/>Move local to '... (Computer's conflicted copy YYYY-MM-DD).ext'"]
```

*The conflict policy is intentionally dumb: keep the remote version at the canonical path, rename the local version. The user sorts out intent later.*

```python title="planner_conflict.py"
def resolve(local: Node, remote: Node, synced: Node) -> Action:
    local_changed = local != synced
    remote_changed = remote != synced

    if not local_changed: return Action.PULL          # apply remote
    if not remote_changed: return Action.PUSH         # apply local
    if local == remote: return Action.NOOP            # idempotent
    if local.is_delete and remote.is_delete: return Action.NOOP
    if local.is_delete or remote.is_delete: return Action.RESTORE_EDIT
    return Action.CONFLICTED_COPY                     # edit + edit
```

The "conflicted copy" name is exactly what Dropbox surfaces to users: `report (Sujay's conflicted copy 2026-04-21).pdf`[^conflict-help]. There is deliberately no algorithmic merge attempt because the file format is opaque to the sync engine — any byte-level merge of a `.docx`, a `.psd`, or a SQLite database is corruption.

[^conflict-help]: [Why am I seeing "conflicted copy" in the name of a file? (Dropbox help)](https://help.dropbox.com/organize/conflicted-copy) — the user-facing description of the same policy described above.

| Strategy                | Pros                              | Cons                                                | Used by                                |
| :---------------------- | :-------------------------------- | :-------------------------------------------------- | :------------------------------------- |
| Conflicted copy         | No data loss, no domain knowledge | User has to merge manually                          | Dropbox, OneDrive, iCloud Drive        |
| Last-write-wins         | Trivial, no metadata              | Silent data loss; flaky-clock dependent             | Internal logs, append-only stores      |
| Vector clocks           | Causal correctness                | Per-file vector grows; doesn't fix opaque-merge     | Riak, Voldemort                         |
| CRDTs                   | Automatic convergence              | The application must model its data as CRDTs        | Collaborative editors and whiteboards |
| Operational Transform   | Real-time concurrent edits        | Per-document complexity is brutal                   | Google Docs, Etherpad                  |

Sync does not own the file format, so it cannot merge; it hands the decision to the user without losing either version. CRDTs and operational transforms solve a different problem: merging structured state that the application understands.

### Edge cases worth knowing

- **Edit / delete.** The edit wins in both directions, because honouring the delete would silently lose work. Remote deleted and local edited: the local file is uploaded again. Local deleted and remote edited: the remote version comes back.
- **Move + edit.** Apply the move, then sync the content to the new location. The stable file ID makes this unambiguous.
- **Move + move.** Two clients move the same file to different parents. Only one parent can win; with a server-ordered journal the natural rule is that the first commit to reach the server stands and the other client reconciles against it (Dropbox's sync-engine posts do not spell out a tie-break rule for this case).
- **Rename cycles.** Starting from `/Archives` and `/Drafts/January`, Alberto moves `Archives` into `January` while Beatrice moves `Drafts` into `Archives`; applying both would create a cycle. The legacy engine duplicated the directories; Nucleus keeps the originals, and the final order depends on which client uploads its move first[^nucleus].

## The block sync protocol

The wire protocol mirrors the data model: metadata first, blocks second.

```mermaid
%% Diagram: Block sync protocol — commit blocklist, upload only missing blocks
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client (Nucleus)
    participant M as Metadata service
    participant B as Block service
    participant MP as Magic Pocket
    participant N as Notification service

    Note over C: File changed locally
    C->>C: Split into 4 MiB blocks and hash [h1, h2', h3]

    C->>M: commit(blocklist=[h1, h2', h3])
    M->>M: Look up which hashes already exist
    M-->>C: need_blocks=[h2']  (h1, h3 are dedup hits)

    C->>B: PutBlock(h2', Broccoli-compressed bytes)
    B->>MP: store(h2', cell, bucket)
    MP-->>B: ack (durable in one zone, cross-zone copy is async)
    B-->>C: 200 OK

    C->>M: commit(blocklist=[h1, h2', h3])
    M->>M: All blocks present — append SFJ row and bump JID
    M-->>C: committed, rev=N

    M->>N: publish(namespace, JID)
    N-->>C: notify other clients (cursor advanced)
```

*The metadata service answers the first commit with the list of missing hashes, so a retry costs no block bytes if the blocks already arrived.*

Two design properties to highlight:

1. **Commit-then-upload-then-recommit.** Sending the blocklist *first* lets the server tell the client which blocks it can skip: those already stored that this user or namespace can access[^streaming]. A copy of a file you already have, or one sitting in a shared folder, costs no block uploads. Cross-user dedup happens at the storage layer, where identical blocks collapse onto one hash key; it is deliberately not a client-visible "someone else already has this" shortcut, which would let anyone who learns a hash claim the content.
2. **Block puts are idempotent.** The block server stores by hash; a duplicate `PutBlock` is a no-op. The metadata commit is the only thing that has to be transactional. If a client crashes mid-upload, it just re-runs the protocol; the partial uploads it already did still count.

### Resumable upload state machine

Idempotency at the wire level gives the client a small, restartable state machine for each pending file revision. The same machine covers fresh uploads, resumes after a crash and half-applied commits.

```mermaid
%% Diagram: Resumable upload state machine for a pending file revision
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Detected: watcher or scan finds a change
    Detected --> Hashed: split into 4 MiB blocks, SHA-256 each
    Hashed --> Committing: send blocklist
    Committing --> Committed: nothing missing
    Committing --> Uploading: missing hashes returned
    Committing --> Detected: base revision stale, plan again
    Uploading --> Uploading: retry one block on 5xx or network error
    Uploading --> Detected: file changed or hash mismatch
    Uploading --> Recommitting: all PutBlocks acknowledged
    Recommitting --> Uploading: a block is reported missing
    Recommitting --> Committed: SFJ row appended, JID assigned
    Committed --> [*]
```

*A crash in any state restarts at "Detected": the client hashes the file again and re-commits. The only progress other devices can see is the SFJ row.*

Three properties make this safe under arbitrary client and server crashes:

- **Hashes are deterministic.** The client can always recompute SHA-256 from the bytes on disk, so it does not have to persist a half-finished blocklist.
- **`PutBlock` is idempotent.** Sending a block twice stores it once. To avoid re-sending blocks after a crash, the server only needs to remember which uncommitted blocks this account has already uploaded.
- **Commit is atomic and last.** The SFJ row is the single source of truth for "this revision exists". Until it is appended no other client sees the revision; afterwards it is durable.

### Streaming sync: prefetch before commit

For large files, the simple protocol leaves throughput on the table: clients downloading the file can't start until the upload commit succeeds, even though most blocks are already in Magic Pocket. **Streaming Sync** lets the metadata service speculatively notify downloaders about a not-yet-committed blocklist (kept in memcache, not the SFJ), so they can prefetch blocks while the writer is still pushing. In Dropbox's published test on an asymmetric link (about 1.2 mb/s up and 5 mb/s down, in the post's units), this cut multi-client sync time for large files by roughly 25%. The improvement approaches 2× as files get larger when upload and download bandwidth are equal[^streaming].

### Cursor-based delta API

Clients sync by tracking an opaque cursor that encodes a journal position for each namespace they can see. On reconnect they call `list_folder/continue(cursor)` and get back every change since that JID — O(changes), not O(files). Cursors are stable under concurrent writes (the SFJ is append-only, JIDs are monotonic) and let a client disconnect for hours and resume exactly where it left off.

```http title="API surface"
POST /2/files/list_folder/continue
{ "cursor": "AAGvR5..." }

200 OK
{
  "entries": [
    { ".tag": "file", "id": "id:abc", "rev": "015a3e", "content_hash": "e3b0..." },
    { ".tag": "deleted", "path_lower": "/notes/old.txt" }
  ],
  "cursor": "AAGvR6...",
  "has_more": false
}
```

The cursor is the client's only record of its position in the journal. Lose it and you fall back to a full `list_folder` scan; tamper with it and you risk silently missing changes, which is why it should be opaque (and signed) rather than something the client can construct.

## Notification fan-out

Polling every second from 7 M connected clients means 7 M requests per second that mostly return nothing. Dropbox's published protocol has idle clients hold a long-poll connection to a notification server[^streaming], which answers when one of the client's namespaces gets a new SFJ row. A WebSocket would serve the same purpose.

```mermaid
%% Diagram: Notification fan-out — clients use cursor to fetch deltas
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CA as Client A (writer)
    participant API as API gateway
    participant Meta as Metadata service
    participant Notify as Notification service
    participant CB as Client B (reader)
    participant CC as Client C (reader)

    CB->>Notify: open long-poll<br/>(namespace=N, cursor=12)
    CC->>Notify: open long-poll<br/>(namespace=N, cursor=12)

    CA->>API: commit (file edit, namespace=N)
    API->>Meta: append SFJ row, JID=13
    Meta->>Notify: publish(namespace=N, JID=13)

    Notify-->>CB: hint: namespace=N has updates
    Notify-->>CC: hint: namespace=N has updates

    CB->>API: list_folder/continue(cursor=12)
    API->>Meta: rows where JID > 12
    Meta-->>API: row JID=13
    API-->>CB: changes + cursor=13

    Note over CC: Same flow on CC<br/>(payload contains no file content)
```

*Notification payloads carry no file content, only "namespace N has entries past your cursor". This decouples push throughput from file size.*

Two things keep this affordable:

- **The push payload is a hint, not data.** It carries `(namespace_id, latest_jid)` and nothing else. Clients fetch the actual delta over the regular cursor API. This means notification servers don't need to fan out file content, only short events, and they survive the writer-side burstiness of "user dropped a 2 GB folder".
- **Fan-out in two hops.** A client watches several namespaces (its root plus each shared folder), so connections cannot be pinned to one node per namespace. Instead each notification node subscribes to the namespaces its connected clients care about, and the metadata service publishes one event per change to that pub/sub layer, not one per client.

Assume ~10 KB of kernel and user-space state per idle connection: 7 M connections then cost about 70 GB of memory across the fleet. The harder constraints are file descriptor limits per host (`ulimit -n`) and load-balancer connection capacity, both of which push the design toward many small notification nodes rather than few large ones.

> [!TIP]
> The `(opaque cursor, hint-only push, idempotent delta fetch)` pattern also underlies Google Drive and Google Calendar [push notification channels](https://developers.google.com/workspace/calendar/api/guides/push) combined with their change or sync tokens. The mechanics are interchangeable; what differs is the *granularity* of what a "namespace" means.

## Metadata service and the journal

In this design the metadata service is a sharded SQL deployment with two tables that matter:

```sql title="metadata-schema.sql"
-- Files: current state, sharded by namespace_id
CREATE TABLE files (
    namespace_id    BIGINT       NOT NULL,
    file_id         UUID         NOT NULL,           -- stable, survives moves
    path            TEXT         NOT NULL,           -- mutable
    blocklist       BYTEA[]      NOT NULL,           -- ordered SHA-256s
    size            BIGINT       NOT NULL,
    content_hash    BYTEA        NOT NULL,           -- hash-of-blocklist
    revision        BIGINT       NOT NULL,           -- monotonic per file
    is_deleted      BOOLEAN      NOT NULL DEFAULT FALSE,
    modified_at     TIMESTAMPTZ  NOT NULL,
    PRIMARY KEY (namespace_id, file_id)
);

-- Server File Journal: append-only change log per namespace
CREATE TABLE journal (
    namespace_id    BIGINT       NOT NULL,
    journal_id      BIGINT       NOT NULL,           -- monotonic per namespace
    file_id         UUID         NOT NULL,
    operation       VARCHAR(10)  NOT NULL,           -- create | modify | delete | move
    path            TEXT         NOT NULL,           -- path as of this revision
    blocklist       BYTEA[]      NOT NULL,           -- kept for version history
    timestamp       TIMESTAMPTZ  NOT NULL,
    PRIMARY KEY (namespace_id, journal_id)
);
```

`files` is a projection of the journal: both are written in one transaction, and old blocklists in `journal` are what version history restores from. Blocks become garbage only when no retained journal row references them.

The sharding key is `namespace_id`. This keeps everything in one namespace on the same shard (a user's root and each joined shared folder are separate namespaces, each with its own cursor, and may live on different shards), so the common operation — "give me everything in namespace N since cursor C" — is a single-shard range scan. It also means a busy team's folder all lives on one shard, which is fine because the journal is append-only and the read load is dominated by deltas, not full scans.

### Caching policy

Three caching layers, each with a distinct invalidation story:

| Layer        | Lives on        | Holds                             | TTL    | Invalidation                           |
| ------------ | --------------- | --------------------------------- | ------ | -------------------------------------- |
| Client       | Disk (SQLite)   | Full local subtree state, block cache | None  | Reconciled via journal cursor on every poll |
| Edge / regional | Memory (regional) | Hot path metadata for a namespace | Seconds | TTL — short because clients self-correct via cursor |
| Origin       | Memory (per-shard) | Frequently-accessed `(namespace, file_id)` | Tens of seconds | Write-through on metadata mutation     |

Short TTLs are enough because clients reconcile through the journal anyway: a stale read is corrected on the next delta fetch. The caches buy read latency and are never the source of truth. Commits must bypass them.

## Magic Pocket: the data plane

The block service is a thin shim. The thing behind it — Dropbox's content-addressable storage system, **Magic Pocket** — is the part worth designing carefully. It's an immutable block store: blocks go in, never change, eventually get garbage-collected when no SFJ row references them. Capacity is multi-exabyte, durability is 12 nines on paper[^durability], and Dropbox's S-1 filing attributes roughly **$75 M in lower infrastructure costs** across 2016–2017 to its "Infrastructure Optimization", chiefly the move of most user data off a third-party provider[^s1].

[^s1]: [Dropbox Form S-1 (SEC, 2018)](https://www.sec.gov/Archives/edgar/data/1467623/000119312518055809/d451946ds1.htm) — infrastructure costs fell by a net $39.5 M in 2016 and a further $35.1 M in 2017.

```mermaid
%% Diagram: Magic Pocket — multi-zone, cell-internal layout
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Frontend["Zone-local frontends"]
        FE["Frontend<br/>(routes Put/Get,<br/>consults Block Index)"]
        BI[("Block Index<br/>sharded MySQL<br/>hash -> cell, bucket")]
    end

    FE --> BI

    subgraph Z1["Zone 1 (West)"]
        C1A["Cell 1A<br/>~50 PB<br/>Master + OSDs"]
        C1B["Cell 1B"]
    end

    subgraph Z2["Zone 2 (Central)"]
        C2A["Cell 2A"]
    end

    subgraph Z3["Zone 3 (East)"]
        C3A["Cell 3A"]
    end

    FE --> C1A
    FE --> C2A
    Z1 -. "≤ 1s async cross-zone replication" .-> Z3
    Z2 -. "≤ 1s async cross-zone replication" .-> Z3

    subgraph CellDetail["Inside a cell (~50 PB)"]
        Master["Master<br/>(coordinator, soft state)"]
        RT[("Replication Table<br/>bucket -> volume -> OSDs")]
        VM["Volume Managers<br/>(repair, EC encode)"]
        OSD["Object Storage Devices<br/>(open: writeable; closed: immutable)"]
    end

    C1A -.-> CellDetail
    Master --> RT
    Master --> VM
    VM --> OSD
```

*Cells are independent failure domains. The Master per cell is centralised but soft-state: reads survive its absence, while repairs and new bucket creation stall.*

### The hierarchy

| Level    | Size                     | Purpose                                                  |
| -------- | ------------------------ | -------------------------------------------------------- |
| Block    | ≤ 4 MiB                  | Unit of upload / download, content-addressed              |
| Bucket   | 1 GiB                    | Aggregate of blocks; unit of placement and erasure coding |
| Volume   | one or more buckets, replicated across OSDs | Unit of repair                          |
| Cell     | ~50 PB (cap ~100 PB)     | Independent failure domain, single Master                |
| Zone     | many cells               | Geographic region; independent admin / network domain    |

Each block is placed in **at least two zones**, with cross-zone replication completing within ~1 second of the local write[^magic-pocket]. Within a zone, recently-uploaded data is replicated; older, colder data is rolled into erasure-coded volumes (Reed–Solomon, with Local Reconstruction Codes for read-cost optimisation) for storage efficiency.

[^magic-pocket]: [Inside the Magic Pocket (Dropbox)](https://dropbox.tech/infrastructure/inside-the-magic-pocket) — defines blocks, buckets, volumes, cells, zones, the Block Index, and the per-cell Master.

### Design choices worth understanding

- **Sharded MySQL is the Block Index.** Hash → `(cell, bucket, checksum)`. Magic Pocket's authors deliberately *avoided* a custom KV store: MySQL gave them an expressive schema, mature operational tooling, and a team that already knew how to run it at scale[^magic-pocket]. This is a recurring lesson — "boring tech the team already runs" beats "the perfect data store the team has to learn."
- **Master per cell, soft state.** Each cell has one Master, which coordinates repair, garbage collection and bucket creation; the authoritative volume state lives in the Replication Table. The Master is *not* on the data path: a cell keeps serving reads, and even writes, while it is down, until it runs out of open buckets. One Master handles around 100 PB before its memory and CPU become the limit, which is why there are many cells[^magic-pocket].
- **Repair.** When a storage node has been offline for 15 minutes, the Master closes its volumes, plans copies spread across as many nodes as possible, and commits the move by bumping the volume's generation number in the Replication Table. A node that comes back later holds a stale generation and cannot cause confusion[^magic-pocket].
- **Open-vs-closed volumes.** A volume is either open (accepts writes, pinned to its OSDs) or closed (immutable, can be moved around for repair / erasure coding). This single bit removes most of the concurrency between the data path and the repair path: writes only touch open volumes, and repair and re-encoding only move closed ones.
- **Frontends are stateless.** They look up the cell from the Block Index, the OSDs from the cell's Replication Table, and write directly. Failures retry on a different volume, possibly a different cell.
- **No quorum protocol.** Frontends write to every replica OSD and wait for fsync, retrying on another volume if one fails. Writing to a quorum could lower tail latency, but Dropbox's authors chose the simpler protocol and tuned timeouts instead[^magic-pocket].

> [!IMPORTANT]
> The fact that Magic Pocket is **immutable** is what lets every other simplification stand. The conflicted-copy strategy that never byte-merges, the Broccoli compression that pre-compresses on store, the SMR drive adoption — all of them depend on blocks never changing once written.

## Bandwidth optimisation

Block-level dedup is not the whole story. Three further layers reduce what crosses the network:

### Broccoli — the Brotli variant Dropbox actually uses

Dropbox compresses blocks with **Broccoli**, a modified Brotli encoder that produces concatenateable chunks (so multiple cores can compress different parts of a file in parallel and the results glue together at the byte level). The published numbers from the rollout[^broccoli]:

| Path     | Bandwidth saving (daily average) | p50 latency improvement | Notes                                            |
| -------- | ----------------------- | ----------------------- | ------------------------------------------------ |
| Upload   | ~30 %                   | ~35 % faster            | Quality lowered from 5 so compression does not limit fast links |
| Download | ~15 % (avg daily, all requests) | ~50 % faster | Higher-quality codings precomputed in Magic Pocket |

[^broccoli]: [Broccoli: Syncing faster by syncing less (Dropbox)](https://dropbox.tech/infrastructure/-broccoli--syncing-faster-by-syncing-less) — covers the Brotli protocol modifications, Rust implementation, and rollout metrics.

Two non-obvious lessons from the rollout:

- **Compression became the bottleneck on fat client uplinks.** At quality level 5, Broccoli couldn't keep up with 100+ Mbps connections, so Dropbox lowered the quality at the cost of slightly larger payloads. The principle: prefer *throughput* over *bytes saved* whenever bytes saved aren't actually saving wall-clock time.
- **End-to-end hash check is non-negotiable.** Broccoli is in safe Rust, but client RAM mostly isn't ECC. Dropbox sends the hash of the *uncompressed* block alongside the compressed payload and re-checks on the server, because they observed real-world memory corruption rates that would silently corrupt files otherwise.

### LAN sync — peer-to-peer block fetch

If two clients on the same network both want a block, fetching it from each other is faster and cheaper than going to Magic Pocket. LAN sync is mostly a *security* design problem, because the obvious design (broadcast "who has block X?") leaks information about what files exist. Dropbox's solution[^lan-sync]:

[^lan-sync]: [Inside LAN Sync (Dropbox)](https://dropbox.tech/infrastructure/inside-lan-sync) — UDP discovery, per-namespace SSL, mTLS / SNI, key rotation on membership change.

```mermaid
%% Diagram: LAN sync — UDP discovery, mTLS HTTPS block fetch
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Client A (has block h)
    participant LAN as Local network
    participant B as Client B (needs block h)
    participant DBX as Dropbox servers

    DBX-->>A: per-namespace SSL cert (rotated on membership change)
    DBX-->>B: per-namespace SSL cert

    A->>LAN: UDP broadcast on port 17500<br/>(version, namespaces, TCP port, random ID)
    B->>LAN: UDP broadcast on port 17500
    LAN-->>A: B's broadcast
    LAN-->>B: A's broadcast

    Note over B: Need block h for namespace N

    B->>A: HEAD /blocks/N/h on the advertised port<br/>(SNI=N, mTLS with namespace cert)
    A-->>B: 200 (or 404)
    B->>A: GET /blocks/N/h
    A-->>B: encrypted block bytes
    B->>B: verify SHA-256 == h

    Note over B,DBX: Fall back to block server if<br/>peer unreachable / hash mismatch
```

*Per-namespace mutual TLS means a peer can only request a block if both ends hold the certificate for the namespace that block belongs to. Removing a user from a shared folder rotates the certificate.*

- **Discovery** is a UDP broadcast on port 17500 (IANA-assigned to Dropbox as `db-lsp-disc`)[^iana]. Each broadcast advertises the protocol version, the namespaces the client has access to, the TCP port the LAN sync server is listening on, and a random ID (so clients can detect their own broadcasts and de-duplicate peers seen via multiple interfaces).
- **Transfer** is HTTPS with the path `/blocks/{namespace_id}/{block_hash}`, supporting `HEAD` (do you have it?) and `GET`. Both ends authenticate to the same per-namespace certificate, indicated via SNI. If you're not on the namespace, you can't even open the connection.
- **Cert rotation on membership change.** When someone leaves a shared folder, that namespace's certificate is rotated by Dropbox servers, so the ex-member's client can no longer fetch blocks for it from peers.

[^iana]: [IANA Service Name and Transport Protocol Port Number Registry](https://www.iana.org/assignments/service-names-port-numbers/service-names-port-numbers.xhtml?search=17500) — port 17500 is registered as `db-lsp` (TCP, "Dropbox LanSync Protocol") and `db-lsp-disc` (UDP, "Dropbox LanSync Discovery").

### Sub-block delta with rsync

For files where the *content* of a block (not just its position) changed slightly — appending to a log, editing a paragraph — rsync's rolling-checksum algorithm, which Dropbox's protocol uses to shrink block transfers[^streaming], finds matching subsequences inside the changed block, so the wire format becomes "copy bytes 0–700 from old block, here are 24 new literal bytes, copy bytes 724–4096 from old block"[^rsync]. The pseudocode below is the textbook rsync algorithm, lightly simplified:

[^rsync]: [The rsync algorithm (Tridgell & Mackerras, 1996)](https://rsync.samba.org/tech_report/) — original technical report. The "weak rolling + strong cryptographic" two-checksum design is the same one used today.

```python title="rsync_delta.py"
def compute_delta(old: bytes, new: bytes, window: int = 700) -> list[Op]:
    weak_index: dict[int, list[tuple[int, bytes]]] = {}
    for i in range(0, len(old) - window + 1, window):
        block = old[i:i + window]
        weak_index.setdefault(adler32(block), []).append((i, sha256(block).digest()))

    delta: list[Op] = []
    i = 0
    rolling = adler32(new[:window])
    while i + window <= len(new):
        if rolling in weak_index:
            for offset, strong in weak_index[rolling]:
                if sha256(new[i:i + window]).digest() == strong:
                    delta.append(Copy(src=offset, length=window))
                    rolling = adler32(new[i + window:i + 2 * window])
                    i += window
                    break
            else:
                delta.append(Literal(new[i:i + 1]))
                if i + window < len(new):
                    rolling = roll(rolling, new[i], new[i + window], window)
                i += 1
        else:
            delta.append(Literal(new[i:i + 1]))
            if i + window < len(new):
                rolling = roll(rolling, new[i], new[i + window], window)
            i += 1
    delta.append(Literal(new[i:]))
    return delta
```

The two checksums are the point: a cheap rolling hash rejects almost every offset, and a strong hash confirms the rest. Git's pack deltas and `xdelta` use related hash matching to find copyable ranges.

## Client architecture

The desktop client is where most of the engineering complexity lives. Three subsystems matter:

- **Filesystem watcher.** macOS uses [FSEvents](https://developer.apple.com/documentation/coreservices/file_system_events) (coalesced, scales to deep trees). Linux uses [inotify](https://man7.org/linux/man-pages/man7/inotify.7.html), which has a per-user watch limit (`fs.inotify.max_user_watches`) that defaulted to 8 192 before kernel 5.11 and [since then scales with RAM](https://github.com/torvalds/linux/blob/master/fs/notify/inotify/inotify_user.c), between 8 192 and 1 048 576 — large folder trees still benefit from periodic polling fallback. Windows uses [`ReadDirectoryChangesW`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-readdirectorychangesw).
- **Sync engine (Nucleus).** Written in Rust, runs almost entirely on a single "Control" thread, with futures for concurrency. Network I/O goes to an event loop, hashing to a thread pool, filesystem I/O to a dedicated thread. The single-thread design is what makes the engine deterministic — and therefore testable with seeded randomised testing — at the cost of needing to be careful never to do CPU-heavy work on the Control thread itself[^nucleus].
- **Local SQLite.** Stores the three trees, the block cache index, and the sync cursor. The cursor is the *only* state that can't be reconstructed by re-downloading; everything else can be rebuilt from disk and the server.

### Smart Sync (placeholders)

Large accounts can exceed local disk. Smart Sync — originally announced as "Project Infinite" in 2016[^infinite] — exposes every file in the user's namespace as a placeholder in the local filesystem; opening one triggers an on-demand download.

[^infinite]: [A revolutionary new way to access all your files (Dropbox blog)](https://blog.dropbox.com/topics/company/announcing-project-infinite) — the original Project Infinite announcement.

The interesting part is that this is *not* a custom kernel extension anymore. Dropbox now uses platform-native APIs:

- **macOS** ships [File Provider extensions](https://developer.apple.com/documentation/fileprovider) (the same framework iCloud Drive uses); the Dropbox folder lives at `~/Library/CloudStorage/Dropbox` and the OS owns the placeholder lifecycle[^file-provider].
- **Windows** uses the [Cloud Files API / Cloud Filter API](https://learn.microsoft.com/en-us/windows/win32/cfapi/cloud-files-api-portal), which exposes hydrated / dehydrated states to Explorer.

[^file-provider]: [Dropbox support for macOS on File Provider (Dropbox help)](https://help.dropbox.com/installs/dropbox-for-macos-support) — covers the migration off the Dropbox kernel extension to Apple's File Provider framework.

The move was forced by platforms retiring kernel-extension integrations, but it pays off: less kernel code to crash or sign, and the OS owns awkward interactions such as virus scanners opening placeholders.

## Failure modes

- **inotify watch exhaustion** on Linux clients with very large trees. Adding a watch fails with `ENOSPC`, and new directories go unwatched. Detect it and fall back to periodic scanning for the affected subtree.
- **Clock skew** between client and server. Block sync is safe because it compares content hashes, but `mtime` is best-effort and must not drive sync decisions; the server's revision is authoritative.
- **LAN certificate rotation lag.** When a member is removed, open peer connections may still use the old certificate. Keep connections short-lived so the new certificate is enforced at the next handshake.
- **Reconnect thundering herd** after a regional outage or a notification-fleet restart. Millions of clients reconnect at once, then all fetch deltas. Use jittered backoff in the client and admission control on the server.
- **Hot journal shard** from one huge, busy shared folder. Splitting a namespace across shards relieves it but breaks the single-shard cursor scan and the per-namespace JID sequence, so try read caching and write batching first.

## Interview pitfalls

- **Don't pitch CRDTs for Dropbox.** Conflicted copies are the right answer for opaque files.
- **Don't pitch a custom KV store for the Block Index.** Magic Pocket runs sharded MySQL on purpose. Pick the boring option the team already operates.
- **Don't conflate the metadata plane and the data plane.** Say the split out loud: it is the load-bearing simplification, and it puts caching, sharding and dedup on the right side.
- **Pick one or two depth dives** (three trees and chunking, or Magic Pocket, or the block protocol and notification fan-out). Covering everything turns a design into a tour.

## References

- [Dropbox: Streaming File Synchronization (2014)](https://dropbox.tech/infrastructure/streaming-file-synchronization) — block protocol, SFJ, blocklist, streaming sync optimisation.
- [Dropbox: Inside the Magic Pocket (2016)](https://dropbox.tech/infrastructure/inside-the-magic-pocket) — exabyte-scale block storage architecture.
- [Dropbox: Inside LAN Sync (2015)](https://dropbox.tech/infrastructure/inside-lan-sync) — peer-to-peer block protocol with per-namespace mTLS.
- [Dropbox: Rewriting the heart of our sync engine (2020)](https://dropbox.tech/infrastructure/rewriting-the-heart-of-our-sync-engine) — Nucleus rewrite, three-tree model, Rust.
- [Dropbox: Testing sync at Dropbox (2020)](https://dropbox.tech/infrastructure/-testing-our-new-sync-engine) — definitive description of the three-tree planner and CanopyCheck / Trinity testing.
- [Dropbox: Broccoli — Syncing faster by syncing less (2020)](https://dropbox.tech/infrastructure/-broccoli--syncing-faster-by-syncing-less) — Brotli variant and rollout metrics.
- [Dropbox Form S-1 (2018)](https://www.sec.gov/Archives/edgar/data/1467623/000119312518055809/d451946ds1.htm) — Infrastructure Optimization cost figures.
- [Dropbox: Extending Magic Pocket Innovation with the first petabyte-scale SMR drive deployment (2018)](https://dropbox.tech/infrastructure/extending-magic-pocket-innovation-with-the-first-petabyte-scale-smr-drive-deployment) — durability targets and SMR adoption.
- [Xia et al., FastCDC: A Fast and Efficient Content-Defined Chunking Approach for Data Deduplication, USENIX ATC '16](https://www.usenix.org/system/files/conference/atc16/atc16-paper-xia.pdf) — Gear hash, normalised chunking, ~10× speed-up over Rabin.
- [Muthitacharoen, Chen, Mazières, A Low-bandwidth Network File System, SOSP '01](https://pdos.csail.mit.edu/papers/lbfs:sosp01/lbfs.pdf) — original Rabin-fingerprint CDC for network file systems.
- [Tridgell & Mackerras, The rsync algorithm (1996)](https://rsync.samba.org/tech_report/) — rolling-checksum delta sync.
- [IANA Service Name and Transport Protocol Port Number Registry](https://www.iana.org/assignments/service-names-port-numbers/service-names-port-numbers.xhtml?search=17500) — port 17500 = `db-lsp` (TCP) / `db-lsp-disc` (UDP).
