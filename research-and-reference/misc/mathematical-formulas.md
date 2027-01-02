---
title: Mathematical Formulas Reference
description: "Summation, logarithm, counting and recurrence formulas that come up when analysing algorithms, and where each one shows up."
date: 2023-08-28
lastVerified: 2027-01-02
tags: ["research-and-reference", misc]
---
# Mathematical Formulas Reference

The handful of identities that turn "how many times does this loop run?" into a closed form. Each one is listed with the place it usually appears in algorithm analysis.

## Summations

| Sum | Closed form | Expanded |
| :--- | :--- | :--- |
| $\sum_{i=1}^{n} c$ | $cn$ | $c + c + \dots + c$ |
| $\sum_{i=1}^{n} i$ | $\dfrac{n(n+1)}{2}$ | $1 + 2 + 3 + \dots + n$ |
| $\sum_{i=1}^{n} i^2$ | $\dfrac{n(n+1)(2n+1)}{6}$ | $1 + 4 + 9 + \dots + n^2$ |
| $\sum_{i=1}^{n} i^3$ | $\left(\dfrac{n(n+1)}{2}\right)^2$ | $1 + 8 + 27 + \dots + n^3$ |
| $\sum_{i=0}^{n} r^i,\ r \neq 1$ | $\dfrac{r^{n+1} - 1}{r - 1}$ | $1 + r + r^2 + \dots + r^n$ |
| $\sum_{i=0}^{\infty} r^i,\ -1 < r < 1$ | $\dfrac{1}{1 - r}$ | $1 + r + r^2 + \dots$ |
| $\sum_{i=1}^{\infty} i r^i,\ -1 < r < 1$ | $\dfrac{r}{(1 - r)^2}$ | $r + 2r^2 + 3r^3 + \dots$ |
| $H_n = \sum_{i=1}^{n} \dfrac{1}{i}$ | $\approx \ln n + 0.5772$ | $1 + \frac{1}{2} + \frac{1}{3} + \dots + \frac{1}{n}$ |
| $\sum_{i=1}^{n} \log i$ | $\log n! = \Theta(n \log n)$ | $\log 1 + \log 2 + \dots + \log n$ |

The constant 0.5772 is the Euler–Mascheroni constant. The harmonic sum has no simple closed form, only this approximation, whose error shrinks as $n$ grows.

### Where they show up

- **Arithmetic series.** A nested loop where the inner one runs `i` times does $n(n+1)/2$ steps, so it is $\Theta(n^2)$. Halving the work this way changes the constant, not the growth.
- **Geometric series, ratio 2.** A dynamic array that doubles when full copies at most $1 + 2 + 4 + \dots < 2n$ elements over $n$ appends. Appending is amortised $O(1)$.
- **Weighted geometric series.** Building a binary heap bottom-up does work proportional to each node's height. About $n / 2^{h+1}$ nodes have height $h$, and $\sum_{h \ge 0} h / 2^h = 2$, so the total is $O(n)$, not $O(n \log n)$.
- **Harmonic series.** A sieve that visits every multiple of every $i \le n$ does about $n H_n = \Theta(n \log n)$ steps.
- **Log of a factorial.** A comparison sort must tell apart $n!$ orderings, so it needs at least $\log_2 n!$ comparisons in the worst case. That is the $\Omega(n \log n)$ lower bound.

## Logarithms

| Identity | Formula |
| :--- | :--- |
| Product | $\log_b (xy) = \log_b x + \log_b y$ |
| Quotient | $\log_b (x / y) = \log_b x - \log_b y$ |
| Power | $\log_b x^k = k \log_b x$ |
| Change of base | $\log_b x = \dfrac{\log_c x}{\log_c b}$ |
| Swap base and argument | $a^{\log_b n} = n^{\log_b a}$ |

Change of base is why big-O notation drops the base: $\log_2 n$ and $\log_{10} n$ differ by a constant factor.

## Counting

| Question | Formula |
| :--- | :--- |
| Orderings of $n$ distinct items | $n!$ |
| Ordered picks of $k$ from $n$ | $\dfrac{n!}{(n-k)!}$ |
| Unordered picks of $k$ from $n$ | $\dbinom{n}{k} = \dfrac{n!}{k!\,(n-k)!}$ |
| All subsets of $n$ items | $\sum_{k=0}^{n} \dbinom{n}{k} = 2^n$ |
| Unordered pairs | $\dbinom{n}{2} = \dfrac{n(n-1)}{2}$ |
| Pascal's rule | $\dbinom{n}{k} = \dbinom{n-1}{k-1} + \dbinom{n-1}{k}$ |

## Divide-and-conquer recurrences

For $T(n) = a\,T(n/b) + \Theta(n^d)$ with $a \ge 1$, $b > 1$ and $d \ge 0$, compare $d$ with $\log_b a$ (the master theorem, in its common simplified form):

| Case | Result | Which level dominates | Example |
| :--- | :--- | :--- | :--- |
| $d > \log_b a$ | $\Theta(n^d)$ | The root | $T(n) = T(n/2) + n$ is $\Theta(n)$ |
| $d = \log_b a$ | $\Theta(n^d \log n)$ | All levels equally | Merge sort, \$2T(n/2) + n$ |
| $d < \log_b a$ | $\Theta(n^{\log_b a})$ | The leaves | Karatsuba, \$3T(n/2) + n$ is $\Theta(n^{1.585})$ |

## References

- [Mathematics for Computer Science](https://ocw.mit.edu/courses/6-042j-mathematics-for-computer-science-fall-2010/), MIT OpenCourseWare: sums, asymptotics, counting and recurrences with proofs.
- [KaTeX supported functions](https://katex.org/docs/supported.html): the syntax used to typeset the formulas here.
