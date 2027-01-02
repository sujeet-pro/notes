---
title: "Time, ordering, and clocks"
description: "Physical clock drift, NTP step vs slew, leap seconds and smearing, Linux monotonic vs realtime clocks, happens-before, Lamport timestamps, vector clocks, Hybrid Logical Clocks (HLC), Spanner TrueTime commit-wait, fencing tokens, UUIDv7 (RFC 9562) vs Snowflake IDs."
date: 2026-09-16
lastVerified: 2027-01-02
tags: [foundations, "distributed-systems", clocks, ordering, databases, reliability]
---
# Time, ordering, and clocks

There is no global wall clock in a distributed system. Commodity quartz oscillators drift, network round-trips are unbounded and asymmetric, and NTP adjustments, leap seconds, or VM live-migrations can step wall clocks backward. Treating local `CLOCK_REALTIME` or `Date.now()` reads as a global timeline corrupts last-write-wins merges, breaks duration timeouts, mints duplicate IDs, and lets stale lease holders overwrite live state.

The design rule is simple: **pick the weakest clock primitive that guarantees the invariant your application actually enforces.** This note works up from physical clocks and their failure modes, through logical, hybrid and bounded-uncertainty clocks, to the places ordering bites in practice: lease fencing and time-sortable IDs.

| Approach | Space / event | Detects concurrency (`‖`) | Wall-clock bound | Primary use |
| :--- | :--- | :--- | :--- | :--- |
| **Physical only** (NTP / PTP) | `O(1)` | No | Yes (error unknown unless bounded) | Logs, metrics, TLS/token validity, TTL display |
| **Lamport clock** | `O(1)` | No | No | Causal chain ordering, totally ordered logs via tiebreak |
| **Vector clock** | `O(N)` | **Yes** | No | Multi-master conflict detection, CRDTs, sibling merges |
| **Hybrid Logical Clock (HLC)** | `O(1)` | No | Yes (bounded `ε`) | Distributed DB transactions (CockroachDB, YugabyteDB) |
| **Bounded interval** (TrueTime / ClockBound) | `O(1)` interval | No | Yes (guaranteed `[earliest, latest]`) | External consistency via commit-wait (Spanner) |

## Physical clocks and synchronization

### Quartz drift

Every host tracks time by counting ticks from a quartz crystal oscillator. Commodity crystals are commonly specified to within **10–100 ppm** (parts per million) of their nominal frequency:

```text
100 ppm × 86,400 s/day = 8.64 seconds/day of drift
Two nodes drifting 50 ppm in opposite directions: 100 ppm relative = 8.64 s/day divergence
```

[RFC 5905](https://datatracker.ietf.org/doc/html/rfc5905) uses a 100 ppm frequency difference to illustrate apparent negative round-trip delays between unsynchronized hosts (`−6.4 ms` over a `64 s` interval) and defines two key NTPv4 constants:

- **`PHI = 15e-6` (15 ppm):** default frequency tolerance for a disciplined system clock used to grow dispersion estimates between sync polls.
- **`MAXFREQ = 500e-6` (500 ppm):** maximum frequency skew NTP accepts before treating the oscillator as defective.

Drift shifts over time from manufacturing variance, ambient temperature changes (32.768 kHz tuning-fork crystals follow a parabolic temperature curve; AT-cut MHz oscillators typical in servers follow a cubic curve), and crystal aging.

### NTP (RFC 5905): offset math, step vs slew, and asymmetry

[NTPv4 (RFC 5905)](https://datatracker.ietf.org/doc/html/rfc5905) synchronizes clocks over UDP in a **stratum** hierarchy (stratum 0 = atomic/GPS reference; stratum 1 = directly attached; each hop down adds uncertainty) using a four-timestamp exchange:

```text
Client sends at T1  →  Server receives at T2, replies at T3  →  Client receives at T4

Round-trip delay:  δ = (T4 − T1) − (T3 − T2)
Clock offset:      θ = ((T2 − T1) + (T3 − T4)) / 2
```

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C: T1, client clock
    C->>S: Request
    Note over S: T2, server clock
    Note over S: T3, server clock
    S-->>C: Reply
    Note over C: T4, client clock
```

NTP assumes the forward and reverse paths take identical time (`δ / 2`). Asymmetric routing across BGP links, congested queues, or MPLS overlays introduces a **systematic error equal to half the path asymmetry**—no amount of extra polling cancels it.

Rough orders of magnitude, to be replaced by what `chronyc tracking` reports on your own hosts:

| Deployment | Typical accuracy | Dominant error source |
| :--- | :--- | :--- |
| LAN with dedicated stratum 1/2 | `0.1–1 ms` | OS scheduling jitter, NIC queuing |
| Internet, stratum 2 peers | `10–50 ms` | Asymmetric routing, WAN jitter |
| Internet, public pool | `50–100 ms` | Server load, heterogeneous paths |

**Slew versus step.** NTP daemons correct a clock in two ways:

- **Slew (gradual rate adjustment):** adjusts oscillator frequency slightly so the clock catches up without jumping backward or skipping timestamps. Slow to recover from large offsets.
- **Step (discontinuous jump):** sets the clock directly to the target time—**can jump backward**. Per [RFC 5905](https://datatracker.ietf.org/doc/html/rfc5905), the default step threshold is **`STEPT = 0.128 s` (128 ms)** and the panic threshold is **`PANICT = 1000 s`**, above which the daemon exits with a diagnostic rather than silently warping the host clock. `chrony` behaves differently: it slews by default and steps only where its `makestep` directive allows it.

### Leap seconds and smearing

UTC tracks solar time (`UT1`) alongside International Atomic Time (`TAI`). Since 1972, occasional **leap seconds** have inserted (or could in theory delete) a second (`23:59:60`) to keep `|UT1 − UTC| < 0.9 s`; the last one was at the end of 2016. [BIPM CGPM 2022 Resolution 4](https://www.bipm.org/en/cgpm-2022/resolution-4) set a deadline of 2035 for raising that tolerance, and in October 2026 the 28th CGPM fixed the terms in [Resolution 5](https://www.bipm.org/en/cgpm-2026/resolution-5): continuous UTC takes effect on **20 May 2027** with a maximum `|UT1 − UTC|` of **3,600 s**, so no further leap seconds are expected for several centuries.

Daemons and code built for leap seconds remain in service, and they handle them in two incompatible ways:

- **Step / repeat (`23:59:59` twice):** `CLOCK_REALTIME` repeats a second or steps backward by `1,000 ms`, breaking naive duration math (`t2 - t1 < 0`).
- **Smearing:** distributes the extra second smoothly across a window by slowing the clock slightly. [Google's Time Smear](https://developers.google.com/time/smear) recommends a **24-hour linear smear** (noon to noon UTC, **~11.6 ppm** frequency slowdown) so clocks never step backward.
- **Mixing smear and non-smear sources breaks hosts:** during the 24-hour window, a smeared clock diverges from true UTC by up to **500 ms**. Never mix smeared NTP servers with unsmeared peers in the same `chrony` ([FAQ](https://chrony-project.org/faq.html): `leapsecmode` / `smoothtime`) or `ntpd` pool.

### PTP (IEEE 1588) and AWS Time Sync Service

[IEEE 1588 Precision Time Protocol (PTP)](https://standards.ieee.org/ieee/1588/6825/) eliminates OS scheduling jitter by timestamping packets directly inside NIC hardware and accounting for switch residence time via PTP-aware boundary/transparent clocks, reaching **sub-microsecond** LAN accuracy. It carries real CapEx and topology requirements and is standard where regulators or physics mandate it (high-frequency trading, telecom fronthaul).

On AWS, the [Amazon Time Sync Service](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/set-time.html) provides two interfaces:

- **Link-local NTP (`169.254.169.123` / `fd00:ec2::123`):** satellite-disciplined reference fleet, default on Amazon AMIs, **smeared** during leap seconds.
- **EC2 Nitro Precision Hardware Clock (PHC, `/dev/ptp0`):** launched [November 2023](https://aws.amazon.com/blogs/compute/its-about-time-microsecond-accurate-clocks-on-amazon-ec2-instances/) (setup in the [EC2 Time Sync configuration guide](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configure-ec2-ntp.html)), exposing microsecond-level accuracy over ENA driver `>= 2.10.0`. Current AWS docs require a precision time placement group for PHC access, apart from a legacy list of Regions and instance families. Unlike NTP, **PHC does not smear leap seconds**. Because Linux PHC devices do not pass error bounds directly into `chronyd`, compute the true bound from `chronyc tracking` (taking `abs(SYSTEM_TIME)` because `chrony` reports a signed offset) plus the sysfs PHC bound:

```text
CLOCK_ERROR_BOUND = abs(SYSTEM_TIME) + (0.5 * ROOT_DELAY) + ROOT_DISPERSION + PHC_ERROR_BOUND
# PHC_ERROR_BOUND (nanoseconds) read from: /sys/bus/pci/devices/<domain:bus:slot.function>/phc_error_bound
```

The open-source [`ClockBound`](https://github.com/aws/clock-bound) daemon automates this interval calculation over shared memory and exposes a TrueTime-shaped `[earliest, latest]` API on EC2.

### Monotonic vs wall clocks (`clock_gettime(2)`)

Per the Linux [`clock_gettime(2)` manual](https://man7.org/linux/man-pages/man2/clock_gettime.2.html), choosing the wrong POSIX clock ID creates subtle production bugs:

| Clock ID | Jumps backward? | Freq-adjusted by NTP? | Counts suspend time? | Correct use |
| :--- | :--- | :--- | :--- | :--- |
| **`CLOCK_REALTIME`** | **Yes** (NTP step, admin, leap sec) | Yes | Yes | Wall-clock timestamps for display, logs, durable DB dates |
| **`CLOCK_MONOTONIC`** | **No** (nonsettable) | Yes (slewed) | No | Timeouts, latency histograms, rate limiters, retry backoff |
| **`CLOCK_MONOTONIC_RAW`** | **No** | No (raw HW ticks) | No | Low-level frequency/jitter calibration only |
| **`CLOCK_BOOTTIME`** | **No** | Yes | **Yes** | Lease/expiry intervals on hosts or VMs that suspend |
| **`CLOCK_TAI`** | **Yes** (NTP step, admin; not leap sec) | Yes | Yes | Scientific / telecom timing where UTC offset is tracked separately |

**Runtime rule:** in JavaScript/Node.js use `performance.now()` or `process.hrtime.bigint()`, never `Date.now()` for elapsed durations. In Go, `time.Now()` carries an attached monotonic reading (since Go 1.9) for `t2.Sub(t1)` unless serialized/parsed. In Java, use `System.nanoTime()`, never `System.currentTimeMillis()`. In Python, use `time.monotonic_ns()`.

## Why wall clocks cannot order events across nodes

Three nodes handle one chain of updates, each stamping writes with its own clock. A is `50 ms` fast, B is accurate, C is `80 ms` slow:

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant B as Node B (accurate)
    participant A as Node A (+50 ms)
    participant C as Node C (-80 ms)
    Note over B: write x=v1, stamped 1000
    B->>A: v1
    Note over A: write x=v2, stamped 1055
    A->>C: v2
    Note over C: write x=v3, stamped 980
```

The causal order is `v1 → v2 → v3`. Sorting by timestamp gives **`v3 (980) → v1 (1000) → v2 (1055)`**. A replicated store using **last-write-wins (LWW)** keeps `v2` and **silently discards `v3`**, even though `v3` was written after reading `v2`. Nothing errors and nothing is logged.

## Happens-before (`→`), concurrency (`‖`), and logical clocks

### Happens-before (Lamport, 1978)

[Lamport (1978)](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) defines **happens-before (`A → B`)** without any physical clock:

1. `A` and `B` occur on the same process and `A` precedes `B` in program order.
2. `A` is `send(m)` on one process and `B` is the corresponding `receive(m)` on another.
3. Transitivity: if `A → C` and `C → B`, then `A → B`.

If neither `A → B` nor `B → A`, the events are **concurrent (`A ‖ B`)**—meaning *causally unrelated*, not "simultaneous in real time." Happens-before is a **partial order**; flattening it into a single sortable number invents ordering that never existed.

### Lamport timestamps (`O(1)` space)

Every process maintains one integer counter `L` initialized to `0`:

```text
on local event:       L = L + 1
on send(m):           L = L + 1; attach L to m
on receive(m, T):     L = max(L, T) + 1
```

- **Soundness:** `A → B` strictly implies `L(A) < L(B)`.
- **No converse:** `L(A) < L(B)` does **not** imply `A → B`. Concurrent events can have unequal counters (or ties broken arbitrarily via `(L, nodeId)`).
- **Trade-off:** constant `O(1)` metadata per event, zero ability to distinguish causality from concurrency.

### Vector clocks (`O(N)` space)

In the vector clocks formalized independently by **Fidge (1988)** and [Mattern (1989)](https://www.vs.inf.ethz.ch/publ/papers/VirtTimeGlobStates.pdf), every process `i` of `N` keeps an array `V[0..N-1]`, initially zero:

```text
on local event:       V[i] = V[i] + 1
on send(m):           V[i] = V[i] + 1; attach V to m
on receive(m, U):     for all j: V[j] = max(V[j], U[j]); V[i] = V[i] + 1
```

Comparing two vectors recovers happens-before exactly, in both directions:

- `V(A) < V(B)` iff `V(A)[j] <= V(B)[j]` for all `j` and `V(A) != V(B)` ⇒ **`A → B`**.
- Neither `V(A) < V(B)` nor `V(B) < V(A)` (nor equal) ⇒ **`A ‖ B`** (concurrent conflict).

### Worked example: what each clock sees

Three processes exchange two messages. `a2` sends to B, which receives it as `b1`; `b2` sends to C, which receives it as `c2`.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A
    participant B
    participant C
    Note over A: a1: L=1, V=[1,0,0]
    Note over C: c1: L=1, V=[0,0,1]
    Note over A: a2 send: L=2, V=[2,0,0]
    A->>B: message
    Note over B: b1 receive: L=3, V=[2,1,0]
    Note over A: a3: L=3, V=[3,0,0]
    Note over B: b2 send: L=4, V=[2,2,0]
    B->>C: message
    Note over C: c2 receive: L=5, V=[2,2,2]
```

| Pair | Lamport says | Vector clocks say | Truth |
| :--- | :--- | :--- | :--- |
| `a2`, `c2` | `2 < 5` | `[2,0,0] < [2,2,2]` | `a2 → c2`, through B |
| `a3`, `b2` | `3 < 4` | Neither dominates | Concurrent |
| `c1`, `a2` | `1 < 2` | Neither dominates | Concurrent |

Lamport numbers never contradict causality, but they cannot tell you which of these orderings is real.

### Keeping vector clocks small

Vector clocks are cheap while the actors are a handful of storage replicas. Give every client a slot and they are not: at `10,000` active writers and `4` bytes per counter, each timestamp is `40 KB` before identifiers, often larger than the value it describes. At `1,000` events a minute that is `40 MB` of metadata a minute.

Mitigations, and one cautionary tale:

- **Dynamo's resurrected cart:** [Amazon Dynamo (SOSP 2007)](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf) used vector clocks on replica nodes to keep conflicting writes as siblings; union-merging concurrent carts could resurrect deleted items. [Amazon DynamoDB (USENIX ATC 2022)](https://www.amazon.science/publications/amazon-dynamodb-a-scalable-predictably-performant-and-fully-managed-nosql-database-service), a separate later service despite the name, uses a Multi-Paxos leader per partition and has no vector-clock sibling resolution.
- **Version vectors:** track only writes, not internal local steps.
- **Dotted Version Vectors (DVV):** [Preguiça et al. (2010)](https://arxiv.org/abs/1011.5808), used in [Riak](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context.1.html), pair each sibling with a `(replica, counter)` dot so server-side actors stay bounded even under many clients.
- **Interval Tree Clocks (ITC):** [Almeida et al. (2008)](https://doi.org/10.1007/978-3-540-92221-6_18) allow dynamic fork/join IDs so size tracks active concurrency rather than total lifetime participants.

## Hybrid Logical Clocks (HLC) and TrueTime

### HLC algorithm (Kulkarni et al., 2014)

[Hybrid Logical Clocks (Kulkarni et al., 2014)](https://cse.buffalo.edu/tech-reports/2014-04.pdf) pack a monotonic physical estimate `l` and a logical counter `c` into `O(1)` space—the paper fits both into 64 bits, while CockroachDB uses **64 bits wall time + 32 bits logical** (`96` bits total):

```text
on local event or send:
  l_old = l
  l = max(l_old, pt.now())
  c = (l == l_old) ? c + 1 : 0
  return (l, c)

on receive(l_m, c_m):
  l_old = l
  l = max(l_old, l_m, pt.now())
  if      (l == l_old && l == l_m) c = max(c, c_m) + 1
  else if (l == l_old)             c = c + 1
  else if (l == l_m)               c = c_m + 1
  else                             c = 0
  return (l, c)
```

Guaranteed properties:

1. **Monotonic:** `(l, c)` strictly increases even when `pt.now()` jumps backward.
2. **Bounded drift:** `l − pt.now() <= ε`, where `ε` is the maximum cluster clock skew.
3. **Causal soundness:** `A → B` ⇒ `HLC(A) < HLC(B)` lexicographically.
4. **Constant size:** two integers regardless of cluster size.

**What HLC gives up:** concurrency detection. As with Lamport clocks, two concurrent events are still totally ordered by `(l, c)`, and within the cluster skew window `ε` that order need not match real time.

**Production example — CockroachDB:** per [CockroachDB's clock management guide](https://www.cockroachlabs.com/blog/clock-management-cockroachdb/) and [transaction layer docs](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer), every transaction uses an HLC timestamp with:

- **Default `max-offset`:** **`500 ms`**.
- **Self-shutdown safety valve:** if a node observes drift exceeding **`80%` of `max-offset` (`400 ms` default)** relative to half of its peer nodes, it shuts itself down rather than risking silent anomaly corruption.
- **Read uncertainty interval:** a read at `ts` that encounters a value in `(ts, ts + max_offset]` bumps its timestamp and restarts the transaction instead of assuming ordering.
- **Persistence (optional):** `server.clock.persist_upper_bound_interval` (off by default) persists a wall-time upper bound so restarts cannot regress timestamps.
- **Trade-off vs Spanner:** [serializability on commodity NTP hardware](https://www.cockroachlabs.com/blog/living-without-atomic-clocks/) in exchange for uncertainty-interval restarts.

### Google Spanner TrueTime and commit-wait

[Corbett et al. (OSDI 2012)](https://www.usenix.org/system/files/conference/osdi12/osdi12-final-16.pdf) invert the usual clock contract: `TT.now()` returns an **interval `[earliest, latest]`** guaranteed to contain true UTC time, with half-width `ε`.

- Each datacenter runs redundant **time masters** backed by GPS receivers and atomic clocks (different failure domains).
- Per-host slave daemons poll masters (typically every `30 s`), growing `ε` at an assumed worst-case drift of **`200 µs/s`** between polls.
- Reported `ε` sawtooths between **`1 ms` and `7 ms`** (`~4 ms` typical in the 2012 paper).

**Commit-wait for [external consistency](https://research.google.com/pubs/archive/45855.pdf)** (if `T1` commits before `T2` starts in real time, `T2` gets the higher timestamp):

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Cl as Client
    participant Co as Coordinator
    participant TT as TrueTime
    Cl->>Co: Commit T1
    Co->>TT: TT.now()
    TT-->>Co: interval, earliest to latest
    Note over Co: s = latest
    Note over Co: Wait until earliest is past s
    Co-->>Cl: Committed at s, locks released
```

1. Coordinator assigns transaction `T1` commit timestamp `s = TT.now().latest`.
2. Coordinator **blocks until `TT.after(s)` is true** (i.e., `s < TT.now().earliest`), waiting roughly **`2ε`** (single-digit ms typical; up to `~14 ms` at peak `ε`).
3. Only then does `T1` acknowledge the client and release locks.

Any transaction `T2` starting anywhere globally after `T1` is acknowledged is guaranteed `s(T2) > s(T1)` with zero `T1 ↔ T2` coordination, allowing lock-free snapshot reads from any replica. The bill is write-path commit-wait latency plus specialized time hardware (or cloud-provided equivalents like EC2 PHC + `ClockBound`).

## Broadcast ordering hierarchy

When nodes must deliver the same stream of messages, pick the weakest broadcast guarantee the domain tolerates:

| Primitive | Guarantee | Typical mechanism | Fit |
| :--- | :--- | :--- | :--- |
| **FIFO broadcast** | Same sender `m1 → m2` delivered in order | Per-sender sequence number | Single-writer CDC, log shipping, per-partition streams |
| **Causal broadcast** | `send(m1) → send(m2)` delivered in order; concurrent msgs unordered | Vector clock attached to messages + hold-back queue | Chat replies, comment threads, social feeds |
| **Total order broadcast** | All correct nodes deliver all messages in identical order | Consensus (Paxos / Raft) or sequencer | Replicated state machines, ledgers, lock services |

Total order broadcast is equivalent to consensus (Chandra and Toueg, 1996), so it has the same limits: there is no cheaper shortcut, and in a fully asynchronous network no deterministic protocol can guarantee termination if even one process may crash (the FLP result).

## Fencing tokens and lease-expiry hazards

Distributed locks implemented with wall-clock lease TTLs (e.g., Redis `SET ... EX 10`) fail **even with perfectly synchronized clocks**. As [Martin Kleppmann (2016)](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html) demonstrates:

1. Client 1 acquires lease with `TTL = 10 s`.
2. Client 1 hits a **15-second stop-the-world GC pause** (or OS preemption / VM live-migration stall).
3. At `t = 10 s`, the lease expires. Client 2 acquires the lease and writes `state = B`.
4. At `t = 15 s`, Client 1 wakes up still believing it holds the lease (checking the time first only narrows the window, since a pause can land between the check and the write) and **overwrites `state = A`**.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C1 as Client 1
    participant L as Lock service
    participant C2 as Client 2
    participant DB as Storage
    L->>C1: Lease, token 33
    Note over C1: 15 s pause
    L->>C2: Lease expired, new lease, token 34
    C2->>DB: Write with token 34, accepted
    C1->>DB: Write with token 33, rejected
```

**Fix — monotonic fencing tokens verified at the storage layer:**

```sql
-- Lock service hands out a strictly increasing integer token per lease grant:
-- Client 1 received token = 33; Client 2 received token = 34.
UPDATE inventory_locks
SET value = $1, fencing_token = $2
WHERE sku_id = $3 AND fencing_token <= $2;  -- <= lets the current holder write more than once
-- Client 1's late write (token = 33) updates 0 rows and is rejected safely.
```

A lease without a storage-checked fencing token is an **efficiency hint** (reduces duplicate work), never a **safety guarantee** (cannot prevent split-brain writes).

## Time-sortable IDs: UUIDv7 (RFC 9562) vs Snowflake vs sequences

Every distributed primary-key format makes an implicit clock bet:

| Scheme | Bits & layout | Sortable in B-tree? | Clock dependency | Coordination | Storage / format |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DB `BIGSERIAL` / sequence** | 64-bit integer | **Yes** (monotonic in allocation order, not commit order) | None | Single sequence owner (DB) | 8 B (`bigint`) |
| **UUIDv1** | 60b ts + 14b clock seq + 48b node/MAC | Poor (low bits first) | Wall clock | MAC / node ID (privacy leak) | 16 B (`uuid`) |
| **UUIDv4** | 122b random + 6b ver/var | **No** (random page splits) | None | None | 16 B (`uuid`) |
| **UUIDv7** ([RFC 9562 §5.7](https://www.rfc-editor.org/rfc/rfc9562.html), May 2024) | `48b unix_ts_ms` + `4b ver (0111)` + `12b rand_a` + `2b var (10)` + `62b rand_b` | **Yes** (big-endian ts prefix) | Wall clock (`ms`) | None | 16 B (`uuid`) |
| **Snowflake** ([Twitter spec](https://github.com/twitter-archive/snowflake)) | `1b sign (0)` + `41b ts` + `10b machine` + `12b seq` (4,096 IDs/ms/node) | **Yes** (K-sortable) | Wall clock (`ms`, **no rollback**) | 1,024 worker IDs | 8 B (`bigint`) |
| **Discord Snowflake** ([docs](https://discord.com/developers/docs/reference)) | `42b ts` (epoch `1420070400000`) + `5b worker` + `5b process` + `12b seq` | **Yes** (K-sortable) | Wall clock (`ms`, **no rollback**) | Worker + process IDs | 8 B (`bigint`) |
| **ULID** ([spec](https://github.com/ulid/spec)) | `48b ts_ms` + `80b random` (Crockford base32 text) | **Yes** (lexicographic) | Wall clock (`ms`) | None | 16 B binary / 26 char text |

**Monotonicity within a millisecond (RFC 9562 §6.2):** when generating multiple IDs within one millisecond, implementations use **Method 1** (fixed-length dedicated counter, in `rand_a`), **Method 2** (monotonic random: a randomly seeded counter in `rand_b`, incremented per ID), or **Method 3** (sub-millisecond clock precision in `rand_a`). [PostgreSQL 18+](https://www.postgresql.org/docs/18/functions-uuid.html) exposes native `uuidv7()` generation alongside `uuidv4()`.

**Rollback hazard for Snowflake-style IDs:** NTP steps, VM live-migration, and manual `hwclock` resets move `CLOCK_REALTIME` backward. Production generators must compare against `last_issued_ms` and either **spin-wait** for short rollbacks (say `<= 5 ms`), increment a reserved **sequence/logical fallback**, or **fail fast** rather than emitting duplicate primary keys.

**Decision shortcut:**

- Single-primary SQL table with no external pre-allocation needed → **`BIGSERIAL` / sequence** or **UUIDv7**.
- Public, uncoordinated, time-sortable entity IDs (orders, events) → **UUIDv7 (RFC 9562)**.
- Compact 64-bit timeline pagination key at extreme throughput (e.g., chat messages) → **Snowflake variant** with rollback guard.
- Opaque public identifier that must not leak creation time → **UUIDv4**. For bearer tokens and other secrets, use a dedicated CSPRNG token instead: RFC 9562 says UUIDs must not be used as security capabilities.

## Worked example: choosing for an online shop

Northloom is a fictional shop used to size the trade-offs, with assumed peaks of `1,000` orders and `3,000` inventory events a minute. Even the storage cost of the ID choice is small: `200` orders a minute on average is `105M` rows a year, or `1.68 GB` of raw `16`-byte keys.

| Workload | Chosen primitive | Rejected alternative | What would change the call |
| :--- | :--- | :--- | :--- |
| **Order & inventory state transitions** | Single-primary Postgres `BIGINT version` + monotonic `state` guards (`pending → reserved → paid → shipped`) | Wall-clock `updated_at` LWW or vector clocks | Active-active multi-region writes requiring offline/conflict merges → move to HLC + region-home routing or DVV/CRDTs |
| **Order / event primary keys** | **UUIDv7 (RFC 9562)** (16 B, B-tree friendly, zero worker-ID registry) | Random UUIDv4 (index fragmentation) or Snowflake (worker-ID ops overhead at `1,000 / min`) | Extreme write throughput needing 8 B `bigint` index width or tight memory footprint → Snowflake with rollback guard |
| **Background reservation expiry & workers** | `CLOCK_MONOTONIC` local timeouts + Postgres **fencing token** (`fencing_token` checked on `UPDATE`) | Redis TTL lease without fencing token | Single-node in-process queue only (still keep monotonic timeout) |

Ordering events inside one PostgreSQL primary needs **no** atomic clocks and **no** vector clocks. Add HLC, bounded uncertainty (`ClockBound` / TrueTime), or causal vectors only when writes genuinely cross independent authorities.

## Running it in production

### Failure modes and mitigations

| Failure mode | Mechanism | Concrete mitigation |
| :--- | :--- | :--- |
| **LWW silent data loss** | Skewed wall clocks stamp a causally-later write earlier; replica overwrites newer state | Replace wall-clock LWW with monotonic `version` / state guards, HLC, or vector/DVV sibling detection |
| **Leap-second negative delta outage** | Clock steps backward on `23:59:60`; code computing `end - start` panics ([Cloudflare 2017 RRDNS outage](https://blog.cloudflare.com/how-and-why-the-leap-second-affected-cloudflare-dns/): negative delta passed to Go `rand.Int63n()`) | Use `CLOCK_MONOTONIC` / runtime monotonic APIs for every duration; smear uniformly or stay unsmeared uniformly |
| **`Date.now()` timeout & retry bugs** | NTP step forward fires all timeouts at once; step backward hangs backoff loops indefinitely | Replace wall-clock deadline checks with monotonic clock APIs |
| **Clock jump breaks TLS, JWT, and signed APIs** | X.509 `NotBefore`/`NotAfter`, JWT `nbf`/`exp`, and [AWS SigV4 request signing](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/set-time.html) reject requests when host UTC drifts | Sync hosts via `chrony` to a consistent source (e.g., AWS `169.254.169.123`); alert on offset well before token tolerance |
| **GC-pause stale lease holder** | Pause exceeds lease TTL; woken process still writes over new leader's state | Enforce a monotonic **fencing token** check (`WHERE token <= $new`) in the target store |
| **Snowflake duplicate ID on rollback** | Backward wall-clock jump replays an already-issued `(timestamp, machine, seq)` tuple | Detect `now < last_ms`; spin-wait short jumps or switch to monotonic fallback; prefer UUIDv7 when 16 B fits |
| **Vector-clock metadata explosion** | Adding client IDs as vector slots scales timestamps `O(clients)` | Bound actors to replicas (typically `<= 10`), use DVV/ITC, or downgrade to HLC |
| **Asymmetric NTP skew** | Forward/reverse routing asymmetry fools `θ` estimate persistently | Prefer local AZ time sources (`169.254.169.123` / PHC) and bound uncertainty explicitly |

### Rolling out the fixes

1. **Find wall-clock duration math** (`Date.now()`, `System.currentTimeMillis()`, `CLOCK_REALTIME`) in timeouts, circuit breakers and retry loops, and move it to monotonic APIs. It is the cheapest fix on this list.
2. **Standardize time sync** on one source per fleet (on AWS, `169.254.169.123`, plus PHC and `ClockBound` only where microsecond bounds matter). Never mix smeared and unsmeared sources.
3. **Add ordering invariants:** `version` guards on mutations, fencing tokens on lease-protected writes, UUIDv7 for new entities while old UUIDv4 keys stay valid.
4. **Prove it:** pause a worker past its lease with `SIGSTOP` and confirm its write is rejected.
5. **Roll back carefully:** the ID generator can revert behind a flag if a downstream parser rejects version 7. Fencing checks should never be switched off during an incident.

### What to watch

Starting thresholds; tune them to your fleet.

| Signal | Alert threshold | First action |
| :--- | :--- | :--- |
| Host clock offset (`chronyc tracking` `System time` / `Root delay`) | `> 50 ms` warn · `> 200 ms` page (NTP hosts) | Verify active source (`*`), check asymmetric route or unreachable stratum, check smeared vs unsmeared mismatch |
| EC2 PHC error bound (`phc_error_bound` + chrony terms) | `> 100 µs` warn (PHC hosts) | Confirm ENA driver `>= 2.10.0`, inspect `/dev/ptp0` health, fail traffic off degraded host |
| HLC / CockroachDB cluster skew (`max_offset` headroom) | `> 50%` of `max_offset` (`250 ms`) warn | Investigate NTP daemon freeze before node reaches `80%` (`400 ms`) auto-shutdown |
| `fencing_token_rejected_total` | `> 0` sustained or spike `> 5 / min` | Inspect worker GC pause durations, CPU throttling, and lease TTL sizing |
| `api_clock_skew_reject_total` (JWT `nbf` / SigV4) | `> 1 / min` per service | Check client/container host clock drift and token leeway configuration |
| `id_clock_rollback_events_total` (Snowflake generators) | `> 0` (warn) · spin-wait timeout (page) | Inspect VM host migration or NTP step event; verify fallback counter active |

## References

### Foundational papers

- L. Lamport, ["Time, Clocks, and the Ordering of Events in a Distributed System"](https://lamport.azurewebsites.net/pubs/time-clocks.pdf), *Communications of the ACM* 21(7):558–565, 1978.
- C. J. Fidge, "Timestamps in Message-Passing Systems That Preserve the Partial Ordering," *Proc. 11th Australian Computer Science Conference*, pp. 56–66, 1988 (print/archival citation; no stable unauthenticated university PDF verified).
- F. Mattern, ["Virtual Time and Global States of Distributed Systems"](https://www.vs.inf.ethz.ch/publ/papers/VirtTimeGlobStates.pdf), *Proc. International Workshop on Parallel and Distributed Algorithms*, 1989.
- S. S. Kulkarni, M. Demirbas, D. Madeppa, B. Avva, M. Leone, ["Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases"](https://cse.buffalo.edu/tech-reports/2014-04.pdf), University at Buffalo Tech Report 2014-04, 2014.
- T. D. Chandra, S. Toueg, "Unreliable Failure Detectors for Reliable Distributed Systems," *Journal of the ACM* 43(2):225–267, 1996 (print/archival citation; total order broadcast equivalence to consensus).
- P. S. Almeida, C. Baquero, V. Fonte, ["Interval Tree Clocks"](https://doi.org/10.1007/978-3-540-92221-6_18), *OPODIS*, 2008.
- N. Preguiça, C. Baquero, P. S. Almeida, V. Fonte, R. Gonçalves, ["Dotted Version Vectors: Logical Clocks for Optimistic Replication"](https://arxiv.org/abs/1011.5808), arXiv:1011.5808, 2010.

### Production systems & leases

- J. C. Corbett et al., ["Spanner: Google's Globally-Distributed Database"](https://www.usenix.org/system/files/conference/osdi12/osdi12-final-16.pdf), *OSDI*, 2012.
- E. Brewer, ["Spanner, TrueTime & The CAP Theorem"](https://research.google.com/pubs/archive/45855.pdf), Google, 2017.
- G. DeCandia et al., ["Dynamo: Amazon's Highly Available Key-value Store"](https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf), *SOSP*, 2007.
- M. Elhemali et al., ["Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service"](https://www.amazon.science/publications/amazon-dynamodb-a-scalable-predictably-performant-and-fully-managed-nosql-database-service), *USENIX ATC*, 2022.
- Cockroach Labs, ["Clock Management in CockroachDB"](https://www.cockroachlabs.com/blog/clock-management-cockroachdb/), ["Living Without Atomic Clocks"](https://www.cockroachlabs.com/blog/living-without-atomic-clocks/), and [Transaction Layer Architecture](https://www.cockroachlabs.com/docs/stable/architecture/transaction-layer).
- M. Kleppmann, ["How to do distributed locking"](https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html), 2016.
- Riak Docs, ["Causal Context / Dotted Version Vectors"](https://docs.riak.com/riak/kv/latest/learn/concepts/causal-context.1.html).

### Standards, OS docs & cloud time services

- D. Mills et al., [RFC 5905 — Network Time Protocol Version 4](https://datatracker.ietf.org/doc/html/rfc5905), June 2010 (`PHI = 15 ppm`, `MAXFREQ = 500 ppm`, `STEPT = 0.128 s`, `PANICT = 1000 s`).
- K. Davis, B. Peabody, P. Schulz, [RFC 9562 — Universally Unique IDentifiers (UUIDs)](https://www.rfc-editor.org/rfc/rfc9562.html), May 2024 (UUIDv7 §5.7, monotonicity methods §6.2).
- IEEE, [IEEE 1588-2019 — Precision Time Protocol (PTP)](https://standards.ieee.org/ieee/1588/6825/).
- BIPM, [27th CGPM (2022) Resolution 4 — On the use and future development of UTC](https://www.bipm.org/en/cgpm-2022/resolution-4) (leap-second tolerance update in or before 2035) and [28th CGPM (2026) Resolution 5 — On the technical actions needed to ensure the continuity of UTC](https://www.bipm.org/en/cgpm-2026/resolution-5) (3,600 s tolerance from 20 May 2027).
- Linux man-pages, [`clock_gettime(2)`](https://man7.org/linux/man-pages/man2/clock_gettime.2.html) & POSIX [`clock_gettime`](https://pubs.opengroup.org/onlinepubs/9699919799/functions/clock_gettime.html).
- AWS, [Precision clock and time synchronization on EC2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/set-time.html), [Set the time reference on EC2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configure-ec2-ntp.html), [It's About Time: Microsecond-Accurate Clocks on Amazon EC2](https://aws.amazon.com/blogs/compute/its-about-time-microsecond-accurate-clocks-on-amazon-ec2-instances/) (Nov 2023), and [`aws/clock-bound`](https://github.com/aws/clock-bound).
- Google Developers, [Leap Smear](https://developers.google.com/time/smear) (24-hour linear noon-to-noon smear, ~11.6 ppm).
- Cloudflare, ["How and why the leap second affected Cloudflare DNS"](https://blog.cloudflare.com/how-and-why-the-leap-second-affected-cloudflare-dns/), 2017.
- PostgreSQL 18 Docs, [UUID Functions (`uuidv7()`)](https://www.postgresql.org/docs/18/functions-uuid.html).
- Twitter Engineering Archive, [`twitter-archive/snowflake`](https://github.com/twitter-archive/snowflake).
- Discord Developer Docs, [Snowflakes](https://discord.com/developers/docs/reference).
- ULID, [Specification](https://github.com/ulid/spec).
- Chrony, [Frequently Asked Questions](https://chrony-project.org/faq.html).
