---
title: "DSA: Searching Problems"
description: "Binary search and the problems built on it: exact match, boundaries, rotated arrays and binary search on the answer, with TypeScript solutions."
date: 2022-06-21
lastVerified: 2027-01-02
tags: ["computer-science", algorithms]
---
# DSA: Searching Problems

When the data is sorted and its values can be compared, each comparison can throw away half of what is left. That is binary search. Most "searching" problems are this one idea, sometimes in a convincing disguise.

The wider family (jump, interpolation, graph search and friends) is covered in the [search algorithms guide](./search-algorithms-guide.md).

| Problem | What is being searched | Time |
| :--- | :--- | :--- |
| [Binary Search](#binary-search) | An exact value | `O(log n)` |
| [Search Insert Position](#search-insert-position) | The first position not smaller than the target | `O(log n)` |
| [First and Last Position](#first-and-last-position) | Both edges of a run | `O(log n)` |
| [Search in Rotated Sorted Array](#search-in-rotated-sorted-array) | A value in a shifted array | `O(log n)` |
| [Koko Eating Bananas](#koko-eating-bananas) | The smallest speed that works | `O(n log max)` |

## Binary Search

[LeetCode #704](https://leetcode.com/problems/binary-search/). Return the index of `target` in a sorted array of distinct integers, or `-1`.

The invariant: if the target exists, it is inside `[start, end]`. Every step keeps that true and makes the range smaller. Stop when the range is empty.

### Recursive

`O(log n)` time and `O(log n)` stack.

```typescript
function binarySearchUtil(array: number[], target: number, startIdx: number = 0, endIdx: number = array.length - 1): number {
  if(startIdx > endIdx) return -1
  const midIdx = Math.floor((startIdx + endIdx) / 2)
  const midNum = array[midIdx]
  if(midNum === target) return midIdx
  if(target < midNum) return binarySearchUtil(array, target, startIdx, midIdx - 1)
  return binarySearchUtil(array, target, midIdx + 1, endIdx)
}
```

### Iterative

Same work, constant space.

```typescript
export function binarySearch(array: number[], target: number): number {
  let start = 0
  let end = array.length - 1
  while(start <= end) {
    const mid = Math.floor((start + end) / 2)
    const midValue = array[mid]
    if(target === midValue) return mid
    if(target < midValue) {
      end = mid - 1
    } else {
      start = mid + 1
    }
  }
  return -1
}
```

In languages with fixed-width integers, write the midpoint as `start + (end - start) / 2` so the sum cannot overflow.

## Search Insert Position

[LeetCode #35](https://leetcode.com/problems/search-insert-position/). Return where `target` is, or where it would go to keep the array sorted.

That is the **lower bound**: the first index whose value is `>= target`. It is worth memorising, because the next problem is two calls to it. The range is half-open (`end` starts at `length`, since "after the last element" is a valid answer).

```typescript
function lowerBound(array: number[], target: number): number {
  let start = 0
  let end = array.length
  while(start < end) {
    const mid = Math.floor((start + end) / 2)
    if(array[mid] < target) start = mid + 1
    else end = mid // mid may be the answer, keep it
  }
  return start
}
```

```mermaid
flowchart TB
  A["start = 0, end = n"] --> B{"start < end?"}
  B -- "no" --> R["return start"]
  B -- "yes" --> C{"array[mid] < target?"}
  C -- "yes" --> D["start = mid + 1"]
  C -- "no" --> E["end = mid"]
  D --> B
  E --> B
```

## First and Last Position

[LeetCode #34](https://leetcode.com/problems/find-first-and-last-position-of-element-in-sorted-array/). In a sorted array with duplicates, return the first and last index of `target`, or `[-1, -1]`.

Finding one match and walking outwards is `O(n)` when the whole array is the same value. Instead, find the lower bound of `target`, then the lower bound of `target + 1` (valid because the values are integers) and step back one.

```typescript
function searchRange(nums: number[], target: number): number[] {
  const first = lowerBound(nums, target)
  if(nums[first] !== target) return [-1, -1]
  return [first, lowerBound(nums, target + 1) - 1]
}
```

## Search in Rotated Sorted Array

[LeetCode #33](https://leetcode.com/problems/search-in-rotated-sorted-array/). A sorted array of distinct values has been rotated, for example `[5, 6, 7, 1, 2, 3]`. Find `target` in `O(log n)`.

Cut the array at any midpoint and at least one half is still sorted. Check whether the target lies within that half's two ends; if it does, go there, otherwise go to the other half.

```typescript
function searchRotated(nums: number[], target: number): number {
  let start = 0
  let end = nums.length - 1
  while(start <= end) {
    const mid = Math.floor((start + end) / 2)
    if(nums[mid] === target) return mid
    if(nums[start] <= nums[mid]) { // left half is sorted
      if(nums[start] <= target && target < nums[mid]) end = mid - 1
      else start = mid + 1
    } else { // right half is sorted
      if(nums[mid] < target && target <= nums[end]) start = mid + 1
      else end = mid - 1
    }
  }
  return -1
}
```

With duplicates the sorted half cannot always be identified, and the worst case falls back to `O(n)`.

## Koko Eating Bananas

[LeetCode #875](https://leetcode.com/problems/koko-eating-bananas/). There are piles of bananas and `h` hours. At speed `k`, each hour goes to a single pile and removes up to `k` bananas from it. Find the smallest `k` that clears every pile in time.

Nothing here is a sorted array, but the **answers** are ordered: if speed `k` works, every faster speed works too. So binary search the speed for the first one that passes. This is "binary search on the answer", and it applies whenever the feasibility check is monotonic.

```typescript
function minEatingSpeed(piles: number[], h: number): number {
  const hoursAt = (k: number) =>
    piles.reduce((hours, pile) => hours + Math.ceil(pile / k), 0)

  let start = 1
  let end = piles.reduce((max, pile) => Math.max(max, pile), 0)
  while(start < end) {
    const mid = Math.floor((start + end) / 2)
    if(hoursAt(mid) <= h) end = mid
    else start = mid + 1
  }
  return start
}
```
