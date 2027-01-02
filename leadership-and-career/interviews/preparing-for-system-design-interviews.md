---
title: Preparing for System Design Interviews
description: "A way through a system design interview: refine the question, size the data, sketch the components, go deep where it matters and argue the trade-offs."
date: 2023-11-17
lastVerified: 2027-01-02
tags: ["leadership-and-career", interviews]
---

# Preparing for System Design Interviews

A system design interview is a conversation about a vague problem. The interviewer wants to see how you narrow it down and what you trade away, more than whether you draw the "right" boxes.

```mermaid
flowchart LR
  A[Refine the question] --> B[Understand the data]
  B --> C[Sketch the components]
  C --> D[Go deep on one or two]
  D --> E[Discuss trade-offs and failures]
  E -->|new constraint| C
```

## Refine the question

Ask before drawing.

- **Functional requirements:** who uses it, and what are the two or three actions that must work? Say what you are leaving out.
- **Non-functional requirements:** how many users, how fast must it respond, how available must it be, where are the users?

Write the answers where both of you can see them. They are what you will justify decisions against.

## Understand the data

- What is its size today, and how fast does it grow?
- How will other subsystems and end users consume it?
- Is it read-heavy or write-heavy?
- Do we need strong consistency, or is eventual consistency enough?
- What is the durability target?
- Which privacy or regulatory requirements apply to storing or transmitting it?

Then do rough arithmetic, rounding hard. For a made-up example with 10 million daily users who each read 20 items and write 1:

| Quantity | Working | Result |
| :--- | :--- | :--- |
| Average writes | 10 M ÷ 86,400 s | about 120 per second |
| Average reads | 200 M ÷ 86,400 s | about 2,300 per second |
| Peak, assuming 3× | | about 350 writes and 7,000 reads per second |
| New data per year at 1 KB per item | 10 M × 1 KB × 365 | about 3.65 TB before replication |

The point is to learn which problem you have. Here, reads dominate and storage is modest.

## Sketch the components

Start with the smallest design that meets the functional requirements: clients, an API, a data store. Define the main API calls and the data model. Then add a component only when a requirement forces it.

| If the requirement is | Consider | What it costs |
| :--- | :--- | :--- |
| Read latency or read volume | Cache, read replicas, CDN | Staleness, invalidation |
| Write volume beyond one node | Partitioning | Choosing a key, cross-partition queries |
| Slow or bursty work | Queue and workers | Delay, duplicate delivery |
| Surviving a zone or region failure | Replication | Money, consistency, failover logic |
| Search or analytics | A separate index or warehouse | Keeping it in sync |

## Discuss trade-offs

For each significant choice say what you gain, what you give up, and what would make you change your mind. "Eventual consistency is fine for a like count, not for a payment" is worth more than naming a database.

Then attack your own design:

- What happens when each component fails or gets slow?
- Where is the hot key or the single point of failure?
- What happens to retries during an outage? Are writes idempotent?
- How would you know it is broken? Name the few metrics you would alert on.

## Common ways to lose the room

- Drawing boxes before agreeing on requirements.
- Naming products instead of the property you need from them.
- Designing for a billion users when asked about ten thousand.
- Going silent. Think out loud, and treat hints as help.

## References

- Google SRE Workbook, [Introducing non-abstract large system design](https://sre.google/workbook/non-abstract-design/)
