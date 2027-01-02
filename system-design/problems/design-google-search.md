---
title: Design Google Search
description: "Web-scale search engine design — crawling hundreds of billions of pages with priority + politeness, building inverted indexes incrementally on Bigtable via Caffeine/Percolator, ranking with PageRank + BERT + RankBrain, and serving sub-second queries through document-partitioned shards"
date: 2026-09-15
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", "distributed-systems", "information-retrieval", architecture]
---
# Design Google Search

Web search is four loosely coupled systems pretending to be one: a **crawler** that pulls the changing web into local storage, an **indexer** that turns documents into queryable posting lists, a **ranker** that scores documents per query against hundreds of signals, and a **serving** layer that fans the query out across thousands of shards and merges the results inside a sub-second budget. This design walks each pillar at the level a senior engineer needs to recognise the trade-offs in a real system: how Google moved from batched MapReduce indexing to incremental indexing on Percolator, why the index is partitioned by document and not by term, how tail latency is mitigated, and where you can credibly substitute commodity components when you build your own.

```mermaid
%% Diagram: Google Search architecture overview
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    USERS["Users<br/>Web / Mobile / API"]

    subgraph QP["Query processing"]
        SPELL["Spell"]
        INTENT["Intent"]
        EXPAND["Expansion"]
    end

    subgraph Serving["Serving"]
        ROUTER["Query router"]
        CACHE[(Query cache)]
        SHARDS[(Index shards<br/>doc-partitioned)]
        AGG["Aggregator"]
        RERANK["Re-rank<br/>(learned models)"]
    end

    subgraph Crawl["Crawl + index"]
        FRONTIER["Frontier"]
        CRAWLER["Crawler"]
        PARSER["Parser"]
        CAFFEINE["Caffeine<br/>(Percolator)"]
    end

    BIGTABLE[(Bigtable)]
    COLOSSUS[(Colossus)]

    USERS --> SPELL --> INTENT --> EXPAND --> ROUTER
    ROUTER --> CACHE
    ROUTER --> SHARDS
    SHARDS --> AGG --> RERANK --> USERS

    FRONTIER --> CRAWLER --> PARSER --> BIGTABLE
    BIGTABLE --> CAFFEINE --> SHARDS
    BIGTABLE --> COLOSSUS
```

*Architecture overview: queries pass through spell correction, intent classification and expansion, fan out across document-partitioned shards, and the merged results are re-ranked by learned models.*

## Mental model

Pin five concepts in this order — the rest of the article folds onto them:

1. **Inverted index.** A map from term → ordered posting list of documents containing that term. Almost every retrieval question reduces to "how do I store, partition, compress, and intersect posting lists at scale?"
2. **Document-partitioned sharding.** The index is split by document, not by term: each shard holds a complete inverted index for its slice of the corpus. Every query fans out to every shard ([why this beats term-partitioning at web scale](#index-sharding--document-vs-term)).
3. **Caffeine + Percolator.** Indexing is incremental, not batch: a crawl writes a row to Bigtable, [Percolator](https://research.google/pubs/large-scale-incremental-processing-using-distributed-transactions-and-notifications/) observers fire, and the affected derived state (links, duplicate clusters) is updated and exported to serving. A routine crawl never triggers a rebuild of the repository.
4. **Ranking is a stack, not a function.** Cheap signals (PageRank, BM25, freshness) cut the candidate set; expensive learned models ([BERT](https://blog.google/products-and-platforms/products/search/search-language-understanding-bert/), RankBrain) re-rank the survivors. Cost grows with quality; budget is enforced top-down.
5. **Tail latency is the budget.** With thousands of shards per query, the slowest shard sets the wall-clock time. The serving layer is engineered around [hedged and tied requests](https://research.google/pubs/the-tail-at-scale/), early termination, and partial results — not around making any single shard fast.

| Pillar | Scale anchor | Dominant trade-off |
| --- | --- | --- |
| Crawl | Tens of billions of fetches per day (assumed); politeness-bound per origin | Freshness vs. coverage |
| Index | Hundreds of billions of pages, > 100 PB of index data[^how-search-works] | Storage cost vs. query speed (compression depth) |
| Rank | Hundreds of signals per query[^ranking-howsearchworks] | Latency vs. ranking quality (model complexity) |
| Serve | 5+ trillion queries/year ≈ ~14 billion/day (March 2025)[^pichai-5t] | Completeness vs. p99 latency (fan-out tail) |

The freshness target in this design: an important new page is searchable within minutes through a fresh tier, and typical pages reach the main index within hours.

## Requirements

### Functional

| Feature | Scope | Notes |
| --- | --- | --- |
| Web search | Core | Ranked results for a free-text query |
| Autocomplete | Core | Suggest queries while typing (separate index) |
| Spell correction | Core | Fix typos and offer "Did you mean" alternatives |
| Image search | Extended | Visual + textual signals |
| News search | Extended | Freshness-dominated ranking |
| Local search | Extended | Geographic re-ranking |
| Knowledge panels | Extended | Direct answers from the knowledge graph |
| Personalization | Core | Locale, language, prior history (within consent boundaries) |
| Safe search | Core | Filter explicit content |
| Pagination | Core | Navigate multiple pages of results |

### Non-functional

| Requirement | Target | Rationale |
| --- | --- | --- |
| Query latency | p50 ≈ 200 ms, p99 ≤ 500 ms | Slow pages bleed engagement and revenue; Google's *Milliseconds Make Millions* found measurable funnel + revenue impact from a 0.1 s site speed delta[^msmm] |
| Autocomplete latency | p99 < 100 ms | Must feel instantaneous between keystrokes |
| Availability | ≥ 99.99 % at the edge | Revenue-critical; billions of queries/day |
| Index freshness | Minutes for QDF news / hours for typical pages | Caffeine + a separate fresh-tier index |
| Index coverage | Hundreds of billions of pages[^how-search-works] | Comprehensive web coverage |
| Crawl politeness | Honor robots.txt ([RFC 9309](https://datatracker.ietf.org/doc/html/rfc9309)) and adaptive rate limiting | Avoid overloading origin servers; standardised since Sep 2022 |
| Result relevance | High precision in top 10 | Users rarely scroll past the first page |

### Scale estimation

Anchored to the most recent Google statement on volume — *"more than 5 trillion searches on Google annually"*, [published by Google in March 2025][pichai-5t-link][^pichai-5t]:

```text
Annual queries:  > 5 × 10^12
Daily queries:   ~14 × 10^9
QPS (avg):       ~160 K
QPS (peak):      ~3× avg → ~500 K (depending on time-zone overlap and event spikes)
Autocomplete:    ~10× search QPS (one request per keystroke after the first)
```

```text
Indexed pages:    hundreds of billions     [Google "How Search Works"]
Index data size:  > 100,000,000 GB ≈ > 100 PB
Per-page storage: ~100 KB compressed HTML
Per-page index:   ~10–20% of raw → single-digit PB of postings per copy
                  (e.g. 400B pages × 100 KB ≈ 40 PB of pages; replicas multiply both)
```

```text
Assumed for this design (Google does not publish these):
URL discovery:   tens of billions of new URLs/day (sitemaps + outlinks)
Pages crawled:   prioritised subset; politeness-bound per origin
Bandwidth:       petabytes/day across all crawlers
```

```text
Bigtable / Colossus (orders of magnitude; only the Colossus figures are published):
  Bigtable clusters    = thousands of machines
  Colossus filesystems = single clusters scale to multiple exabytes;
                          some exceed 10 EB[^colossus]
  Index shards         = thousands per datacenter
  Replication factor   = ≥ 3 for durability + intra-DC failure tolerance
```

> [!NOTE]
> Google does not publish a current page count for the live index; the canonical number remains "hundreds of billions of webpages" in the official "How Search Works" pages[^how-search-works]. Treat the per-pillar numbers above as orders of magnitude, not promises.

## Design paths

The shape of the index dictates the rest of the system. Three reasonable shapes:

### Path A — monolithic single-datacenter index

Useful when:

- The corpus fits on one machine or a small cluster in one datacenter.
- Query volume is in the low thousands of QPS.
- Daily batch rebuilds are acceptable.

```mermaid
%% Diagram: Path A — single-datacenter monolithic index
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Datacenter["Single datacenter"]
        LB[Load balancer]
        APP[Query servers]
        INDEX[(Monolithic index)]
        CRAWLER[Crawler]
    end

    Users --> LB --> APP --> INDEX
    CRAWLER --> INDEX
```

*Path A: a single-datacenter monolithic index. Simple, but vertically bounded.*

- Single index copy, simpler consistency.
- Vertical scaling on a few large boxes.
- Batch index rebuild; downtime or a stale read window during the swap.

Trade-offs:

- Simpler architecture and easier debugging; no distributed coordination overhead; strong consistency.
- Bounded by single-datacenter capacity; no geographic redundancy; rebuild windows force staleness.

Typical examples: site search and enterprise search on a Lucene index or a single Elasticsearch / OpenSearch cluster. (Those clusters shard internally; what makes this "Path A" is that there is one of them.)

### Path B — distributed sharded index (Google's shape)

Useful when:

- The corpus is web-scale.
- A global user base demands low edge latency.
- Continuous updates rule out rebuild windows.

```mermaid
%% Diagram: Path B — geo-distributed sharded index
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Global["Global infrastructure"]
        DNS[GeoDNS]
    end

    subgraph DC1["Datacenter 1 (US)"]
        LB1[Load balancer]
        QP1[Query processors]
        subgraph Index1["Index shards"]
            S1A[(Shard 1)]
            S1B[(Shard 2)]
            S1N[(Shard N)]
        end
    end

    subgraph DC2["Datacenter 2 (EU)"]
        LB2[Load balancer]
        QP2[Query processors]
        subgraph Index2["Index shards"]
            S2A[(Shard 1)]
            S2B[(Shard 2)]
            S2N[(Shard N)]
        end
    end

    DNS --> LB1 & LB2
    LB1 --> QP1 --> S1A & S1B & S1N
    LB2 --> QP2 --> S2A & S2B & S2N
```

*Path B: document-partitioned shards, replicated across datacenters.*

- Index partitioned across thousands of machines.
- Each query fans out to all shards in parallel (this is the source of the tail-latency problem).
- Results are aggregated and re-ranked centrally.
- Shards are replicated across datacenters for redundancy and edge latency.

Trade-offs:

- Effectively unlimited horizontal scaling; geographic distribution; continuous updates; shard-level fault tolerance.
- Distributed coordination complexity; tail latency challenges (the slowest shard wins); cross-shard ranking requires a globally comparable score.

Real-world example: Google's 2003 cluster architecture paper describes an index divided into shards, each holding a subset of the documents and served by a pool of machines[^cluster].

### Path C — tiered index (hot / warm / cold)

Useful when:

- The query distribution is heavy-tailed.
- Storage cost is a meaningful constraint.
- Different latency budgets for popular vs. rare queries are acceptable.

```mermaid
%% Diagram: Path C — tiered hot/warm/cold index
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Query --> HOT
    HOT -->|too few good results| WARM
    WARM -->|still too few| COLD

    HOT[("Tier 1<br/>RAM<br/>Best and most-served documents")]
    WARM[("Tier 2<br/>SSD<br/>Mid-quality documents")]
    COLD[("Tier 3<br/>HDD<br/>Long tail")]
```

*Path C: a tiered index. Most queries are answered by the first tier and never touch the others.*

- Documents are assigned to tiers by quality and how often they are served; the textbook version splits each posting list by weight[^iir-tiers].
- A query falls through to the next tier only when the current one cannot fill the result page well.
- Hot posting lists are also cached in memory inside each tier.

Trade-offs:

- Good cost/performance ratio and graceful degradation for rare queries.
- Tier assignment is extra machinery: a wrong choice hides a good page from most queries, and a suddenly popular topic starts cold.

Real-world data point: Google moved its whole serving index into memory in 2001, which changed most of the design parameters[^dean-wsdm]. Memory-first with cheaper tiers behind it is the usual shape since.

### Path comparison

| Factor | Path A (monolithic) | Path B (sharded) | Path C (tiered) |
| --- | --- | --- | --- |
| Scale ceiling | ~Billions of docs | Effectively unlimited | Effectively unlimited |
| Query latency | Low (no fan-out) | Higher (aggregation) | Tier-dependent |
| Index freshness | Batch updates | Continuous | Continuous |
| Complexity | Low | High | Medium |
| Cost efficiency | Low at scale | Medium | High |
| Best for | Enterprise search | Web-scale | Cost-sensitive web-scale |

### What this article assumes

The rest of the article assumes **Path B with Path C optimisations**. Web-scale search needs horizontal scaling beyond a single datacenter, users expect sub-second latency regardless of location, and modern serving layers combine document-partitioned shards with tiered storage for cost efficiency.

## High-level design

### Component overview

| Component | Responsibility | Scale |
| --- | --- | --- |
| URL frontier | Prioritised queue of URLs to crawl | Billions of URLs |
| Distributed crawler | Fetch pages; honour robots.txt + politeness | 10⁵–10⁶ fetches/second |
| Content parser | Extract text, links, metadata; render JS where needed | Per crawled page |
| Deduplication | Detect duplicate / near-duplicate pages via SimHash[^simhash] | Per parsed page |
| Indexer (Caffeine) | Update inverted index incrementally on Bigtable | Continuous; per-doc updates |
| Index shards | Store and serve posting lists | Thousands of shards |
| Query processor | Spell-correct, classify intent, expand, route | 100K+ QPS |
| Ranking engine | Score and re-rank results | Hundreds of signals |
| Result aggregator | Merge per-shard top-K | Sub-100 ms aggregation |
| Cache layer | Frequent query results, hot posting lists | Multi-tier |

### Request flow

```mermaid
%% Diagram: Request flow — one query through the serving stack
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant DNS
    participant LB
    participant QP as Query
    participant C as Cache
    participant S as Shards
    participant R as Rank
    participant A as Agg

    U->>DNS: resolve host
    DNS-->>U: nearby frontend IP
    U->>LB: query
    LB->>QP: forward

    QP->>QP: spell / intent / expand

    QP->>C: lookup
    alt Cache hit
        C->>U: cached
    else Miss
        QP->>S: fan out (hedged)
        S->>A: top-K each
        A->>R: merge
        R->>R: learned re-ranking
        R->>C: store
        R->>U: results
    end
```

*Request flow for one query: cache lookup, fan-out with hedged requests, merge, re-rank, return.*

### Crawl pipeline

```mermaid
%% Diagram: Crawl pipeline — discovery → frontier → fetch → process → store
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Discovery["Discovery"]
        direction TB
        SEED[Seed URLs]
        SITEMAP[XML sitemaps]
        LINKS[Extracted links]
    end

    subgraph Frontier["URL frontier"]
        direction TB
        PRIO[Priority queue]
        DEDUP[URL dedup]
        POLITENESS[Politeness scheduler]
    end

    subgraph Fetch["Fetching"]
        direction TB
        DNS_R[DNS resolution]
        ROBOTS[robots.txt check]
        FETCH[HTTP fetch]
        RENDER[JS rendering]
    end

    subgraph Process["Processing"]
        direction TB
        PARSE[HTML parsing]
        EXTRACT[Link extraction]
        CONTENT[Content extraction]
        SIMHASH[SimHash near-dup]
    end

    subgraph Store["Storage"]
        direction TB
        BIGTABLE[(Bigtable)]
        INDEX[Indexer queue]
    end

    SEED & SITEMAP & LINKS --> PRIO
    PRIO --> DEDUP --> POLITENESS
    POLITENESS --> DNS_R --> ROBOTS --> FETCH
    FETCH --> RENDER --> PARSE
    PARSE --> EXTRACT --> PRIO
    PARSE --> CONTENT --> SIMHASH
    SIMHASH --> BIGTABLE --> INDEX
```

*Crawl pipeline: discovery → frontier → fetch → process → store. Near-dup detection happens before storage.*

## API design

### Search query

```http
GET /search?q=distributed+systems&num=10&start=0
Authorization: Bearer {api_key}
Accept-Language: en-US
X-Forwarded-For: {client_ip}
```

| Parameter | Type | Description |
| --- | --- | --- |
| `q` | string | Search query (URL-encoded) |
| `num` | int | Results per page (default 10, max 100) |
| `start` | int | Offset for pagination |
| `lr` | string | Language restriction (e.g. `lang_en`) |
| `gl` | string | Geolocation (country code) |
| `safe` | string | Safe search (`off`, `medium`, `strict`) |
| `dateRestrict` | string | Time filter (e.g. `d7`, `m1`, `y1`) |

Response (`200 OK`):

```json
{
  "query": {
    "original": "distribted systems",
    "corrected": "distributed systems",
    "expanded_terms": ["distributed computing", "distributed architecture"]
  },
  "search_info": {
    "total_results": 2340000000,
    "search_time_ms": 187,
    "spelling_correction_applied": true
  },
  "results": [
    {
      "position": 1,
      "url": "https://example.com/distributed-systems-guide",
      "title": "Distributed Systems: A Comprehensive Guide",
      "snippet": "Learn about distributed systems architecture, including consensus algorithms, replication strategies, and fault tolerance...",
      "displayed_url": "example.com › guides › distributed-systems",
      "page_info": {
        "last_crawled": "2026-03-15T10:00:00Z",
        "language": "en",
        "mobile_friendly": true
      }
    }
  ],
  "related_searches": ["distributed systems design patterns", "distributed systems vs microservices"],
  "knowledge_panel": {
    "title": "Distributed system",
    "description": "A distributed system is a system whose components are located on different networked computers...",
    "source": "Wikipedia"
  },
  "pagination": {
    "current_page": 1,
    "next_start": 10,
    "has_more": true
  }
}
```

| Code | Condition | Response |
| --- | --- | --- |
| `400 Bad Request` | Empty query, invalid parameters | `{"error": {"code": "invalid_query"}}` |
| `429 Too Many Requests` | Rate limit exceeded | `{"error": {"code": "rate_limited", "retry_after": 60}}` |
| `503 Service Unavailable` | System overload | `{"error": {"code": "overloaded"}}` |

### Autocomplete

```http
GET /complete?q=distrib&client=web
```

```json
{
  "query": "distrib",
  "suggestions": [
    { "text": "distributed systems", "score": 0.95 },
    { "text": "distributed computing", "score": 0.87 },
    { "text": "distribution center near me", "score": 0.72 },
    { "text": "distributed database", "score": 0.68 }
  ],
  "latency_ms": 8
}
```

Autocomplete must complete in well under 100 ms. Suggestions come from a separately optimised, trie-based index of popular queries — not the main document index. Each trie node stores its top few completions, computed offline, so serving a prefix is a walk plus a read.

### Crawl status (internal API)

```http
GET /internal/crawl/status?url=https://example.com/page
Authorization: Internal-Service-Key {key}
```

```json
{
  "url": "https://example.com/page",
  "canonical_url": "https://example.com/page",
  "last_crawl": "2026-03-15T08:30:00Z",
  "next_scheduled_crawl": "2026-03-16T08:30:00Z",
  "crawl_frequency": "daily",
  "index_status": "indexed",
  "robots_txt_status": "allowed",
  "page_quality_score": 0.78
}
```

## Data modelling

### Document storage in Bigtable

Crawled pages live in a Bigtable "webtable" — the canonical example from the [Bigtable paper, OSDI 2006](https://research.google.com/archive/bigtable-osdi06.pdf). Row keys are the page URL with the **hostname components reversed**, so all pages from one host land in contiguous rows.

The paper's own example: `maps.google.com/index.html` is stored under row key `com.google.maps/index.html`. This makes range scans for `com.google.*` cheap, gives the on-disk Bentley–McIlroy compression a long run of common-host boilerplate to deduplicate, and lets host- and domain-level analyses (link graph aggregation, robots.txt cache, per-host quality) run as a contiguous scan rather than a scatter.

Column families:

| Column family | Columns | Description |
| --- | --- | --- |
| `content` | `html`, `text`, `title`, `meta` | Page content |
| `links` | `outlinks`, `inlinks` | Link graph |
| `crawl` | `last_crawl`, `next_crawl`, `status` | Crawl metadata |
| `index` | `indexed_at`, `shard_id` | Index status |
| `quality` | `pagerank`, `spam_score`, `mobile_score` | Quality signals |

Schema (conceptual):

```text
Row: com.example.www/distributed-systems
├── content:html        → "<html>..."
├── content:text        → "Distributed systems are..."
├── content:title       → "Distributed Systems Guide"
├── links:outlinks      → ["com.other.www/page1", "org.wiki.en/dist"]
├── links:inlinks       → ["com.blog.www/article", ...]
├── crawl:last_crawl    → 1742044800 (timestamp)
├── crawl:status        → "success"
├── quality:pagerank    → 0.00042
└── quality:spam_score  → 0.02
```

### Inverted index structure

The inverted index maps terms to **posting lists** — ordered lists of documents containing that term, with positions and frequencies attached. The same shape — per-term lists ordered by `docID` with positions, frequencies, and "fancy hits" carrying font/anchor/title weight — is what Brin & Page described as Google's *barrels* in 1998[^anatomy], and it is what Lucene-derived engines (Elasticsearch, OpenSearch, Solr) and Vespa still expose today.

Posting list (logical):

```text
Term: "distributed"
├── Document IDs: [doc_123, doc_456, doc_789, ...]
├── Positions:    [[5, 23, 107], [12], [3, 45, 89, 201], ...]
├── Frequencies:  [3, 1, 4, ...]
└── Quality hints: [0.9, 0.7, 0.85, ...]   # used for ordering / early termination
```

Compression — three independent layers:

- **Document IDs** — delta encoding (store the delta between consecutive sorted doc IDs, not the absolute value).
  - Original: `[100, 105, 112, 150]` → deltas `[100, 5, 7, 38]`. Smaller integers compress dramatically better with variable-byte / Elias-Fano encoding.
- **Positions** — delta encoded inside each document's position list.
- **Frequencies** — variable-byte encoded.

Index entry (conceptual):

```sql
-- Logical structure (production uses a custom binary format).
term_id:      uint64    -- Hashed term
doc_count:    uint32    -- Number of documents containing the term
posting_list: bytes     -- Compressed posting data
  ├── doc_ids:   varint[]   -- Delta-encoded document IDs
  ├── freqs:     varint[]   -- Term frequencies per doc
  └── positions: bytes      -- Position data for phrase queries
```

### URL frontier schema

```sql
CREATE TABLE url_frontier (
    url_hash         BYTEA PRIMARY KEY,    -- 128-bit hash of the normalized URL
    url              TEXT NOT NULL,
    domain_hash      BIGINT NOT NULL,      -- For politeness grouping
    priority         REAL NOT NULL,        -- Crawl priority (0-1)
    last_crawl_time  TIMESTAMPTZ,
    next_crawl_time  TIMESTAMPTZ NOT NULL,
    crawl_frequency  INTERVAL,
    retry_count      INT DEFAULT 0,
    status           VARCHAR(20) DEFAULT 'pending'
);

CREATE INDEX idx_priority ON url_frontier (priority DESC, next_crawl_time);
CREATE INDEX idx_domain   ON url_frontier (domain_hash, next_crawl_time);
```

A 64-bit URL hash is tempting and not enough: at 400 billion URLs the birthday bound predicts a few thousand collisions, each one a page silently never crawled.

Politeness: at most one outstanding request per host (often per IP) at a time, with a host-specific delay derived from `Crawl-delay` (a non-standard directive, not part of RFC 9309; Google ignores it, some other crawlers honour it), adaptive backoff, and HTTP `429` / `503` signals. The `domain_hash` index makes per-host rate-limiting an indexed scan, not a full-table operation.

### Storage selection matrix

| Data | Store | Rationale |
| --- | --- | --- |
| Crawled pages | Bigtable on Colossus | Petabyte scale; row-key range scans; cheap per-row updates |
| Inverted index | Custom sharded stores on Colossus | Optimised for posting list access patterns |
| URL frontier | Distributed queue (Bigtable + in-memory cache) | Priority + per-host fairness |
| Query cache | Distributed cache (Memcached-class) | Sub-ms latency, high hit rate on the head of the distribution |
| PageRank scores | Bigtable | Updated periodically; read during indexing + ranking |
| Query logs | Columnar store (BigQuery-class) | Analytics, ML training |
| robots.txt cache | In-memory cache | Per-host, TTL-based |

## Indexing — Caffeine and Percolator

Until 2010 Google's index was rebuilt by a multi-stage pipeline of roughly 100 MapReduces. Adding a single newly crawled page meant waiting for the next pipeline tick, because reprocessing time scaled with the size of the entire repository, not with the size of the update. **Caffeine**, deployed in 2010, replaced the batch path with an indexing system built on **Percolator** — cross-row ACID transactions on Bigtable plus *observers* that fire when watched columns change[^percolator]. The headline numbers from the OSDI 2010 paper: the old system took 2–3 days to get a crawled document into search results, the median document moves through Caffeine over 100× faster, and the average age of documents in results dropped by 50%[^percolator].

```mermaid
%% Diagram: Caffeine — incremental indexing on Percolator + Bigtable
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CRAWLED["Newly crawled doc"]

    subgraph Bigtable["Bigtable (webtable)"]
        ROW["row: com.example.www/page<br/>columns: content / links / quality"]
    end

    subgraph Percolator["Percolator"]
        TXN["Cross-row ACID txn"]
        OBS["Observers<br/>(triggered on column writes)"]
    end

    subgraph Outputs["Outputs"]
        LINKGRAPH["Update link data"]
        DUP["Update duplicate cluster"]
        INVERT["Export to serving index"]
    end

    CRAWLED --> ROW --> OBS
    OBS --> TXN
    TXN --> LINKGRAPH
    TXN --> DUP
    DUP --> INVERT
```

*Caffeine indexing: a row write triggers Percolator observers; a chain of transactions updates derived data and exports changed documents to serving.*

The mental model:

- **Bigtable holds the canonical document** (the webtable row).
- A new write triggers Percolator **observers** — application-defined functions registered against specific columns.
- Each observer runs inside a Percolator **snapshot-isolation transaction** that may touch many rows across many tablets.
- The triggering write and the observer's writes are *separate* transactions. Notifications structure the computation; they are not a way to maintain invariants.
- In Google's indexing system the chain is short (about 10 observers): load, process the document, cluster duplicates, export to serving[^percolator].

This buys two properties classical batch indexing cannot:

- **Cost is proportional to the update size, not the corpus size.** Crawling a few million new pages costs a few million updates, not a rescan of a repository measured in tens of petabytes.
- **A single page can be added without rebuilding adjacent state.** Adding a clustering step costs an extra lookup per document rather than another pass over everything.

Trade-offs Google was explicit about[^percolator]:

- Caffeine uses roughly **twice the resources** of the MapReduce system it replaced to process the same crawl rate. (The paper's often-quoted ~30× figure is CPU per transaction compared with a traditional DBMS, not with MapReduce.)
- Incremental processing has a ceiling: in the paper's clustering benchmark, Percolator saturates when about 40 % of the repository changes per hour. Bulk reprocessing remains MapReduce's territory.
- The system depends on Bigtable's per-row + cross-row transaction primitives. You cannot bolt this on top of an arbitrary KV store.

### How a Percolator transaction commits

Bigtable only offers single-row transactions, so Percolator builds cross-row snapshot isolation in a client library, helped by a **timestamp oracle** that hands out strictly increasing timestamps and the Chubby lock service for detecting dead workers[^percolator]:

1. Take a start timestamp. Reads see the snapshot at that time.
2. **Prewrite**: lock each cell being written and store the new data at the start timestamp. One lock is the *primary*; the others point to it. Abort if there is a newer committed write or another lock.
3. Take a commit timestamp and replace the primary lock with a write record. **This single-row operation is the commit point.**
4. Replace the remaining locks with write records.

If a client dies half way, whoever next runs into one of its locks checks the primary. Already committed means roll the other cells forward; still locked by a dead worker means roll back. There is no central transaction manager, and lock cleanup is lazy. The paper accepts the resulting latency for an incremental indexer and says plainly it would not do for OLTP.

In an interview answer, the right framing is: *Caffeine is what made "incremental" plausible at this scale: the inverted index is still the data structure, but documents now reach it one at a time instead of batch by batch.* Batch processing still earns its place for full reprocessing (say, a global signal change).

A schematic of the batched / initial-build path is still useful as a mental anchor:

```mermaid
%% Diagram: Index build — MapReduce sketch (initial / batch path)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Input["Input"]
        DOCS[Crawled docs<br/>from Bigtable]
    end

    subgraph Map["Map phase"]
        direction TB
        TOKENIZE[Tokenize]
        NORMALIZE[Normalize<br/>lowercase / stem]
        EMIT[Emit<br/>term → doc_id, pos, freq]
    end

    subgraph Shuffle["Shuffle"]
        direction TB
        PARTITION["Partition by shard(doc_id)"]
        SORT["Sort by (term, doc_id)"]
    end

    subgraph Reduce["Reduce phase"]
        direction TB
        MERGE[Merge posting lists]
        COMPRESS[Delta encode<br/>+ compress]
        WRITE[Write to shard]
    end

    DOCS --> TOKENIZE --> NORMALIZE --> EMIT
    EMIT --> PARTITION --> SORT
    SORT --> MERGE --> COMPRESS --> WRITE
```

*Batch index build for a document-partitioned index: partition by document, so each reducer writes one complete shard. Used for full reprocessing and bootstrapping.*

A sketch of the map and reduce steps for one shard:

```typescript collapse={1-10, 55-70} title="index-builder.ts"
interface Document {
  doc_id: number // dense, assigned in static-quality order
  url: string
  content: string
  quality_score: number
}

interface Posting {
  doc_id: number
  frequency: number
  positions: number[]
}

function mapDocument(doc: Document): Map<string, Posting> {
  const terms = new Map<string, Posting>()
  const tokens = tokenize(doc.content)

  for (let pos = 0; pos < tokens.length; pos++) {
    const term = normalize(tokens[pos])

    if (!terms.has(term)) {
      terms.set(term, {
        doc_id: doc.doc_id,
        frequency: 0,
        positions: [],
      })
    }

    const posting = terms.get(term)!
    posting.frequency++
    posting.positions.push(pos)
  }

  return terms
}

function reducePostings(term: string, postings: Posting[]): PostingList {
  // Delta encoding needs ascending doc_id. Because ids follow static quality,
  // a shard can also stop scanning early. Hashed ids would give neither property.
  postings.sort((a, b) => a.doc_id - b.doc_id)

  return {
    term,
    doc_count: postings.length,
    postings: deltaEncode(postings),
  }
}

function deltaEncode(postings: Posting[]): Buffer {
  const buffer = new CompressedBuffer()
  let prevDocId = 0

  for (const posting of postings) {
    buffer.writeVarint(posting.doc_id - prevDocId)
    buffer.writeVarint(posting.frequency)
    buffer.writePositions(posting.positions)
    prevDocId = posting.doc_id
  }

  return buffer.toBuffer()
}
```

| Approach | Latency | Complexity | Use case |
| --- | --- | --- | --- |
| Full rebuild (MapReduce) | Hours | Low | Bootstrapping; corpus-wide signal change |
| Incremental (Caffeine / Percolator) | Minutes | High | Steady-state web indexing |
| Real-time append (fresh tier) | Seconds | High | Breaking news, freshness-critical content |

This design runs all three side by side: the main index is updated incrementally, a separate fresh-tier index handles real-time content, and the batch path stays available for occasional reprocessing.

## Index sharding — document vs term

The "fan out to all shards" decision is a direct consequence of choosing **document partitioning** over term partitioning.

```mermaid
%% Diagram: Document-partitioned vs term-partitioned inverted index
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph DocPart["Document-partitioned (preferred at web scale)"]
        Q1["Query"]
        Q1 --> S1["Shard 1<br/>full index of<br/>doc subset 1"]
        Q1 --> S2["Shard 2<br/>full index of<br/>doc subset 2"]
        Q1 --> SN["Shard N<br/>full index of<br/>doc subset N"]
        S1 & S2 & SN --> AGG1["Aggregator<br/>merge top-K"]
    end

    subgraph TermPart["Term-partitioned"]
        Q2["Query: 'distributed systems'"]
        Q2 --> T1["Shard for 'distributed'"]
        Q2 --> T2["Shard for 'systems'"]
        T1 -.intersect.- T2
        T1 & T2 --> AGG2["Aggregator"]
    end
```

*Document partitioning broadcasts every query to every shard; term partitioning routes by term but pays in network traffic and load skew.*

| Property | Document-partitioned | Term-partitioned |
| --- | --- | --- |
| Each shard holds | A full inverted index over its slice of documents | Posting lists for a slice of the vocabulary |
| Query routing | Broadcast to all shards | Routed only to shards holding query terms |
| Write path | Append-only per shard | Cross-shard write per indexed term |
| Load balance | Even (random-hash assignment) | Skewed (Zipfian term frequency makes hot shards) |
| Fault tolerance | Lose one shard → lose 1/N of corpus, partial result | Lose a hot-term shard → broken queries |
| Network during query | Top-K from each shard | Posting lists copied between shards to intersect |

Web-scale engines, including Google, choose document partitioning despite the broadcast cost — the load and failure properties are dramatically better, and the broadcast cost is amortised by per-shard top-K and aggressive aggregation. Manning, Raghavan & Schütze's *Introduction to Information Retrieval* spells out the same conclusion: *"Most large search engines prefer a document-partitioned index"*[^iir-distributed].

> [!IMPORTANT]
> If your interviewer asks "what would happen if you partitioned by term?", the right answer leads with **load skew from the Zipfian term distribution** (a handful of terms dominate query and write volume) and the **posting lists you must ship between shards** to answer any multi-term query. Term partitioning only earns its keep at small scale, in single-term workloads, or as a secondary index.

## Low-level design

### Query processing pipeline

```mermaid
%% Diagram: Query pipeline — preprocessing + understanding (stages 1-3)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Input["Input"]
        RAW[Raw query]
    end

    subgraph Preprocessing["Preprocessing"]
        direction TB
        NORM[Normalize]
        SPELL[Spell correct]
        ENTITY[Entity recognition]
    end

    subgraph Understanding["Query understanding"]
        direction TB
        INTENT[Intent classification]
        EXPAND[Query expansion]
        REWRITE[Query rewriting]
    end

    RAW --> NORM --> SPELL --> ENTITY
    ENTITY --> INTENT --> EXPAND --> REWRITE
```

*Query pipeline, stages 1–3: preprocessing and understanding.*

```mermaid
%% Diagram: Query pipeline — retrieval + ranking (stages 4-5)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Retrieval["Index retrieval"]
        direction TB
        FANOUT[Fan out to shards]
        INTERSECT[Posting list intersection]
        TOPK[Top-K per shard]
    end

    subgraph Ranking["Ranking"]
        direction TB
        MERGE[Merge candidates]
        FEATURES[Feature extraction]
        ML["ML ranking (BERT)"]
        PERSONALIZE[Personalization]
    end

    FANOUT --> INTERSECT --> TOPK
    TOPK --> MERGE --> FEATURES --> ML --> PERSONALIZE
```

*Query pipeline, stages 4–5: index retrieval and ranking.*

#### Spell correction

Google's production spell corrector is a deep neural network with **more than 680 million parameters** that runs in **under two milliseconds** per query, described by Pandu Nayak in the *ABCs of spelling in Google Search* blog post[^spell].

If you build your own, start with the classical noisy-channel shape[^norvig], which is still a good baseline:

1. **Generate candidates** within edit distance 1–2, using a precomputed deletion index or a k-gram index, not by trying every string.
2. **Score** each candidate `c` for query `q` as `P(c) × P(q | c)`: how common the candidate is (from query logs), times how likely that typo is.
3. **Use context**, so that each word is judged against its neighbours, not alone.
4. **Decide how bold to be**: rewrite only at high confidence, otherwise offer "Did you mean".

The signal is weakest exactly where you would like it most: rare technical terms and low-volume languages have little log data to learn from.

### Ranking system architecture

Be clear about what is known. Google publishes the *names* and purposes of its ranking systems and says they use "many factors and signals"[^ranking-howsearchworks]. It does not publish how they are wired together. The stages, candidate counts, fusion and model placement below are the standard information-retrieval design that fits those public descriptions, not a Google disclosure.

```mermaid
%% Diagram: Ranking systems stack — signals → retrieval-time vs ranking-time models → learned weights → final score
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    SIGNALS["Ranking signals (hundreds)<br/>Query / Document / User / Context"]

    subgraph RetrievalSide["Retrieval-time (cheap)"]
        BM25["BM25 / TF-IDF"]
        PR["PageRank"]
        FRESH["Freshness / QDF"]
        NEURAL["Neural matching<br/>(retrieval-side embeddings)"]
    end

    subgraph RankingSide["Ranking-time (expensive)"]
        BERT["BERT"]
        MUM["MUM<br/>(specific features only)"]
        RB["RankBrain"]
        HC["Helpful-content signals<br/>(core ranking since 2024)"]
    end

    LTR["Learning-to-rank<br/>(learned weights)"]
    SCORE["Final document score"]

    SIGNALS --> RetrievalSide
    SIGNALS --> RankingSide
    RetrievalSide --> LTR
    RankingSide --> LTR
    LTR --> SCORE
```

*Ranking is a stack: cheap signals retrieve, learned models re-rank.*

#### PageRank

PageRank measures page authority from the link graph as the stationary distribution of a random web surfer who follows links with probability `d` (the original paper used `d = 0.85`) and jumps to a random page otherwise[^pagerank]:

$$
PR(A) = \frac{1 - d}{N} + d \sum_{T_i \in \text{in}(A)} \frac{PR(T_i)}{C(T_i)}
$$

```typescript collapse={1-12, 50-60} title="pagerank.ts"
interface PageGraph {
  pages: Map<string, string[]>
  inlinks: Map<string, string[]>
}

const DAMPING_FACTOR = 0.85
const CONVERGENCE_THRESHOLD = 0.0001
const MAX_ITERATIONS = 100

function computePageRank(graph: PageGraph): Map<string, number> {
  const numPages = graph.pages.size
  const initialRank = 1.0 / numPages

  let ranks = new Map<string, number>()
  for (const page of graph.pages.keys()) {
    ranks.set(page, initialRank)
  }

  for (let iter = 0; iter < MAX_ITERATIONS; iter++) {
    const newRanks = new Map<string, number>()
    let totalDelta = 0

    // Pages with no outlinks would leak rank; spread theirs over every page
    let dangling = 0
    for (const [page, outlinks] of graph.pages) {
      if (outlinks.length === 0) dangling += ranks.get(page)!
    }

    for (const page of graph.pages.keys()) {
      let inlinkSum = 0
      const inlinks = graph.inlinks.get(page) || []

      for (const inlink of inlinks) {
        const inlinkRank = ranks.get(inlink) || 0
        const outlinks = graph.pages.get(inlink) || []
        if (outlinks.length > 0) {
          inlinkSum += inlinkRank / outlinks.length
        }
      }

      const newRank = (1 - DAMPING_FACTOR) / numPages + DAMPING_FACTOR * (inlinkSum + dangling / numPages)
      newRanks.set(page, newRank)

      totalDelta += Math.abs(newRank - (ranks.get(page) || 0))
    }

    ranks = newRanks

    // L1 change across all pages: ranks are ~1/N each, so a per-page threshold would stop far too early
    if (totalDelta < CONVERGENCE_THRESHOLD) {
      break
    }
  }

  return ranks
}
```

PageRank at scale:

- Web graph: hundreds of billions of nodes, trillions of edges.
- Computation: distributed iteration across thousands of machines. Google has not said how it computes PageRank today; its published model for this kind of graph iteration is Pregel[^pregel].
- Storage: PageRank scores live in the `quality:pagerank` column of the webtable.

#### BERT

[BERT](https://blog.google/products-and-platforms/products/search/search-language-understanding-bert/) (Bidirectional Encoder Representations from Transformers) was launched in Google Search on 25 October 2019 and initially affected ~1 in 10 English US queries; it later rolled out to 70+ languages[^bert]. The point of BERT for search is **understanding the role of small words** ("for", "to", "without") that change query intent:

```text
Query:  "can you get medicine for someone pharmacy"
Before: general results about filling prescriptions
After:  results about picking up a prescription for someone else
```

#### RankBrain and MUM

[RankBrain](https://blog.google/products-and-platforms/products/search/how-ai-powers-great-search-results/), launched in 2015, was the first deep learning system deployed in Search. Google describes it as relating words to real-world concepts and using that to help order results. The vector example below is a simplified illustration of the idea, not Google's published design.

```text
Query vector: [0.23, -0.45, 0.12, ...]   (hundreds of dimensions)
Doc vector:   [0.21, -0.42, 0.15, ...]
Similarity:   cosine_similarity(query_vec, doc_vec) ≈ 0.94
```

[MUM](https://blog.google/products-and-platforms/products/search/introducing-mum/) (Multitask Unified Model), announced May 2021, is a later multimodal, multilingual model — trained across 75 languages and on text + images simultaneously, framed as "1000× more powerful than BERT" by Google[^mum]. MUM rolls out behind specific features (e.g. expanded coverage on COVID vaccine names, certain visual / language tasks) rather than as a single switchover; Google's [ranking systems guide](https://developers.google.com/search/docs/appearance/ranking-systems-guide) states it is not currently used for general ranking.

The architectural rule for your own design: cheap signals (BM25, PageRank, freshness) retrieve a candidate set per shard, expensive learned models re-rank the survivors. Putting BERT in the retrieval path would blow the latency budget; putting BM25 in the re-ranking path would waste compute.

#### Two-stage retrieval and re-ranking

Modern web-scale ranking is **phased**, not monolithic. Vespa documents the same pattern under the name *phased ranking*: a `first-phase` cheap function over all retrieved hits, a `second-phase` over local top-K on each content node, and a `global-phase` cross-encoder on the merged top-K at the stateless container[^vespa-phased]. Google's public descriptions point to the same broad shape, scaled to thousands of shards.

```mermaid
%% Diagram: Two-stage ranker — cheap retrieval narrows the candidate set, expensive learned models re-rank the survivors
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Q["Query"]

    subgraph Stage1["Stage 1 — cheap retrieval (per shard)"]
        direction TB
        BM25["BM25 / TF-IDF<br/>on posting lists"]
        PR["PageRank +<br/>freshness prior"]
        WAND["WAND / MaxScore<br/>dynamic pruning"]
        TOPK["Local top-K<br/>(K ≈ 10^3)"]
        BM25 --> WAND
        PR --> WAND
        WAND --> TOPK
    end

    subgraph Stage2["Stage 2 — expensive re-rank (aggregator)"]
        direction TB
        MERGE["Merge per-shard top-K,<br/>keep the best ~10^3"]
        FEATS["Feature extraction<br/>(hundreds of signals)"]
        BERT["BERT-class<br/>cross-encoder"]
        LTR["Learning-to-rank<br/>final score"]
        TOP10["Global top-10"]
        MERGE --> FEATS --> BERT --> LTR --> TOP10
    end

    Q --> BM25
    Q --> PR
    TOPK --> MERGE

```

*Two-stage ranking: cheap retrieval narrows; expensive learned models re-rank the survivors.*

The cost ratio between stages is what makes this work. Scoring a document with BM25 costs microseconds or less; a cross-encoder costs milliseconds of accelerator time per batch. Each shard may return ~10³ results, but the aggregator cuts the merged list back to a fixed number (hundreds to ~10³) before the expensive model, so that budget does not grow with corpus size or shard count.

**WAND** is what makes the first stage cheap[^wand]. Each term stores an upper bound on the score it can contribute to any document. With cursors sorted by document id, the engine adds up those bounds in order until they exceed the score of the current K-th best result. No document before that point can make the top K, so all cursors skip straight to it. Block-Max WAND keeps a bound per posting block to skip even more.

#### Neural matching and hybrid retrieval

Cheap retrieval no longer means *only* lexical. Google's official *How AI powers great search results* page describes **neural matching** (deployed in 2018) as a retrieval-side system that "looks at an entire query or page rather than just keywords" and is explicitly distinct from RankBrain's ranking-side role[^how-ai-search]. Search Engine Journal's summary of Google's clarification draws the line this way: neural matching "helps Google better relate words to searches", while RankBrain "helps Google relate pages to concepts"[^sej-neural-matching]. In production-engine terms this is **hybrid retrieval** — a sparse inverted index in parallel with a dense ANN index over learned embeddings, fused before re-ranking.

```mermaid
%% Diagram: Hybrid retrieval — sparse (BM25 on inverted index) + dense (ANN on embeddings), fused before re-ranking
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Q["Query"]

    subgraph Encode["Query encoding"]
        direction TB
        TOK["Tokenise / normalise"]
        EMB["Bi-encoder<br/>(BERT-class)<br/>→ dense vector"]
        TOK --> EMB
    end

    subgraph Sparse["Sparse retrieval"]
        direction TB
        INV[(Inverted index<br/>posting lists)]
        BM25["BM25 / WAND<br/>top-K_sparse"]
        INV --> BM25
    end

    subgraph Dense["Dense retrieval"]
        direction TB
        ANN[(ANN index<br/>HNSW / IVF-PQ)]
        KNN["k-NN by cosine<br/>top-K_dense"]
        ANN --> KNN
    end

    subgraph Fuse["Candidate fusion"]
        direction TB
        RRF["Reciprocal Rank Fusion<br/>or learned weighting"]
        UNION["Union → dedup → top-K_combined"]
        RRF --> UNION
    end

    RERANK["Cross-encoder re-rank<br/>(BERT-class)"]
    OUT["Final results"]

    Q --> TOK
    Q --> INV
    EMB --> KNN
    BM25 --> RRF
    KNN --> RRF
    UNION --> RERANK --> OUT
```

*Hybrid retrieval: sparse posting lists in parallel with dense ANN, fused before the cross-encoder re-rank.*

Practical notes:

- The dense path uses a **bi-encoder** (query and document encoded independently, scored by cosine / dot product) so embeddings can be precomputed and served from an ANN index. Cross-encoders are reserved for the re-rank stage where they only see ~10^3 candidates per query.
- ANN structures are typically **HNSW** (graph-based, high recall, RAM-resident) or **IVF-PQ** (inverted file with product quantisation, much less RAM at some cost in recall). HNSW is what Lucene-based engines and Vespa offer; IVF-PQ is available through Faiss, including in OpenSearch.
- Fusion is most often **Reciprocal Rank Fusion** (`score = Σ 1 / (k + rank_i)` across the two lists, `k ≈ 60`) or a learned linear combination. RRF needs only the ranks from each list; a linear combination needs the two scores normalised onto a comparable scale.
- Hybrid retrieval is also the retrieval substrate of modern **retrieval-augmented generation** (RAG): the same sparse + dense + rerank pipeline feeds the context window of an LLM instead of an SERP renderer.

### Generative answers sit on top

AI Overviews and AI Mode do not replace this stack, they call it. Google's documentation describes retrieval-augmented generation over the Search index with **query fan-out**: "a set of concurrent, related queries generated by the model" to fetch more results[^ai-guide]. For serving design, that means one user question can become several index queries, so capacity planning has to budget for the multiplier, and the tail-latency problem below gets one more layer.

### Distributed query execution

Querying a sharded index requires fan-out to all shards, parallel execution, and result aggregation under a strict deadline. With document partitioning the broadcast cost is unavoidable; the engineering work is in **bounding the tail** — every replica is a candidate, the slowest one would otherwise win.

```mermaid
%% Diagram: Query fan-out and scatter-gather across document-partitioned shards, with hedged requests and partial-results merge
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Q["Query processor<br/>(after spell / intent / expand)"]
    AGG["Aggregator<br/>merge top-K, re-rank, deadline-bounded"]
    OUT["Final top-10"]

    subgraph Replicas1["Shard 1 (replicas)"]
        S1A["Replica A"]
        S1B["Replica B (hedged)"]
    end
    subgraph Replicas2["Shard 2 (replicas)"]
        S2A["Replica A"]
        S2B["Replica B"]
    end
    subgraph ReplicasN["Shard N (replicas)"]
        SNA["Replica A"]
        SNB["Replica B"]
    end

    Q -- "fan-out (broadcast)" --> S1A
    Q -. "hedge if slow" .-> S1B
    Q --> S2A
    Q -.-> S2B
    Q --> SNA
    Q -.-> SNB

    S1A -- "top-K" --> AGG
    S1B -.-> AGG
    S2A --> AGG
    S2B -.-> AGG
    SNA --> AGG
    SNB -.-> AGG

    AGG --> OUT
```

*Query fan-out and scatter-gather: one replica per shard gets the request, a second only if the first is slow, and the aggregator returns what it has at the deadline.*

```typescript collapse={1-15, 70-85} title="query-executor.ts"
interface ShardResult {
  shard_id: number
  results: ScoredDocument[]
  latency_ms: number
}

interface QueryPlan {
  query: ParsedQuery
  shards: ShardConnection[]
  timeout_ms: number
  top_k_per_shard: number
}

async function executeQuery(plan: QueryPlan): Promise<SearchResult[]> {
  const { query, shards, timeout_ms, top_k_per_shard } = plan

  // Collect results as they arrive, so a straggler costs us its results and not our deadline
  const completed: ShardResult[] = []
  const all = shards.map((shard) =>
    queryShard(shard, query, top_k_per_shard)
      .then((result) => {
        completed.push(result)
      })
      .catch((error) => log.warn("shard failed", { shard: shard.id, error })),
  )

  await Promise.race([Promise.all(all), sleep(timeout_ms)])

  return mergeAndRank([...completed], query)
}

function mergeAndRank(shardResults: ShardResult[], query: ParsedQuery): SearchResult[] {
  const candidates: ScoredDocument[] = []
  for (const result of shardResults) {
    candidates.push(...result.results)
  }

  candidates.sort((a, b) => b.score - a.score)

  const reranked = applyFinalRanking(candidates.slice(0, 1000), query)

  return reranked.slice(0, query.num_results)
}

async function queryShard(shard: ShardConnection, query: ParsedQuery, topK: number): Promise<ShardResult> {
  const start = Date.now()

  const postingLists = await shard.getPostingLists(query.terms)

  const candidates = intersectPostingLists(postingLists)

  const scored = candidates.map((doc) => ({
    doc,
    score: computeLocalScore(doc, query),
  }))

  scored.sort((a, b) => b.score - a.score)

  return {
    shard_id: shard.id,
    results: scored.slice(0, topK),
    latency_ms: Date.now() - start,
  }
}
```

#### Tail latency

The fundamental observation from [Dean & Barroso, *The Tail at Scale* (CACM 2013)](https://research.google/pubs/the-tail-at-scale/): a request that fans out is at the mercy of the slowest server. If each server takes over a second for just 1 request in 100, a request that waits for 100 servers is that slow 63% of the time[^tail]. The paper documents the techniques used against it:

| Technique | Description |
| --- | --- |
| **Hedged requests** | After a short delay (e.g. the 95th-percentile expected latency) send a duplicate request to a replica; use whichever responds first; cancel the loser. |
| **Tied requests** | Send to two replicas effectively simultaneously; each tells the other when it begins work so the other can abort. Better when queueing variance is the dominant cause. |
| **Partial results** | If some shards miss the deadline, return what completed; the missing shards' top-K is unlikely to dominate the global top-10. |
| **Early termination** | Posting lists are ordered by per-document quality so a shard can stop as soon as it has K candidates that no remaining doc could outscore. |
| **Micro-partitions and selective replication** | Keep many more partitions than machines (say 20 each) so load can move in small steps; add replicas for hot partitions and put consistently slow machines on probation. |

The cost is bounded. Hedging at the 95th percentile limits extra load to about 5%. In one BigTable benchmark from the paper, hedging after 10 ms cut the 99.9th percentile for reading 1,000 keys from 1,800 ms to 74 ms with 2% more requests[^tail]. Hedging suits read-only or idempotent operations and is inappropriate for non-idempotent writes.

### Crawl scheduling and politeness

```typescript collapse={1-12, 60-75} title="crawl-scheduler.ts"
interface CrawlJob {
  url: string
  domain: string
  priority: number
  lastCrawl: Date | null
  estimatedChangeRate: number
}

interface DomainState {
  lastRequestTime: Date
  crawlDelay: number
  concurrentRequests: number
  maxConcurrent: number
}

class CrawlScheduler {
  private domainStates: Map<string, DomainState> = new Map()
  private frontier: PriorityQueue<CrawlJob>

  async scheduleNext(): Promise<CrawlJob | null> {
    const deferred: CrawlJob[] = []
    let next: CrawlJob | null = null

    while (!this.frontier.isEmpty()) {
      const job = this.frontier.pop()
      const domainState = this.getDomainState(job.domain)

      // Set busy hosts aside; re-pushing inside the loop would pop the same job forever
      if (!this.canCrawlNow(domainState) || domainState.concurrentRequests >= domainState.maxConcurrent) {
        deferred.push(job)
        continue
      }

      domainState.concurrentRequests++
      domainState.lastRequestTime = new Date()
      next = job
      break
    }

    for (const job of deferred) this.frontier.push(job)
    return next
  }

  private canCrawlNow(state: DomainState): boolean {
    const elapsed = Date.now() - state.lastRequestTime.getTime()
    return elapsed >= state.crawlDelay * 1000
  }

  updateCrawlDelay(domain: string, responseTimeMs: number, statusCode: number): void {
    const state = this.getDomainState(domain)

    if (statusCode === 429 || statusCode === 503) {
      state.crawlDelay = Math.min(state.crawlDelay * 2, 60)
    } else if (responseTimeMs > 2000) {
      state.crawlDelay = Math.min(state.crawlDelay * 1.5, 30)
    } else if (responseTimeMs < 200 && state.crawlDelay > 1) {
      state.crawlDelay = Math.max(state.crawlDelay * 0.9, 1)
    }
  }
}
```

The scan over deferred jobs is the toy version. A real frontier keeps front queues ordered by priority and one back queue per host, plus a min-heap keyed by the earliest time each host may be hit again (the Mercator design)[^iir-frontier]. A worker pops the heap and never looks at busy hosts at all.

The robots.txt protocol itself — long a de facto standard — was published as [RFC 9309](https://datatracker.ietf.org/doc/html/rfc9309) in September 2022. Its failure rules are easy to get wrong:

| robots.txt fetch result | Crawler behaviour |
| --- | --- |
| 4xx (unavailable) | May crawl anything |
| 5xx or network error (unreachable) | Must assume everything is disallowed |
| Success | Cache it, normally for no more than 24 hours; parse at least 500 KiB |

Rendering is a separate stage. Google queues pages and later runs JavaScript in headless Chromium, then extracts links again from the rendered HTML[^js-seo]. In your own crawler, keep that queue separate too: rendering costs far more than fetching.

Crawl prioritisation factors:

| Factor | Weight | Rationale |
| --- | --- | --- |
| PageRank | High | Important pages should stay fresh |
| Update frequency | High | Pages that change often need frequent crawls |
| User demand | High | Popular query results need freshness |
| Sitemap `lastmod` | Medium | Change hint, useful only if the site keeps it honest (Google ignores `priority` and `changefreq`)[^sitemaps] |
| Time since last crawl | Medium | Spread crawl load |
| robots.txt + 429/503 backoff | Mandatory | Politeness floor |

### Near-duplicate detection (SimHash)

Crawled pages overlap heavily — mirrors, syndication, parameter-stuffed URLs, boilerplate. The standard tool is **SimHash**, originally Charikar's locality-sensitive hash, applied to web crawling at Google by Manku, Jain & Das Sarma (WWW 2007)[^simhash]:

- Each document becomes a set of weighted features. Every feature is hashed to 64 bits; for each bit position the weight is added if the bit is 1 and subtracted if it is 0. The sign of each of the 64 totals gives the **fingerprint**, so similar documents differ in few bits.
- For a corpus of 8 billion pages, a Hamming distance of `k ≤ 3` was found reasonable for calling two pages near-duplicates[^simhash].
- The crawler computes the fingerprint and looks for an existing one within distance `k`. If found, it discards the page and does not follow its links.

Finding "within 3 bits" among billions of values cannot be a linear scan. The trick is the pigeonhole principle: cut the fingerprint into 4 blocks of 16 bits. Two fingerprints that differ in at most 3 bits agree exactly on at least one block. Keep 4 copies of the table, each sorted with a different block first, probe all four, and compare the candidates bit by bit. With 8 billion entries each probe still returns on the order of 100,000 candidates, so the paper explores using more tables with longer exact prefixes to trade memory for speed.

Without this step the crawl wastes bandwidth and the index wastes storage on near-identical content.

## Frontend

### Search results page (SERP)

The SERP must render fast despite complex content (rich snippets, knowledge panels, images).

```typescript collapse={1-10, 45-55} title="serp-rendering.ts"
interface SearchResultsPage {
  query: string
  results: SearchResult[]
  knowledgePanel?: KnowledgePanel
  relatedSearches: string[]
}

function renderSERP(data: SearchResultsPage): string {
  const criticalCSS = extractCriticalCSS()

  const initialResults = data.results.slice(0, 3).map(renderResult).join("")

  // Titles and snippets come from other people's pages: a literal </script> in one
  // would break out of the tag, so escape every "<"
  const json = JSON.stringify(data).replace(/</g, "\\u003c")
  const deferredContent = `
    <script>
      window.__SERP_DATA__ = ${json};
    </script>
  `

  return `
    <html>
    <head>
      <style>${criticalCSS}</style>
    </head>
    <body>
      <div id="results">${initialResults}</div>
      <div id="deferred"></div>
      ${deferredContent}
      <script src="/serp.js" defer></script>
    </body>
    </html>
  `
}
```

| Technique | Impact | Implementation |
| --- | --- | --- |
| Server-side rendering | Fast FCP | Render first few results on the server |
| Critical CSS inlining | No render-blocking CSS | Extract above-fold styles |
| Lazy loading | Smaller initial payload | Load images / rich snippets on scroll |
| Prefetching | Faster result clicks | Prefetch top result on hover |
| Service worker | Offline + instant repeat | Cache static assets and prior queries |

### Autocomplete

```typescript title="autocomplete.ts"
class AutocompleteController {
  private readonly debounceMs = 100
  private readonly minChars = 2
  private readonly cache = new Map<string, string[]>()
  private timer?: ReturnType<typeof setTimeout>
  private inFlight?: AbortController

  handleInput(query: string, render: (suggestions: string[]) => void): void {
    clearTimeout(this.timer)
    this.inFlight?.abort() // a late reply for "distr" must not overwrite "distri"

    if (query.length < this.minChars) return render([])
    const cached = this.cache.get(query)
    if (cached) return render(cached)

    this.timer = setTimeout(async () => {
      this.inFlight = new AbortController()
      try {
        const response = await fetch(`/complete?q=${encodeURIComponent(query)}`, { signal: this.inFlight.signal })
        if (!response.ok) return
        const body = await response.json()
        const suggestions: string[] = body.suggestions.map((s: { text: string }) => s.text)
        this.cache.set(query, suggestions)
        render(suggestions)
      } catch (error) {
        if ((error as Error).name !== "AbortError") throw error
      }
    }, this.debounceMs)
  }
}
```

Speculatively prefetching the next character looks clever and multiplies an endpoint that already gets several requests per search. Measure before doing it.

A workable per-keystroke latency budget:

```text
Total: 100 ms target
├── Network RTT:           30 ms (edge servers)
├── Server processing:     20 ms
├── Trie lookup:            5 ms
├── Ranking:               10 ms
├── Response serialization: 5 ms
└── Client rendering:      30 ms
```

### Pagination vs. infinite scroll

Google tried continuous scroll on web SERPs (mobile 2021, desktop 2022) and [began removing it in June 2024](https://www.theverge.com/2024/6/25/24185727/google-search-continuous-scrolling-doomscrolling-graveyard), going back to paged results. The trade-off:

| Factor | Pagination | Infinite scroll |
| --- | --- | --- |
| User mental model | Clear position in results | Lost context |
| Sharing results | "Page 2" is meaningful | No way to share position |
| Back button | Works as expected | Loses scroll position |
| Performance | Bounded DOM size | Unbounded growth |
| Result evaluation | Users compare before clicking | Scrolled past quickly |

## Infrastructure

### Cloud-agnostic components

| Component | Purpose | Requirements |
| --- | --- | --- |
| Distributed storage | Page content, index | Petabyte scale, strong consistency |
| Distributed compute | Index building, ranking | Horizontal scaling, fault tolerance |
| Message queue | Crawl job distribution | At-least-once, priority queues |
| Cache layer | Query results, posting lists | Sub-ms latency, high throughput |
| CDN | Static assets, edge serving | Global distribution |
| DNS | Geographic routing | Low latency, health checking |

### Google's internal infrastructure

| Component | Google service | Purpose |
| --- | --- | --- |
| Storage | Bigtable + Colossus | Structured data + distributed file system[^colossus] |
| Compute | Borg | Cluster management |
| Batch | MapReduce / Flume | Batch processing |
| Incremental indexing | Percolator | Cross-row transactions + observers[^percolator] |
| RPC | Stubby (gRPC's predecessor) | Service communication |
| Monitoring | Borgmon (an inspiration for Prometheus) | Metrics and alerting |
| Coordination | Chubby (comparable to ZooKeeper) | Distributed locking |

### AWS reference architecture

A workable reference design when you do not own a Bigtable / Colossus / Borg / Percolator stack — you swap each component for the closest commodity equivalent:

```mermaid
%% Diagram: AWS reference architecture for a "build your own" web search
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
graph TB
    subgraph Edge["Edge layer"]
        CF[CloudFront]
        R53[Route 53<br/>GeoDNS]
    end

    subgraph Compute["Compute layer"]
        ALB[Application load balancer]
        ECS[ECS Fargate<br/>Query servers]
        BATCH[AWS Batch<br/>Index building]
    end

    subgraph Storage["Storage layer"]
        DYNAMO[(DynamoDB<br/>URL frontier)]
        S3[(S3<br/>Raw pages)]
        OPENSEARCH[(OpenSearch<br/>Inverted index)]
    end

    subgraph Cache["Cache layer"]
        ELASTICACHE[(ElastiCache<br/>Query cache)]
    end

    subgraph Queue["Queue layer"]
        SQS[SQS<br/>Crawl jobs]
        KINESIS[Kinesis<br/>Index updates]
    end

    R53 --> CF --> ALB
    ALB --> ECS
    ECS --> ELASTICACHE
    ECS --> OPENSEARCH
    ECS --> DYNAMO
    SQS --> BATCH
    BATCH --> S3
    BATCH --> OPENSEARCH
    KINESIS --> OPENSEARCH
```

*A reference AWS architecture for a self-built web search at sub-Google scale.*

Sizing for ~10 K QPS over ~1 B documents (illustrative, not optimised; us-east-1 list prices, excluding EBS, data transfer and reads):

| Service | Configuration | Cost (rough) |
| --- | --- | --- |
| OpenSearch | 20 × i3.2xlarge data nodes | ~$15K / month |
| ECS Fargate | 50 × 4 vCPU / 8 GB tasks | ~$7K / month |
| ElastiCache | 10 × r6g.xlarge nodes | ~$3K / month |
| DynamoDB | Provisioned, ~100K WCU | ~$47K / month (on-demand at a sustained 100K writes/s would be ~$160K) |
| S3 | 100 TB storage | ~$2K / month |

> [!NOTE]
> This is a simplified reference. Google's actual infrastructure is several orders of magnitude larger and uses custom hardware/software unavailable commercially.

### Self-hosted open-source stack

| Component | Technology | Notes |
| --- | --- | --- |
| Search engine | Elasticsearch / OpenSearch / Solr / Vespa | Proven at billion-doc scale |
| Storage | Cassandra / ScyllaDB / HBase | Wide-column store like Bigtable |
| Crawler | Apache Nutch / StormCrawler | Distributed web crawling |
| Queue | Kafka | Crawl job distribution |
| Compute | Kubernetes | Container orchestration |
| Cache | Redis Cluster | Query and posting list cache |

## Variations

### News search (freshness-critical)

News ranking demotes baseline relevance and authority in favour of freshness.

```typescript title="news-ranking.ts"
function computeNewsScore(doc: NewsDocument, query: Query): number {
  const baseRelevance = computeTextRelevance(doc, query)
  const authorityScore = doc.sourceAuthority
  const freshnessScore = computeFreshnessDecay(doc.publishedAt)

  return baseRelevance * 0.3 + authorityScore * 0.2 + freshnessScore * 0.5
}

function computeFreshnessDecay(publishedAt: Date): number {
  const ageHours = (Date.now() - publishedAt.getTime()) / (1000 * 60 * 60)
  return Math.exp(-ageHours / 8)
}
```

News-specific infrastructure:

- Dedicated fresh-tier index updated in (near) real time.
- RSS / Atom feed crawling on the order of minutes.
- Publisher push APIs for instant indexing.
- Separate ranking model trained on news engagement.

### Image search

Image ranking blends visual features with text signals.

```typescript title="image-search.ts"
interface ImageDocument {
  imageUrl: string
  pageUrl: string
  altText: string
  surroundingText: string
  visualFeatures: number[]
  safeSearchScore: number
}

function rankImageResult(image: ImageDocument, query: Query): number {
  const textScore = computeTextRelevance(image.altText + " " + image.surroundingText, query)

  const visualScore = query.hasImage ? cosineSimilarity(image.visualFeatures, query.imageFeatures) : 0

  const pageScore = getPageRank(image.pageUrl)

  return textScore * 0.4 + visualScore * 0.3 + pageScore * 0.3
}
```

### Local search

Location-aware search needs geographic indexing.

```typescript title="local-search.ts"
interface LocalBusiness {
  id: string
  name: string
  category: string
  location: { lat: number; lng: number }
  rating: number
  reviewCount: number
}

function rankLocalResult(business: LocalBusiness, query: Query, userLocation: Location): number {
  const relevanceScore = computeTextRelevance(business.name + " " + business.category, query)

  const distance = haversineDistance(userLocation, business.location)
  const distanceScore = 1 / (1 + distance / 5)

  // Keep every term in [0, 1], or rating × log(reviews) swamps the other two
  const confidence = Math.min(1, Math.log1p(business.reviewCount) / Math.log(1000))
  const qualityScore = (business.rating / 5) * confidence

  return relevanceScore * 0.3 + distanceScore * 0.4 + qualityScore * 0.3
}
```

Local search infrastructure:

- Geospatial index (R-tree or geohash-based).
- Business database integration (Google Business Profile / Maps).
- Real-time hours / availability from APIs.
- User location from GPS, IP, or explicit setting.

## Conclusion

Web search at this scale is four hard problems plus the operational discipline to run them as one system. Each pillar has one decision that shapes the rest: politeness-bound prioritisation for crawling, incremental updates for indexing, a staged cascade for ranking, and tail tolerance for serving.

What this design optimises for:

- **Query latency** — caching, early termination, hedged fan-out.
- **Index freshness** — incremental indexing for the bulk corpus, a separate fresh tier for QDF queries.
- **Result relevance** — a stack of complementary ranking systems, no single "the algorithm".
- **Horizontal scale** — document-partitioned shards, replicated globally.

What it sacrifices:

- **Simplicity** — many components, multiple ranking systems, complex coordination.
- **Cost** — only meaningful at volumes that justify a very large fleet.
- **Real-time freshness for cold pages** — minutes to hours for typical content (news is handled separately).

Known limitations:

- Long-tail queries with little training signal under-perform.
- Adversarial SEO requires continuous ranking updates.
- New sites take time to surface even after the first crawl.
- Personalisation creates filter bubbles.

## Appendix

### Prerequisites

- Information retrieval fundamentals (TF-IDF, BM25, inverted indexes).
- Distributed systems (sharding, replication, consensus, the tail-at-scale problem).
- Basic ML (embeddings, transformers).
- Graph algorithms (PageRank, link analysis).

### Terminology

- **Inverted index** — Map from term → posting list of documents containing it.
- **Posting list** — Documents (with positions / frequencies) for a single term.
- **Document partitioning** — Each shard owns a full inverted index over a slice of documents.
- **Term partitioning** — Each shard owns posting lists for a slice of terms.
- **PageRank** — Page importance from the link-graph stationary distribution.
- **BERT** — Bidirectional transformer for word-context understanding (Search since 2019).
- **MUM** — Multitask Unified Model; multimodal, multilingual model (announced 2021), used for specific features rather than general ranking.
- **RankBrain** — ML system relating words to concepts (since 2015); operates at the **ranking** stage.
- **Neural matching** — Google's retrieval-side neural system (since 2018) that matches "fuzzier" query–page concept representations; distinct from RankBrain.
- **Hybrid retrieval** — Sparse (BM25 over inverted index) + dense (ANN over learned embeddings), fused before re-ranking.
- **Bi-encoder vs cross-encoder** — Bi-encoders score query and document independently (cheap, precomputable, retrieval-stage); cross-encoders score the pair jointly (expensive, re-rank stage).
- **HNSW / IVF-PQ** — Two dominant ANN index structures used to serve dense retrieval at scale.
- **Phased ranking** — Vespa's term for the same architectural pattern: cheap first-phase, mid-cost second-phase, expensive global-phase cross-encoder.
- **WAND / MaxScore** — Dynamic-pruning algorithms for posting-list traversal; let cheap retrieval skip documents that cannot enter the top-K.
- **Caffeine** — Google's incremental indexing system, deployed 2010, built on Percolator.
- **Percolator** — Cross-row ACID transactions on Bigtable + observer-driven cascading updates.
- **SimHash** — 64-bit locality-sensitive fingerprint used for near-duplicate detection.
- **Crawl budget** — Maximum pages a crawler will fetch from a host per time window.
- **robots.txt** — Per-host file specifying crawler access rules; standardised as RFC 9309 in 2022.
- **QDF** — Query Deserves Freshness; freshness-weighting flag for time-sensitive queries.
- **SERP** — Search Engine Results Page.
- **Canonical URL** — Preferred URL when many URLs share content.

### References

- [The Anatomy of a Large-Scale Hypertextual Web Search Engine](https://research.google/pubs/the-anatomy-of-a-large-scale-hypertextual-web-search-engine/) — Brin & Page (1998), the original Google paper.
- [The PageRank Citation Ranking](http://ilpubs.stanford.edu:8090/422/) — Page, Brin, Motwani, Winograd (Stanford TR 1999-66).
- [Bigtable: A Distributed Storage System for Structured Data](https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/) — Chang et al., OSDI 2006.
- [Large-scale Incremental Processing Using Distributed Transactions and Notifications](https://research.google/pubs/large-scale-incremental-processing-using-distributed-transactions-and-notifications/) — Peng & Dabek, OSDI 2010 (the Percolator paper, foundation of Caffeine).
- [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) — Dean & Barroso, CACM 2013.
- [Detecting Near-Duplicates for Web Crawling](https://research.google.com/pubs/archive/33026.pdf) — Manku, Jain & Das Sarma, WWW 2007.
- [BERT: Pre-training of Deep Bidirectional Transformers](https://arxiv.org/abs/1810.04805) — Devlin et al.
- [Web Search for a Planet — The Google Cluster Architecture](https://research.google/pubs/web-search-for-a-planet-the-google-cluster-architecture/) — Barroso, Dean, Hölzle, IEEE Micro 2003.
- [How Search Works](https://www.google.com/search/howsearchworks/) — Google official documentation.
- [Google Search Ranking Systems Guide](https://developers.google.com/search/docs/appearance/ranking-systems-guide) — Search Central, official ranking system documentation.
- [The ABCs of spelling in Google Search](https://blog.google/products-and-platforms/products/search/abcs-spelling-google-search/) — Pandu Nayak, March 2021.
- [Understanding searches better than ever before](https://blog.google/products-and-platforms/products/search/search-language-understanding-bert/) — Pandu Nayak, October 2019 (BERT in Search).
- [MUM: A new AI milestone for understanding information](https://blog.google/products-and-platforms/products/search/introducing-mum/) — Prabhakar Raghavan, May 2021.
- [A peek behind Colossus, Google's file system](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system) — Hildebrand & Serenyi, April 2021.
- [How Colossus optimizes data placement for performance](https://cloud.google.com/blog/products/storage-data-transfer/how-colossus-optimizes-data-placement-for-performance) — Google Cloud Blog, March 2025.
- [RFC 9309 — Robots Exclusion Protocol](https://datatracker.ietf.org/doc/html/rfc9309) — IETF, September 2022.
- [Distributed indexing — Introduction to Information Retrieval](https://nlp.stanford.edu/IR-book/html/htmledition/distributed-indexing-1.html) — Manning, Raghavan, Schütze.
- [How AI powers great search results](https://blog.google/products-and-platforms/products/search/how-ai-powers-great-search-results/) — Pandu Nayak, February 2022; describes neural matching as the retrieval-side counterpart to RankBrain.
- [Phased ranking — Vespa documentation](https://docs.vespa.ai/en/ranking/phased-ranking.html) — first-phase / second-phase / global-phase, the production-engine analog of two-stage Google ranking.
- [Efficient query evaluation using a two-level retrieval process (WAND)](https://dl.acm.org/doi/10.1145/956863.956944) — Broder, Carmel, Herscovici, Soffer, Zien (CIKM 2003).
- [Reciprocal rank fusion outperforms Condorcet and individual rank learning methods](https://plg.uwaterloo.ca/~gvcormac/cormacksigir09-rrf.pdf) — Cormack, Clarke, Büttcher (SIGIR 2009).
- [Approximate Nearest Neighbor Search on High Dimensional Data — HNSW](https://arxiv.org/abs/1603.09320) — Malkov & Yashunin, 2016.

[pichai-5t-link]: https://blog.google/products/ads-commerce/ai-personalization-and-the-future-of-shopping/

[^pichai-5t]: Google, [AI, personalization and the future of shopping](https://blog.google/products/ads-commerce/ai-personalization-and-the-future-of-shopping/), March 2025: *"We already see more than 5 trillion searches on Google annually."* The daily figure of ~14 B/day is derived from that. Coverage: [Google now sees more than 5 trillion searches per year](https://searchengineland.com/google-5-trillion-searches-per-year-452928).
[^how-search-works]: Google's *Organising Information* page states the index covers *"hundreds of billions of webpages"* and is *"well over 100,000,000 gigabytes in size"* (~100 PB). [How Search Works — Organising information](https://www.google.com/search/howsearchworks/how-search-works/organizing-information/).
[^msmm]: Google's *Milliseconds Make Millions* report quantifies how a 0.1 s site speed delta moves funnel and revenue metrics. [Think with Google PDF](https://www.thinkwithgoogle.com/_qs/documents/9757/Milliseconds_Make_Millions_report_hQYAbZJ.pdf).
[^colossus]: Many Colossus filesystems hold multiple exabytes; at least two specific ones exceed 10 EB. See [How Colossus optimizes data placement for performance](https://cloud.google.com/blog/products/storage-data-transfer/how-colossus-optimizes-data-placement-for-performance) (March 2025) and [A peek behind Colossus](https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system) (April 2021).
[^percolator]: Peng & Dabek, *Large-scale Incremental Processing Using Distributed Transactions and Notifications*, OSDI 2010 — the Percolator paper. Caffeine is the indexing system built on Percolator. The paper reports 50% lower average doc age and ~100× per-doc latency improvement vs the prior MapReduce-based system, at roughly twice the resource use for the same crawl rate. [Google Research](https://research.google/pubs/large-scale-incremental-processing-using-distributed-transactions-and-notifications/).
[^iir-distributed]: Manning, Raghavan & Schütze, *Introduction to Information Retrieval*, §4.4 *Distributed indexing*. [Stanford NLP](https://nlp.stanford.edu/IR-book/html/htmledition/distributed-indexing-1.html).
[^simhash]: Manku, Jain & Das Sarma, *Detecting Near-Duplicates for Web Crawling*, WWW 2007. 64-bit fingerprint, Hamming distance threshold `k ≤ 3` validated for an 8-billion-page corpus. [Google Research PDF](https://research.google.com/pubs/archive/33026.pdf).
[^bert]: Pandu Nayak, *Understanding searches better than ever before*, October 25 2019. Initial impact: ~1 in 10 English US queries; later expanded to 70+ languages. [Google Blog](https://blog.google/products-and-platforms/products/search/search-language-understanding-bert/).
[^mum]: Prabhakar Raghavan, *MUM: A new AI milestone for understanding information*, May 18 2021. MUM ships behind specific features rather than as a single ranking switchover. [Google Blog](https://blog.google/products-and-platforms/products/search/introducing-mum/).
[^pagerank]: Page, Brin, Motwani & Winograd, *The PageRank Citation Ranking: Bringing Order to the Web*, Stanford InfoLab Technical Report 1999-66. Damping factor `d = 0.85`. [Stanford InfoLab](http://ilpubs.stanford.edu:8090/422/).
[^tail]: Jeffrey Dean & Luiz André Barroso, *The Tail at Scale*, Communications of the ACM 56(2), February 2013. Hedged + tied requests as the canonical tail-latency mitigations for large fan-out services. [Google Research](https://research.google/pubs/the-tail-at-scale/).
[^spell]: Pandu Nayak, *The ABCs of spelling in Google Search*, March 29 2021. Deep neural network with > 680 million parameters, executes in under two milliseconds. [Google Blog](https://blog.google/products-and-platforms/products/search/abcs-spelling-google-search/).
[^ranking-howsearchworks]: Google's *Ranking Results* page describes the ranking systems as looking at *"many factors and signals"* across meaning, relevance, quality, usability and context. [How Search Works — Ranking Results](https://www.google.com/intl/en_us/search/howsearchworks/how-search-works/ranking-results/). The Search Central *Ranking Systems Guide* enumerates notable named systems (BERT, deduplication, etc.; the helpful content system is listed as folded into core ranking in March 2024). [Search Central](https://developers.google.com/search/docs/appearance/ranking-systems-guide).
[^vespa-phased]: Vespa documents *phased ranking* — `first-phase` over all retrieved hits on content nodes, `second-phase` over top-K locally, and a stateless `global-phase` over the merged top-K — as the canonical production pattern. [Vespa — Phased Ranking](https://docs.vespa.ai/en/ranking/phased-ranking.html).
[^how-ai-search]: Pandu Nayak, *How AI powers great search results*. Names neural matching (2018) as a retrieval-side neural system distinct from RankBrain. [Google Blog](https://blog.google/products-and-platforms/products/search/how-ai-powers-great-search-results/).
[^sej-neural-matching]: Search Engine Journal's summary of Google Search Liaison's explanation of the two systems. [Google Explains the Difference Between Neural Matching and RankBrain](https://www.searchenginejournal.com/google-explains-the-difference-between-neural-matching-and-rankbrain/299713/).
[^iir-tiers]: Manning, Raghavan & Schütze, [Tiered indexes](https://nlp.stanford.edu/IR-book/html/htmledition/tiered-indexes-1.html), *Introduction to Information Retrieval*.
[^iir-frontier]: Manning, Raghavan & Schütze, [The URL frontier](https://nlp.stanford.edu/IR-book/html/htmledition/the-url-frontier-1.html), *Introduction to Information Retrieval*.
[^norvig]: Peter Norvig, [How to Write a Spelling Corrector](https://norvig.com/spell-correct.html).
[^dean-wsdm]: Jeffrey Dean, [Challenges in Building Large-Scale Information Retrieval Systems](https://static.googleusercontent.com/media/research.google.com/en//people/jeff/WSDM09-keynote.pdf), WSDM 2009 keynote slides.
[^pregel]: Malewicz et al., [Pregel: A System for Large-Scale Graph Processing](https://research.google/pubs/pregel-a-system-for-large-scale-graph-processing/), SIGMOD 2010.
[^wand]: Broder, Carmel, Herscovici, Soffer, Zien, [Efficient query evaluation using a two-level retrieval process](https://dl.acm.org/doi/10.1145/956863.956944), CIKM 2003.
[^ai-guide]: Google Search Central, [guide to generative AI features in Search](https://developers.google.com/search/docs/fundamentals/ai-optimization-guide).
[^js-seo]: Google Search Central, [JavaScript SEO basics](https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics).
[^sitemaps]: Google Search Central, [Build and submit a sitemap](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap).
[^cluster]: Barroso, Dean & Hölzle, [Web Search for a Planet: The Google Cluster Architecture](https://research.google/pubs/web-search-for-a-planet-the-google-cluster-architecture/), IEEE Micro 2003.
[^anatomy]: Brin & Page, *The Anatomy of a Large-Scale Hypertextual Web Search Engine*, WWW 1998 — §4 *System Anatomy* describes the per-term *barrels* (short + full inverted indexes), `docID`-ordered posting lists, hit lists with position/font/capitalisation, and "fancy hits" for anchor / title text. [Google Research](https://research.google/pubs/the-anatomy-of-a-large-scale-hypertextual-web-search-engine/).
