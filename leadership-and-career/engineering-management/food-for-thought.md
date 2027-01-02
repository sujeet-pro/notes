---
title: "Food for Thought, Quotes, and Ideas"
description: "Lines and ideas worth keeping on focus, networking, execution, perfectionism, and the energy cost of programming languages."
date: 2023-01-09
lastVerified: 2027-01-02
tags: ["leadership-and-career", "engineering-management"]
---

# Food for Thought, Quotes, and Ideas

A scrapbook of things that keep coming back in conversations.

## Quotes

- "Focusing is about saying no." Steve Jobs, [WWDC 1997](https://youtu.be/H8eP99neOVs).
- Networking is key, as relationships are more important than product knowledge.
- Ideas are commodities; execution is not.

## Ideas

### Don't let perfection be the enemy of productivity

Alice Boyes lists [ways perfectionism quietly slows people down](https://hbr.org/2020/03/dont-let-perfection-be-the-enemy-of-productivity). Three that are easy to spot in yourself:

1. Reluctance to call any decision unimportant, so nothing is quick and nothing gets delegated.
2. Feeling morally obliged to over-deliver.
3. Being annoyed out of all proportion when a good habit slips.

Her remedy for the first is a personal rule, such as: after thinking about a choice three times, decide and move on.

### Energy efficiency across programming languages

If a system is limited by power, language choice is one of the levers. [Pereira et al. (2017)](https://greenlab.di.uminho.pt/wp-content/uploads/2017/09/paperSLE.pdf) ran ten problems from the Computer Language Benchmarks Game in 27 languages and measured energy, time and memory. Normalised to C (lower is better):

| Language | Energy | Time |
| :--- | ---: | ---: |
| C | 1.00 | 1.00 |
| Rust | 1.03 | 1.04 |
| C++ | 1.34 | 1.56 |
| Java | 1.98 | 1.89 |
| Go | 3.23 | 2.83 |
| JavaScript | 4.45 | 6.52 |
| TypeScript | 21.50 | 46.20 |
| Python | 75.88 | 71.90 |

Read it with care. These are small compute-heavy programs, not services waiting on a database. The TypeScript row is a warning about benchmarks in general: TypeScript compiles to JavaScript, so a gap that size says more about the programs measured than about the language.

Related: a [LinkedIn post](https://www.linkedin.com/feed/update/urn:li:share:6961968003290656768) on the same topic.
