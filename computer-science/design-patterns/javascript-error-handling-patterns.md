---
title: JavaScript Error Handling Patterns
description: "How errors move through JavaScript: Error subclasses, async propagation, top-level handlers in browsers and Node.js, React Error Boundaries, workers, and the choice between exceptions and Result types."
date: 2023-03-07
lastVerified: 2027-01-02
tags: [javascript, typescript, patterns, "functional-programming", programming]
---
# JavaScript Error Handling Patterns

Error handling in JavaScript spans two orthogonal concerns: **where failure information lives** (a thrown completion versus a value in the return type) and **how it propagates** (sync stack, microtask queue, worker boundary, render phase, top-level handler). Most production bugs come from confusing the two — wrapping `await` in `try/catch` does nothing for a fire-and-forget Promise, and a React `ErrorBoundary` does not catch the `onClick` handler one level below it. This article maps the full pipeline: the `Error` type and its subclasses, `Error.cause`, `AggregateError`, `AbortError`, async stack traces, structured cloning across realms, browser and Node top-level handlers, React 19 boundaries, and the exception-versus-Result trade-off with `neverthrow` / `fp-ts` / Effect-TS.

```mermaid
%% Diagram: Runtime error pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    THROW(["throw / Promise reject"]) --> KIND{"sync or<br/>async?"}

    KIND -->|sync throw| TRY{"in a<br/>try / catch?"}
    KIND -->|promise reject| AW{"awaited or<br/>.catch chained?"}

    TRY -->|yes| LOCAL["local catch handles"]
    TRY -->|no| GERR["dispatch global<br/>'error' / uncaughtException"]

    AW -->|yes| LOCAL
    AW -->|no| URJ["dispatch<br/>'unhandledrejection' /<br/>'unhandledRejection'"]

    GERR --> BR{"runtime?"}
    URJ --> BR

    BR -->|browser| BRWeb["window.addEventListener<br/>(error, unhandledrejection)<br/>preventDefault to silence"]
    BR -->|Node.js 15+| NODE["process.on(uncaughtException,<br/>unhandledRejection)<br/>default: log + exit 1"]

    BRWeb --> RUM["Sentry / RUM<br/>error reporter"]
    NODE --> SUP["graceful shutdown<br/>+ supervisor restart"]
```

*How a throw or Promise rejection routes through the engine, microtask queue, and top-level handlers.*

> [!NOTE]
> **Version context** — Claims here are anchored to [ECMAScript 2026](https://tc39.es/ecma262/2026/) (the 17th edition, approved June 2026; see the [finished proposals](https://github.com/tc39/proposals/blob/main/finished-proposals.md)), [Node.js 22 and later](https://nodejs.org/api/process.html), [React 19](https://react.dev/blog/2024/12/05/react-19), TypeScript 5 and later, neverthrow 8.2.x, and fp-ts 2.16.x. TC39 proposal stages are as of the end of 2026.

## Mental model

Three independent questions determine how an error behaves at runtime. Answer them before you reach for syntax.

| Axis                   | Question                                                                                  | Practical consequence                                                                                                  |
| :--------------------- | :---------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- |
| **Channel**            | Is failure a **completion record** (throw) or a **value** in the return type (Result)?    | `try/catch` reaches throws; `match` / `andThen` reaches values. They do not see each other.                            |
| **Phase**              | Is the failure **synchronous** on the stack, or **asynchronous** in the microtask queue?  | A `try` around a non-awaited Promise sees nothing. The reaction lands in `unhandledrejection` instead.                 |
| **Realm**              | Did the error originate in this **realm** (iframe / worker / vm context) or another?     | `instanceof Error` lies across realms; structured cloning loses identity; React boundaries do not cross worker scopes. |

Two more sub-rules collapse most of the day-to-day confusion:

- **Throwing a non-Error is legal but pathological.** ECMA-262 lets `throw` accept any value; the runtime never adds a stack to a thrown string. `catch` therefore must defend with a runtime check before reading `.message`.
- **The boundary is wherever the engine takes over.** Awaiting code is on your stack; the microtask reaction is on the engine's. The `Promise` constructor's executor is on your stack; a `setTimeout` callback inside it is on the engine's. Reach for `try/catch` only where the stack is yours.

## Primitives

### The `Error` type and its subclasses

`Error` is the base built-in. Per [ECMA-262 §20.5](https://tc39.es/ecma262/#sec-error-objects) it stores `name`, `message`, an `[[ErrorData]]` internal slot (which is what makes an object _actually_ an error), and an optional `cause`. The standard subclasses cover the engine's own throw sites:

| Subclass                                                                                                                       | Spec section                                                              | Typical source                                                                  |
| :----------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------ | :------------------------------------------------------------------------------ |
| `EvalError`                                                                                                                    | [§20.5.5.1](https://tc39.es/ecma262/#sec-native-error-types-used-in-this-standard) | Reserved; modern engines do not throw it.                                      |
| `RangeError`                                                                                                                   | §20.5.5.2                                                                 | `Array(2 ** 32)`, `Number.prototype.toFixed(101)`, recursion overflow.          |
| `ReferenceError`                                                                                                               | §20.5.5.3                                                                 | Reading an undeclared identifier.                                               |
| `SyntaxError`                                                                                                                  | §20.5.5.4                                                                 | `JSON.parse`, `new Function('bad')`, dynamic `eval`.                            |
| `TypeError`                                                                                                                    | §20.5.5.5                                                                 | Calling a non-callable, accessing `.x` on `null`, mutating frozen objects.      |
| `URIError`                                                                                                                     | §20.5.5.6                                                                 | `decodeURIComponent('%')`.                                                      |
| [`AggregateError`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AggregateError) (ES2021)   | §20.5.7                                                                   | `Promise.any` rejection — wraps the array in `.errors`.                         |

Beyond the built-ins, browsers expose `DOMException` (which has `Error.prototype` on its prototype chain, so `instanceof Error` is true, but is not one of the ECMAScript error constructors; treat its `.name` as the discriminator) and Node adds `SystemError` and `AbortError` shapes. Userland subclasses use the standard pattern:

```ts title="errors.ts"
export class HttpError extends Error {
  override name = "HttpError"
  constructor(
    public readonly status: number,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options)
  }
}
```

The two correctness gotchas to know:

1. **`name` defaults to `"Error"`.** Override it on subclasses. `instanceof` still works without it, but log lines say `Error`.
2. **`Object.setPrototypeOf` is no longer needed** for `extends Error` since ES2015 (TypeScript `target: es2015` or later). It _is_ needed when transpiling down to ES5, where `super(message)` returns a fresh object that loses the prototype link. If your codebase targets modern runtimes, the historical workaround is dead code.

### `throw`, `try / catch / finally`

[ECMA-262 §14.15](https://tc39.es/ecma262/#sec-try-statement) defines the structured form:

```js collapse={1-2}
// ECMA-262 §14.15: TryStatement
// try Block Catch | try Block Finally | try Block Catch Finally
try {
  const result = riskyOperation()
  return processResult(result)
} catch (error) {
  console.error("Operation failed:", error)
  return fallbackValue
} finally {
  cleanup() // runs even after return/throw
}
```

**Execution semantics** (per [ECMA-262 §14.15.3](https://tc39.es/ecma262/#sec-try-statement-runtime-semantics-evaluation)) follow the completion-record model:

1. Evaluate the `try` block.
2. On a `ThrowCompletion`, the runtime walks up the call stack searching for a matching `catch`.
3. If found, bind the thrown value to the catch parameter and run the catch block.
4. Run `finally` regardless — even when `try` or `catch` already returned or threw.

**`finally` overrides outcomes.** A `return` (or `throw`) inside `finally` shadows the in-flight completion. This is rarely what you want:

```js
function surprising() {
  try {
    throw new Error("Original error")
  } finally {
    return "finally wins" // suppresses the throw
  }
}
surprising() // "finally wins" — no error reaches the caller
```

Per [ECMA-262 §14.14](https://tc39.es/ecma262/#sec-throw-statement), `throw` accepts _any_ value — strings, numbers, plain objects, `null`. Treat that as a footgun, not a feature:

```js collapse={1-2}
// ECMA-262 allows throwing ANY value
// This makes catch blocks fundamentally untyped
throw "Something went wrong" // string
throw 404                    // number
throw { code: "E_FAIL" }     // plain object
throw null                   // null — breaks error.message access

throw new Error("Something went wrong")
throw new TypeError("Expected string, got number")
```

### `Error.cause` and chaining

ES2022 added `cause` ([proposal](https://github.com/tc39/proposal-error-cause)). It replaces the old "wrap message and stash the original on `.original`" idiom:

```js
try {
  await fetchUser(id)
} catch (cause) {
  throw new Error(`Cannot load user ${id}`, { cause })
}
```

Node's default `util.inspect` prints the chain under `[cause]:`, and browser DevTools render it as `Caused by:`, both automatically. `Error.cause` is preserved across structured cloning (Chrome and Firefox; the HTML Standard [does not yet specify it](https://github.com/whatwg/html/issues/11321)) and through Node's `inspect` boundaries.

> [!TIP]
> **Always wrap, never swallow.** Replacing `console.error(e)` with `throw new Error('high-level message', { cause: e })` is one of the cheapest, most useful refactors in a legacy codebase: handlers further up get the original throw site for free.

### `AggregateError` and `Promise.any`

`AggregateError` (ES2021) bundles multiple errors into one. Its sole built-in source is `Promise.any`, which rejects only when **every** input promise has rejected:

```ts
try {
  const fastest = await Promise.any([fetch("/a"), fetch("/b"), fetch("/c")])
} catch (e) {
  if (e instanceof AggregateError) {
    for (const inner of e.errors) {
      console.warn("candidate failed:", inner)
    }
  }
}
```

It is also a useful userland tool: any time a function fans work out and needs to report partial-failure information, `throw new AggregateError(errs, "fan-out failed")` is more honest than picking one error to surface.

### Async / await and Promise rejection propagation

Promises (ES2015) and `async / await` (ES2017) layer the throw model onto microtasks. Three rules cover the surface:

1. **`await` rethrows.** A rejected Promise resumes the `async` function with a thrown completion at the await site. Standard `try/catch` works.
2. **A non-awaited, non-`.catch`-ed Promise is "unhandled".** The engine reports it through the `HostPromiseRejectionTracker` host hook, and the host raises `unhandledrejection` (browser) or `unhandledRejection` (Node) once the microtask queue has drained.
3. **The `Promise` constructor's executor is sync-throw safe; its async callbacks are not.** A `throw` in the executor body is converted to a rejection, but a `throw` inside a `setTimeout` inside the executor escapes — there is no handler to catch it on the engine's stack.

```mermaid
%% Diagram: Async error propagation
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Call as Caller
    participant AF as async fn
    participant P as Promise<br/>state machine
    participant MT as Microtask<br/>queue
    participant Top as Top-level<br/>handler

    Call->>AF: call (returns Promise)
    AF->>AF: await fetch(...)
    Note over AF: throw inside try?
    alt try / catch present
        AF->>AF: catch (e)
        AF-->>Call: resolved / rethrown
    else awaited but no try
        AF->>P: reject(reason)
        P->>MT: schedule reaction
        MT->>Call: throw at await site
    else Promise dropped (no await, no .catch)
        AF->>P: reject(reason)
        P->>Top: HostPromiseRejectionTracker
        Note over MT,Top: after microtasks drain:<br/>unhandledrejection / unhandledRejection
        Note over Top: Node 15+: process exits<br/>Browser: console error
    end
```

*How a thrown completion inside an async function propagates — to a local catch, to the awaiter, or to the top-level handler.*

```js collapse={1-2}
// 1. Sync throw in executor → rejection (caught)
new Promise((resolve) => {
  throw new Error("Sync throw") // becomes rejection
})

// 2. Async throw inside executor → uncaught exception
new Promise((resolve) => {
  setTimeout(() => {
    throw new Error("Escapes!") // not catchable from this Promise
  }, 0)
})

// 3. Concurrent await: first rejection wins; siblings keep running
const [a, b] = await Promise.all([
  fetch("/a"), // rejects
  fetch("/b"), // also rejects → counts as handled, but its reason is silently dropped
])

// Use Promise.allSettled when you need every outcome
const settled = await Promise.allSettled([fetch("/a"), fetch("/b")])
```

ES2025 ships [`Promise.try`](https://github.com/tc39/proposal-promise-try) (Stage 4, finished 2024-10-09) to collapse the sync-or-async ambiguity at any callback boundary into one rejection path:

```js
// Works for sync throw, async throw, and plain return.
await Promise.try(() => maybeSyncOrAsync()).catch(handle)
```

Reach for it whenever you wrap a callback supplied by user code or by a library you do not control — it removes the "sync exception escaped my Promise chain" footgun without an extra `try/catch`.

### TypeScript: `catch (e: unknown)` and narrowing

Since TypeScript 4.4, the [`useUnknownInCatchVariables`](https://www.typescriptlang.org/tsconfig/useUnknownInCatchVariables.html) compiler option types catch parameters as `unknown` rather than `any`, and `strict: true` turns it on automatically. The change is correct: ECMA-262 lets anything be thrown, and `unknown` forces a guard.

```ts
try {
  riskyOperation()
} catch (error) {
  if (error instanceof Error) {
    console.log(error.message)
  } else if (typeof error === "string") {
    console.log(error)
  } else {
    console.log("Unknown thrown value:", error)
  }
}
```

The standard narrowing patterns:

```ts title="error-guards.ts"
export function isError(value: unknown): value is Error {
  return value instanceof Error
}

export function asError(value: unknown): Error {
  if (value instanceof Error) return value
  if (typeof value === "string") return new Error(value)
  try {
    return new Error(JSON.stringify(value))
  } catch {
    return new Error(String(value))
  }
}

export function hasCode<T extends string>(
  value: unknown,
  code: T,
): value is Error & { code: T } {
  return value instanceof Error && (value as { code?: unknown }).code === code
}
```

The annotation on the catch parameter itself is **restricted to `unknown` or `any`** — TypeScript does not allow you to claim a more specific type at the binding site. Narrow inside the block, do not annotate at the colon.

### `Error.isError` for cross-realm checks

`Error.isError` reached [Stage 4 in 2025](https://github.com/tc39/proposal-is-error) and is included in the [ECMAScript 2026 specification](https://tc39.es/ecma262/). It addresses the cross-realm `instanceof` footgun:

```js
const iframe = document.createElement("iframe")
document.body.appendChild(iframe)
const ForeignError = iframe.contentWindow.Error
const e = new ForeignError("from iframe")

e instanceof Error      // false — different Error constructor
Error.isError(e)        // true — checks [[ErrorData]] internal slot
```

The check is an internal-slot test, so subclasses created with `class MyError extends Error` are still detected, but a plain object that happens to have `message` and `stack` is not. Prefer `Error.isError` over `instanceof Error` in any code that crosses realms (iframes, workers, vm contexts, Node's `vm.runInNewContext`). Check support before relying on it: Chrome 134, Firefox 138, and Node.js 24.3 implement it fully, while Safari 18.4+ is partial and returns `false` for `DOMException` instances.

### Async stack traces

V8 ships [zero-cost async stack traces](https://v8.dev/blog/fast-async) (Chrome 73 / Node.js 12+, default). The engine reconstructs the suspend / resume chain across `await` (and `Promise.all`) by walking the resumption metadata it already keeps for the microtask scheduler — there is no per-await capture cost. The DevTools "stitched" stack covers more cases (`setTimeout`, `requestAnimationFrame`, raw `then` callbacks) but only when the inspector is attached.[^v8-async]

Two practical rules:

- For raw `Promise.then` chains, the zero-cost mechanism does **not** stitch; rely on `cause` to carry the original frame.
- `Error.stackTraceLimit` defaults to 10. Bump it temporarily when debugging deep async chains; restore it to keep production overhead bounded.

### `AbortController`, `AbortSignal`, and `AbortError`

`AbortController` is the standard cancellation primitive, plumbed through `fetch`, `Request`, `EventTarget.addEventListener`, Node's HTTP / FS / streams APIs, and most modern libraries. Calling `abort()` with no argument makes `fetch` reject with a `DOMException` named `"AbortError"`; pass a reason and you get that value instead. Some Node.js APIs throw their own `Error` subclass with the same name, so branch on `name`:

```ts title="cancellable-fetch.ts"
const ctrl = new AbortController()
const t = setTimeout(() => ctrl.abort(new DOMException("Slow", "TimeoutError")), 5_000)
try {
  const res = await fetch(url, { signal: ctrl.signal })
  return await res.json()
} catch (e) {
  if (e instanceof DOMException && e.name === "AbortError") return null // user cancellation, not a bug
  if (e instanceof DOMException && e.name === "TimeoutError") {
    metrics.increment("fetch.timeout")
    throw e
  }
  throw new Error("fetch failed", { cause: e })
} finally {
  clearTimeout(t)
}
```

The modern surface to know:

- [`AbortSignal.timeout(ms)`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/timeout) returns a signal that aborts with a `TimeoutError` `DOMException`.
- [`AbortSignal.any([s1, s2])`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/any) composes multiple signals — the first to abort wins.
- [`signal.throwIfAborted()`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/throwIfAborted) is the cooperative-cancellation entry point inside long-running async work.
- [`signal.reason`](https://developer.mozilla.org/en-US/docs/Web/API/AbortSignal/reason) carries whatever you passed to `abort(reason)`; pass a typed object to distinguish "user clicked cancel" from "request superseded by newer one".

Treat `AbortError` as a **non-failure** — it represents a cooperative outcome, not a bug. Logging it as an error skews dashboards.

### Structured cloning and worker error transmission

`postMessage` between a window and a Worker (or between iframes) runs the [HTML structured-clone algorithm](https://html.spec.whatwg.org/multipage/structured-data.html#structuredserializeinternal). Errors are explicitly clonable as of HTML Living Standard:

| Property | Cloned                                                                      |
| :------- | :-------------------------------------------------------------------------- |
| `name`   | Yes (must); falls back to `"Error"` if not one of the seven recognised names |
| `message`| Yes (must)                                                                   |
| `stack`  | Implementation-defined; preserved by Chromium and Firefox                    |
| `cause`  | Implementation-defined; preserved by Chromium and Firefox, [not WebKit](https://github.com/whatwg/html/issues/11321) |

`AggregateError` is not one of the seven names, so it arrives as a plain `Error` and `.errors` is not guaranteed to survive (Node 24 drops it). Userland subclasses likewise lose their constructor and arrive as a plain `Error`, with a custom `name` such as `"HttpError"` reset to `"Error"`. If you need richer transport, serialise to a plain object yourself (`{ name, message, stack, code, ... }`) and reconstruct.

Workers expose three relevant events:

- **`error`** on the `Worker` instance fires when the worker throws an _uncaught_ exception. The event is an `ErrorEvent` carrying `message`, `filename`, and `lineno`, but on the parent side `.error` is `null`: the HTML Standard does not carry the thrown value across realms. Catch inside the worker and `postMessage` it if you need the object.
- **`messageerror`** fires when a posted message _cannot_ be deserialized — useful for catching cross-realm clone failures.
- **`unhandledrejection`** also fires on `WorkerGlobalScope`; install handlers symmetrically with the main thread.

### Browser top-level handlers

The browser exposes two global error events on `Window` (and `WorkerGlobalScope`):

| Event                  | Interface                | Fires when                                                                            |
| :--------------------- | :----------------------- | :------------------------------------------------------------------------------------ |
| `error`                | [`ErrorEvent`](https://developer.mozilla.org/en-US/docs/Web/API/ErrorEvent)                       | A script throws and no handler caught it.                                            |
| `unhandledrejection`   | [`PromiseRejectionEvent`](https://developer.mozilla.org/en-US/docs/Web/API/PromiseRejectionEvent) | A rejected Promise has no handler at microtask drain.                                |
| `rejectionhandled`     | [`PromiseRejectionEvent`](https://developer.mozilla.org/en-US/docs/Web/API/Window/rejectionhandled_event) | A previously unhandled rejection got a handler later (useful for clearing dashboards). |

```ts title="install-global-handlers.ts"
window.addEventListener("error", (event: ErrorEvent) => {
  reporter.captureError(event.error ?? new Error(event.message), {
    src: event.filename,
    line: event.lineno,
  })
  // event.preventDefault() to suppress the browser's default console output
})

window.addEventListener("unhandledrejection", (event: PromiseRejectionEvent) => {
  reporter.captureError(event.reason instanceof Error ? event.reason : new Error(String(event.reason)))
  // event.preventDefault() to mark as handled — DOMException AbortError typically should be silenced
})
```

Two non-obvious points:

- **Resource load failures don't bubble.** An `<img>` or `<script>` `error` event reaches `window` only through capture-phase listeners (`{ capture: true }`), because the spec says these don't bubble.
- **`window.onerror` (the IDL attribute) has a legacy 5-arg signature** `(message, source, lineno, colno, error)` — don't use it for new code; prefer `addEventListener('error', ...)`.

### Node.js top-level handlers

Node's [`process` events](https://nodejs.org/api/process.html) mirror the browser surface, with materially different defaults:

- **`uncaughtException`** — default behaviour: print stack to stderr and exit with code `1`. Installing a listener overrides the exit; the [docs are explicit](https://nodejs.org/api/process.html#event-uncaughtexception) that this is "for synchronous cleanup, not recovery".
- **`uncaughtExceptionMonitor`** — fires _before_ `uncaughtException`, observation only; does **not** prevent the crash.
- **`unhandledRejection`** — since [Node 15.0.0](https://nodejs.org/en/blog/release/v15.0.0) the default is `--unhandled-rejections=throw`, which converts the rejection into an `uncaughtException` and exits. Earlier behaviour (`warn`) is still selectable but should not ship in production.
- **`rejectionHandled`** — symmetric to the browser, fires when a previously-unhandled rejection gets a handler.

```ts title="server-error-pipeline.ts"
// With the default --unhandled-rejections=throw, unhandled rejections arrive here
// too, as long as there is no separate "unhandledRejection" listener.
process.on("uncaughtException", (err, origin) => {
  // origin is "uncaughtException" or "unhandledRejection"
  reporter.captureError(err, { origin })
  reporter.flushSync() // synchronous cleanup only
  process.exit(1) // the supervisor restarts the process
})
```

The hard rule: **never swallow `uncaughtException` in a long-running process**. The state of the heap after an uncaught throw is undefined; the only safe action is to flush, log, and exit. Leave restart to the supervisor (systemd, Kubernetes, PM2, Docker `--restart`).

> [!CAUTION]
> **`node:domain` is documentation-only deprecated** ([DEP0032](https://nodejs.org/api/deprecations.html#DEP0032)). It survives for compatibility but will be removed. The replacement for the "carry context across async boundaries" use case is [`AsyncLocalStorage`](https://nodejs.org/api/async_context.html#class-asynclocalstorage); for crash isolation, use a process supervisor and the `cluster` module. There is no modern equivalent of "catch all errors that originated in this request and continue serving" — that pattern was unsafe by design.

### React 19 Error Boundaries

A React Error Boundary is a class component implementing `static getDerivedStateFromError(error)` (render-phase fallback) and / or `componentDidCatch(error, info)` (commit-phase logging). It catches errors thrown during **render**, **constructor**, and **lifecycle** of any descendant. It does **not** catch:

- Event handlers (`onClick`, `onSubmit`, …) — wrap with `try/catch`, or trigger a re-render that throws on the next render pass.
- Asynchronous code (`setTimeout`, `fetch.then`, raw Promises) — same workaround.
- Server-side rendering (use the framework's SSR error hook).
- Errors inside the boundary's own render.

One React 19 exception to the async rule: a function passed to `startTransition` from `useTransition` that throws or returns a rejected Promise [does reach the nearest boundary](https://react.dev/reference/react/useTransition#displaying-an-error-to-users-with-error-boundary).

```mermaid
%% Diagram: React error boundary tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Root["createRoot(...)<br/>onCaughtError /<br/>onUncaughtError"]
    EB["ErrorBoundary<br/>getDerivedStateFromError<br/>componentDidCatch"]
    Page["Page"]
    Render["Render / lifecycle /<br/>constructor<br/>OK caught"]
    Handler["onClick handler<br/>NOT caught<br/>(use try/catch)"]
    Async["setTimeout /<br/>fetch.then<br/>NOT caught"]
    SSR["renderToString throw<br/>NOT caught on server"]
    Self["Boundary's own throw<br/>NOT caught<br/>(bubbles up)"]

    Root --> EB
    EB --> Page
    Page --> Render
    Page --> Handler
    Page --> Async
    Page --> SSR
    EB --> Self
```

*React Error Boundaries cover render / lifecycle / constructor of descendants — not handlers, async, SSR, or the boundary itself.*

React 19 added two root-level callbacks on `createRoot` / `hydrateRoot` for centralised reporting:

```tsx title="root.tsx"
import { createRoot } from "react-dom/client"

createRoot(document.getElementById("root")!, {
  onCaughtError: (error, info) => reporter.captureError(error, { caughtBy: info.componentStack }),
  onUncaughtError: (error, info) => reporter.captureError(error, { uncaught: true }),
  onRecoverableError: (error) => reporter.captureWarning(error),
})
```

`onCaughtError` fires for errors a boundary handled; `onUncaughtError` fires for errors no boundary handled (including the boundary's own throw). They replace the prior pattern of patching `console.error` to forward errors to your reporter.

For the practical UI, use [`react-error-boundary`](https://github.com/bvaughn/react-error-boundary) — it provides `<ErrorBoundary fallbackRender={...} onReset={...}>`, `useErrorBoundary` (to throw async errors back into the boundary), and `withErrorBoundary` for wrapping. Pair it with route-level boundaries plus a top-level fallback so a crash in one route does not blank the whole app.

## Recipes

### Wrapping throwing APIs at the boundary

The integration with throwing libraries is one place where `try/catch` is the only correct tool. Convert at the seam, not in the middle of business logic:

```ts title="boundary.ts"
import { Result, ok, err } from "neverthrow"

class ParseError extends Error {
  override name = "ParseError"
}

export function parseJson<T>(input: string): Result<T, ParseError> {
  try {
    return ok(JSON.parse(input) as T)
  } catch (cause) {
    return err(new ParseError("invalid JSON", { cause }))
  }
}
```

Inside the boundary the function looks throwing; outside it the function looks `Result`-returning. Callers compose declaratively without re-running the conversion.

### `Promise.try` for sync-or-async callbacks

Anywhere you accept a callback that _might_ throw synchronously and _might_ return a Promise, route through `Promise.try` so the rejection path is single:

```ts
async function safeRun<T>(fn: () => T | Promise<T>): Promise<Result<T, Error>> {
  try {
    return ok(await Promise.try(fn))
  } catch (cause) {
    return err(cause instanceof Error ? cause : new Error(String(cause), { cause }))
  }
}
```

### From exceptions to values: the trade-off

The choice between throw-based and return-based handling is the largest single decision in this design space.

**Exception model** (`try/catch`): Failure is a side effect. Functions have two exit paths — return and throw — but only one is in the type. Stack-trace capture and unwinding can be 10×–100× slower than a normal return on the throw path; entering a `try` block has cost essentially nothing since Node.js 8.3.[^v8-trycatch][^throw-bench]

**Value model** (`Result<T, E>`): Failure is data. Functions return a discriminated union that forces callers to acknowledge both outcomes. Operations compose via `.map` (transform success) and `.andThen` (chain fallible work), with failures short-circuiting subsequent success handlers — Railway Oriented Programming.

| Criterion       | try/catch                  | [data, error]          | Result Monad        |
| --------------- | -------------------------- | ---------------------- | ------------------- |
| Type safety     | `catch` receives `unknown` | Convention-based       | Compiler-enforced   |
| Composability   | Imperative nesting         | Repetitive `if (err)`  | Fluent chaining     |
| Failure forcing | Easy to ignore             | Easy to ignore         | Linting can enforce |
| Performance     | Stack unwinding            | Value return           | Value return        |
| Debugging       | Native stack traces        | May lose stack context | Errors are values   |

```mermaid
%% Diagram: Error handling spectrum
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph IMP["Implicit (control flow)"]
        TRY["try / catch / throw<br/>• catch is unknown<br/>• non-local jump<br/>• ~10-100x slower<br/>  on the throw path"]
    end

    subgraph EXP["Explicit (data)"]
        TUPLE["[data, error] tuple<br/>• visible at call site<br/>• 4 representable states<br/>• verbose chaining"]
        RESULT["Result&lt;T, E&gt; monad<br/>• exactly 2 states<br/>• .map / .andThen<br/>• railway short-circuit"]
    end

    TRY ==>|"wrap at boundary"| TUPLE
    TUPLE ==>|"add type safety"| RESULT
```

*From implicit exceptions through Go-style tuples to Result monads.*

### Go-style `[data, error]` tuples

The cheapest "make failure visible at the call site" pattern. Useful for scripts and prototypes; a leaky abstraction at scale.

```ts collapse={1-2}
function to<T>(p: Promise<T>): Promise<[T | null, Error | null]> {
  return p
    .then((data): [T, null] => [data, null])
    .catch((err): [null, Error] => [null, err])
}

const [user, err] = await to(fetchUser(id))
if (err) return null
return user
```

**Why it leaks**: `[T | null, E | null]` admits four states, not two. The type system cannot rule out `[null, null]` or `[value, error]` without a discriminant.

```mermaid
%% Diagram: Result vs tuple state space
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph TUP["[T | null, E | null] — 4 representable states"]
        direction TB
        TV["[value, null]<br/>OK valid"]
        TE["[null, error]<br/>OK valid"]
        TN["[null, null]<br/>X invalid"]
        TB2["[value, error]<br/>X invalid"]
    end

    subgraph RES["Result&lt;T, E&gt; — 2 valid states only"]
        direction TB
        RV["{ ok: true, value: T }"]
        RE["{ ok: false, error: E }"]
    end

    TUP -. "discriminated tag<br/>removes invalid states" .-> RES
```

*Tuple has 4 representable states (2 invalid); Result has exactly 2 valid states.*

#### Function-level wrappers

Instead of wrapping individual Promises with `to(...)` at every call site, you can wrap third-party or throwing functions once (preserving `this` via an optional `ctx`) and narrow the return type to a two-member tuple union (`readonly [T, null] | readonly [null, E]`):

```ts title="with-error.ts"
function withError<
  E = unknown,
  F extends (...args: any[]) => Promise<any> = (...args: unknown[]) => Promise<unknown>,
>(func: F, ctx?: unknown) {
  return async (
    ...args: Parameters<F>
  ): Promise<readonly [Awaited<ReturnType<F>>, null] | readonly [null, E]> => {
    try {
      const res = await func.apply(ctx, args)
      return [res, null] as const
    } catch (error) {
      return [null, error as E] as const
    }
  }
}

function withErrorSync<
  E = unknown,
  F extends (...args: any[]) => any = (...args: unknown[]) => unknown,
>(func: F, ctx?: unknown) {
  return (
    ...args: Parameters<F>
  ): readonly [ReturnType<F>, null] | readonly [null, E] => {
    try {
      const res = func.apply(ctx, args)
      return [res, null] as const
    } catch (error) {
      return [null, error as E] as const
    }
  }
}
```

#### Step-by-step recovery

Tuples help when each step recovers differently. When intermediate failures need different logging or fallback behaviour, `.then(...).catch(...)` silently conflates rejections from *both* upstream and downstream calls, while `try/catch` forces deeply nested blocks:

```ts
// Pitfall: .catch() fires if EITHER getUserPreferences OR getRecommendedProducts fails
function getProductsUsingPromises() {
  return getUserPreferences()
    .then((userPref) => getRecommendedProducts(userPref))
    .catch((err) => {
      logger(err)
      return getTrendingProducts()
    })
}

// Linear per-step handling with withError
const getUserPreferencesSafe = withError(getUserPreferences)
const getRecommendedProductsSafe = withError(getRecommendedProducts)
const getTrendingProductsSafe = withError(getTrendingProducts)

async function getProducts() {
  const [userPref, prefErr] = await getUserPreferencesSafe()
  if (prefErr) logger(prefErr)

  const [products, productErr] = userPref
    ? await getRecommendedProductsSafe(userPref)
    : await getTrendingProductsSafe()
  if (productErr) {
    logger(productErr)
    throw productErr
  }
  return products
}
```

Tuple ordering is a convention: Go returns `(res, err)`, while Node callbacks take `(err, res)` (error-first). Either works as long as a codebase picks one and applies it consistently.

### Result types: `neverthrow`, `fp-ts`, Effect-TS

A Result is a discriminated union with exactly two variants:

```ts
type Result<T, E> =
  | { ok: true; value: T }
  | { ok: false; error: E }
```

This makes invalid states **impossible at the type level**. Any `Err` short-circuits the rest of the success track and lands in the final error sink — no recovery handler runs unless one is explicitly chained with `.orElse`.

```mermaid
%% Diagram: Railway Oriented Programming
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    A["op1<br/>Result&lt;A, E&gt;"] -->|Ok| B["op2<br/>Result&lt;B, E&gt;"]
    B -->|Ok| C["op3<br/>Result&lt;C, E&gt;"]
    C -->|Ok| OK["Final Ok"]

    A -.->|Err| ERR["Final Err<br/>(short-circuit)"]
    B -.->|Err| ERR
    C -.->|Err| ERR
```

*Railway Oriented Programming — Err short-circuits the success chain into the final error sink.*

| Method                | Also Known As             | Behavior                                              |
| --------------------- | ------------------------- | ----------------------------------------------------- |
| `.map(fn)`            | `fmap`                    | Transform `Ok` value; `Err` passes through unchanged  |
| `.andThen(fn)`        | `chain`, `flatMap`, `>>=` | Chain fallible operation; `fn` returns `Result`       |
| `.orElse(fn)`         | `recover`                 | Transform `Err`; `Ok` passes through unchanged        |
| `.match(onOk, onErr)` | `fold`, `cata`            | Exit the monad — extract a value by handling both cases |

`neverthrow` (v8.2.0, [released 2025-02-21](https://github.com/supermacro/neverthrow/releases)) is the pragmatic default — method-chaining API familiar to OOP developers, ergonomic `ResultAsync`, and a [companion ESLint rule](https://github.com/mdbetancourt/eslint-plugin-neverthrow) that fails the build when a `Result` is dropped (the plugin has had no npm release since 2022, so check it against your ESLint version):

```ts title="neverthrow-pipeline.ts"
import { ok, err, Result } from "neverthrow"

function parseNumber(s: string): Result<number, string> {
  const n = parseFloat(s)
  return Number.isNaN(n) ? err("Invalid number") : ok(n)
}

const message = parseNumber("10")
  .map((x) => x * 2)
  .andThen((x) => (x > 15 ? ok(x) : err("Value too small")))
  .match(
    (value) => `Computation succeeded: ${value}`,
    (error) => `Computation failed: ${error}`,
  )
```

Notable v8.x changes versus v7: `.orElse()` can change the `Ok` type, `safeTry` accepts `yield* result` directly (no `.safeUnwrap()`), and `.orTee()` mirrors `andTee` on the error track ([release notes](https://github.com/supermacro/neverthrow/releases)).

`fp-ts` (v2.16.x, the current line) is the comprehensive functional toolkit; its `Either<E, A>` is the same shape under different naming (`Left` / `Right`). The killer feature there is the `pipe()` style and the rest of the FP ecosystem (`Option`, `Task`, `Reader`, …).

> [!IMPORTANT]
> **fp-ts is moving into Effect-TS.** Giulio Canti, fp-ts's creator, has joined the [Effect-TS](https://effect.website/) organisation and Effect is positioned as the [official migration target](https://effect.website/docs/additional-resources/effect-vs-fp-ts/). New code that wants the full FP ecosystem (effects, dependency injection, fibers, observability) should start on Effect rather than fp-ts. fp-ts itself remains stable for existing codebases.

| Library                                              | Focus              | API Style          | Notes                            |
| ---------------------------------------------------- | ------------------ | ------------------ | -------------------------------- |
| [neverthrow](https://github.com/supermacro/neverthrow) | Result types       | Method chaining    | Pragmatic default; ESLint rule   |
| [fp-ts](https://gcanti.github.io/fp-ts/)             | Full FP toolkit    | `pipe()` + free fns| Comprehensive; steep learning    |
| [Effect-TS](https://effect.website/)                 | Effect system      | Method + generator | fp-ts successor                  |
| [ts-results](https://github.com/vultix/ts-results)   | Minimal Result     | Method chaining    | Lightweight; no release since 2022 |
| [oxide.ts](https://github.com/traverse1984/oxide.ts) | Rust-like          | Method chaining    | Closer to Rust's std::result     |
| [true-myth](https://github.com/true-myth/true-myth)  | Maybe + Result     | Method chaining    | Good documentation               |

### Migrating an existing codebase

Convert at the boundary first, expand inward.

```ts collapse={1-3} title="migrate.ts"
import { Result, ok, err, ResultAsync } from "neverthrow"

function parseJson<T>(input: string): Result<T, SyntaxError> {
  try {
    return ok(JSON.parse(input) as T)
  } catch (e) {
    return err(e instanceof SyntaxError ? e : new SyntaxError(String(e)))
  }
}

function processUserInput(
  input: string,
): Result<User, ParseError | ValidationError> {
  return parseJson<UserInput>(input)
    .mapErr((e) => new ParseError(e.message, { cause: e }))
    .andThen(validateUser)
}
```

Keep `try/catch` at the entry points — HTTP handlers, CLI commands, message-queue consumers — to catch any throws from code that has not been converted yet. Install `eslint-plugin-neverthrow` from the start so unconsumed Results are caught at PR time rather than in production.

## Anti-patterns

| Anti-pattern                                                 | Why it's wrong                                                                                       | Do this instead                                                                |
| :----------------------------------------------------------- | :--------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------- |
| **Empty `catch`**                                            | Errors disappear; observability dies.                                                                | Re-throw, log with context, or convert to a typed `Result`.                    |
| **Throwing strings / numbers / plain objects**               | No stack trace; `instanceof Error` is false.                         | `throw new Error(...)` or a typed subclass.                                    |
| **Assuming `Promise.all` stops the other tasks**             | First rejection wins; later sibling rejections are silently dropped and the work keeps running.      | `Promise.allSettled` for independent work; `AbortController` to cancel siblings. |
| **Using exceptions for control flow** (e.g. early-exit loop) | Throw path is one to two orders of magnitude slower than a return; pollutes traces.                 | Return a sentinel, break, or use `find`.                                       |
| **Catching `AbortError` and reporting it as a failure**      | Abort is cooperative cancellation, not a bug. Inflates error budgets.                               | Branch on `error.name === 'AbortError'` and treat as expected.                 |
| **Silencing `unhandledRejection` to keep Node alive**       | Heap state is undefined; the next request hits corrupted invariants.                                | Log + flush + exit; let the supervisor restart.                                |
| **Using `node:domain` for crash isolation**                  | Deprecated; never replaced because the pattern is unsafe by design.                                 | `AsyncLocalStorage` for context; supervisor for restart.                       |
| **Wrapping with `new Error(e.message)` and dropping `e`**   | Loses stack; loses `cause` chain; loses subclass identity.                                          | `throw new Error("...", { cause: e })`.                                        |
| **`instanceof Error` across realms**                         | Different `Error` constructor per realm; check returns `false` for foreign errors.                  | `Error.isError(e)` (ES2026) or a duck-typed guard on `name` + `message`.       |
| **Catching in a React event handler then re-throwing**      | Throw outside render is invisible to the boundary.                                                  | Set state that throws on next render, or use `useErrorBoundary`'s `showBoundary`. |
| **Boundary without `componentDidCatch`**                    | You get a fallback UI but no logging; no signal in production.                                       | Log in `componentDidCatch` and / or `onCaughtError`.                           |
| **Using `Promise.any` and forgetting `AggregateError`**      | Catching with `e.message` reads `"All promises were rejected"`; the inner errors are on `e.errors`. | `if (e instanceof AggregateError) for (const inner of e.errors) ...`           |

## TC39 trajectory

The language is closing some of these gaps. The state of play at the end of 2026:

| Proposal                                                                                                | Stage | Status                                                                                                                                                       |
| :------------------------------------------------------------------------------------------------------ | :---- | :----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`Error.isError`](https://github.com/tc39/proposal-is-error)                                           | 4     | Finished, in ES2026. Cross-realm error detection.                                                                                                            |
| [`Promise.try`](https://github.com/tc39/proposal-promise-try)                                          | 4     | Finished, in ES2025. Unified sync / async error path for callback wrappers.                                                                                  |
| [Pipeline operator — Hack pipe](https://github.com/tc39/proposal-pipeline-operator)                     | 2     | Topic-token bikeshed (`%` vs `^` vs `#`) ongoing. Use Babel for experimentation; do not ship.                                                                 |
| [Pattern matching `match`](https://github.com/tc39/proposal-pattern-matching)                          | 1     | Stage 1 since 2018; the natural Result consumer if it ever ships.                                                                                            |
| [`throw` expressions](https://github.com/tc39/proposal-throw-expressions)                               | 2     | Not yet supported by TypeScript; Babel has a plugin. Useful for default-parameter validation and arrow shorthand.                                             |
| [`do` expressions](https://github.com/tc39/proposal-do-expressions)                                    | 1     | Block as expression; `try { ... } catch { fallback }` becomes inline.                                                                                         |
| [Try Operator](https://github.com/arthurfiorette/proposal-try-operator)                                | 0     | Successor to the dropped Safe Assignment Operator (`?=`). Returns a Result-shaped object. Looking for a TC39 champion; do not wait for it.                   |

What `throw` expressions would allow:

```js title="future-syntax-ideas.js"
const greet = (name = throw new Error("Required")) => `Hello, ${name}`
const fail = () => throw new Error("Not implemented")
const value = condition ? result : throw new Error("Failed")
```

## Decision framework

```mermaid
%% Diagram: Error handling decision tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    START(["New code path<br/>that can fail"]) --> Q1{"Boundary with<br/>throwing API?<br/>(parse, fetch, library)"}

    Q1 -->|Yes| BND["try / catch at the seam<br/>convert immediately to Result"]
    Q1 -->|No| Q2{"Multiple fallible steps<br/>chained together?"}

    Q2 -->|Yes| Q3{"Type safety + lint<br/>enforcement worth a dep?"}
    Q2 -->|No| Q4{"Single call, no<br/>downstream chaining?"}

    Q3 -->|Yes| RES["Result&lt;T, E&gt; (neverthrow)<br/>+ eslint-plugin-neverthrow"]
    Q3 -->|No| TUPLE["[data, error] helper<br/>(scripts, prototypes)"]

    Q4 -->|Yes| THROW["Let it throw to a<br/>top-level safety net"]
    Q4 -->|No| RES

    BND --> RES
```

*Decision tree for picking try/catch, tuple helper, or Result<T, E> per code path.*

**When to use `try/catch`**: API boundaries (parsing, third-party throwing libs), top-level safety nets (HTTP handler, CLI, worker), and React event handlers / async work that must trigger a boundary fallback.

**When to use Go-style tuples**: scripts, prototypes, or single-call helpers where adding a dependency is more cost than the safety buys.

**When to use `Result<T, E>`**: business logic with multiple fallible steps, data-processing pipelines, anything where "forgot to check" would cause a production incident.

**When to use Effect-TS / fp-ts**: the entire codebase is committed to FP and you want effects, dependency injection, fibers, and observability in one package.

| Scenario                 | Recommendation                              |
| ------------------------ | ------------------------------------------- |
| Most TypeScript projects | `neverthrow` — best ergonomics / safety balance |
| Full FP commitment       | `fp-ts` (legacy) → Effect-TS (new code)     |
| Minimal bundle size      | `ts-results` (~2 KB)                        |
| Rust API familiarity     | `oxide.ts`                                  |

## Practical takeaways

- **Check channel, phase and realm** before reaching for syntax. The bug is usually that you are handling the wrong one.
- **Throw `Error` subclasses with `cause`, never bare values.** `Error.isError` (ES2026) plus `cause` is a complete, cross-realm-safe error story for new code.
- **Wrap once at the boundary, return `Result` everywhere inside.** The boundary is where the engine takes over: HTTP handler, CLI entry, React error boundary, Worker `onmessage`, microtask queue.
- **Treat `AbortError` as an expected outcome.** Cooperative cancellation must not page anyone.
- **Install top-level handlers, and run under a process supervisor.** Browsers: `error` and `unhandledrejection`, reporting to your RUM. Node: log, flush, `process.exit(1)`, and let the supervisor restart.
- **Use React 19's `onCaughtError` / `onUncaughtError`** as the single funnel for client-side reporting; pair with route-level `<ErrorBoundary>` so one route's crash does not blank the whole app.
- **Bump `Error.stackTraceLimit` only while debugging.** Default 10; production should not pay for deeper captures.

## References

### Specifications

- [ECMA-262 (latest editor's draft)](https://tc39.es/ecma262/) — the ES2027 draft
- [ECMA-262 (ES2026)](https://tc39.es/ecma262/2026/) — 17th edition, latest yearly snapshot
- [ECMA-262 §14.15 — `try` Statement](https://tc39.es/ecma262/#sec-try-statement)
- [ECMA-262 §14.14 — `throw` Statement](https://tc39.es/ecma262/#sec-throw-statement)
- [ECMA-262 §20.5 — Error Objects](https://tc39.es/ecma262/#sec-error-objects)
- [HTML Living Standard — Structured serialization](https://html.spec.whatwg.org/multipage/structured-data.html#structuredserializeinternal)

### MDN

- [`Error`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error)
- [`Error.cause`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error/cause)
- [`AggregateError`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/AggregateError)
- [`Promise`](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Promise)
- [`AbortController` / `AbortSignal`](https://developer.mozilla.org/en-US/docs/Web/API/AbortController)
- [`Window` `error` event / `ErrorEvent`](https://developer.mozilla.org/en-US/docs/Web/API/Window/error_event)
- [`Window` `unhandledrejection` / `PromiseRejectionEvent`](https://developer.mozilla.org/en-US/docs/Web/API/Window/unhandledrejection_event)
- [`structuredClone()`](https://developer.mozilla.org/en-US/docs/Web/API/Window/structuredClone)

### Runtime docs

- [Node.js `process` events](https://nodejs.org/api/process.html#process-events)
- [Node.js `--unhandled-rejections=throw`](https://nodejs.org/api/cli.html#--unhandled-rejectionsmode)
- [Node.js `node:domain` deprecation (DEP0032)](https://nodejs.org/api/deprecations.html#DEP0032)
- [Node.js `AsyncLocalStorage`](https://nodejs.org/api/async_context.html#class-asynclocalstorage)
- [V8 — Faster async functions and zero-cost stack traces](https://v8.dev/blog/fast-async)

### TypeScript / React

- [TypeScript — `useUnknownInCatchVariables`](https://www.typescriptlang.org/tsconfig/useUnknownInCatchVariables.html)
- [React 19 release notes — root error options](https://react.dev/blog/2024/12/05/react-19)
- [React Error Boundaries (legacy docs page, still authoritative on the API)](https://legacy.reactjs.org/docs/error-boundaries.html)
- [`react-error-boundary`](https://github.com/bvaughn/react-error-boundary)

### TC39 proposals

- [`Error.isError` (Stage 4)](https://github.com/tc39/proposal-is-error)
- [`Promise.try` (Stage 4)](https://github.com/tc39/proposal-promise-try)
- [Pipeline operator (Stage 2)](https://github.com/tc39/proposal-pipeline-operator)
- [Pattern matching `match`](https://github.com/tc39/proposal-pattern-matching)
- [`throw` expressions (Stage 2)](https://github.com/tc39/proposal-throw-expressions)
- [`do` expressions (Stage 1)](https://github.com/tc39/proposal-do-expressions)
- [Try Operator (Stage 0)](https://github.com/arthurfiorette/proposal-try-operator)

### Libraries

- [neverthrow](https://github.com/supermacro/neverthrow) (v8.2.0)
- [eslint-plugin-neverthrow](https://github.com/mdbetancourt/eslint-plugin-neverthrow)
- [fp-ts](https://gcanti.github.io/fp-ts/) (v2.16.x)
- [Effect-TS](https://effect.website/)
- [ts-results](https://github.com/vultix/ts-results)
- [oxide.ts](https://github.com/traverse1984/oxide.ts)

### Practitioner content

- [Railway Oriented Programming — Scott Wlaschin](https://fsharpforfunandprofit.com/rop/)
- [Error handling in Go](https://go.dev/blog/error-handling-and-go)
- [Working with errors in Go 1.13](https://go.dev/blog/go1.13-errors)

For what "Result monad" means, see [Monads](monads.md).

[^v8-trycatch]: [V8 — Launching Ignition and TurboFan](https://v8.dev/blog/launching-ignition-and-turbofan) — the old Crankshaft optimiser could not optimise `try` / `catch` / `finally`; the pipeline introduced in V8 5.9 (on by default from Node 8.3) replaced it.

[^throw-bench]: See the [Node.js throw-vs-return benchmark thread](https://stackoverflow.com/questions/70677082/nodejs-is-there-still-a-performance-penalty-to-throwing-errors) which decomposes the cost into Error allocation and stack-trace capture; suppressing `Error.captureStackTrace` collapses the gap dramatically.

[^v8-async]: [V8 — Faster async functions and promises](https://v8.dev/blog/fast-async); the "zero-cost" reconstruction works for `await` and `Promise.all`, not for raw `then` chains.
