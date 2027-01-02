---
title: Virtualization and Windowing
description: "Render large lists efficiently by drawing only visible items — fixed-height, variable-height, and DOM recycling approaches, GPU-accelerated positioning, accessibility constraints, and the CSS content-visibility alternative that preserves find-in-page."
date: 2026-09-19
lastVerified: 2027-01-02
tags: [frontend, performance, rendering, react, accessibility, "system-design"]
---
# Virtualization and Windowing

Rendering thousands of non-trivial items naively builds a DOM tree large enough that style and layout alone can block the main thread for tens of milliseconds or more — far past the 16.7 ms frame budget at 60 fps[^rail]. Virtualization sidesteps that by rendering only the items currently in the viewport plus a small overscan buffer, keeping the DOM at `O(viewport)` regardless of total list length. The trade-off you accept in exchange: more code, scroll-position bookkeeping, and a cluster of accessibility, search, and anchor-link regressions you have to engineer around.

```mermaid
%% Diagram: DOM cost with vs without virtualization
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Without virtualization"
        direction TB
        A1[1,000 items] --> A2[1,000+ DOM nodes]
        A2 --> A3[Layout cost grows with the list]
        A3 --> A4[Long tasks and dropped frames]
    end

    subgraph "With virtualization"
        direction TB
        B1[1,000 items] --> B2[~30 DOM nodes]
        B2 --> B3[Layout cost stays roughly flat]
        B3 --> B4[Frames have room to finish]
    end
```

*Without virtualization, layout cost scales with the full list. With virtualization, both DOM size and layout cost stay flat as the list grows.*
## Mental model

Virtualization is a **viewport-centric rendering strategy**: compute which items fall inside the visible window, render only those plus an overscan buffer, and position them with GPU-accelerated transforms instead of layout-triggering properties. The core insight: users can only see one viewport at a time, so anything else is wasted layout, paint, and memory.

Three implementation shapes dominate, plus one CSS-only alternative:

1. **Fixed-height** — pure arithmetic positioning when every item is the same height. Simplest, fastest, rarely matches real content.
2. **Variable-height** — measure as you render, cache heights, estimate the unmeasured. Production standard for dynamic content.
3. **DOM recycling** — keep a fixed pool of nodes; reposition and rebind their content as the user scrolls. Eliminates allocation churn.
4. **CSS `content-visibility: auto`** — defer layout/paint for off-screen elements while keeping the full DOM. Preserves find-in-page and anchor links; trades virtualization's memory savings for a CSS-only implementation.

The constraints that shape all four:

- **Frame budget.** 16.67 ms per frame at 60 fps; the browser has its own per-frame overhead, so plan for your work to finish within about 10 ms[^web-rendering].
- **Cheap positioning.** Changing `transform` does not invalidate layout; changing `top` or `margin-top` does[^compositor-only][^lighthouse-noncomp].
- **Measurement APIs.** `ResizeObserver` for heights[^resize-observer-spec], `IntersectionObserver` for viewport entry[^intersection-observer].
- **Accessibility.** Screen readers see only what's in the DOM, so virtualized content needs ARIA scaffolding (`aria-setsize`, `aria-posinset`) and explicit focus management.

## When you actually need it

Rules of thumb, not benchmarks. Row complexity matters more than row count; for scale, Lighthouse already warns at about 800 DOM nodes in the body and errors at about 1,400[^dom-size].

| Item count | Without virtualization                   | With virtualization |
| ---------- | ---------------------------------------- | ------------------- |
| 50–100     | Acceptable on desktop, measure on mobile | Optional            |
| 500+       | Noticeable jank on scroll                | Recommended         |
| 1,000+     | Blocked frames, dropped scroll input     | Required            |
| 10,000+    | Unusable on mid-range hardware           | Only viable path    |

Two operational facts drive these thresholds:

- **Layout scales with DOM size.** Style recalc and layout walk the tree, so the cost grows with element count even when only a fraction is on screen.
- **Memory pressure on mobile.** Each DOM node carries a JS wrapper, computed style, and layout box. On low-end phones, tens of thousands of nodes can mean long GC pauses or a killed tab. Measure on your target devices.

The reader-facing requirements that constrain the implementation:

- Scroll must feel native — no jumps, no blank flashes.
- Arrow keys, click, and focus respond well under 100 ms[^rail].
- Scrollbar drag to arbitrary positions must produce the right items, not a misaligned approximation.
- Cmd/Ctrl+F should find content — and this is exactly what naive virtualization breaks.

## The four design paths

### Path 1 — Fixed-height virtualization

When every item shares the same height, positioning is pure arithmetic. No measurement, no cache, no estimation error.

```typescript title="fixed-height-virtualizer.ts" collapse={1-3,29-35}
import { useState, useCallback } from 'react';

interface FixedVirtualizerProps<T> {
  items: T[];
  itemHeight: number;
  containerHeight: number;
  overscan?: number;
  renderItem: (item: T, index: number) => React.ReactNode;
}

function FixedVirtualizer<T>({
  items,
  itemHeight,
  containerHeight,
  overscan = 3,
  renderItem,
}: FixedVirtualizerProps<T>) {
  const [scrollTop, setScrollTop] = useState(0);

  const startIndex = Math.max(0, Math.floor(scrollTop / itemHeight) - overscan);
  const endIndex = Math.min(
    items.length,
    Math.ceil((scrollTop + containerHeight) / itemHeight) + overscan
  );

  const visibleItems = items.slice(startIndex, endIndex);
  const offsetY = startIndex * itemHeight;
  const totalHeight = items.length * itemHeight;

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  return (
    <div style={{ height: containerHeight, overflow: 'auto' }} onScroll={handleScroll}>
      <div style={{ height: totalHeight, position: 'relative' }}>
        <div style={{ transform: `translateY(${offsetY}px)` }}>
          {visibleItems.map((item, i) => (
            <div key={startIndex + i} style={{ height: itemHeight }}>
              {renderItem(item, startIndex + i)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
```

The line to notice is `transform: translateY()`. Moving the window this way does not invalidate layout, whereas `top` or `margin-top` would[^compositor-only][^lighthouse-noncomp]. Newly mounted rows still need layout and paint, so keep rows cheap. Note that the rows are keyed by index: fine for a static list, wrong once items are inserted or reordered, where you want a stable item ID.

| Metric                    | Value                           |
| ------------------------- | ------------------------------- |
| DOM nodes                 | O(viewport) plus overscan       |
| Position lookup           | O(1)                            |
| Extra memory              | None                            |
| Implementation complexity | Low                             |

**Best for** log viewers, monospace text, simple data tables with uniform rows, and any list where uniform height is acceptable.

**Trade-offs**

- Simplest implementation; smallest bundle contribution.
- Pure-math positioning means consistent, predictable performance.
- Real content (images, variable text, expandable sections) almost never fits the fixed-height assumption.

### Path 2 — Variable-height virtualization

Items are measured as they mount via `ResizeObserver`; measurements feed a height cache; unmeasured items are positioned with an estimate. This is the production default for any feed-style content.

```typescript title="variable-height-virtualizer.tsx"
import { useState, useEffect, useMemo, useRef } from "react"

interface VariableVirtualizerProps<T> {
  items: T[]
  estimatedItemHeight: number
  containerHeight: number
  overscan?: number
  getKey: (item: T) => string
  renderItem: (item: T, index: number) => React.ReactNode
}

function VariableVirtualizer<T>({
  items,
  estimatedItemHeight,
  containerHeight,
  overscan = 3,
  getKey,
  renderItem,
}: VariableVirtualizerProps<T>) {
  const [scrollTop, setScrollTop] = useState(0)
  // Keyed by item ID, so inserts and reorders do not shuffle measurements
  const [heights, setHeights] = useState(() => new Map<string, number>())

  // offsets[i] is the top of item i; the last entry is the total height
  const offsets = useMemo(() => {
    const result = [0]
    for (const item of items) {
      result.push(result[result.length - 1] + (heights.get(getKey(item)) ?? estimatedItemHeight))
    }
    return result
  }, [items, heights, estimatedItemHeight, getKey])

  // Binary search: last item whose top is at or above y
  const indexAt = (y: number) => {
    let low = 0
    let high = items.length - 1
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (offsets[mid] <= y) low = mid
      else high = mid - 1
    }
    return low
  }

  const start = Math.max(0, indexAt(scrollTop) - overscan)
  const end = Math.min(items.length, indexAt(scrollTop + containerHeight) + 1 + overscan)

  // One observer for all rows; it delivers every resize in a single callback
  const observer = useRef<ResizeObserver | null>(null)
  const content = useRef<HTMLDivElement>(null)

  useEffect(() => {
    observer.current = new ResizeObserver((entries) => {
      setHeights((prev) => {
        let next = prev
        for (const entry of entries) {
          const el = entry.target as HTMLElement
          const key = el.dataset.key!
          const height = entry.borderBoxSize[0].blockSize // includes padding and border
          if (el.isConnected && next.get(key) !== height) {
            if (next === prev) next = new Map(prev)
            next.set(key, height)
          }
        }
        return next
      })
    })
    return () => observer.current?.disconnect()
  }, [])

  // Re-target the observer whenever the rendered window changes
  useEffect(() => {
    const ro = observer.current!
    for (const row of content.current!.children) ro.observe(row)
    return () => ro.disconnect()
  }, [start, end, items])

  return (
    <div
      style={{ height: containerHeight, overflow: "auto" }}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div style={{ height: offsets[items.length], position: "relative" }}>
        <div ref={content} style={{ transform: `translateY(${offsets[start]}px)` }}>
          {items.slice(start, end).map((item, i) => (
            <div key={getKey(item)} data-key={getKey(item)}>
              {renderItem(item, start + i)}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
```

Rebuilding the prefix sums is O(n) per measurement batch, which is fine for thousands of items. For much larger lists, keep the heights in a Fenwick (binary indexed) tree, which gives O(log n) updates and offset queries.

The loop the code implements (measure, cache, render, correct) is what makes variable height feel jumpy if you don't engineer it carefully:

```mermaid
%% Diagram: Variable-height measurement and correction flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant V as Virtualizer
    participant C as Cache
    participant D as DOM+RO

    U->>V: scroll (rAF)
    V->>C: lookup heights
    C-->>V: measured + est.
    V->>D: render window
    D-->>V: RO: actual heights
    V->>C: write measured
    V->>V: recompute total
    Note over V,D: Wrong est. → jump.<br/>Overscan + anchor mitigate.
```

*Each scroll batches through rAF; the virtualizer reads cached or estimated heights, renders the window, and writes corrected heights back as ResizeObserver fires.*
#### The estimation problem

When the user drags the scrollbar to an arbitrary position, the virtualizer must position items it has never measured. Initial render uses estimates; if those estimates are wrong, the corrected positions cause a visible jump as `ResizeObserver` callbacks land. Mitigations stack:

1. **Type-based estimates.** If items have a discriminating type (text, image, embed, card), keep per-type averages instead of one global number.
2. **Running average.** Track the mean of measured heights and use it for new estimates.
3. **Larger overscan in the scroll direction.** Render extra items past the viewport so estimation errors correct off-screen.
4. **Progressive scroll correction.** Adjust scroll position smoothly rather than snapping when measurements arrive.

#### How `ResizeObserver` actually delivers

Two non-obvious facts from the spec are worth internalizing because they shape what you can do inside a measurement callback.

`contentRect` describes the content box, which excludes padding, border and margin; `borderBoxSize` adds the first two[^resize-observer-mdn]. Neither includes margins. If your item layout depends on them, fold them in explicitly:

```typescript title="margin-aware-measurement.ts"
const computedStyle = getComputedStyle(element)
const marginTop = parseFloat(computedStyle.marginTop)
const marginBottom = parseFloat(computedStyle.marginBottom)
const totalHeight = entry.borderBoxSize[0].blockSize + marginTop + marginBottom
```

The spec prevents infinite resize loops with a **depth-based** delivery rule, not breadth-first: each iteration of the delivery loop only reports observations for elements **deeper in the DOM tree than the shallowest element delivered in the previous iteration**. If the loop terminates with skipped observations still pending, the user agent fires the `ResizeObserver loop completed with undelivered notifications` error and defers the rest to the next frame[^resize-observer-spec][^resize-observer-mdn]. This is why a measurement callback that mutates ancestors of the observed element typically surfaces as that error in production telemetry — and why scheduling such mutations through `requestAnimationFrame` (so they land in the next frame) usually fixes it.

| Metric                    | Value                                       |
| ------------------------- | ------------------------------------------- |
| DOM nodes                 | O(viewport) plus overscan                   |
| Position lookup           | O(log n) over prefix sums                   |
| Extra memory              | O(n) for height cache in worst case         |
| Implementation complexity | High                                        |

**Best for** social feeds, chat with mixed media, any dynamic content where you can't enforce a single height.

### Path 3 — DOM recycling

Instead of mounting and unmounting nodes as items enter or leave the viewport, recycle a fixed pool: when an item scrolls out, its DOM node is repositioned and its content rebound to the new item.

```typescript title="dom-recycling-concept.ts"
class DOMRecycler {
  private pool: HTMLElement[] = []
  private poolSize: number

  constructor(viewportSize: number, overscan: number) {
    this.poolSize = viewportSize + overscan * 2
    this.initializePool()
  }

  private initializePool() {
    for (let i = 0; i < this.poolSize; i++) {
      const element = document.createElement("div")
      element.className = "virtual-item"
      this.pool.push(element)
    }
  }

  recycleElement(element: HTMLElement, newItem: Item, newPosition: number) {
    element.textContent = newItem.content
    element.style.transform = `translateY(${newPosition}px)`
  }
}
```

Why recycling helps once mount/unmount churn is the bottleneck:

- **Less GC pressure.** Reusing nodes avoids most of the per-frame allocation and garbage of creating and discarding rows.
- **Warm style cache.** Reused nodes carry their cached computed style; the engine can skip work on common branches.
- **Constant memory.** Pool size is set up front; total list length doesn't change it.

| Metric         | Value                           |
| -------------- | ------------------------------- |
| DOM nodes      | Fixed pool size (constant)      |
| GC pressure    | Much lower during scroll        |
| Memory pattern | Flat — no growth with scroll    |
| Initial render | Slightly slower (pool creation) |

Google's [infinite scroller write-up](https://developer.chrome.com/blog/infinite-scroller) is a worked example: recycled nodes, separate pooled "tombstone" placeholders for rows whose data has not arrived, scroll anchoring, and absolute positioning with transforms so that recycling does not relayout the whole list. In React you get a similar effect by keying rows by slot (`key={index % poolSize}`) instead of by item, at the price of having to reset any per-row state when a slot changes item.

### Path 4 — CSS `content-visibility: auto`

`content-visibility` tells the browser to skip rendering work for off-screen elements while keeping them in the DOM[^cv-mdn].

```css title="content-visibility-example.css"
.list-item {
  content-visibility: auto;
  contain-intrinsic-size: auto 100px; /* placeholder, then the last rendered size */
}
```

The values:

- `visible` (default) — render normally.
- `auto` — apply size containment and skip layout/paint while off-screen; render normally when it scrolls in.
- `hidden` — never render contents (cheaper than `display: none` for show/hide because the rendering tree state is preserved).

`contain-intrinsic-size` is **mandatory in practice for scrollable lists**. Under `content-visibility: auto`, off-screen elements receive size containment and the browser treats their contents as if they were empty, defaulting their box to `0px`. Without `contain-intrinsic-size` they collapse out of the layout, the scroll container shrinks, and the scrollbar position jitters as elements enter the viewport[^cv-mdn][^cis-mdn]. The `auto` keyword makes the browser remember each element's last rendered size, so the estimate only matters before first render.

#### Browser support and Baseline status

`content-visibility` reached **Baseline Newly Available** on 2025-09-15[^cv-baseline]. Per [caniuse](https://caniuse.com/css-content-visibility): Chrome/Edge 85+, Firefox 125+ (April 2024), Safari 18.0+ (September 2024). Safari 18.x could not find skipped `content-visibility: auto` content with find-in-page; [Safari 26 fixed that](https://webkit.org/blog/17333/webkit-features-in-safari-26-0/) in September 2025, which is the Baseline date.

> [!NOTE]
> If you ship to a userbase that includes Safari 17 or Firefox ESR pinned below 125, treat `content-visibility` as a progressive enhancement: feature-detect with `CSS.supports('content-visibility', 'auto')` and fall back to virtualization (or no optimization) for unsupported clients.

| Metric                    | Value                                            |
| ------------------------- | ------------------------------------------------ |
| DOM nodes                 | All items remain in DOM                          |
| Rendering work            | Off-screen contents skipped; O(n) boxes remain   |
| Memory                    | O(n) — every item exists                         |
| Find-in-page              | Works natively                                   |
| Anchor links              | Work natively                                    |
| Implementation complexity | Trivial (CSS only)                               |

**Trade-offs vs virtualization**

| Capability            | Virtualization   | content-visibility |
| --------------------- | ---------------- | ------------------ |
| Find-in-page (Ctrl+F) | Broken           | Works              |
| Anchor links (`#id`)  | Broken           | Works              |
| Memory usage          | O(viewport)      | O(n)               |
| Bundle size impact    | Library required | Zero (CSS)         |
| Browser support       | Universal        | Baseline 2025      |
| Accessibility         | Requires ARIA    | Native (DOM intact) |

**Use `content-visibility` over virtualization when** the list is in the low thousands (roughly 10K at most, depending on row weight), memory is not the binding constraint, find-in-page or anchor links matter, or you want the cheapest possible implementation.

The web.dev case study reports a 7× rendering improvement on a chunked travel-blog page — initial rendering time dropped from 232 ms to 30 ms after applying `content-visibility: auto` to article sections — without changing any DOM structure[^cv-webdev].

### Decision framework

```mermaid
%% Diagram: Virtualization decision framework
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A[Large list] --> B{Find-in-page<br/>needed?}
    B -->|Yes| C{Under<br/>~10K items?}
    C -->|Yes| D[content-<br/>visibility]
    C -->|No| E[Search +<br/>virtualizer]
    B -->|No| F{Same<br/>height?}
    F -->|Yes| G[Fixed-<br/>height]
    F -->|No| H{GC pauses<br/>on scroll?}
    H -->|Yes| I[Recycling<br/>pool]
    H -->|No| J[Variable-<br/>height]
```

*Decision tree: route on find-in-page need, item count, height uniformity, and GC sensitivity.*
| Factor                | Fixed-height | Variable-height | DOM recycling | content-visibility |
| --------------------- | ------------ | --------------- | ------------- | ------------------ |
| Item count limit      | Max element height | Max element height | Max element height | Memory, DOM size |
| Dynamic heights       | No           | Yes             | Yes           | Yes                |
| Find-in-page          | No           | No              | No            | Yes                |
| Anchor navigation     | No           | No              | No            | Yes                |
| Memory efficiency     | High         | Medium          | High          | Low                |
| Implementation effort | Low          | High            | High          | Trivial            |
| GC pressure on scroll | Moderate     | Moderate        | Low           | Low                |
| Browser support       | Universal    | Universal       | Universal     | Baseline 2025      |

### How far a scroller can go

Virtualization removes the DOM limit but not the scroll-height limit. The spacer is a real element, and engines cap how tall one can be. Chromium stores layout lengths in a 32-bit fixed-point type with 6 fractional bits[^layout-unit], which tops out around 33.5 million pixels: about 840,000 rows at 40 px. Other engines have their own limits.

Past that, stop mapping scroll pixels one-to-one onto content pixels. Cap the spacer height, translate the scroll position into a logical offset (`scrollTop / maxScroll * logicalHeight`), and handle wheel and keyboard deltas yourself so that fine scrolling still moves by rows. Or paginate: few people scroll to row 800,000.

## Browser APIs you actually use

### `ResizeObserver` for height measurement

`ResizeObserver` reports element-size changes asynchronously, avoiding the synchronous layout cost of `getBoundingClientRect()` calls in a scroll handler[^resize-observer-spec].

```typescript title="resize-observer-measurement.ts" collapse={1-2,20-25}
function measureItemHeight(element: HTMLElement, onMeasure: (height: number) => void): () => void {
  const observer = new ResizeObserver((entries) => {
    const height = entries[0].contentRect.height
    onMeasure(height)
  })

  observer.observe(element)

  return () => observer.disconnect()
}
```

See [§ How ResizeObserver actually delivers](#how-resizeobserver-actually-delivers) above for the depth-based loop limit and what it means for callback design.

### `IntersectionObserver` for visibility detection

`IntersectionObserver` reports viewport entries and exits asynchronously, batched, and without forcing synchronous layout[^intersection-observer]. The canonical use in a virtualized list is a sentinel for infinite-scroll loading, not the per-item visibility bookkeeping (the virtualizer does that with arithmetic).

```typescript title="intersection-observer-sentinel.ts" collapse={1-2}
function setupLoadMoreTrigger(sentinel: HTMLElement, onVisible: () => void) {
  const observer = new IntersectionObserver(
    (entries) => {
      if (entries[0].isIntersecting) {
        onVisible()
      }
    },
    {
      rootMargin: "200px",
      threshold: 0,
    },
  )

  observer.observe(sentinel)
  return () => observer.disconnect()
}
```

Why prefer it over `scroll`-event tracking:

- Intersections are computed by the browser as part of rendering; your code only runs when a threshold is crossed.
- It does not force synchronous layout the way a scroll-event handler that reads geometry does.
- Multiple intersections deliver in one callback.

### `requestAnimationFrame` for scroll handling

Spec-compliant browsers dispatch `scroll` events at most about once per rendered frame, but a handler that does real work (or shares state with other triggers) still benefits from coalescing into a single `requestAnimationFrame` callback.

```typescript title="raf-scroll-handling.ts"
let scheduled = false
let lastScrollTop = 0

function handleScroll(e: Event) {
  lastScrollTop = (e.target as HTMLElement).scrollTop

  if (!scheduled) {
    scheduled = true
    requestAnimationFrame(() => {
      updateVisibleRange(lastScrollTop)
      scheduled = false
    })
  }
}
```

`scroll` events are not cancelable, so `{ passive: true }` does nothing for them. Use it on any `wheel`, `touchstart`, or `touchmove` listeners, where it stops the browser waiting on a possible `preventDefault()` before scrolling.

## Failure modes and edge cases

### Scroll-position jumping

**Symptom.** Dragging the scrollbar to an arbitrary position briefly shows the wrong items, then snaps to the right ones.

**Root cause.** Unmeasured items used estimated heights; the estimates were wrong; corrected measurements arrive a frame or two later via `ResizeObserver`.

```typescript title="jump-mitigation.ts"
const defaultEstimate = 100

const heightEstimates: Record<ItemType, number> = {
  text: 60,
  image: 300,
  video: 400,
  card: 150,
}

function estimateHeight(item: Item): number {
  return heightEstimates[item.type] ?? defaultEstimate
}

let totalMeasured = 0
let measurementCount = 0

function updateEstimate(measuredHeight: number) {
  totalMeasured += measuredHeight
  measurementCount++
}

function getEstimate(): number {
  return measurementCount > 0 ? totalMeasured / measurementCount : defaultEstimate
}
```

Type-based estimates plus a running average is the floor of what production libraries do; layered on top, they keep a wider overscan in the scroll direction so corrections happen off-screen.

### Keyboard focus loss

> [!WARNING]
> When a focused virtualized item scrolls out and gets unmounted, focus is lost. For keyboard and screen-reader users this is a hard regression: the page silently jumps focus to `<body>` and they lose their position in the list. Track logical focus separately from DOM focus and restore it when the item scrolls back in.

```typescript title="focus-management.ts"
import { useState, useEffect, useRef, useCallback } from "react"

function useFocusManagement(count: number, scrollToIndex: (index: number) => void) {
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null)
  const itemRefs = useRef<Map<number, HTMLElement>>(new Map())
  const restore = useRef(false) // focus was in the list when the row unmounted

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (focusedIndex === null) return
      const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0
      if (step === 0) return
      e.preventDefault()
      const next = Math.min(count - 1, Math.max(0, focusedIndex + step))
      restore.current = true
      setFocusedIndex(next)
      scrollToIndex(next) // make sure the target row is rendered
    },
    [focusedIndex, count, scrollToIndex],
  )

  // Call from each row's ref callback
  const registerItem = useCallback(
    (index: number, el: HTMLElement | null) => {
      if (el) {
        itemRefs.current.set(index, el)
        if (index === focusedIndex && restore.current) {
          // preventScroll: do not yank the list while the user is scrolling
          el.focus({ preventScroll: true })
          restore.current = false
        }
      } else {
        if (itemRefs.current.get(index) === document.activeElement) restore.current = true
        itemRefs.current.delete(index)
      }
    },
    [focusedIndex],
  )

  useEffect(() => {
    const el = focusedIndex === null ? null : itemRefs.current.get(focusedIndex)
    if (el && restore.current) {
      el.focus({ preventScroll: true })
      restore.current = false
    }
  }, [focusedIndex])

  return { focusedIndex, setFocusedIndex, registerItem, handleKeyDown }
}
```

A simpler alternative is to never unmount the focused row: add its index to the rendered range even when it is far outside the window (TanStack Virtual supports this through `rangeExtractor`).

### Screen-reader semantics

Screen readers navigate the DOM. Virtualized items are not in the DOM until they enter the viewport, so a virtualized list looks much shorter to assistive tech than it actually is. The fix is two separate ARIA pieces, used for different things.

**1. List semantics — make the visible items advertise the full set.** When the complete set of items is not all present in the DOM, every rendered item must carry `aria-setsize` (the full count) and `aria-posinset` (its position within that count) so the screen reader can announce "item 42 of 10,000"[^aria-listbox]:

```html title="aria-positioning.html"
<div role="list" aria-label="Messages">
  <div role="listitem" aria-setsize="10000" aria-posinset="42">Item 42 of 10,000</div>
  <!-- one element per visible (rendered) item -->
</div>
```

**2. Live-region announcements — only for genuinely new content.** Wrapping the list itself in `aria-live` is the most common mistake: every item that mounts during scroll gets announced, drowning the user in noise. Use a separate, visually hidden live region for events the user actually wants narrated (a new chat message arriving, a new search result loading at the top), and leave the list semantics alone[^aria-live]:

```html title="aria-live-region.html"
<!-- separate region, lives outside the virtualized list -->
<div aria-live="polite" aria-relevant="additions" class="visually-hidden">
  <!-- write a one-line summary here when a new message arrives -->
</div>
```

| Attribute       | Where it goes                            | Purpose                                                 |
| --------------- | ---------------------------------------- | ------------------------------------------------------- |
| `role="list"`   | Container                                | Identifies the container as a list.                     |
| `aria-setsize`  | Each rendered item                       | Total count, including off-screen virtualized items.    |
| `aria-posinset` | Each rendered item                       | Position of the item in the full set.                   |
| `aria-busy`     | Container, while loading                 | Suppresses announcements during a batch update.         |
| `aria-live`     | **Separate region**, never on the list   | Announce only genuinely new items.                      |

Focus management goes alongside this: use a roving `tabindex` (one item is `tabindex="0"`, the rest are `-1`) so the keyboard user lands on the active item, not the container, and so virtualization can swap nodes without losing the tab order.

> [!NOTE]
> The WICG `<virtual-scroller>` proposal that aimed to provide a native, accessible virtualization primitive was [archived in October 2021](https://github.com/WICG/virtual-scroller); the working group pivoted to lower-level primitives (display-locking), which is what eventually shipped as `content-visibility`. There is no near-term native replacement — accessibility remains the application's problem.

### Find-in-page

Browser Ctrl+F / Cmd+F searches only the rendered DOM. Virtualized items aren't in it. Three options, in order of cost:

1. **Switch to `content-visibility`** when the list size allows it. Native find-in-page comes back for free.
2. **Custom search UI.** Implement an in-app search that scans the underlying data, then `scrollToIndex` on a hit.

   ```typescript title="custom-search.ts"
   function searchAndScroll(query: string, items: Item[], virtualizer: Virtualizer) {
     const matchIndex = items.findIndex((item) => item.content.toLowerCase().includes(query.toLowerCase()))
     if (matchIndex !== -1) {
       virtualizer.scrollToIndex(matchIndex, { align: "center" })
     }
   }
   ```

3. **Tell the user.** A small notice that browser find won't reach all items is worse than fixing it but better than a silent regression.

### Bidirectional scroll (chat history)

Chat lists prepend history at the top while new messages arrive at the bottom. Both directions modify the list, and the user must not see the viewport jump.

**Scroll anchoring**: when items are added above the viewport, adjust the scroll position to keep the visible content stationary:

```typescript title="scroll-anchoring.ts"
import { useRef, useLayoutEffect } from "react"

function usePrependAnchor(container: React.RefObject<HTMLElement>, totalHeight: number) {
  const pending = useRef<number | null>(null)

  // Call just before prepending: remember the distance from the bottom
  const capture = () => {
    const el = container.current!
    pending.current = el.scrollHeight - el.scrollTop
  }

  // Runs after React updates the DOM and before the browser paints
  useLayoutEffect(() => {
    if (pending.current === null) return
    const el = container.current!
    el.scrollTop = el.scrollHeight - pending.current
    pending.current = null
  }, [totalHeight])

  return capture
}
```

Measured heights of the new rows arrive later, so the same correction is needed whenever a row above the viewport changes size. Libraries now handle this: TanStack Virtual has `anchorTo: 'end'` for chat and log feeds[^tanstack-chat].

For non-virtualized lists the browser does it for you through [CSS scroll anchoring](https://developer.mozilla.org/en-US/docs/Web/CSS/overflow-anchor), which every major engine supports since Safari 27 added it. A virtualizer that sets `scrollTop` itself should turn it off with `overflow-anchor: none`, or the two corrections add up.

### Dynamic content (images loading)

Images without intrinsic dimensions cause layout shift on load, invalidating cached heights. Reserve space with `aspect-ratio` so the layout box is correct before pixels arrive:

```css title="aspect-ratio-placeholder.css"
.image-container {
  aspect-ratio: 16 / 9;
  width: 100%;
}

.image-container img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
```

If images are unpredictable in size, re-measure on load and write the corrected height back into the cache.

## Performance optimization

### Overscan

Overscan renders extra items past the viewport so the user does not see blank space during fast scrolling. Higher overscan is smoother but renders more work per frame.

| Scroll behavior         | Recommended overscan |
| ----------------------- | -------------------- |
| Slow / moderate         | 1–2 items            |
| Fast scroll expected    | 3–5 items            |
| Scrollbar drag support  | 5–10 items           |

Direction-aware overscan — extra in the scroll direction, less behind — is a cheap win:

```typescript title="directional-overscan.ts"
function calculateOverscan(scrollDirection: "up" | "down") {
  return {
    overscanBefore: scrollDirection === "up" ? 5 : 2,
    overscanAfter: scrollDirection === "down" ? 5 : 2,
  }
}
```

### Positioning and layers

```css title="gpu-positioning.css"
/* moves without invalidating layout */
.virtual-item {
  transform: translateY(var(--offset));
}

/* every change triggers layout */
.virtual-item-costly {
  position: absolute;
  top: var(--offset);
}
```

`will-change: transform` asks the browser to prepare a compositor layer in advance[^will-change]. Put it, if anywhere, on the one moving wrapper, not on every row: layers cost memory, and MDN warns that `will-change` is "intended to be used as a last resort, in order to try to deal with existing performance problems"[^will-change]. Also note that the transform is set from JavaScript, so a blocked main thread still delays it; compositing does not rescue slow row rendering.

### Memory management for very large lists

When the list reaches millions of items, the height cache itself becomes the bottleneck. Segment-based caching with LRU eviction keeps it bounded:

```typescript title="segment-cache.ts"
class SegmentedHeightCache {
  private segments: Map<number, Map<number, number>> = new Map()
  private segmentSize = 1000
  private maxSegments = 10

  get(index: number): number | undefined {
    const segmentId = Math.floor(index / this.segmentSize)
    const segment = this.segments.get(segmentId)
    if (segment) {
      // Re-insert to mark as recently used; Map keeps insertion order
      this.segments.delete(segmentId)
      this.segments.set(segmentId, segment)
    }
    return segment?.get(index)
  }

  set(index: number, height: number) {
    const segmentId = Math.floor(index / this.segmentSize)
    if (!this.segments.has(segmentId)) {
      if (this.segments.size >= this.maxSegments) {
        this.evictLeastRecent()
      }
      this.segments.set(segmentId, new Map())
    }
    this.segments.get(segmentId)!.set(index, height)
  }

  private evictLeastRecent() {
    const firstKey = this.segments.keys().next().value!
    this.segments.delete(firstKey)
  }
}
```

## Grid virtualization

Grid virtualization is two-dimensional: window both rows and columns simultaneously.

```typescript title="grid-virtualizer.ts" collapse={1-3,35-45}
interface GridVirtualizerProps {
  rowCount: number
  columnCount: number
  rowHeight: number
  columnWidth: number
  containerWidth: number
  containerHeight: number
}

function calculateVisibleGrid({
  scrollTop,
  scrollLeft,
  rowHeight,
  columnWidth,
  containerWidth,
  containerHeight,
  rowCount,
  columnCount,
}: GridVirtualizerProps & { scrollTop: number; scrollLeft: number }) {
  const startRow = Math.floor(scrollTop / rowHeight)
  const endRow = Math.min(rowCount, Math.ceil((scrollTop + containerHeight) / rowHeight) + 1)

  const startCol = Math.floor(scrollLeft / columnWidth)
  const endCol = Math.min(columnCount, Math.ceil((scrollLeft + containerWidth) / columnWidth) + 1)

  return {
    visibleRows: { start: startRow, end: endRow },
    visibleCols: { start: startCol, end: endCol },
  }
}
```

The differences from list virtualization that bite:

- **Header sync.** Column headers must scroll horizontally with the body; row headers must scroll vertically. Most teams sync them imperatively in the same scroll handler.
- **Cell selection.** Multi-cell selection requires tracking 2D ranges and rendering selection highlights efficiently — usually via overlay layers, not per-cell DOM.
- **Column resize.** Width changes invalidate every cached column position; the recompute is more expensive than row-height updates because it touches the horizontal axis formula for every visible row.

## Beyond DOM lists

**Canvas renderers** virtualize without any DOM. Figma draws with the GPU, on WebGL originally and [on WebGPU since 2025](https://www.figma.com/blog/figma-rendering-powered-by-webgpu/). Canvas editors of this kind typically use a spatial index to cull to the current viewport and zoom, plus simpler detail for far-away objects (Figma's post does not describe its own approach). The cost is that text selection, find and accessibility all have to be rebuilt.

**Code editors** such as Monaco and VS Code virtualize by line. Uniform line height keeps scroll arithmetic cheap on very large files, and VS Code has since added [variable line heights](https://github.com/microsoft/vscode/issues/246822) through decorations. For large files VS Code also disables some memory-intensive features (the `editor.largeFileOptimizations` setting). That is the useful lesson: at the extreme, virtualizing the view is not enough, and you need to know which features are safe to drop.

## Library landscape

The numbers below are minified and gzipped sizes measured with esbuild, React excluded. For production budgeting, measure the version you ship.

### `react-window`

Authored by [Brian Vaughn](https://github.com/bvaughn), former React core team. Designed as a smaller, more focused successor to `react-virtualized`. Components: `List` and `Grid` in v2 (v1's `FixedSizeList`, `VariableSizeList`, `FixedSizeGrid`, and `VariableSizeGrid` were replaced); `rowHeight` accepts a number or function, and `useDynamicRowHeight` handles measured rows. [Repository](https://github.com/bvaughn/react-window). About 6.5 kB for `List` alone and 9 kB for the whole package (v2.5).

Best for teams who want a small, well-maintained React solution for the common shapes.

### `react-virtuoso`

Specialized for variable-height content with automatic measurement. Built around `ResizeObserver`-driven height tracking, has first-class support for prepend (chat) and grouped lists with sticky headers. [Repository](https://github.com/petyosi/react-virtuoso). About 21 kB (v4.18).

Best for social feeds, chat, anywhere heights vary unpredictably.

### `@tanstack/virtual`

Framework-agnostic core with adapters for React, Vue, Svelte, and Solid, maintained by [Tanner Linsley](https://github.com/TanStack). The core handles the math; the adapter handles framework integration. [Repository](https://github.com/TanStack/virtual). About 14 kB for `@tanstack/react-virtual` including the core (v3.15); the React adapter is thin and most of it is `@tanstack/virtual-core`.

Best for teams who need virtualization across multiple frameworks or want fine-grained control over measurement and rendering.

### Quick comparison

| Library              | Variable height | Auto-measure | Framework | Best fit                   |
| -------------------- | --------------- | ------------ | --------- | -------------------------- |
| react-window         | Built-in        | Opt-in       | React     | Simple uniform-ish lists   |
| react-virtuoso       | Built-in        | Yes          | React     | Dynamic content / chat     |
| @tanstack/virtual    | Built-in        | Yes          | Any       | Multi-framework or custom  |
| vue-virtual-scroller | Built-in        | Yes          | Vue       | Vue apps                   |

## Practical takeaways

- **Default to `content-visibility: auto`** when the list fits in memory and find-in-page or anchor links matter. It is the cheapest implementation and preserves browser semantics.
- **Pick fixed-height virtualization** only when the design genuinely supports uniform heights — log viewers, monospace editors, simple grids.
- **Pick variable-height virtualization** for almost everything else. Pair it with type-based estimates and a wider scroll-direction overscan to absorb estimation error off-screen.
- **Reach for DOM recycling** when you measure GC pauses during continuous scroll and the allocation churn is the cause.
- **Position with `transform: translateY()`**, not `top` or `margin-top`, and keep rows cheap: row rendering is usually the larger cost.
- **Coalesce scroll handlers through `requestAnimationFrame`**, and mark `wheel` / touch listeners `{ passive: true }`.
- **Treat focus and ARIA as part of the virtualizer**, not as a follow-up. The `<virtual-scroller>` standardization effort was archived; the application owns this.
- **Benchmark against real data shapes**, not synthetic uniform lists. Estimation error and image loads dominate real performance — synthetic benchmarks rarely surface them.

## Appendix

### Terminology

| Term             | Definition                                                              |
| ---------------- | ----------------------------------------------------------------------- |
| Virtualization   | Rendering only visible items plus an overscan buffer.                   |
| Windowing        | Synonym for virtualization in this context.                             |
| Overscan         | Extra items rendered past the visible viewport.                         |
| DOM recycling    | Reusing DOM elements instead of mounting and unmounting them.            |
| Height cache     | Storage of measured item heights, keyed by item index.                  |
| Scroll anchoring | Keeping visible content stationary as items are added above the viewport. |

[^rail]: [web.dev — Measure performance with the RAIL model](https://web.dev/articles/rail). The RAIL model defines the &lt;100 ms response budget for input handling and the 16 ms-per-frame target for scrolling and animation.
[^web-rendering]: [web.dev — Rendering performance](https://web.dev/articles/rendering-performance). Frame-budget arithmetic and how layout/paint cost scales.
[^compositor-only]: [web.dev — How to create high-performance CSS animations](https://web.dev/articles/animations-guide#stick_to_compositor-only_properties). `transform` and `opacity` run on the compositor when the element is on its own layer.
[^lighthouse-noncomp]: [Chrome for Developers — Avoid non-composited animations](https://developer.chrome.com/docs/lighthouse/performance/non-composited-animations). Lists which properties trigger style/layout/paint.
[^will-change]: [MDN — `will-change`](https://developer.mozilla.org/en-US/docs/Web/CSS/will-change). The "last resort" guidance and over-promotion warning.
[^resize-observer-spec]: [W3C — Resize Observer (Deliver Resize Loop Error notification)](https://www.w3.org/TR/resize-observer/#deliver-resize-loop-error-notification). Specifies the depth-based delivery rule and the loop-error event.
[^resize-observer-mdn]: [MDN — `ResizeObserver`](https://developer.mozilla.org/en-US/docs/Web/API/ResizeObserver). Notes the depth-based loop and the `ResizeObserver loop completed with undelivered notifications` error.
[^intersection-observer]: [W3C — Intersection Observer](https://www.w3.org/TR/intersection-observer/). Asynchronous, batched viewport-intersection reporting.
[^cv-mdn]: [MDN — `content-visibility`](https://developer.mozilla.org/en-US/docs/Web/CSS/content-visibility). Values, semantics, and the requirement to pair with `contain-intrinsic-size`.
[^cis-mdn]: [MDN — `contain-intrinsic-size`](https://developer.mozilla.org/en-US/docs/Web/CSS/contain-intrinsic-size). Placeholder size for size-contained elements.
[^cv-baseline]: [web.dev — `content-visibility` is now Baseline Newly available](https://web.dev/blog/css-content-visibility-baseline). Baseline status and final browser-version table.
[^cv-webdev]: [web.dev — `content-visibility`: the new CSS property that boosts your rendering performance](https://web.dev/articles/content-visibility). Source of the 232 ms → 30 ms (7×) initial-render measurement on the chunked travel-blog demo.
[^aria-listbox]: [W3C — ARIA Authoring Practices Guide: Listbox pattern](https://www.w3.org/WAI/ARIA/apg/patterns/listbox/) and [Grid pattern](https://www.w3.org/WAI/ARIA/apg/patterns/grid/). Authoritative guidance on `aria-setsize`, `aria-posinset`, and roving tabindex when the full set isn't in the DOM.
[^aria-live]: [MDN — `aria-live`](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-live) and [W3C WAI — Live regions](https://www.w3.org/WAI/ARIA/apg/practices/live-regions/). Live regions are designed for occasional, user-relevant updates; placing them on a continuously changing list creates announcement floods.
[^dom-size]: [Chrome for Developers: Avoid an excessive DOM size](https://developer.chrome.com/docs/lighthouse/performance/dom-size). Since Lighthouse 13 the audit is part of the "Optimize DOM size" insight.
[^layout-unit]: [Chromium `layout_unit.h`](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/third_party/blink/renderer/platform/geometry/layout_unit.h): `using LayoutUnit = FixedPoint<6, int32_t>`.
[^tanstack-chat]: [TanStack Virtual: `Virtualizer` API](https://github.com/TanStack/virtual/blob/main/docs/api/virtualizer.md).
