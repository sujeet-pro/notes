---
title: "Consistency models and CAP, PACELC"
description: "CAP, PACELC and the consistency spectrum from strict serializability to eventual consistency, mapped to what etcd, ZooKeeper, Spanner, CockroachDB, DynamoDB, Cassandra and PostgreSQL actually guarantee."
date: 2023-11-24
lastVerified: 2027-01-02
tags: [foundations, "distributed-systems", consistency, "cap-theorem", pacelc, databases]
---
# Consistency models and CAP, PACELC

## The short version

CAP does not mean "pick two of three." Asynchronous networks drop and delay messages, so partitions happen. During a partition, a distributed system chooses between **linearizability** (refuse or block minority-side requests) and **total availability** (every non-failing node answers, possibly with stale data). When the network is healthy, both are achievable—the cost shifts to **latency**.

**The mental model in five lines:**

1. **Consistency is a spectrum, not a switch.** Strict serializability and linearizability sit at the top; eventual consistency sits at the bottom; sequential, causal, PRAM/FIFO, and session guarantees fill the practical middle.
2. **CAP applies only during a partition.** Healthy networks pay coordination latency, not rejected requests.
3. **PACELC names the always-on trade-off.** Every synchronous quorum write or commit-wait adds latency to every normal request, even when zero links are broken.
4. **Database-level "CP" or "AP" labels mislead.** Production stores expose different guarantees per operation, read mode, and commit setting.
5. **Per-operation guarantees beat global strictness.** Assign the weakest model that protects each operation's invariant.

## CAP "C" vs ACID "C"

The overloaded word **consistency** causes most cross-team confusion. CAP and ACID use the same letter for two different properties:

| Property | CAP "C" (Linearizability) | ACID "C" (Integrity) | ACID "I" (Isolation) |
| :--- | :--- | :--- | :--- |
| **Core question** | Does a read after a completed write observe that write (or a newer one) across replicas? | Do database invariants hold before and after a transaction commits? | How do concurrent multi-object transactions interleave? |
| **Scope** | Single read-write register across distributed replicas | Application-defined rules (`balance >= 0`, foreign keys, unique indexes) | Multiple keys/rows across one or more transactions |
| **Enforced by** | Replication + consensus (Paxos, Raft, Zab, quorum leader) | Schema constraints (`CHECK`, `FK`, `UNIQUE`) + application logic | Concurrency control (2PL, MVCC, SSI) |
| **Violation example** | Client B reads `stock=1` after Client A finished setting `stock=0` | Order references nonexistent `sku_id`, or `available` drops to `-3` | Write skew, dirty read, lost update |

As [Jepsen's consistency model map](https://jepsen.io/consistency/models) (adapted from [Bailis et al., VLDB 2014](https://www.vldb.org/pvldb/vol7/p181-bailis.pdf) and [Viotti & Vukolić, 2016](https://arxiv.org/abs/1512.00168)) shows, single-object replica models (**linearizability → sequential → causal**) and multi-object transaction models (**serializability → snapshot isolation → repeatable read**) are two distinct hierarchies that unify at the top in **strict serializability** (which Spanner calls *external consistency*).

This note is about the first hierarchy. Isolation anomalies such as write skew, consensus internals and retry idempotency are neighbouring subjects, not covered here.

## The CAP theorem and common misunderstandings

### Brewer's conjecture and the Gilbert-Lynch proof

Eric Brewer stated the CAP conjecture in his [PODC 2000 keynote](https://people.eecs.berkeley.edu/~brewer/cs262b-2004/PODC-keynote.pdf). Seth Gilbert and Nancy Lynch proved it formally in [2002](https://groups.csail.mit.edu/tds/papers/Gilbert/Brewer2.pdf) over an asynchronous network model with a single read-write register:

- **Consistency (Linearizability):** any read beginning after a write completes must return that written value or the value of a later write.
- **Availability (Total Availability):** every request received by **every non-failing node** must result in a non-error response (with no upper bound on latency).
- **Partition Tolerance:** the network may drop or delay arbitrarily many messages between nodes.

```mermaid
%% Diagram: The Gilbert-Lynch partition argument
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as Client A
    participant G1 as Partition G1
    participant G2 as Partition G2
    participant B as Client B

    Note over G1,G2: no messages can cross
    A->>G1: write v
    G1-->>A: ok (it must answer to stay available)
    B->>G2: read
    alt stays available
        G2-->>B: old value (not linearizable)
    else stays linearizable
        G2--xB: error or no reply (not available)
    end
```

*The whole theorem in one picture: after the write is acknowledged, the cut-off side can be current or responsive, not both.*

**Proof sketch:** split the cluster into two partitions `G1` and `G2` that cannot exchange messages while all nodes stay alive. A client writes value `v` to `G1`, which must acknowledge to remain available. A second client then reads from `G2`. Because `G2` cannot communicate with `G1`, `G2` must either return the stale pre-write value (breaking **linearizability**) or refuse/block the request (breaking **total availability**).

### CAP vs FLP impossibility

The older [FLP impossibility result](https://groups.csail.mit.edu/tds/papers/Lynch/jacm85.pdf) (Fischer, Lynch, Paterson, *JACM* 1985) proves that in a fully asynchronous network with even one crash failure, no deterministic consensus algorithm guarantees both safety and termination because a slow node cannot be distinguished from a dead one.

- **FLP** is about **consensus liveness**; Paxos and Raft escape it by assuming partial synchrony (timeouts/leader leases) or randomization.
- **CAP** is about **client-visible safety vs availability** once partitions occur; Paxos and Raft satisfy safety (`PC`) by blocking minority partitions.

### Five common misconceptions

1. **"CAP means pick two of three."** Unusable framing. Partitions are an unavoidable fault of asynchronous networks ([Bailis & Kingsbury, *The Network is Reliable*, 2014](https://aphyr.com/posts/288-the-network-is-reliable)). Dropping "P" works only on a single non-distributed node. Brewer himself noted in his [2012 retrospective (*CAP Twelve Years Later*)](https://www.infoq.com/articles/cap-twelve-years-later-how-the-rules-have-changed/) that the "2 of 3" slogan oversimplified real trade-offs.
2. **"CAP applies on every request."** CAP binds only *during a partition*. During healthy operation, both linearizability and availability hold—you pay in **latency**, not availability.
3. **"Eventual consistency means no consistency."** Eventual consistency is a **liveness** property: if writes stop, all replicas eventually converge. It stays silent on how long convergence takes and which intermediate states clients may observe.
4. **"Every database is either CP or AP."** In [*Please stop calling databases CP or AP*](https://martin.kleppmann.com/2015/05/11/please-stop-calling-databases-cp-or-ap.html) (2015), Martin Kleppmann shows that most databases satisfy **neither** formal definition: a single-leader database with async followers cannot take writes on a partitioned minority (not CAP-available) yet can serve stale reads from followers (not linearizable). Snapshot-isolated stores are intentionally non-linearizable too.
5. **"CP means the whole service is down during a partition."** Under formal CAP-availability, refusing requests on *one* isolated minority node forfeits `A` even while the majority partition keeps serving traffic normally. SLA availability (e.g., 99.9%) is different from formal Gilbert-Lynch total availability.

## PACELC: the latency trade-off on every request

Daniel Abadi formalized PACELC (first sketched in a 2010 blog post) in a [2012 article](https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf) to capture the trade-off CAP omits:

> If there is a **P**artition, choose between **A**vailability and **C**onsistency; **E**lse (normal operation), choose between **L**atency and **C**onsistency.

| Configuration | Partition (`P`) | Normal (`E`) | Representative configuration | Core trade-off |
| :--- | :--- | :--- | :--- | :--- |
| **PA/EL** | Availability | Latency | Cassandra (default `ONE`), DynamoDB (default eventual / MREC) | Local reads/writes everywhere; stale reads and conflict resolution |
| **PA/EC** | Availability | Consistency | MongoDB ([`w: "majority"`](https://www.mongodb.com/docs/manual/reference/write-concern/), [read concern](https://www.mongodb.com/docs/manual/reference/read-concern/), with failover/secondary caveats) | Majority coordination normally; relaxed availability edge cases on split |
| **PC/EL** | Consistency | Latency | ZooKeeper (default reads without `sync`), [PNUTS](https://www.vldb.org/pvldb/vol1/1454167.pdf), [Cosmos DB (bounded staleness)](https://learn.microsoft.com/en-us/azure/cosmos-db/consistency-levels) | Quorum writes; local uncoordinated reads with bounded lag |
| **PC/EC** | Consistency | Consistency | Spanner, etcd (default), CockroachDB, DynamoDB (`ConsistentRead: true` / MRSC) | Linearizable/strict guarantees; quorum RTT (+ commit-wait on Spanner) on every request |

The MongoDB (PA/EC) and PNUTS (PC/EL) labels are Abadi's own. The Cosmos DB one is my reading, and any label depends on the configuration in the row.

**Why `EL` vs `EC` dominates day-to-day engineering:** partitions happen intermittently; coordination latency hits **every write** (and every linearizable read). As a rough guide, a synchronous quorum inside one region adds a few milliseconds, while a synchronous replica in another region adds the whole WAN round trip, tens to well over a hundred milliseconds.

**Quantifying staleness instead of guessing:** [Bailis et al., *Probabilistically Bounded Staleness (PBS)* (VLDB 2012)](https://www.bailis.org/papers/pbs-vldb2012.pdf) measures expected inconsistency windows (`k`-staleness by versions, `t`-staleness by time) for partial quorums like Dynamo-style `N=3, W=1, R=1`. Even without strict intersection (`W + R <= N`), replicas often converge within tens of milliseconds when networks are healthy—while tail lag spikes during GC pauses, congestion, or partitions.

## The consistency spectrum

```mermaid
%% Diagram: Consistency models from strongest to weakest
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    SS[Strict serializable] --> SER[Serializable]
    SS --> LIN[Linearizable]
    LIN --> SEQ[Sequential]
    SEQ --> CAU[Causal]
    CAU --> PRAM[PRAM / FIFO]
    CAU --> WFR[Writes follow reads]
    PRAM --> MR[Monotonic reads]
    PRAM --> MW[Monotonic writes]
    PRAM --> RYW[Read your writes]
```

*An arrow means "implies". Serializability sits on the transaction side and says nothing about real time on its own.*

Models are ordered from strongest (smallest set of legal histories) to weakest (largest set of legal histories), following [Jepsen](https://jepsen.io/consistency/models) and [Viotti & Vukolić (2016)](https://arxiv.org/abs/1512.00168).

| Model | Scope | Key guarantee | Available under partition? | Coordination mechanism | Typical fit |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Strict serializability** | Multi-object transactions | Serializable **and** respects real-time order across transactions | No (`PC`) | Consensus + TrueTime commit-wait (Spanner) or single-leader raft/lock | Global financial ledgers, `etcd` KV transactions |
| **Linearizability** | Single object / register | Atomic execution point between invocation and completion; respects real time ([Herlihy & Wing, 1990](https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf)) | No (`PC`) | Single leader with lease/ReadIndex, Paxos/Raft quorum | Locks, leader election, unique constraints, stock decrements |
| **Sequential consistency** | Multi-process | One global order of operations agreeing with each process's program order; **no** real-time constraint ([Lamport, 1979](https://lamport.azurewebsites.net/pubs/multi.pdf)) | No (cannot be totally available in async networks) | Atomic broadcast (ZooKeeper Zab) | Ordered state-machine feeds where real-time cross-client freshness is optional |
| **Causal consistency** | Multi-process | Causally related ops (`happens-before`) appear in the same order to everyone; concurrent ops may differ ([Ahamad et al., 1995](https://link.springer.com/article/10.1007/BF01784241)) | Sticky available (a real-time variant, RTC, is the strongest model an always-available, one-way convergent system can provide) | Vector clocks, [HLCs](https://cse.buffalo.edu/tech-reports/2014-04.pdf), dependency tracking | Replies, comments, collaborative edits (pair with CRDTs for Causal+ convergence) |
| **PRAM / FIFO** | Per-process writes | All clients see writes from a *single* process in program order; no cross-client causal order | Sticky available (includes read-your-writes) | Per-source sequence numbers | Telemetry streams, single-writer event feeds |
| **Session guarantees** | Single client session | *Read-your-writes*, *monotonic reads*, *monotonic writes*, *writes-follow-reads* ([Terry et al., 1994](https://www.cs.cornell.edu/courses/cs734/2000FA/cached%20papers/SessionGuaranteesPDIS_1.html)) | MR, MW, WFR: totally available · RYW: sticky available (needs affinity) | Sticky replica routing or client-carried LSN/timestamp | Profiles, settings, carts, paginated feeds |
| **Eventual / SEC** | Replicated objects | If updates stop, replicas converge; **SEC** adds immediate deterministic merge via CRDTs ([Shapiro et al., 2011](https://hal.inria.fr/inria-00609399v1/document)) | Yes (totally available) | Async gossip, Merkle trees, read repair, hinted handoff | Catalog browse, DNS, analytics counters |

### One history, several verdicts

The fastest way to tell these models apart is to ask which of them permit a given history. All keys start at 0, and "then" means real time.

| History | Linearizable | Sequential | Causal | PRAM | Eventual |
| :--- | :--- | :--- | :--- | :--- | :--- |
| A writes `x=1`. Then B reads `x=0`. | No | Yes | Yes | Yes | Yes |
| A writes `x=1`, then `y=1`. B reads `y=1`, then `x=0`. | No | No | No | No | Yes |
| A writes `post`. B reads it and writes `reply`. C reads `reply`, then finds no `post`. | No | No | No | Yes | Yes |
| A writes `x=1`. Then A reads `x=0`. | No | No | No | No | Yes |

Row one is the gap between linearizable and sequential: a global order may place B's read before A's write, as long as nothing else forces the order. Row three is the gap between causal and PRAM: the two writes come from different processes, so FIFO has no opinion, but causality does.

### Session guarantees in practice

[Bailis et al., *Highly Available Transactions* (VLDB 2014)](https://www.vldb.org/pvldb/vol7/p181-bailis.pdf) showed that several practical guarantees, including read committed, monotonic atomic view and the session guarantees, need no blocking during a partition. One catch: read-your-writes, and the models built on it such as PRAM and causal, are only **sticky available**, meaning the client must keep talking to the same replica.

- **Read-Your-Writes (RYW):** a client always sees its own completed writes (e.g., updating an account email and immediately refreshing).
- **Monotonic Reads:** once a client reads version `v`, later reads in the same session never return `< v` (prevents feed items or order statuses from jumping backward).
- **Monotonic Writes:** writes from the same session apply in order everywhere (prevents overwrite regressions).
- **Writes-Follow-Reads (Session Causality):** a write issued after reading `x` is ordered after the write that produced `x` on every replica (prevents a reply appearing before the message it answers).

### Eventual consistency vs Strong Eventual Consistency (SEC)

Standard eventual consistency is weak: two replicas can temporarily diverge arbitrarily and require application-specific conflict resolution. **CRDTs** ([Shapiro et al., INRIA 2011](https://hal.inria.fr/inria-00609399v1/document)) constrain data types to commutative operations (op-based) or join-semilattices (state-based) so any two replicas that have received the same set of updates converge deterministically without coordination—yielding **Strong Eventual Consistency (SEC)**.

## Real-world system matrix

As Kleppmann emphasizes, classifying an engine means naming **the operation and its flags**:

| System | Default behavior | Opt-in / stricter mode | Replication & ordering mechanism | Effective PACELC (by mode) | Key nuance |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **etcd (v3.7)** | **Strictly serializable** KV calls; **linearizable** reads by default | `WithSerializable()` (`etcdctl get --consistency=s`) reads may be stale | Raft consensus group; total order via cluster `revision` ([etcd v3.7 guarantees](https://etcd.io/docs/v3.7/learning/api_guarantees/)) | **PC/EC** default · **PC/EL** serializable reads | Watch is not linearizable (events can arrive after an unbounded delay); use `revision` to order watch results against reads |
| **Apache ZooKeeper (3.9)** | **Sequential consistency**, atomicity, single-system-image per client | Prefix read with explicit `sync` for linearizability | Zab atomic broadcast; reads served locally by connected follower ([ZK 3.9 docs](https://zookeeper.apache.org/doc/r3.9.1/zookeeperProgrammers.html)) | **PC/EL** default · **PC/EC** with `sync` | Minority read-only mode can serve stale reads if enabled |
| **Google Spanner** | **External consistency** (strict serializability) for R/W transactions | Snapshot / bounded-staleness read-only txns (no commit-wait) | Multi-Paxos + **TrueTime** GPS/atomic clocks ([OSDI 2012](https://research.google.com/archive/spanner-osdi2012.pdf), [Spanner & CAP](https://research.google.com/pubs/archive/45855.pdf)) | **PC/EC** R/W · **PC/EL** stale snapshot reads | Commit-wait is expected to be at least `2ε` (`ε` typically `1–7 ms`, `≈ 4 ms`) |
| **CockroachDB** | **`SERIALIZABLE`** SQL isolation (also supports `READ COMMITTED`) | Follower / historical reads (`AS OF SYSTEM TIME`) | Raft per range + **Hybrid Logical Clocks (HLC)** + read refresh ([CRDB blog](https://www.cockroachlabs.com/blog/living-without-atomic-clocks/)) | **PC/EC** default · **PC/EL** follower reads | Default [`--max-offset`](https://www.cockroachlabs.com/docs/stable/cockroach-start#flags-max-offset) `500 ms`; node self-terminates at [`80%` drift vs majority](https://www.cockroachlabs.com/docs/stable/operational-faqs#what-happens-when-node-clocks-are-not-properly-synchronized) |
| **Amazon DynamoDB** | **Eventually consistent** reads (half RCU cost); Global Tables **MREC** default | `ConsistentRead: true` (2× RCU, table/LSI only); Global Tables **MRSC** | Per-partition Multi-Paxos (3 AZs); leader handles writes & strong reads ([ATC 2022](https://www.usenix.org/conference/atc22/presentation/elhemali), [AWS docs](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html)) | **PA/EL** default reads · **PC/EC** strong reads / MRSC | GSIs and Streams do **not** support strongly consistent reads |
| **Apache Cassandra** | Tunable per-query (commonly `ONE` or `LOCAL_QUORUM`) | `QUORUM` / `EACH_QUORUM` / LWT (`Paxos`) for CAS writes; [Accord](https://cassandra.apache.org/doc/6.0/cassandra/new/index.html) multi-partition transactions in 6.0, still pre-release | Leaderless Dynamo ring; tunable `N`, `W`, `R` ([Cassandra arch](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html)) | **PA/EL** (`ONE`) · **PC/EC** (`QUORUM`, `W+R>N`, caveats) | Hints do not count toward `ONE`/`QUORUM` (only `ANY`), so no Dynamo-style sloppy quorum; `QUORUM` still is not linearizable under partial writes or LWW, so use LWT for CAS |
| **PostgreSQL** | Single primary (`READ COMMITTED` default); `synchronous_commit = on` (WAL flush only) | `SERIALIZABLE` (SSI, `40001`) + `synchronous_commit = remote_apply`; on 19+, [`WAIT FOR LSN`](https://www.postgresql.org/docs/19/sql-wait.html) per session | Single-leader streaming replication ([PG WAL docs](https://www.postgresql.org/docs/current/runtime-config-wal.html), [PG ISO docs](https://www.postgresql.org/docs/current/transaction-iso.html)) | Neither pure CP nor AP with async followers; **PC/EC** on primary + `remote_apply` | Default `on` waits for standby flush, **not** query visibility (`remote_apply`) |

### Deep dive: Spanner TrueTime vs CockroachDB HLC

| Dimension | Google Spanner (TrueTime) | CockroachDB (HLC) |
| :--- | :--- | :--- |
| **Clock hardware** | GPS receivers + atomic clocks in every datacenter | Commodity servers running NTP / chrony (no special hardware) |
| **Uncertainty bound** | **Measured** interval `[earliest, latest]`; `ε` typically `1–7 ms` (`≈ 4 ms` most of the time, [OSDI 2012 §3](https://research.google.com/archive/spanner-osdi2012.pdf)) | **Configured** `--max-offset`: default **`500 ms`**; **`250 ms`** recommended for multi-region SQL ([prod checklist](https://www.cockroachlabs.com/docs/stable/recommended-production-settings)) |
| **How conflicts resolve** | **Commit-wait:** leader assigns `s = TT.now().latest` and waits until `TT.now().earliest > s` (expected wait at least `2ε`, usually overlapped with Paxos) | **Read refresh / restart:** if a read encounters a version inside the uncertainty window, retry/refresh at a higher timestamp |
| **Drift failure mode** | Bad clocks are fenced out via redundant GPS/atomic sources | Nodes drifting beyond [**`80%`** of `--max-offset`](https://www.cockroachlabs.com/docs/stable/operational-faqs#what-happens-when-node-clocks-are-not-properly-synchronized) against ≥50% of peers **self-terminate** to preserve safety |
| **External consistency** | Yes (strict serializability globally) | Default `SERIALIZABLE` + per-key linearizability; avoids claiming global linearizability under arbitrary skew without waiting ([consistency model](https://www.cockroachlabs.com/blog/consistency-model/)) |

## Replication mechanics and quorum math

### Three replication topologies

| Topology | Write path | Read path | Strengths | Failure modes |
| :--- | :--- | :--- | :--- | :--- |
| **Single-leader** | Primary only | Primary (linearizable) or followers (stale lag) | Simple ordering; strong reads trivial from leader | Leader write bottleneck; failover promotion window & lost async writes |
| **Multi-leader** | Local leader per region | Local leader / follower | Local write RTT; continues across regional splits | Write conflicts require LWW (data loss risk), custom merge, or CRDTs |
| **Leaderless quorum** | Any coordinator fans out to `N` replicas, waits for `W` acks | Coordinator reads `R` replicas, returns newest version | No leader election pause; tunable per query | Quorum misconfiguration, read-repair overhead, sloppy-quorum edge cases |

### Quorum intersection: `W + R > N`

For a leaderless store with `N` replicas, write quorum `W`, and read quorum `R`, every read set intersects every write set in at least one replica when:

```text
W + R > N
```

| `N` | `W` | `R` | Intersects? | Trade-off |
| :--- | :--- | :--- | :--- | :--- |
| `3` | `3` | `1` | Yes (`4 > 3`) | Fast reads; **one down node blocks all writes** |
| `3` | `2` | `2` | Yes (`4 > 3`) | Majority quorum (`⌈(N+1)/2⌉`); tolerates 1 failed replica |
| `3` | `1` | `3` | Yes (`4 > 3`) | Fast writes; **one down node blocks all reads** |
| `3` | `1` | `1` | **No** (`2 ≤ 3`) | Lowest latency; stale reads expected (`PBS` bounded probability only) |

**Three caveats where `W + R > N` still fails to guarantee linearizability:**

1. **Sloppy quorums / hinted handoff (Dynamo, Riak):** during a partition, writes are acknowledged by substitute nodes outside the home preference list, breaking overlap with the read quorum.
2. **Last-write-wins clock skew:** comparing timestamps from unsynchronized nodes silently drops the causally newer write.
3. **Partial write + concurrent read (missing read-repair barrier):** reader A sees a partial write (`v2`) before `W` acks complete; reader B hits only lagging replicas and sees `v1`—violating real-time monotonicity unless reads trigger synchronous write-back (`read repair`) before returning.

In Cassandra, `LOCAL_QUORUM` sets `W = R = ⌊RF/2⌋ + 1` within a datacenter (`W = R = 2` for `RF = 3`), keeping writes fast inside one DC while replicating asynchronously across DCs ([Apache Cassandra consistency docs](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html#tunable-consistency)).

## Choosing per operation: a worked example

Northloom is a fictional direct-to-consumer store. **Its numbers are assumptions chosen to make the risk arithmetic concrete, not measurements.** The conclusion first: protect stock decrements and checkout with linearizable conditional writes, give account and cart reads session guarantees, order support threads causally, and let the catalog and counters be eventually consistent. One global consistency level for all of it would be either too slow or too loose.

### Load and risk numbers

| Traffic | Average per minute | Peak per minute | Arithmetic |
| :--- | :--- | :--- | :--- |
| Page views | 20,000 | 100,000 | 28.8M a day; peak is 5 × average |
| Catalog browse reads | 15,000 | 75,000 | 75% of views |
| Session and account reads | 4,000 | 20,000 | 20% of views |
| Profile and cart writes | 1,000 | 5,000 | 5% of views |
| Stock decrements | 200 | 1,000 | 1% of views, about 16.7 a second at peak |

The catalog holds 20,000 SKUs and 100,000 variants. If just 0.5% of peak stock decrements act on stale data, that is 5 oversells a minute, 300 an hour, or \$24,000 an hour at an \$80 average order, before support costs.

**Three questions force the design:**

- **Cost of a stale read?** Showing a cached product description for 30 seconds costs nothing; decrementing stock against a stale replica oversells limited SKUs and triggers cancellations.
- **Cost of unavailability?** Refusing a checkout during a minority partition loses immediate conversion; refusing a catalog browse takes the storefront down.
- **Latency budget?** Catalog browse targets fast local/CDN delivery; checkout tolerates an intra-region quorum round trip.

### Success metric and guardrails

| Role | Metric | Direction / target | How evidence would be collected |
| :--- | :--- | :--- | :--- |
| Primary success (`Risk`) | Inventory oversell events (`available < 0`) | `0` oversells from stale reads or split-brain | DB `CHECK (available >= 0)` constraint + rejection counter + daily stock/order reconciliation |
| Guardrail (`Latency`) | Catalog browse p99 read latency | No added quorum hop (`≤ 10 ms` cache or replica read) | CDN/edge + read-replica latency histograms split by endpoint class |
| Guardrail (`Availability`) | Catalog browse availability during single-AZ/replica lag | Remains servable from healthy replicas/edge | Synthetic probes per AZ + HTTP `5xx` rate during replica drain drills |
| Guardrail (`UX consistency`) | Session read-after-write regression rate | `< 0.01%` of profile and cart reads | Compare client-sent write version/LSN against served replica version |

### The choice per operation

Instead of labeling Northloom's database "CP" or "AP", assign the weakest sufficient model per endpoint:

| Northloom operation | Rate (avg / peak) | Required model | Chosen mechanism | Failure / partition behavior |
| :--- | :--- | :--- | :--- | :--- |
| **Inventory decrement & reservation** | `200 / min` · `1,000 / min` | **Linearizable** (atomic conditional write) | Primary PostgreSQL (`CHECK (available >= 0)` + conditional `UPDATE`) or DynamoDB `ConsistentRead: true` | Minority rejects/fails fast; prevents `$24,000/hr` oversell exposure at peak |
| **Order status / checkout confirmation** | `200 / min` · `1,000 / min` | **Linearizable / Read-Your-Writes** | Read from primary (or PG synchronous standby with `synchronous_commit = remote_apply`) | Fails fast on partition rather than showing "unpaid" right after charge |
| **Profile edits, saved address, cart** | `1,000 / min` writes · `4,000 / min` reads avg | **Session: RYW + Monotonic Reads** | Sticky primary read for `5 s` after write, or pass session WAL LSN/version token | Client sees own changes immediately; falls back to primary if replica lags behind token |
| **Support & back-in-stock reply threads** | Low (under `50 / min`) | **Causal (`Writes-Follow-Reads`)** | Carry parent `hlc` / revision token on reply writes and thread reads | Replies never appear before the message they answer |
| **Catalog browse & PDP metadata** | `15,000 / min` · `75,000 / min` | **Eventual (bounded TTL)** | CDN cache + async read replicas (`MREC` / `ONE` / replica pool) | Serves through upstream partitions; stale price/stock banner tolerated for seconds |
| **Page views & popularity counters** | `20,000 / min` · `100,000 / min` | **Eventual / SEC (CRDT)** | Async event stream + additive counters (`PN-Counter` / batch rollup) | Zero write coordination; merges cleanly after recovery |

### Concrete configuration examples

**DynamoDB (per-operation read consistency):**

```ts
// Catalog browse: eventual consistency (default, 1/2 RCU cost, higher availability)
const catalogItem = await dynamodb.getItem({
  TableName: 'catalog',
  Key: { skuId: { S: 'nl-jacket-42' } },
});

// Checkout stock check: strongly consistent read from partition leader (2× RCU)
const stockItem = await dynamodb.getItem({
  TableName: 'inventory',
  Key: { skuId: { S: 'nl-jacket-42' } },
  ConsistentRead: true,
});
```

**Apache Cassandra ([`cqlsh` `CONSISTENCY`](https://cassandra.apache.org/doc/latest/cassandra/managing/tools/cqlsh.html#consistency) — set per session or driver statement; inline `USING CONSISTENCY` in `SELECT` is not part of current CQL DML):**

```cql
CONSISTENCY ONE;
SELECT title, price_cents FROM catalog WHERE sku_id = 'nl-jacket-42';

CONSISTENCY LOCAL_QUORUM;
SELECT available FROM inventory WHERE sku_id = 'nl-jacket-42';

CONSISTENCY QUORUM;
SELECT available FROM inventory WHERE sku_id = 'nl-jacket-42';
```

**PostgreSQL (preventing stale reads on a synchronous standby):**

```sql
-- Default 'on' waits only for standby WAL flush, NOT query visibility.
-- 'remote_apply' waits until committed changes are visible to standby queries.
-- Requires non-empty synchronous_standby_names plus config reload (SELECT pg_reload_conf()).
ALTER SYSTEM SET synchronous_commit = 'remote_apply';
```

`remote_apply` makes every commit wait. PostgreSQL 19 adds a cheaper option for read-your-writes: let only the reader wait, on the standby, for the position of its own write.

```sql
-- On the primary, after COMMIT: keep this value in the session token.
SELECT pg_current_wal_insert_lsn();

-- On the standby, before reading (PostgreSQL 19+). Run it before anything that takes a lock or snapshot.
WAIT FOR LSN '0/306EE20' WITH (TIMEOUT '200ms', NO_THROW);
-- 'success': read here. 'timeout' or 'not in recovery': fall back to the primary.
```

## Failure modes, rollout, rollback, and day-2 observability

### Failure modes and mitigations

| Failure mode | Mechanism | Concrete mitigation |
| :--- | :--- | :--- |
| **Partition split-brain** | Dual leaders both accept writes after an incomplete failover or broken quorum | Enforce majority quorum (`⌊N/2⌋ + 1`) + monotonic fencing tokens / leader leases; reject writes on minority side |
| **Stale cache / read-after-write regression** | Write hits primary, immediate refresh hits lagging follower or CDN cache | Pin session reads to primary for `5 s` post-write or pass `min_lsn` token; bypass CDN for authenticated mutations |
| **Cross-region latency tax** | Enabling synchronous cross-region quorum (`MRSC` / `QUORUM`) on hot read paths | Keep catalog reads local/eventual (`MREC` / `LOCAL_QUORUM` / CDN); pay cross-region sync RTT only on inventory/ledger invariants |
| **Misconfigured quorum** | Setting `W=1, R=1` with `RF=3` assuming consistency, or enabling sloppy quorums on invariant keys | Require `W + R > N` on strict tables, disable sloppy quorums (or never write at Cassandra `ANY`) on invariant keys, test under partition injection |
| **PG `synchronous_commit = on` surprise** | Operator expects immediate visibility on synchronous standby, but `on` only confirms disk flush | Set `remote_apply` (and accept the added apply latency) for read-after-write standby pools |
| **Retry storm against a `PC` minority** | Unbounded exponential backoff waits on a quorum-isolated node built to fail fast | Enforce short client timeouts, bounded retries with full jitter, and fast fallback/circuit breaking |
| **Clock-skew LWW data loss** | Concurrent writes compared via drifted wall clocks drop the causally newer value | Use HLCs, monotonic version columns, or compare-and-set (`CAS`) guards instead of raw `updated_at` timestamps |

### Rollout, rollback, and verification

1. **Instrument first (shadow mode):** tag every query with its consistency tier (`strong`, `session`, `eventual`) and measure current p99 latency, replica lag (`pg_stat_replication` replay lag), and stale-refresh hits without altering routing.
2. **Enforce strict inventory constraints:** add `CHECK (available >= 0)` and route all inventory decrements/reservations through primary conditional `UPDATE` (or `ConsistentRead: true`).
3. **Enable session read-your-writes:** roll out `5 s` primary-pin cookie/flag or `min_lsn` routing behind a progressive flag (5% → 25% → 100%).
4. **Chaos / Jepsen-style validation:** run automated fault injection (isolate follower, delay replica replay, drop packet between AZs) inspired by [Jepsen](https://jepsen.io/consistency) before treating any claim as proven.
5. **Rollback trigger & procedure:** if primary CPU or p99 checkout latency exceeds `2×` baseline for 5 consecutive minutes, widen the read-only catalog cache TTL and disable optional strong reads on non-inventory endpoints—**never** relax the inventory `CHECK (available >= 0)` constraint or move stock decrements to lagging replicas.

### Day-2 observability and alerts

| Signal / SLI | Alert threshold | Runbook action | Owner |
| :--- | :--- | :--- | :--- |
| `inventory_oversell_constraint_violations_total` | `> 0` (immediate review) / confirmed negative stock `> 0` (page) | Audit concurrent checkout bursts vs stale read path; verify primary routing | Commerce Backend on-call |
| `db_replica_replay_lag_seconds` | `> 1 s` (warn) · `> 10 s` (page) | Stop routing session reads to lagging follower; inspect WAL apply I/O and long queries | Database / SRE |
| `session_ryw_fallback_to_primary_ratio` | `> 15%` sustained 10 min | Replica lag exceeds client `min_lsn` tolerance; add read capacity or inspect replication backlog | Platform / SRE |
| `quorum_write_timeout_total` | `> 0.5%` of strong writes over 2 min | Check AZ/region connectivity and minority partition status; verify circuit breakers fail fast | Database / SRE |
| `crdb_clock_offset_ms` (if applicable) | `> 60%` of `--max-offset` (warn before `80%` self-kill) | Inspect NTP/chrony sync immediately before node self-terminates | Platform / SRE |

## Glossary

- **CAP theorem:** In an asynchronous network subject to partitions, a single read-write register cannot simultaneously guarantee linearizability and total availability across every non-failing node (Gilbert & Lynch, 2002).
- **Causal consistency:** Operations linked by `happens-before` (program order or read-from dependency) appear in the same order to every client; concurrent writes may appear in different orders unless merged.
- **CRDT (Conflict-free Replicated Data Type):** Data structure whose updates commute or merge via a join-semilattice so replicas converge deterministically without coordination (Strong Eventual Consistency).
- **Eventual consistency:** Liveness guarantee that all replicas converge to the same state once new updates cease; no upper bound on convergence time.
- **External consistency:** Spanner's term for **strict serializability**—serializable multi-object transactions whose order also obeys real-time completion order.
- **HLC (Hybrid Logical Clock):** Timestamp combining a physical clock with a logical counter so causal order survives moderate wall-clock skew without atomic clocks.
- **Linearizability:** Strongest single-object consistency model: every operation appears to take effect atomically at one point between invocation and completion, respecting real time across all clients.
- **PACELC:** Extension of CAP stating that under Partition (`P`) systems trade Availability vs Consistency, and Else (`E`, normal operation) they trade Latency vs Consistency (Abadi, 2012).
- **PRAM / FIFO consistency:** All processes observe writes performed by any single process in the order issued, without cross-process causal guarantees.
- **Quorum (`W + R > N`):** Minimum write (`W`) and read (`R`) replica overlap rule ensuring a read intersects the latest completed write among `N` replicas.
- **Read-Your-Writes:** Session guarantee ensuring a client always observes its own completed writes on subsequent reads.
- **Sequential consistency:** Operations appear in a single global order consistent with every process's local program order, without real-time constraints across processes.
- **TrueTime:** Google Spanner's GPS + atomic-clock time API exposing bounded uncertainty `[earliest, latest]` (`ε` typically `1–7 ms`).

## References

### Foundational papers & theorems

- E. Brewer, [PODC 2000 Keynote slides](https://people.eecs.berkeley.edu/~brewer/cs262b-2004/PODC-keynote.pdf), July 2000 (original CAP conjecture).
- S. Gilbert and N. Lynch, [Brewer's Conjecture and the Feasibility of Consistent, Available, Partition-Tolerant Web Services](https://groups.csail.mit.edu/tds/papers/Gilbert/Brewer2.pdf), *ACM SIGACT News*, 2002 (formal CAP proof).
- E. Brewer, [CAP Twelve Years Later: How the "Rules" Have Changed](https://www.infoq.com/articles/cap-twelve-years-later-how-the-rules-have-changed/), *IEEE Computer*, 2012.
- D. Abadi, [Consistency Tradeoffs in Modern Distributed Database System Design](https://www.cs.umd.edu/~abadi/papers/abadi-pacelc.pdf), *IEEE Computer*, 2012 (PACELC).
- M. Kleppmann, [Please stop calling databases CP or AP](https://martin.kleppmann.com/2015/05/11/please-stop-calling-databases-cp-or-ap.html), May 2015.
- M. Herlihy and J. Wing, [Linearizability: A Correctness Condition for Concurrent Objects](https://cs.brown.edu/~mph/HerlihyW90/p463-herlihy.pdf), *ACM TOPLAS*, 1990.
- L. Lamport, [How to Make a Multiprocessor Computer That Correctly Executes Multiprocess Programs](https://lamport.azurewebsites.net/pubs/multi.pdf), *IEEE TC*, 1979 (sequential consistency).
- M. Ahamad, G. Neiger, J. Burns, P. Kohli, P. Hutto, [Causal Memory: Definitions, Implementation, and Programming](https://link.springer.com/article/10.1007/BF01784241), *Distributed Computing*, 1995.
- D. Terry et al., [Session Guarantees for Weakly Consistent Replicated Data](https://www.cs.cornell.edu/courses/cs734/2000FA/cached%20papers/SessionGuaranteesPDIS_1.html), *PDIS*, 1994.
- P. Bailis, S. Venkataraman, M. Franklin, J. Hellerstein, I. Stoica, [Probabilistically Bounded Staleness for Practical Partial Quorums (PBS)](https://www.bailis.org/papers/pbs-vldb2012.pdf), *VLDB*, 2012.
- P. Bailis, A. Davidson, A. Fekete, A. Ghodsi, J. Hellerstein, I. Stoica, [Highly Available Transactions: Virtues and Limitations (HAT)](https://www.vldb.org/pvldb/vol7/p181-bailis.pdf), *VLDB*, 2014 ([arXiv:1302.0309](https://arxiv.org/abs/1302.0309), 2013).
- P. Viotti and M. Vukolić, [Consistency in Non-Transactional Distributed Storage Systems](https://arxiv.org/abs/1512.00168), *ACM Computing Surveys*, 2016.
- M. Fischer, N. Lynch, M. Paterson, [Impossibility of Distributed Consensus with One Faulty Process (FLP)](https://groups.csail.mit.edu/tds/papers/Lynch/jacm85.pdf), *JACM*, 1985.
- S. Kulkarni, M. Demirbas, D. Madeppa, B. Avva, M. Leone, [Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases (HLC)](https://cse.buffalo.edu/tech-reports/2014-04.pdf), 2014.
- M. Shapiro, N. Preguiça, C. Baquero, M. Zawirski, [Conflict-free Replicated Data Types (CRDTs)](https://hal.inria.fr/inria-00609399v1/document), INRIA RR-7687, 2011.
- P. Bailis and K. Kingsbury, [The Network is Reliable](https://aphyr.com/posts/288-the-network-is-reliable), 2014.

### System papers

- J. Corbett et al., [Spanner: Google's Globally-Distributed Database](https://research.google.com/archive/spanner-osdi2012.pdf), *OSDI*, 2012.
- B. Cooper et al., [PNUTS: Yahoo!'s Hosted Data Serving Platform](https://www.vldb.org/pvldb/vol1/1454167.pdf), *PVLDB*, 2008.
- E. Brewer, [Spanner, TrueTime & The CAP Theorem](https://research.google.com/pubs/archive/45855.pdf), Google Research, 2017.
- G. DeCandia et al., [Dynamo: Amazon's Highly Available Key-value Store](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf), *SOSP*, 2007.
- M. Elhemali et al., [Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service](https://www.usenix.org/conference/atc22/presentation/elhemali), *USENIX ATC*, 2022 ([10 years retrospective](https://www.amazon.science/blog/lessons-learned-from-10-years-of-dynamodb)).

### Official documentation & verification maps

- Jepsen, [Consistency](https://jepsen.io/consistency) and [Consistency Models](https://jepsen.io/consistency/models).
- etcd, [API guarantees (v3.7)](https://etcd.io/docs/v3.7/learning/api_guarantees/).
- Apache ZooKeeper, [Programmer's Guide (3.9)](https://zookeeper.apache.org/doc/r3.9.1/zookeeperProgrammers.html) and [Administrator's Guide](https://zookeeper.apache.org/doc/r3.9.1/zookeeperAdmin.html) (`readonlymode.enabled`).
- Cockroach Labs, [Living Without Atomic Clocks](https://www.cockroachlabs.com/blog/living-without-atomic-clocks/), [Consistency Model](https://www.cockroachlabs.com/blog/consistency-model/), [Transaction Layer](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer.html), [`--max-offset` Flag](https://www.cockroachlabs.com/docs/stable/cockroach-start#flags-max-offset), [Clock Synchronization FAQ](https://www.cockroachlabs.com/docs/stable/operational-faqs#what-happens-when-node-clocks-are-not-properly-synchronized), and [Recommended Production Settings](https://www.cockroachlabs.com/docs/stable/recommended-production-settings).
- AWS, [DynamoDB Read Consistency (incl. MREC / MRSC)](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html) and [Core Components](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.CoreComponents.html).
- Apache Cassandra, [Dynamo Architecture & Tunable Consistency](https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html#tunable-consistency) and [`cqlsh` `CONSISTENCY`](https://cassandra.apache.org/doc/latest/cassandra/managing/tools/cqlsh.html#consistency).
- MongoDB, [Write Concern](https://www.mongodb.com/docs/manual/reference/write-concern/) and [Read Concern](https://www.mongodb.com/docs/manual/reference/read-concern/).
- Microsoft Azure, [Cosmos DB Consistency Levels](https://learn.microsoft.com/en-us/azure/cosmos-db/consistency-levels).
- PostgreSQL, [`WAIT FOR`](https://www.postgresql.org/docs/19/sql-wait.html) (version 19).
- Apache Cassandra, [New features in 6.0](https://cassandra.apache.org/doc/6.0/cassandra/new/index.html) (pre-release).
- PostgreSQL, [Write Ahead Log Runtime Config (`synchronous_commit`)](https://www.postgresql.org/docs/current/runtime-config-wal.html), [Transaction Isolation (13.2)](https://www.postgresql.org/docs/current/transaction-iso.html), and [High Availability / Warm Standby](https://www.postgresql.org/docs/current/warm-standby.html).

### Books

- M. Kleppmann, [Designing Data-Intensive Applications](https://dataintensive.net/), O'Reilly, 2017 (Chapters 5, 7, and 9).
