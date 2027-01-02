---
title: NGINX Proxy Cache Lock for SSR Cost Optimization
description: "How proxy_cache_lock collapses concurrent cache misses into one server render, how it behaves under load, where it backfires, and a configuration for SSR."
date: 2024-01-18
lastVerified: 2027-01-02
tags: ["platform-engineering", "delivery-and-infra"]
---

# NGINX Proxy Cache Lock for SSR Cost Optimization

Serving static and Server-Side Rendered (SSR) content cheaply comes down to not doing the same work twice. NGINX's proxy cache lock, usually thought of for static files, can cut server load and cost for SSR responses too.

## The problem: a crowd of cache misses

An SSR page costs CPU and backend calls on every render. A cache in front solves that for repeat requests, but not for *simultaneous* ones. When a popular page is missing from the cache, every request that arrives before the first render finishes is also a miss, and each one goes to the origin. The slower the page is to render, the bigger the pile. This is the cache stampede, or thundering herd.

## How NGINX caching works

1. **Cache key.** NGINX builds a key for the request. The default is `$scheme$proxy_host$request_uri`.
2. **Lookup.** It checks the key in a shared-memory zone, which tracks what is on disk.
3. **Hit.** A fresh entry is served from disk.
4. **Miss.** The request goes to the origin.
5. **Store.** A cacheable response is written to disk and returned to the client.

## What the lock changes

With [`proxy_cache_lock`](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_cache_lock) on, only one request at a time may populate a given cache entry. The others wait for the entry to appear, or for the lock to be released.

```mermaid
sequenceDiagram
    participant A as Request A
    participant B as Request B
    participant N as NGINX
    participant O as SSR origin

    A->>N: GET /product/42
    N->>O: miss, A holds the lock
    B->>N: GET /product/42
    Note over B,N: B waits
    O-->>N: rendered HTML
    N-->>A: response, stored in cache
    N-->>B: served from cache
```

Three details decide how it behaves in production:

- **Waiters poll.** A waiting request is not woken the instant the entry lands. NGINX [rechecks on a timer of at most 500 ms](https://github.com/nginx/nginx/blob/master/src/http/ngx_http_file_cache.c), so a waiter can see up to that much extra latency.
- **`proxy_cache_lock_timeout`** (default 5 s). A request that has waited this long goes to the origin, and its response is *not* cached. Set it above your slow-render time, or slow pages defeat the lock exactly when it matters.
- **`proxy_cache_lock_age`** (default 5 s). If the request holding the lock has not finished in this time, one more request is allowed through to try to populate the entry.

The lock covers only **new** entries. Refreshing an entry that exists but has expired is a separate setting, `proxy_cache_use_stale updating`, which lets one request refresh while the rest get the stale copy.

## Configuration

A simplified setup for SSR responses:

```nginx
http {
    proxy_cache_path /path/to/cache levels=1:2 keys_zone=my_cache:10m max_size=10g inactive=60m use_temp_path=off;

    server {
        location / {
            proxy_cache my_cache;
            proxy_cache_lock on;
            proxy_cache_lock_age 5s;
            proxy_cache_lock_timeout 5s; # after this, waiting requests go upstream and their responses are not cached
            proxy_cache_use_stale updating; # serve the stale copy while one request refreshes it
            proxy_cache_background_update on; # the request that triggers the refresh does not wait either
            proxy_cache_valid 200 302 10m;
            add_header X-Cache-Status $upstream_cache_status;
            proxy_pass http://backend_server;
        }
    }
}
```

## Where SSR bites

Static files are the easy case. Rendered pages bring their own traps.

| Trap | What happens | What to do |
| :--- | :--- | :--- |
| Origin sends `Cache-Control: private`, `no-store` or `Set-Cookie` | The response is not cached. Waiters take the lock one after another, and a busy page is served almost serially | Send cacheable headers for shared pages; exclude personal routes with `proxy_cache_bypass` and `proxy_no_cache` |
| Origin sends its own `Cache-Control` or `Expires` | It takes priority over `proxy_cache_valid` | Decide where TTLs live and keep them there |
| Page varies by cookie, device or locale | One user's variant is served to another | Put the *bucketed* value in `proxy_cache_key` |
| Errors during a render | Every waiter retries against a struggling origin | Add `error timeout http_500 http_502 http_503` to `proxy_cache_use_stale` |
| Several NGINX instances | Each has its own cache and lock, so the origin sees one render per instance | Accept it, or route each URL to one instance with consistent hashing |

Watch `$upstream_cache_status` (`HIT`, `MISS`, `EXPIRED`, `STALE`, `UPDATING`, `BYPASS`) in the access log. It tells you whether the cache is doing anything at all.

## What it buys

- **Less repeated rendering:** simultaneous requests for the same SSR resource stop turning into redundant server-side work.
- **Faster responses:** a page served from the NGINX cache skips the render entirely.
- **Lower cost:** less load at the origin means less capacity to pay for. Measure the hit ratio and origin load before and after to know how much.

## Going further: request coalescing

One option is to move the locking from the cache layer to the proxy layer. When a request is not cached, a mutex is taken, and further requests for the same file wait on that mutex. Once the origin responds, all waiting requests are connected to the response stream of the origin, so nobody waits for the file to be written and then polls for it. Bunny describes a similar design in [Lock-Free Origin Request Coalescing](https://bunny.net/blog/introducing-lock-free-request-coalescing-lower-ttfb-by-90-percent/).

## References

- [NGINX `ngx_http_proxy_module`](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_cache_lock)
- [NGINX content caching admin guide](https://docs.nginx.com/nginx/admin-guide/content-cache/content-caching/)
- [High-Performance Caching with NGINX and NGINX Plus](https://www.f5.com/company/blog/nginx/nginx-high-performance-caching)
- [Lock-Free Origin Request Coalescing](https://bunny.net/blog/introducing-lock-free-request-coalescing-lower-ttfb-by-90-percent/)
