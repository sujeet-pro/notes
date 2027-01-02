---
title: Indexing and query optimization
description: "A practical guide to database indexing and query optimization: B+tree and heap vs clustered layouts, composite leftmost-prefix and ESR ordering, covering INCLUDE indexes and the visibility map, specialized PostgreSQL index types, EXPLAIN (ANALYZE, BUFFERS), join algorithms, write amplification, and safe online index rollout."
date: 2026-08-07
lastVerified: 2027-01-02
tags: [foundations, databases, storage, "performance-engineering"]
---
# Indexing and query optimization

Every secondary index is a trade: extra write work, storage, WAL and maintenance in exchange for bounded read work. This note covers how B-tree indexes are laid out, how to order composite keys, what the planner does with them, how to read its plans, and how to add or remove indexes on a live system. Examples are PostgreSQL unless marked otherwise, with behaviour as of PostgreSQL 19.

The short version:

- **Default to B-tree.** Hash, GIN, GiST, SP-GiST and BRIN earn their place for specific operators, physical ordering or size constraints.
- **Order composite keys by real predicates.** Equality columns first, then sort or range. Skip scan (PostgreSQL 18+) is a rescue, not a reason to order columns carelessly.
- **Covering indexes need a clean visibility map.** `INCLUDE` alone does not give you index-only scans.
- **When the planner picks a sequential scan, ask why** before forcing anything.
- **Change indexes online,** and clean up what failed builds leave behind.

## Mental model

Five ideas carry the rest of this note:

1. **B-tree** maintains sorted keys across balanced pages with `O(log_f n)` lookups, where `f` is per-page fan-out. High fan-out keeps real trees shallow, typically a handful of levels even at hundreds of millions of rows; the exact depth depends on key width, fillfactor and deduplication.
2. **Hash** indexes map a single column's value to a 32-bit hash code for equality-only lookups; no range scans, no ordering, no prefix matching.
3. **LSM-trees** (Cassandra, ScyllaDB, RocksDB, Pebble) buffer writes sequentially into an in-memory memtable and flush immutable sorted SSTables that background compaction merges ([O'Neil et al., 1996](https://www.cs.umb.edu/~poneil/lsmtree.pdf); [RocksDB Compaction](https://github.com/facebook/rocksdb/wiki/Compaction)). Reads probe multiple runs with Bloom filters.
4. **Composite indexes** depend on the leftmost-prefix rule: queries drive the tree efficiently only when filtering on leading columns (equality before range).
5. **Covering indexes** eliminate heap visits only when the access method supports Index-Only Scans, every referenced column is stored in the index, and MVCC visibility is already cleared in the visibility map.

Two cost levers decide every design call:

- **Selectivity:** the fraction of rows kept by a predicate. Keeping a small slice favours an index seek; keeping a large slice favours reading the table sequentially. A predicate is *highly selective* when it keeps few rows.
- **Write amplification:** every secondary index adds work on `INSERT`, `DELETE`, and non-HOT `UPDATE` statements—plus extra WAL bytes and vacuum/compaction load.

## Physical index architecture: B+tree, heap, and clustered layouts

### B+tree structure and PostgreSQL mechanics

Most relational "B-tree" indexes are B+tree variants: internal pages store separator keys and child page pointers; leaf pages store keys, row pointers, and sibling links, so a range scan walks sideways without going back to the root.

```mermaid
flowchart TB
    R["Root: separator keys"] --> I1["Internal page<br/>keys below 500"]
    R --> I2["Internal page<br/>keys from 500"]
    I1 --> L1["Leaf<br/>keys and TIDs"]
    I1 --> L2["Leaf<br/>keys and TIDs"]
    I2 --> L3["Leaf<br/>keys and TIDs"]
    L1 <--> L2
    L2 <--> L3
    L2 -.-> H[("Heap pages")]
```

PostgreSQL B-tree facts that matter ([B-Tree indexes](https://www.postgresql.org/docs/current/btree.html), [multicolumn indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html), [`CREATE INDEX`](https://www.postgresql.org/docs/current/sql-createindex.html)):

- **Default `fillfactor`:** `90` for B-tree indexes (leaves 10% free space on initial builds and right-edge growth to absorb inserts before splitting pages); `100` for heap tables ([`CREATE TABLE`](https://www.postgresql.org/docs/current/sql-createtable.html)).
- **Column limit:** up to `32` columns per index, including `INCLUDE` columns (configurable only at compile time via `pg_config_manual.h`).
- **Deduplication:** B-tree deduplication compresses duplicate keys by grouping their heap TIDs into posting lists. **`INCLUDE` indexes can never use deduplication.**
- **Key ordering and `uuidv7()`:** random UUIDv4 keys scatter inserts across leaf pages, causing frequent page splits and lower cache hit ratios. PostgreSQL 18 added built-in `uuidv7()` for timestamp-ordered UUIDs ([PG 18 Release Notes](https://www.postgresql.org/docs/18/release-18.html)), restoring right-edge insert locality.
- **Tie-breaker ordering:** PostgreSQL treats the heap TID as an implicit tie-breaker among equal index keys ([Indexes and ORDER BY](https://www.postgresql.org/docs/current/indexes-ordering.html)).

### PostgreSQL heap + TID vs MySQL InnoDB clustered index

Storage layout changes both read lookups and secondary-index write amplification:

```mermaid
flowchart LR
    subgraph PG["PostgreSQL"]
        PS["Secondary index"] -->|"TID: block and slot"| HP[("Heap")]
    end
    subgraph IN["InnoDB"]
        IS["Secondary index"] -->|"primary key value"| PK["Primary key B+tree<br/>rows live in the leaves"]
    end
```

| Dimension | PostgreSQL (Heap + TID) | MySQL InnoDB (Clustered PK) |
| :--- | :--- | :--- |
| **Table storage** | Separate unordered heap (`ctid` / TID = block + slot) | Primary key B+tree *is* the table; leaf pages hold row data |
| **Primary key index** | Separate B-tree pointing at heap TIDs | Clustered with the table (if no PK, the first `UNIQUE NOT NULL` index, else a hidden `GEN_CLUST_INDEX`) |
| **Secondary index pointer** | Physical heap TID (`ctid`) | Primary key value |
| **Secondary lookup path** | 1 index descent + 1 heap fetch (unless Index-Only Scan) | 2 B-tree descents: secondary index → PK lookup (bookmark lookup) |
| **Update to non-indexed column** | Cheap **only if HOT** (same-page free space); otherwise updates *every* secondary index | Updates only the clustered row; secondary indexes are untouched |
| **Primary key width impact** | Affects only PK index and FKs | Bloat multiplies across *every* secondary index leaf |

Sources: [database page layout](https://www.postgresql.org/docs/current/storage-page-layout.html), [heap-only tuples](https://www.postgresql.org/docs/current/storage-hot.html) and MySQL's [clustered and secondary indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html).

### Brief contrast: B-tree vs LSM-tree

| Property | B-tree (update-in-place) | LSM-tree (append + merge) |
| :--- | :--- | :--- |
| **Write path** | WAL + dirty page in buffer pool + later random page write | WAL + in-memory memtable + sequential SSTable flush |
| **Read path** | Single tree descent to leaf page | Memtable + Bloom filters across SSTable levels |
| **Read amplification** | Low (one authoritative leaf) | Higher (multiple runs until compacted) |
| **Write amplification** | Higher for small random updates (full-page rewrite + WAL + secondary indexes) | Lower on ingest; deferred to background compaction |
| **Operational hazard** | Page splits, dead tuples, bloat | Compaction I/O spikes, tombstones, space amplification |

## Composite indexes: leftmost prefix, ESR ordering, and skip scan

A composite B-tree on `(a, b, c)` sorts rows by `a`, then by `b` within equal `a`, then by `c` within equal `(a, b)`.

### Leftmost-prefix behavior

For index `(a, b, c)`:

| Query predicate | Standard B-tree behavior |
| :--- | :--- |
| `WHERE a = 1` | Full seek on `a` |
| `WHERE a = 1 AND b = 2` | Full seek on `(a, b)` |
| `WHERE a = 1 AND b = 2 AND c = 3` | Full seek on `(a, b, c)` |
| `WHERE a = 1 AND c = 3` | Seeks `a`; `c` is checked on index entries but does not narrow the range (middle column skipped) |
| `WHERE a = 1 AND b > 2 AND c = 3` | Seeks `a`, range on `b`; `c` is checked on index entries but does not narrow the range |
| `WHERE b = 2` or `WHERE b = 2 AND c = 3` | Leading column missing; standard leftmost-prefix seek cannot start |

A condition checked inside the index still saves heap visits. It just does not reduce how much of the index is read ([multicolumn indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)).

### Equality, Sort, Range (ESR) rule

The mnemonic, popularised by [MongoDB's indexing guidance](https://www.mongodb.com/docs/manual/tutorial/equality-sort-range-guideline/) but true of any B-tree, is **Equality → Sort → Range**. The last two swap when a narrow range is worth more than avoiding a sort.

1. **Equality (`=`) columns first.** Each one pins the next column to one contiguous sorted slice. When several queries share a prefix, lead with the columns they filter on most often.
2. **Then decide between sort and range:**
   - `(equality, sort_col, range_col)` when the query has `LIMIT N` and the range matches most rows: walking in `ORDER BY` order lets the executor stop after `N` matches without sorting.
   - `(equality, range_col, sort_col)` when the range is narrow and a small in-memory sort is cheaper than reading past non-matching entries.
   - `(equality, range_col)` when the range and `ORDER BY` use the *same* column (`created_at >= $2 ORDER BY created_at DESC`).
3. **Verify with real data skew.** An order that is fast for a 50-row tenant can time out for a 5M-row tenant if a filter has to skip millions of entries.

### PostgreSQL 18+ B-tree skip scan

Starting in **PostgreSQL 18**, B-tree scans can apply **skip scan** ([PG 18 Release Notes](https://www.postgresql.org/docs/18/release-18.html), [multicolumn indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)). When a leading column is omitted (or constrained loosely) and has few distinct values, PostgreSQL navigates through repeated internal index searches across distinct values to apply downstream predicates.

**Rule of thumb:** skip scan rescues occasional queries on low-cardinality leading columns; it does not eliminate the cost of repeated lookups when a leading column has thousands or millions of distinct values. Design the index order for your hot queries first.

### Selectivity and cardinality

- **Cardinality:** count of distinct values in a column (`n_distinct`).
- **Selectivity:** fraction of rows matched by a predicate. Under uniform distribution, equality selectivity approximates `1 / cardinality` (real data is skewed—check `most_common_vals` in `pg_stats`).
- **Standalone low-cardinality columns:** an index on a boolean or 5-value status column alone rarely pays off unless one value is rare—in which case a **partial index** is smaller and cheaper to maintain.
- **Combined selectivity:** pairing a low-cardinality column with a high-cardinality column (e.g., `(status, customer_id)`) or filtering a small hot status slice (`WHERE status = 'pending'`) creates strong selectivity.

## Covering indexes, visibility map, partial, and expression indexes

### Covering indexes (`INCLUDE`) and the visibility map

A covering index stores extra non-key payload columns inside leaf pages using `INCLUDE (...)`:

```sql
CREATE INDEX idx_orders_tenant_status_created_cov
ON orders (tenant_id, status, created_at DESC)
INCLUDE (total_cents);
```

PostgreSQL imposes **two structural rules and one runtime rule** for an **Index-Only Scan (IOS)** ([Index-only scans and covering indexes](https://www.postgresql.org/docs/current/indexes-index-only-scans.html)):

1. **Access method support:** B-tree always supports Index-Only Scans; GiST and SP-GiST support them for specific operator classes. **GIN never supports Index-Only Scans** because GIN entries store fragments/lexemes rather than the complete original value.
2. **Column coverage:** every column referenced by the query (projection and predicates) must be present in the index keys or `INCLUDE` payload.
3. **Visibility map (`_vm` fork) check:** PostgreSQL stores two bits per heap page in the relation's `_vm` fork—including `all-visible` ([visibility map](https://www.postgresql.org/docs/current/storage-vm.html)). Indexes do **not** have visibility maps. After finding an index entry, the executor checks the heap page's `all-visible` bit:
   - Bit **set**: return tuple directly from the index (zero heap fetch).
   - Bit **cleared** (page recently inserted or updated and not yet vacuumed; from PostgreSQL 19, ordinary table scans can also set the bit): fetch the heap page to verify MVCC visibility.

**Operational consequence:** on a read-mostly table, a covering index eliminates almost all heap I/O. On a churn-heavy table where `VACUUM` lags, `Heap Fetches` climbs and the covering index quietly behaves like a wider, non-deduplicated Index Scan.

**Avoid `INCLUDE` when:** the table is write-heavy, the included columns are wide (`text`, `jsonb`), or duplicate key compression matters (remember: `INCLUDE` disables B-tree deduplication).

### Partial indexes

Partial indexes cover only rows satisfying a `WHERE` predicate ([partial indexes](https://www.postgresql.org/docs/current/indexes-partial.html)):

```sql
CREATE INDEX idx_orders_pending_created
ON orders (created_at, id)
WHERE status = 'pending';
```

- **Planner proof rule:** the query's `WHERE` clause must logically imply the index predicate. Parameterized queries can fail implication checks when the predicate isn't matched explicitly.
- **Unique partial indexes:** enforce business invariants over a subset (e.g., at most one active subscription per user: `UNIQUE (user_id) WHERE status = 'active'`).
- **Write win:** rows not matching the predicate pay zero index maintenance on insert (and avoid extra entries on churn outside the subset).

### Expression indexes

Expression indexes compute and store the result of a deterministic expression ([indexes on expressions](https://www.postgresql.org/docs/current/indexes-expressional.html)):

```sql
CREATE INDEX idx_customers_email_lower
ON customers (LOWER(email));
```

Three rules:

- **`IMMUTABLE` requirement:** every function and operator in an index definition must be marked `IMMUTABLE`—its result must depend solely on its arguments, never on session timezone, table contents, or `now()` ([`CREATE INDEX`](https://www.postgresql.org/docs/current/sql-createindex.html)).
- **Syntactic match:** `WHERE LOWER(email) = $1` matches the index; `WHERE email ILIKE $1` does not.
- **Index-Only Scan caveat:** the planner only uses an index-only scan when every column the query mentions is in the index, even a column used solely inside the indexed expression. Adding that column with `INCLUDE` works around it ([index-only scans](https://www.postgresql.org/docs/current/indexes-index-only-scans.html)).

Expression indexes also add CPU cost to every write that touches them.

## Specialized index types

PostgreSQL ships six built-in index access methods plus the `bloom` extension ([index types](https://www.postgresql.org/docs/current/indexes-types.html)):

| Index type | Core mechanism | Supported operations | Index-Only Scan | Key limitation / tuning lever |
| :--- | :--- | :--- | :--- | :--- |
| **B-tree** | Balanced sorted tree, `fillfactor = 90` default | `=`, `<`, `<=`, `>`, `>=`, `BETWEEN`, `IN`, prefix `LIKE 'abc%'`, `ORDER BY` | Yes (all) | Max 32 cols incl. `INCLUDE`; `INCLUDE` disables deduplication |
| **Hash** | 32-bit hash code per tuple (`4`-byte hash stored) | Equality (`=`) only | No | Single-column only; no `UNIQUE`; WAL-logged & crash-safe since **PG 10** ([PG 10 Release Notes](https://www.postgresql.org/docs/release/10.0/)) |
| **GIN** | Inverted index mapping elements/lexemes to posting lists | `@>`, `?`, `?\|`, `?&`, `@?`, `@@`, `pg_trgm` substring `LIKE '%abc%'` | **No** | Bitmap Index Scan only; `fastupdate` pending list defaults to `gin_pending_list_limit = 4MB`; build scales with `maintenance_work_mem` |
| **GiST** | Lossy tree with fixed-length signatures (`siglen`) | Geometry, ranges (`&&`), full-text, nearest-neighbor (`<->`) | Yes (some opclasses, supports `INCLUDE`) | Lossy entries require heap recheck; buffering/sorted builds use `maintenance_work_mem` |
| **SP-GiST** | Non-balanced space-partitioned trees (quadtree, k-d, radix/trie) | Prefix strings, IP/inet ranges, geometric partitioning | Yes (some opclasses) | Best when data partitions unevenly; operator-class dependent |
| **BRIN** | Summary per `pages_per_range` block range (default `128` pages ≈ `1 MB` at `8 KB` pages) | `minmax`, `minmax-multi`, `bloom`, `inclusion` | No | No row pointers; requires strong physical correlation; **HOT-compatible** summarizing index ([HOT](https://www.postgresql.org/docs/current/storage-hot.html)) |

### Quick selection notes

- **JSONB (`GIN`):** `jsonb_ops` (default) supports `@>`, `@?`, `@@`, `?`, `?|`, `?&`. `jsonb_path_ops` supports only `@>`, `@?`, `@@` with smaller index entries and faster containment ([GIN indexes](https://www.postgresql.org/docs/current/gin.html)). Note: `WHERE data->>'type' = 'purchase'` does **not** use a GIN index—use `@>` or an expression B-tree.
- **Full-text search (`GIN` vs `GiST`):** GIN is the preferred default for exact lexeme lookups (note: GIN does not store weight labels, so weight queries recheck the heap). GiST uses lossy fixed-length signatures (`siglen`)—longer signatures cut false positives at the cost of a larger index—and supports `INCLUDE` covering ([preferred index types for text search](https://www.postgresql.org/docs/current/textsearch-indexes.html)). Measure build time, update cost, and size on your own corpus rather than relying on stale generic multipliers.
- **Substring `LIKE '%term%'`:** B-tree cannot seek past a leading wildcard ([Use The Index, Luke](https://use-the-index-luke.com/sql/where-clause/searching-for-ranges/like-performance-tuning)). Enable `pg_trgm` and add `USING GIN (col gin_trgm_ops)` ([`pg_trgm`](https://www.postgresql.org/docs/current/pgtrgm.html)), or move word search to `tsvector` + GIN. A pattern too short to yield a trigram degenerates into a full index scan.
- **GIN `fastupdate` spikes:** when `fastupdate = on`, inserts buffer into a pending list capped by `gin_pending_list_limit` (default `4MB`, [client connection defaults](https://www.postgresql.org/docs/current/runtime-config-client.html)). Overflow flushes the pending list in the foreground, causing latency spikes on the unlucky writer; tune `gin_pending_list_limit` per index or turn `fastupdate = off` if tail latency beats raw ingest rate.
- **BRIN:** ideal for huge append-only timestamp columns where physical order matches logical order ([BRIN indexes](https://www.postgresql.org/docs/current/brin.html)). Use `minmax-multi` when data is mostly ordered with occasional out-of-order clusters, or `bloom` for low-repeat random equality on mostly-immutable tables.

## Planner cost model, selectivity, and statistics

PostgreSQL evaluates candidate plans using dimensionless cost units—ratios matter more than absolute numbers ([query planning](https://www.postgresql.org/docs/current/runtime-config-query.html), [resource consumption](https://www.postgresql.org/docs/current/runtime-config-resource.html)):

| Parameter | PG 19 default | Role in index/plan selection |
| :--- | :--- | :--- |
| `seq_page_cost` | `1.0` | Baseline cost of one sequential `8 KB` page fetch |
| `random_page_cost` | `4.0` | Cost of one non-sequential `8 KB` page fetch (reflects spinning-disk seek bias) |
| `cpu_tuple_cost` | `0.01` | Cost to process one heap row |
| `cpu_index_tuple_cost` | `0.005` | Cost to process one index entry |
| `cpu_operator_cost` | `0.0025` | Cost to evaluate one operator or function |
| `effective_cache_size` | `4GB` | Planner assumption for OS + PG cache available to a single query (higher favors index scans) |
| `work_mem` | `4MB` | Base memory per sort or hash table node before spilling to temp disk |
| `maintenance_work_mem` | `64MB` | Memory cap for `VACUUM`, `CREATE INDEX`, and FK validation |
| `default_statistics_target` | `100` | Max MCV/histogram buckets per column; controls `ANALYZE` sample size |
| `jit_above_cost` | `100000` | Query cost threshold activating LLVM JIT compilation (only when `jit = on`; PG 19 ships with `jit = off`) |
| `jit_inline_above_cost` | `500000` | Threshold for JIT function/operator inlining |
| `jit_optimize_above_cost` | `500000` | Threshold for expensive JIT optimization |

*SSD note:* On NVMe SSDs where random and sequential reads sit much closer in cost, lowering `random_page_cost` to somewhere around `1.1–2.0` (a common rule of thumb; tune for your storage and cache hit ratio) nudges the planner away from unnecessary sequential scans.

### Why the planner ignores an index (and is often right)

1. **The predicate matches too much.** Past some fraction of the table, random heap visits cost more than reading every page once. Where that happens depends on storage, caching and correlation: index scans tend to win below a few percent, bitmap heap scans somewhere above that, sequential scans beyond. Measure rather than memorise.
2. **Tiny table:** reading one or two heap pages beats descending an index and then reading the heap.
3. **Poor physical correlation** (`pg_stats.correlation` near `0`): matching rows are scattered, so an index scan pays a random read for almost every row. The planner turns to a bitmap or sequential scan. Near `±1`, rows sit in index order and range scans are much cheaper.
4. **Stale or incomplete statistics:** `ANALYZE` has not run, or two columns are correlated (`city` and `postal_code`) and the planner multiplies their selectivities as if independent, underestimating rows by orders of magnitude.
5. **Non-sargable predicate or type mismatch:** wrapping the column in a function, comparing mismatched types (a PostgreSQL `bigint` column with a `numeric` value, or MySQL `VARCHAR` = `INT`), or a collation mismatch stops a B-tree seek.

### Statistics, sampling, and extended stats

PostgreSQL stores column stats in `pg_statistic` (exposed through `pg_stats`): `n_distinct`, `most_common_vals` + `most_common_freqs`, `histogram_bounds`, and `correlation` ([statistics used by the planner](https://www.postgresql.org/docs/current/planner-stats.html), [`ANALYZE`](https://www.postgresql.org/docs/current/sql-analyze.html)).

- **Per-column override:** for skewed columns, raise the target selectively: `ALTER TABLE orders ALTER COLUMN tenant_id SET STATISTICS 1000;` then run `ANALYZE orders;`. Higher targets slow `ANALYZE` proportionally and enlarge `pg_statistic`.
- **Cross-column correlation:** create multivariate stats with [`CREATE STATISTICS`](https://www.postgresql.org/docs/current/sql-createstatistics.html):
  - `ndistinct`: joint distinct counts for `GROUP BY a, b`.
  - `dependencies`: functional dependencies (`a -> b`).
  - `mcv`: joint most-common value lists for correlated `WHERE a = $1 AND b = $2`.
- **MySQL InnoDB note:** InnoDB maintains persistent optimizer stats (`ANALYZE TABLE`, `innodb_stats_persistent_sample_pages` sample-page count, default `20`).

### JIT planning-time spikes

**PostgreSQL 19 disables JIT by default** ([PG 19 Release Notes](https://www.postgresql.org/docs/19/release-19.html)); PostgreSQL 18 and earlier enable it by default. With `jit = on`, a query whose estimated cost exceeds `jit_above_cost` (`100000`) has its expressions and tuple deforming compiled with LLVM ([JIT compilation](https://www.postgresql.org/docs/current/jit.html)). On short OLTP queries that misestimate high cost, JIT compile overhead can dominate total latency. Check `EXPLAIN ANALYZE` for a `JIT:` block and consider raising thresholds or keeping `jit = off` for OLTP roles.

## Reading EXPLAIN (ANALYZE, BUFFERS)

Starting in **PostgreSQL 18**, `EXPLAIN ANALYZE` **automatically includes `BUFFERS` output** and reports per-node **`Index Searches`** counts ([PG 18 Release Notes](https://www.postgresql.org/docs/18/release-18.html)). On older versions, pass `BUFFERS` explicitly:

```sql
EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT)
SELECT tenant_id, status, created_at, total_cents
FROM orders
WHERE tenant_id = 42 AND status = 'open'
ORDER BY created_at DESC
LIMIT 20;
```

What to read first ([using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)):

| Field | What it tells you | Red flag |
| :--- | :--- | :--- |
| `rows=` vs `actual rows=` | Estimated vs real cardinality per loop | Off by `10×` or more (rule of thumb) → stale stats, skewed column, or missing extended stats |
| `loops=` | Number of times node executed | `actual time` and `rows` are *per loop* averages—multiply by `loops` for true work |
| `Buffers: shared hit / read` | `8 KB` pages served from buffer cache vs OS/disk read | High `shared hit + read` relative to rows returned → poor index selectivity or bloat |
| `Buffers: temp read / written` | Sort/hash spills to temporary disk files | Increase `work_mem` carefully (remember it is *per node*, not per query) or avoid the sort with an index |
| `Heap Fetches:` (IOS) | Visibility-map misses requiring heap checks | High count on a covering index → lagging `VACUUM` / hot page churn |
| `Filter:` + `Rows Removed by Filter:` | Post-index or seq-scan discards | Large removed count → missing/misordered composite column or non-sargable predicate |
| `Index Searches:` (PG 18+) | Number of B-tree descents inside one scan node | High count → skip scan over many leading values, or a wide `IN (...)` list |

### A reproducible run

The following comes from a local PostgreSQL 18 instance with one million synthetic orders, about a fifth of them belonging to tenant 42. Parallel query and JIT were off to keep plans small. Buffer and row counts should reproduce closely; milliseconds depend on the machine.

```sql title="setup.sql"
CREATE TABLE orders (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   int         NOT NULL,
  status      text        NOT NULL,
  created_at  timestamptz NOT NULL,
  total_cents int         NOT NULL,
  note        text        NOT NULL
);
SELECT setseed(0.42);
INSERT INTO orders (tenant_id, status, created_at, total_cents, note)
SELECT CASE WHEN random() < 0.2 THEN 42 ELSE (random() * 99)::int + 1 END,  -- one big tenant
       CASE WHEN r < 0.05 THEN 'open' WHEN r < 0.06 THEN 'pending' ELSE 'shipped' END,
       timestamptz '2026-01-01' + g * interval '20 seconds',
       (random() * 50000)::int,
       repeat('x', 80)
FROM (SELECT g, random() AS r FROM generate_series(1, 1000000) AS g) AS s;
VACUUM ANALYZE orders;
```

The query asks for the tenant's 20 newest open orders. With only the primary key, PostgreSQL reads the whole table and throws almost all of it away:

```text
Limit (actual time=28.927..28.929 rows=20.00 loops=1)
  Buffers: shared hit=256 read=17926 written=2
  ->  Sort (actual rows=20.00)
        Sort Method: top-N heapsort  Memory: 27kB
        ->  Seq Scan on orders (actual rows=10316.00)
              Filter: ((tenant_id = 42) AND (status = 'open'::text))
              Rows Removed by Filter: 989684
```

After `CREATE INDEX idx_orders_keyset ON orders (tenant_id, status, created_at DESC, id DESC)`, the sort disappears and the scan stops at 20 rows:

```text
Limit (actual time=0.021..0.034 rows=20.00 loops=1)
  Buffers: shared hit=16 read=3
  ->  Index Scan using idx_orders_keyset on orders (actual rows=20.00)
        Index Cond: ((tenant_id = 42) AND (status = 'open'::text))
        Index Searches: 1
```

(Both plans are trimmed to the lines that matter.) The same index shows the other behaviours in this note:

| Change | What the plan reports |
| :--- | :--- |
| `LIMIT 20 OFFSET 5000` | 5,020 rows read, 3,875 buffers |
| Keyset `(created_at, id) < (…)` for the same page | 20 rows read, 20 buffers |
| `count(*) WHERE status = 'pending'` (leading column omitted) | Skip scan: `Index Searches: 102`, one per tenant plus bounds |
| Index-only scan on `(tenant_id, status, created_at DESC) INCLUDE (total_cents)` after `VACUUM` | `Heap Fetches: 0`, 4 buffers |
| Same query after updating `note` on that tenant's open rows | `Heap Fetches: 40`, 44 buffers |

That last update changed no indexed column, yet none of the 10,316 updates was HOT, because the freshly loaded pages had no free space. The same data in a copy of the table created with `fillfactor = 90` made all 10,316 of them HOT.

### Scan types at a glance

| Scan node | Mechanism | Typical trigger |
| :--- | :--- | :--- |
| **Seq Scan** | Streams heap pages sequentially | Small table, or a large share of rows matches |
| **Index Scan** | Walks index, fetches heap tuple per match | Few rows match, or a small `LIMIT` with matching `ORDER BY` |
| **Index Only Scan** | Reads index leaves; checks `_vm` fork before skipping heap | Covering index + clean visibility map |
| **Bitmap Index Scan + Bitmap Heap Scan** | Builds page/lossy bitmap, then fetches heap in physical order | A middling share of rows or combining indexes via `BitmapAnd` / `BitmapOr` ([combining indexes](https://www.postgresql.org/docs/current/indexes-bitmap-scans.html)) |

### Cross-engine planner notes

- **Prepared statement caching (PostgreSQL `plan_cache_mode`):** repeated prepared statements can switch from custom (value-specific) to generic plans. Skewed tenant IDs can suffer from a bad generic plan; test `plan_cache_mode = force_custom_plan` when diagnosing parameter-dependent regressions ([query planning](https://www.postgresql.org/docs/current/runtime-config-query.html)).
- **MySQL Index Condition Pushdown (ICP):** evaluates indexed-column predicates inside the storage engine before fetching the full clustered row (`Using index condition` in `EXPLAIN`).
- **SQL Server parameter sniffing:** caches a plan compiled for the first parameter value; modern mitigations include `OPTION (RECOMPILE)`, `OPTIMIZE FOR`, and SQL Server 2022+ Parameter Sensitive Plan optimization ([Microsoft Learn](https://learn.microsoft.com/en-us/sql/relational-databases/performance/parameter-sensitive-plan-optimization)).

## Join strategies

Once a query joins multiple tables, physical join choice often dominates index choice ([controlling the planner with explicit joins](https://www.postgresql.org/docs/current/explicit-joins.html)):

| Join algorithm | Cost shape | Wins when | Failure hazard |
| :--- | :--- | :--- | :--- |
| **Nested Loop** | `O(R * S)` or `O(R * log S)` with inner index | Outer input is small, inner join key is indexed, or join condition is non-equality (`<`, `>`, `!=`) | Severe blowup when outer row estimate drops `100×` too low (loops explode) |
| **Hash Join** | Build `O(S)` + probe `O(R)` | Equality joins without a matching inner index; smaller input fits the hash memory limit | Spills multi-batch temp files when the build side exceeds `work_mem × hash_mem_multiplier` (multiplier default `2.0`) |
| **Merge Join** | `O(R + S)` on pre-sorted inputs | Large equality joins where both inputs arrive sorted (e.g., matching indexes) | Extra sort step if either input arrives unsorted |

**Diagnostic rule:** never set `enable_seqscan = off` or `enable_nestloop = off` in production. Use them only inside a throwaway `EXPLAIN` session to verify whether an alternate plan *actually* runs faster—if it does, fix the root cause (statistics, missing FK index, `work_mem`, or `random_page_cost`).

## Write amplification, HOT updates, and bloat

### PostgreSQL HOT vs non-HOT updates

With `n` secondary indexes, an `INSERT` updates the heap plus `n` indexes. For `UPDATE`, PostgreSQL MVCC creates a new tuple version ([heap-only tuples](https://www.postgresql.org/docs/current/storage-hot.html)):

```mermaid
flowchart TD
    U["UPDATE writes a new tuple version"] --> Q1{"Any column in a non-summarising<br/>index changed?"}
    Q1 -- yes --> N["Non-HOT: new entry<br/>in every index"]
    Q1 -- no --> Q2{"Free space on<br/>the same page?"}
    Q2 -- no --> N
    Q2 -- yes --> H["HOT: chain on the page,<br/>no new index entries"]
```

- **HOT update (cheap):** triggers only if **no indexed column changes** (BRIN summarizing indexes are exempt) **and** free space remains on the same heap page. The old tuple chains to the new tuple on-page; **zero secondary indexes are modified**.
- **Non-HOT update (expensive):** triggers if *any* indexed column changes *or* the page is full. Every secondary index gets a new entry pointing to the new `ctid`—even indexes on untouched columns.

Track HOT effectiveness via `pg_stat_user_tables`: compare `n_tup_hot_upd` against `n_tup_upd` ([cumulative statistics](https://www.postgresql.org/docs/current/monitoring-stats.html)). Lowering table `fillfactor` below the default `100` (for example to `80–90`, tuned to the update rate) reserves same-page room to keep updates HOT on hot OLTP tables.

**Real-world lesson — Uber (2016):** on PostgreSQL 9.2 with tables carrying many secondary indexes, updating indexed columns generated a new entry in every secondary index, inflating WAL volume, replication traffic, and replica MVCC contention ([Uber Engineering](https://www.uber.com/blog/postgres-to-mysql-migration/)). Read Robert Haas's response alongside it ([Robert Haas](http://rhaas.blogspot.com/2016/08/ubers-move-away-from-postgresql.html)). The underlying difference is that InnoDB avoids unchanged-index writes because secondary indexes reference PKs rather than physical TIDs. PostgreSQL narrows the gap with HOT updates, per-table `fillfactor` tuning, and built-in logical replication (added in PostgreSQL 10, after both posts).

### Measuring and reclaiming bloat

Dead entries from deletes/updates leave empty space inside index pages. **`VACUUM`** marks dead entries reusable without returning allocated index pages to the OS.

Check physical density with [`pgstattuple`](https://www.postgresql.org/docs/current/pgstattuple.html):

```sql
CREATE EXTENSION IF NOT EXISTS pgstattuple;
SELECT tree_level, index_size, avg_leaf_density, leaf_fragmentation
FROM pgstatindex('idx_orders_tenant_status_created');
```

*(Note: a freshly built B-tree with default `fillfactor = 90` starts near `avg_leaf_density = 90%`; treat sustained drops, say below `60–70%`, or high `leaf_fragmentation` as rebuild candidates; the threshold depends on the workload.)*

Reclamation options:

- **`REINDEX INDEX CONCURRENTLY idx_name;`** — rebuilds one index alongside the old one without blocking reads or writes, then swaps atomically ([`REINDEX`](https://www.postgresql.org/docs/current/sql-reindex.html)). Consumes extra CPU, I/O, and disk space during the build.
- **`VACUUM FULL`** rewrites the table and its indexes but holds an `ACCESS EXCLUSIVE` lock for the whole run. Before PostgreSQL 19, the usual online alternative was the [`pg_repack`](https://github.com/reorg/pg_repack) extension.
- **`REPACK (CONCURRENTLY)` (PostgreSQL 19+):** PostgreSQL 19 added a built-in `REPACK` command to reclaim disk space and reorganize table contents online ([PG 19 Release Notes](https://www.postgresql.org/docs/19/release-19.html), [`REPACK`](https://www.postgresql.org/docs/current/sql-repack.html)). With `CONCURRENTLY`, reads and writes continue for most of the run, but the final file swap takes a brief `ACCESS EXCLUSIVE` lock, and you need free disk for a full copy of the table and its indexes.

## Non-blocking builds and pagination

### `CREATE INDEX CONCURRENTLY` and `INVALID` cleanup

Plain `CREATE INDEX` blocks writes for the build duration. Use `CONCURRENTLY` on live tables ([`CREATE INDEX`](https://www.postgresql.org/docs/current/sql-createindex.html), [explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html)):

```sql
CREATE INDEX CONCURRENTLY idx_orders_tenant_status_created
ON orders (tenant_id, status, created_at DESC);
```

- **Lock acquired:** `SHARE UPDATE EXCLUSIVE` — permits concurrent `SELECT`, `INSERT`, `UPDATE`, `DELETE` while blocking concurrent `VACUUM`, `ANALYZE`, and schema DDL on the same table.
- **Two table scans:** inserts an `INVALID` catalog entry in transaction 1, waits for active writers, runs scan 1, waits again, runs scan 2 to catch concurrent writes, then marks the index valid. Cannot run inside a transaction block.
- **Progress tracking:** poll `pg_stat_progress_create_index` ([progress reporting](https://www.postgresql.org/docs/current/progress-reporting.html)).
- **Failure cleanup:** if the build fails (e.g., uniqueness violation or cancelled lock wait), PostgreSQL leaves an `INVALID` index that still incurs write overhead! On failed `REINDEX CONCURRENTLY`, transient indexes carry a `_ccnew` suffix ([`REINDEX`](https://www.postgresql.org/docs/current/sql-reindex.html)). Inspect and clean up promptly:

```sql
SELECT indexrelid::regclass, indisvalid, indisready
FROM pg_index
WHERE NOT indisvalid;

-- Drop failed concurrent build, then retry:
DROP INDEX CONCURRENTLY idx_orders_tenant_status_created;
```

### Pagination: `OFFSET` vs keyset (cursor)

`OFFSET` still reads and discards every skipped row from the index/heap before returning the requested page. Keyset pagination seeks directly past the last seen row using a deterministic unique tie-breaker:

```sql
-- Deep page degrades linearly with depth:
SELECT id, tenant_id, status, created_at, total_cents
FROM orders
WHERE tenant_id = $1 AND status = 'open'
ORDER BY created_at DESC, id DESC
LIMIT 20 OFFSET 19980;

-- Constant leaf seek using composite index (tenant_id, status, created_at DESC, id DESC):
SELECT id, tenant_id, status, created_at, total_cents
FROM orders
WHERE tenant_id = $1
  AND status = 'open'
  AND (created_at, id) < ($2, $3)
ORDER BY created_at DESC, id DESC
LIMIT 20;
```

| Page (`LIMIT 20`) | `OFFSET` rows scanned | `OFFSET` rows discarded | Keyset rows scanned | Work ratio |
| :--- | :--- | :--- | :--- | :--- |
| Page `1` | `20` | `0` | `20` | `1×` |
| Page `10` | `200` | `180` | `20` | `10×` |
| Page `100` | `2,000` | `1,980` | `20` | `100×` |
| Page `1,000` | `20,000` | `19,980` | `20` | `1,000×` |

**Trade-off:** keyset prevents page drift when new orders arrive and stays constant-work at depth, but requires a unique tie-breaker (`id`) and cannot jump directly to arbitrary page `742`.

## Worked design: a storefront's indexes

Northloom is a made-up direct-to-consumer shop, used to show the arithmetic. None of these figures is a measurement. Rates are **per minute**:

| Input | Value | Basis | Derived rate / arithmetic |
| :--- | :--- | :--- | :--- |
| Monthly active users | `50M` MAU | Scenario input | Context only; does not set query rate |
| Average page views | `20,000 / min` | Scenario input | `20,000 / 60 = 333.3 views/s` (`1.2M / hr`) |
| Peak page views | `100,000 / min` | Assumed (5× average) | `100,000 / 60 = 1,666.7 views/s` |
| Catalog footprint | `20,000` SKUs, `100,000` variants | Assumed | Fits easily in memory on one PostgreSQL primary |
| Origin DB reads (30% CDN miss × 3 queries/view) | `18,000 / min` avg; `90,000 / min` peak | Assumed | `20,000 × 0.30 × 3 = 18,000/min` (`300/s`); `100,000 × 0.30 × 3 = 90,000/min` (`1,500/s`) |
| Order/status writes (2% checkout conversion at peak) | `2,000 / min` peak | Assumed | `100,000 × 0.02 = 2,000 writes/min` (`33.3/s`) — low enough that well-chosen indexes dominate, not write ceiling |

Capacity depends on instance size, working-set fit and query complexity. At `90,000` origin reads and `2,000` writes a minute, one well-indexed PostgreSQL primary is a reasonable starting point: add indexes for the hot queries below, and leave read replicas and sharding until measurements demand them.

| Northloom query | Chosen index | Why this design wins | Rejected / deferred |
| :--- | :--- | :--- | :--- |
| **Tenant recent open orders** (`WHERE tenant_id = $1 AND status = 'open' ORDER BY created_at DESC, id DESC LIMIT 20`) | `(tenant_id, status, created_at DESC, id DESC)` (add `INCLUDE (total_cents)` only if `pg_class.relallvisible` or `pg_visibility` shows a mostly all-visible heap) | Equality, equality, sort, plus a deterministic keyset tie-breaker | `(status, created_at, tenant_id)` scans unrelated tenants |
| **Fulfillment pending queue** (hot small subset `status = 'pending'`) | Partial index `(created_at, id) WHERE status = 'pending'` | Tiny index independent of historical shipped/cancelled orders | Full index on `(status)` alone (low cardinality, bloated) |
| **Catalog sparse attribute filter** (`attributes @> '{"waterproof": true}'`) | `GIN (attributes jsonb_path_ops)` | Compact containment index supporting `@>` without per-attribute columns | `jsonb_ops` (larger) unless `?`/`?\|`/`?&` key-existence queries are required |
| **Account email lookup** (`LOWER(email) = $1`) | Expression B-tree `(LOWER(email))` (unique) — or normalize lowercase on write | Restores sargability and guarantees case-insensitive uniqueness | Plain B-tree on `(email)` (ignored by `LOWER(email)`) |
| **SKU substring search** (`name LIKE '%linen%'`) | `GIN (name gin_trgm_ops)` via `pg_trgm` | Handles leading wildcard without full table scan | Defer dedicated search engine until ranking/faceting outgrows Postgres FTS + trigram |
| **Append-only order audit / event log** (ordered by `recorded_at`) | `BRIN (recorded_at)` (`pages_per_range = 128`) | Tiny footprint, minimal write tax, keeps table HOT-eligible | Full B-tree on `recorded_at` until selective point lookups appear |

## Failure modes and sargable rewrites

| Failure mode | Broken pattern | Mechanism | Fix / rewrite |
| :--- | :--- | :--- | :--- |
| **Function-wrapped column** | `WHERE DATE(created_at) = '2026-12-22'` | B-tree stores raw timestamps, not `DATE(...)` outputs | Range rewrite: `created_at >= '2026-12-22' AND created_at < '2026-12-23'`. An expression index works only for `timestamp without time zone`: `DATE()` of a `timestamptz` depends on the session time zone, so it is not `IMMUTABLE` |
| **Implicit type cast / collation mismatch** | `WHERE id = $1::numeric` on `bigint` (PG); `WHERE order_code = 12345` on `VARCHAR` (MySQL) | Cross-type coercion wraps the column side (PostgreSQL rejects `text = integer` outright; MySQL casts strings to numbers) | Match exact parameter/column types and collations (e.g., `$1::bigint`, `'12345'`) |
| **Leading wildcard `LIKE`** | `WHERE name LIKE '%north%'` | B-tree seeks only up to the first wildcard | Anchor prefix (`'north%'`), or use `pg_trgm` GIN / `tsvector` + GIN |
| **`OR` across single-column indexes** | `WHERE a = $1 OR b = $2` | Single B-tree scan cannot satisfy two independent prefixes; planner falls back to `BitmapOr` or Seq Scan | Composite index if query shape allows, `UNION ALL` (dedupe explicitly), or canonical computed column |
| **Dead / redundant indexes** | `(a)`, `(a, b)`, `(a, b, c)` all present | Duplicate prefixes waste cache and multiply non-HOT writes | Audit `pg_stat_user_indexes` and drop covered prefixes (keep `(a)` only if it enforces uniqueness or fits a specific narrow scan) |
| **Stale stats / correlation skew** | `rows=1` estimated, `actual rows=50000` | Nested Loop chosen on misestimated outer side | Raise per-column statistics target, add `CREATE STATISTICS`, check autovacuum lag |
| **Deep `OFFSET` pagination** | `OFFSET 200000 LIMIT 20` | Scans and discards `200,000` entries per page | Keyset cursor `(created_at, id) < ($ts, $id) LIMIT 20` |
| **Over-indexing hot OLTP table** | Index on every column "just in case" | Kills HOT eligibility, bloats WAL and replication lag | Require a `pg_stat_statements` caller + before/after `EXPLAIN (ANALYZE, BUFFERS)` before adding any index |

## Rollout, rollback, and day-2 observability

### Safe rollout and rollback

1. **Baseline first:** capture `pg_stat_statements` fingerprint (`calls`, `mean_exec_time`, `total_exec_time`, `shared_blks_read`) and `EXPLAIN (ANALYZE, BUFFERS)` before touching schema.
2. **Build online:** run `CREATE INDEX CONCURRENTLY` outside a transaction block with a sensible `lock_timeout` (to avoid queueing behind DDL locks) and monitor `pg_stat_progress_create_index`.
3. **Verify usage:** confirm `indisvalid = true` in `pg_index`, re-run `EXPLAIN (ANALYZE, BUFFERS)` with representative skewed parameters (small and large tenants), and verify the query drops `shared read` / `temp` / execution time without hurting write latency or replication lag.
4. **Rollback:** if write latency, WAL rate, or plan quality regresses, remove the index online via `DROP INDEX CONCURRENTLY`. Dropping an index is reversible (at the cost of a future concurrent rebuild); never drop a `UNIQUE` or `FOREIGN KEY`-supporting index blindly.
5. **Safe drop sequence for unused indexes:** confirm `idx_scan = 0` and stale `last_idx_scan` over a full business cycle (for example `30` days, long enough to include month-end jobs), check replicas too (`pg_stat_user_indexes` is per instance!), then `DROP INDEX CONCURRENTLY`.

### Day-2 observability queries

**Top query consumers (`pg_stat_statements`, [F.34](https://www.postgresql.org/docs/current/pgstatstatements.html)):**

```sql
SELECT query,
       calls,
       round(mean_exec_time::numeric, 2) AS avg_ms,
       round(total_exec_time::numeric, 2) AS total_ms,
       rows,
       shared_blks_hit,
       shared_blks_read
FROM pg_stat_statements
ORDER BY total_exec_time DESC
LIMIT 20;
```

**Unused or stale indexes (`pg_stat_user_indexes`, [27.2](https://www.postgresql.org/docs/current/monitoring-stats.html)):**

```sql
SELECT s.schemaname,
       s.relname AS table_name,
       s.indexrelname AS index_name,
       s.idx_scan,
       s.last_idx_scan,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS size
FROM pg_stat_user_indexes s
JOIN pg_index i ON i.indexrelid = s.indexrelid
WHERE s.idx_scan = 0
  AND NOT i.indisunique
  AND NOT i.indisprimary
ORDER BY pg_relation_size(s.indexrelid) DESC;
```

### Autovacuum defaults and tuning checkpoints

PostgreSQL's visibility map (critical for Index-Only Scans) and dead-tuple cleanup depend on autovacuum ([vacuuming configuration](https://www.postgresql.org/docs/current/runtime-config-autovacuum.html)):

| Parameter | PG 19 default | Operational note |
| :--- | :--- | :--- |
| `autovacuum_vacuum_scale_factor` | `0.2` (20%) | On multi-hundred-million-row tables, waiting for 20% creates massive churn before vacuum triggers |
| `autovacuum_vacuum_threshold` | `50` tuples | Added to `scale_factor × reltuples` |
| `autovacuum_vacuum_max_threshold` | `100,000,000` tuples | **PG 18+** hard ceiling on the computed trigger threshold |
| `autovacuum_vacuum_insert_scale_factor` | `0.2` (multiplies `reltuples` × the unfrozen fraction of the table, PG 18+) | Drives insert-only vacuum so `_vm` `all-visible` bits get set for Index-Only Scans |
| `autovacuum_vacuum_insert_threshold` | `1000` tuples | Set `-1` to disable insert-triggered autovacuum (rarely advisable for IOS tables) |
| `autovacuum_analyze_scale_factor` | `0.1` (10%) | Lower per table on skewed high-growth tables so planner stats stay fresh |
| `autovacuum_analyze_threshold` | `50` tuples | Added to `analyze_scale_factor × reltuples` |
| `autovacuum_naptime` | `1min` | Minimum delay between autovacuum rounds per database |

### Day-2 alerts and runbooks

| Signal | Action / runbook |
| :--- | :--- |
| Any row in `pg_index WHERE NOT indisvalid` | Check failed concurrent DDL logs; `DROP INDEX CONCURRENTLY` `_ccnew` / invalid remnant and retry |
| `Heap Fetches` climbing on covering index query | Check `n_dead_tup`, `last_autovacuum`, and long-running transactions holding snapshots |
| Sudden `temp_blks_written` spike | Inspect top queries for Hash/Sort spills; check `rows` estimate skew first before raising `work_mem` |
| `n_tup_hot_upd / NULLIF(n_tup_upd, 0)` dropping | Audit recent index additions touching updated columns; consider lowering heap `fillfactor` |
| `idx_scan = 0` across primary **and** read replicas | Confirm no monthly batch/migration depends on it, then `DROP INDEX CONCURRENTLY` |

## References

### PostgreSQL internals, index types, and release notes

- [PostgreSQL: Index Types](https://www.postgresql.org/docs/current/indexes-types.html)
- [PostgreSQL: Multicolumn Indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)
- [PostgreSQL: Indexes and ORDER BY](https://www.postgresql.org/docs/current/indexes-ordering.html)
- [PostgreSQL: Combining Multiple Indexes](https://www.postgresql.org/docs/current/indexes-bitmap-scans.html)
- [PostgreSQL: Indexes on Expressions](https://www.postgresql.org/docs/current/indexes-expressional.html)
- [PostgreSQL: Partial Indexes](https://www.postgresql.org/docs/current/indexes-partial.html)
- [PostgreSQL: Index-Only Scans and Covering Indexes](https://www.postgresql.org/docs/current/indexes-index-only-scans.html)
- [PostgreSQL: Preferred Index Types for Text Search](https://www.postgresql.org/docs/current/textsearch-indexes.html)
- [PostgreSQL: B-Tree Indexes](https://www.postgresql.org/docs/current/btree.html)
- [PostgreSQL: GiST Indexes](https://www.postgresql.org/docs/current/gist.html)
- [PostgreSQL: SP-GiST Indexes](https://www.postgresql.org/docs/current/spgist.html)
- [PostgreSQL: GIN Indexes](https://www.postgresql.org/docs/current/gin.html)
- [PostgreSQL: BRIN Indexes](https://www.postgresql.org/docs/current/brin.html)
- [PostgreSQL: Hash Indexes](https://www.postgresql.org/docs/current/hash-index.html)
- [PostgreSQL: Visibility Map](https://www.postgresql.org/docs/current/storage-vm.html)
- [PostgreSQL: Database Page Layout](https://www.postgresql.org/docs/current/storage-page-layout.html)
- [PostgreSQL: Heap-Only Tuples (HOT)](https://www.postgresql.org/docs/current/storage-hot.html)
- [PostgreSQL: `pg_trgm`](https://www.postgresql.org/docs/current/pgtrgm.html)
- [PostgreSQL 19 release notes](https://www.postgresql.org/docs/19/release-19.html)
- [PostgreSQL 18 Release Notes (skip scan, `EXPLAIN ANALYZE` auto-`BUFFERS`, `uuidv7()`, `autovacuum_vacuum_max_threshold`)](https://www.postgresql.org/docs/18/release-18.html)
- [PostgreSQL 10 Release Notes (WAL-logged Hash indexes)](https://www.postgresql.org/docs/release/10.0/)

### Planner, EXPLAIN, and statistics

- [PostgreSQL: Using EXPLAIN](https://www.postgresql.org/docs/current/using-explain.html)
- [PostgreSQL: Statistics Used by the Planner](https://www.postgresql.org/docs/current/planner-stats.html)
- [PostgreSQL: Controlling the Planner with Explicit JOIN Clauses](https://www.postgresql.org/docs/current/explicit-joins.html)
- [PostgreSQL: Resource Consumption (`work_mem`, `maintenance_work_mem`)](https://www.postgresql.org/docs/current/runtime-config-resource.html)
- [PostgreSQL: Query Planning (`seq_page_cost`, `random_page_cost`, `default_statistics_target`, `jit_*`, `plan_cache_mode`)](https://www.postgresql.org/docs/current/runtime-config-query.html)
- [PostgreSQL: Client Connection Defaults (`gin_pending_list_limit`)](https://www.postgresql.org/docs/current/runtime-config-client.html)
- [PostgreSQL: Just-in-Time Compilation (JIT)](https://www.postgresql.org/docs/current/jit.html)
- [PostgreSQL: `ANALYZE`](https://www.postgresql.org/docs/current/sql-analyze.html)
- [PostgreSQL: `CREATE STATISTICS`](https://www.postgresql.org/docs/current/sql-createstatistics.html)

### Maintenance, online DDL, and observability

- [PostgreSQL: `CREATE TABLE` (`fillfactor`)](https://www.postgresql.org/docs/current/sql-createtable.html)
- [PostgreSQL: `CREATE INDEX` (`CONCURRENTLY`, `fillfactor`, `pages_per_range`)](https://www.postgresql.org/docs/current/sql-createindex.html)
- [PostgreSQL: `REINDEX` (`CONCURRENTLY`, `_ccnew`)](https://www.postgresql.org/docs/current/sql-reindex.html)
- [PostgreSQL: `REPACK`](https://www.postgresql.org/docs/current/sql-repack.html)
- [PostgreSQL: Explicit Locking (`SHARE UPDATE EXCLUSIVE`)](https://www.postgresql.org/docs/current/explicit-locking.html)
- [PostgreSQL: Vacuuming (autovacuum defaults)](https://www.postgresql.org/docs/current/runtime-config-autovacuum.html)
- [PostgreSQL: The Cumulative Statistics System (`pg_stat_user_indexes`, `last_idx_scan`)](https://www.postgresql.org/docs/current/monitoring-stats.html)
- [PostgreSQL: Progress Reporting (`pg_stat_progress_create_index`)](https://www.postgresql.org/docs/current/progress-reporting.html)
- [PostgreSQL: `pg_stat_statements`](https://www.postgresql.org/docs/current/pgstatstatements.html)
- [PostgreSQL: `pgstattuple`](https://www.postgresql.org/docs/current/pgstattuple.html)

### Cross-engine, LSM theory, and engineering guides

- [MySQL 8.4 Reference Manual: Clustered and Secondary Indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html)
- [MySQL 8.4 Reference Manual: Persistent Optimizer Statistics](https://dev.mysql.com/doc/refman/8.4/en/innodb-persistent-stats.html)
- [MySQL 8.4 Reference Manual: Index Condition Pushdown](https://dev.mysql.com/doc/refman/8.4/en/index-condition-pushdown-optimization.html)
- [Microsoft Learn: Parameter Sensitive Plan Optimization](https://learn.microsoft.com/en-us/sql/relational-databases/performance/parameter-sensitive-plan-optimization)
- [O'Neil et al., *The Log-Structured Merge-Tree (LSM-Tree)*, Acta Informatica, 1996](https://www.cs.umb.edu/~poneil/lsmtree.pdf)
- [RocksDB Wiki: Compaction](https://github.com/facebook/rocksdb/wiki/Compaction)
- [Uber Engineering: Why Uber Engineering Switched from Postgres to MySQL (2016)](https://www.uber.com/blog/postgres-to-mysql-migration/)
- [Robert Haas: Uber's Move Away from PostgreSQL (2016)](http://rhaas.blogspot.com/2016/08/ubers-move-away-from-postgresql.html)
- [Use The Index, Luke: Indexing LIKE Filters](https://use-the-index-luke.com/sql/where-clause/searching-for-ranges/like-performance-tuning)
