---
title: "Browser Event Loop: Tasks, Microtasks, Rendering, and Idle Time"
description: "How the HTML event loop picks tasks, drains microtasks, renders and finds idle time, and how Chromium's Blink scheduler prioritises work on top of it."
date: 2022-03-13
lastVerified: 2027-01-02
tags: [javascript, runtime, v8, "event-loop", browser, rendering, performance, "web-apis"]
---
# Browser Event Loop: Tasks, Microtasks, Rendering, and Idle Time

This note maps the event loop defined by the [HTML Standard](https://html.spec.whatwg.org/multipage/webappapis.html#event-loop-processing-model), for windows and workers: how a task gets picked, when microtasks run, when the page renders, and when idle callbacks get a turn. The angle is latency and frame budget, not an introduction to `async`/`await`.

For the language-level contract underneath it, see [JavaScript Event Loop](js-event-loop.md); for the server side, see [Node.js Event Loop](nodejs-event-loop.md).

## The model in one picture

```mermaid
%% Diagram: Event loop with a parallel rendering-opportunity watcher
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    subgraph EL["Event loop"]
        P["Pick one runnable task"] --> T["Run it to completion"]
        T --> M["Microtask checkpoint"]
        M --> P
    end
    W["Rendering watcher (in parallel)"] -. "queues an update-the-rendering task" .-> P
    M -. "nothing left to run" .-> I["Idle period: requestIdleCallback"]
    I --> P
```

*One task, then all microtasks, then the next task. Rendering arrives as a task of its own, and idle callbacks fill the gaps.*

Three rules explain most surprises:

1. **One task per turn.** The browser chooses which queue to take it from.
2. **Microtasks drain completely** after that task, including the ones they add.
3. **Rendering is a task too.** When the browser has a rendering opportunity, it queues an "update the rendering" task that competes with everything else. The spec has said so since [PR #10007](https://github.com/whatwg/html/pull/10007), merged in January 2024. It is not something that happens after every task.

That change was meant to describe what engines already did, not to alter behaviour. The older model, with rendering as a step after each task, allowed odd cases such as a microtask checkpoint with no current task, and did not explain why long-task reporting could see rendering work.

## One iteration, step by step

```mermaid
%% Diagram: One iteration of the event loop processing model
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    S(["Iteration start"]) --> Q{"Any queue with a runnable task?"}
    Q -- "yes" --> C["Choose a queue (browser's choice)"]
    C --> F["Remove its first runnable task"]
    F --> R["Run the task"]
    R --> MC[["Microtask checkpoint"]]
    MC --> LT["Report long tasks"]
    LT --> ID{"Window loop with nothing runnable?"}
    Q -- "no" --> ID
    ID -- "yes" --> IP["Start an idle period"]
    ID -- "no" --> W{"Worker loop that is closing with empty queues?"}
    IP --> W
    W -- "yes" --> D(["Destroy the event loop"])
    W -- "no" --> S
```

*The processing model, condensed. Rendering does not appear because it is just another task that step "choose a queue" can pick.*

A task is **runnable** if its document is either null or fully active. Tasks belonging to a document that is not fully active (one sitting in the back/forward cache, say) stay queued until it is active again.

## Task sources and task queues

A **task source** is a category of work: user interaction, DOM manipulation, networking, timers, rendering. A **task queue** is where tasks wait. An event loop has one or more queues, each source is tied to one of them, and several sources may share a queue.

Two details matter:

- The spec calls a task queue a **set**, not a queue, because the loop takes the first *runnable* task rather than blindly dequeuing the head.
- Order is guaranteed **within a task source**, not across queues. The spec's own example is a browser that gives the mouse-and-keyboard queue preference three quarters of the time, so the UI stays responsive without starving everything else. Even then, "the processing model still enforces that the user agent would never process events from any one task source out of order."

So a network response can slip in between two input events, but the two input events never swap places. It also means timers have no deadline guarantee: a busy interaction queue can push them back well past their nominal delay.

Timers have a second source of drift. After five levels of nesting, the spec raises any delay below 4 ms to [4 ms](https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timer-initialisation-steps).

> [!NOTE]
> Engines do not all use the same threshold. Chromium follows the spec's level 5; a [proposal to raise it to 15](https://chromestatus.com/feature/5710690097561600) was not pursued. WebKit [waits until level 10](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/page/DOMTimer.cpp) for one-shot timers (5 for repeating ones). So a chain of `setTimeout(fn, 0)` calls runs at different speeds in different browsers.

## Chromium's main-thread scheduler

The spec leaves queue selection to the browser. This is how Chromium fills the gap. Names and policies change often, so treat it as a map and check the [scheduler source](https://source.chromium.org/chromium/chromium/src/+/main:third_party/blink/renderer/platform/scheduler/) for specifics.

Blink code posts work with a [`TaskType`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/public/platform/task_type.h). The frame's scheduler maps that type to a task queue with particular **traits**, which decide what the scheduler is allowed to do with the work.

| Trait         | The scheduler may…                                                  | Example task types                                                    |
| :------------ | :------------------------------------------------------------------ | :-------------------------------------------------------------------- |
| Throttleable  | Wake it up less often, for instance on hidden pages                 | Delayed `kJavascriptTimer…` types, `kIdleTask`                        |
| Deferrable    | Hold it back around user gestures                                   | `kDOMManipulation`, `kJavascriptTimerImmediate`, `kWebSocket`, `kStorage` |
| Pausable      | Stop it while the page is paused (`alert()`, a debugger breakpoint) | `kUserInteraction`, `kPostedMessage`, `kMediaElementEvent`            |
| Unpausable    | Nothing of the above; it runs even on a paused page                 | `kInternalInspector`, `kInternalFrameLifecycleControl`                |

Network loading has its own queues (`kNetworking`, `kInternalLoading`), and background pages can be frozen altogether.

[Priorities](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/scheduler/TaskSchedulingInBlink.md) sit on top of the traits. They are not a fixed ranking; the scheduler recomputes them from page state, visibility and what the user is doing:

- Input has the highest priority.
- Compositor work is raised to high priority while user gestures are observed.
- Everything else starts at normal priority, and tasks of equal priority run in order (with some anti-starvation logic).

Where common work ends up:

| Work                                | Task type and queue behaviour                                                                  |
| :---------------------------------- | :--------------------------------------------------------------------------------------------- |
| `fetch` / XHR responses             | `kNetworking`, on the loading queues                                                           |
| `setTimeout` / `setInterval`        | `kJavascriptTimer…` types; delayed ones can be throttled                                       |
| Keyboard, pointer and scroll input  | Arrives from the compositor on a dedicated input queue (`kInput`) at the highest priority      |
| `postMessage` between windows       | `kPostedMessage`, pausable                                                                     |
| DOM manipulation tasks              | `kDOMManipulation`, deferrable                                                                 |
| `MutationObserver`                  | A microtask, so no task type at all                                                            |
| `requestIdleCallback`               | `kIdleTask`, idle priority                                                                     |

In practice: during a scroll with a burst of timers pending, input runs first and the timers slip. You trade timer accuracy for responsiveness, which is usually the right trade.

## Microtasks and checkpoints

The microtask queue is **not** a task queue. There is one per event loop, its entries never compete for selection, and a checkpoint runs until it is empty.

Things that queue microtasks:

- `queueMicrotask(fn)`, the direct route, with no promise wrapper. Prefer it to `Promise.resolve().then(fn)` when all you need is the side effect.
- Promise reactions (`then`, `catch`, `finally`, `await`), through the [`HostEnqueuePromiseJob`](https://html.spec.whatwg.org/multipage/webappapis.html#hostenqueuepromisejob) hook.
- `MutationObserver` delivery. A burst of DOM changes arrives in one callback.

A checkpoint happens after each task, and also whenever the JavaScript stack empties after a script or callback, including scripts run during HTML parsing. So two listeners for the same user click can have microtasks running between them, while the same listeners triggered by `element.click()` cannot, because your script is still on the stack.

```mermaid
%% Diagram: Perform a microtask checkpoint
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A{"Already in a checkpoint?"} -- "yes" --> Z(["Return"])
    A -- "no" --> B["Set the in-checkpoint flag"]
    B --> C{"Microtask queue empty?"}
    C -- "no" --> D["Run the oldest microtask"]
    D --> C
    C -- "yes" --> E["Notify rejected promises"]
    E --> F["Clean up IndexedDB transactions"]
    F --> G["Release WeakRef targets kept alive"]
    G --> H["Clear the flag"]
    H --> Z
```

*The drain loop with its re-entrancy guard.*

> [!WARNING]
> A microtask that keeps queuing microtasks never ends the checkpoint. Input, timers and rendering all wait. If you cannot prove a promise chain terminates quickly, yield to a task.

## Yielding back to the event loop

Breaking up long work means putting a **task** boundary in it. A microtask boundary does nothing for input or rendering.

| Technique                      | New task? | Notes                                                                 |
| :----------------------------- | :-------- | :-------------------------------------------------------------------- |
| `scheduler.yield()`            | Yes       | The continuation runs ahead of other tasks of the same priority.      |
| `scheduler.postTask()`         | Yes       | Explicit priority: `user-blocking`, `user-visible`, `background`.     |
| `MessageChannel`               | Yes       | Posted-message task source; no timer clamp.                           |
| `setTimeout(fn, 0)`            | Yes       | Goes to the back of the line and is subject to the 4 ms nested clamp. |
| `queueMicrotask()` / `.then()` | **No**    | Runs before anything else gets a turn.                                |

[`scheduler.yield()`](https://developer.chrome.com/blog/use-scheduler-yield) is the purpose-built option. It is available in Chrome 129+ and Firefox 142+, but not in Safari, so keep a fallback:

```ts title="yield-to-main.ts"
async function yieldToMain(): Promise<void> {
  if (typeof globalThis.scheduler?.yield === "function") {
    return globalThis.scheduler.yield();
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}
```

`MessageChannel` is the classic way to dodge the timer clamp: posting on one port queues a `message` task on the [other](https://html.spec.whatwg.org/multipage/web-messaging.html#message-ports). `window.postMessage` to your own origin also yields without a clamp, but every `message` listener on the window sees it.

```ts title="message-channel-yield.ts"
const channel = new MessageChannel();
const pending: Array<() => void> = [];
channel.port1.onmessage = () => pending.shift()?.();

export function yieldViaPort(): Promise<void> {
  return new Promise((resolve) => {
    pending.push(resolve);
    channel.port2.postMessage(null);
  });
}
```

## Rendering: the update-the-rendering task

Running beside the loop, the browser watches for **rendering opportunities**. It decides when those happen; the spec's example is that a browser aiming for 60 Hz gets at most one every 16.7 ms, may drop to 30 per second for a page that cannot keep up, and to 4 per second or fewer for a page that is not visible. Each opportunity queues one task that walks through a fixed list of steps:

```mermaid
%% Diagram: Steps of the update-the-rendering task
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A["Collect fully active documents,<br/>parents before their frames"] --> B["Drop render-blocked, hidden or suppressed ones,<br/>and those with nothing to draw and no rAF callbacks"]
    B --> C["Reveal, autofocus"]
    C --> D["Resize and scroll steps"]
    D --> E["Media queries, animations and their events"]
    E --> F["Fullscreen, canvas context lost or restored"]
    F --> G["requestAnimationFrame callbacks"]
    G --> H["Style, layout and ResizeObserver loop"]
    H --> I["Focus fixup, view transition operations"]
    I --> J["IntersectionObserver"]
    J --> K["Record paint timing, update the rendering"]
    K --> L["Process top layer removals"]
```

*Order matters: resize and scroll events fire before `requestAnimationFrame` callbacks, which run before style and layout. `ResizeObserver` follows layout, and `IntersectionObserver` follows that.*

Because rendering is a task, input tasks can run ahead of it, and not every turn of the loop renders anything.

### requestAnimationFrame details

- The browser takes a snapshot of the callback list before running it. A callback that calls `requestAnimationFrame()` again is scheduled for the **next** rendering update.
- A 25 ms task at 60 Hz misses a frame and delays the next batch of callbacks with it.
- The timestamp argument is not identical everywhere. As [whatwg/html#9824](https://github.com/whatwg/html/issues/9824) describes, Gecko and Chromium derived it from vsync while WebKit used the start of the rendering step.
- Ordering has differed too: Safari and legacy Edge [historically ran callbacks before the following render](https://github.com/whatwg/html/issues/2569) instead of the next one, costing a frame.
- Hidden documents get few or no rendering opportunities, so animation loops pause or crawl.

## Idle periods and requestIdleCallback

When a window's loop has nothing runnable, it starts an idle period and computes a deadline: the earliest of

- 50 ms from the start of the idle period,
- the next timer that is due,
- the next expected render, if one is pending.

The 50 ms cap comes from responsiveness: a response within 100 ms feels instant, so even if input arrives just as an idle callback starts, [half the budget is left](https://www.w3.org/TR/requestidlecallback/) to handle it.

[`requestIdleCallback`](https://www.w3.org/TR/requestidlecallback/) callbacks then run in order until the deadline. The rules worth knowing:

- Only callbacks posted **before** the idle period started are eligible. Re-posting from inside a callback waits for the next one, so a callback cannot monopolise idle time.
- `timeRemaining()` is the milliseconds left, never negative. It is a hint, and the browser can end the period early.
- Idle periods may never come under load. With `{ timeout }`, an expired callback is queued as an ordinary task, and then sees `didTimeout === true` and `timeRemaining() === 0`.

A reasonable pattern for a 50 ms analytics batch: work in chunks of a few milliseconds, re-post when `timeRemaining()` gets low, and set a timeout of a couple of seconds so the data eventually goes out.

**Support:** Chrome, Edge and Firefox ship it. Safari [does not enable it by default](https://caniuse.com/requestidlecallback), so fall back to `setTimeout`.

## Worker event loops

Workers use the same task and microtask rules, with two differences. A dedicated worker may also run animation frame callbacks and render (for `OffscreenCanvas`). And a worker loop is destroyed once its closing flag is set and no tasks remain.

Post your final results before calling `close()`. Anything queued during shutdown may never run.

## Practical takeaways

- **Break long tasks with task boundaries,** not promise chains. Prefer `scheduler.yield()` where it exists.
- **Do not rely on timer precision.** Queue priorities and the nesting clamp both move your deadline.
- **Use `requestAnimationFrame` for visual writes** and `requestIdleCallback` for work that can wait, with a timeout if it must happen.
- **Test in more than one engine.** Timer clamping, frame timing, scheduling APIs and idle callbacks all differ, and a perf test is a nicer way to find out than a bug report.

## References

Specifications:

- [HTML: event loop processing model](https://html.spec.whatwg.org/multipage/webappapis.html#event-loop-processing-model), [task queues](https://html.spec.whatwg.org/multipage/webappapis.html#task-queues) and [microtask queuing](https://html.spec.whatwg.org/multipage/webappapis.html#microtask-queuing)
- [HTML: animation frames](https://html.spec.whatwg.org/multipage/imagebitmap-and-animations.html#animation-frames)
- [HTML: timer initialisation steps](https://html.spec.whatwg.org/multipage/timers-and-user-prompts.html#timer-initialisation-steps)
- [W3C requestIdleCallback](https://www.w3.org/TR/requestidlecallback/)
- [WICG Prioritized Task Scheduling](https://wicg.github.io/scheduling-apis/)

Spec history:

- [whatwg/html#2569: rAF timing differences](https://github.com/whatwg/html/issues/2569)
- [whatwg/html#9824: update-the-rendering mismatches with implementations](https://github.com/whatwg/html/issues/9824)
- [whatwg/html PR #10007: rendering becomes a task](https://github.com/whatwg/html/pull/10007)

Chromium:

- [Task Scheduling in Blink](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/platform/scheduler/TaskSchedulingInBlink.md)
- [Threading and Tasks in Chrome](https://chromium.googlesource.com/chromium/src/+/main/docs/threading_and_tasks.md)

Further reading and watching:

- [MDN: Using microtasks](https://developer.mozilla.org/en-US/docs/Web/API/HTML_DOM_API/Microtask_guide)
- [MDN: `Scheduler.yield()`](https://developer.mozilla.org/en-US/docs/Web/API/Scheduler/yield)
- [Jake Archibald: Tasks, microtasks, queues and schedules](https://jakearchibald.com/2015/tasks-microtasks-queues-and-schedules/)
- [Jake Archibald on the event loop (JSConf talk)](https://youtu.be/cCOL7MC4Pl0)
- [Philip Roberts: What the heck is the event loop anyway? (JSConf EU)](https://youtu.be/8aGhZQkoFbQ)
