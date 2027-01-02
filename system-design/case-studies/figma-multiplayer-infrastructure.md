---
title: "Figma: Building Multiplayer Infrastructure for Real-Time Design Collaboration"
description: "How Figma built real-time multiplayer editing for 200 concurrent users by rejecting both OT and pure CRDTs in favor of server-authoritative last-writer-wins at the property level, backed by Rust and DynamoDB."
date: 2026-10-22
lastVerified: 2027-01-02
tags: ["case-study", "system-design", "distributed-systems", reliability]
---

# Figma: Building Multiplayer Infrastructure for Real-Time Design Collaboration

Figma lets up to 200 people edit one design file at once, and does it without Operational Transformation or a general-purpose CRDT. The server orders property-level writes and the last one wins. This note covers why that is enough for a design tool, how the hard cases (tree moves, ordering, undo) work, and what had to be added later for durability and scale.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Clients["Browser Clients A...N\n(WebAssembly + WebGPU)"]

    subgraph MP["Multiplayer Server (Rust)"]
        direction TB
        WS["WebSocket Layer\n(Node.js)"]
        RP["Rust Process\n(per document)"]
        Auth["Authoritative State\nMap&lt;ObjectID, Map&lt;Property, Value&gt;&gt;"]
        WS --> RP --> Auth
    end

    Persist["Persistence\nDynamoDB Journal (WAL, ~0.5s)\n+ S3 Checkpoints (30-60s)"]
    LiveGraphSys["LiveGraph (Go)\nedge → cache → Postgres,\nreplication-stream invalidator"]

    Clients <-->|"WebSocket deltas @ 30 FPS"| WS
    RP --> Persist
    Clients <-.->|"GraphQL-like subscriptions"| LiveGraphSys
```

*Two sync paths: document edits go through a per-document Rust process over WebSockets; everything else reaches clients through LiveGraph, backed by PostgreSQL.*

## The design in one page

- **Document model**: a file is a tree of objects, each a map of properties, much like the HTML DOM. Think `Map<ObjectID, Map<Property, Value>>`.
- **Conflict resolution**: per property. The server's processing order decides the winner, so there are no vector clocks or server-side tombstones.
- **Ordering**: siblings are sorted by a fractional index, so an insert never renumbers its neighbours.
- **Performance**: the document-handling core of the server was rewritten from TypeScript to Rust in 2018, with one child process per open document.
- **Durability**: a write-ahead journal in DynamoDB sits between the S3 checkpoints.
- **Two sync systems**: the multiplayer server owns file contents; LiveGraph, a Go service that tails PostgreSQL replication, owns files, teams, comments and permissions.

The transferable idea: if the domain has a natural unit of conflict (here, one property of one object), the sync protocol can be far smaller than OT or a general CRDT.

## Context

### The System

Figma is a browser-based design tool in which several people edit the same document at the same time. A document is not a linear string: frames contain groups, groups contain shapes, and each shape carries many properties (position, rotation, fill, stroke, constraints, auto-layout rules). Concurrent edits therefore have to keep a tree valid, not just a sequence of characters.

| Metric                                              | Value                                    | Source                                                                                                                  |
| --------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Max concurrent editors per file                     | 200                                      | [Figma Help Center](https://help.figma.com/hc/en-us/articles/1500006775761-How-many-people-can-be-in-a-file-at-once)    |
| Max total participants per file (editors + viewers) | 500                                      | [Figma Help Center](https://help.figma.com/hc/en-us/articles/1500006775761-How-many-people-can-be-in-a-file-at-once)    |
| Max visible multiplayer cursors                     | 200                                      | [Figma Help Center](https://help.figma.com/hc/en-us/articles/1500006775761-How-many-people-can-be-in-a-file-at-once)    |
| Client update frequency                             | ~33ms (30 FPS)                           | [Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/)                        |
| Journal changes received per day                    | >2.2 billion                             | [Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/)                        |
| Change persistence (p95)                            | ~600ms                                   | [Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/)                        |
| Data loss goal on crash                             | <1 second                                | [Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/)                        |
| Client rendering engine                             | C++ compiled to WebAssembly              | [WebAssembly cut Figma's load time by 3x](https://www.figma.com/blog/webassembly-cut-figmas-load-time-by-3x/)           |
| Multiplayer server language                         | Rust (rewritten from TypeScript in 2018) | [Rust in Production at Figma](https://www.figma.com/blog/rust-in-production-at-figma/)                                  |

### What the workload looks like

Three properties of design work shape the architecture:

1. **Edits are spread out.** People usually work on different parts of the canvas, so two writes to the same property of the same object are uncommon.
2. **Edits are small and frequent.** Dragging a shape produces a stream of position updates.
3. **Tree changes are the hard case.** Moving layers between frames changes parents and ordering, and concurrent moves can create cycles.

The constraints pointed the same way. The team was small, the client was a browser (C++ compiled to WebAssembly), and there was a server anyway, so peer-to-peer operation was never a requirement.

## Choosing a conflict model

Figma launched multiplayer editing in September 2016. The established options were Operational Transformation, which Google Docs adopted in its [2010 editor rewrite](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs_22.html), and CRDTs from the academic literature. Figma used neither as-is.

### Why not Operational Transformation

Evan Wallace, Figma's co-founder and then CTO, explained the reasoning in [How Figma's multiplayer technology works (2019)](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/): OTs were "unnecessarily complex for our problem space" and produce a combinatorial explosion of possible states that is very difficult to reason about.

The cost comes from pairs. In the classic approach every operation type needs a rule for how it transforms against every other type. A design tool has many of them (move, resize, reparent, restyle, edit text, change constraints), so the rules grow quadratically, and a mistake in one can leave clients permanently disagreeing about the document.

### Why not a pure CRDT

CRDTs are built for systems with no central authority, and they pay for that with extra state:

- version vectors or Lamport timestamps to order events without a server
- tombstones for deletions, which need coordinated garbage collection
- merge functions that give the same result whatever order operations arrive in

Figma has a central server, so it can define the order of events by processing them as they arrive.

### Server-authoritative last-writer-wins

The result borrows the **last-writer-wins register** from CRDT literature, minus the timestamp:

1. The server holds the authoritative document as `Map<ObjectID, Map<Property, Value>>`.
2. Clients send property changes over WebSockets.
3. The server applies them in arrival order and broadcasts them to the other clients.
4. If two clients change the same property of the same object, the later arrival wins.

Changes to different properties of one object (one person recolours it, another moves it) do not conflict, and both survive. The flip side is that a property value is atomic. If a text layer reads `B` and two people concurrently change it to `AB` and `BC`, the document ends up as one of those two, never `ABC`. Figma accepted that because it is not a text editor.

### Trade-offs side by side

This is a summary of the usual properties of each family, not a scoring exercise Figma published.

| Factor                | OT                           | Pure CRDT                       | Figma's approach              |
| --------------------- | ---------------------------- | ------------------------------- | ----------------------------- |
| Implementation burden | Transform rules per op pair  | Merge metadata and GC           | Property-level overwrite      |
| Needs a server        | Usually                      | No                              | Yes                           |
| Conflict unit         | Character or operation       | Depends on the CRDT type        | Property of an object         |
| Extra metadata        | Low                          | Higher                          | Small (server assigns order)  |
| Undo and redo         | Well studied                 | Hard                            | Per-client, as new writes     |
| Main failure risk     | Divergence from a bad transform | Metadata growth and subtlety | Lost concurrent write on one property |

## The sync protocol

### Document model

There is a single root object for the document, page objects under it, and under those the frames, groups, shapes and other elements. Each object has a unique ID and a set of typed properties. The unit of conflict is a property on an object, not a character position.

Clients have to be able to create objects while offline, so the server cannot hand out IDs. Instead every client gets a unique client ID and builds it into the IDs of the objects it creates, which guarantees that two clients never collide.

### Connection and deltas

1. Client opens a Figma file and connects to the multiplayer server via WebSocket
2. The server assigns the document to a **dedicated process** (since 2018, a Rust process per open document)
3. Client downloads the document state (the full file in the 2019 design; since 2024, [dynamic page loading](https://www.figma.com/blog/speeding-up-file-load-times-one-page-at-a-time/) sends only what is needed and fetches other pages on demand)
4. From this point, only **incremental deltas** flow in both directions

Each delta is a property change: "set property P on object O to value V." Clients batch changes and send them approximately every 33ms (matching the 30 FPS rendering loop). The server applies each delta to the authoritative state and broadcasts it to all other connected clients.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CA as Client A
    participant MP as Multiplayer<br/>(Node.js + Rust)
    participant Other as Clients B...N

    Note over CA: User edits O.P
    CA->>CA: apply optimistically,<br/>mark unacked
    CA->>MP: batched delta (~33ms)

    Note over MP: Apply in arrival order,<br/>assign seq #
    MP->>MP: update authoritative state
    MP->>MP: append to journal buffer

    par Fan-out
        MP-->>CA: ack(O, P, seq)
        MP-->>Other: broadcast(O, P, seq)
    and Durability
        MP->>MP: flush journal (~0.5s)
    end

    Note over Other: Discard if conflicts with<br/>unacked local edit on same prop
```

*Steady state: a client batches edits, the server applies them in arrival order with a sequence number, then acknowledges the sender and broadcasts to everyone else while the journal flushes in the background.*

### Optimistic local updates

Clients apply their own changes immediately — before server acknowledgment — for zero-latency local editing. When the server broadcasts changes from other clients, the local client follows a critical rule: **discard incoming server changes that conflict with unacknowledged local property changes**. This prevents flickering where an older acknowledged value would temporarily overwrite a newer local change.

Once the server acknowledges a change, the client drops it from its unacknowledged set. If the server rejects one (for example, a reparent that would create a cycle), the client reverts it.

Offline editing follows from the same rules: on reconnect the client downloads a fresh copy of the document, reapplies its offline edits on top, and resumes syncing.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CA as Client A
    participant MP as Server (Rust)
    participant CB as Client B

    Note over CA: A edits O.fill = red
    CA->>CA: apply locally,<br/>mark unacked
    Note over CB: B edits O.fill = blue
    CB->>CB: apply locally,<br/>mark unacked

    CB->>MP: delta(O.fill=blue)
    CA->>MP: delta(O.fill=red)

    Note over MP: Apply in arrival order:<br/>blue (seq 42), then red (seq 43).<br/>Red wins

    MP-->>CA: broadcast(blue, seq 42)
    Note over CA: Discard server value while<br/>local value is unacked
    CA->>CA: keep red
    MP-->>CB: ack(blue, seq 42)
    CB->>CB: clear unacked

    MP-->>CA: ack(red, seq 43)
    MP-->>CB: broadcast(red, seq 43)

    CA->>CA: clear unacked, red is final
    CB->>CB: apply red
```

*Optimistic local apply with server reconciliation: Client B's edit reaches the server first, but Client A ignores its broadcast because A's own change to that property is still unacknowledged; A's edit arrives last and wins on both clients.*

### Presence: cursors and selections

Presence is the other thing on the screen: where each person's cursor is and what they have selected. The [2016 launch post](https://www.figma.com/blog/multiplayer-editing-in-figma/) explains why Figma shows both: "We show the cursor and selection of all active participants because it provides important context. Who else is here? Where are they working?" Following a collaborator's viewport builds on the same idea. Editors and visible cursors are capped at 200 per file ([Figma Help Center](https://help.figma.com/hc/en-us/articles/1500006775761-How-many-people-can-be-in-a-file-at-once)).

Figma has not published the presence wire format, so treat what follows as the standard pattern for this kind of channel and what you would want if you built your own, not as a description of Figma's code:

- **Coalesce, do not buffer.** A pointer that crosses 200 pixels between ticks is sent as its latest position only. This bounds each client's upstream rate and keeps presence frames small enough not to hold up document deltas on the same socket.
- **Interpolate at the receiver.** Drawing remote cursors inside `requestAnimationFrame`, interpolating between the last two samples, looks smooth even though samples arrive less often than frames are drawn.
- **No conflicts.** Each client owns its own cursor, selection and viewport. The server keeps the latest value in memory, keyed by client, and overwrites it.
- **Disconnect means remove.** When a socket closes, drop that client's entry and tell everyone, so stale avatars and cursors do not linger.
- **Never journal it.** Cursor history a few seconds old has no recovery value, and persisting it would swamp the writes that matter.

## Tree operations, the hard part

### Parent links

Parents do not hold a list of children. Each child stores a **link to its parent as a property**. Moving a layer is then just another property write, and the object keeps its identity. Had a move been modelled as delete-and-recreate, other people's concurrent edits to that object would be silently lost.

### Fractional indexing for sibling order

An object's position among its parent's children is represented as a **fraction strictly between 0 and 1** (exclusive). To insert object C between siblings A (at 0.3) and B (at 0.7):

1. Calculate the midpoint: `(0.3 + 0.7) / 2 = 0.5`
2. Assign C the position 0.5

Repeated averaging would exhaust a 64-bit float, so positions are **arbitrary-precision fractions** stored as strings in **base-95** (the printable ASCII characters). Averaging is done directly on the strings.

A base-95 character carries about 6.6 bits against 3.3 for a decimal digit, so keys are about half as long.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph S0["Initial siblings"]
        direction TB
        A0["A — index V"]
        B0["B — index r"]
    end

    subgraph S1["Insert C between A and B"]
        direction TB
        A1["A — V"]
        C1["C — midpoint(V,r) = d"]
        B1["B — r"]
    end

    subgraph S2["Concurrent insert collision"]
        direction TB
        col["Client 1 inserts X between A,B → d<br/>Client 2 inserts Y between A,B → d<br/>Server detects collision and<br/>generates a unique key for Y → k"]
    end

    S0 --> S1 --> S2

```

*A midpoint insert, and what happens when two clients compute the same midpoint at once.*

### Atomic parent and position

The parent link and fractional position are stored as a **single composite property** so they update atomically. Without this, reparenting could briefly place an element at the wrong position in the new parent's child list — a transient but visible glitch.

### Cycle prevention

Concurrent reparenting operations can create cycles. If User A parents node X under node Y while User B simultaneously parents node Y under node X, the result is a cycle (X -> Y -> X) that breaks the tree.

The **server rejects any parent update that would create a cycle**. A client can still see one briefly, and in that window the affected objects drop out of its visible tree until the server's answer arrives. It is a blunt fix for a rare, short-lived problem, and far simpler than the cycle-safe tree-move algorithms in the CRDT literature.

### Insert collisions and interleaving

Two clients inserting between the same two siblings at once compute the same position. The server notices and **generates a distinct position for the second insert**.

A related limit remains. If one client inserts `a, b, c` while another inserts `x, y, z` at the same spot, the result may interleave as `a, x, b, y, c, z`. Figma accepts this: overlapping bulk inserts at exactly one position are rare, and reordering by hand is easy.

## Undo and redo with other people in the file

In a single-player editor, undo is a linear stack. With collaborators, naively replaying "what I did" could overwrite work someone else did in the meantime. Wallace states the guiding rule in both the 2016 launch post and the 2019 architecture post: **"if you undo a lot, copy something, and redo back to the present, the document should not change."**

Figma's answer is that each client has its own stacks, and undo and redo are ordinary new writes, not time travel over a shared history. To keep the rule true under concurrent edits, "an undo operation modifies redo history at the time of the undo, and likewise a redo operation modifies undo history at the time of the redo" ([How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/)).

**Deleted objects** show the same preference for a small server. A delete removes all of the object's properties from the server, with no tombstone. The data survives in the **deleting client's undo buffer**, and that client is responsible for restoring it. Long-lived documents therefore do not accumulate dead objects, but only the person who deleted something can undo the delete.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CA as Client A
    participant MP as Server
    participant CB as Client B

    CA->>MP: O.fill = red (was gray)
    MP-->>CB: broadcast
    CB->>MP: O.stroke = blue
    MP-->>CA: broadcast

    Note over CA: A presses Undo
    CA->>CA: record current value for redo
    CA->>MP: O.fill = gray
    MP-->>CB: broadcast

    Note over CA: A presses Redo
    CA->>CA: record current value for undo
    CA->>MP: O.fill = red
    MP-->>CB: broadcast
```

*Each client keeps its own history. B's stroke change is never on A's stacks, so A's undo and redo leave it alone.*

## The Rust rewrite (2018)

### Where TypeScript hit its limits

The original server was TypeScript on Node.js. By 2018 three problems had become pressing:

1. **Single-threaded blocking**: Node.js processes operations sequentially. A single slow operation (encoding a large document) locked up the entire worker, blocking syncing for all documents on that worker.
2. **Garbage collection pauses**: The V8 garbage collector introduced unpredictable latency spikes during document serialization — exactly when latency matters most.
3. **Memory overhead**: The JavaScript VM's per-process memory overhead made it impractical to run a separate process for each active document. The team resorted to manual routing of problematic large documents to dedicated "heavy" worker pools.

### A hybrid, not a rewrite of everything

Rather than rewriting the entire server, Figma moved only the **performance-sensitive document operations** into Rust:

- The **Node.js process** continues to handle network I/O (WebSocket connections, HTTP requests)
- A **separate Rust child process** is spawned for each active document
- Communication between Node.js and Rust uses **stdin/stdout** with a message-based protocol

This hybrid approach was pragmatic: Rust's async I/O ecosystem was not mature enough in 2018 for a full network stack rewrite, but Rust's zero-cost abstractions and lack of garbage collection were exactly what the serialization path needed.

### Results

| Metric                         | TypeScript                       | Rust                                | Improvement              |
| ------------------------------ | -------------------------------- | ----------------------------------- | ------------------------ |
| Worst-case serialization       | Unpredictable (GC pauses)        | Deterministic                       | >10x faster              |
| Per-document process isolation | Impractical (VM memory overhead) | Feasible (minimal memory footprint) | Enabled new architecture |
| Latency spikes from GC         | Frequent, unpredictable          | None                                | Eliminated               |

The bigger win than raw speed was isolation. A hot document used to degrade every other document on its worker; with one process each, it no longer can.

### Memory work seven years later

Figma returned to the server's memory use in 2025[^memopt]:

- **Data structure change**: Switched the property-map representation from `BTreeMap<u16, pointer>` to a **flat sorted `Vec<(u16, pointer)>`**. The average Figma object has roughly 60 properties out of a constrained key space of fewer than 200 fields — small enough that linear search over a sorted vector outperforms tree traversal due to cache locality. Before the change, the `BTreeMap` accounted for **over 60 % of an in-memory file's footprint**.
- **File deserialization**: ~20 % faster at p99.
- **Memory savings**: memory usage dropped **almost 25 % for large files**, and multiplayer memory cost fell roughly **20 % fleet-wide**.

> [!NOTE]
> Figma also prototyped **bit-stuffing** — packing a 16-bit field ID into the unused top bits of a 64-bit pointer (x86-64 typically uses only the low 48 bits for addressing) — and reported about 5 % less memory than the plain vector in benchmarks, short of the naive 20 % estimate because resident set size also depends on allocator and OS behavior. They chose **not to ship it**: the extra win did not seem worth the potential memory pitfalls[^memopt].

[^memopt]: [Supporting Faster File Load Times with Memory Optimizations in Rust](https://www.figma.com/blog/supporting-faster-file-load-times-with-memory-optimizations-in-rust/) — Raghav Anand, June 2025.

## The client side: drawing the changes

Sync is only half of feeling real-time; every remote change also has to be drawn. Remote deltas arrive in JavaScript, are passed into the Wasm heap and applied to the scene graph held there, and the engine redraws the canvas without a round trip through the DOM.

### A custom engine instead of the DOM

The original 2015 design bet was that a browser-only design tool needed direct GPU access — the DOM, SVG, and Canvas 2D were not going to deliver 60 FPS on documents with thousands of vector layers, blend modes, masks, and blurs ([Building a professional design tool on the web](https://www.figma.com/blog/building-a-professional-design-tool-on-the-web/)). Figma therefore built a **tile-based 2D engine** in C++ that talks to the GPU through a thin graphics-interface layer; for the canvas, the browser sees little more than the WebAssembly module and the GPU surface (the surrounding editor UI is ordinary web UI).

### Why WebAssembly mattered

Before Wasm shipped in browsers, Figma's C++ engine ran in the browser as **asm.js** — a typed JavaScript subset. Switching to WebAssembly cut **end-to-end load time by ~3× regardless of document size**, and removed the dependency between application size and load time, because browsers cache the Wasm-to-native translation across sessions ([WebAssembly cut Figma's load time by 3x](https://www.figma.com/blog/webassembly-cut-figmas-load-time-by-3x/)). The same post explains why the gain was so large: Wasm parses ~20× faster than asm.js, native 64-bit integers eliminate JavaScript's `Number`-emulation tax, and LLVM-emitted code skips the JIT's optimization tiers entirely.

### From WebGL to WebGPU

In September 2025 Figma migrated the rendering backend from **WebGL** (the original 2015 choice) to **WebGPU**, while keeping WebGL as a runtime fallback ([Figma rendering: Powered by WebGPU](https://www.figma.com/blog/figma-rendering-powered-by-webgpu/)). The migration was structurally non-trivial:

- **Graphics interface refactor.** The old C++ interface mapped 1:1 to WebGL's bind-then-draw model. Bindings stayed live across draw calls, which made it easy to forget to update one. The new interface makes every input — vertex buffer, framebuffer, textures, material, uniforms — an **explicit argument to `draw()`**, which both WebGPU expects and which fixed several latent WebGL bugs along the way.
- **Shader translation.** Existing shaders are still authored in **WebGL 1 GLSL**. A custom shader processor parses them, modernizes them to a newer GLSL, then runs the open-source **naga** translator to emit **WGSL** for WebGPU. Engineers still write one shader, not two.
- **Uniform batching.** WebGPU requires uniforms to be uploaded as a single buffer. Naively emulating WebGL's per-uniform setters on top of WebGPU would have been slower than the system it replaced, so the interface was redesigned around `encodeDraw` + `submit` so that uniforms for many draws share one upload.
- **Native parity via Dawn.** Both the Wasm build and the native build call into **Dawn**, the WebGPU implementation Chromium ships, so the same rendering code drives WebGPU in the browser and D3D12 / Metal / Vulkan on the server.
- **Dynamic mid-session fallback.** Some Windows GPUs lose the WebGPU device mid-session and cannot reacquire one. Figma ships a runtime fallback that detects this (mirroring its existing WebGL context-loss path) and **swaps the rendering backend to WebGL without reloading the document**, then blocklists devices whose fallback rate stays high.

The performance result, per Figma's own rollout data, was **a perf improvement on some device classes and neutral on the rest, with no regressions** — which is the explicit gate they used to ship. The architectural payoff is the unlock: WebGPU compute shaders, MSAA, and `RenderBundles` are all now reachable for future blur, anti-aliasing, and CPU-side draw-submission optimizations.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Engine["Rendering engine\n+ scene graph (C++)"]
    Shaders["Shaders (GLSL)\n→ WGSL via naga"]

    Emcc["Emscripten"]
    Wasm["WebAssembly\nmodule"]
    JSI["JS bindings\n(Emscripten WebGPU →\nemdawnwebgpu)"]
    Fallback{"Device test +\nloss handler"}
    WGPU["WebGPU\n(Dawn-backed)"]
    WGL["WebGL fallback"]

    Bin["Native binary\n(SSR, tests)"]
    DawnNative["Dawn native →\nD3D12/Metal/Vulkan"]

    GPU["GPU\n(tile-based 2D)"]

    Engine --> Emcc --> Wasm --> JSI
    Engine --> Bin --> DawnNative
    Shaders --> JSI
    Shaders --> DawnNative

    JSI --> Fallback
    Fallback -->|"WebGPU OK"| WGPU
    Fallback -->|"WebGPU lost /\nblocklisted device"| WGL
    WGPU --> GPU
    WGL --> GPU
    DawnNative --> GPU
```

*One C++ engine, two build targets. In the browser a device test and a loss handler choose between WebGPU and the WebGL fallback.*

## Persistence: from checkpoints to a journal

### Checkpoints only

Initially, the multiplayer server persisted documents by periodically encoding the entire file into a binary format (using Figma's custom Kiwi schema), compressing it, and uploading to **Amazon S3** as a checkpoint. Checkpoints were created approximately every 30-60 seconds.

**The durability gap**: If the multiplayer server crashed, up to 60 seconds of work could be lost. For the worst 5% of files (large, complex documents), creating a checkpoint can take about 4 seconds or more, which also slows any feature that has to force a checkpoint to read the latest file state.

### Adding a write-ahead log

Figma introduced a **write-ahead log (journal)** backed by **Amazon DynamoDB** to complement checkpoints:

- **Journal entries** are incremental changes (the same deltas clients send), which are orders of magnitude smaller than full file snapshots
- The journal writes approximately every **0.5 seconds** — 120x more frequently than checkpoints
- Each change receives an incrementing **sequence number** tied to the file
- On crash recovery: load the latest checkpoint from S3, then replay journal entries with sequence numbers higher than the checkpoint

| Metric                   | Checkpoint-Only      | Checkpoint + Journal                  |
| ------------------------ | -------------------- | ------------------------------------- |
| Data-loss window         | ~60 seconds          | <1 second (goal)                      |
| Write frequency          | 30-60 seconds        | ~0.5 seconds                          |
| Change persistence (p95) | Tens of seconds      | ~600ms                                |
| Recovery mechanism       | Load last checkpoint | Checkpoint + journal replay           |
| Backing store            | Amazon S3            | DynamoDB (journal) + S3 (checkpoints) |

**File locking**: To prevent split-brain scenarios where two server processes believe they own the same document, Figma implements file locking via a DynamoDB table. The multiplayer process writes a `(lock UUID, file key)` entry; all subsequent updates are conditional on the lock UUID matching. If a stale process attempts a write with an old lock UUID, the write fails. Without this, two servers could append conflicting histories and corrupt the journal. A new owner also reads the journal only after taking the lock, and reads it with strong consistency, so the handoff cannot miss a late write.

**Deploys**: with checkpoints alone, a redeploy closed every open file and each one needed a checkpoint before it could be released, a surge that landed on the database. With the journal, the system closes all WebSocket connections and waits for unsaved changes to be persisted to the journal. At p99, this drain takes less than 1 second.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant MP as Multiplayer<br/>(Rust)
    participant J as Journal<br/>(DynamoDB)
    participant S as Checkpoint<br/>(S3)

    Note over C,MP: Steady-state edits
    C->>MP: delta @ ~33ms
    MP->>MP: apply, assign seq #

    par Journal
        MP->>J: append (~0.5s)
        J-->>MP: ack (~600ms)
    and Checkpoint
        MP->>S: snapshot (30-60s)
        S-->>MP: ack
    end

    Note over MP: Crash, new process recovers
    MP->>S: load checkpoint
    S-->>MP: snapshot @ seq=N
    MP->>J: read seq > N
    J-->>MP: deltas N+1 ... M
    MP->>MP: replay to seq=M

    Note over MP,J: Loss < 1s vs 60s checkpoint-only
```

*Every change is appended to the journal within about a second; full checkpoints go to S3 far less often. Recovery loads the latest checkpoint and replays the journal past its sequence number.*

## LiveGraph, the other sync system

Figma runs **two** real-time sync systems, which are easy to confuse:

| Aspect              | Multiplayer Server                            | LiveGraph                                          |
| ------------------- | --------------------------------------------- | -------------------------------------------------- |
| **Data**            | Document content (shapes, properties, layers) | Product data (files, teams, comments, permissions) |
| **Source of truth** | In-memory server state                        | PostgreSQL                                         |
| **Sync model**      | Read-write (clients send edits)               | Read-only (clients subscribe to queries)           |
| **Protocol**        | Custom delta protocol over WebSocket          | GraphQL-like subscriptions                         |
| **Language**        | Rust (compute) + Node.js (network)            | Go                                                 |

### The first version

The original LiveGraph was built as a **data-fetching layer on top of PostgreSQL** using the database's WAL (Write-Ahead Log) replication stream, [distributed across servers via Kafka](https://www.figma.com/blog/livegraph-real-time-data-fetching-at-figma/). Frontend code subscribes to GraphQL-like queries, and LiveGraph detects relevant changes by reading row-level mutations from the WAL.

Before LiveGraph, Figma's product engineers manually crafted event messages and broadcast them to clients whenever they wrote to the database. This worked with a small product surface but became unsustainable as the product grew.

### The 100x redesign (2024)

With client sessions tripled since 2021 and view requests up 5x in a single year, LiveGraph required a complete rearchitecture. The redesigned system, written in Go, consists of three independently scalable services:

1. **Edge**: Receives client view requests, expands them into database queries, reconstructs results, and subscribes to the cache for invalidation signals
2. **Read-through cache**: Stores database query results, sharded by query hash
3. **Invalidator**: Sharded like the physical databases, it tails each database's replication stream, determines which cached queries a mutation affects, and sends invalidations to the relevant cache shards

**The key architectural shift**: Moving from **Incremental View Maintenance (IVM)** — where the system tried to incrementally update cached query results as the database changed — to an **invalidation-and-refetch** model. The insight was that most database writes don't affect most cached queries, so invalidation signals are sparse, and refetching on invalidation is cheap relative to maintaining incremental update logic. The cache uses a **probabilistic filter** when forwarding invalidations to the edge, and the invalidator is the **only service aware of database topology** so the edge and cache stay sharding-agnostic.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Client["Browser Clients"]
        Q["Subscribed view<br/>(GraphQL-like)"]
    end

    subgraph Edge["Edge Service (Go)"]
        E1["Expand view → subqueries"]
        E2["Subscribe to cache shards"]
        E3["Reconstruct result"]
    end

    subgraph Cache["Read-through Cache"]
        CK["Sharded by query hash<br/>+ probabilistic filter<br/>for invalidations"]
    end

    subgraph Inv["Invalidator (stateless)"]
        I1["Tail Postgres replication<br/>stream (per DB shard)"]
        I2["Map mutations →<br/>affected cache shards"]
    end

    PG["PostgreSQL<br/>(files, teams, comments,<br/>permissions)"]

    Q -->|subscribe| E1
    E1 --> CK
    CK -.->|invalidation| E2
    E3 --> Q
    CK <--> PG
    PG -->|WAL| I1
    I1 --> I2
    I2 -->|invalidate shard| CK
```

*The edge expands a subscribed view into queries against a sharded read-through cache. The invalidator tails PostgreSQL replication and tells the cache which entries to drop.*

## Propagating component changes

Inside a file there is a third kind of propagation: editing a **main component** has to update its instances, which can be numerous and deeply nested. The original *Instance Updater* walked the instance tree and re-derived overrides, and it became a dominant cost in large files as auto layout, variants and variables piled up.

Its replacement, **Materializer**, was described in [How we rebuilt the foundations of component instances](https://www.figma.com/blog/how-we-rebuilt-the-foundations-of-component-instances/) (March 2026). It is a generic engine for derived subtrees. While materializing a node it records which inputs were read, and later re-materializes only the subtrees whose inputs changed. A shared orchestrator runs it alongside layout and variable resolution in one direction, which removes the feedback loops the old design had to guard against. Figma reports 40-50% faster instance swaps and variable-mode changes in large design systems.

Updates from a library file remain opt-in: consumer files are told an update is available and someone chooses to accept it ([Publish a library](https://help.figma.com/hc/en-us/articles/360025508373-Publish-a-library)).

## Scale and limits

### What the design delivers

| Capability                                           | How It's Achieved                                                                                                                               |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| 200 concurrent editors per document                  | Per-document Rust process isolation; property-level conflict resolution                                                                         |
| Immediate local edits                                | Optimistic local updates; server acknowledgment is async                                                                                        |
| <1 second worst-case data loss                       | DynamoDB journal with ~0.5s write frequency                                                                                                     |
| Full document recovery after crash                   | Checkpoint (S3) + journal replay (DynamoDB)                                                                                                     |
| Live cursors and selections                          | Presence state, separate from the durable document                                                                                              |
| Offline editing with reconnection                    | Client redownloads the latest state on reconnect, reapplies local changes                                                                       |

### Published scale figures

- **Journal**: more than 2.2 billion changes per day, as of October 2022 ([Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/))
- **Database**: roughly 100x growth from 2020, which took Figma from one Postgres instance through vertical partitioning to horizontal sharding ([databases team story](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/))
- **Users**: about 13 million monthly actives in March 2025 ([S-1 filing](https://www.sec.gov/Archives/edgar/data/1579878/000162828025033742/figma-sx1.htm))

### Remaining limitations

- **Distance to the primary region**: In 2019 Figma reported that over 80 % of weekly active users were outside the US and paid the round-trip latency to its Oregon datacenter, and said it planned remote proxies and closer Multiplayer instances ([Under the hood of Figma's infrastructure](https://www.figma.com/blog/under-the-hood-of-figmas-infrastructure/)). US-hosted data still has `us-west-2` as primary; Enterprise customers can now choose [data residency](https://help.figma.com/hc/en-us/articles/15643274574871-Enable-localized-file-hosting) in other regions such as the EU
- **WebAssembly memory**: a 32-bit Wasm module can address at most 4 GB, and its memory can grow but not shrink. Wasm 3.0 adds 64-bit memory (Memory64), which reached [all major browser engines](https://web-platform-dx.github.io/web-features-explorer/features/wasm-memory64/) with Safari 27.3 in December 2026
- **No character-level merge**: concurrent edits to one text property keep only one of the two values
- **Interleaving**: simultaneous bulk inserts at one position can mix

## Where the model stops: Eg-walker for code layers

When Figma introduced code layers for Figma Sites — which require actual text/code editing where property-level last-writer-wins is insufficient — they adopted the **Eg-walker (Event Graph Walker)** algorithm by Joseph Gentle and Martin Kleppmann ([EuroSys 2025 paper](https://arxiv.org/abs/2409.14252); [Building Figma's code layers, June 2025](http://web.archive.org/web/20250915153621/https://www.figma.com/blog/building-figmas-code-layers/)). Eg-walker represents edits as a directed acyclic event graph (analogous to git history) and merges concurrent edits via an algorithm analogous to git rebase. It temporarily builds a CRDT-like structure only during merge and discards it afterward, achieving the steady-state memory cost of OT with merge correctness comparable to existing CRDTs. This demonstrates that Figma's approach was always domain-specific — when the domain changed (text editing), they adopted a different algorithm.

## Lessons

- **Match the conflict model to what people edit.** Property-level last-writer-wins would ruin a text editor and suits a design tool. A spreadsheet could use the cell the same way. If users report vanishing changes, the unit of conflict is too coarse.
- **Use the server you already have.** Most SaaS products do. A server that orders events removes most of what makes CRDTs heavy. The price is weaker offline and peer-to-peer behaviour, so local-first products should weigh it differently.
- **Keep sync and durability separate.** Low-latency fan-out and crash safety have different needs. In-memory authoritative state wants a log of its own, not just periodic snapshots.
- **Rewrite the hot path, not the system.** Figma moved serialization and document handling to Rust and left networking in Node.js. The smaller footprint is also what made a process per document affordable.
- **Do not force two workloads into one pipe.** Read-write document editing and read-only subscriptions over a database ended up as separate systems.

The sign that the original choice was sound is how little it changed while everything around it (language, persistence, database sharding) did. When the problem changed to editing code, Figma picked a different algorithm instead of stretching this one.

## References

- [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) — Evan Wallace, October 2019
- [Multiplayer Editing in Figma](https://www.figma.com/blog/multiplayer-editing-in-figma/) — Evan Wallace, September 2016
- [Realtime Editing of Ordered Sequences](https://www.figma.com/blog/realtime-editing-of-ordered-sequences/) — Evan Wallace, March 2017
- [Rust in Production at Figma](https://www.figma.com/blog/rust-in-production-at-figma/) — Evan Wallace, May 2018
- [Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/) — Darren Tsung, October 2022
- [Supporting Faster File Load Times with Memory Optimizations in Rust](https://www.figma.com/blog/supporting-faster-file-load-times-with-memory-optimizations-in-rust/) — Raghav Anand, June 2025
- [LiveGraph: real-time data fetching at Figma](https://www.figma.com/blog/livegraph-real-time-data-fetching-at-figma/) — Rudi Chen and Slava Kim, 2021
- [Keeping It 100(x) With Real-time Data At Scale](https://www.figma.com/blog/livegraph-real-time-data-at-scale/) — Arushi Bandi, May 2024
- [How Figma's Databases Team Lived to Tell the Scale](https://www.figma.com/blog/how-figmas-databases-team-lived-to-tell-the-scale/) — Figma Engineering, 2024
- [The growing pains of database architecture](https://www.figma.com/blog/how-figma-scaled-to-multiple-databases/) — Figma Engineering, 2022
- [Under the hood of Figma's infrastructure](https://www.figma.com/blog/under-the-hood-of-figmas-infrastructure/) — Samir Goel, November 2019
- [WebAssembly cut Figma's load time by 3x](https://www.figma.com/blog/webassembly-cut-figmas-load-time-by-3x/) — Evan Wallace, June 2017
- [Building a professional design tool on the web](https://www.figma.com/blog/building-a-professional-design-tool-on-the-web/) — Figma Engineering
- [Figma rendering: Powered by WebGPU](https://www.figma.com/blog/figma-rendering-powered-by-webgpu/) — Alex Ringlein and Luke Anderson, September 2025
- [How We Rebuilt the Foundations of Component Instances](https://www.figma.com/blog/how-we-rebuilt-the-foundations-of-component-instances/) — Figma Engineering, March 2026
- [Canvas, Meet Code: Building Figma's Code Layers](http://web.archive.org/web/20250915153621/https://www.figma.com/blog/building-figmas-code-layers/) — Darragh Burke and Alex Kern, June 2025 (archived; the original URL now redirects)
- [Collaborative Text Editing with Eg-walker](https://arxiv.org/abs/2409.14252) — Joseph Gentle and Martin Kleppmann, EuroSys 2025
- [The Hard Things About Sync](https://expertofobsolescence.substack.com/p/the-hard-things-about-sync) — Joy Gao (ex-Figma), April 2025
- [Notes From Figma II: Engineering Learnings](https://andrewkchan.dev/posts/figma2.html) — Andrew K. Chan (ex-Figma)
- [Evan Wallace's Figma technical writing archive](https://madebyevan.com/figma/) — Evan Wallace
