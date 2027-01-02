---
title: "Critical Rendering Path: Paint Stage"
description: "How the Paint stage records drawing instructions into display lists rather than producing pixels, covering display items, paint chunks, the stacking context algorithm, and the CompositeAfterPaint architecture shift in Chromium M94."
date: 2026-05-31
lastVerified: 2027-01-02
tags: [browser, rendering, performance, dom, css]
---
# Critical Rendering Path: Paint Stage

The Paint stage records drawing instructions into display lists — it does not produce pixels. Following [Prepaint](crp-prepaint.md) (property tree construction and invalidation), Paint walks the layout tree and emits a sequence of low-level graphics commands packed into a **Paint Artifact**. Still on the main thread, [Layerize](crp-layerize.md) maps the artifact's paint chunks onto `cc::Layer` objects; [Commit](crp-commit.md) then hands the result to the compositor, where [Rasterize](crp-raster.md) finally turns the recorded commands into pixels.

```mermaid
%% Diagram: Paint Stage Pipeline Position
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Style[Style] --> Layout[Layout] --> Prepaint[Prepaint] --> Paint[Paint] --> Layerize[Layerize]
    Layerize --> Commit[Commit]
    Commit --> Raster[Rasterize] --> Composite[Composite] --> Draw[Draw]

    Paint -.- MainNote(("Main thread"))
    Raster -.- GpuNote(("Compositor / GPU"))
```

*Paint sits between Prepaint and Layerize on the main thread. The layers are then committed to the compositor for raster, compositing and draw.*

## Mental model

Paint is a **recording** phase, not a drawing phase. The shape of the transformation is:

```text
Fragment Tree + Property Trees → Paint → Paint Artifact (Display Items + Paint Chunks)
```

Three concepts carry the rest of the article:

- **Display items** are atomic drawing commands (e.g., `DrawingDisplayItem`, `ScrollbarDisplayItem`) identified by a client pointer (which `LayoutObject` produced them) and a type enum. The `PaintController` keys its cache on `(client, type)` to reuse them across frames.[^paint-readme]
- **Paint chunks** are sequential runs of display items that share the same `PropertyTreeState` — the 4-tuple `(transform_id, clip_id, effect_id, scroll_id)` from [Prepaint](crp-prepaint.md). Chunks are the unit of compositor layer assignment.[^renderingng-data]
- **Paint order** follows the CSS stacking context algorithm in [CSS 2.1 Appendix E](https://www.w3.org/TR/CSS21/zindex.html). Stacking contexts are atomic — descendants of one context never interleave with descendants of another.

> [!IMPORTANT]
> Paint and raster are distinct stages on different threads. Paint runs on the main thread and emits Skia `PaintRecord` and `PaintOp` commands into display items — no pixels exist yet. Raster runs on compositor worker threads (or the GPU process) and replays those commands into bitmap tiles. The `core/paint` README is explicit about what this code produces: it "converts the LayoutObject tree into an efficient rendering format for the compositor (a list of cc::Layers containing display item lists, and associated cc::PropertyTrees)".[^paint-readme]

Paint records instead of drawing for three structural reasons:

1. **Resolution independence.** Display lists rasterize at any scale without quality loss (HiDPI, pinch-zoom, transformed layers).
2. **Off-main-thread rasterization.** The artifact serializes to the compositor and GPU process without blocking JavaScript.
3. **Caching.** Unchanged display items are reused; only invalidated items are re-recorded.

The current architecture is **CompositeAfterPaint** (CAP), enabled in Chromium [M94](https://issues.chromium.org/40081744) and refined since. Compositing decisions now happen _after_ paint produces a clean artifact, which removes the circular dependency in the old compositor.[^slimming-paint]

---

## Display items and the paint artifact

The paint artifact is the data structure Paint hands off to Layerize. Everything downstream operates on it, so it is worth understanding its shape before chasing mechanism.

```mermaid
%% Diagram: Paint Artifact Structure
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Chunk1["Paint Chunk #1 — root state"]
        direction TB
        P1[PropertyTreeState: t=root, c=root, e=root, s=root]
        DI1[DrawingDisplayItem: body background]
        DI2[DrawingDisplayItem: header borders]
        P1 --- DI1 --- DI2
    end

    subgraph Chunk2["Paint Chunk #2 — transformed card"]
        direction TB
        P2[PropertyTreeState: t=card.transform, c=root, e=root, s=root]
        DI3[DrawingDisplayItem: card background]
        DI4[DrawingDisplayItem: card text]
        P2 --- DI3 --- DI4
    end

    subgraph Chunk3["Paint Chunk #3 — clipped scroller"]
        direction TB
        P3[PropertyTreeState: t=root, c=overflow.clip, e=root, s=scroll]
        DI5["Scroll hit-test data (recorded on the chunk)"]
        DI6[DrawingDisplayItem: list items]
        P3 --- DI5 --- DI6
    end

    Chunk1 --> Chunk2 --> Chunk3 --> Layerize[Layerize: chunk to cc::Layer mapping]
```

*The artifact is a flat run of display items cut into chunks. Layerize uses each chunk's PropertyTreeState to assign `cc::Layer`s.*

### Display item types

Display items are the atomic units of paint output. Each one is a small, immutable record describing a single drawing operation, attached to the `LayoutObject` that produced it.[^platform-paint]

| Type                       | What it records                              | Typical source                               |
| :------------------------- | :------------------------------------------- | :------------------------------------------- |
| `DrawingDisplayItem`       | A `PaintRecord` of Skia paint operations     | Background colors, borders, text, images     |
| `ForeignLayerDisplayItem`  | A pre-existing `cc::Layer` from outside Blink | Plugins, out-of-process iframes, `<video>`, `<canvas>` |
| `ScrollbarDisplayItem`     | Scrollbar metadata + drawing                 | Overlay and classic scrollbars               |

Scroll containers also need a placeholder for scroll hit testing. Current Blink records that as data on the paint chunk (`PaintController::RecordScrollHitTestData`) rather than as a separate display item class.[^paint-controller-h]

> [!NOTE]
> A `ForeignLayerDisplayItem` always gets its own paint chunk and is never squashed with neighbors. Treat it as a hard boundary in the artifact.

### PaintController and display item caching

The `PaintController` holds the previous frame's paint result as a cache and consults it as the current frame is recorded:

> "If some painter would generate results same as those of the previous painting, we'll skip the painting and reuse the display items from cache."
> — [Chromium Blink Paint README](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/paint/README.md)

The flow is straightforward:

1. Before painting, the `PaintController` is seeded with the previous artifact.
2. During paint, each display item is matched against its cached predecessor by `(client, type)`.
3. On a match, the cached item is reused verbatim.
4. On a miss, the new item is recorded and the old one is dropped.

**Subsequence caching** extends this to entire subtrees. When `PaintLayerPainter` decides a `PaintLayer` will produce identical output to the previous frame, a `SubsequenceRecorder` records the items as a named subsequence; on the next frame, `PaintController::UseCachedSubsequenceIfPossible()` copies the whole block back without re-walking the layout tree.[^paint-controller-h] Subsequence caching is what makes a static sidebar effectively free during scroll.

### Paint chunks

Paint chunks partition the display item stream by `PropertyTreeState`. The state is a 4-tuple of property tree node ids:

```text
PropertyTreeState = (transform_id, clip_id, effect_id, scroll_id)
```

This is the conceptual form used by the RenderingNG documentation. Blink's C++ `PropertyTreeState` class stores only transform, clip, and effect; the scroll node is reached through the scroll-translation transform node.

Property tree ids come from [Prepaint](crp-prepaint.md), which walks the layout tree once and assigns each `LayoutObject` to a node in each of the four trees. A new chunk starts whenever any of those four ids changes between consecutive display items.

Chunks exist because layerization, which runs after paint and before [Commit](crp-commit.md), needs to know which display items can share a `cc::Layer` without changing visual output. Two items with different transform nodes cannot be merged into the same layer without breaking transforms; chunks make that constraint explicit at the data-structure level.

A `ForeignLayerDisplayItem` also gets a chunk to itself. Each chunk has an id derived from a display item id (client and type), which is how it is matched against the previous frame during raster invalidation.[^platform-paint] Layerization later consolidates compatible chunks into a smaller number of `cc::Layer` objects.

---

## Paint order and stacking contexts

Paint order is fully specified by [CSS 2.1 Appendix E](https://www.w3.org/TR/CSS21/zindex.html). Getting it wrong produces visual bugs where elements appear behind content they were supposed to overlap; understanding it makes `z-index` debugging mechanical instead of mystical.

```mermaid
%% Diagram: CSS 2.1 Appendix E Paint Order
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start([Stacking context root])

    subgraph Background["Background pass"]
        direction LR
        S1["1. Element background<br/>and borders"]
    end

    subgraph BehindFlow["Behind in-flow content"]
        direction LR
        S2["2. Negative z-index<br/>child contexts"]
    end

    subgraph InFlow["In-flow content"]
        direction LR
        S3["3. Block-level<br/>descendants"] --> S4["4. Floats"] --> S5["5. Inline-level<br/>descendants"]
    end

    subgraph Above["Positioned and above"]
        direction LR
        S6["6. Positioned with<br/>z-index auto / 0"] --> S7["7. Positive z-index<br/>child contexts"]
    end

    subgraph Final["Decoration pass"]
        direction LR
        S8["8. Outlines"]
    end

    Start --> Background --> BehindFlow --> InFlow --> Above --> Final
```

*Eight passes per stacking context, from backgrounds to outlines.*

### The stacking context algorithm

For each stacking context, descendants paint in this order:[^css21-appendix-e]

1. **Background and borders** of the element forming the context.
2. **Child stacking contexts with negative z-index**, most negative first.
3. **In-flow, non-positioned, block-level descendants**, in tree order.
4. **Non-positioned floats.**
5. **In-flow, non-positioned, inline-level descendants** (text, images, inline-blocks).
6. **Positioned descendants and child stacking contexts with `z-index: auto` or `z-index: 0`**, in tree order.
7. **Child stacking contexts with positive `z-index`**, lowest first.
8. **Outlines** of the element and its descendants.

The critical property is atomicity: no descendant of one stacking context can interleave with descendants of a sibling stacking context. This is exactly why a child's `z-index` cannot escape its parent's stacking context, no matter how large.

### What creates a stacking context

The CSS 2.1 list is no longer complete. The practical list is:[^mdn-stacking-context]

- The root element (`<html>`).
- `position: absolute | relative` with `z-index` ≠ `auto`.
- `position: fixed | sticky` (always).
- A flex or grid item with `z-index` ≠ `auto`.
- `opacity` < `1`.
- `mix-blend-mode` ≠ `normal`.
- `transform`, `scale`, `rotate`, `translate`, `perspective`, `filter`, `backdrop-filter`, `clip-path`, `mask` (and friends) ≠ `none`.
- `isolation: isolate`.
- `will-change` on a property whose used value would itself create a stacking context (e.g., `will-change: transform`).
- `contain: paint`, `contain: layout`, `contain: strict`, `contain: content`.
- An element in the [top layer](https://fullscreen.spec.whatwg.org/#top-layer) (fullscreen elements, popovers, dialog `showModal()`) and its `::backdrop`.

`container-type: size | inline-size` is no longer on this list, although MDN still includes it. [CSS Conditional 5](https://drafts.csswg.org/css-conditional-5/#container-type) now applies only style and size containment (no layout containment), and current Chromium does not create a stacking context for it.

The unifying principle: each property listed above forces the subtree to be composed as a single unit before the effect (opacity, blend, transform, containment, top-layer promotion) is applied. That requirement is what produces a stacking context; the `z-index` rules are an editorial convention layered on top.

### Implementation in Blink

Blink implements paint order in `PaintLayerPainter` and `ObjectPainter`. `PaintLayerPainter::Paint()` walks layers in stacking order and recursively visits, in this order: negative z-index children, the layer itself (backgrounds, non-positioned content, floats, inline content), then positive z-index children.[^paint-readme]

> [!CAUTION]
> A running [view transition](https://drafts.csswg.org/css-view-transitions-1/) paints in its own stacking context, the view transition layer, after all other content in the document, including the top layer. No `z-index` on a page element can lift it above that layer.

---

## The CompositeAfterPaint architecture

CompositeAfterPaint (CAP) is the structural shift that defines current Blink rendering. As of [M94](https://issues.chromium.org/40081744), paint runs **before** any compositing decision is made.

```mermaid
%% Diagram: Legacy vs CompositeAfterPaint Architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Legacy["Legacy (pre-M94)"]
        direction TB
        L1[Style] --> L2[Layout]
        L2 --> L3[Compositing<br/>guess which elements need layers]
        L3 -.circular.-> L4[Paint<br/>per layer]
        L4 -.circular.-> L3
    end

    subgraph CAP["CompositeAfterPaint (M94+)"]
        direction TB
        C1[Style] --> C2[Layout]
        C2 --> C3[Prepaint<br/>property trees]
        C3 --> C4[Paint<br/>single artifact]
        C4 --> C5[Layerize<br/>chunks to cc::Layers]
        C5 --> C6[Commit]
    end
```

*Before M94, compositing had to predict layers before paint. Now paint runs first and layerization reads the result.*

### Why the change

In the legacy pipeline, compositing had to guess which elements needed their own layers _before_ paint produced any output. That created a circular dependency:

- Compositing needed to know paint order to decide which elements overlapped.
- Paint order partially depended on which elements had been promoted to layers.

The result was years of accreted heuristics, fragile invariants, and code that was hard to reason about. CompositeAfterPaint inverts the order:

```text
Style → Layout → Prepaint → Paint → Layerize → Commit → Raster → Composite → Draw
```

Paint produces a clean artifact, [Layerize](crp-layerize.md) groups its paint chunks into `cc::Layer` objects against an explicit set of compositing reasons, and [Commit](crp-commit.md) hands the result to the compositor thread.[^renderingng-arch]

> [!NOTE]
> The stage order above is the one current Chromium code runs: layerization (`PaintArtifactCompositor`) happens in Blink on the main thread, at the end of the paint lifecycle and before the `cc` commit. The RenderingNG documentation lists commit before layerize.

### What the project reported

The Slimming Paint project, which ended with CompositeAfterPaint, reports these results for the work as a whole, following launch:[^slimming-paint]

| Metric                         | Improvement         |
| :----------------------------- | :------------------ |
| Code removed                   | 22,000 lines of C++ |
| Chrome CPU usage               | -1.3% overall       |
| 99th percentile scroll update  | improved by 3.5%+   |
| 95th percentile input delay    | improved by 2.2%+   |

They are fleet-wide launch figures, not numbers to expect on any single page.

### Paint chunk → compositor layer mapping

After paint, layerization maps chunks to `cc::Layer` objects:

1. Each paint chunk carries its `PropertyTreeState`.
2. Chunks with a direct compositing reason (`will-change: transform`, video, canvas, fixed-position with overflow, `position: sticky` in some configurations) are guaranteed their own layer.
3. Adjacent chunks with compatible state may merge into one layer to keep layer count bounded.
4. Each resulting layer references a contiguous range of paint chunks.

The separation lets the compositor optimise layer count independently of paint logic — a property the legacy architecture could not provide.

---

## Paint invalidation

Paint invalidation determines which display items must be re-recorded on the next frame. [Prepaint](crp-prepaint.md) marks display item clients as dirty during its tree walk; the actual reuse-or-rerecord decision happens inside `PaintController` during paint.

### Granularity

Re-recording is decided per display item client, with a subtree-level shortcut:

| Level        | Triggered by                                     | What happens                                                   |
| :----------- | :----------------------------------------------- | :------------------------------------------------------------- |
| Subsequence  | A `PaintLayer` would paint identically to before | Its cached items are copied over without walking the subtree.  |
| Display item | The item's client was paint-invalidated          | That client's items are re-recorded; valid siblings are reused. |

### Raster invalidation

After paint produces the new artifact, Blink's raster invalidator (the last step of painting) compares it with the previous one to work out which pixel regions of each composited layer must be re-rasterized. It works at two levels:[^platform-paint]

| Level                            | Trigger                                                                  | Behaviour                                             |
| :------------------------------- | :----------------------------------------------------------------------- | :---------------------------------------------------- |
| Paint chunk, full                | Chunk appears, disappears, is reordered, or changes paint properties     | Invalidates the old and new bounds.                   |
| Paint chunk, incremental         | Only the chunk's clip changed                                            | Invalidates only the difference between the bounds.   |
| Display item (full or incremental) | Chunk matches in order with unchanged properties, but its items differ | Invalidates per item, according to the paint invalidation reason. |

A blinking text cursor is the textbook example: only the caret is re-recorded, only the small area it covers is re-rasterized, and the surrounding field's display items are reused. That is why typing does not repaint the page.

### Isolation boundaries (`contain: paint`)

`contain: paint` declares an isolation boundary that prevents paint effects inside the element from affecting anything outside it.[^css-contain]

```css
.widget {
  contain: paint;
}
```

The [CSS Containment specification](https://www.w3.org/TR/css-contain-1/#containment-paint) gives `contain: paint` these effects:[^css-contain]

1. Contents are clipped to the element's padding edge.
2. The box becomes a containing block for absolute and fixed-positioned descendants.
3. The box establishes a stacking context.
4. The box establishes an independent formatting context.

It also notes, non-normatively, that the browser can usually skip painting the contents of a box that is off-screen. In a widget grid with 50 isolated panels, that lets the browser skip off-screen panels and keeps property tree updates from crossing each panel's boundary. Display item caching already reuses the items of panels that did not change, with or without containment.

---

## Paint performance characteristics

Not all CSS properties paint at the same cost. The first question is _which stages a property change forces the engine to re-run_; only then does per-operation cost matter.

| Cost class                | Stages re-run                          | Typical changes                                                                  |
| :------------------------ | :------------------------------------- | :------------------------------------------------------------------------------- |
| Layout-affecting          | Layout, prepaint, paint, composite     | `width`, `height`, `margin`, `padding`, `top`, `left`, `display`, `position`, `font-size`, `line-height` |
| Paint-only                | Paint and composite (layout skipped)   | `color`, `background-color`, `background-image`, `box-shadow`, `outline`, `border-color`, `border-style`, `visibility` |
| Compositor-only           | Composite (layout and paint skipped)   | `transform`, `opacity` and often `filter` on a composited layer; compositor-thread scrolling |

Blink works this out when styles change: its style diff (`StyleDifference`) records whether an element needs layout, paint invalidation or property tree updates.[^style-difference] `background-color` and `box-shadow` are paint-only because they change the recorded drawing commands but not the geometry already fixed by [Layout](crp-layout.md). `width` is layout-affecting because box geometry, and with it every affected chunk's visual rect, must be recomputed before paint can re-record.

### Expensive paint operations

| Operation                      | Why expensive                                            |
| :----------------------------- | :------------------------------------------------------- |
| `box-shadow` with large blur   | Blur cost grows with the blurred area and shape complexity |
| `border-radius` + `box-shadow` | Rounded shapes need a more involved blur path than plain rects |
| `filter: blur()`               | Per-pixel convolution                                    |
| `mix-blend-mode`               | Requires reading backdrop pixels                         |
| Complex gradients              | Multiple stops, radial patterns                          |
| `background-attachment: fixed` | Can force a repaint on every scroll frame (see below)    |

### Cheap paint operations

| Operation      | Why cheap                                       |
| :------------- | :---------------------------------------------- |
| Solid colors   | Single fill primitive                           |
| Simple borders | Rectangle primitives                            |
| Plain text     | Cached glyph atlas lookups                      |

### Compositor-only properties

`transform` and `opacity` (and, in many configurations, `filter`) skip paint entirely when they animate on a layer that is already composited.[^webdev-compositor] The compositor thread updates the corresponding property tree node directly; no new display items are recorded.

```css
.animate-position {
  animation: move 1s;
}
@keyframes move {
  to {
    left: 100px;
  }
}

.animate-transform {
  animation: slide 1s;
}
@keyframes slide {
  to {
    transform: translateX(100px);
  }
}
```

The first animation triggers the full pipeline — layout, prepaint, paint — every frame. The second animation only nudges a transform node on the compositor thread, which is why it stays smooth even when the main thread is busy.

### DevTools paint profiling

Chrome DevTools surfaces three paint signals:

1. **Performance panel** — "Paint" entries in the frame timeline expose per-frame paint cost.
2. **Rendering tab → Paint flashing** — green overlays on regions that repainted during a frame.
3. **Layers panel** — composited layers and the explicit "compositing reasons" Blink used to promote them.

Three patterns to look for:

- Large green flashes on scroll → main-thread paint, not compositor-only.
- Frequent paint events on static content → invalidation bug (often a CSS variable or class toggle on an ancestor).
- Paint that takes most of the 16.7 ms frame budget at 60 Hz on its own → too much is being re-recorded.

---

## Edge cases and failure modes

### Hit-test data recording

Hit testing runs in paint order, and the paint system records hit-test information alongside visual data:

> "Hit testing is done in paint-order, and to preserve this information the paint system is re-used to record hit test information when painting the background."
> — [Chromium Blink Paint README](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/paint/README.md)

Hit testing follows geometry, not painted alpha. A low `opacity`, a `filter`, or a transparent area of an image does not make a box click-through, whereas `clip-path` does limit the hit area to the clip shape. When a click lands on an unexpected element, look for transparent overlays, stacking order, and `pointer-events`; `document.elementFromPoint()` shows what the engine actually hits.

### `will-change` memory cost

`will-change: transform` promotes elements to compositor layers, and each layer occupies GPU memory roughly equal to `width × height × 4 bytes` (RGBA8) for its backing texture, ignoring tiling overhead.[^webdev-compositor]

```css
/* Anti-pattern: every item is promoted at rest */
.list-item {
  will-change: transform;
}

/* Fix: promote only while animating */
.list-item.animating {
  will-change: transform;
}
```

With the second rule, toggle the `.animating` class only while the animation runs (`animationstart` / `animationend`, or for `requestAnimationFrame`-driven motion, immediately before and after the run) so the layer exists for exactly the frames that need it.

A 1920 × 1080 layer is ~8 MB. A hundred such layers are ~800 MB before tiling overhead. Symptoms of overuse:

- Checkerboarding (blank rectangles) during scroll as the rasterizer falls behind.
- Sluggishness from GPU memory pressure, worst on memory-constrained devices.

### Image lazy-painting and decode-on-raster

Image painting is deferred in two distinct ways. `loading="lazy"` defers the network fetch until the image is near the viewport, but inside Blink there is a second, lower-level deferral: `DrawingDisplayItem` records a `cc::PaintImage` whose pixel decode is performed lazily through Blink's `DecodingImageGenerator` on raster worker threads, not during paint.[^paint-image]

Two consequences for performance work:

- **Paint is cheap, raster can be expensive.** A first-paint of a large JPEG records one display item (microseconds) but may schedule tens of milliseconds of decode on a raster worker. The DevTools Performance panel shows this as a `Decode Image` task tied to the originating frame, not as paint cost.
- **Far-off-screen content is not recorded yet.** Blink paints the visible area plus a margin (the [cull rect](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/paint/cull_rect.cc)), and records the rest as it scrolls closer.

The actionable rule: if `Decode Image` time dominates a slow frame, the fix is image format/size, not paint logic — the paint stage already did its part in microseconds.

### `background-attachment: fixed`

A fixed background stays put while the content over it scrolls, so unless it has its own composited layer it must be repainted on every scroll frame.[^crbug-bgfixed] Since Chrome 118, Chromium composites it by default only when LCD (subpixel) text anti-aliasing is not preferred, typically on high-DPI screens, and within a layer-count limit; otherwise it falls back to main-thread repaint.

```css
.hero {
  background-image: url(large-image.jpg);
  background-attachment: fixed;
}
```

In the fallback case this defeats compositor-thread scrolling. The standard fix is to render the background as a separate `position: fixed` element with `transform: translateZ(0)` to promote it to its own layer; the visual effect is identical and scrolling stays on the compositor thread.

---

## Practical takeaways

Use this as the operating manual for paint cost on a real codebase:

1. **Paint records, rasterization draws.** The artifact is data; pixels happen later, on a different thread.
2. **Stacking contexts are atomic.** When `z-index` "doesn't work", the answer is almost always that you crossed a stacking context boundary.
3. **Compositor-only animations stay smooth under load.** Animate `transform` and `opacity`, not `top` / `left` / `width`.
4. **`contain: paint` is cheap and high-leverage on widget-heavy pages.** It scopes invalidation and lets the browser skip off-screen subtrees.
5. **Promote with `will-change` only while animating.** Layer count is a budget; treat it like one.
6. **Use Paint flashing first when investigating regressions.** It tells you _what_ repaints; the Performance panel tells you _how long_.

---

## Series navigation

- Previous: [CRP: Prepaint](crp-prepaint.md)
- Next: [CRP: Layerize](crp-layerize.md), then [CRP: Commit](crp-commit.md), [CRP: Rasterize](crp-raster.md), [CRP: Composite](crp-composit.md), [CRP: Draw](crp-draw.md).

## Further reading

- [HTML: update the rendering](https://html.spec.whatwg.org/multipage/webappapis.html#update-the-rendering)
- [Chromium BlinkNG](https://developer.chrome.com/docs/chromium/blinkng)
- [Chromium compositor hit testing](https://www.chromium.org/developers/design-documents/compositor-hit-testing/)
- [Chrome DevTools: analyze rendering performance](https://developer.chrome.com/docs/devtools/performance/)

[^paint-readme]: [Chromium Blink Paint README](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/paint/README.md) — display item caching semantics and `PaintLayerPainter` walk order.
[^platform-paint]: [Chromium Platform Paint README](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/paint/README.md) — display item types and paint artifact layout.
[^renderingng-data]: [Key data structures in RenderingNG](https://developer.chrome.com/docs/chromium/renderingng-data-structures) — paint chunks, property tree state, layer assignment.
[^renderingng-arch]: [Chromium RenderingNG Architecture](https://developer.chrome.com/docs/chromium/renderingng-architecture) — pipeline ordering and thread boundaries.
[^paint-controller-h]: [paint_controller.h](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/paint/paint_controller.h) — `SubsequenceMarkers`, `UseCachedSubsequenceIfPossible`.
[^css21-appendix-e]: [CSS 2.1 Appendix E](https://www.w3.org/TR/CSS21/zindex.html) — normative paint order specification.
[^mdn-stacking-context]: [MDN: Stacking context](https://developer.mozilla.org/en-US/docs/Web/CSS/CSS_positioned_layout/Stacking_context) — current list of triggers.
[^css-contain]: [CSS Containment Module Level 1 — Paint Containment](https://www.w3.org/TR/css-contain-1/#containment-paint) — clipping, stacking context, off-screen skip.
[^slimming-paint]: [Chromium Slimming Paint](https://www.chromium.org/blink/slimming-paint/) — 22,000 lines of C++ removed; CPU, scroll, and input-delay improvements; CompositeAfterPaint background.
[^webdev-compositor]: [web.dev: Stick to compositor-only properties and manage layer count](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count) — `transform` / `opacity` semantics and layer memory cost.
[^crbug-bgfixed]: [Chromium issue 41196288 (originally crbug 523175)](https://issues.chromium.org/issues/41196288) — `background-attachment: fixed` can cause constant repainting; see also [issue 40062956](https://issues.chromium.org/issues/40062956) on compositing it.
[^paint-image]: [cc/paint/paint_image.h](https://chromium.googlesource.com/chromium/src/+/HEAD/cc/paint/paint_image.h) and [blink/.../decoding_image_generator.h](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/decoding_image_generator.h) — `PaintImage` records a lazy decode that runs on raster worker threads, not during paint.
[^style-difference]: [style_difference.h](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/style/style_difference.h): the flags Blink sets when a style change is diffed.
