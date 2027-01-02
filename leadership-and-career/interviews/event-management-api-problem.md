---
title: "Problem Statement: Event Management API (RxJS-like)"
description: "Build a small RxJS-like library of observables, operators and subjects, in steps, with expected output, a reference solution and notes for checking your design."
date: 2022-05-19
lastVerified: 2027-01-02
tags: ["leadership-and-career", interviews]
---

# Problem Statement: Event Management API (RxJS-like)

Design the core of a library that composes asynchronous and event-based code out of observable sequences, in the style of [RxJS](https://rxjs.dev/guide/overview). A complete implementation is not necessary.

## Concepts

| Concept | What it is |
| :--- | :--- |
| **Observable** | A lazy source that can push zero or more values over time |
| **Observer** | The `next`, `error` and `complete` callbacks that receive them |
| **Subscription** | One running execution of an Observable, mainly used to cancel it |
| **Operator** | A pure function that builds a new Observable from another, such as `map` or `filter` |
| **Subject** | An Observable you can push into, which multicasts to every subscriber, like an event emitter |
| **Scheduler** | A policy for *when* work and notifications run |

## The goal

Design primitives that can hold all of the above. Implementing every operator is not required. The base should let anyone add an operator later **without changing the base**.

## Steps

### Step 1: Observable and Subscription

Implement `Observable` and `Subscription`. The Observable must be lazy: nothing runs until someone subscribes.

```javascript
const letters = new Observable((subscriber) => {
  subscriber.next("a")
  subscriber.next("b")
  const timer = setTimeout(() => {
    subscriber.next("c")
    subscriber.complete()
  }, 1000)
  return () => clearTimeout(timer)
})

const observer = {
  next: (x) => console.log("got " + x),
  error: (err) => console.error("failed: " + err),
  complete: () => console.log("done"),
}

console.log("before subscribe")
letters.subscribe(observer)
console.log("after subscribe")

/* Logs:
before subscribe
got a
got b
after subscribe
got c
done
*/
```

### Step 2: operators

```javascript
const shouted = letters.pipe(map((x) => x.toUpperCase()))

console.log("before subscribe")
shouted.subscribe(observer)
console.log("after subscribe")

/* Logs:
before subscribe
got A
got B
after subscribe
got C
done
*/
```

### Step 3: creation helpers

```javascript
const elem = document.getElementById("btn")

fromEvent(elem, "click").subscribe(() => {
  console.log("button clicked")
})
```

Other helpers such as `fromPromise` or `fromTimeout` are welcome.

### Step 4: Subject

```typescript
const subject = new Subject<number>()

subject.next(1) // nobody is listening yet
subject.subscribe({ next: (v) => console.log(`observerA: ${v}`) })
subject.next(2)
subject.subscribe({ next: (v) => console.log(`observerB: ${v}`) })
subject.next(3)
subject.next(4)

// observerA: 2
// observerA: 3
// observerB: 3
// observerA: 4
// observerB: 4
```

### Step 5: BehaviorSubject

A Subject that remembers the latest value and hands it to each new subscriber.

```javascript
const subject = new BehaviorSubject(0) // the initial value

subject.next(1)
subject.subscribe({ next: (v) => console.log(`observerA: ${v}`) })
subject.next(2)
subject.subscribe({ next: (v) => console.log(`observerB: ${v}`) })
subject.next(3)

// observerA: 1
// observerA: 2
// observerB: 2
// observerA: 3
// observerB: 3
```

### Step 6: schedulers

Discuss rather than implement. These are the [schedulers RxJS ships](https://rxjs.dev/guide/scheduler):

| Scheduler | When work runs | Use |
| :--- | :--- | :--- |
| none (`null`) | Immediately and recursively | Small synchronous sequences |
| `queueScheduler` | Same turn, through a queue (a trampoline) | Iteration without deep recursion |
| `asapScheduler` | As a microtask | Make delivery asynchronous, as soon as possible |
| `asyncScheduler` | With timers (`setInterval`) | Anything time based |
| `animationFrameScheduler` | Before the next repaint | Smooth browser animation |

## Reference solution

Covers steps 1 to 5.

```javascript title="observable.js"
class Observable {
  constructor(producer) {
    this.producer = producer
  }

  subscribe(observer = {}) {
    const { next, error, complete } =
      typeof observer === "function" ? { next: observer } : observer
    let closed = false
    let teardown
    const subscription = {
      unsubscribe() {
        if (closed) return
        closed = true
        teardown?.()
      },
    }
    const finish = (notify, arg) => {
      if (closed) return
      closed = true
      notify?.(arg)
      teardown?.()
    }
    const subscriber = {
      next: (value) => {
        if (!closed) next?.(value)
      },
      error: (reason) => finish(error, reason),
      complete: () => finish(complete),
      get closed() {
        return closed
      },
    }

    try {
      teardown = this.producer(subscriber)
    } catch (reason) {
      subscriber.error(reason)
    }
    // The producer may have completed before it returned its cleanup function
    if (closed) teardown?.()
    return subscription
  }

  pipe(...operators) {
    return operators.reduce((source, operator) => operator(source), this)
  }
}

// An operator is a function from one Observable to another
const operator = (onValue) => (source) =>
  new Observable((subscriber) => {
    const subscription = source.subscribe({
      next: (value) => {
        try {
          onValue(value, subscriber)
        } catch (reason) {
          subscriber.error(reason)
        }
      },
      error: subscriber.error,
      complete: subscriber.complete,
    })
    return () => subscription.unsubscribe()
  })

const map = (fn) => operator((value, out) => out.next(fn(value)))
const filter = (keep) => operator((value, out) => keep(value) && out.next(value))
const tap = (fn) => operator((value, out) => (fn(value), out.next(value)))

const fromEvent = (target, type) =>
  new Observable((subscriber) => {
    target.addEventListener(type, subscriber.next)
    return () => target.removeEventListener(type, subscriber.next)
  })

class Subject extends Observable {
  #observers = new Set()

  constructor() {
    super((subscriber) => {
      this.#observers.add(subscriber)
      return () => this.#observers.delete(subscriber)
    })
  }

  next(value) {
    for (const observer of [...this.#observers]) observer.next(value)
  }
  error(reason) {
    for (const observer of [...this.#observers]) observer.error(reason)
  }
  complete() {
    for (const observer of [...this.#observers]) observer.complete()
  }
}

class BehaviorSubject extends Subject {
  constructor(initial) {
    super()
    this.value = initial
  }

  subscribe(observer) {
    const subscription = super.subscribe(observer)
    const push = typeof observer === "function" ? observer : observer?.next
    push?.(this.value)
    return subscription
  }

  next(value) {
    this.value = value
    super.next(value)
  }
}
```

The extensibility requirement comes down to one line: an operator is a function from an Observable to an Observable, and `pipe` just applies them in order. Time-based operators such as `debounce` need only their own timer and a cleanup function.

## Checking your design

### What to watch in step 2

This is the step that matters. Check that the design can support any kind of operator without edits to `Observable`. As a test, work out how you would add:

- `map` and other one-to-one operators
- `filter` (each input gives zero or one output)
- `tap` (side effect, value unchanged)
- `scan` or `reduce` (accumulating)
- `delay`, `debounce`, `throttle` (time based)

Then probe the edges: what happens on `unsubscribe`, on an exception inside an operator, or on `next` after `complete`?

### How far to go

Steps 1 to 5 are a full exercise on their own. Schedulers are better discussed than built.

### Related topics

- The event loop: tasks, microtasks and rendering (see the [event loop snippets](./event-loop-and-promise-snippets.md))
- Event delegation in the browser
- Synthetic events in UI libraries

There is also a move to bring observables into the platform itself: the [WICG Observable proposal](https://github.com/WICG/observable). Chromium ships it from Chrome 135 as [`EventTarget.when()`](https://developer.mozilla.org/en-US/docs/Web/API/EventTarget/when).
