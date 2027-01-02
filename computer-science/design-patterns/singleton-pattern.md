---
title: Singleton Pattern
description: "Why the classic singleton is an anti-pattern in JavaScript: a module already gives you one instance. Covers freezing, lazy creation, where 'one instance' stops being true, and testing."
date: 2023-12-12
lastVerified: 2027-01-02
tags: ["computer-science", "design-patterns"]
---

# Singleton Pattern

A singleton guarantees that a class has one instance and gives everyone a way to reach it.

**TL;DR:** in JavaScript the class-based version is an anti-pattern. It exists for languages that do not let you create an object directly. JavaScript does, so write the object and export it.

## Export an object

```js title="config.js"
const config = {
  apiUrl: "/api",
  endpoint(path) {
    return `${this.apiUrl}/${path}`
  },
}

export default Object.freeze(config)
```

A module is evaluated once, the first time it is imported, and every later import gets the same bindings. That is the "one instance" guarantee, with no code written for it.

`Object.freeze` stops properties being added, removed or reassigned. It is **shallow**: a nested object stays mutable unless you freeze it too.

```js
const settings = Object.freeze({ retries: 3, headers: { accept: "text/html" } })

settings.headers.accept = "application/json" // allowed
settings.retries = 5 // TypeError in strict mode and modules, silently ignored otherwise
```

## Create it lazily

The one thing a plain export does not do is postpone creation. If building the instance is expensive, or needs to wait for something, export a function that creates it on first use.

```js title="database.js"
let connection

export function getConnection() {
  connection ??= connect().catch((error) => {
    connection = undefined // do not cache the failure
    throw error
  })
  return connection
}
```

`connect` stands for your own asynchronous setup. Caching the **promise**, not the resolved value, matters: two callers arriving before the connection is ready share one attempt instead of starting two.

## Mimicking it with a class

If a codebase wants the classic shape, make sure `new` cannot get around it. A guard that only checks for an existing instance still lets the first direct `new` call create an object that `getInstance` knows nothing about.

```js
export class Registry {
  static #instance
  static #creating = false

  constructor() {
    if (!Registry.#creating) throw new TypeError("Use Registry.getInstance()")
  }

  static getInstance() {
    if (!Registry.#instance) {
      Registry.#creating = true
      Registry.#instance = new Registry()
      Registry.#creating = false
    }
    return Registry.#instance
  }
}
```

That is a lot of machinery to get what `export default {}` already does. In TypeScript a `private constructor` is shorter, but it is checked only at compile time.

## When "one instance" is not one

A module-level singleton is one per **module instance**, not one per application. You can end up with several:

| Situation                                                  | Why                                                                                    |
| :--------------------------------------------------------- | :------------------------------------------------------------------------------------- |
| Worker threads, Web Workers, iframes, `vm` contexts        | Each has its own module graph                                                          |
| Several processes or server replicas                       | Memory is not shared                                                                   |
| Two installed copies or versions of a package              | Different files are different modules                                                  |
| A package shipping both CommonJS and ESM builds            | `require` and `import` can load one copy each (the "dual package hazard")              |
| The same ESM file imported with different query or fragment | Node [loads it again](https://nodejs.org/api/esm.html#file-urls) for each distinct URL |

If you need one instance across duplicate copies within a single realm, hang it on `globalThis` under a `Symbol.for` key. If you need one across processes, the answer is a lock, a lease or a database, not a design pattern.

The opposite problem shows up on servers: a module-level object lives across requests. Never put per-user data in it.

## Testing and alternatives

A singleton is a global variable with good manners. Code that imports it directly has a hidden dependency, and state left behind by one test leaks into the next.

Passing the dependency in keeps the convenience and removes the problem:

```js
export function createGreeter(config) {
  return (name) => `Hello ${name}, from ${config.apiUrl}`
}
```

The application creates one `config` and hands it around. Tests hand in their own. The number of instances becomes a decision of the code that wires things up, which is usually where it belongs.

## References

- [MDN: JavaScript modules](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Modules)
- [MDN: `Object.freeze`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Object/freeze)
- [Node.js: module caching](https://nodejs.org/api/modules.html#caching)
- [Singleton pattern](https://en.wikipedia.org/wiki/Singleton_pattern) (Wikipedia)
