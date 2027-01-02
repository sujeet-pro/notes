---
title: "API Gateway Patterns: Routing, Auth, and Policies"
description: "Design choices for API gateways: routing, JWT and API key authentication, rate limiting, caching, BFF and service-mesh topologies, versioning and failure modes, with examples from Netflix, Stripe, Canva, AWS and Kong."
date: 2026-02-13
lastVerified: 2027-01-02
tags: [infrastructure, "system-design", "distributed-systems", networking, patterns]
---
# API Gateway Patterns: Routing, Auth, and Policies

An API gateway concentrates the cross-cutting policies that every microservice would otherwise reimplement: TLS termination, authentication, rate limiting, routing, transformation, caching, and observability. Centralization is the value, and centralization is the risk: the gateway becomes a load-bearing piece of infrastructure whose failure modes are global. This note works through the choices that decide whether the gateway is a resilience layer or a single point of failure, with examples from Netflix Zuul, Envoy, Kong, AWS API Gateway, Apigee, and the [Canva 2024-11-12 outage](https://www.canva.dev/blog/engineering/canva-incident-report-api-gateway-outage/).

```mermaid
%% Diagram: API gateway as the enforcement point for cross-cutting concerns
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Clients"]
        Web[Web App]
        Mobile[Mobile App]
        Partner[Partner API]
    end

    subgraph Edge["Edge Layer"]
        DNS[DNS / GeoDNS]
        LB[L4 Load Balancer]
    end

    subgraph Gateway["API Gateway"]
        Auth[Auth & JWT Validation]
        RL[Rate Limiting]
        Route[Request Routing]
        Transform[Transformation]
        Cache[Response Cache]
    end

    subgraph Services["Backend Services"]
        S1[User Service]
        S2[Order Service]
        S3[Payment Service]
    end

    subgraph Observability["Telemetry and config"]
        Logs[Logging]
        Metrics[Metrics]
        Traces[Distributed Tracing]
        Config[Config Store]
    end

    Web & Mobile & Partner --> DNS
    DNS --> LB
    LB --> Auth
    Auth --> RL
    RL --> Route
    Route --> Transform
    Transform --> Cache
    Cache --> S1 & S2 & S3
    Gateway -.-> Logs & Metrics & Traces
    Config -.-> Gateway
```

*The gateway as the enforcement point: requests pass auth, rate limiting, routing, transformation and the response cache before reaching a backend. Telemetry flows out, configuration flows in.*

## Mental model

The gateway is a programmable reverse proxy with strong opinions about policy. Read the [microservices.io API Gateway pattern](https://microservices.io/patterns/apigateway.html) for the canonical statement: it solves the *N×M problem* (N client types speaking to M services) by centralizing what would otherwise be duplicated client-side or service-side. The core trade-off is **centralization vs coupling**: a single enforcement point simplifies clients and standardizes policy but turns the gateway into shared fate.

| Concern        | Gateway responsibility                | Why at the gateway                                |
| -------------- | ------------------------------------- | ------------------------------------------------- |
| Authentication | JWT verification, API key lookup      | Reject unauthorized requests before backend load  |
| Rate limiting  | Token bucket, sliding window          | Protect backends from abuse at the edge           |
| Routing        | Path/header-based dispatch            | Decouple client URLs from service topology        |
| Transformation | Protocol translation, payload shaping | Adapt external formats to internal contracts      |
| Observability  | Trace initiation, access logs         | Capture full request context at a single entry    |

Three deployment shapes come up repeatedly:

- **Edge gateway** for north-south traffic from the public internet.
- **Internal gateway / service mesh** for east-west service-to-service traffic.
- **Backend for Frontend (BFF)** as a per-client gateway tier, [popularized by Sam Newman](https://samnewman.io/patterns/architectural/bff/) and the SoundCloud team.

## Gateway responsibilities

### Request routing

Gateways decouple client-facing URLs from backend service topology. Clients call `/api/users` regardless of which service, version, or zone handles the request.

**Path-based routing** (most common):

```text
/api/v1/users/* → user-service-v1
/api/v2/users/* → user-service-v2
/api/orders/*   → order-service
/static/*       → CDN origin
```

**Header-based routing**:

```text
Stripe-Version: 2026-03-25.dahlia → service-v2026-03-25
X-Client-Type: mobile      → mobile-optimized-backend
X-Tenant-ID: acme          → tenant-acme-cluster
```

**Weighted traffic splitting** for canary releases:

```yaml title="canary-route.yaml"
routes:
  - match: /api/users
    backends:
      - service: user-service-v2
        weight: 5
      - service: user-service-v1
        weight: 95
```

Routing on a version is the most consequential of these rules, because clients depend on it for years. [API versioning](#api-versioning) covers the options.

### Authentication and authorization

Gateways verify credentials before requests reach backends, rejecting unauthorized traffic at the edge so it does not consume backend capacity.

**JWT verification (stateless).** A JWT is a signed JSON envelope defined by [RFC 7519](https://datatracker.ietf.org/doc/html/rfc7519); the OAuth profile for it as a bearer access token is [RFC 9068](https://datatracker.ietf.org/doc/html/rfc9068). The gateway:

1. Reads the token from the `Authorization: Bearer <token>` header.
2. Decodes the JOSE header, looks up the `kid` against a cached [JWKS](https://datatracker.ietf.org/doc/html/rfc7517) (`/.well-known/jwks.json`).
3. Verifies the signature using the IdP's public key.
4. Validates the registered claims (`exp`, `iat`, `nbf`, `iss`, `aud`).
5. Strips any client-supplied copies of the identity headers, then forwards the validated claims to the backend in headers only the gateway can set.

```mermaid
%% Diagram: JWT validation at the gateway with cached JWKS
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client
    participant Gateway as API Gateway
    participant JWKS as IdP JWKS Endpoint
    participant Backend

    Client->>Gateway: HTTPS request + Authorization Bearer JWT
    Note over Gateway: Decode header, read kid
    alt kid in local cache
        Note over Gateway: Use cached public key
    else kid unknown (key rotation)
        Gateway->>JWKS: GET /.well-known/jwks.json
        JWKS-->>Gateway: JWK set (Cache-Control max-age)
        Note over Gateway: Update cache, retry verify
    end
    Note over Gateway: Verify signature, exp, iss, aud, nbf
    alt Token valid
        Gateway->>Backend: Forward request + claims headers
        Backend-->>Gateway: 200 OK
        Gateway-->>Client: 200 OK
    else Token invalid or expired
        Gateway-->>Client: 401 Unauthorized
    end
```

*JWT validation with a cached JWKS: only an unknown `kid` costs a trip to the identity provider.*

> [!IMPORTANT]
> Two JWT footguns the gateway must handle correctly. First, **never accept `alg: none`** — reject the token before signature verification if the header advertises a non-allow-listed algorithm. Second, when a token arrives with a `kid` not in the JWKS cache, refetch the JWKS once before rejecting: this is how key rotation propagates without client downtime. Use the JWKS endpoint's `Cache-Control` headers and a minimum refetch interval (5–10 min) to avoid abuse. The allow-list matters for more than `none`: pin the expected algorithm per key so a token cannot choose how it is verified ([RFC 8725](https://datatracker.ietf.org/doc/html/rfc8725), JWT Best Current Practices).

**Token introspection (stateful).** [RFC 7662](https://datatracker.ietf.org/doc/html/rfc7662) defines a synchronous lookup against the authorization server for opaque tokens or revocation enforcement. Cost: a network round trip per request, which can reach tens of ms. Use it when immediate revocation matters more than latency.

**API key lookup.** A pre-shared secret keyed against a fast store (Redis, local cache) that returns the associated tenant, rate-limit bucket, and permissions. Cheaper than JWT for partner APIs where keys are long-lived and revocation is administrative.

**Authorization layering.** Coarse-grained checks at the gateway (route-level: *can this principal call this endpoint?*); fine-grained checks at the service (resource-level: *can this principal access this specific record?*). The gateway should never need to read application data to make an auth decision.

### Rate limiting and quotas

Rate limiting protects backends from abuse and shares capacity fairly across clients.

**Token bucket** is the workhorse. The parameter set appears in IETF traffic-control work as far back as the [RFC 1363 flow specification](https://datatracker.ietf.org/doc/html/rfc1363) (`Token Bucket Rate`, `Token Bucket Size`) and is documented in the Diffserv informal management model ([RFC 3290](https://www.rfc-editor.org/rfc/rfc3290.html), token-bucket meter and shaper). It parameterizes a flow as a refill rate `R` and a burst size `B`. Each request consumes one token; idle clients accumulate up to `B` tokens and can burst, then drain back to the steady-state `R`.

**Leaky bucket** (RFC 3290, Appendix A) is the dual: requests queue and depart at a constant rate, smoothing bursts into a steady stream. Use it when the constraint is *downstream throughput*, not *fairness*.

**Sliding window log** stores the timestamp of every request inside the window and counts entries. Most accurate, highest memory.

**Sliding window counter** is the practical compromise: combine the current window's count with a weighted slice of the previous window's. If the current minute is 40s in with 50 requests and the previous minute had 100, the weighted count is `50 + 100 × (60 − 40)/60 ≈ 83`. Bounded memory, near-sliding accuracy, no per-request log.

**Distributed accuracy.** With multiple gateway instances, a local counter undercounts because each instance only sees a slice of traffic. The Kong rate-limiting plugin documents [three policies for this exact problem](https://developer.konghq.com/plugins/rate-limiting/):

| Policy | Storage | Accuracy | Latency cost | When |
| --- | --- | --- | --- | --- |
| `local`   | In-memory per node                  | Approximate (drifts with node count) | Lowest  | High throughput, slight overrun acceptable |
| `cluster` | Kong data store (e.g., Postgres)    | Accurate                             | Highest (DB round trip per request); not supported in Konnect/hybrid | Small clusters, audit-strict limits |
| `redis`   | Shared Redis                        | Accurate                             | Medium (a Redis round trip per request) | Usual choice for distributed enforcement |

Kong's [rate-limiting-advanced plugin](https://developer.konghq.com/plugins/rate-limiting-advanced/) adds true sliding-window semantics and a `sync_rate` knob that controls how often local counters are flushed to Redis (`0` = synchronous, highest accuracy and cost; `>0` = async, lower cost, brief overrun possible). Pair Redis with a consistent-hashing front load balancer to bias each client to the same node and reduce the distributed drift before it ever hits the shared store.

**Published limits from public APIs:**

- **Stripe (live mode):** [100 ops/sec global limit per account](https://docs.stripe.com/rate-limits), a default of 25 req/s per API endpoint, and per-resource limits (e.g., 1,000 updates/hour per `PaymentIntent`). The sandbox global limit is 25 ops/sec.
- **GitHub REST API:** [60 req/hr unauthenticated per IP, 5,000 req/hr per authenticated user/OAuth app, 15,000 req/hr for GHEC org-owned apps](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api). Status surfaced via `x-ratelimit-*` headers.

### Request and response transformation

Gateways adapt external API contracts to internal service contracts so backends can evolve without breaking clients.

**Header transformation:**

```yaml title="header-transform.yaml"
request:
  add:
    X-Request-ID: ${uuid()}
    X-Forwarded-For: ${client_ip}
  remove:
    - X-Internal-Debug
response:
  remove:
    - X-Powered-By
    - Server
```

**Protocol translation:** REST↔gRPC bridging is the most common case (gateway accepts JSON, forwards Protobuf to a gRPC service); GraphQL federation composes a unified schema across services; SOAP↔REST bridges legacy estates.

**Payload transformation:** field renaming (`user_id` → `userId`), filtering of internal fields, and lightweight aggregation.

> [!CAUTION]
> Payload transformation belongs at the gateway only when it is *purely structural*. The moment the transformation depends on business rules ("if the user is a Plus member, hide field X"), move it to a BFF or a domain service. Conditional logic in the gateway turns the gateway into a deployment bottleneck and a testing nightmare.

### Caching at the edge

Gateway caching reduces backend load and tail latency for cacheable responses.

A request can be answered at three places: the CDN (TTLs from seconds to years), the gateway cache (seconds to minutes) or the backend.

The cache key is normally `hash(method, path, sorted(query_params), vary_headers)`. Starting points for TTLs (judgement calls, not a standard):

| Content                | TTL           | Rationale                              |
| ---------------------- | ------------- | -------------------------------------- |
| Versioned static asset | 1 week+       | Hashed URL doubles as cache key        |
| User profile           | 5–15 min      | Balance freshness vs load              |
| Search results         | 30–60 s       | Volatile but extremely high read load  |
| Real-time data         | No cache      | Freshness is the product               |

Managed gateways differ in what they can cache at all; see [Amazon API Gateway](#amazon-api-gateway).

> [!WARNING]
> Caching authenticated responses requires the cache key to include user identity (or any header that varies the response). Forgetting this leaks user A's data to user B. The standard guards: include the principal in the key, honor backend `Cache-Control: private`, and never cache `Authorization`-bearing responses without an explicit policy.

### Observability

The gateway is the natural origin for distributed traces because it sees every request before it fans out. The minimum it must do:

1. Generate a trace ID, or honor an incoming W3C `traceparent` header.
2. Inject trace context into downstream calls.
3. Emit a gateway span with timing, routing decision, and auth result.

A useful access-log shape:

```json title="access.log"
{
  "timestamp": "2026-04-21T10:30:00Z",
  "trace_id": "abc123",
  "client_ip": "203.0.113.42",
  "method": "POST",
  "path": "/api/orders",
  "status": 201,
  "latency_ms": 142,
  "backend": "order-service",
  "rate_limit_remaining": 97
}
```

Capture **request rate by endpoint and client**, **latency p50/p95/p99 per route**, **error class** (4xx vs 5xx vs timeout), **rate-limit rejections by client**, and **cache hit ratio**. Modern gateways (Kong, Envoy, Apigee, AWS API Gateway) emit OpenTelemetry-compatible traces and metrics; standardize on OTel so the gateway data joins the rest of the trace pipeline.

## Architecture patterns

### Edge gateway vs internal gateway

**Edge gateway** (north-south): public-facing, terminates TLS, enforces strict auth, runs WAF and DDoS controls, applies global rate limits, and globally distributes endpoints for latency.

**Internal gateway** (east-west): service-to-service inside the cluster, lighter auth (typically mTLS / [SPIFFE](https://spiffe.io/) identities), focused on routing, retries, and circuit breaking. In Kubernetes shops this role is increasingly played by a **service mesh** (Istio, Linkerd, Consul Connect) rather than a discrete gateway.

Most production systems run both, layered:

```mermaid
%% Diagram: Edge gateway (north-south) + service mesh (east-west) layered topology
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Internet((Internet))

    subgraph Edge["North-south: Edge gateway"]
        WAF[WAF / DDoS / TLS termination]
        EG[API Gateway: auth, rate-limit, routing, caching]
    end

    subgraph Cluster["East-west: Service mesh data plane"]
        direction LR
        S1[svc A] -.- P1[(sidecar)]
        S2[svc B] -.- P2[(sidecar)]
        S3[svc C] -.- P3[(sidecar)]
        S4[svc D] -.- P4[(sidecar)]
    end

    subgraph Control["Mesh control plane (e.g. istiod)"]
        XDS[Config + xDS]
        CA[Certificate authority: mTLS identity]
    end

    Internet --> WAF
    WAF --> EG
    EG --> P1
    EG --> P2
    P1 -- mTLS --> P3
    P2 -- mTLS --> P3
    P3 -- mTLS --> P4
    Control -.-> P1 & P2 & P3 & P4
```

*Edge gateway plus service mesh: north-south policy stays at the edge; east-west mTLS, retries and telemetry stay in the sidecars.*

The [Kubernetes Gateway API](https://gateway-api.sigs.k8s.io/) standardizes the resource model across both planes: `Gateway` / `HTTPRoute` for ingress, and the [GAMMA initiative](https://gateway-api.sigs.k8s.io/geps/gep-1324/) extends the same shapes to mesh east-west. Treating north-south and east-west as the same routing primitive lets one team reason about both.

| Aspect            | API gateway              | Service mesh             |
| ----------------- | ------------------------ | ------------------------ |
| Traffic direction | North-south (external)   | East-west (internal)     |
| Deployment        | Centralized edge cluster | Sidecar per service (or sidecarless, e.g. Istio ambient mode) |
| Auth focus        | External credentials     | Service identity (mTLS)  |
| Protocol          | HTTP/REST/GraphQL        | Any (TCP, gRPC, HTTP)    |
| Routing           | Content-based            | Service discovery        |
| Rate limiting     | Per client / API key     | Per service              |
| Observability     | Per API and client       | Per service-to-service call |

[Christian Posta's "Do I Need an API Gateway if I Use a Service Mesh?"](https://blog.christianposta.com/do-i-need-an-api-gateway-if-i-have-a-service-mesh/) is a detailed write-up of why the answer is usually "yes, both". Mesh handles transport-level concerns transparently; gateway handles API-level concerns (versioning, payload shaping, partner contracts) explicitly.

### Backend for Frontend (BFF)

The BFF pattern is a dedicated gateway *per client type*, owned by the client team. [Sam Newman's pattern article](https://samnewman.io/patterns/architectural/bff/) traces the design back to the SoundCloud team (Phil Calçado, Lukasz Plotnicki) who needed a way to evolve the mobile and web APIs at the speed of the respective product teams without coordinating each release with platform.

```mermaid
%% Diagram: Backend for Frontend (BFF) topology
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Clients["Clients"]
        Mobile[Mobile App]
        Web[Web SPA]
        Partner[Partner Integrator]
    end

    subgraph BFFs["BFF layer (per client team)"]
        MBFF[Mobile BFF<br/>thin payloads, mobile auth]
        WBFF[Web BFF<br/>SSR aggregation, session]
        PBFF[Partner BFF<br/>stable contract, OAuth2]
    end

    subgraph Domain["Domain services"]
        User[user-service]
        Order[order-service]
        Catalog[catalog-service]
        Pay[payment-service]
    end

    Mobile --> MBFF
    Web --> WBFF
    Partner --> PBFF

    MBFF --> User
    MBFF --> Order
    MBFF --> Catalog
    WBFF --> User
    WBFF --> Order
    WBFF --> Catalog
    WBFF --> Pay
    PBFF --> Order
    PBFF --> Pay
```

*BFF topology: per-client gateways aggregate domain services into client-shaped responses and own the auth flow that fits each client.*

A BFF lets the mobile team strip payload to the bytes that fit a phone screen, the web team aggregate richer data for SSR, and the partner team expose a slow-moving, contractually stable surface — all without one shared schema fighting three sets of constraints. The cost is operational: N client types means N services to deploy, monitor, and on-call. Worth it once client divergence is real; premature otherwise.

### Per-domain gateways vs one shared gateway

A single global gateway is the easiest to operate until it isn't. Once the gateway is the chokepoint for unrelated business domains, a single bug — a memory leak in a logging library, say — takes everything down at once. The pragmatic split is **per business domain**:

- ✅ Failure isolation (orders' gateway down ≠ payments' gateway down).
- ✅ Independent scaling per traffic profile.
- ✅ Domain teams own their gateway as part of their product.
- ❌ Policy duplication (auth/rate limit config must stay in sync).
- ❌ More infrastructure to operate.

The Canva incident below shows how one gateway fleet in front of everything can take a whole product down.

## Design choices and trade-offs

### Stateless vs stateful gateway

A **stateless** gateway treats every instance as identical: configuration comes from etcd / Consul / Kubernetes, hot data (rate-limit counters, JWKS) is cached locally with TTL or push-based invalidation. Any instance can serve any request; horizontal scaling is just "add a replica". This is the default shape for modern gateways.

A **stateful** gateway holds session affinity, in-process rate-limit counters, or local connection state that another instance does not have. It can be faster (no external lookups) but turns scaling into a state-migration problem and makes deploys risky.

In practice you want **stateless with caches**: configuration is external, hot data is cached locally with bounded staleness, and *exactness* (where you need it) is delegated to a shared store like Redis.

### Custom vs managed gateways

| Open-source gateway | Strengths | Trade-offs |
| ------------------- | --------- | ---------- |
| Kong            | [Plugin ecosystem](https://docs.konghq.com/), Lua and Go plugins      | Operational complexity at scale |
| Envoy           | High-performance L7 proxy, dynamic config via xDS, used by Istio and Consul (AWS App Mesh, also Envoy-based, was discontinued on 2026-09-30) | Configuration is verbose; needs a control plane |
| NGINX (open source) | Mature, predictable, ubiquitous                                    | Limited gateway features without NGINX Plus or Kong on top |
| Apache APISIX   | Modern, good dashboard, [extensible plugin model](https://apisix.apache.org/) | Smaller community than Kong/Envoy |

| Managed service             | Strengths | Trade-offs |
| --------------------------- | --------- | ---------- |
| AWS API Gateway         | Serverless, autoscaling, [99.95% SLA](https://aws.amazon.com/api-gateway/sla/) | Lambda cold starts; AWS-shaped pricing |
| Google Apigee           | [Federated API governance, analytics](https://docs.cloud.google.com/apigee/docs/api-platform/architecture/overview) | Pricing complexity; steep learning curve |
| Azure API Management    | First-class Azure integration, hybrid deployment | Azure-shaped pricing and runtime |

| Factor                  | Choose managed       | Choose self-hosted       |
| ----------------------- | -------------------- | ------------------------ |
| Team ops capacity       | Limited              | Dedicated platform team  |
| Scale                   | < ~1B requests/month | Cost-sensitive at scale  |
| Customization           | Standard patterns    | Unique requirements      |
| Compliance              | Cloud-native apps    | On-prem / data residency |
| Latency requirements    | < 10 ms acceptable   | Sub-millisecond critical |

Request-priced managed gateways get expensive as volume grows, and at some point a self-hosted Envoy or Kong costs less, *if* you already have a platform team to run it. I would assume that point sits somewhere around 1B–10B requests a month, but that is an assumption rather than a measured figure: price your own traffic, payload sizes and on-call cost.

### Synchronous vs asynchronous

Most gateway traffic is synchronous: client → gateway → service → gateway → client, with the client blocked on the response. For long-running operations the gateway can return `202 Accepted` with a status URL; the client polls or receives a webhook callback. A common hybrid: try sync up to a budget (say 30 s); on timeout, hand the request to a queue and return 202 with the status URL.

## API versioning

Path-based versioning (`/v1/`, `/v2/`) is explicit and discoverable; header-based versioning keeps URLs stable but needs client cooperation.

### Path-based versioning

```text
/v1/users → user-service-v1
/v2/users → user-service-v2
```

Pros: explicit, browser-testable, easy in logs. Cons: URL pollution and a permanent commitment to never re-using the same path.

### Header-based versioning

```text
GET /users
Accept: application/vnd.myapi.v2+json
```

or the simpler:

```text
GET /users
Stripe-Version: 2026-03-25.dahlia
```

Pros: clean URLs, flexible versioning schemes, RESTful. Cons: invisible to a casual `curl`, harder to reason about in CDN configs and logs.

### Gateway implementation

```yaml title="versioned-routes.yaml"
routes:
  - match: { path_prefix: /v1/ }
    route: { cluster: api-v1 }
  - match: { path_prefix: /v2/ }
    route: { cluster: api-v2 }
  - match:
      headers:
        - { name: API-Version, exact_match: "2026-01" }
    route: { cluster: api-2026-01 }
```

### Backward compatibility

Safe additive changes: new optional fields in responses, new endpoints, new optional query parameters or headers. Breaking changes that need a new version: removing a field, changing a field's type, restructuring a URL, changing required parameters.

Stripe's playbook ([blog post](https://stripe.com/blog/api-versioning), [API reference](https://docs.stripe.com/api/versioning)) is the best-known public example: date-stamped versions, accounts pinned at first use, request-level overrides via `Stripe-Version`, and a long support window, so old integrations keep running while new ones opt in to new behaviour. Internally Stripe runs *version change modules* in reverse chronological order to transform a modern internal response into the shape an older account expects — a useful pattern for any team that promises long compatibility windows.

## Real-world implementations

### Netflix Zuul and Zuul 2

[Netflix's "Open Sourcing Zuul 2"](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3) (2018) reported that Netflix ran **80+ Zuul 2 clusters routing more than 1 million requests per second** to roughly 100 backend service clusters.

Zuul 1's filter pipeline (PRE / ROUTE / POST / ERROR) ran on a thread-per-request model, with [filters written in Groovy](https://github.com/Netflix/zuul/wiki/How-It-Works) and loaded at runtime. [Zuul 2](http://techblog.netflix.com/2016/09/zuul-2-netflix-journey-to-asynchronous.html) rebuilt the pipeline on Netty with an event-loop-per-core, async/non-blocking design — better suited to the high-connection-count workloads that came with persistent push channels and HTTP/2. The Zuul 2 [filter taxonomy](https://github.com/Netflix/zuul/wiki/How-It-Works-2.0) becomes Inbound, Endpoint, and Outbound, with sync and async variants; the cardinal rule for engineers writing filters is *never block the event loop* — offload anything blocking to a worker thread pool via async filters.

```mermaid
flowchart LR
    C[Client] --> I["Inbound filters<br/>auth, rate limit, decorate"]
    I --> E["Endpoint filter<br/>origin selection, load balancing"]
    E <--> O[(Origin)]
    E --> U["Outbound filters<br/>decorate response, metrics"]
    U --> C2[Response to client]
```

Two design choices worth borrowing:

1. **Service-discovery-driven routing.** Zuul queries Eureka for healthy instances rather than holding a static config. Its [load balancing](https://netflixtechblog.com/netflix-edge-load-balancing-695308b5548c) picks the better of two random choices using both the proxy's view of each server and utilisation reported by the server, so slow or failing instances receive less traffic without anyone being paged.
2. **Dynamic filter deployment.** Filters are loaded into running gateways, so a new routing or auth rule does not require redeploying Zuul itself. The same property makes a bad filter a fast way to break everything; stage filter rollouts like code.

### Amazon API Gateway

Three variants, three sweet spots:

| Variant     | Use case             | Notable features                                   |
| ----------- | -------------------- | -------------------------------------------------- |
| HTTP API    | Simple proxy         | Lower latency and cost, JWT authorizers, OIDC      |
| REST API    | Full features        | Request validation, response caching, WAF, Usage Plans |
| WebSocket   | Bi-directional       | Connection management, route selection             |

Caching is REST-API-only, [default 300 s, configurable 0–3,600 s](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-execution-service-limits-table.html). Account-level throttling defaults to 10,000 req/s with a 5,000 burst per region in major regions; newer / smaller regions default to 2,500 / 1,250. The [99.95% monthly SLA](https://aws.amazon.com/api-gateway/sla/) implies up to ~22 minutes/month of allowed downtime per region.

Lambda-backed routes inherit Lambda's cold-start envelope. As of 2026:

| Mitigation | Effect | Cost shape |
| ---------- | ------ | ---------- |
| Default on-demand | [From under 100 ms to over 1 s](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtime-environment.html); JVM and .NET initialisation usually sits at the slow end | Pay per invoke, nothing when idle |
| [Provisioned Concurrency](https://aws.amazon.com/blogs/compute/new-for-aws-lambda-predictable-start-up-times-with-provisioned-concurrency/) | Eliminates cold start; double-digit-ms response times | Pay for pre-warmed concurrency, idle or not |
| [SnapStart (Java/.NET/Python)](https://aws.amazon.com/blogs/compute/reducing-java-cold-starts-on-aws-lambda-functions-with-snapstart/) | Restores from a pre-initialized snapshot; up to ~10× faster Java startup | No extra charge for Java; Python and .NET pay snapshot caching and restore charges |

Two practical points. SnapStart is the cheap fix for JVM cold starts, and Provisioned Concurrency is the option that keeps a chosen number of environments warm, at the price of paying for idle. "Keep-warm pings" are not a contract: Lambda can recycle environments whenever it likes.

VPC attachment used to add a large ENI setup delay to cold starts. [Hyperplane ENIs (2019)](https://aws.amazon.com/blogs/compute/announcing-improved-vpc-networking-for-aws-lambda-functions/) moved that work to function setup, so old "a VPC costs you ten seconds" advice is stale.

### Kong

Kong's design philosophy is "small core, everything is a plugin." The plugin pipeline runs in a deterministic order per phase (certificate → rewrite → access → header_filter → body_filter → log, with an optional buffered `response` phase that replaces the two filter phases), with rate limiting and auth living in the access phase.

The `local` / `cluster` / `redis` policies described under [Rate limiting and quotas](#rate-limiting-and-quotas) are the main operational decision in a Kong deployment. Custom plugins are written in Lua, Go, JavaScript, or Python via the Kong PDK.

### Envoy

[Envoy's official FAQ on performance](https://www.envoyproxy.io/docs/envoy/latest/faq/performance/how_fast_is_envoy) is unusually candid: the project does *not* publish a canonical latency or throughput number because the answer depends entirely on filter chain, TLS posture, observability budget, and hardware. The [benchmarking guidance](https://www.envoyproxy.io/docs/envoy/latest/faq/performance/how_to_benchmark_envoy) prescribes release builds, `-c opt`, disabling stats and `generate_request_id` for baseline measurements, open-loop generators (Nighthawk), and *not* measuring at saturation.

What you can rely on:

- **Native xDS dynamic configuration**: control plane (Istio, Consul Connect, Envoy Gateway; [AWS App Mesh](https://docs.aws.amazon.com/app-mesh/latest/userguide/what-is-app-mesh.html) reached end of support on 2026-09-30) pushes routing/cluster/listener config without restarts.
- **L7 policy primitives**: retries, timeouts, [circuit breaking via concurrency thresholds](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking) (max connections, max pending requests, max requests, max active retries — per upstream cluster).
- **Observability**: native OpenTelemetry tracing, Prometheus stats, structured access logs.
- **Load balancing**: round robin, least request, ring hash, Maglev consistent hash.

> [!NOTE]
> Envoy's circuit breakers are **threshold-based load shedders**, not the classical three-state Nygard breaker. They count outstanding work against a per-cluster limit and reject the next request when the limit is exceeded — there is no half-open probe phase. [Outlier detection](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier) adds per-host ejection and later re-admission, but if you need true closed/open/half-open semantics, layer a [classic circuit breaker](https://martinfowler.com/bliki/CircuitBreaker.html) library in the application.

### Google Apigee

[Apigee's architecture](https://docs.cloud.google.com/apigee/docs/hybrid/v1.16/what-is-hybrid) splits cleanly into two planes:

- **Management plane** — Google-hosted: API lifecycle, policy authoring, analytics, developer portal.
- **Runtime plane** — request processing. Customer-deployed in Apigee hybrid (Kubernetes in your VPC); Google-managed in Apigee X.

The runtime plane is itself a few services: **Message Processors** that execute proxies and policies; a **Synchronizer** that pulls config from the management plane and writes it to local disk so the runtime survives a management-plane outage; **Cassandra** for runtime state (KVMs, quotas, OAuth tokens); and **MART** for management-plane↔runtime data plane access. Deployment shapes: **Apigee X** (full SaaS), **Apigee hybrid** (customer runtime, Google management), and **Apigee Edge** (legacy).

Apigee's distinctive feature is its analytics surface — traffic patterns, error rates, latency distributions, developer adoption — which suits teams that run APIs as a product.

## Common pitfalls

### 1. Gateway as a single point of failure

**The mistake.** All traffic funnels through one gateway plane, every business domain shares the same fate.

**Real incident — Canva, 2024-11-12 (~52 minutes).** From the [Canva engineering post-mortem](https://www.canva.dev/blog/engineering/canva-incident-report-api-gateway-outage/):

1. A Cloudflare network issue stalled the fetch of a critical JavaScript asset for about 20 minutes; over 270,000 user requests for that asset waited on the same cache stream.
2. When Cloudflare recovered, those queued requests completed almost simultaneously — a classic *thundering herd*. The API gateway saw **~1.5 million requests/second, roughly 3× peak**.
3. A recent change to Canva's telemetry library re-registered certain metrics, under a lock inside a third-party library, every time a value was recorded. Lock contention serialized work on the gateway's event loop, throttling effective throughput.
4. As tasks fell behind, the load balancer opened more connections to already-overloaded instances. Off-heap memory grew until the **Linux OOM killer** terminated containers within ~2 minutes — faster than autoscaling could replace them. Cascading failure followed.

The report's action items include more baseline API Gateway tasks and memory, additional load shedding rules, regular load testing, a patch for the telemetry locking bug, asset-fetch timeouts, stronger canary signals (page-load events), and a runbook for blocking and progressively restoring traffic. The deeper lesson is that the gateway's event-loop budget is finite — *anything* that locks it (telemetry, sync logging, blocking auth lookups) becomes an outage vector.

### 2. Business logic in the gateway

The gateway's position makes it tempting to add "just one more thing." Over time you find yourself routing on customer tier, computing pricing, or feature-flagging in the gateway. The tax: every product change becomes a gateway deploy (high blast radius), every test environment needs a full gateway, the gateway team becomes the bottleneck, and the gateway becomes a monolith with global access.

The fix: gateway does **auth, rate limiting, routing, transformation, observability**. Aggregation belongs in a BFF. Feature flags belong in a feature-flag service. Business decisions belong in the domain service.

### 3. Over-caching at the edge

Caching is a footgun if you forget that "personalized" responses must include identity in the cache key. Symptoms: stale data after writes, cache stampedes when many keys expire together, cross-user data leaks. Mitigations: include the principal (or `Vary` header set) in the key, honor backend `Cache-Control`, stagger TTLs (jitter), and prefer event-driven invalidation for high-write resources. Treat a *suspiciously high* cache hit ratio as a signal that the cache is masking missing freshness.

### 4. Lying health checks

A `/health` that returns 200 only because the process is running tells the gateway nothing useful: traffic still routes to a backend that fails every request. The fix is the standard liveness/readiness split, with the readiness probe checking critical dependencies (DB ping, cache ping, queue connectivity), but cheaply.

```go title="health.go"
func ReadinessHandler(deps Deps) http.HandlerFunc {
    return func(w http.ResponseWriter, r *http.Request) {
        ctx, cancel := context.WithTimeout(r.Context(), 250*time.Millisecond)
        defer cancel()

        if err := deps.DB.PingContext(ctx); err != nil {
            http.Error(w, "db unavailable", http.StatusServiceUnavailable)
            return
        }
        if err := deps.Cache.Ping(ctx).Err(); err != nil {
            http.Error(w, "cache unavailable", http.StatusServiceUnavailable)
            return
        }
        w.WriteHeader(http.StatusOK)
    }
}
```

Checking shared dependencies has a sharp edge: if the database blips, every instance fails readiness at once and the gateway has nowhere left to send traffic. Check what is local to the instance, be deliberate about which dependencies can mark it unready, and use a load balancer that fails open when all targets look unhealthy. Amazon's [Implementing health checks](https://aws.amazon.com/builders-library/implementing-health-checks/) covers the trade-off well.

### 5. Ignoring connection draining

Terminating a backend or gateway instance immediately during deploy returns `502/503` to in-flight requests. The fix is connection draining (also called *deregistration delay* on AWS ELBs, default 300 s): the gateway stops sending *new* requests to the draining instance, lets in-flight ones complete (or time out), then terminates. Set the drain timeout above your longest expected request duration.

## Performance and resilience

### Latency budget

Treat the gateway's latency contribution as a budget you spend on policy. The figures below are order-of-magnitude planning assumptions, not benchmarks; measure your own filter chain.

| Component               | Typical latency |
| ----------------------- | --------------- |
| Network hop             | 0.1–1 ms        |
| TLS termination         | 0.5–2 ms        |
| JWT verification (cached JWKS) | 0.1–1 ms |
| Rate-limit check (local)       | < 0.1 ms |
| Rate-limit check (Redis)       | 1–5 ms   |
| Routing decision               | < 0.1 ms |
| Baseline overhead, well-tuned  | 1–5 ms   |

Things that blow the budget: **token introspection** (RFC 7662 lookup adds a network round trip — tens of ms); **complex transformations** (a few ms each); **custom plugins** (varies wildly with what they do); **Lambda cold starts** (hundreds of ms to multiple seconds). Measure under realistic load (50–80% of capacity) rather than at saturation, where latency turns sharply non-linear.

### Connection pooling

Opening a new TCP+TLS connection per request burns 2–4 round trips. Gateways maintain pools to backends:

```yaml title="upstream-pool.yaml"
upstream backend:
  max_connections: 100         # Total to all instances
  max_connections_per_host: 10 # Per backend instance
  idle_timeout: 60s            # Reap idle connections
  connect_timeout: 5s          # Fail fast on connect
```

HTTP/2 multiplexing flips the equation: one connection carries many concurrent streams. Gateway-to-backend HTTP/2 can cut the connection count sharply without giving up throughput. Netflix's Zuul team [describes the connection-churn savings explicitly](https://netflixtechblog.com/curbing-connection-churn-in-zuul-2feb273a3598).

### Circuit breakers

The classic [Nygard](https://pragprog.com/titles/mnee2/release-it-second-edition/) / [Fowler](https://martinfowler.com/bliki/CircuitBreaker.html) circuit breaker has three states:

```mermaid
%% Diagram: Classic three-state circuit breaker (Nygard / Fowler)
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Closed
    Closed --> Open: failure threshold exceeded<br/>(consecutive errors or error rate)
    Open --> HalfOpen: cool-off timer elapsed
    HalfOpen --> Closed: trial requests succeed
    HalfOpen --> Open: trial requests fail

    note right of Closed
        Requests proxied normally.
        Failure metrics tracked.
    end note
    note right of Open
        Requests fail fast.
        Backend not contacted.
        Saves cascading load.
    end note
    note right of HalfOpen
        Limited probe traffic.
        Decides whether backend recovered.
    end note
```

*The three-state breaker. Half-open is what lets it find out that the backend has recovered without sending it full traffic.*

Sample knobs:

```yaml title="breaker.yaml"
circuit_breaker:
  failure_threshold: 5         # consecutive failures to open
  success_threshold: 3         # consecutive probes to close
  open_timeout: 30s            # cool-off in open state
  failure_rate_threshold: 50%  # alternative: percentage trip
```

Gateway-side fallbacks when the breaker is open: serve a cached response, return a degraded payload, route to a backup service, or return an error with explicit retry guidance (`Retry-After`).

> [!IMPORTANT]
> A Nygard-style breaker and Envoy's per-cluster concurrency thresholds are **complementary**, not equivalent. Envoy sheds excess load instantly under overload but never enters a half-open probing state; a true breaker reacts to failure *patterns* over time. Run both: Envoy as the always-on shedder, an application-layer breaker as the recovery probe.

## Practical takeaways

- **Centralize policies, not business logic.** Auth, rate limiting, routing, observability — yes. Pricing, feature flags, aggregation logic — no.
- **Plan for failure-domain isolation.** Per-domain gateways beat one global gateway once unrelated products can no longer afford to fail together. The Canva post-mortem shows how much is at stake when one gateway fleet fails (its own action items focus on capacity, load shedding and release safety rather than splitting the gateway).
- **Pick the rate-limit storage strategy by accuracy budget.** Local for hot paths where a small overrun is acceptable; Redis (with `sync_rate` tuned to your accuracy/latency budget) for everything else; cluster mode only when you genuinely need exact accounting and can afford a DB hit per request.
- **Choose architecture by team and scale.** Small teams: a managed gateway (AWS API Gateway, Apigee). Large teams with platform engineering capacity: Kong or Envoy for flexibility, cost, and customization.
- **Measure what matters.** Gateway latency overhead, cache hit ratio, rate-limit rejection rate, error rate by route. These four numbers tell you whether the gateway is helping or hurting.
- **Treat gateway code as load-bearing.** Anything that locks the event loop (sync logging, in-band auth lookups, badly-instrumented telemetry) is an outage vector. The Canva incident shows how a benign-looking telemetry library can be enough.

## References

- [API Gateway pattern — microservices.io](https://microservices.io/patterns/apigateway.html) — Chris Richardson's canonical pattern statement.
- [Open Sourcing Zuul 2 — Netflix Tech Blog](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3) — Netflix scale, async/non-blocking design.
- [Zuul 2: The Netflix Journey to Asynchronous, Non-Blocking Systems](http://techblog.netflix.com/2016/09/zuul-2-netflix-journey-to-asynchronous.html) — pre-open-source design retrospective.
- [Curbing Connection Churn in Zuul](https://netflixtechblog.com/curbing-connection-churn-in-zuul-2feb273a3598) — connection pool design notes.
- [Kong Rate Limiting plugin](https://developer.konghq.com/plugins/rate-limiting/) and [Rate Limiting Advanced](https://developer.konghq.com/plugins/rate-limiting-advanced/) — `local | cluster | redis` semantics.
- [Envoy "How fast is Envoy?" FAQ](https://www.envoyproxy.io/docs/envoy/latest/faq/performance/how_fast_is_envoy) and [benchmarking FAQ](https://www.envoyproxy.io/docs/envoy/latest/faq/performance/how_to_benchmark_envoy).
- [Envoy circuit breaking](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking).
- [AWS API Gateway SLA](https://aws.amazon.com/api-gateway/sla/) and [REST quotas](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-execution-service-limits-table.html).
- [AWS Lambda SnapStart](https://aws.amazon.com/blogs/compute/reducing-java-cold-starts-on-aws-lambda-functions-with-snapstart/) and [Provisioned Concurrency](https://aws.amazon.com/blogs/compute/new-for-aws-lambda-predictable-start-up-times-with-provisioned-concurrency/).
- [Apigee architecture overview](https://docs.cloud.google.com/apigee/docs/api-platform/architecture/overview) and [Apigee hybrid](https://docs.cloud.google.com/apigee/docs/hybrid/v1.16/what-is-hybrid).
- [Stripe API versioning](https://docs.stripe.com/api/versioning), [APIs as infrastructure](https://stripe.com/blog/api-versioning), and [Stripe rate limits](https://docs.stripe.com/rate-limits).
- [GitHub REST API rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
- [Sam Newman: Backends For Frontends](https://samnewman.io/patterns/architectural/bff/).
- [Christian Posta: Do I Need an API Gateway if I Use a Service Mesh?](https://blog.christianposta.com/do-i-need-an-api-gateway-if-i-have-a-service-mesh/).
- [Kubernetes Gateway API](https://gateway-api.sigs.k8s.io/) and [GAMMA initiative](https://gateway-api.sigs.k8s.io/geps/gep-1324/).
- [Implementing health checks](https://aws.amazon.com/builders-library/implementing-health-checks/) — Amazon Builders' Library.
- [Lambda execution environment lifecycle](https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtime-environment.html).
- [Canva incident report: API Gateway outage](https://www.canva.dev/blog/engineering/canva-incident-report-api-gateway-outage/) — November 12, 2024 post-mortem.
- [Martin Fowler: Circuit Breaker](https://martinfowler.com/bliki/CircuitBreaker.html) and Michael Nygard, *Release It!* (2nd ed.).
- [RFC 7519](https://datatracker.ietf.org/doc/html/rfc7519) — JSON Web Token (JWT).
- [RFC 8725](https://datatracker.ietf.org/doc/html/rfc8725) — JWT Best Current Practices.
- [RFC 7517](https://datatracker.ietf.org/doc/html/rfc7517) — JSON Web Key (JWK).
- [RFC 9068](https://datatracker.ietf.org/doc/html/rfc9068) — JWT profile for OAuth 2.0 access tokens.
- [RFC 7662](https://datatracker.ietf.org/doc/html/rfc7662) — OAuth 2.0 Token Introspection.
- [OAuth 2.1 draft (draft-ietf-oauth-v2-1)](https://datatracker.ietf.org/doc/draft-ietf-oauth-v2-1/).
- [RFC 1363](https://datatracker.ietf.org/doc/html/rfc1363) and [RFC 3290 §5.1.3 and Appendix A](https://www.rfc-editor.org/rfc/rfc3290.html) — token bucket / leaky bucket parameters.
