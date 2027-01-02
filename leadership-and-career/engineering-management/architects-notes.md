---
title: "The Software Architect Role"
description: "What a software architect is responsible for: turning business goals into measurable quality attributes, making and recording the decisions that are expensive to reverse, and keeping the design true while teams build it."
date: 2022-06-03
lastVerified: 2027-01-02
tags: ["leadership-and-career", "engineering-management"]
---

# The Software Architect Role

A developer is usually asked how to build something. An architect is asked which things must be got right, because getting them wrong is expensive. This note covers that job: what counts as architecture, where the role sits, how to get from business goals to a design, how to record decisions, and how to avoid becoming the person who draws boxes nobody follows.

The examples are made up.

## What counts as architecture

There is no crisp definition, and the best attempt admits it. In [Who Needs an Architect?](https://martinfowler.com/ieeeSoftware/whoNeedsArchitect.pdf) Martin Fowler quotes Ralph Johnson:

> Architecture is about the important stuff. Whatever that is.

The same article suggests a practical test for "important": how hard is it to change later? Fowler goes further and argues that one of an architect's most important jobs is to *remove* architecture by finding ways to make decisions reversible.

| Usually architectural | Usually not |
| :--- | :--- |
| Which service owns customer data | The name of a class |
| Synchronous call or event between two teams | Which loop construct to use |
| The primary database and its partition key | A new index on one table |
| A public API contract | An internal helper's signature |

The line moves with context. A choice of date library is trivial in a web page and architectural in a billing system where every service must agree on time zones.

[ISO/IEC/IEEE 42010](http://www.iso-architecture.org/ieee-1471/), the standard for architecture descriptions, adds a useful distinction: a system *has* an architecture whether or not anyone wrote it down. The description is a separate thing, written for particular stakeholders with particular concerns.

## Where the role sits

Titles are not standardised. "Software architect", "solution architect" and "system architect" are used interchangeably in many companies and mean quite different things in others. Read the scope, not the title.

| Kind of role | Scope | Typical questions |
| :--- | :--- | :--- |
| Software or application architect | One system or product | Where are the boundaries? What must be consistent? |
| Solution architect | One business problem across several systems | What do we build, buy or reuse, and how does it fit together? |
| Infrastructure or platform architect | Compute, network, storage, delivery | Where does it run, and how does it survive failure? |
| Enterprise architect | The portfolio of systems in an organisation | Which capabilities do we invest in, consolidate or retire? |

Architecture can also be done without the title. Will Larson's [staff engineer archetypes](https://staffeng.com/guides/staff-archetypes/) include an Architect who is responsible for the direction and quality of a critical technical area, and notes that the role depends on staying close to the business and the code.

Compared with a senior developer, the difference is mostly altitude and time horizon. A developer optimises a solution. An architect checks that it is the right problem, that the solution fits its neighbours, and that it will still be workable after the next few changes in direction. Gregor Hohpe's [Architect Elevator](https://architectelevator.com/) metaphor is a good one: the job is to travel between the boardroom and the engine room and translate in both directions.

## The work, end to end

```mermaid
flowchart TD
  G[Business goals and constraints] --> Q[Quality attribute scenarios]
  F[Functional requirements] --> B[Component boundaries]
  Q --> B
  B --> D[Decisions with trade-offs]
  D --> R[Decision records and diagrams]
  R --> S[Support the teams building it]
  S --> V[Check the system against the intent]
  V -->|drift or new facts| Q
```

It is a loop. Requirements change, load changes, and the team learns things that the first design could not know.

## Start with the business

Before choosing anything, be able to say in two sentences why the system exists and what would make it a failure. The same feature list leads to different designs under different goals.

| Goal | What it pushes the design towards |
| :--- | :--- |
| A startup needs to test whether anyone will pay | One deployable, managed services, easy to throw away |
| A clinic network must not double-book appointments | Strong consistency on the booking record, audit trail |
| A ticket seller faces minute-long sales spikes | Admission control, queueing, cached reads, load tests before every big sale |
| A retailer wants to enter a second country | Currency, language, tax and data residency as explicit seams |

Then list the constraints you did not choose: budget, deadline, team size and skills, regulation, existing systems and contracts. A design that ignores the team that has to run it is not finished.

## Functional and quality requirements

Functional requirements say what the system does: book an appointment, send a reminder, export a report. They shape the components.

Quality attributes say how well it must do it. They usually shape the *structure* more than the features do, because you can add a feature later far more easily than you can add security or partition tolerance. [ISO/IEC 25010:2023](https://iso25000.com/index.php/en/iso-25000-standards/iso-25010) is a handy checklist, with nine characteristics: functional suitability, performance efficiency, compatibility, interaction capability, reliability, security, maintainability, flexibility and safety.

### Make them measurable

"Fast, secure, reliable and easy to maintain" is a wish. The Software Engineering Institute's [Quality Attribute Workshop](https://www.sei.cmu.edu/library/quality-attribute-workshops-qaws-third-edition/) turns wishes into scenarios that can be tested. A scenario names the stimulus, its source, the conditions, the part affected, the response and how the response is measured.

| Vague | Scenario |
| :--- | :--- |
| "It should be fast" | At 300 bookings a minute on a Monday morning, 99% of confirmations return within 800 ms |
| "It must be reliable" | When one availability zone fails during office hours, bookings resume within 2 minutes and no confirmed booking is lost |
| "Easy to change" | A developer new to the team adds an SMS provider in under a week without touching the booking code |

Numbers worth asking for early:

- **Latency** (time for one operation, as a percentile) and **throughput** (operations per unit of time).
- **Load shape**: average, peak, and what causes the peak. A payday, a sale or a school holiday changes the design more than the average does.
- **Data**: volume on day one, growth per year, retention, and what must be deleted on request.
- **Availability target**, as a [service level objective](https://sre.google/sre-book/service-level-objectives/).

Availability targets are cheap to say and expensive to meet. From the [SRE book's table](https://sre.google/sre-book/availability-table/):

| Availability | Downtime allowed per year |
| :--- | :--- |
| 99% | 3.65 days |
| 99.9% | 8.76 hours |
| 99.99% | 52.6 minutes |
| 99.999% | 5.26 minutes |

At 99.99%, a human who takes 20 minutes to acknowledge a page has spent more than a third of the year's budget on one incident.

## Draw the boundaries

Map the responsibilities first, in business words, before naming any technology: *scheduling*, *patient records*, *notifications*, *billing*. A good boundary groups things that change together and hides decisions that are likely to change.

Boundaries are also social. [Conway's law](https://www.melconway.com/Home/Conways_Law.html) observes that a system's design tends to copy the communication structure of the organisation that builds it. Three teams asked to build one component will find three pieces in it. [Team Topologies](https://teamtopologies.com/key-concepts) turns this around: shape teams to match the architecture you want, and keep each team's cognitive load small enough that it can own its part.

## Make decisions and name the trade-offs

Every structural choice buys one quality with another. Caching buys latency with staleness. Splitting a service buys independent deployment with network failure. Writing that down is the main difference between a design and a preference. The SEI's [ATAM](https://www.sei.cmu.edu/library/atam-method-for-architecture-evaluation/) formalises the exercise by testing a design against prioritised scenarios and recording risks and trade-off points.

Spend effort in proportion to reversibility. Amazon's [2015 shareholder letter](https://s2.q4cdn.com/299287126/files/doc_financials/annual/2015-Letter-to-Shareholders.PDF) calls nearly irreversible decisions "one-way doors", which deserve slow and careful consultation, and reversible ones "two-way doors", which a small group should take quickly. The common failure is treating every door as one-way.

### Technology selection

Technology is chosen late, against the scenarios and constraints, not first. Ask:

1. Which quality attribute does this help with, and which does it hurt?
2. Who will operate it at 3 a.m., and have they done it before?
3. How hard is it to leave?
4. Is the problem unusual enough to justify something unusual?

## Record what you decided

### Decision records

Michael Nygard's [architecture decision record](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions) (ADR) is a short file kept with the code, with a title, status, context, decision and consequences.

```markdown
# ADR 7: Keep booking and availability in one database

Status: accepted

## Context
Double booking is the worst failure we can have. Peak is 300 bookings a minute.

## Decision
One relational database owns slots and bookings. A unique constraint on
(clinician, start time) rejects the second booking.

## Consequences
+ Consistency is enforced by the database, not by application code.
- Booking cannot be deployed or scaled separately from availability.
- Revisit if write load approaches what one primary can handle.
```

The consequences section, including the bad ones, is what saves the next person from relitigating the choice.

### Diagrams and documents

A document nobody reads is decoration. Keep it short, keep it near the code, and draw at more than one zoom level. The [C4 model](https://c4model.com/) gives four: system context, containers, components and code. Most teams get their value from the first two. [arc42](https://arc42.org/overview) is a ready-made outline if a fuller document is needed.

```mermaid
flowchart LR
  P([Patient]) --> W[Web app]
  S([Reception staff]) --> W
  W --> API[Booking API]
  API --> DB[(Bookings database)]
  API --> Q[[Reminder queue]]
  Q --> N[Notification worker]
  N --> SMS[SMS provider]
```

## Support the teams

The design meets reality during implementation. The architect's work then is to answer questions, review the risky changes, pair on the hard parts and change the design when it is wrong. Fowler's article describes an architect he calls *Architectus Oryzus*, whose most important activity is mentoring the team so that they can take on harder problems themselves.

Decisions do not have to route through one person. In the [advice process](https://martinfowler.com/articles/scaling-architecture-conversationally.html) described by Andrew Harmel-Law, anyone may take an architectural decision, provided they first seek advice from the people it affects and from people with expertise, and record it. The architect becomes a source of advice and context instead of a gate.

Where a property matters, check it automatically. A [fitness function](https://www.thoughtworks.com/radar/techniques/architectural-fitness-function) is any objective test of an architectural property: a dependency rule that fails the build when the billing module imports the web layer, a latency budget in a load test, an alert on error budget burn.

## Should an architect write code?

The case for: code keeps advice honest, proofs of concept settle arguments that meetings cannot, and developers trust guidance from someone who has felt the build times.

The case against: an architect on the critical path of a feature becomes a bottleneck, and hours spent implementing are hours not spent on the decisions only they are looking at.

A workable middle is to write code that reduces uncertainty (spikes, prototypes, a reference implementation, tooling and fitness functions), to pair and review often, and to stay off the delivery critical path. How much that is depends on the scope of the role. Zero for a long period is a warning sign.

## Ways the role goes wrong

| Failure | What it looks like | Correction |
| :--- | :--- | :--- |
| Ivory tower | Diagrams that do not match production | Sit with the team, read the code, attend incident reviews |
| Decision bottleneck | Work waits for one person's approval | Publish principles, use an advice process |
| Résumé-driven design | Technology first, problem later | Start from scenarios and constraints |
| Speculative generality | Abstractions for requirements nobody has | Keep options cheap to add, not pre-built |
| Silent trade-offs | Surprises about cost or consistency after launch | Write consequences into the ADR |

## References

- Martin Fowler, [Who Needs an Architect?](https://martinfowler.com/ieeeSoftware/whoNeedsArchitect.pdf), IEEE Software, 2003
- [ISO/IEC/IEEE 42010, architecture description](http://www.iso-architecture.org/ieee-1471/)
- [ISO/IEC 25010 product quality model](https://iso25000.com/index.php/en/iso-25000-standards/iso-25010)
- SEI, [Quality Attribute Workshops](https://www.sei.cmu.edu/library/quality-attribute-workshops-qaws-third-edition/) and [ATAM](https://www.sei.cmu.edu/library/atam-method-for-architecture-evaluation/)
- Michael Nygard, [Documenting Architecture Decisions](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions), 2011
- Andrew Harmel-Law, [Scaling the Practice of Architecture, Conversationally](https://martinfowler.com/articles/scaling-architecture-conversationally.html), 2021
- Gregor Hohpe, [The Architect Elevator](https://architectelevator.com/)
- [C4 model](https://c4model.com/), [arc42](https://arc42.org/overview)
- Mel Conway, [Conway's Law](https://www.melconway.com/Home/Conways_Law.html)
- [Team Topologies key concepts](https://teamtopologies.com/key-concepts)
