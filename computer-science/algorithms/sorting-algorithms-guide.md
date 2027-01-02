---
title: "Sorting Algorithms: Complexity, Stability, and Use Cases"
description: "Sorting algorithms from bubble sort through merge sort, quicksort, and radix sort — with TypeScript implementations, stability and complexity analysis, and the production hybrids (TimSort, pdqsort) that power real-world runtimes."
date: 2026-04-04
lastVerified: 2027-01-02
tags: [algorithms, "data-structures", "computer-science"]
---
# Sorting Algorithms: Complexity, Stability, and Use Cases

Every runtime ships a good sort, and you should normally use it. This note is about what is inside: the classic algorithms, why their real speed differs from their Big-O, and how the hybrids in production runtimes combine them.

```mermaid
%% Diagram: Sorting Algorithm Taxonomy
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph SIMPLE["Quadratic comparison sorts — O(n²)"]
        direction LR
        BUB["Bubble Sort"]
        SEL["Selection Sort"]
        INS["Insertion Sort"]
    end

    subgraph COMP["Efficient comparison sorts — O(n log n) on average"]
        direction LR
        QS["Quick Sort"]
        MS["Merge Sort"]
        HS["Heap Sort"]
    end

    subgraph LIN["Non-comparison sorts — O(n+k) or O(d·n)"]
        direction LR
        CS["Counting Sort"]
        RS["Radix Sort"]
        BUC["Bucket Sort"]
    end

    subgraph HYB["Production hybrids"]
        direction LR
        TIM["Tim Sort / Powersort<br/>(Python, V8, Java obj)"]
        INTRO["Introsort<br/>(C++ std::sort)"]
        PDQ["pdqsort / ipnsort<br/>(Go, Rust ≥1.81)"]
    end

    SIMPLE -. "switch below ~32 elements" .-> HYB
    COMP -. "core engine + cutoffs" .-> HYB
```

*Three families by complexity, and the hybrids that borrow from the first two.*

## What decides the choice

- **Time and space.** Merge sort guarantees O(n log n) but needs a buffer. Quicksort needs only a stack, but has an O(n²) worst case.
- **Stability.** A stable sort keeps equal keys in their original order, which is what makes "sort by salary, then by department" work as two passes. Getting stability usually costs memory.
- **Adaptivity.** Insertion sort and Timsort finish early on nearly sorted input. Heap sort does not care how tidy your data already is.
- **Extra memory.** An in-place sort needs O(1) or O(log n) beyond the input; an out-of-place one needs O(n), which matters under memory pressure.
- **Memory access.** Algorithms with the same Big-O can differ by a large factor because one scans memory in order and another jumps around.

### The comparison lower bound

A comparison sort is a binary decision tree: each node is one comparison and each leaf one of the n! possible orderings. A binary tree of height h has at most 2^h leaves, so

$$
2^h \geq n! \implies h \geq \log_2(n!)
$$

and Stirling's approximation gives $\log_2(n!) = \Theta(n \log n)$. Put another way, each comparison yields at most one bit, and you need $\log_2(n!)$ bits to tell the orderings apart.

No comparison sort can beat this in the worst case. Counting, radix and bucket sort get to linear time by not comparing: they read the values themselves, which only works when the values cooperate.

## Comparison sorts

### Bubble sort

Swap adjacent out-of-order elements, pass after pass; each pass carries the largest remaining value to the end.

```typescript collapse={1-4, 14-16}
function bubbleSort(arr: number[]): number[] {
  const n = arr.length
  for (let i = 0; i < n - 1; i++) {
    let swapped = false
    // Inner loop: compare adjacent pairs
    for (let j = 0; j < n - i - 1; j++) {
      if (arr[j] > arr[j + 1]) {
        ;[arr[j], arr[j + 1]] = [arr[j + 1], arr[j]]
        swapped = true
      }
    }
    if (!swapped) break // Optimization: early exit if sorted
  }
  return arr
}
```

O(n²) on average, O(n) on sorted input thanks to the `swapped` flag, O(1) space, stable. Its value is as a teaching example. To check whether an array is sorted, a single loop is clearer.

### Selection sort

Find the minimum of the unsorted part and swap it into place.

```typescript collapse={1-3, 15-17}
function selectionSort(arr: number[]): number[] {
  const n = arr.length
  for (let i = 0; i < n - 1; i++) {
    let minIdx = i
    // Find minimum in unsorted portion
    for (let j = i + 1; j < n; j++) {
      if (arr[j] < arr[minIdx]) {
        minIdx = j
      }
    }
    // Single swap per iteration
    if (minIdx !== i) {
      ;[arr[i], arr[minIdx]] = [arr[minIdx], arr[i]]
    }
  }
  return arr
}
```

Always O(n²) comparisons, O(1) space, and **at most n - 1 swaps**. It is unstable: sorting `[2a, 2b, 1]` swaps `2a` with `1` and yields `[1, 2b, 2a]`.

The few swaps are its one selling point, for cases where a write costs far more than a comparison, such as storage that wears out after a limited number of program/erase cycles. Cycle sort goes further and minimises writes, and in practice both lose to choosing a storage layout that does not mind writes.

### Insertion sort

Grow a sorted prefix by shifting larger elements right and dropping the next one into the gap.

```typescript collapse={1-3, 14-16}
function insertionSort(arr: number[]): number[] {
  const n = arr.length
  for (let i = 1; i < n; i++) {
    const key = arr[i]
    let j = i - 1
    // Shift elements right until correct position found
    while (j >= 0 && arr[j] > key) {
      arr[j + 1] = arr[j]
      j--
    }
    arr[j + 1] = key
  }
  return arr
}
```

O(n + k) time, where k is the number of inversions (out-of-order pairs): linear on nearly sorted data, O(n²) in general. Stable, in place, and **online**, since it can sort elements as they arrive.

It is also what hybrid sorts use for small subarrays. There is no recursion, the inner loop walks memory sequentially, and below a few dozen elements that beats the cleverer algorithms. The exact cutoff depends on the implementation and hardware.

### Merge sort

Split in half, sort each half, merge the two sorted halves.

```typescript collapse={1-10, 18-27}
function mergeSort(arr: number[]): number[] {
  if (arr.length <= 1) return arr

  const mid = Math.floor(arr.length / 2)
  const left = mergeSort(arr.slice(0, mid))
  const right = mergeSort(arr.slice(mid))

  return merge(left, right)
}

function merge(left: number[], right: number[]): number[] {
  const result: number[] = []
  let i = 0,
    j = 0

  // Key: use <= for stability (equal elements from left come first)
  while (i < left.length && j < right.length) {
    if (left[i] <= right[j]) {
      result.push(left[i++])
    } else {
      result.push(right[j++])
    }
  }

  return result.concat(left.slice(i)).concat(right.slice(j))
}
```

O(n log n) in every case and stable, with O(n) extra space. (The version above uses `slice()` for readability and allocates more than it needs to.)

- **Why the buffer?** A simple linear merge writes to a second array so that unread elements are not overwritten. Stability does not strictly require it: block sort and the SymMerge-based `sort.Stable` in Go merge in place, paying with more complex code and more swaps or comparisons.
- **Linked lists** merge by rewiring pointers, with no buffer.
- **External sorting**: when data does not fit in RAM, sort chunks, write them out, then k-way merge. The access is sequential, which disks like. Databases such as PostgreSQL and MySQL use merge-based sorting for large result sets.
- **Bottom-up** merge sort starts from runs of size 1 and doubles, with no recursion.

### Quicksort

Pick a pivot, partition so that smaller elements come before it and larger ones after, then sort both sides.

```typescript collapse={1-10}
function quickSort(arr: number[], low: number = 0, high: number = arr.length - 1): number[] {
  if (low < high) {
    const pivotIdx = partition(arr, low, high)
    quickSort(arr, low, pivotIdx - 1)
    quickSort(arr, pivotIdx + 1, high)
  }
  return arr
}

// Lomuto partition scheme - simpler but ~3× more swaps than Hoare
function partition(arr: number[], low: number, high: number): number {
  const pivot = arr[high]
  let i = low - 1

  for (let j = low; j < high; j++) {
    if (arr[j] < pivot) {
      i++
      ;[arr[i], arr[j]] = [arr[j], arr[i]]
    }
  }
  ;[arr[i + 1], arr[high]] = [arr[high], arr[i + 1]]
  return i + 1
}
```

O(n log n) on average, O(n²) in the worst case, unstable. The stack is O(log n) on average and O(n) in the worst case unless you recurse into the smaller side and loop on the larger one. The Lomuto partition shown here is the easy one to write and makes about three times as many swaps as Hoare's original scheme.

#### Pivot choice

| Strategy | What triggers the worst case | Cost | Notes |
| :--- | :--- | :--- | :--- |
| First or last element | Sorted or reversed input | O(1) | Only as part of a smarter scheme |
| Random | Bad luck, not any particular input | O(1) plus RNG | Sensible default |
| Median of three | Inputs crafted against the three samples | O(1) | Classic `qsort` choice |
| Ninther (median of three medians) | Inputs crafted against nine samples | O(1) | Bentley and McIlroy; pdqsort |
| True median of medians | Nothing | O(n) | Guarantees O(n log n), too slow for general use |

The two cheap defences in code, both feeding the Lomuto `partition` above, which takes its pivot from `high`:

```typescript
// Random pivot: no fixed input can trigger the worst case
function randomizedPartition(arr: number[], low: number, high: number): number {
  const pivotIdx = low + Math.floor(Math.random() * (high - low + 1))
  ;[arr[pivotIdx], arr[high]] = [arr[high], arr[pivotIdx]]
  return partition(arr, low, high)
}

// Median of three: order first, middle and last, then use the middle value
function medianOfThreePartition(arr: number[], low: number, high: number): number {
  const mid = (low + high) >>> 1
  const swap = (i: number, j: number) => ([arr[i], arr[j]] = [arr[j], arr[i]])
  if (arr[low] > arr[mid]) swap(low, mid)
  if (arr[low] > arr[high]) swap(low, high)
  if (arr[mid] > arr[high]) swap(mid, high)
  swap(mid, high) // move the median to where partition expects the pivot
  return partition(arr, low, high)
}
```

#### Duplicates: three-way partitioning

With all-equal keys the Lomuto version above degrades to O(n²). Partitioning into `< pivot`, `== pivot` and `> pivot` (Dijkstra's Dutch national flag) finishes that case in O(n).

```typescript collapse={1-6, 22-25}
function quickSort3Way(arr: number[], low: number, high: number): void {
  if (low >= high) return

  let lt = low // arr[low..lt-1] < pivot
  let gt = high // arr[gt+1..high] > pivot
  let i = low + 1
  const pivot = arr[low]

  // Partition into: <pivot | ==pivot | >pivot
  while (i <= gt) {
    if (arr[i] < pivot) {
      ;[arr[lt], arr[i]] = [arr[i], arr[lt]]
      lt++
      i++
    } else if (arr[i] > pivot) {
      ;[arr[i], arr[gt]] = [arr[gt], arr[i]]
      gt--
    } else {
      i++
    }
  }

  quickSort3Way(arr, low, lt - 1)
  quickSort3Way(arr, gt + 1, high)
}
```

### Heap sort

Build a max-heap, then move the maximum to the end and repair the heap, n times.

```typescript collapse={1-6, 18-31}
function heapSort(arr: number[]): number[] {
  const n = arr.length

  // Build max-heap bottom-up in O(n) time
  for (let i = Math.floor(n / 2) - 1; i >= 0; i--) {
    heapify(arr, n, i)
  }

  // Extract max n times: O(n log n)
  for (let i = n - 1; i > 0; i--) {
    ;[arr[0], arr[i]] = [arr[i], arr[0]]
    heapify(arr, i, 0)
  }

  return arr
}

function heapify(arr: number[], n: number, i: number): void {
  let largest = i
  const left = 2 * i + 1
  const right = 2 * i + 2

  if (left < n && arr[left] > arr[largest]) largest = left
  if (right < n && arr[right] > arr[largest]) largest = right

  if (largest !== i) {
    ;[arr[i], arr[largest]] = [arr[largest], arr[i]]
    heapify(arr, n, largest)
  }
}
```

O(n log n) in every case with O(1) extra space, unstable. Among the classic textbook sorts it is the only one that is both in place and guaranteed O(n log n).

Building the heap bottom-up is O(n), not O(n log n), because most nodes sit near the leaves and have almost nowhere to sink: $\sum_{h=0}^{\log n} \frac{n}{2^{h+1}} \cdot O(h) = O(n)$. The [heaps note](../data-structures/heaps-and-priority-queues.md) goes into this.

## Non-comparison sorts

### Counting sort

Count how often each value occurs, turn the counts into positions with a running sum, then place each element.

```typescript collapse={1-10}
function countingSort(arr: number[]): number[] {
  if (arr.length === 0) return arr

  const max = Math.max(...arr)
  const min = Math.min(...arr)
  const range = max - min + 1
  const count = new Array(range).fill(0)
  const output = new Array(arr.length)

  // Phase 1: Count occurrences - O(n)
  for (const num of arr) {
    count[num - min]++
  }

  // Phase 2: Cumulative counts give final positions - O(k)
  for (let i = 1; i < range; i++) {
    count[i] += count[i - 1]
  }

  // Phase 3: Build output (backwards for stability) - O(n)
  for (let i = arr.length - 1; i >= 0; i--) {
    output[count[arr[i] - min] - 1] = arr[i]
    count[arr[i] - min]--
  }

  return output
}
```

O(n + k) time and space for a value range of k, stable. Walking the input backwards in the last phase is what keeps equal values in order. It is excellent when k is no bigger than n (bytes, exam scores, letters) and hopeless for arbitrary 32-bit integers, where k is 4 billion. (`Math.max(...arr)` also fails on very large arrays, which exceed the argument limit; use a loop there.)

### Radix sort

Sort by one digit at a time with a stable counting sort. LSD (least significant digit first) relies on that stability: each pass preserves the order established by the earlier ones.

```typescript collapse={1-5, 14-37}
// Non-negative integers only
function radixSort(arr: number[]): number[] {
  if (arr.length === 0) return arr

  const max = Math.max(...arr)

  // LSD: sort by each digit position, least significant first
  for (let exp = 1; Math.floor(max / exp) > 0; exp *= 10) {
    countingSortByDigit(arr, exp)
  }

  return arr
}

function countingSortByDigit(arr: number[], exp: number): void {
  const n = arr.length
  const output = new Array(n)
  const count = new Array(10).fill(0)

  for (const num of arr) {
    const digit = Math.floor(num / exp) % 10
    count[digit]++
  }

  for (let i = 1; i < 10; i++) {
    count[i] += count[i - 1]
  }

  for (let i = n - 1; i >= 0; i--) {
    const digit = Math.floor(arr[i] / exp) % 10
    output[count[digit] - 1] = arr[i]
    count[digit]--
  }

  for (let i = 0; i < n; i++) {
    arr[i] = output[i]
  }
}
```

O(d × (n + b)) for d digits in base b, which is linear when d is fixed. The code handles non-negative integers only.

| Variant | Order | Needs stable passes | Good for |
| :--- | :--- | :--- | :--- |
| LSD | Right to left | Yes | Fixed-width integers |
| MSD | Left to right | No | Variable-length strings, early exit |

Why LSD needs stability: after the units pass, `[170, 45, 75, 90]` becomes `[170, 90, 45, 75]`. The tens pass sees a 7 in both 170 and 75, and only a stable sort keeps them in the order the units pass chose. It gives `[45, 170, 75, 90]`, and the hundreds pass finishes the job.

Base 10 is for humans. Base 256 sorts 32-bit keys in 4 passes instead of 10, and 64-bit keys in 8 instead of 20, at the price of a larger count array.

### Bucket sort

Scatter values into buckets by range, sort each bucket, concatenate.

```typescript collapse={1-5, 17-18}
function bucketSort(arr: number[], bucketCount: number = arr.length): number[] {
  if (arr.length === 0) return arr

  const min = Math.min(...arr)
  const max = Math.max(...arr)
  const bucketSize = (max - min) / bucketCount || 1 // 1 when all values are equal
  const buckets: number[][] = Array.from({ length: bucketCount }, () => [])

  // Distribute: O(n)
  for (const num of arr) {
    const idx = Math.floor((num - min) / bucketSize)
    buckets[Math.min(idx, bucketCount - 1)].push(num)
  }

  // Sort + concatenate: O(n) expected if uniform
  return buckets.flatMap((bucket) => insertionSort(bucket))
}
```

With n buckets and uniformly distributed input, each bucket holds about one element and the whole sort is O(n) expected. Skewed input piles everything into a few buckets and it degrades to O(n²). It is stable if the per-bucket sort is and elements are dropped into buckets in input order.

Bucket count is the tuning knob: too few and the per-bucket sorts do the real work, too many and you pay for empty buckets. One bucket per element is the usual starting point for uniform data.

## Why quicksort usually beats heap sort

Both are in place, unstable and O(n log n) on average, and heap sort even has the better worst case. Libraries still build their unstable sorts around quicksort.

**Cache locality.** Partitioning scans the array in order. Heapify jumps from `i` to `2i+1` and `2i+2`, and deep in a large heap those are millions of elements apart, so most steps miss the cache. A miss to main memory costs on the order of hundreds of cycles ([Intel optimization manual](https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html)).

**Less work.** Typical counts for random input ([Sedgewick and Wayne](https://sedgewick.io/books/algorithms/)):

| Operation | Quicksort | Heap sort |
| :--- | :--- | :--- |
| Comparisons | ~1.39 n log₂ n | ~2 n log₂ n |
| Swaps | ~0.23 n log₂ n | ~n log₂ n |

**Branches.** This one is often told wrong. On random data the partition test `arr[j] < pivot` is hard to predict, and the better the pivot, the closer it is to a coin flip. Quicksort's advantage is that the branch can be engineered away: [BlockQuicksort](https://drops.dagstuhl.de/opus/volltexte/2016/6389/) buffers comparison results and swaps in batches, and [pdqsort](https://arxiv.org/abs/2106.05123) builds on it. Heap sort's "which child is larger" is unpredictable too, and much harder to batch.

**The worst case is manageable.** With a random pivot, O(n²) needs a long run of unlucky choices; the expected comparison count is about 1.39 n log₂ n ([quicksort lecture slides](https://www.cs.princeton.edu/courses/archive/fall25/cos226/lectures/23Quicksort.pdf)). And hybrids cap recursion depth and fall back to heap sort.

**The stack barely matters.** About 30 frames for a billion elements, when you recurse into the smaller side.

Heap sort still earns a place when you need a hard O(n log n) bound without a buffer, for example against adversarial input. For top-k, a heap is the right tool, which is a different use of the same structure: keep k elements for O(n log k), or heapify everything and pop k times for O(n + k log n).

## Production hybrids

No serious runtime uses a single textbook algorithm.

### Timsort and Powersort

Tim Peters wrote Timsort for Python in 2002 ([listsort.txt](https://github.com/python/cpython/blob/main/Objects/listsort.txt)). It bets that real data already has ordered stretches:

1. Find natural **runs** (ascending, or descending and then reversed).
2. Extend short runs to a minimum length (`minrun`, 32 to 64) with binary insertion sort.
3. Push runs on a stack and merge neighbours, switching to **galloping** (exponential search) when one run keeps winning.

On random data it behaves like merge sort; on partly sorted data it approaches O(n).

Since Python 3.11, CPython keeps the run detection and galloping but decides which runs to merge next with **Powersort**[^powersort], which gets close to an optimal merge order with a simpler invariant than Timsort's original stack rules.

V8 made the same switch in version 14.9 (2026), [replacing its Timsort merge policy with Powersort](https://github.com/v8/v8/commit/8899b945f6).

[^powersort]: [Munro and Wild, _Nearly-Optimal Mergesorts_](https://arxiv.org/abs/1805.04154); CPython's [listsort.txt](https://github.com/python/cpython/blob/main/Objects/listsort.txt) describes the adoption.

### Introsort

David Musser's introspective sort (1997) runs quicksort, switches to heap sort if recursion goes deeper than about 2 log₂ n, and uses insertion sort for small subarrays (often below about 16 elements). Quicksort's speed, heap sort's guarantee.

### pdqsort and its successors

Orson Peters' pattern-defeating quicksort extends introsort: it detects sorted, reversed and many-equal inputs and handles them in O(n), and uses BlockQuicksort-style branchless partitioning (Go's port [leaves that part out](https://github.com/golang/go/issues/50154)).

- **Go** moved the `sort` package to pdqsort in [Go 1.19](https://go.dev/doc/go1.19#sort), and `slices.Sort`, also pdqsort, arrived in [Go 1.21](https://go.dev/doc/go1.21#slices). The [proposal](https://github.com/golang/go/issues/50154) measured the `sort` change as often faster on common patterns (about 10× on sorted slices), and a generic prototype at about 2 to 60× faster than the old `sort`.
- **Rust** based `sort_unstable` on pdqsort from [RFC 1884 (2017)](https://rust-lang.github.io/rfcs/1884-unstable-sort.html) until [Rust 1.81](https://blog.rust-lang.org/2024/09/05/Rust-1.81.0/) (September 2024). That release brought **ipnsort** (unstable) and **driftsort** (stable), by [Lukas Bergdoll and Orson Peters](https://github.com/Voultapher/sort-research-rs).

### Standard libraries

| Language   | Stable sort                  | Unstable sort                      | Notes                                                                                                             |
| ---------- | ---------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| JavaScript | Tim Sort (V8 ≥ 7.0); Powersort merge policy from V8 14.9 | —                                  | Stability mandated by ES2019 ([V8 blog](https://v8.dev/features/stable-sort), MDN `Array.prototype.sort`)         |
| Python     | Tim Sort + Powersort merge   | —                                  | `list.sort()` / `sorted()`. Powersort merge policy adopted in CPython 3.11; runs and galloping inherited from Timsort |
| Java       | Tim Sort (`Object[]`)        | Dual-Pivot Quicksort (primitives)  | Yaroslavskiy/Bentley/Bloch DPQS for primitives since JDK 7; Tim Sort for `Object[]`                               |
| C++        | Merge Sort (`std::stable_sort`) | Introsort (`std::sort`)         | LLVM's libc++ adopted [BlockQuicksort partitioning](https://reviews.llvm.org/D122780) inside `std::sort` for arithmetic types in 2022 to recover branch-prediction performance |
| Go         | `sort.Stable` (block-merge)  | pdqsort                            | pdqsort in Go 1.19; generic `slices.Sort` in Go 1.21                                                              |
| Rust       | driftsort (1.81+)            | ipnsort (1.81+)                    | Replaced Timsort-derived `sort` and pdqsort-based `sort_unstable` in Rust 1.81 (Sept 2024)                        |

### Parallel sorting

- **Merge sort** parallelises naturally: the halves are independent.
- **Quicksort** can sort partitions in parallel, with balance at the mercy of the pivots.
- **Sample sort** picks splitters from a sample, sends each range to a processor and sorts locally. It is the usual shape for distributed sorting.
- **Bitonic sort** does more comparisons, O(n log² n), but its fixed pattern suits GPUs: O(log² n) parallel steps.

## Choosing a sort

| Algorithm | Best | Average | Worst | Space | Stable | Adaptive |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Bubble | O(n) | O(n²) | O(n²) | O(1) | Yes | Yes |
| Selection | O(n²) | O(n²) | O(n²) | O(1) | No | No |
| Insertion | O(n) | O(n²) | O(n²) | O(1) | Yes | Yes |
| Merge | O(n log n) | O(n log n) | O(n log n) | O(n) | Yes | No |
| Quicksort | O(n log n) | O(n log n) | O(n²) | O(log n) avg | No | No |
| Heap | O(n log n) | O(n log n) | O(n log n) | O(1) | No | No |
| Counting | O(n + k) | O(n + k) | O(n + k) | O(n + k) | Yes | n/a |
| Radix | O(dn) | O(dn) | O(dn) | O(n + b) | Yes | n/a |
| Bucket | O(n) | O(n) | O(n²) | O(n + k) | If the bucket sort is | n/a |

```mermaid
%% Diagram: Sorting Algorithm Selection Decision Tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    START["Need to sort"] --> Q1{"Data type?"}

    Q1 -->|"Integers, k ≤ n"| COUNTING["Counting Sort<br/>O(n + k)"]
    Q1 -->|"Fixed-width<br/>ints / strings"| RADIX["Radix Sort<br/>O(d × n)"]
    Q1 -->|"Uniform floats<br/>in [0,1)"| BUCKET["Bucket Sort<br/>O(n) expected"]
    Q1 -->|"General<br/>comparable"| Q2{"Stability<br/>needed?"}

    Q2 -->|"Yes"| Q3{"Container?"}
    Q2 -->|"No"| Q4{"O(n log n)<br/>worst case<br/>required?"}

    Q3 -->|"Linked list"| MERGE["Merge Sort<br/>O(1) extra for lists"]
    Q3 -->|"Array, n ≤ 32"| INSERT["Insertion Sort"]
    Q3 -->|"Array, n > 32"| TIM["Tim Sort / Powersort<br/>(stable default)"]

    Q4 -->|"Yes, O(1) space"| HEAP["Heap Sort"]
    Q4 -->|"Yes, O(n) ok"| MERGE
    Q4 -->|"No, fastest avg"| PDQ["pdqsort / ipnsort<br/>(unstable default)"]
```

*Data type first, then stability, then worst-case needs. The leaves are defaults.*

If none of the special cases applies, call your language's sort. Reach for something else only after a profile says the sort is the problem.

"Adaptive" means it gets faster on input that is already partly sorted.

## References

- [Introduction to Algorithms (CLRS), 4th Edition](https://mitpress.mit.edu/9780262046305/introduction-to-algorithms/) - Chapter 8.1: Comparison sort lower bound proofs; Chapter 7: Quicksort; Chapter 6: Heapsort
- [Algorithms, 4th Edition (Sedgewick & Wayne)](https://sedgewick.io/books/algorithms/) - Chapters 2.1-2.4: Sorting implementations with empirical analysis
- [The Art of Computer Programming, Vol. 3: Sorting and Searching](https://www-cs-faculty.stanford.edu/~knuth/taocp.html) - Knuth's definitive reference
- [Pattern-defeating Quicksort (pdqsort)](https://arxiv.org/abs/2106.05123) — Orson Peters' algorithm combining Quick Sort, Heap Sort, and pattern detection
- [Timsort (Wikipedia)](https://en.wikipedia.org/wiki/Timsort) and [`Objects/listsort.txt`](https://github.com/python/cpython/blob/main/Objects/listsort.txt) — Tim Peters' design notes, including the Powersort merge strategy
- [BlockQuicksort: How Branch Mispredictions don't affect Quicksort (Edelkamp & Weiß, 2016)](https://drops.dagstuhl.de/opus/volltexte/2016/6389/) — branchless partitioning used inside pdqsort
- [Nearly-Optimal Mergesorts: Powersort and Peeksort (Munro & Wild, 2018)](https://arxiv.org/abs/1805.04154) — the merge policy CPython 3.11 adopted
- [Introsort (Wikipedia)](https://en.wikipedia.org/wiki/Introsort) — David Musser's 1997 introspective sort combining Quick Sort and Heap Sort
- [Engineering a Sort Function (Bentley & McIlroy, 1993)](https://cs.fit.edu/~pkc/classes/writing/samples/bentley93engineering.pdf) — origin of the median-of-three / ninther / 3-way-partition tooling that production sorts inherit
- [V8: Stable `Array.prototype.sort`](https://v8.dev/features/stable-sort) — ECMAScript 2019 stability mandate
- [V8: Getting things sorted](https://v8.dev/blog/array-sort) — V8 7.0 / Chrome 70 Tim Sort implementation
- [V8 commit: TimSort → PowerSort](https://github.com/v8/v8/commit/8899b945f6) — the 2026 merge-policy switch (V8 14.9)
- [Go 1.19 release notes](https://go.dev/doc/go1.19#sort) and [Go 1.21 `slices` package](https://go.dev/doc/go1.21#slices) — pdqsort adoption timeline
- [pdqsort reference implementation](https://github.com/orlp/pdqsort)
- [Rust 1.81 release notes](https://blog.rust-lang.org/2024/09/05/Rust-1.81.0/) and [Voultapher/sort-research-rs `driftsort` write-up](https://github.com/Voultapher/sort-research-rs/blob/main/writeup/driftsort_introduction/text.md) — driftsort + ipnsort replacing Timsort + pdqsort
- [LLVM libc++ `std::sort` change to BlockQuicksort partitioning](https://reviews.llvm.org/D122780) — modern C++ unstable sort pipeline
- [Intel 64 and IA-32 Architectures Optimization Reference Manual](https://www.intel.com/content/www/us/en/developer/articles/technical/intel-sdm.html): cache behaviour and memory latency
