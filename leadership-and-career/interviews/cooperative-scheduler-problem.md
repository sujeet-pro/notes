---
title: "Problem Statement: Co-operative Scheduler"
description: "Build a co-operative scheduler that runs resumable tasks by priority without blocking rendering or input, with a reference solution."
date: 2022-04-09
lastVerified: 2027-01-02
tags: ["leadership-and-career", interviews]
---

# Problem Statement: Co-operative Scheduler

**Difficulty:** medium

## The problem

Implement a co-operative scheduler and the kind of task it can run.

- A **co-operative task** either finishes or pauses within the time it is given. When it pauses it can report its current state, and it can later resume from that point.
- The **scheduler** accepts tasks and runs them by priority whenever the JavaScript engine is free. It must not hurt the frame rate or delay user interactions.

## The idea behind it

JavaScript runs your code on one thread and cannot interrupt a function halfway. The [long task](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceLongTaskTiming) that blocks a click blocks it until it returns. So the task has to volunteer: do a small piece, reach a safe point, hand control back.

Generators fit this exactly. `yield` is the safe point, the generator object keeps all local state, and `next()` resumes.

```mermaid
flowchart TD
  S[schedule task] --> Q[(Priority queues)]
  Q --> H[Wait for a new macrotask]
  H --> P[Pick the next task]
  P --> N[Run it to its next yield]
  N --> D{Done?}
  D -->|Yes| R[Resolve its promise]
  D -->|No| T{Slice used up?}
  R --> T
  T -->|No| P
  T -->|Yes| H
```

## Choosing how to hand control back

| Mechanism | Behaviour | Verdict |
| :--- | :--- | :--- |
| `Promise.then` / `queueMicrotask` | Microtasks run before the browser can render or handle input | Does not yield at all |
| `setTimeout(fn, 0)` | Nested timers are [clamped to 4 ms](https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timers) | Wastes time |
| `requestAnimationFrame` | Runs before paint, pauses in background tabs | For visual updates, not general work |
| [`requestIdleCallback`](https://developer.mozilla.org/en-US/docs/Web/API/Window/requestIdleCallback) | Runs when the browser is idle | Good for low priority, may wait a long time on a busy page |
| `MessageChannel` | A fresh macrotask with no clamp | What this solution uses |

## Reference solution

Tasks are generators. The scheduler works in slices of about 5 ms, checks the clock after every step, and posts itself a message to continue. Each job also has a maximum wait, so a steady stream of high-priority work cannot starve the rest.

```javascript title="scheduler.js"
const PRIORITY = { high: 0, normal: 1, low: 2 }

// How long a task may wait before it jumps the priority order.
const MAX_WAIT_MS = { high: 100, normal: 1000, low: 5000 }

class Scheduler {
  #queues = [[], [], []]
  #channel = new MessageChannel()
  #scheduled = false
  #sliceMs

  constructor({ sliceMs = 5 } = {}) {
    this.#sliceMs = sliceMs
    this.#channel.port1.onmessage = () => this.#run()
  }

  schedule(task, { priority = "normal", onProgress } = {}) {
    return new Promise((resolve, reject) => {
      const deadline = performance.now() + MAX_WAIT_MS[priority]
      this.#queues[PRIORITY[priority]].push({ task, deadline, onProgress, resolve, reject })
      this.#request()
    })
  }

  #request() {
    if (this.#scheduled) return
    this.#scheduled = true
    this.#channel.port2.postMessage(null)
  }

  #nextQueue(now) {
    const overdue = this.#queues.find((q) => q.length && q[0].deadline <= now)
    return overdue ?? this.#queues.find((q) => q.length)
  }

  #run() {
    this.#scheduled = false
    const sliceEnd = performance.now() + this.#sliceMs
    const shouldYield = () => performance.now() >= sliceEnd

    let queue
    while (!shouldYield() && (queue = this.#nextQueue(performance.now()))) {
      const job = queue[0]
      try {
        const { done, value } = job.task.next()
        if (done) {
          queue.shift()
          job.resolve(value)
        } else {
          job.onProgress?.(value)
        }
      } catch (error) {
        queue.shift()
        job.reject(error)
      }
    }

    if (this.#queues.some((q) => q.length)) this.#request()
  }

  close() {
    this.#channel.port1.close()
  }
}
```

Using it:

```javascript
function* indexDocuments(docs) {
  let indexed = 0
  for (const doc of docs) {
    index(doc)
    yield ++indexed // safe point, and the progress so far
  }
  return indexed
}

const scheduler = new Scheduler()

scheduler.schedule(indexDocuments(docs), {
  priority: "low",
  onProgress: (count) => updateBadge(count),
})
scheduler.schedule(highlightMatches(query), { priority: "high" })
```

## What to discuss

- **Granularity.** The slice is only checked at a `yield`. A task that does 200 ms of work between two yields blocks for 200 ms, and no scheduler can stop it. Moving such work to a Web Worker is the real fix.
- **Cost of checking.** Yielding after every tiny item is cheap compared with a macrotask hop, because the scheduler only leaves when the slice is used up.
- **Cancellation.** Accept an `AbortSignal` and drop aborted jobs before resuming them.
- **Reacting to input.** Chromium's [`navigator.scheduling.isInputPending()`](https://developer.mozilla.org/en-US/docs/Web/API/Scheduling/isInputPending) lets a loop yield only when someone is waiting.
- **Native help.** [`scheduler.postTask()`](https://developer.mozilla.org/en-US/docs/Web/API/Scheduler/postTask) provides prioritised tasks, and [`scheduler.yield()`](https://developer.mozilla.org/en-US/docs/Web/API/Scheduler/yield) (Chrome 129 and later) lets an `async` function pause and resume ahead of other queued tasks. Neither is available in every browser, so keep a fallback.
- **Server side.** In Node.js, use `setImmediate` to hand control back: a busy `MessageChannel` loop there can starve timers.
