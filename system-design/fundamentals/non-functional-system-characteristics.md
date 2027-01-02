---
title: "Non-Functional System Characteristics"
description: "Availability, reliability, scalability, maintainability, fault tolerance, latency and throughput: what each one means, how to compute it and where the usual intuitions fail."
date: 2022-06-13
lastVerified: 2027-01-02
tags: ["system-design", "fundamentals"]
---

# Non-Functional System Characteristics

These are the properties that decide whether a system that works in a demo also works on a bad day. Each has a definition, a way to measure it and a few traps. For the wider vocabulary of quality attributes and how to turn them into testable requirements, see [Software Quality Attributes](./software-quality-attributes.md).

## Availability

**Availability** is the fraction of time a service is reachable and behaving normally. A server with 99% availability is operational 99% of the time.

**High availability (HA)** means designing to stay up far more than a single server would, commonly targeting `99.9%` to `99.999%` (three to five nines). There is no single threshold.

### The nines

| Availability | Downtime per year | Downtime per 30 days | Downtime per week |
| :--- | :--- | :--- | :--- |
| 90% (1 nine) | 36.5 days | 72 hours | 16.8 hours |
| 99% (2 nines) | 3.65 days | 7.2 hours | 1.68 hours |
| 99.5% | 1.83 days | 3.6 hours | 50.4 minutes |
| 99.9% (3 nines) | 8.76 hours | 43.2 minutes | 10.1 minutes |
| 99.99% (4 nines) | 52.6 minutes | 4.32 minutes | 1.01 minutes |
| 99.999% (5 nines) | 5.26 minutes | 25.9 seconds | 6.05 seconds |
| 99.9999% (6 nines) | 31.5 seconds | 2.59 seconds | 0.605 seconds |

Each extra nine cuts the allowed downtime by ten. Somewhere around four nines, a human cannot be paged, wake up and fix anything inside the budget, so recovery has to be automatic.

Time-based availability treats a 3 a.m. outage like a peak-hour one. For request-serving systems, the ratio of successful requests to all requests is often a better measure.

### Composing availability

Availability of a whole system follows from its parts, assuming they fail independently ([AWS Well-Architected](https://docs.aws.amazon.com/wellarchitected/latest/reliability-pillar/availability.html) walks through the same arithmetic).

- **In series** (every part is required), multiply: $A = A_1 \times A_2 \times \dots \times A_n$. Three 99.99% components in a chain give about 99.97%.
- **In parallel** (any one of $n$ copies is enough): $A = 1 - (1 - a)^n$. Two 99.9% copies give 99.9999%.

```mermaid
flowchart LR
    subgraph Series["In series: all must work"]
        direction LR
        A1["API 99.99%"] --> A2["Auth 99.99%"] --> A3["DB 99.99%"]
    end
    subgraph Parallel["In parallel: one is enough"]
        direction LR
        LB["Router"] --> B1["Copy 1: 99.9%"]
        LB --> B2["Copy 2: 99.9%"]
    end
```

The independence assumption is the weak part. Two replicas in one rack, running the same bad deploy or reading the same expired certificate, fail together. The router and the failover logic are also components in series with everything else.

### Redundancy

- **Active redundancy:** every copy serves requests. If one fails, traffic moves to the healthy ones. Recovery is fast, but the survivors need spare capacity to absorb the load.
- **Passive redundancy:** one copy serves and a standby takes over when it fails, for example through leader election in a primary-replica setup. It is simpler for stateful systems, but failover takes time, and a standby that is never exercised may not work.

### SLIs, SLOs and SLAs

- **Service level indicator (SLI):** a measurement, such as the share of requests answered successfully within 300 ms.
- **Service level objective (SLO):** the target for an indicator over a window, such as 99.9% over 30 days.
- **Service level agreement (SLA):** a promise to a customer with consequences when it is broken. It usually contains one or more objectives, set looser than the internal ones.

What is left over is the **error budget**: a 99.9% SLO allows 0.1% of requests to fail. Google's SRE book describes [using that budget](https://sre.google/sre-book/embracing-risk/) to decide when to ship features and when to stop and fix reliability. [Service Level Objectives](https://sre.google/sre-book/service-level-objectives/) covers how to pick indicators.

## Reliability

**Reliability** $R(t)$ is the probability that a system performs its intended function without failure for a period $t$ under stated conditions. Availability asks "is it up now?"; reliability asks "how long until it breaks?".

```text
MTBF = (total elapsed time - total downtime) / number of failures
MTTR = total repair time / number of repairs
```

**MTBF** is mean time between failures and **MTTR** is mean time to repair. (For parts that are replaced rather than repaired, the term is MTTF, mean time to failure.) The aim is a high MTBF and a low MTTR.

If failures arrive at a constant rate, $R(t) = e^{-t / \text{MTBF}}$. One consequence surprises people: at $t = \text{MTBF}$, the chance of having had no failure is only about 37%. MTBF is not a guaranteed lifetime.

A system can be available but unreliable (it restarts every hour and is back in two seconds: about 99.94% available) or reliable but not very available (it fails once a year and takes three days to repair).

**Durability** is a separate property: the probability that stored data is not lost. A storage service can be unreachable for an hour without losing a byte, and can be fully reachable after silently losing some.

## Scalability

**Scalability** is the ability to handle more work by adding resources, without performance falling apart.

Two kinds of workload grow differently:

- **Request workload:** how many requests the system serves.
- **Data workload:** how much data it stores.

And there are three dimensions to scale along:

- **Size:** more users and resources.
- **Administrative:** more organisations or teams sharing one system without getting in each other's way.
- **Geographical:** users in more regions with acceptable performance.

### Why doubling the hardware does not double throughput

**Amdahl's law** says that if a fraction $p$ of the work can run in parallel, the speed-up on $n$ processors is at most \$1 / ((1 - p) + p/n)$. With 5% serial work, no number of machines gets past 20×.

Neil Gunther's [Universal Scalability Law](https://en.wikipedia.org/wiki/Neil_J._Gunther#Universal_Scalability_Law) adds a second penalty, the cost of nodes keeping each other consistent:

$$
C(n) = \frac{n}{1 + \alpha (n - 1) + \beta n (n - 1)}
$$

$\alpha$ is contention (queueing for a shared lock or database) and $\beta$ is coherency (cross-talk between nodes). With any $\beta > 0$, throughput eventually goes **down** as you add nodes. In practice: remove shared state first, then add machines.

## Maintainability

How cheaply the system can be kept running and changed. Martin Kleppmann's [*Designing Data-Intensive Applications*](https://dataintensive.net/) splits it into parts that are useful to assess separately:

- **Operability:** how easy it is to keep the system running normally and to restore it after a fault.
- **Simplicity:** how easy it is for a new engineer to understand. Accidental complexity is the part that did not need to exist.
- **Modifiability** (he calls it evolvability): how easily new and unforeseen requirements can be absorbed.

Maintainability and reliability are related, with a different variable of interest:

- Maintainability is about **time to repair** (MTTR).
- Reliability is about **time to failure** (MTBF).
- Steady-state availability depends on both: $\text{MTBF} / (\text{MTBF} + \text{MTTR})$.

Halving repair time buys about as much availability as doubling the time between failures, and is usually the cheaper of the two.

## Fault tolerance

**Fault tolerance** is the ability to keep working when some software or hardware component fails. A **fault** is a component misbehaving; a **failure** is the user noticing. The job is to stop the first from becoming the second.

| Fault type | What happens | Typical defence |
| :--- | :--- | :--- |
| Crash | A node stops | Redundancy, health checks, failover |
| Omission | Messages are lost | Retries with idempotency |
| Timing | Replies arrive too late | Timeouts, load shedding |
| Byzantine | A node sends wrong or conflicting data | Checksums, validation, voting |

The usual building blocks:

- **Replication:** copies of services and data. A failed node is swapped for a healthy one, and a failed data store is replaced by its replica.
- **Checkpointing:** periodically save computation state to stable storage at consistent points. After a failure, resume from the last checkpoint instead of from zero. Frequent checkpoints cost more during normal running and lose less on failure.
- **Isolation:** separate pools, cells or regions so one fault has a limited blast radius.
- **Graceful degradation:** drop optional features and keep the core working.

## Latency and throughput

**Latency** is how long one operation takes. **Throughput** is how many operations finish per unit of time, often in requests or queries per second (RPS, QPS).

- **Network latency:** the time for a round trip, client to server and back.
- **Disk latency:** the time to read or write storage.

A laggy video game is a latency (or packet loss) problem; a fatter pipe will not fix it.

### Percentiles, not averages

An average hides the slow requests, which are the ones people complain about. Track p50, p95 and p99 (the value 99% of requests beat). Tails grow with fan-out: if each backend is slow 1% of the time and a request must wait for 100 of them, about 63% of requests hit at least one slow one ($1 - 0.99^{100}$). Dean and Barroso's [*The Tail at Scale*](https://research.google/pubs/the-tail-at-scale/) covers techniques such as sending a hedged second request.

### Little's law and saturation

**Little's law**: $L = \lambda W$, the average number of requests in the system equals the arrival rate times the average time each spends in it. At 200 requests/s and 50 ms each, 10 requests are in flight. If latency rises to 500 ms at the same arrival rate, that becomes 100, which is how a slow dependency exhausts a thread or connection pool.

Latency also climbs steeply as a resource approaches full utilisation. In the simplest queueing model (M/M/1), response time is $S / (1 - \rho)$ for service time $S$ and utilisation $\rho$: at 50% busy it is $2S$, at 90% it is $10S$. Leave headroom.

### Example: saving user data

A requirement should name latency, throughput and load together. The numbers are illustrative:

| Metric | Requirement |
| :--- | :--- |
| Latency | p99 under 1 second |
| Throughput | At least 100 requests/s sustained |
| Load | Survives a burst of 500 concurrent requests without crashing |

Throughput is usually raised by scaling, preferably horizontally. Load spikes are absorbed with queues and auto scaling.

### Common component latencies

These are rounded figures from the widely copied ["latency numbers every programmer should know"](https://gist.github.com/jboner/2841832) list (circa 2012). Use them as orders of magnitude; current hardware is considerably faster.

| Operation | Latency |
| :--- | :--- |
| Read 1 MB sequentially from memory | 0.25 ms |
| Read 1 MB sequentially from SSD | 1 ms |
| Send 1 MB over a 1 Gbps link | 10 ms |
| Read 1 MB sequentially from a spinning disk | 20 ms |
| Intercontinental round trip | 150 ms |

### Distinctions worth keeping straight

- **Concurrent users vs load:** concurrent users include idle and think time; load is the requests that actually arrive.
- **Latency vs throughput:** you cannot infer one from the other. Batching often raises throughput and latency at the same time.
