---
title: The Default Heuristic
description: "When information is expensive and deviating from the default matters little, keep the default. Why that works, where it fails, and how to apply it to engineering choices."
date: 2023-11-05
lastVerified: 2027-01-02
tags: ["leadership-and-career", "engineering-management"]
---

# The Default Heuristic

> The premise of this heuristic is that when the cost of acquiring new information is high and the consequence of deviating from a default choice is low, sticking with the default will likely be the optimal choice.
>
> — Daniel Vassallo and Josh Pschorr, [*The Good Parts of AWS*](https://www.educative.io/courses/good-parts-of-aws/the-default-heuristic)

The book applies it to picking AWS services. It travels well to any decision where researching every option costs more than a slightly worse pick would.

## Why it works

- **Research is not free.** Two days comparing logging libraries is two days of not shipping.
- **Defaults carry other people's experience.** A widely used default has been run, broken and documented by far more teams than your favourite alternative.
- **Consistency compounds.** One way of doing a thing across a codebase is cheaper to learn, debug and upgrade than five locally optimal ones.

## When to leave the default

The two costs in the quote suggest the questions to ask. Add reversibility, because a cheap exit lowers the price of being wrong.

```mermaid
flowchart TD
  S([A choice to make]) --> C{Would a worse choice hurt much?}
  C -->|No| D[Take the default]
  C -->|Yes| R{Easy to change later?}
  R -->|Yes| T[Take the default, set a measurable reason to revisit]
  R -->|No| I[Research properly and write down why]
```

| Take the default | Stop and think |
| :--- | :--- |
| Code formatter settings | Primary database and partition key |
| Project layout from the framework | Authentication and authorisation model |
| The instance family your team already runs | A public API contract |
| Standard retry and logging libraries | Anything that stores money or personal data |

## Where it fails

**A default is someone else's choice, made for their goals.** Software defaults favour a smooth first run and backward compatibility, not your workload. PostgreSQL's `shared_buffers` [defaults to a small 128 MB](https://www.postgresql.org/docs/current/runtime-config-resource.html), and its documentation suggests starting around 25% of memory on a dedicated server with 1 GB or more.

**Some defaults are unsafe.** Default passwords and open-by-default settings are a familiar way in for attackers, which is why CISA campaigns for products that are [secure by design and by default](https://www.cisa.gov/securebydesign).

**Defaults are sticky.** Samuelson and Zeckhauser named the tendency to stay put [status quo bias](https://doi.org/10.1007/BF00055564). Johnson and Goldstein showed how strong a preset can be in [Do Defaults Save Lives?](https://www.dangoldstein.com/papers/DefaultsScience.pdf): in an online experiment about organ donation, 42% consented when they had to opt in and 82% when they had to opt out. The heuristic is a deliberate choice to keep the default. Bias is keeping it without noticing there was a choice.

## If you set the defaults

Most people will keep whatever you ship, so a platform team's templates are its architecture. Make the default the safe and boring option, make deviating possible, and ask those who deviate to write down why. Their reasons are the best input for the next version of the default.

## References

- Vassallo and Pschorr, [The Default Heuristic](https://www.educative.io/courses/good-parts-of-aws/the-default-heuristic), *The Good Parts of AWS*
- Samuelson and Zeckhauser, [Status quo bias in decision making](https://doi.org/10.1007/BF00055564), Journal of Risk and Uncertainty, 1988
- Johnson and Goldstein, [Do Defaults Save Lives?](https://www.dangoldstein.com/papers/DefaultsScience.pdf), Science, 2003
- PostgreSQL documentation, [Resource Consumption](https://www.postgresql.org/docs/current/runtime-config-resource.html)
