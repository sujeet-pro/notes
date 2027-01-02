---
title: "Load Balancer Architecture: L4 vs L7, Algorithms, and TLS"
description: "L4 vs L7 load balancing, algorithm selection (round robin, least connections, consistent hash, P2C, Maglev), TLS termination strategies, health checking and graceful drain, and two-tier patterns from Envoy, HAProxy, AWS, Netflix, Google, and Cloudflare."
date: 2023-12-27
lastVerified: 2027-01-02
tags: [infrastructure, "system-design", "distributed-systems", networking, reliability, tls, http, "load-balancing"]
---
# Load Balancer Architecture: L4 vs L7, Algorithms, and TLS

A load balancer is the place in your stack where four hard problems intersect: who gets the next request (algorithm), what does "this backend is alive" mean (health), how does encrypted traffic get inspected (TLS termination), and what happens when a backend disappears mid-request (drain). This note works through each of those decisions, assuming you know TCP and HTTP, with the trade-offs that show up at scale and production patterns from Envoy, HAProxy, AWS, Netflix, Google, and Cloudflare.

```mermaid
%% Diagram: Two-tier edge load balancing (L4 in front of L7)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Clients"]
        C1[Browser / app]
        C2[Mobile client]
        C3[Service-to-service]
    end

    subgraph Edge["Edge tier (L4)"]
        DNS[Authoritative DNS / GeoDNS]
        L4[L4 load balancer<br/>5-tuple hashing<br/>TCP / UDP / QUIC]
    end

    subgraph Routing["Routing tier (L7)"]
        L7[L7 load balancer / proxy<br/>TLS termination<br/>HTTP routing &amp; transforms]
    end

    subgraph Backends["Backend pool"]
        B1[Service A pods]
        B2[Service B pods]
        B3[Service C pods]
    end

    subgraph Control["Control plane"]
        SD[Service discovery]
        HC[Health checks<br/>active + passive]
    end

    C1 & C2 & C3 --> DNS
    DNS --> L4
    L4 --> L7
    L7 --> B1
    L7 --> B2
    L7 --> B3
    SD -.->|membership| L7
    HC -.->|liveness + outlier signal| L7
    HC -.->|probes| B1
    HC -.->|probes| B2
    HC -.->|probes| B3
```

*Two-tier load balancing: an L4 layer for connection distribution sits in front of an L7 layer that owns TLS, routing, and observability. Health checks feed both.*

## Mental model

Load balancing operates at two layers of the stack, and the choice between them sets every other decision:

- **L4 (transport).** Forward TCP, UDP, or [QUIC](https://www.rfc-editor.org/rfc/rfc9000) packets by 5-tuple — protocol plus the source and destination IP/port pair. The proxy never reads the payload, so it can be implemented in the kernel ([IPVS](https://kb.linuxvirtualserver.org/wiki/Main_Page)), in eBPF/XDP ([Cilium](https://docs.cilium.io/en/stable/network/kubernetes/kubeproxy-free/), [Cloudflare Unimog](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/), [Facebook Katran](https://engineering.fb.com/2018/05/22/open-source/open-sourcing-katran-a-scalable-network-load-balancer/)), or in a tight userspace loop on commodity hardware ([Maglev](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud)).
- **L7 (application).** Terminate TCP and TLS, parse HTTP/1.1, HTTP/2, gRPC or WebSocket, and route by request content. The proxy holds connection state per stream and per backend, which is what makes header-based routing, retries, request shadowing, and rate limiting possible ([Envoy](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers), [HAProxy](https://docs.haproxy.org/3.3/configuration.html), [NGINX](https://nginx.org/en/docs/http/load_balancing.html)).

Most production architectures use both: an L4 tier near the edge for raw packet throughput and stable VIPs, an L7 tier behind it for TLS, routing, and policy. Google Cloud's load balancers are built on [Maglev, Google Front Ends (GFE), and Envoy](https://docs.cloud.google.com/load-balancing/docs/load-balancing-overview), with Maglev at L4 and GFE or Envoy at L7; AWS lets you compose [NLB (L4) with ALB (L7) as a target group](https://aws.amazon.com/blogs/networking-and-content-delivery/application-load-balancer-type-target-group-for-network-load-balancer/); Netflix's edge is [AWS ELB feeding Zuul (L7), which balances to backends with Ribbon](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3).

The four design axes you actually pick along:

| Axis            | Options                                                       | What drives the choice                                                              |
| --------------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Layer           | L4, L7, or both                                               | Protocol, throughput, need for content-aware routing                                |
| Algorithm       | Round robin, least connections, P2C, ring hash, Maglev hash  | Pool size, request-cost variance, affinity requirements                             |
| TLS posture     | Terminate at LB, passthrough, re-encrypt                      | Need for L7 features vs compliance vs internal trust                                |
| Affinity        | None, sticky cookie, consistent hash, shared session store    | Whether the application is genuinely stateful or just inherited a stateful pattern  |

## L4 vs L7

The two layers do fundamentally different jobs per unit of work — L4 forwards a packet by hashing five integers, L7 terminates a connection and reads the request.

```mermaid
%% Diagram: L4 vs L7 internals — what each layer touches in a request
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph L4["L4 load balancer (per-packet)"]
        direction TB
        L4P["Packet arrives"]
        L4H["Hash 5-tuple<br/>(proto, src IP/port, dst IP/port)"]
        L4M["Lookup table /<br/>flow table → backend"]
        L4F["Forward at L3/L2<br/>(NAT / DSR / tunnel)"]
        L4P --> L4H --> L4M --> L4F
        L4N1["No TLS termination<br/>No HTTP parse<br/>No header rewrite<br/>No retry / shadow / shed"]
    end

    subgraph L7["L7 load balancer (per-request)"]
        direction TB
        L7C["Accept TCP +<br/>terminate TLS<br/>(RFC 8446)"]
        L7P["Parse HTTP/1.1, HTTP/2,<br/>HTTP/3, gRPC, WebSocket"]
        L7R["Match route<br/>(path, host, header,<br/>method, JWT claims)"]
        L7A["Pick backend via<br/>algorithm (RR / LC / P2C /<br/>ring / Maglev)"]
        L7U["Forward on pooled<br/>upstream connection<br/>+ rewrite headers"]
        L7T["Stream response,<br/>apply transforms,<br/>retries, shadowing"]
        L7C --> L7P --> L7R --> L7A --> L7U --> L7T
    end
```

*L4 vs L7 internals: an L4 LB hashes the 5-tuple and forwards at L3 or L2; an L7 LB terminates TLS, parses the application protocol, picks a route, and rewrites headers on a pooled upstream connection.*

### L4: forward without parsing

An L4 load balancer routes by the 5-tuple `(protocol, src IP, src port, dst IP, dst port)` and never decodes the payload. Three forwarding modes show up in real deployments:

- **NAT.** The LB rewrites the destination IP (and, in full-NAT, the source IP too) and sits in both directions of the flow. Simple, works across L3 boundaries, but doubles bandwidth at the LB.
- **Direct Server Return (DSR / LVS-DR).** The LB rewrites only the destination MAC and forwards the original packet. Each backend has the VIP bound to a loopback interface with `arp_ignore=1` and `arp_announce=2` so it accepts traffic for the VIP without answering ARP for it. Replies go straight from backend to client, bypassing the LB entirely. Requires L2 adjacency between LB and backends and forbids port translation, but eliminates the return-path bottleneck — the original Linux Virtual Server pattern still used in self-hosted edges ([LVS: direct routing](https://kb.linuxvirtualserver.org/wiki/LVS/DR), [HAProxy: DSR mode](https://www.haproxy.com/blog/layer-4-load-balancing-direct-server-return-mode)).
- **Tunnel mode (IPIP / GRE / GUE).** The LB encapsulates the original packet and forwards it; the backend decapsulates. Used when the backend pool is on a different L2 segment but you still want DSR-style return paths. [Cloudflare's Unimog](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/) follows this pattern with a custom encapsulation.

Because L4 never reads the payload, the work per packet is small enough to run at line rate on commodity servers (the [Maglev paper](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud) reports one machine saturating a 10 Gbps link with small packets), using XDP or kernel bypass and connection tables with millions of entries. The trade-off is that everything content-aware — host header routing, JWT validation, response transformation — is impossible at this layer.

> [!NOTE]
> "L4 only" is sometimes a half-truth. A TCP-mode proxy can peek at the SNI extension in the TLS ClientHello and pick a backend without decrypting ([HAProxy SNI routing](https://www.haproxy.com/blog/enhanced-ssl-load-balancing-with-server-name-indication-sni-tls-extension), [Envoy TLS inspector](https://www.envoyproxy.io/docs/envoy/latest/configuration/listeners/listener_filters/tls_inspector)). That requires accepting the TCP connection first; packet-level balancers such as Maglev, Katran, and Unimog route on the connection's addresses and ports instead.

### L7: parse, route, transform

An L7 load balancer terminates TCP and TLS, parses the application protocol, and chooses a backend based on request content — path, method, headers, JWT claims, or anything else the proxy understands. Modern L7 proxies hold a separate pool of long-lived upstream connections and multiplex client requests onto them, which is why HTTP/2 and gRPC interact so heavily with this layer:

1. Client completes the TCP handshake and TLS handshake with the LB ([RFC 8446](https://www.rfc-editor.org/rfc/rfc8446)).
2. LB receives request headers, picks a route, and selects a backend via its algorithm.
3. LB forwards the request on a pooled upstream connection, possibly mutating headers (`X-Forwarded-For`, `X-Forwarded-Proto`, JWT claims as headers, etc.).
4. LB streams the response back, applying response transforms, caching, or compression as configured.

This is where features such as path-based routing, header-based routing, request shadowing, retries with budgets, [outlier detection](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier), [circuit breaking](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking), per-route rate limiting, and per-tenant traffic shifting live. The cost is non-trivial: TLS termination, HTTP parsing, and connection-pool bookkeeping push CPU and memory per request well above L4.

### Choosing the layer

| Factor                   | Lean L4                                  | Lean L7                                          |
| ------------------------ | ---------------------------------------- | ------------------------------------------------ |
| Protocol                 | Non-HTTP (databases, MQ, DNS, gaming)    | HTTP/1.1, HTTP/2, HTTP/3, gRPC, WebSocket        |
| Routing keys             | Stable per-flow                          | Path, header, method, body                       |
| TLS handling             | Passthrough or terminate-then-tunnel     | Terminate (and optionally re-encrypt)            |
| Throughput per node      | NIC line rate is realistic               | Bound by TLS + parsing CPU                       |
| Operational expectations | Static IPs, ECMP from BGP                | Dynamic config, hot reload, telemetry            |

The "both" answer is almost always right at scale. The L4 tier exists to absorb traffic, terminate large connection counts, and survive partial failures in the L7 tier without DNS-level failover. The L7 tier exists to make routing decisions and to give you somewhere to put policy.

## Algorithms

The algorithm is the rule the proxy uses to pick a backend for the next unit of work. The right answer depends on three things: the variance in request cost, the size of the backend pool, and whether you need the same key to keep landing on the same backend.

```mermaid
%% Diagram: Decision tree for picking a load-balancing algorithm
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Start([Pick an algorithm])
    Start --> Q1{"Need session affinity<br/>by key — user id,<br/>cache key, tenant?"}

    Q1 -->|Yes| Hash{"Pool size and churn?"}
    Hash -->|Small / stable| Ring["Ring consistent hash<br/>e.g. Ketama, Cassandra vnodes"]
    Hash -->|Large / churny<br/>connection-oriented| Maglev["Maglev hash<br/>e.g. Google Maglev,<br/>Envoy, Katran"]

    Q1 -->|No| Q2{"Variable request cost<br/>or backend capacity?"}

    Q2 -->|No, homogeneous| RR["Round robin<br/>weighted RR for capacity tiers"]
    Q2 -->|Yes| Q3{"Pool size?"}

    Q3 -->|Tens of backends| LC["Least connections / least requests<br/>e.g. HAProxy leastconn"]
    Q3 -->|Hundreds+ or<br/>multi-LB pool| P2C["Power of two choices<br/>e.g. Envoy LEAST_REQUEST,<br/>Netflix Zuul Choice-of-2"]
```

*Decision tree for picking a load-balancing algorithm based on affinity needs, request-cost variance, and pool size.*

### Round robin

The default in core Envoy clusters ([`ROUND_ROBIN`](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers#weighted-round-robin)), and in HAProxy (`balance roundrobin`) up to 3.2; [HAProxy 3.3 changed its default](https://www.haproxy.com/blog/announcing-haproxy-3-3) to `balance random`, which draws two servers and picks the less loaded one. Each request goes to the next backend in sequence, optionally weighted by capacity.

It is correct exactly when the assumptions hold: request cost is roughly uniform, backend capacity is uniform (or weighted), and you have no affinity requirement. The pathology to watch for is "slow-server amplification": one slow backend in a round-robin pool gets the same arrival rate as healthy peers, so its queue grows monotonically while peers stay idle. The standard fix is to combine round robin with a queue/limit and an outlier-detection layer.

### Least connections / least requests

`balance leastconn` in HAProxy, `LEAST_REQUEST` in Envoy. The proxy sends each new request to the backend with the fewest in-flight connections (or requests for HTTP/2). Weights complicate it. HAProxy balances connections in proportion to server weight. Envoy, when weights differ, switches from sampling to a weighted round robin in which each host's weight is [`load_balancing_weight / (active_requests + 1)^active_request_bias`](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers), with a bias of `1.0` by default.

This is the right default when request durations vary widely — long database queries mixed with short ones, or backends with different cache warmth. It tracks current load, so it adapts to slow backends automatically. The downsides:

- It needs accurate per-backend state, which gets fuzzy when many proxies share the same pool (each proxy only sees its own connections).
- It treats "one heavy query" the same as "ten cheap queries". Outlier detection on response latency is a useful complement, and some proxies address this directly — for example, NGINX Plus offers a **Least Time** mode that scores backends by both fewest active connections and fastest average response time.

### Power of two choices (P2C)

For large pools or when many proxies share the same backends, true least-connections falls apart: every proxy thinks the same backend is the lightest, so they all pile traffic onto it (the herding problem). [Power of two random choices](https://www.eecs.harvard.edu/~michaelm/postscripts/handbook2001.pdf) sidesteps it: pick two random healthy backends, send the request to the one with fewer in-flight requests.

The mathematical result is striking. For `n` balls into `n` bins:

- One random choice: maximum load is $\frac{\ln n}{\ln \ln n} (1 + o(1))$ with high probability.
- Two random choices: maximum load drops to $\frac{\ln \ln n}{\ln 2} + O(1)$ — an exponential improvement. Going from two choices to three only buys a constant factor more ([Azar, Broder, Karlin, Upfal, "Balanced Allocations", SIAM J. Computing 1999](https://homes.cs.washington.edu/~karlin/papers/AzarBKU99.pdf); [Mitzenmacher's thesis, 1996](https://www.eecs.harvard.edu/~michaelm/postscripts/mythesis.pdf)).

```mermaid
%% Diagram: P2C vs Round Robin — load distribution under variable request cost
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph RR["Round Robin (oblivious to load)"]
        direction TB
        RR_LB["LB picks the next backend<br/>in sequence regardless of state"]
        RR_B1["Backend 1<br/>inflight: 8 ███████░"]
        RR_B2["Backend 2<br/>inflight: 9 ████████"]
        RR_B3["Backend 3 (slow)<br/>inflight: 27 ████████████<br/>queue grows monotonically"]
        RR_B4["Backend 4<br/>inflight: 8 ███████░"]
        RR_LB --> RR_B1
        RR_LB --> RR_B2
        RR_LB --> RR_B3
        RR_LB --> RR_B4
        RR_NOTE["Equal request counts,<br/>unequal work in flight"]
    end

    subgraph P2C["Power of Two Choices (load-aware)"]
        direction TB
        P2C_LB["LB samples 2 random backends<br/>routes to the one with<br/>fewer in-flight requests"]
        P2C_B1["Backend 1<br/>inflight: 9 ████████"]
        P2C_B2["Backend 2<br/>inflight: 9 ████████"]
        P2C_B3["Backend 3 (slow)<br/>inflight: 13 █████████░<br/>traffic falls off slow node"]
        P2C_B4["Backend 4<br/>inflight: 9 ████████"]
        P2C_LB --> P2C_B1
        P2C_LB --> P2C_B2
        P2C_LB --> P2C_B3
        P2C_LB --> P2C_B4
        P2C_NOTE["Requests drift away from<br/>the backend that is falling behind"]
    end
```

*Round robin keeps feeding a slow backend at the same rate as healthy peers; P2C samples two backends at random and picks the lighter one, so load drifts away from the slow node. The in-flight counts are illustrative.*

In practice, P2C is the workhorse algorithm for big pools and shared-LB topologies:

- **Envoy `LEAST_REQUEST`** with equal weights is exactly P2C with `choice_count: 2`. Note: Envoy's *cluster default* is still round robin; `LEAST_REQUEST` is opt-in. [Envoy Gateway](https://gateway.envoyproxy.io/docs/concepts/load-balancing/) flips that default and uses Least Request out of the box.
- **Netflix Zuul 2** uses a P2C variant called "Choice-of-2" that scores each candidate on the balancer's own in-flight count, the server-reported utilization, and that server's recent connection-error rate, plus a probation rule that allows only one in-flight request to a server that has not yet responded ([Netflix: Rethinking Edge Load Balancing](https://netflixtechblog.com/rethinking-netflixs-edge-load-balancing-695308b5548c)).

### Consistent hashing (ring hash, Maglev)

When the same key needs to land on the same backend — for cache locality, sticky sessions without cookies, or affinity to a sharded data store — you need a hash. Modulo hashing breaks on every membership change; consistent hashing fixes that.

The two flavours that show up in load balancers:

- **Ring hash (Karger / Ketama).** Each backend is mapped to many positions on a hash ring (virtual nodes); a key is hashed and routed to the next position clockwise. Adding or removing a backend remaps ~`K/N` keys. Ring hash is the standard in client-side libraries (memcached's libketama, Cassandra-style vnodes, Envoy's `RING_HASH`).
- **Maglev hash.** Google's [Maglev (NSDI 2016)](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud) replaces the ring with a fixed-size lookup table of `M` entries (the paper evaluates `M = 65537` and `655373` and uses 65537 by default; both are prime so every backend's `skip` is coprime with `M` and the permutation visits every slot). Each backend computes a permutation of `[0, M)` from its name; the table is populated by round-robin "next preferred empty slot" picks across backends, so each backend ends up with `M/N` slots and a 5-tuple lookup is `O(1)`. The construction trades a small amount of disruption on membership changes for near-perfectly even distribution and constant-time lookups, and is also used, in original or extended form, by [Facebook Katran](https://engineering.fb.com/2018/05/22/open-source/open-sourcing-katran-a-scalable-network-load-balancer/), [Envoy's `MAGLEV` policy](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers#maglev), and the IPVS Maglev scheduler.

> [!NOTE]
> Two related families show up in the literature but rarely in production load balancers. **Rendezvous (HRW) hashing** ([Thaler & Ravishankar, 1996](https://www.eecs.umich.edu/techreports/cse/96/CSE-TR-316-96.pdf)) computes `hash(key, backend)` for every backend and routes to the maximum, giving perfect minimal disruption at `O(N)` lookup — fine for caches with hundreds of nodes, too slow for an L4 packet path. **Jump consistent hash** ([Lamping & Veach, Google, 2014](https://arxiv.org/abs/1406.2294)) is `O(log N)` lookup with zero memory and perfectly balanced buckets, but it only handles append-only growth (buckets numbered `0..N-1`) and does not tolerate arbitrary backend removals, which is why it shows up inside data-store sharding rather than in front-line LBs.

```mermaid
%% Diagram: Maglev hashing — permutation tables populate the M-entry lookup table
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Inputs["Per-backend permutation tables"]
        direction TB
        B0["Backend 0<br/>offset = h1(name) mod M<br/>skip   = h2(name) mod (M-1) + 1<br/>perm[j] = (offset + j*skip) mod M"]
        B1["Backend 1<br/>...same construction..."]
        B2["Backend 2<br/>...same construction..."]
    end

    subgraph Populate["Populate phase"]
        direction TB
        P[Round-robin across backends<br/>each takes its next-preferred<br/>permutation slot if empty]
    end

    subgraph Lookup["Lookup table (size M, prime)"]
        direction TB
        T["lookup[0..M-1] -> backend index<br/>M = 65537 (small) / 655373 (large)<br/>5-tuple hash mod M -> O(1) lookup"]
    end

    B0 --> P
    B1 --> P
    B2 --> P
    P --> T
```

*Maglev hashing: each backend's permutation table feeds a single shared lookup table of size M, prime, populated round-robin until full.*

> [!IMPORTANT]
> Consistent hashing does not protect you from hot keys. The classic example is [Discord's hot partition pain on Cassandra](https://discord.com/blog/how-discord-stores-trillions-of-messages): data was hash-partitioned, yet a burst of concurrent reads on one popular channel could still overwhelm the nodes serving that partition. The fix was not a different hash. Discord added data services that coalesce identical in-flight reads (using consistent-hash routing so requests for a channel reach the same instance) and moved to ScyllaDB (72 nodes replacing 177 Cassandra nodes), while noting that hot partitions can still happen there. If your access pattern is skewed, the algorithm alone cannot save you.

### Algorithm decision matrix

| Factor                        | Round robin         | Least connections       | P2C                     | Ring hash              | Maglev hash             |
| ----------------------------- | ------------------- | ----------------------- | ----------------------- | ---------------------- | ----------------------- |
| Request-cost variance         | Low                 | High                    | High                    | Any                    | Any                     |
| Pool size sweet spot          | Any                 | Tens                    | Hundreds+               | Any                    | Hundreds+               |
| State on the proxy            | None                | Per-backend counters    | Per-backend counters    | Hash ring              | Lookup table            |
| Affinity                      | No                  | No                      | No                      | Yes (by key)           | Yes (by key)            |
| Lookup cost                   | $O(1)$              | $O(N)$ or $O(\log N)$   | $O(1)$                  | $O(\log N)$            | $O(1)$                  |
| Disruption on membership      | Low                 | Low                     | Low                     | $\approx K/N$ keys     | Slightly higher than ring; bounded |
| Hot-key resilience            | High (no affinity)  | High                    | High                    | None                   | None                    |

## Health checking

A backend is "healthy" exactly when sending it the next request is the right thing to do. That definition has to cover both the easy cases (process is up, port is open) and the hard ones (database connection pool exhausted, dependency is slow, 5xx rate climbing).

### Active probes

The proxy initiates probes on a schedule:

- **TCP probe.** Open a TCP connection; success on `SYN-ACK` within timeout. Detects port-bound liveness only — the kernel will accept connections even if your application thread is wedged.
- **HTTP probe.** `GET /healthz` and check status, optionally body. The bar is "the endpoint should fail when this instance cannot serve real traffic" — typically a thin check of essential dependencies (DB pool, downstream service tokens) but *not* full transactions, or you turn the probe into a load source.
- **gRPC probe.** [gRPC health checking protocol](https://github.com/grpc/grpc/blob/master/doc/health-checking.md) — `Check` RPC against a `Health` service.

Tunable parameters and their tradeoffs:

| Setting              | Aggressive | Balanced | Conservative |
| -------------------- | ---------- | -------- | ------------ |
| Probe interval       | 2 s        | 5 s      | 30 s         |
| Probe timeout        | 1 s        | 2 s      | 5 s          |
| Unhealthy threshold  | 2          | 3        | 5            |
| Worst-case detection | $\approx$ 5 s | $\approx$ 17 s | $\approx$ 155 s |

Where worst-case detection $\approx$ `interval × unhealthy_threshold + timeout`. Aggressive settings catch failures faster but raise both probe load on backends and the false-positive rate on transient blips. Balance them against your downstream blast radius.

### Passive / outlier detection

Active probes only test the path the proxy chose for them; real users hit different code paths, payload sizes, and dependencies. Passive checks watch *real traffic* and eject backends whose error rate or latency violates a threshold:

- **Envoy outlier detection** ejects hosts based on consecutive 5xx, consecutive gateway failures, or success rate compared to mean ([docs](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/outlier)).
- **HAProxy** uses `observe layer4|layer7` plus `error-limit` and `on-error` to demote servers that fail in real traffic.
- **AWS ALB** runs [Automatic Target Weights anomaly detection](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-target-group-attributes.html) on HTTP 5xx responses and connection failures; with the `weighted_random` algorithm and anomaly mitigation on, it reduces traffic to anomalous targets.

The right pattern is both. Active probes give you fast, predictable failure detection. Passive probes give you anomaly detection — the case where `/healthz` returns 200 but every real request 500s.

### Backend lifecycle

The full state machine of a backend in the pool is more interesting than "healthy / unhealthy":

```mermaid
%% Diagram: Backend lifecycle in a load balancer pool
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Joining
    Joining --> SlowStart: passes N consecutive probes
    SlowStart --> Healthy: ramp window elapsed
    Healthy --> Outlier: passive signal<br/>(5xx rate, latency p99)
    Outlier --> Healthy: ejection time elapsed
    Healthy --> Unhealthy: fails N consecutive probes
    Unhealthy --> SlowStart: passes N consecutive probes
    Healthy --> Draining: deregister / scale-in
    Outlier --> Draining: deregister
    Unhealthy --> Draining: deregister
    Draining --> [*]: drain timeout reached<br/>or in-flight = 0

    note right of SlowStart
        HAProxy: server slowstart=60s
        NGINX Plus: slow_start=60s
        Envoy: slow_start_config
    end note
    note right of Outlier
        Envoy outlier detection
        AWS ALB anomaly mitigation
        Used as passive complement
        to active probes.
    end note
    note right of Draining
        New requests stop.
        Existing connections finish.
        HTTP/2: GOAWAY frame (RFC 9113)
        AWS deregistration_delay default 300s.
    end note
```

*Backend lifecycle in a load balancer: joining, healthy, slow-start, outlier, unhealthy, draining. Active probes drive the green path; passive signals drive the outlier path; deregistration drives drain.*

Three transitions deserve attention:

- **Slow start.** When a backend joins the pool or recovers, routing it traffic at full weight immediately can overwhelm it (cold caches, JIT warmup, lazy connection pools). HAProxy supports `server <name> ... slowstart 60s`, NGINX Plus supports `slow_start=60s`, and Envoy has [SLOW_START LB config](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/slow_start). The weight ramps up from near zero to nominal over the window, blunting the thundering herd.
- **Outlier eviction with recovery.** Outlier detection should be reversible. Permanently ejecting a backend that returned a few 5xx during a deploy turns into a slow-motion outage when you scale down.
- **Drain on deregister.** Removing a backend from the pool should never abort in-flight work. See the next section.

### Connection draining

When you deregister a backend (deploy, scale-in, autoscaler decision), the proxy stops sending it new requests but keeps existing ones flowing until they complete or a drain timeout expires.

For HTTP/1.1, this is mostly a matter of `Connection: close` on the next response and a wait. For HTTP/2 and HTTP/3, drain has protocol-level semantics: the server sends a [`GOAWAY` frame (RFC 9113 §6.8)](https://www.rfc-editor.org/rfc/rfc9113#section-6.8) with `Last-Stream-ID` indicating the highest stream the server will process. The recommended pattern is two `GOAWAY` frames — first with `Last-Stream-ID = 2^31 - 1` and `NO_ERROR` to advertise intent, then after at least one round-trip with the actual `Last-Stream-ID` — so streams created during the in-flight window aren't silently dropped. HTTP/3 uses its own `GOAWAY` frame with similar two-step semantics ([RFC 9114 §5.2](https://www.rfc-editor.org/rfc/rfc9114#section-5.2)).

Concrete defaults in the wild:

- **AWS ELB target groups:** `deregistration_delay.timeout_seconds` defaults to **300 s** and is what you tune for long-running requests ([AWS docs](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/load-balancer-target-groups.html)).
- **Envoy:** `drain_time_s` defaults to **600 s** at the server level; the HTTP connection manager's `drain_timeout` defaults to **5 s** between the two HTTP/2 `GOAWAY` frames ([Envoy: Draining](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/operations/draining)).
- **Kubernetes pod termination:** `terminationGracePeriodSeconds` defaults to **30 s** and bounds the entire drain window. If your drain timeout exceeds the grace period, your pod gets `SIGKILL`ed mid-request.

The footgun: drain timeouts must be at least as long as your longest meaningful request, *and* shorter than the orchestrator's grace period. Mismatches cause silent 502s during every deploy.

> [!WARNING]
> When a recovered backend rejoins the pool, every load balancer simultaneously discovers it and routes traffic to it — a "thundering herd on recovery". Slow start (above) is the proxy-side mitigation. For DNS-level recovery, low TTLs (30–60 s) plus jittered client refresh are the equivalents.

## TLS termination

The TLS posture decision is "where is plaintext allowed?". The three modes:

```mermaid
%% Diagram: Three TLS termination modes at a load balancer
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Terminate["Terminate at LB"]
        direction LR
        CT[Client] -- TLS --> LBT[L7 LB<br/>decrypts]
        LBT -- plaintext HTTP --> BT[Backend]
    end

    subgraph Passthrough["TLS passthrough"]
        direction LR
        CP[Client] -- TLS --> LBP[L4 LB<br/>SNI + 5-tuple<br/>no decrypt]
        LBP -- TLS --> BP[Backend<br/>terminates]
    end

    subgraph Reencrypt["Re-encrypt (TLS bridging)"]
        direction LR
        CR[Client] -- TLS<br/>(public PKI) --> LBR[L7 LB<br/>decrypts + inspects]
        LBR -- TLS<br/>(internal PKI) --> BR[Backend]
    end
```

*TLS termination modes: terminate at LB (plaintext to backend), passthrough (LB never decrypts), and re-encrypt (LB decrypts, then opens a fresh TLS leg to the backend).*

### Terminate at the LB

The LB decrypts client TLS, parses HTTP, and forwards plaintext to backends. This is the modal choice for public web traffic.

- **Pros.** Centralised certificate lifecycle (one place to issue, rotate, monitor); enables every L7 feature; backends offload TLS CPU; the LB can pool persistent connections to backends.
- **Cons.** Plaintext on the internal segment between LB and backend. Acceptable inside trusted networks; not acceptable in zero-trust or PCI-scoped paths.

### Passthrough (TLS forwarded unchanged)

The LB forwards encrypted bytes; the backend completes the handshake and decrypts. The LB can still route on SNI from the ClientHello and on the 5-tuple, but the request body is opaque.

- **Pros.** End-to-end encryption — the LB never sees plaintext. Compliance-friendly. Works for self-managed certificates per backend.
- **Cons.** No request-level routing or transformation. Each backend manages its own certificate. Connection pooling at the LB no longer helps because each TLS session is bound to a specific backend.

This is the canonical L4 TLS pattern for databases, message brokers, and gRPC backends in mTLS-only meshes.

### Re-encrypt (TLS bridging)

The LB terminates client TLS, inspects the request, then opens a *new* TLS connection to the backend (often using internal PKI distinct from the public certificate).

- **Pros.** Full L7 features plus end-to-end encryption (just with a hop). Backends can require client certificates issued by your internal CA.
- **Cons.** A second TLS leg: its handshakes are amortised if upstream connections are reused, but every byte is still decrypted and encrypted again. Two certificate lifecycles to manage.

This is the standard pattern in zero-trust and service-mesh designs (Envoy's [`upstream_tls_context`](https://www.envoyproxy.io/docs/envoy/latest/api-v3/extensions/transport_sockets/tls/v3/tls.proto.html), Istio, Linkerd).

### Picking a posture

| Need                                              | Recommendation                                  |
| ------------------------------------------------- | ----------------------------------------------- |
| L7 features and your internal network is trusted  | Terminate at LB                                 |
| Compliance: LB cannot see plaintext               | Passthrough                                     |
| Internal network untrusted (zero trust, mesh)     | Re-encrypt                                      |
| Lowest LB CPU with L7 features                    | Terminate (single TLS hop)                      |
| Per-tenant or per-service backend certificates    | Re-encrypt with internal PKI                    |

## Session affinity

Affinity is "make request `R+1` from the same client land on the same backend as request `R`". If you do not need that, do not turn it on — affinity actively works against autoscaling, load balancing, and graceful drain.

### When you actually need it

- **WebSocket and Server-Sent Events.** The connection itself is the session; the backend holds upgrade state. The LB must keep the long-lived connection on one backend until it closes.
- **gRPC streaming RPCs.** Same reason — the stream is bound to a single HTTP/2 connection.
- **Sticky in-memory state that you cannot externalise.** Game servers, voice/video sessions, in-memory caches that are too hot to share. Even here, the question is "can I make this stateless?" first.

### Mechanisms

- **Cookie-based.** L7 only. The LB injects (or reads) a cookie identifying the backend. HAProxy: `cookie SERVERID insert indirect nocache`. AWS ALB stickiness uses an LB-managed cookie with TTL.
- **Header-based.** Route on a custom header (`X-Tenant-ID`, `X-Session-ID`). Works well for multi-tenant systems where the routing key is already in the request.
- **Consistent hash on a request attribute.** Hash the client IP, JWT subject, or path component. Survives client churn better than cookies but breaks down behind NAT (everyone behind the corporate proxy hits the same backend) and IPv6 multi-address rotation.
- **5-tuple at L4.** What Maglev and Unimog do natively — the connection sticks to a backend because its addresses and ports map to a table slot deterministically, with connection tracking or daisy chaining covering table changes.

### Why "just enable sticky sessions" usually backfires

| Problem                | Why it hurts                                                                   |
| ---------------------- | ------------------------------------------------------------------------------ |
| Uneven load            | Long-lived sessions concentrate on whichever backend a heavy user landed on.   |
| Failure blast radius   | Backend dies → every session pinned to it loses state.                         |
| Scale-out friction     | New backends only get *new* sessions; existing load doesn't shift.             |
| Drain latency          | Connection drain has to outlast the longest session, not the longest request.  |
| DDoS amplification     | Attackers can pin large numbers of "sessions" to a single backend deliberately.|

| Alternative              | What it costs                                       |
| ------------------------ | --------------------------------------------------- |
| Shared session store (Redis/Memcached) | One network hop per request                  |
| Stateless tokens (JWT, encrypted cookie)| Token size; revocation harder                |
| Client-side storage      | Limited size; client trust assumptions              |
| DB-backed sessions       | Higher latency; DB load                             |

The modern default is "stateless service + shared session store"; reserve true stickiness for protocols where the connection itself carries state.

## Global server load balancing (GSLB)

Before traffic ever reaches a regional L4/L7 tier, **Global Server Load Balancing (GSLB)** — also called Global Traffic Management (GTM) — distributes requests across geographically distributed regions (`Client -> GSLB -> Local LB -> Backend`). Aside from BGP anycast (covered in the Cloudflare pattern below), the common mechanism is **DNS-based GSLB**, sometimes paired with Application Delivery Controllers (ADCs) that bundle traffic steering with TLS acceleration, authentication, and L7 security.

DNS-based routing returns a re-ordered list of regional VIPs (for example via weighted round robin or GeoDNS) with short TTLs so clients spread across regions and fail over quickly. Two DNS constraints show up in practice:

- **Packet size cap.** Traditional 512-byte UDP DNS responses fit only a few dozen `A` records (about 29 for a name like `www.example.com` with compression, fewer with CNAME chains or extra sections), limiting how many endpoints a single lookup can advertise without EDNS0 or TCP.
- **Resolver IP vs. client IP.** Authoritative DNS normally sees the IP of the user's recursive resolver (typically an ISP DNS server) rather than the end user's IP, which skews geographic placement and load balance. Using **EDNS0 End-User Client Subnet (ECS)** mitigates this when both the authoritative provider (e.g., Akamai GTM) and the recursive resolver (e.g., Google Public DNS, OpenDNS) support ECS.

## Production patterns

### Netflix: Zuul 2 and Choice-of-2

In 2018 Netflix reported running more than **80 Zuul 2 clusters** handling **>1 M req/s** as the gateway between the public internet (via AWS ELB) and their backend services ([Open Sourcing Zuul 2](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3)). The interesting decisions:

- **Algorithm.** Zuul 2 abandoned round-robin in favour of "Choice-of-2": pick two random servers, score each on local in-flight requests, server-reported utilization, and recent connection-error rate, and route to the better one. Servers that have not yet responded are held in probation (one in-flight request at a time), and new servers are ramped up over their first 90 seconds ([Rethinking Edge Load Balancing](https://netflixtechblog.com/rethinking-netflixs-edge-load-balancing-695308b5548c)).
- **Async I/O.** Zuul 2 is built on Netty with a non-blocking event loop, which is what lets it hold the very large number of concurrent persistent connections that Netflix's mobile clients open.
- **Local decisions over distributed state.** Zuul deliberately avoids cross-LB state so a single LB's view does not require quorum. Drift is tolerated; consistency is not the goal at the edge.

### Google: Maglev as a software L4

Maglev runs on commodity Linux servers, [announces VIPs to the upstream router over BGP, receives its share of packets via ECMP](https://www.usenix.org/sites/default/files/nsdi16-paper-eisenbud.pdf), and forwards them to backends using the lookup table described above. Three design choices stand out:

- **Share-nothing Maglev instances.** Each Maglev sees a slice of traffic via ECMP; lookup is deterministic from the 5-tuple, so two Maglev instances will pick the same backend for the same flow without coordinating. Add a Maglev, ECMP rebalances, no flow state migration.
- **Connection tracking on top of the lookup.** The lookup table gives the right answer for new connections; per-connection state inside Maglev pins existing flows even when the backend pool changes. The consistent hash is the fallback when that table cannot help, for example after ECMP moves a flow to a different Maglev.
- **L4 only.** All L7 lives behind it, in services such as the [Google Front End (GFE)](https://cloud.google.com/blog/products/gcp/google-cloud-load-balancing-uses-google-frontend-locations-now-public).

### Cloudflare: anycast at the edge, Unimog inside the DC

Cloudflare announces the same anycast prefixes from **330+ cities** ([blog.cloudflare.com/500-tbps-of-capacity](https://blog.cloudflare.com/500-tbps-of-capacity/)) so the Internet's BGP routing delivers each user to the nearest PoP. Inside each PoP, [Unimog](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/) — an XDP/eBPF L4 load balancer — distributes packets across servers using a forwarding table that its control plane generates (adjusting it to server load) and broadcasts to every node, with daisy chaining to keep established connections on their original server. Facebook's [Katran](https://engineering.fb.com/2018/05/22/open-source/open-sourcing-katran-a-scalable-network-load-balancer/) follows the same pattern: BGP-announced VIPs, ECMP from the upstream router, an XDP program in the kernel that hashes the 5-tuple with an extended Maglev hash, backed by per-CPU LRU caches for warm flows.

```mermaid
%% Diagram: Anycast + ECMP — same VIP advertised from many sites; routers spread flows by 5-tuple
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Internet["Internet (BGP — same VIP from N PoPs)"]
        direction LR
        U1["User in EU"]
        U2["User in US"]
        Udots["…(330+ PoPs total)"]
    end

    subgraph PoP_EU["PoP — Frankfurt"]
        direction TB
        BGP_EU["BGP: announce 1.2.3.0/24"]
        R_EU["Edge router<br/>ECMP across LB nodes<br/>(consistent hash on 5-tuple)"]
        LB_EU1["Maglev / Katran / Unimog<br/>node A"]
        LB_EU2["Maglev / Katran / Unimog<br/>node B"]
        BGP_EU --> R_EU
        R_EU --> LB_EU1
        R_EU --> LB_EU2
    end

    subgraph PoP_US["PoP — Ashburn"]
        direction TB
        BGP_US["BGP: announce 1.2.3.0/24"]
        R_US["Edge router<br/>ECMP"]
        LB_US1["LB node A"]
        LB_US2["LB node B"]
        BGP_US --> R_US
        R_US --> LB_US1
        R_US --> LB_US2
    end

    U1 -->|shortest AS path| BGP_EU
    U2 -->|shortest AS path| BGP_US
```

*Anycast + ECMP: many PoPs announce the same VIP via BGP, each PoP's edge router uses ECMP with a consistent 5-tuple hash to fan flows out across LB nodes, and each LB node uses Maglev/Katran/Unimog to pick a backend.*

Two tiers of consistent hashing stack on top of each other: **BGP + ECMP** picks one of the LB nodes inside the PoP that "wins" the user's flow (routers compute a consistent hash over the 5-tuple to keep flows pinned across paths), and **Maglev / Katran / Unimog** then picks the backend. Because every LB node computes the same mapping, a flow that moves to another node after an ECMP change normally reaches the same backend; changing the backend set mainly affects flows whose table slot moved. The trade-off pair:

- **Anycast handles geographic distribution for free**, replacing a global DNS/GSLB layer. Each PoP runs the same stack; there is no single point of failure to the data plane.
- **Anycast TCP is real, but the failure mode is real too.** ECMP rebalancing on link or router events can move an in-flight flow to a different LB node, and backend changes can move a table slot, so edge LBs protect established flows with per-flow state (Maglev's connection table, Katran's LRU cache) or with daisy chaining (Unimog). Across sites, [Wei and Heidemann (IEEE TNSM 2018)](https://ant.isi.edu/~johnh/PAPERS/Wei18a.html), measuring anycast DNS services from more than 9000 vantage points, found about 1% of vantage points anycast-unstable, and TCP flipping in about 0.15% of (vantage point, root letter) combinations, including concrete cases of TCP timeouts.

This pattern is ideal for a global edge network with hundreds of PoPs; it does not generalise to a typical enterprise running in three regions.

### AWS: NLB and ALB

AWS publishes two load balancer products that map cleanly onto the L4/L7 split:

- **Network Load Balancer (NLB).** L4: TCP, UDP, TLS (passed through by a TCP listener or terminated by a TLS listener) and, since November 2025, [QUIC passthrough](https://aws.amazon.com/about-aws/whats-new/2025/11/aws-network-load-balancer-quic-passthrough-mode/). It is [designed to handle tens of millions of requests per second at ultra-low latency](https://aws.amazon.com/blogs/aws/new-network-load-balancer-effortless-scaling-to-millions-of-requests-per-second/). Static IPs per AZ (good for firewall rules and on-prem allowlists). One well-known footgun: when client-IP preservation is **off**, NLB performs source NAT and is bounded by its ephemeral-port range, capping at ~55,000 simultaneous connections per `(NLB IP, target IP, target port)` tuple. The mitigations are to add more targets, more NLB IPs, or turn on client-IP preservation so NLB stops SNATing ([AWS: NLB target groups — connection limits](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/load-balancer-target-groups.html), [AWS: NLB troubleshooting](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/load-balancer-troubleshooting.html)).
- **Application Load Balancer (ALB).** L7. Path/host/header routing, native HTTP/2, WebSocket, gRPC (HTTPS only), connection pooling to targets, OIDC/Cognito authentication and, since November 2025, [JWT verification](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/listener-verify-jwt.html). ALB can be registered as an [NLB target](https://aws.amazon.com/blogs/networking-and-content-delivery/application-load-balancer-type-target-group-for-network-load-balancer/) (since 2021), so you get NLB's static IPs and PrivateLink in front of ALB's L7 features — the "L4 in front of L7" pattern as a managed service.

A common rule of thumb: ALB for HTTP, NLB for everything else and for static-IP requirements.

## Common pitfalls

### Health endpoints that lie

The probe endpoint returns 200 because the process is up, but the database connection pool is exhausted and every real request fails. The fix is to verify the dependencies the request actually needs — usually a thin DB ping plus essential downstream tokens — and to keep the check fast enough to run every 5 s without becoming load. Pair with passive outlier detection so a lying probe doesn't permanently hide the failure.

### Drain timeout shorter than the longest request

Deploys produce 502/503 spikes on every rollout because backends terminate before in-flight requests finish. Set drain (`deregistration_delay`, `drain_time_s`) to cover your longest meaningful request (at the very least the 99th percentile) *and* implement application-level graceful shutdown: stop accepting new work on `SIGTERM`, finish in-flight, then exit. For Kubernetes, make sure `terminationGracePeriodSeconds` exceeds the drain window.

### Sticky sessions without a fallback

A user's cart vanishes when their sticky backend restarts. Either replicate session state to a shared store (and accept the latency), or make the application gracefully re-derive state on a different backend (and accept the UX cost of the occasional re-login). "Sticky and irreplaceable" is not an architecture; it is a future incident.

### DNS TTL too high for failover

A 1 hour TTL means clients keep hitting the dead VIP for up to an hour after failover. Use 30–60 s TTLs for services that need fast DNS-level failover; the extra DNS query volume is negligible compared to the user-visible outage. Better still, do failover inside an anycast prefix or behind an NLB with a static IP so DNS doesn't need to change.

### No overload protection

Health checks pass, but the backend is saturated and every response is slow. Round robin keeps piling on. The fix is layered: per-backend connection limits at the LB ([Envoy `circuit_breakers`](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/circuit_breaking)), latency-based outlier detection (eject when p99 doubles), an algorithm that watches load (P2C, least connections), and load shedding at the application ([Netflix's Service-Level Prioritized Load Shedding](https://netflixtechblog.com/enhancing-netflix-reliability-with-service-level-prioritized-load-shedding-e735e6ce8f7d) is a good starting point).

## Practical takeaways

- **Default to two tiers.** L4 at the edge (NLB / Maglev / Unimog) for raw throughput, stable VIPs, and connection scale; L7 (Envoy / ALB / Zuul / HAProxy / NGINX) behind it for routing, TLS, and policy.
- **Pick the algorithm against the variance, not the brand.** Round robin for uniform requests on small pools, least connections for variable cost on small pools, P2C for big or shared pools, Maglev / ring hash only when you genuinely need affinity.
- **Don't trust an algorithm to fix a hot key.** If your access pattern is skewed, sharding and caching come before hashing.
- **Terminate TLS at the LB unless compliance or zero-trust requires otherwise.** Re-encryption costs CPU on every byte and needs an internal PKI; adopt it when you are ready to run one.
- **Treat drain as a first-class concern.** Keep longest meaningful request < drain timeout < orchestrator grace period. Use HTTP/2 `GOAWAY`. Use slow start on rejoin. Test it.
- **Add passive checks.** Active probes catch port-bound failures; outlier detection catches the lying-200 case. Run both.

## References

- [Maglev: A Fast and Reliable Software Network Load Balancer (Eisenbud et al., NSDI 2016)](https://www.usenix.org/conference/nsdi16/technical-sessions/presentation/eisenbud)
- [Balanced Allocations (Azar, Broder, Karlin, Upfal, SIAM J. Computing 1999)](https://homes.cs.washington.edu/~karlin/papers/AzarBKU99.pdf)
- [The Power of Two Choices in Randomized Load Balancing (Mitzenmacher, thesis, 1996)](https://www.eecs.harvard.edu/~michaelm/postscripts/mythesis.pdf)
- [Envoy: Supported load balancers](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/upstream/load_balancing/load_balancers) and [Envoy: Draining](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/operations/draining)
- [HAProxy 3.3 Configuration Manual](https://docs.haproxy.org/3.3/configuration.html)
- [Netflix: Open Sourcing Zuul 2](https://netflixtechblog.com/open-sourcing-zuul-2-82ea476cb2b3) and [Rethinking Netflix's Edge Load Balancing](https://netflixtechblog.com/rethinking-netflixs-edge-load-balancing-695308b5548c)
- [Cloudflare: Unimog — Cloudflare's edge load balancer](https://blog.cloudflare.com/unimog-cloudflares-edge-load-balancer/)
- [Cloudflare: Load Balancing without Load Balancers](https://blog.cloudflare.com/cloudflares-architecture-eliminating-single-p/)
- [Facebook (Meta): Open-sourcing Katran — a scalable L4 load balancer](https://engineering.fb.com/2018/05/22/open-source/open-sourcing-katran-a-scalable-network-load-balancer/)
- [Lamping & Veach: A Fast, Minimal Memory, Consistent Hash Algorithm (Google, 2014)](https://arxiv.org/abs/1406.2294)
- [Thaler & Ravishankar: A Name-Based Mapping Scheme for Rendezvous (1996)](https://www.eecs.umich.edu/techreports/cse/96/CSE-TR-316-96.pdf)
- [Wei and Heidemann, "Does Anycast Hang up on You (UDP and TCP)?" IEEE TNSM 2018](https://ant.isi.edu/~johnh/PAPERS/Wei18a.html)
- [AWS: New Network Load Balancer — Effortless Scaling](https://aws.amazon.com/blogs/aws/new-network-load-balancer-effortless-scaling-to-millions-of-requests-per-second/) and [AWS NLB CloudWatch metrics](https://docs.aws.amazon.com/elasticloadbalancing/latest/network/load-balancer-cloudwatch-metrics.html)
- [RFC 9113 (HTTP/2) §6.8 — GOAWAY](https://www.rfc-editor.org/rfc/rfc9113#section-6.8)
- [Linux Virtual Server: LVS-DR](https://kb.linuxvirtualserver.org/wiki/LVS/DR) and [HAProxy: DSR mode](https://www.haproxy.com/blog/layer-4-load-balancing-direct-server-return-mode)
- [Discord: How Discord Stores Trillions of Messages](https://discord.com/blog/how-discord-stores-trillions-of-messages)
