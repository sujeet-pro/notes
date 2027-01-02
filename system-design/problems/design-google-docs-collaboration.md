---
title: Design Collaborative Document Editing (Google Docs)
description: "Real-time collaborative document editing covering Operational Transformation vs. CRDTs, WebSocket-based synchronization, presence broadcasting, event-sourced revision history, and offline editing with reconciliation for up to 100 simultaneous editors per document."
date: 2026-02-16
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", "distributed-systems", architecture]
---
# Design Collaborative Document Editing (Google Docs)

A system design for real-time collaborative document editing covering synchronization algorithms, presence broadcasting, conflict resolution, storage patterns, and offline support. The target is sub-second convergence for concurrent edits while maintaining a full revision history and supporting up to 100 simultaneous editors per document — the regime Google Docs, Sheets, and Slides operate in today, where each file caps at 100 open tabs or devices editing the same file.[^docs-cap]

```mermaid
%% Diagram: System overview — collaboration topology
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Clients"]
        C1["Editor A"]
        C2["Editor B"]
        C3["Viewer"]
    end

    subgraph Edge["Edge"]
        CDN["CDN<br/>(static assets)"]
        LB["Load balancer<br/>(routes by document)"]
    end

    subgraph Collab["Collaboration tier"]
        WS["WebSocket gateway"]
        SYNC["Sync engine<br/>(OT transform + apply)"]
        PRES["Presence service<br/>(in-memory)"]
    end

    subgraph Persistence["Persistence tier"]
        API["Document API"]
        CACHE["Redis<br/>(active doc state)"]
        DB[("PostgreSQL<br/>metadata + ACL")]
        OPS[("Op log<br/>DynamoDB / Cassandra")]
        BLOB["Object store<br/>(snapshots, media)"]
    end

    C1 & C2 & C3 --> CDN
    C1 & C2 & C3 --> LB
    LB --> WS
    WS <--> SYNC
    WS <--> PRES
    SYNC --> API
    API --> CACHE
    API --> DB
    API --> OPS
    API --> BLOB
```

*System overview: document-routed WebSocket gateway, per-document sync engine, append-only operation log, periodic snapshots.*

## Abstract

Collaborative document editing has to solve three interlocking problems at once: **real-time synchronization** (every active client sees every edit within hundreds of milliseconds), **conflict resolution** (concurrent edits never corrupt the document), and **durability** (no committed edit is ever lost).

**Core architectural decisions:**

| Decision       | Choice                              | Rationale                                                  |
| -------------- | ----------------------------------- | ---------------------------------------------------------- |
| Sync algorithm | OT with server ordering             | Single source of truth eliminates the TP2 obligation       |
| Transport      | WebSocket                           | Full-duplex, 2-14-byte frame headers after the handshake[^ws-frame] |
| Persistence    | Event-sourced operation log         | Enables revision history, undo, and conflict replay        |
| Presence       | Ephemeral broadcast                 | Cursors don't need durability; memory-only with TTL        |
| Offline        | Persisted OT buffer                 | Local-first editing, catch up and transform on reconnect   |

**Key trade-offs accepted:**

- A central server orders operations (no true peer-to-peer) in exchange for correctness guarantees.
- The operation log grows without bound and has to be compacted with periodic snapshots.
- Per-document affinity drives memory pressure on collaboration servers (one process effectively owns each active document).

**What this design optimizes for:**

- Sub-100 ms operation propagation between connected clients on the same edge.
- Convergence guaranteed regardless of network jitter or partial partitions.
- A full, addressable revision history without inflating every cold read.

## Requirements

### Functional Requirements

| Requirement                   | Priority | Notes                               |
| ----------------------------- | -------- | ----------------------------------- |
| Real-time text editing        | Core     | Character-level granularity         |
| Concurrent multi-user editing | Core     | Up to 100 simultaneous editors      |
| Live cursor / selection       | Core     | See where others are editing        |
| Revision history              | Core     | View / restore any previous version |
| Rich text formatting          | Core     | Bold, italic, headings, lists       |
| Comments and suggestions      | Extended | Anchored to text ranges             |
| Offline editing               | Extended | Buffer edits, sync on reconnect     |
| Tables, images, embeds        | Extended | Block-level elements                |

### Non-Functional Requirements

| Requirement              | Target                  | Rationale                                                                                            |
| ------------------------ | ----------------------- | ---------------------------------------------------------------------------------------------------- |
| Availability             | 99.9% (3 nines)         | User-facing, but brief outages acceptable                                                            |
| Edit propagation latency | p99 < 200 ms            | Real-time feel requires sub-second                                                                   |
| Document load time       | p99 < 2 s               | Cold start with full history                                                                         |
| Concurrent editors       | 100 per document        | Matches the published Google Workspace limit; Docs / Sheets / Slides cap at 100 open tabs or devices per file[^docs-cap] |
| Operation durability     | 99.999%                 | No edit should ever be lost                                                                          |
| Revision retention       | Indefinite              | Full history for compliance                                                                          |

### Scale Estimation

> [!NOTE]
> The numbers below are first-cut order-of-magnitude estimates for sizing exercises, not measured production figures. Use them to reason about hot-path arithmetic, not as quotable benchmarks.

**Users:**

- Monthly active users (MAU): 500M (Google Docs scale).
- Daily active users (DAU): 100M (≈ 20% of MAU).
- Peak concurrent users: 10M.

**Documents:**

- Total documents: 5B.
- Active documents (edited in last 30 days): 500M (≈ 10%).
- Documents open concurrently at peak: 3M.

**Traffic:**

- Operations per active editor: 1-5 per second while typing.
- Average editing session: 15 minutes.
- Peak concurrent editing sessions: 3M documents × 3 editors avg ≈ 9M (within the 10M concurrent users).
- Operations per second at peak: 9M × 2 ops/sec ≈ 18M ops/sec globally (upper bound: everyone typing at once).

**Storage:**

- Average operation size: ~100 bytes (insert / delete + metadata).
- Documents edited on a given day: ~50M, averaging ~5,000 operations each.
- Daily operation volume: 50M docs × 5K ops × 100B ≈ 25 TB/day before compaction (≈ 3M ops/sec on average).
- Snapshots: at one per 1,000 operations, a 5,000-op day produces about 5 per document: 50M × 5 × 50 KB ≈ 12.5 TB/day before compression.

## Design Paths

### Path A: Operational Transformation (Server-Ordered)

**Best when:**

- Always-online with reliable connectivity.
- Central infrastructure already exists.
- Correctness is paramount (financial, legal documents).
- Team has OT implementation experience or uses an existing library.

**Architecture:**

```mermaid
%% Diagram: Central-server OT architecture — Jupiter shape
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph A_Side["Client A"]
        A_DOC["local document<br/>(rev N + buffered ops)"]
        A_PEND["pending op<br/>(awaiting ack)"]
        A_BUF["buffered op<br/>(composed locally)"]
    end

    subgraph B_Side["Client B"]
        B_DOC["local document<br/>(rev N + buffered ops)"]
        B_PEND["pending op<br/>(awaiting ack)"]
    end

    subgraph SVR["Authoritative server (per document owner)"]
        SREV["canonical revision counter"]
        SXFORM["transform engine<br/>(transform incoming op against<br/>every op since its baseRev)"]
        SLOG["append-only op log<br/>(rev → op, monotonic)"]
        SSNAP["latest snapshot<br/>(rev_k, content_k)"]
        SBCAST["broadcaster<br/>(fan-out to all but sender)"]
    end

    A_PEND -- "send (op, baseRev)" --> SXFORM
    B_PEND -- "send (op, baseRev)" --> SXFORM
    SXFORM --> SLOG
    SLOG --> SREV
    SLOG --> SBCAST
    SSNAP -.->|rehydrate on cold load| SXFORM
    SBCAST -- "ack to sender (op id + new rev)" --> A_PEND
    SBCAST -- "broadcast op + new rev" --> B_DOC
    SBCAST -- "broadcast op + new rev" --> A_DOC
    A_DOC --> A_BUF
```

*Central-server (Jupiter) OT: a single authoritative server transforms incoming ops against everything since their baseRev, appends to the log, then fans the transformed op out.*

The Jupiter[^jupiter] paper formalised this shape in 1995: every client speaks two-party OT to one authoritative server, which serialises everything and rebroadcasts. Google Wave built on Jupiter[^wave-ot] and added the restriction that a client waits for an acknowledgement before sending more, so a client has at most one operation in flight. That keeps the per-client transformation history linear.

```mermaid
%% Diagram: Server-ordered OT sequence (Jupiter style)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C1 as Client 1
    participant S as Server
    participant C2 as Client 2

    Note over C1,C2: Both clients start at revision 5
    C1->>S: Op1 — insert "x" at 0 (base rev 5)
    C2->>S: Op2 — delete at 4 (base rev 5)
    S->>S: Apply Op1 → rev 6
    S->>S: Transform Op2 against Op1 → Op2'
    S->>C1: Ack Op1 (rev 6)
    S->>C2: Op1 (rev 6)
    S->>S: Apply Op2' → rev 7
    S->>C1: Op2' — delete at 5 (rev 7)
    S->>C2: Ack Op2' (rev 7)
```

*Server-ordered OT: the server linearizes concurrent ops by transforming each one against everything that landed first.*

**Key characteristics:**

- The server assigns canonical operation order.
- Clients transform incoming ops against their own pending local ops.
- A single source of truth removes the TP2 (transformation property 2) requirement: transforming an operation past two concurrent ones must give the same result in either order. The property was formalised after Ellis and Gibbs's 1989 dOPT algorithm[^ellis-gibbs] turned out to mishandle three-way concurrency. Not needing it is what makes Jupiter-style OT tractable.

**Trade-offs:**

- Proven in long-running production systems (Google Docs, CKEditor, the Wave / ShareDB lineage).
- Only TP1 needs to hold, which makes the transformation functions tractable.
- Wire format is small (operations stay close to "delta" sized).
- Every operation batch needs a server round-trip.
- Offline capability is limited to a local buffer; reconciliation still depends on the server.
- The owning server is a single point of failure per document until ownership transfers.

**Real-world example:** Google Docs uses server-ordered OT. Google's 2010 "What's different about the new Google Docs" post[^new-docs] describes a server that keeps a revision log plus the current document, and clients that track the last revision received, changes not yet sent, and changes sent but not yet acknowledged. That is the state machine implemented later in this article.

### Path B: CRDT-Based (Decentralized)

**Best when:**

- Offline-first is a hard requirement.
- Peer-to-peer scenarios where no authoritative server is available.
- Multi-device sync over unreliable networks.
- You want a mathematical convergence proof rather than relying on transformation correctness.

**Architecture:**

```mermaid
%% Diagram: CRDT replication topology — symmetric peers, optional relay
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Device1["Device A"]
        D1_DOC["Local document"]
        D1_CRDT["CRDT replica"]
    end
    subgraph Device2["Device B"]
        D2_DOC["Local document"]
        D2_CRDT["CRDT replica"]
    end
    subgraph Server["Sync relay (optional)"]
        S_RELAY["Persistence + fan-out"]
    end

    D1_CRDT <-->|"deltas"| S_RELAY
    D2_CRDT <-->|"deltas"| S_RELAY
    D1_CRDT <-.->|"P2P delta exchange"| D2_CRDT
```

*CRDT topology: every replica is a peer; a relay is optional, not authoritative.*

**Key characteristics:**

- Operations commute by construction; no server arbitration needed.
- Each replica carries the full CRDT state (or enough metadata to reconstruct it).
- Convergence is guaranteed by the CRDT's algebraic properties, independent of delivery order.

**Trade-offs:**

- Native offline support, including arbitrarily long disconnects.
- P2P synchronization is possible.
- No authoritative server bottleneck.
- Higher memory and storage overhead for tombstones, vector clocks, and identity metadata.
- Initial document load can be slower because the replica may have to replay a lot of history.
- Intent preservation for rich text is harder; pure CRDTs need careful work to model formatting boundaries (Peritext, Yjs's rich-text types, etc.).

**Real-world example:** Yjs and Automerge are widely used pure-CRDT libraries; on top of them, products like JupyterLab Real-Time Collaboration and many block-based editors get offline-first behavior without standing up a transformation engine. Notion, often cited here, used server-decided last-write-wins per block for its online collaboration,[^notion-lww] and has since moved pages marked for offline use to a CRDT data model.[^notion-offline]

### Path C: Hybrid (Server-Ordered with CRDT Properties)

**Best when:**

- You need real offline support but you also have server infrastructure you want to keep using.
- You want CRDT-style merge guarantees with OT-style steady-state efficiency.
- You're willing to build on newer algorithms such as Eg-walker (or a pure list CRDT such as Fugue with a relay server).

**Architecture:**

- Store an append-only operation DAG (CRDT-style provenance).
- Use the server for canonical ordering and persistence (OT-style).
- Merge divergent branches with a CRDT-style algorithm only when the DAG actually forks.
- Free the merge state when there is no active divergence.

**Trade-offs:**

- Efficient steady state, and proper merging when clients reconverge after offline edits.
- Substantially better merge complexity than traditional OT in the worst case.
- True offline editing with real branch merging.
- Newest approach in production; tooling and library maturity lag the OT/CRDT ecosystems.
- Implementation complexity is higher than either pure approach.

**Real-world example:** Figma uses Eg-walker as the merge backbone of the multiplayer service that powers its Code Layers feature, launched in June 2025.[^figma-codelayers] The underlying algorithm — Gentle and Kleppmann, EuroSys 2025 — merges two divergent branches of `k` and `m` local events in `O((k + m) log (k + m))` time and uses 1–2 orders of magnitude less steady-state memory than a comparable text CRDT, because the CRDT structure is built on demand for each merge and discarded afterwards.[^egwalker]

### Path Comparison

| Factor              | OT (server-ordered)   | CRDT                          | Hybrid (Eg-walker)         |
| ------------------- | --------------------- | ----------------------------- | -------------------------- |
| Correctness proof   | Transformation-based  | Algebraic                     | Algebraic                  |
| Offline support     | Buffer only           | Native                        | Native                     |
| Server dependency   | Required              | Optional                      | Optional                   |
| Memory overhead     | Low                   | High                          | Medium                     |
| Implementation      | Moderate              | Complex                       | Complex                    |
| Production examples | Google Docs, CKEditor | Yjs / Automerge, JupyterLab RTC | Figma Code Layers          |

### The OT vs CRDT debate

The choice is not as settled as either camp likes to claim. Both sides are right about different things.[^real-differences]

| Claim | Verdict |
| :--- | :--- |
| "CRDTs need no central server." | True for merging. Production deployments still run a server for auth, persistence, presence routing and access control: see Yjs's `y-websocket` provider and Automerge's relay services. |
| "OT is simpler." | True with a single central server (Jupiter removes TP2). False peer-to-peer or multi-server, where TP2 has a long history of broken algorithms and few correct ones. |
| "CRDTs are slow and bloated." | Fair for early implementations, much less so now. Automerge's ~260k-operation paper-writing trace (about 107 KB of final text) takes about 129 KB on disk with full history in Automerge 2.0, and replays in 1–2 seconds in Automerge 2.0 or Yjs.[^future-crdt][^automerge-binary] Automerge 3.0 then cut memory use by more than 10×.[^automerge-3] |
| "OT preserves user intent for rich text better than CRDTs." | Historically true. Peritext (Litt, Lim, Kleppmann, van Hardenberg, 2022) and the Fugue family closed most of the gap for inline formatting.[^peritext] |
| "CRDTs are superior because they come with a convergence proof." | Overstated. Sun et al. frame OT and CRDTs as two forms of one transformation framework; the difference is *where* the transformation happens, not whether it can be proven. |

The pragmatic split most teams land on:

- **Centralised, always-online, rich-text-heavy** (Google Docs, Notion-style apps): server-ordered OT or OT-shaped step rebasing (ProseMirror's `prosemirror-collab` is the reference). Mature, fast, integrates cleanly with auth and persistence.
- **Local-first, offline-first, multi-device, federated** (JupyterLab RTC, anything that needs to merge weeks of offline work): pure CRDT with awareness for presence. Yjs and Automerge are the production-grade choices. Local-feeling apps do not all need one: Linear's sync engine and tldraw sync both rely on an authoritative server.[^linear-lse][^tldraw-sync]
- **Centralised today, offline-first tomorrow**: hybrid algorithms such as Eg-walker keep the server-ordered steady state but unlock real branch merging when needed.

> [!IMPORTANT]
> The interesting axis is no longer "which algorithm" but "what's your topology, and what failure modes are you willing to wear?" If you have a server, OT is fewer moving parts. If you genuinely don't, you need a CRDT — and you should pick one whose rich-text story (Peritext, YATA-with-format-attributes, etc.) matches your editor.

### This Article's Focus

This article focuses on **Path A (server-ordered OT)** because:

1. It is the most battle-tested approach — Google Docs has run on this shape since the 2010 rewrite.[^new-docs]
2. Most real workloads have a reliable server-side path; the offline fraction is small.
3. The correctness story is easier to reason about and to test (no TP2 obligation).
4. There is mature library support — ShareDB, ot.js, and the Quill Delta toolchain — to build on instead of writing transformation functions from scratch.

A deep dive into CRDTs, including TP2 and intent preservation, lives in the companion article [CRDTs for Collaborative Systems](../distributed-systems/crdt-for-collaborative-systems.md).

## High-Level Design

### Component Overview

```mermaid
%% Diagram: Component architecture — client to persistence
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph ClientLayer["Client"]
        EDITOR["Rich-text editor<br/>(ProseMirror / Slate / Quill)"]
        OT_CLIENT["OT client<br/>(transform + state machine)"]
        WS_CLIENT["WebSocket client"]
        LOCAL_STORE["IndexedDB<br/>(offline buffer)"]
    end

    subgraph EdgeLayer["Edge"]
        CDN["CDN<br/>(static assets)"]
        ALB["Load balancer<br/>(routes by document)"]
    end

    subgraph CollabLayer["Collaboration tier"]
        WS_GW["WebSocket gateway"]
        DOC_PROC["Document processor<br/>(OT engine)"]
        PRESENCE["Presence service<br/>(in-memory)"]
    end

    subgraph PersistenceLayer["Persistence tier"]
        DOC_API["Document API"]
        REDIS["Redis cluster<br/>(active doc state)"]
        POSTGRES[("PostgreSQL<br/>metadata + ACL")]
        OPLOG[("DynamoDB<br/>op log")]
        S3["Object store<br/>(snapshots, media)"]
    end

    subgraph AsyncLayer["Async pipeline"]
        KAFKA["Kafka<br/>(operation stream)"]
        SNAPSHOT["Snapshot worker"]
        INDEX["Search indexer"]
    end

    EDITOR --> OT_CLIENT
    OT_CLIENT <--> WS_CLIENT
    OT_CLIENT --> LOCAL_STORE
    WS_CLIENT --> ALB
    ALB --> WS_GW
    WS_GW <--> DOC_PROC
    WS_GW <--> PRESENCE
    DOC_PROC --> DOC_API
    DOC_API --> REDIS
    DOC_API --> POSTGRES
    DOC_API --> OPLOG
    DOC_API --> KAFKA
    KAFKA --> SNAPSHOT
    KAFKA --> INDEX
    SNAPSHOT --> S3
```

*Component architecture: client, edge, collaboration tier, and persistence + async pipeline.*

### WebSocket Gateway

Manages persistent connections between clients and the collaboration tier.

**Responsibilities:**

- Connection lifecycle (connect, heartbeat, graceful disconnect).
- Routing messages to the document processor that owns a given document.
- Broadcasting presence updates.
- Handling reconnection and state recovery without forcing a full document reload.

**Design decisions:**

| Decision         | Choice                  | Rationale                                                                |
| ---------------- | ----------------------- | ------------------------------------------------------------------------ |
| Protocol         | WebSocket (RFC 6455)    | Full-duplex, 2-14-byte frame header vs. per-request HTTP overhead[^ws-frame] |
| Session affinity | By document ID          | All editors of a document hit the same server, so transformation state is local |
| Heartbeat        | 30-second interval      | Detect dead connections and drop stale presence                          |
| Reconnection     | Exponential backoff     | Avoid thundering-herd reconnects on a partial outage                     |

**Scaling approach:**

- Horizontal scaling with consistent hashing by document ID.
- One server "owns" each active document at a time.
- Ownership transfers on server failure via a distributed lock (etcd, ZooKeeper, or a Redis-based primitive). A lock alone does not stop a paused old owner from writing after it lost the lock; the conditional append in the [operation log](#operation-log-dynamodb) does.

### Document Processor (OT Engine)

The core synchronization component that transforms and orders operations.

**State per active document:**

```typescript
interface DocumentState {
  documentId: string
  revision: number               // Monotonic operation counter
  content: DocumentContent       // Current document state
  lastApplied: Map<ClientId, { opId: string; result: ProcessResult }> // Absorbs retries
  clients: Map<ClientId, ClientState>    // Connected clients
}

interface ClientState {
  clientId: string
  lastAckedRevision: number
  cursor: CursorPosition | null
  color: string                  // For presence display
}
```

**Operation flow:**

1. **Receive** — client sends an operation tagged with an operation id and its base revision.
2. **Deduplicate** — if this is the client's last applied operation again, repeat the ack and stop.
3. **Validate** — check that the base revision is recent enough that we can still replay missing ops.
4. **Transform** — transform the incoming op against every operation since the base revision.
5. **Apply** — compute the new document state.
6. **Persist** — append to the durable operation log.
7. **Broadcast** — ack the sender and fan the transformed op out to every other connected client.

**Memory management:**

- Keep document state in memory while the document is active.
- Evict after 5 minutes of inactivity.
- Rehydrate from the latest snapshot plus the tail of the operation log.

### Presence Service

Handles ephemeral state: cursors, selections, and "user is here" indicators.

```mermaid
%% Diagram: Presence pipeline — cursor / selection broadcast
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Source["Editor (sender)"]
        CARET["caret / selection event<br/>(every keystroke / mouse move)"]
        THROTTLE["throttle<br/>(≤ 20 updates/sec)"]
        COALESCE["coalesce 50 ms window<br/>(keep last position only)"]
    end

    subgraph Wire["Wire"]
        WS_OUT["WebSocket frame<br/>(separate message type)"]
    end

    subgraph SVC["Presence service (per document)"]
        ROUTER["per-doc router<br/>(no transform, no log)"]
        STORE["in-memory map<br/>clientId → cursor + TTL 60s"]
        FANOUT["fan-out<br/>(exclude sender)"]
    end

    subgraph Recv["Editors (receivers)"]
        WS_IN["WebSocket frames"]
        OVERLAY["cursor overlay<br/>(absolute layer, CSS transform)"]
    end

    CARET --> THROTTLE --> COALESCE --> WS_OUT --> ROUTER
    ROUTER --> STORE
    STORE --> FANOUT --> WS_IN --> OVERLAY

    DROP["drop on disconnect:<br/>TTL expires → 'left' event"]
    STORE -.-> DROP
    DROP -.-> FANOUT
```

*Presence pipeline: throttle, coalesce, send as its own message type, TTL'd in-memory map, fan-out — no log, no transformation.*

**Design decisions:**

- **No persistence.** Presence rebuilds on reconnect; nothing depends on it being durable. Yjs's `awareness` protocol takes the same stance — last-write-wins per `clientID`, marked offline if no update arrives within ~30 seconds.[^yjs-awareness]
- **Throttled broadcast.** Cap at ~20 updates / second per client to keep the fan-out cost predictable.
- **Coalesced updates.** Batch cursor movements before broadcast (50 ms collection window is a good default).
- **Separate message type from operations.** Presence and ops share one WebSocket but are queued, routed and dropped independently. One TCP connection still serialises bytes, so a very large op batch can delay a cursor frame.
- **Positions belong to a revision.** Send the revision with the cursor and shift the position over newer operations on receipt, or remote carets drift while people type. ShareDB's `DocPresence` does this.[^sharedb-presence]

**Data structure:**

```typescript
interface PresenceUpdate {
  clientId: string
  documentId: string
  revision: number               // Document revision the positions refer to
  cursor: {
    anchor: number               // Selection start
    head: number                 // Cursor position
  } | null
  user: {
    id: string
    name: string
    avatar: string
    color: string                // Assigned per-document for stable identity
  }
  timestamp: number
}
```

### Document API

Handles document CRUD, access control, and version retrieval.

**Endpoints:**

| Endpoint                      | Method | Purpose                                     |
| ----------------------------- | ------ | ------------------------------------------- |
| `/documents`                  | POST   | Create document                             |
| `/documents/{id}`             | GET    | Load document (latest or specific revision) |
| `/documents/{id}/operations`  | GET    | Fetch operation range for history / replay  |
| `/documents/{id}/snapshot`    | POST   | Create manual snapshot                      |
| `/documents/{id}/revisions`   | GET    | List revision metadata                      |
| `/documents/{id}/permissions` | PUT    | Update access control                       |

## API Design

### WebSocket Protocol

#### Client → Server Messages

Send operation:

```json title="ws/client/operation.json"
{
  "type": "operation",
  "documentId": "doc_abc123",
  "clientId": "client_xyz",
  "opId": "6f1c2a9e-4b7d-4f3a-9c1e-2d8b5a7e0f11",
  "baseRevision": 142,
  "operation": {
    "ops": [{ "retain": 50 }, { "insert": "Hello, " }, { "retain": 100 }, { "delete": 5 }]
  },
  "timestamp": 1706886400000
}
```

Update presence:

```json title="ws/client/presence.json"
{
  "type": "presence",
  "documentId": "doc_abc123",
  "revision": 142,
  "cursor": { "anchor": 150, "head": 150 }
}
```

#### Server → Client Messages

Operation acknowledgement:

```json title="ws/server/ack.json"
{
  "type": "ack",
  "documentId": "doc_abc123",
  "opId": "6f1c2a9e-4b7d-4f3a-9c1e-2d8b5a7e0f11",
  "revision": 143
}
```

Broadcast operation (to other clients):

```json title="ws/server/remote-operation.json"
{
  "type": "remote_operation",
  "documentId": "doc_abc123",
  "clientId": "client_other",
  "revision": 143,
  "opId": "6f1c2a9e-4b7d-4f3a-9c1e-2d8b5a7e0f11",
  "operation": { "ops": [{ "retain": 50 }, { "insert": "Hello, " }, { "retain": 100 }, { "delete": 5 }] },
  "user": {
    "id": "user_123",
    "name": "Alice"
  }
}
```

Presence broadcast:

```json title="ws/server/remote-presence.json"
{
  "type": "remote_presence",
  "documentId": "doc_abc123",
  "presences": [
    {
      "clientId": "client_other",
      "revision": 143,
      "cursor": { "anchor": 200, "head": 210 },
      "user": { "id": "user_123", "name": "Alice", "color": "#4285f4" }
    }
  ]
}
```

### REST API

#### Create Document

`POST /api/v1/documents`

Request:

```json title="rest/create-doc.req.json"
{
  "title": "Untitled Document",
  "content": "",
  "folderId": "folder_abc",
  "templateId": "template_xyz"
}
```

Response (`201 Created`):

```json title="rest/create-doc.res.json"
{
  "id": "doc_abc123",
  "title": "Untitled Document",
  "revision": 0,
  "createdAt": "2024-02-03T10:00:00Z",
  "createdBy": {
    "id": "user_123",
    "name": "Alice"
  },
  "permissions": {
    "owner": "user_123",
    "editors": [],
    "viewers": []
  },
  "wsEndpoint": "wss://collab.example.com/ws/doc_abc123"
}
```

#### Load Document

`GET /api/v1/documents/{id}?revision={optional}`

Response (`200 OK`):

```json title="rest/load-doc.res.json"
{
  "id": "doc_abc123",
  "title": "Project Proposal",
  "revision": 1542,
  "content": {
    "type": "doc",
    "content": [
      {
        "type": "heading",
        "attrs": { "level": 1 },
        "content": [{ "type": "text", "text": "Introduction" }]
      },
      {
        "type": "paragraph",
        "content": [{ "type": "text", "text": "..." }]
      }
    ]
  },
  "snapshot": {
    "revision": 1500,
    "createdAt": "2024-02-03T09:00:00Z"
  },
  "pendingOperations": 42,
  "collaborators": [{ "id": "user_456", "name": "Bob", "online": true }]
}
```

#### List Revisions

`GET /api/v1/documents/{id}/revisions?limit=50&before={revision}`

Response (`200 OK`):

```json title="rest/list-revisions.res.json"
{
  "revisions": [
    {
      "revision": 1542,
      "timestamp": "2024-02-03T10:30:00Z",
      "user": { "id": "user_123", "name": "Alice" },
      "summary": "Edited section 3",
      "operationCount": 15
    },
    {
      "revision": 1500,
      "timestamp": "2024-02-03T09:00:00Z",
      "user": { "id": "user_456", "name": "Bob" },
      "summary": "Added introduction",
      "operationCount": 203,
      "isSnapshot": true
    }
  ],
  "hasMore": true,
  "nextCursor": "rev_1499"
}
```

### Error Responses

| Code | Error               | When                        |
| ---- | ------------------- | --------------------------- |
| 400  | `INVALID_OPERATION` | Operation format invalid    |
| 409  | `REVISION_CONFLICT` | Base revision too old       |
| 410  | `DOCUMENT_DELETED`  | Document was deleted        |
| 423  | `DOCUMENT_LOCKED`   | Document temporarily locked |
| 429  | `RATE_LIMITED`      | Too many operations         |

Revision conflict handling:

```json title="errors/revision-conflict.res.json"
{
  "error": "REVISION_CONFLICT",
  "message": "Base revision 100 is too old. Current: 150",
  "currentRevision": 150,
  "missingOperations": "/api/v1/documents/doc_abc/operations?from=101&to=150"
}
```

The client fetches the missing operations, transforms its local pending operations against them, and retries (the same path as [reconnecting](#reconnect-retries-and-offline-editing)).

## Data Modeling

### Document Metadata (PostgreSQL)

```sql title="schema/documents.sql"
CREATE TABLE documents (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL,
    owner_id UUID NOT NULL REFERENCES users(id),
    folder_id UUID REFERENCES folders(id),
    current_revision BIGINT DEFAULT 0,
    latest_snapshot_revision BIGINT,
    content_type VARCHAR(50) DEFAULT 'rich_text',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ,

    -- Denormalized for read performance
    collaborator_count INT DEFAULT 0,
    word_count INT DEFAULT 0,
    last_edited_by UUID REFERENCES users(id),
    last_edited_at TIMESTAMPTZ
);

CREATE TABLE document_permissions (
    document_id UUID REFERENCES documents(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id),
    role VARCHAR(20) NOT NULL, -- 'owner', 'editor', 'commenter', 'viewer'
    granted_at TIMESTAMPTZ DEFAULT NOW(),
    granted_by UUID REFERENCES users(id),
    PRIMARY KEY (document_id, user_id)
);

CREATE INDEX idx_documents_owner ON documents(owner_id, updated_at DESC);
CREATE INDEX idx_documents_folder ON documents(folder_id, updated_at DESC);
CREATE INDEX idx_permissions_user ON document_permissions(user_id);
```

### Operation Log (DynamoDB)

Table design for an append-heavy workload:

| Partition Key | Sort Key   | Attributes                                                   |
| ------------- | ---------- | ------------------------------------------------------------ |
| `document_id` | `revision` | `operation`, `op_id`, `client_id`, `user_id`, `timestamp`, `checksum` |

Per-row schema:

```json title="oplog/row.json"
{
  "document_id": "doc_abc123",
  "revision": 1542,
  "operation": {
    "ops": [{ "retain": 50 }, { "insert": "Hello" }]
  },
  "op_id": "6f1c2a9e-4b7d-4f3a-9c1e-2d8b5a7e0f11",
  "client_id": "client_xyz",
  "user_id": "user_123",
  "timestamp": 1706886400000,
  "checksum": "sha256:abc123...",
  "ttl": null
}
```

Every append is a conditional put (`attribute_not_exists(revision)`). If two servers both believe they own a document, only one of them can claim revision N; the other gets a failed condition, reloads and gives up ownership. This is the fencing that the distributed lock cannot provide by itself.

**Why DynamoDB:**

- Append-only workload (write-optimized).
- Predictable single-digit-ms latency at scale.
- Built-in TTL for old operations after they roll into a snapshot.
- Range queries by sort key (`revision`) are efficient and cheap.
- One limit to design around: an item is at most 400 KB[^ddb-limits], so a huge paste has to be split or spilled to the object store.

**Capacity planning:**

- Single document: about 200 ops/sec at most (100 active editors × 2 ops/sec), comfortably inside one partition.
- Global peak: one item per operation would mean ~18M writes/sec. The default on-demand quota is 40,000 write units per table[^ddb-quota], so that needs an enormous quota increase and an equally enormous bill.
- Pack operations. A write unit covers up to 1 KB, so a 100-byte item wastes about 90% of it. Storing a per-document batch of ~10 operations per item cuts write units by roughly 10×. To batch without delaying acks by seconds, make a replicated log (Kafka with `acks=all`) the commit point and let a consumer write batches to the op store.
- Retention: 25 TB/day kept for a 30-day TTL is ~750 TB in the table. A shorter TTL plus the object-store archive is much cheaper.
- Read capacity: bursts on document load, otherwise minimal.

### Snapshots (S3)

Object key:

```text
s3://doc-snapshots/{document_id}/{revision}.json.gz
```

Snapshot payload:

```json title="snapshot/payload.json"
{
  "documentId": "doc_abc123",
  "revision": 1500,
  "createdAt": "2024-02-03T09:00:00Z",
  "content": {
    "type": "doc",
    "content": []
  },
  "metadata": {
    "wordCount": 5420,
    "characterCount": 32150,
    "imageCount": 12
  },
  "checksum": "sha256:..."
}
```

Snapshot policy:

- Create a snapshot every 1000 operations.
- Or every 1 hour of active editing.
- Or on manual request when the user opens revision history.
- Snapshots alone only restore snapshot revisions: archive operations to the object store before their TTL expires, so that any previous version can still be rebuilt.
- Keep the archive indefinitely for compliance. Intermediate snapshots can be thinned later (say, to one a day), because any revision can be rebuilt from an older snapshot plus archived operations.

### Active Document Cache (Redis)

```redis title="redis/active-doc.txt"
# Document state (hash)
HSET doc:{id}:state
    revision 1542
    content "{serialized_content}"
    last_updated 1706886400000

# Connected clients (sorted set by last activity)
ZADD doc:{id}:clients {timestamp} {client_id}

# Pending operations queue (list)
RPUSH doc:{id}:pending "{operation_json}"

# Presence (hash with TTL per client)
HSET doc:{id}:presence:{client_id}
    cursor_anchor 150
    cursor_head 150
    user_name "Alice"
    user_color "#4285f4"
EXPIRE doc:{id}:presence:{client_id} 60
```

**Eviction policy:**

- Documents evicted after 5 minutes of no activity.
- Presence entries auto-expire after 60 seconds without a refresh.

## Low-Level Design

### OT Transformation Engine

#### Operation Format

The format below is similar to Quill Delta and Google Wave's wire shape — a flat list of `retain`, `insert`, and `delete` operations:[^quill-delta]

```typescript title="ot/operation.ts"
type Op = RetainOp | InsertOp | DeleteOp

type Operation = {
  ops: Op[]
}

type RetainOp = {
  retain: number
  attributes?: Record<string, unknown> // For formatting changes
}

type InsertOp = {
  insert: string | { image: string } | { embed: unknown }
  attributes?: Record<string, unknown>
}

type DeleteOp = {
  delete: number
}
```

Examples:

```typescript title="ot/examples.ts"
// Insert "Hello" at position 0
{
  ops: [{ insert: "Hello" }]
}

// Delete 3 characters at position 10
{
  ops: [{ retain: 10 }, { delete: 3 }]
}

// Bold characters 5..10
{
  ops: [{ retain: 5 }, { retain: 5, attributes: { bold: true } }]
}
```

#### Transformation Functions

The transformation function is what makes OT non-trivial. The diagram below works through a concrete two-client convergence on a three-character document; the code beneath generalises it.

```mermaid
%% Diagram: OT operation transform — concrete two-client example
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    START["Both clients at rev 5<br/>document: ABC"]

    subgraph Client_A["Client A — local"]
        A_INTENT["intent: insert 'X' at 0"]
        A_LOCAL["apply locally → XABC"]
        A_SEND["send opA = insert('X', 0)<br/>baseRev = 5"]
    end

    subgraph Client_B["Client B — local"]
        B_INTENT["intent: delete at 1"]
        B_LOCAL["apply locally → AC"]
        B_SEND["send opB = delete(1, 1)<br/>baseRev = 5"]
    end

    subgraph Server["Server — Jupiter"]
        S_RECV["receive opA first<br/>(opA.base == server.rev)"]
        S_APPLY_A["apply opA → XABC<br/>rev 5 → 6"]
        S_RECV_B["receive opB<br/>(opB.base 5 < server.rev 6)"]
        S_TRANSFORM["transform opB against opA:<br/>opA inserted 1 char before pos 1<br/>opB' = delete(2, 1)"]
        S_APPLY_B["apply opB' → XAC<br/>rev 6 → 7"]
    end

    A_RECV["Client A receives opB' (rev 7)<br/>local already at XABC<br/>apply opB' → XAC ✓"]
    B_RECV["Client B receives opA (rev 6)<br/>local already at AC<br/>transform opA against opB locally,<br/>apply transformed opA → XAC ✓"]

    START --> A_INTENT
    START --> B_INTENT
    A_INTENT --> A_LOCAL --> A_SEND --> S_RECV
    B_INTENT --> B_LOCAL --> B_SEND --> S_RECV_B
    S_RECV --> S_APPLY_A --> S_RECV_B
    S_RECV_B --> S_TRANSFORM --> S_APPLY_B
    S_APPLY_B --> A_RECV
    S_APPLY_A --> B_RECV
```

*OT operation transform on a concrete example: server orders concurrent edits, transforms B against A, and both clients converge to the same string.*

```typescript title="ot/transform.ts" collapse={1-18}
const insertLength = (op: InsertOp): number => (typeof op.insert === "string" ? op.insert.length : 1)

const opLength = (op: Op): number => ("retain" in op ? op.retain : op.delete)

function consume(ops: Op[], len: number): void {
  const head = ops[0]
  if (!head) return // implicit trailing retain
  if ("retain" in head) head.retain -= len
  else head.delete -= len
  if (opLength(head) === 0) ops.shift()
}

// Attributes in `attrs` that `winner` does not also set
function without(attrs?: Record<string, unknown>, winner?: Record<string, unknown>) {
  if (!attrs || !winner) return attrs
  return Object.fromEntries(Object.entries(attrs).filter(([key]) => !(key in winner)))
}

function transform(op1: Operation, op2: Operation, priority: "left" | "right"): [Operation, Operation] {
  // op1' = op1 rebased over op2
  // op2' = op2 rebased over op1
  // priority = whose insert (and formatting) wins a tie
  // Guarantee: apply(apply(doc, op1), op2') === apply(apply(doc, op2), op1')

  const ops1 = op1.ops.map((o) => ({ ...o })) // copies, because consume() mutates
  const ops2 = op2.ops.map((o) => ({ ...o }))
  const result1: Op[] = []
  const result2: Op[] = []

  while (ops1.length > 0 || ops2.length > 0) {
    const o1 = ops1[0]
    const o2 = ops2[0]

    if (o1 && "insert" in o1 && (priority === "left" || !(o2 && "insert" in o2))) {
      result1.push(o1)
      result2.push({ retain: insertLength(o1) })
      ops1.shift()
      continue
    }
    if (o2 && "insert" in o2) {
      result1.push({ retain: insertLength(o2) })
      result2.push(o2)
      ops2.shift()
      continue
    }

    const a = o1 ?? { retain: opLength(o2) }
    const b = o2 ?? { retain: opLength(o1) }
    const len = Math.min(opLength(a), opLength(b))

    if ("retain" in a && "retain" in b) {
      result1.push({ retain: len, attributes: priority === "left" ? a.attributes : without(a.attributes, b.attributes) })
      result2.push({ retain: len, attributes: priority === "right" ? b.attributes : without(b.attributes, a.attributes) })
    } else if ("delete" in a && "retain" in b) {
      result1.push({ delete: len })
    } else if ("retain" in a && "delete" in b) {
      result2.push({ delete: len })
    }

    consume(ops1, len)
    consume(ops2, len)
  }

  return [{ ops: result1 }, { ops: result2 }]
}
```

#### Server-Side Processing

```typescript title="ot/document-processor.ts" collapse={1-15}
class DocumentProcessor {
  private state: DocumentState
  private opLog: OperationLog
  private broadcaster: Broadcaster

  // Callers must serialize calls per document (for example, with a per-document queue):
  // two interleaved calls would transform against, and claim, the same revision.
  async processOperation(clientId: string, opId: string, baseRevision: number, operation: Operation): Promise<ProcessResult> {
    // A client has one op in flight at a time, so its last op id is enough to spot a retry
    const last = this.state.lastApplied.get(clientId)
    if (last?.opId === opId) return last.result // ack again, do not apply twice

    if (baseRevision < this.state.revision - MAX_REVISION_LAG) {
      throw new RevisionConflictError(this.state.revision)
    }

    let transformedOp = operation
    for (let rev = baseRevision + 1; rev <= this.state.revision; rev++) {
      const serverOp = await this.opLog.getOperation(this.state.documentId, rev)
      ;[transformedOp] = transform(transformedOp, serverOp, "right")
    }

    const newContent = applyOperation(this.state.content, transformedOp)
    const newRevision = this.state.revision + 1

    await this.opLog.append({
      documentId: this.state.documentId,
      revision: newRevision,
      operation: transformedOp,
      opId,
      clientId,
      timestamp: Date.now(),
    })

    this.state.content = newContent
    this.state.revision = newRevision

    this.broadcaster.broadcastOperation(
      this.state.documentId,
      clientId, // Exclude sender
      newRevision,
      opId,
      transformedOp,
    )

    const result = { revision: newRevision, transformedOp }
    this.state.lastApplied.set(clientId, { opId, result })
    return result
  }
}
```

`lastApplied` is rebuilt from the tail of the operation log when a document is rehydrated. That covers a retry that races its original; a retry of an already committed op normally never reaches the server, because the reconnecting client [recognises it during catch-up](#reconnect-retries-and-offline-editing). When a client resumes, discard anything still queued from its previous connection, so that a straggler cannot arrive after newer ops.

### Client-Side State Machine

The client owns a small, three-state machine that lets the user keep typing without waiting for the server. The diagram below shows the transitions; the code right after it implements them (`compose`, which merges two consecutive operations into one, and `applyOperation` are omitted).

```mermaid
%% Diagram: Client OT state machine
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Synchronized

    Synchronized --> AwaitingAck: local edit\n(send op, mark pending)
    AwaitingAck --> Synchronized: server ack\n(no buffered ops)

    AwaitingAck --> AwaitingWithBuffer: local edit\n(start buffer)
    AwaitingWithBuffer --> AwaitingWithBuffer: local edit\n(compose into buffer)

    AwaitingWithBuffer --> AwaitingAck: server ack\n(send buffer)

    Synchronized --> Synchronized: remote op\n(apply directly)
    AwaitingAck --> AwaitingAck: remote op\n(transform pending)
    AwaitingWithBuffer --> AwaitingWithBuffer: remote op\n(transform pending and buffer)
```

*Client OT state machine: a single in-flight operation plus an optional buffer keeps the local view always-editable.*

```typescript title="ot/client-ot.ts" collapse={1-12}
type ClientOTState =
  | { type: "synchronized"; serverRevision: number }
  | { type: "awaitingAck"; serverRevision: number; opId: string; pending: Operation }
  | { type: "awaitingWithBuffer"; serverRevision: number; opId: string; pending: Operation; buffer: Operation }

// What the op log records for each revision
type CommittedOp = { revision: number; opId: string; operation: Operation }

class ClientOT {
  private state: ClientOTState = { type: "synchronized", serverRevision: 0 }
  private online = true
  private readonly send: (operation: Operation, opId: string, baseRevision: number) => void
  private readonly applyToEditor: (operation: Operation) => void

  constructor(
    send: (operation: Operation, opId: string, baseRevision: number) => void,
    applyToEditor: (operation: Operation) => void,
  ) {
    this.send = send
    this.applyToEditor = applyToEditor
  }

  // The editor has already applied `operation` locally
  onLocalEdit(operation: Operation): void {
    switch (this.state.type) {
      case "synchronized":
        this.submit(this.state.serverRevision, operation)
        break
      case "awaitingAck":
        this.state = { ...this.state, type: "awaitingWithBuffer", buffer: operation }
        break
      case "awaitingWithBuffer":
        this.state = { ...this.state, buffer: compose(this.state.buffer, operation) }
        break
    }
  }

  onServerAck(opId: string, revision: number): void {
    // A retry can be acked twice; a duplicate must not be mistaken for the ack of the next op
    if (this.state.type === "synchronized" || opId !== this.state.opId) return

    switch (this.state.type) {
      case "awaitingAck":
        this.state = { type: "synchronized", serverRevision: revision }
        break
      case "awaitingWithBuffer":
        this.submit(revision, this.state.buffer)
        break
    }
  }

  onRemoteOperation(revision: number, operation: Operation): void {
    let transformedRemote = operation

    // "right": the remote op is already committed on the server, so it wins ties,
    // matching the server's transform of our op against it.
    if (this.state.type === "awaitingAck" || this.state.type === "awaitingWithBuffer") {
      const [pending, remoteAfterPending] = transform(this.state.pending, transformedRemote, "right")
      this.state = { ...this.state, pending }
      transformedRemote = remoteAfterPending
    }

    if (this.state.type === "awaitingWithBuffer") {
      // The buffer sits on top of pending, so it transforms against the already-shifted remote op
      const [buffer, remoteAfterBuffer] = transform(this.state.buffer, transformedRemote, "right")
      this.state = { ...this.state, buffer }
      transformedRemote = remoteAfterBuffer
    }

    this.state = { ...this.state, serverRevision: revision }
    this.applyToEditor(transformedRemote)
  }

  onDisconnect(): void {
    this.online = false
  }

  // `missed` is every committed op after serverRevision, in revision order
  onReconnect(missed: CommittedOp[]): void {
    for (const op of missed) {
      const isOurs = this.state.type !== "synchronized" && op.opId === this.state.opId
      if (isOurs) this.onServerAck(op.opId, op.revision) // the ack was lost, not the edit
      else this.onRemoteOperation(op.revision, op.operation)
    }
    this.online = true
    if (this.state.type !== "synchronized") {
      this.send(this.state.pending, this.state.opId, this.state.serverRevision) // same id as before
    }
  }

  private submit(serverRevision: number, operation: Operation): void {
    const opId = crypto.randomUUID()
    this.state = { type: "awaitingAck", serverRevision, opId, pending: operation }
    if (this.online) this.send(operation, opId, serverRevision)
  }
}
```

### Snapshot and Compaction

Operation logs grow without bound. Bounding the cost of a fresh document load means rolling a snapshot in periodically and letting old operations age out.

```mermaid
%% Diagram: Snapshot and compaction lifecycle
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    OP["New operation<br/>(rev N)"] --> APPEND["Append to op log<br/>(DynamoDB)"]
    APPEND --> APPLY["Apply to in-memory<br/>document state"]
    APPLY --> BCAST["Broadcast to clients"]

    APPEND --> COUNT{"Ops since<br/>last snapshot<br/>≥ 1000?<br/>or ≥ 1h?"}
    COUNT -- "no" --> WAIT["Continue accepting ops"]
    COUNT -- "yes" --> SNAP["Snapshot worker:<br/>replay from last snapshot,<br/>write new snapshot to S3"]
    SNAP --> ARCH["Archive the replayed ops<br/>to the object store"]
    ARCH --> TTL["Mark old ops with TTL<br/>(keep last 100 for replay)"]
    TTL --> WAIT
```

*Snapshot lifecycle: rebuild from the last snapshot, write the new one, archive the operations, and only then let them expire.*

#### Snapshot Worker

```typescript title="snapshot/worker.ts" collapse={1-8}
class SnapshotWorker {
  private readonly SNAPSHOT_THRESHOLD = 1000          // Operations since last snapshot
  private readonly SNAPSHOT_INTERVAL_MS = 3_600_000   // 1 hour

  async processDocument(documentId: string): Promise<void> {
    const doc = await this.documentStore.getMetadata(documentId)
    const latestSnapshot = await this.snapshotStore.getLatest(documentId)

    const opsSinceSnapshot = doc.currentRevision - (latestSnapshot?.revision ?? 0)
    const timeSinceSnapshot = Date.now() - (latestSnapshot?.createdAt ?? 0)

    const due = opsSinceSnapshot >= this.SNAPSHOT_THRESHOLD || timeSinceSnapshot >= this.SNAPSHOT_INTERVAL_MS
    if (opsSinceSnapshot === 0 || !due) {
      return
    }

    let content = latestSnapshot?.content ?? emptyDocument()
    const operations = await this.opLog.getRange(
      documentId,
      (latestSnapshot?.revision ?? 0) + 1,
      doc.currentRevision,
    )

    for (const op of operations) {
      content = applyOperation(content, op.operation)
    }

    await this.snapshotStore.create({
      documentId,
      revision: doc.currentRevision,
      content,
      createdAt: Date.now(),
    })

    // Archive first: once TTL deletes a row, only the archive can rebuild in-between revisions
    await this.archive.write(documentId, operations)

    // Expire only the rows that newly fell out of the keep-last-100 window
    const firstExpired = Math.max(1, (latestSnapshot?.revision ?? 0) - 99)
    await this.opLog.setTTL(documentId, firstExpired, doc.currentRevision - 100, TTL_30_DAYS)
  }
}
```

### Undo and Redo with Concurrent Edits

Undo in a collaborative editor is **not** "pop the last op off the log." That would erase someone else's intervening work. The standard pattern is selective undo, which ProseMirror's history module implements by design[^pm-history]:

1. Every locally-committed op pushes its **inverse** onto a per-user undo stack at the revision the original op landed.
2. On `Ctrl-Z`, pop the inverse, then **transform it against every server op that has arrived since** the original was applied.
3. Send the transformed inverse as a fresh operation. Redo pushes the inverse-of-the-inverse onto the redo stack and pops it the same way.

```mermaid
%% Diagram: Undo with concurrent remote ops — invert + transform
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User A (editor)
    participant L as Local undo stack
    participant S as Server
    participant R as Remote clients

    Note over U,R: Doc at rev 10
    U->>S: opA — insert "foo" at 100 (baseRev 10)
    S->>S: apply, rev 11
    S->>U: ack (rev 11)
    U->>L: push inverse(opA) = delete(100..103) at rev 11

    Note over R,S: Concurrent remote work
    R->>S: opR1 — insert "X" at 50 (baseRev 11)
    S->>S: apply, rev 12
    S->>U: opR1 (rev 12)
    R->>S: opR2 — delete(80..82) (baseRev 12)
    S->>S: apply, rev 13
    S->>U: opR2 (rev 13)

    Note over U: User hits Ctrl-Z at rev 13
    U->>L: pop inverse(opA)
    U->>U: transform inverse(opA) against opR1, opR2<br/>→ inv_opA_prime = delete(99..102)
    U->>S: send inv_opA_prime (baseRev 13)
    S->>S: apply, rev 14
    S->>U: ack (rev 14)
    S->>R: broadcast inv_opA_prime (rev 14)
    Note over U,R: Converged: foo removed and opR1 opR2 preserved
```

*Undo with concurrent edits: invert the original op, transform the inverse against everything since, then submit it as a fresh op so remote work survives.*

> [!CAUTION]
> Per-user undo stacks are not shared. If Alice undoes after Bob has typed inside Alice's earlier paragraph, Alice's undo only removes Alice's text — Bob's characters stay. Surface this in the UX (e.g. show an "undo affects only your changes" hint) instead of trying to make undo globally LIFO, which is what destroys other users' work in naïve implementations.

The same mechanism extends to undoing any op in the stack, not just the most recent one. Arbitrary selective undo has correctness conditions beyond TP1 (an inverse can interact badly with the ops it is moved past), so test it as its own feature. Cap the undo depth too: every older inverse has more operations to be rebased over.

## Frontend Considerations

### Editor Integration

Most teams build on an existing rich-text editor instead of writing one. The shape of the OT integration depends on the editor's own model:

| Editor      | OT / CRDT story          | Notes                                                                 |
| ----------- | ------------------------ | --------------------------------------------------------------------- |
| ProseMirror | "Steps" (OT-like)        | Used by Atlassian; first-party `prosemirror-collab` package handles step rebasing[^prosemirror-collab] |
| Slate       | Plugin-based             | Flexible, needs an OT or CRDT library bolted on                       |
| Quill       | Delta format (OT-shaped) | Native OT support via Quill Delta                                     |
| Tiptap      | ProseMirror-based        | Its collaboration extension is built on Yjs, a CRDT[^tiptap]          |

Because the operation format above is Delta-shaped, Quill is the shortest path: the editor already emits and accepts these operations. ProseMirror's tree model does not map cleanly onto flat `retain` / `insert` / `delete` ops, so there you use `prosemirror-collab` and rebase steps instead of converting them.

```typescript title="editor/collab-editor.ts" collapse={1-8}
import Quill from "quill"

class CollaborativeEditor {
  private readonly quill: Quill
  private readonly otClient: ClientOT
  private readonly ws: WebSocket

  constructor(container: HTMLElement, documentId: string, clientId: string) {
    // userOnly: Ctrl-Z must not undo other people's edits
    this.quill = new Quill(container, { theme: "snow", modules: { history: { userOnly: true } } })
    this.ws = new WebSocket(`wss://collab.example.com/ws/${documentId}`)

    this.otClient = new ClientOT(
      (operation, opId, baseRevision) =>
        this.ws.send(JSON.stringify({ type: "operation", documentId, clientId, opId, baseRevision, operation })),
      (operation) => this.quill.updateContents(operation.ops, "api"),
    )

    // Forward only the user's own edits, not the remote ones applied with source "api"
    this.quill.on("text-change", (delta, _previous, source) => {
      if (source === "user") this.otClient.onLocalEdit({ ops: delta.ops })
    })

    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data)
      if (message.type === "ack") this.otClient.onServerAck(message.opId, message.revision)
      if (message.type === "remote_operation") this.otClient.onRemoteOperation(message.revision, message.operation)
    }
    this.ws.onclose = () => this.otClient.onDisconnect() // then reconnect with backoff and catch up
  }
}
```

### Presence Rendering

Cursor overlay sketch:

```typescript title="presence/cursor-overlay.ts" collapse={1-20}
interface RemoteCursor {
  clientId: string
  user: { name: string; color: string }
  anchor: number
  head: number
}

class CursorOverlay {
  private cursors: Map<string, RemoteCursor> = new Map()

  updateCursor(cursor: RemoteCursor): void {
    this.cursors.set(cursor.clientId, cursor)
    this.render()
  }

  removeCursor(clientId: string): void {
    this.cursors.delete(clientId)
    this.render()
  }

  private render(): void {
    for (const [clientId, cursor] of this.cursors) {
      const coords = this.positionToCoords(cursor.head)

      this.renderCaret(clientId, coords, cursor.user.color)

      if (cursor.anchor !== cursor.head) {
        this.renderSelection(clientId, cursor.anchor, cursor.head, cursor.user.color)
      }

      this.renderNameLabel(clientId, coords, cursor.user)
    }
  }
}
```

Performance optimizations worth defaulting on:

| Technique                 | Purpose                  | Implementation              |
| ------------------------- | ------------------------ | --------------------------- |
| Throttle cursor updates   | Reduce network traffic   | Max 20 updates/sec          |
| Batch presence broadcasts | Reduce message count     | Collect 50 ms, send batch   |
| Use CSS transforms        | Avoid layout thrashing   | `transform: translate()`    |
| Virtual cursor layer      | Don't mutate editor DOM  | Absolute-positioned overlay |

### Reconnect, Retries and Offline Editing

The nasty case is not a long flight, it is a dropped ack. The server applied the edit, the client never heard back, and a blind retry applies it twice. Two things prevent that: every operation carries an id that is reused on retry, and a reconnecting client catches up on the log *before* it resends anything.

```mermaid
%% Diagram: Reconnect after a lost ack
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: op A (base rev 10)
    S->>S: append as rev 11
    S--xC: ack lost, connection drops
    Note over C: keeps op A pending and buffers new typing
    C->>S: resume from rev 10
    S-->>C: rev 11 (op A), rev 12 (someone else's op)
    C->>C: rev 11 is mine, so treat it as the ack
    C->>C: transform the buffer over rev 12
    C->>S: op B = buffer (base rev 12)
    S-->>C: ack (rev 13)
```

*A lost ack: the client finds its own operation in the log and does not send it twice.*

Offline editing is the same path with a longer gap. There is no separate queue of raw operations to replay, which would have to be rebased anyway: new edits keep composing into the OT client's buffer, and that state is persisted to IndexedDB.

```typescript title="offline/store.ts"
interface OfflineRecord {
  documentId: string
  clientId: string // must survive reloads
  state: ClientOTState // serverRevision, pending op with its opId, composed buffer
  content: DocumentContent // editor content, already including pending + buffer
}

// Written after each OT client transition; one put keeps state and content consistent
function saveOfflineRecord(db: IDBDatabase, record: OfflineRecord): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction("offline", "readwrite")
    tx.objectStore("offline").put(record) // keyPath: ["documentId", "clientId"]
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
}
```

Give each tab its own `clientId`, and on startup drain records left behind by tabs that closed while offline. If the client has been away longer than the op log's TTL, the catch-up operations come from the archive.

> [!CAUTION]
> Offline-then-online is the most common source of subtle convergence bugs. Treat the reconnect path as a separate test suite: lost acks, long disconnects (hours), formatting-only edits, edits to deleted ranges, and edits that cross a snapshot boundary.

## Infrastructure

### Cloud-Agnostic Components

| Component         | Purpose                | Options                       |
| ----------------- | ---------------------- | ----------------------------- |
| WebSocket gateway | Real-time connections  | Nginx, HAProxy, Envoy         |
| Message queue     | Operation streaming    | Kafka, RabbitMQ, NATS         |
| KV store          | Active document state  | Redis, Memcached, KeyDB       |
| Document store    | Operation log          | Cassandra, ScyllaDB, DynamoDB |
| Object store      | Snapshots, media       | MinIO, Ceph, S3-compatible    |
| Relational DB     | Metadata, ACL          | PostgreSQL, CockroachDB       |

### AWS Reference Architecture

```mermaid
%% Diagram: AWS reference architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge
        CF["CloudFront"]
        ALB["Application load balancer"]
    end

    subgraph Compute["ECS / EKS cluster"]
        WS["WebSocket service<br/>(Fargate)"]
        API["Document API<br/>(Fargate)"]
        WORKER["Snapshot workers<br/>(Fargate Spot)"]
    end

    subgraph Data
        REDIS["ElastiCache Redis<br/>(cluster mode)"]
        RDS["RDS PostgreSQL<br/>(Multi-AZ)"]
        DDB["DynamoDB<br/>(on-demand)"]
        S3["S3<br/>(Standard + IA)"]
    end

    subgraph Streaming
        MSK["Amazon MSK<br/>(Kafka)"]
    end

    CF --> ALB
    ALB --> WS
    ALB --> API
    WS --> REDIS
    WS --> DDB
    API --> RDS
    API --> DDB
    API --> S3
    WS --> MSK
    MSK --> WORKER
    WORKER --> S3
```

*AWS reference architecture: CloudFront and ALB front Fargate-hosted services backed by ElastiCache, RDS, DynamoDB, S3, and MSK.*

Service configurations:

| Service                | Configuration                  | Rationale                        |
| ---------------------- | ------------------------------ | -------------------------------- |
| WebSocket (Fargate)    | 4 vCPU, 8 GB RAM               | Memory for active documents      |
| API (Fargate)          | 2 vCPU, 4 GB RAM               | Stateless, scales on traffic     |
| Workers (Fargate Spot) | 2 vCPU, 4 GB RAM               | Cost optimization for async work |
| ElastiCache            | r6g.xlarge cluster             | Sub-ms latency for hot documents |
| RDS PostgreSQL         | db.r6g.2xlarge Multi-AZ        | Metadata queries, ACL            |
| DynamoDB               | On-demand                      | Predictable per-op pricing       |
| S3                     | Standard + Intelligent-Tiering | Hot snapshots, cold history      |

### Scaling Considerations

**WebSocket connection limits:**

- Inbound connections per Linux server are bounded by file descriptors and memory, so the default `ulimit` has to be raised.[^ulimit] The often-quoted ~65k figure is a port limit per (source IP, destination IP, destination port), which bites on the load balancer → backend leg.
- Solution: consistent hashing by document ID across a server pool. An AWS ALB cannot do this itself (its stickiness is cookie-based, so two editors of one document can land on different targets): either the gateway tier forwards each message to the document's owner, or a proxy that hashes on the URL (Envoy, HAProxy, Nginx) does the routing.
- Active documents per server: plan for ~10k (memory-constrained, not socket-constrained), so 3M open documents need roughly 300 servers, each holding about 30k connections.

**Document processor memory:**

- Average document state: ~100 KB.
- Active document with history buffer: ~500 KB.
- An 8 GB server fits roughly ~16k active documents in steady state.

**Operation log partitioning:**

- DynamoDB partition key is `document_id`.
- Hot partition limit is 1,000 WCU (and 3,000 RCU) per partition.[^ddb-partition]
- Solution: split a single document across logical sub-streams only when one document genuinely exceeds that ceiling, which is very rare.

## Limitations and Next Steps

**Known limitations:**

- Server dependency for real-time sync (no true peer-to-peer).
- Per-document process affinity means one hot document is bounded by one server, and memory pressure climbs with very high editor counts.
- On very active documents the snapshot worker trails the log, so cold loads replay more operations.
- Hours of offline work collapse into one large buffered op. It converges, but the merged text after that much divergence can surprise people.

**Possible next steps:**

- Hybrid OT / CRDT (Eg-walker) for stronger offline merging without giving up steady-state efficiency.
- Incremental snapshot deltas to reduce storage churn for very long-lived documents.
- Smarter presence coalescing for large collaborator counts.

## Appendix

### Prerequisites

- Distributed-systems fundamentals (eventual consistency, vector clocks, causal order).
- Real-time communication patterns (WebSocket, SSE).
- Event-sourcing concepts.
- A working understanding of OT or CRDTs (see related articles).

### Terminology

| Term          | Definition                                                                    |
| ------------- | ----------------------------------------------------------------------------- |
| **OT**        | Operational Transformation — algorithm for transforming concurrent operations |
| **TP1 / TP2** | Transformation properties ensuring convergence                                |
| **Revision**  | Monotonic counter representing document state version                         |
| **Operation** | Atomic change to a document (insert, delete, format)                          |
| **Snapshot**  | Full document state at a specific revision                                    |
| **Presence**  | Ephemeral state like cursors and selections                                   |
| **Tombstone** | Marker for deleted content in CRDT systems                                    |

### References

**Architecture and implementation:**

- [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) — Figma engineering blog
- [Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/) — Figma transaction-journal design
- [Realtime editing of ordered sequences](https://www.figma.com/blog/realtime-editing-of-ordered-sequences/) — fractional indexing at Figma
- [Canvas, meet code: building Figma's code layers](http://web.archive.org/web/20250915153621/https://www.figma.com/blog/building-figmas-code-layers/) — Eg-walker in production
- [The data model behind Notion](https://www.notion.com/blog/data-model-behind-notion) — block-based architecture
- [Sharding Postgres at Notion](https://www.notion.com/blog/sharding-postgres-at-notion) — database scaling patterns
- [Scaling the Linear sync engine](https://linear.app/now/scaling-the-linear-sync-engine) — local-first sync architecture

**Operational Transformation:**

- [Apache Wave OT whitepaper](https://svn.apache.org/repos/asf/incubator/wave/whitepapers/operational-transform/operational-transform.html) — protocol spec
- [What's different about the new Google Docs](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html) — Google's 2010 architecture overview
- [Lessons learned from CKEditor 5](https://ckeditor.com/blog/lessons-learned-from-creating-a-rich-text-editor-with-real-time-collaboration/) — production OT for rich text
- [Jupiter collaboration system (Nichols et al., UIST '95)](https://dl.acm.org/doi/10.1145/215585.215706) — the central-server OT design that Google Wave built on
- [Concurrency control in groupware systems (Ellis & Gibbs, SIGMOD '89)](https://dl.acm.org/doi/10.1145/67544.66963) — original OT and dOPT
- [Architectures for Central Server Collaboration — Matthew Weidner](https://mattweidner.com/2024/06/04/server-architectures.html) — modern survey of OT, OT-ish, and CRDT server shapes

**Algorithms and research:**

- [Eg-walker: collaborative text editing](https://arxiv.org/abs/2409.14252) — Gentle & Kleppmann, EuroSys 2025
- [Real differences between OT and CRDT](https://dl.acm.org/doi/10.1145/3375186) — ACM 2020 comparison
- [Peritext: a CRDT for collaborative rich text editing](https://dl.acm.org/doi/10.1145/3555644) — Litt, Lim, Kleppmann, van Hardenberg
- [YATA: near real-time peer-to-peer shared editing](https://www.researchgate.net/publication/310212186_Near_Real-Time_Peer-to-Peer_Shared_Editing_on_Extensible_Data_Types) — the algorithm behind Yjs
- [I was wrong. CRDTs are the future](https://josephg.com/blog/crdts-are-the-future/) — Joseph Gentle (ShareJS) on the OT/CRDT pivot
- [Performance of real-time collaborative editors at large scale](https://inria.hal.science/hal-01351229v1/document) — scaling analysis

**Libraries and protocols:**

- [Yjs `y-protocols/PROTOCOL.md`](https://github.com/yjs/y-protocols/blob/master/PROTOCOL.md) — sync + awareness wire format
- [ShareDB presence docs](https://share.github.io/sharedb/presence) — typed `DocPresence` for cursor alignment
- [ProseMirror collaborative editing guide](https://prosemirror.net/docs/guide/#collab) — step rebasing as OT-ish

**Related articles:**

- [Operational Transformation](../distributed-systems/operational-transformation.md) — deep dive into OT algorithms
- [CRDTs for Collaborative Systems](../distributed-systems/crdt-for-collaborative-systems.md) — alternative approach for offline-first

[^docs-cap]: [Share and manage access to files and folders in Google Drive — Google Drive Help](https://support.google.com/drive/answer/2494822). Google's published limit is "A Google file can only be actively edited on up to 100 open tabs or devices at the same time. If this limit is exceeded, only the owner and some users with edit permissions can make changes." The cap is per open tab or device, not per distinct user identity.
[^new-docs]: [What's different about the new Google Docs: Making collaboration fast](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html), Google Drive Blog, 2010-09-23.
[^ws-frame]: [RFC 6455 §5.2 — Base framing protocol](https://www.rfc-editor.org/rfc/rfc6455#section-5.2). The frame header is 2 bytes minimum, plus 0/2/8 bytes of extended payload length, plus 0 or 4 bytes of mask key — 2-14 bytes total.
[^egwalker]: Joseph Gentle and Martin Kleppmann, [Collaborative text editing with Eg-walker: better, faster, smaller](https://arxiv.org/abs/2409.14252), EuroSys '25 ([ACM DOI](https://dl.acm.org/doi/10.1145/3689031.3696076)).
[^figma-codelayers]: [Canvas, meet code: building Figma's code layers](http://web.archive.org/web/20250915153621/https://www.figma.com/blog/building-figmas-code-layers/), Figma engineering blog, 2025-06-25 (archived copy). The launch announcement [Make your site interactive with code layers](http://web.archive.org/web/20260110053410/https://www.figma.com/blog/introducing-code-layers/) is dated 2025-06-17.
[^notion-lww]: Discussion thread with a Notion engineer: [You don't need a CRDT to build a collaborative experience — Hacker News](https://news.ycombinator.com/item?id=38289327), November 2023. At the time, Notion text was last-write-wins per block, decided by the server.
[^notion-offline]: [How we made Notion available offline](https://www.notion.com/blog/how-we-made-notion-available-offline), Notion blog, 2025-12-11.
[^linear-lse]: [Reverse engineering Linear's sync engine](https://github.com/wzhudev/reverse-linear-sync-engine), a community study endorsed in its README by Linear's CTO: a central server puts all transactions in a total order.
[^tldraw-sync]: [tldraw sync](https://tldraw.dev/docs/sync), tldraw docs: the server-side room holds the authoritative copy of the document.
[^ddb-partition]: [Best practices for designing and using partition keys](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-design.html), Amazon DynamoDB Developer Guide.
[^automerge-3]: [Automerge 3.0](https://automerge.org/blog/automerge-3/), Automerge blog, July 2025.
[^sharedb-presence]: [ShareDB presence](https://share.github.io/sharedb/presence), typed `DocPresence` transforms presence along with operations.
[^pm-history]: [`prosemirror-history`](https://github.com/ProseMirror/prosemirror-history): its history is selective, undoing some changes while keeping later ones intact.
[^tiptap]: [Collaboration extension](https://tiptap.dev/docs/editor/extensions/functionality/collaboration), Tiptap docs.
[^ddb-limits]: [Quotas and constraints in Amazon DynamoDB](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Constraints.html), maximum item size 400 KB.
[^ddb-quota]: [DynamoDB service quotas](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/ServiceQuotas.html): default per-table quota of 40,000 write request units for on-demand tables, adjustable.
[^quill-delta]: [Quill Delta — quilljs.com](https://quilljs.com/docs/delta/). Delta is the OT-friendly operation format used by Quill and a number of downstream editors.
[^prosemirror-collab]: [ProseMirror collaborative editing guide](https://prosemirror.net/docs/guide/#collab). The first-party `prosemirror-collab` plugin handles step-rebasing in the same shape as classic OT.
[^ulimit]: [`getrlimit(2)` / `setrlimit(2)` — Linux manual page](https://man7.org/linux/man-pages/man2/setrlimit.2.html). The default soft `RLIMIT_NOFILE` is conservative; raising it well beyond that is standard practice for WebSocket gateways.
[^jupiter]: David A. Nichols, Pavel Curtis, Michael Dixon, John Lamping, [High-latency, low-bandwidth windowing in the Jupiter collaboration system](https://dl.acm.org/doi/10.1145/215585.215706), UIST '95. The original two-party server-mediated OT design that Google Wave built on; PDF mirror at the [Lively Kernel repository](https://lively-kernel.org/repository/webwerkstatt/projects/Collaboration/paper/Jupiter.pdf).
[^wave-ot]: [Google Wave Operational Transformation whitepaper](https://svn.apache.org/repos/asf/incubator/wave/whitepapers/operational-transform/operational-transform.html), archived under Apache Wave. Documents Wave's "one unacknowledged op per client" extension to Jupiter and the server's role as the canonical orderer.
[^ellis-gibbs]: C. A. Ellis and S. J. Gibbs, [Concurrency control in groupware systems](https://dl.acm.org/doi/10.1145/67544.66963), SIGMOD '89. Introduces dOPT and the convergence / precedence properties; [Cormack (1995)](https://cs.uwaterloo.ca/research/tr/1995/08/dopt.pdf) later showed by counterexample that dOPT is incorrect, and Ressel et al. (1996) formalised the TP1 / TP2 properties.
[^real-differences]: Chengzheng Sun et al., [Real Differences between OT and CRDT under a General Transformation Framework for Consistency Maintenance in Co-Editors](https://dl.acm.org/doi/10.1145/3375186), PACMHCI 2020. The most thorough side-by-side, framing both as instances of the same transformation framework rather than rival paradigms.
[^future-crdt]: Joseph Gentle, [I was wrong. CRDTs are the future](https://josephg.com/blog/crdts-are-the-future/), 2020. The author of ShareJS recanting his long-standing CRDT skepticism after Yjs/Automerge benchmarks closed the speed and size gaps.
[^automerge-binary]: [Automerge binary document format specification](https://automerge.org/automerge-binary-format-spec/) and [Introducing Automerge 2.0](https://automerge.org/blog/automerge-2/). Columnar encoding plus DEFLATE on change chunks gets the on-disk overhead close to the raw text size.
[^peritext]: Geoffrey Litt, Sarah Lim, Martin Kleppmann, Peter van Hardenberg, [Peritext: A CRDT for Collaborative Rich Text Editing](https://dl.acm.org/doi/10.1145/3555644), PACMHCI 2022. Demonstrates that CRDTs can preserve rich-text formatting intent across concurrent edits without falling back to OT.
[^yjs-awareness]: [Yjs `y-protocols` PROTOCOL.md](https://github.com/yjs/y-protocols/blob/master/PROTOCOL.md) and [Awareness API docs](https://docs.yjs.dev/api/about-awareness). Awareness is a separate state-based CRDT layered on top of the document sync protocol; clients are dropped after ~30 seconds without an update.
