---
title: "Problem Statement: Structured Clone Algorithm"
description: "Write a deep clone function that handles nested data and cycles, then extend it towards what the platform's structured clone algorithm supports."
date: 2022-05-30
lastVerified: 2027-01-02
tags: ["leadership-and-career", interviews]
---

# Problem Statement: Structured Clone Algorithm

**Difficulty:** low

## Background

The [structured clone algorithm](https://developer.mozilla.org/en-US/docs/Web/API/Web_Workers_API/Structured_clone_algorithm) is how the web platform copies complex JavaScript values. It is used when you `postMessage` to a worker, store a value in IndexedDB, and in other APIs. It is also available directly as [`structuredClone()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone).

## The problem

Implement a function `clone(value)` without calling `structuredClone()`. At minimum it must handle:

1. Nested objects, and arrays of objects and primitives.
2. Cyclic objects and arrays.
3. All primitive types except symbols, which the algorithm cannot clone.

**Stretch:** `RegExp`, `Date`, `Set`, `Map` and typed arrays.

## Why the shortcuts fail

| Attempt | What breaks |
| :--- | :--- |
| `{ ...value }` | Copies one level only |
| `JSON.parse(JSON.stringify(value))` | Throws on cycles and `BigInt`; drops `undefined`; turns `NaN` into `null`, dates into strings, maps and sets into `{}` |
| Naive recursion | Overflows the stack on the first cycle |

## The key idea

Keep a map from each original object to its copy. Before copying an object, look it up; if it is there, return the copy already made. Record the copy **before** copying its children, so a child that points back to its parent finds it.

```mermaid
flowchart TD
  V[Value] --> P{Primitive?}
  P -->|Yes| R[Return it]
  P -->|No| S{Seen before?}
  S -->|Yes| C[Return the existing copy]
  S -->|No| N[Create an empty copy and record it]
  N --> K[Clone children into the copy]
```

The same map also preserves shared references: two properties pointing at one object still point at one object in the copy.

## Reference solution

```javascript title="clone.js"
function clone(value, seen = new Map()) {
  if (typeof value === "symbol" || typeof value === "function") {
    throw new TypeError(`Cannot clone a ${typeof value}`)
  }
  if (value === null || typeof value !== "object") return value
  if (seen.has(value)) return seen.get(value)

  if (value instanceof Date) return remember(new Date(value.getTime()))
  if (value instanceof RegExp) return remember(new RegExp(value.source, value.flags))
  if (value instanceof ArrayBuffer) return remember(value.slice(0))
  if (ArrayBuffer.isView(value)) {
    const buffer = clone(value.buffer, seen)
    const length = value instanceof DataView ? value.byteLength : value.length
    return remember(new value.constructor(buffer, value.byteOffset, length))
  }
  if (value instanceof Map) {
    const copy = remember(new Map())
    for (const [k, v] of value) copy.set(clone(k, seen), clone(v, seen))
    return copy
  }
  if (value instanceof Set) {
    const copy = remember(new Set())
    for (const v of value) copy.add(clone(v, seen))
    return copy
  }

  const tag = Object.prototype.toString.call(value)
  if (!Array.isArray(value) && tag !== "[object Object]") {
    throw new TypeError(`Cannot clone ${tag}`)
  }

  const copy = remember(Array.isArray(value) ? new Array(value.length) : {})
  for (const key of Object.keys(value)) {
    Object.defineProperty(copy, key, {
      value: clone(value[key], seen),
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return copy

  function remember(result) {
    seen.set(value, result)
    return result
  }
}
```

## Points worth discussing

- **Typed array views.** Clone the underlying buffer through the same map, so two views over one buffer still share one buffer.
- **Sparse arrays.** `new Array(length)` plus `Object.keys` keeps the holes.
- **`__proto__`.** A key named `__proto__` can arrive from `JSON.parse`. Assigning it with `copy[key] =` would change the prototype; `defineProperty` creates an ordinary property.
- **What is lost.** Like the native algorithm, this does not preserve prototypes, getters and setters or property descriptors. A class instance comes out as a plain object.
- **What is missing.** The native algorithm also handles `Error`, `Blob`, `File` and more, and can *transfer* an `ArrayBuffer` instead of copying it.
- **Depth.** Very deep structures can overflow the stack. An explicit work list fixes that.
