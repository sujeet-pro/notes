---
title: Client State Management
description: "Match the tool to the state category: TanStack Query for server state, useState/Zustand for UI state, React Hook Form for forms, and URL parameters for shareable state — with trade-offs for each."
date: 2026-06-23
lastVerified: 2027-01-02
tags: ["state-management", react, frontend, "system-design", architecture]
---
# Client State Management

"State" is not one thing. Server data needs caching, deduplication and background sync. UI state needs fast updates and isolation. Form state needs validation and dirty tracking. URL state needs to be shareable and readable on the server. Mixing these up (API data in Redux, modal flags in a global store, filter chips trapped in `useState`) is behind most "our state management is a mess" complaints.

This note covers each kind, the tools that fit it, the trade-offs and failure modes that show up in production, and what four well-documented systems (Figma, Notion, Linear, Discord) did.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    SS["Server state<br/>async, cached, shared"] --> TQ["TanStack Query or SWR"]
    US["UI state<br/>sync, local, short-lived"] --> ZJ["useState, Context,<br/>Zustand or Jotai"]
    FS["Form state<br/>validation, dirty tracking"] --> RHF["Native forms or<br/>React Hook Form"]
    URL["URL state<br/>shareable, bookmarkable"] --> USP["Search params,<br/>router hooks or nuqs"]
    PS["Persistent state<br/>survives reload"] --> ST["Web Storage,<br/>IndexedDB, cookies"]
```

*Decide which kind of state you have, then pick the tool.*

## Five kinds of state

Every value the UI reads belongs to one of these:

1. **Server state**: owned by an API or socket. Asynchronous, cacheable, and stale the moment it arrives.
2. **UI state**: owned by the component tree. Synchronous, short-lived, scoped. Open modals, selected tabs, accordion expansion, animation flags. Keep it as close to where it is used as possible.
3. **Form state**: owned by a form, with a dirty, validation and submission lifecycle.
4. **URL state**: owned by the address bar. Shareable and available to the server.
5. **Persistent state**: owned by browser storage. Survives reload and has to be read carefully across the hydration boundary.

A sixth category, **derived state**, is different in kind: it is computed, never stored.

> [!IMPORTANT]
> "Bucket first, library second." Decide the category before reaching for a tool. The [decision matrix](#choosing-a-tool) at the end fixes the mapping.

## Server state

Data fetched from APIs. Characteristics:

| Property       | Implication                        |
| -------------- | ---------------------------------- |
| Asynchronous   | Needs loading/error states         |
| Shared         | Multiple components read same data |
| Cacheable      | Avoid redundant fetches            |
| Stale          | Data can become outdated           |
| Owned remotely | Server is source of truth          |

**Why specialized tools exist:** with `useState` or a Redux store you hand-write caching, deduplication, background refetch, invalidation and optimistic updates. The classic "fetch in an action creator, keep the array in Redux" pattern ends up with manual invalidation, no deduplication, no background refetch and loading flags bolted onto every reducer. TanStack Query and SWR do this work for you.

### The stale-while-revalidate pattern

SWR (the library) is named after the [`stale-while-revalidate`](https://datatracker.ietf.org/doc/html/rfc5861) HTTP `Cache-Control` extension defined in RFC 5861. The pattern:

1. Return cached (potentially stale) data immediately.
2. Revalidate in the background.
3. Update the UI when fresh data arrives.

Users see an immediate response and the data still converges. Blocking on the network feels slow even on a fast connection. The directive itself is an [HTTP and CDN caching feature](https://web.dev/articles/stale-while-revalidate); the library borrowed the name.

### TanStack Query

As of TanStack Query v5, the core caching model uses two time-based controls — both documented in the [Important Defaults](https://tanstack.com/query/v5/docs/framework/react/guides/important-defaults) page:

| Setting     | Default | Purpose                                                   |
| ----------- | ------- | --------------------------------------------------------- |
| `staleTime` | `0`     | How long fetched data is considered fresh                 |
| `gcTime`    | 5 min   | How long **inactive** queries stay in the cache before GC |

> [!NOTE]
> `gcTime` is the v5 rename of `cacheTime`. The [migration guide](https://tanstack.com/query/v5/docs/framework/react/guides/migrating-to-v5) makes the swap, because `cacheTime` was routinely misread as "how long the cache lives" rather than "how long an inactive query survives before garbage collection".

**Keep `gcTime` ≥ `staleTime`.** If an unmounted query is collected while it would still count as fresh, the next mount starts cold and the freshness window bought you nothing.

The lifecycle below shows how a query moves through fresh → stale → inactive → GC, and which transitions trigger a network call.

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Fresh: useQuery mounts
    Fresh --> Stale: staleTime elapses
    Stale --> Fresh: refetch returns
    Fresh --> InactiveCached: last observer unmounts
    Stale --> InactiveCached: last observer unmounts
    InactiveCached --> Fresh: new observer, within staleTime
    InactiveCached --> Stale: new observer, past staleTime
    InactiveCached --> [*]: gcTime elapses (collected)

    note right of Fresh
        Default staleTime is 0.
        No background refetch is
        triggered while data is fresh.
    end note

    note right of Stale
        Refetch on mount, window focus,
        reconnect, or explicit invalidate.
    end note

    note right of InactiveCached
        Default gcTime is 5 minutes.
        Inactive means no observers.
        Re-mount within gcTime keeps data.
    end note
```

*TanStack Query cache lifecycle: staleTime gates background refetch, gcTime gates eviction of inactive queries.*

```ts title="query-config.ts" collapse={1-2,12-20}
import { QueryClient } from "@tanstack/react-query"

// Aggressive refetching (default): always revalidate
const defaultConfig = {
  staleTime: 0, // Data immediately stale
  gcTime: 5 * 60_000, // Keep in cache 5 minutes
}

// Conservative refetching: stable data
const stableDataConfig = {
  staleTime: 15 * 60_000, // Fresh for 15 minutes
  gcTime: 30 * 60_000, // Cache for 30 minutes
}

const queryClient = new QueryClient({
  defaultOptions: {
    queries: defaultConfig,
  },
})
```

**When staleTime > 0 makes sense:**

- User profile data (changes infrequently)
- Configuration/feature flags
- Reference data (countries, currencies)
- Data with explicit invalidation triggers

The default of `0` chooses safety over efficiency: stale data causes bugs that are hard to trace, while extra requests are at least visible in the network panel.

### Automatic refetch triggers

TanStack Query refetches stale queries on the [following triggers](https://tanstack.com/query/v5/docs/framework/react/guides/important-defaults), all defaulted on:

| Trigger                | Default | Rationale                            |
| ---------------------- | ------- | ------------------------------------ |
| `refetchOnMount`       | `true`  | Component might show stale data      |
| `refetchOnWindowFocus` | `true`  | User returned, data may have changed |
| `refetchOnReconnect`   | `true`  | Network was down, data may be stale  |

**Production consideration:** Disable `refetchOnWindowFocus` for data that rarely changes or where refetch is expensive:

```ts collapse={1-3}
import { useQuery } from "@tanstack/react-query"

useQuery({
  queryKey: ["analytics", "dashboard"],
  queryFn: fetchDashboard,
  refetchOnWindowFocus: false, // Heavy query, explicit refresh only
  staleTime: 5 * 60_000,
})
```

### Request deduplication

TanStack Query automatically deduplicates in-flight requests:

```ts collapse={1-4}
// Both components mount simultaneously
// Only ONE network request is made

// Component A
const a = useQuery({ queryKey: ["user", 1], queryFn: fetchUser })

// Component B (mounts at same time)
const b = useQuery({ queryKey: ["user", 1], queryFn: fetchUser })
// ↑ Shares the in-flight request from Component A
```

**How it works:** query keys are hashed deterministically. If a request for that key is already in flight, later callers wait on the same promise.

### Cache invalidation

Invalidation marks queries as stale, triggering refetch if they're currently rendered.

```ts title="invalidation-patterns.ts" collapse={1-3,25-30}
import { useQueryClient } from "@tanstack/react-query"

const queryClient = useQueryClient() // a hook: call it inside a component or custom hook

// Invalidate all queries starting with 'todos'
queryClient.invalidateQueries({ queryKey: ["todos"] })

// Invalidate exact key only
queryClient.invalidateQueries({
  queryKey: ["todos", "list"],
  exact: true,
})

// Predicate-based invalidation
queryClient.invalidateQueries({
  predicate: (query) => query.queryKey[0] === "todos" && query.state.data?.some((todo) => todo.assignee === userId),
})

// Invalidate and refetch immediately (don't wait for render)
queryClient.invalidateQueries({
  queryKey: ["todos"],
  refetchType: "all", // Also refetch inactive queries
})
```

`invalidateQueries` marks every matching query stale and, by default (`refetchType: 'active'`), immediately refetches the ones currently rendered; inactive ones refetch when next used. Pass `refetchType: 'none'` to only mark, or use `refetchQueries` to force a refetch without invalidating.

### Optimistic updates

Update the UI immediately and roll back on error. Whatever the library, the steps are: snapshot, optimistic write, server round trip, then reconcile or roll back.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant U as User
    participant C as Component
    participant QC as Query Cache
    participant S as Server

    U->>C: Submit edit
    C->>QC: cancelQueries(['todos'])
    C->>QC: snapshot = getQueryData(['todos'])
    C->>QC: setQueryData(['todos'], optimistic)
    Note over C,QC: UI re-renders instantly with optimistic value
    C->>S: mutationFn(payload)
    alt Server accepts
        S-->>C: 200 + canonical row
    else Server rejects
        S-->>C: 4xx / 5xx / network
        C->>QC: setQueryData(['todos'], snapshot)
        Note over C,QC: Roll back to pre-mutation state
    end
    C->>QC: invalidateQueries(['todos']) on settle
    QC->>S: background refetch
    S-->>QC: authoritative data
```

*Optimistic mutation lifecycle in TanStack Query: snapshot, write, server round-trip, then reconcile or roll back.*

```ts title="optimistic-update.ts" collapse={1-5,35-45}
import { useMutation, useQueryClient } from "@tanstack/react-query"

interface Todo {
  id: string
  title: string
  completed: boolean
}

function useUpdateTodo() {
  const queryClient = useQueryClient()

  return useMutation({
    mutationFn: updateTodo,
    onMutate: async (newTodo: Todo) => {
      // Cancel outgoing refetches (they'd overwrite the optimistic value)
      await queryClient.cancelQueries({ queryKey: ["todos"] })

      // Snapshot previous value
      const previous = queryClient.getQueryData<Todo[]>(["todos"])

      // Optimistically update
      queryClient.setQueryData<Todo[]>(["todos"], (old) => old?.map((t) => (t.id === newTodo.id ? newTodo : t)))

      // Return snapshot for rollback
      return { previous }
    },
    onError: (err, newTodo, context) => {
      queryClient.setQueryData(["todos"], context?.previous)
    },
    onSettled: () => {
      // Refetch to converge on server state
      queryClient.invalidateQueries({ queryKey: ["todos"] })
    },
  })
}
```

Invalidating in `onSettled` matters even on success, because the server may have changed the data (timestamps, computed fields). It also covers the awkward rollback case, where the snapshot restores a value that someone else has changed in the meantime.

### React 19 `useOptimistic` for action-driven UI

For mutations that go through a Server Action or any async handler — not a TanStack mutation — React 19 ships [`useOptimistic`](https://react.dev/reference/react/useOptimistic). It takes a base value and a reducer-like updater. When the surrounding action finishes, React drops the optimistic value and shows the base value again, so the base (`count` below) has to be updated by the action if the change should stick:

```tsx title="optimistic-action.tsx" collapse={1-3}
import { useOptimistic, useTransition } from "react"

function Likes({ count, like }: { count: number; like: () => Promise<void> }) {
  const [isPending, startTransition] = useTransition()
  const [optimisticCount, addOptimistic] = useOptimistic(count, (n: number, delta: number) => n + delta)

  return (
    <button
      disabled={isPending}
      onClick={() => {
        startTransition(async () => {
          addOptimistic(1) // must run inside the transition/action
          await like()
        })
      }}
    >
      {optimisticCount} likes
    </button>
  )
}
```

Use `useOptimistic` for transient UI affordances tied to a single action (a like, a vote, an inline edit) and use TanStack Query's `onMutate` snapshot/rollback when the same data lives in a shared cache that other components read. The two patterns compose: a `useOptimistic` value can wrap a `useQuery`'s `data` while a `useMutation` reconciles the server state in the background.

### SWR compared

[SWR](https://swr.vercel.app/) takes a more minimal approach:

| Feature               | TanStack Query     | SWR                   |
| --------------------- | ------------------ | --------------------- |
| Devtools              | Official package   | Community             |
| Mutations             | `useMutation` hook | `useSWRMutation` / `mutate` |
| Infinite queries      | `useInfiniteQuery` | `useSWRInfinite`      |
| Optimistic updates    | Via `onMutate`     | Via `optimisticData`  |
| Request deduplication | Automatic          | Configurable interval |
| Bundle size (gzip)    | ~14 KB[^bundles]   | ~6 KB[^bundles]       |

**When to choose SWR:** simpler apps where bundle size matters, or where you prefer the smaller API surface. SWR's `mutate` and `useSWRMutation` cover most write paths. TanStack Query wins when you need rich cache APIs (predicates, fine-grained invalidation), official devtools, or a fuller mutation lifecycle.

[^bundles]: Minified + gzipped, React excluded, measured with esbuild (`@tanstack/react-query` 5 full export; `swr` 2 default `useSWR` export). See also [Bundlephobia](https://bundlephobia.com/package/@tanstack/react-query) and [Bundlephobia](https://bundlephobia.com/package/swr); numbers shift between releases and depend on what you import.

## Server Components, Suspense and hydration

React 19 finalized the [Server Components model](https://react.dev/reference/rsc/server-components): components run only on the server, ship no JavaScript, and cannot use `useState`, `useReducer`, `useEffect`, `useContext`, or any browser API. Anything that owns *client* state — including every store discussed in this article — must live behind a `'use client'` boundary. RSC does not eliminate client state libraries; it sharpens the boundary between what is fetched-and-rendered and what is interactive.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    SERVER["Server Component<br/>fetch and render, no hooks<br/>new QueryClient per request<br/>prefetchQuery, then dehydrate"]
    PAYLOAD["RSC payload with<br/>dehydrated cache, streamed"]
    CLIENT["Client Components<br/>HydrationBoundary, useSuspenseQuery<br/>useState, Zustand, Jotai<br/>localStorage, IndexedDB"]

    SERVER --> PAYLOAD --> CLIENT
```

*RSC + TanStack Query: prefetch on the server, dehydrate, stream, then HydrationBoundary rehydrates the cache for client components.*

### The five kinds across the boundary

| Bucket           | Where it lives in an RSC app                                                                                              |
| :--------------- | :------------------------------------------------------------------------------------------------------------------------ |
| Server state     | Fetched in a Server Component or prefetched into a `QueryClient`, then dehydrated through `<HydrationBoundary>` to a client `useQuery` / `useSuspenseQuery`. |
| UI state         | Client Components only (`'use client'` + `useState` / Zustand / Jotai). Cannot be shared into a Server Component.          |
| Form state       | `useActionState` + Server Actions for the submission contract; React Hook Form for rich client-side validation.           |
| URL state        | Read on both sides: Server Components read `searchParams`; Client Components read `useSearchParams` (Next App Router).    |
| Persistent state | Client only. **Never** read `localStorage` during render — it does not exist on the server and will mismatch on hydration. |

### Suspense and `useSuspenseQuery`

TanStack Query v5 ships dedicated Suspense hooks ([`useSuspenseQuery`, `useSuspenseQueries`, `useSuspenseInfiniteQuery`](https://tanstack.com/query/v5/docs/framework/react/guides/suspense)) that integrate with `<Suspense>` and `<ErrorBoundary>`. Two consequences worth internalizing:

- `data` is **always defined** when the component renders — no `data?.foo` ceremony, no separate loading branch.
- Errors throw to the nearest error boundary when there is no cached data to show; `throwOnError` cannot be overridden. The legacy `suspense: true` flag on `useQuery` was removed in v5.

Pair `useSuspenseQuery` with server-side prefetching to avoid a client waterfall:

```tsx title="ssr-prefetch.tsx"
import { dehydrate, HydrationBoundary, QueryClient } from "@tanstack/react-query"

export default async function Page() {
  const queryClient = new QueryClient()
  await queryClient.prefetchQuery({ queryKey: ["user", 1], queryFn: fetchUser })

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <UserCard id={1} />
    </HydrationBoundary>
  )
}
```

The `Page` is a Server Component; `UserCard` is a `'use client'` component that calls `useSuspenseQuery({ queryKey: ["user", 1], queryFn: fetchUser })` and reads from the warm cache without a network round-trip. The [advanced-SSR guide](https://tanstack.com/query/v5/docs/framework/react/guides/advanced-ssr) documents streaming: since v5.40.0 pending queries can be dehydrated (with a `shouldDehydrateQuery` option), so prefetches need not be `await`ed. It also covers the experimental `@tanstack/react-query-next-experimental` package, which streams without any prefetching.

> [!WARNING]
> Create the `QueryClient` **inside the request handler** (or via a per-render factory). A module-scoped client leaks cache across requests in a Node server, leading to user-A data showing up for user-B until eviction.

### Where hydration goes wrong

Hydration is the moment React turns server-rendered HTML into an interactive client tree. Anything the client renders must match the server-rendered HTML, or React 19 [logs a hydration mismatch with a diff](https://react.dev/blog/2024/12/05/react-19#improvements-in-react-19) and re-renders the affected subtree on the client.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant Srv as Server (RSC + SSR)
    participant Net as Network
    participant Br as Browser
    participant JS as Client JS bundle

    Srv->>Net: HTML + RSC payload + dehydrated cache
    Net->>Br: First byte (TTFB)
    Br->>Br: Paint static HTML
    Net->>JS: Hydration bundle arrives
    JS->>Br: hydrateRoot(...)
    Note over JS,Br: React renders the client tree, reading the<br/>warm query cache, and compares it to server HTML
    alt Tree matches
        JS->>Br: Attach event handlers (interactive)
    else Mismatch (theme, locale, time, persisted store)
        JS-->>Br: Console warning + client re-render
        Note over JS,Br: Caused by reading localStorage,<br/>Date.now(), navigator.language<br/>and the like during render
    end
    Note over JS,Br: Persisted UI state is read after hydration
```

*Hydration timeline: server HTML → paint → JS bundle → hydrateRoot compares trees → mismatch warning if server and client render different output.*

Common state-driven causes of mismatches:

| Cause                                                  | Why it mismatches                                                                                | Fix                                                                                            |
| :----------------------------------------------------- | :----------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------- |
| Reading `localStorage` / `sessionStorage` during render | Storage is unavailable on the server; the server renders the default, the client renders the persisted value. | Render the default on first paint; read storage in `useEffect` and re-render. Or stash the value in a cookie that both sides can read. |
| Reading `Date.now()` / `Math.random()` during render    | Different values on server vs. client.                                                           | Compute server-side or in an effect; mark the rendered text `suppressHydrationWarning` only as a last resort. |
| Reading `window.matchMedia('(prefers-color-scheme: dark)')` for theme | Server has no `window`.                                                                          | Hydrate from a cookie or a tiny inline script that sets a `class` on `<html>` before React boots. |
| `useQuery` refetching right after hydration            | Not a mismatch by itself, but a missed prefetch shows a loading state and `staleTime: 0` triggers an immediate duplicate request. | Prefetch on the server inside `<HydrationBoundary>` and set `staleTime` ≥ a few seconds.       |
| `gcTime: 0` with per-request `QueryClient`              | Client cache evicts before hydration completes.                                                  | Keep `gcTime` at its default (5 min) or higher.                                                |

> [!CAUTION]
> Persistent client stores (Zustand `persist` middleware, Jotai `atomWithStorage`, Redux Persist) are a very common source of mismatches. Either gate the hydration-sensitive subtree behind a "mounted" flag, or move the persisted value into a cookie so the server can render the same output.

## UI state

Start with `useState` in the component that owns the value. Lift it only as far as the components that need it, and reach for a global store when lifting stops working. State lifted further than necessary buys coupling and re-renders.

### When global state is justified

Global state is appropriate when:

1. **Multiple unrelated components** need the same data
2. **No common ancestor** can reasonably hold the state
3. **State persists** across route changes

Common legitimate cases:

- Authentication state
- Theme/appearance settings
- Feature flags
- Toast/notification queue
- Modal registry

### When to avoid it

Server data does not belong in a global store (see [Server state](#server-state)). For the rest, [Kent C. Dodds](https://kentcdodds.com/blog/application-state-management-with-react) makes the argument well. Paraphrasing: most urges to add a state library are better met by colocating state with the component that owns it, then using hooks to share it where it crosses boundaries. What remains (auth, theme, toast queues) is small and low-frequency, and fits a single Context or a tiny external store.

### React Context limitations

Context is not optimized for frequent updates:

```ts title="context-problem.tsx" collapse={1-3}
import { createContext, useContext, useState } from 'react'

interface AppState {
  user: User
  theme: 'light' | 'dark'
  notifications: Notification[]
}

const AppContext = createContext<AppState | null>(null)

function App() {
  const [state, setState] = useState<AppState>(/* ... */)

  return (
    <AppContext.Provider value={state}>
      <Header />      {/* Uses only user, re-renders on any change */}
      <Sidebar />     {/* Uses only theme, re-renders on any change */}
      <NotificationBell />  {/* The only component that needs notifications */}
    </AppContext.Provider>
  )
}
```

The problem: every consumer re-renders when _any_ part of the provider value changes, because [`useContext` always re-runs](https://react.dev/reference/react/useContext) when the provider's `value` is no longer `Object.is`-equal to the previous one. `React.memo` cannot bail out of a context update.

**Solutions:**

1. **Split contexts** — one context per concern (theme, auth, notifications).
2. **Memoize values** — `useMemo` so the provider's `value` reference is stable when the underlying data hasn't changed.
3. **External stores** — Zustand or Jotai with selective subscriptions.

The fan-out difference between a context provider and a selector-based external store on a single state update:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    UPDATE["setNotifications(...)"]

    subgraph CTX["React Context Provider"]
        direction TB
        CV["value = user, theme, notifications"]
        CV --> CA["Header reads user<br/>(re-renders, unwanted)"]
        CV --> CB["Sidebar reads theme<br/>(re-renders, unwanted)"]
        CV --> CC["Bell reads notifications<br/>(re-renders, needed)"]
    end

    subgraph STORE["Zustand or Jotai store"]
        direction TB
        SV["state = user, theme, notifications"]
        SV -- "selector(s.user)" --> SA["Header<br/>(no re-render)"]
        SV -- "selector(s.theme)" --> SB["Sidebar<br/>(no re-render)"]
        SV -- "selector(s.notifications)" --> SC["Bell<br/>(re-renders, needed)"]
    end

    UPDATE --> CV
    UPDATE --> SV

```

*Selector-based external stores limit re-renders to the components that actually depend on the changed slice; a single Context fans out to every consumer.*

### Zustand: a store per module

Zustand is genuinely tiny ([under 1 KB minified and gzipped](https://bundlephobia.com/package/zustand) for the v5 core) and gives you a small API with selective subscriptions:

```ts title="store.ts" collapse={1-2}
import { create } from 'zustand'

interface BearStore {
  bears: number
  fish: number
  increasePopulation: () => void
  eatFish: () => void
}

const useBearStore = create<BearStore>((set) => ({
  bears: 0,
  fish: 10,
  increasePopulation: () => set((state) => ({ bears: state.bears + 1 })),
  eatFish: () => set((state) => ({ fish: state.fish - 1 })),
}))

// Selective subscription — only re-renders when bears changes
function BearCounter() {
  const bears = useBearStore((state) => state.bears)
  return <h1>{bears} bears</h1>
}

// Different subscription — only re-renders when fish changes
function FishCounter() {
  const fish = useBearStore((state) => state.fish)
  return <h1>{fish} fish</h1>
}
```

Zustand v5 is built on React's native [`useSyncExternalStore`](https://react.dev/reference/react/useSyncExternalStore) (the `with-selector` shim is only used by `zustand/traditional`), so selectors subscribe to a specific slice, which both avoids the Context re-render problem and stays tearing-free under concurrent rendering.

### Jotai: atoms

Where Zustand is top-down (one store, slices selected out of it), Jotai is bottom-up (small atoms, composed):

```ts title="atoms.ts" collapse={1-2}
import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai'

// Primitive atoms
const countAtom = atom(0)
const doubledAtom = atom((get) => get(countAtom) * 2)  // Derived

// Component only subscribes to what it reads
function Counter() {
  const [count, setCount] = useAtom(countAtom)
  return <button onClick={() => setCount(c => c + 1)}>{count}</button>
}

// Read-only subscription (no setter returned)
function Display() {
  const doubled = useAtomValue(doubledAtom)
  return <span>{doubled}</span>
}

// Write-only (no subscription, no re-render on change)
function ResetButton() {
  const setCount = useSetAtom(countAtom)
  return <button onClick={() => setCount(0)}>Reset</button>
}
```

**When Jotai over Zustand:**

- Fine-grained reactivity needed (many independent pieces)
- Derived state with complex dependency graphs
- Preference for bottom-up composition

### Redux Toolkit: when you need the structure

Redux remains appropriate for:

- Large teams needing strict patterns
- Complex middleware requirements (sagas, thunks)
- Time-travel debugging critical
- Existing Redux investment

Modern Redux is not the boilerplate Redux of old. Redux Toolkit (RTK) removes most of the ceremony:

```ts title="slice.ts" collapse={1-3}
import { createSlice, PayloadAction } from "@reduxjs/toolkit"

interface CounterState {
  value: number
}

const counterSlice = createSlice({
  name: "counter",
  initialState: { value: 0 } as CounterState,
  reducers: {
    increment: (state) => {
      state.value += 1
    }, // Immer handles immutability
    incrementByAmount: (state, action: PayloadAction<number>) => {
      state.value += action.payload
    },
  },
})

export const { increment, incrementByAmount } = counterSlice.actions
export default counterSlice.reducer
```

## Form state

Forms have requirements of their own:

| Requirement      | Why it matters               |
| ---------------- | ---------------------------- |
| Dirty tracking   | Show unsaved changes warning |
| Validation       | Field-level and form-level   |
| Submission state | Disable button, show loading |
| Error mapping    | Associate errors with fields |
| Array fields     | Dynamic add/remove rows      |

### Why form libraries exist

Native controlled inputs re-render on every keystroke:

```ts collapse={1-2}
// Every character typed re-renders the entire component
function NaiveForm() {
  const [values, setValues] = useState({ email: '', password: '' })

  return (
    <form>
      <input
        value={values.email}
        onChange={(e) => setValues(v => ({ ...v, email: e.target.value }))}
      />
      {/* Form re-renders on every keystroke */}
    </form>
  )
}
```

With many fields and expensive validation, this can cause noticeable input lag on slower devices. Form libraries avoid it by leaving values in the DOM.

### React Hook Form

[React Hook Form](https://react-hook-form.com/) (about [17 KB minified + gzipped](https://bundlephobia.com/package/react-hook-form) for `useForm` in v7) uses uncontrolled inputs backed by refs:

```ts title="form.tsx" collapse={1-4,30-35}
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { z } from 'zod'

const schema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
})

type FormData = z.infer<typeof schema>

function LoginForm() {
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting }
  } = useForm<FormData>({
    resolver: zodResolver(schema),
  })

  const onSubmit = async (data: FormData) => {
    await login(data)
  }

  return (
    <form onSubmit={handleSubmit(onSubmit)}>
      <input {...register('email')} />
      {errors.email && <span>{errors.email.message}</span>}

      <input type="password" {...register('password')} />
      {errors.password && <span>{errors.password.message}</span>}

      <button disabled={isSubmitting}>Submit</button>
    </form>
  )
}
```

**Performance model:** Inputs are uncontrolled (DOM holds value). Re-renders only happen when:

- `formState` properties you're subscribed to change
- Explicit `watch()` calls
- Validation errors change

### When native forms are enough

React Hook Form is overkill for:

- Login forms (2-3 fields)
- Search inputs
- Simple settings toggles

Native HTML validation covers basic cases:

```html
<input type="email" required />
<input type="text" required minlength="3" pattern="[a-z]+" />
```

## URL state

If a user would expect to share it, bookmark it or get it back with the Back button, it belongs in the URL: filters, search text, sort order, page number, the selected tab or record.

```text
/products?category=electronics&sort=price&page=2
```

The URL is a string that anyone can edit, so treat reading it like reading any other input: parse, validate and fall back to a default. [nuqs](https://nuqs.dev/docs/basic-usage) wraps this in a `useState`-shaped hook with typed parsers (it needs the [adapter](https://nuqs.dev/docs/adapters) for your framework):

```tsx title="product-filters.tsx"
"use client"

import { debounce, parseAsInteger, parseAsString, useQueryState } from "nuqs"

function ProductFilters() {
  const [page, setPage] = useQueryState("page", parseAsInteger.withDefault(1).withOptions({ history: "push" }))
  const [search, setSearch] = useQueryState("q", parseAsString.withDefault(""))

  return (
    <>
      <input
        value={search}
        onChange={(e) => {
          setSearch(e.target.value, { limitUrlUpdates: debounce(300) })
          // a new search starts at page 1, without adding a history entry
          if (page !== 1) setPage(1, { history: "replace" })
        }}
      />
      <button onClick={() => setPage((p) => p + 1)}>Next page</button>
    </>
  )
}
```

Decisions that matter:

- **Push or replace.** Pagination and tab changes are places a user wants to go Back to, so push. Keystrokes are not, so replace (the [nuqs default](https://nuqs.dev/docs/options)).
- **Does the server need to know?** nuqs updates the URL on the client only unless you set `shallow: false`, which makes the server re-render. Debounce or throttle it if you do.
- **One source of truth.** Do not copy a search param into `useState` and sync the two with effects. Read from the URL and derive.
- **Query keys.** Put the parsed params into the TanStack Query key (`["products", { category, sort, page }]`) so that navigation and caching follow each other.
- **Prerendering.** In Next.js, [`useSearchParams`](https://nextjs.org/docs/app/api-reference/functions/use-search-params) in a prerendered route makes everything up to the closest `<Suspense>` boundary render on the client, so put one close to the component.

Keep secrets and personal data out: URLs end up in history, server logs and analytics.

## Persistent state

State that survives a refresh or a browser restart. The stores differ mostly in size, lifetime and who can read them:

| Storage          | Typical capacity                               | Persistence  | Use case                                   |
| ---------------- | ---------------------------------------------- | ------------ | ------------------------------------------ |
| `localStorage`   | ~5 MB per origin                               | Permanent    | Preferences, small non-sensitive data      |
| `sessionStorage` | ~5 MB per origin                               | Tab lifetime | Wizard / multi-step flow state             |
| IndexedDB        | Browser-managed; up to ~60% of disk per origin | Permanent    | Large datasets, offline-first apps         |
| Cache API        | Same group quota as IndexedDB                  | Permanent    | Service-worker fetch caches                |
| Cookies          | ~4 KB per cookie (RFC 10025)                   | Configurable | `HttpOnly` auth tokens, server-readable IDs |

Nothing here is readable on the server except cookies, which is why cookies are the way out of most [hydration mismatches](#where-hydration-goes-wrong).

### Storage quotas

Quotas are quirky and change between engine versions:

| Storage              | Chromium / Firefox                                                                                                  | Safari (WebKit 17+)                                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `localStorage`       | ~5 MB per origin[^storage-mdn]                                                                                      | ~5 MB per origin[^storage-mdn]                                                                                                                                                                                            |
| IndexedDB / Cache API (combined Storage Standard quota) | Chromium: up to **60% of total disk per origin**. Firefox best-effort: smaller of 10% of disk or a 10 GiB per-site group limit; persistent: up to 50%, capped at 8 TiB[^storage-mdn] | Up to **60% of disk per origin** for browser apps (and home-screen web apps), ~80% of disk in total; **15% / 20%** for non-browser apps (third-party WebViews)[^webkit-storage] |
| Cookies              | ~4 KB per cookie (name + value ≤ 4096 bytes)[^rfc10025]                                 | Same                                                                                                                                                                                                                      |

> [!IMPORTANT]
> The widely-cited "Safari caps IndexedDB at 1 GB and the Cache API at 50 MB" figures are **legacy**. Since the [Safari 17 storage policy update](https://webkit.org/blog/14403/updates-to-storage-policy/), WebKit uses a percentage-of-disk model that matches the [Storage Standard](https://storage.spec.whatwg.org/). What still bites is **eviction**: with cross-site tracking prevention on (the default), Safari deletes script-writable storage after **7 days of browser use without user interaction** with the site, regardless of quota.

[^storage-mdn]: [MDN — Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria) and [web.dev — Storage for the web](https://web.dev/articles/storage-for-the-web).
[^webkit-storage]: [WebKit — Updates to Storage Policy](https://webkit.org/blog/14403/updates-to-storage-policy/), August 2023.
[^rfc10025]: [RFC 10025](https://www.rfc-editor.org/rfc/rfc10025.html) (December 2026, obsoletes RFC 6265): user agents ignore a cookie whose name + value exceed 4096 octets, and ignore any attribute whose value exceeds 1024 octets.

**Practical rule:** treat 5 MB of `localStorage`, about 50 MB of IndexedDB on the smallest device you target (a conservative design budget, not a browser limit) and Safari's **7-day eviction window** as the binding constraints. Anything beyond that needs an explicit data-warming or re-fetch strategy.

### Offline-first

On phones the network is intermittent and storage can be evicted. The usual pattern:

1. Store critical data in IndexedDB.
2. Queue mutations while offline, each with an ID so that a replay is harmless.
3. Send the queue when the connection returns.
4. Resolve conflicts deliberately: last-write-wins where that is acceptable, a merge where it is not.

## Derived state and selectors

### Compute, don't store

Storing derived data creates synchronization bugs:

```ts
// ❌ Storing derived state
interface State {
  items: Item[]
  completedItems: Item[] // Derived from items
  completedCount: number // Derived from completedItems
}

// ✅ Computing derived state
interface State {
  items: Item[]
}

const completedItems = items.filter((i) => i.completed)
const completedCount = completedItems.length
```

**Why computation is better:**

1. Single source of truth (no sync bugs)
2. Less state to manage
3. Automatic consistency

### Memoized selectors

For expensive computations, memoize with Reselect or `useMemo`:

```ts title="selectors.ts" collapse={1-3}
import { createSelector } from "reselect"

const selectItems = (state: State) => state.items

const selectCompletedItems = createSelector([selectItems], (items) => items.filter((i) => i.completed))

const selectCompletedCount = createSelector([selectCompletedItems], (completed) => completed.length)

// Reselect memoizes by reference equality
// If items hasn't changed, cached result is returned
```

**How Reselect works:** input selectors run first. If their results are referentially equal (`===`) to a cached call, the output selector is skipped and the cached result returned[^reselect-cache].

[^reselect-cache]: Since Reselect 5 (used by Redux Toolkit 2), the default memoizer is `weakMapMemoize`, which keeps a cached result for each distinct set of arguments, so one call per row no longer thrashes. The older most-recent-arguments-only behavior (cache size 1) applies to Reselect 4, or to Reselect 5 if you opt into `lruMemoize` with its default `maxSize`. See [Deriving Data with Selectors](https://redux.js.org/usage/deriving-data-selectors).

### Zustand selectors

```ts collapse={1-2}
import { useStore } from "./store"

// ❌ Broken in Zustand v5
function CompletedList() {
  const completed = useStore((state) => state.items.filter((i) => i.completed))
  // ⚠️ New array on every call: "Maximum update depth exceeded". Memoize, or wrap in useShallow
}

// Better: external memoized selector
import { createSelector } from "reselect"

const selectCompleted = createSelector(
  (state: State) => state.items,
  (items) => items.filter((i) => i.completed),
)

function CompletedList() {
  const completed = useStore(selectCompleted) // Stable reference
}
```

## State machines with XState

### When a state machine earns its place

State machines excel when:

1. **States have impossible combinations** — `isLoading && hasError && hasData` shouldn't all be true
2. **Transitions matter** — Can only go from `idle` → `loading`, not `idle` → `success`
3. **Complex sequences** — Multi-step wizards, checkout flows
4. **Parallel states** — Audio playing while video loading

### XState v5 example

The [`setup()` API](https://stately.ai/docs/machines) makes actors, guards, and actions strongly typed against your `context` and `events`:

```ts title="fetch-machine.ts" collapse={1-3}
import { setup, assign, fromPromise } from "xstate"

interface Context {
  userId: string | null
  data: User | null
  error: Error | null
}

const fetchMachine = setup({
  types: {} as {
    context: Context
    events: { type: "FETCH"; id: string } | { type: "RETRY" }
  },
  actors: {
    fetchUser: fromPromise(async ({ input }: { input: { id: string } }) => {
      const response = await fetch(`/api/users/${input.id}`)
      if (!response.ok) throw new Error("Failed")
      return response.json()
    }),
  },
}).createMachine({
  id: "fetch",
  initial: "idle",
  context: { userId: null, data: null, error: null },
  states: {
    idle: {
      on: { FETCH: { target: "loading", actions: assign({ userId: ({ event }) => event.id }) } },
    },
    loading: {
      entry: assign({ error: null }),
      invoke: {
        src: "fetchUser",
        input: ({ context }) => ({ id: context.userId! }), // RETRY carries no id
        onDone: {
          target: "success",
          actions: assign({ data: ({ event }) => event.output }),
        },
        onError: {
          target: "failure",
          actions: assign({ error: ({ event }) => event.error as Error }),
        },
      },
    },
    success: {
      on: { FETCH: { target: "loading", actions: assign({ userId: ({ event }) => event.id }) } },
    },
    failure: {
      on: { RETRY: "loading" },
    },
  },
})
```

The same machine as a state diagram. After the first fetch, `success → loading` and `failure → loading` are the only ways back into `loading`:

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> idle
    idle --> loading: FETCH(id)
    loading --> success: onDone (assign data)
    loading --> failure: onError (assign error)
    success --> loading: FETCH(id) refetch
    failure --> loading: RETRY

    note right of loading
        Invokes fromPromise(fetchUser).
        Only one in-flight invocation
        per machine instance.
    end note

    note right of success
        The machine is in exactly one
        state, so it is never loading
        and failed at once.
    end note
```

*The XState fetch machine — only well-defined transitions are reachable, and the machine is in exactly one state at a time (context fields such as `data` persist until reassigned).*

**What XState provides:**

- **Typed events and context**: TypeScript checks what you send and assign. An event that the current state does not handle is ignored at runtime.
- **Visualization** — export to a state diagram (the diagram above is a 1:1 mirror of the code).
- **Testing** — [model-based testing](https://stately.ai/docs/model-based-testing) generates traversals from the machine.
- **Impossible states eliminated** — you cannot be `loading` and `failure` simultaneously.

### When it is overkill

- Simple toggles (open/closed)
- Linear forms without complex validation
- CRUD operations (TanStack Query handles state)

**Rule of thumb:** If you can express it clearly with `useState` + a few conditionals, don't add XState's complexity.

## Real-world implementations

These are not endorsements of a library. Each is a team that hit a specific pressure and shaped its state architecture around it.

### Figma: C++/Wasm canvas + React chrome

**Challenge:** millions of vector objects on an infinite canvas with multiplayer editing.

**Approach** — documented across the [Figma engineering blog](https://www.figma.com/blog/engineering/):

- Editor core is C++ compiled to WebAssembly via Emscripten; the canvas renders through [WebGPU (and WebGL as a fallback)](https://www.figma.com/blog/figma-rendering-powered-by-webgpu/), bypassing the DOM entirely.
- The UI chrome (panels, menus, toolbars) is React and TypeScript, talking to the Wasm engine through bindings.
- The document is a tree of `(ObjectID, Property, Value)` tuples. [Figma's multiplayer engine](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) merges concurrent edits with a CRDT-inspired model whose conflict unit is the property-value pair.
- Server-side, each open document gets its own process that keeps clients in sync over WebSockets ([a Rust child process per document](https://www.figma.com/blog/rust-in-production-at-figma/) with networking left in Node.js, as of the 2018 post).

**The lesson:** "client state" splits into high-frequency canvas state in C++ and conventional UI state in TypeScript. The canvas state never goes near a React state library.

### Notion: block-based state, sharded Postgres

**Challenge:** documents with tens of thousands of blocks, with real-time collaboration and granular permissions.

**Approach** — documented in [The data model behind Notion's flexibility](https://www.notion.com/blog/data-model-behind-notion):

- Every unit (a paragraph, an image, a database row, a page) is a **block** — a Postgres row with `id`, `type`, `properties`, `content` (ordered child IDs), and `parent`.
- Blocks are sharded across Postgres by **workspace ID**; as of [Notion's data-lake post](https://www.notion.com/blog/building-and-scaling-notions-data-lake), the production fleet runs ~96 physical Postgres instances times 5 logical shards each (~480 logical shards).
- Edits travel as transactions of block-level operations, and changes are pushed to other clients over WebSockets.

Notion's [Kafka, Hudi and Spark pipeline](https://www.notion.com/blog/building-and-scaling-notions-data-lake) feeds an S3 **data lake** for analytics, AI features and permission-tree computation. It is not how edits reach collaborators.

**Local update pattern:**

1. User edits a block.
2. Edit is grouped into a transaction (a list of block ops).
3. Optimistic update is applied to the local block tree.
4. Transaction is sent to the server, which writes Postgres and notifies other clients subscribed to the changed records.

### Linear: MobX-backed sync engine

**Challenge:** real-time project management with offline support and instant UI.

**Approach** — Linear's CTO has [endorsed a community reverse-engineering write-up](https://github.com/wzhudev/reverse-linear-sync-engine) of the architecture, and there is a [public talk on scaling it](https://www.youtube.com/watch?v=Wo2m3jaJixU):

- An in-memory **object pool** (issues, teams, comments — keyed by UUID) is the source of truth for the UI; MobX makes the models observable so views re-render when fields change.
- Local data is persisted to **IndexedDB**; the app bootstraps from disk first, then syncs deltas.
- The server pushes **delta packets** of `SyncAction` records over WebSockets, each tagged with a monotonic sync ID; clients apply them in order to the object pool and IndexedDB.
- Most fields use last-writer-wins; a few high-conflict fields (notably issue descriptions) [use CRDTs](https://www.fujimon.com/blog/linear-sync-engine).

**Why MobX:** observable reactivity keeps the UI in step with the object graph without selector wiring. The price is committing the whole client to one reactivity model.

### Discord: Cassandra → ScyllaDB + Rust data services

**Challenge:** [trillions of stored messages](https://discord.com/blog/how-discord-stores-trillions-of-messages), spiky read/write patterns, and unpredictable hot partitions for high-traffic channels.

**Architecture evolution:**

1. **MongoDB** — initial store; scaling and operational toil pushed Discord off it early.
2. **Apache Cassandra** — scaled to ~177 nodes but suffered JVM GC pauses, "gossip dance" maintenance, and hot-partition latency on busy channels.
3. **ScyllaDB** (May 2022) — Cassandra-compatible database written in C++ with a shard-per-core model; Discord migrated trillions of messages and ended up on ~72 nodes with steady ~15 ms p99 read latency.

**The state lesson** sits in front of the database, not in it:

- Discord wrote a **Rust data-services layer** that fronts the database with **consistent-hash routing** and **request coalescing** — multiple in-flight reads for the same key dedupe into one DB query, very similar in spirit to TanStack Query's request deduplication, just at the service tier.
- The migration dual-wrote new data to both clusters and backfilled history with a custom Rust migrator that read Cassandra token ranges, at up to ~3.2 M messages/second (estimated at ~9 days).

**Deduplication and coalescing pay off at every layer**, not only in the React tree.

## Performance

### Re-render prevention

| Technique                   | When to Use                    | Effort |
| --------------------------- | ------------------------------ | ------ |
| Selector functions          | Always with Zustand/Redux      | Low    |
| `useAtomValue`/`useSetAtom` | Jotai read/write separation    | Low    |
| `React.memo`                | Expensive child components     | Medium |
| Context splitting           | Multiple independent concerns  | Medium |
| State colocation            | State used by single component | Low    |

### State normalization

For relational data, normalize to avoid duplication:

```ts
// ❌ Denormalized (data duplication)
interface State {
  posts: Array<{
    id: string
    author: { id: string; name: string } // Duplicated across posts
    content: string
  }>
}

// ✅ Normalized (single source of truth)
interface State {
  users: Record<string, User>
  posts: Record<string, { id: string; authorId: string; content: string }>
}
```

**Benefits:**

- O(1) lookup by ID
- Single place to update user name
- Smaller state size (no duplication)

### Main-thread budget

60fps = ~16.7ms per frame. State updates compete with:

- Layout calculation
- Paint
- JavaScript execution
- Garbage collection

**Mitigation strategies:**

1. **Web Workers** — Heavy computation off main thread
2. **`requestIdleCallback`** — Non-critical state updates
3. **Chunked updates** — Split large state changes across frames
4. **`startTransition`** — Let React interrupt a large render for more urgent input

Phones make all of this sharper: less memory, thermal throttling and an intermittent network. Evict caches sooner and do less background syncing.

## Failure modes

Each kind of state fails in characteristic ways. These mitigations are worth writing into a team standard.

| Bucket           | Failure mode                                                                                | Operational signal                                       | Mitigation                                                                                          |
| :--------------- | :------------------------------------------------------------------------------------------ | :------------------------------------------------------- | :-------------------------------------------------------------------------------------------------- |
| Server state     | Stale-after-mutation: UI shows pre-mutation data because invalidation was forgotten.        | User reports "I saved but it didn't update".             | Always pair `useMutation` with `invalidateQueries` in `onSettled`; codify it in a wrapper hook.     |
| Server state     | Refetch burst on focus (returning to a tab refetches every stale active query at once).                              | Backend p95 spike correlated with tab focus.             | Raise `staleTime`; disable `refetchOnWindowFocus` for heavy queries (`select` only cuts re-renders, not network traffic). |
| Server state     | A module-scoped `QueryClient` leaks cache across requests in a Node server.                          | User-A data appearing for user-B in logs.                | Construct the client inside the request handler / per-render factory.                               |
| UI state         | Context "god provider" re-rendering the entire tree on every change.                        | Profiler shows wide commit ranges on trivial updates.    | Split contexts; memoize the value; or move to a selector-based store.                               |
| Form state       | Controlled-input lag on long forms.                                                          | Input latency >100 ms in DevTools.                        | Switch to React Hook Form (uncontrolled); avoid `useState` per field on >5 fields.                  |
| URL state        | Filters lost on navigation because they live in component state.                             | Users complain that back/forward "loses" their work.     | Move filters/pagination/sort to query params; SSR them.                                             |
| Persistent state | Hydration mismatch from `localStorage` reads during render.                                  | Console warnings; brief flash of wrong content.          | Cookie-backed value, or two-pass render with a `mounted` flag.                                      |
| Persistent state | Safari evicts data after 7 days of use without interaction.                                                        | Loss of offline state for inactive users.                | Re-fetch on first online interaction; treat IndexedDB as a cache, not a database.                   |
| Optimistic       | Snapshot rollback restores a value the server has since changed elsewhere.                  | Brief flash of stale data on reconciliation.              | Invalidate in `onSettled`; do not rely on the rollback alone.                        |

## Choosing a tool

| Scenario | Reach for |
| :--- | :--- |
| Server data | TanStack Query or SWR |
| State used by one component | `useState` or `useReducer` |
| Theme, auth (low frequency) | Context |
| Shared state for a feature (single store) | Zustand |
| Many fine-grained, derived pieces | Jotai |
| Large team, middleware, strict conventions | Redux Toolkit |
| Complex workflows where transitions matter | XState |
| Forms beyond a couple of fields | React Hook Form |
| Filters, pagination, view modes | URL search params |
| Data that must survive a reload | IndexedDB or a cookie, chosen by who needs to read it |

In a Server Components app, fetch on the server, prefetch into a per-request `QueryClient`, hydrate through `<HydrationBoundary>` and read with `useSuspenseQuery`. Treat `'use client'` as the line where every store, effect and storage read begins.

## References

Server-state libraries:

- [TanStack Query — Important Defaults](https://tanstack.com/query/v5/docs/framework/react/guides/important-defaults) — `staleTime`, `gcTime`, refetch triggers.
- [TanStack Query — Migrating to v5](https://tanstack.com/query/v5/docs/framework/react/guides/migrating-to-v5) — `cacheTime` → `gcTime` rename and other breaking changes.
- [TanStack Query — Suspense](https://tanstack.com/query/v5/docs/framework/react/guides/suspense) — `useSuspenseQuery`, error boundary contract.
- [TanStack Query — Server Rendering & Hydration](https://tanstack.com/query/v5/docs/framework/react/guides/ssr) and [Advanced Server Rendering](https://tanstack.com/query/v5/docs/framework/react/guides/advanced-ssr) — `dehydrate` / `<HydrationBoundary>` for SSR and RSC.
- [SWR](https://swr.vercel.app/) — stale-while-revalidate React data fetching.
- [RFC 5861 — HTTP Cache-Control Extensions for Stale Content](https://datatracker.ietf.org/doc/html/rfc5861) — origin of `stale-while-revalidate`.
- [web.dev — Keeping things fresh with stale-while-revalidate](https://web.dev/articles/stale-while-revalidate) — HTTP/CDN side of the same pattern.

UI-state libraries:

- [Zustand](https://zustand.docs.pmnd.rs/) — module-first store with selective subscriptions.
- [Jotai](https://jotai.org/) — atomic, bottom-up state.
- [Redux Toolkit](https://redux-toolkit.js.org/) — modern Redux with Immer + slices.
- [React — `useContext`](https://react.dev/reference/react/useContext) and [`useSyncExternalStore`](https://react.dev/reference/react/useSyncExternalStore) — the React primitives every store ultimately wraps.
- [React — `useOptimistic`](https://react.dev/reference/react/useOptimistic) and [`useTransition`](https://react.dev/reference/react/useTransition) — action-driven optimistic UI.
- [React — Server Components](https://react.dev/reference/rsc/server-components) and [React 19 release notes](https://react.dev/blog/2024/12/05/react-19) — RSC model and hydration-mismatch reporting.

Forms, machines, and selectors:

- [React Hook Form](https://react-hook-form.com/) — performant form handling.
- [XState v5 — `setup()` and machines](https://stately.ai/docs/machines) and [Actors](https://stately.ai/docs/actors).
- [Reselect — Deriving Data with Selectors](https://redux.js.org/usage/deriving-data-selectors) — memoized selector design.

URL state:

- [nuqs](https://nuqs.dev/docs/options) — type-safe search-param state and its history and server options.
- [Next.js — `useSearchParams`](https://nextjs.org/docs/app/api-reference/functions/use-search-params).

Browser storage:

- [MDN — Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).
- [WebKit — Updates to Storage Policy](https://webkit.org/blog/14403/updates-to-storage-policy/) — current Safari quota model.
- [web.dev — Storage for the web](https://web.dev/articles/storage-for-the-web).
- [RFC 10025 — Cookies: HTTP State Management Mechanism](https://www.rfc-editor.org/rfc/rfc10025.html) — cookie size and lifetime.

Editorial and case studies:

- [Kent C. Dodds — Application State Management with React](https://kentcdodds.com/blog/application-state-management-with-react).
- [Redux — Normalizing State Shape](https://redux.js.org/usage/structuring-reducers/normalizing-state-shape).
- [Figma — How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) and [Rendering Powered by WebGPU](https://www.figma.com/blog/figma-rendering-powered-by-webgpu/).
- [Notion — The data model behind Notion's flexibility](https://www.notion.com/blog/data-model-behind-notion) and [Building and scaling Notion's data lake](https://www.notion.com/blog/building-and-scaling-notions-data-lake).
- [Linear sync engine reverse-engineering write-up](https://github.com/wzhudev/reverse-linear-sync-engine) (endorsed by Linear's CTO) and [Scaling the Linear Sync Engine](https://www.youtube.com/watch?v=Wo2m3jaJixU).
- [Discord — How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages).
