---
title: Backend Communication Fundamentals
description: "What happens to a request inside a server: framing and protocol properties, connection reuse and pooling, blocking, readiness and completion I/O, durability shortcuts, and how results get back to clients through polling, server-sent events, WebSockets or a broker."
date: 2023-08-28
lastVerified: 2027-01-02
tags: ["system-design", fundamentals]
---
# Backend Communication Fundamentals

Most backend problems come down to a few mechanics: bytes arrive on a connection, something decides where one message ends and the next begins, code waits for slower things, and a result has to find its way back. Frameworks hide all of this well, right up to the day a deploy returns 502s or a connection pool runs dry. This note follows one request through those mechanics.

## The path of a request

```mermaid
sequenceDiagram
    participant C as Client
    participant K as Server kernel
    participant A as Application
    participant D as Database

    C->>K: TCP handshake
    Note over K: Connection waits in the accept queue
    A->>K: accept()
    C->>K: TLS handshake and request bytes
    A->>K: read()
    Note over A: Decrypt, frame, parse, authorise
    A->>D: Query on a pooled connection
    D-->>A: Rows
    Note over A: Serialise the response
    A->>K: write()
    K-->>C: Response bytes
```

Each arrow is a place to queue, and a slow request is usually slow in one of the queues, not in your handler.

### Accepting the connection

The kernel completes the TCP handshake before the application knows anything about it. Established connections then wait in the **accept queue** until the process calls `accept()`. Its length is the `backlog` argument of [`listen()`](https://man7.org/linux/man-pages/man2/listen.2.html), silently capped by `net.core.somaxconn` (4096 by default since Linux 5.4, 128 before). Half-open connections are tracked separately.

When the accept queue is full, new connection attempts may be refused or ignored. Ignored ones are retried by the client after a timeout, so an overloaded or stalled accept loop shows up as latency spikes of a second or more that never appear in application metrics.

A TLS connection adds a handshake. TLS 1.3 needs one round trip, and [ALPN](https://www.rfc-editor.org/rfc/rfc7301) picks the application protocol (`h2` or `http/1.1`) inside it. Its 0-RTT mode sends data with the first flight, but that data [can be replayed by an attacker](https://www.rfc-editor.org/rfc/rfc8446#section-8), so accept it only for requests that are safe to run twice.

### Framing: finding where a message ends

TCP delivers an ordered stream of bytes, not messages. One `read()` may return half a request or two and a half. Every protocol on top of TCP therefore needs **framing**: a delimiter, a length prefix, or both.

HTTP/1.1 uses a blank line to end the header section, then either `Content-Length` or [chunked transfer coding](https://www.rfc-editor.org/rfc/rfc9112#section-7.1) for the body:

```http
POST /reports HTTP/1.1
Host: api.example.com
Content-Type: application/json
Content-Length: 33

{"from":"2023-01","to":"2023-06"}
```

HTTP/2 and HTTP/3 replace the text syntax with binary, length-prefixed frames. Framing is also a security boundary: when a proxy and the server behind it disagree about where one HTTP/1.1 request stops, an attacker can hide a second request inside the first. That is [request smuggling](https://www.rfc-editor.org/rfc/rfc9112#section-11.2).

After framing come deserialisation, authentication, business logic and serialisation. For small requests these can cost more CPU than the "real work", which is one reason binary encodings such as Protocol Buffers are common between services.

### Writing the response

`write()` copies data into the socket's send buffer and returns; the network drains it later. If the client reads slowly, the buffer fills and a non-blocking write accepts fewer bytes or fails with `EAGAIN`. A server that ignores this signal and keeps buffering in user space trades a slow client for a memory leak. Propagating the slowness back to the producer is **backpressure**, and every streaming path needs it.

## Protocol properties

Protocols differ along a handful of axes. Knowing them predicts most of the behaviour.

| Protocol | Unit | Reliable and ordered | Who can start a message | Multiplexing |
| :--- | :--- | :--- | :--- | :--- |
| UDP | Datagram | No | Either side | Application's job |
| TCP | Byte stream | Yes, one ordered stream | Either side | None |
| [QUIC](https://www.rfc-editor.org/rfc/rfc9000) | Many byte streams, optional datagrams | Yes, ordered per stream | Either side | Built in |
| HTTP/1.1 | Request and response messages | Via TCP | Client | One exchange at a time per connection |
| [HTTP/2](https://www.rfc-editor.org/rfc/rfc9113) | Frames on streams | Via TCP | Client | Many streams on one connection |
| [HTTP/3](https://www.rfc-editor.org/rfc/rfc9114) | Frames on QUIC streams | Via QUIC | Client | Many streams on one connection |
| [WebSocket](https://www.rfc-editor.org/rfc/rfc6455) | Messages | Via TCP (or an HTTP/2 or HTTP/3 stream) | Either side | None within one socket |

Other properties worth asking about:

- **Encoding.** Text formats (HTTP/1.1 headers, JSON) are easy to read and debug. Binary formats (HTTP/2 framing, Protocol Buffers) are smaller and cheaper to parse.
- **Duplex.** Full duplex lets both directions flow at once. Request/response over HTTP/1.1 uses a full-duplex transport in a take-turns way.
- **State.** HTTP is stateless by design; a database session is not. The more state a connection carries (transaction, prepared statements, subscriptions), the harder it is to share, balance or restart.

A **stateless service** keeps nothing between requests that another instance could not rebuild, so any instance can serve any request and instances can die freely. The state does not disappear. It moves into a database, a cache or a signed token.

## Connections are expensive, so share them

A new connection costs a round trip for TCP, at least one more for TLS, and then a period of TCP slow start. Reuse avoids all three.

### Reuse and multiplexing

- **HTTP/1.1** keeps connections open by default, but each connection handles one request at a time in practice. Pipelining is allowed, yet responses must come back in order, so one slow response blocks the rest. Browsers work around this by opening about [six connections per origin](https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/Connection_management_in_HTTP_1.x).
- **HTTP/2** interleaves many streams on one connection. The server limits concurrency with `SETTINGS_MAX_CONCURRENT_STREAMS`, which [the RFC recommends keeping at 100 or more](https://www.rfc-editor.org/rfc/rfc9113#section-6.5.2). Head-of-line blocking moves down a layer: one lost TCP segment stalls every stream until it is retransmitted.
- **HTTP/3** runs on QUIC, where loss on one stream does not stall the others.

Multiplexing changes the load picture too. A few long-lived HTTP/2 connections can carry most of your traffic, so a connection-level load balancer spreads it unevenly. Balancing per request needs a proxy that understands the protocol; see [load balancer architecture](./load-balancers-architecture.md).

Cheap streams are also an abuse surface. In the [HTTP/2 Rapid Reset attack](https://blog.cloudflare.com/technical-breakdown-http2-rapid-reset-ddos-attack/) (CVE-2023-44487, disclosed in October 2023), clients opened streams and cancelled them immediately, forcing server work without ever exceeding the concurrency limit. Servers now need to count resets, not just open streams.

### Database connection pooling

PostgreSQL uses [one server process per connection](https://www.postgresql.org/docs/current/connect-estab.html), so thousands of mostly idle connections are costly. A pool keeps a small number open and lends them out.

Size it from Little's law: concurrent connections in use equal throughput times the time each is held. At 500 transactions per second holding a connection for 10 ms, that is only 5 on average. A pool much larger than the database can run in parallel just moves the queue inside the database, where it is harder to see.

[PgBouncer](https://www.pgbouncer.org/features.html) sits between many clients and few server connections:

| Mode | Server connection is held for | What you give up |
| :--- | :--- | :--- |
| Session | The whole client session | Little, but also the least sharing |
| Transaction | One transaction | Session state: `SET`, `LISTEN`, session advisory locks, SQL-level `PREPARE` |
| Statement | One statement | Multi-statement transactions as well |

Transaction mode is the useful one and the one that surprises people. Protocol-level prepared statements, which many drivers use, work in it from PgBouncer 1.21 once `max_prepared_statements` is set ([changelog](https://www.pgbouncer.org/changelog.html)).

Keep transactions short. A handler that opens a transaction and then calls a slow third-party API holds a connection for the whole call, and a handful of those empties the pool.

### Proxies and sidecars

An L7 proxy terminates client connections and multiplexes their requests onto a smaller set of upstream connections. A **sidecar** is such a proxy deployed next to each service instance, so that TLS, retries, timeouts and telemetry are handled outside the application, in any language. Service meshes such as Linkerd and Istio are built this way. The price is an extra hop on each side of a call, more processes to run and upgrade, and one more place where timeouts must agree.

Kubernetes models this as [sidecar containers](https://kubernetes.io/docs/concepts/workloads/pods/sidecar-containers/) (stable since 1.33), which start before the application and stop after it. Istio also offers [ambient mode](https://istio.io/latest/blog/2024/ambient-reaches-ga/), a mesh without per-pod sidecars.

## Waiting without wasting threads

A typical request spends most of its life waiting for a network or disk. The I/O model decides what the server does meanwhile.

| Model | How waiting works | Cost | Seen in |
| :--- | :--- | :--- | :--- |
| Blocking, thread per request | The thread sleeps inside `read()` | A stack (often 8 MB of reserved address space on Linux) and context switches per waiting request | Classic servlet containers, PostgreSQL's process per connection |
| Readiness notification | Ask which sockets are ready, then do non-blocking I/O | One thread watches many thousands of sockets | `epoll`, `kqueue`: nginx, Node.js, Netty |
| Completion notification | Submit the operation, get told when it has finished | Fewer system calls; buffers must stay valid until completion | [`io_uring`](https://man7.org/linux/man-pages/man7/io_uring.7.html), Windows IOCP |
| Lightweight threads | Blocking-style code; the runtime parks the task and reuses the OS thread | Cheap stacks; the runtime must intercept blocking calls | Go goroutines, Java virtual threads, Erlang processes |

Three details matter in practice:

- **Readiness does not work for regular files.** Linux considers them always ready, and `epoll` [refuses to register them](https://man7.org/linux/man-pages/man2/epoll_ctl.2.html). Event-loop runtimes therefore hand file operations to a thread pool. libuv, under Node.js, uses [4 threads by default](https://docs.libuv.org/en/v1.x/threadpool.html) for all file system calls and DNS lookups through `getaddrinfo`, so a few slow disk reads can delay unrelated lookups.
- **An event loop must never block.** A synchronous call, a catastrophic regular expression or a large `JSON.parse` stalls every connection on that loop. `async` and `await` make asynchronous code readable; they do not move CPU work anywhere else.
- **`io_uring` has a security trade-off.** Google [disabled or restricted it](https://security.googleblog.com/2023/06/learnings-from-kctf-vrps-42-linux.html) on its production servers, ChromeOS and Android apps in 2023 after a run of kernel exploits, and some container sandboxes block it too.

Java's virtual threads became final in [JDK 21](https://openjdk.org/jeps/444). Until [JDK 24](https://openjdk.org/jeps/491), blocking inside a `synchronized` block pinned the carrier thread, which could stall an application that looked perfectly non-blocking.

Databases face the same choice. PostgreSQL 18 added an [asynchronous I/O subsystem](https://www.postgresql.org/docs/18/release-18.html) that lets a backend queue several reads, using worker processes or `io_uring` (`io_method`).

## Replying before the work is safe

Much of "make it faster" means acknowledging earlier. Each shortcut has a window in which acknowledged data can be lost.

| Layer | What the fast path does | What a crash can lose |
| :--- | :--- | :--- |
| Operating system | `write()` returns once data is in the page cache | Anything not yet written back, unless you call `fsync()` |
| PostgreSQL [`synchronous_commit = off`](https://www.postgresql.org/docs/current/wal-async-commit.html) | Commit returns before the WAL is flushed | Recent commits, within about three times `wal_writer_delay`. No corruption |
| [Streaming replication](https://www.postgresql.org/docs/current/warm-standby.html#SYNCHRONOUS-REPLICATION) (default) | Commit does not wait for a standby | Commits not yet shipped, if the primary is lost |
| Message producer without broker acknowledgement | Send and forget | Messages that never arrived |

These are fine choices when made on purpose: click tracking is not a payment ledger. PostgreSQL lets you set `synchronous_commit` per transaction, so both can live in one database. Also note that a failed `fsync()` is not safely retryable, because the kernel may already have dropped the dirty pages. PostgreSQL therefore [panics by default](https://www.postgresql.org/docs/current/runtime-config-error-handling.html) and recovers from its log.

## Getting results back to the client

Plain request/response is the right default: simple, cacheable, and easy to balance. It fits badly when the work takes longer than a sensible timeout, or when the server is the one with news.

### Accept now, finish later

For slow work, validate the request, store a job, and answer immediately with [`202 Accepted`](https://www.rfc-editor.org/rfc/rfc9110#section-15.3.3):

```http
HTTP/1.1 202 Accepted
Location: /reports/jobs/8f3c
Retry-After: 5
```

A worker picks the job up from a queue, and the client checks the status URL. The client can disconnect, the worker can be restarted, and load spikes turn into queue depth instead of timeouts.

The catch: a client that times out does not know whether the job was created. Let it send an idempotency key with the request and return the existing job for a repeated key. The [`Idempotency-Key` header](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/) is an IETF draft that describes this convention.

### Polling, long polling and streaming

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    Note over C,S: Polling
    C->>S: GET status
    S-->>C: pending
    C->>S: GET status
    S-->>C: done
    Note over C,S: Long polling
    C->>S: GET status
    Note over S: Hold until there is news or a timeout
    S-->>C: done
    Note over C,S: Server-sent events
    C->>S: GET events
    S-->>C: event 1
    S-->>C: event 2
    S-->>C: event 3
```

- **Short polling** asks on a timer. It is trivial and works everywhere, but latency is up to one interval and most answers are "nothing yet". Back off, add jitter, and honour `Retry-After`.
- **Long polling** holds the request open until there is something to say, then the client asks again. Latency is low with ordinary HTTP. The server holds an open request per client, and it needs a timeout shorter than every proxy in the path. [RFC 6202](https://www.rfc-editor.org/rfc/rfc6202) records the known pitfalls.
- **Server-sent events (SSE)** keep one response open and write events into it as `text/event-stream`. The browser's `EventSource` [reconnects on its own](https://html.spec.whatwg.org/multipage/server-sent-events.html) and sends the last event ID it saw, so the server can resume.

A minimal SSE endpoint in Node.js:

```js
import { createServer } from "node:http";

createServer((req, res) => {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "X-Accel-Buffering": "no", // ask nginx not to buffer the stream
  });

  let id = Number(req.headers["last-event-id"] ?? 0);
  const tick = setInterval(() => {
    id += 1;
    res.write(`id: ${id}\ndata: ${JSON.stringify({ at: Date.now() })}\n\n`);
  }, 5000);

  req.on("close", () => clearInterval(tick));
}).listen(8080);
```

The traps are mostly in the middle of the network:

- Over HTTP/1.1, each stream occupies one of the browser's six connections per origin, [shared across tabs](https://developer.mozilla.org/en-US/docs/Web/API/EventSource). HTTP/2 removes the practical limit.
- Proxies that buffer responses delay events. nginx buffers by default and honours [`X-Accel-Buffering: no`](https://nginx.org/en/docs/http/ngx_http_proxy_module.html).
- Idle timeouts cut quiet streams. The defaults are 60 seconds for both nginx's `proxy_read_timeout` and an [AWS Application Load Balancer](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-load-balancer-attributes.html). Send a comment line (`: ping`) as a heartbeat.
- Every deploy drops every stream. Clients reconnect at once unless you spread them out.

### WebSockets and beyond

A [WebSocket](https://www.rfc-editor.org/rfc/rfc6455) starts as an HTTP request, upgrades, and becomes a two-way message channel. It also runs over [HTTP/2](https://www.rfc-editor.org/rfc/rfc8441) and [HTTP/3](https://www.rfc-editor.org/rfc/rfc9220) where both ends support that. You gain server push and cheap client messages. You lose HTTP's request-level machinery: status codes per message, caching, and ordinary per-request balancing. Reconnection, heartbeats, authorisation expiry and message replay are yours to build.

[WebTransport](https://developer.mozilla.org/en-US/docs/Web/API/WebTransport_API) offers multiple streams and unreliable datagrams over HTTP/3, and has worked across the major browser engines since March 2026. Older browsers still need a fallback.

For server-to-server notifications, a **webhook** reverses the roles: the producer calls the consumer's URL. The consumer must verify the signature, answer quickly, and expect retries and duplicates.

### Choosing

| Need | Start with |
| :--- | :--- |
| Result within normal timeouts | Request/response |
| Slow job, client can check back | `202` plus polling |
| One-way updates to a browser | SSE |
| Frequent messages both ways | WebSocket |
| Notify another company's server | Webhook |
| Client is often offline | Store the events and let it sync from a cursor |

"Push" always needs a connected, listening client that can keep up. If that is not guaranteed, persist first and treat the push as a hint to go and fetch.

## Decoupling services with a broker

When one event must trigger several things, calling each service in turn couples them all. The caller waits for the slowest, and availability multiplies: five synchronous dependencies at 99.9% each give about 99.5% at best.

With publish/subscribe the producer records the event once, and consumers take it at their own pace.

```mermaid
flowchart LR
    API["Order service"] --> T[("Topic: order-placed")]
    T --> E["Email consumer"]
    T --> S["Search indexer"]
    T --> B["Billing consumer"]
    B -->|repeated failures| DLQ[("Dead-letter queue")]
```

Two shapes are often confused:

- A **queue** hands each message to one worker. Use it to spread a pile of jobs.
- A **topic** delivers each message to every subscribing group. Use it to announce facts.

Kafka does both with consumer groups over partitioned logs, and consumers [pull from the broker](https://kafka.apache.org/documentation/#design), which gives them natural backpressure. Since 4.2, [share groups](https://kafka.apache.org/blog/2026/02/17/apache-kafka-4.2.0-release-announcement/) add queue-style consumption that is not tied to partition count. Brokers that push need an explicit limit on unacknowledged messages instead.

Decoupling has a bill:

- **Duplicates.** With at-least-once delivery, a consumer that crashes after doing the work but before acknowledging will see the message again. Make handlers idempotent. "Exactly once" guarantees stop at the broker's own boundary; your email provider has not signed up to them.
- **Loss.** Some channels do not retry at all. [Redis Pub/Sub is at-most-once](https://redis.io/docs/latest/develop/pubsub/): a disconnected subscriber never sees the message.
- **Ordering.** Usually guaranteed only within a partition or key, and retries can reorder even that.
- **Dual writes.** Saving to the database and then publishing can fail between the two. The [transactional outbox](https://microservices.io/patterns/data/transactional-outbox.html) writes the event into a table in the same transaction and publishes it from there.
- **Visibility.** There is no single stack trace. Carry a trace ID in every message, and alert on consumer lag and dead-letter depth.

## References

- [RFC 9110: HTTP Semantics](https://www.rfc-editor.org/rfc/rfc9110), [RFC 9112: HTTP/1.1](https://www.rfc-editor.org/rfc/rfc9112), [RFC 9113: HTTP/2](https://www.rfc-editor.org/rfc/rfc9113), [RFC 9114: HTTP/3](https://www.rfc-editor.org/rfc/rfc9114)
- [RFC 8446: TLS 1.3](https://www.rfc-editor.org/rfc/rfc8446), [RFC 9000: QUIC](https://www.rfc-editor.org/rfc/rfc9000)
- [`listen(2)`](https://man7.org/linux/man-pages/man2/listen.2.html), [`epoll_ctl(2)`](https://man7.org/linux/man-pages/man2/epoll_ctl.2.html), [`io_uring(7)`](https://man7.org/linux/man-pages/man7/io_uring.7.html)
- [PostgreSQL: Asynchronous Commit](https://www.postgresql.org/docs/current/wal-async-commit.html)
- [PgBouncer feature matrix](https://www.pgbouncer.org/features.html)
- [WHATWG HTML: Server-sent events](https://html.spec.whatwg.org/multipage/server-sent-events.html)
- [Apache Kafka design](https://kafka.apache.org/documentation/#design)
