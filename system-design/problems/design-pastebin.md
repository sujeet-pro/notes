---
title: "Design Pastebin: Text Sharing, Expiration, and Abuse Prevention"
description: "Designing a Pastebin-like text sharing service with collision-free URL generation, multi-tier storage with content deduplication, expiration strategies, and abuse prevention — all at sub-100ms read latency."
date: 2026-09-29
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep"]
---
# Design Pastebin: Text Sharing, Expiration, and Abuse Prevention

A text-sharing service like Pastebin looks like a weekend project: store a blob, hand back a short URL. The interesting parts are everything around that: generating IDs that never collide, keeping large bodies cheaply, expiring them correctly, and accepting arbitrary text from strangers without becoming a malware host. This design targets sub-100ms retrieval at a 10:1 read-to-write ratio.

```mermaid
%% Diagram: High-level architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Clients["Clients<br/>Web · CLI · API"]
    CDN["CDN edge<br/>(immutable paste cache)"]
    LB["Load balancer + WAF"]

    subgraph App["Application tier"]
        WRITE["Paste Write Service"]
        READ["Paste Read Service"]
        KGS["Key Generation Service"]
        SCAN["Abuse / Content Scanner"]
    end

    subgraph Async["Async tier"]
        QUEUE["Job queue"]
        HL["Highlight workers"]
        EXP["Expiration sweeper"]
    end

    subgraph Data["Storage tier"]
        REDIS["Redis cluster<br/>hot pastes + rate limits"]
        PG[("PostgreSQL<br/>metadata + key pool")]
        S3["Object storage<br/>compressed bodies + HTML"]
    end

    Clients --> CDN
    CDN -->|miss| LB
    LB --> WRITE & READ
    WRITE --> KGS
    WRITE --> SCAN
    WRITE --> PG
    WRITE --> S3
    WRITE --> QUEUE
    READ --> REDIS
    READ -->|cache miss| PG
    READ -->|cache miss| S3
    QUEUE --> HL
    HL --> S3
    EXP --> PG
    EXP --> S3
    EXP --> REDIS
```

*A CDN absorbs read traffic for immutable pastes, separate write and read services sit behind it, and highlighting and expiry run asynchronously.*

## Mental model

A paste service maps short unique URLs to text blobs. The design branches on three questions: how to generate IDs without collisions, where to keep potentially large bodies cheaply, and how to manage the lifecycle of ephemeral and permanent pastes.

| Decision        | Choice                                                  | Rationale                                                      |
| --------------- | ------------------------------------------------------- | -------------------------------------------------------------- |
| ID generation   | Key Generation Service (KGS) with Base62                | No collisions on the write path, O(1) key retrieval            |
| Content storage | Object storage (S3) for bodies, PostgreSQL for metadata | Independent scaling of blobs and queryable metadata            |
| Caching         | CDN → Redis → object storage                            | Pastes are immutable after creation                            |
| Compression     | zstd at write time                                      | Roughly 60-70% smaller text, fast to decompress                |
| Deduplication   | Optional, by SHA-256 content hash                       | Saves storage without leaking content existence through URLs   |
| Expiration      | Lazy check on read + active sweep                       | Reads stay correct even when cleanup is behind                 |

The costs of those choices:

- Object storage adds a network hop compared with keeping bodies in the database.
- Pre-generated keys are wasted when a server crashes.
- Compression costs CPU on every write.
- Expired pastes occupy storage until the next sweep, although they are never served.

## Requirements

### Functional Requirements

| Requirement          | Priority | Notes                                              |
| -------------------- | -------- | -------------------------------------------------- |
| Create paste         | Core     | Accept text content, return unique short URL       |
| Read paste           | Core     | Retrieve paste content by short URL                |
| Paste expiration     | Core     | Time-based (10min to never) and burn-after-read    |
| Syntax highlighting  | Core     | Server-side rendering with language detection      |
| Access control       | Core     | Public, unlisted, private (password-protected)     |
| Raw content endpoint | Core     | Plain-text retrieval for CLI/API consumers         |
| Content size limits  | Extended | Configurable max size (default 512 KB, paid 10 MB) |
| Paste editing        | Extended | Create new version, previous URL remains immutable |
| Paste forking        | Extended | Copy and modify another user's paste               |
| API access           | Extended | RESTful API with key-based auth                    |

### Non-Functional Requirements

| Requirement         | Target                      | Rationale                                             |
| ------------------- | --------------------------- | ----------------------------------------------------- |
| Availability        | 99.9% (3 nines)             | Text sharing is useful but not mission-critical       |
| Read latency        | p99 < 100ms                 | Fast rendering for developer workflows                |
| Write latency       | p99 < 500ms                 | Acceptable for paste creation (compression + storage) |
| Throughput (reads)  | 5K RPS                      | Headroom over the ~3K RPS viral burst estimated below |
| Throughput (writes) | 500 RPS                     | Generous headroom over the ~18 RPS peak               |
| Max paste size      | 512 KB (free), 10 MB (paid) | Prevents abuse while supporting real use cases        |
| Data durability     | 99.999999999% (11 nines)    | S3-grade durability for paste content                 |
| Paste URL length    | 7 characters (Pastebin.com uses 8) | Short enough to share verbally, large enough keyspace |

### Scale Estimation

**Users and traffic (Pastebin.com-scale reference):**

- Monthly Active Users (MAU): 10M
- Daily Active Users (DAU): 1M (10% of MAU)
- New pastes/day: 500K
- Read-to-write ratio: 10:1 (reads dominate, but not as extreme as URL shorteners)

**Traffic:**

- Reads/day: 500K × 10 = 5M reads/day
- Average read RPS: 5M / 86,400 ≈ 58 RPS
- Peak multiplier (3x): ~174 RPS
- Viral spike (50x single paste): ~3K RPS burst
- Writes: 500K / 86,400 ≈ 6 RPS average, ~18 RPS peak

**Storage:**

- Average paste size: 5 KB (code snippets, logs, config)
- Daily raw content: 500K × 5 KB = 2.5 GB/day
- After zstd compression (~65% reduction): 875 MB/day
- Yearly content: ~320 GB compressed
- 5-year retention: ~1.6 TB compressed content
- Metadata per paste: ~200 bytes (IDs, timestamps, flags)
- Yearly metadata: 500K × 365 × 200B ≈ 36 GB

**Key insight:** Storage is modest even at scale. The real challenges are ID generation without collisions, efficient expiration of hundreds of millions of pastes, and abuse prevention for a service that accepts arbitrary text from the internet.

## Design Paths

### Path A: Monolithic Storage (Database-Only)

**Best when:**

- Small to moderate scale (< 1M pastes)
- Simple operational requirements
- Paste size consistently small (< 10 KB)

**Architecture:**

```mermaid
%% Diagram: Path A — monolithic storage
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENT["Client"] --> API["API server"]
    API --> CACHE["Redis cache"]
    API --> DB[("PostgreSQL<br/>metadata + content as TEXT")]
```

*Path A: paste content lives inline as a TEXT column next to its metadata. One system to operate, but the database absorbs blob bloat as the corpus grows.*

**Key characteristics:**

- Paste content stored inline in database as `TEXT` column
- Single data store for metadata and content
- Simpler operational model (one system to back up, monitor, scale)

**Trade-offs:**

- ✅ Simplest deployment and operations
- ✅ Transactional consistency between metadata and content
- ✅ No additional network hop for content retrieval
- ❌ Database bloat as paste volume grows (impacts query performance on metadata)
- ❌ Expensive storage (RDS gp3 per-GB cost is ~5× S3 Standard, ~10× with Multi-AZ)
- ❌ Backup and replication transfer large blobs unnecessarily
- ❌ Cannot independently scale storage and compute

**Real-world example:** dpaste stores content directly in the database via Django ORM. Works well at dpaste's scale but would strain at Pastebin's millions.

### Path B: Split Storage (Metadata DB + Object Storage)

**Best when:**

- Moderate to large scale (1M+ pastes)
- Variable paste sizes (1 KB to 10 MB)
- Cost optimization matters
- Independent scaling of storage and query layers needed

**Architecture:**

```mermaid
%% Diagram: Path B — split storage (metadata DB + object storage)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENT["Client"] --> API["API server"]
    API --> CACHE["Redis cache<br/>(hot deserialized pastes)"]
    API --> META[("PostgreSQL<br/>metadata only")]
    API --> S3["Object storage<br/>compressed paste bodies"]
```

*Path B: PostgreSQL holds queryable metadata; object storage holds compressed paste bodies; Redis fronts hot reads. Each tier scales on its own pricing and throughput curve.*

**Key characteristics:**

- Metadata (paste_id, created_at, expires_at, visibility, content_hash) in PostgreSQL
- Paste content stored as compressed objects in S3, keyed by paste_id
- Content hash stored in metadata for deduplication lookups
- Redis caches deserialized hot pastes

**Trade-offs:**

- ✅ S3 Standard sits at roughly [\$0.023/GB-month](https://aws.amazon.com/s3/pricing/) versus ~\$0.115/GB-month for RDS gp3 storage — about 5× cheaper before tiering
- ✅ S3 scales to exabytes without provisioning
- ✅ Database stays lean—fast metadata queries, small backups
- ✅ CDN can serve S3 objects directly for raw content
- ❌ Extra network hop on cache miss (API → S3)
- ❌ No transactional consistency between metadata and content writes
- ❌ Two systems to operate

**Real-world example:** GitHub Gists keep content in Git repositories, with discovery features such as stars and search outside them.

### Path C: Content-Addressable Storage

**Best when:**

- High duplication rate (logs, error dumps, config files)
- Storage cost is the dominant concern
- Acceptable to trade write complexity for storage savings

**Architecture:**

```mermaid
%% Diagram: Path C — content-addressable storage
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENT["Client"] --> API["API server"]
    API --> HASH["SHA-256 of content"]
    HASH --> CHECK{"Hash already<br/>in object store?"}
    CHECK -->|yes| REUSE["Reuse existing blob<br/>(refcount++)"]
    CHECK -->|no| STORE["Write new blob"]
    REUSE --> META[("PostgreSQL<br/>paste_id → content_hash")]
    STORE --> META
```

*Path C: blobs are keyed by the SHA-256 of their content, not by paste_id. Identical pastes share storage automatically; deletion needs reference counting.*

**Key characteristics:**

- Content stored by SHA-256 hash, not by paste_id
- Multiple paste_ids can reference the same content blob
- Deduplication is automatic—identical pastes share storage
- Paste URL is a separate opaque ID (not the content hash)

**Trade-offs:**

- ✅ Automatic deduplication (significant savings if many identical pastes)
- ✅ Content integrity verification built-in
- ❌ Deletion complexity: cannot delete a blob until all referencing pastes expire
- ❌ Reference counting adds write-path complexity
- ❌ Content existence leakage if paste URL were the hash (mitigated by using opaque IDs)
- ❌ Negligible savings if duplication rate is low

### Path Comparison

| Factor                    | Monolithic (A)   | Split Storage (B) | Content-Addressable (C) |
| ------------------------- | ---------------- | ----------------- | ----------------------- |
| Operational complexity    | Low              | Medium            | High                    |
| Storage cost at scale     | High             | Low               | Lowest (with dedup)     |
| Read latency (cache miss) | Lowest (one hop) | Medium (two hops) | Medium (two hops)       |
| Write consistency         | ACID             | Eventual          | Eventual                |
| Independent scaling       | No               | Yes               | Yes                     |
| Max practical scale       | ~10M pastes      | Billions          | Billions                |
| Deduplication             | None             | Optional          | Native                  |

### Why split storage

The rest of this design uses **Path B (split storage)**, with optional content-addressable deduplication, because:

1. It matches the scale profile of real paste services (hundreds of millions of pastes)
2. Cost-effective storage is critical when accepting arbitrary content from the internet
3. Split architecture allows CDN to serve raw paste content directly from S3
4. Deduplication can be layered on without architectural changes

## High-Level Design

### Paste Write Service

Accepts text content, compresses it, stores it in S3, and persists metadata.

**Write flow:**

```mermaid
%% Diagram: Paste creation sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant API as API server
    participant KGS as Key Gen Service
    participant S3 as Object storage
    participant DB as PostgreSQL
    participant Q as Job queue

    C->>API: POST /api/v1/pastes {content, expiration, visibility}
    API->>API: Validate (size, rate limit, scan)
    API->>KGS: Pull next key from local batch
    KGS-->>API: paste_id = "aB3kF9x"
    API->>API: zstd compress content
    API->>API: SHA-256 hash (for dedup + integrity)
    API->>S3: PUT /pastes/aB3kF9x.zst
    S3-->>API: 200 OK
    API->>DB: INSERT metadata (paste_id, content_hash, expires_at, visibility)
    DB-->>API: row inserted
    API->>Q: Enqueue syntax-highlight job
    API-->>C: 201 {paste_id, url, expires_at}
```

*The body is uploaded before the metadata row is written. A failed insert leaves an orphaned object, which is cheaper to clean up than a row pointing at nothing.*

**Design decisions:**

| Decision            | Choice                       | Rationale                                                                                                |
| ------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------- |
| Compression         | zstd (level 3) at write time | ~65% reduction on general text; fast decompression; dictionary support for similar content                        |
| Write ordering      | S3 first, then DB            | If DB write fails, orphaned S3 object is cleaned up by periodic sweep—cheaper than inconsistent metadata |
| Syntax highlighting | Async via queue              | Highlighting large pastes (10 MB) can take seconds; don't block the write response                       |
| Content hash        | SHA-256, stored in metadata  | Enables optional dedup without coupling to content-addressable storage                                   |

### Paste Read Service

The hot path. Retrieves paste content via multi-tier cache.

**Read flow:**

```mermaid
%% Diagram: Paste read with multi-tier cache
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant CDN as CDN edge
    participant API as Read service
    participant R as Redis
    participant DB as PostgreSQL
    participant S3 as Object storage

    C->>CDN: GET /aB3kF9x
    alt CDN hit
        CDN-->>C: 200 (cached page)
    else CDN miss
        CDN->>API: GET /aB3kF9x
        API->>R: GET paste:aB3kF9x
        alt Redis hit
            R-->>API: metadata + content
        else Redis miss
            API->>DB: SELECT metadata by id
            DB-->>API: metadata
            break expired, deleted or wrong password
                API-->>C: 410 Gone or 403 Forbidden
            end
            API->>S3: GET pastes/aB3kF9x.zst
            S3-->>API: compressed body
            API->>API: zstd decompress
            API->>R: SET if cacheable, TTL min(1h, time to expiry)
        end
        API-->>CDN: 200 content + metadata
        CDN-->>C: 200 rendered page
    end
```

*Only public and unlisted pastes enter Redis. Password-protected and burn-after-read pastes always go to the database, and the Redis TTL never outlives the paste.*

**Cache tiers.** The latencies and hit rates are design assumptions, not measurements.

| Tier | Typical p50 | Hit rate (target) | What it stores |
| :--- | ---: | ---: | :--- |
| CDN edge | ~5 ms | 95% (viral pastes) | Rendered HTML and raw bodies, keyed by full URL |
| Redis cluster | ~1 ms | 80% of CDN misses | Decompressed content + metadata for the recent working set |
| PostgreSQL | ~5 ms | 100% of Redis misses | Authoritative metadata; gates expiry, visibility, password |
| Object storage | ~30 ms | cold | Compressed canonical body; only fetched on Redis miss |

A read that misses every tier costs about 40 ms before rendering, well inside the 100 ms p99 budget. A viral paste pinned at the CDN never touches the origin.

**Caching rules:**

- **Immutable content allows aggressive caching.** A paste never changes after creation, so its representation can be served with `Cache-Control: public, max-age=86400, s-maxage=300, immutable`. `immutable`, defined in [RFC 8246](https://datatracker.ietf.org/doc/html/rfc8246), stops browsers revalidating a fresh response; `s-maxage` keeps the CDN copy short-lived. Expiration, deletion and visibility still apply: cap both ages at the seconds left until `expires_at`, send `no-store` for password-protected pastes so a shared cache cannot serve them without the password, and invalidate the CDN on deletion. Copies already in browser caches cannot be recalled.
- **Burn-after-read bypasses all caches.** These pastes come straight from the origin with `Cache-Control: no-store`.
- **A Bloom filter of existing IDs** (for example with RedisBloom), updated on create, rejects most requests for IDs that do not exist before they reach PostgreSQL, so a flood of random URLs stays cheap.

### Expiration Service

Handles time-based paste expiration and burn-after-read.

**Hybrid expiration strategy:**

1. **Lazy check on read:** Every read checks `expires_at` before serving content. Expired pastes return `410 Gone`. This guarantees readers never see expired content even when the sweep is behind.
2. **Active sweep:** A background job runs every hour and reclaims the object-store bytes of expired, deleted and burned pastes.

```mermaid
%% Diagram: Active expiration sweep
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CRON as Hourly cron
    participant SWEEP as Expiration sweeper
    participant DB as PostgreSQL
    participant S3 as Object storage
    participant R as Redis

    CRON->>SWEEP: trigger
    loop until empty (LIMIT 10k per batch)
        SWEEP->>DB: SELECT id, blob_key FROM pastes<br/>WHERE purged_at IS NULL AND<br/>(expires_at < NOW() OR deleted_at IS NOT NULL)<br/>LIMIT 10000
        DB-->>SWEEP: batch of dead pastes
        SWEEP->>S3: DELETE body and highlighted HTML
        S3-->>SWEEP: 204 No Content
        SWEEP->>R: DEL paste:{id}
        SWEEP->>DB: UPDATE pastes SET purged_at = NOW(),<br/>deleted_at = COALESCE(deleted_at, NOW())<br/>WHERE id = ANY($batch)
        DB-->>SWEEP: rows updated
    end
    Note over SWEEP,DB: Lazy read check still enforces<br/>expiry between sweeps, so a paste<br/>that expires mid-cycle still returns 410.
```

Objects are deleted before `purged_at` is set, so a crash mid-batch just means the next run repeats the deletes, which S3 accepts for objects that are already gone. The reverse order would mark rows purged while their objects still exist, orphaning storage you keep paying for. If a read finds a row whose object is missing, it returns `410 Gone`.

**Burn-after-read implementation:**

```mermaid
%% Diagram: Burn-after-read with row lock
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant API as Read service
    participant DB as PostgreSQL
    participant S3 as Object storage

    C->>API: GET /aB3kF9x
    API->>DB: BEGIN
    API->>DB: SELECT row FOR UPDATE
    DB-->>API: burn_after_read=true, deleted_at=null
    API->>DB: UPDATE read_count=1, deleted_at=NOW()
    API->>S3: GET /pastes/aB3kF9x.zst
    S3-->>API: compressed content
    API->>DB: COMMIT
    API->>S3: DELETE /pastes/aB3kF9x.zst (async)
    API-->>C: 200 {content} (Cache-Control: no-store)
    Note over API,DB: Concurrent readers see deleted_at != null<br/>and receive 410 Gone
```

**Race condition handling:** The `SELECT ... FOR UPDATE` acquires a row-level lock per [PostgreSQL's locking semantics](https://www.postgresql.org/docs/current/sql-select.html#SQL-FOR-UPDATE-SHARE). If two concurrent readers hit the same burn-after-read paste, only the first gets the content; the second blocks until the first commits, then sees `deleted_at IS NOT NULL` and receives [`410 Gone`](https://datatracker.ietf.org/doc/html/rfc9110#name-410-gone). Exactly one request gets the content. If the async object delete fails, the sweep catches it because `purged_at` is still empty.

> [!WARNING]
> "One request" is not "one human". Chat apps and mail scanners fetch links to build previews, and a plain `GET` would burn the paste before the recipient clicks it. Serve an interstitial page and reveal the content only after an explicit `POST`.

### Content Scanner

Public paste services attract three kinds of abuse that deserve different responses:

| Class | Detector | Response |
| :--- | :--- | :--- |
| Known illegal content (CSAM) | Hash matching against industry lists such as [NCMEC's](https://www.missingkids.org/); perceptual hashing if the service accepts images, including base64 blobs | Block on write, report to NCMEC, retain what the law requires |
| Credential and key leaks | Regex and entropy scanners ([trufflehog](https://github.com/trufflesecurity/trufflehog)-style patterns) | Quarantine and notify the secret's issuer so verified secrets can be revoked |
| Spam, phishing, malware droppers | Reputation feeds, URL classifiers, ML on payload features | Throttle the sender, soft-delete after review |

Scanning runs in two stages:

1. **On the write path:** cheap checks only. The content hash is looked up in a known-bad blocklist and secret patterns are matched.
2. **From the queue:** slower classification. A flagged paste is quarantined, visible only to its creator until a human reviews it; confirmed abuse is deleted and the account flagged.

> [!IMPORTANT]
> Burn-after-read and password-protected pastes make after-the-fact moderation much harder. Pastebin.com shipped both in 2020 and was [criticised by the security community](https://www.zdnet.com/article/pastebin-adds-burn-after-read-and-password-protected-pastes-to-the-dismay-of-the-infosec-community/) for it. Treat them as policy choices, not just UX features: they push the moderation burden onto write-time scanning.

**Rate limiting tiers:**

| Tier                 | Limit               | Scope       |
| -------------------- | ------------------- | ----------- |
| Anonymous            | 10 pastes/hour      | Per IP      |
| Authenticated (free) | 60 pastes/hour      | Per API key |
| Authenticated (paid) | 600 pastes/hour     | Per API key |
| Read (all tiers)     | 300 requests/minute | Per IP      |

## API Design

### Create Paste

**Endpoint:** `POST /api/v1/pastes`

**Request:**

```json
{
  "content": "string (max 512KB / 10MB for paid)",
  "title": "string | null (max 100 chars)",
  "language": "string | null (e.g., 'python', 'json')",
  "expiration": "10m | 1h | 1d | 1w | 1mo | 6mo | 1y | never | burn_after_read",
  "visibility": "public | unlisted | private",
  "password": "string | null (required if visibility = 'private')"
}
```

**Response (201 Created):**

```json
{
  "id": "aB3kF9x",
  "url": "https://paste.example.com/aB3kF9x",
  "raw_url": "https://paste.example.com/raw/aB3kF9x",
  "title": "My Snippet",
  "language": "python",
  "created_at": "2025-01-15T10:30:00Z",
  "expires_at": "2025-01-22T10:30:00Z",
  "visibility": "unlisted",
  "size_bytes": 2048
}
```

**Error responses:**

- `400 Bad Request` — Content too large, invalid expiration, missing required fields
- `401 Unauthorized` — Invalid or missing API key (for authenticated endpoints)
- `429 Too Many Requests` — Rate limit exceeded. Response includes `Retry-After` header

### Read Paste

**Endpoint:** `GET /api/v1/pastes/{id}`

**Response (200 OK):**

```json
{
  "id": "aB3kF9x",
  "title": "My Snippet",
  "content": "def hello():\n    print('world')",
  "language": "python",
  "highlighted_html": "<pre><code>...</code></pre>",
  "created_at": "2025-01-15T10:30:00Z",
  "expires_at": "2025-01-22T10:30:00Z",
  "visibility": "unlisted",
  "size_bytes": 2048,
  "views": 42
}
```

**Error responses:**

- `404 Not Found` — Paste does not exist
- `410 Gone` — Paste has expired or been burned
- `403 Forbidden` — Private paste, password required (provide via `X-Paste-Password` header)

`views` is approximate: CDN hits never reach the origin, so count them from CDN logs.

### Read Raw Content

**Endpoint:** `GET /api/v1/pastes/{id}/raw`

Returns plain text (`Content-Type: text/plain; charset=utf-8`). No JSON wrapping. Designed for `curl`, piping, and CLI tooling.

**Cache headers for raw content:**

```http
Cache-Control: public, max-age=86400, immutable
ETag: "sha256:<content_hash>"
X-Content-Type-Options: nosniff
```

For pastes that expire, cap `max-age` at the remaining lifetime.

Paste bodies are attacker-controlled. Besides `nosniff`, escape them in the HTML view, set a restrictive `Content-Security-Policy`, and consider serving raw content from a separate cookieless domain, so that a pasted HTML or script file can never run with your site's origin.

For burn-after-read and password-protected pastes:

```http
Cache-Control: no-store
```

### List User's Pastes

**Endpoint:** `GET /api/v1/users/me/pastes?cursor={cursor}&limit=20`

**Pagination:** Cursor-based using `created_at` timestamp. Offset-based pagination degrades at high page numbers because the database must scan and discard all preceding rows.

**Response (200 OK):**

```json
{
  "pastes": [
    {
      "id": "aB3kF9x",
      "title": "My Snippet",
      "language": "python",
      "created_at": "2025-01-15T10:30:00Z",
      "expires_at": "2025-01-22T10:30:00Z",
      "visibility": "unlisted",
      "size_bytes": 2048,
      "views": 42
    }
  ],
  "next_cursor": "2025-01-14T08:00:00Z",
  "has_more": true
}
```

### Delete Paste

**Endpoint:** `DELETE /api/v1/pastes/{id}`

**Response:** `204 No Content`

Soft-deletes the paste (sets `deleted_at`), removes the Redis entry and invalidates the CDN. The sweep removes the object later. Anonymous pastes have no account to authorise deletion, so the create call should return a one-time deletion token (store only its hash).

## Data Modeling

### Paste Metadata Schema

**Primary store:** PostgreSQL (ACID guarantees for metadata, rich querying for user dashboards and admin tooling)

```sql title="schema.sql" collapse={1-2}
-- Paste metadata (content stored in S3)
-- Indexes designed for the three hot query patterns: by ID, by user, by expiration

CREATE TABLE pastes (
    id          VARCHAR(8) PRIMARY KEY,     -- KGS-generated Base62 key
    user_id     UUID REFERENCES users(id),  -- NULL for anonymous pastes
    title       VARCHAR(100),
    language    VARCHAR(30),                -- Detected or user-specified
    visibility  VARCHAR(10) DEFAULT 'unlisted'
                CHECK (visibility IN ('public', 'unlisted', 'private')),
    password_hash VARCHAR(60),              -- bcrypt hash, NULL if not private

    -- Content metadata (content itself lives in S3)
    blob_key        VARCHAR(100) NOT NULL,  -- object key; shared between rows if dedup is on
    content_hash    CHAR(64) NOT NULL,      -- SHA-256 of raw content
    size_bytes      INT NOT NULL,
    compressed_size INT NOT NULL,

    -- Lifecycle
    burn_after_read BOOLEAN DEFAULT FALSE,
    highlighted_at  TIMESTAMPTZ,            -- set by the highlight worker
    read_count      INT DEFAULT 0,
    expires_at      TIMESTAMPTZ,            -- NULL = never expires
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    deleted_at      TIMESTAMPTZ,            -- Soft delete
    purged_at       TIMESTAMPTZ             -- set once the object is removed
);

-- Lookup by ID (primary key handles this)

-- User's pastes, newest first (for dashboard)
CREATE INDEX idx_pastes_user
    ON pastes(user_id, created_at DESC)
    WHERE deleted_at IS NULL;

-- Sweep: expired or deleted pastes whose objects still exist
CREATE INDEX idx_pastes_expiry
    ON pastes(expires_at)
    WHERE expires_at IS NOT NULL AND purged_at IS NULL;

CREATE INDEX idx_pastes_deleted
    ON pastes(deleted_at)
    WHERE deleted_at IS NOT NULL AND purged_at IS NULL;

-- Deduplication lookup: find pastes with same content
CREATE INDEX idx_pastes_content_hash
    ON pastes(content_hash);
```

### S3 Object Layout

```text
s3://paste-content/
├── pastes/
│   ├── aB3kF9x.zst          # Compressed paste content
│   ├── kL9mP2q.zst
│   └── ...
└── highlighted/
    ├── aB3kF9x.html          # Pre-rendered syntax-highlighted HTML
    └── ...
```

**Object naming:** the paste ID is the S3 key. S3 supports [at least 3,500 writes and 5,500 reads per second per partitioned prefix](https://docs.aws.amazon.com/AmazonS3/latest/userguide/optimizing-performance.html), and since 2018 randomised prefixes are no longer needed for performance. A sharp spike can still return `503 Slow Down` while S3 repartitions, so retry with backoff. Random KGS IDs spread keys out anyway.

### Database Selection Matrix

| Data Type           | Store                    | Rationale                                                                             |
| ------------------- | ------------------------ | ------------------------------------------------------------------------------------- |
| Paste metadata      | PostgreSQL               | ACID, complex queries (user dashboards, admin search), partial indexes for expiration |
| Paste content       | S3                       | Unlimited scale, \$0.023/GB, 11 nines durability, CDN-friendly                         |
| Highlighted HTML    | S3                       | Large generated content, immutable, cacheable                                         |
| Hot paste cache     | Redis Cluster            | Sub-ms reads, TTL-based eviction, LRU for memory management                           |
| Rate limit counters | Redis                    | Atomic increments, sliding window via sorted sets                                     |
| KGS key pool        | PostgreSQL (or DynamoDB) | Atomic batch allocation with row-level locking                                        |
| User accounts       | PostgreSQL               | Relational data, auth queries                                                         |

### Sharding Strategy

At Pastebin scale (~180M pastes/year), a single PostgreSQL instance handles the metadata comfortably (36 GB/year metadata). Vertical scaling with read replicas is sufficient.

**When to shard:** when metadata outgrows what you can comfortably back up and vacuum on one node (say ~500 GB), or writes exceed what one primary can absorb. Both limits depend heavily on hardware, so load-test rather than trusting a rule of thumb. Then:

- **Shard key:** `paste_id` (hash-based). Distributes uniformly because KGS generates random keys.
- **User-scoped queries:** User dashboard queries (`WHERE user_id = ?`) would span all shards. Mitigate with a denormalized user → paste_ids mapping table or application-level scatter-gather.
- **Expiration sweep:** Each shard runs its own sweep independently.

## Low-Level Design

### Key Generation Service

The KGS decouples ID generation from the write path: it pre-generates random 7-character Base62 keys, and application servers hand them out from memory.

#### Approach Comparison

**Option 1: Auto-increment + Base62**

- Database assigns sequential ID, application Base62-encodes it
- Pros: Simplest, guaranteed unique
- Cons: Single point of failure, sequential = predictable (enumerable), doesn't scale horizontally
- Best when: Single-server deployment

**Option 2: MD5/SHA hash truncation**

- Hash(content + salt), take first 7 Base62 characters
- Pros: Content-derived (same content = same hash if desired), no coordinator
- Cons: Birthday problem. With $N = 62^7 \approx 3.52 \times 10^{12}$ buckets, the approximation $p \approx n^2 / (2N)$ gives a 1% collision probability around 265 K pastes, and the exact form $1 - e^{-n^2/(2N)}$ reaches 50% around 2.2 M pastes — well inside Pastebin-scale traffic. Collisions then need write-path retry logic.
- Best when: Deduplication is the primary goal

**Option 3: Snowflake ID + Base62**

- [Twitter Snowflake](https://en.wikipedia.org/wiki/Snowflake_ID) packs a 41-bit millisecond timestamp + 10-bit machine id + 12-bit sequence into 64 bits (1 sign bit unused), giving up to 4,096 ids per worker per millisecond
- Pros: Time-ordered, no central coordinator, ~4M ids/second per worker
- Cons: 64 bits encoded in Base62 needs 11 characters (`⌈64 / log₂(62)⌉`), so URLs are longer than the 7-char target; the embedded timestamp also leaks creation time and worker assignment
- Best when: Time-ordering is valuable for downstream analytics or chronological iteration, and slightly longer URLs are acceptable

**Option 4: NanoID-style random IDs at write time**

- Generate a CSPRNG-backed URL-safe id inline on the write path (the [NanoID reference implementation](https://github.com/ai/nanoid) generates 21-character ids from the 64-symbol alphabet `A-Za-z0-9_-`)
- Pros: No coordinator, no separate service, library exists for every runtime
- Cons: Either accept a longer URL (NanoID's default 21 chars give 126 random bits) or shrink the id to 7-9 chars and re-introduce the birthday problem with explicit collision-retry on insert
- Best when: A small project that does not want to operate a key service; tolerable to retry on `INSERT … ON CONFLICT` collisions at the chosen id length

**Option 5: Pre-generated Key Service (KGS)**

- Offline process generates random 7-character Base62 strings, stores in pool
- Pros: Zero collision, O(1) retrieval, decoupled, predictable key length
- Cons: Requires separate service, wastes keys on crashes
- Best when: Short predictable-length URLs, high write throughput

**Chosen approach:** KGS (Option 5)

**Rationale:** Paste URLs must be short (7 characters) and unpredictable (no enumeration). KGS achieves both while eliminating collision handling from the write path entirely. The keyspace (62^7 = 3.52 trillion) is practically inexhaustible.

#### Keyspace

- 7-character Base62: 62^7 = 3.52 trillion keys
- At 500K pastes/day (182.5M a year), exhaustion takes about 19,000 years

Exhaustion is not the risk; guessing is. Unlisted pastes are protected only by their ID being hard to guess. After five years, about 912M keys are in use, so roughly one random guess in 3,900 hits a paste (fewer if most have expired). Rate-limit 404s per client, and use longer IDs if unlisted content matters.

#### Batch allocation

Each application server claims 1,000 keys on startup and assigns them from memory, so creating a paste needs no extra database round trip.

```mermaid
%% Diagram: KGS pool and batch allocation
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Generator["Offline generator (cron)"]
        GEN["Random 7-char Base62"]
        DEDUP["Reject duplicates<br/>against used-key set"]
    end

    subgraph Pool["Key pool (PostgreSQL or DynamoDB)"]
        AVAIL["available<br/>(buffer ~10M)"]
        ALLOC["allocated<br/>(per-server batches)"]
    end

    subgraph Servers["App servers"]
        APP1["Server 1<br/>local cache: 1k keys"]
        APP2["Server 2<br/>local cache: 1k keys"]
        APP3["Server 3<br/>local cache: 1k keys"]
    end

    GEN --> DEDUP --> AVAIL
    AVAIL -->|FOR UPDATE SKIP LOCKED<br/>batch of 1000| ALLOC
    ALLOC --> APP1
    ALLOC --> APP2
    ALLOC --> APP3
    APP1 -.->|graceful shutdown<br/>returns unused keys| AVAIL
    APP2 -.-> AVAIL
    APP3 -.-> AVAIL
```

**Batch allocation query (PostgreSQL):**

```sql title="allocate_keys.sql"
-- Atomically claim a batch of keys for an app server
WITH batch AS (
    SELECT key FROM key_pool
    WHERE status = 'available'
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
)
UPDATE key_pool
SET status = 'allocated', allocated_to = 'server-1', allocated_at = NOW()
WHERE key IN (SELECT key FROM batch)
RETURNING key;
```

`FOR UPDATE SKIP LOCKED` lets many servers claim batches concurrently without blocking each other.

#### Failure handling

- **Application server crash:** its unused keys (up to 1,000) are lost. Against 3.52 trillion, that is noise. On a graceful shutdown they go back to the pool.
- **KGS or pool unavailable:** servers keep issuing from their local buffer. Alert well before it empties, for example below 100 keys.
- **Duplicates:** the generator inserts into the pool with a unique constraint and rejects keys already used.

### Compression and deduplication

Bodies are compressed with zstd at level 3 before upload, and the object is stored with a matching `Content-Encoding`. Very small pastes (under about 256 bytes) gain nothing and can be stored as they are.

Deduplication is optional. If the SHA-256 of a new paste already exists, skip the upload and point the new row's `blob_key` at the existing object. This brings Path C's bookkeeping with it: the sweeper may delete an object only when no unpurged row references it, and that check has to be serialised against new writes of the same hash, or a fresh paste can end up pointing at a deleted object.

#### Compression Benchmarks on Text Content

Figures from the [zstd README benchmarks](https://github.com/facebook/zstd#benchmarks) (Silesia corpus, Core i7-9700K), all at level 1. Higher levels trade speed for ratio, and small pastes compress less than a large corpus, so benchmark your own data.

| Algorithm       | Ratio (Silesia)        | Compress speed | Decompress speed | Notes             |
| --------------- | ---------------------- | -------------- | ---------------- | ----------------- |
| zlib 1.3.1 -1   | 2.74 (~64% reduction)  | 105 MB/s       | 390 MB/s         | Universal support |
| zstd 1.5.7 -1   | 2.90 (~65% reduction)  | 510 MB/s       | 1,550 MB/s       | Fastest of three  |
| Brotli 1.1.0 -1 | 2.88 (~65% reduction)  | 290 MB/s       | 425 MB/s         | Similar ratio     |

**Why zstd over Brotli:** Write latency matters for paste creation. In the level-1 figures above, zstd matches Brotli's ratio while compressing about 1.8× faster and decompressing about 3.6× faster, and the zstd README notes that its decompression speed stays roughly the same across levels. For a write-path operation that reads the same text back many times, this trade-off strongly favors zstd. zstd also has [first-class dictionary support](https://github.com/facebook/zstd#the-case-for-small-data-compression) for repetitive payloads, useful if the paste corpus skews toward log dumps or stack traces.

### Syntax Highlighting

#### Async Highlighting Pipeline

Syntax highlighting is CPU-intensive for large pastes. Running it synchronously on the write path would spike p99 write latency.

**Flow:**

1. Paste created → metadata and raw content stored
2. Message enqueued: `{paste_id, language, size_bytes}`
3. Highlight worker dequeues, retrieves raw content from S3
4. Runs highlighting (Shiki, or Pygments / Chroma outside JavaScript)
5. Stores rendered HTML to `s3://paste-content/highlighted/{paste_id}.html`
6. Updates metadata: `highlighted_at = NOW()`

**First-read before highlighting completes:** If a user reads a paste before highlighting finishes, the read service returns raw content with client-side highlighting as a fallback. The library choice matters here: [Highlight.js](https://highlightjs.org/) and [Prism](https://prismjs.com/) are far lighter than Shiki and run cheaply in the browser (Highlight.js can auto-detect the language; Prism needs it specified); [Shiki](https://shiki.style/) ships VS Code's exact TextMate grammars via Oniguruma (WebAssembly) and produces more accurate output but is heavier, so it belongs on the server.[^shiki-cmp] A sensible split is Shiki (or Pygments / Chroma) on the worker for the canonical HTML, and Highlight.js on the page as the bridge until that HTML lands.

[^shiki-cmp]: See the [Shiki documentation](https://shiki.style/guide/) for the TextMate grammar engine and the [chsm.dev side-by-side benchmark](https://chsm.dev/blog/2025/01/08/comparing-web-code-highlighters) of Shiki, Prism, and Highlight.js on a fixed corpus.

**Language detection:** If the user doesn't specify a language, the worker attempts detection using file extension heuristics, shebang lines, and statistical classifiers (similar to GitHub's [Linguist](https://github.com/github-linguist/linguist)). Fallback: plain text.

## Frontend Considerations

### Rendering large pastes

**Problem:** Pastes can be up to 10 MB of text. Rendering this as syntax-highlighted HTML in the browser generates a massive DOM tree (millions of nodes for large files).

**Solution: virtualised rendering for large pastes** (the size thresholds are starting points to tune):

- Pastes < 100 KB: Render full highlighted HTML (reasonable DOM size)
- Pastes 100 KB–1 MB: Virtual scrolling—only render visible lines plus buffer (~100 lines visible, ~200 rendered)
- Pastes > 1 MB: Show first 1,000 lines with "Load more" or "Download raw" option

**Implementation:**

- Virtual scrolling using a library like `@tanstack/virtual`
- Each "row" is a highlighted line of code
- Line numbers are `position: sticky` for scroll synchronization
- Virtualisation breaks the browser's find-in-page, so provide in-paste search (run it in a web worker to keep the main thread free)

### Viewer state

```typescript title="paste-viewer-state.ts" collapse={1-3, 18-25}
// State management for the paste viewer component
// Separates server data from ephemeral UI state

interface PasteViewerState {
  // Server data (from API response)
  paste: {
    id: string
    content: string
    highlightedHtml: string | null // null = highlighting in progress
    language: string
    lineCount: number
  }

  // UI state (ephemeral, not persisted)
  ui: {
    wordWrap: boolean
    showLineNumbers: boolean
    selectedLines: Set<number> // For line range selection (e.g., #L5-L10)
    searchQuery: string
    searchMatches: number[] // Line numbers with matches
    currentMatchIndex: number
  }
}
```

**Why this separation:** Server data is immutable after fetch (paste content never changes). UI state is ephemeral and driven entirely by user interaction. Separating them prevents unnecessary re-renders when toggling UI options.

### Line range selection

Paste services commonly support linking to specific lines (e.g., `paste.example.com/aB3kF9x#L5-L10`).

**Implementation:**

- Parse URL fragment on load to determine initial selection
- Click on line number selects that line, Shift+Click extends selection
- Update URL fragment without triggering navigation (using `history.replaceState`)
- Scroll to selected line on initial load

### One request per page load

The read endpoint returns metadata, content and `highlighted_html` together. If `highlighted_html` is `null` because the worker has not finished, the page highlights on the client with Highlight.js instead of showing a spinner. CLI consumers use the raw endpoint and skip JSON entirely.

## Infrastructure Design

### Cloud-Agnostic Architecture

#### Object Storage

**Concept:** Durable blob storage for paste content

**Requirements:**

- 11 nines durability (cannot lose paste content)
- Low cost per GB (most content is cold)
- CDN integration for direct edge serving
- Lifecycle policies for storage tiering

**Open-source options:**

- MinIO — S3-compatible, but its community repository is [no longer maintained](https://github.com/minio/minio)
- Ceph RADOS Gateway — S3-compatible, complex operations

**Managed options:**

- AWS S3, GCS (Google Cloud Storage), Azure Blob Storage

#### Cache Layer

**Concept:** In-memory cache for hot paste content

**Requirements:**

- Sub-millisecond reads
- TTL-based eviction
- LRU eviction when memory is full
- Cluster mode for horizontal scaling

**Options:**

- Redis Cluster — Rich data structures, Lua scripting for atomic operations
- Memcached — Simpler, multi-threaded, no persistence
- Valkey — open-source fork of Redis, protocol-compatible

#### Message Queue

**Concept:** Async job processing for syntax highlighting and content scanning

**Requirements:**

- At-least-once delivery
- Dead letter queue for failed jobs
- Visibility timeout (prevent duplicate processing)

**Options:**

- Redis Streams — Simple, good for moderate throughput
- RabbitMQ — Feature-rich, moderate scale
- Apache Kafka — High throughput, overkill for this use case unless analytics pipeline is added

### AWS Reference Architecture

#### Compute

| Component         | Service              | Configuration                               |
| ----------------- | -------------------- | ------------------------------------------- |
| API servers       | ECS Fargate          | Auto-scaling 2-20 tasks, 1 vCPU / 2 GB each |
| Highlight workers | ECS Fargate (Spot)   | Cost-optimized, tolerant of interruption    |
| Expiration cron   | EventBridge + Lambda | Hourly trigger, 15-min timeout              |
| KGS generator     | Lambda (scheduled)   | Daily batch generation                      |

#### Data Stores

| Data           | Service                      | Rationale                               |
| -------------- | ---------------------------- | --------------------------------------- |
| Paste metadata | RDS PostgreSQL (Multi-AZ)    | ACID, managed backups, read replicas    |
| Paste content  | S3 Standard                  | Durability, cost, CDN integration       |
| Warm content   | S3 Infrequent Access         | ~46% cheaper storage, min 30 days       |
| Cold content   | S3 Glacier Instant Retrieval | ~83% cheaper storage, ms retrieval      |
| Hot cache      | ElastiCache Redis Cluster    | Sub-ms reads, 3 shards                  |
| Rate limits    | ElastiCache Redis            | Atomic counters, sorted sets            |

#### Storage Tiering with S3 Lifecycle

```json title="s3-lifecycle-policy.json" collapse={1-2, 18-19}
{
  "Rules": [
    {
      "ID": "paste-content-tiering",
      "Status": "Enabled",
      "Filter": { "Prefix": "pastes/" },
      "Transitions": [
        {
          "Days": 30,
          "StorageClass": "STANDARD_IA"
        },
        {
          "Days": 90,
          "StorageClass": "GLACIER_IR"
        }
      ]
    }
  ]
}
```

> [!IMPORTANT]
> S3 Lifecycle [does not transition objects smaller than 128 KB by default](https://docs.aws.amazon.com/AmazonS3/latest/userguide/lifecycle-transition-general-considerations.html), and a 5 KB paste compresses to about 2 KB, so most bodies stay in Standard. Leave expiry to the sweeper: a lifecycle `Expiration` rule keyed on object age would also delete pastes marked `never`.

**Cost impact at 1.6 TB (5-year accumulated):**

| Scenario                                                                    | Monthly storage cost |
| --------------------------------------------------------------------------- | -------------------- |
| Everything in S3 Standard (the realistic case for small pastes)             | ~\$37                 |
| Hypothetical full tiering: ~26 GB Standard, ~52 GB IA, ~1.5 TB Glacier IR   | ~\$7                  |

Storage cost is negligible either way (request and retrieval fees are extra). The dominant cost is compute (API servers) and Redis.

#### Self-Hosted Alternatives

| Managed Service | Self-Hosted Option   | When to self-host                                     |
| --------------- | -------------------- | ----------------------------------------------------- |
| RDS PostgreSQL  | PostgreSQL on EC2    | Cost at scale, specific extensions (e.g., pg_partman) |
| ElastiCache     | Redis on EC2         | Specific Redis modules, cost optimization             |
| S3              | Ceph RGW on EC2      | Multi-cloud portability, data sovereignty             |
| ECS Fargate     | Kubernetes (EKS/k3s) | Existing K8s expertise, multi-cloud                   |

### Production Deployment

```mermaid
%% Diagram: AWS reference deployment
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge["CDN edge"]
        CF["CloudFront"]
    end

    subgraph VPC["VPC"]
        subgraph Public["Public subnet"]
            ALB["Application Load Balancer"]
        end

        subgraph PrivateCompute["Private subnet — compute"]
            ECS["ECS Fargate<br/>API + read services"]
            WORKERS["Highlight workers<br/>(Fargate Spot)"]
        end

        subgraph PrivateData["Private subnet — data"]
            RDS[("RDS PostgreSQL<br/>Multi-AZ")]
            REDIS[("ElastiCache Redis cluster")]
        end
    end

    subgraph Storage["Object storage"]
        S3["S3<br/>paste bodies + highlighted HTML"]
    end

    subgraph Async["Async tier"]
        SQS["SQS<br/>highlight jobs"]
        LAMBDA["Lambda<br/>expiration sweep"]
    end

    CF --> ALB
    CF --> S3
    ALB --> ECS
    ECS --> RDS
    ECS --> REDIS
    ECS --> S3
    ECS --> SQS
    WORKERS --> S3
    WORKERS --> SQS
    LAMBDA --> RDS
    LAMBDA --> S3
```

*AWS reference deployment: CloudFront fronts both the API (via ALB) and the S3 bucket for raw content; ECS Fargate runs API and read services in private subnets; RDS PostgreSQL Multi-AZ holds metadata; ElastiCac...*

> [!IMPORTANT]
> Serving bodies straight from S3 skips the expiry, visibility and password checks in the read service, and the stored `.zst` objects are only usable by clients that accept `Content-Encoding: zstd`. Limit the direct path to public, non-expiring pastes, keep the bucket private behind CloudFront origin access control, and route everything else through the read service.

## Variations

### Encrypted Pastes (PrivateBin Model)

For maximum privacy, client-side encryption ensures the server never sees plaintext:

1. Browser generates a random 256-bit AES-GCM (Advanced Encryption Standard, Galois/Counter Mode) key via the [WebCrypto API](https://www.w3.org/TR/WebCryptoAPI/)
2. Content is compressed (zlib), then encrypted client-side
3. Encrypted blob is sent to the server
4. Decryption key is placed in the URL fragment (`#key=...`), and per [RFC 3986 §3.5](https://datatracker.ietf.org/doc/html/rfc3986#section-3.5) the fragment is a client-side identifier — browsers strip it from the request line before sending to the server
5. On read, the browser fetches the encrypted blob and decrypts locally

```mermaid
%% Diagram: End-to-end encryption flow (PrivateBin / 0bin model)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant W as Writer browser
    participant API as Paste service
    participant S3 as Object storage
    participant R as Reader browser

    Note over W: WebCrypto generates<br/>random 256-bit AES-GCM key
    W->>W: zlib compress
    W->>W: AES-256-GCM encrypt(content, key, iv)
    W->>API: POST /pastes {ciphertext, iv, kdf_params}
    API->>S3: PUT pastes/{paste_id}.bin (ciphertext)
    API-->>W: 201 {paste_id}
    W->>W: build URL: https://host/{paste_id}#key=<base58>
    Note over W,API: Server only sees ciphertext.<br/>Fragment after # is never sent.

    R->>API: GET /{paste_id}<br/>(fragment stays in browser)
    API->>S3: GET pastes/{paste_id}.bin
    S3-->>API: ciphertext
    API-->>R: 200 {ciphertext, iv, kdf_params}
    R->>R: read key from window.location.hash
    R->>R: AES-256-GCM decrypt + zlib decompress
    R->>R: render plaintext + highlight client-side
```

*End-to-end encryption flow: WebCrypto generates an AES-256-GCM key in the writer's browser, the ciphertext is uploaded to the server, and the key lives only in the URL fragment after #. Both writer and reader perform...*

**Trade-offs:**

- ✅ The server stores only ciphertext, so a database leak or a data request yields nothing readable
- ❌ The server still ships the JavaScript that does the decryption, so a compromised or coerced operator can serve code that leaks the key
- ❌ No server-side syntax highlighting (server cannot read content)
- ❌ No server-side search or content scanning
- ❌ URL is much longer (paste_id + encryption key)
- ❌ Key loss = permanent content loss

[PrivateBin](https://github.com/PrivateBin/PrivateBin) implements this model with AES-256-GCM encryption, deriving the AES key with PBKDF2-HMAC-SHA256 from the random URL key (plus the password, if one is set); the iteration count and salt are stored per-paste in the metadata so the browser can derive the same key on read. The [v1.3 release](https://privatebin.info/news/v1.3-release.html) raised the default iteration count to 100,000 and switched cryptographic primitives to the WebCrypto API. The randomly generated content key is Base58-encoded into the URL fragment so the server never receives it. [0bin](https://github.com/Tygs/0bin) uses the same fragment-key trick, and its README suggests a side benefit: an operator who cannot read pastes probably cannot be obliged to moderate them.

### Multi-File Pastes (GitHub Gists Model)

GitHub Gists extend the paste concept by backing each gist with a full Git repository:

- Every gist is a [Git repository](https://docs.github.com/en/get-started/writing-on-github/editing-and-sharing-content-with-gists/creating-gists), also reachable through the [Gists REST API](https://docs.github.com/en/rest/gists/gists)
- Supports multiple files, full revision history, forking, and cloning
- URLs use hexadecimal IDs (Git-style)
- Discovery features (starring, search) live outside the Git repositories
- [Anonymous gist creation was removed in March 2018](https://github.blog/news-insights/product-news/deprecation-notice-removing-anonymous-gist-creation/) because anonymous gists were being abused for spam; a useful data point when deciding whether to allow anonymous writes at all

**Trade-off:** Dramatically more storage and compute per paste (Git object overhead), but enables collaboration workflows that simple paste services cannot.

### Further extensions

- Content-addressable storage (Path C) if measurement shows a lot of duplicate content
- zstd dictionaries trained on common paste types (logs, stack traces), which help most on small payloads
- Collaborative real-time editing, which turns an immutable-blob service into a very different one

## Further reading

- [Pastebin.com](https://pastebin.com) — Long-running paste service (2002), burn-after-read since 2020
- [GitHub Gists](https://docs.github.com/en/get-started/writing-on-github/editing-and-sharing-content-with-gists) — Git-backed paste service with revision history and forking
- [PrivateBin](https://github.com/PrivateBin/PrivateBin) — Zero-knowledge paste service, AES-256-GCM client-side encryption
- [dpaste](https://docs.dpaste.org) — Django-based paste service, collision-handling slug generation
- [Haste-server](https://github.com/SUArchive/haste-server) — Node.js paste service with pluggable storage backends
- [RFC 8878 — Zstandard Compression](https://datatracker.ietf.org/doc/html/rfc8878) — IETF specification for zstd data format
- [Twitter Snowflake](https://github.com/twitter-archive/snowflake) — Distributed ID generation (archived)
- [AWS S3 Storage Classes](https://aws.amazon.com/s3/storage-classes/) — Tiered storage pricing and access patterns
- [System Design Primer — Pastebin](https://github.com/donnemartin/system-design-primer/blob/master/solutions/system_design/pastebin/README.md) — Reference design with scale estimation
