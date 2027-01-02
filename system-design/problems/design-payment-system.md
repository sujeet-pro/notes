---
title: Design a Payment System
description: "Architecting a payment platform: edge tokenization for PCI scope, idempotent authorization, sub-100ms fraud scoring, double-entry ledgering, smart routing, 3D Secure 2, and idempotent webhook consumption — grounded in published Stripe, Adyen, Visa, Nacha, and PCI SSC sources."
date: 2026-09-30
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", payments, "fraud-detection", "pci-dss"]
---
# Design a Payment System

A payment platform has to take one customer intent — "charge \$99.99 for order 12345" — and turn it into a settled, reconciled, audit-ready movement of money across the merchant, an acquirer, a card network, and an issuer, while never charging twice and never losing a cent. This article designs that platform end-to-end, with the constraints that actually drive the architecture: PCI scope, idempotency, fraud-scoring latency, the network's authorization-to-clearing window, double-entry accounting, and reconciliation against external settlement reports.

```mermaid
%% Diagram: Payment system architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENTS["Clients (Web / Mobile / POS)"]
    API["Idempotent Payment API"]
    FRAUD["Fraud Engine"]
    ROUTER["Smart Router"]
    AUTH["Authorization Service"]
    CAPTURE["Capture Service"]
    REFUND["Refund Service"]
    NETWORKS["Card networks / wallets / ACH"]
    LEDGER[("Double-entry ledger")]
    VAULT[("Token Vault (PCI scope)")]
    EVENTS["Event stream (Kafka)"]
    WEBHOOKS["Webhook handler"]

    CLIENTS -->|tokenized payment method| API
    API -->|score| FRAUD
    FRAUD -->|allow / review / block| ROUTER
    ROUTER --> AUTH
    AUTH --> NETWORKS
    AUTH --> CAPTURE
    CAPTURE --> LEDGER
    CAPTURE --> EVENTS
    API --> VAULT
    REFUND --> LEDGER
    NETWORKS -. async events .-> WEBHOOKS
    WEBHOOKS --> LEDGER
```

*Clients tokenize at the edge, an idempotent API sits in front of fraud scoring, routing and authorization, and money movements are recorded in a double-entry ledger.*

## Mental model

Four constraints dominate every other decision:

1. **Exactly-once processing.** Network failures and client retries must never produce duplicate charges. Idempotency keys with request-body fingerprints make every state-changing call safely retriable; [Stripe's API documents the canonical pattern with a 24-hour key window](https://docs.stripe.com/api/idempotent_requests).
2. **PCI scope reduction.** Cardholder data (PAN, CVV) should never touch your servers when avoidable. Tokenizing at the edge with PSP-hosted fields keeps you eligible for [SAQ A](https://blog.pcisecuritystandards.org/important-updates-announced-for-merchants-validating-to-self-assessment-questionnaire-a) instead of the full SAQ D; embedded iframe checkouts must also [confirm the page is not susceptible to script attacks](https://blog.pcisecuritystandards.org/faq-clarifies-new-saq-a-eligibility-criteria-for-e-commerce-merchants).
3. **Latency under fraud scrutiny.** Fraud scoring is inline with authorization. It has to evaluate many signals in a small slice of the checkout time; Stripe says Radar [assesses more than 1,000 characteristics in under 100 ms](https://stripe.dev/blog/how-we-built-it-stripe-radar).
4. **Financial accuracy.** Every fund movement — auth hold, capture, refund, chargeback, payout — must land in a double-entry ledger whose balance reconciles daily against external settlement reports.

The pipeline is **tokenize → authorize → capture → settle → reconcile**. Each stage has distinct timing, failure modes, and rollback procedures; later sections expand each one.

| Design decision     | Trade-off                                                  |
| ------------------- | ---------------------------------------------------------- |
| Edge tokenization   | Removes PAN from scope; adds client SDK + 3DS UX surface   |
| Idempotency keys    | Safe retries; requires key/lock storage and conflict rules |
| Smart routing       | Higher auth rate / lower cost; multi-PSP operational drag  |
| Async settlement    | Handles scale; payout is T+1 to T+3, not real-time         |
| Double-entry ledger | Audit-ready and reconcilable; write amplification          |

## Requirements

### Functional Requirements

| Feature                 | Scope    | Notes                                          |
| ----------------------- | -------- | ---------------------------------------------- |
| Card payments           | Core     | Visa, Mastercard, Amex via card networks       |
| Bank transfers          | Core     | ACH (US), SEPA (EU), wire transfers            |
| Digital wallets         | Core     | Apple Pay, Google Pay (network-tokenized)      |
| Authorization + capture | Core     | Auth-then-capture or single-message auth-cap   |
| Refunds                 | Core     | Full and partial, with reason codes            |
| Recurring payments      | Core     | Subscription billing with retry / dunning      |
| 3D Secure 2 (SCA)       | Core     | PSD2 SCA in EU/UK; recommended elsewhere       |
| Multi-currency          | Extended | FX conversion at capture time                  |
| Split payments          | Extended | Marketplace payouts (Stripe Connect / Adyen)   |
| Disputes / chargebacks  | Extended | Evidence submission, representment             |

### Non-Functional Requirements

| Requirement            | Target      | Rationale                                                                                                                                              |
| ---------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Availability           | 99.99%+     | Revenue-critical. Stripe has [publicly reported 99.999% historical uptime](https://stripe.dev/blog/how-stripes-document-databases-supported-99.999-uptime-with-zero-downtime-data-migrations) (note: not a contractual SLA). |
| Authorization latency  | p99 < 2 s   | Card-network round-trip dominates                                                                                                                     |
| Fraud decision latency | p99 < 100 ms | Inline with authorization; cannot delay checkout                                                                                                      |
| Duplicate charge rate  | 0           | Non-negotiable; idempotency required                                                                                                                  |
| Data consistency       | Strong      | Money requires ACID guarantees                                                                                                                        |
| PCI DSS compliance     | Level 1     | A merchant with [more than 6M Mastercard transactions a year](https://www.mastercard.us/en-us/business/overview/safety-and-security/security-recommendations/site-data-protection-PCI.html) is Level 1; service providers have their own, lower thresholds |
| Settlement accuracy    | 100%        | Reconciliation must match external records                                                                                                            |

### Scale Estimation

A mid-size processor running ~10M transactions/day spends most of the day at modest TPS, with seasonal peaks (Black Friday, ticket on-sales) that drive the capacity envelope. As a reference point, [Visa's own fact sheet states VisaNet can process over 65,000 transaction messages per second](https://www.visa.co.uk/dam/VCOM/download/corporate/media/visanet-technology/aboutvisafactsheet.pdf), and [Visa's FY2024 annual report](https://s29.q4cdn.com/385744025/files/doc_downloads/2024/Visa-Fiscal-2024-Annual-Report.pdf) reports 233.8 billion transactions processed across the network — about 7,400 average TPS over the year, far below the network's peak capacity.

| Metric            | Typical   | Peak (Black Friday) |
| ----------------- | --------- | ------------------- |
| Transactions/day  | 10M       | 50M                 |
| TPS (average)     | 115       | 580                 |
| TPS (peak)        | 500       | 2,000               |
| Auth capacity to provision (req/s) | 1,000 | 5,000 |

The last row is headroom over the peak for retries and bursts.

**Storage rough cut:**

```text
Transactions:    10M/day × 2 KB        =  20 GB/day  →   7.3 TB/year
Ledger entries:  10M × 4 entries × 0.5 KB = 20 GB/day →   7.3 TB/year
Event stream:    10M × 1 KB           =  10 GB/day  →   3.7 TB/year
7-year retention: ~50 TB on transactions alone
```

**Latency budget for a single authorization (p99 ≤ 2 s):**

```text
API processing:            50 ms
Fraud scoring:            100 ms
Tokenization lookup:       20 ms
Network to processor:      50 ms
Processor to card network: 500 ms
Issuer decision:           800 ms
Response path:             480 ms
```

The API, fraud, and tokenization budgets are the only ones we directly control; the rest is dominated by the network.

## Design Paths

There are three viable shapes for a payment platform. Pick by volume, regulatory profile, and the number of payments engineers you can hire.

### Path A: Build in-house

Best when transaction volume is high enough that the savings on processor markup pay for a payments organisation, data residency is mandated, or unique flows don't fit third-party APIs. There is no published volume threshold; work it out from your own fees and headcount.

```mermaid
%% Diagram: In-house payment gateway (Path A)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Client["Client app"]
    subgraph InHouse["In-house build"]
        GW["Payment gateway"]
        RISK["Risk / fraud engine"]
        VAULT[("PCI vault")]
        PROC["Processor integration"]
        LEDGER[("Ledger")]
    end

    subgraph External["External rails"]
        ACQ["Acquiring bank"]
        VISA["VisaNet"]
        MC["Banknet (Mastercard)"]
    end

    Client --> GW
    GW --> RISK
    GW --> VAULT
    RISK --> PROC
    PROC --> ACQ
    ACQ --> VISA
    ACQ --> MC
    GW --> LEDGER
```

*Path A — in-house: you own the gateway, the PCI vault, the risk engine, and the acquirer integration. Highest control, highest fixed cost, longest time to market.*

**Trade-offs:**

- Lower per-transaction cost at scale, because there is no processor markup
- Full control over routing, retries, and fraud rules
- Data residency control
- Full PCI DSS Level 1 scope: annual ROC by a QSA, quarterly ASV scans, penetration testing
- A build measured in quarters or years; needs dedicated security and compliance staff

Scale alone does not force this choice: Shopify, which processes payments at enormous volume, [runs Shopify Payments on Stripe](https://stripe.com/customers/shopify).

### Path B: Third-party platform (Stripe, Adyen, Braintree)

Best when speed to market matters, volume is too low for markup savings to pay for a build, and engineering effort should go into the product rather than payments infrastructure.

```mermaid
%% Diagram: Third-party payment platform (Path B)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Client["Client (browser / app)"]
    subgraph App["Your application"]
        API["Thin payment API"]
        WEBHOOK["Webhook handler"]
        LEDGER[("Internal ledger")]
    end

    subgraph PSP["Payment platform (Stripe / Adyen)"]
        PAY["Payments API"]
        RADAR["Built-in fraud engine"]
        VAULT[("Hosted PCI vault")]
    end

    Client -->|tokenization SDK| PAY
    API --> PAY
    PAY --> RADAR
    PAY --> VAULT
    PAY -. signed events .-> WEBHOOK
    WEBHOOK --> LEDGER
```

*Path B — third-party: tokenization, fraud, and the PCI vault live in the vendor. Your code is a thin payment API plus an idempotent webhook consumer feeding your own ledger.*

**Trade-offs:**

- Days to integrate
- PCI scope reduced to SAQ A, if you meet its eligibility criteria (see [PCI SSC on SAQ A](https://blog.pcisecuritystandards.org/important-updates-announced-for-merchants-validating-to-self-assessment-questionnaire-a))
- Built-in fraud (Stripe Radar, Adyen Uplift)
- Broad coverage of cards, wallets, BNPL, local methods
- Higher per-transaction fee — Stripe's [posted US standard rate is 2.9% + \$0.30](https://stripe.com/pricing) for online card payments
- Less control over routing; vendor lock-in on tokens and APIs

### Path C: Orchestration (multi-PSP)

Best when you need regional acquirer coverage, redundancy, or auth-rate optimization, or are migrating between providers.

```mermaid
%% Diagram: Payment orchestration (Path C)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Client["Client"]
    subgraph App["Your application"]
        API["Single payment API"]
    end

    subgraph Orchestration["Orchestration layer"]
        ROUTER["Smart router"]
        RULES["Routing rules + ML"]
        TOKENS[("Universal token vault")]
        FAILOVER["Failover controller"]
    end

    subgraph Providers["Acquirers / PSPs"]
        STRIPE["Stripe"]
        ADYEN["Adyen"]
        PAYPAL["PayPal / Braintree"]
        LOCAL["Regional acquirer"]
    end

    Client --> API
    API --> ROUTER
    ROUTER --> RULES
    ROUTER --> TOKENS
    RULES --> FAILOVER
    FAILOVER --> STRIPE
    FAILOVER --> ADYEN
    FAILOVER --> PAYPAL
    FAILOVER --> LOCAL
```

*Path C — orchestration: one API, multiple processors. The router picks per-transaction; failover lets you survive any single PSP outage.*

**Trade-offs:**

- Redundancy and per-transaction failover
- Route optimization. Adyen reports [an average 26% cost saving and 0.22% authorization-rate uplift](https://www.adyen.com/press-and-media/adyens-intelligent-payment-routing-usdebit) in its US-debit intelligent routing pilot with 20+ enterprise merchants (eBay, 24 Hour Fitness, Microsoft); some merchants saw 52–55% cost savings and up to 1.15% auth-rate uplift on the same dataset.
- Gradual migration between providers
- Extra integration layer
- Token portability headaches across PSPs
- Orchestration platform cost (build or buy)

### Path comparison

| Factor               | Path A (build)            | Path B (third-party) | Path C (orchestration)   |
| -------------------- | ------------------------- | -------------------- | ------------------------ |
| Time to market       | A year or more            | Days to weeks        | Months                   |
| PCI scope            | Full (you hold card data) | SAQ A, if eligible   | SAQ A if the orchestrator holds the vault |
| Per-transaction cost | Lowest at scale           | Highest (~2.9%+)     | Middle (rules-dependent) |
| Engineering effort   | A dedicated organisation  | One or two engineers | A small team             |
| Customization        | Full                      | Limited              | Medium                   |
| Best for             | High-volume, unique needs | Startups, SMBs       | Multi-region enterprise  |

The remaining sections assume **Path B with selective Path C elements**: a third-party PSP for tokenization, fraud, and acquiring; your own idempotent API, ledger, reconciliation, and webhook consumer; and a smart-routing layer when a second PSP is on the roadmap. The architecture transfers cleanly to Path A if you eventually swap the PSP for a direct acquirer.

## High-Level Design

### Component Overview

| Component              | Responsibility                | Typical implementation                   |
| ---------------------- | ----------------------------- | ---------------------------------------- |
| Payment API            | Idempotent payment operations | REST + Idempotency-Key header            |
| Token Service          | Map payment methods to tokens | Stripe.js / Adyen Web Components         |
| Smart Router           | Pick a processor              | Rule engine (+ ML for cost / auth-rate)  |
| Fraud Engine           | Real-time risk scoring        | PSP (Radar) or in-house ML               |
| Authorization Service  | Card network communication    | PSP SDK                                  |
| Capture Service        | Settlement initiation         | Async job + scheduled retries            |
| Ledger Service         | Double-entry bookkeeping      | PostgreSQL append-only entries           |
| Reconciliation Service | Match internal vs external    | Daily batch + anomaly detection          |
| Webhook Handler        | Idempotent async event sink   | Signed receiver + dedupe key + DLQ       |

### Payment Lifecycle

The happy path on a card payment is four logical stages — authorization, capture, settlement, reconciliation — and the same key (`payment_id`) threads through all of them.

```mermaid
%% Diagram: Payment lifecycle sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant API as Payment API
    participant F as Fraud Engine
    participant P as Processor
    participant N as Card Network
    participant I as Issuer
    participant L as Ledger

    C->>API: POST /payments (Idempotency-Key)
    API->>API: Idempotency check + lock
    API->>F: Score transaction
    F-->>API: allow (risk 25)
    API->>P: Create PaymentIntent
    P->>N: Authorization request
    N->>I: Verify funds + risk
    I-->>N: Approved
    N-->>P: Auth ok (auth code)
    P-->>API: Authorized
    API->>L: Record auth (DR AR / CR hold)
    API-->>C: 201 authorized

    Note over C,L: Later — capture (within network window)

    C->>API: POST /payments/{id}/capture
    API->>P: Capture
    P->>N: Capture
    N-->>P: Captured
    P-->>API: Captured
    API->>L: Record capture (DR hold / CR revenue)
    API-->>C: 200 captured

    Note over C,L: T+1 to T+3 — settlement

    P-->>API: payout.paid webhook
    API->>L: Settlement entry (cash, fees, AR)
```

*Payment lifecycle: idempotent authorization, deferred capture, async settlement, and ledger updates at every step.*

The same payment is also a finite-state machine. The states the API exposes are the contract; transitions out of them are gated by webhook receipts, manual capture, refund, or dispute resolution.

```mermaid
%% Diagram: Payment lifecycle state machine
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    direction TB
    [*] --> pending: POST /payments
    pending --> requires_action: 3DS2 challenge
    pending --> requires_capture: Auth only ok
    pending --> processing: Auth+capture
    pending --> failed: Validation / fraud
    requires_action --> processing: Challenge passed (auto capture)
    requires_action --> requires_capture: Challenge passed (manual capture)
    requires_action --> failed: Challenge failed
    requires_capture --> processing: POST /capture
    requires_capture --> canceled: POST /cancel
    requires_capture --> failed: Auth expired
    processing --> succeeded: Issuer approved
    processing --> failed: Issuer declined
    succeeded --> partially_refunded: Refund (partial)
    succeeded --> refunded: Refund (full)
    partially_refunded --> refunded: Remaining refunded
    succeeded --> disputed: dispute.created
    disputed --> succeeded: Dispute won
    disputed --> refunded: Dispute lost
    refunded --> [*]
    canceled --> [*]
    failed --> [*]
```

*Payment lifecycle as a state machine: every API status is a node, every webhook or operator action a transition; refunded / canceled / failed are the terminal sinks.*

### Authorization vs Capture Timing

Effective **April 13, 2024**, [Visa standardized its authorization-to-clearing time frames](https://corporate.visa.com/content/dam/VCOM/regional/na/us/support-legal/documents/authorization-framework-will-be-updated-to-simplify-authorization-processing-time-frames.pdf) (the linked bulletin is the notice to U.S. acquirers). The clock starts at a valid authorization and ends when the transaction must be cleared:

| Pattern                           | Visa window (post-April-2024) | Typical use case                        |
| --------------------------------- | ----------------------------- | --------------------------------------- |
| Card-not-present (CIT)            | 10 calendar days              | E-commerce checkout                     |
| All card-present (CP)             | 5 calendar days               | In-store / POS                          |
| All merchant-initiated (MIT)      | 5 calendar days               | Recurring, subscriptions, COF reuse     |
| Lodging / cruise / vehicle rental | 30 calendar days (with EAI)   | Hotels, car rental, cruise lines        |

> [!IMPORTANT]
> Older blog posts still cite a "7-day Visa window". That guidance pre-dates the April 2024 framework. Capturing outside the new window risks a Visa Dispute Condition 11.3 ("No Authorization") chargeback and the loss of dispute rights. Mastercard, Amex, and Discover have similar but not identical windows — codify them per network.

## API Design

The public surface is small and uniform: every state-changing operation accepts an `Idempotency-Key` header.

### Create Payment

```http
POST /api/v1/payments
Idempotency-Key: pay_abc123_user_456
Authorization: Bearer {api_key}
Content-Type: application/json

{
  "amount": 9999,
  "currency": "usd",
  "payment_method_token": "pm_tok_visa_4242",
  "capture_method": "automatic",
  "description": "Order #12345",
  "metadata": {
    "order_id": "ord_789",
    "customer_email": "user@example.com"
  }
}
```

**Response (`201 Created`):**

```json
{
  "id": "pay_xyz789",
  "object": "payment",
  "amount": 9999,
  "currency": "usd",
  "status": "succeeded",
  "payment_method": {
    "id": "pm_tok_visa_4242",
    "type": "card",
    "card": {
      "brand": "visa",
      "last4": "4242",
      "exp_month": 12,
      "exp_year": 2028
    }
  },
  "captured": true,
  "receipt_url": "https://pay.example.com/receipts/pay_xyz789",
  "created_at": "2026-03-15T10:00:00Z",
  "metadata": { "order_id": "ord_789" }
}
```

**Error responses:**

| Code                    | Condition                                    | Body                                                                          |
| ----------------------- | -------------------------------------------- | ----------------------------------------------------------------------------- |
| `400 Bad Request`       | Invalid amount or currency                   | `{"error": {"code": "invalid_amount"}}`                                       |
| `402 Payment Required`  | Card declined                                | `{"error": {"code": "card_declined", "decline_code": "insufficient_funds"}}`  |
| `409 Conflict`          | Idempotency key reused with different params | `{"error": {"code": "idempotency_conflict"}}`                                 |
| `409 Conflict`          | First request with this key still running    | `{"error": {"code": "request_in_progress"}}`                                  |
| `429 Too Many Requests` | Rate limit exceeded                          | `{"error": {"code": "rate_limited"}}`                                         |

### Authorize-only and capture

```http
POST /api/v1/payments
Idempotency-Key: auth_abc123

{
  "amount": 9999,
  "currency": "usd",
  "payment_method_token": "pm_tok_visa_4242",
  "capture_method": "manual"
}
```

Response:

```json
{
  "id": "pay_xyz789",
  "status": "requires_capture",
  "amount_capturable": 9999,
  "capture_before": "2026-03-25T10:00:00Z"
}
```

Capture (full or partial — partial automatically releases the remaining hold):

```http
POST /api/v1/payments/{payment_id}/capture
Idempotency-Key: cap_abc123

{ "amount_to_capture": 9999 }
```

### Refund

```http
POST /api/v1/payments/{payment_id}/refunds
Idempotency-Key: ref_abc123

{
  "amount": 2500,
  "reason": "customer_request",
  "metadata": { "support_ticket": "TKT-456" }
}
```

Response:

```json
{
  "id": "ref_abc456",
  "payment_id": "pay_xyz789",
  "amount": 2500,
  "status": "pending",
  "reason": "customer_request",
  "estimated_arrival": "2026-03-20"
}
```

Refund timing varies by issuer; 5–10 business days for cards is a reasonable customer-facing estimate. Bank debits have their own timing and return rules, covered in [ACH and bank transfers](#ach-and-bank-transfers).

### Webhook Events

```http
POST /webhooks/payments
Stripe-Signature: t=1234567890,v1=abc123...

{
  "id": "evt_123",
  "type": "payment_intent.succeeded",
  "data": { "object": { "id": "pi_xyz", "amount": 9999, "status": "succeeded" } },
  "created": 1234567890
}
```

The events your ledger really cares about:

| Event                           | Action                                                    |
| ------------------------------- | --------------------------------------------------------- |
| `payment_intent.succeeded`      | Mark order paid, trigger fulfillment                      |
| `payment_intent.payment_failed` | Notify customer, schedule dunning retry                   |
| `charge.refunded`               | Update order status, adjust inventory, ledger refund      |
| `charge.dispute.created`        | Book the debit, open a case, gather evidence              |
| `charge.dispute.closed`         | Reverse the booking if won                                |
| `payout.paid`                   | Reconcile settlement, post bank entry                     |

Webhook handling is non-trivial — see [Webhook reliability](#webhook-reliability) for the failure-mode breakdown.

## Data Modeling

### Payment schema (PostgreSQL)

```sql collapse={1-5, 45-55} title="payments.sql"
-- Core payment record
CREATE TABLE payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    external_id VARCHAR(100) UNIQUE NOT NULL,
    idempotency_key VARCHAR(255) UNIQUE NOT NULL,

    -- Amount
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    currency VARCHAR(3) NOT NULL,
    amount_captured_cents BIGINT DEFAULT 0,
    amount_refunded_cents BIGINT DEFAULT 0,

    -- Status
    status VARCHAR(30) NOT NULL DEFAULT 'pending',
    capture_method VARCHAR(20) NOT NULL,

    -- Payment method (tokenized reference)
    payment_method_id UUID REFERENCES payment_methods(id),
    payment_method_type VARCHAR(20) NOT NULL,

    -- Customer
    customer_id UUID REFERENCES customers(id),

    -- Processor details
    processor VARCHAR(30) NOT NULL,
    processor_payment_id VARCHAR(100),
    auth_code VARCHAR(20),
    decline_code VARCHAR(50),

    -- Risk
    risk_score INTEGER,
    risk_level VARCHAR(20),

    -- Metadata
    description TEXT,
    metadata JSONB DEFAULT '{}',

    -- Timestamps
    created_at TIMESTAMPTZ DEFAULT NOW(),
    authorized_at TIMESTAMPTZ,
    captured_at TIMESTAMPTZ,
    canceled_at TIMESTAMPTZ,

    CONSTRAINT valid_status CHECK (status IN (
        'pending', 'requires_action', 'requires_capture',
        'processing', 'succeeded', 'failed', 'canceled',
        'partially_refunded', 'refunded', 'disputed'
    ))
);

CREATE INDEX idx_payments_customer ON payments(customer_id, created_at DESC);
CREATE INDEX idx_payments_status ON payments(status, created_at DESC);
CREATE INDEX idx_payments_processor ON payments(processor_payment_id);
```

### Double-entry ledger schema

```sql title="ledger.sql"
-- Chart of accounts
CREATE TABLE accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    code VARCHAR(20) UNIQUE NOT NULL,
    name VARCHAR(100) NOT NULL,
    type VARCHAR(20) NOT NULL,  -- asset | liability | revenue | expense
    currency VARCHAR(3) NOT NULL,
    is_active BOOLEAN DEFAULT true
);

-- Immutable journal entries — every ledger row is debit XOR credit
CREATE TABLE ledger_entries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id UUID NOT NULL,
    account_id UUID NOT NULL REFERENCES accounts(id),
    entry_type VARCHAR(10) NOT NULL,            -- 'debit' | 'credit'
    amount_cents BIGINT NOT NULL CHECK (amount_cents > 0),
    currency VARCHAR(3) NOT NULL,
    description TEXT,
    metadata JSONB DEFAULT '{}',
    created_at TIMESTAMPTZ DEFAULT NOW(),

    payment_id UUID REFERENCES payments(id),
    refund_id UUID REFERENCES refunds(id),
    payout_id UUID REFERENCES payouts(id)
);

CREATE INDEX idx_ledger_transaction ON ledger_entries(transaction_id);
CREATE INDEX idx_ledger_account ON ledger_entries(account_id, created_at DESC);
CREATE INDEX idx_ledger_payment ON ledger_entries(payment_id);
```

The invariant: for every `transaction_id`, `SUM(debits) = SUM(credits)` per currency. Enforce it with a deferred constraint trigger (a `CHECK` constraint cannot sum across rows) and verify it again with a periodic job. Make append-only a permission rather than a convention: revoke `UPDATE` and `DELETE` on the table from the application role, and correct mistakes with new reversing entries.

The write path itself is the part most teams get wrong. Every state-changing operation atomically updates the `payments` row, inserts the balanced ledger pair, and records a domain event in an outbox table — all in a single database transaction. A separate relay process drains the outbox to Kafka. This is the [transactional outbox pattern](https://microservices.io/patterns/data/transactional-outbox.html); it gives you at-least-once delivery without dual-write inconsistency between the ledger and the event stream.

```mermaid
%% Diagram: Ledger write path with transactional outbox
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Trigger["Operation"]
        direction TB
        AUTH["Authorization<br/>POST /payments"]
        CAP["Capture<br/>POST /capture"]
        SET["Settlement webhook<br/>payout.paid"]
        REF["Refund<br/>POST /refunds"]
    end

    subgraph Atomic["Single ACID transaction"]
        direction TB
        ROW["1. Update payments row<br/>(status, amounts)"]
        LEDGER["2. Insert balanced ledger entries<br/>(DR + CR per currency,<br/>same transaction_id)"]
        OUTBOX["3. Insert outbox row<br/>(domain event payload)"]
    end

    subgraph Async["Async publish and read"]
        direction TB
        RELAY["Outbox relay<br/>(poll or Postgres logical CDC)"]
        STREAM["Kafka event stream"]
        CONSUMERS["Consumers:<br/>analytics, fraud,<br/>reconciliation, search"]
    end

    AUTH  -->|DR A/R / CR Auth Hold| ROW
    CAP   -->|DR Auth Hold / CR Revenue| ROW
    SET   -->|DR Cash + Fees / CR A/R| ROW
    REF   -->|DR Revenue / CR A/R| ROW

    ROW --> LEDGER
    LEDGER --> OUTBOX
    OUTBOX --> RELAY
    RELAY --> STREAM
    STREAM --> CONSUMERS
```

*Ledger write path: payment row, balanced ledger pair, and outbox row commit atomically; the relay turns the outbox into a Kafka event stream for analytics, fraud, and reconciliation.*

### Ledger entry examples

**Authorization (hold funds):**

```text
Transaction: AUTH-001
├── DEBIT  accounts_receivable  $100.00
└── CREDIT authorization_hold   $100.00
```

**Capture (recognize revenue):**

```text
Transaction: CAP-001
├── DEBIT  authorization_hold   $100.00
└── CREDIT revenue              $100.00
```

**Settlement (cash less fees):**

```text
Transaction: SET-001
├── DEBIT  cash                 $97.10  (payout net of fees)
├── DEBIT  processing_fees      $2.90
└── CREDIT accounts_receivable  $100.00
```

**Refund:**

```text
Transaction: REF-001
├── DEBIT  revenue              $50.00
└── CREDIT accounts_receivable  $50.00
```

**Void or expired authorization** (reverse the hold, or the account grows forever):

```text
Transaction: VOID-001
├── DEBIT  authorization_hold   $100.00
└── CREDIT accounts_receivable  $100.00
```

**Chargeback** (the processor takes the amount plus a fee out of the next payout; the \$15 fee is illustrative):

```text
Transaction: DSP-001
├── DEBIT  chargeback_losses    $100.00
├── DEBIT  dispute_fees          $15.00
└── CREDIT accounts_receivable  $115.00
```

### Token vault schema

```sql title="payment_methods.sql"
-- Minimal schema: only tokens + non-sensitive metadata.
-- Raw PAN/CVV are stored by the PSP in their PCI-compliant vault.
CREATE TABLE payment_methods (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_id UUID NOT NULL REFERENCES customers(id),
    processor VARCHAR(30) NOT NULL,
    processor_token VARCHAR(100) NOT NULL,  -- e.g. Stripe pm_xxx

    type VARCHAR(20) NOT NULL,  -- card | bank_account | wallet
    card_brand VARCHAR(20),
    card_last4 VARCHAR(4),
    card_exp_month INTEGER,
    card_exp_year INTEGER,
    card_funding VARCHAR(20),   -- credit | debit | prepaid

    billing_name VARCHAR(100),
    billing_country VARCHAR(2),
    billing_postal_code VARCHAR(20),

    is_default BOOLEAN DEFAULT false,
    is_active BOOLEAN DEFAULT true,

    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW(),

    UNIQUE(customer_id, processor_token)
);
```

This schema stores only opaque tokens and non-sensitive descriptors. The actual PAN lives in the PSP's vault, which is what keeps you on SAQ A instead of SAQ D.

### Database selection

| Data                     | Store              | Rationale                                 |
| ------------------------ | ------------------ | ----------------------------------------- |
| Payments                 | PostgreSQL         | ACID, complex queries, audit requirements |
| Ledger entries           | PostgreSQL         | Strong consistency, immutable append-only |
| Idempotency keys         | Redis + PostgreSQL | Fast lookup (Redis), durable record (PG)  |
| Payment method tokens    | PostgreSQL         | FK integrity with customers               |
| Event stream             | Kafka              | High throughput, replay capability        |
| Reconciliation snapshots | S3 + Parquet       | Cost-effective analytics storage          |
| Rate limiting            | Redis              | Sub-ms counters                           |

## Low-Level Design

### Idempotency

Idempotency keys turn an at-least-once retry world into an effectively-once charge world. The contract is simple:

- Same key + same request body = single execution; subsequent calls return the cached response.
- Same key + different request body = `409 idempotency_conflict`.
- Same key while the first call is still running = `409 request_in_progress` (client retries with backoff).

Stripe's reference implementation [pins the key window at 24 hours and persists the request hash plus response](https://docs.stripe.com/api/idempotent_requests).

```mermaid
%% Diagram: Idempotent request handling
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    REQ["Incoming request + Idempotency-Key"] --> LOOKUP{"Key exists in cache?"}
    LOOKUP -- No --> LOCK["SETNX lock + status=processing"]
    LOCK --> EXEC["Execute payment"]
    EXEC --> STORE["Persist response + status=complete"]
    STORE --> RESP["Return response"]

    LOOKUP -- Yes --> HASH{"Request hash matches?"}
    HASH -- No --> CONFLICT["409 idempotency_conflict"]
    HASH -- Yes --> STATUS{"Status?"}
    STATUS -- processing --> INFLIGHT["409 request_in_progress (retry later)"]
    STATUS -- complete / error --> REPLAY["Replay cached response (Idempotent-Replayed: true)"]

    subgraph Storage["Idempotency storage"]
        REDIS[("Redis (TTL 24h)")]
        PG[("PostgreSQL (durable audit)")]
    end

    LOCK --- REDIS
    STORE --- REDIS
    STORE --- PG
```

*Idempotency flow: lock with SETNX, hash the body to detect conflicts, persist response in Redis (fast) and PostgreSQL (durable).*

```ts collapse={1-15, 65-80} title="idempotency-service.ts"
import { Redis } from "ioredis"
import { createHash } from "crypto"

interface IdempotencyRecord {
  key: string
  request_hash: string
  response: unknown
  status: "processing" | "complete" | "error"
  created_at: Date
  expires_at: Date
}

const redis = new Redis(process.env.REDIS_URL)
const IDEMPOTENCY_TTL = 24 * 60 * 60 // 24 hours, mirrors Stripe

export async function checkIdempotency(
  key: string,
  requestBody: object,
): Promise<{ exists: boolean; response?: unknown; conflict?: boolean }> {
  const requestHash = hashRequest(requestBody)

  const cached = await redis.get(`idem:${key}`)
  if (!cached) return { exists: false }

  const record: IdempotencyRecord = JSON.parse(cached)

  if (record.request_hash !== requestHash) {
    return { exists: true, conflict: true }
  }

  if (record.status === "processing") {
    return { exists: true } // still running: SET NX fails, caller returns request_in_progress
  }

  return { exists: true, response: record.response }
}

export async function startIdempotentRequest(
  key: string,
  requestBody: object,
): Promise<boolean> {
  const requestHash = hashRequest(requestBody)

  const result = await redis.set(
    `idem:${key}`,
    JSON.stringify({
      key,
      request_hash: requestHash,
      status: "processing",
      created_at: new Date(),
    }),
    "EX",
    IDEMPOTENCY_TTL,
    "NX",
  )

  return result === "OK"
}

export async function completeIdempotentRequest(
  key: string,
  response: unknown,
  status: "complete" | "error",
): Promise<void> {
  const cached = await redis.get(`idem:${key}`)
  if (!cached) return

  const record: IdempotencyRecord = JSON.parse(cached)
  record.response = response
  record.status = status

  await redis.setex(`idem:${key}`, IDEMPOTENCY_TTL, JSON.stringify(record))

  await db.idempotency_records.upsert({
    key,
    request_hash: record.request_hash,
    response: JSON.stringify(response),
    status,
    expires_at: new Date(Date.now() + IDEMPOTENCY_TTL * 1000),
  })
}

function hashRequest(body: object): string {
  // key order changes the hash: canonicalise first if clients may reorder fields
  return createHash("sha256").update(JSON.stringify(body)).digest("hex")
}
```

```ts collapse={1-8, 50-60} title="payment-controller.ts"
import {
  checkIdempotency,
  startIdempotentRequest,
  completeIdempotentRequest,
} from "./idempotency-service"

export async function createPayment(req: Request): Promise<Response> {
  const clientKey = req.headers.get("Idempotency-Key")
  if (!clientKey) return errorResponse(400, "idempotency_key_required")
  // scope per account, so one tenant can never replay another's response
  const idempotencyKey = `${authenticatedAccountId(req)}:${clientKey}`

  const body = await req.json() // req.body is a stream; hash the parsed payload
  const check = await checkIdempotency(idempotencyKey, body)

  if (check.conflict) return errorResponse(409, "idempotency_conflict")

  if (check.exists && check.response) {
    const cached = check.response as { status_code: number; body: unknown }
    return new Response(JSON.stringify(cached.body), {
      status: cached.status_code,
      headers: { "Idempotent-Replayed": "true" },
    })
  }

  const acquired = await startIdempotentRequest(idempotencyKey, body)
  if (!acquired) return errorResponse(409, "request_in_progress")

  try {
    const payment = await processPayment(body)
    await completeIdempotentRequest(idempotencyKey, { status_code: 201, body: payment }, "complete")
    return successResponse(201, payment)
  } catch (error) {
    await completeIdempotentRequest(
      idempotencyKey,
      {
        status_code: (error as { statusCode?: number }).statusCode ?? 500,
        body: { error: (error as Error).message },
      },
      "error",
    )
    throw error
  }
}
```

| Decision           | Why                                                                       |
| ------------------ | ------------------------------------------------------------------------- |
| 24-hour TTL        | Mirrors Stripe; long enough for client retries, short enough to bound RAM |
| Hash request body  | Detects clients reusing keys with different parameters                    |
| Cache errors too   | As Stripe does, even for 500s: a new key is needed to try again, after checking the outcome |
| Redis + PostgreSQL | Redis for sub-ms reads; PostgreSQL for durability and audit               |

> [!IMPORTANT]
> Redis replication is asynchronous, so a failover can lose a lock that was just set. Keep a durable backstop: insert the `payments` row (with its `UNIQUE` `idempotency_key`) before calling the processor, and send the processor its own idempotency key.

### Fraud Detection Pipeline

Fraud scoring is inline with authorization, so the budget is about 100 ms. The pipeline pulls signals from the transaction, the card, the device, and behavioral telemetry; computes velocity and historical features; runs a model; and applies rule overrides on top.

```mermaid
%% Diagram: Real-time fraud scoring pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Input["Transaction signals"]
        TX["Transaction (amount / currency / MCC)"]
        CARD["Card fingerprint + BIN"]
        DEVICE["Device + browser fingerprint"]
        BEHAV["Behavioral (mouse, dwell)"]
    end

    subgraph Features["Feature engineering"]
        VEL["Velocity (1m / 1h / 1d)"]
        HIST["Historical lifetime"]
        GEO["Geo + IP / billing distance"]
        CARDF["Card type / funding"]
    end

    subgraph Scoring["ML scoring (target p99 < 100ms)"]
        MODEL["Risk model (gradient-boosted / DNN)"]
        RULES["Rule overrides + allow / deny lists"]
    end

    subgraph Decision["Decision"]
        SCORE["Risk score 0-99"]
        ROUTE{"Threshold?"}
        ALLOW["Allow"]
        REVIEW["Manual review queue"]
        BLOCK["Block"]
        STEP["Step-up: 3DS challenge"]
    end

    TX --> VEL
    CARD --> VEL
    DEVICE --> GEO
    BEHAV --> HIST
    CARD --> CARDF
    TX --> HIST
    VEL --> MODEL
    HIST --> MODEL
    GEO --> MODEL
    CARDF --> MODEL
    MODEL --> SCORE
    RULES --> SCORE
    SCORE --> ROUTE
    ROUTE -- "< 65" --> ALLOW
    ROUTE -- "65-74, if review is configured" --> REVIEW
    ROUTE -- ">= 75" --> BLOCK
    ROUTE -- "borderline + SCA eligible" --> STEP
```

*Feature precomputation and in-memory model serving are what make a 100 ms p99 possible. The thresholds shown are Radar's defaults.*

**Feature families:**

| Category    | Example features                                            |
| ----------- | ----------------------------------------------------------- |
| Velocity    | Transactions / hour from this card, IP, device, customer    |
| Historical  | Days since first txn, average ticket, lifetime fraud rate   |
| Geolocation | Distance from billing address, IP-to-billing mismatch       |
| Card        | BIN country, funding type (credit / debit / prepaid)        |
| Device      | Browser fingerprint, screen resolution, timezone, headless  |
| Behavioral  | Time on page before purchase, mouse / keystroke dynamics    |

**Stripe Radar reference points** (all from Stripe's own documentation and engineering posts):

- Risk score 0–99; by default [65 and above is elevated risk and 75 and above is high risk](https://docs.stripe.com/radar/risk-evaluation). High-risk payments are blocked; elevated ones are allowed unless you configure otherwise. A "risk settings" option (Maximize protection / Balance risk and revenue / Maximize revenue) adapts thresholds automatically.
- Assesses [more than 1,000 characteristics per transaction and decides in under 100 ms](https://stripe.dev/blog/how-we-built-it-stripe-radar), drawing on data from across the Stripe network. The same post says it wrongly blocks about 0.1% of legitimate payments.
- Frequent retraining on recent fraud patterns: Stripe reports that [retraining last month's model on newer data can raise recall by up to half a percentage point each month](https://stripe.com/guides/primer-on-machine-learning-for-fraud-protection).

> [!NOTE]
> A network-wide false positive rate says little about your traffic mix and risk tolerance. Tune thresholds against your own block / allow / review counts.

#### AML, sanctions, and KYC

Fraud scoring sits next to a separate but adjacent control plane: AML (anti-money-laundering) screening and KYC (know-your-customer). The two have different obligations and different latency budgets:

| Control                | Trigger                          | Latency        | Authority                                                                                                                                                                                                                |
| ---------------------- | -------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sanctions screening    | Every payment, every payout      | Inline (< 100 ms) | [OFAC SDN list](https://ofac.treasury.gov/sanctions-list-service), EU consolidated list, UN — match the buyer, the seller, the bank, and the IP geolocation against the lists at every fund movement.                  |
| Transaction monitoring | All transactions, post-auth      | Near-real-time | FinCEN BSA / [Suspicious Activity Report (SAR)](https://www.fincen.gov/resources/filing-information): the threshold for suspected illicit funds, structuring, or no apparent lawful purpose is [\$5,000 for banks](https://www.ecfr.gov/current/title-31/subtitle-B/chapter-X/part-1020/subpart-C/section-1020.320) and [\$2,000 for money services businesses](https://www.ecfr.gov/current/title-31/subtitle-B/chapter-X/part-1022/subpart-C/section-1022.320). Sanctions hits are reported to OFAC. |
| KYC / CIP              | Account opening, onboarding      | Out of band    | FinCEN Customer Identification Program rule (US, covered institutions); EU AML Directives as transposed nationally, with the directly applicable AML Regulation (2024/1624) from 10 July 2027; varies by jurisdiction.                                                                                                            |

Marketplaces and Connect-style platforms can fall under money-transmission or money-services-business rules when they control funds on behalf of third parties. Using the PSP's marketplace product usually leaves the underlying KYC with the PSP, but confirm with counsel and the contract who screens outbound payouts. Treat the sanctions check as part of the authorization-time critical path, not a batch job.

### 3D Secure 2 and SCA

3D Secure 2 (EMV 3DS) shifts CNP fraud liability to the issuer when authentication succeeds and is the usual way to meet PSD2 Strong Customer Authentication in the EU/UK. Most low-risk traffic completes "frictionless": the issuer's Access Control Server (ACS) makes a risk decision from the device and transaction context with no user interaction. High-risk traffic gets a challenge, typically biometric, OTP or app push. Where SCA applies (the EEA and UK), skipping the challenge normally needs an exemption such as low value or transaction risk analysis.

```mermaid
%% Diagram: 3D Secure 2 frictionless vs challenge flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Cardholder browser
    participant M as Merchant
    participant S as 3DS Server (PSP)
    participant DS as Directory Server
    participant ACS as Issuer ACS

    C->>M: Submit payment
    M->>S: Authenticate (device data, context)
    S->>DS: AReq
    DS->>ACS: AReq
    ACS->>ACS: Risk-based authentication
    ACS-->>DS: ARes
    DS-->>S: ARes
    alt Frictionless
        S-->>M: Authenticated
    else Challenge required
        S-->>M: Challenge required
        M-->>C: Open challenge window
        C->>ACS: CReq, then biometric / OTP / app approval
        ACS->>DS: RReq (result)
        DS->>S: RReq
        S-->>DS: RRes
        DS-->>ACS: RRes
        ACS-->>C: CRes (challenge done)
        S-->>M: Authenticated or failed
    end
    M->>M: Authorize via acquirer, or stop
```

*The directory server is run by the card network. Visa cites about 95% of transactions as frictionless.*

[Visa's 3DS 2.0 infographic](https://www.visa.ca/dam/VCOM/regional/na/canada/security/security-documents/3ds-2-0-infographic.pdf) cites checkout time reduced by 85% and drop-off rates down 70%. Its footnote attributes those results to a Verified by Visa risk-based-authentication case study, so treat them as the effect of risk-based authentication rather than a measured 3DS 1 vs 3DS 2 benchmark.

On the server, the PSP surfaces a pending challenge as a payment status:

```ts title="3ds-service.ts"
export async function getNextAction(
  paymentIntentId: string,
): Promise<{ requires_action: boolean; redirect_url?: string }> {
  const pi = await stripe.paymentIntents.retrieve(paymentIntentId)

  if (pi.status === "requires_action") {
    // redirect_to_url is set for redirect flows; Stripe.js handles the in-page modal itself
    return { requires_action: true, redirect_url: pi.next_action?.redirect_to_url?.url }
  }

  return { requires_action: false }
}
```

The browser side is in [3D Secure challenge handling](#3d-secure-challenge-handling).

### Reconciliation

Reconciliation matches your internal ledger against the processor's settlement report and (eventually) the bank statement. Discrepancies are how you find missed webhooks, partial captures, FX drift, duplicate charges, and processor errors before finance does.

```mermaid
%% Diagram: Daily reconciliation pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Sources["Data sources"]
        LEDGER[("Internal double-entry ledger")]
        PSP["Processor settlement reports (Stripe / Adyen)"]
        BANK["Bank payout statements"]
    end

    subgraph Process["Reconciliation"]
        FETCH["Fetch settlement files"]
        NORM["Parse + normalize to canonical schema"]
        MATCH["Three-way match by external_id"]
        DIFF["Compute amount + fee deltas"]
    end

    subgraph Output["Output"]
        MATCHED["Matched transactions"]
        BREAKS["Breaks (missing / mismatched / duplicated)"]
        ALERTS["Alerts to finance / on-call"]
        EXCEPTIONS[("Exception ledger")]
    end

    LEDGER --> FETCH
    PSP --> FETCH
    BANK --> FETCH
    FETCH --> NORM
    NORM --> MATCH
    MATCH --> DIFF
    DIFF --> MATCHED
    DIFF --> BREAKS
    BREAKS --> ALERTS
    BREAKS --> EXCEPTIONS
```

*Three-way match between the internal ledger, the processor's settlement report and the bank statement. The code below shows the ledger-to-processor leg; the bank leg matches payout totals.*

```ts collapse={1-15} title="reconciliation-service.ts"
interface SettlementRecord {
  external_id: string
  amount_cents: number // signed: refunds and chargebacks are negative
  currency: string
  type: "charge" | "refund" | "chargeback"
  settled_at: Date
  fees_cents: number
}

interface ReconciliationResult {
  matched: number
  mismatched: { internal: SettlementRecord; external: SettlementRecord }[]
  missing_internal: SettlementRecord[] // processor has it, ledger does not
  overdue: SettlementRecord[] // ledger has it, processor has not settled it in time
}

export async function reconcileSettlement(
  date: Date,
  processor: string,
): Promise<ReconciliationResult> {
  const externalRecords = await fetchSettlementReport(processor, date)
  // one day's report settles captures from earlier days, so don't filter the ledger by `date`
  const internalRecords = await fetchUnsettledLedgerEntries(processor, date)

  const keyOf = (r: SettlementRecord) => `${r.type}:${r.external_id}`
  const pending = new Map(internalRecords.map((r) => [keyOf(r), r]))
  const result: ReconciliationResult = { matched: 0, mismatched: [], missing_internal: [], overdue: [] }

  for (const external of externalRecords) {
    const internal = pending.get(keyOf(external))

    if (!internal) {
      result.missing_internal.push(external) // also catches duplicated report rows
      continue
    }
    pending.delete(keyOf(external))

    if (internal.amount_cents !== external.amount_cents || internal.currency !== external.currency) {
      result.mismatched.push({ internal, external })
    } else {
      result.matched++
    }
  }

  // unsettled entries are only a break once they are older than the payout lag
  result.overdue = [...pending.values()].filter((r) => isPastPayoutLag(r, date))

  return result
}

export async function handleReconciliationBreaks(
  result: ReconciliationResult,
): Promise<void> {
  const { mismatched, missing_internal, overdue } = result

  if (mismatched.length + missing_internal.length + overdue.length > 0) {
    await alertFinanceTeam({ mismatched, missing_internal, overdue })
  }
}
```

| Break                | Cause                                | Resolution                          |
| -------------------- | ------------------------------------ | ----------------------------------- |
| Missing in ledger    | Webhook missed / consumed late       | Replay webhook, post manual entry   |
| Missing in processor | Auth expired or voided               | Close internal record               |
| Amount mismatch      | Partial capture, FX rounding         | Verify capture amount, re-mark      |
| Duplicate            | Retry sent with a new or no idempotency key | Refund the duplicate         |
| Timing               | Settlement date rollover (TZ)        | Verify dates against processor cutoff |

### Webhook Reliability

Webhooks are the only path you have for events that happen *after* the synchronous response — captures, payouts, refunds, disputes, declines from offline issuers. They are at-least-once, sometimes out of order, sometimes delayed by hours, and occasionally never delivered. The consumer has to be idempotent on the event ID, indifferent to ordering, and able to dead-letter what it cannot process.

```mermaid
%% Diagram: Idempotent webhook consumer state machine
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    direction TB
    [*] --> Received: HTTP POST + signature
    Received --> Rejected: Bad signature or stale timestamp
    Received --> Deduped: event_id already processed
    Received --> Queued: Verified, return 200
    Queued --> Applying: Lock the payment
    Applying --> Applied: Change and event_id commit
    Applying --> Retrying: Transient failure
    Applying --> DLQ: Permanent failure
    Retrying --> Applying: Capped exponential backoff
    Retrying --> DLQ: Max attempts exceeded
    DLQ --> Queued: On-call replay
    Applied --> [*]
    Deduped --> [*]: Return 200, no-op
    Rejected --> [*]: 401
```

*Verify, deduplicate, enqueue and acknowledge; apply afterwards with bounded retries, a dead-letter queue and a replay path.*

The non-negotiable rules:

- **Verify the signature** on every request before parsing the body.
- **Reject requests whose signature timestamp is outside the tolerance** (Stripe's libraries default to 5 minutes) to defeat replay attacks. Check the delivery's signed timestamp, not the event's `created` time, or legitimate retries get dropped.
- **Dedupe by `event.id` in the database**, writing it in the same transaction as the side effect (an inbox table with a unique constraint), so a crash cannot leave one without the other. Stripe, for example, [retries failed deliveries for up to three days](https://docs.stripe.com/webhooks).
- **Do not rely on delivery order.** [Stripe does not guarantee it](https://docs.stripe.com/webhooks). Fetch the current object, or ignore events that would move the state machine backwards.
- **Lock per resource** when applying side effects; never let two events for the same payment race.
- **Return 2xx as soon as the event is durably queued**, not after applying it. The PSP retries on any non-2xx.
- **Dead-letter and alert** when retries exceed the budget; never silently swallow.
- **Sweep for missed events** by polling for payments stuck in a non-final state.

### Smart Routing

Smart routing picks a processor per transaction by card type, geography, ticket size, and live processor health. The deterministic core is a rule engine; the optimization layer (cost vs auth-rate) is usually a model trained on historical PSP outcomes.

```ts collapse={1-12, 55-70} title="smart-router.ts"
interface RoutingDecision {
  processor: "stripe" | "adyen" | "paypal"
  reason: string
  expected_auth_rate: number
  expected_cost_bps: number
}

interface TransactionContext {
  card_brand: string
  card_country: string
  card_funding: "credit" | "debit" | "prepaid"
  amount_cents: number
  currency: string
  merchant_country: string
}

// rates and costs below are illustrative
export function routeTransaction(ctx: TransactionContext): RoutingDecision {
  if (ctx.card_country === "US" && ctx.card_funding === "debit") {
    return {
      processor: "adyen",
      reason: "us_debit_cost_optimization",
      expected_auth_rate: 0.96,
      expected_cost_bps: 50,
    }
  }

  if (["DE", "FR", "GB", "NL", "ES", "IT"].includes(ctx.card_country)) {
    return {
      processor: "adyen",
      reason: "eu_local_acquiring",
      expected_auth_rate: 0.94,
      expected_cost_bps: 180,
    }
  }

  if (ctx.amount_cents > 100000) {
    return {
      processor: "stripe",
      reason: "high_value_auth_optimization",
      expected_auth_rate: 0.92,
      expected_cost_bps: 290,
    }
  }

  return {
    processor: "stripe",
    reason: "default",
    expected_auth_rate: 0.9,
    expected_cost_bps: 290,
  }
}

export async function processWithFailover(
  ctx: TransactionContext,
  paymentData: PaymentData,
): Promise<PaymentResult> {
  const primary = routeTransaction(ctx)
  const processors = [primary.processor, ...getFailoverProcessors(primary.processor)]

  for (const processor of processors) {
    try {
      return await processPayment(processor, paymentData)
    } catch (error) {
      if (isRetryableError(error)) continue // only errors that prove nothing was authorized
      throw error // permanent failure (e.g. card declined) — do not failover
    }
  }

  throw new Error("All processors failed")
}
```

> [!CAUTION]
> Failing over after a `card_declined` will not improve auth rates and risks duplicate auth holds on the cardholder. Failover is for transient infrastructure failures where you know nothing was authorized. A `network_timeout` leaves the outcome unknown: retry the same processor with the same idempotency key, or query and void, before sending the payment to another one, or you can charge twice.

Failover also needs a payment method the second processor can charge. A PSP token such as `pm_...` works only at the PSP that issued it, so real multi-PSP routing needs network tokens or a vault that you (or an orchestrator) control.

## Frontend Considerations

### PCI scope reduction at the edge

The single highest-leverage frontend decision is to never let the card number reach your origin server. The PSP's hosted iframe (Stripe Elements, Adyen Web Components) tokenizes the card directly with the PSP, and your backend only ever sees an opaque token like `pm_xxx`.

```tsx collapse={1-8, 40-50} title="checkout.tsx"
import { useState, type FormEvent } from "react"
import { loadStripe } from "@stripe/stripe-js"
import {
  Elements,
  CardElement,
  useStripe,
  useElements,
} from "@stripe/react-stripe-js"

const stripePromise = loadStripe(process.env.NEXT_PUBLIC_STRIPE_KEY!)

function CheckoutForm() {
  const stripe = useStripe()
  const elements = useElements()
  const [message, setError] = useState<string>()
  // One key per checkout attempt, so a network retry cannot charge twice. Rotate it after a decline.
  const [idempotencyKey] = useState(() => crypto.randomUUID())

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault()

    // Card data goes directly to Stripe; never touches your backend.
    const { error, paymentMethod } = await stripe!.createPaymentMethod({
      type: "card",
      card: elements!.getElement(CardElement)!,
      billing_details: { name: "Customer Name" },
    })

    if (error) {
      setError(error.message)
      return
    }

    // Only the token (pm_xxx) goes to your backend.
    await fetch("/api/payments", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({
        payment_method_token: paymentMethod.id,
        amount: 9999, // the server must derive this from the order, not trust the client
      }),
    })
  }

  // if the server answers `requires_action`, finish with the 3DS handler below
  return (
    <form onSubmit={handleSubmit}>
      <CardElement />
      {message && <p role="alert">{message}</p>}
      <button type="submit">Pay $99.99</button>
    </form>
  )
}

export function CheckoutPage() {
  return (
    <Elements stripe={stripePromise}>
      <CheckoutForm />
    </Elements>
  )
}
```

| Approach                | PCI surface                                | Effort                    |
| ----------------------- | ------------------------------------------ | ------------------------- |
| Direct card handling    | SAQ D (essentially the whole standard)     | Months of compliance work |
| PSP iframe tokenization | SAQ A, if eligible — see [SAQ A][saq-a]    | Hours to days             |
| Redirect to hosted page | SAQ A                                      | Minimal                   |

[saq-a]: https://blog.pcisecuritystandards.org/important-updates-announced-for-merchants-validating-to-self-assessment-questionnaire-a

The gap is large: SAQ A is a few dozen requirements (about 30 in v4.0, and fewer since [a January 2025 revision](https://blog.pcisecuritystandards.org/important-updates-announced-for-merchants-validating-to-self-assessment-questionnaire-a) removed some), while [SAQ D covers the full PCI control set](https://sprinto.com/blog/what-is-pci-saq/). Since that revision, merchants who embed a payment iframe must also [confirm their page is not susceptible to script attacks](https://blog.pcisecuritystandards.org/faq-clarifies-new-saq-a-eligibility-criteria-for-e-commerce-merchants) to use SAQ A; redirect-only checkouts are not subject to that criterion.

### 3D Secure challenge handling

```ts collapse={1-10, 30-40} title="3ds-handler.ts"
import { loadStripe } from "@stripe/stripe-js"

export async function handle3DSChallenge(
  clientSecret: string,
  paymentMethodId: string,
): Promise<{ success: boolean; error?: string }> {
  const stripe = await loadStripe(process.env.NEXT_PUBLIC_STRIPE_KEY!)

  const { error, paymentIntent } = await stripe!.confirmCardPayment(
    clientSecret,
    { payment_method: paymentMethodId },
  )

  if (error) return { success: false, error: error.message }
  // "requires_capture" is the success state for manual-capture payments
  if (paymentIntent?.status === "succeeded" || paymentIntent?.status === "requires_capture") {
    return { success: true }
  }

  return { success: false, error: "Authentication not completed" }
}
```

### Error UX

```ts title="payment-errors.ts"
const ERROR_MESSAGES: Record<string, string> = {
  card_declined: "Your card was declined. Please try a different card.",
  insufficient_funds: "Insufficient funds. Please try a different card.",
  expired_card: "Your card has expired. Please update your payment method.",
  incorrect_cvc: "The CVC code is incorrect. Please check and try again.",
  processing_error: "A processing error occurred. Please try again.",
  rate_limited: "Too many attempts. Please wait a moment and try again.",
}

export function getErrorMessage(declineCode: string): string {
  return ERROR_MESSAGES[declineCode] ?? "Payment failed. Please try again."
}
```

## Infrastructure Design

### Cloud-agnostic components

| Component           | Purpose                   | Requirements                       |
| ------------------- | ------------------------- | ---------------------------------- |
| API gateway         | Rate limiting, auth, WAF  | High availability, DDoS protection |
| Application servers | Payment processing        | Horizontal scaling, idempotent     |
| Primary database    | Payments, ledger          | ACID, strong consistency           |
| Cache               | Idempotency, sessions     | Sub-ms latency                     |
| Message queue       | Async processing          | Exactly-once or idempotent consumers |
| Event stream        | Audit, analytics          | High throughput, retention         |
| Secrets manager     | API keys, encryption keys | HSM-backed, audit logging          |

### AWS reference architecture

```mermaid
%% Diagram: AWS reference architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge["Edge"]
        CF["CloudFront + WAF + Shield"]
    end

    subgraph Compute["Compute"]
        ALB["Application Load Balancer"]
        ECS["ECS Fargate (API + webhook receiver)"]
        LAMBDA["Lambda (webhook processor)"]
    end

    subgraph Data["Data"]
        RDS[("RDS PostgreSQL Multi-AZ")]
        REDIS[("ElastiCache Redis (idempotency)")]
        SQS["SQS FIFO (5-min dedup)"]
        STREAM["Kinesis Data Streams"]
        S3[("S3 (settlement archives)")]
    end

    subgraph Security["Security + ops"]
        KMS["AWS KMS (CMK)"]
        SECRETS["Secrets Manager"]
        CW["CloudWatch + X-Ray"]
    end

    Users["Cardholders"] --> CF
    PSP["PSP webhooks"] --> CF
    CF --> ALB
    ALB --> ECS
    ECS --> RDS
    ECS --> REDIS
    ECS --> SQS
    SQS --> LAMBDA
    LAMBDA --> RDS
    LAMBDA --> STREAM
    STREAM --> S3
    ECS --> KMS
    ECS --> SECRETS
    ECS --> CW
```

*Webhooks are verified by the API tier, queued on SQS FIFO and applied by Lambda.*

| Service           | Configuration                      | Rationale                |
| ----------------- | ---------------------------------- | ------------------------ |
| RDS PostgreSQL    | db.r6g.xlarge, Multi-AZ, encrypted | ACID, HA, compliance     |
| ElastiCache Redis | r6g.large, cluster mode, 3 nodes   | Idempotency, low latency |
| ECS Fargate       | 2 vCPU, 4 GB, autoscale 2–20       | Predictable performance  |
| SQS FIFO          | Group ID = payment, dedup ID = event; 3,000 msg/s batched without high-throughput mode | Serialises each payment. Dedup lasts 5 minutes only, so still dedupe in the database |
| KMS               | Customer-managed CMKs              | Encryption key control   |
| CloudWatch        | 1-minute metrics, alarms           | Observability            |

### Self-hosted alternatives

| Managed         | Self-hosted          | Trade-off                          |
| --------------- | -------------------- | ---------------------------------- |
| RDS PostgreSQL  | PostgreSQL on EC2    | More control, operational burden   |
| ElastiCache     | Redis Cluster on EC2 | Cost at scale                      |
| SQS FIFO        | Kafka                | Higher throughput, more complexity |
| Secrets Manager | HashiCorp Vault      | Full control, more ops overhead    |

## Variations

### ACH and bank transfers

ACH has fundamentally different timing and failure modes than cards. It's a batch network, not real-time, and "settled" doesn't mean "irrevocable" — returns can come back days later.

```ts title="ach-payment.ts"
export async function initiateACHPayment(
  customerId: string,
  paymentMethodId: string, // us_bank_account collected client-side, never raw account numbers
  amount: number,
  acceptance: { ip: string; userAgent: string },
  idempotencyKey: string,
): Promise<{ status: string; estimated_settlement: Date }> {
  const intent = await stripe.paymentIntents.create(
    {
      amount,
      currency: "usd",
      customer: customerId,
      payment_method: paymentMethodId,
      payment_method_types: ["us_bank_account"],
      confirm: true,
      // the mandate: evidence that the account holder authorised this debit
      mandate_data: {
        customer_acceptance: {
          type: "online",
          online: { ip_address: acceptance.ip, user_agent: acceptance.userAgent },
        },
      },
    },
    { idempotencyKey },
  )

  // "processing" means submitted, not paid
  return {
    status: intent.status,
    estimated_settlement: addBusinessDays(new Date(), 4), // Stripe standard ACH debit: T+4
  }
}
```

[Nacha's Same-Day ACH program runs three processing windows](https://www.frbservices.org/resources/resource-centers/same-day-ach/fedach-processing-schedule.html); the per-payment limit has been \$1 million since March 2022 and [rises to \$10 million on September 17, 2027](https://www.nacha.org/news/same-day-ach-payment-limit-increase-10-million):

| Window | ODFI submission cutoff (ET) | Settlement (ET) |
| ------ | --------------------------- | --------------- |
| First  | 10:30 a.m.                  | 1:00 p.m.       |
| Second | 2:45 p.m.                   | 5:00 p.m.       |
| Third  | 4:45 p.m.                   | 6:00 p.m.       |

Standard ACH [settles in one to two banking days](https://www.nacha.org/content/how-ach-payments-work) (debits no later than the next banking day); a processor's funds availability can be slower.

**Failure modes** (a partial list of [ACH return codes](https://ramp.com/blog/ach-return-codes)):

| Return code | Reason                          | RDFI return window         |
| ----------- | ------------------------------- | -------------------------- |
| R01         | Insufficient funds (NSF)        | 2 banking days             |
| R09         | Uncollected funds               | 2 banking days             |
| R02 / R03 / R04 | Account closed / no account / invalid number | 2 banking days   |
| R05 / R07 / R10 / R11 | Unauthorized debit (consumer claim) | 60 calendar days  |

> [!WARNING]
> Treat ACH as "provisional" until at least the unauthorized-return window closes. Do not ship goods or release funds for high-value ACH receipts until you accept the credit risk that an R10 may surface up to 60 calendar days later.

#### Real-time rails

Real-time rails settle in seconds, around the clock, with finality, and mostly use ISO 20022 messaging (UPI uses NPCI's own specification). They are credit-push and irrevocable, and they compete with cards and ACH for account-to-account payments.

| Rail                    | Region | Per-payment limit | Notes |
| ----------------------- | ------ | ----------------- | ----- |
| RTP                     | US     | [\$10M since Feb 9, 2025](https://www.theclearinghouse.org/payment-systems/Articles/2025/02/BNY_$10M_Payment_RTP-Network_02-10-2025) (was \$1M) | Run by The Clearing House |
| FedNow                  | US     | [\$10M since November 2025](https://www.frbservices.org/news/press-releases/090525-fednow-transaction-limit-increase/); institutions can set lower | Federal Reserve, launched July 2023 with a \$100,000 default limit |
| SEPA Instant (SCT Inst) | EU/EEA | The €100,000 scheme maximum was [removed in October 2025](https://cashmanagement.bnpparibas.com/sites/default/files/2025-03/FAQ%20Instant%20Payment%20Regulation%20%20VoP.pdf); PSPs may set their own | Euro-area PSPs had to receive from Jan 9, 2025 and send from Oct 9, 2025; [non-euro EU states](https://www.ecb.europa.eu/paym/retail/instant_payments/html/instant_payments_regulation.en.html) follow on Jan 9 and Jul 9, 2027 |
| UPI                     | India  | Set by NPCI; varies by transaction category | NPCI-operated |
| Pix                     | Brazil | No scheme-level cap; banks set per-customer limits | Run by the central bank (BCB) |

Engineering implications: no card-style chargeback (recovery schemes such as Pix's Special Return Mechanism are narrower), so the fraud check has to be inline and tight; settlement is final inside the SLA, so the ledger must record the credit immediately and the reconciliation feed becomes near-real-time instead of nightly.

### Subscriptions and dunning

Subscription billing is just `createPayment` on a schedule, plus a deterministic retry ladder when a renewal fails.

```ts collapse={1-12, 50-65} title="subscription-service.ts"
interface Subscription {
  id: string
  customer_id: string
  plan_id: string
  status: "active" | "past_due" | "canceled"
  current_period_end: Date
  payment_method_id: string
}

const RETRY_SCHEDULE = [1, 3, 5, 7] // days after failure (smart retries refine this)

export async function processSubscriptionRenewal(
  subscription: Subscription,
  attemptNumber = 0,
): Promise<void> {
  const plan = await getPlan(subscription.plan_id)

  try {
    const payment = await createPayment({
      amount: plan.amount_cents,
      currency: plan.currency,
      customer_id: subscription.customer_id,
      payment_method_id: subscription.payment_method_id,
      idempotency_key:
        // a new key per dunning attempt, or the cached decline is replayed
        `sub_${subscription.id}_${subscription.current_period_end.toISOString()}_${attemptNumber}`,
    })

    if (payment.status === "succeeded") {
      await extendSubscription(subscription.id)
    }
  } catch (error) {
    // unknown outcome (timeout, 5xx): let the job runner retry with the same key
    if (!isDeclinedError(error)) throw error

    // lost or stolen card and the like: retrying is pointless until the customer replaces it
    if (isHardDecline(error)) {
      await markSubscriptionPastDue(subscription.id)
      await notifyCustomerPaymentFailed(subscription.customer_id)
      return
    }

    if (attemptNumber < RETRY_SCHEDULE.length) {
      if (attemptNumber === 0) {
        await markSubscriptionPastDue(subscription.id)
        await notifyCustomerPaymentFailed(subscription.customer_id)
      }
      await scheduleRetry(subscription.id, RETRY_SCHEDULE[attemptNumber], attemptNumber + 1)
    } else {
      await cancelSubscription(subscription.id, "payment_failed")
      await notifyCustomerCanceled(subscription.customer_id)
    }
  }
}

async function handleRetry(
  subscriptionId: string,
  attemptNumber: number,
): Promise<void> {
  const subscription = await getSubscription(subscriptionId)
  await processSubscriptionRenewal(subscription, attemptNumber)
}
```

Separate soft declines (insufficient funds) from hard ones. [Stripe's own retry logic does not re-attempt a hard decline](https://docs.stripe.com/billing/revenue-recovery/smart-retries) until there is a new payment method.

### Multi-currency and FX

Amounts are integers in the currency's minor unit, and not every currency has two decimals (JPY has none, KWD has three), so never hard-code a factor of 100. Store the quoted rate with the payment; refunds and disputes happen at a later rate, and someone absorbs the difference.

```ts title="fx-service.ts"
interface FXQuote {
  from_currency: string
  to_currency: string
  rate: number
  expires_at: Date
}

export async function getQuote(
  fromCurrency: string,
  toCurrency: string,
  amount: number,
): Promise<FXQuote> {
  const rate = await fetchCurrentRate(fromCurrency, toCurrency)

  return {
    from_currency: fromCurrency,
    to_currency: toCurrency,
    rate,
    expires_at: new Date(Date.now() + 60 * 1000), // 60-second quote
  }
}

export async function captureWithFX(
  paymentId: string,
  quote: FXQuote,
): Promise<void> {
  if (new Date() > quote.expires_at) {
    throw new Error("FX quote expired")
  }

  await capturePayment(paymentId, {
    fx_rate: quote.rate,
    settlement_currency: quote.to_currency,
  })
}
```

### Disputes and chargebacks

A dispute moves money backwards without your consent. [The network debits the amount and fees as soon as it opens](https://docs.stripe.com/disputes/how-disputes-work); you accept it or send evidence by a deadline (usually 7–21 days later, by Stripe's account), and the issuer's decision typically takes another 60–75 days after that.

- On `charge.dispute.created`, book the debit, mark the payment `disputed`, and open a case carrying the deadline. Alert on deadlines, because a missed one is a lost dispute.
- Capture evidence at purchase time (delivery proof, device and IP, 3DS result, terms accepted). Reconstructing it weeks later rarely works.
- Do not issue a refund while a dispute is open, or the customer can be paid twice.
- On close, reverse the ledger entry if you won; leave it if you lost.
- Watch the dispute rate. Card networks run monitoring programmes for merchants whose rate is too high.

## Terminology

- **PAN** (Primary Account Number) — the card number, usually 16 digits (13–19 are allowed).
- **PCI DSS** (Payment Card Industry Data Security Standard) — the security standard for card data handling.
- **SAQ** (Self-Assessment Questionnaire) — PCI compliance verification form; SAQ A is the smallest, SAQ D the largest.
- **Interchange** — the per-transaction fee the acquirer pays the issuer; varies hugely by card brand, MCC, and region.
- **Authorization** — a hold placed on the cardholder's available credit.
- **Capture** — finalization of an authorized transaction for settlement.
- **Settlement** — transfer of funds from issuer to acquirer to merchant.
- **3D Secure (3DS)** — protocol for authenticating card-not-present transactions; 3DS 2 (EMV 3DS) is the current generation.
- **SCA** (Strong Customer Authentication) — the EU PSD2 requirement for two-factor authentication on most CNP transactions.
- **CIT / MIT** — cardholder-initiated transaction / merchant-initiated transaction.
- **ACH** (Automated Clearing House) — US bank-to-bank batch transfer network.
- **Chargeback** — a disputed transaction reversed by the card network.
- **EAI** — Estimated Authorization Indicator (used by lodging, cruise, and rental for extended capture windows).

## References

- [Stripe API Documentation](https://docs.stripe.com/api) — comprehensive payment API reference.
- [Stripe: Idempotent Requests](https://docs.stripe.com/api/idempotent_requests) — canonical idempotency key contract and 24-hour window.
- [Stripe: Designing robust APIs with idempotency](https://stripe.com/blog/idempotency) — engineering rationale.
- [Stripe Radar: Risk evaluations](https://docs.stripe.com/radar/risk-evaluation) — score scale and default thresholds.
- [Stripe Engineering: How we built Stripe Radar](https://stripe.dev/blog/how-we-built-it-stripe-radar) — model architecture and latency.
- [Stripe: A primer on machine learning for fraud detection](https://stripe.com/guides/primer-on-machine-learning-for-fraud-protection) — retraining and its effect on recall.
- [PCI SSC: SAQ A updates](https://blog.pcisecuritystandards.org/important-updates-announced-for-merchants-validating-to-self-assessment-questionnaire-a) and [eligibility FAQ](https://blog.pcisecuritystandards.org/faq-clarifies-new-saq-a-eligibility-criteria-for-e-commerce-merchants) — the outsourced-tokenization questionnaire.
- [Mastercard: Site Data Protection and PCI](https://www.mastercard.us/en-us/business/overview/safety-and-security/security-recommendations/site-data-protection-PCI.html) — merchant and service provider levels.
- [Stripe: Webhooks](https://docs.stripe.com/webhooks) — retries, ordering, signatures.
- [Stripe: How disputes work](https://docs.stripe.com/disputes/how-disputes-work) — dispute flow and deadlines.
- [Visa: Authorization framework changes (April 13, 2024)](https://corporate.visa.com/content/dam/VCOM/regional/na/us/support-legal/documents/authorization-framework-will-be-updated-to-simplify-authorization-processing-time-frames.pdf) — updated MIT, CIT, CP, and lodging windows.
- [Visa: 3D Secure 2 — your guide to safer transactions](https://corporate.visa.com/en/solutions/visa-protect/insights/3d-secure.html) — 3DS 2 overview.
- [Visa Canada: 3-D Secure 2.0 infographic](https://www.visa.ca/dam/VCOM/regional/na/canada/security/security-documents/3ds-2-0-infographic.pdf) — 70% / 85% figures from a risk-based-authentication case study.
- [Adyen: Intelligent Payment Routing — US debit](https://www.adyen.com/press-and-media/adyens-intelligent-payment-routing-usdebit) — 26% / 0.22% pilot results, 52–55% top-end savings.
- [Nacha: Same Day ACH limit increase to \$10 million](https://www.nacha.org/news/same-day-ach-payment-limit-increase-10-million) — \$1M since March 2022, \$10M from September 17, 2027.
- [Federal Reserve: FedACH processing schedule](https://www.frbservices.org/resources/resource-centers/same-day-ach/fedach-processing-schedule.html) — submission and settlement times.
- [Nacha: How ACH Payments Work](https://www.nacha.org/content/how-ach-payments-work) — ACH network specifications.
- [Visa Annual Report FY2024](https://s29.q4cdn.com/385744025/files/doc_downloads/2024/Visa-Fiscal-2024-Annual-Report.pdf) — 233.8B network transactions in FY2024.
- [Visa Inc. fact sheet](https://www.visa.co.uk/dam/VCOM/download/corporate/media/visanet-technology/aboutvisafactsheet.pdf) — 65,000+ TPS peak network capacity.
- [Stripe Engineering: 99.999% uptime with zero-downtime data migrations](https://stripe.dev/blog/how-stripes-document-databases-supported-99.999-uptime-with-zero-downtime-data-migrations) — published historical uptime.
- [Stripe pricing](https://stripe.com/pricing) — 2.9% + \$0.30 standard US online card fee.
- [Martin Fowler: Accounting patterns](https://martinfowler.com/eaaDev/AccountingNarrative.html) — double-entry accounting patterns.
