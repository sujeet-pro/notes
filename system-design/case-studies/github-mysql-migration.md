---
title: "GitHub: Scaling MySQL from One Database to 1,200+ Hosts"
description: "How GitHub scaled MySQL from a single database to 1,200+ hosts and 5.5M QPS through vertical partitioning, custom tooling (gh-ost, orchestrator, freno), Vitess adoption, and a rolling MySQL 8.0 upgrade — without a big rewrite."
date: 2026-07-21
lastVerified: 2027-01-02
tags: ["case-study", data, migrations]
---

# GitHub: Scaling MySQL from One Database to 1,200+ Hosts

GitHub went from one MySQL cluster to more than 1,200 hosts serving 5.5 million queries per second without leaving MySQL. This note follows how: the tooling that made change safe (gh-ost, orchestrator, freno), the split of the original `mysql1` cluster by domain, selective sharding with Vitess, and a year-long rolling upgrade to MySQL 8.0.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Phase1["Phase 1: Monolith (~2008-2014)"]
        Single["Single MySQL<br/>(mysql1)"]
        ROR["Ruby on Rails App"]
        ROR --> Single
    end

    subgraph Phase2["Phase 2: Tooling & HA (2014-2019)"]
        HA["orchestrator/raft<br/>+ Consul + GLB"]
        GhOst["gh-ost<br/>(triggerless migrations)"]
        Freno["freno<br/>(throttling)"]
    end

    subgraph Phase3["Phase 3: Partitioning (2019-2021)"]
        SD["Schema Domains<br/>(logical grouping)"]
        VP["Vertical Partitioning<br/>(mysql1 → N clusters)"]
        Vitess["Vitess<br/>(horizontal sharding)"]
    end

    subgraph Phase4["Phase 4: Fleet Scale (2022-2024)"]
        Fleet["1,200+ hosts<br/>50+ clusters<br/>300+ TB"]
        M8["MySQL 5.7 → 8.0<br/>(year-long upgrade)"]
    end

    Phase1 -->|"Scale pain:<br/>single writer,<br/>schema migration risk"| Phase2
    Phase2 -->|"950K QPS on<br/>one cluster"| Phase3
    Phase3 -->|"50% load<br/>reduction per host"| Phase4
```

*GitHub's MySQL infrastructure evolution across four phases, from a single database to a distributed fleet of 1,200+ hosts.*

## Four phases

| Phase                        | Problem                                                                                       | Solution                                                                                  | Key Insight                                                                         |
| ---------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Monolith** (~2008–2014)    | Single MySQL primary = single point of failure; schema changes = production risk              | Datacenter migration, functional partitioning, read replicas                              | You can defer architectural rework if you optimize hardware and config aggressively |
| **Tooling & HA** (2014–2019) | Trigger-based migrations lock tables; failovers take minutes; replication lag blindsides apps | gh-ost (triggerless), orchestrator/raft (10–13s failover), freno (cooperative throttling) | Build the operational tooling first—it makes every subsequent migration safer       |
| **Partitioning** (2019–2021) | `mysql1` at 950K QPS; any incident affects all features                                       | Schema domains, vertical partitioning, Vitess for horizontal sharding                     | Partition by logical domain, not by load—the boundaries are already in your code    |
| **Fleet scale** (2022–2024)  | 50+ clusters on MySQL 5.7 approaching EOL; fleet too large for manual ops                     | Rolling MySQL 8.0 upgrade with backward replication; automation investment                | Prior partitioning turned one massive upgrade into 50+ smaller, independent ones    |

There was no big rewrite. Each phase built a capability that made the next one less risky, and several of the tools (gh-ost, orchestrator, freno) were released as open source and are used well beyond GitHub.

## Context

### The system

GitHub.com is a Ruby on Rails monolith backed by MySQL. Nearly everything that is not Git data (authentication, repository metadata, issues, pull requests, notifications) is read from or written to MySQL.

| Metric             | 2018 | 2021                               | 2023  |
| ------------------ | ---- | ---------------------------------- | ----- |
| MySQL hosts        | ~150 | Not published                      | 1,200+ |
| Database clusters  | ~15  | Not published                      | 50+   |
| Data stored        | ~15 TB | Not published                    | 300+ TB |
| Queries per second | Not published | 1.2M (former `mysql1` tables only) | 5.5M |

The 2018 figures are as [reported by InfoQ](https://www.infoq.com/news/2018/07/github-mysql-high-availability); the 2023 figures come from GitHub's [8.0 upgrade post](https://github.blog/engineering/infrastructure/upgrading-github-com-to-mysql-8-0/).

### Topology

Each MySQL cluster follows a primary-replica topology: a single primary node accepts writes while replica nodes asynchronously replay changes and serve read traffic. ProxySQL pools connections from the Rails monolith, and GLB (GitHub Load Balancer) / HAProxy routes traffic to the correct primary.

### Why MySQL stayed

GitHub started on MySQL in 2008 and stayed. Where the ecosystem fell short it built tooling, which avoided the cost and risk of moving a large Rails application to a different database.

## Phase 1: The Monolith (~2008–2014)

### The single database

GitHub.com began as a Ruby on Rails application with a single MySQL database, known internally as `mysql1`. This cluster housed the data for nearly every feature: user profiles, repositories, issues, pull requests, stars, and notifications.

The early architecture was straightforward:

- **Single primary** accepting all writes
- **Read replicas** spreading read load across multiple machines
- **No connection pooling** initially—the Rails app opened connections directly to MySQL

### Where it broke

By 2014, the single-cluster architecture had hit concrete limits:

- **Single point of failure**: Any incident affecting `mysql1`—a failed migration, a lock contention spiral, a hardware fault—impacted every feature on github.com simultaneously
- **Schema migration risk**: Altering a table schema on a multi-hundred-gigabyte table was a multi-hour operation that could cause lock contention and degrade the entire site
- **Vertical scaling limits**: Even with the best available hardware, a single primary could not absorb the growing write load indefinitely

### The 2013 datacenter migration

On Saturday 31 August 2013, GitHub moved its main MySQL infrastructure to a new datacenter. Sam Lambert's retrospective, ["Making MySQL Better at GitHub"](https://github.blog/2014-09-02-making-mysql-better-at-github/), appeared a year later. The team:

- Migrated the bulk of GitHub.com's MySQL infrastructure to a new datacenter with upgraded hardware and networking
- Used `tcpdump` to extract production `SELECT` queries and replay them against the new cluster for workload validation
- Tuned InnoDB parameters (`innodb_buffer_pool_size`, `innodb_thread_concurrency`, `innodb_io_capacity`, `innodb_buffer_pool_instances`) through iterative 12-hour test cycles, changing one variable at a time
- Introduced **functional partitioning**: moved large historical data tables to isolated clusters to free buffer pool resources for hot data

**Results:**

| Metric                 | Before   | After                        |
| ---------------------- | -------- | ---------------------------- |
| Average page load time | Baseline | **50% reduction**            |
| P99 response time      | Baseline | **66% reduction**            |
| Migration downtime     | —        | 13 minutes (Saturday 5am PDT, 31 Aug 2013) |

The migration bought time, but the fundamental architecture—a single primary for most data—remained. The next phase addressed the operational tooling needed to safely evolve the schema and topology at scale.

## Phase 2: Tooling and high availability (2014–2019)

Before splitting anything, schema changes, failovers and bulk writes had to become safe and routine. Between 2014 and 2019 GitHub built, or adopted and heavily extended, the tools below.

### gh-ost: triggerless online schema migration

**Problem**: GitHub runs multiple schema migrations daily—adding columns, modifying indexes, changing constraints. The industry-standard tool, `pt-online-schema-change` from Percona, uses MySQL triggers to propagate changes. At GitHub's scale, triggers caused critical issues:

1. **Lock contention**: Triggers execute within the transaction space of every affected query, competing independently for locks on the shadow table. GitHub experienced near-complete table lockdowns during peak traffic
2. **No true pause**: You cannot remove triggers mid-migration without losing data, so throttling only slows the row-copy—triggers keep firing on every write
3. **No concurrent migrations**: The trigger overhead makes running multiple migrations on different tables simultaneously impractical
4. **Opaque testing**: Trigger-based migrations simulate poorly on replicas because Statement-Based Replication (SBR) runs single-threaded, which does not represent the primary's concurrent workload

**Solution**: In August 2016, GitHub open-sourced **gh-ost** (GitHub's Online Schema Transmogrifier), a triggerless migration tool. Instead of triggers, gh-ost connects to a MySQL replica and tails the binary log in Row-Based Replication (RBR) format. It creates a shadow ("ghost") table with the desired schema, copies rows incrementally, and applies ongoing changes from the binary log asynchronously. When the ghost table is synchronized, it performs an atomic table swap.

The key insight: gh-ost presents as a single sequential connection writing to the ghost table—comparable to an Extract, Transform, Load (ETL) process rather than an invasive trigger chain operating inside every production transaction.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph PRIMARY["MySQL primary"]
        ORIG["Original table"]
        GHOST["Ghost table\n(new schema)"]
    end

    subgraph REPLICA["MySQL replica"]
        BINLOG["Binary log\n(row-based)"]
    end

    GHOSTBIN["gh-ost"]

    ORIG -->|"replication"| BINLOG
    BINLOG -->|"tail row events"| GHOSTBIN
    GHOSTBIN -->|"chunked row copy\n(throttled)"| GHOST
    GHOSTBIN -->|"apply changes"| GHOST
    GHOSTBIN -->|"cut-over: atomic RENAME"| ORIG
```

*Row copy and binary-log replay both write to the ghost table from gh-ost, outside the application's transactions.*

#### The cut-over

The swap at the end is the delicate step. MySQL can rename two tables atomically, but a connection cannot rename a table it is holding a lock on. A non-atomic swap (rename the original away, then rename the new one in) leaves a moment when the table does not exist and queries fail. gh-ost instead [uses two connections](https://github.com/github/gh-ost/blob/master/doc/cut-over.md): one holds the lock while the other issues the `RENAME`, and a sentry table stops the rename from running early. Application queries block briefly. If anything times out or a connection dies, the original table is still in place, the queries resume, and gh-ost tries again later.

#### Operational controls

| Feature                | How It Works                                                                                                                                  | Why It Matters                                     |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| **True pause**         | Suspending gh-ost stops all writes to the primary                                                                                             | Safe throttling under load                         |
| **Dynamic control**    | Reconfigure `chunk-size`, `max-lag-millis` at runtime via Unix socket/TCP                                                                     | No restart needed during multi-hour migrations     |
| **Postponed cutover**  | Flag file prevents final swap; ghost table stays in sync                                                                                      | Ops can defer cutover to business hours            |
| **Production testing** | `--test-on-replica` runs the full migration on a replica, swaps tables and swaps back, leaving both copies to compare (GitHub checksums them) | Validates correctness without touching the primary |

GitHub runs continuous migration tests on all production tables (including tables of hundreds of GB) using dedicated test replicas. Each test executes a trivial `ENGINE=InnoDB` migration, checksums both tables, and reports any inconsistency. By mid-2017, almost all of GitHub's MySQL data had been recreated by gh-ost—most of it multiple times.

### orchestrator: automated failover

**Problem**: The previous failover mechanism used DNS and VIPs (Virtual IP Addresses), which suffered from DNS TTL (Time to Live) propagation delays, split-brain scenarios, and required the dead primary to cooperate in the failover process.

**Solution**: GitHub adopted and became the primary upstream maintainer of **orchestrator**, a MySQL replication topology management and high-availability tool authored by Shlomi Noach (originally at Outbrain in 2014, then Booking.com, then GitHub from 2016 to 2020). The architecture:

1. **orchestrator/raft**: Multiple orchestrator nodes across data centers communicate via Raft consensus. No single data center constitutes a majority, preventing isolated-DC split-brain
2. **Consul**: Per-datacenter key-value store maintaining primary node identities (Fully Qualified Domain Name, port, IP addresses)
3. **GLB/HAProxy**: Anycast load balancer with writer pools containing exactly one backend (the primary) per cluster. consul-template watches for Consul KV changes and reloads HAProxy automatically
4. **Holistic failure detection**: orchestrator monitors both the primary AND all replicas. Failover only proceeds when replicas corroborate that the primary is unreachable—preventing false positives

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant O as orchestrator/raft
    participant C as Consul KV
    participant H as GLB/HAProxy
    participant R as New Primary

    O->>O: Detect primary failure<br/>(holistic check)
    O->>R: Promote optimal replica
    O->>C: Update primary identity<br/>(all raft members)
    C->>H: consul-template detects change
    H->>H: Regenerate config, reload
    H->>R: Route traffic to new primary
    Note over O,R: Total: 10-13 seconds typical
```

*GitHub's MySQL failover sequence: orchestrator detects failure, promotes a replica, updates Consul, and HAProxy reroutes traffic—typically within 10–13 seconds.*

#### Failover time and durability

| Scenario | Total Outage     |
| -------- | ---------------- |
| Typical  | 10–13 seconds    |
| Extended | Up to 20 seconds |
| Extreme  | Up to 25 seconds |

**Replication configuration**: Semi-synchronous replication with a 500ms timeout, enabled on local-datacenter replicas, makes the primary wait for a replica acknowledgment before confirming commits. This is expected (not strictly enforced) to make failover lossless for a primary failure within a datacenter, while falling back to asynchronous mode if the timeout is exceeded.

### freno: cooperative throttling

**Problem**: Large bulk operations—schema migrations, data archiving, Elasticsearch indexing—walk through millions of rows and cause MySQL replication lag. When replicas fall behind, users see stale data. The original Rails-side throttler polled replicas synchronously and sequentially, creating stale connections and adding load to the replicas.

**Solution**: **freno** is a standalone, highly available service (using Raft consensus) that continuously polls replica lag and exposes a simple HTTP API:

- Applications send an HTTP `HEAD` request before proceeding with bulk writes
- freno returns `HTTP 200` (proceed) or a throttle response based on the current maximum replication lag across all monitored replicas
- Lag measurement uses pt-heartbeat timestamps injected every 100 milliseconds

**What changed with it:**

- Memcached caching (20ms TTL) reduced freno query load from ~800 requests/second to ~50 requests/second
- Roughly 30% of the requests previously sent to the primary (read-after-write GETs) moved to replicas
- Elasticsearch indexing achieved consistent reads under 600ms at p95

### Trilogy: a purpose-built MySQL client

In parallel, GitHub developed **Trilogy**, a MySQL client library written in C with Ruby bindings. In production since 2015 (open-sourced August 2022), Trilogy replaced the `mysql2` gem:

- Eliminates dependency on `libmariadb`/`libmysqlclient` (no version mismatch issues)
- Minimizes memory copies when building and parsing network packets
- Designed for embedding in the Ruby VM (handles blocking syscalls correctly)

During the MySQL 8.0 upgrade, Trilogy's consistent behavior gave the team confidence that the Rails monolith's connections would not break backward replication—a critical property for safe rollback. Multi-client clusters using other frameworks saw backward replication break within hours.

> [!IMPORTANT]
> The choice of database client can gate rollback safety on a major-version upgrade. On some GitHub clusters with clients in several frameworks and languages, backward replication from 8.0 → 5.7 broke within hours, shortening the rollback window. If heterogeneous drivers write to the same cluster, plan for that risk.

### The schema migration pipeline

By 2020, GitHub had assembled these tools into a fully automated migration pipeline:

1. **Developer** opens a PR with schema changes
2. **GitHub Action** runs `skeema diff`, posts the generated SQL to the PR
3. **skeefree** (internal service) analyzes the change, maps it to the correct production cluster, and determines the strategy: direct SQL for `CREATE`/`DROP`, gh-ost for `ALTER TABLE`
4. **Database infrastructure team** reviews and approves via GitHub PR review
5. **skeefree** queues the migration (one `ALTER` per cluster at a time), invokes gh-ost, and posts progress updates to the PR
6. `DROP TABLE` operations are converted to `RENAME` with a timestamp suffix, providing a multi-day rollback window before garbage collection

**Scale**: ~2 schema migrations run daily on production, with peaks of up to 6 per day. Some larger tables require hours or days to migrate. This entire flow previously required hours of manual work daily from a database infrastructure engineer.

## Phase 3: Partitioning (2019–2021)

With reliable tooling in place, GitHub could address the fundamental architecture problem: the `mysql1` cluster was still handling 950,000 queries per second and remained a single point of failure for core features.

### Schema domains

Rather than sharding by hash or range (which fragments the application's data model), GitHub introduced **schema domains**—logical groupings of related tables that are frequently joined or transacted together:

```yaml title="db/schema-domains.yml"
gists:
  - gist_comments
  - gists
  - starred_gists

repositories:
  - issues
  - pull_requests
  - repositories

users:
  - avatars
  - gpg_keys
  - public_keys
  - users
```

This approach partitions along the boundaries that already exist in the application code. Tables within a domain stay together; tables in different domains can be moved to separate clusters independently.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph BEFORE["Before: mysql1 monolith (~950K QPS)"]
        direction TB
        M1["mysql1\n~130 hot tables\n(users, repos, issues, PRs, gists, ...)"]
    end

    subgraph LINT["Logical partition (in code)"]
        direction TB
        SD["schema-domains.yml"]
        QL["Query linter:\nblock cross-domain JOIN"]
        TL["Transaction linter:\nsampled in prod"]
        SD --> QL
        SD --> TL
    end

    subgraph AFTER["After: multiple domain clusters"]
        direction TB
        C1["users cluster"]
        C2["repositories cluster"]
        C3["gists cluster"]
        C4["notifications\n(Vitess sharded)"]
        CN["... more clusters"]
    end

    M1 -->|"adopt\nschema domains"| SD
    LINT -->|"zero violations,\nthen physical move"| AFTER

```

*Boundaries are enforced in code first; tables move only once a domain has no cross-domain queries or transactions.*

### Enforcing the boundaries with SQL linters

Before physically moving tables, GitHub deployed two linters to identify and eliminate cross-domain dependencies:

**Query linter**: Verified that only tables from the same schema domain appear in a single query. Cross-domain joins were flagged and required rewriting—typically replacing `includes` with `preload` in ActiveRecord, which executes separate queries instead of joins.

**Transaction linter**: Ran in production with heavy sampling to identify transactions that span domain boundaries—operations that would lose ACID (Atomicity, Consistency, Isolation, Durability) guarantees after partitioning.

Developers could annotate known violations during remediation:

```ruby title="cross-domain-annotation.rb"
Repository.joins(:owner).annotate("cross-schema-domain-query-exempted")
```

Once a domain had zero violations, it was "virtually partitioned" and ready for physical migration.

### Two ways to move tables

GitHub used two complementary approaches to move tables between clusters without downtime:

**Vitess vertical sharding**: Deployed Vitess's VTGate in Kubernetes clusters as the MySQL protocol endpoint. VReplication (Vitess's replication engine) streamed table data to the destination cluster while applications connected through VTGate, which handled routing transparently.

**Custom write-cutover**: A lighter-weight alternative using standard MySQL replication. The destination cluster (`cluster_b`) is configured as a sub-cluster of the source (`cluster_a`); ProxySQL on `cluster_b` initially routes everything back to `cluster_a`'s primary, so reads and writes already pass through the destination's proxy without splitting traffic. At cutover time a script executes six steps in **tens of milliseconds**:

1. `SET GLOBAL read_only=ON` on `cluster_a`'s primary (a small burst of write 5xx is expected and budgeted into the off-peak window)
2. Read the last executed GTID (Global Transaction Identifier) from `cluster_a`
3. Poll `cluster_b`'s primary until that GTID is applied
4. `STOP REPLICA` on `cluster_b`'s primary
5. Update ProxySQL on `cluster_b` to point at `cluster_b`'s primary
6. `SET GLOBAL read_only=OFF` on both primaries

The custom approach served as risk mitigation—a simpler alternative when Vitess's overhead was not justified for a particular table set, and an independent tool so a single-vendor outage would not block all migrations.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant App as Rails app
    participant PXB as ProxySQL on cluster_b
    participant S as Cutover script
    participant A as cluster_a primary - source
    participant B as cluster_b primary - destination

    Note over App,B: Steady state - B replicates from A, app connects via PXB, PXB routes to A
    App->>PXB: writes
    PXB->>A: forward writes
    A->>B: standard MySQL replication

    Note over App,B: Cutover script - executes in tens of milliseconds

    S->>A: 1. SET GLOBAL read_only=ON
    Note over App,A: writes fail briefly - small burst of 500s
    S->>A: 2. read last executed GTID
    A-->>S: GTID = X
    S->>B: 3. poll until GTID X applied
    B-->>S: GTID X applied
    S->>B: 4. STOP REPLICA from cluster_a
    S->>PXB: 5. swap routing target to cluster_b primary
    S->>A: 6. SET GLOBAL read_only=OFF
    S->>B: 6. SET GLOBAL read_only=OFF

    Note over App,B: Steady state - writes now land on cluster_b primary
    App->>PXB: writes
    PXB->>B: forward writes
```

*The proxy in front of the destination is wired up in advance, so the cut-over only has to stop writes, wait for one GTID and repoint.*

### Results

GitHub moved approximately 130 of the busiest tables—repositories, issues, pull requests—off `mysql1` in a single write-cutover, and over 2019–2021 spread the original `mysql1` data across several clusters.

| Metric                 | 2019 (Before) | 2021 (After) | Change            |
| ---------------------- | ------------- | ------------ | ----------------- |
| Total queries/second   | 950,000       | 1,200,000    | +26%              |
| Replica queries/second | 900,000       | 1,125,000    | +25%              |
| Primary queries/second | 50,000        | 75,000       | +50%              |
| Per-host load          | Baseline      | —            | **50% reduction** |
| Clusters serving these tables | 1      | Several      | —                 |

The load reduction contributed directly to fewer database-related incidents and improved github.com reliability. Splitting the shared cluster also narrows the blast radius: an incident on one of the new clusters affects the domains it holds rather than everything that used to live on `mysql1`.

### Vitess for horizontal sharding

For domains that outgrew even a single-primary cluster (Notifications, Actions, and eventually Issues and Pull Requests), GitHub adopted Vitess's horizontal sharding:

- **VTGate** deployed in Kubernetes as the application-facing MySQL endpoint
- **VTTablet** manages communication between VTGate and individual MySQL instances
- Applications connect to VTGate endpoints instead of directly to MySQL
- GitHub maintains a fork (`github/vitess-gh`) with customizations for their environment

As of April 2023, Vitess managed approximately 150 TB of GitHub's data and handled 750,000 QPS at peak ([KubeCon EU 2023 talk](https://kccnceu2023.sched.com/event/1Hzda/)).

## Phase 4: Fleet scale and MySQL 8.0 (2022–2024)

### The upgrade problem

By mid-2022, GitHub's fleet had grown to 1,200+ MySQL hosts across 50+ clusters—all running MySQL 5.7, which was approaching end of life. At the previous major upgrade GitHub had five clusters. Now it had ten times as many, each with its own workload and application dependencies.

### The five-step rolling upgrade

The team designed a per-cluster upgrade process that preserved rollback capability at every step:

**Step 1 — Rolling replica upgrades**: Deploy MySQL 8.0 replicas alongside existing 5.7 replicas. Gradually shift read traffic to 8.0 servers while monitoring for query plan regressions.

**Step 2 — Topology reconfiguration**: Create dual replication chains—one serving 8.0 traffic, another maintaining offline 5.7 replicas specifically for rollback.

**Step 3 — Primary promotion**: Use orchestrator to perform a graceful failover, promoting an 8.0 replica to primary. Blacklist 5.7 hosts from failover candidate selection.

**Step 4 — Ancillary upgrades**: Upgrade backup servers and non-production instances.

**Step 5 — Cleanup**: Remove 5.7 servers after a minimum 24-hour production traffic cycle confirms stability.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    START(["Cluster on 5.7\n(rollback-safe state)"])

    S1["Step 1: Replica upgrade\nDeploy 8.0 replicas alongside 5.7\nshift reads gradually"]
    S2["Step 2: Topology split\nDual replication chains:\n- 8.0 chain (live)\n- 5.7 chain (rollback)"]
    S3["Step 3: Primary promotion\norchestrator failover to 8.0\nblacklist 5.7 from candidates"]
    S4["Step 4: Ancillary upgrade\nbackups, non-prod, internal"]
    S5["Step 5: Cleanup\nRemove 5.7 after 24h\nstability window"]

    DONE(["Cluster on 8.0\nready for next cluster"])

    ROLLBACK["Rollback: re-promote 5.7\nvia backward replication\n(needs utf8/utf8_unicode_ci\n+ Trilogy client)"]

    START --> S1 --> S2 --> S3 --> S4 --> S5 --> DONE

    S1 -.->|"regression\ndetected"| ROLLBACK
    S2 -.->|"regression\ndetected"| ROLLBACK
    S3 -.->|"regression\ndetected"| ROLLBACK
    ROLLBACK -.->|"return to\n5.7 chain"| START

```

*Each cluster keeps a way back to 5.7 until it has run cleanly for at least a day.*

### What broke

**Character set incompatibility**: MySQL 8.0 defaults to `utf8mb4_0900_ai_ci` collation, which MySQL 5.7 does not support. Backward replication from 8.0 to 5.7 (needed for rollback) broke immediately. The fix: configure 8.0 servers with `utf8` / `utf8_unicode_ci` defaults—sacrificing 8.0's improved collation until all clusters were upgraded and rollback was no longer needed.

**Replication bug**: MySQL 8.0.28 patched an issue where the `replica_preserve_commit_order` variable caused replication applier hangs under write-intensive load. GitHub's GTID-based replication met all triggering criteria, requiring version 8.0.28 as the minimum deployment target.

**Query plan regressions**: Queries passing CI against controlled test data failed in production against real-world data distributions. Most notably, queries with large `WHERE IN` clauses (tens of thousands of values) crashed MySQL outright. The team relied on SolarWinds DPM (Database Performance Monitor) for query sampling to detect these regressions before they caused outages.

**Vitess version advertisement**: VTGate advertises an upstream MySQL version to its clients, and some drivers branch on that string. One Java client issued query-cache control statements that worked against 5.7 but errored against 8.0 (which [removed the query cache entirely](https://dev.mysql.com/doc/refman/8.0/en/query-cache.html)). Vitess clusters were upgraded one shard at a time, and as soon as the first MySQL host in a keyspace was on 8.0 the team **also** had to update VTGate's advertised version—leaving the two out of step would break clients.

### Why partitioning paid off again

The partitioning work from Phase 3 turned what would have been a single high-risk upgrade into 50+ independent, smaller upgrades. Each cluster could be upgraded on its own timeline, and a regression in one cluster only affected that domain's features—not the entire platform.

### Outcome

| Metric            | Value                                 |
| ----------------- | ------------------------------------- |
| Fleet size        | 1,200+ hosts (Azure VMs + bare metal) |
| Data managed      | 300+ TB                               |
| Query throughput  | 5.5 million QPS                       |
| Database clusters | 50+                                   |
| Upgrade duration  | Over 1 year (July 2022 – late 2023)   |
| MySQL version     | 8.0 across entire fleet               |

## After the upgrade

MySQL 8.0 itself reached end of life in April 2026. During 2026 GitHub also moved most of github.com to Azure (46 of 51 production MySQL primaries by early December) and continued splitting `mysql1`, which still existed: a 24-table authentication cohort moved off it ([availability report, September 2026](https://github.blog/news-insights/company-news/github-availability-report-september-2026/); [November 2026](https://github.blog/news-insights/company-news/github-availability-report-november-2026/)).

## Paths not taken

The cited GitHub posts do not document a formal evaluation of alternatives. What follows is an editorial reading of the obvious options and what speaks against each.

- **Move to another database** (PostgreSQL, CockroachDB or similar). The Rails application depended on MySQL query patterns, schema conventions and ActiveRecord behaviour. Migrating would have taken years, with a large risk and an unclear payoff.
- **Put every cluster behind Vitess.** VTGate, VTTablet and the topology service are real operational weight. A cluster that does not need horizontal sharding gets its availability from orchestrator and Consul more cheaply, so Vitess is used where sharding earns its keep.
- **Shard everything by hash or range.** A shard key such as `user_id % N` scatters related rows and forces routing logic into every query. Splitting by domain keeps joins and transactions intact inside a domain, and leaves true sharding for the few domains that outgrow one primary.

## Lessons

**Build the tooling before the migration.** gh-ost, orchestrator and freno existed before partitioning began in 2019; the automated pipeline followed around 2020. Before a large database change, check three things: can you alter a schema without a maintenance window, fail over in well under a minute, and throttle bulk writes without someone watching? If not, start there.

**Partition by domain, not by load.** Group tables that are joined and transacted together. The boundaries are already visible in the application's queries, and a linter can find the violations. It preserves transactions inside a domain and shrinks the blast radius between domains.

**Triggers do not age well under load.** They run inside the application's transaction and compete for locks on every affected row. Tools that depend on them (pt-online-schema-change, LHM, oak-online-alter-table) deserve a second look at high write rates; reading the binary log moves that cost out of the write path.

**Automate the whole migration path.** Before skeefree and the pull-request workflow, running migrations took hours of a database engineer's day. The 8.0 upgrade still needed a lot of manual work, and GitHub named self-healing automation as the next step.

**Rollback depends on your clients.** Backward replication from 8.0 to 5.7 was the way back for primaries. It held for the monolith, where Trilogy behaved consistently, and broke within hours on some clusters with clients in other languages and frameworks. Standardising database clients is partly a rollback decision.

A small team did a lot of this. Shlomi Noach (gh-ost, orchestrator, freno), Tom Krouper (testing automation), and Hailey Somerville and Brian Lopez (Trilogy) are among the names on the posts and repositories, and open-sourcing the tools meant outside users helped harden them.

## References

- [Partitioning GitHub's relational databases to handle scale](https://github.blog/engineering/infrastructure/partitioning-githubs-relational-databases-scale/) — Thomas Maurer, GitHub Blog, September 2021
- [Upgrading GitHub.com to MySQL 8.0](https://github.blog/engineering/infrastructure/upgrading-github-com-to-mysql-8-0/) — Jiaqi Liu, Daniel Rogart, Xin Wu, GitHub Blog, December 2023
- [GitHub Engineering Adopts New Architecture for MySQL High Availability](https://www.infoq.com/news/2018/07/github-mysql-high-availability) — InfoQ, July 2018
- [gh-ost cut-over design](https://github.com/github/gh-ost/blob/master/doc/cut-over.md) — github/gh-ost documentation
- [MySQL High Availability at GitHub](https://github.blog/engineering/infrastructure/mysql-high-availability-at-github/) — Shlomi Noach, GitHub Blog, June 2018
- [gh-ost: GitHub's online schema migration tool for MySQL](https://github.blog/news-insights/company-news/gh-ost-github-s-online-migration-tool-for-mysql/) — Shlomi Noach, GitHub Blog, August 2016
- [Automating MySQL schema migrations with GitHub Actions and more](https://github.blog/enterprise-software/automation/automating-mysql-schema-migrations-with-github-actions-and-more/) — Shlomi Noach, GitHub Blog, February 2020
- [MySQL infrastructure testing automation at GitHub](https://github.blog/engineering/infrastructure/mysql-testing-automation-at-github/) — Tom Krouper and Shlomi Noach, GitHub Blog, July 2017
- [Mitigating replication lag and reducing read load with freno](https://github.blog/engineering/infrastructure/mitigating-replication-lag-and-reducing-read-load-with-freno/) — GitHub Blog, October 2017
- [Making MySQL Better at GitHub](https://github.blog/2014-09-02-making-mysql-better-at-github/) — Sam Lambert, GitHub Blog, September 2014
- [Introducing Trilogy: a new database adapter for Ruby on Rails](https://github.blog/2022-08-25-introducing-trilogy-a-new-database-adapter-for-ruby-on-rails/) — GitHub Blog, August 2022
- [Orchestrator at GitHub](https://github.blog/engineering/infrastructure/orchestrator-github/) — Shlomi Noach, GitHub Blog, December 2016
- [Introduction to Vitess and Real-World Usage](https://kccnceu2023.sched.com/event/1Hzda/) — Arthur Schreiber (GitHub) and Florent Poinsard (PlanetScale), KubeCon EU 2023
- [GitHub Upgrades its MySQL Infrastructure from v5.7 to 8.0](https://www.infoq.com/news/2024/02/github-mysql-upgrade-v8/) — InfoQ, February 2024
- [github/gh-ost](https://github.com/github/gh-ost) — GitHub repository (MIT License)
- [openark/orchestrator](https://github.com/openark/orchestrator) — GitHub repository (archived February 2025; active development continues at [percona/orchestrator](https://github.com/percona/orchestrator))
- [github/freno](https://github.com/github/freno) — GitHub repository (MIT License)
- [trilogy-libraries/trilogy](https://github.com/trilogy-libraries/trilogy) — GitHub repository (MIT License)
