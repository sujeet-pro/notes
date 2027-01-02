---
title: "Web Performance Infrastructure: DNS, HTTP/3, CDN, Compression, Origin"
description: "How DNS service binding, HTTP/3 + QUIC, CDN edge caching, compression, and origin caching combine to put TTFB under 200 ms and keep 80%+ of bytes off origin — with the trade-offs that decide each lever."
date: 2026-03-12
lastVerified: 2027-01-02
tags: [performance, "web-vitals", optimization, networking, http, dns, tls, infrastructure]
---
# Web Performance Infrastructure: DNS, HTTP/3, CDN, Compression, Origin

Infrastructure sets the floor for every other web-performance metric. No amount of code-splitting, font tuning, or image optimization can rescue a page whose TTFB is 800 ms because the connection negotiated TLS twice, missed the edge cache, and hit a cold database connection. This article walks the stack from the moment a browser resolves a hostname to the moment your origin returns bytes — DNS, the connection (HTTP/3 + TLS 1.3), the CDN edge, payload compression, and origin caching — and surfaces the trade-offs that decide each knob.

It is the infrastructure entry of the [web performance series](web-performance-overview.md). The hand-offs are explicit: the connection layer feeds the [JavaScript optimization](web-performance-javascript-optimization.md), [CSS & typography](web-performance-css-typography.md), and [image optimization](image-delivery-and-optimization.md) work that follow.

```mermaid
%% Diagram: Infrastructure performance layers and TTFB contributions
%% Type: flowchart
%%{init: {'htmlLabels': false, 'flowchart': {'nodeSpacing': 30, 'rankSpacing': 35}}}%%
flowchart TB
    subgraph CONN["Connection layer (50-300 ms)"]
        DNS["DNS lookup<br/>+ HTTPS RR (alpn h3)"]
        QUIC["QUIC + TLS 1.3<br/>1-RTT or 0-RTT"]
    end

    subgraph EDGE["Edge layer (5-20 ms)"]
        POP["CDN PoP cache<br/>HTML / JSON / static"]
        EDGEFN["Edge functions<br/>auth, geo, A/B"]
    end

    subgraph PAY["Payload layer (size, not time)"]
        COMP["Brotli 11 (static)<br/>Brotli 4-5 / zstd (dynamic)"]
    end

    subgraph ORIGIN["Origin layer (50-500 ms)"]
        LB["Load balancer"]
        APP["App tier"]
        CACHE["Redis / Memcached"]
        DB["Primary + read replicas"]
    end

    DNS --> QUIC --> POP
    POP -- "miss" --> EDGEFN --> LB
    POP --> COMP
    LB --> APP --> CACHE --> DB
    APP --> COMP

    classDef goal fill:#0f766e,color:#fff,stroke:#0f766e
    GOAL["Goal: TTFB &lt; 200 ms<br/>Origin offload &gt; 80% bytes"]:::goal
    POP --> GOAL
```

*Infrastructure performance layers — connection, edge, payload, origin — and the TTFB / offload targets each layer must hit.*

## Mental model

Every navigation traverses four stages: **DNS → connection → edge → origin**. Each stage either succeeds quickly (and the next stage gets a budget) or burns the page's TTFB budget all by itself. Three structural ideas drive the entire stack:

1. **Eliminate round trips.** TCP needs separate TCP and TLS handshakes, often followed by application-level redirects. QUIC fuses the TCP and TLS handshakes; HTTPS DNS records eliminate the Alt-Svc upgrade hop; 0-RTT removes the handshake entirely for return visits.
2. **Move bytes closer to the user.** A CDN PoP in the user's metro area shortens RTT from ~150 ms (Sydney → us-east-1) to <10 ms. Edge functions extend that proximity from cached objects to dynamic logic.
3. **Don't recompute what you already computed.** Multi-layer caching (browser → service worker → edge → reverse proxy → in-memory store → DB query plan cache) means most bytes never touch a database, and many never touch an origin.

```mermaid
%% Diagram: Request lifecycle with optimization levers per stage
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph CONN["Connection (50-300 ms)"]
        direction TB
        DNS["DNS<br/>+ HTTPS RR alpn=h3"]
        HS["QUIC + TLS 1.3<br/>1-RTT or 0-RTT"]
        DNS --> HS
    end

    subgraph EDGEL["Edge (5-20 ms)"]
        direction TB
        POP["CDN PoP cache"]
        EFN["Edge function"]
        POP -->|miss| EFN
    end

    subgraph ORIGINL["Origin (50-500 ms)"]
        direction TB
        LB["Load balancer"]
        APP["App + Redis"]
        DB[("DB / replica")]
        LB --> APP
        APP -->|cache miss| DB
    end

    U(("User")) --> CONN
    HS --> POP
    POP -->|hit| RESP(("Bytes"))
    EFN -->|VPC| LB
    APP --> RESP

    classDef lever fill:#dbeafe,stroke:#1e40af,color:#0f172a
    classDef warn fill:#fef3c7,stroke:#b45309,color:#0f172a
    POP:::lever
    EFN:::lever
    DB:::warn
```

*Request lifecycle: DNS, connection (QUIC + TLS 1.3), edge cache, edge function, then VPC into origin.*

The corollary is a budget: if connection + edge fits inside ~50 ms, origin has ~150 ms to render an HTML response and still pass a 200 ms TTFB target (much stricter than web.dev's [800 ms "good" threshold](https://web.dev/articles/ttfb)). Most "slow site" investigations resolve to one of: DNS not advertising HTTP/3, edge cache key not matching, origin not pooling DB connections.

### Targets

| Layer        | Target                                                       | Failure signal                              |
| ------------ | ------------------------------------------------------------ | ------------------------------------------- |
| DNS          | <20 ms excellent, <50 ms acceptable                          | Visitor logs show >100 ms `dns_lookup`      |
| Connection   | 1-RTT new connection; 0-RTT for return visits                | Lots of TCP/TLS time in WebPageTest filmstrip |
| Edge         | >80% origin offload **by bytes** (not just by request count) | High origin egress bill; cache-hit ratio lies |
| Compression  | Brotli on the wire for HTML/CSS/JS, AVIF/WebP for images     | `Content-Encoding: identity` for text       |
| Origin TTFB  | <100 ms p50, <200 ms p75                                     | LCP regressions traced to server-timing     |
| Cache        | <1 ms hit on Redis/Memcached for hot keys                    | DB CPU saturated by repeated identical queries |

## Connection layer

The first three round trips between browser and edge — DNS lookup, transport handshake, TLS handshake — are the cheapest milliseconds you'll ever buy. They have no business logic in them and you can shave most of them with configuration alone.

### DNS as a performance lever

DNS used to mean "hostname → IP". [RFC 9460](https://datatracker.ietf.org/doc/html/rfc9460) (November 2023) added two record types — `SVCB` and `HTTPS` — that let DNS hand back protocol negotiation hints in the same response as the IP, eliminating the Alt-Svc upgrade hop that used to delay first-time HTTP/3 connections by 1-2 RTTs ([Cloudflare: Speeding up HTTPS and HTTP/3 negotiation with DNS](https://blog.cloudflare.com/speeding-up-https-and-http-3-negotiation-with-dns/)).

```dns title="example.com zone"
; HTTPS RR — advertises HTTP/3 + HTTP/2 and an IPv4 hint in one DNS response
example.com.        300 IN HTTPS 1 . alpn="h3,h2" port="443" ipv4hint="192.0.2.1"

; SVCB RR — same idea for non-HTTP services
_8443._foo.example. 300 IN SVCB  1 svc.example.net. alpn="h3" port="8443"
```

The interesting service parameters:

- `alpn="h3,h2"` — tells the client which ALPN tokens to attempt, in preference order, before any handshake. Skips Alt-Svc.
- `ipv4hint`, `ipv6hint` — short-circuit the second `A` / `AAAA` lookup when the resolver returns the HTTPS record.
- `ech` — Encrypted Client Hello configuration; lets the client send the SNI under encryption.

**Adoption**. As of March 2023 the [first large-scale measurement study](https://arxiv.org/abs/2309.10344) (WTMC 2023) found ~10.5 M HTTPS records and ~4 K SVCB records on the open internet, with Cloudflare hosting the overwhelming majority — its automatic deployment for customer zones is what lit up the long tail. Independent operators outside the major CDNs are still rare. Browser support: Chrome 96+, Safari 14+ (the most aggressive consumer of the record), and Firefox 92+ when DNS-over-HTTPS is enabled (Firefox 129+ also supports the system resolver on Windows, Linux, and Android, per [Jan Schaumann's HTTPS RR support tests](https://www.netmeister.org/blog/https-caniuse.html)).

> [!TIP]
> If you front your zone with Cloudflare, the HTTPS record is free. If you run your own authoritative DNS, deploying it is a one-time zone edit and immediately saves the Alt-Svc round trip on the first HTTP/3 connection.

```javascript title="dns-timing.js"
const measureDnsTiming = () => {
  const nav = performance.getEntriesByType("navigation")[0]
  const dns = nav.domainLookupEnd - nav.domainLookupStart
  return {
    timing: dns,
    bucket: dns < 20 ? "excellent" : dns < 50 ? "good" : "needs-improvement",
  }
}
```

### HTTP/3 and QUIC

HTTP/3 ([RFC 9114](https://datatracker.ietf.org/doc/html/rfc9114), June 2022) drops TCP for [QUIC](https://datatracker.ietf.org/doc/html/rfc9000) (RFC 9000, May 2021). The redesign is not a small one: QUIC pushes streams down into the transport layer and merges the TLS 1.3 handshake into the transport handshake.

**What QUIC fixes that you can't fix at the application layer:**

1. **TCP head-of-line blocking.** HTTP/2's stream multiplex was an application-layer fiction over a single TCP byte stream. One lost packet stalls every stream. QUIC implements streams in the transport itself, so a lost packet on `/main.js` does not block `/styles.css`.
2. **Slow handshake.** TCP needs 1 RTT to open, then TLS 1.3 needs another. QUIC fuses both into 1 RTT, and 0 RTT for resumed connections.
3. **Connection migration.** TCP identifies a connection by the 4-tuple `(srcIP, srcPort, dstIP, dstPort)`; switching from Wi-Fi to cellular kills it. QUIC identifies a connection by an opaque Connection ID and survives the move.

```mermaid
%% Diagram: HTTP/2 vs HTTP/3 head-of-line blocking under packet loss
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant N as Network (1% loss)
    participant S as Server

    Note over C,S: HTTP/2 over TCP — single TCP stream, app-level multiplex
    C->>N: GET /a (stream 1) + GET /b (stream 3) + GET /c (stream 5)
    N-->>S: packets for /a, /b, /c
    S-->>N: response packets (interleaved)
    Note over N: Packet for /a is lost
    N--xC: packet loss on stream 1
    Note over C: TCP waits for retransmit — /b and /c are BLOCKED
    N-->>C: retransmit /a packet
    N-->>C: /a, /b, /c released together

    Note over C,S: HTTP/3 over QUIC — independent streams in transport
    C->>N: GET /a (stream 1) + GET /b (stream 5) + GET /c (stream 9)
    N-->>S: QUIC packets per stream
    S-->>N: response frames per stream
    Note over N: Packet for /a is lost
    N--xC: packet loss on stream 1
    N-->>C: /b and /c continue uninterrupted
    N-->>C: retransmit /a frame — /a delivered later
```

*HTTP/2 (TCP) versus HTTP/3 (QUIC) under packet loss — independent QUIC streams keep /b and /c moving while /a is retransmitted.*

**Adoption**. At the turn of 2027 [W3Techs counts HTTP/3 on 42% of all websites](https://w3techs.com/technologies/details/ce-http3) (typically discovered through Alt-Svc or HTTPS records). Cloudflare Radar measures actual request-level use closer to **21%** ([Cloudflare 2025 Year in Review](https://blog.cloudflare.com/radar-2025-year-in-review/)) — the gap is bots and first-visit page loads that haven't yet discovered the protocol. Browser support is mature: Chrome 87+, Firefox 88+, Edge 87+ and Safari 16+ ([enabled for all Safari users since September 2024](https://caniuse.com/http3)).

**Where HTTP/3 actually wins, and where it loses:**

| Scenario                  | HTTP/3 vs HTTP/2     | Notes                                                                                       |
| ------------------------- | -------------------- | ------------------------------------------------------------------------------------------- |
| Lossy mobile / Wi-Fi      | Usually faster       | Stream-level loss recovery helps more as loss and RTT grow                                  |
| Stable broadband, small page | Comparable        | Handshake savings show up on first connection only                                          |
| Stable broadband, fast link (≥1 Gbps) | HTTP/3 can lose | "[QUIC is not Quick Enough over Fast Internet](https://dl.acm.org/doi/10.1145/3589334.3645323)" (WWW 2024): user-space ACK handling and missing UDP GRO support cap throughput |
| Repeated visits           | 0-RTT eliminates handshake | Application must enforce idempotency on 0-RTT requests                                |

> [!IMPORTANT]
> HTTP/3 is not always faster. On a clean fixed-line connection at >1 Gbps, user-space packet processing and missing UDP receive offload can leave QUIC trailing TCP. Enable HTTP/3 by default but keep TCP as a healthy fallback path.

### TLS 1.3 and 0-RTT

TLS 1.3 ([RFC 8446](https://datatracker.ietf.org/doc/html/rfc8446), August 2018) was redesigned with the explicit goal of cutting the handshake to a single round trip.

```mermaid
%% Diagram: TLS 1.2 vs TLS 1.3 vs 0-RTT handshake round trips
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant S as Server

    Note over C,S: TLS 1.2 — 2 RTT before encrypted data
    C->>S: ClientHello
    S->>C: ServerHello, Certificate, ServerKeyExchange, ServerHelloDone
    C->>S: ClientKeyExchange, ChangeCipherSpec, Finished
    S->>C: ChangeCipherSpec, Finished
    C->>S: encrypted application data

    Note over C,S: TLS 1.3 — 1 RTT before encrypted data
    C->>S: ClientHello + key_share
    S->>C: ServerHello + key_share + EncryptedExtensions + Certificate + Finished
    C->>S: Finished + encrypted application data

    Note over C,S: TLS 1.3 0-RTT — encrypted data on first flight (return visit)
    C->>S: ClientHello + early_data + encrypted application data
    S->>C: ServerHello + Finished + response
```

*TLS 1.2 vs TLS 1.3 vs 0-RTT handshakes — application data moves from 'after 2 RTT' to 'in the first flight' for resumed connections.*

The mechanism: TLS 1.2 negotiated cipher suites, exchanged certificates, and ran key exchange over two full round trips. TLS 1.3 strips the legacy ciphers, mandates ephemeral Diffie-Hellman, and fuses everything into one flight. The client sends `key_share` in `ClientHello`; the server can reply with the certificate, key, and `Finished` in the very next message; encrypted application data follows in the client's second flight.

**0-RTT resumption** lets a returning client send encrypted application data inside its first flight, using a pre-shared key from the previous session. Latency win: an entire round trip.

> [!WARNING]
> 0-RTT data is replayable. An attacker who captures the first flight can replay it; the server cannot distinguish the replay from the original. Use 0-RTT only for **idempotent** operations (`GET`, `HEAD`, `OPTIONS`); never for anything that mutates state. Cloudflare ships 0-RTT as an opt-in setting on every plan for this reason and accepts early data only for `GET`, `HEAD`, and `OPTIONS` at the edge ([0-RTT Connection Resumption docs](https://developers.cloudflare.com/speed/optimization/protocol/0-rtt-connection-resumption/), [Introducing 0-RTT](https://blog.cloudflare.com/introducing-0-rtt/)).

**Adoption**. TLS 1.3 is the default in modern browsers and CDNs, but not everywhere on the server side: F5 Labs' sweep of the top million sites found that about a quarter still did not support it ([State of PQC on the Web, 2025](https://www.f5.com/labs/articles/the-state-of-pqc-on-the-web)).

**Post-quantum is rolling in**. By the end of 2025, [over half of human-initiated TLS traffic on Cloudflare uses the X25519MLKEM768 hybrid key agreement](https://blog.cloudflare.com/pq-2025/) (classical X25519 + NIST ML-KEM-768). The hybrid scheme adds about 1.2 KB to the `ClientHello` but no extra round trip — there is no perf reason to delay enabling it on supported infrastructure.

### Connection layer trade-offs

| Lever                  | Buys                                              | Costs                                                                | Adoption                           |
| ---------------------- | ------------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------- |
| HTTPS DNS records       | Skip Alt-Svc upgrade; protocol hints in DNS       | Authoritative DNS must support; client implementations vary          | ~Cloudflare-default; rare elsewhere |
| HTTP/3 (QUIC over UDP) | No TCP HOL blocking; 0-RTT; connection migration  | UDP often blocked/throttled; loss at very high bandwidth             | 42% sites support / 21% requests    |
| TLS 1.3 1-RTT          | Half the TLS handshake time                       | Drops legacy ciphers; some old middleboxes break                     | About 75% of top-million sites      |
| TLS 1.3 0-RTT          | Zero handshake on return visits                   | Replay-vulnerable; idempotent requests only                          | Selectively enabled                 |
| Hybrid PQ (X25519MLKEM768) | Future-proofs against record-now-decrypt-later | About 1.2 KB more in `ClientHello`; no extra RTT                     | >50% of Cloudflare human traffic    |

## Edge network

CDNs started as static file caches. They are now the application perimeter — the place where caching, request termination, security policy, and increasingly business logic live. The single most useful mental shift is from "how do we make origin faster" to "how much can we keep from ever hitting origin".

### CDN architecture

A CDN reduces latency three ways: geographic proximity (PoP near the user), TLS termination at the edge (no transcontinental handshake), and cache absorption (most bytes never reach origin).

**Origin offload, not cache-hit ratio.** A 95% cache-hit ratio sounds excellent — until the missing 5% are 50 MB API responses and 95% of bytes are still leaving origin. Always measure offload **by bytes**:

\[ \text{Origin offload} = 1 - \frac{\text{bytes served by origin}}{\text{total bytes served}} \]

Targets vary by workload, but an 80%+ byte offload on a content site and 50%+ on a logged-in app are realistic.

```mermaid
%% Diagram: CDN edge cache decision flow with stale-while-revalidate
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    REQ(["Edge receives request"]) --> KEY["Build cache key<br/>(URL + Vary headers)"]
    KEY --> LOOK{"Object in<br/>edge cache?"}

    LOOK -->|HIT, fresh| SERVE_F["Serve from edge<br/>(5-20 ms)"]
    LOOK -->|HIT, stale + SWR| SERVE_S["Serve stale immediately"]
    SERVE_S --> BG["Background revalidate<br/>to origin"]
    BG --> STORE
    LOOK -->|MISS| ORIGIN["Fetch from origin<br/>(via VPC)"]

    ORIGIN --> CACHEABLE{"Cacheable?<br/>(Cache-Control,<br/>status, method)"}
    CACHEABLE -->|yes| STORE["Store + emit response"]
    CACHEABLE -->|no| BYPASS["Pass-through; no caching"]

    STORE --> SERVE_F
    BYPASS --> SERVE_F

    classDef hit fill:#dcfce7,stroke:#15803d,color:#0f172a
    classDef miss fill:#fef3c7,stroke:#b45309,color:#0f172a
    classDef bypass fill:#fee2e2,stroke:#b91c1c,color:#0f172a
    SERVE_F:::hit
    SERVE_S:::hit
    ORIGIN:::miss
    BYPASS:::bypass
```

*Edge cache decision flow — fresh hit serves immediately; stale + SWR serves stale and refreshes in the background; miss falls back to origin with a cacheability gate.*

The four cache states a CDN works through:

1. **Fresh hit** — object in cache, under `max-age`. Serve from PoP, ~5-20 ms.
2. **Stale hit + SWR** — object in cache, past `max-age`, within `stale-while-revalidate` window. Serve stale immediately; revalidate in background. Defined in [RFC 5861](https://datatracker.ietf.org/doc/html/rfc5861); see also [web.dev: stale-while-revalidate](https://web.dev/articles/stale-while-revalidate).
3. **Miss** — fetch from origin (ideally over private interconnect), apply `Cache-Control` rules, store and serve.
4. **Bypass** — `Cache-Control: private`, `no-store`, or non-cacheable status; pass through.

```javascript title="cdn-strategy.js"
const cdnStrategy = {
  static: {
    types: ["images", "fonts", "css", "js"],
    headers: { "Cache-Control": "public, max-age=31536000, immutable" },
  },
  dynamic: {
    types: ["api", "html"],
    headers: { "Cache-Control": "public, max-age=300, stale-while-revalidate=60" },
  },
  micro: {
    types: ["inventory", "pricing", "news"],
    headers: { "Cache-Control": "public, max-age=5, stale-while-revalidate=30" },
  },
}
```

`immutable` is the easy case: build artifacts get a content hash in the URL and are cached forever. The interesting cases are dynamic and micro: you trade a few seconds of staleness for orders-of-magnitude origin offload. Even a 5-second `max-age` on a hot product page collapses thousands of identical requests into one origin hit per PoP per 5 seconds.

### Edge computing

Cached objects only solve half the problem; the other half is the dynamic logic — auth checks, A/B variants, geo-personalization — that you used to round-trip to origin. Edge computing platforms run that logic at the PoP.

**Platform landscape:**

| Platform                | Runtime          | What to know |
| ----------------------- | ---------------- | ------------ |
| Cloudflare Workers      | V8 isolate       | "Shard and conquer" routing raised the warm-request rate for enterprise traffic [from 99.9% to 99.99%](https://blog.cloudflare.com/eliminating-cold-starts-2-shard-and-conquer/) |
| Vercel Edge runtime     | V8 isolate       | Vercel now recommends [migrating to Node.js](https://vercel.com/docs/functions/runtimes/edge) |
| Vercel Fluid Compute    | Node.js / Python | Warm instances are shared across concurrent requests |
| Netlify Edge Functions  | Deno             | Standard web APIs, TypeScript-native |
| Fastly Compute          | WebAssembly      | A fresh sandbox per request, [started in microseconds](https://www.fastly.com/products/edge-compute) |
| AWS Lambda@Edge         | Node.js / Python | Tied to CloudFront; container-style cold starts; deepest AWS integration |

V8 isolates keep cold starts small by sharing a single OS process across many tenants and reusing a pre-warmed JS context. The trade-off is the runtime: no persistent filesystem, restricted socket access, and hard memory and CPU caps (on Cloudflare Workers, [128 MB of memory and 10 ms of CPU per request on Free, 30 s by default on Paid](https://developers.cloudflare.com/workers/platform/limits/)). Lambda@Edge gives you a real Node/Python container — and pays for it in cold-start latency.

```mermaid
%% Diagram: Where to run code — edge worker, BFF in VPC, or origin
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    START(["New endpoint or piece of logic"]) --> Q1{"Fits the edge<br/>platform's memory<br/>and CPU limits?"}
    Q1 -->|no| ORIGIN["Origin service<br/>(no edge constraint)"]
    Q1 -->|yes| Q2{"Needs filesystem,<br/>raw TCP, or<br/>large native deps?"}
    Q2 -->|yes| ORIGIN
    Q2 -->|no| Q3{"Stateful with<br/>strong consistency?"}
    Q3 -->|yes| BFF["BFF in VPC<br/>near data store"]
    Q3 -->|no| Q4{"Needs low<br/>per-user latency<br/>worldwide?"}
    Q4 -->|yes| EDGE["Edge worker<br/>(V8 isolate / WASM)"]
    Q4 -->|no| BFF

    classDef edge fill:#bae6fd,stroke:#0369a1,color:#0f172a
    classDef bff fill:#e0e7ff,stroke:#4338ca,color:#0f172a
    classDef origin fill:#fde68a,stroke:#a16207,color:#0f172a
    EDGE:::edge
    BFF:::bff
    ORIGIN:::origin
```

*Where to run code — V8 isolates and WASM at the edge; BFFs near data; origin services for stateful workloads or anything that needs filesystem / TCP / native deps.*

**Useful at the edge:**

- Auth token validation (reject early; protect origin)
- Geo-routing (`cf-ipcountry`, `x-vercel-ip-country`)
- A/B variant assignment and cookie stamping
- Simple rate limiting (per-IP, per-token)
- HTML rewrites (header / footer / banners)

```javascript title="edge-worker.js" collapse={1-3}
addEventListener("fetch", (event) => {
  event.respondWith(handleRequest(event.request))
})

async function handleRequest(request) {
  const url = new URL(request.url)

  if (url.pathname === "/homepage") {
    const variant = getABTestVariant(request)
    const html = await renderPersonalized(request, variant)
    return new Response(html, {
      headers: {
        "content-type": "text/html",
        "cache-control": "private, max-age=300", // per-variant: keep out of shared caches
        "x-variant": variant,
      },
    })
  }

  const country = request.headers.get("cf-ipcountry")
  return new Response(await getLocalizedContent(country), {
    headers: { "content-type": "text/html", "cache-control": "private, max-age=600" },
  })
}
```

> [!CAUTION]
> Edge runtimes are a different platform, not "Node.js with a CDN in front". Anything that depends on a persistent filesystem, arbitrary sockets, native modules, or `eval` belongs in a regular origin service or a [BFF](#backend-for-frontend-bff). Plan the boundary before you start porting routes.

### 103 Early Hints and resource hints

Most HTML responses spend most of their TTFB inside the origin "thinking" — querying a database, rendering React, calling downstream services. The browser sits idle during that window because it does not yet know which subresources to fetch. Two complementary mechanisms close that gap.

**[103 Early Hints](https://datatracker.ietf.org/doc/html/rfc8297) (RFC 8297)** lets the server (or the CDN, on its behalf) return an interim response that carries `Link` headers — usually `preload` and `preconnect` — before the final 200 is ready. The browser starts opening connections and pulling critical assets in parallel with the origin's render time. Browsers act on it only over HTTP/2 and HTTP/3: HTTP/1.1 permits 1xx responses, but older clients and intermediaries can mishandle them ([MDN: 103 Early Hints](https://developer.mozilla.org/docs/Web/HTTP/Reference/Status/103)).

```mermaid
%% Diagram: 103 Early Hints overlap server think-time with browser preload
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant B as Browser
    participant E as CDN edge
    participant O as Origin
    participant S as Asset host

    Note over B,S: Without Early Hints — browser idles during origin think-time
    B->>E: GET /page (HTML)
    E->>O: forward
    Note right of O: ~300 ms render
    O-->>E: 200 OK + HTML
    E-->>B: 200 OK + HTML
    B->>S: GET /critical.css (after HTML parse)
    S-->>B: 200 OK

    Note over B,S: With 103 Early Hints — preload runs in parallel with render
    B->>E: GET /page (HTML)
    E-->>B: 103 + Link preload critical.css
    par Browser preloads
        B->>S: GET /critical.css
        S-->>B: 200 OK
    and Origin still rendering
        E->>O: forward
        O-->>E: 200 OK + HTML
        E-->>B: 200 OK + HTML
    end
```

*103 Early Hints — the CDN emits an interim response carrying preload Link headers while the origin keeps rendering, so the browser fetches critical CSS/JS in parallel with origin think-time.*

Cloudflare runs the most pragmatic deployment: the edge sniffs `Link: rel=preload` / `rel=preconnect` headers from cached origin responses and replays them as 103 hints on subsequent requests, so origins that cannot emit 1xx themselves still benefit ([Cloudflare: Early Hints](https://blog.cloudflare.com/early-hints/) reported more than 30% LCP improvement in its early WebPageTest runs). Browser support: Chrome 103+, Edge 103+, and Firefox 120+ (`preload` from Firefox 123). Safari 17+ honors only `preconnect` hints ([DebugBear: 103 Early Hints](https://www.debugbear.com/blog/103-early-hints)).

**Resource hints in the HTML response** cover what 103 cannot — they are markup the page can carry without server cooperation:

| Hint                         | What it does                                                          | Use when                                                  |
| ---------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------- |
| `<link rel="dns-prefetch">`  | Resolve a hostname only                                               | Cross-origin asset hosts you may use later                |
| `<link rel="preconnect">`    | DNS + TCP/QUIC + TLS handshake                                        | Critical third-party origins (fonts, analytics, image CDN)|
| `<link rel="preload">`       | Fetch and cache a specific subresource at high priority               | Above-the-fold CSS, hero image, primary font             |
| `<link rel="modulepreload">` | Preload an ES module and its declared static dependencies            | Critical entry-point modules in an ESM-shipped app        |
| `<link rel="prefetch">`      | Low-priority fetch for a future navigation                            | Likely next pages (e.g., article in a list)              |

The [MDN resource hints reference](https://developer.mozilla.org/docs/Web/HTML/Attributes/rel) is the canonical list. Treat hints as performance hypotheses, not configuration: a `preload` for a font that the browser would have discovered 50 ms later is harmless; a `preload` for the wrong file pays full bandwidth cost without a win, and over-using `preconnect` can exhaust the per-origin connection budget on mobile networks. Validate with WebPageTest's "no-cache" filmstrip before shipping.

> [!TIP]
> Pair 103 Early Hints with `preload` for **render-blocking** subresources (critical CSS, fonts, hero LCP image) and `preconnect` for cross-origin handshakes. Hint only the things on the critical path — the browser already discovers same-origin scripts and stylesheets quickly once the HTML starts streaming.

## Payload optimization

Bytes you didn't send are the cheapest bytes. Compression sits between the application and the wire and is one of the highest-leverage configuration changes in the stack.

### Compression strategy

Three algorithms matter today:

- **Gzip** (1992, [RFC 1952](https://datatracker.ietf.org/doc/html/rfc1952)) — universal floor.
- **Brotli** (2015, [RFC 7932](https://datatracker.ietf.org/doc/html/rfc7932)) — Google-designed for web payloads, ships with a static dictionary of common web tokens.
- **Zstandard** (2016, [RFC 8878](https://datatracker.ietf.org/doc/html/rfc8878)) — Facebook-designed, prioritizes speed at gzip-class ratios.

The right choice depends on whether the bytes are pre-compressed once at build time or compressed on the fly per request:

| Algorithm     | Static (build-time) | Dynamic (per request) | Browser support (early 2027, caniuse)                       | When to reach for it                                  |
| ------------- | ------------------- | --------------------- | ----------------------------------------------------------------- | ----------------------------------------------------- |
| **Gzip**       | Level 6-9          | Level 6               | Universal                                                         | Universal fallback                                    |
| **Brotli**     | Level 11           | Level 4-5             | [~97%](https://caniuse.com/brotli)                                | Default for static text; dynamic when CPU allows      |
| **Zstandard**  | Level 19           | Level 3-12            | [~84%](https://caniuse.com/zstd)                                  | Dynamic content where Brotli's encoder is too slow    |

Brotli typically produces 15-25% smaller output than gzip for HTML/CSS/JS ([benchmarks](https://paulcalvano.com/2024-03-19-choosing-between-gzip-brotli-and-zstandard-compression/)); Zstandard matches gzip on ratio while compressing meaningfully faster. **Brotli level 11 is for pre-compression only** — its encoder is far too CPU-heavy for the request path. For dynamic responses, Brotli 4-5 (or Zstandard) tends to be the right balance.

**Wire reality** ([HTTP Archive Web Almanac 2025 — CDN](https://almanac.httparchive.org/en/2025/cdn)):

- **CDN-served compressed requests**: Brotli 46%, gzip 42%, Zstandard 12% (Zstandard quadrupled in one year).
- **Origin-served compressed requests**: gzip 61%, Brotli 39%, Zstandard rounding error.

Origins lag the edge by years. The fastest one-line win in many stacks is enabling `brotli_static on` and shipping pre-compressed `.br` artifacts:

```nginx title="nginx.conf"
http {
    # brotli_* needs the ngx_brotli module; text/html is always compressed, so it is not listed
    brotli on;
    brotli_static on;            # serve pre-compressed .br files when present
    brotli_comp_level 5;         # dynamic responses only
    brotli_types
        application/javascript
        application/json
        text/css
        image/svg+xml;

    gzip on;
    gzip_static on;
    gzip_vary on;
    gzip_types
        application/javascript
        application/json
        text/css;
}
```

> [!TIP]
> Pre-compress at build time and let the server pick. `gzip_static on` + `brotli_static on` mean Nginx will serve `app.js.br` to a Brotli-capable client, `app.js.gz` to a gzip-only client, and the raw `app.js` if neither is acceptable — without re-encoding on the request path.

Safari is the awkward case for Zstandard: support [arrived in Safari 26.3](https://webkit.org/blog/17798/webkit-features-for-safari-26-3/), and on macOS it also needs Tahoe 26.3 or later. Older versions do not advertise `zstd` in `Accept-Encoding`, so a server that negotiates properly falls back to Brotli or gzip on its own.

### Compression dictionaries

The next compression lever is **shared dictionaries**: instead of compressing each response from a cold dictionary, the server compresses against a previously-fetched response (typically a prior version of the same JS bundle). [Compression Dictionary Transport](https://www.rfc-editor.org/rfc/rfc9842.html) (RFC 9842, September 2025) negotiates this with two new content encodings — `dcb` (Brotli with a dictionary) and `dcz` (Zstandard with a dictionary) — and three headers: `Use-As-Dictionary` (server advertises a resource as a dictionary), `Available-Dictionary` (client sends the SHA-256 of a dictionary it already has), and `Dictionary-ID` (client echoes the server-assigned `id` of that dictionary).

The wins are dramatic for **frequent small updates**: a delta between two builds of a large JS bundle compresses to a few percent of the full size. In the Chrome team's example, Angular 1.8.3 compressed against 1.7.9 came out just over 4 KiB, a compression ratio of nearly 98% ([Chrome for Developers: Shared dictionary compression](https://developer.chrome.com/blog/shared-dictionary-compression)).

Browser support: Chrome 130+, Edge 130+ and [Firefox 161+](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/161); not Safari.

Cloudflare offers a [beta passthrough mode on all plans](https://developers.cloudflare.com/speed/optimization/content/shared-dictionaries/): the origin manages the dictionaries and the edge caches and serves the dictionary-encoded responses.

> [!NOTE]
> Dictionary scope is **same-origin only** — that is the BREACH/CRIME mitigation. Treat it as an optimization for your own asset bundles, not as a way to share dictionaries across third parties.

## Origin infrastructure

Once a request escapes the CDN, the origin's job is to answer in <100 ms p50. That budget breaks down into TLS termination (negligible if reused), routing (load balancer), business logic (app tier), and data access (caches, then DB).

### Load balancing

The choice of algorithm is a function of how stateful your traffic is and how homogeneous your fleet is.

**Static algorithms** (no per-server state):

- **Round robin** — homogeneous fleet, stateless workloads. Simple, fair, oblivious to actual load.
- **Weighted round robin** — heterogeneous instance types; assign weight in proportion to capacity.

**Dynamic algorithms** (look at server state):

- **Least connections** — best for long-lived connections (WebSocket, streaming, long polling). A round-robin LB will pile new connections on already-saturated servers.
- **Least response time** — favors fast-responding nodes; useful when backend variance is high (e.g., heterogeneous DB shards behind a thin app tier).

**Session persistence** (for stateful apps):

- **Source-IP hash** — cheap, but breaks behind NAT or corporate proxies (whole offices appear as one IP).
- **Cookie-based** — LB stamps a cookie, routes by cookie. Resilient to client-IP changes; preferred for sticky sessions.

> [!WARNING]
> Session persistence is a leak abstraction. Every server that holds session state is a single point of failure for those users. Prefer stateless app tiers + a shared session store (Redis) so the LB can route freely.

### In-memory caching

A Redis or Memcached layer lets you serve repeated reads from RAM instead of re-running a query plan against the database. The latency math is brutal in your favor: in the classic [Latency Numbers Every Programmer Should Know](https://gist.github.com/jboner/2841832) table, a main-memory reference is about 100 ns and a random 4 KB SSD read about 150 µs, some 1,500 times slower. A query that has to do many such reads is in milliseconds.

| Aspect          | Memcached                          | Redis                                       |
| --------------- | ---------------------------------- | ------------------------------------------- |
| **Data model**  | Key → opaque blob                  | Strings, hashes, lists, sets, sorted sets, streams |
| **Threading**   | Multi-threaded                     | Single-threaded core (+ I/O threads in Redis 6+, optional cluster) |
| **Persistence** | None (volatile)                    | RDB snapshots, AOF logging                  |
| **Replication** | None built-in                      | Primary-replica, Redis Cluster              |
| **Use case**    | Pure cache; max throughput         | Cache + data structures + pub/sub + streams |

Reach for Memcached for the simplest case: opaque blobs, ephemeral, throughput-bound. Reach for Redis when you need the data structures (rate limiting via `INCR` + `EXPIRE`, leaderboards via sorted sets, token buckets, queues) or when you need persistence and replication.

```javascript title="cache-helper.js"
async function getCached(key, fetchFn, ttlSeconds = 3600) {
  try {
    const cached = await redis.get(key)
    if (cached) return JSON.parse(cached)
  } catch {
    // cache unavailable: fall through to the origin call
  }

  const data = await fetchFn()
  try {
    await redis.setex(key, ttlSeconds, JSON.stringify(data))
  } catch {}
  return data
}
```

> [!IMPORTANT]
> The cache must never become a hard dependency for correctness. The `catch` blocks above degrade gracefully to the origin call when Redis is unavailable. Treat the cache as a performance optimization, not a database.

### Database optimization

Under the cache layer, three classic levers move the needle:

- **Stop using `SELECT *`.** Wide row reads waste I/O, network, and parser time. Project only the columns you need; index-only scans become possible.
- **`EXPLAIN ANALYZE` every hot query** before declaring it done. The plan's row estimate against the actual row count is the fastest way to spot a missing index, a stale statistic, or a join order bug.
- **Index for `WHERE`, `JOIN`, and `ORDER BY` predicates.** Each new index slows writes — partial indexes (`WHERE status = 'active'`) and covering indexes (include the projected columns) often beat broad indexes.

**Read replicas** scale read throughput at the cost of replication lag. Routing read traffic to replicas is fine when the application can tolerate "eventually consistent" reads (product detail pages, search results); use the primary for read-after-write paths (just-saved cart, just-edited profile).

**Connection pooling** is non-negotiable at any scale: a new Postgres connection pays for TCP, TLS, authentication and a freshly forked backend process, and thousands of open ones eat memory even while idle. Pool with [PgBouncer](https://www.pgbouncer.org/) (transaction-mode for OLTP) or [ProxySQL](https://proxysql.com/) for MySQL.

### Caching tiers

Putting it together, a request that misses the browser cache might still serve from any of half a dozen tiers before reaching the database:

```mermaid
%% Diagram: Multi-tier caching hierarchy from browser to database
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph CLIENT["Client (browser)"]
        direction TB
        MEM["Memory cache<br/>~0 ms"]
        DISK["HTTP disk<br/>~1-5 ms"]
        SW["Service Worker<br/>+ IndexedDB"]
        MEM --> DISK --> SW
    end

    subgraph EDGE["Edge (CDN)"]
        direction TB
        POP["CDN PoP<br/>5-20 ms"]
        EFN["Edge KV / cache API<br/>1-5 ms (in-PoP)"]
        POP --> EFN
    end

    subgraph ORIGIN["Origin"]
        direction TB
        REVERSE["Reverse proxy<br/>(Varnish / nginx)<br/>1-5 ms"]
        REDIS["Redis / Memcached<br/>0.1-1 ms"]
        DB[("Database<br/>1-100 ms")]
        REVERSE --> REDIS --> DB
    end

    SW --> POP
    EFN --> REVERSE

    classDef fast fill:#dcfce7,stroke:#15803d,color:#0f172a
    classDef warm fill:#fef3c7,stroke:#b45309,color:#0f172a
    classDef cold fill:#fee2e2,stroke:#b91c1c,color:#0f172a
    MEM:::fast
    DISK:::fast
    SW:::fast
    POP:::warm
    EFN:::warm
    REVERSE:::warm
    REDIS:::warm
    DB:::cold
```

*Caching tiers — browser memory, HTTP disk, Service Worker / IndexedDB, CDN PoP, edge KV, reverse proxy, Redis / Memcached, then database. Latency widens by 10-1000× per layer descended.*

The number on each tier is a rough read latency once warm, not a benchmark. Each descent is roughly an order of magnitude slower, which is why the engineering question is rarely "should we cache this" and usually "at which tier".

For a deeper treatment of cache invalidation strategies (LRU vs LFU, write-through vs write-back, stampede control), see the [caching fundamentals article](../../system-design/fundamentals/caching-strategies-and-failure-modes.md).

## Application architecture levers

Two patterns sit at the boundary between infrastructure and application code and matter enough to mention here: BFFs and private VPC routing.

### Backend for Frontend (BFF)

In a microservices system, a single page often needs data from 5-10 services. Letting the browser make all of those calls produces three failures:

1. **Waterfall latency** — calls often depend on each other; serialized request chains compound RTT.
2. **Over-fetching** — every service returns its full response model; the browser discards most of it.
3. **Partial-failure handling** — every call can fail independently; the UI has to reason about a combinatorial state space.

A BFF is a thin server-side aggregator owned by the same team as the frontend. It runs colocated with the services it calls (same VPC, ideally same region), composes responses, and returns one optimized payload. See the [API gateway patterns article](../../system-design/fundamentals/api-gateway-patterns.md) for where BFFs fit alongside gateways and meshes.

```javascript title="product-page-bff.js"
class ProductPageBFF {
  async getPageData(productId, userId) {
    const [product, reviews, inventory, recommendations] = await Promise.all([
      this.productService.getProduct(productId),
      this.reviewService.getReviews(productId),
      this.inventoryService.getStock(productId),
      this.recommendationService.getRecommendations(productId, userId),
    ])
    return {
      product: shape(product),
      reviews: shape(reviews),
      availability: shape(inventory),
      recommendations: shape(recommendations),
    }
  }
}
```

Illustrative BFF wins on a many-service page: 60-80% fewer browser-initiated requests, 30-50% smaller payload over the wire (because the BFF only returns the fields the page uses), and noticeably better cache hit rates on the aggregated response. Exact numbers depend heavily on how chatty the underlying services are.

### Private VPC routing for server-side fetches

A server-side fetch from a Next.js / Remix / Astro server to your own API has two paths:

1. **Public path** — `https://api.example.com` resolves to the CDN, traverses the public internet, terminates TLS at the edge, and reaches origin. Round trip: often 100 ms or more, plus billable egress.
2. **Private path** — `https://api.internal.example.com` resolves to a VPC-internal address; both endpoints are in the same VPC. Round trip: a few milliseconds, no public egress.

Use the public path for client-side fetches (browsers can't see your VPC); use the private path for server-rendered pages.

```javascript title="api-client.js"
class ApiClient {
  constructor() {
    this.publicUrl = process.env.NEXT_PUBLIC_API_URL
    this.privateUrl = process.env.API_URL_PRIVATE
  }

  clientFetch(path, init) {
    return fetch(`${this.publicUrl}${path}`, init)
  }

  serverFetch(path, init) {
    return fetch(`${this.privateUrl}${path}`, {
      ...init,
      headers: { "X-Internal-Request": "true", ...init?.headers },
    })
  }
}
```

The win can be large for SSR pages that make several calls, but it is only available if both the renderer and the API live inside the same network boundary.

How much JavaScript the edge and origin have to ship in the first place is a rendering decision; see [rendering strategies](rendering-strategies.md).

## Multi-layer client caching

Three browser-side tiers extend the multi-layer model into the user's device:

- **HTTP cache** — controlled by `Cache-Control`. Free, default, lives across tabs and sessions.
- **Service Worker cache** — programmatic. Lets you intercept requests, choose strategies (cache-first for assets, network-first for API, stale-while-revalidate for everything else), and ship offline experiences.
- **IndexedDB** — for structured data larger than `localStorage`'s [5 MiB per-origin cap](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria) (the [storage estimate](https://developer.mozilla.org/docs/Web/API/StorageManager/estimate) varies by browser and origin storage pressure).

```javascript title="service-worker.js" collapse={1-4}
import { registerRoute } from "workbox-routing"
import { CacheFirst, NetworkFirst, StaleWhileRevalidate } from "workbox-strategies"
import { ExpirationPlugin } from "workbox-expiration"

registerRoute(
  ({ request }) => request.destination === "image" || request.destination === "font",
  new CacheFirst({
    cacheName: "static-assets",
    plugins: [new ExpirationPlugin({ maxEntries: 100, maxAgeSeconds: 30 * 24 * 60 * 60 })],
  }),
)

registerRoute(
  ({ request }) => request.destination === "script" || request.destination === "style",
  new StaleWhileRevalidate({ cacheName: "bundles" }),
)

registerRoute(
  ({ url }) => url.pathname.startsWith("/api/"),
  new NetworkFirst({
    cacheName: "api-cache",
    networkTimeoutSeconds: 3,
    plugins: [new ExpirationPlugin({ maxEntries: 50, maxAgeSeconds: 5 * 60 })],
  }),
)
```

> [!CAUTION]
> Service Workers are sticky. A bad service worker can pin a broken version of your site for users until they manually clear storage. Always ship a kill-switch route and version your caches.

## Measuring the stack

Tuning without measurement is guesswork. Two sources of truth, paired:

- **Real User Monitoring (RUM)** — what actual users experienced. Use [`PerformanceObserver`](https://developer.mozilla.org/docs/Web/API/PerformanceObserver) for [LCP](https://web.dev/articles/lcp), [INP](https://web.dev/articles/inp), [CLS](https://web.dev/articles/cls), [TTFB](https://web.dev/articles/ttfb). Report the 75th percentile, the bar Core Web Vitals is graded against.
- **Lab synthetics** — [Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci) on every PR, run from a known device profile and network throttling. Catches regressions before they ship.

```javascript title="rum-monitor.js" collapse={1-14, 46-56}
class RumBudgetMonitor {
  constructor() {
    this.budgets = { lcp: 2500, fcp: 1800, inp: 200, cls: 0.1, ttfb: 600 }
    this.violations = []
    this.init()
  }

  init() {
    if (!("PerformanceObserver" in window)) return

    new PerformanceObserver((list) => {
      const last = list.getEntries().at(-1)
      if (last && last.startTime > this.budgets.lcp) {
        this.record("LCP", last.startTime, this.budgets.lcp)
      }
    }).observe({ type: "largest-contentful-paint", buffered: true })

    // Approximations of INP and CLS; web-vitals implements the exact definitions
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (e.interactionId && e.duration > this.budgets.inp) this.record("INP", e.duration, this.budgets.inp)
      }
    }).observe({ type: "event", durationThreshold: 40, buffered: true })

    let cls = 0
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) cls += entry.value
      }
      if (cls > this.budgets.cls) this.record("CLS", cls, this.budgets.cls)
    }).observe({ type: "layout-shift", buffered: true })
  }

  record(metric, actual, budget) {
    const violation = { metric, actual, budget, ts: Date.now(), url: location.href }
    this.violations.push(violation)
    this.send(violation)
  }
}
```

For end-to-end RUM, the `web-vitals` library handles the metric definitions and edge cases for you; see [client-side performance monitoring](../../platform-engineering/observability/performance-monitoring-client.md).

```yaml title=".github/workflows/performance.yml"
name: Performance Audit
on: [pull_request, push]

jobs:
  lighthouse:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run Lighthouse CI
        uses: treosh/lighthouse-ci-action@v12
        with:
          configPath: ./lighthouserc.json
          uploadArtifacts: true
```

```javascript title=".size-limit.js"
module.exports = [
  { name: "Main Bundle", path: "dist/main.js", limit: "150 KB", gzip: true },
  { name: "CSS Bundle", path: "dist/styles.css", limit: "50 KB", gzip: true },
]
```

A bundle-size budget enforced in CI is the cheapest way to keep the JS work in [the JavaScript optimization article](web-performance-javascript-optimization.md) from regressing.

## Implementation checklist

### Connection layer

- [ ] Publish HTTPS DNS records with `alpn="h3,h2"` and IP hints.
- [ ] Enable HTTP/3 on CDN and origin; keep TCP fallback healthy.
- [ ] Negotiate TLS 1.3 by default; enable hybrid post-quantum (X25519MLKEM768) where supported.
- [ ] Allow 0-RTT for idempotent endpoints only; verify replay handling.

### Edge network

- [ ] Set `Cache-Control` deliberately per route (`immutable` for hashed assets, `s-maxage` + `stale-while-revalidate` for HTML/API).
- [ ] Track origin offload **by bytes** in CDN dashboards, not just hit ratio.
- [ ] Move latency-sensitive logic (auth, geo, A/B, simple rewrites) to edge functions.
- [ ] Document the edge runtime constraint set so teams don't ship code that won't run there.
- [ ] Emit (or let the CDN replay) `103 Early Hints` with `preload`/`preconnect` for above-the-fold assets.
- [ ] Audit `<link rel="preload|preconnect|modulepreload">` markup against the actual critical path; remove unused hints.

### Compression

- [ ] Pre-compress static assets with Brotli 11 at build time.
- [ ] Configure dynamic compression at Brotli 4-5 (or Zstandard 3-12 where supported).
- [ ] Verify `Content-Encoding: br` (or `zstd`) in production responses.
- [ ] Confirm Safari fallback to Brotli when serving Zstandard.
- [ ] Evaluate Compression Dictionary Transport for large frequently-updated bundles (Chrome, Edge, Firefox 161+; not Safari).

### Origin infrastructure

- [ ] Match LB algorithm to traffic shape (least-conns for long-lived; weighted RR for heterogeneous).
- [ ] Front databases with Redis/Memcached for hot reads; degrade gracefully on cache miss.
- [ ] Use connection pooling (PgBouncer / ProxySQL); never open a new DB connection per request.
- [ ] Route SSR fetches over the private VPC; reserve the public path for browser clients.

### Measurement

- [ ] RUM with `PerformanceObserver` or `web-vitals`, sampled at p75.
- [ ] Lighthouse CI on every PR with throttled profiles.
- [ ] Bundle-size budgets enforced in CI.
- [ ] Server-Timing headers emitted by the BFF / origin so RUM can attribute TTFB to the right tier.

## Appendix

### Terminology

- **TTFB (Time to First Byte)** — interval from request initiation to the first byte of the response.
- **RTT (Round-Trip Time)** — time for a packet to travel to a destination and back.
- **PoP (Point of Presence)** — CDN edge location.
- **QUIC** — UDP-based transport ([RFC 9000](https://datatracker.ietf.org/doc/html/rfc9000)) underlying HTTP/3.
- **HOL blocking** — head-of-line blocking; one slow/lost packet stalls all subsequent ones in the same logical stream.
- **0-RTT** — TLS 1.3 resumption mode that lets a client send encrypted data in its first flight.
- **BFF** — Backend for Frontend; thin server-side aggregator dedicated to one frontend.
- **VPC** — Virtual Private Cloud; isolated cloud network with private addressing.
- **SVCB / HTTPS RR** — DNS resource records ([RFC 9460](https://datatracker.ietf.org/doc/html/rfc9460)) that ship protocol negotiation hints in the DNS response.

### Series navigation

- [Web Performance: Overview and Playbook](web-performance-overview.md) — the parent
- **You are here:** Infrastructure
- [JavaScript Optimization](web-performance-javascript-optimization.md)
- [CSS & Typography](web-performance-css-typography.md)
- [Image Optimization](image-delivery-and-optimization.md)

### References

**Specifications**

- [RFC 9460 — SVCB and HTTPS RRs](https://datatracker.ietf.org/doc/html/rfc9460) (Nov 2023)
- [RFC 9114 — HTTP/3](https://datatracker.ietf.org/doc/html/rfc9114) (Jun 2022)
- [RFC 9000 — QUIC](https://datatracker.ietf.org/doc/html/rfc9000) (May 2021)
- [RFC 8446 — TLS 1.3](https://datatracker.ietf.org/doc/html/rfc8446) (Aug 2018)
- [RFC 5861 — `stale-while-revalidate` and `stale-if-error`](https://datatracker.ietf.org/doc/html/rfc5861)
- [RFC 7932 — Brotli](https://datatracker.ietf.org/doc/html/rfc7932)
- [RFC 8878 — Zstandard](https://datatracker.ietf.org/doc/html/rfc8878)
- [RFC 9111 — HTTP caching](https://datatracker.ietf.org/doc/html/rfc9111)
- [RFC 8297 — 103 Early Hints](https://datatracker.ietf.org/doc/html/rfc8297)
- [RFC 9842 — Compression Dictionary Transport](https://www.rfc-editor.org/rfc/rfc9842.html) (Sep 2025)

**Official documentation**

- [HTTP/3 Explained](https://http3-explained.haxx.se/) — Daniel Stenberg
- [Cloudflare Workers](https://developers.cloudflare.com/workers/)
- [Vercel Edge Functions](https://vercel.com/docs/functions/runtimes/edge)
- [Astro Islands](https://docs.astro.build/en/concepts/islands/)
- [Qwik resumability](https://qwik.dev/docs/concepts/resumable/)
- [Redis docs](https://redis.io/docs/)
- [Workbox](https://developer.chrome.com/docs/workbox)
- [MDN: 103 Early Hints](https://developer.mozilla.org/docs/Web/HTTP/Reference/Status/103)
- [MDN: Resource hints (`rel` attribute)](https://developer.mozilla.org/docs/Web/HTML/Attributes/rel)
- [Chrome for Developers: Shared dictionary compression](https://developer.chrome.com/blog/shared-dictionary-compression)

**Primary-source maintainer content**

- [Cloudflare: Eliminating cold starts (Shard and Conquer)](https://blog.cloudflare.com/eliminating-cold-starts-2-shard-and-conquer/)
- [Cloudflare: Speeding up HTTPS and HTTP/3 negotiation with DNS](https://blog.cloudflare.com/speeding-up-https-and-http-3-negotiation-with-dns/)
- [Cloudflare: Introducing 0-RTT](https://blog.cloudflare.com/introducing-0-rtt/)
- [Cloudflare: State of the post-quantum Internet 2025](https://blog.cloudflare.com/pq-2025/)
- [Cloudflare 2025 Year in Review](https://blog.cloudflare.com/radar-2025-year-in-review/)
- [Cloudflare: Early Hints](https://blog.cloudflare.com/early-hints/)
- [Cloudflare: Shared Dictionaries](https://blog.cloudflare.com/shared-dictionaries/)

**Industry references and benchmarks**

- [HTTP Archive Web Almanac 2025 — CDN](https://almanac.httparchive.org/en/2025/cdn)
- [F5 Labs: State of PQC on the Web (2025)](https://www.f5.com/labs/articles/the-state-of-pqc-on-the-web)
- [Paul Calvano: Choosing between gzip, Brotli and Zstandard](https://paulcalvano.com/2024-03-19-choosing-between-gzip-brotli-and-zstandard-compression/)
- [QUIC is not Quick Enough over Fast Internet (WWW 2024)](https://dl.acm.org/doi/10.1145/3589334.3645323)
- [A First Look at SVCB and HTTPS DNS Resource Records in the Wild (WTMC 2023)](https://arxiv.org/abs/2309.10344)
- [Latency Numbers Every Programmer Should Know](https://gist.github.com/jboner/2841832)
- [Can I Use: HTTP/3](https://caniuse.com/http3)
- [Can I Use: Brotli](https://caniuse.com/brotli)
- [Can I Use: Zstandard](https://caniuse.com/zstd)
