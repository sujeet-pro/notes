---
title: "Design Search Autocomplete: Prefix Matching at Scale"
description: "Building a search autocomplete that returns ranked suggestions inside the typing cadence — trie-based prefix matching with pre-computed top-K, dual-path indexing for trending queries, layered caching, and the ARIA combobox contract on the client."
date: 2026-04-24
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", architecture, "data-structures", algorithms, performance, caching, frontend, accessibility]
---
# Design Search Autocomplete: Prefix Matching at Scale

A reference for query autocomplete (typeahead): the prefix data structures that determine the latency floor, the dual-path indexing that keeps suggestions fresh, the cache hierarchy that absorbs traffic, and the [WAI-ARIA combobox contract](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/) the UI must honor. The article is opinionated about one architecture (in-memory trie with pre-computed top-K) because it is the classic pattern for very high-traffic query suggestion; the [Elasticsearch completion suggester](https://www.elastic.co/search-labs/blog/elasticsearch-autocomplete-search) is covered as the managed-infrastructure alternative.

```mermaid
%% Diagram: High-level autocomplete architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Client["Client Layer"]
        Browser[Browser Cache<br/>1h TTL]
        Debounce[Debounce ~200ms]
    end

    subgraph Edge["Edge Layer"]
        CDN[CDN / Edge Cache<br/>P99 less than 5ms]
    end

    subgraph API["API Layer"]
        LB[Load Balancer]
        Gateway[API Gateway]
    end

    subgraph Suggestion["Suggestion Service"]
        Router[Shard Router]
        subgraph Shards["Trie Shards"]
            S1[Shard A-F]
            S2[Shard G-M]
            S3[Shard N-S]
            S4[Shard T-Z]
        end
        Ranker[Ranking Service]
    end

    subgraph Data["Data Layer"]
        Redis[(Redis Cache<br/>Hot Prefixes)]
        TrieStore[(Trie Snapshots<br/>S3 / HDFS)]
    end

    subgraph Pipeline["Indexing Pipeline"]
        Logs[Query Logs]
        Kafka[Kafka Stream]
        Builder[Trie Builder<br/>Weekly + Hot Updates]
    end

    Browser --> Debounce --> CDN --> LB --> Gateway
    Gateway --> Router
    Router --> S1 & S2 & S3 & S4
    S1 & S2 & S3 & S4 --> Ranker
    S1 & S2 & S3 & S4 -.-> Redis
    Ranker --> Gateway

    Logs --> Kafka --> Builder
    Builder --> TrieStore
    TrieStore -.-> S1 & S2 & S3 & S4
```

*High-level autocomplete architecture: client debouncing feeds through CDN and Redis cache layers to sharded in-memory trie services. A separate batch + streaming pipeline rebuilds tries from query logs.*

## Mental model

Autocomplete is a **prefix-completion problem** under a hard latency budget. Seven ideas drive every design decision:

- **Perceived latency caps the budget.** The product target is the keystroke cadence — typing at ~150ms between keys means a P99 of ~100ms keeps the dropdown visually inside the typing rhythm. Anything past ~250ms reads as lag.
- **The data structure sets the latency floor.** A [trie](https://en.wikipedia.org/wiki/Trie) gives `O(p)` prefix lookup where `p` is the prefix length, independent of corpus size. Lucene's [Finite State Transducer (FST)](https://blog.mikemccandless.com/2010/12/using-finite-state-transducers-in.html) compresses the same shape further by sharing prefixes *and* suffixes and storing the result as a packed byte array for in-memory serving[^fst-bytes].
- **Pre-computed top-K eliminates query-time ranking for candidate generation.** Each node stores the K best completions of its prefix. Candidate generation becomes pure traversal — no sort, no subtree walk.
- **Top-N is two stages.** Cheap candidate generation (top-K from the trie/FST) feeds an expensive reranker that adds personalization, freshness, and click-through signals on the few hundred candidates returned, not on the corpus.
- **Typo tolerance is bounded.** Lucene-family engines cap edit distance at 2 and intersect a [Levenshtein automaton](https://en.wikipedia.org/wiki/Levenshtein_automaton) with the prefix index, not BK-trees, because the automaton prunes the index instead of measuring distance per term.
- **Freshness comes from a dual path.** Weekly batch rebuilds give stable, well-ranked indexes; streaming hot updates merge trending queries within minutes.
- **Client-side debouncing is mandatory, not optional.** Without it, typing `javascript` at normal speed fires ~10 requests in 1.5 seconds. With a debounce of about 200ms[^debounce] you fire ~1, and an `AbortController` cancels the previous request when the user types again.

The fundamental trade-off is **latency vs. relevance**. Pre-computed suggestions are fast but stale; real-time ranking is fresh but slow. Production systems layer both.

[^fst-bytes]: Mike McCandless's [Using Finite State Transducers in Lucene](https://blog.mikemccandless.com/2010/12/using-finite-state-transducers-in.html) describes the incremental, sorted-input FST construction algorithm and the packed byte-array layout that Lucene uses for its terms index; the suggester family (`AnalyzingSuggester`, `WFSTCompletionLookup`, `FSTCompletion`) builds on the same FST implementation.

[^debounce]: Algolia's [autocomplete debouncing guide](https://www.algolia.com/doc/ui-libraries/autocomplete/guides/debouncing-sources) calls 200 ms the preferred delay and warns that delays over 300 ms start degrading the experience.

## Requirements

### Functional requirements

| Requirement                               | Priority | Notes                      |
| ----------------------------------------- | -------- | -------------------------- |
| Return suggestions for partial query      | Core     | Primary feature            |
| Rank by relevance (popularity, freshness) | Core     | Not just alphabetical      |
| Support trending / breaking queries       | Core     | News events, viral content |
| Personalized suggestions                  | Extended | Based on user history      |
| Spell correction / fuzzy matching         | Extended | Handle typos               |
| Multi-language support                    | Extended | Unicode, RTL scripts       |

**Out of scope**: full document search (separate system), voice input, image search.

### Non-functional requirements

| Requirement          | Target                | Rationale                                                 |
| -------------------- | --------------------- | --------------------------------------------------------- |
| Latency              | P99 < 100ms           | Stays inside one keystroke at typical cadence (~150ms)    |
| Availability         | 99.99%                | User-facing; outages affect search engagement immediately |
| Throughput           | 1.2M QPS peak         | See scale estimation                                       |
| Suggestion freshness | < 1 hour for trending | Breaking news must surface quickly                        |
| Consistency          | Eventual (< 5 min)    | Strong consistency is unnecessary for suggestions         |

### Scale estimation

> [!NOTE]
> The numbers below are illustrative defaults at "Google-scale". Substitute your real DAU and query rates before sizing infrastructure.

**Assumptions:**

- Daily Active Users (DAU): 1 billion
- Searches per user per day: 5
- Characters per search: 20 average
- Autocomplete trigger: every 2-3 characters past the minimum prefix

**Traffic:**

```text
Queries/day = 1B users × 5 searches × (20 chars / 3 chars per trigger)
            = 1B × 5 × 7 triggers
            ≈ 35 billion autocomplete requests/day

QPS average ≈ 35B / 86,400  ≈ 405K QPS
QPS peak (3×) ≈ 1.2M QPS
```

**Storage (rough):**

```text
Unique queries indexed: ~1B (typical query-log distribution)
Average query length:   25 bytes
Metadata per query:     16 bytes (score, timestamp)

Raw storage: 1B × 41 bytes ≈ 41 GB
Trie overhead (pointers, node structure): 3-5×
Trie storage per replica: ~125-200 GB
```

That figure excludes the top-K lists. Ten 4-byte IDs per node is another 40 B, and a billion queries produce billions of nodes. In practice, use a radix (path-compressed) trie, store IDs rather than strings, and stop materialising top-K for nodes with only a few descendants.

**Bandwidth:**

```text
Request size:  ~50 bytes  (prefix + metadata)
Response size: ~500 bytes (10 suggestions with metadata)

Ingress: 1.2M QPS × 50 B  ≈ 60 MB/s
Egress:  1.2M QPS × 500 B ≈ 600 MB/s
```

## Design paths

### Path A — Trie with pre-computed top-K

**Best when:**

- Suggestion corpus is bounded (millions to low billions of unique queries)
- Latency target is sub-50ms P99
- Ranking signals are mostly stable popularity-based

**Architecture:**

- In-memory tries sharded by prefix range
- Top-K suggestions pre-computed at every node during the index build
- Weekly full rebuilds + sub-hour delta updates for trending queries

**Trade-offs:**

- Sub-10ms query latency is achievable; query is pure traversal with no sort
- Predictable, consistent performance regardless of prefix popularity
- High memory footprint (every replica holds the full shard)
- Freshness limited by the rebuild + delta cadence
- Personalization requires a separate lookup pass

**Real-world reference:** Bing [described](https://blogs.bing.com/search/March-2013/A-Deeper-Look-at-Autosuggest) serving Autosuggest from a trie in 2013.

### Path B — Inverted index with completion suggester

**Best when:**

- Corpus is large and dynamic (e-commerce catalogs, document search)
- You need flexible query types (prefix, infix, fuzzy)
- You already operate Elasticsearch / OpenSearch

**Architecture:**

- Elasticsearch [completion suggester](https://www.elastic.co/search-labs/blog/elasticsearch-autocomplete-search) backed by a Lucene FST per segment
- Edge n-gram tokenization for flexible matching
- Real-time indexing via Kafka

**Trade-offs:**

- Flexible query types and built-in fuzzy matching
- Near-real-time updates without full rebuilds
- Sharding and replication built into the engine
- Higher latency than a custom trie (roughly 10-30ms)
- Index size with `edge_ngram` can be many times larger than with the default analyzer (one user reported **~15-17×**)[^esngram]
- Operational complexity of an Elasticsearch cluster

**Real-world reference:** LinkedIn's [Cleo](https://www.linkedin.com/blog/engineering/open-source/cleo-open-source-technology-behind-linkedins-typeahead-search) typeahead library uses an inverted index with per-document Bloom filters rather than a trie. It returned generic typeahead results in under 1 ms within a cluster; network-personalised typeahead ran against a 15 ms timeout that members with very large networks could hit, and the aggregator averaged about 20-25 ms[^cleo].

[^cleo]: LinkedIn's [Cleo announcement](https://www.linkedin.com/blog/engineering/open-source/cleo-open-source-technology-behind-linkedins-typeahead-search) describes the design (inverted index or adjacency list, Bloom filter, forward index, external scores). The latency figures come from the archived [Cleo project page](https://web.archive.org/web/20131107182533/http://sna-projects.com/cleo/).

[^esngram]: This ratio is one user's report in an [Elastic Discuss thread on completion suggester + edge n-gram size](https://discuss.elastic.co/t/why-completion-suggester-with-edge-ngram-analyzer-takes-15-to-17-times-more-index-size-as-compared-to-default/133467) (about 3 GB with the default analyzer vs. 50 GB with n-grams), not a benchmark; the inflation is driven by `edge_ngram` emitting one token per prefix length per term, not by the suggester itself.

### Path comparison

| Factor               | Path A — trie                | Path B — inverted index            |
| -------------------- | ---------------------------- | ---------------------------------- |
| Query latency (estimate) | <10ms                    | 10-30ms                            |
| Memory efficiency    | Lower (pointer overhead)     | Higher (FST compression)           |
| Update latency       | Minutes (hot merge), full rebuild weekly | Seconds (next refresh) |
| Fuzzy matching       | Requires separate structure  | Native (`fuzziness` param)         |
| Sharding complexity  | Manual prefix-based          | Built-in                           |
| Operational overhead | Custom infrastructure        | Managed service available          |
| Best for             | High-QPS generic suggestions | Dynamic catalogs, flexible queries |

### Comparable systems in production

Before committing to a build, look at the existing engines that have already absorbed the design pressure of multi-tenant autocomplete at scale.

| System              | Index data structure                                              | Storage           | Typo tolerance                                                                                              | Notes                                                                                                                                                                                                                                                                                       |
| ------------------- | ----------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Lucene / ES / OpenSearch** | FST per Lucene segment (`NRTSuggester` behind the completion suggester) | Memory + disk     | Levenshtein automaton intersected with the FST; max edit distance 2                                         | Near-real-time: deleted documents are filtered out, and their FST entries are reclaimed on segment merge[^es-merge].                                                                                                                                                                                            |
| **Algolia**         | Custom radix-tree inverted index built in C++ as an NGINX module  | RAM-first, SSD-backed | Damerau-Levenshtein, up to 2 typos (a typo on the first letter counts double)[^algolia-typo]                              | Indexing and search run as separate processes with different `nice` priorities so writes never starve reads[^algolia-arch]. Replicated across ≥3 servers per cluster.                                                                                                                       |
| **Typesense**       | Adaptive Radix Tree (ART) per field                               | RAM index; raw data on disk (RocksDB) | Edit-distance based, up to 2 typos; configurable per query                                             | On restart, nodes return `503` until the in-memory index is rebuilt from disk[^typesense-arch].                                                                                                                                                                                             |
| **Meilisearch**     | Inverted index with proximity and prefix postings                 | Memory-mapped LMDB | Levenshtein with a per-token bound (1 typo for ≥5 chars, 2 typos for ≥9 chars)                              | Ranks via an ordered list of *ranking rules* (by default: words, typo, proximity, attribute rank, sort, word position, exactness) where each later rule only breaks ties from the previous one.                                                                                                                             |
| **Bing Autosuggest** | Trie of previously entered searches (as described in 2013)        | Not disclosed     | Not disclosed                                                                                               | Suddenly popular queries entered the trie within 5-15 minutes[^bing-autosuggest].                                                                                                                                                                      |

If your corpus and traffic look anything like the assumptions above, the buy-vs-build trade is real. Build a custom trie service when you need sub-10ms P99 with a static schema, you already operate the streaming + batch infra, and you can amortize the engineering cost across many surfaces. Otherwise, start on Algolia or a managed Elasticsearch / OpenSearch and re-evaluate when latency or per-query cost becomes the binding constraint.

[^es-merge]: The Elasticsearch [completion suggester reference](https://www.elastic.co/docs/reference/elasticsearch/rest-apis/search-suggesters) states that suggestions are near-real-time and that deleted documents are never shown.
[^algolia-typo]: See Algolia's [Typo tolerance guide](https://algolia.com/doc/guides/managing-results/optimize-search-results/typo-tolerance) — the engine uses Damerau-Levenshtein (insertions, deletions, substitutions, transpositions) and bounds tolerance by query length and configuration.
[^algolia-arch]: Algolia's engineering posts [Inside the Algolia Engine, Part 1](https://www.algolia.com/blog/engineering/inside-the-algolia-engine-part-1-indexing-vs-search) and [Part 2](https://www.algolia.com/blog/engineering/inside-the-algolia-engine-part-2-the-indexing-challenge-of-instant-search) describe the indexing-vs-search process split and the radix-tree inverted index built with bounded RAM. The C++ module embedded in NGINX is described in [The Architecture of Algolia's Distributed Search Network](https://highscalability.com/the-architecture-of-algolias-distributed-search-network/).
[^typesense-arch]: Typesense's [Query Suggestions](https://typesense.org/docs/guide/query-suggestions.html) and [FAQ](https://typesense.org/docs/guide/faqs.html) document the in-memory index, the rebuild from the on-disk copy on restart, and the optional `infix` mode. The [ART implementation](https://github.com/typesense/typesense/blob/master/include/art.h) and [RocksDB store](https://github.com/typesense/typesense/blob/master/include/store.h) are visible in the source.
[^bing-autosuggest]: The 2013 Bing Search Blog post [A Deeper Look at Autosuggest](https://blogs.bing.com/search/March-2013/A-Deeper-Look-at-Autosuggest) describes the trie and the 5-15 minute insertion window. It is a dated description; current internals may differ.

### Article focus

The rest of this article goes deep on **Path A**: it is the classic architecture for generic query suggestion, it exposes the prefix structures that inverted-index engines use underneath (the FST in Lucene, the radix tree in Algolia, the ART in Typesense), and it is the easier way to reach sub-10ms. Path B is covered in [Elasticsearch alternative](#elasticsearch-alternative-path-b).

## High-level design

### Component overview

| Component           | Responsibility                          | Technology                |
| ------------------- | --------------------------------------- | ------------------------- |
| **API Gateway**     | Rate limiting, authentication, routing  | Kong, AWS API Gateway     |
| **Shard Router**    | Route prefix to correct trie shard      | Custom service            |
| **Trie Service**    | Serve suggestions from in-memory trie   | Custom service (Go / Rust)|
| **Ranking Service** | Re-rank with personalization signals    | Custom service            |
| **Redis Cache**     | Cache hot prefixes and user history     | Redis Cluster             |
| **Trie Builder**    | Build / update tries from query logs    | Spark / Flink             |
| **Kafka**           | Stream query logs and trending signals  | Apache Kafka              |
| **Object Storage**  | Store serialized trie snapshots         | S3, HDFS                  |

### Request flow

```mermaid
%% Diagram: Suggestion request flow with cache layering
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant CDN
    participant GW as Gateway
    participant R as Router
    participant Ca as Redis (hot)
    participant T as Trie shard
    participant Rk as Ranker

    C->>CDN: GET /suggestions?q=prog
    alt CDN hit
        CDN-->>C: 200 cached results
    else CDN miss
        CDN->>GW: forward
        GW->>R: route by prefix
        R->>Ca: lookup hot prefix
        alt Redis hit
            Ca-->>R: cached top-K
        else Redis miss
            R->>T: query shard
            T-->>R: pre-computed top-K
            R-)Ca: write-back (TTL)
        end
        R->>Rk: optional re-rank with user signals
        Rk-->>GW: ranked suggestions
        GW-->>CDN: response (Cache-Control)
        CDN-->>C: 200 results
    end
```

*Suggestion request flow: CDN check, then Redis hot-prefix cache, then sharded trie traversal, then optional personalization re-rank.*

### Sharding strategy

**Prefix-based sharding** routes queries by their first character(s):

```text
Shard 1: a-f
Shard 2: g-m
Shard 3: n-s
Shard 4: t-z
```

**Why prefix-based, not hash-based:**

1. **Locality**: related queries (`system`, `systems`, `systematic`) live on the same shard
2. **Deterministic routing**: the prefix `sys` routes to shard 3 without a directory lookup
3. **Range scans**: aggregations across prefix ranges stay on a single shard

The letter ranges above only cover English. Digits and other scripts need their own ranges, assigned by Unicode code point and sized from real traffic.

**Handling hot spots:** English letter frequency is uneven — common starting letters dominate the request mix. Three complementary mitigations:

1. **Finer granularity**: split the hottest first-letter buckets into multi-letter ranges (e.g., `s` → `sa-se`, `sf-sm`, `sn-sz`)
2. **Dynamic rebalancing**: a Shard Map Manager monitors per-shard load and adjusts ranges
3. **Replication**: more replicas for hot shards

> [!TIP]
> If you need exact sharding numbers for a planning doc, derive them from your own query log distribution rather than published English-letter frequencies — search traffic is heavily skewed by your product's vocabulary (brand names, SKUs, popular topics).

## API design

### Suggestion endpoint

```text
GET /api/v1/suggestions?q={prefix}&limit={n}&lang={code}
```

**Request parameters:**

| Parameter | Type   | Required | Default | Description                        |
| --------- | ------ | -------- | ------- | ---------------------------------- |
| `q`       | string | Yes      | —       | Query prefix (min 2 chars)         |
| `limit`   | int    | No       | 10      | Max suggestions (1-20)             |
| `lang`    | string | No       | `en`    | Language code (ISO 639-1)          |
| `user_id` | string | No       | —       | For personalized suggestions       |
| `context` | string | No       | —       | Search context (web, images, news) |

**Response (200 OK):**

```json
{
  "query": "prog",
  "suggestions": [
    {
      "text": "programming",
      "score": 0.95,
      "type": "query",
      "metadata": { "category": "technology", "trending": false }
    },
    {
      "text": "progress",
      "score": 0.87,
      "type": "query",
      "metadata": { "category": "general", "trending": false }
    },
    {
      "text": "program download",
      "score": 0.82,
      "type": "query",
      "metadata": { "category": "technology", "trending": true }
    }
  ],
  "took_ms": 8,
  "cache_hit": false
}
```

**Error responses:**

| Status | Condition                   | Body                                             |
| ------ | --------------------------- | ------------------------------------------------ |
| 400    | Prefix too short (<2 chars) | `{"error": "prefix_too_short", "min_length": 2}` |
| 429    | Rate limit exceeded         | `{"error": "rate_limited", "retry_after": 60}`   |
| 503    | Service overloaded          | `{"error": "service_unavailable"}`               |

Count prefix length in code points, not bytes, and allow a single character for scripts such as Chinese where one character is already a meaningful query.

**Rate limits:**

- Anonymous: 100 requests / minute / IP
- Authenticated: 1000 requests / minute / user
- Burst: 20 requests / second max

### Response optimization

**Compression**: enable gzip or Brotli for JSON responses. A typical 10-suggestion payload is only ~500 bytes, so set the minimum-size threshold below that (many setups skip responses under ~1KB); expect a modest saving.

**Cache headers** (per [RFC 9111](https://www.rfc-editor.org/rfc/rfc9111)):

```http
Cache-Control: public, max-age=3600, s-maxage=300
ETag: "a1b2c3d4"
Vary: Accept-Encoding, Accept-Language
```

Responses that depend on the user (`user_id` or authentication) must instead be `Cache-Control: private` or `no-store`, so a shared cache never serves one user's suggestions to another.

The browser's `max-age` is the longest staleness in the chain. If trending terms or takedowns must show up sooner than an hour, shorten it.

**Pagination** is intentionally not supported. Autocomplete is a bounded result set (≤20). If the user wants more, they should submit the full search.

## Data modeling

### Trie node structure

```typescript
interface TrieNode {
  children: Map<string, TrieNode>  // character → child node
  isEndOfWord: boolean
  topSuggestions: Suggestion[]     // pre-computed top-K
  frequency: number                // aggregate frequency for this prefix
}

interface Suggestion {
  text: string                     // full query text
  score: number                    // normalized relevance score [0, 1]
  frequency: number                // raw query count
  lastUpdated: number              // unix timestamp
  trending: boolean                // recently spiking
  metadata: {
    category?: string
    language: string
  }
}
```

### Storage schema

**Query log (Kafka topic `query-logs`):**

```json
{
  "query": "programming tutorials",
  "timestamp": 1706918400,
  "user_id": "u123",
  "session_id": "s456",
  "result_clicked": true,
  "position_clicked": 2,
  "locale": "en-US",
  "platform": "web"
}
```

**Aggregated query stats (Redis hash):**

```redis
HSET "query:programming tutorials" \
  frequency 1542389 \
  last_seen 1706918400 \
  trending 0 \
  category technology
```

**Trie snapshot (S3 / HDFS):**

```text
s3://autocomplete-data/tries/
  └── 2024-02-03/
      ├── shard-a-f.trie.gz      (~8 GB compressed)
      ├── shard-g-m.trie.gz      (~6 GB compressed)
      ├── shard-n-s.trie.gz      (~10 GB compressed)
      ├── shard-t-z.trie.gz      (~6 GB compressed)
      └── manifest.json
```

### Storage selection

| Data             | Store              | Rationale                                        |
| ---------------- | ------------------ | ------------------------------------------------ |
| Live trie        | In-memory (custom) | Sub-ms traversal required                        |
| Hot prefix cache | Redis Cluster      | <1ms lookups, TTL support                        |
| Query logs       | Kafka → S3         | Streaming ingestion, durable storage             |
| Trie snapshots   | S3 / HDFS          | Large files, versioned, cross-region replication |
| User history     | DynamoDB / Cassandra | Key-value access, high write throughput        |
| Trending signals | Redis Sorted Set   | Real-time top-K with scores                      |

## Low-level design

### Trie implementation

**Children: hash map vs. array.**

| Approach   | Lookup   | Memory            | Best for                |
| ---------- | -------- | ----------------- | ----------------------- |
| Array[26]  | O(1)     | 26 pointers/node  | Dense tries, ASCII only |
| Array[128] | O(1)     | 128 pointers/node | Full ASCII              |
| HashMap    | O(1) avg | Variable          | Sparse tries, Unicode   |

**Chosen: HashMap** because:

1. Unicode support is required (multi-language)
2. Most nodes have <5 children (sparse trie)
3. Modern hash maps approach constant-time lookup

> [!NOTE]
> When memory is the binding constraint and the dictionary is mostly static, swap the hash-map trie for a [DAWG](https://en.wikipedia.org/wiki/Deterministic_acyclic_finite_state_automaton) (which merges identical suffixes), a [MARISA-trie](http://www.s-yata.jp/marisa-trie/docs/readme.en.html) (recursive Patricia tries with succinct encoding), a [ternary search tree](https://en.wikipedia.org/wiki/Ternary_search_tree) (one character per node, three-way branching — denser than a hash-map trie when the alphabet is sparse), or Lucene's FST (covered next).

```go title="trie.go" collapse={1-14}
package autocomplete

import "sort"

const TopK = 10

type Suggestion struct {
	Text      string
	Score     float64
	Frequency int64
	Trending  bool
}

// Fields are exported because encoding/gob skips unexported ones (see Serialize).
type TrieNode struct {
	Children       map[rune]*TrieNode
	Term           *Suggestion // set when a query ends at this node
	TopSuggestions []Suggestion
}

func (t *TrieNode) Search(prefix string) []Suggestion {
	node := t
	for _, char := range prefix {
		child, ok := node.Children[char]
		if !ok {
			return nil
		}
		node = child
	}
	return node.TopSuggestions
}

func (t *TrieNode) Insert(s Suggestion) {
	node := t
	for _, char := range s.Text {
		child, ok := node.Children[char]
		if !ok {
			if node.Children == nil {
				node.Children = make(map[rune]*TrieNode)
			}
			child = &TrieNode{}
			node.Children[char] = child
		}
		node = child
	}
	node.Term = &s
}

// BuildTopK fills TopSuggestions bottom-up, at index time. Safe to run twice.
func (t *TrieNode) BuildTopK() {
	var candidates []Suggestion
	if t.Term != nil {
		candidates = append(candidates, *t.Term)
	}
	for _, child := range t.Children {
		child.BuildTopK()
		candidates = append(candidates, child.TopSuggestions...)
	}

	sort.Slice(candidates, func(i, j int) bool {
		if candidates[i].Score != candidates[j].Score {
			return candidates[i].Score > candidates[j].Score
		}
		return candidates[i].Text < candidates[j].Text // stable across builds
	})
	if len(candidates) > TopK {
		candidates = candidates[:TopK]
	}
	// copy, so the node does not pin the large backing array
	t.TopSuggestions = append([]Suggestion(nil), candidates...)
}
```

There are no locks because a serving trie is never mutated. `Insert` and `BuildTopK` run on a trie that is not yet taking traffic, and the new root is published with an atomic pointer swap (`atomic.Pointer[TrieNode]`). A hot update copies the nodes along the updated query's path, recomputes their top-K, and swaps the root.

### Why pre-compute top-K at every node

Without pre-computation, returning suggestions for the prefix `p` requires traversing the entire subtree below the `p` node — potentially millions of descendants. With pre-computed top-K, the query is bounded by the prefix length:

- Query time: `O(p)` where `p` is the prefix length
- No subtree traversal at query time
- Predictable latency, regardless of how popular the prefix is

The trade is build time. Top-K must propagate up the trie post-order during the index build, but the build runs offline; the query path is the one that has to fit in 100ms.

```mermaid
%% Diagram: Trie nodes carry pre-computed top-K so the query is pure traversal
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Root["root<br/>topK: the, to, you, ..."]
    P["p<br/>topK: programming, progress, ..."]
    PR["pr<br/>topK: programming, progress, ..."]
    PRO["pro<br/>topK: programming, progress, project, ..."]
    PROG["prog<br/>topK: programming, progress, ..."]
    PROGR["progr<br/>topK: programming, progressive, ..."]
    Q["q<br/>topK: queen, query, ..."]
    OTHER["...other roots..."]

    Root --> P
    Root --> Q
    Root --> OTHER
    P --> PR
    PR --> PRO
    PRO --> PROG
    PROG --> PROGR

    Result["Query: prog<br/>O(p) traversal, return PROG.topK directly"]
    PROG -.-> Result

```

*Trie nodes carry pre-computed top-K so a query for 'prog' is just four hops down the spine; the node returns its stored top-K with no subtree walk.*

### FST: prefix + suffix sharing for in-memory dictionaries

A plain trie shares prefixes; a DAWG also shares suffixes; an FST does both *and* annotates each transition with an output value (a weight, a posting offset, an ordinal). Lucene's FST is the canonical implementation: built incrementally from sorted input, minimised on the fly, and serialized as a compact packed byte array[^fst-bytes].

```mermaid
%% Diagram: FST sharing both prefixes and suffixes (vs a plain trie)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Trie["Trie (prefix sharing only)"]
        direction LR
        T0((0)) -->|t| T1((1))
        T1 -->|e| T2((2))
        T2 -->|n| T3(((3)))
        T3 -->|s| T4(((4)))
        T2 -->|a| T5(((5)))
        T5 -->|s| T6(((6)))
    end

    subgraph FST["FST (prefix + suffix sharing)"]
        direction LR
        F0((0)) -->|t / +1| F1((1))
        F1 -->|e / +0| F2((2))
        F2 -->|n / +5| F3(((3)))
        F2 -->|a / +2| F3
        F3 -->|s / +1| F4(((4)))
    end

```

*Trie vs. FST for `ten`, `tens`, `tea`, `teas`: the FST also shares suffixes. Lucene uses FSTs for its terms index and the completion suggester.*

What this buys in production:

- **Memory.** Sharing suffixes can shrink a natural-language term dictionary substantially compared with a hash-map trie.
- **Cache locality.** Traversal walks contiguous bytes; modern CPUs prefetch well across the FST's packed representation.
- **Composability with automata.** Lucene's suggest module (`FSTUtil`) can intersect an FST with an arbitrary `Automaton` to enumerate matching paths without scanning every term; `FuzzyQuery` applies the same idea to the terms dictionary[^fst-fuzzy].

> [!IMPORTANT]
> FSTs are **immutable** once built. Updates require rebuilding the affected segment (Lucene's strategy) or atomically swapping the active FST (the suggester pattern). Plan your refresh cadence accordingly — there is no in-place update.

[^fst-fuzzy]: Mike McCandless's [Lucene's FuzzyQuery is 100 times faster in 4.0](https://blog.mikemccandless.com/2011/03/lucenes-fuzzyquery-is-100-times-faster.html) walks through the switch from a per-term Levenshtein scan to a Levenshtein-automaton intersection over the term FST.

### Typo tolerance

A user typing `progrmming` should still see `programming`. There are three common techniques; the choice depends on corpus size, latency budget and how dynamic the dictionary is.

| Technique                    | Index cost                    | Query cost                                      | Best for                                                                          |
| ---------------------------- | ----------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------- |
| **Character n-gram overlap** | Several postings per term     | Union the postings, then verify edit distance   | Engines with an inverted index and no automaton support                           |
| **BK-tree** (metric tree)    | One distance computation per level, per term inserted | Visits a fraction of the tree that grows quickly with `k` | Standalone spell-check dictionaries held in memory |
| **Levenshtein automaton ⊗ FST/trie** | Built per query (cheap) | Only the branches the automaton can still accept | Search engines (Lucene, Tantivy) with very large term sets |

**How Levenshtein automaton intersection works.** For a query string `q` and an edit distance `k`, build a deterministic finite automaton `A_{q,k}` that accepts every string within Levenshtein distance ≤ `k` of `q`. The states of `A_{q,k}` track `(position in q, edits used so far)`; for a fixed `k`, the number of DFA states grows only linearly with `|q|`. Then walk the FST and `A_{q,k}` in lockstep — at every FST byte, check whether `A_{q,k}` can still reach an accepting state; if not, prune the entire subtree. Lucene compiles `A_{q,k}` once and intersects it with the terms dictionary (`Terms.intersect`); this is the optimization that made `FuzzyQuery` about 100 times faster in Lucene 4.0[^fst-fuzzy].

```text
q = "prog"      k = 1
A_{q,1} accepts: prog, prod, prg, pro, progs, aprog, …  (all strings within 1 edit)
walk FST byte-by-byte; prune any path that A_{q,1} cannot complete
```

Autocomplete needs one twist: the input is an unfinished word, so a term matches if some *prefix* of it is within distance `k` of `q`. Once the automaton accepts, everything below that point in the index is a candidate. Lucene ships this as `FuzzySuggester`.

**Why not BK-trees in production search engines.** A BK-tree partitions terms by Levenshtein distance to a chosen root, then prunes by the triangle inequality. It works well for small, static, in-memory dictionaries but does not compose with prefix matching — you cannot ask "all completions of `prog` within edit distance 1" without two separate passes. The Levenshtein-automaton approach handles both in one traversal.

**Typical bounds.**

- Edit distance is capped at 2, and most engines scale it with term length, with different defaults: Elasticsearch `fuzziness: AUTO` allows 0 edits for 1-2 characters, 1 for 3-5 and 2 beyond that; Algolia allows 1 typo from 4 characters and 2 from 8; Meilisearch uses 5 and 9. Lucene's `FuzzyQuery` itself defaults to 2 edits regardless of length.
- Damerau-Levenshtein (adds transpositions) catches `progrmaming → programming` in one edit instead of two; it is the default in Lucene's `FuzzyQuery` and Algolia.
- For very short prefixes (`<3` chars) typo tolerance is usually disabled — the recall explosion is not worth it.

### Ranking algorithm

Production rankers are **two-stage**: cheap candidate generation from the trie/FST followed by an expensive reranker that runs only on the few hundred candidates returned. This keeps the prefix structure pure (no per-user state in the index) and confines all expensive features to a bounded candidate list.

```mermaid
%% Diagram: Two-stage candidate generation + reranker pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Q[Prefix q]

    subgraph CG["Candidate generation (cheap)"]
        direction TB
        TR["Trie / FST<br/>O(p) traversal"]
        FZ["Levenshtein automaton<br/>(optional, k=1)"]
        TR --> Cand["Top-K candidates<br/>K = 100-500"]
        FZ --> Cand
    end

    subgraph RR["Reranker (expensive)"]
        direction TB
        F1["Pop / freshness / trending"]
        F2["Per-(prefix, candidate) CTR"]
        F3["User signals<br/>(history, locale, device)"]
        F4["Session signals"]
        Model["LambdaMART / DeepPLTR<br/>pairwise scorer"]
        F1 --> Model
        F2 --> Model
        F3 --> Model
        F4 --> Model
    end

    TopN["Top-N suggestions<br/>N = 10"]

    Q --> CG --> Cand --> RR --> Model --> TopN

```

*Two-stage ranking: cheap candidate generation, expensive reranking on a bounded candidate set.*

**Baseline scoring formula** (the first three terms are computed at index build and stored in trie nodes; personalization needs the user, so it is added at rerank time):

```text
score = w1 × popularity + w2 × freshness + w3 × trending + w4 × personalization
```

**Default weights (generic suggestions):**

| Signal          | Weight | Calculation                                  |
| --------------- | ------ | -------------------------------------------- |
| Popularity      | 0.5    | `log(frequency) / log(max_frequency)`        |
| Freshness       | 0.2    | `max(0, 1 - days_since_last_search / 30)`    |
| Trending        | 0.2    | `1.0 if spiking else 0.0`                    |
| Personalization | 0.1    | `1.0 if in user history else 0.0`            |

> [!NOTE]
> Microsoft Research's SIGIR 2013 paper [_Learning to Personalize Query Auto-Completion_](https://www.microsoft.com/en-us/research/wp-content/uploads/2013/01/SIGIR2013-Shokouhi-PersonalizedQAC.pdf) reports that supervised, personalized rankers improve MRR by **up to ~9%** over a popularity-only baseline. Whether that is worth the latency and cache-hit cost depends on how user-specific the intent on your surface is.

**Trending detection (illustrative threshold):**

A query is considered trending when its frequency in the most recent hour exceeds 3× its average hourly frequency over the trailing week. The 3× factor and 168h window are tunable; they should be re-derived from your own query distribution.

```python title="trending.py" collapse={1-5}
import redis
from datetime import datetime, timedelta, timezone

r = redis.Redis()

def is_trending(query: str) -> bool:
    now = datetime.now(timezone.utc)
    # the {hash tag} keeps one query's buckets in one Redis Cluster slot, so MGET works
    keys = [
        f"freq:{{{query}}}:{now - timedelta(hours=i):%Y%m%d%H}"
        for i in range(169)  # this hour + the previous 168
    ]
    current, *past = (int(v or 0) for v in r.mget(keys))

    avg = sum(past) / 168
    return current > 3 * avg if avg > 0 else current > 100
```

Run this in the streaming job and let the ranker read the flag; 169 keys per candidate is too slow for the query path. Note that the current hour is incomplete, so spikes are under-detected just after the hour turns. Sliding windows of smaller buckets fix that.

### Learning to rank with click-through data

Hand-tuned weights work for the first deploy; production systems graduate to a learned reranker once they have enough click-through data. The labelled signal is implicit: when prefix `p` was shown, the user either clicked one of the suggestions or submitted a different query. Pairwise objectives turn that into training data — for every shown set, the clicked suggestion should rank higher than every unclicked one.

| Approach              | Loss                          | Trained on                                | Notes                                                                                   |
| --------------------- | ----------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------- |
| **Pairwise (LambdaMART)** | Pairwise logistic / lambda gradients | (clicked, unclicked) pairs per shown set | Mature, ships in `xgboost.XGBRanker`. Strong baseline for QAC.                          |
| **Pairwise neural (DeepPLTR)** | Pairwise hinge / cross-entropy | Same pairs over learned embeddings        | Amazon reports +3.9% offline MRR over LambdaMART and a small online GMV lift (+0.06%, p < 0.1)[^deepplt]. |
| **Listwise (DiAL)**   | α-NDCG with diversity term    | Ranked lists of candidates                | Optimises relevance and diversity simultaneously to break the popularity feedback loop[^dial]. |
| **Counterfactual LTR** | Inverse-propensity-weighted utility | Logged shown-and-clicked sets             | Corrects for the position bias and selection bias built into click logs[^cflltr].       |

**Feature families** in a typical QAC reranker:

- **Query-level**: prefix length, language, character class (Latin/CJK), is-numeric.
- **Candidate-level**: popularity (log frequency), freshness (days since last seen), edit distance from the prefix, candidate length, language match.
- **Interaction**: per-prefix CTR, per-(prefix, candidate) CTR, conversion-to-search-results ratio.
- **User-level** (when authenticated): historical CTR by category, recent searches, locale, device class.
- **Session-level**: previous prefix in this session, dwell time on previous suggestions, count of typed-and-deleted characters.

> [!IMPORTANT]
> Click-through data is heavily **position-biased** — users click position 1 far more often than position 5 even when position 5 is a better match. Always debias either by inverse-propensity weighting (counterfactual LTR), by Unbiased LambdaMART, or by sampling pairs only across positions where the swap is informative. Otherwise the model just learns to reproduce the existing ranking.

[^deepplt]: The Amazon paper [Deep Pairwise Learning To Rank For Search Autocomplete](https://arxiv.org/abs/2108.04976) describes DeepPLTR and reports offline and online A/B results against LambdaMART.
[^dial]: [Diversity Aware Listwise Ranking for Query Auto-Complete (EMNLP 2024)](https://aclanthology.org/2024.emnlp-industry.87.pdf) introduces DiAL, a listwise ranker that jointly optimises relevance and diversity.
[^cflltr]: [Counterfactual Learning To Rank for Utility-Maximizing Query Autocompletion (SIGIR 2022)](https://arxiv.org/abs/2204.10936) ranks suggestions by the quality of the search results they lead to, learned counterfactually from item feedback such as clicks and purchases.

### Elasticsearch alternative (Path B)

For teams that already operate Elasticsearch, the [completion suggester](https://www.elastic.co/search-labs/blog/elasticsearch-autocomplete-search) is a viable Path-B implementation. It stores terms in a Lucene FST built per segment.

**Index mapping:**

```json title="mapping.json"
{
  "mappings": {
    "properties": {
      "suggest": {
        "type": "completion",
        "analyzer": "simple",
        "max_input_length": 50,
        "contexts": [{ "name": "category", "type": "category" }]
      }
    }
  }
}
```

**A document.** The `weight` is the only ranking signal the suggester uses, so popularity has to be written into it:

```json title="document.json"
{
  "suggest": {
    "input": "programming",
    "weight": 1542389,
    "contexts": { "category": ["technology"] }
  }
}
```

**Query:**

```json title="query.json"
{
  "suggest": {
    "query-suggest": {
      "prefix": "prog",
      "completion": {
        "field": "suggest",
        "size": 10,
        "skip_duplicates": true,
        "fuzzy": { "fuzziness": 1 },
        "contexts": { "category": ["technology"] }
      }
    }
  }
}
```

Expect roughly 10-30ms (an estimate, against under 10ms for a custom trie), with fuzziness built in and managed offerings available.

**When to choose Elasticsearch:**

1. You already run ES for document search
2. You need fuzzy matching without standing up extra infrastructure
3. Your corpus changes frequently and you want near-real-time updates
4. The team lacks the bandwidth to operate custom trie infrastructure

> [!CAUTION]
> Deleted documents are filtered out of completion results, but their FST entries stay until a segment merge, so heavy churn costs memory. The completion suggester also matches prefixes only. For infix matches use the [`search_as_you_type`](https://www.elastic.co/docs/reference/elasticsearch/mapping-reference/search-as-you-type) field type, or [`AnalyzingInfixSuggester`](https://lucene.apache.org/core/9_0_0/suggest/org/apache/lucene/search/suggest/analyzing/AnalyzingInfixSuggester.html) if you embed Lucene.

## Frontend considerations

### Debouncing strategy

**Problem.** Without debouncing, typing `javascript` at typical speed (~150ms between keystrokes) generates 10 API requests in 1.5 seconds.

**Solution.** Debounce: send the request only after the user pauses, about 200ms[^debounce]. Pair it with an [`AbortController`](https://developer.mozilla.org/en-US/docs/Web/API/AbortController) so a late response for an old prefix never overwrites a newer one.

The delay is added to everything the user sees: a 200ms debounce on top of a 100ms p99 means suggestions can arrive 300ms after the last keystroke. If they should update *while* the user is still typing, use a shorter delay or a throttle and let caching absorb the extra requests. For CJK and other input-method typing, hold requests while composition is in progress (`compositionstart` / `compositionend`, or `event.isComposing`).

```mermaid
%% Diagram: Client debounce + AbortController sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    actor U as User
    participant I as Input
    participant D as Debouncer (200ms)
    participant A as AbortController
    participant API as Suggestion API

    U->>I: keystroke "p"
    I->>D: schedule(200ms)
    U->>I: keystroke "pr" (90ms later)
    I->>D: cancel + reschedule(200ms)
    U->>I: keystroke "pro" (90ms later)
    I->>D: cancel + reschedule(200ms)
    U->>I: keystroke "prog" (90ms later)
    I->>D: cancel + reschedule(200ms)

    Note over U,I: typing pause > 200ms

    D->>A: signal = new AbortController()
    D->>API: GET /suggestions?q=prog (signal)

    U->>I: keystroke "progr" (later)
    I->>D: schedule(200ms)
    Note over D,A: previous request still in flight
    D->>A: abort() previous request
    D->>A: new signal
    D->>API: GET /suggestions?q=progr (signal)
    API-->>D: 200 top-N
    D->>I: render top-N for "progr"
```

*Client debounce + AbortController: at most one request in flight per typing burst, and stale responses never reach the UI.*

```typescript title="useAutocomplete.ts" collapse={1-5, 35-50}
import { useState, useCallback, useRef, useEffect } from "react"

const DEBOUNCE_MS = 200
const MIN_PREFIX_LENGTH = 2

export function useAutocomplete() {
  const [query, setQuery] = useState("")
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [isLoading, setIsLoading] = useState(false)
  const abortControllerRef = useRef<AbortController | null>(null)
  const timeoutRef = useRef<number | null>(null)

  const fetchSuggestions = useCallback(async (prefix: string) => {
    abortControllerRef.current?.abort()
    const controller = new AbortController()
    abortControllerRef.current = controller

    setIsLoading(true)
    try {
      const response = await fetch(`/api/v1/suggestions?q=${encodeURIComponent(prefix)}&limit=10`, {
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`suggestions failed: ${response.status}`)
      const data = await response.json()
      setSuggestions(data.suggestions.map((s: { text: string }) => s.text))
    } catch (error) {
      if ((error as Error).name !== "AbortError") {
        console.error("Autocomplete error:", error)
      }
    } finally {
      if (abortControllerRef.current === controller) setIsLoading(false)
    }
  }, [])

  const handleInputChange = useCallback(
    (value: string) => {
      setQuery(value)

      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current)
      }

      if (value.length < MIN_PREFIX_LENGTH) {
        abortControllerRef.current?.abort()
        setIsLoading(false)
        setSuggestions([])
        return
      }

      timeoutRef.current = window.setTimeout(() => {
        fetchSuggestions(value)
      }, DEBOUNCE_MS)
    },
    [fetchSuggestions],
  )

  useEffect(() => {
    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current)
      abortControllerRef.current?.abort()
    }
  }, [])

  return { query, suggestions, isLoading, handleInputChange }
}
```

**Key implementation details:**

1. [`AbortController`](https://developer.mozilla.org/en-US/docs/Web/API/AbortController) cancels in-flight requests when the user types more — without it, you get out-of-order responses
2. **Minimum prefix length** skips one-character prefixes, which match almost everything
3. **Cleanup** clears timeouts and aborts requests on unmount

### Keyboard navigation and the ARIA combobox contract

The [WAI-ARIA Authoring Practices Guide](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/examples/combobox-autocomplete-list/) defines the canonical "editable combobox with list autocomplete" pattern. Keyboard interaction:

| Key      | Action                                                |
| -------- | ----------------------------------------------------- |
| `↓` / `↑` | Move active option up / down (don't move DOM focus) |
| `Enter`  | Select the active option, fill the input, close list  |
| `Escape` | Close the list; if already closed, clear the input    |
| `Tab`    | Move to the next field; accepting the active option first is a design choice |

**Required ARIA contract:**

```html
<input
  role="combobox"
  aria-autocomplete="list"
  aria-expanded="true"
  aria-controls="suggestions-list"
  aria-activedescendant="suggestion-2"
/>
<ul id="suggestions-list" role="listbox">
  <li id="suggestion-0" role="option">programming</li>
  <li id="suggestion-1" role="option">progress</li>
  <li id="suggestion-2" role="option" aria-selected="true">program</li>
</ul>
```

> [!IMPORTANT]
> DOM focus must stay on the `<input>` at all times. The "active" option is communicated to assistive tech via `aria-activedescendant`, not via real focus. Moving focus into the list breaks the typing model.

### Optimistic UI updates

For frequently-typed prefixes, render the cached suggestions immediately and refresh them when the network responds:

```typescript
const latestQuery = useRef("")

const handleInputChange = (value: string) => {
  latestQuery.current = value
  const cached = localCache.get(value)
  if (cached) {
    setSuggestions(cached)
  }

  fetchSuggestions(value).then((fresh) => {
    localCache.set(value, fresh)
    if (latestQuery.current === value) setSuggestions(fresh) // drop out-of-order responses
  })
}
```

Twitter's [`typeahead.js`](https://blog.x.com/engineering/en_us/a/2013/twitter-typeaheadjs-you-autocomplete-me) took a related approach with its `Bloodhound` engine: prefetch a static suggestion set into `localStorage`, then ask a remote when the local data is not enough. [corejs-typeahead](https://github.com/corejavascript/typeahead.js) is a community fork.

## Indexing pipeline

### Pipeline architecture

```mermaid
%% Diagram: Dual-path indexing pipeline (batch + streaming)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Sources["Data Sources"]
        QL[Query Logs]
        TR[Trending Topics]
        NC[New Content]
    end

    subgraph Stream["Stream Path (minutes)"]
        K[Kafka]
        F[Flink / Spark Streaming]
    end

    subgraph Batch["Batch Path (weekly)"]
        S3L[S3 Query Logs]
        Spark[Spark Batch]
    end

    subgraph Build["Trie Build"]
        Agg[Aggregation]
        Score[Scoring]
        TB[Trie Builder]
    end

    subgraph Deploy["Deployment"]
        Snap[Snapshots<br/>S3]
        Load[Load to<br/>Trie Services]
    end

    QL --> K --> F --> Agg
    TR --> K
    NC --> K

    QL --> S3L --> Spark --> Agg
    Agg --> Score --> TB --> Snap --> Load
```

*Dual-path indexing pipeline: query logs flow through Kafka and a streaming engine for trending updates while the same logs are aggregated weekly via Spark for full trie rebuilds.*

### Batch vs. streaming

| Aspect       | Batch (weekly)  | Streaming (real-time)  |
| ------------ | --------------- | ---------------------- |
| Latency      | Hours           | Seconds                |
| Completeness | Full corpus     | Incremental deltas     |
| Compute cost | Higher          | Lower per event        |
| Use case     | Stable rankings | Trending queries       |

**Dual-path approach:**

1. **Weekly batch**: complete trie rebuild from all query logs
2. **Sub-hour hot updates**: merge trending queries into the running trie
3. **Real-time streaming**: update trending flags and frequency counters

### Aggregation job

```python title="aggregate_queries.py" collapse={1-10}
from pyspark.sql import SparkSession
from pyspark.sql.functions import coalesce, col, count, countDistinct, greatest, lit, log1p, when
from pyspark.sql.functions import max as spark_max

WINDOW_END = 1709251200  # end of the processed window, unix seconds
HOUR, DAY, WEEK = 3600, 86400, 7 * 86400
MIN_USERS = 10  # never suggest what only a handful of people typed

spark = SparkSession.builder.appName("QueryAggregation").getOrCreate()

query_logs = spark.read.parquet("s3://query-logs/2024/02/")

aggregated = (
    query_logs
    .filter(col("query").isNotNull() & (col("query") != ""))
    # letters, marks, digits and spaces in any script; also drops "c++" and "node.js", so tune it
    .filter(~col("query").rlike(r"[^\p{L}\p{M}\p{N}_\s]"))
    .groupBy("query")
    .agg(
        count("*").alias("frequency"),
        countDistinct(coalesce(col("user_id"), col("session_id"))).alias("users"),
        spark_max("timestamp").alias("last_seen"),
        count(when(col("timestamp") >= WINDOW_END - HOUR, 1)).alias("recent_freq"),
        count(when(col("timestamp") >= WINDOW_END - WEEK, 1)).alias("week_freq"),
    )
    .filter(col("users") >= MIN_USERS)
    .withColumn("trending", col("recent_freq") > 3 * col("week_freq") / 168)
)

max_freq = aggregated.agg(spark_max("frequency")).first()[0]

# the index-time part of the scoring formula above
scored = aggregated.withColumn(
    "score",
    0.5 * log1p(col("frequency")) / log1p(lit(max_freq))
    + 0.2 * greatest(lit(0.0), 1 - (WINDOW_END - col("last_seen")) / (30 * DAY))
    + 0.2 * when(col("trending"), 1.0).otherwise(0.0),
)

scored.write.parquet("s3://autocomplete-data/aggregated/2024-02-03/")
```

### Trie serialization

To make snapshots cheap to ship and load, serialize the trie to a compact binary format and gzip it:

```go title="serialize.go" collapse={1-9}
package autocomplete

import (
	"compress/gzip"
	"encoding/gob"
	"errors"
	"os"
)

func (t *TrieNode) Serialize(path string) (err error) {
	file, err := os.Create(path)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, file.Close()) }()

	gz := gzip.NewWriter(file)
	// Close flushes the gzip footer; ignoring its error ships truncated snapshots
	defer func() { err = errors.Join(err, gz.Close()) }()

	return gob.NewEncoder(gz).Encode(t)
}

func LoadTrie(path string) (*TrieNode, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()

	gz, err := gzip.NewReader(file)
	if err != nil {
		return nil, err
	}
	defer gz.Close()

	var trie TrieNode
	if err := gob.NewDecoder(gz).Decode(&trie); err != nil {
		return nil, err
	}
	return &trie, nil
}
```

`gob` has no notion of shared references, so every node's top-K copies are written in full. Storing suggestion IDs in the nodes and the strings once in a separate table shrinks both the snapshot and the heap.

**Compression ratios (illustrative):**

| Format     | Size    | Load time |
| ---------- | ------- | --------- |
| Raw (JSON) | 200 GB  | 10 min    |
| Gob        | 80 GB   | 4 min     |
| Gob + Gzip | 30 GB   | 6 min     |

**Chosen: Gob + Gzip** for storage efficiency. The extra load time is acceptable for weekly rebuilds.

## Suggestion safety

Suggestions look like the product's own words, but they are built from what strangers typed. Design for that from the start.

- **Private data.** People paste passwords, names and addresses into search boxes. Make a query eligible only after enough distinct users have issued it (`MIN_USERS` above), and filter patterns such as email addresses and long numbers.
- **Offensive or defamatory completions.** Apply a blocklist at build time *and* at serving time, because a takedown cannot wait for a weekly rebuild, then purge the CDN. Browser caches keep the old response until `max-age` expires.
- **Manipulation.** Trending is the easiest signal to game. Count distinct users rather than raw events and hold fresh spikes to a stricter filter.

Google, for instance, says it runs [systems to keep policy-violating predictions out of autocomplete](https://support.google.com/websearch/answer/7368877) and removes those that slip through.

## Caching strategy

### Multi-layer cache

| Layer                | TTL     | Hit rate (target) | Latency  |
| -------------------- | ------- | ----------------- | -------- |
| Browser              | 1 hour  | 30-40%            | 0ms      |
| CDN / edge           | 5 min   | 50-60%            | <5ms     |
| Redis (hot prefixes) | 10 min  | 80-90%            | <2ms     |
| Trie (in-memory)     | n/a     | 100%              | <10ms    |

The hit rates are targets, not measurements; the actual cascade depends heavily on prefix distribution and how cacheable your responses are (anonymous vs. personalized, language-segmented, etc.).

### Browser caching

The response headers from [API design](#response-optimization) do the work:

- The 1-hour `max-age` balances freshness and hit rate for stable popular prefixes.
- The `ETag` allows cheap revalidation once the entry is stale.
- `Vary: Accept-Encoding` stops a cache serving a compressed body to a client that did not ask for it.

### CDN configuration

```yaml title="cloudflare-config.yaml"
# Pseudo-config: on Cloudflare, express this with Cache Rules (not the older Page Rules)
rules:
  - match: "/api/v1/suggestions*"
    actions:
      cache_level: cache_everything
      edge_cache_ttl: 300       # 5 minutes
      browser_cache_ttl: 3600   # 1 hour
      cache_key:
        include_query_string: true
```

**Cache key design.** The full query string must be part of the key. `/suggestions?q=prog` and `/suggestions?q=progress` are different cache entries — collapsing them produces wrong answers.

### Redis hot-prefix cache

```python title="cache.py" collapse={1-5}
import json
from redis.cluster import RedisCluster

r = RedisCluster(host="redis-cluster.internal", port=6379)

def get_suggestions(prefix: str, lang: str) -> list:
    cache_key = f"suggest:{lang}:{prefix}"

    cached = r.get(cache_key)
    if cached:
        return json.loads(cached)

    suggestions = query_trie(prefix, lang)

    if is_hot_prefix(prefix):
        r.setex(cache_key, 600, json.dumps(suggestions))  # 10 min TTL

    return suggestions

def is_hot_prefix(prefix: str) -> bool:
    """Hot if queried >1000 times in the last hour."""
    freq_key = f"freq:{prefix}:{current_hour()}"
    return int(r.get(freq_key) or 0) > 1000
```

## Infrastructure

### Cloud-agnostic architecture

| Component         | Requirement                  | Open source   | Managed                  |
| ----------------- | ---------------------------- | ------------- | ------------------------ |
| Compute           | Low-latency, auto-scaling    | Kubernetes    | EKS, GKE                 |
| Cache             | Sub-ms reads, clustering     | Redis         | ElastiCache, MemoryStore |
| Message queue     | High throughput, durability  | Kafka         | MSK, Confluent Cloud     |
| Object storage    | Durable, versioned           | Ceph (RGW)    | S3, GCS                  |
| Stream processing | Real-time aggregation        | Flink, Spark  | Kinesis, Dataflow        |

### AWS reference architecture

```mermaid
%% Diagram: AWS reference architecture for the autocomplete service
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge["Edge (CloudFront)"]
        CF[CloudFront<br/>Global PoPs]
    end

    subgraph VPC["VPC"]
        subgraph Public["Public Subnet"]
            ALB[Application<br/>Load Balancer]
        end

        subgraph Private["Private Subnet - Compute"]
            ECS[ECS Fargate<br/>Trie + ranking services]
        end

        subgraph Data["Private Subnet - Data"]
            Redis[(ElastiCache<br/>Redis Cluster)]
        end
    end

    subgraph Pipeline["Data Pipeline"]
        Kinesis[Kinesis<br/>Query Logs]
        EMR[EMR Spark<br/>Aggregation]
        S3[(S3<br/>Trie Snapshots)]
    end

    CF --> ALB --> ECS
    ECS --> Redis
    ECS -.-> S3
    Kinesis --> EMR --> S3
```

*AWS reference architecture: CloudFront fronts an ALB into ECS Fargate trie services backed by ElastiCache Redis, with Kinesis -> EMR Spark -> S3 feeding new snapshots back to the services.*

**Service configuration (rough sizing):**

| Service     | Configuration                  | Cost (order of magnitude) |
| ----------- | ------------------------------ | ------------------------- |
| ECS Fargate | 10 tasks × 16 vCPU, 120 GB RAM | ~$8,600/month             |
| ElastiCache | r6g.xlarge × 6 nodes (cluster) | ~$1,800/month             |
| CloudFront  | ~1 trillion HTTPS requests/month | ~$1M/month at list price |
| S3          | 500 GB storage                 | ~$12/month                |
| EMR         | m5.xlarge × 10 (weekly job)    | ~$200/month               |

> [!NOTE]
> Compute, cache, storage and the batch job come to roughly **$11K/month** (us-east-1 on-demand). CDN request charges dwarf that: 35B requests a day is about a trillion a month, and CloudFront lists US HTTPS requests at about $1 per million, before data transfer and committed-use discounts. At this volume, browser caching, client debouncing and a negotiated CDN rate matter more than server sizing. The server rows were sized for ~500K QPS; load-test and scale them for the 1.2M peak. Treat the table as a planning prior, not a commitment.

### Deployment strategy

**Blue-green for trie updates:**

1. Build the new trie version in an offline cluster
2. Load it into "green" service instances
3. Smoke-test green
4. Switch the load balancer to green
5. Keep blue running for 1 hour for fast rollback
6. Terminate blue

**Rolling updates for code changes:** an ordinary ECS rolling deployment with `minimumHealthyPercent: 100` and `maximumPercent: 150` keeps capacity whole. The catch is start-up time. A new task must download and deserialise tens of gigabytes before it can serve, so the health-check grace period has to exceed the load time, or ECS kills tasks that are still loading and the deployment never converges.

## Monitoring and evaluation

### Key metrics

| Metric                 | Target  | Alert threshold |
| ---------------------- | ------- | --------------- |
| P50 latency            | <20ms   | >50ms           |
| P99 latency            | <100ms  | >200ms          |
| Error rate             | <0.01%  | >0.1%           |
| Cache hit rate (CDN)   | >50%    | <30%            |
| Cache hit rate (Redis) | >80%    | <60%            |
| Trie memory usage      | <80%    | >90%            |

### Business metrics

The targets are illustrative; baseline your own before setting them.

| Metric                     | Definition                                      | Target |
| -------------------------- | ----------------------------------------------- | ------ |
| Suggestion CTR             | Clicks on suggestions / Suggestions shown       | >30%   |
| Mean Reciprocal Rank (MRR) | Mean of 1 / position of the clicked suggestion  | >0.5   |
| Query completion rate      | Searches using a suggestion / Total searches    | >40%   |
| Keystrokes saved           | 1 − (chars typed before selecting ÷ length of selected query) | >50%   |

### Observability stack

```yaml title="datadog-monitors.yaml"
monitors:
  - name: Autocomplete P99 latency
    type: metric alert
    query: "avg(last_5m):p99:autocomplete.latency{*} > 200"
    message: "P99 latency exceeded 200ms alert threshold"

  - name: Trie service error rate
    type: metric alert
    query: "sum(last_5m):sum:autocomplete.errors{*}.as_rate() / sum:autocomplete.requests{*}.as_rate() > 0.001"
    message: "Error rate exceeded 0.1%"

  - name: Cache hit rate drop
    type: metric alert
    query: "avg(last_15m):autocomplete.cache.hit_rate{layer:redis} < 0.6"
    message: "Redis cache hit rate below 60%"
```

## Multi-tenant isolation

If you serve autocomplete for many products, customers, or business units from one platform, isolation drives the architecture more than raw throughput.

| Isolation model         | Index layout                                  | Cache key includes  | Trade-off                                                                                       |
| ----------------------- | --------------------------------------------- | ------------------- | ----------------------------------------------------------------------------------------------- |
| **Hard isolation**      | One trie/FST shard set per tenant             | n/a                 | Strongest blast radius containment; highest fixed cost per tenant. Dedicated-cluster tiers follow this model. |
| **Logical isolation**   | Shared shards, tenant-prefixed keys           | `tenant_id` + prefix | Cheap; one noisy tenant can saturate a shard. Pair with per-tenant rate limits.                 |
| **Hybrid**              | Big tenants on dedicated shards; long tail on shared shards | `tenant_id` for shared shards | Most production deployments end up here.                                                        |

**Engineering rules.**

- **Quotas at the edge.** Per-tenant QPS, payload size, and concurrent-request limits enforced at the API gateway, not the trie service. Reject early — autocomplete cannot afford queueing.
- **Tenant-aware sharding.** When tenants share shards, place tenants by hashing `tenant_id` and keep prefix-range routing within each tenant, so tenants with the same vocabulary do not all pile onto the same hot shard and a prefix's data stays together.
- **Per-tenant rebuild cadence.** Big tenants rebuild on their own schedule; long-tail tenants share a batched rebuild. Avoid one global Spark job that blocks on the slowest tenant.
- **Cache namespacing.** `cache_key = sha1(tenant_id || prefix || locale || lang)`. Skipping `tenant_id` is the canonical multi-tenant footgun — one tenant sees another's suggestions and you make the front page of an outage report.
- **Noisy-neighbour controls.** Token-bucket rate limiting per tenant *and* per IP within a tenant, with a circuit breaker that returns cached results when a tenant's traffic exceeds their plan.

## Failure modes and recovery

| Failure                          | Symptom                            | Mitigation                                                       |
| -------------------------------- | ---------------------------------- | ---------------------------------------------------------------- |
| Trie shard pod OOM               | P99 spikes on a prefix range       | Bin-pack with headroom, alert on RSS, autoscale by memory        |
| Redis cluster slot loss          | Cache miss storm hits trie         | Request coalescing, circuit breaker, stale-while-revalidate      |
| Indexer falls behind on Kafka    | Trending detection lags by hours   | Partition by query, parallel consumers, backfill from S3         |
| New trie snapshot is corrupt     | Garbled suggestions after deploy   | Blue-green, snapshot checksum, automatic rollback on health-fail |
| Hot shard from celebrity query   | One shard at 95% CPU               | Replica burst, prefix-range split, optional CDN cache pin        |
| Personalization service down     | All traffic falls back to generic  | Tight timeout + fallback path; never block the query             |

## References

- [LinkedIn Engineering — Cleo: open source typeahead](https://www.linkedin.com/blog/engineering/open-source/cleo-open-source-technology-behind-linkedins-typeahead-search) — inverted-index and Bloom-filter design behind LinkedIn's typeahead
- [Twitter Engineering — Typeahead.js: You Autocomplete Me](https://blog.x.com/engineering/en_us/a/2013/twitter-typeaheadjs-you-autocomplete-me) — client-side typeahead library design
- [Microsoft Research — Learning to Personalize Query Auto-Completion](https://www.microsoft.com/en-us/research/wp-content/uploads/2013/01/SIGIR2013-Shokouhi-PersonalizedQAC.pdf) — personalization impact on MRR (~9% lift)
- [Amazon — Deep Pairwise Learning To Rank For Search Autocomplete](https://arxiv.org/abs/2108.04976) — DeepPLTR vs LambdaMART on production traffic
- [SIGIR 2022 — Counterfactual Learning To Rank for Utility-Maximizing Query Autocompletion](https://arxiv.org/abs/2204.10936) — counterfactual ranking of suggestions by downstream result quality
- [EMNLP 2024 — Diversity Aware Listwise Ranking for Query Auto-Complete](https://aclanthology.org/2024.emnlp-industry.87.pdf) — DiAL listwise ranker
- [Bing Search Blog — A Deeper Look at Autosuggest](https://blogs.bing.com/search/March-2013/A-Deeper-Look-at-Autosuggest) — Bing's trie and refresh cadence (2013)
- [Elasticsearch Labs — autocomplete: search-as-you-type, query time, and more](https://www.elastic.co/search-labs/blog/elasticsearch-autocomplete-search) — completion suggester and edge n-gram comparison
- [Mike McCandless — Using Finite State Transducers in Lucene](https://blog.mikemccandless.com/2010/12/using-finite-state-transducers-in.html) — FST internals from the implementer
- [Mike McCandless — Lucene's FuzzyQuery is 100 times faster in 4.0](https://blog.mikemccandless.com/2011/03/lucenes-fuzzyquery-is-100-times-faster.html) — Levenshtein automaton ⊗ FST
- [Lucene API — `FSTCompletion`](https://lucene.apache.org/core/8_1_1/suggest/org/apache/lucene/search/suggest/fst/FSTCompletion.html) and [`FuzzyQuery`](https://lucene.apache.org/core/8_3_1/core/org/apache/lucene/search/FuzzyQuery.html)
- [Algolia — Inside the Algolia Engine, Part 1](https://www.algolia.com/blog/engineering/inside-the-algolia-engine-part-1-indexing-vs-search) and [Part 2](https://www.algolia.com/blog/engineering/inside-the-algolia-engine-part-2-the-indexing-challenge-of-instant-search) — C++/NGINX engine, indexing-vs-search separation, radix tree
- [Algolia — Typo tolerance](https://algolia.com/doc/guides/managing-results/optimize-search-results/typo-tolerance) — Damerau-Levenshtein bounds and configuration
- [Typesense — Query Suggestions](https://typesense.org/docs/guide/query-suggestions.html) and [FAQ](https://typesense.org/docs/guide/faqs.html) — in-memory index, restart behavior, infix mode
- [WAI-ARIA APG — Combobox with list autocomplete](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/examples/combobox-autocomplete-list/) — canonical pattern for accessible autocomplete
- [Algolia — debouncing autocomplete sources](https://www.algolia.com/doc/ui-libraries/autocomplete/guides/debouncing-sources) — recommended debounce delay
- [Google — How autocomplete predictions work](https://support.google.com/websearch/answer/7368877) — signals and policy filtering
- [RFC 9111 — HTTP caching](https://www.rfc-editor.org/rfc/rfc9111) — `Cache-Control`, `ETag`, `Vary` semantics
