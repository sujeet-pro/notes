---
title: "Design Uber-Style Ride Hailing"
description: "Designing a ride-hailing platform like Uber — H3 hexagonal geospatial indexing, batch-optimized driver dispatch, ETA prediction, surge pricing, and real-time location tracking at million-update-per-second scale."
date: 2026-05-18
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", geospatial, "real-time-systems"]
---
# Design Uber-Style Ride Hailing

A ride-hailing platform has to match riders with drivers in seconds, track millions of moving vehicles, predict arrival times in a few milliseconds, and price rides per neighbourhood. This note works through the architecture, data model, matching, ETA and surge. It leans on [Uber's engineering blog](https://www.uber.com/us/en/blog/engineering/) where the public record exists and says when a number or mechanism is a design choice of this note instead.

```mermaid
flowchart TB
    Clients["Rider and driver apps"]
    GW["API gateway<br/>auth, rate limits"]
    WS["WebSocket gateway<br/>location, trip events"]
    CORE["Core services<br/>ride, matching, location,<br/>pricing, routing/ETA, payment"]
    QUEUES{{"Kafka"}}
    DATA[("Data stores<br/>trips, Redis + H3,<br/>Cassandra, analytics")]
    ML["ML serving<br/>ETA, surge, fraud"]

    Clients --> GW --> CORE
    Clients <--> WS
    WS --> QUEUES --> CORE
    CORE --> WS
    CORE --> DATA
    CORE <--> ML
```

## The three hard problems

Most of the system exists to feed three things:

1. **Spatial indexing.** Find candidate drivers near a pickup in milliseconds while they all keep moving.
2. **Dispatch.** Decide which driver gets which rider, looking at a batch of requests rather than one at a time.
3. **Dynamic pricing.** Move price per micro-market to balance demand and supply without whipsawing either side.

Uber has published material on each: the [H3 hexagonal grid](https://www.uber.com/us/en/blog/h3/), [batched matching](https://www.uber.com/us/en/marketplace/matching/), and [DeepETA](https://www.uber.com/us/en/blog/deepeta-how-uber-predicts-arrival-times/), a model that corrects a routing engine's estimate.

## Core concepts

- **H3 cell.** A hexagonal tile of the Earth at one of [16 resolutions](https://h3geo.org/docs/core-library/restable/) (0–15). Every latitude and longitude falls in exactly one cell per resolution. This design indexes drivers at resolution 9 (about 0.105 km², average edge about 200 m) and computes surge at resolution 7 (about 5.16 km², edge about 1.4 km).
- **k-ring.** All cells within `k` grid steps of a centre cell, returned by `gridDisk(cell, k)`. The result includes the centre, so `k=1` is 7 cells.
- **DISCO.** "Dispatch optimisation", the name of Uber's dispatch service as described in a [2015 talk by Matt Ranney](https://highscalability.com/how-uber-scales-their-real-time-market-platform/). At that time it indexed supply with Google's S2 cells; [H3 was published in 2018](https://www.uber.com/us/en/blog/h3/).
- **DeepETA.** A small neural network that predicts the residual between the routing engine's ETA and what actually happens.
- **Schemaless and Docstore.** Uber's MySQL-backed sharded datastores. [Schemaless](https://www.uber.com/us/en/blog/schemaless-part-two-architecture/) is an append-only cell store; it [evolved into Docstore](https://www.uber.com/us/en/blog/schemaless-sql-database/), which replicates each partition with Raft.

## Requirements

### Functional

| Feature | Priority | Scope |
| :--- | :--- | :--- |
| Request a ride (pickup, destination) | Core | Full |
| Driver matching and dispatch | Core | Full |
| Live location (driver to rider) | Core | Full |
| Dynamic (surge) pricing | Core | Full |
| ETA prediction | Core | Full |
| Trip lifecycle (start, complete, cancel) | Core | Full |
| Driver dispatch and navigation | Core | Full |
| Payments | Core | Overview |
| Driver ratings and feedback | High | Overview |
| Ride history and receipts | High | Brief |
| Scheduled rides | Medium | Brief |
| Pooled rides | Medium | Out of scope |
| Driver earnings and payouts | Low | Out of scope |

### Non-functional

These targets are assumptions for the design, not Uber's published SLOs.

| Requirement | Target | Why |
| :--- | :--- | :--- |
| Availability | 99.99% | An outage strands people |
| Request to driver offer | p99 < 5 s | Leaves room for a batching window of a couple of seconds |
| Location update latency | p99 < 500 ms | The car on the rider's map should move smoothly |
| ETA accuracy | ±2 min median | Trust in the estimate |
| Surge staleness | Displayed price < 30 s, inputs < 5 min | Avoid quoting old prices |
| Location throughput | 10⁶ updates/s ceiling | Headroom over the estimate below |
| Consistency | Eventual (< 5 s) for location; strong for driver assignment and payments | A stale pin is harmless; a double booking or double charge is not |

### Scale estimation

Uber's reported figures give the order of magnitude:

- **Trips:** [11.27 billion in 2024](https://investor.uber.com/news-events/news/press-release-details/2025/Uber-Announces-Results-for-Fourth-Quarter-and-Full-Year-2024/default.aspx), about 33 million a day in Q4 2024. "Trips" includes delivery orders as well as rides, so treating 30 million a day as ride requests deliberately over-sizes the system.
- **Monthly active platform consumers:** 171 million in Q4 2024 and [202 million in Q4 2025](https://investor.uber.com/news-events/news/press-release-details/2026/Uber-Announces-Results-for-Fourth-Quarter-and-Full-Year-2025/). These also span rides and delivery.
- **Drivers online at peak:** 1–3 million globally. This is a planning assumption.

Derived load:

- **Location updates:** 1–3 million drivers, one ping every 4 s, gives 250,000–750,000 updates/s. Design for 10⁶.
- **Ride requests:** 30 million a day is about 350/s on average; assume 1,500/s at peak.
- **Nearby-driver and fare-estimate queries:** 5–10 times the request rate, because people browse before booking.
- **Event bus:** Uber reports that its Kafka deployment handles [trillions of messages and multiple petabytes a day](https://www.uber.com/us/en/blog/kafka/), so a location topic at this rate is not exotic.

Storage:

- **Trips:** assume 5 KB of metadata plus a 20–50 KB route polyline. At 30 million trips that is 0.75–1.65 TB a day.
- **Latest positions:** 1 million drivers at about 1 KB each is about 1 GB. Trivial to cache.
- **Location history:** at 500,000 pings/s you write about 43 billion points a day. At an assumed 100 bytes each that is about 4 TB a day before replication, which is more than the trips themselves. Decide early how long to keep it and at what sampling rate.

## Design paths

Three shapes are worth comparing. They differ in how space is indexed and in when a match is made.

### Path A: geohash and greedy matching

Index drivers by [geohash](https://en.wikipedia.org/wiki/Geohash) string (`9q8yyk` is central San Francisco) and give each request to the nearest free driver as it arrives. **Best for** an MVP or a single city at moderate scale, say under 100,000 concurrent drivers, where a slightly worse match is acceptable.

| Pros | Cons |
| :--- | :--- |
| Trivial to implement; many databases index strings well | Two nearby points on either side of a cell border can share little or no prefix, so you must query neighbouring cells |
| Lowest latency per request | Cells are rectangles whose diagonal neighbours are farther than edge neighbours |
| Easy to reason about and debug | Greedy choices are locally optimal and can be poor across a busy block |

### Path B: H3 and batch matching

Index drivers in resolution-9 H3 cells, hold requests for a short window and solve the assignment for the whole batch, with **predicted ETA** rather than straight-line distance as the edge weight. **Best for** dense urban markets and any product where total waiting time is a headline metric.

| Pros | Cons |
| :--- | :--- |
| All six neighbours behave alike, so ring searches are clean | More moving parts |
| Lower total waiting when requests compete for drivers | Adds the batching delay |
| Surge and heatmaps reuse the grid at a coarser resolution | Needs a real ETA predictor, not a distance proxy |
| One primitive, `gridDisk`, covers neighbour search | Pentagons are an edge case |

### Path C: quadtree and streaming matching

A quadtree splits cells as density rises, and a stream processor (Flink or Samza) emits matches continuously instead of in batches. **Best for** markets where density varies wildly, from empty suburbs to packed cores, and adaptive cell size matters more than uniformity.

| Pros | Cons |
| :--- | :--- |
| Resolution follows density | Rebalancing the tree as drivers move and density shifts |
| No fixed batching delay | Neighbour distances are uneven, as with geohash |
| Fits a streaming-first stack | Cells of changing size are awkward to aggregate into surge heatmaps |

### Comparison

| Factor | A: geohash + greedy | B: H3 + batch | C: quadtree + stream |
| :--- | :--- | :--- | :--- |
| Spatial uniformity | Low | High, with caveats | Medium |
| Matching quality | Greedy, local | Best within each batch | Local |
| Implementation complexity | Low | High | Medium to high |
| Added latency | None | The window, about 2 s here | Little |
| Scale | Moderate | High | High |

The rest of this note takes path B. A is a perfectly good first version: batching only pays off when several requests are competing for the same drivers.

## High-level design

### Service boundaries

Each service has one responsibility and its own SLO.

#### Ride service

Owns the trip lifecycle from request to completion.

- Validates pickup and destination, checks surge and creates the trip record.
- Drives the trip state machine, handles cancellations and applies fees and policies.
- Persists trips for history, analytics and disputes.

#### Matching service (DISCO)

- Receives ride requests from the Ride service.
- Asks the Location service for nearby available drivers and the ETA service for an estimate per candidate.
- Builds the cost matrix, solves the assignment, claims drivers and sends offers.

#### Location service

- Ingests GPS pings every 4–5 s from the driver app.
- Keeps current positions in Redis, indexed by H3 cell.
- Keeps a rolling window of recent trajectory and writes history.
- Feeds downstream consumers (matching, surge, fraud) through Kafka.
- Answers "which available drivers are within these rings of this cell?"

#### Pricing service

- Base fare from distance, time and vehicle type.
- Surge multiplier lookup per H3 cell, refreshed every few minutes.
- Upfront pricing, so the rider sees the fare before committing.
- Promotions and discounts.
- Final reconciliation if the actual route differs materially from the estimate.

#### Routing and ETA service

- Road-network graph from OpenStreetMap or a licensed source.
- Real-time traffic ingestion.
- Hybrid ETA: the routing engine computes a baseline and a model predicts the residual.
- Turn-by-turn navigation for the driver app.

#### Payment service

- Tokenised payment methods, never raw card numbers.
- Charges on trip completion, with idempotent transaction IDs.
- Split payments and receipts.
- Driver payout aggregation.
- Fraud scoring integration.

### Request flow

The request returns as soon as the trip exists. Matching is asynchronous and the result arrives over the WebSocket.

```mermaid
sequenceDiagram
    participant R as Rider
    participant Ride as Ride service
    participant Px as Pricing
    participant M as Matching
    participant Loc as Location
    participant ETA as Routing and ETA
    participant D as Driver

    R->>Ride: POST /rides
    Ride->>Px: confirm upfront fare
    Px-->>Ride: fare and surge
    Ride-->>R: 201 Created, status REQUESTED
    Ride->>M: enqueue ride
    Note over M: batch window, about 2 s
    M->>Loc: drivers near pickup
    Loc-->>M: candidates
    M->>ETA: ETA per rider and driver pair
    ETA-->>M: estimates
    Note over M: solve assignment, claim drivers
    M->>D: offer
    D-->>M: accept
    M-->>Ride: driver and ETA
    Ride-->>R: driver assigned (WebSocket)
```

### Trip state machine

The Ride service is the source of truth; every screen is a projection of this state.

```mermaid
stateDiagram-v2
    [*] --> REQUESTED: POST /rides
    REQUESTED --> MATCHED: offer sent
    MATCHED --> REQUESTED: decline or timeout
    MATCHED --> DRIVER_ARRIVING: driver accepts
    DRIVER_ARRIVING --> DRIVER_ARRIVED: geofence or driver tap
    DRIVER_ARRIVED --> IN_PROGRESS: driver taps Start
    IN_PROGRESS --> COMPLETED: driver taps End
    REQUESTED --> CANCELLED: rider cancels or no supply
    MATCHED --> CANCELLED: rider cancels
    DRIVER_ARRIVING --> CANCELLED: either side cancels
    DRIVER_ARRIVED --> CANCELLED: no-show, fee applies
    COMPLETED --> [*]
    CANCELLED --> [*]
```

Timers (offer timeout, driver arrival, no-show), payment retries and refund or compensation flows after a mid-charge cancellation make this a long-running workflow. A durable workflow engine is one way to run it: the trip becomes a plain sequence of awaits, while the engine owns persistence, retries, signal delivery and crash recovery. [Cadence](https://www.uber.com/us/en/blog/open-source-orchestration-tool-cadence-overview/), which Uber open-sourced in 2017, [joined the CNCF sandbox in 2025](https://www.cncf.io/projects/cadence-workflow/); [Temporal](https://temporal.io/temporal-versus/cadence) is a fork led by Cadence's original creators. Both persist the workflow's history, so a restarted worker replays it and carries on.

Uber's own answer for its core trip and driver state was different. Its [2021 fulfillment rewrite](https://www.uber.com/us/en/blog/fulfillment-platform-rearchitecture/) models each entity as a statechart and stores it in Google Cloud Spanner, replacing a stack on Cassandra and Redis where, during deploys and region failovers, concurrent writes could overwrite each other.

### Claiming a driver

Two batches, or two neighbouring regions, can pick the same driver at the same moment. The location index cannot prevent that because it is eventually consistent by design.

- Make the offer a conditional transition from `AVAILABLE` to `DISPATCHED`. Only one writer wins; the loser's request goes back into the next batch.
- Give the claim an expiry so an unanswered offer releases the driver. A short Redis lease (`SET driver:123:claim ride_abc NX PX 15000`) works as a fast first check.
- Do not rely on that lease alone. Redis replication is asynchronous, so a failover can lose it. Enforce the same condition in the store of record.

### Location pipeline

```mermaid
sequenceDiagram
    participant D as Driver
    participant WS as WebSocket gateway
    participant K as Kafka
    participant Loc as Location service
    participant R as Redis
    participant H as Cassandra

    loop every 4-5 s
        D->>WS: GPS ping
        WS->>K: publish, key = driver_id
    end
    K->>Loc: consume
    Loc->>Loc: compute res-9 cell
    Loc->>R: update driver hash and cell index
    Loc->>H: append history
```

Key the topic by `driver_id`, not by cell. A driver's pings then stay in order as they cross cell boundaries (the consumer has to remove them from the old cell), and a crowded cell does not become a hot partition.

## API design

### Ride request

`POST /api/v1/rides`

```http
Authorization: Bearer {access_token}
Content-Type: application/json
Idempotency-Key: {client-generated UUID}
```

```json
{
  "pickup": {
    "latitude": 37.7749,
    "longitude": -122.4194,
    "address": "123 Market St, San Francisco, CA"
  },
  "destination": {
    "latitude": 37.7899,
    "longitude": -122.4014,
    "address": "456 Mission St, San Francisco, CA"
  },
  "vehicleType": "UBER_X",
  "paymentMethodId": "pm_abc123",
  "riderCount": 1,
  "scheduledTime": null
}
```

Response, `201 Created`. The driver fields are empty until matching finishes:

```json
{
  "rideId": "ride_abc123xyz",
  "status": "REQUESTED",
  "pickup": {
    "latitude": 37.7749,
    "longitude": -122.4194,
    "address": "123 Market St, San Francisco, CA"
  },
  "destination": {
    "latitude": 37.7899,
    "longitude": -122.4014,
    "address": "456 Mission St, San Francisco, CA"
  },
  "estimate": {
    "fareAmount": 1850,
    "fareCurrency": "USD",
    "surgeMultiplier": 1.2,
    "distanceMeters": 2900,
    "durationSeconds": 480
  },
  "etaToPickup": null,
  "driver": null,
  "vehicle": null,
  "createdAt": "2024-01-15T14:30:00Z"
}
```

| Status | When |
| :--- | :--- |
| 400 | Invalid coordinates or unsupported area |
| 402 | Payment method declined |
| 409 | Rider already has an active ride |
| 429 | Rate limit exceeded (anti-spam and anti-fraud) |
| 503 | Matching unavailable for this area, with `Retry-After` |

Limit ride creation to something like 10 requests a minute per user, which stops spam and frustrated double-tapping. "No driver found" is different from a 503: it is discovered after the response and arrives as a cancellation event.

### Driver location stream

`WebSocket wss://api.example.com/v1/driver`

Client to server, every 4–5 s:

```json
{
  "type": "LOCATION_UPDATE",
  "payload": {
    "latitude": 37.7751,
    "longitude": -122.4183,
    "heading": 45,
    "speed": 12.5,
    "accuracy": 5.0,
    "timestamp": 1705329000000
  }
}
```

Server to client, acknowledging receipt:

```json
{
  "type": "LOCATION_ACK",
  "payload": { "received": 1705329000123 }
}
```

`accuracy` lets the server discard or down-weight poor GPS fixes, and the device `timestamp` lets it drop pings that arrive out of order.

Why a WebSocket rather than HTTP polling:

- The same connection pushes offers to the driver immediately.
- The TCP and TLS handshake is paid once over thousands of pings.
- It is kinder to the battery than a new request every few seconds.
- Smooth pin movement on the rider's map needs sub-second delivery.

### Nearby drivers

`GET /api/v1/drivers/nearby`, used by the fare-estimate screen.

| Parameter | Type | Description |
| :--- | :--- | :--- |
| `latitude` | float | Pickup latitude |
| `longitude` | float | Pickup longitude |
| `vehicleTypes` | string | Comma-separated, such as `UBER_X,UBER_BLACK` |
| `radius` | integer | Search radius in metres, default 3000 |

```json
{
  "drivers": [
    {
      "driverId": "tmp_7f3a",
      "latitude": 37.7755,
      "longitude": -122.418,
      "heading": 90,
      "vehicleType": "UBER_X",
      "etaSeconds": 180
    },
    {
      "driverId": "tmp_91bc",
      "latitude": 37.774,
      "longitude": -122.42,
      "heading": 270,
      "vehicleType": "UBER_X",
      "etaSeconds": 240
    }
  ],
  "surgeMultiplier": 1.2,
  "surgeExpiresAt": "2024-01-15T14:35:00Z"
}
```

> [!IMPORTANT]
> Return blurred positions (say ±100 m) and rotating IDs, not exact coordinates. The map only needs enough to draw cars; precise, stable positions are sensitive driver data and an obvious scraping target.

### Surge price

`GET /api/v1/surge`

| Parameter | Type | Description |
| :--- | :--- | :--- |
| `latitude` | float | Pickup latitude |
| `longitude` | float | Pickup longitude |
| `vehicleType` | string | Vehicle type |

```json
{
  "multiplier": 1.5,
  "reason": "HIGH_DEMAND",
  "h3Cell": "872830828ffffff",
  "expiresAt": "2024-01-15T14:40:00Z",
  "demandLevel": "VERY_HIGH",
  "supplyLevel": "LOW"
}
```

`reason`, `demandLevel` and `supplyLevel` let the app explain the price without exposing raw counts.

`expiresAt` matters. If the rider confirms after it, the client must fetch a new quote. Otherwise you either charge a stale high price after supply has recovered, or honour a stale low one after it has dropped.

## Data model

### Trip records

Uber's original trip datastore was [Schemaless](https://www.uber.com/us/en/blog/schemaless-part-one-mysql-datastore/): immutable cells addressed by `(row_key, column_name, ref_key)`, where an update writes a new cell with a higher `ref_key`. It remains a clean way to model a trip's history, so this design borrows the shape.

```sql
CREATE TABLE trip_cells (
    added_id    BIGINT AUTO_INCREMENT PRIMARY KEY,  -- insertion order within a shard
    row_key     BINARY(16)  NOT NULL,               -- trip UUID
    column_name VARCHAR(64) NOT NULL,
    ref_key     BIGINT      NOT NULL,               -- version
    body        MEDIUMBLOB  NOT NULL,               -- compressed payload
    created_at  DATETIME    NOT NULL,
    UNIQUE KEY uk_cell (row_key, column_name, ref_key)
);
```

| `column_name` | Contents | Written |
| :--- | :--- | :--- |
| `base` | Pickup, destination, rider, vehicle type | On request |
| `status` | State transition | On every transition |
| `match` | Driver, vehicle, match time, ETA | On match |
| `route` | Polyline, distance, duration | During and after the trip |
| `pricing` | Fare, surge, discounts, final amount | On completion |
| `payment` | Transaction ID, status, method | On charge |
| `rating` | Ratings and feedback | After the trip |

What this buys:

- **Append-only writes.** No in-place update contention; `added_id` keeps inserts sequential.
- **History for free.** Replaying cells in `added_id` order rebuilds the trip at any point.
- **Idempotency and optimistic locking.** The unique key rejects a duplicate `(row, column, version)`, so a retry is harmless and two writers cannot both create version `n+1`.
- **Easy sharding.** Shard by `row_key` and one trip's cells stay together. Schemaless uses a fixed number of shards, [typically 4,096](https://www.uber.com/us/en/blog/schemaless-part-two-architecture/).

Docstore adds tables with schemas, transactions and an integrated Redis cache, CacheFront, which Uber reported in 2025 [serves over 150 million rows a second at peak](https://www.uber.com/us/en/blog/how-uber-serves-over-150-million-reads/).

### Live driver locations in Redis

The hot query is "which available drivers are near this point?". Keep one hash per driver and one sorted set per occupied resolution-9 cell, scored by the time of the last ping.

```text
# Latest position and status
HSET driver:123:state cell 89283082803ffff lat 37.7751 lng -122.4183 status AVAILABLE ts 1705329000
EXPIRE driver:123:state 30

# Index of AVAILABLE drivers in the cell
ZADD drivers:h3:89283082803ffff 1705329000 driver_123
EXPIRE drivers:h3:89283082803ffff 60

# Driver moved to another cell, or stopped being available
ZREM drivers:h3:89283082803ffff driver_123

# Read only fresh members, and trim stale ones now and then
ZRANGE drivers:h3:89283082803ffff 1705328970 +inf BYSCORE
ZREMRANGEBYSCORE drivers:h3:89283082803ffff -inf (1705328970
```

The 30-second presence rule needs both halves. `EXPIRE` removes the driver's hash on its own, but a sorted set member has no TTL of its own: expiring the key drops the whole cell, which stays alive as long as anyone in it keeps pinging. So readers filter by score and stale members get trimmed. Hash fields can expire individually [since Redis 7.4](https://redis.io/docs/latest/commands/hexpire/). Plain set members can too [since Redis 8.12](https://redis.io/docs/latest/commands/sexpire/), but sorted sets still cannot.

Because only available drivers are in the index, no separate status filter is needed at read time. Each ping costs three to five commands, so the location path is a few million Redis operations a second at the design ceiling.

The alternative is to index every online driver (useful if busy cars should still show on the map) and keep status sets beside the index:

```text
SADD drivers:status:AVAILABLE driver_123 driver_456
SREM drivers:status:AVAILABLE driver_789
SADD drivers:status:ON_TRIP   driver_789

# Filter candidates before fetching their details (Redis 6.2+)
SMISMEMBER drivers:status:AVAILABLE driver_123 driver_789
```

It filters cheaply, but each global set is a single key on a single shard that takes every status change, so split it by city or cell block.

Why resolution 9:

- Cells are small enough that a ring search does not drag in much of the city.
- They are large enough that a 1,000 km² city is only about 9,500 cells, and only occupied ones have keys.
- `k=3` reaches roughly 1 km and `k=10` roughly 3 km, the band in which pickups are searched.

Redis Cluster spreads the `drivers:h3:{cell}` keys across shards by itself. Redis also has a built-in geo index ([`GEOSEARCH`](https://redis.io/docs/latest/commands/geosearch/), which replaced the `GEORADIUS` commands deprecated in 6.2). It is less code for a radius search. H3 keys earn their keep because surge, analytics and matching can all share one grid.

### Driver state and history in Cassandra

```cql
CREATE TABLE driver_state (
    driver_id       UUID PRIMARY KEY,
    city_id         INT,
    status          TEXT,       -- OFFLINE, AVAILABLE, DISPATCHED, ON_TRIP
    vehicle_id      UUID,
    current_trip_id UUID,
    last_location_update TIMESTAMP,
    rating          DECIMAL,
    total_trips     INT,
    acceptance_rate DECIMAL
);

CREATE TABLE driver_locations (
    driver_id   UUID,
    day         DATE,
    recorded_at TIMESTAMP,
    latitude    DOUBLE,
    longitude   DOUBLE,
    h3_cell     TEXT,
    speed       DOUBLE,
    heading     INT,
    PRIMARY KEY ((driver_id, day), recorded_at)
) WITH CLUSTERING ORDER BY (recorded_at DESC)
  AND default_time_to_live = 2592000;  -- 30 days
```

- **Partition by driver, not by city.** A partition per city would take every write for that city on the same few replicas and grow without bound. "Who is online in this city?" is the spatial index's job.
- **Bucket history by day** so partitions stay small, and let a TTL delete old points.
- **Know what your consistency level gives you.** `LOCAL_QUORUM` writes with `LOCAL_ONE` reads are fast but can return stale data. That is fine for a profile page and wrong for claiming a driver, which needs a conditional write.

### Store per workload

| Data | Store | Why |
| :--- | :--- | :--- |
| Trip records | Schemaless-style cells on MySQL | Append-only, replayable, flexible columns |
| Live location | Redis Cluster | Memory-speed reads of small, short-lived data |
| Driver profile and location history | Cassandra | High write rate, TTLs, tunable consistency |
| Surge multipliers | Redis, updated from Kafka | Cheap reads, event-driven refresh |
| Payments | Relational database (for example PostgreSQL) | Transactions |
| Analytics and ML features | Data lake (HDFS with Hive, or Iceberg on object storage) | Batch processing and training |

## H3 spatial indexing

[H3](https://github.com/uber/h3) is Uber's open-source hierarchical grid. It covers the Earth with hexagons plus exactly [12 pentagons at every resolution](https://h3geo.org/docs/core-library/overview/).

### Why hexagons

| | Square grid | Hexagonal grid |
| :--- | :--- | :--- |
| Neighbours | 4 share an edge, 4 only a corner | 6, all sharing an edge |
| Centre distance | 1 for edge neighbours, √2 for diagonals | About the same for all 6 |
| Consequence | Smoothing and radius queries need two sets of weights | One rule in every direction |

That regularity is what you want for surge gradients, demand smoothing and "expand the search one ring". It is not perfection:

- H3 projects from an icosahedron, so real sizes vary. At resolution 9 the largest hexagon is about [twice the area of the smallest](https://h3geo.org/docs/core-library/restable/). Measure distances with `greatCircleDistance` instead of multiplying average edge lengths.
- A pentagon has 5 neighbours. All 12 sit in the ocean, which is convenient, but code should not assume six.
- The hierarchy is approximate: a child cell's area does not fit exactly inside its parent.

### Resolutions

| Resolution | Average edge | Average area | Typical use |
| :--- | :--- | :--- | :--- |
| 7 | 1.41 km | 5.16 km² | Surge |
| 8 | 0.53 km | 0.74 km² | Neighbourhood analytics |
| **9** | **0.20 km** | **0.105 km²** | **Driver index** |
| 10 | 0.076 km | 0.015 km² | Street level |

From the [H3 cell statistics](https://h3geo.org/docs/core-library/restable/). At resolution 9, neighbouring centres are roughly 350 m apart in San Francisco, so one cell spans more than a city block. Measured with h3-js, the ring at `k=3` there is 0.9–1.1 km from the centre and the ring at `k=10` is 3.0–3.6 km.

### Radius search

A common mistake is to divide the radius by the edge length. Rings are spaced by the distance between centres (about 1.7 edges), and a disk of cells is itself a hexagon, so its reach is shortest towards the flat sides.

```typescript
import { cellToLatLng, greatCircleDistance, gridDisk, latLngToCell } from "h3-js"
import { Cluster } from "ioredis"

const redis = new Cluster([{ host: "localhost", port: 6379 }], { enableAutoPipelining: true })
const FRESH_SECONDS = 30

// Rings needed to cover a circle of radiusKm around any point in the centre cell.
function ringsFor(center: string, radiusKm: number): number {
  const here = cellToLatLng(center)
  const spacingKm = Math.min(
    ...gridDisk(center, 1)
      .filter((cell) => cell !== center)
      .map((cell) => greatCircleDistance(here, cellToLatLng(cell), "km")),
  )
  // A k-ring disk has an inner radius of about k * spacing * √3/2; +1 covers the offsets.
  return Math.ceil(radiusKm / (spacingKm * (Math.sqrt(3) / 2))) + 1
}

async function nearbyDriverIds(lat: number, lng: number, radiusKm = 2): Promise<string[]> {
  const center = latLngToCell(lat, lng, 9)
  const oldest = Math.floor(Date.now() / 1000) - FRESH_SECONDS
  // Auto-pipelining batches these per node. A hand-built cluster pipeline cannot span nodes.
  const perCell = await Promise.all(
    gridDisk(center, ringsFor(center, radiusKm)).map((cell) =>
      redis.zrange(`drivers:h3:${cell}`, oldest, "+inf", "BYSCORE"),
    ),
  )
  return [...new Set(perCell.flat())]
}
```

The result is a superset: filter by real distance afterwards. It is also expensive. A 2 km search in San Francisco is `k=8`, or 217 keys, and 1,500 requests a second would mean about 325,000 key reads a second before any browsing traffic. Search a few rings first and widen only if there are too few candidates.

## Matching (DISCO)

Uber's [matching page](https://www.uber.com/us/en/marketplace/matching/) says that in the early days a rider was matched immediately with the closest available driver, and that it now waits a few seconds after a request, evaluates riders and drivers as one batch, and pairs them to reduce the average wait.

A two-rider example shows why. Entries are minutes to pickup:

| | Driver 1 | Driver 2 |
| :--- | :--- | :--- |
| Rider A | 2 | 3 |
| Rider B | 3 | 10 |

Greedy, serving A first, gives A Driver 1 and leaves B with Driver 2: 12 minutes of total waiting. Solving both together swaps them for 6 minutes.

```mermaid
flowchart TB
    REQS["Requests collected<br/>during the window"]
    LOOKUP["Nearby drivers<br/>per request"]
    PREDICT["ETA per<br/>rider-driver pair"]
    SOLVE["Solve assignment<br/>minimise total ETA"]
    CLAIM{"Driver claimed?"}
    OFFER["Send offer"]
    REMAIN["Unmatched"]

    REQS --> LOOKUP --> PREDICT --> SOLVE --> CLAIM
    CLAIM -->|yes| OFFER
    CLAIM -->|no| REMAIN
    SOLVE --> REMAIN
    REMAIN -.->|next batch| REQS
```

### The batching window

The window trades match quality against delay. [Lyft describes the same tension](https://eng.lyft.com/solving-dispatch-in-a-ridesharing-problem-space-821d9606c3ff): longer batches see more supply and demand, while riders may cancel if they wait too long. This design assumes about 2 seconds, in line with Uber's "few seconds". Tune it per market: a quiet suburb at 3 a.m. gains nothing by waiting.

Partition the work geographically so each batch stays small, never run two batches for the same partition at once, and decide who owns drivers near a boundary (or let the claim step arbitrate).

Calling the ETA service for every pair is the expensive part. Pre-filter by straight-line distance and price only the closest few drivers per request; with an assumed 20 candidates, peak load is about 30,000 pairs a second.

### Solving the assignment

This is minimum-cost bipartite matching. The Hungarian algorithm solves it exactly in polynomial time (O(n³) for a square matrix), and the [auction algorithm](https://en.wikipedia.org/wiki/Auction_algorithm) is an alternative that parallelises well. Uber's public pages do not say which solver it uses.

```typescript
export interface RideRequest {
  rideId: string
  pickupLat: number
  pickupLng: number
  requestTime: number // epoch ms
}
export interface DriverCandidate {
  driverId: string
  etaSeconds: number // to the pickup
}
export interface Assignment {
  rideId: string
  driverId: string
  eta: number
}

const INFEASIBLE = 1e9 // far larger than any real total ETA

// Hungarian algorithm with potentials: O(n² m) for n rows and m columns, n <= m.
export function hungarian(cost: number[][]): [row: number, column: number][] {
  const n = cost.length
  if (n === 0) return []
  const m = cost[0].length
  const u = Array<number>(n + 1).fill(0) // row potentials
  const v = Array<number>(m + 1).fill(0) // column potentials
  const owner = Array<number>(m + 1).fill(0) // owner[j] = row holding column j, 1-based
  const way = Array<number>(m + 1).fill(0) // augmenting path

  for (let i = 1; i <= n; i++) {
    owner[0] = i
    let j0 = 0
    const slack = Array<number>(m + 1).fill(Infinity)
    const used = Array<boolean>(m + 1).fill(false)
    do {
      used[j0] = true
      const i0 = owner[j0]
      let delta = Infinity
      let j1 = 0
      for (let j = 1; j <= m; j++) {
        if (used[j]) continue
        const reduced = cost[i0 - 1][j - 1] - u[i0] - v[j]
        if (reduced < slack[j]) {
          slack[j] = reduced
          way[j] = j0
        }
        if (slack[j] < delta) {
          delta = slack[j]
          j1 = j
        }
      }
      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[owner[j]] += delta
          v[j] -= delta
        } else {
          slack[j] -= delta
        }
      }
      j0 = j1
    } while (owner[j0] !== 0)
    // Flip the augmenting path.
    do {
      const j1 = way[j0]
      owner[j0] = owner[j1]
      j0 = j1
    } while (j0 !== 0)
  }

  const pairs: [number, number][] = []
  for (let j = 1; j <= m; j++) if (owner[j] !== 0) pairs.push([owner[j] - 1, j - 1])
  return pairs
}

export function solveAssignment(
  requests: RideRequest[],
  candidates: Map<string, DriverCandidate[]>,
): Assignment[] {
  const drivers = [...new Set([...candidates.values()].flat().map((c) => c.driverId))]
  const column = new Map(drivers.map((id, j) => [id, j]))
  // Pad with dummy columns so there are never more riders than columns.
  const width = Math.max(drivers.length, requests.length)

  const cost = requests.map((request) => {
    const row = Array<number>(width).fill(INFEASIBLE)
    for (const c of candidates.get(request.rideId) ?? []) row[column.get(c.driverId)!] = c.etaSeconds
    return row
  })

  // Dummy columns and out-of-range pairs come back as "unmatched".
  return hungarian(cost)
    .filter(([i, j]) => cost[i][j] < INFEASIBLE)
    .map(([i, j]) => ({ rideId: requests[i].rideId, driverId: drivers[j], eta: cost[i][j] }))
}
```

Infeasible pairs (too far, wrong vehicle type) get a huge finite cost rather than `Infinity`, which would poison the potentials. Because that cost dwarfs any ETA, the solver first maximises the number of feasible matches, then minimises total ETA among them.

### The batch loop

The loop around the solver is where the bugs live. It must not overlap itself, must not lose requests when something throws, and must give up eventually.

```typescript
export interface Dispatcher {
  findCandidates(requests: RideRequest[]): Promise<Map<string, DriverCandidate[]>>
  claim(driverId: string, rideId: string): Promise<boolean> // atomic, see "Claiming a driver"
  offer(rideId: string, driverId: string, eta: number): Promise<void>
  noSupply(rideId: string): void
}

export class MatchingBatcher {
  private pending: RideRequest[] = []
  private running = false
  private timer: ReturnType<typeof setInterval>

  constructor(
    private deps: Dispatcher,
    windowMs = 2000,
    private maxWaitMs = 60_000,
  ) {
    this.timer = setInterval(() => this.processBatch().catch(console.error), windowMs)
  }

  add(request: RideRequest) {
    this.pending.push(request)
  }

  stop() {
    clearInterval(this.timer)
  }

  async processBatch() {
    if (this.running || this.pending.length === 0) return // never overlap batches
    this.running = true
    const batch = this.pending.splice(0)
    const offered = new Set<string>()

    try {
      const candidates = await this.deps.findCandidates(batch)
      // Drivers are distinct within a solution, so claims can run in parallel.
      await Promise.allSettled(
        solveAssignment(batch, candidates).map(async ({ rideId, driverId, eta }) => {
          if (!(await this.deps.claim(driverId, rideId))) return
          await this.deps.offer(rideId, driverId, eta) // on failure the claim expires
          offered.add(rideId)
        }),
      )
    } finally {
      const cutoff = Date.now() - this.maxWaitMs
      for (const request of batch) {
        if (offered.has(request.rideId)) continue
        if (request.requestTime < cutoff) this.deps.noSupply(request.rideId)
        else this.pending.push(request)
      }
      this.running = false
    }
  }
}
```

This keeps the queue in memory to show the logic. In production it must survive a crash (rebuild it from trips still in `REQUESTED`), `claim` must also fail for a cancelled ride, and a driver who declined a ride should be excluded from its next candidate set.

Total ETA is only one objective. Real marketplaces also weigh cancellation risk, fairness to drivers and future demand. Lyft's article makes the last point well: a batch-by-batch optimum can strand the next rider.

## ETA prediction (DeepETA)

The routing engine adds up segment travel times along the best path, using map data and live traffic. DeepETA then [predicts the residual](https://www.uber.com/us/en/blog/deepeta-how-uber-predicts-arrival-times/) between that estimate and observed reality. Correcting is easier than replacing: new signals go into a small model instead of a routing engine rewrite.

```mermaid
flowchart LR
    REQ["Origin, destination,<br/>time, request type"]
    ROUTE["Routing engine<br/>map and live traffic"]
    MODEL["DeepETA"]
    SUM["Final ETA =<br/>route ETA + residual"]

    REQ --> ROUTE
    REQ --> MODEL
    ROUTE -->|route ETA| MODEL
    ROUTE -->|route ETA| SUM
    MODEL -->|residual| SUM
```

What Uber's [blog](https://www.uber.com/us/en/blog/deepeta-how-uber-predicts-arrival-times/) and [paper](https://arxiv.org/pdf/2206.02127) (both 2022) describe:

- **Encoder.** Inputs are discretised, embedded and passed through a *linear* transformer. Standard self-attention costs O(K²d) for K features of dimension d; the linear version costs O(Kd²). For K = 40 and d = 8 that is 2,560 against 12,800.
- **Location features.** Coordinates become multi-resolution **geohashes** with multiple feature hashing, which keeps embedding tables manageable. Even the company that made H3 uses the tool that fits the job.
- **Decoder.** A fully connected network with a segment bias adjustment layer, which corrects for differences such as rides against deliveries or short against long trips, without the latency of a multi-task decoder.
- **Loss.** Asymmetric Huber loss. One parameter controls sensitivity to outliers, the other the relative cost of under- and over-prediction, so the same model family can target a mean (for fares) or a quantile. It helps where arriving a minute late is worse than a minute early.
- **Latency.** Median 3.25 ms and p95 4 ms in the paper, which also calls it the highest-QPS model at Uber at the time.

### Feature shape

A sketch of a model input for your own build. The first group follows what Uber describes; the second is this note's suggestion, not Uber's list.

```typescript
export interface EtaFeatures {
  // Described by Uber: where, when, traffic, kind of request, routing baseline
  originGeohashes: string[] // several precisions
  destinationGeohashes: string[]
  hourOfDay: number // 0-23
  dayOfWeek: number // 0-6
  currentTrafficIndex: number // 0 free flow, 1 gridlock
  requestType: "RIDE_PICKUP" | "RIDE_DROPOFF" | "DELIVERY_PICKUP" | "DELIVERY_DROPOFF"
  routingEngineEta: number // seconds

  // Candidates to test
  isHoliday: boolean
  historicalTrafficIndex: number // same time last week
  trafficTrend: number // improving or worsening
  distanceMeters: number
  intersectionCount: number
  highwaySegmentCount: number
  precipitation: number
  visibility: number
}

type ResidualModel = (features: EtaFeatures) => Promise<number>

export async function predictEta(features: EtaFeatures, model: ResidualModel, timeoutMs = 50) {
  // A slow or failed model must not block dispatch: fall back to the routing ETA.
  let timer: ReturnType<typeof setTimeout> | undefined
  const fallback = new Promise<number>((resolve) => (timer = setTimeout(resolve, timeoutMs, 0)))
  const residual = await Promise.race([model(features).catch(() => 0), fallback])
  clearTimeout(timer)
  return Math.max(0, features.routingEngineEta + residual)
}
```

Log both the baseline and the final estimate with the observed duration. That gives you training labels, and shows when the model has started to hurt.

## Surge pricing

Surge raises the multiplier where requests outrun available drivers. Uber has said it [measures supply and demand in hexagons](https://www.uber.com/us/en/blog/h3/); the formula below is illustrative and only shows the shape: smoothed, capped, and computed per cell.

```mermaid
flowchart LR
    DEMAND[("Requests in the<br/>last 5 minutes")]
    SUPPLY[("Available drivers<br/>from the index")]
    FEAT[("Weather, events,<br/>time of day")]
    AGG["Stream aggregator"]
    BASE["Base multiplier"]
    ML["Forecast adjustment"]
    SMOOTH["Smoothing and<br/>maximum step"]
    CAP["Cap"]
    CACHE[("Surge cache<br/>per res-7 cell")]

    DEMAND --> AGG
    SUPPLY --> AGG
    AGG --> BASE --> SMOOTH
    FEAT --> ML --> SMOOTH
    SMOOTH --> CAP --> CACHE
    CACHE --> CONS["Ride, pricing,<br/>driver app"]
```

The cap is where regulation and policy limits are applied.

### Supply and demand

```typescript
import { cellToChildren } from "h3-js"

// Reuses `redis` and FRESH_SECONDS from the radius search.
async function supplyIn(res7Cell: string): Promise<number> {
  const oldest = Math.floor(Date.now() / 1000) - FRESH_SECONDS
  const counts = await Promise.all(
    cellToChildren(res7Cell, 9).map((child) => redis.zcount(`drivers:h3:${child}`, oldest, "+inf")),
  )
  return counts.reduce((sum, n) => sum + n, 0)
}

function multiplier(demand: number, supply: number): number {
  if (demand === 0) return 1 // an empty cell at 4 a.m. is not a shortage
  const ratio = demand / Math.max(supply, 1)
  return Math.min(3, Math.max(1, ratio + 0.5))
}
```

A ratio up to 0.5 gives no surge; above that the multiplier rises one for one with the ratio and stops at 3× (a ratio of 2.5).

The periodic job combines these per cell:

```typescript
interface SurgeCell {
  h3Cell: string // resolution 7
  demandCount: number // ride requests in the last 5 minutes
  supplyCount: number // available drivers in the cell
  multiplier: number
  updatedAt: number
}

async function calculateSurge(cityCells: string[], previous: Map<string, SurgeCell>) {
  const entries = await Promise.all(
    cityCells.map(async (h3Cell): Promise<[string, SurgeCell]> => {
      // The stream aggregator maintains this sliding-window counter.
      const demandCount = Number((await redis.get(`demand:${h3Cell}:5min`)) ?? 0)
      const supplyCount = await supplyIn(h3Cell)
      const last = previous.get(h3Cell)?.multiplier ?? 1
      const next = smooth(multiplier(demandCount, supplyCount), last) // see "Smoothing"
      return [h3Cell, { h3Cell, demandCount, supplyCount, multiplier: next, updatedAt: Date.now() }]
    }),
  )
  return new Map(entries)
}
```

Each resolution-7 cell has 49 resolution-9 children, so a 1,000 km² city (about 200 surge cells) costs close to 10,000 `ZCOUNT` calls per refresh. That is fine every few minutes and wasteful on every quote, which is why quotes read the cached result. Because the hierarchy is approximate, bucket demand the same way as supply (take the resolution-9 cell of the pickup, then `cellToParent(cell, 7)`), or the two counts will disagree along the edges.

### Smoothing

Raw five-minute windows are noisy. An exponential moving average plus a maximum step per update keeps the number believable.

```typescript
function smooth(current: number, previous: number, alpha = 0.3, maxStep = 0.3): number {
  const ema = alpha * current + (1 - alpha) * previous
  return previous + Math.max(-maxStep, Math.min(maxStep, ema - previous))
}
```

Two granularities work together:

- **Space.** Drivers at resolution 9, surge at resolution 7. Very fine surge ("2× here, 1.2× across the street") confuses riders and invites them to walk around the price.
- **Time.** Recompute every few minutes, and let the quote's `expiresAt` bound how long any rider can hold a price.

## Safety and fraud

Neither is a single service. Both consume the same event streams the marketplace already produces.

- **Fraud.** Stolen cards, account takeover, promotion abuse and colluding driver-rider pairs running fake trips for incentives. The signals live in payment, login, device and trip-completion events. Score risky actions in real time so you can decline a request, ask for step-up authentication or queue it for review, and look for patterns afterwards. Uber has described [RADAR](https://www.uber.com/us/en/blog/project-radar-intelligent-early-fraud-detection/), which detects the start of a fraud attack and proposes a rule for an analyst to approve, and the use of [locality-sensitive hashing](https://www.uber.com/us/en/blog/lsh/) to find suspiciously similar trips.
- **In-trip safety.** [RideCheck](https://www.uber.com/us/en/newsroom/ridecheck/) uses GPS and other phone sensors to spot possible crashes, unexpected long stops and trips going unusually off course, then checks in with rider and driver. An emergency button that hands location to emergency services, and trip sharing with trusted contacts, sit alongside it. One way to build detection is a stream job over the location topic that raises an alert when a trajectory leaves the planned route, stops unexpectedly or shows a sharp deceleration in the sensor data.

Two rules worth keeping:

1. Make every path that touches money idempotent, so a retried charge or a duplicated webhook cannot create a second transaction.
2. Do not let safety detection share a queue with billing or marketplace jobs. Give it separate topics, consumer groups and on-call rotation: a backed-up surge aggregation must never delay a crash alert.

## Client design

### Map rendering

Twenty or more cars that each move every 4–5 s are cheap if updates are batched and drawn on a canvas overlay, and expensive if every ping mutates its own DOM node.

```typescript
interface DriverPosition {
  driverId: string
  lat: number
  lng: number
  heading: number // degrees clockwise from north
  ts: number
}

class DriverMapLayer {
  private ctx: CanvasRenderingContext2D
  private drivers = new Map<string, DriverPosition>()
  private frame: number | null = null

  constructor(
    private canvas: HTMLCanvasElement,
    private carIcon: CanvasImageSource, // drawn pointing north
    private project: (lat: number, lng: number) => [number, number],
  ) {
    this.ctx = canvas.getContext("2d")!
  }

  updateDriver(position: DriverPosition) {
    const current = this.drivers.get(position.driverId)
    if (current && current.ts >= position.ts) return // late or duplicate ping
    this.drivers.set(position.driverId, position)
    // Any number of updates within one frame cost a single redraw.
    this.frame ??= requestAnimationFrame(() => this.render())
  }

  private render() {
    this.frame = null
    this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height)
    for (const driver of this.drivers.values()) this.drawDriver(driver)
  }

  private drawDriver({ lat, lng, heading }: DriverPosition) {
    const [x, y] = this.project(lat, lng)
    this.ctx.save()
    this.ctx.translate(x, y)
    this.ctx.rotate((heading * Math.PI) / 180)
    this.ctx.drawImage(this.carIcon, -12, -12, 24, 24)
    this.ctx.restore()
  }
}
```

A real layer also removes cars that stop reporting and interpolates between pings, otherwise cars jump every few seconds.

### Trip state on the client

The Ride service is authoritative and the app is a projection of it. Version every state event, so that duplicates and late arrivals after a reconnect cannot move the screen backwards. Do not infer "arrived" from an ETA dropping below a threshold.

```typescript
type RideStatus =
  | "IDLE" | "REQUESTING" | "MATCHING" | "DRIVER_ARRIVING"
  | "DRIVER_ARRIVED" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED"

interface LatLng { lat: number; lng: number }

interface RideState {
  status: RideStatus
  version: number
  rideId: string | null
  driverId: string | null
  driverLocation: LatLng | null
  etaSeconds: number | null
  route: LatLng[] | null
  fareAmount: number | null
}

type RideEvent =
  | { type: "RIDE_CREATED"; version: number; rideId: string }
  | { type: "DRIVER_ASSIGNED"; version: number; driverId: string; eta: number }
  | { type: "DRIVER_ARRIVED"; version: number }
  | { type: "TRIP_STARTED"; version: number; route: LatLng[] }
  | { type: "TRIP_COMPLETED"; version: number; fareAmount: number }
  | { type: "RIDE_CANCELLED"; version: number }

type Message = RideEvent | { type: "DRIVER_LOCATION"; location: LatLng; eta: number }

function handleRideUpdate(state: RideState, message: Message): RideState {
  if (state.status === "COMPLETED" || state.status === "CANCELLED") return state

  // Position updates are frequent, unversioned and never change the status.
  if (message.type === "DRIVER_LOCATION") {
    return { ...state, driverLocation: message.location, etaSeconds: message.eta }
  }
  if (message.version <= state.version) return state

  const next = { ...state, version: message.version }
  switch (message.type) {
    case "RIDE_CREATED":
      return { ...next, status: "MATCHING", rideId: message.rideId }
    case "DRIVER_ASSIGNED":
      return { ...next, status: "DRIVER_ARRIVING", driverId: message.driverId, etaSeconds: message.eta }
    case "DRIVER_ARRIVED":
      return { ...next, status: "DRIVER_ARRIVED" }
    case "TRIP_STARTED":
      return { ...next, status: "IN_PROGRESS", route: message.route }
    case "TRIP_COMPLETED":
      return { ...next, status: "COMPLETED", fareAmount: message.fareAmount }
    case "RIDE_CANCELLED":
      return { ...next, status: "CANCELLED" }
  }
}
```

### Flaky networks

A rider in patchy coverage can lose the connection mid-request. Persist the request before sending it, retry with the same ID, and never drop it silently. Also never send it after its quote has expired: tell the rider and re-quote.

```typescript
interface PendingRide {
  requestId: string // sent as the Idempotency-Key
  quoteExpiresAt: number // epoch ms
  body: unknown
}

class RideRequestQueue {
  private queue: PendingRide[] = JSON.parse(localStorage.getItem("pendingRides") ?? "[]")
  private draining: Promise<void> | null = null

  constructor(
    // Resolves once the server has answered (including a final 4xx); throws on network errors and 5xx.
    private submit: (ride: PendingRide) => Promise<void>,
    private onExpired: (ride: PendingRide) => void,
  ) {}

  async requestRide(ride: PendingRide): Promise<"sent" | "queued" | "expired"> {
    if (Date.now() >= ride.quoteExpiresAt) return "expired" // re-quote first
    this.save([...this.queue, ride]) // before sending: the app can die mid-request
    await this.flush()
    return this.queue.some((r) => r.requestId === ride.requestId) ? "queued" : "sent"
  }

  flush(): Promise<void> {
    this.draining ??= this.drain().finally(() => (this.draining = null))
    return this.draining
  }

  private async drain() {
    const tried = new Set<string>()
    let ride: PendingRide | undefined
    while ((ride = this.queue.find((r) => !tried.has(r.requestId)))) {
      const { requestId } = ride
      tried.add(requestId)
      if (Date.now() >= ride.quoteExpiresAt) this.onExpired(ride)
      else {
        try {
          await this.submit(ride)
        } catch {
          continue // keep it for the next flush
        }
      }
      this.save(this.queue.filter((r) => r.requestId !== requestId))
    }
  }

  private save(queue: PendingRide[]) {
    this.queue = queue
    localStorage.setItem("pendingRides", JSON.stringify(queue))
  }
}
```

Call `flush()` on start-up, on the `online` event and on a backoff timer. The event alone is not enough, because [`navigator.onLine`](https://developer.mozilla.org/en-US/docs/Web/API/Navigator/onLine) can report `true` with no working internet connection.

> [!WARNING]
> Retries are only safe if the server deduplicates. Store the idempotency key under a unique constraint with the resulting ride ID, and return the same ride for a repeat.

When the socket drops, reconnect with jittered backoff and a resume token, so a gateway restart does not turn into a stampede.

## Infrastructure

### Cloud-neutral components

| Component | Requirement | Options |
| :--- | :--- | :--- |
| Event log | 10⁶+ messages/s, ordering per key | Kafka, Pulsar, Redpanda |
| Live location store | Sub-millisecond reads and writes | Redis, Valkey |
| Location history | Write-heavy time series with TTL | Cassandra, ScyllaDB, TimescaleDB |
| Stream processing | Windowed aggregation | Flink, Kafka Streams, Samza |
| Model serving | Latency of a few milliseconds | TensorFlow Serving, Triton |
| Object storage | Receipts, model artefacts | Any S3-compatible store |

### AWS reference deployment

```mermaid
flowchart TB
    R53["Route 53<br/>latency routing"]
    CF["CloudFront"]

    subgraph West["us-west (active)"]
        ALB1["ALB"]
        EKS1["EKS core services"]
        WS1["WebSocket gateway"]
        SM["SageMaker ETA"]
        Redis1[("ElastiCache")]
        MSK1{{"MSK"}}
        KS[("Keyspaces")]
        PG[("Aurora PostgreSQL")]
    end

    subgraph East["us-east (active)"]
        ALB2["ALB"]
        EKS2["Same stack"]
        MSK2{{"MSK"}}
    end

    R53 --> ALB1
    R53 --> ALB2
    CF -.-> ALB1
    ALB1 --> EKS1
    ALB1 --> WS1
    WS1 --> MSK1
    MSK1 --> EKS1
    EKS1 --> Redis1
    EKS1 --> KS
    EKS1 --> PG
    EKS1 --> SM
    ALB2 --> EKS2
    MSK2 --> EKS2
    MSK1 -.->|replication| MSK2
    KS -.->|multi-Region| East
    PG -.->|cross-Region replica| East
```

Sizes are starting assumptions to load-test, not a benchmark:

| Component | AWS service | Starting point | What sizes it |
| :--- | :--- | :--- | :--- |
| API services | EKS | 50–500 pods, autoscaled on CPU and request rate | Request rate |
| WebSocket gateway | ECS on Fargate | 100–1,000 tasks behind a load balancer | Open connections: 3 million at an assumed 20,000 per task is 150 tasks |
| Location store | ElastiCache, cluster mode | 30–50 shards across all regions | Commands per second, not memory: 3–5 million at an assumed 100,000 per shard |
| Event streaming | MSK | 6–12 brokers per region, three AZs, tiered storage | Throughput: 10⁶ pings/s of 200 bytes is 200 MB/s before replication |
| Driver state and history | Keyspaces | On-demand capacity | Write rate and retention |
| Payments | Aurora PostgreSQL | Multi-AZ with read replicas | Transactions, not data size |
| ETA inference | SageMaker | CPU instances, autoscaled | About 30,000 predictions/s at peak for matching, plus browsing |
| Objects | S3 and CloudFront | Receipts, model artefacts | Retention |

Resist the urge to draw a 150-broker cluster: this workload does not need one, and MSK's [default quota](https://docs.aws.amazon.com/msk/latest/developerguide/limits.html) is 60 brokers for a KRaft cluster (30 with ZooKeeper).

### Managed or self-hosted

| Managed | Self-hosted | When self-hosting pays |
| :--- | :--- | :--- |
| MSK | Apache Kafka | Cost at large scale (Uber runs its own Kafka) |
| Keyspaces | Apache Cassandra | Specific tuning, cost |
| ElastiCache | Redis or Valkey on EC2 | Extensions, version control, cost |
| SageMaker | TensorFlow Serving | Custom runtimes, strict latency budgets |

## Multi-region

Location data is regional by nature, so keep the live index local and replicate only what another region needs in order to take over. Uber's [multi-region Kafka write-up](https://www.uber.com/us/en/blog/kafka/) shows a useful pattern.

```mermaid
flowchart LR
    subgraph A["Region A"]
        RA{{"Regional Kafka"}}
        AA{{"Aggregate Kafka"}}
        JA["Surge job"]
    end
    subgraph B["Region B"]
        RB{{"Regional Kafka"}}
        AB{{"Aggregate Kafka"}}
        JB["Surge job"]
    end
    DB[("Active-active<br/>result store")]

    RA --> AA
    RA --> AB
    RB --> AA
    RB --> AB
    AA --> JA
    AB --> JB
    JA -->|primary writes| DB
    JB -.->|after failover| DB
```

- Producers write to a regional cluster, and fail over to another region's regional cluster if theirs is unavailable.
- [uReplicator](https://www.uber.com/us/en/blog/ureplicator-apache-kafka-replicator/) copies regional topics into an aggregate cluster in each region. Uber describes it as guaranteeing zero data loss by committing checkpoints only after data is persisted at the destination. The [open-source repository](https://github.com/uber/uReplicator) has had no commits to `master` since June 2021, so evaluate maintained alternatives before adopting it.
- For surge, each region computes state independently from the aggregate stream (the Flink state is too large to replicate synchronously) and only the primary publishes results.
- Consumers that need stronger guarantees, such as payments, run active-passive and need consumer offsets translated between regions.
- Route users to the nearest healthy region with DNS or a global load balancer.
- Let durable stores replicate themselves. In Cassandra, `LOCAL_QUORUM` writes and `LOCAL_ONE` reads avoid cross-region round trips, at the price of stale reads.
- Keep Redis region-local. Driver positions are regional and rebuild themselves within seconds from incoming pings, so replicating the index only spends bandwidth.
- Fail over service by service, not only all at once. On AWS, [MSK Replicator](https://docs.aws.amazon.com/msk/latest/developerguide/msk-replicator.html) is a managed alternative that copies data and consumer group offsets asynchronously.

## Failure modes

| Failure | Symptom | Mitigation |
| :--- | :--- | :--- |
| Hot cell (airport, stadium exit) | One key takes a flood of reads; sorted-set latency spikes; many requests compete for the same drivers | Replicas or pre-split keys for reads, cap members per key, cache the candidate list briefly, airport-style queues, spill-over queue, admission control at the gateway |
| Surge whipsaw | Multiplier bounces between updates | Smoothing, maximum step, minimum time before reversing direction |
| ETA model drift | Wait-time targets slip with no code change | Shadow-evaluate new models on production traffic; alert on the p95 of predicted minus actual |
| Location topic backlog | Pings buffer on the phone; map pins lag | Slow the ping rate when stationary, drop the oldest buffered positions, isolate topics by region |
| WebSocket gateway brownout or restart | Reconnect storm | Jittered reconnect, steer to a healthy region, resume tokens so clients need not refetch everything |
| Payment service partial outage | Trips complete but charges stall | Charge asynchronously with idempotent transaction IDs; trip state advances independently |
| Region outage | Apps in that region disconnect | Fail over DNS, producers and primary jobs; replication catches up afterwards |
| Surge cache eviction or loss | Pricing falls back to base fare | Serve the last known value for a bounded time while a background job recomputes |

> [!CAUTION]
> Load-test concentration, not only aggregate request rate. Ten thousand requests spread over a continent and ten thousand outside one stadium are different problems.

## Practical takeaways

- **H3 gives uniformity, not precision.** Use it to bucket and search; measure distances separately.
- **Batching needs competition.** In sparse markets or an MVP, greedy nearest-driver is enough.
- **The index finds, the database decides.** Candidate search can be stale; driver assignment cannot.
- **Keep the routing engine.** A small correction model on top of it is cheap, fast and easier to debug than an end-to-end replacement.
- **Surge needs damping.** Smoothing, a maximum step, a cap and an expiry on every quote.
- **Plan for hot cells.** One event letting out can load a single shard harder than the rest of the system combined.

## Limitations and follow-ups

- **Pooled rides** add pickup and drop-off ordering constraints to matching.
- **Forecast-driven positioning** moves supply before requests arrive. [Lyft's forecasting article](https://eng.lyft.com/real-time-spatial-temporal-forecasting-lyft-fa90b3f3ec24) covers predicting demand and supply per geohash, the input such a system needs.
- **Pricing as optimisation**, rather than a ratio-based formula, deserves its own note.

## References

- [H3: Uber's Hexagonal Hierarchical Spatial Index](https://www.uber.com/us/en/blog/h3/), [documentation](https://h3geo.org/) and [source](https://github.com/uber/h3)
- [Uber marketplace matching](https://www.uber.com/us/en/marketplace/matching/)
- [How Uber Scales Their Real-Time Market Platform](https://highscalability.com/how-uber-scales-their-real-time-market-platform/) (High Scalability's summary of Matt Ranney's 2015 talk)
- [Uber's Fulfillment Platform: Ground-up Re-architecture](https://www.uber.com/us/en/blog/fulfillment-platform-rearchitecture/)
- [DeepETA: How Uber Predicts Arrival Times Using Deep Learning](https://www.uber.com/us/en/blog/deepeta-how-uber-predicts-arrival-times/) and [the DeeprETA paper](https://arxiv.org/pdf/2206.02127)
- [Designing Schemaless](https://www.uber.com/us/en/blog/schemaless-part-one-mysql-datastore/), [its architecture](https://www.uber.com/us/en/blog/schemaless-part-two-architecture/) and [its evolution into Docstore](https://www.uber.com/us/en/blog/schemaless-sql-database/)
- [CacheFront at over 150 million reads per second](https://www.uber.com/us/en/blog/how-uber-serves-over-150-million-reads/)
- [Disaster Recovery for Multi-Region Kafka at Uber](https://www.uber.com/us/en/blog/kafka/) and [uReplicator](https://www.uber.com/us/en/blog/ureplicator-apache-kafka-replicator/)
- [Solving Dispatch in a Ridesharing Problem Space](https://eng.lyft.com/solving-dispatch-in-a-ridesharing-problem-space-821d9606c3ff), Lyft Engineering
- Uber results for [2024](https://investor.uber.com/news-events/news/press-release-details/2025/Uber-Announces-Results-for-Fourth-Quarter-and-Full-Year-2024/default.aspx) and [2025](https://investor.uber.com/news-events/news/press-release-details/2026/Uber-Announces-Results-for-Fourth-Quarter-and-Full-Year-2025/)
