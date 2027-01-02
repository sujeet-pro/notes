---
title: Bundle Splitting Strategies
description: "Route-based, component-level, vendor, and module-federation splitting for shrinking initial JavaScript payloads, with Webpack, Vite, and esbuild configurations, resource-hint sequencing, and HTTP/2 chunk-count trade-offs."
date: 2026-06-11
lastVerified: 2027-01-02
tags: [frontend, performance, "web-vitals", "build-systems", optimization, react]
---
# Bundle Splitting Strategies

Without bundle splitting, users download, parse and execute the entire application before they can use any of it. Splitting loads the code for the current route immediately and defers the rest. Cutting the initial bundle this way (30–60% is a common range) reduces main-thread blocking time and improves [Core Web Vitals](https://web.dev/articles/vitals), most directly [Largest Contentful Paint (LCP)](https://web.dev/articles/lcp) and [Interaction to Next Paint (INP)](https://web.dev/articles/inp).

```mermaid
%% Diagram: Bundle Splitting Reduces Initial Payload By Loading Only What S Needed For The C
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Without Splitting"
        direction TB
        A1[User requests /home] --> A2[Download 2MB bundle]
        A2 --> A3[Parse all code]
        A3 --> A4[Execute all code]
        A4 --> A5[Page interactive: late]
    end

    subgraph "With Splitting"
        direction TB
        B1[User requests /home] --> B2[Download 150KB home chunk]
        B2 --> B3[Parse home code]
        B3 --> B4[Execute home code]
        B4 --> B5[Page interactive: sooner]
        B5 --> B6[Prefetch other routes in background]
    end
```

*Without splitting, the browser pays the full download, parse, and execute cost up front. With splitting, only the current route's chunk is on the critical path; other routes prefetch in the background. The sizes are illustrative.*

## Mental model

Bundle splitting is a **build-time partitioning** that turns one giant request into several smaller, independently cacheable ones. The core insight: users access one route at a time, so they should only pay the download, parse, and compile cost for that route's code.

Three fundamental strategies exist, each addressing a different optimization goal:

1. **Entry splitting** — separate bundles per entry point (multi-page apps, micro-frontends). Each entry gets independent dependency resolution.
2. **Route/component splitting** — use dynamic [`import()`](https://tc39.es/proposal-dynamic-import/) to load code when users navigate or interact. The dominant pattern for SPAs.
3. **Vendor splitting** — isolate `node_modules` into stable chunks. Dependencies change less frequently than application code, so separate chunks raise cache hit rates across deployments.

Four constraints shape every real implementation:

- **Static analysis** — bundlers must determine chunk boundaries at build time. A fully dynamic import path (`import(userInput)`) can't be split.
- **Chunk count** — roughly 10–30 initial chunks is a reasonable heuristic. Too few wastes the cache; too many adds per-request and runtime-resolution overhead, even over HTTP/2.
- **Compression effectiveness** — smaller chunks compress less efficiently than larger ones. A 10KB chunk may only compress 50%; a 100KB chunk often hits 70%+.
- **Prefetch/preload timing** — splitting without intelligent loading creates waterfalls. Prefetching predicted routes and preloading critical resources recovers most of the latency cost.

Build tools sit on a spectrum: Webpack's [SplitChunksPlugin](https://webpack.js.org/plugins/split-chunks-plugin/) offers granular control at the cost of configuration; Vite (built on Rolldown since Vite 8) and Rollup favor convention over configuration with sensible defaults; esbuild prioritizes speed with [deliberately simpler splitting semantics](https://esbuild.github.io/api/#splitting).

## Why bundle size matters

### Browser constraints

JavaScript execution blocks the main thread. Large bundles create measurable user-experience degradation:

- **Parse time**: on a representative mid-tier mobile device (Moto G4-class hardware), parsing 1MB of source JavaScript can take over a second. [^cost-of-js] V8 parses lazily and moves much of parsing and compilation off the main thread, so download and execution now usually dominate, but both still scale with the bytes you ship.
- **Execution time**: module initialization (top-level code, class definitions, side effects) runs synchronously on the main thread. Heavy initialization chains delay interactivity even when the parse itself is cheap.
- **Memory pressure**: each loaded module consumes memory for its AST, compiled bytecode, and runtime objects. On memory-constrained mobile devices, unused code competes with application state for the limited V8 heap.

[^cost-of-js]: The Moto G4 figure is from Cloudflare's [BinaryAST post](https://blog.cloudflare.com/binary-ast/). Addy Osmani's [The Cost of JavaScript in 2019](https://v8.dev/blog/cost-of-javascript-2019) (V8 blog) covers why download and execution time now dominate.

### Performance targets

| Metric                          | Good threshold (75th pct) | Bundle impact                                                    |
| ------------------------------- | ------------------------- | ---------------------------------------------------------------- |
| [LCP](https://web.dev/articles/lcp)  (Largest Contentful Paint)  | ≤ 2.5s                    | A render-blocking JS bundle delays paint; smaller initial JS = faster LCP. |
| [INP](https://web.dev/articles/inp)  (Interaction to Next Paint) | ≤ 200ms                   | Long tasks from oversized chunks block input handling; INP replaced FID as a Core Web Vital on 2024-03-12. |
| [TBT](https://web.dev/articles/tbt) (Total Blocking Time, lab)   | ≤ 200ms                   | Lab proxy for INP; tracks total ms of long tasks during load. Use instead of TTI, which was [removed from Lighthouse 10](https://developer.chrome.com/blog/lighthouse-10-0). |

**Rule of thumb**: keep initial JavaScript under ~100KB gzipped for mobile-first applications. This is a budget heuristic rather than a measured law; the [Cost of JavaScript](https://v8.dev/blog/cost-of-javascript-2019) guidance is to avoid large bundles and split once one exceeds roughly 50–100KB.

### Scale factors

Illustrative ranges for orientation, not benchmark results:

| Application Type | Without Splitting | With Splitting | Reduction |
| ---------------- | ----------------- | -------------- | --------- |
| Marketing site   | 50-100KB          | 20-40KB        | 40-60%    |
| Dashboard SPA    | 500KB-1MB         | 100-200KB      | 60-80%    |
| E-commerce       | 1-2MB             | 200-400KB      | 70-80%    |
| Complex SaaS     | 2-5MB             | 300-600KB      | 80-90%    |

## Splitting strategies

### Route-based splitting

Each route in the application becomes a separate chunk. When users navigate, the router triggers a dynamic import that loads the route's code on demand.

```typescript title="route-based-splitting.tsx" collapse={1-5,36-46}
import { lazy, Suspense } from 'react';
import { createBrowserRouter } from 'react-router';
import { RouterProvider } from 'react-router/dom';

// Dynamic imports create separate chunks at build time
// Webpack names chunks based on the file path or magic comments
const Home = lazy(() => import('./pages/Home'));
const Dashboard = lazy(() => import('./pages/Dashboard'));
const Settings = lazy(() => import('./pages/Settings'));
const Analytics = lazy(() =>
  import(/* webpackChunkName: "analytics" */ './pages/Analytics')
);

const router = createBrowserRouter([
  {
    path: '/',
    element: (
      <Suspense fallback={<PageSkeleton />}>
        <Home />
      </Suspense>
    ),
  },
  {
    path: '/dashboard',
    element: (
      <Suspense fallback={<PageSkeleton />}>
        <Dashboard />
      </Suspense>
    ),
  },
  // Additional routes...
]);

function App() {
  return <RouterProvider router={router} />;
}
```

The mechanics:

- Dynamic [`import()`](https://tc39.es/proposal-dynamic-import/) returns a Promise that resolves to the module namespace.
- Bundlers perform static analysis on the import expression to identify chunk boundaries.
- Each `import()` call becomes a separate chunk in the build output (or is merged into a shared chunk by `splitChunks`).
- React's [`lazy()`](https://react.dev/reference/react/lazy) integrates that Promise with `<Suspense>` boundaries; pair it with an Error Boundary so a failed chunk fetch (network blip, deploy that invalidated old hashes) doesn't crash the route silently.

How frameworks expose it:

| Framework    | Mechanism                      | Configuration                              |
| ------------ | ------------------------------ | ------------------------------------------ |
| Next.js      | Automatic per-page splitting   | Zero config; each `pages/*.tsx` is a chunk |
| React Router | `lazy()` + `Suspense`          | Manual setup per route                     |
| Vue Router   | `() => import('./Page.vue')`   | Built into router config                   |
| Angular      | `loadChildren` in route config | Built into router module                   |
| SvelteKit    | `+page.svelte` convention      | Automatic per-route                        |

Rough expectations, not measurements:

| Metric             | Value                        |
| ------------------ | ---------------------------- |
| Typical reduction  | 30-60% of initial bundle     |
| Chunk count        | 1 per route + shared chunks  |
| Navigation latency | 50-200ms for chunk fetch     |
| Caching            | Unchanged routes stay cached |

It fits:

- SPAs with distinct route boundaries
- Applications where users typically access a subset of features
- Progressive disclosure patterns (landing → dashboard → settings)

The costs:

- Navigation delay for first visit to each route
- Requires Suspense boundaries for loading states
- Shared dependencies across routes need vendor splitting

### Component-level splitting

Heavy components within a route are split and loaded on demand—triggered by user interaction or visibility rather than navigation.

```typescript title="component-splitting.tsx" collapse={1-3,28-35}
import { lazy, Suspense, useState } from 'react';

// Heavy visualization library only loads when chart is rendered
const AnalyticsChart = lazy(() =>
  import(/* webpackChunkName: "chart" */ './AnalyticsChart')
);

// Rich text editor loads when user clicks "Edit"
const RichTextEditor = lazy(() =>
  import(/* webpackChunkName: "editor" */ './RichTextEditor')
);

function Dashboard() {
  const [showChart, setShowChart] = useState(false);
  const [editing, setEditing] = useState(false);

  return (
    <div>
      <button onClick={() => setShowChart(true)}>Show Analytics</button>

      {showChart && (
        <Suspense fallback={<ChartSkeleton />}>
          <AnalyticsChart data={analyticsData} />
        </Suspense>
      )}

      <button onClick={() => setEditing(true)}>Edit Content</button>

      {editing && (
        <Suspense fallback={<EditorSkeleton />}>
          <RichTextEditor content={content} />
        </Suspense>
      )}
    </div>
  );
}
```

Typical candidates (sizes are approximate and vary by version and import style):

| Component Type    | Example Libraries      | Typical Size |
| ----------------- | ---------------------- | ------------ |
| Rich text editors | Slate, TipTap, Quill   | 100-300KB    |
| Charting          | D3, Chart.js, Recharts | 50-200KB     |
| Code editors      | Monaco, CodeMirror     | 500KB-2MB    |
| PDF viewers       | pdf.js                 | 400-600KB    |
| Maps              | Mapbox, Google Maps    | 100-500KB    |
| Markdown          | marked + highlight.js  | 50-150KB     |

Ways to trigger the load:

1. **User interaction**: Load when user clicks a button or tab
2. **Intersection Observer**: Load when component scrolls into viewport
3. **Hover intent**: Prefetch on hover, load on click
4. **Idle callback**: Load during browser idle time

```typescript title="intersection-observer-loading.tsx" collapse={1-5,25-30}
import { lazy, Suspense, useEffect, useRef, useState } from 'react';

const HeavyComponent = lazy(() => import('./HeavyComponent'));

function LazyOnVisible({ children }: { children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [isVisible, setIsVisible] = useState(false);

  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setIsVisible(true);
          observer.disconnect();
        }
      },
      { rootMargin: '200px' } // Start loading 200px before visible
    );

    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={ref}>
      {isVisible ? children : <Placeholder />}
    </div>
  );
}
```

The costs:

- Additional network requests on user interaction
- Requires careful loading state design
- Can feel slow without prefetching

### Vendor splitting

Third-party dependencies (`node_modules`) are extracted into separate chunks. Application code changes frequently; dependencies don't. Separate chunks maximize cache efficiency.

```javascript title="webpack.config.js - vendor splitting" collapse={1-8,30-40}
// webpack.config.js
module.exports = {
  optimization: {
    splitChunks: {
      chunks: "all",
      cacheGroups: {
        // Framework chunks (React, Vue, etc.) - very stable
        framework: {
          test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/,
          name: "framework",
          priority: 40,
          enforce: true,
        },
        // Large libraries get their own chunks
        vendors: {
          test: /[\\/]node_modules[\\/]/,
          name(module) {
            // Get library name for chunk naming
            const match = module.context.match(/[\\/]node_modules[\\/](.*?)([\\/]|$)/)
            const packageName = match ? match[1] : "vendors"
            return `vendor-${packageName.replace("@", "")}`
          },
          priority: 20,
          minSize: 50000, // Only split if > 50KB
        },
        // Shared application code
        commons: {
          name: "commons",
          minChunks: 2, // Used by at least 2 chunks
          priority: 10,
        },
      },
    },
  },
}
```

webpack 5 `SplitChunksPlugin` defaults in production mode: [^split-chunks]

| Option               | Default   | Effect                                                    |
| -------------------- | --------- | --------------------------------------------------------- |
| `chunks`             | `'async'` | Only split async imports; set to `'all'` to also split sync ones. |
| `minSize`            | 20000     | Only create chunks larger than 20KB.                      |
| `maxSize`            | 0         | No upper limit (set a value to force a max chunk size).   |
| `minChunks`          | 1         | A module must be shared by N chunks to be split out.      |
| `maxAsyncRequests`   | 30        | Max parallel requests for on-demand loads.                |
| `maxInitialRequests` | 30        | Max parallel requests for an entry point.                 |

[^split-chunks]: [SplitChunksPlugin — webpack documentation](https://webpack.js.org/plugins/split-chunks-plugin/). The `maxAsyncRequests` / `maxInitialRequests` defaults were raised from `5` / `3` (v4) to `30` / `30` in [Webpack 5](https://webpack.js.org/blog/2020-10-10-webpack-5-release/), reflecting HTTP/2's lower per-request overhead.

In Vite 8:

```javascript title="vite.config.js - chunk groups"
// vite.config.js (Vite 8+)
// The object form of Rollup's `manualChunks` no longer works with Rolldown,
// and the function form is deprecated.
export default {
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          // Group related dependencies
          groups: [
            { name: "vendor-react", test: /node_modules[\\/](react|react-dom|react-router|scheduler)[\\/]/, priority: 30 },
            { name: "vendor-ui", test: /node_modules[\\/]@radix-ui[\\/]/, priority: 20 },
            { name: "vendor-utils", test: /node_modules[\\/](lodash-es|date-fns)[\\/]/, priority: 10 },
          ],
        },
      },
    },
  },
}
```

The cache benefit:

Assume weekly deployments where application code changes every release but the vendor graph is touched roughly monthly (the percentages are illustrative):

| Strategy        | Cache hit rate (per deploy)        | Bandwidth saved on repeat visits |
| --------------- | ---------------------------------- | -------------------------------- |
| Single bundle   | 0% (any change invalidates)        | 0%                               |
| App + vendors   | ~70% (vendors rarely change)       | 40–60%                           |
| Granular chunks | ~85% (only changed chunks re-load) | 60–80%                           |

The mechanism is content-hash naming: webpack's `[contenthash]` (or Vite's default chunk hashing) keeps a chunk's filename stable as long as its bytes are stable, so the browser cache hits across deploys that didn't change those bytes.

```mermaid
%% Diagram: Vendor Cache Lifecycle Across Deployments
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph deploy_v1["Deploy v1"]
        direction TB
        A1["app.HASH1.js"]
        V1["vendor-react.HASH_R1.js"]
        U1["vendor-ui.HASH_U1.js"]
    end
    subgraph cache["Browser HTTP cache"]
        direction TB
        C1["app.HASH1.js"]
        CV["vendor-react.HASH_R1.js"]
        CU["vendor-ui.HASH_U1.js"]
    end
    subgraph deploy_v2["Deploy v2 - app code only changed"]
        direction TB
        A2["app.HASH2.js"]
        V2["vendor-react.HASH_R1.js"]
        U2["vendor-ui.HASH_U1.js"]
    end
    A1 --> C1
    V1 --> CV
    U1 --> CU
    A2 -.->|miss - fetch| cache
    V2 -.->|hit - reuse| cache
    U2 -.->|hit - reuse| cache
```

*When only application code changes, the app chunk's content hash flips and refetches; vendor and UI chunks keep their hashes and serve from the HTTP cache.*

The costs:

- More HTTP requests (mitigated by HTTP/2)
- Configuration complexity
- Chunk naming affects cache keys

### Module Federation

Multiple applications share code at runtime. Each application builds independently but can consume modules from other builds dynamically.

```javascript title="webpack.config.js - module federation" collapse={1-5,25-35}
// Host application webpack.config.js
const { ModuleFederationPlugin } = require("webpack").container

module.exports = {
  plugins: [
    new ModuleFederationPlugin({
      name: "host",
      remotes: {
        // Load dashboard app's exposed modules at runtime
        dashboard: "dashboard@https://dashboard.example.com/remoteEntry.js",
        analytics: "analytics@https://analytics.example.com/remoteEntry.js",
      },
      shared: {
        react: { singleton: true, requiredVersion: "^19.0.0" },
        "react-dom": { singleton: true, requiredVersion: "^19.0.0" },
      },
    }),
  ],
}

// Remote application webpack.config.js
module.exports = {
  plugins: [
    new ModuleFederationPlugin({
      name: "dashboard",
      filename: "remoteEntry.js",
      exposes: {
        "./DashboardWidget": "./src/DashboardWidget",
      },
      shared: {
        react: { singleton: true },
        "react-dom": { singleton: true },
      },
    }),
  ],
}
```

Use cases:

- Micro-frontends with independent deployment
- Platform teams providing shared components
- A/B testing different component versions
- White-label applications with customizable modules

The costs:

- Runtime dependency resolution adds latency
- Version conflicts require careful management
- Build configuration complexity
- Debugging across federated boundaries is harder

Spotify is often cited for micro-frontends, but that describes its earlier design: the 2012 web player isolated each view in its own iframe so teams could release independently. Duplicated JavaScript and CSS and the difficulty of maintaining isolated views led Spotify to [rewrite it as a single React application](https://engineering.atspotify.com/2019/3/building-spotifys-new-web-player), which later became the [shared codebase for the desktop app](https://engineering.atspotify.com/2021/04/building-the-future-of-our-desktop-apps). Neither design used Module Federation. Treat federation as an answer to an organisational constraint, not a default.

### Decision matrix

| Factor               | Route Splitting | Component Splitting | Vendor Splitting | Module Federation |
| -------------------- | --------------- | ------------------- | ---------------- | ----------------- |
| Setup complexity     | Low             | Low                 | Medium           | High              |
| Build config changes | Minimal         | Minimal             | Moderate         | Significant       |
| Runtime overhead     | Low             | Low                 | None             | Medium            |
| Cache benefits       | Medium          | Medium              | High             | High              |
| Team scalability     | Good            | Good                | Good             | Excellent         |
| Best for             | SPAs            | Heavy components    | All apps         | Micro-frontends   |

### Choosing

```mermaid
%% Diagram: Diagram 1
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A[Need bundle splitting] --> B{Multiple teams or independent deploys?}
    B -->|Yes| C[Module Federation]
    B -->|No| D{App type}
    D -->|SPA| E[Route-based splitting]
    D -->|MPA| F[Entry point splitting]
    E --> G{Heavy components on some routes?}
    G -->|Yes| H[Add component splitting]
    G -->|No| I[No component splitting]
    F --> J{Large shared deps?}
    J -->|Yes| K[Add vendor splitting]
    J -->|No| L[Entry splitting only]
    H --> K
    I --> K
```

*Pick by deployment topology first (multi-team → Module Federation), then by app shape (SPA → route splitting), then layer vendor splitting on top to recover cache efficiency.*

## Loading split chunks: resource hints

Splitting code creates smaller initial bundles but introduces latency when loading subsequent chunks. Resource hints recover this latency by warming caches and the module map before the chunks are imported. Four mechanisms matter for splitting strategies; pick by where in the lifecycle you can act.

### The four hints

| Hint            | Where it lives                                  | Priority | What the browser does                                                                 | Use case                                          |
| --------------- | ----------------------------------------------- | -------- | ------------------------------------------------------------------------------------- | ------------------------------------------------- |
| [`prefetch`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/prefetch)      | `<link>` in HTML                                | Lowest   | Fetch during idle time, store in HTTP cache.                                          | Next navigation, predicted routes.                |
| [`preload`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/preload)       | `<link>` in HTML or `Link:` HTTP header         | High     | Fetch immediately at the declared priority; **does not parse or execute**.            | Current page critical resources discovered late.  |
| [`modulepreload`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/modulepreload) | `<link>` in HTML                                | High     | Fetch, parse, compile, and store in the document's module map.                        | ES modules that will be imported soon.            |
| [Early Hints (HTTP `103`)](https://datatracker.ietf.org/doc/html/rfc8297) | `Link:` headers in an interim `103` response    | High     | Treats the `Link:` header as `preload` / `preconnect` *before* the final response arrives. | Server think-time during DB / template work.      |

```html title="resource-hints.html"
<!-- Prefetch: load during idle for predicted next navigation -->
<link rel="prefetch" href="/chunks/dashboard-abc123.js" />

<!-- Preload: critical for current page, load immediately -->
<link rel="preload" href="/chunks/hero.js" as="script" />

<!-- Modulepreload: ES module — fetched, parsed, compiled, kept in the module map -->
<link rel="modulepreload" href="/chunks/analytics-module.js" />
```

The difference that matters: `modulepreload` is the only hint that performs parse + compile and stores the result in the module map, so a later `import()` needs no network fetch (it still returns a Promise). `preload` only warms the HTTP cache; the module is still parsed on first import. [^modulepreload]

[^modulepreload]: MDN, [`<link rel="modulepreload">`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/modulepreload); web.dev, [Preload modules](https://web.dev/articles/modulepreload). The behavior is normative in the [HTML Living Standard](https://html.spec.whatwg.org/multipage/links.html#link-type-modulepreload).

```mermaid
%% Diagram: Resource Hints Timing
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant B as Browser
    participant N as Network
    participant V8 as JS engine
    Note over B,V8: preload (high prio, fetch only)
    B->>N: GET chunk.js
    N-->>B: bytes
    Note over B: HTTP cache, not parsed
    B->>V8: parse + compile on first import
    Note over B,V8: modulepreload (high prio, fetch + parse)
    B->>N: GET module.js
    N-->>B: bytes
    B->>V8: parse, compile, store in module map
    Note over B: import() needs no fetch
    Note over B,V8: prefetch (idle prio, fetch only)
    B-->>N: GET next-route.js
    N-->>B: bytes during idle
    Note over B: warm cache for next nav
```

*preload warms the HTTP cache only; modulepreload also parses and compiles into the module map; prefetch defers the fetch to browser idle time.*

### Early Hints (HTTP 103) and the death of HTTP/2 push

Early Hints, defined in [RFC 8297](https://datatracker.ietf.org/doc/html/rfc8297), let the server emit an interim `103 Early Hints` response carrying `Link:` headers (`rel=preload`, `rel=preconnect`, etc.) **before** it has produced the final `200 OK`. The browser treats those headers exactly as if they had appeared at the top of the eventual document, but the network transfer starts during what would otherwise be wasted server think-time (database queries, template rendering, edge-to-origin round-trips). [^early-hints]

This matters for splitting because the *route's* critical chunks — the framework chunk, the route bundle, fonts — can begin downloading before the HTML even reaches the browser, eliminating a discovery round-trip without resorting to `<link rel="preload">` injected into a server-rendered shell.

```http title="103 Early Hints (illustrative)"
HTTP/2 103 Early Hints
Link: </assets/framework.HASH.js>; rel=preload; as=script; crossorigin
Link: </assets/route-dashboard.HASH.js>; rel=modulepreload
Link: <https://fonts.gstatic.com>; rel=preconnect

HTTP/2 200 OK
Content-Type: text/html
...
```

Production status (2027-01):

- Chrome and Edge act on `preconnect` and `preload` hints (since version 103), Firefox does too (`preconnect` since 120, `preload` / `modulepreload` since 123), and Safari 17+ honors only `preconnect`. See [Chrome's browser-support table](https://developer.chrome.com/docs/web-platform/early-hints); it does not list `modulepreload` for Chrome, so don't rely on that hint outside Firefox.
- Cloudflare can [generate `103` responses at the edge from `preload` / `preconnect` `Link:` headers](https://developers.cloudflare.com/cache/advanced-configuration/early-hints/) on your `200` responses, the cheapest way to adopt without origin changes. Fastly can send them from VCL with [`early_hints`](https://www.fastly.com/documentation/reference/vcl/functions/tls-and-http/early-hints).
- Keep the hint set small — 3 to 8 truly critical chunks. The browser still has to fetch them on a cold connection, and oversized hint sets crowd out the HTML itself.

> [!IMPORTANT]
> Early Hints are the recommended replacement for HTTP/2 server push, which Chrome disabled by default in [Chrome 106 (September 2022)](https://developer.chrome.com/blog/removing-push) after measuring net-negative real-world performance. Push lost the race because the server could not know what was already in the client's HTTP cache; Early Hints sidesteps that by letting the *client* decide what to fetch.

[^early-hints]: [RFC 8297 — An HTTP Status Code for Indicating Hints](https://datatracker.ietf.org/doc/html/rfc8297); MDN, [`103 Early Hints`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/103); Cloudflare, [Early Hints: How Cloudflare can improve website load times by 30%](https://blog.cloudflare.com/early-hints/). HTTP/2 push removal context: [Removing HTTP/2 Server Push from Chrome](https://developer.chrome.com/blog/removing-push).

### webpack magic comments

Webpack uses special comments to control chunk behavior:

```typescript title="webpack-magic-comments.ts"
// Named chunk for better cache keys and debugging
import(/* webpackChunkName: "dashboard" */ "./Dashboard")

// Prefetch: load during idle (for predicted navigation)
import(/* webpackPrefetch: true */ "./Settings")

// Preload: load in parallel with current chunk (rare)
import(/* webpackPreload: true */ "./CriticalModal")

// Combined
import(
  /* webpackChunkName: "analytics" */
  /* webpackPrefetch: true */
  "./Analytics"
)

// Specify loading mode
import(/* webpackMode: "lazy" */ "./LazyModule") // Default
import(/* webpackMode: "eager" */ "./EagerModule") // No separate chunk
```

With a prefetch comment, webpack injects `<link rel="prefetch">` tags into `<head>` *after the parent chunk has finished loading*; the browser then fetches at lowest priority during idle time. [^webpack-prefetch]

With a preload comment, webpack injects `<link rel="preload">` tags alongside the parent chunk request, racing the resource at high priority. Use sparingly — preloading non-critical resources competes with the actually-critical ones for bandwidth and main-thread attention.

[^webpack-prefetch]: Webpack's [Prefetching/Preloading modules](https://webpack.js.org/guides/code-splitting/#prefetchingpreloading-modules) guide covers the injection rules; `webpackPreload` only takes effect for chunks reachable from a non-entry parent.

### Framework prefetching

Next.js does it automatically:

```typescript title="next-prefetch.tsx"
import Link from 'next/link';

// Prefetch is automatic on viewport intersection (production only)
<Link href="/dashboard">Dashboard</Link>

// Disable prefetch for rarely-used links
<Link href="/admin" prefetch={false}>Admin</Link>

// Programmatic prefetch
import { useRouter } from 'next/navigation';
const router = useRouter();
router.prefetch('/dashboard');
```

In React Router you wire it up:

```typescript title="react-router-prefetch.tsx" collapse={1-5,25-35}
import { useEffect } from 'react';
import { Link, useLocation } from 'react-router';

// Prefetch on hover
function PrefetchLink({ to, children }: { to: string; children: React.ReactNode }) {
  const prefetch = () => {
    // Trigger the dynamic import without rendering
    if (to === '/dashboard') {
      import('./pages/Dashboard');
    } else if (to === '/settings') {
      import('./pages/Settings');
    }
  };

  return (
    <Link to={to} onMouseEnter={prefetch} onFocus={prefetch}>
      {children}
    </Link>
  );
}

// Prefetch likely next routes based on current route
function usePrefetchPredicted() {
  const location = useLocation();

  useEffect(() => {
    if (location.pathname === '/') {
      // Users on home often go to dashboard
      import('./pages/Dashboard');
    } else if (location.pathname === '/dashboard') {
      // Dashboard users often check settings
      import('./pages/Settings');
    }
  }, [location.pathname]);
}
```

### Prefetching on visibility

Prefetch chunks when their trigger elements become visible:

```typescript title="intersection-prefetch.ts" collapse={1-3}
function prefetchOnVisible(selector: string, importFn: () => Promise<unknown>) {
  const elements = document.querySelectorAll(selector)

  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          importFn().catch(() => {}) // Prefetch, ignore errors
          observer.unobserve(entry.target)
        }
      })
    },
    { rootMargin: "200px" },
  )

  elements.forEach((el) => observer.observe(el))
  return () => observer.disconnect()
}

// Usage: prefetch analytics chunk when link is visible
prefetchOnVisible('[href="/analytics"]', () => import("./pages/Analytics"))
```

### Prefetch strategies

The latency figures are illustrative and depend on chunk size and network:

| Strategy            | Latency Improvement | Bandwidth Cost            | Implementation       |
| ------------------- | ------------------- | ------------------------- | -------------------- |
| No prefetch         | 0ms                 | 0                         | -                    |
| Hover prefetch      | 100-300ms           | Low (on interaction)      | Manual               |
| Viewport prefetch   | 200-500ms           | Medium (visible links)    | IntersectionObserver |
| Predictive prefetch | 300-1000ms          | Higher (predicted routes) | Analytics-driven     |
| Aggressive prefetch | Full (no latency)   | Highest (all routes)      | Simple but wasteful  |

## Bundle analysis

Before optimizing, measure. Bundle analyzers visualize chunk contents, revealing:

- Unexpectedly large dependencies
- Duplicate modules across chunks
- Unused exports (tree-shaking failures)
- Missing code splitting opportunities

### webpack-bundle-analyzer

```javascript title="webpack.config.js - bundle analyzer" collapse={1-3}
const BundleAnalyzerPlugin = require("webpack-bundle-analyzer").BundleAnalyzerPlugin

module.exports = {
  plugins: [
    new BundleAnalyzerPlugin({
      analyzerMode: "static", // Generate HTML file
      reportFilename: "bundle-report.html",
      openAnalyzer: false,
      generateStatsFile: true,
      statsFilename: "bundle-stats.json",
    }),
  ],
}
```

What to look for:

| Pattern           | Problem                   | Solution                           |
| ----------------- | ------------------------- | ---------------------------------- |
| Single huge chunk | No splitting              | Add route/component splitting      |
| Moment.js (~390KB min., ~80KB gzip) | Full library with locales | Replace with date-fns or dayjs     |
| Lodash (70KB)     | Full library              | Use lodash-es with tree shaking    |
| Duplicated React  | Multiple versions         | Resolve alias in config            |
| Large polyfills   | Targeting old browsers    | Adjust browserslist, use core-js 3 |

### Vite and Rollup

```javascript title="vite.config.js - bundle visualization"
import { visualizer } from "rollup-plugin-visualizer"

export default {
  plugins: [
    visualizer({
      filename: "bundle-analysis.html",
      gzipSize: true,
      brotliSize: true,
    }),
  ],
}
```

### Chrome DevTools Coverage

1. Open DevTools → More Tools → Coverage
2. Click reload button to start instrumenting
3. Interact with the page
4. Review unused JavaScript percentage

Reading the result:

- Gray = unused bytes (candidates for splitting or removal)
- Green = used bytes

Coverage shows runtime usage for one session. Code that handles edge cases or error states may appear "unused" but is still necessary.

### Budget enforcement

Set bundle size budgets that fail builds when exceeded. webpack's `performance` limits compare emitted (uncompressed) bytes, so the gzip budgets in the table below need a tool that measures compressed size, such as `size-limit`:

```javascript title="webpack.config.js - performance budgets"
module.exports = {
  performance: {
    maxAssetSize: 250000, // 250KB per chunk
    maxEntrypointSize: 400000, // 400KB for entry points
    hints: "error", // Fail build on violation
  },
}
```

Starting budgets (heuristics; tune to your users' devices):

| Application Type | Entry Point | Per Chunk  |
| ---------------- | ----------- | ---------- |
| Marketing site   | 100KB gzip  | 50KB gzip  |
| SPA              | 150KB gzip  | 75KB gzip  |
| Complex app      | 250KB gzip  | 100KB gzip |

## Build tool configuration

### Webpack 5

```javascript title="webpack.config.js - complete splitting setup" collapse={1-10,55-65}
const path = require("path")

module.exports = {
  mode: "production",
  entry: {
    main: "./src/index.tsx",
  },
  output: {
    filename: "[name].[contenthash].js",
    chunkFilename: "[name].[contenthash].chunk.js",
    path: path.resolve(__dirname, "dist"),
    clean: true,
  },
  optimization: {
    splitChunks: {
      chunks: "all",
      maxInitialRequests: 25,
      minSize: 20000,
      cacheGroups: {
        // React ecosystem - very stable
        framework: {
          test: /[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/,
          name: "framework",
          chunks: "all",
          priority: 40,
        },
        // UI libraries
        ui: {
          test: /[\\/]node_modules[\\/](@radix-ui|@headlessui|framer-motion)[\\/]/,
          name: "vendor-ui",
          chunks: "all",
          priority: 30,
        },
        // Remaining node_modules
        vendors: {
          test: /[\\/]node_modules[\\/]/,
          name: "vendors",
          chunks: "all",
          priority: 20,
        },
        // Shared app code
        common: {
          name: "common",
          minChunks: 2,
          priority: 10,
          reuseExistingChunk: true,
        },
      },
    },
    // Extract webpack runtime for better caching
    runtimeChunk: "single",
  },
}
```

### Vite 8

```typescript title="vite.config.ts - complete splitting setup" collapse={1-5,30-40}
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"

export default defineConfig({
  plugins: [react()],
  build: {
    target: "es2020",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // Framework chunk (exact package folders, so react-* libraries don't match)
            { name: "framework", test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            // UI library chunk
            { name: "vendor-ui", test: /node_modules[\\/](@radix-ui|@headlessui)[\\/]/, priority: 20 },
            // Utility libraries
            { name: "vendor-utils", test: /node_modules[\\/](lodash-es|date-fns)[\\/]/, priority: 10 },
          ],
          // Rolldown handles the remaining splitting
        },
        // Consistent chunk naming
        chunkFileNames: "assets/[name]-[hash].js",
        entryFileNames: "assets/[name]-[hash].js",
      },
    },
    // Enable CSS code splitting
    cssCodeSplit: true,
  },
})
```

### esbuild

```typescript title="esbuild.config.ts" collapse={1-5,20-25}
import * as esbuild from "esbuild"

await esbuild.build({
  entryPoints: ["src/index.tsx"],
  bundle: true,
  // Required for code splitting
  splitting: true,
  format: "esm", // Required when splitting is enabled
  outdir: "dist",
  // Chunk naming
  chunkNames: "chunks/[name]-[hash]",
  entryNames: "[name]-[hash]",
  // Minimize output
  minify: true,
  // Target modern browsers
  target: ["es2020", "chrome90", "firefox90", "safari14"],
})
```

esbuild's limits: [^esbuild-splitting]

- Code splitting **requires** `format: 'esm'`; CJS / IIFE outputs cannot be split.
- The feature is officially "work in progress", with a documented ordering issue for `import` statements across split chunks; treat it as production-suitable only after testing your build.
- No equivalent to webpack's `splitChunks` cache groups; chunk boundaries are inferred automatically and not directly tunable.
- Each dynamic `import()` target becomes an additional entry point, which can produce many small chunks for highly granular dynamic imports.

[^esbuild-splitting]: [esbuild API — splitting](https://esbuild.github.io/api/#splitting). The `esm`-only requirement and "work in progress" labeling are still current as of esbuild 0.28.x.

### Turbopack (Next.js 16+)

Turbopack handles splitting automatically in Next.js:

```typescript title="next.config.ts"
import type { NextConfig } from "next"

const nextConfig: NextConfig = {
  // Turbopack is the default bundler from Next.js 16
  // No explicit code splitting config needed
  experimental: {
    // Fine-tune package imports for tree shaking
    // lodash-es, date-fns and many icon sets are already optimized by default
    optimizePackageImports: ["@company/ui", "@icons-pack/react-simple-icons"],
  },
}

export default nextConfig
```

What you get without configuration:

- A chunk per route in `pages/` or `app/`, with shared dependencies and the framework runtime split out for cache stability.
- Prefetching for [`<Link>`](https://nextjs.org/docs/app/api-reference/components/link) targets in the viewport (production only).
- Server Components that keep server-only code out of the client bundle.

The trade-off of convention is a smaller escape hatch: if your split does not follow the file system, you are back to dynamic imports inside route segments.

## Edge cases and gotchas

### Static analysis of dynamic imports

Bundlers analyze import paths at build time. Fully dynamic paths prevent splitting:

```typescript title="dynamic-import-analysis.ts"
// WORKS: Bundler creates chunk for each page
const pages = {
  home: () => import("./pages/Home"),
  about: () => import("./pages/About"),
  contact: () => import("./pages/Contact"),
}

// WORKS: Template literal with static prefix
// Creates chunks for all files matching the pattern
const loadPage = (name: string) => import(`./pages/${name}.tsx`)

// DOES NOT WORK: Fully dynamic path
const userPath = getUserInput()
import(userPath) // Bundler cannot analyze at build time
```

When using ``import(`./pages/${name}.tsx`)``, Webpack creates a chunk for every file matching `./pages/*.tsx`. This is called a [context module](https://webpack.js.org/guides/dependency-management/#requirecontext) — the bundler statically enumerates the matching files at build time.

### Circular dependencies

Circular dependencies can prevent proper chunk splitting:

```typescript title="circular-dependency-problem.ts"
// moduleA.ts
import { helperB } from "./moduleB"
export const helperA = () => helperB()

// moduleB.ts
import { helperA } from "./moduleA"
export const helperB = () => helperA()

// Bundler may merge these into single chunk to resolve cycle
```

Find them with `madge` or `dpdm` to identify circular dependencies:

```bash
npx madge --circular src/
```

### Tree shaking

Code splitting and tree shaking work together, but order matters:

1. Tree shaking removes unused exports
2. Code splitting divides remaining code into chunks

Side effects can prevent tree shaking:

```typescript title="side-effects-problem.ts"
// This module has side effects (modifies global state on import)
import "./analytics-init" // Always included even if unused

// In package.json, "sideEffects": false promises that no module has side effects,
// so the bare import above could be dropped. List the files that do instead:
// "sideEffects": ["./src/analytics-init.ts"]
```

### CSS-in-JS

Runtime CSS-in-JS libraries (styled-components, Emotion) keep styles inside the JavaScript module, so they split with it. Server-side or build-time extraction can instead gather styles into a critical or global stylesheet that no longer follows the chunk:

```typescript title="css-in-js-splitting.tsx" collapse={1-3}
import styled from "styled-components"

// At runtime these rules travel with whichever chunk holds this module
const StyledButton = styled.button`
  background: blue;
  color: white;
`

// Lazy load the component - check extraction keeps its CSS out of the main stylesheet
const LazyComponent = lazy(() => import("./StyledComponent"))
```

Check what your SSR/extraction step emits per chunk, or use CSS Modules for components that need reliable CSS splitting.

### SSR hydration mismatches

Server-rendered HTML must match client-rendered output. Code-split components that render different content based on browser APIs cause mismatches:

```typescript title="ssr-mismatch.tsx" collapse={1-3}
import { lazy, Suspense, useEffect, useState } from 'react';

// Problem: window is undefined on server
const ClientOnlyChart = lazy(() => import('./Chart'));

function Dashboard() {
  // This causes hydration mismatch
  return (
    <Suspense fallback={<div>Loading...</div>}>
      {typeof window !== 'undefined' && <ClientOnlyChart />}
    </Suspense>
  );
}

// Solution: Use useEffect for client-only rendering
function SafeDashboard() {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  return (
    <Suspense fallback={<div>Loading...</div>}>
      {mounted && <ClientOnlyChart />}
    </Suspense>
  );
}
```

### HTTP/2 and chunk count

HTTP/2 multiplexes requests over one connection, but the number of concurrent streams is limited. The limit is the *server's* `SETTINGS_MAX_CONCURRENT_STREAMS` value advertised in the SETTINGS frame; [RFC 9113 §6.5.2](https://datatracker.ietf.org/doc/html/rfc9113#section-6.5.2) recommends a minimum of 100 but does not impose a maximum. [^h2-streams]

| Source | Limit | Notes |
| --- | --- | --- |
| RFC 9113 | ≥ 100 recommended | A floor for the advertised value, so parallelism is not needlessly limited. |
| nginx default | 128 | `http2_max_concurrent_streams`. |
| Chromium | 256 at most | Chromium [caps](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/net/spdy/spdy_session.cc) a larger advertised value (`kMaxConcurrentStreamLimit`) and queues the rest; it assumes 100 until SETTINGS arrives. |

[^h2-streams]: See [RFC 9113 §6.5.2 SETTINGS_MAX_CONCURRENT_STREAMS](https://datatracker.ietf.org/doc/html/rfc9113#section-6.5.2).

As a rule of thumb, keep the **initial-load** chunk count around 10–30. That balances:

- **Cache granularity** — more chunks = finer-grained cache hits across deploys.
- **Per-request overhead** — every chunk costs headers, runtime registration and module-graph wiring, even on HTTP/2.
- **Compression efficiency** — smaller chunks compress worse, because Brotli and gzip have less earlier data to find repetition in.

### Content hash stability

A chunk's hash should change only when its code changes. The usual culprits are numeric module IDs that shift when a module is added, and the webpack runtime (which holds the chunk manifest) being embedded in an entry chunk. webpack 5 production mode already defaults `moduleIds` and `chunkIds` to `'deterministic'`, so check the second: `runtimeChunk: "single"` moves the runtime into its own small file.

```javascript title="webpack.config.js - stable hashes"
module.exports = {
  optimization: {
    moduleIds: "deterministic",
    chunkIds: "deterministic",
    runtimeChunk: "single",
  },
}
```

## In practice

### Shopify Hydrogen

Storefronts have an awkward mix: product data is needed immediately, cart logic is interactive but not needed for first paint, and checkout cannot fail. Hydrogen has changed shape, so check which generation you are reading about:

- The [2021 Hydrogen engineering post](https://shopify.engineering/high-performance-hydrogen-powered-storefronts) describes the original design: React Server Components plus streaming server-side rendering with `<Suspense>`, so the HTML shell flushes before all data resolves.
- Versions 2026-04 and earlier (now [legacy Hydrogen](https://shopify.dev/docs/storefronts/headless/legacy/hydrogen/fundamentals)) are React Router apps, with route-based splitting and streaming SSR.
- [Hydrogen 2026-10](https://shopify.dev/changelog/blog/hydrogen-2026-10-is-now-available) (GA October 2026) is a framework-agnostic commerce library, so routing and code splitting come from the framework you add it to.
- In any generation, cart UI is a good candidate to load on interaction rather than initial paint.

Most visitors browse before they add to cart, which is why deferring the cart UI tends to pay off. Measure the saving; it depends on what you defer.

### Predictive prefetching

Aggressive prefetching wastes bandwidth and timid prefetching defeats the point. The middle ground:

- Collect navigation patterns via analytics.
- Predict the next route from the current route — a simple Markov model is usually enough; ML is overkill for most apps.
- Prefetch the top-K predictions during idle time.
- Use a confidence threshold so you don't prefetch low-probability routes on data-saver clients.

[Quicklink](https://github.com/GoogleChromeLabs/quicklink) packages a simpler, non-predictive variant: it watches for links entering the viewport and prefetches them during idle time, backing off on `Save-Data` or slow connections.

## Compression

### Chunk size

Smaller chunks compress less efficiently:

| Chunk Size | Gzip Reduction | Brotli Reduction |
| ---------- | -------------- | ---------------- |
| 5KB        | 30-40%         | 35-45%           |
| 20KB       | 50-60%         | 55-65%           |
| 100KB      | 65-70%         | 70-75%           |
| 500KB      | 70-75%         | 75-80%           |

These ratios are rough illustrations; content matters as much as size.

So don't over-split. A 5KB chunk that only shrinks to about 3KB gzipped might not be worth the additional HTTP request.

### Brotli vs Gzip

| Aspect            | Gzip          | Brotli          |
| ----------------- | ------------- | --------------- |
| Compression ratio | Good (65–70%) | Better (70–75%) |
| Compression speed | Fast          | Far slower at level 11 (often 20–100× gzip) |
| Browser support   | ~99% global   | ~97% global ([caniuse](https://caniuse.com/brotli)) |
| Recommendation    | Fallback      | Primary         |

Pre-compress assets at build time with Brotli (level 11 — the slow CPU cost is paid once at build, not per request). Serve Brotli to supporting browsers and gzip to the rest via standard `Accept-Encoding` content negotiation.

```javascript title="compression-plugin.js"
// compression-webpack-plugin or vite-plugin-compression (zlib = require('node:zlib'))
{
  algorithm: 'brotliCompress',
  compressionOptions: { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } },
  filename: '[path][base].br',
}
```

## Takeaways

Start with route splitting, add vendor splitting for caching across deploys, then split the heavy components that are not on the initial render path.

1. **Measure first.** Run `webpack-bundle-analyzer`, `rollup-plugin-visualizer` or `@next/bundle-analyzer` before and after each change.
2. **Route splitting is table stakes** for any non-trivial SPA.
3. **Vendor chunks protect the repeat-visit cache**, because dependencies change less often than your code.
4. **Prefetch pays for splitting.** Without it you have traded initial latency for navigation latency.
5. **Don't over-split.** A 5KB chunk that compresses to 3KB rarely beats merging it into a slightly larger neighbour.
6. **Pick the tool by your appetite for configuration.** Next.js and Vite give defaults, webpack gives levers, esbuild gives speed and less control.

## References

### Specs and standards

- [RFC 9113 — HTTP/2 (SETTINGS_MAX_CONCURRENT_STREAMS §6.5.2)](https://datatracker.ietf.org/doc/html/rfc9113#section-6.5.2)
- [RFC 8297 — An HTTP Status Code for Indicating Hints (Early Hints / `103`)](https://datatracker.ietf.org/doc/html/rfc8297)
- [HTML Living Standard — Link types: `modulepreload`](https://html.spec.whatwg.org/multipage/links.html#link-type-modulepreload)
- [TC39 — Dynamic `import()` proposal](https://tc39.es/proposal-dynamic-import/)

### First-party documentation

- [Webpack — Code Splitting guide](https://webpack.js.org/guides/code-splitting/) and [SplitChunksPlugin](https://webpack.js.org/plugins/split-chunks-plugin/)
- [Webpack — Module Federation](https://webpack.js.org/concepts/module-federation/)
- [Vite — Build options](https://vite.dev/config/build-options.html) / [Rollup `output.manualChunks`](https://rollupjs.org/configuration-options/#output-manualchunks) / [Vite 8 migration (`codeSplitting`)](https://vite.dev/guide/migration)
- [esbuild — splitting](https://esbuild.github.io/api/#splitting)
- [React — `lazy()` reference](https://react.dev/reference/react/lazy)
- [Next.js — Loading UI and Streaming](https://nextjs.org/docs/app/building-your-application/routing/loading-ui-and-streaming) and [`optimizePackageImports`](https://nextjs.org/docs/app/api-reference/config/next-config-js/optimizePackageImports)

### Web platform references

- [MDN — `<link rel="preload">`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/preload), [`<link rel="prefetch">`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/prefetch), [`<link rel="modulepreload">`](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/modulepreload)
- [MDN — `103 Early Hints`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Status/103)
- [web.dev — Reduce JavaScript payloads with code splitting](https://web.dev/articles/reduce-javascript-payloads-with-code-splitting)
- [web.dev — Preload modules](https://web.dev/articles/modulepreload), [LCP](https://web.dev/articles/lcp), [INP](https://web.dev/articles/inp), [TBT](https://web.dev/articles/tbt)
- [Chrome for Developers — Removing HTTP/2 Server Push](https://developer.chrome.com/blog/removing-push)
- [Cloudflare — Early Hints: How Cloudflare can improve website load times by 30%](https://blog.cloudflare.com/early-hints/)
- [V8 blog — The Cost of JavaScript in 2019](https://v8.dev/blog/cost-of-javascript-2019)

### Practitioner write-ups

- [Shopify Engineering — High-Performance Hydrogen-powered Storefronts](https://shopify.engineering/high-performance-hydrogen-powered-storefronts)
- [GoogleChromeLabs — Quicklink (predictive prefetching)](https://github.com/GoogleChromeLabs/quicklink)

### Tooling

- [`webpack-bundle-analyzer`](https://github.com/webpack-contrib/webpack-bundle-analyzer)
- [`rollup-plugin-visualizer`](https://github.com/btd/rollup-plugin-visualizer)
- [`madge`](https://github.com/pahen/madge) — circular dependency detection
