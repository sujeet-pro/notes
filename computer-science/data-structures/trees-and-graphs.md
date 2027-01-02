---
title: "Trees and Graphs: Traversals and Applications"
description: "Tree variants (BST, AVL, Red-Black, B-trees, tries) and graph algorithms (DFS, BFS, topological sort, shortest paths) with design trade-offs — when to choose each structure and why, from database indexes to dependency resolution."
date: 2026-04-06
lastVerified: 2027-01-02
tags: [algorithms, "data-structures", "computer-science"]
---
# Trees and Graphs: Traversals and Applications

A lot of software is trees and graphs underneath: database indexes, file systems, build pipelines, schedulers, routing tables, the DOM. This note covers which tree variant fits which workload, when an adjacency list beats a matrix, why directed cycle detection needs three colours, what Kahn's algorithm does for a build, when Dijkstra gives wrong answers (negative weights), and why union-find behaves as if it were O(1).

```mermaid
%% Diagram: Trees vs graphs overview - structure, representation, traversal
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    treesHead["Trees\nsingle parent, no cycles"]
    graphsHead["Graphs\narbitrary edges, may cycle"]

    treeKinds["BST / AVL / RB · B+ tree · Trie\n(variant = access pattern)"]
    graphReps["Adjacency list (sparse)\nAdjacency matrix (dense)"]

    travHead["Traversal shape = question shape"]
    dfs["DFS (stack)\ncycles, topo sort"]
    bfs["BFS (queue)\nshortest path (unweighted)"]

    treesHead --> treeKinds --> travHead
    graphsHead --> graphReps --> travHead
    travHead --> dfs
    travHead --> bfs
```

*Trees model hierarchy, graphs model arbitrary connections; representation is a density bet, and traversal shape follows the question.*

## Mental model

Trees and graphs are both nodes and edges. The difference is structural: a tree gives every node except the root exactly one parent and has no cycles; a graph allows any connections, including cycles and parallel edges. The rest is engineering trade-offs:

- **Tree variant = access-pattern fit.** AVL trades insert/delete cost for tighter height (search-heavy). Red-black trees trade height for rotation budget (write-heavy and the default in standard libraries). B/B+ trees raise fanout so the working set fits fewer disk or SSD pages (databases, file systems). Tries amortise per-character work across shared prefixes (autocomplete, IP routing).
- **Graph representation = density bet.** Adjacency matrices give O(1) edge lookup but always cost O(V²) space — only worth it on dense graphs. Adjacency lists cost O(V + E) and dominate everywhere else, which means almost everything real (social networks, road maps, dependency graphs).
- **Traversal = question shape.** DFS uses a stack and probes deep first — natural for cycle detection, topological order, and any "explore one branch fully" problem. BFS uses a queue and explores level by level, so it finds shortest paths in unweighted graphs in linear time.
- **Union-Find = connectivity oracle.** Path compression plus union-by-rank pushes the amortised cost per operation to O(α(n)), where α is the inverse Ackermann function — at most 4 for any input the universe can hold[^tarjan75].

## Tree variants

### Binary search tree (BST)

A BST holds the in-order invariant `left subtree < node < right subtree`. Search, insert, and delete are O(h) where `h` is the height. The catch: the height isn't bounded unless something keeps it bounded.

```ts title="bst-degenerate.ts" collapse={1-3}
interface BSTNode<T> {
  value: T
  left: BSTNode<T> | null
  right: BSTNode<T> | null
}

// Sorted insertions degenerate the tree to a linked list:
// insert(1), insert(2), insert(3), insert(4)
//   1 -> 2 -> 3 -> 4   (height = n, all ops O(n))
//
// The fix is a balancing invariant: AVL, Red-Black, B-tree, treap, ...
```

> [!WARNING]
> A plain BST is a teaching structure: sorted input turns it into a linked list. Use a self-balancing variant (or a hash map, if you do not need order) unless you control the key distribution.

```mermaid
%% Diagram: Tree variant decision
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    start(("Pick a tree"))
    start --> q1{"String keys with\nshared prefixes?"}

    q1 -- "Yes" --> trie["Trie / Radix\nO(L) prefix"]
    q1 -- "No"  --> q2{"Working set\nfits in RAM?"}

    q2 -- "No" --> btree["B+ tree\n(disk / SSD)"]
    q2 -- "Yes" --> q3{"Workload mix"}

    q3 -- "Read-heavy" --> avl["AVL\nstricter balance"]
    q3 -- "Write-heavy\nor mixed" --> rb["Red-Black\nfewer rotations"]
    q3 -- "Range scans /\nordered iter" --> btreeMem["B+ tree (RAM)\nor skip list"]
```

*Pick a tree variant: prefix-keyed → trie; on-disk → B+ tree; in-RAM with workload mix → AVL (read-heavy) or red-black (write-heavy / mixed).*

### AVL trees: strict balance for search-heavy workloads

AVL trees, named after Adelson-Velsky and Landis (1962), were the first self-balancing BSTs[^avl-paper]. Every node's balance factor — the height difference between left and right subtrees — must stay in `{-1, 0, +1}`. Insert or delete may break this; the tree restores it with a single or double rotation along the path back to the root.

- **What you get:** the tightest height bound of the common balanced trees (`h ≤ 1.44 · log₂(n+2)`)[^wiki-avl]. Lookups visit fewer nodes than a comparable red-black tree.
- **What you pay:** more rebalancing work per modification (an insert needs at most one single or double rotation, but a delete can rotate at every level, O(log n)) — a cost that matters under heavy mutation.
- **When to reach for it:** search-dominated workloads where you can amortise the rotation cost — read-mostly indexes, lookup-heavy in-memory dictionaries.

### Red-black trees: looser balance for write-heavy workloads

Red-black trees come from Guibas and Sedgewick's 1978 paper "A Dichromatic Framework for Balanced Trees"[^rb-paper]. The invariants are colour-based, not height-based:

1. Every node is red or black.
2. The root is black.
3. NIL leaves are black.
4. A red node's children are both black (no two reds in a row).
5. Every root-to-leaf path crosses the same number of black nodes ("black-height").

Together these bound the height at `2 · log₂(n+1)` — looser than AVL — but in exchange every insert needs at most 2 rotations and every delete at most 3, making modifications cheaper on average[^wiki-rb].

- **Production footprint:** Java's `TreeMap` and `TreeSet`, the GCC and LLVM standard libraries' `std::map` / `std::set`, and the Linux kernel's red-black tree (`include/linux/rbtree.h`) used by the Completely Fair Scheduler to keep the runqueue ordered by virtual runtime, and by its EEVDF successor (since Linux 6.6), which has ordered it by virtual deadline since Linux 6.8[^cfs-doc][^eevdf-vt].
- **Why the kernel chose RB over a heap:** the scheduler needs O(log n) insert and remove plus O(1) "leftmost" lookup (the next task). A red-black tree gives both (with the leftmost node cached) using intrusive, pointer-linked nodes embedded in the scheduling entity, so removing an arbitrary task needs no array index bookkeeping[^cfs-doc].

### AVL vs red-black: the trade-off

| Aspect        | AVL                              | Red-Black                                |
| ------------- | -------------------------------- | ---------------------------------------- |
| Balance       | Strict (height diff ≤ 1)         | Loose (height ≤ 2 × optimal)             |
| Search        | Slightly faster (shorter height) | Slightly slower                          |
| Insert/Delete | ≤ 2 (insert) / up to O(log n) (delete) rotations | ≤ 2 (insert) / ≤ 3 (delete) rotations    |
| Use case      | Read-dominant                    | Write-dominant or mixed (the std-lib default) |

> [!TIP]
> If you're not sure, pick red-black. It is what the common standard libraries use, and the lookup difference from AVL is a constant factor.

### B-trees and B+ trees: page-aware indexes

Binary trees are wrong for storage that fetches in pages. A 7200 RPM HDD pays roughly 4–6 ms per random read; a NVMe SSD pays 20–80 µs[^melbicom-storage]. Either way the cost per node access dwarfs the comparison cost, so the engineering goal is to **make each fetched page do as much work as possible**. That means raising the fanout.

A B-tree of order `m`[^wiki-btree]:

- Every node holds up to `m − 1` keys and `m` children.
- Every non-root node holds at least `⌈m/2⌉ − 1` keys.
- All leaves sit at the same depth (perfectly balanced).

Sized so a node fits one page (4–16 KB), a B-tree with millions of keys is typically 3–4 levels deep, so a point lookup costs 3–4 page fetches.

A **B+ tree** is the variant most production databases ship[^pg-nbtree][^mysql-innodb]:

- Internal nodes store only routing keys.
- All values live in the leaf level.
- Leaves are linked into a doubly-linked list for cheap range scans.

```mermaid
%% Diagram: B+ tree page-aware fanout - internal routing keys, leaf values, leaf chain
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    root["Root page\nkeys: [40, 80]"]

    inA["Internal page\nkeys: [10, 20, 30]"]
    inB["Internal page\nkeys: [60]"]
    inC["Internal page\nkeys: [90]"]

    leaf1["Leaf\n(1..10) -> rows"]
    leaf2["Leaf\n(11..20) -> rows"]
    leaf3["Leaf\n(21..30) -> rows"]
    leaf4["Leaf\n(31..40) -> rows"]
    leaf5["Leaf\n(41..60) -> rows"]
    leaf6["Leaf\n(61..80) -> rows"]
    leaf7["Leaf\n(81..90) -> rows"]
    leaf8["Leaf\n(91..100) -> rows"]

    root --> inA
    root --> inB
    root --> inC

    inA --> leaf1
    inA --> leaf2
    inA --> leaf3
    inA --> leaf4
    inB --> leaf5
    inB --> leaf6
    inC --> leaf7
    inC --> leaf8

    leaf1 -. "next" .-> leaf2
    leaf2 -. "next" .-> leaf3
    leaf3 -. "next" .-> leaf4
    leaf4 -. "next" .-> leaf5
    leaf5 -. "next" .-> leaf6
    leaf6 -. "next" .-> leaf7
    leaf7 -. "next" .-> leaf8
```

*B+ tree shape: internal pages route by separator keys, values sit at the leaf level, and leaves are linked left-to-right so range scans walk a single chain instead of re-traversing the tree.*

Production footprint:

- **PostgreSQL** uses Lehman & Yao's high-concurrency B+ tree variant, which adds a right-link per page, so a search that races with a page split can recover by moving right[^pg-nbtree].
- **MySQL InnoDB** stores every table as a clustered B+ tree on the primary key; secondary indexes are separate B+ trees whose leaves hold the primary-key value rather than a row pointer[^mysql-innodb].
- **SQLite** uses a B-tree for indexes and a B+ tree (all data in the leaves) for tables[^sqlite-btree].
- **File systems**: NTFS, HFS+, Btrfs, and XFS use B/B+ trees for directories and on-disk indexes; ext4 uses an HTree (a shallow hashed B-tree variant, typically one or two levels, three with `large_dir`) for directory indexing[^ext4-htree].

```ts title="btree-shape.ts" collapse={1-2}
interface BTreeNode<K, V> {
  keys: K[]                  // up to m - 1
  children: BTreeNode<K, V>[] // up to m
  isLeaf: boolean
}

// Order-4 node holding keys [10, 20, 30] partitions the key space:
//   (-inf, 10)  [10, 20)  [20, 30)  [30, +inf)
//      child 0    child 1    child 2    child 3
//
// 1M keys in a B+ tree with ~100 keys per page -> 3 levels if pages are
// full, 4 at typical fill -> 3-4 page fetches per point lookup.
```

### Tries: prefix-shared search

Tries (aka prefix trees) replace per-key comparison with per-character descent. Each edge represents one character; a marked node means "a stored string ends here". Lookup, insert, and delete are O(L) where L is the key length — independent of how many strings are stored.

- **What they buy:** prefix queries that hash maps cannot answer (autocomplete, "all keys starting with `pre`"), and longest-prefix matching for routing tables.
- **What they cost:** more memory than a hash table — every distinct character on the path needs a node or edge unless you compress.
- **The compressed variants matter in practice:**
  - **Radix / Patricia tries** collapse single-child chains into a single edge labelled with multiple characters[^radix-wiki].
  - **LC-tries** add level compression on top, expanding dense subtries into a single node with a `2^k`-entry vector. The Linux IPv4 routing table (`fib_trie`) uses an LC-trie for longest-prefix-match lookups; it arrived as an option in 2.6.13 and became the only implementation in 2.6.39[^fib-trie].

Application footprint: autocomplete, spell checking, IP routing (LC-trie / Patricia), genomic suffix structures.

## Graph representations

Take a four-vertex graph:

```mermaid
flowchart LR
    A((A)) --- B((B))
    A --- C((C))
    B --- D((D))
    C --- D
```

An adjacency list stores only the edges that exist. A matrix reserves a cell for every pair.

| Vertex | Adjacency list | Matrix row (A B C D) |
| :----- | :------------- | :------------------- |
| A      | B, C           | 0 1 1 0              |
| B      | A, D           | 1 0 0 1              |
| C      | A, D           | 1 0 0 1              |
| D      | B, C           | 0 1 1 0              |

### Adjacency matrix

A V × V matrix where `matrix[i][j]` carries the edge weight (or 0/1 for unweighted). Edges are O(1) to look up but space is O(V²) regardless of how many edges exist.

```ts title="adjacency-matrix.ts" collapse={1-2}
class GraphMatrix {
  private matrix: number[][]

  constructor(vertices: number) {
    this.matrix = Array.from({ length: vertices }, () => Array(vertices).fill(0))
  }

  addEdge(u: number, v: number, weight = 1): void {
    this.matrix[u][v] = weight
    // For undirected: this.matrix[v][u] = weight
  }

  hasEdge(u: number, v: number): boolean {
    return this.matrix[u][v] !== 0 // O(1)
  }
}
```

When it wins: dense graphs (E ≈ V²), heavy edge-existence queries, small graphs where V² is acceptable, and algorithms that benefit from cache-friendly contiguous memory (Floyd-Warshall is the canonical example).

### Adjacency list

Each vertex maps to its set of neighbours. Space is O(V + E); edge-existence is O(degree) with arrays, O(1) with sets or hash maps.

```ts title="adjacency-list.ts" collapse={1-2}
class GraphList {
  private adj: Map<number, Set<number>>

  constructor() {
    this.adj = new Map()
  }

  addEdge(u: number, v: number): void {
    if (!this.adj.has(u)) this.adj.set(u, new Set())
    this.adj.get(u)!.add(v)
  }

  hasEdge(u: number, v: number): boolean {
    return this.adj.get(u)?.has(v) ?? false
  }

  neighbors(u: number): number[] {
    return [...(this.adj.get(u) ?? [])]
  }
}
```

When it wins: sparse graphs (E ≪ V²) — which is virtually every real graph (social networks, road networks, dependency graphs), and any algorithm that iterates neighbours rather than probing arbitrary edges.

### Representation trade-offs

| Operation          | Adjacency Matrix | Adjacency List |
| ------------------ | ---------------- | -------------- |
| Space              | O(V²)            | O(V + E)       |
| Edge lookup        | O(1)             | O(1) with set, O(degree) with list |
| Neighbour iteration | O(V)             | O(degree)      |
| Add edge           | O(1)             | O(1)           |
| Remove edge        | O(1)             | O(degree) with list, O(1) with set |
| Dense graphs       | Efficient        | Wasteful       |
| Sparse graphs      | Wasteful         | Efficient      |

> [!TIP]
> Default to adjacency lists with hash sets per vertex. Switch to matrices only when the graph is provably dense (Floyd-Warshall, dense bipartite matching) or when you need branch-free edge lookups in a hot loop.

## Traversal algorithms

### Depth-first search (DFS)

DFS goes deep before wide. The recursive version uses the call stack; the iterative version uses an explicit stack so you can run it on graphs deeper than your call-stack limit.

```ts title="dfs.ts" collapse={1-3}
function dfsRecursive(
  graph: Map<number, number[]>,
  start: number,
  visited = new Set<number>(),
): void {
  if (visited.has(start)) return
  visited.add(start)
  // process(start)
  for (const neighbor of graph.get(start) ?? []) {
    dfsRecursive(graph, neighbor, visited)
  }
}

function dfsIterative(graph: Map<number, number[]>, start: number): void {
  const visited = new Set<number>()
  const stack = [start]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (visited.has(node)) continue
    visited.add(node)
    // process(node)
    const neighbors = graph.get(node) ?? []
    for (let i = neighbors.length - 1; i >= 0; i--) {
      if (!visited.has(neighbors[i])) stack.push(neighbors[i])
    }
  }
}
```

Tree DFS variants are useful in their own right:

- **Preorder** (root → left → right): tree copying, serialisation.
- **Inorder** (left → root → right): produces sorted output for a BST.
- **Postorder** (left → right → root): tree deletion, expression evaluation, dependency resolution where children must finish before the parent.

Complexity: O(V + E) time, O(V) space (visited set + recursion depth). The iterative version above can push a vertex more than once, so its stack is O(E) in the worst case.

> [!CAUTION]
> Recursive DFS overflows the call stack on deep enough graphs, typically somewhere in the thousands or tens of thousands of frames depending on the runtime. When you do not control the depth (dependency graphs, linked structures), use the iterative form.

### Breadth-first search (BFS)

BFS explores all neighbours of the current node before any of their children, using a queue.

```ts title="bfs.ts" collapse={1-3}
function bfs(graph: Map<number, number[]>, start: number): void {
  const visited = new Set<number>([start])
  const queue: number[] = [start]
  while (queue.length > 0) {
    const node = queue.shift()!
    // process(node)
    for (const neighbor of graph.get(node) ?? []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor)
        queue.push(neighbor)
      }
    }
  }
}
```

The defining property: in an **unweighted** graph, the first time BFS visits a node, it's via a shortest path (in edge count). That single fact powers most "minimum hops" problems — friend-of-a-friend search, web crawls bounded by depth, network reachability checks.

Complexity: O(V + E) time, O(V) space.

> [!NOTE]
> `Array.shift()` is O(n) in V8 and most engines, so a naïve BFS in JavaScript can degrade to O(V²) on large graphs. Use a circular buffer, `Deque`, or an index-based queue head pointer if BFS is on a hot path.

### DFS vs BFS

| Aspect          | DFS                                              | BFS                                                |
| --------------- | ------------------------------------------------ | -------------------------------------------------- |
| Data structure  | Stack (explicit or call stack)                    | Queue                                              |
| Exploration     | Deep first                                        | Level by level                                     |
| Path finding    | Any path                                          | Shortest path (unweighted)                         |
| Memory          | O(max depth)                                      | O(max width)                                       |
| Use cases       | Cycle detection, topological sort, maze solving   | Shortest path, level traversal, nearest neighbours  |

In wide-shallow graphs, DFS uses less memory; in deep-narrow graphs, BFS uses less. On a balanced binary tree, DFS needs only O(log n) for its stack, while BFS needs O(n) because the bottom level holds about half the nodes.

## Cycle detection

### Undirected graphs: DFS with parent tracking

In undirected graphs, the `parent → child → parent` round-trip is structural, not a cycle. So the rule is: an edge to an already-visited node that **isn't the immediate parent** is a back edge, and a back edge is a cycle. This assumes a simple graph: two parallel edges between the same pair form a cycle that a parent check cannot see.

```ts title="cycle-undirected.ts" collapse={1-3}
function hasCycleUndirected(graph: Map<number, number[]>, vertices: number[]): boolean {
  const visited = new Set<number>()

  function dfs(node: number, parent: number | null): boolean {
    visited.add(node)
    for (const neighbor of graph.get(node) ?? []) {
      if (!visited.has(neighbor)) {
        if (dfs(neighbor, node)) return true
      } else if (neighbor !== parent) {
        return true
      }
    }
    return false
  }

  for (const v of vertices) {
    if (!visited.has(v) && dfs(v, null)) return true
  }
  return false
}
```

### Directed graphs: three-colour DFS

In a directed graph, "I've seen this node before" doesn't mean "I'm in a cycle" — you might just be re-arriving via a different path. The cycle question is: did I re-arrive at a node **still on the current DFS path**? That requires three states, not two.

```mermaid
%% Diagram: Three-color DFS node states for cycle detection
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> White
    White: White\n(unvisited)
    Gray: Gray\n(on current\nDFS path)
    Black: Black\n(fully explored)

    White --> Gray: dfs(node)\nenters
    Gray --> Black: all out-edges\nexplored
    Gray --> Cycle: edge to a Gray\nnode = back edge
    Cycle: Cycle\ndetected
    Cycle --> [*]
    Black --> [*]
```

*Each node moves White → Gray on entry, Gray → Black on exit. An edge to a Gray node is a back edge — a cycle.*

```ts title="cycle-directed.ts" collapse={1-5}
enum Color { WHITE, GRAY, BLACK }

function hasCycleDirected(graph: Map<number, number[]>, vertices: number[]): boolean {
  const color = new Map<number, Color>()
  vertices.forEach((v) => color.set(v, Color.WHITE))

  function dfs(node: number): boolean {
    color.set(node, Color.GRAY)
    for (const neighbor of graph.get(node) ?? []) {
      if (color.get(neighbor) === Color.GRAY) return true       // back edge
      if (color.get(neighbor) === Color.WHITE && dfs(neighbor)) return true
    }
    color.set(node, Color.BLACK)
    return false
  }

  for (const v of vertices) {
    if (color.get(v) === Color.WHITE && dfs(v)) return true
  }
  return false
}
```

This same machinery underlies most directed-DAG validators: import-cycle detection in module bundlers, dependency cycle detection in package managers, build-graph validation in CI.

## Topological sorting

A topological order on a directed acyclic graph lists vertices so that for every edge `u → v`, `u` precedes `v`. It is the canonical output of dependency resolution.

### Kahn's algorithm (BFS-based)

Repeatedly emit a vertex with in-degree 0; decrement the in-degree of each of its out-neighbours; repeat until empty. If you ran out of zero-in-degree vertices but vertices remain, the graph has a cycle.

```mermaid
%% Diagram: Topological sort - Kahn's algorithm trace on a small DAG
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    A["compile-utils\nin-deg 0\nemit step 1"]
    B["compile-core\nin-deg 1\nemit step 2"]
    D["run-tests\nin-deg 1\nemit step 3"]
    C["compile-app\nin-deg 1\nemit step 4"]
    E["package\nin-deg 2\nemit step 5"]

    A --> B
    A --> D
    B --> C
    C --> E
    D --> E
```

*Kahn's algorithm on a build DAG: utils → core → tests → app → package, emitted in five steps as in-degrees hit zero.*

```ts title="topological-kahn.ts" collapse={1-3}
function topologicalSortKahn(
  graph: Map<number, number[]>,
  vertices: number[],
): number[] | null {
  const inDegree = new Map<number, number>()
  vertices.forEach((v) => inDegree.set(v, 0))
  for (const [, neighbors] of graph) {
    for (const neighbor of neighbors) {
      inDegree.set(neighbor, (inDegree.get(neighbor) ?? 0) + 1)
    }
  }

  const queue = vertices.filter((v) => inDegree.get(v) === 0)
  const result: number[] = []
  while (queue.length > 0) {
    const node = queue.shift()!
    result.push(node)
    for (const neighbor of graph.get(node) ?? []) {
      const newDegree = inDegree.get(neighbor)! - 1
      inDegree.set(neighbor, newDegree)
      if (newDegree === 0) queue.push(neighbor)
    }
  }

  return result.length === vertices.length ? result : null // null = cycle
}
```

### DFS-based approach

Visit each unvisited vertex; emit it on the way back up (postorder); reverse at the end. The same colour bookkeeping that detected directed cycles tells you when the input isn't a DAG.

```ts title="topological-dfs.ts" collapse={1-3}
function topologicalSortDFS(graph: Map<number, number[]>, vertices: number[]): number[] | null {
  const visited = new Set<number>()
  const inStack = new Set<number>()
  const result: number[] = []

  function dfs(node: number): boolean {
    if (inStack.has(node)) return false
    if (visited.has(node)) return true
    visited.add(node)
    inStack.add(node)
    for (const neighbor of graph.get(node) ?? []) {
      if (!dfs(neighbor)) return false
    }
    inStack.delete(node)
    result.push(node)
    return true
  }

  for (const v of vertices) {
    if (!visited.has(v) && !dfs(v)) return null
  }
  return result.reverse()
}
```

Both are O(V + E). Pick Kahn's when you also want to drive a worker pool (it produces ready vertices in batches as in-degrees hit zero); pick the DFS form when the surrounding code already does a DFS.

It applies wherever step `A` must finish before step `B` begins: build systems (Make, Gradle, Bazel), database migrations, course prerequisites. Package dependency graphs are not always acyclic, so installers also have to cope with cycles.

## Shortest paths

```mermaid
%% Diagram: Shortest path algorithm selection
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    start(("Shortest path?"))
    start --> q1{"Edges weighted?"}

    q1 -- "No" --> bfs["BFS\nO(V + E)"]
    q1 -- "Yes" --> q2{"Negative\nedge weights?"}

    q2 -- "No" --> q3{"Single source\nor all-pairs?"}
    q3 -- "Single source" --> dijkstra["Dijkstra\nO(E + V log V)"]
    q3 -- "All-pairs" --> apsp["Sparse: Johnson's\nDense: Floyd-Warshall O(V^3)"]

    q2 -- "Yes" --> bf["Bellman-Ford\nO(VE)\ndetects negative cycles"]
```

*Unweighted → BFS. Non-negative single-source → Dijkstra. Negative weights → Bellman-Ford. All-pairs → Floyd-Warshall (dense) or Johnson's (sparse).*

### BFS for unweighted graphs

When every edge counts the same, BFS is the shortest-path algorithm. The first visit to a node is via a shortest path; reconstruct the path with a `parent` pointer back-chain.

```ts title="bfs-shortest-path.ts" collapse={1-3}
function shortestPath(
  graph: Map<number, number[]>,
  start: number,
  end: number,
): number[] | null {
  const visited = new Set<number>([start])
  const parent = new Map<number, number>()
  const queue = [start]

  while (queue.length > 0) {
    const node = queue.shift()!
    if (node === end) {
      const path = [end]
      let current = end
      while (parent.has(current)) {
        current = parent.get(current)!
        path.unshift(current)
      }
      return path
    }
    for (const neighbor of graph.get(node) ?? []) {
      if (!visited.has(neighbor)) {
        visited.add(neighbor)
        parent.set(neighbor, node)
        queue.push(neighbor)
      }
    }
  }
  return null
}
```

### Dijkstra (non-negative weights)

Always extract the unsettled vertex with the smallest tentative distance; relax its outgoing edges; repeat. The greedy invariant — once a vertex is settled, its distance is final — depends critically on edges being non-negative.

- **Complexity:** O((V + E) log V) with a binary heap. The classic Fibonacci-heap result is O(E + V log V) but the constant factors usually make a binary or `d`-ary heap competitive in practice[^dijkstra-wiki].
- **Footprint:** the basis of road routing (usually with A\* or precomputation on top), OSPF link-state routing, anything weighted with non-negative costs.
- **Implementation:** needs a priority queue; see [Heaps and Priority Queues](heaps-and-priority-queues.md).

> [!CAUTION]
> Dijkstra can silently return wrong answers when edges have negative weights: it never revisits a settled vertex, so a cheaper path that arrives later through a negative edge is missed. Use Bellman-Ford, or Johnson's reweighting if you need many sources.

### Bellman-Ford (handles negative weights)

Relax every edge V − 1 times. After that many rounds the shortest path distances are final unless a negative cycle exists; one extra round detects the cycle by spotting an edge that still relaxes.

- **Complexity:** O(V·E), much slower than Dijkstra. That is the price of negative-weight support and negative-cycle detection.
- **Footprint:** the original distance-vector routing protocols (RIP), arbitrage detection across currency exchange rates (a profitable cycle is a negative cycle in `-log(rate)` space).

### Algorithm selection

| Scenario                    | Algorithm                  | Time complexity            |
| --------------------------- | -------------------------- | -------------------------- |
| Unweighted graph            | BFS                        | O(V + E)                   |
| Non-negative single source  | Dijkstra                   | O(E + V log V)             |
| Negative weights / cycles   | Bellman-Ford               | O(V · E)                   |
| All-pairs (dense)           | Floyd-Warshall             | O(V³)                      |
| All-pairs (sparse, no negs) | V × Dijkstra               | O(V · (E + V log V))       |
| All-pairs (sparse, w/ negs) | Johnson's (reweight + Dijkstra) | O(V · E + V² log V)   |

## Union-Find (disjoint set union)

Union-Find answers "are `x` and `y` in the same connected component?" in near-constant amortised time. The two optimisations that get it there are:

- **Union by rank** (or by size): when merging two trees, attach the shorter under the taller so heights stay logarithmic.
- **Path compression**: every `find` walk re-points every visited node directly at the root, flattening the tree as a side effect of querying it.

```mermaid
%% Diagram: Union-Find path compression - before / after find(7)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph before["Before find(7)"]
        direction TB
        b1["1 (rep)"]
        b3["3"]
        b5["5"]
        b7["7"]
        b3 --> b1
        b5 --> b3
        b7 --> b5
    end

    subgraph after["After find(7) - path compressed"]
        direction TB
        a1["1 (rep)"]
        a3["3"]
        a5["5"]
        a7["7"]
        a3 --> a1
        a5 --> a1
        a7 --> a1
    end

    before ~~~ after
```

*Before: find(7) walks 7 → 5 → 3 → 1. After: each visited node points straight at the representative, so future finds are O(1).*

```ts title="union-find.ts" collapse={1-3}
class UnionFind {
  private parent: Map<number, number>
  private rank: Map<number, number>

  constructor(elements: number[]) {
    this.parent = new Map()
    this.rank = new Map()
    elements.forEach((e) => {
      this.parent.set(e, e)
      this.rank.set(e, 0)
    })
  }

  find(x: number): number {
    if (this.parent.get(x) !== x) {
      this.parent.set(x, this.find(this.parent.get(x)!)) // path compression
    }
    return this.parent.get(x)!
  }

  union(x: number, y: number): void {
    const rootX = this.find(x)
    const rootY = this.find(y)
    if (rootX === rootY) return
    const rankX = this.rank.get(rootX)!
    const rankY = this.rank.get(rootY)!
    if (rankX < rankY) this.parent.set(rootX, rootY)
    else if (rankX > rankY) this.parent.set(rootY, rootX)
    else {
      this.parent.set(rootY, rootX)
      this.rank.set(rootX, rankX + 1)
    }
  }

  connected(x: number, y: number): boolean {
    return this.find(x) === this.find(y)
  }
}
```

With both optimisations, the amortised cost of `m` operations on `n` elements is Θ(m · α(n)), where α is the inverse Ackermann function — at most 4 for any `n` you can store on real hardware[^tarjan75][^dsu-wiki].

Footprint: Kruskal's MST, dynamic connectivity, percolation models, image segmentation, and the cycle detector in undirected graph builders.

## Production applications

| System                  | Structure                      | What it does                                   |
| :---------------------- | :----------------------------- | :--------------------------------------------- |
| Database indexes        | B+ tree                        | Point lookups and range scans in few page reads |
| File systems            | B/B+ trees, ext4 HTree         | Directory lookup and on-disk metadata          |
| Linux IPv4 forwarding   | LC-trie                        | Longest-prefix match[^fib-trie]                |
| Linux scheduler         | Red-black tree                 | Pick the next task, remove any task            |
| Build tools             | DAG                            | Topological order and parallelism              |
| React                   | Tree diff                      | Turn a new render into DOM updates             |
| Social graphs           | Adjacency list                 | Friend-of-friend and ranking queries           |

### Database indexes

B+ trees dominate database indexing because they minimise page fetches. A balanced binary index over 1 million keys is about 20 levels deep; a B+ tree with a fanout of about 100 is 3–4 levels deep. With each level on a different page, that is 3–4 page reads instead of up to 20[^pg-nbtree][^mysql-innodb].

### DOM and virtual DOM (React)

The DOM is a tree, and React's reconciliation compares two trees of elements. The general "minimum edit distance between trees" problem is O(n³); React gets to O(n) with two heuristics[^react-recon]:

1. Two elements of different types produce different trees, so React replaces the old subtree instead of diffing across the boundary.
2. Siblings are matched across renders by their `key`. Without keys React matches by position.

That is why index keys cause bugs when a list reorders: React keeps the DOM node and component state at a position and hands it different data, so typed input or focus ends up on the wrong row.

### File systems

The directory hierarchy is a logical tree, and the on-disk indexes are B/B+ trees or hashed variants[^ext4-htree]. On Linux, the VFS dentry cache remembers resolved path components, so repeated lookups skip the on-disk walk.

### Build systems

A build tool turns declarations into a DAG and runs it in topological order. Every task whose dependencies are done can run in parallel with the others. Gradle, for example, resolves the dependency graph first and fetches the artifacts afterwards[^gradle-graph].

### Social graphs

A friend graph is the textbook adjacency list. A BFS to depth two yields friend-of-friend candidates, intersecting two neighbour sets yields mutual connections, and personalised PageRank is a common way to rank the candidates.

## Complexity reference

### Tree operations

| Structure          | Search   | Insert   | Delete   | Space  | Best for                         |
| ------------------ | -------- | -------- | -------- | ------ | -------------------------------- |
| BST (balanced)     | O(log n) | O(log n) | O(log n) | O(n)   | Generic ordered map (textbook)   |
| AVL                | O(log n) | O(log n) | O(log n) | O(n)   | Read-heavy in-memory dictionaries |
| Red-black          | O(log n) | O(log n) | O(log n) | O(n)   | Standard libraries, kernel queues |
| B / B+ tree        | O(log n) | O(log n) | O(log n) | O(n)   | Disk / SSD-resident indexes       |
| Trie (uncompressed) | O(L)    | O(L)     | O(L)     | O(n·L) | Prefix queries                    |
| Radix / LC-trie    | O(L)     | O(L)     | O(L)     | O(n)   | IP routing, dictionary compression |

### Algorithm complexity

| Algorithm        | Time           | Space | Use case                               |
| ---------------- | -------------- | ----- | -------------------------------------- |
| DFS              | O(V + E)       | O(V)  | Cycle detection, topological sort       |
| BFS              | O(V + E)       | O(V)  | Shortest path (unweighted)              |
| Dijkstra         | O(E + V log V) | O(V)  | Shortest path (non-negative weights)    |
| Bellman-Ford     | O(V · E)       | O(V)  | Shortest path with negative weights     |
| Floyd-Warshall   | O(V³)          | O(V²) | All-pairs (dense graphs)                |
| Johnson's        | O(V·E + V² log V) | O(V²) | All-pairs (sparse, possibly negative) |
| Topological sort | O(V + E)       | O(V)  | Dependency resolution                   |
| Union-Find       | O(α(n))        | O(n)  | Dynamic connectivity, MST               |

## Practical takeaways

1. **Pick the tree by workload.** AVL for read-heavy dictionaries, red-black as the default, B+ trees when data lives on disk or SSD, tries for prefix-keyed problems.
2. **Default to adjacency lists.** Matrices earn their O(V²) on dense graphs and in Floyd-Warshall.
3. **DFS to explore a branch fully, BFS for nearest first.** Go iterative when you do not control the depth.
4. **Directed cycles need three colours**; the two-state parent check is only for undirected graphs.
5. **Negative weights mean Bellman-Ford**, otherwise Dijkstra.
6. **Union-find is effectively O(1)** per operation when the question is "are these in the same set?".

## References

[^avl-paper]: Adelson-Velsky, Landis, "An algorithm for the organization of information" (1962). [Wikipedia summary](https://en.wikipedia.org/wiki/AVL_tree).
[^wiki-avl]: ["AVL tree" — Wikipedia](https://en.wikipedia.org/wiki/AVL_tree) — the height bound `h ≤ 1.44 · log₂(n+2)` and rotation cases.
[^rb-paper]: Guibas, Sedgewick, "A Dichromatic Framework for Balanced Trees" (1978).
[^wiki-rb]: ["Red–black tree" — Wikipedia](https://en.wikipedia.org/wiki/Red%E2%80%93black_tree) — invariants, height bound, rotation budget.
[^cfs-doc]: ["CFS Scheduler" — kernel.org](https://docs.kernel.org/scheduler/sched-design-CFS.html) — red-black tree as the runqueue, leftmost-task selection.
[^eevdf-vt]: ["sched/eevdf: Sort the rbtree by virtual deadline" — openEuler backport of the mainline v6.8 commit](https://mailweb.openeuler.org/archives/list/kernel@openeuler.org/message/KJ7UVDCOBVLDCPTIW6WEMMZ7U4LT3JBD/) — EEVDF (default since Linux 6.6) keeps the rbtree; the sort key changed from vruntime to virtual deadline in 6.8.
[^melbicom-storage]: [Melbicom, "Dedicated Server Storage: HDD vs SSD vs NVMe"](https://www.melbicom.net/blog/dedicated/hdd-vs-ssd-vs-nvme/) — random-read latency: NVMe 0.02–0.08 ms, SATA SSD ~0.1 ms, 7200 RPM HDD 4–6 ms.
[^wiki-btree]: ["B-tree" — Wikipedia](https://en.wikipedia.org/wiki/B-tree) — order, fanout, page-aligned design rationale.
[^pg-nbtree]: [PostgreSQL `nbtree` README](https://github.com/postgres/postgres/blob/master/src/backend/access/nbtree/README) — Lehman & Yao high-concurrency B+ tree implementation.
[^mysql-innodb]: [MySQL Reference Manual — InnoDB clustered and secondary indexes](https://dev.mysql.com/doc/refman/8.4/en/innodb-index-types.html) — B+ tree clustered indexes, secondary indexes carrying the primary key.
[^sqlite-btree]: [SQLite database file format](https://sqlite.org/fileformat2.html) — table b-trees store all data in the leaves; index b-trees use arbitrary keys and also hold them in interior pages.
[^ext4-htree]: ["HTree" — Wikipedia](https://en.wikipedia.org/wiki/HTree) and [Linux kernel ext4 directory docs](https://docs.kernel.org/filesystems/ext4/directory.html) — depth-limited hashed B-tree variant for ext3/ext4 directory indexing.
[^radix-wiki]: ["Radix tree" — Wikipedia](https://en.wikipedia.org/wiki/Radix_tree) — Patricia / radix trie compression and routing-table use.
[^fib-trie]: [Linux kernel "LC-trie implementation notes"](https://www.kernel.org/doc/html/v6.0/networking/fib_trie.html) — LC-trie design of the IPv4 routing table; the alternative hash implementation was [removed for 2.6.39](https://github.com/torvalds/linux/commit/3630b7c050d9c3564f143d595339fc06b888d6f3).
[^dijkstra-wiki]: ["Dijkstra's algorithm" — Wikipedia](https://en.wikipedia.org/wiki/Dijkstra%27s_algorithm) — binary-heap vs Fibonacci-heap bounds and the practical cost of the latter's constant factors.
[^tarjan75]: Tarjan, "Efficiency of a Good But Not Linear Set Union Algorithm", *Journal of the ACM* (1975). The original O(α(n)) amortised bound for union-by-rank + path compression.
[^dsu-wiki]: ["Disjoint-set data structure" — Wikipedia](https://en.wikipedia.org/wiki/Disjoint-set_data_structure) — α(n) ≤ 4 for any practical input; Fredman/Saks lower bound.
[^react-recon]: [React legacy docs — Reconciliation](https://legacy.reactjs.org/docs/reconciliation.html) — generic O(n³), heuristic O(n) using element type and `key` prop.
[^gradle-graph]: [Gradle docs — Graph and artifact resolution](https://docs.gradle.org/current/userguide/graph_resolution.html) — two-phase dependency resolution.
