---
title: JavaScript Polyfills and Utilities
description: "Spec-faithful polyfills for the core array iteration methods and Promise combinators, plus debounce and throttle, with the edge cases that naive versions get wrong."
date: 2022-03-21
lastVerified: 2027-01-02
tags: ["computer-science", "design-patterns"]
---

# JavaScript Polyfills and Utilities

A polyfill adds a missing standard API to a runtime, written in JavaScript. Writing one is also a good way to find out what a built-in really does: the happy path takes five lines, and the rest of the specification is about holes, empty inputs and things that are not promises.

In production, use a maintained set such as [core-js](https://github.com/zloirock/core-js). The code here is for understanding the behaviour. The array methods are old (ES5, and ES2015 for `find`), as are `Promise.all` and `Promise.race`, so modern runtimes only ever lack the newer ones like `Promise.allSettled` (ES2020) and `Promise.any` (ES2021).

## Rules for a well-behaved polyfill

1. **Install only when missing.** Feature-detect, never overwrite. (This does not catch a native method that exists but is buggy.)
2. **Define it as non-enumerable.** Plain assignment to `Array.prototype` makes the method show up in every `for...in` loop over an array. `Object.defineProperty` defaults to `enumerable: false`.
3. **Use strict mode.** Otherwise a `this` of `null` silently becomes the global object.
4. **Copy the observable behaviour**, including the errors thrown and the order of the checks.

```js
"use strict"

function define(target, name, value) {
  if (typeof target[name] === "function") return
  Object.defineProperty(target, name, { value, writable: true, configurable: true })
}
```

## Array iteration methods

These methods share a preamble. They are generic, so `this` can be any array-like object. The length is read once, before the loop, so elements appended by the callback are not visited. The callback is checked even when there is nothing to iterate.

```js
function toObject(value) {
  if (value === null || value === undefined) {
    throw new TypeError("Array method called on null or undefined")
  }
  return Object(value)
}

function lengthOf(object) {
  const n = Math.trunc(Number(object.length)) || 0
  return Math.min(Math.max(n, 0), Number.MAX_SAFE_INTEGER)
}

function assertCallable(fn) {
  if (typeof fn !== "function") throw new TypeError(`${String(fn)} is not a function`)
}
```

The optional second argument is read from `arguments` so that the function's `length` stays 1, as it is on the native method.

### `forEach`, `map` and `filter`

All three skip **holes**, the missing indexes in a sparse array such as `[1, , 3]`. The test is `i in object`, not the truthiness of the value: `0`, `""`, `false` and `undefined` are all legitimate elements.

```js
define(Array.prototype, "forEach", function forEach(callback /*, thisArg */) {
  const object = toObject(this)
  const length = lengthOf(object)
  assertCallable(callback)
  const thisArg = arguments[1]

  for (let i = 0; i < length; i++) {
    if (i in object) callback.call(thisArg, object[i], i, object)
  }
})

define(Array.prototype, "map", function map(callback /*, thisArg */) {
  const object = toObject(this)
  const length = lengthOf(object)
  assertCallable(callback)
  const thisArg = arguments[1]
  const result = new Array(length) // holes in the input stay holes in the output

  for (let i = 0; i < length; i++) {
    if (i in object) result[i] = callback.call(thisArg, object[i], i, object)
  }
  return result
})

define(Array.prototype, "filter", function filter(predicate /*, thisArg */) {
  const object = toObject(this)
  const length = lengthOf(object)
  assertCallable(predicate)
  const thisArg = arguments[1]
  const result = []

  for (let i = 0; i < length; i++) {
    if (i in object) {
      const value = object[i] // read once: the predicate may mutate the array
      if (predicate.call(thisArg, value, i, object)) result.push(value)
    }
  }
  return result
})
```

### `find`

`find` is the odd one out: it does **not** skip holes. The predicate sees every index, with `undefined` for the missing ones.

```js
define(Array.prototype, "find", function find(predicate /*, thisArg */) {
  const object = toObject(this)
  const length = lengthOf(object)
  assertCallable(predicate)
  const thisArg = arguments[1]

  for (let i = 0; i < length; i++) {
    const value = object[i]
    if (predicate.call(thisArg, value, i, object)) return value
  }
  return undefined
})
```

### `reduce`

The subtlety is the initial value. "Not passed" and "passed as `undefined`" are different calls, so check `arguments.length`, not the value. Without an initial value, the first element that exists becomes the accumulator, and an array with no elements is a `TypeError`.

```js
define(Array.prototype, "reduce", function reduce(reducer /*, initialValue */) {
  const object = toObject(this)
  const length = lengthOf(object)
  assertCallable(reducer)
  let i = 0
  let accumulator

  if (arguments.length >= 2) {
    accumulator = arguments[1]
  } else {
    while (i < length && !(i in object)) i++
    if (i >= length) throw new TypeError("Reduce of empty array with no initial value")
    accumulator = object[i++]
  }

  for (; i < length; i++) {
    if (i in object) accumulator = reducer(accumulator, object[i], i, object)
  }
  return accumulator
})
```

## Promise static methods

All four combinators take any iterable and return one promise. They differ in when it settles.

| Method       | Fulfils when                | Rejects when                        | Empty input          |
| :----------- | :-------------------------- | :---------------------------------- | :------------------- |
| `all`        | every input fulfils         | any input rejects                   | fulfils with `[]`    |
| `allSettled` | every input settles         | never (unless iteration throws)     | fulfils with `[]`    |
| `any`        | any input fulfils           | every input rejects                 | rejects              |
| `race`       | the first to settle fulfils | the first to settle rejects         | stays pending forever |

Four details matter:

- **Wrap each item with `this.resolve(item)`.** Inputs may be plain values or thenables, not only promises.
- **Keep results in input order**, not completion order.
- **Start the pending counter of `all` and `any` at 1** and subtract that 1 after the loop. The total is unknown until the iterable is exhausted, and this stops the result settling early. It also handles the empty case without a special branch.
- **Use `this`, not `Promise`**, so subclasses get instances of themselves.

A `throw` inside the `new this(...)` executor rejects the promise, so a non-iterable argument or a failing iterator needs no extra `try`.

### `all`, `allSettled` and `race`

`allSettled` is `all` applied to promises that cannot reject. The generator keeps iteration errors inside `all`'s executor.

```js
define(Promise, "all", function all(iterable) {
  return new this((resolve, reject) => {
    const values = []
    let pending = 1
    let index = 0

    for (const item of iterable) {
      const i = index++
      pending++
      this.resolve(item).then((value) => {
        values[i] = value
        if (--pending === 0) resolve(values)
      }, reject)
    }
    if (--pending === 0) resolve(values)
  })
})

define(Promise, "allSettled", function allSettled(iterable) {
  function* outcomes(C) {
    for (const item of iterable) {
      yield C.resolve(item).then(
        (value) => ({ status: "fulfilled", value }),
        (reason) => ({ status: "rejected", reason }),
      )
    }
  }
  return this.all(outcomes(this))
})

define(Promise, "race", function race(iterable) {
  return new this((resolve, reject) => {
    for (const item of iterable) this.resolve(item).then(resolve, reject)
  })
})
```

### `any`

`any` is the mirror image of `all`: count rejections, and fail with an `AggregateError` holding all of them. A runtime without `Promise.any` probably lacks `AggregateError` too.

```js
// Runtimes older than ES2020 need `self`, `window` or `global` instead of `globalThis`.
define(
  globalThis,
  "AggregateError",
  class AggregateError extends Error {
    constructor(errors, message) {
      super(message)
      this.errors = Array.from(errors)
    }
    get name() {
      return "AggregateError"
    }
  },
)

define(Promise, "any", function any(iterable) {
  return new this((resolve, reject) => {
    const errors = []
    let pending = 1
    let index = 0
    const countRejection = () => {
      if (--pending === 0) reject(new AggregateError(errors, "All promises were rejected"))
    }

    for (const item of iterable) {
      const i = index++
      pending++
      this.resolve(item).then(resolve, (reason) => {
        errors[i] = reason
        countRejection()
      })
    }
    countRejection()
  })
})
```

`Promise.resolve` and `Promise.reject` come with `Promise` itself. The one surprise worth remembering: `Promise.resolve(p)` returns `p` unchanged when `p` is already a promise of the same class.

## Mistakes that pass the happy-path test

| Mistake                                             | What breaks                                           |
| :-------------------------------------------------- | :---------------------------------------------------- |
| `if (this[i])` to detect holes                      | `0`, `""`, `false`, `null` and `undefined` are dropped |
| Calling `item.then` directly                        | `Promise.all([1, 2])` rejects with a `TypeError`      |
| Settling only from inside a callback                | `Promise.all([])` never settles                       |
| Updating the counter on success but not on failure  | `allSettled` hangs as soon as one input rejects       |
| Using the counter both as next index and as pending | `any` writes errors to the wrong slots                |
| Testing `initialValue === undefined` in `reduce`    | An explicit `undefined` seed is ignored               |

## Utilities: debounce and throttle

Both limit how often a function runs. **Debounce** waits for a quiet period and then runs once with the latest arguments (search-as-you-type). **Throttle** runs at most once per interval while calls keep arriving (scroll and resize handlers).

```js
function debounce(fn, wait) {
  let timer

  function debounced(...args) {
    clearTimeout(timer)
    timer = setTimeout(() => fn.apply(this, args), wait)
  }
  debounced.cancel = () => clearTimeout(timer)
  return debounced
}

function throttle(fn, interval) {
  let timer = null
  let pendingArgs = null
  let pendingThis

  function run() {
    if (pendingArgs === null) {
      timer = null // a full interval passed with no calls
      return
    }
    const args = pendingArgs
    pendingArgs = null
    timer = setTimeout(run, interval) // scheduled first, so a throwing fn cannot wedge it
    fn.apply(pendingThis, args)
  }

  return function throttled(...args) {
    pendingArgs = args
    pendingThis = this
    if (timer === null) run() // leading call; later ones become a trailing call
  }
}
```

## What these leave out

These versions match the native methods for ordinary use, but not in every corner:

- `map` and `filter` always return a plain `Array`. The specification consults [`Symbol.species`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Symbol/species), so subclasses of `Array` get instances of the subclass.
- The functions can be called with `new`, which native methods reject.
- Error messages differ between engines and from these.

## References

- [ECMA-262: properties of the Array prototype object](https://tc39.es/ecma262/#sec-properties-of-the-array-prototype-object)
- [ECMA-262: properties of the Promise constructor](https://tc39.es/ecma262/#sec-properties-of-the-promise-constructor)
- [MDN: Array](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Array)
- [MDN: Promise concurrency](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise#promise_concurrency)
