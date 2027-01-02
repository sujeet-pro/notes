---
title: "Logging, Metrics, and Tracing Fundamentals"
description: "Understand the three pillars of observability — structured logging, metrics, and distributed tracing — including cardinality trade-offs, sampling strategies, and OpenTelemetry's unified data model."
date: 2022-06-16
lastVerified: 2027-01-02
tags: [observability, opentelemetry, "platform-engineering", devops, infrastructure]
---
# Logging, Metrics, and Tracing Fundamentals

Logs record discrete events with full context, metrics measure behavior over time, and traces reconstruct the path of a request across services. Each answers a different question, and a wrong default for cardinality, sampling or retention can make a telemetry pipeline useless or ruinously expensive. This note covers the design reasoning behind each signal, [OpenTelemetry](https://opentelemetry.io/docs/specs/otel/)'s data model, and the trade-offs that decide whether a system stays debuggable at scale.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    OTelSDK["OpenTelemetry SDK<br/>(in application process)"]

    Logs["Logs<br/>events + context"]
    Metrics["Metrics<br/>aggregated measurements"]
    Traces["Traces<br/>request flow"]

    OTLP["OTLP<br/>gRPC or HTTP"]

    Backends["Storage backends<br/>Loki / Prometheus / Tempo"]

    OTelSDK --> Logs
    OTelSDK --> Metrics
    OTelSDK --> Traces
    Logs --> OTLP
    Metrics --> OTLP
    Traces --> OTLP
    OTLP --> Backends

    Traces -.->|"TraceId, SpanId"| Logs
    Traces -.->|"exemplars"| Metrics
```

*Three signals leave the process over OTLP. Trace context links logs to traces, and exemplars link metrics to traces.*

## The three signals

| Signal  | Question answered                | Cardinality | Relative cost | Query pattern            |
| ------- | -------------------------------- | ----------- | ------------- | ------------------------ |
| Logs    | "What happened in this request?" | Unbounded   | Highest       | Search and filter        |
| Metrics | "How is the system behaving?"    | Bounded     | Lowest        | Aggregation, rate        |
| Traces  | "How did this request flow?"     | Sampled     | Medium        | Trace ID lookup, DAG     |

Each is a different bargain between detail and scale:

- **Logs** keep everything (payload fields, stack traces, variable values), which makes them expensive to store and slow to aggregate.
- **Metrics** throw detail away so they can be summed across instances and compared over time, in constant space per label combination. You cannot get an individual request back out.
- **Traces** keep the structure of a request (which services, in what order, for how long) and control cost by sampling. That also means the one request a user is complaining about may not have been kept.

Three decisions dominate the design:

1. **Cardinality** sets metric cost. Unbounded label values (user IDs, request IDs) will take down a time-series database.
2. **Sampling** trades completeness for cost. Head sampling is predictable but blind to errors; tail sampling sees the whole trace but must buffer it.
3. **Context propagation** (W3C Trace Context) joins the signals. Without a consistent trace ID, correlation is manual and error-prone.

## The OpenTelemetry data model

OpenTelemetry (OTel) is the standard instrumentation layer: one set of APIs and SDKs, exporting over OTLP (OpenTelemetry Protocol) to whichever backend you choose. The SDK samples in this note use the JavaScript API (`@opentelemetry/api` 1.x).

Its signals matured at different speeds. Tracing reached [release candidate in October 2020](https://medium.com/opentelemetry/tracing-specification-release-candidate-ga-p-eec434d220f2) and is now stable. Metrics followed, and the [logs data model, Logs Bridge API and SDK specifications are stable](https://opentelemetry.io/docs/specs/status/) too, but **language implementations still vary**. Check the [spec compliance matrix](https://github.com/open-telemetry/opentelemetry-specification/blob/main/spec-compliance-matrix.md) before relying on a feature in your runtime. The logging strategy is deliberately a *bridge* from existing loggers (`slog`, Logback, `zap`, Python `logging`) rather than a replacement, so each bridge ships on its own schedule.

The trace vocabulary (trace, span, parent ID, sampling, and the demand that propagation cost next to nothing) comes from [Google's Dapper paper (Sigelman et al., 2010)](https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/). Zipkin and Jaeger built on it, W3C Trace Context standardized the wire format, and OpenTelemetry unified the SDKs.

### Traces

A trace is a directed acyclic graph of spans. Each span has:

- `TraceId` (16 bytes), shared by the whole trace
- `SpanId` (8 bytes) and `ParentSpanId` (empty for the root)
- `Name`, such as `GET /users/{id}`
- `StartTime` and `EndTime`, in nanoseconds
- `Status`: `Unset`, `Ok` or `Error`
- `Attributes`: key-value metadata
- `Events`: timestamped annotations
- `Links`: references to related spans, for example a batch job pointing at the requests that triggered it

### Metrics

Metrics are time series, with three common instrument families:

- **Counter**: only goes up (requests, bytes, errors)
- **Gauge**: a point-in-time value (CPU, queue depth, connections)
- **Histogram**: a distribution across buckets (latency, payload size)

### Logs

A log record carries `Timestamp`, `SeverityNumber` and `SeverityText`, `Body` (string or structured), `Attributes`, and `TraceId` / `SpanId`. When a log bridge is wired up, a record emitted inside a span picks up those IDs automatically, which is what makes trace-log correlation free.

## Connecting the signals

Each signal is useful alone. The leverage is in the joins.

### Trace context is the join key

Everything leaving an instrumented process should carry the active `TraceId` and, where it makes sense, the `SpanId`. The [logs data model](https://opentelemetry.io/docs/specs/otel/logs/data-model/) makes both top-level fields so that backends can join without parsing message bodies.

- **Log → trace**: click from a log line to the trace it belongs to.
- **Metric → trace**: an exemplar on a histogram bucket carries a `trace_id`, so a slow p99 cell leads to an actual slow request.
- **Trace → logs and metrics**: from a span, query all logs with its `trace_id`, and the metrics for its `service.name` over the span's time window.

Without propagation, this collapses into matching timestamps and service names, which fails at any real volume.

### W3C Trace Context

Context has to cross process boundaries: HTTP calls, queues, RPC. The [W3C Trace Context Recommendation](https://www.w3.org/TR/trace-context/) (first published 2020, [Level 1 republished 2021-11-23](https://www.w3.org/standards/history/trace-context-1/)) defines two headers.

`traceparent` is `version-traceid-parentid-flags`:

```text
traceparent: 00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01
             ^^ ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ ^^^^^^^^^^^^^^^^ ^^
             |  trace-id (16 bytes, 32 hex)      parent-id        flags
             version                             (8 bytes)        (01 = sampled)
```

`tracestate` carries vendor-specific data:

```text
tracestate: congo=t61rcWkgMzE,rojo=00f067aa0ba902b7
```

Separating identity from vendor data means two tracing vendors can coexist on one request path without losing the trace ID.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Gateway as Edge / Gateway
    participant Orders as Orders service
    participant Payments as Payments service

    Note over Gateway: Create root span A
    Gateway->>Orders: HTTP + traceparent (span A)
    Note over Orders: Start span B, parent A
    Orders->>Payments: HTTP + traceparent (span B) + baggage
    Note over Payments: Start span C, parent B<br/>read baggage user.tier
    Payments-->>Orders: 200 OK
    Orders-->>Gateway: 200 OK
    Note over Gateway,Payments: Each service exports its own spans.<br/>The backend rebuilds the tree by trace ID.
```

*Each service extracts the incoming context, starts a child span and passes the new context on.*

> [!NOTE]
> Before W3C Trace Context, incompatible formats coexisted: [Zipkin's B3 headers](https://github.com/openzipkin/b3-propagation) (`X-B3-TraceId`, `X-B3-SpanId`), Jaeger's `uber-trace-id` and AWS X-Ray's `X-Amzn-Trace-Id`. Most SDKs still ship propagators for several of them.

### Baggage and span attributes

[W3C Baggage](https://www.w3.org/TR/baggage/) carries a small set of key-value pairs alongside the trace context, for things every downstream service needs: tenant, experiment, synthetic-probe marker.

**Span attributes** belong to one span and are not propagated:

```typescript
span.setAttribute("user.tier", "premium")
span.setAttribute("feature.flag.checkout_v2", true)
```

**Baggage** propagates across service boundaries:

```typescript
// Service A: Set baggage (Baggage objects are immutable; activate it in a context)
const bag = propagation.createBaggage({ "user.tier": { value: "premium" } })
context.with(propagation.setBaggage(context.active(), bag), () => callServiceB())

// Service B: Read baggage (automatically propagated)
const tier = propagation.getBaggage(context.active())?.getEntry("user.tier")?.value
// Must explicitly add to span if needed for querying
if (tier) span.setAttribute("user.tier", tier)
```

Baggage is transport, not storage. It does not appear in any backend unless you copy it into span or log attributes. Typical uses:

- An opaque user or account ID (never an email or name) for downstream services to record
- Feature flags affecting request handling
- Deployment version for canary analysis
- Tenant ID in multi-tenant systems

> [!WARNING]
> Baggage rides in HTTP headers and the [W3C Baggage spec](https://www.w3.org/TR/baggage/) only guarantees propagation of an encoded `baggage-string` up to **8192 bytes** and **64 list members**. Conformant propagators may drop entries above those limits silently. Keep baggage small, never include secrets or PII (it leaks to every downstream service and proxy log), and remember every byte is paid on every hop.

### Span events or structured logs

A span event is a timestamped annotation stored inside a span. It overlaps with a log record, and OpenTelemetry has now picked a side: in March 2026 it announced that it is [deprecating the Span Event API](https://opentelemetry.io/blog/2026/deprecating-span-events/). New code should emit events through the Logs API, correlated with the active span; existing span-event data and trace views keep working.

The trade-off behind the two is still worth knowing. A span event travels with its span, so it costs no separate ingestion and disappears when the trace is sampled out. A log record survives trace sampling and can be searched and routed by the log pipeline, at a higher cost per event. For low-value breadcrumbs (`cache.miss`, `retry.attempt`), emit log-based events and sample them along with their trace.

## Structured logging

Structured logging replaces free-form text with machine-readable records, usually JSON, because you cannot reliably index or aggregate prose at scale.

### Log schema

```json
{
  "timestamp": "2022-01-15T10:23:45.123Z",
  "level": "ERROR",
  "service": "payment-service",
  "trace_id": "0af7651916cd43dd8448eb211c80319c",
  "span_id": "b7ad6b7169203331",
  "message": "Payment processing failed",
  "error.type": "TimeoutException",
  "exception.message": "Gateway timeout after 30s",
  "http.request.method": "POST",
  "url.path": "/api/v1/payments",
  "payment.amount": 99.99,
  "payment.currency": "USD"
}
```

1. **Keep it flat.** Deeply nested JSON is awkward to index and query in most backends.
2. **Use shared names.** The OpenTelemetry semantic conventions (`http.request.method`, `error.type`) make cross-service queries work.
3. **Know which fields are bounded.** `http.response.status_code` has a handful of values; `user_id` has as many as you have users.

### Log levels

Levels should say what to do, not how important the author felt.

| Level   | Meaning                                              | In production                    |
| ------- | ---------------------------------------------------- | -------------------------------- |
| `ERROR` | A failure that someone should investigate            | Feeds alerts                     |
| `WARN`  | Degraded, recovered by retry, suspicious config      | Investigate if frequent          |
| `INFO`  | Business events, state changes, request lifecycle    | On                               |
| `DEBUG` | Diagnostic detail and variable values                | Off by default                   |
| `TRACE` | Extremely verbose                                    | Off                              |

If an `ERROR` does not deserve investigation, it is not an error. Teams that log expected outcomes (a failed validation, say) at `ERROR` train themselves to ignore the level.

### Cardinality and indexing

Logs are unbounded by nature, so high-cardinality values are not a problem to store. They become a problem when indexed. In a full-text engine, a typical split is:

```text
Index:     timestamp, level, service, trace_id, http.response.status_code
Not index: user_id, request_body, stack_trace
```

Backends differ. Loki indexes only labels, so a high-cardinality value such as `trace_id` must not become a label there.

### Logging overhead

The cost of a log line depends on hardware, runtime and configuration, but the ranking is stable:

- **Asynchronous, buffered** writes are cheapest: the request thread hands off to a memory buffer.
- **Synchronous writes without a flush** usually land in the page cache, with latency spikes when the OS writes back.
- **Flushing to disk on every entry**, or sending each entry over the network, puts device or network latency on the request path.

For high-throughput services, log asynchronously with a bounded buffer, decide in advance what happens on overflow (dropping the oldest is common), and flush in batches. Then count the drops.

## Metrics design

Metrics work because their cardinality is bounded. Every unique combination of label values is a separate time series, and a time-series database (TSDB) stores each one independently.

### Metric types

**Counter**: a cumulative value that only increases, or resets to zero on restart.

```text
http_requests_total{method="GET", status="200"} 150432
http_requests_total{method="GET", status="500"} 42
http_requests_total{method="POST", status="201"} 8923
```

`rate(http_requests_total[5m])` gives requests per second.

**Gauge**: a value that goes up and down.

```text
active_connections{pool="primary"} 47
cpu_usage_percent{core="0"} 72.3
queue_depth{queue="orders"} 128
```

Read it directly or average it over a window.

**Histogram**: observations counted into buckets.

```text
http_request_duration_seconds_bucket{le="0.1"} 24054
http_request_duration_seconds_bucket{le="0.25"} 32847
http_request_duration_seconds_bucket{le="0.5"} 34012
http_request_duration_seconds_bucket{le="1.0"} 34500
http_request_duration_seconds_bucket{le="+Inf"} 34567
http_request_duration_seconds_count 34567
http_request_duration_seconds_sum 8234.56
```

Fleet-wide p95 is `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))`.

Prometheus classic buckets are cumulative (`le` means "less than or equal"), so "requests under a threshold" is a direct lookup and a bucket can be dropped without losing the total. Counts can be summed across instances as long as the boundaries match, which is what makes fleet-wide percentiles possible. Those percentiles are estimates, only as precise as the bucket widths. Summaries, which compute quantiles inside each instance, cannot be aggregated this way.

### Bucket boundaries

Put the boundaries where your Service Level Objectives (SLOs) are:

```text
# API latency with a 200 ms p99 objective, in seconds
buckets: [0.01, 0.025, 0.05, 0.1, 0.2, 0.5, 1.0, 2.5, 5.0, 10.0]
# 0.01-0.05: the fast path
# 0.1-0.5:   around the objective
# 1.0-10.0:  the tail
```

More buckets mean better resolution and more series, and labels multiply: a metric with 5 labels of 10 values each has 10^5 label combinations, and with 15 buckets that is up to 1.5 million series.

### Native histograms

Prometheus native histograms avoid most of that trade-off. A single series holds a sparse set of exponentially sized buckets, so there are no boundaries to choose in advance and no `_bucket` series per boundary. They arrived as experimental in 2022 and are [stable since Prometheus 3.8](https://prometheus.io/docs/specs/native_histograms/), although scraping them still has to be switched on (`scrape_native_histograms`). The query loses the `le` grouping: `histogram_quantile(0.95, sum(rate(http_request_duration_seconds[5m])))`.

### Cardinality explosion

The classic way to break a metrics system is an unbounded label:

```text
# DANGEROUS: user_id has unbounded cardinality
http_requests_total{user_id="u123", endpoint="/api/orders"}

# With 1M users and 50 endpoints:
# 1,000,000 × 50 = 50,000,000 time series
```

Prometheus holds the active "head" block — every currently-scraped series plus its in-flight chunks — entirely in memory, secured by the WAL.[^prom-storage] Per-series cost depends on labels, chunk fill and churn, and is usually quoted at a few kilobytes; memory-mapping of full head chunks (added in 2.19) reduced it.[^prom-mmap] Even at an assumed 3 KiB per series, 50 million active series needs about 150 GB of memory. In practice you hit out-of-memory kills, scrape timeouts and failed rule evaluations long before that.

[^prom-storage]: [Prometheus — Storage (local TSDB / head block / WAL)](https://prometheus.io/docs/prometheus/latest/storage/).
[^prom-mmap]: [Grafana Labs — *New in Prometheus v2.19.0: Memory-mapping of full chunks of the head block reduces memory usage by as much as 40%*](https://grafana.com/blog/new-in-prometheus-v2-19-0-memory-mapping-of-full-chunks-of-the-head-block-reduces-memory-usage-by-as-much-as-40/).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Bounded["Bounded labels (safe)"]
        direction TB
        B1["http_requests_total"]
        B2["{method, status, route_class}"]
        B3["~50 series per metric<br/>~150 KB of memory"]
        B1 --> B2 --> B3
    end

    subgraph Unbounded["Unbounded labels (cardinality bomb)"]
        direction TB
        U1["http_requests_total"]
        U2["{user_id, request_id,<br/>endpoint}"]
        U3["1M users × 50 routes<br/>= 50M series"]
        U4["~150 GB of memory<br/>(at 3 KiB per series)"]
        U1 --> U2 --> U3 --> U4
    end

    Decide{"Is value<br/>unbounded?"}
    Decide -->|"yes (IDs, emails,<br/>UUIDs)"| Logs["Move to logs<br/>or trace attributes"]
    Decide -->|"no (enum,<br/>fixed taxonomy)"| Metric["Safe as metric label"]
```

*Cardinality explosion: bounded labels stay within ~50 series; an unbounded label like user ID multiplies into tens of millions and exhausts memory.*

Symptoms:

- Prometheus memory keeps growing
- Query latency increases from seconds to minutes
- Scrape targets timeout
- Alerting rules fail to evaluate

Defences:

1. **Never use IDs as labels**: User IDs, request IDs, transaction IDs belong in logs and traces, not metrics
2. **Pre-aggregate in application**: Count users per tier (`premium`, `standard`) rather than per user
3. **Cardinality budgets**: Set limits per metric (e.g., max 1000 series per metric)
4. **Metric relabeling**: Drop high-cardinality labels at scrape time

### RED, USE and the golden signals

The **RED method** covers services, from the user's point of view:

- **Rate**: Requests per second (`rate(http_requests_total[5m])`)
- **Errors**: Error rate (`sum(rate(http_requests_total{status=~"5.."}[5m])) / sum(rate(http_requests_total[5m]))`)
- **Duration**: Latency distribution (`histogram_quantile(0.99, sum by (le) (rate(http_request_duration_seconds_bucket[5m])))`)

The **USE method** covers resources:

- **Utilization**: Percent time resource is busy (`avg(cpu_usage_percent)`)
- **Saturation**: Queue depth, waiting work (`avg(runnable_tasks_count)`)
- **Errors**: Hardware errors, I/O failures (`rate(disk_errors_total[5m])`)

RED tells you that users are affected; USE helps explain why. A latency spike might trace back to CPU saturation.

Google's SRE book frames the same ground as **four golden signals**:

1. **Latency**: Time to service a request (distinguish success vs error latency)
2. **Traffic**: Demand on the system (requests/sec, transactions/sec)
3. **Errors**: Rate of failed requests (explicit 5xx, implicit timeouts)
4. **Saturation**: How "full" the system is (CPU, memory, queue depth)

Saturation is the leading indicator: a system at 95% CPU is not failing yet, and RED looks fine, but it cannot absorb a spike.

## Reading a trace

Here is a checkout request as a span tree. Times are offsets from the start of the request.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    R["GET /checkout<br/>0-250 ms"] --> A["Query user<br/>10-30 ms"]
    R --> B["POST /payment-service<br/>35-200 ms"]
    R --> C["Update inventory<br/>205-245 ms"]
    B --> D["Process payment<br/>40-195 ms"]
    D --> E["Validate card<br/>45-60 ms"]
    D --> F["Charge gateway<br/>65-190 ms"]
```

*The charge gateway call accounts for 125 of the 250 ms.*

What to look for:

- **The critical path**: the chain of spans that determines total latency. Speeding up anything off that path changes nothing.
- **Gaps**: time inside a parent that no child covers is either local work or something uninstrumented.
- **Staircases**: sequential calls that could run in parallel, or an N+1 query.

## Profiles, the fourth signal

A trace can say that a span spent 125 ms somewhere. A continuous profile says which functions burned the CPU or allocated the memory. OpenTelemetry is adding profiles as a signal of its own: it [entered public alpha in March 2026](https://opentelemetry.io/blog/2026/profiles-alpha/), with an OTLP data format compatible with pprof, an eBPF-based profiler, and optional `trace_id` / `span_id` on samples to tie a profile to a span. The project's own advice is not to use an alpha signal for critical production workloads.

## The OpenTelemetry Collector

The [Collector](https://opentelemetry.io/docs/collector/) is a separate process (sidecar, agent or gateway) between your applications and your backends. Batching, tail sampling, redaction and fan-out happen there, which keeps the in-process SDK cheap.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph App["Application process"]
        direction TB
        Code["App code"]
        Auto["Zero-code /<br/>auto-instrumentation"]
        SDK["OpenTelemetry SDK<br/>(API + Bridge + SDK)"]
        Code --> SDK
        Auto --> SDK
    end

    subgraph Collector["OpenTelemetry Collector"]
        direction LR
        Recv["Receivers<br/>OTLP / Prometheus /<br/>Jaeger / Zipkin"]
        Proc["Processors<br/>memory_limiter,<br/>tail_sampling, attributes"]
        Exp["Exporters<br/>OTLP / Prom RW /<br/>vendor"]
        Recv --> Proc --> Exp
    end

    subgraph Backends["Storage backends"]
        direction TB
        TBackend["Trace store<br/>Tempo / Jaeger"]
        MBackend["Metric store<br/>Prometheus / Mimir"]
        LBackend["Log store<br/>Loki / Elastic"]
    end

    SDK -->|"OTLP push"| Recv
    Exp --> TBackend
    Exp --> MBackend
    Exp --> LBackend
```

*Receivers take data in, processors transform and sample it, exporters fan it out.*

The Collector is assembled from [pluggable components](https://opentelemetry.io/docs/collector/architecture/) wired into a pipeline per signal:

| Component      | Role                                                       | Common examples                                                                       |
| :------------- | :--------------------------------------------------------- | :------------------------------------------------------------------------------------ |
| **Receivers**  | Accept incoming telemetry over a wire format.              | `otlp` (gRPC + HTTP), `prometheus` (scrape), `jaeger`, `zipkin`, `kafka`, `file_log`. |
| **Processors** | Transform, filter, sample, or enforce limits.              | `memory_limiter`, `tail_sampling`, `attributes`, `resource_detection`, `k8s_attributes`. |
| **Exporters**  | Push telemetry out to one or more backends.                | `otlp_grpc`, `otlp_http` (also for Loki), `prometheus_remote_write`, vendor exporters (e.g. `datadog`). |

Component names here are current as of January 2027. Older configurations use `filelog`, `resourcedetection`, `k8sattributes`, `otlp` (exporter), `otlphttp` and `prometheusremotewrite`, now deprecated aliases. The `loki` exporter is gone (Loki ingests OTLP natively), and the long-standard `batch` processor is [deprecated](https://opentelemetry.io/blog/2026/collector-batching-migration/) in favor of exporter-level batching.

Why not export straight from the SDK to the backend:

1. **Tail sampling needs a vantage point.** An SDK sees only its own process's spans; the Collector can buffer a whole trace before deciding.
2. **Batching and retries stay out of the application.** Backend rate limits and network trouble are the Collector's problem.
3. **One place for schema and PII rules.** Redacting an attribute once beats fixing 40 services.
4. **Changing vendor is a config change.** Swap one exporter for another without touching code.

> [!TIP]
> Run two tiers: an **agent** (sidecar or DaemonSet) near the workload that adds resource attributes and forwards over OTLP, and a **gateway** that owns tail sampling, fan-out and backend credentials.

## Sampling and cost control

Keeping every trace stops making sense quickly. A system taking 100K requests per second with 5 spans each produces 43 billion spans a day. At an assumed \$1 per million spans, that is about \$43,000 a day.

### Head sampling

The decision is made when the trace starts:

```typescript
// 10% of new traces; downstream services follow the parent's decision,
// carried in the sampled flag of traceparent
const sampler = new ParentBasedSampler({ root: new TraceIdRatioBasedSampler(0.1) })
```

It is cheap (unsampled requests record nothing) and predictable, but blind: errors and latency are unknown when the decision is made.

### Tail sampling

The decision is made after the spans arrive, based on what is in them:

```yaml
processors:
  tail_sampling:
    decision_wait: 30s # how long to collect spans before deciding
    num_traces: 300000 # traces held in memory
    policies:
      - { name: errors, type: status_code, status_code: { status_codes: [ERROR] } }
      - { name: slow, type: latency, latency: { threshold_ms: 1000 } }
      - { name: baseline, type: probabilistic, probabilistic: { sampling_percentage: 5 } }
```

It can keep every error and slow trace it sees, at the price of state:

- **All spans of a trace must reach the same Collector instance**, so scaling out needs trace-ID-aware load balancing in front.
- **Memory grows with traffic × wait time.** At 10,000 sampled traces per second and a 30-second wait, 300,000 traces are in flight. The [processor's default](https://github.com/open-telemetry/opentelemetry-collector-contrib/blob/main/processor/tailsamplingprocessor/README.md) `num_traces` is 50,000, and when it fills, old traces are evicted before their time.
- **Late spans** arriving after the decision may be lost or orphaned.

### Hybrid sampling

Large systems often combine them: head-sample 10% to bound collection, then tail-sample what is left.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Req["All requests"] --> Head{"Head sampler: 10%"}
    Head -->|"no, 90%"| HeadDrop["Never recorded"]
    Head -->|"yes"| Buffer["Collector buffers by trace"]
    Buffer --> Policy{"Error, slow, or 5% baseline?"}
    Policy -->|"yes"| Keep["Store"]
    Policy -->|"no"| TailDrop["Drop"]
```

*The head decision caps what the tail policy can ever see.*

That cap is the catch. Only about 10% of error and slow traces survive, because a head sampler cannot know a span will fail before it starts. If errors must not be missed, raise the head ratio, up to 100% into the Collector, and pay for buffering everything.

A worked model for the example above, assuming 1% of traces are errors or slow and \$1 per million stored spans:

| Strategy                      | Spans stored per day | Storage cost per day | Error and slow traces kept |
| :---------------------------- | -------------------: | -------------------: | :------------------------- |
| Keep everything               |               43.2 B |              \$43,200 | All                        |
| Head 10%                      |                4.3 B |               \$4,320 | ~10%                       |
| Head 10% + tail (errors + 5%) |               0.26 B |                 \$257 | ~10%                       |
| Head 100% + tail (errors + 5%) |              2.57 B |               \$2,571 | All                        |

The last two rows exclude the Collector fleet that does the buffering, which is not free.

### Keeping correlation under sampling

If traces are sampled at 10% and logs at 100%, nine log lines in ten point at a trace that does not exist. Options:

1. **Log the trace ID anyway.** Unsampled requests still have one, and it ties their logs together.
2. **Sample verbose logs with the trace**, using the sampled flag.
3. **Use exemplars** so that metrics point only at traces that were recorded.

#### Exemplars

An exemplar is a trace reference attached to a metric sample. Exemplars are part of the [OpenMetrics](https://prometheus.io/docs/specs/om/open_metrics_spec/#exemplars) text format (not the older Prometheus exposition format) and Prometheus needs `--enable-feature=exemplar-storage` plus a scrape negotiated as `application/openmetrics-text`:

```text
# TYPE http_request_duration_seconds histogram
http_request_duration_seconds_bucket{le="0.5"} 1234 # {trace_id="abc123",span_id="def456"} 0.32 1700000000.000
```

That `# { ... } value timestamp` suffix on a bucket sample is a reference to a specific trace. Grafana and similar tools turn it into a click from a latency histogram to a trace whose duration landed in that bucket. [OpenMetrics 1.0](https://prometheus.io/docs/specs/om/open_metrics_spec/#exemplars) caps the exemplar `LabelSet` at **128 UTF-8 code points** total (label names + values, excluding separators) — enough for `trace_id` + `span_id` and not much else. The [experimental OpenMetrics 2.0](https://prometheus.io/docs/specs/om/open_metrics_spec_2_0/) draft removes the hard 128 cap in favor of soft guidance, but most current Prometheus / OTel exposers still enforce the 1.0 limit, so keep exemplar labels minimal in practice.

## Dashboards and alerts

Telemetry earns its cost only when it drives action: dashboards show state, alerts start investigations.

### Dashboards

Layer them by level of detail:

1. **Overview dashboard**: SLO status, error budget, traffic. 5-10 panels max.
2. **Service dashboard**: RED metrics per service. Drill-down from overview.
3. **Infrastructure dashboard**: USE metrics per resource. Linked from service dashboard.
4. **Debug dashboard**: Detailed metrics for incident investigation. Not for routine monitoring.

The anti-pattern is a wall of graphs nobody reads. If a panel never changes what anyone does, remove it.

### Alerts

Alert on symptoms, not causes:

- **Good**: Error rate > 1% for 5 minutes (user impact)
- **Bad**: CPU > 80% (might be normal, might not affect users)

For SLO-based paging, use multi-window burn-rate alerts. The reasoning is covered in [SLOs, SLIs, and error budgets](./slos-slis-error-budgets.md).

```yaml
# Alert when burning error budget too fast (99.9% SLO, 30-day window)
# 2% of the monthly budget consumed in 1 hour = 14.4x burn rate
- alert: HighErrorBudgetBurn
  expr: |
    (
      sum(rate(http_requests_total{status=~"5.."}[1h]))
      / sum(rate(http_requests_total[1h]))
    ) > (14.4 * 0.001)
    and
    (
      sum(rate(http_requests_total{status=~"5.."}[5m]))
      / sum(rate(http_requests_total[5m]))
    ) > (14.4 * 0.001)  # short window: stop alerting soon after recovery
```

To limit alert fatigue:

- Require a sustained condition (`for: 5m`, or long + short burn-rate windows) to avoid flapping
- Page only on user-impacting symptoms
- Ticket/warning for leading indicators (saturation)
- Review and prune alerts quarterly

### Runbooks

Every alert should link to a runbook covering:

1. **What this alert means**: Symptom description
2. **Impact assessment**: User-facing? Which users?
3. **Investigation steps**: Which dashboards? What queries?
4. **Remediation options**: Scaling? Rollback? Restart?
5. **Escalation path**: Who to contact if stuck

## Which signal for which question

Pick the cheapest signal that can answer the question.

| Question                                                | Primary signal             | Secondary signal                       | Why                                                                          |
| :------------------------------------------------------ | :------------------------- | :------------------------------------- | :--------------------------------------------------------------------------- |
| Are users impacted right now? (alerting)                | Metrics (RED + SLO burn)   | —                                      | Constant-cost aggregation, sub-second query, paging-grade latency.           |
| Which dependency is causing the SLO burn?               | Traces (sampled)           | Metrics (per-dependency RED)           | Trace shows the slow span; metrics confirm the breadth of impact.            |
| Why did *this specific* user request fail?              | Logs (filtered by user_id) | Trace (via `trace_id` in the log)      | Logs hold the full payload; trace shows the cross-service path.              |
| Is the slow tail a noisy neighbor or my own service?    | Traces with exemplars      | USE metrics (CPU / IO saturation)      | Exemplar drill-down picks one slow trace; USE separates infra from app.      |
| Did a recent deploy regress p99?                        | Metric (latency histogram) | Trace + log (filtered by deploy / SHA) | Histogram shows the regression; trace + log show the call path that broke.   |
| Did a feature flag change behavior in a single region?  | Metric split by `region`   | Baggage-propagated `feature.flag.*`    | Cardinality is bounded by region count; baggage carries the flag downstream. |
| Audit / compliance: who did what, when?                 | Logs (durable, indexed)    | —                                      | Audit records must be complete, so they cannot be sampled.   |
| What's the long-term capacity trend?                    | Metrics (recorded rules)   | —                                      | Logs and traces are too expensive to retain for capacity planning windows.   |

The cost ordering (metrics, then traces, then logs) gives the rule of thumb: instrument metrics generously, sample traces hard, and log what the other two cannot reconstruct.

## Further reading

- [OpenTelemetry Specification](https://opentelemetry.io/docs/specs/otel/) — Authoritative specification for traces, metrics, logs, and baggage.
- [OpenTelemetry Versioning and Stability](https://opentelemetry.io/docs/specs/otel/versioning-and-stability/) — Per-signal lifecycle and per-language SDK stability matrix.
- [W3C Trace Context (Recommendation, 2021-11-23)](https://www.w3.org/TR/trace-context/) — `traceparent` / `tracestate` header format and semantics.
- [W3C Baggage](https://www.w3.org/TR/baggage/) — Baggage propagation header, with size and member-count limits.
- [Prometheus: Histograms and Summaries](https://prometheus.io/docs/practices/histograms/) — Cumulative bucket design and query patterns.
- [OpenMetrics 1.0 — Exemplars](https://prometheus.io/docs/specs/om/open_metrics_spec/#exemplars) — Wire format for trace-linked metric samples.
- [Google SRE Book: Monitoring Distributed Systems](https://sre.google/sre-book/monitoring-distributed-systems/) — Four Golden Signals and monitoring philosophy.
- [OpenTelemetry Semantic Conventions](https://opentelemetry.io/docs/concepts/semantic-conventions/) — Standardized attribute names for telemetry.
- [The RED Method](https://grafana.com/blog/2018/08/02/the-red-method-how-to-instrument-your-services/) — Tom Wilkie's service-oriented monitoring framework.
- [USE Method](https://www.brendangregg.com/usemethod.html) — Brendan Gregg's resource-oriented analysis method.
- [OpenTelemetry Sampling](https://opentelemetry.io/docs/concepts/sampling/) — Head and tail sampling strategies.
- [OpenTelemetry Logs Data Model](https://opentelemetry.io/docs/specs/otel/logs/data-model/) — Stable logs schema with trace correlation fields.
- [B3 Propagation (Zipkin)](https://github.com/openzipkin/b3-propagation) — Pre-W3C distributed trace headers, still common as a fallback propagator.
- [Dapper, a Large-Scale Distributed Systems Tracing Infrastructure (Sigelman et al., 2010)](https://research.google/pubs/dapper-a-large-scale-distributed-systems-tracing-infrastructure/) — The original paper that defined trace, span, parent-id, and the low-overhead sampling model.
- [OpenTelemetry Collector](https://opentelemetry.io/docs/collector/) — Receivers / processors / exporters architecture and deployment patterns (agent + gateway).
- [Prometheus: Native histograms](https://prometheus.io/docs/specs/native_histograms/) — Data model, configuration and stability.
- [OpenTelemetry Profiles enters public alpha](https://opentelemetry.io/blog/2026/profiles-alpha/) — Scope and status of the profiling signal.
- [OpenTelemetry: Deprecating Span Events API](https://opentelemetry.io/blog/2026/deprecating-span-events/) — Why new events should be emitted as log records.
- [OpenMetrics 1.0 — full specification](https://prometheus.io/docs/specs/om/open_metrics_spec/) — Wire format, type system, exemplar rules.
