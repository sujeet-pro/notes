---
title: CSP Violation Reporting Pipeline at Scale
description: "How browsers emit CSP violation reports, what each transport (report-uri, report-to, Reporting-Endpoints, SecurityPolicyViolationEvent) actually does, and a fire-and-forget WebFlux + Kafka + Valkey + Snowflake reference design sized for an assumed 50k baseline and 500k+ burst RPS."
date: 2026-02-10
lastVerified: 2027-01-02
tags: ["web-security", "system-design", architecture, "data-engineering", csp, kafka, observability]
---
# CSP Violation Reporting Pipeline at Scale

Browsers report [Content Security Policy](https://www.w3.org/TR/CSP3/) violations on their own initiative, in bursts, and in enormous numbers. Each report is worth very little; the aggregate is worth a lot. That is the wrong shape for a transactional logging service, and for a generic error tracker once traffic gets serious.

This note covers both ends. The **browser side** is what the user agent emits, over which transport, with which edge cases (`'report-sample'`, the `Reporting-Endpoints` migration, Trusted Types) and what noise comes along. The **server side** is a reference design that treats reports as a streaming-analytics problem: a fire-and-forget WebFlux endpoint, Kafka as a shock absorber, a short Valkey deduplication window, and Snowpipe Streaming into a clustered Snowflake table. It is sized against assumed design targets, not measured traffic: a 50k requests-per-second (RPS) baseline and 500k+ RPS bursts, without backpressure reaching the browser.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Clients"]
        B["Browsers<br/>CSP Reports"]
    end

    subgraph EKS["Kubernetes Cluster (EKS)"]
        LB["Load Balancer<br/>(ALB / NLB)"]
        API["Ingestion Service<br/>Spring WebFlux + Netty"]
        CONS["Consumer Service<br/>Kafka consumer"]
    end

    subgraph AWS["AWS Managed Services"]
        K[("Kafka / MSK<br/>topic: csp-violations")]
        R[("Valkey / ElastiCache<br/>dedup window")]
        S3[("S3<br/>staging buckets")]
    end

    subgraph Storage["Storage & Analytics"]
        SF[("Snowflake DW")]
        PG[("Postgres<br/>(dev only)")]
        G["Grafana"]
    end

    B -->|"POST /csp/report"| LB --> API
    API -->|"async produce"| K
    K -->|"poll batch"| CONS
    CONS -->|"check + set hash"| R
    CONS -->|"Snowpipe Streaming (rows)"| SF
    CONS -.->|"bulk replay / backfill files"| S3 -.->|"Snowpipe"| SF
    CONS -.->|"dev path"| PG
    SF --> G
```

*Browsers post to a non-blocking API, Kafka buffers, and consumers deduplicate through Valkey before writing to Snowflake.*

## Mental model

The pipeline is five steps: browsers burst, an API accepts without waiting on anything downstream, Kafka absorbs the spike, a short window removes duplicates, and an OLAP store answers aggregate questions. Four decisions follow from that shape:

| Decision                  | Optimizes for             | Sacrifices                                          |
| :------------------------ | :------------------------ | :-------------------------------------------------- |
| `acks=1` on the producer  | Lower ingest latency      | Durability: rare loss if a partition leader fails   |
| 10-minute dedup window    | Storage cost, query noise | Per-event fidelity: identical violations collapse   |
| 24-hour Kafka retention   | Cost                      | Replay beyond 24 hours                              |
| Stateless API             | Horizontal scaling        | Per-session rate limiting (push that to a WAF)      |

> [!IMPORTANT]
> This design fits high-volume telemetry where individual events are expendable and trends drive action. It does **not** fit audit logs, alerting on individual violations, or compliance scenarios that need guaranteed delivery. For those, switch the producer to `acks=all`, extend Kafka retention, and make the ingest path durable before it acknowledges.

## 1. Why CSP reports need a different shape than ordinary logs

Modern browsers emit a JSON document every time a page violates one of its [Content Security Policy directives](https://www.w3.org/TR/CSP3/#csp-directives) — a blocked script, an inline style, a forbidden frame ancestor, an image from a disallowed source. Aggregating those reports lets a security team:

- Spot misconfigured policies and false positives before they trigger a customer report.
- Detect XSS and supply-chain attempts in production.
- Track the rollout health of a new policy across many properties.

The traffic shape is the wedge. A page that breaks a policy on every navigation will issue hundreds of reports per session per browser. A misconfigured policy rolled out to a high-traffic property can produce a 10× burst within minutes. The data is high-volume and low-value per individual event — most reports duplicate one another within seconds.

Treating those reports as transactional logs forces every spike through a synchronous database, so ingestion is only as healthy as that database, and you pay to store every copy of the same report. The streaming-analytics framing fixes both: ingestion answers without waiting for anything downstream, and only deduplicated events reach storage.

## 2. Browser-side reporting

CSP violations show up to your code in two places — in the **page itself** as a DOM event, and **out-of-band** as a POST from the user agent. Most pipelines consume only the second; the first is still useful for client-side telemetry, debugging, and Trusted Types rollouts where you want sub-second feedback.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant Page as Page<br/>(CSP enforced)
    participant Doc as Document<br/>(securitypolicyviolation event)
    participant UA as User-Agent<br/>Reporting Queue
    participant Legacy as Legacy endpoint<br/>(report-uri)
    participant Modern as Modern endpoint<br/>(Reporting-Endpoints)

    Note over Page: A directive is violated<br/>(blocked-uri, inline, eval, ...)
    Page->>Doc: fire SecurityPolicyViolationEvent
    Note over Doc: In-page handler can<br/>capture, sample, log
    alt report-to directive present and supported
        Page->>UA: queue report (type=csp-violation)
        UA-->>Modern: POST application/reports+json<br/>credentials: same-origin<br/>(may batch)
        Modern-->>UA: 2xx OK / 410 Remove Endpoint
    else report-uri only, or older browser
        Page-->>Legacy: POST application/csp-report<br/>(deprecated body, one report per POST)
    end
    Note over UA,Modern: Out-of-band, best-effort,<br/>retried by the user agent
```

*A violation always fires the in-page event. The network report takes either the `report-to` path or the legacy `report-uri` path.*

### 2.1 In-page: `SecurityPolicyViolationEvent`

When a directive is violated, the user agent fires a [`securitypolicyviolation`](https://www.w3.org/TR/CSP3/#report-violation) event at the relevant target (a `Document`, an `Element`, or a `WorkerGlobalScope`). The dispatched object is a `SecurityPolicyViolationEvent` with the [IDL defined in CSP3 §5.1](https://www.w3.org/TR/CSP3/#violation-events). It is Baseline Widely available: supported in Chromium, Firefox and Safari since 2018 ([MDN](https://developer.mozilla.org/en-US/docs/Web/API/SecurityPolicyViolationEvent#browser_compatibility)).

```js title="in-page-reporter.js"
document.addEventListener("securitypolicyviolation", (e) => {
  navigator.sendBeacon("/csp/in-page", JSON.stringify({
    documentURI: e.documentURI,
    effectiveDirective: e.effectiveDirective,
    blockedURI: e.blockedURI,
    sample: e.sample,
    disposition: e.disposition,
    sourceFile: e.sourceFile,
    lineNumber: e.lineNumber,
  }));
});
```

Two reasons to wire this up even when the out-of-band path exists:

1. **Latency.** The Reporting API delivers reports on the user-agent's own schedule — the spec only says the agent "SHOULD make an effort to deliver reports as soon as possible after queuing" ([Reporting §3.5](https://www.w3.org/TR/reporting-1/#send-reports)). The in-page event fires synchronously inside the violating context, which is what you want for dev-tools overlays or for correlating against the click handler that triggered it.
2. **Coverage.** Worker contexts can observe their own violations. So can `iframe` documents under your control.

The same handler is the cleanest place to **down-sample at the source** before ever hitting the network — see [§2.6](#26-sampling-and-rate-limiting-at-the-browser).

### 2.2 Out-of-band: the Reporting API

The Reporting API is the framework that owns out-of-band browser-emitted reports — CSP, [Network Error Logging](https://w3c.github.io/network-error-logging/), deprecation reports, intervention reports, crash reports. Its W3C draft (Working Draft, 2025-06-11) defines the wire contract that matters here:

- The endpoint receives a POST whose `Content-Type` is `application/reports+json` ([Reporting §3.5.2](https://www.w3.org/TR/reporting-1/#try-delivery)).
- The body is a JSON array — each element is `{ "type": "csp-violation", "age": <ms>, "url": <stripped page URL>, "user_agent": <UA>, "body": { ... } }`.
- The request is sent with [credentials mode `same-origin`](https://www.w3.org/TR/reporting-1/#try-delivery), meaning cross-origin endpoints get **no cookies**. Plan authentication around that: put a key in the endpoint URL (as Sentry does), never rely on a session cookie. The browser writes the body, so you cannot add a token to it.
- A `2xx` response is treated as `Success`. A `410 Gone` returns `Remove Endpoint` and the user agent stops sending — cheap kill-switch when an endpoint is being decommissioned.
- The user agent is allowed to **batch** multiple reports in one POST and to **defer** delivery — the spec does not promise prompt delivery, only best-effort.

The endpoint URL itself **must be `Potentially Trustworthy`** — i.e. HTTPS or `localhost` ([Reporting §3.2](https://www.w3.org/TR/reporting-1/#header)). Plain-HTTP endpoints are silently ignored.

### 2.3 `report-uri` vs `report-to` vs `Reporting-Endpoints`

Several mechanisms coexist. They differ in name, body format and browser support, so picking wrong leaves you blind to part of your traffic.

| Mechanism                      | Header / directive                     | Body `Content-Type`        | Spec status (Jan 2027)                                                                                                                                                                                | Browser support (Jan 2027)                                       |
| :----------------------------- | :------------------------------------- | :------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------- |
| Legacy `report-uri`            | CSP directive `report-uri <url>`       | `application/csp-report`   | **Deprecated** but still normative ([CSP3 §6.5.1](https://www.w3.org/TR/CSP3/#directive-report-uri)); body defined in [CSP3 §5.3 — Obtain the deprecated serialization of violation](https://www.w3.org/TR/CSP3/#deprecated-serialize-violation) | Chromium, Firefox, Safari                                        |
| Modern `report-to` directive   | CSP directive `report-to <name>`       | `application/reports+json` | Current path ([CSP3 §6.5.2](https://www.w3.org/TR/CSP3/#directive-report-to)); routes via the [Reporting endpoint](https://www.w3.org/TR/reporting-1/#endpoint) named in `Reporting-Endpoints`        | Chromium, Safari 16.4+, Firefox 149+ (March 2026)                |
| `Reporting-Endpoints` header   | HTTP response header                   | `application/reports+json` | Current path ([Reporting §3.2](https://www.w3.org/TR/reporting-1/#header)); structured-fields dictionary, HTTPS only                                                                                  | Chromium 96+, Firefox 130+, Safari 16.4+                         |
| Deprecated `Report-To` header  | HTTP response header                   | `application/reports+json` | Superseded by `Reporting-Endpoints` (per [MDN `Report-To`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Report-To)); never reached cross-browser baseline                       | Chromium, Firefox 149+, not Safari; do not use in new sites      |

The selection rule inside the user agent is unambiguous: when a single policy contains both `report-uri` **and** `report-to`, the modern directive wins and the legacy POST is **suppressed** ([CSP3 §5.5 — Report a violation](https://www.w3.org/TR/CSP3/#report-violation), step "If violation's policy's directive set contains a directive named `report-to`, skip the remaining substeps"). Concretely, as of January 2027:

- **Current Chromium, Safari (16.4+) and Firefox (149+)** see `report-to`, ignore `report-uri`, and POST `application/reports+json` to the URL named by `Reporting-Endpoints` ([MDN compatibility data](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/report-to#browser_compatibility)).
- **Older browsers**, including Firefox releases before 149 (and the Firefox 140 ESR line), do not act on `report-to`, so they fall back to `report-uri` and POST the deprecated `application/csp-report` body.

While those older browsers are still in your traffic, the durable production posture is **both directives on the same policy**, served behind the same backend, with the parser dispatching on `Content-Type`:

```http title="csp-headers.http"
Reporting-Endpoints: csp-endpoint="https://csp.example.com/r"
Content-Security-Policy:
  default-src 'self';
  script-src 'self' 'nonce-r4nd0m';
  report-to csp-endpoint;
  report-uri https://csp.example.com/r
```

> [!CAUTION]
> A `Reporting-Endpoints` value is an ordinary URL, so vendors that authenticate with query parameters can keep them: [Sentry](https://docs.sentry.io/platforms/javascript/guides/solid/security-policy-reporting/) and [Datadog](https://docs.datadoghq.com/integrations/content_security_policy_logs/) both document their key in the `Reporting-Endpoints` URL. What does change is the body format. Confirm that your collector accepts `application/reports+json` before adding `report-to`, because supporting browsers then skip `report-uri` entirely.

### 2.4 `Content-Security-Policy-Report-Only` for staged rollout

Every policy change should ship behind [`Content-Security-Policy-Report-Only`](https://www.w3.org/TR/CSP3/#header-content-security-policy-report-only) first. The header is parsed identically to `Content-Security-Policy` but its [disposition](https://www.w3.org/TR/CSP3/#violation-disposition) is `"report"` instead of `"enforce"` — every violation is reported, **nothing is blocked**.

```http title="staged-rollout.http"
Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-r4nd0m'
Content-Security-Policy-Report-Only:
  default-src 'self';
  script-src 'self' 'nonce-r4nd0m' 'strict-dynamic';
  report-to csp-endpoint
```

Both headers can ride the same response — the user agent treats them as independent policies. The standard rollout loop is:

1. Ship the candidate policy in `-Report-Only` for 1–2 weeks.
2. Drain false positives (extensions, inline analytics, vendor scripts) — see [§6](#6-analysis-and-response).
3. Promote the candidate to `Content-Security-Policy` once the noise floor is stable.

Two spec-level constraints to remember:

- `Content-Security-Policy-Report-Only` is **not** honored inside a `<meta>` element — neither are `report-uri`, `frame-ancestors`, or `sandbox` ([CSP3 §3.3](https://www.w3.org/TR/CSP3/#meta-element)).
- A report-only policy without a `report-uri`/`report-to` directive is silent on the network — the in-page event still fires, but nothing is delivered to your endpoint. Easy mistake to make when copy-pasting from a meta-tag policy.

### 2.5 Trusted Types interplay

[Trusted Types](https://www.w3.org/TR/trusted-types/) ride on the same CSP delivery and the same reporting transport. Two new directives:

- [`require-trusted-types-for 'script'`](https://www.w3.org/TR/trusted-types/#require-trusted-types-for-csp-directive) — turns DOM XSS injection sinks (`innerHTML`, `eval`, `Element.setAttribute("on*", …)`, etc.) into errors when called with a raw string.
- [`trusted-types <policy-list>`](https://www.w3.org/TR/trusted-types/#trusted-types-csp-directive) — restricts which `TrustedTypePolicy` names can be created.

Both directives report violations through the **same** machinery as a normal CSP violation — the `effectiveDirective` is `require-trusted-types-for` or `trusted-types`, the `blockedURI` is `trusted-types-policy` or `trusted-types-sink`, and the `sample` carries the offending string (subject to `'report-sample'`). Two practical implications:

1. **Trusted Types rollouts are exactly the same shape as a CSP rollout** — start in `Content-Security-Policy-Report-Only`, drive the report stream to zero on the candidate directive, then promote.
2. The `default` policy is special: when a sink is passed a string and a policy named `"default"` exists, the user agent calls it implicitly. In **report-only** mode, if the default policy returns `null`/`undefined`, the original string is still used and a violation is reported — useful to instrument what would have been blocked without breaking the page. An exception thrown by the default policy is *not* swallowed; it propagates to the caller even in report-only mode ([Trusted Types §2.3.5](https://www.w3.org/TR/trusted-types/#default-policy-hdr)).

Your ingestion pipeline does not need a separate code path for Trusted Types reports — they are just CSP violations with new directive names. Make sure your dashboards bucket on `effective-directive` not on `blocked-uri`, otherwise Trusted Types signal will be invisible.

### 2.6 Sampling and rate-limiting at the browser

The browser has no built-in sampling for CSP reports — once a directive is violated, the user agent will queue a report. There are two practical knobs:

- **`'report-sample'` source-list keyword.** When present in a directive's value, the violation includes the first 40 characters of the offending inline content as a `sample` ([CSP3 §2.4](https://www.w3.org/TR/CSP3/#framework-violation), [CSP3 §6.7.3](https://www.w3.org/TR/CSP3/#match-element-to-source-list)). Without it, the `sample` field is the empty string — and you lose the only field that distinguishes one inline-script violation from another. Always include it.
- **In-page coalescing.** A `securitypolicyviolation` listener can drop obvious duplicates before calling `sendBeacon`. That only thins your own in-page telemetry; the user agent still queues the out-of-band reports.

For everything else — per-IP, per-property, per-directive throttling — the work belongs at the edge (WAF, load balancer, or the ingestion service itself). Browsers will keep firing.

## 3. Wire formats

### 3.1 Legacy body (`application/csp-report`)

```json title="legacy-csp-report.json" collapse={1, 11-12}
{
  "csp-report": {
    "document-uri": "https://example.com/page",
    "blocked-uri": "https://evil.com/script.js",
    "violated-directive": "script-src 'self'",
    "effective-directive": "script-src",
    "original-policy": "script-src 'self'; report-uri /csp",
    "disposition": "enforce",
    "status-code": 200
  }
}
```

The body is defined verbatim in [CSP3 §5.3 — Obtain the deprecated serialization of violation](https://www.w3.org/TR/CSP3/#deprecated-serialize-violation). Field names are kebab-case (carried over from the original CSP1 spec); the `script-sample` field — yes, named that even when the violation is a stylesheet — carries the 40-character sample when `'report-sample'` is set.

### 3.2 Modern body (`application/reports+json`)

```json title="modern-reporting-api.json" collapse={1, 16-18}
[
  {
    "type": "csp-violation",
    "age": 53531,
    "url": "https://example.com/page",
    "user_agent": "Mozilla/5.0 ...",
    "body": {
      "documentURL": "https://example.com/page",
      "blockedURL": "https://evil.com/script.js",
      "effectiveDirective": "script-src-elem",
      "originalPolicy": "script-src 'self'; report-to csp-endpoint",
      "disposition": "enforce",
      "statusCode": 200,
      "sample": "console.log(\"ma"
    }
  }
]
```

The `body` member matches the IDL of [`CSPViolationReportBody`](https://www.w3.org/TR/CSP3/#dictdef-cspviolationreportbody) — `camelCase` (note `documentURL` / `blockedURL`, where the in-page event uses `documentURI` / `blockedURI`), `effectiveDirective` instead of `violated-directive`, `blockedURL` instead of `blocked-uri`, `sample` (no `script-` prefix). The outer envelope (`type`, `age`, `url`, `user_agent`) is the generic Reporting API frame from [Reporting §2.2](https://www.w3.org/TR/reporting-1/#concept-reports).

| Aspect          | Legacy (`report-uri`)  | Modern (Reporting API)                                                                                                                                            |
| :-------------- | :--------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wrapper         | `csp-report` object    | Array of report objects                                                                                                                                           |
| Field naming    | `kebab-case`           | `camelCase` inside `body`                                                                                                                                         |
| Directive field | `violated-directive`   | `effectiveDirective`                                                                                                                                              |
| Code sample     | `script-sample`        | `sample` — first 40 chars; only populated when the directive includes [`'report-sample'`](https://developer.mozilla.org/en-US/docs/Web/API/CSPViolationReport/sample) |
| Batching        | Single report per POST | May batch multiple reports in one POST                                                                                                                            |
| Credentials     | Browser default        | `same-origin` only (cross-origin endpoint gets no cookies)                                                                                                        |

The consumer normalizes both formats into [one schema](#56-internal-schema-normalised) before hashing. Keep that parsing in one place; it gets edited every time a browser ships a new field.

## 4. Server pipeline shape

Whether it ends in a vendor product or a self-hosted Kafka stack, a report pipeline has to do six things. The design in [§5](#5-reference-architecture) is one mapping of them to components.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Edge["Edge"]
        IN["1. Ingest<br/>fire-and-forget 204"]
    end
    subgraph Stream["Streaming buffer"]
        VAL["2. Schema validate<br/>(legacy + modern)"]
        ENR["3. Enrich<br/>UA parse, host extract,<br/>geo, deploy correlation"]
        RT["4. Route<br/>per-property, per-team,<br/>dedup window"]
    end
    subgraph Sinks["Sinks"]
        AN["5. Analytics store<br/>(OLAP)"]
        AL["6. Alerting<br/>(spike, regression,<br/>drop-rate)"]
        DL["Dead-letter<br/>(unparseable)"]
    end

    IN --> VAL
    VAL -- ok --> ENR
    VAL -- bad --> DL
    ENR --> RT
    RT -- novel --> AN
    RT -- duplicate --> X(("drop"))
    AN --> AL
```

*Six stages. Only the first sits on the request path.*

| Stage              | Responsibility                                                                                                                          | Where it must NOT live              |
| :----------------- | :-------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------- |
| 1. Ingest          | Accept the POST, return `204` immediately, hand the bytes to a buffer.                                                                  | Anywhere with a synchronous DB.     |
| 2. Schema validate | Parse both `application/csp-report` and `application/reports+json`; route malformed payloads to a dead-letter sink.                     | The ingest hot path (do it async).  |
| 3. Enrich          | UA parse, extract `blocked-host`, geo-IP if useful, correlate with current deploy / policy version.                                     | The browser (it has none of this).  |
| 4. Route + dedup   | Per-property routing, optional per-team subscription, short dedup window over a stable hash of the normalised fields.                   | Storage (do it before the write).   |
| 5. Store           | Append-only OLAP — clustered or partitioned by date and directive to match the dominant query pattern.                                  | An OLTP database.                   |
| 6. Alert           | Spike detection, deploy-correlated regression, drop-rate / dedup-ratio alerts, top-offender dashboards.                                 | The ingest path.                    |

The single most important property of this shape is that **stage 1 is decoupled from stages 2–6 by a buffer**. A Snowflake outage, a struggling Valkey or a slow enrichment rollout never reaches the browser. That matters, because retries happen only on the user agent's own schedule and you cannot rely on them.

## 5. Reference architecture

The versions below are what was current in early 2026. Equivalents (Pulsar for Kafka, KeyDB for Valkey, BigQuery for Snowflake) fit the same shape.

### 5.1 Functional requirements

- **Ingestion API** — `POST /csp/report` accepting both wire formats from [§3](#3-wire-formats).
- **Immediate response** — always reply `204 No Content` without waiting for downstream work, and answer the CORS preflight `OPTIONS` that cross-origin Reporting API requests send.
- **Deduplication** — collapse identical violations (same page, directive, blocked URI and user-agent string) within a short window (10 minutes) using Valkey.
- **Storage** — persist the canonical violation record (timestamp, directive, blocked URI, sample, etc.) for analytics queries.
- **Analytics** — query by directive, blocked host, and full-text search over resource URLs.
- **Visualisation** — Grafana dashboards for trends, top offenders, alerts.
- **Retention** — 90 days of production data.

### 5.2 Non-functional requirements

- **Scalability** — horizontal scale from 50k RPS to 1M+ RPS without architectural change.
- **Reliability** — at-least-once processing once Kafka has accepted a report; the API itself is fire-and-forget.
- **Flexibility** — pluggable storage layer (Snowflake in production, Postgres in dev/test).
- **Security** — stateless API, TLS terminated at the load balancer, dashboards behind SSO.

### 5.3 Technology stack

| Component          | Choice         | Version target       | Why                                                                                                                                                                                                                                                                          |
| :----------------- | :------------- | :------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Language           | Java           | **25 LTS**           | [Latest LTS, GA 2025-09-16](https://www.oracle.com/news/announcement/oracle-releases-java-25-2025-09-16/); Generational ZGC is the only ZGC mode now ([JEP 490](https://openjdk.org/jeps/490)).                                                                              |
| Framework          | Spring Boot    | **4.x**              | [4.0 GA 2025-11-20](https://spring.io/blog/2025/11/20/spring-boot-4-0-0-available-now/) on top of [Spring Framework 7.0 (2025-11-13)](https://spring.io/blog/2025/11/13/spring-framework-7-0-general-availability/); first-class support for Java 25, virtual threads, WebFlux. 4.0 left OSS support at the end of 2026, so start on a newer 4.x minor. |
| HTTP API           | Spring WebFlux | —                    | Non-blocking I/O on Reactor Netty; right pick when the response body is empty and there is no synchronous downstream work.                                                                                                                                                   |
| Messaging          | Apache Kafka   | **4.0+** (AWS MSK)   | [Kafka 4.0 GA 2025-03-18](https://kafka.apache.org/blog/2025/03/18/apache-kafka-4.0.0-release-announcement/); [supported on AWS MSK from 2025-05](https://aws.amazon.com/about-aws/whats-new/2025/05/amazon-msk-apache-kafka-version-4-0/). KRaft-only; ZooKeeper is gone.     |
| Caching            | Valkey         | **8.x** (ElastiCache)| Redis-compatible fork; [ElastiCache supports Valkey 8.0 since Nov 2024](https://aws.amazon.com/about-aws/whats-new/2024/11/elasticache-version-8-0-for-valkey-scaling-memory-efficiency/) and [Valkey 8.1 since Jul 2025](https://aws.amazon.com/about-aws/whats-new/2025/07/amazon-elasticache-valkey-8-1/). |
| Primary storage    | Snowflake      | SaaS                 | Cloud-native OLAP, separates storage from compute. Takes the roughly 150–470 TB a year (uncompressed) that a sustained 50k RPS of ~1 KB reports leaves after an assumed 70–90% dedup.                                                                                                                                                                |
| Dev storage        | PostgreSQL     | **18.x**             | [Released 2025-09-25](https://www.postgresql.org/about/news/postgresql-18-released-3142/). Local-first, sufficient for unit/integration coverage.                                                                                                                            |
| Visualisation      | Grafana        | **12.x**             | Mature Snowflake plugin (Grafana Enterprise / Cloud); good histogram/heatmap support for directive trends.                                                                                                                                                                                                |

> [!TIP]
> Spring Boot 4 ships virtual threads via `spring.threads.virtual.enabled=true`, but they are *not* the right fit for this endpoint. Fire-and-forget into a non-blocking Kafka producer is CPU-bound on JSON parsing with nothing to wait for, which is the case the Reactor Netty event loop already handles well. Reach for virtual threads on the consumer side if you use an imperative client.

> [!WARNING]
> The Reactor Kafka library has been [discontinued](https://spring.io/blog/2025/05/20/reactor-kafka-discontinued/), with open-source support ending 2026-06-30. Use Spring for Apache Kafka or the plain `kafka-clients` producer and consumer; nothing else in the design depends on the choice.

### 5.4 End-to-end request sequence

The API never waits for Kafka. It hands off the send and returns `204`, so the work on the request path is just parsing and validation:

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant Br as Browser
    participant LB as Load Balancer
    participant API as Ingestion API<br/>(WebFlux)
    participant K as Kafka<br/>(csp-violations)
    participant Co as Consumer
    participant R as Valkey<br/>(dedup)
    participant S as Snowflake

    Br->>LB: POST /csp/report
    LB->>API: forward
    API->>API: parse + validate JSON
    API-->>K: produce (acks=1)
    API-->>Br: 204 No Content
    Note over API,Br: Response is sent before<br/>Kafka ack returns.
    Co->>K: poll batch
    Co->>Co: normalize + hash
    Co->>R: SET hash offset NX GET EX 600
    alt new, or this same record redelivered
        R-->>Co: nil or own offset
        Co->>S: micro-batch insert
    else duplicate
        R-->>Co: another offset
        Co->>Co: drop record
    end
    Co->>K: commit offset
```

*The `204` goes out before Kafka acknowledges. Everything after the topic happens at the consumer's pace.*

### 5.5 Component breakdown

#### 5.5.1 Ingestion service (API)

- **Implementation:** Spring WebFlux on Reactor Netty.
- **Responsibility:** validate JSON, dispatch to Kafka, return `204`. No database connection in scope.
- **SLO:** p99 latency under 5 ms inside the service mesh; the network path to the browser dominates everything else.

#### 5.5.2 Kafka layer

- **Topic:** `csp-violations`, replication factor 3, `min.insync.replicas=2`.
- **Partitions:** sized to the slower of producer or consumer throughput (see [§7.1](#71-sizing-formulas)).
- **Retention:** 24 hours — enough to ride out a half-day Snowflake outage; longer retention turns Kafka into a ledger, which is not its job here.

#### 5.5.3 Consumer service

- **Implementation:** Spring Boot with a Kafka consumer.
- **Loop:**
  1. Poll a batch from Kafka.
  2. Normalize both wire formats to a single internal record.
  3. Compute `dedup_hash = SHA256(document_uri || effective_directive || blocked_uri || user_agent)`.
  4. Run `SET <hash> <partition:offset> NX GET EX 600` against Valkey. A `nil` reply means the violation is new. A reply equal to the record's own partition and offset means it is a redelivery. Anything else is a duplicate: drop it.
  5. Append surviving records to Snowpipe Streaming channels in small batches (no file staging needed).
  6. Commit the Kafka offset once Snowflake has committed the rows.

> [!WARNING]
> Why store the offset and not just a flag? The key is claimed *before* the row is written. With a plain `SET NX`, a consumer that crashes in between would see its own redelivered record as a duplicate and drop it. Recording who claimed the key lets the redelivery through. The price is an occasional double write, which at-least-once processing allows. [Valkey has allowed `NX` with `GET`](https://valkey.io/commands/set/) since 7.0.

> [!CAUTION]
> Hash the *normalized* fields, not the raw JSON. Otherwise field names, ordering and format differences defeat deduplication.

#### 5.5.4 Data storage

- **Production (Snowflake):** clustered by `(TO_DATE(EVENT_TS), EFFECTIVE_DIRECTIVE)` to match the dominant query pattern (per-day, per-directive aggregations).
- **Development (Postgres):** a single table with a GIN trigram index on `blocked_uri` to simulate Snowflake's full-text behaviour for local testing.

### 5.6 Internal schema (normalised)

| Field                | Type      | Description                                |
| :------------------- | :-------- | :----------------------------------------- |
| `EVENT_ID`           | UUID      | Synthesised at consume time                |
| `EVENT_TS`           | TIMESTAMP | Time of violation (browser `age` corrected)|
| `DOCUMENT_URI`       | STRING    | Page where the violation occurred          |
| `EFFECTIVE_DIRECTIVE`| STRING    | e.g. `script-src-elem`                     |
| `BLOCKED_URI`        | STRING    | The resource that was blocked              |
| `BLOCKED_HOST`       | STRING    | Derived from `BLOCKED_URI`                 |
| `USER_AGENT`         | STRING    | Browser UA (truncated)                     |
| `ORIGINAL_POLICY`    | STRING    | Full CSP header at violation time          |
| `SAMPLE`             | STRING    | Optional 40-char sample (when `'report-sample'` is set) |
| `VIOLATION_HASH`     | STRING    | Dedup key (SHA-256 over normalised fields) |
| `POLICY_VERSION`     | STRING    | Deploy / policy version for regression correlation |

### 5.7 Snowflake DDL (production)

```sql title="snowflake/csp_violations.sql" collapse={4-8}
CREATE TABLE CSP_VIOLATIONS (
  EVENT_ID             STRING DEFAULT UUID_STRING(),
  EVENT_TS             TIMESTAMP_LTZ NOT NULL,
  DOCUMENT_URI         STRING,
  EFFECTIVE_DIRECTIVE  STRING,
  BLOCKED_URI          STRING,
  BLOCKED_HOST         STRING,
  USER_AGENT           STRING,
  ORIGINAL_POLICY      STRING,
  SAMPLE               STRING,
  VIOLATION_HASH       STRING,
  POLICY_VERSION       STRING
)
CLUSTER BY (TO_DATE(EVENT_TS), EFFECTIVE_DIRECTIVE);
```

### 5.8 Postgres DDL (development)

```sql title="postgres/csp_violations.sql" collapse={5-9}
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE csp_violations (
  event_id UUID PRIMARY KEY,
  event_ts TIMESTAMPTZ NOT NULL,
  document_uri TEXT,
  effective_directive TEXT,
  blocked_uri TEXT,
  blocked_host TEXT,
  user_agent TEXT,
  original_policy TEXT,
  sample TEXT,
  violation_hash TEXT,
  policy_version TEXT
);

CREATE INDEX idx_blocked_uri_trgm
  ON csp_violations USING gin (blocked_uri gin_trgm_ops);
```

## 6. Analysis and response

The pipeline's job is not to store reports but to drive **action**. The biggest hazard is noise: a large share of reports, often most of them, comes from things that have nothing to do with your application, and a naive dashboard buries the signal under it.

### 6.1 False-positive triage

Write the triage rules as code and apply them at stage 4 of [§4](#4-server-pipeline-shape), so dashboards never see the obvious noise:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Start(["Incoming CSP report"]) --> Q1{"blocked-uri or<br/>source-file scheme?"}
    Q1 -->|"chrome-extension<br/>moz-extension<br/>safari-web-extension<br/>ms-browser-extension"| DROP1["Drop<br/>(extension noise)"]
    Q1 -->|"about: / data: with no source"| DROP2["Drop<br/>(nothing to act on)"]
    Q1 -->|"anything else"| Q2{"blocked-host<br/>on noise allowlist?"}

    Q2 -->|"yes — known AV / proxy<br/>injection host"| DROP3["Drop<br/>(AV / corporate proxy)"]
    Q2 -->|"no"| Q3{"blocked-uri 'inline'<br/>or 'eval'<br/>without source-file?"}

    Q3 -->|"yes"| DROP4["Drop or quarantine<br/>(injected script)"]
    Q3 -->|"no"| Q4{"Correlates with a<br/>recent deploy?"}

    Q4 -->|"yes"| ALERT1["Page on-call<br/>(policy regression)"]
    Q4 -->|"no, repeated across<br/>distinct UAs + IPs"| ALERT2["Surface as<br/>real violation"]
    Q4 -->|"no, single UA"| QUAR["Quarantine for<br/>manual review"]
```

*Cheap, certain filters come first; anything ambiguous is quarantined rather than dropped.*

| Source                                  | Signature                                                                                          | Action                          |
| :-------------------------------------- | :------------------------------------------------------------------------------------------------- | :------------------------------ |
| Browser extensions                      | `blocked-uri` or `source-file` starts with `chrome-extension`, `moz-extension`, `safari-web-extension`, `ms-browser-extension` (match the bare scheme: CSP3 strips non-HTTP(S) URLs in reports down to the scheme) | Drop at stage 4.                |
| Bookmarklets, userscripts, injectors    | `blocked-uri` is `eval` or `inline`, no `source-file` or `line-number`                              | Drop or quarantine for review.  |
| Antivirus / corporate proxy injection   | `blocked-uri` from known AV CDN domains, often inline analytics scripts                            | Drop at stage 4.                |
| ISP injection (HTTP only)               | `blocked-uri` from unfamiliar ad domains; impossible if the page itself is HTTPS                   | Surface — root cause is HTTP.   |

> [!WARNING]
> A CSP that allows `'unsafe-inline'` will **silently** miss scripts that an extension fetches in its background worker and inserts as inline elements ([csp-bypass-verifier](https://github.com/patrick204nqh/csp-bypass-verifier) is a reproducible demo). The reporting pipeline can only ever surface what CSP actually blocks — keep the policy strict (nonces, hashes, `'strict-dynamic'`) so the report stream is an honest signal.

### 6.2 Surface what matters

Once the noise is out:

- **Top offenders.** Group surviving reports by `(blocked_host, effective_directive, policy_version)`. The first three rows are nearly always the next thing your team should fix.
- **Deploy-correlated regressions.** Tag every report with the `policy_version` (or build SHA) in scope when the report was emitted; surface any directive whose violation rate steps up after a deploy.
- **Trusted Types funnel.** Track `effective-directive = require-trusted-types-for` and `trusted-types` separately — they are the rollout signal for the next layer of XSS hardening.
- **Drop-rate alarms.** A sudden *fall* in dedup ratio, or a sudden *fall* in incoming RPS, is usually a regressed `report-uri` URL or a missing `Reporting-Endpoints` header — treat both as outage signals.

### 6.3 Alerting

| Alert                       | Trigger                                                                  | Why                                                                |
| :-------------------------- | :----------------------------------------------------------------------- | :----------------------------------------------------------------- |
| Spike                       | > 50% increase in violations over a 5-minute moving average              | Misconfigured policy or active exploitation attempt.                |
| Lag                         | Consumer lag > 1M messages                                               | Buffer is filling faster than the consumer can drain.               |
| Dedup-ratio drop            | Sudden fall below the historical band                                    | Valkey degraded — storage cost will spike.                          |
| Novel directive             | First time a `(blocked_host, effective_directive)` pair appears          | New third-party script — review before next deploy.                 |
| Trusted Types regression    | `require-trusted-types-for` violations > 0 on a previously clean policy  | Refactor introduced an unsafe DOM XSS sink.                         |

## 7. Scaling and capacity planning

### 7.1 Sizing formulas

Confluent's [partition-sizing heuristic](https://www.confluent.io/blog/how-choose-number-topics-partitions-kafka-cluster/) is the practical default: choose partition count $P$ from the slower of producer ($T_p$) and consumer ($T_c$) throughput per partition, with headroom for growth.

$$
P = \max \left( \frac{T_{target}}{T_p}, \frac{T_{target}}{T_c} \right) \times \text{GrowthFactor}
$$

For a 50k RPS baseline at ~1 KB per message:

- $T_{target}$ ≈ 50 MB/s
- $T_p$ ≈ 10 MB/s (commodity broker, `acks=1`, `lz4`)
- $T_c$ ≈ 5 MB/s (deserialisation + dedup lookup + buffer)
- Growth factor 1.5×

$$ P = \max(5, 10) \times 1.5 = 15 \text{ partitions (minimum)} $$

Provision 48 partitions instead — that is enough headroom for a ~5× burst without resharding, and aligns with the consumer pod parallelism in [§7.1 (Consumer pod count)](#consumer-pod-count).

#### Consumer pod count

$$
N_{pods} = \left\lceil \frac{RPS_{target}}{RPS_{per\_pod}} \times \text{Headroom} \right\rceil
$$

For 50k RPS with each pod sustaining 5k RPS and 30% headroom: $\lceil 50{,}000 / 5{,}000 \times 1.3 \rceil = 13$ pods.

### 7.2 Throughput tiers

| Tier       | RPS  | Throughput | API pods | Consumer pods | Kafka partitions |
| :--------- | :--- | :--------- | :------- | :------------ | :--------------- |
| Baseline   | 50k  | ~50 MB/s   | 4        | 12–14         | 48               |
| Growth     | 100k | ~100 MB/s  | 8        | 24–28         | 96               |
| High scale | 500k | ~500 MB/s  | 36       | 130+          | 512              |

These are planning estimates, not benchmarks. They assume an average payload of ~1 KB and a dedup hit ratio of 70–90% (typical when bursts come from a small set of pages and browsers). Validate both assumptions on your traffic before sizing.

### 7.3 Scaling strategies

- **API:** scale on CPU (target 60%) — JSON parsing dominates; the network path is non-blocking.
- **Consumers:** scale on **Kafka consumer lag**, not CPU — processing depth is the real bottleneck and CPU stays low while the consumer waits on the storage write.
- **Storage:** prefer Snowpipe Streaming for continuous ingest; fall back to file-based Snowpipe when batching latency tolerance is generous.

## 8. Operations

### 8.1 Observability

- **Dashboards (Grafana):**
  - Overview — violations per minute, breakdown by directive.
  - Top offenders — top blocked hosts, top violating pages, top user-agent buckets.
  - System health — Kafka lag, API 5xx rate, end-to-end latency, dedup hit ratio.
- **Alerts:** see [§6.3](#63-alerting).

### 8.2 Kafka (AWS MSK)

| Setting                 | Recommended            | Rationale                                                                                                  |
| :---------------------- | :--------------------- | :--------------------------------------------------------------------------------------------------------- |
| `replication.factor`    | 3                      | With `min.insync.replicas=2`, writes stay available through one broker failure.                            |
| `min.insync.replicas`   | 2                      | Pair with `acks=all` if you ever toggle durability; with `acks=1` it is documentation more than guarantee. |
| `acks`                  | `1` (telemetry default), `all` (audit-grade override) | `acks=1` favours lower latency and higher throughput; `acks=all` favours durability — pick per workload, not per cluster. |
| `compression.type`      | `lz4` or `zstd`        | Compresses JSON well; CPU overhead is small enough at this payload size to be invisible.                   |
| `retention.ms`          | 24 hours               | Cost-bound buffer, not a ledger.                                                                           |

> [!NOTE]
> Specific latency numbers for `acks=1` versus `acks=all` are workload-dependent. The directional rule holds: `acks=1` returns as soon as the leader has appended; `acks=all` waits for the in-sync replica set. Measure on your cluster before committing the SLO.

### 8.3 Spring WebFlux on Netty (Java 25)

- **Allocator:** prefer pooled direct buffers — `-Dio.netty.allocator.type=pooled` reduces GC pressure on the request path. `-Dio.netty.leakDetection.level=DISABLED` is acceptable in production once the integration tests cover allocator paths.
- **Event-loop threads:** cap at the CPU core count to avoid context-switch overhead under bursty load.
- **Garbage collector:** ZGC. From JDK 24+, generational ZGC is the only mode and `-XX:+ZGenerational` is obsolete (warned and ignored, per [JEP 490](https://openjdk.org/jeps/490)) — just enable ZGC:

  ```bash title="jvm-args.sh"
  -XX:+UseZGC \
    -Xmx4g -Xms4g
  ```

  ZGC's design target is sub-millisecond max pauses; observed p99 pauses on this workload tend to fall comfortably under 1 ms when the heap is sized so the allocation rate stays inside ZGC's concurrent-marking budget — measure on your traffic before treating that as a guarantee.

### 8.4 Snowflake ingestion

- **Snowpipe Streaming** is the preferred path for Kafka-driven ingest. It writes rows through long-lived channels, avoiding the S3-stage round trip, with 5–10 seconds end-to-end latency on the high-performance architecture (also available off the shelf as the [Snowflake Connector for Kafka v4](https://docs.snowflake.com/en/user-guide/kafka-connector/index)).
  - Snowflake has given [advance notice](https://docs.snowflake.com/en/user-guide/snowpipe-streaming/snowpipe-streaming-classic-deprecation) that the Classic architecture will be deprecated, with an 18-month sunset starting from the formal announcement (which it planned for mid-2026); new pipelines should target the High-Performance architecture.
- **File-based Snowpipe** still works for bulk replays and back-fills. Stage [100–250 MB compressed files](https://docs.snowflake.com/en/user-guide/data-load-considerations-prepare) — smaller files spend more time on per-file overhead, larger files lose parallelism inside the warehouse.
- **Direct `COPY INTO`** from a consumer is workable at low volume, but it keeps a warehouse busy with tiny batches. Streaming avoids that.

### 8.5 What ingestion costs

A rough estimate from this note's own assumptions (50k RPS, ~1 KB per report, 70–90% dedup):

| Quantity                                | Estimate                |
| :-------------------------------------- | :---------------------- |
| Arriving at the pipeline                | ~4.3 TB per day         |
| Written to Snowflake after dedup        | ~0.4–1.3 TB per day     |
| Held with 90-day retention, uncompressed | ~39–117 TB             |

Snowflake meters streaming ingest by uncompressed gigabyte; the current rate is in its [Consumption Table](https://docs.snowflake.com/en/user-guide/snowpipe-streaming/snowpipe-streaming-high-performance-cost). For scale, file-based Snowpipe costs [0.0037 credits per GB](https://docs.snowflake.com/en/release-notes/2025/other/2025-12-08-snowpipe-simplified-pricing), which at these volumes is under 5 credits a day. Storage is billed on compressed size, so measure your compression ratio on real reports, and budget query compute separately. Filtering noise before the write is the biggest lever on all three.

## 9. Failure modes

### 9.1 Report-format variations

| Variation                | Source                                                              | Handling                                          |
| :----------------------- | :------------------------------------------------------------------ | :------------------------------------------------ |
| Missing `blocked-uri`    | Inline-script violations                                            | Substitute the literal `"inline"`                  |
| Truncated `sample`       | CSP3 limit                                                          | Accept the spec maximum (40 chars) verbatim       |
| Extension-origin reports | `moz-extension`, `chrome-extension`, `safari-web-extension`          | Drop at the consumer — never user-actionable      |
| Empty `referrer`         | Privacy settings                                                    | Normalise to `null`                               |
| Query strings in URIs    | Standard browser behaviour                                          | Strip for hashing, preserve in storage            |
| Mixed legacy + modern    | Old and new browsers on the same policy                             | Normalize field names first, then hash            |

### 9.2 Failure scenarios

The pipeline is built so that each downstream component can fail without dragging the others down:

- **Kafka unavailable.** The API still returns `204` and the report is dropped. That is acceptable for telemetry; for stricter guarantees, add a circuit breaker and spill to a local buffer. Track the producer failure rate as an SLI.
- **Valkey unavailable.** The consumer skips dedup and writes everything. Storage cost spikes, so alert on Valkey errors.
- **Snowflake ingest lag.** Kafka holds 24 hours. Beyond that, retention deletes the oldest messages unread. Page on consumer lag well before the buffer is half used.
- **API pod failure.** The load balancer drains the pod. Requests in flight may be lost, and nothing replays them.
- **Dedup hash collisions.** With SHA-256, ignore them.

### 9.3 Deduplication window behaviour

The window is one Valkey key per `VIOLATION_HASH` with a 600-second TTL:

- It is per (document, directive, blocked URI, user agent). A different page or directive does not collapse.
- Duplicates do not extend the TTL, so a violation that keeps happening is recorded again every 10 minutes. Answer "is this still happening?" by aggregating in Snowflake, not by lengthening the TTL.
- A Valkey failover can lose keys. The consumer then writes rows it would have dropped, which is harmless and self-correcting.

### 9.4 Known limitations

- **No per-user rate limiting.** Push abusive clients to a WAF or upstream rate-limit at the load balancer.
- **No replay capability.** Once Kafka retention expires, data cannot be reprocessed from source. Snowflake is the system of record after that point.
- **Per-POST batching is opportunistic.** The Reporting API does *not* guarantee that a browser batches reports — expect single-report POSTs in many cases ([Reporting §3.5.2](https://www.w3.org/TR/reporting-1/#try-delivery)).
- **Cross-origin endpoints get no cookies.** [Reporting §3.5.2](https://www.w3.org/TR/reporting-1/#try-delivery) sets credentials to `same-origin`; cross-origin endpoints will receive no cookies, must be served over HTTPS, and must respond to the browser's preflight `OPTIONS` with appropriate `Access-Control-Allow-*` headers.

## References

### Specifications

- [W3C Content Security Policy Level 3](https://www.w3.org/TR/CSP3/) — authoritative CSP spec.
  - [§3.2 `Content-Security-Policy-Report-Only`](https://www.w3.org/TR/CSP3/#cspro-header)
  - [§5.1 `SecurityPolicyViolationEvent` IDL](https://www.w3.org/TR/CSP3/#violation-events)
  - [§5.3 Obtain the deprecated serialization of violation](https://www.w3.org/TR/CSP3/#deprecated-serialize-violation)
  - [§5.5 Report a violation](https://www.w3.org/TR/CSP3/#report-violation)
  - [§6.5.1 `report-uri`](https://www.w3.org/TR/CSP3/#directive-report-uri) and [§6.5.2 `report-to`](https://www.w3.org/TR/CSP3/#directive-report-to)
- [W3C Reporting API (WD 2025-06-11)](https://www.w3.org/TR/reporting-1/) — modern reporting infrastructure used by `report-to`.
  - [§3.2 The `Reporting-Endpoints` HTTP Response Header Field](https://www.w3.org/TR/reporting-1/#header)
  - [§3.5.2 Attempt to deliver reports to endpoint](https://www.w3.org/TR/reporting-1/#try-delivery)
- [W3C Trusted Types](https://www.w3.org/TR/trusted-types/) — DOM XSS sink hardening on top of CSP.
  - [`require-trusted-types-for` directive](https://www.w3.org/TR/trusted-types/#require-trusted-types-for-csp-directive)
  - [`trusted-types` directive](https://www.w3.org/TR/trusted-types/#trusted-types-csp-directive)
- [W3C Network Error Logging](https://w3c.github.io/network-error-logging/) — sibling Reporting API consumer; useful contrast.

### CSP implementation

- [MDN: `SecurityPolicyViolationEvent`](https://developer.mozilla.org/en-US/docs/Web/API/SecurityPolicyViolationEvent) — Baseline Widely available since 2018.
- [MDN: `Content-Security-Policy: report-uri`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/report-uri) — legacy `application/csp-report` body.
- [MDN: `Content-Security-Policy: report-to`](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/report-to) — directive that names a `Reporting-Endpoints` entry.
- [MDN: `Reporting-Endpoints` header](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Reporting-Endpoints) — modern endpoint configuration; replaces `Report-To`.
- [MDN: `Report-To` header](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Report-To) — deprecated; use `Reporting-Endpoints`.
- [Chrome for Developers: Monitor your web application with the Reporting API](https://developer.chrome.com/docs/capabilities/web-apis/reporting-api).

### Vendor documentation

- [Sentry: Set Up Security Policy Reporting](https://docs.sentry.io/platforms/javascript/guides/solid/security-policy-reporting/) — query-string-based key in both the `report-uri` and `Reporting-Endpoints` URLs.
- [Datadog: Monitor Content Security Policy violations](https://www.datadoghq.com/blog/content-security-policy-reporting-with-datadog/) — `report-uri` ingest with a client token in the query string.
- [Cloudflare Page Shield: Connection Monitor](https://blog.cloudflare.com/page-shield-connection-monitor/) — sampled `Content-Security-Policy-Report-Only` injected at the edge.

### Triage and policy hardening

- [Troy Hunt — Add-ons, Extensions and CSP Violations](https://www.troyhunt.com/add-ons-extensions-and-csp-violations-playing-nice-with-content-security-policies/).
- [DebugBear — CSP Error Noise Caused by Chrome Extensions](https://www.debugbear.com/blog/chrome-extension-csp-error-noise).
- [csp-bypass-verifier](https://github.com/patrick204nqh/csp-bypass-verifier) — demonstrates the `'unsafe-inline'` background-fetch silent bypass.
- [Google CSP Evaluator](https://csp-evaluator.withgoogle.com/) — static analysis for common policy weaknesses; pair with the report stream.

### Technology stack

- [Oracle Java 25 announcement](https://www.oracle.com/news/announcement/oracle-releases-java-25-2025-09-16/) — released 2025-09-16.
- [Spring Boot 4.0.0 GA](https://spring.io/blog/2025/11/20/spring-boot-4-0-0-available-now/) — released 2025-11-20.
- [Spring Framework 7.0 GA](https://spring.io/blog/2025/11/13/spring-framework-7-0-general-availability/) — released 2025-11-13.
- [Apache Kafka 4.0 release announcement](https://kafka.apache.org/blog/2025/03/18/apache-kafka-4.0.0-release-announcement/) — released 2025-03-18; KRaft default.
- [AWS MSK adds Kafka 4.0 support](https://aws.amazon.com/about-aws/whats-new/2025/05/amazon-msk-apache-kafka-version-4-0/) — May 2025.
- [AWS ElastiCache: Valkey 8.0](https://aws.amazon.com/about-aws/whats-new/2024/11/elasticache-version-8-0-for-valkey-scaling-memory-efficiency/) and [Valkey 8.1](https://aws.amazon.com/about-aws/whats-new/2025/07/amazon-elasticache-valkey-8-1/).
- [PostgreSQL 18 release](https://www.postgresql.org/about/news/postgresql-18-released-3142/) — released 2025-09-25.

### Performance and scaling

- [Confluent: How to choose Kafka partition count](https://www.confluent.io/blog/how-choose-number-topics-partitions-kafka-cluster/) — `max(t/p, t/c)` heuristic.
- [Snowflake: preparing data files](https://docs.snowflake.com/en/user-guide/data-load-considerations-prepare) — 100–250 MB compressed sweet spot.
- [Snowflake Connector for Kafka (v4)](https://docs.snowflake.com/en/user-guide/kafka-connector/index) — high-performance Snowpipe Streaming.
- [Snowpipe Streaming Classic deprecation notice](https://docs.snowflake.com/en/user-guide/snowpipe-streaming/snowpipe-streaming-classic-deprecation) — High-Performance architecture is the successor.
- [JEP 439: Generational ZGC](https://openjdk.org/jeps/439) and [JEP 490: Remove the non-generational mode of ZGC](https://openjdk.org/jeps/490).
