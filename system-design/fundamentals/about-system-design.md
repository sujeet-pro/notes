---
title: About System Design
description: "Six terms that recur in system design (robustness, scalability, availability, performance, extensibility and resiliency): what each means, how to measure it and how they differ."
date: 2023-11-29
lastVerified: 2027-01-02
tags: ["system-design", fundamentals]
---

# About System Design

System design is choosing components, data flows and trade-offs so that a system does its job and keeps doing it as load, failures and requirements change. The functional part ("users can upload a photo") is usually the easy half to state. The rest is a set of qualities that people name loosely and often mix up.

## Common terminology

| Term          | The question it answers                                     | Typical measure                          |
| ------------- | ----------------------------------------------------------- | ---------------------------------------- |
| Robustness    | Does it keep working when conditions are bad?               | Behaviour under invalid input and stress |
| Scalability   | Can it take more load by adding resources?                  | Throughput per added unit of capacity    |
| Availability  | Is it there when someone asks?                              | Share of successful requests, or uptime  |
| Performance   | How fast and how much, at a given load?                     | Latency percentiles, throughput          |
| Extensibility | Can it gain features without being rewritten?               | Effort and blast radius of a change      |
| Resiliency    | How well does it get back to normal after a disruption?     | Time to detect and recover               |

### Robustness

The ability to keep operating during a crisis: bad input, traffic spikes, a slow dependency, a full disk. A robust system also fails gracefully once conditions go past what it was built for. NIST's glossary puts [both halves in its definition](https://csrc.nist.gov/glossary/term/robustness).

Usual techniques are input validation, timeouts, bounded queues, rate limiting, load shedding and degraded modes (serve cached or partial results instead of an error).

A classic networking rule, "be conservative in what you send, and liberal in what you accept", was long treated as the recipe for robustness. [RFC 9413](https://www.rfc-editor.org/rfc/rfc9413.html) argues that applying it too broadly lets bugs become part of a protocol. Being tolerant of failure is not the same as accepting anything.

### Scalability

The ability to handle a growing workload, in requests, data or both, by adding resources without performance falling apart.

- **Vertical scaling** uses a bigger machine. Simple, but it has a ceiling and leaves a single point of failure.
- **Horizontal scaling** adds machines. It usually needs load balancing, stateless services and some way to partition data.

Scaling is rarely linear. Anything shared (a lock, a primary database, a coordinator) eventually becomes the limit, and a hot key can overload one partition while the others idle.

### Availability

The proportion of time, or of requests, for which the system does what it should. Counting requests is often [more useful than counting uptime](https://sre.google/sre-book/embracing-risk/) for a distributed service, which is rarely entirely up or entirely down.

Composition matters more than any single number. Assuming components fail independently:

```text
in series    (all must work):   A = A1 × A2            0.999 × 0.999 = 0.998
in parallel  (one must work):   A = 1 - (1-A1)(1-A2)   1 - 0.01 × 0.01 = 0.9999
```

A chain of dependencies is weaker than its weakest link, and redundancy helps only as far as failures really are independent. Two replicas that share a bad configuration push fail together.

### Performance

How quickly the system responds (latency) and how much work it completes (throughput). The two are linked: as utilisation approaches capacity, queues grow and latency climbs sharply. Little's law ties them together: average requests in flight = arrival rate × average time in the system.

Report latency as percentiles (p50, p95, p99), because an average hides the slow requests. Fan-out makes the tail worse: if 1 in 100 calls to a server is slow and a request must wait for 100 servers, about 63% of requests are slow (1 − 0.99¹⁰⁰). [The Tail at Scale](https://research.google/pubs/the-tail-at-scale/) covers the problem and its mitigations, such as hedged requests.

### Extensibility

The ability to add behaviour with little change to existing code. It comes from stable interfaces: plugin points, events, versioned APIs, schemas that tolerate new fields.

It is not free. Each extension point is a promise to keep, and one built for a need that never arrives is just indirection.

### Resiliency

The ability to return to normal operation, within an acceptable time, after a disruption. NIST's [definition of resilience](https://csrc.nist.gov/glossary/term/resilience) also includes preparing for and adapting to changing conditions.

Measure time to detect and time to recover, and decide in advance how much recovery time (RTO) and data loss (RPO) is acceptable. Techniques include health checks, automatic failover, retries with backoff and jitter, circuit breakers, tested backups and rehearsed failure drills. A recovery path that has never been exercised is a hope, not a plan.

## Telling them apart

- **Robustness and resiliency**: robustness is about staying up while the problem is happening; resiliency is about getting back afterwards.
- **Availability and reliability**: a system can be available (it answers) and unreliable (the answers are wrong).
- **Performance and scalability**: a fast system may not scale, and a scalable one may be slow for every single user.

## Trade-offs

These qualities compete. Replication raises availability and brings consistency questions. Caching improves latency and adds staleness and a new failure mode when the cache goes cold. Retries help recovery and can multiply load on a struggling dependency. Design work is mostly deciding which of these you can give up, and saying so.

## Related notes

- [Non-Functional System Characteristics](./non-functional-system-characteristics.md): availability "nines", reliability metrics, latency and throughput.
- [Software Quality Attributes](./software-quality-attributes.md): manageability, modularity, testability and more.
