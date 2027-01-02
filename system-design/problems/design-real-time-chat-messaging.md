---
title: "Design Real-Time Chat and Messaging"
description: "A WhatsApp/Discord-scale chat design — WebSocket connection management, per-conversation ordering, hybrid fan-out, presence, multi-device sync, and the failure modes you actually have to plan for."
date: 2026-10-01
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", "real-time", "messaging"]
---
# Design Real-Time Chat and Messaging

A design for real-time chat at the scale of [WhatsApp](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/), [Slack](https://slack.engineering/real-time-messaging/), and [Discord](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server) — sub-second delivery to hundreds of millions of devices, no message loss, and stable per-conversation ordering — built around three deliberate trade-offs: WebSocket transport with stateful gateways, at-least-once delivery with client deduplication, and a hybrid fan-out that picks direct-push or queue-backed delivery per conversation size.

```mermaid
%% Diagram: High-Level Architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Clients["Clients<br/>Mobile + Web + Desktop"]
    EDGE["Edge<br/>GeoDNS + L7 LB + TLS"]
    WS["WebSocket Gateways<br/>(stateful, sharded)"]
    MSG["Message Service<br/>ordering + persistence"]
    PRES["Presence Service<br/>heartbeat + pub/sub"]
    SYNC["Sync Service<br/>offline replay"]
    KAFKA["Kafka<br/>fan-out + replay log"]
    FANOUT["Fan-out Workers<br/>large groups"]
    PUSH["Push Gateway<br/>APNs + FCM"]
    STATE["State Stores<br/>Redis + ScyllaDB + PostgreSQL + S3"]

    Clients --> EDGE --> WS
    WS <--> MSG
    WS <--> PRES
    WS <--> SYNC
    MSG --> KAFKA --> FANOUT
    FANOUT --> WS
    FANOUT --> PUSH
    MSG --> STATE
    PRES --> STATE
    SYNC --> STATE
```

*Stateful WebSocket gateways front a message service that orders and persists each conversation. Small groups are pushed to directly, large ones go through Kafka, and offline devices catch up by replaying.*

## Mental model

A real-time chat system has to satisfy three constraints at once:

- **Low latency:** messages appear within a few hundred milliseconds.
- **Reliable delivery:** no message is lost across crashes, network partitions or offline clients.
- **Stable ordering:** every participant sees the same sequence per conversation, with no rewinding on reconnect.

Two ideas explain most of the design.

**The message service is the truth, not the network.** A send is not complete when the WebSocket frame leaves the sender; it is complete when the message has a server-assigned sequence number and is durable. Everything before that is optimistic UI. Everything after is replayable.

**Conversations, not users, are the unit of consistency.** Ordering is per conversation, so unrelated conversations need no shared clock. Two devices of one user can disagree about what they have seen and reconcile against the per-conversation cursor on reconnect.

The choices that follow from this:

| Decision           | Choice                          | Why                                                                                                                |
| ------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Transport          | WebSocket over TLS              | Full-duplex, low-overhead frames after a single HTTP/1.1 upgrade ([RFC 6455](https://datatracker.ietf.org/doc/html/rfc6455)) |
| Delivery semantics | At-least-once + client dedup    | Deduplicating on a stable `messageId` is much simpler than exactly-once delivery to a phone                        |
| Ordering           | Server-assigned sequence numbers per conversation | One authority per conversation sidesteps the ordering problems of unsynchronised clocks that [Lamport](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) described |
| Fan-out            | Hybrid                          | Direct push for small groups, queue-backed fan-out for large channels                                              |
| Presence           | Heartbeat + Redis pub/sub       | Ephemeral, rebuilt on connect, tolerates lost updates                                                              |
| Offline sync       | Per-device sequence cursor      | Replay from the message store; no per-device server queue to manage                                                |

The price: a server sits on the critical path for ordering (no peer-to-peer), clients must deduplicate, presence is a few seconds stale, and durable logs and replicated stores cost more than fire-and-forget.

## Requirements

### Functional Requirements

| Requirement               | Priority | Notes                                         |
| ------------------------- | -------- | --------------------------------------------- |
| 1:1 direct messaging      | Core     | Private conversations between two users       |
| Group messaging           | Core     | Up to ~1000 members per group                 |
| Sent / delivered receipts | Core     | Per-recipient state on each message           |
| Typing indicators         | Core     | Bursty, ephemeral, lossy-by-design            |
| Online/offline presence   | Core     | Show user availability status                 |
| Offline message delivery  | Core     | Queue and deliver when user reconnects        |
| Multi-device sync         | Core     | Same account on phone + tablet + web simultaneously |
| Message history sync      | Core     | Retrieve past messages across devices         |
| Read receipts             | Extended | Per-conversation watermark                    |
| Media attachments         | Extended | Images, videos, files (out of detailed scope) |
| End-to-end encryption     | Extended | Signal Double Ratchet for 1:1; Sender Keys or MLS for groups |

### Non-Functional Requirements

| Requirement              | Target                        | Rationale                                           |
| ------------------------ | ----------------------------- | --------------------------------------------------- |
| Availability             | 99.99% (≤52 min/year)         | Communication is critical; failover must be seamless. |
| Message delivery latency | p99 < 500ms intra-region      | Required for "real-time feel".                      |
| Message durability       | 99.9999% (six nines)          | A lost message is a product-killing bug.            |
| Offline sync time        | < 5s for 1000 missed messages | Fast reconnection on flaky mobile networks.         |
| Concurrent connections   | 10M per region                | 50M globally across regions, per the estimate below. |
| Message retention        | 30 days default, configurable | Storage cost vs. user expectations.                 |

### Scale Estimation

**Users:**

- Monthly Active Users (MAU): 500M
- Daily Active Users (DAU): 200M (40% of MAU)
- Peak concurrent connections: 50M (25% of DAU)

**Traffic:**

- Messages per user per day: 50 (mix of 1:1 and group)
- Daily messages: 200M × 50 = 10B/day
- Peak messages per second: 10B / 86,400 × 3 (peak multiplier) ≈ 350K msgs/sec

**Storage:**

- Average message size: 500 bytes (text + metadata)
- Daily storage: 10B × 500B = 5TB/day
- 30-day retention: 150TB
- With 3× replication: 450TB

**Connections:**

- WebSocket connections per gateway pod: ~500K (memory-bound; the kernel can do more — WhatsApp [reportedly ran ~2M concurrent TCP connections per server](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/) on tuned FreeBSD/Erlang, then dialed back to ~1M for headroom).
- Gateway pods needed: 50M / 500K = 100 minimum
- With 2× redundancy and burst headroom: 200 pods

## Design Paths

Three viable architectures sit at different points on the latency-vs-fan-out spectrum.

### Path A — Connection-centric (server-routed)

Every gateway holds a `user_id → connection_id` map; the message service does direct RPC into the recipient's gateway.

```mermaid
%% Diagram: Direct Push Delivery Sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant A as User A
    participant GA as Gateway A
    participant MSG as Message Service
    participant DB as Message Store
    participant GB as Gateway B
    participant B as User B

    A->>GA: send(msg, clientId)
    GA->>MSG: route(msg)
    MSG->>MSG: dedup by clientId
    MSG->>DB: persist with seq + ts
    MSG-->>GA: ack(seq, ts)
    GA-->>A: ack(seq, ts)
    MSG->>GB: deliver(msg)
    GB->>B: push via WebSocket
    B->>GB: delivered receipt
    GB->>MSG: status DELIVERED
    MSG->>GA: forward receipt
    GA->>A: status DELIVERED
```

*Direct push: sender → gateway → message service → recipient's gateway → recipient. Sequence numbers and dedup happen in the message service before the ack returns.*

**Best when:**

- Latency is the dominant requirement.
- Group sizes are bounded (say, < 500 members).
- Strong per-conversation ordering is required and cross-region traffic is moderate.

**Trade-offs:**

- Lowest possible latency; the path is one RPC hop.
- Simple mental model.
- Strong per-conversation ordering — the message service serializes writes.
- Gateway state management complexity: graceful drain, connection migration on shutdown.
- Limited group size — fan-out cost is borne synchronously by the message service.

**Real-world parallel:** WhatsApp [scaled long-running TCP connections](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/) on FreeBSD/Erlang to ~1–2M connections per box, with messages routed directly between connection-holding nodes.

### Path B — Queue-centric (async fan-out)

Messages get persisted, then published to a partitioned log; fan-out workers consume and deliver.

```mermaid
%% Diagram: Kafka Fan-out Architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Publish
        SENDER["Sender"]
        GW1["Gateway"]
        MSG["Message Service"]
    end

    subgraph Queue
        KAFKA["Kafka topic<br/>partitioned by conversation_id"]
    end

    subgraph Subscribe
        FO1["Fan-out Worker 1"]
        FO2["Fan-out Worker 2"]
        FOn["Fan-out Worker N"]
    end

    subgraph Deliver
        GW2["Gateway pool"]
        PUSH["Push Gateway<br/>APNs + FCM"]
        RECIP["Recipients"]
    end

    SENDER --> GW1 --> MSG --> KAFKA
    KAFKA --> FO1 & FO2 & FOn
    FO1 & FO2 & FOn --> GW2 --> RECIP
    FO1 & FO2 & FOn --> PUSH
```

*Queue-centric fan-out: messages land in a Kafka topic partitioned by conversation_id; workers consume partitions and push to gateways and APNs/FCM. Decouples ingest from delivery for replay and back-pressure.*

**Best when:**

- Very large groups or channels (1,000+ members).
- Geographic distribution across regions.
- 100–500ms extra latency is acceptable.
- You need replay and audit (e.g., compliance, analytics).

**Trade-offs:**

- Handles large fan-out efficiently and back-pressure flows naturally through partition lag.
- Built-in replay capability; consumers can rewind.
- Better failure isolation — a slow consumer affects one partition, not the whole gateway pool.
- Higher latency: the queue hop adds tens to hundreds of milliseconds.
- More moving parts (Kafka itself is a system to operate).
- Ordering only holds within a partition, so the partition key matters.

**A counter-example worth knowing:** heavy Kafka use does not imply Kafka fan-out for chat. Slack runs a [Kafka platform at ~6.5 Gbps peak across 10 clusters and ~700 TB](https://slack.engineering/building-self-driving-kafka-clusters-using-open-source-components/), and that write-up lists jobs, logging, billing and analytics among its uses. Its [real-time messaging post](https://slack.engineering/real-time-messaging/) describes channel fan-out through in-memory Channel Servers (assigned by consistent hashing) and Gateway Servers that hold the WebSocket sessions.

### Path C — Hybrid (push for small, pull for large)

Pick per message based on conversation size.

```mermaid
%% Diagram: Hybrid Fan-out Decision
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    MSG["Message Service<br/>incoming send"]

    MSG --> CHECK{"Conversation<br/>member count"}

    CHECK -->|"< ~100 members"| PUSH["Direct Push<br/>synchronous gateway RPC"]
    CHECK -->|">= ~100 members"| QUEUE["Async Fan-out<br/>publish to Kafka"]

    PUSH --> GW1["Recipient gateways"] --> U1["Online users"]
    PUSH --> OFF1["Offline -> push notification"]

    QUEUE --> KAFKA["Kafka topic"] --> FANOUT["Fan-out workers<br/>batch + paginate members"]
    FANOUT --> GW2["Recipient gateways"] --> U2["Online users"]
    FANOUT --> OFF2["Offline -> push notification"]
```

*Hybrid fan-out: a single threshold (around 100 members) routes between direct push and queue-backed fan-out so most 1:1 and small-group traffic stays on the fast path.*

**Best when:**

- Mix of 1:1, small groups, and large channels (most consumer messengers).
- You need to balance latency for the common case against back-pressure for the long tail.
- Some conversations have celebrity-level fan-out.

**Trade-offs:**

- Optimal latency for the common case (1:1 and small groups stay on direct push).
- Scales to large channels without overwhelming the message service.
- Two code paths to operate and observe.
- The threshold (~50–100 members) needs tuning against actual gateway CPU and tail latency.
- Slightly inconsistent delivery timing across conversation sizes.

**Real-world parallel:** Discord uses a different mechanism but the same idea — every guild runs as a single Elixir [`GenServer`](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users) that fans out via [BEAM message passing through the Manifold library](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users). For huge guilds Discord [added Passive Sessions](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server), which made fan-out work about 90% cheaper in large servers by not sending everything to inactive connections, and Relays, which split the remaining fan-out across processes. Neither post describes Kafka on the chat-message path.

### Path comparison

The latencies here are design estimates, not measurements.

| Factor              | Connection-Centric | Queue-Centric | Hybrid                  |
| ------------------- | ------------------ | ------------- | ----------------------- |
| Latency (p50)       | 50–100ms           | 100–300ms     | 50–300ms                |
| Max group size      | ~500               | unbounded     | unbounded               |
| Ordering guarantee  | per-conversation   | per-partition | per-conversation        |
| Failure isolation   | gateway-level      | partition-level | mixed                 |
| Replay              | weak               | native        | mixed                   |

### Why this article picks Path C

The hybrid covers everything from 1:1 to large channels, and it forces the interesting problems into the open: threshold tuning, ordering across two delivery paths, and hot conversations.

## High-Level Design

Four services carry the design: the gateway, message, presence and sync services.

### WebSocket Gateway

The gateway terminates client connections and routes everything else.

```mermaid
%% Diagram: Sharded WebSocket Gateway Architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph EDGE["Edge tier"]
        GEO["GeoDNS"]
        L7["L7 LB<br/>TLS termination"]
    end

    subgraph RING["Consistent-hash ring (by user_id)"]
        GW1["Gateway pod 1<br/>in-mem conn map"]
        GW2["Gateway pod 2<br/>in-mem conn map"]
        GW3["Gateway pod N<br/>in-mem conn map"]
    end

    subgraph STATE["Shared state"]
        RMAP[("Redis<br/>user:conn:* set<br/>conn:* hash")]
        RPUB[("Redis pub/sub<br/>cross-gateway routing")]
    end

    Client["Client<br/>WebSocket + resume token"] --> GEO --> L7
    L7 -->|"sticky by JWT sub"| GW1
    L7 -->|"sticky by JWT sub"| GW2
    L7 -->|"sticky by JWT sub"| GW3

    GW1 <--> RMAP
    GW2 <--> RMAP
    GW3 <--> RMAP

    GW1 <--> RPUB
    GW2 <--> RPUB
    GW3 <--> RPUB

    GW1 -.->|"drain signal<br/>before deploy"| Client
```

*An L7 load balancer routes by user onto stateful gateway pods. The connection directory lives in Redis, and cross-pod messages travel over pub/sub.*

**Responsibilities:**

- WebSocket connection lifecycle (upgrade, heartbeat, drain, close).
- Authentication and session validation.
- Routing client → service and service → client.
- Presence event broadcasting on connect/disconnect.
- Graceful drain on rolling deploys (notify clients to reconnect with a hint of which gateway to try next).

**Design decisions:**

| Decision               | Choice                            | Rationale                                                                                                |
| ---------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Protocol               | WebSocket over TLS ([RFC 6455](https://datatracker.ietf.org/doc/html/rfc6455)) | Full-duplex; minimum 2-byte frame header server→client, 6 bytes client→server (mandatory mask, [§5.3](https://datatracker.ietf.org/doc/html/rfc6455#section-5.3)). |
| Session affinity       | Consistent hashing by `user_id`, sticky at the L7 LB by JWT `sub` (or a `srv_id` cookie for browser fallbacks) | Predictable routing simplifies presence and per-user state. Cookie-based stickiness avoids the NAT/VPN clumping that pure source-IP hashing causes. |
| Cross-pod delivery     | Redis pub/sub (or gRPC) keyed by `connection_id` | A message for a user on another pod is looked up in Redis and routed there in one hop. Redis pub/sub is [at-most-once](https://redis.io/docs/latest/develop/pubsub/), so it is only a fast path: acks and sync cover what it drops. |
| Heartbeat              | 30s ping/pong ([RFC 6455 §5.5.2](https://datatracker.ietf.org/doc/html/rfc6455#section-5.5.2))   | Balance between detection speed and battery drain. Browser JavaScript cannot send ping frames, so web clients send an application-level `heartbeat` message. |
| Connection timeout     | 90s (3 missed heartbeats)         | Survives short cell handovers without dropping the session.                                              |
| Max connections / pod  | ~500K                             | Memory-bound (~few KB per connection); kernel can do more after `sysctl` tuning.                         |
| Resume token           | Opaque, short-TTL                 | Allows fast reconnect to the same logical session without re-establishing presence subscriptions.        |
| Fallback transport     | Long-poll receive + HTTP POST send | Some corporate proxies/firewalls block the WebSocket upgrade. |

**Scaling approach:**

- Horizontal scaling with consistent hashing.
- User → gateway mapping stored in Redis with short TTL.
- Graceful drain: send `connection.drain` with a 30s deadline; clients reconnect during the window.

> [!IMPORTANT]
> Gateway pods are stateful in memory but stateless on disk. Treat the in-memory `connection_id → user_id` map as a cache of Redis. If a pod dies, clients reconnect, repopulate the map, and the system keeps moving — there is no on-disk state to recover.

> [!NOTE]
> The capability-negotiation pattern from [IRCv3 `CAP LS 302`](https://ircv3.net/specs/extensions/capability-negotiation.html) and [labeled responses](https://ircv3.net/specs/extensions/labeled-response) is worth borrowing for the handshake: advertise feature flags up front, let clients opt into typing tags / read receipts / batched chat history, and correlate every request with a server response via an explicit `label`. It avoids version-skew bugs as the protocol grows.

### Message Service

The message service is the linearization point per conversation. Everything else can be eventually consistent; this cannot.

**State per message:**

```ts title="message.ts"
interface Message {
  messageId: string         // UUID, client-generated for idempotency
  conversationId: string    // 1:1 or group conversation
  senderId: string
  content: MessageContent
  timestamp: number         // server-assigned epoch millis
  sequenceNumber: number    // per-conversation monotonic (JSON- and IndexedDB-safe)
  status: MessageStatus     // on clients, derived from receipt watermarks
  expiresAt?: number        // optional TTL
}

interface MessageContent {
  type: "text" | "image" | "file" | "location"
  text?: string
  mediaUrl?: string
  metadata?: Record<string, unknown>
}

type MessageStatus = "PENDING" | "SENT" | "DELIVERED" | "READ" | "FAILED" // FAILED is client-only
```

**Message flow on send:**

1. **Receive** — gateway forwards `message.send` with the client-generated `messageId`.
2. **Validate** — sender membership, rate limits, content checks.
3. **Deduplicate** — look up `messageId` in the recent-message Redis cache; a retry gets the original ack.
4. **Sequence + persist** — assign the sequence number and write to ScyllaDB with a server timestamp, both under the conversation's lock so two retries cannot race.
5. **Acknowledge** — return `(sequenceNumber, timestamp)` to the sender.
6. **Route** — direct push or Kafka, based on member count.
7. **Fan-out** — distribute to recipient gateways and the push gateway.

### Presence Service

Presence is intentionally low-fidelity. The service holds heartbeat-derived TTL state in Redis and broadcasts deltas via pub/sub. The conceptual model — "online" as a TTL-bounded subscription, with deltas pushed to subscribers — is the same one [XMPP RFC 6121 §3](https://datatracker.ietf.org/doc/html/rfc6121#section-3) defines for presence subscriptions, just realised with Redis instead of XML stanzas.

```mermaid
%% Diagram: Presence Pipeline Sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant GW as Gateway
    participant R as Redis (Presence + Pub/Sub)
    participant SGW as Subscriber Gateways
    participant SC as Subscribed Clients

    loop Every 30s
        C->>GW: heartbeat
        GW->>R: HSET presence:user, EXPIRE 120s
    end

    C->>GW: typing.start / going offline
    GW->>R: Update, PUBLISH on change only
    R-->>SGW: delta on the user's channel
    SGW->>SGW: filter by subscribed users
    SGW-->>SC: push presence.update / typing.update

    Note over R: Client misses heartbeats -> 120s TTL expires
    R-->>SGW: keyspace notification (expired)
    SGW-->>SC: offline broadcast
```

*Presence pipeline: heartbeat → Redis TTL → pub/sub fan-out to subscriber gateways. No explicit "offline" message is required when the client just goes away; because the whole key expires, last-seen has to be stored separately if you show it.*

**Design decisions:**

- **No persistence for status** — presence is reconstructed from heartbeats. Last-seen is the exception: write it somewhere durable (for example `users.last_active_at`).
- **TTL-based** — keys auto-expire, taking any field in the hash with them.
- **Expiry events are not a timer** — [keyspace notifications](https://redis.io/docs/latest/develop/pubsub/keyspace-notifications/) are off by default, fire when Redis actually deletes the key (which can lag the TTL), and are node-local in Redis Cluster.
- **Publish transitions, not heartbeats** — 50M connections beating every 30 s is about 1.7M heartbeats a second; only online/offline changes should leave the presence store.
- **Pub/sub distribution** — a channel per user, subscribed to by the gateways that hold that user's contacts. In Redis Cluster, classic `PUBLISH` is broadcast to every node; [sharded pub/sub](https://redis.io/docs/latest/develop/pubsub/#sharded-pubsub) (Redis 7+) keeps each channel on one shard.
- **Throttled** — at most one presence update per user per second; typing indicators capped at one event per second.

**Data structures:**

```ts title="presence.ts"
interface UserPresence {
  userId: string
  status: "online" | "away" | "offline"
  lastSeen: number          // epoch millis
  deviceType: "mobile" | "web" | "desktop"
  typingIn?: string         // conversationId if typing
  typingExpires?: number    // auto-clear after 5s
}
```

**Presence subscription:**

- Users subscribe to presence of their contacts on connect.
- Changes broadcast via Redis pub/sub channels keyed by `user_id`.
- Gateways filter and forward to the relevant connected clients.

> [!NOTE]
> [LinkedIn's presence platform](https://www.linkedin.com/blog/engineering/product-design/now-you-see-me-now-you-dont-linkedins-real-time-presence-platf) sits at the same conceptual point — persistent connections, a distributed K/V store for heartbeats, an Akka actor per online member, and status changes delivered in under 200ms at p99. They explicitly smooth out connection flapping on lossy mobile networks; design for that early.

### Sync Service

The sync service replays missed messages on reconnect. It is the boring but load-bearing service nobody talks about.

**Sync protocol:**

- Each device maintains `(conversationId → lastSequenceNumber)` locally.
- On reconnect, the device sends the list to the sync service.
- The service returns all messages with `sequenceNumber > lastSequenceNumber` per conversation.
- The client merges into its local store, deduplicating by `messageId`.

**Pagination:**

- Default page size: 50 messages.
- Cursor: `(conversationId, sequenceNumber)`.
- Bidirectional — forward (newer) and backward (older) fetching for history scrubbing.

```ts title="sync.ts" collapse={1-15}
class SyncService {
  async syncConversations(
    userId: string,
    syncState: Array<{ conversationId: string; lastSequence: number }>,
  ): Promise<SyncResponse> {
    const results: ConversationSync[] = []

    for (const { conversationId, lastSequence } of syncState) {
      const isMember = await this.checkMembership(userId, conversationId)
      if (!isMember) continue

      const messages = await this.messageStore.getMessagesAfter(conversationId, lastSequence, 100)
      const conversation = await this.conversationStore.get(conversationId)

      results.push({
        conversationId,
        messages,
        hasMore: messages.length === 100,
        lastSequence:
          messages.length > 0 ? messages[messages.length - 1].sequenceNumber : lastSequence,
        unreadCount: await this.getUnreadCount(userId, conversationId),
      })
    }

    const newConversations = await this.getNewConversations(userId, syncState)

    return { conversations: results, newConversations, serverTime: Date.now() }
  }
}
```

The loop is sequential for clarity. A user with hundreds of conversations needs bounded concurrency here, or the 5 s sync target is gone.

## API Design

### WebSocket protocol

#### Connection handshake

```text title="connect.txt"
wss://chat.example.com/ws?token={jwt}&device_id={uuid}
```

Query strings often end up in access logs, so make this token short-lived and single-purpose.

**Initial server → client message:**

```json title="connected.json"
{
  "type": "connected",
  "connectionId": "conn_abc123",
  "serverTime": 1706886400000,
  "heartbeatInterval": 30000,
  "resumeToken": "resume_xyz789"
}
```

#### Client → server messages

**Send Message:**

```json title="send.json"
{
  "type": "message.send",
  "id": "req_001",
  "payload": {
    "messageId": "msg_uuid_client_generated",
    "conversationId": "conv_abc123",
    "content": { "type": "text", "text": "Hello, world!" }
  }
}
```

**Typing Indicator:**

```json title="typing.json"
{
  "type": "typing.start",
  "payload": { "conversationId": "conv_abc123" }
}
```

**Mark Read:**

```json title="read.json"
{
  "type": "message.read",
  "payload": {
    "conversationId": "conv_abc123",
    "upToSequence": 1542
  }
}
```

**Delivery ack** (this is what turns `SENT` into `DELIVERED`):

```json title="delivery-ack.json"
{
  "type": "message.delivered",
  "payload": { "conversationId": "conv_abc123", "upToSequence": 1544 }
}
```

**Heartbeat:**

```json title="heartbeat.json"
{
  "type": "heartbeat",
  "timestamp": 1706886400000
}
```

#### Server → client messages

**Acknowledgment:**

```json title="ack.json"
{
  "type": "message.ack",
  "id": "req_001",
  "payload": {
    "messageId": "msg_uuid_client_generated",
    "sequenceNumber": 1543,
    "timestamp": 1706886400123
  }
}
```

**New message:**

```json title="new.json"
{
  "type": "message.new",
  "payload": {
    "messageId": "msg_xyz789",
    "conversationId": "conv_abc123",
    "senderId": "user_456",
    "content": { "type": "text", "text": "Hi there!" },
    "sequenceNumber": 1544,
    "timestamp": 1706886401000
  }
}
```

**Delivery receipt:**

```json title="delivered.json"
{
  "type": "message.delivery_receipt",
  "payload": {
    "conversationId": "conv_abc123",
    "deliveredUpToSequence": 1544,
    "deliveredTo": "user_456",
    "timestamp": 1706886402000
  }
}
```

**Read receipt:**

```json title="read-receipt.json"
{
  "type": "message.read_receipt",
  "payload": {
    "conversationId": "conv_abc123",
    "readUpToSequence": 1544,
    "readBy": "user_456",
    "timestamp": 1706886403000
  }
}
```

**Presence update:**

```json title="presence.json"
{
  "type": "presence.update",
  "payload": { "userId": "user_456", "status": "online", "typingIn": null }
}
```

**Typing update:**

```json title="typing-update.json"
{
  "type": "typing.update",
  "payload": {
    "conversationId": "conv_abc123",
    "userId": "user_456",
    "isTyping": true
  }
}
```

### REST API

#### Sync messages (offline recovery)

`POST /api/v1/sync`

```json title="sync-req.json"
{
  "conversations": [
    { "conversationId": "conv_abc", "lastSequence": 1500 },
    { "conversationId": "conv_xyz", "lastSequence": 2300 }
  ],
  "limit": 100
}
```

```json title="sync-resp.json"
{
  "conversations": [
    {
      "conversationId": "conv_abc",
      "messages": [
        {
          "messageId": "msg_001",
          "senderId": "user_123",
          "content": { "type": "text", "text": "Hello" },
          "sequenceNumber": 1501,
          "timestamp": 1706886400000
        }
      ],
      "hasMore": false
    }
  ],
  "serverTime": 1706886500000
}
```

#### Create conversation

`POST /api/v1/conversations`

```json title="create-conversation.json"
{ "type": "direct", "participantIds": ["user_456"] }
```

#### Create group

`POST /api/v1/groups`

```json title="create-group.json"
{
  "name": "Project Team",
  "participantIds": ["user_456", "user_789"],
  "settings": {
    "onlyAdminsCanPost": false,
    "allowMemberInvites": true
  }
}
```

#### Message history

`GET /api/v1/conversations/{id}/messages?before={sequence}&limit=50`

### Error responses

| Code | Error                    | When                         |
| ---- | ------------------------ | ---------------------------- |
| 400  | `INVALID_MESSAGE`        | Message format invalid       |
| 401  | `UNAUTHORIZED`           | Invalid or expired token     |
| 403  | `FORBIDDEN`              | Not a member of conversation |
| 404  | `CONVERSATION_NOT_FOUND` | Conversation doesn't exist   |
| 409  | `DUPLICATE_MESSAGE`      | `messageId` reused with a different payload (an identical retry gets the original ack) |
| 429  | `RATE_LIMITED`           | Too many messages            |

```json title="rate-limited.json"
{
  "error": "RATE_LIMITED",
  "message": "Message rate limit exceeded",
  "retryAfter": 5,
  "limit": "100 messages per minute"
}
```

## Data Modeling

### Message storage (ScyllaDB)

Per-conversation time-series access dominates the workload, so we partition by `conversation_id` and cluster by `sequence_number`.

```sql title="messages.cql"
CREATE TABLE messages (
    conversation_id UUID,
    sequence_number BIGINT,
    message_id UUID,
    sender_id UUID,
    content_type TEXT,
    content_text TEXT,
    content_media_url TEXT,
    timestamp TIMESTAMP,
    expires_at TIMESTAMP,
    PRIMARY KEY ((conversation_id), sequence_number)
) WITH CLUSTERING ORDER BY (sequence_number DESC);
```

**Why ScyllaDB:**

- Time-series-friendly partitioning matches the access pattern.
- Shard-per-core C++ runtime — no JVM GC pauses.
- Linear horizontal scaling.
- Discord migrated from Cassandra to ScyllaDB and reported [p99 historical-fetch latency dropping from 40–125ms to a steady 15ms](https://discord.com/blog/how-discord-stores-trillions-of-messages), with inserts dropping from 5–70ms to a steady 5ms — and the cluster collapsing from 177 Cassandra nodes to 72 ScyllaDB nodes.

**Partitioning rules of thumb:**

- ScyllaDB defaults to a 1000MB partition warning threshold. [ScyllaDB's data-modeling post](https://www.scylladb.com/2024/11/05/making-effective-partitions-for-scylladb-data-modeling/) gave ~100MB as the rule of thumb for a large partition (about 200K messages at 500B each), with an editor's note raising it to 1GB as of 2026. Staying near 100MB is the conservative choice.
- For very active conversations, add a time bucket to the partition key: `((conversation_id, time_bucket), sequence_number)` with daily buckets for active chats and monthly for archives. The cost is that sync and history reads then have to walk buckets.

### Message deduplication cache (Redis)

```redis title="dedup.redis"
# value: the stored message, so a retry gets the original ack
GET msg:dedup:{conversation_id}:{message_id}
SET msg:dedup:{conversation_id}:{message_id} {message_json} EX 86400
```

A 24h TTL covers the longest realistic retry window from a flaky mobile client. Comparing the cached content with the retry is how a reused `messageId` with a different payload is detected. The cache is an optimisation, not a guarantee: a crash between the insert and the `SET`, or a lost key, can store one `messageId` twice under two sequence numbers, and clients collapse those by `messageId`.

### User and conversation metadata (PostgreSQL)

```sql title="metadata.sql"
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    username VARCHAR(50) UNIQUE NOT NULL,
    display_name VARCHAR(100),
    avatar_url TEXT,
    phone_hash VARCHAR(64) UNIQUE,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    last_active_at TIMESTAMPTZ
);

CREATE TABLE conversations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    type VARCHAR(20) NOT NULL,        -- 'direct' or 'group'
    name VARCHAR(100),                -- NULL for direct
    avatar_url TEXT,
    created_by UUID REFERENCES users(id),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    last_message_at TIMESTAMPTZ,
    last_sequence BIGINT DEFAULT 0,
    member_count INT DEFAULT 0,
    settings JSONB DEFAULT '{}'
);

CREATE TABLE conversation_members (
    conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    role VARCHAR(20) DEFAULT 'member', -- 'admin' or 'member'
    joined_at TIMESTAMPTZ DEFAULT NOW(),
    last_delivered_sequence BIGINT DEFAULT 0,
    last_read_sequence BIGINT DEFAULT 0,
    muted_until TIMESTAMPTZ,
    PRIMARY KEY (conversation_id, user_id)
);

CREATE INDEX idx_members_user ON conversation_members(user_id);
CREATE INDEX idx_conversations_updated ON conversations(updated_at DESC);
```

Receipts are per-member watermarks, not a column on the message. Otherwise one message to a 1,000-member group would mean 1,000 status updates.

### Session and connection state (Redis)

```redis title="state.redis"
SADD user:conn:{user_id} {connection_id}
SREM user:conn:{user_id} {connection_id}

HSET conn:{connection_id}
    gateway "gateway-1.us-east-1"
    user_id "user_123"
    device_id "device_abc"
    connected_at 1706886400000
EXPIRE conn:{connection_id} 120    # refreshed by heartbeats, so a dead pod's entries age out

HSET presence:{user_id}
    status "online"
    last_seen 1706886400000
    device_type "mobile"
EXPIRE presence:{user_id} 120

SETEX typing:{conversation_id}:{user_id} 5 1
```

### Database selection matrix

| Data                  | Store              | Why                                                    |
| --------------------- | ------------------ | ------------------------------------------------------ |
| Messages              | ScyllaDB           | Time-series partitioning, low latency, horizontal scale |
| User profiles         | PostgreSQL         | ACID, complex queries, moderate scale                   |
| Conversation metadata | PostgreSQL         | Relational queries, ACL management                      |
| Sessions, presence    | Redis Cluster      | Sub-ms latency, TTL, pub/sub                           |
| Message dedup cache   | Redis              | Fast lookups, automatic expiry                         |
| Media files           | S3                 | Object storage with CDN integration                    |
| Analytics events      | Kafka → ClickHouse | High-volume time-series analytics                      |

## Low-Level Design

### Message delivery pipeline

#### Direct push (small groups)

For conversations with < 100 members:

```ts title="direct-push.ts" collapse={1-12}
class DirectPushHandler {
  private readonly redis: RedisCluster
  private readonly messageStore: MessageStore

  async deliverMessage(message: Message): Promise<void> {
    const members = await this.getConversationMembers(message.conversationId)

    const deliveryTasks = members
      .filter((m) => m.userId !== message.senderId)
      .map(async (member) => {
        const connections = await this.redis.smembers(`user:conn:${member.userId}`)
        const pushed = await Promise.all(
          connections.map((connId) => this.pushToConnection(member.userId, connId, message)),
        )

        // no live socket, or only stale entries: fall back to mobile push
        if (!pushed.some(Boolean)) await this.queuePushNotification(member.userId, message)
      })

    // Pushed is not delivered: the DELIVERED receipt is sent only when a device acks
    await Promise.all(deliveryTasks)
  }

  private async pushToConnection(userId: string, connId: string, message: Message): Promise<boolean> {
    const { gateway } = await this.redis.hgetall(`conn:${connId}`)

    if (!gateway) {
      // the pod died without cleaning up and the hash has expired
      await this.redis.srem(`user:conn:${userId}`, connId)
      return false
    }

    await this.gatewayClient.send(gateway, {
      type: "deliver",
      connectionId: connId,
      message,
    })
    return true
  }
}
```

#### Kafka fan-out (large groups)

For conversations with ≥ 100 members:

```ts title="kafka-fanout.ts" collapse={1-15}
class KafkaFanoutHandler {
  private readonly kafka: KafkaProducer
  private readonly FANOUT_TOPIC = "messages.fanout"

  async publishForFanout(message: Message, memberCount: number): Promise<void> {
    await this.kafka.send({
      topic: this.FANOUT_TOPIC,
      messages: [
        {
          key: message.conversationId, // partition for ordering
          value: JSON.stringify({
            message,
            memberCount,
            publishedAt: Date.now(),
          }),
        },
      ],
    })
  }
}

class FanoutConsumer {
  private readonly BATCH_SIZE = 100

  async processMessage(record: KafkaRecord): Promise<void> {
    const { message, memberCount } = JSON.parse(record.value)

    let offset = 0
    while (offset < memberCount) {
      const memberBatch = await this.getMemberBatch(message.conversationId, offset, this.BATCH_SIZE)

      await Promise.all(memberBatch.map((member) => this.deliverToMember(member, message)))

      offset += this.BATCH_SIZE
    }
  }
}
```

The consumer commits its offset only after the batches are delivered, so a crash redelivers the whole message and clients deduplicate. Two things to watch: one huge conversation stalls everything else on its partition, and a conversation that grows past the threshold briefly has messages travelling by both paths, where the later one can arrive first. The client's sequence buffer absorbs that.

### Message ordering and sequencing

Every message walks the same state machine, regardless of fan-out path. Treat the diagram as the contract between the client UI and the server: anything the UI shows has to map to one of these states.

```mermaid
%% Diagram: Message Lifecycle State Machine
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> COMPOSING: user types

    COMPOSING --> PENDING: send (client UUID)
    note right of PENDING
        local optimistic insert
        retried with same messageId
    end note

    PENDING --> SENT: server seq + persist
    PENDING --> FAILED: ws closed + retry exhausted

    SENT --> DELIVERED: recipient device acks
    SENT --> QUEUED_PUSH: recipient offline
    QUEUED_PUSH --> DELIVERED: device syncs and acks
    QUEUED_PUSH --> EXPIRED: TTL elapsed

    DELIVERED --> READ: recipient reads
    READ --> [*]

    FAILED --> PENDING: user retries
    FAILED --> [*]: dropped
    EXPIRED --> [*]
```

*Message lifecycle: PENDING → SENT → DELIVERED/QUEUED_PUSH → READ. The same idempotent messageId is reused on retry, so PENDING ↔ FAILED loops do not create duplicates.*

#### Sequence number assignment

```ts title="sequencer.ts" collapse={1-8}
class SequenceGenerator {
  private readonly redis: RedisCluster

  async getNextSequence(conversationId: string): Promise<number> {
    return this.redis.incr(`seq:${conversationId}`)
  }
}

class MessageProcessor {
  async processIncoming(message: IncomingMessage): Promise<ProcessedMessage> {
    const { conversationId, messageId } = message
    // held until the insert returns, so sequence order is also visibility order
    const lock = await this.acquireLock(`lock:msg:${conversationId}`, 5000)

    try {
      const dedupKey = `msg:dedup:${conversationId}:${messageId}`
      const previous = await this.redis.get(dedupKey)
      if (previous) return JSON.parse(previous) // retry: same ack as the first time

      const processed: ProcessedMessage = {
        ...message,
        sequenceNumber: await this.sequenceGenerator.getNextSequence(conversationId),
        timestamp: Date.now(),
        status: "SENT",
      }

      await this.messageStore.insert(processed)
      await this.redis.set(dedupKey, JSON.stringify(processed), "EX", 86400)
      return processed
    } finally {
      await lock.release()
    }
  }
}
```

> [!CAUTION]
> Per-conversation Redis `INCR` is the single most contended operation in this system. For very hot conversations, shard sequence assignment by routing all writes to one logical owner (the Channel Server pattern Slack uses) so the increment becomes a local memory op rather than a distributed lock.
>
> Durability matters too: Redis replication is asynchronous, so after a failover `INCR` can hand out a number that was already used, and a ScyllaDB `INSERT` on the same `(conversation_id, sequence_number)` silently overwrites the earlier message. Fence the sequencer (for example with an ownership epoch), or recover the counter from the message store before serving writes. `INSERT ... IF NOT EXISTS` turns a silent overwrite into a visible conflict, at the cost of a lightweight transaction on every write.

#### Client-side ordering

```ts title="client-ordering.ts" collapse={1-10}
class ClientMessageBuffer {
  private pendingMessages: Map<string, Message[]> = new Map()
  // seed from local storage on load, or a returning client re-requests all history
  private lastSequence: Map<string, number> = new Map()

  onMessageReceived(message: Message): void {
    const expected = (this.lastSequence.get(message.conversationId) || 0) + 1

    if (message.sequenceNumber === expected) {
      this.deliverToUI(message)
      this.lastSequence.set(message.conversationId, message.sequenceNumber)
      this.flushBuffer(message.conversationId)
    } else if (message.sequenceNumber > expected) {
      this.bufferMessage(message)
      // sequences can have holes (failed persist), so the reply must be able to confirm a gap
      this.requestMissing(message.conversationId, expected, message.sequenceNumber)
    }
    // sequence < expected → duplicate → ignore
  }

  // the server has answered a gap request: nothing else exists up to `upTo`
  onGapConfirmed(conversationId: string, upTo: number): void {
    const current = this.lastSequence.get(conversationId) || 0
    this.lastSequence.set(conversationId, Math.max(current, upTo))
    this.flushBuffer(conversationId)
  }

  private flushBuffer(conversationId: string): void {
    const buffer = this.pendingMessages.get(conversationId) || []
    buffer.sort((a, b) => a.sequenceNumber - b.sequenceNumber)

    let expected = (this.lastSequence.get(conversationId) || 0) + 1
    while (buffer.length > 0 && buffer[0].sequenceNumber <= expected) {
      const msg = buffer.shift()!
      if (msg.sequenceNumber < expected) continue // duplicate that was buffered twice
      this.deliverToUI(msg)
      this.lastSequence.set(conversationId, msg.sequenceNumber)
      expected++
    }

    this.pendingMessages.set(conversationId, buffer)
  }
}
```

A gap is only visible when a later message arrives, so a lost *last* message in a quiet conversation goes unnoticed. That is why the server redelivers what a device has not acked, and the client syncs on every reconnect and return to the foreground.

### Multi-device sync

A user with phone, tablet, and laptop logged in is the common case, not the edge case. The model:

- Each linked device is its own connection with a stable `device_id`.
- The device's own `lastSequence` drives sync. The server also records delivered and read positions per device, `(user_id, device_id, conversation_id) → seq`, for receipts and push suppression.
- Messages are fanned out to *all* online devices for the user, including the sender's own non-active devices ("self-echo").
- Read receipts collapse across devices: any device marking `upToSequence = N` advances the user's per-conversation watermark; the other devices receive `read_receipt` events to dim notifications.

```mermaid
%% Diagram: Multi-Device Sync Sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Phone as Phone (online)
    participant Tablet as Tablet (offline)
    participant Web as Web (online)
    participant GW as Gateway
    participant MSG as Message Service
    participant SYNC as Sync Service

    Phone->>GW: send msg (clientId X)
    GW->>MSG: route + persist (seq=42)
    MSG-->>GW: ack(seq=42)
    GW-->>Phone: ack(seq=42)
    GW-->>Web: deliver self-echo(seq=42)
    Note over Tablet: device offline,<br/>retains lastSeq=40

    Tablet->>GW: reconnect + auth
    Tablet->>SYNC: sync(convId, lastSeq=40)
    SYNC->>MSG: getMessagesAfter(40)
    MSG-->>SYNC: [seq=41, seq=42]
    SYNC-->>Tablet: backfill
    Tablet->>GW: read(upTo=42)
    GW->>MSG: store per-device cursor
    MSG-->>Phone: read receipt(by self, dev=tablet)
    MSG-->>Web: read receipt(by self, dev=tablet)
```

*Messages go to all of a user's online devices, offline devices backfill on reconnect, and read state propagates so notification badges agree.*

> [!NOTE]
> [WhatsApp's multi-device design](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/) is the reference for E2EE messengers — each device has its own identity key and the sender encrypts once per device. For non-E2EE messengers like Telegram cloud chats, the model collapses to "the server-stored conversation is the truth and every device pulls from it" — simpler at the cost of giving up E2EE guarantees.

### Presence system

#### Heartbeat processing

```ts title="presence-manager.ts" collapse={1-10}
class PresenceManager {
  private readonly PRESENCE_TTL = 120
  private readonly TYPING_TTL = 5

  async handleHeartbeat(userId: string, deviceType: string): Promise<void> {
    const key = `presence:${userId}`
    const now = Date.now()
    const previous = await this.redis.hget(key, "status")

    await this.redis
      .multi()
      .hset(key, { status: "online", last_seen: now, device_type: deviceType })
      .expire(key, this.PRESENCE_TTL)
      .exec()

    // transitions only, never every heartbeat
    if (previous !== "online") {
      await this.redis.publish(
        `presence:changes:${userId}`,
        JSON.stringify({ userId, status: "online", timestamp: now }),
      )
    }
  }

  async handleDisconnect(userId: string): Promise<void> {
    const connections = await this.redis.smembers(`user:conn:${userId}`)
    if (connections.length > 0) return // another device is still connected

    const key = `presence:${userId}`
    const now = Date.now()

    await this.redis
      .multi()
      .hset(key, { status: "offline", last_seen: now })
      .expire(key, this.PRESENCE_TTL)
      .exec()
    await this.saveLastSeen(userId, now) // durable copy, e.g. users.last_active_at

    await this.redis.publish(
      `presence:changes:${userId}`,
      JSON.stringify({ userId, status: "offline", lastSeen: now }),
    )
  }

  async setTyping(userId: string, conversationId: string): Promise<void> {
    await this.redis.setex(`typing:${conversationId}:${userId}`, this.TYPING_TTL, "1")

    await this.redis.publish(
      `typing:${conversationId}`,
      JSON.stringify({ userId, isTyping: true }),
    )
  }
}
```

#### Presence subscription

```ts title="presence-sub.ts" collapse={1-12}
class PresenceSubscriber {
  private subscribedUsers: Set<string> = new Set()

  async subscribeToContacts(userId: string, contactIds: string[]): Promise<void> {
    const pipeline = this.redis.pipeline()
    contactIds.forEach((id) => pipeline.hgetall(`presence:${id}`))
    const results = await pipeline.exec()

    // HGETALL on an expired key returns {}, so set the default first
    const presences = contactIds.map((id, i) => ({
      userId: id,
      status: "offline",
      ...(results[i][1] as Record<string, string>),
    }))

    this.sendToClient({ type: "presence.bulk", payload: { presences } })

    contactIds.forEach((id) => this.subscribedUsers.add(id))
  }

  onPresenceChange(change: PresenceChange): void {
    if (this.subscribedUsers.has(change.userId)) {
      this.sendToClient({ type: "presence.update", payload: change })
    }
  }
}
```

### Push notifications for offline delivery

When a recipient has no live WebSocket, the gateway hands the message envelope to the **push gateway**, which bridges to APNs (iOS) and FCM (Android, Web). The boundary matters — these vendors have their own delivery semantics that the chat system has to design around:

- **Best-effort delivery, not guaranteed.** APNs and FCM may merge or drop notifications queued for an offline device; the push is a *hint* that the device should reconnect and replay via the sync service, not the durable copy.
- **Collapse keys / `apns-collapse-id`.** Use a per-conversation collapse key so a flurry of messages while the device is offline shows up as one notification, not 50. Note that FCM [keeps at most four collapse keys per device](https://firebase.google.com/docs/cloud-messaging/customize-messages/collapsible-message-types) at a time.
- **Silent / data-only pushes** (`content-available: 1`, FCM `data` payload) wake the app to fetch the actual message over the chat channel, which avoids leaking message text into the OS notification payload — essential for E2EE messengers, where the server has no plaintext to put in the visible body. On iOS, background pushes are [low priority, throttled and not guaranteed](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app), so user-visible messages usually use an alert push with `mutable-content` and a notification service extension that decrypts.
- **TTL.** Set a short TTL (`apns-expiration` / FCM HTTP v1 `android.ttl`) so a queue that has aged past usefulness drops cleanly instead of floods the user on reconnect.
- **Throttling.** APNs and FCM both throttle abusive senders; back off on `429` / `Too many requests` and surface the throttle to product (don't retry blindly).

This layer is a common source of "the system says delivered but the user never saw it" bug reports — design for the push to be *advisory* and the sync replay on reconnect to be *authoritative*.

## Frontend Considerations

### Connection management

Reconnect with capped exponential backoff and jitter:

```ts title="ws-manager.ts" collapse={1-15}
class WebSocketManager {
  private ws: WebSocket | null = null
  private reconnectAttempt = 0
  private closedByClient = false
  private readonly MAX_RECONNECT_DELAY = 30000
  private readonly BASE_DELAY = 1000

  connect(): void {
    this.closedByClient = false
    this.ws = new WebSocket(this.buildUrl())

    this.ws.onopen = () => {
      this.reconnectAttempt = 0
      this.onConnected()
    }

    this.ws.onclose = () => {
      // a server drain closes cleanly, so only skip reconnect if we closed it
      if (!this.closedByClient) this.scheduleReconnect()
    }

    this.ws.onerror = () => {
      // surfaces as onclose
    }
  }

  disconnect(): void {
    this.closedByClient = true
    this.ws?.close()
  }

  private scheduleReconnect(): void {
    const ceiling = Math.min(
      this.BASE_DELAY * Math.pow(2, this.reconnectAttempt),
      this.MAX_RECONNECT_DELAY,
    )
    const delay = Math.random() * ceiling // full jitter, including at the cap
    this.reconnectAttempt++
    setTimeout(() => this.connect(), delay)
  }
}
```

### Local message storage

IndexedDB schema for offline support:

```ts title="local-store.ts" collapse={1-20}
import type { DBSchema, IDBPDatabase } from "idb"

interface LocalDBSchema extends DBSchema {
  messages: {
    key: string                // messageId: pending messages have no sequence number yet
    value: Message
    indexes: {
      "by-conversation": [string, number] // [conversationId, sequenceNumber]
      "by-timestamp": number
      "by-status": string
    }
  }
  conversations: {
    key: string                 // conversationId
    value: ConversationMeta
    indexes: { "by-updated": number }
  }
  syncState: {
    key: string                 // conversationId
    value: { lastSequence: number; lastSync: number }
  }
}

class LocalMessageStore {
  private db: IDBPDatabase<LocalDBSchema>

  async saveMessage(message: Message): Promise<void> {
    await this.db.put("messages", message)
  }

  async getMessages(
    conversationId: string,
    options: { before?: number; limit: number },
  ): Promise<Message[]> {
    const index = this.db.transaction("messages").store.index("by-conversation")

    // pending rows (sequenceNumber -1) fall outside this range; load them by status
    const range = IDBKeyRange.bound(
      [conversationId, 0],
      [conversationId, options.before ?? Number.MAX_SAFE_INTEGER],
      false,
      options.before !== undefined, // "before" is exclusive
    )

    const messages: Message[] = []
    let cursor = await index.openCursor(range, "prev")

    while (cursor && messages.length < options.limit) {
      messages.push(cursor.value)
      cursor = await cursor.continue()
    }

    return messages
  }
}
```

### Optimistic updates

```ts title="sender.ts" collapse={1-10}
class MessageSender {
  async sendMessage(conversationId: string, content: MessageContent): Promise<void> {
    const clientMessageId = crypto.randomUUID()
    const optimisticMessage: Message = {
      messageId: clientMessageId,
      conversationId,
      senderId: this.currentUserId,
      content,
      timestamp: Date.now(),
      sequenceNumber: -1,
      status: "PENDING",
    }

    this.messageStore.addOptimistic(optimisticMessage)
    this.ui.appendMessage(optimisticMessage)
    await this.localDb.saveMessage(optimisticMessage)

    try {
      const ack = await this.ws.sendAndWait({
        type: "message.send",
        payload: { messageId: clientMessageId, conversationId, content },
      })

      const confirmedMessage = {
        ...optimisticMessage,
        sequenceNumber: ack.sequenceNumber,
        timestamp: ack.timestamp,
        status: "SENT" as const,
      }

      this.messageStore.updateOptimistic(clientMessageId, confirmedMessage)
      await this.localDb.saveMessage(confirmedMessage)
    } catch (error) {
      this.messageStore.markFailed(clientMessageId)
      this.ui.showRetryOption(clientMessageId)
    }
  }
}
```

### Virtual list for message history

```ts title="virtual-list.ts" collapse={1-15}
interface VirtualListConfig {
  containerHeight: number
  itemHeight: number  // estimated; variable heights supported
  overscan: number
}

class VirtualMessageList {
  private visibleRange = { start: 0, end: 0 }
  private heightCache = new Map<string, number>()

  calculateVisibleRange(scrollTop: number): { start: number; end: number } {
    const messages = this.getMessages()
    let accumulatedHeight = 0
    let start = 0
    let end = messages.length

    for (let i = 0; i < messages.length; i++) {
      const height = this.getItemHeight(messages[i])
      if (accumulatedHeight + height > scrollTop - this.config.overscan * 50) {
        start = i
        break
      }
      accumulatedHeight += height
    }

    accumulatedHeight = 0
    for (let i = start; i < messages.length; i++) {
      accumulatedHeight += this.getItemHeight(messages[i])
      if (accumulatedHeight > this.config.containerHeight + this.config.overscan * 50) {
        end = i + 1
        break
      }
    }

    this.visibleRange = { start, end }
    return this.visibleRange
  }

  render(): MessageItem[] {
    const { start, end } = this.visibleRange
    return this.getMessages().slice(start, end)
  }
}
```

The chat-specific part of virtualisation is anchoring. When older messages are prepended, add their height to `scrollTop` so the view does not jump, and stick to the bottom only if the user was already there.

## Failure Modes and Operational Behavior

| Failure                                   | Detection                                                       | Recovery                                                                                                                            | User-visible impact                                                  |
| ----------------------------------------- | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Single gateway pod dies                   | Health check fails; Redis presence keys for that pod expire     | Clients reconnect via the load balancer; consistent-hash ring rebalances; sync service backfills missed messages                     | A few seconds of stale presence; in-flight sends retried via dedup    |
| Gateway rolling deploy                    | Drain signal                                                    | Pod sends `connection.drain` to its clients with a 30s deadline; clients reconnect to a new pod during the window                    | Brief reconnect blip; no message loss                                |
| Message service node crash                | Heartbeat to control plane fails                                | Stateless service; new pod takes over; in-flight requests time out and are retried by the gateway with the same `messageId`           | Slightly higher tail latency for the few seconds of failover         |
| Redis pub/sub partition                   | Subscriber lag metric                                           | Presence updates degrade gracefully — TTL-based fallback still works; typing indicators may be lost                                  | Stale presence and missing typing indicators; messages unaffected    |
| Kafka broker loss                         | ISR shrinks; producer ack timeouts                              | Producer retries with idempotence; partition leadership fails over within seconds; consumers resume from committed offsets           | Brief delivery latency spike for large groups; small groups unaffected |
| ScyllaDB node loss                        | Coordinator notices unavailable replicas                        | RF=3 quorum still satisfies reads/writes; node rejoins; repair restores data                                                         | None at the user level                                               |
| Hot conversation (celebrity, megagroup)   | Partition CPU saturation, sequence-INCR contention, fan-out lag | Pin to dedicated channel-server affinity; coalesce writes; promote to queue-backed fan-out; downsample passive viewers (Discord-style) | Non-active viewers see slightly stale state; active conversation stays responsive |
| Network partition between regions         | Inter-region link health checks                                 | Each region serves its local users; cross-region messages queue and replay on heal; conversations split-brained for the partition window | Cross-region delivery degraded; intra-region unaffected               |
| Total WebSocket failure (firewall, proxy) | Client cannot upgrade                                           | Fall back to long-polling for receive and HTTP `POST` for send                                              | Higher latency; receipts delayed; basic functionality preserved      |

> [!WARNING]
> The single most common production-killer in chat systems is the *thundering herd on reconnect* after a regional gateway restart. Always randomize reconnect delay with jitter, cap concurrent connection attempts per region, and pre-warm the gateway pool before draining the old fleet.

### Hot conversations

A tiny number of conversations carry an outsized fraction of the load. Three patterns work in practice:

- **Channel-server affinity** — pin a conversation's writes to one in-memory owner. Slack's [Channel Server design](https://slack.engineering/real-time-messaging/) uses consistent hashing so a host owns ~16M channels at peak. This makes per-conversation `INCR` a local op.
- **Active vs passive sessions** — only fan out real-time updates to viewers actively reading. Discord's [Maxjourney post](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server) reports a ~90% reduction in fan-out cost from this single change.
- **Relay tier** — insert intermediate fan-out processes between the conversation owner and the connected sessions so the owner only has to send to a handful of relays (which then fan out further). Discord's Relays make 1M+ online users in a single guild tractable.

## End-to-end encryption

E2EE is structurally different from server-side encryption: the server never holds plaintext, so it cannot search, moderate, or transcode messages, and the work of key management is pushed onto the clients. The protocol choice splits cleanly along conversation cardinality.

### 1:1 — X3DH + Double Ratchet

The Signal Protocol is the de facto baseline. It composes two pieces:

- **[X3DH (Extended Triple Diffie-Hellman)](https://signal.org/docs/specifications/x3dh/)** is an asynchronous key-agreement protocol. The recipient publishes a *prekey bundle* — long-term identity key, signed prekey, and one-time prekeys — to the server. The sender can derive a shared secret without the recipient being online, by combining four DH operations: identity↔signed-prekey, ephemeral↔identity, ephemeral↔signed-prekey, and (when available) ephemeral↔one-time-prekey, fed through HKDF. This gives mutual authentication, forward secrecy, and cryptographic deniability.
- **[Double Ratchet](https://signal.org/docs/specifications/doubleratchet/)** drives the per-message keys after X3DH. A symmetric KDF chain produces a unique message key for every message (forward secrecy: compromising the current chain key does not reveal past keys), and a fresh DH ratchet step on every reply rotates the root secret (post-compromise security: an attacker who steals state at time *t* loses access once both sides have ratcheted past *t*).

Signal has since moved past the classic pair: [PQXDH](https://signal.org/docs/specifications/pqxdh/) adds a post-quantum KEM to the initial agreement, and in October 2025 Signal announced the [Sparse Post Quantum Ratchet](https://signal.org/blog/spqr/), mixed with the Double Ratchet as a "Triple Ratchet". For new designs, treat X3DH + Double Ratchet as the conceptual model and PQXDH as the current handshake.

Operationally this means the server stores ciphertext only, plus an opaque envelope (`recipient_device_id`, `ciphertext`, `iv`, `mac`, `prekey_id`) per recipient.

### Group — Sender Keys vs MLS

Two designs dominate, with very different cost curves.

```mermaid
%% Diagram: Sender Keys vs MLS Group Key Flow
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph SK["Sender Keys (Signal-style)"]
        direction TB
        SKA["Member A<br/>chain key + sig key"]
        SKB["Member B"]
        SKC["Member C"]
        SKD["Member D"]
        SKA -- "1:1 X3DH/Double Ratchet" --> SKB
        SKA -- "1:1 X3DH/Double Ratchet" --> SKC
        SKA -- "1:1 X3DH/Double Ratchet" --> SKD
        SKNOTE["Distribute sender key to N-1 members<br/>O(N) messages per join<br/>rekey on remove = O(N) per sender"]
        SKA -.-> SKNOTE
    end

    subgraph MLS["MLS TreeKEM (RFC 9420)"]
        direction TB
        ROOT["Root secret"]
        N12["Internal node"]
        N34["Internal node"]
        L1["Leaf A"]
        L2["Leaf B"]
        L3["Leaf C"]
        L4["Leaf D"]
        ROOT --> N12
        ROOT --> N34
        N12 --> L1
        N12 --> L2
        N34 --> L3
        N34 --> L4
        MLSNOTE["Path update touches log2(N) nodes<br/>Commit advances epoch atomically<br/>Welcome onboards new joiners<br/>Forward secrecy + post-compromise security"]
        ROOT -.-> MLSNOTE
    end
```

*Sender Keys keep sending cheap (one symmetric encrypt and a broadcast) but pay at least O(N) on membership changes. MLS typically pays O(log N) per change and recovers from compromise as members update their keys.*

**Sender Keys (Signal-style group):** every member generates a per-group symmetric *sender chain key* and signature key, and distributes it to every other member over a pairwise Double Ratchet channel. Sending a message is then one symmetric encrypt + one broadcast. The cost is membership churn: a new member must receive every sender's key (O(N) messages), and removing one means every remaining sender generates and redistributes a new key (O(N) each, O(N²) in total). Post-compromise security is awkward at large group sizes.

**[MLS / RFC 9420](https://datatracker.ietf.org/doc/html/rfc9420):** members sit at the leaves of a left-balanced binary *ratchet tree* (TreeKEM). Each interior node holds a secret known only to its subtree; the root secret keys the group. A *Commit* applies a batch of Add/Remove/Update *Proposals*, and the committer encrypts the new path keys to the *copath*, so every member can derive the new root, typically in O(log N) work (it degrades toward O(N) when many tree nodes are blank). A *Welcome* message bootstraps a new joiner with the current group state. Each Commit advances an *epoch*, which gives forward secrecy; a compromised member regains post-compromise security once its own leaf keys are updated (or it is removed). The transcript hash ties each epoch to the history before it.

| Property                       | Sender Keys                                  | MLS (RFC 9420)                                              |
| ------------------------------ | -------------------------------------------- | ----------------------------------------------------------- |
| Send cost                      | O(1) symmetric encrypt + broadcast           | O(1) symmetric encrypt + broadcast                          |
| Membership change              | Add: O(N); remove: O(N) per sender           | Typically O(log N) path update via TreeKEM                  |
| Post-compromise security       | Hard at scale; needs O(N²)-ish rotation      | Built in; restored as members update their leaves           |
| Async joiners                  | Each member's sender key, over pairwise sessions | Welcome message + ratchet-tree extension                    |
| Best fit                       | Stable membership relative to message volume | Large groups with frequent membership or key changes        |
| Production examples            | WhatsApp groups, Signal groups               | Wire; [Cisco Webex and RingCentral deployed draft versions](https://www.ietf.org/blog/mls-secure-and-usable-end-to-end-encryption/). WhatsApp's [EU DMA interop bridge](https://engineering.fb.com/2024/03/06/security/whatsapp-messenger-messaging-interoperability-eu/) keeps its own chats on the Signal Protocol and exposes a Signal-based gateway to third parties. |

### Multi-device E2EE

Multi-device complicates everything because the server can't read the message but still has to fan it out to the right device set. [WhatsApp's multi-device design](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/) treats every device as its own *client* with its own identity key; the sender encrypts the message once *per recipient device*, and the server treats the encrypted bundle as opaque payloads keyed by `(recipient_user_id, recipient_device_id)`. History sync to a newly linked device is its own protocol — the primary device encrypts a recent-history blob and ships it over an E2EE channel.

### Operational implications

E2EE constrains the rest of the design in concrete ways:

- **No server-side search.** Search is entirely client-side, against the local message store.
- **No server-side spam/abuse heuristics on content.** Defences move to metadata (rate limits, sender reputation, reported messages, on-device classifiers) and to user-driven reporting that ships the offending ciphertext + key for review.
- **Backups need their own key derivation.** End-to-end encrypted backups (Signal's, WhatsApp's [E2EE backups](https://engineering.fb.com/2021/09/10/security/whatsapp-e2ee-backups/), introduced in 2021) require an HSM or user-passphrase-derived key, not the messaging keys.
- **Key transparency** (auditable append-only logs, which the [IETF KEYTRANS working group](https://datatracker.ietf.org/wg/keytrans/about/) is standardising, and which [WhatsApp's auditable directory](https://engineering.fb.com/2023/04/13/security/whatsapp-key-transparency/) deploys) is the practical answer to "is the key the server gave me really the recipient's?"
- **Push notification content** must be a placeholder ("New message from Alice"); the actual message decrypts on-device.

> [!CAUTION]
> Do not bolt E2EE onto an existing chat system as an afterthought. The control-plane operations — group membership, device addition, history transfer, lost-device recovery — are where E2EE designs fail in production, not the cipher. Pick the protocol (Signal vs MLS) before fixing the rest of the architecture in stone.

## Infrastructure

### Cloud-agnostic component map

| Component         | Purpose                  | Options                       |
| ----------------- | ------------------------ | ----------------------------- |
| WebSocket Gateway | Persistent connections   | Envoy, HAProxy, Nginx (ws)    |
| Message Queue     | Async delivery, ordering | Kafka, Pulsar, NATS JetStream |
| KV Store          | Sessions, presence       | Redis, Valkey, Dragonfly      |
| Message Store     | Message persistence      | ScyllaDB, Cassandra, DynamoDB |
| Relational DB     | User/group metadata      | PostgreSQL, CockroachDB       |
| Object Store      | Media files              | Ceph (RGW), S3-compatible     |
| Push Gateway      | Mobile notifications     | Self-hosted bridge to APNs / FCM |

### AWS reference architecture

```mermaid
%% Diagram: AWS Reference Architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    R53["Route 53<br/>GeoDNS"]
    NLB["Network Load Balancer<br/>TLS termination"]
    WS["WebSocket Pods<br/>Fargate / EKS"]
    MSG["Message Service<br/>Fargate"]
    SYNC["Sync Service<br/>Fargate"]
    FANOUT["Fan-out + Push Workers<br/>Fargate Spot"]
    MSK["MSK Kafka"]
    REDIS["ElastiCache Redis<br/>presence + dedup + sessions"]
    KEYS["Keyspaces or ScyllaDB Cloud<br/>messages"]
    RDS["RDS PostgreSQL<br/>users + groups"]
    S3["S3 + CloudFront<br/>media"]
    SNS["SNS<br/>mobile push -> APNs/FCM"]

    R53 --> NLB --> WS
    WS --> MSG
    WS --> SYNC
    MSG --> MSK --> FANOUT --> WS
    FANOUT --> SNS
    MSG --> KEYS
    MSG --> RDS
    SYNC --> KEYS
    MSG --> REDIS
    WS --> REDIS
    MSG -->|presigned URLs| S3
```

*AWS reference architecture: Route 53 → NLB → WebSocket pods on Fargate; MSK Kafka backs fan-out workers; ElastiCache, Keyspaces, RDS, and S3 hold the state; SNS handles mobile push.*

An NLB works at layer 4 and cannot read the JWT, so in this variant user affinity is not enforced at the load balancer; cross-pod delivery relies on the Redis connection directory. Use an L7 proxy such as Envoy behind it if you want hash-by-user routing.
**Service configurations:**

| Service             | Configuration              | Rationale                         |
| ------------------- | -------------------------- | --------------------------------- |
| WebSocket (Fargate) | 4 vCPU, 8GB, ~500K conn/pod | Memory-bound; ~500K connections/pod |
| Message Service     | 2 vCPU, 4GB                | Stateless, CPU-bound              |
| Fan-out Workers     | 2 vCPU, 4GB, Spot          | Cost optimization for async       |
| ElastiCache Redis   | r6g.2xlarge cluster mode   | Sub-ms presence lookups           |
| Keyspaces           | On-demand                  | Serverless Cassandra-compatible   |
| RDS PostgreSQL      | db.r6g.xlarge Multi-AZ     | Metadata, moderate write load     |
| MSK                 | kafka.m5.large × 3 brokers | Fan-out throughput                |

### Scaling considerations

**WebSocket connection limits:**

- Linux default: 1024 file descriptors per process — raise via `sysctl` (`fs.file-max`, `nofile` ulimit) and per-process `RLIMIT_NOFILE`.
- Practical per pod: ~500K (memory, not FDs, is the bottleneck).
- 50M concurrent users → 100 gateway pods minimum.

**Kafka partitioning:**

- Partition by `conversation_id` for ordering.
- Minimum partitions: enough to allow N parallel consumers without head-of-line blocking; start at 100.
- Hot-partition mitigation: extract very active conversations into their own dedicated topic with finer-grained partition keys.

**Presence fan-out:**

- Redis pub/sub scales well for low-fan-out subscriptions; for users with thousands of contacts, prefer batched delta channels or a dedicated presence service over per-user pub/sub channels.

## Out of scope

Each of these deserves its own design:

- Reactions, threaded replies, edits with tombstones, and scheduled messages.
- Voice and video calling over WebRTC, including SFU/MCU and the signalling channel.
- Federation across organisations (the [XMPP RFC 6120](https://datatracker.ietf.org/doc/html/rfc6120) server-to-server model is a good reference) and the metadata-privacy implications of running a federation gateway.

## References

**Real-world implementations:**

- [How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages) — Cassandra → ScyllaDB migration, Rust data services, latency numbers.
- [How Discord Scaled Elixir to 5M Concurrent Users](https://discord.com/blog/how-discord-scaled-elixir-to-5-000-000-concurrent-users) — `GenServer` per guild, Manifold for distributed message passing.
- [Maxjourney: Pushing Discord's Limits with a Million+ Online Users in a Single Server](https://discord.com/blog/maxjourney-pushing-discords-limits-with-a-million-plus-online-users-in-a-single-server) — Relays, Passive Sessions, hot-guild mitigation.
- [Real-Time Messaging at Slack](https://slack.engineering/real-time-messaging/) — Channel Servers, Gateway Servers, consistent hashing.
- [Building Self-Driving Kafka Clusters at Slack](https://slack.engineering/building-self-driving-kafka-clusters-using-open-source-components/) — 6.5 Gbps, 10 clusters, ~700 TB.
- [Migrating Millions of Concurrent WebSockets to Envoy](https://slack.engineering/migrating-millions-of-concurrent-websockets-to-envoy/) — terminating WebSocket at Envoy.
- [LinkedIn's Real-Time Presence Platform](https://www.linkedin.com/blog/engineering/product-design/now-you-see-me-now-you-dont-linkedins-real-time-presence-platf) — Akka actors, distributed K/V store, sub-200ms p99 status propagation.
- [How WhatsApp Grew to ~500M Users on FreeBSD/Erlang](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/) — ~2M concurrent connections per server, kernel tuning.
- [How WhatsApp Enables Multi-Device Capability](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/) — per-device identity keys, client fan-out for E2EE.

**Protocol specifications:**

- [RFC 6455 — The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455) — frame format, masking, ping/pong.
- [RFC 6120 — XMPP Core](https://datatracker.ietf.org/doc/html/rfc6120) — XML stream/stanza model, S2S federation.
- [RFC 6121 — XMPP Instant Messaging and Presence](https://datatracker.ietf.org/doc/html/rfc6121) — roster, presence subscription model.
- [RFC 9420 — The Messaging Layer Security (MLS) Protocol](https://datatracker.ietf.org/doc/html/rfc9420) — TreeKEM, epochs, Commits, Welcomes.
- [Signal — The Double Ratchet Algorithm](https://signal.org/docs/specifications/doubleratchet/) — per-message keys, forward secrecy, post-compromise security.
- [Signal — The X3DH Key Agreement Protocol](https://signal.org/docs/specifications/x3dh/) — asynchronous key agreement.
- [IRCv3 — Capability Negotiation](https://ircv3.net/specs/extensions/capability-negotiation.html) and [Message Tags](https://ircv3.net/specs/extensions/message-tags.html) — `+typing`, `msgid`, `labeled-response`, `echo-message`.

**Distributed systems theory:**

- [Lamport — Time, Clocks, and the Ordering of Events in a Distributed System](https://lamport.azurewebsites.net/pubs/time-clocks.pdf) — foundational paper on logical ordering.
- [Exactly-Once Semantics in Apache Kafka](https://www.confluent.io/blog/exactly-once-semantics-are-possible-heres-how-apache-kafka-does-it/) — what Kafka's guarantee covers, which stops well short of a user's phone.
- [ScyllaDB — Making Effective Partitions for Data Modeling](https://www.scylladb.com/2024/11/05/making-effective-partitions-for-scylladb-data-modeling/) — partition-size guidance.

**Related articles:**

- [Design Collaborative Document Editing](design-google-docs-collaboration.md) — real-time sync with OT/CRDT.
- [Design a Notification System](design-notification-system.md) — multi-channel push delivery.
