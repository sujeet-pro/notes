---
title: Design an Issue Tracker (Jira/Linear)
description: "System design for an issue tracker like Jira or Linear, covering fractional indexing (LexoRank) for drag-and-drop ordering, project-specific workflow definitions, per-column cursor pagination, and WebSocket-based real-time board sync."
date: 2026-10-14
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", architecture, databases]
---
# Design an Issue Tracker (Jira/Linear)

An issue tracker looks like CRUD with a kanban board on top. The interesting parts are that every project defines its own columns, users drag cards into an order that must survive, and several people edit the same board at once. This note designs one: per-column pagination, fractional-index ordering, workflow rules, concurrent edits, real-time sync, permissions, search, notifications and attachments.

## Mental model

Issue tracking systems solve three interconnected problems: **flexible workflows** (each project defines its own statuses and transitions), **efficient ordering** (issues maintain user-defined positions without expensive reindexing), and **concurrent editing** (multiple users can update the same issue simultaneously).

**Core architectural decisions:**

| Decision            | Choice                                                | Rationale                                                  |
| ------------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| Ordering algorithm  | Fractional indexing (LexoRank)                        | O(1) insertions without row updates                        |
| API style           | GraphQL with REST fallback                            | Flexible field selection for varied board views            |
| Pagination          | Per-column cursor-based                               | Ensures all columns load incrementally                     |
| Concurrency         | Optimistic locking with version field                 | Conflicts are rare; detect them rather than prevent them   |
| Real-time sync      | WebSocket event stream; LWW only for offline replay   | Sub-300ms propagation, simple conflict model               |
| Rich-text fields    | CRDT (Yjs / Automerge) only on description / comments | Conflict-free concurrent editing where it actually matters |
| Workflow storage    | Polymorphic per-project                               | Projects own their status definitions                      |
| Authorization       | RBAC at project + ABAC overlay for issue visibility   | Mirrors Jira's project-role + issue-security split         |
| Search              | Postgres FTS for small tenants, OpenSearch at scale   | Same query API; switch backend per tenant size             |
| Attachments         | S3-class object store + presigned multipart           | Keep large blobs out of Postgres                           |
| Notifications       | Event bus + per-channel queues + per-user digest      | Independent retry / backpressure per channel               |

**Key trade-offs accepted:**

- Denormalized board state in Redis for fast reads, with async consistency
- LexoRank strings grow unbounded, requiring periodic rebalancing
- Offline replay with last-write-wins may overwrite a concurrent edit (acceptable for most fields)

**What this design optimizes:**

- Drag-and-drop reordering updates exactly one row
- Board loads show issues across all columns immediately
- Workflow changes don't require schema migrations

## Requirements

### Functional Requirements

| Requirement                   | Priority | Notes                                        |
| ----------------------------- | -------- | -------------------------------------------- |
| Create/edit/delete issues     | Core     | Title, description, assignee, type, priority |
| Project-specific workflows    | Core     | Custom statuses and transitions per project  |
| Kanban board view             | Core     | Drag-drop between columns and within columns |
| Issue ordering within columns | Core     | Persist user-defined order                   |
| Real-time updates             | Core     | See changes from other users immediately     |
| Search and filter             | Core     | Full-text search, JQL-style queries          |
| Comments and activity         | Extended | Threaded comments, activity timeline         |
| Attachments                   | Extended | File upload and preview                      |
| Sprints/iterations            | Extended | Time-boxed groupings                         |
| Custom fields                 | Extended | Project-specific metadata                    |

### Non-Functional Requirements

| Requirement                | Target          | Rationale                          |
| -------------------------- | --------------- | ---------------------------------- |
| Availability               | 99.9% (3 nines) | User-facing, productivity critical |
| Board load time            | p99 < 500ms     | Must feel instant                  |
| Issue update latency       | p99 < 200ms     | Drag-drop must be responsive       |
| Real-time propagation      | p99 < 300ms     | Collaborative editing feel         |
| Search latency             | p99 < 100ms     | Autocomplete responsiveness        |
| Concurrent users per board | 100             | Team collaboration scenario        |

### Scale Estimation

**Users:**

- Total users: 10M (Jira-scale)
- Daily Active Users (DAU): 2M (20%)
- Peak concurrent users: 500K

**Projects and Issues:**

- Projects: 1M
- Issues per project (active): 1,000 avg, 100,000 max
- Total issues: 1B
- Issues per board view: 200-500 typical

**Traffic:**

- Board loads: 2M DAU × 10 loads/day = 20M/day = ~230 RPS
- Issue updates: 2M DAU × 20 updates/day = 40M/day = ~460 RPS
- Peak multiplier: 3x → 700 RPS board loads, 1,400 RPS updates

**Storage:**

- Issue size: 5KB avg (metadata + description)
- Total issue storage: 1B × 5KB = 5TB
- Attachments: 50TB (separate object storage)
- Activity log: 20TB (append-only)

## Design Paths

### Path A: Server-Authoritative with REST API

**Best when:**

- Team familiar with REST patterns
- Simpler infrastructure requirements
- Offline support not critical
- Moderate real-time requirements

**Architecture:**

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant API as REST API
    participant DB as PostgreSQL
    participant WS as WebSocket fan-out

    C->>API: PATCH /issues/123 (move to column)
    API->>DB: UPDATE issues SET status_id, rank, version
    DB-->>API: 1 row, new version
    API-->>C: 200 OK
    API->>WS: Publish board event
    WS-->>C: boardChanged subscription frame
```

*REST API request flow for issue moves: client patches the API, the API persists the change in Postgres and fans the event out through a WebSocket layer.*

**Trade-offs:**

- ✅ Simple mental model
- ✅ Standard tooling and caching
- ✅ Easy to debug
- ❌ Over-fetching/under-fetching without careful design
- ❌ Multiple round trips for complex operations
- ❌ Real-time requires separate WebSocket layer

**Real-world example:** Jira exposes a REST API for issue and board operations and uses LexoRank for ordering ([Jira Software Cloud REST API](https://developer.atlassian.com/cloud/jira/software/rest/intro/), [Atlassian KB: LexoRank](https://support.atlassian.com/jira/kb/troubleshooting-lexorank-system-issues/)).

### Path B: Local-First with Sync Engine

**Best when:**

- Offline support is critical
- Sub-100ms UI responsiveness required
- Team can invest in sync infrastructure
- Users on unreliable networks

**Architecture:**

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Client["Client"]
        UI["UI (React)"]
        POOL["Object pool\nMobX observable"]
        IDB["IndexedDB\n(persisted models +\ntransaction queue)"]
        SYNC["Sync client\n(WebSocket + delta replay)"]
    end

    subgraph Server["Server"]
        SYNC_SVC["Sync service\nlastSyncId allocator"]
        DELTA["/sync/delta endpoint\n(catch-up)"]
        DB[(PostgreSQL)]
    end

    UI <--> POOL
    POOL <--> IDB
    POOL --> SYNC
    SYNC <-->|"transactions + delta packets"| SYNC_SVC
    SYNC -->|"resume from lastSyncId"| DELTA
    SYNC_SVC <--> DB
    DELTA <--> DB
```

*Local-first sync architecture: UI talks to a local IndexedDB-backed object graph; a sync client streams deltas to the server.*

**Trade-offs:**

- ✅ Instant UI response (local-first)
- ✅ Full offline support
- ✅ Minimal network traffic (deltas only)
- ❌ Complex sync logic
- ❌ Conflict resolution complexity
- ❌ Larger client-side footprint

**Real-world example:** Linear bootstraps a workspace into IndexedDB and a MobX-managed in-memory object graph, then keeps it in sync over a WebSocket transaction stream — letting the UI read and write locally with no network in the hot path ([Scaling the Linear Sync Engine](https://linear.app/now/scaling-the-linear-sync-engine)). Each server-acknowledged write bumps a workspace-wide `lastSyncId`; clients use it as a cursor to ask for missed deltas after a reconnect. The reverse-engineering notes show that counter is shared across all workspaces rather than kept per workspace, and that conflicting updates resolve as last-write-wins ([reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)). Rich-text fields are the usual exception, where a CRDT is the better fit.

### Path C: GraphQL with Optimistic Updates

**Best when:**

- Varied client needs (web, mobile, integrations)
- Complex data relationships
- Need flexibility without over-fetching
- Subscriptions for real-time

**Architecture:** typed mutations for writes, a `boardChanged` subscription for fan-out (both shown under [API design](#api-design)).

```graphql
mutation MoveIssue($input: MoveIssueInput!) {
  moveIssue(input: $input) {
    issue {
      id
      status {
        id
        name
      }
      rank
      updatedAt
    }
  }
}
```

**Trade-offs:**

- ✅ Flexible queries for different views
- ✅ Built-in subscriptions for real-time
- ✅ Single endpoint simplifies client
- ❌ Caching more complex
- ❌ Rate limiting harder
- ❌ Learning curve for teams

**Real-world example:** Linear's public API is GraphQL, and Linear says it is the same API it uses internally to build its applications ([Linear GraphQL API](https://linear.app/developers/graphql)). GitHub also exposes its issue and project surface via GraphQL ([GitHub GraphQL API](https://docs.github.com/en/graphql)).

### Path Comparison

| Factor                    | REST     | Local-First | GraphQL  |
| ------------------------- | -------- | ----------- | -------- |
| Implementation complexity | Low      | High        | Medium   |
| UI responsiveness         | Medium   | Excellent   | Good     |
| Offline support           | Limited  | Native      | Limited  |
| Client flexibility        | Low      | Low         | High     |
| Real-time complexity      | Separate | Built-in    | Built-in |
| Caching                   | Simple   | Complex     | Medium   |

### The path this note takes

The rest follows **Path C (GraphQL with REST fallback)** because:

1. Flexible field selection suits varied board configurations
2. Subscriptions provide native real-time support
3. REST endpoints can coexist for webhooks and simple integrations
4. It matches what modern trackers expose: Linear's public API is GraphQL, and GitHub Issues and Projects ship a GraphQL surface alongside REST

The local-first ideas from Path B come back in [the sync engine section](#sync-engine-and-offline-reconciliation), for products that need offline editing.

## High-Level Design

### Component Overview

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENTS["Clients\nBoard / Issue / Search / Sync"]
    GRAPHQL["GraphQL"]
    REST["REST"]
    WS_GW["WS"]
    ISSUE_SVC["Issue"]
    PROJECT_SVC["Project"]
    WORKFLOW_SVC["Workflow"]
    BOARD_SVC["Board"]
    SEARCH_SVC["Search"]
    ACTIVITY_SVC["Activity"]
    S3[("Object storage")]
    POSTGRES[(PG)]
    REDIS["Redis"]
    ES[(ES)]
    KAFKA["Kafka"]

    CLIENTS --> GRAPHQL
    CLIENTS --> REST
    CLIENTS <--> WS_GW
    GRAPHQL --> ISSUE_SVC
    GRAPHQL --> PROJECT_SVC
    GRAPHQL --> WORKFLOW_SVC
    GRAPHQL --> BOARD_SVC
    GRAPHQL --> SEARCH_SVC
    REST --> ISSUE_SVC
    REST --> PROJECT_SVC
    WS_GW --> REDIS
    ISSUE_SVC --> POSTGRES
    ISSUE_SVC --> REDIS
    ISSUE_SVC --> S3
    PROJECT_SVC --> POSTGRES
    WORKFLOW_SVC --> POSTGRES
    BOARD_SVC --> REDIS
    SEARCH_SVC --> ES
    ACTIVITY_SVC --> KAFKA
    ISSUE_SVC --> KAFKA
    KAFKA --> ACTIVITY_SVC
    KAFKA --> SEARCH_SVC
```

*Service decomposition: GraphQL/REST/WebSocket fronting Issue, Project, Workflow, Board, Search, and Activity services on Postgres, Redis, Elasticsearch, and Kafka.*

### Issue Service

Handles core issue CRUD operations and ordering.

**Responsibilities:**

- Create, read, update, delete issues
- Rank calculation for ordering
- Status transitions with workflow validation
- Optimistic locking for concurrent updates

**Key design decisions:**

| Decision    | Choice                  | Rationale                                  |
| ----------- | ----------------------- | ------------------------------------------ |
| Primary key | UUID                    | Distributed ID generation, no coordination |
| Ordering    | LexoRank string         | O(1) reordering without cascading updates  |
| Versioning  | Monotonic version field | Optimistic locking for concurrent edits    |

### Project Service

Manages project configuration including workflows.

**Responsibilities:**

- Project CRUD
- Workflow definition per project
- Status and transition management
- Board configuration (columns, filters)

**Design decision:** Each project owns its workflow definition. Statuses are project-scoped, not global. This allows teams to customize without affecting others.

### Board Service

Optimizes board view queries by maintaining denormalized state.

**Responsibilities:**

- Cache board state in Redis
- Compute issue counts per column
- Handle board-level operations (collapse column, set WIP limits)

**Why a separate service:** board queries join issues, statuses and users. Serving them from a denormalised Redis copy keeps the common load off Postgres.

### Workflow Service

Enforces workflow rules and transitions.

**Responsibilities:**

- Validate status transitions
- Execute transition side effects (webhooks, automations)
- Maintain workflow history

**Transition validation flow:**

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant I as Issue Service
    participant W as Workflow Service
    participant DB as Database

    C->>I: Move issue to status "Done"
    I->>W: Allowed: "In Progress" -> "Done"?
    W->>DB: Load workflow transitions
    DB-->>W: Transition exists, no conditions
    W-->>I: Allowed
    I->>DB: UPDATE issue SET status_id = 'done'
    I-->>C: Success
```

*Workflow transition validation: Issue Service asks Workflow Service whether the proposed status change is allowed before persisting the update.*

## API Design

### GraphQL Schema (Core Types)

```graphql
type Issue {
  id: ID!
  key: String! # e.g., "PROJ-123"
  title: String!
  description: String
  status: Status!
  assignee: User
  reporter: User!
  priority: Priority!
  issueType: IssueType!
  rank: String! # LexoRank for ordering
  version: Int! # Optimistic locking
  project: Project!
  comments(first: Int, after: String): CommentConnection!
  activity(first: Int, after: String): ActivityConnection!
  createdAt: DateTime!
  updatedAt: DateTime!
}

type Status {
  id: ID!
  name: String!
  category: StatusCategory! # TODO, IN_PROGRESS, DONE
  color: String!
  position: Int! # Column order
}

type Project {
  id: ID!
  key: String!
  name: String!
  workflow: Workflow!
  statuses: [Status!]!
  issueTypes: [IssueType!]!
}

type Workflow {
  id: ID!
  name: String!
  statuses: [Status!]!
  transitions: [Transition!]!
}

type Transition {
  id: ID!
  name: String!
  fromStatus: Status
  toStatus: Status!
  conditions: [TransitionCondition!]
}

enum StatusCategory {
  TODO
  IN_PROGRESS
  DONE
}

enum Priority {
  LOWEST
  LOW
  MEDIUM
  HIGH
  HIGHEST
}
```

### Board Query with Per-Column Pagination

The key challenge: fetch issues across multiple columns where each column can have different numbers of issues.

**Naive approach (problematic):**

```graphql
# BAD: Fetches all issues, client groups by status
query {
  issues(projectId: "proj-1", first: 100) {
    nodes {
      id
      status {
        id
      }
    }
  }
}
# Problem: If 90 issues are in "To Do", other columns appear empty
```

**Per-column pagination approach:**

```graphql
type BoardColumn {
  status: Status!
  issues(first: Int!, after: String): IssueConnection!
  totalCount: Int!
}

type Board {
  id: ID!
  project: Project!
  columns: [BoardColumn!]!
}

query GetBoard($projectId: ID!, $issuesPerColumn: Int!) {
  board(projectId: $projectId) {
    columns {
      status {
        id
        name
        color
      }
      totalCount
      issues(first: $issuesPerColumn) {
        nodes {
          id
          key
          title
          assignee {
            id
            name
            avatar
          }
          priority
          rank
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}
```

**Response structure:**

```json
{
  "data": {
    "board": {
      "columns": [
        {
          "status": { "id": "status-1", "name": "To Do", "color": "#808080" },
          "totalCount": 45,
          "issues": {
            "nodes": [
              /* first 20 issues */
            ],
            "pageInfo": { "hasNextPage": true, "endCursor": "cursor-abc" }
          }
        },
        {
          "status": { "id": "status-2", "name": "In Progress", "color": "#0052cc" },
          "totalCount": 12,
          "issues": {
            "nodes": [
              /* first 12 issues - no more pages */
            ],
            "pageInfo": { "hasNextPage": false, "endCursor": "cursor-xyz" }
          }
        },
        {
          "status": { "id": "status-3", "name": "Done", "color": "#36b37e" },
          "totalCount": 89,
          "issues": {
            "nodes": [
              /* first 20 issues */
            ],
            "pageInfo": { "hasNextPage": true, "endCursor": "cursor-def" }
          }
        }
      ]
    }
  }
}
```

**Load more for specific column:**

```graphql
query LoadMoreIssues($statusId: ID!, $after: String!) {
  column(statusId: $statusId) {
    issues(first: 20, after: $after) {
      nodes {
        id
        key
        title
        rank
      }
      pageInfo {
        hasNextPage
        endCursor
      }
    }
  }
}
```

#### Resolving it without N+1

A naive resolver runs one query per column. A lateral join fetches the first page of every column in one round trip, each served from the `(project_id, status_id, rank)` index:

```sql
SELECT s.id AS status_id, i.*
FROM statuses s
CROSS JOIN LATERAL (
    SELECT id, issue_number, title, assignee_id, priority, rank
    FROM issues
    WHERE project_id = s.project_id AND status_id = s.id AND deleted_at IS NULL
    ORDER BY rank
    LIMIT 20
) i
WHERE s.project_id = $1
ORDER BY s.position, i.rank;
```

The cursor is the last `rank` seen, and the next page is `rank > $cursor ORDER BY rank LIMIT 20`. Ranks are unique within a column, so the keyset is stable under inserts. A rebalance rewrites the ranks, so clients must drop their cursors and refetch the column when it happens.

### Issue Mutations

**Move Issue (status change + reorder):**

```graphql
input MoveIssueInput {
  issueId: ID!
  toStatusId: ID!
  rankAfterId: ID # Issue to position after (null = top)
  rankBeforeId: ID # Issue to position before (null = bottom)
  version: Int! # For optimistic locking
}

type MoveIssuePayload {
  issue: Issue
  error: MoveIssueError
}

type MoveIssueError {
  code: MoveIssueErrorCode!
  message: String!
}

enum MoveIssueErrorCode {
  ISSUE_NOT_FOUND
  INVALID_TRANSITION
  VERSION_CONFLICT
  PERMISSION_DENIED
}

mutation MoveIssue($input: MoveIssueInput!) {
  moveIssue(input: $input) {
    issue {
      id
      status {
        id
        name
      }
      rank
      version
      updatedAt
    }
    error {
      code
      message
    }
  }
}
```

**Update Issue:**

```graphql
input UpdateIssueInput {
  issueId: ID!
  title: String
  description: String
  assigneeId: ID
  priority: Priority
  version: Int!
}

mutation UpdateIssue($input: UpdateIssueInput!) {
  updateIssue(input: $input) {
    issue {
      id
      title
      description
      assignee {
        id
        name
      }
      priority
      version
      updatedAt
    }
    error {
      code
      message
    }
  }
}
```

### Real-time Subscriptions

```graphql
type BoardEvent {
  issue: Issue!
  action: BoardAction!
  previousStatusId: ID # For status changes
  previousRank: String # For reorders
}

enum BoardAction {
  CREATED
  UPDATED
  MOVED
  DELETED
}

subscription OnBoardChange($projectId: ID!) {
  boardChanged(projectId: $projectId) {
    issue {
      id
      key
      title
      status {
        id
      }
      rank
      assignee {
        id
        name
      }
      version
    }
    action
    previousStatusId
  }
}
```

### REST API Fallback

For webhooks and simple integrations:

**Move Issue:**

```http
PATCH /api/v1/issues/{issueId}/move
Content-Type: application/json
If-Match: "version-5"

{
  "statusId": "status-3",
  "rankAfterId": "issue-456",
  "rankBeforeId": null
}
```

**Response:**

```http
HTTP/1.1 200 OK
ETag: "version-6"

{
  "id": "issue-123",
  "key": "PROJ-123",
  "status": { "id": "status-3", "name": "Done" },
  "rank": "0|i002bc",
  "version": 6,
  "updatedAt": "2024-02-03T10:00:00Z"
}
```

**Error Responses:**

| Code | Error                 | When                                      |
| ---- | --------------------- | ----------------------------------------- |
| 400  | `INVALID_TRANSITION`  | Workflow doesn't allow this status change |
| 404  | `NOT_FOUND`           | Issue or target status doesn't exist      |
| 409  | `VERSION_CONFLICT`    | Version mismatch with no `If-Match` sent  |
| 412  | `PRECONDITION_FAILED` | `If-Match` ETag mismatch                  |

## Data Modeling

### Core Schema (PostgreSQL)

```sql
-- Projects with embedded workflow reference
CREATE TABLE projects (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    key VARCHAR(10) UNIQUE NOT NULL,      -- e.g., "PROJ"
    name VARCHAR(255) NOT NULL,
    description TEXT,
    owner_id UUID NOT NULL REFERENCES users(id),
    next_issue_number INT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Statuses are project-scoped
CREATE TABLE statuses (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    category VARCHAR(20) NOT NULL,        -- 'todo', 'in_progress', 'done'
    color VARCHAR(7) DEFAULT '#808080',
    position INT NOT NULL,                -- Column order
    is_initial BOOLEAN DEFAULT FALSE,     -- Default for new issues
    UNIQUE (project_id, name)
);

CREATE INDEX idx_statuses_project ON statuses(project_id, position);

-- Workflow transitions define allowed status changes
CREATE TABLE workflow_transitions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    from_status_id UUID REFERENCES statuses(id) ON DELETE CASCADE,  -- NULL = any
    to_status_id UUID NOT NULL REFERENCES statuses(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    opsbar_sequence INT DEFAULT 10,       -- UI ordering
    UNIQUE NULLS NOT DISTINCT (project_id, from_status_id, to_status_id) -- PostgreSQL 15+
);

-- Issue types (Epic, Story, Task, Bug)
CREATE TABLE issue_types (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(50) NOT NULL,
    icon VARCHAR(50),
    color VARCHAR(7),
    UNIQUE (project_id, name)
);

-- Issues with LexoRank ordering
CREATE TABLE issues (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id),
    issue_type_id UUID NOT NULL REFERENCES issue_types(id),
    status_id UUID NOT NULL REFERENCES statuses(id),

    -- Issue key: project key + per-project number, taken from
    -- UPDATE projects SET next_issue_number = next_issue_number + 1 ... RETURNING
    issue_number INT NOT NULL,

    title VARCHAR(500) NOT NULL,
    description TEXT,

    assignee_id UUID REFERENCES users(id),
    reporter_id UUID NOT NULL REFERENCES users(id),

    priority VARCHAR(20) DEFAULT 'medium',

    -- LexoRank for ordering within status
    -- Format: "0|hzzzzz" (bucket | alphanumeric)
    -- Byte-order collation, so the database sorts the same way the app compares
    rank VARCHAR(255) COLLATE "C" NOT NULL,

    -- Optimistic locking
    version INT DEFAULT 1,
    -- Bumped by any change to the search document, comments included
    doc_version BIGINT NOT NULL DEFAULT 1,

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    deleted_at TIMESTAMPTZ,               -- soft delete

    UNIQUE (project_id, issue_number)
);

-- Primary query: issues by status, ordered by rank.
-- Unique, so two concurrent inserts can never end up with the same position
CREATE UNIQUE INDEX idx_issues_board ON issues(project_id, status_id, rank)
    WHERE deleted_at IS NULL;

-- Secondary: issues by assignee
CREATE INDEX idx_issues_assignee ON issues(assignee_id, updated_at DESC);

-- Issue key lookup uses the index behind UNIQUE (project_id, issue_number)

-- Comments
CREATE TABLE comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    issue_id UUID NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
    author_id UUID NOT NULL REFERENCES users(id),
    body TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_comments_issue ON comments(issue_id, created_at);

-- Activity log (append-only)
CREATE TABLE activity_log (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- No cascade: issues are soft-deleted so their history survives
    issue_id UUID NOT NULL REFERENCES issues(id),
    user_id UUID NOT NULL REFERENCES users(id),
    action_type VARCHAR(50) NOT NULL,     -- 'status_change', 'assignment', etc.
    old_value JSONB,
    new_value JSONB,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_activity_issue ON activity_log(issue_id, created_at DESC);
```

### Database Selection Rationale

| Data Type        | Store              | Rationale                              |
| ---------------- | ------------------ | -------------------------------------- |
| Issues, Projects | PostgreSQL         | ACID, complex queries, JOIN capability |
| Board cache      | Redis              | Sub-ms reads, TTL for staleness        |
| Search index     | Elasticsearch      | Full-text search, faceted filtering    |
| Activity log     | PostgreSQL → Kafka | Append-only, stream processing         |
| Attachments      | S3                 | Cost-effective blob storage            |

### Denormalized Board Cache (Redis)

**Why cache:** Board queries join issues, statuses, and users. Caching avoids expensive JOINs on every load.

**Structure:**

```redis
# Board metadata
HSET board:{project_id}:meta
    columns_json "[{\"status_id\":\"s1\",\"name\":\"To Do\"}...]"
    total_issues 156
    last_updated 1706886400000

# Per-column issue list, ordered by rank. Scores are doubles and can't hold a rank
# string, so use score 0 and sort lexicographically ("!" sorts below every rank character)
ZADD board:{project_id}:column:{status_id} 0 "{rank}!{issue_id}"
ZRANGE board:{project_id}:column:{status_id} - + BYLEX LIMIT 0 20

# Issue card data (hash - denormalized for fast read)
HSET issue:{issue_id}:card
    key "PROJ-123"
    title "Implement login"
    status_id "status-2"
    assignee_id "user-456"
    assignee_name "Alice"
    priority "high"
    rank "0|i000ab"
    version 5
```

**Cache invalidation strategy:**

- Write-through: update the cache immediately after the DB write
- TTL: 5 minutes as a safety net
- Pub/Sub: tell every WebSocket gateway that the board changed

Moving a card means `ZREM` of the old `{rank}!{id}` member and `ZADD` of the new one, together in one `MULTI`.

## Low-Level Design: LexoRank Ordering

### Why LexoRank?

Traditional integer-based ordering has a fundamental problem:

```text
Before: [A:1, B:2, C:3, D:4]
Insert X between B and C:
After:  [A:1, B:2, X:3, C:4, D:5]  ← Must update C, D
```

With N items and frequent reorders, this is O(N) updates per operation.

**Fractional indexing solution:** Use lexicographically sortable strings where you can always find a value between any two existing values, so an insert only writes the moved row's rank — siblings are untouched. Figma uses the same idea, with arbitrary-precision base-95 fractions stored as strings, for ordering children inside a frame ([Figma — Realtime Editing of Ordered Sequences](https://www.figma.com/blog/realtime-editing-of-ordered-sequences/)).

```text
Before: [A:"aaa", B:"bbb", C:"ccc"]
Insert X between B and C:
After:  [A:"aaa", B:"bbb", X:"bbc", C:"ccc"]  ← Only X updated
```

### LexoRank Format

Jira's LexoRank stores `bucket|value`, where the bucket is `0`, `1` or `2`. This sketch treats the value as a base-36 string ([Atlassian KB: LexoRank](https://support.atlassian.com/jira/kb/troubleshooting-lexorank-system-issues/)):

```text
0|hzzzzz
│ └─ Alphanumeric value (base-36, "0"–"9" + "a"–"z")
└── Bucket (0, 1, or 2)
```

> [!NOTE]
> Ranks in the KB's sample output end in `:` (for example `0|11t9b4:`), which this sketch leaves out. The same output shows Jira's integrity check finding duplicate ranks, the failure that the unique index in this design rules out.

**Bucket rotation:** The three buckets exist to support background rebalancing without taking writes offline. The balancer copies issues from the current bucket to the next one in the round-robin (`0 → 1 → 2 → 0`); new inserts can keep ranking against the source bucket while in-flight rows fan out to the destination ([LexoRankBalanceOperation API](https://docs.atlassian.com/jira-software/10.4.0/com/atlassian/greenhopper/service/lexorank/balance/LexoRankBalanceOperation.html)).

### Rank Calculation Algorithm

```typescript collapse={1-15}
// Simplified LexoRank implementation
const LEXORANK_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz"
const BASE = LEXORANK_CHARS.length // 36

interface LexoRank {
  bucket: number
  value: string
}

function parseLexoRank(rank: string): LexoRank {
  const [bucket, value] = rank.split("|")
  return { bucket: parseInt(bucket), value }
}

function formatLexoRank(rank: LexoRank): string {
  return `${rank.bucket}|${rank.value}`
}

// Values are base-36 fractions ("i" is one half). Returns a value strictly between a and b.
// a = "" is the start of the range, b = null is the end. Values never end in "0".
function getMidpoint(a: string, b: string | null): string {
  // Equal neighbours leave no gap. The unique index prevents them
  if (b !== null && a >= b) throw new Error(`No rank between "${a}" and "${b}"`)

  let prefix = ""
  let upper = b
  for (let i = 0; ; i++) {
    const lo = i < a.length ? LEXORANK_CHARS.indexOf(a[i]) : 0
    const hi = upper === null ? BASE : LEXORANK_CHARS.indexOf(upper[i] ?? "0")
    if (hi - lo > 1) return prefix + LEXORANK_CHARS[Math.floor((lo + hi) / 2)]

    // No room at this digit: keep the lower one and look one place further
    prefix += LEXORANK_CHARS[lo]
    if (hi !== lo) upper = null // prefix is now below b
  }
}

function calculateNewRank(before: string | null, after: string | null): string {
  // Stay in the neighbours' bucket, which changes after a rebalance
  const neighbour = before ?? after
  const bucket = neighbour ? parseLexoRank(neighbour).bucket : 0

  const lower = before ? parseLexoRank(before).value : ""
  const upper = after ? parseLexoRank(after).value : null

  return formatLexoRank({ bucket, value: getMidpoint(lower, upper) })
}
```

### Rebalancing Strategy

LexoRank strings grow whenever you keep inserting between two adjacent values:

```text
Keep inserting directly after "i" (output of getMidpoint above):
After 1:  "m"
After 3:  "j"
After 4:  "ii"
After 8:  "i1"
...
After 50: "i0000000009"   (11 characters)
```

With base-36 digits each extra character absorbs about five such inserts (log2 36 ≈ 5.2), so reaching 128 characters takes several hundred inserts into the same gap.

**Jira's rebalancing thresholds (8.9.0+, per Atlassian KB)** ([source](https://support.atlassian.com/jira/kb/troubleshooting-lexorank-system-issues/)):

| Max rank length      | Action                                                                                                  |
| :------------------- | :------------------------------------------------------------------------------------------------------ |
| 128–159 characters   | Rebalance is scheduled to run within 12 hours.                                                          |
| 160–253 characters   | Rebalance starts immediately.                                                                           |
| ≥ 254 characters     | Rebalance starts immediately; ranking still works, but any operation whose target rank would itself exceed 254 characters fails until normalisation completes. |

> [!CAUTION]
> Behaviour differed in older versions: from 7.2.8 to 8.8.x issues could still be ranked during a rebalance up to 254 characters, and before 7.2.8 a rank over 200 characters started an immediate rebalance and disabled ranking. Older "blog wisdom" still cites the 200 figure, so check the Atlassian KB before turning thresholds into a runbook.

**Rebalancing algorithm:**

```typescript collapse={1-5}
async function rebalanceColumn(projectId: string, statusId: string): Promise<void> {
  await db.transaction(async (tx) => {
    // 1. Exclusive lock on the column. moveIssue takes the shared form, so moves
    //    into this column wait until we commit. Released automatically.
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [statusId])

    // 2. Read inside the same transaction, so no write can slip in between
    const { rows: issues } = await tx.query(
      `
      SELECT id, rank
      FROM issues
      WHERE project_id = $1 AND status_id = $2 AND deleted_at IS NULL
      ORDER BY rank
      FOR UPDATE
    `,
      [projectId, statusId],
    )

    // 3. Evenly spaced ranks in the next bucket, so no new rank collides with an old one
    const newBucket = (parseInt(issues[0]?.rank?.split("|")[0] || "0") + 1) % 3
    const step = Math.floor(BASE ** 6 / (issues.length + 1))

    for (const [index, issue] of issues.entries()) {
      const value = (step * (index + 1)).toString(36).padStart(6, "0").replace(/0+$/, "")
      // version is not bumped: a rebalance must not make users' edits conflict
      await tx.query("UPDATE issues SET rank = $1 WHERE id = $2", [`${newBucket}|${value}`, issue.id])
    }
  })

  // 4. Clients hold stale ranks and cursors now: drop the cache and tell them to reload
  await invalidateBoardCache(projectId)
  await publishColumnReload(projectId, statusId)
}
```

This rewrites the whole column in one transaction, which is fine for thousands of cards. At Jira-sized columns you would move rows in batches, which is where keeping the old and new buckets side by side earns its keep.

## Low-Level Design: Concurrent Edit Handling

### Optimistic Locking Flow

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C1 as Client 1
    participant C2 as Client 2
    participant API as API Server
    participant DB as Database

    Note over C1,C2: Both load issue (version=5)

    C1->>API: Update title (version=5)
    API->>DB: UPDATE ... WHERE version=5
    DB-->>API: 1 row affected
    API-->>C1: Success (version=6)

    C2->>API: Update assignee (version=5)
    API->>DB: UPDATE ... WHERE version=5
    DB-->>API: 0 rows affected
    API-->>C2: VERSION_CONFLICT

    Note over C2: Client refetches, retries
    C2->>API: GET issue
    API-->>C2: Issue (version=6)
    C2->>API: Update assignee (version=6)
    API->>DB: UPDATE ... WHERE version=6
    DB-->>API: 1 row affected
    API-->>C2: Success (version=7)
```

*Optimistic locking with version field: two clients load version 5; the first write succeeds, the second collides on a version-conditional UPDATE and must refetch.*

### Implementation

```typescript collapse={1-20}
interface UpdateIssueInput {
  issueId: string
  title?: string
  description?: string
  assigneeId?: string
  priority?: string
  version: number
}

interface UpdateResult {
  success: boolean
  issue?: Issue
  error?: { code: string; message: string }
}

async function updateIssue(input: UpdateIssueInput): Promise<UpdateResult> {
  const { issueId, version, ...fields } = input

  // Column names are interpolated into SQL, so allow-list them
  const allowed = ["title", "description", "assigneeId", "priority"]
  const updates = Object.fromEntries(Object.entries(fields).filter(([k]) => allowed.includes(k)))

  // Build dynamic UPDATE query
  const setClause = Object.entries(updates)
    .filter(([_, v]) => v !== undefined)
    .map(([k, _], i) => `${toSnakeCase(k)} = $${i + 3}`)
    .join(", ")

  const values = Object.values(updates).filter((v) => v !== undefined)

  const result = await db.query(
    `
    UPDATE issues
    SET ${setClause}, version = version + 1, doc_version = doc_version + 1, updated_at = NOW()
    WHERE id = $1 AND version = $2
    RETURNING *
  `,
    [issueId, version, ...values],
  )

  if (result.rowCount === 0) {
    // Check if issue exists
    const exists = await db.query("SELECT version FROM issues WHERE id = $1", [issueId])

    if (exists.rowCount === 0) {
      return {
        success: false,
        error: { code: "NOT_FOUND", message: "Issue not found" },
      }
    }

    const currentVersion = exists.rows[0].version
    return {
      success: false,
      error: {
        code: "VERSION_CONFLICT",
        message: `Version mismatch. Expected ${version}, current is ${currentVersion}`,
      },
    }
  }

  // Broadcast change
  await publishBoardEvent(result.rows[0].project_id, {
    action: "UPDATED",
    issue: result.rows[0],
  })

  return { success: true, issue: result.rows[0] }
}
```

### Conflict Resolution Strategies

| Strategy              | Use Case                                | Trade-off                       |
| --------------------- | --------------------------------------- | ------------------------------- |
| **Last-Write-Wins**   | Offline replay of scalar fields         | May lose edits, but simple      |
| **Field-Level Merge** | Non-conflicting field updates           | More complex, preserves more    |
| **Manual Resolution** | Description (rich text)                 | Best fidelity, worst UX         |
| **CRDT**              | Concurrent rich text editing            | Complex, best for collaboration |

**Field-level merge example:**

```typescript
// Client 1 updates title (version 5 → 6)
// Client 2 updates assignee (version 5 → conflict)
// Instead of rejecting, merge if fields don't overlap

async function mergeUpdate(input: UpdateIssueInput, currentIssue: Issue): Promise<UpdateResult> {
  const { version, ...updates } = input

  // Find which fields changed since client's version
  const changedFields = await getChangedFieldsSince(input.issueId, version, currentIssue.version)

  // Check for conflicts
  const conflictingFields = Object.keys(updates).filter((f) => changedFields.includes(f))

  if (conflictingFields.length > 0) {
    return {
      success: false,
      error: {
        code: "FIELD_CONFLICT",
        message: `Conflicting fields: ${conflictingFields.join(", ")}`,
      },
    }
  }

  // No conflicts - apply update to latest version
  return updateIssue({
    ...input,
    version: currentIssue.version,
  })
}
```

### Move Operation (Status + Rank)

Moving an issue changes status and rank together, and two users dropping cards into the same gap is the case to design for. Both compute the same midpoint. The unique index lets the first commit and rejects the second, which retries the whole transaction. The retry must not trust the neighbour ids the client sent: it asks the database for the *current* next rank after the upper card, which is now the other user's card, and lands between the two.

```typescript collapse={1-10}
interface MoveIssueInput {
  issueId: string
  toStatusId: string
  rankAfterId?: string
  rankBeforeId?: string
  version: number
}

const UNIQUE_VIOLATION = "23505"

async function moveIssue(input: MoveIssueInput, attempt = 1): Promise<UpdateResult> {
  const { issueId, toStatusId, rankAfterId, rankBeforeId, version } = input

  const outcome = await db.transaction(async (tx) => {
    // Shared column lock: moves run in parallel, a rebalance excludes them
    await tx.query("SELECT pg_advisory_xact_lock_shared(hashtext($1))", [toStatusId])

    // 1. Lock and fetch current issue
    const issue = await tx.query("SELECT * FROM issues WHERE id = $1 FOR UPDATE", [issueId])

    if (!issue.rows[0]) {
      return { success: false, error: { code: "NOT_FOUND", message: "Issue not found" } }
    }

    if (issue.rows[0].version !== version) {
      return {
        success: false,
        error: { code: "VERSION_CONFLICT", message: "Concurrent modification" },
      }
    }

    const currentIssue = issue.rows[0]

    // 2. Validate transition (reordering within a column is not a transition)
    const transitionValid =
      toStatusId === currentIssue.status_id ||
      (await validateTransition(tx, currentIssue.project_id, currentIssue.status_id, toStatusId))

    if (!transitionValid) {
      return {
        success: false,
        error: { code: "INVALID_TRANSITION", message: "Workflow does not allow this transition" },
      }
    }

    // 3. Calculate new rank from what is in the column now
    const rankOf = async (id: string) => (await tx.query("SELECT rank FROM issues WHERE id = $1", [id])).rows[0]?.rank
    const neighbour = async (op: ">" | "<", rank: string | null) => {
      const order = op === "<" ? "DESC" : "ASC"
      const { rows } = await tx.query(
        `
        SELECT rank FROM issues
        WHERE project_id = $1 AND status_id = $2 AND id <> $3 AND deleted_at IS NULL
          ${rank ? `AND rank ${op} $4` : ""}
        ORDER BY rank ${order} LIMIT 1
      `,
        [currentIssue.project_id, toStatusId, issueId, ...(rank ? [rank] : [])],
      )
      return rows[0]?.rank ?? null
    }

    let lower: string | null
    let upper: string | null
    if (rankAfterId) {
      lower = await rankOf(rankAfterId) // the card we were dropped below
      upper = await neighbour(">", lower)
    } else if (rankBeforeId) {
      upper = await rankOf(rankBeforeId) // dropped above the first card
      lower = await neighbour("<", upper)
    } else {
      lower = await neighbour("<", null) // default: bottom of column
      upper = null
    }
    const newRank = calculateNewRank(lower, upper)

    // 4. Update issue
    const result = await tx.query(
      `
      UPDATE issues
      SET status_id = $1, rank = $2, version = version + 1, doc_version = doc_version + 1,
          updated_at = NOW()
      WHERE id = $3
      RETURNING *
    `,
      [toStatusId, newRank, issueId],
    )

    // 5. Log activity
    await tx.query(
      `
      INSERT INTO activity_log (issue_id, user_id, action_type, old_value, new_value)
      VALUES ($1, $2, 'status_change', $3, $4)
    `,
      [
        issueId,
        getCurrentUserId(),
        JSON.stringify({ status_id: currentIssue.status_id }),
        JSON.stringify({ status_id: toStatusId }),
      ],
    )

    return { success: true, issue: result.rows[0], previousStatusId: currentIssue.status_id }
  }).catch((error) => {
    if (error.code === UNIQUE_VIOLATION && attempt < 3) return null // lost the race
    throw error
  })

  if (!outcome) return moveIssue(input, attempt + 1)

  // 6. Broadcast only once the transaction has committed
  if (outcome.success) {
    await publishBoardEvent(outcome.issue.project_id, {
      action: "MOVED",
      issue: outcome.issue,
      previousStatusId: outcome.previousStatusId,
    })
  }

  return outcome
}
```

## Low-Level Design: Workflow and Status Management

### Workflow Data Model

Each project has its own workflow, defined by statuses and transitions.

```mermaid
%%{init: {'htmlLabels': false}}%%
erDiagram
    PROJECT ||--o{ STATUS : has
    PROJECT ||--o{ WORKFLOW_TRANSITION : has
    STATUS |o--o{ WORKFLOW_TRANSITION : "from (null = any)"
    STATUS ||--o{ WORKFLOW_TRANSITION : "to"
```

*A project owns its statuses and transitions; a transition points at a from-status (or none, meaning any) and a to-status.*

### Fetching Workflow Configuration

```graphql
query GetProjectWorkflow($projectId: ID!) {
  project(id: $projectId) {
    workflow {
      statuses {
        id
        name
        category
        color
        position
      }
      transitions {
        id
        name
        fromStatus {
          id
        }
        toStatus {
          id
        }
      }
    }
  }
}
```

**Response structure:**

```json
{
  "project": {
    "workflow": {
      "statuses": [
        { "id": "s1", "name": "To Do", "category": "TODO", "color": "#808080", "position": 1 },
        { "id": "s2", "name": "In Progress", "category": "IN_PROGRESS", "color": "#0052cc", "position": 2 },
        { "id": "s3", "name": "In Review", "category": "IN_PROGRESS", "color": "#8777d9", "position": 3 },
        { "id": "s4", "name": "Done", "category": "DONE", "color": "#36b37e", "position": 4 }
      ],
      "transitions": [
        { "id": "t1", "name": "Start Progress", "fromStatus": { "id": "s1" }, "toStatus": { "id": "s2" } },
        { "id": "t2", "name": "Submit for Review", "fromStatus": { "id": "s2" }, "toStatus": { "id": "s3" } },
        { "id": "t3", "name": "Approve", "fromStatus": { "id": "s3" }, "toStatus": { "id": "s4" } },
        { "id": "t4", "name": "Reject", "fromStatus": { "id": "s3" }, "toStatus": { "id": "s2" } },
        { "id": "t5", "name": "Reopen", "fromStatus": { "id": "s4" }, "toStatus": { "id": "s1" } }
      ]
    }
  }
}
```

### Workflow Mutation API

```graphql
# Add a new status
mutation AddStatus($input: AddStatusInput!) {
  addStatus(input: $input) {
    status {
      id
      name
      category
      position
    }
  }
}

# Add a transition
mutation AddTransition($input: AddTransitionInput!) {
  addTransition(input: $input) {
    transition {
      id
      name
      fromStatus {
        id
      }
      toStatus {
        id
      }
    }
  }
}

# Reorder statuses (columns)
mutation ReorderStatuses($input: ReorderStatusesInput!) {
  reorderStatuses(input: $input) {
    statuses {
      id
      position
    }
  }
}
```

### Client-Side Workflow Validation

To provide instant feedback, clients cache workflow rules:

```typescript collapse={1-10}
interface WorkflowCache {
  statuses: Map<string, Status>
  transitions: Map<string, Set<string>> // fromStatusId → Set<toStatusId>
}

class WorkflowValidator {
  private cache: WorkflowCache

  constructor(workflow: Workflow) {
    this.cache = {
      statuses: new Map(workflow.statuses.map((s) => [s.id, s])),
      transitions: new Map(),
    }

    // Build transition map
    for (const t of workflow.transitions) {
      const fromId = t.fromStatus?.id || "*" // null = any status
      if (!this.cache.transitions.has(fromId)) {
        this.cache.transitions.set(fromId, new Set())
      }
      this.cache.transitions.get(fromId)!.add(t.toStatus.id)
    }
  }

  canTransition(fromStatusId: string, toStatusId: string): boolean {
    // Check specific transition
    if (this.cache.transitions.get(fromStatusId)?.has(toStatusId)) {
      return true
    }
    // Check wildcard (from any status)
    if (this.cache.transitions.get("*")?.has(toStatusId)) {
      return true
    }
    return false
  }

  getAvailableTransitions(fromStatusId: string): Status[] {
    const specific = this.cache.transitions.get(fromStatusId) || new Set()
    const wildcard = this.cache.transitions.get("*") || new Set()
    const available = new Set([...specific, ...wildcard])

    return Array.from(available)
      .map((id) => this.cache.statuses.get(id)!)
      .filter(Boolean)
  }
}
```

## Sync engine and offline reconciliation

The design so far assumes the client is online and the server rejects stale writes. This section covers what changes when the product needs Linear-grade local-first behaviour and offline edits. The mechanism is independent of the wire protocol — it works equally well over GraphQL subscriptions or a raw WebSocket transaction stream.

### Sync IDs and delta packets

In this design every workspace has a single monotonically increasing `lastSyncId` (Linear itself shares one counter across workspaces). The server bumps it on each persisted mutation and stamps the resulting **delta packet** with the new value before fanning it out to subscribers. Clients persist `lastSyncId` alongside the local model store so they can resume where they left off ([Scaling the Linear Sync Engine](https://linear.app/now/scaling-the-linear-sync-engine), [reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)).

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant UI as UI
    participant POOL as Object pool (MobX)
    participant TXQ as Tx queue + IndexedDB
    participant WS as WebSocket
    participant SYNC as Sync service
    participant DB as Postgres

    Note over UI,POOL: Local write
    UI->>POOL: issue.title = "..."
    POOL->>TXQ: enqueue Tx{op,entity,fields,baseSyncId}
    TXQ-->>UI: ack (UI re-renders instantly)

    TXQ->>WS: send Tx (online)
    WS->>SYNC: Tx
    SYNC->>DB: persist + bump lastSyncId
    DB-->>SYNC: lastSyncId = N
    SYNC-->>WS: ack(Tx, syncId=N)
    WS-->>TXQ: ack — drop from queue

    Note over SYNC,WS: Fan-out to other clients
    SYNC->>WS: delta packet {syncActions, lastSyncId=N}
    WS-->>POOL: apply delta
    POOL-->>UI: re-render

    Note over TXQ,WS: Reconnect after offline
    TXQ->>WS: GET /sync/delta from=baseSyncId to=current
    WS-->>TXQ: missed deltas
    TXQ->>TXQ: rebase queued Tx onto new base
    TXQ->>WS: replay remaining Tx
```

*Sync engine flow: local mutations enqueue transactions, the server assigns a sync ID, and delta packets are fanned out and applied to the in-memory pool.*

Three bootstrap modes hydrate the local store on app start ([reverse-linear-sync-engine](https://github.com/wzhudev/reverse-linear-sync-engine)):

| Bootstrap | When                                              | Payload                                                   |
| :-------- | :------------------------------------------------ | :-------------------------------------------------------- |
| Full      | First load on a device                            | Full set of hot models (Issue, Project, User, Cycle)      |
| Partial   | A subset of models is needed (per load strategy)  | Just those models, for example after joining a sync group |
| Local     | Returning user with a usable local database       | Hydrate from IndexedDB, then catch up with delta packets  |

### Mutation lifecycle

A local edit follows a fixed lifecycle:

1. UI calls a mutator on the in-memory model. The change is applied to the MobX object pool optimistically — the UI re-renders with no network in the hot path.
2. A `Transaction` record `{op, entity, fields, baseSyncId, clientId, clientTxSeq}` is appended to the local queue and persisted to IndexedDB.
3. The sync client streams pending transactions over the WebSocket. When the server acks `{txId, lastSyncId=N}`, the client drops the transaction from the queue.
4. The server fans the resulting delta packet out to every other connected client; remote clients apply the `SyncAction` set to their pool and bump their `lastSyncId`.

If the device is offline, steps 3–4 are deferred. Transactions stay in IndexedDB until the WebSocket reconnects.

> [!WARNING]
> "Monotonic" must mean *commit order*. A plain database sequence hands out 41 and 42, lets 42 commit first, and a client that has seen 42 never asks for 41 again. Allocate the ID by updating a per-workspace counter row inside the write transaction: the row lock makes commits happen in ID order. That lock is also the workspace's write throughput ceiling.

### Reconnect and rebase

On reconnect, the client cannot just replay the queue against the live server — the workspace may have advanced. The Linear-style protocol is:

```text
1. open WebSocket, send {lastSyncId: baseSyncId}
2. server streams missed delta packets up to current lastSyncId
3. client applies them to the pool — server state is now caught up
4. for each queued Tx: rebase fields against the new base, re-apply
5. flush queued Tx; server acks normally
```

Rebasing is field-level last-write-wins: if the server already moved `assignee` while the client was offline, the client's pending `assignee` write replaces it on reconnect. For free-form text (issue description, comment body) the rebase step instead hands off to a CRDT (Yjs / Automerge), which merges concurrent inserts without losing characters[^crdt-tech].

### Idempotency and exactly-once delivery

The transaction queue is the only retry source, so every mutation needs an idempotency key:

- Each `Transaction` carries `{clientId, clientTxSeq}`. The server stores the last applied `clientTxSeq` per `clientId`, and acknowledges anything at or below it without applying it again.
- Each delta packet carries its `lastSyncId`. Clients drop packets whose `lastSyncId <= localLastSyncId` — natural deduplication on reconnect storms.
- HTTP fallbacks (file uploads, third-party integrations) use an `Idempotency-Key` header per the Stripe pattern[^stripe-idempotency].

### Why not vector / hybrid logical clocks?

Vector clocks correctly capture concurrency but cost O(N) per write where N is the number of replicas — not viable for a workspace with 100k clients. Hybrid Logical Clocks (HLC) shrink the timestamp to constant size and need no coordination, but they only order events consistently with causality; they cannot tell you that two edits were concurrent[^hlc]. A single server-assigned `lastSyncId` is the cheapest correct choice for issue trackers, where conflicts between two humans editing the same field within milliseconds are rare in practice.

> [!IMPORTANT]
> The sync engine is the single point that writes are serialised through. Sharding it (per workspace, never per entity) is fine; splitting it across entities inside a workspace breaks the global ordering guarantee that makes LWW safe.

## Low-Level Design: Permissions and Issue-Level Security

Issue trackers consistently land on a hybrid model: RBAC for project-scoped operations, ABAC-style overlays for per-issue visibility. Jira's three layers are the canonical reference[^jira-perms]:

| Layer            | Granted to                          | Examples                                             |
| :--------------- | :---------------------------------- | :--------------------------------------------------- |
| Global           | Users / groups                      | `SYS_ADMIN`, `BROWSE_USERS`                          |
| Project          | Project roles via permission scheme | `BROWSE_PROJECTS`, `CREATE_ISSUES`, `EDIT_ISSUES`    |
| Issue-level      | Roles / groups / users via security | Restrict an HR-tagged issue to the HR security level |

Role assignments are project-scoped: a user may be a `Developer` in one project and an `Observer` in another. This avoids the role explosion that pure global RBAC produces and matches how teams reason about access ("who is in this project, and what can each role do here?")[^osohq-rbac-abac].

### Resolution flow

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    REQ["Request"]
    G{"Instance-level\naction?"}
    GP{"Global permission?"}
    P{"Project permission?"}
    I{"Passes issue security?"}
    ALLOW["Allow"]
    DENY["Deny"]

    REQ --> G
    G -- yes --> GP
    GP -- allow --> ALLOW
    GP -- deny --> DENY
    G -- no --> P
    P -- deny --> DENY
    P -- allow --> I
    I -- yes --> ALLOW
    I -- no --> DENY
```

*Permission resolution: deny by default; instance-level actions check global permissions, everything else must pass both the project (RBAC) and issue-level security checks.*

Resolution is short-circuit on deny. Global permissions only answer instance-level questions; they must not bypass the checks below, so an administrator does not see a restricted issue just by being an administrator. For issue actions, the project's permission scheme is consulted via the user's project roles, and then the issue's security level (if any) gates visibility.

Two often-missed properties:

- **Inheritance.** Sub-tasks inherit the parent's security level and cannot override it[^jira-perms]. This is what stops a contractor from being able to see a sub-task whose parent is hidden.
- **No field-level permissions in Jira.** Once an issue is visible, every field on it is visible. Field-level redaction requires either a custom screen or an external authorisation layer[^jira-perms].

### Schema

```sql
CREATE TABLE project_roles (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(50) NOT NULL,
    UNIQUE (project_id, name)
);

CREATE TABLE project_role_members (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    role_id UUID NOT NULL REFERENCES project_roles(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id),
    group_id UUID REFERENCES groups(id),
    -- Exactly one of user_id / group_id must be set
    CHECK ((user_id IS NULL) <> (group_id IS NULL))
);
-- Partial unique indexes guarantee no duplicate user / group per role
CREATE UNIQUE INDEX idx_role_members_user
    ON project_role_members (role_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX idx_role_members_group
    ON project_role_members (role_id, group_id) WHERE group_id IS NOT NULL;

CREATE TABLE permission_scheme_grants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    permission VARCHAR(64) NOT NULL,        -- 'EDIT_ISSUES', 'TRANSITION_ISSUES', ...
    role_id UUID REFERENCES project_roles(id) ON DELETE CASCADE,
    group_id UUID REFERENCES groups(id),
    user_id UUID REFERENCES users(id)
);
CREATE INDEX idx_pscheme_lookup ON permission_scheme_grants(project_id, permission);

CREATE TABLE issue_security_levels (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(64) NOT NULL,
    UNIQUE (project_id, name)
);

CREATE TABLE issue_security_level_members (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    level_id UUID NOT NULL REFERENCES issue_security_levels(id) ON DELETE CASCADE,
    role_id UUID REFERENCES project_roles(id) ON DELETE CASCADE,
    group_id UUID REFERENCES groups(id),
    user_id UUID REFERENCES users(id),
    -- Exactly one of role_id / group_id / user_id must be set
    CHECK (
        (role_id IS NOT NULL)::int
      + (group_id IS NOT NULL)::int
      + (user_id IS NOT NULL)::int = 1
    )
);
CREATE INDEX idx_isl_members_level ON issue_security_level_members(level_id);

ALTER TABLE issues
    ADD COLUMN security_level_id UUID REFERENCES issue_security_levels(id);
```

### Caching authorisation

Per-request resolution against four joins is too slow on hot paths (board load, search). Two safe caches:

- **Effective-permission cache.** `(user_id, project_id) → bitset of granted permissions`, invalidated on role / scheme change. Lives in Redis with a 5-minute TTL plus pub/sub-driven busting.
- **Visible-issue filter.** For search and listing, materialise per-user `(user_id, project_id) → security_level_ids[]` and inject the filter into the search query so the engine never returns rows the caller cannot read.

Never let a cached allow outlive a revocation for long — a stale allow means "user briefly sees too much", which is precisely what authorisation must prevent. A stale deny is the safer failure.

## Low-Level Design: Search Subsystem

Issue search has a distinctive shape: many filters (`assignee = me AND status in (...) AND label = ...`), modest text payloads (titles + descriptions + comments), and a strong demand for typo tolerance and "as-you-type" feedback. The choice of engine matters more than for a typical full-text workload.

### Engine selection

| Engine            | Architecture                  | Best for                                         | Watch-outs                                                         |
| :---------------- | :---------------------------- | :----------------------------------------------- | :----------------------------------------------------------------- |
| Postgres FTS      | `tsvector` + GIN, in-database | Single-tenant or small multi-tenant; sovereignty | `tsvector` < 1 MB; position values ≤ 16,383; no native typo tolerance[^pg-fts] |
| Meilisearch       | Rust, LMDB (memory-mapped)    | Fast as-you-type, small datasets                 | Sharding and replication need the Enterprise Edition (v1.37+)      |
| Typesense         | Replicated C++, Raft          | Sweet spot for SaaS scale + simple API           | Index held in RAM; every node has the full dataset (no sharding)   |
| OpenSearch / ES   | Distributed Java + Lucene     | Multi-tenant SaaS, faceted analytics             | Operational cost; index sizing and JVM tuning                      |

A pragmatic split many teams adopt: ship Postgres FTS for the first 10⁴ issues per tenant, and promote to OpenSearch / Typesense once a tenant crosses an indexable-bytes threshold. Keep the query API engine-agnostic so the swap is a routing change.

### Ingestion pipeline

Issue documents are denormalised projections (issue + status + assignee + comments concatenated for body). They must be eventually consistent with Postgres but can lag the primary store by seconds.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    PG[(Postgres\nissues, comments)]
    OUTBOX["Outbox table\n(transactional)"]
    DEBEZ["CDC\n(Debezium / logical replication)"]
    KAFKA["Kafka\nissue.changes"]
    INDEXER["Indexer worker\n(denormalize + project to doc)"]
    OS_LIVE[("OpenSearch\nissues_v42 (alias: issues)")]
    OS_NEW[("OpenSearch\nissues_v43 (rebuild)")]
    QUERY["Search API\n(BM25 + filters + facets)"]

    PG --> OUTBOX --> DEBEZ --> KAFKA --> INDEXER
    INDEXER -->|incremental| OS_LIVE
    INDEXER -.->|reindex job| OS_NEW
    OS_NEW -.->|atomic alias swap| OS_LIVE
    QUERY --> OS_LIVE
```

*Search ingestion pipeline: outbox + CDC stream issue changes through Kafka into OpenSearch, with index aliases for zero-downtime reindex.*

Three patterns sit behind that diagram:

- **Outbox + CDC** — every write to `issues` or `comments` also inserts into an `outbox` table in the same transaction; Debezium (or Postgres logical replication) tails the outbox and publishes to Kafka. Avoids dual-writes drifting on partial failure[^debezium-outbox].
- **Indexer is idempotent:** every document carries the source `doc_version` and is written with [external versioning](https://docs.opensearch.org/latest/api-reference/document-apis/index-document/), so OpenSearch rejects anything older than what it holds. The optimistic-lock `version` would not do: a new comment changes the document without changing the issue's `version`, and bumping `version` for comments would make unrelated edits conflict.
- **Alias-swap reindex** — full rebuilds write to `issues_v(N+1)` and atomically point the `issues` alias at it once caught up. No downtime, no half-indexed reads.

### Query path

A typical board-search query combines text + filters + facets:

```json
{
  "size": 50,
  "query": {
    "bool": {
      "must":   [{ "multi_match": { "query": "login bug", "fields": ["title^3", "body"] } }],
      "filter": [
        { "term": { "project_id": "p-1" } },
        {
          "bool": {
            "should": [
              { "bool": { "must_not": { "exists": { "field": "security_level_id" } } } },
              { "terms": { "security_level_id": ["lvl-eng"] } }
            ],
            "minimum_should_match": 1
          }
        },
        { "term": { "status_category": "in_progress" } }
      ]
    }
  },
  "aggs": {
    "by_assignee": { "terms": { "field": "assignee_id", "size": 10 } }
  }
}
```

The security clause is injected by the API layer from the per-user visibility cache (above). Note the first branch: a plain `terms` filter would silently hide every unrestricted issue, because they have no level at all. Never trust a client-supplied security filter — clients only get to choose project, status, assignee, etc.

## Low-Level Design: Notifications

Notifications are the system's most unbounded fan-out path: a single `@team` mention on a 200-person project can produce 200 deliveries across four channels each. The design priorities are channel isolation, idempotency, and backpressure.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    EVT["Domain event\n(issue.commented,\nissue.assigned,\n@mention)"]
    ROUTER["Notification router\nresolve subscribers\n+ user prefs + presence"]
    INAPP_Q["in-app queue"]
    PUSH_Q["push queue"]
    EMAIL_Q["email queue"]
    WEBHOOK_Q["webhook queue"]
    DIGEST["Digest aggregator\n(per-user window)"]
    WS["WebSocket fan-out"]
    APNS["APNs / FCM"]
    SES["SES / SendGrid"]
    HOOK["HTTP delivery\n(retry + DLQ)"]
    DLQ[("Dead-letter queue")]

    EVT --> ROUTER
    ROUTER --> INAPP_Q --> WS
    ROUTER --> PUSH_Q --> APNS
    ROUTER --> EMAIL_Q --> DIGEST --> SES
    ROUTER --> WEBHOOK_Q --> HOOK
    HOOK -.->|max retries| DLQ
    APNS -.-> DLQ
    SES -.-> DLQ
```

*Notification fan-out: domain events flow through a router into per-channel queues, with a digest aggregator for email and a dead-letter queue for failures.*

### Pipeline

1. **Domain event** is published to a Kafka topic (`issue.commented`, `issue.assigned`, `mention.created`).
2. **Router** resolves subscribers by union of: assignee, reporter, watchers, mentioned users, project subscribers. It then filters by per-user channel preferences and current presence (Slack, by default, sends mobile push only after the user goes inactive on desktop[^slack-notif]).
3. **Per-channel queues** (`in-app`, `push`, `email`, `webhook`) decouple delivery so a failing email provider does not block in-app delivery.
4. **Delivery workers** call APNs / FCM / SES / outbound webhooks with retry + DLQ. Each worker carries an idempotency key derived from `(event_id, user_id, channel)` so retries cannot double-deliver.
5. **Digest aggregator** holds email events in a per-user window (e.g. 5 minutes for mentions, 24 hours for low-priority changes) and emits one combined message; this is what stops a busy issue from spamming a watcher inbox.

### Watcher / subscription model

```sql
CREATE TABLE notification_subscriptions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    target_type VARCHAR(20) NOT NULL,    -- 'issue', 'project', 'epic'
    target_id UUID NOT NULL,
    reason VARCHAR(20) NOT NULL,         -- 'assignee', 'mention', 'watch', 'subscribed_to_project'
    UNIQUE (user_id, target_type, target_id, reason)
);
CREATE INDEX idx_notif_sub_target ON notification_subscriptions(target_type, target_id);

CREATE TABLE notification_preferences (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    channels JSONB NOT NULL DEFAULT '{"in_app":true,"push":true,"email":"digest"}'::jsonb
);
```

The `reason` column is what the UI surfaces ("You were assigned", "You were mentioned"); it is also what allows a user to unsubscribe selectively rather than from the whole project.

### Audit log vs notification log

These are two systems, not one:

- **Activity / audit log** (`activity_log` table, append-only) is the system of record for what changed, who changed it, when. It feeds the issue history view and compliance exports. Never delete from it — soft-deletes only.
- **Notification log** records what was *delivered* to whom, on which channel, with which result. It is what the inbox reads from and what powers idempotency. It can be aged out (90-day TTL is typical).

## Low-Level Design: Attachments

Attachments are the only part of the system with multi-MB payloads on the hot path. The design rule is "blobs in object storage, references in Postgres". A hosted tracker typically needs three primitives: presigned uploads, antivirus scanning, and per-tenant quotas (Jira Cloud, for example, limits file storage by plan[^jira-attachments]).

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant API as Issue API
    participant S3I as S3 incoming bucket
    participant SCAN as Scanner (Lambda + ClamAV / GuardDuty)
    participant S3C as S3 clean bucket
    participant S3Q as S3 quarantine bucket
    participant DB as Postgres

    C->>API: POST /attachments {filename, size, mime}
    API->>API: validate quota, mime, size cap
    API-->>C: uploadId, presigned part URLs, objectKey
    C->>S3I: PUT parts (direct upload, multipart)
    S3I-->>C: ETag per part
    C->>API: complete upload
    API->>S3I: CompleteMultipartUpload
    S3I-->>SCAN: S3:ObjectCreated event
    SCAN->>SCAN: scan(objectKey)
    alt clean
        SCAN->>S3C: copy + delete from incoming
        SCAN->>API: notify(clean, objectKey)
        API->>DB: mark attachment clean
    else infected
        SCAN->>S3Q: copy + delete from incoming
        SCAN->>API: notify(infected, objectKey)
        API->>DB: record attachment as infected
    end
```

*The client uploads parts straight to S3. Completing the upload triggers a scan that promotes clean objects and quarantines infected ones.*

### Upload contract

- **Presigned multipart upload.** The API creates the multipart upload and returns presigned `UploadPart` URLs scoped to one object key in the *incoming* bucket. The server never proxies the bytes; this keeps API instances small and keeps upload bandwidth off them.
- **Quota gate before signing.** Tenant size + per-issue size + per-file size caps are enforced at sign time. A signed URL is the authorisation; once issued, S3 will accept the upload, so the gate must fire here. The declared size is client-supplied and presigned part URLs do not cap the total, so check the real object size again at completion.
- **Mime / extension allow-list** is also enforced at sign time. Block executable extensions by default; let admins opt in.
- **Orphans.** Users abandon uploads. An S3 lifecycle rule that aborts incomplete multipart uploads stops the parts from being billed forever.

### Scan and promote

S3 `ObjectCreated` events fan out to an antivirus stage:

| Option                                | Notes                                                                                                                |
| :------------------------------------ | :------------------------------------------------------------------------------------------------------------------- |
| Lambda + ClamAV layer                 | Cheap for small files; bounded by `/tmp` (up to 10 GB) and the 15-minute timeout; loading signatures slows cold starts |
| ECS / EKS scanner pool                | For long-running or high-volume scans; scales horizontally. ClamAV itself cannot scan files over 2 GB                 |
| AWS GuardDuty Malware Protection for S3 | Managed alternative; charged per GB scanned; useful when you don't want to operate ClamAV[^guardduty]               |

Clean objects are copied to the *clean* bucket and the `attachments` row moves from `pending` to `clean` with its content hash; infected objects are moved to a *quarantine* bucket and marked `infected`. Only clean attachments are exposed via the download URL.

### Metadata

```sql
CREATE TABLE attachments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    issue_id UUID NOT NULL REFERENCES issues(id),
    uploader_id UUID NOT NULL REFERENCES users(id),
    object_key TEXT NOT NULL UNIQUE,
    size_bytes BIGINT,                   -- the real size, read at completion
    content_hash TEXT,
    status VARCHAR(10) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'clean', 'infected')),
    created_at TIMESTAMPTZ DEFAULT NOW()
);
```

### Download and serving

- Downloads are also presigned, scoped per-request to a short TTL (5 minutes), and gated by the same permission resolver as the parent issue.
- Image / PDF previews are pre-generated by an async worker writing thumbnails to a sibling key (`<key>/preview-256.webp`); this keeps the issue card fast and avoids fetching multi-MB originals for the avatar grid.
- If a CDN fronts downloads, it must validate a signed URL or signed cookie on every request, including cache hits. Serving private content from an unauthenticated public cache is the classic SaaS data leak.

## Frontend Considerations

### Board State Management

**Normalized data structure:**

```typescript
interface BoardState {
  // Entities by ID
  issues: Record<string, Issue>
  statuses: Record<string, Status>
  users: Record<string, User>

  // Ordering
  columnOrder: string[] // Status IDs in display order
  issueOrder: Record<string, string[]> // statusId → issueIds in rank order

  // Pagination
  columnCursors: Record<string, string | null>
  columnHasMore: Record<string, boolean>

  // UI state
  draggingIssueId: string | null
  dropTargetColumn: string | null
  dropTargetIndex: number | null
}
```

**Why normalized:**

- Moving an issue updates two arrays, not nested objects
- React reference equality works for memoization
- Easier to apply real-time updates

### Optimistic Updates for Drag-and-Drop

The drag-and-drop mutation and the subscription write to the same state, so one hook owns it:

```typescript
function useBoard(projectId: string) {
  const [boardState, setBoardState] = useState<BoardState>(initialState)
  const moveIssue = useMoveIssue(boardState, setBoardState)
  useBoardSubscription(projectId, setBoardState)
  return { boardState, moveIssue }
}
```

The issue `version` is what keeps the two from fighting. A failed move is undone by putting that one card back, and only if nothing newer has arrived for it. Restoring a snapshot of the whole board would also erase other people's changes that landed in the meantime.

```typescript collapse={1-14}
function placeIssue(state: BoardState, issueId: string, toStatusId: string, toIndex: number): BoardState {
  const issue = state.issues[issueId]
  const without = (ids: string[] = []) => ids.filter((id) => id !== issueId)

  const issueOrder = { ...state.issueOrder, [issue.statusId]: without(state.issueOrder[issue.statusId]) }
  // Read from issueOrder, not state, so a same-column move doesn't duplicate the card
  const target = without(issueOrder[toStatusId])
  target.splice(toIndex, 0, issueId)
  issueOrder[toStatusId] = target

  return { ...state, issueOrder, issues: { ...state.issues, [issueId]: { ...issue, statusId: toStatusId } } }
}

function useMoveIssue(boardState: BoardState, setBoardState: Dispatch<SetStateAction<BoardState>>) {
  return async function moveIssue(issueId: string, toStatusId: string, toIndex: number) {
    const issue = boardState.issues[issueId]
    const fromIndex = boardState.issueOrder[issue.statusId].indexOf(issueId)
    const neighbours = (boardState.issueOrder[toStatusId] || []).filter((id) => id !== issueId)

    // 1. Optimistic update
    setBoardState((state) => placeIssue(state, issueId, toStatusId, toIndex))

    try {
      // 2. Server request
      const result = await api.moveIssue({
        issueId,
        toStatusId,
        rankAfterId: neighbours[toIndex - 1] ?? null,
        rankBeforeId: neighbours[toIndex] ?? null,
        version: issue.version,
      })
      if (!result.success) throw new Error(result.error?.message || "Move failed")

      // 3. Take the server-assigned rank and version
      setBoardState((state) => ({
        ...state,
        issues: { ...state.issues, [issueId]: { ...state.issues[issueId], ...result.issue } },
      }))
    } catch (error) {
      // 4. Undo this card only, unless a newer version has arrived
      setBoardState((state) =>
        state.issues[issueId].version === issue.version
          ? placeIssue(state, issueId, issue.statusId, fromIndex)
          : state,
      )
      toast.error("Failed to move issue. Please try again.")
    }
  }
}
```

### Real-time Update Handling

```typescript collapse={1-15}
function useBoardSubscription(projectId: string, setBoardState: Dispatch<SetStateAction<BoardState>>) {
  useEffect(() => {
    const subscription = graphqlClient
      .subscribe({
        query: BOARD_CHANGED_SUBSCRIPTION,
        variables: { projectId },
      })
      .subscribe({
        next: ({ data }) => {
          const event = data.boardChanged

          setBoardState((state) => {
            // Drop stale and repeated events, including the echo of our own writes
            const known = state.issues[event.issue.id]
            if (known && event.action !== "DELETED" && event.issue.version <= known.version) {
              return state
            }

            switch (event.action) {
              case "MOVED":
                return handleRemoteMove(state, event)
              case "UPDATED":
                return handleRemoteUpdate(state, event)
              case "CREATED":
                return handleRemoteCreate(state, event)
              case "DELETED":
                return handleRemoteDelete(state, event)
              default:
                return state
            }
          })
        },
      })

    return () => subscription.unsubscribe()
  }, [projectId])
}

function handleRemoteMove(state: BoardState, event: BoardEvent): BoardState {
  const { issue, previousStatusId } = event
  const newState = { ...state }

  // Remove from previous column
  if (previousStatusId && state.issueOrder[previousStatusId]) {
    newState.issueOrder = {
      ...state.issueOrder,
      [previousStatusId]: state.issueOrder[previousStatusId].filter((id) => id !== issue.id),
    }
  }

  // Add to new column in correct position based on rank
  const currentColumnOrder = (newState.issueOrder[issue.statusId] || []).filter((id) => id !== issue.id)
  const insertIndex = findInsertIndex(currentColumnOrder, issue.rank, state.issues)

  const newColumnOrder = [...currentColumnOrder]
  newColumnOrder.splice(insertIndex, 0, issue.id)
  newState.issueOrder = { ...newState.issueOrder, [issue.statusId]: newColumnOrder }

  // Update issue data
  newState.issues = {
    ...state.issues,
    [issue.id]: issue,
  }

  return newState
}
```

Subscriptions do not replay what was missed while disconnected, so refetch the visible columns after a reconnect (or use the sync-ID cursor described above).

### Column Virtualization

For boards with many issues per column, virtualize the issue list:

```typescript collapse={1-10}
import { useVirtualizer } from '@tanstack/react-virtual';

function VirtualizedColumn({
  statusId,
  issueIds
}: {
  statusId: string;
  issueIds: string[]
}) {
  const parentRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: issueIds.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 80, // Estimated card height
    overscan: 5             // Render 5 extra items for smooth scrolling
  });

  return (
    <div ref={parentRef} className="column-scroll-container">
      <div
        style={{
          height: `${virtualizer.getTotalSize()}px`,
          position: 'relative'
        }}
      >
        {virtualizer.getVirtualItems().map((virtualItem) => (
          <div
            key={virtualItem.key}
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: '100%',
              transform: `translateY(${virtualItem.start}px)`
            }}
          >
            <IssueCard issueId={issueIds[virtualItem.index]} />
          </div>
        ))}
      </div>
    </div>
  );
}
```

## Infrastructure

### Cloud-Agnostic Components

| Component      | Purpose               | Options                               |
| -------------- | --------------------- | ------------------------------------- |
| API Gateway    | Request routing, auth | Kong, Nginx, Traefik                  |
| GraphQL Server | Query execution       | Apollo Server, Mercurius              |
| Message Queue  | Event streaming       | Kafka, RabbitMQ, NATS                 |
| Cache          | Board state, sessions | Redis, Memcached, KeyDB               |
| Search         | Full-text search      | Elasticsearch, Meilisearch, Typesense |
| Object Storage | Attachments           | MinIO, Ceph, S3-compatible            |
| Database       | Primary store         | PostgreSQL, CockroachDB               |

### AWS Reference Architecture

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge["Edge"]
        CF["CloudFront"]
        ALB["Application Load Balancer"]
    end

    subgraph Compute["ECS / EKS"]
        GQL["GraphQL Service<br/>(Fargate)"]
        API["REST API<br/>(Fargate)"]
        WS["WebSocket<br/>(Fargate)"]
        WORKER["Workers<br/>(Fargate Spot)"]
    end

    subgraph Data["Data Layer"]
        RDS[(RDS PostgreSQL<br/>Multi-AZ)]
        REDIS["ElastiCache Redis<br/>Cluster"]
        ES["OpenSearch<br/>Domain"]
        S3["S3<br/>Attachments"]
    end

    subgraph Stream["Event Stream"]
        MSK["Amazon MSK<br/>(Kafka)"]
    end

    CF --> ALB
    ALB --> GQL & API & WS
    GQL & API --> RDS
    GQL & API --> REDIS
    GQL --> ES
    GQL --> MSK
    WS --> REDIS
    MSK --> WORKER
    WORKER --> ES
    WORKER --> S3
```

*AWS reference architecture: CloudFront and ALB front Fargate-hosted GraphQL/REST/WebSocket services backed by RDS, ElastiCache, OpenSearch, MSK, and S3.*

**Service configurations:**

| Service             | Configuration          | Rationale                              |
| ------------------- | ---------------------- | -------------------------------------- |
| GraphQL (Fargate)   | 2 vCPU, 4GB RAM        | Stateless, scale on request rate       |
| WebSocket (Fargate) | 2 vCPU, 4GB RAM        | Connection-bound; plan ~10K each, then load test |
| Workers (Spot)      | 1 vCPU, 2GB RAM        | Cost optimization for async            |
| RDS PostgreSQL      | db.r6g.xlarge Multi-AZ | Primary store, read replicas for scale |
| ElastiCache         | r6g.large cluster      | Board cache, pub/sub                   |
| OpenSearch          | m6g.large.search × 3   | Search index, 3 nodes for HA           |

### Scaling Considerations

**Read-heavy workload:**

- Read replicas for PostgreSQL
- Redis caching for board state
- CDN for static assets

**WebSocket connections:**

- Sticky sessions to WebSocket servers
- Redis pub/sub for cross-instance broadcast
- At ~10K connections per instance, 500K concurrent users need about 50 gateways, plus headroom

**Search indexing:**

- Async indexing via Kafka
- Dedicated OpenSearch domain
- Index aliases for zero-downtime reindexing

## Limitations and next steps

**Known limitations:**

- LexoRank requires periodic rebalancing (background job).
- Offline replay with last-write-wins may overwrite a concurrent edit on the same scalar field.
- Large boards (>1000 issues) need virtualisation.
- Postgres FTS caps out around the `tsvector` size limit; promote to OpenSearch / Typesense per tenant.

**Worth adding later:**

- Field-level CRDTs for conflict-free concurrent editing on scalar fields where it is worth the cost.
- GraphQL federation for microservices decomposition.
- Per-tenant search engine routing (Postgres FTS for small tenants, OpenSearch for large).

## Further reading

- [Jira Software Cloud REST API](https://developer.atlassian.com/cloud/jira/software/rest/intro/): board and agile endpoints.
- [Jira Cloud platform REST API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/): issue and workflow endpoints.
- [Asana API reference](https://developers.asana.com/reference/): task and section ordering.
- [`LexoRankBalanceOperation` API](https://docs.atlassian.com/jira-software/10.4.0/com/atlassian/greenhopper/service/lexorank/balance/LexoRankBalanceOperation.html): bucket rotation in Jira.
- [`rocicorp/fractional-indexing`](https://github.com/rocicorp/fractional-indexing): a reference implementation of fractional indexing.
- [Typesense vs Algolia vs Elasticsearch vs Meilisearch](https://typesense.org/typesense-vs-algolia-vs-elasticsearch-vs-meilisearch): an engine comparison, written by one of the vendors.
- [Optimistic concurrency control](https://en.wikipedia.org/wiki/Optimistic_concurrency_control).
- [Relay cursor connections specification](https://relay.dev/graphql/connections.htm): the cursor pagination contract.

[^crdt-tech]: [Conflict-free Replicated Data Types](https://crdt.tech/) — overview of CRDT families used for collaborative text.
[^stripe-idempotency]: [Stripe — Idempotent requests](https://docs.stripe.com/api/idempotent_requests) — canonical `Idempotency-Key` header semantics.
[^hlc]: Kulkarni et al., [Logical Physical Clocks and Consistent Snapshots in Globally Distributed Databases](https://cse.buffalo.edu/tech-reports/2014-04.pdf) (HLC).
[^jira-perms]: [JIRA Permissions General Overview](https://support.atlassian.com/jira/kb/jira-permissions-general-overview/) and [Configuring issue-level security](https://confluence.atlassian.com/adminjiraserver/configuring-issue-level-security-938847117.html).
[^osohq-rbac-abac]: Oso, [RBAC vs ABAC vs PBAC](https://www.osohq.com/learn/rbac-vs-abac-vs-pbac).
[^pg-fts]: PostgreSQL docs, [Text Search — Limitations](https://www.postgresql.org/docs/current/textsearch-limitations.html).
[^debezium-outbox]: Debezium, [Outbox Event Router](https://debezium.io/documentation/reference/transformations/outbox-event-router.html).
[^slack-notif]: Slack via Courier, [How Slack builds smart notification systems](https://www.courier.com/blog/how-slack-builds-smart-notification-systems-users-want).
[^jira-attachments]: Atlassian, [Configure file attachments](https://support.atlassian.com/jira-cloud-administration/docs/configure-file-attachments/).
[^guardduty]: AWS, [GuardDuty Malware Protection for S3](https://docs.aws.amazon.com/guardduty/latest/ug/gdu-malware-protection-s3.html).
