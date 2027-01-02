---
title: Service Workers and Cache API
description: "Offline-first web architecture using the Service Worker lifecycle, Cache API storage strategies, and fetch interception patterns — from precaching and stale-while-revalidate to safe version updates and background sync."
date: 2026-04-26
lastVerified: 2027-01-02
tags: ["service-worker", pwa, caching, offline, "web-apis", browser, javascript]
---
# Service Workers and Cache API

A reference for offline-first web architecture: how the [Service Worker API](https://www.w3.org/TR/service-workers/) (a W3C [Candidate Recommendation Draft](https://www.w3.org/standards/history/service-workers/), still being revised) intercepts network requests and runs background work, how the [Cache API](https://www.w3.org/TR/service-workers/#cache-interface) stores `Request` → `Response` pairs, and how the lifecycle lets you ship updates without two tabs running different versions of your worker. These APIs are the substrate of Progressive Web Apps (PWAs): the worker decides where each response comes from, and the Cache API keeps those responses across browser restarts.

```mermaid
%% Diagram: Service Workers Intercept Requests And Decide Whether To Serve From Cache Or Network
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    PAGE["Page"] -->|"request"| FETCH

    subgraph SW["Service Worker"]
        FETCH["fetch event"] --> DECIDE{"Strategy"}
    end

    DECIDE -->|"cache-first"| CACHE[("Cache API")]
    DECIDE -->|"network-first"| NET["Network"]
    DECIDE -->|"stale-while-revalidate"| BOTH["Cache, then refresh<br/>from network"]

    CACHE --> RESP["Response"]
    NET --> RESP
    BOTH --> RESP
    RESP --> PAGE
```

*A service worker intercepts requests and decides whether to serve them from cache, network, or both.*

## Mental model

A service worker sits between your pages and the network: instead of the browser fetching everything directly, a script you wrote gets to decide how each request is answered.

- **It is a programmable network proxy.** Its _scope_ (a path prefix) decides which pages it controls. It then receives `fetch` events for the requests those pages make, cross-origin ones included.
- **The Cache API is yours to manage.** It stores `Request` → `Response` mappings across restarts. Unlike the HTTP cache, nothing expires unless you delete it (or the browser evicts the whole origin).
- **One active version per registration.** A new worker waits its turn, so old pages are not silently handed to new code.

Three design decisions shape everything else:

- **Event-driven, and terminated at will.** The spec says "the lifetime of a service worker is tied to the execution lifetime of events" and that workers "may be started and killed many times a second"[^lifetime]. In-memory globals do not survive; use [IndexedDB](https://www.w3.org/TR/IndexedDB/) or the Cache API for state.
- **Waiting by default.** A new worker waits until no page uses the old one. That prevents mid-session version mismatches and means updates do not apply immediately.
- **Secure context required.** A worker can intercept every request from its pages, credentials included, so [registration is restricted to secure contexts](https://www.w3.org/TR/service-workers/#secure-context). `http://localhost` and `127.0.0.1` are exempt for development.

[^lifetime]: [Service Workers — service worker lifetime](https://www.w3.org/TR/service-workers/#service-worker-lifetime), W3C Candidate Recommendation Draft.

## Service Worker Lifecycle

The lifecycle is the most complex part of service workers—and the most important to understand. Unlike regular scripts that run when the page loads, service workers progress through distinct states independently of any document.

### State Machine

```mermaid
%% Diagram: Service Worker State Transitions Only Activated Workers Handle Fetch Events
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> parsed: register()
    parsed --> installing: install event fires
    installing --> installed: install succeeds
    installing --> redundant: install fails
    installed --> activating: no active worker, old one idle and unused, or skipWaiting()
    activating --> activated: activate event settles
    installed --> redundant: replaced by a newer waiting worker
    activated --> redundant: replaced or unregistered
```

*Service worker states. "Waiting" is not a separate state: it is an installed worker that has not been allowed to activate yet.*

| State        | Handles fetches?        | What happens next                                                          |
| ------------ | ----------------------- | -------------------------------------------------------------------------- |
| `parsed`     | No                      | Installation starts                                                        |
| `installing` | No                      | `install` settles: success gives `installed`, failure gives `redundant`    |
| `installed`  | No                      | Waits (`registration.waiting`) until old clients are gone or `skipWaiting()` |
| `activating` | Held until activation ends | `activate` settles                                                      |
| `activated`  | **Yes**                 | Remains until replaced or unregistered                                     |
| `redundant`  | No                      | Terminal: the worker is discarded                                          |

Note the asymmetry: a failed `install` throws the worker away, but a rejected `activate` promise does **not**. The worker still becomes `activated`, possibly with its cleanup or migration half done.

### Registration and Scope

Registration binds a worker script to a scope URL prefix:

```typescript collapse={1-3, 18-22}
// Feature detection (collapsed)
if (!("serviceWorker" in navigator)) {
  console.log("Service workers not supported")
}

// Register with explicit scope
const registration = await navigator.serviceWorker.register("/sw.js", {
  scope: "/app/", // Controls /app/* URLs
})

console.log("Scope:", registration.scope) // "https://example.com/app/"
console.log("Active:", registration.active?.state) // "activated" if ready
console.log("Waiting:", registration.waiting?.state) // Worker pending activation
console.log("Installing:", registration.installing?.state) // Currently installing

// Default scope: directory containing the worker script
// /scripts/sw.js → scope defaults to /scripts/
await navigator.serviceWorker.register("/scripts/sw.js")
// Only controls /scripts/* URLs unless Service-Worker-Allowed header expands it
```

**Scope rules:**

- A worker at `/sw.js` defaults to scope `/` (entire origin)
- A worker at `/app/sw.js` defaults to scope `/app/`
- Scope cannot exceed the worker's directory unless the server sends `Service-Worker-Allowed: /` header
- Multiple registrations with different scopes can coexist; most-specific scope wins

### Install Event: Precaching

The `install` event fires once per worker version. Use it to cache critical resources:

```typescript collapse={1-2, 25-30}
// Cache version constant (collapsed)
const CACHE_NAME = "app-v1"

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      // addAll is atomic—fails entirely if any resource fails
      return cache.addAll(["/", "/app.js", "/styles.css", "/offline.html"])
    }),
  )
})

```

`add()` and `addAll()` reject any response without a 2xx status. That includes _opaque_ responses from `no-cors` requests, whose status reads as `0`. Serve CORS headers from your CDN if you can. Otherwise, store the opaque response yourself:

```javascript
const request = new Request("https://cdn.example.com/lib.js", { mode: "no-cors" })
const cache = await caches.open("vendor-v1")
await cache.put(request, await fetch(request))
```

You cannot tell whether that opaque response is an error page, and it is expensive: Chrome counts even a tiny one as [around 7 MB of quota](https://developer.chrome.com/docs/workbox/understanding-storage-quota).

**`waitUntil()` is critical**: The install event would complete immediately without it, potentially activating before caching finishes. If the promise rejects, the worker [transitions to `redundant`](https://www.w3.org/TR/service-workers/#service-worker-state) and is discarded — so a single broken precache URL kills the entire install.

### Activate Event: Cleanup

The `activate` event fires when a worker becomes the active one. Use it to clean old caches:

```typescript collapse={1-3}
// Expected cache names (collapsed)
const CURRENT_CACHES = { app: "app-v2", images: "images-v1" }

self.addEventListener("activate", (event) => {
  const expectedNames = new Set(Object.values(CURRENT_CACHES))

  event.waitUntil(
    caches.keys().then((cacheNames) => {
      return Promise.all(
        cacheNames.map((name) => {
          if (!expectedNames.has(name)) {
            console.log("Deleting old cache:", name)
            return caches.delete(name)
          }
        }),
      )
    }),
  )
})
```

**Why clean on activate, not install?** The old worker may still be serving requests. Deleting its caches during install would break active clients.

### skipWaiting and clients.claim

Two methods bypass the default waiting behavior:

```typescript
// In install event: skip waiting state entirely
self.addEventListener("install", (event) => {
  self.skipWaiting() // Do not wait for old clients to go away
  event.waitUntil(/* caching */)
})

// In activate event: take control of existing clients
self.addEventListener("activate", (event) => {
  event.waitUntil(
    clients.claim(), // Control pages that loaded before this worker
  )
})
```

**When to use `skipWaiting()`:**

- Critical bug fixes that must deploy immediately
- The new version is backward-compatible with pages loaded under the old version

**When to avoid it:** As [web.dev warns](https://web.dev/articles/service-worker-lifecycle), "your new service worker is likely controlling pages that were loaded with an older version." If those pages expect cached assets that have changed, they break.

**`clients.claim()` use case:** First-time installations where pages loaded before registration should immediately get service worker control. Jake Archibald notes that he rarely uses it himself because "it only really matters on the very first load"[^claim].

[^claim]: [The service worker lifecycle — `clients.claim`](https://web.dev/articles/service-worker-lifecycle#clientsclaim), web.dev (Jake Archibald).

### Update Mechanism

The browser checks for a new version when:

1. A navigation to an in-scope page happens
2. A functional event (`push`, `sync`) or subresource request arrives and the last check is more than 24 hours old
3. You call `registration.update()`
4. You call `register()` with a different script URL (avoid changing the URL as a versioning scheme)

The browser fetches the worker script and compares it, and its imported scripts, byte for byte. Any difference triggers a new install. The 24-hour limit is normative: once 86400 seconds have passed since the last check the [registration is "stale"](https://www.w3.org/TR/service-workers/), and the check bypasses the HTTP cache regardless of `Cache-Control`.

> [!IMPORTANT]
> Since [Chrome 68](https://developer.chrome.com/blog/fresher-sw), the HTTP cache is bypassed for the top-level worker script on every update check by default. This is encoded in the registration option `updateViaCache`, which defaults to `'imports'` (consult HTTP cache for `importScripts()`, ignore it for the worker script itself). Use `'none'` to also bypass the cache for `importScripts()`; use `'all'` only if you really want the legacy pre-Chrome-68 behavior.

```typescript
// Trigger manual update check
const registration = await navigator.serviceWorker.ready
await registration.update()

// Monitor for updates
registration.addEventListener("updatefound", () => {
  const newWorker = registration.installing
  newWorker?.addEventListener("statechange", () => {
    if (newWorker.state === "installed") {
      // New version ready, waiting to activate
      if (registration.active) {
        // Show "Update available" UI
        showUpdateNotification()
      }
    }
  })
})
```

## Cache API

The Cache API provides a durable `Request` → `Response` storage mechanism. Unlike HTTP cache, you have explicit control over what's stored, how matching works, and when entries expire.

### CacheStorage Interface

`caches` (global `CacheStorage`) manages named caches:

| Method                | Purpose                                   | Returns                          |
| --------------------- | ----------------------------------------- | -------------------------------- |
| `caches.open(name)`   | Open (or create) a named cache            | `Promise<Cache>`                 |
| `caches.match(req)`   | Search all caches for a matching response | `Promise<Response \| undefined>` |
| `caches.has(name)`    | Check if a cache exists                   | `Promise<boolean>`               |
| `caches.delete(name)` | Delete a cache and all its entries        | `Promise<boolean>`               |
| `caches.keys()`       | List all cache names                      | `Promise<string[]>`              |

### Cache Interface

Individual `Cache` objects store request/response pairs:

```typescript collapse={1-2, 30-35}
// Open or create cache (collapsed)
const cache = await caches.open("api-v1")

// Add single resource (fetches and stores)
await cache.add("/api/config")

// Add multiple resources (atomic—all or nothing)
await cache.addAll(["/api/config", "/api/user"])

// Put explicit request/response pair
const response = await fetch("/api/data")
await cache.put("/api/data", response.clone()) // Must clone—body consumed

// Match with options
const match = await cache.match(request, {
  ignoreSearch: true, // Ignore query string
  ignoreMethod: true, // Let a non-GET request match a stored GET entry
  ignoreVary: true, // Ignore Vary header
})

// List all cached requests
const keys = await cache.keys()

// Delete specific entry
const deleted = await cache.delete("/api/old-endpoint")
```

**Response bodies are single-use.** `cache.put(req, response)` consumes the body, so `response.clone()` first if the page also needs it. `put()` also refuses non-GET requests, `206` partial responses and responses with `Vary: *`.

### Request Matching

Matching is strict by default: the URL and any `Vary` headers must match, and only `GET` requests match:

```typescript
// These are different cache entries:
cache.put("/api?page=1", response1)
cache.put("/api?page=2", response2)

// Match with query string
await cache.match("/api?page=1") // Returns response1
await cache.match("/api?page=2") // Returns response2
await cache.match("/api") // Returns undefined

// Ignore query string
await cache.match("/api?page=1", { ignoreSearch: true }) // Returns first match
```

**Vary header behavior**: If a cached response has `Vary: Accept-Language`, the cache only returns it when the request's `Accept-Language` matches the original request's value. Use `ignoreVary: true` to bypass this.

### Storage Limits and Quotas

Cache storage counts against the origin's quota:

| Browser | Per-origin quota                                                                                                       | Eviction / lifetime                                                                                                  |
| ------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Chrome  | Up to 60% of total disk per origin; much less in incognito[^chrome-quota]                                              | LRU eviction when global storage is over budget; persistent storage exempt                                           |
| Firefox | Best-effort: `min(10% of total disk, 10 GiB)` shared across an eTLD+1 group; persistent storage up to 50% / 8 TiB[^ff] | LRU eviction across best-effort origins under disk pressure                                                          |
| Safari  | Since Safari 17, about 60% of disk per origin in browser apps, with no prompt[^webkit-quota]                          | **7-day cap on script-writable storage** wipes Cache API, IndexedDB, and SW registrations without user interaction[^safari-itp] |

[^chrome-quota]: [Storage for the web](https://web.dev/articles/storage-for-the-web) (60% per origin) and [Workbox — Understanding storage quota](https://developer.chrome.com/docs/workbox/understanding-storage-quota). The two publish different incognito limits, so do not rely on either number.
[^webkit-quota]: [WebKit — Updates to Storage Policy](https://webkit.org/blog/14403/updates-to-storage-policy/).
[^ff]: [MDN — Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria), Firefox section.
[^safari-itp]: [WebKit blog — Full Third-Party Cookie Blocking and More](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/) (March 2020). Cache, IndexedDB, LocalStorage, SessionStorage, SW registrations, and JS-set cookies are all included.

**Safari's 7-day limit** is the big operational concern for PWAs on iOS and macOS. It deletes script-writable storage after seven days of Safari _use_ without [user interaction](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/) with your site. Web apps added to the home screen count their own days of use, so a regularly opened one keeps its data.

Check quota with the Storage API:

```typescript
const estimate = await navigator.storage.estimate()
console.log(`Used: ${estimate.usage} bytes`)
console.log(`Quota: ${estimate.quota} bytes`)
console.log(`Available: ${((estimate.quota! - estimate.usage!) / 1024 / 1024).toFixed(1)} MB`)

// Request persistent storage (immune to automatic eviction)
const persistent = await navigator.storage.persist()
if (persistent) {
  console.log("Storage will not be evicted under pressure")
}
```

## Caching Strategies

The fetch event is where caching strategies execute. Each strategy trades off freshness, speed, and offline capability. Pick one per resource class — not one per service worker:

```mermaid
%% Diagram: Caching Strategy Decision Tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["Request enters the fetch handler"]) --> Mut{"Mutating method<br/>POST, PUT, DELETE?"}
    Mut -->|"yes"| NetOnly["Network-only<br/>queue for retry if needed"]
    Mut -->|"no"| Pre{"Part of the precached shell?"}
    Pre -->|"yes"| CacheOnly["Cache-only"]
    Pre -->|"no"| Vers{"Versioned or<br/>immutable URL?"}
    Vers -->|"yes"| CacheFirst["Cache-first"]
    Vers -->|"no"| Stale{"Slight staleness<br/>acceptable?"}
    Stale -->|"yes"| SWR["Stale-while-revalidate"]
    Stale -->|"no"| NetFirst["Network-first<br/>with cache fallback"]
```

*Pick a caching strategy from request method, URL versioning and freshness tolerance.*

### Cache-First (Cache Falling Back to Network)

Return cached response immediately; fetch from network only if not cached:

```typescript
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return // put() only accepts GET

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached

      return fetch(event.request).then((response) => {
        if (response.ok) {
          const clone = response.clone()
          // waitUntil keeps the worker alive until the write finishes
          event.waitUntil(caches.open("dynamic").then((cache) => cache.put(event.request, clone)))
        }
        return response
      })
    }),
  )
})
```

**Use for:** Static assets (CSS, JS, images) with versioned URLs (`app.v2.js`). Immutable once deployed.

**Trade-off:** Fast and offline-capable, but stale until cache is explicitly invalidated.

### Network-First (Network Falling Back to Cache)

Try network first; fall back to cache if offline or request fails:

```typescript
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return

  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response.ok) {
          const clone = response.clone()
          event.waitUntil(caches.open("api").then((cache) => cache.put(event.request, clone)))
        }
        return response
      })
      .catch(async () => (await caches.match(event.request)) ?? Response.error()),
  )
})
```

**Use for:** API responses, user data, anything where freshness matters more than speed.

**Trade-off:** Fresh when online, with an offline fallback, but every request waits for the network. A slow connection is not a failed one, so add a timeout (Workbox calls it `networkTimeoutSeconds`).

### Stale-While-Revalidate

Return cached response immediately, then fetch and update cache in background:

```typescript
self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return

  const network = fetch(event.request)
  // Registered first, so the clone is taken before the page can read the body
  const update = network.then((response) => {
    if (!response.ok) return
    const copy = response.clone()
    return caches.open("swr").then((cache) => cache.put(event.request, copy))
  })

  event.waitUntil(update.catch(() => {})) // finish revalidating even after responding
  event.respondWith(caches.match(event.request).then((cached) => cached ?? network))
})
```

**Use for:** Frequently-updated content where slight staleness is acceptable (avatars, news feeds, product listings).

**Trade-off:** Fast response from cache, eventual freshness. Uses more bandwidth (always fetches).

### Network-Only

Pass through to network without caching:

```typescript
self.addEventListener("fetch", (event) => {
  event.respondWith(fetch(event.request))
})
```

**Use for:** Non-cacheable requests (POST, real-time data, authenticated content with unique tokens).

### Cache-Only

Only serve from cache; fail if not cached:

```typescript
self.addEventListener("fetch", (event) => {
  event.respondWith(caches.match(event.request))
})
```

**Use for:** Assets you precached at install. Rarely used alone.

### Strategy Selection by Resource Type

| Resource Type           | Strategy                | Rationale                                     |
| ----------------------- | ----------------------- | --------------------------------------------- |
| Versioned static assets | Cache-first             | Immutable; version change = new URL           |
| App shell (HTML)        | Network-first           | Structure may update; offline fallback useful |
| API data                | Network-first or SWR    | Freshness important; offline read useful      |
| User-generated images   | Cache-first + lazy load | Large; rarely changes once uploaded           |
| Analytics/tracking      | Network-only            | Must reach server; no value in caching        |
| Third-party scripts     | Stale-while-revalidate  | Updates occasionally; speed matters           |

## Navigation Preload

Navigation preload solves a performance problem: when a user navigates, the browser must start the service worker before dispatching the fetch event. That [startup delay](https://web.dev/blog/navigation-preload) (around 50 ms on desktop, 250 ms on mobile, sometimes over 500 ms) is added to any navigation that finds the worker stopped.

Navigation preload starts the network request in parallel with worker startup:

```mermaid
%% Diagram: Navigation Preload Eliminates Serial Worker Startup Fetch Delay
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Browser
    participant SW as Service Worker
    participant Network

    Note over Browser,Network: Without Navigation Preload
    Browser->>SW: Start worker (50-500ms)
    SW->>Network: fetch()
    Network-->>SW: Response
    SW-->>Browser: Response

    Note over Browser,Network: With Navigation Preload
    par
        Browser->>SW: Start worker
        Browser->>Network: Preload request
    end
    Network-->>SW: preloadResponse
    SW-->>Browser: Response
```

*Navigation preload eliminates the serial worker-startup + fetch delay by issuing the request in parallel.*

### Enabling Navigation Preload

```typescript
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable()
      }
    })(),
  )
})
```

### Using the Preloaded Response

```typescript
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return

  event.respondWith(
    (async () => {
      try {
        // undefined when preload is unsupported or disabled
        return (await event.preloadResponse) ?? (await fetch(event.request))
      } catch {
        return (await caches.match("/offline.html")) ?? Response.error()
      }
    })(),
  )
})
```

If you answer navigations from cache first instead, still call `event.waitUntil(event.preloadResponse)`, or the browser cancels the preload and logs a warning. Better, ask whether you need preload at all.

### Server-Side Detection

Navigation preload requests include the `Service-Worker-Navigation-Preload` header (default value: `true`). Servers can customize responses:

```typescript
// Set custom header value
await registration.navigationPreload.setHeaderValue("v2")
// Server receives: Service-Worker-Navigation-Preload: v2

// Check current state
const state = await registration.navigationPreload.getState()
// { enabled: true, headerValue: "v2" }
```

**Server optimization:** For preload requests, return only the page-specific content and let the worker wrap it in a cached header and footer.

**Important:** If your response differs based on this header, include `Vary: Service-Worker-Navigation-Preload` to prevent caching issues.

## Static Routing: Skipping the Worker

Sometimes the fastest service worker is the one that never starts. The static routing API lets `install` declare rules the browser applies on its own:

```javascript title="sw.js"
self.addEventListener("install", (event) => {
  // Feature-detect: addRoutes() is not available everywhere
  event.addRoutes?.({
    condition: { urlPattern: "/images/*", requestMethod: "get" },
    source: "network",
  })
})
```

Sources include `"network"`, `"cache"`, `"fetch-event"` and `"race-network-and-fetch-handler"`. It ships in [Chrome 123+](https://developer.chrome.com/blog/service-worker-static-routing) and [Safari 27+](https://webkit.org/blog/18325/webkit-features-for-safari-27-0/), but not Firefox, so keep the `fetch` handler correct on its own. See [MDN](https://developer.mozilla.org/en-US/docs/Web/API/InstallEvent/addRoutes) for the condition syntax.

## Update Flows and Client Coordination

Managing updates is where service workers get tricky. The default behavior—waiting until all clients close—is safest but frustrating for users who keep tabs open.

### Approach 1: Let It Wait (Default)

The simplest approach: don't use `skipWaiting()`. Users get the update on their next visit after all tabs close.

```typescript
// No skipWaiting—new worker waits
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open("v2").then((cache) =>
      cache.addAll([
        /* ... */
      ]),
    ),
  )
  // Worker enters "waiting" state after install
})
```

**Pros:** Safe—no version mismatches.
**Cons:** Updates may never apply for users with persistent tabs.

### Approach 2: Skip Waiting (Prompt User)

Use `skipWaiting()` only when user explicitly requests the update:

```typescript title="sw.js"
self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") {
    self.skipWaiting()
  }
})
```

```typescript title="page.js" collapse={1-3, 20-25}
// UI notification (collapsed)
function showUpdateNotification(onUpdate: () => void) {
  /* ... */
}

const registration = await navigator.serviceWorker.ready

const offerUpdate = (worker: ServiceWorker) =>
  showUpdateNotification(() => worker.postMessage({ type: "SKIP_WAITING" }))

// A worker may already be waiting from an earlier visit
if (registration.waiting) offerUpdate(registration.waiting)

registration.addEventListener("updatefound", () => {
  const newWorker = registration.installing!

  newWorker.addEventListener("statechange", () => {
    if (newWorker.state === "installed" && registration.active) {
      offerUpdate(newWorker)
    }
  })
})

// Reload once when the new worker takes control
let reloading = false
navigator.serviceWorker.addEventListener("controllerchange", () => {
  if (reloading) return
  reloading = true
  window.location.reload()
})
```

**Pros:** User controls when the update happens.
**Cons:** Requires UI implementation; some users ignore update prompts.

### Approach 3: Skip Waiting (Backward Compatible)

If new code can run with old-cached assets (or vice versa), skip immediately:

```typescript
self.addEventListener("install", (event) => {
  self.skipWaiting()
  event.waitUntil(/* caching */)
})

self.addEventListener("activate", (event) => {
  event.waitUntil(clients.claim())
})
```

**Pros:** Updates apply immediately.
**Cons:** Risk of version mismatches. Only works if your code handles this gracefully.

### Version Mismatch Scenarios

When `skipWaiting()` activates a new worker while old pages are open:

| Scenario                    | Result                                                                  |
| --------------------------- | ----------------------------------------------------------------------- |
| Page requests cached JS     | Old worker's cache may be deleted; request fails or returns new version |
| New worker returns new HTML | HTML expects new JS; cached old JS breaks                               |
| API response format changed | New worker parses differently than old page expects                     |

**Mitigation strategies:**

1. **Versioned URLs**: `app.v2.js` never conflicts with `app.v1.js`
2. **Keep old caches during activate**: Don't delete immediately
3. **Force reload on controller change**: `location.reload()` after `controllerchange`

## Offline Fallbacks and UX

A robust offline experience requires graceful degradation when resources aren't available.

### Generic Offline Page

```typescript
const OFFLINE_PAGE = "/offline.html"

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open("offline").then((cache) => cache.add(OFFLINE_PAGE)))
})

self.addEventListener("fetch", (event) => {
  if (event.request.mode === "navigate") {
    event.respondWith(fetch(event.request).catch(() => caches.match(OFFLINE_PAGE)))
  }
})
```

### Offline Image Placeholder

Precache the placeholder at install, or there is nothing to fall back to.

```typescript
const OFFLINE_IMAGE = "/images/offline-placeholder.svg"

self.addEventListener("fetch", (event) => {
  if (event.request.destination === "image") {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        return cached || fetch(event.request).catch(() => caches.match(OFFLINE_IMAGE))
      }),
    )
  }
})
```

### Background Sync for Offline Actions

Queue failed mutations for retry when online.

> [!WARNING]
> The [Background Sync API](https://developer.mozilla.org/en-US/docs/Web/API/Background_Synchronization_API) is **Chromium-only**; [Firefox and Safari do not implement it](https://caniuse.com/background-sync). Treat it as progressive enhancement: feature-detect `'SyncManager' in self`, and otherwise retry on app start or on the `online` event.

```typescript title="page.js" collapse={1-3}
// A Request cannot be stored in IndexedDB, so queue plain data
async function queueForSync(entry: { url: string; body: string }) {
  const queue = await getRequestQueue() // your IndexedDB-backed queue
  await queue.push(entry)
  const reg = await navigator.serviceWorker.ready
  if ("sync" in reg) await reg.sync.register("sync-requests")
}

try {
  await fetch("/api/submit", { method: "POST", body: data })
} catch {
  await queueForSync({ url: "/api/submit", body: data })
  showToast("Saved offline; will send when connected")
}
```

```typescript title="sw.js"
self.addEventListener("sync", (event) => {
  if (event.tag === "sync-requests") {
    event.waitUntil(processQueue())
  }
})

async function processQueue() {
  const queue = await getRequestQueue()
  for (const entry of await queue.getAll()) {
    // A thrown error rejects waitUntil(), which asks the browser to retry later
    const response = await fetch(entry.url, { method: "POST", body: entry.body })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    await queue.remove(entry)
  }
}
```

Retries mean the server may see a request twice, so make the endpoint idempotent. Also decide what to do with a permanent `4xx`, which this sketch would keep retrying until the browser gives up.

## Debugging and Observability

### Browser DevTools

**Chrome DevTools (Application tab):**

- **Service Workers panel**: View registered workers, state, and messages
- **Update on reload**: Forces new worker on every page load (development only)
- **Bypass for network**: Disables service worker for all fetches
- **Offline checkbox**: Simulates offline mode
- **Cache Storage**: Inspect cached request/response pairs

**Firefox DevTools:**

- **Application > Service Workers**: Similar to Chrome
- **Enable Service Workers over HTTP**: Testing without HTTPS (toolbox open only)

### Logging Strategy

```typescript
const DEBUG = true

function log(context: string, ...args: unknown[]) {
  if (DEBUG) {
    console.log(`[SW:${context}]`, ...args)
  }
}

self.addEventListener("install", (event) => {
  log("install", "Starting install...")
  // ...
})

self.addEventListener("fetch", (event) => {
  log("fetch", event.request.method, event.request.url)
  // ...
})
```

### Common Issues and Solutions

| Symptom                                                       | Cause                                       | Solution                                             |
| ------------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------- |
| Changes not appearing                                         | Old worker still active                     | Close all tabs or use Update on reload               |
| Worker stuck in "waiting"                                     | Clients still using old worker              | Use skipWaiting or close tabs                        |
| Fetch handler not firing                                      | Page not controlled: out of scope, first load, or hard reload | Check `navigator.serviceWorker.controller` |
| Cache match returns undefined                                 | URL mismatch (query string, trailing slash) | Use `ignoreSearch: true` or normalize URLs           |
| "The service worker navigation preload request was cancelled" | Preload never awaited                       | Await `event.preloadResponse` or pass it to `waitUntil` |
| Storage quota exceeded                                        | Too much cached data                        | Implement cache eviction; check `storage.estimate()` |

### Error Handling in Fetch

```typescript
self.addEventListener("fetch", (event) => {
  event.respondWith(
    handleFetch(event.request).catch((error) => {
      console.error("Fetch handler error:", error)

      // Return appropriate fallback based on request type
      if (event.request.destination === "document") {
        return caches.match("/offline.html")
      }
      if (event.request.destination === "image") {
        return caches.match("/images/offline-placeholder.svg")
      }

      // Everything else gets a plain 503
      return new Response("Service unavailable", { status: 503 })
    }),
  )
})
```

## Workbox: Production-Ready Abstractions

[Workbox](https://developer.chrome.com/docs/workbox) (Google) provides battle-tested implementations of caching patterns. Use it unless you have specific requirements that demand custom code.

### Strategy Modules

```typescript
import { registerRoute } from "workbox-routing"
import { CacheFirst, NetworkFirst, StaleWhileRevalidate } from "workbox-strategies"
import { ExpirationPlugin } from "workbox-expiration"

// Static assets: cache-first with expiration
registerRoute(
  ({ request }) => request.destination === "style" || request.destination === "script",
  new CacheFirst({
    cacheName: "static-v1",
    plugins: [new ExpirationPlugin({ maxEntries: 50, maxAgeSeconds: 30 * 24 * 60 * 60 })],
  }),
)

// API calls: network-first with 3-second timeout
registerRoute(
  ({ url }) => url.pathname.startsWith("/api/"),
  new NetworkFirst({
    cacheName: "api-v1",
    networkTimeoutSeconds: 3,
  }),
)

// Images: stale-while-revalidate
registerRoute(({ request }) => request.destination === "image", new StaleWhileRevalidate({ cacheName: "images-v1" }))
```

### Precaching with Versioning

```typescript
import { precacheAndRoute } from "workbox-precaching"

// The build tool injects a list such as [{ url: "/app.js", revision: "abc123" }]
precacheAndRoute(self.__WB_MANIFEST)
```

### When to Use Custom Code

- **Complex routing logic** not expressible with Workbox's route matching
- **Custom cache invalidation** beyond time/count expiration
- **Streaming responses** that need transformation
- **Tight size constraints**, where even the modules you import are too much

## Conclusion

Service workers fundamentally change the browser's network model: instead of direct fetches, an intermediary script decides response sources. The Cache API provides the durable storage that makes offline experiences possible. The lifecycle model—with its waiting states and update flows—ensures clients don't run inconsistent code.

The key architectural insight is that service workers are event-driven and stateless between events. Global variables don't persist. The worker may terminate after handling a fetch and restart fresh for the next one. Design accordingly: use Cache API and IndexedDB for persistence, not in-memory state.

Caching strategies represent trade-offs, not best practices. Cache-first sacrifices freshness for speed. Network-first sacrifices speed for freshness. Stale-while-revalidate trades bandwidth for both. Choose based on the specific resource's characteristics and your users' expectations.

## Prerequisites

- JavaScript Promises and async/await
- HTTP request/response model (methods, headers, caching headers)
- Familiarity with the Fetch API

## Terminology

- **Scope**: URL path prefix that decides which clients a worker controls (e.g. `/app/` covers pages under `/app/`)
- **Client**: A window, worker, or shared worker controlled by a service worker
- **Registration**: The binding of a service worker script to a scope
- **Precaching**: Caching resources during the install event before they're needed
- **Opaque response**: Cross-origin response with `mode: 'no-cors'` that hides status and headers
- **Navigation preload**: Parallel network request during service worker startup

## Summary

- **Lifecycle states**: parsed → installing → installed (waiting) → activating → activated → redundant
- **Only activated workers handle fetch events**; waiting workers queue behind the current active worker
- **Cache API** stores Request/Response pairs durably; you control expiration and invalidation
- **Caching strategies**: cache-first (speed), network-first (freshness), stale-while-revalidate (both with bandwidth cost)
- **`skipWaiting()`** bypasses waiting but risks version mismatches; use with versioned URLs or user prompts
- **Navigation preload** eliminates worker startup delay by fetching in parallel
- **Safari's 7-day limit** deletes storage for sites without user interaction; home screen web apps count their own days of use

## References

### Specifications

- [Service Workers](https://www.w3.org/TR/service-workers/) — W3C Candidate Recommendation Draft (registration, lifecycle, fetch events, cache interface, navigation preload)
- [Fetch Standard](https://fetch.spec.whatwg.org/) — WHATWG Living Standard (Request, Response, fetch algorithm, opaque responses)
- [Storage Standard](https://storage.spec.whatwg.org/) — WHATWG Living Standard (quota, persistence, storage buckets)
- [Web Background Synchronization](https://wicg.github.io/background-sync/) — W3C WICG Editor's Draft (Chromium-only)

### Official Documentation

- [Service Worker API - MDN](https://developer.mozilla.org/en-US/docs/Web/API/Service_Worker_API)
- [Cache - MDN](https://developer.mozilla.org/en-US/docs/Web/API/Cache)
- [CacheStorage - MDN](https://developer.mozilla.org/en-US/docs/Web/API/CacheStorage)
- [NavigationPreloadManager - MDN](https://developer.mozilla.org/en-US/docs/Web/API/NavigationPreloadManager)
- [StorageManager - MDN](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager)

### Articles

- [The Service Worker Lifecycle - web.dev](https://web.dev/articles/service-worker-lifecycle) - Jake Archibald's lifecycle guide
- [The Offline Cookbook - web.dev](https://web.dev/articles/offline-cookbook) - Caching strategy patterns
- [Service Worker Caching and HTTP Caching - web.dev](https://web.dev/articles/service-worker-caching-and-http-caching)
- [Speed up Service Worker with Navigation Preloads - web.dev](https://web.dev/blog/navigation-preload)
- [Workbox](https://developer.chrome.com/docs/workbox) - Production service worker library from Chrome team

### Safari Storage Policy

- [Full Third-Party Cookie Blocking and More - WebKit Blog](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/) - Safari's 7-day storage cap details

### Browser Support

- [Can I Use: Service Workers](https://caniuse.com/serviceworkers)
- [Can I Use: Cache API](https://caniuse.com/mdn-api_cache)
- [Can I Use: Navigation Preload](https://caniuse.com/mdn-api_navigationpreloadmanager)
