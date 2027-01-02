---
title: Todo App Specification
description: "A specification for a deliberately over-built todo app: Next.js, REST and GraphQL in TypeScript, PostgreSQL, Nginx and Docker, with the data model, API rules and test plan."
date: 2022-06-05
lastVerified: 2027-01-02
tags: ["developer-experience", projects]
---
# Todo App Specification

A todo list is small enough to finish and still forces the decisions a larger product does: rendering, API shape, identity, concurrency, testing and deployment. This spec uses it as a practice ground for architecture, so it is over-built on purpose. Nobody needs a reverse proxy and two APIs to remember to buy milk.

## Scope

**Users can:**

- Register, sign in and sign out.
- Create, edit, complete, reopen and delete their own todos.
- List todos with a status filter and pagination.

**The system must:**

- Render the first page on the server.
- Offer the same operations over REST and over GraphQL.
- Never let one user read or change another user's data.
- Start on a clean machine with one Docker Compose command.

**Out of scope:** sharing lists, reminders, offline sync and mobile apps.

## Architecture

```mermaid
flowchart LR
    B[Browser] --> N[Nginx]
    N -->|"/"| W[Next.js server]
    N -->|"/auth"| I[Identity service]
    N -->|"/api"| R[REST service]
    N -->|"/graphql"| G[GraphQL service]
    W -->|server rendering| R
    I --> DB[(PostgreSQL)]
    R --> DB
    G --> DB
```

*Nginx is the only public entry point, so the browser sees one origin and needs no CORS setup.*

The REST and GraphQL services must not each grow their own rules. Both call one shared domain package that validates input, checks ownership and talks to the database. The two transports only translate.

## Stack

| Concern | Choice |
| :--- | :--- |
| Front end | React with Next.js, App Router, server rendering in Server Components |
| Back end | Node.js and TypeScript |
| REST | Express, described by an OpenAPI document and browsable with Swagger UI |
| GraphQL | Apollo Server 6 |
| Database | PostgreSQL, with versioned migrations |
| Routing | Nginx |
| Packaging | Docker and Docker Compose |
| Unit tests | Jest |

## Data model

```sql
create table users (
  id            uuid primary key default gen_random_uuid(),
  email         text not null unique,
  password_hash text not null,
  created_at    timestamptz not null default now()
);

create table sessions (
  token_hash text primary key,
  user_id    uuid not null references users(id) on delete cascade,
  expires_at timestamptz not null
);

create table todos (
  id           uuid primary key,
  user_id      uuid not null references users(id) on delete cascade,
  title        text not null check (char_length(title) between 1 and 200),
  notes        text not null default '',
  completed_at timestamptz,
  version      integer not null default 1,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index todos_by_owner on todos (user_id, created_at desc, id desc);
```

`completed_at` replaces a boolean, so "when" comes free. Emails are lower-cased before they are stored.

## API rules

These apply to both transports.

- **Ownership is part of the query.** Every read and write filters on `user_id`. Someone else's todo is "not found", not "forbidden", so identifiers leak nothing.
- **The client generates the todo `id`.** A retried create hits the primary key instead of making a duplicate.
- **Writes are version-checked.** An update names the version it read; `update ... where id = $1 and user_id = $2 and version = $3` changes zero rows if someone got there first, which is reported as a conflict.
- **Pagination is by cursor.** The cursor encodes `(created_at, id)`. Unlike `offset`, it stays correct while rows are being added.

### REST

| Method and path | Purpose | Notable responses |
| :--- | :--- | :--- |
| `GET /api/todos?status=open&cursor=` | List | `200` with `items` and `nextCursor` |
| `POST /api/todos` | Create | `201`, or `409` if the `id` exists |
| `GET /api/todos/{id}` | Read one | `200` with an `ETag`, or `404` |
| `PATCH /api/todos/{id}` | Edit, complete, reopen | `If-Match` required; `412` on a stale version |
| `DELETE /api/todos/{id}` | Delete | `204`, or `404` |

Errors use one shape, [Problem Details](https://www.rfc-editor.org/rfc/rfc9457) (RFC 9457). The OpenAPI document is the contract, and CI fails if responses do not match it.

### GraphQL

```graphql
type Todo {
  id: ID!
  title: String!
  notes: String!
  completedAt: String
  version: Int!
}

type TodoConnection {
  items: [Todo!]!
  nextCursor: String
}

enum TodoStatus {
  OPEN
  DONE
}

input CreateTodoInput {
  id: ID!
  title: String!
  notes: String
}

input UpdateTodoInput {
  title: String
  notes: String
  completed: Boolean
}

type Query {
  todos(status: TodoStatus, cursor: String, limit: Int = 20): TodoConnection!
  todo(id: ID!): Todo
}

type Mutation {
  createTodo(input: CreateTodoInput!): Todo!
  updateTodo(id: ID!, expectedVersion: Int!, input: UpdateTodoInput!): Todo!
  deleteTodo(id: ID!): Boolean!
}
```

Cap `limit` and query depth. One endpoint that accepts arbitrary queries is also one endpoint that accepts arbitrarily expensive ones.

## Identity

- Hash passwords with Argon2id, following the [OWASP password storage advice](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html).
- On sign-in, issue a random session token in an `HttpOnly`, `Secure`, `SameSite=Lax` cookie and store only its hash. Sign-out deletes the row.
- On state-changing requests, check the `Origin` header as a second defence against cross-site request forgery.
- Rate-limit sign-in and registration at Nginx.

Server-side sessions are chosen over self-contained tokens because revoking one is a `delete`.

## Testing

| Level | What it proves | How |
| :--- | :--- | :--- |
| Unit | Domain rules: validation, ownership, version conflicts | Jest, no I/O |
| Integration | SQL and migrations behave | Jest against a real PostgreSQL container |
| Contract | REST and GraphQL match their schemas and each other | The same scenarios run through both |
| End to end | Sign up, add, complete, delete | A browser driving the Compose stack |

Mocking the database would hide exactly the bugs the integration level exists to catch.

## Running it

Docker Compose defines `nginx`, `web`, `identity`, `rest`, `graphql`, `postgres` and a one-off `migrate` job that must succeed before the services start. Only Nginx publishes a port. Secrets come from the environment and never live in the image.

## Open questions

- Are two APIs worth their upkeep once the comparison has been made?
- Should identity stay a separate service, or be a module until something forces the split?
- What would offline editing change? Version checks would no longer be enough; conflicts would need merging.
