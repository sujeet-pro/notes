---
title: "DSA: Sorting Problems"
description: "The three quadratic sorts written out, and four interview problems that are really about sorting, with TypeScript solutions."
date: 2022-06-21
lastVerified: 2027-01-02
tags: ["computer-science", "algorithms"]
---

# DSA: Sorting Problems

Two kinds of practice here: writing the simple sorts by hand, and solving problems where sorting (or half of a sort) is the key step.

Merge sort, quicksort, heap sort and the hybrids that runtimes ship are in the [sorting algorithms guide](./sorting-algorithms-guide.md).

## What to compare

| Feature | Question it answers |
| :--- | :--- |
| Time complexity | How does the work grow in the best, average and worst case? |
| Space complexity | How much memory is needed beyond the input? |
| Stability | Do elements that compare as equal keep their original order? |
| Adaptivity | Does nearly sorted input finish faster? |
| Writes | How many times are elements moved? |

## The quadratic sorts

All three sort in place with constant extra space.

| Algorithm | Best | Worst | Stable | Worth knowing |
| :--- | :--- | :--- | :--- | :--- |
| Selection sort | `O(n^2)` | `O(n^2)` | No | At most `n - 1` swaps |
| Bubble sort | `O(n)` | `O(n^2)` | Yes | Stops early on sorted input |
| Insertion sort | `O(n)` | `O(n^2)` | Yes | Fast on small or nearly sorted input |

### Selection sort

Pick the smallest value of the unsorted part and swap it into the next position. The long-distance swap is what breaks stability.

```typescript
export function selectionSort(array: number[]): number[] {
  for (let i = 0; i < array.length - 1; i += 1) {
    let min = i;
    for (let j = i + 1; j < array.length; j += 1) {
      if (array[j] < array[min]) min = j;
    }
    if (min !== i) [array[i], array[min]] = [array[min], array[i]];
  }
  return array;
}
```

### Bubble sort

Each pass swaps out-of-order neighbours, which carries the largest remaining value to the end. A pass with no swap means the array is sorted.

The comparator decides the order, as in `Array.prototype.sort`: a positive result means "swap". Zero and negative results leave the pair alone, which keeps the sort stable.

```typescript
export function bubbleSort(
  array: number[],
  comparator = (a: number, b: number) => a - b,
): number[] {
  for (let end = array.length - 1; end > 0; end -= 1) {
    let hasSwapped = false;
    for (let j = 0; j < end; j += 1) {
      if (comparator(array[j], array[j + 1]) > 0) {
        [array[j], array[j + 1]] = [array[j + 1], array[j]];
        hasSwapped = true;
      }
    }
    if (!hasSwapped) break;
  }
  return array;
}
```

### Insertion sort

Grow a sorted prefix. Take the next value, shift the larger ones one place right, and drop it into the gap. The work is proportional to `n` plus the number of out-of-order pairs, which is why it does so well on nearly sorted data.

```typescript
export function insertionSort(array: number[]): number[] {
  for (let i = 1; i < array.length; i += 1) {
    const value = array[i];
    let j = i - 1;
    while (j >= 0 && array[j] > value) {
      array[j + 1] = array[j];
      j -= 1;
    }
    array[j + 1] = value;
  }
  return array;
}
```

## Problems

### Merge Sorted Array

[LeetCode #88](https://leetcode.com/problems/merge-sorted-array/). Merge sorted `nums2` into sorted `nums1`, which has spare room at the end, without returning a new array.

This is the merge step of merge sort. Filling from the front would overwrite unread values, so fill from the back. `O(m + n)` time, `O(1)` space.

```typescript
function merge(nums1: number[], m: number, nums2: number[], n: number): void {
  let i = m - 1;
  let j = n - 1;
  for (let k = m + n - 1; j >= 0; k -= 1) {
    nums1[k] = i >= 0 && nums1[i] > nums2[j] ? nums1[i--] : nums2[j--];
  }
}
```

### Sort Colors

[LeetCode #75](https://leetcode.com/problems/sort-colors/). Sort an array holding only `0`, `1` and `2` in place, without the library sort.

Dijkstra's Dutch national flag partition does it in one pass. Keep zeros before `low`, twos after `high`, and inspect `mid`. After swapping with `high` do not advance `mid`: the incoming value has not been looked at yet.

```typescript
function sortColors(nums: number[]): void {
  let low = 0;
  let mid = 0;
  let high = nums.length - 1;
  while (mid <= high) {
    if (nums[mid] === 0) {
      [nums[low], nums[mid]] = [nums[mid], nums[low]];
      low += 1;
      mid += 1;
    } else if (nums[mid] === 2) {
      [nums[mid], nums[high]] = [nums[high], nums[mid]];
      high -= 1;
    } else {
      mid += 1;
    }
  }
}
```

### Merge Intervals

[LeetCode #56](https://leetcode.com/problems/merge-intervals/). Combine all overlapping `[start, end]` intervals. Touching ends count as overlapping.

Unsorted, any interval can overlap any other. Sorted by start, an interval can only overlap the group currently being built. `O(n log n)` time.

```typescript
function mergeIntervals(intervals: number[][]): number[][] {
  const result: number[][] = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    const last = result[result.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else result.push([start, end]);
  }
  return result;
}
```

### Kth Largest Element

[LeetCode #215](https://leetcode.com/problems/kth-largest-element-in-an-array/). Return the `k`th largest value, counting duplicates.

Sorting everything works but does more than asked. **Quickselect** partitions like quicksort and then continues into only the side that contains the wanted index: `O(n)` on average, `O(n^2)` in the worst case. A random pivot makes the worst case unlikely, and grouping equal values keeps duplicates from hurting.

```typescript
function findKthLargest(nums: number[], k: number): number {
  const index = nums.length - k; // position in ascending order
  let items = [...nums];
  let offset = 0;
  while (true) {
    const pivot = items[Math.floor(Math.random() * items.length)];
    const less = items.filter((x) => x < pivot);
    const equal = items.filter((x) => x === pivot).length;
    if (index < offset + less.length) {
      items = less;
    } else if (index < offset + less.length + equal) {
      return pivot;
    } else {
      offset += less.length + equal;
      items = items.filter((x) => x > pivot);
    }
  }
}
```

This version copies for clarity; partitioning in place saves the memory. A min-heap of size `k` is the other good answer, especially for streams: `O(n log k)`.
