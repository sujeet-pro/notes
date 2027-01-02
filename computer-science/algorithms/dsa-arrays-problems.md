---
title: "DSA: Array Problems"
description: "Solutions and complexity analysis for classic array interview problems: Two Sum, Best Time to Buy and Sell Stock, Contains Duplicate, Product of Array Except Self, Maximum Subarray, Three Sum, and Container With Most Water."
date: 2022-06-12
lastVerified: 2027-01-02
tags: ["computer-science", "algorithms"]
---

# DSA: Array Problems

Seven classic array problems. Each has the task in short, the idea that beats brute force, and a TypeScript solution. Follow the link for the full statement, examples and judge.

Almost all of them are the same trick in different clothes: remember something while scanning, so you do not have to scan again.

| Problem | Pattern | Time | Extra space |
| :--- | :--- | :--- | :--- |
| [Two Sum](#two-sum) | Hash map | `O(n)` | `O(n)` |
| [Best Time to Buy and Sell Stock](#best-time-to-buy-and-sell-stock) | Running minimum | `O(n)` | `O(1)` |
| [Contains Duplicate](#contains-duplicate) | Hash set | `O(n)` | `O(n)` |
| [Product of Array Except Self](#product-of-array-except-self) | Prefix and suffix products | `O(n)` | `O(1)` or `O(n)` |
| [Maximum Subarray](#maximum-subarray) | Dynamic programming (Kadane) | `O(n)` | `O(1)` |
| [Three Sum](#three-sum) | Two pointers or hash set | `O(n^2)` | `O(1)` or `O(n)` |
| [Container With Most Water](#container-with-most-water) | Two pointers | `O(n)` | `O(1)` |

## Two Sum

[LeetCode #1](https://leetcode.com/problems/two-sum/). Find the positions of two different elements that add up to `target`. The input guarantees exactly one such pair, and either order is accepted.

Brute force tries every pair in `O(n^2)`. Instead, keep a map from value to index for everything seen so far, and ask whether the current number's partner (`target - num`) is already there. Check before inserting, so an element never pairs with itself.

```typescript
function twoSum(nums: number[], target: number): number[] {
    const map: Record<number, number> = {}
    for(let i = 0; i < nums.length; i+=1) {
        const num = nums[i]
        const reqNum = target - num
        if(map[reqNum] !== undefined) {
            return [i, map[reqNum]]
        } else {
            map[num] = i
        }
    }
    return [-1, -1]
}
```

The price is `O(n)` memory. Sorting plus two pointers avoids the map, but costs `O(n log n)` and loses the original positions unless you sort `(value, index)` pairs.

**Edge cases:** equal values at two positions are a valid pair (`[4, 4]` with target `8`), and negative numbers need no special handling. The `[-1, -1]` fallback is reachable only if the one-solution guarantee is broken.

## Best Time to Buy and Sell Stock

[LeetCode #121](https://leetcode.com/problems/best-time-to-buy-and-sell-stock/). Given one price per day, buy once and sell on a later day. Return the largest profit, or `0` if every trade loses money.

For any selling day, the best buying day is the cheapest one before it. So one pass that tracks the lowest price so far is enough.

```typescript
function maxProfit(prices: number[]): number {
    let highestProfit = 0
    let lowestPrice = prices[0]

    for(let price of prices) {
        lowestPrice = Math.min(price, lowestPrice)
        highestProfit = Math.max(
            highestProfit,
            price - lowestPrice
        )
    }
    return highestProfit
}
```

Taking `max - min` over the whole array is the tempting wrong answer: the maximum may come before the minimum.

**Edge cases:** a single day, or prices that only fall, give `0`.

## Contains Duplicate

[LeetCode #217](https://leetcode.com/problems/contains-duplicate/). Return `true` if any value occurs more than once.

A set remembers what has been seen, and the scan can stop at the first repeat.

```typescript
function containsDuplicate(nums: number[]): boolean {
    const hasAppeared = new Set<number>()
    for(let num of nums) {
        if(hasAppeared.has(num)) return true
        hasAppeared.add(num)
    }
    return false
}
```

`new Set(nums).size !== nums.length` is the one-line version, without the early exit. If memory matters more than time, sort and compare neighbours: `O(n log n)`, and it reorders the input.

**Edge cases:** an empty or one-element array has no duplicate.

## Product of Array Except Self

[LeetCode #238](https://leetcode.com/problems/product-of-array-except-self/). Build an array where position `i` holds the product of every element except `nums[i]`, in `O(n)` and without division.

Division is the obvious shortcut, and zeros would break it even if it were allowed. The answer at `i` is (product of everything to the left) times (product of everything to the right).

### Two helper arrays

`O(n)` extra space, and the idea is plain to see.

```typescript
function productExceptSelf(nums: number[]): number[] {
    const productLeft = (new Array(nums.length)).fill(1)
    const productRight = (new Array(nums.length)).fill(1)

    for(let i = 1; i < nums.length; i+=1) {
        productLeft[i] = productLeft[i - 1] * nums[i -1]
    }
    for(let i = nums.length - 2; i >= 0; i-=1) {
        productRight[i] = productRight[i + 1] * nums[i + 1]
    }
    const output = new Array(nums.length)
    for(let i = 0; i < nums.length; i+= 1) {
        output[i] = productRight[i] * productLeft[i]
    }
    return output
}
```

### Running products

`O(1)` extra space, not counting the output. Write the left products into the output, then multiply in the right products on the way back.

```typescript
function productExceptSelf(nums: number[]): number[] {
    const output = nums.map(() => 1)
    let product = 1

    for(let i = 0; i < nums.length; i+= 1) {
        output[i] *= product
        product *= nums[i]
    }

    product = 1
    for(let i = nums.length - 1; i >= 0; i -= 1) {
        output[i] *= product
        product *= nums[i]
    }

    return output
}
```

**Edge cases:** with exactly one zero, only that position gets a non-zero result; with two or more, every result is zero. In JavaScript some of those can be `-0`, which `===` treats as `0` but `Object.is` does not. The judge guarantees that prefix and suffix products fit in 32 bits.

## Maximum Subarray

[LeetCode #53](https://leetcode.com/problems/maximum-subarray/). Find the largest sum of any non-empty contiguous slice.

Kadane's algorithm asks one question at each element: is it better to extend the slice that ends just before it, or to start again here? Starting both variables at `nums[0]` handles an all-negative array correctly.

```typescript
function maxSubArray(nums: number[]): number {
    let best = nums[0]
    let endingHere = nums[0]
    for(let i=1; i < nums.length; i++) {
        endingHere = Math.max(endingHere + nums[i], nums[i])
        best = Math.max(best, endingHere)
    }
    return best
}
```

The follow-up asks for divide and conquer: solve each half, then handle the slice that crosses the middle. It runs in `O(n log n)`, so it is an exercise, not an improvement.

**Edge cases:** if every number is negative, the answer is the largest single element. Initialising `best` to `0` would get this wrong.

## Three Sum

[LeetCode #15](https://leetcode.com/problems/3sum/). Return every distinct triplet of values, taken from three different positions, that sums to zero.

Finding triplets is easy. Not reporting the same one twice is the actual problem.

### Sorting and two pointers

Sort, fix the first value, then close in on the other two from both ends. Sorting puts equal values next to each other, so duplicates are skipped by looking at the neighbour. Extra space is `O(1)`, not counting the output and the sort's working memory. It reorders the input.

```typescript
function threeSum(nums: number[]): number[][] {
    const N = nums.length
    nums.sort((a,b) => a-b)
    const res: number[][] = []
    for(let i = 0; i < N - 2; i++) {
        const target = 0 - nums[i]
        let left = i + 1
        let right = N - 1
        if(i > 0 && nums[i] === nums[i - 1]) {
            continue
        }
        while(left < right) {
            const lrs = nums[left] + nums[right]
            if(lrs === target) {
                res.push([nums[i], nums[left], nums[right]])
                left++
                while(nums[left] === nums[left - 1]) {
                    left++
                }
            } else if(lrs < target) {
                left++
            } else {
                right--
            }
        }
    }
    return res
}
```

### Two Sum inside a loop

Also `O(n^2)`. It leaves the input alone, and pays with `O(n)` extra space (not counting the output and the set of triplet keys already found).

```typescript
function threeSum(nums: number[]): number[][] {
    const N = nums.length
    const output: number[][] = []
    const keySet = new Set<string>()
    for(let i = 0; i < N - 2; i+=1){
        const cache = new Set<number>()
        const target = 0 - nums[i]
        for(let j = i + 1; j < N; j+=1) {
            if(cache.has(target - nums[j])) {
                const triplet = [nums[i], nums[j], target - nums[j]].sort((a,b) => a-b)
                const key = triplet.join('_')
                if(!keySet.has(key)) {
                    output.push(triplet)
                    keySet.add(key)
                }
            } else {
                cache.add(nums[j])
            }
        }
    }
    return output
}
```

**Edge cases:** fewer than three elements give an empty list, and `[0, 0, 0, 0]` gives the triplet `[0, 0, 0]` exactly once.

## Container With Most Water

[LeetCode #11](https://leetcode.com/problems/container-with-most-water/). `height[i]` is a vertical line at position `i`. Pick two lines that, with the x-axis, hold the most water: width times the shorter height.

Start with the widest pair and move the **shorter** line inwards. This is safe: any other pair that keeps the shorter line is narrower and no taller, so it cannot beat the area just measured. The line can be discarded for good.

```typescript
function maxArea(height: number[]): number {
    const N = height.length
    let maxWater = 0
    let start = 0
    let end = N - 1
    while(end > start) {
        maxWater = Math.max(
            Math.min(height[start], height[end]) * (end - start),
            maxWater
        )
        if(height[start] > height[end]) {
            end -= 1
        } else {
            start +=1
        }
    }
    return maxWater
}
```

**Edge cases:** two lines give just the shorter height. When the two ends are equal, moving either one is safe.
