---
title: "Real-Time Sync Client"
description: "Client-side architecture for real-time sync covering WebSocket, SSE, and long polling transports, connection resilience with exponential backoff, conflict resolution via OT and CRDTs, and state reconciliation patterns drawn from Figma, Notion, and Linear."
date: 2026-09-10
lastVerified: 2027-01-02
tags: [frontend, "system-design", architecture]
---
# Real-Time Sync Client

Client-side architecture for real-time data synchronization: transport protocols, connection management, conflict resolution, and state reconciliation patterns used by Figma, Notion, Discord, and Linear.

```mermaid
%% Diagram: Real-time sync client — architecture overview
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Client["Client Application"]
        UI["UI Layer"]
        OptStore["Optimistic State"]
        SyncEngine["Sync Engine"]
        LocalDB["Local Storage<br/>(IndexedDB)"]
        ConnMgr["Connection Manager"]
    end

    subgraph Transport["Transport Layer"]
        WS["WebSocket"]
        SSE["SSE"]
        HTTP["HTTP Polling"]
    end

    subgraph Server["Server"]
        Gateway["Gateway"]
        Auth["Authoritative State"]
    end

    UI -->|"user action"| OptStore
    OptStore -->|"immediate feedback"| UI
    OptStore -->|"mutation"| SyncEngine
    SyncEngine <-->|"persist"| LocalDB
    SyncEngine <-->|"send/receive"| ConnMgr
    ConnMgr <-->|"bidirectional"| WS
    ConnMgr <-->|"server→client"| SSE
    ConnMgr <-->|"request/response"| HTTP
    WS & SSE & HTTP <--> Gateway
    Gateway <--> Auth
    Auth -->|"state update"| Gateway
```

*Layered client architecture: optimistic state for instant feedback, sync engine for persistence and ordering, transport-agnostic connection manager talking to the authoritative server.*
## Abstract

Real-time sync is bidirectional state convergence between client and server under network uncertainty. The core tension: users expect instant feedback, but the server is the source of truth.

**Mental model:**

1. **Optimistic local state** — Apply mutations immediately; rollback on server rejection
2. **Transport selection** — WebSocket for bidirectional low-latency; SSE for server-push simplicity; polling as fallback
3. **Connection resilience** — Exponential backoff with jitter; heartbeats detect stale connections; reconnect without data loss
4. **Conflict resolution** — Last-write-wins at property level (Figma), Operational Transform for text (Google Docs), CRDTs for offline-first (Notion offline pages)
5. **State reconciliation** — Server acknowledgments; re-apply pending local mutations on top of authoritative state
6. **Presence** — Ephemeral metadata (cursors, typing indicators) via heartbeat or CRDT broadcast

The approach depends on data shape, offline requirements, and acceptable consistency latency.

## The Challenge

### Why Real-Time Sync Is Hard

Real-time sync violates the request-response model that HTTP assumes. Three constraints create tension:

1. **Latency vs. Consistency** — Users expect instant feedback, but network round-trips are unavoidable
2. **Offline vs. Conflicts** — Offline edits require local storage, which creates divergent state that must merge
3. **Scale vs. Complexity** — Millions of connections require infrastructure that single-server models cannot provide

### Browser Constraints

| Resource                              | Limit                                                  | Impact                                                                                                  |
| ------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| WebSocket connections per profile     | 256 in Chrome (255 per host), 200 in Firefox           | Shared across all tabs and origins; the HTTP/1.1 6/origin cap does **not** apply to WebSocket sockets   |
| SSE connections per origin (HTTP/1.1) | 6                                                      | Shared across all tabs; HTTP/2 multiplexes streams over a single TCP connection so the cap effectively disappears |
| Main thread budget                    | 16 ms/frame                                            | Long sync operations cause UI jank                                                                       |
| IndexedDB quota                       | Up to ~60% of disk per origin (Chrome), ~10% capped at 10 GiB (Firefox best-effort) | Large local caches can hit `QuotaExceededError`                                                          |

The 6-per-origin connection cap that frustrates HTTP/1.1 polling does not apply to WebSocket — Chromium counts WebSocket sockets against a separate global pool ([source](https://chromium.googlesource.com/chromium/src/+/refs/heads/main/net/socket/client_socket_pool_manager.cc)). Multiple tabs sharing the same origin are still capped, just much higher than naive readings of the WebSocket / `EventSource` specs imply.

> [!NOTE]
> WebSockets historically blocked the back/forward cache (bfcache). Since Chrome 149 (2026), Chromium [closes active WebSockets when a page enters bfcache](https://chromestatus.com/feature/5068439115923456) instead of refusing to cache the page. Best practice is still to close connections explicitly on `pagehide` (`event.persisted === true`) and reopen on `pageshow`, so other tabs do not accumulate idle sockets and so reconnection logic owns the lifecycle.

### Device and Network Profiles

| Scenario        | Latency   | Constraints                                       |
| --------------- | --------- | ------------------------------------------------- |
| Desktop + fiber | 10–50ms   | Full WebSocket, generous caching                  |
| Mobile + LTE    | 50–200ms  | Battery drain from radio wake; bundle updates     |
| Mobile + 3G     | 200–500ms | Aggressive local caching; defer non-critical sync |
| Offline         | N/A       | Queue mutations locally; replay on reconnect      |

Cellular radio "tail time" keeps the antenna active for seconds after each transmission. Batch messages to minimize battery impact.

## Transport Protocols

### WebSocket (RFC 6455)

WebSocket provides full-duplex communication over a single TCP connection. After an HTTP handshake, frames flow bidirectionally with minimal overhead.

**Protocol characteristics:**

| Property       | Value                          |
| -------------- | ------------------------------ |
| Direction      | Bidirectional                  |
| Frame overhead | 2–14 bytes (after handshake)   |
| Data types     | Text (UTF-8), binary           |
| Auto-reconnect | No (must implement)            |
| Compression    | Per-message DEFLATE (RFC 7692) |

**Handshake:**

```http
GET /chat HTTP/1.1
Host: server.example.com
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Sec-WebSocket-Version: 13
```

The server responds with `101 Switching Protocols`, and the connection upgrades to WebSocket framing.

**Design reasoning:** RFC 6455 chose HTTP-compatible handshake so WebSocket traffic traverses proxies and firewalls that allow HTTP. The `Sec-WebSocket-Key` prevents cross-protocol attacks by requiring the server to prove it understands WebSocket.

**Limitations:**

- **No backpressure** — If the server sends faster than the client processes, messages buffer in memory until the browser crashes or discards data. The non-standard, Chromium-only [`WebSocketStream`](https://developer.mozilla.org/en-US/docs/Web/API/WebSocketStream) (shipped to stable in Chrome 124) integrates with the Streams API to expose per-message backpressure; cross-browser, the native path to backpressure is [WebTransport over HTTP/3](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport_API).
- **No multiplexing** — Each logical channel requires a separate connection or application-level multiplexing. RFC 8441 lets WebSocket ride a single HTTP/2 stream, which sidesteps the per-origin TCP cost but does not provide multiplexing across logical channels.
- **Connection limits** — A single origin can open dozens of WebSocket sockets in modern browsers, but they share a global per-profile pool (256 in Chrome, 200 in Firefox). Application-level fan-in (one socket multiplexed across components) is almost always the right design.

**When to use:** Chat, collaborative editing, gaming, financial tickers — any scenario requiring low-latency bidirectional communication.

### Server-Sent Events (SSE)

SSE is server-to-client push over HTTP. The server holds an open connection and streams events as `text/event-stream`.

**Event format:**

```
event: message
data: {"user":"alice","text":"hello"}
id: 12345
retry: 3000

: keep-alive comment
```

| Field   | Purpose                                    |
| ------- | ------------------------------------------ |
| `event` | Event type name (triggers named listeners) |
| `data`  | Payload (UTF-8 only)                       |
| `id`    | Resume token for reconnection              |
| `retry` | Reconnection delay in milliseconds         |

**Design reasoning:** SSE uses HTTP, so it works through any proxy or firewall that allows HTTP. The `id` field enables resumption: on reconnect, the browser sends `Last-Event-ID`, and the server can replay missed events.

**Advantages over WebSocket:**

- Built-in reconnection with configurable delay
- Plain HTTP, so proxies and firewalls usually let it through (a buffering proxy can still delay events)
- Simpler server implementation (any HTTP server that can stream a response)

**Limitations:**

- Server-to-client only — the client uses an ordinary `fetch`/`XMLHttpRequest` POST for uplink.
- Auto-reconnect covers dropped connections, not refusals. A non-200 status or a wrong `Content-Type` [fails the connection permanently](https://html.spec.whatwg.org/multipage/server-sent-events.html): `readyState` becomes `CLOSED`, and `EventSource` does not tell you the status code. Handle `error`, and reopen with your own backoff.
- No custom request headers, so authentication rides on cookies or the URL.
- UTF-8 text only — no binary frames. Encode with base64 or switch to WebSocket / WebTransport if you need bytes.
- Over HTTP/1.1 the 6-per-origin TCP cap applies; HTTP/2 multiplexes streams over one TCP connection so the cap effectively disappears.

**When to use:** Live feeds, notifications, dashboards — scenarios where the server pushes and the client occasionally posts.

### Long Polling

Long polling simulates push by having the client hold an open HTTP request until the server has data or timeout.

**Flow:**

1. Client sends `GET /events?since=12345`
2. Server holds connection until new data exists or 30s timeout
3. Server responds with data (or empty on timeout)
4. Client immediately sends next request

**Design reasoning:** Long polling works everywhere HTTP works. Before WebSocket existed, this was the only reliable cross-browser push mechanism. It remains useful for restrictive networks or legacy browser support.

**Trade-offs:**

| Aspect                    | Long Polling                   | WebSocket         | SSE            |
| ------------------------- | ------------------------------ | ----------------- | -------------- |
| Latency                   | Medium (one RTT per message)   | Low               | Low            |
| Overhead                  | Full HTTP headers per response | 2–14 bytes/frame  | A few bytes per event |
| Firewall compatibility    | Excellent                      | Sometimes blocked | Excellent      |
| Implementation complexity | Low                            | Medium            | Low            |

**When to use:** Fallback when WebSocket and SSE fail; infrequent updates where latency is acceptable.

### WebTransport (Future-Forward)

[WebTransport](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport_API) is the modern successor to WebSocket, layered on HTTP/3 (QUIC). It provides multiple unidirectional/bidirectional streams over a single connection, optional unreliable datagrams, and proper per-stream backpressure via the Streams API.

| Property              | WebTransport                            |
| --------------------- | --------------------------------------- |
| Transport             | HTTP/3 (QUIC over UDP)                  |
| Streams per session   | Many; reliable + unreliable             |
| Backpressure          | Native (Streams API)                    |
| Head-of-line blocking | None at transport (per-stream HOLB)     |
| Browser availability  | Baseline since March 2026 (Chrome 97+, Firefox 114+, Safari 26.4+) |

For greenfield real-time apps that need binary, multiplexed, backpressured channels and can run HTTP/3 end to end, WebTransport is the strategically right choice. WebSocket remains the safe default for older clients and for networks that block UDP.

### Decision Framework

```mermaid
%% Diagram: Transport Decision Tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    A[Need real-time sync] --> B{Bidirectional?}

    B -->|server to client only| D{HTTP/2 or HTTP/3?}
    D -->|Yes| E[SSE]
    D -->|No / restricted proxy| F[SSE + HTTP/1.1 fallback]
    E --> EU{Client uplink?}
    F --> EU
    EU -->|Yes, infrequent| G[SSE + HTTP POST]
    EU -->|No| H[SSE only]

    B -->|both directions| I{Greenfield, HTTP/3 and UDP OK?}
    I -->|Yes| J[WebTransport / HTTP/3]
    I -->|No, need reach| K[WebSocket]

    J --> L{Offline support?}
    K --> L
    L -->|Yes| M[Add IndexedDB queue + reconnect with replay]
    L -->|No| N[Connection manager + heartbeats]

    K -.->|blocked by enterprise proxy| P[Long polling fallback]
```

*Pick a transport by directionality, latency tolerance, and whether the client needs to upstream data.*
## Connection Management

A long-lived sync connection is a small state machine: open, heartbeat, drop, back off, retry. The same loop drives WebSocket, SSE, and long-polling clients — only the transport-specific signals (handshake, `error`, `Last-Event-ID`) differ.

```mermaid
%% Diagram: Connection lifecycle — connect, heartbeat, reconnect with backoff
%% Type: stateDiagram
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Connecting: open()
    Connecting --> Open: handshake ok
    Connecting --> Backoff: handshake error
    Open --> HeartbeatSent: ping interval elapsed
    HeartbeatSent --> Open: pong received
    HeartbeatSent --> Closing: pong timeout
    Open --> Closing: close frame / network drop
    Closing --> Backoff: not auth or rate-limit error
    Closing --> [*]: 401 / explicit shutdown
    Backoff --> Connecting: delay = min(base * mult^n + jitter, cap)
    Backoff --> [*]: max attempts reached
    note right of Backoff
        Exponential backoff with jitter.
        Reset attempts on first successful Open.
        Honor Retry-After on 429.
    end note
    note left of Open
        On reconnect: replay pending mutations
        and request missed messages by lastSeq
        or Last-Event-ID.
    end note
```

*Connection lifecycle: a Connecting state moves to Open on handshake, sends periodic heartbeats, and on drop or pong timeout enters a Backoff state that schedules the next attempt with jittered exponential delay (or te...*
### Reconnection with Exponential Backoff

Network disconnections are inevitable. Naive immediate retry causes thundering herd problems when servers recover. Exponential backoff with jitter spreads reconnection attempts.

```typescript title="reconnection-manager.ts" collapse={1-2, 35-45}
// Types and constants
type ReconnectionOptions = {
  initialDelay?: number
  maxDelay?: number
  multiplier?: number
  jitter?: number
  maxAttempts?: number
}

class ReconnectionManager {
  private currentDelay: number
  private attempts = 0

  constructor(private options: Required<ReconnectionOptions>) {
    this.currentDelay = options.initialDelay
  }

  // Core logic: calculate next delay with jitter
  getNextDelay(): number | null {
    if (this.attempts >= this.options.maxAttempts) {
      return null // Give up
    }

    const jitterRange = this.currentDelay * this.options.jitter
    const jitter = Math.random() * jitterRange * 2 - jitterRange
    const delay = Math.min(this.currentDelay + jitter, this.options.maxDelay)

    this.currentDelay = Math.min(this.currentDelay * this.options.multiplier, this.options.maxDelay)
    this.attempts++

    return delay
  }

  reset(): void {
    this.currentDelay = this.options.initialDelay
    this.attempts = 0
  }
}

// Usage
const manager = new ReconnectionManager({
  initialDelay: 1000,
  maxDelay: 30000,
  multiplier: 2,
  jitter: 0.1,
  maxAttempts: 10,
})
```

**Design reasoning:**

- **Exponential growth** caps at a maximum (30s typical) to prevent infinite waits
- **Jitter** (±10%) desynchronizes clients that disconnected at the same time
- **Attempt limit** prevents infinite loops against a permanently down service

**Production considerations:**

The browser's WebSocket API does not expose the handshake's HTTP status: a 401, a 429 and a dead network all look like an `error` followed by close code 1006. To tell them apart, accept the upgrade and close with an application code (4000–4999), or check with an ordinary `fetch` before reconnecting. The table applies once you know the cause:

| Error Type       | Retry Strategy                |
| ---------------- | ----------------------------- |
| Network timeout  | Full backoff                  |
| 5xx server error | Full backoff                  |
| 401 Unauthorized | Do not retry; re-authenticate |
| 429 Rate Limited | Honor `Retry-After` header    |
| DNS failure      | Backoff with longer max delay |

### Heartbeat and Connection Health

TCP keep-alives are insufficient for application-level connection health. A dead connection may not trigger a TCP reset for minutes. Application heartbeats detect stale connections faster.

```typescript title="heartbeat.ts" collapse={1-4}
// WebSocket wrapper with heartbeat
type HeartbeatOptions = {
  interval: number // How often to send ping
  maxMissed: number // Unanswered pings before giving up
}

class HeartbeatConnection {
  private pingTimer: number | null = null
  private missed = 0
  private ws: WebSocket

  constructor(
    url: string,
    private options: HeartbeatOptions,
  ) {
    this.ws = new WebSocket(url)
    this.ws.onopen = () => this.startHeartbeat()
    this.ws.onmessage = (e) => this.handleMessage(e)
    this.ws.onclose = () => this.stopHeartbeat()
  }

  // Core heartbeat logic
  private startHeartbeat(): void {
    this.pingTimer = window.setInterval(() => {
      if (this.missed >= this.options.maxMissed) {
        // close() on a dead link can take a while to fire onclose,
        // so production code also starts the reconnect here
        this.stopHeartbeat()
        this.ws.close(4000, "Heartbeat timeout")
        return
      }
      this.missed++
      this.ws.send(JSON.stringify({ type: "ping", ts: Date.now() }))
    }, this.options.interval)
  }

  private handleMessage(event: MessageEvent): void {
    this.missed = 0 // any traffic proves the link is alive
    const data = JSON.parse(event.data)
    if (data.type === "pong") return
    // Handle application messages...
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) clearInterval(this.pingTimer)
  }
}
```

Background tabs throttle timers, so expect late pings from hidden pages and make the server's idle timeout generous. Protocol-level ping frames exist, but the browser API gives JavaScript no way to send them, hence application messages.

**Typical values:**

| Setting                        | Value  | Reasoning                                      |
| ------------------------------ | ------ | ---------------------------------------------- |
| Ping interval                  | 15–30s | Balance between detection speed and bandwidth  |
| Missed pings before disconnect | 2–3    | Avoid false positives from a single stall      |

Worst-case detection time is roughly the interval times one more than the allowed misses.

### State Recovery on Reconnect

Reconnection without state recovery loses messages sent during disconnection. Two patterns handle this:

**1. Sequence-based recovery:**

```typescript title="sequence-recovery.ts" collapse={1-5, 25-35}
// Track last acknowledged sequence
interface Message {
  seq: number
  payload: unknown
}

class SequenceRecovery {
  private lastAckedSeq = 0 // our sends the server has confirmed
  private lastReceivedSeq = 0 // server messages we have processed
  private pendingMessages: Message[] = []

  send(payload: unknown): void {
    const msg: Message = {
      seq: this.pendingMessages.length + this.lastAckedSeq + 1,
      payload,
    }
    this.pendingMessages.push(msg)
    this.ws.send(JSON.stringify(msg))
  }

  // On reconnect, request replay from last ack
  onReconnect(): void {
    this.ws.send(
      JSON.stringify({
        type: "resume",
        lastSeq: this.lastReceivedSeq,
      }),
    )
    // Resend anything the server never acknowledged (server dedupes by seq)
    for (const msg of this.pendingMessages) this.ws.send(JSON.stringify(msg))
  }

  onAck(seq: number): void {
    this.lastAckedSeq = seq
    this.pendingMessages = this.pendingMessages.filter((m) => m.seq > seq)
  }

  onServerReplay(messages: Message[]): void {
    // Server sends missed messages since lastSeq
    for (const msg of messages) {
      this.handleMessage(msg)
      this.lastReceivedSeq = msg.seq
    }
  }
}
```

**2. Event sourcing recovery (SSE):**

SSE's `Last-Event-ID` header automatically requests replay:

```typescript title="sse-recovery.ts"
const eventSource = new EventSource("/events")

eventSource.onmessage = (event) => {
  // event.lastEventId contains the id from the server
  // On reconnect, browser automatically sends Last-Event-ID header
  processEvent(JSON.parse(event.data))
}
```

**Design reasoning:** Sequence numbers are simpler but require server-side storage of recent messages. Event sourcing naturally fits event logs but requires the server to support replay from arbitrary points.

## Message Handling

### Ordering Guarantees

Out-of-order delivery happens when:

- Multiple WebSocket connections exist (load balancing)
- Server processes messages in parallel
- A reconnect replays messages while new ones are already arriving

**Strategies:**

| Strategy                    | Complexity | Guarantee            |
| --------------------------- | ---------- | -------------------- |
| Single connection, FIFO     | Low        | Total order          |
| Sequence numbers per sender | Medium     | Per-sender order     |
| Vector clocks               | High       | Causal order         |
| Accept disorder             | None       | Eventual consistency |

For most applications, per-sender ordering suffices:

```typescript title="ordered-delivery.ts" collapse={1-4}
// Per-sender message ordering
type SenderId = string

class OrderedMessageHandler {
  private lastSeq = new Map<SenderId, number>()
  private pending = new Map<SenderId, Map<number, unknown>>()

  handle(senderId: SenderId, seq: number, payload: unknown): void {
    const expected = (this.lastSeq.get(senderId) ?? 0) + 1

    if (seq === expected) {
      // In order - process and check pending
      this.process(payload)
      this.lastSeq.set(senderId, seq)
      this.processPending(senderId)
    } else if (seq > expected) {
      // Out of order - buffer
      const senderPending = this.pending.get(senderId) ?? new Map()
      senderPending.set(seq, payload)
      this.pending.set(senderId, senderPending)
    }
    // seq < expected means duplicate - ignore
  }

  private processPending(senderId: SenderId): void {
    const senderPending = this.pending.get(senderId)
    if (!senderPending) return

    let next = (this.lastSeq.get(senderId) ?? 0) + 1
    while (senderPending.has(next)) {
      this.process(senderPending.get(next))
      senderPending.delete(next)
      this.lastSeq.set(senderId, next)
      next++
    }
  }

  private process(payload: unknown): void {
    // Application-specific processing
  }
}
```

### Deduplication

Retries and reconnection can deliver the same message multiple times. Idempotency keys prevent duplicate processing:

```typescript title="deduplication.ts" collapse={1-3, 25-35}
// Time-bounded deduplication
const DEDUP_WINDOW_MS = 5 * 60 * 1000 // 5 minutes

class Deduplicator {
  private processed = new Map<string, number>() // id -> timestamp

  isDuplicate(messageId: string): boolean {
    this.cleanup()

    if (this.processed.has(messageId)) {
      return true
    }

    this.processed.set(messageId, Date.now())
    return false
  }

  private cleanup(): void {
    const cutoff = Date.now() - DEDUP_WINDOW_MS
    for (const [id, ts] of this.processed) {
      if (ts < cutoff) {
        this.processed.delete(id)
      }
    }
  }
}

// Usage
const dedup = new Deduplicator()

function handleMessage(msg: { id: string; payload: unknown }): void {
  if (dedup.isDuplicate(msg.id)) {
    return // Already processed
  }
  processPayload(msg.payload)
}
```

**Trade-offs:**

| Window Size | Memory | Risk                        |
| ----------- | ------ | --------------------------- |
| 1 minute    | Low    | May miss slow retries       |
| 5 minutes   | Medium | Covers most retry scenarios |
| 1 hour      | High   | Handles extended outages    |

## Optimistic Updates

Optimistic updates show changes immediately while the server processes asynchronously. If the server rejects, rollback to previous state. The lifecycle has three branches: success (clear pending), validation failure (restore snapshot, surface error), and network failure (keep pending, retry with backoff).

```mermaid
%% Diagram: Optimistic Update with Rollback
%% Type: sequenceDiagram
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant UI as UI
    participant S as Local Store + Pending Queue
    participant Srv as Server

    U->>UI: click toggle
    UI->>S: snapshot previous, apply optimistic, enqueue mutation
    UI-->>U: render new state immediately
    UI->>Srv: PATCH /todos/:id (idempotency key)

    alt Success
        Srv-->>UI: 200 ack
        UI->>S: dequeue mutation, clear pending marker
    else Validation failure (4xx)
        Srv-->>UI: 422
        UI->>S: restore snapshot, drop mutation
        UI-->>U: show error
    else Network failure
        Srv -x UI: timeout
        UI->>S: keep mutation pending
        UI->>Srv: retry with backoff
        Note over UI,S: after persistent failure: rollback and surface to user
    end
```

*Optimistic update lifecycle: apply locally, enqueue with idempotency key, then resolve via ack, restore, or retry-with-backoff.*
### Pattern Implementation

```typescript title="optimistic-update.ts" collapse={1-8}
// Optimistic update with rollback
type Todo = { id: string; text: string; completed: boolean }
type TodoStore = {
  todos: Todo[]
  pendingUpdates: Map<string, { previous: Todo; current: Todo }>
}

const store: TodoStore = { todos: [], pendingUpdates: new Map() }

async function toggleTodo(id: string): Promise<void> {
  const todo = store.todos.find((t) => t.id === id)
  // One in-flight change per item keeps "previous" meaningful
  if (!todo || store.pendingUpdates.has(id)) return

  // 1. Save previous state
  const previous = { ...todo }

  // 2. Apply optimistic update
  const updated = { ...todo, completed: !todo.completed }
  store.todos = store.todos.map((t) => (t.id === id ? updated : t))
  store.pendingUpdates.set(id, { previous, current: updated })

  // 3. Notify UI (immediate feedback)
  renderTodos()

  // 4. One key per user action, reused on every retry
  const idempotencyKey = crypto.randomUUID()

  try {
    // 5. Send; retryWithBackoff retries network errors and 5xx only
    const res = await retryWithBackoff(() =>
      fetch(`/api/todos/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ completed: updated.completed }),
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      }),
    )
    if (!res.ok) throw new Error(`HTTP ${res.status}`) // fetch() doesn't reject on 4xx/5xx
  } catch (error) {
    // 6. Rejected, or retries exhausted: rollback
    store.todos = store.todos.map((t) => (t.id === id ? previous : t))
    renderTodos()
    showError("Failed to update todo")
  } finally {
    store.pendingUpdates.delete(id)
  }
}
```

The same shape with TanStack Query:

```typescript title="optimistic-mutation.ts"
const mutation = useMutation({
  mutationFn: (todo: Todo) => updateTodo(todo),
  onMutate: async (newTodo) => {
    await queryClient.cancelQueries({ queryKey: ["todos"] })
    const previous = queryClient.getQueryData(["todos"])
    queryClient.setQueryData(["todos"], (old: Todo[]) => old.map((t) => (t.id === newTodo.id ? newTodo : t)))
    return { previous }
  },
  onError: (err, newTodo, context) => {
    queryClient.setQueryData(["todos"], context?.previous)
  },
  onSettled: () => {
    queryClient.invalidateQueries({ queryKey: ["todos"] })
  },
})
```

### When Optimistic Updates Break

| Scenario           | Problem                      | Mitigation                                     |
| ------------------ | ---------------------------- | ---------------------------------------------- |
| Concurrent edits   | Two users edit same item     | Server conflict resolution; merge or reject    |
| Validation failure | Server rejects invalid data  | Client-side validation before optimistic apply |
| Network partition  | User thinks action succeeded | Queue mutations; replay on reconnect           |
| Race conditions    | Stale read before write      | Version vectors; conditional updates           |

**React 19 `useOptimistic`:**

The hook signature is `useOptimistic(value, reducer?)` where the optional `reducer(currentState, optimisticValue)` returns the next optimistic state. The dispatch function must run inside an Action (`startTransition` or a form action); React automatically reverts to `value` once the transition settles ([React docs](https://react.dev/reference/react/useOptimistic)).

```typescript title="use-optimistic.tsx" collapse={1-4, 25-30}
import { useOptimistic, startTransition } from 'react';

function TodoItem({ todo, onUpdate }: { todo: Todo; onUpdate: (t: Todo) => Promise<void> }) {
  const [optimisticTodo, applyOptimistic] = useOptimistic(
    todo,
    (current, completed: boolean) => ({ ...current, completed }),
  );

  function toggle() {
    const nextCompleted = !optimisticTodo.completed;
    startTransition(async () => {
      applyOptimistic(nextCompleted);
      await onUpdate({ ...todo, completed: nextCompleted });
    });
  }

  const isPending = optimisticTodo.completed !== todo.completed;

  return (
    <li style={{ opacity: isPending ? 0.5 : 1 }}>
      <input type="checkbox" checked={optimisticTodo.completed} onChange={toggle} />
      {todo.text}
    </li>
  );
}
```

> [!IMPORTANT]
> `useOptimistic` only stays in its optimistic state for the lifetime of the surrounding transition. If you need the optimistic value to survive across renders independent of an async action, manage it with `useState` plus your own rollback path.

## Conflict Resolution

When multiple clients edit the same data, conflicts arise. The resolution strategy depends on data shape and acceptable complexity.

### Last-Write-Wins (LWW)

Each write carries a timestamp; the latest timestamp wins. Simple but loses data from concurrent edits.

**Used by:** Cassandra, DynamoDB, Figma (at property level)

```typescript title="lww-register.ts"
type LWWRegister<T> = {
  value: T
  timestamp: number
  clientId: string
}

function merge<T>(local: LWWRegister<T>, remote: LWWRegister<T>): LWWRegister<T> {
  if (remote.timestamp > local.timestamp) {
    return remote
  }
  if (remote.timestamp === local.timestamp) {
    // Tiebreaker: lexicographic client ID comparison
    return remote.clientId > local.clientId ? remote : local
  }
  return local
}
```

**Figma's approach:** LWW at property level, not object level. Two users editing different properties of the same shape (e.g., color vs. position) both succeed. Only same-property edits conflict.

**Design reasoning:** Figma rejected Operational Transform as "overkill"—their data model is a tree of objects with properties, not a linear text document. Property-level LWW is simpler and sufficient for design files.

**Clock skew problem:** timestamp-based LWW assumes synchronized clocks. A client whose clock runs ahead wins writes it made earlier. Mitigations:

- Use server timestamps (single source of truth)
- Hybrid logical clocks (HLC) combining physical time with logical counters
- Version vectors for causal ordering

### Operational Transformation (OT)

OT transforms operations based on concurrent operations to preserve user intent. Designed for linear sequences (text documents).

**Used by:** Google Docs

**Example:**

```
Initial: "abc"
User A: Insert "X" at position 2 → "abXc"
User B: Delete position 1 → "ac" (concurrent with A)

Without transformation:
  Apply A's insert to B's result: "acX" (wrong - X should stay before "c")

With transformation:
  Transform A's operation: Insert at 2 becomes Insert at 1 (because B deleted before position 2)
  Result: "aXc" (correct)
```

```typescript title="ot-text.ts" collapse={1-10}
// Simplified OT for single-character text operations
type Insert = { type: "insert"; pos: number; char: string; clientId: string }
type Delete = { type: "delete"; pos: number }
type Noop = { type: "noop" }
type Op = Insert | Delete | Noop

// Rewrite op1 so that it applies after op2
function transform(op1: Op, op2: Op): Op {
  if (op1.type === "noop" || op2.type === "noop") return op1

  if (op2.type === "insert") {
    if (op1.type === "insert") {
      // Same position needs a deterministic tie-break, or replicas diverge
      const first = op1.pos < op2.pos || (op1.pos === op2.pos && op1.clientId < op2.clientId)
      return first ? op1 : { ...op1, pos: op1.pos + 1 }
    }
    return op1.pos < op2.pos ? op1 : { ...op1, pos: op1.pos + 1 }
  }

  // op2 is a delete
  if (op1.type === "delete" && op1.pos === op2.pos) {
    return { type: "noop" } // both removed the same character
  }
  return op1.pos <= op2.pos ? op1 : { ...op1, pos: op1.pos - 1 }
}

// OT requires a central server to order operations
class OTClient {
  private pending: Op[] = [] // pending[0] is in flight, the rest wait
  private serverVersion = 0

  applyLocal(op: Op): void {
    this.applyToDocument(op)
    this.pending.push(op)
    if (this.pending.length === 1) this.sendToServer(op, this.serverVersion)
  }

  onServerAck(ackVersion: number): void {
    this.serverVersion = ackVersion
    this.pending.shift()
    if (this.pending[0]) this.sendToServer(this.pending[0], this.serverVersion)
  }

  onServerOp(op: Op): void {
    // Transform both ways: pending ops against the server op, and the server op
    // against pending ops (the local document already contains them)
    let incoming = op
    for (let i = 0; i < this.pending.length; i++) {
      const local = this.pending[i]
      this.pending[i] = transform(local, incoming)
      incoming = transform(incoming, local)
    }
    this.applyToDocument(incoming)
    this.serverVersion++
  }
}
```

Keeping a single operation in flight means the server only has to transform it against what other clients committed since `serverVersion`, using the same tie-break.

**Trade-offs:**

| Aspect      | Advantage                   | Disadvantage                                  |
| ----------- | --------------------------- | --------------------------------------------- |
| Consistency | Convergent, server-ordered  | Requires central server                       |
| Complexity  | Intent-preserving           | Every pair of op types needs a transform; hard to get right |
| Latency     | Low (operations, not state) | Server bottleneck under load                  |

### CRDTs (Conflict-Free Replicated Data Types)

CRDTs are data structures whose merge operation is **commutative, associative, and idempotent**, so any two replicas that have seen the same set of operations — in any order, with arbitrary duplication — converge to the same state without coordination ([Shapiro et al., 2011](https://hal.inria.fr/inria-00609399v1/document)).

**Used by:** Notion (offline pages), Linear (issue descriptions), Figma (loosely inspired, not strictly), [Automerge](https://automerge.org/), [Yjs](https://yjs.dev/).

**Common CRDT types:**

| Type         | Use Case            | Example                 |
| ------------ | ------------------- | ----------------------- |
| G-Counter    | Grow-only counter   | Page view counts        |
| PN-Counter   | Increment/decrement | Inventory stock         |
| LWW-Register | Single value        | User status             |
| OR-Set       | Add/remove set      | Tags, members           |
| RGA/LSEQ     | Ordered text        | Collaborative documents |

```typescript title="g-counter.ts" collapse={1-3}
// G-Counter CRDT
type NodeId = string

class GCounter {
  private counts = new Map<NodeId, number>()

  constructor(private nodeId: NodeId) {}

  increment(): void {
    const current = this.counts.get(this.nodeId) ?? 0
    this.counts.set(this.nodeId, current + 1)
  }

  value(): number {
    let sum = 0
    for (const count of this.counts.values()) {
      sum += count
    }
    return sum
  }

  // Merge is commutative, associative, idempotent
  merge(other: GCounter): void {
    for (const [nodeId, count] of other.counts) {
      const current = this.counts.get(nodeId) ?? 0
      this.counts.set(nodeId, Math.max(current, count))
    }
  }

  serialize(): Record<NodeId, number> {
    return Object.fromEntries(this.counts)
  }
}
```

**Tombstone problem:** Deletes in many CRDTs leave a tombstone (metadata indicating "this id was removed") that must be retained until every replica has observed it. In long-lived offline scenarios tombstones can accumulate without bound. Mitigations:

- Coordinated garbage collection — only safe to drop a tombstone once every replica has observed it (hard in peer-to-peer; tractable behind a central server).
- Time-based expiry — simple, but a long-disconnected replica can resurrect deleted items.
- Periodic snapshot compaction — periodically rebuild a snapshot that omits acknowledged tombstones, then ship the snapshot as the new baseline.

**Design reasoning:** CRDTs trade memory for coordination. No server-side transform logic is needed because the merge rules guarantee convergence, although convergence does not guarantee that the merged result is what either user meant. This makes them ideal for offline-first apps where merge timing is unpredictable.

### Decision Matrix

| Factor                  | LWW                   | OT             | CRDT               |
| ----------------------- | --------------------- | -------------- | ------------------ |
| Complexity              | Low                   | High           | Low with a library, very high to build |
| Offline support         | Poor                  | Limited (rebase on reconnect) | Excellent |
| Memory overhead         | Low                   | Low            | High (tombstones)  |
| Central server required | No                    | Yes            | No                 |
| Best for                | Key-value, properties | Text documents | Offline-first, P2P |

## State Reconciliation

When client and server state diverge, reconciliation brings them back in sync without losing pending local changes.

### Client-Side Prediction with Server Reconciliation

Originally from game development ([Gambetta's series](https://www.gabrielgambetta.com/client-side-prediction-server-reconciliation.html) is the canonical reference), this pattern applies local changes immediately but treats server state as authoritative. When the server acknowledges input #N, the client resets to the server snapshot and replays inputs N+1, N+2, … on top.

```mermaid
%% Diagram: Client-side Prediction with Server Reconciliation
%% Type: sequenceDiagram
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client
    participant Pending as Pending Inputs Queue
    participant Server

    Note over Client: time t0
    Client->>Client: input #1 applied locally
    Client->>Pending: append #1
    Client->>Server: send #1

    Client->>Client: input #2 applied locally
    Client->>Pending: append #2
    Client->>Server: send #2

    Note over Server: time t0 + RTT/2
    Server->>Server: process #1 against authoritative state
    Server-->>Client: state snapshot, lastAckedId = #1

    Client->>Pending: drop entries up to and including #1
    Client->>Client: reset to server snapshot
    loop replay each remaining pending input
        Client->>Client: re-apply #2
    end
    Client-->>Client: render reconciled state

    Note over Client,Server: result: server is authoritative,<br/>local responsiveness preserved,<br/>convergence guaranteed
```

*Client-side prediction with server reconciliation: server snapshot is authoritative; remaining pending inputs are replayed on top to keep responsiveness.*
```typescript title="state-reconciliation.ts" collapse={1-10, 50-65}
// State reconciliation with pending input replay
type Input = { id: string; action: string; params: unknown }
type State = {
  /* application state */
}

class ReconciliationEngine {
  private pendingInputs: Input[] = []
  private localState: State
  private lastAckedInputId: string | null = null

  applyInput(input: Input): void {
    // 1. Apply locally for immediate feedback
    this.localState = this.applyToState(this.localState, input)

    // 2. Track as pending
    this.pendingInputs.push(input)

    // 3. Send to server
    this.sendToServer(input)
  }

  onServerUpdate(serverState: State, lastAckedId: string): void {
    // 1. Remove acknowledged inputs
    const ackIndex = this.pendingInputs.findIndex((i) => i.id === lastAckedId)
    if (ackIndex !== -1) {
      this.pendingInputs = this.pendingInputs.slice(ackIndex + 1)
    }

    // 2. Start from authoritative server state
    let reconciledState = serverState

    // 3. Re-apply pending (unacknowledged) inputs
    for (const input of this.pendingInputs) {
      reconciledState = this.applyToState(reconciledState, input)
    }

    // 4. Update local state
    this.localState = reconciledState

    // 5. Re-render
    this.render()
  }

  private applyToState(state: State, input: Input): State {
    // Application-specific state transition
    return state
  }

  private sendToServer(input: Input): void {
    // WebSocket send
  }

  private render(): void {
    // Update UI
  }
}
```

**Why this works:** The server is always right. Local state is a prediction that will be corrected. By re-applying pending inputs on top of server state, we maintain responsiveness while converging to truth.

**Smooth vs. snap reconciliation:**

- **Snap:** Immediately apply server correction (can cause visual jitter)
- **Smooth:** Interpolate toward server state over multiple frames (better UX for games/animations, more complex)

### Full State Sync

For simpler applications, fetch full state on reconnect and discard local state:

```typescript title="full-sync.ts" collapse={1-4, 20-30}
// Simple full state sync on reconnect
async function reconnect(): Promise<void> {
  const state = await fetch("/api/state").then((r) => r.json())
  store.setState(state)
  render()
}

// With local mutation queue
async function reconnectWithQueue(): Promise<void> {
  // 1. Replay queued mutations, oldest first, dropping each only once accepted
  for (const mutation of [...localQueue.values()]) {
    const res = await fetch("/api/mutate", {
      method: "POST",
      headers: { "Idempotency-Key": mutation.id },
      body: JSON.stringify(mutation),
    })
    if (res.status >= 500 || res.status === 429) return // keep the rest, retry later
    if (!res.ok) reportRejected(mutation) // permanent: tell the user
    localQueue.delete(mutation.id)
  }

  // 2. Fetch final state (includes replayed mutations)
  const finalState = await fetch("/api/state").then((r) => r.json())
  store.setState(finalState)
  render()
}
```

## Presence

Presence tracks ephemeral user state: who's online, cursor positions, typing indicators.

### Design Considerations

| Aspect           | Consideration                                                  |
| ---------------- | -------------------------------------------------------------- |
| Persistence      | Not needed—presence is ephemeral                               |
| Update frequency | Cursors: 20–60 Hz; typing: on change; online: 15–30s heartbeat |
| Bandwidth        | Throttle cursor updates; batch presence changes                |
| Cleanup          | Automatic on disconnect; timeout for crashed clients           |

### Implementation Patterns

**Heartbeat-based online status:**

```typescript title="presence-heartbeat.ts" collapse={1-5, 30-40}
// Heartbeat presence
const HEARTBEAT_INTERVAL = 15000 // 15 seconds
const TIMEOUT_THRESHOLD = 45000 // 3 missed heartbeats

class PresenceManager {
  private users = new Map<string, { lastSeen: number; metadata: unknown }>()
  private heartbeatTimer: number | null = null

  start(userId: string, metadata: unknown): void {
    this.heartbeatTimer = window.setInterval(() => {
      this.ws.send(
        JSON.stringify({
          type: "presence",
          userId,
          metadata,
          timestamp: Date.now(),
        }),
      )
      this.pruneStale() // also expire users when nobody else is sending
      this.render()
    }, HEARTBEAT_INTERVAL)
  }

  onPresenceUpdate(userId: string, metadata: unknown): void {
    this.users.set(userId, { lastSeen: Date.now(), metadata })
    this.pruneStale()
    this.render()
  }

  private pruneStale(): void {
    const now = Date.now()
    for (const [userId, data] of this.users) {
      if (now - data.lastSeen > TIMEOUT_THRESHOLD) {
        this.users.delete(userId)
      }
    }
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer)
  }

  getOnlineUsers(): string[] {
    return Array.from(this.users.keys())
  }
}
```

**Cursor sharing:**

```typescript title="cursor-presence.ts" collapse={1-8, 35-50}
// Throttled cursor sharing
type CursorPosition = { x: number; y: number; userId: string }

class CursorPresence {
  private cursors = new Map<string, CursorPosition>()
  private throttledSend: (pos: CursorPosition) => void

  constructor(
    private ws: WebSocket,
    private userId: string,
  ) {
    // Throttle to 30 updates per second max
    this.throttledSend = throttle((pos: CursorPosition) => {
      ws.send(JSON.stringify({ type: "cursor", ...pos }))
    }, 33)
  }

  onLocalMove(x: number, y: number): void {
    this.throttledSend({ x, y, userId: this.userId })
  }

  onRemoteCursor(cursor: CursorPosition): void {
    this.cursors.set(cursor.userId, cursor)
    this.renderCursors()
  }

  onUserLeave(userId: string): void {
    this.cursors.delete(userId)
    this.renderCursors()
  }

  private renderCursors(): void {
    // Render remote cursors with user labels
  }
}

// Trailing call included: without it the cursor's resting position is lost
function throttle<A extends unknown[]>(fn: (...args: A) => void, ms: number) {
  let lastCall = 0
  let timer: ReturnType<typeof setTimeout> | undefined

  return (...args: A) => {
    clearTimeout(timer)
    const wait = lastCall + ms - Date.now()
    const run = () => {
      lastCall = Date.now()
      fn(...args)
    }
    if (wait <= 0) run()
    else timer = setTimeout(run, wait)
  }
}
```

### Phoenix Presence (CRDT-based)

Phoenix Channels uses a CRDT-based presence system that automatically syncs across cluster nodes:

- Each presence update is a CRDT merge operation
- No single point of failure
- Automatic cleanup when connections close
- Built-in conflict resolution for presence metadata

**Design reasoning:** Presence is inherently distributed (users connect to different servers). CRDT semantics guarantee all nodes converge to the same view without coordination.

## Real-World Implementations

### Figma: Multiplayer Design

**Scale:** Large multiplayer files with many simultaneous editors

**Architecture:**

- Client/server with WebSocket; one centralized multiplayer service per file is the authority.
- File state lives in memory on that service for speed; periodic checkpoints to durable storage capture full snapshots.
- A persistent **journal** (transaction log) records every mutation between checkpoints, so a crash can replay forward from the last snapshot, losing at most about a second of edits (the stated goal was under 1s).

**Conflict resolution:** Property-level LWW. Two simultaneous changes to different properties of the same object both succeed; for the same property, the last value to reach the server wins (no timestamps needed, because the server defines the order). Figma describes the design as "inspired by CRDTs" rather than a true CRDT — the central server is the source of truth, which sidesteps the offline-merge cases CRDTs were invented to handle.

**Why not OT?** Figma's data model is a tree of objects with properties, not linear text. OT is optimized for character-level text operations. Property-level LWW is simpler and sufficient.

**Fractional indexing for ordered sequences:** Children in a tree are positioned by an arbitrary-precision fraction between 0 and 1 (Figma encodes it as a base-95 string) between their two neighbors. Inserting between A (`0.1`) and B (`0.2`) is just allocating a new fraction in between (`0.15`). No global reindexing required. If two clients pick the same position concurrently, the server assigns a unique one to the second insert. The cost is that keys grow with repeated insertion at one spot.

**Sources:** [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/), [Realtime editing of ordered sequences](https://www.figma.com/blog/realtime-editing-of-ordered-sequences/), and [Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/).

### Notion: Offline-First

**Challenge:** Block-based architecture where pages reference blocks that reference other blocks. Opening a page requires the full transitive closure of referenced blocks; a missing block means broken content.

**Architecture:**

- SQLite on native clients evolved from a best-effort cache into a durable backing store specifically for Offline Mode. (The web client also [uses SQLite, via WASM and OPFS](https://www.notion.com/blog/how-we-sped-up-notion-in-the-browser-with-wasm-sqlite), as a cache, but has no Offline Mode.)
- Pages explicitly marked **Available offline** are migrated to a CRDT-backed representation so concurrent edits merge automatically; non-text properties (e.g. database `select`) don't merge — only one concurrent offline update survives.
- Each client tracks a `lastDownloadedTimestamp` per offline page; on reconnect it compares with the server's `lastUpdatedTime` and pulls only pages that have moved.
- Local mutations queue in an `offline_action` table; the sync layer reconciles those actions with authoritative state when the client comes back online.

**Design decision:** If a page might be missing transitively required data, Notion refuses to render it rather than show partial content. Missing data is worse UX than "unavailable offline."

**Source:** [How we made Notion available offline](https://www.notion.com/blog/how-we-made-notion-available-offline) and [The data model behind Notion's flexibility](https://www.notion.com/blog/data-model-behind-notion).

### Linear: Local-First Sync

**Architecture:**

- A normalized object graph lives in memory, modeled with [MobX](https://mobx.js.org/) for fine-grained reactivity, and is mirrored to IndexedDB as the local source of truth.
- Mutations are wrapped in client transactions, persisted locally, then sent to the server. The server assigns a **total order** of transactions and broadcasts deltas — Linear is centralized, not peer-to-peer, and does not run Operational Transformation.
- For most fields (status, assignee, priority, comments) the server's totally ordered LWW write is the resolution. Linear adopted **CRDTs** specifically for issue **descriptions** because that is the rich-text surface where two writers genuinely overlap on the same characters.
- Common views and filters feel instant because much of the workspace data is already local, so they don't wait on an API call (some models are lazy-loaded).

**Why it works:** Issue trackers have bounded data per workspace (unlike open-ended documents). Full client-side data plus a centralized total order enables instant interactions without paying the conceptual tax of full peer-to-peer CRDT.

**Competitive advantage:** "Snappiness" is Linear's primary differentiator from Jira. Local-first makes every interaction feel instant.

**Sources:** [Scaling the Linear Sync Engine](https://linear.app/now/scaling-the-linear-sync-engine) (Linear) and the [reverse-engineered architecture write-up](https://github.com/wzhudev/reverse-linear-sync-engine) endorsed by Linear's CTO.

### Discord: Message Delivery at Scale

**Scale:** Trillions of messages, millions of concurrent connections

**Architecture:**

- Gateway infrastructure in Elixir on the BEAM VM, designed around lightweight processes and message passing.
- A single GenServer per guild (server) acts as the central router for that guild; one session process per connected user receives the fan-out.
- For very large guilds, intermediate **relay** processes split the fan-out tree, and the [Manifold](https://github.com/discord/manifold) library batches PIDs by remote node to keep cross-node message passing scalable.
- Hot reference data (member rosters) lives in ETS so worker processes can read it without copying the whole member list into their heaps ([Maxjourney](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server)).
- Storage evolution: MongoDB → Cassandra (written up in 2017) → ScyllaDB (2022). The migration to ScyllaDB was paired with a Rust-based "data services" layer that does request coalescing and consistent-hash routing keyed by `channel_id`, shielding the database from hot partitions.

**Message fanout:**

1. User sends message.
2. Guild process receives it and resolves the recipient set.
3. Guild process (optionally via relays) hands off to every connected member's session process.
4. Each session process forwards over its WebSocket to that device.

**Sources:** [How Discord stores trillions of messages](https://discord.com/blog/how-discord-stores-trillions-of-messages) and [How Discord scaled Elixir to 5,000,000 concurrent users](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users).

### Slack: Real-Time at Enterprise Scale

**Scale:** About 16 million channels per host at peak, messages delivered around the world in 500ms

**Architecture:**

- **Channel Servers (CS):** Stateful, in-memory servers holding some channel history, assigned by consistent hashing
- **Gateway Servers (GS):** Maintain WebSocket connections, deployed across regions
- **CHARMs:** Consistent hash ring managers ensuring CS replacement within 20 seconds

**Failure handling:**

- A replacement Channel Server is ready in under 20 seconds; affected teams see elevated delivery latency during that window
- Region failures are handled by draining users to the nearest healthy region
- Asynchronous jobs run on a separate queue that uses [Kafka for durability and Redis for in-flight jobs](https://slack.engineering/scaling-slacks-job-queue/)

**Source:** [Slack Engineering Blog](https://slack.engineering/real-time-messaging/)

## Browser Constraints Deep Dive

### Main Thread Budget

The main thread has 16ms per frame for 60fps. Real-time sync operations compete with rendering:

| Operation              | Typical Cost | Mitigation                        |
| ---------------------- | ------------ | --------------------------------- |
| JSON.parse (1KB)       | < 0.1ms      | Stream parsing for large payloads |
| JSON.parse (100KB)     | ~0.1–5ms (device-dependent) | Web Worker for MB-scale payloads |
| IndexedDB write        | 1–10ms       | Batch writes; requestIdleCallback |
| DOM update (100 items) | 5–20ms       | Virtual lists; batched updates    |

**Offload to Web Workers:**

```typescript title="worker-parse.ts"
// Main thread
const worker = new Worker("sync-worker.js")

worker.postMessage({ type: "parse", data: rawJson })

worker.onmessage = (e) => {
  // Parsed data ready
  updateState(e.data)
}

// sync-worker.js
self.onmessage = (e) => {
  if (e.data.type === "parse") {
    const parsed = JSON.parse(e.data.data)
    self.postMessage(parsed)
  }
}
```

### Send and Receive Backpressure

`WebSocket.send()` never blocks and browsers document no ceiling for the send buffer. A producer faster than the network just grows it, so watch `bufferedAmount` and wait:

```typescript title="send-backpressure.ts"
const HIGH_WATER = 1 << 20 // 1 MiB, tune for your payloads

async function sendAll(ws: WebSocket, chunks: ArrayBuffer[]): Promise<void> {
  for (const chunk of chunks) {
    while (ws.bufferedAmount > HIGH_WATER) {
      if (ws.readyState !== WebSocket.OPEN) throw new Error("socket closed")
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    ws.send(chunk)
  }
}
```

For presence and cursor updates, drop stale messages instead of queuing them. There is no equivalent knob on the receiving side of `WebSocket`.

**WebSocket backpressure (experimental):**

```typescript title="websocket-stream.ts"
// Chrome 124+ WebSocketStream with backpressure
const ws = new WebSocketStream("wss://example.com")
const { readable, writable } = await ws.opened

const reader = readable.getReader()
while (true) {
  const { value, done } = await reader.read()
  if (done) break

  // Backpressure: read() naturally pauses when we can't keep up
  await processMessage(value)
}
```

### Storage Quotas

Quotas vary by browser and shift between releases, so probe with [`navigator.storage.estimate()`](https://developer.mozilla.org/en-US/docs/Web/API/StorageManager/estimate) instead of assuming a number. [Offline-First Architecture](./offline-first-architecture.md#storage-layer) covers eviction in detail.

```typescript title="quota-handling.ts" collapse={1-5}
// Handle quota exceeded gracefully
async function cacheData(key: string, value: unknown): Promise<void> {
  const db = await openDB("cache", 1)

  try {
    await db.put("data", { key, value, timestamp: Date.now() })
  } catch (e) {
    if (e.name === "QuotaExceededError") {
      // Evict oldest entries
      const all = await db.getAll("data")
      all.sort((a, b) => a.timestamp - b.timestamp)

      // Delete oldest 20%
      const toDelete = all.slice(0, Math.ceil(all.length * 0.2))
      for (const item of toDelete) {
        await db.delete("data", item.key)
      }

      // Retry
      await db.put("data", { key, value, timestamp: Date.now() })
    } else {
      throw e
    }
  }
}
```

## Mobile and Offline Considerations

### Battery Optimization

| Strategy           | Impact | Implementation                        |
| ------------------ | ------ | ------------------------------------- |
| Batch updates      | High   | Buffer messages for 1–5s before send  |
| Adaptive polling   | Medium | Increase interval on cellular         |
| Binary protocols   | Medium | MessagePack, Protocol Buffers         |
| Sync on Wi-Fi only | High   | Defer large sync until Wi-Fi detected |

```typescript title="network-aware-sync.ts" collapse={1-10, 35-45}
// Network-aware sync strategy
type ConnectionType = "wifi" | "cellular" | "none"

function getConnectionType(): ConnectionType {
  const connection = (navigator as unknown as { connection?: { type?: string } }).connection
  // `type` is missing in Safari and most desktop browsers, so only trust an explicit value
  return connection?.type === "cellular" ? "cellular" : "wifi"
}

class NetworkAwareSync {
  private batchBuffer: unknown[] = []
  private flushTimer: number | null = null

  send(message: unknown): void {
    this.batchBuffer.push(message)

    const delay = getConnectionType() === "cellular" ? 2000 : 100

    if (!this.flushTimer) {
      this.flushTimer = window.setTimeout(() => {
        this.flush()
      }, delay)
    }
  }

  private flush(): void {
    if (this.batchBuffer.length === 0) return

    this.ws.send(
      JSON.stringify({
        type: "batch",
        messages: this.batchBuffer,
      }),
    )

    this.batchBuffer = []
    this.flushTimer = null
  }
}

// Detect network type changes
navigator.connection?.addEventListener("change", () => {
  adjustSyncStrategy(getConnectionType())
})
```

### Offline Queue

```typescript title="offline-queue.ts" collapse={1-8, 45-60}
// Persistent offline mutation queue
import { openDB, IDBPDatabase } from "idb"

type Mutation = {
  id: string
  action: string
  payload: unknown
  timestamp: number
}

class OfflineQueue {
  private db: IDBPDatabase | null = null

  async init(): Promise<void> {
    this.db = await openDB("offline-queue", 1, {
      upgrade(db) {
        db.createObjectStore("mutations", { keyPath: "id" })
      },
    })
  }

  async enqueue(mutation: Omit<Mutation, "id" | "timestamp">): Promise<void> {
    const item: Mutation = {
      ...mutation,
      id: crypto.randomUUID(),
      timestamp: Date.now(),
    }
    await this.db!.add("mutations", item)
  }

  async flush(): Promise<void> {
    const mutations = await this.db!.getAll("mutations")
    mutations.sort((a, b) => a.timestamp - b.timestamp)

    for (const mutation of mutations) {
      try {
        await this.sendToServer(mutation)
        await this.db!.delete("mutations", mutation.id)
      } catch (e) {
        // Stop on first failure; retry later
        break
      }
    }
  }

  private async sendToServer(mutation: Mutation): Promise<void> {
    const response = await fetch("/api/mutate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": mutation.id,
      },
      body: JSON.stringify(mutation),
    })

    if (!response.ok) {
      throw new Error(`Server error: ${response.status}`)
    }
  }

  async getPendingCount(): Promise<number> {
    return (await this.db!.getAll("mutations")).length
  }
}

// Usage with online/offline detection
const queue = new OfflineQueue()
await queue.init()

window.addEventListener("online", () => queue.flush())
```

### Background Sync (Service Worker)

Background Sync is Chromium-only, so treat it as an extra on top of the `online` handler above.

```typescript title="background-sync.ts" collapse={1-5}
// Service Worker background sync
self.addEventListener("sync", (event: SyncEvent) => {
  if (event.tag === "sync-mutations") {
    event.waitUntil(syncMutations())
  }
})

async function syncMutations(): Promise<void> {
  const db = await openDB("offline-queue", 1)
  const mutations = await db.getAll("mutations")

  // Any throw rejects waitUntil(), which is what makes the browser retry the sync
  for (const mutation of mutations) {
    const response = await fetch("/api/mutate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": mutation.id,
      },
      body: JSON.stringify(mutation),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    await db.delete("mutations", mutation.id)
  }
}

// Register from main thread
navigator.serviceWorker.ready.then((registration) => {
  return registration.sync.register("sync-mutations")
})
```

## Failure Modes and Edge Cases

### Common Failure Scenarios

| Scenario           | Symptom                     | Detection              | Recovery                           |
| ------------------ | --------------------------- | ---------------------- | ---------------------------------- |
| Network partition  | Messages queued, no acks    | Heartbeat timeout      | Reconnect with sequence recovery   |
| Server restart     | WebSocket close event       | `close` event handler  | Exponential backoff reconnect      |
| Message loss       | Missing sequence numbers    | Gap detection          | Request replay from server         |
| Duplicate delivery | Same message twice          | Idempotency key check  | Skip processing                    |
| Clock skew         | LWW picks wrong winner      | N/A (hard to detect)   | Use server timestamps or HLC       |
| Thundering herd    | Server overload on recovery | Server-side monitoring | Jittered backoff                   |
| Split brain        | Divergent state             | Version comparison on reconnect | CRDT convergence or manual resolve |

### Testing Checklist

- [ ] Rapid connect/disconnect cycles (10x in 1 second)
- [ ] Slow network simulation (3G, 500ms latency)
- [ ] Large payloads (10MB+ messages)
- [ ] Many concurrent tabs (hit connection limits)
- [ ] Device sleep/wake cycles
- [ ] Offline for extended periods (1+ hours)
- [ ] Server restart during active session
- [ ] Network type change (Wi-Fi to cellular)
- [ ] Clock adjustment during session

## Conclusion

Real-time sync client architecture balances three tensions: latency vs. consistency, offline support vs. conflict complexity, and simplicity vs. reliability. The right approach depends on your data model and user expectations:

- **Property-level LWW** (Figma) for structured objects where concurrent edits to different properties should both succeed.
- **OT** (Google Docs) for text documents requiring a single server-defined order and intent preservation.
- **CRDTs** (Notion offline pages, Linear issue descriptions, Yjs/Automerge) for surfaces where two writers can edit the same characters concurrently or while offline.
- **Centralized total-order LWW** (Linear core, Slack messages) for everything else where a single coordinator can assign order cheaply.
- **Full state sync** for simpler applications where complexity isn't justified.

Connection management is non-negotiable: exponential backoff with jitter, heartbeats for health detection, and sequence-based recovery for message continuity. Optimistic updates with rollback provide the instant feedback users expect while maintaining server authority.

The sync layer shapes how the product feels. The long-standing [response-time guidance](https://www.nngroup.com/articles/response-times-3-important-limits/) is that 0.1s feels instant, 1s is about the limit for an uninterrupted train of thought, and 10s loses the user's attention. Optimistic updates keep you under the first limit whatever the network does.

## Appendix

### Terminology

| Term                  | Definition                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------------- |
| **CRDT**              | Conflict-Free Replicated Data Type—data structures that merge without coordination            |
| **OT**                | Operational Transformation—algorithm that transforms concurrent operations to preserve intent |
| **LWW**               | Last-Write-Wins—conflict resolution using timestamps                                          |
| **Optimistic update** | Applying changes locally before server confirmation                                           |
| **Reconciliation**    | Process of merging divergent client and server state                                          |
| **Presence**          | Ephemeral user state (online status, cursor position)                                         |
| **Heartbeat**         | Periodic signal to detect connection health                                                   |
| **Tombstone**         | Marker indicating deleted item (in CRDTs)                                                     |
| **Vector clock**      | Logical timestamp tracking causal ordering across nodes                                       |
| **Idempotency**       | Property where repeated operations have same effect as single execution                       |

### References

**Specifications:**

- [RFC 6455: The WebSocket Protocol](https://www.rfc-editor.org/rfc/rfc6455.html) - Authoritative WebSocket specification
- [RFC 7692: Compression Extensions for WebSocket](https://www.rfc-editor.org/rfc/rfc7692.html) - Per-message DEFLATE compression
- [RFC 8441: Bootstrapping WebSockets with HTTP/2](https://www.rfc-editor.org/rfc/rfc8441.html) - WebSocket multiplexing over HTTP/2
- [WHATWG HTML Living Standard: Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html) - SSE specification

**Official Documentation:**

- [MDN: WebSocket API](https://developer.mozilla.org/en-US/docs/Web/API/WebSockets_API) - Browser WebSocket implementation
- [MDN: Server-Sent Events](https://developer.mozilla.org/en-US/docs/Web/API/Server-sent_events/Using_server-sent_events) - SSE usage guide
- [MDN: IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API) - Client-side storage for offline support

**Production Engineering Blogs:**

- [Figma: How multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) - Property-level LWW
- [Figma: Realtime editing of ordered sequences](https://www.figma.com/blog/realtime-editing-of-ordered-sequences/) - Fractional indexing
- [Figma: Making multiplayer more reliable](https://www.figma.com/blog/making-multiplayer-more-reliable/) - Checkpointing, write-ahead log
- [Notion: How we made Notion available offline](https://www.notion.com/blog/how-we-made-notion-available-offline) - CRDT-based offline sync
- [Linear: Scaling the sync engine](https://linear.app/now/scaling-the-linear-sync-engine) - Local-first architecture
- [Discord: How Discord stores trillions of messages](https://discord.com/blog/how-discord-stores-trillions-of-messages) - Gateway architecture, storage evolution
- [Slack: Real-time messaging](https://slack.engineering/real-time-messaging/) - Channel servers, consistency guarantees

**Research and Theory:**

- [CRDT.tech](https://crdt.tech/) - Comprehensive CRDT resources
- [Martin Kleppmann: CRDTs and the Quest for Distributed Consistency](https://www.youtube.com/watch?v=B5NULPSiOGw) - CRDT fundamentals
- [Gabriel Gambetta: Client-Side Prediction and Server Reconciliation](https://www.gabrielgambetta.com/client-side-prediction-server-reconciliation.html) - Game networking patterns applicable to real-time apps
