---
title: Design a Web Crawler
description: "Designing a web-scale crawler: a Mercator-style URL frontier, Bloom-filter URL dedup, SimHash near-duplicate detection, host-keyed partitioning over Kafka, RFC 9309 robots.txt handling and what it costs to run."
date: 2026-10-08
lastVerified: 2027-01-02
tags: ["system-design", "distributed-systems", "interview-prep"]
---
# Design a Web Crawler

A web crawler is a loop: take a URL, fetch it, pull the links out, put the new ones back. The loop fits in twenty lines. Making it run a billion times a month without flattening someone's small website, refetching what it already has, or wandering into an infinite calendar is the actual design problem. This note builds that version: the frontier, politeness, robots.txt, deduplication, partitioning, storage and cost.

```mermaid
flowchart TB
    Seeds[Seed URLs] --> Log[(URL topic<br/>keyed by host)]
    Log --> Dedup[Seen-URL check]
    Dedup --> Frontier[URL frontier<br/>priority, politeness, robots]
    Dedup <--> URLStore[(URL store)]
    Frontier --> Fetch[Fetch workers<br/>DNS cache]
    Fetch --> Parse[Parsers]
    Parse -->|needs JavaScript| Render[Headless browser pool]
    Render --> Parse
    Parse --> Near[Near-duplicate check]
    Near --> Archive[(Page archive)]
    Archive --> Index[(Search index)]
    Parse --> Graph[(Link graph)]
    Parse -->|extracted links| Log
```

*The loop. Links go back into a log keyed by hostname, so the node that owns a host is the only one that decides whether its URLs are new and when to fetch them.*

## Mental model

A crawler keeps two important pieces of state: what to do next (the **URL frontier**) and what has already been done (the **dedup structures**). Fetchers, parsers, renderers and storage are replaceable plumbing around them.

- The **frontier** is two layers of queues. _Front_ queues rank URLs by importance. _Back_ queues hold one host each, which is how politeness gets enforced. This shape comes from the Mercator crawler[^mercator][^src173].
- **Dedup** happens twice. A Bloom filter answers "have I seen this URL?" in about 10 bits per URL[^bloom]. A 64-bit SimHash per page answers "have I seen roughly this content?"[^simhash]
- **Distribution** comes down to one decision: assign work by hostname. Whoever owns a host owns its politeness clock, so no other node has to be consulted before a fetch. UbiCrawler built a fully decentralised crawler on this idea[^ubicrawler].

## Requirements

### Functional

| Capability | Priority | Depth here |
| :--- | :--- | :--- |
| Discover URLs from a seed list and extracted links | Core | Full |
| Fetch over HTTP and HTTPS | Core | Full |
| Obey robots.txt (RFC 9309) | Core | Full |
| Deduplicate URLs and near-identical content | Core | Full |
| Coordinate many crawler nodes | Core | Full |
| Recrawl to keep pages fresh | Core | Full |
| Render JavaScript-dependent pages, at a much lower rate | High | Full |
| Process sitemaps | High | Brief |
| Store content for a downstream indexer | High | Storage only |
| Fetch images and other media | Medium | Links recorded only |
| Submit forms, crawl behind logins | Low | Out of scope |

### Non-functional

| Requirement | Target | Why |
| :--- | :--- | :--- |
| Throughput | About 100 pages/s per node | A conservative planning figure, gated by network and parser CPU. Purpose-built crawlers report several thousand pages/s on one large machine[^bubing] |
| Politeness | One request in flight per host, at least 1 s apart | A design floor, raised for slow hosts |
| URL dedup | A URL recorded as seen is never reported as new | Bloom filters have no false negatives |
| Content dedup | Hamming distance ≤ 3 on 64-bit SimHash | Starting point from Google's published experiments[^simhash] |
| robots.txt freshness | Refetch within 24 h | RFC 9309 says a cached copy SHOULD NOT be used longer unless the file is unreachable[^rfc9309] |
| Fault tolerance | No URL lost when a node dies | The URL store and the log are durable |
| Scaling | Roughly linear in crawler nodes | Work is partitioned by host |

### Scale estimate

For a sense of scale, Common Crawl's monthly crawls from September to December 2026 each hold 2.16–2.36 billion pages from 40–43 million hosts, or 361–434 TiB uncompressed[^cc-sep][^cc-oct][^cc-nov][^cc-dec]. At the far end, 2023 testimony in _US v. Google_ put Google's index at about 400 billion documents as of 2020[^google-index]. This design targets something much smaller, **1 billion pages in 30 days**:

| Quantity | Estimate |
| :--- | :--- |
| Average rate | 33.3 million pages/day ≈ 385 pages/s |
| Peak (3× headroom) | ≈ 1,200 pages/s, or 12 nodes at 100 pages/s (run 15) |
| Page size (planning assumption) | 200 KB uncompressed, about 45 KB compressed |
| Download per node at 100 pages/s | 20 MB/s ≈ 160 Mbit/s before compression |
| Raw HTML | 200 TB, about 45–50 TB compressed |
| URL metadata | ≈ 200 GB at 200 bytes per fetched URL |
| SimHash fingerprints | 8 GB (8 bytes each), before any index |
| Bloom filter, 1% false positives | ≈ 9.6 Gbit = 1.2 GB per billion URLs |
| DNS lookups | At most one per fetch, so ≤ 1,200/s at peak, far fewer with caching |

The page size comes from the same Common Crawl releases, which average roughly 180–200 KB per page uncompressed and 40–45 KB compressed in their archive files. Rendered pages and heavy sites can be far larger, so re-derive bandwidth and storage if your corpus differs.

> [!IMPORTANT]
> Size the Bloom filter and URL store by URLs **discovered**, not pages fetched. A crawl finds many more URLs than it gets round to; ten billion known URLs means a 12 GB filter.

Bandwidth is rarely the scary number it used to be. A 2001 report on Mercator describes four Alpha servers downloading about 50 million documents a day, more than this design's 33 million, over a 160 Mbit/s link[^src173]. Pages were smaller then.

## Splitting the work

### Central coordinator

One service owns the frontier and workers pull batches from it. Global priority is exact and dedup has a single source of truth, but the coordinator limits throughput and is a single point of failure. It is a fine choice for prototypes and small crawls. The [scrapy-redis](https://github.com/rmax/scrapy-redis) add-on, where several Scrapy processes share one Redis queue, is this pattern.

### Fully distributed

UbiCrawler has no coordinator. Each agent computes which hosts it owns with consistent hashing and keeps its own frontier, and the crawl degrades gracefully when agents fail[^ubicrawler].

The mechanism is worth spelling out. Agents are placed at many points on a hash ring, derived from their identifiers, and a host belongs to the first point clockwise from the host's hash. Everyone who knows which agents are alive computes the same answer with no lookup service. When an agent leaves, only its hosts move, spread over the survivors; when one joins, it takes hosts from the others and nothing else is reshuffled.

You get linear scaling, no single point of failure and local politeness. You pay with approximate global priority, a system that is harder to observe, and membership and handover logic that you write yourself. Its successor is BUbiNG, from the same research group[^bubing].

### Host-partitioned log (chosen here)

Put discovered URLs on a Kafka topic keyed by hostname. Each crawler node joins one consumer group and owns whichever partitions it is assigned. The frontier is local to a node, and coordination is reduced to Kafka's group rebalance. The log is durable and replayable; the price is running Kafka and a little queueing latency.

```mermaid
flowchart LR
    Src[Parsers and seeders] -->|key = hostname| P0[Partition 0]
    Src --> P1[Partition 1]
    Src --> P2[Partition 2]
    Src --> PN[Partition 255]
    P0 --> C1[Crawler 1]
    P1 --> C1
    P2 --> C2[Crawler 2]
    PN --> C2
```

*Every URL for a host lands in one partition, and each partition has exactly one consumer in the group.*

| Factor | Central coordinator | Fully distributed | Host-partitioned log |
| :--- | :--- | :--- | :--- |
| Scaling limit | The coordinator | Very high | Partition count |
| Global priority | Exact | Approximate | Approximate (per node) |
| Fault tolerance | Low | High | High |
| Handover on failure | Restart the coordinator | You build it | Kafka rebalance, plus state reload |
| Complexity | Low | High | Medium |
| Operational load | Low | High | Medium (running Kafka) |
| Best for | Prototypes, small crawls | Maximum throughput | Production |

The log keeps UbiCrawler's locality and hands the membership problem to software that already solves it. For a system built from scratch, the fully distributed design is just as defensible.

Four details decide whether this works in practice:

- **Choose the partition count generously.** It caps the number of active consumers. Kafka cannot reduce it, and adding partitions changes which partition a key hashes to, without moving existing data[^kafka-partitions]. For a crawler that means hosts changing owners mid-crawl. 256 is a reasonable start.
- **Use one partitioning function everywhere.** Kafka's Java client hashes keys with Murmur2, while librdkafka-based clients default to CRC32[^librdkafka]. Mix them and one host lands in two partitions. Set the same partitioner on every producer, and derive the database's `host_hash` from it so that shards and partitions stay aligned.
- **Decide what "consumed" means.** The frontier reorders URLs, so committing offsets after each fetch does not work, and committing on receipt alone would lose the in-memory frontier in a crash. Write each accepted URL to the URL store as `queued` first, then commit. The store is the source of truth and Kafka is the inbox.
- **Rebalancing moves state, not just partitions.** A new owner must reload that partition's queued URLs and rebuild its seen-URL filter from the store. It should also wait out a politeness delay before its first request to each host.
- **Hostnames are not servers.** Thousands of hostnames can share one IP address. Keying by host cannot enforce a per-IP limit across nodes; if that matters, key by IP or by a coarser unit, and expect lumpier partitions. BUbiNG enforces politeness by both host and IP[^bubing].

## The URL frontier

The frontier has two jobs that pull in opposite directions: fetch important URLs first, and never hit one host too hard. Mercator gives each job its own set of queues[^src173]:

- **F front queues**, one per priority level, each first-in first-out.
- **B back queues**, each holding URLs for exactly one host at a time, with a table mapping host to queue.
- A **min-heap** with one entry per back queue, ordered by the earliest time its host may be contacted again.

```mermaid
flowchart LR
    New[New URLs] --> Pri[Prioritiser]
    Pri --> F1[Front: high]
    Pri --> F2[Front: medium]
    Pri --> F3[Front: low]
    F1 --> Sel[Biased random pick]
    F2 --> Sel
    F3 --> Sel
    Sel -->|refill empty queue| BA[Back: host A]
    Sel --> BB[Back: host B]
    BA --> Heap[Min-heap on<br/>next allowed time]
    BB --> Heap
    Heap -->|earliest ready host| W[Fetcher]
    W -->|reschedule or refill| Heap
```

A fetcher thread takes the heap's root (waiting until its time arrives), fetches the head of that back queue, and then reschedules the host. While the request is in flight the queue is not in the heap, so a second thread cannot touch the same host. When a back queue runs dry, it is refilled from the front: pick a front queue at random, biased towards high priority, and take a URL. If that URL's host already has a back queue, move it there and pick again; otherwise the empty queue now belongs to this host.

Mercator's authors typically ran three times as many back queues as fetcher threads, so that threads were rarely left waiting[^src173].

```typescript title="frontier.ts"
type Entry = { url: string; host: string; priority: number; attempts?: number } // priority in [0, 1]

class URLFrontier {
  private front: Entry[][]
  private back: Entry[][]
  private hostOf: (string | undefined)[]          // back queue -> host
  private queueOf = new Map<string, number>()     // host -> back queue
  private readyAt = new MinHeap<[at: number, q: number]>((a, b) => a[0] - b[0])
  private notBefore = new Map<string, number>()   // outlives the back queue
  private idle: number[]                          // back queues with no host

  constructor(frontQueues: number, backQueues: number) {
    this.front = Array.from({ length: frontQueues }, () => [])
    this.back = Array.from({ length: backQueues }, () => [])
    this.hostOf = Array(backQueues)
    this.idle = [...this.back.keys()]
  }

  add(e: Entry): void {
    const f = Math.min(this.front.length - 1, Math.floor(e.priority * this.front.length))
    this.front[f].push(e)
    if (this.idle.length > 0) this.refill(this.idle.pop()!)
  }

  /** The caller owns the returned host until it calls done(). */
  next(now = Date.now()): Entry | null {
    const top = this.readyAt.peek()
    if (!top || top[0] > now) return null
    this.readyAt.pop()
    return this.back[top[1]].shift()!
  }

  done(host: string, delayMs: number, now = Date.now()): void {
    const q = this.queueOf.get(host)!
    this.notBefore.set(host, now + delayMs)
    if (this.back[q].length > 0) {
      this.readyAt.push([now + delayMs, q])
    } else {
      this.queueOf.delete(host)
      this.hostOf[q] = undefined
      this.refill(q)
    }
  }

  /** Put a URL back at the head of its host's queue. Call before done(). */
  retry(e: Entry): void {
    this.back[this.queueOf.get(e.host)!].unshift(e)
  }

  /** Give an empty back queue a new host, moving URLs of already-mapped hosts on the way. */
  private refill(q: number): void {
    for (let e = this.pickFront(); e; e = this.pickFront()) {
      const mapped = this.queueOf.get(e.host)
      if (mapped !== undefined) {
        this.back[mapped].push(e)
        continue
      }
      this.hostOf[q] = e.host
      this.queueOf.set(e.host, q)
      this.back[q].push(e)
      this.readyAt.push([this.notBefore.get(e.host) ?? 0, q])
      return
    }
    this.idle.push(q)
  }

  /** Random pick, weighted towards high priority; low priority is never starved. */
  private pickFront(): Entry | undefined {
    const busy = this.front.flatMap((queue, i) => (queue.length > 0 ? [i] : []))
    let r = Math.random() * busy.reduce((sum, i) => sum + i + 1, 0)
    for (const i of busy) {
      r -= i + 1
      if (r < 0) return this.front[i].shift()
    }
    return undefined
  }
}

const politenessDelay = (fetchMs: number, crawlDelayMs = 0, floorMs = 1000) =>
  Math.max(floorMs, crawlDelayMs, 10 * fetchMs)

class MinHeap<T> {
  private a: T[] = []
  private cmp: (x: T, y: T) => number
  constructor(cmp: (x: T, y: T) => number) { this.cmp = cmp }
  peek(): T | undefined { return this.a[0] }
  push(v: T): void {
    let i = this.a.push(v) - 1
    while (i > 0) {
      const p = (i - 1) >> 1
      if (this.cmp(v, this.a[p]) >= 0) break
      this.a[i] = this.a[p]
      i = p
    }
    this.a[i] = v
  }
  pop(): T | undefined {
    const top = this.a[0]
    const last = this.a.pop()
    if (this.a.length > 0) {
      let i = 0
      for (let c = 1; c < this.a.length; c = 2 * i + 1) {
        if (c + 1 < this.a.length && this.cmp(this.a[c + 1], this.a[c]) < 0) c++
        if (this.cmp(this.a[c], last!) >= 0) break
        this.a[i] = this.a[c]
        i = c
      }
      this.a[i] = last!
    }
    return top
  }
}
```

Two things this compact version glosses over. A real frontier keeps most of each queue on disk and only the head and tail in memory, as Mercator did[^src173]. And `notBefore` matters: without it, a host whose back queue drains and is later refilled would be fetched immediately, ignoring its delay.

### Politeness

A fixed delay is wrong in both directions: too fast for a struggling server, needlessly slow for a large CDN. Mercator waited **10 times as long as the last download took** before contacting the host again[^src173], so a slowing server automatically gets fewer requests. The `politenessDelay` function above combines that rule with a floor and any `Crawl-delay` from robots.txt. Back off harder on `429` and `503`, and honour `Retry-After`.

### Priority

The prioritiser turns signals into a number between 0 and 1: link-graph score (PageRank), host quality, how often the page has changed, link depth from a seed, and time since the last fetch. A weighted sum is enough to start; the weights are a product decision, not a law of nature. What matters to the frontier is that the result stays in `[0, 1]`, because it picks the front queue.

```typescript title="priority.ts"
interface PriorityFactors {
  pageRank: number          // 0..1, link-graph score
  hostQuality: number       // 0..1
  changeFrequency: number   // 0..1, share of past visits that found new content
  depth: number             // links followed from a seed
  staleness: number         // 0..1, how overdue a refetch is
}

const WEIGHTS = { pageRank: 0.3, hostQuality: 0.25, changeFrequency: 0.2, depth: 0.15, staleness: 0.1 }

function calculatePriority(f: PriorityFactors): number {
  const depthScore = Math.max(0, 1 - f.depth * 0.1)   // -10% per hop
  const p =
    WEIGHTS.pageRank * f.pageRank +
    WEIGHTS.hostQuality * f.hostQuality +
    WEIGHTS.changeFrequency * f.changeFrequency +
    WEIGHTS.depth * depthScore +
    WEIGHTS.staleness * f.staleness
  return Math.max(0, Math.min(1, p))
}
```

### Recrawl scheduling

Start with `next_fetch_at = last_fetched_at + interval(host_class)`, then adapt the interval to observed change. If the content hash changed since the last visit, halve the interval; if not, double it, within fixed bounds. The cadence converges on how often the page really changes, and static archives stop eating bandwidth. Send `If-Modified-Since` or `If-None-Match` so an unchanged page can answer `304 Not Modified` with no body[^rfc9110].

## API design

The node that owns a partition owns its hosts' politeness clocks. Fetching can still run in separate, stateless worker processes, as long as they borrow work from the owner instead of choosing it. These are internal APIs behind service authentication.

### Submit URLs

Seeds and operator requests enter through the same log as discovered links.

`POST /api/v1/frontier/urls`

```json title="Request"
{
  "crawl_id": "crawl-2026-04-21",
  "urls": [
    { "url": "https://example.com/page1", "priority": 0.85, "source_url": "https://example.com/", "depth": 1, "discovered_at": "2026-04-21T10:30:00Z" },
    { "url": "https://example.com/page2", "priority": 0.72, "source_url": "https://example.com/", "depth": 1, "discovered_at": "2026-04-21T10:30:00Z" }
  ]
}
```

```json title="202 Accepted"
{ "accepted": 2, "rejected": 0 }
```

The response cannot say how many were duplicates: only the owning node knows, and it finds out later. Submit in batches of a few hundred to a thousand to amortise producer overhead.

### Lease work

`POST /api/v1/frontier/leases`

```json title="Request"
{ "worker_id": "fetch-07", "max": 100, "wait_ms": 5000 }
```

```json title="200 OK"
{
  "leases": [
    {
      "lease_id": "7c1f0c1e-2b6a-4d55-9a1e-3f0d6f2b9c41",
      "url": "https://example.com/page1",
      "ip": "192.0.2.10",
      "if_none_match": "\"33a64df5\"",
      "expires_at": "2026-04-21T10:32:00Z"
    }
  ]
}
```

Three decisions are baked into this shape:

- A batch never holds two URLs of one host, so a worker can fetch the whole batch concurrently.
- The owner checks robots.txt and resolves DNS before leasing, so workers need neither cache.
- A lease outlives the worker's total fetch timeout. A shorter one would let a second worker hit the host while the first is still downloading.

### Report results

`POST /api/v1/frontier/results`

```json title="Request"
{
  "results": [
    { "lease_id": "7c1f0c1e-2b6a-4d55-9a1e-3f0d6f2b9c41", "status": "success", "http_status": 200, "content_type": "text/html", "content_length": 45230, "content_hash": "a1b2c3d4...", "fetch_time_ms": 234 },
    { "lease_id": "0b6d3a52-9f7e-4c1a-8d2e-5a4b1c9e7f10", "status": "error", "http_status": 503, "error": "Service Unavailable", "retry_after": 300 }
  ]
}
```

The fingerprint, link count and duplicate verdict come out of the parser later, so they are not part of this call. The report is what releases the host: `fetch_time_ms` and `retry_after` set its next allowed time. A report for an expired lease is rejected, which makes the delivery at-least-once: a page can be fetched twice, but a URL is not silently lost.

```typescript title="lease.ts"
import { randomUUID } from "node:crypto"

type Lease = { id: string; entry: Entry; expiresAt: number }
type Result = { fetchMs: number; crawlDelayMs?: number; retryAfterMs?: number; retry?: boolean }

const LEASE_MS = 120_000   // longer than the fetcher's 60 s total timeout
const MAX_ATTEMPTS = 3

/** The contract between the node that owns a host and the workers that fetch from it. */
class LeasedFrontier {
  private leases = new Map<string, Lease>()
  private frontier: URLFrontier

  constructor(frontier: URLFrontier) { this.frontier = frontier }

  /** At most one URL per host, because next() withholds a host until done(). */
  lease(max: number, now = Date.now()): Lease[] {
    this.expire(now)
    const granted: Lease[] = []
    let entry: Entry | null
    while (granted.length < max && (entry = this.frontier.next(now))) {
      const lease = { id: randomUUID(), entry, expiresAt: now + LEASE_MS }
      this.leases.set(lease.id, lease)
      granted.push(lease)
    }
    return granted
  }

  /** False for an unknown or expired lease: the URL has already been handed back. */
  report(leaseId: string, r: Result, now = Date.now()): boolean {
    this.expire(now)
    const lease = this.leases.get(leaseId)
    if (!lease) return false
    const delay = Math.max(politenessDelay(r.fetchMs, r.crawlDelayMs), r.retryAfterMs ?? 0)
    this.release(lease, delay, r.retry ?? false, now)
    return true
  }

  expire(now = Date.now()): void {
    // A silent worker counts as a slow fetch, so the host gets a long rest.
    for (const lease of this.leases.values())
      if (lease.expiresAt <= now) this.release(lease, politenessDelay(60_000), true, now)
  }

  private release(lease: Lease, delayMs: number, retry: boolean, now: number): void {
    this.leases.delete(lease.id)
    const { entry } = lease
    entry.attempts = (entry.attempts ?? 0) + 1
    if (retry && entry.attempts < MAX_ATTEMPTS) this.frontier.retry(entry)
    this.frontier.done(entry.host, delayMs, now)
  }
}
```

Leases live in the owner's memory on purpose. If the owner dies, the URLs are still `queued` in the URL store and its successor reloads them, so there is no `fetching` state to clean up.

### Statistics

`GET /api/v1/stats` returns discovered, queued, fetched and failed counts, current, average and peak throughput, host counts, storage used and worker liveness. Feed the same numbers into a time-series store rather than querying the crawl database for dashboards.

## Fetching

### DNS

DNS is an easy bottleneck to miss. Mercator found that lookups took 70% of each thread's elapsed time, largely because the standard resolver interface serialised them, and brought that down to 14% with its own multithreaded resolver[^src173]. Keep an in-process LRU cache that respects TTLs, cache `NXDOMAIN` with a shorter TTL, resolve while the URL is still queued, and spread queries over several recursive resolvers you run close to the fetchers.

### The HTTP client

- Pool and reuse connections per host, and use HTTP/2 where offered. With one request in flight per host, the saving comes from skipping handshakes, not from multiplexing.
- Send `Accept-Encoding: gzip, br`.
- Set connect, read and total timeouts (for example 10 s, 30 s and 60 s) and a maximum body size. Some URLs are endless radio streams. Common Crawl truncates at 5 MiB[^cc-feb].
- Follow a limited number of redirects (5 is typical), sending each target back through dedup and robots.
- Identify yourself in `User-Agent`, with a URL that explains the bot and how to block it.

### robots.txt

[RFC 9309](https://www.rfc-editor.org/rfc/rfc9309.html) is short and worth reading in full[^rfc9309]. The rules that shape a crawler:

- The file belongs to an origin (scheme, host and port), so cache it by origin.
- A crawler finds the groups that name its product token, case-insensitively, and merges them. Only if none do does the `*` group apply.
- The longest matching rule wins. When an `Allow` and a `Disallow` are equivalent, `Allow` SHOULD win.
- `*` matches any run of characters and `$` anchors the end of the path.
- Parse at least the first 500 KiB.
- Follow at least five redirects for the file, even to another host, and apply the rules to the original one.
- Compare paths after normalising percent-encoding, so `%62az` and `baz` match the same rule.

What happens when the fetch fails is where crawlers get into trouble:

| Result of fetching robots.txt | What the RFC says |
| :--- | :--- |
| `2xx` | Follow the parseable rules |
| `4xx` ("unavailable") | You MAY access anything |
| `5xx` or network error ("unreachable") | You MUST assume everything is disallowed |
| Unreachable for a long time, say 30 days | You MAY treat it as unavailable, or keep using a cached copy |

Google's crawlers are a useful real-world reference, and stricter in one respect: they treat `429` like a server error rather than an ordinary `4xx`. On `5xx` or `429` they stop crawling the site for the first 12 hours, then fall back to the last good copy for up to 30 days[^google-robots].

```typescript title="robots-txt.ts"
type Rule = { allow: boolean; pattern: string }
type Robots = { rules: Rule[]; crawlDelay?: number; sitemaps: string[] }

/** `token` is the crawler's product token, e.g. "examplebot". */
function parseRobots(body: string, token: string): Robots {
  const mine: Rule[] = [], star: Rule[] = [], sitemaps: string[] = []
  const delay: { mine?: number; star?: number } = {}
  let agents: string[] = []      // user-agent lines of the current group
  let sawRule = false
  let matched = false            // did any group name us?

  for (const raw of body.split(/\r\n|\r|\n/)) {
    const m = raw.split("#")[0].match(/^\s*([A-Za-z-]+)\s*:\s*(.*?)\s*$/)
    if (!m) continue
    const key = m[1].toLowerCase(), value = m[2]

    if (key === "user-agent") {
      if (sawRule) { agents = []; sawRule = false }   // a new group starts
      agents.push(value.toLowerCase())
      matched ||= value.toLowerCase() === token.toLowerCase()
      continue
    }
    if (key === "sitemap") { sitemaps.push(value); continue }  // never ends a group

    const isMine = agents.includes(token.toLowerCase()), isStar = agents.includes("*")
    if (key === "allow" || key === "disallow") {
      sawRule = true
      if (value === "") continue                       // "Disallow:" blocks nothing
      const rule = { allow: key === "allow", pattern: canonical(value) }
      if (isMine) mine.push(rule)
      if (isStar) star.push(rule)
    } else if (key === "crawl-delay" && Number(value) > 0) {
      if (isMine) delay.mine = Number(value)
      if (isStar) delay.star = Number(value)
    }
  }
  // Groups naming us are merged; "*" applies only when none does.
  return { rules: matched ? mine : star, crawlDelay: matched ? delay.mine : delay.star, sitemaps }
}

function isAllowed(robots: Robots, pathAndQuery: string): boolean {
  if (pathAndQuery === "/robots.txt") return true
  const path = canonical(pathAndQuery)
  let best: Rule | undefined
  for (const rule of robots.rules) {
    if (!matches(rule.pattern, path)) continue
    const longer = !best || rule.pattern.length > best.pattern.length
    const tieForAllow = best && rule.pattern.length === best.pattern.length && rule.allow
    if (longer || tieForAllow) best = rule
  }
  return best?.allow ?? true
}

/** One spelling per octet: unreserved decoded, other escapes upper-case, non-ASCII encoded. */
function canonical(s: string): string {
  return s
    .replace(/[^\x00-\x7F]+/g, (c) => encodeURIComponent(c))
    .replace(/%[0-9a-f]{2}/gi, (esc) => {
      const c = String.fromCharCode(parseInt(esc.slice(1), 16))
      return /[A-Za-z0-9._~-]/.test(c) ? c : esc.toUpperCase()
    })
}

/** `*` and a trailing `$`, matched without a backtracking regex: the file is untrusted input. */
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$")
  const [head, ...rest] = (anchored ? pattern.slice(0, -1) : pattern).split("*")
  if (!path.startsWith(head)) return false
  let pos = head.length
  const tail = rest.pop()
  if (tail === undefined) return !anchored || pos === path.length
  for (const part of rest) {
    const at = path.indexOf(part, pos)
    if (at < 0) return false
    pos = at + part.length
  }
  return anchored
    ? path.length - tail.length >= pos && path.endsWith(tail)
    : path.indexOf(tail, pos) >= 0
}
```

`Crawl-delay` is not in the RFC, and support varies. Google ignores it[^google-robots]. Yandex stopped honouring it in 2018[^yandex]. Bing has documented that it honours it, treating the value as a time window in which it fetches one page[^bing]. Treating it as a minimum gap between requests is a safe reading.

### JavaScript rendering

Some pages are empty shells until scripts run. Rendering them in a headless browser costs far more CPU, memory and time than parsing HTML, so keep it in its own queue and worker pool where it cannot stall the main pipeline.

Google separates the stages the same way, but queues every page with a `200` status for rendering unless told not to index it[^google-js]. A crawler on a budget has to be choosier: route a page to the renderer when the HTML is little more than a `<noscript>` fallback, has a low text-to-markup ratio, carries the markers of a single-page-app framework, or the host is on an opt-in list.

```mermaid
flowchart TB
    HTML[Fetched HTML] --> Triage{"Needs JavaScript?<br/>noscript only, little text,<br/>SPA markers, opt-in"}
    Triage -->|no| Parser[Parser]
    Triage -->|yes| Q[("render-jobs topic<br/>keyed by host, bounded")]
    Q --> Gate[Concurrency cap and<br/>per-host render budget]
    Gate --> Pool["Headless Chromium pool<br/>scales on queue depth"]
    Pool --> Limits["Per render: ~30 s timeout,<br/>trackers blocked,<br/>browser recycled"]
    Limits --> DOM[Post-load DOM snapshot]
    DOM --> Parser
```

*The renderer is its own fault domain: its own queue, its own autoscaling group (a good fit for spot instances) and its own limits. If it falls over, plain HTML keeps flowing.*

Restart a browser after a set number of renders to contain leaks, block requests you do not need (ads, third-party trackers, fonts), and remember that a renderer fetches subresources: those requests must obey the same robots.txt rules and per-host budget as everything else.

## Parsing and deduplication

### One URL, end to end

```mermaid
sequenceDiagram
    participant O as Owner node
    participant W as Fetch worker
    participant H as Web server
    participant P as Parser
    participant N as SimHash index
    participant S as Storage
    participant L as URL topic

    O->>O: pick a ready host, check robots.txt
    alt disallowed
        O->>S: mark blocked
    else allowed
        O->>W: lease URL and IP
        W->>H: conditional GET
        H-->>W: response
        alt 2xx
            W->>P: body
            P->>N: check and add fingerprint
            alt new content
                P->>S: append WARC record, save metadata
                P->>L: publish links, keyed by host
            else near-duplicate
                P->>S: save reference only
            end
        else 304
            W->>S: record unchanged
        else 3xx
            W->>L: publish redirect target
        else 4xx or 5xx
            W->>S: record failure
        end
        W->>O: report status and fetch time
        O->>O: set the host's next allowed time
    end
    L-->>O: links for hosts this node owns
    O->>S: save unseen URLs as queued, then commit offset
```

Make "check and add" on the fingerprint index a single operation, or two parsers holding twin pages will both call theirs new. And keep page bodies out of Kafka: hand them to the parser directly, or pass an object key.

The same flow as a pipeline shows where each of the two dedup layers sits:

```mermaid
flowchart TB
    Pop[URL from frontier] --> Robots{Allowed by<br/>robots.txt?}
    Robots -->|no| Blocked[Record as blocked]
    Robots -->|yes| Get[HTTP GET]
    Get -->|3xx| Norm
    Get -->|304, 4xx, 5xx| Record[Record and reschedule]
    Get -->|2xx| Parse[Parse, rendering if needed]
    Parse --> Sim{Near-duplicate<br/>content?}
    Sim -->|yes| Ref[Store a reference only]
    Sim -->|no| Store[(Archive body and fingerprint)]
    Sim -->|no| Norm[Normalise links]
    Norm --> Log[(URL topic)]
    Log --> Seen{Owner: seen before?}
    Seen -->|no| Add[Save as queued, add to frontier]
```

Links from a near-duplicate page are dropped, as Manku and colleagues suggest: they probably lead to more near-duplicates[^simhash].

### Parsing

Use a real HTML parser (jsoup, lxml, parse5). Take `<a href>` and `<link href>` as links to follow, record `<script src>` and `<img src>`, keep the title, meta description, language, canonical URL, `Content-Type`, charset and `Last-Modified`, and respect `noindex` and `nofollow` from `<meta name="robots">` or the `X-Robots-Tag` header. Resolve relative links against the document's base URL.

### URL normalisation

Many strings name the same resource. RFC 3986 §6 defines the safe equivalences[^rfc3986]: lowercase the scheme and host, drop the default port, resolve `.` and `..` segments, decode percent-escapes of unreserved characters and uppercase the rest.

Crawlers usually go further, and every extra rule can merge two pages that are really different:

- Drop the `#fragment` (it is never sent to the server).
- Sort query parameters and strip known tracking or session parameters.
- Treat `/dir`, `/dir/` and `/dir/index.html` as one.
- Do **not** merge `www.` with the bare domain by default; they can serve different sites.

Use the normalised form as the dedup key and fetch the URL as it was found, so an over-eager rule cannot turn a working link into a `404`.

```typescript title="normalize-url.ts"
const UNRESERVED = /^[A-Za-z0-9._~-]$/

// RFC 3986 §6.2.2: decode escapes of unreserved characters, upper-case the rest.
const normalizeEscapes = (s: string) =>
  s.replace(/%[0-9a-f]{2}/gi, (esc) => {
    const c = String.fromCharCode(parseInt(esc.slice(1), 16))
    return UNRESERVED.test(c) ? c : esc.toUpperCase()
  })

// Lossy rules, so each one can be switched off per corpus or per site.
const DEFAULTS = { stripIndexFiles: true, stripTrailingSlash: true, sortQuery: true, stripWWW: false }

function normalizeURL(raw: string, base?: string, options = DEFAULTS): string {
  // The URL parser lower-cases scheme and host, drops default ports and resolves dot segments.
  const url = new URL(raw, base)

  // Everything below is crawler policy, not RFC equivalence.
  url.hash = ""
  let path = normalizeEscapes(url.pathname)
  if (options.stripIndexFiles) path = path.replace(/\/(index|default)\.(html?|php|aspx?)$/i, "/")
  // After index removal, so /a/ and /a/index.html agree.
  if (options.stripTrailingSlash) path = path.replace(/(?!^)\/+$/, "")
  url.pathname = path
  if (options.stripWWW) url.hostname = url.hostname.replace(/^www\./, "")

  // Sort by key only (stable), so repeated keys keep their order. No re-encoding.
  const key = (pair: string) => pair.split("=")[0]
  const pairs = normalizeEscapes(url.search.slice(1)).split("&").filter(Boolean)
  if (options.sortQuery) pairs.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0))
  url.search = pairs.join("&")
  return url.href
}
```

The lossy rules are options because the right set depends on the site. Note what the function does not do: decode the whole path with `decodeURIComponent`. That turns `%2F` into a path separator and throws on byte sequences that are not UTF-8.

### Seen-URL test: Bloom filter

For `n` items and false-positive rate `p`, the optimal number of bits `m` and hash functions `k` are[^bloom]:

$$
m = -\frac{n \ln p}{(\ln 2)^2}, \qquad k = \frac{m}{n} \ln 2
$$

For a billion URLs at `p = 0.01`, `m ≈ 9.6 × 10⁹` bits (1.2 GB) and `k ≈ 7`. Two hash functions are enough to derive all `k` positions, as `g_i(x) = (h1(x) + i·h2(x)) mod m` (Kirsch–Mitzenmacher)[^bloom].

```typescript title="bloom-filter.ts"
import { createHash } from "node:crypto"

class BloomFilter {
  private bits: Uint8Array
  private m: number
  private k: number

  constructor(expected: number, fpRate = 0.01) {
    this.m = Math.ceil((-expected * Math.log(fpRate)) / Math.LN2 ** 2)
    this.k = Math.round((this.m / expected) * Math.LN2)
    this.bits = new Uint8Array(Math.ceil(this.m / 8))
  }

  // Kirsch–Mitzenmacher: k positions from two hashes. They are 48-bit because
  // m for a billion URLs is ~9.6e9, beyond what a 32-bit hash can address.
  private positions(item: string): number[] {
    const d = createHash("md5").update(item).digest()
    const h1 = d.readUIntLE(0, 6), h2 = d.readUIntLE(6, 6)
    return Array.from({ length: this.k }, (_, i) => (h1 + i * h2) % this.m)
  }

  add(item: string): void {
    for (const p of this.positions(item)) this.bits[Math.floor(p / 8)] |= 1 << (p % 8)
  }

  mightContain(item: string): boolean {
    return this.positions(item).every((p) => (this.bits[Math.floor(p / 8)] & (1 << (p % 8))) !== 0)
  }
}
```

The direction of the error matters. "Not present" is certain, so a new URL is accepted without a database lookup. "Maybe present" is what you get for every repeat, and most extracted links are repeats. So either:

- **confirm positives** against the URL store, with an in-memory LRU cache of popular URLs in front so the database survives it (Mercator leaned on exactly such a cache[^src173]), or
- **trust the filter** and accept that about 1% of genuinely new URLs are silently never crawled.

Both are legitimate. Pick one on purpose. And because each node only sees its own hosts, each node needs a filter only for those.

The cache does more work than it looks. BUbiNG reports that an approximate LRU cache of 128-bit URL fingerprints discards more than 90% of discovered URLs before they reach the exact structure[^bubing].

That exact structure need not be a Bloom filter. Mercator and BUbiNG use a disk-based _sieve_: hashes of new arrivals collect in memory, and when the buffer fills they are sorted and merged against the sorted file of known hashes, using only sequential I/O[^bubing]. It needs no guess about how many URLs will be discovered, at the cost of releasing new URLs in batches.

### Near-duplicate content: SimHash

Exact copies are caught by a checksum. Pages that differ only in an ad, a timestamp or a visit counter need a fingerprint where similar input gives similar bits. Charikar's SimHash does that, and Manku, Jain and Das Sarma applied it to web pages at Google[^simhash]. On a repository of 8 billion pages they found 64-bit fingerprints with a threshold of 3 differing bits reasonable, with precision and recall both near 0.75.

Read that last number twice: it is a useful filter, not a proof of duplication. The threshold also depends on how features are extracted and weighted, so measure on your own corpus before adopting it.

The hard part is lookup. "Find any fingerprint within 3 bits of this one" cannot use an ordinary index on the column. The trick is the pigeonhole principle: split 64 bits into four 16-bit blocks, and two fingerprints that differ in at most 3 bits must agree on at least one whole block.

```typescript title="simhash.ts"
import { createHash } from "node:crypto"

// Unicode-aware, and segments scripts that do not use spaces (Chinese, Japanese, Thai).
const segmenter = new Intl.Segmenter(undefined, { granularity: "word" })

function simhash(text: string): bigint | null {
  const words = Array.from(segmenter.segment(text.toLowerCase()))
    .filter((s) => s.isWordLike)
    .map((s) => s.segment)
  if (words.length < 3) return null   // too little text to compare

  const weight = new Array<number>(64).fill(0)
  for (let i = 0; i + 3 <= words.length; i++) {
    const shingle = words.slice(i, i + 3).join(" ")
    const hash = createHash("sha256").update(shingle).digest().readBigUInt64BE()
    for (let bit = 0; bit < 64; bit++) weight[bit] += (hash >> BigInt(bit)) & 1n ? 1 : -1
  }
  return weight.reduce((fp, w, bit) => (w > 0 ? fp | (1n << BigInt(bit)) : fp), 0n)
}

function hamming(a: bigint, b: bigint): number {
  let x = a ^ b, n = 0
  for (; x > 0n; x &= x - 1n) n++
  return n
}

/** Four 16-bit blocks: if two fingerprints differ in ≤ 3 bits, at least one block is identical. */
class SimHashIndex {
  private blocks = Array.from({ length: 4 }, () => new Map<bigint, bigint[]>())
  private key = (fp: bigint, i: number) => (fp >> BigInt(16 * i)) & 0xffffn

  add(fp: bigint): void {
    this.blocks.forEach((table, i) => {
      const k = this.key(fp, i)
      if (!table.has(k)) table.set(k, [])
      table.get(k)!.push(fp)
    })
  }

  hasNearDuplicate(fp: bigint): boolean {
    return this.blocks.some((table, i) => table.get(this.key(fp, i))?.some((other) => hamming(fp, other) <= 3))
  }
}
```

With a billion fingerprints, each block lookup returns about 15,000 candidates (10⁹ / 2¹⁶). The paper's answer is more tables with longer keys, each holding a differently permuted, sorted copy of the fingerprints: with 16 tables and 28-bit keys, a billion entries yield about 4 candidates per probe. You trade memory for comparisons[^simhash].

Each probe is a binary search for the matching prefix, or an interpolation search since fingerprints are close to uniformly distributed, followed by a Hamming check of the candidates. The authors also compress the sorted tables, storing mostly the difference between neighbours, to about half their size[^simhash]. If you want set similarity (the overlap of two shingle sets) rather than bit distance, MinHash with banding is the usual alternative.

Unlike URL dedup, this check is **not** local to a node. Copies of a page often live on different hosts, so the fingerprint index has to be shared and sharded on its own, and two nodes fetching twins at the same moment may both keep them.

### Spider traps

Calendars that run to the year 9999, session IDs minted on every request and relative links that nest a path inside itself can all produce unlimited unique URLs. Dedup does not help, since each one really is new. Heuristics do:

```typescript title="spider-trap.ts"
const DEFAULT_LIMITS = { urlLength: 2000, depth: 15, repeats: 3, futureYears: 2 }

const SESSION_ID = [
  /[?&;](session_?id|sid|phpsessid|jsessionid|aspsessionid)=/i,
  /[?&][a-z]+=[a-f0-9]{32,}/i,   // an unnamed token that looks like a hash
]

/** Returns why a URL looks like part of a trap, or null. */
function trapReason(raw: string, limits = DEFAULT_LIMITS, now = new Date()): string | null {
  const url = new URL(raw)
  if (raw.length > limits.urlLength) return "url too long"

  const segs = url.pathname.split("/").filter(Boolean)
  if (segs.length > limits.depth) return "path too deep"

  // A block of `len` segments repeated back to back, anywhere: /x/a/b/a/b/a/b
  for (let len = 1; len * limits.repeats <= segs.length; len++) {
    let run = 0
    for (let i = len; i < segs.length; i++) {
      run = segs[i] === segs[i - len] ? run + 1 : 0
      if (run >= len * (limits.repeats - 1)) return "repeating path"
    }
  }

  const year = url.pathname.match(/\/(\d{4})\/\d{1,2}(\/|$)/)?.[1]
  if (year && Number(year) > now.getFullYear() + limits.futureYears) return "far-future calendar page"

  if (SESSION_ID.some((re) => re.test(url.pathname + url.search))) return "session id in url"
  return null
}
```

These catch the obvious cases and will occasionally flag innocent URLs. The dependable backstop is a **budget per host**: limit how many new URLs it may add per hour and how many pages it may hold in total, and raise the limit for hosts that keep producing distinct content. One way to set the cap is a high percentile, say the 99th, of page counts on comparable hosts.

### Sitemaps

Sites can list their URLs in sitemaps, referenced by `Sitemap:` lines in robots.txt. A sitemap file holds at most 50,000 URLs and 50 MB uncompressed, and larger sites use an index file listing up to 50,000 sitemaps[^sitemaps]. Give sitemap URLs a priority boost, since they are the site's own list of what matters, but treat the list and `lastmod` as hints, not as truth.

### Link graph

Every parsed page yields edges from source to target. They feed the PageRank and host-quality signals used by the prioritiser. At 50 links a page that is 50 billion edges a month, so append them as files next to the page archive and rank in batch jobs. A graph database is comfortable only for much smaller crawls.

## Storage and data model

### Store selection

| Data | Store | Why |
| :--- | :--- | :--- |
| Discovered URLs in transit | Kafka | Durable, partitioned, replayable |
| URL metadata and state | PostgreSQL, sharded by host hash | Indexed queries, transactions |
| Seen-URL filter | In-process (or Redis `BF.*`) | Small and hot |
| robots.txt cache | Redis in front of PostgreSQL, keyed by origin | Fast lookups with expiry, plus a durable last good copy |
| Page bodies | Object storage | Cheap and durable |
| SimHash tables | In-memory block tables, rebuilt from PostgreSQL | Needs block lookups, not equality |
| Link graph | Edge files in object storage | Read in bulk by ranking jobs |
| Crawl metrics | Prometheus, InfluxDB or TimescaleDB | Time series |

### URL metadata

```sql title="urls.sql"
CREATE TABLE urls (
    url_hash          BYTEA PRIMARY KEY,   -- SHA-256 of normalized_url
    url               TEXT NOT NULL,       -- as discovered; this is what gets fetched
    normalized_url    TEXT NOT NULL,       -- the dedup key in readable form
    host              TEXT NOT NULL,
    host_hash         INT NOT NULL,        -- shard key
    depth             SMALLINT NOT NULL DEFAULT 0,
    source_url_hash   BYTEA,               -- no foreign key: the source may be on another shard
    discovered_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    priority          REAL NOT NULL DEFAULT 0.5,
    state             TEXT NOT NULL DEFAULT 'queued',  -- queued | completed | failed | blocked
    last_fetched_at   TIMESTAMPTZ,
    next_fetch_at     TIMESTAMPTZ,
    fetch_count       INT NOT NULL DEFAULT 0,
    last_status_code  SMALLINT,
    last_content_hash BYTEA,               -- did the page change since last time?
    last_simhash      BIGINT,
    content_length    INT,
    content_type      TEXT
);

CREATE INDEX urls_host ON urls (host_hash, host);
CREATE INDEX urls_queued ON urls (host_hash, host) WHERE state = 'queued';
CREATE INDEX urls_refetch ON urls (next_fetch_at) WHERE state = 'completed';
```

A fixed 32-byte hash keeps the key and its index small however long the URL is. `last_content_hash` is what recrawl scheduling compares against.

### robots.txt cache

```sql title="robots_cache.sql"
CREATE TABLE robots_cache (
    origin            TEXT PRIMARY KEY,    -- scheme://host:port
    fetched_at        TIMESTAMPTZ NOT NULL,
    expires_at        TIMESTAMPTZ NOT NULL,-- normally no later than fetched_at + 24 h
    status_code       SMALLINT,            -- NULL after a network error
    content           TEXT,                -- last good copy, capped at 500 KiB
    parsed_rules      JSONB,
    crawl_delay       REAL,                -- non-standard, advisory
    sitemaps          TEXT[],
    unreachable_since TIMESTAMPTZ,         -- drives the long-outage rule
    error_message     TEXT
);

CREATE INDEX robots_expires ON robots_cache (expires_at);
```

The parsed rules and `expires_at` go to Redis for the hot path. The row keeps the raw file, so rules can be re-parsed after a parser fix, answers "what did robots.txt say?", and remembers how long an origin has been unreachable.

### Page content

Do not write one object per page. A billion uploads to S3 Standard-IA cost about $10,000 in request fees alone, and that class bills small objects as at least 128 KB[^s3-pricing]. Do what web archives do: append many responses into large files in the [WARC format](https://iipc.github.io/warc-specifications/) (Common Crawl's files average roughly 1 GB compressed) and record where each page landed.

```sql title="page_content.sql"
CREATE TABLE page_content (
    url_hash         BYTEA NOT NULL,
    fetched_at       TIMESTAMPTZ NOT NULL,
    warc_key         TEXT NOT NULL,        -- object key of the WARC file
    warc_offset      BIGINT NOT NULL,      -- byte range of this record
    warc_length      INT NOT NULL,
    content_length   INT NOT NULL,         -- uncompressed body
    content_type     TEXT,
    charset          TEXT,
    title            TEXT,
    meta_description TEXT,
    canonical_url    TEXT,
    language         TEXT,
    http_date        TIMESTAMPTZ,
    last_modified    TIMESTAMPTZ,          -- sent back as If-Modified-Since
    etag             TEXT,                 -- sent back as If-None-Match
    content_hash     BYTEA NOT NULL,       -- exact-duplicate check
    simhash          BIGINT,               -- same 64 bits, read as signed
    PRIMARY KEY (url_hash, fetched_at)
) PARTITION BY RANGE (fetched_at);

CREATE INDEX page_content_hash ON page_content (content_hash);
```

### Partitioning

- **URL store**: shard by `host_hash`, computed to match the Kafka partition, so each crawler's hot rows sit on one shard.
- **URL topic**: 256 partitions keyed by hostname, enough for 256 active crawlers without repartitioning.
- **Page metadata**: monthly range partitions on `fetched_at`. Detaching or dropping a month avoids a bulk `DELETE` and the vacuum work that follows it. Move old WARC files to a colder class such as S3 Glacier Instant Retrieval, which has a 90-day minimum storage duration[^s3-pricing].

## Operations

### What to watch

| Signal | What it tells you |
| :--- | :--- |
| `urls_per_second{state=fetched\|failed\|duplicate\|blocked}` | The headline |
| `frontier_depth{queue=front\|back}` and idle fetcher share | Scheduler stall: work is waiting but nothing is eligible |
| `host_concurrency{host}` | Proves politeness: it should never exceed 1 |
| `429` and `503` responses per host | The earliest sign that you are being rude |
| Near-duplicate share of new pages, per host | A good trap detector |
| `bloom_false_positive_observed_rate` and fill ratio | The filter is filling up. The observed rate is measurable only if you confirm positives |
| `render_queue_depth`, `render_p95_latency_ms` | Rendering is falling behind |
| `robots_cache_age_p95_seconds` | Should stay under 24 h, outages aside |

A small internal tool that answers "when did we last fetch this URL, and what did robots.txt say?" pays for itself the first time a site owner complains.

### Failure modes

| Failure | Detection | Response |
| :--- | :--- | :--- |
| Crawler node dies | Consumer group heartbeat | Rebalance; new owner reloads queued URLs and rebuilds its filter |
| Fetch worker dies or hangs | Lease expiry | Requeue at the head of the host's queue, rest the host, give up after three attempts |
| Kafka broker dies | Broker and producer metrics | Leader election; idempotent producer retries |
| Bloom filter overfull | Fill ratio above design point | Build a larger one from the URL store, then swap |
| One host dominates the frontier | Per-host queued count | Apply the host budget; never raise its request rate to drain it |
| robots.txt unreachable | Status by origin | Stop fetching that origin, as above |
| Render queue grows without limit | Queue depth slope | Skip rendering for low-priority URLs |

## Infrastructure

### Component requirements

| Component | Requirement | Options |
| :--- | :--- | :--- |
| Log | Durable, partitioned, high throughput | Kafka, Apache Pulsar, Redpanda |
| URL store | High write rate, range queries | PostgreSQL, CockroachDB, Cassandra |
| Seen-URL filter | Fast membership test | In-process per node, Redis Bloom |
| Content store | Cheap, durable, object semantics | S3, Ceph, SeaweedFS |
| Configuration and leader election | Small, strongly consistent | etcd, Consul (Kafka 4.0 manages its own metadata with no ZooKeeper[^kafka4]) |
| DNS | Low-latency recursive resolver | Unbound, PowerDNS Recursor, Knot Resolver |
| Metrics | High-cardinality time series | Prometheus, InfluxDB, TimescaleDB |

MinIO, long the default self-hosted object store, archived its open-source repository in April 2026[^minio].

### AWS reference deployment

```mermaid
flowchart TB
    MSK[(Amazon MSK<br/>URL and render topics)]
    subgraph VPC[Auto Scaling groups]
        Crawl[Crawler nodes]
        Parse[Parser nodes]
        Render[Renderers on spot]
    end
    RDS[(RDS PostgreSQL)]
    Redis[(ElastiCache Redis)]
    S3[(S3 page archive)]
    Mon[CloudWatch and Grafana]
    MSK <--> Crawl
    MSK <--> Parse
    MSK <--> Render
    Crawl <--> Parse
    Crawl --> RDS
    Crawl --> Redis
    Parse --> RDS
    Parse --> S3
    Crawl --> Mon
```

Crawler nodes are the stateful group: every scale-out or scale-in triggers a rebalance and a state reload, so change their number rarely. Parsers and renderers hold nothing and can follow load closely.

### Cost at a billion pages a month

On-demand list prices in AWS us-east-1, 730 hours a month[^aws-prices]. The fleet sizes are assumptions for illustration, not a load-tested bill of materials.

| Resource | Assumed size | Monthly |
| :--- | :--- | ---: |
| Crawler nodes | 15 × c6i.2xlarge (8 vCPU, 16 GiB) at $0.34/h, group of 5–50 | $3,720 |
| Kafka (MSK) brokers | 6 × kafka.m5.2xlarge at $0.84/h | $3,680 |
| Renderers | 5 × c6i.4xlarge (16 vCPU, 32 GiB) at $0.68/h | $2,480 |
| URL database | RDS PostgreSQL db.r6g.2xlarge Multi-AZ, 2 TB gp3 | $1,770 |
| Parsers | 10 × c6i.xlarge (4 vCPU, 8 GiB) at $0.17/h, group of 2–20 | $1,240 |
| Redis | 4 × ElastiCache cache.r6g.xlarge at $0.411/h | $1,200 |
| Page archive | 50 TB in S3 Standard-IA | $625 |
| Data transfer out | About 1 TB of requests | $80 |
| **Total** | | **≈ $14,800** |

That is about **$15 per million pages**, half of it compute. Broker storage, logs, metrics and cross-zone traffic are extra. The archive line grows every month you keep old crawls.

Kafka and Redis are generously sized here. At an assumed 50 links per page and 200 bytes per message, average URL traffic is only about 4 MB/s, so load-test before paying for six large brokers. Spot capacity suits the stateless renderers and parsers, and commitment discounts apply to the rest.

> [!WARNING]
> Downloading is free on AWS; data coming in from the internet is not billed. Downloading **through a NAT gateway** is billed, at $0.045 per GB processed[^nat]. About 45 TB of compressed responses a month adds roughly $2,000. Give fetchers public addresses, or budget for it.

## Practical takeaways

- **Partition by host early.** Politeness and URL dedup become local decisions. Content dedup does not, so design it as a shared service.
- **Let the server set your pace.** A delay proportional to response time backs off from struggling hosts without any configuration.
- **Know which way your Bloom filter errs.** Either pay for confirming positives or accept losing a small share of new URLs.
- **Fence off rendering.** A headless browser pool with no cap will eat the budget.
- **Treat robots.txt failures as "no".** A `404` opens the site; a `500` closes it.
- **Budget every host.** No list of trap patterns is ever complete.

## References

- [RFC 9309: Robots Exclusion Protocol](https://www.rfc-editor.org/rfc/rfc9309.html)
- [RFC 3986: URI Generic Syntax, §6](https://www.rfc-editor.org/rfc/rfc3986.html#section-6)
- [High-Performance Web Crawling, Najork and Heydon (2001)](https://www.cs.cornell.edu/courses/cs685/2002fa/mercator.pdf)
- [UbiCrawler, Boldi et al. (2004)](https://doi.org/10.1002/spe.587)
- [BUbiNG: Massive Crawling for the Masses, Boldi et al.](https://arxiv.org/abs/1601.06919)
- [Detecting Near-Duplicates for Web Crawling, Manku et al. (2007)](https://research.google/pubs/detecting-near-duplicates-for-web-crawling/)

[^mercator]: Heydon and Najork, [Mercator: A scalable, extensible Web crawler](https://doi.org/10.1023/A:1019213109274), _World Wide Web_ 2, 1999.
[^src173]: Najork and Heydon, [High-Performance Web Crawling](https://www.cs.cornell.edu/courses/cs685/2002fa/mercator.pdf), Compaq SRC Research Report 173, 2001. The source for the frontier design, the 3× and 10× figures, and the DNS and dedup measurements.
[^ubicrawler]: Boldi, Codenotti, Santini and Vigna, [UbiCrawler: a scalable fully distributed Web crawler](https://doi.org/10.1002/spe.587), _Software: Practice and Experience_ 34(8), 2004.
[^bubing]: Boldi, Marino, Santini and Vigna, [BUbiNG: Massive Crawling for the Masses](https://arxiv.org/abs/1601.06919).
[^simhash]: Manku, Jain and Das Sarma, [Detecting Near-Duplicates for Web Crawling](https://research.google/pubs/detecting-near-duplicates-for-web-crawling/), WWW 2007.
[^bloom]: [Bloom filter](https://en.wikipedia.org/wiki/Bloom_filter), Wikipedia.
[^rfc9309]: [RFC 9309: Robots Exclusion Protocol](https://www.rfc-editor.org/rfc/rfc9309.html).
[^rfc3986]: [RFC 3986, §6 Normalization and Comparison](https://www.rfc-editor.org/rfc/rfc3986.html#section-6).
[^rfc9110]: [RFC 9110: HTTP Semantics, conditional requests](https://www.rfc-editor.org/rfc/rfc9110.html#name-conditional-requests).
[^kafka-partitions]: Apache Kafka, [Basic Kafka operations: modifying topics](https://kafka.apache.org/42/operations/basic-kafka-operations/).
[^librdkafka]: librdkafka, [configuration properties](https://github.com/confluentinc/librdkafka/blob/master/CONFIGURATION.md), `partitioner`.
[^kafka4]: Apache Kafka, [4.0.0 release announcement](https://kafka.apache.org/blog/2025/03/18/apache-kafka-4.0.0-release-announcement/).
[^minio]: [minio/minio on GitHub](https://github.com/minio/minio), archived by its owner on 25 April 2026.
[^google-robots]: Google, [How Google interprets the robots.txt specification](https://developers.google.com/crawling/docs/robots-txt/robots-txt-spec).
[^yandex]: Yandex Webmaster help, [The Crawl-delay directive](https://yandex.com/support/webmaster/en/robot-workings/crawl-delay).
[^bing]: Bing Webmaster blog, [To crawl or not to crawl, that is BingBot's question](https://blogs.bing.com/webmaster/2012/5/To-crawl-or-not-to-crawl,-that-is-BingBot-s-questi/), 2012.
[^google-js]: Google Search Central, [Understand JavaScript SEO basics](https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics).
[^sitemaps]: [Sitemaps protocol](https://www.sitemaps.org/protocol.html).
[^google-index]: Cyrus Shepard, [Google's Index Size Revealed: 400 Billion Docs](https://zyppy.com/seo/google-index-size/), Zyppy, quoting Pandu Nayak's trial testimony.
[^cc-feb]: Common Crawl, [February 2026 crawl announcement](https://commoncrawl.org/blog/february-2026-crawl-archive-now-available).
[^cc-sep]: Common Crawl, [September 2026 crawl announcement](https://commoncrawl.org/blog/september-2026-crawl-archive-now-available).
[^cc-oct]: Common Crawl, [October 2026 crawl announcement](https://commoncrawl.org/blog/october-2026-crawl-archive-now-available).
[^cc-nov]: Common Crawl, [November 2026 crawl announcement](https://commoncrawl.org/blog/november-2026-crawl-archive-now-available).
[^cc-dec]: Common Crawl, [December 2026 crawl announcement](https://commoncrawl.org/blog/december-2026-crawl-archive-now-available).
[^s3-pricing]: [Amazon S3 pricing](https://aws.amazon.com/s3/pricing/).
[^aws-prices]: AWS pricing pages for [EC2](https://aws.amazon.com/ec2/pricing/on-demand/), [MSK](https://aws.amazon.com/msk/pricing/), [RDS for PostgreSQL](https://aws.amazon.com/rds/postgresql/pricing/), [ElastiCache](https://aws.amazon.com/elasticache/pricing/) (Redis OSS rate) and [S3](https://aws.amazon.com/s3/pricing/).
[^nat]: [Amazon VPC pricing](https://aws.amazon.com/vpc/pricing/), NAT gateway.
