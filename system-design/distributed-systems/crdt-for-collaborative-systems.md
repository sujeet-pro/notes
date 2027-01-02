---
title: CRDTs for Collaborative Systems
description: "State-based, operation-based and delta-state CRDTs, the lattice maths behind convergence, sequence CRDTs for collaborative text, how Figma, Yjs, Automerge and Riak use them, and when not to."
date: 2026-07-03
lastVerified: 2027-01-02
tags: ["distributed-systems", patterns, "system-design", crdt, collaboration]
---
# CRDTs for Collaborative Systems

Conflict-free Replicated Data Types (CRDTs) are data structures whose merge function is mathematically guaranteed to converge across distributed replicas without coordination. They solve the central problem of multi-writer collaboration — concurrent updates with eventual consistency — without requiring locks, leader election, or consensus on every write.

This article is for senior engineers who already know what eventual consistency is and want to decide whether a CRDT belongs in their system, which variant to pick, and what they will pay for it operationally.

```mermaid
%% Diagram: CRDT convergence overview
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Mechanism["CRDT convergence"]
        direction TB
        R1["Replica 1<br/>local state"] -->|"state or op"| M(("merge ⊔"))
        R2["Replica 2<br/>local state"] -->|"state or op"| M
        R3["Replica 3<br/>local state"] -->|"state or op"| M
        M -->|"identical result"| C["Converged state<br/>on every replica"]
    end

    subgraph Properties["Required properties of merge ⊔"]
        direction TB
        P1["Commutative: A ⊔ B = B ⊔ A"]
        P2["Associative: (A ⊔ B) ⊔ C = A ⊔ (B ⊔ C)"]
        P3["Idempotent: A ⊔ A = A"]
    end

    C -.->|"guaranteed by"| Properties
```

*CRDTs converge because the merge function is commutative, associative, and idempotent — so order, duplicates, and timing of updates do not matter.*

## Mental model

A CRDT is a triple `(state, update, merge)` where `merge` forms a [join-semilattice](https://en.wikipedia.org/wiki/Semilattice) on the state. Three properties of `merge` together imply convergence:

| Property    | Definition                | Why it matters                            |
| ----------- | ------------------------- | ----------------------------------------- |
| Commutative | `A ⊔ B = B ⊔ A`           | Order in which updates arrive is irrelevant |
| Associative | `(A ⊔ B) ⊔ C = A ⊔ (B ⊔ C)` | Grouping of merges is irrelevant         |
| Idempotent  | `A ⊔ A = A`               | Duplicate or replayed messages are harmless |

Updates must be **monotonic** in the lattice order: the state can only move "up". This is the precondition for the convergence proof in [Shapiro et al.'s 2011 INRIA report RR-7687](https://inria.hal.science/inria-00609399/file/RR-7687.pdf) (Theorem 2.1):

> Assuming eventual delivery and termination, any state-based object that satisfies the monotonic semilattice property is SEC.

The guarantee CRDTs deliver is **Strong Eventual Consistency (SEC)**: every replica that has received the same set of updates is in identical state, and every operation completes locally without blocking. SEC is stronger than vanilla eventual consistency because it pins down *what* "eventually" converges to and forbids divergence as long as deliveries are eventual.

CRDTs come in three deployment shapes that differ only in what travels over the wire:

- **State-based (CvRDT)** — replicas exchange full state and merge via the lattice join. Tolerates any delivery order, duplicates, and message loss. Cost: bandwidth scales with state size.
- **Operation-based (CmRDT)** — replicas broadcast operations only. Cost: requires reliable, exactly-once, causally ordered delivery. Bandwidth scales with operation rate.
- **Delta-state** — replicas exchange incremental state changes (deltas) that are themselves CRDTs. Best of both when the protocol can track per-peer sync points. Formalised by [Almeida, Shoker & Baquero in JPDC 2018](https://www.sciencedirect.com/science/article/abs/pii/S0743731517302332).

```mermaid
%% Diagram: CvRDT vs CmRDT vs delta-state — what travels over the wire
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Replica A
    participant N as Network
    participant B as Replica B
    Note over A,B: State-based (CvRDT)<br/>any delivery order, dups OK
    A->>N: full state S_A (large)
    N->>B: full state S_A
    B->>B: S_B := S_A ⊔ S_B
    Note over A,B: Operation-based (CmRDT)<br/>requires causal exactly-once
    A->>N: op (small)
    N->>B: op (in causal order)
    B->>B: apply(op)
    Note over A,B: Delta-state<br/>any delivery order, peer sync vector
    A->>N: delta δ since v_B (small)
    N->>B: delta δ
    B->>B: S_B := S_B ⊔ δ
```

*What actually travels over the wire under each CRDT variant.*

The choice between them is the same trade-off in three guises: **complexity in the merge function, complexity in the delivery layer, or complexity in delta tracking**. Production systems usually pick a hybrid — Figma uses op-based with server ordering, Yjs and Automerge ship incremental changes in custom binary encodings, Riak replicates state.

## Why naive solutions fail

Before reaching for a CRDT, it is worth being precise about what cheaper alternatives give up.

### Last-Writer-Wins on wall clocks

```typescript title="naive-lww.ts"
function merge<T>(a: { value: T; ts: number }, b: { value: T; ts: number }) {
  return a.ts > b.ts ? a : b
}
```

This looks convergent (it is `max` over timestamps, so commutative, associative, and idempotent as long as timestamps are unique), but it loses data and behaves unpredictably:

- **Clock skew**: a node whose wall clock is 5 s ahead always wins. NTP correction can briefly make `ts` non-monotonic.
- **Lost updates**: two concurrent writes silently overwrite one another.
- **Non-determinism with ties**: equal timestamps need a deterministic tie-breaker; without one, replicas can disagree.

The pragmatic patch is to swap wall clocks for [Lamport timestamps (Lamport, 1978)](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) or [Hybrid Logical Clocks (Kulkarni et al., 2014)](https://cse.buffalo.edu/tech-reports/2014-04.pdf), and to make the conflict resolution explicit (e.g. multi-value or OR-Set instead of LWW).

### Pessimistic locking

Locks make the system unavailable during partitions, add a round-trip to every write, and bring distributed deadlock detection. This is the classic reason CP databases struggle with collaborative editing.

### Consensus on every write

Paxos and Raft give linearizability but pay for it with unavailability under partition (need a majority quorum) and two round trips per write for basic Paxos (one for Multi-Paxos or Raft with a stable leader). P2P or offline-first scenarios are off the table.

The [CAP theorem](https://groups.csail.mit.edu/tds/papers/Gilbert/Brewer2.pdf) makes the trade-off explicit: strong consistency requires coordination, and coordination forfeits availability under partitions. CRDTs sidestep CAP by making concurrent updates **commute by construction** so that no coordination is ever needed for convergence — at the cost of constraining what the data structure can express.

## CRDT variants in detail

### State-based (CvRDT)

Each replica holds the full state. Periodically — by gossip, anti-entropy, or piggy-backed sync — replicas exchange complete states and merge using the lattice join.

When to reach for this:

- The network is unreliable: messages may be lost, duplicated, or reordered.
- State size is bounded or compresses well.
- Merge is computationally cheap.
- You want a simple delivery layer.

Canonical example — the **G-Counter** (grow-only counter), where each node tracks its own increments and merge takes the pairwise maximum:

```typescript title="g-counter.ts" collapse={1-2}
type NodeId = string

interface GCounter {
  counts: Map<NodeId, number>
}

function increment(counter: GCounter, nodeId: NodeId): GCounter {
  const next = new Map(counter.counts)
  next.set(nodeId, (counter.counts.get(nodeId) ?? 0) + 1)
  return { counts: next }
}

function merge(a: GCounter, b: GCounter): GCounter {
  const merged = new Map<NodeId, number>()
  const allNodes = new Set([...a.counts.keys(), ...b.counts.keys()])
  for (const nodeId of allNodes) {
    merged.set(nodeId, Math.max(a.counts.get(nodeId) ?? 0, b.counts.get(nodeId) ?? 0))
  }
  return { counts: merged }
}

function value(counter: GCounter): number {
  return [...counter.counts.values()].reduce((sum, n) => sum + n, 0)
}
```

| Advantage                                     | Cost                                            |
| --------------------------------------------- | ----------------------------------------------- |
| Any gossip protocol works; duplicates are safe | Full state on every sync                        |
| Self-describing state; easy to debug          | State grows with the number of actor IDs / tombstones |
| Tolerates lost or out-of-order messages       | Merge runs on every sync                        |

### Operation-based (CmRDT)

Each replica applies operations locally and broadcasts them. The delivery layer must guarantee **exactly-once, causally-ordered** delivery; given that, operations need only commute when concurrent (a weaker requirement than the full lattice properties).

When to reach for this:

- A reliable causal-broadcast layer is available or buildable.
- Operations are small relative to state size.
- Low-latency propagation matters.

```typescript title="g-counter-op.ts"
type Operation = { type: "increment"; nodeId: string; amount: number }

function apply(counter: number, op: Operation): number {
  return counter + op.amount
}

```

> [!IMPORTANT]
> The delivery layer carries the burden: no duplicates, no losses, causal order. Building this is non-trivial; it is the reason most systems labelled "CmRDT" in the literature are really hybrids in production.

| Advantage                        | Cost                                       |
| -------------------------------- | ------------------------------------------ |
| Small messages — just the op     | Requires a reliable causal-broadcast layer |
| Immediate propagation possible   | Must replay or checkpoint for late joiners |
| Lower steady-state bandwidth     | More subtle to reason about                |

### Delta-state CRDTs

Delta-state CRDTs send only the *change* in state since the last sync — but the change is itself a small CRDT, so the same join operation merges it into the receiver. When the sync state with a peer is unknown (cold start, recovery), the protocol falls back to full state. This is the variant Almeida, Shoker, and Baquero formalised:

> [δ-CRDTs] can achieve the best of both worlds: small messages with an incremental nature, as in operation-based CRDTs, disseminated over unreliable communication channels, as in traditional state-based CRDTs.
> — Almeida, Shoker & Baquero, "Delta State Replicated Data Types" ([arXiv:1603.01529](https://arxiv.org/abs/1603.01529)), published in JPDC 2018.

When to reach for this:

- You want operation-based bandwidth without an exactly-once delivery layer.
- State is large but per-update changes are small.
- The protocol can track sync vectors per peer.

| Advantage                           | Cost                            |
| ----------------------------------- | ------------------------------- |
| Small messages in the common case   | Per-peer sync state to maintain |
| Works over unreliable networks      | Delta storage / GC overhead     |
| Falls back to full-state sync       | More implementation complexity  |

### Variant comparison

| Factor                      | State-based         | Operation-based      | Delta-state          |
| --------------------------- | ------------------- | -------------------- | -------------------- |
| Wire format                 | Full state          | Single operation     | Incremental delta    |
| Delivery requirement        | Any (gossip OK)     | Exactly-once, causal | Any                  |
| Late joiner handling        | Send current state  | Replay history       | Send deltas or state |
| Where the complexity lives  | Merge function      | Delivery layer       | Delta tracking       |
| Network-partition tolerance | Excellent           | Poor                 | Excellent            |
| Typical sync latency        | Higher (batched)    | Lower (immediate)    | Medium               |

```mermaid
%% Diagram: Choosing a CRDT variant
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A[Need a CRDT] --> B{Reliable causal, exactly-once<br/>delivery already there?}
    B -->|Yes| G["Operation-based<br/>(CmRDT)"]
    B -->|No| C{Is the full state small<br/>enough to ship each sync?}
    C -->|Yes| E["State-based<br/>(CvRDT)"]
    C -->|No| F[Delta-state]
    E --> H[Gossip in any order]
    F --> I[Track sync state per peer]
    G --> J[Operate the causal<br/>delivery layer]
```

*Decision flow for picking between state-based, operation-based, and delta-state CRDTs.*

## Common CRDT data structures

Most production CRDT use cases compose a handful of well-understood types.

### Counters

- **G-Counter (grow-only)** — covered above. The building block for everything else.
- **PN-Counter (positive/negative)** — two G-Counters; `value = P − N`. Merge each side independently.

```typescript title="pn-counter.ts" collapse={1-8}
interface PNCounter {
  P: GCounter
  N: GCounter
}

function increment(counter: PNCounter, nodeId: string): PNCounter {
  return { ...counter, P: GCounter.increment(counter.P, nodeId) }
}

function decrement(counter: PNCounter, nodeId: string): PNCounter {
  return { ...counter, N: GCounter.increment(counter.N, nodeId) }
}

function value(counter: PNCounter): number {
  return GCounter.value(counter.P) - GCounter.value(counter.N)
}

function merge(a: PNCounter, b: PNCounter): PNCounter {
  return {
    P: GCounter.merge(a.P, b.P),
    N: GCounter.merge(a.N, b.N),
  }
}
```

### Registers

- **LWW-Register** — a single value tagged with a logical timestamp. Highest timestamp wins, with a deterministic tie-breaker (typically `nodeId`).

```typescript title="lww-register.ts"
interface LWWRegister<T> {
  value: T
  timestamp: number
  nodeId: string
}

function merge<T>(a: LWWRegister<T>, b: LWWRegister<T>): LWWRegister<T> {
  if (a.timestamp > b.timestamp) return a
  if (b.timestamp > a.timestamp) return b
  return a.nodeId > b.nodeId ? a : b
}
```

> [!CAUTION]
> Use Lamport timestamps or HLCs as the timestamp here, never wall clocks. A single skewed node will silently win every conflict.

- **MV-Register (multi-value)** — keeps every concurrent write that has not been causally superseded. Pushes conflict resolution into the application — useful when LWW would discard meaningful work.

```typescript title="mv-register.ts" collapse={1-4}
interface MVRegister<T> {
  values: Map<VectorClock, T>
}

function write<T>(reg: MVRegister<T>, value: T, clock: VectorClock): MVRegister<T> {
  const next = new Map<VectorClock, T>()
  for (const [vc, v] of reg.values) {
    if (!happenedBefore(vc, clock)) {
      next.set(vc, v)
    }
  }
  next.set(clock, value)
  return { values: next }
}

// Keep every entry that no other entry causally supersedes, once each.
function merge<T>(a: MVRegister<T>, b: MVRegister<T>): MVRegister<T> {
  const all = [...a.values, ...b.values]
  const seen = new Set<string>()
  const next = new Map<VectorClock, T>()
  for (const [vc, v] of all) {
    const id = JSON.stringify([...vc].sort())
    if (seen.has(id) || all.some(([other]) => happenedBefore(vc, other))) continue
    seen.add(id)
    next.set(vc, v)
  }
  return { values: next }
}

function read<T>(reg: MVRegister<T>): T[] {
  return [...reg.values.values()]
}
```

### Sets

- **G-Set** — add-only.
- **2P-Set** — separate add-set and remove-set. An element is present if it is in the add-set and not in the remove-set. Once removed, it can never be re-added.
- **OR-Set (Observed-Remove)** — the practical choice. Each `add` produces a unique tag; `remove` only invalidates the tags it has observed, so a concurrent `add` always survives ("add-wins").

```typescript title="or-set.ts" collapse={1-6}
type Tag = string

interface ORSet<T> {
  adds: Map<T, Set<Tag>>
  removed: Set<Tag> // tombstones: without them, merge would resurrect removed tags
}

function add<T>(set: ORSet<T>, element: T, tag: Tag): ORSet<T> {
  const tags = new Set(set.adds.get(element) ?? [])
  tags.add(tag)
  const adds = new Map(set.adds)
  adds.set(element, tags)
  return { adds, removed: set.removed }
}

function remove<T>(set: ORSet<T>, element: T): ORSet<T> {
  const observed = set.adds.get(element) ?? []
  return { adds: set.adds, removed: new Set([...set.removed, ...observed]) }
}

function merge<T>(a: ORSet<T>, b: ORSet<T>): ORSet<T> {
  const adds = new Map<T, Set<Tag>>()
  const allElements = new Set([...a.adds.keys(), ...b.adds.keys()])
  for (const element of allElements) {
    adds.set(element, new Set([...(a.adds.get(element) ?? []), ...(b.adds.get(element) ?? [])]))
  }
  return { adds, removed: new Set([...a.removed, ...b.removed]) }
}

function has<T>(set: ORSet<T>, element: T): boolean {
  return [...(set.adds.get(element) ?? [])].some((t) => !set.removed.has(t))
}
```

The "add-wins" semantics fall out of the algorithm: a `remove` only tombstones the tags it observed, so a tag created concurrently on another replica is preserved through the merge. Production implementations (e.g. Riak's ORSWOT) replace the tombstone set with version-vector bookkeeping.

```mermaid
%% Diagram: OR-Set add-wins concurrent add/remove
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Replica A
    participant B as Replica B
    Note over A,B: Both start with {x: ∅}
    A->>A: add(x) → tag t1<br/>{x: {t1}}
    B->>B: add(x) → tag t2<br/>{x: {t2}}
    A-->>B: sync {x: {t1}}
    B-->>A: sync {x: {t2}}
    Note over A,B: Both: {x: {t1, t2}}
    A->>A: remove(x)<br/>(only observes {t1, t2})<br/>{x: ∅}
    B->>B: add(x) → tag t3<br/>{x: {t1, t2, t3}}
    A-->>B: sync remove of {t1, t2}
    B-->>A: sync {x: {t1, t2, t3}}
    Note over A,B: Add-wins: t3 was not<br/>observed by remove → {x: {t3}}
```

*OR-Set: concurrent add survives a concurrent remove because its tag was not observed.*

## Sequence CRDTs for collaborative text

Text editing is where CRDT design gets hard. Each character needs an identifier that is unique, totally ordered, and stable across replicas, and the algorithm has to handle concurrent inserts at the same position without producing nonsense.

### Why text is hard — RGA's tree of inserts

[RGA (Replicated Growable Array, Roh et al., JPDC 2011)](https://www.sciencedirect.com/science/article/abs/pii/S0743731510002030) models the document as a tree: each new character points at the character it was inserted *after* (its parent), and concurrent inserts at the same parent become sibling children. Read order is a depth-first walk that breaks sibling ties by `(Lamport timestamp DESC, replicaId DESC)`. This is the basis for Automerge's list and text types; Yjs's YATA[^yata] is a closely related algorithm that also records each item's right-hand neighbour.

```mermaid
%% Diagram: RGA tree — concurrent inserts after the same parent
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    ROOT(("⊥ root"))
    H["H<br/>id=(1,A)"]
    I["i<br/>id=(2,A)"]
    EXC1["!<br/>id=(3,A) parent=i"]
    EXC2["?<br/>id=(3,B) parent=i"]
    DOT[".<br/>id=(3,C) parent=i"]
    ROOT --> H --> I
    I --> EXC1
    I --> EXC2
    I --> DOT
```

*Three replicas insert after `i` at once and become siblings, ordered by `(timestamp DESC, replicaId DESC)`, so every replica reads `Hi.?!`. A run typed forwards chains parent to child and stays contiguous.*

[^yata]: Petru Nicolaescu, Kevin Jahns, Michael Derntl & Ralf Klamma, [_Near Real-Time Peer-to-Peer Shared Editing on Extensible Data Types_](https://doi.org/10.1145/2957276.2957310), GROUP 2016. The YATA algorithm Yjs implements (with optimisations for block merging and tombstone GC).

### The interleaving problem

When two users type at the same position concurrently, the merge must keep their text *contiguous*. A naive sort by `(position, timestamp)` does not — it can interleave the characters from the two runs. RGA keeps runs typed *forwards* contiguous, but [Kleppmann et al. show](https://martin.kleppmann.com/papers/interleaving-papoc19.pdf) that it can still interleave concurrent insertions that are not sequential, such as text typed backwards (prepending) — the gap Fugue closes.

```text
Initial:  Hello|World
User A:   Hello|foo|World
User B:   Hello|bar|World
Naive:    Hellofboaor World     ← characters from foo and bar interleaved
Wanted:   HellofoobarWorld      or HellobarfooWorld
```

```mermaid
%% Diagram: Sequence CRDT interleaving problem
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    S0["Initial: Hello | World"]
    subgraph Concurrent["Concurrent edits at the same position"]
        direction TB
        A["User A types: foo"]
        B["User B types: bar"]
    end
    S0 --> Concurrent
    Concurrent --> BAD["Naive or Logoot worst case<br/>Hellofboaor World<br/>characters interleaved"]
    Concurrent --> OK1["RGA (forward typing)<br/>HellofoobarWorld or<br/>HellobarfooWorld"]
    Concurrent --> BEST["FugueMax<br/>maximally<br/>non-interleaving"]
```

*Concurrent same-position inserts: FugueMax is proven to avoid interleaving to the maximum extent possible, including for backward insertions.*

### Algorithm comparison

| Algorithm   | Approach                                | Interleaving                  | ID growth | Notes                                                |
| ----------- | --------------------------------------- | ----------------------------- | --------- | ---------------------------------------------------- |
| RGA         | Linked list + Lamport timestamps        | Backward insertions only       | Linear    | Strong general performance; basis for many libraries |
| Logoot      | Fractional positions                    | Possible                      | Unbounded | Identifiers can grow without bound                   |
| LSEQ        | Adaptive fractional positions           | Possible                      | Sub-linear typical, unbounded worst case | Logoot variant with dynamic base; mitigates growth   |
| Fugue       | Tree of inserts, side-aware ordering    | Rare, unavoidable cases plus a few more | Linear | The FugueMax variant is maximally non-interleaving |
| Eg-walker   | Replays an event-graph DAG on demand    | Depends on ordering CRDT used | Linear    | Order-of-magnitude memory + load-time wins           |

[Fugue, by Weidner & Kleppmann](https://arxiv.org/abs/2305.00583) (preprint 2023; published in IEEE TPDS, Vol. 36 No. 11, November 2025), defines *maximal non-interleaving*: concurrent runs inserted at the same position end up one wholly before the other, except in rare cases where some interleaving is unavoidable. The FugueMax variant is proven to satisfy it; plain Fugue is simpler and may interleave slightly more in those rare cases.

> We introduce two related CRDT algorithms, Fugue and FugueMax, and prove that FugueMax satisfies maximal non-interleaving.
> — Weidner & Kleppmann, "The Art of the Fugue".

### Eg-walker — event graph + transient CRDT

[Eg-walker (Gentle & Kleppmann, EuroSys 2025)](https://dl.acm.org/doi/10.1145/3689031.3696076) is the current state-of-the-art for collaborative text. It stores edits as a directed acyclic *event graph* on disk and keeps the document state as plain text in memory; only when a merge is needed does it walk the relevant subgraph and build a transient CRDT, which is discarded once the merge resolves.

> Compared to existing CRDTs, it consumes an order of magnitude less memory in the steady state, and loading a document from disk is orders of magnitude faster. Compared to OT, merging long-running branches is orders of magnitude faster.
> — Gentle & Kleppmann, "Collaborative Text Editing with Eg-walker", EuroSys 2025.

In OT/CRDT terms it takes the wire format and topology freedom of a CRDT, the memory footprint and load time of plain text (no permanent CRDT bookkeeping), and proven convergence, with maximal non-interleaving if the ordering algorithm underneath provides it. That is the design that closes most of the gap between the two families, and it is being adopted in production — Loro is built on a Fugue + Eg-walker-inspired core, and [Figma adopted Eg-walker for its code-layer text in June 2025](http://web.archive.org/web/20250627163315/https://www.figma.com/blog/building-figmas-code-layers/).

### Rich text — Peritext

[Peritext (Litt, Lim, Kleppmann & van Hardenberg, CSCW 2022)](https://dl.acm.org/doi/10.1145/3555644) handles inline formatting (bold, italic, links) on top of a sequence CRDT.

- **Anchor to character IDs, not offsets.** Formatting boundaries reference the same stable IDs the underlying sequence CRDT uses.
- **Marks are append-only.** "Remove bold" is a counter-mark, not a deletion of the prior "add bold" — preserving idempotence and concurrent safety.
- **Expand on edges by default.** Typing at the right edge of bold text inherits the formatting; this matches user intuition.

## Production implementations

### Figma — server-ordered ops with per-property LWW

For property-level multiplayer (positions, fills, layer ordering), Figma uses an op-based design with [server-side ordering](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/). Their own engineers say it is inspired by CRDTs but "isn't using true CRDTs"; concurrent edits to *different* properties on the same object never conflict, and edits to the *same* property resolve via LWW with the server-assigned order as the timestamp.

- **Transport**: WebSocket from each client to a per-document server worker; server is authoritative for ordering and validation.
- **Conflict resolution**: per-property LWW for design properties; Eg-walker for text inside [code layers](http://web.archive.org/web/20250627163315/https://www.figma.com/blog/building-figmas-code-layers/) (June 2025).
- **Persistence**: in-memory document state, transaction log in DynamoDB, periodic checkpoints to S3.

```mermaid
%% Diagram: Figma multiplayer architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Clients (browser)"]
        direction TB
        C1[Client 1<br/>local doc]
        C2[Client 2<br/>local doc]
        C3[Client 3<br/>local doc]
    end
    Clients <-->|"WebSocket:<br/>ops in / ordered ops out"| S[Multiplayer server<br/>per-document worker]
    S -->|"transaction log"| L[(DynamoDB)]
    S -->|"checkpoint every 30-60s"| B[(S3)]
```

*Figma's multiplayer architecture: server-ordered ops, persistent log + checkpoints.*

What worked: making the server authoritative collapses most conflict-resolution edge cases into "the order the server saw it". What was hard: text editing eventually outgrew the LWW approach, which is why Figma adopted Eg-walker for code layers.

### Yjs — delta-state with run-length encoding

[Yjs](https://docs.yjs.dev/) is the dominant CRDT library on npm — millions of downloads a week. Its design choices target collaborative editors and broad transport agnosticism:

- **Variant**: delta-state with a custom binary encoding; internally it is closer to op-based YATA, but the wire protocol exchanges encoded updates that merge like state.
- **Transport-agnostic**: providers in `y-websocket`, `y-webrtc`, `y-indexeddb`, etc. let the same document run P2P, client-server, or persisted-only.
- **Shared types**: `Y.Map`, `Y.Array`, `Y.Text`, `Y.XmlElement` — they look like JS data structures and produce CRDT updates under the hood.

```mermaid
%% Diagram: Yjs internal architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    APP["Application code"]
    APP -->|"mutations"| ST["Shared types<br/>Y.Map / Y.Array / Y.Text"]
    ST --> SS["Struct store<br/>blocks keyed by (clientId, clock)"]
    SS --> GC["Block merging<br/>+ tombstone GC"]
    GC --> ENC["Update encoder<br/>V2: run-length"]
    ENC -->|"Uint8Array"| PROV["Provider<br/>y-websocket / y-webrtc /<br/>y-indexeddb / custom"]
    PROV <--> NET[("Network or<br/>persistence")]
    NET -->|"remote update"| DEC["Update decoder"]
    DEC --> SS
```

*Yjs internal data flow: shared types → struct store → encoded updates → provider.*

Key optimisations are documented in the [Yrs (Rust port) architecture write-up](https://www.bartoszsypytkowski.com/yrs-architecture/):

- **Block merging** — consecutive operations from the same client collapse into a single struct.
- **V2 encoding** — run-length encoding of repeated fields (influenced by Automerge research).
- **Deleted content GC** — tombstones survive but the deleted content is dropped.

Pain points: tombstones still accumulate over a document's lifetime, and large documents need attention to memory layout.

### Automerge — local-first on verified algorithms

[Automerge](https://automerge.org/) targets [local-first software](https://www.inkandswitch.com/local-first/), where the user's device is primary and the network is incidental.

- **Variant**: change-based; documents merge by exchanging the changes a peer is missing. Rust core with JS/WASM, C, and Swift bindings.
- **Convergence verified in Isabelle/HOL** — Kleppmann et al.'s [OOPSLA 2017 paper](https://martin.kleppmann.com/2017/10/25/verifying-crdt-isabelle.html) gives a machine-checked proof of strong eventual consistency for RGA, OR-Set, and counter algorithms of the kind Automerge builds on. The proofs cover the algorithms, not the Automerge codebase.
- **Compact storage**: a custom column-oriented binary format for change history.
- **Deterministic conflict resolution**: Lamport timestamps and actor IDs make the merge reproducible.

Pain points: performance at scale was the original Achilles heel and drove the complete Rust rewrite; sync protocol design is intricate.

### Riak — CRDTs in the database

Riak was the first widely deployed key-value store to ship CRDT data types as a first-class feature — counters in [Riak 1.4 (July 2013)](https://en.wikipedia.org/wiki/Basho_Technologies) and the full set (counters, sets, maps, registers, flags) in **Riak 2.0 (September 2014)**. It uses a state-based model (the whole object is replicated), vector clocks for causality, and per-bucket type configuration. Basho went into receivership in 2017.

The classic production case study is Riot Games' League of Legends in-game chat — [7.5 M concurrent users at 11 000 messages/second](https://highscalability.com/how-league-of-legends-scaled-chat-to-70-million-players-it-t/), built on Riak with custom application-level CRDTs for friend lists and presence (see also [Riot Games' own writeup](https://www.riotgames.com/en/news/chat-service-architecture-persistence)).

Sharp edges of Riak's set CRDT, documented by Basho engineers in [Brown et al. "Big(ger) Sets"](https://arxiv.org/abs/1605.06424):

- OR-Set writes degrade with cardinality because every insert or remove reads, deserialises, and rewrites the whole set.
- Write performance is poor for sets larger than ~500 KB, and they inherit the `riak_object` size limit; the proposed fix is decomposed delta sets where each element keys an underlying LevelDB entry.

### Side-by-side

| Aspect          | Figma                            | Yjs              | Automerge        | Riak             |
| --------------- | -------------------------------- | ---------------- | ---------------- | ---------------- |
| Variant         | Op-based (server-ordered)        | Delta-state      | Change-based     | State-based      |
| Architecture    | Centralized                      | Any transport    | P2P / local-first | Distributed DB   |
| Offline         | Limited                          | Excellent        | Excellent        | N/A (server)     |
| Rich text       | Eg-walker (code layers)          | Native sequence  | Peritext         | N/A              |
| Maturity        | Production                       | Production       | Production       | Legacy (Basho era) |
| Best fit        | Real-time SaaS canvas            | Editor libraries | Local-first apps | Key-value stores |

## Operational concerns

### Garbage collection

Deleted elements leave **tombstones** — markers that have to outlive every replica that might still hold the original. If A drops a tombstone for `x` while B still holds `x`, the next sync will resurrect `x`.

| Strategy         | Mechanism                                                       | Trade-off                                  |
| ---------------- | --------------------------------------------------------------- | ------------------------------------------ |
| Stability-based  | Drop when known to all replicas                                 | Needs cluster-wide knowledge               |
| Epoch-based      | Periodic version-vector boundary; compact below it              | Needs version-vector tracking              |
| Time-based       | Drop after a grace window (Cassandra: `gc_grace_seconds`)       | Late-rejoining replicas can cause resurrection |
| Consensus-based  | Paxos/2PC to agree on removal                                   | Defeats the coordination-free goal         |

```mermaid
%% Diagram: Tombstone garbage collection — stability vs grace window
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Replica A
    participant B as Replica B
    participant C as Replica C
    Note over A,C: x is removed and tombstone t_x is created
    A->>A: remove x produces t_x
    A-->>B: sync t_x
    A-->>C: sync t_x (delayed)
    Note over A,C: Stability check: A waits until<br/>every replica acks t_x
    B-->>A: ack t_x
    C-->>A: ack t_x (after recovery)
    Note over A,C: Now safe to drop t_x everywhere
    A->>A: GC t_x
    B->>B: GC t_x
    C->>C: GC t_x
    Note over A,C: Time-based shortcut (Cassandra-style)<br/>drop after gc_grace_seconds<br/>RISK: a node returning after the<br/>grace window can resurrect x
```

*Tombstone GC: stability vs. grace-window approaches and the resurrection risk.*

[Apache Cassandra defaults `gc_grace_seconds` to 864 000 (10 days)](https://docs.datastax.com/en/cql-oss/3.x/cql/cql_reference/cqlCreateTable.html); the value should bound the longest expected node-recovery time.

### Causality tracking

CRDTs need to know what "happened-before" what. Three options:

- [**Lamport timestamps (1978)**](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) — a scalar that increments on each event and absorbs the maximum on receive. With a node-ID tie-break it gives a total order consistent with causality, but it can never *detect concurrency*.
- **Vector clocks (Fidge 1988, Mattern 1989)** — one counter per node; can detect happens-before, happens-after, and concurrent. Cost is `O(N)` per timestamp, where `N` is the number of nodes that have ever participated.
- [**Dotted Version Vectors (Preguiça et al., 2010)**](https://arxiv.org/abs/1011.5808) — extend a version vector with a single "dot" identifying the specific event. Lets a server-side replica id stand in for many client writes without losing causal precision; deployed in Riak to fix sibling explosion.
- [**Hybrid Logical Clocks (Kulkarni et al. 2014)**](https://cse.buffalo.edu/tech-reports/2014-04.pdf) — combine wall clock with a logical counter; monotonic, close to physical time, fits in 64 bits, used by CockroachDB, YugabyteDB, and many CRDT systems.

```typescript title="vector-clock.ts" collapse={1-4}
type VectorClock = Map<NodeId, number>

function increment(vc: VectorClock, nodeId: NodeId): VectorClock {
  const next = new Map(vc)
  next.set(nodeId, (vc.get(nodeId) ?? 0) + 1)
  return next
}

function merge(a: VectorClock, b: VectorClock): VectorClock {
  const merged = new Map<NodeId, number>()
  const allNodes = new Set([...a.keys(), ...b.keys()])
  for (const nodeId of allNodes) {
    merged.set(nodeId, Math.max(a.get(nodeId) ?? 0, b.get(nodeId) ?? 0))
  }
  return merged
}

function happenedBefore(a: VectorClock, b: VectorClock): boolean {
  let hasLess = false
  for (const [nodeId, aTime] of a) {
    const bTime = b.get(nodeId) ?? 0
    if (aTime > bTime) return false
    if (aTime < bTime) hasLess = true
  }
  for (const [nodeId, bTime] of b) {
    if (!a.has(nodeId) && bTime > 0) hasLess = true
  }
  return hasLess
}

function concurrent(a: VectorClock, b: VectorClock): boolean {
  return !happenedBefore(a, b) && !happenedBefore(b, a)
}
```

For large `N`, look at [Dotted Version Vector Sets](https://github.com/ricardobcl/Dotted-Version-Vectors), [Interval Tree Clocks (Almeida, Baquero & Fonte, 2008)](https://link.springer.com/chapter/10.1007/978-3-540-92221-6_18), or HLCs to bound the metadata cost.

### Late joiners

A new replica needs enough state to participate. Three patterns:

1. **Full state transfer** — simple, costly, fits state-based CRDTs.
2. **Checkpoint + recent ops** — periodic snapshot, plus the operations since.
3. **Delta sync** — exchange version vectors, compute the delta, ship that.

Eg-walker generalises pattern 2 — the document state on disk is plain text, and the event graph is the operation history; new joiners get the current text plus the relevant subgraph.

## CRDT vs Operational Transformation

### Where they came from

- **Operational Transformation (OT)** was introduced by Ellis & Gibbs in 1989 for grouped editors and matured into the algorithm behind Google Docs (Wave / Apache Wave / ShareDB lineage). Most deployed systems rely on a central server to transform incoming operations against the operations they missed.
- **CRDTs** start with [Oster et al.'s WOOT (CSCW 2006)](https://hal.inria.fr/inria-00108523/document) and the [Shapiro et al. unification (2011)](https://inria.hal.science/inria-00555588/document). They were designed for decentralised and offline-first systems from the start.

### The fundamental difference

OT keeps operations interpreted in their original positions and *transforms* them against intervening operations. CRDTs sidestep transformation by giving every operation enough metadata to be applicable in any order without conflict.

```text
OT     → User A: insert("X", 5)  -- transform vs B's insert(_, 3) → insert("X", 6)
        → User B: insert("Y", 3)  -- already in transformed form     → insert("Y", 3)
CRDT   → User A: insert("X", id_a)  -- apply directly
        → User B: insert("Y", id_b)  -- apply directly
        → ordering decided by id_a vs id_b
```

| Aspect                    | OT                                            | CRDT                                                |
| ------------------------- | --------------------------------------------- | --------------------------------------------------- |
| Architecture              | Usually relies on a central server            | Works P2P or centralized                            |
| Offline                   | Poor (server-mediated)                        | Excellent                                           |
| Intent preservation       | Strong — transformations target intent        | Algorithm-dependent                                 |
| Implementation complexity | High — transform functions are easy to get wrong | Moderate — lattice properties keep you honest       |
| Proof of correctness      | Historically hard (many published bugs)       | Mathematical proofs available; some machine-checked |

Pick OT when the system is always-online, the architecture is centralised, and you have OT infrastructure already. Pick a CRDT when offline-first, P2P, or unreliable-network operation is a requirement, or when you want a mathematical convergence guarantee.

The most useful counterweight to "use a CRDT" is Kleppmann's [_CRDTs: The Hard Parts_ (2020)](https://martin.kleppmann.com/2020/07/06/crdt-hard-parts-hydra.html), which surfaces the move, interleaving, undo, and metadata-cost problems that a textbook CRDT does not solve. Joseph Gentle's [_I was wrong. CRDTs are the future_ (2020)](https://josephg.com/blog/crdts-are-the-future/) records the same conclusion from the OT side of the debate.

## Common pitfalls

### Unbounded state growth

Apps that store every operation see load times grow with history length. Plan for periodic snapshots, tombstone GC with a defensible grace window, or compaction (Eg-walker on-disk event graphs are one approach).

### Assuming strong consistency

A "Undo" feature defined as "undo the last operation" breaks under concurrency: "the last" is ambiguous. Define undo as "undo *my* last operation" and use causal consistency for ordering questions.

### Wall clocks and big sets

The two failures already described deserve a place on the checklist: last-writer-wins on wall clocks lets one skewed node win every conflict, and a single large OR-Set makes each write rewrite the whole thing. Use logical clocks or HLCs, and split big sets across keys.

### Ignoring merge complexity

A naive merge that is `O(n²)` works fine until the document grows. Profile with realistic sizes, and consider delta-state to bound the work per sync.

## Implementation guide

### Choosing a library

```mermaid
%% Diagram: CRDT library selection
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    A[Need collaborative<br/>data structure] --> B{Existing library<br/>fits the data shape?}
    B -->|Yes| C["Pick by runtime:<br/>JS/TS → Yjs or Automerge<br/>Rust+JS → Loro or Diamond Types<br/>JVM → Akka Distributed Data<br/>Erlang → riak_dt"]
    B -->|No| D{Team has<br/>CRDT depth?}
    D -->|No| I[Use a library anyway —<br/>CRDTs are subtle]
    D -->|Yes| J{Performance<br/>critical?}
    J -->|No| I
    J -->|Yes| K[Build custom +<br/>formal verification]
```

*Choosing a CRDT library: prefer existing libraries unless you have CRDT depth and a strict performance bar.*

| Library                                                              | Language | Best for                          | Maturity   |
| -------------------------------------------------------------------- | -------- | --------------------------------- | ---------- |
| [Yjs](https://docs.yjs.dev/)                                         | JS / TS  | Collaborative editors             | Production |
| [Automerge](https://automerge.org/)                                  | Rust + JS / WASM | Local-first apps           | Production |
| [Loro](https://loro.dev/)                                            | Rust + JS / WASM | Rich text, movable trees   | Production |
| [Diamond Types](https://github.com/josephg/diamond-types)            | Rust     | High-performance text             | Plain text only; in development |
| [Akka Distributed Data](https://doc.akka.io/libraries/akka-core/current/typed/distributed-data.html) | JVM | Actor systems                  | Production (BSL licence since 2022; [Apache Pekko](https://github.com/apache/pekko) is the open-source fork) |
| [riak_dt](https://github.com/basho/riak_dt)                          | Erlang   | Key-value stores                  | Legacy (Basho era) |

### Building custom — sanity checklist

Only justified when no library fits and you have CRDT expertise:

- [ ] Define merge semantics precisely *before* coding.
- [ ] Prove commutativity, associativity, and idempotence (or use an existing CRDT primitive that already has these proofs).
- [ ] Use Lamport timestamps or HLCs — never wall clocks.
- [ ] Decide tombstone GC strategy upfront.
- [ ] Test under partition (e.g. with Jepsen) and with injected latency.
- [ ] Benchmark with realistic data and operation rates.
- [ ] Consider mechanised proofs (TLA+, Isabelle/HOL) for anything safety-critical.

## When NOT to use a CRDT

CRDTs are not free. They are the wrong tool when the problem is fundamentally a coordination problem dressed up as a merge problem. Reach for something else when:

- **You need a global invariant.** "Bank balance never goes negative", "ticket inventory never oversells", "username unique across users" — these are coordination requirements. A CRDT will converge, but it cannot stop two replicas from concurrently spending the last dollar. Use a transactional store, a queue + serialised consumer, or actual consensus (Raft, Paxos, etcd, FoundationDB).
- **The data model is mostly relational with cross-row constraints.** Foreign keys, joins, secondary indexes, ACID transactions across rows — none of this is what a CRDT optimises for. CRDTs assume conflicts are merge-resolvable; relational invariants assume they are not.
- **You actually need linearizability.** Read-your-writes across all replicas, externally-observable ordering, leases — Paxos/Raft are the right primitives.
- **The conflict resolution semantics are debatable.** If "what should happen when two users edit the same field at once" has no defensible answer at the data layer, pushing it into a CRDT just hides the question. Surface it in the UI (multi-value reads, conflict prompts) or design the schema so concurrent edits target different fields.
- **Storage and bandwidth are the binding constraints.** Tombstones, vector clocks, and operation history compound. If your dataset is mostly immutable history (event sourcing), an append-only log with deterministic projections beats a CRDT on every axis.
- **One writer is realistic.** Single-leader replication with read replicas is simpler, cheaper, and more familiar. Adopt CRDTs only when multi-writer is a real product requirement (offline editing, P2P, multi-region active/active).
- **You need to delete data permanently and quickly** (right-to-be-forgotten, secrets rotation). Tombstones leak metadata about the deleted item until GC; cryptographic erasure or a coordinated purge is more honest.

> [!CAUTION]
> "We need eventual consistency" is not the same as "we need a CRDT". Plain LWW with HLCs, single-leader replication, or an event log with deterministic projections are usually simpler and good enough; CRDTs earn their complexity only when concurrent multi-writer merges are a hard requirement.

## Appendix

### Terminology

| Term                  | Definition                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------- |
| **CvRDT**             | Convergent (state-based) CRDT.                                                                     |
| **CmRDT**             | Commutative (operation-based) CRDT.                                                                |
| **Tombstone**         | Marker for a deleted element; must persist until every replica has observed it.                    |
| **Vector clock**      | Logical clock that captures full causality across nodes.                                           |
| **Lamport timestamp** | Scalar logical clock; consistent with causality, cannot detect concurrency.                        |
| **HLC**               | Hybrid Logical Clock — physical wall clock + logical counter; monotonic, fits in 64 bits.          |
| **Join-semilattice**  | Set with a `merge` operation that is commutative, associative, and idempotent.                     |
| **SEC**               | Strong Eventual Consistency — replicas in identical state once they have received the same updates. |
| **OT**                | Operational Transformation — server-mediated alternative to CRDTs.                                 |

### References

**Foundational papers:**

- [A Comprehensive Study of Convergent and Commutative Replicated Data Types](https://inria.hal.science/inria-00555588/document) — Shapiro, Preguiça, Baquero & Zawirski, INRIA RR-7506, 2011. The definitive CRDT reference.
- [Conflict-free Replicated Data Types (SSS 2011)](https://link.springer.com/chapter/10.1007/978-3-642-24550-3_29) — Shapiro et al., conference paper version ([INRIA RR-7687](https://inria.hal.science/inria-00609399/file/RR-7687.pdf)).
- [Interleaving Anomalies in Collaborative Text Editors](https://martin.kleppmann.com/papers/interleaving-papoc19.pdf) — Kleppmann, Gomes, Mulligan & Beresford, PaPoC 2019.
- [Delta State Replicated Data Types](https://www.sciencedirect.com/science/article/abs/pii/S0743731517302332) — Almeida, Shoker & Baquero, JPDC Vol. 111, January 2018. ([arXiv preprint, 2016](https://arxiv.org/abs/1603.01529).)
- [Pure Operation-Based Replicated Data Types](https://arxiv.org/abs/1710.04469) — Baquero, Almeida & Shoker. Pure op-based CRDTs.
- [Verifying Strong Eventual Consistency in Distributed Systems](https://martin.kleppmann.com/2017/10/25/verifying-crdt-isabelle.html) — Gomes, Kleppmann, Mulligan & Beresford, OOPSLA 2017. Isabelle/HOL proofs for RGA, OR-Set, and Increment-Decrement Counter.

**Sequence and rich text:**

- [The Art of the Fugue: Minimizing Interleaving in Collaborative Text Editing](https://www.computer.org/csdl/journal/td/2025/11/11181220/2akrxcH1WG4) — Weidner & Kleppmann, IEEE TPDS Vol. 36 No. 11, November 2025 ([arXiv preprint, 2023](https://arxiv.org/abs/2305.00583)).
- [Collaborative Text Editing with Eg-walker: Better, Faster, Smaller](https://dl.acm.org/doi/10.1145/3689031.3696076) — Gentle & Kleppmann, EuroSys 2025.
- [Peritext: A CRDT for Collaborative Rich Text Editing](https://dl.acm.org/doi/10.1145/3555644) — Litt, Lim, Kleppmann & van Hardenberg, PACM HCI Vol. 6, CSCW2, November 2022.
- [Data consistency for P2P collaborative editing (WOOT)](https://hal.inria.fr/inria-00108523/document) — Oster, Urso, Molli & Imine, CSCW 2006. Original WOOT paper; [Karayel & Gonzàlez (Distributed Computing, 2022)](https://dl.acm.org/doi/10.1007/s00446-021-00414-6) provide a machine-checked proof of strong eventual consistency.
- [Replicated abstract data types: Building blocks for collaborative applications (RGA)](https://www.sciencedirect.com/science/article/abs/pii/S0743731510002030) — Roh, Jeon, Kim & Lee, JPDC Vol. 71 No. 3, 2011.
- [Near Real-Time Peer-to-Peer Shared Editing on Extensible Data Types (YATA)](https://doi.org/10.1145/2957276.2957310) — Nicolaescu, Jahns, Derntl & Klamma, GROUP 2016. The algorithm Yjs implements.
- [Logoot: A Scalable Optimistic Replication Algorithm for Collaborative Editing on P2P Networks](https://hal.inria.fr/inria-00432368/document) — Weiss, Urso & Molli, ICDCS 2009.
- [LSEQ: an Adaptive Structure for Sequences in Distributed Collaborative Editing](https://hal.archives-ouvertes.fr/hal-00921633/document) — Nédelec, Molli, Mostefaoui & Desmontils, DocEng 2013.

**Causality and clocks:**

- [Time, Clocks, and the Ordering of Events in a Distributed System](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) — Lamport, CACM 1978.
- [Dotted Version Vectors: Logical Clocks for Optimistic Replication](https://arxiv.org/abs/1011.5808) — Preguiça, Baquero, Almeida, Fonte & Gonçalves, 2010.
- [Interval Tree Clocks: A Logical Clock for Dynamic Systems](https://link.springer.com/chapter/10.1007/978-3-540-92221-6_18) — Almeida, Baquero & Fonte, OPODIS 2008.
- [Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases](https://cse.buffalo.edu/tech-reports/2014-04.pdf) — Kulkarni, Demirbas, Madeppa, Avva & Leone, 2014. Hybrid Logical Clocks.

**Production implementations:**

- [How Figma's Multiplayer Technology Works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) — Figma Engineering Blog.
- [Canvas, Meet Code: Building Figma's Code Layers](http://web.archive.org/web/20250627163315/https://www.figma.com/blog/building-figmas-code-layers/) — Figma Engineering Blog, June 2025 (archived copy). Eg-walker adoption.
- [Yjs Documentation](https://docs.yjs.dev/) and the [Yrs architecture deep dive](https://www.bartoszsypytkowski.com/yrs-architecture/).
- [Automerge](https://automerge.org/).
- [Riak Data Types](https://docs.riak.com/riak/kv/2.2.3/learn/concepts/crdts/index.html); [Big(ger) Sets](https://arxiv.org/abs/1605.06424); [Riot Games chat persistence write-up](https://www.riotgames.com/en/news/chat-service-architecture-persistence); [How League of Legends Scaled Chat to 70 Million Players](https://highscalability.com/how-league-of-legends-scaled-chat-to-70-million-players-it-t/).
- [Loro](https://loro.dev/) and the [Loro Eg-walker note](https://loro.dev/docs/concepts/event_graph_walker).

**Critique and the OT/CRDT debate:**

- [CRDTs: The Hard Parts](https://martin.kleppmann.com/2020/07/06/crdt-hard-parts-hydra.html) — Kleppmann, Hydra 2020. The list-move, interleaving, undo, and metadata-cost problems still open in textbook CRDTs.
- [I was wrong. CRDTs are the future](https://josephg.com/blog/crdts-are-the-future/) — Joseph Gentle, 2020. Author of ShareJS / Wave reverses position from OT to CRDTs.
- [Making CRDTs 98% More Efficient](https://jakelazaroff.com/words/making-crdts-98-percent-more-efficient/) — Jake Lazaroff, 2023. Encoding wins for state-based CRDTs (palette tables, RLE, custom binary), inspired by the Ink & Switch and Yjs work.

**Background:**

- [crdt.tech](https://crdt.tech/) — community index of papers and implementations.
- [Local-First Software](https://www.inkandswitch.com/local-first/) — Ink & Switch's seven-property essay.
