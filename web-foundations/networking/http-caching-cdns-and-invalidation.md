---
title: "HTTP caching, CDNs, and cache invalidation"
description: "HTTP caching semantics, cache keys and privacy, CDN invalidation and vendor limits, origin shielding, stampede and poisoning defences, and a phased rollout plan."
date: 2023-12-04
lastVerified: 2027-01-02
tags: [foundations, caching, cdn, http, networking, infrastructure]
---
# HTTP caching, CDNs, and cache invalidation

HTTP caching is a correctness policy before it is a hit-ratio project. A shared cache may reuse a stored response only when two things hold: the entry is still fresh (or has been revalidated), and this requester is allowed to see this exact representation. Get the first wrong and users see old content. Get the second wrong and they see each other's.

So the aim is low latency, served from a cache near the user, inside two guardrails: **correctness** (no cross-user or cross-variant leaks) and **origin protection** (an expiry or purge must not turn into a flood of origin requests).

| Tension | Optimises | Costs |
| --- | --- | --- |
| Freshness vs. latency | Longer TTLs lift hit ratio and cut tail latency | A wider window where cache and origin disagree |
| Granularity vs. efficiency | More cache-key inputs (`Vary`, query parameters) keep variants correct | One hot object splits into many cold ones |
| Origin protection vs. complexity | Tiers, request collapsing and stale directives shield the origin | More layers where freshness and failover can drift |

## The mental model

The whole topic fits on one request path:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    B["Browser<br/>private cache"] --> E["Edge PoP<br/>shared cache"]
    E --> S["Regional tier or<br/>origin shield (optional)"]
    S --> O["Origin server"]
```

Each cache asks two questions: *do I have a response under this key?* and *may I still use it?* The **cache key** decides what is deduplicated and who may share it. `Cache-Control` freshness and stale directives decide how long it stays usable. **Invalidation** overrides freshness when the origin changes early. **Tier topology** decides how many of the remaining misses reach the origin.

The examples below use **Northloom**, a fictional online shop. Its numbers are made up for the arithmetic, not measured:

- 50 million monthly active users and 20,000 page views a minute on average (about 333 a second).
- That is 864 million page views in a 30-day month.
- A peak of five times the average: 100,000 page views a minute (about 1,667 a second).
- Ten static assets per page, so at peak roughly 1.1 million edge requests a minute (about 18,000 a second).
- A catalogue of 20,000 products with 100,000 variants.

## Request routing and transport

A CDN first has to get the client to a nearby Point of Presence (PoP), using DNS, anycast or HTTP redirects.

### Routing mechanisms

| Factor | DNS-based | Anycast (BGP) | HTTP redirect |
| --- | --- | --- | --- |
| How it works | Authoritative DNS answers with a PoP address suited to the resolver | Many PoPs announce one IP prefix; routing picks a path | A central router replies `302` to a chosen PoP |
| Failover | Bounded by DNS TTLs and client caching | Bounded by BGP convergence | Takes effect on the next request |
| DDoS absorption | Per PoP | Spread across the announcing PoPs | A poor front line |
| Location accuracy | Depends on where the resolver is | "Near" in network terms, not necessarily in kilometres | Good, since the router sees the client |
| Long-lived connections | Stable | A route change can reset them | Stable after the redirect |
| Extra round trip | None after DNS | None | One |

Amazon CloudFront is a well-known DNS-steered network; Cloudflare runs anycast.

For a sense of scale, [CloudFront lists](https://aws.amazon.com/cloudfront/features/) more than 750 PoPs in over 100 cities across 50 countries, and [Cloudflare's network](https://www.cloudflare.com/network/) spans 348 cities.

### Inside the PoP

Routing chooses the PoP. Inside it, stateless layer-4 load balancers hash each packet's addresses and ports so that a TCP or QUIC flow keeps reaching the same cache server without shared connection state. Google's [Maglev](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud) uses a consistent-hashing lookup table, so removing a backend disturbs only a small share of flows. Cloudflare's [Unimog](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/) tackles the same problem at its edge.

### Transport and compression

- **HTTP/3 over QUIC** ([RFC 9114](https://www.rfc-editor.org/rfc/rfc9114), [RFC 9000](https://www.rfc-editor.org/rfc/rfc9000)): no transport-level head-of-line blocking, TLS 1.3 built into the handshake, and connections that survive a client's change of IP address. A CDN can speak HTTP/3 to clients while the origin still speaks HTTP/1.1 or HTTP/2.
- **TLS 1.3** ([RFC 9846](https://www.rfc-editor.org/rfc/rfc9846)): a full handshake takes one round trip, and resumption can send 0-RTT data, which is replayable, so keep it to safe requests.

| Coding | Specification | Strength | Typical edge role |
| --- | --- | --- | --- |
| `gzip` | [RFC 9110 §8.4.1](https://www.rfc-editor.org/rfc/rfc9110#section-8.4.1) | Supported everywhere | Fallback, and origin-to-edge |
| `br` (Brotli) | [RFC 7932](https://www.rfc-editor.org/rfc/rfc7932) | Dense on text | Static assets pre-compressed at build time |
| `zstd` (Zstandard) | [RFC 8878](https://www.rfc-editor.org/rfc/rfc8878) | Fast for its ratio | Dynamic responses, where client and CDN support it |

Normalise `Accept-Encoding` before it reaches the cache key. Collapse the many orderings clients send into a small fixed set, such as `br`, `zstd`, `gzip` and `identity`, or they fragment the cache for no benefit.

### Multi-CDN

One CDN is simpler and keeps one cache warm. Add a second when availability targets, regional performance or vendor risk justify split hit ratios and duplicated configuration:

- **Primary and backup:** all traffic on the primary, failing over on health checks.
- **Active-active:** traffic split between two. Both stay warm, at the price of more origin misses unless you shield.
- **Performance steering:** route each region or network to whichever is faster, using synthetic and real-user measurements.

Health checks should cover DNS resolution, TCP and TLS reachability, status codes, payload integrity and latency.

## HTTP caching semantics

HTTP separates **private caches** (one user's browser) from **shared caches** (CDNs and reverse proxies). [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111) (June 2022, replacing RFC 7234) defines what may be stored and reused.

### Response directives

| Directive | Applies to | Behaviour | Use for |
| --- | --- | --- | --- |
| `max-age=N` | All caches | Fresh for `N` seconds | The default freshness control |
| `s-maxage=N` | Shared caches | Overrides `max-age` and `Expires`, and implies `proxy-revalidate` | A longer edge TTL than browser TTL |
| `no-cache` | All caches | **Store, but revalidate before every reuse** | Documents that must be checked each time |
| `no-store` | All caches | Do not store | Secrets, personal data, checkout |
| `private` | Shared caches | Shared caches must not store | Per-user responses the browser may keep |
| `public` | All caches | Explicitly permits storage, even for authenticated requests | Deliberately shared responses |
| `must-revalidate` | All caches | Never serve stale without successful validation | Data that must not be out of date |
| `proxy-revalidate` | Shared caches | `must-revalidate` for shared caches only; unlike it, does not permit reuse of authenticated responses | Strictness at the CDN, not the browser |
| `must-understand` | All caches | Store only if the cache understands the status code | Caching rules tied to particular status codes |
| `immutable` | Supporting browsers | Will not change while fresh ([RFC 8246](https://www.rfc-editor.org/rfc/rfc8246)) | Content-hashed assets |

> [!WARNING]
> **`no-cache` is not "do not cache".** It allows storage. If a response must never sit in any cache, send `no-store` (`private, no-store` is a common belt-and-braces form).

For requests carrying `Authorization`, a shared cache may reuse the response only if it includes `must-revalidate`, `public` or `s-maxage` ([RFC 9111 §3.5](https://www.rfc-editor.org/rfc/rfc9111#section-3.5)).

### CDN-only directives

`Cache-Control` speaks to browsers and intermediaries alike. Two headers let you address the CDN separately:

- **`CDN-Cache-Control`** ([RFC 9213](https://www.rfc-editor.org/rfc/rfc9213), 2022): the same syntax, targeted at CDNs. Prefer it where your provider supports it.
- **`Surrogate-Control`** ([W3C Edge Architecture note](https://www.w3.org/TR/edge-arch/), 2001): an older convention from Akamai and Oracle, honoured by some CDNs and stripped before it reaches browsers.

Providers differ, so check which one yours reads.

### Freshness and `Age`

A cache takes the freshness lifetime from the first of these that applies ([RFC 9111 §4.2.1](https://www.rfc-editor.org/rfc/rfc9111#section-4.2.1)):

1. `s-maxage` (shared caches only)
2. `max-age`
3. `Expires` minus `Date`
4. A heuristic, commonly 10% of the time since `Last-Modified`

The `Age` header estimates how long ago the response was generated or validated at the origin. The freshness left downstream is the lifetime minus the age.

Heuristic caching applies only to certain status codes: `200`, `203`, `204`, `206`, `300`, `301`, `308`, `404`, `405`, `410`, `414` and `501` ([RFC 9110 §15.1](https://www.rfc-editor.org/rfc/rfc9110#section-15.1)). Others, including `302`, `307`, `400`, `403`, `429`, `500`, `502` and `503`, are not. The list includes errors such as `404`, so give error responses an explicit policy: `no-store` or a short TTL.

### Validation and unsafe methods

A stale entry is revalidated with `If-None-Match` (using a strong or weak `ETag`) or `If-Modified-Since`. A `304 Not Modified` refreshes the stored copy without resending the body: still a round trip, but almost no bandwidth.

A cache that sees a successful `POST`, `PUT`, `PATCH` or `DELETE` invalidates the target URI, and may do the same for same-origin `Location` and `Content-Location` URIs ([RFC 9111 §4.4](https://www.rfc-editor.org/rfc/rfc9111#section-4.4)). That happens in **that cache only**. It does not travel to other PoPs, which need TTLs or a purge.

### Serving stale

[RFC 5861](https://www.rfc-editor.org/rfc/rfc5861), an informational document from 2010 that is not part of RFC 9111, adds two extensions:

- **`stale-while-revalidate`:** serve the stale copy immediately and refresh in the background.
- **`stale-if-error`:** serve the stale copy when the origin fails.

```http
Cache-Control: public, max-age=60
CDN-Cache-Control: max-age=300, stale-while-revalidate=600, stale-if-error=86400
```

Here browsers keep the page for a minute. The CDN keeps it fresh for five, may serve it stale for ten more while refreshing, and may fall back to it for a day if the origin is broken.

Note what is *not* there: `s-maxage`. Because it implies `proxy-revalidate`, it forbids serving stale, and [Cloudflare, for one, then ignores `stale-while-revalidate`](https://developers.cloudflare.com/cache/concepts/revalidation/). It is an easy combination to write and a quiet one to debug.

Vendor behaviour matters as much as the standard:

- **CloudFront** supports both directives, capped by the cache behaviour's Maximum TTL ([AWS docs](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Expiration.html)).
- **Cloudflare** revalidates in the background: the first request after expiry gets the stale copy, marked `UPDATING` ([changelog](https://developers.cloudflare.com/changelog/post/2026-02-26-async-stale-while-revalidate/)).

Stale-while-revalidate only helps objects that get traffic. If nothing arrives during the window, the next visitor waits for the origin.

### Immutable assets

For content-hashed build output such as `/assets/app.8f3c1e2a.js`, cache for a year:

```http
Cache-Control: public, max-age=31536000, immutable
```

`immutable` tells the browser not to revalidate even when the user reloads. Firefox and Safari honour it. Chrome does not, but [changed its reload behaviour in 2017](https://blog.chromium.org/2017/01/reload-reloaded-faster-and-leaner-page_26.html) to revalidate far less anyway.

## Cache keys, privacy and variation

A cache keys a response by at least the method and target URI. Most CDNs start from something like:

```text
{scheme}://{host}{path}?{query}
```

**The correctness rule:** if a request input changes the response, it must be part of the key, or the response must bypass the shared cache.

A key can fail both ways. Too narrow, and different representations collide: a French visitor gets English, or Alice gets Bob's account page. Too wide, and identical requests scatter across thousands of keys.

| Component | Include when | Exclude or normalise when |
| --- | --- | --- |
| Host | Tenants on different hosts get different bodies | Mirror hosts serve identical bytes |
| Scheme | HTTP and HTTPS differ | You serve HTTPS only |
| Query string | Pagination, filters, variants (use an allowlist) | Tracking parameters (`utm_*`, `fbclid`, `gclid`) |
| Headers (`Vary`) | A small normalised set | Raw `User-Agent`, raw `Accept-Language` |
| Cookies | Only specific, low-cardinality ones | Never all cookies; keep per-user pages `private` |

### `Vary` hazards

`Vary: *` means the response never matches a later request. `Vary: User-Agent` or a raw `Vary: Accept-Language` creates thousands of variants per URL. Prefer, in order:

1. **Separate URLs** (`/en/products`, `/fr/products`): the key is obvious and search engines like it.
2. **Normalised headers:** map raw locales to `en`, `fr`, `de` or a fallback, or devices to `mobile`, `tablet` and `desktop`, at the edge, before the lookup.
3. **A custom low-cardinality header**, with a hard cap on values.

Not every CDN honours `Vary` by default. Cloudflare ignored most of it for years, and now [Cache Rules can honour it](https://developers.cloudflare.com/changelog/post/2026-07-02-vary-for-cache-rules/) on all plans.

Changing a cache-key policy effectively empties the affected part of the cache, so roll it out when traffic is low.

### The deploy trap with fingerprinted assets

Hashed filenames solve asset caching, not HTML caching. If cached HTML still points to hashes your deploy removed, visitors get a page with missing bundles. Pick an explicit contract:

1. Serve HTML with `no-cache`, or a short CDN TTL with stale-while-revalidate.
2. Keep the previous deploy's assets for at least the longest HTML lifetime plus your rollback window.
3. Purge HTML only after the new origin is live everywhere.

### Signed URLs and cookies

For paid or private content, the edge verifies a short-lived signature before serving from cache or fetching from the origin.

- **CloudFront** verifies RSA 2048 or ECDSA P-256 signatures against keys in trusted key groups ([docs](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-signed-urls.html)). The signature hash is SHA-1 by default; add `Hash-Algorithm=SHA256` to use SHA-256.
- CloudFront does not require a signature on `OPTIONS` requests, so never return protected content to one.
- CloudFront strips its own signing parameters before forwarding, so they do not fragment its cache. With a home-made token scheme or another CDN, remove the token from the cache key yourself, **after** verifying it.
- For sessions that fetch many objects, such as video, signed cookies with content-addressed segment URLs keep one cache entry per segment.

## Invalidation

Prefer the top of this ladder:

1. **Versioned URLs** with `immutable`: nothing to invalidate.
2. **Short CDN TTL with stale directives:** bounded staleness, no purge machinery.
3. **Tag or surrogate-key purge:** invalidate a logical group, such as everything that shows `product-123`.
4. **Path or prefix purge:** emergencies and simple one-to-one mappings.
5. **Purge everything:** the last resort, and the biggest origin spike you can order.

### Hard and soft purge

- **Hard purge** removes the entry, so the next request is a synchronous miss. Required when serving the old bytes even once is unacceptable: leaked data, legal takedowns.
- **Soft purge** marks the entry stale. It can still be served while it is revalidated, and can cover for a failing origin. With request collapsing, the origin sees about one revalidation per key per tier instead of a miss storm.

### The deploy-plus-purge race

CI deploys at `T` and purges at `T+1` while one region still serves old content, and the purge itself may take seconds or minutes to reach everywhere. A PoP that misses in between fetches the **old** response and keeps it for a full TTL.

1. Make the new origin authoritative everywhere before purging.
2. Trigger the purge from the completed rollout stage, not from the build runner.
3. Do not gate CI on "purge, then immediately `curl`"; probe the origin or a cache-busted URL instead.

### Vendor tag and purge limits

Cache tags are not part of HTTP. Each vendor has its own header, limits and API.

| Provider | Tag header and limits | Soft purge | Speed and limits |
| --- | --- | --- | --- |
| **Amazon CloudFront** | Header named in `CacheTagConfig`; 50 tags per object, 256 characters each, case-insensitive | No: invalidation evicts | 1,000 free paths or tags a month, then \$0.005 each |
| **Cloudflare** | `Cache-Tag`, comma-separated, case-insensitive; up to 1,024 bytes per tag, 100 tags per API request | Yes: [Invalidate](https://developers.cloudflare.com/cache/guides/invalidate-cache/) marks content stale | Under 150 ms at the median |
| **Fastly** | `Surrogate-Key`, space-separated; 1,024 B per key, 16,384 B in total | Yes: `Fastly-Soft-Purge: 1` | About 150 ms |
| **Akamai** | `Edge-Cache-Tag`, comma-separated, case-sensitive; 128 tags of up to 128 characters, 8,192 B header by default | Yes: Fast Purge `Invalidate` (as opposed to `Delete`) | Seconds to minutes; token-bucket limits, listed below |
| **Google Cloud CDN** | Cache tags, up to 10 per invalidation request, matched with OR | No: invalidation evicts | About 10 seconds; 500 requests a minute |

- **Cloudflare** offers every purge method, tags included, on all plans, rate limited by a token bucket: Free 5 requests a minute, Pro 5 a second, Business 10 a second, Enterprise 50 a second ([purge docs](https://developers.cloudflare.com/cache/how-to/purge-cache/)).
- **Akamai** limits are per account and per object type ([rate limiting](https://techdocs.akamai.com/purge-cache/reference/rate-limiting.md)): URLs have a bucket of 10,000 refilling at 12,000 a minute, CP codes 300 at 30 a minute, cache tags 5,000 at 500 a minute. A request holds one object type and at most 50 KB.
- **CloudFront** counts a wildcard path as a single path for billing ([pricing of invalidation](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PayingForInvalidation.html)).
- **Google Media CDN** is a separate product with its own limit of [10 invalidations a minute per `EdgeCacheService`](https://docs.cloud.google.com/media-cdn/quotas).
- **CloudFront** tag invalidation is opt-in: name the header in `CacheTagConfig`, then pass `#tag` items to `CreateInvalidation` ([docs](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/invalidation-by-tags.html)).
- **Cloudflare** [invalidation](https://developers.cloudflare.com/cache/guides/invalidate-cache/) revalidates with `ETag` or `Last-Modified`, so your origin must change them when content changes. If the origin fails, the stale copy is served unless you set `stale-if-error=0`. Cache Reserve keeps the object (storage and operation charges continue), and Workers Cache is not touched (`ctx.cache.purge()` does that).

### How a purge travels

Fastly has described its purge system, [Powderhorn](https://www.fastly.com/blog/building-fast-and-reliable-purging-system): a cache server that receives a purge broadcasts it to all the others over UDP, and a gossip protocol (Bimodal Multicast) lets servers notice and recover messages lost on the way. Most arrive at network speed; the stragglers arrive a little later instead of never.

### How the big CDNs differ

| Platform | Shape | Trade-off |
| --- | --- | --- |
| **Amazon CloudFront** | DNS steering, PoPs backed by Regional Edge Caches, optional Origin Shield | [No data transfer charge from AWS origins](https://aws.amazon.com/cloudfront/pricing/); failover is DNS-shaped |
| **Cloudflare** | Anycast; edge cache, then Regional Tiered Cache, then optional Cache Reserve on R2 | One network for everything; persistent cache is an extra line item |
| **Fastly** | Fewer, larger PoPs; programmable with VCL and Wasm | Great control and density; smaller PoP count |
| **Akamai** | Very large footprint deep inside ISP networks | Low hop count; a richer and more complex configuration surface |
| **Netflix Open Connect** | Netflix's own appliances [inside ISP networks](https://openconnect.netflix.com/), filled ahead of demand | Superb for a video catalogue you control; not something you can rent |

## Tiering, shielding and stampedes

Without a middle tier, `P` edge PoPs missing the same hot object send `P` requests to the origin. A regional shield turns that into roughly one fetch per shield.

### Request collapsing

When 20 viewers ask one PoP for the same uncached object, collapsing holds 19 of them while a single upstream fetch fills the cache.

It merges requests that share a cache key, so a key that ignores the user would also share one user's response with the rest. On CloudFront, to stop collapsing for particular responses, set Minimum TTL to 0 and have the origin send `Cache-Control: private`, `no-store`, `no-cache`, `max-age=0` or `s-maxage=0` ([docs](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/RequestAndResponseBehaviorCustomOrigin.html)).

### Origin Shield cost

CloudFront bills [Origin Shield](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/origin-shield.html) per request that passes through it as an extra layer:

```text
Cacheable (GET, HEAD, OPTIONS with TTL of 3600 s or more):
  extra requests = cacheable requests x (1 - edge hit rate) x share from other-region edge caches

Dynamic (PUT, POST, PATCH, DELETE, or GET and HEAD with TTL under 3600 s or caching off):
  extra requests = all of them
```

Short-TTL `GET` routes count as dynamic here, so enable the shield per cache behaviour, where fewer misses pay for the extra requests.

### Cache stampede

Take Northloom's peak of 100,000 page views a minute with a 98% hit ratio:

- **Normal:** 2% miss, so 2,000 origin requests a minute (about 33 a second).
- **Everything expires or is purged:** 100,000 a minute (about 1,667 a second), a **50-fold spike**.

Stack several defences:

1. **Request collapsing and a shield** to merge concurrent misses within and across PoPs.
2. **`stale-while-revalidate`** so one background fill runs while everyone else is served.
3. **Probabilistic early expiration**, known as XFetch ([Vattani, Chierichetti and Lowenstein, VLDB 2015](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf)). Store the value, its expiry and `delta`, the time it took to compute. On each read, draw `rand` in `(0, 1]` and refresh early if:

   ```text
   now - delta * beta * ln(rand) >= expiry
   ```

   The paper shows that this exponential form is optimal. `beta = 1` is the natural default, larger values refresh earlier, and no distributed lock is needed.
4. **Origin rate limiting and `stale-if-error`**, so overflow is shed instead of cascading into the database.

[Varnish grace mode](https://www.varnish.org/docs/users-guide/vcl-grace/) separates how long a stale object is kept (`beresp.grace`) from how stale a request will accept (`req.grace`), so a VCL can allow 10 seconds while the backend is healthy and up to 24 hours when it is not.

### Video and large objects

For HLS and DASH, split TTLs sharply: live manifests (`.m3u8`, `.mpd`) change every few seconds, while content-addressed segments can be cached for hours or days. Support `Range` requests end to end so a seek does not drag a whole file from the origin.

## Attacks on caches

### Cache-poisoned denial of service

[CPDoS](https://cpdos.org/) (Nguyen, Lo Iacono and Federrath, ACM CCS 2019) tricks the origin into returning an error that the cache then stores for a legitimate URL:

- **Header oversize:** a header the cache accepts but the origin rejects.
- **Meta characters:** control characters such as `\r`, `\n` or `\0` that slip past the cache and break the origin.
- **Method override:** headers such as `X-HTTP-Method-Override` that provoke an error under a `GET` key.

### Web cache deception

A CDN that caches by file extension sees `/account/profile/x.css` and stores it. The origin ignores the extra segment and returns the private profile page. The attacker then requests the same URL.

### Defences

- Send `private, no-store` on authenticated and account responses, and on errors unless you deliberately cache them briefly.
- Never cache by file extension alone; respect the origin's `Cache-Control` and check `Content-Type`.
- List cacheable status codes explicitly.
- Strip headers that are not in the key but can change the response (method overrides especially), and cap header size at the edge or WAF, before the cache.
- Never `Vary` on input an attacker controls freely.

## Edge compute

Move logic to the edge when it keeps requests away from the origin: token checks, header and query normalisation, redirects, geo-routing, simple A/B bucketing. Leave database-heavy business logic where the database is.

| Factor | Edge compute | Origin compute |
| --- | --- | --- |
| Main win | Close to the viewer; can raise hit ratio by rewriting requests | Full access to data and familiar observability |
| Best for | Normalisation, redirects, signed-token checks | Transactions, joins, multi-step logic |
| Risk | Personalisation headers exploding the key; distributed rollback | Higher latency for uncached requests |

If you bucket users at the edge, map cookies to a closed header value such as `x-user-segment: default|member` so the number of variants stays bounded.

## Rolling it out at Northloom

For public catalogue pages there are four sensible options:

| Option | Choose when | Trade-off | Effort |
| --- | --- | --- | --- |
| **Bypass the shared cache** | Personalised, hard to classify, or zero staleness allowed | The origin carries everything | Little cache risk, most origin compute |
| **Explicit TTL with `ETag` validation** | Short staleness is acceptable | Validation round trips | Low |
| **Versioned URLs with stale directives** | Static bundles and read-heavy pages | The build must rewrite references | Low to medium deploy discipline |
| **Tag purge with a shield** | Price or stock edits must show quickly on many pages | Dependency mapping, retries, vendor coupling | Medium, including on-call; shield requests cost extra |

Deliver it in phases, each with a way back:

| Phase | Scope | Deliberately later | Exit signal | Rollback |
| --- | --- | --- | --- | --- |
| **0. Classify** | Mark routes public or private; set explicit headers | Purges, shield, edge compute | Replayed traffic shows no cross-user or cross-locale reuse | Bypass the cache for the route |
| **1. Versioned assets** | Hashed bundles; stale directives on catalogue HTML | Automated tag purge | No revalidation churn on hashed assets; an origin outage drill still serves read-only pages | Shorten TTLs or set `no-cache`; keep old assets |
| **2. Tag purge** | Event-driven purges for price and copy changes | Multi-CDN, custom cache service | A test update refreshes every mapped page in time | Stop the purge consumer; rely on short TTLs |
| **3. Shield** | Tiered caching where misses hurt the origin | Custom edge applications | Origin load falls without breaking the latency budget | Disable the shield where it costs more than it saves |

Configure the managed CDN you already have before considering a self-run Varnish or Apache Traffic Server fleet. Running your own needs a clear reason, and someone on call.

Before declaring victory: log the effective cache key, `Cache-Control`, `Vary` and cache status (`CF-Cache-Status`, `X-Cache`, `Age`) in staging; replay anonymous, authenticated, cross-locale and tracking-parameter requests; canary by route prefix with `/cart` and `/account` bypassed; and rehearse a failed purge and an origin outage.

## Operating it

Measure both ratios:

```text
Cache hit ratio   = hits / (hits + misses)
Bandwidth offload = bytes served from cache / total bytes served
```

A single global number hides problems: 90% overall can conceal 25% on `/products/*`. Break it down by tier, route type and region.

These alert bands are illustrative starting points; tune them to your own baseline.

| Signal | Warning | Critical | Check first |
| --- | --- | --- | --- |
| Hit ratio drop for a segment | over 5% relative | over 15% relative | Recent `Vary`, query-string or `no-store` changes |
| Origin 5xx rate | over 0.1% | over 1% | Purge bursts, stale settings, saturation |
| Edge time to first byte, p95 | over 100 ms | over 500 ms | Miss spike or routing shift |
| Origin time to first byte, p95 | over 500 ms | over 2 s | Stampede or missing shield |

**When the hit ratio drops suddenly:** check `Vary` headers (has middleware added `Cookie` or `User-Agent`?), look for new query parameters, look for `no-store` or `private` leaking from auth middleware onto public routes, confirm the deploy did not change host or scheme handling, and see whether traffic moved to a cold region or the long tail.

**Anycast and long-lived connections:** if a route change moves packets to another PoP, TCP and TLS sessions reset. For sticky, long-lived sockets, consider DNS-steered unicast endpoints.

## Takeaways

- Decide who may share a response before deciding how long to keep it.
- Version what you can, serve stale where it is safe, and purge only what you must.
- Keep `s-maxage` away from anything you want served stale.
- Plan for the moment the cache is empty. It will arrive, usually during a launch.

## References

### Standards

- [RFC 9111: HTTP Caching](https://www.rfc-editor.org/rfc/rfc9111)
- [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110)
- [RFC 5861: Cache-Control Extensions for Stale Content](https://www.rfc-editor.org/rfc/rfc5861)
- [RFC 8246: HTTP Immutable Responses](https://www.rfc-editor.org/rfc/rfc8246)
- [RFC 9213: Targeted HTTP Cache Control](https://www.rfc-editor.org/rfc/rfc9213)
- [RFC 9114: HTTP/3](https://www.rfc-editor.org/rfc/rfc9114) and [RFC 9000: QUIC](https://www.rfc-editor.org/rfc/rfc9000)
- [RFC 9846: TLS 1.3](https://www.rfc-editor.org/rfc/rfc9846)
- [RFC 7932: Brotli](https://www.rfc-editor.org/rfc/rfc7932) and [RFC 8878: Zstandard](https://www.rfc-editor.org/rfc/rfc8878)
- [W3C Edge Architecture Specification 1.0](https://www.w3.org/TR/edge-arch/)

### CDN documentation

- [CloudFront: managing how long content stays in the cache](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Expiration.html)
- [CloudFront: request and response behaviour for custom origins](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/RequestAndResponseBehaviorCustomOrigin.html)
- [CloudFront: Origin Shield](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/origin-shield.html)
- [CloudFront: signed URLs](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-signed-urls.html)
- [CloudFront: paying for invalidation](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PayingForInvalidation.html)
- [Cloudflare: purge cache](https://developers.cloudflare.com/cache/how-to/purge-cache/)
- [Fastly: `Surrogate-Key`](https://www.fastly.com/documentation/reference/http/http-headers/Surrogate-Key/)
- [Fastly: soft purge](https://www.fastly.com/blog/introducing-soft-purge-more-efficient-way-mark-outdated-content)
- [Akamai: assign cache tags](https://techdocs.akamai.com/purge-cache/docs/assign-cache-tags)
- [Akamai: Fast Purge rate limiting](https://techdocs.akamai.com/purge-cache/reference/rate-limiting.md)
- [Google Cloud CDN: cache invalidation overview](https://cloud.google.com/cdn/docs/cache-invalidation-overview)

### Papers

- Vattani, Chierichetti, Lowenstein: [Optimal Probabilistic Cache Stampede Prevention](https://www.vldb.org/pvldb/vol8/p886-vattani.pdf) (VLDB 2015)
- Fastly: [Building a fast and reliable purging system](https://www.fastly.com/blog/building-fast-and-reliable-purging-system)
- Cloudflare: [Unimog, the edge load balancer](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/)
- Nguyen, Lo Iacono, Federrath: [Your Cache Has Fallen: Cache-Poisoned Denial-of-Service Attack](https://cpdos.org/) (ACM CCS 2019)
- Eisenbud et al.: [Maglev: A Fast and Reliable Software Network Load Balancer](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud) (NSDI 2016)
