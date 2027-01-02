---
title: "Event Loop and Promise Interview Snippets"
description: "Interview snippets on the JavaScript event loop: click listeners and microtasks, and five kinds of infinite loop, with answers."
date: 2022-04-30
lastVerified: 2027-01-02
tags: ["leadership-and-career", "interviews"]
---

# Event Loop and Promise Interview Snippets

Each snippet has a question first and an answer after it. Try answering before reading on.

## Click listeners: user click vs `click()`

Two listeners are attached to one button.

```html
<button id="btn1">Click me</button>
<script>
  const btn1 = document.getElementById("btn1")

  btn1.addEventListener("click", () => {
    Promise.resolve().then(() => console.log("microtask 1"))
    console.log("listener 1")
  })

  btn1.addEventListener("click", () => {
    Promise.resolve().then(() => console.log("microtask 2"))
    console.log("listener 2")
  })
</script>
```

**Question.** Why does the output differ between a real click and `btn1.click()` called from a script?

**Answer.**

| Trigger | Output |
| :--- | :--- |
| User clicks the button | `listener 1`, `microtask 1`, `listener 2`, `microtask 2` |
| `btn1.click()` | `listener 1`, `listener 2`, `microtask 1`, `microtask 2` |

Microtasks run when the JavaScript stack becomes empty. For a user click, the browser calls each listener separately, so the stack empties between them and the first promise callback runs. With `btn1.click()`, your script is still on the stack while both listeners run, so nothing can run until it finishes. Jake Archibald walks through this case in [Tasks, microtasks, queues and schedules](https://jakearchibald.com/2015/tasks-microtasks-queues-and-schedules/).

## Five infinite loops

**Question.** How does each loop below differ? Which would you use for what, if each had to stop at `n = 1_000_000`?

### Iterative loop

```javascript
let n = 1
while (n) {
  console.log(`printing: ${n}`)
  n += 1
}
```

**Answer.** One task that never ends. The main thread is blocked: no rendering, no input, no timers. With a limit of a million it finishes, and the page is frozen until it does. Fine for a script or a worker, not for the UI thread.

### Recursive loop

```javascript
function loop(n) {
  console.log(`printing: ${n}`)
  loop(n + 1)
}

loop(1)
```

**Answer.** Each call adds a stack frame, so it throws `RangeError: Maximum call stack size exceeded` (or your engine's equivalent) long before a million. Tail-call elimination is in the language specification, but most engines do not implement it. Use a loop.

### Task queue loop

```javascript
function loop(n) {
  console.log(`printing: ${n}`)
  setTimeout(loop.bind(null, n + 1), 0)
}

loop(1)
```

**Answer.** Every iteration is a new task, so the browser can render and handle input in between, and the stack never grows. It is slow: after a few levels of nesting, browsers [clamp the delay to at least 4 ms](https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timers), so a million iterations take over an hour. Background tabs throttle timers further.

### Animation frame loop

```javascript
function loop(n) {
  console.log(`printing: ${n}`)
  requestAnimationFrame(loop.bind(null, n + 1))
}

loop(1)
```

**Answer.** One iteration per frame, just before paint. Right for animation, wrong for bulk work: at 60 Hz a million iterations take about four and a half hours, and it pauses in background tabs.

### Microtask loop

```javascript
function loop(n = 0) {
  console.log(`printing: ${n}`)
  Promise.resolve(n + 1).then(loop)
}

loop()
```

**Question.** What is the output? Does it block rendering, and why?

**Answer.** It prints `0`, `1`, `2` and so on, and yes, it blocks rendering. The microtask queue is drained completely before the event loop moves on, including microtasks added while draining. Each iteration queues the next, so the queue is never empty. Unlike recursion it does not overflow the stack; it simply never yields.

## Summary

| Loop | Stack grows | Page can render | Typical use |
| :--- | :--- | :--- | :--- |
| `while` | No | No | Bounded computation, workers |
| Recursion | Yes | No | Shallow tree-shaped problems |
| `setTimeout` | No | Yes | Background work in chunks |
| `requestAnimationFrame` | No | Yes | Animation |
| Promise chain | No | No | Finite async sequences |

The follow-up worth asking: how would you process a million items without freezing the page? Do a batch, then yield with a task, or move the work to a worker. The [co-operative scheduler problem](./cooperative-scheduler-problem.md) builds exactly that.
