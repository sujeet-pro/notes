---
title: Design Netflix Video Streaming
description: "A deep dive into Netflix's streaming architecture — Open Connect CDN, per-title and shot-based encoding, AV1 rollout, adaptive bitrate playback, multi-DRM, and the personalization stack that drives most viewing hours."
date: 2026-09-26
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", architecture, "case-study", media, cdn]
---
# Design Netflix Video Streaming

Netflix ended 2024 with [301.63 million paid memberships](https://about.netflix.com/news/netflix-q4-2024-letter-to-shareholders), [crossed 325 million](https://www.sec.gov/Archives/edgar/data/1065280/000106528026000033/ex991_q425.htm) in Q4 2025, and logged [96 billion viewing hours in H2 2025](https://about.netflix.com/news/what-we-watched-the-second-half-of-2025). Unlike user-generated platforms (YouTube, TikTok), it is a *consumption-first* system: the catalog is finite and known in advance, so the hard problem is not ingest at scale. It is delivering pre-encoded bytes with a fast start, almost no rebuffering, and the best perceptual quality the network path can sustain.

This note follows those bytes: the [Open Connect](https://openconnect.netflix.com/en/) CDN, the [Cosmos](https://netflixtechblog.com/the-netflix-cosmos-platform-35c14d9351ad) encoding pipeline, per-title and shot-based encoding, adaptive bitrate playback, multi-DRM, and the personalization stack that decides what to play and which artwork to show.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Content Preparation"
        INGEST[Studio Masters] --> ANALYSIS[Complexity Analysis<br/>Shot Detection]
        ANALYSIS --> ENCODE[Per-Title Encoding<br/>Multi-codec Ladder]
        ENCODE --> PACKAGE[Packaging<br/>CMAF/HLS/DASH]
    end

    subgraph "Content Distribution"
        PACKAGE --> ORIGIN[(Origin Storage<br/>AWS S3)]
        ORIGIN --> FILL[Fill Pipeline<br/>Proactive Cache]
        FILL --> OCA[Open Connect CDN<br/>1,000+ ISP Partners]
    end

    subgraph "Playback Services"
        API[API Gateway<br/>Zuul] --> PLAYBACK[Playback Service<br/>Manifest + License]
        PLAYBACK --> STEERING[Traffic Steering<br/>OCA Selection]
    end

    subgraph "Client"
        PLAYER[Client Player<br/>ABR Algorithm] --> OCA
        PLAYER <--> PLAYBACK
    end

    subgraph "Personalization"
        REC[Recommendation Engine<br/>PVR Model] --> API
        ARTWORK[Artwork Selection<br/>Contextual Bandits] --> API
    end
```

*Content preparation feeds the Open Connect fill pipeline, which places files on edge appliances ahead of demand. The AWS side authenticates, builds manifests and steers each client to an appliance.*

## Mental model

Three constraints shape almost every decision in Netflix's streaming stack:

1. **Predictable catalog enables proactive caching.** A finite, slowly-changing library lets Netflix populate edge caches *before* anyone presses play, instead of relying on demand-driven cache fills. That is what the [Open Connect](https://openconnect.netflix.com/en/) program is built around.
2. **Quality-per-bit varies by content.** A talking-heads interview compresses dramatically more efficiently than an action sequence at the same perceptual quality. Per-title and per-shot encoding turn that variance into bandwidth savings without losing perceived quality, measured with [VMAF](https://github.com/Netflix/vmaf).
3. **Device fragmentation forces a multi-codec strategy.** An older smart TV may decode only H.264; a recent one can decode [AV1 in hardware](https://netflixtechblog.com/bringing-av1-streaming-to-netflix-members-tvs-b7fc88e42320). Netflix encodes each title in several codecs and serves the best one each device can decode, which is why AV1 [now powers about 30% of Netflix viewing](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80).

Two architectural splits hold the whole stack together:

- **Control plane on AWS, data plane on Open Connect.** API requests, manifests, DRM licenses and personalization run on EC2 and Titus in [a few AWS regions](https://aws.amazon.com/solutions/case-studies/netflix-case-study/). Video bytes are served by Open Connect.
- **Pipeline first, playback second.** Anything that can be precomputed (encoding, popularity prediction, fill placement) runs offline. Online playback is mostly edge fetches plus a thin manifest and license round trip.

## Requirements

### Functional

| Requirement                  | Priority | Notes                                         |
| ---------------------------- | -------- | --------------------------------------------- |
| Adaptive video playback      | Core     | Multiple bitrates and codecs per title        |
| Multi-device support         | Core     | TVs, mobile, tablets, browsers, game consoles |
| Personalized recommendations | Core     | Drives roughly 80% of viewing                 |
| Continue watching            | Core     | Cross-device position sync                    |
| Multiple profiles            | Core     | Per-user personalization                      |
| Offline downloads            | Core     | Mobile viewing without connectivity           |
| Search and browse            | Core     | Full catalog discovery                        |
| Subtitles and audio tracks   | Core     | Multiple languages per title                  |
| DRM protection               | Core     | Content security across all platforms         |
| Parental controls            | Extended | Content filtering by maturity rating          |
| Live streaming               | Extended | Sport and event streaming, recently added     |

### Non-functional targets

| Property               | Target                  | Source / rationale                                                                 |
| ---------------------- | ----------------------- | ---------------------------------------------------------------------------------- |
| Playback availability  | ~99.99%                 | Subscription churn cost; chaos engineering bar                                     |
| Playback start latency | p99 < 2 s               | Design target (industry rule of thumb)                                             |
| Rebuffering ratio      | < 0.1% of playback time | Design target. For scale, AV1 sessions show [45% fewer buffering interruptions](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80) |
| Perceptual quality     | VMAF > 93               | Illustrative design target; Netflix does not publish one threshold                 |
| Edge cache hit rate    | > 95%                   | Design target; every miss travels further, over peering or transit links           |

### Published scale points

| Metric                  | Value                                                  | As of      |
| ----------------------- | ------------------------------------------------------ | ---------- |
| Paid memberships        | 325M+                                                  | Q4 2025    |
| Viewing                 | 96B hours                                              | H2 2025    |
| Live peak               | 65M concurrent streams (Jake Paul v Tyson)             | Nov 2024   |
| ISP partners            | 1,000+ through the Open Connect program                | current    |
| Edge locations          | Close to 1,000                                         | 2016       |
| ASNs                    | AS2906 (Netflix PoPs), AS40027 (appliances inside ISPs) | current    |

An [academic crawl in 2016](https://arxiv.org/abs/1606.05519) mapped 4,669 servers at 256 locations, which gives a feel for the gap between what can be observed from outside and what Netflix counts.

> [!NOTE]
> Daily active users, steady-state evening peak, total encoded storage and total video traffic are not published at useful granularity, so this note does not estimate them. The 65M figure is one live event, not a normal evening.

## Commercial CDN or your own

There are two viable ways to serve the bytes.

### Path A: third-party CDN

**Best when** the catalog is small, the geographic footprint is narrow, traffic is variable, or the team cannot justify dedicated hardware.

- Use a commercial CDN ([Akamai](https://www.akamai.com/), [CloudFront](https://aws.amazon.com/cloudfront/), [Fastly](https://www.fastly.com/), [Cloudflare](https://www.cloudflare.com/)).
- Origin lives in a cloud provider; the CDN handles caching, routing and TLS termination.

**Trade-offs:**

- **Pros:** no infrastructure investment, pay-per-GB pricing that follows usage, instant global reach, vendor handles TLS and certificates.
- **Cons:** per-GB costs become punishing at scale; you share cache capacity with other customers; limited control over placement, eviction and cache keys; harder to ship content-aware optimisation.

This is the sensible default for any service that is not Netflix-sized.

### Path B: custom CDN with ISP embedding

**Best when** the catalog is large and predictable, scale justifies hardware, and streaming quality is a competitive lever.

- Custom appliances, [Open Connect Appliances (OCAs)](https://openconnect.netflix.com/en/appliances/), deployed inside ISP facilities or at internet exchange points (IXPs).
- Proactive, off-peak content distribution from the S3 origin to the appliances.
- After the hardware is paid for, traffic flows over direct peering or stays inside the ISP.

**Trade-offs:**

- **Pros:** very high edge hit rate with proactive fill; single-digit-millisecond latency from appliance to subscriber; low amortised cost at Netflix scale; full control over caching and steering.
- **Cons:** large upfront hardware investment; ISP relationship management is a real organisation; long lead times for new regions; you own the hardware and the on-call.

Google does the equivalent with [Google Global Cache](https://peering.google.com/#/options/google-global-cache) for YouTube, and Meta runs a comparable [Meta Network Appliance programme](https://www.facebook.com/peering/).

### Path comparison

| Factor                | Third-party CDN        | Own CDN (Open Connect)              |
| --------------------- | ---------------------- | ----------------------------------- |
| Setup time            | Hours                  | Months                              |
| Upfront cost          | Low                    | Hardware-heavy                      |
| Marginal cost per GB  | Billed                 | Small once hardware is amortised    |
| Placement control     | Vendor's               | Yours, down to the file and ISP     |
| Filling the cache     | Mostly on demand       | Planned ahead of demand             |
| Operational ownership | Vendor                 | You                                 |

The rest of this note follows **Path B**. It is what makes Netflix's architecture distinctive, and most of the reasoning generalises to any service willing to invest in an edge.

## High-level design

### Component overview

The control plane and data plane are operated as two independent stacks. The split is deliberate — the workloads have different scaling, security, and failure properties, and treating them separately keeps each one tractable.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENTS["Client Apps\nTVs, Mobile, Web, Consoles"]
    GATEWAY["API Gateway\nZuul + Eureka"]
    AUTH["Auth & Profile"]
    PLAYBACK["Playback API\nManifests"]
    LICENSE["License\nDRM Keys"]
    STEERING["Steering\nOCA Selection"]
    PERSONAL["Personalization\nRecs, Artwork, A/B"]
    META[("Metadata\nCassandra")]
    CACHE[("EVCache\nHot Metadata")]

    CLIENTS --> GATEWAY
    GATEWAY --> AUTH
    GATEWAY --> PLAYBACK
    GATEWAY --> PERSONAL
    PLAYBACK --> LICENSE
    PLAYBACK --> STEERING
    PLAYBACK --> CACHE
    META --> CACHE
```

*Control-plane components on AWS: API gateway fronts auth, playback, license, steering, and personalization services; metadata sits in Cassandra fronted by EVCache.*

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Content Pipeline"
        INGEST[Ingest Service]
        ENCODE["Encoding Pipeline\nCosmos Platform"]
        QC["Quality Control\nVMAF Validation"]
    end

    subgraph "Origin Storage"
        ORIGIN[("S3 Origin\nAll Variants")]
    end

    subgraph "Open Connect CDN"
        FILL["Fill Pipeline\nProactive Distribution"]
        OCA["OCA Edge Clusters\nper ISP / IXP"]
    end

    subgraph "Steering"
        STEERING["Steering Service\nOCA Selection"]
    end

    INGEST --> ENCODE --> QC --> ORIGIN
    ORIGIN --> FILL --> OCA
    STEERING --> OCA
```

*Content pipeline and edge delivery: ingest feeds the Cosmos encoding platform, packaged outputs land in S3, the fill pipeline pre-positions files at OCAs, and the steering service tells each client which OCA to use.*

### Control plane and data plane

| Plane         | Where        | Carries                                                                       | Why there                                      |
| ------------- | ------------ | ----------------------------------------------------------------------------- | ---------------------------------------------- |
| Control plane | AWS          | Auth, manifests, DRM licenses, recommendations, A/B tests, billing            | Compute and data heavy, elastic, transactional |
| Data plane    | Open Connect | Video and audio segments, appliance cache management, BGP routes, telemetry   | Bandwidth heavy, latency sensitive             |

This is the most important decision in the system. AWS scales millions of small API requests; Open Connect moves video at volumes Netflix already measured in [tens of terabits per second in 2016](https://about.netflix.com/news/how-netflix-works-with-isps-around-the-globe-to-deliver-a-great-viewing-experience).

### Playback flow at request time

1. **The client requests playback.** The API gateway ([Zuul](https://github.com/Netflix/zuul)) authenticates and routes to the Playback service.
2. **The Playback service builds a manifest**: a device-specific list of streams (codec, resolution, bitrate, audio, subtitles).
3. **The Steering service ranks appliances** and returns a sorted list based on proximity, load and health.
4. **The client acquires a DRM license** from the License service, in parallel with the first segment fetch.
5. **The client fetches segments from the chosen appliance**, with the ABR algorithm picking a quality rung per segment.
6. **Playback continues**, adapting to buffer level and observed throughput.

## Open Connect CDN

### Topology

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Netflix Origin (AWS)"
        S3[(S3 - Encoded Content)]
    end

    subgraph "Internet Exchange Point"
        IXP_OCA[OCA Cluster<br/>High Capacity]
    end

    subgraph "ISP A Network"
        ISP_A_OCA[OCA Cluster<br/>Embedded]
        ISP_A_ROUTER[ISP Router]
    end

    subgraph "ISP B Network"
        ISP_B_OCA[OCA Cluster<br/>Embedded]
        ISP_B_ROUTER[ISP Router]
    end

    subgraph "Subscribers"
        USER_A[User in ISP A]
        USER_B[User in ISP B]
    end

    S3 -->|Off-peak cache fill| IXP_OCA
    IXP_OCA -->|Tier fill| ISP_A_OCA
    IXP_OCA -->|Tier fill| ISP_B_OCA

    USER_A --> ISP_A_ROUTER --> ISP_A_OCA
    USER_B --> ISP_B_ROUTER --> ISP_B_OCA

    USER_A -.->|Title not on local OCA| IXP_OCA
    USER_B -.->|Title not on local OCA| IXP_OCA
```

*Embedded appliances serve most subscriber traffic. IXP clusters cover ISPs without one, and titles a local appliance does not hold. Clients are steered to those directly; S3 feeds appliances, never playback requests.*

### OCA appliance specifications

Netflix currently publishes two OCA hardware tiers on the Open Connect site:[^oca-specs]

| Appliance         | Raw storage  | Operational throughput | Typical use                                      |
| ----------------- | ------------ | ---------------------- | ------------------------------------------------ |
| Storage appliance | up to 120 TB | ~200 Gbps              | High-traffic ISPs that need most of the catalog  |
| Global appliance  | up to 60 TB  | ~80 Gbps               | Smaller ISPs / emerging markets                  |

[^oca-specs]: [Netflix Open Connect Appliances](https://openconnect.netflix.com/en/appliances/). Older appliance lines that you may see described elsewhere are no longer listed.

The per-server throughput frontier has moved a long way:

- **2017:** [serving 100 Gbps from a single OCA](https://netflixtechblog.com/serving-100-gbps-from-an-open-connect-appliance-cdb51dda3b99) with FreeBSD, NGINX, kernel TLS and careful VM and NUMA tuning. With 100% TLS traffic, the post reports about 90 Gbps.
- **2021:** [about 380 Gb/s from a single FreeBSD server](https://people.freebsd.org/~gallatin/talks/euro2021.pdf) (the talk is titled *400Gb/s*) by offloading TLS to the NIC. With software kTLS on the host CPU, memory bandwidth capped it at roughly 240 Gb/s.

The limit is memory traffic, not CPU cycles. 400 Gb/s is 50 GB/s. With software TLS, each byte crosses the memory bus about four times (disk to memory, memory to CPU, ciphertext back to memory, memory to NIC), roughly 200 GB/s. With `sendfile` and TLS in the NIC it crosses twice, and the CPU never reads the payload.

```text title="Reference 2021 single-server config (EuroBSDcon talk)" wrap
CPU:        AMD EPYC 7502P (32-core "Rome")
Memory:     256 GB DDR4-3200 (8 channels)
Storage:    18 x 2 TB Western Digital SN720 NVMe (PCIe Gen3 x4)
Network:    2 x Mellanox ConnectX-6 Dx (PCIe Gen4 x16, 4 x 100 GbE)
OS / WS:    FreeBSD-CURRENT, NGINX
TLS:        Kernel TLS with NIC offload (key enabler for ~380 Gb/s)
```

### Deployment models

**Embedded (inside ISP network):** OCA sits in the ISP's data center. Zero transit cost for the ISP, lowest possible RTT (often 1–5 ms) to subscribers, and the ISP supplies power, space, and connectivity.

**Peering (at an IXP):** OCA cluster sits at an Internet Exchange Point such as [Equinix](https://www.equinix.com/) or [DE-CIX](https://www.de-cix.net/). Serves multiple ISPs via peering. Higher RTT than embedded (roughly 10–50 ms), but no ISP partnership required.

A smaller ISP can peer at an IXP first, and take embedded appliances once its Netflix traffic justifies hardware on premises.

### BGP routing

BGP is how an ISP tells Netflix which clients each appliance may serve: the ISP announces its customer prefixes to each embedded OCA (and to Netflix over peering), and an OCA serves only the prefixes announced to it. The Open Connect partner docs are the source of truth here:[^asn]

```text title="Netflix BGP / ASN layout"
AS2906   Netflix Streaming Services    (peering at Netflix PoPs)
AS40027  Netflix Streaming Services    (embedded OCAs)
AS55095  Netflix Inc (AS-NFLXCORP)     (corporate network, not an OCA ASN)
as-set   AS-NFLX                       (covers all three)
```

[^asn]: [Netflix Open Connect — Network configuration](https://openconnect.zendesk.com/hc/en-us/articles/360035533071-Network-configuration); ASN holder names from [RIPEstat](https://stat.ripe.net/AS55095). When the same prefix is announced with equal AS path length to both peering (AS2906) and an embedded OCA, the OCA is preferred: the peering copy reaches the control plane with one extra hop (`2906 <ISP ASN>`).

The Open Connect control plane in AWS, not the partner's router, ranks appliances with a modified BGP best-path selection. Among appliances that have the title and spare capacity, it prefers:

1. The most-specific route to the client's prefix
2. Then the shortest AS path
3. Then the lowest MED (multi-exit discriminator)
4. Then the geographically closest appliance

### Fill pipeline

Netflix doesn't wait for cache misses. The fill pipeline predicts demand and pre-positions files during off-peak hours.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph INPUT["Inputs (daily)"]
        VIEW["Recent view telemetry"]
        CATALOG["Catalog metadata<br/>per file (codec, resolution)"]
        TOPOLOGY["Cluster topology<br/>and capacity"]
    end

    subgraph PLAN["Planning"]
        POP["File-level popularity model<br/>per region and per OCA cluster"]
        REPL["Replica calculator<br/>more popular -> more copies"]
        MANIFEST["Per-OCA fill manifest"]
        VIEW --> POP
        CATALOG --> POP
        POP --> REPL
        TOPOLOGY --> REPL
        REPL --> MANIFEST
    end

    subgraph TRANSFER["Off-peak fill window, tiered"]
        S3[("S3 origin")]
        MASTER["Fill masters<br/>(a few OCAs per fill cluster)"]
        PEERS["Other OCAs"]
        MANIFEST --> MASTER
        S3 -->|cache fill| MASTER
        MASTER -->|peer and tier fill| PEERS
    end
```

*A popularity model turns view data and catalog metadata into per-appliance manifests. During the off-peak window a few fill masters pull from S3 and the rest copy from other appliances.*

#### Tiered fill

Copying every file from S3 to every appliance would be slow and expensive, so [fill is tiered](https://netflixtechblog.com/netflix-and-fill-c43a32b490c0). Appliances are grouped into *manifest clusters* (which share one or more copies of the catalog) and those into *fill clusters* (which share a region and a popularity feed). The control plane elects a few **fill masters** per title file and answers each appliance's request with a ranked list of sources:

1. **Peer fill:** an appliance in the same manifest cluster or subnet.
2. **Tier fill:** an appliance outside that cluster.
3. **Cache fill:** direct from S3.

Ranking considers whether the source holds the file, whether it can take more fill traffic, and a route cost built from BGP attributes and physical location. Escalation policies set how far an appliance may reach and how long it waits before doing so; masters are allowed to reach further, sooner. Once a master reports that it has the file, its peers can copy from it, and so on outwards. The title counts as live only when enough clusters hold enough copies.

Filling off-peak also helps the disks: writes do not compete with the reads that serve members.

#### File-level popularity

The crucial optimisation came from switching from *title-level* popularity to *file-level* popularity. Not every file for a title is equally popular — the 4K HDR AV1 file is only useful on capable devices, while the 720p H.264 fallback might serve the long tail. By ranking files individually (a change made in 2016), Netflix reports the [same caching efficiency with 50% of the storage](https://netflixtechblog.com/content-popularity-for-open-connect-b86d56f613b).

### Cache performance

Netflix publishes only coarse numbers: [close to 90% of traffic is delivered over direct connections](https://about.netflix.com/news/how-netflix-works-with-isps-around-the-globe-to-deliver-a-great-viewing-experience) with residential ISPs, and where an ISP installs appliances almost all content is served from them. At this scale each extra point of local hit rate keeps a large volume of traffic off the peering and transit links upstream of the appliance.

## Video encoding pipeline

### Cosmos: the platform under everything

Netflix completed migration of its video pipeline from the legacy [Reloaded](https://netflixtechblog.com/the-evolution-of-the-netflix-video-pipeline-43b1cd5dbb1c) system to [Cosmos in September 2023](https://netflixtechblog.com/rebuilding-netflix-video-processing-pipeline-with-microservices-4e5e6310e359). Cosmos is "orchestrated functions as a service" — a media-centric microservice platform built around three subsystems and an asynchronous bus:[^cosmos]

| Component | Role                                                                  |
| --------- | --------------------------------------------------------------------- |
| Optimus   | API layer — maps external requests to internal media business models  |
| Plato     | Workflow orchestration — DAGs / rule-based step modelling             |
| Stratum   | Serverless compute — stateless containers for CPU-heavy work          |
| Timestone | Priority queuing system for asynchronous messaging between the layers |

[^cosmos]: [The Netflix Cosmos Platform](https://netflixtechblog.com/the-netflix-cosmos-platform-35c14d9351ad) and [The Making of VES — the Cosmos microservice for Netflix video encoding](https://netflixtechblog.com/the-making-of-ves-the-cosmos-microservice-for-netflix-video-encoding-946b9b3cd300).

In Netflix's example, a one-hour *Stranger Things* episode was twenty 3-minute chunks under chunk-based encoding; with an average shot length of about four seconds, shot-based encoding processes about 900 shots. Nine hundred tiny jobs suit neither the scheduler nor instances tuned for multi-minute work, so consecutive shots are collated back into chunks of about 3 minutes and encoded independently inside each chunk.[^900-shots]

[^900-shots]: [Optimized shot-based encodes: Now Streaming!](https://netflixtechblog.com/optimized-shot-based-encodes-now-streaming-4b9464204830) — source of the shot counts and of collation.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    MASTER["Studio mezzanine"] --> VIS["VIS<br/>Video inspection"]

    subgraph "Analysis"
        VIS --> CAS["CAS<br/>Complexity analysis"]
        CAS --> LGS["LGS<br/>Ladder generation"]
    end

    subgraph "Encoding and checks"
        LGS --> VES["VES<br/>Chunked encode + assembly"]
        VES --> VVS["VVS<br/>Validation"]
        VES --> VQS["VQS<br/>VMAF scoring"]
    end

    VVS --> PACKAGE["Packaging<br/>HLS / DASH / CMAF"]
    PACKAGE --> S3[("S3 origin")]
    VQS --> DATA["Quality data<br/>and analytics"]
```

*The streaming video services [Netflix describes](https://netflixtechblog.com/rebuilding-netflix-video-processing-pipeline-with-microservices-4e5e6310e359); the arrows are simplified.*

Each stage is its own Cosmos service behind a workflow orchestrator. The complexity analysis service (CAS) calls the encoding service for trial encodes and the quality service for scores, and stores the results. The ladder generation service (LGS) reads them and produces the encoding recipes. Keeping analysis data apart from ladder optimisation means a new optimisation algorithm can be tried without re-analysing the source.

### From fixed ladder to per-shot allocation

The encoding strategy has evolved through three generations, each one trading more CPU for fewer bits at the same perceptual quality.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph FIXED["Fixed ladder (pre-2015)"]
        F1["Same bitrate rungs<br/>for every title"]
        F2["Wasteful on simple content,<br/>starved on complex"]
        F1 --> F2
    end

    subgraph PERTITLE["Per-title (2015)"]
        P1["Trial encodes across<br/>resolutions and QPs"]
        P2["Convex hull becomes<br/>the title's ladder"]
        P1 --> P2
    end

    subgraph SHOT["Shot-based (2018+)"]
        S1["Detect shot boundaries"]
        S2["Allocate bits per shot"]
        S1 --> S2
    end

    FIXED --> PERTITLE --> SHOT
```

*Each generation spends more compute offline to need fewer bits for the same perceived quality.*

#### Per-title encoding (2015)

Introduced in [December 2015](https://netflixtechblog.com/per-title-encode-optimization-7e99442b62a2). For each title, Netflix ran trial encodes at a finite set of resolutions and quantization parameters, interpolated a bitrate-quality curve per resolution, and built the ladder from points close to the **convex hull** over all curves. The hull answers a question a fixed ladder cannot: at a given bitrate, which resolution looks best?

The 2015 work measured quality with PSNR; VMAF had not been published yet, and the post notes that the same analysis works with either.

Examples from the post: *Orange Is the New Black*'s top 1080p rung dropped from **5800 kbps** to **4640 kbps** (20% less at the same quality), while simple animation such as *BoJack Horseman* reached 1080p at a far lower rate.

#### Shot-based encoding / Dynamic Optimizer (2018+)

Per-title still applies one encoding target across a whole title. The [Dynamic Optimizer](https://netflixtechblog.com/dynamic-optimizer-a-perceptual-video-encoding-optimization-framework-e19f1e3a277f) goes further: it splits the source on shot boundaries, encodes each shot at several operating points, and picks the combination that maximises quality for a total bit budget. The shots are then concatenated, with IDR frames aligned to shot boundaries so the result stays decodable.

Reported results:

| Area                      | Result                                                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 4K SDR ([2020](https://netflixtechblog.com/optimized-shot-based-encodes-for-4k-now-streaming-47b516b10bbb))     | Over 100 sample titles, 50% less bitrate for the same quality (BD-rate); average top rung 8 Mbps instead of 16 Mbps |
| HDR ([2023](https://netflixtechblog.com/all-of-netflixs-hdr-video-streaming-is-now-dynamically-optimized-e9e0cb15f2ba)) | Higher quality while the ladder takes 58% of the storage of the fixed ladder; whole catalog done by June 2023 |
| Per codec, vs fixed-QP    | [About 28 to 38% savings](https://netflixtechblog.com/dynamic-optimizer-a-perceptual-video-encoding-optimization-framework-e19f1e3a277f) across H.264, HEVC and VP9 encoders |

The top rung is now set by content. The 4K post shows an animation episode topping out at 1.8 Mbps, and notes that a rare title needs more than the old 16 Mbps ceiling.

### Codec strategy

Netflix encodes each title in multiple codecs and serves the best one each device can decode in hardware. The current line-up:

| Codec        | Compression              | Hardware decode support                             | Encoding cost | Netflix usage |
| ------------ | ------------------------ | --------------------------------------------------- | ------------- | ------------- |
| H.264 (AVC)  | Baseline                 | Practically universal                               | Lowest        | Fallback      |
| H.265 (HEVC) | Much better than H.264   | Apple devices, recent smart TVs                     | Higher        | Apple devices and HDR TVs |
| VP9          | Comparable to HEVC       | Chrome, Firefox, Android, many TVs                  | Higher        | Web and Android |
| AV1          | Better than HEVC and VP9 | Recent TVs, phones and computers, including newer Apple silicon | Highest | [About 30% of viewing, Dec 2025](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80) |

Real savings depend heavily on content and encoder settings, so treat the ordering as firm and any single percentage as not.

Netflix's [December 2025 AV1 update](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80) reports that AV1 streams averaged **+4.3 VMAF over AVC** and **+0.9 VMAF over HEVC** at roughly **one-third less bandwidth**, with **45% fewer buffering interruptions** in AV1 sessions. Since 2023, almost every device submitted for Netflix certification has supported AV1, and Netflix expects AV1 to become the primary delivery codec.

A simplified, illustrative version of the decision at startup:

```python title="codec selection (player side)"
def pick_codec(device):
    if device.supports_hardware("av1"):
        return "av1"
    if device.supports_hardware("vp9"):
        return "vp9"
    if device.supports_hardware("hevc") and device.platform == "apple":
        return "hevc"
    return "h264"
```

> [!IMPORTANT]
> "Supports AV1" almost always means *hardware decode* — software decode of AV1 in a TV main loop melts the CPU and battery. The Android rollout used the [`dav1d`](https://code.videolan.org/videolan/dav1d) software decoder as a stopgap, but TV adoption only became viable once hardware decoders were widespread.

### VMAF: the quality metric that replaced PSNR

[Video Multimethod Assessment Fusion (VMAF)](https://github.com/Netflix/vmaf) was [open-sourced by Netflix in June 2016](https://netflixtechblog.com/toward-a-practical-perceptual-video-quality-metric-653f208b9652), built jointly with USC, IPI/LS2N Nantes, and the UT Austin LIVE lab.

**Components fused via SVM regression:**

- **Visual Information Fidelity (VIF)** at four spatial scales
- **Detail Loss Metric (DLM)**
- **Motion** — average absolute pixel difference between adjacent frames

**Reading a score:** VMAF runs from 0 to 100, and Netflix suggests [mapping it linearly onto the viewer opinion scale](https://netflixtechblog.com/vmaf-the-journey-continues-44b51ee9ed12) used in training (default model, 1080p display at 3× screen height):

| VMAF score | Approximate viewer rating |
| ---------- | ------------------------- |
| 100        | Excellent                 |
| 80         | Good                      |
| 60         | Fair                      |
| 40         | Poor                      |
| 20         | Bad                       |

PSNR is a decent signal-to-noise metric, but it correlates poorly with what humans actually see: film grain looks fine to viewers but tanks PSNR; smoothed/blurred output looks bad to viewers but scores well. VMAF was trained against subjective Mean Opinion Score (MOS) data, which is what made it adoptable as an industry-wide quality target.

## Adaptive bitrate streaming

### Streaming protocols

| Protocol  | Typical use               | Notes                                                                                                        |
| --------- | ------------------------- | ------------------------------------------------------------------------------------------------------------ |
| MPEG-DASH | Most non-Apple devices    | [ISO/IEC 23009-1](https://www.iso.org/standard/89027.html) (6th edition, 2026)                               |
| HLS       | Safari, iOS, Apple TV     | [RFC 8216](https://www.rfc-editor.org/rfc/rfc8216) (Informational, 2017); [`draft-pantos-hls-rfc8216bis`](https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/) is the 2nd-edition draft (rev 22, May 2026; with the RFC Editor) |
| CMAF      | Underlying packaging      | [ISO/IEC 23000-19](https://www.iso.org/standard/85623.html); single fMP4 serves both HLS and DASH            |

Netflix packages to [a subset of CMAF](https://netflixtechblog.com/packaging-award-winning-shows-with-award-winning-technology-c1010594ba39) (Common Media Application Format). CMAF is what lets one set of fragmented MP4 segments serve both HLS and DASH: only the manifest differs in how it describes them. CMAF also defines the *chunk* unit inside a segment — typically ~200 ms inside a ~4 s segment — which is what enables low-latency variants. HLS Low-Latency (`#EXT-X-PART` partial segments) and DASH-LL both publish those chunks as soon as the encoder closes them, instead of waiting for the full segment to land.

### Manifest generation

When a client requests playback, the Playback service generates a *per-device* manifest containing:

- The bitrate ladder filtered to what the device can actually decode and render
- The codec set the device hardware supports
- Audio tracks (languages, formats including spatial audio where supported)
- Subtitle tracks
- DRM information — license server URL, key IDs, robustness level
- A ranked list of OCA URLs from the steering service

A simplified HLS multivariant playlist for an AV1 ladder:

```m3u8 title="HLS multivariant playlist (simplified)"
#EXTM3U
#EXT-X-VERSION:7

#EXT-X-STREAM-INF:BANDWIDTH=12000000,RESOLUTION=3840x2160,CODECS="av01.0.13M.08"
4k-av1/playlist.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=8000000,RESOLUTION=1920x1080,CODECS="av01.0.08M.08"
1080p-av1/playlist.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1280x720,CODECS="av01.0.05M.08"
720p-av1/playlist.m3u8

#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=854x480,CODECS="av01.0.04M.08"
480p-av1/playlist.m3u8
```

### ABR algorithm

Netflix's ABR work is published in pieces. The key paper is [*A Buffer-Based Approach to Rate Adaptation*](https://yuba.stanford.edu/~nickm/papers/sigcomm2014-video.pdf) (Huang et al., SIGCOMM 2014), tested on millions of Netflix users. Its argument: predicting throughput is unreliable, so in steady state choose the rate from **buffer occupancy** alone, and use simple throughput estimates only during startup, while the buffer is still empty. It cut the rebuffer rate by 10 to 20% against Netflix's default algorithm of the time, at a similar average video rate.

Two other baselines are worth knowing: [BOLA](https://arxiv.org/abs/1601.06748) (Spiteri et al., INFOCOM 2016), a near-optimal Lyapunov-based controller that uses only the buffer and ships in dash.js, and [MPC](https://conferences.sigcomm.org/sigcomm/2015/pdf/papers/p325.pdf) (Yin et al., SIGCOMM 2015), which treats ABR as model-predictive control over a short horizon. The state machine below is a generic hybrid design, not Netflix's production controller.

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Startup
    Startup --> Steady: buffer >= 10s
    Startup --> Startup: keep low quality

    Steady --> RampUp: buffer >= target<br/>and throughput stable
    Steady --> Steady: buffer near target
    Steady --> Defensive: buffer < 50% target

    RampUp --> Steady: quality at top safe rung
    RampUp --> Defensive: throughput drops

    Defensive --> Steady: buffer recovers
    Defensive --> Emergency: buffer < 5s

    Emergency --> Defensive: buffer recovers
    Emergency --> Emergency: drop to lowest rung,<br/>switch OCA if available

    note right of Steady
        safe_bitrate = throughput_estimate * safety_margin
        pick highest rung <= safe_bitrate
    end note
```

*Start conservatively, climb when the buffer is healthy, step down when it drops below half the target, and fall to the lowest rung (or switch appliance) when it is nearly empty.*

**Inputs the ABR controller actually consumes:**

- Buffer level (seconds of playable content already downloaded)
- Throughput history (exponential weighted moving average of recent segment download rates)
- Device constraints (memory ceiling, CPU headroom, battery state on mobile)
- Network type (Wi-Fi vs cellular — cellular has tighter caps and harsher tails)

**Sketch of the selection rule:**

```text title="ABR selection (sketch)"
safe_bitrate = throughput_estimate * safety_margin   # safety_margin e.g. 0.7
buffer_factor = buffer_level / target_buffer

if just_rebuffered:
    selected = lowest_rung
elif buffer_factor < 0.5:
    selected = one rung below the highest rung <= safe_bitrate
else:
    selected = highest rung <= safe_bitrate
```

**Startup behaviour:** open at a conservative quality (often 720p or below), fetch the first few segments to fill the buffer past 10 s, then ramp up. Reaching the target rung typically takes 15 – 30 s of healthy network.

> [!TIP]
> Useful guard-rails: a minimum dwell time (~10 s) between rung switches to prevent oscillation, a maximum drop of two rungs per switch under normal conditions, and an emergency drop to the lowest rung if the buffer falls under ~5 s. Tune the thresholds per client.

### Rebuffering prevention

A demanding design target is a rebuffering ratio under 0.1% of playback time. The mechanisms that get there:

| Mechanism              | How it helps                                                   |
| ---------------------- | -------------------------------------------------------------- |
| Proactive quality drop | Drop a rung *before* the buffer empties, not after             |
| Aggressive prefetch    | Keep enough segments buffered to absorb a brief stall          |
| Appliance fallback     | Switch to the next appliance in the steered list if one degrades |
| Conservative startup   | Avoid overcommitting on the first few segments                 |
| A better codec         | Less bandwidth for the same quality leaves more headroom when the network dips |

## DRM and license management

### Multi-DRM strategy

[MPEG Common Encryption (CENC)](https://www.iso.org/standard/68042.html) lets one set of encrypted segments serve several DRM systems: each delivers the content key through its own license, and the device decrypts with whichever DRM the platform exposes:

| DRM       | Vendor    | Devices                    |
| --------- | --------- | -------------------------- |
| Widevine  | Google    | Android, Chrome, smart TVs |
| PlayReady | Microsoft | Windows, Xbox, Edge        |
| FairPlay  | Apple     | iOS, macOS, Safari, tvOS   |

The catch is that CENC defines more than one scheme. FairPlay needs `cbcs` (AES-CBC), while older Widevine and PlayReady clients only handle `cenc` (AES-CTR). Newer ones also take `cbcs` ([Widevine](https://developers.google.com/widevine/drm/overview) on Android 7+, [PlayReady](https://learn.microsoft.com/en-us/playready/packaging/content-encryption-modes) from 4.0), so one `cbcs` set covers modern devices and legacy `cenc`-only clients need a second encrypted copy. The License service sits on top of those differences.

### License acquisition flow

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant P as Player
    participant C as CDM
    participant L as License server
    participant O as OCA

    P->>O: Request init segment
    O-->>P: Init segment with PSSH box
    P->>C: Pass init data (key IDs)
    C-->>P: License request (opaque, signed)
    P->>L: Forward request with session token
    L->>L: Check entitlement
    L-->>P: License (wrapped content keys)
    P->>C: Provide license
    P->>O: Request media segments
    O-->>P: Encrypted segments
    P->>C: Decrypt and decode
```

*The CDM creates the license request and unwraps the keys; the player only carries messages and never sees a content key.*

**What the license protects:**

- **Device attestation** — the CDM proves it is a legitimate, untampered implementation; broken keys get revoked
- **Entitlement check** — the License service verifies the subscription is active for that title
- **Key rotation** — periodic re-keying for long sessions and live content
- **Output protection** — HDCP enforcement on the output port for HD/4K rungs (no HDCP, no high-rung license)

### Offline downloads

1. The client requests a *download* license with a longer expiry, often 7 to 30 days.
2. Segments are downloaded and stored encrypted on the device.
3. When the license expires, playback needs an online renewal.
4. The mobile-only [AVCHi-Mobile and VP9-Mobile encodes](https://netflixtechblog.com/more-efficient-mobile-encodes-for-netflix-downloads-625d7b082909) shrink downloads without giving up quality: in Netflix's 2016 tests they matched AVC Main quality (by VMAF) at about 19% and 36% lower bitrate respectively.

The hard parts of offline are not cryptographic:

- **Storage estimation:** show the file size before the download starts, and let the member pick a quality tier.
- **Partial downloads:** resume cleanly after an interruption.
- **Smart downloads:** fetch the next episode automatically.
- **Stale content:** codec or bitrate changes can invalidate what is already on the device.
- **Expiry UX:** prompt for renewal before the member is on a plane.

## Personalization

### Recommendation architecture

Netflix's published estimate, from the Gomez-Uribe and Hunt paper [*The Netflix Recommender System*](https://dl.acm.org/doi/10.1145/2843948) (ACM TMIS, 2016), is that recommendations drive about **80% of viewing hours** and that personalization and recommendations together save **more than $1B per year** through retention. That is the business case for the whole stack.

The diagram is a generic two-stage recommender, the shape to draw in a design, not a published description of Netflix's system.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Offline Training"
        HISTORY[View History] --> EMBED[Embedding Models<br/>User + Content Vectors]
        CATALOG[Content Metadata] --> EMBED
        EMBED --> INDEX[ANN Index<br/>Candidate Retrieval]
    end

    subgraph "Online Serving"
        REQ[Recommendation Request] --> RETRIEVE[Candidate Retrieval<br/>about 1000 titles]
        RETRIEVE --> RANK[Ranking Models<br/>PVR and others]
        RANK --> DIVERSIFY[Diversification<br/>Row Composition]
        DIVERSIFY --> RESP[Personalized Rows]
    end

    INDEX --> RETRIEVE
```

*Offline jobs train embeddings and build a nearest-neighbour index. Online, retrieval narrows the catalog to about a thousand candidates, ranking orders them, and a final pass composes diverse rows.*

### Algorithm families

| Family                     | Where it shows up                                                                  |
| -------------------------- | ---------------------------------------------------------------------------------- |
| Collaborative filtering    | Long-running baseline — "users like you watched"                                   |
| Content-based              | Cold-start for new titles, taste similarity                                        |
| Matrix factorization       | Latent-factor models for user × title preference                                   |
| Deep learning              | Ranking and sequence models                                                        |
| Personalised Video Ranker  | PVR: orders titles within rows such as genres, per member (one of several rankers) |
| Contextual bandits         | Artwork selection, row ordering — explore vs exploit                               |
| Reinforcement learning     | Long-horizon engagement objectives                                                 |

### Personalised artwork

The thumbnail you see for a title is not necessarily the one your friend sees. Netflix uses [contextual bandits](https://netflixtechblog.com/artwork-personalization-c589f074ad76) to pick one image per impression from a pool of candidates:

- **Context:** features such as titles the member has played, their genres, country and language.
- **Reward:** *take rate*, meaning quality plays divided by impressions. Plays that are quickly abandoned do not count, so the model does not learn clickbait.
- **Exploration:** a controlled share of selections is randomised and logged, which gives unbiased training data at a small cost per member.
- **Offline evaluation:** *replay* estimates how a new policy would have done from that logged data, before it reaches real members.

The pool matters as much as the model: each image has to be engaging and an honest picture of the title.

### A/B testing

Every meaningful change ships behind an experiment. For a design like this, the experimentation platform needs:

- Stable assignment while a member is in many concurrent tests, with conflicting tests kept apart
- Long enough runs to measure *retention*, not only immediate engagement
- Variance reduction (for example CUPED) or surrogate metrics to detect small effects sooner
- Guardrail metrics, so an engagement win that hurts playback quality or churn does not ship

## Frontend / client

### Client architecture

Netflix's TV, mobile, and web clients share the same skeleton:

| Component        | Responsibility                                       |
| ---------------- | ---------------------------------------------------- |
| Manifest parser  | HLS / DASH parsing                                   |
| ABR controller   | Quality selection (the state machine above)          |
| Buffer manager   | Segment scheduling and prefetch                      |
| DRM handler      | License acquisition, key management                  |
| Player core      | Decode, render, audio sync                           |
| Telemetry        | QoE metrics — start time, rebuffer events, quality   |

### Playback start optimisation

A common design target is *first frame in under 2 seconds*. An illustrative budget:

| Phase           | Budget   | Levers used to hit it                        |
| --------------- | -------- | -------------------------------------------- |
| DNS             | < 20 ms  | Resolve CDN domains while the member browses |
| TLS handshake   | < 50 ms  | TLS 1.3, session resumption                  |
| Manifest fetch  | < 100 ms | Prefetch for the title in focus              |
| License fetch   | < 200 ms | Issued in parallel with the first segment    |
| First segment   | < 500 ms | Small initial segments at a lower rung       |
| Decode + render | < 200 ms | Hardware decode                              |

The non-obvious win is doing license acquisition *in parallel* with the first segment fetch, not after it.

## Live is a different pipeline

On-demand assumes every byte exists before anyone asks for it. Live breaks that assumption, and [Netflix's description of its live architecture](https://netflixtechblog.com/behind-the-streams-live-at-netflix-part-1-d23f917c2f40) shows what changes:

| Concern  | On demand                          | Live                                                                  |
| -------- | ---------------------------------- | --------------------------------------------------------------------- |
| Encoding | Offline, compute-heavy, per shot   | Real-time cloud transcoding (AWS Elemental MediaConnect and MediaLive) with a custom packager |
| Origin   | S3, then proactive fill            | A custom Live Origin with strict read and write SLAs                  |
| Segments | Known in advance                   | 2-second segments, a balance of compression, load and latency         |
| Manifest | Describes existing files           | A segment template that maps wall-clock time to URLs, so players do not poll for updates |
| Codecs   | Several, including AV1             | AVC and HEVC (as of mid-2025)                                         |

Open Connect still does the delivery, over HTTPS, so existing devices work and live shares capacity with on-demand. The control plane has its own problem: everyone presses play at the same moment.

## Infrastructure (control plane on AWS)

The main building blocks of the control plane:

| Service           | AWS / Netflix component                          | Purpose                              |
| ----------------- | ------------------------------------------------ | ------------------------------------ |
| API gateway       | [Zuul](https://github.com/Netflix/zuul) + ELB    | Request routing, auth, fan-out       |
| Service discovery | [Eureka](https://github.com/Netflix/eureka)      | Dynamic service registry             |
| Microservices     | EC2 + [Titus](https://netflix.github.io/titus/) (containers) | Hundreds of services           |
| Caching           | [EVCache](https://github.com/Netflix/EVCache) (Memcached) | Hot data, in front of Cassandra |
| Databases         | Cassandra, RDS / MySQL                           | Metadata, profiles, billing          |
| Streaming events  | Kafka, Spark, [Flink](https://flink.apache.org/) | Real-time analytics, ML features     |

> [!NOTE]
> If you are copying this stack with Spring Cloud: [Eureka support remains](https://spring.io/projects/spring-cloud-netflix), but the Ribbon, Hystrix and Zuul 1 modules were [removed in Spring Cloud 2020.0](https://github.com/spring-cloud/spring-cloud-release/wiki/Spring-Cloud-2020.0-Release-Notes). The usual replacements are [Spring Cloud Gateway](https://spring.io/projects/spring-cloud-gateway) and Spring Cloud LoadBalancer.

EVCache runs at extreme scale: a [published account](https://www.infoq.com/articles/netflix-global-cache/) puts it at roughly 200 clusters, 22,000 instances, 400 million operations per second, 2 trillion items and 14.3 PB of data, SSD-backed.

### Resilience and chaos engineering

Netflix popularised chaos engineering as a discipline. The tooling is part of the architecture, not just a process.

| Tool          | Function                                                   |
| ------------- | ---------------------------------------------------------- |
| Chaos Monkey  | Randomly terminates production instances                   |
| Chaos Gorilla | Drops an entire AWS Availability Zone                      |
| Chaos Kong    | Drops an entire AWS Region                                 |
| FIT           | Failure Injection Testing — targeted dependency failure    |

The philosophy is that resilience is a property you can only verify under failure, so the system is failure-tested constantly in production.

### Global architecture

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "AWS US-East"
        API_E[API Services]
        DB_E[(Cassandra)]
    end

    subgraph "AWS US-West"
        API_W[API Services]
        DB_W[(Cassandra)]
    end

    subgraph "AWS EU-West"
        API_EU[API Services]
        DB_EU[(Cassandra)]
    end

    subgraph "Open Connect (Global)"
        OC_NA[North America<br/>OCAs]
        OC_EU[Europe<br/>OCAs]
        OC_APAC[Asia-Pacific<br/>OCAs]
        OC_LATAM[Latin America<br/>OCAs]
    end

    DB_E <-->|Replication| DB_W
    DB_E <-->|Replication| DB_EU

    API_E --> OC_NA
    API_W --> OC_NA
    API_EU --> OC_EU
```

*API services and multi-master Cassandra run in several AWS regions so that traffic can fail over between them. Open Connect is distributed independently.*

## Failure modes worth designing for

Design heuristics for a system like this:

- **OCA hardware failure** → BGP withdraws the route, steering returns the next OCA in the ranked list, the client switches mid-stream. The client should be able to switch OCAs without rebuffering.
- **Encoded variant missing** → manifest validation must catch this before the client sees a 404 mid-segment. A missing 4K variant should silently fall back to the next rung.
- **Encode step fails** → the orchestrator retries that chunk, not the whole title.
- **License service degradation** → clients enter a soft-fail state and continue playing previously-licensed content; new playback fails closed.
- **Huge live event** → the edge must absorb the ramp; the Jake Paul v Tyson fight [peaked at 65 million concurrent streams](https://about.netflix.com/news/60-million-households-tuned-in-live-for-jake-paul-vs-mike-tyson), and a synchronised audience of that size is why live is a *separate* engineering problem from on-demand.

## Practical takeaways

- **Custom CDN economics only flip past a certain scale.** Don't build Open Connect for a 10M-subscriber service; pay Akamai. Build one when the per-GB transit savings dwarf the hardware capex.
- **Proactive caching beats reactive caching when the catalog is predictable.** Netflix's high hit rate is not a smarter LRU; it is a popularity model that pre-positions before anyone presses play.
- **Encode for perceptual quality, not for a fixed bitrate.** The progression from fixed ladder → per-title → shot-based is what unlocked 4K at sane bitrates.
- **Pick your codec based on the device, not the encoder.** AV1 is a clear win on capable hardware; H.264 is still required for the long tail.
- **Separate control plane from data plane.** They have different scaling, failure, and security shapes; treating them as one stack will eventually pin the wrong constraint.
- **Personalization is a load-bearing system, not a UX nicety.** It's worth >$1B/yr in retention; design the infra accordingly.

## References

- [Netflix Open Connect](https://openconnect.netflix.com/en/) — official CDN site
- [Open Connect Appliance specs](https://openconnect.netflix.com/en/appliances/) — current published OCA tiers
- [Open Connect Network Configuration](https://openconnect.zendesk.com/hc/en-us/articles/360035533071-Network-configuration) — ASN / BGP details
- [Per-Title Encode Optimization](https://netflixtechblog.com/per-title-encode-optimization-7e99442b62a2) — Netflix Tech Blog (Dec 2015)
- [Dynamic Optimizer — perceptual video encoding](https://netflixtechblog.com/dynamic-optimizer-a-perceptual-video-encoding-optimization-framework-e19f1e3a277f) — Netflix Tech Blog
- [Optimized shot-based encodes for 4K: Now Streaming](https://netflixtechblog.com/optimized-shot-based-encodes-for-4k-now-streaming-47b516b10bbb) — Netflix Tech Blog (Aug 2020)
- [All of Netflix's HDR Streaming is Dynamically Optimized](https://netflixtechblog.com/all-of-netflixs-hdr-video-streaming-is-now-dynamically-optimized-e9e0cb15f2ba) — Netflix Tech Blog (Jun 2023)
- [AV1 — Now Powering 30% of Netflix Streaming](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80) — Netflix Tech Blog (Dec 2025)
- [Bringing AV1 Streaming to Netflix Members' TVs](https://netflixtechblog.com/bringing-av1-streaming-to-netflix-members-tvs-b7fc88e42320) — Netflix Tech Blog
- [Toward A Practical Perceptual Video Quality Metric (VMAF)](https://netflixtechblog.com/toward-a-practical-perceptual-video-quality-metric-653f208b9652) — Netflix Tech Blog (Jun 2016)
- [Serving 100 Gbps from an Open Connect Appliance](https://netflixtechblog.com/serving-100-gbps-from-an-open-connect-appliance-cdb51dda3b99) — Netflix Tech Blog
- [Serving Netflix Video at 400 Gb/s on FreeBSD](https://people.freebsd.org/~gallatin/talks/euro2021.pdf) — EuroBSDcon 2021
- [Rebuilding Netflix Video Processing Pipeline with Microservices](https://netflixtechblog.com/rebuilding-netflix-video-processing-pipeline-with-microservices-4e5e6310e359) — Netflix Tech Blog (Jan 2024)
- [The Netflix Cosmos Platform](https://netflixtechblog.com/the-netflix-cosmos-platform-35c14d9351ad) — Netflix Tech Blog (Mar 2021)
- [Packaging award-winning shows with award-winning technology](https://netflixtechblog.com/packaging-award-winning-shows-with-award-winning-technology-c1010594ba39) — CMAF at Netflix
- [Netflix and Fill](https://netflixtechblog.com/netflix-and-fill-c43a32b490c0) — Netflix Tech Blog (Aug 2016)
- [Behind the Streams: Three Years of Live at Netflix](https://netflixtechblog.com/behind-the-streams-live-at-netflix-part-1-d23f917c2f40) — Netflix Tech Blog (Jul 2025)
- [Netflix VMAF GitHub](https://github.com/Netflix/vmaf)
- [Netflix EVCache GitHub](https://github.com/Netflix/EVCache)
- [Building a Global Caching System at Netflix (EVCache)](https://www.infoq.com/articles/netflix-global-cache/) — InfoQ
- [Artwork Personalization at Netflix](https://netflixtechblog.com/artwork-personalization-c589f074ad76) — Netflix Tech Blog
- [The Netflix Recommender System (Gomez-Uribe & Hunt, ACM TMIS 2016)](https://dl.acm.org/doi/10.1145/2843948)
- [HLS Specification (RFC 8216, Informational, 2017)](https://www.rfc-editor.org/rfc/rfc8216)
- [HLS 2nd Edition draft (`draft-pantos-hls-rfc8216bis`)](https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/) — IETF Internet-Draft (rev 22, May 2026; with the RFC Editor)
- [DASH Specification (ISO/IEC 23009-1, 6th edition, 2026)](https://www.iso.org/standard/89027.html)
- [CMAF Specification (ISO/IEC 23000-19)](https://www.iso.org/standard/85623.html)
- [A Buffer-Based Approach to Rate Adaptation (Huang et al., SIGCOMM 2014)](https://yuba.stanford.edu/~nickm/papers/sigcomm2014-video.pdf)
- [BOLA: Near-Optimal Bitrate Adaptation for Online Videos (Spiteri et al., INFOCOM 2016)](https://arxiv.org/abs/1601.06748)
- [A Control-Theoretic Approach for Dynamic Adaptive Video Streaming (MPC; Yin et al., SIGCOMM 2015)](https://conferences.sigcomm.org/sigcomm/2015/pdf/papers/p325.pdf)
- [What We Watched — H2 2024](https://about.netflix.com/news/what-we-watched-the-second-half-of-2024) — Netflix Engagement Report
- [60 Million Households Tuned in for Tyson v Paul](https://about.netflix.com/news/60-million-households-tuned-in-live-for-jake-paul-vs-mike-tyson) — Netflix newsroom
