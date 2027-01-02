---
title: Operational Transformation
description: "How Operational Transformation powers real-time collaborative editing: transformation functions, TP1 and TP2 with worked counterexamples, client-server versus peer-to-peer, undo, history pruning, and OT versus CRDTs."
date: 2026-09-08
lastVerified: 2027-01-02
tags: ["distributed-systems", patterns, "system-design", collaboration]
---
# Operational Transformation

OT is the family of algorithms behind Google Docs, Apache Wave and CKEditor real-time collaboration (it is also widely assumed to sit behind Microsoft Word co-authoring, though Microsoft has not published that engine). It rewrites concurrent operations so that every replica converges to the same document without locking and without throwing away anyone's edit. Despite three decades of academic work, many published OT transformation functions have been proven incorrect. Production systems sidestep the hardest correctness property by funnelling every operation through a central server. This note covers how OT works, where it breaks, which variants survive contact with reality, and how it compares to CRDTs.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    A["Client A: 'abc'<br/>O_A = Ins(0, 'x')"]
    B["Client B: 'abc'<br/>O_B = Del(2)"]
    S["Server: one canonical history<br/>orders O_A, then transforms O_B against it"]

    A -->|"O_A"| S
    B -->|"O_B"| S
    S -->|"O_B' = Del(3)"| RA["Client A: 'xab'"]
    S -->|"O_A = Ins(0, 'x')"| RB["Client B: 'xab'"]
```

*Two concurrent operations are ordered by the server and transformed so that both clients end with the same string.*

## Why concurrent editing is hard

### Three approaches that fail

**Last-write-wins (LWW).** Two users edit `hello` concurrently:

- User A inserts `x` at position 0 → `xhello`.
- User B deletes character at position 4 → `hell`.

LWW discards one edit. Collaborative editors cannot drop user intent — that is the whole product.

**Locking.** Lock the document or a region during edits. With a 100 ms round-trip and a user typing five characters per second, the typist spends a large share of the session waiting for locks. Google's 2010 announcement of the rewritten Docs editor cited support for **up to 50 simultaneous editors** ([Google Cloud Blog, April 2010](https://cloud.googleblog.com/2010/04/laying-foundation-for-new-google-docs.html)); locking would serialize all of them.

**Apply operations as received.** Both clients start with `abc`:

- A: `Insert('x', 0)` → sends `Ins(0,'x')`.
- B: `Delete(2)` → sends `Del(2)`.

B has already applied its own delete (`ab`), so A's insert gives B `xab`. A has already applied its insert (`xabc`), so B's untransformed `Del(2)` removes `b` instead of `c` and leaves `xac`. A and B end at different strings: **divergence**.

### Intent is tied to a state

Every operation encodes intent **relative to a specific document state**. When two operations are concurrent (neither happened before the other), their positions no longer refer to the same thing. A system can either force a single order before anyone edits (locking, serialization) or let everyone edit and rewrite operations so that they stay meaningful in whatever order they arrive. OT picks the second option.

## How OT works

Three ideas carry the model:

- **Operations** (insert, delete, retain, attribute change) carry positions that go stale the moment a concurrent edit lands.
- **Transformation functions** adjust one operation against a concurrent one that has already been applied, so that it still expresses what its author meant.
- **Convergence properties** define what "correct" means. The two in the literature are TP1 (the two orders of a pair of operations agree) and TP2 (transforming a third operation past those two gives the same answer along either order).

The most useful practical fact up front: **TP2 cannot be satisfied with plain insert/delete operations**, but a central server removes the need for it. Google Docs, Apache Wave, CKEditor, ShareDB and ot.js are all client-server systems.

### Transformation functions

The transformation function `T` (sometimes `IT`, for *inclusive transform*) takes two concurrent operations defined on the same state `S`. `T(O2, O1)` is `O2` rewritten so that it can be applied after `O1`. Correctness means `S` followed by `O1` then `T(O2, O1)` equals `S` followed by `O2` then `T(O1, O2)`.

For a plain string there are four cases, and they are mostly position shifting:

```ts title="ot-string.ts"
type Op =
  | { kind: "ins"; pos: number; char: string; site: string }
  | { kind: "del"; pos: number; site: string }
  | { kind: "noop" }

// Rewrite `a` so that it can be applied after `b`. Both were authored on the same state.
function transform(a: Op, b: Op): Op {
  if (a.kind === "noop" || b.kind === "noop") return a

  if (a.kind === "ins" && b.kind === "ins") {
    // Same position: a deterministic tie-break, identical on every replica.
    const aFirst = a.pos < b.pos || (a.pos === b.pos && a.site < b.site)
    return aFirst ? a : { ...a, pos: a.pos + 1 }
  }
  if (a.kind === "ins") return a.pos <= b.pos ? a : { ...a, pos: a.pos - 1 }
  if (b.kind === "ins") return a.pos < b.pos ? a : { ...a, pos: a.pos + 1 }

  // Two deletes of the same character: the second one has nothing left to do.
  if (a.pos === b.pos) return { kind: "noop" }
  return a.pos < b.pos ? a : { ...a, pos: a.pos - 1 }
}

function apply(doc: string, op: Op): string {
  if (op.kind === "ins") return doc.slice(0, op.pos) + op.char + doc.slice(op.pos)
  if (op.kind === "del") return doc.slice(0, op.pos) + doc.slice(op.pos + 1)
  return doc
}
```

The edge cases are where real implementations go wrong: equal positions in insert/insert (someone has to yield), an insert at the position being deleted (the insert stays put, the delete moves right), and a double delete (one becomes a no-op).

### A worked transform pair

Both sites start at `abc`. Site A types `Ins(0, 'x')` while site B runs `Del(2)`. Each applies its own edit at once and transforms the other's on arrival:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    S0["Both sites: 'abc'"]
    S0 -->|"A: Ins(0, 'x')"| SA["A sees 'xabc'"]
    S0 -->|"B: Del(2)"| SB["B sees 'ab'"]
    SA -->|"apply T(Del, Ins) = Del(3)"| F["Both sites: 'xab'"]
    SB -->|"apply T(Ins, Del) = Ins(0, 'x')"| F
```

*The two paths form a diamond. TP1 is the requirement that it closes.*

### Convergence properties: TP1 and TP2

Ressel et al. (1996), [_An Integrating, Transformation-Oriented Approach to Concurrency Control and Undo in Group Editors_](https://dl.acm.org/doi/10.1145/240080.240305), introduced two transformation properties (originally C1 and C2). Writing $O_a \circ O_b$ for "apply $O_a$, then $O_b$":

- **TP1 (path-pair convergence).** For any state `S` and any two concurrent operations:

  $$ S \circ O_1 \circ T(O_2, O_1) \;=\; S \circ O_2 \circ T(O_1, O_2) $$

- **TP2 (path independence for triples).** For any three concurrent operations, transforming the third past the other two gives the same operation along either route:

  $$ T(T(O_3, O_1),\, T(O_2, O_1)) \;=\; T(T(O_3, O_2),\, T(O_1, O_2)) $$

The functions above satisfy TP1. They do not satisfy TP2, and three keystrokes are enough to show it. Start with `abc` and take three concurrent operations: `Ins(1, 'x')` from site 1, `Del(0)` from site 2, and `Ins(0, 'z')` from site 3. Site 3 clearly put `z` before `x`.

| Route | Apply in this order | Result |
| :--- | :--- | :--- |
| Insert `x` first | `Ins(1,'x')`, then `Del(0)`, then `z` transformed to `Ins(0,'z')` | `zxbc` |
| Delete first | `Del(0)`, then `x` transformed to `Ins(0,'x')`, then `z` transformed to `Ins(1,'z')` | `xzbc` |

Deleting `a` collapses "before `a`" and "after `a`" into the same position. The second route has forgotten which side `z` was on and falls back to the site tie-break.

This is not a bug you can patch with a cleverer tie-break. Randolph et al. (2013), [_On Consistency of Operational Transformation Approach_](https://arxiv.org/abs/1302.3292), used controller synthesis to show that no transformation function over the classical insert/delete signature satisfies both TP1 and TP2. You need extra information (tombstones, identifiers, context vectors), or an architecture that never asks for TP2.

> [!IMPORTANT]
> The impossibility result applies to **classical signatures**: operations described only by position and character. Tombstone Transformation Functions (TTF) escape it by extending the signature. Context-based OT (COT) avoids needing TP2 by controlling the order of transformation. Neither contradicts the theorem.

### The dOPT puzzle

The first OT algorithm, dOPT (Ellis and Gibbs, 1989), failed for a different reason, and it is worth knowing because it is the easiest mistake to repeat. Cormack's [two-site counterexample](https://cs.uwaterloo.ca/research/tr/1995/08/dopt.pdf) (1995) goes like this. Both sites hold `abcdefg`. Site 1 deletes the `a`. Concurrently, site 2 deletes the `a` and then the `e`.

Site 2's second delete is "position 4" in `bcdefg`, a document in which `a` is already gone. Site 1 has also removed `a`, so the position is still right. dOPT nevertheless transforms it against site 1's delete, shifts it to position 3 and removes `d`. Site 1 ends with `bcefg`, site 2 with `bcdfg`.

The rule that was broken: `T(a, b)` is only meaningful when `a` and `b` are **defined on the same state**. An operation that already reflects an edit must not be shifted for it again. No choice of priorities repairs this. Later algorithms track each operation's context (a two-dimensional state space in Jupiter, an interaction graph in adOPTed, context vectors in COT). Sun and Ellis (CSCW 1998) named the scenario the *dOPT puzzle*.

### Other invariants

| Invariant                  | Meaning                                                                                                  |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| Causality preservation     | Operations apply in an order consistent with happened-before. Enforced via vector clocks or server seq#. |
| Intention preservation     | Each operation's effect matches what the user meant, even after transformation.                          |
| Convergence                | All sites reach the same state after applying the same set of operations in any valid order.             |

### Failure modes

| Failure             | Impact                                   | Mitigation                                                  |
| ------------------- | ---------------------------------------- | ----------------------------------------------------------- |
| TP1 violation       | Documents diverge permanently            | Property-based testing of `T`; theorem-prover verification. |
| Context violation   | An edit is counted twice (dOPT puzzle)   | Transform only operations defined on the same state.        |
| TP2 violation       | Divergence with three+ concurrent ops    | Use server-ordered architecture (TP2 is no longer needed).  |
| Causality violation | Ops apply out of order                   | Vector clocks or server-assigned sequence numbers.          |
| Transform bugs      | Silent corruption                        | State checksums, periodic reconciliation snapshots.         |

## Client-server OT (Jupiter and Wave)

The Jupiter system at Xerox PARC ([Nichols et al., UIST 1995](https://dl.acm.org/doi/10.1145/215585.215706)) introduced the centralized form of OT that most production OT editors descend from. The server keeps one canonical operation history. For each incoming operation it:

1. Transforms the operation against every server operation the client had not seen when it wrote it.
2. Assigns the next revision number.
3. Acknowledges the sender and broadcasts the transformed operation to everyone else.

The whole server side fits in a few lines, which is much of the appeal:

```ts title="server.ts"
function onClientOp(server: { doc: string; log: Op[] }, op: Op, baseRevision: number): Op {
  for (const applied of server.log.slice(baseRevision)) {
    op = transform(op, applied)
  }
  server.doc = apply(server.doc, op)
  server.log.push(op)
  return op // ack the sender, broadcast to the rest
}
```

Each client tracks three things:

- **Server revision**: the last server revision it has incorporated.
- **Pending operation**: sent, not yet acknowledged.
- **Buffer**: local operations made while the pending one is in flight.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant S as Server
    participant O as Other clients

    C->>S: Op1, based on rev 5
    Note over C: Later edits go to the buffer
    S-->>C: Revs 6 and 7 from others
    Note over C: Transform them past Op1 and the buffer
    S->>S: Transform Op1 against revs 6 and 7
    S-->>C: Ack, Op1 is rev 8
    S-->>O: Broadcast Op1' as rev 8
    C->>S: Buffered ops, based on rev 8
```

*The server linearizes operations. Clients transform incoming operations against whatever the server has not yet acknowledged.*

**Why this avoids TP2.** TP2 matters only when one operation can be transformed along several different paths. With a central sequencer every operation takes exactly one path, the one the server picks, so the transformation functions only need TP1.

**The ACK rule.** Wave's [OT whitepaper](https://svn.apache.org/repos/asf/incubator/wave/whitepapers/operational-transform/operational-transform.html) requires a client to wait for an acknowledgment before sending its next operation (or batch). Meanwhile, local edits collect in the buffer; on ACK the buffer is composed and sent. This keeps the server's job one-dimensional.

The ACK rule exists because of a specific failure: if a client sends `Op1` and then `Op2` without waiting, the server sees two independent operations. `Op2` was written against the state *after* `Op1`, so once `Op1` is transformed, `Op2`'s positions and context are wrong.

The client side of the protocol:

```ts title="client-state.ts"
interface ClientState {
  serverRevision: number
  pending: Op | null
  buffer: Op[]
}

function onLocalEdit(state: ClientState, op: Op): ClientState {
  if (state.pending) {
    // op was authored on top of pending, so it needs no transform yet
    return { ...state, buffer: [...state.buffer, op] }
  }
  send(op, state.serverRevision)
  return { ...state, pending: op }
}

function onRemoteOp(state: ClientState, remote: Op): ClientState {
  let incoming = remote
  const rebase = (local: Op): Op => {
    const next = transform(local, incoming)
    incoming = transform(incoming, local) // both sides use the original pair
    return next
  }
  const pending = state.pending && rebase(state.pending)
  const buffer = state.buffer.map(rebase)
  applyToEditor(incoming)
  return { serverRevision: state.serverRevision + 1, pending, buffer }
}

function onAck(state: ClientState): ClientState {
  const [next, ...rest] = state.buffer
  const serverRevision = state.serverRevision + 1
  if (next) send(next, serverRevision)
  return { serverRevision, pending: next ?? null, buffer: rest }
}
```

Note the order inside `rebase`: both calls must see the pre-transform `local` and `incoming`, otherwise you have reintroduced the dOPT puzzle by hand. This version sends one buffered operation per round trip to stay short; real clients compose the whole buffer into one.

| Aspect                    | Client-server                  | Peer-to-peer            |
| ------------------------- | ------------------------------ | ----------------------- |
| TP2 requirement           | Not needed                     | Required                |
| Correctness proofs        | Straightforward (TP1 only)     | Notoriously hard        |
| Server dependency         | Required                       | None                    |
| Round trips               | One acknowledgment per batch   | No central hop          |
| Offline support           | Limited buffer                 | Native                  |
| Implementation effort     | Moderate                       | Very high               |

## Distributed OT

### Peer-to-peer (adOPTed, GOTO, SOCT)

In a peer-to-peer deployment each site keeps its own history and transforms incoming operations against it. Without a sequencer, three or more sites can apply the same operations along different paths, so TP2 has to hold.

The control algorithms in this line, such as adOPTed ([Ressel et al., CSCW 1996](https://dl.acm.org/doi/10.1145/240080.240305)) and GOTO ([Sun and Ellis, CSCW 1998](https://dl.acm.org/doi/10.1145/289444.289469)), rely on the transformation functions to provide it. Function sets that claimed to do so kept falling to counterexamples, several found mechanically with theorem provers ([Imine et al., ECSCW 2003](https://inria.hal.science/inria-00107652); [Oster et al., INRIA RR-5795, 2005](https://inria.hal.science/inria-00071213v1/document)). That work led to TTF.

Raph Levien sums it up in [_Towards a unified theory of Operational Transformation and CRDT_](https://medium.com/@raphlinus/towards-a-unified-theory-of-operational-transformation-and-crdt-70485876f72f):

> For a decade or so, TP2 was something of a philosopher's stone, with several alchemists of OT claiming that they had found a set of transforms satisfying TP2, only for counterexamples to emerge later.

| Proposal | Year | What was claimed | What happened |
| :--- | :--- | :--- | :--- |
| dOPT | 1989 | Convergence over broadcast | Counterexample by Cormack (1995), shown above |
| adOPTed functions (Ressel et al.) | 1996 | TP1 and TP2 | Counterexample found by theorem prover (Imine et al., 2003) |
| SOCT2 functions | 1998 | TP2, with a hand proof | Counterexample found by theorem prover (Oster et al., 2005) |
| IMOR (Imine et al.) | 2003 | TP1 and TP2, prover-checked | Later refuted |
| SDT | 2004 | TP2 | Later refuted |

By 2006 the TTF authors could write that none of the published proposals satisfied both properties ([abstract](https://inria.hal.science/inria-00109039v1/document)).

### Wave federation

Google Wave tried to extend its client-server OT into a federated, multi-server protocol. Joseph Gentle, an ex-Wave engineer:

> We got it working, kinda, but it was complex and buggy. We ended up with a scheme where every wave would arrange a tree of wave servers… But it never really worked.[^gentle-blog]

Google shut Wave down in 2012, and the federated protocol never got a production proving ground.

### Tombstone Transformation Functions (TTF)

TTF ([Oster et al., CollaborateCom 2006](https://inria.hal.science/inria-00109039v1/document)) gets around the TP2 impossibility by extending the operation signature. Instead of representing the document as a string, TTF represents it as a sequence of `(char, visible)` cells. A delete sets `visible = false` but leaves the cell in place as a tombstone:

```ts title="ttf.ts"
interface TombstoneCell {
  char: string
  visible: boolean
  id: UniqueId
}

type Document = TombstoneCell[]

function deleteAt(doc: Document, pos: number): Document {
  let visibleSeen = 0
  for (const cell of doc) {
    if (!cell.visible) continue
    if (visibleSeen === pos) {
      cell.visible = false
      return doc
    }
    visibleSeen++
  }
  return doc
}
```

Because a delete never removes a cell, it never shifts anything (only inserts do), so a concurrent operation never loses the landmark its position refers to. In the three-operation example above, the deleted `a` is still there to keep `z` on its left and `x` on its right. Oster et al. used the SPIKE theorem prover to verify that the tombstone functions satisfy both TP1 and TP2.

**Cost.** Tombstones accumulate. A long-lived document needs distributed garbage collection — itself a hard problem — to reclaim space. Production deployments typically snapshot the document periodically and truncate tombstones older than the oldest pending operation reference.

### Context-based OT (COT)

COT ([Sun and Sun, IEEE TPDS 20(10), 2009](https://dl.acm.org/doi/abs/10.1109/TPDS.2008.240)) takes a different route. Each operation carries a **context vector** recording which operations had been applied when it was generated. Comparing contexts tells a site exactly what to transform against, and it does so in one consistent total order.

So only TP1 is needed from the functions: the order is fixed, and the situation that would require TP2 never arises. COT also supports undoing any operation at any time. It has been used in research systems such as CoWord and CoMaya, but has nothing like the production exposure of the Jupiter line.

## Undo with concurrent operations

Undo in a single-user editor is stack manipulation. In a collaborative editor it is a correctness problem of its own: by the time the undo lands, concurrent operations have shifted the document, so "invert the operation and apply it" targets stale positions.

Sun's *ANYUNDO* algorithm ([CSCW 2000](https://dl.acm.org/doi/10.1145/358916.358990); refined in [Sun 2002, *Undo as concurrent inverse in group editors*](https://dl.acm.org/doi/10.1145/586081.586085)) is the canonical formal treatment. It introduces three **inverse properties** that the transformation function must satisfy alongside TP1:

- **IP1.** Applying an operation followed by its inverse is the identity: `O ∘ O⁻¹ = I`.
- **IP2.** The pair `O ∘ O⁻¹` has no observable effect on the transformation of any concurrent operation — it must not perturb the transform path of other ops.
- **IP3.** Transforming an inverse op `O⁻¹` against a concurrent op `O'` (itself first transformed to follow `O`) gives the same result as inverting the transform of `O` against `O'`: `T(O⁻¹, T(O', O)) = T(O, O')⁻¹`.

The diagram shows the basic case. A concurrent remote `Del` is sequenced between a local `Ins` and the user's undo, so the inverse of the insert has to be transformed against that delete before it is applied. IP3 is what guarantees the transformed inverse agrees with the inverse of the transformed operation.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Site A
    participant S as Server
    participant B as Site B

    Note over A,B: Initial state: 'abc'
    A->>S: O1 = Ins(2, 'X')
    S->>S: Sequence O1 (rev 1) → 'abXc'
    B->>S: O2 = Del(1) (concurrent edit by B, authored on 'abc')
    S-->>B: Broadcast O1
    S->>S: Sequence O2 (rev 2) → 'aXc'
    S-->>A: Broadcast O2
    Note over A,B: Both sites: 'aXc'

    A->>S: Undo(O1) — A wants its insert reverted
    Note over S: Naive: invert O1 = Del(2). But position 2 in 'aXc' is 'c', not 'X'.
    S->>S: Transform the inverse of O1 against O2: Del(1)
    S->>S: Result: 'ac' (X removed, B's delete preserved)
    S-->>A: Ack undo
    S-->>B: Broadcast undo'
    Note over A,B: Both sites: 'ac'
```

*The inverse of O1 is transformed against O2 before being applied. Naive inversion would delete the wrong character.*

Two design choices matter in production:

- **Global vs selective undo.** Global undo rolls back the most recent operation in the global history regardless of author — simple semantics, surprising user experience ("why did my edit just disappear?"). Selective undo lets a user undo only their own most recent operation, which requires authorship in the operation log and per-author undo stacks. Google Docs and CKEditor 5 ship selective undo: Ctrl+Z reverts only your own changes.
- **Undo of a remote op.** ANYUNDO supports it; many production engines deliberately do not, because the user-experience implications ("you just undid my last edit") are worse than the implementation cost. Shao et al. give a [selective-undo algorithm that runs in O(|H|)](https://www.binshao.info/download/undo-group2010.pdf), linear in the history length.

## History pruning

The operation log grows monotonically; without pruning, opening a long-lived document replays millions of ops. Engines want to truncate aggressively but cannot truncate freely: every client whose `serverRevision` is older than the truncation point will be unable to transform its in-flight ops against the missing history.

The standard pattern is a **snapshot + watermark**:

- Periodically materialize the document state as a snapshot at revision `R`.
- Record `R_min` = `min(serverRevision)` across all currently-connected clients (and recently-disconnected ones within an SLA window).
- Truncate operations older than `R_min`. Clients holding a `serverRevision` below `R_min` are forced to reload the document from the latest snapshot.

ShareDB covers the load-time half of this with [milestone snapshots](https://share.github.io/sharedb/document-history): periodically saved states that let it replay ops from the nearest snapshot instead of from creation. Tombstone-based variants (TTF, RGA-style CRDTs) need the same scheme plus a separate tombstone GC pass — itself a hard distributed problem because a client that comes back online after months may reference a tombstone the rest of the system has forgotten.

## Production implementations

### Google Docs

Google's 2010 rewrite of the Docs editor introduced character-level OT with three operation kinds (insert text, delete text, apply style to a range) and an event-sourced revision log. The visible document is the result of replaying the log from the initial state, which gives Docs:

- Free revision history ("see previous versions").
- Append-only persistence with no in-place mutation.
- Recovery from any point in time.

Google reported support for up to 50 simultaneous editors at launch ([Google Cloud Blog](https://cloud.googleblog.com/2010/04/laying-foundation-for-new-google-docs.html)); the data model is described in [_Conflict resolution_](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs_22.html) and [_Making collaboration fast_](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html).

Rich text is where the simple string model stops being enough: formatting and nesting need a richer operation set, cursors and selections have to be transformed along with the content, and presence (who is where) needs its own channel.

Joseph Gentle's verdict on the centralized model:

> You're right about OT — it gets crazy complicated if you implement it in a distributed fashion. But implementing it in a centralized fashion is actually not so bad. Its the perfect choice for google docs.[^gentle-hn]

### Apache Wave

The open-sourced Google Wave codebase remains the most detailed public reference for production-grade OT. The [Apache Wave OT whitepaper](https://svn.apache.org/repos/asf/incubator/wave/whitepapers/operational-transform/operational-transform.html) documents:

- An XML-based document model. Every character, start tag, and end tag is an *item*; gaps between items are *positions*.
- A small operation vocabulary: `Retain(n)`, `InsertCharacters(s)`, `DeleteCharacters(n)`, `InsertElement`, `DeleteElement`, attribute mutations.
- Composition: $(B \circ A)(d) = B(A(d))$ — operations compose into batches.
- The strict ACK rule between client and server.

Wave's federation attempt — letting independent Wave servers cooperate without a single central sequencer — is the cautionary tale every collaborative-system designer should know.

### Microsoft Word / Office 365

Microsoft has not published the algorithm behind real-time co-authoring in Word, Excel and PowerPoint, so treat any claim that it is Jupiter-style OT as inference. What is documented: real-time collaboration arrived in Office Online in 2013 and in the Word 2016 desktop client in 2015[^office365-coauthor], with the document hosted in OneDrive or SharePoint. Separately, the CoWord research project (not a Microsoft product) used OT to turn Word into a collaborative editor without changing its source code[^cscw2004-coword]. That work was later commercialized as CodoxWord by Codox.

### CKEditor 5

CKEditor's collaboration team published a [retrospective](https://ckeditor.com/blog/lessons-learned-from-creating-a-rich-text-editor-with-real-time-collaboration/) on building OT for a tree-structured rich-text model. Their experience report makes three points worth keeping in mind:

- When they started in 2015, only one academic paper on OT for trees existed, and they could find no evidence anyone was actively building production OT for trees.
- Tree models force *operation breaking*: a single transform can split one operation into multiple (for example, removing a range that crosses a paragraph boundary). The op set has to be designed around this from the start.
- They support **selective undo** — a user can undo their own changes without rolling back collaborators' edits — which requires explicit tracking of authorship in the operation history.

| Aspect | Google Docs | Apache Wave | CKEditor 5 |
| :--- | :--- | :--- | :--- |
| Architecture | Client-server | Client-server, plus federation attempts | Client-server |
| Document model | Linear, with range styles | XML wavelets | Tree |
| Rich text | Range operations | Elements and annotations | Native tree operations |
| Undo | Per author | Per author | Per author |
| Status | In production | Discontinued | Commercial product |

## OT vs CRDTs

A new collaborative-editing project should start by asking whether OT or a CRDT (conflict-free replicated data type) fits better. They attack the same problem from opposite directions: OT keeps operations small and repairs them on arrival; CRDTs give every element an identity so that merges commute without repair.

| Dimension          | Operational Transformation (centralized)        | CRDTs (e.g. Yjs, Automerge)                     |
| ------------------ | ----------------------------------------------- | ----------------------------------------------- |
| Convergence proof  | TP1 + central sequencer                         | Algebraic — commutative, associative, idempotent |
| Topology           | Star (clients ↔ server)                         | Arbitrary (P2P, mesh, server, hybrid)           |
| Offline editing    | Limited buffer; long offline windows are hard   | Native — merge any time, any order              |
| Server requirement | Mandatory                                       | Optional                                        |
| Memory             | Operation log + snapshots                       | Tombstones + metadata per character (typically) |
| Rich text          | Mature (Google Docs, CKEditor)                  | Mature (Yjs `Y.XmlFragment`, Automerge marks)    |
| Undo               | Global or per-author with explicit tracking     | Library-dependent (Yjs ships `UndoManager`)     |
| Network bandwidth  | Small (op delta)                                | Larger metadata, but sync protocols compress well |
| Best for           | Single-server SaaS with low-latency clients     | Local-first, offline-first, or fully distributed apps |

Placed on the two axes that decide most cases, topology and length of offline periods:

| | Mostly online | Long offline periods |
| :--- | :--- | :--- |
| **Central server** | OT's home ground (Jupiter model): small operations, TP1 only, mature rich text | OT copes by buffering, but reconciliation cost grows with both backlogs; a CRDT with a sync server is usually simpler |
| **Peer-to-peer** | Possible with TTF or COT, but a CRDT is usually simpler | CRDT territory: native multi-way merge, per-actor undo, tombstone or metadata GC to manage |

Joseph Gentle's [_I was wrong. CRDTs are the future_](https://josephg.com/blog/crdts-are-the-future/) is the canonical "OT author switches sides" essay; Martin Kleppmann's [_CRDTs: The Hard Parts_](https://martin.kleppmann.com/2020/07/06/crdt-hard-parts-hydra.html) is the canonical "CRDTs are not free either" counterweight.

### The case against OT, and the reply

The local-first argument, from Kleppmann et al.'s [_Local-First Software_](https://www.inkandswitch.com/essay/local-first/) and Kleppmann's 2022 CACM column [_Convergence_](https://martin.kleppmann.com/papers/convergence-cacm.pdf) (which calls the OT/CRDT trade-offs nuanced), is not that OT is wrong. It is that OT has architectural costs that rule it out for a class of products:

- **A central server is mandatory in practice.** TP1-only OT works because the server linearizes operations. No sequencer-free OT has comparable production use.
- **Implementations are bug-prone.** Decades of published peer-to-peer functions have been refuted, and even server-based engines need rich-text and tree extensions that the literature covers thinly.
- **Every edit pays a round trip.** Local application is optimistic, but edits sit in a buffer until acknowledged. Long offline windows are not a first-class case.

The reply from the production side:

- Google Docs and CKEditor 5 show that a server is an acceptable constraint for a SaaS product, where the user needs the network anyway.
- Server-based OT has a small in-document metadata footprint compared with tombstone-heavy CRDTs, and its debugging story is an event log.
- Production-ready rich-text CRDTs (Yjs `Y.XmlFragment`, Automerge) arrived well over a decade after comparable OT engines.

Both are right. The question is which constraint matters more in your product. If you can require connectivity, OT through an established library (ShareDB, CKEditor 5) is a low-risk choice. If the product is local-first, multi-device or long-offline, start with a CRDT (Yjs, Automerge).

## Choosing and building

Building OT from scratch is rarely the right call. Decide the family first:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A["Need real-time collaborative editing"] --> B{"Can mandate central server<br/>and acceptable RTT?"}
    B -->|Yes| C["Client-server OT<br/>(Jupiter / Wave model)"]
    C --> C1["TP1 only; ACK rule;<br/>Google Docs, Wave,<br/>CKEditor 5, ShareDB"]

    B -->|No — offline-first or P2P| D{"Strict OT semantics required?<br/>(per-op intent, op log auditable)"}
    D -->|No — eventual convergence is enough| E["Use a CRDT<br/>(Yjs, Automerge, RGA)"]
    D -->|Yes — must be OT| F{"Topology"}
    F -->|"Mostly central with<br/>rare offline windows"| C
    F -->|"True P2P / federated"| G["Extended-signature OT<br/>(TTF or COT)"]
    G --> G1["TP2 satisfied via tombstones (TTF)<br/>or avoided via context vectors (COT);<br/>limited production exposure"]
```

*Client-server OT covers most OT use. Reach for TTF, COT or a CRDT only when offline-first or serverless operation is a hard requirement.*

### Library options

| Library          | Language        | Architecture       | Best for                      |
| ---------------- | --------------- | ------------------ | ----------------------------- |
| ShareDB          | Node.js         | OT, client-server  | JSON / structured data        |
| ot.js            | JavaScript      | OT, client-server  | Plain text (unmaintained; last npm release 2014) |
| CKEditor 5       | JavaScript      | OT, client-server  | Commercial rich text          |
| Yjs              | JavaScript / WASM | CRDT             | Local-first, offline-first    |
| Automerge        | Rust + JS       | CRDT               | JSON documents, P2P           |
| y-quill, Tiptap  | JavaScript      | CRDT (via Yjs)     | Rich text + offline           |

### Custom-build checklist

Only when no library fits and you can absorb a multi-quarter research risk.

- [ ] Pick architecture: **client-server** unless you have a hard reason not to.
- [ ] Define a minimal op set — every additional op multiplies transformation pairs.
- [ ] Implement TP1-satisfying transformation functions; document the tie-break rule.
- [ ] Add server sequencing so TP2 is structurally unnecessary.
- [ ] Build the client state machine (server-revision, pending, buffer) and exercise the ACK path.
- [ ] Add state checksums and a divergence-recovery snapshot path.
- [ ] Use server-assigned revisions and idempotent delivery, so a retried operation is not applied twice.
- [ ] Property-based test every transformation pair against TP1 with `fast-check` or equivalent.
- [ ] Fuzz test with artificial latency, packet reordering, and duplicate delivery.

Joseph Gentle wrote on the ShareJS site in 2011 that "Wave took 2 years to write and if we rewrote it today, it would take almost as long to write a second time." He revised that view in 2016: "I no longer believe that wave would take 2 years to implement now - mostly because of advances in web frameworks and web browsers."[^gentle-estimate]

## Common pitfalls

### Reaching for peer-to-peer OT

It can feel cleaner than depending on a server. It is not: peer-to-peer needs TP2, plain operations cannot provide it, and the extended-signature designs (TTF, COT) have far less production exposure than CRDTs. If you need offline-first or peer-to-peer, use a CRDT.

### Treating a client's operations as independent

Sending `Op2` before `Op1` is acknowledged makes the server treat a dependent edit as a concurrent one. Enforce the ACK rule: buffer, and rebase the buffer on every remote operation.

### Keeping every operation forever

A heavily edited document accumulates millions of operations, and loading it replays them all. Take periodic snapshots and prune behind them, as in [History pruning](#history-pruning).

### Inconsistent tie-breaking

When two inserts land on the same position exactly one must move, and every replica must move the same one. Pick one rule (site ID order is common) and implement it identically everywhere.

### Testing only the happy path

Two clients, low latency and no reordering will not surface anything. Interesting OT bugs need several concurrent operations and unlucky ordering, so use property-based tests for the functions and fuzzing for the protocol:

```ts title="tp1.test.ts"
import fc from "fast-check"

test("TP1: both transformation paths converge", () => {
  fc.assert(
    fc.property(arbitraryConcurrentPair(), ({ doc, a, b }) => {
      const left = apply(apply(doc, a), transform(b, a))
      const right = apply(apply(doc, b), transform(a, b))
      expect(left).toEqual(right)
    }),
  )
})
```

The generator matters: `arbitraryConcurrentPair` should draw positions that are valid for the document, give the two operations different site IDs, and bias towards equal and adjacent positions, which is where the bugs live.

## References

- Ellis, C.A. & Gibbs, S.J. (1989). [_Concurrency Control in Groupware Systems_](https://dl.acm.org/doi/10.1145/67544.66963). ACM SIGMOD'89. The original dOPT, from the GROVE editor.
- Cormack, G.V. (1995). [_A Counterexample to the Distributed Operational Transform and a Corrected Algorithm for Point-to-point Communication_](https://cs.uwaterloo.ca/research/tr/1995/08/dopt.pdf). University of Waterloo Technical Report CS-95-08. First published refutation of dOPT.
- Imine, A. et al. (2003). [_Proving Correctness of Transformation Functions in Real-Time Groupware_](https://inria.hal.science/inria-00107652). ECSCW 2003.
- Nichols, D.A. et al. (1995). [_High-latency, low-bandwidth windowing in the Jupiter collaboration system_](https://dl.acm.org/doi/10.1145/215585.215706). ACM UIST'95. Foundation for client-server OT.
- Ressel, M. et al. (1996). [_An Integrating, Transformation-Oriented Approach to Concurrency Control and Undo in Group Editors_](https://dl.acm.org/doi/10.1145/240080.240305). ACM CSCW'96. Defined TP1/TP2 (then C1/C2).
- Sun, C. & Ellis, C. (1998). [_Operational transformation in real-time group editors: issues, algorithms, and achievements_](https://dl.acm.org/doi/10.1145/289444.289469). ACM CSCW'98. GOT/GOTO; named the dOPT puzzle.
- Sun, C. (2000). [_Undo any operation at any time in group editors_](https://dl.acm.org/doi/10.1145/358916.358990). ACM CSCW 2000.
- Sun, C. (2002). [_Undo as concurrent inverse in group editors_](https://dl.acm.org/doi/10.1145/586081.586085). ACM TOCHI 9(4). The ANYUNDO algorithm and the IP1/IP2/IP3 inverse properties.
- Sun, D., Xia, S., Sun, C. & Chen, D. (2004). [_Operational transformation for collaborative word processing_](https://dl.acm.org/doi/10.1145/1031607.1031681). ACM CSCW'04. CoWord — OT applied to Microsoft Word through transparent adaptation.
- Oster, G. et al. (2005). [_Proving correctness of transformation functions in collaborative editing systems_](https://inria.hal.science/inria-00071213v1/document). INRIA RR-5795. SPIKE counterexamples to SOCT2, SDT, IMOR.
- Oster, G. et al. (2006). [_Tombstone Transformation Functions for Ensuring Consistency in Collaborative Editing Systems_](https://inria.hal.science/inria-00109039v1/document). CollaborateCom 2006. TTF.
- Sun, D. & Sun, C. (2009). [_Context-Based Operational Transformation in Distributed Collaborative Editing Systems_](https://dl.acm.org/doi/abs/10.1109/TPDS.2008.240). IEEE TPDS 20(10):1454-1470. COT.
- Shao, B., Li, D. & Gu, N. (2010). [_An algorithm for selective undo of any operation in collaborative applications_](https://www.binshao.info/download/undo-group2010.pdf). ACM Group'10. O(|H|) selective undo.
- Spiewak, D. (2010). _Understanding and Applying Operational Transformation_ — [Part 1](http://www.codecommit.com/blog/java/understanding-and-applying-operational-transformation/), Part 2, Part 3 on codecommit.com. The pragmatic Java-flavoured walkthrough most early OT implementers learned from.
- Randolph, A. et al. (2013). [_On Consistency of Operational Transformation Approach_](https://arxiv.org/abs/1302.3292). EPTCS 107 (Infinity'12). Formal impossibility of TP1+TP2 for classical signatures.
- Levien, R. (2016). [_Towards a unified theory of Operational Transformation and CRDT_](https://medium.com/@raphlinus/towards-a-unified-theory-of-operational-transformation-and-crdt-70485876f72f). Synthesis essay.
- Gentle, J. (2020). [_I was wrong. CRDTs are the future_](https://josephg.com/blog/crdts-are-the-future/). Ex-Wave / ShareJS author's retrospective.
- Kleppmann, M. et al. (2019). [_Local-first software_](https://www.inkandswitch.com/essay/local-first/). Ink & Switch. The OT-vs-CRDT framing through the lens of user data ownership.
- Kleppmann, M. (2020). [_CRDTs: The Hard Parts_](https://martin.kleppmann.com/2020/07/06/crdt-hard-parts-hydra.html). The CRDT counterweight.
- Kleppmann, M. (2022). [_Research for Practice: Convergence_](https://martin.kleppmann.com/papers/convergence-cacm.pdf). Communications of the ACM 65(11). Curated survey of CRDTs, OT, mergeable replicated data types, and CALM/invariant confluence.
- [Apache Wave OT Whitepaper](https://svn.apache.org/repos/asf/incubator/wave/whitepapers/operational-transform/operational-transform.html).
- [Google Drive Blog (2010): _Making collaboration fast_](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs.html) and [_Conflict resolution_](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs_22.html).
- [Microsoft 365 Blog (2015): _Word real-time co-authoring — a closer look_](https://www.microsoft.com/en-us/microsoft-365/blog/2015/10/30/word-real-time-co-authoring-a-closer-look/).
- [CKEditor: _How collaborative editing drove CKEditor 5's architecture_](https://ckeditor.com/blog/lessons-learned-from-creating-a-rich-text-editor-with-real-time-collaboration/).
- [ShareDB on GitHub](https://github.com/share/sharedb), [Yjs on GitHub](https://github.com/yjs/yjs), [ot.js documentation](https://ot.js.org/).

[^gentle-hn]: Joseph Gentle, [Hacker News comment on Collaborative Editing in ProseMirror, 2015-08-04](https://news.ycombinator.com/item?id=10003918).

[^gentle-blog]: Joseph Gentle, [_I was wrong. CRDTs are the future_](https://josephg.com/blog/crdts-are-the-future/), 2020.

[^gentle-estimate]: The 2011 statement is quoted in Wikipedia's [_Operational transformation_](https://en.wikipedia.org/wiki/Operational_transformation) article, citing an archived copy of sharejs.org; the revision is [Gentle's Hacker News comment, 2016-08-18](https://news.ycombinator.com/item?id=12311984).

[^cscw2004-coword]: Sun, D., Xia, S., Sun, C. & Chen, D. [_Operational transformation for collaborative word processing_](https://dl.acm.org/doi/10.1145/1031607.1031681). ACM CSCW 2004. Academic work, not a description of Microsoft's co-authoring engine.

[^office365-coauthor]: Microsoft 365 Blog, [_Word real-time co-authoring — a closer look_](https://www.microsoft.com/en-us/microsoft-365/blog/2015/10/30/word-real-time-co-authoring-a-closer-look/), 30 October 2015.
