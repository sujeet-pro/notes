---
title: Client Performance Monitoring
description: "Capture real user performance with Core Web Vitals (LCP, INP, CLS), browser Performance APIs, and Real User Monitoring — including sampling strategies, attribution debugging, and reliable beacon transmission."
date: 2026-06-14
lastVerified: 2027-01-02
tags: [frontend, performance, "web-vitals", "web-apis", architecture]
---
# Client Performance Monitoring

Frontend performance only matters in production. Lab tools like [Lighthouse](https://developer.chrome.com/docs/lighthouse/overview) measure performance under one synthetic device and one synthetic network; users hit your app from a mid-tier Android on a flaky 4G with a third-party tag manager loaded into the same main thread. Real User Monitoring (RUM) closes that gap by capturing per-session performance signals from the browsers of actual users, then aggregating them into the percentile-based metrics that engineering and SEO actually pay attention to. This note is a working reference for building or evaluating that pipeline: which metrics to capture, how, with what delivery guarantees, and with enough attribution to act on them.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph browser["Browser"]
        cwv["Core Web Vitals<br/>LCP / INP / CLS"]
        custom["Custom Metrics<br/>User Timing marks"]
        errors["JS Errors<br/>onerror, unhandledrejection"]
        apis["Performance APIs<br/>PerformanceObserver"]
        collector["Metrics Collector<br/>batch + sample"]
        beacon[/"navigator.sendBeacon<br/>fetch keepalive"/]
    end

    subgraph edge["Collection Edge"]
        ingest["Ingest Endpoint<br/>schema validate"]
        queue[("Stream / Queue<br/>Kafka, Kinesis")]
    end

    subgraph backend["Backend"]
        agg["Aggregation<br/>p75 / p98 windows"]
        store[("Time-series Store<br/>ClickHouse / Druid")]
        dash["Dashboards"]
        alert["Alerting"]
    end

    cwv --> apis
    custom --> apis
    errors --> collector
    apis --> collector
    collector --> beacon
    beacon --> ingest
    ingest --> queue
    queue --> agg
    agg --> store
    store --> dash
    store --> alert
```

*RUM architecture: browser Performance APIs feed a sampled, batched collector that beacons to an ingest endpoint backed by a stream, then by percentile aggregation, dashboards, and alerts.*

## The pipeline and its hard parts

The pipeline has three layers:

1. **Browser performance APIs** ([`PerformanceObserver`](https://www.w3.org/TR/performance-timeline/), [Navigation Timing](https://www.w3.org/TR/navigation-timing-2/), [Resource Timing](https://www.w3.org/TR/resource-timing-2/), [Event Timing](https://www.w3.org/TR/event-timing/), [Element Timing](https://wicg.github.io/element-timing/), [Long Animation Frames](https://w3c.github.io/long-animation-frames/) and [User Timing](https://www.w3.org/TR/user-timing-3/)) expose the timings. The [`web-vitals`](https://github.com/GoogleChrome/web-vitals) library wraps the ones behind Core Web Vitals and handles the edge cases.
2. **Transport** ([`navigator.sendBeacon()`](https://www.w3.org/TR/beacon/) or [`fetch` with `keepalive`](https://fetch.spec.whatwg.org/#fetch-method)) gets data out of a page that may be going away. The moment to send is [`visibilitychange`](https://developer.mozilla.org/en-US/docs/Web/API/Document/visibilitychange_event), with `pagehide` as a fallback.
3. **Backend rollup** ingests sampled events, aggregates them per route at p75 and p98, and feeds dashboards and alerts.

Four problems make it harder than it looks:

- **Sampling.** Capturing everything is rarely worth the bill, and sampling badly destroys your ability to join events.
- **Attribution.** "LCP = 3.2 s" is not actionable without the element, the resource and what was running at the time.
- **Lifecycle.** INP and CLS are only final when the page is hidden or torn down, and the obvious hooks (`unload`, `beforeunload`) lose data.
- **Lab against field.** They always disagree, and [Core Web Vitals are scored on field data](https://web.dev/articles/defining-core-web-vitals-thresholds).

## Core Web Vitals

[Core Web Vitals](https://web.dev/articles/vitals) are Google's three metrics for loading, responsiveness and visual stability.

| Metric | Measures                | Good     | Needs improvement | Poor     |
| :----- | :---------------------- | :------- | :---------------- | :------- |
| LCP[^lcp] | Loading              | ≤ 2.5 s  | 2.5-4 s           | > 4 s    |
| INP[^inp] | Responsiveness       | ≤ 200 ms | 200-500 ms        | > 500 ms |
| CLS[^cls] | Visual stability     | ≤ 0.1    | 0.1-0.25          | > 0.25   |

Each is judged at the **75th percentile** of page visits in the field: a page is "Good" on a metric only if at least 75% of visits are within the Good threshold[^cwv-thresholds]. The median would ignore half your users; a p95 or p99 would let a few extreme devices and networks set the score.

Not every browser can report all three. As of January 2027:

| API behind the metric                                                          | Chrome and Edge | Firefox | Safari |
| :----------------------------------------------------------------------------- | :-------------- | :------ | :----- |
| [Largest Contentful Paint](https://webstatus.dev/features/largest-contentful-paint) | Yes        | 122+    | 26.2+  |
| [Event Timing](https://webstatus.dev/features/event-timing) (INP)              | Yes             | 89+     | 26.2+  |
| [Layout instability](https://webstatus.dev/features/layout-instability) (CLS)  | Yes             | No      | No     |
| [Long Animation Frames](https://webstatus.dev/features/long-animation-frames)  | 123+            | No      | No     |

So field CLS and LoAF data describe your Chromium users only. Segment by browser before comparing percentiles.

### LCP (Largest Contentful Paint)

LCP measures perceived load speed by tracking when the largest visible content element renders. Per the [LCP spec](https://w3c.github.io/largest-contentful-paint/), qualifying elements are:

- `<img>` and `<image>` inside `<svg>` (first frame for animated images)
- `<video>` (poster image, or first painted frame)
- elements with a CSS `background-image` set via `url()`
- block-level elements containing text nodes

How the element is sized for the metric:

- Only the visible portion within the viewport counts.
- For resized images, the smaller of intrinsic and rendered size wins (so blowing up a small image doesn't game LCP).
- Margins, padding, and borders are excluded.
- Low-entropy placeholders and fully transparent elements are filtered out.

**When LCP stops reporting.** The browser stops dispatching new LCP candidates as soon as the user interacts (tap, scroll, keypress), because user interaction usually changes what's onscreen. LCP therefore captures the initial loading experience only; ongoing rendering is INP's job[^lcp-stop].

```typescript title="lcp-measurement.ts"
new PerformanceObserver((entryList) => {
  const entries = entryList.getEntries()
  const lastEntry = entries[entries.length - 1] as LargestContentfulPaint

  console.log("LCP:", lastEntry.startTime)
  console.log("Element:", lastEntry.element)
  console.log("Size:", lastEntry.size)
  console.log("URL:", lastEntry.url) // populated for image LCPs
}).observe({ type: "largest-contentful-paint", buffered: true })
```

### INP (Interaction to Next Paint)

[INP](https://web.dev/articles/inp) replaced [FID](https://web.dev/articles/fid) as the responsiveness Core Web Vital on **March 12, 2024**[^inp-launch]. FID measured only the *input delay* of the *first* interaction; INP measures the **worst end-to-end interaction latency** across the whole page lifecycle. Chrome usage data shows roughly 90% of a user's time on a page is spent *after* it loads, so first-input-only metrics miss most of the responsiveness story[^inp-90].

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant M as Main thread
    participant R as Renderer

    U->>M: Tap / click / key
    Note over M: Input Delay
    activate M
    Note over M: Processing Time
    deactivate M
    Note over R: Presentation Delay
    R-->>U: Next Paint
```

*INP latency = input delay + processing time + presentation delay, measured from user input to the next paint.*

An interaction has three phases:

1. **Input Delay** — time from the input event until your event handlers actually start (main thread blocked by something else).
2. **Processing Time** — total time spent in your handlers for that interaction.
3. **Presentation Delay** — time from the last handler returning until the next frame is painted (recalc style, layout, paint, compositor).

Only mouse clicks, touchscreen taps and key presses (physical or on-screen) count. Scroll, hover and zoom are *excluded*[^inp-interactions].

INP reports one number per page lifecycle:

- Pages with **fewer than 50 interactions** report the worst single interaction latency.
- Pages with **≥ 50 interactions** ignore the highest interaction for every additional 50 interactions, which is effectively the **98th percentile** of interaction latencies[^inp-outliers]. This stops a single anomalous interaction from skewing the metric on a long-lived SPA.

```typescript title="inp-measurement.ts"
import { onINP } from "web-vitals/attribution"

onINP((metric) => {
  console.log("INP:", metric.value)
  console.log("Rating:", metric.rating)

  const { interactionTarget, interactionType, loadState } = metric.attribution
  console.log("Target selector:", interactionTarget) // CSS-selector string, "" if element was removed
  console.log("Interaction type:", interactionType) // 'pointer' | 'keyboard'
  console.log("Load state:", loadState) // 'loading' | 'dom-interactive' | 'dom-content-loaded' | 'complete'
})
```

> [!NOTE]
> Since `web-vitals` v4, the INP attribution shape uses `interactionTarget` (selector string) and `interactionType` (`'pointer' | 'keyboard'`); the legacy `eventTarget` / `eventType` fields were renamed[^web-vitals-inp-attr]. Earlier v3 collectors that destructure `eventTarget` will silently get `undefined`.

### CLS (Cumulative Layout Shift)

[CLS](https://web.dev/articles/cls) measures visual stability — how much visible content unexpectedly shifts during the page lifecycle. Unexpected shifts misalign tap targets, lose reading position, and corrupt clicks.

Each unexpected shift gets a score:

$$\text{layout shift score} = \text{impact fraction} \times \text{distance fraction}$$

- **Impact fraction** — combined visible area of shifted elements (union of before and after positions) as a fraction of viewport area.
- **Distance fraction** — greatest distance any single element moved, divided by the viewport's larger dimension.

CLS does *not* sum every shift across the page lifetime. Shifts are bucketed into **session windows** with a maximum 1-second gap between consecutive shifts and a hard 5-second cap on window duration. The reported CLS value is the **maximum** of all session-window scores, not their sum[^cls-windowing]. This is the change introduced in 2021 to stop long-lived SPAs from accumulating artificially large CLS values[^cls-evolving].

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph w1["Window 1 — score 0.12"]
        direction LR
        a["Shift A 0.05"] --> b["Shift B 0.04"] --> c["Shift C 0.03"]
    end

    gap["Gap >= 1s closes window"]

    subgraph w2["Window 2 (5s cap) — score 0.08"]
        direction LR
        d["Shift D 0.06"] --> e["Shift E 0.02"]
    end

    cls["CLS reported = max(0.12, 0.08) = 0.12"]

    w1 --> gap --> w2 --> cls
```

*CLS = max(session window scores). A gap of ≥ 1s closes a window; a window can be at most 5s long.*

Not every shift counts. Shifts that occur within 500ms of user interaction (click, tap, keypress) carry the `hadRecentInput` flag and are excluded from CLS. Animations done with `transform: translate()` or `transform: scale()` don't count either, because transforms don't change element box geometry[^cls-windowing].

```typescript title="cls-measurement.ts"
let clsValue = 0
const clsEntries: LayoutShift[] = []

new PerformanceObserver((entryList) => {
  for (const entry of entryList.getEntries() as LayoutShift[]) {
    if (!entry.hadRecentInput) {
      clsValue += entry.value
      clsEntries.push(entry)
    }
  }
}).observe({ type: "layout-shift", buffered: true })
```

> [!WARNING]
> The snippet above naively sums every shift — it does not implement the 1s-gap / 5s-cap session windowing. Always use the `web-vitals` library in production; the raw API is for understanding and debugging only.

Common causes:

- Images or `<video>` without `width` / `height` attributes (or `aspect-ratio` CSS).
- Ads, embeds, or iframes that resize after load.
- Dynamically injected content above existing content.
- Web fonts causing FOIT / FOUT (use `font-display: optional` or `size-adjust`).

## Acting on a bad number

A percentile on a dashboard is a symptom. Break it into parts, and the parts point at owners. The split below is a starting point; map it onto your own teams.

| Symptom                       | Where to look                                    | Usual owner          | First moves                                                      |
| :---------------------------- | :----------------------------------------------- | :------------------- | :--------------------------------------------------------------- |
| LCP: slow TTFB                | Server time, redirects, CDN misses               | Backend, platform    | Cache at the edge, remove redirects                              |
| LCP: resource load delay      | Image discovered late or at low priority         | Frontend             | Put it in the HTML, `fetchpriority="high"`, never lazy-load it   |
| LCP: resource load duration   | File size, distance                              | Frontend, media      | Right-size, modern formats, CDN                                  |
| LCP: element render delay     | Render-blocking CSS and JS, client-side render   | Frontend             | Inline critical CSS, defer scripts, server-render                |
| INP: input delay              | Long tasks already running, often third parties  | Whoever owns the tag | Defer or remove, break up long tasks                             |
| INP: processing time          | Your event handlers                              | Feature team         | Do less, yield before non-urgent work                            |
| INP: presentation delay       | Large DOM, expensive style and layout            | Feature team         | Shrink the DOM, `content-visibility`                             |
| CLS                           | Media without dimensions, late injections, fonts | Frontend, ads        | Reserve space, set `width` and `height`, tune font fallbacks     |

Google's guides go deeper on [LCP](https://web.dev/articles/optimize-lcp), [INP](https://web.dev/articles/optimize-inp) and [CLS](https://web.dev/articles/optimize-cls). For alerting, attach each row to a route and a release, so a regression lands with the team that shipped it.

## Soft navigations

A single-page app changes routes without loading a new document, so for years a whole session collapsed into one set of vitals, attributed to the landing URL. Chrome [enables soft navigation detection by default from version 151](https://developer.chrome.com/docs/web-platform/soft-navigations). A soft navigation is a user-initiated change that updates the visible URL and results in a paint. The browser emits a `soft-navigation` entry for it, plus `interaction-contentful-paint` entries from which the new route's LCP can be measured.

`web-vitals` 6 supports this behind an option:

```typescript title="soft-navigations.ts"
import { onCLS, onINP, onLCP } from "web-vitals"

onLCP(send, { reportSoftNavs: true })
onINP(send, { reportSoftNavs: true })
onCLS(send, { reportSoftNavs: true })
```

Three things to plan for:

- Use the metric's `navigationURL`, not `location.href`: a metric can be reported after the URL has moved on.
- The option changes what the first page reports, because its CLS and INP are finalized at the first soft navigation.
- Other browsers, and older Chrome, keep reporting per document. Store `navigationType` and do not mix the two populations in one percentile without looking.

## Performance APIs

To understand what the library does, or to measure things it does not, go to the underlying APIs.

### PerformanceObserver

[`PerformanceObserver`](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceObserver) is the supported way to read the [Performance Timeline](https://www.w3.org/TR/performance-timeline/). Unlike `performance.getEntries()`, it delivers entries asynchronously as they're recorded.

```typescript title="performance-observer-pattern.ts"
interface PerformanceMetricCallback {
  (entries: PerformanceEntryList): void
}

function observePerformance(
  entryType: string,
  callback: PerformanceMetricCallback,
  options: { buffered?: boolean } = {},
): () => void {
  if (!PerformanceObserver.supportedEntryTypes.includes(entryType)) {
    console.warn(`Entry type "${entryType}" not supported`)
    return () => {}
  }

  const observer = new PerformanceObserver((list) => {
    callback(list.getEntries())
  })

  observer.observe({
    type: entryType,
    buffered: options.buffered ?? true,
  })

  return () => observer.disconnect()
}

const disconnect = observePerformance("largest-contentful-paint", (entries) => {
  const lcp = entries[entries.length - 1]
  console.log("LCP:", lcp.startTime)
})
```

With `buffered: true`, the observer receives entries that were recorded *before* `observe()` was called — essential for metrics like LCP, FCP, and TTFB that often fire before your monitoring code is parsed and executed[^perf-timeline]. Each entry type has its own buffer cap; once exceeded, new entries fall off the buffer.

Common entry types (several are Chromium-only; check `PerformanceObserver.supportedEntryTypes`):

| Entry type                 | Interface                           | Purpose                          |
| -------------------------- | ----------------------------------- | -------------------------------- |
| `navigation`               | `PerformanceNavigationTiming`       | Page load timing                 |
| `resource`                 | `PerformanceResourceTiming`         | Resource fetch timing            |
| `paint`                    | `PerformancePaintTiming`            | FP, FCP                          |
| `largest-contentful-paint` | `LargestContentfulPaint`            | LCP                              |
| `layout-shift`             | `LayoutShift`                       | CLS                              |
| `event`                    | `PerformanceEventTiming`            | Per-interaction timing (INP)     |
| `first-input`              | `PerformanceEventTiming`            | First input delay (legacy FID)   |
| `longtask`                 | `PerformanceLongTaskTiming`         | Tasks > 50ms (no script attrib.) |
| `long-animation-frame`     | `PerformanceLongAnimationFrameTiming` | LoAF (script-level attribution)  |
| `mark`                     | `PerformanceMark`                   | Custom marks                     |
| `measure`                  | `PerformanceMeasure`                | Custom measures                  |
| `element`                  | `PerformanceElementTiming`          | Specific element render timing   |

> [!NOTE]
> [Long Animation Frames](https://developer.chrome.com/docs/web-platform/long-animation-frames) does **not** replace [Long Tasks](https://w3c.github.io/longtasks/). They coexist; LoAF adds script-level attribution and frame-level lifecycle data that Long Tasks lacks. The Chrome team has stated there are no plans to deprecate the Long Tasks API[^loaf].

### Navigation Timing

[Navigation Timing Level 2](https://www.w3.org/TR/navigation-timing-2/) exposes the document-load pipeline as a single `PerformanceNavigationTiming` entry.

```typescript title="navigation-timing.ts"
function getNavigationMetrics(): Record<string, number> {
  const [nav] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[]
  if (!nav) return {}

  return {
    dnsLookup: nav.domainLookupEnd - nav.domainLookupStart,
    tcpConnect: nav.connectEnd - nav.connectStart,
    tlsHandshake: nav.secureConnectionStart > 0 ? nav.connectEnd - nav.secureConnectionStart : 0,
    ttfb: nav.responseStart - nav.startTime, // matches web-vitals: includes redirects, DNS, TCP, TLS
    downloadTime: nav.responseEnd - nav.responseStart,
    domInteractive: nav.domInteractive - nav.responseEnd,
    domComplete: nav.domComplete - nav.responseEnd,
    pageLoad: nav.loadEventEnd - nav.startTime,
    transferSize: nav.transferSize,
    encodedBodySize: nav.encodedBodySize,
    decodedBodySize: nav.decodedBodySize,
  }
}
```

The attributes mark points along the load, in this order:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    A["startTime = 0<br/>redirects"] --> B["fetchStart"]
    B --> C["DNS<br/>domainLookup*"]
    C --> D["TCP and TLS<br/>connect*, secureConnectionStart"]
    D --> E["requestStart"]
    E --> F["responseStart<br/>(TTFB)"]
    F --> G["responseEnd"]
    G --> H["domInteractive<br/>DOMContentLoaded"]
    H --> I["domComplete<br/>load event"]
```

> [!NOTE]
> The legacy `PerformanceTiming.navigationStart` is gone in `PerformanceNavigationTiming` — use `startTime` (always 0 for the navigation entry) or `fetchStart` as your origin, depending on whether you want to include redirect time.

### Resource Timing

[Resource Timing Level 2](https://www.w3.org/TR/resource-timing-2/) exposes per-resource network timing for everything the document fetches (scripts, stylesheets, images, fonts, XHR/fetch requests).

```typescript title="resource-timing.ts"
interface ResourceMetrics {
  name: string
  initiatorType: string
  duration: number
  transferSize: number
  cached: boolean
}

function getSlowResources(threshold = 1000): ResourceMetrics[] {
  const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[]

  return resources
    .filter((r) => r.duration > threshold)
    .map((r) => ({
      name: r.name,
      initiatorType: r.initiatorType,
      duration: r.duration,
      transferSize: r.transferSize,
      cached: r.transferSize === 0 && r.decodedBodySize > 0,
    }))
    .sort((a, b) => b.duration - a.duration)
}

new PerformanceObserver((list) => {
  for (const entry of list.getEntries() as PerformanceResourceTiming[]) {
    if (entry.duration > 2000) {
      console.warn("Slow resource:", entry.name, entry.duration)
    }
  }
}).observe({ type: "resource", buffered: true })
```

By default, cross-origin resources expose only basics such as `startTime`, `fetchStart`, `duration`, and `responseEnd`; the detailed phase timings and sizes are zeroed for [privacy reasons](https://www.w3.org/TR/resource-timing-2/#sec-cross-origin-resources). The origin serving the resource opts in by sending the `Timing-Allow-Origin` response header:

```http
Timing-Allow-Origin: *
Timing-Allow-Origin: https://example.com
```

This single header is the most common reason third-party metrics show up as a featureless black box in your dashboards.

### Long Animation Frames (LoAF)

[Long Animation Frames](https://developer.chrome.com/docs/web-platform/long-animation-frames) (Chromium 123+) reports any animation frame whose total work — script, style, layout, paint — exceeds **50ms**, the threshold that breaks smooth ~60fps rendering[^loaf-spec]. Same threshold as Long Tasks, but with full per-script attribution and frame-level lifecycle data.

```typescript title="loaf-monitoring.ts"
new PerformanceObserver((list) => {
  for (const entry of list.getEntries() as PerformanceLongAnimationFrameTiming[]) {
    console.log("Long frame:", entry.duration, "ms")

    for (const script of entry.scripts) {
      console.log("  Script:", script.sourceURL)
      console.log("  Function:", script.sourceFunctionName)
      console.log("  Duration:", script.duration, "ms")
      console.log("  Invoker:", script.invoker) // e.g. 'BUTTON#buy.onclick'
      console.log("  Invoker type:", script.invokerType) // 'user-callback' | 'event-listener' | …
    }
  }
}).observe({ type: "long-animation-frame", buffered: true })
```

Pair LoAF with INP. Long Tasks tells you a 200ms task happened — it doesn't tell you which script or which event. LoAF gives you `scripts[]` with source URL, function name, duration, and invoker, so you can correlate a poor INP attribution against the actual code that ran in the same frame[^loaf].

### User Timing (custom metrics)

[User Timing Level 3](https://www.w3.org/TR/user-timing-3/) lets you mark and measure application-specific points and intervals.

```typescript title="user-timing.ts"
performance.mark("feature-start")

// ... feature code executes ...

performance.mark("feature-end")
performance.measure("feature-duration", "feature-start", "feature-end")

performance.measure("time-to-feature", {
  start: 0,
  end: "feature-start",
})

const measures = performance.getEntriesByType("measure")
for (const measure of measures) {
  console.log(`${measure.name}: ${measure.duration}ms`)
}

performance.mark("api-call-complete", {
  detail: {
    endpoint: "/api/users",
    status: 200,
    cached: false,
  },
})
```

The `detail` payload (User Timing Level 3) is the cleanest way to enrich a custom mark without smuggling data through the name string.

Custom metrics worth having are the ones tied to what your product does:

| Metric                      | What it measures                         |
| --------------------------- | ---------------------------------------- |
| Time to Interactive Feature | When a specific feature becomes usable   |
| Search Results Render       | Time from query to results display       |
| Checkout Flow Duration      | Time through purchase funnel             |
| API Response Time           | Backend latency as experienced by client |

## Collecting and shipping the data

Capturing metrics is the easy half. The hard half is getting them off the page reliably and aggregating them without going broke.

### Beacon transmission

[`navigator.sendBeacon()`](https://www.w3.org/TR/beacon/) was designed for exactly this — analytics payloads that need to survive page unload. The browser queues the request and sends it even if the page navigates or closes, without blocking the next page load.

```typescript title="beacon-transmission.ts" collapse={45-60}
interface PerformancePayload {
  url: string
  sessionId: string
  timestamp: number
  metrics: Record<string, number>
  attribution?: Record<string, unknown>
}

class MetricsCollector {
  private buffer: PerformancePayload[] = []
  private endpoint: string
  private maxBufferSize = 10

  constructor(endpoint: string) {
    this.endpoint = endpoint
    this.setupUnloadHandler()
  }

  record(metrics: Record<string, number>, attribution?: Record<string, unknown>): void {
    this.buffer.push({
      url: location.href,
      sessionId: this.getSessionId(),
      timestamp: Date.now(),
      metrics,
      attribution,
    })

    if (this.buffer.length >= this.maxBufferSize) {
      this.flush()
    }
  }

  private flush(): void {
    if (this.buffer.length === 0) return

    const payload = JSON.stringify(this.buffer)
    this.buffer = []

    const sent = navigator.sendBeacon(this.endpoint, payload)

    if (!sent) {
      // keepalive shares sendBeacon's 64 KiB budget, so keep batches well below it
      fetch(this.endpoint, {
        method: "POST",
        body: payload,
        keepalive: true,
        headers: { "Content-Type": "application/json" },
      }).catch(() => {
        // analytics shouldn't break the page
      })
    }
  }

  private setupUnloadHandler(): void {
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        this.flush()
      }
    })

    window.addEventListener("pagehide", () => this.flush())
  }

  private getSessionId(): string {
    let id = sessionStorage.getItem("perf_session_id")
    if (!id) {
      id = crypto.randomUUID()
      sessionStorage.setItem("perf_session_id", id)
    }
    return id
  }
}
```

Why `visibilitychange` and not `unload`:

- `unload` doesn't fire reliably on mobile when the OS background-kills the tab.
- `unload` listeners can **disqualify the page from [bfcache](https://web.dev/articles/bfcache)** (Firefox on desktop and Android, and Chrome before its deprecation), costing instant back-navigation[^bfcache-unload]. `beforeunload` no longer does so in modern browsers, but it is just as unreliable for analytics. Chrome finished deprecating `unload` in version 155 (October 2026): handlers no longer fire by default[^chromium-unload].
- `visibilitychange` fires consistently when the tab is hidden, backgrounded, or navigated away — that is the actual moment the user "left".

The lifecycle, with the hook for each transition:

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Active : load
    Active --> Passive : blur (focus loss)
    Passive --> Active : focus
    Active --> Hidden : visibilitychange (hidden)\nflush metrics here
    Passive --> Hidden : visibilitychange (hidden)\nflush metrics here
    Hidden --> Active : visibilitychange (visible)
    Hidden --> Frozen : pagehide (persisted)\nbfcache stores DOM + JS
    Frozen --> Active : pageshow (persisted=true)\nreset CLS / LCP windows
    Hidden --> Terminated : pagehide (persisted=false)\nlast chance for sendBeacon
    Terminated --> [*]

    note right of Frozen
        unload listeners can
        block bfcache —
        avoid them.
    end note
```

*Page lifecycle and the analytics hooks at each state transition. Do not hang analytics on `unload` / `beforeunload`.*

> [!IMPORTANT]
> When a page is restored from bfcache, the `pageshow` event fires with `event.persisted === true` *without* a fresh `load`. Reset your per-page metric state on that branch, or a hand-rolled collector will silently attribute the next interaction to the previous page view (`web-vitals` already handles this)[^bfcache].

The Beacon API spec deliberately doesn't pin a number, but the underlying [Fetch spec](https://fetch.spec.whatwg.org/#http-network-or-cache-fetch) caps the **sum of all in-flight `keepalive` request bodies** for a document (its fetch group) at **64 KiB**. Chromium and WebKit enforce this; Firefox only added `fetch` `keepalive` support in version 133. Once the budget is exhausted, `sendBeacon()` returns `false` and a `fetch({ keepalive: true })` request resolves to a network error[^sendbeacon-limit][^huli-sendbeacon]. Always check the return value and have a fallback.

> [!TIP]
> Chromium 135+ ships [`fetchLater()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/fetchLater) — a deferred request that the browser itself sends when the page is destroyed or enters bfcache (or after an `activateAfter` timeout), under its own quota. Treat it as an *optional* future-proofing layer behind a feature detect, not a `sendBeacon` replacement.

### Sampling strategies

RUM produces one event stream per session, plus per-resource and per-interaction streams on top. Capturing 100% of that on a high-traffic site is rarely worth the storage and ingestion cost. Sample stably so each session is either fully captured or fully dropped — random per-event sampling shreds your ability to do session-level joins later.

```typescript title="sampling-strategy.ts" collapse={40-55}
interface SamplingConfig {
  performanceRate: number // 0-1, e.g., 0.1 = 10%
  errorRate: number // Usually 1.0 (100%)
  sessionBased: boolean // Decide once per session
}

class Sampler {
  private config: SamplingConfig
  private sessionDecision: boolean | null = null

  constructor(config: SamplingConfig, sessionId: string) {
    this.config = config
    if (config.sessionBased) {
      // same session ID -> same decision on every page load
      this.sessionDecision = hashToUnit(sessionId) < config.performanceRate
    }
  }

  shouldSample(type: "performance" | "error"): boolean {
    if (type === "error") {
      return this.makeDecision(this.config.errorRate)
    }

    if (this.config.sessionBased && this.sessionDecision !== null) {
      return this.sessionDecision
    }

    return this.makeDecision(this.config.performanceRate)
  }

  private makeDecision(rate: number): boolean {
    return Math.random() < rate
  }
}

// FNV-1a, mapped to [0, 1)
function hashToUnit(input: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < input.length; i++) {
    hash = Math.imul(hash ^ input.charCodeAt(i), 0x01000193)
  }
  return (hash >>> 0) / 2 ** 32
}

const sampler = new Sampler(
  {
    performanceRate: 0.1, // 10% of sessions
    errorRate: 1.0, // 100% of errors
    sessionBased: true,
  },
  sessionId, // the per-session ID used by the collector
)

if (sampler.shouldSample("performance")) {
  collector.record(metrics)
}
```

The main approaches:

| Approach                   | Pros                                        | Cons                                 |
| -------------------------- | ------------------------------------------- | ------------------------------------ |
| Head-based (session start) | Stable per session, simple analysis         | May miss rare interactions           |
| Tail-based (after event)   | Can prioritize errors / slow requests       | More complex, higher initial capture |
| Rate-based (per event)     | Predictable volume                          | Splits sessions, blocks joins        |
| Adaptive (dynamic rate)    | Handles traffic spikes                      | Hard to implement correctly          |

Reasonable starting rates:

- Errors — 100% (always capture)
- Performance metrics — 1–10% session-sampled, depending on traffic
- Session replay — 0.1–1% (heaviest payloads)

### Aggregating percentiles

You cannot average percentiles: the mean of each server's p75 is not the fleet's p75. Either keep raw events and compute at query time (a columnar store handles this well), or keep mergeable summaries per route and time window, such as histograms or quantile sketches, and take the percentile after merging. Always show the sample count next to the number. A p75 over a few dozen visits is noise.

### Attribution for debugging

`LCP = 3.2s` is an alert, not a fix. Attribution data identifies the element, resource, and timing breakdown that produced the value, so the dashboard line you're staring at is actionable.

```typescript title="attribution-collection.ts"
import { onLCP, onINP, onCLS } from "web-vitals/attribution"

function collectWithAttribution(): void {
  onLCP((metric) => {
    const { target, url, timeToFirstByte, resourceLoadDelay, resourceLoadDuration, elementRenderDelay } =
      metric.attribution

    sendMetric({
      name: "LCP",
      value: metric.value,
      attribution: {
        target, // CSS selector string for the LCP element
        url, // resource URL when the LCP is an image, undefined for text LCPs
        ttfb: timeToFirstByte,
        resourceLoadDelay,
        resourceLoadDuration,
        elementRenderDelay,
      },
    })
  })

  onINP((metric) => {
    const { interactionTarget, interactionType, loadState, longAnimationFrameEntries } = metric.attribution

    sendMetric({
      name: "INP",
      value: metric.value,
      attribution: {
        interactionTarget,
        interactionType,
        loadState,
        longFrames: longAnimationFrameEntries.length,
      },
    })
  })

  onCLS((metric) => {
    const { largestShiftTarget, largestShiftTime, largestShiftValue, loadState } = metric.attribution

    sendMetric({
      name: "CLS",
      value: metric.value,
      attribution: {
        shiftTarget: largestShiftTarget, // selector string for the first shifted element
        shiftTime: largestShiftTime,
        shiftValue: largestShiftValue,
        loadState,
      },
    })
  })
}
```

The standard `web-vitals` build is ~3 KB brotli; the attribution build adds ~2 KB on top (measured on 6.2.3). The extra ~2 KB pays for itself the first time you have to chase down a regression — without attribution, you're guessing[^web-vitals-readme].

## Error tracking

### Capturing JavaScript errors

Error tracking needs three handlers (uncaught errors, unhandled rejections and resource-load failures) because no single one covers all of them.

```typescript title="error-tracking.ts" collapse={70-90}
interface ErrorReport {
  type: "runtime" | "resource" | "promise" | "network"
  message: string
  stack?: string
  source?: string
  line?: number
  column?: number
  timestamp: number
  url: string
  userAgent: string
}

class ErrorTracker {
  private endpoint: string
  private buffer: ErrorReport[] = []

  constructor(endpoint: string) {
    this.endpoint = endpoint
    this.setupHandlers()
  }

  private setupHandlers(): void {
    window.onerror = (message, source, line, column, error) => {
      this.report({
        type: "runtime",
        message: String(message),
        stack: error?.stack,
        source,
        line: line ?? undefined,
        column: column ?? undefined,
      })
      return false // don't suppress default handling
    }

    window.addEventListener("unhandledrejection", (event) => {
      this.report({
        type: "promise",
        message: event.reason?.message || String(event.reason),
        stack: event.reason?.stack,
      })
    })

    window.addEventListener(
      "error",
      (event) => {
        if (event.target !== window && event.target instanceof HTMLElement) {
          const target = event.target as HTMLImageElement | HTMLScriptElement | HTMLLinkElement
          this.report({
            type: "resource",
            message: `Failed to load ${target.tagName.toLowerCase()}`,
            source: (target as HTMLImageElement).src || (target as HTMLLinkElement).href,
          })
        }
      },
      true, // capture phase — resource errors don't bubble
    )
  }

  private report(error: Omit<ErrorReport, "timestamp" | "url" | "userAgent">): void {
    const fullError: ErrorReport = {
      ...error,
      timestamp: Date.now(),
      url: location.href,
      userAgent: navigator.userAgent,
    }

    this.buffer.push(fullError)
    this.flush()
  }

  private flush(): void {
    if (this.buffer.length === 0) return

    const payload = JSON.stringify(this.buffer)
    this.buffer = []

    navigator.sendBeacon(this.endpoint, payload)
  }
}
```

Two production gotchas. Errors thrown by scripts from another origin arrive with details stripped (the infamous `Script error.`) unless the tag has [`crossorigin`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/crossorigin) and the server sends matching CORS headers. And a tight error loop will send a beacon per iteration, so cap and deduplicate on the client; the class above does not.

### Stack-trace parsing

Production JavaScript is minified, so raw stack traces are useless on their own. [Source maps](https://web.dev/articles/source-maps) restore original file/line information server-side.

```typescript title="stack-parsing.ts" collapse={45-60}
interface ParsedFrame {
  function: string
  file: string
  line: number
  column: number
}

function parseStackTrace(stack: string): ParsedFrame[] {
  if (!stack) return []

  const lines = stack.split("\n")
  const frames: ParsedFrame[] = []

  const chromeRegex = /at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/
  const firefoxRegex = /(.*)@(.+?):(\d+):(\d+)/

  for (const line of lines) {
    const match = chromeRegex.exec(line) || firefoxRegex.exec(line)

    if (match) {
      frames.push({
        function: match[1] || "<anonymous>",
        file: match[2],
        line: parseInt(match[3], 10),
        column: parseInt(match[4], 10),
      })
    }
  }

  return frames
}
```

On the server, tag each report with the release so that the right map is used, then use the [`source-map`](https://www.npmjs.com/package/source-map) library (or any vendor SDK — Sentry, Datadog, Bugsnag all do this for you) to resolve `bundle.min.js:1:32417` to `src/feature/x.tsx:42:12`.

### Error grouping

Without grouping, every error instance creates a separate alert. Fingerprinting consolidates identical errors into a single issue.

```typescript title="error-grouping.ts"
function generateErrorFingerprint(error: ErrorReport): string {
  const parts = [error.type, normalizeMessage(error.message), error.stack ? getTopFrame(error.stack) : "no-stack"]

  return hashString(parts.join("|"))
}

function normalizeMessage(message: string): string {
  return message
    .replace(/\b(?=[a-f]*\d)[a-f0-9]{8,}\b/gi, "<ID>") // hex IDs, before digits are rewritten
    .replace(/\d+/g, "<N>") // numbers
    .replace(/'[^']+'/g, "'<S>'") // single-quoted strings
    .replace(/"[^"]+"/g, '"<S>"') // double-quoted strings
}

function getTopFrame(stack: string): string {
  const frames = parseStackTrace(stack)
  if (frames.length === 0) return "unknown"

  const top = frames[0]
  // minified bundles are often a single line, so the column is what tells frames apart;
  // symbolicate first if groups must survive across releases
  return `${top.file}:${top.line}:${top.column}`
}

function hashString(str: string): string {
  let hash = 0
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i)
    hash |= 0
  }
  return hash.toString(16)
}
```

## Lab vs field data

| Aspect          | Lab (synthetic)                       | Field (RUM)                     |
| --------------- | ------------------------------------- | ------------------------------- |
| Environment     | Controlled (specific device, network) | Variable (real user conditions) |
| Reproducibility | High                                  | Low                             |
| Metrics         | Load metrics; INP needs interaction   | What users actually experienced |
| Use case        | Development, CI/CD gates              | Production monitoring           |
| Data volume     | One measurement                       | Aggregated across many sessions |
| Attribution     | Full traces                           | Limited (privacy, overhead)     |

### When to use each

Use lab tools ([Lighthouse](https://developer.chrome.com/docs/lighthouse/overview), [WebPageTest](https://www.webpagetest.org/), [DebugBear](https://www.debugbear.com/)) for:

- Pre-deployment validation.
- Regression testing in CI (assert on specific Lighthouse scores or budget files).
- Debugging specific issues against a stable baseline.
- Comparing configurations (CDN settings, image formats, hydration strategies).

Use field data (your RUM, plus [CrUX](https://developer.chrome.com/docs/crux) for industry context) for:

- Understanding real user experience.
- Identifying issues lab doesn't catch (third-party scripts, real device variability, browser engine quirks).
- Monitoring production performance per-route, per-release.
- Correlating performance with business metrics (conversion, bounce, retention).

### The gap

Lab and field measurements regularly disagree by significant margins because:

1. **Device diversity** — lab uses one consistent device profile; users span a 10× CPU range.
2. **Network conditions** — lab throttles to a stable profile; real networks burst, drop, and reconnect.
3. **User behavior** — lab follows a scripted path; users interact unpredictably and trigger latent code paths.
4. **Third-party content** — ads, widgets, and embeds load and behave differently in production traffic patterns.
5. **Cache state** — lab usually tests cold; users often arrive warm.

[As web.dev puts it](https://web.dev/articles/vitals): "While lab measurement is an essential part of delivering great experiences, it is not a substitute for field measurement." Both tools answer different questions; ship both into your workflow.

## The web-vitals library

Google's [`web-vitals`](https://github.com/GoogleChrome/web-vitals) library is the de-facto reference implementation of Core Web Vitals in the browser. Prefer it to the raw APIs because it handles what homegrown collectors usually get wrong:

- **Background-tab detection** — metrics shouldn't include time the page was hidden.
- **bfcache restoration** — resets per-page metric state on `pageshow` with `persisted: true`.
- **Iframe and prerender** considerations.
- **Mobile-specific timing quirks** — particularly around input timing.
- **Final-value semantics** — INP and CLS only finalize on the right lifecycle event.

### Basic usage

```typescript title="web-vitals-setup.ts"
import { onCLS, onINP, onLCP, onFCP, onTTFB } from "web-vitals"

function sendToAnalytics(metric: { name: string; value: number; delta: number; id: string; rating: string }): void {
  const body = JSON.stringify({
    name: metric.name,
    value: metric.value,
    delta: metric.delta,
    id: metric.id,
    rating: metric.rating,
    page: location.pathname,
  })

  navigator.sendBeacon("/api/analytics", body)
}

onCLS(sendToAnalytics)
onINP(sendToAnalytics)
onLCP(sendToAnalytics)
onFCP(sendToAnalytics)
onTTFB(sendToAnalytics)
```

**The `delta` property.** Metrics like CLS update multiple times as new shifts are observed. `delta` is the change since the last report; for analytics platforms that don't support metric updates, sum the deltas client-side or server-side.

**The `id` property.** Stable identifier for this metric instance — use it to deduplicate or aggregate multiple reports for the same page view (CLS in particular).

**Single call per page.** Call each metric function exactly once per page load. Multiple calls create multiple `PerformanceObserver` instances and produce duplicate, conflicting reports.

## Build or buy

### Sentry Performance

- JavaScript SDK instruments `fetch`, XHR, framework components.
- Distributed tracing connects browser spans to backend spans via `sentry-trace` and `baggage` headers; W3C `traceparent` is opt-in (`propagateTraceparent`).
- Web Vitals captured automatically via the `web-vitals` library.
- Release tracking flags performance regressions across deploys.
- Heavy on per-error attribution (source maps, breadcrumbs).

### Datadog RUM

- Lightweight SDK loaded asynchronously.
- Session-based collection with configurable sampling.
- Automatic Core Web Vitals, resource timing, long tasks.
- Session Replay overlay for debugging individual sessions.
- Joins to Datadog APM traces by `trace_id`.

### Vercel Speed Insights

- Small script added through the `@vercel/speed-insights` package (Next.js and other frameworks).
- Sends to Vercel's analytics backend.
- Core Web Vitals with Next.js-specific route attribution.
- Per-route breakdown and per-deploy comparison.

### Specialist and self-hosted

SpeedCurve and Calibre are hosted specialist products. Grafana Faro and a do-it-yourself stack (a collector, a columnar or time-series store such as ClickHouse or TimescaleDB, and Grafana or Superset on top) can be self-hosted. The honest reasons to run your own are data residency, predictable bills and unrestricted access to raw events.

## Quick reference

| Want to capture                       | Use                                                          |
| ------------------------------------- | ------------------------------------------------------------ |
| LCP, INP, CLS, FCP, TTFB              | `web-vitals` library (attribution build for production)      |
| Page-load timing breakdown            | `PerformanceNavigationTiming`                                |
| Per-resource fetch timing             | `PerformanceResourceTiming` (+ `Timing-Allow-Origin` header) |
| Custom feature timing                 | `performance.mark` / `performance.measure`                   |
| Long-running scripts blocking a frame | `PerformanceLongAnimationFrameTiming`                        |
| Specific element render timing        | `PerformanceElementTiming`                                   |
| JS errors                             | `window.onerror` + `unhandledrejection` + capture-phase `error` |

## References

[^cwv-thresholds]: [How the Core Web Vitals metrics thresholds were defined](https://web.dev/articles/defining-core-web-vitals-thresholds) — web.dev.
[^lcp]: [Largest Contentful Paint (LCP)](https://web.dev/articles/lcp) — web.dev. Spec: [W3C Largest Contentful Paint](https://w3c.github.io/largest-contentful-paint/).
[^lcp-stop]: [LCP — When LCP stops](https://web.dev/articles/lcp#when_is_lcp_reported) — web.dev.
[^inp]: [Interaction to Next Paint (INP)](https://web.dev/articles/inp) — web.dev.
[^inp-launch]: [Interaction to Next Paint becomes a Core Web Vital on March 12](https://web.dev/blog/inp-cwv-march-12) — web.dev.
[^inp-90]: ["Chrome usage data shows that 90% of a user's time on a page is spent *after* it loads."](https://web.dev/articles/inp) — web.dev.
[^inp-interactions]: [INP — What's not measured by INP?](https://web.dev/articles/inp#whats-not-measured-by-inp) — web.dev.
[^inp-outliers]: [INP — How is INP calculated?](https://web.dev/articles/inp#how-is-inp-calculated) — web.dev.
[^cls]: [Cumulative Layout Shift (CLS)](https://web.dev/articles/cls) — web.dev.
[^cls-windowing]: [CLS — What is a session window?](https://web.dev/articles/cls#what_is_a_session_window) — web.dev.
[^cls-evolving]: [Evolving the CLS metric](https://web.dev/blog/evolving-cls) — web.dev. Background on the move from cumulative-sum to max-session-window.
[^perf-timeline]: [Performance Timeline Level 2 — `buffered` flag](https://www.w3.org/TR/performance-timeline/#dom-performanceobserverinit-buffered) — W3C.
[^loaf]: [Long Animation Frames API](https://developer.chrome.com/docs/web-platform/long-animation-frames) — Chrome for Developers (covers the LoAF / Long Tasks coexistence).
[^loaf-spec]: [Long Animation Frames API — spec](https://w3c.github.io/long-animation-frames/) — W3C.
[^bfcache]: [Back/forward cache](https://web.dev/articles/bfcache) — web.dev.
[^bfcache-unload]: [`Navigator.sendBeacon()` — Sending analytics at the end of a session](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/sendBeacon#sending_analytics_at_the_end_of_a_session) — MDN.
[^chromium-unload]: [Deprecating the `unload` event](https://developer.chrome.com/docs/web-platform/deprecating-unload) — Chrome for Developers.
[^sendbeacon-limit]: [Fetch standard — `keepalive` and the 64 KiB in-flight ceiling](https://fetch.spec.whatwg.org/#http-network-or-cache-fetch) — WHATWG.
[^huli-sendbeacon]: [The 64 KiB limitation of `navigator.sendBeacon` and its implementation](https://blog.huli.tw/2025/01/06/en/navigator-sendbeacon-64kib-and-source-code/) — engineering deep dive cross-validating browser source.
[^web-vitals-readme]: [`GoogleChrome/web-vitals` — README, "Build options"](https://github.com/GoogleChrome/web-vitals#build-options).
[^web-vitals-inp-attr]: [`GoogleChrome/web-vitals` — `INPAttribution` type definition](https://github.com/GoogleChrome/web-vitals/blob/main/src/types/inp.ts) — current source for the `interactionTarget` / `interactionType` / `inputDelay` / `processingDuration` / `presentationDelay` field set.
