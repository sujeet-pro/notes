---
title: "Design Instagram: Photo Sharing at Scale"
description: "Photo-sharing platform design at Instagram scale covering hybrid fan-out feed generation, multi-resolution image processing pipelines, 24-hour TTL Stories architecture, and ML-powered Explore recommendations serving billions of users."
date: 2026-09-23
lastVerified: 2027-01-02
tags: ["system-design", architecture, "distributed-systems", databases, "interview-prep"]
---
# Design Instagram: Photo Sharing at Scale

Instagram crossed [3 billion monthly active users in September 2025](https://www.cnbc.com/2025/09/24/instagram-now-has-3-billion-monthly-active-users.html), serving photo and short-video traffic at a scale where every architectural choice — fan-out shape, image variant count, TTL on ephemeral media, ranking model topology — is dictated by power-law follower distributions, mobile network constraints, and ML inference budgets measured in milliseconds. This design walks through the image upload pipeline, the hybrid fan-out that bounds write amplification, the Stories TTL architecture, the MQTT-based real-time messaging path, and the multi-stage Explore recommender, citing the Instagram and Meta engineering posts that document each subsystem.

## Abstract

Instagram's architecture is structured around three load-shaping problems that any photo-sharing platform faces once it crosses a few hundred million users:

1. **Write amplification vs. read latency.** A post from a celebrity with tens of millions of followers would, under naive write-time fan-out, force tens of millions of timeline cache updates. A hybrid fan-out — push for "normal" accounts, pull-merge for high-fan-out accounts — bounds the per-post write cost while keeping cached reads in the low-millisecond range.
2. **Ephemeral vs. persistent content.** Stories (24-hour TTL) and feed posts (permanent) have different read patterns and different lifetime budgets. Stories ride aggressive client prefetch and TTL-synced caching; posts ride tiered object storage with CDN caching.
3. **Cold start vs. engagement optimization.** New sessions need value immediately; returning sessions need personalization. Meta's [Instagram Explore recommender](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/) uses Two Towers retrieval to narrow billions of candidates to thousands, then a multi-task neural ranker to produce the final ordering. It sits inside an Instagram-wide recommendation stack of [over 1,000 production ML models](https://engineering.fb.com/2025/05/21/production-engineering/journey-to-1000-models-scaling-instagrams-recommendation-system/).

## Requirements

### Functional Requirements

| Requirement          | Priority     | Notes                                                  |
| -------------------- | ------------ | ------------------------------------------------------ |
| Photo/video upload   | Core         | Multiple resolutions, filters, up to 20 items per post |
| Feed (home timeline) | Core         | Ranked, personalized, infinite scroll                  |
| Stories              | Core         | 24-hour ephemeral, ring UI, reply capability           |
| Follow/unfollow      | Core         | Social graph management                                |
| Likes and comments   | Core         | Real-time counts, threaded comments                    |
| Direct messages      | Core         | Real-time chat, media sharing                          |
| Explore page         | Core         | Content discovery, personalized recommendations        |
| Search               | Core         | Users, hashtags, locations                             |
| Notifications        | Core         | Likes, comments, follows, DM alerts                    |
| Reels                | Extended     | Short-form video (separate video pipeline)             |
| Shopping             | Out of scope | E-commerce integration                                 |
| Ads                  | Out of scope | Separate ad-tech stack                                 |

### Non-Functional Requirements

| Requirement           | Target                    | Rationale                                  |
| --------------------- | ------------------------- | ------------------------------------------ |
| Upload availability   | 99.9%                     | Brief maintenance acceptable               |
| Feed availability     | 99.99%                    | Core engagement driver                     |
| Feed load latency     | p99 < 500ms               | User experience threshold                  |
| Stories load latency  | p99 < 200ms               | Tap-and-swipe UX requires instant response |
| Image processing time | < 10s                     | User waits for upload confirmation         |
| DM delivery latency   | p99 < 500ms               | Real-time conversation expectation         |
| Notification delivery | < 2s                      | Engagement driver                          |
| Feed freshness        | < 30s for non-celebrities | Balance freshness vs. ranking quality      |

### Scale Estimation

These numbers blend Meta's published headline figures (MAU, ML model count) with order-of-magnitude estimates that are common in system-design write-ups but **not** officially disclosed (DAU, uploads/day, average image size). Meta [stopped reporting per-app user numbers quarterly in April 2024](https://www.cnbc.com/2025/09/24/instagram-now-has-3-billion-monthly-active-users.html). The 500M DAU input is deliberately low: Instagram [reported 500M daily actives](https://techcrunch.com/2017/09/25/instagram-now-has-800-million-monthly-and-500-million-daily-active-users/) back in 2017, when it had 800M monthly users.

```text title="Instagram-scale capacity model (2025 baseline)"
Monthly active users:   3,000M  (Meta, Sept 2025 announcement)
Daily active users:     ~500M   (conservative sizing floor; Instagram reported 500M daily in Sept 2017)
Photos uploaded daily:  ~100M   (estimate; older "95M+" figures from circa 2018)

Upload traffic (estimate)
  100M uploads/day        ≈ 1,150 uploads/second average
  Peak (3x)               ≈ 3,500 uploads/second
  Avg compressed payload  ≈ 2 MB per image
  Daily ingestion         ≈ 200 TB/day at the wire

Per-image storage (estimate)
  Original                  2 MB
  Derived variants          4 (1080 / 640 / 320 wide, plus a 150 px square)
  Total stored per image    ≈ 5 MB (original + variants, generous)
  Daily storage growth      ≈ 500 TB/day before replication

Feed reads (estimate)
  500M DAU × 20 sessions    ≈ 10B feed reads/day
  Average rate              ≈ 115K reads/second
  Peak                      ≈ 350K+ reads/second

Social graph (estimate)
  Average followers/user    ~150 (skewed by power law)
  Accounts with > 1M followers ~50,000
  Graph edges               ~4 × 10^11 (3B users × 150)
```

**CDN efficiency.** Photo and video traffic follows a strong power-law: a small fraction of media accounts for most reads. Assuming a 95% edge cache hit rate (which is what an Instagram-shape CDN should be tuned for), the origin only sees the cold tail:

```text title="origin load with a 95% CDN hit rate"
Media requests     ≈ 350K feed reads/s × ~10 images each (assumed) ≈ 3.5M/s peak
Reads to origin    ≈ 5% × 3.5M ≈ 175K/s
Hot content        served almost entirely from the CDN edge
Cold tail          dominates origin egress and storage I/O
```

## Design Paths

### Path A: Push-First Fan-out

**Best when:**

- Smaller scale (<100M users)
- Read latency is critical
- Most users have similar follower counts (no extreme outliers)

**Architecture:**

On post creation, push the post ID to every follower's timeline cache. Reads are O(1) cache lookups.

**Trade-offs:**

- ✅ Extremely fast reads (pre-computed timelines)
- ✅ Simple read path (single cache lookup)
- ❌ Massive write amplification for popular accounts
- ❌ Wasted writes for inactive followers
- ❌ Storage growth (N timeline entries per post, where N = followers)

**Real-world example:** Instagram [wrote in 2011](https://medium.com/instagram-engineering/what-powers-instagram-hundreds-of-instances-dozens-of-technologies-adf2e22da2ad) that it fanned feeds out on write through Gearman task queues, with the main feed held in Redis. Twitter is the well-known case of push straining at the top end: one tweet from a very large account means millions of timeline writes, which is why Twitter moved towards merging such accounts at read time.

### Path B: Pull-Only Fan-out

**Best when:**

- Read latency tolerance is higher
- Storage cost is primary concern
- Feed freshness can be slightly stale

**Architecture:**

On feed request, query the social graph for followed users, fetch their recent posts, merge and rank.

**Trade-offs:**

- ✅ No write amplification
- ✅ Minimal storage (posts stored once)
- ✅ Always fresh (computed at read time)
- ❌ High read latency (multiple DB queries)
- ❌ Expensive computation per request
- ❌ Difficult to rank effectively (limited time for ML)

**Real-world example:** Pull is not automatically a dead end. Facebook's News Feed [Multifeed](https://engineering.fb.com/2015/03/10/production-engineering/serving-facebook-multifeed-efficiency-performance-gains-through-redesign/) system assembles feeds at read time: aggregators query in-memory leaf servers that index recent actions. Making pull fast takes that kind of dedicated, memory-heavy infrastructure; naive per-request database fan-in does not.

### Path C: Hybrid Fan-out

**Best when:**

- Massive scale with power-law follower distribution
- Sub-second read latency required
- High-fan-out accounts exist (>1M followers)

**Architecture:**

- **Long-tail accounts (low follower count, commonly modeled at < 5–10K followers in public write-ups)**: push the new post id into each follower's timeline cache on write.
- **High-fan-out accounts (above the threshold)**: keep posts in a per-author store and merge them in at read time.
- **Inactive followers**: skip fan-out for them and compute on demand if they return.

> [!NOTE]
> Neither company has published a production threshold. Raffi Krikorian's [Timelines at Scale](https://www.infoq.com/presentations/Twitter-Timeline-Scalability/) (QCon 2013) is the canonical talk on Twitter's home timeline: push-on-write into Redis-backed timelines for the long tail, merge at read time for the heaviest accounts. The 5–10K follower band comes from [community write-ups](http://web.archive.org/web/20260618050220/https://www.abstractalgorithms.dev/write-time-vs-read-time-fan-out). Applying the hybrid to Instagram is this design's choice, not something Instagram has disclosed. The right threshold is where the marginal cost of fan-out writes exceeds the marginal cost of read-time merges.

**Trade-offs:**

- ✅ Bounded write amplification (capped at the threshold)
- ✅ Fast reads for most users (cache hit + small merge)
- ✅ Handles celebrity scale without storage explosion
- ❌ Two code paths to maintain
- ❌ Merge logic adds complexity
- ❌ Posts from above-threshold accounts pay a small read-time merge cost

### Path Comparison

| Factor                  | Push-First                  | Pull-Only                                   | Hybrid                                       |
| ----------------------- | --------------------------- | ------------------------------------------- | -------------------------------------------- |
| Read cost               | O(1)                        | O(following × posts)                        | O(1) + O(large accounts followed)            |
| Write cost per post     | O(followers)                | O(1)                                        | O(followers) below the threshold, O(1) above |
| Timeline entries        | One per follower            | None                                        | One per follower below the threshold         |
| Code complexity         | Low                         | Low to write, hard to make fast             | Medium                                       |
| Freshness               | Delayed by fan-out lag      | Immediate                                   | Fan-out lag, except for large accounts       |
| Fits                    | Modest, even follower counts | Small scale, or dedicated in-memory serving | Large, skewed follower graphs                |

### This Article's Focus

The rest of this article assumes **Path C (Hybrid Fan-out)** as the production design, because:

1. At Instagram's scale (3B MAU as of [Sept 2025](https://www.cnbc.com/2025/09/24/instagram-now-has-3-billion-monthly-active-users.html)) the per-post write cost has to be bounded.
2. The top of the follower distribution (Cristiano Ronaldo's account had about 680M followers in 2026) makes pure push impractical — a single post would dominate the cluster's write capacity.
3. The merge is cheap in the common case: a typical user follows only a handful of above-threshold accounts.

## High-Level Design

### Component Overview

```mermaid
%% Diagram: Service Architecture — Write & Media Path
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENTS["Client Apps<br/>iOS, Android, Web"]
    GW["API Gateway<br/>Auth + Rate Limit"]
    UPLOAD["Upload Service"]
    POST["Post Service<br/>CRUD"]
    SOCIAL["Social Service<br/>Follow Graph"]
    IMG["Image Processor<br/>Resize + Filter"]
    FANOUT["Fan-out Workers<br/>Timeline Population"]
    PG[("PostgreSQL<br/>Posts")]
    CASS[("Cassandra<br/>Social Graph")]
    REDIS[("Redis<br/>Timeline Cache")]
    S3[("Object Store<br/>Media")]
    CDN["CDN Edge<br/>Media Delivery"]

    CLIENTS --> GW
    GW --> UPLOAD
    GW --> POST
    GW --> SOCIAL
    UPLOAD --> IMG --> S3 --> CDN
    POST --> PG
    POST --> FANOUT --> REDIS
    FANOUT --> SOCIAL
    SOCIAL --> CASS
```

*Service architecture (write & media path): API Gateway routes uploads and posts; image processor and fan-out workers populate timeline caches and CDN.*

```mermaid
%% Diagram: Service Architecture — Read, Discovery & Realtime
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENTS["Client Apps<br/>iOS, Android, Web"]
    GW["API Gateway<br/>Auth + Rate Limit"]
    FEEDS["Feed & Stories<br/>Timeline + Ephemeral"]
    DISCOVER["Search & Explore<br/>Discovery + Recs"]
    REALTIME["DM & Notifications<br/>Chat + Push"]
    RANK["Ranking<br/>ML Models"]
    REDIS[("Redis<br/>Timeline Cache")]
    ES[("Elasticsearch<br/>Search Index")]
    MQTT["MQTT Broker<br/>Real-time Push"]

    CLIENTS --> GW
    GW --> FEEDS
    GW --> DISCOVER
    GW --> REALTIME
    FEEDS --> REDIS
    FEEDS --> RANK
    DISCOVER --> RANK
    DISCOVER --> ES
    REALTIME --> MQTT --> CLIENTS
```

*Service architecture (read, discovery & realtime): feed, search, explore, DM, and notification services backed by ranking, caches, and MQTT push.*

### Service Responsibilities

| Service              | Responsibility                          | Data Store        | Key Operations                      |
| -------------------- | --------------------------------------- | ----------------- | ----------------------------------- |
| Upload Service       | Media ingestion, validation, processing | S3, PostgreSQL    | Resize, filter, generate variants   |
| Post Service         | Post CRUD, metadata management          | PostgreSQL        | Create, update, delete, soft-delete |
| Feed Service         | Timeline generation, ranking            | Redis, PostgreSQL | Fan-out, merge, rank                |
| Stories Service      | Ephemeral content management            | Redis (TTL), S3   | Create, expire, ring ordering       |
| Social Service       | Follow graph management                 | Cassandra         | Follow, unfollow, follower lists    |
| Search Service       | User/hashtag/location search            | Elasticsearch     | Index, query, autocomplete          |
| Explore Service      | Content discovery, recommendations      | ML platform       | Candidate retrieval, ranking        |
| DM Service           | Real-time messaging                     | Cassandra, Redis  | Send, receive, sync                 |
| Notification Service | Push and in-app notifications           | PostgreSQL, Redis | Queue, dedupe, deliver              |

## Image Upload Service

### Upload Flow

```mermaid
%% Diagram: Two-phase upload — safety/EXIF + variants, then post creation triggers fan-out
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant US as Upload Svc
    participant SAFE as Safety + EXIF
    participant IMG as Processor
    participant S3 as Object + CDN
    participant PS as Post Svc

    C->>US: POST /upload
    US->>US: validate size + format
    US->>S3: store original (private)
    US->>SAFE: PhotoDNA / PDQ + classifiers
    SAFE-->>US: allow / block / review
    US->>IMG: process
    IMG->>IMG: apply orientation, strip EXIF, resize, filter
    IMG->>S3: write variants + warm edge
    US-->>C: 200 {media_id}

    Note over C: caption + tags
    C->>PS: POST /posts
    PS-->>C: 201 {post_id}
    PS->>PS: hybrid fan-out (async)
```

*Two-phase upload: the media upload returns a media_id once safety checks and variants are done; creating the post triggers fan-out asynchronously.*

Mobile networks drop mid-upload, so uploads should be resumable (an upload id plus byte offsets) and `POST /posts` should carry an idempotency key, or a retry creates a double post. Media that is uploaded but never attached to a post needs garbage collection. If processing fails, retry from the stored original instead of asking the user to upload again.

### Image Processing Pipeline

**Input validation** follows Instagram's [image resolution help page](https://help.instagram.com/1631821640426723/):

- Photos between **320 and 1080 px** wide keep their resolution; narrower ones are enlarged to 320 px and wider ones scaled down to 1080 px.
- Supported feed aspect ratios run from 1.91:1 (landscape) to 3:4 (portrait), that is 566 to 1440 px tall at 1080 px wide. Anything else is cropped.
- This design accepts JPEG, PNG and HEIC, and transcodes HEIC to a format every client can decode.
- Clients compress before sending, so the server typically sees a few MB per photo.

**Metadata sanitization (EXIF stripping).** Camera-generated JPEG/HEIC files carry EXIF blocks that frequently include precise GPS coordinates, device serial numbers, and capture timestamps. Any photo-sharing platform must strip privacy-sensitive EXIF tags before serving variants from the CDN — public-share variants typically retain only orientation, color profile, and a sanitized capture timestamp; GPS, serial numbers, and thumbnail-embedded EXIF are dropped. The original may keep the full EXIF in private storage for the uploader's own archive view, but it is never served to followers. This is a small re-encode step that runs alongside variant generation, cheap relative to the resize ladder. One classic bug: rotate the pixels according to the orientation tag *before* dropping it, or portrait photos come out sideways.

**Safety scanning (hash matching at the edge of the pipeline).** Before a media id becomes addressable from a public CDN URL, every upload is hashed with perceptual hashes (Microsoft's [PhotoDNA](https://www.microsoft.com/en-us/photodna); Meta's [PDQ image hash and TMK+PDQF video hash](https://about.fb.com/news/2019/08/open-source-photo-video-matching/), open-sourced in 2019) and matched against known-CSAM hash lists such as [NCMEC's](https://www.missingkids.org/gethelpnow/cybertipline/cybertiplinedata), plus internal classifiers for nudity, violence, and policy-violating content. Hash matches block the post and trigger an NCMEC report; classifier hits route into human review queues. A match is not an equality test: PDQ is a 256-bit hash compared by Hamming distance, and its authors suggest starting with a distance of 31 or less as a match and discarding hashes with a quality score of 49 or less[^pdq]. Hashing is cheap next to resizing, so the pipeline can run it inline rather than as a deferred audit. Meta also runs perceptual-hash matching against terror content via the [GIFCT shared hash database](https://gifct.org/hsdb/).

[^pdq]: [PDQ README](https://github.com/facebook/ThreatExchange/blob/main/pdq/README.md), facebook/ThreatExchange.

**Resolution variants generated.** The exact ladder is implementation-specific; this one is representative. Variants keep the photo's aspect ratio, except the square thumbnail.

| Variant   | Size              | Use case                      |
| --------- | ----------------- | ----------------------------- |
| Large     | 1080 px wide      | Feed (high-DPI devices)       |
| Medium    | 640 px wide       | Feed (standard devices)       |
| Small     | 320 px wide       | Grid view                     |
| Thumbnail | 150 × 150 (crop)  | Notifications, search results |

**Filter processing.** On modern devices the heavy lifting is done on-device via GPU shaders (Metal on iOS, OpenGL ES / Vulkan on Android), so the server pipeline only has to deal with already-baked pixels for filtered uploads. Server-side filtering is a fallback path (for example, web uploads). Conceptually a filter is:

```text title="filter pipeline"
output = Blend( Adjust( LUT(input) ) )

  LUT        3D color look-up table (per-filter asset)
  Adjust     brightness / contrast / saturation / warmth
  Blend      vignette, frame, grain overlay
```

**Processing time budget:**

| Operation          | Target | Notes                                |
| ------------------ | ------ | ------------------------------------ |
| Upload to storage  | < 2s   | Depends on connection                |
| Safety scan        | < 1s   | Hashing plus classifiers             |
| Generate variants  | < 3s   | Parallel processing                  |
| Filter application | < 1s   | GPU-accelerated                      |
| CDN warming        | async  | Not on the user's critical path      |
| **Total**          | < 10s  | User-perceived upload time, with headroom |

### Storage Strategy

**Object storage layout:**

```text title="object key layout"
s3://instagram-media/
  /{user_id}/
    /{media_id}/
      original.jpg          # Raw upload, private
      1080.jpg             # Full resolution
      640.jpg              # Medium
      320.jpg              # Small
      150.jpg              # Thumbnail
      metadata.json        # EXIF, dimensions, filter applied
```

**CDN caching rules:**

| Content Type     | Cache Duration | Cache Key             |
| ---------------- | -------------- | --------------------- |
| Variants         | 1 year         | `{media_id}/{size}`   |
| Profile pictures | 1 hour         | `{user_id}/profile`   |
| Stories media    | 24 hours       | `{story_id}/media`    |

Long TTLs have a catch: deleting a photo, taking it down or making an account private must purge the CDN (or rely on short-lived signed URLs), not just remove the origin object. The original is never a CDN object.

**Storage tiering (power-law optimization):** photo workloads at this scale follow a textbook hot/warm/cold split, and Meta has published the two papers that shape the canonical design — [Haystack](https://www.usenix.org/legacy/event/osdi10/tech/full_papers/Beaver.pdf) for hot blobs (OSDI 2010) and [f4](https://www.usenix.org/system/files/conference/osdi14/osdi14-paper-muralidhar.pdf) for warm blobs (OSDI 2014). The conceptual ladder used by any photo-sharing platform of this shape is:

| Tier | Inspired by | Storage shape | Replication | Access pattern |
| ---- | ----------- | ------------- | ----------- | -------------- |
| Hot  | Haystack    | Append-only volume files; in-memory needle index; one disk seek per read | 3x replicated | Recent uploads, top of the long-tail |
| Warm | f4          | Reed-Solomon (10,4) erasure coding inside a cell; XOR coding across regions | Effective replication ~2.1x (vs. 3.6x in Haystack) | Older content, access rate has decayed |
| Cold | Archive     | Deep archive on cheap media | Geo-redundant | Rarely accessed, kept for durability + recall |

```text title="tiering policy"
Hot   (Haystack-style volumes):       new uploads, anything still read heavily, profile photos
Warm  (f4-style erasure-coded cells): photos older than ~3 months whose read rate has dropped
Cold  (deep archive):                 older than 1 year and not read for 90 days (assumed policy)
```

The hot/warm boundary comes from f4's [own analysis](https://www.usenix.org/system/files/conference/osdi14/osdi14-paper-muralidhar.pdf) of Facebook's BLOBs: one month was a safe delimiter for most types, three months for photos, and profile photos were not moved to warm storage at all. Age is only a proxy for request rate, so migrate on both.

> [!NOTE]
> Haystack's central optimization is keeping the (volume, offset, size) index for every needle in main memory, so a hot read is at most one disk seek. f4 trades a small read-amplification penalty for a large storage win — its Reed-Solomon (10,4) coding tolerates four simultaneous block failures inside a cell, and adding XOR coding across datacenters brings effective replication from Haystack's 3.6x down to 2.1x. The hot-vs-warm decision is a function of access rate, age and content type.

```mermaid
%% Diagram: Photo storage tiers — Haystack-style hot, f4-style warm, cold archive
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    UP["Client Upload"]
    IP["Image Processor"]
    HOT[("Hot tier<br/>Haystack-style append-only volumes<br/>3x replication<br/>in-memory needle index")]
    WARM[("Warm tier<br/>f4-style erasure-coded cells<br/>Reed-Solomon (10,4) + XOR across regions<br/>Effective replication ~2.1x")]
    COLD[("Cold tier<br/>Deep archive<br/>Geo-redundant<br/>>1 year, rare access")]
    CDN["CDN edge<br/>Serves 95%+ of reads"]

    UP --> IP --> HOT
    HOT -- "older than ~3 months,<br/>read rate dropped" --> WARM
    WARM -- "older than 1 year,<br/>rarely read" --> COLD
    HOT --> CDN
    WARM -. "cold tail re-fetch" .-> CDN
```

*Photo storage tiers: Haystack-style hot tier, f4-style warm tier with Reed-Solomon (10,4) plus cross-region XOR, geo-redundant cold archive.*

## Feed Generation Service

### Hybrid Fan-out Implementation

```mermaid
%% Diagram: Hybrid fan-out
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    POST[New Post Created]
    CHECK{Followers > 10K?}
    POST --> CHECK

    CHECK -->|No| GETFOLL[Get Follower List]
    GETFOLL --> FANOUT[Fan-out Workers]
    FANOUT --> WRITE[Write to Timeline Caches]
    WRITE --> REDIS[("Redis Timeline Caches<br/>timeline:N")]

    CHECK -->|Yes| CELEB[("Celebrity Posts Store")]

    READ[User Opens Feed]
    READ --> CACHE[Read Timeline Cache]
    READ --> MERGE[Merge Celebrity Posts]
    CACHE --> RANK[Ranking Service]
    MERGE --> RANK
    RANK --> RESPONSE[Ranked Feed Response]

    REDIS -.-> CACHE
    CELEB -.-> MERGE
```

*Hybrid fan-out: regular users trigger push to follower caches; celebrity posts stored separately and merged at read time.*

### Edge Cases and Failure Modes

The happy path is the easy part. These are what make fan-out interesting:

| Case | What goes wrong | Handling |
| ---- | --------------- | -------- |
| Fan-out worker retries | Follower gets the post twice | `ZADD` with the same member is idempotent |
| Post deleted, author unfollowed or blocked | Stale ids sit in millions of timelines | Do not rewrite timelines; filter at read time while hydrating posts |
| Account crosses the threshold upwards | Recent posts are both pushed and pulled | Deduplicate by post id in the merge |
| Account drops below the threshold | Posts published while above it were never pushed | Keep pulling that author until those posts age out of typical timelines |
| Inactive user returns | No cached timeline | Rebuild from followed authors' post lists, then resume push |
| Redis node lost | Timelines gone | The cache is derived data; rebuild from the post store |
| Backlog in the fan-out queue | Followers see posts late | Alert on queue lag; shed inactive followers first |

### Timeline Cache Structure

**Redis data model:**

```bash
# Timeline cache (sorted set by timestamp)
ZADD timeline:{user_id} {timestamp} {post_id}

# Keep last 800 posts per timeline
ZREMRANGEBYRANK timeline:{user_id} 0 -801

# Post metadata cache (hash)
HSET post:{post_id}
  author_id "{user_id}"
  media_url "{cdn_url}"
  caption "{text}"
  like_count {count}
  created_at {timestamp}

# Celebrity posts (separate sorted set per celebrity)
ZADD celebrity:{user_id}:posts {timestamp} {post_id}
```

**Timeline composition at read:**

```python
def get_feed(user_id, cursor=None, limit=20):
    # cursor = (timestamp_ms, post_id) of the oldest post on the previous page
    max_score = cursor[0] if cursor else "+inf"

    def older_than_cursor(key):
        # The score bound is inclusive so posts sharing the cursor's millisecond are not lost;
        # fetch a few extra to cover them. Assumes a client with decode_responses=True.
        rows = redis.zrevrangebyscore(key, max_score, "-inf", start=0, num=limit + 10, withscores=True)
        return {(int(ts), post_id) for post_id, ts in rows if cursor is None or (int(ts), post_id) < cursor}

    candidates = older_than_cursor(f"timeline:{user_id}")
    for celeb_id in get_followed_celebrities(user_id):  # pipeline these in production
        candidates |= older_than_cursor(f"celebrity:{celeb_id}:posts")

    # Cut the page by time first, then rank inside it
    page = sorted(candidates, reverse=True)[:limit]
    next_cursor = page[-1] if page else None
    return ranking_service.rank(user_id, [post_id for _, post_id in page]), next_cursor
```

The subtlety is that ranking and cursor pagination fight each other. If you rank 40 candidates and return the best 20, no timestamp cursor can describe what is left: the next page either repeats posts or skips them. Cutting the page by time and ranking within it is simple and stable, but a great post 50 items down cannot bubble up. The alternative is to rank a large window once, store the ordered ids for the session, and page through that snapshot by position.

### Feed Ranking

Instagram's ranking systems use deep neural networks fed by large sets of dense and sparse features. For the discovery surface, Meta's [2019 Explore write-up](https://ai.meta.com/blog/powered-by-ai-instagrams-explore-recommender-system/) reported extracting 65 billion features and making 90 million model predictions every second.

**Signal categories:**

| Category     | Signals                                    | Illustrative weight |
| ------------ | ------------------------------------------ | --------------- |
| Relationship | DM history, profile visits, comments, tags | High            |
| Interest     | Content type engagement, hashtag affinity  | High            |
| Timeliness   | Post age, time since last seen             | Medium          |
| Popularity   | Like velocity, comment rate, share count   | Medium          |
| Creator      | Posting frequency, content quality score   | Low             |

**Ranking model architecture:**

```text title="multi-task ranker"
Input: User embeddings + Post embeddings + Context features
  ↓
Feature extraction (large dense + sparse feature set)
  ↓
Multi-task neural network
  ↓
Outputs:
  - P(like)
  - P(comment)
  - P(save)
  - P(share)
  - P(time_spent > 10s)
  ↓
Weighted combination → Final score
```

### Consistency and Pagination

**Consistency model:**

| Operation                | Consistency        | Rationale                           |
| ------------------------ | ------------------ | ----------------------------------- |
| Own post visibility      | Strong (immediate) | User expects to see own post        |
| Follower timeline update | Eventual (< 30s)   | Acceptable delay for feed freshness |
| Like/comment counts      | Eventual (< 5s)    | Tolerable for social proof          |
| Unfollow propagation     | Strong (immediate) | Privacy expectation                 |

**Cursor-based pagination:**

```jsonc
// Request
GET /feed?cursor=eyJ0cyI6MTY0...&limit=20

// Response
{
  "posts": [...],
  "next_cursor": "eyJ0cyI6MTY0...",
  "has_more": true
}

// Cursor structure (base64-encoded)
{
  "ts": 1640000000,  // Timestamp of last item
  "pid": "abc123",   // Post ID (for tie-breaking)
  "v": 2             // Cursor version (for migrations)
}
```

**Why cursor-based (not offset-based):**

- Timeline changes between requests (new posts arrive)
- Offset pagination causes duplicates or missed posts
- A `(timestamp, post id)` cursor is stable: "posts older than X" returns the same set, and the id breaks ties between posts created in the same millisecond

## Stories Service

### Architecture

Stories have fundamentally different requirements than feed posts:

| Property         | Posts       | Stories              |
| ---------------- | ----------- | -------------------- |
| Lifetime         | Permanent   | 24 hours             |
| Load time target | < 500ms     | < 200ms              |
| Caching strategy | CDN + Redis | Aggressive prefetch  |
| Ranking          | Complex ML  | Recency + engagement |

```mermaid
%% Diagram: Stories architecture — prefetch and TTL-synced caching
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Client"
        APP[App] --> PREFETCH[Prefetch Manager]
        PREFETCH --> LOCAL[(Local Cache)]
    end

    subgraph "Stories Service"
        API[Stories API]
        RING[Ring Ordering Service]
        TTL[TTL Manager]
    end

    subgraph "Storage"
        REDIS[(Redis<br/>Story Metadata<br/>24h TTL)]
        S3[(S3<br/>Story Media)]
        CDN[CDN Edge]
    end

    APP --> API
    API --> RING --> REDIS
    TTL --> REDIS
    S3 --> CDN --> PREFETCH
```

*Stories architecture: aggressive client-side prefetch with TTL-synced caching. Ring ordering determines story tray sequence.*

### Story Ring Ordering

The "Stories ring" (horizontal tray at top) orders accounts by engagement signals:

**Ordering factors:**

1. Accounts with unseen stories (always first)
2. DM interaction frequency
3. Profile visit frequency
4. Comment/like history
5. Story view history (accounts you consistently view)

**Data model:**

```bash
# Story metadata (expires with TTL)
SETEX story:{story_id} 86400 '{"author_id": "123", "media_url": "https://...", "created_at": 1640000000, "reply_enabled": true}'

# Viewers live in their own set: rewriting a JSON blob on every view loses concurrent updates
SADD story:{story_id}:viewers {viewer_id}
EXPIRE story:{story_id}:viewers 86400

# Author's active stories. Members do not expire on their own, so trim on read
ZADD user:{user_id}:stories {created_at} {story_id}
ZREMRANGEBYSCORE user:{user_id}:stories -inf {now - 86400}

# Story ring ordering per viewer
ZADD user:{viewer_id}:story_ring {engagement_score} {author_id}
```

A very large account collects millions of views per story, which makes that viewer set big and hot. Keep a counter for the number, and shard or cap the list.

### Prefetch Strategy

**Client-side behavior:**

```text title="prefetch behavior"
On app open:
1. Fetch story ring ordering (lightweight API call)
2. Prefetch first 3 story authors' media (background)
3. As user views stories, prefetch next 2 authors ahead

On story view:
1. Preload all segments of current story
2. Preload first segment of next story
3. Mark current story as viewed (async)
```

**Why aggressive prefetch:**

- Stories UX is tap-tap-tap: any loading spinner breaks flow
- Media is small (compressed images/short videos)
- Users view multiple stories in sequence: sequential access pattern

### TTL and Expiration

**Server-side:**

- Redis keys set with 24-hour TTL
- Background job cleans up S3 media at TTL+1 hour (grace period for in-flight views), except stories the author has archived or added to a highlight
- Media URLs are signed to expire with the story, otherwise a copied CDN link outlives it

**Client-side:**

- Local cache expiry synced with server TTL
- Client computes remaining time from the server-provided `expires_at` and server time, not the device clock, which may be wrong
- Evict from local cache when TTL expires

## Direct Messages Service

### Architecture

Instagram DMs handle real-time messaging. Optional end-to-end encrypted chats were [discontinued after 8 May 2026](https://www.theguardian.com/technology/2026/mar/18/instagram-to-remove-end-to-end-encryption-for-private-messages-in-may), so this design lets the server read message content (encrypted in transit).

```mermaid
%% Diagram: DM send flow — client mutation manager, persist, push over MQTT
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant DMM as Alice's app<br/>(Mutation Manager)
    participant GW as API Gateway
    participant DM as DM Service
    participant CASS as Cassandra
    participant MQTT as MQTT Broker
    participant B as Bob (Recipient)

    DMM->>DMM: Save mutation to disk, show optimistic UI
    DMM->>GW: Send message (retry with backoff)
    GW->>DM: Forward with auth
    DM->>CASS: Persist message
    CASS-->>DM: Write confirmed
    DM->>MQTT: Publish to recipient channel
    MQTT-->>B: Push message
    DM-->>DMM: ACK, reconcile optimistic state
```

*DM flow: the client-side mutation manager saves the pending send and shows it optimistically; the server persists before it ACKs; MQTT delivers to the recipient.*

### MQTT for Real-time

Meta has used MQTT for mobile messaging since [Lucy Zhang's 2011 "Building Facebook Messenger" post](https://engineering.fb.com/2011/08/12/android/building-facebook-messenger/) — the original argument was that a persistent, lightweight pub/sub session beats HTTP polling on both latency and battery on mobile networks. This design uses the same approach for DMs; Meta has not published the current Instagram transport in detail.

| Property          | MQTT                                                                                    | WebSocket                              |
| ----------------- | --------------------------------------------------------------------------------------- | -------------------------------------- |
| Protocol overhead | [2-byte fixed header minimum](https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.pdf) | 2–14 bytes per frame                   |
| Keepalive         | Part of the protocol (Keep Alive interval, `PINGREQ`)                                   | Ping/pong frames; the app sets policy  |
| Reconnection      | Session state can survive (Clean Start = 0 plus Session Expiry Interval)                | Application-defined                    |
| QoS levels        | At-most-once / at-least-once / exactly-once (per hop)                                   | Application-defined                    |

MQTT's QoS covers one client-to-broker hop. End-to-end "delivered exactly once" still needs message ids and deduplication in the application.

**MQTT topic structure:**

```text title="example MQTT topic layout"
# User's DM inbox (subscribe on connect)
/u/{user_id}/inbox

# Thread-specific updates
/t/{thread_id}/messages

# Typing indicators
/t/{thread_id}/typing
```

### Direct's Mutation Manager (DMM)

Instagram's engineering team [built a dedicated mutation manager (DMM) for Direct](https://medium.com/instagram-engineering/making-direct-messages-reliable-and-fast-a152bdfd697f) to handle:

1. **Optimistic UI**: show the sent message immediately, reconcile with the server response
2. **Retries across cold starts**: requests are serialized to disk, so they survive an app crash
3. **Ordering**: messages are sent in the order the user sent them
4. **Retry policy**: automatic, configurable, with backoff

**Client-side queue:**

```typescript
interface QueuedMessage {
  localId: string // Client-generated UUID
  threadId: string
  content: string
  timestamp: number
  status: "pending" | "sent" | "failed"
  retryCount: number
}

// Persisted to IndexedDB/SQLite
// Survives app restarts
```

Retries make duplicates unless the server can recognise them. `localId` travels with the request and the server records it before writing the message, for example with a short-lived Cassandra table and `INSERT ... IF NOT EXISTS`.

### Cassandra Data Model

DMs use Cassandra for high write throughput and partition-local queries. Instagram has been a heavy Cassandra user since the early 2010s; in 2018 the team published [Rocksandra](https://medium.com/instagram-engineering/open-sourcing-a-10x-reduction-in-apache-cassandra-tail-latency-d64f86b43589), a RocksDB-backed pluggable storage engine for Cassandra that moves the storage path off the JVM heap. On one production cluster p99 read latency dropped from 60 ms to 20 ms, and GC stalls fell roughly 10x (2.5% to 0.3%). The Cassandra schema below describes the **logical** model; the 2018 post reports Rocksandra running in several of Instagram's production clusters, not that it is still the engine today.

```cql
-- Thread metadata
CREATE TABLE threads (
    thread_id UUID PRIMARY KEY,
    participant_ids SET<BIGINT>,
    created_at TIMESTAMP,
    last_message_at TIMESTAMP,
    last_message_preview TEXT
);

-- Messages partitioned by thread and month, so old threads do not grow one huge partition
CREATE TABLE messages (
    thread_id UUID,
    month INT,
    message_id TIMEUUID,
    sender_id BIGINT,
    content TEXT,
    media_url TEXT,
    PRIMARY KEY ((thread_id, month), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);

-- Retry deduplication
CREATE TABLE message_dedup (
    sender_id BIGINT,
    local_id UUID,
    message_id TIMEUUID,
    PRIMARY KEY ((sender_id, local_id))
) WITH default_time_to_live = 86400;

-- User's inbox (denormalized table for fast inbox loading)
CREATE TABLE user_inbox (
    user_id BIGINT,
    thread_id UUID,
    last_message_at TIMESTAMP,
    unread_count INT,
    PRIMARY KEY (user_id, last_message_at, thread_id)
) WITH CLUSTERING ORDER BY (last_message_at DESC, thread_id ASC);
```

The inbox table has a cost: `last_message_at` is part of the key, so every new message deletes a row and inserts another, and busy inboxes collect tombstones. Keying by `(user_id, thread_id)` and sorting in a cache avoids that, at the price of a cache that must be rebuilt on a miss.

## Explore and Recommendations

### System Scale

Per Meta's [Explore architecture post](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/) (2023):

- Hundreds of millions of people visit Explore every day.
- Recommendations are picked in real time from billions of items.
- The funnel has four stages: retrieval, first-stage ranking, second-stage ranking and final reranking.

Explore is one of many ranked surfaces: Instagram as a whole runs [1,000+ production ML models](https://engineering.fb.com/2025/05/21/production-engineering/journey-to-1000-models-scaling-instagrams-recommendation-system/) (Feed, Stories, Reels, comments, notifications and more).

### Multi-Stage Recommendation Pipeline

```mermaid
%% Diagram: Explore funnel — retrieval, two ranking stages, final reranking
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    POOL["Media pool<br/>billions of items"]

    subgraph RET["1. Retrieval: many sources"]
        TT["Two-tower ANN lookup"]
        SIM["Similar to past interactions"]
        HEUR["Heuristics, e.g. trending"]
    end

    FIRST["2. First-stage ranking<br/>lightweight two-tower model"]
    SECOND["3. Second-stage ranking<br/>multi-task, multi-label network"]
    FINAL["4. Final reranking<br/>integrity filters, diversity rules"]
    OUT["Explore grid"]

    POOL --> TT & SIM & HEUR
    TT & SIM & HEUR -->|thousands| FIRST
    FIRST -->|hundreds| SECOND
    SECOND --> FINAL --> OUT
```

*Explore funnel: each stage spends more compute on fewer candidates.*

- **Retrieval** draws hundreds of items per source. Sources can be heuristic or learned, real-time (recent interactions) or pre-generated (long-term interests).
- **First-stage ranking** reuses the two-tower shape because its embeddings cache well, but with a different goal: it is trained to predict what the second stage would say.
- **Second-stage ranking** is much heavier and can use user–item interaction features.
- **Final reranking** removes or demotes on integrity signals and applies diversity rules, such as not showing items from one author back to back.

### Two Towers Model (Retrieval)

Independent user and item networks ("towers") produce embeddings that are compared by dot product. Item embeddings are computed offline and indexed in an approximate nearest neighbor (ANN) service; the user embedding is computed online from fresh features. The price of that cacheability is that the towers never see each other, so features about a specific user–item pair have to wait for the heavy ranker.

**Architecture:**

```text title="two-tower retrieval"
User Tower:                     Item Tower:
[User features]                 [Item features]
      ↓                              ↓
   Dense layers                  Dense layers
      ↓                              ↓
User embedding (128d)           Item embedding (128d)
      ↓                              ↓
      └────── Dot product ──────────┘
                   ↓
           Similarity score
```

**User features:**

- Account-level embeddings (topical interests)
- Recent engagement history
- Social graph signals
- Demographic signals (age bucket, region)

**Item features:**

- Content embeddings (visual + text)
- Creator features
- Engagement statistics
- Content category

### Multi-Task Ranking

The second-stage ranker predicts multiple objectives at once, and a *value model* combines them into one score. Meta gives the form `W_click × P(click) + W_like × P(like) − W_see_less × P(see less) + …`; the weights below are illustrative, not Meta's:

```text title="multi-task scoring"
Outputs:
- P(like)        weight: 1.0
- P(comment)     weight: 2.0  (higher engagement)
- P(save)        weight: 3.0  (strong intent signal)
- P(share)       weight: 3.0
- P(follow)      weight: 5.0  (acquisition metric)
- P(hide)        weight: -10.0 (negative signal)

Final score = Σ(weight × probability)
```

### Model Training

Design targets for this system (not published Instagram figures):

- Models fine-tuned **hourly** with new engagement data, base models retrained weekly.
- A feature store updated in near real time.
- Ranking inference under 100 ms at p99, on accelerators.
- Every change A/B tested, with many experiments running at once.

## API Design

### Photo Upload

```http title="POST /api/v1/media/upload"
POST /api/v1/media/upload
Content-Type: multipart/form-data

Request:
- file: <binary>
- media_type: "image" | "video"
- filter_id: "clarendon" | "gingham" | ... (optional)

Response (200 OK):
{
  "media_id": "abc123",
  "urls": {
    "1080": "https://cdn.instagram.com/abc123/1080.jpg",
    "640": "https://cdn.instagram.com/abc123/640.jpg",
    "320": "https://cdn.instagram.com/abc123/320.jpg",
    "150": "https://cdn.instagram.com/abc123/150.jpg"
  },
  "expires_at": "2024-01-02T00:00:00Z"  // Media must be posted within 24h
}
```

### Create Post

```http title="POST /api/v1/posts"
POST /api/v1/posts

Request:
{
  "media_ids": ["abc123", "def456"],  // Up to 20 for carousel
  "caption": "Summer vibes 🌴",
  "location_id": "loc_789",           // Optional
  "tagged_users": ["user_111"],       // Optional
  "alt_text": "Beach sunset"          // Accessibility
}

Response (201 Created):
{
  "post_id": "post_xyz",
  "permalink": "https://instagram.com/p/xyz",
  "created_at": "2024-01-01T12:00:00Z"
}

Errors:
- 400: Invalid media_id (expired or not found)
- 400: Caption too long (> 2200 characters)
- 403: Tagged user has blocked you
- 429: Rate limited (design limit, e.g. > 25 posts/day)
```

### Feed

```http title="GET /api/v1/feed"
GET /api/v1/feed?cursor={cursor}&limit=20

Response (200 OK):
{
  "posts": [
    {
      "post_id": "post_xyz",
      "author": {
        "user_id": "user_123",
        "username": "photographer",
        "profile_pic_url": "https://...",
        "is_verified": true
      },
      "media": [
        {
          "type": "image",
          "url": "https://cdn.instagram.com/...",
          "width": 1080,
          "height": 1080,
          "alt_text": "Beach sunset"
        }
      ],
      "caption": "Summer vibes 🌴",
      "like_count": 1234,
      "comment_count": 56,
      "created_at": "2024-01-01T12:00:00Z",
      "viewer_has_liked": false,
      "viewer_has_saved": false
    }
  ],
  "next_cursor": "eyJ0cyI6MTY0...",
  "has_more": true
}
```

### Stories

```http title="GET /api/v1/stories/feed"
GET /api/v1/stories/feed

Response (200 OK):
{
  "story_ring": [
    {
      "user_id": "user_123",
      "username": "friend1",
      "profile_pic_url": "https://...",
      "has_unseen": true,
      "latest_story_ts": "2024-01-01T11:00:00Z"
    }
  ],
  "stories": {
    "user_123": [
      {
        "story_id": "story_abc",
        "media_url": "https://...",
        "media_type": "image",
        "created_at": "2024-01-01T11:00:00Z",
        "expires_at": "2024-01-02T11:00:00Z",
        "seen": false,
        "reply_enabled": true
      }
    ]
  }
}
```

### Direct Messages

```http title="POST /api/v1/direct/threads/{thread_id}/messages"
POST /api/v1/direct/threads/{thread_id}/messages

Request:
{
  "local_id": "0f8b2c1e-...",     // Client-generated; makes retries idempotent
  "text": "Hey, nice photo!",
  "reply_to_story_id": "story_abc"  // Optional
}

Response (201 Created):
{
  "message_id": "msg_xyz",
  "thread_id": "thread_123",
  "created_at": "2024-01-01T12:00:00Z",
  "status": "sent"
}
```

## Data Modeling

### PostgreSQL Schema (Core Entities)

```sql
-- Users
CREATE TABLE users (
    id BIGINT PRIMARY KEY,
    username VARCHAR(30) UNIQUE NOT NULL,
    email VARCHAR(255) UNIQUE,
    phone VARCHAR(20) UNIQUE,
    full_name VARCHAR(100),
    bio TEXT,
    profile_pic_url TEXT,
    is_private BOOLEAN DEFAULT false,
    is_verified BOOLEAN DEFAULT false,
    follower_count INT DEFAULT 0,
    following_count INT DEFAULT 0,
    post_count INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Posts
CREATE TABLE posts (
    id BIGINT PRIMARY KEY,
    author_id BIGINT NOT NULL REFERENCES users(id),
    caption TEXT,
    location_id BIGINT,
    like_count INT DEFAULT 0,
    comment_count INT DEFAULT 0,
    is_archived BOOLEAN DEFAULT false,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX idx_posts_author ON posts(author_id, created_at DESC);

-- Post Media (supports carousel)
CREATE TABLE post_media (
    id BIGINT PRIMARY KEY,
    post_id BIGINT NOT NULL REFERENCES posts(id),
    media_type VARCHAR(10) NOT NULL,  -- 'image', 'video'
    url TEXT NOT NULL,
    width INT,
    height INT,
    alt_text TEXT,
    position SMALLINT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_post_media_post ON post_media(post_id);

-- Comments
CREATE TABLE comments (
    id BIGINT PRIMARY KEY,
    post_id BIGINT NOT NULL REFERENCES posts(id),
    author_id BIGINT NOT NULL REFERENCES users(id),
    parent_id BIGINT REFERENCES comments(id),  -- For replies
    content TEXT NOT NULL,
    like_count INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);

CREATE INDEX idx_comments_post ON comments(post_id, created_at DESC);

-- Likes (polymorphic)
CREATE TABLE likes (
    id BIGINT PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES users(id),
    target_type VARCHAR(10) NOT NULL,  -- 'post', 'comment', 'story'
    target_id BIGINT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(user_id, target_type, target_id)
);

CREATE INDEX idx_likes_target ON likes(target_type, target_id);
```

A viral post turns `like_count` into one very hot row. Increment sharded counters, or stream like events, and fold totals into the row periodically; that is why the consistency table allows a few seconds of lag.

### Cassandra Schema (Social Graph)

The social graph is the read-heaviest surface in the system: every feed read, every notification, every Stories ring computation hits it. Meta describes its graph store as [TAO](https://www.usenix.org/system/files/conference/atc13/atc13-bronson.pdf) (USENIX ATC 2013) — a read-optimized, geo-distributed graph cache layered over MySQL that exposes only two primitives: typed **objects** (nodes — users, posts, comments) and typed **associations** (directed edges — `FOLLOWS`, `LIKES`, `AUTHORED`, time-stamped and optionally carrying data). Most reads in TAO are single-edge or per-object lookups served from leader/follower cache tiers; writes go through the leader to keep cache invalidation correct. The Cassandra-backed schema below is the open-stack equivalent of the same shape: dual edge tables to make both directions of traversal partition-local, plus a per-user activity stream. The follower direction must be bucketed: an account with hundreds of millions of followers cannot live in one partition. The two edge tables are written together, with a repair job for the cases where one write fails.

```cql
-- Follows (partitioned by follower for "who do I follow" queries)
CREATE TABLE follows (
    follower_id BIGINT,
    following_id BIGINT,
    created_at TIMESTAMP,
    PRIMARY KEY (follower_id, following_id)
);

-- Followers ("who follows me"), split into buckets; large accounts get more buckets
CREATE TABLE followers (
    following_id BIGINT,
    bucket INT,
    follower_id BIGINT,
    created_at TIMESTAMP,
    PRIMARY KEY ((following_id, bucket), follower_id)
);

-- Activity feed (for "activity" tab)
CREATE TABLE activity (
    user_id BIGINT,
    activity_id TIMEUUID,
    actor_id BIGINT,
    activity_type TEXT,  -- 'like', 'comment', 'follow', 'mention'
    target_type TEXT,
    target_id BIGINT,
    created_at TIMESTAMP,
    PRIMARY KEY (user_id, activity_id)
) WITH CLUSTERING ORDER BY (activity_id DESC);
```

### ID Generation (Instagram's Approach)

Instagram's [original sharding and ID generation post](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c) defines a 64-bit, time-sortable ID minted inside PL/pgSQL on each logical shard:

```sql
-- PL/pgSQL function for globally unique, time-sorted IDs
CREATE OR REPLACE FUNCTION instagram_id() RETURNS BIGINT AS $$
DECLARE
    epoch BIGINT := 1314220021721;  -- Custom epoch (Aug 2011)
    seq_id BIGINT;
    now_millis BIGINT;
    shard_id INT := 1;  -- Set per logical shard
    result BIGINT;
BEGIN
    SELECT nextval('instagram_id_seq') % 1024 INTO seq_id;
    -- clock_timestamp(), not NOW(): NOW() is frozen for the whole transaction
    SELECT FLOOR(EXTRACT(EPOCH FROM clock_timestamp()) * 1000) INTO now_millis;

    result := (now_millis - epoch) << 23;  -- 41 bits for timestamp
    result := result | (shard_id << 10);    -- 13 bits for shard
    result := result | (seq_id);            -- 10 bits for sequence

    RETURN result;
END;
$$ LANGUAGE PLPGSQL;
```

**ID structure (64 bits):**

| Bits | Purpose                  | Range              |
| ---- | ------------------------ | ------------------ |
| 41   | Milliseconds since epoch | ~69 years unsigned |
| 13   | Shard ID                 | 8,192 shards       |
| 10   | Sequence                 | 1,024 IDs/ms/shard |

**Why this matters:**

- IDs are roughly time-sorted: no separate timestamp index needed
- IDs encode shard: routing without lookup
- IDs are unique across shards: no coordination needed

**Where it bites:**

- The post says 41 bits give "41 years" of IDs; the arithmetic for 2^41 ms is about 69. Postgres `BIGINT` is signed, though, so after 2^40 ms (about 35 years past the 2011 epoch, mid-2040s) the top bit flips and new IDs turn negative, which breaks time ordering.
- A shard tops out at 1,024 IDs per millisecond. Past that, or if the clock steps backwards, the sequence can repeat a value, so keep the primary-key constraint and retry.

## Infrastructure

### Cloud-Agnostic Concepts

| Component      | Purpose                 | Requirements                                   |
| -------------- | ----------------------- | ---------------------------------------------- |
| Object Storage | Media files             | High durability, CDN integration               |
| Relational DB  | Users, posts, metadata  | ACID, sharding support                         |
| Wide-column DB | Social graph, activity  | High write throughput, partition-local queries |
| Cache          | Timeline, hot data      | Sub-ms latency, cluster support                |
| Message Queue  | Async processing        | At-least-once delivery, partitioning           |
| Search Index   | Discovery               | Full-text, faceted search                      |
| CDN            | Media delivery          | Global PoPs, cache efficiency                  |
| Push Gateway   | Real-time notifications | MQTT/WebSocket support                         |

### AWS Reference Architecture

| Component      | Service                                    | Configuration                |
| -------------- | ------------------------------------------ | ---------------------------- |
| API Gateway    | ALB + API Gateway                          | Auto-scaling, WAF protection |
| Compute        | EKS (Kubernetes)                           | Spot instances for workers   |
| Primary DB     | RDS PostgreSQL                             | Multi-AZ, read replicas      |
| Social Graph   | Amazon Keyspaces or self-managed Cassandra | Multi-region                 |
| Cache          | ElastiCache Redis Cluster                  | Cluster mode, 6+ nodes       |
| Object Storage | S3 + CloudFront                            | Intelligent tiering          |
| Message Queue  | Amazon MSK (Kafka) or SQS                  | For fan-out workers          |
| Search         | OpenSearch Service                         | 3+ data nodes                |
| Push           | Amazon MQ (MQTT) or IoT Core               | Managed MQTT broker          |

### Multi-Region Deployment

```mermaid
%% Diagram: Multi-region deployment
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "US-East"
        LB1[Load Balancer]
        APP1[App Servers]
        DB1[(Primary DB)]
        CACHE1[(Redis Primary)]
    end

    subgraph "US-West"
        LB2[Load Balancer]
        APP2[App Servers]
        DB2[(Read Replica)]
        CACHE2[(Redis Replica)]
    end

    subgraph "EU-West"
        LB3[Load Balancer]
        APP3[App Servers]
        DB3[(Read Replica)]
        CACHE3[(Redis Replica)]
    end

    subgraph "Global"
        DNS[Route 53<br/>Latency Routing]
        CDN[CloudFront<br/>Global Edge]
        S3[(S3<br/>Cross-region Replication)]
    end

    DNS --> LB1 & LB2 & LB3
    DB1 -->|Async Replication| DB2 & DB3
    CACHE1 -->|Async Replication| CACHE2 & CACHE3
    S3 --> CDN
```

*Multi-region deployment: primary in US-East with read replicas in other regions. CDN serves media globally. DNS routes users to nearest region.*

Asynchronous replication breaks read-your-own-writes: a user in Europe posts (written in US-East) and then reads a replica that has not caught up. Pin that user's reads to the primary for a few seconds after a write, or write through to the regional cache.

### Instagram's Migration (AWS → Facebook)

Instagram migrated its production stack from AWS to Facebook's data centers in 2013–2014, an internal project nicknamed ["Instagration"](https://medium.com/instagram-engineering/migrating-from-aws-to-fb-86b16f6766e2). It [took about a year with a small team](https://www.wired.com/2014/06/facebook-instagram/) (8 engineers looked after Instagram's infrastructure in 2013, about 20 by mid-2014), who built a networking tool ("Neti") to give machines in EC2 and in Amazon VPC a common network, a prerequisite for linking them to Facebook's data center.

**Before (AWS):**

- A Postgres-on-EC2 sharded fleet with read replicas
- Memcached for hot caching
- S3 for media storage

**After (Facebook infrastructure):**

- Higher per-server efficiency on Facebook hardware (Wired's coverage cites a roughly 3:1 consolidation ratio versus the prior EC2 footprint).
- Shared access to Facebook's caching, monitoring, and storage stacks.
- No user-visible disruption during the move.

## Frontend Considerations

### Feed Virtualization

Instagram's feed is an infinite scroll of variable-height items:

```typescript
// Virtualized list configuration
const FeedList = () => {
  return (
    <VirtualizedList
      data={posts}
      renderItem={({ item }) => <PostCard post={item} />}
      estimatedItemSize={600}  // Average post height
      overscanCount={3}        // Render 3 items above/below viewport
      onEndReached={loadMore}
      onEndReachedThreshold={0.5}
    />
  );
};
```

**Why virtualization:**

- Feed can have 1000+ posts
- Each post has heavy media (images/video)
- Without virtualization: memory explosion, jank

### Image Loading Strategy

```typescript
// Progressive image loading
const PostImage = ({ post }) => {
  const [loaded, setLoaded] = useState(false);

  return (
    <div className="post-image">
      {/* Blur placeholder (tiny, inline) */}
      <img
        src={post.thumbnail_blur}  // 10x10 base64
        className={loaded ? 'hidden' : 'blur'}
      />

      {/* Full image (lazy loaded) */}
      <img
        src={post.media_url}
        loading="lazy"
        onLoad={() => setLoaded(true)}
        // Fade with opacity: a lazy image with display:none may never load
        className={loaded ? 'visible' : 'transparent'}
      />
    </div>
  );
};
```

### Stories Ring Interaction

```typescript
// Horizontal scroll with snap points
const StoriesRing = ({ stories }) => {
  return (
    <div className="stories-ring" style={{
      display: 'flex',
      overflowX: 'scroll',
      scrollSnapType: 'x mandatory',
    }}>
      {stories.map(story => (
        <div
          key={story.id}
          style={{ scrollSnapAlign: 'start' }}
        >
          <StoryAvatar story={story} />
        </div>
      ))}
    </div>
  );
};
```

### Optimistic Updates

```typescript
// Like button with optimistic UI
const LikeButton = ({ post }) => {
  const [liked, setLiked] = useState(post.viewer_has_liked);

  // Derive the count from the server value so repeated taps cannot make it drift
  const count = post.like_count + Number(liked) - Number(post.viewer_has_liked);

  const handleClick = async () => {
    const next = !liked;
    setLiked(next); // optimistic

    try {
      // PUT and DELETE are idempotent, so a retry cannot flip the state the way a "toggle" can
      await (next ? api.like(post.id) : api.unlike(post.id));
    } catch {
      setLiked(!next);
      showError('Failed to update like');
    }
  };

  return (
    <button onClick={handleClick}>
      <HeartIcon filled={liked} />
      <span>{formatCount(count)}</span>
    </button>
  );
};
```

## Conclusion

One fact drives most of this design: follower counts and media popularity follow power laws. That is why fan-out is hybrid, storage is tiered, the CDN carries almost all reads, and ranking is a funnel that spends compute only on survivors.

**Known limitations:**

- Hybrid fan-out requires maintaining two read paths and a merge step.
- The follower threshold is a tunable heuristic; the right value drifts as social-graph distributions shift.
- Hourly fine-tuning of the ranker leaves a staleness window around fast-moving content.
- Multi-region replication is asynchronous, so reads that race a write can briefly see stale state.

**Alternative approaches not chosen:**

- Pure push (write amplification at celebrity scale)
- Pure pull (read latency, unless you build Multifeed-class infrastructure)
- Single region (latency for global users)

## Appendix

### Prerequisites

- Distributed systems fundamentals (CAP theorem, eventual consistency)
- Database concepts (sharding, replication, indexing)
- Caching strategies (write-through, write-behind, cache invalidation)
- CDN and content delivery concepts
- Basic ML concepts (embeddings, neural networks)

### Further reading

- [Finding a Needle in Haystack: Facebook's Photo Storage](https://www.usenix.org/legacy/event/osdi10/tech/full_papers/Beaver.pdf) — hot-tier blob store with in-memory needle index (OSDI 2010).
- [f4: Facebook's Warm BLOB Storage System](https://www.usenix.org/system/files/conference/osdi14/osdi14-paper-muralidhar.pdf) — warm-tier Reed-Solomon (10,4) erasure coding (OSDI 2014).
- [TAO: Facebook's Distributed Data Store for the Social Graph](https://www.usenix.org/system/files/conference/atc13/atc13-bronson.pdf) — objects + associations graph store (USENIX ATC 2013).
- [Sharding & IDs at Instagram](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c) — original 64-bit ID generation design (Instagram Engineering).
- [What Powers Instagram](https://medium.com/instagram-engineering/what-powers-instagram-hundreds-of-instances-dozens-of-technologies-adf2e22da2ad) — early architecture overview (Instagram Engineering).
- [Migrating from AWS to Facebook](https://medium.com/instagram-engineering/migrating-from-aws-to-fb-86b16f6766e2) — the "Instagration" project (Instagram Engineering).
- [How Facebook Moved 20 Billion Instagram Photos Without You Noticing](https://www.wired.com/2014/06/facebook-instagram/) — secondary coverage of the migration (Wired, 2014).
- [Making Direct Messages Reliable and Fast](https://medium.com/instagram-engineering/making-direct-messages-reliable-and-fast-a152bdfd697f) — DM architecture and the Mutation Manager (Instagram Engineering).
- [Building Facebook Messenger](https://engineering.fb.com/2011/08/12/android/building-facebook-messenger/) — origin of MQTT use for Meta's mobile chat (Engineering at Meta, 2011).
- [Scaling the Instagram Explore Recommendations System](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/) — four-stage funnel and Two Towers architecture (Engineering at Meta, 2023).
- [Journey to 1000 Models](https://engineering.fb.com/2025/05/21/production-engineering/journey-to-1000-models-scaling-instagrams-recommendation-system/) — ML infrastructure at scale (Engineering at Meta, 2025).
- [Powered by AI: Instagram's Explore Recommender System](https://ai.meta.com/blog/powered-by-ai-instagrams-explore-recommender-system/) — earlier deep-dive on Explore retrieval (Meta AI).
- [Image resolution of photos you share on Instagram](https://help.instagram.com/1631821640426723/) — supported widths and resize behavior (Instagram Help Center).
- [Instagram now has 3 billion monthly active users](https://www.cnbc.com/2025/09/24/instagram-now-has-3-billion-monthly-active-users.html) — Sept 2025 announcement (CNBC).
- [MQTT Version 5.0](https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.pdf) — protocol specification (OASIS).
- [Timelines at Scale](https://www.infoq.com/presentations/Twitter-Timeline-Scalability/) — Raffi Krikorian on Twitter's hybrid fan-out home timeline (QCon 2013, InfoQ).
- [Open-sourcing a 10x reduction in Apache Cassandra tail latency](https://medium.com/instagram-engineering/open-sourcing-a-10x-reduction-in-apache-cassandra-tail-latency-d64f86b43589) — Rocksandra: RocksDB-backed Cassandra storage engine (Instagram Engineering, 2018).
- [Open-sourcing photo- and video-matching technology](https://about.fb.com/news/2019/08/open-source-photo-video-matching/) — Meta's PDQ image hash and TMK+PDQF video hash for safety scanning (2019).
- [PhotoDNA](https://www.microsoft.com/en-us/photodna) — Microsoft's perceptual hash service for CSAM detection.
- [GIFCT Hash Sharing Database](https://gifct.org/hsdb/) — industry-shared terror-content hash bank.
- [NCMEC CyberTipline data](https://www.missingkids.org/gethelpnow/cybertipline/cybertiplinedata) — National Center for Missing & Exploited Children.
