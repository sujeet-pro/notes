---
title: "Arrays and Hash Maps: Engine Internals and Performance Reality"
description: "How V8 represents arrays, objects, Map and Set through elements kinds, hidden classes and deterministic hash tables, and which patterns push code onto the slow paths."
date: 2026-01-27
lastVerified: 2027-01-02
tags: [algorithms, "data-structures", "computer-science", javascript, v8, performance]
---
# Arrays and Hash Maps: Engine Internals and Performance Reality

Big O hides most of the story. A JavaScript array is usually fast to index, until one sparse write pushes V8 into dictionary storage. `Map` and plain objects both promise O(1) lookups, until collisions, resizing or a zoo of object shapes take over the hot path.

This note walks through the three representations behind that behaviour: [elements kinds](https://v8.dev/blog/elements-kinds) for arrays, [hidden classes](https://v8.dev/blog/fast-properties) for objects, and [ordered hash tables](https://chromium.googlesource.com/v8/v8/+/main/src/objects/ordered-hash-table.h) for `Map` and `Set`. The common thread is that demotions to a slower representation are **mostly one-way**, so it helps to know what triggers them.

Memory layout is the other half. Contiguous data rides the CPU cache, while a hash lookup or a pointer chase often pays for a cache miss.

## V8 Array Internals: Elements Kinds

The V8 blog counts [21 elements kinds](https://v8.dev/blog/elements-kinds), distinguished by what an array can hold and whether it has gaps. The engine emits specialized machine code per kind, and transitions move only "downward" through a lattice from specific to more general. Normally an array that becomes `HOLEY_*` or `PACKED_DOUBLE_*` stays there for its lifetime. The exception is recent V8: since [a February 2025 change](https://github.com/v8/v8/commit/785a0f6419) (V8 13.6, so Node.js 24+), an `Array.prototype.fill` that overwrites the whole array can move it back to a more specific kind, including a packed one. Older versions never re-packed on `fill`[^v8devfill], and a partial `fill` or an element-by-element loop still doesn't.

[^v8devfill]: jmrk (V8 team), [_"Does JavaScript's `Array.prototype.fill()` always create a packed array?"_, Stack Overflow](https://stackoverflow.com/questions/79289807/does-javascripts-array-prototype-fill-always-create-a-packed-array) — accepted answer from a V8 developer, describing behaviour before the [February 2025 change](https://github.com/v8/v8/commit/785a0f6419): "The current state of things is that `A.p.fill()` never changes the holeyness/packedness of the array it operates on." The [elements-kinds post](https://v8.dev/blog/elements-kinds) now notes the `fill` exception (update of 2025-02-28).

```mermaid
%% Diagram: V8 elements-kinds lattice (one-way transitions)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    PSE["PACKED_SMI_ELEMENTS"]
    PDE["PACKED_DOUBLE_ELEMENTS"]
    PEE["PACKED_ELEMENTS"]
    HSE["HOLEY_SMI_ELEMENTS"]
    HDE["HOLEY_DOUBLE_ELEMENTS"]
    HEE["HOLEY_ELEMENTS"]
    DICT["DICTIONARY_ELEMENTS"]

    PSE -- "push float" --> PDE
    PSE -- "push string / object" --> PEE
    PDE -- "push string / object" --> PEE
    PSE -- "delete or sparse write" --> HSE
    PDE -- "delete or sparse write" --> HDE
    PEE -- "delete or sparse write" --> HEE
    HSE -- "push float" --> HDE
    HDE -- "push string / object" --> HEE
    HSE -- "push string / object" --> HEE
    HEE -- "very sparse" --> DICT
    HDE -- "very sparse" --> DICT
    HSE -- "very sparse" --> DICT
```

*Elements-kinds lattice. Arrows show the normal one-way transitions (the full-range `fill` exception on V8 13.6+ is not drawn); element-by-element writes never take a `HOLEY_*` or `DICTIONARY` array back to a packed kind.*

### The Elements Kind Hierarchy

The most common kinds, ordered from fastest to slowest:

| Elements Kind          | Contents                            | Access Pattern              |
| ---------------------- | ----------------------------------- | --------------------------- |
| PACKED_SMI_ELEMENTS    | Small integers (Smis) only[^smi]    | Direct memory offset        |
| PACKED_DOUBLE_ELEMENTS | Floating-point numbers              | Unboxed 64-bit doubles      |
| PACKED_ELEMENTS        | Any values (mixed)                  | Boxed elements, type checks |
| HOLEY_SMI_ELEMENTS     | Small ints with gaps                | Hole check on every access  |
| HOLEY_DOUBLE_ELEMENTS  | Doubles with gaps                   | Hole check + unboxing       |
| HOLEY_ELEMENTS         | Mixed with gaps                     | Hole check + type check     |
| DICTIONARY_ELEMENTS    | Sparse indices                      | Hash table lookup           |

[^smi]: The Smi range depends on the build: −2³⁰ to 2³⁰−1 with [pointer compression](https://v8.dev/blog/pointer-compression) (Chrome) and on 32-bit platforms; −2³¹ to 2³¹−1 in default 64-bit Node.js.

```js title="Elements kind transitions" collapse={1-2}
// Illustrating one-way transitions

const arr = [1, 2, 3] // PACKED_SMI_ELEMENTS (optimal)
arr.push(4.5) // → PACKED_DOUBLE_ELEMENTS (still good)
arr.push("string") // → PACKED_ELEMENTS (boxed, slower)
arr[100] = "x" // → HOLEY_ELEMENTS (holes at 5-99)
// Stays HOLEY_* even if you then assign indices 5-99 one by one
```

### Why Holes Are Expensive

Holes force every read to first check the elements store for V8's internal `the_hole` sentinel and, if it matches, walk the prototype chain looking for a real binding. The V8 team is explicit that "operations on holey arrays require additional checks and expensive lookups on the prototype chain"[^holey]. Reading past `array.length` also walks the prototype chain, and V8 remembers that the load site had to handle it, so that site never gets as fast again. In the V8 team's example, fixing one off-by-one in a loop made it **6× faster**[^holey]. Keep the scale in mind: that figure is for the out-of-bounds read. The same post says that for real-world code the holey-versus-packed difference is usually too small to matter or even measure[^holey].

[^holey]: Mathias Bynens, [_Elements kinds in V8_](https://v8.dev/blog/elements-kinds) — see "Avoid reading beyond the length of the array" and "PACKED vs. HOLEY kinds".

```js title="Hole check overhead" collapse={1-2}
// Demonstrating the prototype chain lookup cost

const arr = [1, , 3] // HOLEY_SMI_ELEMENTS

// Accessing arr[1] requires:
// 1. Probe arr's elements store at index 1 → finds the_hole sentinel
// 2. Walk Array.prototype, Object.prototype looking for index 1
// 3. Return undefined

// Contrast with packed array:
const packed = [1, 2, 3]
// Accessing packed[1]:
// 1. Direct memory read at (base + 1 * element_size)
// 2. Return value
```

### Dictionary Mode: When Arrays Become Hash Maps

Sparse arrays — those with large gaps between indices — switch to dictionary-mode elements, sometimes called slow elements in the V8 source. The exact heuristic is not part of the public contract, but in practice V8 falls back when allocating a dense backing store would waste too much memory relative to occupied slots[^fastprops].

[^fastprops]: Camillo Bruni, [_Fast properties in V8_](https://v8.dev/blog/fast-properties) — "Fast or Dictionary Elements".

```js title="Triggering dictionary mode" collapse={1-2}
// Sparse assignment forces hash table storage

const arr = []
arr[0] = "first"
arr[1000000] = "sparse" // DICTIONARY_ELEMENTS

// Now arr[0] access requires:
// 1. Hash the key "0"
// 2. Probe the hash table
// 3. Return value if found

// Memory comparison (approximate):
// Dense arr[0..999999]: ~8MB of slots in 64-bit Node.js (1M × 8 bytes), half that with pointer compression
// Sparse with 2 elements: a small hash table, orders of magnitude smaller
```

Dictionary mode makes sense for genuinely sparse data. The trade-off: random access degrades from O(1) direct indexing to O(1) average hash lookup with potential O(n) worst-case on collision chains.

## V8 Object Internals: Hidden Classes and Shapes

Objects in V8 use [hidden classes](https://v8.dev/blog/fast-properties) (also called "shapes" or, internally, "maps" — not to be confused with the JavaScript `Map` data structure). A hidden class describes an object's memory layout: which named properties exist and at what offset, the object's prototype, and a transition tree linking related shapes.

### Shape Transitions and Inline Caching

When V8 first sees a property access like `obj.x`, it doesn't know where `x` is stored. After the first access, it caches the property's offset for that shape. Subsequent accesses to objects with the same shape use this "inline cache" for direct memory access.

```mermaid
%% Diagram: Hidden class transition tree built by adding properties in different orders
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    M0["Map M0<br/>{ }"]

    M0 -- "add x" --> M1["Map M1<br/>{ x }"]
    M0 -- "add y" --> M2["Map M2<br/>{ y }"]

    M1 -- "add y" --> M3["Map M3<br/>{ x, y } - shape A"]
    M2 -- "add x" --> M4["Map M4<br/>{ y, x } - shape B"]

    P1["p = { x:1, y:2 }<br/>shape A"] -.-> M3
    P2["q = { x:3, y:4 }<br/>shape A"] -.-> M3
    P3["r = { y:5, x:6 }<br/>shape B"] -.-> M4

    note["Calling getX(p), getX(q): IC stays monomorphic on shape A.<br/>Then calling getX(r) introduces shape B - IC becomes polymorphic."]
    M4 -.-> note
```

*Hidden-class transition tree built by adding properties in two different orders. Objects that share a transition path share a hidden class; diverging the order forks the tree and prevents inline-cache sharing.*

```js title="Hidden class optimization" collapse={1-2}
// Demonstrating shape-based optimization

// All objects with same property order share a hidden class
function createPoint(x, y) {
  const p = {}
  p.x = x // Transition: {} → {x}
  p.y = y // Transition: {x} → {x, y}
  return p
}

const p1 = createPoint(1, 2)
const p2 = createPoint(3, 4)
// p1 and p2 share the same hidden class

function getX(point) {
  return point.x // After first call: inline cached
}

getX(p1) // Misses cache, caches offset for shape {x,y}
getX(p2) // Hits cache! Direct memory read at cached offset
```

### Polymorphism Kills Performance

When a function receives objects with different shapes, V8's inline cache becomes "polymorphic" (2-4 shapes) or "megamorphic" (many shapes). Megamorphic sites give up their per-site cache and fall back to a [shared stub cache](https://github.com/v8/v8/blob/main/src/ic/stub-cache.h) and runtime lookup.

```mermaid
%% Diagram: Inline cache state progression on a single property load
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    U["Uninitialized\n(first call, no cache)"]
    M["Monomorphic\n1 shape seen\ndirect load at cached offset"]
    P["Polymorphic\n2-4 shapes\nsmall lookup table"]
    G["Megamorphic\n5+ shapes\nshared stub cache / runtime lookup"]

    U --> M
    M --> P
    P --> G
    G -.-> G

    note["Stays megamorphic:\nthe IC for this site\nno longer keeps\nits own cache."]
    G -.-> note
```

*Inline-cache state progression. A call site moves from monomorphic to polymorphic to megamorphic as it sees more shapes; only the monomorphic state achieves a single, direct memory load.*

```js title="Polymorphism degradation" collapse={1-2}
// Demonstrating inline cache pollution

function getX(obj) {
  return obj.x
}

// Creating objects with different shapes
const a = { x: 1 } // Shape: {x}
const b = { y: 2, x: 3 } // Shape: {y, x} — different!
const c = { x: 4, y: 5 } // Shape: {x, y} — also different!
const d = { z: 6, x: 7 } // Shape: {z, x}
const e = { x: 8, z: 9 } // Shape: {x, z}

// Calling with many shapes forces megamorphic
;[a, b, c, d, e].forEach(getX)
// getX is now megamorphic — falls back to the shared stub cache / runtime lookup
```

### Delete Destroys Optimization

The `delete` operator is particularly expensive. It typically forces the object into slow / dictionary properties[^fastprops], an in-object representation that drops the descriptor array and disables inline caches for that object.

```js title="Delete operator consequences" collapse={1-2}
// Why delete is slow

const obj = { a: 1, b: 2, c: 3 }
// obj uses fast properties (hidden class)

delete obj.b
// obj transitions to dictionary mode
// All subsequent property accesses use hash lookups

// Preferred alternative:
const obj2 = { a: 1, b: 2, c: 3 }
obj2.b = undefined // Maintains shape, just clears value
// obj2 keeps fast properties
```

## Hash Map Internals: V8's Deterministic Hash Tables

JavaScript's `Map` and `Set` must iterate in insertion order — `Map.prototype.forEach` is specified to visit each `[[MapData]]` record "in original key insertion order"[^mapspec]. A textbook open-addressed hash table reorders keys on every rehash, so V8 implements `Map`/`Set` with an [`OrderedHashTable`](https://chromium.googlesource.com/v8/v8/+/main/src/objects/ordered-hash-table.h) modelled on Tyler Close's deterministic hash table[^close][^pechkurov].

[^mapspec]: TC39, [_ECMA-262, §24.1.3.5 Map.prototype.forEach_](https://tc39.es/ecma262/#sec-map.prototype.foreach).
[^close]: Jason Orendorff, [_Deterministic hash tables_](https://wiki.mozilla.org/User:Jorend/Deterministic_hash_tables), a description of Tyler Close's design, which V8's `ordered-hash-table.h` cites as the basis of `OrderedHashTable`.
[^pechkurov]: Andrey Pechkurov, [_V8 Deep Dives: Understanding Map Internals_](https://itnext.io/v8-deep-dives-understanding-map-internals-45eb94a183df) — annotated walk-through of `OrderedHashTable`, including capacity = `2 × numBuckets` and the per-entry `chain` slot.

### Dual Data Structure Design

V8's `OrderedHashTable` keeps two cooperating regions in a single backing store:

1. **Hash table** — `numBuckets` head-of-chain indices, sized to a power of two.
2. **Data table** — entry records appended strictly in insertion order; each record carries a key, value(s), and a `chain` field linking to the next entry in the same bucket.

```mermaid
%% Diagram: V8 OrderedHashTable layout (used by Map / Set)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph HashTable["Hash table (numBuckets, power of 2)"]
        direction TB
        B0["bucket[0] -> 2"]
        B1["bucket[1] -> 0"]
        B2["bucket[2] -> 1"]
        B3["bucket[3] -> -1 (empty)"]
    end

    subgraph DataTable["Data table (insertion order, capacity = 2 * numBuckets)"]
        direction TB
        E0["[0] key='first'\nval=1, chain=-1"]
        E1["[1] key='second'\nval=2, chain=-1"]
        E2["[2] key='third'\nval=3, chain=-1"]
        E3["[3] tombstone (deleted)"]
    end

    B0 --> E2
    B1 --> E0
    B2 --> E1

    note["Lookup: hash key, mask to bucket, follow head index, walk chain.\nIteration: walk data table 0..N+deleted, skip tombstones."]
    DataTable -.-> note
```

*V8 OrderedHashTable layout: each hash bucket points into a data table that stores entries in insertion order. Chains are followed via per-entry next-index pointers.*

Lookup: hash the key → mask to a bucket → follow the bucket's head index into the data table → walk the chain via per-entry `next` indices.
Iteration: walk the data table from index 0 to `NumberOfElements + NumberOfDeletedElements`, skipping tombstones. This is O(n) overall and O(1) per element.

### Hash Code Computation

V8 computes hash codes differently by key type:

| Key Type              | Hash Strategy                                                                                | Storage                                                  |
| --------------------- | -------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Small integers (Smis) | Bit-mix of the value                                                                         | Recomputed on access                                     |
| Heap numbers          | Bit-mix of the underlying double bits                                                        | Recomputed on access                                     |
| Strings               | Seeded `rapidhash` for regular strings; seeded permutation of the encoded value for array-index strings (patched releases, March 2026)[^hashdosmar26] | Cached in `raw_hash_field` of `v8::internal::Name`       |
| Symbols               | Random per-symbol value                                                                      | Cached in the symbol's hash field                        |
| Objects               | Random per-object value, generated on first use                                              | Hidden in the properties backing store (see below)[^hidehash] |

The per-object value is just a random number, independent of the object's contents — V8 cannot recompute it later, so it must store it[^hidehash]. Random per-object hashes stop attackers from predicting which object keys will collide. String keys are only as safe as the string hash, which has had holes (next section), so keep Node.js patched.

### Memory Optimization: Hash Code Hiding

When a JavaScript object is used as a `Map`/`WeakMap` key, V8 needs to remember a per-object hash code. Storing it as a private symbol used to trigger a hidden-class transition on the key, polluting unrelated property accesses. V8 6.3 moved the hash code into the object's own properties backing store[^hidehash]:

- **Empty properties store** — write the hash code directly into that slot on the `JSObject`.
- **Array-backed properties store** — that array is capped at 1022 entries, so its length only needs 10 of the 31 Smi bits. V8 packs the 21 spare bits with the hash code.
- **Dictionary-backed properties store** — add one extra slot at the head of the dictionary for the hash code; the relative cost is low because dictionaries are already large.

This change yielded a ~500% improvement on the SixSpeed Map/Set benchmark and a ~5% improvement on ARES-6 Basic[^hidehash]. It is an optimisation about **how object keys are hashed**, not about `Map`'s own size; a `Map` itself can hold many more than 1022 entries.

[^hidehash]: Sathya Gunasekaran, [_Optimizing hash tables: hiding the hash code_](https://v8.dev/blog/hash-code) — V8 v6.3.

## Collision Resolution and HashDoS

V8 does not use one collision strategy for every internal hash table. The two most relevant for application-level performance are:

| Table                                          | Collision strategy                                       | Used by                                              |
| ---------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------------- |
| `OrderedHashTable`                             | Separate chaining (per-entry next-index)                 | `Map`, `Set`                                         |
| `OffHeapHashTable` / `HashTable` subclasses    | Open addressing with quadratic probing                   | String table (string interning), `NameDictionary` for slow-mode object properties, `EphemeronHashTable` for `WeakMap` / `WeakSet` |

For an `OrderedHashTable`, every collision walks the chain via the per-entry `chain` slot. With pathological inputs an attacker can force every key into one bucket, degrading lookup and insertion to O(n) per operation and O(n²) for a batch insert. The string table is similarly vulnerable: its quadratic probe sequence becomes a linear walk if every key lands on the same first-probe slot[^hashdosmar26].

```mermaid
%% Diagram: Collision strategies in V8 - separate chaining vs open addressing
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Chain["Separate chaining (OrderedHashTable: Map / Set)"]
        direction TB
        CB0["bucket[0]"] --> CE0["entry A\nchain -> 1"]
        CE0 --> CE1["entry B\nchain -> 2"]
        CE1 --> CE2["entry C\nchain = -1"]
        CB1["bucket[1]"] --> CD0["entry D\nchain = -1"]
    end

    subgraph Open["Open addressing + quadratic probing (string table, NameDictionary)"]
        direction TB
        OS0["slot 0: A"] --> OS1["slot 1: B (probe +1)"]
        OS1 --> OS3["slot 3: C (probe +1+2)"]
    end

    note["Adversarial keys collapse both:\nchain length grows to N (chaining),\nprobe sequence becomes a linear walk (open addressing)."]
    Chain -.-> note
    Open -.-> note
```

*Separate chaining (`OrderedHashTable`) versus open addressing with quadratic probing (string table, `NameDictionary`). Adversarial keys turn either into a linear walk.*

[^hashdosmar26]: Joyee Cheung, [_Developing a minimally HashDoS resistant, yet quickly reversible integer hash for V8_](https://nodejs.org/en/blog/vulnerability/march-2026-hashdos) — covers V8 string-table layout, quadratic probing, and the integer-index hash.

### HashDoS in Node.js

> [!WARNING]
> The V8 team does not class HashDoS as a security vulnerability. Node.js does, because a single malicious request can stall the event loop for tens of seconds[^july2025rel][^hashdosmar26].

- **[CVE-2025-27209](https://nvd.nist.gov/vuln/detail/CVE-2025-27209)** — V8's switch to the [`rapidhash`](https://github.com/Nicoshev/rapidhash) string hash in Node.js v24.0.0 left the algorithm constants hard-coded instead of seeded. An attacker who could feed strings into the server (JSON keys, query parameters, header names) could pre-compute colliding inputs without knowing any runtime secret. Affects only the **24.x** release line; fixed in **Node.js v24.4.1** by reverting to a seeded hash and later wiring up rapidhash's seed-generation routine[^july2025rel][^hashdosmar26].
- **[CVE-2026-21717](https://cve.mitre.org/cgi-bin/cvename.cgi?name=CVE-2026-21717)** — V8 stored the hash of an "array-index string" (a decimal-integer string whose value fits in 24 bits) directly as `(length << 24) | value`. Because that hash was deterministic and unseeded, a remote attacker could use a 2 MB JSON payload to wedge `JSON.parse` for ~30 seconds on a fast laptop. Mitigated in the [March 2026 Node.js security release](https://nodejs.org/en/blog/vulnerability/march-2026-security-releases) with a new seeded, efficiently invertible permutation hash for integer-index strings[^hashdosmar26].

[^july2025rel]: Node.js Project, [_Tuesday, July 15, 2025 Security Releases_](https://nodejs.org/en/blog/vulnerability/july-2025-security-releases) — explicitly: "This vulnerability affects Node.js v24.x users."

```js title="HashDoS impact pattern" collapse={1-2}
// Illustrative pattern — do not adapt for attacks.

// If an attacker can choose keys that collide on the same bucket
// (string table) or the same Map bucket (OrderedHashTable):
const map = new Map()
for (const k of attackerControlledKeys) map.set(k, 1) // O(n) per insert
// Total: O(n²); with ~2 MB payload this stalls the event loop for tens of seconds.

// Mitigations: keep Node.js patched, JSON-schema-validate untrusted input,
// cap request size and key cardinality, and avoid using attacker-controlled
// strings as Map keys without normalization.
```

### Load Factor and Resizing

V8's `OrderedHashTable` uses a load-factor constant of **2 entries per bucket**: capacity = `numBuckets × 2`, both always powers of two[^pechkurov]. An empty `Map` starts with 2 buckets and capacity 4. When inserting would exceed `capacity` (counting present + tombstoned entries), V8 rehashes:

1. Allocate a new table, doubling `numBuckets` and rounding to a power of two.
2. Re-mask each live key into its new bucket.
3. Copy live entries to the new data table in their current insertion order.
4. Discard tombstones.

The same routine compacts the table (without growing it) when the deleted-element count dominates. Rehashing is O(n) per event but amortises to O(1) per insertion; in latency-sensitive code paths the spike still matters and `Map` offers no capacity hint to avoid it.

```mermaid
%% Diagram: OrderedHashTable resize / rehash sequence
%% Type: sequenceDiagram
sequenceDiagram
    participant Caller as Map.set(k, v)
    participant Old as Old table (N buckets)
    participant Alloc as Allocator
    participant New as New table (2N buckets)

    Caller->>Old: insert (k, v)
    Old->>Old: present + tombstones >= capacity?
    alt below capacity
        Old-->>Caller: append to data table, link chain
    else at capacity
        Old->>Alloc: request 2N buckets, 4N data slots
        Alloc->>New: allocate
        loop each live entry in insertion order
            Old->>New: re-mask key, copy entry, drop tombstones
        end
        New-->>Caller: append (k, v) into new table
        Note over Old: discarded (GC)
    end
```

*`OrderedHashTable` resize: when present plus deleted entries reach capacity, V8 allocates a bigger table and copies the live entries in insertion order.*

## Map vs Object vs Array

| Criterion | Array | Object | Map |
| :--- | :--- | :--- | :--- |
| Sequential dense data | ✅ Best | ❌ Wrong tool | ❌ Wrong tool |
| String-keyed lookups | ❌ | ✅ Good with a stable shape | ✅ Best with frequent changes |
| Non-string keys | ❌ | ❌ Coerced to strings | ✅ Any value |
| Iteration order | ✅ Index order | ⚠️ Integer-like keys first, then insertion order | ✅ Insertion order |
| Frequent add and delete | ⚠️ Cheap only at the end | ❌ `delete` is slow | ✅ Designed for it |
| Memory | ✅ Best when dense | ⚠️ Hidden-class overhead | ⚠️ Hash-table overhead |

Microbenchmarks often show `Map` beating `Object` for dynamic keys, especially with many inserts and deletes. The ratios swing with engine version, key distribution, shape stability and whether the benchmark accidentally rewards monomorphic access, so treat any table of multipliers as being about that workload only. Objects still win when the shape is stable and call sites are monomorphic.

## Cache Locality: Why Memory Layout Matters

Modern CPUs fetch memory in cache lines — 64 bytes on x86_64 and most ARMv8 cores, 128 bytes on Apple Silicon performance cores. Accessing one element loads adjacent bytes for free, so contiguous traversal of a `Float64Array` reads roughly one cache line per eight elements while a sparse hash-table walk often pays one cache miss per lookup.

### Array Contiguous Advantage

```js title="Cache-friendly vs cache-hostile" collapse={1-2}
// Demonstrating cache effects

// Cache-friendly: sequential access
const arr = new Array(1000000).fill(0)
for (let i = 0; i < arr.length; i++) {
  arr[i] += 1 // Adjacent memory, cache hits
}

// Cache-hostile: random access
const indices = [...Array(1000000).keys()].sort(() => Math.random() - 0.5)
for (let i = 0; i < indices.length; i++) {
  arr[indices[i]] += 1 // Random jumps, cache misses
}

// On commodity hardware sequential access is typically several times
// faster than random access on the same data, driven almost entirely
// by L1/L2 hit rate. The exact multiplier depends on working-set size,
// CPU prefetcher, and DRAM latency — measure before quoting numbers.
```

### Typed Arrays: Maximum Cache Efficiency

For numeric data, [TypedArrays](https://tc39.es/ecma262/#sec-typedarray-objects) are the only structure the spec guarantees is backed by an `ArrayBuffer` with a fixed element width and contiguous bytes:

```js title="TypedArray memory layout" collapse={1-2}
// TypedArrays for performance-critical numeric work

const floats = new Float64Array(1000000)
// Guaranteed: 1000000 × 8 bytes = 8MB contiguous

// Regular array equivalent:
const regular = new Array(1000000).fill(0.0)
// 0.0 is stored as a Smi; V8 switches to doubles only once a non-integer is written
// Adding a string element forces another elements-kind transition

// TypedArrays: fixed size, fixed type, maximum cache efficiency
// Regular arrays: flexible, but optimization is fragile
```

## Practical Recommendations

### Arrays

1. **Keep them dense.** Do not skip indices, use `delete arr[i]`, or read past `length`.
2. **Pre-allocate with care.** On V8 13.6+ (Node.js 24+), `new Array(n).fill(value)` ends up packed. On older engines it stays holey, so `push` onto `[]` if that matters.
3. **Keep element types uniform.** Adding a float to small integers moves the array to doubles; adding a string moves it to boxed elements.
4. **Use TypedArrays for heavy numeric work.** Contiguous memory and one type, by construction.

### Objects

1. **Initialize every property in the constructor**, always in the same order, so instances share a hidden class.
2. **Avoid `delete`** in hot code; assign `undefined` or `null`.
3. **Do not use objects as hash maps** with dynamic keys in hot paths.

### Maps

1. **Default to `Map` or `Set`** for dynamic keyed collections, non-string keys, or guaranteed iteration order.
2. **Mind resizes** in latency-sensitive paths: a rehash is O(n), and JavaScript gives you no way to pre-size a `Map`.
3. **For a handful of fixed keys**, a plain object is simpler and usually lighter.

For untrusted input, keep Node.js patched against string-hashing fixes, and validate and size-cap any payload whose strings become hash-table keys.

## References

- [ECMA-262, latest editor's draft](https://tc39.es/ecma262/) — ECMAScript Language Specification, including `Map`/`Set` insertion-order requirements and TypedArray semantics.
- [Elements kinds in V8](https://v8.dev/blog/elements-kinds) — V8 blog on array internal representations and the lattice of transitions.
- [Fast properties in V8](https://v8.dev/blog/fast-properties) — V8 blog on hidden classes, in-object / fast / slow properties, and hole semantics.
- [Optimizing hash tables: hiding the hash code](https://v8.dev/blog/hash-code) — V8 blog on storing object hash codes inside the properties backing store.
- [V8 source — `src/objects/ordered-hash-table.h`](https://chromium.googlesource.com/v8/v8/+/main/src/objects/ordered-hash-table.h) — primary source for `Map`/`Set` internals (load factor, chain layout).
- [V8 Deep Dives: Understanding Map Internals](https://itnext.io/v8-deep-dives-understanding-map-internals-45eb94a183df) — annotated walk-through of `OrderedHashTable`.
- [Node.js — July 2025 security releases (CVE-2025-27209)](https://nodejs.org/en/blog/vulnerability/july-2025-security-releases) — official advisory for the rapidhash HashDoS.
- [Node.js — Developing a HashDoS-resistant integer hash for V8 (March 2026)](https://nodejs.org/en/blog/vulnerability/march-2026-hashdos) — design write-up for the CVE-2026-21717 mitigation.
- [A tour of V8: object representation](https://jayconrod.com/posts/52/a-tour-of-v8-object-representation) — older but still useful deep dive into V8 object internals.