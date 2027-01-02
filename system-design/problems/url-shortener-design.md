---
title: "Design a URL Shortener: IDs, Storage, and Scale"
description: "Staff-level system design for a URL shortener — ID generation, multi-tier caching for sub-50 ms redirects, sharding, async analytics with ClickHouse, abuse prevention, and the failure modes that actually hit production."
date: 2026-05-24
lastVerified: 2027-01-02
tags: ["system-design", "distributed-systems", "reliability-engineering", "interview-prep"]
---
# Design a URL Shortener: IDs, Storage, and Scale

A URL shortener looks like a one-line problem — store a `code → URL` row, return a redirect — but the constraints that matter are the ones that surface only at scale: collision-free IDs across many writers, single-digit-millisecond redirects across the planet, hot-key behavior on viral links, and an analytics path that never blocks the redirect. This article walks the design end-to-end at roughly Bitly's order of magnitude (6 billion clicks a month, as reported in 2014)[^bitly-scale], with each major decision tied to its underlying constraint and trade-off.

```mermaid
%% Diagram: High-level architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Clients"]
        direction TB
        WEB["Web App"]
        API_CLIENT["API Clients"]
        MOBILE["Mobile Apps"]
    end

    subgraph Edge["Edge Layer"]
        direction TB
        CDN["CDN Edge Cache<br/>(CloudFront/Fastly)"]
        LB["Load Balancer"]
    end

    subgraph Core["Core Services"]
        direction TB
        SHORTEN["Shortening Service"]
        REDIRECT["Redirect Service"]
        KGS["Key Generation<br/>Service"]
        ANALYTICS["Analytics Collector"]
    end

    subgraph Storage["Storage Layer"]
        direction TB
        REDIS["Redis Cluster<br/>(Hot URLs, Rate Limits)"]
        DB[(Primary DB<br/>URL Mappings)]
        CLICKHOUSE[(ClickHouse<br/>Analytics)]
    end

    subgraph Security["Security Layer"]
        direction TB
        SCANNER["URL Scanner<br/>(Malware/Phishing)"]
        RATELIMIT["Rate Limiter"]
    end

    WEB & API_CLIENT & MOBILE --> CDN
    CDN -->|Cache Miss| LB
    LB --> SHORTEN & REDIRECT
    SHORTEN --> KGS
    SHORTEN --> SCANNER
    SHORTEN --> RATELIMIT
    SHORTEN --> REDIS & DB
    REDIRECT --> REDIS
    REDIRECT -->|Cache Miss| DB
    REDIRECT --> ANALYTICS
    ANALYTICS --> CLICKHOUSE
    KGS --> DB
```

*High-level architecture: CDN absorbs cached redirects, the redirect path stays free of analytics work, and a separate shortening path handles writes and security scanning.*

## Mental model

Hold three ideas in mind for the rest of the article:

1. **Read path and write path are different services with different SLOs.** The redirect path is single-digit-millisecond and absorbs the entire fan-out of viral traffic. The shortening path runs writes, validation, and malware scanning, and is happy with hundreds of milliseconds.
2. **The short code is the only thing that matters in the hot path.** Once you've decided how it's generated, every other choice (storage layout, caching tier, sharding key) follows from that one.
3. **Analytics can never block redirects.** Anything you want to count goes onto a queue, period. Counters in the primary store are a footgun (more on Cassandra `COUNTER` below).

The core decisions, in one table:

| Decision               | Choice                                  | Why                                                                                                  |
| ---------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| ID generation          | KGS for random codes + Snowflake fallback | Pre-allocated codes guarantee zero collisions; Snowflake handles batch / programmatic writes |
| Encoding               | Base62 (`0-9 A-Z a-z`)                  | URL-safe, compact, no `+`/`/` to escape                                                              |
| Primary store          | Wide-column KV (Cassandra / ScyllaDB / DynamoDB) | Partition-key lookups are O(1); read-heavy 100:1 fits the model                          |
| Cache tier             | CDN edge → Redis cluster → primary store | CDN absorbs viral spikes; Redis catches everything else                                              |
| Redirect status        | `302 Found` with `Cache-Control: public, max-age=0, s-maxage=60` | `302` is not heuristically cacheable; `s-maxage` lets the CDN absorb spikes while browsers keep asking, so the edge sees every click[^rfc9111-302] |
| Analytics              | Fire-and-forget → Kafka → ClickHouse    | Decouples redirect SLO from analytics throughput                                                     |
| Sharding               | Consistent hashing on `short_code`      | Minimal data movement during cluster changes                                                         |

Trade-offs you are explicitly accepting:

- `302` sends more requests to your edge than a browser-cached `301` would, in exchange for seeing every click and being able to change the destination.
- Caching at the edge means the redirect service only sees cache misses, so click analytics has to come from the CDN's access logs, not from application code alone.
- A pre-generated key service (KGS) costs storage and operational attention, in exchange for zero collisions.
- Async analytics means dashboards lag by 1–5 seconds.
- A bloom filter in front of the primary store stops most cache-penetration traffic (lookups for codes that do not exist), at the cost of a small fixed memory footprint and a tunable false-positive rate (see [Redirect path](#redirect-path)).

## Requirements

### Functional

| Requirement         | Priority | Notes                                                              |
| ------------------- | -------- | ------------------------------------------------------------------ |
| Shorten long URLs   | Core     | Generate a unique short code for any well-formed URL               |
| Redirect short URLs | Core     | Return `302` with destination in `Location`                        |
| Custom short codes  | Core     | User-specified aliases (e.g. `suj.ee/launch-2026`)                 |
| Link expiration     | Core     | TTL-based or click-limit                                           |
| Click analytics     | Core     | Count, geo, device, referrer                                       |
| Link management     | Extended | Edit destination, disable links                                    |
| Bulk shortening     | Extended | Batch API with job tracking                                        |
| QR code generation  | Extended | On-demand QR for any short URL                                     |

### Non-functional

| Requirement         | Target                   | Why this number                                                                  |
| ------------------- | ------------------------ | -------------------------------------------------------------------------------- |
| Availability        | 99.99 %                  | Short links are embedded in emails, posts, QR codes; downtime is irreversible    |
| Redirect latency    | p99 < 50 ms              | Feels instant, and leaves the destination page most of the latency budget         |
| Write latency       | p99 < 200 ms             | Acceptable for an interactive `POST /urls`                                       |
| Read throughput     | 100k RPS sustained       | Headroom for viral amplification                                                 |
| Write throughput    | 1k RPS sustained         | Most traffic is reads                                                            |
| Durability          | 11 nines                 | S3 Standard's design target; a lost mapping cannot be rebuilt from anywhere      |
| URL lifetime        | ≥ 5 years default        | Permalinks for content; tunable per link                                         |

### Scale estimation

Bitly's 2014 talk reported 6 billion clicks and 600 million shortens a month[^bitly-scale]. This design rounds to the same order of magnitude for clicks, with a much smaller share of writes:

- 100:1 read:write ratio. Single viral link can produce 80 % of daily traffic in minutes — plan for it.
- 1 M new URLs/day, 100 M redirects/day → ~1.2 k RPS average, ~12 k peak, 100 k+ during a spike.
- 5-year storage: 1 M URLs/day × 365 × 5 × ~500 B ≈ 0.9 TB of mappings, plus 100 M clicks/day × 200 B ≈ 7 TB/year of analytics.

The numbers say two things: storage is cheap, and **the engineering problem is read latency under bursty traffic, not raw capacity**.

## ID generation: four real options

Picking how you mint short codes determines almost everything downstream — coordination model, collision risk, code length, and whether the design is horizontally scalable at all.

### Option A — Auto-increment counter

A relational `BIGINT IDENTITY` column hands out IDs; the application Base62-encodes the value.

```mermaid
%% Diagram: Counter-based shortening
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant API as API Server
    participant DB as Database

    C->>API: POST /shorten {url}
    API->>DB: INSERT url RETURNING id
    DB-->>API: id = 12345
    API->>API: encode(12345) → "3D7"
    API-->>C: short.url/3D7
```

*Counter-based shortening: a single SQL row hands out the next ID; Base62 encoding turns it into the short code.*

Pros: trivially correct, compact codes (sequential IDs Base62-encode to short strings), single source of truth.

Cons: a single writer is a single point of failure and a hard ceiling on write throughput; the IDs are guessable, exposing total link counts and enabling enumeration scraping. Workable for an internal tool or an MVP, indefensible at Bitly scale.

### Option B — Hash-based generation

Hash the long URL (MD5/SHA-256), truncate to the desired length, retry on collision.

```mermaid
%% Diagram: Hash-based shortening
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    URL["Long URL"] --> HASH["MD5/SHA256"]
    HASH --> TRUNCATE["Base62, keep 7 chars"]
    TRUNCATE --> CHECK{"Collision?"}
    CHECK -->|No| STORE["Store mapping"]
    CHECK -->|Yes| REHASH["Append salt, rehash"]
    REHASH --> TRUNCATE
```

*Hash-based shortening: hash → truncate → collision check → store or rehash with a salt.*

Pros: deterministic — same long URL always produces the same short code, enabling natural deduplication. No central coordinator.

Cons: collisions are inevitable. With a 7-character Base62 keyspace ($62^7 \approx 3.52 \times 10^{12}$), the expected number of collisions across $N$ writes is approximately $\frac{N^2}{2 \cdot 62^7}$ — roughly 142 k collisions at 1 B URLs (about one write in 7 000) and 14 M at 10 B (about one in 700). Each collision means an extra round trip to the store and a salt-and-rehash retry. Hashing also does nothing for user-chosen aliases, which need their own uniqueness check.

### Option C — Snowflake (distributed time-ordered IDs)

Twitter's Snowflake[^snowflake-2010] packs a 64-bit ID as `[1 bit unused][41 bit timestamp ms since epoch][10 bit worker ID][12 bit sequence]`, yielding 4 096 IDs per millisecond on each of up to 1 024 nodes: about 4.1 M IDs/s per node, and about 4.2 billion/s across a full fleet[^snowflake-wiki].

```mermaid
%% Diagram: Snowflake ID generation per datacenter
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph DC1["Datacenter 1"]
        APP1["App Server"]
        SNOW1["Snowflake Generator<br/>Node ID: 1"]
    end

    subgraph DC2["Datacenter 2"]
        APP2["App Server"]
        SNOW2["Snowflake Generator<br/>Node ID: 2"]
    end

    APP1 --> SNOW1
    APP2 --> SNOW2
    SNOW1 --> ENCODE1["Base62 Encode"]
    SNOW2 --> ENCODE2["Base62 Encode"]
    ENCODE1 --> STORE["Distributed Store"]
    ENCODE2 --> STORE
```

*Snowflake ID generation per datacenter: each app server holds a generator instance with a unique node ID; Base62 encoding produces the user-visible short code.*

| Bits | Field      | Purpose                                                               |
| ---- | ---------- | --------------------------------------------------------------------- |
| 41   | Timestamp  | Milliseconds since a chosen epoch (≈ 69 years headroom)               |
| 10   | Node ID    | 1 024 unique generators (datacenter + worker)                         |
| 12   | Sequence   | 4 096 IDs/ms/node                                                     |

Pros: no coordination, time-ordered (good for range scans and analytics), proven at Twitter and adopted by Discord for snowflake-style message IDs[^discord-snowflake].

Cons: Base62-encoding these 63-bit values gives codes of 10–11 characters, longer than what KGS or counter approaches yield. Operationally you must (a) prevent two nodes from ever sharing a node ID and (b) survive backwards clock jumps — the canonical implementations refuse to issue IDs until the clock recovers, which is a real availability event.

> [!NOTE]
> The epoch in a Snowflake implementation is arbitrary as long as it predates the first issued ID. Twitter chose `1288834974657` ms (2010-11-04T01:42:54.657 UTC)[^snowflake-wiki]. Pick your own and document it; you cannot change it later without remapping every existing ID.

### Option D — Pre-generated Key Generation Service (KGS)

An offline process generates all short codes in advance and stores them in a `keys_unused` table. Application servers fetch batches into a local buffer and atomically move codes from `unused → allocated → used`.

```mermaid
%% Diagram: KGS lifecycle
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph KGS["Key Generation Service"]
        GEN["Key Generator<br/>(Offline)"]
        UNUSED["Unused Keys<br/>Table"]
        USED["Used Keys<br/>Table"]
    end

    subgraph App["Application"]
        API["API Server"]
        CACHE["Local Key Cache<br/>(1000 keys)"]
    end

    GEN -->|Pre-generate| UNUSED
    API -->|Request batch| UNUSED
    UNUSED -->|Move on allocation| ALLOC["Allocated Keys<br/>Table"]
    ALLOC -->|Move on use| USED
    API --> CACHE
```

*KGS lifecycle: an offline generator fills the unused-keys table; app servers fetch batches (marked allocated) into local caches and mark codes used on assignment.*

Pros: zero collisions by construction; codes are short, random-looking and configurable in length.

Cons: the pool is more state to run. Materialising the entire 6-character Base62 keyspace ($62^6 \approx 56.8 \times 10^9$ codes) at 6 B per code would be about 340 GB before table and index overhead, so in practice you pre-generate a working pool (say 100 M codes) and top it up. KGS becomes a critical dependency on the write path, and key exhaustion needs to be alerted on long before it happens. App-server crashes orphan whatever codes were in their local buffer; at scale this is acceptable wastage.

### Comparison

| Factor               | Counter   | Hash    | Snowflake  | KGS           |
| -------------------- | --------- | ------- | ---------- | ------------- |
| Collision risk       | None      | Real    | None       | None          |
| Coordination on write| Required  | None    | None       | Batch fetch   |
| Code length          | Shortest  | Fixed   | 10–11 chars | Configurable |
| Predictability       | High      | Low     | Medium     | Low           |
| Horizontal scale     | Poor      | Good    | Excellent  | Good          |
| Operational burden   | Low       | Medium  | Medium     | High          |

This article focuses on a **KGS-primary, Snowflake-fallback** hybrid. KGS handles user-facing single-link creation, where short codes matter. Snowflake covers programmatic / bulk writes where the longer code is acceptable and you do not want to pay a KGS round-trip.

## High-level design

### Request path

```mermaid
%% Diagram: Request path
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients
        BROWSER["Browser"]
        SDK["API SDKs"]
        WEBHOOK["Webhook Consumers"]
    end

    subgraph Edge["Edge Layer"]
        CDN["CDN<br/>(Redirect Cache)"]
        WAF["WAF<br/>(DDoS)"]
        LB["Load Balancer"]
    end

    subgraph API["API Gateway"]
        RATE["Rate Limiter"]
        AUTH["Auth"]
        ROUTER["Router"]
    end

    subgraph Core["Core Services"]
        SHORTEN_SVC["Shortening"]
        REDIRECT_SVC["Redirect"]
        KGS_SVC["Key Generation"]
        USER_SVC["User"]
        LINK_SVC["Link Mgmt"]
    end

    BROWSER & SDK & WEBHOOK --> CDN
    CDN -->|Miss| WAF --> LB
    LB --> RATE --> AUTH --> ROUTER
    ROUTER --> SHORTEN_SVC & REDIRECT_SVC & LINK_SVC
    SHORTEN_SVC --> KGS_SVC
```

*Request path: clients hit a CDN edge, miss into the load balancer, then through API gateway concerns (rate limit, auth, route) into the per-domain core services.*

### Backing services

```mermaid
%% Diagram: Backing services
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    SHORTEN_SVC["Shortening Svc"]
    REDIRECT_SVC["Redirect Svc"]
    USER_SVC["User Svc"]

    URL_SCAN["URL Scanner"]
    ABUSE["Abuse Detection"]
    BLOCKLIST["Blocklist"]

    COLLECTOR["Click Collector"]
    KAFKA["Kafka"]
    PROCESSOR["Stream Processor"]
    CLICKHOUSE[(ClickHouse)]

    REDIS["Redis"]
    CASS[(Cassandra)]
    PG[(PostgreSQL)]

    SHORTEN_SVC --> URL_SCAN --> BLOCKLIST
    SHORTEN_SVC --> REDIS
    SHORTEN_SVC --> CASS
    REDIRECT_SVC --> REDIS
    REDIRECT_SVC -->|Miss| CASS
    REDIRECT_SVC --> COLLECTOR --> KAFKA --> PROCESSOR --> CLICKHOUSE
    USER_SVC --> PG
    ABUSE --> REDIS
```

*Backing services: shortening invokes URL scanning before persisting; redirects only touch Redis or the primary store; the analytics pipeline is fully async behind Kafka.*

### Shortening service

Handles writes — validation, malware scanning, code assignment, persistence.

| Decision           | Choice                                                | Why                                                                   |
| ------------------ | ----------------------------------------------------- | --------------------------------------------------------------------- |
| Duplicate handling | Optional dedup, off by default                        | Tracking links want one code per campaign; idempotent shortening would defeat that |
| URL validation     | Format synchronously, reachability via async HEAD     | Don't block the user on a slow destination; run the check from a locked-down worker, since user-supplied URLs are an SSRF vector |
| Scanning           | Synchronous for new domains, async for known-good     | Fast path for the long tail of safe traffic                            |
| Custom codes       | Conditional insert (`IF NOT EXISTS`) into the URL table | Aliases are not Base62 pool entries; reject any that could be mistaken for a generated code |

### Redirect path

The 99 % case. Must be cheap, predictable, and never block on analytics or scanning.

```mermaid
%% Diagram: Redirect sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant CDN as CDN Edge
    participant R as Redirect Service
    participant CACHE as Redis
    participant DB as Cassandra
    participant A as Analytics

    C->>CDN: GET /abc123
    CDN->>CDN: Check edge cache
    alt Cache Hit
        CDN-->>C: 302 → long_url
        CDN--)A: Edge access log
    else Cache Miss
        CDN->>R: GET /abc123
        R->>CACHE: GET url:abc123
        alt Redis Hit
            CACHE-->>R: long_url
        else Redis Miss
            R->>CACHE: BF.EXISTS (unknown codes get a 404 here)
            R->>DB: SELECT ... WHERE short_code = 'abc123'
            DB-->>R: long_url
            R->>CACHE: SET url:abc123 (TTL 1h)
        end
        R-->>CDN: 302 → long_url
        CDN--)A: Edge access log
        CDN->>CDN: Cache (TTL 60s)
        CDN-->>C: 302 → long_url
    end
```

*Redirect sequence: CDN edge cache → Redis hot cache → bloom check and primary store fallback; clicks are collected asynchronously from edge logs.*

Why each layer is there:

- **CDN edge** (CloudFront / Fastly / Cloudflare) caches the `302` for the configured `s-maxage`. A viral link that goes from 0 → 100 k RPS is absorbed almost entirely at the edge once each location has fetched it.
- **Redis cluster** caches everything that escapes the CDN. LRU eviction; a TTL of an hour or so keeps memory bounded.
- **Bloom filter** in Redis, checked after a cache miss, keeps cache-penetration attacks (spraying random codes that don't exist) from reaching the primary store. The shortening service must add each new code to it before returning the link, or brand-new links will 404. The trade-off is a fixed-cost false-positive rate. For a 1 B-item bloom filter at a 0.1 % false-positive rate, the canonical formula $m = -\frac{n \ln p}{(\ln 2)^2}$ gives ≈ 14.4 bits/element and roughly 1.8 GB of memory[^bloom-sizing]. Split it into several filters so that no single shard holds the whole thing.

> [!IMPORTANT]
> Use `302 Found` with `Cache-Control: public, max-age=0, s-maxage=60`. A `301` is heuristically cacheable, so browsers may hold on to it for a very long time; a `302` is cached only when you opt in[^rfc9111-302]. `s-maxage` applies to shared caches only, so the CDN absorbs spikes for a minute while every click still reaches the edge. Do not reach for `private` here: it forbids the CDN from storing the response at all. Links with a password, a click limit or per-user rules should be `private, no-store`.

### Key Generation Service (KGS)

```mermaid
%% Diagram: KGS internals
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Generator["Offline Generator"]
        GEN["Key Generator"]
        VALIDATE["Uniqueness Check"]
    end

    subgraph Storage["Key Storage"]
        UNUSED[(Unused Keys<br/>~100M keys)]
        USED[(Used Keys<br/>Historical)]
    end

    subgraph Distribution["Key Distribution"]
        API["KGS API"]
        QUEUE["Key Queue<br/>(Per App Server)"]
    end

    GEN --> VALIDATE --> UNUSED
    API --> UNUSED
    API -->|Mark allocated| ALLOC[(Allocated Keys)]
    ALLOC -->|Batch handed out| QUEUE
    ALLOC -->|Mark used| USED
```

*KGS internals: an offline generator fills the unused-keys table; the API moves batches to allocated and hands them to per-app-server queues; used keys are tracked separately for forensics.*

Allocation flow:

1. Each app server requests a batch (typically 1 000 codes).
2. The KGS atomically moves the batch from `unused` → `allocated` keyed by the requesting server's instance ID.
3. The app server holds the batch in memory and assigns codes locally.
4. On code use, the row moves from `allocated` → `used`.
5. On graceful shutdown, the server returns its unused tail; on a crash, those codes are orphaned. At scale, a few thousand orphaned codes per crash is irrelevant against billions of available codes.

Failure handling:

- **KGS unavailable.** App servers continue serving from their local buffers, which are refilled well before they run dry. Size them for the outage you want to ride out: an hour at the average 12 writes/s spread over 10 servers is about 4 000 codes each, but an hour at the 1 000 RPS design peak is 360 000. Beyond that, the shortening API starts returning `503` while redirects keep working from cache and the primary store.
- **Key exhaustion.** Alert on runway (unused codes divided by the current burn rate), and trigger generation long before the runway is shorter than the time it takes to produce more.

### Analytics collector

Click data is captured outside the redirect path. The redirect handler emits a fire-and-forget event; everything downstream is best-effort with no SLO impact on the redirect.

```typescript title="EnrichedClick.ts"
interface EnrichedClick {
  shortCode: string
  timestamp: number

  // The raw IP stops at the enrichment step
  ipHash: string         // SHA-256 with a rotating salt
  userAgent: string
  referer: string | null

  // Enriched downstream
  country: string
  city: string
  deviceType: "mobile" | "desktop" | "tablet"
  browser: string
  os: string

  isBot: boolean
  botType: string | null
}
```

Pipeline:

1. Clicks enter Kafka from two places: the redirect service for cache misses, and a shipper for the CDN's access logs for edge hits. Count each request once (for example, take everything from the CDN logs). The raw IP travels on this topic, so keep its retention to hours, not days.
2. Stream processor enriches events (geo-IP, UA parsing, bot detection).
3. Enriched events land in ClickHouse via batched inserts.
4. A real-time counter in Redis is updated for the API to read without hitting ClickHouse.

> [!CAUTION]
> Do not put click counters in the primary store as Cassandra `COUNTER` columns. Counter writes are not idempotent; on a write timeout the client cannot tell whether the increment succeeded, so a retry over-counts and a non-retry under-counts[^cassandra-counter]. Counter columns also can't share a table with non-counter data, can't have TTLs, and can't be part of a primary key. Keep "fresh" counters in Redis (atomic `INCR`) and authoritative aggregates in ClickHouse.

## API design

### Create short URL

`POST /api/v1/urls`

```json title="POST /api/v1/urls (request)"
{
  "url": "https://example.com/very/long/path?with=params",
  "customCode": "launch-2026",
  "expiresAt": "2027-12-31T23:59:59Z",
  "password": "optional-password",
  "maxClicks": 1000,
  "tags": ["campaign-2026", "social"]
}
```

```json title="POST /api/v1/urls (201 Created)"
{
  "id": "url_abc123def456",
  "shortCode": "launch-2026",
  "shortUrl": "https://suj.ee/launch-2026",
  "longUrl": "https://example.com/very/long/path?with=params",
  "createdAt": "2026-04-21T10:00:00Z",
  "expiresAt": "2027-12-31T23:59:59Z",
  "isPasswordProtected": true,
  "maxClicks": 1000,
  "clickCount": 0,
  "qrCode": "https://suj.ee/api/v1/urls/url_abc123def456/qr"
}
```

| Code | Error                 | When                                |
| ---- | --------------------- | ----------------------------------- |
| 400  | `INVALID_URL`         | Malformed URL or disallowed scheme  |
| 400  | `INVALID_CUSTOM_CODE` | Code contains disallowed characters |
| 409  | `CODE_TAKEN`          | Custom code already in use          |
| 403  | `URL_BLOCKED`         | Destination flagged by scanner      |
| 429  | `RATE_LIMITED`        | Too many requests                   |

| Plan       | Create/hour | Create/day |
| ---------- | ----------- | ---------- |
| Free       | 50          | 500        |
| Pro        | 500         | 5 000      |
| Enterprise | 5 000       | Unlimited  |

### Redirect

`GET /{shortCode}` returns:

```http title="HTTP/1.1 302 Found"
HTTP/1.1 302 Found
Location: https://example.com/very/long/path
Cache-Control: public, max-age=0, s-maxage=60
X-Robots-Tag: noindex
```

| Code | When                                      |
| ---- | ----------------------------------------- |
| 404  | Short code not found                      |
| 410  | Link expired, disabled or out of clicks   |
| 403  | Password required (renders HTML form)     |

### Analytics

`GET /api/v1/urls/{id}/analytics`

| Param     | Type    | Default | Notes                                    |
| --------- | ------- | ------- | ---------------------------------------- |
| period    | string  | `7d`    | One of `24h`, `7d`, `30d`, `90d`, `custom` |
| startDate | ISO8601 | —       | Required when `period=custom`            |
| endDate   | ISO8601 | —       | Required when `period=custom`            |
| groupBy   | string  | `day`   | `hour`, `day`, `week`, `month`           |

```json title="Analytics response"
{
  "urlId": "url_abc123def456",
  "period": { "start": "2026-04-14T00:00:00Z", "end": "2026-04-21T23:59:59Z" },
  "summary": { "totalClicks": 15420, "uniqueClicks": 12350, "botClicks": 1230 },
  "timeSeries": [
    { "date": "2026-04-14", "clicks": 2100, "unique": 1800 },
    { "date": "2026-04-15", "clicks": 2450, "unique": 2100 }
  ],
  "topReferrers": [
    { "referrer": "x.com", "clicks": 5200, "percentage": 33.7 },
    { "referrer": "linkedin.com", "clicks": 3100, "percentage": 20.1 }
  ],
  "topCountries": [
    { "country": "US", "clicks": 6800, "percentage": 44.1 },
    { "country": "GB", "clicks": 2300, "percentage": 14.9 }
  ],
  "devices": {
    "mobile":  { "clicks": 9200, "percentage": 59.7 },
    "desktop": { "clicks": 5800, "percentage": 37.6 },
    "tablet":  { "clicks":  420, "percentage":  2.7 }
  }
}
```

### Bulk and listing

`POST /api/v1/urls/bulk` returns `202 Accepted` with a job ID; the caller polls `/api/v1/jobs/{id}`. `GET /api/v1/urls?cursor=...&limit=50` returns paginated user URLs with cursor-based navigation. Cursor pagination is deliberately chosen over offset because the underlying `urls_by_user` partition is sorted on `created_at DESC`.

## Data modeling

### URL mappings (Cassandra / ScyllaDB / DynamoDB)

The primary table is optimized for redirect lookups by `short_code`. Cassandra's `LeveledCompactionStrategy` is the right choice here: read-heavy workloads benefit from at-most-one-SSTable-per-level guarantees, at the cost of higher write amplification[^cassandra-lcs]. (On Cassandra 5.0, the docs now recommend the newer Unified Compaction Strategy for most workloads.)

```cql title="url_mappings.cql"
CREATE TABLE url_mappings (
  short_code TEXT,
  long_url   TEXT,
  user_id    UUID,
  created_at TIMESTAMP,
  expires_at TIMESTAMP,
  is_active  BOOLEAN,
  password_hash TEXT,
  max_clicks INT,
  metadata MAP<TEXT, TEXT>,
  PRIMARY KEY (short_code)
) WITH default_time_to_live = 157680000  -- 5 years
  AND compaction = {'class': 'LeveledCompactionStrategy'}
  AND caching = {'keys': 'ALL', 'rows_per_partition': 'ALL'};
```

Note: `click_count` is **not** in this table. Counter columns force a separate counter-only table and bring the consistency footguns called out earlier; we keep the source of truth in ClickHouse and a fresh value in Redis.

A secondary table keyed by user supports the dashboard:

```cql title="urls_by_user.cql"
CREATE TABLE urls_by_user (
  user_id    UUID,
  created_at TIMESTAMP,
  short_code TEXT,
  long_url   TEXT,
  click_count BIGINT,
  is_active  BOOLEAN,
  PRIMARY KEY ((user_id), created_at, short_code)
) WITH CLUSTERING ORDER BY (created_at DESC);
```

This is a denormalized companion table written by the shortening service; the `click_count` here is a periodically refreshed cache from ClickHouse, not a live counter.

**Why a wide-column store at all?** O(1) lookups by partition key, horizontal scaling, tunable consistency, and built-in TTL for expiration. Writing at `QUORUM` and reading at `ONE` is fast but not read-your-writes (with RF = 3, R + W is not greater than 3), so cache a new link when you create it, or retry a miss at `LOCAL_QUORUM`.

ScyllaDB is a Cassandra-compatible alternative with a shard-per-core C++ runtime and lower tail latencies in its own vendor benchmarks[^scylla-vs-cassandra]; since the 2025.1 release it has been [source-available rather than open source](https://www.scylladb.com/2024/12/18/why-were-moving-to-a-source-available-license/). DynamoDB is the AWS-native option with serverless billing. Each partition tops out at 3 000 RCU / 1 000 WCU; adaptive capacity ("split for heat") can spread busy *items* across partitions, but it cannot split one item[^ddb-hot-partition]. A viral link is exactly one item, so the cache tiers, not the database, are what save you.

### Click analytics (ClickHouse)

Raw click events land in a `MergeTree` partitioned by month; query workloads are served by materialized views.

```sql title="clicks.sql"
CREATE TABLE clicks (
  short_code String,
  clicked_at DateTime64(3),

  ip_hash    FixedString(32),
  country    LowCardinality(String),
  city       String,

  device_type Enum8('mobile' = 1, 'desktop' = 2, 'tablet' = 3),
  browser     LowCardinality(String),
  os          LowCardinality(String),

  referrer_domain LowCardinality(String),
  referrer_path   String,

  is_bot   UInt8,
  bot_type LowCardinality(String),

  date Date MATERIALIZED toDate(clicked_at),
  hour UInt8 MATERIALIZED toHour(clicked_at)
)
ENGINE = MergeTree()
PARTITION BY toYYYYMM(clicked_at)
ORDER BY (short_code, clicked_at)
TTL clicked_at + INTERVAL 1 YEAR;
```

For sums (`count()`), `SummingMergeTree` is the right materialized-view target. For unique counts, use `AggregatingMergeTree` with `uniqState()` and read with `uniqMerge()`; storing finished `uniqExact()` numbers in a `SummingMergeTree` adds them together on merge, counting a returning visitor once per part and quietly over-counting[^clickhouse-mv]:

```sql title="clicks_daily_mv.sql"
CREATE MATERIALIZED VIEW clicks_daily_mv
ENGINE = AggregatingMergeTree()
PARTITION BY toYYYYMM(date)
ORDER BY (short_code, date, country, device_type)
AS SELECT
  short_code,
  date,
  country,
  device_type,
  countState()      AS clicks,
  uniqState(ip_hash) AS unique_clicks
FROM clicks
GROUP BY short_code, date, country, device_type;
```

ClickHouse strengths used here: columnar storage with `LowCardinality` dictionary encoding for columns with few distinct values (country, browser, OS), `MergeTree` partition pruning by month for time-range queries, and TTL-driven retention. ClickHouse advises keeping a partition key below 100–1 000 distinct values[^clickhouse-best]; monthly partitions with a one-year TTL stay around a dozen.

### Users and configuration (PostgreSQL)

Relational data — accounts, custom domains, API keys — lives in PostgreSQL because it actually benefits from ACID transactions and joins.

```sql title="users.sql"
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  plan TEXT DEFAULT 'free',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE custom_domains (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id),
  domain TEXT UNIQUE NOT NULL,
  is_verified BOOLEAN DEFAULT false,
  ssl_status TEXT DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id),
  key_hash TEXT UNIQUE NOT NULL,
  name TEXT,
  permissions JSONB DEFAULT '["read", "write"]',
  last_used_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
```

### KGS storage (PostgreSQL)

The KGS lives in PostgreSQL because its work is small-volume, transactional, and benefits from `FOR UPDATE SKIP LOCKED` for collision-free batch allocation:

```sql title="kgs.sql"
CREATE TABLE keys_unused (
  short_code TEXT PRIMARY KEY,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE keys_allocated (
  short_code   TEXT PRIMARY KEY,
  allocated_to TEXT NOT NULL,
  allocated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE keys_used (
  short_code TEXT PRIMARY KEY,
  used_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE OR REPLACE FUNCTION allocate_keys(server_id TEXT, batch_size INT)
RETURNS TABLE(short_code TEXT) AS $$
BEGIN
  RETURN QUERY
  WITH picked AS MATERIALIZED (
    SELECT ku.short_code
    FROM keys_unused ku
    LIMIT batch_size
    FOR UPDATE SKIP LOCKED
  ), removed AS (
    DELETE FROM keys_unused ku
    USING picked p
    WHERE ku.short_code = p.short_code
    RETURNING ku.short_code
  )
  INSERT INTO keys_allocated AS ka (short_code, allocated_to)
  SELECT r.short_code, server_id
  FROM removed r
  RETURNING ka.short_code;
END;
$$ LANGUAGE plpgsql;
```

`FOR UPDATE SKIP LOCKED` is the key primitive — concurrent allocators don't block on each other's batches, they each grab the next available rows.

### Selection matrix

| Data                  | Store       | Why                                                    |
| --------------------- | ----------- | ------------------------------------------------------ |
| URL mappings          | Cassandra / ScyllaDB / DynamoDB | O(1) by partition key, horizontal scale, TTL |
| Click events          | ClickHouse  | Columnar, compression, sub-second aggregates           |
| User accounts         | PostgreSQL  | ACID, joins, native UUIDs, plenty fast at this size    |
| KGS keys              | PostgreSQL  | Transactional batch allocation with `SKIP LOCKED`      |
| Hot URL cache         | Redis       | Sub-ms `GET`, TTL, atomic operations                    |
| Rate limits           | Redis       | Atomic counters, sliding-window via sorted sets        |
| Bloom filter          | Redis 8 or Valkey (bloom module) | `BF.EXISTS` membership for cheap negative lookups |

## Low-level design

### Base62 encoder

```typescript title="base62.ts" collapse={1-5}
const CHARSET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const BASE = BigInt(62)

export function encodeBase62(num: bigint): string {
  if (num === 0n) return CHARSET[0]
  let result = ""
  while (num > 0n) {
    result = CHARSET[Number(num % BASE)] + result
    num = num / BASE
  }
  return result
}

export function decodeBase62(str: string): bigint {
  let result = 0n
  for (const char of str) {
    const index = CHARSET.indexOf(char)
    if (index === -1) throw new Error(`Invalid character: ${char}`)
    result = result * BASE + BigInt(index)
  }
  return result
}

export function encodeBase62Padded(num: bigint, length: number): string {
  return encodeBase62(num).padStart(length, "0")
}
```

| Length | Combinations | Comfortable up to       |
| ------ | ------------ | ----------------------- |
| 6      | 56.8 B       | A small public service  |
| 7      | 3.5 T        | Bitly-class scale       |
| 8      | 218 T        | Internet-scale headroom |

### Snowflake generator

```typescript title="snowflake.ts" collapse={1-15}
const EPOCH = 1735689600000n // 2025-01-01T00:00:00Z; choose your own and never change it.
const NODE_BITS = 10n
const SEQUENCE_BITS = 12n

const MAX_NODE_ID = (1n << NODE_BITS) - 1n
const MAX_SEQUENCE = (1n << SEQUENCE_BITS) - 1n
const NODE_SHIFT = SEQUENCE_BITS
const TIMESTAMP_SHIFT = SEQUENCE_BITS + NODE_BITS

export class SnowflakeGenerator {
  private nodeId: bigint
  private sequence: bigint = 0n
  private lastTimestamp: bigint = -1n

  constructor(nodeId: number) {
    if (nodeId < 0 || BigInt(nodeId) > MAX_NODE_ID) {
      throw new Error(`Node ID must be between 0 and ${MAX_NODE_ID}`)
    }
    this.nodeId = BigInt(nodeId)
  }

  generate(): bigint {
    let timestamp = BigInt(Date.now()) - EPOCH

    if (timestamp < this.lastTimestamp) {
      // Clock moved backwards (NTP step). Refuse rather than risk duplicate IDs.
      throw new Error("Clock moved backwards; refusing to issue an ID")
    }

    if (timestamp === this.lastTimestamp) {
      this.sequence = (this.sequence + 1n) & MAX_SEQUENCE
      if (this.sequence === 0n) {
        timestamp = this.waitNextMillis(this.lastTimestamp)
      }
    } else {
      this.sequence = 0n
    }

    this.lastTimestamp = timestamp
    return (timestamp << TIMESTAMP_SHIFT) | (this.nodeId << NODE_SHIFT) | this.sequence
  }

  private waitNextMillis(lastTimestamp: bigint): bigint {
    let timestamp = BigInt(Date.now()) - EPOCH
    while (timestamp <= lastTimestamp) {
      timestamp = BigInt(Date.now()) - EPOCH
    }
    return timestamp
  }
}
```

The clock-backwards check is the operationally-important detail: NTP slewing is fine, but a sudden step backward would issue duplicates. Throwing is the canonical Twitter-implementation choice; the alternative is a wait-loop that turns a clock event into a service availability event.

### Redirect service with bloom filter

```typescript title="RedirectService.ts" collapse={1-12}
interface RedirectResult {
  found: boolean
  longUrl?: string
  isExpired?: boolean
  requiresPassword?: boolean
  cacheable?: boolean
}

class RedirectService {
  private readonly redis: RedisCluster
  private readonly cassandra: CassandraClient
  private readonly analytics: AnalyticsCollector

  async redirect(shortCode: string, context: RequestContext): Promise<RedirectResult> {
    const cached = await this.redis.hgetall(`url:${shortCode}`)
    if (cached && cached.long_url) {
      this.logClick(shortCode, context)
      return this.buildResult(cached)
    }

    // 1B items at 0.1% false positives ≈ 1.8 GB, split across 16 filters.
    // The shortening service runs BF.ADD before it returns a new code.
    const maybeExists = await this.redis.call("BF.EXISTS", `bf:${shardOf(shortCode, 16)}`, shortCode)
    if (!maybeExists) {
      return { found: false }
    }

    const rows = await this.cassandra.execute(
      "SELECT * FROM url_mappings WHERE short_code = ?",
      [shortCode],
    )
    if (!rows || rows.length === 0) {
      return { found: false } // Bloom-filter false positive
    }

    const url = rows[0]
    await this.redis.hset(`url:${shortCode}`, {
      long_url: url.long_url,
      expires_at: url.expires_at?.toISOString() || "",
      password_hash: url.password_hash || "",
      max_clicks: url.max_clicks?.toString() || "",
      is_active: url.is_active ? "1" : "0",
    })
    await this.redis.expire(`url:${shortCode}`, 3600)

    this.logClick(shortCode, context)
    return this.buildResult(url)
  }

  private buildResult(data: any): RedirectResult {
    if (data.is_active === "0" || data.is_active === false) return { found: false }
    if (data.expires_at && new Date(data.expires_at) < new Date()) {
      return { found: true, isExpired: true }
    }
    if (data.password_hash) {
      return { found: true, requiresPassword: true, longUrl: data.long_url }
    }
    // Enforcing the click limit itself (an atomic INCR) is left out for brevity
    return { found: true, longUrl: data.long_url, cacheable: !data.max_clicks }
  }

  private logClick(shortCode: string, context: RequestContext): void {
    this.analytics
      .log({
        shortCode,
        timestamp: Date.now(),
        ip: context.ip,
        userAgent: context.userAgent,
        referer: context.referer,
      })
      .catch((err) => console.error("Analytics error:", err))
  }
}
```

### Sliding-window rate limiter

A standard sorted-set rate limiter. The Lua script keeps the read-modify-write atomic, which matters under burst load:

```typescript title="SlidingWindowRateLimiter.ts" collapse={1-12}
interface RateLimitResult {
  allowed: boolean
  remaining: number
  resetAt: number
}

class SlidingWindowRateLimiter {
  private readonly redis: RedisCluster

  async checkLimit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> {
    const now = Date.now()
    const windowStart = now - windowMs

    const result = await this.redis.eval(
      `
      local key = KEYS[1]
      local now = tonumber(ARGV[1])
      local window_start = tonumber(ARGV[2])
      local limit = tonumber(ARGV[3])
      local window_ms = tonumber(ARGV[4])
      local request_id = ARGV[5]

      redis.call('ZREMRANGEBYSCORE', key, '-inf', window_start)
      local count = redis.call('ZCARD', key)

      if count < limit then
        redis.call('ZADD', key, now, request_id)
        redis.call('PEXPIRE', key, window_ms)
        return {1, limit - count - 1, now + window_ms}
      else
        local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
        local reset_at = oldest[2] + window_ms
        return {0, 0, reset_at}
      end
      `,
      [key],
      [now, windowStart, limit, windowMs, crypto.randomUUID()], // unique member per request
    )

    return { allowed: result[0] === 1, remaining: result[1], resetAt: result[2] }
  }
}
```

### URL scanner

```typescript title="URLScanner.ts" collapse={1-15}
interface ScanResult {
  isSafe: boolean
  threats: string[]
  scanTime: number
}

class URLScanner {
  private readonly blocklist: BlocklistService
  private readonly webRisk: WebRiskClient        // Google Web Risk API for commercial use
  private readonly virusTotal: VirusTotalClient // premium API; the public one bars commercial use
  private readonly redis: RedisCluster

  async scan(url: string): Promise<ScanResult> {
    const urlHash = this.hashUrl(url)

    const cached = await this.redis.get(`scan:${urlHash}`)
    if (cached) return JSON.parse(cached)

    const domain = new URL(url).hostname
    const threats: string[] = []

    if (await this.blocklist.contains(domain)) {
      return this.cacheResult(urlHash, { isSafe: false, threats: ["blocklist"], scanTime: Date.now() })
    }

    if (await this.isKnownGood(domain)) {
      return this.cacheResult(urlHash, { isSafe: true, threats: [], scanTime: Date.now() })
    }

    const wrResult = await this.webRisk.lookup(url)
    if (wrResult.threats.length > 0) threats.push(...wrResult.threats)

    if (await this.isSuspicious(domain)) {
      const vtResult = await this.virusTotal.scan(url)
      if (vtResult.malicious > 2) threats.push("malware")
    }

    return this.cacheResult(urlHash, { isSafe: threats.length === 0, threats, scanTime: Date.now() })
  }

  private async cacheResult(hash: string, result: ScanResult): Promise<ScanResult> {
    const ttl = result.isSafe ? 86400 : 3600
    await this.redis.setex(`scan:${hash}`, ttl, JSON.stringify(result))
    return result
  }

  private async isKnownGood(domain: string): Promise<boolean> {
    return this.redis.sismember("domains:allowlist", domain)
  }

  private async isSuspicious(domain: string): Promise<boolean> {
    const domainAge = await this.getDomainAge(domain)
    return domainAge < 30
  }
}
```

> [!NOTE]
> Google Safe Browsing is for non-commercial use only, both v5 and the deprecated v4 (whose support ends on 31 March 2027, [per Google's notice to API users](https://github.com/brave/brave-browser/issues/56023)). A commercial shortener needs the Google Web Risk API, whose Lookup method defaults to 6 000 requests per minute per project and takes one URL per request, which caps synchronous scanning at about 100 new URLs a second unless the quota is raised[^web-risk]. VirusTotal's public API is likewise [off limits for commercial products](https://docs.virustotal.com/reference/public-vs-premium-api).

### Analytics pipeline

```typescript title="AnalyticsCollector.ts" collapse={1-10}
interface ClickEvent {
  shortCode: string
  timestamp: number
  ip: string
  userAgent: string
  referer: string | null
}

class AnalyticsCollector {
  private readonly kafka: KafkaProducer
  private readonly buffer: ClickEvent[] = []
  private readonly BUFFER_SIZE = 100
  private readonly FLUSH_INTERVAL = 1000

  constructor() {
    setInterval(() => this.flush(), this.FLUSH_INTERVAL)
  }

  async log(event: ClickEvent): Promise<void> {
    this.buffer.push(event)
    if (this.buffer.length >= this.BUFFER_SIZE) await this.flush()
  }

  private async flush(): Promise<void> {
    if (this.buffer.length === 0) return
    const events = this.buffer.splice(0)
    await this.kafka.sendBatch({
      topic: "clicks",
      messages: events.map((e) => ({
        key: e.shortCode,
        value: JSON.stringify(e),
        timestamp: e.timestamp.toString(),
      })),
    })
  }
}

class ClickProcessor {
  private readonly clickhouse: ClickHouseClient
  private readonly geoIP: GeoIPService
  private readonly deviceParser: DeviceParser
  private readonly botDetector: BotDetector

  async process(event: ClickEvent): Promise<EnrichedClick> {
    const geo = await this.geoIP.lookup(event.ip)
    const device = this.deviceParser.parse(event.userAgent)
    const isBot = this.botDetector.detect(event.userAgent, event.ip)

    return {
      short_code: event.shortCode,
      clicked_at: new Date(event.timestamp),
      ip_hash: this.hashIP(event.ip),  // GDPR: rotating-salt hash; never persist raw IP
      country: geo.country,
      city: geo.city,
      device_type: device.type,
      browser: device.browser,
      os: device.os,
      referrer_domain: this.extractDomain(event.referer),
      referrer_path: this.extractPath(event.referer),
      is_bot: isBot.isBot ? 1 : 0,
      bot_type: isBot.type,
    }
  }

  private hashIP(ip: string): string {
    return crypto
      .createHash("sha256")
      .update(ip + process.env.IP_SALT)
      .digest("hex")
      .substring(0, 32)
  }
}
```

The salt is rotated on a schedule (typically daily) and old salts are destroyed. A hash alone does not anonymise an IP: anyone holding the salt can brute-force the whole IPv4 space, so treat these values as pseudonymous personal data. Rotation also means "unique visitors" are unique per salt window, not per month.

## Failure modes and operational implications

This is the part the design has to survive in production.

### Viral hot keys

A single tweet can move a link from 0 to 100 k RPS in minutes. Mitigations stack:

- **CDN edge caching** is the primary defense — once the first request per POP populates the edge cache, the next 60 s are served almost entirely off the CDN and never touch your origin.
- **Redis hot-key shielding.** If the same code shows up in your Redis cluster's hottest-key telemetry, optionally pin it to a local in-process cache on the redirect nodes for the duration of the spike.
- **Per-link rate caps** for free-tier abuse: a free-plan link with > 10 M clicks/hour is almost certainly being weaponized; throttle and alert.

### Cache penetration: non-existent codes

A scanner spraying random codes that don't exist would bypass Redis (miss everywhere) and hammer the primary store. The bloom filter keeps roughly 99.9 % of these requests from ever reaching the primary store. False positives still pass through, which is why the Cassandra read is bounded with a small local connection pool.

### Abuse and link rot

URL shorteners are an ideal vector for phishing because the destination is opaque[^menlo-shortener-abuse]. Defense:

- **At creation time:** synchronous Web Risk API lookup, with a fast-path allowlist of well-known domains; suspicious domains (recently registered, unusual TLD) get a deeper VirusTotal scan.
- **Continuously:** rescan all live links periodically (a TTL-based queue keyed on `last_scanned_at`); flip `is_active = false` on links whose destination later turns malicious. The redirect path checks `is_active` on every read.
- **At request time:** rate-limit per source IP, and refuse to redirect requests with anomalous patterns (no `User-Agent`, suspicious `Referer`).

Link rot is the destination going away — your link is fine, but `destination.example.com/page` returns 404. Background HEAD-checking and a `last_known_status` column let you serve a graceful interstitial instead of a hard browser error.

### Counter drift

ClickHouse aggregates lag the redirect by a few seconds. If the API is asked for "clicks right now", read from Redis (`INCR`-style fresh counter), not ClickHouse. Reconcile the two values periodically; small drift is acceptable, large drift means an analytics pipeline incident worth paging on.

### KGS exhaustion

The most embarrassing outage is "out of short codes". Alert on `keys_unused` dropping below your weekly burn rate, not below some absolute number. The generator job runs continuously off-peak; if it fails for a day, the alert fires before write capacity is at risk.

### Redirect-service partial outage

If Redis is degraded but the primary store is healthy, the redirect path slows down but stays correct. If the primary store is down, the CDN and Redis keep serving whatever share your cache hit rate covers, and the rest get a temporary `503`. Do not return `404` for misses-through-degradation; that bakes a wrong answer into client and CDN caches.

## Redirect handler and dashboard

### The handler

```typescript title="redirect-handler.ts" collapse={1-8}
export async function handleRedirect(req: Request): Promise<Response> {
  const shortCode = new URL(req.url).pathname.slice(1)
  if (!isValidCode(shortCode)) {
    return new Response(null, { status: 404 })
  }

  const result = await redirectService.redirect(shortCode, {
    ip: req.headers.get("x-forwarded-for"), // trust only the hop your own edge added
    userAgent: req.headers.get("user-agent"),
    referer: req.headers.get("referer"),
  })

  if (!result.found) return new Response(null, { status: 404 })
  if (result.isExpired) return new Response("Link expired", { status: 410 })
  if (result.requiresPassword) return renderPasswordPage(shortCode)

  return new Response(null, {
    status: 302,
    headers: {
      Location: result.longUrl,
      "Cache-Control": result.cacheable ? "public, max-age=0, s-maxage=60" : "private, no-store",
      "X-Robots-Tag": "noindex",
    },
  })
}
```

### 302 vs 301 in practice

| Concern              | `301 Moved Permanently`                                | `302 Found`                                            |
| -------------------- | ------------------------------------------------------- | ------------------------------------------------------- |
| Default cacheability | Heuristically cacheable (RFC 9111 §4.2.2)[^rfc9111-302] | Only cacheable with explicit freshness                  |
| Click tracking       | Misses clicks served from the browser cache             | With `max-age=0`, every click reaches the edge          |
| Updating destination | Browsers may keep serving the old target                | Reflected once `s-maxage` expires                       |
| CDN strategy         | Long TTL is easy, but you cannot retract it from browsers | Short shared TTL (60 s is typical)                    |

### Dashboard freshness

The dashboard is the easy part: a cursor-paginated link list, analytics queried per date range from ClickHouse, and a "live" click count pushed over WebSocket or server-sent events from the Redis counter (through a small pub/sub bridge) rather than polled from ClickHouse. "Live" here means a few seconds behind, because clicks served at the edge arrive through the CDN's log stream.

## Infrastructure

### Cloud-agnostic shape

| Component        | Purpose                          | Options                              |
| ---------------- | -------------------------------- | ------------------------------------ |
| CDN              | Edge cache, DDoS absorb          | Cloudflare, Fastly, CloudFront       |
| Load balancer    | Traffic distribution             | HAProxy, NGINX, AWS ALB              |
| Application      | Redirect, API                    | Node.js, Go, Rust                    |
| KV cache         | Hot URLs, rate limits, bloom     | Redis Cluster, KeyDB, Dragonfly      |
| Primary store    | URL mappings                     | Cassandra, ScyllaDB, DynamoDB        |
| Analytics store  | Click data                       | ClickHouse, Druid, TimescaleDB       |
| Message queue    | Analytics pipeline               | Kafka, Pulsar, Redpanda              |
| Object storage   | Exports, backups                 | S3, GCS, MinIO                       |

### AWS reference

```mermaid
%% Diagram: AWS reference architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge
        direction TB
        R53["Route 53"]
        CF["CloudFront<br/>(AWS WAF + Shield)"]
    end

    ALB["Application<br/>Load Balancer"]

    subgraph Compute["ECS on Fargate"]
        direction TB
        subgraph API["API Tier"]
            direction TB
            REDIRECT["Redirect Service"]
            SHORTEN["Shortening Service"]
        end
        subgraph Workers["Worker Tier"]
            direction TB
            KGS["KGS"]
            ANALYTICS["Analytics Processor"]
        end
    end

    subgraph Storage
        direction TB
        ELASTICACHE["ElastiCache for Valkey<br/>(Cluster)"]
        KEYSPACES["Amazon Keyspaces<br/>(Cassandra)"]
        RDS["RDS PostgreSQL<br/>(Multi-AZ)"]
    end

    subgraph Analytics
        direction TB
        KDS["Kinesis Data Streams"]
        MSK["Amazon MSK<br/>(Kafka)"]
        CLICKHOUSE["ClickHouse<br/>(Self-managed EC2)"]
    end

    R53 --> CF
    CF --> ALB
    ALB --> REDIRECT & SHORTEN
    REDIRECT --> ELASTICACHE
    REDIRECT --> KEYSPACES
    SHORTEN --> KGS --> RDS
    SHORTEN --> KEYSPACES
    CF -->|Real-time logs| KDS --> MSK
    MSK --> ANALYTICS --> CLICKHOUSE
```

*AWS reference architecture: Route 53 → CloudFront (with WAF and Shield) → load balancer → Fargate redirect and shortening tiers → ElastiCache and Keyspaces; edge logs flow through Kinesis and MSK into ClickHouse on EC2.*

| Service                      | Configuration                  | Why                                          |
| ---------------------------- | ------------------------------ | -------------------------------------------- |
| CloudFront                   | WAF web ACL, real-time logs    | Global low-latency redirects (750+ POPs)     |
| Redirect tier (Fargate)      | 2 vCPU, 4 GB, 50 tasks         | Stateless, scales horizontally               |
| Shortening tier (Fargate)    | 2 vCPU, 4 GB, 10 tasks         | Lower traffic, write-heavy                   |
| ElastiCache for Valkey       | 8.1+, r6g.xlarge, 3 shards     | Hot URLs, rate limits; bloom needs 8.1+      |
| Amazon Keyspaces             | On-demand                      | Serverless Cassandra; auto-scales            |
| RDS PostgreSQL               | db.r6g.large Multi-AZ          | Users, KGS, configuration                    |
| MSK                          | kafka.m5.large × 3             | Click event streaming                        |

Keyspaces manages compaction and caching itself, so those two clauses in the `url_mappings` CQL [do not apply there](https://docs.aws.amazon.com/keyspaces/latest/devguide/cassandra-apis.html).

| Managed                | Self-hosted alternative   | When to switch                          |
| ---------------------- | ------------------------- | --------------------------------------- |
| Amazon Keyspaces       | ScyllaDB on EC2           | Cost at scale, p99 sensitivity          |
| ElastiCache            | Redis Cluster on EC2      | Modules or features ElastiCache lacks   |
| CloudFront             | Cloudflare                | DDoS protection, predictable pricing    |
| MSK                    | Redpanda                  | Lower latency, simpler ops              |

### Monitoring

| Metric                | Alert at  | Action                                       |
| --------------------- | --------- | -------------------------------------------- |
| Redirect latency p99  | > 100 ms  | Check Redis health, CDN cache-hit ratio      |
| CDN cache-hit ratio   | < 80 %    | Review `Cache-Control`; scope `Vary` headers |
| 404 rate              | > 5 %     | Likely a scanner; check WAF rules            |
| KGS unused inventory  | < 1 week of writes | Trigger key generation                |
| Analytics lag         | > 60 s    | Scale Kafka consumers; check ClickHouse      |
| Counter drift (ClickHouse vs Redis) | > 5 % | Pipeline incident; investigate         |

Each redirect carries a trace ID propagated through CDN → LB → service → cache → store → analytics. Sample rate is 100 % for errors and 1 % for normal traffic — enough to characterize p99 without paying the cost of full sampling at the redirect tier.

## Practical takeaways

- **The redirect path is the product.** Optimize relentlessly for it; everything else exists to serve it without slowing it down.
- **`302` with a short shared-cache TTL (`s-maxage`) is the right default.** `301` only if you genuinely don't need analytics and are sure the destination is forever.
- **KGS for primary code generation, Snowflake for bulk/programmatic.** This avoids the worst of both — collision overhead and unnecessary code length.
- **Counters never live in the primary store.** Cassandra `COUNTER` columns invite over- and under-counting on retries; use Redis for fresh values and ClickHouse for authoritative totals.
- **Bloom filter sizing is math, not vibes.** $m = -n \ln p / (\ln 2)^2$; 1 B items at 0.1 % FPR is ≈ 1.8 GB.
- **Plan for the viral spike, not the steady state.** A single link can move 80 % of daily traffic in minutes; CDN-first design is non-negotiable.
- **Abuse defense is a continuous job, not a creation-time check.** Live-rescan known links; flip `is_active` when a destination turns bad.

## Appendix

### Prerequisites

- Distributed-systems fundamentals: replication, consistent hashing, quorum reads/writes.
- Database trade-offs: when SQL beats NoSQL and vice versa.
- HTTP redirect semantics — RFC 9110 §15.4.2 (301), §15.4.3 (302); RFC 9111 §4.2.2 (heuristic freshness).
- Caching strategies: TTL, eviction policies, hot-key behavior.

### Terminology

| Term                   | Definition                                                                   |
| ---------------------- | ---------------------------------------------------------------------------- |
| Base62                 | Encoding using `0-9 A-Z a-z` for URL-safe short codes                        |
| Snowflake ID           | Twitter's distributed ID format: timestamp + worker + sequence in 64 bits   |
| KGS                    | Key Generation Service — pre-allocates unique short codes                    |
| Bloom filter           | Probabilistic membership test; never says "no" wrong, can say "yes" wrong   |
| Consistent hashing     | Sharding scheme that minimizes data movement on cluster-membership changes  |
| CDN                    | Content Delivery Network — edge caching for global low latency              |
| Hot key                | A cache key receiving disproportionate traffic (viral links)                |

### References

- [Bitly — Lessons Learned Building a Distributed System That Handles 6 Billion Clicks a Month (2014)](https://highscalability.com/bitly-lessons-learned-building-a-distributed-system-that-han/) — primary source for scale numbers and SOA architecture pattern.
- [Bitly — NSQ: realtime distributed message processing at scale](https://word.bitly.com/post/33232969144/nsq) — origin of NSQ; useful baseline for async messaging design.
- [Twitter Engineering — Announcing Snowflake (2010)](https://blog.x.com/engineering/en_us/a/2010/announcing-snowflake) — original Snowflake design.
- [Snowflake ID — Wikipedia](https://en.wikipedia.org/wiki/Snowflake_ID) — concise reference for the 64-bit layout.
- [RFC 9110 — HTTP Semantics, §15.4.2 (301), §15.4.3 (302)](https://www.rfc-editor.org/rfc/rfc9110.html#name-301-moved-permanently)
- [RFC 9111 — HTTP Caching, §4.2.2 (Calculating Heuristic Freshness)](https://www.rfc-editor.org/rfc/rfc9111.html#name-calculating-heuristic-fresh)
- [Apache Cassandra — Counter columns (`COUNTER` data type)](https://cassandra.apache.org/doc/latest/cassandra/developing/cql/types.html)
- [Apache Cassandra — Leveled Compaction Strategy](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/lcs.html)
- [Google Web Risk API — Quotas and limits](https://docs.cloud.google.com/web-risk/quotas)
- [ClickHouse — Use materialized views](https://clickhouse.com/docs/best-practices/use-materialized-views) and [Choosing a partitioning key](https://clickhouse.com/docs/best-practices/choosing-a-partitioning-key)
- [AWS Database Blog — DynamoDB partitions, hot keys, and split-for-heat](https://aws.amazon.com/blogs/database/part-2-scaling-dynamodb-how-partitions-hot-keys-and-split-for-heat-impact-performance/)

[^bitly-scale]: [Bitly: Lessons Learned Building a Distributed System That Handles 6 Billion Clicks a Month](https://highscalability.com/bitly-lessons-learned-building-a-distributed-system-that-han/), High Scalability summary of a Bitly engineering presentation, July 2014.

[^snowflake-2010]: [Announcing Snowflake](https://blog.x.com/engineering/en_us/a/2010/announcing-snowflake), Twitter (now X) Engineering Blog, June 2010. The original announcement of the design.

[^snowflake-wiki]: [Snowflake ID](https://en.wikipedia.org/wiki/Snowflake_ID), Wikipedia: bit layout and Twitter's custom epoch.

[^discord-snowflake]: [Discord Developer Documentation — Snowflakes](https://discord.com/developers/docs/reference#snowflakes).

[^rfc9111-302]: [RFC 9111 §4.2.2 (Calculating Heuristic Freshness)](https://www.rfc-editor.org/rfc/rfc9111.html#name-calculating-heuristic-fresh) and [RFC 9110 §15.4.3 (302 Found)](https://www.rfc-editor.org/rfc/rfc9110.html#status.302). 301 responses are heuristically cacheable; 302 responses are cacheable only when the response includes explicit freshness information (e.g. `Cache-Control: max-age` or `Expires`).

[^cassandra-counter]: [Apache Cassandra — Data Types: counter](https://cassandra.apache.org/doc/latest/cassandra/developing/cql/types.html) on counter limitations; [Cassandra counter columns: nice in theory, hazardous in practice](https://ably.com/blog/cassandra-counter-columns-nice-in-theory-hazardous-in-practice), Ably Engineering, for a production-experience perspective on retry and replica-failure semantics.

[^cassandra-lcs]: [Apache Cassandra — Leveled Compaction Strategy](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/lcs.html). Note that Cassandra 5.0 introduces UCS (Unified Compaction Strategy); LCS remains valid for read-dominant workloads.

[^web-risk]: [Google Web Risk — Quotas and limits](https://docs.cloud.google.com/web-risk/quotas) and [Safe Browsing APIs (v4) Overview](https://developers.google.com/safe-browsing/v4) on the non-commercial restriction.

[^bloom-sizing]: Bloom-filter bit count $m = -\frac{n \ln p}{(\ln 2)^2}$ and optimal hash count $k = \frac{m}{n} \ln 2$. For $n = 10^9$ and $p = 0.001$: $m \approx 1.44 \times 10^{10}$ bits ($\approx 1.7$ GB), $k = 10$. See [Bloom filter calculator](https://hur.st/bloomfilter/) and the [Redis Bloom filter docs](https://redis.io/docs/latest/develop/data-types/probabilistic/bloom-filter/) bits-per-element table.

[^clickhouse-mv]: See [ClickHouse — Use materialized views](https://clickhouse.com/docs/best-practices/use-materialized-views) and the engine-specific docs for [`SummingMergeTree`](https://clickhouse.com/docs/engines/table-engines/mergetree-family/summingmergetree) and `AggregatingMergeTree`. `SummingMergeTree` only sums numeric columns on merge; non-additive aggregates such as `uniqExact` belong in `AggregatingMergeTree` with `*State` / `*Merge` functions.

[^clickhouse-best]: [Choosing a partitioning key](https://clickhouse.com/docs/best-practices/choosing-a-partitioning-key), ClickHouse documentation.

[^scylla-vs-cassandra]: [ScyllaDB vs. Apache Cassandra](https://www.scylladb.com/compare/scylladb-vs-apache-cassandra/), ScyllaDB. Vendor source — values are indicative, not independent benchmarks.

[^ddb-hot-partition]: [Scaling DynamoDB: how partitions, hot keys, and split-for-heat impact performance](https://aws.amazon.com/blogs/database/part-2-scaling-dynamodb-how-partitions-hot-keys-and-split-for-heat-impact-performance/), AWS Database Blog.

[^menlo-shortener-abuse]: [URL shortening allows threats to evade URL filtering and categorization tools](https://www.menlosecurity.com/blog/url-shortening-allows-threats-to-evade-url-filtering-and-categorization-tools), Menlo Security.
