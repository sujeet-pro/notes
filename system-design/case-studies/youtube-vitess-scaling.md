---
title: "YouTube: Scaling MySQL to Serve Billions with Vitess"
description: "How YouTube built Vitess, a proxy layer that pools connections, polices queries and hides sharding, grew its largest keyspace to 256 MySQL shards, and later moved to Spanner anyway."
date: 2026-11-15
lastVerified: 2027-01-02
tags: ["case-study", databases, "distributed-systems", data, migrations, architecture]
---
# YouTube: Scaling MySQL to Serve Billions with Vitess

YouTube ran on MySQL, outgrew one instance, and sharded it inside the application. That worked until the sharding logic became the problem. Vitess, the proxy layer built to take it back out of the application, is still one of the main ways to shard MySQL. This note covers what it does, how resharding works, what it gives up, and why YouTube eventually left it.

```mermaid
%% Diagram: YouTube database architecture before and after Vitess
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph BV["Before Vitess"]
        direction TB
        A1[Application Code]
        A1 -->|"Shard-aware queries<br/>routing logic embedded"| M1[MySQL shards]
    end

    subgraph WV["With Vitess"]
        direction TB
        A2[Application Code]
        A2 -->|"shard-unaware<br/>queries"| VG[VTGate<br/>Stateless Proxy]
        VG --> VT[VTTablet + MySQL<br/>up to 256 shards]
        TS[Topology Service] -.->|"Shard map"| VG
    end

    BV ~~~ WV
```

*Before: every application knows the shard layout. After: the proxy layer does.*

## The short version

Vitess answers a question many teams eventually face: what if MySQL can't keep up, but moving to another database costs more than scaling the one you have?

- **The core idea**: keep MySQL and put a layer (VTGate + VTTablet) in front of it for connection pooling, query routing and shard management. Applications talk to Vitess as if it were one database. The proxy parses SQL, which is what makes query rewriting, shard routing and safety rules possible.
- **Protection came first**: the first product was a connection pooler that parsed every query and refused the dangerous ones. It became VTTablet.
- **Sharding grew from vertical to horizontal**: unrelated table groups move into separate keyspaces first. Then individual keyspaces are split using Vindexes, pluggable functions that map column values to keyspace IDs and therefore to shards.
- **Resharding without downtime**: new shards copy the data and follow the binlog until they catch up, then traffic switches. VTGate can buffer queries during the short cutover. YouTube's largest keyspace reached 256 shards.
- **The price**: no isolation across shards, restrictions on stored procedures and multi-shard window functions, and care needed with foreign keys. Single-shard lookups are the fast path; everything else is the application's problem or two-phase commit's.

## Context

### The system

YouTube was [acquired by Google in October 2006 for $1.65 billion in stock](https://www.sec.gov/Archives/edgar/data/1288776/000119312506206884/dex991.htm). Its backend ran on MySQL, and stayed on it for more than a decade.

The [Vitess history page](https://vitess.io/docs/24.0/overview/history/) describes the usual ladder. Read replicas came first. Then reads outgrew the replicas, so more replicas. Then writes outgrew the primary, so the data was sharded and the application was changed to pick the right shard before every query.

| Attribute          | Detail (at its later, larger scale)                                                          |
| ------------------ | -------------------------------------------------------------------------------------------- |
| **Database**       | MySQL                                                                                        |
| **Sharding**       | In the application before Vitess; the largest keyspace eventually reached 256 shards[^1]      |
| **Replicas**       | 80–100 replicas per primary on the largest keyspace[^1]                                      |
| **Data centers**   | Replicas spread across 20 data centers[^1]                                                   |
| **Write topology** | All primaries in Mountain View; reads load-balanced to replicas in the local data center[^1] |

[^1]: Jiten Vaidya and Sugu Sougoumarane, [Kubernetes Podcast Episode 81: Vitess](https://kubernetespodcast.com/episode/081-vitess/) (2019).

### The trigger

Vitess development started in 2010. YouTube had already sharded its database by hand, and feature work was slowing under sharding logic that lived in the application[^1]. Operations were no better: as Sougoumarane tells it, every time there was an outage, it was the database ([Database School interview](https://multigres.com/blog/database-school)).

One recurring problem was connections. MySQL pays for every connection, and an application fleet that opens them directly has no ceiling. The nasty version of this is a connection storm:

1. A primary degrades (slow queries, hardware, maintenance) and a replica is promoted.
2. Every web server reconnects to the new primary at once.
3. The new primary, still warming up, can't absorb the stampede and stalls.
4. That triggers another failover, and round it goes.

The LISA '12 abstract describes Vitess as a packaging of the ad-hoc processes and conventions that grew out of managing and scaling MySQL at YouTube[^2].

[^2]: Sugu Sougoumarane and Mike Solomon, [Vitess: Scaling MySQL at YouTube Using Go](https://www.usenix.org/conference/lisa12/vitess-scaling-mysql-youtube-using-go), USENIX LISA '12 (Dec 2012).

### Constraints

- **MySQL everywhere**: schemas, queries and operational tooling were built around it.
- **Google's infrastructure had no place for it**: inside Google, Borg treated local disk as ephemeral. The supported storage systems were Bigtable and Colossus. There was no mounted block storage and nothing for MySQL[^1].
- **The application owned sharding**: queries had to know which shard to target, and cross-shard indexes were maintained by hand.
- **Schema changes were risky**: DDL on a large table could lock it and cause an outage.

## Finding the root cause

Mike Solomon stepped back from firefighting, sat in a coffee shop in Mountain View, and wrote a large spreadsheet: every problem they had, every problem they expected, and candidate solutions. Read as a whole, it pointed at one missing piece, a proxy layer between the application and MySQL that would protect the database ([Sougoumarane interview](https://multigres.com/blog/database-school)). The two of them then pulled out of day-to-day operations to build it.

The problems looked unrelated. Mostly they were management problems, not MySQL defects:

1. **Unbounded connections**: connection counts grew with the application fleet.
2. **No query safety net**: anyone could ship a query with no `LIMIT`, a full scan, or a long-running transaction, and there was no central place to stop it.
3. **Shard topology in application code**: every service needed to know which shard held what, and whether to read from a primary or a replica. Resharding became a multi-team project.
4. **No operational abstraction**: failover, backups, schema changes and shard management were manual or semi-automated.

## How Vitess grew

Vitess did not arrive as a finished design, and the order in which it was built explains most of its shape. This section follows [Sougoumarane's account](https://multigres.com/blog/database-school).

1. **A pooler that reads SQL (VTTablet).** The first product was a connection pooler, but not a dumb one: it parsed every query so that bad ones could be judged and refused before they reached MySQL. It took about a year and launched in 2011, on a pre-1.0 Go, with latency of around 10 ms at first.
2. **Query limits.** One of the first rules added a `LIMIT` to any query that lacked one, capped at 10,000 rows, and returned an error if the result exceeded it. The case that made the point: a user featured on the home page had 250,000 videos, and the page fetched all of them on every hit. Not every developer enjoyed the new wall. Protecting the database won.
3. **A routing layer (VTGate).** After an early lookup table of user-to-shard assignments, YouTube hashed user IDs into a keyspace ID and mapped ranges of keyspace IDs to shards (8, 16, 32, 64...). Videos had to live with their owners, so another lookup table mapped video ID to user ID. Splitting shards was painful. Shard metadata went into ZooKeeper, but applications then had to reload it after every reshard. VTGate fixed that: the application sent a query plus a keyspace ID, and VTGate worked out the shard.
4. **Hiding the keyspace ID.** The keyspace ID was still a physical column on every table, and the application still had to supply it, so no ordinary database driver could talk to Vitess. The next leap was to compute routing from the `WHERE` clause. That meant modelling sharded query execution in relational algebra: find the parts of a query that can be pushed to a single shard unchanged, and do the rest above them. This is what turned an in-house router into something that looks like a database.

**Open source, almost by accident of process.** The team intended to open-source Vitess from early on, so they kept it out of Google's internal Perforce repository and published it on `code.google.com`, then the recommended home. For a while YouTube's production builds came from a Mercurial repository in one of their home directories, until someone pointed out that this needed to be more formal[^1]. Wanting outside users shaped the design: a generic database API was the goal of step 4.

## Architecture

```mermaid
%% Diagram: Vitess architecture. VTGate routes queries, VTTablet fronts each MySQL
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    App[Application] -->|"MySQL protocol<br/>or gRPC"| VG[VTGate<br/>Query Router]
    VG --> VT1[VTTablet<br/>Pool + Safety]
    VG --> VT2[VTTablet]
    VG --> VT3[VTTablet]
    VT1 --> DB1[(Primary)]
    VT2 --> DB2[(Primary)]
    VT3 --> DB3[(Primary)]
    DB1 --> R1[(Replicas)]
    DB2 --> R2[(Replicas)]
    DB3 --> R3[(Replicas)]
    TS[(Topology Service<br/>etcd / ZooKeeper)] -.-> VG
    TS -.-> VT1
    TS -.-> VT2
    TS -.-> VT3
```

*VTGate routes queries, a VTTablet sits next to every MySQL instance, and the Topology Service holds shard metadata.*

### VTGate: the stateless query router

VTGate is the entry point for application queries. It speaks the MySQL wire protocol and gRPC.

- **Parsing and routing**: works out from the SQL which shards hold the data, using Vindexes.
- **Scatter-gather**: for multi-shard queries, sends them in parallel and merges the results.
- **Aggregation**: handles `ORDER BY`, `GROUP BY` and `LIMIT` across shards.
- **Transactions**: tracks which shards a transaction touched and commits them according to the transaction mode.

A read query, end to end: the application sends it to any VTGate; VTGate computes the keyspace ID, looks up the shard range that contains it, picks one of the tablets serving that shard, and forwards the query; VTTablet applies its safety rules (adding a `LIMIT`, rejecting what it must) and runs it on MySQL.

VTGate keeps no durable state, so you scale it by adding instances behind a load balancer. If one dies, clients reconnect to another.

How hard a query is to route depends on whether it lines up with the sharding key. The planner's job, roughly in order of difficulty ([interview](https://multigres.com/blog/database-school)):

| Query shape | What happens |
| :--- | :--- |
| Filter on the sharding key | Sent to one shard as written |
| Join on the sharding key, filtered by it | Still one shard: both sides of the join live together |
| Join on the sharding key, no filter | Sent unchanged to every shard; each answers for its own rows |
| Rows that must combine across shards | Split into the largest parts that can be pushed down, combined in VTGate |

### VTTablet: the per-MySQL sidecar

Every MySQL instance has a VTTablet next to it. It owns the connection to MySQL and everything defensive:

- **Connection pooling**: a bounded pool, built lock-free with atomic operations[^3].
- **Row limits**: `queryserver-config-max-result-size` defaults to [10,000 rows](https://vitess.io/docs/24.0/user-guides/configuration-basic/vttablet-mysql/). Exceeding it returns an error rather than a silently truncated result, and the limit also applies to DML.
- **Query timeouts**: `queryserver-config-query-timeout` kills queries that run too long (default 30 s).
- **Consolidator**: when identical read queries arrive together, later ones wait for the first and share its result. This flattens the thundering herd on a hot row.
- **Query rules**: operators can block a specific query pattern without deploying the application, useful for shutting down a bad query in seconds.
- **Row cache (historical)**: early versions had an optional memcached row cache invalidated from the binlog. It has since been dropped.

[^3]: [Connection pooling in Vitess](https://vitess.io/blog/2023-03-27-connection-pooling-in-vitess/), Vitess blog (2023).

There is an escape hatch worth knowing about. A session that changes MySQL settings with `SET` can force Vitess to pin a *reserved connection* to it, outside the pool. Enough of those and the bounded pool is no longer bounded. Vitess reduces the cases with `SET_VAR` hints and a separate settings pool[^3].

### Topology Service: the metadata store

The Topology Service maps keyspaces to shards to tablets. The backend is pluggable; open-source deployments typically use etcd or ZooKeeper.

| Data                       | Purpose                                                |
| -------------------------- | ------------------------------------------------------ |
| Keyspace definitions       | Which logical databases exist                          |
| Shard ranges               | Which key ranges map to which shards                   |
| Tablet types and locations | Primary, replica, read-only replica per shard per cell |
| VSchema                    | Vindex definitions and routing rules                   |

VTGate caches this data and watches for changes, so the topology store is not on the query path.

## Sharding design: Vindexes

Sharding happens in two steps.

**Vertical sharding** moves unrelated table groups into separate keyspaces (logical databases). It buys real relief with little application change, but it has a ceiling: once every loosely coupled group has its own keyspace, the only way forward is to split one.

**Horizontal sharding** splits the tables in a keyspace by a sharding key. A Vindex (virtual index) maps a column value to a keyspace ID, which falls in exactly one shard's range. The Primary Vindex decides where a row lives. Secondary Vindexes help find it by other columns. When several apply to a query, the planner picks the cheapest[^5].

| Vindex type            | Mechanism                                              | Use case                                             | Cost           |
| ---------------------- | ------------------------------------------------------ | ---------------------------------------------------- | -------------- |
| **Identity / numeric** | Column value used directly as keyspace ID              | Pre-hashed data, integer keys with good distribution | 0              |
| **Hash / xxhash**      | Deterministic function of the column value             | Even distribution, point lookups                     | 1              |
| **Lookup (unique)**    | Backing table mapping values to one keyspace ID        | Finding rows by a non-sharding column                | 10             |
| **Lookup (non-unique)** | Same, one-to-many                                     | Searching by a non-unique attribute                  | 20             |
| **Region / multicol**  | Multi-column or geo-prefix functions                   | Tenant-based or geographic partitioning              | Depends        |
| **Custom**             | Your own implementation of the interface               | Anything else                                        | You decide     |

[^5]: [Vindexes, Vitess docs](https://vitess.io/docs/24.0/reference/features/vindexes/).

Lookup Vindexes are where the subtlety is. The lookup row usually lives on a different shard from the row it points to, so keeping them consistent is a distributed transaction. `consistent_lookup` and `consistent_lookup_unique` avoid 2PC with extra connections and a careful lock and commit order. The documented limitation: you cannot insert and then update or delete the same lookup value in one transaction[^5]. Also note that when tables share a lookup Vindex, deleting a row from the owning table does not cascade to the others.

A small VSchema in the spirit of YouTube's layout: users and their videos share a shard, and a lookup Vindex finds a video's shard from its ID alone. Table and column names are illustrative.

```json
{
  "sharded": true,
  "vindexes": {
    "user_hash": { "type": "xxhash" },
    "video_lookup": {
      "type": "consistent_lookup_unique",
      "params": { "table": "video_lookup", "from": "video_id", "to": "keyspace_id" },
      "owner": "video"
    }
  },
  "tables": {
    "user": {
      "column_vindexes": [{ "column": "user_id", "name": "user_hash" }]
    },
    "video": {
      "column_vindexes": [
        { "column": "user_id", "name": "user_hash" },
        { "column": "video_id", "name": "video_lookup" }
      ]
    }
  }
}
```

`SELECT * FROM video WHERE user_id = ?` goes to one shard through the hash. `SELECT * FROM video WHERE video_id = ?` costs one lookup and then one shard. A filter on anything else, such as title, is a scatter query. (The lookup table itself lives in a keyspace too and must be declared there.)

Design advice that falls out of this: pick a sharding key that keeps rows used together on the same shard. Many-to-many relationships need either a lookup table or they become cross-shard queries.

## Resharding

Splitting a shard means moving half its rows while it keeps taking writes. In the YouTube era this was done with the `vtworker` `SplitClone` job plus [filtered replication](https://vitess.io/docs/archive/14.0/user-guides/historical/horizontal-sharding/). VReplication, which Vitess [started building around 2018](https://changelog.com/podcast/485), replaced that. The current workflow is:

1. **Create target shards**: new, empty tablets for the new key ranges.
2. **Start streams**: `Reshard create` starts VReplication. Each target pulls from the source tablets, first copying rows and then following the binlog[^6].
3. **Catch up**: targets stay in step with ongoing writes.
4. **Verify**: [VDiff](https://vitess.io/docs/24.0/reference/vreplication/vdiff/) compares source and target row by row.
5. **Switch**: [`SwitchTraffic`](https://vitess.io/docs/24.0/reference/vreplication/reshard/) stops writes on the source primaries, waits for the targets to reach that position (`--timeout`, default 30 s), then updates the routing in the topology. It refuses to start if replication lag is too high (`--max-replication-lag-allowed`).
6. **Clean up**: `complete` removes the streams and old shards. Until then, `ReverseTraffic` can switch back.

Writes pause or error during the switch. VTGate can [buffer them](https://vitess.io/docs/24.0/reference/features/vtgate-buffering/) so the application sees a latency blip instead, but buffering is **off by default**: set `--enable-buffer`.

```mermaid
%% Diagram: VReplication resharding workflow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Op as Operator
    participant Topo as Topology
    participant VG as VTGate
    participant Src as Source shard
    participant Tgt as Target shards

    Op->>Tgt: Reshard create
    Tgt->>Src: VStream subscribe
    Src-->>Tgt: Copy rows, then tail binlog
    Op->>Tgt: VDiff
    Tgt-->>Op: Diff report
    Op->>Src: SwitchTraffic: stop writes
    VG->>VG: Buffer queries (if enabled)
    Tgt->>Src: Catch up to final position
    Op->>Topo: Update routing
    Topo-->>VG: New shard map
    VG->>Tgt: Drain buffer, resume
    Op->>Src: complete: drop old shards
```

*Copy and follow, verify, then switch; the write pause is the only part the application can notice.*

[^6]: [VReplication](https://vitess.io/docs/24.0/reference/vreplication/vreplication/) and [VStream](https://vitess.io/docs/24.0/reference/vreplication/vstream/), Vitess docs.

At YouTube, capacity planning was a monthly meeting that decided which keyspaces needed splitting. With a high-cardinality key, shards stay similar in size and you split them all; with something like a vendor ID you split just the hot one. Each full split doubles capacity, so after a few you are far enough ahead of growth that resharding stops being urgent[^1]. By 2015, the team reported having resharded nearly all of YouTube's MySQL databases, horizontally and vertically, [within the previous year](https://vitess.io/blog/2015-10-06-cloud-native-mysql-sharding-with-vitess-and-kubernetes/).

Vitess deliberately leaves the decision to an operator. Automatic resharding triggered by an accidental load spike is not something you want to wake up to[^1].

## VReplication: the underlying primitive

The same machinery does much more than resharding. It subscribes to binlog events on a source and materialises the result on a target, optionally filtered or transformed[^6].

- **Online DDL**: builds a shadow table with the new schema, backfills and tails it, then swaps. Older releases could delegate to `gh-ost` or `pt-online-schema-change`; both strategies were [removed in v22](https://vitess.io/docs/24.0/user-guides/schema-changes/ddl-strategies/).
- **`MoveTables` and materialised views**: move tables between keyspaces, or keep denormalised copies elsewhere.
- **Change data capture**: the [VStream](https://vitess.io/docs/24.0/reference/vreplication/vstream/) API feeds external consumers; Debezium has a Vitess connector built on it.

## Cross-shard transactions

Vitess offers [three transaction modes](https://vitess.io/docs/24.0/reference/features/distributed-transaction/):

| Mode | Behaviour | What you give up |
| :--- | :--- | :--- |
| `single` | A transaction may touch only one shard | Cross-shard writes fail |
| `multi` (default) | Commits shard by shard, best effort | Atomicity: a failure can leave a partial commit |
| `twopc` | Atomic commit across shards with two-phase commit | Commit latency; requires semi-synchronous replication |

Even `twopc` gives **atomicity without isolation**. A query running during the commit can see some shards' changes and not others (a fractured read). The best design is still the one where almost every transaction stays on one shard.

## Running on Borg

In 2013, Google required YouTube to move its data into Google's own data centers, which meant running on Borg[^1]. The constraint accidentally made Vitess cloud-native.

- **Ephemeral disk**: if Borg rescheduled a task, its local data was gone. MySQL had to live with that.
- **Semi-synchronous replication**: a primary did not acknowledge a commit until the transaction was in the relay log of at least one replica[^1]. Durability came from the copy, not the disk.
- **Routine failover**: losing nodes was normal, so reparenting had to be automated. Vitess has [`PlannedReparentShard`](https://vitess.io/docs/24.0/user-guides/configuration-advanced/reparenting/#plannedreparentshard) for graceful handover and [`EmergencyReparentShard`](https://vitess.io/docs/24.0/user-guides/configuration-advanced/reparenting/#emergencyreparentshard) for a dead primary, which promotes the most advanced replica.

Because Borg treated Vitess like any stateless service, the move to Kubernetes later was natural. The team announced Kubernetes support before Kubernetes 1.0, and the oldest Vitess-on-Kubernetes deployment they knew of dates from 2016[^1].

## Why Go

Vitess was started in Go in 2010, before Go 1.0. The choice was quick: one founder disliked Java, the other disliked C, and Python was too slow ([interview](https://multigres.com/blog/database-school)). They also trusted the language's authors, and Sougoumarane later called it one of the best decisions they made[^1]. The early runtime cost them latency; the Go team, also at Google, helped fix their problems.

## Alternatives, in hindsight

This comparison is my analysis, not a record of what YouTube formally evaluated.

| Option | Appeal | Why it fit poorly in 2010 |
| :--- | :--- | :--- |
| Rewrite on a NoSQL store | Horizontal scale built in | Every query and transaction rewritten; loses joins and multi-row transactions |
| Move to Megastore or Spanner | Google-operated, consistent | Spanner was not published until [OSDI 2012](https://research.google/pubs/spanner-googles-globally-distributed-database-2/); its paper notes Megastore's relatively poor write throughput[^4] |
| Fork MySQL | No extra network hop | A permanent merge burden on every upgrade and security patch |
| Proxy layer (chosen) | Incremental, MySQL stays stock | Extra hop, a SQL parser to build and maintain, MySQL features lost across shards |

[^4]: James C. Corbett et al., [Spanner: Google's Globally-Distributed Database](https://www.usenix.org/system/files/conference/osdi12/osdi12-final-16.pdf), OSDI '12, §1.

## Outcome

### Scale

- Vitess was a core part of YouTube's database infrastructure from 2011 and grew to [tens of thousands of MySQL nodes](https://github.com/vitessio/vitess).
- The largest keyspace had 256 shards, with 80–100 replicas per primary across 20 data centers[^1].
- You will often see "tens of millions of queries per second" quoted for YouTube. I found no primary source for it.

### What changed

| Area                      | Before Vitess                             | With Vitess                                   |
| ------------------------- | ----------------------------------------- | --------------------------------------------- |
| **Connection management** | Unbounded                                 | Bounded pool                                  |
| **Query safety**          | Developer discipline                      | Row limits, query killing, query rules        |
| **Schema changes**        | Locking, outage-prone                     | Online DDL                                    |
| **Resharding**            | Manual, coordinated across teams          | Operator-run workflow, brief write pause      |
| **Failover**              | Semi-manual                               | Scripted reparenting                          |
| **Shard topology**        | In application code                       | Behind VTGate                                 |

### The Spanner migration

> [!NOTE]
> Google has not published a detailed engineering account of YouTube's move to Spanner. Sugu Sougoumarane has said that YouTube was migrating by the time he left to co-found PlanetScale, and that the cause was a Google policy decision to have a uniform data store, not a shortcoming of Vitess ([Database School interview](https://multigres.com/blog/database-school)). Treat dates and scope as approximate.

The stated reason is organisational: Google did not want to keep maintaining something bespoke. Spanner also offers things a sharding layer cannot, and these presumably did not hurt:

- Externally consistent transactions across the whole database[^4]. Vitess's 2PC gives atomicity without isolation.
- No MySQL primary/replica topology to operate.

The irony: the founders made Vitess generic partly because they expected that a YouTube-only system would one day be questioned as too bespoke ([interview](https://multigres.com/blog/database-school)). The generality won Vitess a life outside YouTube, not inside it.

### Who else runs it

| Company          | What they reported                                                                                  |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| **Slack**        | 2.3M QPS at peak (2M reads, 300K writes) by December 2020; moved from workspace-based to finer-grained sharding keys such as channel ID[^8] |
| **Cash App**     | [Sharded its database with Vitess](https://developer.squareup.com/blog/sharding-cash/), and changed application code so money paths never use cross-shard transactions, by keeping related rows in one "entity group" |
| **GitHub**       | Used VTGate and VReplication to [move table groups to separate clusters](https://github.blog/engineering/infrastructure/partitioning-githubs-relational-databases-scale/) (vertical partitioning), alongside a custom cutover process |
| **Shopify**      | [Horizontally sharded the Shop app's Rails backend](https://shopify.engineering/horizontally-scaling-the-rails-backend-of-shop-app-with-vitess) |
| **HubSpot**      | Over 1,000 MySQL clusters per environment, about 750 Vitess shards per data center and about 1M QPS steady state[^9] |
| **JD.com**       | Tens of thousands of MySQL containers, millions of tables and trillions of rows[^10]                 |

Vitess graduated from the [CNCF in November 2019](https://www.cncf.io/announcements/2019/11/05/cloud-native-computing-foundation-announces-vitess-graduation/), the eighth project to do so. [PlanetScale](https://planetscale.com), founded in 2018 by Vitess co-creator Sugu Sougoumarane and Jiten Vaidya (who managed the DBA and SRE teams running Vitess at YouTube), sells it as a managed service[^1].

[^8]: Rafael Chacón Vivas, [Scaling Datastores at Slack with Vitess](https://slack.engineering/scaling-datastores-at-slack-with-vitess/), Slack Engineering (Dec 2020).
[^9]: HubSpot Product & Engineering, [Improving Reliability: Building a Vitess Balancer to Minimize MySQL Downtime](https://hubspot.engineering/blog/improving-reliability/) and [How HubSpot Upgraded a Thousand MySQL Clusters at Once](https://hubspot.engineering/blog/hubspot-upgrades-mysql/).
[^10]: CNCF, [How JD.com uses Vitess to manage scaling databases for hyperscale](https://www.cncf.io/blog/2019/08/01/how-jd-com-uses-vitess-to-manage-scaling-databases-for-hyperscale/) (Aug 2019).

## What to take from it

- **A proxy that understands the protocol can do far more than one that forwards bytes.** Row limits, consolidation, routing and online DDL all depend on parsing. If your database proxy is growing features that need to understand queries, and it has no parser, it will hit a wall.
- **Bound connections before you need to.** If connection count grows linearly with application instances, a traffic spike or failover will find the limit for you. A TLS handshake alone can add up to about 50 ms per new connection[^3].
- **Keep shard topology out of application code.** Every place it leaks turns an infrastructure change into a multi-team project. YouTube's own path shows the half-step trap: a routing tier that still needs the application to supply the keyspace ID.
- **List the problems side by side.** The spreadsheet exercise is cheap and shows when several "separate" incidents are one missing component.
- **Middleware extends a database's life; it does not change its nature.** Cross-shard isolation and global consistency are still absent.
- **Technical fit can lose to standardisation.** If your organisation is converging on one data platform, a lot of custom middleware around another one is a bet against that.

## When this approach fits

Consider Vitess when:

- MySQL is near single-instance limits (connections, storage or write throughput).
- Application code contains shard-routing logic.
- Schema changes need downtime or days of coordination.
- Failover is manual.
- A full database migration is not affordable.

Think again when:

- Your workload needs frequent cross-shard transactions with isolation.
- You rely heavily on stored procedures, multi-shard window functions or cross-shard foreign keys (check the [compatibility list](https://vitess.io/docs/24.0/reference/compatibility/mysql-compatibility/)).
- The data fits comfortably on one MySQL instance.
- You need mixed transactional and analytical processing; Vitess is built for OLTP.
- Nobody has time to operate it and a managed service is not an option.

A sensible adoption order: put VTTablet and VTGate in front of an unsharded MySQL for pooling and query safety; then split unrelated table groups into keyspaces; only then shard the tables that have outgrown one instance, with Vindexes chosen from your most common queries.

## Terminology

| Term                 | Definition                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------- |
| **Keyspace**         | A logical database in Vitess, possibly spanning many shards                                  |
| **Keyspace ID**      | A computed value that determines which shard a row belongs to                                |
| **Vindex**           | A function mapping column values to keyspace IDs                                             |
| **VSchema**          | Vitess's description of how tables are sharded and routed                                    |
| **VTGate**           | Stateless proxy that routes queries to shards                                                |
| **VTTablet**         | Per-MySQL sidecar for pooling, query safety and management                                   |
| **VReplication**     | Binlog-based copy-and-follow engine behind resharding, online DDL and materialisation        |
| **Reparenting**      | Promoting a replica to primary, planned or emergency                                         |
| **Topology Service** | Metadata store (etcd, ZooKeeper, among others) holding shard maps and tablet information     |

## Further reading

- [Vitess: Scaling MySQL at YouTube Using Go](https://www.usenix.org/conference/lisa12/vitess-scaling-mysql-youtube-using-go): the original talk (LISA '12).
- [Database School: Sugu Sougoumarane interview](https://multigres.com/blog/database-school): origin story and design evolution.
- [Vitess history](https://vitess.io/docs/24.0/overview/history/).
- [Vindexes](https://vitess.io/docs/24.0/reference/features/vindexes/), [VReplication](https://vitess.io/docs/24.0/reference/vreplication/vreplication/) and [Reshard](https://vitess.io/docs/24.0/reference/vreplication/reshard/).
- [MySQL compatibility](https://vitess.io/docs/24.0/reference/compatibility/mysql-compatibility/).
- [Distributed transactions](https://vitess.io/docs/24.0/reference/features/distributed-transaction/).
- [Scaling Datastores at Slack with Vitess](https://slack.engineering/scaling-datastores-at-slack-with-vitess/).
