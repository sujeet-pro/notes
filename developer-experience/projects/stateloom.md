---
title: StateLoom
description: "StateLoom is an alpha state management library that puts Zustand-style stores, Jotai-style atoms and Valtio-style proxies on one signal core, with adapters for five frameworks."
date: 2026-02-16
lastVerified: 2027-01-02
tags: ["[state-management", signals, reactivity, typescript, react, vue, solid, svelte, angular, ssr]
---
# StateLoom

Teams pick Zustand for stores, Jotai for atoms or Valtio for proxies, then find that the three do not share a dependency graph, a persistence plugin or a server-rendering story. [StateLoom](https://github.com/sujeet-pro/stateloom) is an experiment in putting all three styles on one signal core and adapting that core to React, Vue, Solid, Svelte and Angular.

It is published as 18 packages under `@stateloom/*`, currently at `1.0.0-alpha.0`. Read this as a design note about an alpha library, not a recommendation to move production state onto it.

## Layers

```mermaid
flowchart TB
    CORE["Core<br/>signal, computed, effect, batch, scope"]
    CORE --> PAR["Paradigms<br/>store, atom, proxy"]
    CORE --> FW["Framework adapters<br/>React, Vue, Solid, Svelte, Angular"]
    PAR --> FW
    PAR -->|store only| MW["Middleware<br/>persist, devtools, history,<br/>tab-sync, immer, telemetry"]
    CORE --> PLAT["Platform<br/>server, persist-redis, testing"]
```

*Everything reduces to signals. Middleware hooks into store writes only.*

The contract between layers is small. A `Subscribable<T>` has `get()` and `subscribe()`; signals, stores and atoms all satisfy it, so adapters treat them alike. Proxies are the exception and use their own `subscribe()` and `snapshot()` functions.

| Group | Packages (`@stateloom/…`) |
| :--- | :--- |
| Core and paradigms | `core`, `store`, `atom`, `proxy` |
| Framework adapters | `react`, `vue`, `solid`, `svelte`, `angular` |
| Middleware | `persist`, `persist-redis`, `devtools`, `history`, `tab-sync`, `immer`, `telemetry` |
| Platform | `server`, `testing` |

Install the core, one paradigm and, if needed, one adapter:

```bash
pnpm add @stateloom/core @stateloom/store @stateloom/react
```

## The reactive core: push, then pull

The core is about 1.7 KB gzipped with no platform APIs. It follows the push-pull approach [Preact Signals describes](https://preactjs.com/blog/signal-boosting), keeping dependencies in doubly linked lists so subscribing and unsubscribing are constant time.

```mermaid
sequenceDiagram
    participant S as signal
    participant C as computed
    participant E as effect
    S->>S: set(value) bumps version
    S->>C: mark DIRTY (push)
    C->>E: mark MAYBE_DIRTY (push)
    E->>C: did you really change? (pull)
    C->>S: recompute from current value
    C-->>E: same result, so skip the effect
```

*Writes only mark. Recomputation happens when something reads.*

- **Push.** `signal.set()` marks direct dependants `DIRTY`. A computed passes on `MAYBE_DIRTY`: a source of mine might have changed, and I have not recomputed yet.
- **Pull.** On the next read, a `MAYBE_DIRTY` node compares source versions. If nothing really changed, it returns the cached value. This avoids redundant work in diamond-shaped graphs.
- **Batching.** Inside `batch()`, values change immediately but notifications and effects wait until the outermost batch finishes.

Two behaviours follow from that design. Effects run synchronously, at the end of the `set()` call that changed their sources (or at the end of the batch). And a computed that throws stays dirty, so the next read tries again.

One consequence is easy to trip over. A computed only marks itself stale on a write, so `subscribe()` on it does not fire until something reads it:

```typescript
const count = signal(1)
const doubled = computed(() => count.get() * 2)
doubled.get()
doubled.subscribe((v) => console.log(v))

count.set(2) // logs nothing
doubled.get() // recomputes, and now logs 4
```

An `effect` that reads the computed keeps it live, which is what the React adapter does internally.

The model is close in spirit to the [TC39 Signals proposal](https://github.com/tc39/proposal-signals) (Stage 1), though the API differs: the proposal has `Signal.State` and `Signal.Computed`. The hope is to delegate to native signals if they ever ship.

## Three paradigms

| Package | Style | Shape | Good for |
| :--- | :--- | :--- | :--- |
| `@stateloom/store` | Zustand | One object with state and actions, read with selectors | App-wide state |
| `@stateloom/atom` | Jotai | Small atoms composed bottom-up: derived, writable, families | Fine-grained derived state |
| `@stateloom/proxy` | Valtio | Mutate a proxy, render from immutable snapshots | Nested objects |

A store keeps its state object in a single signal. An atom is a lightweight description; an atom scope creates the signal or computed behind it on first use.

```typescript title="counter-store.ts"
import { createStore } from "@stateloom/store"

export const counterStore = createStore((set) => ({
  count: 0,
  increment: () => set((s) => ({ count: s.count + 1 })),
}))
```

```typescript title="atoms.ts"
import { atom, derived } from "@stateloom/atom"

const count = atom(0)
const doubled = derived((get) => get(count) * 2)

count.set(5)
doubled.get() // 10
```

### How the proxy tracks changes

Reading a property creates a signal for it, and a nested object is wrapped in its own proxy the first time it is read, with changes bubbling up to the parent. `snapshot()` returns a deeply frozen copy that reuses unchanged subtrees, so `===` checks and memoised components work.

Only plain objects, arrays and null-prototype objects are proxied. A `Map`, `Set`, `Date` or class instance is stored as is, and mutating it notifies nobody:

```typescript
const state = observable({ tags: new Map<string, number>(), n: 1 })
subscribe(state, () => console.log("changed"))

state.tags.set("a", 1) // silent
state.n = 2 // "changed"
```

## Framework adapters

Each adapter maps `Subscribable` onto the framework's own primitive, in roughly 40 to 150 lines: React uses `useSyncExternalStore`, Vue `shallowRef`, Solid `createSignal`, Svelte the store contract and Angular observables with dependency injection.

```tsx title="Counter.tsx"
import { useStore } from "@stateloom/react/store"
import { counterStore } from "./counter-store"

export function Counter() {
  const count = useStore(counterStore, (s) => s.count)
  const increment = useStore(counterStore, (s) => s.increment)
  return <button onClick={increment}>Count: {count}</button>
}
```

## Middleware

Store middleware can hook `init`, writes (`onSet`), subscriptions and teardown. The write hooks form a chain, built from the last middleware to the first so that the first one listed runs outermost:

```typescript title="middleware-chain.ts"
let chain = rawSet
for (let i = middlewares.length - 1; i >= 0; i--) {
  const { onSet } = middlewares[i]
  if (onSet) {
    const next = chain
    chain = (partial) => onSet(api, next, partial)
  }
}
```

Each hook decides whether and when to call `next`, so persistence, devtools and undo history can stack without knowing about each other. Each middleware declares the slice of the store API it needs as a structural type, which avoids a runtime import of the store package.

```typescript
import { createStore } from "@stateloom/store"
import { persist, localStorageBackend } from "@stateloom/persist"
import { devtools } from "@stateloom/devtools"

const store = createStore((set) => ({ count: 0 }), {
  middleware: [
    persist({ key: "counter", storage: localStorageBackend() }),
    devtools({ name: "Counter" }),
  ],
})
```

Atoms and proxies do not take middleware today.

The edges worth knowing before using them:

- **`persist` stores nothing durable by default.** Without a `storage` option it uses an in-memory adapter. Backends for `localStorage`, `sessionStorage`, cookies and IndexedDB ship with it.
- **Async hydration can overwrite early writes.** With IndexedDB the store is usable before the read resolves, and the default merge (`{ ...current, ...persisted }`) lets the saved values win over anything written in between.
- **A version bump without `migrate` discards saved state.** Storage and parse errors do not throw either; they go to `onError`, so set it.
- **`history` is snapshot-based.** It drops the oldest entry past `maxDepth`, and a new write after `undo()` clears the redo stack.
- **`tab-sync` filters what is sent, not what is received.** It uses `BroadcastChannel`, does nothing where that is missing, and defaults to last write wins.

## Server rendering and scopes

Module-level state on a server is shared by every request, which is how one user's data ends up in another's page. StateLoom's `Scope` is a map of per-request overrides:

```typescript
import { createScope, signal } from "@stateloom/core"

const user = signal("anonymous")
const scope = createScope()

scope.set(user, "ada")
scope.get(user) // "ada"
user.get() // "anonymous"
```

`fork()` creates a child that inherits from its parent, and `@stateloom/server` adds TTL eviction and LRU limits for long-lived scopes.

The isolation has edges, and they matter:

- Only `scope.get()` sees overrides. A plain `get()`, including one inside a `computed`, returns the global value.
- In React, `useSignal` consults the scope only for the server snapshot, and `useStore` does not consult it at all. Writing to a module-level store or signal is still shared across requests.
- `serialize()` labels values `__scope_N` in the order they are first serialised, so the keys are not guaranteed to match between server and client.

## Status and limits

- Alpha: APIs can change.
- The serialisation keys above make hydration fragile.
- No published benchmarks against the libraries it imitates.

The code is strict TypeScript in a pnpm and Turborepo monorepo, built with tsup to ESM and CommonJS, tested with Vitest and released with Changesets. The documentation site is built with Pagesmith.

## References

- [StateLoom repository](https://github.com/sujeet-pro/stateloom)
- [StateLoom documentation](https://projects.sujeet.pro/stateloom/)
- [`@stateloom/core` on npm](https://www.npmjs.com/package/@stateloom/core)
- [TC39 Signals proposal](https://github.com/tc39/proposal-signals)
- [Signal boosting (Preact)](https://preactjs.com/blog/signal-boosting)
- [Zustand](https://github.com/pmndrs/zustand), [Jotai](https://github.com/pmndrs/jotai) and [Valtio](https://github.com/pmndrs/valtio), the three styles it borrows
- [Effector `fork`](https://effector.dev/docs/api/effector/fork/), an influence on the scope model
