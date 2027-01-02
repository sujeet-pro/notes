---
title: Monads
description: "Monads explained for JavaScript developers, starting from monoids: the three laws, arrays and Maybe as examples, and why a Promise is only almost a monad."
date: 2023-11-14
lastVerified: 2027-01-02
tags: ["computer-science", "design-patterns"]
---

# Monads

A monad is a way to chain steps that each return a value wrapped in some context: "maybe missing", "many results", "available later". The context is handled once, in the chaining function, so the steps do not have to repeat it.

The name sounds worse than the thing. If you have used `array.flatMap`, you have used one. The shortest route to the definition starts with something simpler, the monoid.

## Monoids

A **monoid** is a set of values with one binary operation (call it `•`) that follows two rules:

| Rule          | Meaning                                                   |
| :------------ | :-------------------------------------------------------- |
| Associativity | `(a • b) • c` equals `a • (b • c)`                        |
| Identity      | some element `e` satisfies `e • a = a` and `a • e = a`    |

The operation must also be closed: combining two values of the set gives another value of the set. **Commutativity is not required**, so `a • b` may differ from `b • a`.

| Values    | Operation     | Identity | Commutative |
| :-------- | :------------ | :------- | :---------- |
| Numbers   | `+`           | `0`      | Yes         |
| Numbers   | `*`           | `1`      | Yes         |
| Strings   | concatenation | `""`     | No          |
| Arrays    | `concat`      | `[]`     | No          |
| Booleans  | `&&`          | `true`   | Yes         |
| Functions `A -> A` | composition | `x => x` | No |

(Floating-point addition is only approximately associative: `(0.1 + 0.2) + 0.3` is not `0.1 + (0.2 + 0.3)`.)

Why care? Associativity means you can split the work into chunks, combine each chunk separately (in parallel, if you like) and combine the results, as long as you keep the order. The identity gives the empty chunk an answer. That is `reduce` with a safe seed:

```js
const concatAll = (monoid, values) => values.reduce(monoid.combine, monoid.empty)

const sum = { empty: 0, combine: (a, b) => a + b }
const text = { empty: "", combine: (a, b) => a + b }

concatAll(sum, [1, 2, 3]) // 6
concatAll(sum, []) // 0
concatAll(text, ["mo", "no", "id"]) // "monoid"
```

## From functors to monads

A **functor** is a container or context with a `map` that transforms what is inside and leaves the structure alone. Mapping the identity function changes nothing, and `m.map(f).map(g)` equals `m.map(x => g(f(x)))`. Arrays are the everyday example.

`map` runs into trouble when the function itself returns a wrapped value:

```js
const words = (line) => line.split(" ")

;["to be", "or not"].map(words) // [["to", "be"], ["or", "not"]]
;["to be", "or not"].flatMap(words) // ["to", "be", "or", "not"]
```

A **monad** adds the two operations that solve this:

- `of(value)` wraps a plain value. Haskell calls it `return` or `pure`.
- `flatMap(f)` applies a function that returns a wrapped value, then removes the extra layer. Other names are `bind`, `chain`, `andThen` and `>>=`.

## The monad laws

For any value `a`, wrapped value `m`, and functions `f` and `g` that return wrapped values ([Haskell wiki](https://wiki.haskell.org/Monad_laws)):

| Law            | Statement                                                              | In words                              |
| :------------- | :--------------------------------------------------------------------- | :------------------------------------ |
| Left identity  | `of(a).flatMap(f)` equals `f(a)`                                       | Wrapping then binding adds nothing    |
| Right identity | `m.flatMap(of)` equals `m`                                             | Binding to `of` adds nothing          |
| Associativity  | `m.flatMap(f).flatMap(g)` equals `m.flatMap(x => f(x).flatMap(g))`     | Grouping of the steps does not matter |

These are the monoid rules again. Define composition of two wrapped-value functions as `compose(f, g) = x => f(x).flatMap(g)`. Then the laws say exactly that `compose` is associative and that `of` is its identity. (The famous line "a monad is a monoid in the category of endofunctors" is this idea stated one level up.)

The laws are what make refactoring safe: you can pull three steps of a chain into a helper function and the behaviour stays the same.

## Maybe: a monad for missing values

`Maybe` is either `Some(value)` or `None`. Once the chain hits `None`, the remaining steps are skipped.

```js
const Some = (value) => ({
  map: (f) => Some(f(value)),
  flatMap: (f) => f(value),
  getOrElse: () => value,
})

const None = {
  map: () => None,
  flatMap: () => None,
  getOrElse: (fallback) => fallback,
}

const fromNullable = (value) => (value === null || value === undefined ? None : Some(value))

const users = new Map([
  [1, { name: "Ada", address: { city: "London" } }],
  [2, { name: "Grace" }],
])

const cityOf = (id) =>
  fromNullable(users.get(id))
    .flatMap((user) => fromNullable(user.address))
    .flatMap((address) => fromNullable(address.city))
    .getOrElse("unknown")

cityOf(1) // "London"
cityOf(2) // "unknown"
cityOf(3) // "unknown"
```

```mermaid
flowchart LR
    A["users.get(id)"] -->|Some| B["user.address"]
    B -->|Some| C["address.city"]
    C -->|Some| D["the city"]
    A -->|None| E["fallback"]
    B -->|None| E
    C -->|None| E
```

For plain property access, JavaScript's `users.get(id)?.address?.city ?? "unknown"` does the same job with less ceremony. A `Maybe` earns its keep when "missing" has to be distinct from `undefined`, or when you want the type system to force the caller to deal with it.

Swap `None` for a failure that carries an error and you have `Result` (or `Either`). See [Result types in JavaScript error handling](javascript-error-handling-patterns.md#result-types-neverthrow-fp-ts-effect-ts).

## Monads you already use

| Type    | Context          | `of`                | `flatMap` |
| :------ | :--------------- | :------------------ | :-------- |
| Array   | many values      | `x => [x]`          | `flatMap` |
| Maybe   | possibly missing | `Some`              | `flatMap` |
| Result  | possibly failed  | `Ok`                | `andThen` |
| Promise | available later  | `Promise.resolve`   | `then`    |

Two JavaScript traps hide in that table.

**`Array.of` is not a safe `of` here.** `flatMap` passes three arguments (value, index, array) and `Array.of` happily wraps all of them. `[1, 2].flatMap(Array.of)` is not `[1, 2]`. Use `x => [x]`.

**A Promise is only almost a monad.** `then` acts as both `map` and `flatMap`, and it unwraps anything with a `then` method, so a promise of a promise cannot exist. Left identity breaks when the value is itself a thenable:

```js
const inner = Promise.resolve(42)
const describe = (x) => Promise.resolve(typeof x)

Promise.resolve(inner).then(describe) // resolves to "number"
describe(inner) // resolves to "object"
```

For everyday code with non-thenable values it behaves like a monad, and `async`/`await` is its special syntax for chaining, the same role `do` notation plays in Haskell.

## References

- [Monoid](https://en.wikipedia.org/wiki/Monoid) (Wikipedia)
- [Monad laws](https://wiki.haskell.org/Monad_laws) (Haskell wiki)
- [Monads for functional programming](https://homepages.inf.ed.ac.uk/wadler/papers/marktoberdorf/baastad.pdf), Philip Wadler
- [Promises/A+ resolution procedure](https://promisesaplus.com/#the-promise-resolution-procedure)
