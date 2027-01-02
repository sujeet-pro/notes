---
title: "Critical Rendering Path: Prepaint"
description: "How Chromium's Prepaint stage walks the LayoutObject tree to build the four property trees (transform, clip, effect, scroll) and compute paint invalidations — the foundation that makes compositor-driven scrolling and animations O(affected nodes) instead of O(layers)."
date: 2026-05-29
lastVerified: 2027-01-02
tags: [browser, rendering, performance, dom, css]
---
# Critical Rendering Path: Prepaint

Prepaint is the [RenderingNG](https://developer.chrome.com/docs/chromium/renderingng) pipeline stage that performs an in-order traversal of Blink's **LayoutObject tree** to build four **property trees** and compute **paint invalidations**[^paint-readme]. It is the architectural seam between layout geometry and visual rendering: it factors visual effect state (transforms, clips, filters, scroll offsets) out of the layer tree so the compositor can update an element's on-screen position by mutating a single property tree node — without re-walking layout or paint.

```mermaid
%% Diagram: Prepaint pipeline position and outputs
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    subgraph Inputs["Inputs (from Layout)"]
        direction TB
        LO["LayoutObject Tree"]
        FT["Fragment Tree<br/>(geometry only)"]
    end

    subgraph Prepaint["Prepaint (PrePaintTreeWalk)"]
        direction TB
        Walk["In-order LayoutObject walk<br/>crosses iframe boundaries"]
        Walk --> PTB["PaintPropertyTreeBuilder"]
        Walk --> PI["PaintInvalidator"]
    end

    subgraph Outputs["Outputs (consumed by Paint)"]
        direction TB
        Trees["4 property trees:<br/>transform / clip / effect / scroll"]
        PTS["PropertyTreeState per FragmentData<br/>(transform, clip, effect, scroll)"]
        DIC["Dirty DisplayItemClients"]
    end

    LO --> Walk
    FT -.geometry.-> PI
    PTB --> Trees
    Trees --> PTS
    PI --> DIC
```

*Prepaint walks the LayoutObject tree and hands Paint two things: property trees and the list of display item clients that need re-recording.*

## Mental model

Prepaint does two independent jobs in one tree walk[^paint-readme]:

1. **Build property trees.** `PaintPropertyTreeBuilder` constructs four sparse trees — transform, clip, effect, scroll — where each node represents a CSS property that creates a new coordinate space, clip region, or visual effect. Every `FragmentData` ends up holding a `PropertyTreeState`: a 4-tuple `(transform, clip, effect, scroll)` of pointers to its nearest ancestor nodes in each tree[^renderingng-data].
2. **Compute paint invalidation.** `PaintInvalidator` compares each visited object's current visual state against the cached state, marking any `DisplayItemClient` that needs to be re-recorded by the Paint stage[^paint-readme].

The [Layout](crp-layout.md) stage already produced a `LayoutObject` tree and an immutable Fragment Tree of resolved geometry. The [Paint](crp-paint.md) stage cannot start until property trees exist (because every paint chunk is grouped by `PropertyTreeState`) and until it knows which display items are stale. Prepaint sits in that gap.

| Stage         | Reads                                                | Writes                                       | Does **not** do                                         |
| :------------ | :--------------------------------------------------- | :------------------------------------------- | :------------------------------------------------------ |
| Layout        | `LayoutObject` tree, computed style                  | Fragment Tree (immutable geometry)           | No property trees, no display items.                    |
| **Prepaint**  | `LayoutObject` tree, Fragment Tree, dirty bits       | Property trees, dirty `DisplayItemClient`s   | **No geometry** computation, **no display-item** recording, **no paint chunks**. |
| Paint         | `LayoutObject` tree, property trees, dirty clients   | Display item list, paint chunks (grouped by `PropertyTreeState`) | No layerization decisions.                              |

> [!IMPORTANT]
> Prepaint walks the **LayoutObject** tree, not the Fragment Tree. Property tree topology depends on DOM containment relationships, not on the physical fragment positions produced by Layout. The Fragment Tree is read for geometry; the structural walk follows `LayoutObject` parent/child[^paint-readme].

## Why this matters: from O(layers) to O(affected nodes)

In pre-RenderingNG Chromium, visual properties were baked into a monolithic **Layer Tree**: each composited layer stored its own transform matrix, clip rect, and effect values. Computing the on-screen state of any element required multiplying matrices through every ancestor layer — an O(layers) operation on every commit.

The **Slimming Paint** project (2015–2021) incrementally replaced that model with the four property trees, in five named milestones[^slimming-paint]:

| Phase                      | Chromium | Change                                                               |
| -------------------------- | -------- | -------------------------------------------------------------------- |
| SlimmingPaintV1            | M45      | Paint via display items                                              |
| SlimmingPaintInvalidation  | M58      | Paint invalidation rewrite; **property trees first introduced** in Blink |
| SlimmingPaintV1.75         | M67      | Paint chunks; property trees drive painting; raster invalidation     |
| BlinkGenPropertyTrees      | M75      | Final property trees generated in Blink, sent to `cc` as a layer list |
| CompositeAfterPaint        | M94      | Compositing decisions moved **after** paint                          |

The Chromium project page reports these results for the project as a whole, following launch[^slimming-paint]:

- **22,000 lines** of C++ removed.
- **−1.3%** total Chrome CPU usage.
- **+3.5%** improvement to **99th percentile** scroll-update latency.
- **+2.2%** improvement to **95th percentile** input delay.

Prepaint is where the property trees behind that architecture are built: when the compositor later scrolls or animates, it mutates a property tree node instead of a slab of layer state.

## Property tree architecture

`PaintPropertyTreeBuilder` constructs four trees during the walk. Each tree is **sparse** — most elements share their parent's nodes. A new node is created only when CSS forces one (a transform, an `overflow` clip, an opacity below 1, a scrollable container, etc.).

The tree topology mostly mirrors the DOM, but each tree has its own scoping rules. The split into four trees exists because scrolling and visual effects do not have the same containment semantics: `position: fixed`/`absolute` descendants escape ancestor scrollers but still inherit ancestor visual effects, so scroll containment cannot share a topology with effect containment[^renderingng-data].

```mermaid
%% Diagram: how a small DOM maps to four sparse property trees
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph DOM["LayoutObject tree"]
        direction TB
        Root["html"]
        Root --> Body["body"]
        Body --> Scroller["div #scroll<br/>overflow: scroll"]
        Body --> Card["div .card<br/>transform: rotate(2deg)<br/>opacity: 0.9"]
        Scroller --> Item1["p"]
        Card --> Tip["span .tip<br/>filter: blur(2px)"]
    end

    subgraph TT["Transform tree"]
        direction TB
        TR["root"] --> TS["#scroll<br/>scroll-translation"]
        TR --> TC["card<br/>rotate(2deg)"]
    end

    subgraph CT["Clip tree"]
        direction TB
        CR["root clip"] --> CS["#scroll<br/>overflow clip"]
    end

    subgraph ET["Effect tree"]
        direction TB
        ER["root"] --> EC["card<br/>opacity 0.9"]
        EC --> ETip["tip<br/>blur(2px)"]
    end

    subgraph ST["Scroll tree"]
        direction TB
        SR["viewport"] --> SS["#scroll"]
    end

    Scroller -. "PropertyTreeState =<br/>(TS, CS, root, SS)" .-> TS
    Card -. "PropertyTreeState =<br/>(TC, root, EC, viewport)" .-> TC
    Tip -. "PropertyTreeState =<br/>(TC, root, ETip, viewport)" .-> ETip
    Item1 -. "inherits scroller's tuple" .-> TS
```

*A small DOM produces four sparse property trees; each LayoutObject's PropertyTreeState picks one node from each.*

### Transform tree

Stores the 4×4 transformation matrices that move and reshape coordinate spaces. A node is created for any non-`none` `transform`, `translate`, `rotate`, `scale`, `perspective`, scroll offset, or fixed-position adjustment. Each node records the local transform matrix, transform origin, whether the inherited transform is flattened to 2D or preserved in 3D, and which 3D rendering context it joins[^renderingng-data].

Separating transforms into a dedicated tree is what makes off-main-thread compositor updates cheap: the compositor mutates a single node and re-multiplies lazily at draw time, instead of eagerly rebuilding inherited matrices on the main thread.

> [!WARNING]
> A non-`none` `transform` (including `transform: translateZ(0)`) creates a **containing block for `position: fixed` and `position: absolute` descendants**[^containing-block]. A `fixed` element nested inside a transformed ancestor is positioned relative to that ancestor, not the viewport. The same is true of `perspective`, `filter`, `backdrop-filter`, `contain: layout|paint|strict|content`, `content-visibility: auto`, and any `will-change` value that would itself create one[^containing-block].

```css
.transformed-parent {
  transform: translateZ(0); /* any transform, even identity */
}

.supposedly-fixed {
  position: fixed; /* positioned relative to .transformed-parent, not the viewport */
  top: 0;
  left: 0;
}
```

### Clip tree

Represents **overflow clips** — axis-aligned rectangles, optionally with rounded corners[^renderingng-data]. New nodes are created by `overflow: hidden|scroll|auto|clip` and by border-radius rounding on a clipping container.

Keeping clip nodes separate from transform nodes lets the compositor change a scroll offset (a transform mutation) without recomputing the clip rect that defines the visible viewport of the scroller.

> [!NOTE]
> `clip-path` does **not** live in the clip tree. Because `clip-path` can be an arbitrary path or shape (not an axis-aligned rect with rounded corners), it is represented as a node in the **effect tree**, alongside masks and filters[^renderingng-data]. That is the conceptual model; in Blink's implementation a clip node can also carry an optional clip path for simple shapes[^platform-paint].

> [!TIP]
> `overflow: clip` and `overflow: hidden` both clip painted content to the box, but they differ in two important ways. `hidden` allows programmatic scrolling (`element.scrollTo(...)`) and establishes a Block Formatting Context; `clip` forbids all scrolling and does **not** establish a BFC[^css-overflow-3]. Reach for `clip` when you need clipping without the side effects of BFC creation.

### Effect tree

Represents every visual effect that is not a transform and not a simple overflow clip: `opacity`, CSS `filter`, `backdrop-filter`, blend modes, masks, and `clip-path`[^renderingng-data]. Each node carries the alpha, filter list, blend mode, and an optional mask reference.

The effect tree is what enables transparency groups: an `opacity < 1` requires that the entire descendant subtree be composited together before the alpha is applied, so the compositor needs an explicit "begin/end transparency group" boundary. Without a dedicated effect tree, the compositor could not distinguish "apply opacity to this subtree" from "apply opacity to each element individually."

> [!NOTE]
> CSS Filter Effects 1 fixes the order in which an element's effects apply: **filter, then clipping, masking and opacity**[^filter-effects].

> [!CAUTION]
> `filter` and `backdrop-filter` create both a stacking context **and** a containing block for fixed/absolute descendants[^containing-block]. `opacity` creates a stacking context but **does not** create a containing block. Keep this asymmetry in mind when debugging "my fixed tooltip suddenly anchors to the wrong element."

### Scroll tree

Encodes scrollable regions, their offsets, and how scrolls chain together. Each node records which axes scroll, the container size vs. content size (which determines scrollbar presence), and the parent in the scroll-chain hierarchy[^renderingng-data].

Crucially, the scroll **offset** is not stored directly in the scroll node — it lives in a paired transform-tree node[^renderingng-data]. That indirection is the unification trick: the compositor's general-purpose transform pipeline applies scroll position the same way it applies any other 2D translation, which is what makes off-main-thread scrolling work even while the main thread is blocked.

## PropertyTreeState: the per-element 4-tuple

After Prepaint, every `FragmentData` carries a `PropertyTreeState`:

```text
PropertyTreeState = (transform_node, clip_node, effect_node, scroll_node)
```

This is the conceptual form from the RenderingNG documentation. Blink's C++ `PropertyTreeState` class holds only transform, clip, and effect; the scroll node is reached through the scroll-translation transform node.

Each entry points at the nearest ancestor node in the corresponding tree[^renderingng-data]. Because the trees are sparse, most elements share their parent's tuple — a deeply nested `<span>` with no visual properties of its own simply inherits its block parent's `PropertyTreeState`. Only elements whose CSS forces a node (transform, clip-path, opacity, filter, scroll, etc.) get a new entry in any tree.

Multi-column and paginated layouts complicate this slightly: a single `LayoutObject` can have multiple `FragmentData` instances (one per column), and each fragment gets its own `PropertyTreeState`[^paint-readme].

This tuple is also what the [Paint](crp-paint.md) stage uses to group display items into **paint chunks** — the unit at which the compositor decides what becomes a `cc::Layer`[^paint-readme].

## PrePaintTreeWalk

`PrePaintTreeWalk` performs an **in-order, depth-first** traversal starting at the root `FrameView` and crossing iframe boundaries. The in-order ordering matters because property tree relationships depend on DOM ancestry — specifically, on the parent containing block — and that information is cheapest to compute as you descend[^paint-readme].

For each visited `LayoutObject`:

1. **Dirty bit gate.** Flags on the object decide how far the walk goes. A branch with nothing marked on it or below it is skipped[^paint-readme].
2. **Property tree update.** `PaintPropertyTreeBuilder` creates or refreshes the nodes that this object owns. New nodes are created only when CSS demands them (e.g. `transform`, `clip-path`, `opacity < 1`, `overflow: scroll`).
3. **FragmentData population.** Each fragment receives an `ObjectPaintProperties` pointing at its newly resolved property tree nodes. Multi-column layouts produce multiple fragments per object[^paint-readme].
4. **Paint invalidation.** `PaintInvalidator` compares current vs. cached visual state and marks any stale `DisplayItemClient`[^paint-readme].

### Dirty bits

Three flags on `LayoutObject` control how much of the tree the walk has to touch[^paint-readme]:

| Flag                                 | Scope              | Meaning                                |
| ------------------------------------ | ------------------ | -------------------------------------- |
| `NeedsPaintPropertyUpdate`           | Single node        | This node's properties changed         |
| `SubtreeNeedsPaintPropertyUpdate`    | Whole subtree      | Force-update all descendants           |
| `DescendantNeedsPaintPropertyUpdate` | Bookkeeping        | Some descendant somewhere needs update |

When one deeply nested element needs an update, Prepaint follows the marked path from the root down to it and leaves the other branches alone. Topology-changing updates are more expensive: when a transform is **added or removed**, Prepaint sets `SubtreeNeedsPaintPropertyUpdate`, walks every descendant, and reparents their transform tuple to the new node[^paint-readme]. The same is true for any property that introduces or removes a property-tree node — opacity crossing 1.0, `overflow` changing to/from `visible`, `clip-path` toggling, etc. This is exactly what `contain: paint` mitigates (next subsection).

### Isolation boundaries

`contain: paint` establishes an **isolation boundary** in all three of the transform/clip/effect trees by inserting alias nodes that act as descendant roots[^paint-readme]. Nodes inside can reference nothing higher than those alias nodes, so an ordinary forced subtree update from above stops there. That keeps large widget subtrees out of most changes elsewhere in the document. It is not absolute: Blink distinguishes update reasons that the boundary blocks from those that pierce it.

The example below (adapted from the Blink paint README[^paint-readme]) walks a tree where element 3 gets a new `transform` and element 5 carries `contain: paint`:

```mermaid
%% Diagram: Dirty-bit propagation and isolation boundary in PrePaintTreeWalk
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    R["1. Root LayoutObject<br/>visited (descendant dirty)"]
    R --> N2["2. LayoutObject<br/>visited, no update"]
    R --> N3["3. LayoutObject<br/>NeedsPaintPropertyUpdate<br/>(transform added)"]
    N2 --> N4["4. LayoutObject<br/>skipped"]
    N3 --> N5["5. LayoutObject<br/>contain: paint<br/>isolation boundary"]
    N3 --> N6["6. LayoutObject<br/>reparents transform"]
    N5 --> N7["7. LayoutObject<br/>SKIPPED<br/>(behind isolation)"]
    N5 --> N8["8. LayoutObject<br/>SKIPPED<br/>(behind isolation)"]

    style N4 stroke-dasharray: 4 4
    style N7 stroke-dasharray: 4 4
    style N8 stroke-dasharray: 4 4
```

*Element 3 gains a transform: the forced update reaches its descendants but stops at the `contain: paint` boundary on element 5.*

### Quick update path

For a small but very common class of style changes — pure `transform` or `opacity` mutations with no layout consequences — Prepaint skips the full property tree builder entirely. During `PaintLayer::StyleDidChange`, qualifying changes are added to a pending list; later, in `PrePaintTreeWalk::WalkTree`, those updates are applied directly to the existing nodes without re-running the builder[^paint-readme].

```mermaid
%% Diagram: Quick update path decision flow for transform/opacity changes
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Start(["Style change detected<br/>in PaintLayer::StyleDidChange"])
    Start --> Q1{"Affects only<br/>transform or opacity?"}
    Q1 -- no --> Full["Full PrePaintTreeWalk<br/>rebuild property trees<br/>+ paint invalidation"]
    Q1 -- yes --> Q2{"Causes layout?<br/>(width / left / etc.)"}
    Q2 -- yes --> Full
    Q2 -- no --> Pending["Add to pending updates list"]
    Pending --> Walk["PrePaintTreeWalk::WalkTree<br/>applies pending updates<br/>without full traversal"]
    Walk --> Done(["Compositor receives<br/>updated property tree node"])
    Full --> Done
```

*Transform-only and opacity-only changes that do not touch layout go through the pending list; everything else takes the full walk.*

The shortcut is one half of why CSS animations on `transform` and `opacity` are smooth even on a busy main thread; the other half is that those same two properties are exactly the ones the compositor can mutate on its own thread (covered below).

## Paint invalidation

The second output of Prepaint is the set of dirty display item clients that the [Paint](crp-paint.md) stage will re-record. `PaintInvalidator` compares, for each visited `LayoutObject`, the current vs. cached versions of[^paint-readme]:

- computed style,
- geometry (paint offset, visual rect),
- property tree state.

Where they differ, the corresponding `DisplayItemClient` is marked dirty. Paint only re-records dirty items; everything else is reused from the `PaintController`'s cache.

Re-recording is decided per `DisplayItemClient`: the `PaintController` re-records the items of invalidated clients and reuses the rest. The two-level, chunk-then-item scheme in Blink is *raster* invalidation, a later step at the end of painting that works out which pixels to re-rasterize[^platform-paint]:

1. **Paint chunk level.** New and old chunks are matched by id. A chunk that appears, disappears, moves backward in order, or changes paint properties has its bounds fully invalidated (a clip-only change is invalidated incrementally).
2. **Display item level.** When a chunk matches in order and its properties are unchanged, individual display items are compared so background-only or text-only changes invalidate just the affected area.

A practical illustration: changing only an element's `background-color` re-records and re-rasterizes just what that client painted. Changing only its `transform` updates a property tree node; the cached display items themselves can be reused (the content simply moves under the new transform).

```mermaid
%% Diagram: re-recording is per display item client; raster invalidation is chunk then item
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Start(["PaintInvalidator visits LayoutObject"])
    Start --> Q1{"Would this client's<br/>display items differ?"}
    Q1 -- yes --> Item["Mark<br/>DisplayItemClient dirty"]
    Q1 -- no --> Reuse["Reuse from PaintController cache"]

    Item --> Paint["Paint stage re-records<br/>that client's display items"]
    Reuse --> Skip["Paint stage skips re-record;<br/>cached display items reused"]

    Paint --> Raster{"Raster invalidation:<br/>chunk appeared, moved or<br/>changed properties?"}
    Skip --> Raster
    Raster -- yes --> Chunk["Invalidate chunk bounds"]
    Raster -- no --> Items["Compare display items<br/>within the chunk"]
```

*Paint invalidation picks the clients to re-record; raster invalidation then picks the pixels to redraw.*

## Compositor-driven animations: bypassing the main thread

The architectural payoff of property trees is that animations affecting only `transform` or `opacity` can run **entirely on the compositor thread**, skipping layout, prepaint, and paint per frame[^web-animations]. The compositor's `AnimationHost` produces output values from `AnimationCurve`s and writes them directly into property tree nodes; the new transform/opacity is applied at draw time[^how-cc].

Why only `transform` and `opacity`? Because changing their values affects neither layout geometry nor paint order. Anything else (`width`, `left`, `top`, `margin`, …) requires re-running layout — and therefore the full main-thread pipeline — every frame.

```css
/* Compositor-driven: stays smooth even when the main thread is blocked */
.smooth {
  animation: slide 1s;
}
@keyframes slide {
  to {
    transform: translateX(100px);
  }
}

/* Main-thread animation: janks whenever the main thread is busy */
.janky {
  position: relative;
  animation: slide-left 1s;
}
@keyframes slide-left {
  to {
    left: 100px;
  }
}
```

> [!TIP]
> The same restriction applies to scrolling. Off-main-thread scrolling works because the scroll tree gives the compositor everything it needs (scroll bounds, chaining, overflow direction) to update the scroller's transform node without consulting the main thread. The moment a page registers a non-passive `wheel`/`touchmove` handler, the compositor must wait for the main thread before scrolling — which reintroduces jank.

## Edge cases worth internalising

### `will-change` is not free

`will-change: transform` (or any other compositor-promoting property) tells the engine to allocate a separate composited layer up-front, including texture memory and bookkeeping. Applying it to many elements costs memory and compositing work, and under memory pressure can show up as checkerboarding (blank tiles during scroll)[^will-change].

```css
/* Memory explosion — promotes every list item to its own layer */
.list-item {
  will-change: transform;
}

/* Promote only while actually animating */
.list-item.animating {
  will-change: transform;
}
```

The general rule: add `will-change` immediately before an animation begins, remove it as soon as the animation ends.

### `contain: paint` confines `position: fixed`

`contain: paint` clips painted content to the box and prevents `position: fixed` descendants from escaping[^containing-block]:

```css
.container {
  contain: paint;
}

.tooltip {
  position: fixed; /* still positioned relative to .container */
}
```

This is exactly the isolation-boundary behaviour described earlier — useful for widget isolation, surprising for "why won't my modal escape?".

### `filter: blur(0)` still has side effects

A no-op `filter` value still creates a stacking context, a containing block and an effect-tree node. As a "force GPU" trick, `filter: blur(0)` does not reliably promote anything, but it does change how fixed and absolute descendants are positioned[^containing-block].

## Performance debugging

In Chrome DevTools' Performance panel, Prepaint shows up as **Pre-paint**. What to look for:

- **Long pre-paint slices**, usually a deep dirty subtree, often caused by mutating a high-up element's `transform` or by toggling `contain` on/off.
- **Pre-paint on every frame**, typically a `requestAnimationFrame` callback writing layout-affecting properties.

Practical levers:

- Apply `contain: layout paint` (or `contain: strict` / `content`) on widget roots. It both bounds dirty-bit propagation and creates an isolation boundary[^paint-readme].
- Avoid layout-triggering animation properties (`width`, `height`, `top`, `left`, `margin`). Use `transform: translate()` and `opacity` instead.
- Use the **Layers** panel in DevTools to inspect composited layers and their reasons; excessive layers usually means too aggressive `will-change` use.

## Practical takeaways

- Prepaint is the bridge from layout geometry to paint and compositing. It is structural (build property trees) and bookkeeping (compute paint invalidation) at the same time, in one walk.
- The four trees exist because scrolling and visual effects have different containment rules. Knowing which property goes in which tree predicts which compositor optimisations apply.
- The dirty-bit system plus isolation boundaries is what keeps Prepaint cheap on real-world pages. `contain: paint` is your strongest lever for isolating widget subtrees.
- The quick-update path makes `transform` and `opacity` the only animation properties that consistently stay on the compositor thread. Design animations around that.
- Off-main-thread scrolling is a property of the scroll tree, not magic. Non-passive wheel/touch handlers throw it away.

## Next in the series

- [Critical Rendering Path: Paint](crp-paint.md): display-item recording and paint chunks, which consume Prepaint's outputs.
- [Critical Rendering Path: Compositing](crp-composit.md): how `cc` mutates the property trees off the main thread to scroll and animate.

## References

[^paint-readme]: Blink rendering team. [`third_party/blink/renderer/core/paint/README.md`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/paint/README.md). The authoritative source on PrePaintTreeWalk, paint property trees, isolation boundaries, the dirty-bit system, and the quick-update path.
[^platform-paint]: Blink rendering team. [`third_party/blink/renderer/platform/graphics/paint/README.md`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/graphics/paint/README.md). Paint property tree nodes and the two levels of raster invalidation.
[^renderingng-data]: Chris Harrelson and Stefan Zager. [Key data structures in RenderingNG](https://developer.chrome.com/docs/chromium/renderingng-data-structures). Chrome for Developers. Defines the four property trees, the PropertyTreeState 4-tuple, the scope of each tree, and why scrolling uses a separate tree from visual effects.
[^slimming-paint]: Chromium project. [Slimming Paint (a.k.a. Redesigning Painting and Compositing)](https://www.chromium.org/blink/slimming-paint/). The phase table (V1 → CompositeAfterPaint), the 22,000-line code reduction, and the −1.3% CPU / +3.5% scroll-update / +2.2% input-delay numbers come from this page.
[^containing-block]: MDN Web Docs. [Layout and the containing block](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Display/Containing_block). Lists every property that establishes a containing block for fixed and absolute descendants — including `transform`, `perspective`, `filter`, `backdrop-filter`, `contain`, `content-visibility: auto`, and qualifying `will-change` values. Note that `opacity` is **not** on this list.
[^css-overflow-3]: W3C. [CSS Overflow Module Level 3 — `overflow`](https://www.w3.org/TR/css-overflow-3/#overflow-control). Specifies the difference between `overflow: hidden` and `overflow: clip`, including BFC establishment and programmatic-scroll behaviour.
[^filter-effects]: W3C. [Filter Effects Module Level 1 — Compositing model](https://www.w3.org/TR/filter-effects-1/). Defines the rendering order: filter, then clipping, then masking, then opacity.
[^web-animations]: web.dev. [Animations and performance](https://web.dev/articles/animations-and-performance). Why `transform` and `opacity` are the compositor-friendly animation properties.
[^how-cc]: Chromium project. [How `cc` Works](https://chromium.googlesource.com/chromium/src/+/HEAD/docs/how_cc_works.md). Compositor architecture, including how property trees flow from Blink to `cc` and how the `AnimationHost` mutates them.
[^will-change]: MDN Web Docs. [`will-change`](https://developer.mozilla.org/en-US/docs/Web/CSS/will-change). Memory and compositing trade-offs of advance compositor promotion.