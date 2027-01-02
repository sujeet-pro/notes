---
title: "Search Algorithms: Linear, Binary, and Graph Traversal"
description: "Search algorithms from linear and binary search through BFS, DFS, Dijkstra, and A* — with TypeScript implementations, complexity analysis, and guidance on choosing the right algorithm based on data structure and search goal."
date: 2026-03-01
lastVerified: 2027-01-02
tags: [algorithms, "data-structures", "computer-science"]
---
# Search Algorithms: Linear, Binary, and Graph Traversal

Pick a search algorithm by reading two cues: how the data is organised, and what the search must return. This guide walks the common options (linear, jump, binary, interpolation, exponential, ternary, BFS, DFS, bidirectional BFS, Dijkstra, A\*) with TypeScript implementations, complexity bounds, and the trade-off that decides each one.

## The two questions

Is the data a sequence or a graph? Then: is the sequence sorted, and do the graph's edges have weights?

```mermaid
%% Diagram: Core mental model — data structure plus goal determine the algorithm
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Q["What are you searching?"]
    Q --> A["Array"]
    Q --> G["Graph"]

    A --> AS{"Sorted?"}
    AS -->|No| LS["Linear<br/>O(n)"]
    AS -->|Yes| BS["Binary<br/>O(log n)"]

    G --> GW{"Edge weights?"}
    GW -->|None — shortest path| BFS["BFS"]
    GW -->|None — any path| DFS["DFS"]
    GW -->|Non-negative| D["Dijkstra"]
    GW -->|Non-negative + heuristic| ASTAR["A*"]
    GW -->|Negative edges| BF["Bellman-Ford"]
```

*Data structure first (array or graph), then sortedness or edge weights. Those two questions choose the algorithm.*

Behind the choice sit four trade-offs:

| Trade-off | One side | Other side | Choose the second when |
| :--- | :--- | :--- | :--- |
| Preprocessing or query time | Linear search: no preparation, O(n) per query | Binary search: O(n log n) to sort, then O(log n) | You will query more than a few times |
| Memory or shortest paths | DFS: memory grows with depth | BFS: memory grows with frontier width | You need the fewest hops |
| Guaranteed or average speed | Binary search: O(log n) always | Interpolation: O(log log n) on average | Keys are close to uniformly distributed |
| Uninformed or informed | Dijkstra: expands in cost order | A\*: pulled towards the goal | You can estimate the remaining cost |

On preprocessing: sorting once and then running k binary searches costs O(n log n + k log n), against O(kn) for k linear scans. Sorting wins once k is larger than roughly log n. If you only need exact-match lookups, a hash table is usually the better index ([below](#hash-lookup-the-non-search)).

## Searching arrays

### Linear search

Check every element until you find the target or run out. It needs nothing from the data, which makes it the only option for unsorted input without an index, and the natural one for linked lists, custom predicates and short arrays. O(n) time, O(1) space.

```typescript
function linearSearch<T>(arr: T[], target: T): number {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === target) {
      return i
    }
  }
  return -1 // Not found
}

// Variant: With custom comparator
function linearSearchCustom<T>(arr: T[], predicate: (item: T) => boolean): number {
  for (let i = 0; i < arr.length; i++) {
    if (predicate(arr[i])) {
      return i
    }
  }
  return -1
}

// Variant: Find all occurrences
function linearSearchAll<T>(arr: T[], target: T): number[] {
  const indices: number[] = []
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === target) {
      indices.push(i)
    }
  }
  return indices
}
```

Three small tricks:

- On sorted data, stop as soon as an element exceeds the target.
- A **sentinel** (put the target at the end) removes the bounds check from the loop ([Knuth, TAOCP vol. 3 §6.1](https://www-cs-faculty.stanford.edu/~knuth/taocp.html)).
- **Move-to-front** (shift each hit to the start) speeds up later searches when a few keys are asked for again and again. It reorders the data.

```typescript
// Sentinel optimization
function sentinelLinearSearch(arr: number[], target: number): number {
  const n = arr.length
  if (n === 0) return -1
  const last = arr[n - 1]
  arr[n - 1] = target // Place sentinel

  let i = 0
  while (arr[i] !== target) {
    i++
  }

  arr[n - 1] = last // Restore last element

  if (i < n - 1 || arr[n - 1] === target) {
    return i
  }
  return -1
}
```

### Jump search

On a sorted array, jump ahead in fixed blocks until a block's last element reaches the target, then scan that block.

```typescript
function jumpSearch(arr: number[], target: number): number {
  const n = arr.length
  const blockSize = Math.floor(Math.sqrt(n))
  let step = blockSize
  let prev = 0

  // Jump to find the block
  while (arr[Math.min(step, n) - 1] < target) {
    prev = step
    step += blockSize
    if (prev >= n) return -1
  }

  // Linear search within the block
  while (arr[prev] < target) {
    prev++
    if (prev === Math.min(step, n)) return -1
  }

  if (arr[prev] === target) return prev
  return -1
}
```

With block size b there are at most n/b jumps and b - 1 scan steps. The sum is smallest at b = √n, giving O(√n) time and O(1) space. That is far worse than binary search on probe count. Its one advantage is the access pattern: it moves forwards and rewinds at most once, which matters where stepping backwards is expensive.

### Binary search

Compare with the middle element and keep the half that can still hold the target. Sorted input required; O(log n) time, O(1) space iteratively and O(log n) recursively.

```typescript
// Iterative implementation
function binarySearch(arr: number[], target: number): number {
  let left = 0
  let right = arr.length - 1

  while (left <= right) {
    const mid = left + Math.floor((right - left) / 2)

    if (arr[mid] === target) {
      return mid
    } else if (arr[mid] < target) {
      left = mid + 1
    } else {
      right = mid - 1
    }
  }

  return -1 // Not found
}

// Recursive implementation
function binarySearchRecursive(
  arr: number[],
  target: number,
  left: number = 0,
  right: number = arr.length - 1,
): number {
  if (left > right) return -1

  const mid = left + Math.floor((right - left) / 2)

  if (arr[mid] === target) return mid
  if (arr[mid] < target) {
    return binarySearchRecursive(arr, target, mid + 1, right)
  }
  return binarySearchRecursive(arr, target, left, mid - 1)
}
```

Three details cause most of the bugs:

1. **Midpoint overflow.** In fixed-width integer languages `(left + right) / 2` can overflow.
2. **Loop condition and updates must match.** With a closed range `[left, right]` use `<=` and move to `mid ± 1`.
3. **No progress.** `left = mid` with a floor midpoint loops forever on a two-element range.

```typescript
// ❌ WRONG: Integer overflow (in languages with fixed-size integers)
const mid = Math.floor((left + right) / 2)

// ✅ CORRECT
const mid = left + Math.floor((right - left) / 2)

// ❌ WRONG: Infinite loop when target not found
while (left < right) {
  // ...
  left = mid // or right = mid
}

// ✅ CORRECT
while (left <= right) {
  // ...
  left = mid + 1 // or right = mid - 1
}
```

You meet it in B-tree node lookups, C's `bsearch()` and Java's `Arrays.binarySearch()`, and in [git bisect](https://git-scm.com/docs/git-bisect), which searches commit history for the change that introduced a bug.

Skip it when the data is unsorted and will be searched only once or twice, or when it changes so often that keeping it sorted costs more than scanning. Mind hidden linear work too: building a key array with `users.map((u) => u.id)` just to search it is already O(n).

### Lower and upper bound

Often the question is not "is it there?" but "where does it start?". `lowerBound` returns the first position not smaller than the target; `upperBound` the first position greater than it. Together they give first and last occurrence, counts, and range queries (everything in [a, b]). A consistent-hashing ring lookup is a lower bound with wrap-around.

```typescript
function lowerBound(arr: number[], target: number): number {
  let left = 0
  let right = arr.length

  while (left < right) {
    const mid = left + Math.floor((right - left) / 2)
    if (arr[mid] < target) {
      left = mid + 1
    } else {
      right = mid // Don't eliminate mid, it could be the answer
    }
  }

  return left
}

// Find first occurrence
function findFirstOccurrence(arr: number[], target: number): number {
  const idx = lowerBound(arr, target)
  if (idx < arr.length && arr[idx] === target) {
    return idx
  }
  return -1
}
```

```typescript
function upperBound(arr: number[], target: number): number {
  let left = 0
  let right = arr.length

  while (left < right) {
    const mid = left + Math.floor((right - left) / 2)
    if (arr[mid] <= target) {
      left = mid + 1
    } else {
      right = mid
    }
  }

  return left
}

// Find last occurrence
function findLastOccurrence(arr: number[], target: number): number {
  const idx = upperBound(arr, target) - 1
  if (idx >= 0 && arr[idx] === target) {
    return idx
  }
  return -1
}

// Count occurrences in O(log n)
function countOccurrences(arr: number[], target: number): number {
  const first = lowerBound(arr, target)
  const last = upperBound(arr, target)
  return last - first
}
```

A range query is the two bounds together:

```typescript
// All values in [min, max] from a sorted array: O(log n + matches)
function valuesInRange(sorted: number[], min: number, max: number): number[] {
  return sorted.slice(lowerBound(sorted, min), upperBound(sorted, max))
}
```

### Rotated sorted array

A sorted array rotated at an unknown pivot still has one sorted half around any midpoint. Test whether the target falls inside that half and recurse accordingly.

> [!NOTE]
> The implementation below assumes **distinct** elements. With duplicates, the `arr[left] <= arr[mid]` test stops uniquely identifying the sorted half (e.g. `[1, 0, 1, 1, 1]`), and worst-case time degrades to O(n). The standard fix is to advance `left` and decrement `right` when the left, middle, and right values are all equal — see [LeetCode 81: Search in Rotated Sorted Array II](https://leetcode.com/problems/search-in-rotated-sorted-array-ii/).

```typescript
function searchRotated(arr: number[], target: number): number {
  let left = 0
  let right = arr.length - 1

  while (left <= right) {
    const mid = left + Math.floor((right - left) / 2)

    if (arr[mid] === target) return mid

    // Determine which half is sorted
    if (arr[left] <= arr[mid]) {
      // Left half is sorted
      if (target >= arr[left] && target < arr[mid]) {
        right = mid - 1
      } else {
        left = mid + 1
      }
    } else {
      // Right half is sorted
      if (target > arr[mid] && target <= arr[right]) {
        left = mid + 1
      } else {
        right = mid - 1
      }
    }
  }

  return -1
}
```

### Interpolation search

Like binary search, but guess the position from the values, the way you open a phone book near the back for "W". On uniformly drawn keys it takes O(log log n) probes on average, proved by [Perl, Itai and Avni (1978)](https://csaws.cs.technion.ac.il/~itai/publications/Algorithms/p550-perl.pdf) and extended to broader distributions by [Willard (1985)](https://doi.org/10.1137/0214071). On skewed data it degrades to O(n) ([summary](https://en.wikipedia.org/wiki/Interpolation_search)).

```typescript
function interpolationSearch(arr: number[], target: number): number {
  let left = 0
  let right = arr.length - 1

  while (left <= right && target >= arr[left] && target <= arr[right]) {
    // Equal endpoints (one element, or all duplicates) would divide by zero
    if (arr[left] === arr[right]) {
      return arr[left] === target ? left : -1
    }

    // Interpolate position
    const pos = left + Math.floor(((target - arr[left]) * (right - left)) / (arr[right] - arr[left]))

    if (arr[pos] === target) {
      return pos
    } else if (arr[pos] < target) {
      left = pos + 1
    } else {
      right = pos - 1
    }
  }

  return -1
}
```

### Exponential search

Double a bound until it passes the target, then binary search the last interval. It needs no known length, and costs O(log i) where i is the target's position, so it also beats plain binary search when the answer is near the front. The same gallop can run backwards from the tail of a log when the target is probably recent. [Bentley and Yao (1976)](https://www.sciencedirect.com/science/article/pii/0020019076900715) analysed it for unbounded sorted search. Timsort's "galloping" merge uses the same idea ([listsort.txt](https://github.com/python/cpython/blob/main/Objects/listsort.txt)).

```typescript
function exponentialSearch(arr: number[], target: number): number {
  const n = arr.length

  // If target is at first position
  if (arr[0] === target) return 0

  // Find range for binary search by repeated doubling
  let bound = 1
  while (bound < n && arr[bound] < target) {
    bound *= 2
  }

  // Binary search in the found range [bound/2, min(bound, n-1)]
  const left = Math.floor(bound / 2)
  const right = Math.min(bound, n - 1)
  return binarySearchRange(arr, target, left, right)
}

function binarySearchRange(arr: number[], target: number, left: number, right: number): number {
  while (left <= right) {
    const mid = left + Math.floor((right - left) / 2)
    if (arr[mid] === target) return mid
    if (arr[mid] < target) left = mid + 1
    else right = mid - 1
  }
  return -1
}
```

### Binary search on the answer

Binary search does not need an array. If a yes/no check is monotonic (false up to some point, true afterwards), search the space of answers. Typical shapes: the smallest capacity that finishes in D days, the fewest machines that meet a deadline.

```typescript
// Example: Find minimum capacity to ship packages in D days
function shipWithinDays(weights: number[], days: number): number {
  // Can we ship with given capacity?
  function canShip(capacity: number): boolean {
    let daysNeeded = 1
    let currentLoad = 0

    for (const weight of weights) {
      if (currentLoad + weight > capacity) {
        daysNeeded++
        currentLoad = weight
        if (daysNeeded > days) return false
      } else {
        currentLoad += weight
      }
    }

    return true
  }

  // Binary search on capacity
  let left = Math.max(...weights) // Minimum possible
  let right = weights.reduce((a, b) => a + b, 0) // Maximum possible

  while (left < right) {
    const mid = left + Math.floor((right - left) / 2)
    if (canShip(mid)) {
      right = mid // Try smaller capacity
    } else {
      left = mid + 1 // Need larger capacity
    }
  }

  return left
}

// Example: Find square root
function sqrt(x: number, precision: number = 1e-6): number {
  let left = 0
  let right = Math.max(1, x) // For 0 < x < 1 the root is larger than x

  // Relative tolerance: near 1e10, adjacent doubles are already more than 1e-6 apart
  while (right - left > precision * Math.max(1, left)) {
    const mid = (left + right) / 2
    if (mid * mid <= x) {
      left = mid
    } else {
      right = mid
    }
  }

  return left
}
```

### Ternary search

For a function with a single peak, compare two interior points and discard the third that cannot contain the maximum. The function must be **strictly** unimodal: a flat stretch gives no direction. Each round keeps two thirds of the range. For a minimum, flip the comparison.

```typescript
// Find maximum of unimodal function
function ternarySearchMax(f: (x: number) => number, left: number, right: number, iterations: number = 200): number {
  // A fixed count: an absolute epsilon can be smaller than the float spacing and never terminate
  for (let i = 0; i < iterations; i++) {
    const mid1 = left + (right - left) / 3
    const mid2 = right - (right - left) / 3

    if (f(mid1) < f(mid2)) {
      left = mid1
    } else {
      right = mid2
    }
  }

  return (left + right) / 2
}

// For discrete arrays (unimodal peak finding)
function findPeakElement(arr: number[]): number {
  let left = 0
  let right = arr.length - 1

  while (left < right) {
    const mid = left + Math.floor((right - left) / 2)

    if (arr[mid] < arr[mid + 1]) {
      left = mid + 1 // Peak is on the right
    } else {
      right = mid // Peak is on the left or at mid
    }
  }

  return left
}
```

`findPeakElement` above is really a binary search on the slope. On discrete data that is the better tool.

## Searching graphs

Graph search explores from a start node, and the algorithms differ mainly in **which frontier node they expand next**: oldest (BFS), newest (DFS), cheapest so far (Dijkstra), or cheapest estimated total (A\*).

### Representation

```typescript
// Adjacency List (most common)
type Graph = Map<number, number[]>

function createGraph(edges: [number, number][]): Graph {
  const graph = new Map<number, number[]>()
  for (const [u, v] of edges) {
    if (!graph.has(u)) graph.set(u, [])
    if (!graph.has(v)) graph.set(v, [])
    graph.get(u)!.push(v)
    // For undirected graph, also add: graph.get(v)!.push(u)
  }
  return graph
}

// Example: Social network, web pages, road networks
```

### Breadth-first search

Visit all neighbours before going a level deeper, using a FIFO queue. The first time BFS reaches a node is along a path with the fewest edges. O(V + E) time, O(V) space, complete, and optimal for unweighted graphs.

```typescript collapse={19-67}
function bfs(graph: Graph, start: number): void {
  const visited = new Set<number>()
  const queue: number[] = [start]
  visited.add(start)

  while (queue.length > 0) {
    const node = queue.shift()! // Dequeue (shift() can be O(n); use a head index on large graphs)
    console.log(node) // Process node

    for (const neighbor of graph.get(node) || []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor)
        queue.push(neighbor) // Enqueue
      }
    }
  }
}

// Find shortest path in unweighted graph
function bfsShortestPath(graph: Graph, start: number, end: number): number[] | null {
  const visited = new Set<number>()
  const queue: [number, number[]][] = [[start, [start]]]
  visited.add(start)

  while (queue.length > 0) {
    const [node, path] = queue.shift()!

    if (node === end) return path

    for (const neighbor of graph.get(node) || []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor)
        queue.push([neighbor, [...path, neighbor]])
      }
    }
  }

  return null // No path found
}

// Level-order traversal with distance tracking
function bfsWithDistance(graph: Graph, start: number): Map<number, number> {
  const distances = new Map<number, number>()
  const queue: [number, number][] = [[start, 0]]
  distances.set(start, 0)

  while (queue.length > 0) {
    const [node, dist] = queue.shift()!

    for (const neighbor of graph.get(node) || []) {
      if (!distances.has(neighbor)) {
        distances.set(neighbor, dist + 1)
        queue.push([neighbor, dist + 1])
      }
    }
  }

  return distances
}
```

Typical uses: degrees of separation, crawling outward from seed pages, flood fill, and tracing reachable objects in a garbage collector. Because every node in one frontier can be expanded independently, level-synchronous BFS is also the usual way to parallelise graph traversal. Google's Pregel applied the level-at-a-time model to large graphs (its open-source counterpart, Apache Giraph, was [retired in 2023](https://attic.apache.org/projects/giraph.html)).

In JavaScript the same shape pays off when listing neighbours is I/O, as in a crawler. Each level is fetched concurrently, and a depth limit bounds the search:

```typescript
async function crawlByLevel<T>(start: T, neighbors: (node: T) => Promise<T[]>, maxDepth: number): Promise<Set<T>> {
  const visited = new Set<T>([start])
  let frontier = [start]

  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const results = await Promise.all(frontier.map(neighbors))
    frontier = []
    for (const next of results.flat()) {
      // Mark on discovery so a node is queued only once
      if (!visited.has(next)) {
        visited.add(next)
        frontier.push(next)
      }
    }
  }
  return visited
}
```

`Promise.all` starts every fetch in the level at once and rejects on the first failure, so a real crawler adds a concurrency limit and per-request error handling. It does not speed up CPU-bound work; that needs workers.

### Depth-first search

Follow one branch to its end before backtracking, using recursion or a stack. O(V + E) time. It needs a visited set (O(V)) plus the current path. Complete on finite graphs, but it says nothing about shortest paths. Its strength is structure: cycle detection, topological sorting, connected components and backtracking.

```typescript collapse={17-39, 62-119}
// Recursive DFS
function dfsRecursive(graph: Graph, node: number, visited: Set<number> = new Set()): void {
  if (visited.has(node)) return

  visited.add(node)
  console.log(node) // Process node

  for (const neighbor of graph.get(node) || []) {
    dfsRecursive(graph, neighbor, visited)
  }
}

// Iterative DFS using explicit stack
function dfsIterative(graph: Graph, start: number): void {
  const visited = new Set<number>()
  const stack: number[] = [start]

  while (stack.length > 0) {
    const node = stack.pop()!

    if (visited.has(node)) continue

    visited.add(node)
    console.log(node) // Process node

    // Add neighbors in reverse order for same order as recursive
    const neighbors = graph.get(node) || []
    for (let i = neighbors.length - 1; i >= 0; i--) {
      if (!visited.has(neighbors[i])) {
        stack.push(neighbors[i])
      }
    }
  }
}

// Find path using DFS
function dfsPath(
  graph: Graph,
  start: number,
  end: number,
  visited: Set<number> = new Set(),
  path: number[] = [],
): number[] | null {
  visited.add(start)
  path.push(start)

  if (start === end) return path

  for (const neighbor of graph.get(start) || []) {
    if (!visited.has(neighbor)) {
      const result = dfsPath(graph, neighbor, end, visited, path)
      if (result) return result
    }
  }

  path.pop() // Backtrack
  return null
}

// Detect cycle in directed graph
function hasCycleDFS(graph: Graph): boolean {
  const visited = new Set<number>()
  const recStack = new Set<number>() // Nodes in current path

  function dfs(node: number): boolean {
    visited.add(node)
    recStack.add(node)

    for (const neighbor of graph.get(node) || []) {
      if (!visited.has(neighbor)) {
        if (dfs(neighbor)) return true
      } else if (recStack.has(neighbor)) {
        return true // Back edge found - cycle detected
      }
    }

    recStack.delete(node) // Remove from recursion stack
    return false
  }

  for (const node of graph.keys()) {
    if (!visited.has(node)) {
      if (dfs(node)) return true
    }
  }

  return false
}

// Topological sort using DFS
function topologicalSort(graph: Graph): number[] {
  const visited = new Set<number>()
  const stack: number[] = []

  function dfs(node: number): void {
    visited.add(node)

    for (const neighbor of graph.get(node) || []) {
      if (!visited.has(neighbor)) {
        dfs(neighbor)
      }
    }

    stack.push(node) // Add after visiting all descendants
  }

  for (const node of graph.keys()) {
    if (!visited.has(node)) {
      dfs(node)
    }
  }

  return stack.reverse()
}
```

`topologicalSort` assumes the graph is acyclic; run the cycle check first if you cannot promise that. Deep graphs can overflow the call stack, which is when the iterative form earns its keep.

```mermaid
%% Diagram: BFS vs DFS visit order on the same tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph BFS["BFS — level order: 1, 2, 3, 4, 5, 6"]
        direction TB
        B1((1))
        B2((2))
        B3((3))
        B4((4))
        B5((5))
        B6((6))
        B1 --> B2
        B1 --> B3
        B2 --> B4
        B2 --> B5
        B3 --> B6
    end

    subgraph DFS["DFS — preorder: 1, 2, 4, 5, 3, 6"]
        direction TB
        D1((1))
        D2((2))
        D3((3))
        D4((4))
        D5((5))
        D6((6))
        D1 --> D2
        D1 --> D3
        D2 --> D4
        D2 --> D5
        D3 --> D6
    end
```

*Visit order on the same six-node tree: BFS goes by level (1, 2, 3, 4, 5, 6), DFS goes deep first (1, 2, 4, 5, 3, 6).*

Memory follows the same split: BFS holds a whole frontier, which scales with the tree's _width_, while DFS holds the current root-to-leaf path, which scales with its _height_.

### Iterative deepening

Run depth-limited DFS with limits 0, 1, 2 and so on. You get BFS's shortest-path guarantee with path-sized memory, and repeating the shallow levels costs little on trees because the deepest level dominates: O(b^d) time, O(d) space for branching factor b and depth d ([Korf, 1985](https://cse.sc.edu/~mgv/csce580sp15/gradPres/korf_IDAStar_1985.pdf)). On general graphs, remembering only the current path means nodes reachable by many routes are explored many times.

```typescript
function iddfs(graph: Graph, start: number, target: number): boolean {
  // A simple path has fewer than graph.size edges, so stop there if unreachable
  for (let maxDepth = 0; maxDepth < graph.size; maxDepth++) {
    const visited = new Set<number>()
    if (dfsLimited(graph, start, target, maxDepth, visited)) {
      return true
    }
  }
  return false
}

function dfsLimited(graph: Graph, node: number, target: number, depth: number, visited: Set<number>): boolean {
  if (node === target) return true
  if (depth === 0) return false

  visited.add(node)

  for (const neighbor of graph.get(node) || []) {
    if (!visited.has(neighbor)) {
      if (dfsLimited(graph, neighbor, target, depth - 1, visited)) {
        return true
      }
    }
  }

  visited.delete(node) // Track only the current path: O(depth) space
  return false
}
```

### Bidirectional BFS

When both endpoints are known, search from each and stop where they meet. Two searches of depth d/2 are much smaller than one of depth d: O(b^(d/2)) instead of O(b^d). For b = 10 and d = 6 that is about 2,000 nodes instead of 1,000,000 ([Russell and Norvig, AIMA 3rd ed. §3.4.6](https://aima.cs.berkeley.edu/)). The code below assumes an undirected graph; a directed one needs reverse edges for the backward search.

```typescript
function bidirectionalSearch(graph: Graph, start: number, end: number): number[] | null {
  if (start === end) return [start]

  // BFS from start
  const visitedStart = new Map<number, number>([[start, -1]])
  const queueStart: number[] = [start]

  // BFS from end (for undirected graph or if we have reverse edges)
  const visitedEnd = new Map<number, number>([[end, -1]])
  const queueEnd: number[] = [end]

  while (queueStart.length > 0 || queueEnd.length > 0) {
    // Expand from start
    if (queueStart.length > 0) {
      const intersect = bfsStep(graph, queueStart, visitedStart, visitedEnd)
      if (intersect !== null) {
        return reconstructPath(visitedStart, visitedEnd, intersect)
      }
    }

    // Expand from end
    if (queueEnd.length > 0) {
      const intersect = bfsStep(graph, queueEnd, visitedEnd, visitedStart)
      if (intersect !== null) {
        return reconstructPath(visitedStart, visitedEnd, intersect)
      }
    }
  }

  return null // No path found
}

function bfsStep(
  graph: Graph,
  queue: number[],
  visited: Map<number, number>,
  otherVisited: Map<number, number>,
): number | null {
  // Expand one whole level, so the first meeting point lies on a shortest path
  for (let remaining = queue.length; remaining > 0; remaining--) {
    const node = queue.shift()!

    for (const neighbor of graph.get(node) || []) {
      if (!visited.has(neighbor)) {
        visited.set(neighbor, node) // Record the parent before checking for a meeting
        if (otherVisited.has(neighbor)) {
          return neighbor
        }
        queue.push(neighbor)
      }
    }
  }

  return null
}

function reconstructPath(
  visitedStart: Map<number, number>,
  visitedEnd: Map<number, number>,
  intersect: number,
): number[] {
  // Build path from start to intersect
  const pathStart: number[] = []
  let node: number | undefined = intersect
  while (node !== undefined) {
    pathStart.unshift(node)
    node = visitedStart.get(node)
    if (node === -1) break
  }

  // Build path from intersect to end
  const pathEnd: number[] = []
  node = visitedEnd.get(intersect)
  while (node !== undefined && node !== -1) {
    pathEnd.push(node)
    node = visitedEnd.get(node)
  }

  return [...pathStart, ...pathEnd]
}
```

### Dijkstra

BFS for weighted edges: always expand the unvisited node with the smallest known distance, taken from a priority queue. Edge weights must be non-negative; with negative ones use [Bellman-Ford](https://en.wikipedia.org/wiki/Bellman%E2%80%93Ford_algorithm). The code keeps the queue as a sorted array to stay short; use a heap in anything real.

```typescript
interface Edge {
  to: number
  weight: number
}

type WeightedGraph = Map<number, Edge[]>

function dijkstra(graph: WeightedGraph, start: number): Map<number, number> {
  const distances = new Map<number, number>()
  const visited = new Set<number>()

  // Teaching shortcut: sorted array used as the priority queue.
  // Swap in a binary heap to reach the usual O((V + E) log V) complexity.
  const pq: [number, number][] = [[0, start]]
  distances.set(start, 0)

  while (pq.length > 0) {
    // Get node with minimum distance
    pq.sort((a, b) => a[0] - b[0])
    const [currentDist, node] = pq.shift()!

    if (visited.has(node)) continue
    visited.add(node)

    for (const { to: neighbor, weight } of graph.get(node) || []) {
      const newDist = currentDist + weight
      const oldDist = distances.get(neighbor) ?? Infinity

      if (newDist < oldDist) {
        distances.set(neighbor, newDist)
        pq.push([newDist, neighbor])
      }
    }
  }

  return distances
}

// Dijkstra with path reconstruction
function dijkstraWithPath(
  graph: WeightedGraph,
  start: number,
  end: number,
): { distance: number; path: number[] } | null {
  const distances = new Map<number, number>()
  const previous = new Map<number, number>()
  const visited = new Set<number>()
  const pq: [number, number][] = [[0, start]]

  distances.set(start, 0)

  while (pq.length > 0) {
    pq.sort((a, b) => a[0] - b[0])
    const [currentDist, node] = pq.shift()!

    if (node === end) {
      // Reconstruct path
      const path: number[] = []
      let current: number | undefined = end
      while (current !== undefined) {
        path.unshift(current)
        current = previous.get(current)
      }
      return { distance: currentDist, path }
    }

    if (visited.has(node)) continue
    visited.add(node)

    for (const { to: neighbor, weight } of graph.get(node) || []) {
      const newDist = currentDist + weight
      const oldDist = distances.get(neighbor) ?? Infinity

      if (newDist < oldDist) {
        distances.set(neighbor, newDist)
        previous.set(neighbor, node)
        pq.push([newDist, neighbor])
      }
    }
  }

  return null // No path found
}
```

With a binary heap the running time is [O((V + E) log V)](https://en.wikipedia.org/wiki/Dijkstra%27s_algorithm). A Fibonacci heap improves it to O(E + V log V), the Fredman–Tarjan bound, which is optimal if the algorithm must also output vertices in distance order. It is not a lower bound for shortest paths in general: [Duan et al. (2025)](https://arxiv.org/abs/2504.17033) give a deterministic O(E log^(2/3) V) algorithm for directed graphs with non-negative real weights, which is faster on sparse graphs. The [OSPF routing protocol](https://datatracker.ietf.org/doc/html/rfc2328) computes its routes with Dijkstra.

### A\*

Dijkstra with a sense of direction. Order the queue by `f(n) = g(n) + h(n)`: the cost so far plus a heuristic estimate of the cost remaining. With `h = 0` it is Dijkstra; with a good `h` it expands far fewer nodes, stretching towards the goal instead of spreading evenly.

```typescript collapse={1-14, 68-155}
interface Point {
  x: number
  y: number
}

// Manhattan distance heuristic (for grid-based maps)
function manhattanDistance(a: Point, b: Point): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y)
}

// Euclidean distance heuristic
function euclideanDistance(a: Point, b: Point): number {
  return Math.sqrt((a.x - b.x) ** 2 + (a.y - b.y) ** 2)
}

function astar(
  graph: WeightedGraph,
  start: number,
  end: number,
  heuristic: (node: number) => number,
): { distance: number; path: number[] } | null {
  const gScore = new Map<number, number>() // Actual cost from start
  const fScore = new Map<number, number>() // gScore + heuristic
  const previous = new Map<number, number>()
  const visited = new Set<number>()

  // Priority queue: [fScore, node]
  const pq: [number, number][] = [[heuristic(start), start]]

  gScore.set(start, 0)
  fScore.set(start, heuristic(start))

  while (pq.length > 0) {
    // Get node with lowest fScore
    pq.sort((a, b) => a[0] - b[0])
    const [, current] = pq.shift()!

    if (current === end) {
      // Reconstruct path
      const path: number[] = []
      let node: number | undefined = end
      while (node !== undefined) {
        path.unshift(node)
        node = previous.get(node)
      }
      return { distance: gScore.get(end)!, path }
    }

    if (visited.has(current)) continue
    visited.add(current)

    for (const { to: neighbor, weight } of graph.get(current) || []) {
      const tentativeG = gScore.get(current)! + weight

      if (tentativeG < (gScore.get(neighbor) ?? Infinity)) {
        previous.set(neighbor, current)
        gScore.set(neighbor, tentativeG)
        const f = tentativeG + heuristic(neighbor)
        fScore.set(neighbor, f)
        pq.push([f, neighbor])
      }
    }
  }

  return null
}

// Grid-based A* (common for games)
function astarGrid(
  grid: number[][], // 0 = walkable, 1 = obstacle
  start: Point,
  end: Point,
): Point[] | null {
  const rows = grid.length
  const cols = grid[0].length

  const toKey = (p: Point) => `${p.x},${p.y}`
  const fromKey = (key: string): Point => {
    const [x, y] = key.split(",").map(Number)
    return { x, y }
  }

  const gScore = new Map<string, number>()
  const fScore = new Map<string, number>()
  const previous = new Map<string, string>()
  const visited = new Set<string>()

  const startKey = toKey(start)
  const endKey = toKey(end)

  const pq: [number, string][] = [[manhattanDistance(start, end), startKey]]

  gScore.set(startKey, 0)
  fScore.set(startKey, manhattanDistance(start, end))

  const directions = [
    [0, 1],
    [1, 0],
    [0, -1],
    [-1, 0],
  ] // Right, Down, Left, Up

  while (pq.length > 0) {
    pq.sort((a, b) => a[0] - b[0])
    const [, currentKey] = pq.shift()!

    if (currentKey === endKey) {
      // Reconstruct path
      const path: Point[] = []
      let key: string | undefined = endKey
      while (key !== undefined) {
        path.unshift(fromKey(key))
        key = previous.get(key)
      }
      return path
    }

    if (visited.has(currentKey)) continue
    visited.add(currentKey)

    const current = fromKey(currentKey)

    for (const [dx, dy] of directions) {
      const neighbor = { x: current.x + dx, y: current.y + dy }

      // Check bounds and obstacles
      if (
        neighbor.x < 0 ||
        neighbor.x >= rows ||
        neighbor.y < 0 ||
        neighbor.y >= cols ||
        grid[neighbor.x][neighbor.y] === 1
      ) {
        continue
      }

      const neighborKey = toKey(neighbor)
      const tentativeG = gScore.get(currentKey)! + 1 // Assume weight 1

      if (tentativeG < (gScore.get(neighborKey) ?? Infinity)) {
        previous.set(neighborKey, currentKey)
        gScore.set(neighborKey, tentativeG)
        const h = manhattanDistance(neighbor, end)
        const f = tentativeG + h
        fScore.set(neighborKey, f)
        pq.push([f, neighborKey])
      }
    }
  }

  return null
}
```

The heuristic decides correctness ([conditions](https://en.wikipedia.org/wiki/A*_search_algorithm)):

- **Admissible**: never overestimates the remaining cost, `h(n) ≤ h*(n)`. Enough for optimality in **tree search**.
- **Consistent**: `h(n) ≤ cost(n, n') + h(n')` for every successor, and `h(goal) = 0`. Every consistent heuristic is admissible.

> [!IMPORTANT]
> With a closed set (**graph search**, as in the code above), admissibility alone is not enough: a cheaper path to an already closed node can turn up later. Either use a consistent heuristic or re-open closed nodes. Manhattan distance on a 4-connected grid with unit moves, and straight-line distance when movement is unrestricted, are both consistent. The standard analysis is [Dechter and Pearl (1985)](https://ics.uci.edu/~dechter/publications/r0.pdf).

Two relatives trade optimality away: **greedy best-first** orders the queue by `h` alone, and **beam search** keeps only the best few frontier nodes to cap memory.

On an explicit graph with a consistent heuristic the worst case is O((V + E) log V), the same as Dijkstra. On implicit graphs such as puzzle states, it can be exponential in the solution depth.

## Choosing an algorithm

| Algorithm | Works on | Time | Space | Needs | Shortest path |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Linear | Array | O(n) | O(1) | Nothing | n/a |
| Jump | Sorted array | O(√n) | O(1) | Sorted | n/a |
| Binary | Sorted array | O(log n) | O(1) | Sorted | n/a |
| Interpolation | Sorted array | O(log log n) avg, O(n) worst | O(1) | Sorted, near-uniform | n/a |
| Exponential | Sorted array | O(log i) | O(1) | Sorted | n/a |
| Ternary | Function | O(log(range / precision)) | O(1) | Strictly unimodal | n/a |
| BFS | Graph | O(V + E) | O(V) | Nothing | Yes, unweighted |
| DFS | Graph | O(V + E) | O(V) | Nothing | No |
| Bidirectional BFS | Graph | O(b^(d/2)) | O(b^(d/2)) | Known target, reverse edges | Yes, unweighted |
| Dijkstra | Weighted graph | O((V + E) log V) | O(V) | Non-negative weights | Yes |
| A\* | Weighted graph | O((V + E) log V) | O(V) | Heuristic | Yes, if consistent |

```mermaid
%% Diagram: Decision tree — pick a search algorithm from data shape and constraints
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Q{What are you<br/>searching?}
    Q -->|Array or list| A{Sorted?}
    Q -->|Graph| G{Edge weights?}

    A -->|No| LIN["Linear · O(n)"]
    A -->|Yes| AS{n &lt; 100?}
    AS -->|Yes| LIN
    AS -->|No| AD{Random access<br/>cheap?}
    AD -->|No| JMP["Jump · O(√n)"]
    AD -->|Yes| AU{Uniform values?}
    AU -->|Yes| INTP["Interpolation<br/>O(log log n) avg"]
    AU -->|No| BSZ{Bounded?}
    BSZ -->|No| EXP["Exponential · O(log i)"]
    BSZ -->|Yes| BIN["Binary · O(log n)"]

    G -->|No weights — both ends known| BIBFS["Bidirectional BFS<br/>O(b^(d/2))"]
    G -->|No weights — shortest path| BFS["BFS · O(V+E)"]
    G -->|No weights — any path| DFS["DFS · O(V+E)"]
    G -->|Non-negative + heuristic| ASTAR["A* · focused"]
    G -->|Non-negative| DIJ["Dijkstra<br/>O((V+E) log V)"]
    G -->|Negative edges| BF["Bellman-Ford<br/>O(V·E)"]
```

*From data shape and constraints to an algorithm.*

Big-O is the starting point. Cache behaviour, branch prediction and constant factors decide close races, so profile with real data. Substring search (KMP, Boyer–Moore, Rabin–Karp) is a separate family that this note does not cover.

### Hash lookup, the non-search

If all you ever ask is "what is stored under this key?", do not search at all. A hash table answers in O(1) on average. It gives up ordering (no range queries, no "next largest"), costs extra memory and has an O(n) worst case.

## References

- [Introduction to Algorithms (CLRS), 4th Edition](https://mitpress.mit.edu/9780262046305/introduction-to-algorithms/) - Cormen, Leiserson, Rivest, Stein. Chapters 20–25 cover graph algorithms; Chapter 12 covers binary search trees.
- [Hart, Nilsson, Raphael (1968), _A Formal Basis for the Heuristic Determination of Minimum Cost Paths_, IEEE TSSC 4(2):100-107](https://ai.stanford.edu/~nilsson/OnlinePubs-Nils/PublishedPapers/astar.pdf) — the original A\* paper, with optimality proofs over admissible heuristics.
- [Dechter & Pearl (1985), _Generalized Best-First Search Strategies and the Optimality of A\*_](https://ics.uci.edu/~dechter/publications/r0.pdf) — shows A\* is optimally efficient when the heuristic is consistent, but not when it is merely admissible.
- [A\* Search Algorithm — Wikipedia](https://en.wikipedia.org/wiki/A*_search_algorithm) — history, optimality conditions, and variants.
- [Dijkstra's Algorithm — Wikipedia](https://en.wikipedia.org/wiki/Dijkstra%27s_algorithm) — original 1959 paper reference, complexity analysis with different heap implementations.
- [Perl, Itai & Avni (1978), _Interpolation search — a log log N search_](https://csaws.cs.technion.ac.il/~itai/publications/Algorithms/p550-perl.pdf) — original O(log log n) proof for uniform keys.
- [Bentley & Yao (1976), _An almost optimal algorithm for unbounded searching_](https://www.sciencedirect.com/science/article/pii/0020019076900715) — the foundational analysis of exponential search.
- [Korf (1985), _Depth-first iterative-deepening: an optimal admissible tree search_](https://cse.sc.edu/~mgv/csce580sp15/gradPres/korf_IDAStar_1985.pdf) — formal treatment of IDDFS and IDA\*.
- [RFC 2328: OSPF Version 2](https://datatracker.ietf.org/doc/html/rfc2328) - Section 16 details Dijkstra's algorithm in network routing context.
- [Git Bisect Documentation](https://git-scm.com/docs/git-bisect) - Binary search applied to version control for bug finding.
- [Amit's A\* Pages](http://theory.stanford.edu/~amitp/GameProgramming/) - Comprehensive guide to pathfinding in games, heuristic design, and optimization techniques.
- [Red Blob Games: Introduction to A\*](https://www.redblobgames.com/pathfinding/a-star/introduction.html) - Interactive visualizations of BFS, Dijkstra, and A\*.
