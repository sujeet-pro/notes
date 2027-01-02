---
title: "Critical Rendering Path: Rendering Pipeline Overview"
description: "An end-to-end map of Chromium's RenderingNG pipeline, from parsing HTML and CSS to drawing pixels: what each stage produces, which thread runs it, and which work can be skipped."
date: 2023-08-06
lastVerified: 2027-01-02
tags: [browser, rendering, performance, dom, css]
---
# Critical Rendering Path: Rendering Pipeline Overview

The browser turns HTML, CSS and JavaScript into pixels through a fixed sequence of stages. Chromium's current design, [**RenderingNG**](https://developer.chrome.com/docs/chromium/renderingng), spreads them across the renderer's main thread, its compositor thread and a separate Viz process, so that scrolling and some animations stay smooth while the main thread is busy. This note is the map for the Critical Rendering Path series; each stage links to its own deep dive.

```mermaid
%% Diagram: RenderingNG end-to-end pipeline with thread/process lanes
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Parse["Parsing (renderer main thread)"]
        direction LR
        DOM["DOM construction"]
        CSSOM["CSSOM construction"]
    end

    subgraph Main["Renderer main thread - document lifecycle"]
        direction LR
        Animate["1. Animate"]
        Style["2. Style"]
        Layout["3. Layout"]
        Prepaint["4. Pre-paint"]
        Scroll["5. Scroll"]
        Paint["6. Paint"]
        Layerize["7. Layerize"]
        Commit["8. Commit"]
        Animate --> Style --> Layout --> Prepaint --> Scroll --> Paint --> Layerize --> Commit
    end

    subgraph Comp["Renderer compositor thread (+ worker threads)"]
        direction LR
        Raster["9. Raster + decode"]
        Activate["10. Activate"]
        Raster --> Activate
    end

    subgraph Viz["Viz process (display compositor + GPU main)"]
        direction LR
        Aggregate["11. Aggregate"]
        Draw["12. Draw"]
        Aggregate --> Draw
    end

    DOM --> Style
    CSSOM --> Style
    Commit ==> Raster
    Activate ==> Aggregate
    Animate -. compositor-only animation .-> Aggregate
    Scroll -. compositor-only scroll .-> Aggregate
```

*The 12 stages split across the main thread, the compositor thread and its workers, and Viz. The dotted arrows are the shortcuts for compositor-only animation and scrolling.*

## The short version

The rendering pipeline is a **producer–consumer system across threads and processes**:

- **Main thread** (renderer): produces structured, immutable artifacts — DOM, CSSOM, computed styles, the [**fragment tree**](https://developer.chrome.com/docs/chromium/blinkng), the four [**property trees**](https://developer.chrome.com/docs/chromium/renderingng-data-structures#property-trees), **display lists**, and the composited **layer list**.
- **Compositor thread** (renderer): receives the committed layers, rasters them on worker threads, and assembles compositor frames. It also handles scroll and transform/opacity animation without going back to the main thread.
- **Viz process**: aggregates compositor frames from every renderer plus the browser UI and issues GPU commands to the screen.

The architectural lever is the [**property trees**](https://developer.chrome.com/docs/chromium/renderingng-data-structures#property-trees) — separate trees for transform, clip, effect, and scroll, each referenced by node ID from composited layers. They replace the old monolithic layer tree and let the compositor update an element's transform or opacity without re-running style, layout, or paint. This is why a transform animation can stay at 60 fps even while the main thread is stuck in a long task.

[**Interaction to Next Paint (INP)**](https://web.dev/articles/inp), the responsiveness Core Web Vital, measures the time from a user input to the next frame. The pipeline shows up in it twice: main-thread work already running delays the event handler, and the rendering work the handler triggers delays the next paint.

## Mental model: the 12 stages of RenderingNG

Chromium's [RenderingNG architecture page](https://developer.chrome.com/docs/chromium/renderingng-architecture) defines the rendering pipeline as **12 stages** in a fixed order. DOM and CSSOM construction are upstream parsing steps that feed Stage 2 (Style); they aren't pipeline stages themselves but they gate everything that follows. One departure from that page: it lists commit as stage 7 and layerize as stage 8, while the table below shows the order current Chromium code runs them, layerize first.

| #   | Stage          | Primary thread        | Output                                                                | Notes                                                  |
| --- | -------------- | --------------------- | --------------------------------------------------------------------- | ------------------------------------------------------ |
| 1   | **Animate**    | Main and/or compositor | Updated computed styles + property-tree mutations from declarative animations | Skipped when no animations are running.                |
| 2   | **Style**      | Main                  | `ComputedStyle` per element + the **LayoutObject tree**               | Driven by the dirty-bit system.                        |
| 3   | **Layout**     | Main                  | Immutable **fragment tree** with physical geometry                    | Reads also force this stage if dirty (layout thrash).  |
| 4   | **Pre-paint**  | Main                  | Four **property trees** (transform, clip, effect, scroll) + invalidations | Walks the LayoutObject tree, not the fragment tree.    |
| 5   | **Scroll**     | Main and/or compositor | Updated scroll offsets in property trees                              | Compositor-only unless non-passive wheel/touch listeners can block it. |
| 6   | **Paint**      | Main                  | **Display lists** (drawing commands, not pixels)                      | Layerization happens later, from this output.          |
| 7   | **Layerize**   | Main                  | Composited layer list from display lists                              | Heuristics depend on memory and overlap analysis.      |
| 8   | **Commit**     | Main → compositor     | Layer list, property trees, and display lists copied to cc            | Mostly non-blocking since Chrome 122.                  |
| 9   | **Raster + decode** | Compositor (worker threads / Viz) | GPU texture tiles                                                     | Image decode is the most expensive sub-step.           |
| 10  | **Activate**   | Compositor            | Pending tree → active tree (atomic flip)                              | The active tree stays drawable while pending rasters.  |
| 11  | **Aggregate**  | Viz (display compositor) | One global compositor frame from all renderers + browser UI           | One Viz process per Chromium instance.                 |
| 12  | **Draw**       | Viz (GPU main thread) | Pixels on screen                                                      | Synchronized to the display VSync.                     |

The "skip" property is what makes the architecture fast: **Animate** and **Scroll** can run end-to-end on the compositor thread when they don't trigger layout or paint, bypassing stages 2–4 and 6–8 entirely. This is the architectural reason `transform` and `opacity` animations are cheap and `top`/`left`/`width`/`height` animations are not.

> [!IMPORTANT]
> RenderingNG is the umbrella architecture across the whole pipeline. **BlinkNG** is the sub-project that re-architected the Blink main-thread part (stages 1–8) into a structured, single-pass document lifecycle with cleaner stage boundaries — see [BlinkNG deep-dive](https://developer.chrome.com/docs/chromium/blinkng).

## Parsing: the prerequisites

DOM and CSSOM construction feed the pipeline. They are not among the 12 stages, but render blocking starts here.

### DOM construction

The HTML parser builds the [DOM tree](https://dom.spec.whatwg.org/) incrementally as bytes arrive. Two blocking properties matter:

- **Synchronous `<script>` is parser-blocking.** A `<script>` without `async` or `defer` halts both download and parsing because the script can call `document.write()` and mutate the input stream — this behaviour is specified in [HTML's tree construction rules](https://html.spec.whatwg.org/multipage/parsing.html#tree-construction). `defer` and `async` are the escape hatches for scripts that don't need synchronous document access: both download in parallel, with `defer` executing after DOM parsing in document order and `async` executing as soon as downloaded without an execution-order guarantee.
- **The preload scanner** runs ahead of the main parser to discover external resources (CSS, JS, fonts, images) and start fetches early. It is one of the highest-leverage optimizations in modern browsers because it converts parser-blocking serial fetches into parallel ones.

See the dedicated [DOM Construction](crp-dom-construction.md) deep dive for the streaming parser, speculative tokenization, and document.write fallout in detail.

### CSSOM construction

The CSS parser produces the [CSSOM](https://drafts.csswg.org/cssom/), and unlike the DOM the CSSOM must be **fully built** before the next stage can run.

- **CSS is render-blocking** because partial CSSOM would render the wrong styles (Flash of Unstyled Content, FOUC) — the cascade can override anything earlier. A render-blocking stylesheet in `<head>` holds back first paint of the whole page; for a stylesheet linked from `<body>`, modern browsers (Firefox and Chrome) only block rendering of the content below it.
- **CSS blocks scripts that touch computed style** (`getComputedStyle`, layout-dependent reads). The browser pauses script execution until any pending stylesheet finishes loading.
- **Controlling render-blocking behavior**:
  - A `<link rel="stylesheet">` with a non-matching `media` attribute (such as `media="print"`) is fetched as **non-render-blocking**.
  - The [`blocking="render"`](https://html.spec.whatwg.org/multipage/urls-and-fetching.html#blocking-attributes) attribute (supported since Chrome 105 on `<link>`, `<script>`, and `<style>`) explicitly marks a resource as render-blocking until processed while allowing the HTML parser to continue.
- **Initial render gate**: for the first paint, the browser requires only the parsed HTML chunk plus render-blocking CSS and synchronous scripts in `<head>`; it does not typically wait for the entire HTML document, fonts, images, non-render-blocking scripts at the end of `<body>`, or non-matching `media` CSS.

Detail in [CSSOM Construction](crp-cssom-construction.md).

## Stages 1–8: the main-thread pipeline

### 1. Animate

The Animate stage advances [declarative animations](https://drafts.csswg.org/web-animations-1/) — CSS transitions, CSS animations, and the Web Animations API — by mutating computed styles and property-tree nodes. When an animation only touches transform or opacity it can run entirely on the compositor; otherwise it dirties Style and the rest of the main-thread pipeline runs.

### 2. Style

Style applies CSS to the DOM and produces two artifacts:

1. **`ComputedStyle`** for each element — the resolved CSS property values after cascade, inheritance, and `calc()` resolution.
2. **The LayoutObject tree** — the structural skeleton that orders subsequent layout work.

> Older browser docs describe a single **render tree** combining DOM and styles, with non-rendered nodes filtered out. RenderingNG decouples these: computed styles hang off the DOM element, and the LayoutObject tree carries layout-relevant structure. Elements with `display: none` get no LayoutObject at all.

Two mechanics keep Style fast:

- **Dirty bits**: only nodes whose style invalidation rules matched are recalculated, so the cost is O(dirty nodes) instead of O(all nodes).
- **Containment**: `contain` limits how far a change can spread. That matters because some changes travel a long way: a new `font-size` on a parent affects every descendant sized in `em` or `%`, and [container queries](https://drafts.csswg.org/css-contain-3/) add a dependency where a container's size change restyles its descendants.

See [Style Recalculation](crp-style-recalculation.md) for the invalidator, the Bloom-filter selector matcher, and the rule index.

### 3. Layout

Layout takes the LayoutObject tree and resolves geometry, producing the immutable **fragment tree** (`PhysicalFragment` objects with final positions, sizes, and physical coordinates). Per the [BlinkNG documentation](https://developer.chrome.com/docs/chromium/blinkng), this is the "primary, read-only output of layout."

Layout also distinguishes **needs layout** from **needs full layout** so it can do the smallest viable subtree pass.

> [!WARNING]
> **Forced synchronous layout (layout thrashing).** Reading a layout-dependent property (`offsetWidth`, `getBoundingClientRect`, etc.) while layout is dirty forces an immediate layout pass. Mixing reads and writes in a loop turns one layout into N.
>
> ```js title="layout-thrashing.js"
> // Bad: every iteration reads then writes, forcing layout each time.
> for (const el of elements) {
>   el.style.width = container.offsetWidth + "px";
> }
>
> // Good: hoist the read, then batch the writes.
> const width = container.offsetWidth;
> for (const el of elements) {
>   el.style.width = width + "px";
> }
> ```

Properties that force layout include `offsetLeft/Top/Width/Height`, `clientLeft/Top/Width/Height`, `scrollLeft/Top/Width/Height`, `getBoundingClientRect()`, `getClientRects()`, `getComputedStyle()` for layout-dependent properties, `innerText`, `focus()`, and `scrollIntoView()`. [Paul Irish maintains the canonical list](https://gist.github.com/paulirish/5d52fb081b3570c81e3a). Deep dive: [Layout](crp-layout.md).

### 4. Pre-paint

Pre-paint walks the LayoutObject tree (in DOM order — important for parent-containing-block resolution) and builds the four **property trees**:

- **Transform tree** — translation, rotation, scale, perspective.
- **Clip tree** — overflow clips.
- **Effect tree** — opacity, filters, masks, blend modes, `clip-path`.
- **Scroll tree** — scroll offsets and scroll relationships.

```mermaid
%% Diagram: Property trees decouple animation properties from the layer tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Legacy["Legacy: monolithic layer tree"]
        L1[Layer A<br/>transform + clip + opacity + scroll]
        L2[Layer B<br/>transform + clip + opacity + scroll]
        L3[Layer C<br/>transform + clip + opacity + scroll]
        L1 --> L2 --> L3
    end

    subgraph Modern["RenderingNG: 4 property trees + layer refs"]
        direction TB
        TT[Transform tree]
        CT[Clip tree]
        ET[Effect tree<br/>opacity, filter, mask]
        ST[Scroll tree]
        LayerList[Composited layer list<br/>each layer references node IDs<br/>in the four trees]
        TT --> LayerList
        CT --> LayerList
        ET --> LayerList
        ST --> LayerList
    end

    Legacy ==>|RenderingNG| Modern
```

*Property trees replace the legacy monolithic layer tree. The compositor can update a transform or opacity by mutating one tree node instead of walking the full layer hierarchy.*

This is the structural change that makes compositor-only animation possible. In the legacy monolithic layer tree, updating any visual property required walking the layer hierarchy — O(layers). With property trees, the compositor mutates a single node and the existing layer-list references pick it up — close to O(1) for the common case. See [Pre-paint](crp-prepaint.md).

### 5. Scroll

Scroll updates the scroll-tree offsets. `scroll` event listeners never block scrolling, and when there are no `wheel` or touch listeners (or only `passive: true` ones), Scroll runs on the compositor thread without waiting for the main thread. A non-passive `wheel`, `touchstart`, or `touchmove` listener makes scroll input over its region wait for the main thread so scripts get a chance to call `preventDefault`.

### 6. Paint

Paint walks the LayoutObject tree and produces **display lists** — recorded drawing commands like "draw rect at (0,0) with blue fill", not pixels. The `PaintController` caches display items so unchanged subtrees skip painting entirely; subsequence recording groups related items so common subtrees can be reused across frames.

Paint does not decide what gets its own composited layer. Since CompositeAfterPaint, that happens afterwards in Layerize, which reads the paint output and applies direct compositing reasons such as `will-change: transform`, active transform or opacity animations, and 3D transforms.

> [!CAUTION]
> Promoting too many elements to their own layer (e.g. blanket `will-change: transform`) consumes GPU memory and can degrade the very animations it was meant to accelerate. Use it surgically.

Detail in [Paint](crp-paint.md).

### 7. Layerize

Layerize breaks display lists into a composited layer list, ready for independent rasterization and animation. In current Chromium code the grouping is done by `PaintArtifactCompositor` in Blink on the main thread, before the `cc` commit; the RenderingNG stage list places it after commit. Compatible content is merged, so that not every paint chunk costs a layer and its memory. See [Layerize](crp-layerize.md).

### 8. Commit

Commit copies the layer list, property trees, and display lists to the compositor thread.

- **Mostly non-blocking handoff**: historically the main thread blocked for the whole copy. Since Chrome 122, [Non-Blocking Commit](https://chromium-review.googlesource.com/c/chromium/src/+/5177282) is on by default: the commit state is snapshotted and the main thread usually keeps running, waiting only in specific cases, such as when the frame carries the response to an input or when it needs to write data the in-flight commit is still reading. See [when the main thread still waits](crp-commit.md#when-the-main-thread-still-waits).
- **Atomic per-frame**: all changes in one frame commit together so the compositor never sees a partially updated state.
- **Frame boundary**: the compositor can process this frame while the main thread works on the next one — the natural pipelining boundary.

Deep dive: [Commit](crp-commit.md).

## Stages 9–10: the compositor

### 9. Raster, decode, and paint worklets

Raster turns display lists into bitmapped GPU texture tiles. Image decode and paint worklets run alongside.

- **Tiling**: the viewport is split into tiles. Per [How cc Works](https://chromium.googlesource.com/chromium/src/+/lkgr/docs/how_cc_works.md#picture-layer), software-raster tiles are roughly 256×256 px while GPU-raster tiles are roughly viewport-width × ¼ viewport-height — so GPU tiles are large rectangles, not little squares. Heuristics adjust by device.
- **Tile prioritization**: visible > soon-visible > prefetch. Under memory pressure, low-priority tiles are evicted first.
- **GPU vs software raster**: most modern Chromium installs use GPU raster via Skia. `cc` picks a buffer provider by raster and compositing mode: `GpuRasterBufferProvider` for GPU raster, and for software raster either `ZeroCopyRasterBufferProvider` (straight into shared or CPU-mappable GPU memory) or `OneCopyRasterBufferProvider` (shared memory, then an upload).
- **Image decode** is the most expensive raster sub-step. It runs as separate decode tasks on the raster worker threads, with separate caches for software and GPU paths (`SoftwareImageDecodeCache`, `GpuImageDecodeCache`).

> [!NOTE]
> Because of context locks, GPU raster runs on one worker thread at a time, although image decoding can proceed in parallel on others. One of the goals of [Skia Graphite](crp-raster.md) is to move more of that preparation onto multiple threads.

Detail in [Raster](crp-raster.md).

### 10. Activate

The compositor side works with **three trees** in service of multi-buffering (the first is the main-thread layer tree that each Commit reads from; `cc` also keeps a recycle tree that caches the last pending tree, see [Raster](crp-raster.md)):

| Tree    | Role                                                       |
| ------- | ---------------------------------------------------------- |
| Main    | cc's layer tree on the main-thread side, the source of each Commit. |
| Pending | Staging area while raster work is in flight; not drawable. |
| Active  | Currently drawable; survives until the next pending tree activates. |

```mermaid
%% Diagram: Compositor three-tree state machine
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    direction LR
    [*] --> Main: cc receives commit
    Main --> Pending: push to pending tree
    Pending --> Pending: raster outstanding tiles
    Pending --> Active: activate when raster complete
    Active --> Active: scroll, transform,<br/>opacity animation
    Active --> [*]: replaced by next activation

    note right of Main
        Source of truth.
        Updated by main thread
        via Commit.
    end note
    note right of Pending
        Staging area while
        raster work is in flight.
        Not drawable yet.
    end note
    note right of Active
        Drawable. Survives until
        the next pending tree
        activates.
    end note
```

*The pending and active split lets the compositor keep drawing the current frame while the next frame's tiles raster in the background.*

Activation flips the pending tree to active in one atomic step once raster finishes. The active tree stays drawable throughout, which is why scrolling and compositor animations can run smoothly while a complex commit is being processed.

## Stages 11–12: Viz and the GPU

### 11. Aggregate

Viz's [display compositor thread](https://developer.chrome.com/docs/chromium/renderingng-architecture#viz_process) takes the per-renderer compositor frames — every tab, every cross-origin iframe (each in its own renderer process under [site isolation](https://www.chromium.org/Home/chromium-security/site-isolation/)), plus the browser UI — and aggregates them into one global compositor frame using `SurfaceAggregator`. This is also where DrawQuads are ordered back-to-front and intermediate render passes are set up for masks, filters, and clips on rotated content.

### 12. Draw

The Viz GPU main thread issues the actual GL/Vulkan/Metal commands via `DirectRenderer`. Drawing is synchronized to the display refresh rate (60 Hz, 90 Hz, 120 Hz, 144 Hz) via VSync to avoid tearing. Viz runs in a dedicated process so a GPU driver crash doesn't take down the whole browser. See [Draw](crp-draw.md).

## Frame scheduling: how the 12 stages get sequenced

The 12 stages don't run as one monolithic call — they're driven by `cc::Scheduler`, which converts VSync-aligned `BeginFrame` messages from Viz into a small state machine. Per [How cc Works — Scheduling](https://chromium.googlesource.com/chromium/src/+/lkgr/docs/how_cc_works.md#scheduling), the canonical low-latency flow is:

```text
BeginImplFrame -> BeginMainFrame -> Commit -> ReadyToActivate -> Activate -> ReadyToDraw -> Draw
```

```mermaid
%% Diagram: One frame's scheduling across threads (cc::Scheduler state machine)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant V as Viz (display compositor)
    participant C as Compositor thread (cc::Scheduler)
    participant M as Main thread (Blink)
    participant W as Compositor workers / Viz raster

    V->>C: BeginFrame at VSync
    Note over C: BeginImplFrame
    C->>M: BeginMainFrame (BeginFrameArgs)
    Note over M: rAF, Animate, Style, Layout,<br/>Pre-paint, Scroll, Paint, Layerize
    M->>C: NotifyReadyToCommit (commit state snapshot)
    Note over M: Main thread usually keeps running
    C->>C: ScheduledActionCommit<br/>(copy layers, property trees, display lists)
    C-->>M: Signal commit completion
    C->>W: PrepareTiles / raster
    W-->>C: ReadyToActivate
    C->>C: ActivateSyncTree (pending becomes active)
    C->>V: Submit CompositorFrame
    V->>V: SurfaceAggregator combines frames
    V->>V: Draw to GPU at next VSync
```

*One frame as cc::Scheduler sees it. The arrows are scheduler state transitions, not direct calls; ScheduledActionCommit only runs once Blink reports NotifyReadyToCommit, and ActivateSyncTree only runs once the pending tree has finished rasterizing.*

Three properties of this state machine drive how engineers should reason about a frame budget:

- **Pipelining at the Commit boundary.** With Non-Blocking Commit the main thread usually does not wait for the copy, and it can start preparing the next frame while the compositor is still committing, rasterizing, and drawing the current one. Commit is the architectural seam that makes that pipelining possible.
- **High-latency mode.** If the main thread misses the scheduler's deadline, `cc::Scheduler` will draw the existing active tree without waiting for a new commit and switch into a "high latency" mode that increases pipelining at the cost of input-to-pixel latency. When subsequent frames recover, the scheduler can drop a `BeginMainFrame` to catch back up.
- **Slow raster gating activation, not commit.** If raster is the bottleneck, `ActivateSyncTree` is held back. A second `BeginMainFrame` can still be sent, but its commit cannot run until the pending tree has activated. The active tree remains drawable throughout, which is what keeps the page interactive when raster is heavy.

> [!IMPORTANT]
> The scheduler's "skip" rules are stage-local. If invalidations don't extend past the boundary of a stage, that stage's *output* is reused unchanged. Compositor-driven scrolling and `transform`/`opacity` animations are the headline case (Animate and Scroll skip stages 2-4 and 6 entirely), but smaller skips also exist: `PaintController` short-circuits Paint for unchanged subsequences, BlinkNG skips Layout subtrees that aren't dirty, and `ActivateSyncTree` is a no-op when no tiles have changed. The architecture is "do the smallest valid amount of work for this frame", not "always run all 12 stages".

## INP: how pipeline cost shows up in the responsiveness metric

[INP](https://web.dev/articles/inp) reports roughly the slowest interaction on a page (one outlier is ignored for every 50 interactions). Each interaction splits into three phases that map onto the pipeline:

```mermaid
%% Diagram: INP phases mapped to pipeline work
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant U as User
    participant M as Main thread
    participant C as Compositor
    participant V as Viz / GPU

    U->>M: Input event (tap, key, click)
    Note over M: Input delay<br/>(blocked by long tasks,<br/>style, layout)
    M->>M: Run event handler
    Note over M: Processing time<br/>(JS in listener)
    M->>M: Style, layout, paint, layerize for changed DOM
    M->>C: Commit (layers, property trees, display lists)
    C->>C: Raster, activate
    C->>V: Compositor frame
    V->>V: Aggregate + draw
    V-->>U: Next paint visible
    Note over U,V: Presentation delay<br/>(rendering after the handler, through draw)
```

*Input delay is main-thread work before the handler, processing time is the handler, and presentation delay is everything from the end of the handler to the pixels.*

| Phase                  | What it captures                              | Pipeline mapping                                              |
| ---------------------- | --------------------------------------------- | ------------------------------------------------------------- |
| **Input delay**        | Time until the event handler starts executing | Main-thread work in flight (long tasks, style, layout, paint) |
| **Processing time**    | Time spent in event listeners                 | JavaScript inside the handler                                 |
| **Presentation delay** | Time from handler end to the next visible frame | Style → Layout → Paint → Layerize → Commit → Raster → Draw    |

INP thresholds (assessed at the 75th percentile of page loads, per [web.dev](https://web.dev/articles/inp#what-is-a-good-inp-score)):

- **Good**: ≤ 200 ms
- **Needs improvement**: 201–500 ms
- **Poor**: > 500 ms

The architectural payoff of RenderingNG is that compositor-only work — passive scrolling, transform/opacity animation — never lands in input delay or processing time. The compositor handles those visual updates while the main thread stays free for event handling. That's the mechanism behind every "use `transform` instead of `top`" recommendation.

### What to do about it

web.dev's guide to [optimizing the critical rendering path](https://web.dev/articles/critical-rendering-path/optimizing-critical-rendering-path) covers the loading side: count the critical resources, bytes and round trips, then shrink each. Across the whole pipeline:

1. **Break up long tasks.** Anything over 50 ms is a [long task](https://w3c.github.io/longtasks/) and delays input.
2. **Animate `transform` and `opacity`,** not layout properties. They skip stages 2–4 and 6–8.
3. **Batch DOM reads, then writes,** to avoid forced synchronous layout.
4. **Use [`content-visibility: auto`](https://drafts.csswg.org/css-contain-2/#content-visibility)** to skip style and layout work for off-screen content.
5. **Mark scroll and touch listeners `{ passive: true }`** when you never call `preventDefault`.
6. **Deliver the first render early:** server-render where it helps, `defer` non-critical scripts, preload critical fonts (and set `font-display: swap`), and prioritise above-the-fold assets.

## Processes and threads

### Process boundaries

| Process      | Responsibility                          | Count                                              |
| ------------ | --------------------------------------- | -------------------------------------------------- |
| **Browser**  | UI chrome, navigation, input routing    | 1 per Chromium instance                            |
| **Renderer** | Page rendering, JS execution            | Roughly 1 per site (process-per-site-instance under site isolation; mobile may share under memory pressure) |
| **Viz**      | Aggregate + draw on GPU                 | 1 per Chromium instance                            |

Renderers are sandboxed with minimal OS access. Viz isolates GPU-driver instability from the rest of the browser. See [Chromium's RenderingNG architecture page](https://developer.chrome.com/docs/chromium/renderingng-architecture#cpu_processes) for the precise rules and the WebView caveats.

### Thread structure inside a renderer

Per [Chromium's RenderingNG threads doc](https://developer.chrome.com/docs/chromium/renderingng-architecture#threads):

- **Main thread**: scripts, the rendering event loop, document lifecycle, hit testing, parsing.
- **Compositor thread**: input events, scroll, animation ticks, raster scheduling.
- **Compositor worker threads**: actual raster / decode / paint-worklet execution.
- **Media / demux / audio**: video decode and A/V sync, in parallel with the rendering pipeline.

Exactly **one** main thread and **one** compositor thread per renderer process. The number of compositor worker threads scales with device capability.

## Where to go next

The rest of the series, in pipeline order:

1. [DOM Construction](crp-dom-construction.md)
2. [CSSOM Construction](crp-cssom-construction.md)
3. [Style Recalculation](crp-style-recalculation.md)
4. [Layout](crp-layout.md)
5. [Pre-paint](crp-prepaint.md)
6. [Paint](crp-paint.md)
7. [Layerize](crp-layerize.md)
8. [Commit](crp-commit.md)
9. [Raster](crp-raster.md)
10. [Composite](crp-composit.md)
11. [Draw](crp-draw.md)

## References

- [Chromium: RenderingNG overview](https://developer.chrome.com/docs/chromium/renderingng) — Goals, history, and the umbrella architecture.
- [Chromium: RenderingNG architecture](https://developer.chrome.com/docs/chromium/renderingng-architecture) — The 12-stage pipeline, processes, threads.
- [Chromium: RenderingNG data structures](https://developer.chrome.com/docs/chromium/renderingng-data-structures) — Fragment tree, property trees, display lists, layer list.
- [Chromium: BlinkNG deep-dive](https://developer.chrome.com/docs/chromium/blinkng) — Main-thread document lifecycle.
- [Chromium: How cc Works](https://chromium.googlesource.com/chromium/src/+/lkgr/docs/how_cc_works.md) — Compositor internals, tile sizes, image decode.
- [Chromium: Blink Paint README](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/core/paint/README.md) — `PaintController`, display items, subsequence recording.
- [WHATWG HTML — Tree construction](https://html.spec.whatwg.org/multipage/parsing.html#tree-construction) — Parser-blocking semantics for `<script>`.
- [WHATWG HTML — Blocking attributes](https://html.spec.whatwg.org/multipage/urls-and-fetching.html#blocking-attributes) — `blocking="render"` semantics.
- [WHATWG DOM Living Standard](https://dom.spec.whatwg.org/) — DOM tree shape and mutation semantics.
- [W3C CSSOM](https://drafts.csswg.org/cssom/) — CSSOM data model.
- [W3C CSS Containment 2 — `content-visibility`](https://drafts.csswg.org/css-contain-2/#content-visibility) — Off-screen render skipping.
- [W3C Long Tasks API](https://w3c.github.io/longtasks/) — The 50 ms long-task definition.
- [MDN: Critical rendering path](https://developer.mozilla.org/en-US/docs/Web/Performance/Critical_rendering_path) — Overview of the classic CRP stages and blocking behavior.
- [web.dev: Optimizing the Critical Rendering Path](https://web.dev/articles/critical-rendering-path/optimizing-critical-rendering-path) — Minimizing critical resources, bytes, and path length.
- [web.dev: Analyzing CRP](https://web.dev/articles/critical-rendering-path/analyzing-crp?hl=en) — Visualizing network impact of CSS and JS on the critical path.
- [web.dev: Interaction to Next Paint](https://web.dev/articles/inp) — INP definition, phases, thresholds.
- [Paul Irish: What forces layout/reflow](https://gist.github.com/paulirish/5d52fb081b3570c81e3a) — Canonical forced-layout list.
