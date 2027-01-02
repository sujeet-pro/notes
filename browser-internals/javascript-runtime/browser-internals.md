---
title: "Browser Architecture: Processes, Caching, and Extensions"
description: "How Chromium splits work across processes and threads, layers its caches from DNS to disk, loads pages speculatively, and injects extension content scripts."
date: 2023-09-02
lastVerified: 2027-01-02
tags: [browser, rendering, architecture, "web-platform", performance, security]
---
# Browser Architecture: Processes, Caching, and Extensions

A modern browser behaves like a small operating system: several processes with different privileges, caches stacked several layers deep, and an extension system that reaches into pages at fixed moments. This note walks through how Chromium does it, and why that matters when you debug a slow or misbehaving page.

## The multi-process model

Browsers run code from strangers all day, so Chromium treats the rendering engine as potentially hostile. The privileged **browser process** coordinates everything else over an IPC system called Mojo.

```mermaid
%% Diagram: Chromium multi-process architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    BP["Browser process<br/>UI, navigation, policy"]
    NP["Network service<br/>DNS, HTTP, disk cache"]
    GPU["GPU / Viz process<br/>raster, display compositor"]
    R["Renderer processes<br/>Blink, V8, one site each"]
    Ext["Extension process<br/>service worker, extension pages"]

    BP <-->|Mojo| NP
    BP <-->|Mojo| GPU
    BP <-->|Mojo| R
    BP <-->|Mojo| Ext
    R -->|compositor frames| GPU
    R <-->|URLLoaderFactory| NP
```

*The browser process sets things up; renderers then talk to the network service and the GPU process directly for the high-volume work.*

| Process   | Privileges              | Responsibility                                       |
| :-------- | :---------------------- | :--------------------------------------------------- |
| Browser   | Full OS access          | UI, navigation, permissions, policy, coordination    |
| Renderer  | Sandboxed, site-locked  | DOM, CSS, JavaScript, layout, paint                  |
| GPU       | Graphics access         | Rasterization, compositing, display                  |
| Network   | Network stack           | DNS, HTTP, TLS, cookies, HTTP cache                  |
| Utility   | Task-specific, sandboxed | Audio, decoding untrusted data, other isolated work |
| Extension | Extension APIs          | Background workers and extension pages               |

### What the split buys, and what it costs

A single-process browser fails as a unit: one crashing plugin takes every tab with it, and a memory-safety bug in the renderer has the whole application to play with. Splitting gives you:

- **Security:** a compromised renderer cannot reach the file system, network stack or other sites without a second bug.
- **Stability:** a crashed renderer takes down only its own tabs, and the GPU process or network service can restart on their own.
- **Performance isolation:** heavy JavaScript on one site does not freeze another.

The bill arrives as memory (each renderer has its own V8 heap and Blink data structures), IPC overhead, and a codebase that has to handle crashes and distributed state.

### Browser process

The browser process runs no web content. It manages windows and tabs, navigation, permission prompts, storage, and policy checks such as CSP `frame-ancestors`. It keeps a `RenderProcessHost` for each renderer and a `RenderFrameHost` for each document, including iframes, to track what that document is allowed to do.

### Renderer processes

Renderers parse HTML, run JavaScript, and do style, layout and paint. Two restrictions matter:

- **Sandboxed.** Per the [sandbox design doc](https://chromium.googlesource.com/chromium/src/+/main/docs/design/sandbox.md), Linux uses [seccomp-bpf](https://chromium.googlesource.com/chromium/src/+/main/sandbox/linux/README.md), Windows a restricted token and job object, and macOS [Seatbelt profiles](https://chromium.googlesource.com/chromium/src/+/HEAD/sandbox/mac/seatbelt_sandbox_design.md). A renderer cannot open arbitrary files, bind sockets or execute other programs.
- **Site-locked.** With Site Isolation, a renderer may only touch data for its assigned site, and the browser's `ChildProcessSecurityPolicy` rejects IPC messages that break the lock. See [process model and Site Isolation](https://chromium.googlesource.com/chromium/src/+/main/docs/process_model_and_site_isolation.md).

### GPU process

The GPU process (which hosts Viz) rasterizes, combines the output of all renderers into the final frame, and runs accelerated video decode, WebGL and WebGPU. Graphics drivers are a rich source of crashes, and this is where those crashes are contained.

### Network service and utility processes

The [network service](https://chromium.googlesource.com/chromium/src/+/main/services/network/README.md) owns DNS, connections, TLS, the HTTP cache and cookies. On desktop it runs in its own utility process; on Android it runs inside the browser process to save memory. The browser holds the privileged `NetworkContext` interface, which renderers never see. For each renderer it creates a `URLLoaderFactory` bound to that renderer's origin lock.

Other sandboxed utility processes host work that should stay out of the browser process, such as decoding untrusted data, audio (on desktop) and archive extraction. Some exit when idle.

### Mojo IPC

Mojo is Chromium's capability-based IPC system. Interfaces are declared in `.mojom` files, which generate C++, JavaScript and Java bindings, and holding an endpoint of an interface *is* the permission to call it. Its primitives are **message pipes** for structured messages, **data pipes** for byte streams such as response bodies, and **shared buffers** for shared memory.

The [Mojo README](https://chromium.googlesource.com/chromium/src/+/HEAD/mojo/README.md) says that, compared with the legacy IPC system, "making a Mojo call is about 1/3 faster and uses 1/3 fewer context switches". (The widely repeated "3× faster" is not what it says.)

```mermaid
%% Diagram: A renderer fetching a resource over Mojo
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant R as Renderer
    participant N as Network service
    R->>N: CreateLoaderAndStart (URLLoaderFactory)
    N-->>R: OnReceiveResponse (URLLoaderClient)
    N-->>R: Body bytes (data pipe)
```

*Requests are not proxied through the browser process. The network service checks each request's initiator against the factory's origin lock.*

## Site Isolation: the security boundary

Site Isolation puts documents from different sites in different processes. It is the main defence against compromised renderers and against side-channel attacks such as Spectre.

The unit is the **site**, not the origin:

- **Origin:** scheme, host and port, for example `https://sub.example.com:443`.
- **Site:** scheme and eTLD+1 (the registrable domain), for example `https://example.com`.

The reason is historical. Two same-site pages that both set `document.domain = 'example.com'` got synchronous access to each other's DOM, which forced them to share a process.

> [!NOTE]
> Chromium now uses [origin-keyed agent clusters by default](https://developer.chrome.com/blog/document-domain-setter-deprecation), and the `document.domain` setter has been progressively disabled since Chrome 115. Pages can opt back in with `Origin-Agent-Cluster: ?0`. Treat the origin as the security boundary in new code and use `postMessage()` across origins. Process allocation is still keyed by site.

A cross-site iframe therefore runs in a separate renderer, as an **out-of-process iframe** (OOPIF). Subdomains of one site may share a renderer, even across tabs.

```mermaid
%% Diagram: A cross-site iframe hosted out of process
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    B["Browser process<br/>enforces each renderer's site lock"]
    A["Renderer A<br/>shop.example top frame"]
    C["Renderer B<br/>payments.example iframe"]
    V["GPU / Viz process"]

    B -- Mojo --> A
    B -- Mojo --> C
    A <-. "postMessage only" .-> C
    A -- "compositor frame" --> V
    C -- "compositor frame" --> V
    V --> S["One frame on screen"]
```

*The two frames share no memory. Viz stitches their output together.*

Once a renderer is locked to a site, it stays locked for life. That contains a renderer exploit to one site's data, stops universal XSS bugs at the process boundary, and keeps other sites' memory out of reach of speculative-execution attacks.

## Threads inside a renderer

| Thread         | Runs                                                                                  |
| :------------- | :------------------------------------------------------------------------------------ |
| Main           | JavaScript, DOM, HTML and CSS parsing, style, layout, paint, layerization, hit testing |
| Compositor     | Scroll and other input, compositor-driven animations, tiling and raster scheduling    |
| Raster workers | Image decode and rasterization work                                                   |

The main thread is the usual bottleneck. JavaScript has synchronous DOM access by design, so a 100 ms computation stalls everything else that thread does. The compositor thread is the escape hatch: scrolling, and animations of `transform` and `opacity`, can keep going from already-rasterized layers while the main thread is busy.

```mermaid
%% Diagram: A frame's path from the main thread to the screen
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    M["Main thread<br/>style, layout, paint"] -- commit --> C["Compositor thread<br/>tiles, schedules"]
    C --> R["Raster workers<br/>and GPU process"]
    R --> C
    C -- "compositor frame" --> V["Viz<br/>aggregate and draw"]
```

*Commit is the hand-off. After it, the compositor can work while the main thread starts on the next frame.*

The catch is input handlers. A non-passive `wheel` or touch listener forces the compositor to wait for JavaScript before it can scroll, because the handler might call `preventDefault()`.

Each thread that runs JavaScript has its own V8 isolate. Blink's bindings layer (`platform/bindings`) connects DOM objects to their JavaScript wrappers, and V8's microtasks are run from Blink's event loop. So `document.body` is a call from V8 into Blink, and dispatching a DOM event is a call from Blink into V8.

The [Critical Rendering Path series](../critical-rendering-path/crp-rendering-pipeline-overview.md) covers the rendering stages in detail.

## Caching layers

A request passes several caches before it reaches the network, and each one it falls through costs more than the last.

```mermaid
%% Diagram: Cache lookup order for a subresource fetch
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Req["Resource request"] --> Mem{"Renderer memory cache"}
    Mem -- miss --> SW{"Service worker fetch handler"}
    SW -- "not handled" --> Disk{"HTTP cache"}
    Disk -- "miss or stale" --> Sock{"Reusable connection?"}
    Sock -- no --> DNS{"Host in DNS cache?"}
    DNS -- no --> Resolve["Resolve name"]
    DNS -- yes --> Connect["TCP and TLS, or QUIC"]
    Resolve --> Connect
    Connect --> Net["Origin or CDN"]
    Sock -- yes --> Net
```

*A hit at any level ends the search. A stale HTTP cache entry turns into a conditional request (`If-None-Match` or `If-Modified-Since`).*

### Renderer memory cache

Blink keeps recently used resources in the renderer's memory. It is separate from the HTTP cache and serves repeat requests within a page almost instantly.

### DNS cache

Per the [`net/dns` README](https://chromium.googlesource.com/chromium/src/+/main/net/dns/README.md), one `HostResolverManager`, owned by the network service, handles resolution. It checks a `HostCache`, then asks either the operating system's resolver (`getaddrinfo`, so the OS cache and `/etc/hosts` apply) or Chromium's built-in client, which speaks plain DNS or DNS over HTTPS.

- Each `URLRequestContext` has its own cache, which keeps profiles and incognito apart.
- Concurrent lookups for the same name are merged into one job.
- Entries expire according to the record's TTL. Cronet can also serve stale results while it refreshes in the background.
- The cache is bounded and partitioned by `NetworkAnonymizationKey`. When it needs room it evicts stale or soonest-expiring entries, not the least recently used.

`chrome://net-internals/#dns` shows and clears it.

### Connection reuse

A new connection means TCP and TLS (or QUIC) handshakes before the first byte of the request, so the socket pool tries hard to reuse one.

- HTTP/1.1: up to 6 connections per host.
- HTTP/2 and HTTP/3: one multiplexed connection, which can even serve [other origins](https://daniel.haxx.se/blog/2016/08/18/http2-connection-coalescing/) when the certificate and IP address allow it.
- Idle connections live until the server or the client closes them. There is no universal default: Apache's [`KeepAliveTimeout`](https://httpd.apache.org/docs/2.4/mod/core.html#keepalivetimeout) is 5 s, nginx's [`keepalive_timeout`](https://nginx.org/en/docs/http/ngx_http_core_module.html#keepalive_timeout) is 75 s, and Chrome keeps used idle sockets for a few minutes.

`chrome://net-internals/#sockets` shows the pool.

### HTTP cache

The [HTTP cache](https://www.chromium.org/developers/design-documents/network-stack/http-cache/) stores responses on disk and applies the usual freshness and validation rules. Chromium has two established disk backends and picks a default per platform.

- **Block-file backend** (Windows), described in the [disk cache design doc](https://www.chromium.org/developers/design-documents/network-stack/disk-cache/): a memory-mapped index, plus block files with 256 B, 1 KB and 4 KB blocks. A record takes up to four blocks; anything over 16 KB goes into its own file. Eviction is LRU with separate lists by how often an entry was reused.
- **[Simple Cache backend](https://www.chromium.org/developers/design-documents/network-stack/disk-cache/very-simple-backend/)** (Android, Linux, ChromeOS, macOS): one file per entry plus an index. It gives up some compactness for much simpler crash recovery.

A newer SQL-based backend is also being tried as an experiment.

Two behaviours are worth knowing. **Cache locking** allows one writer and many readers per entry, so concurrent requests for the same resource do not all hit the network. **Sparse entries** store only the byte ranges actually fetched, which is what makes seeking in video and resuming downloads efficient.

## Speculative loading

Speculation trades bandwidth and memory for latency the user never sees.

### Preload scanner

A synchronous script blocks the HTML parser. Rather than sit idle, Chromium runs a lightweight second pass, the **preload scanner**, over the markup ahead of it and starts fetches early.

| It finds                              | It misses                                     |
| :------------------------------------ | :-------------------------------------------- |
| `<img src>` and `srcset`              | Elements injected by JavaScript               |
| `<link rel="stylesheet">` and preload | CSS `background-image`                        |
| `<script src>`, including async/defer | URLs hidden in `data-` attributes (lazy load) |

The right-hand column is a practical checklist: if your largest image is on it, the browser finds it late. See [Don't fight the preload scanner](https://web.dev/articles/preload-scanner).

### Resource hints

```html
<link rel="dns-prefetch" href="https://api.example.com" />
<link rel="preconnect" href="https://cdn.example.com" />
<link rel="preload" href="/critical.css" as="style" />
<link rel="prefetch" href="/next-page.html" />
```

| Hint           | Does                                        | Cost and use                                                      |
| :------------- | :------------------------------------------ | :---------------------------------------------------------------- |
| `dns-prefetch` | Resolves the name                           | Nearly free; fine for many third-party origins                    |
| `preconnect`   | DNS, TCP and TLS                            | Holds a socket; keep to a few origins you will certainly use      |
| `preload`      | Fetches a resource this page needs          | Competes with other critical requests; for late-discovered files  |
| `prefetch`     | Fetches, at low priority, for a later page  | Wasted bytes if the user never goes there                         |

### Speculation Rules and prerendering

**Prerendering** renders a whole page in the background before the user navigates to it, so activation is close to instant. The [Speculation Rules API](https://developer.chrome.com/docs/web-platform/prerender-pages) (Chrome 109+) declares which URLs to prepare:

```html
<script type="speculationrules">
  {
    "prerender": [{ "urls": ["/next-page", "/product/123"] }]
  }
</script>
```

The `source` key can be omitted since Chrome 121; earlier versions need `"source": "list"`.

**Eagerness** controls when a rule fires:

| Level          | Trigger                                                          | Notes                                                                           |
| :------------- | :--------------------------------------------------------------- | :------------------------------------------------------------------------------ |
| `immediate`    | As soon as the rules are seen                                    | Default for list rules; use sparingly                                           |
| `eager`        | Desktop: ~10 ms hover. Mobile: 50 ms after the link enters view  | Same as `immediate` before Chrome 143; mobile heuristic since January 2026      |
| `moderate`     | Desktop: ~200 ms hover or `pointerdown`                          | On mobile, viewport heuristics (500 ms after scrolling stops) since August 2025 |
| `conservative` | Pointer or touch down                                            | Default for document rules; cheapest and most likely to be used                 |

Chrome limits how many speculations can be live at once. The interaction-driven levels (`eager`, `moderate`, `conservative`) are first in, first out: going over the limit drops the oldest.

| Eagerness                      |  Max prefetches | Max prerenders |
| :----------------------------- | --------------: | -------------: |
| `immediate`                    |              50 |             10 |
| `eager` / `moderate` (desktop) |               2 |              2 |
| `eager` / `moderate` (mobile)  | 6 (Chrome 150+) |              2 |
| `conservative`                 |               2 |              2 |

Chrome skips speculation in Data Saver and energy saver modes and under memory pressure. Cross-origin iframes inside a prerendered page are not loaded until activation by default; from Chrome 159 the embedding page can opt in with `Supports-Loading-Mode: prerender-cross-origin-frames`.

Every unused prerender is CPU, memory and bandwidth spent for nothing, so prerender only likely destinations. A rough budget of no more than 30 % wasted prerenders is a sensible starting point; it is a rule of thumb, not a Chrome limit.

## Workers

Workers move JavaScript off the main thread.

### Dedicated workers

```javascript
// main.js
const worker = new Worker("worker.js")
worker.postMessage({ data: largeArray })
worker.onmessage = (e) => console.log(e.data)

// worker.js
self.onmessage = (e) => {
  self.postMessage(heavyComputation(e.data))
}
```

A dedicated worker has its own thread, V8 isolate and global scope, and no DOM. Data crosses by structured clone (a copy) or transfer (a hand-over). It normally runs in the same renderer process as the page that created it.

### Shared workers

```javascript
// in each tab
const shared = new SharedWorker("shared.js")
shared.port.postMessage("hello")

// shared.js
self.onconnect = (e) => {
  const port = e.ports[0]
  port.onmessage = (event) => {
    /* handle */
  }
}
```

Same-origin pages that use the same script URL and `name` share one instance. It is useful for holding one connection or piece of state for several tabs.

### Service workers

A service worker sits between its pages and the network, which is what makes offline behaviour and custom caching possible.

```javascript
// sw.js
self.addEventListener("fetch", (event) => {
  event.respondWith(caches.match(event.request).then((cached) => cached || fetch(event.request)))
})
```

```mermaid
%% Diagram: Service worker lifecycle
%% Type: stateDiagram
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    direction TB
    [*] --> Installing: register, download, parse
    Installing --> Redundant: install rejected
    Installing --> Installed: install done
    Installed --> Activating
    Activating --> Activated: waitUntil settled
    Activated --> Stopped: idle
    Stopped --> Activated: next event
    Activated --> Redundant: replaced
    Stopped --> Redundant: replaced
    Redundant --> [*]
```

*Being stopped is normal. The browser restarts the worker when there is an event to deliver.*

The `install` event is the usual place to precache resources, and `activate` the place to clean up old caches and, if you want control of already-open pages, to call `clients.claim()`.

In Chromium, the browser process manages registrations and lifecycle (`ServiceWorkerContextCore`), while the worker code runs on a thread in a renderer. A registration has a **scope**, a URL prefix: documents and workers under it become controlled, and their requests fire the worker's `fetch` event. The script must be served from the scope's path or above, unless the response sends `Service-Worker-Allowed`. The [specification](https://w3c.github.io/ServiceWorker/#service-worker-lifetime) leaves shutdown timing to the browser; Chromium stops an idle worker after about 30 seconds and caps a single event at about 5 minutes.

> [!IMPORTANT]
> Treat a service worker as ephemeral. The classic bug is keeping state in a module-level variable and being surprised when it is gone at the next event. Persist it in IndexedDB or the Cache API (or `chrome.storage.session` in an extension).

## Extensions and content script injection

### Components

- **Background service worker** (Manifest V3). Runs in the extension process with access to the `chrome.*` APIs, has no DOM, and follows the [same ephemeral lifecycle](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle) as any service worker. State belongs in `chrome.storage` or IndexedDB.
- **Content scripts.** Run inside the page's renderer process with full DOM access but only a small slice of the extension APIs (chiefly `chrome.runtime` and `chrome.storage`).
- **Popup, options and side panel pages.** Extension-owned HTML with the same privileges as the service worker. They cannot reach into a website without injecting a content script.

Content scripts also run under their own default [Content Security Policy](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts), `script-src 'self' 'wasm-unsafe-eval' 'inline-speculation-rules' chrome-extension://<id>/; object-src 'self';`, which rules out `eval` and remotely hosted scripts. Code you inject into the page's own JavaScript world is subject to the page's CSP instead.

### Injection timing

The manifest's [`run_at`](https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts) field picks one of three moments.

```mermaid
%% Diagram: Content script injection points in the document lifecycle
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A["Response received, parser starts"] --> S(["document_start"])
    S --> B["DOM construction"]
    B --> C["DOM complete"]
    C --> E(["document_end"])
    E --> F["Images and frames keep loading"]
    F --> G["window load"]
    E -. "browser picks a moment" .-> I(["document_idle (default)"])
    I -.- G
```

*`document_start` and `document_end` are fixed points. `document_idle` floats, and can land just after `load`.*

| `run_at`                  | When it runs                                                                  | Good for                                                   |
| :------------------------ | :---------------------------------------------------------------------------- | :--------------------------------------------------------- |
| `document_start`          | After the entry's CSS files, before the DOM is built or page scripts run      | Wrapping `fetch` before the page grabs it, anti-flicker    |
| `document_end`            | Right after the DOM is complete, before images and frames have loaded         | DOM rewrites that should not wait for subresources         |
| `document_idle` (default) | A browser-chosen moment between `document_end` and just after the load event | Everything else                                            |

At `document_start`, `document.documentElement` may still be `null`, so wait before you query:

```javascript title="document_start.js"
console.log(document.documentElement) // may be null

document.addEventListener("DOMContentLoaded", () => {
  // the DOM is ready to query
})
```

At `document_end` the body is already there:

```javascript title="document_end.js"
document.body.classList.add("extension-modified")
```

Within one stage, scripts declared in the manifest are injected first, in the order listed, before those registered in other ways.

### Isolated worlds

A content script runs in an **isolated world**: the same DOM and DOM events as the page, but its own global object and prototypes. The page cannot read the script's variables or call its functions, and the script cannot accidentally pollute the page's globals. The page *can* see and alter anything the script puts in the shared DOM.

To talk across the boundary, use messages, and check where they came from:

```javascript
// content script
window.postMessage({ source: "my-extension", data: "hello" }, window.origin)

// page script
window.addEventListener("message", (e) => {
  if (e.source !== window || e.data?.source !== "my-extension") return
  /* handle */
})
```

Any script on the page can send a look-alike message, so the service worker should validate whatever a content script forwards to it.

### Cost to page load

An extension is code on your users' pages that you did not ship. A heavy `document_start` script delays DOM construction, and a heavy `document_end` script can delay rendering. Extension authors should stay on `document_idle` unless they truly need to be early, keep scripts small and defer heavy work with `requestIdleCallback` or `setTimeout`. Site owners chasing a performance oddity should reproduce it in a clean profile first.

## Practical takeaways

- Renderers are sandboxed and locked to a site; cross-site iframes cost an extra process.
- The main thread is the scarce resource. Scrolling and compositor animations survive a busy one, as long as input listeners are passive.
- Check what the preload scanner cannot see when a key resource loads late.
- Preconnect and prerender cost something even when unused, so be selective.
- Service workers, in pages and extensions, can stop at any time. Keep state in storage.

## References

- [Chromium: multi-process architecture](https://www.chromium.org/developers/design-documents/multi-process-architecture/)
- [Chromium: Site Isolation](https://www.chromium.org/Home/chromium-security/site-isolation/)
- [Chromium: process model and Site Isolation](https://chromium.googlesource.com/chromium/src/+/main/docs/process_model_and_site_isolation.md)
- [Chromium: Mojo](https://chromium.googlesource.com/chromium/src/+/HEAD/mojo/README.md)
- [Chromium: HTTP cache](https://www.chromium.org/developers/design-documents/network-stack/http-cache/) and [disk cache](https://www.chromium.org/developers/design-documents/network-stack/disk-cache/)
- [Chromium: DNS resolution](https://chromium.googlesource.com/chromium/src/+/main/net/dns/README.md)
- [Chromium: service worker implementation](https://chromium.googlesource.com/chromium/src/+/main/content/browser/service_worker/README.md)
- [Chrome for Developers: RenderingNG architecture](https://developer.chrome.com/docs/chromium/renderingng-architecture)
- [Chrome for Developers: content scripts](https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts)
- [Chrome for Developers: prerender pages](https://developer.chrome.com/docs/web-platform/prerender-pages)
- [HTML: web workers](https://html.spec.whatwg.org/multipage/workers.html)
- [W3C Service Workers](https://w3c.github.io/ServiceWorker/)
- [WICG Speculation Rules](https://wicg.github.io/nav-speculation/speculation-rules.html)
