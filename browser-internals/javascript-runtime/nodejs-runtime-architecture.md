---
title: "Node.js Runtime Architecture: Event Loop, Streams, and APIs"
description: "The runtime boundaries that matter at scale in Node.js: V8's JIT tiers and GC, the event loop and thread pool, stream backpressure, Buffers, native add-on ABI stability, module loading and permissions."
date: 2025-02-06
lastVerified: 2027-01-02
tags: [javascript, runtime, v8, nodejs, "event-loop"]
---
# Node.js Runtime Architecture: Event Loop, Streams, and APIs

"Node is single-threaded" is true enough to be useful and wrong enough to cause outages. Node.js is a host that puts V8, libuv, a C++ binding layer and a set of JavaScript core modules into one process. This note is a map of that process and of the boundaries that matter under load: callback ordering, the thread pool, memory held by buffers and streams, native add-ons, module loading and permissions.

The baseline is Node.js 22 LTS (libuv 1.48 or later, V8 12.4), with notable later changes called out. Since October 2026, Node.js 26 has been the Active LTS line, with 22 and 24 in Maintenance.

## The layers

```mermaid
flowchart TB
    User["Your code"] --> Core["Core modules (JavaScript)"]
    Core --> Bind["C++ bindings"]
    Bind --> V8["V8: execution and GC"]
    Bind --> UV["libuv: event loop and thread pool"]
    Bind --> Deps["llhttp, OpenSSL, c-ares, zlib, ..."]
    Addon["Native add-ons"] --> V8
    Addon --> UV
    UV --> OS["Operating system"]
```

- **V8** executes JavaScript and owns the JavaScript heap.
- **Core modules** such as `node:fs`, `node:http` and `node:stream` are JavaScript, built into the binary.
- **C++ bindings** (`src/` in the Node repository) translate calls into V8, libuv and library calls.
- **libuv** provides the event loop, the thread pool and the OS polling backends (epoll, kqueue, I/O completion ports).
- **Bundled libraries** include [llhttp](https://github.com/nodejs/llhttp) for HTTP/1.1 parsing (the default since Node.js 12, and about 156% faster than the `http_parser` it replaced, by its authors' measure), [OpenSSL](https://www.openssl.org/) for TLS and crypto, [c-ares](https://c-ares.org/) for asynchronous DNS, [zlib](https://github.com/madler/zlib) (with separate Brotli and Zstandard libraries), [ngtcp2](https://github.com/ngtcp2/ngtcp2) and nghttp3 for the experimental QUIC work, and [simdutf](https://github.com/simdutf/simdutf) for fast text validation and transcoding.

libuv's loop is not thread-safe. Anything arriving from another thread (the pool, a worker, an add-on) has to hop back to the loop before it can touch JavaScript objects.

### What one call goes through

`fs.readFile` looks like a single operation. It is several, each a separate trip through the binding layer and the thread pool:

```mermaid
sequenceDiagram
    participant App as Your code
    participant Core as lib/fs.js
    participant C as C++ binding and libuv
    participant Pool as Pool thread

    App->>Core: fs.readFile(path, callback)
    Core->>C: open, fstat
    C->>Pool: uv_fs_open, uv_fs_fstat
    Pool-->>Core: descriptor and size
    loop until the whole file is read
        Core->>C: read one chunk
        C->>Pool: uv_fs_read
        Pool-->>Core: bytes
    end
    Core->>C: close
    Core-->>App: callback(null, buffer)
```

Regular files are read in [512 KiB chunks](https://nodejs.org/api/fs.html#performance-considerations), so a large file does not monopolize a pool thread, but every chunk queues again. When the pool is busy, those waits add up.

A single 20 ms synchronous task in a request handler, such as parsing a large JSON body, delays every other connection in the process by 20 ms, whether there are ten of them or thirty thousand idle keep-alives waiting to speak.

## Event loop and microtasks

Each loop iteration visits six phases: timers, pending callbacks, idle/prepare, poll, check (`setImmediate`) and close callbacks. Between any two callbacks Node empties the `process.nextTick` queue and then the microtask queue.

```mermaid
flowchart LR
    CB["Run one callback"] --> NT["Drain nextTick queue"]
    NT --> MT["Drain microtasks"]
    MT --> Next["Next callback or phase"]
    Next --> CB
```

```js title="order.js"
const { readFile } = require("node:fs")

readFile(__filename, () => {
  setTimeout(() => console.log("timeout"), 0)
  setImmediate(() => console.log("immediate"))
  Promise.resolve().then(() => console.log("promise"))
  process.nextTick(() => console.log("nextTick"))
})
// nextTick, promise, immediate, timeout
```

The two queues drain first, `nextTick` ahead of Promises. The loop is in the poll phase, so the check phase (`setImmediate`) comes before the next timer pass.

Three consequences are worth remembering:

- A callback that keeps re-queuing itself with `process.nextTick` or a resolved Promise stops the loop for good.
- Inside an I/O callback, `setImmediate` always fires before `setTimeout(fn, 0)`. In the main script the order can go either way.
- Since libuv 1.45 (Node.js 20.3.0), timers run after the poll phase, not before it.

Running `nextTick` ahead of Promises is Node's own choice. ECMAScript leaves job scheduling to the host, and browsers have no `nextTick` queue, so code that depends on that priority does not port.

The full ordering rules, including the ES module special case, are in [Node.js Event Loop](nodejs-event-loop.md).

## The thread pool

Some operations have no non-blocking form, so libuv runs them on a pool of threads. The pool is shared by the whole process, including all workers. It has 4 threads by default and at most 1024 (`UV_THREADPOOL_SIZE`), is created on first use, and cannot be resized after that.

| On the thread pool                                                               | Not on the pool                             |
| :------------------------------------------------------------------------------- | :------------------------------------------ |
| Asynchronous `fs` calls                                                          | TCP, UDP and HTTP sockets                   |
| `dns.lookup`, `dns.lookupService`                                                | `dns.resolve*` (c-ares)                     |
| `crypto.pbkdf2`, `scrypt`, `randomBytes`, `randomFill`, `generateKeyPair`        | `fs.watch`                                  |
| Asynchronous `zlib`                                                              | Anything ending in `Sync` (blocks the loop) |

`dns.lookup` and `dns.resolve` are the pair that catches people. `lookup` uses the system resolver (`getaddrinfo`, so `/etc/hosts` applies) and occupies a pool thread. `resolve` speaks the DNS protocol itself and does not. Outbound HTTP uses `lookup` by default, so name resolution and file I/O end up competing.

On a 16-core machine, 64 concurrent `fs.readFile` calls still run four at a time. Raising the size reduces queueing at the price of memory and context switching, so measure before settling on a number. The mechanics, including the cap on DNS lookups, are in [libuv Internals](libuv-event-loop-internals.md#the-thread-pool).

You can watch the queue form:

```js title="pool-waves.js"
const { pbkdf2 } = require("node:crypto")
const start = Date.now()

for (let i = 1; i <= 8; i++) {
  pbkdf2("secret", "salt", 500_000, 64, "sha512", () => {
    console.log(i, `${Date.now() - start} ms`)
  })
}
```

With 4 pool threads and at least as many free cores, the results arrive in two waves of four. Run it again with `UV_THREADPOOL_SIZE=8` in the environment to see them arrive together, provided the machine has eight cores to give. Set the variable when launching the process; assigning it from JavaScript after the pool exists does nothing.

## Threads and processes

There is one JavaScript thread *per V8 isolate*, and a process can hold many isolates. Each `worker_threads` worker has its own isolate, heap, microtask queues and event loop. All of them share the one thread pool.

| Concern        | One isolate + thread pool  | `worker_threads`                                                   | `cluster` (processes)                   |
| :------------- | :------------------------- | :----------------------------------------------------------------- | :-------------------------------------- |
| Good for       | Concurrent I/O             | CPU-bound work in one process                                      | Using several cores with isolation      |
| Memory         | One JavaScript heap        | Separate heaps; share with `SharedArrayBuffer`                     | Nothing shared                          |
| Communication  | Function calls             | Structured clone, transfer, shared memory                          | IPC between processes                   |
| Failure        | One stuck call stops all   | An uncaught error ends that worker; a native crash ends everything | A crash ends one process                |

The [`cluster` documentation](https://nodejs.org/api/cluster.html) advises using `worker_threads` when process isolation is not needed. In containers an orchestrator usually does the horizontal scaling, which leaves `cluster` mostly to bare-metal and single-VM deployments.

Starting a worker means creating a new isolate, so keep workers in a pool ([Piscina](https://github.com/piscinajs/piscina) is a common choice) instead of spawning one per task.

Messages are copied with the structured clone algorithm unless you transfer ownership, and a worker can be given its own heap limits ([worker threads](https://nodejs.org/api/worker_threads.html)):

```js title="main.js"
const { Worker } = require("node:worker_threads")
const path = require("node:path")

function run(input) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "task.js"), {
      workerData: input,
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    })
    worker.once("message", resolve)
    worker.once("error", reject) // includes ERR_WORKER_OUT_OF_MEMORY
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`worker exited with ${code}`))
    })
  })
}
```

```js title="task.js"
const { parentPort, workerData } = require("node:worker_threads")

const result = new Float64Array(workerData.length)
// ... fill it ...
parentPort.postMessage(result, [result.buffer]) // moved, not copied
```

After a transfer the sender's view is empty. For data that both sides must see at once, use a `SharedArrayBuffer` and coordinate with `Atomics`.

## V8 inside Node

### Startup snapshot

Node boots from a [V8 snapshot](https://nodejs.org/api/v8.html#startup-snapshot-api): a pre-initialized heap, built into the binary, that already contains much of the core JavaScript. Start-up skips most of the parsing and initialization of built-ins.

You can do the same for your own code. `node --snapshot-blob snapshot.blob --build-snapshot entry.js` runs `entry.js` and freezes the resulting heap; `node --snapshot-blob snapshot.blob` starts from it:

```js title="entry.js"
const fs = require("node:fs")
const v8 = require("node:v8")

// Done once, at build time
const routes = new Map(
  Object.entries(JSON.parse(fs.readFileSync(`${__dirname}/routes.json`, "utf8"))),
)

// Run on every start from the blob
v8.startupSnapshot.setDeserializeMainFunction(() => {
  console.log(`${routes.size} routes ready`)
})
```

The `v8.startupSnapshot` API also has `addSerializeCallback` and `addDeserializeCallback`, to release and re-acquire resources around the freeze. Open sockets, timers and other in-flight work cannot be serialized, and a process started from your snapshot cannot be snapshotted again.

### JIT tiers

V8 compiles hot functions in stages, trading compile time for code quality:

| Tier      | Role                     | Approximate trigger |
| :-------- | :----------------------- | :------------------ |
| Ignition  | Bytecode interpreter     | First call          |
| Sparkplug | Baseline compiler        | ~8 invocations      |
| Maglev    | Mid-tier optimizer       | ~400 invocations    |
| TurboFan  | Top-tier optimizer       | ~3000 invocations   |

The triggers are internal heuristics that change between releases. When a speculative assumption fails, for instance a function that only saw integers receives a string, the optimized code is thrown away and execution returns to the interpreter. Stable types and object shapes are what keep code fast. See [V8 Engine Architecture](v8-engine-architecture.md).

Maglev in Node 22 has a history: enabled from 22.0 to 22.8, then switched off in [22.9.0](https://nodejs.org/en/blog/release/v22.9.0) after crashes. Official 22.x builds from 22.9.0 are compiled without it, so `--maglev` does not bring it back. Node.js 24 and 26 enable it again.

Short-lived processes, such as serverless functions, often finish before the optimizing tiers pay for themselves. There, start-up cost and the amount of code loaded matter more than peak throughput.

### Garbage collection

V8's collector is generational. New objects go into a small young generation, collected often by a parallel copying *scavenger*; survivors move to the old generation, which is marked concurrently and swept or compacted less often.

- Scavenges are frequent and short. Allocation-heavy code can raise `--max-semi-space-size` to collect less often, trading memory for it.
- Major collections are where long pauses come from, and they grow with the amount of live data.
- `--max-old-space-size` sets the old generation's limit. In a container, keep it below the memory limit: buffers, native memory and thread stacks need room too.
- Measure with `--trace-gc` or a [`PerformanceObserver`](https://nodejs.org/api/perf_hooks.html) for `gc` entries rather than guessing.

## Buffers and streams

### Buffers

`Buffer` is a subclass of `Uint8Array` whose memory lives outside the V8 heap. `Buffer.allocUnsafe` returns **uninitialized** memory, which may contain old data: overwrite all of it before it leaves your process.

Small buffers are sliced from a shared [pool](https://nodejs.org/api/buffer.html):

- `Buffer.poolSize` is 8 KiB on Node.js 22. It was raised to 64 KiB in 26.3.0 and 24.18.0.
- Allocations smaller than half the pool size use it: `allocUnsafe`, `Buffer.from(string)`, `Buffer.from(array)` and `Buffer.concat`.
- `Buffer.allocUnsafeSlow` never does. Use it when a small buffer will live for a long time, so it does not pin a whole pool slab.

Pooling has a consequence that surprises people: a small buffer's `.buffer` is the whole pool.

```js
const small = Buffer.allocUnsafe(16)
small.buffer.byteLength // 8192 on Node.js 22, not 16

new Uint8Array(small.buffer) // wrong: exposes other data in the pool
new Uint8Array(small.buffer, small.byteOffset, small.byteLength) // just yours
```

For the same reason Node marks the pool as untransferable: to move a small buffer to a worker, copy it into its own `ArrayBuffer` first.

Buffer memory shows up in `process.memoryUsage().arrayBuffers`, not `heapUsed`.

### Streams and backpressure

`writable.write()` returns `false` once the internal buffer reaches `highWaterMark`. That is a request to stop until `'drain'` fires. Nothing enforces it: ignore it and Node keeps buffering.

```mermaid
sequenceDiagram
    participant P as Producer
    participant W as Writable
    participant C as Slow consumer

    P->>W: write(chunk)
    W-->>P: true
    P->>W: write(chunk)
    W-->>P: false (buffer full)
    Note over P: stop producing
    W->>C: flush buffered data
    C-->>W: accepted
    W-->>P: 'drain'
    Note over P: resume
```

```js title="write-with-drain.js"
const { once } = require("node:events")

async function writeAll(writable, chunks) {
  for (const chunk of chunks) {
    if (!writable.write(chunk)) await once(writable, "drain")
  }
}
```

Better still, use [`stream.pipeline`](https://nodejs.org/api/stream.html), which handles backpressure, errors and cleanup. Plain `source.pipe(destination)` handles backpressure only: if the source errors, the destination is not closed, and you have to do it yourself.

```js title="gzip.js"
const { createReadStream, createWriteStream } = require("node:fs")
const { pipeline } = require("node:stream/promises")
const { createGzip } = require("node:zlib")

async function compress(input, output) {
  // Rejects if any stage fails, after destroying all of them
  await pipeline(createReadStream(input), createGzip(), createWriteStream(output))
}
```

Piping a large upload keeps memory near the high-water marks; pushing it through a tight `write()` loop can take the process to an out-of-memory crash. A client that reads slowly on purpose can trigger the same thing, so this is a security matter too.

The default `highWaterMark` is 64 KiB for byte streams ([raised from 16 KiB in Node.js 22](https://nodejs.org/api/stream.html#new-streamwritableoptions); still 16 KiB on Windows) and 16 objects in object mode.

### Web Streams

Node also implements the [WHATWG Streams Standard](https://streams.spec.whatwg.org/), [stable since Node.js 21](https://nodejs.org/api/webstreams.html). It is pull-based: a source's controller reports `desiredSize`, the room left below the high-water mark, instead of `write` returning a boolean. `pipeTo` and `pipeThrough` act on it for you, and a `highWaterMark` of `Infinity` turns backpressure off. `Readable.toWeb`, `Readable.fromWeb` and their `Writable` counterparts convert between the two. Libraries shared with browsers are usually simpler with Web Streams at the public boundary.

## Native add-ons and ABI stability

[Node-API](https://nodejs.org/api/n-api.html) (formerly N-API) is the one add-on interface with a stable application binary interface (ABI): an add-on compiled against it runs on later major versions without rebuilding.

| Node-API version | Minimum Node.js          |
| :--------------- | :----------------------- |
| 10               | 22.14.0, 23.6.0          |
| 9                | 18.17.0, 20.3.0          |
| 8                | 12.22.0, 14.17.0, 16.0.0 |

If `NAPI_VERSION` is not defined at compile time it defaults to 8. Node releases that support a version above 8 also support everything from 8 up to it.

An add-on that does slow work has two Node-API tools for staying off the loop:

- `napi_create_async_work` runs an `execute` function on the libuv thread pool, so it competes with `fs` and `crypto` for the same threads, then runs `complete` on the main thread. Only `complete` should touch JavaScript values. Queued work can be cancelled; running work cannot.
- `napi_threadsafe_function` lets threads the add-on created itself call into JavaScript. Calls are queued and run on the main thread. With a bounded queue, a non-blocking call returns `napi_queue_full` instead of growing it, and a blocking call from the JavaScript thread can deadlock.

The stability promise does **not** cover `node.h`, `node_buffer.h`, `uv.h` or `v8.h`. Include any of them and you should expect to build per major version and to chase V8's API changes ([ABI stability guide](https://nodejs.org/en/learn/modules/abi-stability)).

## Modules

### ES modules and CommonJS

The nearest `package.json` `"type"` field decides what a `.js` file is: `"module"` for ESM, `"commonjs"` (the default) for CJS. The `.mjs` and `.cjs` extensions override it. Since Node.js 22.7.0 (and 20.19.0), a `.js` file in a package with no `"type"` is also treated as ESM if it contains ESM syntax.

Since Node.js 22.12.0 (and 20.19.0), [`require()` can load ES modules](https://nodejs.org/api/esm.html) without a flag, which removes the main reason libraries shipped two builds.

```js
const { parse } = require("./parser.mjs")
```

The catch is top-level `await`: a module graph that uses it cannot be loaded synchronously and throws `ERR_REQUIRE_ASYNC_MODULE`. `process.features.require_module` tells you whether the runtime supports the feature, and `--no-require-module` (`--no-experimental-require-module` before 25.4.0) turns it off.

### Customization hooks

Loading goes resolve, load, parse, link, evaluate, and you can [hook the first two](https://nodejs.org/api/module.html#customization-hooks):

- **`module.registerHooks({ resolve, load })`** (Node.js 22.15.0 and 23.5.0 onwards) runs synchronously on the thread doing the loading, and covers `require` as well as `import`.
- **`module.register(specifier, parentURL)`** runs hooks asynchronously on a separate loader thread. It is deprecated (DEP0205: documented in 25.9.0, a runtime warning from 26.0.0).

Hooks form a chain, last registered first. Each calls `nextResolve` or `nextLoad` to delegate, or returns `{ shortCircuit: true }` to stop:

```js title="hooks.mjs"
import { registerHooks } from "node:module"

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "app:config") {
      const url = new URL("./config.prod.mjs", import.meta.url).href
      return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
})
```

Register hooks with `--import ./hooks.mjs` (or `--require` for synchronous ones). A static `import` of the registration file in your entry point is too late: the other static imports are resolved before any of it runs.

## The Permission Model

By default any dependency can read your files, start processes and open sockets. The [Permission Model](https://nodejs.org/api/permissions.html) narrows that. It became stable in Node.js 22.13.0 and 23.5.0, with the flag `--permission` (previously `--experimental-permission`). With it on, access is denied unless allowed:

| Flag                           | Allows                                      |
| :----------------------------- | :------------------------------------------ |
| `--allow-fs-read=<paths>`      | Reading the listed paths (`*` for all)      |
| `--allow-fs-write=<paths>`     | Writing, creating, renaming and deleting    |
| `--allow-child-process`        | `child_process`                             |
| `--allow-worker`               | `worker_threads`                            |
| `--allow-addons`               | Loading native add-ons                      |
| `--allow-wasi`                 | WASI                                        |
| `--allow-net`                  | Network access (restricted from Node.js 25) |

```bash
node --permission --allow-fs-read=/srv/app --allow-fs-write=/srv/app/tmp /srv/app/server.js
```

A denied operation throws `ERR_ACCESS_DENIED`. Code can ask first with `process.permission.has("fs.write", "/srv/app/tmp")`.

The documented [constraints](https://nodejs.org/api/permissions.html#permission-model-constraints) are worth reading before you rely on it:

- The model does not inherit to worker threads, so `--allow-worker` is a broad grant.
- Symbolic links are followed, even out of the allowed paths.
- File descriptors that are already open bypass the checks.
- Flags processed before the model starts, such as `--env-file`, are not subject to it.

Node describes it as a seat belt for trusted code, not a sandbox for malicious code. An allowed native add-on operates entirely outside the model. Treat it as one layer of defence.

## Observability and failure modes

Watch three things: event loop delay and utilization (see [detecting a blocked loop](nodejs-event-loop.md#detecting-a-blocked-loop)), the breakdown from `process.memoryUsage()`, and latency of pool-backed operations.

```js title="vitals.js"
const {
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
} = require("node:perf_hooks")

const delay = monitorEventLoopDelay({ resolution: 20 })
delay.enable()
let previous = performance.eventLoopUtilization()

new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    console.log("gc", entry.detail.kind, entry.duration)
  }
}).observe({ entryTypes: ["gc"] })

setInterval(() => {
  const current = performance.eventLoopUtilization()
  const { utilization } = performance.eventLoopUtilization(current, previous)
  previous = current

  console.log({
    // Nanoseconds, and including the 20 ms resolution: idle reads about 20+
    p99DelayMs: delay.percentile(99) / 1e6,
    utilization,
    ...process.memoryUsage(),
  })
  delay.reset()
}, 10_000).unref()
```

| Field          | What it counts                                             |
| :------------- | :--------------------------------------------------------- |
| `heapUsed`     | JavaScript objects on the V8 heap                          |
| `external`     | Memory of C++ objects bound to JavaScript objects          |
| `arrayBuffers` | `ArrayBuffer`, `SharedArrayBuffer` and `Buffer` memory, included in `external` |
| `rss`          | All memory the process has resident                        |

| Symptom                                   | Likely cause                   | Where to look                                                  |
| :---------------------------------------- | :----------------------------- | :------------------------------------------------------------- |
| Low loop delay, slow file or DNS work     | Thread pool saturation         | Pool size, concurrency limits                                  |
| Loop delay spikes                         | Synchronous CPU work or GC     | `--cpu-prof`, large `JSON.parse`/`stringify`, `--trace-gc`     |
| Loop stops responding altogether          | Unending microtask or nextTick chain, or an infinite loop | Detect from outside the process      |
| `arrayBuffers` grows, `heapUsed` flat     | Binary data piling up          | Ignored backpressure, retained buffers                         |
| `heapUsed` grows                          | JavaScript object leak         | Heap snapshot comparison, `--heapsnapshot-near-heap-limit`     |
| `rss` grows, the above stay flat          | Native memory                  | Add-ons, allocator fragmentation, `/proc/<pid>/smaps` on Linux |

An in-process delay monitor cannot report a loop that never comes back, because its own timer never fires. Liveness checks belong outside the process.

## References

- [Node.js: The event loop](https://nodejs.org/en/learn/asynchronous-work/event-loop-timers-and-nexttick)
- [Node.js: Don't block the event loop](https://nodejs.org/en/learn/asynchronous-work/dont-block-the-event-loop)
- [Node.js: Backpressuring in streams](https://nodejs.org/en/learn/modules/backpressuring-in-streams)
- [Node.js: File system](https://nodejs.org/api/fs.html), [Streams](https://nodejs.org/api/stream.html), [Web Streams](https://nodejs.org/api/webstreams.html), [Buffer](https://nodejs.org/api/buffer.html)
- [Node.js: Worker threads](https://nodejs.org/api/worker_threads.html), [Cluster](https://nodejs.org/api/cluster.html)
- [Node.js: V8 API](https://nodejs.org/api/v8.html), [Performance hooks](https://nodejs.org/api/perf_hooks.html), [`process`](https://nodejs.org/api/process.html)
- [Node.js: Packages](https://nodejs.org/api/packages.html), [ES modules](https://nodejs.org/api/esm.html), [`node:module`](https://nodejs.org/api/module.html)
- [Node.js: Permissions](https://nodejs.org/api/permissions.html)
- [Node.js: Node-API](https://nodejs.org/api/n-api.html)
- [libuv: Design overview](https://docs.libuv.org/en/v1.x/design.html), [Thread pool](https://docs.libuv.org/en/v1.x/threadpool.html)
- [V8: Sparkplug](https://v8.dev/blog/sparkplug), [Maglev](https://v8.dev/blog/maglev), [Orinoco parallel scavenger](https://v8.dev/blog/orinoco-parallel-scavenger)
- [Bert Belder: Everything You Need to Know About Node.js Event Loop (talk)](https://youtu.be/PNa9OMajw9w)
- [Fedor Indutny: llhttp, a new HTTP/1.1 parser (talk)](https://youtu.be/x3k_5Mi66sY)
