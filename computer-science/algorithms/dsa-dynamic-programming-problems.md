---
title: "DSA: Dynamic Programming Problems"
description: "Six classic dynamic programming problems with the state, the recurrence, TypeScript solutions and complexity analysis."
date: 2022-06-11
lastVerified: 2027-01-02
tags: ["computer-science", "algorithms", "dynamic-programming"]
---
# DSA: Dynamic Programming Problems

Dynamic programming is recursion that stops repeating itself. For each problem, name the **state** (what a subproblem is), the **recurrence** (how a state is built from smaller ones) and the **base cases**. The code usually follows without a fight.

| Problem | State | Time | Space |
| :--- | :--- | :--- | :--- |
| [Climbing Stairs](#climbing-stairs) | Ways to reach step `i` | `O(n)` | `O(1)` iterative, `O(n)` memoized |
| [Coin Change](#coin-change) | Fewest coins for amount `a` | `O(amount * coins.length)` | `O(amount)` |
| [House Robber](#house-robber) | Best haul from the first `i` houses | `O(n)` | `O(1)` |
| [Jump Game](#jump-game) | Farthest index reachable so far | `O(n)` | `O(1)` |
| [Longest Increasing Subsequence](#longest-increasing-subsequence) | Best run ending at `i`, or smallest tail per length | `O(n^2)` or `O(n log n)` | `O(n)` |
| [Unique Paths](#unique-paths) | Paths to cell `(i, j)` | `O(m * n)` | `O(m * n)` |

## Climbing Stairs

[LeetCode #70](https://leetcode.com/problems/climbing-stairs/). A staircase has `n` steps and you move up one or two at a time. Count the distinct ways to reach the top.

The last move was either one step or two, so `ways(n) = ways(n - 1) + ways(n - 2)`, with `ways(1) = 1` and `ways(2) = 2`. It is Fibonacci with a different starting point.

### Iterative

Only the last two values are ever needed: `O(n)` time, `O(1)` space.

```typescript
function climbStairs(n: number): number {
    if(n <= 2) return n
    let n1 = 1
    let n2 = 2
    for(let i = 3; i <= n; i+=1) {
        let t = n1 + n2
        n1 = n2
        n2 = t
    }
    return n2
}
```

### Memoized recursion

`O(n)` time and space. Without the cache this recursion is exponential.

```typescript
const cache: Record<number, number> = {}
function climbStairs(n: number): number {
    if(n <= 2) return n
    if(cache[n]) return cache[n]
    const res = climbStairs(n - 1) + climbStairs(n - 2)
    cache[n] = res
    return res
}
```

**Edge cases:** `n = 1` and `n = 2` are answered directly. The problem caps `n` at `45`, which keeps the count within a signed 32-bit integer.

## Coin Change

[LeetCode #322](https://leetcode.com/problems/coin-change/). With an unlimited supply of each coin value, find the fewest coins that make exactly `amount`, or `-1` if none can.

Greedy (take the biggest coin first) is not safe: with coins `[1, 3, 4]` and amount `6` it picks `4 + 1 + 1`, while `3 + 3` is better. So try every coin as the last one: `best(a) = 1 + min(best(a - coin))`, with `best(0) = 0`.

The table starts at `amount + 1`, a value no real answer can reach because the smallest coin is at least `1`. It doubles as "unreachable".

```typescript
function coinChange(coins: number[], amount: number): number {
    const dpCache = (new Array(amount + 1)).fill(amount+1)
    dpCache[0] = 0

    for(let a = 1; a <= amount; a += 1) {
        for(const coin of coins) {
            if(a >= coin) {
                dpCache[a] = Math.min(
                    1 + dpCache[a - coin],
                    dpCache[a]
                )
            }
        }
    }
    return dpCache[amount] === amount + 1 ? -1 : dpCache[amount]
}
```

**Edge cases:** an `amount` of `0` needs `0` coins; coins `[5]` cannot make `3`, so the answer is `-1`.

## House Robber

[LeetCode #198](https://leetcode.com/problems/house-robber/). Each house on a street holds some money, and taking from two adjacent houses trips the alarm. Maximize the total.

At house `i` there are two choices: skip it and keep the best so far, or take it and add the best from two houses back. So `best(i) = max(best(i - 1), nums[i] + best(i - 2))`. Two variables are enough.

```typescript
function rob(nums: number[]): number {
    if(nums.length === 1) return nums[0]

    let minus_2 = nums[0]
    let minus_1 = Math.max(nums[0], nums[1])

    for(let i = 2; i < nums.length; i+=1) {
        let m = Math.max(
            minus_1,
            nums[i] + minus_2
        )
        minus_2 = minus_1
        minus_1 = m
    }
    return minus_1
}
```

**Edge cases:** one house is returned directly. The best plan may skip two houses in a row: `[5, 1, 1, 5]` gives `10`. The code assumes at least one house, as the problem does.

## Jump Game

[LeetCode #55](https://leetcode.com/problems/jump-game/). Starting at index `0`, each value is the longest jump allowed from that position. Can you reach the last index?

A DP that marks every reachable index takes `O(n^2)`. It is more than needed: the reachable indices always form one unbroken prefix, so remembering its right edge is enough. If the scan ever stands beyond that edge, the end is unreachable.

```typescript
function canJump(nums: number[]): boolean {
    let farthest = 0
    for(let i = 0; i < nums.length; i+=1) {
        if(i > farthest) return false
        farthest = Math.max(farthest, i + nums[i])
    }
    return true
}
```

**Edge cases:** a one-element array is already at the end, even if that element is `0`. A zero blocks only if nothing earlier jumps past it: `[2, 0, 0, 1]` fails, `[3, 0, 0, 1]` succeeds.

## Longest Increasing Subsequence

[LeetCode #300](https://leetcode.com/problems/longest-increasing-subsequence/). Find the length of the longest strictly increasing subsequence. A subsequence keeps the original order but may skip elements.

### Quadratic DP

Let `cache[j]` be the longest increasing subsequence that **ends** at `j`. It extends the best one ending at any earlier, smaller element. `O(n^2)` time, `O(n)` space.

```typescript
function lengthOfLIS(nums: number[]): number {
    const N = nums.length
    const cache = (new Array(N)).fill(1)
    for(let j = 1; j < N; j+=1) {
        for(let i = 0; i < j; i+=1) {
            if(nums[i] < nums[j]) {
                cache[j] = Math.max(
                    1 + cache[i],
                    cache[j]
                )
            }
        }
    }
    return Math.max(...cache)
}
```

### Binary search on tails

The follow-up asks for `O(n log n)`. Keep `tails[k]`, the smallest value that can end an increasing subsequence of length `k + 1`. `tails` is always sorted, so each new number either extends it or lowers the first tail that is not smaller than the number.

`tails` is not itself a valid subsequence; only its length is the answer.

```typescript
function lengthOfLIS(nums: number[]): number {
    const tails: number[] = []
    for(const num of nums) {
        let lo = 0
        let hi = tails.length
        while(lo < hi) {
            const mid = (lo + hi) >> 1
            if(tails[mid] < num) lo = mid + 1
            else hi = mid
        }
        tails[lo] = num
    }
    return tails.length
}
```

**Edge cases:** equal values do not extend a strictly increasing run, so `[7, 7, 7]` gives `1`. Both versions assume at least one element: on an empty array the quadratic one returns `-Infinity`. Its `Math.max(...cache)` would also hit the argument limit on very large inputs.

## Unique Paths

[LeetCode #62](https://leetcode.com/problems/unique-paths/). A robot starts in the top-left cell of an `m x n` grid and moves only right or down. Count the routes to the bottom-right cell.

A cell is entered from above or from the left, so `paths(i, j) = paths(i - 1, j) + paths(i, j - 1)`. The first row and column have exactly one path each.

### Bottom-up

```typescript
function getCache(m: number, n: number): number[][] {
    const cache = new Array(m)
    cache[0] = (new Array(n)).fill(1)
    for(let i = 1; i < m; i+=1) {
        cache[i] = (new Array(n)).fill(0)
        cache[i][0] = 1
    }
    return cache
}
function uniquePaths(m: number, n: number): number {
    if(m === 1 || n === 1) return 1
    const cache = getCache(m, n)
    for(let i = 1; i < m; i+=1) {
        for(let j = 1; j < n; j+=1) {
            cache[i][j] = cache[i-1][j] + cache[i][j-1]
        }
    }
    return cache[m-1][n-1]
}
```

### Top-down

```typescript
function getCache(m: number, n: number): number[][] {
    return Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
}
function uniquePaths(m: number, n: number, cache = getCache(m, n)): number {
    if(n === 1 || m === 1) return 1
    if(cache[m][n]) return cache[m][n]
    const res = uniquePaths(m-1, n, cache) + uniquePaths(m, n-1, cache)
    cache[m][n] = res
    return res
}
```

Only the previous row is ever read, so the space can drop to `O(n)`. And there is a way to skip DP altogether: every route is `m - 1` downs and `n - 1` rights in some order, so the answer is the binomial coefficient `C(m + n - 2, m - 1)`.

**Edge cases:** a single row or column has exactly one path. The counts grow combinatorially and lose integer precision past `2^53`; the problem keeps the answer at or below `2 * 10^9`.
