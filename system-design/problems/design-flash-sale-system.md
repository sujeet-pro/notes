---
title: Design a Flash Sale System
description: "Designing a flash sale for millions of buyers and limited stock: a CDN-hosted waiting room, token-gated admission, atomic inventory in Redis, asynchronous order processing and layered bot defence."
date: 2026-08-21
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", "distributed-systems", reliability]
---
# Design a Flash Sale System

A flash sale must serve millions of buyers competing for a fixed pool of inventory in seconds, with zero tolerance for overselling. Treat it as four constraints chained together: a CDN-hosted **waiting room** absorbs the spike, a **token gate** meters admission to backend capacity, an **atomic inventory store** prevents overselling, and an **async order queue** decouples user-visible latency from durable fulfilment. Each layer's job is to shield the next.

```mermaid
%% Diagram: Flash sale system overview (logical layers + per-phase calls)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Users(["Users (1M+ at once)"])

    subgraph Edge["CDN edge"]
        WR[Virtual waiting room: static HTML + JS]
        CDN[CDN cache + WAF]
    end

    subgraph Gateway["API gateway"]
        RL[Rate limiter / throttle]
        Auth[Auth + bot scoring]
    end

    subgraph Core["Flash-sale services"]
        QS[Queue service: join, claim a token]
        IS[Inventory service: atomic reserve]
        OS[Order service: idempotent enqueue]
        PS[Payment service: idempotent charge]
    end

    subgraph Data["Data + messaging"]
        Redis[(Redis cluster: stock + tokens)]
        MQ[[Order queue: SQS / Kafka]]
        DB[(PostgreSQL: orders / users)]
        OBS[/Metrics + traces + DLQ alerts/]
    end

    Users -->|1. join queue| WR --> CDN --> RL --> Auth --> QS
    QS -->|2. admit| IS
    IS -->|3. reserve| Redis
    IS -->|4. checkout ok| OS
    OS -->|5. enqueue| MQ
    MQ -->|6. drain| OS
    OS -->|7. charge| PS
    OS -->|8. persist| DB
    OS -. confirm/release .-> Redis
    Core --> OBS
```

*CDN waiting room → API gateway → queue, inventory and order services → Redis, message queue and PostgreSQL.*

## Mental model

Three constraints fight each other in any flash sale and the architecture is the negotiated truce.

1. **Traffic absorption.** Millions of users arriving in seconds cannot hit origin. A CDN-hosted waiting room absorbs the spike at the edge; a queue service meters admission to backend capacity.
2. **Inventory accuracy.** Overselling destroys trust and forces refunds, or worse for ticketing: legal exposure. The guarantee comes from one atomic check-and-decrement (a Redis Lua script). The token gate in front of it only limits how many people compete for the stock that is left.
3. **Order durability under load.** A synchronous payment and write path cannot scale with the spike. A durable message queue decouples receiving an order from completing it: the user gets a fast `202 Accepted`, and a worker pool drains the queue at the database's pace, with retries and a dead-letter queue for poison messages.

The mental model is **waiting room → token gate → atomic inventory → async order queue**. Every section below either implements one of those four boxes or explains how to harden it under load.

```mermaid
%% Diagram: Admission funnel from raw arrivals to confirmed orders
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    A["~1M arrivals in the first minute"] -->|"CDN absorbs page loads and polls"| B["Waiting room"]
    B -->|WAF + bot scoring| C["~600K humans"]
    C -->|admission gate| D["~15K claim a checkout token"]
    D -->|reservation| E["~12K start payment"]
    E -->|payment OK| F["~10K orders = inventory"]
```

*Each layer sheds load, so the inventory tier never sees raw traffic. The figures are illustrative.*

| Design decision        | Trade-off                                                                  |
| ---------------------- | -------------------------------------------------------------------------- |
| CDN waiting room       | Absorbs traffic cheaply; adds user-facing latency and a polling tax        |
| Token-based admission  | Bounds how many compete for stock; token expiry and reclaim need care      |
| Redis atomic counters  | Sub-millisecond inventory checks; hot-key risk on a single-product surge   |
| Async order processing | Absorbs 100x spikes; delayed confirmation and harder UX expectations       |

## Requirements

### Functional Requirements

| Feature                     | Scope    | Notes                                 |
| --------------------------- | -------- | ------------------------------------- |
| Virtual waiting room        | Core     | Absorbs traffic spike before backend  |
| Queue management            | Core     | FIFO admission with position tracking |
| Inventory reservation       | Core     | Atomic decrement, no overselling      |
| Order placement             | Core     | Async processing with durability      |
| Bot detection               | Core     | Multi-layer defense                   |
| Payment processing          | Core     | Idempotent, timeout-aware             |
| Order confirmation          | Core     | Email/push notification               |
| Purchase limits             | Extended | 1-2 units per customer                |
| VIP early access            | Extended | Tiered queue priority                 |
| Real-time inventory display | Extended | Eventually consistent display         |

### Non-Functional Requirements

| Requirement             | Target    | Rationale                                                                                                                                                                                                                          |
| ----------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Availability            | 99.99%    | Revenue and reputational impact during a public on-sale window.                                                                                                                                                                    |
| Waiting room latency    | < 100ms   | Static asset served by CDN; users compare it to opening a website.                                                                                                                                                                  |
| Inventory check latency | < 50ms    | On the critical path, gates checkout. Sub-ms in Redis, but budget for network and serialisation.                                                                                                                                    |
| Checkout latency        | < 5s p99  | User-acceptable; async order processing hides downstream payment + DB time.                                                                                                                                                         |
| Queue position accuracy | ~1 s      | Trust requires visible progress; stale numbers are worse than slow numbers.                                                                                                                                                         |
| Inventory accuracy      | 100%      | Zero tolerance for overselling — refund cost, regulatory risk for ticketing, brand damage.                                                                                                                                          |
| Order durability        | Zero loss | Queued orders must survive worker, broker, and AZ failures.                                                                                                                                                                         |

### Scale Estimation

**Design case: 1M users, 10K units, a 30-minute sale window.**

```text
Users arriving in first minute:   1,000,000
Waiting-room page loads (CDN):    1M × 3 refreshes = 3M req/min ≈ 50K RPS at edge
Queue joins (origin):             1M in 60 s ≈ 17K RPS
Queue polls (CDN cache hits):     1M × 1 poll / 5 s = 200K RPS
Admission rate (gate-controlled): 10K units / 30 min ≈ 6 admits/s on average;
                                  bursts of ~83/s during the first 2 minutes
Inventory reserves:               the same ~6-83 RPS, shaped by the gate, not by raw traffic
Orders attempted:                 ~12K (assumes about 1 in 6 abandons or fails at payment)
Orders confirmed:                 10K (the stock limit)
```

> [!NOTE]
> The tiers see very different traffic. Page loads and polls are absorbed at the edge, joins are the one spike the origin must take, and the inventory and order tiers see only what the admission gate lets through. Sizing the inventory tier off the headline 1M is the most common over-provisioning mistake.

**Storage:**

```text
Queue state: 1M users × 100 bytes = 100 MB (DynamoDB or Redis)
Order records: 10K orders × 5 KB = 50 MB (PostgreSQL)
Event logs: 10M events × 200 bytes = 2 GB / sale
```

## Choosing an admission model

### Path A: Pre-Allocation Model (Token-Based)

**Best when:**

- Fixed, known inventory quantity
- Fairness is paramount (ticketing, limited editions)
- High-value items where overselling is catastrophic

**Architecture:**

```mermaid
%% Diagram: Token-based admission (Path A)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph PreSale["Pre-sale setup"]
        INV[Inventory: N units] --> GEN[Token budget: N]
    end

    subgraph SaleTime["During the sale"]
        WR[Waiting room] --> Q[FIFO queue]
        Q --> |Token assigned| GATE[Token gate]
        GATE --> CHECKOUT[Checkout - tokens = inventory]
    end

    GEN --> GATE
```

*Path A: FIFO queue, then a gate that never has more live tokens than units left.*

**Key characteristics:**

- Tokens are capped at the inventory: minted up front, or issued on demand under that cap.
- Each admitted user receives one token.
- A token guarantees a checkout opportunity, not a purchase — the user may still abandon.
- Tokens expire if unused and return to the pool for the next admittee.

**Trade-offs:**

- ✅ Demand at checkout is bounded by stock, so few users reach checkout and find nothing.
- ✅ Predictable admission rate (admit at backend capacity, not request rate).
- ✅ Fair: pure FIFO, or FIFO with a randomised pre-sale window.
- ❌ Requires an accurate inventory count before the sale opens.
- ❌ Token lifecycle management (expiry, reclaim, double-submission) is non-trivial.
- ❌ Abandoned tokens dent conversion if expiry is too short or the queue is too aggressive.

> [!NOTE]
> "One token per unit of inventory" works well for low-stock, high-fairness sales (drops, ticketing); SeatGeek's published design does this, minting as many access tokens as there are tickets. The other common variant — for example Cloudflare Waiting Room — admits users **independently of inventory**, sized to backend capacity instead. The actual decrement still happens atomically at checkout. Pick by where you want the failure to land: at admission ("you didn't get a ticket") or at checkout ("we sold out while you were typing your card number").

**Real-world example:** [SeatGeek's virtual waiting room on AWS](https://aws.amazon.com/blogs/architecture/build-a-virtual-waiting-room-with-amazon-dynamodb-and-aws-lambda-at-seatgeek/) uses Lambda + DynamoDB with two kinds of tokens: a *visitor token* that tracks each connected user, and an *access token*, minted to match the available tickets and assigned in FIFO (or priority, e.g. VIP) order, that authorises checkout. Access tokens expire when tickets are purchased or the customer exits.

### Path B: Real-Time Inventory Model (Counter-Based)

**Best when:**

- Dynamic inventory (multiple warehouses, restocking)
- E-commerce flash sales with variable stock
- Lower-stakes items where occasional overselling is recoverable

**Architecture:**

```mermaid
%% Diagram: Counter-based inventory (Path B)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph SaleTime["During the sale"]
        WR[Waiting room] --> RL[Rate limiter]
        RL --> INV[Inventory check - Redis counter]
        INV --> |count > 0| CHECKOUT[Checkout]
        INV --> |count = 0| SOLD[Sold out]
        CHECKOUT --> DEC[Atomic decrement]
    end
```

*Path B: a rate limiter fronts a Redis counter, with an atomic decrement at checkout.*

**Key characteristics:**

- No pre-allocation — inventory is checked in real time on the checkout path.
- Atomic decrement happens at checkout, not at admission.
- Rate limiting protects backend capacity; it doesn't guarantee the user a purchase.
- Inventory can be restocked mid-sale (dynamic counters).

**Trade-offs:**

- ✅ Native support for dynamic inventory and mid-sale restocks.
- ✅ Simpler pre-sale setup — no token mint job, no token registry.
- ✅ Easier integration with multi-warehouse fulfilment systems.
- ❌ Overselling risk if counter writes desync from order persistence.
- ❌ Users admitted without a guarantee — visible "sold out at checkout" UX is harsh.
- ❌ Hot-key risk on a single popular SKU — one shard, one CPU, one tail latency.

**Real-world example:** Alibaba's flash-sale playbook on [ApsaraDB for Redis (Tair)](https://www.alibabacloud.com/help/en/redis/use-cases/use-apsaradb-for-redis-to-build-a-business-system-that-can-handle-flash-sales) uses a Lua script over a hash that encodes `Total` and `Booked` per SKU; the script performs `HMGET` to read both and `HINCRBY` to increment `Booked` only if `Booked + qty <= Total`. A master-replica Tair instance is documented to sustain >100K QPS for inventory writes and a read/write-split instance >600K QPS for cached reads. The all-up Tmall platform peaked at [583K transactions per second on Singles Day 2020](https://www.alibabacloud.com/blog/system-stability-assurance-for-large-scale-flash-sales_596968) — that is a fleet-wide order TPS figure, not a single Redis instance, and it is reached by sharding hot SKUs and front-loading admission control.

### Path Comparison

| Factor            | Path A (Token)              | Path B (Counter)              |
| ----------------- | --------------------------- | ----------------------------- |
| Overselling risk  | None with atomic decrement  | None with atomic decrement    |
| Setup complexity  | Higher                      | Lower                         |
| Dynamic inventory | Difficult                   | Native                        |
| User expectation  | Guaranteed opportunity      | Best effort                   |
| Fairness          | Explicit (token order)      | Implicit (first to checkout)  |
| Best for          | Ticketing, limited releases | E-commerce, restockable goods |

The rest of this note implements **Path A**, because flash sales usually have fixed, valuable stock, users accept waiting if the queue is fair, and overselling is not acceptable. Path B appears under [Variations](#variations).

## High-Level Design

### Component Overview

| Component            | Responsibility                               | Technology               |
| -------------------- | -------------------------------------------- | ------------------------ |
| Virtual Waiting Room | Absorb traffic spike, display queue position | Static HTML on CDN       |
| Queue Service        | Join the queue, claim a checkout token       | Lambda + DynamoDB + Redis |
| Admission Controller | Advance the "now serving" number             | One active ECS task      |
| Inventory Service    | Atomic inventory operations                  | Redis Cluster            |
| Order Service        | Process orders asynchronously                | ECS + SQS                |
| Payment Service      | Handle payments idempotently                 | Stripe/Adyen integration |
| Notification Service | Send confirmations                           | SES + SNS                |
| Bot Detection        | Filter non-human traffic                     | WAF + Custom rules       |

### Request Flow

```mermaid
%% Diagram: End-to-end request flow from waiting room to async order
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant CDN as CDN edge
    participant Q as Queue service
    participant I as Inventory (Redis Lua)
    participant O as Order service
    participant P as Payment service

    U->>CDN: GET /flash-sale (static HTML)
    CDN-->>U: waiting-room page
    U->>Q: POST /queue/join
    Q-->>U: signed ticket with position

    loop Adaptive polling, faster near the front
        U->>CDN: GET /queue/serving/{sale}
        CDN-->>U: now_serving, rate (cached 1 s)
    end

    U->>Q: POST /queue/claim (ticket)
    Q->>I: issue token if stock allows
    Q-->>U: checkout_token, expires in 300 s

    U->>I: POST /checkout/start (checkout_token)
    I->>I: check token, limit and stock, then reserve (one script)
    I-->>U: 201 session_id, reserved_until

    U->>O: POST /orders (session_id, payment_method)
    O-->>U: 202 Accepted, order_id (durable)

    Note over O,P: Workers drain the queue at backend pace
    O->>P: charge (Idempotency-Key)
    P-->>O: payment succeeded
    O->>I: confirm reservation
    O-->>U: push / email: order confirmed
```

*A sweeper returns expired reservations to stock; it is not shown.*

## API Design

### Queue Service APIs

#### Join Queue

```http
POST /api/v1/queue/join
Authorization: Bearer {user_token}
X-Device-Fingerprint: {fingerprint}

{
  "sale_id": "flash-sale-2026-001",
  "product_ids": ["sku-001", "sku-002"]
}
```

**Response (202 Accepted):** the ticket is signed, so a client cannot edit its position. Joining twice returns the same ticket.

```json
{
  "queue_ticket": "qt_abc123xyz",
  "position": 15234,
  "status_url": "/api/v1/queue/status/qt_abc123xyz"
}
```

**Error responses:**

- `400 Bad Request`: Invalid sale_id or product not in flash sale
- `403 Forbidden`: Bot detected
- `429 Too Many Requests`: Rate limit exceeded

#### Poll "now serving"

```http
GET /api/v1/queue/serving/{sale_id}
```

**Response (200 OK):**

```http
HTTP/1.1 200 OK
Cache-Control: public, max-age=1
Content-Type: application/json

{ "now_serving": 8200, "rate_per_second": 83, "sold_out": false }
```

Everyone in the sale gets the same answer, so the CDN serves it and the origin sees about one request per second per cache location. Each client works out its own wait: `(position - now_serving) / rate_per_second`.

#### Claim a Checkout Token

Called once `now_serving` has reached the ticket's position:

```http
POST /api/v1/queue/claim

{ "queue_ticket": "qt_abc123xyz", "product_id": "sku-001" }
```

**Response (200 OK):**

```json
{
  "status": "admitted",
  "checkout_token": "ct_xyz789abc",
  "checkout_url": "/checkout?token=ct_xyz789abc",
  "token_expires_at": "2026-03-15T10:05:00Z"
}
```

- `202 Accepted` with `retry_after`: every remaining unit is currently held by someone else; one may be released.
- `403 Forbidden`: bad signature, or the position has not been served yet.
- `410 Gone`: sold out.

#### Check Ticket Status

`GET /api/v1/queue/status/{queue_ticket}` returns the ticket's `position`, `status` (`waiting`, `admitted`, `expired`, `completed`) and a freshly signed ticket. Clients need it once, when positions are assigned at sale start, and after losing local state.

### Checkout Service APIs

#### Start Checkout Session

```http
POST /api/v1/checkout/start
Authorization: Bearer {user_token}

{
  "checkout_token": "ct_xyz789abc",
  "product_id": "sku-001",
  "quantity": 1
}
```

**Response (201 Created):**

```json
{
  "session_id": "ct_xyz789abc",
  "reserved_until": "2026-03-15T10:05:00Z",
  "product": {
    "id": "sku-001",
    "name": "Limited Edition Sneaker",
    "price": 299.0,
    "currency": "USD"
  },
  "next_step": "payment"
}
```

**Error responses:**

- `403 Forbidden`: Token expired, unknown or issued to another user
- `409 Conflict`: Purchase limit reached
- `410 Gone`: Sold out

The `session_id` is the consumed token, so repeating this call after a lost response returns the same reservation.

#### Submit Order

```http
POST /api/v1/orders
Authorization: Bearer {user_token}

{
  "session_id": "ct_xyz789abc",
  "product_id": "sku-001",
  "shipping_address": {
    "line1": "123 Main St",
    "city": "San Francisco",
    "state": "CA",
    "postal_code": "94102",
    "country": "US"
  },
  "payment_method_id": "pm_card_visa"
}
```

**Response (202 Accepted):**

```json
{
  "order_id": "ord_789xyz",
  "status": "processing",
  "estimated_confirmation": "< 60 seconds",
  "tracking_url": "/api/v1/orders/ord_789xyz"
}
```

**Design note:** Returns 202 (not 201) because order processing is asynchronous. The order is durably queued but not yet confirmed.

## Data Modeling

### Queue State (DynamoDB + Redis)

```text
Table: FlashSaleQueue
Partition Key: entry_id  (sale_id#user_id)

Attributes:
- queue_ticket: string
- position: number
- status: enum [waiting, admitted, expired, completed]
- joined_at, admitted_at: ISO8601
- device_fingerprint, ip_address: string
- ttl: epoch seconds
```

Keying by sale and user does two things. A conditional put makes "one entry per user" atomic, and writes spread across partitions. The obvious alternative, partitioning on `sale_id` with an ever-increasing position, sends every join to one partition, which tops out around 1,000 writes per second.

Positions and the "now serving" number are two Redis counters per sale, `queue:{sale}:tail` and `queue:{sale}:serving`. `INCR` on the tail at ~17K joins per second is comfortable for one shard.

### Inventory Counter (Redis)

```redis
SET inventory:{sku-001} 10000

EVAL "
  local count = tonumber(redis.call('GET', KEYS[1]) or 0)
  if count >= tonumber(ARGV[1]) then
    return redis.call('DECRBY', KEYS[1], ARGV[1])
  else
    return -1
  end
" 1 inventory:{sku-001} 1
```

**Why Lua:** Redis runs each [`EVAL` script atomically on a single shard](https://redis.io/docs/latest/develop/programmability/eval-intro/) — no other commands interleave. Without that, two concurrent clients can both see `count = 1`, both decrement, and oversell. Naïve `WATCH/MULTI/EXEC` works but burns retries under load; a Lua script is the canonical pattern. Because scripts run one at a time on the shard, contending writes for the same key are serialised, which is exactly what an inventory counter needs.

> [!IMPORTANT]
> One product key is one Redis shard. A flash on a single SKU is a hot-key problem disguised as a counter problem. Mitigations include client-side bucketing (split the stock into `inventory:{sku-001:0}` … `inventory:{sku-001:15}`, with the bucket number inside the hash tag so buckets land on different slots, decrement a random bucket, accept slightly less even depletion) and Tair-style read/write split for warm-up traffic. See the [ApsaraDB Redis hot-key guide](https://www.alibabacloud.com/help/en/redis/user-guide/identify-and-handle-large-keys-and-hotkeys/) for the production playbook. The same pattern applies on DynamoDB via [write sharding the partition key](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-sharding.html); adaptive capacity will not save you above the per-item ceiling (~1,000 WCU / 3,000 RCU).

```mermaid
%% Diagram: Hot-key mitigation via sharded counter (single SKU spread across N buckets)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Naive["Naive: one counter, one shard"]
        direction TB
        C1["Clients 500K RPS"]
        K1["inventory:sku-001 = 10000"]
        S1[("Redis shard 7<br/>CPU saturated")]
        C1 --> K1 --> S1
    end

    Naive -.->|"split key,<br/>scatter writes"| Sharded

    subgraph Sharded["Sharded: N sub-counters across shards"]
        direction TB
        C2["Clients 500K RPS<br/>bucket = hash(user) % N"]
        subgraph Buckets[" "]
            direction TB
            K2a["sku-001:b0"]
            K2b["sku-001:b1"]
            K2c["sku-001:b2"]
            K2d["sku-001:bN-1"]
        end
        S2a[("Shard A")]
        S2b[("Shard B")]
        S2c[("Shard C")]
        S2d[("Shard D")]
        C2 --> K2a --> S2a
        C2 --> K2b --> S2b
        C2 --> K2c --> S2c
        C2 --> K2d --> S2d
    end
```

*Hot-key sharded counter — clients pick a bucket by hashing the user; reads scatter-gather to compute remaining stock.*
### Redis Keys per SKU

Everything a reservation touches shares the `{sku}` hash tag, so one Lua script can update it atomically on a Redis Cluster.

| Key                     | Type       | Holds                                                   |
| ----------------------- | ---------- | ------------------------------------------------------- |
| `inventory:{sku}`       | string     | Units not yet reserved or sold                          |
| `tokens:{sku}`          | sorted set | Users holding a live, unused token, scored by expiry    |
| `token:{sku}:<token>`   | string     | Owner of one token, 5-minute TTL                        |
| `reserved:{sku}`        | hash       | Reservation ID → user and quantity                      |
| `expiry:{sku}`          | sorted set | Reservation ID scored by expiry                         |
| `bought:{sku}`          | hash       | Units reserved or bought per user (the purchase limit)  |

### Order Schema (PostgreSQL)

```sql
CREATE TABLE orders (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id),
    sale_id VARCHAR(50) NOT NULL,
    checkout_token VARCHAR(100) NOT NULL UNIQUE,
    status VARCHAR(20) DEFAULT 'pending',

    -- Order details
    product_id VARCHAR(50) NOT NULL,
    quantity INT NOT NULL DEFAULT 1,
    unit_price DECIMAL(10,2) NOT NULL,
    total_amount DECIMAL(10,2) NOT NULL,
    currency VARCHAR(3) DEFAULT 'USD',

    -- Shipping
    shipping_address JSONB NOT NULL,

    -- Payment
    payment_intent_id VARCHAR(100),
    payment_status VARCHAR(20),

    -- Timestamps
    created_at TIMESTAMPTZ DEFAULT NOW(),
    confirmed_at TIMESTAMPTZ,

    -- Idempotency
    idempotency_key VARCHAR(100) UNIQUE,
    failure_reason TEXT
);

-- Transactional outbox: written in the same transaction as the order
CREATE TABLE order_outbox (
    order_id UUID PRIMARY KEY REFERENCES orders(id),
    payload JSONB NOT NULL,
    sent_at TIMESTAMPTZ
);

CREATE INDEX idx_orders_user ON orders(user_id, created_at DESC);
CREATE INDEX idx_orders_sale ON orders(sale_id, status);
CREATE INDEX idx_orders_payment ON orders(payment_intent_id);
```

**Idempotency key:** Prevents duplicate orders if user retries during network issues. Typically `{user_id}:{checkout_token}`.

### Database Selection Matrix

| Data               | Store         | Rationale                                |
| ------------------ | ------------- | ---------------------------------------- |
| Queue entries      | DynamoDB      | Single-digit ms latency, auto-scale, TTL |
| Queue counters     | Redis         | Atomic `INCR`                            |
| Inventory counters | Redis Cluster | Sub-ms atomic operations                 |
| Tokens             | Redis         | TTL, fast lookup                         |
| Orders             | PostgreSQL    | ACID, complex queries, durability        |
| Event logs         | Kinesis → S3  | High throughput, analytics               |
| User sessions      | Redis         | Fast auth checks                         |

## Low-Level Design

### Virtual Waiting Room

The waiting room is the first line of defense. It must:

1. Absorb millions of requests without backend load
2. Provide fair queue positioning
3. Communicate progress transparently

**Architecture:**

```mermaid
%% Diagram: Virtual waiting room architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph CDN["CDN edge"]
        HTML[Static waiting room HTML]
        JS[Queue polling JS]
        SERVING[now_serving, cached 1 s]
    end

    subgraph Backend["Backend"]
        Q[Queue service - Lambda]
        CTRL[Admission controller]
        DB[(DynamoDB + Redis)]
    end

    User --> HTML
    HTML --> JS
    JS -->|"poll every 1-5 s"| SERVING
    CTRL -->|"advance"| SERVING
    JS -->|"join once, claim once"| Q
    Q --> DB
    CTRL --> DB
```

*Polls hit the CDN. Only joins and claims reach the queue service.*

**Static HTML design:**

```html collapse={1-10, 25-30}
<!DOCTYPE html>
<html>
  <head>
    <title>Flash Sale - Please Wait</title>
    <meta http-equiv="Cache-Control" content="no-cache" />
  </head>
  <body>
    <div id="waiting-room">
      <h1>You're in the queue</h1>

      <!-- Key UI elements -->
      <div id="position">Position: <span id="pos-number">--</span></div>
      <div id="estimate">Estimated wait: <span id="wait-time">--</span></div>
      <div id="progress-bar">
        <div id="progress-fill" style="width: 0%"></div>
      </div>

      <!-- Status messages -->
      <div id="status-message">Please keep this tab open</div>
      <div id="redirect-notice" style="display:none">Redirecting to checkout...</div>
    </div>

    <script src="/queue-client.js"></script>
  </body>
</html>
```

**Queue polling logic:**

```typescript collapse={1-8}
// queue-client.ts
interface Serving {
  now_serving: number
  rate_per_second: number
  sold_out: boolean
}

// Poll often near the front, rarely at the back; jitter avoids synchronised waves
function pollInterval(etaSeconds: number): number {
  const base = etaSeconds < 30 ? 1000 : etaSeconds < 120 ? 2000 : 5000
  return base * (0.8 + Math.random() * 0.4)
}

async function poll(saleId: string, ticket: { id: string; position: number }, productId: string): Promise<void> {
  const again = (ms: number) => setTimeout(() => poll(saleId, ticket, productId), ms)

  const response = await fetch(`/api/v1/queue/serving/${saleId}`)
  if (!response.ok) return void again(5000)
  const serving: Serving = await response.json()
  if (serving.sold_out) return showSoldOut()

  const ahead = ticket.position - serving.now_serving
  if (ahead > 0) {
    const eta = ahead / Math.max(serving.rate_per_second, 1)
    updateUI(ahead, eta)
    return void again(pollInterval(eta))
  }

  const claim = await fetch("/api/v1/queue/claim", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ queue_ticket: ticket.id, product_id: productId }),
  })
  if (claim.status === 200) {
    showRedirectNotice()
    window.location.href = (await claim.json()).checkout_url
  } else if (claim.status === 410) {
    showSoldOut()
  } else {
    again(pollInterval(0) * 2) // 202: stock is all held right now
  }
}
```

**Design decisions:**

| Decision            | Rationale                                                               |
| ------------------- | ----------------------------------------------------------------------- |
| Static HTML on CDN  | Millions of users hitting origin would saturate it; CDN absorbs at edge |
| Shared serving number | One cacheable response replaces per-user position lookups              |
| Client-side polling | Push (WebSocket) at this scale requires massive connection management   |
| Signed ticket       | Position survives a refresh and cannot be edited                        |

### Queue Service and Admission

The queue service hands out positions and, later, tokens. A separate controller decides how fast the line moves.

```typescript collapse={1-12}
// queue-service.ts
import { DynamoDB, ConditionalCheckFailedException } from "@aws-sdk/client-dynamodb"
import { DynamoDBDocument } from "@aws-sdk/lib-dynamodb"
import Redis from "ioredis"
import { readFileSync } from "fs"

const ddb = DynamoDBDocument.from(new DynamoDB({}))
const redis = new Redis.Cluster([{ host: "redis-1.example.com", port: 6379 }])
const issueTokenScript = readFileSync("./issue_token.lua", "utf-8")
const TOKEN_TTL = 300

export async function joinQueue(saleId: string, userId: string, fingerprint: string) {
  const position = await redis.incr(`queue:{${saleId}}:tail`)
  const key = { entry_id: `${saleId}#${userId}` }

  try {
    await ddb.put({
      TableName: "FlashSaleQueue",
      Item: {
        ...key,
        position,
        status: "waiting",
        joined_at: new Date().toISOString(),
        device_fingerprint: fingerprint,
        ttl: Math.floor(Date.now() / 1000) + 3600,
      },
      ConditionExpression: "attribute_not_exists(entry_id)",
    })
  } catch (error) {
    if (!(error instanceof ConditionalCheckFailedException)) throw error
    // Already queued: keep the first position. The skipped number is harmless.
    const { Item } = await ddb.get({ TableName: "FlashSaleQueue", Key: key })
    return { ticket: sign({ saleId, userId, position: Item!.position }), position: Item!.position }
  }

  return { ticket: sign({ saleId, userId, position }), position }
}

export async function claimToken(ticket: string, userId: string, productId: string) {
  const claim = verify(ticket) // throws on a bad signature
  if (claim.userId !== userId) return { status: 403 }

  const [serving, soldOut] = await redis.mget(`queue:{${claim.saleId}}:serving`, `queue:{${claim.saleId}}:sold_out`)
  if (soldOut) return { status: 410 }
  if (claim.position > Number(serving)) return { status: 403 }

  const token = generateCheckoutToken()
  const issued = await redis.eval(
    issueTokenScript,
    3,
    `inventory:{${productId}}`,
    `tokens:{${productId}}`,
    `token:{${productId}}:${token}`,
    userId,
    TOKEN_TTL,
    token,
  )
  if (issued !== 1) return { status: 202, retryAfterSeconds: 2 }
  return { status: 200, checkout_token: token, checkout_url: `/checkout?token=${token}` }
}
```

The gate itself is a few lines of Lua. It keeps the number of users holding a live token at or below the number of units left:

```lua
-- issue_token.lua
-- KEYS[1] = inventory:{sku}, KEYS[2] = tokens:{sku}, KEYS[3] = token:{sku}:<token>
-- ARGV[1] = user_id, ARGV[2] = ttl_seconds, ARGV[3] = token
local now = tonumber(redis.call('TIME')[1])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now) -- expired tokens free their slot

-- One slot per user: claiming again refreshes it instead of taking a second one
if not redis.call('ZSCORE', KEYS[2], ARGV[1])
    and redis.call('ZCARD', KEYS[2]) >= tonumber(redis.call('GET', KEYS[1]) or 0) then
    return 0
end

redis.call('ZADD', KEYS[2], now + tonumber(ARGV[2]), ARGV[1])
redis.call('SET', KEYS[3], ARGV[1], 'EX', ARGV[2])
return 1
```

#### Admission rate control

The controller advances `serving` once a second. It is a small always-on process with leader election, not a cron job: EventBridge schedules [bottom out at one minute](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-rule-schedule.html).

```typescript
// admission-controller.ts
export async function tick(saleId: string): Promise<void> {
  const rate = await admissionRate(saleId) // from worker health, payment errors and remaining stock
  const [tail, serving] = (await redis.mget(`queue:{${saleId}}:tail`, `queue:{${saleId}}:serving`)).map(Number)
  await redis.set(`queue:{${saleId}}:serving`, Math.min(tail, serving + rate))
}
```

```text
Admission rate = min(backend_capacity, remaining_inventory / expected_checkout_time)

Example:
- Backend can handle 1,000 checkouts/sec
- Remaining inventory: 5,000
- Average checkout time: 60 seconds
- Admission rate: min(1000, 5000/60) = 83 users/sec
```

People who leave the queue never claim, so their positions are passed over at no cost. A high no-show rate means the line should move faster than the formula says; tune on the observed claim rate.

### Inventory Service (Atomic Counters)

The inventory service prevents overselling through atomic operations.

**Redis Lua script for atomic reservation:**

```lua
-- reserve_inventory.lua
-- KEYS: 1 inventory:{sku}, 2 reserved:{sku}, 3 expiry:{sku},
--       4 bought:{sku}, 5 tokens:{sku}, 6 token:{sku}:<token>
-- ARGV: 1 user_id, 2 quantity, 3 token (doubles as reservation ID),
--       4 ttl_seconds, 5 per-user limit
-- Return arrays: Redis does not pass named table fields back to the client
local user, quantity, id = ARGV[1], tonumber(ARGV[2]), ARGV[3]

if redis.call('HEXISTS', KEYS[2], id) == 1 then
    if cjson.decode(redis.call('HGET', KEYS[2], id)).user_id == user then
        return { 1, 'already_reserved' } -- retry after a lost response
    end
    return { 0, 'bad_token' }
end
if redis.call('GET', KEYS[6]) ~= user then
    return { 0, 'bad_token' }
end
if tonumber(redis.call('HGET', KEYS[4], user) or 0) + quantity > tonumber(ARGV[5]) then
    return { 0, 'limit_reached' }
end
if tonumber(redis.call('GET', KEYS[1]) or 0) < quantity then
    return { 0, 'sold_out' }
end

-- The script is atomic, so nothing above can change before these writes
local expires_at = tonumber(redis.call('TIME')[1]) + tonumber(ARGV[4])
redis.call('DECRBY', KEYS[1], quantity)
redis.call('HINCRBY', KEYS[4], user, quantity)
redis.call('HSET', KEYS[2], id, cjson.encode({ user_id = user, quantity = quantity }))
redis.call('ZADD', KEYS[3], expires_at, id)
redis.call('ZREM', KEYS[5], user) -- the token is spent
redis.call('DEL', KEYS[6])

return { 1, 'reserved' }
```

A key TTL cannot return stock to the counter, so expiry is tracked in a sorted set and handled by three more scripts. They take the first four keys:

```lua
-- release_reservation.lua, ARGV[1] = reservation_id
local raw = redis.call('HGET', KEYS[2], ARGV[1])
if not raw then
    return 0 -- already confirmed or released, so never credit stock twice
end
local reservation = cjson.decode(raw)
redis.call('INCRBY', KEYS[1], reservation.quantity)
redis.call('HINCRBY', KEYS[4], reservation.user_id, -reservation.quantity)
redis.call('HDEL', KEYS[2], ARGV[1])
redis.call('ZREM', KEYS[3], ARGV[1])
return 1

-- claim_reservation.lua (separate file), ARGV[1] = reservation_id, ARGV[2] = hold_seconds
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 0 then
    return 0
end
redis.call('ZADD', KEYS[3], tonumber(redis.call('TIME')[1]) + tonumber(ARGV[2]), ARGV[1])
return 1

-- release_expired.lua (separate file), run every few seconds per SKU
local ids = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', redis.call('TIME')[1], 'LIMIT', 0, 100)
for _, id in ipairs(ids) do
    local raw = redis.call('HGET', KEYS[2], id)
    if raw then
        local reservation = cjson.decode(raw)
        redis.call('INCRBY', KEYS[1], reservation.quantity)
        redis.call('HINCRBY', KEYS[4], reservation.user_id, -reservation.quantity)
        redis.call('HDEL', KEYS[2], id)
    end
    redis.call('ZREM', KEYS[3], id)
end
return #ids
```

Confirming a reservation deletes it from `reserved` and `expiry` but leaves `bought` alone, so the purchase limit is checked and updated in the same atomic step as the stock. A database query before insert would be check-then-act: two parallel requests both pass it.

**Inventory service implementation:**

```typescript collapse={1-12}
// inventory-service.ts
import Redis from "ioredis"
import { readFileSync } from "fs"

const redis = new Redis.Cluster([
  { host: "redis-1.example.com", port: 6379 },
  { host: "redis-2.example.com", port: 6379 },
  { host: "redis-3.example.com", port: 6379 },
])

const load = (name: string) => readFileSync(`./${name}.lua`, "utf-8")
const reserveScript = load("reserve_inventory")
const releaseScript = load("release_reservation")
const claimScript = load("claim_reservation")
const sweepScript = load("release_expired")

const LIMIT_PER_USER = 2

// The {…} hash tag puts all of a SKU's keys in the same cluster slot
const keys = (sku: string) => [`inventory:{${sku}}`, `reserved:{${sku}}`, `expiry:{${sku}}`, `bought:{${sku}}`]

export async function reserveInventory(
  productId: string,
  userId: string,
  quantity: number,
  token: string,
  ttlSeconds = 300,
) {
  if (!Number.isInteger(quantity) || quantity < 1) return { success: false, reason: "bad_quantity" }

  const [ok, reason] = (await redis.eval(
    reserveScript,
    6, // number of keys
    ...keys(productId),
    `tokens:{${productId}}`,
    `token:{${productId}}:${token}`,
    userId,
    quantity,
    token,
    ttlSeconds,
    LIMIT_PER_USER,
  )) as [number, string]

  return ok ? { success: true, session_id: token } : { success: false, reason }
}

export async function releaseReservation(productId: string, reservationId: string): Promise<void> {
  // Called when payment fails or the user abandons
  await redis.eval(releaseScript, 4, ...keys(productId), reservationId)
}

// Stops the sweeper releasing stock mid-payment; hold must outlast the queue's visibility timeout
export async function claimReservation(productId: string, reservationId: string, holdSeconds = 300): Promise<boolean> {
  return (await redis.eval(claimScript, 4, ...keys(productId), reservationId, holdSeconds)) === 1
}

export async function releaseExpired(productId: string): Promise<void> {
  await redis.eval(sweepScript, 4, ...keys(productId))
}

export async function confirmReservation(productId: string, reservationId: string): Promise<void> {
  // Called after successful payment: drop the reservation, keep the stock decremented
  const [, reserved, expiry] = keys(productId)
  await redis.multi().hdel(reserved, reservationId).zrem(expiry, reservationId).exec()
}
```

**Reservation lifecycle:**

```mermaid
%% Diagram: Inventory reservation state machine
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Available: Pre-sale stock loaded
    Available --> Reserved: Checkout start (atomic decrement)
    Reserved --> Confirmed: Payment success
    Reserved --> Available: Timeout or abandonment (return to pool)
    Confirmed --> [*]: Order durable
```

*Available → Reserved → Confirmed, with timeouts returning stock to Available.*

**End-to-end reservation flow:**

```mermaid
%% Diagram: Inventory reservation lifecycle (atomic Lua + queued order)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User (admitted)
    participant API as Checkout API
    participant R as Redis (atomic Lua)
    participant Q as Order queue (idempotent)
    participant W as Order worker
    participant DB as PostgreSQL (orders)

    U->>API: POST /checkout/start (checkout_token)
    API->>R: EVAL reserve_inventory.lua (token, qty, ttl)
    R-->>R: check token, limit and stock, then reserve
    R-->>API: reserved
    API-->>U: 201 reserved_until = now + TTL

    U->>API: POST /orders (session_id, payment_method)
    API->>DB: one transaction: pending order + outbox row
    API-->>U: 202 Accepted, order_id
    DB-->>Q: outbox relay publishes the order

    W->>Q: receive (visibility timeout)
    W->>DB: check order is still pending
    W->>R: claim reservation
    W->>W: charge payment (Idempotency-Key)
    alt payment success
        W->>DB: UPDATE status = confirmed
        W->>R: drop reservation (confirm)
    else payment failure / reservation expired
        W->>R: release stock
        W->>DB: UPDATE status = failed
    end

    Note over R: A sweeper releases expired reservations.
```

*The reserve is atomic; confirm or release happens later on the order worker, with the sweeper as a safety net.*

**Design decisions:**

| Decision              | Rationale                                            |
| --------------------- | ---------------------------------------------------- |
| Lua script            | Token, limit and stock checked and updated together  |
| Redis Cluster         | Horizontal scaling for high throughput               |
| Expiry set + sweeper  | Prevents inventory lock-up from abandoned checkouts  |
| Hash for reservations | O(1) lookup/delete by reservation ID                 |

### Order Processing (Async Queue)

Orders are placed on a durable queue for async processing. This decouples order receipt from processing, preventing database overwhelm.

**Order submission flow:**

Writing the order row and sending the queue message are two systems, and a crash between them loses one. The transactional outbox fixes that: write both the order and the message to the database in one transaction, and let a relay publish it.

```typescript collapse={1-14}
// order-service.ts
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs"
import { randomUUID } from "node:crypto"

const sqs = new SQSClient({})
const ORDER_QUEUE_URL = process.env.ORDER_QUEUE_URL!

interface OrderRequest {
  session_id: string
  product_id: string
  shipping_address: Address
  payment_method_id: string
}

export async function submitOrder(userId: string, request: OrderRequest): Promise<{ order_id: string }> {
  const idempotencyKey = `${userId}:${request.session_id}`

  const existing = await db.orders.findOne({ idempotency_key: idempotencyKey })
  if (existing) return { order_id: existing.id }

  // Quantity comes from the reservation and price from the catalogue, never from the client
  const reservation = await getReservation(request.product_id, request.session_id)
  if (reservation?.user_id !== userId) throw new ReservationExpired()
  const { sale_id, unit_price } = await catalogue.get(request.product_id)
  const orderId = randomUUID()

  // A concurrent retry fails on the UNIQUE constraints and rolls both inserts back
  await db.transaction(async (tx) => {
    await tx.orders.insert({
      id: orderId,
      user_id: userId,
      sale_id,
      checkout_token: request.session_id,
      product_id: request.product_id,
      quantity: reservation.quantity,
      unit_price,
      total_amount: unit_price * reservation.quantity, // use a decimal type in real code
      shipping_address: request.shipping_address,
      idempotency_key: idempotencyKey,
    })
    await tx.orderOutbox.insert({
      order_id: orderId,
      payload: { order_id: orderId, user_id: userId, payment_method_id: request.payment_method_id },
    })
  })

  return { order_id: orderId }
}

// Relay: may publish twice after a crash, which the idempotent worker tolerates
export async function relayOutbox(): Promise<void> {
  await db.transaction(async (tx) => {
    // SELECT ... WHERE sent_at IS NULL LIMIT 10 FOR UPDATE SKIP LOCKED
    for (const row of await tx.orderOutbox.lockUnsent(10)) {
      await sqs.send(
        new SendMessageCommand({
          QueueUrl: ORDER_QUEUE_URL,
          MessageBody: JSON.stringify(row.payload),
          MessageDeduplicationId: row.order_id,
          MessageGroupId: row.payload.user_id, // per-user ordering
        }),
      )
      await tx.orderOutbox.markSent(row.order_id)
    }
  })
}
```

**Order processor (worker):**

The worker is a long-polling loop on ECS. It deletes a message only after processing succeeds, so a crash makes SQS redeliver it.

```typescript collapse={1-26}
// order-processor.ts
import { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } from "@aws-sdk/client-sqs"
import Stripe from "stripe"

const sqs = new SQSClient({})
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!)
const QueueUrl = process.env.ORDER_QUEUE_URL!

interface OrderMessage {
  order_id: string
  user_id: string
  payment_method_id: string
}

export async function run(): Promise<void> {
  while (true) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({ QueueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 20, VisibilityTimeout: 60 }),
    )
    for (const message of Messages) {
      try {
        await processOrder(JSON.parse(message.Body!))
        await sqs.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: message.ReceiptHandle }))
      } catch (error) {
        // Leave it: SQS redelivers after the visibility timeout (it has no built-in exponential backoff)
        console.error("order attempt failed", error)
      }
    }
  }
}

async function processOrder(message: OrderMessage): Promise<void> {
  // 0. Redelivery guard (the checkout token is the reservation ID)
  const order = await db.orders.findById(message.order_id)
  if (order.status === "confirmed") {
    return confirmReservation(order.product_id, order.checkout_token) // finish a half-done attempt
  }
  if (order.status !== "pending") return

  // 1. Claim the reservation so it cannot expire mid-payment
  if (!(await claimReservation(order.product_id, order.checkout_token))) {
    await refundIfCharged(order.id) // an earlier attempt may have charged before dying
    return markOrderFailed(order.id, "reservation_expired")
  }

  // 2. Charge. The idempotency key makes a retry return the first result.
  try {
    const intent = await stripe.paymentIntents.create(
      {
        amount: toMinorUnits(order.total_amount),
        currency: order.currency.toLowerCase(),
        payment_method: message.payment_method_id,
        confirm: true,
        automatic_payment_methods: { enabled: true, allow_redirects: "never" },
        metadata: { order_id: order.id },
      },
      { idempotencyKey: `payment_${order.id}` },
    )
    if (intent.status !== "succeeded") return failAndRelease(order, "payment_failed")

    // 3. Record the sale, then drop the reservation
    await db.orders.update(order.id, { status: "confirmed", payment_intent_id: intent.id, confirmed_at: new Date() })
  } catch (error) {
    // A declined card will not succeed on retry; anything else is retried
    if (error instanceof Stripe.errors.StripeCardError) return failAndRelease(order, "payment_failed")
    throw error
  }

  await confirmReservation(order.product_id, order.checkout_token)
  await sendOrderConfirmation(order.id)
}

async function failAndRelease(order: Order, reason: string): Promise<void> {
  await releaseReservation(order.product_id, order.checkout_token)
  await markOrderFailed(order.id, reason)
}

async function markOrderFailed(orderId: string, reason: string): Promise<void> {
  await db.orders.update(orderId, { status: "failed", failure_reason: reason })
  await sendOrderFailureNotification(orderId, reason)
}
```

**Dead letter queue handling:**

Orders that fail after max retries go to a Dead Letter Queue (DLQ). The one thing the handler must not do is release stock blindly: the charge may have succeeded and only the database update failed.

```typescript
// dlq-processor.ts
export async function handleDeadLetter(message: { order_id: string }, attempts: number): Promise<void> {
  console.error("Order failed permanently", { order_id: message.order_id, attempts })
  await pagerduty.createIncident({ title: `Flash sale order failed: ${message.order_id}`, severity: "high" })

  const order = await db.orders.findById(message.order_id)
  if (order.status !== "pending") return

  // Ask the payment provider what really happened
  const payment = await findPayment(order.id)
  if (payment?.status === "succeeded") {
    await db.orders.update(order.id, { status: "confirmed", payment_intent_id: payment.id, confirmed_at: new Date() })
    await confirmReservation(order.product_id, order.checkout_token)
  } else if (!payment || payment.status === "canceled") {
    await failAndRelease(order, "processing_failed")
  }
  // Still in flight at the provider: leave it for a human
}
```

Keep the claim's hold (300 s) longer than the visibility timeout times the maximum receive count (60 s × 3), so the sweeper cannot release stock while retries are still running.

**Design decisions:**

| Decision                    | Rationale                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| SQS FIFO + high-throughput  | Deduplication (5-min window) and per-`MessageGroupId` ordering; without high-throughput mode the limit is 300 calls/s per action (3,000 msg/s with batching).    |
| Idempotency key             | Prevents duplicate orders on retry, like Stripe's [`Idempotency-Key`](https://docs.stripe.com/api/idempotent_requests), whose keys can be pruned once they are 24 hours old. |
| Transactional outbox        | An order row and its queue message cannot diverge.                                                                       |
| Payment before confirmation | Never confirm inventory without successful payment.                                                                      |
| DLQ for failures            | No order is silently lost; the handler checks the payment, then confirms or releases.                                 |

## Bot Detection and Fairness

### Multi-Layer Bot Defense

```mermaid
%% Diagram: Layered bot defense
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Request --> Layer1
    Layer1 --> Layer2
    Layer2 --> Layer3
    Layer3 --> Queue

    subgraph Layer1["L1 - edge (WAF)"]
        direction TB
        WAF[Managed rules]
        IP[Per-IP rate limit]
        GEO[Geo block]
    end

    subgraph Layer2["L2 - application"]
        direction TB
        FP[Device fingerprint]
        BEHAV[Behavioural signals]
        CAPTCHA[CAPTCHA challenge]
    end

    subgraph Layer3["L3 - queue"]
        direction TB
        DUP[Duplicate join detection]
        VEL[Velocity checks]
        PATTERN[Account-level patterns]
    end
```

*Three layers: WAF, application signals, and queue-level checks.*

**Layer 1: Edge defense (WAF)**

```yaml
# AWS WAF rules for flash sale
Rules:
  - Name: RateLimitPerIP
    Action: Block
    Statement:
      RateBasedStatement:
        Limit: 1000 # per 5 minutes per IP; one client polling every 1-5 s makes 60-300, and NATs share IPs
        AggregateKeyType: IP

  - Name: BlockKnownBots
    Action: Block
    Statement:
      IPSetReferenceStatement:
        ARN: arn:aws:wafv2:....:ipset/known-bots

  - Name: GeoRestriction
    Action: Block
    Statement:
      NotStatement:
        Statement:
          GeoMatchStatement:
            CountryCodes: [US, CA, GB, DE] # Allowed countries
```

**Layer 2: Application-level detection**

```typescript collapse={1-5, 35-45}
// bot-detection.ts
interface BotSignals {
  score: number
  signals: string[]
}

export async function detectBot(request: Request): Promise<BotSignals> {
  const signals: string[] = []
  let score = 0

  // Device fingerprint consistency
  const fp = request.headers.get("x-device-fingerprint")
  if (!fp || fp.length < 32) {
    signals.push("missing_fingerprint")
    score += 30
  }

  // Behavioral signals
  const timing = parseTimingHeader(request)
  if (timing.pageLoadToAction < 500) {
    // < 500ms is suspicious
    signals.push("fast_interaction")
    score += 25
  }

  // Browser consistency
  const ua = request.headers.get("user-agent")
  const acceptLang = request.headers.get("accept-language")
  if (isHeadlessBrowser(ua) || !acceptLang) {
    signals.push("headless_indicators")
    score += 40
  }

  // Known residential proxy detection
  const ip = getClientIP(request)
  if (await isResidentialProxy(ip)) {
    signals.push("residential_proxy")
    score += 20
  }

  return { score, signals }
}

export function shouldChallenge(signals: BotSignals): boolean {
  return signals.score >= 50
}

export function shouldBlock(signals: BotSignals): boolean {
  return signals.score >= 80
}
```

**Layer 3: Queue-level protection**

```typescript
// queue-protection.ts
export async function validateQueueJoin(
  userId: string,
  deviceFingerprint: string,
  saleId: string,
): Promise<{ allowed: boolean; reason?: string }> {
  // One entry per user is already enforced by the conditional put in joinQueue

  // Check for fingerprint reuse (same device, different accounts)
  const fpCount = await countFingerprintInQueue(saleId, deviceFingerprint)
  if (fpCount >= 2) {
    return { allowed: false, reason: "device_limit_exceeded" }
  }

  // Velocity check: how many queues has this user joined recently?
  const recentJoins = await countRecentQueueJoins(userId, 3600) // last hour
  if (recentJoins >= 5) {
    return { allowed: false, reason: "velocity_exceeded" }
  }

  return { allowed: true }
}
```

### Fairness Mechanisms

**1. FIFO queue with randomized entry window**

Users who arrive before the sale starts wait in a lobby and are shuffled into positions when it opens, which removes any advantage from refreshing at exactly 10:00:00:

```typescript
export async function openSaleQueue(saleId: string): Promise<void> {
  // Get all users who arrived in pre-sale window (e.g., last 15 minutes)
  const earlyArrivals = await getEarlyArrivals(saleId)

  // Shuffle positions randomly
  const shuffled = shuffleArray(earlyArrivals)

  // Assign positions 1, 2, 3, ...
  for (let i = 0; i < shuffled.length; i++) {
    await updatePosition(shuffled[i].queue_ticket, i + 1)
  }

  // Later arrivals continue from here, in true FIFO order
  await redis.set(`queue:{${saleId}}:tail`, shuffled.length)
}
```

**2. Per-customer purchase limits**

The limit (1 or 2 units) is enforced inside `reserve_inventory.lua` through the `bought` hash, atomically with the stock decrement. Account limits only go as far as account verification does, so combine them with checks on payment method and shipping address.

## Frontend Considerations

### Waiting Room UX

**Critical UX decisions:**

| Decision                  | Implementation                           | Rationale                                       |
| ------------------------- | ---------------------------------------- | ----------------------------------------------- |
| Progress indicator        | Position + estimated time + progress bar | Reduces anxiety; users know they're progressing |
| No refresh needed         | Polling from a single page               | Nobody is tempted to refresh                    |
| Transparent communication | Show exact position                      | Trust requires honesty                          |
| Graceful degradation      | Static HTML                              | The page still explains itself if JS fails      |

**Optimistic UI for checkout:**

```typescript
// checkout-ui.ts
async function submitOrder(orderData: OrderData): Promise<void> {
  // Optimistic: show "Processing..." immediately
  setOrderStatus("processing")
  showConfirmationPreview(orderData)

  try {
    const { order_id } = await api.submitOrder(orderData)

    // Poll for confirmation (async processing)
    pollOrderStatus(order_id, (status) => {
      if (status === "confirmed") {
        setOrderStatus("confirmed")
        showSuccessAnimation()
      } else if (status === "failed") {
        setOrderStatus("failed")
        showRetryOption()
      }
    })
  } catch (error) {
    // Revert optimistic UI
    setOrderStatus("error")
    showErrorMessage(error)
  }
}
```

### Real-Time Queue Updates

**Polling vs WebSocket decision:**

| Factor         | Polling          | WebSocket                    |
| -------------- | ---------------- | ---------------------------- |
| Scale          | Easy (stateless) | Hard (connection management) |
| Latency        | 1-5 s            | Sub-second                   |
| Infrastructure | Simple           | Complex                      |
| Battery impact | Higher           | Lower                        |

**Chosen: adaptive polling**, every 1 s near the front and every 5 s far back (see `pollInterval` under [Virtual Waiting Room](#virtual-waiting-room)). The few seconds of latency are invisible in a queue measured in minutes.

### Client State Management

```typescript
// flash-sale-state.ts
interface FlashSaleState {
  // Queue state
  queueTicket: string | null
  position: number | null
  status: "idle" | "queued" | "admitted" | "checkout" | "completed" | "expired"

  // Checkout state
  checkoutToken: string | null
  checkoutExpiresAt: Date | null
  reservationId: string | null

  // Order state
  orderId: string | null
  orderStatus: "pending" | "processing" | "confirmed" | "failed" | null
}

// State persisted to localStorage for tab recovery
function persistState(state: FlashSaleState): void {
  localStorage.setItem("flash-sale-state", JSON.stringify(state))
}

// Restore on page load (handles accidental tab close)
function restoreState(): FlashSaleState | null {
  const saved = localStorage.getItem("flash-sale-state")
  if (!saved) return null

  const state = JSON.parse(saved)

  // Check if checkout token is still valid
  if (state.checkoutExpiresAt && new Date(state.checkoutExpiresAt) < new Date()) {
    return null // Expired, start fresh
  }

  return state
}
```

## Infrastructure Design

### AWS Reference Architecture

```mermaid
%% Diagram: AWS reference architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
graph TB
    subgraph Edge["Edge"]
        CF[CloudFront]
        WAF[AWS WAF]
    end

    subgraph Compute["Compute"]
        APIGW[API Gateway]
        Lambda[Lambda - queue + checkout APIs]
        ECS[ECS Fargate - workers, relay, admission controller]
    end

    subgraph Data["Data"]
        ElastiCache[(ElastiCache Redis - inventory + tokens)]
        DDB[(DynamoDB - queue state)]
        RDS[(RDS PostgreSQL - orders)]
        SQS[SQS FIFO - order queue]
    end

    subgraph Monitoring["Observability"]
        CW[CloudWatch]
        XRay[X-Ray]
    end

    Users --> CF
    CF --> WAF
    WAF --> APIGW
    APIGW --> Lambda
    Lambda --> ElastiCache
    Lambda --> DDB
    Lambda --> RDS
    ECS --> SQS
    SQS --> ECS
    ECS --> ElastiCache
    ECS --> RDS
    Lambda --> CW
    ECS --> XRay
```

*CloudFront + WAF, Lambda + ECS, ElastiCache + DynamoDB + RDS + SQS FIFO. The outbox relay (ECS → SQS) is folded into the worker box.*

**Service configuration:**

| Service     | Configuration                                | Rationale                                |
| ----------- | -------------------------------------------- | ---------------------------------------- |
| CloudFront  | Static assets: long TTL; serving number: 1 s | Waiting room must survive origin failure |
| API Gateway | Per-route throttling, quota increase         | Default 10K RPS is below ~17K joins/s    |
| Lambda      | Memory: 1024MB, Timeout: 30s, Reserved: 1000 | Predictable latency under load           |
| ElastiCache | Redis Cluster, 3 nodes, r6g.large            | Sub-ms latency, failover                 |
| DynamoDB    | On-demand, Auto-scaling                      | Handles unpredictable load               |
| SQS FIFO    | High-throughput mode, 14-day retention       | Order durability + per-user ordering     |
| RDS         | Multi-AZ, db.r6g.xlarge, Read replicas       | ACID + read scaling                      |

> [!NOTE]
> The first-party [AWS Virtual Waiting Room solution](https://aws.amazon.com/solutions/implementations/virtual-waiting-room-on-aws/) was retired in November 2025. New deployments should follow the SeatGeek-style reference architecture (Lambda + DynamoDB + ElastiCache) rather than the retired CloudFormation stack.

### Production analogues

The architecture above is a synthesis of several published systems. Use these as concrete anchors when a design choice feels arbitrary.

| System                                                                                                                                                  | Architecture shape                                                                                                                                                                                              | What to copy                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| [SeatGeek](https://aws.amazon.com/blogs/architecture/build-a-virtual-waiting-room-with-amazon-dynamodb-and-aws-lambda-at-seatgeek/)                     | Edge gatekeeper + DynamoDB token tables + per-minute access-token counter; a visitor token maps to an access token that authorises the protected zone.                                                          | Two kinds of token, tokens sized to tickets, DynamoDB Streams → Timestream for live ops dashboards. |
| [Shopify](https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-i)                                   | "Sorting Hat" Lua module in Nginx/OpenResty routes traffic to per-shop pods; checkout throttle is a leaky bucket implemented at the edge; signed cookie exempts admitted users from re-throttling for the rest of the session.                | Edge-scriptable throttle, signed-cookie skip-the-queue, pod isolation so one viral shop can't tank neighbours. |
| Shopify BFCM [2024](https://shopify.engineering/bfcm-readiness-2025) and [2026](https://shopify.engineering/bfcm-war-room)                              | Peaked at 284M req/min on the edge and 80M req/min on app servers in BFCM 2024; BFCM 2026 reached 13.1M requests per second at the edge.                                                                        | Drill well above your forecast (Shopify simulated 150% of the previous year's load); chaos-test before the on-sale. |
| [Ticketmaster queue](https://discover.ticketmaster.com/how-ticketmaster-queue-works/)                                                                   | Waiting room typically opens 15-30 min before sale, and joining after the sale starts puts you at the back; only a few hundred shop at once; your turn is held for 10 minutes; some presales need a code.        | Pre-sale waiting room, hard checkout hold, presale codes for high-demand events.                   |
| [Alibaba Tmall Singles Day](https://www.alibabacloud.com/blog/system-stability-assurance-for-large-scale-flash-sales_596968)                            | Tair (Redis-compatible) for atomic inventory deduction with sharded SKUs, cell-based isolation, and traffic queuing for the hottest SKUs. Platform peaked at 583K transactions/sec in 2020.                          | Hot-SKU sharding, traffic queuing per product, cell-based capacity planning.                       |
| [Cloudflare Waiting Room](https://blog.cloudflare.com/building-waiting-room-on-workers-and-durable-objects/)                                            | Workers + Durable Objects at the edge; per-data-centre DOs aggregate to a single global DO every few seconds; admission state lives in an encrypted cookie carrying `bucketId` + `lastCheckInTime`.              | Edge-only admission with no origin polling, eventually-consistent global counters, cookie-as-token. |

## Failure modes and operational implications

Flash sales fail in predictable shapes. Plan and rehearse for each.

```mermaid
%% Diagram: Sale-day operational timeline (T0 = sale opens)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Pre["T-60 to T-1 — Pre-sale"]
        direction TB
        Pre1["Pre-warm CDN with waiting-room HTML"]
        Pre2["Deploy WAF rules + bot baselines"]
        Pre3["Open pre-sale waiting room"]
        Pre4["Load inventory into Redis"]
    end

    subgraph T0["T0 — Sale opens"]
        direction TB
        T0a["Randomise pre-sale arrivals"]
        T0b(["Admission gate engaged"])
    end

    subgraph Peak["T0 to T+5 — Peak"]
        direction TB
        P1["Edge absorbs polling spike"]
        P2["Token-gated admission to checkout"]
        P3["Atomic Redis decrement on hot SKUs"]
        P4(["Inventory typically depleted"])
    end

    subgraph Drain["T+5 to T+30 — Drain"]
        direction TB
        D1["Outstanding reservations expire / restock"]
        D2["Async order workers drain queue"]
        D3["DLQ inspection + manual replays"]
    end

    subgraph Post["T+30+ — Post-sale"]
        direction TB
        Post1(["Sale closed, waiting room shut down"])
        Post2["Capture metrics + postmortem snapshot"]
    end

    Pre --> T0 --> Peak --> Drain --> Post
```

*Most failures concentrate in the first five minutes after T0; the drain window is when DLQ work and reservation releases show up.*

| Failure mode                            | Symptom                                                              | Containment                                                                                                                                                            |
| --------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hot key on a single SKU                 | Redis shard CPU saturates; p99 inventory check explodes              | Bucket the SKU into N sub-keys, distribute decrements; pre-cache product detail pages at the edge; fall back to "queueing for stock" UI rather than 5xx.               |
| Token gate misconfigured (admit too fast) | Backend overload behind the gate; cascading 5xx                      | Tie admission to live healthy-worker count, not a static rate. Shed traffic via a circuit breaker that returns "still in queue" rather than failed checkouts.         |
| Admission controller dies               | The line stops moving                                                | Run a standby with leader election; alert when `now_serving` is flat while people are waiting.                                                                        |
| Token gate misconfigured (admit too slow) | Conversion drops; customer support floods with "stuck in queue"      | Watch admission rate vs remaining-inventory ratio; alert when admission falls below `inventory / target_sale_duration`.                                                |
| Reservation TTL too short               | Users lose their seat mid-payment; refund and complaint volume spikes | Make reservation TTL > p99 of payment latency observed in dress rehearsal; extend TTL on user activity pings.                                                          |
| Reservation TTL too long                | Inventory looks sold out while real users abandoned silently        | Aggressive client heartbeat to release on tab close; shorter TTL with explicit "extend" call when user enters payment details.                                         |
| SQS DLQ accumulating                    | Orders silently failing; no user-facing error                        | Alert on DLQ depth > 0 during a sale; auto-page; the handler checks the payment, then confirms or releases, and notifies the user.                                             |
| Payment provider degraded               | Checkout latency spikes; payment confirmations time out              | Circuit-break payment calls; queue the order with a "payment retry" status; communicate honestly in the UI ("your spot is held; we'll retry payment").                 |
| Bot wave overwhelms WAF                 | Legitimate users see 429 or CAPTCHA storms                           | Pre-warm WAF rules; rate-limit per device fingerprint not just per IP; have a "raise the difficulty" lever (require 2FA, presale code, or Verified Fan) ready to flip. |
| CDN origin shield miss                  | Spike at origin for the waiting room HTML                            | Pre-warm CDN with the exact waiting-room asset; pin a long edge TTL; set `stale-if-error` so the edge keeps serving if the origin dies.                                          |

> [!CAUTION]
> Pre-rehearse the on-sale with a realistic load test. Both [Shopify Game Days](https://shopify.engineering/bfcm-readiness-2025) and Alibaba's PTS (Performance Testing Service) are public examples. A flash sale is the worst time to discover that your queue depth metric is wrong.

### Observability under spike

The metric set you actually need on the war-room dashboard is small and ratio-based. Counters lie when traffic doubles; ratios survive.

| Signal                                                | What you watch                                                          | What you do                                                                                       |
| :---------------------------------------------------- | :---------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| `admission_rate / target_admission_rate`              | Drift below 0.7 for >1 min                                              | Open the gate further, or check downstream worker health (cause is almost never the queue).       |
| `confirmed_units / reserved_units`                    | Confirmations lagging reservations = workers or payments stalled        | Page the order-worker on-call before the user-facing dashboard catches up.                        |
| `redis.hot_key_ops / redis.cluster_ops`               | A single key crossing ~30% of cluster ops is hot                        | Flip to the sharded-key path; raise the WAF challenge difficulty.                                 |
| `queue.dlq_depth`                                     | Any non-zero during a sale = user money silently failing                | Auto-page; reconcile each order with the payment provider.                                |
| `payment.p99` and `payment.error_rate`                | Compare against the dress-rehearsal baseline, not absolute SLOs         | Trip the payment circuit breaker; shift to "your spot is held" UI rather than failing checkouts. |
| `oversell_count` (= `confirmed_units − inventory`)   | Must be 0 by construction; alert on >0 immediately                      | This is the contract. If it ever fires, freeze the sale and reconcile manually.                   |
| `cdn.origin_shield_miss_rate` for waiting-room HTML   | Should be ~0 once warmed                                                | Re-pin the asset, raise edge TTL, serve stale content on error.                                   |

**Graceful degradation, in priority order:**

1. **Shed the cheapest thing first.** Increase poll interval, drop ornamental queue-position estimates, hide product imagery — keep the admission decision honest.
2. **Trade UX for correctness.** Show "your spot is held; we are retrying payment" rather than failing the checkout when the payment provider is degraded.
3. **Raise the friction lever.** Force CAPTCHA or re-auth when bot scores climb; require a presale code or Verified-Fan style gate when the WAF is at capacity. Communicate that you are doing this — silence is what destroys trust, not the friction.
4. **Never undo a successful inventory reserve to make the UI nicer.** Release on TTL or explicit cancel, never on a UI timeout.

## Variations

### Path B Implementation: Real-Time Counter Model

For e-commerce with dynamic inventory, replace token-based admission with real-time inventory checks:

```typescript
// real-time-inventory.ts
export async function attemptPurchase(
  productId: string,
  userId: string,
  quantity: number,
): Promise<{ success: boolean; orderId?: string }> {
  // Rate limit first (protect backend)
  const allowed = await rateLimiter.check(userId, "purchase")
  if (!allowed) {
    return { success: false }
  }

  // Atomic inventory check + decrement
  const result = await redis.eval(
    `
    local count = tonumber(redis.call('GET', KEYS[1]) or 0)
    if count >= tonumber(ARGV[1]) then
      return redis.call('DECRBY', KEYS[1], ARGV[1])
    else
      return -1
    end
  `,
    1,
    `inventory:{${productId}}`,
    quantity,
  )

  if (result < 0) {
    return { success: false } // Sold out
  }

  // Proceed to order (inventory already decremented)
  const orderId = await createOrder(productId, userId, quantity)
  return { success: true, orderId }
}
```

**Key difference:** there are no tokens, so any number of admitted users can race for the same units. More of them are told "sold out" after waiting, but restocking is a single `INCRBY`.

### VIP Early Access

Do not carve one position range into tiers (VIPs 1–1,000, members 1,001–10,000): a popular tier overflows into the next. Give each tier its own lane, with its own `tail` and `serving` counters, and split the admission rate between them:

```typescript
// vip-queue.ts
const LANE_SHARE = { vip: 0.6, member: 0.3, standard: 0.1 } as const

export async function tickLanes(saleId: string, rate: number): Promise<void> {
  for (const [tier, share] of Object.entries(LANE_SHARE)) {
    const lane = `queue:{${saleId}}:${tier}`
    const [tail, serving] = (await redis.mget(`${lane}:tail`, `${lane}:serving`)).map(Number)
    await redis.set(`${lane}:serving`, Math.min(tail, serving + Math.ceil(rate * share)))
  }
}
```

A production version hands the unused share of an empty lane to the others. Keeping a share for `standard` means it is never starved.

### Raffle-Based Allocation

For extremely limited inventory (e.g., 100 items, 1M users), replace queue with raffle:

```typescript
// raffle-mode.ts
export async function enterRaffle(saleId: string, userId: string): Promise<void> {
  // Entry window: 1 hour before draw
  await ddb.put({
    TableName: "FlashSaleRaffle",
    Item: {
      sale_id: saleId,
      user_id: userId,
      entry_id: uuid(),
      entered_at: new Date().toISOString(),
    },
  })
}

export async function drawWinners(saleId: string, count: number): Promise<string[]> {
  // Get all entries
  const entries = await getAllEntries(saleId)

  // Cryptographically random selection
  const shuffled = cryptoShuffle(entries)
  const winners = shuffled.slice(0, count)

  // Grant checkout tokens to winners
  for (const winner of winners) {
    await grantCheckoutToken(winner.user_id, saleId)
  }

  return winners.map((w) => w.user_id)
}
```

## Limitations

- Token and reservation TTLs need tuning: too short frustrates users, too long strands stock.
- The Redis counter is the source of truth for stock during the sale. Failover can lose recently acknowledged writes, so reconcile against the orders table and keep a database-level guard on units sold.
- Sophisticated bots on residential proxies remain hard to stop.
- VIP lanes can feel unfair to everyone else.

## References

- [Alibaba Cloud: system stability for large-scale flash sales](https://www.alibabacloud.com/blog/system-stability-assurance-for-large-scale-flash-sales_596968) — Tmall Singles Day architecture and the 583K transactions/sec peak.
- [Alibaba Cloud: build a flash-sale system on Tair (Redis)](https://www.alibabacloud.com/help/en/redis/use-cases/use-apsaradb-for-redis-to-build-a-business-system-that-can-handle-flash-sales) — `HMGET` + `HINCRBY` Lua pattern, instance-level QPS numbers.
- [Alibaba Cloud: identify and handle hot keys](https://www.alibabacloud.com/help/en/redis/user-guide/identify-and-handle-large-keys-and-hotkeys/) — bucketing strategies for single-shard contention.
- [SeatGeek virtual waiting room on AWS](https://aws.amazon.com/blogs/architecture/build-a-virtual-waiting-room-with-amazon-dynamodb-and-aws-lambda-at-seatgeek/) — visitor + access tokens, per-minute admission counters, DynamoDB Streams analytics.
- [Shopify: surviving high-write flash sales with scriptable load balancers](https://shopify.engineering/surviving-flashes-of-high-write-traffic-using-scriptable-load-balancers-part-i) — edge-level checkout throttle, signed-cookie skip-the-queue.
- [Shopify: how we prepare for BFCM 2025](https://shopify.engineering/bfcm-readiness-2025) — capacity planning, Toxiproxy chaos, BFCM 2024 peak metrics.
- [Shopify: inside the BFCM war room](https://shopify.engineering/bfcm-war-room) — BFCM 2026 peak metrics.
- [Ticketmaster: how the queue works](https://discover.ticketmaster.com/how-ticketmaster-queue-works/) — waiting room, shopper pacing, 10-minute hold.
- [Cloudflare: building Waiting Room on Workers and Durable Objects](https://blog.cloudflare.com/building-waiting-room-on-workers-and-durable-objects/) — per-PoP DO aggregation to a global DO, cookie-bound admission, eventually-consistent counters.
- [Stripe API: idempotent requests](https://docs.stripe.com/api/idempotent_requests) — `Idempotency-Key` semantics and key retention.
- [AWS: SQS FIFO exactly-once processing](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/FIFO-queues-exactly-once-processing.html) — `MessageDeduplicationId` semantics and the 5-minute dedup window.
- [AWS: DynamoDB write sharding](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-sharding.html) — partition-key sharding strategies for hot items.
- [Redis: programmability — EVAL atomicity](https://redis.io/docs/latest/develop/programmability/eval-intro/) — script atomicity guarantees.
- [AWS Virtual Waiting Room solution (retired Nov 2025)](https://aws.amazon.com/solutions/implementations/virtual-waiting-room-on-aws/) — the legacy first-party reference; do not deploy new stacks of it.
