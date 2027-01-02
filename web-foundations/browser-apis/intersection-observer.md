---
title: "Intersection Observer API: visibility without scroll listeners"
description: "How Intersection Observer defers visibility work to the browser, what root, rootMargin, scrollMargin, and thresholds actually mean, when callbacks fire in the rendering pipeline, the cross-origin and V2 (trackVisibility) caveats, and when to reach for a different API instead."
date: 2026-03-20
lastVerified: 2027-01-02
tags: ["web-platform", "web-apis", dom, javascript, performance]
---
# Intersection Observer API: visibility without scroll listeners

Before [Intersection Observer](https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API), "is this element on screen?" usually meant subscribing to `scroll` (or `resize`) and calling geometry APIs such as [`getBoundingClientRect()`](https://developer.mozilla.org/en-US/docs/Web/API/Element/getBoundingClientRect) on the hot path. That pattern couples your logic to high-frequency input, forces synchronous style and layout work, and is easy to get wrong with nested scroll containers, dynamic layout, transforms, or composited overflow. The W3C [Intersection Observer specification](https://www.w3.org/TR/intersection-observer/) was added precisely to retire that pattern.

Intersection Observer inverts the relationship: you register interest, the user agent tracks how a **target** intersects a **root intersection rectangle** derived from a **root**, **rootMargin**, and **scrollMargin**, and the browser delivers [`IntersectionObserverEntry`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserverEntry) objects when the intersection **crosses** a configured **threshold**. The processing model is part of the HTML event loop's [update the rendering](https://html.spec.whatwg.org/multipage/webappapis.html#update-the-rendering) step.

This article is a practitioner's reference: option semantics, callback timing, the entry shape, cross-origin and V2 caveats, sharp edges, cleanup, and the cases where a different API is the better tool. It assumes you know the rendering pipeline at the level of "style → layout → paint → composite" and have used `MutationObserver`, `ResizeObserver`, or one of their kin.

## Mental model: from scroll math to async notifications

The browser repeatedly answers a single geometry question — "how much of `target` lies inside the root's effective clip, possibly inflated by margins?" — and only invokes your callback when the answer **crosses** a configured threshold or the `isIntersecting` flag flips. That keeps visibility-driven work out of scroll handlers and lets the user agent batch and coalesce updates with the rest of its rendering work.

Three pieces of state govern every notification:

- **The root intersection rectangle** — the rectangle the target is intersected against, derived from the explicit `root` element (its padding area when it has a content clip, otherwise its bounding client rect) or the top-level document's viewport for the implicit root, then expanded by `rootMargin`.
- **The intersection rectangle** — the target's `getBoundingClientRect()`, walked up the [containing block chain](https://drafts.csswg.org/css-display/#containing-block-chain), clipped by every ancestor's overflow and `clip-path`, and finally intersected with the root intersection rectangle.
- **The threshold index** — the index of the first configured threshold strictly greater than the current `intersectionRatio` (`intersectionRect.area / boundingClientRect.area`), or the list length when the ratio meets or exceeds the last threshold. A notification fires when this index changes, **or** when `isIntersecting` flips while the index stays put.

That last point is subtler than it looks. The default `threshold = [0]` collapses to two effective states because `0 >= 0` is true: once observed, `thresholdIndex` is always `1` (length of the list), and changes to it can never themselves drive a notification. Under the default, every notification after the first comes from an `isIntersecting` transition. Both signals are spec-defined in the [update intersection observations algorithm](https://w3c.github.io/IntersectionObserver/#update-intersection-observations-algo); see also the threshold-transition diagram further down.

```mermaid
%% Diagram: Intersection Computation
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
  root["root<br/>(viewport or Element)<br/>+ rootMargin"]
  target["target<br/>getBoundingClientRect()"]

  rir["Root intersection rect"]
  walk["Walk containing-block;<br/>clip by overflow / clip-path;<br/>+ scrollMargin per scrollport"]
  inter["Intersect"]
  ratio["intersectionRatio"]
  idx["thresholdIndex"]
  cmp{"thresholdIndex or<br/>isIntersecting changed?"}
  queue["Queue<br/>IntersectionObserverEntry"]
  skip["No notification"]

  root --> rir
  target --> walk
  rir --> inter
  walk --> inter
  inter --> ratio
  ratio --> idx
  idx --> cmp
  cmp -->|"yes"| queue
  cmp -->|"no"| skip
```

*How the user agent turns root, rootMargin, scrollMargin, and target geometry into a queued IntersectionObserverEntry.*

## Lifecycle: observe, deliver, unobserve

The observer object itself is cheap; the ongoing cost is whatever work you do when notifications arrive. A typical lifecycle registers targets, reacts to entries, then narrows or tears down observation when the DOM or the route changes. Per the spec's [`IntersectionObserver` lifetime](https://w3c.github.io/IntersectionObserver/#lifetime) rule, an observer stays alive while either it has script references **or** it has at least one observation target — calling `disconnect()` while you still hold a reference does not free it.

```mermaid
%% Diagram: Observer Lifecycle
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
  N["new IntersectionObserver(callback, options)"] --> O["observe(target)"]
  O --> U["Async intersection updates"]
  U --> C["callback(entries)"]
  C --> M{"Continue?"}
  M -->|"keep observing"| U
  M -->|"one target done"| X["unobserve(target)"]
  X --> U
  M -->|"teardown"| D["disconnect()"]
```

*Observer lifecycle: cheap to create, cheap to keep observing; the cost lives in the callback you supply.*

## Configuration: `root`, `rootMargin`, `scrollMargin`, `threshold`

These four options define **what** you are intersecting against and **when** you want to hear about it. They are passed to the [`IntersectionObserver()` constructor](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/IntersectionObserver) and are immutable for the life of the observer. They belong to the constructor, not to `observe()`: if two targets need different settings, create two observers.

### `root`

- `root: null` (default) uses the [implicit root](https://w3c.github.io/IntersectionObserver/#intersection-observer-interface): the top-level browsing context's document, with the viewport as the root intersection rectangle. This matches lazy-loading, viewport "in view" analytics, and most one-shot patterns.
- `root: element` uses an explicit root. The target must be a descendant of the root in the [containing block chain](https://drafts.csswg.org/css-display/#containing-block-chain). The rectangle is the root's padding area when the root has a content clip (i.e. CSS `overflow` clipping its children), otherwise the root's bounding client rect.

> [!IMPORTANT]
> An "explicit root" only behaves intuitively when it is actually the element that clips the target's scrolling. If your target lives in a portaled subtree (dialog, popover, [Shadow DOM](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_shadow_DOM) host that does not clip), or under an ancestor with `overflow: visible` between target and root, the target may never appear to enter or leave the root in a way you expect. Use the implicit root unless you have a real scrollable ancestor to point at.

### `rootMargin`

`rootMargin` grows or shrinks the root intersection rectangle before the intersection is computed. Syntax mirrors the CSS [`margin`](https://drafts.csswg.org/css-box-4/#propdef-margin) shorthand (`"200px 0px"`, `"10px 20px 10px 20px"`); only `px` and `%` units are accepted, and percentages resolve against the **width** of the undilated rectangle, per the [`rootMargin` definition](https://w3c.github.io/IntersectionObserver/#dom-intersectionobserver-rootmargin). A malformed string throws `SyntaxError` from the constructor, per the [initialize-a-new-IntersectionObserver](https://w3c.github.io/IntersectionObserver/#initialize-new-intersection-observer) algorithm.

Typical uses:

- **Prefetch / lazy media** — trigger before the element enters the visible region so network and decode work can overlap scrolling (`rootMargin: "300px 0px"`).
- **Tighter or looser "in view"** for analytics — treat "almost visible" as visible without rewriting the geometry code.

A large positive `rootMargin` is not free: more elements stay considered intersecting at once, and notification churn rises with the number of thresholds you have configured.

### `scrollMargin`

`scrollMargin` was added to the spec to fix a real ergonomics gap with `rootMargin`. It expands or shrinks the [scrollport](https://www.w3.org/TR/css-overflow-3/#scrollport) of every nested scroll container on the path between the target and the intersection root, so a single observer rooted on (say) the viewport can prefetch items that are still off-screen inside an inner carousel or virtualized list. The spec text is in the [`scrollMargin` definition](https://w3c.github.io/IntersectionObserver/#dom-intersectionobserver-scrollmargin); MDN documents the surface in [`IntersectionObserver.scrollMargin`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/scrollMargin).

> [!NOTE]
> Per the MDN [browser-compat table](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/scrollMargin), `scrollMargin` shipped in Chromium 120 (December 2023), Firefox 141, and Safari 26.0. It reached Baseline (Newly available) in September 2025 once Safari 26.0 landed. Until you can drop pre-Safari-26 traffic, feature-detect with `"scrollMargin" in IntersectionObserver.prototype` and fall back to per-container observers.

### `threshold`

`threshold` is a single ratio or a list of ratios in `[0.0, 1.0]`. The user agent computes [`intersectionRatio`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserverEntry/intersectionRatio) for each target and queues a notification when the **threshold index** changes (or `isIntersecting` flips). Out-of-range values throw `RangeError` from the constructor.

Common shapes:

| Threshold value | When the callback fires | Use case |
| :--- | :--- | :--- |
| `0` (default) | When any pixel intersection toggles between "none" and "some" | Lazy-load triggers, in-view analytics |
| `1` | When the target is fully inside the root intersection rectangle | "Read 100% of the article" tracking, autoplay-when-fully-visible |
| `[0, 0.25, 0.5, 0.75, 1]` | At each quartile crossing | Progress indicators, scroll-driven UI |
| `Array.from({length: 101}, (_, i) => i/100)` | Every percentage point | Debug visualization; expensive — avoid in production |

For degenerate targets (`width === 0` or `height === 0`), the spec defines `intersectionRatio` as `1` when `isIntersecting` is true and `0` otherwise — so a zero-area target still produces sensible flags but its ratio carries no useful gradient. Read [`isIntersecting`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserverEntry/isIntersecting) directly when you only care about overlap, not coverage.

```mermaid
%% Diagram: thresholdIndex state transitions for threshold = [0, 0.5, 1.0]
%% Type: stateDiagram-v2
stateDiagram-v2
  state "Unobserved (index = -1, isIntersecting = false)" as Init
  state "index = 1, isIntersecting = false (ratio = 0)" as I1_Out
  state "index = 1, isIntersecting = true (0 <= ratio < 0.5)" as I1_In
  state "index = 2, isIntersecting = true (0.5 <= ratio < 1.0)" as I2
  state "index = 3, isIntersecting = true (ratio = 1.0)" as I3

  [*] --> Init
  Init --> I1_Out: first observation off-screen
  Init --> I1_In: first observation intersecting
  I1_Out --> I1_In: isIntersecting flips true
  I1_In --> I1_Out: isIntersecting flips false
  I1_In --> I2: ratio >= 0.5
  I2 --> I1_In: ratio < 0.5
  I2 --> I3: ratio = 1.0
  I3 --> I2: ratio < 1.0

  note right of I1_Out
    Default threshold = [0] collapses to
    two effective states (I1_Out <-> I1_In)
    because thresholdIndex stays 1.
  end note
```

*How `thresholdIndex` evolves for `threshold = [0, 0.5, 1.0]` as `intersectionRatio` crosses configured thresholds; notifications fire on every state change, or when `isIntersecting` flips at the same index (with the default `[0]` collapsing to two effective states).*

> [!NOTE]
> The spec also treats an **edge-adjacent** intersection (zero-area overlap, target touching the root rectangle from outside) as `isIntersecting === true`. That distinguishes a true "entered the root" transition from a target that has zero area for unrelated reasons. See the [update-intersection-observations](https://w3c.github.io/IntersectionObserver/#update-intersection-observations-algo) algorithm step that sets `isIntersecting`.

## The `IntersectionObserverEntry` shape

Every callback receives a sequence of entries. Each entry is a snapshot from the rendering update that produced it, not a continuous signal. The full IDL is on [MDN](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserverEntry):

| Field | Type | Meaning |
| :--- | :--- | :--- |
| `time` | `DOMHighResTimeStamp` | When the observation was recorded, relative to the observer's time origin. Use this — not `performance.now()` inside the callback — when ordering across coalesced batches. |
| `target` | `Element` | The element whose intersection changed. |
| `boundingClientRect` | `DOMRectReadOnly` | The target's bounding client rect at observation time (post-transform). Read this instead of calling `getBoundingClientRect()` again in the callback to avoid forcing a synchronous layout. |
| `intersectionRect` | `DOMRectReadOnly` | The portion of `boundingClientRect` actually inside the root intersection rectangle, after walking and clipping by ancestors. |
| `intersectionRatio` | `double` | `intersectionRect.area / boundingClientRect.area`, or `1`/`0` for zero-area targets per the rules above. |
| `isIntersecting` | `boolean` | True when the target intersects (or is edge-adjacent to) the root. |
| `rootBounds` | `DOMRectReadOnly?` | The root intersection rectangle. **`null` when the target is cross-origin-domain with the root** — the spec hides it to prevent probing the host's viewport geometry. |
| `isVisible` | `boolean` | The V2 addition. Only meaningful with `trackVisibility: true` (see below). |

> [!TIP]
> Read all geometry from the entry, never re-query layout in the callback. Calling `target.getBoundingClientRect()` inside the callback can force a style + layout flush mid-frame, which defeats the purpose of getting off the scroll handler.

## Callback delivery: timing, batching, ordering

The callback receives an **array** of entries, not one. In a single invocation you may see several targets, and even several entries for one target if more than one rendering update happened before the task ran. Crossing several thresholds within one update still produces one entry. Handle the whole array, in order.

The algorithm is wired into the HTML event loop: the [Run the Update Intersection Observations Steps](https://w3c.github.io/IntersectionObserver/#update-intersection-observations-algo) algorithm executes as a substep of the **Update the rendering** step, after `requestAnimationFrame` callbacks and after style + layout. That step queues entries onto the observer's internal `[[QueuedEntries]]` slot and, the first time per document per turn, queues a single task on a dedicated [IntersectionObserver task source](https://w3c.github.io/IntersectionObserver/#queue-an-intersection-observer-task) — guarded by the document's `IntersectionObserverTaskQueued` flag, which is the spec's own coalescing mechanism. The actual callback runs when that task is later picked up by the event loop.

```mermaid
%% Diagram: IntersectionObserver callback in the rendering pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
  raf["requestAnimationFrame"] --> layout["Style + layout"]
  layout --> uio["Update intersection<br/>observations"]
  uio --> dec{"changed?"}
  dec -->|"no"| paint["Paint frame"]
  dec -->|"yes"| q["Append entry;<br/>queue task<br/>(coalesced per doc)"]
  q --> paint
  paint --> notify["Later turn:<br/>drain queue;<br/>run callbacks"]
```

*Where the spec puts intersection computation and callback dispatch in the HTML event loop.*

Practical implications:

- **Callbacks are eventually consistent with scrolling and DOM mutations.** They reflect a snapshot from the most recent rendering update, not the current synchronous state of the world. Treat them as a "this changed since last time" signal, not a poll.
- **One callback per observer per task.** All entries queued during the rendering update are delivered together; `[[QueuedEntries]]` is drained in one shot. The plural shape of `entries` is a direct consequence.
- **The first observation always fires.** The spec initializes `previousThresholdIndex = -1` and `previousIsIntersecting = false` for a freshly observed target, so the very next update queues an entry — even if the target is off-screen. That's why one-shot lazy loaders work cleanly. The [pending initial observation](https://w3c.github.io/IntersectionObserver/#pending-initial-observation) rule additionally prevents the user agent from skipping the rendering update before the initial observation has happened.
- **`takeRecords()` drains synchronously.** When you need to observe-then-cleanup atomically (route change, server-render serialization, tests), call [`takeRecords()`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/takeRecords) to pull and clear `[[QueuedEntries]]` without waiting for the task to fire.
- **The callback runs on the main thread**, per the `[Exposed=Window]` IDL on the interface. Defer heavy work (`requestIdleCallback`, a `MessageChannel` post, splitting across frames) when you observe many nodes.

## Cross-origin iframes and privacy

The implicit root spans the [list of descendant browsing contexts](https://w3c.github.io/IntersectionObserver/#intersection-observer-interface) of the top-level browsing context, so an observer's targets can live in nested iframes. In practice you can only `observe()` an element you can reach via the DOM — same-origin iframes from a parent script, or an iframe's own document from a script running inside it. When the target is **cross-origin-domain** with the intersection root (the typical case for a script running inside a third-party iframe whose root is the host viewport), the spec carefully constrains what the entry can carry, per the [Privacy and Security](https://w3c.github.io/IntersectionObserver/#privacy) section:

- **`rootMargin` and `scrollMargin` are ignored** when the target is cross-origin-domain with the root.
- **`rootBounds` is `null`** in entries for cross-origin-domain targets, hiding the root rectangle from script that doesn't already have access to the host's geometry.
- Coordinate systems can differ between `boundingClientRect` and `rootBounds` when target and root live in different browsing contexts — pre-compute relative positions in the root's frame if you need to cross-reference.

In practice this matters for third-party widgets (ads, embeds, share buttons): code inside a cross-origin iframe that observes against the viewport gets no margins and no `rootBounds`. The host page cannot reach into the iframe either, though it can observe the `<iframe>` element itself and tell the frame with `postMessage`.

## Intersection Observer V2: `trackVisibility`

V1 answers "is this rect inside that rect?" — purely a geometry question. It cannot tell you whether the target is *actually visible to the user*, because nothing in V1 considers occlusion (a sibling element painted on top), opacity, CSS filters, or transforms that flatten a target. That gap matters for ad viewability and clickjacking detection, which is why V2 exists.

V2 is now part of the [main specification](https://w3c.github.io/IntersectionObserver/) and adds two constructor options and one entry field:

- `trackVisibility: true` — the observer additionally runs an **occlusion + effects** check before reporting an entry as visible.
- `delay: number` — minimum milliseconds between observations of the same target. With `trackVisibility`, the floor is 100. The specification raises smaller values to 100; Chromium instead throws `NotSupportedError`, so pass at least 100.
- `entry.isVisible: boolean` — true only when the browser can guarantee the target is unoccluded and unaltered. False positives are not allowed, so expect conservative answers: a barely visible filter or transparency is enough to get `false`.

```mermaid
%% Diagram: IntersectionObserver V1 vs V2 callback gating
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
  start["Rendering update"] --> d{"at least delay ms since<br/>last check of this target?"}
  d -->|"no"| skip["Skip target"]
  d -->|"yes"| geo["Compute intersection"]
  geo --> v{"trackVisibility?"}
  v -->|"yes"| check["Check opacity, filters,<br/>transforms, occlusion"]
  v -->|"no (V1)"| cmp
  check --> cmp{"thresholdIndex, isIntersecting<br/>or isVisible changed?"}
  cmp -->|"yes"| q["Queue entry"]
  cmp -->|"no"| none["No notification"]
```

*V1 reports geometry only. V2 adds a visibility check whose result can trigger a notification on its own, and a throttle to keep the cost down.*

> [!CAUTION]
> Visibility is expensive to compute. Per [web.dev's V2 article](https://web.dev/articles/intersectionobserver-v2) and the [caniuse table](https://caniuse.com/intersectionobserver-v2), only Chromium engines implement it; Firefox and Safari do not. Feature-detect with `"isVisible" in IntersectionObserverEntry.prototype` and decide what absence means for you: for a lazy loader, trust the intersection result; for anti-clickjacking, do not.

## Patterns that hold up in production

### Lazy-loaded images or iframes

Observe `img`/`iframe` nodes, swap `src` when `isIntersecting` is true, then [`unobserve`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/unobserve) so completed targets stop being scored on every update.

```js title="lazy-images.js"
const io = new IntersectionObserver(
  (entries, obs) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue
      const el = entry.target
      if (el instanceof HTMLImageElement && el.dataset.src) {
        el.src = el.dataset.src
        delete el.dataset.src
      }
      obs.unobserve(el)
    }
  },
  { rootMargin: "300px 0px", threshold: 0 },
)

for (const img of document.querySelectorAll("img[data-src]")) io.observe(img)
```

For most plain-`<img>` lazy loading you should reach for the native [`loading="lazy"` attribute](https://html.spec.whatwg.org/multipage/urls-and-fetching.html#lazy-loading-attributes) first; the observer pattern earns its keep when you need a `rootMargin` longer than the browser's heuristic, or when the resource isn't an `<img>`/`<iframe>`.

### Sentinel elements for sticky UI

Place a **zero-height** sentinel just past the point a sticky header should change state and observe it against the implicit root. Toggling a class when the sentinel leaves the root intersection rectangle avoids reading scroll position directly and pairs naturally with `root: null`.

```js title="sticky-sentinel.js"
const sentinel = document.querySelector("[data-sticky-sentinel]")
const header = document.querySelector("header")

const io = new IntersectionObserver(
  ([entry]) => header.classList.toggle("is-stuck", !entry.isIntersecting),
  { threshold: 0 },
)
io.observe(sentinel)
```

### Container-scoped infinite scroll

Use a non-null `root` set to the scrolling list container, a `rootMargin` at the bottom to prefetch the next page, and a `threshold` near `0` so you trigger as soon as the sentinel row barely enters the scrollable region.

```js title="infinite-scroll.js"
const list = document.querySelector("#feed")
const sentinel = document.querySelector("#feed-end")

let loading = false

const io = new IntersectionObserver(
  async ([entry], obs) => {
    if (!entry.isIntersecting || loading) return
    loading = true
    try {
      append(list, await loadNextPage())
      // Re-observing forces a fresh entry, in case the sentinel is still in range
      obs.unobserve(sentinel)
      obs.observe(sentinel)
    } finally {
      loading = false
    }
  },
  { root: list, rootMargin: "0px 0px 800px 0px", threshold: 0 },
)
io.observe(sentinel)
```

The re-observe line matters. Notifications fire on **changes**, so if a short page leaves the sentinel inside the margin, nothing changes and the feed quietly stops.

If your list is virtualized inside another scrollable region (modal, side panel), consider a single observer rooted at the viewport with a `scrollMargin`, which applies to each nested scroll container on the way, instead of one observer per scroll layer.

## Gotchas and failure modes

- **Wrong `root` for the DOM structure.** If the root is not the element that actually clips scrolling, intersection state may not change when you visually expect it to. Validate against real markup, especially with portaled UI (dialogs, shadow DOM hosts, popovers) where "what scrolls" is non-obvious.
- **Transforms and visual effects.** The spec computes intersection from `getBoundingClientRect()`, which per [CSSOM View](https://drafts.csswg.org/cssom-view/#dom-element-getboundingclientrect) reflects post-transform layout. Translations, scales, and 3D transforms therefore *do* affect intersection, but opacity, blur filters, and `clip-path` on the **target** do **not** — V1 sees through them. Use V2 with `trackVisibility` (where supported) when that gap matters.
- **`display: none` and detached targets.** A target that is hidden this way or removed from the document stops intersecting, and you can receive an entry with `isIntersecting: false` for it. The observation stays registered, so reused nodes report again without another `observe()`.
- **Many thresholds × many targets.** Notification cost scales with both. Prefer the smallest threshold list that answers your question, and `unobserve` aggressively.
- **Pinch zoom doesn't move the rectangle.** The spec leaves the root intersection rectangle at the unadjusted viewport size during pinch zoom (it acts like a magnifying glass, per the [interface note](https://w3c.github.io/IntersectionObserver/#intersection-observer-interface)). Don't try to derive zoom level from intersection geometry.
- **Pairing with scroll listeners.** If you also need exact scroll offsets, you usually want `scroll` + `requestAnimationFrame`, not Intersection Observer. Layering the two for the same feature often defeats the purpose.

## Cleanup

Long-lived SPAs should treat observers like any other subscription:

- [`unobserve(target)`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/unobserve) when a component unmounts or a one-shot action completes.
- [`disconnect()`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/disconnect) when tearing down a feature that registered many targets.
- [`takeRecords()`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/takeRecords) before disconnect when you need to react to anything queued but not yet delivered (most common in tests and SSR-hydration paths).

Holding references to large DOM subtrees through observer closures can keep them alive after `disconnect()` if your callback captures nodes unnecessarily — read from `entry.target` and avoid closing over component trees. Per the spec's [lifetime rule](https://w3c.github.io/IntersectionObserver/#lifetime), the observer itself is collectible only when both script references and observation targets are gone.

## When **not** to use Intersection Observer

Reach for a different tool when you need:

- **Per-frame or per-pixel coupling to scroll position** — parallax tied to exact offsets, custom scrollbar math, or scroll-linked animation. Use [scroll-driven animations](https://drafts.csswg.org/scroll-animations-1/) (CSS `animation-timeline: view()` / `scroll()`) where supported, or `scroll` + `requestAnimationFrame` otherwise.
- **Synchronous layout-dependent reads during user input** where you cannot tolerate a task delay; use `getBoundingClientRect()` directly inside the input handler and accept the layout cost.
- **Hit testing** semantics unrelated to a root rectangle — pointer paths, drag-and-drop hover targets — where [`elementFromPoint`](https://developer.mozilla.org/en-US/docs/Web/API/Document/elementFromPoint) or event geometry is clearer.
- **Skipping render of off-screen content as a CSS concern** — [`content-visibility: auto`](https://www.w3.org/TR/css-contain-2/#content-visibility) lets the user agent skip layout/paint of off-screen subtrees declaratively, which is often what people reach for Intersection Observer to do imperatively.

Intersection Observer is optimized for **coarse, transition-based** visibility signals; it is not a general replacement for the scroll event, nor a measurement primitive.

## Further reading

- [Intersection Observer, editor's draft](https://w3c.github.io/IntersectionObserver/) — the current text, including `trackVisibility`, `delay` and `isVisible`.
- [W3C Intersection Observer (TR)](https://www.w3.org/TR/intersection-observer/) — the published snapshot.
- [MDN — Intersection Observer API](https://developer.mozilla.org/en-US/docs/Web/API/Intersection_Observer_API) — readable reference; the [`scrollMargin`](https://developer.mozilla.org/en-US/docs/Web/API/IntersectionObserver/scrollMargin) page also has live examples.
- [web.dev — Trust is good, observation is better: Intersection Observer V2](https://web.dev/articles/intersectionobserver-v2) — Chrome team's V2 walkthrough with the click-fraud motivation.
- [CSS Containment Module Level 2 — `content-visibility`](https://www.w3.org/TR/css-contain-2/#content-visibility) — declarative alternative for skipping off-screen layout/paint.
- [W3C Intersection Observer GitHub repository](https://github.com/w3c/IntersectionObserver) — historical issues, the (pre-Baseline) reference polyfill, and active spec discussion.
