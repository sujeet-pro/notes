---
title: Frontend Interview Concepts
description: "Topics a web developer should be able to discuss in an interview, how much coverage and depth to expect at each level, and questions that separate knowing from understanding."
date: 2022-05-27
lastVerified: 2027-01-02
tags: ["leadership-and-career", interviews]
---

# Frontend Interview Concepts

Every web developer should be aware of these topics. The only acceptable difference between levels is how deep their knowledge of each one goes. The very basics of web development are not covered.

## Expectations by level

Two measures: **coverage**, how many of the topics someone knows, and **depth**, how well they know each. Both are rough percentages.

| Level (years of experience) | Coverage | Depth |
| :--- | :--- | :--- |
| Junior Engineer (1+) | 30–50 | 30–50 |
| Senior Engineer (3+) | 50–70 | 40–60 |
| Lead Engineer (6+) | 70–90 | 50–70 |
| Principal Engineer (8+) | 90–100 | 60–80 |

Depth is easiest to judge by pushing on one topic:

1. **Knows the term.** "Closures capture variables."
2. **Can use it.** Writes a debounce with one.
3. **Can explain the mechanism.** Why the variable outlives the function call.
4. **Knows the consequences.** Where it leaks memory, and how to find that in a heap snapshot.

## Browser

- How the browser works
- [Critical rendering path](https://developer.mozilla.org/en-US/docs/Web/Performance/Guides/Critical_rendering_path)
- Render queues

*Ask:* what happens between changing an element's class and seeing the new pixels?

## JavaScript language

- Closures
- Generators
- Promises
- `async` and `await`, and how they are implemented
- Events: custom events and event listeners

*Ask:* rewrite an `async` function using only a generator and promises.

## JavaScript execution and runtime

- [Event loop and concurrency model](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Execution_model)
- How V8 works internally
- Cooperative scheduling with [`requestIdleCallback`](https://developer.mozilla.org/en-US/docs/Web/API/Window/requestIdleCallback)
- Task queue, microtask queue and idle callbacks

*Ask:* why does an endless promise chain freeze the page when an endless `setTimeout` chain does not?

## Networking

- TCP/IP
- Sockets
- HTTP/1.0, HTTP/1.1 and HTTP/2
- TLS and HTTPS

*Ask:* what does HTTP/2 multiplexing fix, and what can still block?

## Web performance

- Measurement
- Improvements
- Estimating network speed at run time
- Capturing memory and CPU usage at run time

*Ask:* the page is slow for some users. What do you measure first?

## Web security

- Types of security risk and their mitigation
- Recent breaches: why they happened and how they could have been prevented

*Ask:* how does a content security policy limit the damage of a cross-site scripting bug?

## Programming

- Functional programming
- Design patterns

## HTML and browser APIs

- IndexedDB, `localStorage`, `sessionStorage`
- Cache management
- Geolocation
- Web, service and shared workers
- DOM APIs
- Shadow DOM
- Semantic elements

*Ask:* where would you keep data that must survive a reload and work offline, and why?

## CSS

- Grid and Flexbox
- Box sizing
- `position` and `display`
- Animations and transitions
- Image filters and positioning
- Scoped styles

*Ask:* which properties can you animate without triggering layout?

## React

- The diffing algorithm
- Reconciliation and Fiber
- How concurrent features are implemented
- How hooks are implemented, and why they can't go inside conditionals

*Ask:* what does a `key` actually do?

## Implement it yourself

Polyfill, or build an API that simulates:

- Generators
- Promises
- `async`/`await`
- An RxJS-style event streaming system (see the [event management problem](./event-management-api-problem.md))
- A finite state machine
- A tracking or analytics library that is configurable and extensible
- Common built-in methods. Did the candidate handle enumerability, so the polyfill does not show up in `for...in`?
