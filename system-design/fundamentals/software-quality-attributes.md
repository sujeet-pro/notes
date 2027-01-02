---
title: Software Quality Attributes
description: "How non-functional requirements become quality attributes, testable scenarios and architecture decisions, with the ISO/IEC 25010 vocabulary and the usual trade-offs."
date: 2022-06-05
lastVerified: 2027-01-02
tags: ["system-design", fundamentals]
---
# Software Quality Attributes

Quality attributes are the technical capabilities a system needs in order to **fulfil its non-functional requirements**. Functional requirements say what the system does. Non-functional requirements say how well it must do it, and that "how well" decides most of the architecture.

This note is about naming those qualities, writing them so they can be tested, and choosing the tactics that deliver them. For the measurable runtime properties (availability nines, reliability, latency, throughput), see [Non-Functional System Characteristics](./non-functional-system-characteristics.md).

## From requirement to attribute

A non-functional requirement maps to one or more quality attributes, and the attributes drive the design.

> The system must work under heavy load, but should not waste money on unused resources.

That one sentence asks for two things: **scalability** (cope with the load) and **elasticity**, which is scalability that also goes back down (do not pay for idle machines). It rules out "buy one very large server" and points towards stateless instances behind a load balancer with auto scaling.

```mermaid
flowchart LR
    R["Requirement:<br/>heavy load, no idle spend"] --> A1["Scalability"]
    R --> A2["Elasticity and cost"]
    A1 --> D1["Stateless services<br/>behind a load balancer"]
    A2 --> D2["Auto scaling on<br/>a load signal"]
```

The mapping is rarely one to one, which is why it pays to write it down. "Fast", "secure" and "easy to change" are wishes until each has a named attribute and a number or a test.

## A shared vocabulary: ISO/IEC 25010

There is no single official list of "-ilities"; Wikipedia's [list of system quality attributes](https://en.wikipedia.org/wiki/List_of_system_quality_attributes) is long and overlapping. When a team needs a common set of words, ISO/IEC 25010 is the usual reference. Its 2023 revision defines [nine product quality characteristics](https://quality.arc42.org/standards/iso-25010):

| Characteristic | Question it answers | Sub-characteristics include |
| :--- | :--- | :--- |
| Functional suitability | Does it do what is needed, correctly? | completeness, correctness, appropriateness |
| Performance efficiency | How much does it do with its resources? | time behaviour, resource utilisation, capacity |
| Compatibility | Can it live and work with other systems? | co-existence, interoperability |
| Interaction capability | Can people use it well? | learnability, operability, user error protection, inclusivity |
| Reliability | Does it keep working? | faultlessness, availability, fault tolerance, recoverability |
| Security | Is data protected from the wrong people? | confidentiality, integrity, accountability, authenticity, resistance |
| Maintainability | Can it be changed safely? | modularity, reusability, analysability, modifiability, testability |
| Flexibility | Can it adapt to new environments and loads? | adaptability, scalability, installability, replaceability |
| Safety | Does it avoid causing harm? | fail safe, hazard warning, risk identification |

Treat it as a checklist for "what did we forget to ask?", not as a form to fill in. No system needs the top grade in all of them.

## Writing attributes so they can be tested

"The system must be highly available" cannot be reviewed or tested. A **quality attribute scenario**, as used in Bass, Clements and Kazman's [*Software Architecture in Practice*](https://www.sei.cmu.edu/library/software-architecture-in-practice-fourth-edition/), makes it concrete with six parts:

| Part | Meaning | Example |
| :--- | :--- | :--- |
| Source | Who or what causes it | A hardware fault |
| Stimulus | What happens | One application server dies |
| Artifact | What is affected | The checkout service |
| Environment | Under which conditions | At peak traffic |
| Response | What the system does | Traffic moves to the remaining servers |
| Response measure | How you know it worked | No failed orders; p99 latency under 800 ms within 30 s |

The numbers above are made up for illustration. The point is the last row: once it exists, you can load test it, kill a server and see.

To prioritise, the SEI's [Architecture Tradeoff Analysis Method](https://www.sei.cmu.edu/library/atam-method-for-architecture-evaluation/) arranges scenarios in a **utility tree** (quality, then refinement, then scenario) and ranks each by business importance and technical difficulty. The scenarios that score high on both are the ones the architecture has to be designed around. The [Quality Attribute Workshop](https://www.sei.cmu.edu/library/quality-attribute-workshops-qaws-third-edition/) is the lighter way to collect and rank them with stakeholders before an architecture exists.

## Common attributes and how to get them

### Scalability

Adding computing resources to handle more load, ideally without interrupting service.

- **Vertical scaling (scale up):** a more powerful server. More cores and memory in the same box.
- **Horizontal scaling (scale out):** more servers.

Vertical scaling is the simpler option and needs no code change, but:

- There is a ceiling on how much memory and how many cores one machine can take.
- The largest machines are disproportionately expensive.
- It does not improve availability. If that server goes down, everything is down.

Horizontal scaling removes the single-machine ceiling and gives redundancy, at a price:

- It needs a load balancer.
- The application should be **stateless**, because two requests from the same user may land on different servers. Session state moves to a shared store or into a signed token.

For stateless tiers, generally prefer horizontal scaling: add servers and register them with the load balancer. Cloud providers automate this as **auto scaling**, driven by the load the fleet is seeing. Databases are the exception worth remembering: scaling one up, adding replicas and caching usually comes long before sharding.

### Manageability

Knowing what is going on and being able to act on it. Servers report status to monitoring agents; metrics, logs and traces let you explain a problem; runbooks and safe deploy and rollback let you fix it.

A quick test of whether a system is manageable:

- If problems are reported by customers, it is not.
- If problems are reported by the system itself, it is.

### Modularity

The system is built from blocks that can be changed or replaced without affecting the whole. The test is a change, not a diagram: if swapping the payment provider touches 40 files in six services, the boxes on the whiteboard were decorative.

Tactics: narrow interfaces, hide implementation details behind them, and keep things that change together in the same module.

### Extensibility

Behaviour can be added without modifying existing code. The common pattern is a **plugin framework with dependency injection**: the core defines an interface, and new implementations are registered with it.

```ts
interface PaymentProvider {
  supports(method: string): boolean
  charge(amountCents: number): Promise<string>
}

class Checkout {
  constructor(private providers: PaymentProvider[]) {}

  pay(method: string, amountCents: number) {
    const provider = this.providers.find((p) => p.supports(method))
    if (!provider) throw new Error(`unsupported method: ${method}`)
    return provider.charge(amountCents)
  }
}
```

Extension points are not free: each one is an interface you must keep stable. Add them where variation has already shown up.

### Testability

How easy it is to find out whether the system is correct. Independent modules and functions, single responsibility and injected dependencies all help, because a test can set up one thing without booting everything.

| Type of testing | What it checks | Cost profile |
| :--- | :--- | :--- |
| Unit | One function or class in isolation | Fast and precise; misses wiring problems |
| Integration | Components together, such as code against a real database | Slower; catches contract and configuration errors |
| End to end (E2E) | A user journey through the deployed system | Slowest and most brittle; keep to critical paths |
| Manual and exploratory | What nobody thought to automate | Finds surprises; does not scale as a regression net |

## Attributes pull against each other

Improving one quality usually costs another. Make the choice on purpose.

| Push this | And you may pay in |
| :--- | :--- |
| Availability (replicas, multiple regions) | Cost, and consistency between copies |
| Performance (caching, denormalising) | Freshness and maintainability |
| Security (encryption, strict checks) | Latency and ease of use |
| Flexibility (plugins, abstraction layers) | Simplicity and debuggability |
| Scalability (splitting into services) | Operational effort and end-to-end testability |

## Keeping them honest

A quality that is not measured erodes one reasonable pull request at a time. Turn the important scenarios into automated checks in the delivery pipeline or in production: a latency budget in a load test, a rule that fails the build on a forbidden dependency between modules, a bundle size limit, a scheduled failover drill. [*Building Evolutionary Architectures*](https://www.thoughtworks.com/insights/books/building-evolutionary-architectures) calls these **fitness functions**.

## References

- [ISO/IEC 25010 product quality model](https://quality.arc42.org/standards/iso-25010) (arc42 summary)
- [List of system quality attributes](https://en.wikipedia.org/wiki/List_of_system_quality_attributes)
- Bass, Clements, Kazman: [*Software Architecture in Practice*](https://www.sei.cmu.edu/library/software-architecture-in-practice-fourth-edition/)
- SEI: [Quality Attribute Workshops, third edition](https://www.sei.cmu.edu/library/quality-attribute-workshops-qaws-third-edition/) and [ATAM](https://www.sei.cmu.edu/library/atam-method-for-architecture-evaluation/)
