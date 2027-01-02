---
title: "Image Processing Service Design: CDN, Transforms, and APIs"
description: "Design for a cloud-agnostic, multi-tenant image service: CDN-first delivery, content-addressed transforms, signed URLs, storage tiering, and the failure modes that matter."
date: 2026-03-18
lastVerified: 2027-01-02
tags: [media, "system-design", "platform-engineering", performance, caching, cdn]
---

# Image Processing Service Design: CDN, Transforms, and APIs

This is a design for a cloud-agnostic, multi-tenant image service: it transforms images on demand, serves public and private (signed) URLs through a CDN, and stores every derived variant so it is computed once. It is a reference design with illustrative code, not a report on a running system.

```mermaid
%% Diagram: Architecture overview (high-level)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
graph TB
    Client[Client Application]
    CDN[Edge Cache / CDN]

    subgraph "Image Service Platform"
        Gateway[Image Gateway]
        Transform[Transform Engine]
        Storage[(Object Storage)]
        Cache[(Redis Cache)]
        DB[(PostgreSQL)]
    end

    Client -->|HTTPS| CDN
    CDN -->|Cache Miss| Gateway
    Gateway --> Transform
    Transform --> Cache
    Transform --> DB
    Transform --> Storage
```

*Architecture overview: clients hit the CDN; misses fall through to the Image Gateway, which orchestrates the Transform Engine, Redis cache, registry, and object storage.*

## The mental model

Image processing at scale balances three things: **latency** (users expect sub-second delivery), **cost** (processing and storage grow with traffic) and **correctness** (transforms must be deterministic and access-controlled). Layered caching over content-addressed storage resolves most of the tension.

```mermaid
%% Diagram: Multi-layer cache funnel
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Cache Layers"
        CDN["CDN Edge\n95% hit rate"]
        Redis["Redis\n80% of misses"]
        DB["DB Index\n90% of remainder"]
        Process["Transform\n~0.1% of requests"]
    end

    Request --> CDN
    CDN -->|5% miss| Redis
    Redis -->|20% miss| DB
    DB -->|10% miss| Process
    Process -->|store| DB
```

*Cache funnel: a typical multi-layer hierarchy converts ~95% CDN hits → ~80% Redis hits on misses → ~90% DB-index hits on the remainder, leaving about 0.1% of requests (5% × 20% × 10%) to actually transform.*

The design rests on four ideas:

1. **Content-addressed storage**: Hash(original + operations) → unique derived asset. Same inputs always produce the same output, enabling infinite caching.
2. **Synchronous-first with async fallback**: Transform inline for < 5MB images (< 800ms). Queue larger images but return 202 with polling URL.
3. **Efficiency locks, not safety locks**: Redlock prevents duplicate processing but doesn't guarantee mutual exclusion. If two transforms race, both succeed—we just store one.
4. **Hierarchical policies**: Organization → Tenant → Space inheritance. Override at any level. Enforce at every layer (API, database, CDN).

## Requirements

- **Tenancy**: Organization (top-level boundary) → Tenant (brand or environment) → Space (project holding assets). Policies inherit downwards and can be overridden at any level.
- **Access**: public images by direct URL; private images only through signed, expiring URLs.
- **Transforms**: resize, crop, format, quality, effects, named presets and automatic format negotiation.
- **Portability**: AWS, GCP, Azure or on-premise, behind storage and queue abstractions, on Kubernetes.

Latency targets:

| Path | Target |
| --- | --- |
| CDN edge hit | < 50 ms |
| Origin hit (already derived) | < 200 ms with a Redis hit, < 300 ms via the registry |
| First transform, source under 5 MB | < 800 ms, returns 200 inline |
| First transform, source over 5 MB | 202 with a polling URL |

## Components

| Component | Responsibility |
| --- | --- |
| **Edge Cache** | CDN; global caching and, where supported, signature checks |
| **Image Gateway** | Routing, authentication, rate limiting |
| **Transform Engine** | Synchronous on-demand processing |
| **Transform Workers** | Asynchronous preset and large-image processing |
| **Asset Ingestion Service** | Upload, validation, deduplication |
| **Control Plane API** | Tenants, policies, presets, keys |
| **Signature Service** | Signing and verifying private URLs |
| **Registry** | Asset and variant metadata (PostgreSQL) |
| **Object Store Adapter** | One interface over S3, GCS, Azure Blob and S3-compatible stores |

An **asset** is an uploaded original. A **derived asset** (or variant) is one transformed output of it. A **preset** is a named set of operations.

## Technology choices

| Concern | Choice | Why, and what was passed over |
| --- | --- | --- |
| Image library | Sharp (libvips) | Fast and memory-frugal; ImageMagick is slower with a larger attack surface, Jimp is far slower |
| Web framework | Fastify | Low overhead; Express and Koa would also do |
| Registry | PostgreSQL + JSONB | Relational tenancy plus flexible policy documents; row-level security available |
| Cache and locks | Redis (Redlock) | One system for both; Memcached lacks the data types, etcd or ZooKeeper are more than deduplication needs |
| Queue | SQS, Pub/Sub or Service Bus; RabbitMQ on-premise | Use the managed queue where there is one |
| URL signing | HMAC-SHA256 (`node:crypto`) | Symmetric, fast, easy to verify at the edge |

### Sharp

This design uses **[Sharp 0.35](https://sharp.pixelplumbing.com/changelog/v0.35.0/)** (released June 2026, libvips 8.18, Node.js >= 20.9.0).

**Why Sharp** (numbers from [Sharp's published benchmark](https://sharp.pixelplumbing.com/performance/), 2725×2225 → 720×588 JPEG, libvips caching disabled):

- **Throughput**: 89.63 ops/sec on AMD64, 53.83 ops/sec on ARM64 (buffer I/O) — about 26× and 24× jimp, and roughly 5-9× ImageMagick on the same hardware. Production throughput is typically higher because libvips caching is enabled by default.
- **Memory efficiency**: Streaming + memory-mapped I/O. Sharp's install docs recommend setting `MALLOC_ARENA_MAX="2"` on Linux/glibc to keep RSS bounded under heavy concurrency.
- **Modern format support**: JPEG (mozjpeg), PNG, WebP, AVIF, GIF, and TIFF in the prebuilt binaries. HEIC and JPEG XL need a custom libvips build.

> [!NOTE]
> [libvips 8.18](https://www.libvips.org/2025/12/04/What's-new-in-8.18.html) (December 2025) added UltraHDR support (via Google's libultrahdr), camera RAW loading via LibRaw, and an Oklab colorspace. [Sharp 0.35.0](https://sharp.pixelplumbing.com/changelog/v0.35.0/) moved to the 8.18 line and added `keepGainMap`/`withGainMap` for HDR JPEGs. It also changed lossy AVIF tuning and removed some deprecated options, so compare output quality and size before upgrading from 0.34.

### Redlock: an efficiency lock, not a safety lock

The image service uses locks to prevent duplicate work, not to prevent data corruption. If two workers race past the lock:

1. Both fetch the original image
2. Both apply the same transformation (deterministic)
3. Both attempt to store the result
4. One wins (upsert semantics), the other's write is a no-op

This is inefficient (wasted compute) but not incorrect. The content-addressed storage ensures idempotency.

**Why Redlock is insufficient for safety-critical scenarios** (per [Martin Kleppmann's analysis](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html)):

1. **No fencing tokens**: Cannot generate monotonically increasing tokens to detect stale lock holders after process pauses/GC stops
2. **Timing assumptions**: Depends on bounded network delays and clock accuracy that frequently break in practice
3. **Clock vulnerabilities**: Redis expiry relied on wall-clock time (`gettimeofday()`, not monotonic) when Kleppmann wrote, so clock jumps could expire a lock early

Redis's own [distributed locking documentation](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/) describes the algorithm over N=5 independent masters with majority voting, and says to implement fencing tokens if consistency matters.

## Architecture

### System diagram

```mermaid
%% Diagram: System architecture (services + data plane)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
graph TB
    Client[Client Application]
    CDN["Edge Cache\nCloudflare/CloudFront"]
    LB[Load Balancer]
    Gateway["Image Gateway\nRouting, Auth"]
    Transform["Transform Engine\nsync"]
    Upload["Asset Ingestion"]
    Control["Control Plane"]
    Registry[("Registry\nPostgreSQL")]
    Cache[("Redis Cache")]
    Queue["Queue\nRabbitMQ/SQS"]
    Workers["Transform Workers\nasync pool"]
    Adapter["Object Store\nAdapter"]
    Backends["Object Storage\nS3/GCS/Azure"]

    Client -->|HTTPS| CDN -->|miss| LB --> Gateway
    Gateway --> Transform
    Gateway --> Upload
    Gateway --> Control
    Transform --> Cache
    Transform --> Registry
    Transform --> Adapter
    Upload --> Registry
    Upload --> Queue
    Upload --> Adapter
    Control --> Registry
    Queue --> Workers
    Workers --> Adapter
    Workers --> Registry
    Adapter --> Backends
```

*Service-level system architecture: Image Gateway, Transform Engine, Asset Ingestion, Control Plane, Workers, registry, cache, queue, and storage adapter, fronted by a CDN.*

### Request flow: public image

```mermaid
%% Diagram: Public image request flow (CDN → Redis → registry → transform)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Cl as Client
    participant CDN
    participant GW as Gateway
    participant R as Redis
    participant DB as Registry
    participant T as Transform
    participant S as Storage

    Cl->>CDN: GET /img w_800
    alt CDN hit
        CDN-->>Cl: 200
    else CDN miss
        CDN->>GW: forward
        GW->>GW: parse and canonicalize
        GW->>R: look up variant
        alt Redis hit
            R-->>GW: storage key
            GW->>S: fetch derived
        else In registry
            GW->>DB: query
            DB-->>GW: storage key
            GW->>R: cache key
            GW->>S: fetch derived
        else First transform
            GW->>S: fetch original
            GW->>T: process
            T-->>GW: bytes
            GW->>S: store
            GW->>DB: save metadata
            GW->>R: cache key
        end
        GW-->>CDN: 200
        CDN-->>Cl: 200
    end
```

*Public image request: CDN hit, Redis hit, registry lookup, or first-time transform. Redis and the registry hold pointers; image bytes live in object storage.*

### Request flow: private image

```mermaid
%% Diagram: Private (signed-URL) image flow with optional edge auth
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client
    participant CDN as Edge Cache
    participant Gateway as Image Gateway
    participant Signature as Signature Service
    participant Transform as Transform Engine

    Note over Client: Step 1: Request signed URL
    Client->>Gateway: POST /v1/sign
    Gateway->>Signature: Generate signed URL
    Signature->>Signature: HMAC-SHA256(secret, payload)
    Signature-->>Gateway: URL + signature + expiry
    Gateway-->>Client: Signed URL

    Note over Client: Step 2: Use signed URL
    Client->>CDN: GET /priv/.../img?sig=xxx&exp=yyy

    alt CDN with Edge Auth
        CDN->>CDN: Validate signature
        alt Valid & Not Expired
            CDN->>CDN: Normalize cache key
            Note over CDN: Same flow as public from here
        else Invalid or Expired
            CDN-->>Client: 401 Unauthorized
        end
    else CDN without Edge Auth
        CDN->>Gateway: Forward with signature
        Gateway->>Signature: Verify signature
        alt Valid & Not Expired
            Signature-->>Gateway: Authorized
            Note over Gateway: Same flow as public from here
        else Invalid or Expired
            Gateway-->>Client: 401 Unauthorized
        end
    end
```

*Private image flow: client requests a signed URL, then fetches via the CDN. Signature verification happens at the edge when the CDN supports edge compute, otherwise the gateway verifies on origin.*

### Edge authentication patterns

Most CDNs can validate signatures at the edge, which removes the origin round-trip for cached private content. There are three patterns, trading simplicity against cache efficiency.

**Pattern 1: Origin-based validation (simplest)**

Cache misses hit the origin, which validates signatures. The CDN caches responses keyed by the full URL including signature parameters, so cap the response TTL at the time left before `exp`; otherwise the edge keeps serving an expired URL.

- **Pros**: Simple deployment, no edge configuration
- **Cons**: Every unique signed URL generates a cache miss, origin must handle all validation
- **When to use**: Low traffic, simple deployments, or when CDN doesn't support edge compute

**Pattern 2: Edge signature validation with normalized cache keys**

The edge validates the signature, then strips signature parameters before checking the cache. This allows multiple signed URLs for the same content to share a single cache entry.

```javascript title="cloudflare-worker-auth.js" collapse={1-27}
// Cloudflare Worker for edge signature validation.
// Workers run on V8 isolates rather than containers — Cloudflare
// reports ~5 ms cold-start and per-isolate memory in the low single-digit MB
// (vs. ~35 MB for a typical Node.js Lambda). See:
// https://blog.cloudflare.com/cloud-computing-without-containers/

const encoder = new TextEncoder()

// Must match SignatureService.createCanonicalString byte for byte.
const createCanonicalString = (pathname, exp, hostname, tenantId) =>
  ["GET", pathname, exp, hostname, tenantId].join("\n")

async function computeHmac(secret, message) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)))
  return btoa(String.fromCharCode(...mac)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

// crypto.subtle.timingSafeEqual is a Workers extension; it needs equal lengths.
function timingSafeEqual(a, b) {
  const x = encoder.encode(a)
  const y = encoder.encode(b)
  return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y)
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    // Extract and validate signature
    const sig = url.searchParams.get("sig")
    const exp = url.searchParams.get("exp")
    const kid = url.searchParams.get("kid")

    if (!sig || !exp || !kid) {
      return new Response("Missing signature", { status: 401 })
    }

    // Check expiration
    if (Date.now() / 1000 > parseInt(exp)) {
      return new Response("Signature expired", { status: 401 })
    }

    // Validate HMAC (KV record per kid: { secret, tenantId, pathPrefix })
    const key = await env.SIGNING_KEYS.get(kid, "json")
    // A tenant's key must not be able to sign another tenant's paths.
    // pathPrefix looks like "/v1/priv/acme/internal/".
    if (!key || !url.pathname.startsWith(key.pathPrefix)) {
      return new Response("Invalid key", { status: 401 })
    }

    // Reconstruct canonical string and verify
    const canonical = createCanonicalString(url.pathname, exp, url.hostname, key.tenantId)
    const expected = await computeHmac(key.secret, canonical)

    if (!timingSafeEqual(sig, expected)) {
      return new Response("Invalid signature", { status: 401 })
    }

    // Strip signature params for cache key normalization
    url.searchParams.delete("sig")
    url.searchParams.delete("exp")
    url.searchParams.delete("kid")

    // The stripped URL is the cache key, so all signatures for the same content
    // share one entry (a custom `cf.cacheKey` would need an Enterprise plan).
    // The origin must accept unsigned requests only from this Worker.
    return fetch(url.toString(), { headers: request.headers })
  },
}
```

- **Pros**: High cache efficiency, reduced origin load, auth latency of a few milliseconds when the key is cached at the edge
- **Cons**: Requires edge compute (Cloudflare Workers, CloudFront Functions, Fastly Compute)
- **When to use**: High-traffic private content, latency-sensitive applications

**Pattern 3: JWT tokens with edge validation**

Use JWT (JSON Web Token) instead of HMAC signatures. The edge can decode and validate JWTs without origin contact, and the token can carry claims (user ID, tenant ID, allowed operations).

- **Pros**: Self-contained tokens with embedded claims, standard format
- **Cons**: Larger URLs, no revocation without short expiry or edge-stored blocklist
- **When to use**: When tokens need to carry user context, or when integrating with existing JWT infrastructure

**CDN-specific implementation notes:**

| CDN        | Edge Auth Capability                               | Cache Key Normalization        |
| ---------- | -------------------------------------------------- | ------------------------------ |
| Cloudflare | Workers (full JS), Rules (limited)                 | Strip params from fetched URL  |
| CloudFront | Functions (limited JS), Lambda@Edge (full Node.js) | `cache-policy` with query keys |
| Fastly     | Compute (Rust/JS/Go), VCL                          | `req.hash` manipulation in VCL |
| Akamai     | EdgeWorkers (JS), Property Manager                 | Cache ID modification          |


## API and URL design

### Endpoints

Management calls authenticate with an `X-API-Key` header and are checked against the key's scopes and tenant. Delivery URLs are plain `GET`s so that the CDN can cache them.

| Endpoint | Purpose |
| --- | --- |
| `POST /v1/assets` | Multipart upload. `201` with the asset ID, or `200` with the existing one when the content hash matches |
| `GET /v1/assets/{id}` | Asset metadata |
| `DELETE /v1/assets/{id}` | Soft delete and purge the CDN |
| `PUT /v1/presets/{slug}` | Create or update a preset |
| `POST /v1/sign` | Mint a signed URL for a path and TTL |
| `GET /v1/transforms/{jobId}` | Poll an asynchronous transform |
| `GET /v1/pub/...`, `GET /v1/priv/...` | Image delivery (patterns below) |

### URL structure

URLs should be:

1. **Self-describing**: Clearly indicate access mode (public vs private)
2. **Cacheable**: CDN-friendly with stable cache keys
3. **Deterministic**: Same transformation = same URL
4. **Human-readable**: Easy to understand and debug

### URL patterns

#### Public images

```
Format:
https://{cdn-domain}/v1/pub/{org}/{tenant}/{space}/img/{asset-id}/v{version}/{operations}.{ext}

Examples:
- Original:
  https://img.example.com/v1/pub/acme/website/marketing/img/01JBXYZ.../v1/original.jpg

- Resized:
  https://img.example.com/v1/pub/acme/website/marketing/img/01JBXYZ.../v1/w_800-h_600-f_cover.webp

- With preset:
  https://img.example.com/v1/pub/acme/website/marketing/img/01JBXYZ.../v1/preset_thumbnail.webp

- Format auto-negotiation:
  https://img.example.com/v1/pub/acme/website/marketing/img/01JBXYZ.../v1/w_1200-fmt_auto-q_auto.jpg
```

An auto-negotiated URL returns different bytes to different browsers, so the CDN cache key must include the (normalized) `Accept` header and the response should send `Vary: Accept`. Without that, a cached AVIF can be served to a client that cannot decode it.

#### Private images (base URL)

```
Format:
https://{cdn-domain}/v1/priv/{org}/{tenant}/{space}/img/{asset-id}/v{version}/{operations}.{ext}

Example:
https://img.example.com/v1/priv/acme/internal/confidential/img/01JBXYZ.../v1/w_800-h_600.jpg
```

#### Private images (signed URL)

```
Format:
{base-url}?sig={signature}&exp={unix-timestamp}&kid={key-id}

Example:
https://img.example.com/v1/priv/acme/internal/confidential/img/01JBXYZ.../v1/w_800-h_600.jpg?sig=dGVzdHNpZ25hdHVyZQ&exp=1731427200&kid=key_123

Components:
- sig: Base64URL-encoded HMAC-SHA256 signature
- exp: Unix timestamp (seconds) when URL expires
- kid: Key ID for signature rotation support
```

### Transformation parameters

Operations are encoded as hyphen-separated key-value pairs:

```
Parameter Format: {key}_{value}

Supported Parameters:
- w_{pixels}         : Width (e.g., w_800)
- h_{pixels}         : Height (e.g., h_600)
- f_{mode}           : Fit mode - cover, contain, fill, inside, outside, pad
- q_{quality}        : Quality 1-100 or 'auto' (e.g., q_85)
- fmt_{format}       : Format - jpg, png, webp, avif, gif, 'auto'
- r_{degrees}        : Rotation - 90, 180, 270
- g_{gravity}        : Crop gravity - center, north, south, east, west, etc.
- b_{color}          : Background color for pad (e.g., b_ffffff)
- blur_{radius}      : Blur radius 0.3-1000 (e.g., blur_5)
- sharpen_{amount}   : Sharpen amount 0-10 (e.g., sharpen_2)
- bw                 : Convert to black & white (grayscale)
- flip               : Flip vertical (top to bottom)
- flop               : Flip horizontal (left to right)
- preset_{name}      : Apply named preset

Examples:
- w_800-h_600-f_cover-q_85
- w_400-h_400-f_contain-fmt_webp
- preset_thumbnail
- w_1200-sharpen_2-fmt_webp-q_90
- w_800-h_600-f_pad-b_ffffff
```

### Operation canonicalization

To ensure cache hit consistency, operations must be canonicalized:

```javascript title="canonicalize-operations.js"
/**
 * Canonicalizes parsed URL operations to ensure consistent cache keys
 */
export function canonicalizeOperations(parsed) {
  const ops = { ...parsed }

  // Apply defaults
  if (!ops.quality && ops.format !== "png") ops.quality = 85
  if (!ops.fit && (ops.width || ops.height)) ops.fit = "cover"

  // Normalize values
  if (typeof ops.quality === "number") ops.quality = Math.max(1, Math.min(100, ops.quality))
  if (ops.width) ops.width = Math.floor(ops.width)
  if (ops.height) ops.height = Math.floor(ops.height)

  // Canonical order, as [parsed property, URL key]
  const order = [
    ["format", "fmt"], ["width", "w"], ["height", "h"], ["fit", "f"], ["gravity", "g"],
    ["background", "b"], ["quality", "q"], ["rotation", "r"], ["sharpen", "sharpen"],
    ["blur", "blur"], ["grayscale", "bw"], ["flip", "flip"], ["flop", "flop"],
  ]

  return order
    .filter(([prop]) => ops[prop] !== undefined)
    .map(([prop, key]) => (ops[prop] === true ? key : `${key}_${ops[prop]}`))
    .join("-")
}
```


## Data model

The registry is the source of truth for assets, variants, policies and keys. `UNIQUE(asset_id, operations_hash)` on derived assets is what makes duplicate transforms harmless.

```sql title="schema.sql" collapse={1-30, 110-140, 165-200}
-- Organizations (Top-level tenants)
CREATE TABLE organizations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    slug VARCHAR(100) UNIQUE NOT NULL,
    name VARCHAR(255) NOT NULL,
    status VARCHAR(20) DEFAULT 'active',

    -- Metadata
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL
);

-- Tenants (Optional subdivision within org)
CREATE TABLE tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    slug VARCHAR(100) NOT NULL,
    name VARCHAR(255) NOT NULL,
    status VARCHAR(20) DEFAULT 'active',

    -- Metadata
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL,

    UNIQUE(organization_id, slug)
);

-- Spaces (Projects within tenant)
CREATE TABLE spaces (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    slug VARCHAR(100) NOT NULL,
    name VARCHAR(255) NOT NULL,

    -- Default policies (inherit from tenant/org if NULL)
    default_access VARCHAR(20) DEFAULT 'private', -- 'public' or 'private'

    -- Metadata
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL,

    UNIQUE(tenant_id, slug),
    CONSTRAINT valid_access CHECK (default_access IN ('public', 'private'))
);

-- Policies (Hierarchical configuration)
CREATE TABLE policies (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

    -- Scope (org, tenant, or space)
    scope_type VARCHAR(20) NOT NULL, -- 'organization', 'tenant', 'space'
    scope_id UUID NOT NULL,

    -- Policy data
    key VARCHAR(100) NOT NULL,
    value JSONB NOT NULL,

    -- Metadata
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    UNIQUE(scope_type, scope_id, key),
    CONSTRAINT valid_scope_type CHECK (scope_type IN ('organization', 'tenant', 'space'))
);

-- API Keys for authentication
CREATE TABLE api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,

    -- Key identity
    key_id VARCHAR(50) UNIQUE NOT NULL, -- kid for rotation
    name VARCHAR(255) NOT NULL,
    secret_hash VARCHAR(64), -- SHA-256 of a random API key (looked up by hash)
    secret_encrypted BYTEA, -- signing keys only: HMAC needs the raw secret (KMS-encrypted)

    -- Permissions
    scopes TEXT[] DEFAULT ARRAY['image:read']::TEXT[],

    -- Status
    status VARCHAR(20) DEFAULT 'active',
    expires_at TIMESTAMPTZ NULL,
    last_used_at TIMESTAMPTZ NULL,

    -- Metadata
    created_at TIMESTAMPTZ DEFAULT NOW(),
    rotated_at TIMESTAMPTZ NULL
);

-- Assets (Original uploaded images)
CREATE TABLE assets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    space_id UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,

    -- Versioning
    version INTEGER NOT NULL DEFAULT 1,

    -- File info
    filename VARCHAR(500) NOT NULL,
    original_filename VARCHAR(500) NOT NULL,
    mime_type VARCHAR(100) NOT NULL,

    -- Storage
    storage_provider VARCHAR(50) NOT NULL, -- 'aws', 'gcp', 'azure', 'minio'
    storage_key VARCHAR(1000) NOT NULL UNIQUE,

    -- Content
    size_bytes BIGINT NOT NULL,
    content_hash VARCHAR(64) NOT NULL, -- SHA-256 for deduplication

    -- Image metadata
    width INTEGER,
    height INTEGER,
    format VARCHAR(10),
    color_space VARCHAR(20),
    has_alpha BOOLEAN,

    -- Organization
    tags TEXT[] DEFAULT ARRAY[]::TEXT[],
    folder VARCHAR(1000) DEFAULT '/',

    -- Access control
    access_policy VARCHAR(20) NOT NULL DEFAULT 'private',

    -- EXIF and metadata
    exif JSONB,

    -- Upload info
    uploaded_by UUID, -- Reference to user
    uploaded_at TIMESTAMPTZ DEFAULT NOW(),

    -- Metadata
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ NULL,

    CONSTRAINT valid_access_policy CHECK (access_policy IN ('public', 'private'))
);

-- Transformation Presets (Named transformation templates)
CREATE TABLE presets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    tenant_id UUID REFERENCES tenants(id) ON DELETE CASCADE,
    space_id UUID REFERENCES spaces(id) ON DELETE CASCADE,

    -- Preset identity
    name VARCHAR(100) NOT NULL,
    slug VARCHAR(100) NOT NULL,
    description TEXT,

    -- Transformation definition
    operations JSONB NOT NULL,
    /*
    Example:
    {
        "resize": {"width": 800, "height": 600, "fit": "cover"},
        "format": "webp",
        "quality": 85,
        "sharpen": 1
    }
    */

    -- Auto-generation rules
    auto_generate BOOLEAN DEFAULT false,
    match_tags TEXT[] DEFAULT NULL,
    match_folders TEXT[] DEFAULT NULL,

    -- Metadata
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    UNIQUE NULLS NOT DISTINCT (organization_id, tenant_id, space_id, slug)
);

-- Derived Assets (Transformed images)
CREATE TABLE derived_assets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    asset_id UUID NOT NULL REFERENCES assets(id) ON DELETE CASCADE,

    -- Transformation identity
    operations_canonical VARCHAR(500) NOT NULL, -- Canonical string representation
    operations_hash VARCHAR(64) NOT NULL, -- SHA-256 of (canonical_ops + asset.content_hash)

    -- Output
    output_format VARCHAR(10) NOT NULL,

    -- Storage
    storage_provider VARCHAR(50) NOT NULL,
    storage_key VARCHAR(1000) NOT NULL UNIQUE,

    -- Content
    size_bytes BIGINT NOT NULL,
    content_hash VARCHAR(64) NOT NULL,

    -- Image metadata
    width INTEGER,
    height INTEGER,

    -- Performance tracking
    processing_time_ms INTEGER,
    access_count BIGINT DEFAULT 0,
    last_accessed_at TIMESTAMPTZ,

    -- Cache tier for lifecycle
    cache_tier VARCHAR(20) DEFAULT 'hot', -- 'hot', 'warm', 'cold'

    -- Metadata
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    UNIQUE(asset_id, operations_hash)
);

-- Usage tracking (for cost and analytics)
CREATE TABLE usage_metrics (
    id BIGSERIAL PRIMARY KEY,
    date DATE NOT NULL,
    organization_id UUID NOT NULL,
    tenant_id UUID NOT NULL,
    space_id UUID NOT NULL,

    -- Metrics
    request_count BIGINT DEFAULT 0,
    bandwidth_bytes BIGINT DEFAULT 0,
    storage_bytes BIGINT DEFAULT 0,
    transform_count BIGINT DEFAULT 0,
    transform_cpu_ms BIGINT DEFAULT 0,

    UNIQUE(date, organization_id, tenant_id, space_id)
);

-- Audit logs
CREATE TABLE audit_logs (
    id BIGSERIAL PRIMARY KEY,
    organization_id UUID NOT NULL,
    tenant_id UUID,

    -- Actor
    actor_type VARCHAR(20) NOT NULL, -- 'user', 'api_key', 'system'
    actor_id UUID NOT NULL,

    -- Action
    action VARCHAR(100) NOT NULL, -- 'asset.upload', 'asset.delete', etc.
    resource_type VARCHAR(50) NOT NULL,
    resource_id UUID,

    -- Context
    metadata JSONB,
    ip_address INET,
    user_agent TEXT,

    -- Timestamp
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Indexes for performance
CREATE INDEX idx_tenants_org ON tenants(organization_id);
CREATE INDEX idx_spaces_tenant ON spaces(tenant_id);
CREATE INDEX idx_spaces_org ON spaces(organization_id);
CREATE INDEX idx_policies_scope ON policies(scope_type, scope_id);

CREATE INDEX idx_assets_space ON assets(space_id) WHERE deleted_at IS NULL;
CREATE INDEX idx_assets_org ON assets(organization_id) WHERE deleted_at IS NULL;
CREATE INDEX idx_assets_hash ON assets(content_hash);
CREATE INDEX idx_assets_tags ON assets USING GIN(tags);
CREATE INDEX idx_assets_folder ON assets(folder);

CREATE INDEX idx_derived_asset ON derived_assets(asset_id);
CREATE INDEX idx_derived_hash ON derived_assets(operations_hash);
CREATE INDEX idx_derived_tier ON derived_assets(cache_tier);
CREATE INDEX idx_derived_access ON derived_assets(last_accessed_at);

CREATE INDEX idx_usage_date_org ON usage_metrics(date, organization_id);
CREATE INDEX idx_audit_org_time ON audit_logs(organization_id, created_at);
```


## Core request flows

### Upload flow with auto-presets

```mermaid
%% Diagram: Upload flow with content-hash dedupe and async preset generation
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant GW as Gateway
    participant U as Upload
    participant R as Registry
    participant S as Storage
    participant Q as Queue
    participant W as Worker

    C->>GW: POST /v1/assets
    GW->>GW: authn
    GW->>U: forward
    U->>U: validate
    U->>U: SHA-256
    U->>R: dedupe check
    alt Duplicate
        R-->>U: asset id
        U-->>C: 200 deduped
    else New
        U->>S: store
        S-->>U: key
        U->>R: create
        R-->>U: id
        U->>R: presets
        R-->>U: list
        loop preset
            U->>Q: enqueue
        end
        U-->>C: 201 + URLs
        Q->>W: dequeue
        W->>W: transform
        W->>S: store derived
        W->>R: save meta
        W->>R: cache
    end
```

*Upload sequence: validate → SHA-256 → dedupe check → store original → enqueue auto-preset jobs. Workers transform asynchronously and populate cache.*

### Synchronous transform flow

```mermaid
%% Diagram: Synchronous transform path with guaranteed 200
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant E as CDN
    participant G as Gateway+Transform

    C->>E: GET /v1/.../w_800.webp
    E->>G: cache miss
    G->>G: parse + validate + lock
    alt cache MISS
        G->>G: fetch + libvips + store
    else derived found
        G->>G: serve cached
    end
    G-->>E: 200 + Cache-Control
    E-->>C: 200 (< 800ms)
```

*Synchronous transform path: parse + validate + acquire lock, transform inline if needed, then return 200 from origin via the CDN within an 800 ms budget.*

## Image processing pipeline

### Transform engine

The engine checks Redis, then the registry, and only then transforms, under a best-effort lock.

```javascript title="transform-engine.js" collapse={1-17}
import sharp from "sharp"
import crypto from "crypto"
import { canonicalizeOperations } from "./canonicalize-operations.js"

/**
 * Transform Engine - Core image processing service
 */
class TransformEngine {
  constructor(storage, registry, cache, lockManager) {
    this.storage = storage
    this.registry = registry
    this.cache = cache
    this.lockManager = lockManager
  }

  /**
   * Process image transformation with deduplication
   */
  async transform(assetId, operations, acceptHeader) {
    // 1. Canonicalize operations
    const canonicalOps = canonicalizeOperations(operations)
    const outputFormat = this.determineFormat(operations.format, acceptHeader)

    // 2. Generate transformation hash (content-addressed)
    const asset = await this.registry.getAsset(assetId)
    const opsHash = this.generateOpsHash(canonicalOps, asset.contentHash, outputFormat)

    // 3. Check multi-layer cache
    const cacheKey = `transform:${assetId}:${opsHash}`

    // Layer 1: Redis holds pointers, not image bytes
    const cached = await this.cache.get(cacheKey)
    if (cached) {
      return {
        buffer: await this.storage.get(cached.storageKey),
        contentType: cached.contentType,
        fromCache: "redis",
      }
    }

    // Layer 2: Registry + storage
    const derived = await this.registry.getDerivedAsset(assetId, opsHash)
    if (derived) {
      const contentType = `image/${derived.outputFormat}`
      await this.cache.set(cacheKey, { storageKey: derived.storageKey, contentType }, 3600)

      return {
        buffer: await this.storage.get(derived.storageKey),
        contentType,
        fromCache: "storage",
      }
    }

    // Layer 3: Process new transformation (with distributed locking)
    const lockKey = `lock:transform:${assetId}:${opsHash}`
    // A null lock means someone else is still working: carry on and duplicate the work
    const lock = await this.lockManager.tryAcquire(lockKey, 60000) // 60s TTL

    try {
      // Double-check after acquiring lock
      const doubleCheck = await this.registry.getDerivedAsset(assetId, opsHash)
      if (doubleCheck) {
        const buffer = await this.storage.get(doubleCheck.storageKey)
        return {
          buffer,
          contentType: `image/${doubleCheck.outputFormat}`,
          fromCache: "concurrent",
        }
      }

      // Process transformation
      const startTime = Date.now()

      // Fetch original
      const originalBuffer = await this.storage.get(asset.storageKey)

      // Apply transformations
      const processedBuffer = await this.applyTransformations(originalBuffer, operations, outputFormat)

      const processingTime = Date.now() - startTime

      // Get metadata of processed image
      const metadata = await sharp(processedBuffer).metadata()

      // Generate storage key
      const storageKey = `derived/${asset.organizationId}/${asset.tenantId}/${asset.spaceId}/${assetId}/v${asset.version}/${opsHash}.${outputFormat}`

      // Store processed image
      await this.storage.put(storageKey, processedBuffer, `image/${outputFormat}`)

      // Compute content hash
      const contentHash = crypto.createHash("sha256").update(processedBuffer).digest("hex")

      // Upsert on (asset_id, operations_hash), so a duplicate transform is a no-op
      await this.registry.createDerivedAsset({
        assetId,
        operationsCanonical: canonicalOps,
        operationsHash: opsHash,
        outputFormat,
        storageProvider: this.storage.provider,
        storageKey,
        sizeBytes: processedBuffer.length,
        contentHash,
        width: metadata.width,
        height: metadata.height,
        processingTimeMs: processingTime,
      })

      await this.cache.set(cacheKey, { storageKey, contentType: `image/${outputFormat}` }, 3600)

      return {
        buffer: processedBuffer,
        contentType: `image/${outputFormat}`,
        fromCache: "none",
        processingTime,
      }
    } finally {
      await lock?.release().catch(() => {}) // it may already have expired
    }
  }

  /**
   * Apply transformations using Sharp
   */
  async applyTransformations(inputBuffer, operations, outputFormat) {
    // Apply EXIF orientation before any explicit rotate/flip
    let pipeline = sharp(inputBuffer).autoOrient()

    // Rotation
    if (operations.rotation) {
      pipeline = pipeline.rotate(operations.rotation)
    }

    // Flip/Flop
    if (operations.flip) {
      pipeline = pipeline.flip()
    }
    if (operations.flop) {
      pipeline = pipeline.flop()
    }

    // Resize
    if (operations.width || operations.height) {
      const resizeOptions = {
        width: operations.width,
        height: operations.height,
        // Sharp has no "pad" fit: it is "contain" plus a background
        fit: operations.fit === "pad" ? "contain" : operations.fit || "cover",
        position: operations.gravity === "smart" ? sharp.strategy.attention : operations.gravity || "centre",
        withoutEnlargement: true,
      }

      // Background for 'pad' fit
      if (operations.fit === "pad" && operations.background) {
        resizeOptions.background = this.parseColor(operations.background)
      }

      pipeline = pipeline.resize(resizeOptions)
    }

    // Effects
    if (operations.blur) {
      pipeline = pipeline.blur(operations.blur)
    }

    if (operations.sharpen) {
      pipeline = pipeline.sharpen(operations.sharpen)
    }

    if (operations.grayscale) {
      pipeline = pipeline.grayscale()
    }

    // Format conversion and quality
    const quality = operations.quality === "auto" ? this.getAutoQuality(outputFormat) : operations.quality || 85

    switch (outputFormat) {
      case "jpg":
      case "jpeg":
        pipeline = pipeline.jpeg({
          quality,
          mozjpeg: true, // Better compression
        })
        break

      case "png":
        // No `quality` here: setting it switches Sharp to lossy palette PNG
        pipeline = pipeline.png({
          compressionLevel: 9,
          adaptiveFiltering: true,
        })
        break

      case "webp":
        pipeline = pipeline.webp({
          quality,
          effort: 6, // Compression effort (0-6)
        })
        break

      case "avif":
        pipeline = pipeline.avif({
          quality,
          effort: 4, // Sharp's default (0-9)
        })
        break

      case "gif":
        pipeline = pipeline.gif()
        break
    }

    return await pipeline.toBuffer()
  }

  /**
   * Determine output format: an explicit request wins, otherwise AVIF, WebP,
   * then JPEG, based on the Accept header.
   */
  determineFormat(requestedFormat, acceptHeader) {
    if (requestedFormat && requestedFormat !== "auto") {
      return requestedFormat === "jpg" ? "jpeg" : requestedFormat // MIME is image/jpeg
    }

    // Format negotiation based on Accept header
    const accept = (acceptHeader || "").toLowerCase()

    if (accept.includes("image/avif")) {
      return "avif" // Best compression
    }

    if (accept.includes("image/webp")) {
      return "webp" // Good compression, slightly wider support
    }

    return "jpeg" // Fallback
  }

  /**
   * Quality numbers are encoder-specific scales, so the same number does not
   * mean the same visual quality in two formats. These are starting points to
   * calibrate against your own images.
   */
  getAutoQuality(format) {
    const qualityMap = {
      avif: 75,
      webp: 80,
      jpg: 85,
      jpeg: 85,
    }

    return qualityMap[format] || 85
  }

  /**
   * Generate deterministic hash for transformation
   */
  generateOpsHash(canonicalOps, assetContentHash, outputFormat) {
    const payload = `${canonicalOps};${assetContentHash};fmt=${outputFormat}`
    return crypto.createHash("sha256").update(payload).digest("hex")
  }

  /**
   * Parse color hex string to RGB object
   */
  parseColor(hex) {
    hex = hex.replace("#", "")
    return {
      r: parseInt(hex.substr(0, 2), 16),
      g: parseInt(hex.substr(2, 2), 16),
      b: parseInt(hex.substr(4, 2), 16),
    }
  }
}

export default TransformEngine
```

### Format selection: AVIF encoding cost vs. WebP

web.dev reports [savings of more than 50% against JPEG](https://web.dev/articles/compress-images-avif) for AVIF in its own and others' tests, and Google's [WebP study](https://developers.google.com/speed/webp/docs/webp_study) puts WebP at 25-34% smaller than JPEG at equivalent SSIM. Browser support is no longer the deciding factor: [AVIF](https://caniuse.com/avif) is at 96.6% and [WebP](https://caniuse.com/webp) at 97.3% globally (late 2026).

JPEG XL is the one to watch. [Chrome 155 enabled decoding by default](https://developer.chrome.com/blog/jpeg-xl-in-chrome) (October 2026), but Sharp's prebuilt binaries cannot encode it, so it is not in this design yet.

AVIF's compression win comes at a real CPU cost: it is usually the most expensive of the three to encode, often by a multiple. The exact ratio depends on encoder, `effort`, resolution, and hardware, so benchmark your own image mix. The gap used to be much wider: web.dev reported a 6.5× cut in `libaom` still-image encoder CPU between versions 2.0.0 and 3.1.0[^avif-libaom].

[^avif-libaom]: [Using AVIF to compress images on your site — web.dev](https://web.dev/articles/compress-images-avif) (2021; measured at speed 6, cq-level 18, on 8.1 MP images).

Operational implication for an on-the-fly transform service:

- **Synchronous path → WebP first.** WebP already saves 25-34% over JPEG, a large part of the AVIF win, for a fraction of the CPU. Honor the `Accept` header but bias toward WebP inside the < 800 ms budget.
- **AVIF behind a queue.** Serve AVIF either as a pre-baked preset (generated asynchronously after upload) or as a background "upgrade" — render WebP synchronously, then asynchronously generate AVIF and let the next request hit it. With Sharp, stay at the default `effort: 4` or lower for live AVIF; higher values spend much more CPU for a small size gain.
- **Cache hit dominates the math.** Once a derived asset is cached, encoder cost is amortized to zero. The decision is really about the cost of the first miss.

### Content-aware cropping

Hard center-crop loses the subject whenever the subject is not in the center — product photos with off-center hero items, group shots, billboards, screenshots. Two approaches dominate, with very different complexity:

| Approach | What it picks | Where it lives | Cost model |
| :--- | :--- | :--- | :--- |
| **Entropy / attention** (libvips `attention`/`entropy`, smartcrop.js) | Region with highest variance / edge density | In the transform path, on the downscaled image | Cheap (a few ms on a 256 px thumbnail) |
| **Saliency model** (DeepGaze, custom CNN) | Region a human eye is most likely to fixate | Offline at upload time; persisted as a focal point | Expensive once (tens to hundreds of ms on CPU); free at request time |
| **Manual focal point** | Editor-supplied point | Stored on the asset | Free |

The classic engineering write-up is X (formerly Twitter) [Speedy Neural Networks for Smart Auto-Cropping of Images](https://blog.x.com/engineering/en_us/topics/infrastructure/2018/Smart-Auto-Cropping-of-Images), which describes a DeepGaze-II-derived saliency network compressed via knowledge distillation and Fisher pruning to run in real time. That post is also a cautionary tale: in 2021, X retired automated saliency cropping after [an internal study found demographic bias](https://blog.x.com/engineering/en_us/topics/insights/2021/sharing-learnings-about-our-image-cropping-algorithm) in the cropping decisions. The lesson generalizes: ship saliency cropping with an explicit override (manual focal point or full-aspect fallback) and audit the crop distribution per protected attribute before relying on it.

```mermaid
%% Diagram: Content-aware (saliency) crop pipeline — offline focal point + online window solver
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Offline (on upload)"
        Up[Asset uploaded] --> DS[Decode + downscale to 256-512 px]
        DS --> Sal["Saliency model (DeepGaze-II / smartcrop / entropy)"]
        Sal --> Pt[Persist focal point + score map]
    end

    subgraph "Online (g_smart request)"
        Req[Transform request: w_X-h_Y-g_smart] --> Fp[Fetch focal point + score map]
        Fp --> Win[Solve max-score window of target aspect]
        Win --> Crop[libvips extract + resize]
        Crop --> Out[Encode AVIF or WebP, cache]
    end

    Pt -. focal point .-> Fp
```

*Content-aware crop pipeline: a saliency model runs once at upload time and persists a focal point + score map; at request time the gateway solves for the highest-scoring window of the requested aspect ratio and hands it to libvips.*

In practice for a Sharp-based service:

- Start with **`sharp(input).resize(w, h, { position: sharp.strategy.attention })`** — libvips' built-in attention strategy is free, deterministic, and good enough for most product imagery.
- Promote to a **persisted focal point** when you need stable crops across multiple aspect ratios (so the same subject anchors square, 16:9, and 4:5 crops). Compute it once on upload, store as `(x_norm, y_norm)` on the asset row, treat it as part of the canonical operations string for cache-key purposes.
- Reach for a **trained saliency model** only when entropy/attention measurably hurts a specific content type. The X experience is the bar: if you ship it, ship the audit alongside.

### Metadata, orientation, and animated images

Three categories of input quirks routinely break naive pipelines:

**EXIF orientation.** Phone cameras store rotation in the EXIF `Orientation` tag instead of rotating pixels. Sharp does **not** auto-orient by default — you must call `.rotate()` (no args) or [`.autoOrient()`](https://sharp.pixelplumbing.com/api-operation/#autoorient) to apply the orientation tag and then strip it. Skipping this is the #1 source of "my image is sideways" tickets. Sharp also strips all EXIF metadata by default; this is a privacy feature (geotags, camera serial numbers), and you only re-attach via `.keepExif()` if downstream consumers truly need it. Persist a sanitized subset (orientation, capture date, camera, GPS-stripped) in the `assets.exif JSONB` column so you do not have to re-decode the original to answer metadata queries.

**Animated images.** Animated GIF and WebP (and AVIF sequences, which Sharp cannot write) have multiple frames; resize/encode operations that ignore frames silently flatten to the first frame. Sharp exposes this via `sharp(buf, { animated: true, pages: -1 })` plus `.gif({ loop: 0 })` / `.webp({ loop: 0 })`. For an on-the-fly service, decide per format whether to:

- **Preserve animation** — slower and bigger, but expected for memes/UI animations.
- **Take a poster frame** — fast, defaults to frame 0; useful for thumbnails and previews.
- **Refuse animation** — explicit 415 with a clear error; reasonable for e-commerce hero imagery.

Encode the choice as a transformation parameter (e.g., `anim_keep` / `anim_first` / `anim_strip`) so it participates in the cache key. Bound the maximum frame count and total decoded pixel area, otherwise a 200 KB animated WebP can decompose into hundreds of megabytes of decoded frames.

**Color space.** By default Sharp converts images to sRGB using the embedded ICC profile and then drops the profile, which is what you want for web delivery. The classic bug is the opposite: dropping a wide-gamut profile _without_ converting the pixels, which turns Adobe RGB DSLR shots dull. If you want the output explicitly tagged, use `.withIccProfile('srgb')`; reserve `.keepIccProfile()` for cases where you deliberately serve wide-gamut images.

### Distributed locking

The lock exists to avoid duplicate work, so it waits briefly and then gives up rather than failing the request.

```javascript title="lock-manager.js"
import Redlock from "redlock"
import Redis from "ioredis"

// Efficiency only: Redlock has no fencing tokens, so never rely on it for correctness.
class LockManager {
  constructor(redisClients) {
    // A few short retries keep the wait well inside the 800 ms budget
    this.redlock = new Redlock(redisClients, {
      driftFactor: 0.01,
      retryCount: 2,
      retryDelay: 100,
      retryJitter: 50,
    })
  }

  async tryAcquire(key, ttl = 30000) {
    try {
      return await this.redlock.acquire([key], ttl)
    } catch {
      return null // Lock not acquired
    }
  }
}

// Independent masters, not replicas of one another (5 recommended)
const lockManager = new LockManager(["redis-1", "redis-2", "redis-3"].map((host) => new Redis({ host })))

export default lockManager
```

## Security and access control

### Signing flow

URL signing is the keystone of the private-content path: it lets the CDN cache content publicly while keeping authorization on the request, not on the byte stream. Signed URLs are standard across image CDNs, though the cryptography differs: Cloudflare Images signs the path + query string with [HMAC-SHA256 and an `exp` query parameter](https://developers.cloudflare.com/images/optimization/hosted-images/serve-private-images/), CloudFront uses [RSA or ECDSA key pairs](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-trusted-signers.html), and imgix appends an [MD5-based signature](https://docs.imgix.com/en-US/getting-started/setup/securing-assets). This design uses HMAC-SHA256 over a canonical string.

```mermaid
%% Diagram: HMAC-SHA256 signing + edge verification flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant App as Caller App
    participant Signer as Signature Service
    participant Edge as CDN / Edge Worker
    participant Origin

    Note over App,Signer: 1. Mint signed URL
    App->>Signer: path, exp, kid, tenantId
    Signer->>Signer: canonical = METHOD + path + exp + host + tenantId
    Signer->>Signer: sig = base64url(HMAC-SHA256(secret_kid, canonical))
    Signer-->>App: URL?sig=...&exp=...&kid=...

    Note over App,Edge: 2. Use signed URL
    App->>Edge: GET URL
    Edge->>Edge: parse sig, exp, kid
    Edge->>Edge: reject if now > exp
    Edge->>Edge: lookup secret_kid (KV / secret store)
    Edge->>Edge: recompute canonical + HMAC
    alt timingSafeEqual ok
        Edge->>Edge: strip sig/exp/kid from cache key
        Edge->>Origin: forward (normalized cache key)
        Origin-->>Edge: 200 image bytes
        Edge-->>App: 200 (cacheable)
    else mismatch or expired
        Edge-->>App: 401 Unauthorized
    end
```

*Signing flow: caller mints a signed URL via HMAC-SHA256 over a canonical string; the edge re-derives the same canonical string, validates with constant-time compare, then strips the signature parameters before keying the cache.*

Three properties matter:

1. **Canonical string includes everything the recipient must trust.** Method, path, expiry, host, and tenant ID — anything the verifier must enforce belongs in the bytes that get HMAC'd. Anything not in the canonical string can be tampered with.
2. **Signature parameters must be stripped before the cache key is computed**, otherwise every signed URL becomes its own cache entry. This is the single most common reason private-content cache hit rates collapse.
3. **`kid` (key ID) enables rotation without breaking outstanding URLs.** Issue under the new key, leave the old key valid for the longest signed TTL you allow, then retire it.

### Signed URL implementation

```javascript title="signature-service.js" collapse={1-7}
import crypto from "crypto"

/**
 * Signature Service - Generate and verify signed URLs
 */
class SignatureService {
  constructor(registry) {
    this.registry = registry
  }

  /**
   * Generate signed URL for private images
   */
  async generateSignedUrl(baseUrl, orgId, tenantId, ttl = null) {
    // Get signing key for tenant/org
    const apiKey = await this.registry.getSigningKey(orgId, tenantId)

    // Get effective policy for TTL
    const policy = await this.registry.getEffectivePolicy(orgId, tenantId)
    const defaultTtl = policy.signed_url_ttl_default_seconds || 3600
    const maxTtl = policy.signed_url_ttl_max_seconds || 86400

    // Calculate expiry
    const requestedTtl = ttl || defaultTtl
    const effectiveTtl = Math.min(requestedTtl, maxTtl)
    const expiresAt = Math.floor(Date.now() / 1000) + effectiveTtl

    // Create canonical string for signing
    const url = new URL(baseUrl)
    const canonicalString = this.createCanonicalString(url.pathname, expiresAt, url.hostname, tenantId)

    // Generate HMAC-SHA256 signature
    const signature = crypto.createHmac("sha256", apiKey.secret).update(canonicalString).digest("base64url") // URL-safe base64

    // Append signature, expiry, and key ID to URL
    url.searchParams.set("sig", signature)
    url.searchParams.set("exp", expiresAt.toString())
    url.searchParams.set("kid", apiKey.keyId)

    return {
      url: url.toString(),
      expiresAt: new Date(expiresAt * 1000),
      expiresIn: effectiveTtl,
    }
  }

  /**
   * Verify signed URL
   */
  async verifySignedUrl(signedUrl, orgId, tenantId) {
    const url = new URL(signedUrl)

    // Extract signature components
    const signature = url.searchParams.get("sig")
    const expiresAt = parseInt(url.searchParams.get("exp"))
    const keyId = url.searchParams.get("kid")

    if (!signature || !expiresAt || !keyId) {
      return {
        valid: false,
        error: "Missing signature components",
      }
    }

    // Check expiration
    const now = Math.floor(Date.now() / 1000)
    if (now > expiresAt) {
      return {
        valid: false,
        expired: true,
        error: "Signature expired",
      }
    }

    // Get signing key
    const apiKey = await this.registry.getApiKeyById(keyId)
    // "deprecated" keys stay valid for the rotation grace period
    if (!apiKey || !["active", "deprecated"].includes(apiKey.status)) {
      return {
        valid: false,
        error: "Invalid key ID",
      }
    }

    // Verify tenant/org ownership
    if (apiKey.organizationId !== orgId || apiKey.tenantId !== tenantId) {
      return {
        valid: false,
        error: "Key does not match tenant",
      }
    }

    // Reconstruct canonical string
    url.searchParams.delete("sig")
    url.searchParams.delete("exp")
    url.searchParams.delete("kid")

    const canonicalString = this.createCanonicalString(url.pathname, expiresAt, url.hostname, tenantId)

    // Compute expected signature
    const expectedSignature = crypto.createHmac("sha256", apiKey.secret).update(canonicalString).digest("base64url")

    // Constant-time comparison to prevent timing attacks
    // timingSafeEqual throws if the lengths differ
    const given = Buffer.from(signature)
    const expected = Buffer.from(expectedSignature)
    const valid = given.length === expected.length && crypto.timingSafeEqual(given, expected)

    return {
      valid,
      error: valid ? null : "Invalid signature",
    }
  }

  /**
   * Create canonical string for signing
   */
  createCanonicalString(pathname, expiresAt, hostname, tenantId) {
    return ["GET", pathname, expiresAt, hostname, tenantId].join("\n")
  }

  /**
   * Rotate signing keys
   */
  async rotateSigningKey(orgId, tenantId) {
    // Generate new secret
    const newSecret = crypto.randomBytes(32).toString("hex")
    const newKeyId = `key_${Date.now()}_${crypto.randomBytes(8).toString("hex")}`

    // Create new key
    const newKey = await this.registry.createApiKey({
      organizationId: orgId,
      tenantId,
      keyId: newKeyId,
      name: `Signing Key (rotated ${new Date().toISOString()})`,
      secret: newSecret,
      scopes: ["signing"],
    })

    // Mark old keys for deprecation (keep valid for grace period)
    await this.registry.deprecateOldSigningKeys(orgId, tenantId, newKey.id)

    return newKey
  }
}

export default SignatureService
```

### API authentication

- Management requests carry an API key. Only its SHA-256 hash is stored, and lookup is by hash. This is adequate because the key is long and random, unlike a password.
- Signing keys are different: HMAC verification needs the raw secret, so store it encrypted with a KMS key.
- Check status and expiry, then the required scope, then that the organization and tenant in the request match the key's. Do the tenant check on every resource, including async job IDs.
- Record `last_used_at` asynchronously so authentication does not wait on a write.

### Rate limiting

A sliding-window log in a Redis sorted set, one member per request:

```javascript title="rate-limiter.js"
/**
 * Rate limiter using sliding window algorithm
 */
class RateLimiter {
  constructor(redis) {
    this.redis = redis
  }

  /**
   * Check and enforce rate limit
   */
  async checkLimit(identifier, limit, windowSeconds) {
    const key = `ratelimit:${identifier}`
    const now = Date.now()
    const windowStart = now - windowSeconds * 1000

    // MULTI runs these atomically (a plain pipeline does not)
    const pipeline = this.redis.multi()

    // Remove old entries outside the window
    pipeline.zremrangebyscore(key, "-inf", windowStart)

    // Count requests in current window
    pipeline.zcard(key)

    // Add current request
    const requestId = `${now}:${Math.random()}`
    pipeline.zadd(key, now, requestId)

    // Set expiry on key
    pipeline.expire(key, windowSeconds)

    const results = await pipeline.exec()
    const count = results[1][1] // Result of ZCARD

    const allowed = count < limit
    const remaining = Math.max(0, limit - count - 1)

    // Calculate reset time
    const oldestEntry = await this.redis.zrange(key, 0, 0, "WITHSCORES")
    const resetAt =
      oldestEntry.length > 0
        ? new Date(parseInt(oldestEntry[1]) + windowSeconds * 1000)
        : new Date(now + windowSeconds * 1000)

    return {
      allowed,
      limit,
      remaining,
      resetAt,
    }
  }
}

export default RateLimiter
```

Apply it per organization on public routes and per API key on management routes. Return `429` with `Retry-After`, plus limit and remaining headers. The request is recorded before the decision, so a client that keeps hammering stays blocked; if you would rather not count rejected requests, do the check and insert in one Lua script. Sorted-set logs cost memory per request, so switch to a counter-based window at high limits.

## Deployment and storage

### Kubernetes topology

```mermaid
%% Diagram: Kubernetes deployment topology
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
graph TB
    Client["Client"]
    CDN["CDN"]
    LB["LB"]
    IngressCtrl["Nginx Ingress"]
    Gateway["Image Gateway"]
    Transform["Transform Engine"]
    Upload["Asset Ingestion"]
    Control["Control Plane"]
    Worker["Workers"]
    Redis[(Redis)]
    Postgres[(Postgres)]
    Queue["RabbitMQ"]
    S3[(S3)]

    Client --> CDN -->|Miss| LB --> IngressCtrl
    IngressCtrl --> Gateway
    IngressCtrl --> Upload
    IngressCtrl --> Control
    Gateway --> Transform
    Gateway --> Redis
    Gateway --> Postgres
    Transform --> Redis
    Transform --> Postgres
    Transform --> S3
    Upload --> Queue
    Upload --> S3
    Upload --> Postgres
    Queue --> Worker
    Worker --> S3
    Worker --> Postgres
```

*Kubernetes topology: Nginx ingress fronts the Gateway, Asset Ingestion, and Control Plane services. Stateful dependencies (Postgres, Redis, RabbitMQ, S3-compatible storage) sit alongside the data plane.*

### Storage abstraction

Everything above storage talks to one small interface, and configuration picks the implementation.

```javascript title="storage-adapter.js"
/**
 * Abstract storage interface
 */
class StorageAdapter {
  async put(key, buffer, contentType, metadata = {}) {
    throw new Error("Not implemented")
  }

  async get(key) {
    throw new Error("Not implemented")
  }

  async delete(key) {
    throw new Error("Not implemented")
  }

  async exists(key) {
    throw new Error("Not implemented")
  }

  async getSignedUrl(key, ttl) {
    throw new Error("Not implemented")
  }

  get provider() {
    throw new Error("Not implemented")
  }
}
```

The adapters are thin SDK wrappers. What differs between providers:

| Provider | Client | Watch out for |
| --- | --- | --- |
| AWS S3 | `@aws-sdk/client-s3` | Response bodies are streams; presigned URLs need `@aws-sdk/s3-request-presigner` |
| Google Cloud Storage | `@google-cloud/storage` | Custom metadata nests under `metadata.metadata` |
| Azure Blob | `@azure/storage-blob` | Content type goes in `blobHTTPHeaders`; generating a SAS URL needs a shared-key credential |
| S3-compatible, on-premise | S3 SDK with a custom endpoint, or `minio` | Lifecycle and tiering support varies by product |

The community [MinIO server repository](https://github.com/minio/minio) was archived in April 2026. For new on-premise or local setups, choose a maintained S3-compatible store; [Silo](https://github.com/pgsty/silo) is a community fork that keeps the MinIO protocol and data format.

## Cost and storage lifecycle

Each cache layer removes work from the next, so only the residual (about 0.1% of requests at the [funnel's](#the-mental-model) hit rates) pays for compute. What is left to manage is storage.

### Storage lifecycle

Originals are irreplaceable; derived assets can always be regenerated. That gives simple rules:

| Data | Rule |
| --- | --- |
| Originals | Keep in a class with immediate access; never delete based on access patterns |
| Derived, not requested for 30 days | Move to an infrequent-access class, if the objects are large enough to benefit |
| Derived, not requested for 90 days | Delete the object and its registry row; the next request regenerates it |

Two traps:

- **Origin counters lie.** The registry only sees requests that miss the CDN and Redis, so a very popular variant can look unused. Feed `last_accessed_at` and `access_count` from CDN access logs before pruning on them.
- **Small objects may not be cheaper in cold classes.** S3 Standard-IA, for example, [bills at least 128 KB per object and 30 days of storage](https://aws.amazon.com/s3/pricing/), and many thumbnails are far smaller. Deleting them is often better than tiering them.

### Cost projection

An illustrative scenario: 10 million requests a month at about 500 KB per response (5 TB delivered), over a 100 TB library. "Without" assumes no CDN and 1 million transforms a month for lack of deduplication.

| Component      | Without optimization   | With optimization       |
| -------------- | ---------------------- | ----------------------- |
| **Processing** | 1M transforms × \$0.001 = \$1,000 | 50K transforms × \$0.001 = \$50 |
| **Storage**    | 100 TB × \$0.023/GB = \$2,300 | 100 TB × \$0.013/GB (tiered) = \$1,300 |
| **Origin bandwidth** | 5 TB × \$0.09/GB = \$450 | 250 GB × \$0.09/GB = \$23 |
| **CDN**        | —                      | 5 TB × \$0.02/GB = \$100  |
| **Total**      | **\$3,750/month**       | **about \$1,470/month**  |

The unit prices are illustrative, and the \$0.02 CDN rate assumes a volume discount. With a library this large relative to traffic, storage dominates the bill, so pruning derived assets matters more than shaving transform CPU. Rerun the arithmetic with your own payload sizes and request volume; at high traffic the balance tips towards bandwidth.

## Operations

### Metrics

Export with `prom-client`, including its default process metrics.

| Metric | Type | Labels |
| --- | --- | --- |
| `http_requests_total`, `http_request_duration_seconds` | counter, histogram | method, route, status |
| `transforms_total`, `transform_duration_seconds` | counter, histogram | org, format, cached |
| `transform_errors_total` | counter | org, error type |
| `cache_hits_total`, `cache_misses_total` | counter | layer |
| `storage_operations_total`, `storage_bytes_transferred_total` | counter | provider, operation or direction |
| `assets_uploaded_total`, `bandwidth_served_bytes_total` | counter | org, format or space |

Per-organization labels are fine with hundreds of tenants; with many thousands they become a cardinality problem, and per-tenant usage belongs in `usage_metrics` instead.

### Alerts

| Alert | Condition | Severity |
| --- | --- | --- |
| High error rate | 5xx above 5% of requests for 5 minutes | Critical |
| Low Redis hit rate | Below 70% for 15 minutes | Warning |
| Slow transforms | p95 above 2 s for 10 minutes | Warning |
| Queue backlog | More than 1,000 messages for 10 minutes | Warning |
| Storage quota | Organization above 80% of quota for 1 hour | Warning |

### Health checks

Keep liveness trivial (the process answers). Readiness checks the registry, Redis, object storage and the queue. Make the storage check a cheap read of a fixed object, not a write-read-delete on every probe, and think twice before failing readiness on a shared dependency: if Redis blips, marking every pod unready turns a degraded service into an outage.

## Failure modes

### Transform timeout (over the 800 ms budget)

**Cause**: Large images (> 5MB), complex operations (multiple resize + effects), cold storage retrieval, or resource contention.

**Detection**: `transform_duration_seconds` histogram exceeds p95 threshold.

**Mitigation strategies**:

1. **Size-based routing**: Queue images > 5MB to async workers, return 202 with polling URL
2. **Operation limits**: Cap maximum output dimensions (e.g., 4096×4096), reject excessive blur/sharpen values
3. **Timeout with fallback**: Return lower-quality transform or original if timeout approaches
4. **Pre-warm cold storage**: Move frequently accessed cold-tier assets back to hot tier proactively

```javascript title="timeout-handling.js" collapse={1-5, 25-35}
// `transform` must reject on abort. Aborting does not stop libvips work already
// running; cap that separately with Sharp's `.timeout({ seconds })`.
async function transformWithTimeout(assetId, operations, timeoutMs = 750) {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    return await transform(assetId, operations, { signal: controller.signal })
  } catch (error) {
    if (error.name === "AbortError") {
      // Return degraded response or queue for async processing
      metrics.transformTimeouts.inc({ org: assetId.split("/")[0] })

      // Option 1: Return original (fastest fallback)
      return { fallback: "original", reason: "timeout" }

      // Option 2: Queue and return 202
      // await queue.publish('transforms', { assetId, operations })
      // return { status: 202, pollUrl: `/v1/transforms/${jobId}` }
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}
```

### Storage tier restoration latency

**Cold storage retrieval** can range from milliseconds (S3 Glacier Instant Retrieval / GCS Nearline) to minutes (Flexible Retrieval expedited tier) to hours (Bulk / Deep Archive). Anything beyond Instant Retrieval breaks the synchronous transform guarantee — the request must either degrade to the original or queue and return 202.

**Mitigation**:

1. **Tier tracking in database**: `derived_assets.cache_tier` column indicates current storage tier
2. **Proactive restoration**: A cron job moves cold assets with recent `last_accessed_at` values back to hot storage
3. **Graceful degradation**: For cold original assets, return 202 and trigger async restoration

```sql title="cold-restoration-query.sql"
-- Find cold assets accessed recently that should be restored
SELECT id, storage_key, cache_tier
FROM derived_assets
WHERE cache_tier = 'cold'
  AND last_accessed_at > NOW() - INTERVAL '24 hours'
ORDER BY access_count DESC
LIMIT 100;
```

### CDN cache invalidation failures

**Scenario**: Asset updated, but stale version persists in CDN edge caches.

**Root causes**:

- Invalidation API rate limits exceeded
- Propagation delays across edge locations
- Wildcard invalidation missed specific paths

**Mitigation**:

1. **Version in URL**: Include asset version (`/v{version}/`) so updates get new cache keys automatically
2. **Soft purge with fallback**: Use CDN's stale-while-revalidate to serve stale during revalidation
3. **Invalidation monitoring**: Track invalidation success rates and propagation times

### Lock contention under load

**Scenario**: Multiple workers compete for the same transform lock, causing lock acquisition timeouts.

**Detection**: `redlock_acquisition_failures` metric spikes, `lock_wait_time` increases.

**Mitigation**:

1. **Lock-free fast path**: Check if transform exists before acquiring lock (optimistic check)
2. **Retry with jitter**: Exponential backoff with randomized jitter to prevent thundering herd
3. **Lock timeout tuning**: Keep the lock TTL comfortably above the slowest expected transform
4. **Shard by hash prefix**: Distribute lock contention across multiple Redis masters

### Malformed input, decompression bombs, and image-library CVEs

**Scenarios**: Truncated upload, deliberate decompression bomb (a PNG of a few MB that decodes to gigabytes of pixels), exploit aimed at the decoder (the [ImageTragick family of CVEs](https://imagetragick.com/) is the canonical example for ImageMagick), or simply a file that looks like a JPEG but is something else.

**Detection**: Sharp throws on invalid input; content hash doesn't match expected; decoded pixel area exceeds a sane bound.

**Mitigation** — defense in depth, in this order:

1. **Magic-byte verification before passing to the decoder.** Check the first 8-16 bytes against the expected format signature (e.g., `FF D8 FF` for JPEG, `89 50 4E 47` for PNG, `52 49 46 46 ?? ?? ?? ?? 57 45 42 50` for WebP). Reject mismatches at the gateway, not inside libvips.
2. **Pixel-area cap, not just dimension cap.** Limit `width × height × frames` to something like 100 megapixels per request. This catches both extreme aspect ratios and animated bombs that pass per-axis checks.
3. **Disable untrusted loaders.** libvips honors `VIPS_BLOCK_UNTRUSTED=1`, which disables loaders flagged as risky for untrusted input (CSV, matrix, OpenSlide, …). The [libvips developer checklist](https://www.libvips.org/API/8.16/Developer-checklist.html) is the authoritative reference. Sharp inherits this; set the env var on the worker pods.
4. **Hash verification on upload.** Compute SHA-256 during upload, verify before marking complete; refuse partial uploads instead of leaving "ghost" assets.
5. **Sandbox the decoder.** Run transform workers in a separate pod from the gateway, drop Linux capabilities (`securityContext: { capabilities: { drop: ["ALL"] } }`), set a tight `seccomp` profile, and cap memory + CPU. A compromised decoder should not be able to reach the registry or the storage credentials directly.
6. **Prefer libvips over ImageMagick on untrusted input.** The libvips maintainer's [hardening advice](https://github.com/libvips/libvips/discussions/3705) is to stay current, block untrusted loaders, and ideally build with only the formats you need. ImageMagick's `policy.xml` can be hardened too, but its delegate-based attack surface is larger.
7. **Graceful error messages.** Map libvips and decoder errors to user-friendly responses. Do not echo the raw libvips error string back to the client — it can leak file paths or library versions useful to an attacker.

```javascript title="input-validation.js" collapse={1-3}
import sharp from "sharp"

async function validateImage(buffer) {
  try {
    const metadata = await sharp(buffer).metadata()

    // Cap decoded pixels across all frames, not just each axis
    const pixels = metadata.width * metadata.height * (metadata.pages || 1)
    if (pixels > 100_000_000) {
      return { valid: false, error: "Image exceeds the 100-megapixel limit" }
    }

    // Check for minimum size (likely corrupt if too small)
    if (buffer.length < 100) {
      return { valid: false, error: "Image file too small, possibly corrupt" }
    }

    return { valid: true, metadata }
  } catch (error) {
    return { valid: false, error: `Invalid image: ${error.message}` }
  }
}
```

## Trade-offs and limits

1. **Synchronous-first over queue-first**: higher p99 latency for small images in exchange for a client that never has to poll. Large images fall back to async.
2. **Efficiency locks over safety locks**: Redlock prevents most duplicate work without guaranteeing mutual exclusion. Idempotent, content-addressed writes make that acceptable.
3. **Edge authentication over origin-only**: more moving parts, much better private-content latency and origin load.
4. **Storage tiering over uniform hot storage**: lower storage rates at the price of retrieval latency and minimum-duration charges.

Not covered: video transcoding (see [Video transcoding pipeline design](./video-transcoding-pipeline.md)), real-time collaborative editing, GPU transforms such as background removal or upscaling, and data-residency requirements beyond CDN region settings.

## Terminology

| Term                           | Definition                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------- |
| **Asset**                      | An original uploaded image, stored with its content hash                                      |
| **Derived Asset**              | A transformed version of an asset, identified by the hash of (original + operations)          |
| **Content-Addressed**          | Storage keyed by content hash rather than arbitrary ID; same content → same key               |
| **Fencing Token**              | Monotonically increasing token used to detect stale lock holders                              |
| **Operations Hash**            | SHA-256 of (canonical operation string + original content hash + output format)               |
| **Signed URL**                 | URL with cryptographic signature proving authorization; includes expiration timestamp         |
| **Storage Tier**               | Cost/latency class: hot, warm, cold; cold retrieval ranges from ms to hours by storage class  |
| **Transform Canonicalization** | Normalizing operation parameters to ensure equivalent transforms produce identical cache keys |

## Further reading

### Specifications and Official Documentation

- [RFC 2104 - HMAC](https://datatracker.ietf.org/doc/html/rfc2104) - HMAC construction used for signed URLs
- [AV1 Image File Format (AVIF)](https://aomediacodec.github.io/av1-avif/) - AOM AVIF specification
- [WebP Container Specification](https://developers.google.com/speed/webp/docs/riff_container) - Google WebP format spec
- [HTTP Caching (RFC 9111)](https://www.rfc-editor.org/rfc/rfc9111) - HTTP caching semantics

### Core Library Documentation

- [Sharp Documentation](https://sharp.pixelplumbing.com/) - High-performance Node.js image processing
- [Sharp Performance Benchmarks](https://sharp.pixelplumbing.com/performance/) - 89.63 ops/sec AMD64 JPEG, ~26× faster than jimp
- [Sharp Changelog v0.35.0](https://sharp.pixelplumbing.com/changelog/v0.35.0/) - 10 June 2026 release notes (libvips 8.18, Node.js >= 20.9.0)
- [libvips 8.18 release notes](https://www.libvips.org/2025/12/04/What's-new-in-8.18.html) - UltraHDR, camera RAW, Oklab
- [Redis Distributed Locks](https://redis.io/docs/latest/develop/clients/patterns/distributed-locks/) - Official Redlock documentation

### Design Rationale and Analysis

- [How to do Distributed Locking](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) - Martin Kleppmann's Redlock analysis (fencing tokens, timing assumptions)
- [Is Redlock Safe?](https://antirez.com/news/101) - Salvatore Sanfilippo's (antirez) response

### Browser Support and Format Comparison

- [Can I Use: AVIF](https://caniuse.com/avif) - 96.6% global support (late 2026)
- [Can I Use: WebP](https://caniuse.com/webp) - 97.3% global support (late 2026)
- [WebP Compression Study](https://developers.google.com/speed/webp/docs/webp_study) - WebP vs JPEG at equivalent SSIM
- [JPEG XL decoding (image/jxl) in Blink](https://chromestatus.com/feature/5114042131808256) - decoder merged 13 January 2026, shipped in Chrome 145 (10 February 2026) behind `enable-jxl-image-format`
- [Shipping JPEG XL in Chrome](https://developer.chrome.com/blog/jpeg-xl-in-chrome) - decoding enabled by default from Chrome 155 (October 2026)

### Cloud Provider SDKs

- [AWS SDK for JavaScript v3](https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/) - S3 client
- [Google Cloud Storage Node.js](https://cloud.google.com/nodejs/docs/reference/storage/latest) - GCS client
- [Azure Blob Storage SDK](https://learn.microsoft.com/en-us/javascript/api/@azure/storage-blob/) - Azure Storage client

### Edge Computing

- [Cloudflare Workers Documentation](https://developers.cloudflare.com/workers/) - Edge compute platform
- [CloudFront Functions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-functions.html) - AWS edge compute
- [Fastly Compute](https://www.fastly.com/products/edge-compute) - Fastly edge platform

### Frameworks and Tools

- [Fastify](https://fastify.dev/) - Low-overhead Node.js web framework
- [PostgreSQL JSONB](https://www.postgresql.org/docs/current/datatype-json.html) - JSON support documentation
- [Prometheus](https://prometheus.io/docs/introduction/overview/) - Monitoring and alerting toolkit
