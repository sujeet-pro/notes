---
title: "LRU Cache Design: Eviction Strategies and Trade-offs"
description: "From the classic hash map + doubly linked list LRU to modern eviction strategies like 2Q, ARC, SIEVE, and W-TinyLFU — understand the trade-offs between recency, frequency, memory overhead, and concurrency in cache design."
date: 2023-03-21
lastVerified: 2027-01-02
tags: ["system-design", "distributed-systems", caching, algorithms, "data-structures", databases, performance]
---
# LRU Cache Design: Eviction Strategies and Trade-offs

Learn the classic LRU cache implementation, understand its limitations, and explore modern alternatives like LRU-K, 2Q, ARC, and SIEVE for building high-performance caching systems.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Cache Algorithm Evolution"
        LRU["LRU<br/>Least Recently Used<br/>✓ O(1) operations<br/>✗ Scan vulnerable"]
        LRUK["LRU-K<br/>K-th Reference Tracking<br/>✓ Scan resistant<br/>✗ Complex, needs tuning"]
        TwoQ["2Q<br/>Two Queue System<br/>✓ Simple, O(1)<br/>✓ Scan resistant"]
        ARC["ARC<br/>Adaptive Replacement<br/>✓ Self-tuning<br/>✓ Patent expired 2024"]
        SIEVE["SIEVE<br/>Lazy Promotion/Eviction<br/>✓ Simpler than LRU<br/>✓ Better hit rates"]
    end

    LRU -->|"Add frequency<br/>awareness"| LRUK
    LRU -->|"Simplified<br/>filtering"| TwoQ
    LRUK -->|"Adaptive<br/>balancing"| ARC
    TwoQ -->|"Self-tuning<br/>replacement"| ARC
    LRU -->|"Lazy promotion<br/>NSDI'24"| SIEVE
```

*Evolution of cache replacement algorithms from basic LRU to modern alternatives*

## The trade-off space

Cache eviction is fundamentally a prediction problem: given limited memory, which items should be kept to maximize future hits? The core insight is that different access patterns require different prediction strategies.

| Strategy         | Predicts Future Access By | Vulnerable To          | Best For          |
| ---------------- | ------------------------- | ---------------------- | ----------------- |
| Recency (LRU)    | Recent access             | Sequential scans       | Temporal locality |
| Frequency (LFU)  | Access count              | One-time popular items | Stable popularity |
| Hybrid (ARC, 2Q) | Both signals              | Complexity overhead    | Mixed workloads   |
| Lazy (SIEVE)     | Visited bit + FIFO        | Scan-heavy workloads   | Web caches        |

Three design decisions shape every policy:

1. **Recency vs. Frequency**: LRU assumes "recently used = soon needed." This fails catastrophically during sequential scans. Solutions: filter first-time accesses (2Q) or adapt dynamically (ARC). SIEVE's lazy promotion helps web-cache workloads, but it is [not scan-resistant](https://www.usenix.org/system/files/nsdi24-zhang-yazhuo.pdf).

2. **Exact vs. Approximated**: True LRU requires O(1) linked list operations on every access. Redis samples random keys and Linux approximates recency with page lists or generations, trading some accuracy for much lower overhead and better scalability.

3. **Memory Overhead vs. Accuracy**: Ghost lists (ARC) and history tracking (LRU-K) improve hit rates but consume memory. On web-cache traces, SIEVE achieves comparable results with just one bit per entry on top of its queue.

**Mental Model**: Think of cache eviction as a bouncer at a club with limited capacity. LRU removes whoever hasn't been seen longest. 2Q makes newcomers wait in a probationary area. ARC keeps notes on who was wrongly kicked out and learns from mistakes. SIEVE marks regulars with a wristband and only evicts unmarked patrons.

## The Classic: Understanding LRU

Least Recently Used (LRU) is a cache eviction policy based on a single assumption: **recently accessed data is likely to be accessed again soon**. This principle, called **temporal locality**, holds for many workloads—web browsing, file system access, database queries—making LRU the default choice for general-purpose caching.

**Why LRU Works:**

- **Temporal locality** is common: users revisit pages, code re-executes hot paths, queries repeat
- **Simple mental model**: recent = important, old = expendable
- **No frequency tracking**: avoids overhead of counting accesses

**Where it breaks:** recency is the only signal LRU has. An item read 1,000 times an hour ago ranks below an item read once just now. [Sequential scans](#when-lru-fails-the-scan-problem) turn that into a real outage.

## LRU Implementation: Achieving O(1) Operations

A cache is only useful if it's fast. Both `get` and `put` must be O(1)—anything slower defeats the purpose of caching. The challenge: tracking recency requires ordering, but maintaining sorted order is O(n) or O(log n).

**The Classic Solution: Hash Map + Doubly Linked List**

| Data Structure           | Purpose                | Operation                 |
| ------------------------ | ---------------------- | ------------------------- |
| Hash Map                 | O(1) key lookup        | `map[key] → node pointer` |
| Doubly Linked List (DLL) | O(1) order maintenance | Head = MRU, Tail = LRU    |

**How Operations Work:**

| Operation         | Steps                                     | Complexity |
| ----------------- | ----------------------------------------- | ---------- |
| `get(key)`        | Hash lookup → unlink → relink at head     | O(1)       |
| `put(key, value)` | Update/create at head, evict tail if full | O(1)       |
| Eviction          | Remove tail node, delete from hash map    | O(1)       |

**Why Doubly Linked List?** A singly linked list requires O(n) to find the predecessor for unlinking. Doubly linked lists store `prev` and `next` pointers, enabling O(1) removal from any position.

```mermaid
%%{init: {'htmlLabels': false}}%%
graph TB
    subgraph HashMap ["Hashmap for O(1) access"]
        K1["K1"]
        K2["K2"]
        K3["K3"]
        K4["K4"]
        K5["K5"]
    end

    subgraph DLL ["Doubly Linked List for Order"]
        N1["N1<br/>Key: K1<br/>Value: V1"]
        N2["N2<br/>Key: K2<br/>Value: V2"]
        N3["N3<br/>Key: K3<br/>Value: V3"]
        N4["N4<br/>Key: K4<br/>Value: V4"]
        N5["N5<br/>Key: K5<br/>Value: V5"]
    end

    K1 --> N1
    K2 --> N2
    K3 --> N3
    K4 --> N4
    K5 --> N5

    N1 <--> N2
    N2 <--> N3
    N3 <--> N4
    N4 <--> N5

    Head["Head"] --> N1
    Tail["Tail"] --> N5

```

*LRU Data Structure - hashmap with Doubly linked list*

### Implementation 1: Utilizing JavaScript Map's Insertion Order

```ts collapse={1-9}
class LRUCache<K, V> {
  capacity: number
  cache: Map<K, V>

  constructor(capacity: number) {
    this.capacity = capacity
    this.cache = new Map()
  }

  get(key: K): V | null {
    if (!this.cache.has(key)) {
      return null
    } else {
      const value = this.cache.get(key)!
      // Remove and re-insert to move to end (most recently used)
      this.cache.delete(key)
      this.cache.set(key, value)
      return value
    }
  }

  put(key: K, value: V): void {
    if (this.cache.has(key)) {
      // Update existing key - remove and re-insert
      this.cache.delete(key)
    } else if (this.cache.size >= this.capacity) {
      // Remove least recently used (first key in Map)
      const keyToRemove = this.cache.keys().next().value
      this.cache.delete(keyToRemove)
    }
    this.cache.set(key, value)
  }
}
```

### Implementation 2: Classic Doubly Linked List & Hash Map

```ts collapse={46-106}
class LRUCache {
  capacity: number
  cache: Map<number, ListNode>
  list: DoublyLinkedList

  constructor(capacity: number) {
    this.capacity = capacity
    this.cache = new Map()
    this.list = new DoublyLinkedList()
  }

  get(key: number): number {
    if (!this.cache.has(key)) {
      return -1
    } else {
      const node = this.cache.get(key)!
      // Move to head (most recently used)
      this.list.removeNode(node)
      this.list.addToHead(node)
      return node.value
    }
  }

  put(key: number, value: number): void {
    if (this.cache.has(key)) {
      // Update existing key
      const node = this.cache.get(key)!
      node.value = value
      this.list.removeNode(node)
      this.list.addToHead(node)
    } else {
      if (this.cache.size >= this.capacity) {
        // Remove least recently used (tail)
        const removed = this.list.removeTail()
        if (removed) {
          this.cache.delete(removed.key)
        }
      }
      const node = new ListNode(key, value)
      this.list.addToHead(node)
      this.cache.set(key, node)
    }
  }
}

class ListNode {
  key: number
  value: number
  prev: ListNode | null
  next: ListNode | null

  constructor(key: number, value: number) {
    this.key = key
    this.value = value
    this.prev = null
    this.next = null
  }
}

class DoublyLinkedList {
  head: ListNode | null
  tail: ListNode | null

  constructor() {
    this.head = null
    this.tail = null
  }

  addToHead(node: ListNode): void {
    node.prev = null
    node.next = this.head
    if (this.head) {
      this.head.prev = node
    }
    this.head = node
    if (!this.tail) {
      this.tail = node
    }
  }

  removeNode(node: ListNode): void {
    const { prev, next } = node
    if (prev) prev.next = next
    if (next) next.prev = prev
    if (node === this.head) this.head = next
    if (node === this.tail) this.tail = prev
    node.prev = null
    node.next = null
  }

  removeTail(): ListNode | null {
    if (this.tail) {
      const removed = this.tail
      if (this.head === this.tail) {
        this.head = null
        this.tail = null
      } else {
        this.tail = this.tail.prev
        if (this.tail) {
          this.tail.next = null
        }
      }
      return removed
    }
    return null
  }
}
```

## When LRU Fails: The Scan Problem

LRU equates "recently used" with "important", an assumption that breaks badly during **sequential scans**: full table reads, backups, analytics jobs. Each row is touched once, yet each one pushes a useful entry out.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Before["Before scan (warm cache)"]
        direction TB
        WS1["A (hit 95%)"]
        WS2["B (hit 92%)"]
        WS3["C (hit 88%)"]
        WS4["D (hit 80%)"]
        WS1 --- WS2 --- WS3 --- WS4
    end

    subgraph During["During scan (one-shot reads)"]
        direction TB
        SC1["row 1"]
        SC2["row 2"]
        SC3["..."]
        SC4["row N"]
        SC1 --- SC2 --- SC3 --- SC4
    end

    subgraph After["After scan (poisoned cache)"]
        direction TB
        AF1["row N-3"]
        AF2["row N-2"]
        AF3["row N-1"]
        AF4["row N"]
        AF1 --- AF2 --- AF3 --- AF4
    end

    Before -->|"scan reads M > capacity rows<br/>each read is a miss<br/>each miss evicts the LRU tail"| During
    During -->|"working set displaced<br/>hit rate collapses"| After

```

*A sequential scan reads many cold rows. Each miss inserts a new entry at the MRU end and evicts one from the LRU end, so by the time the scan finishes the working set is gone.*

**Why this matters:** a single `SELECT * FROM large_table` can undo hours of cache warm-up, and the scanned data that displaced the working set is usually never read again.

**An illustration:** take a 10,000-entry cache with a 95% hit rate, and a 50,000-item scan. The scan evicts the entire working set and the hit rate drops to around zero until it is reloaded. If reloading costs 100 ms per item and happens one item at a time, that is 1,000 seconds of degraded service.

### Common LRU Failure Scenarios

| Scenario                   | Why it fails                                   |
| -------------------------- | ---------------------------------------------- |
| Database full table scans  | Analytics queries touch every row once         |
| File system traversals     | `find`, `du` and backup tools read everything  |
| Batch processing           | ETL jobs process datasets sequentially         |
| Memory-mapped file reads   | Sequential file I/O floods the page cache      |
| Warm-up after restart      | Loading a whole dataset in order favours whatever happens to load last |

## Design Choices: Scan-Resistant Algorithms

To overcome LRU's scan vulnerability, several algorithms incorporate additional signals beyond recency. Each makes different trade-offs between complexity, memory overhead, and adaptivity.

### LRU-K: History-Based Filtering

**Mechanism:** Track the timestamps of the last K accesses per item. Evict based on the K-th most recent access time, not the most recent.

**Why It Works:** Items accessed only once (scan data) have no K-th access time and are evicted first. Items with K accesses have proven popularity.

**Best When:**

- Database buffer pools with mixed OLTP/OLAP workloads
- Workloads where frequency is a better predictor than recency
- K can be tuned for the specific access pattern (typically K=2)

**Trade-offs:**

- ✅ Scan-resistant: single-access items evicted quickly
- ✅ Frequency-aware: distinguishes truly popular items
- ✅ LRU-1 degenerates to standard LRU (backward compatible)
- ❌ Requires K timestamps per entry (memory overhead)
- ❌ K parameter needs tuning (workload-dependent)
- ❌ Naive eviction is O(n); requires heap for O(log n)

**Two details the paper adds:**

- **Retained information.** History outlives the cached value. A page evicted after one access is still remembered for a *Retained Information Period* (the paper suggests about 200 seconds for its LRU-2 setting), so a second access can count. Without this, a page must collect K hits while it is resident.
- **Correlated references.** Several touches in quick succession (one transaction reading and then updating a row) are collapsed into one, so a burst does not look like popularity.

The code below implements neither, to keep the core rule visible.

**Real-world example:** The original LRU-K paper ([O'Neil, O'Neil & Weikum, SIGMOD 1993](https://www.cs.cmu.edu/~natassa/courses/15-721/papers/p297-o_neil.pdf)) demonstrated that on a one-hour OLTP trace at small buffer sizes, LRU-1 needed **more than twice the buffer pages** of LRU-2 to match the same hit ratio — the "equi-effective buffer size ratio" the authors used to compare policies. The gain shrinks as buffer size grows, but for memory-constrained workloads with mixed sequential and random access, the improvement is substantial.

```ts collapse={1-10, 45-73}
class LRUKCache {
  capacity: number
  k: number
  cache: Map<number, { value: number; accessTimes: number[] }>

  constructor(capacity: number, k: number = 2) {
    this.capacity = capacity
    this.k = k
    this.cache = new Map()
  }

  get(key: number): number {
    if (!this.cache.has(key)) {
      return -1
    }

    const item = this.cache.get(key)!
    const now = Date.now()

    // Add current access time
    item.accessTimes.push(now)

    // Keep only the last K access times
    if (item.accessTimes.length > this.k) {
      item.accessTimes.shift()
    }

    return item.value
  }

  put(key: number, value: number): void {
    const now = Date.now()

    if (this.cache.has(key)) {
      const item = this.cache.get(key)!
      item.value = value
      item.accessTimes.push(now)
      if (item.accessTimes.length > this.k) {
        item.accessTimes.shift()
      }
    } else {
      if (this.cache.size >= this.capacity) {
        this.evictLRU()
      }
      this.cache.set(key, { value, accessTimes: [now] })
    }
  }

  private evictLRU(): void {
    let oldestTime = Infinity
    let keyToEvict = -1
    let foundShortHistory = false

    for (const [key, item] of this.cache) {
      // Items with fewer than K accesses are always evicted first
      const shortHistory = item.accessTimes.length < this.k
      if (foundShortHistory && !shortHistory) continue

      // Among short histories, plain LRU; otherwise the K-th most recent access
      const time = shortHistory ? item.accessTimes[item.accessTimes.length - 1] : item.accessTimes[0]

      if ((shortHistory && !foundShortHistory) || time < oldestTime) {
        oldestTime = time
        keyToEvict = key
        foundShortHistory = shortHistory
      }
    }

    if (keyToEvict !== -1) {
      this.cache.delete(keyToEvict)
    }
  }
}
```

**Time Complexity Note**: The implementation above has O(n) time complexity for eviction due to the linear scan through all cache entries in `evictLRU()`. For true O(1) operations, you would need:

- **Min-Heap Approach**: Use a min-heap ordered by K-th access time, achieving O(log n) eviction
- **Approximation Approach**: Sample random entries instead of scanning all (trading accuracy for speed)
- **Hybrid Approach**: Maintain sorted structure with periodic rebalancing

In practice, the O(n) eviction complexity is acceptable for small to medium cache sizes (< 10,000 entries), and the simpler implementation reduces bugs and maintenance overhead. For larger caches, production systems typically use approximated LRU-K with sampling.

### 2Q: Probationary Filtering

**Mechanism:** Use two queues to filter first-time accesses before admitting to the main cache. Source: [Johnson & Shasha, VLDB 1994](https://www.vldb.org/conf/1994/P439.PDF).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Req(["Request<br/>get(k)"])

    subgraph A1in["A1in - probationary FIFO (~25%)"]
        direction TB
        P1["k1"]
        P2["k2"]
        P3["k3"]
    end

    subgraph Am["Am - main LRU (~75%)"]
        direction TB
        M1["k4"]
        M2["k5"]
        M3["k6"]
    end

    subgraph A1out["A1out - ghost (keys only)"]
        direction TB
        G1["k7"]
        G2["k8"]
    end

    Req -->|"first access<br/>(miss)"| P1
    Req -->|"re-access after<br/>leaving A1in"| Am

    P3 -.->|"evicted from FIFO"| A1out
    M3 -.->|"evicted from LRU"| Drop(["dropped"])

```

*First-touch keys land in the FIFO probation queue (A1in). The ghost list (A1out) remembers keys recently evicted from A1in, and a miss on one of them loads it straight into the main LRU (Am).*

| Queue               | Type      | Purpose                                |
| ------------------- | --------- | -------------------------------------- |
| A1in (Probationary) | FIFO      | Holds first-time accesses              |
| Am (Main)           | LRU       | Holds proven items (re-referenced)     |
| A1out (Ghost)       | Keys only | Remembers recently evicted A1 items    |

**Why It Works:** Sequential scan data enters A1, gets evicted from A1 (never touching Am), and the main cache remains unpolluted. Only re-referenced items make it to Am. The paper's full 2Q ignores a second hit while the item is still in A1in (treated as a correlated reference) and promotes only on a hit in A1out; its *Simplified 2Q* promotes on the second access to A1. The code below follows the simplified form and has no ghost list.

**Best When:**

- Database buffer pools that need scan resistance.
- Systems requiring O(1) operations without tuning parameters.
- Patent-free implementations required (no patent on 2Q).

**Trade-offs:**

- ✅ True O(1) operations (no heap, no timestamps)
- ✅ Simple to implement and debug
- ✅ Excellent scan resistance
- ✅ No patents
- ❌ Fixed queue sizes may not adapt to workload changes
- ❌ Requires tuning the A1/Am size ratio (typically 25%/75%)
- ❌ Ghost list (A1out) adds memory overhead

**Real-World Example:** PostgreSQL [introduced ARC in 8.0.0](https://www.postgresql.org/docs/release/8.0.0/), discovered IBM's pending US patent, and [backpatched 2Q into 8.0.2](https://www.postgresql.org/about/news/postgresql-802-released-303/) ([LWN coverage](https://lwn.net/Articles/131554/)). The PostgreSQL developers found 2Q provided comparable performance to ARC without legal exposure. They later moved to clock sweep in [8.1](https://www.postgresql.org/docs/release/8.1.0/) for better concurrency characteristics under multi-core load.

```ts collapse={1-18, 70-85}
class TwoQueueCache {
  capacity: number
  a1Size: number
  amSize: number

  // A1: probationary queue (FIFO) - uses Map insertion order
  a1: Map<number, number>

  // Am: main cache (LRU) - uses Map insertion order with re-insertion on access
  am: Map<number, number>

  constructor(capacity: number) {
    this.capacity = capacity
    this.a1Size = Math.floor(capacity * 0.25) // 25% for probationary
    this.amSize = capacity - this.a1Size
    this.a1 = new Map()
    this.am = new Map()
  }

  get(key: number): number {
    // Check main cache first (LRU: re-insert to move to end)
    if (this.am.has(key)) {
      const value = this.am.get(key)!
      this.am.delete(key)
      this.am.set(key, value)
      return value
    }

    // Check probationary queue
    if (this.a1.has(key)) {
      const value = this.a1.get(key)!
      // Promote to main cache
      this.a1.delete(key)
      this.am.set(key, value)

      // Ensure main cache doesn't exceed capacity
      if (this.am.size > this.amSize) {
        this.evictFromAm()
      }

      return value
    }

    return -1
  }

  put(key: number, value: number): void {
    // If already in main cache, update (LRU: re-insert)
    if (this.am.has(key)) {
      this.am.delete(key)
      this.am.set(key, value)
      return
    }

    // If in probationary queue, promote to main cache
    if (this.a1.has(key)) {
      this.a1.delete(key)
      this.am.set(key, value)

      if (this.am.size > this.amSize) {
        this.evictFromAm()
      }
      return
    }

    // New item goes to probationary queue (FIFO)
    this.a1.set(key, value)

    if (this.a1.size > this.a1Size) {
      this.evictFromA1()
    }
  }

  private evictFromA1(): void {
    // Remove oldest item from A1 (FIFO - first key in Map)
    const oldestKey = this.a1.keys().next().value
    if (oldestKey !== undefined) {
      this.a1.delete(oldestKey)
    }
  }

  private evictFromAm(): void {
    // Remove least recently used from Am (LRU - first key in Map)
    const oldestKey = this.am.keys().next().value
    if (oldestKey !== undefined) {
      this.am.delete(oldestKey)
    }
  }
}
```

> **Implementation Note**: This implementation achieves true O(1) operations by leveraging JavaScript Map's guaranteed insertion order (ES2015+). The A1 queue uses FIFO semantics (oldest = first inserted = first key), while Am uses LRU semantics (re-insert on access moves to end, evict from beginning).

### ARC: Adaptive Self-Tuning

**Mechanism:** Maintain two LRU lists (T1 for recency, T2 for frequency) with adaptive sizing based on "ghost lists" that remember recently evicted keys. Source: [Megiddo & Modha, USENIX FAST 2003](https://www.usenix.org/legacy/events/fast03/tech/full_papers/megiddo/megiddo.pdf).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Resident["Resident cache (size = c)"]
        direction LR
        T1["T1 - recency<br/>seen once<br/>(target size = p)"]
        T2["T2 - frequency<br/>seen 2+ times<br/>(target size = c - p)"]
    end

    subgraph Ghost["Ghost lists (keys only)"]
        direction LR
        B1["B1<br/>recently evicted from T1"]
        B2["B2<br/>recently evicted from T2"]
    end

    NewKey(["New key (miss)"]) -->|"insert"| T1
    Hit(["Hit on T1 key"]) -->|"promote"| T2
    T1 -.->|"evict tail"| B1
    T2 -.->|"evict tail"| B2

    GhostHitB1(["Hit on B1<br/>'we kicked out a recent item'"]) ==>|"increase p<br/>(grow T1)"| Adapt
    GhostHitB2(["Hit on B2<br/>'we kicked out a frequent item'"]) ==>|"decrease p<br/>(grow T2)"| Adapt
    Adapt(["Adaptation rule on parameter p"])

```

*Resident lists T1 (recency) and T2 (frequency) sit above ghost lists B1 and B2. A hit on B1 means a recent item was evicted too early, so p grows and T1 expands. A hit on B2 means the same for a frequent item, so p shrinks and T2 expands.*

| List | Contents                | Purpose                         |
| ---- | ----------------------- | ------------------------------- |
| T1   | Recently accessed once  | Recency-focused cache           |
| T2   | Accessed multiple times | Frequency-focused cache         |
| B1   | Keys evicted from T1    | Ghost list for recency misses   |
| B2   | Keys evicted from T2    | Ghost list for frequency misses |

**The Learning Rule:**

- Hit in B1 → "We shouldn't have evicted that recent item" → Increase T1 size
- Hit in B2 → "We shouldn't have evicted that frequent item" → Increase T2 size
- Parameter `p` controls the T1/T2 split and adapts continuously

**Why It Works:** The ghost lists act as a feedback mechanism. ARC learns from its eviction mistakes and automatically adjusts the recency/frequency balance for the current workload.

**Best When:**

- Workloads with unpredictable or shifting access patterns
- Systems where self-tuning eliminates operational burden
- Storage caches, such as ZFS's Adaptive Replacement Cache

**Trade-offs:**

- ✅ Self-tuning: no parameters to configure
- ✅ Handles mixed workloads dynamically
- ✅ Ghost lists provide learning without storing values
- ✅ **Patent expired February 22, 2024** ([US6996676B2](https://patents.google.com/patent/US6996676B2/en)) — now freely usable
- ❌ Memory overhead: 4 data structures + ghost lists can equal cache size
- ❌ More complex to implement and debug
- ❌ Ghost list maintenance adds CPU overhead

**Patent history and industry impact:**

ARC was developed by Nimrod Megiddo and Dharmendra S. Modha at IBM Almaden Research Center. The patent (US6996676B2, filed November 14, 2002, granted February 7, 2006) shaped which systems adopted it:

| System               | Response to the ARC patent                                       |
| -------------------- | ---------------------------------------------------------------- |
| PostgreSQL           | Used ARC in 8.0.0 and 8.0.1, backpatched 2Q into 8.0.2, moved to clock sweep in 8.1 |
| ZFS                  | Adopted ARC at inception (2005); shipped under Sun's CDDL licence, with the ARC paper cited in the source |
| MySQL (InnoDB)       | Uses its own scan-resistant, midpoint-insertion LRU rather than ARC |
| Open-source projects | Generally avoided ARC until the patent expired                   |

ZFS cites the paper in [`arc.c`](https://github.com/openzfs/zfs/blob/master/module/zfs/arc.c) and extends the idea with L2ARC, a second tier on SSD.

```ts collapse={1-21, 70-117}
class ARCCache {
  capacity: number
  p: number // Adaptation parameter: target size of T1

  // Main cache lists
  t1: Map<number, { value: number; timestamp: number }> // Recently accessed once
  t2: Map<number, { value: number; timestamp: number }> // Recently accessed multiple times

  // Ghost lists (keys only)
  b1: Set<number> // Recently evicted from T1
  b2: Set<number> // Recently evicted from T2

  constructor(capacity: number) {
    this.capacity = capacity
    this.p = 0
    this.t1 = new Map()
    this.t2 = new Map()
    this.b1 = new Set()
    this.b2 = new Set()
  }

  get(key: number): number {
    // Check T1: a second access promotes to T2
    if (this.t1.has(key)) {
      const item = this.t1.get(key)!
      this.t1.delete(key)
      this.t2.set(key, { value: item.value, timestamp: Date.now() })
      return item.value
    }

    // Check T2
    if (this.t2.has(key)) {
      const item = this.t2.get(key)!
      item.timestamp = Date.now()
      return item.value
    }

    // Miss: the caller loads the value and calls put(), which consults the ghost lists
    return -1
  }

  put(key: number, value: number): void {
    // If already in cache, update
    if (this.t1.has(key) || this.t2.has(key)) {
      this.t1.delete(key)
      this.t2.set(key, { value, timestamp: Date.now() })
      return
    }

    // A ghost hit adapts p before anything is evicted
    const inB1 = this.b1.has(key)
    const inB2 = this.b2.has(key)
    if (inB1) this.adapt(true) // Increase T1 size
    if (inB2) this.adapt(false) // Increase T2 size

    // Make room first, so the incoming item cannot be the victim
    if (this.t1.size + this.t2.size >= this.capacity) {
      this.replace(inB2)
    }

    // Ghost hits go straight to T2; brand-new items go to T1
    const target = inB1 || inB2 ? this.t2 : this.t1
    this.b1.delete(key)
    this.b2.delete(key)
    target.set(key, { value, timestamp: Date.now() })

    this.trimGhosts()
  }

  private adapt(increaseT1: boolean): void {
    if (increaseT1) {
      const delta = Math.max(1, Math.floor(this.b2.size / this.b1.size))
      this.p = Math.min(this.p + delta, this.capacity)
    } else {
      const delta = Math.max(1, Math.floor(this.b1.size / this.b2.size))
      this.p = Math.max(this.p - delta, 0)
    }
  }

  private replace(hitInB2: boolean): void {
    const fromT1 =
      this.t1.size > 0 && (this.t1.size > this.p || (hitInB2 && this.t1.size === this.p) || this.t2.size === 0)
    const source = fromT1 ? this.t1 : this.t2
    const ghost = fromT1 ? this.b1 : this.b2

    const oldestKey = this.getOldestKey(source)
    if (oldestKey !== null) {
      source.delete(oldestKey)
      ghost.add(oldestKey)
    }
  }

  private trimGhosts(): void {
    // |T1| + |B1| <= c
    while (this.b1.size > 0 && this.t1.size + this.b1.size > this.capacity) {
      this.b1.delete(this.b1.values().next().value!)
    }
    // |T1| + |T2| + |B1| + |B2| <= 2c
    while (this.b2.size > 0 && this.t1.size + this.t2.size + this.b1.size + this.b2.size > 2 * this.capacity) {
      this.b2.delete(this.b2.values().next().value!)
    }
  }

  private getOldestKey(map: Map<number, { value: number; timestamp: number }>): number | null {
    let oldestKey = null
    let oldestTime = Infinity

    for (const [key, item] of map) {
      if (item.timestamp < oldestTime) {
        oldestTime = item.timestamp
        oldestKey = key
      }
    }

    return oldestKey
  }
}
```

> [!IMPORTANT]
> The reference ARC in the paper is O(1) per operation: T1, T2, B1, and B2 are doubly linked lists, eviction takes the tail in O(1), and all four lists together are bounded at `2c` entries. The toy above uses a timestamp scan (O(n)) so the four-list state machine is easier to follow. A production port should mirror the LRU implementation pattern — hash map + DLL per list — and bound `|T1| + |B1| ≤ c`, `|T1| + |T2| + |B1| + |B2| ≤ 2c` exactly as the paper specifies.

### SIEVE: Lazy Promotion (NSDI'24)

**Mechanism:** Maintain a single FIFO queue with one "visited" bit per entry and a "hand" pointer for eviction. Source: [Zhang et al., NSDI 2024](https://www.usenix.org/conference/nsdi24/presentation/zhang-yazhuo).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["Eviction needed"]) --> Look["hand reads slot"]

    Look --> Check{{"visited bit?"}}
    Check -->|"1 (give second chance)"| Clear["clear bit, move hand"]
    Check -->|"0"| Evict["evict slot, move hand"]

    Clear --> Look
    Evict --> Done(["done"])

    Hit(["get(key) - hit"]) -->|"set visited = 1<br/>no list manipulation"| Item["entry stays in place"]
    Miss(["put(key) - miss"]) -->|"insert at head<br/>visited = 0"| Item

```

*On a hit, SIEVE only sets the visited bit: no list manipulation and no lock contention. On eviction, the hand sweeps from tail towards head. Visited entries get a second chance and have their bit cleared; the first unvisited entry is evicted.*

**Why It Works:**

- Items accessed multiple times have their visited bit set and survive the hand sweep
- New items that are never revisited are evicted on the first hand pass (quick demotion)
- No list manipulation on hits = better cache locality and concurrency

**Best When:**

- Web caches with high throughput requirements
- Systems where lock contention is a concern
- Workloads where items tend to be accessed in bursts

**Trade-offs:**

- ✅ Simpler than LRU (no list manipulation on hits)
- ✅ Better throughput (fewer memory operations)
- ✅ One bit per entry (minimal memory overhead)
- ✅ Beats every other algorithm on more than 45% of the 1,559 evaluated traces (next-best beats others on 15%)
- ❌ Not scan-resistant: on block-cache workloads with frequent scans it can have a higher miss ratio than LRU ([NSDI'24 paper, §7.2](https://www.usenix.org/system/files/nsdi24-zhang-yazhuo.pdf))
- ❌ Newer algorithm (2024), less battle-tested than LRU/2Q/ARC

**Real-world example:** SIEVE was evaluated on **1,559 traces / 247 billion requests / 14.8 billion objects** sourced from seven production datasets ([NSDI'24 paper](https://www.usenix.org/system/files/nsdi24-zhang-yazhuo.pdf)). On the CDN1 dataset it reduces miss ratio by **21% on average vs. FIFO** ([author writeup](https://cachemon.github.io/SIEVE-website/blog/2023/12/17/sieve-is-simpler-than-lru/)). It has been adopted as a primitive by [TiDB, Pelikan, and several other open-source caches](https://cachemon.github.io/SIEVE-website/) — Pelikan was originally open-sourced from Twitter, but adoption inside Twitter's production cache fleet is not publicly confirmed.

```ts collapse={1-8, 35-61}
class SIEVECache<K, V> {
  capacity: number
  cache: Map<K, { value: V; visited: boolean }>
  order: K[] // FIFO order: index 0 is the tail (oldest), the end is the head (newest)
  hand: number // Eviction pointer

  constructor(capacity: number) {
    this.capacity = capacity
    this.cache = new Map()
    this.order = []
    this.hand = 0
  }

  get(key: K): V | null {
    const entry = this.cache.get(key)
    if (!entry) return null

    // Lazy promotion: just set the visited bit (no list manipulation)
    entry.visited = true
    return entry.value
  }

  put(key: K, value: V): void {
    if (this.cache.has(key)) {
      const entry = this.cache.get(key)!
      entry.value = value
      entry.visited = true
      return
    }

    // Evict if at capacity
    while (this.cache.size >= this.capacity) {
      this.evict()
    }

    // Insert at head (newest position)
    this.cache.set(key, { value, visited: false })
    this.order.push(key)
  }

  private evict(): void {
    // Move hand from tail toward head, looking for an unvisited item
    while (this.order.length > 0) {
      const key = this.order[this.hand]
      const entry = this.cache.get(key)!

      if (entry.visited) {
        // Give it another chance, reset visited bit; the item stays where it is
        entry.visited = false
        this.hand = (this.hand + 1) % this.order.length
      } else {
        // Evict; the next-newer item slides into the hand's position.
        // An array keeps the example short (splice is O(n)); use a doubly linked list for O(1).
        this.cache.delete(key)
        this.order.splice(this.hand, 1)
        if (this.hand >= this.order.length) this.hand = 0
        return
      }
    }
  }
}
```

**A close relative:** [S3-FIFO](https://s3fifo.com/) (SOSP 2023), from an overlapping group of authors, also drops the linked-list bookkeeping. It uses a small FIFO to filter one-hit wonders, a main FIFO and a ghost queue of recently evicted keys, which gives it the scan filtering that SIEVE lacks.

### Window TinyLFU (Caffeine)

**Mechanism:** Combine a small "window" LRU cache with a large "main" SLRU cache using frequency-based admission filtering. The 2015 paper proposed a fixed 1% window / 99% main split; Caffeine starts there but [adapts the split via a hill-climbing controller](https://github.com/ben-manes/caffeine/wiki/Design) that probes hit-rate as the workload shifts between recency-heavy and frequency-heavy. Source: [Einziger, Friedman & Manes, ACM TOS 2017](https://arxiv.org/pdf/1512.00727).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Req(["Request"])

    subgraph Window["Window LRU (~1%)"]
        W1["recent items<br/>burst absorber"]
    end

    subgraph Filter["TinyLFU admission filter"]
        CMS["4-bit Count-Min Sketch<br/>frequency estimate"]
        Compare{{"freq(candidate)<br/>><br/>freq(victim)?"}}
    end

    subgraph Main["Main SLRU (~99%)"]
        direction TB
        Prob["Probationary"]
        Prot["Protected"]
        Prob -->|"hit"| Prot
        Prot -.->|"demoted on capacity"| Prob
    end

    Req -->|"new key"| W1
    W1 -->|"evicted from window"| CMS
    CMS --> Compare
    Compare -->|"yes"| Prob
    Compare -->|"no"| Drop(["rejected"])

    Prob -.->|"evict tail"| Drop2(["dropped"])

```

*New keys land in a small window LRU. When a key falls out of the window, the TinyLFU filter compares its Count-Min Sketch frequency with that of the victim candidate in the main SLRU. Only the more frequent of the two stays.*

**Why It Works:**

- Window cache absorbs bursty / one-shot traffic so it never reaches the admission filter (recency).
- Main cache uses segmented LRU (probationary → protected, with demotion on pressure).
- Admission filter blocks low-frequency items from polluting the main cache.
- 4-bit `CountMinSketch` is a single shared structure (~8 bytes per cache entry) that gives frequency estimates without per-key counters; an aging step periodically halves all counters so the sketch tracks recent popularity, not all-time popularity.

**Best When:**

- High-throughput Java applications
- Workloads with skewed popularity distributions
- Systems needing near-optimal hit rates with bounded memory

**Trade-offs:**

- ✅ Near-optimal hit rates across most published traces ([Caffeine simulator results](https://github.com/ben-manes/caffeine/wiki/Efficiency))
- ✅ ~8 bytes overhead per entry from the 4-bit CountMinSketch ([Caffeine wiki](https://github.com/ben-manes/caffeine/wiki/Efficiency)) — no ghost lists doubling cache size
- ✅ Battle-tested (Caffeine is the de facto Java cache library; [`moka`](https://github.com/moka-rs/moka) ports it to Rust)
- ❌ More complex than LRU/2Q/SIEVE
- ❌ Requires frequency decay (aging) — adds CPU overhead
- ❌ Reference implementation is Java; ports lag

**Real-world example:** Caffeine's author has [reported](https://news.ycombinator.com/item?id=36465421) that on a trace whose workload mix changes mid-run, adaptive W-TinyLFU reaches almost **40% hit rate while LRU, ARC and LIRS sit at 20%**. The idea behind it: rather than remembering evicted keys (ARC's ghost lists), estimate the frequency of every observed key with a sketch.

## How to Choose

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["Choosing an eviction policy"])

    Q1{{"Frequent full scans<br/>or batch jobs?"}}
    Q2{{"Workload patterns<br/>change over time?"}}
    Q3{{"Skewed popularity<br/>(Zipf-like)?"}}
    Q4{{"Need maximum throughput<br/>and minimal overhead?"}}
    Q5{{"Memory or simplicity<br/>matters most?"}}

    Start --> Q1
    Q1 -->|"yes"| Q5
    Q1 -->|"no"| Q4
    Q2 -->|"yes"| ARC["Pick ARC<br/>(self-tuning)"]
    Q2 -->|"no"| Q3
    Q3 -->|"yes"| WTLFU["Pick W-TinyLFU<br/>(Caffeine, moka)"]
    Q3 -->|"no"| LRU["Pick LRU<br/>(simplest baseline)"]
    Q4 -->|"yes"| SIEVE["Pick SIEVE<br/>(lazy promotion)"]
    Q4 -->|"no"| Q2
    Q5 -->|"yes"| TWOQ["Pick 2Q<br/>(O(1), no patents)"]
    Q5 -->|"no"| ARC

```

*Walk the tree from the access pattern you actually have, not the one you wish you had. Scans push you toward 2Q or ARC; throughput-bound web caches without scans suit SIEVE; shifting workloads push you toward ARC; skewed popularity pushes you toward W-TinyLFU.*

### Side by side

| Factor | LRU | LRU-K | 2Q | ARC | SIEVE | W-TinyLFU |
| ------ | --- | ----- | -- | --- | ----- | --------- |
| Signal | Recency | K-th most recent access | Recency + second-hit filter | Adaptive recency/frequency | Visited bit + FIFO order | Window + frequency estimate |
| Scan resistance | Poor | Good (K > 1) | Good | Very good | Poor | Very good |
| Implementation complexity | Low | High | Medium | High | Low | High |
| Time per operation | O(1) | O(log n) with a heap | O(1) | O(1) | O(1) amortised | O(1) |
| Tuning | None | K | Queue sizes | Automatic | None | Partly automatic |
| Relative throughput | High | Low | Medium | Medium | Highest | High |

### Choosing by workload

| If your workload has... | Choose | Why |
| ----------------------- | ------ | --- |
| Strong temporal locality, nothing special | LRU | Simple and well understood; start here |
| Frequent full scans | 2Q or ARC | Probation keeps one-off reads out |
| Shifting or unpredictable patterns | ARC | Adapts the recency/frequency split itself |
| Skewed (Zipf) popularity | W-TinyLFU | Frequency-based admission |
| High-throughput web or CDN traffic | SIEVE or W-TinyLFU | No list moves on hits, or a better hit rate |
| Tight memory | SIEVE or LRU | Little policy metadata |

## Memory overhead

Metadata takes space that could hold data.

| Algorithm   | Per-entry overhead                              | For 10K entries (64 B values) |
| ----------- | ----------------------------------------------- | ---------------------------- |
| LRU         | ~40-50 bytes (hash + 2 pointers)                | ~1.1 MB                      |
| LRU-K (K=2) | ~56-66 bytes (+ K timestamps)                   | ~1.25 MB                     |
| 2Q          | ~60-80 bytes (2 maps + metadata)                | ~1.35 MB                     |
| ARC         | ~80-120 bytes (4 structures + ghosts)           | ~1.6 MB                      |
| SIEVE       | ~40-50 bytes (hash + queue links) + 1 bit       | ~1.1 MB                      |
| W-TinyLFU   | ~48-58 bytes (hash + links + ~8-byte sketch)    | ~1.2 MB                      |

*Rough, language-dependent estimates: totals are entries × (64 B value + overhead) and exclude key bytes.*

ARC's ghost lists can hold as many evicted keys as the cache holds entries, doubling the number of keys it tracks. Caffeine's W-TinyLFU avoids this by using probabilistic frequency counting instead of ghost lists—competitive hit rates without retaining evicted keys.

## Production Implementations

Real-world systems often use approximated or specialized variants of these algorithms, optimized for their specific constraints.

### Redis: Approximated LRU

Redis uses random sampling instead of tracking exact recency for all keys ([key eviction docs](https://redis.io/docs/latest/develop/reference/eviction/)).

**Mechanism:**

1. Sample N random keys (default: 5, configurable via `maxmemory-samples`).
2. Evict the least recently used among the sampled keys.
3. Repeat until memory is below threshold.

**Why This Design:**

- No linked list = no pointer overhead per key (just 24 bits for the LRU clock).
- No lock contention from list manipulation.
- Sampling 10 keys gets close enough to true LRU for most workloads (Redis docs publish a comparison plot vs. theoretical LRU).

```text title="redis.conf"
maxmemory-policy allkeys-lru
maxmemory-samples 5   # Increase to 10 for near-true LRU accuracy
```

**Since Redis 3.0** the eviction code keeps a persistent **pool of good candidates** across cycles instead of throwing the sample away each iteration, raising accuracy without increasing per-key memory.

Redis also has `allkeys-lfu` and `volatile-lfu` (since 4.0), which approximate frequency with a small probabilistic counter that decays over time. Try them when scans or one-off reads are pushing out popular keys.

**Redis 8.6** added `allkeys-lrm` and `volatile-lrm` (least recently *modified*): only writes refresh the timestamp, so a key that is read often but never updated can still be evicted. That suits caches where age since the last write matters more than read popularity.

### Linux Kernel: MGLRU

The Linux kernel evolved from a two-list approach to Multi-Generational LRU ([kernel docs](https://docs.kernel.org/admin-guide/mm/multigen_lru.html)).

| Era     | Algorithm             | Limitations                           |
| ------- | --------------------- | ------------------------------------- |
| Pre-6.1 | Active/Inactive lists | Binary hot/cold, poor scan resistance |
| 6.1+    | MGLRU                 | Multiple generations, better aging    |

**MGLRU (merged in [Linux 6.1](https://www.phoronix.com/news/MGLRU-In-Linux-6.1), backported to some 5.x kernels):**

- Multiple generations (typically 4) instead of 2 lists.
- Pages move to younger generations when accessed.
- Workload-aware: adapts scan frequency to access patterns.

**Google's deployment results (Chrome OS + Android, [v11 cover letter via Phoronix](https://www.phoronix.com/news/MGLRU-v11-Linux-Perf)):**

- ~40% decrease in `kswapd` CPU usage.
- 85% decrease in low-memory kills at the **75th percentile**.
- 18% decrease in **app launch time** at the **50th percentile** (commonly summarized as "smoother UI").

**Distribution support:** whether MGLRU is on depends on how the kernel was built (`CONFIG_LRU_GEN_ENABLED`); `/sys/kernel/mm/lru_gen/enabled` shows the current state. Fedora, Arch Linux, Debian and Ubuntu kernel configs enable it by default.

### Memcached: Segmented LRU

Memcached uses per-slab-class LRU with modern segmentation, [the default since 1.5.0](https://github.com/memcached/memcached/wiki/ReleaseNotes150) and described in detail on the [Modern LRU blog post](https://memcached.org/blog/modern-lru/).

**Slab Allocator:** Memory is divided into slab classes (64B, 128B, 256B, …). LRU is per-class, not global — eviction from the 128B class only evicts 128B items, even if there are older 256B items.

**Modern Segmented LRU (since 1.5.0):**

| Queue | Purpose                                |
| ----- | -------------------------------------- |
| HOT   | Recently written items (FIFO, not LRU) |
| WARM  | Frequently re-accessed items (LRU)     |
| COLD  | Eviction candidates                    |
| TEMP  | Short TTL, no bumps (off by default)   |

**Key Optimization:** A read does not relink the item; it only sets flags, and items move between queues when they reach a queue tail, which reduces mutex contention on hot keys. (The single LRU in 1.4.x instead limited bumps to once every 60 seconds per item.)

### PostgreSQL: Clock Sweep

PostgreSQL uses clock sweep for buffer pool management since [version 8.1](https://www.postgresql.org/docs/release/8.1.0/).

**Mechanism:**

- Circular buffer array with `usage_count` per buffer (0–5).
- "Clock hand" sweeps through buffers.
- On sweep: if `usage_count > 0`, decrement and skip; if 0, evict.
- On access: increment `usage_count` (saturates at 5).

**Why Clock Sweep:**

- No linked list = no pointer manipulation on buffer access.
- Single atomic increment instead of list relinking.
- Better concurrency than 2Q (which PostgreSQL used briefly after 8.0.2).

**Implementation Detail:** The `nextVictimBuffer` pointer is a simple unsigned 32-bit integer that wraps around the buffer pool. This simplicity enables high concurrency without complex locking. See the [InterDB walk-through](https://www.interdb.jp/pg/pgsql08/01.html) for the full clock-sweep code path.

## Concurrency and Thread Safety

Production caches must handle concurrent access. The key trade-off: simplicity vs. scalability.

| Strategy           | Pros                                                       | Cons                                                  | Used By                                |
| ------------------ | ---------------------------------------------------------- | ----------------------------------------------------- | -------------------------------------- |
| Global mutex       | Simple, correct                                            | Serializes every `get` and every `put`                | Toy caches, low-throughput services    |
| Sharded / striped  | Concurrent access to different shards, predictable tail    | Hot shard bottleneck, eviction skewed across shards   | Java `ConcurrentHashMap`, Go `bigcache`|
| Read-write lock    | Multiple readers, single writer                            | Writer starvation; LRU `get` mutates the order list   | Read-heavy variants only               |
| Lock-free / async  | Best multi-core throughput, no lock-contention tail        | Complex; relies on ring buffers + replay              | Caffeine (read/write buffers + drain)  |

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Req(["get / put (key)"])
    Hash[["hash(key) mod N"]]

    subgraph Shards["N independent LRU stripes (one mutex each)"]
        direction TB
        S0["Stripe 0<br/>HashMap + DLL<br/>+ mutex"]
        S1["Stripe 1<br/>HashMap + DLL<br/>+ mutex"]
        S2["Stripe 2<br/>HashMap + DLL<br/>+ mutex"]
        SN["… Stripe N-1<br/>HashMap + DLL<br/>+ mutex"]
    end

    Req --> Hash
    Hash -->|"shard 0"| S0
    Hash -->|"shard 1"| S1
    Hash -->|"shard 2"| S2
    Hash -->|"shard N-1"| SN

    S0 -->|"unlock"| Done(["return value / ack"])
    S1 -->|"unlock"| Done
    S2 -->|"unlock"| Done
    SN -->|"unlock"| Done

```

*Sharded (striped) LRU: a stable hash routes each request to one of N stripes, each owning its own hash map, doubly linked list and mutex. Throughput scales with N until a hot key concentrates traffic on one stripe.*

> [!NOTE]
> A read-write lock is the wrong default for a strict LRU. Every `get` has to move the touched node to the head of the doubly linked list, which is a write to the order structure even when the value is unchanged. Either drop strictness (e.g. SIEVE's visited bit, CLOCK's `usage_count`) or batch the order updates the way Caffeine does — its read buffer is a striped ring buffer that records hits and a single drain task replays them under the eviction lock, so the read path stays effectively lock-free.

**Production Recommendation:** Don't implement concurrent caches yourself. Use battle-tested libraries:

| Language | Library      | Notes                             |
| -------- | ------------ | --------------------------------- |
| Node.js  | `lru-cache`  | Size limits, TTL support          |
| Java     | Caffeine     | Near-optimal hit rates, lock-free |
| Go       | `groupcache` | Distributed, singleflight         |
| Rust     | `moka`       | Concurrent, TinyLFU-based         |
| Python   | `cachetools` | Simple, extensible                |

## Common Pitfalls

### 1. Cache Stampede (Thundering Herd)

**The Mistake:** Multiple requests miss the cache simultaneously, all hit the backend.

**Why It Happens:** Cache entry expires, N requests arrive before any can repopulate.

**The Consequence:** Backend overwhelmed with N duplicate requests for the same data.

**The Fix:** Use the "singleflight" pattern — only one request fetches, others wait for its result. Go ships [`golang.org/x/sync/singleflight`](https://pkg.go.dev/golang.org/x/sync/singleflight); other ecosystems either provide it (e.g. Caffeine's `LoadingCache`) or it has to be built around the cache.

```ts collapse={1-5, 18-25}
class StampedeProtectedCache<K, V> {
  private cache: Map<K, V>
  private pending: Map<K, Promise<V>> // In-flight requests

  constructor() {
    this.cache = new Map()
    this.pending = new Map()
  }

  async get(key: K, fetch: () => Promise<V>): Promise<V> {
    // Return cached value if present
    if (this.cache.has(key)) return this.cache.get(key)!

    // If another request is fetching, wait for it
    if (this.pending.has(key)) return this.pending.get(key)!

    // This request will fetch
    const promise = fetch()
      .then((value) => {
        this.cache.set(key, value)
        return value
      })
      .finally(() => this.pending.delete(key)) // also clears after a failed fetch
    this.pending.set(key, promise)
    return promise
  }
}
```

### 2. The rest of the usual suspects

| Pitfall | What goes wrong | Fix |
| ------- | --------------- | --- |
| Updating the database and the cache without atomicity | Racing writers leave a stale value behind indefinitely | Invalidate on write and keep a TTL as the backstop ([caching strategies](./caching-strategies-and-failure-modes.md)) |
| No size limit | Out-of-memory crashes, long GC pauses or swapping | Always set a maximum, in bytes if entry sizes vary |
| Wrong key granularity | Too coarse gives a low hit rate, too fine gives high overhead | Match the key to how data is actually read |
| Cold start after deploy | The backend takes the full load at once | Pre-warm, or roll instances gradually |

## References

### Original research papers

- O'Neil, E. J., O'Neil, P. E., & Weikum, G. (1993). [The LRU-K Page Replacement Algorithm For Database Disk Buffering](https://www.cs.cmu.edu/~natassa/courses/15-721/papers/p297-o_neil.pdf). ACM SIGMOD Record, 22(2), 297-306.

- Johnson, T., & Shasha, D. (1994). [2Q: A Low Overhead High Performance Buffer Management Replacement Algorithm](https://www.vldb.org/conf/1994/P439.PDF). VLDB 1994, 439-450.

- Megiddo, N., & Modha, D. S. (2003). [ARC: A Self-Tuning, Low Overhead Replacement Cache](https://www.cs.cmu.edu/~natassa/courses/15-721/papers/arcfast.pdf). USENIX FAST 2003, 115-130.

- Zhang, Y., Yang, J., Yue, Y., Vigfusson, Y., & Rashmi, K.V. (2024). [SIEVE is Simpler than LRU: an Efficient Turn-Key Eviction Algorithm for Web Caches](https://www.usenix.org/conference/nsdi24/presentation/zhang-yazhuo). USENIX NSDI 2024.

- Einziger, G., Friedman, R., & Manes, B. (2017). [TinyLFU: A Highly Efficient Cache Admission Policy](https://dl.acm.org/doi/10.1145/3149371). ACM Transactions on Storage.

### Patents

- [US Patent 6,996,676](https://patents.google.com/patent/US6996676B2/en) - ARC (IBM). Granted February 7, 2006. **Expired February 22, 2024**.

- [US Patent Application 20060069876](https://patents.google.com/patent/US20060069876A1/en) - CAR (IBM). Filed September 30, 2004.

### Production implementations

- [Redis Key Eviction](https://redis.io/docs/latest/develop/reference/eviction/) - Official documentation on approximated LRU.

- [Linux MGLRU Documentation](https://docs.kernel.org/admin-guide/mm/multigen_lru.html) - Kernel documentation for Multi-Generational LRU.

- [PostgreSQL Buffer Manager](https://www.interdb.jp/pg/pgsql08.html) - Detailed explanation of clock sweep algorithm.

- [Caffeine Wiki - Efficiency](https://github.com/ben-manes/caffeine/wiki/Efficiency) - W-TinyLFU benchmarks and design.

- [SIEVE Project Website](https://cachemon.github.io/SIEVE-website/) - Algorithm details and implementations.

- [S3-FIFO](https://s3fifo.com/) - The FIFO-queue relative of SIEVE.

### PostgreSQL history

- [PostgreSQL Mailing List: ARC Patent Discussion](https://www.postgresql.org/message-id/1105941176.22946.36.camel@localhost.localdomain) - Original discussion about patent concerns.

### Further reading

- [CMU 15-445 Database Systems](https://15445.courses.cs.cmu.edu/) - Advanced course covering buffer pool management.

- [MDN Web Docs - Map](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Map) - ES2015 Map insertion order guarantee.
