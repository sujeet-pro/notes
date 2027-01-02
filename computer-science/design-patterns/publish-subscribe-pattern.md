---
title: "Publish-Subscribe Pattern in JavaScript"
description: "Implement the Pub/Sub pattern in JavaScript from scratch — covering the three decoupling dimensions, error isolation, async dispatch, topic-based routing, and when the Observer pattern is a better fit."
date: 2023-03-01
lastVerified: 2027-01-02
tags: [javascript, typescript, nodejs, patterns, architecture, programming]
---
# Publish-Subscribe Pattern in JavaScript

Publish/subscribe lets one part of a program announce that something happened without knowing who cares. This note builds an event bus in JavaScript and TypeScript, then covers the parts that bite: subscriber ordering, error isolation, async handlers, wildcards, backpressure, and when pub/sub is the wrong choice.

> [!NOTE]
> This article is the **in-process JavaScript** view of the pattern — building, embedding, and operating an event bus inside a single Node.js or browser runtime. For the **distributed messaging** view (Kafka, RabbitMQ, Redis Streams, delivery semantics, partitioning), see [Queues and Pub/Sub: Decoupling and Backpressure](../../system-design/distributed-systems/queues-pubsub-and-backpressure.md). For the **work-queue** view (concurrency caps, retries, DLQs with `p-queue`, `fastq`, and BullMQ), see [Async Queue Pattern in JavaScript](async-queue-pattern.md).

```mermaid
%% Diagram: Pub Sub Architecture Publishers Emit To A Broker That Dispatches To All Register
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    N1[Publisher 1] -->|emit| PS[Event Bus / Broker]
    N2[Publisher 2] -->|emit| PS
    PS -->|dispatch| S1[Subscriber 1]
    PS -->|dispatch| S2[Subscriber 2]
    PS -->|dispatch| S3[Subscriber N]
```

*Publishers emit events into a broker that fans them out to every registered subscriber. Neither side knows the other.*

## Mental model

Pub/Sub trades explicit control flow for decoupling. Publishers fire events into a broker without knowing who (if anyone) receives them. Subscribers register interest without knowing who produces events. The broker is the single point of coupling.

```mermaid
%% Diagram: Three dimensions of decoupling per Eugster et al. — what pub/sub removes vs what RPC retains
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph RPC["Synchronous RPC -<br/>coupled on all 3 axes"]
        direction TB
        R1[Caller knows<br/>callee identity] --> R2[Both active<br/>at the same instant]
        R2 --> R3[Caller blocks<br/>until reply]
    end

    subgraph PS["Publish / Subscribe -<br/>decoupled on all 3 axes"]
        direction TB
        P1["Space:<br/>publisher unaware<br/>of subscribers"] --> P2["Time:<br/>subscriber may<br/>consume later"]
        P2 --> P3["Synchronization:<br/>publish returns<br/>immediately"]
    end

    RPC -.->|trade-off| PS
    PS -.->|cost| DBG[Implicit control flow:<br/>flow lives in event metadata,<br/>not program text]
```

*Pub/Sub removes coupling on all three Eugster axes; RPC keeps all three. The cost is that control flow now lives in event metadata, not program text.*

**Core Trade-off:** Loose coupling enables independent component evolution and many-to-many communication. The cost is implicit control flow—debugging requires tracing events across the system rather than following function calls.

**Key Implementation Decisions:**

| Decision           | Recommendation                | Why                                                                              |
| ------------------ | ----------------------------- | -------------------------------------------------------------------------------- |
| Subscriber storage | `Map<topic, Map<token, fn>>`  | O(1) add/delete, preserves registration order, each subscription is independent  |
| Error isolation    | try/catch per subscriber      | One failing subscriber must not break others                                     |
| Async publish      | Return `Promise.allSettled()` | Await completion without short-circuiting on errors                              |
| Cleanup            | Return unsubscribe function   | Prevents memory leaks; ties to component lifecycle                               |

**When NOT to Use:**

- Request-response patterns (use direct calls)
- Single known recipient (Observer pattern suffices)
- When you need delivery guarantees (Pub/Sub doesn't guarantee delivery)
- Simple systems unlikely to scale (unnecessary indirection)

## The Three Dimensions of Decoupling

Eugster et al.'s foundational paper ["The Many Faces of Publish/Subscribe"](https://dl.acm.org/doi/10.1145/857076.857078) defines pub/sub as providing "full decoupling of the communicating entities in time, space, and synchronization":

1. **Space Decoupling**: Publishers emit events without knowledge of which subscribers (if any) will receive them. Subscribers register without knowing which publishers produce events. Neither knows the other's identity, location, or count.

2. **Time Decoupling**: Publishers and subscribers need not be active simultaneously. With durable queues or persistent sessions (AMQP, MQTT), a subscriber can receive messages published while it was offline. In-process implementations typically lack this—events are lost if no subscriber exists at publish time.

3. **Synchronization Decoupling**: Publishing is non-blocking. The publisher hands the event to the broker and continues immediately. This contrasts with RPC, of which the paper says "the synchronous nature of RPC introduces a strong time, synchronization (on the consumer side), and also space coupling."

### Subscription Schemes

Eugster et al. classify pub/sub variants by **how subscribers express interest**, not by transport. The three schemes are not mutually exclusive — production systems usually pick one as the primary model and layer the others on top.

| Scheme            | Subscriber declares                                | Routing cost                              | Examples                                                         |
| ----------------- | -------------------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------- |
| **Topic-based**   | A topic / channel name (string)                    | O(1) hash lookup                          | Redis Pub/Sub, Kafka topics, NATS subjects, Node `EventEmitter`  |
| **Content-based** | A predicate over event payload (`price > 100`)     | O(N) match unless an index exists         | RabbitMQ headers exchange, Solace, Siena, Gryphon                |
| **Type-based**    | A class / schema; matches by subtype relationship | O(depth of type hierarchy)                | Eugster et al.'s TPS, Akka Classic `EventStream` (subscribe by class) |

Topic-based is the dominant production model because the broker can route an exact-topic publish in constant time — every other scheme either evaluates a predicate per subscriber (content-based) or walks a type lattice (type-based). The broker only has to compare strings, which is a large part of why the model scales[^eugster-classification].

The implementation in this article is topic-based. Most of what you build in JavaScript — `EventEmitter`, `mitt`, the production class below — is topic-based with optional wildcard matching layered on top. Reach for content-based filtering only when subscribers genuinely need server-side selection (e.g., "trades > \$1M from US exchanges") and the broker supports an index for the predicate; otherwise filter on the consumer.

### Pub/Sub vs Observer Pattern

| Aspect        | Observer                           | Pub/Sub                                          |
| ------------- | ---------------------------------- | ------------------------------------------------ |
| Coupling      | Subject knows observers directly   | Publishers and subscribers unknown to each other |
| Intermediary  | None—Subject IS the dispatcher     | Broker/Event Bus required                        |
| Cardinality   | One-to-many                        | Many-to-many                                     |
| Typical scope | In-process, single component       | Cross-component, potentially distributed         |
| Use case      | UI state binding, reactive streams | Module communication, microservices              |

Observer is appropriate when a single subject owns the state and notifies dependents. Pub/Sub is appropriate when multiple independent components need to communicate without direct references.

## Basic Implementation

A minimal implementation using ES6+ `Set` for O(1) subscriber management:

```ts title="basic-pub-sub.ts"
type Callback<T> = (data: T) => void

export class PubSub<T> {
  #subscribers = new Set<Callback<T>>()

  subscribe(callback: Callback<T>) {
    this.#subscribers.add(callback)
    return () => this.#subscribers.delete(callback)
  }

  publish(data: T) {
    for (const subscriber of this.#subscribers) {
      subscriber(data)
    }
  }
}
```

**Why `Set` over `Array`:**

- **O(1) add/delete** vs O(n) for array splice
- **Automatic deduplication**—same callback added twice is stored once
- **Insertion order guaranteed** per ECMA-262, `Set.prototype.forEach` and `Set` iterators visit values in insertion order

If you need the same callback to fire multiple times per event (rare), use an array instead.

**Usage:**

```ts title="basic-usage.ts"
const events = new PubSub<{ userId: string; action: string }>()

const unsubscribe = events.subscribe((data) => console.log(data.action))

events.publish({ userId: "123", action: "login" })
events.publish({ userId: "123", action: "logout" })

unsubscribe() // Critical: prevents memory leaks
```

### DOM EventTarget Alternative

The browser's `EventTarget` provides native pub/sub via `CustomEvent`:

```ts title="dom-event-target.ts" collapse={1-2, 8-12}
// Publisher
const event = new CustomEvent("user:login", { detail: { userId: "123" } })
document.dispatchEvent(event)

// Subscriber
document.addEventListener("user:login", (e) => {
  console.log((e as CustomEvent<{ userId: string }>).detail.userId)
})
```

**Limitations:**

- **`document` is main-thread only**—in Web Workers or Node.js create your own `new EventTarget()` (`CustomEvent` is a global from Node.js 19)
- **No typed event map**—TypeScript does not link a custom event name to its `detail` type, so listeners need a cast
- **Global namespace**—all events share `document`, risking collisions

Custom implementation adds ~16 lines and gives you typed payloads on every JavaScript runtime.

## Production-Grade Implementation

Production systems require: topic-based routing, error isolation, async support, and proper typing. Key design decisions explained inline:

```ts title="production-pub-sub.ts" collapse={1-8, 72-75}
type Callback<T = unknown> = (data: T) => void | Promise<void>

interface Subscription {
  token: number
  unsubscribe: () => void
}

// Using Map<string, Map<number, Callback>> for:
// - O(1) topic lookup
// - O(1) subscriber add/remove by token
// - Stable iteration order (subscribers called in registration order)
class PubSub {
  private topics = new Map<string, Map<number, Callback>>()
  private nextToken = 0

  subscribe<T>(topic: string, callback: Callback<T>): Subscription {
    const token = this.nextToken++

    if (!this.topics.has(topic)) {
      this.topics.set(topic, new Map())
    }
    this.topics.get(topic)!.set(token, callback as Callback)

    return {
      token,
      unsubscribe: () => {
        const subscribers = this.topics.get(topic)
        if (subscribers) {
          subscribers.delete(token)
          // Clean up empty topics to prevent memory growth
          if (subscribers.size === 0) this.topics.delete(topic)
        }
      },
    }
  }

  // Synchronous publish with error isolation
  // Returns: whether any subscribers existed
  publish<T>(topic: string, data: T): boolean {
    const subscribers = this.topics.get(topic)
    if (!subscribers || subscribers.size === 0) return false

    // Iterate a copy: a callback may subscribe or unsubscribe while we dispatch
    for (const callback of [...subscribers.values()]) {
      // Critical: try/catch per subscriber
      // One failing subscriber must not break others
      try {
        callback(data)
      } catch (error) {
        console.error(`[PubSub] Error in subscriber for "${topic}":`, error)
        // Optional: emit to error topic for centralized handling
        // this.publish('pubsub:error', { topic, error, data })
      }
    }
    return true
  }

  // Async publish: waits for all subscribers, doesn't short-circuit on errors
  async publishAsync<T>(topic: string, data: T): Promise<PromiseSettledResult<void>[]> {
    const subscribers = this.topics.get(topic)
    if (!subscribers || subscribers.size === 0) return []

    // Promise.allSettled (ES2020) ensures all subscribers complete
    // even if some reject—critical for reliable event handling
    const promises = Array.from(subscribers.values()).map(async (callback) => {
      await callback(data)
    })

    return Promise.allSettled(promises)
  }
}

// Singleton for cross-module communication
export const pubsub = new PubSub()
```

**Design Decisions:**

| Choice                                  | Rationale                                                           |
| --------------------------------------- | ------------------------------------------------------------------- |
| `Map<string, Map<number, Callback>>`    | Nested maps give O(1) operations at both topic and subscriber level |
| Numeric tokens                          | Monotonic IDs avoid collision; simpler than UUID                    |
| `Promise.allSettled` over `Promise.all` | Doesn't short-circuit on first rejection—all subscribers complete   |
| Empty topic cleanup                     | Prevents unbounded memory growth from stale topics                  |
| Per-subscriber try/catch                | Isolates failures; one bad subscriber doesn't break others          |

### Memory Leak Prevention

Memory leaks in pub/sub arise when subscribers outlive their intended scope. Common patterns:

1. **Anonymous functions can't be removed** — `removeEventListener` requires the same function reference
2. **Closures capture component state** — subscriber holds references preventing garbage collection
3. **Missing cleanup on unmount** — React components, Angular services, etc.

Node.js warns at 11+ listeners per event: `MaxListenersExceededWarning: Possible EventEmitter memory leak detected`.

**React Pattern (useEffect cleanup):**

```tsx title="react-usage.tsx" collapse={1-4}
import { useEffect, useState } from "react"
import { pubsub } from "./pubsub"

interface StatusEvent {
  userId: string
  isOnline: boolean
}

function UserStatus({ userId }: { userId: string }) {
  const [isOnline, setIsOnline] = useState(false)

  useEffect(() => {
    const { unsubscribe } = pubsub.subscribe<StatusEvent>("user:status", (data) => {
      if (data.userId === userId) setIsOnline(data.isOnline)
    })
    // Critical: cleanup on unmount or userId change
    return unsubscribe
  }, [userId])

  return <span>{isOnline ? "Online" : "Offline"}</span>
}
```

**Key points:**

- Return `unsubscribe` directly from `useEffect` — it's already a cleanup function
- Include `userId` in deps array — re-subscribes when prop changes
- Named function isn't needed since we use the returned `unsubscribe`

## Subscriber Ordering and Error Handling

```mermaid
%% Diagram: Sync vs async publish dispatch in an in-process pub/sub broker
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Pub as Publisher
    participant Bus as Event Bus
    participant A as Sub A<br/>(sync)
    participant B as Sub B<br/>(async)
    participant C as Sub C<br/>(throws)

    Pub->>Bus: publish(topic, data)
    Note over Bus: lookup topic →<br/>ordered Map
    Bus->>A: cb(data)
    A-->>Bus: void
    Bus->>B: cb(data) → Promise
    Bus->>C: cb(data)
    C--xBus: throws
    Note over Bus: per-cb try/catch -<br/>log + continue
    B-->>Bus: resolves later
    Bus-->>Pub: returns true

    Note over Pub,Bus: publishAsync awaits<br/>Promise.allSettled
```

*Synchronous publish iterates the subscriber Map in registration order, isolates throws with try/catch, and continues; async publish awaits Promise.allSettled so all callbacks finish before the publisher resumes.*

### Execution Order Guarantees

**Are subscribers called in registration order?** It depends on the implementation.

Per ECMA-262, `Map` and `Set` iterate in insertion order. Our implementation using `Map<number, Callback>` guarantees subscribers execute in registration order.

Per [Node.js EventEmitter docs](https://nodejs.org/api/events.html): "All listeners attached to it at the time of emitting are called in order."

Per [WHATWG DOM Standard](https://dom.spec.whatwg.org/): EventTarget listeners are called in registration order within each phase.

**Caveat:** Not all libraries guarantee order. If order matters for your use case, either:

1. Use a single subscriber that orchestrates the sequence
2. Verify your library's implementation

### Changing subscriptions during dispatch

A `Map` or `Set` iterator is live. Entries added while you loop are visited, and entries deleted before being reached are skipped. In the basic `PubSub` above, a callback that subscribes a new function gets that function called for the **same** event, and one that keeps adding new ones never returns.

The production version iterates a copy, so the set of receivers is fixed when `publish` starts: a subscriber added during dispatch waits for the next event, and one removed during dispatch still receives the current one. Node's `EventEmitter` [behaves the same way](https://nodejs.org/api/events.html#emitteremiteventname-args). The price is one array allocation per publish.

Re-entrancy is the related trap. A subscriber that publishes to the same topic runs the whole nested dispatch before the outer one continues, so later subscribers see the inner event first. If order matters, queue nested publishes and drain them after the current loop.

### Async Subscriber Pitfalls

Node.js docs warn: "Using async functions with event handlers is problematic, because it can lead to an unhandled rejection in case of a thrown exception."

```ts title="async-pitfall.ts"
// Dangerous: unhandled rejection if async handler throws
pubsub.subscribe("data", async (data) => {
  await saveToDatabase(data) // If this throws, rejection is unhandled
})
```

**Solutions:**

1. **Use `publishAsync` with `Promise.allSettled`** (shown in production implementation)
2. **Wrap async subscribers in try/catch:**

```ts title="safe-async-subscriber.ts"
pubsub.subscribe("data", async (data) => {
  try {
    await saveToDatabase(data)
  } catch (error) {
    // Handle locally or emit to error topic
    pubsub.publish("error", { source: "data", error })
  }
})
```

3. **For Node's built-in `EventEmitter`, enable [`captureRejections`](https://nodejs.org/api/events.html#capture-rejections-of-promises).** Node ≥ 13.4 ships an opt-in mode that auto-installs `.then(undefined, handler)` on the promise an async listener returns and forwards the rejection to the emitter's `'error'` event (or `Symbol.for('nodejs.rejection')` if defined). It is opt-in because changing the default would break existing emitters whose handlers rely on rejections silently bubbling out.

```ts title="capture-rejections.ts"
import { EventEmitter } from "node:events"

const ee = new EventEmitter({ captureRejections: true })

ee.on("data", async () => {
  throw new Error("kaboom") // Now routed to 'error' below, not unhandled
})
ee.on("error", (err) => console.error("[ee]", err))
```

Do **not** use an `async` function for the `'error'` listener itself — Node deliberately leaves that path uncaught to avoid infinite error loops.

## Advanced Capabilities

### Hierarchical Topics and Wildcard Subscriptions

Topic naming convention: `domain.entity.action` (e.g., `user.profile.updated`, `cart.item.added`).

> [!IMPORTANT]
> Wildcard syntax differs across protocols. The example below follows the [AMQP 0-9-1 topic exchange convention](https://www.rabbitmq.com/tutorials/tutorial-five-python) (`.` separator, `*` for one word, `#` for zero or more). [MQTT 5.0 §4.7](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html#_Toc3901241) is different: `/` separator, `+` for a single level, `#` for multi-level (must be the trailing token). [NATS](https://docs.nats.io/nats-concepts/subjects#wildcards) uses `*` for one token and `>` for the rest. Pick one convention per system and document it; do not mix.

| Protocol                     | Separator | Single-level | Multi-level | Multi-level placement |
| ---------------------------- | --------- | ------------ | ----------- | --------------------- |
| AMQP 0-9-1 (RabbitMQ topics) | `.`       | `*`          | `#`         | Anywhere              |
| MQTT 5.0                     | `/`       | `+`          | `#`         | Trailing token only   |
| NATS                         | `.`       | `*`          | `>`         | Trailing token only   |

A minimal AMQP-style matcher in JavaScript:

```ts title="wildcard-matching.ts" collapse={1-3}
// Matches subscription patterns like "user.*.login" or "user.#"
// against published topics like "user.123.login"
function topicMatches(pattern: string, topic: string): boolean {
  const p = pattern.split(".")
  const t = topic.split(".")

  const match = (i: number, j: number): boolean => {
    if (i === p.length) return j === t.length
    // Multi-level: "#" matches zero words, or consumes one and stays
    if (p[i] === "#") return match(i + 1, j) || (j < t.length && match(i, j + 1))
    return j < t.length && (p[i] === "*" || p[i] === t[j]) && match(i + 1, j + 1)
  }

  return match(0, 0)
}
```

### Backpressure Considerations

Standard pub/sub has **no built-in backpressure**. Publishers emit as fast as they can regardless of subscriber capacity. The naïve in-process broker has no upper bound on queue depth, no consumer credit, and no signal back to the publisher when subscribers are slow.

In-process strategies, in increasing order of safety:

- **Debounce / throttle at the publisher** — lossy but bounds publish rate. Use when individual events are fungible (mouse-move, scroll position, dirty-marker).
- **Bounded buffer with drop policy** — wrap the broker in a ring buffer; on overflow drop oldest, drop newest, or drop random. Match the policy to the consumer (`drop-oldest` for telemetry, `drop-newest` for command-like signals you must not reorder).
- **`Promise.allSettled` with a concurrency cap** — gate `publishAsync` behind a semaphore (e.g. `p-limit`) so the publisher actually waits when subscribers stall. This converts implicit unbounded fan-out into explicit cooperative backpressure.
- **Pull-based async iterators** — switch the contract: subscribers `for await` events, the broker only computes the next event on demand. Libraries like [`event-iterator`](https://github.com/rolftimmermans/event-iterator) wrap a callback API in an async iterator with `highWaterMark` and `lowWaterMark` settings, and emit events the source can use to pause and resume itself. It only helps if the source can actually pause. Node's [readable streams in object mode](https://nodejs.org/api/stream.html#buffering) follow the same idea.

When in-process broker usage moves beyond UI events into work that must not be lost, escalate out of pub/sub to a real broker with acknowledgments and durable storage — see the [Async Queue Pattern](async-queue-pattern.md) and the [Queues and Pub/Sub](../../system-design/distributed-systems/queues-pubsub-and-backpressure.md) articles for the operational model.

### Broker vs Brokerless

The classical pub/sub model puts a **broker** in the middle: every publish lands at the broker, which owns subscription state and dispatch. This is what every example in this article assumes, what `EventEmitter` does in-process, and what Kafka, RabbitMQ, NATS, and Redis Pub/Sub do over the network.

A **brokerless** model removes the dispatcher: publishers send directly to known subscribers, often via multicast, gossip, or a distributed routing table. ZeroMQ's `PUB`/`SUB` sockets are the canonical example — there is no central process; the library lets each peer maintain its own subscription table and the publisher writes once per subscriber socket. The trade-off is operational simplicity (no broker to deploy, scale, or operate) for weaker guarantees (no durability, no replay, no central observability) and a heavier client[^zmq-pubsub].

In practice, choose brokerless only when you control all participants, the network is trusted, and persistence is genuinely not needed. Everything else benefits from the broker — even if it is only a single-node Redis or NATS server.

### Broker Comparison: Redis Pub/Sub vs Kafka vs NATS Core

When the in-process broker is no longer enough, pick the **distributed** broker that matches your delivery model. The three most common topic-based defaults differ in exactly the dimensions that bite in production:

| Property                | Redis Pub/Sub                           | Kafka                                  | NATS Core                                |
| ----------------------- | --------------------------------------- | -------------------------------------- | ---------------------------------------- |
| Persistence             | None (fire-and-forget)                  | Durable, replicated commit log         | None in core; JetStream adds durability  |
| Delivery semantics      | At-most-once                            | At-least-once (with offsets / commits) | At-most-once core; at-least-once via JS  |
| Replay / time-travel    | No                                      | Yes (offset seek, retention.ms)        | JetStream only                           |
| Slow-consumer behavior  | Disconnects subscriber above `client-output-buffer-limit pubsub` | Reader lags, log retains data | Disconnects slow client (`max_pending`) |
| Ordering                | Per-channel, best-effort                | Per-partition, strict                  | Per-subject, best-effort                 |
| Routing model           | Topic + glob patterns                   | Topic + partition key                  | Subject + token wildcards (`*`, `>`)     |
| Throughput target       | Low-mid (single-node memory)            | High (sequential disk IO, batches)     | Very high (in-memory, no ack default)    |

Pick **Redis Pub/Sub** for ephemeral notifications inside a system that already runs Redis (cache invalidation, websocket fan-out) and where loss on restart is fine[^redis-pubsub]. Pick **Kafka** when consumers need replay, exactly-once semantics, or independent scaling on a durable log — the [Kafka design docs](https://kafka.apache.org/documentation/#design) build it around a partitioned, replicated log, which is exactly what changes the operational model. Pick **NATS Core** for the lowest-latency fan-out path; add JetStream when you need persistence on top, accepting the extra ops cost[^nats-jetstream].

> [!CAUTION]
> Redis Pub/Sub and NATS Core both **drop** messages for slow consumers — Redis disconnects the subscriber once `client-output-buffer-limit pubsub` is exceeded; NATS disconnects when `max_pending` is hit. If your system cannot tolerate loss, you need Redis Streams, Kafka, NATS JetStream, or an MQTT broker with QoS ≥ 1, not bare pub/sub.

## When NOT to Use Pub/Sub (Antipatterns)

Understanding when to avoid pub/sub is as important as knowing when to use it. The two-question filter:

```mermaid
%% Diagram: Decision tree for selecting Pub/Sub vs Observer vs RPC vs Message Queue
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Q1{Need a response<br/>from the receiver?}
    Q1 -->|Yes| RPC[Use RPC / direct call.<br/>Pub/Sub hides who replies.]
    Q1 -->|No| Q2{One known<br/>recipient?}

    Q2 -->|Yes| OBS[Use Observer or<br/>direct callback.<br/>Broker is overhead.]
    Q2 -->|No - many independent reactors| Q3{Need durable delivery<br/>or cross-process scale?}

    Q3 -->|No - in-process only| PUB[Use in-process Pub/Sub.<br/>Map of topic to subscribers.]
    Q3 -->|Yes - durable, multi-process| Q4{Need work distribution<br/>1 of N consumers?}

    Q4 -->|Yes| MQ[Use a queue:<br/>RabbitMQ, SQS, BullMQ.<br/>Competing consumers.]
    Q4 -->|No - fan-out to all| BRK[Use a distributed broker:<br/>Kafka, Pulsar, NATS,<br/>Redis Streams.]
```

*Need a response? Use a direct call. One known recipient? Use Observer. Only fan-out without a reply belongs in pub/sub, and once it must be durable or cross processes, it moves to a distributed broker.*

### 1. Forcing Commands into Pub/Sub

Per [CodeOpinion](https://codeopinion.com/beware-anti-patterns-in-event-driven-architecture/), commands have a single consumer: "They do not use the publish-subscribe pattern. Trying to force everything into publish-subscribe when that's not the pattern you want will lead you to apply more patterns incorrectly."

**Command vs Event:**

- **Command**: "CreateOrder" — directed to a specific handler, expects execution
- **Event**: "OrderCreated" — notification of something that happened, no expectation of specific handler

### 2. Request-Reply Disguised as Events

If your publisher expects a specific response event back, you've recreated synchronous RPC with extra complexity. Use direct function calls or actual RPC instead.

### 3. CRUD Events Lacking Intent

`CustomerChanged` doesn't indicate _why_ something changed. Consumers must diff the data to infer intent. Prefer intent-revealing events: `CustomerAddressUpdated`, `CustomerDeactivated`.

### 4. Simple Systems

Pub/sub adds indirection. For a small app with straightforward component communication, direct function calls or context/props are simpler and more debuggable.

### 5. When Delivery Guarantees Matter

In-process pub/sub doesn't guarantee delivery. If no subscriber exists when an event fires, it's lost. For critical events, use message queues with persistence (Redis Streams, RabbitMQ, Kafka).

### Debugging Challenges

Martin Fowler in [What do you mean by "Event-Driven"?](https://martinfowler.com/articles/201701-event-driven.html) names this directly: "It can become problematic, however, if there really is a logical flow that runs over various event notifications. The problem is that it can be hard to see such a flow as it's not explicit in any program text."

The implicit control flow that provides loose coupling also makes debugging harder. Distributed tracing and careful logging are essential for production pub/sub systems.

## Real-World Applications

### Frontend: Cross-Component Communication

Pub/sub solves "prop drilling" when unrelated components need to react to the same events.

**E-commerce cart example:**

- `ProductCard` publishes `cart.item.added` on button click
- `CartIcon` subscribes → updates badge count
- `Toast` subscribes → shows confirmation
- `Analytics` subscribes → tracks conversion

Each subscriber is independent. Adding a new reaction requires no changes to `ProductCard`.

### Backend: Event-Driven Microservices

External brokers (Redis Pub/Sub, RabbitMQ, Google Cloud Pub/Sub, Kafka) provide distributed pub/sub; all but Redis Pub/Sub can persist messages.

**User registration flow:**

- `UserService` publishes `user.created`
- `EmailService` → sends welcome email
- `AnalyticsService` → tracks signup metrics
- `OnboardingService` → queues tutorial sequence

Services deploy independently. Adding a new reaction (e.g., CRM sync) requires no changes to `UserService`.

## Build vs Buy Decision

For production, prefer battle-tested libraries unless you need custom semantics.

| Library                                                         | Size   | Wildcards        | TypeScript | API                        | Maintained       |
| --------------------------------------------------------------- | ------ | ---------------- | ---------- | -------------------------- | ---------------- |
| [mitt](https://github.com/developit/mitt)                       | 200B   | `*` (all events) | Yes        | `on()`, `off()`, `emit()`  | Yes (11k+ stars) |
| [nanoevents](https://github.com/ai/nanoevents)                  | ~108B  | No               | Yes        | Returns unbind from `on()` | Yes              |
| [EventEmitter3](https://github.com/primus/eventemitter3)        | 1.5KB  | No               | Yes        | Node.js-compatible         | Yes              |
| [EventEmitter2](https://github.com/EventEmitter2/EventEmitter2) | Larger | Yes (`*`, `**`)  | Yes        | Extended EE API            | Low activity     |

**Recommendations:**

- **Minimal footprint**: mitt or nanoevents (both under 200B)
- **Node.js API compatibility**: EventEmitter3
- **Wildcards needed**: EventEmitter2 (or MQTT/AMQP for distributed)
- **Learning**: Build your own—the 20-line implementation teaches the core

**mitt caveat:** The `*` handler receives all events but is a listener, not a wildcard pattern. Publishing to `*` directly causes double-triggering issues.

## Best Practices Summary

### Implementation Checklist

| Practice                        | Why                                                        |
| ------------------------------- | ---------------------------------------------------------- |
| Return unsubscribe function     | Enables cleanup; prevents memory leaks                     |
| Use `Map/Set` not plain objects | O(1) operations, guaranteed iteration order                |
| try/catch per subscriber        | Isolates failures; one bad handler doesn't break others    |
| `Promise.allSettled` for async  | Waits for all handlers; doesn't short-circuit on rejection |
| Clean up empty topics           | Prevents unbounded memory growth                           |
| Hierarchical topic names        | `domain.entity.action` enables wildcards, organization     |

### Error Handling Strategies

1. **Per-subscriber isolation**: Wrap each callback in try/catch (shown in production implementation)
2. **Error topic**: Emit to `pubsub:error` for centralized handling
3. **Dead-letter queue**: For distributed systems, track repeatedly failing messages
4. **Dev mode exceptions**: Optionally rethrow in development for stack traces

## Further reading

### Specifications and papers

- [The Many Faces of Publish/Subscribe](https://dl.acm.org/doi/10.1145/857076.857078) - Eugster et al., ACM Computing Surveys 2003. Foundational paper defining the three dimensions of decoupling.
- [ECMA-262: Map and Set Objects](https://tc39.es/ecma262/multipage/keyed-collections.html) - Guarantees insertion order for iteration.
- [WHATWG DOM Standard: EventTarget](https://dom.spec.whatwg.org/#interface-eventtarget) - Browser's native pub/sub mechanism.
- [OASIS MQTT 5.0 Specification](https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.html) - Distributed pub/sub protocol.

### Official documentation

- [Node.js Events Documentation](https://nodejs.org/api/events.html) - EventEmitter ordering guarantees, async handler pitfalls.
- [MDN: CustomEvent](https://developer.mozilla.org/en-US/docs/Web/API/CustomEvent) - Browser native event API.

### Libraries

- [mitt](https://github.com/developit/mitt) - 200B functional event emitter.
- [nanoevents](https://github.com/ai/nanoevents) - 108B with TypeScript support.
- [EventEmitter3](https://github.com/primus/eventemitter3) - Node.js-compatible API.
- [EventEmitter2](https://github.com/EventEmitter2/EventEmitter2) - Wildcard support.

### Architecture

- [Enterprise Integration Patterns: Publish-Subscribe Channel](https://www.enterpriseintegrationpatterns.com/patterns/messaging/PublishSubscribeChannel.html) - Hohpe & Woolf, the standard messaging-patterns reference.
- [Martin Fowler — What do you mean by "Event-Driven"?](https://martinfowler.com/articles/201701-event-driven.html) - On event notification, event-carried state transfer, event sourcing, CQRS, and the implicit-flow trade-off.
- [CodeOpinion: Antipatterns in Event-Driven Architecture](https://codeopinion.com/beware-anti-patterns-in-event-driven-architecture/) - Practitioner walkthrough of when not to use pub/sub.

[^eugster-classification]: Eugster, Felber, Guerraoui, Kermarrec — "The Many Faces of Publish/Subscribe", ACM Computing Surveys 35(2), §4 ("The siblings: publish/subscribe variations"). The section describes the three schemes and the expressiveness-versus-overhead trade-off.
[^zmq-pubsub]: ZeroMQ Guide — [Chapter 5: Advanced Pub-Sub Patterns](https://zguide.zeromq.org/docs/chapter5/) describes the brokerless `PUB`/`SUB` model, the slow-subscriber problem, and the lack of persistence.
[^redis-pubsub]: Redis docs — [Pub/Sub](https://redis.io/docs/latest/develop/pubsub/) state that Redis Pub/Sub has at-most-once delivery: if a subscriber cannot handle a message (for example, due to a network disconnect) "the message is forever lost". The slow-consumer behavior is governed by the `client-output-buffer-limit pubsub` directive in [redis.conf](https://raw.githubusercontent.com/redis/redis/unstable/redis.conf).
[^nats-jetstream]: NATS docs — [Core NATS](https://docs.nats.io/nats-concepts/core-nats) covers at-most-once semantics and slow-consumer disconnects; [JetStream](https://docs.nats.io/nats-concepts/jetstream) layers durable streams, replay, and at-least-once on top.
