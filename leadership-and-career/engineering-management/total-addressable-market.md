---
title: Total Addressable Market (TAM)
description: "What TAM, SAM and SOM mean, three ways to estimate market size, a worked example, and why the assumptions matter more than the number."
date: 2023-01-09
lastVerified: 2027-01-02
tags: ["leadership-and-career", "engineering-management"]
---

# Total Addressable Market (TAM)

TAM is the yearly revenue available if every potential customer bought this kind of product. Engineers meet it when a roadmap is justified by "the market is huge". It is worth knowing how that number was made.

For example, take a market of 20 billion dollars a year. A company with a 5% share has revenue of 1 billion dollars.

## TAM, SAM and SOM

| Term | Question | Example: clinic booking software |
| :--- | :--- | :--- |
| **TAM**, total addressable market | Who could ever buy this kind of thing? | Every clinic in the world |
| **SAM**, serviceable addressable market | Who can our product and sales reach? | Clinics in countries and languages we support |
| **SOM**, serviceable obtainable market | What can we realistically win in a few years? | The share our team can sell to against competitors |

```mermaid
flowchart LR
  T[TAM: everyone who could buy] -->|limit to what we can serve| S[SAM]
  S -->|limit to what we can win| O[SOM]
```

Plans should rest on SOM. Pitches tend to lead with TAM.

## How to calculate it

### Top-down

Start from a published market figure and narrow it: industry revenue, then region, then segment.

The quick version is to search for the TAM of the industry, or add up the revenue of the top 30 companies in the field. The second is a rough proxy for the *current* market: it counts what is spent today with the largest sellers, and misses the long tail and everyone who does not buy yet.

### Bottom-up

Multiply things you can check:

`TAM = number of potential customers × revenue per customer per year`

It takes more work, and every assumption is visible enough to argue with.

### Value-based

For a product with no existing market, estimate the value it creates for a customer and the part of that value they might pay. This is the most speculative of the three, so say so.

## A worked example

All numbers are made up.

| Step | Assumption | Result |
| :--- | :--- | :--- |
| Clinics worldwide | 2,000,000 | |
| Price | 1,200 dollars a year | **TAM** 2.4 billion dollars |
| Reachable (supported countries) | 15% of clinics | **SAM** 360 million dollars |
| Winnable in 3 years | 5% of SAM | **SOM** 18 million dollars |

Top-down and bottom-up should land in the same neighbourhood. If they differ by ten times, one of the assumptions is wrong, and finding it is the useful part.

## The assumption that decides everything

A new product can change the size of its market. In 2014 Aswath Damodaran [valued Uber](https://aswathdamodaran.blogspot.com/2014/06/a-disruptive-cab-ride-to-riches-uber.html) starting from a global taxi and car-service market of about 100 billion dollars. Bill Gurley, an Uber investor, [replied](https://abovethecrowd.com/2014/07/11/how-to-miss-by-a-mile-an-alternative-look-at-ubers-potential-market-size/) that a cheaper and more convenient service would expand that market, and put the range at 450 billion to 1.3 trillion dollars. Same company, same year, an answer up to 13 times larger, driven by one assumption.

So when you see a TAM, ask:

1. Which definition of the market is this?
2. Is it today's spend or a forecast?
3. What would have to be true for the obtainable share to happen?

## References

- Aswath Damodaran, [A Disruptive Cab Ride to Riches: The Uber Payoff](https://aswathdamodaran.blogspot.com/2014/06/a-disruptive-cab-ride-to-riches-uber.html), 2014
- Bill Gurley, [How to Miss By a Mile: An Alternative Look at Uber's Potential Market Size](https://abovethecrowd.com/2014/07/11/how-to-miss-by-a-mile-an-alternative-look-at-ubers-potential-market-size/), 2014
