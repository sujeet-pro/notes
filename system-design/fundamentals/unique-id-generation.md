---
title: Unique ID Generation in Distributed Systems
description: "How UUID v4, UUID v7, Snowflake, ULID, and KSUID trade off coordination, sortability, collision probability, and B-tree locality — with the RFC 9562 standardisation of UUID v7 (May 2024) and PostgreSQL 18's native uuidv7() support (September 2025) as the new defaults."
date: 2026-09-20
lastVerified: 2027-01-02
tags: ["system-design", "distributed-systems", databases, postgresql]
---
# Unique ID Generation in Distributed Systems

Distributed identifier design is a three-way trade between **coordination cost**, **sortability**, and **information leakage**. Pure random IDs scale infinitely but destroy index locality. Centralised counters give perfect ordering but won't survive sharding. Time-ordered IDs split the difference, and since [RFC 9562](https://www.rfc-editor.org/rfc/rfc9562.html) (May 2024) and [PostgreSQL 18](https://www.postgresql.org/about/news/postgresql-18-released-3142/) (September 2025), the default for new tables in distributed systems should be **UUID v7** unless one of three constraints — strict 64-bit budget, hiding creation time in public IDs, or single-DB ordering — pulls you elsewhere.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    START(["New table /\nnew system"]) --> Q_ORDER{"Need time ordering\nor good index locality?"}

    Q_ORDER -->|"No, or creation time\nmust stay hidden"| UUID4["UUID v4\n(random)"]
    Q_ORDER -->|"Yes"| Q_64{"Hard 64-bit budget?\n(BIGINT, legacy schema)"}

    Q_64 -->|"Yes"| Q_COORD{"Can assign worker IDs\nat deploy time?"}
    Q_COORD -->|"Yes"| SNOW["Snowflake\n(41+10+12 bits)"]
    Q_COORD -->|"No"| FLAKE["Sonyflake\n(machine ID from private IP)"]

    Q_64 -->|"No, 128 bits is fine"| Q_STR{"Need a short\nstring form?"}
    Q_STR -->|"No"| UUID7["UUID v7\n(RFC 9562)"]
    Q_STR -->|"Yes"| ULID["ULID\n(26-char Base32)"]
```

*Decision tree for picking a unique ID generator. UUID v7 is the default; you only deviate when a hard constraint forces it.*

## The mental model

Every ID generator answers four questions. Pick the trade-offs you can live with first; the format follows.

| Question                                                                          | Cheap answer (no coordination)                                | Expensive answer                            |
| :-------------------------------------------------------------------------------- | :------------------------------------------------------------ | :------------------------------------------ |
| **Where does uniqueness come from?**                                              | Enough randomness that collisions are negligible              | A central authority (DB sequence, ZooKeeper) |
| **Where does ordering come from?**                                                | A timestamp baked into the high bits                          | A monotonic counter from a single writer    |
| **Where does space partitioning come from?**                                      | Worker / shard ID encoded into the value                      | A separate routing table                    |
| **What does the ID leak?**                                                        | Creation time at chosen precision; sometimes worker location  | Nothing (pure random)                       |

The five families covered in this article each pick a different point on those axes:

| Family                       | Bits   | Random bits | Time field          | Coordination required        | RFC / spec |
| :--------------------------- | :----- | :---------- | :------------------ | :--------------------------- | :--------- |
| **UUID v4** (random)         | 128    | 122         | none                | none                         | [RFC 9562 §5.4](https://www.rfc-editor.org/rfc/rfc9562.html#name-uuid-version-4) |
| **UUID v7** (time + random)  | 128    | 74          | 48-bit Unix ms      | none                         | [RFC 9562 §5.7](https://www.rfc-editor.org/rfc/rfc9562.html#name-uuid-version-7) |
| **Snowflake** (time + node)  | 64     | 0           | 41-bit ms (custom epoch) | worker / datacenter ID  | [twitter-archive/snowflake](https://github.com/twitter-archive/snowflake/tree/snowflake-2010) |
| **ULID** (time + random)     | 128    | 80          | 48-bit Unix ms      | none                         | [ulid/spec](https://github.com/ulid/spec) |
| **KSUID** (time + random)    | 160    | 128         | 32-bit s (custom epoch) | none                       | [segmentio/ksuid](https://github.com/segmentio/ksuid) |

> [!NOTE]
> RFC 9562 [obsoletes RFC 4122](https://www.rfc-editor.org/rfc/rfc9562.html#section-1) and adds three new versions: UUID v6 (v1 with the timestamp reordered), UUID v7 (Unix-ms + random), and UUID v8 (custom layout). It also explicitly catalogues 16 prior community designs — including ULID, Snowflake, KSUID, and Instagram's ShardingID — as the [motivation for v7](https://www.rfc-editor.org/rfc/rfc9562.html#section-2.1).

## Why coordination is the real cost

In a single PostgreSQL or MySQL instance, `BIGSERIAL` / `AUTO_INCREMENT` is unbeatable: 8 bytes, increasing in allocation order, built into the engine. The moment writes spread across shards, regions, or independent processes, that single counter becomes a coordination point — every insert pays a network round-trip or risks duplicates.

The classic workaround is Flickr's [ticket-server pattern](https://code.flickr.net/2010/02/08/ticket-servers-distributed-unique-primary-keys-on-the-cheap/): a dedicated MySQL server uses `REPLACE INTO ... ; SELECT LAST_INSERT_ID()` to mint IDs for the rest of the cluster. To survive failure they ran two ticket servers with `auto-increment-increment = 2` and offsets 1 and 2 — even on one box, odd on the other. It works, but you've now built a tiny distributed system whose only product is integers.

Twitter ran into the same wall when migrating from MySQL to Cassandra. Their [Snowflake README](https://github.com/twitter-archive/snowflake/tree/snowflake-2010) opens with the line that summarises the whole problem space:

> As we at Twitter move away from Mysql towards Cassandra, we've needed a new way to generate id numbers. There is no sequential id generation facility in Cassandra, nor should there be.

Their requirements are still the canonical checklist for any distributed ID:

- **Performance:** ≥ 10k IDs/sec/process, ≤ 2 ms response.
- **Uncoordinated:** generators must not talk to each other.
- **Roughly time-ordered (k-sorted):** within ~1 s, ideally tens of ms.
- **Directly sortable** without parsing.
- **Compact:** ≤ 64 bits.

Subsequent designs trade off these requirements differently. UUID v7 drops the 64-bit budget for spec compatibility and zero coordination. ULID drops the worker-ID coordination entirely and accepts the 128-bit cost. KSUID extends the random payload at the cost of 160 bits. Snowflake keeps 64 bits but pays for a worker-ID assignment system.

## How each format actually looks

Each format below gets its bit layout, who uses it, and the trade-offs. The bit positions matter — the **timestamp must occupy the most significant bits** for lexicographic sort to equal time sort, and the version/variant fields must sit exactly where RFC 9562 says they sit, or downstream UUID parsers will reject the value.

### UUID v4 — pure random

122 bits of CSPRNG output, with 4 bits fixed for version (`0100`) and 2 bits fixed for variant (`10`) per [RFC 9562 §5.4](https://www.rfc-editor.org/rfc/rfc9562.html#name-uuid-version-4):

```text title="UUID v4 layout"
xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx
         ^    ^    ^
         |    |    +-- variant bits (y ∈ {8,9,a,b}); rest of nibble random
         |    +------- version 4 (literal '4')
         +------------ 122 random bits total across the dashes
```

What makes v4 attractive is also what makes it expensive at scale: with a CSPRNG, the 122 random bits make enumeration impractical, and they require no coordination whatsoever. That is not access control: [RFC 9562 §8](https://www.rfc-editor.org/rfc/rfc9562.html#section-8) says implementations SHOULD NOT assume UUIDs are hard to guess and MUST NOT use them as security capabilities, so authorise every request. The cost is that consecutive inserts land at uniformly-distributed positions in any B-tree index that uses the UUID as a key.

**Use v4 when:** the ID is exposed publicly and should not reveal its creation time, you don't sort by it, and write volume is low enough that index fragmentation doesn't bite. **Avoid v4 when** the column is a primary key on a write-heavy table; a v7 swap is usually a one-line `ALTER TABLE ... SET DEFAULT uuidv7()`.

### UUID v7 — time + random, RFC 9562

The most significant 48 bits are a Unix millisecond timestamp; the remaining 74 bits (after version + variant) are random or — optionally — partly a sub-millisecond counter[^v7-monotonic]:

[^v7-monotonic]: [RFC 9562 §6.2 — Monotonicity and Counters](https://www.rfc-editor.org/rfc/rfc9562.html#name-monotonicity-and-counters) lists three methods to extend ordering inside a single millisecond: **Method 1** (fixed-bit dedicated counter), **Method 2** (monotonic random — increment the previous random value by a small random delta), and **Method 3** (sub-millisecond timestamp fraction in `rand_a`). PostgreSQL 18's `uuidv7()` uses Method 3: it consumes available sub-ms clock precision into `rand_a`, then fills `rand_b` with random bits ([PG18 docs](https://www.postgresql.org/docs/18/functions-uuid.html)).

```text title="UUID v7 layout (RFC 9562 §5.7)"
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                           unix_ts_ms                          |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|          unix_ts_ms           |  ver  |       rand_a          |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|var|                        rand_b                             |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                            rand_b                             |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

Because the timestamp sits in the high bits in network byte order, raw byte comparison sorts UUID v7 values chronologically — the [RFC explicitly designed this](https://www.rfc-editor.org/rfc/rfc9562.html#section-6.11): "implementations that require sorting (e.g., database indexes) sort as opaque raw bytes without the need for parsing or introspection."

PostgreSQL 18 ([released 2025-09-25](https://www.postgresql.org/about/news/postgresql-18-released-3142/)) ships native `uuidv7()` and extends `uuid_extract_timestamp()` (added in PostgreSQL 17 [for v1](https://www.postgresql.org/docs/17/functions-uuid.html)) to v7. The migration is mechanical:

```sql title="PostgreSQL 18+ migration from v4 to v7"
-- before
ALTER TABLE users ALTER COLUMN id SET DEFAULT gen_random_uuid();

-- after (PG 18+)
ALTER TABLE users ALTER COLUMN id SET DEFAULT uuidv7();

-- existing v4 rows remain valid; only new rows are time-ordered.
SELECT uuid_extract_version(id), uuid_extract_timestamp(id) FROM users;
```

Two details of PostgreSQL's implementation are worth knowing:

- It uses Method 3, and it also [forces each timestamp to be later than the previous one issued by the same backend](https://github.com/postgres/postgres/blob/REL_18_STABLE/src/backend/utils/adt/uuid.c). IDs from one session are therefore strictly increasing; IDs from different sessions are only roughly ordered.
- `uuidv7()` takes an optional `shift interval` that offsets the embedded timestamp, which is useful when backfilling time-ordered IDs for historical rows.

On PostgreSQL 17 and earlier, generate v7 values in the application. The format is the same, so the column type does not change.

**Use v7 when:** the column is a primary key, time-of-creation ordering is useful, and 128 bits is an acceptable storage cost. This is the new default for almost every distributed table.

### Snowflake — 64 bits with worker partitioning

Twitter's [original Snowflake](https://github.com/twitter-archive/snowflake/tree/snowflake-2010) packs 41 bits of timestamp (custom epoch, 69-year horizon), 10 bits of machine ID, and 12 bits of sequence into a signed 64-bit integer:

```text title="Twitter Snowflake layout (64 bits)"
| 1 |        41 bits           |  10 bits   |  12 bits  |
+---+--------------------------+------------+-----------+
| 0 | ms since custom epoch    | machine ID | sequence  |
+---+--------------------------+------------+-----------+
  ^                              ^             ^
  sign bit (always 0)            up to 1024    4096 IDs / ms
                                 generators    per generator
```

The 10 machine-ID bits are usually subdivided into 5 bits of datacenter and 5 bits of worker-within-datacenter, as catalogued on the [Snowflake ID format reference](https://en.wikipedia.org/wiki/Snowflake_ID#Format). That gives 32 datacenters × 32 workers = 1024 generators. Each generator emits up to 4096 IDs per millisecond (`2^12`), for ~4M IDs/sec/generator. X still uses the scheme: its API documentation describes [post and user IDs as Snowflakes](https://docs.x.com/fundamentals/x-ids).

The dominant variants change only the bit allocation:

| Source              | Timestamp | Worker / shard          | Sequence | Epoch start          |
| :------------------ | :-------- | :---------------------- | :------- | :------------------- |
| **Twitter / X**     | 41 bits   | 10 bits (5 dc + 5 worker) | 12 bits | custom (2010)        |
| **Discord**[^disc]  | 42 bits   | 5 worker + 5 process    | 12 bits  | 2015-01-01 UTC (`1420070400000`) |
| **Instagram**[^ig]  | 41 bits   | 13 bits (logical shard) | 10 bits  | custom               |
| **[Sonyflake](https://github.com/sony/sonyflake)** (default) | 39 bits (10 ms) | 16 bits machine | 8 bits | custom |

[^disc]: [Discord API reference — Snowflakes](https://docs.discord.com/developers/reference#snowflakes). Discord uses **42 timestamp bits + 5 internal worker + 5 internal process + 12 increment** — not Twitter's 41+10+12. Both still total 64 bits because Twitter reserves the sign bit. The later epoch keeps Discord IDs numerically smaller than Twitter's for the same instant, and the same scheme covers messages, users, channels, guilds and attachments.

[^ig]: [Sharding & IDs at Instagram](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c). Instagram trades per-shard throughput for shard count: 13-bit shard ID = 8192 shards, but only 1024 IDs / ms / shard. IDs are minted *inside* the database by a PL/pgSQL function that combines the time, the shard ID and a per-shard sequence, so there is no separate ID service and every row is self-routing. The shard ID is *logical*, not physical, so shards can move between hosts without changing IDs.

Worker-ID assignment is the operational tax. Common approaches:

| Strategy                       | Pros                                       | Cons                                                       |
| :----------------------------- | :----------------------------------------- | :--------------------------------------------------------- |
| Static config (env var, file)  | Trivial; no runtime dependencies           | Manual provisioning; reuse on rollback risks duplicates    |
| ZooKeeper / etcd lease         | Dynamic; safe across restarts              | Adds a coordination service and its operational burden     |
| Database table claim on start  | Reuses existing infra                      | Lease release on crash needs a heartbeat / TTL             |
| Kubernetes StatefulSet ordinal | Free, deterministic per pod ordinal        | Tied to one orchestrator; need fallback for raw VMs        |

Snowflake's other operational gotcha is the system clock — if it moves backward (NTP step, leap-second step, VM live migration), the generator either blocks or emits duplicates. The [Twitter README](https://github.com/twitter-archive/snowflake/tree/snowflake-2010) is explicit: *"Snowflake protects from non-monotonic clocks ... If your clock is running fast and NTP tells it to repeat a few milliseconds, snowflake will refuse to generate ids until a time that is after the last time we generated an id."* Run NTP in slew-only mode, or use [chrony without a runtime `makestep`](https://chrony-project.org/doc/4.5/chrony.conf.html#makestep), so the clock never jumps backward.

**Use Snowflake when:** the ID column must fit in `BIGINT` (legacy schemas, existing analytics tooling, mobile clients without 128-bit support), and you already have a story for worker-ID assignment.

### ULID — 128-bit, base32-encoded, monotonic

ULID is a community spec ([ulid/spec](https://github.com/ulid/spec)) that predates and partly inspired UUID v7. Layout: 48 bits of Unix-ms timestamp + 80 bits of randomness, encoded as 26 characters using [Crockford's Base32](https://www.crockford.com/base32.html) (alphabet excludes `I`, `L`, `O`, `U` to avoid OCR/typing confusion):

```text title="ULID layout (128 bits, 26-char encoding)"
| 48 bits timestamp | 80 bits randomness |
+-------------------+--------------------+
|   10 chars        |   16 chars         |    Crockford Base32

Example: 01HZX3K2VW6N1B5RTQDKJWA8MV
         ^^^^^^^^^^                     timestamp (10 chars)
                   ^^^^^^^^^^^^^^^^     randomness (16 chars)
```

The spec defines an explicit **monotonic factory**: when consecutive ULIDs share a millisecond, the random portion is incremented by one (least significant bit) instead of regenerated. If the increment overflows 80 bits within the same millisecond, generation must fail. Same idea as UUID v7 Method 2, but specified at the format level rather than as an option.

ULID's main argument over UUID v7 is the encoding: 26 characters of `[0-9A-Z]` versus 36 characters of hex with dashes. URLs and logs are noticeably shorter, and the alphabet is case-insensitive. The trade-off is that ULID is a community spec, not an IETF standard, so library coverage and database support are thinner.

**Use ULID when:** the string representation matters (URL slugs, copy-paste IDs, log readability) and you don't need RFC compliance. For new code that mostly stays in binary form, UUID v7 wins on standardisation.

### KSUID — 160 bits, 128 random, second precision

[Segment's KSUID](https://github.com/segmentio/ksuid) is the outlier on size and entropy. Layout: 32-bit timestamp (seconds since a custom epoch of `2014-05-13`) + 128 bits of cryptographic randomness, encoded as 27 base62 characters:

```text title="KSUID layout (160 bits)"
|  32 bits   |        128 bits       |
+------------+-----------------------+
|  s since   |   cryptographic       |
| 2014-05-13 |    random payload     |     20 bytes total
+------------+-----------------------+
                                          27 base62 chars
Example: 1srOrx2ZWZBpBUvZwXKQmoEYga2
```

The 128-bit random payload is the deliberate design choice: it gives the same collision resistance as a *full* UUID v4 but stacked on top of a sortable timestamp. Segment's [original KSUID announcement](https://segment.com/blog/a-brief-history-of-the-uuid/) framed it as starting from UUID v4 and adding ordering once *"a requirement to order these identifiers by time emerged"*.

The cost is size: 160 bits is 25% bigger than a UUID; 27 base62 chars beats UUID's 36 hex chars but loses to ULID's 26. The second-only timestamp also means **all KSUIDs created within the same wall-clock second are unordered relative to each other** — fine for "show me all events from yesterday" but useless for "the most recent event."

**Use KSUID when:** you want more random bits than a UUID offers (128 vs 122 in v4 or 74 in v7) and second-level ordering is acceptable. Extra bits do not help if the random number generator itself is broken. Most teams reaching for KSUID would do better with UUID v7.

### Database sequences — the baseline you compare against

`BIGSERIAL` (PostgreSQL) and `AUTO_INCREMENT` (MySQL) are still the right answer for any single-database, single-region table. They generate 8-byte monotonic integers and live happily inside the storage engine. The Flickr ticket-server pattern extends the same idea across shards by running a dedicated allocation database.

The point at which you outgrow a sequence is rarely throughput (`nextval()` is cheap, especially with sequence caching) — it's **distribution**: when a write needs to land on shard S without first round-tripping to a global ID server. That's exactly the constraint Snowflake and UUID v7 solve.

## Why time-ordered IDs win on B-trees

The single biggest engineering reason to prefer UUID v7 / Snowflake / ULID over UUID v4 is database write performance. RFC 9562 itself flags this in [§2.1](https://www.rfc-editor.org/rfc/rfc9562.html#section-2.1): *"UUID versions that are not time ordered, such as UUIDv4 ... have poor database-index locality. ... The resulting negative performance effects on the common structures used for this (B-tree and its variants) can be dramatic."*

The mechanism is straightforward. PostgreSQL and InnoDB indexes are B-trees with leaf pages of 8 KB (PostgreSQL default) or 16 KB (InnoDB default), and InnoDB stores the table itself inside the primary-key tree. An insert must land in the leaf whose key range contains the new value:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph SEQ["Sequential / time-ordered keys"]
        direction TB
        SEQ_NEW["new ID\nlatest ms"] -.->|append| SEQ_L3
        SEQ_ROOT["root"] --> SEQ_INT["internal"]
        SEQ_INT --> SEQ_L1["leaf 1\nold"]
        SEQ_INT --> SEQ_L2["leaf 2\nolder"]
        SEQ_INT --> SEQ_L3["leaf 3\nhot, appending"]
    end

    subgraph RAND["Random keys"]
        direction TB
        R_NEW["new ID\nuniform random"] -.->|targets leaf 2| R_L2
        R_ROOT["root"] --> R_INT["internal"]
        R_INT --> R_L1["leaf 1\nfull"]
        R_INT --> R_L2["leaf 2\nfull"]
        R_INT --> R_L3["leaf 3\nfull"]
        R_L2 -.->|page split| R_L2A["leaf 2a\nhalf full"]
        R_L2 -.->|page split| R_L2B["leaf 2b\nhalf full"]
    end

    SEQ_NOTE["Sequential: one hot leaf,\nminimal WAL, high cache locality"]
    RAND_NOTE["Random: split full pages,\nfragmented index, higher WAL"]
    SEQ --- SEQ_NOTE
    RAND --- RAND_NOTE
```

*Sequential keys append to a single hot leaf page; random keys split full pages, leaving a fragmented, partly empty index.*

With sequential or time-ordered keys, every new row lands in the rightmost leaf page. The page fills, splits once into a new rightmost page, and the cycle repeats. The working set is small (one or two leaves), the buffer pool stays warm, and few distinct pages get dirtied between checkpoints.

With uniformly-random keys, each insert targets a uniformly random leaf. When that leaf has no room, it splits into two half-full pages, which then refill only as random inserts happen to land on them. The result: a "swiss cheese" index whose average page fill settles around 70%, versus about 90% for an append-only one, plus noticeably more WAL (how much more depends on the workload).

In PostgreSQL much of that extra WAL comes from [full-page writes](https://www.postgresql.org/docs/current/runtime-config-wal.html#GUC-FULL-PAGE-WRITES): the first change to a page after each checkpoint logs the whole page. A thousand sequential inserts keep touching the same few leaves; a thousand random inserts into a large index touch close to a thousand different ones.

Real-world numbers from primary-source migrations:

| Source                                                                                                    | Workload                          | Result (time-ordered vs random UUIDs)                   |
| :-------------------------------------------------------------------------------------------------------- | :-------------------------------- | :------------------------------------------------------ |
| [Buildkite (Sept 2023)](https://buildkite.engineering/goodbye-integers-hello-uuids/)                      | Production Postgres; time-ordered, v4-compatible UUIDs | **~50% reduction in WAL rate** and similar drop in write IO, together with several other changes |
| [credativ benchmark on PG 18](https://www.credativ.de/en/blog/postgresql-en/a-deeper-look-at-old-uuidv4-vs-new-uuidv7-in-postgresql-18/) | Synthetic insert workload, 50M rows | UUID v7 load ~12× faster (1m46s vs 20m40s); index ~25% smaller (1,504 vs 1,981 MB) |

> [!IMPORTANT]
> The exact ratio of page splits is workload-dependent. The qualitative claim — random IDs cause materially more splits, larger indexes, and more WAL — is universal. The quantitative claim — "500× more page splits" — varies wildly by row size, fillfactor, table size, and `shared_buffers`. Cite measurements from your own workload, not a blog headline.

The win is largest for tables that are (a) big enough that the working set exceeds the buffer pool, and (b) write-heavy enough that page splits dominate. For a 1M-row lookup table that fits entirely in memory, the difference is invisible.

## Trade-off matrices

The "which one" question collapses to a few orthogonal axes. Each table below holds the others fixed.

### Sortability and ordering precision

| Format     | Lexicographic sort = time sort? | Ordering precision        | Strict monotonic within a node? |
| :--------- | :------------------------------ | :------------------------ | :------------------------------ |
| UUID v4    | No                              | n/a                       | No                              |
| UUID v7    | Yes                             | 1 ms; sub-ms via Method 3 | Implementation-specific (PostgreSQL 18: per backend) |
| Snowflake  | Yes (within a worker)           | 1 ms                      | Yes (sequence guarantees)       |
| ULID       | Yes                             | 1 ms                      | Only with a monotonic factory   |
| KSUID      | Yes (to 1 s)                    | 1 s                       | No                              |
| BIGSERIAL  | Yes (allocation order)          | integer; gaps possible    | Yes with the default `CACHE 1`; cached ranges interleave |

### Coordination and operational burden

| Format     | Generator coordination          | Failure modes to plan for                                           |
| :--------- | :------------------------------ | :------------------------------------------------------------------ |
| UUID v4    | None                            | Weak RNG (VM clones with shared entropy); birthday collisions at extreme scale |
| UUID v7    | None                            | Clock skew across generators (only affects ordering, not uniqueness) |
| Snowflake  | Worker-ID assignment            | Clock running backward; worker-ID reuse on rollback; sequence overflow |
| ULID       | None                            | Clock skew; monotonic-factory rollover within 1 ms                  |
| KSUID      | None                            | Same as v4 (random); plus 1-second ordering coarseness              |
| BIGSERIAL  | One central writer              | SPOF; cross-shard duplicates; cross-region latency                  |

### Storage and on-the-wire size

| Format     | Binary size | Canonical text                       | Postgres column           | Index leaf cost vs `BIGINT` |
| :--------- | :---------- | :----------------------------------- | :------------------------ | :-------------------------- |
| BIGSERIAL  | 8 B         | decimal (≤19 chars)                  | `BIGINT`                  | 1× (baseline)               |
| Snowflake  | 8 B         | decimal (≤19 chars)                  | `BIGINT`                  | 1×                          |
| UUID v4/v7 | 16 B        | 36 chars (hex with dashes)           | `UUID` (16 B internally)  | ~1.4×                       |
| ULID       | 16 B        | 26 chars (Crockford Base32)          | `UUID` or `BYTEA`         | ~1.4× as `UUID`             |
| KSUID      | 20 B        | 27 chars (base62)                    | `BYTEA` or `CHAR(27)`     | ~1.8× as `BYTEA`            |

Index ratios are approximate PostgreSQL primary-key figures: per-entry overhead makes them smaller than the raw key-size ratios. At 1 billion rows, the difference between an 8-byte and 16-byte primary key is 8 GB on the heap and another 8 GB on every index that includes it (PG 13+'s [B-tree deduplication](https://www.postgresql.org/docs/current/btree.html#BTREE-DEDUPLICATION) helps only where values repeat, such as a non-unique foreign-key index; unique keys have nothing to deduplicate).

### Information leakage

| Format    | Leaks creation time      | Leaks node identity    |
| :-------- | :----------------------- | :--------------------- |
| UUID v1   | Yes (100-ns precision)   | Yes (MAC address)      |
| UUID v4   | No                       | No                     |
| UUID v6   | Yes (100-ns precision)   | Only if the MAC is kept |
| UUID v7   | Yes (1 ms)               | No                     |
| Snowflake | Yes (1 ms)               | Yes (worker ID, plain) |
| ULID      | Yes (1 ms)               | No                     |
| KSUID    | Yes (1 s)                | No                     |

> [!CAUTION]
> Anything time-ordered leaks creation time. For public-facing IDs that should not reveal creation time, use UUID v4 or a separate opaque ID. Where mere possession grants access (password-reset tokens, share links), use a dedicated random token from a CSPRNG rather than relying on a UUID: [RFC 9562 §8](https://www.rfc-editor.org/rfc/rfc9562.html#section-8) says UUIDs MUST NOT be used as security capabilities. For internal primary keys, time leakage is almost never a real privacy issue — but for a `users.id` exposed in URLs, an attacker who scrapes the API can build a registration timeline of the user base. If that matters, keep an internal v7 primary key and expose a separate v4 (or HMAC-derived) public ID.

UUID v1 [puts the generator's MAC address](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.1) in the node field unless it is randomised per [§6.10](https://www.rfc-editor.org/rfc/rfc9562.html#section-6.10). UUID v6 has the same field; the RFC says it [SHOULD be random](https://www.rfc-editor.org/rfc/rfc9562.html#section-5.6) but lets implementations keep the MAC. UUIDs embedded in Word documents were [used to help locate the author of the Melissa virus](https://en.wikipedia.org/wiki/Universally_unique_identifier) in 1999. Don't expose v1 or v6 publicly without checking what your library puts in the node field.

## A migration worth reading closely: Buildkite

Buildkite's [migration writeup](https://buildkite.engineering/goodbye-integers-hello-uuids/) is often cited for "how much does v4 → v7 actually save", but read it carefully. Their starting point was the dual-identifier pattern (sequential int primary key plus a UUID secondary key for external use). The ~50% reduction in WAL rate, with a similar drop in write IO, came from switching to time-ordered, *v4-compatible* UUIDs (timestamp in the first 48 bits, version nibble still `4`) together with several other changes over six weeks. While experimenting, they found that setting the version to `7` broke downstream customer systems that validated UUIDs, a reminder that parsers in the wild aren't always RFC-current. Later, while preparing to shard, they adopted UUIDv7 as the primary key for all new tables.

## Common pitfalls

### Using UUID v4 for write-heavy primary keys

Most ORMs default to v4. For a quickstart or prototype, fine. For a table that will exceed your buffer pool, v4 is the wrong default — the index goes fragmented and write latency creeps up over months. Switch to v7 at table-creation time; retrofitting after the fact is painful.

### Treating UUID collisions as impossible

The birthday-paradox math on 122 random bits reaches [50% collision probability](https://en.wikipedia.org/wiki/Universally_unique_identifier) at about `2.7 × 10^18` generated values (roughly `1.18 × 2^61`) — comfortably astronomical for any realistic system. **But** the assumption is uniform CSPRNG output. Real failure modes:

- Forked processes / VM clones with duplicated entropy state.
- Buggy UUID libraries, or ones that fall back to a non-cryptographic RNG such as `Math.random()`.

The defensive pattern is the same regardless of generator:

```sql title="Defensive insert that survives a duplicate ID"
INSERT INTO users (id, email)
VALUES (gen_random_uuid(), 'alice@example.com')
ON CONFLICT (id) DO NOTHING
RETURNING id;
-- No row returned means a collision; retry with a new ID.
```

### Clock skew in Snowflake / UUID v7 generators

Time-based IDs all assume the clock moves forward. NTP step adjustments, leap-second handling and VM live migrations can all move it backward. So can a generator restarting on a host whose clock is behind, such as a rescheduled pod, and an in-memory `lastTimestamp` will not catch that one: persist the last issued timestamp, or wait out the maximum expected skew at start-up. Snowflake breaks loudly (the original implementation refuses to mint IDs while the clock catches up); UUID v7 implementations vary — some block, some advance the timestamp synthetically and consume `rand_a` as a counter (RFC §6.2 *Counter Rollover Handling*).

A defensive Snowflake-style generator handles drift in two regimes:

```ts title="snowflake.ts" showLineNumbers mark={9-19}
const EPOCH = 1577836800000n // 2020-01-01 UTC
const WORKER_BITS = 10n
const SEQ_BITS = 12n
const MAX_SEQ = (1n << SEQ_BITS) - 1n

let lastTimestamp = 0n
let sequence = 0n

function generate(workerId: bigint): bigint {
  let now = BigInt(Date.now()) - EPOCH
  if (now < lastTimestamp) {
    const drift = lastTimestamp - now
    if (drift < 10n) {
      // small drift: busy-wait until the clock catches up
      while (now <= lastTimestamp) now = BigInt(Date.now()) - EPOCH
    } else {
      throw new Error(`Clock moved backward by ${drift}ms; refusing to mint`)
    }
  }
  if (now === lastTimestamp) {
    sequence = (sequence + 1n) & MAX_SEQ
    if (sequence === 0n) {
      // sequence exhausted in this ms; spin to next ms
      while (now <= lastTimestamp) now = BigInt(Date.now()) - EPOCH
    }
  } else {
    sequence = 0n
  }
  lastTimestamp = now
  return (now << (WORKER_BITS + SEQ_BITS)) | (workerId << SEQ_BITS) | sequence
}
```

The [Twitter README's posture](https://github.com/twitter-archive/snowflake/tree/snowflake-2010) is to refuse to mint until the clock passes the last issued timestamp; the 10 ms cutoff here is an illustrative choice so that small drift waits and large drift fails loudly for the operator to investigate. Configure NTP in slew-only mode (`tinker step 0` in `ntp.conf`; in chrony, omit `makestep`, or limit it to startup with `makestep 1.0 3` and start generators after the clock is synchronised) so the clock does not jump backward in production.

### Exposing Snowflake worker IDs

Sequential worker IDs (0, 1, 2, …) embedded in public-facing IDs reveal infrastructure topology — number of workers, datacenter assignment, even crash-and-restart patterns. Hash the worker ID into the worker-ID space rather than using the raw ordinal:

```ts
// Don't:
const workerId = serverIndex % 1024
// Do:
const workerId = createHash('sha256')
  .update(serverName + deploymentSecret)
  .digest()
  .readUInt16BE(0) % 1024
```

Hashing makes duplicates likely (about even odds with only ~38 servers in a 1,024-slot space), so you still need a mechanism to detect collisions on assignment (claim the worker ID via a lease table or ZooKeeper ephemeral node), but the value is no longer informative to an outside observer.

### Mixing UUID v7 generators with mismatched clock skew

Two generators emitting v7 IDs concurrently from clocks 50 ms apart will produce IDs that interleave out of strict global order. This is fine for index locality (the index is still mostly-sorted) but breaks any "newest first" pagination that assumes IDs are globally monotonic. Either accept k-sortedness within ~clock-skew bounds, or carry a separate `created_at` column and sort by that.

## How to choose

For a new system on a modern stack:

- **Default to UUID v7.** Time-ordered, RFC-standardised, native in PG 18, no coordination, no MAC leak. The 128-bit storage cost is rarely the binding constraint.
- **Use Snowflake when** you must fit `BIGINT`, you control deployment well enough to assign worker IDs, and you can tolerate the clock-skew failure mode. Mostly: legacy schemas, mobile clients without 128-bit support, very-high-throughput stream IDs.
- **Use ULID when** the string representation matters (URL slugs, log readability) and RFC compliance doesn't.
- **Use UUID v4 when** a public ID must not reveal creation time. Don't treat any UUID as a security token (RFC 9562 §8), and don't use v4 as a primary key on a write-heavy table.
- **Stick with `BIGSERIAL`** while you remain on a single database. Switch to v7 the moment sharding shows up on the roadmap, not after.

Time-ordered keys are usually a cheap win for write-heavy Postgres or MySQL tables that use UUID v4 primary keys today. Measure on your own workload: Buildkite's ~50% WAL reduction included other changes too.

## References

### Specifications

- [RFC 9562 — Universally Unique IDentifiers (UUIDs)](https://www.rfc-editor.org/rfc/rfc9562.html) — IETF Standards Track, May 2024. Obsoletes RFC 4122; defines v1, v3, v4, v5, v6, v7, v8 and the monotonicity Methods 1/2/3.
- [ulid/spec](https://github.com/ulid/spec) — ULID community specification (Crockford Base32, 48-bit ms timestamp, 80-bit randomness, monotonic factory).
- [segmentio/ksuid](https://github.com/segmentio/ksuid) — KSUID reference implementation and rationale.

### Primary-source design documents

- [Twitter's Snowflake README (2010)](https://github.com/twitter-archive/snowflake/tree/snowflake-2010) — original requirements, layout, and clock-skew posture.
- [Announcing Snowflake — Twitter Engineering](https://web.archive.org/web/20240422012321/https://blog.twitter.com/engineering/en_us/a/2010/announcing-snowflake) (archived copy) — introductory blog post.
- [X developer docs — X IDs](https://docs.x.com/fundamentals/x-ids) — Snowflake IDs in the current API.
- [Sharding & IDs at Instagram](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c) — 41+13+10 layout; PL/pgSQL implementation.
- [Discord API reference — Snowflakes](https://docs.discord.com/developers/reference#snowflakes) — 42+5+5+12 layout, 2015-01-01 epoch.
- [Ticket Servers: Distributed Unique Primary Keys on the Cheap (Flickr, 2010)](https://code.flickr.net/2010/02/08/ticket-servers-distributed-unique-primary-keys-on-the-cheap/) — `REPLACE INTO` two-server pattern.

### Performance and migration evidence

- [Goodbye integers, hello UUIDv7 — Buildkite (Sept 2023)](https://buildkite.engineering/goodbye-integers-hello-uuids/) — time-ordered UUID experiment and UUIDv7 adoption.
- [A deeper look at UUIDv4 vs UUIDv7 in PostgreSQL 18 — credativ](https://www.credativ.de/en/blog/postgresql-en/a-deeper-look-at-old-uuidv4-vs-new-uuidv7-in-postgresql-18/) — synthetic benchmark.
- [PostgreSQL 18 release announcement (2025-09-25)](https://www.postgresql.org/about/news/postgresql-18-released-3142/).
- [PostgreSQL 18 — UUID Functions](https://www.postgresql.org/docs/18/functions-uuid.html) — `uuidv7()`, `uuid_extract_timestamp()`, `uuid_extract_version()`.

### Related primary-source background

- [Snowflake ID — Wikipedia](https://en.wikipedia.org/wiki/Snowflake_ID) — survey of Snowflake variants.
- [Crockford Base32](https://www.crockford.com/base32.html) — encoding used by ULID.
