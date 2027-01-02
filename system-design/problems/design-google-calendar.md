---
title: Design Google Calendar
description: "System design for a calendar application — RRULE-based recurrence, IANA timezone handling across DST boundaries, free/busy aggregation, and sync-token-based multi-client synchronization at planet scale."
date: 2026-08-31
lastVerified: 2027-01-02
tags: ["system-design", architecture, databases, "interview-prep"]
---
# Design Google Calendar

A planet-scale calendar is three coupled problems: modelling time (events, recurrence rules, exceptions), doing timezone arithmetic (the same local time on both sides of a DST change), and computing availability across many calendars quickly. This note designs a system around those three, using the iCalendar family of RFCs ([5545](https://datatracker.ietf.org/doc/html/rfc5545), [5546](https://datatracker.ietf.org/doc/html/rfc5546), [6047](https://datatracker.ietf.org/doc/html/rfc6047), [4791](https://datatracker.ietf.org/doc/html/rfc4791), [6638](https://datatracker.ietf.org/doc/html/rfc6638), [6578](https://datatracker.ietf.org/doc/html/rfc6578)) and the documented behaviour of the [Google Calendar API](https://developers.google.com/workspace/calendar/api).

```mermaid
%% Diagram: High-level architecture for a Google Calendar-style system
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Clients["Clients<br/>Web · Mobile · Desktop · CalDAV · Email"]

    subgraph Edge["Edge"]
        LB["Load balancer"]
        Auth["AuthN / AuthZ"]
        RL["Rate limiter"]
    end

    subgraph Core["Core services"]
        EventSvc["Event service<br/>CRUD + ETag"]
        RecurrenceSvc["Recurrence service<br/>RRULE expansion"]
        SchedulingSvc["Scheduling service<br/>free/busy + iTIP"]
        SyncSvc["Sync service<br/>CalDAV / sync-token"]
        NotifSvc["Notification service<br/>VALARM"]
    end

    subgraph Data["Data layer"]
        PG[(PostgreSQL<br/>events + instances)]
        Redis[(Redis<br/>free/busy + view cache)]
        ES[(Elastic<br/>full-text search)]
        S3[(Object store<br/>attachments)]
    end

    subgraph Async["Async"]
        Queue["Message queue"]
        Workers["Workers<br/>expansion · iMIP · push"]
        Cron["Scheduler<br/>nightly window refresh"]
    end

    Clients --> LB --> Auth --> RL
    RL --> EventSvc & RecurrenceSvc & SchedulingSvc & SyncSvc & NotifSvc
    EventSvc --> PG
    EventSvc --> ES
    EventSvc --> S3
    RecurrenceSvc --> PG
    SchedulingSvc --> Redis
    SchedulingSvc --> PG
    SyncSvc --> PG
    NotifSvc --> Queue
    Queue --> Workers
    Workers --> PG
    Workers --> Redis
    Cron --> Workers
```

*Clients reach the core services through the edge; PostgreSQL holds the truth, Redis holds derived views, and slow work goes through a queue.*

## Mental model

Three concepts carry the rest of the article:

- **Recurrence master vs. instance.** A recurring series is one row carrying an [RRULE](https://datatracker.ietf.org/doc/html/rfc5545#section-3.8.5.3) (e.g. `FREQ=WEEKLY;BYDAY=MO,WE,FR`) plus `DTSTART;TZID=…`. An *instance* is one occurrence of that series at a concrete moment. Instances are derived from the series rather than authored (this design caches a window of them). The exception is one the user has overridden: it lives as its own row, keyed by the master's id and the original start time. This is exactly how the Google Calendar API exposes recurring events: instances carry `recurringEventId` and `originalStartTime`, and a deleted occurrence appears as `status: "cancelled"` rather than as an `EXDATE` on the master.[^gcal-recurring]
- **Local time + named TZID, not UTC.** A "9 AM daily standup" is a *local-time* recurrence. RFC 5545 §3.3.5 lets a `DATE-TIME` carry a `TZID` parameter (in practice a name from the [IANA Time Zone Database](https://www.iana.org/time-zones)), so the UTC offset is resolved from the zone's rules for each date. Storing the start as a UTC instant silently breaks every recurring event the moment its DST rule fires.
- **Sync-token, not poll.** CalDAV (via [RFC 6578](https://datatracker.ietf.org/doc/html/rfc6578)) and the Google Calendar API (via its `syncToken` parameter) both expose opaque sync tokens so a client can ask "what changed since state *X*?" instead of refetching the whole calendar. When the server can no longer answer that question — token aged out, ACL changed, calendar reindexed — it returns `410 Gone` and the client must do a full sync.[^gcal-sync]

## Requirements

### Functional requirements

| Feature                                          | Priority | Scope        |
| ------------------------------------------------ | -------- | ------------ |
| Single events (CRUD)                             | Core     | Full         |
| Recurring events (RRULE)                         | Core     | Full         |
| Event exceptions (cancel/modify single instance) | Core     | Full         |
| Timezone handling with DST                       | Core     | Full         |
| Meeting invitations (RSVP, iTIP/iMIP)            | Core     | Full         |
| Free/busy queries                                | Core     | Full         |
| Calendar sharing and delegation                  | Core     | Full         |
| Reminders and notifications (VALARM)             | Core     | Full         |
| Multi-client sync (CalDAV)                       | Core     | Full         |
| Calendar search                                  | High     | Full         |
| Meeting room/resource booking                    | High     | Overview     |
| Video conferencing integration                   | Medium   | Brief        |
| Task management (VTODO)                          | Low      | Out of scope |

### Non-functional requirements

| Requirement                    | Target          | Rationale                                                   |
| ------------------------------ | --------------- | ----------------------------------------------------------- |
| Availability                   | 99.99%          | Calendar access is mission-critical for business operations |
| Read latency (calendar view)   | p99 < 200 ms    | Month view may expand hundreds of recurring events          |
| Write latency (event creation) | p99 < 500 ms    | Acceptable for user-initiated actions                       |
| Sync latency                   | < 5 s           | Changes should propagate across devices quickly             |
| Data consistency               | Eventual (< 5s) | Strong consistency not required for calendar data           |
| Data retention                 | 10+ years       | Historical calendar data has legal/compliance value         |

### Scale estimation

These numbers are illustrative — Google does not publish exact Calendar MAU — but they are the right order of magnitude for sizing a planet-scale design.

**Users**

- MAU: 500 M (Workspace + consumer Gmail).
- DAU: 100 M.
- Peak concurrent: ~10 M (10% of DAU).

**Events**

- Average per user: 50 active recurring + 200 single events.
- Total event records: 500 M × 250 ≈ **125 B master rows** (one per series or single event). Expanded occurrences would be many times more, which is why we store recurrence rules, not expansions.

**Traffic**

- Calendar loads: 100 M DAU × 10/day ≈ **12 K RPS**.
- Event writes: 100 M DAU × 2/day ≈ **2.3 K RPS**.
- Free/busy queries: 100 M DAU × 0.5/day ≈ **580 RPS**.
- 3× peak multiplier → ~36 K read RPS, ~7 K write RPS.

**Storage**

- Master row ≈ 2 KB (metadata, description, RRULE, attendees).
- 125 B × 2 KB ≈ 250 TB primary, ~1 PB with indexes, replicas, and history.

## Recurrence storage: RRULE-only, instances-only, or hybrid

There are three defensible strategies. This design uses the third.

### Path A — RRULE-centric (store rules, expand on read)

- Store only the recurrence rule on the master.
- Expand instances dynamically when a query asks for a date range.
- Cache expansion results in Redis for hot calendars.

**Pros**: minimal storage; series updates propagate instantly; supports infinite recurrence naturally.
**Cons**: CPU-heavy for complex RRULEs; slow over long ranges; exception handling adds query complexity.

### Path B — instance-centric (materialize all)

- Pre-expand every instance into a separate table.
- Series modifications fan out to thousands of rows.
- Range queries become a single B-tree scan.

**Pros**: O(1)-shaped range queries, simple free/busy aggregation, exception is just a row with overrides.
**Cons**: storage explosion (a daily event for 10 years = 3,650 rows), expensive series updates, no natural infinite recurrence. Best fit for enterprise scheduling backends where read latency dominates and series are rarely "infinite" — though Exchange, for one, does not do this: it stores the recurring master and its recurrence pattern, and [expands occurrences on request](https://learn.microsoft.com/en-us/exchange/client-developer/exchange-web-services/recurrence-patterns-and-ews).

### Path C — hybrid (chosen)

- Store recurrence rules on the master.
- Materialize instances for a rolling window (here 90 days back and 90 ahead).
- Expand dynamically beyond the window.
- Refresh the materialized window with a nightly background job.

**Pros**: fast queries inside the window, bounded storage per series, infinite recurrence still works, series updates only touch the window.
**Cons**: two code paths; staleness possible if the background refresher lags.

### Path comparison

| Factor              | Path A (RRULE)     | Path B (instance)     | Path C (hybrid)    |
| ------------------- | ------------------ | --------------------- | ------------------ |
| Storage             | Minimal            | High                  | Moderate           |
| Read latency        | High (expansion)   | Low                   | Low within window  |
| Write complexity    | Low                | High (batch updates)  | Moderate           |
| Infinite recurrence | Yes                | No                    | Yes                |
| Free/busy speed     | Slow               | Fast                  | Fast within window |
| Best for            | Personal calendars | Enterprise scheduling | General purpose    |

```mermaid
%% Diagram: Hybrid recurrence storage — master row + materialized window + on-demand expansion
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Master["events row<br/>RRULE + DTSTART;TZID<br/>EXDATE / RDATE"]

    subgraph Window["Materialized window (rolling 90d)"]
        I1["instance n"]
        I2["instance n+1"]
        I3["instance n+2"]
        Iex["exception<br/>recurringEventId<br/>originalStartTime"]
    end

    subgraph Future["Beyond window"]
        Lazy["expand on read<br/>RRULE.between(t1, t2)"]
    end

    Past["Older than 90 days<br/>dropped, expanded on read"]

    Master -->|nightly job<br/>materialize next 90d| Window
    Master -->|query outside window| Lazy
    Window -->|ages out| Past
    Iex -->|merged at read time| I2

    Reader(["Calendar view query"]) --> Window
    Reader --> Lazy
```

*The master holds the rule; a rolling window holds computed instances; queries outside the window expand on read.*

The hybrid model fits the workload: most reads are "this week" or "this month", and the rare "show me 2031" can absorb the cost of expansion.

The window is not free. With the estimate above (50 recurring series per user, most of them weekly), 180 days is about 1,300 instance rows per user, or some 650 billion across 500 M users, five times the master rows. Materialize only for recently active calendars and let dormant ones expand on first read.

## High-level design

### Service responsibilities

#### Event service

CRUD for event masters and exceptions:

- Create / update / delete single events.
- Create / update / delete recurring series (stores RRULE + EXDATE/RDATE).
- Create exception rows (modified or cancelled occurrences).
- Range queries: read the materialized window directly; call the recurrence service for ranges outside it.

#### Recurrence service

Expands RRULE strings into instances per [RFC 5545 §3.8.5.3](https://datatracker.ietf.org/doc/html/rfc5545#section-3.8.5.3):

- Parse the RRULE.
- Generate occurrences in the requested range, in the master's TZID.
- Apply EXDATE (exclusions) and RDATE (additions).
- Merge with exception rows from Postgres.
- Cache expansions in Redis (TTL ≈ 1 h for hot series).

#### Scheduling service

Meeting coordination:

- Aggregate free/busy across attendees and resources.
- Find available slots within a working-hours window.
- Send invitations as iTIP `REQUEST` messages ([RFC 5546 §3.2.2](https://datatracker.ietf.org/doc/html/rfc5546#section-3.2.2)).
- Process RSVPs as iTIP `REPLY` messages.
- Resource booking (rooms, equipment).

#### Sync service

Multi-client synchronisation:

- Implement CalDAV ([RFC 4791](https://datatracker.ietf.org/doc/html/rfc4791)) and the CalDAV scheduling extensions ([RFC 6638](https://datatracker.ietf.org/doc/html/rfc6638)).
- Maintain a monotonic change sequence per calendar, exposed as an opaque sync token via the WebDAV `DAV:sync-collection` report ([RFC 6578](https://datatracker.ietf.org/doc/html/rfc6578)).
- Push real-time updates over WebSocket / FCM / APNs.
- Detect and surface conflicts.

#### Notification service

Reminder and alert delivery:

- Schedule reminders from `VALARM` properties.
- Deliver via push, email, or SMS.
- Apply timezone-aware fan-out (a floating-time 9 AM event follows the user across time zones; an event with a `TZID` fires relative to its fixed instant).
- Batch and deduplicate at delivery time.

### Create a recurring event

```mermaid
%% Diagram: Create-recurring-event request flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant C as Client
    participant API as API gateway
    participant ES as Event service
    participant RS as Recurrence service
    participant DB as Postgres
    participant Q as Queue
    participant W as Workers

    C->>API: POST /events (RRULE, attendees)
    API->>ES: createEvent
    ES->>DB: INSERT events (master row)
    ES->>RS: expand the window
    RS->>DB: INSERT event_instances
    ES->>Q: publish EventCreated
    ES-->>C: 201 Created (ETag)
    Q->>W: consume
    W->>DB: write attendee copies and their instances
    W->>W: rebuild free/busy, send iMIP, push signals
```

*The organizer's write is synchronous; attendee copies, free/busy and invitations follow through the queue.*

### Query a calendar view

```mermaid
%% Diagram: Calendar-view query flow with materialized window + dynamic expansion
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant C as Client
    participant API as API gateway
    participant ES as Event service
    participant RS as Recurrence service
    participant DB as Postgres
    participant Cache as Redis (view cache)

    C->>API: GET /events?timeMin&timeMax&singleEvents=true
    API->>ES: queryRange(start, end)
    ES->>Cache: GET view:{calendar}:{range}
    alt cache hit
        Cache-->>ES: serialized instances
    else cache miss
        ES->>DB: SELECT event_instances in range
        opt range leaves the materialized window
            ES->>RS: expand the calendar's recurring masters
            RS-->>ES: instances with exceptions applied
        end
        ES->>Cache: SETEX 5 min
    end
    ES-->>C: events + nextSyncToken
```

*Inside the window a view is one indexed query; only ranges outside it pay for expansion.*

## API design

The REST surface mirrors the Google Calendar API closely so clients are familiar; the underlying mechanics map 1:1 to iCalendar primitives.

### Event resource

#### Create event

`POST /api/v1/calendars/{calendarId}/events`

```json title="POST /events request body" collapse={1-3, 29-35}
// Headers
Authorization: Bearer {access_token}
Content-Type: application/json

// Request body
{
  "summary": "Weekly Team Standup",
  "description": "Discuss blockers and priorities",
  "start": {
    "dateTime": "2026-01-19T09:00:00",
    "timeZone": "America/New_York"
  },
  "end": {
    "dateTime": "2026-01-19T09:30:00",
    "timeZone": "America/New_York"
  },
  "recurrence": ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR"],
  "attendees": [
    { "email": "alice@example.com" },
    { "email": "bob@example.com", "optional": true }
  ],
  "reminders": {
    "useDefault": false,
    "overrides": [
      { "method": "popup", "minutes": 10 },
      { "method": "email", "minutes": 60 }
    ]
  },
  "conferenceData": {
    "createRequest": { "requestId": "unique-request-id" }
  },
  // conferenceData maps onto the iCalendar CONFERENCE property
  // standardised in RFC 7986 §5.11 — useful for cross-vendor interop.
  "visibility": "default",
  "transparency": "opaque"
}
```

`201 Created` returns the canonical resource (id, ETag, server-resolved offsets, conference link, etc.). The shape is documented in the [Google Events resource reference](https://developers.google.com/workspace/calendar/api/v3/reference/events).

**Error responses**

- `400 Bad Request` — invalid RRULE syntax, missing required fields.
- `401 Unauthorized` — missing or invalid auth token.
- `403 Forbidden` — no write access to calendar.
- `409 Conflict` — a requested room is already booked for that time.
- `429 Too Many Requests` — rate limit exceeded.

**Rate limits**: 600 requests per minute per user and 10,000 per minute per project, the per-minute figures in Google's [published quotas](https://developers.google.com/workspace/calendar/api/guides/quota).

#### Query events

`GET /api/v1/calendars/{calendarId}/events`

| Parameter      | Type    | Description                                           |
| -------------- | ------- | ----------------------------------------------------- |
| `timeMin`      | ISO8601 | Lower bound (exclusive) for event end time            |
| `timeMax`      | ISO8601 | Upper bound (exclusive) for event start time          |
| `singleEvents` | boolean | If `true`, expand recurring events into instances     |
| `orderBy`      | string  | `startTime` (requires `singleEvents=true`) or `updated` |
| `maxResults`   | integer | Default 250, max 2,500                                |
| `pageToken`    | string  | Pagination cursor                                     |
| `syncToken`    | string  | Token from previous sync for incremental updates      |
| `showDeleted`  | boolean | Include cancelled events (required for sync)          |

**Why cursors, not offsets**: calendar data changes constantly, so offset pagination skips or repeats rows when the set changes between pages.

**Conditional writes**: updates and deletes send the event's `ETag` in `If-Match`. A stale value gets `412 Precondition Failed`, so one client cannot silently overwrite another.

**Sync flow**

1. Initial full sync: `GET /events?timeMin=…&timeMax=…` → returns `nextSyncToken`.
2. Incremental sync: `GET /events?syncToken={token}&showDeleted=true` → returns changed items + new `nextSyncToken`.
3. If the token is no longer valid (`410 Gone`): wipe local state and re-do the initial full sync. The Google Calendar API does not document a fixed expiration; tokens may also be invalidated by ACL changes or server-side reindexing,[^gcal-sync] so clients must always be ready to recover.

#### Modify a single instance of a recurring event

`PUT /api/v1/calendars/{calendarId}/events/{recurringEventId}/instances/{instanceId}`

This creates an **exception** that overrides one occurrence:

```json title="PUT instance override"
{
  "start": { "dateTime": "2026-01-23T10:00:00", "timeZone": "America/New_York" },
  "end":   { "dateTime": "2026-01-23T10:30:00", "timeZone": "America/New_York" }
}
```

The `instanceId` encodes the original start time (e.g. `abc123_20260123T140000Z`).

**How exceptions are stored.** The exception is a separate row linked to the master via `recurring_event_id` (a.k.a. `recurringEventId`) and pinned to the `original_start_time`. That gives three properties at once:

- the modified occurrence is queryable by its new time;
- removing the exception row restores what the series says for that slot;
- a deleted occurrence is just an exception with `status = 'cancelled'`, with no `EXDATE` written to the master.[^gcal-recurring] `EXDATE` and `RDATE` still arrive with imported iCalendar data, so expansion honours them.

### Free/busy query

`POST /api/v1/freeBusy`

```json title="freeBusy request"
{
  "timeMin": "2026-01-15T00:00:00Z",
  "timeMax": "2026-01-22T00:00:00Z",
  "items": [
    { "id": "alice@example.com" },
    { "id": "bob@example.com" },
    { "id": "conference-room-a@resource.example.com" }
  ]
}
```

Response (only the busy intervals — never event details):

```json title="freeBusy response" collapse={1-3, 23-30}
{
  "kind": "calendar#freeBusy",
  "timeMin": "2026-01-15T00:00:00Z",
  "timeMax": "2026-01-22T00:00:00Z",
  "calendars": {
    "alice@example.com": {
      "busy": [
        { "start": "2026-01-15T14:00:00Z", "end": "2026-01-15T15:00:00Z" },
        { "start": "2026-01-16T09:00:00Z", "end": "2026-01-16T10:00:00Z" }
      ]
    },
    "bob@example.com": {
      "busy": [{ "start": "2026-01-15T14:00:00Z", "end": "2026-01-15T14:30:00Z" }]
    },
    "conference-room-a@resource.example.com": {
      "busy": [{ "start": "2026-01-15T10:00:00Z", "end": "2026-01-15T11:00:00Z" }],
      "errors": []
    }
  },
  "groups": {}
}
```

**Privacy.** Free/busy never leaks event content. The `transparency` field on the underlying event controls whether the time even appears as busy: `opaque` (default) blocks the time, `transparent` does not (e.g. an all-day "working from home" marker). This mirrors the CalDAV `CALDAV:free-busy-query` REPORT ([RFC 4791 §7.10](https://datatracker.ietf.org/doc/html/rfc4791#section-7.10)) which returns `VFREEBUSY` components only.

## Data modeling

```mermaid
%% Diagram: Event data model — authoritative events, derived instances, attendees
%% Type: erDiagram
%%{init: {'htmlLabels': false}}%%
erDiagram
    CALENDARS ||--o{ EVENTS : owns
    EVENTS ||--o{ EVENTS : "exception of"
    EVENTS ||--o{ EVENT_INSTANCES : "expands to"
    EVENTS ||--o{ EVENT_ATTENDEES : invites

    CALENDARS {
        uuid id PK
        uuid owner_id FK
        string timezone
        bigint sync_token
    }

    EVENTS {
        uuid id PK
        uuid calendar_id FK
        string ical_uid
        timestamp start_datetime "local"
        string start_timezone
        string recurrence_rule "masters only"
        uuid recurring_event_id FK "exceptions only"
        timestamp original_start "exceptions only"
    }

    EVENT_INSTANCES {
        uuid series_id PK, FK
        timestamptz original_start_utc PK
        uuid event_id FK "row with the details"
        timestamptz start_utc
        timestamptz end_utc
    }

    EVENT_ATTENDEES {
        uuid event_id FK
        string email
        string response_status
    }
```

*`events` is the only source of truth. `event_instances` is derived from it and can be rebuilt at any time.*

### Event schema

PostgreSQL is the primary store for its transactions and range types. Recurrence logic lives in application code, not in the database.

```sql title="events.sql" collapse={1-16}
-- Users and calendars (simplified)
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) UNIQUE NOT NULL,
    timezone VARCHAR(50) DEFAULT 'UTC',
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE calendars (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id UUID NOT NULL REFERENCES users(id),
    name VARCHAR(255) NOT NULL,
    timezone VARCHAR(50) NOT NULL,
    sync_token BIGINT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Single events, series masters and exceptions
CREATE TABLE events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    calendar_id UUID NOT NULL REFERENCES calendars(id),
    ical_uid VARCHAR(255) NOT NULL,  -- RFC 5545 UID for iCal interop
    summary VARCHAR(500),
    description TEXT,
    location VARCHAR(500),

    -- Local time + named TZID, per RFC 5545 §3.3.5
    start_datetime TIMESTAMP NOT NULL,
    end_datetime TIMESTAMP NOT NULL,
    start_timezone VARCHAR(50) NOT NULL,
    end_timezone VARCHAR(50) NOT NULL,
    is_all_day BOOLEAN DEFAULT FALSE,

    -- Recurrence (NULL for single events)
    recurrence_rule TEXT,            -- RRULE string
    recurrence_exceptions TEXT[],    -- EXDATE
    recurrence_additions TEXT[],     -- RDATE

    -- Metadata
    status VARCHAR(20) DEFAULT 'confirmed',
    visibility VARCHAR(20) DEFAULT 'default',
    transparency VARCHAR(20) DEFAULT 'opaque',
    sequence INTEGER DEFAULT 0,      -- iCal SEQUENCE (incremented on update)

    -- Exception rows only: which occurrence of which series this replaces
    recurring_event_id UUID REFERENCES events(id) ON DELETE CASCADE,
    original_start TIMESTAMP,        -- local time in the series' TZID

    organizer_email VARCHAR(255),
    creator_email VARCHAR(255),

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ,          -- soft delete

    CHECK ((recurring_event_id IS NULL) = (original_start IS NULL)),
    UNIQUE (recurring_event_id, original_start)
);

-- Exceptions share their master's UID (RECURRENCE-ID), so uniqueness skips them
CREATE UNIQUE INDEX idx_events_uid ON events(calendar_id, ical_uid)
    WHERE recurring_event_id IS NULL;
CREATE INDEX idx_events_recurring ON events(calendar_id)
    WHERE recurrence_rule IS NOT NULL AND deleted_at IS NULL;
```

**Why local time + TZID instead of UTC**

1. **DST correctness.** A "9 AM daily standup" must stay at 9 AM local time; storing UTC silently shifts it by an hour twice a year.
2. **RRULE semantics.** `BYDAY=MO` means Monday in the event's timezone, not UTC Monday — which differs in the western Pacific.
3. **Display simplicity.** No round-trip conversion when rendering in the organizer's zone.

The cost is that local times cannot be range-scanned across zones, which is what the instances table is for: it stores computed UTC times.

### Materialized instances

```sql title="event_instances.sql"
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Derived data: every single event, plus each series' occurrences in the window
CREATE TABLE event_instances (
    calendar_id UUID NOT NULL REFERENCES calendars(id),
    series_id   UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,  -- master or single event
    event_id    UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,  -- exception, else series_id
    original_start_utc TIMESTAMPTZ NOT NULL,
    start_utc          TIMESTAMPTZ NOT NULL,
    end_utc            TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (series_id, original_start_utc)
);

-- Overlap search within one calendar
CREATE INDEX idx_instances_range
    ON event_instances USING gist (calendar_id, tstzrange(start_utc, end_utc));

-- A calendar view: ends after timeMin, starts before timeMax
SELECT i.start_utc, i.end_utc, e.summary, e.transparency
  FROM event_instances i
  JOIN events e ON e.id = i.event_id
 WHERE i.calendar_id = $1
   AND tstzrange(i.start_utc, i.end_utc) && tstzrange($2, $3)
 ORDER BY i.start_utc;
```

Cancelled exceptions produce no row, so re-materializing a series is a delete and insert in one transaction with nothing to preserve. A B-tree on `(calendar_id, start_utc)` cannot answer "overlaps this range" without also bounding how long an event may be; the GiST index on a [range type](https://www.postgresql.org/docs/current/rangetypes.html) can. All-day events have no zone of their own, so materialize them in the calendar's zone.

### Attendees and RSVPs

```sql title="event_attendees.sql" collapse={1-3, 25-30}
CREATE TABLE event_attendees (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    email VARCHAR(255) NOT NULL,
    display_name VARCHAR(255),

    -- RFC 5545 PARTSTAT
    response_status VARCHAR(20) DEFAULT 'needsAction',
    -- needsAction | declined | tentative | accepted

    is_organizer BOOLEAN DEFAULT FALSE,
    is_optional  BOOLEAN DEFAULT FALSE,
    is_resource  BOOLEAN DEFAULT FALSE,  -- conference room, equipment

    response_comment TEXT,
    responded_at     TIMESTAMPTZ,

    UNIQUE(event_id, email)
);

-- UNIQUE(event_id, email) already indexes lookups by event
```

### Where an invitation lives

Bob's free/busy must include meetings Alice organized. Looking them up by attendee email would scatter every availability query across all shards. Instead, follow Google's model: [inviting someone puts a copy of the event on their calendar](https://developers.google.com/workspace/calendar/api/concepts/sharing), and the [organizer's calendar holds the main copy](https://developers.google.com/workspace/calendar/api/concepts/events-calendars).

- Copies share the `ical_uid`. The organizer's row is authoritative for time, title and guest list; each copy owns its reminders, transparency and the attendee's own response.
- Views and free/busy stay on one shard per calendar.
- An organizer's edit fans out to every copy through the queue, so copies lag briefly. `SEQUENCE` lets a worker drop an older revision that arrives late.
- For all-hands audiences, copying is wasteful. Let attendee calendars reference one shared series and cache its expansion.
- Guests outside the system get the same change as iMIP email.

### Database selection matrix

| Data type            | Store                 | Why                                               |
| -------------------- | --------------------- | ------------------------------------------------- |
| Events and instances | PostgreSQL            | ACID, range queries, rich type system             |
| Free/busy cache      | Redis sorted sets     | Sub-ms latency, TTL, range queries                |
| Full-text search     | Elasticsearch         | Event content + attendee search                   |
| Attachments          | Object storage (S3)   | Large files, CDN delivery                         |
| Notification queue   | Redis Streams / Kafka | High throughput, at-least-once delivery           |
| Sync tokens          | PostgreSQL            | Transactional consistency with the events table   |

### Sharding

**Shard key**: `calendar_id`.

- Co-locates all events for a calendar — most queries filter by calendar.
- Calendar view queries hit a single shard.
- Cross-calendar queries (free/busy for ten people) fan out to at most ten shards, in parallel, and are an order of magnitude rarer than per-calendar reads.

Hash-based sharding with 256 logical shards distributed across physical nodes; consistent hashing for rebalancing.

## Low-level design

### Recurrence expansion

Expansion is well specified; the cost is in the edge cases (DST, invalid dates, `BYDAY` combined with `BYMONTHDAY`). The master's rule, its `EXDATE` / `RDATE` values and the exception rows combine like this:

```mermaid
%% Diagram: RRULE expansion pipeline — master + EXDATE + RDATE + exception override → rendered series
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Master["events row<br/>DTSTART 2026-01-19 09:00 (TZID America/New_York)<br/>RRULE FREQ=WEEKLY;BYDAY=MO,WE,FR"]
    Exdate["EXDATE<br/>2026-01-21"]
    Rdate["RDATE<br/>2026-01-20"]
    Exception["exception row<br/>originalStart 2026-01-23<br/>start moved to 10:00"]

    Raw["raw RRULE expansion<br/>Mon 1/19, Wed 1/21, Fri 1/23"]
    Minus["after EXDATE<br/>Mon 1/19, Fri 1/23"]
    Plus["after RDATE<br/>Mon 1/19, Tue 1/20, Fri 1/23"]
    Final["rendered series<br/>Mon 1/19 09:00<br/>Tue 1/20 09:00<br/>Fri 1/23 10:00 (overridden)"]

    Master --> Raw
    Raw --> Minus
    Exdate --> Minus
    Minus --> Plus
    Rdate --> Plus
    Plus --> Final
    Exception --> Final
```

*The rule generates occurrences, EXDATE removes, RDATE adds, and exception rows replace by original start time.*

```typescript title="expand-recurrence.ts" collapse={1-10, 45-60}
import { RRule, RRuleSet } from "rrule"

// rrule.js is easiest to use with "floating" dates: the local wall clock is held in
// the Date's UTC fields, expanded there, then resolved in the event's TZID.
interface RecurrenceExpansionRequest {
  rruleString: string  // e.g. "FREQ=WEEKLY;BYDAY=MO,WE,FR"
  dtstart: Date        // series start, floating local time
  timezone: string     // IANA TZID
  rangeStart: Date     // query range start (UTC)
  rangeEnd: Date       // query range end (UTC)
  exdates?: Date[]     // floating local time
  rdates?: Date[]      // floating local time
}

function expandRecurrence(req: RecurrenceExpansionRequest): Date[] {
  const rule = new RRule({ ...RRule.parseString(req.rruleString), dtstart: req.dtstart })
  const set = new RRuleSet()
  set.rrule(rule)

  for (const exdate of req.exdates ?? []) set.exdate(exdate)
  for (const rdate of req.rdates ?? []) set.rdate(rdate)

  // Pad by a day because floating time and UTC differ by the zone offset.
  const day = 24 * 60 * 60 * 1000
  const floating = set.between(new Date(+req.rangeStart - day), new Date(+req.rangeEnd + day), true)

  // CRITICAL: resolve each occurrence separately so the offset follows DST.
  return floating
    .map((d) => resolveLocalDateTime({
      year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
      hour: d.getUTCHours(), minute: d.getUTCMinutes(),
    }, req.timezone).toJSDate())   // see resolve-local-datetime.ts below
    .filter((d) => d >= req.rangeStart && d <= req.rangeEnd)
}

const instances = expandRecurrence({
  rruleString: "FREQ=WEEKLY;BYDAY=MO,WE,FR",
  dtstart: new Date(Date.UTC(2026, 0, 19, 9, 0)), // Monday 09:00 local
  timezone: "America/New_York",
  rangeStart: new Date("2026-01-01T00:00:00Z"),
  rangeEnd: new Date("2026-03-31T23:59:59Z"),
  exdates: [new Date(Date.UTC(2026, 0, 21, 9, 0))],
})
// → 14:00Z on Jan 19, 23, 26, 28, 30, ...; 13:00Z from Mar 9, once EDT applies
```

#### DST edge cases

> [!IMPORTANT]
> RFC 5545 as published contradicts itself here: its recurrence-rule section says occurrences at nonexistent local times MUST be ignored. The verified [erratum 4271](https://www.rfc-editor.org/errata/eid4271) replaces that: they are handled like any other `DATE-TIME` ([§3.3.5](https://datatracker.ietf.org/doc/html/rfc5545#section-3.3.5)). Test your library, because skipping and shifting give different calendars.

**Spring forward (the missing hour, e.g. 02:30 on the second Sunday in March in `America/New_York`)**

A local time that falls in the gap is interpreted using the UTC offset in effect *immediately before* the gap. So `TZID=America/New_York:20260308T023000` is interpreted at -05:00 (EST), which is `07:30 UTC` — the same UTC instant as `03:30` -04:00 (EDT). The visible local time the user sees post-transition is 03:30, not 02:30.

```typescript title="resolve-local-datetime.ts" collapse={1-5}
import { DateTime } from "luxon"

interface LocalComponents {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

// Resolve a TZID-bearing local time to a UTC instant per RFC 5545 §3.3.5.
// Construct from local components, NOT from a JS Date (which is already a
// UTC instant and therefore never ambiguous).
function resolveLocalDateTime(local: LocalComponents, timezone: string): DateTime {
  // - Spring-forward gap (e.g. America/New_York 2026-03-08T02:30): Luxon moves
  //   the wall clock into the post-transition offset (-04:00 EDT), giving the
  //   instant the spec prescribes via the pre-gap offset (07:30 UTC).
  // - Fall-back overlap (e.g. America/New_York 2026-11-01T01:30): which instant
  //   Luxon picks by default can depend on the zone's offset at the time the
  //   code runs, so select the earlier (-04:00 EDT) one explicitly.
  const dt = DateTime.fromObject(local, { zone: timezone })
  return dt.getPossibleOffsets().reduce((a, b) => (a.toMillis() <= b.toMillis() ? a : b))
}
```

**Fall back (the duplicated hour, e.g. 01:30 occurs twice in November)**

RFC 5545 §3.3.5 prescribes that an ambiguous local time refers to the **first** occurrence — the pre-transition one (DST, -04:00 in `America/New_York`).

**Operational consequence.** Carry both the local time and the `TZID` through the system, and resolve offsets from the IANA database. Libraries are only as right as the `tzdata` they ship with, and governments change rules at short notice. Recent examples from the [tzdata release notes](https://data.iana.org/time-zones/tzdb/NEWS): 2026e moved Manitoba to permanent UTC-5 about a month before the change took effect, and 2026f cancelled Cuba's 1 November fall-back five days ahead of it. Materialized instances hold UTC times computed under the old rules, so a `tzdata` upgrade must also re-materialize every affected zone.

### Editing a series

The three choices a client offers map to three different writes.

| Scope              | Write                                                                                     |
| ------------------ | ----------------------------------------------------------------------------------------- |
| This event         | Upsert an exception row keyed by (`recurring_event_id`, `original_start`)                 |
| All events         | Update the master, bump `SEQUENCE`, re-materialize the series                             |
| This and following | End the old rule with `UNTIL` before the split; create a new series starting at the split |

- Changing a series' time or rule orphans exceptions keyed to the old `original_start`. Decide whether to drop or re-key them, and say so in the UI.
- A rule cannot carry both `COUNT` and `UNTIL`, so splitting a counted series replaces `COUNT` with `UNTIL` on the old half and gives the new half the remaining count. With a `TZID` start, `UNTIL` [must be written in UTC](https://datatracker.ietf.org/doc/html/rfc5545#section-3.3.10).
- Do not implement a series edit as many single-instance exceptions. Google's [recurring events guide](https://developers.google.com/workspace/calendar/api/guides/recurringevents) warns API clients that this clutters the calendar, slows access and floods users with change notifications.

### Free/busy aggregation

Free/busy aggregation is the hot path of meeting scheduling. The latency target — under 100 ms for 10 attendees over a week — rules out per-request expansion of every attendee's calendar. Pre-computed busy intervals in Redis sorted sets, scored by start time, give the right shape: range scans are O(log N + M).

```typescript title="freebusy.ts" collapse={1-10}
import { Redis } from "ioredis"

interface BusyInterval {
  start: number // unix seconds
  end: number
  eventId?: string // only for the calendar owner
}

// ZSET freebusy:{calendarId}, score = start, member = JSON of the interval
const MAX_BUSY_SECONDS = 24 * 60 * 60 // longer blocks are split
const BUILT = "built" // sentinel: tells "nothing booked" apart from "not cached"

// Always rebuilt from all of the calendar's instances in the window, so
// cancelled and moved events disappear without any bookkeeping
async function rebuildFreeBusy(redis: Redis, calendarId: string, instances: EventInstance[]): Promise<void> {
  const key = `freebusy:${calendarId}`
  const tx = redis.multi().del(key).zadd(key, -1, BUILT) // no real time scores below 0

  for (const instance of instances) {
    if (instance.transparency !== "opaque") continue
    const end = instance.endUtc.getTime() / 1000
    for (let start = instance.startUtc.getTime() / 1000; start < end; start += MAX_BUSY_SECONDS) {
      const interval: BusyInterval = { start, end: Math.min(end, start + MAX_BUSY_SECONDS), eventId: instance.eventId }
      tx.zadd(key, start, JSON.stringify(interval))
    }
  }

  await tx.expire(key, 7 * 24 * 60 * 60).exec()
}

async function queryFreeBusy(
  redis: Redis,
  calendarId: string,
  rangeStart: Date,
  rangeEnd: Date,
  loadWindow: () => Promise<EventInstance[]>,
): Promise<BusyInterval[]> {
  const key = `freebusy:${calendarId}`
  // A missing key must never read as "free all week"
  if (!(await redis.exists(key))) await rebuildFreeBusy(redis, calendarId, await loadWindow())

  const start = rangeStart.getTime() / 1000
  const end = rangeEnd.getTime() / 1000

  // Look back far enough to catch intervals that began before the range
  const members = await redis.zrangebyscore(key, start - MAX_BUSY_SECONDS, `(${end}`)
  return members.map((m) => JSON.parse(m) as BusyInterval).filter((i) => i.end > start)
}
```

Run rebuilds for one calendar in order (partition the queue by `calendar_id`), or an older snapshot can overwrite a newer one. The cache covers only the materialized window; a query outside it goes to the recurrence service.

#### Finding available slots

Union every attendee's busy intervals, sort by start, fold overlaps, and emit the gaps that are long enough. For three calendars over a working day:

```mermaid
%% Diagram: Free/busy intersection — union attendees' busy intervals, find gaps >= meeting duration
%% Type: gantt
%%{init: {'htmlLabels': false}}%%
gantt
    dateFormat HH:mm
    axisFormat %H:%M
    title Free/Busy intersection across a 09:00-17:00 working window

    section Alice (busy)
    Standup           :a1, 09:00, 30m
    1:1               :a2, 11:00, 60m
    Lunch             :a3, 12:30, 60m

    section Bob (busy)
    Design review     :b1, 10:00, 90m
    Lunch             :b2, 12:30, 30m

    section Room A (busy)
    Workshop          :r1, 14:00, 120m

    section Union (busy after merge)
    Block 1           :crit, m1, 09:00, 30m
    Block 2           :crit, m2, 10:00, 120m
    Block 3           :crit, m3, 12:30, 60m
    Block 4           :crit, m4, 14:00, 120m

    section Open slots (>= 30 min)
    Slot 1            :done, s1, 09:30, 30m
    Slot 2            :done, s2, 12:00, 30m
    Slot 3            :done, s3, 13:30, 30m
    Slot 4            :done, s4, 16:00, 60m
```

*Three calendars merge into four busy blocks, leaving four open slots of at least 30 minutes between 09:00 and 17:00.*

```typescript title="find-slots.ts"
import { DateTime } from "luxon"

interface TimeSlot { start: Date; end: Date }
interface WorkingHours { start: number; end: number; zone: string } // e.g. 9, 17

// One busy block per night, from the end of a working day to the start of the next.
// Stepping in the organizer's zone keeps 09:00 at 09:00 across DST.
function offHours(rangeStart: Date, rangeEnd: Date, hours: WorkingHours): BusyInterval[] {
  const blocks: BusyInterval[] = []
  const last = DateTime.fromJSDate(rangeEnd, { zone: hours.zone })
  let day = DateTime.fromJSDate(rangeStart, { zone: hours.zone }).startOf("day").minus({ days: 1 })

  for (; day <= last; day = day.plus({ days: 1 })) {
    blocks.push({
      start: day.set({ hour: hours.end }).toSeconds(),
      end: day.plus({ days: 1 }).set({ hour: hours.start }).toSeconds(),
    })
  }
  return blocks
}

function findAvailableSlots(
  busyByAttendee: Map<string, BusyInterval[]>,
  rangeStart: Date,
  rangeEnd: Date,
  durationMinutes: number,
  workingHours?: WorkingHours,
): TimeSlot[] {
  const all: BusyInterval[] = []
  for (const intervals of busyByAttendee.values()) all.push(...intervals)
  // Off-hours count as busy
  if (workingHours) all.push(...offHours(rangeStart, rangeEnd, workingHours))

  all.sort((a, b) => a.start - b.start)

  // Merge overlapping intervals
  const merged: BusyInterval[] = []
  for (const iv of all) {
    const last = merged[merged.length - 1]
    if (!last || last.end < iv.start) merged.push({ ...iv })
    else last.end = Math.max(last.end, iv.end)
  }

  const durationSec = durationMinutes * 60
  const free: TimeSlot[] = []
  let cursor = rangeStart.getTime() / 1000
  const endSec = rangeEnd.getTime() / 1000

  for (const busy of merged) {
    const gapEnd = Math.min(busy.start, endSec)
    if (gapEnd - cursor >= durationSec) {
      free.push({ start: new Date(cursor * 1000), end: new Date(gapEnd * 1000) })
    }
    cursor = Math.max(cursor, busy.end)
  }

  if (endSec - cursor >= durationSec) {
    free.push({ start: new Date(cursor * 1000), end: rangeEnd })
  }

  return free
}
```

**Complexity**: `O(N log N)` for the sort and `O(N)` for the merge, where `N` is the total number of busy intervals. Weekends, holidays and per-attendee working hours are more busy intervals fed into the same merge.

### Room booking

Free/busy is a cache, so two organizers can both see a room as free. The database has to make the final call, which an [exclusion constraint](https://www.postgresql.org/docs/current/rangetypes.html#RANGETYPES-CONSTRAINT) does:

```sql title="room_bookings.sql"
CREATE TABLE room_bookings (
    room_calendar_id UUID NOT NULL REFERENCES calendars(id),
    series_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    slot TSTZRANGE NOT NULL,
    -- No two bookings of one room may overlap
    EXCLUDE USING gist (room_calendar_id WITH =, slot WITH &&)
);
```

A losing insert fails with an exclusion violation, which the API turns into `409 Conflict` or a declined response from the room. Back-to-back meetings are fine because ranges exclude their end. The rows live on the room's shard, and a recurring booking is only checked as far as the materialized window: when the window advances, a clash declines that one occurrence.

### Sync token implementation

CalDAV's incremental sync is built on the WebDAV `DAV:sync-collection` REPORT ([RFC 6578 §3](https://datatracker.ietf.org/doc/html/rfc6578#section-3)): the client sends its last sync-token, the server returns the changed members plus a fresh token. The semantics of the token are deliberately opaque — the server is free to use a monotonic integer, an LSN, or any other state identifier the implementation can resolve back to a change set.

```sql title="calendar_changes.sql" collapse={1-5}
CREATE TABLE calendar_changes (
    id BIGSERIAL PRIMARY KEY,
    calendar_id UUID NOT NULL REFERENCES calendars(id),
    event_id UUID NOT NULL,
    change_type VARCHAR(10) NOT NULL,   -- 'created' | 'updated' | 'deleted'
    changed_at TIMESTAMPTZ DEFAULT NOW(),
    sync_token BIGINT NOT NULL          -- matches calendars.sync_token at change time
);

CREATE INDEX idx_changes_sync ON calendar_changes(calendar_id, sync_token);

CREATE OR REPLACE FUNCTION record_event_change()
RETURNS TRIGGER AS $$
DECLARE
  next_token BIGINT;
BEGIN
  -- The row lock serialises writers per calendar, so tokens commit in order
  UPDATE calendars SET sync_token = sync_token + 1
   WHERE id = NEW.calendar_id
   RETURNING sync_token INTO next_token;

  INSERT INTO calendar_changes (calendar_id, event_id, change_type, sync_token)
  VALUES (NEW.calendar_id, NEW.id,
          CASE WHEN TG_OP = 'INSERT' THEN 'created'
               WHEN NEW.deleted_at IS NOT NULL THEN 'deleted'  -- soft delete
               ELSE 'updated' END,
          next_token);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER events_change_log
AFTER INSERT OR UPDATE ON events
FOR EACH ROW EXECUTE FUNCTION record_event_change();
```

**Sync flow**

1. **Initial sync**: client gets all events + current `syncToken` (e.g. `15`).
2. **Incremental sync**: client sends `syncToken=15`; the server returns the current state of every event logged with `sync_token > 15`, plus the new token (e.g. `23`).
3. **Token invalidation** (`410 Gone`): the change-log entry has been compacted, the calendar ACL changed, or the server simply chose to invalidate. Client wipes its local state and does step 1 again. Google's documentation does not promise a fixed token lifetime — clients must always handle `410`.[^gcal-sync]

For server-to-server consumers (a CalDAV-style integration, a downstream automation), the Google Calendar API also exposes a **watch + webhook** model: a `POST .../events/watch` registers a notification channel with an HTTPS callback URL; when a change occurs, Google sends a signal-only `POST` carrying `X-Goog-Resource-State` and `X-Goog-Resource-URI` headers but **no event body**, and the consumer is expected to immediately call `events.list?syncToken=…` to fetch the actual delta.[^gcal-watch] Channels expire (default 1 week) and must be renewed; reliability is best-effort, so a low-frequency periodic full sync remains the safety net.

### Reminder scheduling

Each materialized instance yields one delayed job per reminder, firing at `start_utc` minus the offset. Do not hunt down queued jobs when an event changes: at fire time the worker checks that the instance still exists at that start time and drops the job if not. Meetings cluster on the hour and half hour, so size workers for those bursts, not the daily average.

### Notification fan-out

A single change must reach open browser tabs, backgrounded mobile apps, third-party watch channels and external mailboxes without any of them polling. Commit, publish to a durable change topic, and let a fan-out worker match attendees against a registry of live channels.

```mermaid
%% Diagram: Push fan-out — single change drives WebSocket, FCM/APNs, iMIP, and webhook watch channels
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Change["event.updated<br/>(write commits, sync_token bumped)"]
    Topic["change topic<br/>Kafka / SQS"]
    Fan["fan-out worker<br/>resolves attendees + subscriptions"]
    Reg["device + channel registry<br/>(WebSockets, push tokens, watch channels)"]

    subgraph Channels["Delivery channels"]
        WS["WebSocket<br/>active web tabs"]
        FCM["FCM push<br/>Android"]
        APNs["APNs push<br/>iOS / macOS"]
        Email["iMIP email<br/>REQUEST / CANCEL / REPLY"]
        Watch["Watch channels (Google-style)<br/>HTTPS POST to webhook"]
    end

    Reconcile["client GETs /events?syncToken=...<br/>applies delta, ACKs"]

    Change --> Topic --> Fan
    Reg --> Fan
    Fan --> WS
    Fan --> FCM
    Fan --> APNs
    Fan --> Email
    Fan --> Watch
    WS --> Reconcile
    FCM --> Reconcile
    APNs --> Reconcile
    Watch --> Reconcile
```

*One committed change becomes a signal on each channel; clients then pull the delta with their sync token.*

Two design choices fall out of this shape:

- **Signal, don't ship payloads.** The push carries enough metadata for the client to ask "what changed?" but never the event body. That keeps payloads tiny, sidesteps end-to-end encryption concerns on third-party push infrastructure, and keeps the source of truth on the server (one sync-token-driven path, not two divergent representations).
- **Idempotent reconcile, at-least-once delivery.** WebSockets reconnect, FCM/APNs retry, watch channels duplicate. The reconciliation path is a `GET /events?syncToken=…` whose result is purely a function of the server-side change log, so duplicate signals collapse to a single no-op fetch.

### Invitation workflow (iTIP / iMIP)

When the organiser invites attendees, the system emits an iTIP `REQUEST` ([RFC 5546 §3.2.2](https://datatracker.ietf.org/doc/html/rfc5546#section-3.2.2)) wrapped in an iMIP-formatted email ([RFC 6047](https://datatracker.ietf.org/doc/html/rfc6047)).

```mermaid
%% Diagram: iTIP / iMIP invitation and RSVP flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant O as Organizer
    participant CS as Calendar service
    participant Q as Message queue
    participant Mail as Email worker
    participant A as Attendee MUA

    O->>CS: create event with attendees
    CS->>CS: persist VEVENT (status=confirmed)
    CS->>CS: persist attendees (PARTSTAT=NEEDS-ACTION)
    CS->>Q: enqueue iTIP REQUEST per attendee

    loop per attendee
        Q->>Mail: process job
        Mail->>Mail: build iMIP message - text/calendar method=REQUEST
        Mail->>A: send invitation email
    end

    A->>CS: RSVP - PARTSTAT=ACCEPTED
    CS->>CS: update attendee row (SEQUENCE unchanged)
    CS->>Q: enqueue iTIP REPLY to organizer
    Q->>Mail: deliver REPLY
    Mail->>O: email with response
```

*The organizer's event is stored once; each attendee gets a REQUEST, and their answer returns as a REPLY.*

The iMIP wire format is a multipart MIME message with a `text/calendar; method=REQUEST` part:

```text title="invite.eml"
Content-Type: multipart/alternative; boundary="boundary"

--boundary
Content-Type: text/plain

You've been invited to: Weekly Team Standup
When: Monday, January 19, 2026 9:00 AM - 9:30 AM (EST)

--boundary
Content-Type: text/calendar; method=REQUEST

BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//example.com//Calendar//EN
METHOD:REQUEST
BEGIN:VTIMEZONE
TZID:America/New_York
BEGIN:DAYLIGHT
DTSTART:20070311T020000
RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=2SU
TZOFFSETFROM:-0500
TZOFFSETTO:-0400
TZNAME:EDT
END:DAYLIGHT
BEGIN:STANDARD
DTSTART:20071104T020000
RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=1SU
TZOFFSETFROM:-0400
TZOFFSETTO:-0500
TZNAME:EST
END:STANDARD
END:VTIMEZONE
BEGIN:VEVENT
UID:abc123xyz@calendar.example.com
DTSTAMP:20260112T150000Z
DTSTART;TZID=America/New_York:20260119T090000
DTEND;TZID=America/New_York:20260119T093000
RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR
SUMMARY:Weekly Team Standup
ORGANIZER:mailto:organizer@example.com
ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:attendee@example.com
END:VEVENT
END:VCALENDAR

--boundary--
```

A native CalDAV client takes a different path — the CalDAV scheduling extensions ([RFC 6638](https://datatracker.ietf.org/doc/html/rfc6638)) deliver `REQUEST` and `REPLY` server-side via inboxes/outboxes on each user's calendar home, avoiding the email round-trip entirely.

## Frontend considerations

### Calendar view performance

A month view with recurring events can show hundreds of instances. The win is virtualization plus range-buffered loading.

```typescript title="useCalendarEvents.ts" collapse={1-10, 35-45}
interface CalendarViewState {
  visibleRange: { start: Date; end: Date }
  loadedRanges: Array<{ start: Date; end: Date }>
  events: Map<string, CalendarEvent>
}

function useCalendarEvents(calendarId: string) {
  const [state, setState] = useState<CalendarViewState>({
    visibleRange: getCurrentWeek(),
    loadedRanges: [],
    events: new Map(),
  })

  useEffect(() => {
    const rangeToLoad = expandRange(state.visibleRange, { days: 7 })  // ±1 week buffer

    if (!isRangeCovered(rangeToLoad, state.loadedRanges)) {
      fetchEvents(calendarId, rangeToLoad).then((newEvents) => {
        setState((prev) => ({
          ...prev,
          loadedRanges: mergeRanges([...prev.loadedRanges, rangeToLoad]),
          events: new Map([...prev.events, ...newEvents.map((e) => [e.id, e])]),
        }))
      })
    }
  }, [state.visibleRange, calendarId])

  return state.events
}
```

Plus the usual list of cheap wins:

- Pass `singleEvents=true` so the server returns pre-expanded instances.
- Cache by date range — events inside a past range almost never change.
- Use `ETag` / `If-None-Match` for conditional refetches.
- Virtualize day cells in month view (render only visible weeks).

### Real-time updates

WebSocket for active browser tabs, push (FCM/APNs) for backgrounded clients. Both only signal that something changed; the client pulls the delta with its sync token, the same path it uses after being offline.

```typescript title="useCalendarSync.ts"
const useCalendarSync = (calendarId: string, syncToken: { current: string }) => {
  const queryClient = useQueryClient()

  useEffect(() => {
    const key = ["events", calendarId]
    const pull = async () => {
      const changes = await fetchChanges(calendarId, syncToken.current) // GET /events?syncToken=…
      if (changes.status === 410) return queryClient.resetQueries({ queryKey: key }) // full resync
      queryClient.setQueryData(key, (old: CalendarEvent[] = []) => applyChanges(old, changes.items))
      syncToken.current = changes.nextSyncToken
    }

    const ws = new WebSocket(`wss://api.calendar.com/sync/${calendarId}`)
    ws.onopen = pull // catch up on anything missed while disconnected
    ws.onmessage = pull

    return () => ws.close()
  }, [calendarId, queryClient])
}
```

### Timezone display

User expectations:

- Event times shown in the user's local timezone by default.
- Optional view in the event's original timezone.
- All-day events span the full day in any timezone — no conversion.

```typescript title="format-event-time.ts"
import { DateTime } from "luxon"

function formatEventTime(event: CalendarEvent, userTimezone: string): string {
  if (event.isAllDay) {
    return DateTime.fromISO(event.start.date).toLocaleString(DateTime.DATE_MED)
  }

  const start = DateTime.fromISO(event.start.dateTime, { zone: event.start.timeZone })
  const userStart = start.setZone(userTimezone)

  if (event.start.timeZone !== userTimezone) {
    return `${userStart.toLocaleString(DateTime.TIME_SIMPLE)} (${userStart.toFormat("ZZZZ")})`
  }

  return userStart.toLocaleString(DateTime.TIME_SIMPLE)
}
```

### Drag-and-drop rescheduling

Optimistic update with rollback for single events; for recurring events, *always* prompt for scope before issuing the mutation — "this event only", "this and following", or "all events".

```typescript title="handle-event-drop.ts" collapse={1-5, 30-40}
async function handleEventDrop(eventId: string, newStart: Date, newEnd: Date) {
  const previous = queryClient.getQueryData(["event", eventId])

  queryClient.setQueryData(["event", eventId], (old: CalendarEvent) => ({
    ...old,
    start: { dateTime: newStart.toISOString(), timeZone: old.start.timeZone },
    end:   { dateTime: newEnd.toISOString(),   timeZone: old.end.timeZone },
  }))

  try {
    await updateEvent(eventId, { start: newStart, end: newEnd })
  } catch (error) {
    queryClient.setQueryData(["event", eventId], previous)
    toast.error("Failed to reschedule event")
  }
}

function handleRecurringEventDrop(eventId: string, instanceDate: Date, newTime: Date) {
  showDialog({
    title: "Edit recurring event",
    options: [
      { label: "This event only",         action: () => updateInstance(eventId, instanceDate, newTime) },
      { label: "This and future events",  action: () => splitSeries(eventId, instanceDate, newTime) },
      { label: "All events",              action: () => updateSeries(eventId, newTime) },
    ],
  })
}
```

## Infrastructure design

### AWS reference architecture

```mermaid
%% Diagram: AWS reference architecture for the calendar system
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge["Edge"]
        R53["Route 53"]
        CF["CloudFront CDN"]
    end

    subgraph Compute["Compute (VPC)"]
        ALB["ALB"]
        subgraph ECS["ECS / Fargate"]
            API["API service"]
            Sync["Sync service"]
            Workers["Workers<br/>(Fargate Spot)"]
        end
    end

    subgraph Data["Data layer (private subnets)"]
        RDS[(RDS PostgreSQL<br/>Multi-AZ)]
        RDSRead[(Read replicas)]
        Redis[(ElastiCache<br/>Redis cluster)]
        OS[(OpenSearch)]
        S3[(S3<br/>attachments)]
    end

    subgraph Async["Async"]
        SQS["SQS / MSK"]
        EB["EventBridge<br/>(cron)"]
        Lambda["Lambda<br/>push notifications"]
    end

    R53 --> CF --> ALB
    ALB --> API
    ALB --> Sync
    API --> RDS
    API --> RDSRead
    API --> Redis
    API --> OS
    API --> S3
    API --> SQS
    Workers --> SQS
    Workers --> RDS
    Workers --> Redis
    EB --> Lambda
    Lambda --> SQS
```

*API and sync services on Fargate behind an ALB, PostgreSQL with read replicas, Redis, OpenSearch and S3; workers consume from SQS or MSK.*

These are illustrative starting shapes; the 250 TB estimate above needs the sharded layout, not a single instance.

| Component          | AWS service       | Sizing                                    |
| ------------------ | ----------------- | ----------------------------------------- |
| API service        | ECS Fargate       | 2–50 tasks, 1 vCPU / 2 GB each            |
| Background workers | ECS Fargate Spot  | 5–20 tasks, Spot for cost                 |
| Primary database   | RDS PostgreSQL    | `db.r6g.xlarge`, Multi-AZ, 1 TB gp3       |
| Read replicas      | RDS read replicas | 2 replicas across AZs                     |
| Cache              | ElastiCache Redis | `cache.r6g.large`, 3-node cluster         |
| Search             | OpenSearch        | `m6g.large.search`, 3-node                |
| Message queue      | Amazon SQS / MSK  | SQS for simplicity, MSK for ordering      |
| Object storage     | S3 + CloudFront   | Intelligent-Tiering, CDN for attachments  |
| Notifications      | Lambda + SNS      | Push via FCM / APNs                       |

## Failure modes worth designing for

- **Sync-token invalidation storm.** A wide ACL change or a calendar reindex invalidates every active client at once. The recovery (full sync) is N× more expensive than incremental sync; protect the API tier with per-client backoff and cap concurrent full syncs per backend.
- **Huge meetings.** An all-hands series with 200,000 attendees would mean 200,000 copies rewritten on every edit. Switch to one shared series above a size threshold and cache its expansion.
- **Time-bomb RRULE.** A user can create `RRULE:FREQ=SECONDLY` (technically valid). Reject server-side if the resulting expansion in any window exceeds a hard cap (e.g. 10,000 instances).
- **Stale tzdata.** A government changes its clock rules; until tzdata is upgraded, services restarted and affected instances re-materialized, events show at the wrong time. Automate all three and assert the expected version at startup.
- **Lost updates.** Two clients edit the same event offline; on reconnect the later write would silently win. The `If-Match` check turns that into a `412`, which the client shows as a conflict.
- **Materializer falls behind.** The far edge of the window goes empty and reminders stop being scheduled. Alert on how far ahead each calendar is materialized, not just on job failures.

## Limitations

- **Collaborative editing.** Conflicts are detected and surfaced, not merged. Field-level merging or CRDTs would be a much larger commitment.
- **Federated free/busy.** Availability across organisations needs something like iSchedule (an [IETF draft](https://datatracker.ietf.org/doc/draft-desruisseaux-ischedule/) that expired without becoming an RFC) and more privacy controls.
- **Far-future room conflicts.** Recurring bookings are only checked as far as the window.
- **Smart scheduling.** Ranking slots from attendee habits is a separate ML problem on top of this data model.

## Terminology

- **RRULE** — recurrence rule, e.g. `FREQ=WEEKLY;BYDAY=MO`.
- **EXDATE / RDATE** — excluded and added dates on a recurring series.
- **RECURRENCE-ID** — identifies which occurrence of a series an exception modifies.
- **iTIP** — iCalendar Transport-Independent Interoperability Protocol: scheduling methods such as `REQUEST`, `REPLY`, `CANCEL`.
- **iMIP** — iTIP over email.
- **CalDAV** — calendar access on top of WebDAV.
- **TZID** — IANA timezone name, e.g. `America/New_York`.

## References

- [RFC 5545 — iCalendar core object specification](https://datatracker.ietf.org/doc/html/rfc5545)
- [RFC 5545 erratum 4271 — recurrence times in a DST gap](https://www.rfc-editor.org/errata/eid4271)
- [RFC 5546 — iTIP](https://datatracker.ietf.org/doc/html/rfc5546)
- [RFC 6047 — iMIP](https://datatracker.ietf.org/doc/html/rfc6047)
- [RFC 4791 — CalDAV](https://datatracker.ietf.org/doc/html/rfc4791)
- [RFC 6638 — Scheduling extensions to CalDAV](https://datatracker.ietf.org/doc/html/rfc6638)
- [RFC 6578 — WebDAV collection synchronization](https://datatracker.ietf.org/doc/html/rfc6578)
- [RFC 7809 — CalDAV time zones by reference](https://datatracker.ietf.org/doc/html/rfc7809)
- [RFC 7986 — New properties for iCalendar (NAME, COLOR, IMAGE, REFRESH-INTERVAL, SOURCE, CONFERENCE)](https://datatracker.ietf.org/doc/html/rfc7986)
- [IANA Time Zone Database](https://www.iana.org/time-zones)
- [Google Calendar API — Synchronize resources efficiently](https://developers.google.com/workspace/calendar/api/guides/sync)
- [Google Calendar API — Push notifications (watch channels)](https://developers.google.com/workspace/calendar/api/guides/push)
- [Google Calendar API — Recurring events](https://developers.google.com/workspace/calendar/api/guides/recurringevents)
- [Google Calendar API — Events resource reference](https://developers.google.com/workspace/calendar/api/v3/reference/events)
- [Google Calendar API — Calendars and events](https://developers.google.com/workspace/calendar/api/concepts/events-calendars) and [Calendar sharing](https://developers.google.com/workspace/calendar/api/concepts/sharing)
- [Google Calendar API — Quotas](https://developers.google.com/workspace/calendar/api/guides/quota)
- [PostgreSQL — Range types](https://www.postgresql.org/docs/current/rangetypes.html)
- [rrule.js](https://github.com/jakubroztocil/rrule)

[^gcal-recurring]: Google Calendar API — [Recurring events](https://developers.google.com/workspace/calendar/api/guides/recurringevents). Cancelled occurrences are represented as instance rows with `status: "cancelled"` carrying `id`, `recurringEventId`, and `originalStartTime`, not as `EXDATE` entries on the master.
[^gcal-sync]: Google Calendar API — [Synchronize resources efficiently](https://developers.google.com/workspace/calendar/api/guides/sync). Sync tokens may be invalidated for several reasons including age and ACL changes; the API does not document a fixed lifetime, so clients must always be ready to handle `410 Gone` and re-do a full sync.
[^gcal-watch]: Google Calendar API — [Push notifications](https://developers.google.com/workspace/calendar/api/guides/push) and the [`Events: watch`](https://developers.google.com/workspace/calendar/api/v3/reference/events/watch) reference. Webhook deliveries carry `X-Goog-Resource-State` / `X-Goog-Resource-URI` but no event body; channels expire (default 1 week) and must be renewed.
