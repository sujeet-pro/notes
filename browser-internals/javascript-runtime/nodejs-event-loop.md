---
title: "Node.js Event Loop: Phases, Queues, and Process Exit"
description: "How Node.js orders work: libuv's six phases, the nextTick and microtask queues, setImmediate against timers, what runs on the thread pool, and what keeps a process alive."
date: 2025-02-07
lastVerified: 2027-01-02
tags: [javascript, runtime, v8, nodejs, "event-loop"]
---
# Node.js Event Loop: Phases, Queues, and Process Exit

"Which of these callbacks runs first?" is a fine interview puzzle and a much less fine production incident. This note covers the Node.js view of the event loop: the phase order, where `process.nextTick` and Promises fit, `setImmediate` against timers, what goes to the thread pool, and why a process stays alive or exits.

For the C-level machinery (handles, requests, kernel polling, io_uring) see [libuv Internals](libuv-event-loop-internals.md). For the HTML specification's model see [Browser Event Loop](browser-event-loop.md); for a cross-runtime primer see [JS Event Loop](js-event-loop.md).

Version statements use Node.js 22 LTS as the baseline. Its releases ship libuv 1.48 to 1.51, starting the LTS line at [v22.11.0](https://nodejs.org/en/blog/release/v22.11.0). Since October 2026, Node.js 26 has been the Active LTS line, with 22 and 24 in Maintenance.

## Two schedulers

Picture two schedulers, one inside the other:

- The **outer** one is libuv's phased loop. Each phase has its own queue of callbacks.
- The **inner** one is Node's `process.nextTick` queue plus V8's microtask queue (Promise reactions, `queueMicrotask`).

The loop takes the next callback in the current phase, runs it to completion, empties the `nextTick` queue, empties the microtask queue, and only then takes another callback. The process exits when nothing is left that could produce a callback.

## The phases

```mermaid
flowchart TB
    Start["Start-up: run main script,<br/>then one timer pass"] --> Pending
    Pending["pending callbacks"] --> Idle["idle, prepare"]
    Idle --> Poll["poll"]
    Poll --> Check["check"]
    Check --> Close["close callbacks"]
    Close --> Timers["timers"]
    Timers -->|"still alive"| Pending
```

| Phase             | What runs                                                                                                  |
| :---------------- | :--------------------------------------------------------------------------------------------------------- |
| timers            | Expired `setTimeout` and `setInterval` callbacks                                                           |
| pending callbacks | I/O callbacks deferred from earlier, such as some TCP errors (`ECONNREFUSED` on Unix)                      |
| idle, prepare     | libuv housekeeping. Nothing you can schedule into                                                          |
| poll              | New I/O events and their callbacks. The loop may sleep here                                                |
| check             | `setImmediate` callbacks                                                                                   |
| close callbacks   | `'close'` events for abruptly closed handles, for example `socket.destroy()`                               |

The names and order follow the [Node.js event loop guide](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick). The list is usually drawn starting at timers. It is a cycle, so the only place the starting point matters is the first iteration.

The poll phase decides how long the process sleeps. If there are `setImmediate` callbacks waiting, it does not sleep at all. Otherwise it waits for I/O, but no longer than the time until the next timer is due.

Two more details from the guide are worth knowing:

- **Poll does not drain forever.** It runs ready callbacks until none are left or a system-dependent hard limit is reached, so a flood of I/O cannot hold off the other phases.
- **Not every `'close'` uses the close phase.** An abrupt close such as `socket.destroy()` emits there; otherwise the event is emitted through `process.nextTick`.

### Timers are a minimum, not an appointment

The delay you pass is the earliest a callback may run. Node treats delays below 1 ms, including 0, as 1 ms, and libuv timers have [millisecond resolution](https://docs.libuv.org/en/v1.x/timer.html). A timer that comes due while another callback is running waits for that callback to finish.

`setInterval` is re-armed from just before its callback runs. A 50 ms interval whose callback takes 17 ms still fires about every 50 ms. What it cannot do is catch up: if the loop is blocked past several due times, those runs are lost.

The guide's example shows how I/O pushes a timer back. The timer asks for 100 ms; the read completes after 95 ms and its callback is busy for another 10:

```js title="late-timer.js"
const fs = require("node:fs")
const scheduled = Date.now()

setTimeout(() => console.log(`${Date.now() - scheduled} ms`), 100)

fs.readFile("/path/to/file", () => {
  // suppose the read took 95 ms
  const start = Date.now()
  while (Date.now() - start < 10) {} // 10 ms of synchronous work
})
```

The timer fires at about 105 ms. Nothing interrupts the file callback to honor it.

### The libuv 1.45 timer change

Before libuv 1.45.0, due timers ran at the **top** of every iteration. Since 1.45.0 they run **after the poll and close phases**, with one extra pass before the loop is first entered ([libuv PR #3927](https://github.com/libuv/libuv/pull/3927)). Node.js got this in 20.3.0.

The [Node.js guide](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick) now says so too:

> "Starting with libuv 1.45.0 (Node.js 20), timers are run after the poll phase in each event loop iteration."

It sounds like a footnote. It changes how timers, polled I/O and immediates interleave, which matters for code that yields with `setImmediate` (see [below](#yielding-with-setimmediate-under-load)).

## `process.nextTick` and microtasks

Neither queue is a libuv phase. Node drains both between callbacks, in every phase.

> "Within Node.js, every time the 'next tick queue' is drained, the microtask queue is drained immediately after." ([Node.js process API](https://nodejs.org/docs/latest/api/process.html#when-to-use-queuemicrotask-vs-processnexttick))

So in a callback or a CommonJS (CJS) script, `nextTick` beats Promises:

```js title="cjs.js"
const { nextTick } = require("node:process")
Promise.resolve().then(() => console.log("resolve"))
queueMicrotask(() => console.log("microtask"))
nextTick(() => console.log("nextTick"))
// nextTick
// resolve
// microtask
```

At the top level of an ES module (ESM) it is the other way round. Module evaluation is itself running as a microtask, so the microtask queue finishes first:

```js title="esm.mjs"
import { nextTick } from "node:process"
Promise.resolve().then(() => console.log("resolve"))
queueMicrotask(() => console.log("microtask"))
nextTick(() => console.log("nextTick"))
// resolve
// microtask
// nextTick
```

Since Node.js 22.7.0 (and 20.18.0), `process.nextTick` is documented as [**Stability: 3, Legacy**](https://nodejs.org/docs/latest/api/process.html#processnexttickcallback-args), with `queueMicrotask` recommended instead. It is not going away, and core APIs still use it, but new code has little reason to.

The drain happens between individual callbacks, not only between phases. A Promise queued by one timer runs before the next timer, even when both are due:

```js title="between-timers.js"
setTimeout(() => {
  console.log("timer 1")
  Promise.resolve().then(() => console.log("promise from timer 1"))
})
setTimeout(() => console.log("timer 2"))
// timer 1, promise from timer 1, timer 2
```

The legitimate use of "run this right after the current operation" is letting a caller finish setting up. An event emitted inside a constructor is lost, because no listener is attached yet:

```js title="ready.js"
const { EventEmitter } = require("node:events")

class Connector extends EventEmitter {
  constructor() {
    super()
    queueMicrotask(() => this.emit("ready")) // not this.emit() directly
  }
}

new Connector().on("ready", () => console.log("ready"))
```

### Starvation

Both queues are emptied completely, including entries added while emptying them. A callback that keeps re-scheduling itself this way never lets the loop move on. As the Node.js guide puts it, recursive calls let you ["starve" your I/O](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick). The symptom is rising event loop delay: timers late, health checks timing out, sockets unread.

## `setImmediate` versus `setTimeout`

**Inside an I/O callback the order is fixed.** The loop is in the poll phase, the check phase comes next, and timers come after that:

```js title="deterministic.js"
const fs = require("node:fs")
fs.readFile(__filename, () => {
  setTimeout(() => console.log("timeout"), 0)
  setImmediate(() => console.log("immediate"))
})
// always: immediate, then timeout
```

**In the main script the order is not fixed.** The start-up timer pass happens before the first poll and check. If at least 1 ms has passed since the timer was created, it fires in that pass and wins. If the machine was quicker than that, the immediate wins.

```js title="either-order.js"
setTimeout(() => console.log("timeout"), 0)
setImmediate(() => console.log("immediate"))
// order varies between runs
```

Use `setImmediate` when you mean "after the I/O that is already waiting". If one thing must happen after another, chain them explicitly and stop relying on phase order.

### Yielding with `setImmediate` under load

Breaking up CPU work with `setImmediate` looks harmless and behaves well in light load. Under sustained traffic it may not. A server that does some work, yields with `setImmediate`, and does more for each request can keep the loop busy enough that new connections and health checks queue up.

This was reported against Node.js 20 and later in [nodejs/node #57364](https://github.com/nodejs/node/issues/57364) and analyzed by Platformatic in [The dangers of setImmediate](https://blog.platformatic.dev/the-dangers-of-setimmediate), which ties it to the libuv 1.45 change. For real CPU work, prefer worker threads or explicit load shedding.

## Kernel or thread pool

Network sockets are non-blocking and polled by the kernel (epoll, kqueue, event ports, or I/O completion ports on Windows). Work that has no non-blocking form runs on libuv's thread pool.

```mermaid
flowchart TB
    JS["JavaScript async call"] --> K{"What kind of work?"}
    K -->|"sockets, dns.resolve*"| NB["Non-blocking I/O"]
    K -->|"fs, dns.lookup, crypto, zlib"| TP["libuv thread pool"]
    NB --> Loop["Callback on the event loop thread"]
    TP --> Loop
```

| Uses the pool                                                                 | Does not                          |
| :---------------------------------------------------------------------------- | :-------------------------------- |
| `fs.*` asynchronous calls                                                     | `fs.watch` (kernel notifications) |
| `dns.lookup`, `dns.lookupService` (system resolver)                           | `dns.resolve*` (DNS over the network) |
| Async `crypto` such as `pbkdf2`, `scrypt`, `randomBytes`, `generateKeyPair`   | TCP, UDP and HTTP sockets         |
| Async `zlib`                                                                  | Timers                            |
| Native add-ons calling `uv_queue_work`                                        |                                   |

The pool is **global to the process**, shared by the main thread and all workers. It has 4 threads by default and at most 1024, set by `UV_THREADPOOL_SIZE` before the first task that uses it. A native add-on that touches shared state from a pool thread has to synchronize it: several tasks run at once, and the JavaScript single-thread guarantee does not reach them.

Four is a small number. A thousand concurrent `fs.readFile` calls queue behind it, and so does every `dns.lookup` for your outbound HTTP requests. In the other direction libuv is more careful: name lookups may occupy at most half the threads, so slow DNS alone cannot take all of them. Raising the size helps throughput for work that waits on I/O, at the cost of memory and CPU contention. Sizing is discussed in [libuv Internals](libuv-event-loop-internals.md#the-thread-pool).

The DNS split is documented under [implementation considerations](https://nodejs.org/api/dns.html#implementation-considerations).

## Worker threads

A [worker thread](https://nodejs.org/api/worker_threads.html) is a new OS thread with its **own V8 isolate, heap, microtask queues and libuv loop**, running the same phases.

```mermaid
flowchart TB
    subgraph Process["Node.js process"]
        direction TB
        Main["Main thread<br/>isolate + event loop"]
        Worker["Worker thread<br/>isolate + event loop"]
        Pool[("One libuv thread pool")]
        Main <-->|"MessagePort"| Worker
        Main --> Pool
        Worker --> Pool
    end
```

- **Communication** is by `postMessage`, which copies values with the structured clone algorithm. To avoid the copy, transfer an `ArrayBuffer` (the sender loses it) or share a `SharedArrayBuffer` and coordinate with `Atomics`.
- **A message is an event on the receiving loop.** The port wakes it through a libuv async handle, so a busy receiver handles the message only when its current callback ends. Two workers can be given the two ends of a `MessageChannel` and talk without going through the main thread.
- **The thread pool is still shared.** A worker reading files competes with the main thread for the same slots. Workers move CPU work off the main loop; they do not add I/O capacity.
- **Output goes through the parent.** A worker's `console.log` is forwarded to the main thread, so a blocked main loop holds it up.
- **A running worker keeps the process alive** until you call `worker.unref()`.
- **Each worker has its own loop statistics.** `worker.performance.eventLoopUtilization()` reads them from the parent once the worker is online.

Use workers for CPU-bound work such as parsing, hashing or image processing, and pool them, because starting an isolate is not free. For fanning out network I/O, the single loop is already concurrent.

## What keeps the process alive

The process keeps running while the loop is alive: there are **ref'd active handles** (servers, sockets, timers, watchers), **pending requests**, or handles still closing ([libuv design](https://docs.libuv.org/en/v1.x/design.html#the-i-o-loop)). A script that has none of these exits as soon as its code finishes.

Timers, immediates, sockets, child processes, workers and message ports have `unref()` to remove them from that count, and `ref()` to put them back:

```js title="unref.js"
const timeout = setTimeout(() => console.log("never printed"), 10_000)
timeout.unref()
// nothing else is pending, so the process exits now
```

| `unref()` it                               | Leave it ref'd                              |
| :----------------------------------------- | :------------------------------------------ |
| Heartbeats and periodic metric flushes     | A timeout that must fire before exit        |
| Idle keep-alive connections in a pool      | A request whose response you still need     |
| Watchdogs that must not delay shutdown     | Work the user explicitly asked for          |

`timeout.hasRef()` tells you the current state ([Timers API](https://nodejs.org/api/timers.html#timeoutunref)).

### Ways a process ends

When the loop runs out of work, Node emits `'beforeExit'`. A listener may schedule more asynchronous work, which keeps the process running. `'exit'` follows, and its listeners can only do synchronous work ([process events](https://nodejs.org/api/process.html#event-beforeexit)).

Three cases surprise people:

- **A pending Promise is not a handle.** It does not keep the process alive. A top-level `await` on a Promise that never settles, with nothing else pending, ends the process with [exit code 13](https://nodejs.org/api/process.html#exit-codes).
- **`process.exit()` does not wait.** Pending asynchronous work is abandoned, including writes to `stdout` and `stderr` that are still in flight, and `'beforeExit'` is not emitted. Set `process.exitCode` and let the loop drain instead.
- **An uncaught exception** also skips `'beforeExit'`.

## Detecting a blocked loop

CPU graphs are a poor early warning: one stuck loop on a 16-core box is about 6% CPU. Measure the loop itself with `node:perf_hooks`.

**[`monitorEventLoopDelay`](https://nodejs.org/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions)** records a histogram, in nanoseconds, from a timer that fires every `resolution` ms (default 10). The values include that interval, so subtract it before judging. As a rule of thumb, a p99 that stays above about 100 ms means callbacks are running too long. It does not show thread pool saturation, which leaves the loop free.

Node.js 26.5.0 and 24.19.0 added a `samplePerIteration` option that samples once per loop iteration instead. The two modes produce different numbers, so do not compare them.

**[`performance.eventLoopUtilization`](https://nodejs.org/api/perf_hooks.html#performanceeventlooputilizationutilization1-utilization2)** returns `idle`, `active` and `utilization`, the fraction of time the loop was not waiting in the kernel. It approaches 1 when the loop has no spare capacity. Sustained values above roughly 0.8 are a reasonable cue to move work off the loop, shed load or scale out.

```js title="loop-health.js"
const { monitorEventLoopDelay, performance } = require("node:perf_hooks")

const delay = monitorEventLoopDelay({ resolution: 10 })
delay.enable()
let last = performance.eventLoopUtilization()

setInterval(() => {
  const now = performance.eventLoopUtilization()
  const { utilization } = performance.eventLoopUtilization(now, last)
  last = now
  console.log({ p99ms: delay.percentile(99) / 1e6, utilization })
  delay.reset()
}, 10_000).unref()
```

[`loopbench`](https://github.com/mcollina/loopbench) is a userland alternative that measures delay with its own timer. Fastify's `@fastify/under-pressure` plugin builds on the two core APIs.

## Compared with the browser

| Dimension                 | Browser (HTML)                                           | Node.js (libuv)                               |
| :------------------------ | :------------------------------------------------------- | :-------------------------------------------- |
| Picking the next task     | One task per turn, from a queue the browser chooses      | Callbacks phase by phase, in a fixed order    |
| Microtasks                | Run when the stack empties after a task or callback      | Same                                          |
| Extra priority queue      | None                                                     | `process.nextTick`                            |
| Rendering                 | Part of the loop, aligned to display refresh             | None                                          |
| Idle work                 | `requestIdleCallback`                                    | No equivalent                                 |
| Starvation shows up as    | A frozen page                                            | Stalled I/O and timers                        |

In HTML, ["task queues are sets, not queues"](https://html.spec.whatwg.org/multipage/webappapis.html#event-loop-processing-model): order is guaranteed within a task source, but the browser may, for instance, handle user input ahead of an earlier timer. Node has no such discretion between phases.

## Rules of thumb

- Keep callbacks short. Everything else on the thread is waiting.
- Use `queueMicrotask` over `process.nextTick` in new code, and recurse through neither.
- Rely on `setImmediate` before `setTimeout` only inside an I/O callback.
- Treat the thread pool as a shared, small resource.
- Alarm on loop delay and utilization, not just CPU.

## References

- [Node.js: The event loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick)
- [Node.js: Understanding `process.nextTick`](https://nodejs.org/en/learn/asynchronous-work/understanding-processnexttick)
- [Node.js: process API](https://nodejs.org/docs/latest/api/process.html#processnexttickcallback-args)
- [Node.js: Timers API](https://nodejs.org/api/timers.html)
- [Node.js: Process events and exit codes](https://nodejs.org/api/process.html#process-events)
- [Node.js: DNS implementation considerations](https://nodejs.org/api/dns.html#implementation-considerations)
- [Node.js: Performance measurement APIs](https://nodejs.org/api/perf_hooks.html)
- [Node.js: Worker threads](https://nodejs.org/api/worker_threads.html)
- [libuv: Design overview](https://docs.libuv.org/en/v1.x/design.html)
- [libuv: Thread pool](https://docs.libuv.org/en/v1.x/threadpool.html)
- [libuv PR #3927: change execution order of timers](https://github.com/libuv/libuv/pull/3927)
- [HTML Standard: Event loop processing model](https://html.spec.whatwg.org/multipage/webappapis.html#event-loop-processing-model)
- [nodejs/node #57364](https://github.com/nodejs/node/issues/57364)
- [Platformatic: The dangers of `setImmediate`](https://blog.platformatic.dev/the-dangers-of-setimmediate)
- [Bert Belder: Everything You Need to Know About Node.js Event Loop (talk)](https://youtu.be/PNa9OMajw9w)
- [Sam Roberts: Node's Event Loop From the Inside Out (talk)](https://youtu.be/P9csgxBgaZ8)
- [Tyler Hawkins: A Deep Dive Into the Node.js Event Loop (talk)](https://youtu.be/KKM_4-uQpow)
