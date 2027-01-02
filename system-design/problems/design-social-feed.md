---
title: Design a Social Feed (Facebook/Instagram)
description: "Design a home feed at Facebook or Instagram scale: when to push or pull posts, the arithmetic behind hybrid fan-out, multi-stage ranking, TAO-style graph storage and cache leases."
date: 2026-05-11
lastVerified: 2027-01-02
tags: ["system-design", "distributed-systems", architecture, caching, "case-study", "interview-prep"]
---
# Design a Social Feed (Facebook/Instagram)

A social feed is three problems wedged together: **distribute** new posts to followers, **rank** the candidates so the relevant ones come first, and **serve** the result fast. Each is manageable on its own. The trouble is that a cheap answer to one usually makes another expensive.

Real systems do not all answer the first question the same way. Facebook's [Multifeed](https://engineering.fb.com/2015/03/10/production-engineering/serving-facebook-multifeed-efficiency-performance-gains-through-redesign/) gathers posts when you open the feed. Twitter in 2013 [wrote them into per-user timelines in advance](https://highscalability.com/the-architecture-twitter-uses-to-deal-with-150m-active-users/) and was moving its largest accounts to a merge at read time. This note builds the hybrid, and shows the arithmetic for why, then covers ranking, storage and cache consistency.

## Requirements and load

### What the system does

- Users follow each other (a directed graph) and publish posts with text, images or video, each with an audience.
- The home feed shows posts from followed accounts, ranked, with an optional chronological view.
- The feed paginates as you scroll and signals when new posts arrive.
- Users like, comment, share and save.

Stories (content that expires after 24 hours), ads and recommendations from accounts you do not follow are part of real feeds but get only a passing mention here.

### Targets

| Property | Target | Why |
| --- | --- | --- |
| Availability | 99.99% | The feed is the product. |
| Feed load latency | p99 < 500 ms | Slower feels broken on open and on scroll. |
| Publish latency | p99 < 2 s | Acknowledge after the durable write; fan-out is asynchronous. |
| Freshness | Visible to followers within 1 minute | Buys room for queues and batching. |
| Ranking latency | p99 < 100 ms | A slice of the feed load budget. |
| Durability | 99.999999999% | The figure object stores such as S3 are designed for. Losing user posts is not an option. |

### Load assumptions

These numbers are invented to be in the Facebook/Instagram class. They are design inputs, not any platform's published figures.

| Quantity | Assumption | Derived |
| --- | --- | --- |
| Monthly / daily active users | 2 billion / 1 billion | |
| Peak concurrent users | 200 million | Sizes open connections for live updates |
| Feed loads | 20 per daily user | 20 billion a day, about 230 K/s average, 700 K/s at a 3× peak |
| Posts | 0.5 per daily user | 500 million a day, about 5.8 K/s |
| Follows | 500 per user on average | 1 trillion edges, about 100 TB at 100 bytes each |
| Post metadata | 2 KB | 1 TB a day |
| Media per post | 500 KB on average | 250 TB a day, served from object storage and a CDN |

## Fan-out: push, pull or both

**Fan-out** means getting one post in front of all its followers. You can do the work when the post is written or when a feed is read.

### Push on write

The post is saved, queued, and then its ID is inserted into a precomputed feed for every follower. Reading a feed is one cache lookup.

It suits a fairly even follower distribution, far more reads than writes, and a team that values one simple read path over storage efficiency.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Author
    participant PS as Post service
    participant Q as Queue
    participant FO as Fan-out workers
    participant FC as Feed cache
    participant F as Follower

    A->>PS: Create post
    PS->>PS: Persist
    PS->>Q: Post event
    PS-->>A: 201 Created
    Q->>FO: Fan-out job
    FO->>FC: Insert post ID into each follower's feed
    F->>FC: Load feed
    FC-->>F: Precomputed post IDs
```

Twitter is the well-documented example. In 2013, each home timeline was a Redis list [capped at 800 entries and stored three times](https://highscalability.com/the-architecture-twitter-uses-to-deal-with-150m-active-users/), kept only for users who had logged in within the last 30 days. Everyone else's timeline was rebuilt from disk when they came back. Delivery to a million followers took 3.5 seconds at the median, and the 99th percentile of delivery could reach 5 minutes.

Memory was the constraint. By 2014, the Timeline Service in one datacenter [ran on more than 6,000 Redis instances with about 40 TB of heap at about 30 million requests a second](https://highscalability.com/how-twitter-uses-redis-to-scale-105tb-ram-39mm-qps-10000-ins/), using a "Hybrid List" (a linked list of ziplists) that Twitter added to its Redis fork. Redis's own `quicklist` has the same shape, but it is an [independent implementation by Matt Stancliff](https://matt.sh/redis-quicklist), who noted that Twitter had not contributed theirs back.

Chat hits the same wall from another side. Discord routes each server (guild) through one Elixir process that pushes events to every connected session. To [scale very large servers](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server), it marked connections to servers a user was not looking at as passive, which covered about 90% of user-guild connections in large servers and made fan-out 90% cheaper. It also added relays between the guild process and the sessions, each handling up to 15,000 of them. That is still push: skip recipients who are not looking, then split the work.

### Pull on read

Nothing is precomputed. A feed request looks up who you follow, fetches their recent posts from an index keyed by author, merges and ranks.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    REQ["Feed request"] --> FOLLOW["Look up followees"]
    FOLLOW --> FETCH["Fetch recent posts per followee"]
    INDEX["Post index by author"] --> FETCH
    FETCH --> RANK["Merge and rank"]
    RANK --> RESP["Response"]
```

It suits systems with many high-follower authors, many posts per read, tight storage budgets, and enough latency headroom to aggregate. Writes are trivial and content is always fresh, but every read does a scatter-gather over `followees × posts each` before pruning. It only works if the per-author index lives in memory and the query layer is built for wide fan-in:

- Facebook's Multifeed looks up your friends, finds their recent actions and ranks them at request time, with aggregator servers querying in-memory leaf servers.
- X's [open-source For You code](https://github.com/xai-org/x-algorithm) (released January 2026) does the same for followed accounts: a service called Thunder keeps recent posts in memory, fed from Kafka, and returns those from the accounts you follow.

So "big social networks all push" and "they all converged on hybrid" are both too tidy. The right choice depends on your read/write ratio, your follower distribution and how good your in-memory index is.

### Where push breaks

On average, push wins easily. With the load above:

- Push: 500 million posts × 500 followers = 2.5 × 10¹¹ feed inserts a day, about 2.9 million a second.
- Pull: 20 billion feed loads × 500 followees = 10¹³ author lookups a day, about 115 million a second.

That is a factor of 40 in favour of push. The average hides the problem, because followers are nowhere near evenly spread. Add one assumption: 20,000 accounts (0.001% of users) average 5 million followers and post 5 times a day.

| | Posts a day | Feed inserts a day |
| --- | --- | --- |
| Those 20,000 accounts | 100 K (0.02% of posts) | 5 × 10¹¹ |
| Everyone else (about 450 followers each) | about 500 million | 2.25 × 10¹¹ |

A rounding error's worth of posts now causes about 70% of all writes. Bursts are worse than totals: a single post to 100 million followers is 10⁸ inserts, which takes about 35 seconds even at 2.9 million a second, and a few such posts at once eat the one-minute freshness budget for everybody queued behind them.

### Hybrid

Push for most authors. For accounts above a follower threshold (call them celebrities), write the post once to a per-author list and merge it in when followers read. It is worth the second code path when the follower distribution has a heavy tail and both reads and writes have to be fast.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    POST["New post"] --> CHECK{"Author above threshold?"}
    CHECK -->|No| PUSH["Insert into active followers' feeds"]
    CHECK -->|Yes| MARK["Append to author's celebrity list"]
    PUSH --> CACHE["Precomputed feed"]
    CACHE --> MERGE["Merge at read time"]
    MARK --> MERGE
    MERGE --> RANK["Rank"]
```

What does the read side pay? If 10% of follow edges point at those 20,000 accounts, an average reader follows about 50 of them, so 50 extra lookups per load, or 35 million a second at peak. That sounds like trading one problem for another, until you size the data: 20,000 accounts × 5 posts × 7 days is 700,000 post IDs, around 70 MB even at 100 bytes each. Replicate the whole set onto every read server and those lookups are local memory reads. The long tail is hard to write and very cheap to cache.

### Choosing the boundary

A follower count is a convenient switch, but it is not what minimises total cost. Yahoo's [Feeding Frenzy](https://jeffterrace.com/docs/feeding-frenzy-sigmod10-web.pdf) paper (Silberstein et al., [SIGMOD 2010](https://doi.org/10.1145/1807167.1807257)) models a push as costing `H` and a pull from one producer as costing `L`. Under constant costs and per-producer feeds (show the latest few events from each followed producer), the cheapest policy is decided separately for each producer and consumer pair:

> push if (consumer's view rate ÷ producer's post rate) ≥ H / L, otherwise pull

A reader who opens the feed 20 times a day should be pushed posts from an author who posts 5 times a day (ratio 4) long before posts from one who posts 100 times a day (ratio 0.2). A reader who shows up once a week should mostly pull. Follower count does not appear. For a single global top-N feed, the paper's rule compares the reader's view rate with the combined post rate of everyone they follow.

So a follower threshold is solving a slightly different problem: it bounds the **burst** from any one post. A practical design uses both ideas:

- **Author side:** above the threshold, pull. This note uses 10,000 followers; treat it as a knob, not a fact about anyone's system.
- **Reader side:** push only to recently active users, and rebuild the feed when a dormant one returns.

The threshold can differ by cohort or region, and can be lowered temporarily when fan-out falls behind.

You will also see a three-tier version: push for small accounts, pull for huge ones, and for the middle band "push to active followers and index for everyone else". With active-only push and rebuild-on-return, the middle tier buys nothing: a returning user pulls from every followee anyway, and indexing the post as well only makes active readers fetch and deduplicate it twice.

Handle accounts that cross the threshold. Going from push to pull, a post can appear in both the precomputed feed and the celebrity list, so deduplicate by post ID. Going from pull to push, keep reading the celebrity list until its old entries age out, or those posts vanish. Separate thresholds for entering and leaving stop accounts from flapping.

### Comparison

| | Push | Pull | Hybrid |
| --- | --- | --- | --- |
| Read work | One lookup | One lookup per followee | One lookup plus a few |
| Read latency | Low | Higher | Low, rising with celebrities followed |
| Write work per post | O(followers) | O(1) | O(followers) below threshold, O(1) above |
| Large accounts | Write bursts and lag | No special case | Handled by pull |
| Feed storage | Duplicated references | None | Duplicated below threshold |
| Code paths | One | One | Two, plus the crossover |
| Examples | Twitter timelines for most accounts (2013) | Multifeed, X For You in-network | Twitter's direction in 2013 |

## Architecture

### Components

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    APP["Web and mobile clients<br/>with offline cache"] --> GW["Edge and API gateway<br/>auth and rate limits"]
    GW --> AGG["Feed aggregator"]
    GW --> POST["Post, graph and engagement services"]
    AGG --> CACHE["Feed cache and post index"]
    AGG --> RANK["Ranking and model serving"]
    AGG --> STORE["Graph and content store"]
    POST --> STORE
    POST --> LOG["Event log"]
    LOG --> FAN["Fan-out workers"]
    FAN --> CACHE
    RANK --> FEAT["Feature store"]
```

Media goes straight to object storage and is served through a CDN; feeds carry only references.

### Feed read tier

The read tier follows Multifeed's split:

- **Aggregators** are stateless and CPU-bound. They query leaves in parallel, merge, filter and call ranking.
- **Leaves** are memory-bound. Each holds a time-sorted list of recent posts for a slice of authors. A group of leaves that together covers every author is one replica.
- **Tailers** consume the event log to keep leaves current. A leaf that restarts reloads from persistent storage.

This design shards leaves by author ID, so one author's posts sit together. A reader who follows 500 accounts will still touch nearly every leaf, which makes tail latency the thing to watch. So the aggregator sends one batched request per leaf, sets a deadline, and ranks what arrived.

A minimal leaf index. A time-sorted array is enough here because new posts land at or near the end and each list is capped; a skiplist is the usual alternative for long lists with arbitrary inserts.

```typescript
type Ref = { postId: string; authorId: string; createdAt: number; audience: "public" | "friends" | "custom" }

class LeafIndex {
  private byAuthor = new Map<string, Ref[]>() // each list is oldest first
  private maxPerAuthor: number

  constructor(maxPerAuthor = 200) {
    this.maxPerAuthor = maxPerAuthor
  }

  // Called by the tailer. Replaying the log must not create duplicates.
  add(ref: Ref): void {
    const list = this.byAuthor.get(ref.authorId) ?? []
    if (list.some((r) => r.postId === ref.postId)) return

    let i = list.length // events arrive nearly in order, so scan from the end
    while (i > 0 && list[i - 1].createdAt > ref.createdAt) i--
    list.splice(i, 0, ref)
    if (list.length > this.maxPerAuthor) list.shift()
    this.byAuthor.set(ref.authorId, list)
  }

  remove(authorId: string, postId: string): void {
    const list = this.byAuthor.get(authorId)
    if (list) this.byAuthor.set(authorId, list.filter((r) => r.postId !== postId))
  }

  // One request carries all the followees this leaf owns.
  query(authorIds: string[], since: number, perAuthor: number, limit: number): Ref[] {
    const found: Ref[] = []
    for (const authorId of authorIds) {
      const list = this.byAuthor.get(authorId) ?? []
      for (let i = list.length - 1, n = 0; i >= 0 && n < perAuthor; i--, n++) {
        if (list[i].createdAt < since) break
        found.push(list[i])
      }
    }
    // Truncate on the leaf so the aggregator does not receive what it would discard.
    return found.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit)
  }
}
```

Keep recent posts in RAM, evict by age and per-author cap, and spill colder data to flash if the history you want to serve does not fit. `audience` travels with the reference so a leaf can drop obvious misses early, but the authoritative check happens at read time.

Why two tiers? Multifeed originally ran one aggregator and one leaf on each host. A heavy request could spike CPU and destabilise the co-located leaf, and adding capacity for CPU dragged unneeded RAM along. After [splitting them onto different hardware](https://engineering.fb.com/2015/03/10/production-engineering/serving-facebook-multifeed-efficiency-performance-gains-through-redesign/), Facebook reported a 40% efficiency improvement, 10% lower aggregator latency, and a CPU-to-RAM ratio that could drop from 20:20 to 20:5 or 20:4.

### Social graph and content store

[TAO](https://www.usenix.org/system/files/conference/atc13/atc13-bronson.pdf) is Facebook's graph-aware cache and storage layer over sharded MySQL. It has just two kinds of thing:

- **Objects** are typed nodes with a 64-bit ID: users, posts, comments.
- **Associations** are typed, directed edges `(id1, atype, id2)` with a 32-bit `time` and some key-value data.

An association lives on the shard of its `id1`, so "the newest `atype` edges from `id1`" is a single-shard query, which is what a feed needs. Fan-out needs the reverse direction too ("who follows this author"), so each follow is stored with an inverse edge on the author's shard. TAO supports inverse association types for this.

The 2013 paper reports a billion reads and millions of writes a second. It also caps a single association range query at a limit that is typically 6,000, so a large follower list must be paged.

| Object type | Data |
| --- | --- |
| user | username, display name, avatar, bio, follower count |
| post | author, content, visibility, like and comment counts |
| comment | post, author, text, like count |
| media | post, URL, type, dimensions, alt text |

A TAO-like schema:

```sql
CREATE TABLE objects (
    id    BIGINT PRIMARY KEY,
    otype VARCHAR(50) NOT NULL,
    data  BLOB
);

CREATE TABLE associations (
    id1   BIGINT NOT NULL,
    atype VARCHAR(50) NOT NULL,
    id2   BIGINT NOT NULL,
    time  BIGINT NOT NULL,
    data  BLOB,
    PRIMARY KEY (id1, atype, id2),
    INDEX by_time (id1, atype, time DESC)
);
```

| `atype` | `id1` → `id2` | Inverse | Data |
| --- | --- | --- | --- |
| `follows` | follower → followee | `followed_by` | created at |
| `blocks` | blocker → blocked | `blocked_by` | created at |
| `authored` | user → post | `authored_by` | |
| `likes` | user → post | `liked_by` | created at |
| `has_comment` | post → comment | | |
| `tagged` | post → user | `tagged_in` | |

### Relational tables and store choice

Without a graph layer, the same model starts out as ordinary MySQL:

```sql
CREATE TABLE users (
    id             BIGINT PRIMARY KEY,   -- time-sortable ID from an ID service
    username       VARCHAR(50) NOT NULL UNIQUE,
    display_name   VARCHAR(100),
    email          VARCHAR(255) NOT NULL UNIQUE,
    password_hash  VARCHAR(255) NOT NULL,
    avatar_url     TEXT,
    bio            TEXT,
    follower_count BIGINT NOT NULL DEFAULT 0,  -- drives the push/pull switch
    following_count INT NOT NULL DEFAULT 0,
    post_count     INT NOT NULL DEFAULT 0,
    is_celebrity   BOOLEAN NOT NULL DEFAULT FALSE,
    is_verified    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at     TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE posts (
    id            BIGINT PRIMARY KEY,
    author_id     BIGINT NOT NULL,
    content_text  TEXT,
    content_type  ENUM('text', 'image', 'video', 'link') NOT NULL,
    visibility    ENUM('public', 'friends', 'private') NOT NULL DEFAULT 'public',
    like_count    BIGINT NOT NULL DEFAULT 0,
    comment_count BIGINT NOT NULL DEFAULT 0,
    share_count   BIGINT NOT NULL DEFAULT 0,
    is_deleted    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at    TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_author_created (author_id, created_at DESC)
);

CREATE TABLE follows (
    follower_id BIGINT NOT NULL,
    followee_id BIGINT NOT NULL,
    created_at  TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (follower_id, followee_id),        -- whom do I follow?
    INDEX idx_followee (followee_id, follower_id)  -- who follows me? paged by fan-out
);

CREATE TABLE post_likes (
    user_id    BIGINT NOT NULL,
    post_id    BIGINT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (user_id, post_id),  -- makes a repeated like a no-op
    INDEX idx_post (post_id)
);
```

Choices worth copying:

- IDs come from a time-sortable generator, because `AUTO_INCREMENT` does not coordinate across shards.
- There are no foreign keys: once users and posts live on different shards, the database cannot enforce them.
- `follows` is indexed both ways. Sharding by `follower_id` makes "who follows me" a scatter query, so a sharded deployment keeps a second copy keyed by `followee_id`.
- `is_celebrity` is stored rather than derived on each post, which is where the hysteresis between the two thresholds lives.

| Data | Store | Why |
| --- | --- | --- |
| Social graph | TAO-style, MySQL-backed | Association lists and single-shard recency queries |
| Users and posts | MySQL, cached by the graph layer | Durable system of record |
| Feed cache | Redis | Fast reads, ordered structures |
| Recent-post index | Leaf servers, in memory | Fast candidate retrieval |
| Media | Object storage and CDN | Cheap, durable, served near the user |
| ML features | Feature store | Same definitions in training and serving |
| Analytics | Columnar store such as ClickHouse | Large aggregations over events |

### Feed cache

Redis holds post IDs only. Content, counts and visibility are looked up at read time, so a deleted or restricted post does not have to be chased through millions of feeds.

```text
ZADD feed:{user_id} {created_at} {post_id}
ZREMRANGEBYRANK feed:{user_id} 0 -501               # keep the newest 500

HSET feed:meta:{user_id} last_generated 1706886400000 version 42 type ranked

ZADD celebrity_posts:{author_id} {created_at} {post_id}

SADD seen:{user_id} {post_id}                       # already shown
SADD hidden:{user_id} {post_id}                     # user chose "hide"
ZADD user:engaged:{user_id} {timestamp} {post_id}   # recent interactions, a ranking input
EXPIRE user:engaged:{user_id} 604800                # 7 days
```

`feed:meta` records when and how the feed was built, so a stale or chronological feed can be told apart from a fresh ranked one. Give `seen` a TTL too, or it grows forever.

The cap trades memory against how far back you can scroll before falling back to a pull. At 1 billion users × 500 entries × 16 bytes (ID plus timestamp), the raw data alone is 8 TB before replicas. Redis overhead multiplies that: above 128 entries (the default `zset-max-listpack-entries`) a sorted set becomes a skiplist plus a hash table. If you only ever read in time order, a capped list is cheaper, which is what Twitter used.

## Write path

The post service writes the post, adds it to the author's own feed (so you always see your own post immediately), appends an event to the log and returns. Fan-out workers do the rest.

```typescript
// Follower counts; tuning knobs. The gap stops accounts flapping between paths.
const ENTER_CELEBRITY = 10_000
const LEAVE_CELEBRITY = 8_000
const FEED_CAP = 500
const BATCH = 1_000
const PULL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

async function fanOut(post: Post, author: Author): Promise<{ strategy: "push" | "pull"; writes: number }> {
  const threshold = author.isCelebrity ? LEAVE_CELEBRITY : ENTER_CELEBRITY
  if (author.followerCount >= threshold) {
    // Pull path: one write, however many followers there are.
    const key = `celebrity_posts:${author.id}`
    await redis.zadd(key, post.createdAt, post.id)
    await redis.zremrangebyscore(key, "-inf", post.createdAt - PULL_WINDOW_MS)
    await redis.expire(key, PULL_WINDOW_MS / 1000) // lets dormant authors' keys disappear
    return { strategy: "pull", writes: 1 }
  }

  // Push path: only followers seen recently. Everyone else is rebuilt on return.
  let writes = 0
  for await (const batch of activeFollowers(author.id, BATCH)) {
    const pipe = redis.pipeline()
    for (const followerId of batch) {
      pipe.zadd(`feed:${followerId}`, post.createdAt, post.id)
      pipe.zremrangebyrank(`feed:${followerId}`, 0, -(FEED_CAP + 1))
    }
    await pipe.exec()
    writes += batch.length
    metrics.increment("fanout.writes", batch.length)
  }
  metrics.timing("fanout.lag_ms", Date.now() - post.createdAt)
  return { strategy: "push", writes }
}
```

The caller persists the author's `isCelebrity` flag when it changes. `ZADD` with the same member is idempotent, so a worker that crashes mid-batch can safely replay the job.

## Read path

### Candidate retrieval

```typescript
async function getCandidates(userId: string): Promise<Post[]> {
  const since = Date.now() - PULL_WINDOW_MS

  const [pushed, celebrities] = await Promise.all([
    redis.zrange(`feed:${userId}`, 0, FEED_CAP - 1, "REV"),
    followedCelebrities(userId),
  ])

  const pulled = await Promise.all(
    celebrities.map((authorId) =>
      redis.zrange(`celebrity_posts:${authorId}`, "+inf", since, "BYSCORE", "REV", "LIMIT", 0, 20),
    ),
  )

  // An author who crossed the threshold can appear in both sources.
  const ids = [...new Set([...pushed, ...pulled.flat()])]

  const posts = await hydrate(ids) // deleted posts drop out here
  return filterEligible(userId, posts)
}

async function filterEligible(userId: string, posts: Post[]): Promise<Post[]> {
  if (posts.length === 0) return []

  // One batched lookup per signal, never one per post.
  const [blocked, hidden, seen] = await Promise.all([
    blockedEitherWay(userId), // `blocks` and `blocked_by` edges
    redis.smembers(`hidden:${userId}`),
    redis.smismember(`seen:${userId}`, ...posts.map((p) => p.id)),
  ])
  const blockedSet = new Set(blocked)
  const hiddenSet = new Set(hidden)

  return posts.filter(
    (post, i) =>
      !blockedSet.has(post.authorId) &&
      !hiddenSet.has(post.id) &&
      !seen[i] &&
      audienceAllows(userId, post),
  )
}
```

`followedCelebrities` is the overlap between the reader's followees and the celebrity set, small enough to cache per reader. The code reads celebrity lists from Redis to keep it short; at the size worked out above, each aggregator can hold them in process.

If `feed:{user_id}` is missing (a returning user or a lost cache node), rebuild it by pulling from every followee. This is also the fallback when fan-out is badly behind.

The chronological view uses the same candidates, sorted by time, and skips ranking.

Visibility is checked **at read time** on purpose. A block or audience change made a second ago must apply even though the post ID was pushed an hour ago.

Feeds that also recommend posts from accounts you do not follow add more candidate sources here. Typical tools are two-tower embedding models with approximate nearest-neighbour search, as in [Instagram Explore](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/), or graph walks such as Pinterest's [Pixie](https://cs.stanford.edu/people/jure/pubs/pixie-www18.pdf), which ran random walks over an in-memory graph of 3 billion nodes and 17 billion edges. Simple co-occurrence still earns its place: LinkedIn's [Browsemaps](https://ceur-ws.org/Vol-1271/Paper3.pdf) computes item-to-item collaborative filtering offline on Hadoop and serves the results from a key-value store.

### Ranking funnel

The best model is too expensive to run on everything, so ranking narrows in stages. Meta's [2021 description of News Feed](https://engineering.fb.com/2021/01/26/core-infra/news-feed-ranking/) starts from more than 1,000 candidate posts per user per day on average:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    INV["Inventory<br/>1,000+ posts"] --> INT["Integrity checks"]
    INT --> P0["Pass 0<br/>light model<br/>keeps about 500"]
    P0 --> P1["Pass 1<br/>multitask network<br/>scores each post"]
    P1 --> P2["Pass 2<br/>contextual rules<br/>such as diversity"]
```

Inventory is more than "posts since your last visit": unseen posts that were ranked in earlier sessions become eligible again, as do seen posts that have since drawn an interesting conversation.

Pass 1 does not predict "relevance". It predicts many concrete outcomes (will you like, comment, share, hide), then combines them:

```text
V = w1·P(like) + w2·P(comment) + w3·P(share) + … − wn·P(hide)
```

The same weighted sum shows up in Instagram Explore's "value model", in LinkedIn's [LiRank](https://arxiv.org/html/2402.06859v1) feed model and in X's published scorer. The weights are where product judgement lives. Changing one changes what the whole network rewards, and no amount of model accuracy fixes a badly chosen objective.

A funnel works because cost per item differs by orders of magnitude between stages: spend microseconds on each of thousands of candidates, milliseconds on a few hundred good ones, and apply whole-list logic only to what might be seen. [Instagram Explore](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/) shows a variant with a trick worth stealing:

1. Retrieval gathers candidates from several sources, heuristic and learned.
2. A first-stage two-tower model is trained to predict which items the *second* stage would put in its top K, a form of distillation. Because the towers see no user-item interaction features, their embeddings can be cached.
3. A heavier multitask, multi-label model scores the best 100.
4. Final reranking filters, demotes and diversifies.

In code, with a hand-written heuristic standing in for the pass 0 model:

```typescript
// All weights are made up for illustration. In production they are tuned by experiment.
const WEIGHTS = { like: 1, comment: 4, share: 6, hide: -20 }
const DEMOTION = 10

// Pass 0: cheap enough for every candidate. A small model in practice.
function cheapScore(userId: string, post: Post): number {
  const ageHours = (Date.now() - post.createdAt) / 3_600_000
  return (
    0.3 * Math.exp(-ageHours / 24) +
    0.4 * authorAffinity(userId, post.authorId) +
    0.2 * engagementVelocity(post) +
    0.1 * contentTypeBoost(post.contentType)
  )
}

async function rank(userId: string, candidates: Post[]): Promise<Post[]> {
  const shortlist = candidates
    .map((post) => ({ post, score: cheapScore(userId, post) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 500)
    .map((c) => c.post)

  // Pass 1: one batched feature fetch, one batched inference call.
  const features = await featureStore.getBatch(
    shortlist.map((p) => ({ userId, postId: p.id, authorId: p.authorId })),
  )
  const predictions = await modelServer.predict("feed_mtml", features)

  const scored = shortlist.map((post, i) => {
    const p = predictions[i]
    const value =
      WEIGHTS.like * p.like + WEIGHTS.comment * p.comment + WEIGHTS.share * p.share + WEIGHTS.hide * p.hide
    // Subtract, do not multiply: scaling a negative value by 0.5 would promote it.
    return { post, score: value - DEMOTION * p.problematic }
  })

  return diversify(scored.sort((a, b) => b.score - a.score).map((s) => s.post))
}

// Pass 2: greedy re-ordering. A post that breaks a rule waits; it is not thrown away.
function diversify(ranked: Post[], limit = 50, maxPerAuthor = 2, maxTypeRun = 2): Post[] {
  const waiting = [...ranked]
  const result: Post[] = []
  const perAuthor = new Map<string, number>()

  const authorOk = (p: Post) => (perAuthor.get(p.authorId) ?? 0) < maxPerAuthor
  const runOk = (p: Post) => {
    const tail = result.slice(-maxTypeRun)
    return tail.length < maxTypeRun || tail.some((t) => t.contentType !== p.contentType)
  }

  while (result.length < limit) {
    let i = waiting.findIndex((p) => authorOk(p) && runOk(p))
    if (i === -1) i = waiting.findIndex(authorOk) // relax the type rule before running short
    if (i === -1) break

    const [post] = waiting.splice(i, 1)
    result.push(post)
    perAuthor.set(post.authorId, (perAuthor.get(post.authorId) ?? 0) + 1)
  }
  return result
}
```

Ads are blended in afterwards, with their own frequency cap, rather than competing inside this function.

Pass 2 looks at the slate as a whole: do not show three videos in a row, decay repeated authors, mix sources. It is a greedy re-ordering pass, cheap because it only sees the top of the list.

**Integrity is not one step.** Meta's [Transparency Center](https://transparency.meta.com/features/ranking-and-content/) describes both a hard filter (content flagged for violating Community Standards is excluded from inventory) and a soft signal (content predicted to be problematic is demoted). You want both: rules for what must never appear, scores for what should travel less.

**Deduplicate early.** The `seen` set drops what was already shown. Reposts of the same image or article need a content fingerprint (image hash, canonical URL) checked against recent items, best done before the expensive model.

**Freshness needs help.** A pure relevance score favours whatever has already collected engagement. A recency feature, plus a few slots reserved for new unseen posts, keeps the feed from going stale.

At larger scale the models multiply. Instagram reported [more than 1,000 models](https://engineering.fb.com/2025/05/21/production-engineering/journey-to-1000-models-scaling-instagrams-recommendation-system/) across its surfaces in 2025, at which point knowing which model does what, and whether it is still healthy, becomes its own infrastructure problem.

## Caching and consistency

Two hazards make a naive "read the cache, on a miss read the database and fill" scheme dangerous:

1. **Thundering herd.** A hot key is deleted or evicted, and every concurrent reader hits the database at once.
2. **Stale set.** A reader fetches a value, a writer then updates the database and deletes the key, and the slow reader writes the old value into the cache, where it stays.

### Memcache leases

Facebook's [memcache paper](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf) solves both with a lease. A miss returns a 64-bit token, and only a `set` carrying a still-valid token is stored. A `delete` invalidates outstanding tokens. The server also issues a token for a given key only once every 10 seconds by default; other readers are told to wait briefly and retry.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Reader A
    participant B as Reader B
    participant MC as Memcache
    participant DB as Database

    A->>MC: get(key)
    MC-->>A: miss, lease L1
    B->>MC: get(key)
    MC-->>B: miss, wait and retry
    A->>DB: read
    DB-->>A: row
    A->>MC: set(key, value, L1)
    MC-->>A: stored, L1 was still valid
    B->>MC: get(key)
    MC-->>B: hit
```

A reader that can tolerate slightly old data does not even need to wait: memcache can keep a recently deleted value for a short while and return it marked stale. For a set of keys prone to herds, the paper reports peak database load falling from 17 K to 1.3 K queries a second.

The mechanism fits in a few lines. This in-memory model shows the rules; it is not a memcache client:

```typescript
type Lookup<V> = { kind: "hit"; value: V } | { kind: "fill"; lease: number } | { kind: "wait" }

class LeaseCache<V> {
  private values = new Map<string, V>()
  private leases = new Map<string, { token: number; issuedAt: number }>()
  private nextToken = 1
  private leaseMs = 10_000
  now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  get(key: string): Lookup<V> {
    const value = this.values.get(key)
    if (value !== undefined) return { kind: "hit", value }

    const lease = this.leases.get(key)
    if (lease && this.now() - lease.issuedAt < this.leaseMs) return { kind: "wait" }

    const token = this.nextToken++
    this.leases.set(key, { token, issuedAt: this.now() })
    return { kind: "fill", lease: token }
  }

  set(key: string, value: V, lease: number): boolean {
    if (this.leases.get(key)?.token !== lease) return false // superseded or invalidated
    this.leases.delete(key)
    this.values.set(key, value)
    return true
  }

  delete(key: string): void {
    this.values.delete(key)
    this.leases.delete(key) // a reader that started before this write can no longer fill
  }
}
```

A plain distributed lock (`SET NX`) around the database read gives you the single-flight half only. Without the token check on `set`, the stale write still gets in.

### How TAO differs

TAO does not use leases. Because it understands objects and associations, it coordinates writes itself:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENT["Web servers"] --> F["Follower cache tiers"]
    F -->|"misses and writes"| L["Leader cache tier, one per region"]
    L --> DB["Sharded MySQL"]
    L -.->|"invalidate and refill"| F
```

- Each shard has one leader, and all its writes go through it, so concurrent writes are serialised.
- The leader does not issue overlapping database queries for the same data, which handles the herd.
- Followers are updated asynchronously: invalidations for objects, refill messages for association lists (TAO caches only a prefix of each list). Version numbers let stale messages be ignored.
- Under normal operation you get read-after-write within one follower tier and eventual consistency elsewhere.

A simplified two-tier read-through shows why the versions matter. Without them, a follower can fill from a value that was read before a write and arrives after its invalidation.

```typescript
type Row<V> = { version: number; value: V }

class CacheTier<V> {
  private entries = new Map<string, { version: number; value?: V; expiresAt: number }>()
  private ttlMs: number

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs
  }

  read(key: string): Row<V> | undefined {
    const e = this.entries.get(key)
    if (!e || e.value === undefined || e.expiresAt <= Date.now()) return undefined
    return { version: e.version, value: e.value }
  }

  fill(key: string, row: Row<V>): void {
    this.put(key, row.version, row.value)
  }

  invalidate(key: string, version: number): void {
    this.put(key, version) // tombstone: remembers which version made the old value stale
  }

  private put(key: string, version: number, value?: V): void {
    const current = this.entries.get(key)
    if (current && current.version > version) return // late fill or late invalidation
    const jitter = 0.9 + Math.random() * 0.2 // stops keys filled together expiring together
    this.entries.set(key, { version, value, expiresAt: Date.now() + this.ttlMs * jitter })
  }
}

class Leader<V> {
  readonly followers: CacheTier<V>[] = []
  private cache = new CacheTier<V>(3_600_000)
  private inFlight = new Map<string, Promise<Row<V>>>()
  private db: Database<V>

  constructor(db: Database<V>) {
    this.db = db
  }

  get(key: string): Promise<Row<V>> {
    const hit = this.cache.read(key)
    if (hit) return Promise.resolve(hit)

    let load = this.inFlight.get(key) // coalesce concurrent misses into one query
    if (!load) {
      load = this.db
        .load(key)
        .then((row) => (this.cache.fill(key, row), row))
        .finally(() => this.inFlight.delete(key))
      this.inFlight.set(key, load)
    }
    return load
  }

  async write(key: string, value: V): Promise<void> {
    const version = await this.db.save(key, value)
    this.cache.fill(key, { version, value })
    for (const follower of this.followers) follower.invalidate(key, version) // async in a real system
  }
}

async function readThrough<V>(key: string, follower: CacheTier<V>, leader: Leader<V>): Promise<V> {
  const local = follower.read(key)
  if (local) return local.value

  const row = await leader.get(key)
  follower.fill(key, row) // rejected if a newer invalidation arrived meanwhile
  return row.value
}
```

The TTL is a backstop, not the consistency mechanism. A tombstone can itself be evicted, after which a very late fill is accepted again, so the TTL bounds how long that mistake lasts.

### Measuring consistency

Invalidation bugs are rare, permanent until evicted, and invisible in ordinary dashboards. Meta built [Polaris](https://engineering.fb.com/2022/06/08/core-infra/cache-made-consistent/), which acts as a cache replica, receives invalidation events and then checks that other replicas agree. It reports "N nines of cache writes are consistent within M minutes". By one such measure, Meta improved TAO from 99.9999% to 99.99999999% at five minutes. The transferable idea is the metric: if you cannot count inconsistencies, you cannot tell whether a fix worked.

## Engagement counters

A viral post turns its like count into a hot row. Keep the source of truth and the displayed number separate:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    LIKE["Like request"] --> EDGE["Insert like edge"]
    EDGE --> LOG["Append to log"]
    LOG --> AGG["Aggregate per post"]
    AGG --> DB["Durable count"]
    AGG --> CACHE["Cached count"]
```

- The like itself is an edge with a unique key `(user, likes, post)`, so retries and double taps are harmless.
- A consumer batches increments per post and updates the count every few seconds.
- Replaying a log into `count = count + n` double-counts. Commit the consumed offset in the same transaction as the counter, or periodically recompute the count from the edges.
- Show the user's own like immediately in the client. Nobody notices if the total is a few seconds behind; they do notice their heart turning grey again.

The consumer, with the offset committed alongside the counts:

```typescript
type LikeEvent = { offset: number; postId: string; delta: 1 | -1 } // -1 is an unlike

// `events` is a non-empty, ordered batch from one log partition.
async function applyLikes(partition: number, events: LikeEvent[]): Promise<void> {
  await db.transaction(async (tx) => {
    const done = await tx.lockOffset(partition) // SELECT ... FOR UPDATE
    const deltas = new Map<string, number>()
    for (const e of events) {
      if (e.offset > done) deltas.set(e.postId, (deltas.get(e.postId) ?? 0) + e.delta)
    }
    for (const [postId, delta] of deltas) {
      await tx.query("UPDATE posts SET like_count = like_count + ? WHERE id = ?", [delta, postId])
    }
    // Same transaction as the counters, so a replayed batch changes nothing.
    await tx.saveOffset(partition, Math.max(done, events[events.length - 1].offset))
  })
}
```

After the commit, set the cached count from the database value instead of incrementing it, so a retry cannot inflate it. Inserting the edge and appending to the log are two writes that can fail separately; publish from the edge table (a transactional outbox or change data capture) so the log cannot miss a like.

Buffering increments in process memory and flushing on a timer looks simpler, and loses the buffer every time a process dies.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/feed?cursor=&limit=&refresh=` | A page of the feed; `limit` defaults to 20, capped at 50; `refresh` forces a new ranking |
| `POST /api/v1/posts` | Create a post; media is uploaded first and referenced by ID |
| `PUT` / `DELETE /api/v1/posts/{id}/like` | Like and unlike, both idempotent |
| `GET /api/v1/posts/{id}/comments?cursor=&limit=20&sort=` | Comments, sorted `top`, `newest` or `oldest` |
| `GET /api/v1/feed/stream` | Server-sent events |

### Feed response

```json
{
  "posts": [
    {
      "id": "post_abc123",
      "author": { "id": "user_456", "username": "johndoe", "avatarUrl": "https://cdn.example.com/a/456.jpg" },
      "content": {
        "type": "image",
        "text": "Beautiful sunset!",
        "media": [
          {
            "type": "image",
            "url": "https://cdn.example.com/p/789.jpg",
            "thumbnailUrl": "https://cdn.example.com/p/789_t.jpg",
            "width": 1080,
            "height": 1350,
            "altText": "Sunset over the ocean"
          }
        ]
      },
      "engagement": { "likeCount": 1542, "commentCount": 89, "shareCount": 23, "isLiked": false, "isSaved": false },
      "reason": "friend_interaction",
      "createdAt": "2026-02-03T10:30:00Z",
      "visibility": "public"
    }
  ],
  "pagination": { "nextCursor": "eyJzIjoiN2YzYSIsInAiOjIwfQ", "hasMore": true },
  "meta": { "feedType": "ranked", "generatedAt": "2026-02-03T12:00:00Z" }
}
```

Posts are fully hydrated so a page renders without follow-up requests. Media dimensions let the client reserve space before the image loads. `reason` powers "why am I seeing this"; raw ranking scores stay on the server.

### Creating a post

```json
{
  "content": { "text": "Hello world!", "mediaIds": ["upload_123", "upload_456"] },
  "visibility": "public",
  "allowComments": true,
  "allowSharing": true,
  "location": { "latitude": 37.7749, "longitude": -122.4194, "name": "San Francisco, CA" }
}
```

The response is `201 Created` with the post and `"fanoutStatus": "pending"`, which is the contract for asynchronous delivery: the post exists, followers may not see it yet. Accept an `Idempotency-Key` header so a retry on a flaky network does not post twice.

Comment pages return each comment with `likeCount`, `replyCount`, `isLiked` and a `replies` list, plus a cursor and `totalCount`.

### Pagination over a ranked feed

A chronological feed can use "posts older than X" as its cursor. A ranked feed cannot: scores change between requests, so offsets produce duplicates and gaps. Rank a few hundred posts once, store that ordered list of IDs server-side with a short TTL, and make the cursor `(snapshot ID, position)`. Still hydrate and check visibility per page.

### Errors and limits

Beyond the usual 400, 401, 403 and 404, two codes shape client behaviour: `429` with a retry delay, and `503` when the feed cannot be generated, on which the client keeps showing what it has cached. Example limits:

| Action | Limit |
| --- | --- |
| Feed load | 60 a minute |
| Post creation | 10 an hour |
| Like or comment | 100 a minute |
| Media upload | 50 an hour |

### Live updates

```text
event: new_post
data: {"postId": "post_xyz", "authorId": "user_456", "preview": "Check out..."}

event: engagement_update
data: {"postId": "post_abc", "likeCount": 1543, "commentCount": 90}

event: post_removed
data: {"postId": "post_old", "reason": "author_deleted"}
```

Server-sent events suit a web feed: one direction, automatic reconnect, plain HTTP, and multiplexing over HTTP/2. Mobile apps often keep one persistent connection for many features instead; Facebook described using [MQTT for Messenger](https://engineering.fb.com/2011/08/12/android/building-facebook-messenger/) back in 2011 to save bandwidth and battery. See [real-time chat](design-real-time-chat-messaging.md) and [notifications](design-notification-system.md) for that side.

## Client

### Feed virtualisation

An infinite feed of rich media cannot keep every post in the DOM. Render only what is near the viewport, which means knowing where each post sits before it has been measured:

```typescript
class VirtualFeed {
  private posts: Post[] = []
  private measured = new Map<string, number>()
  private tops: number[] = [0] // tops[i] is where post i starts; the last entry is the total height

  setPosts(posts: Post[]): void {
    this.posts = posts
    this.rebuild()
  }

  visibleRange(scrollTop: number, viewport: number, overscan = 600): { start: number; end: number } {
    return {
      start: this.indexAt(scrollTop - overscan),
      end: Math.min(this.posts.length, this.indexAt(scrollTop + viewport + overscan) + 1),
    }
  }

  // Returns the scrollTop to apply so that what the user is reading does not jump.
  onMeasured(postId: string, height: number, scrollTop: number): number {
    const i = this.posts.findIndex((p) => p.id === postId)
    if (i === -1) return scrollTop
    const before = this.tops[i + 1] - this.tops[i]
    const wasAbove = this.tops[i + 1] <= scrollTop

    this.measured.set(postId, height)
    this.rebuild()
    return wasAbove ? scrollTop + height - before : scrollTop
  }

  private estimate(post: Post): number {
    let height = 100
    if (post.media) height += (600 * post.media.height) / post.media.width // 600 px column
    if (post.text.length > 200) height += 50
    return height
  }

  private rebuild(): void {
    this.tops = [0]
    for (const post of this.posts) {
      this.tops.push(this.tops[this.tops.length - 1] + (this.measured.get(post.id) ?? this.estimate(post)))
    }
  }

  private indexAt(y: number): number {
    let low = 0
    let high = Math.max(0, this.posts.length - 1)
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (this.tops[mid] <= y) low = mid
      else high = mid - 1
    }
    return low
  }
}
```

The subtle part is `onMeasured`: when a post above the viewport turns out taller than estimated, everything below moves, so the scroll position has to move with it. Media dimensions in the API make the estimate good enough that corrections are small. `rebuild` is linear in the number of posts; switch to a Fenwick tree if measurements become a hot spot.

### Optimistic likes

```typescript
const pending = new Set<string>()

async function toggleLike(postId: string): Promise<void> {
  const post = store.get(postId)
  if (!post || pending.has(postId)) return

  const liked = !post.isLiked
  // Apply a delta to the current state. Restoring an old snapshot on failure
  // would also undo whatever else changed while the request was in flight.
  const apply = (next: boolean) =>
    store.update(postId, (p) =>
      p.isLiked === next ? p : { ...p, isLiked: next, likeCount: p.likeCount + (next ? 1 : -1) },
    )

  pending.add(postId)
  apply(liked)
  try {
    await api.setLike(postId, liked) // PUT or DELETE, so a retry is safe
  } catch {
    apply(!liked)
  } finally {
    pending.delete(postId)
  }
}
```

`pending` ignores double taps while a request is in flight. Show the heart immediately; reconcile counts when the server sends them.

### Live stream

```typescript
function connectFeedStream(store: FeedStore): () => void {
  let source: EventSource
  let timer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0

  const open = () => {
    // The session cookie authenticates. Do not put a user ID or token in the URL.
    source = new EventSource("/api/v1/feed/stream")
    const on = (type: string, handle: (data: any) => void) =>
      source.addEventListener(type, (e) => handle(JSON.parse(e.data)))

    on("new_post", (d) => store.addPending(d.postId)) // shows the pill; inserts nothing
    on("engagement_update", (d) => store.updateCounts(d.postId, d))
    on("post_removed", (d) => store.remove(d.postId))

    source.onopen = () => (attempt = 0)
    source.onerror = () => {
      // While CONNECTING the browser is already retrying. Only CLOSED needs help.
      if (source.readyState !== EventSource.CLOSED) return
      const delay = Math.min(30_000, 1000 * 2 ** attempt++) * (0.5 + Math.random() / 2)
      timer = setTimeout(open, delay)
    }
  }

  open()
  return () => {
    clearTimeout(timer)
    source.close()
  }
}
```

`EventSource` [reconnects by itself](https://html.spec.whatwg.org/multipage/server-sent-events.html) after a dropped connection, so reconnecting on every `error` event would stack up duplicate streams. It gives up only when the connection fails outright, for example on a bad status code. Jitter stops every client returning at the same instant after an outage.

Show a "new posts" pill and insert on tap. Posts appearing above what someone is reading cause layout shifts and lose their place.

### Prefetching

```typescript
class FeedPrefetcher {
  private loading = false
  private store: FeedStore

  constructor(store: FeedStore) {
    this.store = store
  }

  async onScroll(lastVisible: number): Promise<void> {
    const { posts, nextCursor } = this.store
    if (this.loading || !nextCursor || posts.length - lastVisible > 5) return

    this.loading = true // scroll fires many times before the response arrives
    try {
      const page = await api.getFeed({ cursor: nextCursor, limit: 20 })
      this.store.append(page.posts) // the store drops IDs it already has
      this.store.nextCursor = page.pagination.nextCursor
    } finally {
      this.loading = false // on failure the next scroll retries
    }
  }
}
```

Fetching a few posts before the end hides the round trip. On slow or metered connections, fetch the JSON early but hold back media.

## Reference deployment

One way to put the design on AWS. Instance sizes are example starting points, not the output of a load test.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CDN["Route 53 and CloudFront"] --> GW["API gateway pods"]
    CDN --> S3["S3 media"]
    GW --> AGG["Aggregator pods"]
    GW --> POST["Post service"]
    AGG --> LEAF["Leaf pods"]
    AGG --> RANK["SageMaker GPU endpoints"]
    AGG --> REDIS["ElastiCache Redis"]
    AGG --> DB["Aurora and DynamoDB"]
    POST --> DB
    POST --> MSK["Amazon MSK"]
    MSK --> FAN["Fan-out workers"]
    MSK --> LEAF
    FAN --> REDIS
```

Compute runs on EKS, apart from the SageMaker endpoints.

| Component | AWS choice | Why | Portable options |
| --- | --- | --- | --- |
| Gateway | Pods, optionally on Fargate | Auth and rate limiting, stateless | Envoy, Kong, Nginx |
| Aggregator | Compute-optimised, e.g. c5.4xlarge (16 vCPU, 32 GiB) | CPU-bound merge and ranking | Same split on any cloud |
| Leaf | Memory-optimised, e.g. r5.8xlarge (32 vCPU, 256 GiB) | RAM-bound index | Same split on any cloud |
| Fan-out workers | Spot managed node group | Replayable, interruption-tolerant work; [EKS does not support Fargate Spot](https://docs.aws.amazon.com/eks/latest/userguide/fargate.html) | Any preemptible pool |
| Queue | MSK | Durable, replayable event log | Kafka, Pulsar, NATS JetStream |
| Feed cache | ElastiCache, cluster mode, e.g. r6g.2xlarge | Memory-bound, sharded by user | Redis, Valkey, KeyDB, Dragonfly |
| Users and posts | Aurora MySQL, e.g. db.r6g.4xlarge, Multi-AZ | Durability, read replicas | MySQL, PostgreSQL, CockroachDB |
| Graph edges | DynamoDB, on demand | Key-value access by `(id1, atype)` | A TAO-like layer, Neo4j, Dgraph |
| Ranking | SageMaker real-time endpoints | Batched GPU inference | TensorFlow Serving, Triton, Seldon |
| Features | Feature store | Training and serving parity | Feast, Tecton |
| Media | S3 behind CloudFront | Cheap and durable | Ceph, MinIO |

If DynamoDB serves the inverse edges through a global secondary index, remember that index reads are eventually consistent: a new follower may miss the fan-out that happens in the same instant.

## Operating it

### Multi-region

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    GTM["Global traffic manager"] --> US["US app tier"]
    GTM --> EU["EU app tier"]
    EU -.->|"writes"| US
    US --> USDB["Primary database and log"]
    USDB -.->|"async replication"| EUDB["EU replica and log"]
    USDB -->|"fan-out"| USR["US feed cache"]
    EUDB -->|"fan-out"| EUR["EU feed cache"]
    US --> USR
    EU --> EUR
```

- Give each piece of data one write region and replicate asynchronously; serve reads locally. A single write region is the simple version.
- Build each region's feed cache from the replicated event log. It is derived data, so there is no need to replicate Redis itself.
- Replication lag is usually small (AWS describes Aurora Global Database latency as [typically under a second](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/aurora-global-database.html)) and fine for a feed. It is not fine for the author: keep their reads on the primary for a short window, or they will think the post was lost.
- Rehearse failover. Reads survive a lost region far more easily than writes do.

### Failure modes

| Failure | Detect | Respond |
| --- | --- | --- |
| Fan-out backlog | Consumer lag, delivery latency p99 | Add workers; serve slightly stale feeds; temporarily lower the celebrity threshold |
| Hot celebrity post | Per-key request rate, leaf CPU | Coalesce misses, replicate the key, add an in-process cache, rate-limit per author |
| Slow celebrity merge | Read-time merge latency | Pre-warm celebrity lists; return the precomputed feed and merge late arrivals next page |
| Cache stampede after eviction | Miss-rate spike, database load | Leases, jittered TTLs, serve stale while refilling |
| Leaf lost | Health checks, query errors | Fail over to another replica; reload from storage; serve partial results meanwhile |
| Feed cache node lost | Miss rate, rebuild queue | Rate-limit rebuilds so returning users do not flatten the leaves |
| Ranking regression | Calibration or normalised-entropy drift, A/B metrics | Pin the previous model until calibration recovers; fall back to chronological if serving fails |
| Counter drift | Compare counts with edges | Replay the log or recompute from edges |
| Replication lag | Lag metric, read-after-write misses | Pin recent writers; hide obviously stale counts |

### Limits and next steps

The design accepts follower feeds that are seconds to minutes stale, an extra read-time cost for celebrity posts, models that age between retrains, and two fan-out paths to operate. Where to push next:

- **Fresher models.** Instagram Explore [fine-tunes its ranking networks every hour](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/) as new data arrives.
- **On-device or federated ranking** for signals that should not leave the phone.
- **Graph neural networks** for richer account and content embeddings at retrieval.
- **Feed assembly at the edge** to cut read latency for distant users.

## Takeaways

- Average fan-out favours push by a wide margin. Hybrid exists because of the tail: bursts, lag and wasted writes.
- The cost-optimal push/pull decision depends on how often a reader reads compared with how often an author posts. A follower threshold is a burst limiter.
- The pull side of a hybrid is cheap if the celebrity data is small enough to replicate everywhere.
- Store IDs in feeds and decide visibility at read time.
- In ranking, the weights on predicted actions matter as much as the models predicting them.
- "Lock the cache fill" and "reject stale fills" are different guarantees. Leases give you both.

## References

- Silberstein et al., [Feeding Frenzy: Selectively Materializing Users' Event Feeds](https://jeffterrace.com/docs/feeding-frenzy-sigmod10-web.pdf), SIGMOD 2010
- Bronson et al., [TAO: Facebook's Distributed Data Store for the Social Graph](https://www.usenix.org/system/files/conference/atc13/atc13-bronson.pdf), USENIX ATC 2013
- Nishtala et al., [Scaling Memcache at Facebook](https://www.usenix.org/system/files/conference/nsdi13/nsdi13-final170_update.pdf), NSDI 2013
- [The architecture Twitter uses to deal with 150M active users](https://highscalability.com/the-architecture-twitter-uses-to-deal-with-150m-active-users/), a 2013 summary of Raffi Krikorian's talk
- [How Twitter uses Redis to scale](https://highscalability.com/how-twitter-uses-redis-to-scale-105tb-ram-39mm-qps-10000-ins/), a 2014 summary of Yao Yue's talk
- [Serving Facebook Multifeed](https://engineering.fb.com/2015/03/10/production-engineering/serving-facebook-multifeed-efficiency-performance-gains-through-redesign/), 2015
- [News Feed ranking, powered by machine learning](https://engineering.fb.com/2021/01/26/core-infra/news-feed-ranking/), 2021
- [Cache made consistent](https://engineering.fb.com/2022/06/08/core-infra/cache-made-consistent/), 2022
- [Scaling the Instagram Explore recommendations system](https://engineering.fb.com/2023/08/09/ml-applications/scaling-instagram-explore-recommendations-system/), 2023
- [X For You feed algorithm](https://github.com/xai-org/x-algorithm), source code
- [Pixie](https://cs.stanford.edu/people/jure/pubs/pixie-www18.pdf), WWW 2018, and [The Browsemaps](https://ceur-ws.org/Vol-1271/Paper3.pdf), RSWeb 2014
- [Maxjourney: Pushing Discord's limits](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)
- Kleppmann, *Designing Data-Intensive Applications* (1st ed.), chapter 1: Twitter's home timeline as a worked fan-out example
