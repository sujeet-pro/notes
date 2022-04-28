---
title: "React Rendering Architecture: Fiber, Lanes, Streaming SSR, and RSC"
description: "How React renders under the hood — the Fiber reconciliation engine, lane-based priority scheduling, streaming SSR with Suspense, and the experimental React Server Components."
date: 2022-04-28
tags: [react, frontend, performance, rendering, "server-components"]
---
# React Rendering Architecture: Fiber, Lanes, Streaming SSR, and RSC

React's rendering architecture has evolved from a synchronous stack-based reconciler to a concurrent system built on Fiber's virtual call stack. This note works through the four layers that, together, define how a modern React app actually renders: the **Fiber reconciler**, the **lane-based priority scheduler**, **streaming SSR with Suspense**, and **React Server Components** (RSC) — still experimental. Each layer builds on the one below it, and most production performance and correctness questions trace back to which layer is making the decision. The audience is senior engineers who already write React and want to make architecture-level calls about which rendering strategy to use, where to place Suspense boundaries, and what infrastructure RSC actually requires.

## Mental model

The whole architecture rests on five interlocking ideas. Each one has its own section below; this is the smallest set of concepts you need to follow the rest.

```mermaid
%% Diagram: Architecture Layers
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Foundation["Foundation Layer"]
        Fiber["Fiber\nVirtual call stack"]
    end

    subgraph Scheduling["Priority Layer"]
        Lanes["Lanes\n31-bit priority bitmask"]
    end

    subgraph Concurrency["Concurrency Primitives"]
        Suspense["Suspense\nasync render boundary"]
        Transitions["Transitions\nstartTransition / useDeferredValue"]
    end

    subgraph Execution["Execution Models"]
        CSR["CSR"]
        SSR["SSR / Streaming"]
        RSC["RSC"]
    end

    Fiber --> Lanes
    Lanes --> Suspense
    Lanes --> Transitions
    Suspense --> CSR
    Suspense --> SSR
    Suspense --> RSC
```

*Fiber is the virtual stack; Lanes give each update a priority bit; Suspense and transitions ride on top; CSR, SSR, and RSC are execution models, not separate engines.*
1. **Fiber is a virtual call stack.** Each component instance becomes a fiber node linked via `child`/`sibling`/`return` pointers. React can pause mid-tree, yield to the browser, and resume — something the native JavaScript stack cannot express. Fiber shipped in [React 16, September 2017](https://reactjs.org/blog/2017/09/26/react-v16.0.html), as a from-scratch rewrite of the reconciler ([engineering write-up from Meta](https://engineering.fb.com/2017/09/26/web/react-16-a-look-inside-an-api-compatible-rewrite-of-our-frontend-ui-library/)).
2. **Reconciliation runs in two phases.** The render phase builds a work-in-progress (WIP) tree and is interruptible — the scheduler yields to the host every ~5 ms via `MessageChannel.postMessage`. The commit phase applies DOM mutations synchronously and cannot be interrupted.
3. **Lanes are a 31-bit priority bitmask.** As of React 18, every update gets a lane bit; the scheduler walks the highest-priority bit set first. Sync (discrete input) preempts transitions; transitions preempt idle work. This replaced the older expiration-time model.
4. **Rendering location is orthogonal to Fiber.** CSR, SSR, and RSC all use the same Fiber reconciler. They differ in *where* the render runs and *what* crosses the wire — DOM API calls in the browser for CSR, an HTML string for SSR, a serialized component tree (the **Flight** payload) for RSC.
5. **RSC is experimental.** Server Components ship zero JavaScript to the client and fetch data directly on the server. They are not part of the stable React 18 release.

## 1. The Fiber reconciliation engine

### 1.1 From stack to fiber

React's pre-16 reconciler was synchronous and bound to the JavaScript call stack: a `setState` triggered a depth-first recursion through the entire affected subtree, and the browser could not respond to input until that recursion completed. On large trees this manifested as multi-frame jank.

[React Fiber](https://github.com/acdlite/react-fiber-architecture), shipped in React 16 (September 2017), reimplemented reconciliation by **replacing the native call stack with an in-memory data structure** — a tree of fiber nodes linked via `child`/`sibling`/`return` pointers. Because the stack is now a heap-allocated structure, the scheduler can pause work, yield to the browser for input or paint, and resume later. Andrew Clark's original architecture document is still the clearest single reference.

> [!NOTE]
> Concurrent rendering itself only became opt-in with React 18's `createRoot` (March 2022). React 16 shipped Fiber as a foundation; the public concurrent APIs (`useTransition`, `useDeferredValue`, streaming SSR) came later.

### 1.2 Anatomy of a fiber node

Each fiber node is a "virtual stack frame" holding metadata about a component and its rendering state:

```javascript title="fiber-node-shape.js" collapse={1-2, 26-30}
// Simplified fiber node shape (see ReactFiber.js / ReactFiberLane.js
// in the react-reconciler package).
const fiberNode = {
  // Identity
  tag: FunctionComponent, // FunctionComponent, HostComponent, etc.
  type: ComponentFunction, // Reference to the component function/class
  key: "unique-key", // Stable identity for diffing

  // Tree pointers
  child: childFiber, // First child
  sibling: siblingFiber, // Next sibling
  return: parentFiber, // Parent (named "return" because it mirrors the call stack)

  // Props/state
  pendingProps: newProps, // Props for this render
  memoizedProps: oldProps, // Props from the previous render
  memoizedState: hookList, // Linked list of hooks (function components)

  // Double buffering
  alternate: wipFiber, // Links current ↔ work-in-progress

  // Effects (React 18+: flags instead of effectTag)
  flags: Update | Placement, // Bitmask of side effects
  subtreeFlags: flags, // Aggregated child flags

  // Scheduling (React 18+: lanes instead of expirationTime)
  lanes: SyncLane, // Lane bits for this fiber's updates
  childLanes: lanes, // Aggregated child lanes
}
```

**Double buffering.** React maintains two fiber trees — the **current tree** (what the browser is showing) and the **work-in-progress (WIP) tree** (what is being built). The `alternate` pointer links corresponding nodes. During reconciliation, React mutates the WIP tree freely; at commit, a single pointer swap promotes WIP to current. Borrowed from video-game rendering, this technique guarantees the browser never sees a half-applied update.

### 1.3 Two-phase reconciliation

Fiber's reconciliation is split into two distinct phases. The split is what enables every concurrent feature React has shipped since.

#### Render phase (interruptible)

The render phase computes *what* will change. It is asynchronous and may pause mid-tree:

1. **Work loop** starts at the root fiber, traversing depth-first.
2. **`performUnitOfWork`** calls `beginWork()` on each fiber, diffing children against the previous tree.
3. **WIP tree** builds progressively as new fibers are created and linked.
4. **Time-slicing** pauses after roughly 5 ms, yielding to the host via `MessageChannel`.

```javascript title="work-loop-concept.js" collapse={1-2}
// Conceptual work loop. Real source lives in ReactFiberWorkLoop.js
// in the facebook/react repo; the 5 ms budget is the `frameYieldMs`
// constant in packages/scheduler/src/forks/Scheduler.js.
function workLoopConcurrent() {
  while (workInProgress !== null && !shouldYield()) {
    performUnitOfWork(workInProgress)
  }
}

function shouldYield() {
  return performance.now() >= deadline // deadline = startTime + 5 ms
}
```

**Why 5 ms, and why `MessageChannel`?** The scheduler picks 5 ms so that, on a 16.67 ms frame budget, the host still has roughly 11 ms left for layout, paint, and input handling. The continuation is posted via [`MessageChannel.port2.postMessage`](https://html.spec.whatwg.org/multipage/web-messaging.html#message-channels) for two reasons: `requestIdleCallback` may never fire on a busy page, and `setTimeout(fn, 0)` is subject to a 4 ms minimum clamp once nested ([HTML spec, "timers" section](https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timers)). `MessageChannel` queues a fresh macrotask without either constraint. The 5 ms default is the `frameYieldMs` constant inside [`packages/scheduler/src/forks/Scheduler.js`](https://github.com/facebook/react/blob/main/packages/scheduler/src/forks/Scheduler.js); see [JSer's annotated walkthrough](https://jser.dev/react/2022/03/16/how-react-scheduler-works/) for the source-level detail.

#### Commit phase (synchronous)

Once the render phase produces a complete WIP tree, React enters the commit phase, which is synchronous and uninterruptible:

1. **DOM mutations**: React walks the `flags` bitmask on each fiber and applies inserts, updates, and deletions in order.
2. **Tree swap**: the WIP tree replaces the current tree via pointer manipulation.
3. **Effects**: `useLayoutEffect` runs synchronously between mutation and paint; `useEffect` is flushed in a separate scheduled task, normally after paint (effects from a discrete input such as a click are flushed synchronously at the end of the commit).

The commit phase being synchronous is *the* reason React can guarantee a consistent UI — a half-committed tree would expose torn state to event handlers and refs.

### 1.4 Lane-based priority scheduling

As of React 18, scheduling is built on **lanes** — a 31-bit bitmask where each bit represents a priority class. Lanes replaced the previous expiration-time model.

| Lane                    | Priority | Use case                                                        |
| ----------------------- | -------- | --------------------------------------------------------------- |
| `SyncLane`              | Highest  | Discrete user input (click, keypress, change)                   |
| `InputContinuousLane`   | High     | Continuous input (drag, scroll, mouse-move)                     |
| `DefaultLane`           | Normal   | Plain `setState` calls outside any scheduling primitive         |
| `TransitionLane` (×16)  | Low      | `startTransition` / `useDeferredValue` updates                  |
| `RetryLane`             | Low      | Re-render after a Suspense boundary's data resolves             |
| `IdleLane`              | Lowest   | Background work (offscreen, prerendered routes)                 |

The full enumeration lives in [`packages/react-reconciler/src/ReactFiberLane.js`](https://github.com/facebook/react/blob/main/packages/react-reconciler/src/ReactFiberLane.js). Cross-referenced annotated walkthrough: [JSer, "What are Lanes in React source code?"](https://jser.dev/react/2022/03/26/lanes-in-react/).

**Why lanes?** Expiration times forced React to process updates strictly in order of expiration. Lanes give two new capabilities:

- **Batching** — multiple updates of the same priority merge into a single render. Since React 18 (with `createRoot`), this automatic batching also covers updates made in promises, timeouts, and native event handlers, not only React event handlers.
- **Preemption** — a higher-priority lane can interrupt an in-flight lower-priority render. A click during a slow `startTransition` discards the WIP tree, processes the click on `SyncLane`, then restarts the transition from the new state.

```javascript title="lane-example.js"
function handleClick() {
  setCount((c) => c + 1) // SyncLane — rendered first, without time-slicing
  startTransition(() => {
    setSearchResults(filterLargeList()) // TransitionLane — interruptible
  })
}
```

The sequence below shows what preemption looks like in practice: a transition starts, yields after its first 5 ms slice, and is then discarded when the user clicks.

```mermaid
%% Diagram: Lane Preemption Sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant S as Scheduler
    participant T as Transition\n(Low priority)
    participant C as Sync\n(Click handler)
    participant D as DOM

    U->>S: 1. startTransition(filter)
    S->>T: 2. Begin work loop\n(TransitionLane)
    T-->>S: 3. Yield after 5 ms\n(MessageChannel)
    U->>S: 4. Click event
    S->>S: 5. Schedule SyncLane
    S->>T: 6. Discard WIP tree
    S->>C: 7. Begin sync render
    C->>D: 8. Commit feedback
    S->>T: 9. Restart transition
    T->>D: 10. Commit filtered list
```

*How lane preemption works: a transition yields, the user clicks, the scheduler discards the WIP tree, commits sync work, then restarts the transition.*
> [!IMPORTANT]
> Preemption discards work; it does not merge it. A long transition repeatedly preempted by sync updates can starve. React has starvation protection — pending lanes get an expiration time (250 ms for sync and continuous input, 5 s for default and transition lanes in the current source), and an expired lane is rendered without yielding so that it commits.

### 1.5 The heuristic diffing algorithm

React implements an **O(n) heuristic diff** based on two assumptions that hold for typical UI patterns ([React docs, "Reconciliation"](https://reactjs.org/docs/reconciliation.html)):

1. **Different element types produce different trees.** Comparing `<div>` to `<span>` at the same position tears down the entire subtree and rebuilds it; React makes no attempt to diff their children.
2. **Same-type elements update in place.** For matching DOM elements, React keeps the underlying DOM node and updates only changed attributes or style properties (e.g., changing `style={{ color: "red", fontSize: 14 }}` to `style={{ color: "blue", fontSize: 14 }}` mutates only `color`). For matching component elements, the instance stays alive, preserving state while props update and the component re-renders.
3. **`key` provides stable identity.** By default, React recurses on children by iterating over both lists simultaneously by index — so prepending or inserting in the middle without keys mutates every subsequent sibling and silently corrupts component-local state. Assigning a stable `key` lets React match children across trees and track insertions, deletions, and reordering.

These assumptions trade the theoretical worst-case tree edit distance of O(n³) for a practical O(n) pass that handles typical UIs correctly.

### 1.6 Hooks integration with fiber

Each function component's fiber stores its hooks as a linked list in `memoizedState`. A cursor (`workInProgressHook`) tracks the current position during render:

```javascript title="hook-structure.js" collapse={1-2}
// Simplified hook record (see ReactFiberHooks.js).
// Each hook in a component is a node in a linked list,
// in the exact order the hooks were called.
const hook = {
  memoizedState: value, // Current value (state, ref, etc.)
  baseState: value, // Base for queued updates
  queue: updateQueue, // Pending updates (state hooks only)
  next: nextHook, // Next hook in the list
}
```

**Why the rules of hooks exist.** Hooks are looked up by call order, not name. React walks the linked list position-by-position. A conditional `useState` shifts the cursor and React reads the wrong hook's state from the next render onward. The lint rule [`react-hooks/rules-of-hooks`](https://reactjs.org/docs/hooks-rules.html) enforces consistent ordering at build time, which is why violating it is treated as a hard error rather than a warning.

## 2. Client-side rendering and hydration

### 2.1 Pure CSR

In CSR the server returns a near-empty HTML shell and the browser builds the entire DOM from JavaScript:

```javascript title="csr-init.js" collapse={1-2}
// CSR initialization (React 18+)
import { createRoot } from "react-dom/client"

const root = createRoot(document.getElementById("root"))
root.render(<App />)
```

`createRoot` builds the foundation:

1. Creates a **`FiberRootNode`** (the top-level container that owns the scheduler state).
2. Creates a **`HostRoot` fiber** corresponding to the DOM container element.
3. Links the two bidirectionally so the scheduler can walk back to the DOM root.

`root.render()` then schedules an update on the `HostRoot` fiber, which kicks off the two-phase reconciliation described above.

| Metric                       | CSR posture | Why                                                                     |
| ---------------------------- | ----------- | ----------------------------------------------------------------------- |
| TTFB                         | Fast        | Server returns a tiny shell                                             |
| FCP / LCP                    | Slow        | Blank screen until the bundle loads, parses, and executes               |
| Time to Interactive          | Slow        | All JS must execute before any handler binds                            |
| SEO                          | Poor        | Crawlers without JS execution see an empty shell                        |
| Infrastructure cost          | Lowest      | Static hosting only                                                     |

CSR is the right default for internal dashboards and authenticated SPAs where SEO is irrelevant and a loading skeleton is acceptable. It is the wrong default for public marketing or e-commerce surfaces where Core Web Vitals are revenue-coupled.

### 2.2 Server-side rendering with hydration

SSR pre-renders HTML on the server so the browser can paint immediately. **Hydration** is the process of attaching React's event delegation and component state to that server-generated HTML.

```javascript title="hydrate-root.js" collapse={1-2}
// React 18+ hydration API
import { hydrateRoot } from "react-dom/client"

hydrateRoot(document.getElementById("root"), <App />)
```

Hydration is **not a re-render**. React walks the existing DOM alongside its virtual tree and:

1. Reuses the existing DOM nodes — no inserts, no replaces.
2. Wires up your event handlers through React's synthetic event system, which delegates from listeners on the root container.
3. Initializes hook state and queues `useEffect` callbacks for after paint.
4. Verifies that the structure of the server output matches the client render.

#### Hydration mismatches and recovery

A mismatch happens when the markup React would produce on the client differs from what the server emitted. The common causes:

| Cause                  | Example                          | Fix                                                                          |
| ---------------------- | -------------------------------- | ---------------------------------------------------------------------------- |
| Date/time              | `new Date().toISOString()`       | Pass the server's timestamp as a prop, or defer to client via `useEffect`    |
| Browser-only APIs      | `window.innerWidth`              | Read inside `useEffect` (a `typeof window` branch in render causes mismatch) |
| Random values          | `Math.random()`                  | Generate on the server, pass as a prop                                       |
| User-locale formatters | `Intl.DateTimeFormat()`          | Pin the locale + timezone explicitly                                         |
| Extension-injected DOM | Ad blockers, password managers   | Test with extensions disabled                                                |

React 18's recovery model is more aggressive than React 17's. Per the [React 18 upgrade guide](https://reactjs.org/blog/2022/03/08/react-18-upgrade-guide.html), React no longer patches individual nodes on a text or structure mismatch. If the mismatch is **inside a Suspense boundary**, React discards that subtree's server HTML and re-renders it on the client. If it is **outside any Suspense boundary**, React falls back to a full client render of the entire root, throwing away the SSR payload for that page load. Both paths are correct but expensive — recovery costs you a paint, and in the root-fallback case it costs you the entire SSR benefit.

> [!WARNING]
> Treat hydration warnings in development as bugs, not noise. They predict a client-side re-render in production. The combination of `suppressHydrationWarning` + a mismatching subtree + no Suspense boundary is the most common silent SSR regression we see.

#### Selective hydration

Suspense lets React **prioritize hydration** on demand instead of hydrating the whole tree at once. Components inside a `<Suspense>` boundary hydrate independently of components outside it, and React schedules the hydration work alongside everything else on the lane scheduler — meaning a click on a not-yet-hydrated boundary preempts the lower-priority hydration of other boundaries and fast-paths the clicked one. The mechanism is described in [Dan Abramov's New Suspense SSR Architecture post](https://github.com/reactwg/react-18/discussions/37).

```javascript title="selective-hydration.jsx" collapse={1-3}
// Selective hydration with Suspense (React 18+)
import { lazy, Suspense } from "react"
const HeavyPanel = lazy(() => import("./HeavyPanel"))

function App() {
  return (
    <div>
      <CriticalHeader />
      <Suspense fallback={<Skeleton />}>
        <HeavyPanel /> {/* Hydration of this subtree is prioritized
                          when the user interacts with it. */}
      </Suspense>
    </div>
  )
}
```

> [!NOTE]
> "Hydrate when scrolled into view" is **not** part of React's selective hydration. React itself prioritizes based on user interaction (clicks, key presses), not viewport visibility. Frameworks like Astro and Qwik provide viewport-triggered hydration as a separate feature; if you want it in a React app you have to wire an `IntersectionObserver` to gate the import yourself.

### 2.3 Streaming SSR with Suspense

React 18 introduced streaming SSR through Suspense boundaries. Instead of rendering the whole tree to a string and flushing once, the server flushes the static shell immediately and streams suspended subtrees as their data resolves.

```javascript title="streaming-ssr.js" collapse={1-3}
// Server streaming entry (React 18+)
import { renderToPipeableStream } from "react-dom/server"
import { App } from "./App"

const stream = renderToPipeableStream(<App />, {
  onShellReady() {
    // Shell is renderable → flush headers and start the stream.
    response.statusCode = 200
    response.setHeader("content-type", "text/html")
    stream.pipe(response)
  },
  onAllReady() {
    // Every Suspense boundary has resolved → useful for crawlers
    // or when you want a fully-formed HTML response.
  },
  onShellError() {
    // The shell itself failed, so nothing has been streamed yet.
    response.statusCode = 500
    response.end("<h1>Something went wrong</h1>")
  },
  onError(error) {
    console.error(error)
  },
})
```

The mechanism, in three steps:

1. React renders the tree until it hits a suspended component (e.g., one that read from a not-yet-resolved promise).
2. It emits the shell HTML immediately, with a `<template>` placeholder where the suspended subtree will go.
3. As each suspended Promise resolves, React streams a small `<script>` block that injects the resolved HTML and tells the client runtime to swap the placeholder.

#### Avoiding waterfalls

Sibling components that fetch during render start their requests together, but a parent that fetches before rendering a child that fetches again creates a waterfall. Two practices help:

- **Move data fetching out of render.** Use route loaders or fetch from server components.
- **Split the Suspense boundary.** Give sections that should reveal independently their own `<Suspense>`, so a slow one does not hold back the rest.

## 3. Server-rendered architectures beyond the request

### 3.1 Traditional SSR (page router)

In Next.js Pages Router and similar frameworks, server rendering is page-centric: a single server function fetches everything the page needs, then the component tree renders top-down with that data threaded through props.

```javascript title="pages/products.js" collapse={1-2, 14-20}
// Next.js Pages Router pattern
// Data fetching happens before the component renders.
export async function getServerSideProps({ req, res }) {
  const products = await fetchProducts()

  res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=59")

  return { props: { products } }
}

export default function ProductsPage({ products }) {
  return (
    <div>
      {products.map((product) => (
        <ProductCard key={product.id} product={product} />
      ))}
    </div>
  )
}
```

This model couples data fetching to routing — server functions execute first, props flow down. It is easy to reason about and easy to cache at the CDN layer; it is also the source of the "everything cascades through one prop" anti-pattern that RSC was designed to eliminate.

### 3.2 Static site generation (SSG)

SSG renders pages at **build time** to static HTML files served from a CDN edge.

```javascript title="ssg-example.js"
// Next.js getStaticProps with ISR-style revalidation.
export async function getStaticProps() {
  const posts = await fetchPosts()
  return {
    props: { posts },
    revalidate: 3600, // ISR: regenerate every hour
  }
}
```

| Property             | Why it matters                                              |
| -------------------- | ----------------------------------------------------------- |
| Optimal TTFB         | Static files served from CDN edge                           |
| Trivial caching      | No server computation per request                           |
| Lowest infra cost    | No runtime origin compute                                   |
| Highest resilience   | No origin failures affect availability                      |
| Stale by default     | Pages reflect the world as of the last build, not now       |

SSG is the right default for content that changes on a schedule rather than per request — blogs, marketing pages, documentation.

### 3.3 Incremental static regeneration (ISR)

ISR sits between SSG and SSR. Pages are pre-rendered at build, but the framework re-renders them in the background after a TTL or after an explicit revalidation event:

1. First request after a deploy serves the build-time static HTML.
2. If the configured `revalidate` window has expired, the framework triggers a background regeneration.
3. The next request serves the freshly regenerated HTML.
4. If the regeneration fails, the stale page keeps serving — graceful degradation by default.

ISR was popularized by Next.js. The implementation details (how revalidation is triggered, whether per page or per tag) vary between frameworks; the user-visible behavior is *static, occasionally regenerated, gracefully stale*. Gatsby offers a related mode, [Deferred Static Generation (DSG)](https://www.gatsbyjs.com/docs/reference/rendering-options/deferred-static-generation/), which defers page generation to the first request.

## 4. React Server Components

React Server Components (RSC) are experimental. The React team introduced them in a [December 2020 talk and demo](https://reactjs.org/blog/2020/12/21/data-fetching-with-react-server-components.html) with an accompanying [RFC](https://github.com/reactjs/rfcs/pull/188). They are not part of the stable React 18 release, and the API may change.

### 4.1 The RSC paradigm shift

RSC solves a different problem than SSR. SSR optimizes the *initial paint* of a server-rendered page; RSC **removes client JavaScript for non-interactive components**. The two are complementary.

| Aspect            | SSR                                          | RSC                                                |
| ----------------- | -------------------------------------------- | -------------------------------------------------- |
| When code runs    | Server (once), then client (hydration)       | Server only (never reaches the client)             |
| Client bundle     | Full app bundle                              | Only client components and their imports           |
| Data access       | Through an API layer                         | Direct DB, filesystem, or internal-service access  |
| Interactivity     | After hydration                              | Only in client components                          |
| Wire format       | HTML                                         | A streamable serialization of the React tree       |

### 4.2 The dual component model

In the RFC's convention, the file name marks the boundary: `.server.js` files run only on the server, `.client.js` files are bundled for the browser, and other files can be shared.

```javascript title="ProductList.server.js"
// Server component — runs only on the server.
export default async function ProductList() {
  const products = await db.query("SELECT * FROM products WHERE active = true")

  return (
    <ul>
      {products.map((p) => (
        <li key={p.id}>{p.name}</li>
      ))}
    </ul>
  )
}
```

Server components cannot use state or effect hooks, browser APIs or event handlers. Server components can render client components; client components cannot import server components, only receive them as `children`.

### 4.3 What crosses the wire

The server sends a streamed description of the rendered tree. Client components appear in it as references to their modules, not as code, and later chunks fill in parts that were still loading. The format is internal to React and its bundler integration.

### 4.4 RSC integration with Suspense

Suspense boundaries are the unit of streaming: each boundary can be sent as soon as its data resolves.

### 4.5 Costs to weigh

RSC trades client bundle size and request count for server compute and operational surface: you need a runtime that renders on the server, and a bundler that understands the client/server split.

## 5. Automatic memoization: React Forget

At [React Conf 2021](https://reactjs.org/blog/2021/12/17/react-conf-2021-recap.html), React Labs showed research into an auto-memoizing compiler, nicknamed React Forget, that would insert the equivalent of `useMemo` and `useCallback` for you. It is a prototype, so manual memoization remains the tool today.

### 5.1 What it aims to do

The goal is to analyze function components and hooks statically and emit memoized output that:

- Skips re-rendering subtrees whose inputs (props, state, hook results) are unchanged.
- Stabilizes function references so they do not invalidate downstream memoization.
- Caches expensive computed values across renders without an explicit `useMemo`.

```javascript title="before-after.js"
// Before: manual memoization
const filteredList = useMemo(() => items.filter(predicate), [items, predicate])
const handleClick = useCallback(() => doSomething(id), [id])

// Goal: write this, and let a compiler insert the equivalent caches.
const filteredList = items.filter(predicate)
const handleClick = () => doSomething(id)
```

### 5.2 Limits

Even a compiler would optimize **how** components render, not **whether** they render. List virtualization, code splitting and the choice of rendering strategy remain the engineer's job.

## 6. Architectural synthesis

### 6.1 The dependency chain

The four layers build on each other: Fiber, then Lanes, then Suspense and concurrency, then streaming SSR and RSC.

1. **Fiber** makes work pause-able by representing the call stack as data.
2. **Lanes** assign each piece of work a priority bit and let the scheduler preempt and batch.
3. **Suspense** + **transitions** are the user-facing concurrency primitives — they only work because Fiber and Lanes exist.
4. **Streaming SSR** and **RSC** are server-side execution models that ride on the same primitives, using Suspense as the unit of streamed delivery.

A regression at any layer ripples upward. RSC streaming relies on Suspense's ability to pause render at arbitrary points; that ability requires Fiber's interruptible render phase; that requires the lane-based scheduler to know when to yield.

The practical payoff is making decisions at the right layer. *When* to add a Suspense boundary is a Suspense question. *When* to switch from SSR to RSC is an execution-model question. *When* to add `useMemo` is a rendering-cost question, not a default. Many performance regressions and odd hydration bugs are layer confusion: reaching for a higher-layer API (`startTransition`) to fix a lower-layer problem (a render that does too much synchronous work), or the reverse.

### 6.2 Picking a strategy

The decision tree below is the shortest defensible heuristic. The only bias to flag: when in doubt, prefer the *less* operationally complex option — CSR or SSG — and only escalate to SSR or RSC when the user-visible metric (LCP, INP, SEO indexing, bundle size) actually requires it.

```mermaid
%% Diagram: Rendering Strategy Decision
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Start["Picking a rendering strategy"] --> SEO{"Needs SEO\nor fast first paint?"}
    SEO -- No --> CSR["CSR\nDashboards, internal tools,\nauthed SPAs"]
    SEO -- Yes --> Fresh{"Content changes\nper request?"}
    Fresh -- "No\n(builds nightly)" --> SSG["SSG\nMarketing, docs, blogs"]
    Fresh -- "Sometimes\n(can stale-while-revalidate)" --> ISR["ISR / SWR caching\nNext.js or CDN caching"]
    Fresh -- "Yes" --> Bundle{"Large client bundle\nor leaky data access?"}
    Bundle -- "No" --> SSR["Traditional SSR\nPage-level data fetching"]
    Bundle -- "Yes" --> RSC["RSC + SSR\nServer components do\nthe heavy lifting;\nclient islands hydrate"]
```

*When to use which: CSR for internal tools, SSG for static content, ISR for moderately fresh content, SSR for per-request dynamic pages, RSC + SSR for everything else.*
| Architecture        | Where it runs        | Bundle impact         | Interactivity            | SEO         | Best for                       |
| ------------------- | -------------------- | --------------------- | ------------------------ | ----------- | ------------------------------ |
| **CSR**             | Client only          | Full app              | Immediate after JS load  | Poor        | Dashboards, internal tools     |
| **SSG**             | Build time           | Full app              | After hydration          | Excellent   | Marketing, docs, blogs         |
| **ISR / SWR**       | Build + background   | Full app              | After hydration          | Excellent   | Catalogs, content sites        |
| **Traditional SSR** | Server per request   | Full app              | After hydration          | Excellent   | Page-router apps, legacy SSR   |
| **RSC + SSR**       | Server + client      | Only client islands   | Selective per island     | Excellent   | Mixed static + interactive     |

### 6.3 Failure modes worth budgeting for

The footguns that bite in production are not in the happy path of any of these models — they are at the seams.

- **Hydration mismatches in production silently fall back to client render.** You lose the SSR benefit for that page load and the user sees a flicker. Treat any dev-only mismatch warning as a P1 bug.
- **Fetch-on-render in client Suspense trees can waterfall.** Sequential requests within one component or down a parent → child chain run one after another. You will not see this in synthetic benchmarks; you will see it in waterfall RUM data on real networks.
- **A client component high in the import graph pulls in more than expected.** Audit the client bundle composition after every refactor with a bundle analyzer.
- **Server component code that imports a client-only library crashes at runtime.** Type checking does not catch this because the import is technically valid; the failure is environmental.
- **`useEffect` inside a Suspense fallback never runs if the fallback never renders.** Surprisingly common bug when porting an existing component into a Suspense subtree.

## References

### Official documentation

- [React Server Components announcement](https://reactjs.org/blog/2020/12/21/data-fetching-with-react-server-components.html)
- [Server Components RFC](https://github.com/reactjs/rfcs/pull/188)
- [ReactDOMClient: `createRoot` and `hydrateRoot`](https://reactjs.org/docs/react-dom-client.html)
- [How to upgrade to React 18](https://reactjs.org/blog/2022/03/08/react-18-upgrade-guide.html)
- [Rules of Hooks](https://reactjs.org/docs/hooks-rules.html)

### Architecture and design

- [React Fiber Architecture](https://github.com/acdlite/react-fiber-architecture) — Andrew Clark's design doc
- [React 16: A look inside the rewrite](https://engineering.fb.com/2017/09/26/web/react-16-a-look-inside-an-api-compatible-rewrite-of-our-frontend-ui-library/) — Meta engineering post-mortem of the Fiber rewrite
- [New Suspense SSR architecture](https://github.com/reactwg/react-18/discussions/37) — original React 18 working-group post

### Implementation deep-dives

- [`Scheduler.js` source](https://github.com/facebook/react/blob/main/packages/scheduler/src/forks/Scheduler.js) — `frameYieldMs`, `MessageChannel` posting
- [`ReactFiberLane.js` source](https://github.com/facebook/react/blob/main/packages/react-reconciler/src/ReactFiberLane.js) — the canonical lane definitions
- [How React Scheduler works internally](https://jser.dev/react/2022/03/16/how-react-scheduler-works/) — JSer
- [What are Lanes in React source code?](https://jser.dev/react/2022/03/26/lanes-in-react/) — JSer

### Ecosystem and analysis

- [Rendering on the Web](https://web.dev/articles/rendering-on-the-web) — Google's rendering-strategy comparison
