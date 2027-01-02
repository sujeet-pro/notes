---
title: Design Google Maps
description: "System design for a mapping and navigation platform: quadtree vector tiles (MVT), Contraction Hierarchies for sub-millisecond routing on continental road networks, HMM map matching, and graph-neural-network ETA prediction."
date: 2026-09-07
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", "distributed-systems", algorithms, geospatial, routing]
---
# Design Google Maps

A system design for a mapping and navigation platform handling tile-based rendering, real-time routing with traffic awareness, geocoding, and offline maps. The interesting part is not "draw a map and find a path" — it is the gap between a textbook Dijkstra (seconds per query on a continental graph[^bast2015]) and the sub-millisecond response a navigation app actually needs, plus the operational reality of overlaying live traffic on a precomputed hierarchy without rebuilding it from scratch.

[^bast2015]: [Route Planning in Transportation Networks](https://arxiv.org/abs/1504.05140) — Bast, Delling, Goldberg, Müller-Hannemann, Pajor, Sanders, Wagner, Werneck (2015). The canonical survey of speedup techniques for shortest-path queries on road networks; numbers below come from this and follow-up benchmarks.

```mermaid
%% Diagram: High-level architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Clients["Client Layer"]
        Web["Web App"]
        Mobile["Mobile Apps"]
    end

    subgraph Edge["Edge Layer"]
        CDN["CDN (Tile Cache)"]
        LB["Load Balancer"]
    end

    subgraph Services["Application Services"]
        TileService["Tile Service"]
        RoutingService["Routing Service"]
        GeocodingService["Geocoding Service"]
        TrafficService["Traffic Service"]
        SearchService["Search Service"]
    end

    subgraph DataStores["Data Layer"]
        TileStore["Tile Storage<br/>(Object Store)"]
        GraphDB["Road Graph<br/>(CH Index)"]
        GeoIndex["Geo Index<br/>(R-tree/S2)"]
        TrafficDB["Traffic Data<br/>(Time-Series)"]
        POIStore["POI Database"]
    end

    subgraph Ingestion["Data Ingestion"]
        ProbeCollector["Probe Collector"]
        MapUpdates["Map Updates"]
        UserReports["User Reports"]
    end

    Clients --> CDN
    CDN --> LB
    LB --> Services
    Services --> DataStores
    Ingestion --> TrafficDB
    Ingestion --> TileStore
```

*High-level architecture: CDN-cached tiles, specialized services for routing/geocoding/traffic, and multi-source data ingestion.*

## Abstract

A mapping platform is really three loosely-coupled systems wearing one URL:

1. **Map rendering** — a quadtree tile pyramid built on the [Web Mercator projection (EPSG:3857)](https://epsg.io/3857). Zoom 0 is one 256×256 tile covering the world; each zoom doubles the linear resolution[^osm-zoom]. Tiles are static, cacheable, and overwhelmingly read-heavy, so they belong on a CDN with very high hit ratios.

2. **Routing** — plain Dijkstra is in the seconds per query on a continental graph[^bast2015], which is unusable for navigation. Production engines preprocess the road network into a [Contraction Hierarchies](https://en.wikipedia.org/wiki/Contraction_hierarchies) (CH) graph[^geisberger2008] so that query-time work collapses to a bidirectional "upward-only" search; a 2025 benchmark measured OSRM at a 163 µs average query on the 87M-vertex North America graph[^pch2025]. Shortcut weights are sums of road weights, so live traffic cannot simply be multiplied in at query time: engines keep the expensive structural work (a node order or a graph partition) and periodically recompute the weights[^osrm-traffic].

[^osrm-traffic]: [OSRM traffic updates](https://github.com/Project-OSRM/osrm-backend/wiki/Traffic): with CH, speed updates mean re-running `osrm-contract`, which the page says is too slow on big datasets for short update cycles; with Multi-Level Dijkstra they mean the much faster `osrm-customize`. The [OSRM README](https://github.com/Project-OSRM/osrm-backend#quick-start) recommends MLD by default.

3. **ETA prediction** — Google Maps reports that ETAs were already consistently accurate for more than 97 % of trips before its 2020 work with DeepMind; a Graph Neural Network operating on "supersegments" (sequences of adjacent road segments) then cut negative ETA outcomes by up to 50 % in cities like Berlin, Jakarta, São Paulo, Sydney, Tokyo, and Washington D.C.[^deepmind2020][^gnn-eta-2021].

The core trade-off everywhere is **preprocessing time vs. query latency**, and the hidden constraint is **how dynamic the inputs are**. Classic CH wins when both the road graph and its weights are stable; [Customizable Route Planning (CRP)](https://www.microsoft.com/en-us/research/wp-content/uploads/2013/01/crp_web_130724.pdf) wins when the metric itself changes often (driving vs. walking, hourly cost overlays, live traffic).

[^osm-zoom]: [OpenStreetMap zoom levels](https://wiki.openstreetmap.org/wiki/Zoom_levels) — meters per pixel formula `C / 2^(z+8)` with `C` ≈ 40,075,016 m (Earth circumference); 156,543 m/px at zoom 0 at the equator.
[^geisberger2008]: [Contraction Hierarchies: Faster and Simpler Hierarchical Routing in Road Networks](https://link.springer.com/chapter/10.1007/978-3-540-68552-4_24) — Geisberger, Sanders, Schultes, Delling (2008); the original CH paper, evaluated on the Western Europe road network.
[^pch2025]: [Parallel Contraction Hierarchies Can Be Efficient and Scalable](https://arxiv.org/html/2412.18008v3) — Wang et al., ICS 2025. Table 1 reports OSRM (parallel) at 307 s preprocessing and 163 µs average query on the 87M-vertex / 113M-edge North America road graph; their own SPoCH implementation reaches 23 s preprocessing and 93 µs queries on the same graph.
[^deepmind2020]: [Traffic prediction with advanced Graph Neural Networks](https://deepmind.google/blog/traffic-prediction-with-advanced-graph-neural-networks/) — Google DeepMind, 2020-09-03. Source for the "accurate for over 97 % of trips" baseline (no error band is stated) and the accuracy improvement of up to 50 % in named cities.
[^gnn-eta-2021]: [ETA Prediction with Graph Neural Networks in Google Maps](https://arxiv.org/abs/2108.11482) — Derrow-Pinion et al., CIKM 2021; the peer-reviewed companion to the DeepMind blog. Reports >40 % reduction in negative ETA outcomes in cities like Sydney.

## Requirements

### Functional Requirements

| Feature                                   | Priority | In Scope      |
| ----------------------------------------- | -------- | ------------- |
| Map tile rendering                        | Core     | Yes           |
| Turn-by-turn routing                      | Core     | Yes           |
| Real-time traffic                         | Core     | Yes           |
| ETA prediction                            | Core     | Yes           |
| Geocoding (address → coordinates)         | Core     | Yes           |
| Reverse geocoding (coordinates → address) | Core     | Yes           |
| POI search                                | High     | Yes           |
| Place autocomplete                        | High     | Yes           |
| Offline maps                              | High     | Yes           |
| Street View                               | Medium   | Out of scope  |
| Transit routing                           | Medium   | Out of scope  |
| Indoor maps                               | Low      | Out of scope  |

### Non-Functional Requirements

| Requirement              | Target                 | Rationale                                   |
| ------------------------ | ---------------------- | ------------------------------------------- |
| Availability             | 99.99%                 | User-facing, safety-critical for navigation |
| Tile latency             | p99 < 100ms            | Map rendering responsiveness                |
| Routing latency          | p99 < 500ms            | User expectation for route calculation      |
| ETA accuracy             | 97%+ trips within ±10% | Design target for user trust                |
| Offline storage          | < 2GB per region       | Mobile device constraints                   |
| Traffic update frequency | < 2 minutes            | Real-time usefulness                        |

### Scale Estimation

The exact daily numbers are not public; Google has stated that Maps has more than 2 billion monthly active users[^maps-2b]. The estimates below are interview-style back-of-the-envelope, not measured production figures.

**Users (assumed):**

- MAU: ~2 B (publicly stated[^maps-2b]).
- DAU: ~1 B (≈ 50 % of MAU).
- Peak concurrent: ~100 M (≈ 10 % of DAU).

**Tile traffic (estimate):**

- Average session: 50 tile requests (zoom/pan).
- Daily tile requests: 1 B × 50 = 50 B/day.
- Peak RPS: 50 B / 86,400 × 3 ≈ **1.7 M RPS**, almost all absorbed by the CDN.

**Routing traffic (estimate):**

- ~2 routes per DAU per day → 2 B/day ≈ 23 K RPS average, ~70 K RPS peak.

**Storage (order-of-magnitude):**

- Global road network: ~10⁸–10⁹ edges depending on attributes.
- CH index: little beyond the original graph (the original paper reports negative space overhead for distance queries[^geisberger2008]; path unpacking adds some bytes per node); tens of GB for a global dataset, sharded by region.
- Vector tiles: about 5.7 B tiles through z16 (higher zooms are over-zoomed on the client), so under ~200 TB at 30 KB each, and far less after deduplicating empty and ocean tiles.
- Traffic history: 10⁹ segments × one 4-byte aggregate per hour ≈ 35 TB/year.

[^maps-2b]: Sundar Pichai on Alphabet's Q3 2024 earnings call; see [Google Maps now has over 2 billion monthly users](https://9to5google.com/2024/10/29/google-maps-2-billion/) (9to5Google, 2024-10-29). DAU and concurrency estimates here are inferred for capacity-planning purposes only.

## Design Paths

The shortest-path literature offers three practical techniques; pick by how much the graph and the metric move. A *metric* here is the set of edge weights: travel time right now, travel time at night, distance, and so on.

### Path A: Preprocessing-heavy — classic Contraction Hierarchies

**Best when** the road network and its weights change rarely and query latency is the dominant requirement.

- Preprocess offline: order nodes by a "least-important first" heuristic, then iteratively contract them and add shortcut edges that preserve shortest-path distances[^geisberger2008].
- At query time, run bidirectional Dijkstra but only relax edges that go "upward" in the hierarchy. The two searches meet at the highest-importance node on the optimal path.
- To apply traffic, set `edge_weight = base_weight × traffic_multiplier` and **re-run contraction**. Which shortcuts are needed depends on the weights, so patching numbers on the existing shortcuts is not enough and can return routes that are no longer shortest. Reusing the previous node order saves the ordering work; the CRP paper, citing Geisberger et al., puts this at about a minute on a standard server when weights change only slightly[^crp2017].

Trade-offs:

- ✅ Average query times in the hundreds of microseconds on continental graphs (OSRM: 163 µs on North America[^pch2025]).
- ✅ Predictable latency; the search space is tiny compared to plain Dijkstra.
- ❌ Preprocessing takes minutes and must rerun when topology changes (new road segments, permanent closures) and when weights change.
- ❌ An order that works for one metric can be poor for a very different one, such as travel time versus distance[^crp2017].
- ❌ Shortcuts need extra data for path unpacking, although the search structure for distances alone can be smaller than the input graph[^geisberger2008].

**Implemented in**: [OSRM](https://github.com/Project-OSRM/osrm-backend) and [GraphHopper](https://github.com/graphhopper/graphhopper). ([Valhalla](https://github.com/valhalla/valhalla), another popular open-source engine, takes a different route: a tiled hierarchical graph with runtime costing.) Google Maps' exact routing engine is not publicly documented; CH is the default reference point in the academic literature[^bast2015].

### Path B: Customizable — CCH and CRP

**Best when** the metric changes often (live traffic, time-of-day overlays, user preferences) but the topology is stable.

Both split the work into three phases: a slow preprocessing that looks only at topology, a fast *customization* that computes shortcut weights for one metric, and queries.

- **CRP (Customizable Route Planning)** partitions the graph into a multi-level set of cells once, and customization recomputes the shortcuts across each cell. The paper reports about 1 s customization for Europe on 12 cores and queries under 2 ms, handles turn costs, and describes CRP as the core of Bing Maps' routing engine at the time[^crp2017]. OSRM's Multi-Level Dijkstra (MLD) mode is this family.
- **CCH (Customizable Contraction Hierarchies)** keeps the CH query but derives the node order from the shape of the graph alone (nested dissection) and adds every shortcut that any weighting could need. Customization then only updates weights, which its authors do in under a second for Europe on 16 cores[^cch]. [RoutingKit](https://github.com/RoutingKit/RoutingKit) implements it.

Trade-offs against classic CH: weight updates take seconds instead of minutes, at the price of more shortcuts to store and somewhat slower queries. A topology change still means redoing the topology phase.

[^cch]: [Customizable Contraction Hierarchies](https://arxiv.org/abs/1402.0402): Dibbelt, Strasser, Wagner.

### Path C: Goal-directed — ALT (A* + Landmarks + Triangle inequality)

**Best when** roads close or slow down constantly and you cannot afford to recompute a hierarchy.

- Precompute shortest-path distances to and from a small set of landmarks.
- Use the triangle inequality to derive a tight A* heuristic.

Trade-offs: queries stay correct with no recomputation as long as costs only *increase* (jams, closures), because the heuristic remains a lower bound. A new road or a faster speed can break that, so the landmark distances must then be recomputed, which is cheap. Queries are one to two orders of magnitude or more slower than CH, and quality depends heavily on landmark selection[^bast2015].

### Path comparison

| Factor             | CH (Path A)              | CCH / CRP (Path B)               | ALT (Path C)                      |
| :----------------- | :----------------------- | :------------------------------- | :-------------------------------- |
| Typical query time | 100–200 µs               | ~1 ms or less                    | tens of ms                        |
| Preprocessing      | Minutes (continental)    | Slow topology phase, done rarely | Seconds to minutes                |
| Metric updates     | Re-run contraction       | Re-customize in about a second   | None needed if costs only rise    |
| Topology updates   | Full rebuild             | Redo topology phase              | Closures free; new roads need new landmark distances |
| Memory overhead    | Low                      | Moderate                         | High (landmark distances)         |
| Reference users    | OSRM (CH), GraphHopper   | Bing Maps[^crp2017], OSRM (MLD), RoutingKit (CCH) | Mostly research / hybrids |

[^crp2017]: [Customizable Route Planning in Road Networks](https://www.microsoft.com/en-us/research/wp-content/uploads/2013/01/crp_web_130724.pdf) — Delling, Goldberg, Pajor, Werneck (Transportation Science, 2017). The abstract states CRP is "the core of the routing engine currently in use by Bing Maps".

### This article's focus

The routing core here is a **Contraction Hierarchy**, because it shows the interesting trade-off most clearly: sub-millisecond queries on a 10⁸-edge graph bought with offline work. The flavour matters. The requirements ask for traffic no more than 2 minutes stale, and a full CH build of North America takes about 5 minutes even in parallel[^pch2025]. So the live-traffic graph uses **customizable** CH (CCH), whose weights refresh in seconds; classic CH is fine for profiles that change rarely, such as walking and cycling. Path B and C reuse the same surrounding services (tiles, traffic ingestion, geocoding, ETA prediction).

## High-Level Design

### Tile Service

Serves pre-rendered or dynamically generated map tiles using a quadtree addressing scheme.

**Tile addressing (Web Mercator, Slippy Map / XYZ scheme):**

```text
/{z}/{x}/{y}.{format}
```

- `z`: zoom level (0–22).
- `x`: column index, `0` (west) to `2^z − 1` (east).
- `y`: row index, `0` (north) to `2^z − 1` (south) under the OSM/Google "Slippy Map" convention. The older [TMS](https://wiki.osgeo.org/wiki/Tile_Map_Service_Specification) scheme inverts the Y axis — `y_tms = 2^z − 1 − y_xyz` — and is still common in some open-source toolchains. Address every URL template with the convention written next to it; silent flips are a routine source of "everything is upside-down" bugs.

**Zoom Level Properties:**

| Zoom | Tile Count    | Meters/Pixel (Equator) | Use Case       |
| ---- | ------------- | ---------------------- | -------------- |
| 0    | 1             | 156,543 m              | World view     |
| 10   | 1,048,576     | 152.87 m               | City-level     |
| 15   | ~1 billion    | 4.78 m                 | Street-level   |
| 18   | ~69 billion   | 0.60 m                 | Building-level |
| 20   | ~1.1 trillion | 0.15 m                 | Maximum detail |

Each zoom level is a quadtree subdivision of the previous one — every tile splits into four children, which is what makes the addressing scheme cache- and CDN-friendly and lets clients prefetch a parent or sibling tile while a finer one is fetching.

```mermaid
%% Diagram: Quadtree tile pyramid (Web Mercator, EPSG:3857)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Z0["Zoom 0 — 1 tile, ~156,543 m/px"]
        T0["(0,0)"]
    end

    subgraph Z1["Zoom 1 — 4 tiles"]
        T10["(0,0)"]
        T11["(1,0)"]
        T12["(0,1)"]
        T13["(1,1)"]
    end

    subgraph Z2["Zoom 2 — 16 tiles"]
        T20["(0,0)..(3,3)"]
    end

    subgraph Zn["Zoom z — 4^z tiles, m/px = 156,543 / 2^z"]
        Tz["..."]
    end

    T0 --> T10
    T0 --> T11
    T0 --> T12
    T0 --> T13
    T10 --> T20
    T11 --> T20
    T12 --> T20
    T13 --> T20
    T20 --> Tz

    Note["Slippy Map / XYZ: Y grows southward.<br/>TMS: Y grows northward (y_tms = 2^z - 1 - y_xyz)."]
    Tz -.-> Note
```

*Quadtree tile pyramid (Web Mercator, EPSG:3857). Each zoom level quarters every parent tile; tile count grows as 4^z.*

**Vector tiles vs. raster tiles:**

| Aspect  | Raster tiles          | Vector tiles                              |
| ------- | --------------------- | ----------------------------------------- |
| Format  | Pre-rendered PNG/JPEG | Protocol Buffers ([MVT spec][mvt-spec])   |
| Size    | ~10–50 KB at 256 px   | tens of KB compressed (data-dependent)    |
| Styling | Fixed at render time  | Client-side, dynamic                      |
| Scaling | Pixelates             | Resolution-independent (vector math)      |
| Updates | Replace the whole tile | Replace the whole tile; restyling needs no new tiles |

[mvt-spec]: https://github.com/mapbox/vector-tile-spec/blob/master/2.1/README.md

Vector tiles, as defined by the [Mapbox Vector Tile specification][mvt-spec], encode geometry and attributes as Protocol Buffers. Each tile uses an integer coordinate system with a default `extent` of 4,096 units mapping the tile's square dimensions; geometry commands (`MoveTo`, `LineTo`, `ClosePath`) are encoded as varint-packed integers with zig-zag encoding for deltas. Keys and values are deduplicated per layer for compression. Tiles are typically gzip-encoded on the wire.

The practical consequence: a vector tile is small (commonly tens of KB), can be re-themed entirely on the client (dark mode, traffic overlays, language switches), and can be drawn at any subpixel zoom without resampling artifacts. The cost is a GPU-shaped client (WebGL or native) and a more complex parsing pipeline.

### Routing Service

Computes optimal paths on a Contraction Hierarchy whose weights are refreshed from live traffic.

```mermaid
%% Diagram: Contraction Hierarchies offline preprocessing and upward query search
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Offline["Offline Preprocessing"]
        Order["1. Order nodes by importance<br/>(heuristic priority)"]
        Contract["2. Contract low-rank nodes<br/>and add shortcut edges"]
        Order --> Contract
    end

    subgraph Query["Online Bidirectional Search (Upward Only)"]
        direction BT
        S["Source (Local)"] -->|upward| A1["Arterial u"]
        A1 -->|upward / shortcut| H["Meeting Node<br/>(Highway Peak)"]
        T["Target (Local)"] -->|upward| A2["Arterial v"]
        A2 -->|upward / shortcut| H
    end

    Offline --> Query
```

*Contraction Hierarchies: offline preprocessing creates shortcuts; online queries search "upward" in the hierarchy from both ends.*

Nodes are ranked by importance, removed one at a time from least important, and replaced by shortcuts wherever a shortest path ran through them. The [low-level design](#contraction-hierarchies-implementation) covers the ordering heuristic, witness search and query.

**Performance benchmarks (North America, 87M vertices, 113M edges):**

From the *Parallel Contraction Hierarchies* (ICS 2025) benchmark[^pch2025], full preprocessing with no reused order:

| Implementation        | Preprocessing   | Average query |
| :-------------------- | :-------------- | :------------ |
| OSRM (parallel)       | 307 s (~5 min)  | 163 µs        |
| RoutingKit (serial)   | 2,466 s         | 79 µs         |
| PHAST (serial)        | 1,341 s         | 138 µs        |
| SPoCH (parallel)      | 23 s            | 93 µs         |

For reference, plain Dijkstra on a continental graph is in the **seconds** per query[^bast2015]; even a conservative 4 s baseline against 163 µs is roughly a 25,000× speedup, which is why every production routing engine preprocesses.

**Traffic-aware routing:**

Real-time traffic becomes edge weights, followed by a customization pass that recomputes shortcut weights on the fixed node order:

1. Collect probe data (GPS traces from devices).
2. Map-match probes to road segments.
3. Compute segment speeds from probe timestamps.
4. Store travel-time multipliers: `free_flow_speed / actual_speed` (above 1 when congested).
5. On each refresh: `edge_weight = base_weight × traffic_multiplier`, customize, and swap in the new weights atomically.

Queries stay sub-millisecond; traffic freshness is bounded by the aggregation window plus the customization time.

```mermaid
%% Diagram: Routing query data flow (CCH + live traffic)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client
    participant API as API Gateway
    participant Snap as Snapper (spatial index)
    participant Router as Routing Service
    participant Graph as Routing graph (in RAM)
    participant Traffic as Traffic Store (TSDB)

    Note over Graph,Traffic: Background refresh, outside the request path
    Traffic->>Graph: travel-time multipliers (1–5 min window)
    Graph->>Graph: customize shortcut weights, publish new version

    Client->>API: POST /routes {origin, destination, departure_time}
    API->>Snap: snap origin and destination
    Snap-->>API: nearest road segments
    API->>Router: route(segments, departure_time)

    Router->>Graph: bidirectional upward search on the latest weights
    Router->>Router: meet at top node, unpack shortcuts
    Router-->>API: polyline + per-step ETAs
    API-->>Client: route(s) + duration_in_traffic
```

*Routing query data flow: traffic is folded into shortcut weights in the background; each request searches the latest published version and never waits on a refresh.*

A single set of weights describes *now*. A `departure_time` hours ahead needs a metric built from historical speeds (or a time-dependent hierarchy), and on long routes conditions change while you drive. The ETA model below absorbs part of that.

### Turn costs and restrictions

A graph with one node per intersection cannot say "no left turn here", or charge 15 seconds for turning across traffic, and a router that ignores this produces routes nobody can drive. Two common representations:

- **Expanded (edge-based) graph**: road segments become nodes and each permitted turn becomes an edge carrying its cost. Banned turns are simply absent. It works with any speed-up technique, but the graph grows.
- **Turn tables**: keep one node per intersection and attach a `p × q` matrix (incoming × outgoing roads) of turn costs. The CRP paper uses this compact form and stores each distinct table once, since many intersections look alike[^crp2017].

Turn costs are not a detail to bolt on later: the same authors note that even moderate U-turn costs make some speed-up techniques impractical. Restrictions that span several junctions ("if you turned right here, you may not take the left exit just ahead") need the graph expanded locally.

### Traffic Service

Collects, processes, and serves real-time traffic data.

**Data Sources:**

| Source               | Quality  | Latency   | Coverage          |
| -------------------- | -------- | --------- | ----------------- |
| GPS probes (mobile)  | Medium   | Real-time | High (urban)      |
| Connected cars (OEM) | High     | Real-time | Growing           |
| Road sensors         | High     | Real-time | Limited           |
| User reports         | Variable | Real-time | Incident-specific |
| Historical patterns  | N/A      | N/A       | Baseline          |

**Floating Car Data (FCD) Pipeline:**

```text
Probe → Map Matching → Segment Assignment → Speed Aggregation → Traffic State
```

1. **Probe ingestion**: Timestamped (lat, lon, speed) tuples
2. **Map matching**: Hidden Markov Model assigns probes to road segments
3. **Aggregation**: Window-based speed averaging (2-5 minute windows)
4. **Traffic state**: Free flow / Light / Moderate / Heavy / Standstill

**ETA prediction with Graph Neural Networks:**

Google Maps' work with DeepMind, peer-reviewed at CIKM 2021[^gnn-eta-2021] and described in the [DeepMind blog post][deepmind-blog]:

- **Supersegments** are sequences of adjacent road segments that experience correlated traffic — built dynamically by a route analyzer rather than statically per-region.
- **Graph structure**: nodes are road segments, edges are connectivity within a supersegment; one shared GNN model processes each supersegment.
- **Features**: real-time speeds, historical speeds bucketed by day-of-week and time-of-day, segment metadata.
- **Output**: predicted travel time per supersegment; the route's ETA is the sum.

[deepmind-blog]: https://deepmind.google/blog/traffic-prediction-with-advanced-graph-neural-networks/

Reported results:

- The Google Maps baseline (before the GNN rollout) was already consistently accurate for **>97 % of trips**[^deepmind2020] — the GNN's job is to attack the long tail of bad ETAs, not the median.
- The GNN model produced **up to ~50 % reduction in "negative ETA outcomes"** (cases where the ETA error exceeded a set threshold) in cities including Berlin, Jakarta, São Paulo, Sydney, Tokyo, and Washington D.C.[^deepmind2020]
- The CIKM paper reports a **>40 % reduction in negative ETA outcomes specifically in Sydney**[^gnn-eta-2021]; the "up to 50 %" figure is from the broader DeepMind blog announcement and varies by city.

### Geocoding Service

Converts between addresses and coordinates.

**Forward Geocoding Pipeline:**

```text
Input: "1600 Amphitheatre Parkway, Mountain View, CA"
  ↓
Address Parsing (libpostal): {street: "1600 Amphitheatre Parkway", city: "Mountain View", state: "CA"}
  ↓
Normalization: Expand abbreviations, standardize format
  ↓
Candidate Generation: Query the address text index, biased by map viewport or user location
  ↓
Scoring: Rank by text similarity, location confidence
  ↓
Output: {lat: 37.4220, lng: -122.0841, confidence: 0.98}
```

**Reverse Geocoding:**

Given (lat, lon), find the nearest address:

1. Query R-tree/S2 index for nearby address points
2. Interpolate street address from road segment data
3. Return formatted address with administrative hierarchy

### Spatial Indexing

Pick by query shape, not by hype:

| Index                        | Cell shape       | Hierarchy                  | Encoding                    | Strongest for                                                         |
| :--------------------------- | :--------------- | :------------------------- | :-------------------------- | :-------------------------------------------------------------------- |
| **R-tree** (PostGIS)         | Bounding boxes   | Balanced tree              | Page-sized nodes            | Range / window queries on heterogeneous geometries.                   |
| **Quadtree**                 | Square quadrants | Strict 4-way               | Recursive `(x, y, z)`       | Tile-aligned lookups; the same scheme that backs the rendering tiles. |
| **Geohash**[^geohash]        | Lat/lon rectangles | Strict, prefix-decoded   | Base-32 string, Z-order curve | Cheap prefix queries in plain key/value stores; databases like Redis and Elasticsearch ship native support. |
| **[Google S2][s2-hier]**     | Quadrilateral cells on cube faces | Strict 31 levels (0–30) | 64-bit integer, Hilbert curve | Global-scale point and region indexing where locality and arbitrary polygon coverage matter. |
| **[Uber H3][h3-cmp]**        | Hexagons on icosahedron faces | Approximate (children not fully contained) | 64-bit integer, no global Hilbert curve | Aggregations / heatmaps where uniform neighbor distance matters more than strict containment. |

[^geohash]: Geohash is a Z-order (Morton) curve over a flat lat/lon grid. It is simple and prefix-friendly but cell area distorts heavily at high latitudes, and two physically adjacent points can land on completely different prefixes when they straddle a cell boundary.

[s2-hier]: https://s2geometry.io/devguide/s2cell_hierarchy.html
[h3-cmp]: https://h3geo.org/docs/comparisons/s2/

Trade-offs that actually drive the choice:

- **Cell-area uniformity.** Hexagons (H3) give every neighbor the same center distance, where square cells have two (edge and diagonal). S2 uses a quadratic projection adjustment to keep cell areas reasonably even, though cells at one level still differ by up to about 2×[^s2-stats]; geohash rectangles get noticeably skinnier toward the poles.
- **Hierarchy semantics.** S2 and geohash are *strict* hierarchies — every child cell is fully contained in its parent, which makes cell-prefix containment queries trivial. H3's parent/child relationship is *approximate* — a child hexagon can poke outside its parent — so containment queries need a small fudge buffer[^h3-vs-s2].
- **Locality.** S2's Hilbert curve keeps spatially close cells close in the 1-D ID, which makes range scans on a normal B-tree behave like spatial scans[^s2-cells]. H3 has no global space-filling curve.
- **Tooling.** Geohash is supported almost everywhere out of the box. S2 underpins Google's geographic database[^s2-blog], MongoDB's `2dsphere` indexes[^mongo-s2] and CockroachDB's spatial indexes[^crdb-s2]. H3 came out of Uber and is a common choice for ride-hailing-style aggregations.

[^s2-cells]: [S2 cells overview](https://s2geometry.io/devguide/s2cell_hierarchy.html) — six face cells at level 0, recursively subdivided into four children up to level 30 (≈ 0.7 cm² cells); cell IDs are encoded along a single Hilbert curve that spans all six faces for locality.
[^s2-stats]: [S2 cell statistics](https://s2geometry.io/resources/s2cell_statistics): minimum and maximum cell area at each level.
[^h3-vs-s2]: [S2 vs. H3](https://h3geo.org/docs/comparisons/s2/) — Uber's own comparison: H3 trades strict containment for hexagonal neighbor uniformity and is intentionally not a strict hierarchy.
[^s2-blog]: [Announcing the S2 library: geometry on the sphere](https://opensource.googleblog.com/2017/12/announcing-s2-library-geometry-on-sphere.html) — Google open-source blog, 2017. Describes S2 as the core geometric library on which Google's global geographic database is built.
[^mongo-s2]: [`geoparser.cpp`](https://github.com/mongodb/mongo/blob/master/src/mongo/db/geo/geoparser.cpp) — MongoDB server source, which parses spherical geometry into S2 types.
[^crdb-s2]: [Spatial indexes](https://www.cockroachlabs.com/docs/stable/spatial-indexes) — CockroachDB documentation.

Google built its geographic database on S2[^s2-blog]. Its strict hierarchy + Hilbert-curve locality is what makes cell-ID `BETWEEN` scans behave like spatial range scans on standard storage engines.

```mermaid
%% Diagram: Choosing a geo-index by query shape and constraints
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["What is the dominant query?"]) --> Q1{"Range / window query<br/>over heterogeneous geometries<br/>(polygons, lines, points)?"}
    Q1 -- yes --> Rtree["R-tree<br/>(PostGIS GIST)<br/>bounding-box index;<br/>handles arbitrary shapes."]
    Q1 -- no --> Q2{"Tile-aligned lookup<br/>or 4-way subdivision<br/>tied to map tiles?"}

    Q2 -- yes --> Quad["Quadtree<br/>same scheme as the<br/>rendering tile pyramid;<br/>cheap (x, y, z) keys."]
    Q2 -- no --> Q3{"Need a strict hierarchy<br/>(child fully inside parent)<br/>and locality on a B-tree?"}

    Q3 -- yes --> Q3a{"Plain key/value store<br/>only (Redis, ES, etc.)<br/>and accept latitude<br/>area distortion?"}
    Q3a -- yes --> Geohash["Geohash<br/>base-32 prefix string,<br/>Z-order curve;<br/>supported almost everywhere."]
    Q3a -- no --> S2["S2<br/>quadrilateral cells on cube,<br/>Hilbert curve, 64-bit ID;<br/>used by Google's geo database,<br/>MongoDB 2dsphere, CockroachDB."]

    Q3 -- no --> Q4{"Aggregations / heatmaps<br/>where uniform neighbor<br/>distance matters more than<br/>strict containment?"}
    Q4 -- yes --> H3["H3<br/>hexagons on icosahedron,<br/>uniform neighbor distance;<br/>from Uber."]
    Q4 -- no --> S2
```

*Geo-index decision tree by query shape: R-tree (windows), quadtree (tile-aligned), geohash (KV prefix), S2 (strict hierarchy + Hilbert-curve locality), H3 (hex aggregations).*

### Search Service (POI and Autocomplete)

**Place Autocomplete Data Structures:**

| Structure           | Lookup Time | Space  | Best For                |
| ------------------- | ----------- | ------ | ----------------------- |
| Trie                | O(m)        | High   | Exact prefix match      |
| Ternary Search Tree | O(m)        | Medium | Space-efficient prefix  |
| Pruning Radix Trie  | O(m)        | Low    | Production autocomplete |

Where m = query length. Lookup is the easy part: autocomplete needs the *best* k completions of a prefix, not all of them. Either cache the top k at each node, or, as a pruning radix trie does, store the best score in each subtree and skip branches that cannot beat the current k-th result.

**Ranking Signals:**

- Text relevance (edit distance, prefix match)
- Popularity (visit frequency)
- Recency (user's recent searches)
- Proximity (distance from user's location)
- Category match (restaurants, gas stations)

## API Design

### Tile API

**Endpoint:** `GET /tiles/{z}/{x}/{y}.{format}`

**Path Parameters:**

- `z`: Zoom level (0-22)
- `x`: Tile column
- `y`: Tile row
- `format`: `png`, `mvt` (vector), `pbf`

**Response Headers:**

```http
Content-Type: image/png | application/vnd.mapbox-vector-tile
Cache-Control: public, max-age=86400
ETag: "abc123"
```

**Response:** Binary tile data

**Caching Strategy:**

- CDN cache: tiered by zoom, from 30 days (low zooms) to 1 day (street level); see CDN Architecture
- Client cache: ETag-based conditional requests
- Cache hit rate target: > 95%

### Routing API

**Endpoint:** `POST /routes`

**Request:**

```json
{
  "origin": { "lat": 37.422, "lng": -122.0841 },
  "destination": { "lat": 37.7749, "lng": -122.4194 },
  "waypoints": [{ "lat": 37.5585, "lng": -122.2711 }],
  "mode": "driving",
  "departure_time": "2024-01-15T08:00:00Z",
  "alternatives": true,
  "traffic_model": "best_guess"
}
```

**Response:**

```jsonc
{
  "routes": [
    {
      "legs": [
        {
          "distance": {"value": 45000, "text": "45 km"},
          "duration": {"value": 2700, "text": "45 min"},
          "duration_in_traffic": {"value": 3300, "text": "55 min"},
          "steps": [
            {
              "instruction": "Head north on Amphitheatre Pkwy",
              "distance": {"value": 500, "text": "500 m"},
              "duration": {"value": 60, "text": "1 min"},
              "polyline": "encoded_polyline_string",
              "maneuver": "turn-right"
            }
          ]
        }
      ],
      "overview_polyline": "encoded_polyline_string",
      "bounds": {"northeast": {...}, "southwest": {...}},
      "warnings": ["Route includes toll roads"]
    }
  ]
}
```

**Error Responses:**

- `400 Bad Request`: Invalid coordinates, missing required fields
- `404 Not Found`: No route found (disconnected points)
- `429 Too Many Requests`: Rate limit exceeded

**Rate Limits:** 1000 requests/minute per API key

### Geocoding API

**Forward Geocoding:**

`GET /geocode?address={address}&bounds={sw_lat,sw_lng,ne_lat,ne_lng}`

**Response:**

```jsonc
{
  "results": [
    {
      "formatted_address": "1600 Amphitheatre Parkway, Mountain View, CA 94043",
      "geometry": {
        "location": {"lat": 37.4220, "lng": -122.0841},
        "location_type": "ROOFTOP",
        "viewport": {...}
      },
      "address_components": [
        {"long_name": "1600", "types": ["street_number"]},
        {"long_name": "Amphitheatre Parkway", "types": ["route"]}
      ],
      "place_id": "ChIJ..."
    }
  ]
}
```

**Reverse Geocoding:**

`GET /geocode?latlng={lat},{lng}`

### Place Autocomplete API

**Endpoint:** `GET /places/autocomplete?input={query}&location={lat},{lng}&radius={meters}`

**Response:**

```json
{
  "predictions": [
    {
      "description": "Googleplex, Mountain View, CA",
      "place_id": "ChIJ...",
      "structured_formatting": {
        "main_text": "Googleplex",
        "secondary_text": "Mountain View, CA"
      },
      "distance_meters": 1200
    }
  ]
}
```

**Debouncing:** Client should debounce requests (300ms) to reduce API calls during typing.

## Data Modeling

### Road Graph Schema

**Primary Store:** Custom binary format for in-memory graph processing

```text
Node:
  - id: uint64
  - lat: int32          // degrees × 1e7 (~1 cm); float32 is only good to ~1-2 m
  - lon: int32
  - ch_level: uint16  // Contraction hierarchy level

Edge:
  - source: uint64
  - target: uint64
  - distance: uint32  // meters
  - duration: uint32  // deciseconds, free flow (whole seconds round short segments away)
  - road_class: uint8 // motorway, primary, secondary, etc.
  - is_shortcut: bool
  - shortcut_middle: uint64  // For path unpacking
```

**Storage:**

- Held uncompressed in memory (or memory-mapped) for serving
- Compressed (e.g. LZ4) for distribution and cold storage
- Sharded by geographic region (continent-level)

### Tile Metadata Schema

**Primary Store:** Object storage (S3-compatible) with key-value index

```text
Key: {layer}/{z}/{x}/{y}
Value: {
  tile_data: bytes,
  etag: string,
  generated_at: timestamp,
  source_version: string
}
```

**Tile Generation Pipeline:**

1. Raw map data (OpenStreetMap format)
2. Feature extraction and simplification per zoom level
3. Vector tile encoding (Mapbox Vector Tile spec)
4. Compression (gzip)
5. Upload to object storage

### Traffic Data Schema

**Primary Store:** Time-series database (InfluxDB, TimescaleDB, or custom)

```sql
CREATE TABLE traffic_observations (
  segment_id BIGINT NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL,
  speed_kmh SMALLINT,
  probe_count SMALLINT,
  confidence REAL
);

-- Hypertable for time-series performance
SELECT create_hypertable('traffic_observations', 'timestamp');

-- Index for real-time lookups
CREATE INDEX idx_traffic_segment_time
ON traffic_observations(segment_id, timestamp DESC);
```

**Retention:**

- Raw observations: 7 days
- Hourly aggregates: 1 year
- Daily patterns: 5 years

### POI Schema

**Primary Store:** PostgreSQL with PostGIS extension

```sql
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE places (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  location GEOGRAPHY(POINT, 4326) NOT NULL,
  category VARCHAR(50),
  address_components JSONB,
  popularity_score REAL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX idx_places_location ON places USING GIST(location);
CREATE INDEX idx_places_category ON places(category);
CREATE INDEX idx_places_name_trgm ON places USING GIN(name gin_trgm_ops);
```

### Database Selection Matrix

| Data Type           | Store                | Rationale                                 |
| ------------------- | -------------------- | ----------------------------------------- |
| Road graph          | Binary file in RAM   | O(1) access, no serialization overhead    |
| Tiles               | Object storage + CDN | Static content, high read volume          |
| Traffic (real-time) | Time-series DB       | Time-windowed queries, retention policies |
| Places/POI          | PostgreSQL + PostGIS | Spatial queries, full-text search         |
| User data           | PostgreSQL           | ACID, relational queries                  |
| Search index        | Elasticsearch        | Full-text, autocomplete, facets           |

## Low-Level Design

### Contraction Hierarchies Implementation

```mermaid
%% Diagram: Contraction order and priority
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Preprocessing
        A["Original Graph"] --> B["Compute Node Order"]
        B --> C["For each node (low to high):"]
        C --> D["Remove node"]
        D --> E["Add shortcuts if needed"]
        E --> F["Record CH level"]
        F --> C
    end

    subgraph NodeOrdering
        G["Edge Difference:<br/>shortcuts_added - edges_removed"]
        H["Contraction Depth:<br/>max level of neighbors"]
        I["Original Edges:<br/>hidden inside new shortcuts"]
        G --> J["Priority Score"]
        H --> J
        I --> J
    end
```

*Node ordering determines preprocessing quality. Lower priority = contracted earlier.*

**Node Ordering Heuristic:**

```text
priority(v) = edge_difference(v)
            + contract_depth(v)
            + original_edges(v)
```

Where:

- `edge_difference`: shortcuts that would be added minus edges removed
- `contract_depth`: depth of the hierarchy already built below `v`, which keeps contraction spread evenly
- `original_edges`: how many original road edges the new shortcuts would stand for, which penalises very long shortcuts

Real implementations weight these terms. Contracting a node changes its neighbours' priorities, so they use lazy updates: pop the minimum, recompute it, and push it back if it is no longer the smallest.

**Witness Search:**

Before adding a shortcut u→w (through v), check if a shorter path u→w exists without v:

```text
shortcut_needed = (d(u,v) + d(v,w)) < witness_search(u, w, excluding v)
```

Witness search is a bounded Dijkstra: it stops once distances exceed the proposed shortcut length, and usually also after a fixed number of settled nodes. Giving up early is safe, since it only adds a shortcut that was not needed.

**Query Algorithm:**

```python
def ch_query(source, target):
    # Bidirectional Dijkstra, only edges leading to higher-ranked nodes.
    # The backward search follows edges in reverse (the graph is directed).
    forward = dijkstra_upward(source, graph)
    backward = dijkstra_upward(target, reverse(graph))

    # Find best meeting point
    best_dist = infinity
    meeting_node = None
    for node in forward.visited ∩ backward.visited:
        dist = forward.dist[node] + backward.dist[node]
        if dist < best_dist:
            best_dist = dist
            meeting_node = node

    # Unpack shortcuts recursively
    return unpack_path(forward.parents, meeting_node, backward.parents)
```

In practice the two searches run interleaved, and each stops once its smallest queued distance is at least `best_dist`.

**Why "upward" only works:**

The hierarchy ensures that for any shortest path, there exists a path in the CH graph that only goes up (in CH level) from source, meets at some top node, then only goes up (reversed = down in original) to target. This dramatically prunes the search space.

### Map matching algorithm

Map matching assigns noisy, potentially sparse GPS probes to specific road segments. The reference algorithm is the Hidden Markov Model (HMM) approach by Newson and Krumm[^newson2009]:

- **Hidden states**: candidate road segments near each GPS observation.
- **Observations**: the GPS lat/lon (and sometimes heading and speed) at each timestep.
- **Emission probability**: a Gaussian centered on the candidate segment's projection of the GPS point — `P(z | r) ∝ exp(−d² / (2σ_z²))` where `d` is the perpendicular distance and `σ_z` is the GPS error (Newson uses 4.07 m on the dataset they collected).
- **Transition probability**: an exponential of the difference between great-circle distance and shortest-path routing distance between consecutive candidates — penalises sequences that would require teleportation.

```mermaid
%% Diagram: HMM map matching for GPS probes
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Observations["GPS observations"]
        Z1["z1"]
        Z2["z2"]
        Z3["z3"]
    end

    subgraph Candidates["Candidate road segments (within ~200 m)"]
        S1a["seg A"]
        S1b["seg B"]
        S2a["seg A"]
        S2b["seg B"]
        S2c["seg C"]
        S3a["seg B"]
        S3b["seg C"]
    end

    Z1 -. emission .-> S1a
    Z1 -. emission .-> S1b
    Z2 -. emission .-> S2a
    Z2 -. emission .-> S2b
    Z2 -. emission .-> S2c
    Z3 -. emission .-> S3a
    Z3 -. emission .-> S3b

    S1a -- transition --> S2a
    S1a -- transition --> S2b
    S1b -- transition --> S2b
    S1b -- transition --> S2c
    S2a -- transition --> S3a
    S2b -- transition --> S3a
    S2b -- transition --> S3b
    S2c -- transition --> S3b

    Viterbi["Viterbi: argmax over sequences"]
    S1b --> Viterbi
    S2b --> Viterbi
    S3a --> Viterbi
    Viterbi --> Path["matched: B → B → B"]
```

*Hidden Markov map matching: each GPS point picks candidate road segments; Viterbi finds the most likely sequence by combining emission and transition probabilities.*

**Algorithm (Viterbi):**

1. For each GPS point, take all road segments within ~200 m (Newson's default — denser radii like 50 m are sometimes used in dense urban networks at the cost of recall in tunnels and GPS-degraded areas).
2. Compute emission probability for each candidate.
3. Compute transition probabilities between consecutive candidates using shortest-path routing distance.
4. Find the maximum-likelihood path with Viterbi; backtrack to recover the matched segment sequence.

**Output**: a stream of `(segment_id, t_enter, t_exit)` tuples — the input the traffic aggregator needs to compute per-segment speeds.

[^newson2009]: [Hidden Markov Map Matching Through Noise and Sparseness](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/12/map-matching-ACM-GIS-camera-ready.pdf) — Newson, Krumm (ACM SIGSPATIAL 2009). The canonical HMM map matching paper.

### Tile Rendering Pipeline

**Vector Tile Generation:**

1. **Feature extraction**: Query PostGIS for features in tile bounding box
2. **Simplification**: Douglas-Peucker algorithm, tolerance based on zoom level
3. **Clipping**: Clip features to tile boundary with buffer
4. **Encoding**: Convert to Mapbox Vector Tile (MVT) format
5. **Compression**: gzip for storage/transfer

**Simplification Tolerance:**

| Zoom Level | Tolerance (meters) | Rationale                            |
| ---------- | ------------------ | ------------------------------------ |
| 0-5        | 1000+              | Only major features visible          |
| 6-10       | 100-1000           | Country/state level                  |
| 11-15      | 10-100             | City level                           |
| 16+        | 1-10               | Street level, minimal simplification |

**MVT Structure:**

```protobuf
message Tile {
  repeated Layer layers = 3;
}

message Layer {
  required uint32 version = 15;
  required string name = 1;
  repeated Feature features = 2;
  repeated string keys = 3;    // Shared key list
  repeated Value values = 4;   // Shared value list
  optional uint32 extent = 5;  // Default 4096
}

message Feature {
  optional uint64 id = 1;
  repeated uint32 tags = 2;    // Indices into keys/values
  optional GeomType type = 3;
  repeated uint32 geometry = 4; // Command-encoded
}
```

Keys and values are deduplicated across features for compression.

## Frontend Considerations

### Tile Loading Strategy

**Viewport-Based Loading:**

```typescript
interface Viewport {
  center: LatLng
  zoom: number // integer tile zoom
  bounds: LatLngBounds
}

// Web Mercator, XYZ scheme
function latLngToTile({ lat, lng }: LatLng, z: number): TileCoord {
  const n = 2 ** z
  const clamp = (v: number) => Math.min(n - 1, Math.max(0, v))
  const y = ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n
  return { z, x: clamp(Math.floor(((lng + 180) / 360) * n)), y: clamp(Math.floor(y)) }
}

function getTilesForViewport({ bounds, zoom }: Viewport): TileCoord[] {
  const sw = latLngToTile(bounds.southwest, zoom)
  const ne = latLngToTile(bounds.northeast, zoom)
  const n = 2 ** zoom
  // Across the antimeridian sw.x > ne.x, so count columns modulo n
  const columns = ((ne.x - sw.x + n) % n) + 1
  const tiles: TileCoord[] = []

  for (let i = 0; i < columns; i++) {
    // XYZ rows grow southward, so the north-east corner has the smaller y
    for (let y = ne.y; y <= sw.y; y++) {
      tiles.push({ z: zoom, x: (sw.x + i) % n, y })
    }
  }

  return tiles
}
```

**Prefetching:**

- Load tiles 1 level above and below current zoom (for smooth zoom transitions)
- Load adjacent tiles outside viewport (buffer for panning)
- Typical: 20-30 tiles per view state

**Tile Cache (Client-Side):**

A `Map` remembers insertion order, which is enough for an O(1) LRU. Decoded bitmaps live outside the JavaScript heap, so close them on eviction instead of waiting for the garbage collector. 500 decoded 256 px tiles are about 130 MB.

```typescript
class TileCache {
  private cache = new Map<string, ImageBitmap>() // first key = least recently used

  constructor(private readonly maxSize = 500) {}

  get(key: string): ImageBitmap | undefined {
    const tile = this.cache.get(key)
    if (tile) {
      this.cache.delete(key)
      this.cache.set(key, tile)
    }
    return tile
  }

  set(key: string, tile: ImageBitmap): void {
    const previous = this.cache.get(key)
    if (previous && previous !== tile) previous.close()
    this.cache.delete(key)
    this.cache.set(key, tile)

    if (this.cache.size > this.maxSize) {
      const [oldestKey, oldest] = this.cache.entries().next().value!
      oldest.close()
      this.cache.delete(oldestKey)
    }
  }
}
```

### Vector Tile Rendering

**WebGL Rendering Pipeline:**

1. Parse MVT protobuf → geometry arrays
2. Upload vertex buffers to GPU
3. Apply style rules (zoom-dependent line widths, colors)
4. Render with appropriate shaders

**Libraries:**

- Mapbox GL JS / MapLibre GL JS (WebGL-based)
- Leaflet with vector tile plugins (Canvas/SVG fallback)
- deck.gl for data visualization layers

**Performance Considerations:**

- Batch draw calls per layer
- Use instanced rendering for repeated symbols (icons)
- Level-of-detail: reduce vertex count at lower zooms
- Web Workers for MVT parsing (off main thread)

### Route Visualization

**Polyline Rendering:**

```typescript
interface RouteLayer {
  // Decoded polyline as [lat, lng] pairs
  coordinates: [number, number][]

  // Style
  strokeColor: string
  strokeWidth: number

  // Animation state (for traffic coloring)
  trafficSegments: {
    startIndex: number
    endIndex: number
    severity: "free_flow" | "light" | "moderate" | "heavy"
  }[]
}
```

**Traffic Coloring:**

| Severity  | Color            | Actual / free-flow speed |
| --------- | ---------------- | ----------- |
| Free flow | Green (#4CAF50)  | > 0.8       |
| Light     | Yellow (#FFEB3B) | 0.6-0.8     |
| Moderate  | Orange (#FF9800) | 0.4-0.6     |
| Heavy     | Red (#F44336)    | < 0.4       |

**Animation (Navigation Mode):**

- Update position marker at 60fps
- Smooth interpolation between GPS updates
- Re-route detection: compare current position to expected route

### Offline Maps Implementation

**Download Strategy:**

```typescript
interface OfflineRegion {
  bounds: LatLngBounds
  minZoom: number
  maxZoom: number
  includeRouting: boolean
}

function estimateDownloadSize(region: OfflineRegion): number {
  let totalTiles = 0
  for (let z = region.minZoom; z <= region.maxZoom; z++) {
    const tilesAtZoom = countTilesInBounds(region.bounds, z)
    totalTiles += tilesAtZoom
  }
  // Average 30KB per compressed vector tile
  return totalTiles * 30 * 1024
}
```

**Storage Format:**

SQLite database with:

- Tile blobs keyed by (z, x, y)
- Metadata (region bounds, version, expiry)
- Road graph subset for offline routing

A 2 GB budget is about 70,000 tiles at 30 KB each, before the routing graph. One pitfall if you use the [MBTiles](https://github.com/mapbox/mbtiles-spec/blob/master/1.3/spec.md) container: its `tile_row` follows the TMS scheme, so you must flip `y` when reading or writing XYZ tiles.

**Delta updates:**

1. Server generates a per-region diff between map versions, expressed as a list of changed `(z, x, y)` tile keys.
2. Client downloads only changed tiles, applies them to the local SQLite store, and bumps the version pointer.
3. Checksums per tile guard against partial downloads on flaky networks.

The savings depend entirely on edit density: a routine map data refresh in a stable region touches only a small fraction of tiles, while a major release that changes styling or schema is closer to a full re-download.

## Infrastructure Design

### CDN Architecture

**Tile CDN requirements:**

- Edge locations in 100+ cities for low first-byte time globally.
- High cache hit rate is the design target. Tiles are an unusually friendly workload (immutable per version, addressable by a deterministic key), so 95 %+ is a realistic goal when cache keys and TTLs follow CDN guidance[^cloud-cdn].
- Origin shield to absorb cache misses and protect tile servers.
- Custom cache keys: `/{layer}/{z}/{x}/{y}` plus a version segment so you can invalidate a generation by changing the prefix.

[^cloud-cdn]: [Cloud CDN best practices](https://cloud.google.com/cdn/docs/best-practices) — Google Cloud documentation on cache modes, cache keys and optimising the cache hit ratio.

**Cache Hierarchy:**

```text
User → Edge PoP → Regional Cache → Origin Shield → Tile Server
```

**Cache TTLs:**

| Zoom Level | TTL     | Rationale                              |
| ---------- | ------- | -------------------------------------- |
| 0-10       | 30 days | Rarely changes (coastlines, countries) |
| 11-15      | 7 days  | City infrastructure                    |
| 16-22      | 1 day   | Street details, POIs                   |

### Routing Service Deployment

**Memory Requirements (planning assumptions, not measurements):**

- North America routing graph: ~20 GB RAM
- Europe routing graph: ~15 GB RAM
- Global: ~100 GB RAM (sharded)

**Deployment Strategy:**

1. **Regional sharding**: Each region runs its own CH graph
2. **Cross-region routing**: Stitch at border nodes, using precomputed border-to-border distances. Joining two independent per-region searches at the border alone misses routes that leave a region and come back.
3. **Replication**: 3 instances per region for availability
4. **Updates**: Blue-green deployment for new topology builds; traffic customization happens in place, by swapping weight arrays

### Cloud Architecture (AWS)

| Component          | Service                    | Configuration                               |
| ------------------ | -------------------------- | ------------------------------------------- |
| Tile CDN           | CloudFront                 | Global edge, S3 origin                      |
| Tile Storage       | S3                         | Standard for hot tiles, Glacier for archive |
| Routing Service    | ECS on EC2                 | Memory-optimized (r-family), graph in RAM   |
| Traffic Ingestion  | Kinesis                    | Sharded by region                           |
| Traffic Processing | Lambda + Managed Flink     | Real-time aggregation                       |
| Geocoding          | OpenSearch                 | Geo queries, autocomplete                   |
| POI Database       | RDS PostgreSQL             | PostGIS extension                           |
| Graph Storage      | S3 or EFS                  | Build artefacts, loaded into RAM at start; never page-faulted over NFS on the query path |

```mermaid
%% Diagram: AWS reference architecture for one region
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Edge["Edge Layer"]
        CF["CloudFront CDN"]
    end

    subgraph Compute["Compute Layer (VPC)"]
        ALB["Application Load Balancer"]

        subgraph Services["ECS Cluster"]
            Tile["Tile Service"]
            Route["Routing Service"]
            Geo["Geocoding Service"]
            Traffic["Traffic Service"]
        end
    end

    subgraph Data["Data Layer"]
        S3["S3 (Tiles)"]
        EFS["EFS (graph builds)"]
        RDS["RDS PostgreSQL"]
        ES["OpenSearch"]
        TS["Timestream for InfluxDB"]
    end

    subgraph Ingestion["Ingestion"]
        Kinesis["Kinesis"]
        Lambda["Lambda"]
        Flink["Managed Flink"]
    end

    CF --> ALB
    ALB --> Services
    Tile --> S3
    Route --> EFS
    Geo --> ES
    Geo --> RDS
    Traffic --> TS
    Kinesis --> Lambda
    Kinesis --> Flink
    Flink --> TS
```

*AWS reference architecture for one region; tiles are served globally through CloudFront.*

### Self-Hosted Alternatives

| Managed Service | Self-Hosted       | When to Self-Host        |
| --------------- | ----------------- | ------------------------ |
| CloudFront      | Nginx + Varnish   | Cost at extreme scale    |
| OpenSearch      | Elasticsearch     | Specific plugins needed  |
| RDS PostgreSQL  | PostgreSQL on EC2 | PostGIS extensions, cost |
| Kinesis         | Apache Kafka      | Higher throughput, cost  |
| Timestream for InfluxDB | InfluxDB  | Open-source flexibility  |

## Monitoring and Observability

### Key Metrics

**Tile Service:**

- Cache hit rate (target: > 95%)
- Tile generation latency (p99 < 200ms)
- Error rate by zoom level

**Routing Service:**

- Query latency (p50, p99)
- Routes not found rate
- Traffic overlay staleness

**Traffic Service:**

- Probe ingestion lag (target: < 30s)
- Segment coverage (% of roads with data)
- ETA accuracy (actual vs. predicted)

### Alerting Thresholds

| Metric              | Warning | Critical |
| ------------------- | ------- | -------- |
| Tile cache hit rate | < 90%   | < 80%    |
| Routing p99 latency | > 500ms | > 1s     |
| Traffic data lag    | > 2 min | > 5 min  |
| ETA accuracy        | < 95%   | < 90%    |

## Conclusion

The hard parts of a mapping platform are the boundaries between subsystems, not any one subsystem in isolation: tile versions meeting CDN caches, probe data meeting a precomputed routing structure, and a routing answer meeting an ETA model.

**Key trade-offs accepted:**

- Preprocessing time and extra shortcut data in exchange for sub-millisecond queries.
- A slightly larger, slightly slower hierarchy (CCH) in exchange for weight updates in seconds.
- Eventual consistency in traffic data (1–5 minute aggregation windows are typical).

**Limitations:**

- Topology changes (new roads, permanent closures) still need a rebuild; temporary closures can be expressed as infinite weights at the next customization.
- Probe-based traffic thins out in rural areas and tunnels; historical models fill the gap with lower confidence.
- Offline routing requires shipping a regional routing graph and accepting that it has no live traffic.

**Where it goes next:**

- Personalized routing (preferences, vehicle profiles, accessibility).
- Real-time construction and closure detection from probe anomalies.
- Multi-modal stitching (walk → transit → walk → ride-hail) over a unified routing surface.

## Appendix

### Prerequisites

- Graph algorithms (Dijkstra, A\*)
- Spatial indexing concepts (R-tree, quadtree)
- Distributed systems fundamentals
- CDN caching strategies

### Terminology

| Term                             | Definition                                                                 |
| -------------------------------- | -------------------------------------------------------------------------- |
| **CH (Contraction Hierarchies)** | Preprocessing technique that creates shortcuts to speed up routing queries |
| **CCH / CRP**                    | Customizable variants: topology preprocessed once, weights refreshed often |
| **MVT (Mapbox Vector Tile)**     | Protocol buffer format for encoding map features as vectors                |
| **FCD (Floating Car Data)**      | Anonymized GPS traces from vehicles used for traffic estimation            |
| **Supersegment**                 | Group of adjacent road segments with shared traffic patterns (GNN concept) |
| **Map Matching**                 | Algorithm to assign GPS probes to road network segments                    |
| **Web Mercator**                 | Map projection (EPSG:3857) used by most web maps                           |

### References

- [Route Planning in Transportation Networks](https://arxiv.org/abs/1504.05140) — Bast, Delling, Goldberg, Müller-Hannemann, Pajor, Sanders, Wagner, Werneck (2015). The canonical survey of speedup techniques.
- [Contraction Hierarchies: Faster and Simpler Hierarchical Routing in Road Networks](https://link.springer.com/chapter/10.1007/978-3-540-68552-4_24) — Geisberger, Sanders, Schultes, Delling (2008). The original CH paper.
- [Parallel Contraction Hierarchies Can Be Efficient and Scalable](https://arxiv.org/html/2412.18008v3) — Wang et al., ICS 2025. Source for the OSRM 307 s / 163 µs benchmark on 87M-vertex North America.
- [Customizable Route Planning in Road Networks](https://www.microsoft.com/en-us/research/wp-content/uploads/2013/01/crp_web_130724.pdf) — Delling, Goldberg, Pajor, Werneck (2017). The CRP engine behind Bing Maps.
- [Customizable Contraction Hierarchies](https://arxiv.org/abs/1402.0402) — Dibbelt, Strasser, Wagner. Metric-independent order plus fast customization.
- [Hidden Markov Map Matching Through Noise and Sparseness](https://www.microsoft.com/en-us/research/wp-content/uploads/2016/12/map-matching-ACM-GIS-camera-ready.pdf) — Newson, Krumm (ACM SIGSPATIAL 2009).
- [ETA Prediction with Graph Neural Networks in Google Maps](https://arxiv.org/abs/2108.11482) — Derrow-Pinion et al. (CIKM 2021).
- [Traffic Prediction with Advanced Graph Neural Networks](https://deepmind.google/blog/traffic-prediction-with-advanced-graph-neural-networks/) — Google DeepMind blog (2020).
- [Mapbox Vector Tile Specification 2.1](https://github.com/mapbox/vector-tile-spec/blob/master/2.1/README.md).
- [OpenStreetMap zoom levels](https://wiki.openstreetmap.org/wiki/Zoom_levels) — meters per pixel formulas.
- [Web Mercator projection (EPSG:3857)](https://epsg.io/3857).
- [Google S2 Geometry Library](https://s2geometry.io/) and [Announcing the S2 Library](https://opensource.googleblog.com/2017/12/announcing-s2-library-geometry-on-sphere.html).
- [OSRM (Open Source Routing Machine)](https://github.com/Project-OSRM/osrm-backend) — production CH implementation.
- [GraphHopper](https://github.com/graphhopper/graphhopper) — alternate open-source CH stack.
- [libpostal](https://github.com/openvenues/libpostal) — address parsing library.
