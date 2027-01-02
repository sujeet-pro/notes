---
title: Design an Email System
description: "Designing a Gmail-scale email service: SMTP pipelines, SPF, DKIM and DMARC, spam filtering, delivery queues and retries, conversation threading and full-text search over billions of daily messages."
date: 2026-08-10
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", architecture, "distributed-systems"]
---
# Design an Email System

A system design for a Gmail- or Outlook-scale email service. This article walks through the four interlocking problems email infrastructure has to solve at internet scale — reliable [SMTP](https://datatracker.ietf.org/doc/html/rfc5321) delivery, sender authentication ([SPF](https://datatracker.ietf.org/doc/html/rfc7208) + [DKIM](https://datatracker.ietf.org/doc/html/rfc6376) + [DMARC](https://datatracker.ietf.org/doc/html/rfc9989)), spam filtering that catches more than 99.9% of spam while misfiling under 0.01% of real mail, and sub-second full-text search over years of message history — and shows the trade-offs that fall out of each.

```mermaid
%% Diagram: High-level architecture with separate inbound and outbound paths
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENTS["Clients\nWeb / Mobile / Desktop"]
    EDGE["Edge"]
    MX["MX"]
    AUTH["SPF/DKIM/DMARC"]
    SPAM["Spam"]
    ROUTE["Router"]
    SUBMIT["Submit"]
    QUEUE["Queue"]
    MTA["MTA"]
    API["API"]
    MAILBOX["Mailbox"]
    SEARCH["Search"]
    THREAD["Thread"]
    LABEL["Label"]
    META[(PG)]
    MSG[(Cassandra)]
    IDX[(ES)]
    BLOB["S3"]
    CACHE["Redis"]

    CLIENTS --> EDGE --> API
    CLIENTS -->|IMAP| MAILBOX
    CLIENTS -->|SMTP| SUBMIT
    MX --> AUTH --> SPAM --> ROUTE --> MAILBOX
    SUBMIT --> QUEUE --> MTA
    API --> MAILBOX
    API --> SEARCH
    API --> THREAD
    API --> LABEL
    MAILBOX --> META
    MAILBOX --> MSG
    MAILBOX --> BLOB
    SEARCH --> IDX
    MAILBOX --> CACHE
```

*Inbound (MX → auth → spam → router → mailbox) and outbound (submit → queue → MTA) paths run independently and share the metadata, message, search, attachment, and cache tiers.*
## Key decisions

| Decision         | Choice                         | Rationale                                           |
| ---------------- | ------------------------------ | --------------------------------------------------- |
| Inbound protocol | SMTP (RFC 5321)                | Universal standard, store-and-forward resilience    |
| Message format   | MIME (RFC 2045–2049)           | Multipart bodies, 7-bit-safe encoding, attachments  |
| Client access    | IMAP + JMAP + REST + POP3      | JMAP for new clients, IMAP for desktop, REST for web and mobile, POP3 as a compatibility shim |
| Authentication   | SPF + DKIM + DMARC             | Defence in depth: server authorisation, content signature, domain policy |
| Spam filtering   | Reputation + rules + ML        | No single signal meets the false-positive target    |
| Message storage  | Wide-column DB + object store  | Time-ordered access per mailbox; large, cold data is cheaper as objects |
| Search           | Inverted index, per mailbox    | Every query is scoped to one user                   |
| Threading        | RFC 5322 headers + heuristics  | `References` header for the chain, subject fallback |

The trade-offs that come with them:

- Store-and-forward adds seconds to minutes of latency but makes delivery reliable.
- Per-message content analysis costs CPU but misfiles less mail than blocking by IP alone.
- Denormalised message storage costs extra writes to make mailbox listing fast.
- The search index lags the mailbox by seconds in exchange for write throughput.

## Requirements

### Functional Requirements

| Requirement                   | Priority | Notes                               |
| ----------------------------- | -------- | ----------------------------------- |
| Send emails (SMTP submission) | Core     | Authenticated sending via port 587  |
| Receive emails (SMTP inbound) | Core     | Accept mail for hosted domains      |
| Web/mobile mailbox access     | Core     | REST API for modern clients         |
| IMAP access                   | Core     | Desktop client compatibility        |
| Spam filtering                | Core     | Block spam, phishing, malware       |
| Email authentication          | Core     | SPF, DKIM, DMARC validation         |
| Full-text search              | Core     | Search body, subject, participants  |
| Conversation threading        | Core     | Group related messages              |
| Labels/folders                | Core     | User organization                   |
| Attachments                   | Core     | Store and retrieve file attachments |
| Scheduled send                | Extended | Send at specified future time       |
| Undo send                     | Extended | Brief cancellation window           |

### Non-Functional Requirements

| Requirement          | Target           | Rationale                                                 |
| -------------------- | ---------------- | --------------------------------------------------------- |
| Availability         | 99.99% (4 nines) | Email is critical communication; 52 min/year downtime max |
| Delivery latency     | p99 < 30 seconds | User expectation for "instant" delivery                   |
| Search latency       | p99 < 500ms      | Real-time search experience                               |
| Mailbox list latency | p99 < 100ms      | Responsive UI on folder open                              |
| Spam detection rate  | > 99.9%          | Unusable inbox without effective filtering                |
| False positive rate  | < 0.01%          | Legitimate mail must not be blocked                       |
| Message durability   | 99.9999%         | No email should ever be lost                              |
| Retention            | 15+ years        | Long-term archival for compliance                         |

### Scale Estimation

**Users:**

- Monthly Active Users (MAU): 500M
- Daily Active Users (DAU): 200M (40% of MAU)
- Mailboxes: 500M (1 per user)

**Traffic (inbound + outbound):**

- Messages per user per day: 40 received, 10 sent
- Daily inbound: 500M × 40 = 20B messages/day
- Daily outbound: 200M × 10 = 2B messages/day
- Peak messages per second: 20B / 86400 × 3 (peak multiplier) = ~700K msgs/sec inbound

**Storage:**

- Average message size: 75KB (body + headers, excluding attachments)
- Average attachment size: 500KB (only 20% of messages have attachments)
- Daily message storage: 20B × 75KB = 1.5PB/day
- Daily attachment storage: 20B × 0.2 × 500KB = 2PB/day
- 15-year retention: ~20EB (with 3:1 compression, ~6.5EB)

**Search index:**

- Index size: ~20% of message storage (text extraction)
- Daily index growth: ~300TB

## Choosing an architecture

### Path A: Monolithic MTA (Traditional)

**Best when:**

- Smaller scale (< 1M mailboxes)
- On-premises deployment
- Simpler operations preferred
- Standard email features sufficient

**Architecture:**

```mermaid
%% Diagram: Path A — Monolithic MTA
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    SMTP["SMTP<br/>(Postfix/Exim)"] --> FILTER["SpamAssassin"]
    FILTER --> STORE["Dovecot<br/>(IMAP + Storage)"]
    STORE --> FS["Local Filesystem<br/>(Maildir)"]
```

*Path A: a single host runs SMTP receive, content filter and IMAP store on a local file system.*

**Key characteristics:**

- Single MTA handles sending, receiving, storage
- File-based storage (Maildir or mbox format)
- Local spam filtering with SpamAssassin
- IMAP server (Dovecot) for client access

**Trade-offs:**

- ✅ Simple deployment and operations
- ✅ Mature, well-understood stack
- ✅ Low infrastructure cost
- ❌ Bounded by one server's disk and CPU
- ❌ No built-in redundancy
- ❌ Limited search capabilities
- ❌ Manual spam rule updates

**Real-world example:** Traditional enterprise mail servers, small hosting providers, self-hosted mail (Mail-in-a-Box, Mailcow).

### Path B: Microservices with Shared Storage (Cloud-Native)

**Best when:**

- Large scale (10M+ mailboxes)
- Cloud deployment
- Need for advanced features (smart compose, nudges)
- Global distribution required

**Architecture:**

```mermaid
%% Diagram: Path B, cloud-native services
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Ingest
        MX1["MX Pool"]
        SPAM["Spam Service"]
    end

    subgraph Services
        API["API Gateway"]
        MAIL["Mailbox Service"]
        SRCH["Search Service"]
        SEND["Send Service"]
    end

    subgraph Storage
        DB[(Distributed DB)]
        IDX["Search Index"]
        BLOB["Object Store"]
    end

    MX1 --> SPAM --> MAIL
    API --> MAIL & SRCH & SEND
    MAIL --> DB & BLOB
    SRCH --> IDX
    SEND --> MX1
```

*Path B: ingest, spam, mailbox, search and send each run as their own service over shared distributed storage.*

**Key characteristics:**

- Separate services for ingestion, storage, search, sending
- Distributed database for messages (Cassandra, Bigtable)
- Dedicated search cluster (Elasticsearch)
- Object storage for attachments
- ML-based spam filtering

**Trade-offs:**

- ✅ Horizontal scaling to billions of mailboxes
- ✅ Independent service scaling
- ✅ Advanced ML features possible
- ✅ Multi-region deployment
- ❌ Complex operations
- ❌ Higher infrastructure cost
- ❌ Eventual consistency challenges

**Real-world example:** Gmail (Google [lists it among the services Spanner supports](https://cloud.google.com/blog/products/databases/announcing-cloud-spanner-price-performance-updates)), Outlook.com (Exchange Online + Azure), [Fastmail](https://www.fastmail.com/help/articles/1500000278242/) (custom Cyrus-derived stack).

### Path C: Hybrid with ESP Integration

**Best when:**

- Need transactional + marketing email
- Deliverability is critical concern
- Limited email infrastructure expertise
- Variable sending volumes

**Architecture:**

```mermaid
%% Diagram: Path C — Hybrid with ESP
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    APP["Application"] --> ESP["Email Service Provider<br/>(SendGrid, Mailgun)"]
    ESP --> RECIP["Recipient MTAs"]

    MX["Inbound MX"] --> WEBHOOK["Webhook Handler"]
    WEBHOOK --> APP
```

*Path C: outbound is delegated to an ESP for deliverability and reputation; inbound arrives as a webhook from an MX provider.*

**Key characteristics:**

- Outbound via ESP (managed deliverability)
- Inbound via webhooks or forwarding
- ESP handles reputation, authentication, compliance
- Application focuses on business logic

**Trade-offs:**

- ✅ Managed deliverability and reputation
- ✅ Built-in analytics and tracking
- ✅ No MTA operations burden
- ✅ Elastic scaling
- ❌ Per-message cost at scale
- ❌ Less control over delivery timing
- ❌ Vendor lock-in concerns
- ❌ Limited for receiving mail

**Real-world example:** SaaS applications using SendGrid/Mailgun for transactional email, marketing platforms using dedicated ESPs.

### Path Comparison

| Factor                 | Monolithic          | Microservices      | Hybrid/ESP |
| ---------------------- | ------------------- | ------------------ | ---------- |
| Scale                  | < 1M mailboxes      | Billions           | Variable   |
| Complexity             | Low                 | High               | Medium     |
| Cost at scale          | Lower               | Higher             | Highest    |
| Deliverability control | Full                | Full               | Delegated  |
| Feature velocity       | Slow                | Fast               | Medium     |
| Ops burden             | Medium              | High               | Low        |
| Examples               | Enterprise Exchange | Gmail, Outlook.com | SaaS apps  |

The rest of this note designs **Path B**. It is the shape of the large providers, it exposes the scale problems peculiar to email (spam, threading, search), and it covers both receiving and sending.

## High-Level Design

### Inbound Mail Flow

When an external server sends mail to your domain, the receive path runs as a sequence of cheap-to-expensive checks. Reject as early as possible — at connect, `MAIL FROM`, and `RCPT TO` — so the body never lands for traffic you can already classify.

```mermaid
%% Diagram: Inbound mail pipeline (block flow)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CONN["TCP :25<br/>STARTTLS"] --> ENV["Envelope phase<br/>EHLO / MAIL FROM<br/>/ RCPT TO"]
    ENV -->|reject early| EARLY["5xx at<br/>RCPT TO"]
    ENV --> RATE["Rate / reputation<br/>per IP, ASN, domain"]
    RATE --> DATA["DATA<br/>(message body)"]
    DATA --> AUTH["SPF + DKIM<br/>+ DMARC<br/>(see auth flow)"]
    AUTH --> ARC["Validate ARC chain<br/>(if forwarded)"]
    ARC --> ACCEPT["Persist, then<br/>250 OK"]
    ACCEPT --> SPAM["Spam pipeline"]
    SPAM --> ROUTE{"Route by<br/>verdict"}
    ROUTE -->|Inbox| INBOX[("Mailbox store<br/>+ search index")]
    ROUTE -->|Quarantine| QUAR[("Spam folder")]
    ROUTE -->|Discard| DISCARD["Discard<br/>(high-confidence<br/>abuse only)"]
    INBOX --> PUSH["JMAP push /<br/>IMAP IDLE notify"]
```

*Cheap stages run first, with early rejection at the envelope. After acceptance, spam is quarantined (or, rarely, discarded), never bounced.*

The same pipeline as a sequence, showing which SMTP reply happens when:

```mermaid
%% Diagram: Inbound SMTP transaction and asynchronous processing
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant S as Sender
    participant MX
    participant A as Auth
    participant Q as Durable queue
    participant SP as Spam
    participant M as Mailbox

    S->>MX: EHLO, MAIL FROM
    MX->>A: rate limit, SPF
    S->>MX: RCPT TO
    MX-->>S: 250 OK (or 550 unknown user)
    S->>MX: DATA
    MX->>A: DKIM, DMARC
    A-->>MX: results
    MX->>Q: persist raw message
    Q-->>MX: durably stored
    MX-->>S: 250 OK (or 4xx / 5xx)
    Q->>SP: analyse
    SP-->>Q: verdict
    Q->>M: store in Inbox or Spam, then index
```

*The sender gets `250 OK` only after the raw message is durably stored. Classification and delivery to the mailbox happen afterwards.*

**MX Server responsibilities:**

1. **Connection handling**: Accept SMTP connections, enforce rate limits
2. **Recipient validation**: Verify mailbox exists before accepting
3. **Authentication checks**: SPF, DKIM, DMARC validation
4. **Spam scoring**: Pass to spam filter, act on classification
5. **Durable hand-off**: Persist before acknowledging; if that fails, answer 4xx so the sender retries

#### Accept-then-filter, and where to reject

Content classification can be slow, so this design accepts at `DATA` and classifies afterwards. Once you have replied `250 OK` you own the message: bouncing it later sends a non-delivery report to an envelope sender that spammers routinely forge, which floods innocent third parties — the [backscatter](https://en.wikipedia.org/wiki/Backscatter_(email)) problem. So spam detected after acceptance goes to the spam folder or quarantine, never back as a bounce. A 5xx during the SMTP session does not make your server generate a report, so it is preferable whenever a verdict is ready in time. [RFC 5321 §6.2](https://datatracker.ietf.org/doc/html/rfc5321#section-6.2) warns that silently dropping mail is "extremely dangerous" and should be considered only with very high confidence that the message is fraudulent or otherwise inappropriate. Reject as much as possible *before* the message body lands — at connect, `MAIL FROM`, and `RCPT TO`.

### Outbound Mail Flow

When a user sends an email, the submission API acknowledges synchronously and the heavy lifting (signing, DNS, TLS, retries) happens asynchronously off a per-domain queue.

```mermaid
%% Diagram: Outbound send pipeline (block flow)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    SUBMIT["Submission<br/>(API / port 587<br/>RFC 6409)"] --> POLICY["Per-tenant<br/>policy + quota"]
    POLICY --> SIGN["DKIM signer<br/>oversign From,<br/>2048-bit RSA"]
    SIGN --> QUEUE[("Outbound queue<br/>partition by<br/>recipient domain")]
    QUEUE --> RESOLVE["MX + TLSA<br/>+ MTA-STS<br/>policy lookup"]
    RESOLVE --> POOL["Connection pool<br/>per destination"]
    POOL --> DELIVER{"SMTP<br/>response"}
    DELIVER -->|2xx| OK["Mark delivered<br/>store DSN"]
    DELIVER -->|4xx| BACK["Backoff +<br/>requeue"]
    DELIVER -->|5xx| BOUNCE["Generate bounce<br/>(NDR / DSN)"]
    BACK --> QUEUE
    BOUNCE --> SUPPRESS["Suppression list<br/>+ FBL feedback"]
```

*The queue is partitioned by recipient domain so connection pooling, retries and reputation are scoped per destination.*

**Outbound MTA responsibilities:**

1. **DKIM signing**: Cryptographically sign message for authentication
2. **MX resolution**: Look up recipient mail servers
3. **Connection pooling**: Reuse connections to frequent destinations
4. **Retry management**: Exponential backoff for temporary failures
5. **Bounce handling**: Process permanent failures, notify sender

#### Scheduled send and undo

Both are the same feature: a message sits in the outbound store with a "not before" time and can be cancelled until a worker claims it. "Undo send" is a scheduled send a few seconds in the future. Nothing can be recalled once the recipient's server has answered `250`.

### Mailbox Service

Handles message storage, retrieval, and organization:

**Key operations:**

| Operation     | Description            | Access Pattern                   |
| ------------- | ---------------------- | -------------------------------- |
| List messages | Get messages in folder | Range query by folder + date     |
| Get message   | Retrieve full message  | Point lookup by message_id       |
| Move/label    | Organize messages      | Update metadata                  |
| Delete        | Remove message         | Soft delete (trash), hard delete |
| Search        | Full-text query        | Search index query               |
| Sync          | IMAP/API delta sync    | Cursor-based pagination          |

**State per message:**

```typescript
interface EmailMessage {
  messageId: string // RFC 5322 Message-ID: sender-supplied, so not guaranteed unique
  internalId: string // System-assigned UUID
  mailboxId: string // Owner's mailbox
  threadId: string // Conversation grouping

  // Headers (denormalized for queries)
  from: EmailAddress
  to: EmailAddress[]
  cc: EmailAddress[]
  subject: string
  date: Date // From Date header
  receivedAt: Date // Server receive time

  // Threading headers
  inReplyTo?: string // Message-ID of parent
  references: string[] // Full ancestor chain

  // Content
  bodyText?: string // Plain text version
  bodyHtml?: string // HTML version
  snippet: string // First 200 chars for preview

  // Organization
  labels: string[] // User labels (INBOX, SENT, custom)
  isRead: boolean
  isStarred: boolean

  // Metadata
  sizeBytes: number
  hasAttachments: boolean
  attachments: AttachmentRef[]

  // Spam/security
  spamScore: number
  authenticationResults: AuthResult
}

interface AttachmentRef {
  attachmentId: string
  filename: string
  contentType: string
  sizeBytes: number
  storageUrl: string // S3/GCS URL
}
```

### MIME Body Model

Every non-trivial message is a [MIME](https://datatracker.ietf.org/doc/html/rfc2045) tree, not a flat string. The receive pipeline parses headers per [RFC 5322](https://datatracker.ietf.org/doc/html/rfc5322), then walks the body per RFC 2045–2049: `multipart/alternative` (text + HTML siblings), `multipart/mixed` (body + attachments), `multipart/related` (HTML + inline `cid:` references), and `multipart/signed` / `multipart/encrypted` for S/MIME. Header values that hold non-ASCII text (e.g. a Japanese display name in `From:`) use [RFC 2047](https://datatracker.ietf.org/doc/html/rfc2047) encoded-word form (`=?UTF-8?B?...?=`); decode at parse time and store the canonical UTF-8 form, never the raw header. Two operational rules fall out of the MIME model:

- **Pick the renderable part on read, not on write.** Store the full MIME tree (or the raw RFC 822 stream plus a parsed index); let the client decide between `text/plain` and `text/html`. Lossy normalization at write time breaks reply quoting and signature verification.
- **Canonicalize a copy before scoring, not the original.** Many spam variants exploit ambiguous boundaries or `quoted-printable` ↔ `base64` differences; decode them into a canonical form for the classifier and keep the raw bytes intact, since DKIM signatures are computed over them.

### Search Service

Full-text search across all message content:

**Index structure:**

```typescript
interface SearchDocument {
  messageId: string
  mailboxId: string // Partition key for isolation
  threadId: string

  // Searchable fields
  from: string // Tokenized email + name
  to: string[]
  cc: string[]
  subject: string // Tokenized
  body: string // Full-text, tokenized
  attachmentNames: string[]

  // Filterable fields
  labels: string[]
  date: Date
  hasAttachment: boolean
  isRead: boolean
  isStarred: boolean

  // Spam fields
  spamScore: number
}
```

**Query capabilities:**

- Full-text: `"quarterly report"` (phrase match)
- Field-specific: `from:alice@example.com`
- Boolean: `from:alice AND has:attachment`
- Date range: `after:2024/01/01 before:2024/06/01`
- Labels: `label:work -label:newsletters`

### Threading Service

Groups related messages into conversations:

**Algorithm (priority order):**

1. **`References` header** ([RFC 5322 §3.6.4](https://datatracker.ietf.org/doc/html/rfc5322#section-3.6.4)) — full Message-ID chain of all ancestors; oldest first. Walk newest-to-oldest so an out-of-order reply still anchors to the closest known ancestor.
2. **`In-Reply-To` header** — direct parent Message-ID; useful when `References` is missing or truncated.
3. **Subject matching** — same normalized subject (strip `Re:`/`Fwd:`/`Aw:`/`Sv:` prefixes) within a bounded time window.
4. **Participant overlap** — same sender/recipient set within a similar timeframe; a good defence against subject collisions across unrelated threads.

The classic reference is [Jamie Zawinski's message threading write-up](https://www.jwz.org/doc/threading.html), which the `REFERENCES` algorithm of IMAP `THREAD` ([RFC 5256](https://datatracker.ietf.org/doc/html/rfc5256)) builds on.

**Threading data model:**

```typescript
interface Thread {
  threadId: string
  mailboxId: string

  // Aggregated from messages
  subject: string // From most recent message
  snippet: string // From most recent message
  participants: EmailAddress[] // Union of all From/To/Cc

  // Message list
  messageIds: string[] // Ordered by date
  messageCount: number

  // Thread-level flags
  hasUnread: boolean
  isStarred: boolean // Any message starred
  labels: string[] // Union of all labels

  // Timestamps
  oldestMessageDate: Date
  newestMessageDate: Date
}
```

**Edge cases:**

- **Orphaned replies**: A message references an unknown Message-ID → create a thread and record the missing ID against it, so the parent joins when it arrives
- **Subject collision**: Different conversations with same subject → use timing + participants to disambiguate
- **Long threads**: Threads with 100+ messages → paginate message list

## API Design

### REST API

#### List Messages

**Endpoint:** `GET /api/v1/mailboxes/{mailboxId}/messages`

**Query parameters:**

| Parameter     | Type     | Description                       |
| ------------- | -------- | --------------------------------- |
| `labelIds`    | string[] | Filter by labels (default: INBOX) |
| `q`           | string   | Search query                      |
| `maxResults`  | int      | Page size (default: 50, max: 500) |
| `pageToken`   | string   | Cursor for pagination             |
| `includeSpam` | bool     | Include spam folder               |

**Response (200 OK):**

```json
{
  "messages": [
    {
      "id": "msg_abc123",
      "threadId": "thread_xyz789",
      "labelIds": ["INBOX", "IMPORTANT"],
      "snippet": "Hi team, please review the Q4 report...",
      "from": {
        "email": "alice@example.com",
        "name": "Alice Smith"
      },
      "to": [{ "email": "bob@example.com", "name": "Bob Jones" }],
      "subject": "Q4 Report Review",
      "date": "2024-12-15T10:30:00Z",
      "isRead": false,
      "isStarred": false,
      "hasAttachments": true,
      "sizeBytes": 125000
    }
  ],
  "nextPageToken": "cursor_def456",
  "resultSizeEstimate": 1250
}
```

#### Get Full Message

**Endpoint:** `GET /api/v1/messages/{messageId}`

**Query parameters:**

| Parameter | Type | Description                          |
| --------- | ---- | ------------------------------------ |
| `format`  | enum | `minimal`, `metadata`, `full`, `raw` |

**Response (200 OK, format=full):**

```json
{
  "id": "msg_abc123",
  "threadId": "thread_xyz789",
  "labelIds": ["INBOX", "IMPORTANT"],
  "headers": {
    "from": "Alice Smith <alice@example.com>",
    "to": "Bob Jones <bob@example.com>",
    "subject": "Q4 Report Review",
    "date": "Sun, 15 Dec 2024 10:30:00 -0800",
    "message-id": "<unique-id@example.com>",
    "in-reply-to": "<parent-id@example.com>",
    "references": "<grandparent@example.com> <parent-id@example.com>"
  },
  "body": {
    "text": "Hi team,\n\nPlease review the attached Q4 report...",
    "html": "<html><body><p>Hi team,</p>..."
  },
  "attachments": [
    {
      "id": "att_file123",
      "filename": "Q4-Report.pdf",
      "mimeType": "application/pdf",
      "size": 2500000
    }
  ],
  "authentication": {
    "spf": "pass",
    "dkim": "pass",
    "dmarc": "pass"
  }
}
```

#### Send Message

**Endpoint:** `POST /api/v1/messages/send`

**Request:**

```json
{
  "to": [{ "email": "bob@example.com", "name": "Bob Jones" }],
  "cc": [],
  "bcc": [],
  "subject": "Project Update",
  "body": {
    "text": "Hi Bob,\n\nHere's the update you requested...",
    "html": "<p>Hi Bob,</p><p>Here's the update you requested...</p>"
  },
  "attachments": [
    {
      "filename": "update.pdf",
      "mimeType": "application/pdf",
      "content": "base64-encoded-content"
    }
  ],
  "replyTo": "msg_parent123",
  "scheduledAt": null
}
```

**Response (202 Accepted):**

```json
{
  "id": "msg_new789",
  "threadId": "thread_xyz789",
  "labelIds": ["SENT"],
  "status": "queued"
}
```

#### Search Messages

**Endpoint:** `GET /api/v1/mailboxes/{mailboxId}/messages?q={query}`

**Query examples:**

- `from:alice@example.com` - From specific sender
- `"quarterly report"` - Phrase match
- `has:attachment larger:5M` - With attachment > 5MB
- `after:2024/01/01 before:2024/06/30` - Date range
- `in:inbox is:unread` - Inbox, unread only

**Response:** Same format as List Messages.

#### Download Attachment

**Endpoint:** `GET /api/v1/messages/{messageId}/attachments/{attachmentId}`

**Response:** Redirects to signed URL (S3/GCS presigned URL, 15-minute expiry).

### Error Responses

| Code | Error                  | When                          |
| ---- | ---------------------- | ----------------------------- |
| 400  | `INVALID_REQUEST`      | Malformed request body        |
| 401  | `UNAUTHORIZED`         | Invalid or expired token      |
| 403  | `FORBIDDEN`            | No access to mailbox          |
| 404  | `NOT_FOUND`            | Message/mailbox doesn't exist |
| 413  | `ATTACHMENT_TOO_LARGE` | Attachment exceeds 25MB limit |
| 429  | `RATE_LIMITED`         | Too many requests             |
| 503  | `SERVICE_UNAVAILABLE`  | Temporary outage              |

**Rate limits:**

| Operation    | Limit          | Window     |
| ------------ | -------------- | ---------- |
| Send         | 500 messages   | per day    |
| Send (paid)  | 2,000 messages | per day    |
| API requests | 1,000 requests | per minute |
| Search       | 100 queries    | per minute |

### IMAP and JMAP Protocol Support

For legacy desktop client compatibility, expose standard IMAP ([RFC 3501](https://datatracker.ietf.org/doc/html/rfc3501); IMAP4rev2 is [RFC 9051](https://datatracker.ietf.org/doc/html/rfc9051)). For new clients, [JMAP](https://jmap.io) ([RFC 8620](https://datatracker.ietf.org/doc/html/rfc8620) core, [RFC 8621](https://datatracker.ietf.org/doc/html/rfc8621) for mail) is the modern HTTP/JSON alternative — batched requests, push via EventSource or push subscriptions (WebSocket via [RFC 8887](https://datatracker.ietf.org/doc/html/rfc8887)), no persistent IMAP connection — and is what new mailbox APIs should target alongside (or instead of) IMAP. Fastmail runs JMAP in production, and [Apache James](https://james.apache.org/) implements it.

[POP3](https://datatracker.ietf.org/doc/html/rfc1939) is the third client-access protocol still in the wild. It is a download-and-(optionally-)delete protocol with no folder model, no server-side flags, and no concurrent-session semantics — fine for single-device download workflows but unable to express anything modern clients expect. Many providers still keep a POP3 endpoint on port 995 (POP3S) for long-tail clients while steering new ones to IMAP or JMAP. Treat POP3 as a compatibility shim: same auth backend, same mailbox store, much smaller command surface (`USER`, `PASS`, `STAT`, `LIST`, `RETR`, `DELE`, `QUIT`).

**Supported commands:**

| Command   | Description                                  |
| --------- | -------------------------------------------- |
| `LOGIN`   | Authenticate with username/password or OAuth |
| `SELECT`  | Open mailbox/folder                          |
| `SEARCH`  | Server-side search                           |
| `FETCH`   | Retrieve message(s)                          |
| `STORE`   | Update flags (read, starred, deleted)        |
| `COPY`    | Copy to another folder                       |
| `EXPUNGE` | Permanently delete                           |
| `IDLE`    | Push notifications (RFC 2177)                |

**IMAP-to-API mapping:**

- IMAP folder → API label
- IMAP flags → API `isRead`, `isStarred`, labels
- IMAP UID → **not** the message ID. [RFC 9051 §2.3.1.1](https://www.rfc-editor.org/rfc/rfc9051.html) requires a 32-bit number that is strictly ascending within a folder. Keep a per-folder counter and a UID → message ID table; a message with two labels has two UIDs. If the table is ever rebuilt, change the folder's `UIDVALIDITY` so clients discard their caches.

## Data Modeling

### Message Storage (Cassandra)

**Table design for time-series mailbox access:**

```sql
-- Messages by mailbox and date (primary access pattern)
CREATE TABLE messages_by_mailbox (
    mailbox_id UUID,
    label_id TEXT,
    received_at TIMESTAMP,
    message_id UUID,
    thread_id UUID,
    from_email TEXT,
    from_name TEXT,
    subject TEXT,
    snippet TEXT,
    is_read BOOLEAN,
    is_starred BOOLEAN,
    has_attachments BOOLEAN,
    size_bytes INT,
    PRIMARY KEY ((mailbox_id, label_id), received_at, message_id)
) WITH CLUSTERING ORDER BY (received_at DESC, message_id ASC);

-- Full message content (point lookup)
CREATE TABLE messages (
    message_id UUID PRIMARY KEY,
    mailbox_id UUID,
    thread_id UUID,
    raw_headers TEXT,
    body_text TEXT,              -- parsed bodies of recent, small messages
    body_html TEXT,
    raw_key TEXT,                -- raw MIME in the object store
    attachments LIST<FROZEN<attachment>>,
    authentication_results MAP<TEXT, TEXT>,
    spam_score FLOAT,
    created_at TIMESTAMP
);

-- Thread aggregation
CREATE TABLE threads_by_mailbox (
    mailbox_id UUID,
    label_id TEXT,
    newest_message_at TIMESTAMP,
    thread_id UUID,
    subject TEXT,
    snippet TEXT,
    message_count INT,
    participant_emails SET<TEXT>,
    has_unread BOOLEAN,
    PRIMARY KEY ((mailbox_id, label_id), newest_message_at, thread_id)
) WITH CLUSTERING ORDER BY (newest_message_at DESC, thread_id ASC);
```

**Why Cassandra:**

- Time-series optimized (messages ordered by date)
- Partition per mailbox+label enables efficient folder queries
- Linear horizontal scaling
- Tunable consistency (eventual OK for reads, quorum for writes)

**Partition sizing:**

- Target: < 100MB per partition
- Heavy mailboxes: Partition by (mailbox_id, label_id, month) to bound growth
- Typical mailbox: 10K messages × 1KB metadata = 10MB per label partition

**What the schema makes expensive:**

- A message is copied once per label, so marking it read updates several rows.
- `newest_message_at` is a clustering key, so a new reply cannot update a thread row in place: delete the old row and insert a new one. Busy threads leave tombstones that slow reads until compaction removes them.

### User and Label Metadata (PostgreSQL)

Hundreds of millions of users do not fit one primary: shard these tables by user or mailbox.

```sql
CREATE TABLE users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) UNIQUE NOT NULL,
    display_name VARCHAR(100),
    password_hash VARCHAR(255),
    created_at TIMESTAMPTZ DEFAULT NOW(),
    last_login_at TIMESTAMPTZ,
    settings JSONB DEFAULT '{}'
);

CREATE TABLE mailboxes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES users(id) ON DELETE CASCADE,
    email_address VARCHAR(255) UNIQUE NOT NULL,
    storage_quota_bytes BIGINT DEFAULT 15000000000,  -- 15GB default
    storage_used_bytes BIGINT DEFAULT 0,
    message_count INT DEFAULT 0,
    created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE labels (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    mailbox_id UUID REFERENCES mailboxes(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    type VARCHAR(20) DEFAULT 'user',  -- 'system' or 'user'
    color VARCHAR(7),                  -- Hex color for UI
    message_count INT DEFAULT 0,
    unread_count INT DEFAULT 0,
    UNIQUE(mailbox_id, name)
);

-- System labels created per mailbox: INBOX, SENT, DRAFTS, SPAM, TRASH, ALL
CREATE INDEX idx_labels_mailbox ON labels(mailbox_id);
```

### Attachment Storage (S3/GCS)

**Storage path convention:**

```text
s3://email-attachments/{mailbox_id}/{year}/{month}/{message_id}/{attachment_id}/{filename}
```

**Metadata in database:**

```sql
CREATE TABLE attachments (
    id UUID PRIMARY KEY,
    message_id UUID NOT NULL,
    filename VARCHAR(255) NOT NULL,
    content_type VARCHAR(100),
    size_bytes BIGINT,
    storage_bucket VARCHAR(100),
    storage_key TEXT,
    checksum_sha256 VARCHAR(64),
    scanned_at TIMESTAMPTZ,
    scan_result VARCHAR(20)  -- 'clean', 'malware', 'pending'
);
```

**Lifecycle rules:**

- Trash attachments: Delete after 30 days
- Spam attachments: Delete after 7 days
- Regular attachments: Keep until message deleted

### Search Index (Elasticsearch)

**Index mapping:**

```json
{
  "mappings": {
    "properties": {
      "message_id": { "type": "keyword" },
      "mailbox_id": { "type": "keyword" },
      "thread_id": { "type": "keyword" },
      "from_email": { "type": "keyword" },
      "from_name": { "type": "text" },
      "to_emails": { "type": "keyword" },
      "to_names": { "type": "text" },
      "cc_emails": { "type": "keyword" },
      "subject": {
        "type": "text",
        "analyzer": "email_analyzer"
      },
      "body": {
        "type": "text",
        "analyzer": "email_analyzer"
      },
      "attachment_names": { "type": "text" },
      "labels": { "type": "keyword" },
      "date": { "type": "date" },
      "size_bytes": { "type": "long" },
      "has_attachment": { "type": "boolean" },
      "is_read": { "type": "boolean" },
      "is_starred": { "type": "boolean" }
    }
  },
  "settings": {
    "analysis": {
      "filter": {
        "email_parts": {
          "type": "pattern_capture",
          "preserve_original": true,
          "patterns": ["([^@]+)", "@(.+)"]
        }
      },
      "analyzer": {
        "email_analyzer": {
          "type": "custom",
          "tokenizer": "uax_url_email",
          "filter": ["email_parts", "lowercase", "unique"]
        }
      }
    }
  }
}
```

The analyzer keeps each address whole and also indexes its local part and domain, following the [pattern capture](https://www.elastic.co/docs/reference/text-analysis/analysis-pattern-capture-tokenfilter) filter documentation.

**Per-mailbox routing:**

- Route documents by mailbox_id so a query hits one shard
- Keep shards at 10–50 GB, [Elastic's guidance](https://www.elastic.co/docs/deploy-manage/production-guidance/optimize-performance/size-shards): at about 15 KB of index per message that is roughly 1–3 million messages per shard
- Heavy users: Dedicated index with multiple shards

**Inverted index mechanics (Lucene/Elastic).** Elasticsearch is a distributed wrapper around [Apache Lucene](https://lucene.apache.org/core/) — every "shard" is a Lucene index made of immutable [segments](https://lucene.apache.org/core/9_0_0/core/org/apache/lucene/codecs/lucene90/package-summary.html). Writes append to an in-memory buffer and a translog; a [`refresh`](https://www.elastic.co/guide/en/elasticsearch/reference/current/near-real-time.html) (default 1 s) flushes the buffer to a new segment that becomes searchable; periodic merges compact small segments and physically delete soft-deleted documents. The operational consequences for a mailbox workload: (a) "near-real-time" search lag is bounded by `refresh_interval`, not write throughput — raising it to `5s` or `30s` creates fewer small segments and saves CPU at the cost of slower visibility; (b) deletes only reclaim space at merge time, so heavy spam-purge churn leaves dead documents until merges run (reserve `force_merge` for indices that no longer receive writes); (c) per-field analyzers (lowercase, ASCII-folding, language stemmer, edge-n-grams for autocomplete) are applied at index time, so changing them requires a reindex.

The index is fed asynchronously from the queue, not maintained as secondary indexes in the message store: mailbox writes are append-heavy, and search is the one read that is not a lookup by `(mailbox_id, label_id, time)`.

### Database Selection Matrix

| Data Type             | Store         | Rationale                                |
| --------------------- | ------------- | ---------------------------------------- |
| User profiles, labels | PostgreSQL    | ACID, relational queries, moderate scale |
| Message metadata      | Cassandra     | Time-series access, horizontal scaling   |
| Message bodies        | Cassandra, then object store | Recent bodies sit next to metadata; raw MIME and old bodies are cheaper as objects |
| Attachments           | S3/GCS        | Object storage, CDN-compatible           |
| Search index          | Elasticsearch | Full-text search, aggregations           |
| Session cache         | Redis         | Sub-ms latency, TTL support              |
| Rate limiting         | Redis         | Atomic counters, sliding windows         |
| Delivery queue        | Kafka         | Reliable async, retry support            |

## Low-Level Design

### Email Authentication Pipeline

The receiver runs SPF, DKIM, and DMARC together — DMARC is the policy layer that combines the two underlying checks with **identifier alignment** against the visible `From:` header. [RFC 9989](https://datatracker.ietf.org/doc/html/rfc9989) §5.3 (which replaced RFC 7489 in May 2026) describes the evaluation: extract the `RFC5322.From` domain, discover the DMARC policy record, collect the SPF and DKIM results (running them in parallel is fine), check alignment, then apply local disposition informed by the policy.

```mermaid
%% Diagram: SPF, DKIM and DMARC decision flow
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    START(["Message received at DATA"]) --> EXTRACT["Extract<br/>RFC5321.MailFrom<br/>RFC5322.From<br/>DKIM-Signature(s)"]
    EXTRACT --> SPF["SPF check<br/>against MAIL FROM<br/>(RFC 7208)"]
    EXTRACT --> DKIM["DKIM verify<br/>each signature<br/>(RFC 6376)"]
    SPF --> DMARC["DMARC eval<br/>(RFC 9989)"]
    DKIM --> DMARC
    DMARC --> ALIGN{"SPF aligned<br/>OR<br/>DKIM aligned<br/>with From?"}
    ALIGN -->|No| POLICY{"DMARC policy"}
    ALIGN -->|Yes| PASS["DMARC pass"]
    POLICY -->|p=none| MONITOR["Deliver<br/>(monitor only)"]
    POLICY -->|p=quarantine| SPAM["Route to<br/>spam folder"]
    POLICY -->|p=reject| REJECT["5xx reject if other<br/>signals agree, else<br/>spam folder"]
    PASS --> NEXT["Continue to<br/>spam pipeline"]
    MONITOR --> NEXT
    SPAM --> NEXT
```

*DMARC passes if either SPF or DKIM passes and is aligned; the published policy is advice about what to do on failure. Results, pass or fail, feed the aggregate reports sent to `rua`.*

Alignment is computed against the **organizational domain** (the registrable base, e.g. `example.com` for `mail.corp.example.com`) found by the DNS Tree Walk in RFC 9989 §4.10 (which replaces RFC 7489's [Public Suffix List](https://publicsuffix.org/) lookup; expect some receivers to still use the list) in `relaxed` mode, or requiring identical FQDNs in `strict` mode. Get this wrong and a perfectly valid SPF/DKIM result still fails DMARC.

#### SPF Validation

Sender Policy Framework (RFC 7208) validates sending server authorization:

```typescript collapse={1-8}
interface SPFResult {
  result: "pass" | "fail" | "softfail" | "neutral" | "none" | "temperror" | "permerror"
  domain: string
  clientIp: string
  explanation?: string
}

class SPFValidator {
  async validate(senderDomain: string, clientIp: string): Promise<SPFResult> {
    // 1. Find the SPF record among the domain's TXT records
    const records = (await this.dns.queryTXT(senderDomain)).filter((r) => r === "v=spf1" || r.startsWith("v=spf1 "))
    // Example: "v=spf1 include:_spf.google.com ~all"

    if (records.length === 0) return { result: "none", domain: senderDomain, clientIp }
    if (records.length > 1) return { result: "permerror", domain: senderDomain, clientIp }
    const [spfRecord] = records

    // 2. Parse and evaluate SPF mechanisms
    const mechanisms = this.parseSPF(spfRecord)

    for (const mechanism of mechanisms) {
      const match = await this.evaluateMechanism(mechanism, clientIp, senderDomain)
      if (match) {
        return {
          result: this.qualifierToResult(mechanism.qualifier),
          domain: senderDomain,
          clientIp,
        }
      }
    }

    // 3. Default result if no mechanism matches
    return { result: "neutral", domain: senderDomain, clientIp }
  }

  private qualifierToResult(qualifier: string): SPFResult["result"] {
    switch (qualifier) {
      case "+":
        return "pass"
      case "-":
        return "fail"
      case "~":
        return "softfail"
      case "?":
        return "neutral"
      default:
        return "pass"
    }
  }
}
```

**SPF limitations:**

- Only validates the envelope sender (`MAIL FROM`), not the visible `From:` header — DMARC alignment is what closes that gap.
- Breaks on forwarding because the forwarder's IP is not in the original sender's SPF record. ARC ([RFC 8617](https://datatracker.ietf.org/doc/html/rfc8617)) was introduced to preserve authentication results across forwarding hops.
- [RFC 7208 §4.6.4](https://datatracker.ietf.org/doc/html/rfc7208#section-4.6.4) caps SPF evaluation at **10 DNS lookups** (mechanisms `include`, `a`, `mx`, `ptr`, `exists`, modifier `redirect`) to prevent amplification attacks; exceeding the cap yields `permerror`. A separate `SHOULD` limit of 2 void lookups (NXDOMAIN/NODATA) applies.

#### DKIM Verification

DomainKeys Identified Mail (RFC 6376) validates message integrity:

A message can carry several signatures (author domain, mailing list, ESP), and DMARC passes if **any** passing signature aligns, so the verifier checks each one.

```typescript collapse={1-12}
interface DKIMResult {
  result: "pass" | "fail" | "neutral" | "none" | "temperror" | "permerror"
  domain: string
  selector: string
  headerFields: string[]
}

class DKIMVerifier {
  private readonly MAX_SIGNATURES = 5 // bound the DNS and crypto work a sender can force

  async verifyAll(message: RawEmail): Promise<DKIMResult[]> {
    const signatures = this.extractDKIMSignatures(message).slice(0, this.MAX_SIGNATURES)
    return Promise.all(signatures.map((signature) => this.verify(message, signature)))
  }

  private async verify(message: RawEmail, signature: DKIMSignature): Promise<DKIMResult> {
    // DKIM-Signature: v=1; a=rsa-sha256; d=example.com; s=selector1;
    //   h=from:to:subject:date; bh=base64-body-hash; b=base64-signature
    const outcome = (result: DKIMResult["result"]): DKIMResult => ({
      result,
      domain: signature.domain,
      selector: signature.selector,
      headerFields: signature.headers,
    })

    // 1. Fetch the public key from DNS
    const publicKey = await this.dns.queryTXT(`${signature.selector}._domainkey.${signature.domain}`)

    // 2. Check the body hash
    const bodyHash = this.computeBodyHash(message.body, signature.canonicalization.body, signature.algorithm)
    if (bodyHash !== signature.bodyHash) return outcome("fail")

    // 3. Check the header signature
    const headerData = this.canonicalizeHeaders(message.headers, signature.headers, signature.canonicalization.header)
    const valid = this.verifySignature(headerData, signature.signature, publicKey, signature.algorithm)

    return outcome(valid ? "pass" : "fail")
  }
}
```

**DKIM key considerations:**

- [RFC 8301](https://datatracker.ietf.org/doc/html/rfc8301) requires signers to use **at least 1024-bit RSA** and recommends **2048-bit**; verifiers must support 1024–4096 bits. Treat 2048-bit as the floor for new deployments — Google, for example, [requires 1024 bits or longer and recommends 2048](https://support.google.com/a/answer/81126) for mail to personal Gmail accounts.
- Selector rotation: publish a new key under a new selector, switch signers over, retire the old selector after a propagation window.
- Header field selection: always include `From`, `To`, `Subject`, `Date`, and `Message-ID`. Sign `From` twice (oversigning) to prevent attackers from injecting an additional `From` after the signature.
- Replay ([RFC 6376 §8.6](https://datatracker.ietf.org/doc/html/rfc6376#section-8.6)): a validly signed message stays valid when resent to millions of other recipients, borrowing the signer's reputation. Oversigning and a short expiry (`x=`) limit it, and receivers should score message volume per signature, not only per sending IP.

#### DMARC Policy Enforcement

Domain-based Message Authentication, Reporting, and Conformance ([RFC 9989](https://datatracker.ietf.org/doc/html/rfc9989), May 2026, which obsoletes RFC 7489). The main changes: the organizational domain is found by a DNS Tree Walk, the `pct` tag is gone (a `t=y` testing flag replaces its useful cases), and `np` and `psd` tags are new.

The evaluator below follows the discovery steps of [RFC 9989 §4.10](https://www.rfc-editor.org/rfc/rfc9989.html#section-4.10). It omits transient DNS errors and tag validation.

```typescript collapse={1-10}
interface DMARCRecord {
  p: "none" | "quarantine" | "reject"
  sp?: DMARCRecord["p"] // policy for existing subdomains
  np?: DMARCRecord["p"] // policy for non-existent subdomains
  adkim: "r" | "s"
  aspf: "r" | "s"
  psd: "y" | "n" | "u"
}

interface DMARCResult {
  result: "pass" | "fail" | "none"
  policy: DMARCRecord["p"]
  domain: string
}

type Found = { domain: string; record: DMARCRecord }

class DMARCEvaluator {
  // Query `name`, then walk towards the root. Names longer than 8 labels jump to 7 after the first query.
  private async treeWalk(name: string): Promise<Found[]> {
    const found: Found[] = []
    let labels = name.split(".")
    while (labels.length > 0) {
      const domain = labels.join(".")
      const record = await this.lookup(`_dmarc.${domain}`) // null unless exactly one v=DMARC1 record
      if (record) {
        found.push({ domain, record })
        if (record.psd !== "u") break
      }
      labels = labels.length > 8 ? labels.slice(-7) : labels.slice(1)
    }
    return found // longest name first
  }

  private orgDomain(start: string, found: Found[]): string {
    for (const { domain, record } of found) {
      if (record.psd === "n") return domain
      if (record.psd === "y" && domain !== start) {
        return start.split(".").slice(-(domain.split(".").length + 1)).join(".")
      }
    }
    return found.at(-1)?.domain ?? start
  }

  private async aligned(from: string, authenticated: string, mode: "r" | "s"): Promise<boolean> {
    if (from === authenticated) return true
    if (mode === "s") return false
    const org = async (d: string) => this.orgDomain(d, await this.treeWalk(d))
    return (await org(from)) === (await org(authenticated))
  }

  async evaluate(from: string, spf: SPFResult, dkim: DKIMResult[]): Promise<DMARCResult> {
    // 1. Policy discovery: the From domain's own record, else its organisational domain or PSD
    const found = await this.treeWalk(from)
    const own = found.find((f) => f.domain === from)
    const org = this.orgDomain(from, found)
    const chosen = own ?? found.find((f) => f.domain === org) ?? found.find((f) => f.record.psd === "y")
    if (!chosen) return { result: "none", policy: "none", domain: from }

    const { record, domain } = chosen
    const subdomainPolicy = ((await this.exists(from)) ? record.sp : (record.np ?? record.sp)) ?? record.p
    const policy = domain === from ? record.p : subdomainPolicy

    // 2. Any authenticated identifier that aligns is enough
    let passes = spf.result === "pass" && (await this.aligned(from, spf.domain, record.aspf))
    for (const signature of dkim) {
      passes ||= signature.result === "pass" && (await this.aligned(from, signature.domain, record.adkim))
    }

    return { result: passes ? "pass" : "fail", policy, domain }
  }
}
```

**DMARC policy actions:**

| Policy         | Action                            |
| -------------- | --------------------------------- |
| `p=none`       | Monitor only, no enforcement      |
| `p=quarantine` | Deliver to spam folder            |
| `p=reject`     | Request to reject; never reject on this alone, treat as quarantine without other signals (RFC 9989) |

#### Transport Security: MTA-STS and TLS-RPT

Opportunistic STARTTLS is downgrade-vulnerable — an active attacker on the path can strip the `STARTTLS` advertisement and the sender will fall back to cleartext. **MTA-STS** ([RFC 8461](https://datatracker.ietf.org/doc/html/rfc8461)) lets a receiving domain publish a policy at `https://mta-sts.<domain>/.well-known/mta-sts.txt` (advertised by a `_mta-sts.<domain>` TXT record) that pins the allowed MX hostnames and requires TLS 1.2+ with a PKIX-valid certificate. In `enforce` mode, conforming senders **must not** deliver if validation fails; `testing` mode logs failures without blocking. **DANE for SMTP** ([RFC 7672](https://datatracker.ietf.org/doc/html/rfc7672)) is the DNSSEC-anchored alternative — TLSA records bind the expected certificate directly, no out-of-band HTTPS fetch — and a domain can publish both.

**SMTP TLS Reporting** ([RFC 8460](https://datatracker.ietf.org/doc/html/rfc8460)) closes the loop: senders aggregate TLS-handshake outcomes per day and POST a JSON report to the URI in the receiver's `_smtp._tls.<domain>` TXT record. Without TLS-RPT, an MTA-STS misconfiguration (expired certificate, wrong SAN, MX rename) is invisible until users complain. The standard sequence is **deploy in `testing` mode → watch TLS-RPT for two reporting cycles → flip to `enforce`**.

#### Forwarding: SRS, ARC, and the Forwarding Problem

Plain forwarding breaks SPF: when `alice@example.com` forwards a message from `news@sender.com` to `alice@personal.com`, the forwarder's IP is not in `sender.com`'s SPF record, so SPF fails at the destination. Two complementary mitigations:

- **SRS** ([Sender Rewriting Scheme](https://web.archive.org/web/20231130212726/https://www.libsrs2.org/srs/srs.pdf)) rewrites the envelope sender to a forwarder-local address (`SRS0=hash=tt=sender.com=news@forwarder.example`) so SPF passes, while the local part still encodes the original sender for bounce routing. Postfix supports it through the [PostSRSd](https://github.com/roehling/postsrsd) add-on, and forwarding services commonly apply it. SRS does not help DKIM (signatures still cover the original `From:`) or DMARC alignment; it only fixes the SPF break.
- **ARC** ([RFC 8617](https://datatracker.ietf.org/doc/html/rfc8617)) preserves the *authentication results* across hops: each forwarder adds an `ARC-Seal` chain attesting that "at my hop, SPF/DKIM/DMARC said X". Receivers that trust the forwarder's ARC seal can honor the original auth result even after SPF breaks at the boundary. [Google Workspace](https://knowledge.workspace.google.com/admin/security/arc-email-authentication) documents ARC for forwarded mail, and Microsoft 365 lets administrators [trust specific ARC sealers](https://learn.microsoft.com/en-us/defender-office-365/email-authentication-arc-configure); mailing lists and other intermediaries that modify messages are the main beneficiaries. ARC is an Experimental RFC, and an [IETF draft](https://datatracker.ietf.org/doc/draft-ietf-dmarc-arc-to-historic/) (not yet approved) proposes reclassifying it as Historic, so check its status before building on it.

#### Brand Indicators: BIMI

**BIMI** ([draft-brand-indicators-for-message-identification](https://datatracker.ietf.org/doc/draft-brand-indicators-for-message-identification/)) lets a domain publish a verified logo SVG (and, for inbox-provider trust, a Verified Mark Certificate from a third-party CA) at `default._bimi.<domain>` that participating mailbox providers (Gmail, Yahoo, Apple Mail, Fastmail) render next to authenticated messages. BIMI requires DMARC at `p=quarantine` or `p=reject` — it is effectively a UX reward for getting the auth trifecta right.

#### Internationalized Addresses: SMTPUTF8 / EAI

[RFC 6531](https://datatracker.ietf.org/doc/html/rfc6531) (SMTPUTF8) and [RFC 6532](https://datatracker.ietf.org/doc/html/rfc6532) extend SMTP and message headers to allow UTF-8 mailbox local-parts and headers (`測試@例子.中国`). Servers advertise the `SMTPUTF8` extension after `EHLO`; clients opt in with `MAIL FROM:<…> SMTPUTF8`. Adoption is uneven. When the next hop does not advertise the extension, a domain can still be converted to ASCII with IDNA (`xn--`), but a non-ASCII local part has no standard ASCII form, so the message has to be rejected or bounced unless an ASCII address is available. Never store mixed-encoding addresses without a normalization pass.

### Spam Filtering Pipeline

#### Multi-Stage Classification

```mermaid
%% Diagram: Spam classification pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    MSG["Incoming<br/>Message"] --> BL["Blocklist<br/>Check"]
    BL -->|Listed| SPAM["Spam<br/>Folder"]
    BL -->|Clean| AUTH["SPF/DKIM/<br/>DMARC"]
    AUTH -->|"DMARC fail<br/>(enforcing)"| SPAM
    AUTH -->|Pass/Partial| HEUR["Heuristic<br/>Rules"]
    HEUR --> ML["Bayesian +<br/>ML Classifier"]
    ML --> DECISION{"Score<br/>&gt; 0.9?"}
    DECISION -->|Yes| SPAM
    DECISION -->|No| INBOX["Inbox"]
```

*Cheap stages (blocklist, authentication) remove obvious bad mail before the expensive classifier runs, which bounds the cost per message.*

#### Naive Bayes Classifier

Core spam detection algorithm:

```typescript collapse={1-15}
class NaiveBayesSpamFilter {
  private spamWordCounts: Map<string, number> = new Map()
  private hamWordCounts: Map<string, number> = new Map()
  private totalSpam: number = 0
  private totalHam: number = 0

  // Training: update counts from labeled messages
  train(message: string, isSpam: boolean): void {
    // Count each token once per message, so counts never exceed the message totals
    const tokens = new Set(this.tokenize(message))
    const counts = isSpam ? this.spamWordCounts : this.hamWordCounts

    for (const token of tokens) {
      counts.set(token, (counts.get(token) || 0) + 1)
    }

    if (isSpam) this.totalSpam++
    else this.totalHam++
  }

  // Classification: compute P(spam|message)
  classify(message: string): { isSpam: boolean; score: number } {
    const tokens = new Set(this.tokenize(message))

    // Prior probabilities
    const pSpam = this.totalSpam / (this.totalSpam + this.totalHam)
    const pHam = 1 - pSpam

    // Log probabilities to avoid underflow
    let logPSpamGivenMessage = Math.log(pSpam)
    let logPHamGivenMessage = Math.log(pHam)

    for (const token of tokens) {
      // P(token|spam) with Laplace smoothing
      const spamCount = this.spamWordCounts.get(token) || 0
      const hamCount = this.hamWordCounts.get(token) || 0

      const pTokenGivenSpam = (spamCount + 1) / (this.totalSpam + 2)
      const pTokenGivenHam = (hamCount + 1) / (this.totalHam + 2)

      logPSpamGivenMessage += Math.log(pTokenGivenSpam)
      logPHamGivenMessage += Math.log(pTokenGivenHam)
    }

    // Convert back to probability
    const maxLog = Math.max(logPSpamGivenMessage, logPHamGivenMessage)
    const pSpamNormalized = Math.exp(logPSpamGivenMessage - maxLog)
    const pHamNormalized = Math.exp(logPHamGivenMessage - maxLog)

    const score = pSpamNormalized / (pSpamNormalized + pHamNormalized)

    return {
      isSpam: score > 0.9, // High threshold to minimize false positives
      score,
    }
  }

  private tokenize(text: string): string[] {
    return text
      .toLowerCase()
      .split(/\W+/)
      .filter((token) => token.length > 2 && token.length < 20)
  }
}
```

**Why Naive Bayes works for spam:**

- Handles high-dimensional feature spaces (thousands of tokens) efficiently.
- Trains incrementally — every "report spam" / "not spam" click updates the corpus.
- Achieves a 99%+ catch rate at sub-0.1% false positives despite the independence assumption: Paul Graham [reported catching 99.5% of spam with under 0.03% false positives](https://paulgraham.com/better.html) in his first implementation (and later 5 false positives in about 7,740 legitimate emails, 0.06%), and Yerazunis (MERL, at the 2004 MIT Spam Conference) noted Bayesian filters [hit an "accuracy plateau" around 99.9%](https://merl.com/publications/docs/TR2004-091.pdf). Those false-positive rates are still several times this design's 0.01% budget, which is why Bayes is one signal among several.
- Computationally cheap — `O(n)` in the number of tokens, single-pass scoring.

In production, Naive Bayes is rarely the only signal. Modern systems stack reputation (IP/ASN/domain), authentication results, URL/attachment analysis, and gradient-boosted or transformer-based content models on top, with the Bayesian model providing a fast, per-user-trainable baseline.

**Spammer countermeasures and responses:**

| Attack                                | Response                          |
| ------------------------------------- | --------------------------------- |
| Bayesian poisoning (inject ham words) | Weight tokens by information gain |
| Image-only spam                       | OCR text extraction               |
| Character substitution (V1agra)       | Normalization, character n-grams  |
| URL shorteners                        | Expand and analyze destination    |

#### Heuristic Rules (SpamAssassin-style)

```typescript collapse={1-8}
interface SpamRule {
  name: string
  score: number // Positive = spam indicator
  test: (message: ParsedEmail) => boolean
}

const SPAM_RULES: SpamRule[] = [
  {
    name: "SUBJ_ALL_CAPS",
    score: 1.5,
    test: (msg) => msg.subject === msg.subject.toUpperCase() && msg.subject.length > 10,
  },
  {
    name: "FROM_DISPLAY_MISMATCH",
    score: 2.0,
    test: (msg) => {
      // "PayPal <hacker@evil.com>" - display name doesn't match domain
      const displayDomain = msg.fromName?.match(/@?(\w+\.\w+)/)?.[1]
      const actualDomain = msg.from.split("@")[1]
      return displayDomain && displayDomain !== actualDomain
    },
  },
  {
    name: "MISSING_DATE",
    score: 1.0,
    test: (msg) => !msg.headers["date"],
  },
  {
    name: "REPLY_TO_DOMAIN_MISMATCH",
    score: 1.0, // Weak on its own: plenty of legitimate mail does this
    test: (msg) => {
      const replyTo = msg.headers["reply-to"]?.match(/@([\w.-]+)/)?.[1]
      return replyTo !== undefined && replyTo !== msg.from.split("@")[1]
    },
  },
  {
    name: "URI_MISMATCH",
    score: 2.5,
    test: (msg) => {
      // Link text says paypal.com but href goes elsewhere
      const links = extractLinks(msg.bodyHtml)
      return links.some((l) => {
        if (!l.text.includes("paypal.com")) return false
        // Compare hostnames: "paypal.com.evil.example" contains the string too
        const host = new URL(l.href).hostname
        return host !== "paypal.com" && !host.endsWith(".paypal.com")
      })
    },
  },
]

function computeHeuristicScore(message: ParsedEmail): number {
  return SPAM_RULES.filter((rule) => rule.test(message)).reduce((sum, rule) => sum + rule.score, 0)
}
```

### Message Delivery Queue

#### Outbound Queue with Retry Logic

```typescript collapse={1-15}
interface QueuedMessage {
  messageId: string
  recipientDomain: string
  recipientEmail: string
  payloadKey: string // Object-store key of the DKIM-signed message
  attempts: number
  nextAttemptAt: Date
  createdAt: Date
  expiresAt: Date // 5 days after enqueue, then bounce
}

class OutboundQueue {
  private readonly kafka: KafkaProducer

  async enqueue(message: OutboundMessage): Promise<void> {
    // Partition by recipient domain for connection pooling
    await this.kafka.send({
      topic: "outbound-mail",
      messages: [
        {
          key: message.recipientDomain,
          value: JSON.stringify({
            messageId: message.id,
            recipientDomain: message.recipientDomain,
            recipientEmail: message.recipient,
            payloadKey: message.signedContentKey,
            attempts: 0,
            nextAttemptAt: new Date(),
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
          }),
        },
      ],
    })
  }
}

class DeliveryWorker {
  private readonly RETRY_DELAYS = [
    0, // Immediate
    5 * 60, // 5 minutes
    30 * 60, // 30 minutes
    2 * 60 * 60, // 2 hours
    8 * 60 * 60, // 8 hours
    24 * 60 * 60, // 24 hours
  ]

  async processMessage(queued: QueuedMessage): Promise<void> {
    try {
      // With no MX record, fall back to the domain's A/AAAA record; a "null MX" means it takes no mail.
      // Hosts with equal preference must be tried in random order (RFC 5321 §5.1).
      const mxRecords = await this.dns.queryMX(queued.recipientDomain)
      const sortedMx = shuffle(mxRecords).sort((a, b) => a.priority - b.priority)

      for (const mx of sortedMx) {
        try {
          await this.deliverToMx(mx.exchange, queued)
          await this.markDelivered(queued.messageId)
          return
        } catch (error) {
          if (this.isPermanentError(error)) {
            throw error // Don't try other MX servers
          }
          // Try next MX server
          continue
        }
      }

      throw new Error("All MX servers failed")
    } catch (error) {
      const expired = Date.now() >= new Date(queued.expiresAt).getTime()
      if (this.isPermanentError(error) || expired) {
        await this.generateBounce(queued, error)
        await this.markFailed(queued.messageId)
      } else {
        // Schedule retry
        const delay = this.RETRY_DELAYS[Math.min(queued.attempts + 1, this.RETRY_DELAYS.length - 1)]
        await this.scheduleRetry(queued, delay)
      }
    }
  }

  private isPermanentError(error: any): boolean {
    // 5xx is permanent, except the historic "too many recipients" 552 (RFC 5321 §4.5.3.1.10)
    const code = error.responseCode
    return code >= 500 && code < 600 && code !== 552
  }
}
```

**Retry backoff schedule:**

| Attempt | Delay      | Cumulative |
| ------- | ---------- | ---------- |
| 1       | Immediate  | 0          |
| 2       | 5 minutes  | 5 min      |
| 3       | 30 minutes | 35 min     |
| 4       | 2 hours    | 2h 35m     |
| 5       | 8 hours    | 10h 35m    |
| 6       | 24 hours   | 34h 35m    |
| 7+      | 24 hours, repeating | 58h 35m, 82h 35m, … |
| Bounce  | -          | First failure after 5 days |

[RFC 5321 §4.5.4.1](https://datatracker.ietf.org/doc/html/rfc5321#section-4.5.4.1) recommends a minimum retry interval of 30 minutes and a give-up time of "at least 4–5 days"; the schedule above is denser at the front end (where most transient failures resolve). Defaults differ between MTAs: [Postfix](https://www.postfix.org/postconf.5.html) backs off from 300 s up to 4,000 s and gives up after 5 days, with delay warnings off, while [Exchange Server](https://learn.microsoft.com/en-us/exchange/mail-flow/queues/message-intervals) expires messages after 2 days and sends a delay notification after 4 hours. Sending a delayed-DSN warning after about 4 hours is a useful convention so the originator knows the message is still in flight.

#### Queue failure modes

- **Kafka has no delayed delivery.** A retry in two hours needs per-delay topics or a timer store keyed by `nextAttemptAt` that republishes when due.
- **Hot partitions.** Keying only by domain puts all of `gmail.com` on one partition. Split large domains across sub-keys and enforce the per-destination rate limit centrally.
- **Head-of-line blocking.** One slow destination must not stall others sharing its partition; hand off to per-destination in-memory queues with bounded concurrency.
- **Duplicates.** SMTP has no idempotency key. A worker that crashes after the remote `250` but before recording it will send again, so delivery is at-least-once.

#### Bounce-Handling State Machine

Each outbound message moves through a small lifecycle from the moment the API returns 202 until it is either delivered, hard-bounced, or aged out by the give-up timer:

```mermaid
%% Diagram: Outbound message lifecycle state machine
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Queued: enqueue (after 202)
    Queued --> Sending: worker picks up
    Sending --> Delivered: 2xx from MX
    Sending --> Deferred: 4xx (timeout, throttle)
    Sending --> Bounced: 5xx (mailbox unknown, policy)
    Deferred --> Sending: backoff elapsed
    Deferred --> Bounced: give-up timer hit (about 5 days)
    Deferred --> DelayedDSN: >4h still deferred
    DelayedDSN --> Sending: continue retrying
    Bounced --> Suppressed: hard bounce -> add to suppression list
    Delivered --> [*]
    Suppressed --> [*]
```

*Hard bounces feed a suppression list (alongside feedback-loop complaints); temporary failures retry with backoff until the give-up timer fires.*

Two operational details often missed:

- **Suppression list discipline.** Hard bounces (5xx — invalid mailbox, blocked sender) must add the recipient to a per-tenant suppression list that the submission API checks on the *next* send. ESPs that fail this lose sender reputation fast — the same recipient repeatedly bouncing is a clear spam signal to receivers.
- **Feedback loops (FBLs).** Major mailbox providers (Yahoo, Microsoft, Comcast) publish [ARF](https://datatracker.ietf.org/doc/html/rfc5965)-formatted complaint feeds: when a user clicks "Report spam", the receiver emails a structured report to the registered sender. Wire FBL processing into the same suppression pipeline as hard bounces. Gmail does not run a per-message FBL but exposes aggregate spam rate via [Postmaster Tools](https://postmaster.google.com); both signals feed the same reputation model.

### Threading Algorithm

The priority order described under [Threading Service](#threading-service), in code:

```typescript collapse={1-12}
class ThreadingService {
  async assignThread(message: IncomingMessage): Promise<string> {
    // 1. Check References header (RFC 5322)
    if (message.references?.length > 0) {
      for (const ref of [...message.references].reverse()) {
        const existingThread = await this.findThreadByMessageId(ref)
        if (existingThread) {
          return existingThread.threadId
        }
      }
    }

    // 2. Check In-Reply-To header
    if (message.inReplyTo) {
      const parentThread = await this.findThreadByMessageId(message.inReplyTo)
      if (parentThread) {
        return parentThread.threadId
      }
    }

    // 3. Subject-based matching (fallback)
    const normalizedSubject = this.normalizeSubject(message.subject)
    const candidateThreads = await this.findThreadsBySubject(message.mailboxId, normalizedSubject, { withinDays: 30 })

    // 4. Filter by participant overlap
    const messageParticipants = new Set([message.from, ...message.to, ...message.cc].map((a) => a.email.toLowerCase()))

    for (const thread of candidateThreads) {
      const overlap = thread.participants.filter((p) => messageParticipants.has(p.email.toLowerCase())).length

      // Require at least 2 participants in common
      if (overlap >= 2) {
        return thread.threadId
      }
    }

    // 5. Create new thread
    return this.createThread(message)
  }

  private normalizeSubject(subject: string): string {
    // Remove Re:, Fwd:, Fw:, etc. prefixes
    return subject
      .replace(/^(?:(?:re|fwd?|aw|sv|antw):\s*)+/i, "")
      .trim()
      .toLowerCase()
  }
}
```

## Frontend Considerations

### Mailbox UI State Management

**Normalized store for efficient updates:**

```typescript collapse={1-12}
interface MailboxState {
  // Normalized entities
  messages: Record<string, MessageSummary>
  threads: Record<string, Thread>
  labels: Record<string, Label>

  // View state
  currentLabelId: string
  messageOrder: string[] // Thread IDs in current view
  selectedThreadIds: Set<string>

  // Pagination
  nextPageToken: string | null
  isLoading: boolean

  // Optimistic updates
  pendingUpdates: Map<string, OptimisticUpdate>
}

// Update a single message without re-fetching list
function updateMessage(state: MailboxState, messageId: string, updates: Partial<MessageSummary>) {
  const message = state.messages[messageId]
  if (!message) return state

  return {
    ...state,
    messages: {
      ...state.messages,
      [messageId]: { ...message, ...updates },
    },
  }
}
```

**Why normalized:**

- Marking read: Update 1 object, not scan array
- Thread operations: Update thread aggregate, individual messages unchanged
- Labels: Add/remove from set, no array reordering

### Virtualized Message List

For mailboxes with thousands of messages:

```typescript collapse={1-10}
interface VirtualListConfig {
  containerHeight: number
  itemHeight: number // Estimated row height
  overscan: number // Extra rows above/below viewport
}

class VirtualMailboxList {
  private readonly PAGE_SIZE = 50

  calculateVisibleRange(scrollTop: number, config: VirtualListConfig): Range {
    const startIndex = Math.max(0, Math.floor(scrollTop / config.itemHeight) - config.overscan)

    const visibleCount = Math.ceil(config.containerHeight / config.itemHeight)
    const endIndex = startIndex + visibleCount + config.overscan * 2

    return { start: startIndex, end: endIndex }
  }

  // Fetch more when approaching end
  async onScroll(scrollTop: number, scrollHeight: number): Promise<void> {
    const remainingScroll = scrollHeight - scrollTop - this.config.containerHeight

    if (remainingScroll < 500 && this.state.nextPageToken && !this.state.isLoading) {
      await this.fetchNextPage()
    }
  }
}
```

### Compose Form with Autosave

```typescript collapse={1-15}
interface DraftState {
  draftId: string | null
  to: EmailAddress[]
  cc: EmailAddress[]
  bcc: EmailAddress[]
  subject: string
  body: string
  attachments: AttachmentUpload[]
  replyToMessageId: string | null
  lastSavedAt: Date | null
  isDirty: boolean
}

class ComposeController {
  private autosaveTimer: NodeJS.Timeout | null = null
  private readonly AUTOSAVE_DELAY = 2000 // 2 seconds after last change

  onFieldChange(field: keyof DraftState, value: any): void {
    this.state = { ...this.state, [field]: value, isDirty: true }

    // Debounce autosave
    if (this.autosaveTimer) {
      clearTimeout(this.autosaveTimer)
    }

    this.autosaveTimer = setTimeout(() => this.saveDraft(), this.AUTOSAVE_DELAY)
  }

  async saveDraft(): Promise<void> {
    if (!this.state.isDirty) return

    const response = await this.api.saveDraft({
      draftId: this.state.draftId,
      to: this.state.to,
      subject: this.state.subject,
      body: this.state.body,
      // ...
    })

    this.state = {
      ...this.state,
      draftId: response.draftId,
      lastSavedAt: new Date(),
      isDirty: false,
    }
  }

  async send(): Promise<void> {
    // Optimistic: show "Sending..." immediately
    this.ui.showSendingIndicator()

    try {
      const { id } = await this.api.sendMessage({
        draftId: this.state.draftId,
        to: this.state.to,
        scheduledAt: new Date(Date.now() + 5000), // the server holds it, so undo can cancel
        // ...
      })

      // Success: close compose, show "Sent" with undo option
      this.ui.showSentWithUndo(5000, () => this.api.cancelSend(id))
      this.close()
    } catch (error) {
      this.ui.showError("Failed to send. Message saved as draft.")
    }
  }
}
```

### Rendering untrusted HTML

Every HTML body is attacker-controlled input shown inside your own origin, so treat it that way:

- Sanitise with an allowlist (no scripts, event handlers, forms or `javascript:` URLs) and render in a sandboxed `iframe` without `allow-scripts`, under a restrictive Content Security Policy.
- Block remote images by default or fetch them through a proxy. A tracking pixel otherwise reveals when, and from which IP address, a message was opened.
- Open links with `rel="noopener noreferrer"`, and show the real destination when the link text names a different domain.

### Offline Support

```typescript collapse={1-15}
class OfflineMailbox {
  private db: IDBPDatabase // IndexedDB through the `idb` promise wrapper

  async cacheMessages(messages: MessageSummary[]): Promise<void> {
    const tx = this.db.transaction("messages", "readwrite")
    await Promise.all([...messages.map((msg) => tx.store.put(msg)), tx.done])
  }

  async getMessagesOffline(labelId: string): Promise<MessageSummary[]> {
    // "by-label" is a multiEntry index over the message's label array
    return this.db.getAllFromIndex("messages", "by-label", labelId)
  }

  // Queue actions when offline
  async queueAction(action: OfflineAction): Promise<void> {
    await this.db.add("pendingActions", {
      id: crypto.randomUUID(),
      action,
      createdAt: new Date(),
    })
  }

  // Sync when back online
  async syncPendingActions(): Promise<void> {
    // Don't hold one transaction across network calls: IndexedDB auto-commits it
    const actions = await this.db.getAll("pendingActions")

    for (const { id, action } of actions) {
      try {
        await this.executeAction(action)
        await this.db.delete("pendingActions", id)
      } catch (error) {
        // Keep in queue for retry
        console.error("Sync failed:", action, error)
      }
    }
  }
}
```

## Infrastructure

### Cloud-Agnostic Components

| Component     | Purpose                          | Options                         |
| ------------- | -------------------------------- | ------------------------------- |
| MTA           | Inbound/outbound SMTP            | Postfix, Haraka, custom         |
| Message queue | Delivery queue, async processing | Kafka, Pulsar, RabbitMQ         |
| Message store | Email body and metadata          | Cassandra, ScyllaDB, DynamoDB   |
| Search        | Full-text indexing               | Elasticsearch, OpenSearch, Solr |
| Object store  | Attachments                      | MinIO, Ceph, S3-compatible      |
| Relational DB | User, label metadata             | PostgreSQL, CockroachDB         |
| Cache         | Session, rate limiting           | Redis, KeyDB, Dragonfly         |

### AWS Reference Architecture

```mermaid
%% Diagram: AWS Reference Architecture (Request Path)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge
        R53["Route 53\nMX + A"]
        CF["CloudFront"]
    end

    subgraph Compute["EKS Cluster"]
        MX["MX Pods\nSMTP recv"]
        APIGW["API Gateway"]
        IMAP["IMAP Pods"]
    end

    subgraph Data["Storage"]
        RDS[("RDS PG")]
        KEYSPACES[("Cassandra")]
        OPENSEARCH[("OpenSearch")]
        REDIS[("Redis")]
        S3[("S3")]
    end

    R53 --> MX
    R53 --> CF --> APIGW
    MX --> KEYSPACES
    APIGW --> KEYSPACES
    APIGW --> RDS
    APIGW --> OPENSEARCH
    APIGW --> REDIS
    IMAP --> KEYSPACES
    IMAP --> REDIS
    KEYSPACES --> S3
```

*Synchronous request path: other mail servers reach the MX pool over SMTP; clients reach the API or IMAP pools.*

```mermaid
%% Diagram: AWS Reference Architecture (Async Pipeline)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    MX["MX Pods\nSMTP recv"]
    S3[("S3\nraw messages")]
    IN["MSK\ninbound topic"]
    SPAM["Spam Filter\nML"]
    KEYSPACES[("Cassandra")]
    IDXT["MSK\nindex topic"]
    INDEXER["Search Indexer"]
    OPENSEARCH[("OpenSearch")]
    API["Submission API"]
    OUT["MSK\noutbound topic"]
    DELIVERY["Delivery Workers\nOutbound SMTP"]

    MX --> S3
    MX --> IN --> SPAM --> KEYSPACES
    SPAM --> IDXT --> INDEXER --> OPENSEARCH
    API --> OUT --> DELIVERY
```

*Kafka carries pointers to messages in S3 and decouples receiving from spam scoring, indexing and outbound delivery, so each stage scales on its own.*
Two things about AWS matter more for email than instance types. EC2 [blocks outbound port 25 by default](https://repost.aws/knowledge-center/ec2-port-25-throttle), so delivery workers need the restriction lifted. And sending reputation belongs to IP addresses, so workers must send from a stable, warmed set of addresses with matching reverse DNS, which rules out casually recycled Spot capacity. Amazon Keyspaces also caps a row at [1 MB](https://docs.aws.amazon.com/keyspaces/latest/devguide/quotas.html), one more reason large bodies belong in S3.

These are illustrative per-unit shapes; fleet sizes come from the estimates under [Scaling Considerations](#scaling-considerations).

| Service           | Per unit                      | What sizes the fleet                          |
| ----------------- | ----------------------------- | --------------------------------------------- |
| MX pods           | 2 vCPU, 4GB                   | Concurrent SMTP connections and TLS           |
| Spam filter       | 4 vCPU, 8GB, GPU optional     | Messages per second × model cost              |
| API               | 2 vCPU, 4GB                   | Request rate; stateless                       |
| IMAP pods         | 4 vCPU, 8GB                   | Open connections                              |
| Delivery workers  | 2 vCPU, 4GB                   | Slow remote servers, not CPU                  |
| Keyspaces         | On-demand                     | Write rate and stored bytes                   |
| OpenSearch        | Memory-optimised data nodes   | Hot index size (see below)                    |
| ElastiCache Redis | Clustered                     | Session and rate-limit keys                   |
| MSK               | Brokers with dedicated storage | Bytes per second × replication factor        |

### Email-Specific Infrastructure

**MX record configuration:**

```bind
example.com.    IN MX   10 mx1.example.com.
example.com.    IN MX   10 mx2.example.com.
example.com.    IN MX   20 mx-backup.example.com.
```

**DNS records for authentication, transport security, and reporting:**

```bind
; SPF
example.com.    IN TXT  "v=spf1 ip4:203.0.113.0/24 include:_spf.google.com -all"

; DKIM
selector1._domainkey.example.com.    IN TXT  "v=DKIM1; k=rsa; p=MIIBIjANBg..."

; DMARC (RFC 9989; aggregate + failure reporting)
_dmarc.example.com.    IN TXT  "v=DMARC1; p=reject; rua=mailto:dmarc@example.com; ruf=mailto:dmarc@example.com; adkim=s; aspf=s"

; MTA-STS (RFC 8461) — points senders at the policy hosted over HTTPS
_mta-sts.example.com.  IN TXT  "v=STSv1; id=20260421T0000Z"

; SMTP TLS Reporting (RFC 8460) — TLS handshake telemetry
_smtp._tls.example.com. IN TXT "v=TLSRPTv1; rua=mailto:tls-rpt@example.com"

; BIMI — verified brand indicator, requires DMARC enforcement
default._bimi.example.com. IN TXT "v=BIMI1; l=https://example.com/logo.svg; a=https://example.com/vmc.pem"
```

### Scaling Considerations

The per-node throughputs here are planning assumptions to replace with load-test numbers.

**Inbound throughput:**

- Single MTA pod: ~10K messages/minute (connection limited)
- 700K messages/second peak → 4,200 MX pods minimum
- With headroom (2x): ~8,400 MX pods

**Outbound throughput:**

- Hosted mailboxes cap their own senders: consumer Gmail limits you to about [500 recipients in a message or 500 messages a day](https://support.google.com/mail/answer/22839); Google Workspace accounts get [2,000 messages a day](https://support.google.com/a/answer/166852). Higher volumes need your own MTA fleet or an ESP.
- IP reputation warm-up: start a fresh dedicated IP at low volume and raise it gradually to the steady state; back off immediately on spam complaints or 4xx throttling.
- Dedicated IPs per reputation tier (transactional vs marketing) so a marketing campaign can't burn the password-reset IP.
- Bulk senders (Google's threshold is 5,000 or more messages a day to personal Gmail accounts; Yahoo has similar rules) must keep their [Postmaster Tools](https://postmaster.google.com) spam rate **below 0.3%**, publish DMARC with alignment, and support [one-click unsubscribe](https://datatracker.ietf.org/doc/html/rfc8058), per the [sender requirements introduced in 2024](https://support.google.com/a/answer/81126).

**Search index lag:**

- Target: < 30 seconds from receive to searchable
- Indexer throughput: ~5K documents/second per node
- 700K/second peak → 140 indexer pods

**Queue:**

- Events carry a pointer to the object store, not the message. At an assumed 2 KB per event, 700K/second is 1.4 GB/s in, and 4.2 GB/s of disk writes with three replicas, before any consumer reads. That is tens of brokers, not three.

**Search cluster:**

- 300 TB of new index a day is 9 PB of primaries for just 30 days, 18 PB with one replica. At 10 TB usable per data node, that is about 1,800 nodes.
- Keeping 15 years that way would be about 1.6 EB of primaries. At this scale the hot cluster holds recent mail only; older mail needs per-mailbox indexes in cheap storage, loaded when that user searches.

**Storage growth:**

- 3.5PB/day raw (messages + attachments)
- With compression (3:1): ~1.2PB/day
- 15-year retention: ~6.5EB
- Tiered storage: Hot (SSD, 30 days) → Warm (HDD, 1 year) → Cold (S3 Glacier)

## Limitations

- Search lags delivery by up to 30 seconds.
- The spam model needs continuous retraining on user feedback as attacks change.
- Threading heuristics fail on long threads whose subject changes and whose headers are stripped.
- Attachments over 25 MB need chunked upload and download, or a link instead.
- Nothing here gives end-to-end encryption: the server must read mail to filter and search it.

## Terminology

| Term            | Definition                                                                        |
| --------------- | --------------------------------------------------------------------------------- |
| **MTA**         | Mail Transfer Agent; server that routes email between domains (Postfix, Sendmail) |
| **MUA**         | Mail User Agent; email client (Outlook, Thunderbird, web interface)               |
| **MX record**   | DNS record specifying mail servers for a domain                                   |
| **Envelope**    | SMTP-level sender/recipient (MAIL FROM, RCPT TO); distinct from message headers   |
| **SPF**         | Sender Policy Framework; DNS-based authorization of sending IPs                   |
| **DKIM**        | DomainKeys Identified Mail; cryptographic message signing                         |
| **DMARC**       | Domain-based Message Authentication, Reporting, and Conformance; policy layer     |
| **Bounce**      | Non-delivery report (NDR); message informing sender of delivery failure           |
| **Backscatter** | Bounces sent to forged sender addresses; a form of spam                           |

## References

**Protocol specifications:**

- [RFC 5321](https://datatracker.ietf.org/doc/html/rfc5321) — Simple Mail Transfer Protocol (SMTP).
- [RFC 6409](https://datatracker.ietf.org/doc/html/rfc6409) — Message submission for mail (port 587).
- [RFC 3501](https://datatracker.ietf.org/doc/html/rfc3501) — IMAP4rev1; superseded by [RFC 9051](https://datatracker.ietf.org/doc/html/rfc9051) (IMAP4rev2).
- [RFC 2177](https://datatracker.ietf.org/doc/html/rfc2177) — IMAP `IDLE` extension.
- [RFC 1939](https://datatracker.ietf.org/doc/html/rfc1939) — Post Office Protocol v3 (POP3); legacy retrieve-and-delete client protocol.
- [RFC 8620](https://datatracker.ietf.org/doc/html/rfc8620) / [RFC 8621](https://datatracker.ietf.org/doc/html/rfc8621) — JMAP core and JMAP for Mail.
- [RFC 5322](https://datatracker.ietf.org/doc/html/rfc5322) — Internet Message Format (headers, threading).
- [RFC 2045](https://datatracker.ietf.org/doc/html/rfc2045) / [RFC 2046](https://datatracker.ietf.org/doc/html/rfc2046) / [RFC 2047](https://datatracker.ietf.org/doc/html/rfc2047) / [RFC 2049](https://datatracker.ietf.org/doc/html/rfc2049) — MIME (format, media types, encoded-word headers, conformance).
- [RFC 8058](https://datatracker.ietf.org/doc/html/rfc8058) — One-click `List-Unsubscribe`.

**Authentication standards:**

- [RFC 7208](https://datatracker.ietf.org/doc/html/rfc7208) — Sender Policy Framework (SPF).
- [RFC 6376](https://datatracker.ietf.org/doc/html/rfc6376) — DomainKeys Identified Mail (DKIM); updated by [RFC 8301](https://datatracker.ietf.org/doc/html/rfc8301) (algorithm and key sizes).
- [RFC 9989](https://datatracker.ietf.org/doc/html/rfc9989) — DMARC (obsoletes RFC 7489); aggregate and failure reporting are [RFC 9990](https://datatracker.ietf.org/doc/html/rfc9990) and [RFC 9991](https://datatracker.ietf.org/doc/html/rfc9991).
- [RFC 8617](https://datatracker.ietf.org/doc/html/rfc8617) — Authenticated Received Chain (ARC) for forwarding.
- [RFC 8461](https://datatracker.ietf.org/doc/html/rfc8461) — SMTP MTA Strict Transport Security (MTA-STS).
- [RFC 8460](https://datatracker.ietf.org/doc/html/rfc8460) — SMTP TLS Reporting (TLS-RPT).
- [RFC 7672](https://datatracker.ietf.org/doc/html/rfc7672) — SMTP security via DNSSEC-anchored DANE TLSA records.
- [RFC 5965](https://datatracker.ietf.org/doc/html/rfc5965) — Abuse Reporting Format (ARF) used by mailbox-provider feedback loops.
- [RFC 6531](https://datatracker.ietf.org/doc/html/rfc6531) / [RFC 6532](https://datatracker.ietf.org/doc/html/rfc6532) — SMTPUTF8 and internationalized message headers (EAI).
- [BIMI draft](https://datatracker.ietf.org/doc/draft-brand-indicators-for-message-identification/) — Brand Indicators for Message Identification.
- [Sender Rewriting Scheme (SRS)](https://web.archive.org/web/20231130212726/https://www.libsrs2.org/srs/srs.pdf) — envelope rewriting that lets forwarded mail pass SPF.
- [NIST SP 800-177r1](https://nvlpubs.nist.gov/nistpubs/SpecialPublications/NIST.SP.800-177r1.pdf) — Trustworthy Email.

**Spam filtering:**

- [A Plan for Spam — Paul Graham (2002)](https://paulgraham.com/spam.html) — foundational Bayesian spam filter.
- [Better Bayesian Filtering — Paul Graham (2003)](https://paulgraham.com/better.html) — refinements and measured FP/FN rates.
- [The Spam-Filtering Accuracy Plateau at 99.9% — Yerazunis, MERL, 2004](https://merl.com/publications/docs/TR2004-091.pdf).
- [Machine Learning for Email Spam Filtering (PMC, 2019)](https://pmc.ncbi.nlm.nih.gov/articles/PMC6562150/) — ML approaches survey.

**Industry implementations and operations:**

- [Cloud Spanner price-performance updates — Google Cloud Blog](https://cloud.google.com/blog/products/databases/announcing-cloud-spanner-price-performance-updates) — names Gmail among the services Spanner supports.
- [Apache Lucene — Index file formats](https://lucene.apache.org/core/9_0_0/core/org/apache/lucene/codecs/lucene90/package-summary.html) — segment layout that backs every Elasticsearch shard.
- [Fastmail storage architecture](https://www.fastmail.com/help/articles/1500000278242/).
- [Email sender guidelines (Gmail / Google Workspace)](https://support.google.com/a/answer/81126) — 2024 bulk-sender requirements (≥5,000/day, DMARC, one-click unsubscribe, <0.3% spam rate).
- [Cloudflare — DMARC, DKIM, SPF explained](https://www.cloudflare.com/learning/email-security/dmarc-dkim-spf/).
- [Jamie Zawinski — message threading](https://www.jwz.org/doc/threading.html) — the classic threading algorithm.
