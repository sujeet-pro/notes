---
title: "Critical Rendering Path: Compositing"
description: "How Chromium's compositor thread turns rasterized layers into compositor frames, using layer trees, property trees and its own input handling, so scrolling and compositor animations keep running while JavaScript blocks."
date: 2026-06-09
lastVerified: 2027-01-02
tags: [browser, rendering, performance, dom, css]
---
# Critical Rendering Path: Compositing

How the compositor thread assembles rasterized layers into compositor frames and coordinates with the Viz process to display the final pixels on screen.

```mermaid
%% Diagram: Compositing pipeline overview (Main → cc → Viz → Display)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    subgraph MainThread["Main Thread"]
        Paint["Paint Stage<br/>Record Display Lists"]
    end

    subgraph CompositorThread["Compositor Thread (cc)"]
        Commit["Commit<br/>Sync Property Trees"]
        Tiling["Tiling & Scheduling"]
        Activate["Activate<br/>Pending → Active Tree"]
        Frame["Build Compositor Frame<br/>Draw Quads + Render Passes"]
    end

    subgraph VizProcess["Viz Process"]
        Aggregate["Surface Aggregator<br/>Combine All Frames"]
        Draw["Display Compositor<br/>GPU Draw Commands"]
    end

    Paint --> Commit
    Commit --> Tiling
    Tiling --> Activate
    Activate --> Frame
    Frame --> Aggregate
    Aggregate --> Draw
    Draw --> Display[Physical Display]
```

*The compositing pipeline: the main thread commits property trees to the compositor thread, which builds compositor frames sent to Viz for final display.*

## Abstract

Compositing solves a fundamental constraint: the main thread cannot simultaneously execute JavaScript and produce visual updates. Chromium's solution is a multi-threaded architecture where the **compositor thread** (`cc`) operates independently, enabling smooth scrolling and animations even when JavaScript blocks the main thread.

The key architectural decisions:

| Decision                         | Why It Exists                                            | What It Enables                                                          |
| :------------------------------- | :------------------------------------------------------- | :----------------------------------------------------------------------- |
| **Three-tree architecture**      | Main thread edits shouldn't affect in-progress rendering | Main thread can prepare frame N+1 while compositor draws frame N         |
| **Property trees (4 types)**     | Flattened structure for O(1) lookups                     | Fast transform, clip, effect, scroll calculations without tree traversal |
| **Compositor-driven animations** | `transform`/`opacity` don't require layout               | 60fps animations independent of main thread load                         |
| **Async input routing**          | Scroll events handled before reaching main thread        | Responsive scrolling during JavaScript execution                         |

The compositor thread **never** makes blocking calls to the main thread. The main thread may wait on the compositor, never the reverse, and that one-directional dependency is what guarantees responsiveness.

---

## The Chrome Compositor (cc)

The **cc** component (Chrome Compositor, source under `//cc`) is Chromium's multi-threaded compositing library. It runs in both the renderer process — where Blink is the client — and the browser process for UI compositing[^cc-readme].

### Architecture Overview

```mermaid
%% Diagram: cc Architecture across Renderer + Viz
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Renderer["Renderer Process"]
        direction TB
        subgraph Main["Main Thread"]
            LTH["LayerTreeHost<br/>Layer (public API)<br/>Property trees (source)"]
        end
        subgraph Comp["Compositor Thread (cc)"]
            LTHI["LayerTreeHostImpl<br/>LayerImpl + Property trees (copy)"]
            TM["TileManager"]
            Sched["Scheduler"]
            CF["CompositorFrame"]
        end
        LTH -- "Commit (mostly non-blocking)" --> LTHI
        LTHI --> TM
        LTHI --> Sched
        LTHI --> CF
    end

    subgraph Viz["Viz Process (GPU)"]
        SM["SurfaceManager"]
        SA["SurfaceAggregator"]
        DC["Display Compositor"]
    end

    CF -- "SubmitCompositorFrame (Mojo IPC)" --> SM
    SM --> SA --> DC
    DC --> Display["Physical Display"]
```

*Architecture of cc across the renderer process and Viz process: LayerTreeHost on the main thread commits to LayerTreeHostImpl on the compositor thread, which drives TileManager and Scheduler and submits CompositorFrames to Viz.*

The public API (`LayerTreeHost`, `Layer`) lives on the main thread. Embedders create layers, set properties, and request commits. The internal implementation (`LayerTreeHostImpl`, `LayerImpl`) lives on the compositor thread and owns the impl-side trees, input handling, animation ticking, and frame submission[^cc-readme].

### The Three-Tree System

Chromium keeps three layer trees (main, pending, active) to decouple content updates from display, plus a recycle cache:

| Tree                 | Location          | Type                  | Purpose                                                    |
| :------------------- | :---------------- | :-------------------- | :--------------------------------------------------------- |
| **Main Thread Tree** | Main thread       | `cc::Layer`           | Authoritative source; updated by JavaScript, style, layout |
| **Pending Tree**     | Compositor thread | `cc::LayerImpl`       | Staging area for new commits; tiles rasterize here         |
| **Active Tree**      | Compositor thread | `cc::LayerImpl`       | Currently being displayed; source for compositor frames    |
| **Recycle Tree**     | Compositor thread | `cc::LayerImpl`       | Caches the previous pending tree to avoid re-allocation; mutually exclusive with the pending tree |

The recycle tree is an allocation optimization, not an extra rendering target — only one of `recycle_tree()` or `pending_tree()` is non-null at a time[^how-cc-works].

**Why not one tree?** Without this separation:

- Commits would block until rasterization completes (frames would drop)
- Partially-rasterized content would be visible (checkerboard artifacts)
- Main thread couldn't prepare the next frame while the current one renders

### The Commit Operation

The [Commit](crp-commit.md) synchronizes the main thread tree to the pending tree. It used to be a fully **blocking operation**; since Chrome 122, [Non-Blocking Commit](crp-commit.md#when-the-main-thread-still-waits) is on by default and the main thread usually keeps running while the compositor copies:

1. **Property trees** (transform, clip, effect, scroll)
2. **Layer metadata** (bounds, property tree node IDs)
3. **Display lists** (paint records for rasterization)

The main thread still waits in some cases, for example when the frame carries the response to an input, or when it needs to modify data the in-flight commit is reading.

### Activation

When tiles in the pending tree are sufficiently rasterized, **activation** occurs: the pending tree becomes the new active tree. The `TileManager` gates this — activation only proceeds when `NOW` priority tiles (visible in the viewport) are ready[^how-cc-works].

> [!NOTE]
> Activation is the safety valve preventing checkerboard. If rasterization falls behind, activation delays rather than showing incomplete content. A second commit cannot start until activation completes — this back-pressure mechanism bounds pipeline depth (see [Commit](crp-commit.md)).

---

## Property Trees

Property trees are the modern replacement for hierarchical layer transforms. Instead of walking the entire layer tree to compute a node's final transform, each layer stores **node IDs** pointing into separate trees.

### The Four Trees

Every DOM element has a **`PropertyTreeState`** — a 4-tuple of node IDs into these four trees — that fully describes how it is composited[^renderingng-data].

```mermaid
%% Diagram: Property trees and the per-element PropertyTreeState 4-tuple
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Element["DOM element / paint chunk"]
        PTS["PropertyTreeState<br/>{ transform_id,<br/>&nbsp;&nbsp;clip_id,<br/>&nbsp;&nbsp;effect_id,<br/>&nbsp;&nbsp;scroll_id }"]
    end

    subgraph Trees["Property Trees (one per type)"]
        direction TB
        TT["Transform Tree<br/>2D/3D transforms<br/>scroll offsets as 2D translations<br/>cached screen-space matrix"]
        CT["Clip Tree<br/>overflow clips<br/>cached visual rect"]
        ET["Effect Tree<br/>opacity, filter,<br/>mix-blend-mode, mask,<br/>clip-path, backdrop filters"]
        ST["Scroll Tree<br/>scroll-chain metadata<br/>nested scrollers, bounds,<br/>latching"]
    end

    PTS -- "transform_id" --> TT
    PTS -- "clip_id" --> CT
    PTS -- "effect_id" --> ET
    PTS -- "scroll_id" --> ST

    TT -- "owned by" --> Compositor["cc::PropertyTrees<br/>(committed copy<br/>on compositor thread)"]
    CT --> Compositor
    ET --> Compositor
    ST --> Compositor
```

*Each paint chunk's PropertyTreeState is a 4-tuple of IDs into the transform, clip, effect, and scroll trees; those four trees are what the compositor commits and walks per frame.*

| Tree          | Contents                         | Example Properties                            |
| :------------ | :------------------------------- | :-------------------------------------------- |
| **Transform** | 2D/3D transforms, scroll offsets stored as 2D matrices | `transform`, `translate3d()`, scroll position |
| **Clip**      | Overflow clips                   | `overflow: hidden`, `overflow: clip`          |
| **Effect**    | Visual effects (compositing-relevant only)   | `opacity`, `filter`, `mix-blend-mode`, `mask`, `clip-path`, backdrop filters |
| **Scroll**    | Scroll-chain metadata            | Nested scrollers, scroll bounds, latching behavior |

> [!NOTE]
> Scroll offsets are applied through the **transform** tree (as 2D translations) so the compositor can use them with one matrix lookup. The **scroll** tree describes the scroll relationships themselves — what scrolls inside what — and in `cc` also tracks the current offsets that are synced with the main thread[^renderingng-data].

### Why Property Trees?

Consider computing the screen-space transform for a deeply nested element:

**Legacy approach (layer tree traversal):**

```text
transform = identity
for each ancestor from root to element:
    transform = transform × ancestor.localTransform
// O(depth) per element, O(depth × layers) total
```

**Property trees approach:**

```text
transformNode = propertyTrees.transform[element.transformNodeId]
transform = transformNode.cachedScreenSpaceTransform
// O(1) lookup
```

Property trees cache computed values at each node. When a transform changes, only affected nodes recompute—not the entire tree. This makes updates **O(interesting nodes)** instead of **O(total layers)**.

On a page with a thousand layers (data visualisation, long feeds), this is the difference between updating one node and walking a thousand layers for a single transform change. Layer count is still not free: commit syncs per-layer data.

---

## Compositor Frames

The compositor thread produces **CompositorFrames**, the data structure that travels to Viz for display. A frame is not a bitmap—it's a structured description of what to draw.

### Frame Structure

```mermaid
%% Diagram: CompositorFrame anatomy
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CF["CompositorFrame"]
    META["metadata<br/>device_scale_factor<br/>frame_token<br/>begin_frame_ack"]
    RPL["render_pass_list[]<br/>back-to-front;<br/>dependencies first"]
    RES["resource_list<br/>transferable<br/>texture references"]

    CF --> META
    CF --> RPL
    CF --> RES

    subgraph RP["RenderPass"]
        direction TB
        ID["id"]
        REC["output_rect<br/>damage_rect"]
        SQS["shared_quad_state_list[]<br/>shared transform / clip /<br/>opacity / blend"]
        QL["quad_list[]<br/>DrawQuads referencing SQS"]
    end
    RPL --> RP

    subgraph QUADS["DrawQuad kinds"]
        direction TB
        TQ["TextureDrawQuad<br/>(canvas, video, ...)"]
        TLQ["TileDrawQuad<br/>(rasterized tile)"]
        SCQ["SolidColorDrawQuad"]
        VQ["VideoHoleDrawQuad<br/>(Chromecast video overlay)"]
        SDQ["SurfaceDrawQuad<br/>(another surface)"]
        RPDQ["CompositorRenderPassDrawQuad<br/>(another pass)"]
    end
    QL --> QUADS
```

*Anatomy of a CompositorFrame: metadata, a flat render-pass list with shared-quad-state batches and draw quads, and a resource list of transferable texture handles.*

The `render_pass_list` is a flattened dependency tree: when one pass references another via `CompositorRenderPassDrawQuad`, the dependency is positioned earlier in the list[^cc-readme]. Quads inside a pass share `SharedQuadState` blocks for transform, clip, opacity and blend mode so that a thousand tiles in a uniformly-transformed layer don't carry a thousand redundant matrices[^sqs].

### Draw Quads

Draw quads are the atomic drawing primitives:

| Quad Type            | Purpose                       | Example                 |
| :------------------- | :---------------------------- | :---------------------- |
| `TextureDrawQuad`    | Externally produced texture   | Canvas, WebGL, `<video>` |
| `SolidColorDrawQuad` | Color fill                    | Backgrounds, fallbacks  |
| `SurfaceDrawQuad`    | Reference to another surface  | Cross-origin iframe     |
| `TileDrawQuad`       | Rasterized tile of a layer    | Painted layer content   |
| `VideoHoleDrawQuad`  | Activates a video overlay plane | Chromecast video      |
| `CompositorRenderPassDrawQuad` | Output of another render pass | CSS filter result |

Each quad carries geometry (transform, destination rect, clip), material properties (texture ID, blend mode), and layer information for z-ordering.

### Render Passes

When content requires intermediate textures, multiple **render passes** are used:

| Effect             | Why Intermediate Pass Required                                          |
| :----------------- | :---------------------------------------------------------------------- |
| `filter: blur()`   | Must render content to texture, then apply blur kernel                  |
| `opacity` on group | Children blend with each other first, then group blends with background |
| `mix-blend-mode`   | Requires reading pixels from underlying content                         |

Each additional render pass adds GPU overhead (texture allocation, state changes, draw calls). This is why `filter` and `mix-blend-mode` are more expensive than `transform` and `opacity`.

---

## Compositor Thread Responsibilities

The compositor thread (`LayerTreeHostImpl`) handles four critical functions that must remain responsive regardless of main thread state:

### 1. Input Routing

Scroll and touch events are intercepted **before** reaching the main thread. The compositor implements `InputHandler`, allowing it to:

- Apply scroll offsets immediately to the active tree's property trees
- Handle pinch-zoom by modifying viewport scale
- Route events to the main thread only when necessary (blocking event listeners, scrollers the compositor cannot handle)

**Design rationale**: If scroll events went to the main thread first, a blocked main thread would freeze scrolling. By routing input through the compositor, scrolling remains responsive during heavy JavaScript execution.

### 2. Compositor-Driven Animations

Animations targeting `transform` and `opacity` run entirely on the compositor thread; some `filter` animations qualify too, but most non-trivial filters require a per-frame intermediate render pass and lose the "no main thread, no re-raster" guarantee[^web-dev-compositor].

The animation system works by:

1. Main thread creates animation, marks element for promotion
2. Animation metadata copies to compositor during commit
3. Compositor thread ticks animation each frame, updating property tree values
4. GPU re-composites existing textures with new transform/opacity

No re-layout, no re-paint, no re-raster—the textures already exist.

### 3. Tile Management

A `cc::PictureLayer` is decomposed into `Tile`s and the `TileManager` orchestrates their rasterization across worker threads. Tile size is heuristic-driven: software raster uses ~256×256 tiles; GPU raster uses tiles roughly viewport-width × ¼ viewport-height to amortise GL state changes[^how-cc-works].

Tiles are binned by spatial and temporal priority:

| Priority Bin | Criteria                    | Treatment                       |
| :----------- | :-------------------------- | :------------------------------ |
| `NOW`        | Visible in viewport         | Must complete before activation |
| `SOON`       | Within ~1 viewport distance | Prevents checkerboard on scroll |
| `EVENTUALLY` | Further from viewport       | Rasterized when idle            |

Scroll velocity expands the `SOON` radius along the scroll direction so the compositor pre-rasterizes content the user is about to see[^how-cc-works].

### 4. Frame Scheduling

The `Scheduler` coordinates the rendering pipeline, managing:

- **BeginFrame** signals from Viz (VSync-aligned)
- **BeginMainFrame** requests to the main thread
- Activation timing based on tile readiness
- Frame submission deadlines

---

## Tile Upload to the GPU

Compositing is cheap because the **textures already live on the GPU** by the time the compositor builds a frame — the compositor mostly publishes references, not bytes. Two design choices make that possible:

- **Out-of-process raster (OOP-R)**: raster workers in the renderer send paint operations to the GPU process, where Skia rasterizes them into GPU-backed memory. The finished tile never has to travel back[^renderingng-arch].
- **SharedImage**: each tile is backed by a SharedImage, a cross-process graphics buffer identified by a mailbox. A `TileDrawQuad` points at a resource that refers to it, so what reaches Viz is a reference, not pixel data[^shared-image].

```mermaid
%% Diagram: Tile texture lifecycle from raster to display
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Renderer["Renderer process"]
        DL["Display list"] --> TM["TileManager<br/>NOW / SOON / EVENTUALLY"]
        TM --> RW["Raster workers<br/>GPU raster (OOPR)"]
        RW --> TP["Tile pool<br/>SharedImage handles"]
        TP --> BUILD["CompositorFrame<br/>TileDrawQuads"]
    end

    BUILD -- "SubmitCompositorFrame (Mojo)" --> Viz

    subgraph Viz["Viz / GPU process"]
        SM["SurfaceManager"] --> SA["SurfaceAggregator"]
        SA --> DR["SkiaRenderer"]
        DR --> GPU["GPU command buffer"]
        GPU -. "overlay-eligible quads" .-> OV["HW overlay planes"]
    end

    GPU --> Display["Physical display"]
    OV --> Display
```

*Tile texture lifecycle: TileManager schedules raster workers that produce GPU-backed tiles in a SharedImage pool; the compositor builds a CompositorFrame referencing them and submits it to Viz.*

The remaining bandwidth costs are real but bounded:

- **Software raster fallback** (blocklisted or missing GPU): tiles are rasterized on the CPU into shared memory, and every changed tile costs CPU time and memory bandwidth.
- **Resize / page-zoom / DPR change**: scale changes invalidate cached textures and force re-rasterization at the new resolution. Changing a transform's scale from script also re-rasters, unless the element has `will-change: transform`; CSS animations and Web Animations reuse the existing raster and let the GPU resample[^re-raster].
- **Overlay promotion**: video and some canvas quads can bypass the GPU compositing step entirely, going straight to a hardware scanout plane on supported platforms.

---

## What Stays Responsive During Main Thread Blocks

The compositor thread handles these operations **independently**, meaning they continue during heavy JavaScript execution:

```javascript collapse={1-2}
// Example: 3-second main thread block
button.addEventListener("click", () => {
  const start = Date.now()
  while (Date.now() - start < 3000) {} // Busy loop
  console.log("Done!")
})
```

**Compositor-handled (still works):**

| Behavior                   | Why It Works                             | Caveat                                            |
| :------------------------- | :--------------------------------------- | :------------------------------------------------ |
| **Page scrolling**         | Compositor handles scroll position       | Scroll event listeners won't fire until unblocked |
| **Pinch-to-zoom**          | Compositor modifies viewport transform   | —                                                 |
| **`transform` animations** | Compositor updates transform node values | Only for promoted layers                          |
| **`opacity` animations**   | Compositor updates effect node values    | Only for promoted layers                          |
| **Video playback**         | Decoded in separate process              | Seeking may need main thread                      |
| **OffscreenCanvas**        | Rendering on worker thread               | Requires explicit setup                           |

**Main-thread-dependent (blocked):**

| Behavior                     | Why It's Blocked                             |
| :--------------------------- | :------------------------------------------- |
| Click/touch handlers         | Event dispatch runs on main thread           |
| Hover state changes          | Requires style recalculation                 |
| Layout-triggering animations | `left`, `top`, `width`, `margin` need layout |
| Text selection               | Main thread hit testing                      |
| Form input                   | Main thread event handling                   |
| `requestAnimationFrame`      | Callbacks run on main thread                 |

### Compositor-Only vs Main-Thread Animations

```css
/* Compositor-only: keeps spinning while JavaScript runs */
.smooth-spinner {
  animation: spin 1s linear infinite;
}
@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}

/* Main-thread: freezes while JavaScript runs */
.janky-spinner {
  animation: slide 1s linear infinite;
}
@keyframes slide {
  to {
    margin-left: 100px; /* layout property */
  }
}
```

The `transform` animation updates a property tree node value, and the compositor applies it to textures it already has. The `margin-left` animation needs layout, which only the main thread can do.

---

## Compositor-to-Viz Communication

The compositor thread doesn't draw pixels directly—it produces `CompositorFrame` objects that travel to the **Viz process** (GPU process) for display.

### The Frame Sink Interface

Each compositor has a **`CompositorFrameSink`** connection to Viz, brokered via Mojo IPC. Frame production is **pull-based** — Viz sends `BeginFrame` signals aligned to VSync, and the compositor responds with at most one `SubmitCompositorFrame` per signal.

```mermaid
%% Diagram: CompositorFrameSink BeginFrame ↔ SubmitFrame loop
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Display as Display (VSync)
    participant Viz as Viz (Display Compositor)
    participant Sink as CompositorFrameSink
    participant CC as Compositor Thread
    participant Main as Main Thread

    Display->>Viz: VSync tick
    Viz->>Sink: BeginFrame(args)
    Sink->>CC: BeginImplFrame
    CC->>Main: BeginMainFrame (if needed)
    Main-->>CC: ReadyToCommit + Commit
    CC->>CC: Activate (NOW tiles ready)
    CC->>CC: Build CompositorFrame
    CC->>Sink: SubmitCompositorFrame(frame)
    Sink->>Viz: SubmitCompositorFrame
    Viz->>Viz: SurfaceAggregator merges all surfaces
    Viz->>Display: GPU draw + present
    Viz-->>Sink: DidReceiveCompositorFrameAck
    Sink-->>CC: Recycle resources
```

*Sequence: Viz pulls a frame each VSync; cc commits, activates, builds a CompositorFrame, submits it through the FrameSink, and Viz acks so resources can be recycled.*

Each submitted frame carries a `BeginFrameAck`. If a client has nothing new to show for a `BeginFrame`, it calls `DidNotProduceFrame` instead, and Viz keeps using that client's previous frame without stalling the rest of the page[^frame-sink].

### Surface Aggregation

A web page often involves multiple renderer processes — site-isolated cross-origin iframes each render in their own renderer — plus the browser UI. Viz aggregates all of them into one frame for the physical display:

```mermaid
%% Diagram: SurfaceAggregator merges per-process compositor frames
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    BUI["Browser UI<br/>CompositorFrame"]
    Main["Main Page Renderer<br/>CompositorFrame"]
    IFA["Cross-origin iframe A<br/>CompositorFrame"]
    IFB["Cross-origin iframe B<br/>CompositorFrame"]
    SA["SurfaceAggregator<br/>(walks SurfaceDrawQuads)"]
    Agg["Aggregated Frame<br/>(single render-pass tree)"]
    Disp["DirectRenderer → GPU → Display"]

    BUI --> SA
    Main --> SA
    IFA --> SA
    IFB --> SA
    SA --> Agg --> Disp
```

*Surface aggregation: SurfaceAggregator walks SurfaceDrawQuad references and merges every per-process CompositorFrame into one aggregated frame for the DirectRenderer.*

The `SurfaceAggregator` walks `SurfaceDrawQuad` references recursively, replaces each one with the latest `CompositorFrame` from the referenced surface, and emits a single render-pass tree to the `DirectRenderer`[^viz-readme]. If an iframe's frame hasn't arrived, Viz reuses the previous surface — one slow renderer cannot stall the rest of the page.

### Why Viz Lives in a Separate Process

Renderers are sandboxed and never call GPU APIs; a GPU driver crash takes down Viz, not your tabs; and one process controls GPU memory for all of them. What Viz does with the aggregated frame is the subject of [CRP: Draw](crp-draw.md).

---

## Performance Optimization Patterns

### Promote Wisely

Layer promotion enables compositor-driven animations but costs memory. The full list of triggers, Blink's **direct compositing reasons**, is covered in the [Layerize](crp-layerize.md) stage; from the compositor's point of view, the relevant inputs look like this:

```mermaid
%% Diagram: What triggers layer promotion (direct compositing reasons)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Author["Author hints"]
        direction TB
        WC["will-change: transform / opacity / filter"]
        T3D["transform: translateZ(0) /<br/>translate3d() / perspective"]
        BF["backface-visibility: hidden"]
    end

    subgraph Animation["Animations"]
        direction TB
        ANIM["@keyframes / transition on<br/>transform, opacity"]
        SVA["scroll-driven /<br/>view-transition surfaces"]
    end

    subgraph Foreign["Foreign GPU surfaces"]
        direction TB
        VIDEO["composited &lt;video&gt;"]
        CANVAS["accelerated &lt;canvas&gt; / WebGL / WebGPU"]
        IFRAME["cross-origin &lt;iframe&gt; (OOPIF)"]
    end

    subgraph Scrolling["Scroll-related"]
        direction TB
        FIXED["position: fixed (in scroller)"]
        STICKY["position: sticky"]
        SCROLLER["composited overflow scroller"]
    end

    Overlap["Overlap above a composited layer<br/>(not a direct reason)"]

    Author --> DCR
    Animation --> DCR
    Foreign --> DCR
    Scrolling --> DCR
    Overlap --> LAYER

    DCR["Direct compositing reason<br/>recorded on property tree nodes"] --> LAYER["Own cc::Layer<br/>after layerization"]
    LAYER --> COST["Costs: GPU memory ≈ width × height × 4 × DPR²,<br/>extra draw calls,<br/>re-raster on resize / scale change"]
```

*What gets content its own cc::Layer: direct compositing reasons (author hints, compositor animations, foreign GPU surfaces, scroll-related positioning), plus overlap with an already composited layer.*

```css
/* Explicit promotion hint */
.will-animate {
  will-change: transform;
}

/* Implicit promotion (has side effects) */
.promoted {
  transform: translateZ(0); /* Forces own layer */
}
```

**Memory cost**: a fully-rasterized layer occupies up to `width × height × 4 bytes` (RGBA8) of GPU memory — a 1920×1080 layer ≈ 8 MB at 1× DPR, ~32 MB at 2× DPR. Actual allocation is tile-granular and depends on which tiles fall into `NOW`/`SOON` bins, but the area cost is the right back-of-envelope for "is this safe to promote on mobile?". Shared-GPU-memory devices exhaust the pool quickly when many large layers are promoted at once.

**When to promote:**

- Elements with `transform`/`opacity` animations
- Fixed/sticky positioned elements (scroll independently)
- Content with hardware video or WebGL

**When NOT to promote:**

- Static content (wastes memory)
- Thousands of small elements (layer explosion)
- Content that changes frequently (re-rasterization costs)

### Compositor-Only Animations

For 60fps animations, stick to properties the compositor can handle without main thread involvement:

| Property           | Compositor-Only? | Notes                                          |
| :----------------- | :--------------- | :--------------------------------------------- |
| `transform`        | ✅ Yes           | All transform functions                        |
| `opacity`          | ✅ Yes           | —                                              |
| `filter`           | ⚠️ Partial       | Compositor can apply, but may need render pass |
| `left`, `top`      | ❌ No            | Triggers layout                                |
| `width`, `height`  | ❌ No            | Triggers layout                                |
| `background-color` | ❌ No            | Triggers paint/raster                          |

Forced synchronous layout belongs to an earlier stage, but it delays commits and therefore frames; see [CRP: Layout](crp-layout.md#forced-synchronous-layout-layout-thrashing).

---

## Failure Modes and Debugging

### Checkerboarding

When scrolling reveals tiles that haven't been rasterized, users see placeholder rectangles (historically a checkerboard pattern, now typically solid colors).

**Causes:**

- Scroll velocity exceeds rasterization throughput
- Memory pressure evicts pre-rasterized tiles
- Complex content (heavy SVG, many layers) slows rasterization

**Debugging:** Chrome DevTools → Performance → check for "Rasterize Paint" entries extending beyond frame budgets. The "Layers" panel shows which elements are promoted and their memory consumption.

### Layer Explosion

When too many elements are promoted, memory exhausts and performance degrades.

**Symptoms:**

- High GPU memory usage in Task Manager
- Tiles get dropped (checkerboarding) as the tile memory budget runs out
- Animations stutter despite being `transform`/`opacity` only

**Debugging:** DevTools → Layers panel → sort by memory. Look for unexpected promotions from overlap (elements stacking above promoted content force-promote).

### Commit Jank

Long commits delay the frame, and any time the main thread waits on them steals from its budget.

**Causes:**

- Thousands of layers (each must sync metadata)
- Complex property trees (deep nesting)
- Large display lists (many paint operations)

**Debugging:** DevTools → Performance → look for long "Commit" entries. The "Summary" tab shows time breakdown.

---

## Conclusion

The main thread cannot run JavaScript and produce a visual update at the same time, so Chromium gives frame assembly to a thread with its own layer trees, property trees and input handling. For day-to-day work that means:

1. **Promote judiciously.** A composited layer buys compositor-only updates and costs GPU memory.
2. **Animate `transform` and `opacity`** where you can; they skip the main-thread stages.
3. **Know the boundary.** Handlers, hover, layout and `requestAnimationFrame` still queue behind your JavaScript.

---

## Appendix

### Prerequisites

- **[Rendering Pipeline Overview](crp-rendering-pipeline-overview.md)**: The end-to-end journey from HTML to pixels
- **[Paint Stage](crp-paint.md)**: How display lists are recorded
- **[Rasterization](crp-raster.md)**: How display lists become GPU textures
- **[Commit Stage](crp-commit.md)**: The synchronization point between threads

### Terminology

| Term                       | Definition                                                                      |
| :------------------------- | :------------------------------------------------------------------------------ |
| **cc (Chrome Compositor)** | The multi-threaded compositing system in Chromium                               |
| **LayerTreeHost**          | Main thread public API for layer management                                     |
| **LayerTreeHostImpl**      | Compositor thread implementation; handles input, animations, frame production   |
| **Property Trees**         | Four separate trees (transform, clip, effect, scroll) for O(1) property lookups |
| **CompositorFrame**        | Data structure containing draw quads and render passes, sent to Viz             |
| **Draw Quad**              | Atomic drawing primitive (texture, solid color, surface reference)              |
| **Render Pass**            | Set of quads drawn to a target (screen or intermediate texture)                 |
| **Viz (Visuals)**          | Chromium's GPU process; aggregates frames and produces final display            |
| **Surface**                | Compositable unit in Viz that receives compositor frames                        |
| **Activation**             | Transition from pending tree to active tree after rasterization completes       |
| **Checkerboarding**        | Visual artifact when tiles aren't rasterized before becoming visible            |

### References

- [Chromium Design Docs — How cc Works](https://chromium.googlesource.com/chromium/src/+/lkgr/docs/how_cc_works.md)
- [Chromium — `cc/` README](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/README.md)
- [Chromium Design Docs — Compositor Thread Architecture](https://www.chromium.org/developers/design-documents/compositor-thread-architecture/)
- [Chrome for Developers — RenderingNG Architecture](https://developer.chrome.com/docs/chromium/renderingng-architecture)
- [Chrome for Developers — Key data structures in RenderingNG](https://developer.chrome.com/docs/chromium/renderingng-data-structures)
- [Chromium — Life of a Frame](https://chromium.googlesource.com/chromium/src/+/lkgr/docs/life_of_a_frame.md)
- [Chromium — `components/viz/` README](https://chromium.googlesource.com/chromium/src/+/main/components/viz/README.md)
- [Chromium — Surfaces design doc](https://www.chromium.org/developers/design-documents/chromium-graphics/surfaces/) (historical, pre-Viz)
- [W3C — CSS Compositing and Blending Level 1](https://www.w3.org/TR/compositing-1/)
- [web.dev — Stick to compositor-only properties and manage layer count](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count)
- [Chrome for Developers — Re-rastering composited layers on scale change](https://developer.chrome.com/blog/re-rastering-composite)
- [Chromium — Shared Image infrastructure](https://chromium.googlesource.com/chromium/src/+/HEAD/gpu/command_buffer/service/shared_image/README.md)

[^cc-readme]: Chromium, [`cc/README.md`](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/README.md). Defines `LayerTreeHost`, `LayerTreeHostImpl`, `CompositorFrame`, `RenderPass`, `DrawQuad`, `SharedQuadState`.
[^how-cc-works]: Chromium, [How cc Works](https://chromium.googlesource.com/chromium/src/+/lkgr/docs/how_cc_works.md). Source for the three impl trees + recycle, tile size heuristics, scheduling, and activation gating. The `NOW`/`SOON`/`EVENTUALLY` bins are defined in [`cc/tiles/tile_priority.h`](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/tiles/tile_priority.h).
[^renderingng-data]: Chrome for Developers, [Key data structures in RenderingNG](https://developer.chrome.com/docs/chromium/renderingng-data-structures). Source for the four property trees and the per-element `PropertyTreeState` 4-tuple; also describes scroll offsets being stored as 2D translations in the transform tree.
[^frame-sink]: Chromium source, [`compositor_frame_sink.mojom`](https://chromium.googlesource.com/chromium/src/+/HEAD/services/viz/public/mojom/compositing/compositor_frame_sink.mojom). `SubmitCompositorFrame`, `DidNotProduceFrame`, and `BeginFrameAck`.
[^sqs]: Chromium source, [`components/viz/common/quads/shared_quad_state.h`](https://source.chromium.org/chromium/chromium/src/+/main:components/viz/common/quads/shared_quad_state.h). Per-pass batching of transform, clip, opacity and blend state shared by many quads.
[^viz-readme]: Chromium, [`components/viz/README.md`](https://chromium.googlesource.com/chromium/src/+/main/components/viz/README.md). Source for Surface aggregation, `SurfaceDrawQuad` resolution, and Viz process isolation.
[^web-dev-compositor]: web.dev, [Stick to compositor-only properties and manage layer count](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count). Confirms `transform` and `opacity` are the universally compositor-only animatable properties; `filter` is conditional on engine and may require an intermediate render pass per frame.
[^renderingng-arch]: Chrome for Developers, [RenderingNG architecture](https://developer.chrome.com/docs/chromium/renderingng-architecture). Source for the SkiaRenderer / out-of-process raster path and the GPU-process / Viz process split.
[^shared-image]: Chromium, [Shared Image infrastructure](https://chromium.googlesource.com/chromium/src/+/HEAD/gpu/command_buffer/service/shared_image/README.md) and [`transferable_resource.h`](https://chromium.googlesource.com/chromium/src/+/HEAD/components/viz/common/resources/transferable_resource.h). Cross-process graphics buffers and how a frame refers to them by mailbox.
[^re-raster]: Chrome for Developers, [Re-rastering composited layers on scale change](https://developer.chrome.com/blog/re-rastering-composite). Source for script-driven scale changes re-rastering unless `will-change: transform` is set (Chrome 53+).
