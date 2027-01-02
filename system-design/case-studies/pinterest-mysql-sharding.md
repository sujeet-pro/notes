---
title: "Pinterest: MySQL Sharding from Zero to Billions of Objects"
description: "How Pinterest replaced three unstable clustered stores with sharded MySQL in 2011–2012: 64-bit IDs that carry their own routing, thousands of virtual shards, JSON blobs and application-side joins."
date: 2026-11-01
lastVerified: 2027-01-02
tags: ["case-study", databases, migrations, "distributed-systems", architecture]
---
# Pinterest: MySQL Sharding from Zero to Billions of Objects

In late 2011, Pinterest was doubling its user base every month and a half, had three engineers, and ran five database technologies plus a search cluster. Under that load, Cassandra, Membase and MongoDB kept breaking. The fix was to drop them, keep Redis and Memcache, split MySQL into thousands of small databases, and write each object's shard into its 64-bit ID so that no lookup service has to know where data lives.

This note covers the ID layout, virtual shards, the JSON-blob schema, colocation, the migration, and what the design gives up to stay that simple.

```mermaid
%% Diagram: Pinterest storage stack before vs. after the 2012 MySQL sharding migration
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph BEFORE["Sept 2011 - 'Age of Experimentation'"]
        direction TB
        B1["MySQL<br/>5 sharded DBs + 9 read slaves<br/>(stable)"]
        B2["Cassandra<br/>4 nodes<br/>(cluster-management failures)"]
        B3["Membase<br/>15 nodes / 3 clusters<br/>(unstable cluster mgmt)"]
        B4["MongoDB<br/>3 clusters<br/>(operational complexity)"]
        B5["Redis<br/>10 instances<br/>(stable)"]
        B6["Memcache<br/>8 instances<br/>(stable)"]
    end

    subgraph AFTER["Jan 2012 - sharded MySQL"]
        direction TB
        A1["Sharded MySQL<br/>66 m1.xlarge masters<br/>+ 66 master-master peers"]
        A2["Redis<br/>59 instances"]
        A3["Memcache<br/>51 instances"]
    end

    BEFORE -->|"3 failing NoSQL stores removed<br/>(Cassandra, Membase, MongoDB)<br/>3 -> 6 engineers, 4-5 month migration"| AFTER
```

*The storage stack before and after. Cassandra, Membase and MongoDB are gone, MySQL is the sharded primary store, and Redis and Memcache survived and grew.*

## The design in brief

- A 64-bit object ID holds the shard number, the object type and a per-shard auto-increment ID. Any server can route a request from the ID alone[^pinterest-sharding].
- There are far more **virtual shards** (4,096 MySQL databases at launch) than hosts (8 master-master pairs). Capacity grows by moving whole databases to new hosts. A row never changes shard.
- Each object is a JSON blob in a three-column table, so adding a field needs no schema change.
- Relationships live in separate mapping tables, and joins happen in the application.

The trade is explicit: give up cross-shard joins, cross-shard transactions and automatic rebalancing, and in return almost every query is an indexed lookup on a known MySQL host.

## Context

### The data model

Pinterest users save images and links ("pins") into collections ("boards"). The model is small:

| Entity      | Description                                  | Scale (2012)         |
| ----------- | -------------------------------------------- | -------------------- |
| **Users**   | Accounts with profiles and preferences       | ~11.7 million US monthly uniques (Jan 2012) |
| **Pins**    | Saved images / links with metadata           | ~500 million objects |
| **Boards**  | User-created collections of pins             | tens of millions     |
| **Follows** | User-to-user and user-to-board relationships | ~1.6 billion rows    |

Source: Marty Weiner's QCon and GOTO scaling talks, summarised by [High Scalability](https://highscalability.com/scaling-pinterest-from-0-to-10s-of-billions-of-page-views-a/). Reads fan out heavily: one board page needs the board plus 50 or more pins, each of which could sit on a different shard.

### The stack in September 2011

Pinterest had added one technology after another to keep up[^highscalability]:

| Technology    | Deployment            | State                           |
| ------------- | --------------------- | ------------------------------- |
| **MySQL**     | 5 DBs + 9 read slaves | Stable, but running hot         |
| **Cassandra** | 4 nodes               | Cluster-management failures     |
| **Membase**   | 15 nodes (3 clusters) | Unreliable cluster management   |
| **MongoDB**   | 3 clusters (counters) | Operational complexity          |
| **Redis**     | 10 instances          | Stable                          |
| **Memcache**  | 8 instances           | Stable                          |

The talk counts five database technologies here (Memcache being a pure cache). There was also an Elasticsearch cluster for search, later replaced by Solr, which this note leaves aside. Each system brought its own failure modes, monitoring, backups and on-call knowledge. Three engineers could not stay current on all of them while shipping product. Growth passed 10 million US monthly uniques in January 2012, faster than any standalone site before it [according to comScore](https://techcrunch.com/2012/02/07/pinterest-monthly-uniques/).

> [!NOTE]
> MySQL at this point was **functionally sharded**: users, pins, boards and follows lived in different instances. A hot table forced a whole functional shard to be split, and a new feature meant a new shard. The redesign moved to **key-based sharding**, where every shard has the same schema and the object ID picks the shard.

### How clustering failed

The damaging part was cluster management: the code for membership, data placement and rebalancing. It runs on every node, so one bug can take the whole cluster down. The QCon talk lists these failure modes of clustering stores from first-hand experience, without pinning each one on a product[^highscalability]:

- **Rebalancing broke repeatedly.** Nodes would join or leave, triggering rebalances that did not complete correctly.
- **Data corruption across all nodes.** A bug in the cluster manager can write bad data to every node at once.
- **Data authority failures.** In one case a new secondary, about 80% replicated, declared itself primary, losing ~20% of the data.
- **Lopsided balancing.** Load piles onto one node, and the manual redistribution moves it to one node again.
- **Four outages.** Bugs in the cluster management algorithm took them down four times.

The same talk adds two quieter costs: upgrades were difficult and frightening, and each clustered product had its own small community, so a stuck rebalance came with few tools and few people to ask. In that situation they fell back to MySQL.

> [!IMPORTANT]
> The common thread was a class of bug, not one bug. Clustered stores need their nodes to agree on the state of the cluster, and the code that reaches that agreement is among the hardest in the system. That is where the failures were.

These problems only showed up under real conditions: fast growth, node failures and rebalancing under load. Marty Weiner, who wrote the main account of the redesign, [later put the general point this way](https://medium.com/pinterest-engineering/learn-to-stop-using-shiny-new-things-and-love-mysql-3e1613c2ce14): on the frontier you hit bugs that the rest of the world has never seen.

MySQL, by contrast, had never gone down on them in a way that lost data. When a drive failed, there was a script to get the data back out and ["live another day"](https://medium.com/pinterest-engineering/learn-to-stop-using-shiny-new-things-and-love-mysql-3e1613c2ce14). The least exciting system in the stack was the most reliable one, and it became the foundation.

## How they got to key-based sharding

The talk describes the usual ladder, each rung buying a little time[^highscalability]:

1. One database with foreign keys and joins.
2. One database, denormalised, with a cache.
3. Read slaves and more cache. Replication lag started to show: a row just written looked missing when read from a slave.
4. Several functionally sharded databases with read slaves.
5. Databases sharded by ID, with backup slaves and cache.

Functional sharding ran out when single tables did. At around a billion rows the pin table's indexes no longer fitted in memory and spilled to disk; moving the largest table to its own database helped only until that database filled up. The team's advice afterwards was to shard early if a project is headed for a few terabytes.

## Clustering or sharding

The team [framed the choice](https://highscalability.com/scaling-pinterest-from-0-to-10s-of-billions-of-page-views-a/) as a spectrum with automatic clustering at one end and manual sharding at the other. The question was not which clustered store to use, but whether to use clustering at all.

| | Clustering (Cassandra, Membase, HBase) | Sharding MySQL by hand |
| :--- | :--- | :--- |
| Data placement | Automatic, and data moves between nodes | Decided by the application; data stays put |
| Node coordination | Constant, between all nodes | Nodes do not know about each other |
| Capacity | Rebalance the cluster | Split databases onto more hosts |
| Central risk | Cluster manager bug hits every node | Routing code, about half a page |
| Maturity and hiring | Young in 2011, few experienced engineers | Decades old, widely known |
| What you give up | Predictability and easy debugging | Cross-shard joins and transactions; the application owns routing, IDs and integrity checks |

They chose sharding. The verdict on clustering in the talk was roughly "maybe later, but too complicated today". Weiner's related rule of thumb, ["don't be the biggest"](https://medium.com/pinterest-engineering/learn-to-stop-using-shiny-new-things-and-love-mysql-3e1613c2ce14) user of a technology, points the same way.

The alternatives were to keep fixing the clustered stores or move to a different one. Both keep the part that had failed, a cluster manager that nobody on a three-person team could debug, and the second adds a migration on top. Sharded MySQL needs a migration too, but brings well-understood failure modes, mature tooling (XtraBackup, Innotop, Percona Toolkit), easy hiring and predictable performance.

The talk is frank about the price of sharding[^highscalability]:

- Most joins are gone, and so are transactions that span databases.
- A write to one database can fail while the matching write to another succeeds.
- Constraints move into the application, which has to tolerate the gaps.
- Schema changes need more planning.
- A report means querying every shard and aggregating the results yourself.

## The sharding design

### The 64-bit ID scheme

Every object ID encodes its own location, so there is no lookup table or routing service to depend on[^pinterest-sharding].

```mermaid
%% Diagram: Bit layout of Pinterest's 64-bit object ID
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph ID64["64-bit object ID (signed long)"]
        direction LR
        R["Reserved<br/>bits 63-62<br/>2 bits<br/>= 0"]
        S["Shard ID<br/>bits 61-46<br/>16 bits<br/>0..65,535"]
        T["Type ID<br/>bits 45-36<br/>10 bits<br/>0..1,023"]
        L["Local ID<br/>bits 35-0<br/>36 bits<br/>~68B per shard/type"]
        R --- S --- T --- L
    end

    EX["Pin 241,294,492,511,762,325<br/>shard=3429, type=1 (Pin), local=7,075,733"]
    ID64 -.example.-> EX
```

*Bit layout of Pinterest's 64-bit object ID, showing the 2 reserved bits, 16-bit shard ID, 10-bit type ID, and 36-bit local ID, with a worked example.*

| Field        | Bits | Range                  | Purpose                                                   |
| ------------ | ---- | ---------------------- | --------------------------------------------------------- |
| **Reserved** | 2    | always 0               | Keeps IDs positive in signed 64-bit integers              |
| **Shard ID** | 16   | 65,536 shards          | Identifies the virtual shard holding this object          |
| **Type ID**  | 10   | 1,024 object types     | Object type: Pin = 1, Board = 2, User = 3, etc.           |
| **Local ID** | 36   | ~68 billion per shard  | MySQL `AUTO_INCREMENT` within the shard's table           |

**Construction.**

```python title="ID generation"
# Called after INSERT returns the auto-increment local_id.
# shard_id is determined by colocation rules (see below).
def compose_id(shard_id, type_id, local_id):
    return (shard_id << 46) | (type_id << 36) | local_id
```

**Decomposition.**

```python title="ID parsing"
def decompose_id(object_id):
    shard_id = (object_id >> 46) & 0xFFFF
    type_id  = (object_id >> 36) & 0x3FF
    local_id = object_id & 0xFFFFFFFFF
    return shard_id, type_id, local_id
```

**Worked example** — Pin ID `241294492511762325`[^pinterest-sharding]:

| Extraction | Calculation                               | Result      |
| ---------- | ----------------------------------------- | ----------- |
| Shard ID   | `(241294492511762325 >> 46) & 0xFFFF`     | **3429**    |
| Type ID    | `(241294492511762325 >> 36) & 0x3FF`      | **1** (Pin) |
| Local ID   | `(241294492511762325 >> 0) & 0xFFFFFFFFF` | **7075733** |

So this integer is a Pin on shard 3429, stored in that shard's `pins` table at `local_id = 7075733`.

Why the fields are sized this way:

- **Reserved bits.** Weiner called these ["worth their weight in gold"](https://medium.com/pinterest-engineering/sharding-pinterest-how-we-scaled-our-mysql-fleet-3f341e96ca6f) — a hedge from his compiler-and-chip-design background. Two bits of future flexibility cost nothing but unlock changes to the ID scheme without breaking existing IDs.
- **16-bit shard ID.** 65,536 possible virtual shards, of which only 4,096 were opened at first. New users can be placed on newly opened shards later.
- **10-bit type.** Lets the system know what an ID refers to without querying any database. Only a few types were used initially, but the capacity for 1,024 costs nothing.
- **36-bit local ID.** About 68 billion objects per shard per type.

**Compared with other ID schemes.** Instagram's [Snowflake-style ID](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c) (41-bit timestamp, 13-bit shard, 10-bit sequence) also embeds the shard, but spends bits on time ordering instead of object type. Twitter's Snowflake IDs carry no shard at all, so shard resolution needs a separate mapping. Pinterest gave up time ordering to get the object type, and needs no mapping service. Its team [ruled out a lookup](https://highscalability.com/scaling-pinterest-from-0-to-10s-of-billions-of-page-views-a/) partly because MySQL queries on AWS took about 3 ms, and an extra level of indirection was too expensive.

### Virtual shards and physical topology

The second idea is to separate where data logically lives from which machine holds it.

**Initial deployment.** 4,096 virtual shards across 8 physical MySQL master-master pairs[^pinterest-sharding]. Each pair consists of:

- **Master A**: serves all production reads and writes, in one Availability Zone.
- **Master B**: hot standby via master-master replication, in a different AZ.

Each master hosts **512 separate MySQL databases** (one per virtual shard), named `db00000` through `db04095` across the fleet[^pinterest-sharding].

**Shard-to-host mapping** (held in configuration, distributed via [ZooKeeper](https://medium.com/pinterest-engineering/serving-configuration-data-at-scale-with-high-availability-d7d3f283ed02)):

```python title="Shard configuration"
shard_config = [
    {"range": (0, 511),    "master": "MySQL001A", "slave": "MySQL001B"},
    {"range": (512, 1023), "master": "MySQL002A", "slave": "MySQL002B"},
    {"range": (1024, 1535),"master": "MySQL003A", "slave": "MySQL003B"},
    {"range": (1536, 2047),"master": "MySQL004A", "slave": "MySQL004B"},
    {"range": (2048, 2559),"master": "MySQL005A", "slave": "MySQL005B"},
    {"range": (2560, 3071),"master": "MySQL006A", "slave": "MySQL006B"},
    {"range": (3072, 3583),"master": "MySQL007A", "slave": "MySQL007B"},
    {"range": (3584, 4095),"master": "MySQL008A", "slave": "MySQL008B"},
]
```

**Why virtual shards matter.** When `MySQL001A` runs hot, no row of data has to move. Instead:

```mermaid
%% Diagram: Adding capacity by splitting virtual shards onto a new physical pair
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph BEFORE["Before split"]
        direction TB
        H1["MySQL001A / B<br/>(master-master)"]
        S1["Virtual shards 0-511<br/>(databases db00000..db00511)"]
        H1 --- S1
    end

    subgraph DURING["Replicate, then split config"]
        direction TB
        H1b["MySQL001A / B"]
        H2b["MySQL009A / B (new)"]
        REPL["MySQL replication<br/>(all 512 dbs catch up)"]
        H1b --> REPL --> H2b
    end

    subgraph AFTER["After config push"]
        direction TB
        H1c["MySQL001A / B<br/>shards 0-255"]
        H2c["MySQL009A / B<br/>shards 256-511"]
    end

    BEFORE --> DURING --> AFTER
```

*Adding capacity by splitting virtual shards onto a new master-master pair via MySQL replication and a configuration push. Object IDs never change.*

1. Spin up a new master-master pair (`MySQL009A`/`MySQL009B`).
2. Start MySQL replication from `MySQL001A` to `MySQL009A`.
3. Wait for replication to catch up.
4. Update the configuration: `MySQL001A` keeps shards 0–255, `MySQL009A` takes shards 256–511.
5. Push the new config via ZooKeeper. While it rolls out, writes that still reach the old master are replicated across; then replication is cut[^highscalability].

No rows are rewritten and no IDs change. Only the mapping from shard range to host is new.

> [!IMPORTANT]
> The hard rule: once data lands on a virtual shard, it **never moves to a different virtual shard**[^pinterest-sharding]. The 64-bit ID permanently encodes shard 3429 (or whatever shard was assigned at creation). That removes row-level resharding, and with it the "which node owns this row right now" races. The cost is that a single very large or very hot shard cannot be split further.

### Object tables: the three-column schema

Every shard holds the same tables, one per object type, and the schema is deliberately minimal[^pinterest-sharding]:

```sql title="Object tables"
CREATE TABLE pins (
    local_id INT PRIMARY KEY AUTO_INCREMENT,
    data TEXT,
    ts TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- boards, users and the other object types have the same three columns
```

> [!NOTE]
> The schema is shown as Pinterest published it. A signed `INT` `local_id` tops out at about 2.1 billion rows per table; using the full 36-bit local ID space would need `BIGINT`.

The `data` column stores a **JSON blob** containing all the object's attributes:

```json title="Example pin JSON blob"
{
  "details": "New Star Wars character",
  "link": "http://webpage.com/asdf",
  "user_id": 241294629943640797,
  "board_id": 241294561224164665,
  "source_url": "http://original-source.com/image.jpg"
}
```

**Why JSON in a `TEXT` column?** Schema evolution without `ALTER TABLE`. Adding a field to pins is:

1. Update the application's JSON deserialisation to recognise the new field.
2. Set a default for old records that lack the field.
3. New writes include the field; old records work without migration.

Pinterest reported running [probably only one `ALTER TABLE` in three years](https://medium.com/pinterest-engineering/sharding-pinterest-how-we-scaled-our-mysql-fleet-3f341e96ca6f) under this scheme. On large MySQL tables, `ALTER TABLE` historically required a full table rewrite that could lock writes for hours; even with [online DDL](https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html) introduced in 5.6, copy-rebuild operations still consume disk and replication capacity. Storing attributes as JSON sidesteps the problem. Each blob carries a version number, so applications can upgrade old records as they read and rewrite them[^highscalability].

**Trade-off.** MySQL cannot index or constrain fields inside the blob. Pinterest accepted that because objects are almost always fetched whole by `local_id`. Anything that needs another access path gets its own table, which can be created, backfilled and dropped without touching the objects.

> [!NOTE]
> Pinterest later [contributed column-level compression](https://medium.com/pinterest-engineering/evolving-mysql-compression-part-1-7f8b09666589) to Percona Server (built on an initial patch from Alibaba's Weixiang Zhai). InnoDB page compression effectively capped at ~2:1 for their JSON pin blobs; column compression with a tuned Zlib dictionary [pushed Pin data from ~3:1 to ~3.47:1](https://medium.com/pinterest-engineering/evolving-mysql-compression-part-2-2c3eb0101205). The blob model made these gains possible — the data is uniform JSON, ideal for dictionary-based compression.

The talk also notes that the blob format, which started as JSON, was moving to serialised Thrift[^highscalability]. The design does not care which encoding sits in the column.

### Mapping tables: relationships without joins

Relationships between objects use separate **mapping tables** with a `noun_verb_noun` naming convention[^pinterest-sharding]:

```sql title="Mapping table schema"
-- The original post prints INT here; 64-bit object IDs need BIGINT.
CREATE TABLE board_has_pins (
    board_id BIGINT,
    pin_id BIGINT,
    sequence INT,
    INDEX(board_id, pin_id, sequence)
) ENGINE=InnoDB;
```

| Column                         | Purpose                                   |
| ------------------------------ | ----------------------------------------- |
| **from_id** (e.g., `board_id`) | The source object's 64-bit ID             |
| **to_id** (e.g., `pin_id`)     | The target object's 64-bit ID             |
| **sequence**                   | Ordering value (typically Unix timestamp) |

**Examples.** `user_has_boards`, `board_has_pins`, `user_likes_pins`, `pin_liked_by_user`.

**Mapping tables are unidirectional.** If you need both "board has pins" and "pin belongs to board", you create two separate tables. The mapping table lives on the shard of the **"from" ID** — so `board_has_pins` lives on the board's shard, while `pin_owned_by_board` lives on the pin's shard.

**Why the `sequence` column?** `AUTO_INCREMENT` values from different shards cannot be compared meaningfully — each shard has its own sequence space. Unix timestamps provide a globally monotonic ordering that works across shards for pagination[^pinterest-sharding].

### Data colocation strategy

Objects that are frequently accessed together share a shard:

| Object       | Shard assignment rule                         |
| ------------ | --------------------------------------------- |
| **Users**    | Randomly assigned to a shard at creation      |
| **Boards**   | Same shard as the owning user                 |
| **Pins**     | Same shard as the board they belong to        |
| **Comments** | Same shard as the object being commented on   |

This means loading a user's profile with their boards needs **zero cross-shard queries**. Loading a board with its pins is also typically single-shard, since pins are colocated with their board.

The `board_id` stored in a pin's JSON blob encodes the board's shard in its upper bits. Given any pin, the system extracts `board_id`, decomposes it to get the board's shard, and queries that shard directly — no secondary lookup needed.

### Read and write paths

**Write path: creating a new pin.**

```mermaid
%% Diagram: Write path for a new Pin - shard derived from the board ID, no lookup service
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant App as Application
    participant Cfg as Shard config (ZooKeeper)
    participant DB as MySQL master for shard 3429

    App->>App: shard_id = (board_id >> 46) & 0xFFFF -> 3429
    App->>Cfg: which host serves shard 3429?
    Cfg-->>App: MySQL007A
    App->>DB: INSERT INTO db03429.pins (data) VALUES ('<JSON>')
    DB-->>App: AUTO_INCREMENT local_id = 7075734
    App->>App: pin_id = (3429 << 46) | (1 << 36) | 7075734
    App->>DB: INSERT INTO db03429.board_has_pins (board_id, pin_id, sequence)
    DB-->>App: OK
```

*Write path for creating a new pin. Shard is derived from the board_id; no routing service is consulted.*

1. Extract the shard ID from the `board_id` (the pin should colocate with its board).
2. Look up the shard configuration to find the physical host.
3. `INSERT INTO db03429.pins (data) VALUES ('<JSON blob>')` — MySQL returns the `AUTO_INCREMENT` `local_id`.
4. Compose the 64-bit pin ID: `(3429 << 46) | (1 << 36) | 7075734`.
5. Insert into the mapping table on the same shard: `INSERT INTO db03429.board_has_pins (board_id, pin_id, sequence) VALUES (...)`.

**Read path: loading a board with its pins.**

```mermaid
%% Diagram: Loading a board with its pins - colocation collapses most reads to one shard, the tail fans out in parallel
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant App as Application
    participant Cache as Memcache / Redis
    participant DB1 as MySQL shard 3429 (board's home)
    participant DB2 as MySQL shard 1172 (non-colocated pin)
    participant DB3 as MySQL shard 2918 (non-colocated pin)

    App->>Cache: GET board:<board_id>
    Cache-->>App: miss
    App->>DB1: SELECT data FROM boards WHERE local_id = ...
    DB1-->>App: board JSON

    App->>Cache: GET board_has_pins:<board_id>
    Cache-->>App: miss
    App->>DB1: SELECT pin_id FROM board_has_pins WHERE board_id = ... ORDER BY sequence DESC LIMIT 50
    DB1-->>App: 50 pin_ids

    par parallel batch read per shard
        App->>DB1: SELECT data FROM pins WHERE local_id IN (... colocated 48 ids ...)
    and
        App->>DB2: SELECT data FROM pins WHERE local_id IN (... 1 id ...)
    and
        App->>DB3: SELECT data FROM pins WHERE local_id IN (... 1 id ...)
    end

    DB1-->>App: 48 pin blobs
    DB2-->>App: 1 pin blob
    DB3-->>App: 1 pin blob

    Note over App: Wall-clock latency = slowest single shard query
```

*Read path for loading a board's pins. Colocation collapses most reads to the board's home shard; the long tail fans out to other shards in parallel, so wall-clock latency is the slowest single-shard query.*

1. Decompose the `board_id` to extract shard 3429.
2. Look up config: shard 3429 maps to `MySQL007A`.
3. `SELECT data FROM db03429.boards WHERE local_id = <board_local_id>`.
4. `SELECT pin_id FROM db03429.board_has_pins WHERE board_id = <board_id> ORDER BY sequence DESC LIMIT 50`.
5. For each returned `pin_id`, extract its shard. Most are on shard 3429 (colocation); batch them: `SELECT data FROM db03429.pins WHERE local_id IN (...)`.
6. For pin IDs on different shards, group by shard and execute queries **in parallel**.

**Caching.** In practice most reads hit **Memcache** (for individual objects) or **Redis** (for mapping lists) before touching MySQL[^pinterest-sharding]. The 64-bit ID serves as the cache key. Objects fit a plain key-value cache, while mapping lists benefit from Redis's list and sorted-set types.

**A full page, end to end.** A profile page shows how far primary-key and single-index queries go[^highscalability]. The username is first resolved to a user ID in the unsharded user database; everything after that is routed by ID:

```sql title="Queries behind a user profile page"
SELECT body FROM users WHERE id = <local_user_id>;
SELECT board_id FROM user_has_boards WHERE user_id = <user_id>;
SELECT body FROM boards WHERE id IN (<board_ids>);
SELECT pin_id FROM board_has_pins WHERE board_id = <board_id>;
SELECT body FROM pins WHERE id IN (<pin_ids>);
```

Most of these are answered by Memcache or Redis without reaching MySQL.

### Lookups without an ID

Some access patterns don't start with a Pinterest ID — logging in with an email, looking up a user by their Facebook ID, etc. Pinterest handles these with two mechanisms[^pinterest-sharding]:

**Mod shards** for hash-based lookups:

```python title="Mod shard lookup"
shard = int(hashlib.md5(b"user@example.com").hexdigest(), 16) % 4096
```

Dedicated mod-shard servers map external identifiers to Pinterest 64-bit IDs. The hash function determines which mod shard to query.

**Unsharded user table** for global uniqueness. A single, large MySQL database enforces uniqueness constraints on usernames and emails. This avoids distributed uniqueness coordination entirely — the constraint lives in one place.

### Transactions and consistency

**Within a shard**, colocated data lives on one MySQL instance, so ordinary transactions work:

```sql title="Read-modify-write under InnoDB row locks"
BEGIN;
SELECT data FROM db03429.pins WHERE local_id = 7075733 FOR UPDATE;
-- Application: deserialise JSON, modify description, re-serialise.
UPDATE db03429.pins SET data = '<modified JSON>' WHERE local_id = 7075733;
COMMIT;
```

`SELECT ... FOR UPDATE` acquires a row-level lock within InnoDB, preventing concurrent modifications.

**Across shards**, consistency is best-effort. The application writes to each shard separately, so one write can succeed while another fails; background scripts check references and integrity[^highscalability]. For operations that need stronger guarantees, [Weiner notes](https://medium.com/pinterest-engineering/sharding-pinterest-how-we-scaled-our-mysql-fleet-3f341e96ca6f) you can layer a separate distributed transaction log on top — but that complexity is opt-in, not baked into every write.

**No slave reads in production.** Pinterest reads only from the master in production. Replication lag had made fresh records look missing when reads went to a slave. The second master exists for failover, not read scaling.

**Soft deletes.** Rather than `DELETE` rows, the application sets an `active` field to `false` in the JSON blob. This preserves referential integrity in mapping tables and allows data recovery.

## The migration

The team froze features and moved everything across[^highscalability]. They estimated two months; it took four to five.

1. **Write to both.** The application wrote to the old stores and the new shards at the same time.
2. **Backfill.** A farm of workers copied old data to the shards. It ran on a hacked copy of [Pyres](https://github.com/binarydud/pyres), a Python implementation of GitHub's Resque queue on Redis, which Weiner [recommends in the sharding post](https://medium.com/pinterest-engineering/sharding-pinterest-how-we-scaled-our-mysql-fleet-3f341e96ca6f). It worked well enough to replace Celery and RabbitMQ, and was itself later [replaced by PinLater](https://medium.com/@Pinterest_Engineering/pinlater-an-asynchronous-job-execution-system-b8664cb8aa7d).
3. **Reconcile, repeatedly.** Transient errors meant no single pass caught everything, so the copy ran several times. Users also reported gaps, such as missing boards, which triggered more passes.
4. **Move reads.** Once the data looked complete, reads were pointed at the new system and load was raised gradually.

The copy covered about 500 million pins and 1.6 billion follower rows. The lasting lesson is the estimate: for a company doubling every six weeks, an extra two or three months without features is a real cost.

## Outcome

### Growth without redesign

In January 2012, with six engineers:

| Component            | Count          |
| -------------------- | -------------- |
| Web engines          | 90             |
| API engines          | 50             |
| MySQL databases      | 66 (m1.xlarge) |
| Redis instances      | 59             |
| Memcache instances   | 51             |

By October 2012, this had grown to 180 web engines, 240 API engines, 88 MySQL databases (now `cc2.8xlarge`, migrating to SSDs), 110 Redis instances, and 200 Memcache instances — all without changing the sharding architecture[^highscalability].

| Metric                                       | Sept 2011         | Jan 2012                   | Oct 2012                |
| -------------------------------------------- | ----------------- | -------------------------- | ----------------------- |
| **Datastores and caches in the core path**   | 6                 | 3 (MySQL, Redis, Memcache) | 3                       |
| **Engineers**                                | 3                 | 6                          | 40                      |
| **MySQL instances (master + peer)**          | 5 + 9 read slaves | 66 + 66                    | 88 + 88                 |
| **US monthly uniques (comScore)**            | ~2 million        | ~11.7 million              | ~25 million (Sept 2012) |

The team also reported that new engineers were contributing code from their first week, and that MySQL's response time rose linearly with request rate instead of falling off a cliff[^highscalability].

### A decade later

Weiner's [August 2015 post](https://medium.com/pinterest-engineering/sharding-pinterest-how-we-scaled-our-mysql-fleet-3f341e96ca6f) described a design already three and a half years old that "will likely be in there forever". No published account of Pinterest replacing it turned up while checking this note. Meanwhile the platform has grown to:

- **661 million monthly active users** (Q3 2026, [Pinterest earnings release](https://s204.q4cdn.com/369458543/files/doc_earnings/2026/q3/earnings-result/Q3-2026-PressRelease.pdf)).
- **300+ billion ideas (pins)** ([Pinterest Engineering, Nov 2025](https://medium.com/pinterest-engineering/a-decade-of-ai-platform-at-pinterest-4e3b37c0f758)).

### What changed around the shards

Other layers were built, replaced and retired around the sharded core:

| Year (approx.) | Change                                                                                    | Purpose                                                                            |
| ---------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 2013–2014  | Built **Zen** graph service (HBase + MySQL)                                                   | Social graph and feed storage                                                      |
| ~2014      | Built **Terrapin** — read-only, batch-loaded key-value store on HDFS                          | Bulk-served ML and offline-computed datasets that did not fit the OLTP shard model |
| 2016–2017  | Built and open-sourced **[Rocksplicator](https://github.com/pinterest/rocksplicator)**        | RocksDB-based real-time data replication and cluster management                    |
| 2015       | Open-sourced **[mysql_utils](https://github.com/pinterest/mysql_utils)** (archived June 2019) | MySQL lifecycle management tooling                                                 |
| 2016       | Custom MySQL column compression added to Percona Server                                       | Pin-blob compression ratio improved from ~3:1 to ~3.47:1 with tuned dictionary     |
| 2019–2021  | Built **KVStore** (unified key-value service)                                                 | Consolidated 500+ use cases, 4+ PB, 100M+ QPS onto a single RocksDB-backed service |
| 2022–2024  | Adopted **TiDB** for the graph service (PinGraph)                                             | Replaced HBase-backed Zen: up to 10x P99 latency reduction, 50%+ infra savings     |

The HBase layer added in 2013 was eventually deprecated — [at its peak roughly 50 clusters, 9,000 EC2 instances, and 6+ PB of data](https://medium.com/pinterest-engineering/hbase-deprecation-at-pinterest-8a99e6c8e6b7). Terrapin's API forced callers to know its internal architecture, and it was [retired in favour of KVStore during the 2019–2021 unification](https://medium.com/@Pinterest_Engineering/3-innovations-while-unifying-pinterests-key-value-storage-8cdcdf8cf6aa). Pinterest selected TiDB after [evaluating 10+ datastores](https://medium.com/pinterest-engineering/tidb-adoption-at-pinterest-1130ab787a10).

### MySQL tooling

Pinterest [open-sourced its MySQL management tools](https://medium.com/pinterest-engineering/open-sourcing-pinterest-mysql-management-tools-7a9f90cffc9) as `mysql_utils` (archived June 2019). The list shows what running this design involves:

| Category                | Tools                                                                               |
| ----------------------- | ----------------------------------------------------------------------------------- |
| **Server lifecycle**    | `launch_replacement_db_host.py`, `mysql_restore.py`, `mysql_failover.py`            |
| **Backup and recovery** | `mysql_backup.py` (XtraBackup), `archive_mysql_binlogs.py` (point-in-time recovery) |
| **Monitoring**          | `check_mysql_replication.py`, `mysql_checksum.py` (daily `pt-checksum` verification) |
| **Shard management**    | `find_shard_mismatches.py`, `fix_orphaned_shards.py`, `schema_verifier.py`          |

The operational philosophy was **immutable servers**: MySQL instances were launched, lived, and died with minimal configuration changes. Upgrades happened by launching a replacement, replicating data, and failing over — never by mutating an existing host in place.

## Lessons

### Judge a datastore by how it fails

In 2011 the clustered stores offered more features than MySQL and failed in ways nobody could diagnose. Warning signs worth taking seriously:

- The technology is only a few years old and sits on a critical path.
- You would be one of its largest users.
- Its issue tracker has data-loss reports, or its documentation describes rare cases that end in data loss.
- A rebalance has already caused an incident.
- Scaling needs coordinated action across every node rather than adding one.

### Keep coordination off the data path

Each MySQL pair is independent: no gossip, no elections, no rebalancing. What coordination remains, a small map from shard range to host, changes rarely and is easy to inspect. Routing bugs in application code can be read, tested and fixed by the people who wrote them, which is rarely true of a bug inside a database's cluster layer. A routing layer or shard-map service that every request depends on, and that needs a central update for each new shard, is the opposite smell.

### Put location in the identity

Encoding the shard in the ID removes a lookup service, its cache and its outages. The price is that placement is permanent: an object cannot move to another shard without getting a new ID. Reserve a few bits; they are cheap now and impossible to add later.

### Over-provision logical shards

4,096 databases on 8 pairs looks odd on day one and pays off on every split. Some shards will run hotter than others, which monitoring and targeted splits have to handle.

### Blobs trade indexing for agility

The JSON column removes nearly all schema migrations. It is the wrong trade if the workload filters, sorts or aggregates on arbitrary fields, if the database has to enforce constraints such as `CHECK` or `UNIQUE` on individual fields, or if objects are large enough that decoding a whole blob to read one field is too expensive.

### Small teams need fewer moving parts

The consolidation was less a verdict that MySQL beats every alternative than a recognition that three engineers can operate only so many things.

## When to copy this

It fits when most queries are primary-key lookups, the data has a natural ownership tree (user, boards, pins), writes must scale horizontally, and the team wants to operate as few systems as possible.

It fits badly when:

- You need ad-hoc filtering or aggregation over all the data. Feed a separate analytical store.
- Multi-entity joins or cross-shard transactions are core operations. A distributed SQL database will hurt less than rebuilding them in the application.
- The data fits comfortably on one MySQL server. Do not shard yet.

Before copying it, work out what share of queries are key lookups, which entities are always read together, and how the bits of your ID will be split. Remember that resharding is the part this design deliberately does not solve.

## References

- [Sharding Pinterest: How We Scaled Our MySQL Fleet — Pinterest Engineering Blog](https://medium.com/pinterest-engineering/sharding-pinterest-how-we-scaled-our-mysql-fleet-3f341e96ca6f) — Canonical post on the sharding design.
- [Learn to Stop Using Shiny New Things and Love MySQL — Pinterest Engineering](https://medium.com/pinterest-engineering/learn-to-stop-using-shiny-new-things-and-love-mysql-3e1613c2ce14) — The design philosophy behind the MySQL decision.
- [Scaling Pinterest: From 0 to 10s of Billions of Page Views a Month — High Scalability](https://highscalability.com/scaling-pinterest-from-0-to-10s-of-billions-of-page-views-a/) — Notes from Marty Weiner's QCon SF 2012 talk.
- [Scaling Pinterest — QCon San Francisco 2012 (Yashwanth Nelapati, Marty Weiner)](https://www.infoq.com/presentations/Pinterest/) — Original conference presentation.
- [Scaling Pinterest — Marty Weiner, GOTO 2014 (YouTube)](https://www.youtube.com/watch?v=jQNCuD_hxdQ) — Updated talk covering technology selection philosophy.
- [Open-Sourcing Pinterest MySQL Management Tools — Pinterest Engineering](https://medium.com/pinterest-engineering/open-sourcing-pinterest-mysql-management-tools-7a9f90cffc9) — MySQL tooling and operational practices.
- [pinterest/mysql_utils — GitHub](https://github.com/pinterest/mysql_utils) — Open-source MySQL management toolkit (archived June 2019).
- [PinLater: An asynchronous job execution system — Pinterest Engineering](https://medium.com/@Pinterest_Engineering/pinlater-an-asynchronous-job-execution-system-b8664cb8aa7d) — Successor to the Pyres-based migration scripting farm.
- [Evolving MySQL Compression, Part 1 — Pinterest Engineering](https://medium.com/pinterest-engineering/evolving-mysql-compression-part-1-7f8b09666589) — Custom column compression for JSON blobs.
- [Evolving MySQL Compression, Part 2 — Pinterest Engineering](https://medium.com/pinterest-engineering/evolving-mysql-compression-part-2-2c3eb0101205) — Compression dictionary tuning and the 3:1 → 3.47:1 improvement.
- [3 Innovations While Unifying Pinterest's Key-Value Storage — Pinterest Engineering](https://medium.com/@Pinterest_Engineering/3-innovations-while-unifying-pinterests-key-value-storage-8cdcdf8cf6aa) — KVStore unification (2019–2021); 500+ use cases, 4+ PB, 100M+ QPS.
- [Open-sourcing Rocksplicator — Pinterest Engineering](https://medium.com/pinterest-engineering/open-sourcing-rocksplicator-a-real-time-rocksdb-data-replicator-558cd3847a9d) — RocksDB replication framework.
- [HBase Deprecation at Pinterest — Pinterest Engineering](https://medium.com/pinterest-engineering/hbase-deprecation-at-pinterest-8a99e6c8e6b7) — Why HBase was deprecated and lessons learned.
- [Why Pinterest Modernized Their Graph Service with Distributed SQL — PingCAP](https://www.pingcap.com/blog/why-pinterest-modernized-graph-service-distributed-sql/) — TiDB / PinGraph adoption: up to 10x P99 latency reduction, 50%+ cost savings.
- [Sharding & IDs at Instagram — Instagram Engineering](https://medium.com/instagram-engineering/sharding-ids-at-instagram-1cf5a71e5a5c) — Contrast: Snowflake-style ID with embedded timestamp.
- [MySQL Online DDL Operations — MySQL 8.0 Reference Manual](https://dev.mysql.com/doc/refman/8.0/en/innodb-online-ddl-operations.html) — How `ALTER TABLE` actually behaves on InnoDB at scale.

[^pinterest-sharding]: Marty Weiner, [Sharding Pinterest: How we scaled our MySQL fleet](https://medium.com/pinterest-engineering/sharding-pinterest-how-we-scaled-our-mysql-fleet-3f341e96ca6f), Pinterest Engineering, Aug 2015. Canonical primary-source description of the ID scheme, virtual shards, object/mapping schema, mod shards, and consistency model.
[^highscalability]: Todd Hoff, [Scaling Pinterest — From 0 to 10s of Billions of Page Views a Month in Two Years](https://highscalability.com/scaling-pinterest-from-0-to-10s-of-billions-of-page-views-a/), High Scalability, Apr 2013. Detailed write-up of Marty Weiner and Yashwanth Nelapati's QCon SF 2012 talk; source for stack composition, instance counts, failure-mode breakdown, and migration timeline.
