---
title: "Web Workers and Worklets for Off-Main-Thread Work"
description: "How Dedicated, Shared and Service Workers differ from Paint, Animation and Audio Worklets: lifecycles, structured clone versus transfer, SharedArrayBuffer and cross-origin isolation, and browser support."
date: 2026-05-19
tags: [browser, "web-apis", javascript, performance, concurrency]
---
# Web Workers and Worklets for Off-Main-Thread Work

Workers and worklets are two different answers to the same constraint: every page has exactly one main thread, and that thread is responsible for JavaScript, style and layout, paint, and event delivery. Anything that ties the main thread up beyond a frame budget shows up as jank. **Workers** move work to a sibling thread and communicate over [`postMessage()`](https://html.spec.whatwg.org/multipage/workers.html#dom-worker-postmessage); they are general-purpose and asynchronous. **Worklets** are small script contexts that the browser invokes synchronously inside a specific rendering pipeline stage; they are narrow-purpose and timing-sensitive. Confusing the two is the most common mistake — workers are the wrong tool for paint or audio, and worklets are the wrong tool for parsing a CSV.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph main["Main Thread"]
        direction TB
        js["JavaScript\n(event loop)"]
        paint["Paint"]
    end

    subgraph workers["Worker Threads (async)"]
        direction TB
        dw["Dedicated\nWorker"]
        sw["Shared\nWorker"]
        svcw["Service\nWorker"]
    end

    subgraph worklets["Worklet Contexts (sync)"]
        direction TB
        pw["Paint Worklet"]
        audiow["Audio Worklet"]
    end

    audio_graph[("Web Audio Graph")]

    js <-->|"postMessage"| dw
    js <-->|"MessagePort"| sw
    js <-->|"register"| svcw

    paint -->|"sync"| pw
    audio_graph -->|"sync per\nrender quantum"| audiow
```

*Workers vs worklets at a glance: workers communicate asynchronously over postMessage; worklets are invoked synchronously by the rendering pipeline and the audio rendering thread.*

## Mental model

Three primitives, each with a distinct ownership model, cover almost every off-main-thread case on the web platform:

1. **Workers.** Independent OS-level threads with isolated heaps and event loops, owned by the page (or the browser, in the Service Worker case). Cross-context communication uses [structured cloning](https://html.spec.whatwg.org/multipage/structured-data.html#structured-cloning) by default, [transferable objects](https://html.spec.whatwg.org/multipage/structured-data.html#transferable-objects) for zero-copy handoffs, and [`SharedArrayBuffer`](https://tc39.es/ecma262/multipage/structured-data.html#sec-sharedarraybuffer-objects) for true shared memory under [cross-origin isolation](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated).
2. **Worklets.** Restricted script contexts attached to a specific pipeline stage (paint, layout, or the audio rendering thread), defined by the [Houdini Worklets spec](https://drafts.css-houdini.org/worklets/). They have no DOM, no `fetch`, no `setTimeout`. Their power is that the browser can call them at the exact moment a paint or an audio block is being produced.
3. **Cross-thread coordination.** [Atomics](https://tc39.es/ecma262/multipage/structured-data.html#sec-atomics-object) on top of `SharedArrayBuffer` for lock-free synchronization; [`Atomics.waitAsync`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics/waitAsync) for non-blocking waits when running on the main thread.

## Worker types and lifecycle

The HTML Living Standard defines a worker as an [agent with its own event loop, JavaScript heap, and global scope](https://html.spec.whatwg.org/multipage/workers.html#worker-processing-model). It is a sibling of the document, not a child of any DOM tree.

### Dedicated Workers

A Dedicated Worker is a 1:1 channel between a creator and a worker thread, exposed through the [`Worker` interface](https://html.spec.whatwg.org/multipage/workers.html#worker).

```js title="Creating a dedicated worker" collapse={1-2,10-15}
// main.js
// Dedicated workers are bound to their creator

const worker = new Worker("/compute-worker.js", {
  type: "module", // Enable ES modules (default: 'classic')
  name: "compute", // Optional name for debugging
})

worker.postMessage({ task: "factorial", n: 1000000n })

// compute-worker.js
self.onmessage = (e) => {
  const result = computeFactorial(e.data.n)
  self.postMessage(result)
}
```

The HTML spec defines a [worker processing model](https://html.spec.whatwg.org/multipage/workers.html#worker-processing-model) in which each worker tracks an *owner set* and a *closing flag*. From the owner set the spec derives how alive the worker must be kept:

| State               | Condition                                                                         | Behavior                    |
| ------------------- | --------------------------------------------------------------------------------- | --------------------------- |
| **Actively needed** | Has a fully active `Document` owner, or is owned by another actively needed worker | Full execution permitted    |
| **Protected**       | Actively needed AND (a `SharedWorker`, has open ports, or has timers/network)     | Cannot be garbage collected |
| **Permissible**     | Has any owner, or is a `SharedWorker` within the between-loads timeout            | Allowed to exist            |
| **Suspendable**     | Permissible but not actively needed                                               | UA may pause its event loop |

[`Worker.terminate()`](https://html.spec.whatwg.org/multipage/workers.html#dom-worker-terminate) sets the closing flag, discards queued tasks, and aborts the running script — there is no graceful shutdown hook. If you need cooperative shutdown, model it explicitly with a final message and a `close()` call inside the worker.

### Shared Workers

[Shared Workers](https://html.spec.whatwg.org/multipage/workers.html#shared-workers-and-the-sharedworker-interface) implement many-to-one: every browsing context within the same origin that addresses the worker by URL and name connects to the same instance.

```js title="Shared worker connection" collapse={1-2,11-20}
// main.js (in multiple tabs)
// Multiple tabs connect to the same named worker

const worker = new SharedWorker("/shared-state.js", "session-state")
worker.port.start()
worker.port.postMessage({ action: "subscribe", channel: "updates" })
worker.port.onmessage = (e) => {
  console.log("Update:", e.data)
}

// shared-state.js
const connections = new Set()

self.onconnect = (e) => {
  const port = e.ports[0]
  connections.add(port)
  port.onmessage = (msg) => {
    // Broadcast to all connected ports. Closed tabs stay in the set
    // unless they say goodbye first.
    for (const p of connections) p.postMessage(msg.data)
  }
}
```

Differences from a Dedicated Worker:

- Communication uses an explicit [`MessagePort`](https://html.spec.whatwg.org/multipage/web-messaging.html#message-channels) accessed via `worker.port`. The port is implicitly started for `onmessage` listeners but **must be explicitly started** when using `addEventListener('message', ...)`.
- The worker survives as long as at least one owning document is alive.
- `onconnect` fires once per new context; the worker maintains its own `connections` set.
- The spec allows a [between-loads shared worker timeout](https://html.spec.whatwg.org/multipage/workers.html#dom-sharedworker), so a browser may keep the worker across a same-origin reload or navigation. Do not depend on it for durable state.

> [!NOTE]
> Shared Worker support was uneven for a long time. Safari brought it back on macOS and iOS in version 16 (2022), and Chrome on Android only added it in [version 148](https://developer.mozilla.org/en-US/docs/Web/API/SharedWorker#browser_compatibility) (May 2026). If your audience includes older browsers, fall back to [`BroadcastChannel`](https://developer.mozilla.org/en-US/docs/Web/API/BroadcastChannel) plus per-tab Dedicated Workers.

### Service Workers

[Service Workers](https://w3c.github.io/ServiceWorker/) operate under browser control rather than page control. The browser starts them in response to network or background events and terminates them when idle.

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Installing: register()
    Installing --> Installed: waitUntil resolves
    Installing --> Redundant: install rejects
    Installed --> Activating: no controlled clients, or skipWaiting()
    Activating --> Activated: activate handlers settle
    Activated --> Redundant: replaced or unregistered
    Redundant --> [*]

    state Activated {
        [*] --> Running
        Running --> Stopped: browser stops an idle worker
        Stopped --> Running: fetch, push, sync and so on
    }
```

*Stopping an idle Service Worker is not a lifecycle change: the registration stays activated and the browser starts the script again for the next event. While an older version still controls clients, a new one waits in `installed`. The [Service Workers and Cache API](service-workers-and-cache-api.md) note covers updates and caching strategies in detail.*

```js title="Service worker registration" collapse={1-3,12-20}
// main.js
// Service workers are registered, not constructed
// They control pages matching their scope

if ("serviceWorker" in navigator) {
  const reg = await navigator.serviceWorker.register("/sw.js", {
    scope: "/",
    type: "module",
  })
}

// sw.js
self.addEventListener("install", (e) => {
  e.waitUntil(caches.open("v1").then((c) => c.addAll(["/app.js", "/styles.css"])))
})

self.addEventListener("fetch", (e) => {
  e.respondWith(caches.match(e.request).then((r) => r || fetch(e.request)))
})
```

The behavioural contract differs sharply from Dedicated and Shared Workers:

| Aspect        | Dedicated/Shared Worker                  | Service Worker                                    |
| ------------- | ---------------------------------------- | ------------------------------------------------- |
| Lifetime      | Developer controls via `new`/`terminate` | Browser controls; may terminate any time          |
| Persistence   | Lives while page is open                 | Persists across page loads and browser restarts   |
| Network       | Regular `fetch` access                   | Intercepts all `fetch` requests in [scope](https://w3c.github.io/ServiceWorker/#service-worker-registration-scope) |
| DOM access    | None                                     | None (talks to clients via `Client.postMessage`)  |
| Start trigger | Explicit construction                    | `fetch`, `push`, `sync`, `notificationclick`, etc. |

Event handlers must complete quickly. Long-running work belongs inside [`event.waitUntil(promise)`](https://w3c.github.io/ServiceWorker/#dom-extendableevent-waituntil), which keeps the worker alive until the promise settles. Even with `waitUntil`, the browser will eventually stop the worker. How soon is up to the browser; Chrome documents the limits for [extension service workers](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) (30 seconds of inactivity, 5 minutes for a single request), and web Service Workers should be written with limits of that order in mind. Treat Service Worker memory as ephemeral and persist anything you need in `caches`, `IndexedDB`, or the [Origin Private File System](https://developer.mozilla.org/en-US/docs/Web/API/File_System_API/Origin_private_file_system).

> [!IMPORTANT]
> Service Workers register against an HTTPS origin (or `localhost` for development). The script's URL determines the maximum scope. A worker at `/scripts/sw.js` cannot control `/`; either move the script to the root or set the `Service-Worker-Allowed` response header to widen its scope.

### Module workers and classic workers

The `type` option on [`Worker`](https://html.spec.whatwg.org/multipage/workers.html#dom-worker) and [`ServiceWorkerContainer.register`](https://w3c.github.io/ServiceWorker/#dom-serviceworkercontainer-register) controls script loading semantics.

**Classic workers** (`type: 'classic'`, the default):

- [`importScripts()`](https://html.spec.whatwg.org/multipage/workers.html#dom-workerglobalscope-importscripts) synchronously loads and executes scripts.
- `import` / `export` statements throw `SyntaxError`.
- Strict mode is opt-in.
- Top-level `this` references the global scope.

**Module workers** (`type: 'module'`):

- ES module semantics, including `import` / `export` and dynamic `import()`.
- `importScripts()` always throws `TypeError`.
- Strict mode is on and cannot be disabled.
- Top-level `this` is `undefined`.
- `import.meta.url` resolves to the worker's script URL.
- `<link rel="modulepreload">` can warm up the dependency graph before construction. See the [web.dev module workers guide](https://web.dev/articles/module-workers) for the deployment notes.

```js title="Module worker with dynamic import" collapse={1-2,9-12}
// worker.js (type: 'module')
// Dynamic imports work in module workers

import { heavyCompute } from "./compute.js"

self.onmessage = async (e) => {
  // Dynamic import for code splitting
  const { processImage } = await import("./image-processor.js")
  const result = await processImage(e.data)
  self.postMessage(result)
}
```

A module worker must fetch its whole static import graph before any code runs, which can cost a little at startup unless the files are preloaded or bundled. In return, workers and the main thread share one module system. Module workers work in all three engines (Firefox added them for Dedicated Workers in 114 and for Service Workers in 147). Use them by default, and keep classic workers for when you must `importScripts()` from a list built at run time.

## Communication and data transfer

`postMessage` is the seam between threads. Two algorithms govern what crosses that seam: the [Structured Clone Algorithm](https://html.spec.whatwg.org/multipage/structured-data.html#structured-cloning) and the [transfer protocol](https://html.spec.whatwg.org/multipage/structured-data.html#transferable-objects).

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Main
    participant SCA as Clone
    participant Worker

    note over Main,Worker: Clone path
    Main->>SCA: serialize(value)
    SCA-->>SCA: walk graph,\ncopy bytes,\ntrack cycles
    SCA->>Worker: deserialize(copy)
    note right of Main: original\nkeeps ownership

    note over Main,Worker: Transfer path
    Main->>SCA: serialize(value, [arrayBuf])
    SCA-->>Main: detach\n(byteLength = 0)
    SCA->>Worker: hand over backing memory
    note right of Worker: zero-copy\nregardless of size
```

*Structured clone copies the data graph end-to-end and the original keeps full ownership. Transferring detaches the resource from the source and hands the backing memory to the worker as a zero-copy operation.*

### Structured clone

`postMessage()` serializes data with the [Structured Clone Algorithm](https://html.spec.whatwg.org/multipage/structured-data.html#structuredserialize), which walks the object graph, copies platform values, and tracks references to preserve cycles.

**Supported types** (per [HTML §2.7](https://html.spec.whatwg.org/multipage/structured-data.html#serializable-objects)):

- Primitives (except `Symbol`).
- `Object`, `Array`, `Map`, `Set`.
- `Date`, `RegExp`.
- `ArrayBuffer`, `TypedArray`, `DataView`.
- `Blob`, `File`, `FileList`.
- `ImageData`, `ImageBitmap`.
- `Error` (a fixed subset of properties).

**Throws `DataCloneError`:**

- Functions.
- DOM nodes.
- `Symbol` values.

**Silently lost, which is usually worse:**

- The prototype chain: class instances arrive as plain objects, without methods or private fields.
- Getters and setters: a getter is read once and its result is copied as a plain property.
- `Symbol`-keyed and non-enumerable properties.

```js title="Structured cloning behavior" collapse={1-3,15-20}
// Cycles are preserved
const obj = { name: "circular" }
obj.self = obj
worker.postMessage(obj) // Works—cycle is maintained

// Functions fail
worker.postMessage({ fn: () => {} }) // DataCloneError

// Class instances lose their prototype
class Point {
  constructor(x, y) {
    this.x = x
    this.y = y
  }
}
worker.postMessage(new Point(1, 2))
// Worker receives: { x: 1, y: 2 } (plain object, no Point prototype)

// Maps and Sets are preserved
worker.postMessage(new Map([["key", "value"]]))
// Worker receives: Map { 'key' => 'value' }
```

The same algorithm powers [`structuredClone()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone), so it is a quick way to check what will survive a `postMessage`.

### Transferable objects

[Transferables](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects) move ownership instead of copying. The source context detaches the resource, the destination context attaches it, and the underlying memory is never duplicated.

Transferable types, as [MDN lists them](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects#supported_objects):

| Family             | Transferables                                                                                                                          |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Memory             | `ArrayBuffer`                                                                                                                          |
| Messaging          | `MessagePort`                                                                                                                          |
| Graphics           | `ImageBitmap`, `OffscreenCanvas`                                                                                                       |
| Streams            | `ReadableStream`, `WritableStream`, `TransformStream`                                                                                  |
| Media              | `MediaStreamTrack`, `MediaSourceHandle`                                                                                                |
| WebCodecs          | [`AudioData`](https://www.w3.org/TR/webcodecs/#audiodata), [`VideoFrame`](https://www.w3.org/TR/webcodecs/#videoframe)                 |
| WebRTC / WebMIDI   | `RTCDataChannel`, `MIDIAccess`                                                                                                         |
| WebTransport       | `WebTransportReceiveStream`, `WebTransportSendStream`                                                                                  |

Support differs by type, so check the ones outside the first four rows. Safari, for example, could not transfer a `ReadableStream` until Safari 27 (September 2026).

> [!CAUTION]
> Typed arrays (`Uint8Array`, `Float32Array`, …) are **serializable but not transferable**. Pass `arr.buffer` in the transfer list, not `arr`. The receiving side gets a fresh typed array view over the moved buffer.

```js title="Transferring an ArrayBuffer" collapse={1-2,12-18}
// Create a 100MB buffer
const buffer = new ArrayBuffer(100 * 1024 * 1024)

console.log(buffer.byteLength) // 104857600

// Transfer ownership to worker
worker.postMessage(buffer, [buffer])

console.log(buffer.byteLength) // 0 (detached)

// Worker receives the buffer instantly
// In worker:
self.onmessage = (e) => {
  const received = e.data
  console.log(received.byteLength) // 104857600
  // Worker now owns this buffer
}
```

### Performance characteristics

Cloning cost grows with the size and shape of the data. Transfer cost is close to constant, because no bytes are copied. Two published measurements give a feel for the scale:

- Surma's [Is postMessage slow?](https://surma.dev/things/is-postmessage-slow/) concludes that even on slow devices, objects up to about 100 KiB fit a 100 ms response budget, and payloads up to about 10 KiB are safe alongside JavaScript-driven animation.
- Chrome's [transferable objects post](https://developer.chrome.com/blog/transferable-objects-lightning-fast/) (2011, old hardware) measured a 32 MB `ArrayBuffer` round trip at 302 ms when cloned and 6.6 ms when transferred.

Treat both as orientation, not a contract, and measure on the devices you care about.

| Payload | Reasonable default |
| ------- | ------------------ |
| Small, occasional messages | Clone. Simplicity wins |
| Large binary data | Transfer |
| High-frequency binary streams | Transfer, and pass a pool of buffers back and forth instead of allocating each time |
| Large object graphs | Send deltas or chunks, or encode into a transferable buffer |

### Error handling

An uncaught exception in a worker reaches the creator as an `error` event on the `Worker` object. Unhandled promise rejections do not: they stay inside the worker.

```js title="Worker error handling" collapse={1-3,14-20}
// Main thread
worker.onerror = (event) => {
  // ErrorEvent properties:
  console.error(`${event.filename}:${event.lineno}:${event.colno}`)
  console.error(event.message)
  event.preventDefault() // Suppress default console error
}

worker.onmessageerror = (event) => {
  // Fires when deserialization fails
  console.error("Failed to deserialize message")
}

// Worker can catch its own errors
self.onerror = (message, filename, lineno, colno, error) => {
  // Return true to prevent propagation to main thread
  return true
}
```

`messageerror` fires when a message arrives but cannot be deserialised, for example a `SharedArrayBuffer` sent to a context that is not allowed to share memory with the sender. (Problems on the sending side, such as transferring an already detached buffer, throw `DataCloneError` from `postMessage()` itself.) Listen for `unhandledrejection` inside the worker and post failures back explicitly.

### Higher-level abstractions: Comlink

Hand-rolling request/response IDs on top of `postMessage` is repetitive and easy to get wrong. [Comlink](https://github.com/GoogleChromeLabs/comlink) wraps both ends in a `Proxy` so the worker exports look like ordinary async methods on the main thread:

```js title="Comlink-wrapped worker" collapse={1-2,11-15}
import * as Comlink from "comlink"

const worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" })
const api = Comlink.wrap(worker)
const result = await api.factorial(1_000_000n)

// worker.js
import * as Comlink from "comlink"
Comlink.expose({
  factorial(n) { /* ... */ },
})
```

Comlink uses the same structured clone + transferable rules under the hood, so the cost model is identical — it removes boilerplate, not overhead. For zero-copy paths, pass transferables explicitly via `Comlink.transfer(value, [arrayBuffer])`.

## SharedArrayBuffer and Atomics

`SharedArrayBuffer` (SAB) gives every connected agent a view onto the same physical bytes. The price is cross-origin isolation, because shared memory plus a high-resolution counter is enough to defeat the [Spectre side-channel defences](https://web.dev/articles/why-coop-coep) the platform put in place in 2018.

### Cross-origin isolation requirements

Two response headers have to be present before `SharedArrayBuffer` is exposed to your page (per the [MDN COEP guide](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Embedder-Policy#features_that_depend_on_cross_origin_isolation)):

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

In an iframe, the [`cross-origin-isolated` permission policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Permissions-Policy/cross-origin-isolated) must also allow it.

- `COOP: same-origin` severs the relationship between your top-level document and any cross-origin popups, so a malicious opener cannot reach into your `window`.
- `COEP: require-corp` requires every cross-origin subresource to opt in via a [`Cross-Origin-Resource-Policy`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Resource-Policy) header (or use `crossorigin` on the embedding tag).
- The `credentialless` variant of COEP is the pragmatic fallback when you embed third-party assets that you cannot make CORS-aware: cross-origin no-cors fetches go through, but the browser strips cookies and credentials so the response cannot leak per-user data. Safari does not support it.
- Chromium 137 and later also offers [`Document-Isolation-Policy`](https://developer.chrome.com/blog/document-isolation-policy), which isolates one document without COOP and COEP constraints on the rest of the page.

```js title="Checking cross-origin isolation" collapse={1-3}
// Runtime check before using SharedArrayBuffer
if (!crossOriginIsolated) {
  throw new Error("SharedArrayBuffer requires cross-origin isolation")
}

const sab = new SharedArrayBuffer(1024)
const view = new Int32Array(sab)
```

[`Window.crossOriginIsolated`](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated) is the runtime feature switch; check it before constructing a SAB and have a clone-based fallback for cases where the headers cannot be set (third-party iframes, classic CDNs, etc.).

### Atomics operations

[`Atomics`](https://tc39.es/ecma262/multipage/structured-data.html#sec-atomics-object) provides the synchronization primitives. Each operation maps onto a hardware atomic instruction; semantics are sequentially consistent within the [JavaScript memory model](https://tc39.es/ecma262/multipage/memory-model.html).

```js title="Single-slot producer and consumer" collapse={1-5}
// control[0]: 0 = slot empty, 1 = slot full
const sab = new SharedArrayBuffer(16)
const control = new Int32Array(sab, 0, 1)
const data = new Float64Array(sab, 8, 1)

// In the producer worker
function produce(value) {
  while (Atomics.load(control, 0) === 1) Atomics.wait(control, 0, 1) // wait while full
  data[0] = value
  Atomics.store(control, 0, 1)
  Atomics.notify(control, 0)
}

// In the consumer worker
function consume() {
  while (Atomics.load(control, 0) === 0) Atomics.wait(control, 0, 0) // wait while empty
  const value = data[0]
  Atomics.store(control, 0, 0)
  Atomics.notify(control, 0)
  return value
}
```

The rest of the toolbox is `add`, `sub`, `and`, `or`, `xor`, `exchange` and `compareExchange`.

> [!WARNING]
> [`Atomics.wait()`](https://tc39.es/ecma262/multipage/structured-data.html#sec-atomics.wait) blocks the calling thread. On a page's main thread it throws a `TypeError`, because blocking there would freeze input and rendering. Use [`Atomics.waitAsync()`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Atomics/waitAsync) (Baseline newly available since November 2025) to get a `Promise`-based wait that the main thread can `await` without stalling the event loop.

### Why cross-origin isolation?

Shared memory plus a worker that increments a counter as fast as possible is a high-resolution clock. Combined with a microarchitectural side-channel like Spectre, that clock is enough to read memory across the same address space.

```js title="High-resolution timing via SharedArrayBuffer" collapse={1-2,8-12}
// Attacker spins in a worker, incrementing a counter
// Main thread reads the counter before/after a memory access
// The delta reveals cache timing, potentially leaking memory contents

const sab = new SharedArrayBuffer(4)
const counter = new Int32Array(sab)

// Worker thread (spinning)
while (true) Atomics.add(counter, 0, 1)

// Main thread measures timing
const start = Atomics.load(counter, 0)
// ... memory access ...
const elapsed = Atomics.load(counter, 0) - start
```

Cross-origin isolation does not remove the clock. It changes what is within reach of it:

1. `Cross-Origin-Opener-Policy` separates your page from cross-origin windows, so they do not end up in the same process group.
2. `Cross-Origin-Embedder-Policy` makes every cross-origin subresource opt in, so nothing lands in your process without its owner agreeing.
3. Only isolated pages get the sharper tools. [`performance.now()`](https://developer.mozilla.org/en-US/docs/Web/API/Performance/now#security_requirements), for example, is coarsened to 100 µs normally and 5 µs when isolated.

The [web.dev cross-origin isolation guide](https://web.dev/articles/cross-origin-isolation-guide) walks through a rollout: report-only headers first, then `credentialless` where it helps, then `require-corp` once embedded assets send CORP headers.

## Worklets: hooks into the rendering pipeline

Worklets exist because workers cannot meet the timing contract of the rendering pipeline. The [Houdini Worklets specification](https://drafts.css-houdini.org/worklets/) defines them as lightweight global scopes that the user agent invokes synchronously inside the relevant pipeline stage. There may be more than one global scope per worklet, and the spec lets the browser create and discard them as it likes.

### Why worklets exist

Workers communicate asynchronously, which means their results arrive after the frame they were intended for has already been painted:

```js title="Why workers fail for paint" collapse={1-4}
// Problem: Worker results arrive too late
worker.postMessage({ width: 100, height: 100 })
worker.onmessage = (e) => {
  // This runs AFTER the current frame has painted
  element.style.backgroundImage = `url(${e.data})`
  // User sees a frame with the OLD background
}
```

Worklets are called synchronously inside the phase that needs them:

```css
/* Paint worklet runs during paint phase */
.custom-bg {
  background: paint(custom-gradient);
}
/* Browser calls paint() synchronously before compositing */
```

### Worklet restrictions

Synchronous integration costs flexibility. The [Worklet global scope](https://drafts.css-houdini.org/worklets/#worklets-section) is intentionally minimal:

| Restriction                   | Reason                                     |
| ----------------------------- | ------------------------------------------ |
| No DOM access                 | Would require cross-thread synchronization |
| No `fetch()` or network       | Would block rendering                      |
| No `setTimeout`/`setInterval` | Timing tied to render events               |
| Limited global scope          | Prevents accidental expensive operations   |
| Multiple instances            | Browser may parallelize execution          |

For paint and layout worklets, never rely on instance or global state surviving between calls: pass everything in through properties and arguments. Audio worklet processors are the exception, since each node keeps one processor instance that can hold state.

### Paint Worklet (CSS Painting API)

[Paint Worklets](https://drafts.css-houdini.org/css-paint-api/) generate custom CSS `<image>` values during the paint phase. They register a class with a `paint(ctx, geom, props)` method; the browser calls it whenever a `paint(name)` CSS function needs to be resolved.

```js title="Registering a paint worklet" collapse={1-4,25-35}
// paint-checkerboard.js
// Paint worklets define custom CSS image generators

class CheckerboardPainter {
  static get inputProperties() {
    return ["--checker-size", "--checker-color-1", "--checker-color-2"]
  }

  paint(ctx, geom, props) {
    const size = parseInt(props.get("--checker-size")) || 32
    const color1 = props.get("--checker-color-1").toString() || "#fff"
    const color2 = props.get("--checker-color-2").toString() || "#000"

    for (let y = 0; y < geom.height; y += size) {
      for (let x = 0; x < geom.width; x += size) {
        const isEven = (x / size + y / size) % 2 === 0
        ctx.fillStyle = isEven ? color1 : color2
        ctx.fillRect(x, y, size, size)
      }
    }
  }
}

registerPaint("checkerboard", CheckerboardPainter)

// main.js - register the worklet
CSS.paintWorklet.addModule("/paint-checkerboard.js")
```

```css title="Using the paint worklet" collapse={1-2}
/* CSS usage */
.checkerboard {
  --checker-size: 20;
  --checker-color-1: #f0f0f0;
  --checker-color-2: #333;
  background: paint(checkerboard);
}
```

[`PaintRenderingContext2D`](https://drafts.css-houdini.org/css-paint-api/#paintrenderingcontext2d) is a strict subset of `CanvasRenderingContext2D`:

- Supported: `fillRect`, `strokeRect`, `drawImage`, `arc`, `bezierCurveTo`, path operations, transforms.
- **Not** supported: text rendering (`fillText`, `strokeText`), `getImageData`, `putImageData`. Text is excluded because it would require pulling font metrics into the paint context.

Browser behaviour to be aware of:

- The browser may cache results when size, custom property values, and arguments are unchanged.
- Elements outside the viewport may defer painting until they scroll into view.
- A `paint()` call that takes too long is terminated and the painted area falls back to transparent.

**Support:** Chromium-based browsers ship the API; [Safari and Firefox do not](https://developer.mozilla.org/en-US/docs/Web/API/CSS_Painting_API#browser_compatibility) ([caniuse: css-paint-api](https://caniuse.com/css-paint-api)). Use the [`css-paint-polyfill`](https://github.com/GoogleChromeLabs/css-paint-polyfill) for cross-browser parity, or treat custom paint as a progressive enhancement layered on top of a static background.

### Animation Worklet

[`AnimationWorklet`](https://drafts.css-houdini.org/css-animation-worklet-1/) was Houdini's answer to scripted, jank-resistant animation: an animator class driven by a scroll or document timeline, setting `effect.localTime` directly, in principle off the main thread.

It ran as an [origin trial starting in Chrome 71](https://chromestatus.com/feature/5762982487261184) and never shipped to stable, and no other engine implemented it. Its main use case, scroll-linked effects, is now covered declaratively by [CSS scroll-driven animations](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Scroll-driven_animations) (`animation-timeline`, `scroll-timeline`, `view-timeline`), supported in Chrome 115+ and Safari 26+, with Firefox still keeping them behind a flag. Treat Animation Worklet as history.

The pattern is worth noticing: where a Houdini API stalled, a declarative feature that the browser can optimise without calling your script tended to take its place. Audio has no declarative equivalent, and Audio Worklet thrived.

### Audio Worklet

[`AudioWorklet`](https://www.w3.org/TR/webaudio/#audioworklet) processes audio samples on the [Web Audio rendering thread](https://www.w3.org/TR/webaudio/#audio-graph-rendering) under hard real-time constraints. Each `process()` call has to fill the output before the next render quantum is due.

```js title="Custom gain processor" collapse={1-4,25-40}
// gain-processor.js
// Audio worklet for custom sample processing

class GainProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      {
        name: "gain",
        defaultValue: 1.0,
        minValue: 0,
        maxValue: 2,
        automationRate: "a-rate", // per-sample automation
      },
    ]
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0]
    const output = outputs[0]
    const gain = parameters.gain

    for (let channel = 0; channel < output.length; channel++) {
      for (let i = 0; i < output[channel].length; i++) {
        // gain may be k-rate (single value) or a-rate (per-sample)
        const g = gain.length > 1 ? gain[i] : gain[0]
        output[channel][i] = input[channel]?.[i] * g || 0
      }
    }
    return true // Continue processing
  }
}

registerProcessor("gain-processor", GainProcessor)

// main.js
const ctx = new AudioContext()
await ctx.audioWorklet.addModule("/gain-processor.js")

const source = ctx.createOscillator()
const gainNode = new AudioWorkletNode(ctx, "gain-processor")
gainNode.parameters.get("gain").value = 0.5

source.connect(gainNode)
gainNode.connect(ctx.destination)
source.start()
```

**Render quantum:** 128 sample-frames by default, which at 48 kHz is about 2.67 ms per callback ([spec](https://www.w3.org/TR/webaudio/#render-quantum-size), [MDN](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorkletProcessor/process)). Chrome 153 (September 2026) added `renderSizeHint` on the `AudioContext` constructor to ask for another size, from [Web Audio 1.1](https://www.w3.org/TR/webaudio-1.1/#AudioContextOptions). Firefox and Safari do not support it, so read the block length from the buffers instead of hard-coding 128.

**Communication.** Use a [`MessagePort`](https://developer.mozilla.org/en-US/docs/Web/API/AudioWorkletNode/port) (accessed via `node.port` / `this.port`) for control messages. Allocations and I/O inside `process()` are unsafe — the audio thread cannot tolerate a GC pause or an OS scheduling hiccup. Pre-allocate every buffer and parameter array in the constructor.

**Support:** all modern browsers, Baseline since Safari 14.1 shipped it in 2021.

### Layout Worklet

The [CSS Layout API](https://drafts.css-houdini.org/css-layout-api/) lets a script implement a layout algorithm, such as masonry, by registering a class with `registerLayout()`. It is only available behind a flag in Chromium, and neither Firefox nor Safari implements it. Not for production.

## Choosing a primitive

When more than one primitive could work, picking the wrong one usually shows up as either jank (worker results arriving too late) or starvation (worklet code attempting work it cannot do). The decision tree below collapses the choice down to one or two questions.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    start(("Off-main\nwork?"))

    pipeline_q{"In render\npipeline?"}

    audio_q{"Audio\nsamples?"}
    paint_q{"Custom CSS\nimage?"}
    scroll_q{"Scroll-linked\nanim?"}

    network_q{"Network\nintercept?"}
    cross_tab_q{"Cross-tab\nstate?"}
    shared_mem_q{"Shared\nmemory?"}

    audio_w[/"Audio Worklet"/]
    paint_w[/"Paint Worklet"/]
    scroll_w[/"Scroll-driven\nAnimations"/]
    sw_pick[/"Service Worker"/]
    shared_w_pick[/"Shared Worker"/]
    sab_pick[/"SAB + Atomics"/]
    dedicated_w_pick[/"Dedicated Worker"/]

    start --> pipeline_q

    pipeline_q -- yes --> audio_q
    audio_q -- yes --> audio_w
    audio_q -- no  --> paint_q
    paint_q -- yes --> paint_w
    paint_q -- no  --> scroll_q
    scroll_q -- yes --> scroll_w
    scroll_q -- no --> css_only[/"Use CSS or\nthe main thread"/]

    pipeline_q -- no --> network_q
    network_q -- yes --> sw_pick
    network_q -- no  --> cross_tab_q
    cross_tab_q -- yes --> shared_w_pick
    cross_tab_q -- no  --> shared_mem_q
    shared_mem_q -- yes --> sab_pick
    shared_mem_q -- no  --> dedicated_w_pick
```

*Decision tree: pick a worklet when the work has to land inside a render-pipeline stage; pick a worker otherwise; reach for SharedArrayBuffer only when lock-free shared memory is genuinely required.*

| Scenario                                  | Recommended                              | Why                                          |
| ----------------------------------------- | ---------------------------------------- | -------------------------------------------- |
| Heavy computation (WASM, crypto, parsing) | Dedicated Worker                         | Isolates CPU work from UI                    |
| Cross-tab shared state                    | Shared Worker (with BroadcastChannel fallback) | Single instance serves multiple tabs         |
| Offline support, caching                  | Service Worker                           | Intercepts network, persists across sessions |
| Custom CSS backgrounds/borders            | Paint Worklet (Chromium) + polyfill      | Synchronous with paint phase                 |
| Scroll-linked animations                  | CSS Scroll-driven Animations             | Animation Worklet never shipped              |
| Real-time audio effects                   | Audio Worklet                            | Runs on the audio rendering thread           |
| Large binary transfers (> 1 MB)           | Worker + Transferables                   | Zero-copy transfer                           |
| Lock-free shared state                    | `SharedArrayBuffer` + Atomics            | True shared memory (requires COOP/COEP)      |
| Canvas rendering off the main thread      | `OffscreenCanvas` in a Dedicated Worker  | The canvas is transferred to the worker      |

## Debugging and profiling

### Chrome DevTools

#### Workers

- The Sources panel's *Threads* sidebar lists every active worker; pause and console-eval target the selected one.
- The Performance panel shows each worker as its own track in the flame chart.
- The Memory panel can take heap snapshots of any worker.

#### Worklets

- Paint Worklets: enable *Paint flashing* in the Rendering drawer to see when a `paint()` invocation runs.
- Audio Worklets: the [WebAudio panel](https://developer.chrome.com/docs/devtools/webaudio) shows the audio context's state and render capacity.

### Common issues

#### A worker won't start

- Check the console for fetch errors — 404s, CORS, or mixed content.
- Module workers need a JavaScript MIME type on the response (`text/javascript` or `application/javascript`).
- Mixed content blocks an HTTP worker URL on an HTTPS page.

#### Messages aren't arriving

- Confirm `port.start()` has been called on `SharedWorker` and `MessageChannel` ports when using `addEventListener` (the `onmessage` setter starts the port implicitly).
- Watch for `DataCloneError` in the console — usually a function or DOM node sneaking into the payload.
- Make sure the worker hasn't been terminated (`worker.terminate()` is immediate and silent).

#### `SharedArrayBuffer` is `undefined`

- Verify `crossOriginIsolated === true` from a console in the affected document.
- Check the response headers for both COOP and COEP, and that no parent frame's `Permissions-Policy` is blocking it.
- Make sure every cross-origin subresource has `Cross-Origin-Resource-Policy` set, or switch COEP to `credentialless` if you cannot.

## Takeaways

Workers give general-purpose parallelism with message-passing isolation. Worklets plug into the rendering pipeline where an asynchronous reply would arrive too late; Audio Worklet delivers on that everywhere, Paint Worklet only in Chromium, and Animation Worklet never made it.

Start with a Dedicated Worker and transferables. Reach for `SharedArrayBuffer` only when copying or transferring is the measured bottleneck, and for a worklet only when the work has to take part in a specific pipeline stage.

## References

- [WHATWG HTML Living Standard — Workers](https://html.spec.whatwg.org/multipage/workers.html) — authoritative worker lifecycle and API specification.
- [WHATWG HTML — Structured Data](https://html.spec.whatwg.org/multipage/structured-data.html) — structured clone algorithm and transferable objects.
- [W3C Service Workers](https://w3c.github.io/ServiceWorker/) — Service Worker lifecycle and event model.
- [W3C CSS Painting API Level 1](https://drafts.css-houdini.org/css-paint-api/) — Paint Worklet specification.
- [W3C CSS Animation Worklet API](https://drafts.css-houdini.org/css-animation-worklet-1/) — Animation Worklet specification (historical).
- [W3C Web Audio API — AudioWorklet](https://www.w3.org/TR/webaudio/#audioworklet) — Audio Worklet specification.
- [ECMA-262 — Atomics and SharedArrayBuffer](https://tc39.es/ecma262/multipage/structured-data.html#sec-atomics-object) — language-level shared memory primitives.
- [MDN — Web Workers API](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API) — comprehensive API reference.
- [MDN — Transferable Objects](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Transferable_objects) — transferable types reference.
- [web.dev — Cross-Origin Isolation Guide](https://web.dev/articles/cross-origin-isolation-guide) — COOP/COEP rollout strategy.
- [web.dev — Module Workers](https://web.dev/articles/module-workers) — module worker usage patterns.
- [Chrome Platform Status: Animation Worklet](https://chromestatus.com/feature/5762982487261184) — origin trial history.
- [MDN — CSS Scroll-driven Animations](https://developer.mozilla.org/en-US/docs/Web/CSS/Guides/Scroll-driven_animations) — declarative replacement for scroll-linked Animation Worklet use cases.
- [Chrome Developers — Transferable Objects: Lightning Fast](https://developer.chrome.com/blog/transferable-objects-lightning-fast/) — the original transfer versus clone post.
- [Surma — Is postMessage slow?](https://surma.dev/things/is-postmessage-slow/) — structured clone cost against frame budgets.
