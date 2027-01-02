---
title: Design a Notification System
description: "Designing a multi-channel notification platform: priority routing, preferences and quiet hours, rate limiting, aggregation, retries, and at-least-once delivery across push, email, SMS and in-app."
date: 2026-03-24
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", architecture, reliability, "messaging-and-notifications"]
---
# Design a Notification System

A notification platform sits between every product surface that needs to interrupt a user — security alerts, transactional confirmations, social signals, marketing — and three classes of opinionated downstream: device push providers ([APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns), [FCM](https://firebase.google.com/docs/cloud-messaging), [Web Push](https://datatracker.ietf.org/doc/html/rfc8030)), email transports, and SMS carriers. Each downstream has its own rate limits, error semantics, and reputation rules. The platform's job is to absorb bursty producer traffic, respect per-user preferences and quiet hours, deduplicate, retry, and converge on a single coherent delivery — without becoming the reason a user uninstalls the app.

This note designs that platform, and assumes you know Kafka partitioning, Cassandra time-series modelling, Redis primitives and at-least-once semantics. It spends its weight where the failure modes live: priority inversion, deduplication, channel fallback, aggregation, and the operational reality of FCM and APNs at scale.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    PRODUCERS["Producers"] --> API["Notification API<br/>validate, enrich"]
    API --> KAFKA["Kafka topics<br/>one per priority,<br/>keyed by user"]
    KAFKA --> ROUTER["Router<br/>preferences, quiet hours,<br/>aggregation, limits"]
    ROUTER --> CHANNELS["Channel processors<br/>dedup, send, retry"]
    CHANNELS --> EXTERNAL["APNs, FCM,<br/>email, SMS, WebSocket"]
```

## Mental model

Notification systems solve three interlocking problems:

1. **Reliable delivery** — a notification accepted at the API edge must eventually reach the device, or end up explicitly dropped with a recorded reason. Exactly-once is unattainable across heterogeneous downstreams; the practical contract is **at-least-once with idempotent consumers** ([Twilio Segment, "Delivering billions of messages exactly once"](https://www.twilio.com/en-us/blog/insights/exactly-once-delivery)).
2. **User respect** — preferences, quiet hours, frequency caps, and aggregation. Over-messaging drives opt-outs; Braze reports that top-performing brands see 23% longer average user lifetimes and ties this partly to frequency management ([Braze on frequency capping](https://www.braze.com/resources/articles/whats-frequency-capping)). The platform owns the cross-channel cap.
3. **Channel optimization** — pick the right channel for the message at the right time. APNs, FCM, SMTP, and SMS each have distinct latency, cost, deliverability, and rate-limit profiles ([FCM throttling and quotas](https://firebase.google.com/docs/cloud-messaging/throttling-and-quotas), [APNs provider API](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)).

**Core architectural decisions:**

| Decision           | Choice                                       | Rationale                                                                                              |
| ------------------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Delivery guarantee | At-least-once + idempotent consumers         | Exactly-once is impractical across APNs/FCM/SMTP/SMS; deduplicate at the consumer.                     |
| Queue partitioning | By `user_id`                                 | Co-locates a user's notifications for rate limiting, aggregation, and ordering inside the partition.   |
| Priority handling  | Separate topic per priority                  | Critical notifications bypass backlog from bulk sends and survive head-of-line blocking.               |
| Channel selection  | User preference, then fallback chain         | Respect explicit choice; `critical` account and security notices are mandatory and skip opt-outs.      |
| Rate limiting      | Token bucket per user per channel            | Allows controlled bursts without exceeding the long-term cap.                                          |
| Template rendering | At ingestion                                 | Freezes content at send so deduplication, retries, and audit logs reference the same payload.          |

**Trade-offs you accept by adopting this shape:**

- Higher per-event latency from preference and dedup lookups in exchange for user control.
- Storage overhead for a deduplication window (hours to days) plus delivery-status fan-out.
- Multiple channel processors instead of one delivery loop — more code, more isolation.
- At-least-once means clients must tolerate occasional duplicates.

## Requirements

### Functional requirements

| Requirement            | Priority | Notes                                                          |
| ---------------------- | -------- | -------------------------------------------------------------- |
| Multi-channel delivery | Core     | Push (iOS/Android/Web), email, SMS, in-app.                    |
| User preferences       | Core     | Opt-in/out per category and per channel.                       |
| Template management    | Core     | Variable substitution, locale, version history.                |
| Scheduling             | Core     | Immediate, scheduled, timezone-aware delivery.                 |
| Delivery tracking      | Core     | `accepted` → `sent` → `delivered` → `opened` / `clicked`.      |
| Rate limiting          | Core     | User-level and channel-level throttling.                       |
| Retry and fallback     | Core     | Bounded retries with exponential backoff; channel fallback.    |
| Notification history   | Extended | Queryable per-user log for product surface and support.        |
| Batching/aggregation   | Extended | Collapse similar notifications ("5 new likes").                |
| Quiet hours            | Extended | Per-user do-not-disturb windows in user-local timezone.        |

### Non-functional requirements

| Requirement                 | Target                            | Rationale                                                              |
| --------------------------- | --------------------------------- | ---------------------------------------------------------------------- |
| Availability                | 99.99% (4 nines)                  | Notifications are critical for engagement and security workflows.      |
| Delivery latency (critical) | p99 < 500 ms (server-side)        | Time-sensitive alerts (security, transactions) must feel synchronous. |
| Delivery latency (normal)   | p99 < 10 s (server-side)          | Acceptable for social and promotional traffic.                         |
| Throughput                  | 1M notifications/sec peak         | Ceiling for ingest and routing; provider quotas cap sends far lower.   |
| Deduplication window        | 24–48 hours (per producer SLA)    | Balances storage vs. duplicate prevention; longer is fine if storage allows. |
| Delivery rate               | > 99.9% (after retries)           | After bounded retries and channel fallback.                            |

> [!NOTE]
> Server-side delivery latency only measures up to the provider acknowledgement. Actual on-device delivery depends on the carrier (SMS), the OS power state (push), and the user's mail client (email) and is outside our control.

### Scale estimation

**Users:**

- Monthly active users: 100M.
- Daily active users: 40M (40% of MAU).
- Devices per user: 2 (mobile + web).
- Push tokens to manage: ~200M.

**Traffic:**

- Notifications per active user per day: 25 (mix of transactional and engagement).
- Daily volume: 40M × 25 = 1B notifications/day.
- Average rate: 1B / 86 400 ≈ 12K notifications/sec.
- Peak (3× average): ~36K notifications/sec.
- Burst events (flash sales, breaking news): 100K+ notifications/sec.

**Storage:**

- Notification record: ~500 B (metadata, status, timestamps).
- Daily storage: 1B × 500 B = 500 GB/day.
- 90-day retention: ~45 TB before replication.
- Deduplication cache: 48-hour window × 1B/day × 32 B key ≈ 64 GB of raw key bytes. Redis per-key overhead and UUID-based key names make the real footprint several times larger.

**External provider capacity:**

- **FCM HTTP v1**: default quota 600 000 messages per minute per Firebase project (roughly 10K/sec sustained); overflow returns `HTTP 429 RESOURCE_EXHAUSTED` ([Firebase: throttling and quotas](https://firebase.google.com/docs/cloud-messaging/throttling-and-quotas)).
- **APNs**: no published numeric rate limit. Apple asks providers to reuse HTTP/2 connections for as long as possible (hours to days), use several connections for high volume, and not burst over a few of them ([APNs provider API](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)). It returns `429 TooManyRequests` for repeated sends to one device token and disconnects providers that generate too many errors ([APNs responses](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns)).
- **Amazon SES**: account-level send rate is adjustable through Service Quotas and ramps with reputation; sandbox accounts are capped at 1 message/sec and 200/24h. Dedicated IPs auto-warm over a 45-day schedule ([SES sending quotas](https://docs.aws.amazon.com/ses/latest/dg/quotas.html), [Dedicated IP warming](https://docs.aws.amazon.com/ses/latest/dg/dedicated-ip-warming.html)).
- **Twilio SMS**: short codes default to 100 MPS ([Twilio: scaling and queueing](https://www.twilio.com/docs/messaging/guides/scaling-queueing-latency)); A2P 10DLC long-code throughput varies by Brand Trust Score, from ~12 SMS MPS (low trust) to ~225 SMS MPS (high trust) across major US carriers ([Twilio: A2P 10DLC throughput](https://help.twilio.com/articles/1260803225669-Message-throughput-MPS-and-Trust-Scores-for-A2P-10DLC-in-the-US)).

Compare these numbers with the 1M/s ceiling. A default FCM project sends about 10K/s, which is below even the average 12K/s of all traffic above if most of it is push. The platform can *accept and route* far faster than it can *send*, so the queues, the priority split and load shedding are what keep critical messages moving. Request quota increases before you need them, and alert on queue age, not just depth.

> [!IMPORTANT]
> Provider quotas are not symmetric across carriers, regions, or product tiers. Treat them as policy variables loaded at runtime, not constants in code.

## Design paths

There are three defensible base architectures. Real systems converge on a hybrid of all three; understanding the pure forms makes the trade-offs explicit.

### Path A: Push-based (real-time first)

Best when sub-second in-app latency is the primary constraint and your platform already maintains persistent connections to clients.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant P as Producer
    participant API as Notification API
    participant Q as Priority Queue
    participant R as Router
    participant GW as Gateway
    participant U as User Device

    P->>API: Send notification
    API->>Q: Enqueue (high priority)
    Q->>R: Dequeue immediately
    R->>R: Check preferences, throttle
    R->>GW: Push to user's connection
    GW->>U: Deliver via WebSocket
    U->>GW: Acknowledge
    GW->>R: Update delivery status
```

*Path A — push-based flow: critical notifications skip the bulk path and go straight from the router to the persistent gateway connection.*

**Key characteristics:**

- Persistent connections (WebSocket / SSE / gRPC bidi) terminate at a stateful gateway.
- The gateway maintains a `connection → user_id` mapping so the router can address a user without going through APNs/FCM.
- Direct delivery for in-app traffic; APNs/FCM still required for background/closed-app delivery.

**Trade-offs:**

- Lowest in-app latency (often < 100 ms).
- No external provider cost for in-app traffic.
- Bidirectional channel for read/clear acknowledgements.
- Connection management is non-trivial — load-balancing sticky-session traffic, recovering after gateway restarts, and coalescing reconnect storms ([Uber RAMEN gRPC migration](https://www.uber.com/us/en/blog/ubers-next-gen-push-platform-on-grpc/)).
- Higher infrastructure cost from carrying persistent connections.

**Reference implementation:** Uber's RAMEN (Real-time Asynchronous MEssaging Network) reached **1.5M+ concurrent connections** and **250K+ messages per second** on its SSE-based architecture before migrating to **gRPC bidirectional streaming** for real-time acknowledgments and head-of-line-blocking-free heartbeats ([Uber: real-time push platform](https://www.uber.com/blog/real-time-push-platform/), [Uber: next-gen push platform on gRPC](https://www.uber.com/us/en/blog/ubers-next-gen-push-platform-on-grpc/)).

### Path B: Queue-based (reliability first)

Best when delivery guarantee dominates latency and you need a strong audit trail.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Ingest
        API["Notification API"]
    end

    subgraph Queue
        KAFKA["Kafka<br/>(Durable)"]
        DLQ["Dead Letter<br/>Queue"]
    end

    subgraph Process
        WORKER["Worker Pool"]
        RETRY["Retry Service"]
    end

    subgraph Deliver
        PUSH["Push Provider"]
        EMAIL["Email Provider"]
    end

    API --> KAFKA
    KAFKA --> WORKER
    WORKER -->|success| PUSH & EMAIL
    WORKER -->|failure| RETRY
    RETRY -->|max retries| DLQ
    RETRY -->|retry| KAFKA
```

*Path B — queue-based flow: durable Kafka, worker pool, retry service, and dead-letter queue.*

**Key characteristics:**

- All notifications flow through a durable log (Kafka, Pulsar, or NATS JetStream).
- Workers consume at their own pace, with built-in retry and a dead-letter queue.
- Kafka retention is the audit trail.

**Trade-offs:**

- Strong delivery guarantee — no message lost on a worker crash.
- Excellent burst absorption — the queue is the buffer.
- Higher per-event latency (queue hop overhead, batching).
- Ordering is only guaranteed inside a partition ([Apache Kafka docs](https://kafka.apache.org/documentation/#intro_concepts_and_terms)); cross-partition ordering requires application-level sequencing.
- Risk of notification storms after recovery — long backlogs can replay all at once and overwhelm downstream providers.

**Reference implementation:** Slack's job queue, which handles every push notification, puts Kafka in front of Redis for durability ([Slack engineering: job queue](https://slack.engineering/scaling-slacks-job-queue/)). Slack also traces 100% of notifications, treating each `notification_id` as a `trace_id` and using span links to connect the originating message to all downstream notifications ([Slack engineering: tracing notifications](https://slack.engineering/tracing-notifications/)).

### Path C: Hybrid (tiered by priority)

Best when notification mix is heterogeneous — some traffic is time-critical, most is bulk.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    API["Notification API"]

    API --> CHECK{"Priority?"}

    CHECK -->|Critical| SYNC["Critical Queue<br/>(Dedicated Warm Workers)"]
    CHECK -->|High| FAST["Fast Queue<br/>(Low Latency Workers)"]
    CHECK -->|Normal| STANDARD["Standard Queue<br/>(Batched Processing)"]
    CHECK -->|Low| BULK["Bulk Queue<br/>(Off-Peak Delivery)"]

    SYNC --> DELIVER["Delivery"]
    FAST --> DELIVER
    STANDARD --> DELIVER
    BULK --> DELIVER
```

*Path C, hybrid priority routing: each tier has its own queue and workers, and the critical one is kept nearly empty.*

**Key characteristics:**

- Priority classified at ingestion based on category.
- Each priority has its own topic, partition count, worker pool, and SLA.
- Bulk traffic batches and is allowed to defer to off-peak windows.

**Trade-offs:**

- Optimal latency for critical traffic at acceptable cost for bulk.
- Predictable per-tier SLAs — operators can scale per-priority workers independently.
- More code paths and configuration to maintain.
- Risk of priority inversion under contention if the priority classifier is wrong or shared resources (Redis, dedup store) are saturated.

**Reference implementation:** Netflix's [RENO](https://www.infoq.com/news/2022/03/netflix-reno/) (Rapid Event Notification System) uses priority-segmented Amazon SQS queues with dedicated compute clusters per priority and a hybrid push (Zuul Push) plus pull (Cassandra-backed history) delivery model — the segmentation contains failures so a slow path does not block a fast one.

### Path comparison

| Factor                 | Push-based       | Queue-based      | Hybrid              |
| ---------------------- | ---------------- | ---------------- | ------------------- |
| Latency (critical)     | Lowest           | Queue hop added  | Low                 |
| Latency (bulk)         | Same as critical | Same as critical | Flexible (off-peak) |
| Reliability            | Good             | Excellent        | Excellent           |
| Burst absorption       | Limited          | Excellent        | Excellent           |
| Infrastructure cost    | High             | Medium           | Medium-high         |
| Operational complexity | High             | Medium           | Highest             |
| Production reference   | Uber RAMEN       | Slack            | Netflix RENO        |

### What this article designs

The rest of the note designs **Path C (Hybrid)** end-to-end, because:

1. It is the shape Netflix describes for RENO: separate queues and compute per priority.
2. It forces you to make the priority and trade-off thinking explicit.
3. It handles the real notification mix — security alerts to weekly digests — without two separate systems.
4. The pure-push and pure-queue paths fall out as degenerate cases.

## High-level design

### Component overview

**Ingress and queueing:**

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Producers["Event Producers"]
        direction TB
        AUTH["Auth Service\n(Login alerts)"]
        ORDER["Order Service\n(Status updates)"]
        SOCIAL["Social Service\n(Likes, comments)"]
        MARKETING["Marketing Service\n(Promotions)"]
    end

    subgraph Gateway["API Gateway"]
        direction TB
        RATE["Rate Limiter"]
        AUTH_GW["Auth Middleware"]
        VALIDATE["Request Validator"]
    end

    subgraph Core["Core Services"]
        direction TB
        NOTIF_API["Notification API"]
        TEMPLATE["Template Service"]
        PREF["Preference Service"]
        DEVICE["Device Registry"]
        SCHEDULE["Scheduler"]
    end

    subgraph Queue["Message Queues"]
        direction TB
        CRITICAL_Q["Critical Queue\n(p99 < 500ms)"]
        HIGH_Q["High Priority Queue\n(p99 < 2s)"]
        NORMAL_Q["Normal Queue\n(p99 < 10s)"]
        BULK_Q["Bulk Queue\n(Best effort)"]
    end

    Producers --> Gateway --> Core --> Queue
    NOTIF_API --> TEMPLATE & PREF & DEVICE
```

*Producers publish through an API gateway into the notification API, which uses the template, preference, device and scheduler services, then enqueues by priority.*

**Routing, delivery, and storage:**

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Queue["Message Queues (4 priorities)"]
        direction TB
        QUEUES["Critical / High / Normal / Bulk"]
    end

    subgraph Router["Routing Layer"]
        direction TB
        ROUTER["Router Service"]
        THROTTLE["User Throttler"]
        AGGREGATE["Aggregator"]
        DEDUP["Dedup Service"]
    end

    subgraph Channels["Channel Processors"]
        direction TB
        PUSH_PROC["Push Processor"]
        EMAIL_PROC["Email Processor"]
        SMS_PROC["SMS Processor"]
        INAPP_PROC["In-App Processor"]
    end

    subgraph External["External Providers"]
        direction TB
        APNS["APNs"]
        FCM["FCM"]
        SES["Amazon SES"]
        TWILIO["Twilio"]
    end

    subgraph Storage["Storage"]
        direction TB
        REDIS["Redis Cluster"]
        PG[(PostgreSQL)]
        CASS[(Cassandra)]
        S3["S3 (Attachments)"]
    end

    QUEUES --> ROUTER
    ROUTER --> THROTTLE & AGGREGATE
    ROUTER --> PUSH_PROC & EMAIL_PROC & SMS_PROC & INAPP_PROC
    PUSH_PROC & EMAIL_PROC & SMS_PROC & INAPP_PROC --> DEDUP
    PUSH_PROC --> APNS & FCM
    EMAIL_PROC --> SES
    SMS_PROC --> TWILIO
    INAPP_PROC --> REDIS
    THROTTLE --> REDIS
    ROUTER --> CASS
```

*Priority topics feed the router, which throttles and aggregates, then dispatches to per-channel processors. The processors deduplicate before calling a provider.*

### Notification API

The producer-facing surface. Validates, enriches, and routes to the correct priority topic.

**Responsibilities:**

- Authenticate the producer (mTLS or signed JWT).
- Validate the request against the template's variable schema.
- Resolve the template to its current version and render at ingestion.
- Look up the user's preferences and current device tokens.
- Reject a repeated `notificationId` from the same producer (`409`).
- Classify priority and route to the matching topic, keyed by `user_id`.

**Design decisions:**

| Decision           | Choice                                | Rationale                                                       |
| ------------------ | ------------------------------------- | --------------------------------------------------------------- |
| API style          | REST with `202 Accepted`              | Producers fire-and-forget; status is queryable / webhook-pushed.|
| Idempotency        | Producer-supplied `notificationId`    | Enables safe producer retries; drives downstream dedup.         |
| Batching           | Up to 1 000 recipients per request    | Reduces API overhead for bulk sends without losing per-recipient addressability. |
| Template rendering | At ingestion (not at send)            | Freezes content; downstream can replay, dedup, and audit identical payloads. |

### Template service

Manages multi-channel templates with variable substitution, locale, and version history.

```typescript title="template.ts"
interface NotificationTemplate {
  templateId: string
  name: string
  category: "transactional" | "marketing" | "system"
  channels: {
    push?: {
      title: string // "Your order {{orderId}} has shipped"
      body: string // "Track your package: {{trackingUrl}}"
      data?: Record<string, string>
    }
    email?: {
      subject: string
      htmlBody: string
      textBody: string
    }
    sms?: {
      body: string // Max 160 chars for single GSM-7 segment
    }
  }
  variables: VariableDefinition[]
  defaultLocale: string
  translations: Record<string, ChannelContent>
}
```

**Design decisions:**

- Templates stored in PostgreSQL; render-path Redis cache with a 5-minute TTL.
- Variable schema validated at template creation so runtime substitution cannot fail silently.
- Versioned table for rollback; the rendered payload records the version it used.
- Variants registered for A/B tests; the variant assignment lives in the rendered payload.

### Preference service

Per-user notification preferences with channel-level and category-level granularity.

```typescript title="preferences.ts"
interface UserPreferences {
  userId: string
  globalEnabled: boolean
  quietHours?: {
    enabled: boolean
    start: string // "22:00"
    end: string // "07:00"
    timezone: string // IANA TZ identifier, e.g. "America/New_York"
  }
  channels: {
    push: ChannelPreference
    email: ChannelPreference
    sms: ChannelPreference
    inApp: ChannelPreference
  }
  categories: {
    [category: string]: {
      enabled: boolean
      channels: string[] // overrides global channel prefs for this category
      frequency?: "immediate" | "daily_digest" | "weekly_digest"
    }
  }
}

interface ChannelPreference {
  enabled: boolean
  frequency?: FrequencyLimit // e.g. { maxPerHour: 5, maxPerDay: 20 }
}
```

**Storage strategy:**

- Hot path: Redis hash keyed on `prefs:{user_id}`, 1-hour TTL, refreshed write-through.
- Canonical: PostgreSQL with append-only audit history (compliance and debugging).
- Cache invalidation is write-through; explicit purges happen on PATCH.

**Resolution cascade (router-side):**

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    IN["Notification<br/>(user_id, category, channels)"]
    CRIT{"priority == critical?"}
    MAND["All requested channels"]
    G{"Global enabled?"}
    C{"Category enabled?"}
    EFF["Requested channels AND<br/>category override<br/>(or channel prefs)"]
    CHAN{"Channel enabled?"}
    QH{"In quiet hours?"}
    FREQ{"Under the channel's<br/>frequency cap?"}
    HARD{"Hard suppression?<br/>(STOP, hard bounce,<br/>dead token)"}
    DISPATCH["Dispatch on this channel"]
    DEFER["Defer to end of<br/>quiet hours"]
    DROP["Drop or skip,<br/>record the reason"]

    IN --> CRIT
    CRIT -- yes --> MAND --> HARD
    CRIT -- no --> G
    G -- no --> DROP
    G -- yes --> C
    C -- no --> DROP
    C -- yes --> EFF --> CHAN
    CHAN -- no --> DROP
    CHAN -- yes --> QH
    QH -- yes --> DEFER
    QH -- no --> FREQ
    FREQ -- no --> DROP
    FREQ -- yes --> HARD
    HARD -- yes --> DROP
    HARD -- no --> DISPATCH
```

*Preference resolution: critical notices skip every user-preference gate but not hard suppressions; everything else passes global, category, channel, quiet-hours and frequency-cap checks in that order.*

The cascade short-circuits on the first "no", and channels are evaluated independently: opting out of `email` for `marketing` does not affect `push` for the same category. Drops record a structured reason (`global_off`, `category_off`, `channel_off`, `frequency_capped`, `suppressed`) so analytics can attribute "not delivered" to user choice rather than infrastructure failure.

The `critical` bypass is a privilege, so guard it. Which categories may claim it (security alerts, transaction confirmations) belongs in platform configuration that a marketing producer cannot set. Hard suppressions still apply because they are legal or technical: an SMS `STOP`, a hard-bounced address, a token the provider has rejected.

### Device registry

Maintains push tokens per user, per device.

```typescript title="device-token.ts"
interface DeviceToken {
  userId: string
  deviceId: string
  platform: "ios" | "android" | "web"
  token: string
  tokenType: "apns" | "fcm" | "web_push"
  appVersion: string
  lastSeen: Date
  createdAt: Date
  updatedAt: Date
  status: "active" | "stale" | "invalid"
}
```

**Token lifecycle:**

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Active: App install / token register
    Active --> Active: Periodic re-upload\n(at least monthly)
    Active --> Active: Token refresh callback
    Active --> Stale: 30 days inactive
    Stale --> Active: User opens app\n(token re-validated)
    Active --> Invalid: FCM 404 / APNs 410\non send
    Stale --> Invalid: FCM 404 / APNs 410\non send
    Active --> Expired: 270 days inactive\n(Android FCM)
    Stale --> Expired: 270 days inactive\n(Android FCM)
    Invalid --> [*]: Purge from registry
    Expired --> [*]: Purge from registry
```

*Device token lifecycle: tokens transition through Active, Stale, Invalid, and Expired states based on app activity, FCM error responses, and the 270-day inactivity policy.*

| Event                              | Action                                  |
| ---------------------------------- | --------------------------------------- |
| App install                        | Register new token.                     |
| App launch                         | Re-upload the token with a timestamp at least monthly (more often than weekly adds nothing). |
| Token refresh callback             | Update token; mark previous invalid.    |
| FCM `UNREGISTERED` (404) or APNs `Unregistered` (410) | Mark token invalid immediately. |
| 30 days inactive                   | Mark token stale (deprioritize).        |
| 270 days inactive (Android FCM)    | Token is automatically expired by FCM and subsequent sends return `UNREGISTERED` ([FCM: manage tokens](https://firebase.google.com/docs/cloud-messaging/manage-tokens)). |

> [!TIP]
> Track FCM's `droppedDeviceInactive` and `droppedTooManyPendingMessages` metrics (Android, from the FCM Data API) to detect token-base rot and pile-ups of non-collapsible messages before they erode delivery rate ([FCM message delivery](https://firebase.google.com/docs/cloud-messaging/understand-delivery)).

> [!NOTE]
> FCM is moving from registration tokens to Firebase Installation IDs (FIDs) for targeting app instances. The [Android SDK 25.1.0](https://firebase.google.com/support/release-notes/android) (June 2026) added FID registration and deprecated `getToken`/`onNewToken`, and the [Node Admin SDK 14.1.0](https://firebase.google.com/support/release-notes/admin/node) deprecated the `token` message property. Both identifiers work during the transition, so keep the registry's identifier field provider-agnostic ([FCM: manage registrations](https://firebase.google.com/docs/cloud-messaging/manage-tokens)).

### Router service

The orchestration layer that turns a "ready-to-send" notification into one or more provider calls.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    IN["Notification dequeued<br/>(user_id, notification_id,<br/>category)"]
    CRIT{"Critical?"}
    PREF{"Preferences<br/>allow it?"}
    QUIET{"Quiet hours<br/>active?"}
    AGG{"Aggregation<br/>rule matches?"}
    RATE{"Rate-limit<br/>tokens left?"}
    CHAN["Select channels<br/>(preference + fallback)"]
    DROP_PREF["Drop:<br/>opted out"]
    DEFER_QUIET["Defer to<br/>quiet-hours end"]
    DEFER_RATE["Defer or drop:<br/>rate exceeded"]
    BUFFER["Buffer for<br/>digest window"]
    DISPATCH["Dispatch to<br/>channel processors"]

    IN --> CRIT
    CRIT -- yes --> CHAN
    CRIT -- no --> PREF
    PREF -- no --> DROP_PREF
    PREF -- yes --> QUIET
    QUIET -- yes --> DEFER_QUIET
    QUIET -- no --> AGG
    AGG -- yes --> BUFFER
    AGG -- no --> RATE
    RATE -- no --> DEFER_RATE
    RATE -- yes --> CHAN
    CHAN --> DISPATCH
```

*Router decision flow. Critical traffic goes straight to channel selection.*

The order matters. Cheap rejections come first, and aggregation sits *before* the rate limit so that fifty buffered likes cost one token (for the digest) instead of fifty:

1. **Preference:** is the user opted in for this category on any channel?
2. **Quiet hours:** is the user in their do-not-disturb window?
3. **Aggregation:** does this match a digest rule?
4. **Rate limit:** are there tokens left for this channel?
5. **Channel selection:** apply preference and fallback rules.
6. **Dispatch:** publish to the per-channel processor topics.

Deduplication happens later, in the channel processors, right before the provider call (see [Deduplication service](#deduplication-service)). That catches Kafka redeliveries from any earlier hop.

### Channel processors

One independent worker pool per channel. Isolation matters: an SES outage must not block APNs throughput.

**Push processor:**

- Maintains long-lived HTTP/2 connections to APNs and FCM.
- Claims the delivery in the dedup store before sending, and marks it sent after the provider accepts.
- Token-based auth (JWT) for APNs; service-account auth for FCM.
- Respects FCM's 600 000 messages-per-minute quota with a local token bucket and exponential backoff on 429 ([FCM throttling and quotas](https://firebase.google.com/docs/cloud-messaging/throttling-and-quotas)).
- Maps provider error codes to retry / drop / mark-invalid actions.

**Email processor:**

- Manages sender reputation and IP warm-up (45-day curve for SES dedicated IPs).
- Handles bounces (hard / soft) and complaints; auto-suppresses repeat offenders.
- Implements **RFC 8058 one-click unsubscribe** with `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers, required on marketing and subscribed mail from bulk senders (about 5 000+ messages/day to Gmail; Gmail's one-click deadline was June 2024, and Yahoo has a similar requirement) ([Gmail: email sender guidelines](https://support.google.com/a/answer/81126), [Yahoo sender best practices](https://senders.yahooinc.com/best-practices/), [RFC 8058](https://datatracker.ietf.org/doc/html/rfc8058)).
- Tracks open and click events via a tracking pixel and signed redirect URLs.

**SMS processor:**

- Routes to the appropriate sender type (short code, long code, or toll-free).
- Splits messages > 160 GSM-7 chars into concatenated segments with the appropriate UDH headers.
- Honors STOP keyword opt-outs (carrier-mandated in the US).
- Throttles to the carrier's MPS — 100 MPS per short code, variable for A2P 10DLC.

**In-app processor:**

- Delivers via WebSocket for connected clients.
- Falls back to a `/notifications` polling endpoint plus `lastSeen` cursor for disconnected clients.
- Aggregates badge counts and read/unread state.

### Channel fallback

Fallback means trying another channel when the first one does not get through. The awkward part is knowing that it did not.

| Signal on the first channel            | What it tells you                   | Reasonable action                          |
| -------------------------------------- | ----------------------------------- | ------------------------------------------ |
| No active device token                 | Push cannot work                    | Fall back immediately                      |
| Terminal provider error (dead token)   | That device is gone                 | Try other devices, then fall back          |
| Retries exhausted                      | Provider or path is unhealthy       | Fall back, and alert if it happens in bulk |
| Accepted, but no open within N minutes | Very little: push acks are not reads | Escalate only for `critical`               |

Implement the last row as a scheduled check, not a sleeping worker: write a deferred "escalate" task when the push is accepted, and drop it if the app reports the notification as seen. Since APNs gives no device-side receipt, some users will get both the push and the SMS. That is acceptable for a suspicious-login alert and expensive for anything chatty, so fallback is a per-category policy with an SMS budget, not a default.

### Delivery receipts

Provider acknowledgement is a two-phase contract: a synchronous ack on the send call ("we accepted the message") and an asynchronous receipt ("we delivered / the user opened it / it bounced"). Both phases must reconcile back into the same `delivery_status` row keyed by `notification_id`.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CP as Channel processor
    participant Pv as Provider (APNs/FCM/SES/Twilio)
    participant Dev as End device / inbox
    participant CB as Callback ingestor (webhook/SNS)
    participant DS as delivery_status (Cassandra)
    participant TR as Tracing pipeline

    CP->>Pv: Send notification (HTTP/2 / API / SMTP)
    Pv-->>CP: Sync ack: provider_id or 4xx/5xx
    CP->>DS: status=sent OR failed, provider_id, attempt
    CP->>TR: span: provider-ack

    alt Failure (retryable)
        CP->>CP: schedule retry (exp. backoff + jitter)
    else Failure (terminal: invalid token)
        CP->>DS: status=failed, error_code
        CP->>CP: mark token invalid
    end

    Pv-)Dev: Deliver
    Dev-)CB: Open / click (app SDK, pixel, signed link)
    Pv-)CB: Async receipt or bounce (BigQuery / SNS / status webhook)
    CB->>DS: status=delivered/opened/clicked/bounced, timestamp
    CB->>TR: span link to notification trace
```

*Delivery receipts: synchronous provider ack writes the first status row; an async webhook/Pub-Sub event merges the terminal state (delivered, opened, bounced) back into the same row.*

| Channel | Sync ack source | Async receipt source |
| ------- | --------------- | -------------------- |
| FCM     | HTTP v1 send response (message `name` or error code) | BigQuery export (`MESSAGE_ACCEPTED`, `MESSAGE_DELIVERED`; delivery events are opt-in); aggregated drop reasons via the FCM Data API ([FCM message delivery](https://firebase.google.com/docs/cloud-messaging/understand-delivery)). |
| APNs    | HTTP/2 response status + `apns-id` | No per-message delivery receipt — Apple does not expose device-side ack to providers; rely on app-side analytics for "opened". |
| SES     | SendEmail API response (`MessageId`) | SNS topic events: `Delivery`, `Bounce`, `Complaint`, `Open`, `Click` ([SES event publishing](https://docs.aws.amazon.com/ses/latest/dg/monitor-using-event-publishing.html)). |
| Twilio  | REST API response with `sid` and initial status | Status callback URL: `queued` → `sent` → `delivered` / `failed` / `undelivered` ([Twilio status callbacks](https://www.twilio.com/docs/messaging/guides/track-outbound-message-status)). |

The callback ingestor is its own service so a callback storm (e.g., a bounce surge) cannot back-pressure the channel processors. Callbacks are idempotent on `(notification_id, channel, device_id, status)` because providers retry their webhooks freely.

## API design

### Send notification

**`POST /api/v1/notifications`**

```json title="POST /api/v1/notifications request"
{
  "notificationId": "uuid-client-generated",
  "templateId": "order_shipped",
  "recipients": [
    {
      "userId": "user_123",
      "variables": {
        "orderId": "ORD-456",
        "trackingUrl": "https://track.example.com/ORD-456"
      }
    }
  ],
  "priority": "high",
  "channels": ["push", "email"],
  "options": {
    "ttl": 86400,
    "collapseKey": "order_update_ORD-456",
    "scheduledAt": null
  }
}
```

```json title="202 Accepted response"
{
  "requestId": "req_abc123",
  "notificationId": "uuid-client-generated",
  "status": "accepted",
  "recipientCount": 1,
  "estimatedDelivery": "2026-01-21T10:00:05Z"
}
```

| Code | Error                    | When                                    |
| ---- | ------------------------ | --------------------------------------- |
| 400  | `INVALID_TEMPLATE`       | Template missing or variables fail schema validation. |
| 400  | `INVALID_RECIPIENT`      | User ID not found in identity service.  |
| 409  | `DUPLICATE_NOTIFICATION` | `notificationId` already processed inside dedup window. |
| 429  | `RATE_LIMITED`           | Producer-level rate limit exceeded.      |

### Bulk send

**`POST /api/v1/notifications/bulk`**

```json title="POST /api/v1/notifications/bulk request"
{
  "notificationId": "bulk_uuid",
  "templateId": "weekly_digest",
  "recipientQuery": {
    "segment": "active_users_7d",
    "excludeOptedOut": true
  },
  "priority": "low",
  "channels": ["email"],
  "options": {
    "spreadOverMinutes": 60,
    "respectQuietHours": true
  }
}
```

`spreadOverMinutes` is the platform's protection against burst-send anti-patterns: large segments are scheduled to deliver evenly across the window so SES, FCM, and downstream queues don't see a vertical wall of traffic.

### Get notification status

**`GET /api/v1/notifications/{notificationId}/status`**

```json title="status response"
{
  "notificationId": "uuid",
  "status": "delivered",
  "recipients": [
    {
      "userId": "user_123",
      "channels": {
        "push": {
          "status": "delivered",
          "deliveredAt": "2026-01-21T10:00:02Z",
          "openedAt": "2026-01-21T10:05:00Z"
        },
        "email": {
          "status": "sent",
          "sentAt": "2026-01-21T10:00:03Z",
          "openedAt": null
        }
      }
    }
  ]
}
```

### User preferences

**`GET /api/v1/users/{userId}/preferences`**

```json title="preferences response"
{
  "userId": "user_123",
  "globalEnabled": true,
  "quietHours": {
    "enabled": true,
    "start": "22:00",
    "end": "07:00",
    "timezone": "America/New_York"
  },
  "channels": {
    "push": { "enabled": true },
    "email": { "enabled": true, "frequency": { "maxPerDay": 10 } },
    "sms": { "enabled": false }
  },
  "categories": {
    "marketing": { "enabled": false },
    "order_updates": { "enabled": true, "channels": ["push", "email"] },
    "security": { "enabled": true, "channels": ["push", "sms", "email"] }
  }
}
```

**`PATCH /api/v1/users/{userId}/preferences`** — partial update; the patch is applied with optimistic locking and an audit row is appended on every change.

### Device registration

**`POST /api/v1/devices`**

```json title="device registration request"
{
  "userId": "user_123",
  "deviceId": "device_abc",
  "platform": "ios",
  "token": "apns_token_xyz",
  "appVersion": "3.2.1"
}
```

### Notification history

**`GET /api/v1/users/{userId}/notifications?limit=50&cursor=xxx`**: cursor-paginated listing for the user's notification surface. A `since=<timestamp>` filter serves reconnect catch-up.

## Data modeling

### Notification record (Cassandra)

Cassandra is a strong fit for the notification log: high write volume, time-series access pattern, and per-user TTL. The partition key includes a time bucket so partitions stay under about 100 MB, the size at which Cassandra logs large-partition warnings by default ([cassandra.yaml](https://cassandra.apache.org/doc/4.0/cassandra/configuration/cass_yaml_file.html)).

```sql title="notifications table"
CREATE TYPE notification_content (
    title TEXT,
    body TEXT,
    data MAP<TEXT, TEXT>,
    image_url TEXT
);

CREATE TABLE notifications (
    user_id UUID,
    bucket DATE,           -- daily bucket; bound partition size for power users
    created_at TIMESTAMP,
    notification_id UUID,
    template_id TEXT,
    priority TEXT,
    content FROZEN<notification_content>,
    channels SET<TEXT>,
    status TEXT,
    delivery_attempts INT,
    PRIMARY KEY ((user_id, bucket), created_at, notification_id)
) WITH CLUSTERING ORDER BY (created_at DESC, notification_id ASC)
  AND default_time_to_live = 7776000  -- 90 days
  AND compaction = { 'class': 'TimeWindowCompactionStrategy',
                     'compaction_window_unit': 'DAYS',
                     'compaction_window_size': 1 };

-- Direct lookup by notification_id (for status endpoint)
CREATE TABLE notifications_by_id (
    notification_id UUID,
    user_id UUID,
    bucket DATE,
    created_at TIMESTAMP,
    template_id TEXT,
    priority TEXT,
    content FROZEN<notification_content>,
    channels SET<TEXT>,
    status TEXT,
    PRIMARY KEY ((notification_id), user_id)  -- one request can have many recipients
);
```

> [!IMPORTANT]
> Without the `bucket` partition component, a power-user partition grows unbounded and TWCS compaction stops being effective. Pick the bucket size (hour vs day) so the largest expected partition stays under ~100 MB.

### Delivery status (Cassandra)

```sql title="delivery_status table"
CREATE TABLE delivery_status (
    notification_id UUID,
    channel TEXT,
    user_id UUID,
    device_id TEXT,     -- '' for email and SMS (clustering columns cannot be null)
    status TEXT,        -- queued, sent, delivered, failed, opened, clicked
    provider_id TEXT,   -- APNs message ID, SES message ID, etc.
    error_code TEXT,
    error_message TEXT,
    timestamp TIMESTAMP,
    -- Segment-wide sends need a bucket in the partition key
    PRIMARY KEY ((notification_id), user_id, channel, device_id)
);

-- Time-bucketed retry index
CREATE TABLE failed_deliveries (
    retry_bucket INT,   -- hour bucket; bound the per-bucket scan size
    shard INT,          -- hash(user_id) % 16, so one hour is not one hot partition
    notification_id UUID,
    channel TEXT,
    user_id UUID,
    device_id TEXT,     -- '' for email and SMS
    attempt_count INT,
    last_error TEXT,
    next_retry_at TIMESTAMP,
    PRIMARY KEY ((retry_bucket, shard), next_retry_at, notification_id, user_id, channel, device_id)
) WITH CLUSTERING ORDER BY (next_retry_at ASC);
```

### User preferences (PostgreSQL)

```sql title="user_preferences table"
CREATE TABLE user_preferences (
    user_id UUID PRIMARY KEY,
    global_enabled BOOLEAN DEFAULT true,
    quiet_hours JSONB,   -- {"enabled":true,"start":"22:00","end":"07:00","tz":"America/New_York"}
    channel_prefs JSONB,
    category_prefs JSONB,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE preference_history (
    id BIGSERIAL PRIMARY KEY,
    user_id UUID NOT NULL,
    changed_at TIMESTAMPTZ DEFAULT NOW(),
    change_type TEXT,    -- 'opt_in', 'opt_out', 'update'
    old_value JSONB,
    new_value JSONB,
    source TEXT          -- 'user', 'system', 'compliance'
);

CREATE INDEX idx_pref_history_user ON preference_history(user_id, changed_at DESC);
```

### Device tokens (PostgreSQL + Redis)

```sql title="device_tokens table"
CREATE TABLE device_tokens (
    device_id TEXT PRIMARY KEY,
    user_id UUID NOT NULL,
    platform TEXT NOT NULL,
    token TEXT NOT NULL,
    token_type TEXT NOT NULL,
    app_version TEXT,
    last_seen TIMESTAMPTZ,
    status TEXT DEFAULT 'active',
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_tokens_user ON device_tokens(user_id);
CREATE INDEX idx_tokens_status ON device_tokens(status) WHERE status = 'active';
```

```redis title="Redis cache structure"
# User's active tokens (set)
SADD user:tokens:{user_id} {device_id_1} {device_id_2}

# Token details (hash)
HSET token:{device_id}
    user_id "user_123"
    platform "ios"
    token "apns_xyz"
    token_type "apns"
    status "active"

# Liveness marker (TTL drives stale-detection job)
SETEX token:active:{device_id} 2592000 "1"  # 30 days
```

### Templates (PostgreSQL)

```sql title="notification_templates tables"
CREATE TABLE notification_templates (
    template_id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    channels JSONB NOT NULL,
    variables JSONB,
    default_locale TEXT DEFAULT 'en',
    is_active BOOLEAN DEFAULT true,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    version INT DEFAULT 1
);

CREATE TABLE template_translations (
    template_id TEXT REFERENCES notification_templates(template_id),
    locale TEXT,
    channels JSONB NOT NULL,
    PRIMARY KEY (template_id, locale)
);

CREATE TABLE template_versions (
    template_id TEXT,
    version INT,
    channels JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    created_by TEXT,
    PRIMARY KEY (template_id, version)
);
```

### Database selection matrix

| Data type        | Store              | Rationale                                                |
| ---------------- | ------------------ | -------------------------------------------------------- |
| Notifications    | Cassandra          | Time-series, high write volume, native TTL.              |
| Delivery status  | Cassandra          | High write volume, time-bucketed scan for retry.         |
| User preferences | PostgreSQL + Redis | ACID for changes, cached for hot reads.                  |
| Device tokens    | PostgreSQL + Redis | Relational queries; cached for delivery hot path.        |
| Templates        | PostgreSQL         | Low volume; needs version history and constraints.       |
| Deduplication    | Redis              | TTL semantics, atomic `SET NX`, sub-millisecond lookups. |
| Rate limits      | Redis              | Atomic INCR, sliding windows via Lua scripts.            |
| Analytics        | ClickHouse         | Columnar aggregations across billions of records.        |

## Low-level design

### Deduplication service

The claim has to coexist with at-least-once delivery. A single `SET NX` with a 48-hour TTL taken *before* the send would be wrong: if the worker crashed between the claim and the provider call, the redelivered message would be discarded as a duplicate and lost. So the claim has two states: a short-lived `pending` lease, and a long-lived `sent` marker written only after the provider accepts.

The key is per delivery (notification, channel, device), so a failed push does not block the email, and one bad device does not block another.

```typescript title="DeduplicationService" collapse={1-10}
type Claim = "claimed" | "in_flight" | "done"

class DeduplicationService {
  private readonly redis: RedisCluster
  private readonly LEASE_TTL = 60 // must exceed the provider call timeout
  private readonly DEDUP_TTL = 172800 // 48 hours in seconds

  private key(userId: string, notificationId: string, channel: string, deviceId = "") {
    return `dedup:${userId}:${notificationId}:${channel}:${deviceId}`
  }

  async claim(userId: string, notificationId: string, channel: string, deviceId?: string): Promise<Claim> {
    const key = this.key(userId, notificationId, channel, deviceId)

    // SET NX returns "OK" if the key was set (new), null if it already existed
    const result = await this.redis.set(key, "pending", { NX: true, EX: this.LEASE_TTL })
    if (result !== null) return "claimed"

    // "in_flight": do not acknowledge the message, retry it after the lease
    return (await this.redis.get(key)) === "sent" ? "done" : "in_flight"
  }

  async markSent(userId: string, notificationId: string, channel: string, deviceId?: string): Promise<void> {
    await this.redis.set(this.key(userId, notificationId, channel, deviceId), "sent", { EX: this.DEDUP_TTL })
  }

  // On a retryable provider error, free the claim so the retry can take it
  async release(userId: string, notificationId: string, channel: string, deviceId?: string): Promise<void> {
    await this.redis.del(this.key(userId, notificationId, channel, deviceId))
  }

  // Only worth it in front of a disk-backed dedup store
  async checkBloomFilter(userId: string, notificationId: string): Promise<boolean> {
    return await this.redis.bf.exists(`bloom:dedup:${userId}`, notificationId)
  }
}
```

One duplicate window remains: the provider accepts the send and the worker dies before `markSent`. Nothing on your side of the network can close it, which is what "at-least-once" means. A provider collapse key makes the duplicate replace the first banner instead of stacking.

The dedup window is one of the largest Redis working sets, and per-delivery keys make it larger than the per-notification estimate above. If the authoritative store moves to disk, put a Bloom filter in front of it as a fast "definitely not a duplicate" check. In front of Redis it saves nothing, because a new key still has to be written.

> [!NOTE]
> Twilio Segment runs an analogous design at much larger scale — as reported in 2017, 60 billion keys in 1.5 TB of RocksDB with a 4-week dedup window after processing 200 billion messages ([Twilio Segment: exactly-once delivery](https://www.twilio.com/en-us/blog/insights/exactly-once-delivery)). If your dedup working set exceeds Redis economics, that's the migration path.

### Rate limiter

Token bucket per `(user_id, channel)` is the right default for notifications because legitimate user activity is bursty (a checkout flow can fire 3–5 notifications back-to-back) but the long-term cap must hold ([Stripe: scaling your API with rate limiters](https://stripe.com/blog/rate-limiters)). The sketch below uses simpler fixed-window counters, which allow up to twice the limit across a window boundary; swap in a token bucket where that matters.

```typescript title="RateLimiter" collapse={1-12}
interface RateLimitConfig {
  channel: string
  maxPerHour: number
  maxPerDay: number
}

class RateLimiter {
  private readonly redis: RedisCluster

  async checkAndConsume(
    userId: string,
    channel: string,
    config: RateLimitConfig,
  ): Promise<{ allowed: boolean; retryAfter?: number }> {
    // {userId} is a hash tag: both keys must share a Redis Cluster slot for one script
    const hourKey = `ratelimit:{${userId}}:${channel}:hour:${this.getCurrentHour()}`
    const dayKey = `ratelimit:{${userId}}:${channel}:day:${this.getCurrentDay()}`

    // Lua for atomic check-and-increment with rollback on overflow
    const result = await this.redis.eval(
      `
      local hourCount = redis.call('INCR', KEYS[1])
      if hourCount == 1 then
        redis.call('EXPIRE', KEYS[1], 3600)
      end

      local dayCount = redis.call('INCR', KEYS[2])
      if dayCount == 1 then
        redis.call('EXPIRE', KEYS[2], 86400)
      end

      if hourCount > tonumber(ARGV[1]) then
        redis.call('DECR', KEYS[1])
        redis.call('DECR', KEYS[2])
        return {0, redis.call('TTL', KEYS[1])}
      end

      if dayCount > tonumber(ARGV[2]) then
        redis.call('DECR', KEYS[1])
        redis.call('DECR', KEYS[2])
        return {0, redis.call('TTL', KEYS[2])}
      end

      return {1, 0}
    `,
      [hourKey, dayKey],
      [config.maxPerHour, config.maxPerDay],
    )

    return {
      allowed: result[0] === 1,
      retryAfter: result[1] > 0 ? result[1] : undefined,
    }
  }
}
```

**Channel-specific provider caps to track separately from per-user caps:**

| Channel      | Provider cap                                       | Enforcement                                  |
| ------------ | -------------------------------------------------- | -------------------------------------------- |
| FCM          | 600K messages/min per project ([throttling docs](https://firebase.google.com/docs/cloud-messaging/throttling-and-quotas)) | Local token bucket; exponential backoff on 429. |
| APNs         | No published numeric cap; throttles abuse          | Watch for 429, `GOAWAY`, and `SHUTDOWN` reasons; back off per stream. |
| SES          | Account-specific, adjustable; sandbox 1/sec        | Read current quota from Service Quotas API on startup. |
| SMS (Twilio) | 100 MPS short code; 12–225 SMS MPS for 10DLC       | Per-sender queue with rate-limited consumer. |

### Notification aggregator

Collapses similar notifications into a digest within a configurable window. Knock describes two implementation patterns — **batch-on-write** (open a buffer keyed by recipient + collapse key when the first event arrives, flush at the end of the window) and **batch-on-read** (periodic cron scans for unsent notifications and groups them) ([Knock: building a batched notification engine](https://knock.app/blog/building-a-batched-notification-engine)). The implementation below is batch-on-write, which scales better with sustained load.

```typescript title="NotificationAggregator" collapse={1-15}
interface AggregationRule {
  category: string
  collapseKey: string // template, e.g., "likes_{postId}"
  windowSeconds: number
  minCount: number
  maxCount: number
  digestTemplate: string // "{{count}} people liked your post"
}

class NotificationAggregator {
  private readonly redis: RedisCluster

  async shouldAggregate(
    userId: string,
    notification: Notification,
    rule: AggregationRule,
  ): Promise<{ aggregate: boolean; pending: Notification[] }> {
    const collapseKey = this.renderCollapseKey(rule.collapseKey, notification)
    const bufferKey = `agg:${userId}:${collapseKey}`

    const count = await this.redis.rpush(bufferKey, JSON.stringify(notification))

    // The first event opens the window: schedule exactly one flush, and keep
    // the key alive past the window so that flush still finds it
    if (count === 1) {
      await this.redis.expire(bufferKey, rule.windowSeconds * 2)
      await this.scheduleFlush(userId, collapseKey, rule.windowSeconds)
    }

    if (count >= rule.maxCount) {
      // Read and delete atomically (MULTI or Lua), or a concurrent push is lost
      const pending = await this.flushBuffer(bufferKey)
      return { aggregate: true, pending }
    }

    // Held in the buffer; the flush sends events individually if fewer than minCount
    return { aggregate: true, pending: [] }
  }

  async createDigest(notifications: Notification[], rule: AggregationRule): Promise<Notification> {
    const count = notifications.length
    const actors = [...new Set(notifications.map((n) => n.actorId))].slice(0, 3)

    return {
      ...notifications[0],
      content: {
        title: this.renderTemplate(rule.digestTemplate, { count, actors }),
        body: `${actors[0]} and ${count - 1} others`,
      },
      metadata: {
        aggregatedCount: count,
        originalIds: notifications.map((n) => n.notificationId),
      },
    }
  }
}
```

**Common aggregation patterns:**

| Notification type | Collapse key          | Window | Digest format                       |
| ----------------- | --------------------- | ------ | ----------------------------------- |
| Post likes        | `likes_{postId}`      | 5 min  | "John and 5 others liked your post" |
| New followers     | `followers_{userId}`  | 1 hour | "6 new followers today"             |
| Comment replies   | `replies_{commentId}` | 10 min | "3 new replies to your comment"     |

> [!TIP]
> Provider-side collapse is a *separate* mechanism from server-side aggregation. FCM's `collapse_key` (for data messages, since notification messages are always collapsible and ignore it; at most 4 distinct keys are kept per registration while the device is offline ([FCM collapsible messages](https://firebase.google.com/docs/cloud-messaging/customize-messages/collapsible-message-types))) and APNs' `apns-collapse-id` (max 64 bytes ([APNs docs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns))) replace banners on the device, not in your queue. Use both: server-side aggregation reduces volume, provider collapse cleans up the device.

### Priority router

```typescript title="PriorityRouter" collapse={1-12}
enum NotificationPriority {
  CRITICAL = "critical", // Security alerts, transaction confirmations
  HIGH = "high",         // Direct messages, mentions
  NORMAL = "normal",     // Social notifications, updates
  LOW = "low",           // Marketing, digests
}

class PriorityRouter {
  private readonly queues: Map<NotificationPriority, KafkaProducer>

  async route(notification: EnrichedNotification): Promise<void> {
    const priority = this.determinePriority(notification)
    const queue = this.queues.get(priority)

    // Partition by user_id so rate limiting and aggregation co-locate
    await queue.send({
      topic: `notifications.${priority}`,
      messages: [
        {
          key: notification.userId,
          value: JSON.stringify(notification),
          headers: {
            "notification-id": notification.notificationId,
            "created-at": Date.now().toString(),
          },
        },
      ],
    })
  }

  private determinePriority(notification: EnrichedNotification): NotificationPriority {
    if (notification.category === "security") return NotificationPriority.CRITICAL
    if (notification.category === "transaction") return NotificationPriority.CRITICAL

    if (notification.category === "message") return NotificationPriority.HIGH
    if (notification.category === "mention") return NotificationPriority.HIGH

    if (notification.category === "marketing") return NotificationPriority.LOW
    if (notification.category === "digest") return NotificationPriority.LOW

    return NotificationPriority.NORMAL
  }
}
```

> [!NOTE]
> Kafka guarantees ordering only within a partition ([Apache Kafka docs](https://kafka.apache.org/documentation/#intro_concepts_and_terms)), so keying by `user_id` gives you per-user ordering across all of a user's notifications inside a single priority topic. Cross-priority ordering is not guaranteed and should not be relied on by clients.

**Per-priority queue configuration:**

| Priority | Partitions | Consumer parallelism  | Target max latency |
| -------- | ---------- | --------------------- | ------------------ |
| Critical | 50         | 50 workers            | 500 ms             |
| High     | 100        | 100 workers           | 2 s                |
| Normal   | 200        | 200 workers           | 10 s               |
| Low      | 50         | 50 workers (off-peak) | Best effort        |

### Push delivery with retry

```typescript title="PushProcessor" collapse={1-20}
interface PushDeliveryResult {
  success: boolean
  messageId?: string
  errorCode?: string
  shouldRetry: boolean
  invalidToken: boolean
}

class PushProcessor {
  private readonly fcm: FirebaseMessaging
  private readonly apns: ApnsClient
  private readonly deviceRegistry: DeviceRegistry

  async deliver(notification: Notification, device: DeviceToken): Promise<PushDeliveryResult> {
    try {
      if (device.tokenType === "fcm") {
        return await this.deliverFcm(notification, device)
      } else if (device.tokenType === "apns") {
        return await this.deliverApns(notification, device)
      }
    } catch (error) {
      return this.handleError(error, device)
    }
  }

  private async deliverFcm(notification: Notification, device: DeviceToken): Promise<PushDeliveryResult> {
    const message = {
      // Admin Node 14.1.0+ deprecates `token`; use `fid` once clients register FIDs
      token: device.token,
      notification: {
        title: notification.content.title,
        body: notification.content.body,
      },
      data: notification.content.data,
      android: {
        priority: notification.priority === "critical" ? "high" : "normal",
        ttl: notification.ttl * 1000,
        collapseKey: notification.collapseKey, // ignored when a `notification` block is sent
      },
    }

    const response = await this.fcm.send(message)
    return { success: true, messageId: response, shouldRetry: false, invalidToken: false }
  }

  private handleError(error: any, device: DeviceToken): PushDeliveryResult {
    const errorCode = error.code

    // Invalid token — remove immediately
    if (["messaging/invalid-registration-token", "messaging/registration-token-not-registered"].includes(errorCode)) {
      this.deviceRegistry.markInvalid(device.deviceId)
      return { success: false, errorCode, shouldRetry: false, invalidToken: true }
    }

    // Rate limited — retry with backoff
    if (errorCode === "messaging/message-rate-exceeded") {
      return { success: false, errorCode, shouldRetry: true, invalidToken: false }
    }

    // Server error — retry with backoff
    if (["messaging/internal-error", "messaging/server-unavailable"].includes(errorCode)) {
      return { success: false, errorCode, shouldRetry: true, invalidToken: false }
    }

    return { success: false, errorCode, shouldRetry: false, invalidToken: false }
  }
}
```

### Retry service with exponential backoff

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant W as Worker
    participant P as Provider (FCM/APNs/SES)
    participant RS as Retry Scheduler
    participant DLQ as Dead Letter Queue
    participant M as Metrics

    W->>P: Send notification (attempt 1)
    P-->>W: 5xx / 429 / transient
    W->>RS: Schedule retry @ t+1s ±jitter
    RS->>W: Re-deliver (attempt 2)
    W->>P: Send (attempt 2)
    P-->>W: 5xx / 429 / transient
    W->>RS: Schedule retry @ t+2s ±jitter
    Note over W,RS: Backoff: 1s, 2s, 4s, 8s, ... cap 5min
    RS->>W: Re-deliver (attempt N)
    W->>P: Send (attempt N)
    P-->>W: 5xx / 429 / transient
    W->>DLQ: Enqueue (max attempts exceeded)
    W->>M: Increment notifications.dlq.count
```

*Retry with exponential backoff and dead-letter handoff: capped exponential backoff plus jitter, with DLQ after max attempts.*

```typescript title="RetryService" collapse={1-15}
interface RetryConfig {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
  jitterFactor: number
}

class RetryService {
  private readonly defaultConfig: RetryConfig = {
    maxAttempts: 5,
    baseDelayMs: 1000,
    maxDelayMs: 300000, // 5 minutes
    jitterFactor: 0.2,
  }

  async scheduleRetry(
    notification: Notification,
    channel: string,
    deviceId: string, // '' for email and SMS
    attemptCount: number, // sends already made, starting at 1
    config: RetryConfig = this.defaultConfig,
  ): Promise<void> {
    if (attemptCount >= config.maxAttempts) {
      await this.moveToDlq(notification, channel)
      return
    }

    const delay = this.calculateDelay(attemptCount, config)
    const retryBucket = Math.floor((Date.now() + delay) / 3600000) // hour bucket

    await this.cassandra.execute(
      `
      INSERT INTO failed_deliveries (
        retry_bucket, shard, notification_id, channel, user_id, device_id,
        attempt_count, last_error, next_retry_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
      [
        retryBucket,
        this.shardFor(notification.userId),
        notification.notificationId,
        channel,
        notification.userId,
        deviceId,
        attemptCount, // the scheduler increments it after the next send
        notification.lastError,
        new Date(Date.now() + delay),
      ],
    )
  }

  private calculateDelay(attempt: number, config: RetryConfig): number {
    // Exponential backoff with jitter to avoid retry-storm thundering herds
    const exponentialDelay = config.baseDelayMs * Math.pow(2, attempt - 1) // 1s, 2s, 4s, ...
    const cappedDelay = Math.min(exponentialDelay, config.maxDelayMs)
    const jitter = cappedDelay * config.jitterFactor * Math.random()

    return Math.floor(cappedDelay + jitter)
  }

  private async moveToDlq(notification: Notification, channel: string): Promise<void> {
    await this.kafka.send({
      topic: "notifications.dlq",
      messages: [
        {
          key: notification.userId,
          value: JSON.stringify({
            notification,
            channel,
            reason: "max_retries_exceeded",
            timestamp: Date.now(),
          }),
        },
      ],
    })

    this.metrics.increment("notifications.dlq.count", {
      channel,
      category: notification.category,
    })
  }
}
```

### Quiet hours handler

```typescript title="QuietHoursHandler" collapse={1-10}
class QuietHoursHandler {
  async shouldDefer(
    userId: string,
    notification: Notification,
    preferences: UserPreferences,
  ): Promise<{ defer: boolean; deliverAt?: Date }> {
    // Critical notifications bypass quiet hours
    if (notification.priority === "critical") {
      return { defer: false }
    }

    if (!preferences.quietHours?.enabled) {
      return { defer: false }
    }

    const userNow = this.getUserLocalTime(preferences.quietHours.timezone)
    const isInQuietHours = this.isTimeInRange(userNow, preferences.quietHours.start, preferences.quietHours.end)

    if (!isInQuietHours) {
      return { defer: false }
    }

    const deliverAt = this.getQuietHoursEnd(preferences.quietHours.end, preferences.quietHours.timezone)

    return { defer: true, deliverAt }
  }

  private isTimeInRange(current: Date, start: string, end: string): boolean {
    const currentMinutes = current.getHours() * 60 + current.getMinutes()
    const [startHour, startMin] = start.split(":").map(Number)
    const [endHour, endMin] = end.split(":").map(Number)

    const startMinutes = startHour * 60 + startMin
    const endMinutes = endHour * 60 + endMin

    // Handle overnight ranges (e.g., 22:00 – 07:00)
    if (startMinutes > endMinutes) {
      return currentMinutes >= startMinutes || currentMinutes < endMinutes
    }

    return currentMinutes >= startMinutes && currentMinutes < endMinutes
  }
}
```

## Frontend considerations

### Real-time in-app notifications

```typescript title="NotificationClient" collapse={1-15}
class NotificationClient {
  private ws: WebSocket | null = null
  private reconnectAttempt = 0
  private readonly MAX_RECONNECT_DELAY = 30000

  async connect(): Promise<void> {
    // Browsers cannot set headers on a WebSocket, and a long-lived token in the
    // URL ends up in access logs. Trade it for a single-use, short-lived ticket.
    const res = await fetch("/api/v1/ws-ticket", { method: "POST", credentials: "include" })
    const { ticket } = await res.json()
    this.ws = new WebSocket(`wss://notifications.example.com/ws?ticket=${ticket}`)

    this.ws.onopen = () => {
      this.reconnectAttempt = 0
      this.syncMissedNotifications()
    }

    this.ws.onmessage = (event) => {
      const notification = JSON.parse(event.data)
      this.handleNotification(notification)
    }

    this.ws.onclose = () => {
      this.scheduleReconnect()
    }
  }

  // Full jitter, so a restarted gateway is not hit by every client at once
  private scheduleReconnect(): void {
    const cap = Math.min(1000 * 2 ** this.reconnectAttempt++, this.MAX_RECONNECT_DELAY)
    setTimeout(() => this.connect().catch(() => this.scheduleReconnect()), Math.random() * cap)
  }

  private handleNotification(notification: Notification): void {
    // The catch-up fetch and the socket can both deliver the same item
    if (this.store.has(notification.notificationId)) return

    this.incrementBadge()
    this.store.dispatch(addNotification(notification))
    localStorage.setItem("lastNotificationTimestamp", notification.createdAt)

    if (["critical", "high"].includes(notification.priority) && !document.hasFocus()) {
      this.showToast(notification)
    }

    if (notification.showBrowserNotification) {
      this.showBrowserNotification(notification)
    }
  }

  private async syncMissedNotifications(): Promise<void> {
    const params = new URLSearchParams({ limit: "50" })
    const lastSeen = localStorage.getItem("lastNotificationTimestamp")
    if (lastSeen) params.set("since", lastSeen) // absent on first run

    const response = await fetch(`/api/v1/notifications?${params}`)
    const { notifications } = await response.json()

    notifications.forEach((n) => this.handleNotification(n))
  }
}
```

### Notification list with virtualization

```typescript title="NotificationList.tsx" collapse={1-12}
interface NotificationListProps {
  userId: string
  pageSize: number
}

const NotificationList: React.FC<NotificationListProps> = ({ userId, pageSize }) => {
  const {
    data,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage
  } = useInfiniteQuery({
    initialPageParam: undefined,
    queryKey: ['notifications', userId],
    queryFn: ({ pageParam }) =>
      fetchNotifications(userId, { cursor: pageParam, limit: pageSize }),
    getNextPageParam: (lastPage) => lastPage.nextCursor
  })

  const notifications = data?.pages.flatMap(p => p.notifications) ?? []

  return (
    <VirtualList
      items={notifications}
      estimatedItemSize={80}
      onEndReached={() => hasNextPage && fetchNextPage()}
      renderItem={(notification) => (
        <NotificationItem
          key={notification.id}
          notification={notification}
          onRead={markAsRead}
        />
      )}
    />
  )
}
```

### Push permission flow

Ask from a user gesture, after explaining what will be sent. A prompt on page load is the easiest way to earn a permanent `denied`.

```typescript title="PushPermissionManager" collapse={1-10}
class PushPermissionManager {
  async requestPermission(): Promise<"granted" | "denied" | "default"> {
    if (Notification.permission === "granted") {
      await this.registerServiceWorker()
      return "granted"
    }

    if (Notification.permission === "denied") {
      return "denied"
    }

    const permission = await Notification.requestPermission()

    if (permission === "granted") {
      await this.registerServiceWorker()
      const token = await this.getFcmToken()
      await this.registerDevice(token)
    }

    return permission
  }

  private async registerServiceWorker(): Promise<void> {
    // `pushsubscriptionchange` fires inside the worker, not on the page:
    // handle it in sw.js and report the new subscription from there
    await navigator.serviceWorker.register("/sw.js")
  }
}
```

> [!NOTE]
> Web Push is the W3C/IETF standard underpinning browser notifications: the protocol is defined by [RFC 8030](https://datatracker.ietf.org/doc/html/rfc8030), payload encryption by [RFC 8291](https://datatracker.ietf.org/doc/html/rfc8291), and application-server identification (VAPID) by [RFC 8292](https://datatracker.ietf.org/doc/html/rfc8292). FCM Web Push is a transport over the same protocol.

## Infrastructure

### Cloud-agnostic component map

| Component      | Purpose                                 | Options                       |
| -------------- | --------------------------------------- | ----------------------------- |
| Message queue  | Event ingestion, priority routing       | Kafka, Pulsar, NATS JetStream |
| KV store       | Preferences, tokens, dedup, rate limits | Redis, KeyDB, Dragonfly       |
| Primary DB     | Templates, preferences, audit           | PostgreSQL, CockroachDB       |
| Time-series DB | Notification history, delivery status   | Cassandra, ScyllaDB, DynamoDB |
| Push gateway   | APNs/FCM delivery                       | Self-hosted, Firebase Admin   |
| Email gateway  | SMTP delivery                           | Postfix, SendGrid, SES API    |
| SMS gateway    | Carrier delivery                        | Twilio, Vonage, Bird (formerly MessageBird) |

### AWS reference architecture

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge["Edge"]
        R53["Route 53"]
        ALB["ALB"]
    end

    subgraph Compute["Compute (Fargate)"]
        API["Notification API"]
        ROUTER["Router workers"]
        CHANNELS["Channel workers\n(Push / Email / SMS / In-App)"]
        WS["WebSocket gateways"]
    end

    subgraph Streaming["Streaming"]
        MSK["Amazon MSK\n(Kafka, priority topics)"]
        DLQ["Dead-letter topic\n(on MSK)"]
    end

    subgraph State["State"]
        REDIS["ElastiCache Redis\n(prefs, dedup, rate-limit)"]
        RDS[("Amazon RDS\nPostgreSQL\n(templates, prefs)")]
        KEYSPACES[("Amazon Keyspaces\n(Cassandra-compatible)")]
    end

    subgraph External["Providers"]
        APNS["APNs"]
        FCM["FCM"]
        SES["Amazon SES"]
        TWILIO["Twilio"]
    end

    R53 --> ALB --> API
    API --> MSK
    MSK --> ROUTER
    ROUTER --> CHANNELS
    CHANNELS --> APNS & FCM & SES & TWILIO
    ROUTER --> REDIS
    ROUTER --> RDS
    ROUTER --> KEYSPACES
    WS --> REDIS
    CHANNELS -. fail .-> DLQ
```

*AWS reference architecture: Route 53 + ALB → Fargate workers; MSK priority backbone; ElastiCache hot state; RDS PostgreSQL for templates/preferences; Keyspaces for notification history; dead letters go to a Kafka topic.*

**Service configurations** (starting points for the estimated ~36K/s peak; the 1M/s design ceiling needs load testing and a much larger MSK cluster and worker fleet):

| Service                      | Configuration         | Rationale                      |
| ---------------------------- | --------------------- | ------------------------------ |
| Notification API (Fargate)   | 2 vCPU, 4 GB, 20 tasks | Stateless, scales with traffic. |
| Router workers (Fargate)     | 2 vCPU, 4 GB, 50 tasks | Mostly waiting on preference lookups. |
| Push workers (Fargate)       | 2 vCPU, 4 GB, 30 tasks | I/O-bound provider calls.      |
| WebSocket gateways (Fargate) | 4 vCPU, 8 GB, 20 tasks | Memory budget for connections. |
| ElastiCache Redis            | r6g.xlarge cluster     | Sub-ms reads for hot path.     |
| RDS PostgreSQL               | db.r6g.large Multi-AZ  | Templates, preferences.        |
| Amazon Keyspaces             | On-demand              | Serverless Cassandra.          |
| MSK                          | kafka.m5.large × 3     | Priority topic separation.     |

### Self-hosted alternatives

| Managed service  | Self-hosted option          | When to self-host                        |
| ---------------- | --------------------------- | ---------------------------------------- |
| Amazon MSK       | Apache Kafka on EC2         | Cost at scale, specific configs.         |
| ElastiCache      | Redis Cluster on EC2        | Specific modules (RediSearch, RedisBloom). |
| Amazon Keyspaces | Apache Cassandra / ScyllaDB | Cost, tuning flexibility.                |
| SNS Mobile Push  | Direct APNs/FCM integration | Full control, cost savings.              |
| Amazon SES       | Postfix + DKIM/SPF          | Volume discounts, deliverability control. |

### Monitoring and observability

**Key SLIs and alert thresholds:**

| Metric                 | Alert threshold | Action                                  |
| ---------------------- | --------------- | --------------------------------------- |
| Delivery rate          | < 99%           | Investigate provider; check error mix.  |
| p99 latency (critical) | > 500 ms        | Scale workers; inspect topic lag.       |
| DLQ depth              | > 1 000         | Manual triage; replay or drop.          |
| Rate limit hits        | > 10% of traffic | Review per-user/category caps.         |
| Invalid tokens         | > 5% per day    | Token cleanup job is failing or behind. |
| Bounce rate (email)    | > 5% (hard)     | Review list hygiene; audit producer.    |
| Spam complaint rate    | > 0.3%          | Pause sender; audit content. ([Gmail bulk-sender guidelines](https://support.google.com/a/answer/81126)) |

**Distributed tracing pattern (Slack-style):**

- Each notification gets its own trace, with `notification_id` as the `trace_id`.
- Span links connect the originating message trace to the resulting notification trace, so the originating event remains discoverable without inflating its trace.
- Spans cover the full path: `accept → enqueue → route → dispatch → provider-ack → device-ack`.
- Sampling is **100% for notifications** (vs. ~1% for general traffic), because notification debugging is high-value and per-event payloads are small ([Slack engineering: tracing notifications](https://slack.engineering/tracing-notifications/)).

## Operational reality

### Failure modes

| Failure                                    | Detection                          | Mitigation                                                                     |
| ------------------------------------------ | ---------------------------------- | ------------------------------------------------------------------------------ |
| FCM 5xx / `RESOURCE_EXHAUSTED`             | Provider error rate spike, 429s    | Per-project token bucket; exponential backoff with jitter; bulk traffic to low priority. |
| APNs `GOAWAY` / connection reset           | Connection error metric            | Reconnect, halve concurrency, monitor reason field.                            |
| Cassandra wide partition                   | Read latency p99 spike             | Shrink bucket size; backfill into a re-partitioned table.                      |
| Redis dedup eviction                       | Increase in duplicate downstream events | Right-size memory; consider RocksDB tier (Segment-style) for long windows.    |
| Producer floods bulk topic                 | Topic lag on bulk priority         | Apply per-producer rate limits at API gateway; reject or shed bulk on contention. |
| Time skew on quiet hours                   | Off-hours delivery complaints      | Source TZ from user profile, not request; validate IANA TZ at write time.      |
| WebSocket reconnect storm after gateway crash | Connection-rate spike            | Exponential backoff on the client; coalesce reconnects per shard.              |

### Scaling levers

- **Over-provision partitions** when creating a priority topic: they cap consumer parallelism, and adding partitions later remaps `hash(user_id) % partition_count`, which breaks ordering for in-flight users ([Kafka partition design](https://kafka.apache.org/documentation/#intro_concepts_and_terms)).
- **Shard Redis dedup** by user prefix when the working set exceeds a single cluster's memory budget.
- **Move dedup to disk-tier KV** (RocksDB, ScyllaDB) when 4+ week dedup windows are needed; Segment chose RocksDB at 1.5 TB ([Twilio Segment](https://www.twilio.com/en-us/blog/insights/exactly-once-delivery)).
- **Spread bulk sends** in time (`spreadOverMinutes`) so SES, FCM, and downstream queues never see a vertical wall of traffic.

## Limitations and next steps

**Known limitations:**

- At-least-once means clients must handle duplicates; carry `notificationId` in the payload as the idempotency hint.
- Cross-channel ordering is not guaranteed (push may arrive before email).
- Aggregation windows add latency for batch-eligible notifications by design.
- External provider rate limits and reputation systems are the ultimate bound on burst capacity.

**Worth adding later:**

- ML-based send-time and volume optimisation. Airship predicts a best send hour per user and reports higher direct open rates ([Airship STO model](https://www.airship.com/blog/our-machine-learning-model-for-predictive-send-time-optimization/)); Pinterest uses a ranking model plus a policy layer to decide what to send and how much ([Pinterest NEP](https://medium.com/pinterest-engineering/nep-notification-system-and-relevance-a7fff21986c7)).
- Rich media notifications (images, action buttons, reply-from-notification).
- Cross-device read-state sync (mark read on phone, clear on web).
- Webhook delivery for B2B integrations as an additional channel.

## References

**Real-world implementations:**

- [Uber's Real-Time Push Platform — original SSE design](https://www.uber.com/blog/real-time-push-platform/) — grew from 600K to 1.5M+ concurrent connections and 250K+ msg/s.
- [Uber's Next-Gen Push Platform on gRPC](https://www.uber.com/us/en/blog/ubers-next-gen-push-platform-on-grpc/) — the move from SSE to gRPC bidi streaming.
- [LinkedIn Concourse](https://www.linkedin.com/blog/engineering/messaging-notifications/concourse-generating-personalized-content-notifications-in-near) — Apache Samza-based personalized content notifications in near real-time.
- [Netflix RENO](https://www.infoq.com/news/2022/03/netflix-reno/) — Rapid Event Notification System; SQS priority queues plus hybrid push-pull.
- [Slack — Tracing Notifications](https://slack.engineering/tracing-notifications/) — 100% sampling, span links, `notification_id = trace_id`.
- [Pinterest NEP — Notification System and Relevance](https://medium.com/pinterest-engineering/nep-notification-system-and-relevance-a7fff21986c7) — ML-driven candidate ranker plus PID-controlled volume policy.

**Standards and provider documentation:**

- [RFC 8030 — Generic Event Delivery Using HTTP Push (Web Push)](https://datatracker.ietf.org/doc/html/rfc8030).
- [RFC 8291 — Message Encryption for Web Push](https://datatracker.ietf.org/doc/html/rfc8291).
- [RFC 8292 — VAPID for Web Push](https://datatracker.ietf.org/doc/html/rfc8292).
- [RFC 8058 — Signaling One-Click Functionality for List Email Headers](https://datatracker.ietf.org/doc/html/rfc8058).
- [Firebase Cloud Messaging — Throttling and Quotas](https://firebase.google.com/docs/cloud-messaging/throttling-and-quotas).
- [Firebase Cloud Messaging — Manage Tokens (270-day expiry)](https://firebase.google.com/docs/cloud-messaging/manage-tokens).
- [Firebase Cloud Messaging — Collapsible Messages](https://firebase.google.com/docs/cloud-messaging/customize-messages/collapsible-message-types).
- [APNs — Sending Notification Requests](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns).
- [Amazon SES — Service Quotas](https://docs.aws.amazon.com/ses/latest/dg/quotas.html) and [Dedicated IP Warming](https://docs.aws.amazon.com/ses/latest/dg/dedicated-ip-warming.html).
- [Twilio — A2P 10DLC throughput and Trust Scores](https://help.twilio.com/articles/1260803225669-Message-throughput-MPS-and-Trust-Scores-for-A2P-10DLC-in-the-US).
- [Apache Kafka documentation — partitioning and ordering](https://kafka.apache.org/documentation/#intro_concepts_and_terms).
- [DataStax — Cassandra data modeling best practices](https://docs.datastax.com/en/cql/hcd/data-modeling/best-practices.html).
- [Gmail — Email sender guidelines (2024 bulk-sender requirements)](https://support.google.com/a/answer/81126).

**Patterns and best practices:**

- [Twilio Segment — Delivering billions of messages exactly once](https://www.twilio.com/en-us/blog/insights/exactly-once-delivery) — 60B keys, 1.5 TB RocksDB dedup.
- [Stripe — Scaling your API with rate limiters](https://stripe.com/blog/rate-limiters) — token-bucket rate limiters and load shedders in production.
- [Knock — Building a batched notification engine](https://knock.app/blog/building-a-batched-notification-engine) — batch-on-write vs batch-on-read patterns.
- [Braze — Frequency Capping](https://www.braze.com/resources/articles/whats-frequency-capping) — empirical impact of caps on retention.
- [Airship — ML model for predictive send-time optimization](https://www.airship.com/blog/our-machine-learning-model-for-predictive-send-time-optimization/).

**Related articles:**

- [Design Real-Time Chat and Messaging](design-real-time-chat-messaging.md) — WebSocket connections, presence systems.
- [Design an API Rate Limiter](design-api-rate-limiter.md) — token bucket and sliding window algorithms in depth.
- [Design an Email System](design-email-system.md) — SMTP, deliverability, and bounce handling.
- [Slack's Distributed Architecture](../case-studies/slack-distributed-architecture.md) — for context on how Slack runs notifications at scale.
