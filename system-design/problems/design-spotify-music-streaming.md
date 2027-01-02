---
title: Design Spotify Music Streaming
description: "A system design for Spotify-style music streaming: range-request audio over several CDNs, offline playback, event delivery, recommendations and Spotify Connect, with Spotify's published facts kept apart from design assumptions."
date: 2026-10-02
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", "distributed-systems", architecture, media, "case-study", cdn, "recommender-systems"]
---
# Design Spotify Music Streaming

Music is a pleasant streaming problem in one way: the files are small. A three-minute track at 320 kbps is about 7 MB. The difficulty is in everything around those bytes.

The scale is not small. Spotify reported [788 million monthly active users and 306 million Premium subscribers for Q3 2026](https://newsroom.spotify.com/2026-10-22/spotify-q3-2026-earnings/), on a catalogue of more than 100 million tracks plus podcasts and audiobooks.

This note designs such a system. Where it says "Spotify does X", there is a source. Everything else is a design choice or an assumption, and should be read that way.

```mermaid
flowchart TB
    CLIENT["Clients<br/>mobile, desktop, web, speakers"]
    EDGE["Perimeter proxy<br/>auth and routing"]
    SVC["Backend services<br/>playback, catalogue, playlists, search, recommendations"]
    DATA[("Databases and caches")]
    CDN["Audio CDNs"]
    ORIGIN[("Object storage origin")]
    EVENTS["Event delivery"]

    CLIENT -->|API calls| EDGE
    EDGE --> SVC
    SVC --> DATA
    CLIENT -->|audio byte ranges| CDN
    CDN -->|cache miss| ORIGIN
    CLIENT -->|usage events| EVENTS
```

The important split: the backend decides *what* a client may play, and the CDN delivers the bytes. Audio never passes through the service tier.

## Three constraints that shape everything

1. **Audio is light but latency-critical.** The bytes per track are tiny next to video, so the system optimises time to first audio and prefetching, not raw throughput.
2. **Personalisation is the product.** Discover Weekly, Daily Mix, Release Radar and Home are why people stay. Billions of listening events have to turn into a fresh view per user.
3. **Offline is a first-class feature.** Downloads bring per-device licences, incremental sync and an eviction policy that has to survive an aeroplane and an unreliable signal.

## What Spotify has published

Spotify writes about its systems often, but not about all of them, and posts age. The year matters.

| Area | Published fact | Source year |
| :--- | :--- | :--- |
| Audio delivery | One file per encoded track, fetched with HTTP range requests, typically 512 kB | [2018](https://engineering.atspotify.com/2018/08/smoother-streaming-with-bbr) |
| CDNs | Akamai and AWS for audio, with Fastly also delivering audio and then standardised for other content | [2020](https://engineering.atspotify.com/2020/02/how-spotify-aligned-cdn-services-for-a-lightning-fast-streaming-experience) |
| Cloud | Moved from its own data centres to Google Cloud between 2016 and 2018 | [2018](https://www.computerworld.com/article/1655983/how-spotify-migrated-everything-from-on-premise-to-google-cloud-platform.html) |
| Events | Event delivery rebuilt on Cloud Pub/Sub | [2019](https://engineering.atspotify.com/2019/11/spotifys-event-delivery-life-in-the-cloud) |
| Service mesh | Proxyless gRPC using Envoy's xDS APIs | [2025](https://www.youtube.com/watch?v=2_ECK6v_yXc) |
| Vector search | Voyager (HNSW), successor to Annoy | [2023](https://engineering.atspotify.com/2023/10/introducing-voyager-spotifys-new-nearest-neighbor-search-library) |

## Requirements

### Functional

| Requirement | Priority | Notes |
| :--- | :--- | :--- |
| Audio playback | Core | Adaptive quality, gapless transitions, crossfade |
| Search | Core | Tracks, artists, albums, playlists, podcasts |
| Playlists | Core | Create, edit, collaborate |
| Library | Core | Save tracks and albums, follow artists |
| Offline downloads | Core | Paid feature, licence-protected |
| Personalised recommendations | Core | Weekly and daily playlists, Home |
| Remote playback control | Core | Start on one device, continue on another |
| Social | Extended | Friend activity, shared playlists |
| Podcasts | Extended | Shows, episodes, resume position |
| Lyrics | Extended | Time-synced to playback position |

Out of scope: payments, ad serving, live events, audiobook purchases and label ingestion contracts.

### Non-functional targets

These are targets chosen for the design, not Spotify's.

| Requirement | Target | Why |
| :--- | :--- | :--- |
| Playback availability | 99.99% | It is the product |
| Time to first audio | p99 under 500 ms on a good connection | Tapping play should feel immediate |
| Search latency | p99 under 200 ms, typeahead under 50 ms | Results update while typing |
| Concurrent streams | 50M and above | Global evening peak |
| New release visible | under 4 hours | Catalogue freshness |
| Recommendation freshness | under 24 hours for daily surfaces | Yesterday's listening should count |
| Offline playback | 99.9% of downloaded tracks play | Downloads must not phone home on every play |

## Scale estimate

All inputs are assumptions for sizing, rounded to keep the arithmetic visible.

```text title="traffic"
Monthly active users        800M
Daily active (45%)          360M
Plays per daily user        25        -> 9 billion plays/day
Average length              3 min
Average bytes per play      4 MB      (about 180 kbps, a mix of tiers)

Audio delivered             9e9 x 4 MB        = 36 PB/day   (~3.3 Tbps average)
Origin traffic at 90% CDN byte hit ratio      = 3.6 PB/day
Average concurrent streams  9e9 x 180s/86400s = ~19M
Peak concurrent streams     ~2.5x average     = ~50M
Range requests              4 MB / 512 kB     = ~8 per play, ~830k/s average
```

```text title="storage"
One 3-minute track, all lossy encodings
  Vorbis 24 + 96 + 160 + 320 kbps   0.5 + 2.2 + 3.6 + 7.2 = 13.5 MB
  AAC 128 + 256 kbps                2.9 + 5.8             =  8.7 MB
Lossless FLAC (assumed average)                             ~30 MB

100M tracks: lossy ~2.2 PB, lossless ~3 PB, before replication

Listening history: 9e9 plays/day x 90 days = 810 billion rows
                   at ~200 bytes = ~160 TB, ~490 TB with 3 replicas
```

The takeaway: audio storage is modest, audio egress is large but very cacheable, and the request rate is dominated by small reads.

## Design paths

There are three ways to get audio bytes to listeners. They are not exclusive, but each changes what the client and the operations team have to do.

### Path A: one CDN with an origin shield

A single vendor, with a shield tier so that edge misses collapse into few origin requests. Routing is just DNS. It is easy to debug, behaves consistently and fills one cache. The price is a single point of failure, little negotiating power and whatever regional gaps that vendor has.

Best for a smaller or geographically concentrated audience.

### Path B: several CDNs with client-side selection

Several vendors, health monitored in real time, the client choosing by measured performance, and possibly different vendors for audio and for other assets. It survives a vendor outage and lets traffic follow price and regional performance. In exchange there is routing logic to own, cache behaviour to keep consistent and several contracts. This is the path Spotify describes, and the one this design takes.

### Path C: peer-assisted delivery

Early Spotify desktop clients fetched much of their audio from each other. Kreitz and Niemelä's [2010 paper](https://doi.org/10.1109/p2p.2010.5569963) reports that only 8.8% of the music data played came from Spotify's servers, with a median playback latency of 265 ms including cached tracks. The remainder came from peers and from local caches.

Spotify [began shutting the network down in April 2014](https://techcrunch.com/2014/04/17/spotify-removes-peer-to-peer-technology-from-its-desktop-client/), reportedly because it now had enough servers around the world. Mobile and web had never used it. The general case against it today:

- CDN delivery is cheap enough that the saving rarely pays for a second delivery stack.
- Listening is largely mobile, where battery, NAT and metered data make serving peers unattractive.

The part worth keeping is the local cache: the cheapest byte is the one already on the device.

### Comparison

These are engineering judgements, not measurements.

| Factor | One CDN | Several CDNs | Peer-assisted |
| :--- | :--- | :--- | :--- |
| A vendor or tier fails | Outage | Shift traffic | Falls back to servers |
| Setup complexity | Low | High | Very high |
| Delivery cost | Highest per byte at scale | Negotiable | Lowest servers bill, highest engineering |
| Cache hit ratio | One cache to fill | Each vendor fills its own | Depends on swarm popularity |
| Mobile | Full | Full | Poor |
| Latency consistency | Predictable | Varies by vendor | Variable |

## High-level design

### Service map

```mermaid
flowchart TB
    GW["Perimeter proxy"] --> AUTH[Auth, OAuth 2.0]
    GW --> PLAY["Playback<br/>playback, licence"]
    GW --> CONTENT["Content<br/>catalogue, playlists, library"]
    GW --> DISC["Discovery<br/>search, recommendations, browse"]
    GW --> SOCIAL["Social<br/>follow graph, activity feed"]
    PLAY --> CONTENT
```

Each service owns its data. Playback is the most critical path and has the fewest dependencies it can manage: a recommendation outage must never stop a song. Browse serves editorial shelves, and social features can lag or disappear without anyone losing music.

```mermaid
flowchart LR
    CAT[Catalogue] --> PG[(PostgreSQL)]
    PL[Playlists and library] --> CASS[(Cassandra)]
    SEARCH[Search] --> ES[(Elasticsearch)]
    REC[Recommendations] --> BT[(Bigtable)]
    CAT --> CACHE[(Redis or Memcached)]
    PB[Playback] --> CACHE
```

### Playback flow

1. The user taps play and the client calls the playback service.
2. The service checks subscription, market availability and restrictions such as explicit-content settings.
3. The licence service issues the content key for this device.
4. The service returns signed URLs and a ranked list of CDNs.
5. The client fetches ranges from the first CDN and starts decoding as bytes arrive.
6. Before the track ends, the client prefetches the next one's key and first range.
7. The client emits play events, which feed royalties, analytics and recommendations.

Steps 2 to 4 should be one round trip, and for the next track in the queue they should already have happened.

### Service communication

A [2025 KubeCon talk](https://www.youtube.com/watch?v=2_ECK6v_yXc) by Erik Lindblad and Erica Manno describes Spotify moving from decade-old DNS-based service discovery to a mesh built on Envoy's xDS APIs. It uses gRPC's native xDS support and proxyless load balancing, so there is no sidecar next to each pod, at a scale of 1.5 million Kubernetes pods. The talk highlights three capabilities built on it: dynamic traffic splitting, a service call graph and zone-aware routing.

The trade is straightforward. A sidecar mesh works for any language but adds a proxy hop and a container per pod. Proxyless removes both, and in exchange every client library has to implement the protocol correctly. A bug in that library is then in every service, which is not hypothetical (see the [March 2022 outage](#8-march-2022-service-discovery)). The talk's answer includes fast fallback mechanisms for safe rollouts.

What proxyless gRPC can do comes from gRPC itself. Its [xDS feature list](https://github.com/grpc/grpc/blob/master/doc/grpc_xds_features.md) includes weighted traffic splitting, TLS and mTLS security, retries, outlier detection and several load-balancing policies, all driven by the control plane, so routing changes do not need a redeploy. Support differs by language and version. For a runtime that lags, keeping a sidecar for that service is a reasonable escape hatch.

## Audio delivery

### Encodings and quality tiers

Spotify's [audio quality page](https://support.spotify.com/us/article/audio-quality/) lists these music tiers. It does not name a codec for the app tiers, so that column is the design's choice.

| Tier | Approximate bitrate | Format | Who gets it | 3 minutes |
| :--- | :--- | :--- | :--- | :--- |
| Low | 24 kbps | Vorbis in this design | free and Premium apps | ~0.5 MB |
| Normal | 96 kbps | Vorbis in this design | free and Premium apps | ~2.2 MB |
| High | 160 kbps | Vorbis in this design | free and Premium apps | ~3.6 MB |
| Very high | 320 kbps | Vorbis in this design | Premium apps | ~7.2 MB |
| Web player, free | 128 kbps | AAC | free | ~2.9 MB |
| Web player, Premium | 256 kbps | AAC | Premium | ~5.8 MB |
| Lossless | up to 24-bit/44.1 kHz | FLAC | Premium apps and some devices | content-dependent |

Lossless [started rolling out on 10 September 2025](https://newsroom.spotify.com/2025-09-10/lossless-listening-arrives-on-spotify-premium-with-a-richer-more-detailed-listening-experience/) and reached more than 50 markets that October. Spotify [recommends a steady 1.5 to 2 Mbps](https://support.spotify.com/us/article/lossless-audio-quality/) for it, several times what the 320 kbps tier needs.

Uncompressed 24-bit stereo at 44.1 kHz is about 2.1 Mbps, or 48 MB for three minutes. FLAC is lossless compression, so real files are smaller, by an amount that depends on the music.

Why two lossy codecs:

- **Vorbis for native apps.** It is royalty-free, sounds better than MP3 at low bitrates, and an app that ships its own decoder does not care what the operating system supports. Decoding in software is cheap.
- **AAC for browsers.** It plays through browser media and DRM pipelines everywhere. Safari only [added Ogg Vorbis in version 18.4](https://webkit.org/blog/16574/webkit-features-in-safari-18-4/), in 2025.

### Ingestion and encoding

```mermaid
flowchart LR
    M["Lossless master"] --> I["Ingest<br/>validate, analyse, measure loudness"]
    I --> V["Vorbis 24, 96, 160, 320"]
    I --> A["AAC 128, 256"]
    I --> F["FLAC"]
    V --> E["Encrypt and build seek table"]
    A --> E
    F --> E
    E --> OS[("Object storage")]
    E --> MD[("Track and file metadata")]
```

Encode everything at ingestion, not on demand. The catalogue is immutable and reads outnumber writes by an enormous margin, so paying the CPU once is cheaper than a transcoding tier on the playback path. A track becomes visible only when all its files and metadata are written, which keeps a half-processed release from being playable. Loudness is measured here and stored as metadata, so that players can normalise volume without altering the audio.

The write side is small next to the read side. At an assumed 100,000 new tracks a day and about 52 MB per track across all encodings, ingestion stores roughly 5 TB a day. The work is CPU-bound, parallel per track and happy on a queue, with a priority lane so that a scheduled release is not stuck behind a back-catalogue re-encode.

### One file per encoding, fetched in ranges

Spotify's [2018 BBR post](https://engineering.atspotify.com/2018/08/smoother-streaming-with-bbr) describes the basic model: each encoded track is stored as one file on HTTP servers around the world, and the app fetches it in chunks using range requests, typically 512 kB. The post mentions no HLS or DASH manifest. This design does the same.

```mermaid
sequenceDiagram
    autonumber
    participant P as Player
    participant S as Playback service
    participant C as Audio CDN
    participant O as Origin

    P->>S: Resolve track
    S-->>P: Signed URLs, seek table, key ID
    P->>C: GET file, Range bytes=0-524287
    opt Edge cache miss
        C->>O: Fetch from origin
        O-->>C: Bytes
    end
    C-->>P: 206 Partial Content
    Note over P: Decode as bytes arrive
    loop While buffer is below target
        P->>C: Next range
        C-->>P: 206 Partial Content
    end
    Note over P: Near the end, prefetch the next track's first range
```

Why this suits music:

- A few encodings per track means a small, predictable set of objects to cache.
- There is no manifest round trip before the first byte.
- Prefetching the next track is just another `GET` with a `Range` header.

A detail that matters for the latency target: 512 kB takes about 0.8 s to download at 5 Mbps. The player has to start decoding while the response is still arriving, or request a smaller first range.

Transport tuning has real leverage here. In an A/B test on one CDN, Spotify [switched the server's TCP congestion control from CUBIC to BBR](https://engineering.atspotify.com/2018/08/smoother-streaming-with-bbr) and saw 6–10% less stutter overall, 17% less in Asia-Pacific and 12% less in Latin America. Playback latency did not change. During an upstream congestion event affecting Peru, the BBR group had 5x less stutter than the control group.

### Seeking and switching quality

A byte offset in the 160 kbps file is not the same moment in the 320 kbps file. So to seek, or to change tier mid-track, the player needs a **seek table** per encoding that maps time to byte offset.

To switch tiers at time `t`:

1. Look up the last page boundary before `t` in the new file.
2. Make sure the new file's codec headers are loaded. A Vorbis stream cannot be decoded without its [identification, comment and setup headers](https://xiph.org/vorbis/doc/Vorbis_I_spec.html).
3. Fetch from that offset, decode, and discard samples until both decoders agree on the position.
4. Splice at a sample boundary.

### Adaptive bitrate and buffering

The client picks a starting tier from the user's preference, the network type and data-saver mode, then adapts on buffer health and measured throughput. The user's chosen quality is a ceiling.

```python title="abr.py"
TIERS = [24, 96, 160, 320, 1000]  # kbps; 1000 stands for lossless (assumed average)

def initial_tier(network, data_saver, ceiling):
    if network == "cellular":
        return 24 if data_saver else min(ceiling, 96)  # start low, climb later
    return ceiling

def next_tier(current, ceiling, buffer_s, throughput_kbps, since_drop_s):
    i = TIERS.index(current)
    if buffer_s < 5 and i > 0:
        return TIERS[i - 1]
    can_go_up = i + 1 < len(TIERS) and TIERS[i + 1] <= ceiling
    if can_go_up and buffer_s > 20 and since_drop_s > 60 and throughput_kbps > 2 * TIERS[i + 1]:
        return TIERS[i + 1]
    return min(current, ceiling)
```

Buffer settings for this design, all assumptions to tune:

| Setting | Value | Effect |
| :--- | :--- | :--- |
| Low watermark | 5 s | Step down a tier |
| Comfort level | 20 s | Stepping up becomes possible |
| High watermark | 30 s | Stop requesting more |
| Hold after a drop | 60 s | Prevents oscillation |

The asymmetry is the point: drop quickly, climb slowly. A fall from 320 to 96 kbps is easy to hear on a quiet acoustic track, and bouncing between tiers is more annoying than staying one step low.

Compared with video this is an easy control problem. The ladder is short, and one 512 kB chunk holds about 13 seconds at 320 kbps (26 at 160 kbps), so there is time to react. Lossless is the exception: the same chunk is only a few seconds of audio.

### Gapless playback and crossfade

- **Prefetch** the start of the next track well before the current one ends, and get its decryption key at the same time.
- **Decode ahead** so the first samples of the next track are ready in the output buffer.
- **Trim exactly.** Encoders work in blocks and pad the ends. Vorbis records the true end of a stream in the final page's [granule position](https://xiph.org/vorbis/doc/Vorbis_I_spec.html); AAC needs the encoder delay and padding described in container metadata.
- **Crossfade** mixes the two decoded streams, which needs both in memory at once, and should be off for albums that run continuously.
- **Release memory.** Drop the previous track's buffers once the transition completes. On a phone this is not optional.

Edge cases that break the illusion: consecutive tracks with different sample rates (resample to the output rate before mixing), files with missing or wrong padding metadata, a next track that changes at the last second because the user reordered the queue, and a prefetch that arrives late on a poor network.

## CDN layer

### What Spotify runs

Spotify's [2020 CDN post](https://engineering.atspotify.com/2020/02/how-spotify-aligned-cdn-services-for-a-lightning-fast-streaming-experience) says its multi-CDN setup for audio was working well, naming Akamai and AWS for business-critical content, and that Fastly had also been delivering audio for years. Everything else (images, client updates and so on) had fragmented: some squads served files straight from storage buckets. A dedicated CDN squad standardised that on Fastly and built **SquadCDN**, an internal self-service tool: a squad describes the service in a short YAML snippet and the tool opens a pull request for the CDN squad to review.

The lesson is organisational as much as technical. Several CDNs are fine. Several CDNs configured ad hoc by hundreds of teams are not.

### Choosing a CDN

```mermaid
flowchart LR
    P[Player] --> SEL["CDN selector<br/>health, latency, cost"]
    SEL -->|audio| A["Audio CDN 1"]
    SEL -->|audio| B["Audio CDN 2"]
    P --> F["Asset CDN<br/>images and UI"]
    A -->|miss| O[("Origin")]
    B -->|miss| O
    F -->|miss| O
```

Audio and assets have different shapes (large immutable ranges against many small objects), so they can be routed and tuned separately. Return a ranked list, not a single winner, so the client can fail over without another round trip.

```python title="cdn_rank.py"
from dataclasses import dataclass

@dataclass
class Cdn:
    name: str
    healthy: bool
    p95_ttfb_ms: float    # measured by players in this region
    success_rate: float   # 0..1
    cost_per_gb: float

def score(c, max_cost):
    latency = max(0.0, 1 - c.p95_ttfb_ms / 500)      # 500 ms budget
    reliability = max(0.0, (c.success_rate - 0.99) / 0.01)
    cost = 1 - c.cost_per_gb / max_cost
    return 0.5 * latency + 0.3 * reliability + 0.2 * cost

def rank_cdns(cdns):
    pool = [c for c in cdns if c.healthy] or list(cdns)  # all sick: still try
    max_cost = max((c.cost_per_gb for c in pool), default=0) or 1
    return sorted(pool, key=lambda c: score(c, max_cost), reverse=True)
```

Scoring against fixed budgets matters. Min-max normalisation across two or three vendors turns a 1 ms difference into a full point. The weights are a starting guess.

Health comes from two places: synthetic probes, and error and latency reports from real players. The second sees problems the first cannot, such as one ISP having a bad day. Keep a small share of traffic on the lower-ranked vendors, so their numbers stay current and their caches warm.

Start with one CDN and an origin shield. Add a second when an hour of downtime costs more than the extra engineering.

### Cache keys and signed URLs

Because a track is one file per encoding, the cache key is per file, not per segment, and one cached object serves any byte range.

```text
Audio:  /a/{file_id}              Range: bytes=N-M
Images: /img/{image_id}/{size}.jpg
```

The playback service hands the client a signed URL per encoding, valid for an hour in this design. Signing is HMAC-SHA256 with a key ID so that secrets can rotate without breaking URLs already handed out.

```python title="signed_url.py"
import hashlib, hmac, time
from urllib.parse import parse_qsl, urlsplit

KEYS = {"k2": b"current-secret", "k1": b"previous-secret"}

def _mac(kid, path, exp):
    return hmac.new(KEYS[kid], f"{kid}\n{path}\n{exp}".encode(), hashlib.sha256).hexdigest()

def sign(path, kid="k2", ttl=3600, now=None):
    exp = int(time.time() if now is None else now) + ttl
    return f"{path}?kid={kid}&exp={exp}&sig={_mac(kid, path, exp)}"

def verify(url, now=None):
    """Return the cache key if the URL is valid, else None."""
    parts = urlsplit(url)
    q = dict(parse_qsl(parts.query))
    try:
        kid, exp, sig = q["kid"], int(q["exp"]), q["sig"]
        expected = _mac(kid, parts.path, exp)
    except (KeyError, ValueError):
        return None
    if exp < (time.time() if now is None else now):
        return None
    return parts.path if hmac.compare_digest(sig.encode(), expected.encode()) else None
```

- The edge verifies the signature, then **keeps only the path as the cache key**. Otherwise every listener gets a private copy and the hit ratio goes to zero.
- The file ID names an immutable object. A re-encode gets a new ID, so audio can be cached for a year with no purging.
- Keep user identifiers out of the URL. They end up in CDN logs. Rate-limit per user at the resolve call and per IP at the edge.
- A track paused overnight resumes with an expired URL. The player treats a `403` as "resolve again", not as a playback error.
- The signature controls *access to bytes*; encryption controls *ability to play them*. Both are needed.

| Content | TTL | Reason |
| :--- | :--- | :--- |
| Audio files | 1 year | Immutable |
| Album art (content-addressed) | 30 days or more | A change gets a new URL |
| Artist images and playlist covers | hours to days | Replaced in place by users |
| API responses | seconds to minutes | Freshness against load |

## API design

This is the design's own API, not Spotify's internal one.

| Call | Does |
| :--- | :--- |
| `PUT /me/player/play` | Start a track, or a context such as a playlist at an offset |
| `GET /tracks/{id}` | Track metadata |
| `GET /tracks/{id}/playback` | Check entitlement and market; return signed URLs, seek tables and key ID |
| `GET /search` | Search, grouped by type |
| `POST /me/playlists` | Create a playlist |
| `PUT /playlists/{id}/items` | Reorder or replace, with the expected `snapshot_id` |

### Play

```json title="PUT /me/player/play"
{
  "context_uri": "spotify:playlist:37i9dQZF1DXcBWIGoYBM5M",
  "offset": { "position": 0 },
  "position_ms": 0
}
```

Success is `204 No Content`; the resulting state reaches devices through the player-state subscription. Sending a context instead of a list of tracks lets the server own the queue, shuffle order and what comes next.

| Status | Meaning |
| :--- | :--- |
| `401` | Token missing or expired |
| `403` | Needs Premium, or not allowed on this account |
| `404` | Context, track or active device not found |
| `429` | Rate limited; honour `Retry-After` |

### Resolve playback

```json title="GET /tracks/{id}/playback"
{
  "track_id": "3n3Ppam7vgaVa1iaRUc9Lp",
  "key_id": "k-7f3a",
  "files": [
    {
      "codec": "vorbis",
      "kbps": 160,
      "urls": ["https://cdn-a.example.com/a/f91c?kid=k2&exp=...&sig=..."],
      "seek_table": "https://cdn-a.example.com/s/f91c"
    }
  ],
  "loudness_lufs": -9.4,
  "expires_in": 3600
}
```

One response carries every tier the user may play, so switching quality needs no further call.

### Track metadata

```json title="GET /tracks/{id}"
{
  "id": "3n3Ppam7vgaVa1iaRUc9Lp",
  "name": "Mr. Brightside",
  "duration_ms": 222973,
  "explicit": false,
  "popularity": 87,
  "album": {
    "id": "4OHNH3sDzIxnmUADXzv2kT",
    "name": "Hot Fuss",
    "release_date": "2004-06-07",
    "images": [{ "url": "https://img.example.com/img/ab12/640.jpg", "width": 640, "height": 640 }]
  },
  "artists": [{ "id": "0C0XlULifJtAgn6ZNCW2eu", "name": "The Killers" }],
  "playable": true
}
```

The server answers `playable` for the caller's market instead of returning a list of well over a hundred country codes. That shrinks the response, at the cost of making it cacheable per market rather than globally.

### Search

| Parameter | Required | Notes |
| :--- | :--- | :--- |
| `q` | yes | Query text |
| `type` | yes | Comma-separated: `track,artist,album,playlist` |
| `limit` | no | Per type; default 20, maximum 50 |
| `offset` | no | Pagination; cap the depth, since deep pages are expensive in a search engine |
| `market` | no | Defaults to the account's country |

```json title="response"
{
  "tracks": { "items": [], "total": 1000, "limit": 20, "offset": 0, "next": "/search?q=...&offset=20" },
  "artists": { "items": [], "total": 3, "limit": 20, "offset": 0, "next": null }
}
```

### Create and edit playlists

```json title="POST /me/playlists"
{ "name": "Road Trip", "description": "Songs for the drive", "public": false, "collaborative": false }
```

```json title="201 Created"
{
  "id": "7d2D2S5F4d0r33mDf0d33D",
  "name": "Road Trip",
  "owner": { "id": "user123", "display_name": "John" },
  "items": { "total": 0 },
  "snapshot_id": "MTY4MzI0"
}
```

The `snapshot_id` is optimistic concurrency for collaborative playlists: an edit states which version it was made against, so two people reordering at once do not silently overwrite each other. Creation should accept an idempotency key, so a retry on a flaky network does not make two "Road Trip" playlists.

### Rate limits

Starting limits for this design, per user and app over a sliding 30 seconds:

| Category | Requests | Why |
| :--- | :--- | :--- |
| Standard reads | 100 | Cheap and cacheable |
| Player control | 50 | Bursty when someone scrubs or skips |
| Search | 30 | Each query fans out across indexes |
| Playlist writes | 25 | Writes hit several tables |

### Spotify's public Web API

Spotify's public [Web API](https://developer.spotify.com/documentation/web-api) is a third-party integration surface and has narrowed considerably. In [November 2024](https://developer.spotify.com/blog/2024-11-27-changes-to-the-web-api), new use cases lost access to related artists, recommendations, audio features and audio analysis, among others; Spotify's stated reason was a more secure platform. In [February 2026](https://developer.spotify.com/blog/2026-02-06-update-on-developer-access-and-platform-security), Development Mode gained a Premium requirement, a five-user cap and a smaller endpoint set (with the endpoint cuts postponed for existing apps). Rate limits exist, but Spotify does not publish per-endpoint numbers, so clients should honour `429` and `Retry-After`.

In [December 2026](https://developer.spotify.com/blog/2026-12-08-updates-to-spotify-for-developers), Development Mode was renamed to the Personal tier, alongside new Business and Partner tiers, and some removed endpoints came back.

## Data model

| Data | Store in this design | Why |
| :--- | :--- | :--- |
| Catalogue | PostgreSQL | Relational, read-heavy, fits comfortably on replicas |
| Playlists, library | Cassandra or Bigtable | Keyed by user or playlist, must scale out |
| Listening history | Cassandra or Bigtable | Append-heavy time series |
| Search index | Elasticsearch | Text and prefix matching |
| Online ML features | Bigtable | Sparse, wide, low-latency reads |
| Hot metadata | Memcached or Redis | Absorb repeat reads |
| Analytics | Object storage and BigQuery | Batch scans |

For what Spotify has said: a [2015 post](https://engineering.atspotify.com/2015/1/personalization-at-spotify-using-cassandra) describes Cassandra holding user profile attributes and entity metadata for personalisation, replicated between its EU and North American data centres. That predates the move to Google Cloud, so do not read it as today's layout.

### Catalogue

```sql
CREATE TABLE artists (
    id   VARCHAR(22) PRIMARY KEY,
    name TEXT NOT NULL
);

CREATE TABLE albums (
    id           VARCHAR(22) PRIMARY KEY,
    name         TEXT NOT NULL,
    release_date DATE
);

CREATE TABLE tracks (
    id          VARCHAR(22) PRIMARY KEY,
    album_id    VARCHAR(22) NOT NULL REFERENCES albums (id),
    name        TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    explicit    BOOLEAN NOT NULL DEFAULT false,
    isrc        VARCHAR(12),  -- recording code, not unique across releases
    popularity  SMALLINT NOT NULL DEFAULT 0,
    preview_url TEXT,

    -- audio analysis
    tempo          DECIMAL(6,3),  -- BPM
    key            SMALLINT,      -- pitch class 0-11
    mode           SMALLINT,      -- 0 minor, 1 major
    time_signature SMALLINT,
    danceability   DECIMAL(4,3),
    energy         DECIMAL(4,3),
    valence        DECIMAL(4,3),

    created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE track_artists (
    track_id  VARCHAR(22) REFERENCES tracks (id),
    artist_id VARCHAR(22) REFERENCES artists (id),
    position  SMALLINT NOT NULL,
    PRIMARY KEY (track_id, artist_id)
);

CREATE INDEX idx_tracks_album ON tracks (album_id);
CREATE INDEX idx_tracks_isrc ON tracks (isrc);
CREATE INDEX idx_tracks_popularity ON tracks (popularity DESC);
```

Market availability (which track may play in which country, and when) belongs in its own table. It changes with licensing deals, not with the music, and every playback resolve checks it.

### Playlists and history

```sql title="Cassandra (CQL)"
CREATE TABLE playlists_by_user (
    user_id          text,
    playlist_id      text,
    name             text,
    description      text,
    is_public        boolean,
    is_collaborative boolean,
    created_at       timestamp,
    updated_at       timestamp,
    PRIMARY KEY (user_id, playlist_id)
);

CREATE TABLE playlist_items (
    playlist_id text,
    snapshot_id text static,  -- one value per playlist partition
    rank        text,         -- fractional index: a new key fits between any two
    item_id     timeuuid,
    track_id    text,
    added_by    text,
    added_at    timestamp,
    PRIMARY KEY (playlist_id, rank, item_id)
);

-- second view of the same items, for "recently added" order
CREATE TABLE playlist_items_by_added (
    playlist_id text,
    added_at    timestamp,
    item_id     timeuuid,
    track_id    text,
    PRIMARY KEY (playlist_id, added_at, item_id)
) WITH CLUSTERING ORDER BY (added_at DESC, item_id ASC);

-- counter columns cannot share a table with ordinary non-key columns
CREATE TABLE playlist_followers (
    playlist_id    text PRIMARY KEY,
    follower_count counter
);

CREATE TABLE listening_history (
    user_id     text,
    listened_at timestamp,
    track_id    text,
    context_uri text,
    ms_played   int,
    PRIMARY KEY (user_id, listened_at, track_id)
) WITH CLUSTERING ORDER BY (listened_at DESC, track_id ASC)
  AND default_time_to_live = 7776000;  -- 90 days
```

Why a wide-column store fits:

- Writes append to a log and an in-memory table, so a high write rate is cheap.
- Partitions spread by user or playlist, and capacity grows by adding nodes.
- Consistency is chosen per request: a quorum for playlist edits, something weaker for history.

The traps:

- Using an integer position as the clustering key looks simpler, until someone inserts at the top of a 5,000-track playlist and every row after it has to be rewritten. A rank string makes an insert one write and a move one delete plus one write.
- The static `snapshot_id` allows a compare-and-set on the playlist: a conditional batch within one partition applies the edit only if the snapshot still matches.
- Counter increments are not idempotent. A retried "follow" can count twice, so treat the follower number as approximate and recompute it from the follow relation now and then.
- A conditional batch cannot cover a second table. Update the "by added" view afterwards, and have a repair path for when the two drift.

The 90-day TTL is for the "recently played" feature. Royalty accounting needs the durable event stream: Spotify [uses its end-of-song event to pay labels and artists](https://engineering.atspotify.com/2019/11/spotifys-event-delivery-life-in-the-cloud).

## Search

### Query pipeline

```mermaid
flowchart LR
    Q[Query] --> P["Normalise and tokenise"]
    P --> C["Spell correction"]
    C --> E["Expand: synonyms, aliases"]
    E --> IDX["Search track, artist,<br/>album and playlist indexes"]
    IDX --> R["Personalised re-rank"]
    R --> D["Deduplicate"]
    D --> OUT[Response]
```

Typeahead takes a shortcut: prefix match, no spell correction on very short input, and heavy caching of popular prefixes. It has the tighter budget (p99 under 50 ms against 200 ms for full search). New releases should be indexed within four hours, fed by catalogue change events.

### Index and typeahead

```json title="index definition"
{
  "settings": {
    "analysis": {
      "tokenizer": {
        "prefix": { "type": "edge_ngram", "min_gram": 1, "max_gram": 20, "token_chars": ["letter", "digit"] }
      },
      "analyzer": {
        "prefix": { "tokenizer": "prefix", "filter": ["lowercase"] }
      }
    }
  },
  "mappings": {
    "properties": {
      "track_id": { "type": "keyword" },
      "name": {
        "type": "text",
        "fields": {
          "exact": { "type": "keyword" },
          "prefix": { "type": "text", "analyzer": "prefix", "search_analyzer": "standard" }
        }
      },
      "artist_names": {
        "type": "text",
        "fields": {
          "exact": { "type": "keyword" },
          "prefix": { "type": "text", "analyzer": "prefix", "search_analyzer": "standard" }
        }
      },
      "album_name": { "type": "text" },
      "popularity": { "type": "integer" },
      "duration_ms": { "type": "integer" },
      "explicit": { "type": "boolean" },
      "release_date": { "type": "date" },
      "available_markets": { "type": "keyword" }
    }
  }
}
```

```json title="typeahead query"
{
  "query": {
    "bool": {
      "must": {
        "multi_match": {
          "query": "mr bright",
          "type": "cross_fields",
          "operator": "and",
          "fields": ["name.prefix", "artist_names.prefix"]
        }
      },
      "filter": { "term": { "available_markets": "IN" } }
    }
  },
  "sort": ["_score", { "popularity": "desc" }],
  "size": 10
}
```

The `search_analyzer` matters. Without it the query is also split into prefixes, and "bright" matches anything starting with "b".

### Ranking

| Signal | Starting weight | Description |
| :--- | :--- | :--- |
| Text relevance | 0.35 | BM25 score from the search engine |
| Popularity | 0.25 | Stream count, log-scaled |
| User affinity | 0.25 | From listening history |
| Freshness | 0.15 | Decaying boost for new releases |

Market availability is a filter, not a ranking signal: a track the user cannot play is not a slightly worse result. The same recording often appears on a single, an album and several compilations, so collapse results by recording code (ISRC) after ranking.

```python title="rerank.py"
import math

W = {"text": 0.35, "popularity": 0.25, "affinity": 0.25, "freshness": 0.15}

def score(hit, affinity, today):
    age_days = max((today - hit["released"]).days, 0)
    features = {
        "text": hit["bm25"] / (hit["bm25"] + 10),  # squash to 0..1
        "popularity": math.log1p(hit["plays"]) / math.log1p(1e10),
        "affinity": affinity.get(hit["artist"], 0.0),
        "freshness": math.exp(-age_days / 30),
    }
    return sum(W[name] * value for name, value in features.items())

def rerank(hits, affinity, market, today, limit=10):
    playable = [h for h in hits if market in h["markets"]]
    playable.sort(key=lambda h: score(h, affinity, today), reverse=True)
    best = {}
    for h in playable:
        best.setdefault(h["isrc"] or h["id"], h)
    return list(best.values())[:limit]
```

Hand-set weights are only a starting point. Once click and play logs exist, learn them.

## Event delivery

Every play, skip, search and save produces an event. At an assumed 200 events per daily user that is 72 billion a day, about 830k per second on average. Treat it as a floor: Spotify reported [more than 8 million events per second at peak](https://engineering.atspotify.com/2019/11/spotifys-event-delivery-life-in-the-cloud) in early 2019, across client and internal events.

Spotify's original system ran on Kafka 0.7 and counted an event as safe only once it was written to Hadoop, which made the [Hadoop cluster a single point of failure](https://engineering.atspotify.com/2016/02/spotifys-event-delivery-the-road-to-the-cloud-part-i). The replacement was built on Cloud Pub/Sub, [load-tested at 2 million messages per second](https://cloud.google.com/blog/products/gcp/spotifys-journey-to-cloud-why-spotify-migrated-its-event-delivery-system-from-kafka-to-google-cloud-pubsub) before selection, run alongside the old one, and fully took over by February 2017.

```mermaid
flowchart LR
    C[Clients and services] --> ES[Event service]
    ES --> T["Pub/Sub topic<br/>per event type"]
    T --> ETL["ETL per event type<br/>dedupe, protect sensitive fields"]
    ETL --> GCS[("Hourly partitions<br/>in Cloud Storage")]
    GCS --> BQ[(BigQuery)]
    GCS --> BATCH[Batch pipelines]
```

Design ideas from the [2019 write-up](https://engineering.atspotify.com/2019/11/spotifys-event-delivery-life-in-the-cloud) that transfer well:

- **Isolate by event type.** A noisy or broken type gets its own queue and cannot stall the royalty data.
- **Rank event types.** High, normal and low importance had delivery objectives of a few hours, 24 hours and 72 hours.
- **Liveness over lateness.** Each type closes its hourly buckets independently; one late bucket does not block the rest.

Note the time scale: hours. Anything that reacts within a listening session (skips changing what plays next) needs a separate streaming path from the same topics to an online feature store:

```mermaid
flowchart LR
    T["Pub/Sub topics"] --> S["Streaming job<br/>sessionise, aggregate"]
    S --> FS[("Online feature store")]
    FS --> R["Ranking at request time"]
    T --> B["Hourly batch"]
    B --> TR["Training and batch playlists"]
```

The two paths compute some of the same features. Define them once, or the model will train on one definition and serve on another.

Under backpressure, shed or delay by importance: impressions and UI telemetry first, playback and billing events last. Give every event an ID at the client so that retries can be deduplicated.

## Recommendations

### Two stages

Scoring 100 million tracks per request is not an option, so retrieve a few hundred or thousand candidates cheaply, then rank them properly.

```mermaid
flowchart TB
    subgraph Offline
        H[Listening history] --> CF[Collaborative filtering]
        AU[Audio analysis] --> CB[Content model]
        TX["Playlist titles and text"] --> NLP[Text model]
        CF --> V[(User and track vectors)]
        CB --> V
        NLP --> V
        V --> ANN["Nearest-neighbour index"]
    end
    subgraph Online
        REQ[Request] --> RET[Retrieve candidates]
        RET --> RANK["Rank: trees or neural net"]
        RANK --> RULES["Diversity, freshness, market"]
    end
    ANN --> RET
```

The candidate sources cover each other's blind spots: collaborative filtering is strong for popular music and useless for a track nobody has played, audio analysis works on the day of release, and text captures context that audio misses.

### Collaborative filtering

Factorise the sparse user–track matrix into two small ones, `R ≈ U × Vᵀ`, with one row of `U` per user (800M × 128 here) and one row of `V` per track (100M × 128).

Listening is *implicit* feedback: there are play counts, not star ratings, and a missing play is weak evidence of dislike. The standard treatment, from [Hu, Koren and Volinsky](http://yifanhu.net/PUB/cf.pdf), predicts a yes/no preference `p` (played or not) and weights each cell by a confidence that grows with the play count `r`:

```text
confidence:  c_ui = 1 + alpha * r_ui
minimise:    sum over u,i of c_ui * (p_ui - x_u . y_i)^2  +  lambda * (|x_u|^2 + |y_i|^2)
```

Alternating least squares solves it: fix the track vectors and every user becomes an independent least-squares problem, then swap. That parallelises well, for example with Spark's ALS in implicit mode. A reasonable schedule is a weekly full retrain, plus *fold-in* for new or very active users: solve one user's vector against the frozen track vectors, without retraining anything else.

### Content and text

Spotify bought [The Echo Nest in March 2014](https://techcrunch.com/2014/03/07/spotify-echo-nest-100m/) (reportedly for \$100 million). Its style of analysis is visible in the [audio features](https://developer.spotify.com/documentation/web-api/reference/get-audio-features) the public Web API documented:

| Feature | Range | Meaning |
| :--- | :--- | :--- |
| Tempo | BPM | Estimated speed |
| Key | pitch class | 0 = C, 1 = C♯ and so on |
| Mode | 0 or 1 | Minor or major |
| Danceability | 0 to 1 | Suitability for dancing: rhythm stability, beat strength |
| Energy | 0 to 1 | Perceived intensity |
| Valence | 0 to 1 | How positive it sounds |
| Speechiness | 0 to 1 | Presence of spoken words |
| Acousticness | 0 to 1 | Confidence that the track is acoustic |
| Instrumentalness | 0 to 1 | Likelihood of no vocals |
| Liveness | 0 to 1 | Likelihood of an audience |

For text, one approach is to treat each playlist as a sentence and each track as a word, then train Word2Vec-style embeddings: tracks that keep the same company end up close together. Playlist titles and editorial copy add labels such as "songs for a rainy commute".

The sizes are worth doing once. With 128 dimensions in 32-bit floats, 100 million track vectors take about 51 GB and 800 million user vectors about 410 GB, before index overhead. The dimension is a design choice.

### Nearest neighbours: Annoy, then Voyager

Spotify open-sourced [Annoy](https://github.com/spotify/annoy) in 2013. It builds a forest of random-projection trees into a read-only file that is memory-mapped, so many processes share one copy of the index. That matters for serving: retrieval workers page in the same file and start without deserialising anything. The limitation is that no items can be added after the trees are built, so the index is rebuilt and swapped.

In October 2023 it released [Voyager](https://engineering.atspotify.com/2023/10/introducing-voyager-spotifys-new-nearest-neighbor-search-library), built on hnswlib (HNSW graphs), with Python and Java bindings, and said it had been serving production traffic since 2022. Spotify's figures against Annoy: more than 10x the speed at the same recall, or up to 50% more accuracy at the same speed, and up to 4x less memory using 8-bit (E4M3) vectors. It also offers corruption detection in index files and stream-based I/O, so an index can be loaded straight from object storage instead of being baked into an image.

For serving, over-retrieve (a few thousand candidates) from the approximate index, then rank them with a heavier model that also sees the user's context and the track's freshness. Errors in the cheap stage cost recall that the expensive stage cannot win back.

### Discover Weekly

Discover Weekly has arrived [every Monday since 2015](https://newsroom.spotify.com/2025-06-30/discover-weekly-turns-10-celebrating-100-billion-tracks-streamed-and-a-decade-of-personalized-discovery/), a 30-track playlist, and had passed 100 billion streamed tracks by June 2025. A weekly batch design for something like it:

1. Build a taste profile from recent listening: weights over genres, artists and moods.
2. Gather candidates from listeners with similar vectors and their playlists, and from audio neighbours.
3. Remove what the user has already heard or disliked, respect the explicit-content setting, and drop what cannot play in their market.
4. Cap the share per artist and genre so one obsession does not take over.
5. Rank by predicted save or skip, and keep the top 30.

Computing it in batch means the serving path on Monday is a key-value read, and a failed pipeline leaves last week's list in place.

### Generative retrieval

Spotify has since been moving parts of this pipeline to large language models. It [introduced LLM-based generative recommendations for podcasts in January 2026](https://engineering.atspotify.com/2026/10/advancing-generative-recommendation-inference-our-collaboration-with-nvidia-on-tensorrt-llm): the model generates *semantic IDs* with beam search, and those map back to catalogue items. Retrieval becomes token generation, which moves the cost from vector indexes to GPU inference.

## Offline mode

### Download flow

Spotify [allows Premium users 10,000 tracks on each of up to 5 devices](https://support.spotify.com/us/article/listen-offline/), and each device must go online at least once every 30 days so that plays can be reported.

```mermaid
flowchart LR
    U[Download playlist] --> Q[Download queue]
    Q --> PR["Priority scheduler<br/>explicit requests first"]
    PR --> F["Parallel, resumable<br/>range fetches"]
    PR --> K["Fetch licence and keys"]
    F --> FILES[("Encrypted audio files")]
    K --> DB[("SQLite: metadata<br/>and wrapped keys")]
    FILES --> PL[Offline player]
    DB --> PL
```

Space adds up quickly. Assuming three-minute songs:

```text
Playlist: Road Trip (50 tracks)        Device storage free: 2.1 GB
  Normal      ~110 MB
  Very high   ~360 MB
  Lossless    ~1.5 GB
Full library of 10,000 tracks at Very high: ~72 GB
```

### Licences and keys

Spotify does not publish how its native DRM works. Its web player relies on the browser's protected-content support (the [help page](https://support.spotify.com/us/article/web-player-help/) asks users to enable Widevine). A reasonable design:

- Files stay encrypted at rest, exactly as downloaded, each with its own content key. A counter mode such as AES-CTR suits this, because decryption can start at any offset, which keeps seeking and range requests simple. Pair it with an integrity check, since CTR alone detects no tampering.
- The licence service returns content keys wrapped for one device. The device key lives in the platform keystore (iOS Keychain with Secure Enclave protection, Android Keystore).
- Licences expire after 30 days and renew quietly whenever the device is online.
- Playback never needs the network while the licence is valid.
- Plays made offline are queued locally and uploaded later, with idempotency keys so a retry does not count twice.

| Constraint | Value | Reason |
| :--- | :--- | :--- |
| Offline validity | 30 days | Play data must come back so artists can be paid |
| Devices with downloads | 5 | Limits account sharing |
| Tracks per device | 10,000 | Bounds licence and storage bookkeeping |

The values are Spotify's; the reason for the first is [the one it gives](https://support.spotify.com/us/article/listen-offline/), the other two are inferred.

### Download priority

```python title="download_plan.py"
def plan_downloads(tracks, free_bytes, requested, recent):
    """tracks: dicts with id, size, bytes_done, position. Returns ids to fetch, in order."""
    def score(t):
        return (100 * (t["id"] in requested)   # the user tapped this one
                + 50 * (t["id"] in recent)     # likely to be played again
                + 30 * (t["bytes_done"] > 0))  # finish what was started

    plan = []
    for t in sorted(tracks, key=lambda t: (-score(t), t["position"])):
        need = t["size"] - t["bytes_done"]
        if need <= free_bytes:
            plan.append(t["id"])
            free_bytes -= need
    return plan
```

Check space against the remaining bytes, write to a temporary file, and mark a track available only when its length and checksum match.

### Sync and eviction

Sync compares the playlist's `snapshot_id` with the local one and fetches only the difference. For eviction, treat the two kinds of local data differently: explicit downloads are removed only when the user removes them or loses entitlement, while the automatic cache can be trimmed at any time.

```python title="evict.py"
def evict(items, need_bytes, now, followed):
    """items: dicts with id, size, last_played, pinned, playlist_id."""
    cache = [t for t in items if not t["pinned"]]  # never touch downloads
    cache.sort(key=lambda t: (
        t["playlist_id"] in followed,              # unfollowed playlists first
        now - t["last_played"] < 90 * 86400,       # then not played in 90 days
        t["last_played"],                          # then least recently used
    ))
    freed, victims = 0, []
    for t in cache:
        if freed >= need_bytes:
            break
        victims.append(t["id"])
        freed += t["size"]
    return victims
```

Deleting someone's downloads the night before a flight is a memorable bug.

## Spotify Connect

Connect lets a phone control playback on a speaker, TV or car. The speaker streams the audio itself; the phone is a remote.

```mermaid
sequenceDiagram
    participant Phone
    participant Speaker
    participant Cloud as Spotify backend
    participant CDN as Audio CDN

    Phone->>Speaker: Discover via mDNS (_spotify-connect._tcp)
    Phone->>Speaker: Log in over local HTTP (ZeroConf API)
    Speaker->>Cloud: Authenticate and register
    Phone->>Cloud: Transfer playback to speaker
    Cloud-->>Speaker: You are now the active device
    Speaker->>CDN: Fetch audio ranges
    Speaker->>Cloud: Report position, state and buffer health
    Phone->>Cloud: Pause, skip, volume
    Cloud-->>Speaker: Apply command
```

- **Local discovery and login.** Devices advertise themselves with mDNS/DNS-SD, and the app logs the device in over HTTP [without the user typing a password](https://developer.spotify.com/documentation/commercial-hardware/implementation/guides/zeroconf).
- **Device integration.** Hardware partners use Spotify's Embedded SDK, which reports events through [callbacks such as `kSpPlaybackNotifyBecameActive`](https://developer.spotify.com/documentation/commercial-hardware/implementation/guides/connect-basics). The application renders the audio and applies volume. The SDK is available to approved partners only.
- **Third parties** can move playback between a user's devices with the Web API's [Transfer Playback](https://developer.spotify.com/documentation/web-api/reference/transfer-a-users-playback) call (`PUT /me/player`), which needs Premium.

In the design, the backend holds the authoritative player state (queue, position, active device) and every controller subscribes to changes. Send position as "offset at time T, playing" so that clients can advance their own progress bars without a message every second. Give each state change a version, so a stale command from a phone that just woke up is rejected.

## Client design

### Player state

```typescript title="player-state.ts"
interface Track {
  id: string
  durationMs: number
}

interface PlayerState {
  currentTrack: Track | null
  positionMs: number
  isPlaying: boolean

  queue: Track[]
  queuePosition: number
  context: { type: "playlist" | "album" | "artist" | "search"; uri: string }

  shuffle: boolean
  repeatMode: "off" | "context" | "track"

  activeDeviceId: string
  volume: number
  version: number // bumped by the server on every change
}
```

- Apply user actions locally at once, then reconcile with the server's answer.
- Keep a persistent connection (a WebSocket, say) for changes made elsewhere.
- Accept a server update only if its `version` is newer than what is shown.

### Buffering

The buffer works in bytes; the seek table converts the playback position into an offset.

```typescript title="chunk-buffer.ts"
const CHUNK = 512 * 1024

class ChunkBuffer {
  private chunks = new Map<number, ArrayBuffer>()
  private inFlight = new Map<number, Promise<void>>()
  private abort = new AbortController()

  constructor(
    private url: string,
    private size: number,
    private bytesPerSecond: number,
    private aheadSeconds = 30,
  ) {}

  async ensureBuffered(byteOffset: number): Promise<void> {
    const { signal } = this.abort
    const first = Math.floor(byteOffset / CHUNK)
    const end = Math.min(this.size, byteOffset + this.aheadSeconds * this.bytesPerSecond)
    const last = Math.floor((end - 1) / CHUNK)

    // keep two chunks behind the playhead for small rewinds
    for (const i of this.chunks.keys()) {
      if (i < first - 2 || i > last) this.chunks.delete(i)
    }
    for (let i = first; i <= last && !signal.aborted; i++) {
      await this.load(i, signal)
    }
  }

  /** Call on seek: drop requests that are no longer wanted. */
  cancel(): void {
    this.abort.abort()
    this.abort = new AbortController()
    this.inFlight.clear()
  }

  private load(i: number, signal: AbortSignal): Promise<void> {
    if (this.chunks.has(i)) return Promise.resolve()
    let pending = this.inFlight.get(i)
    if (!pending) {
      const request: Promise<void> = this.fetchChunk(i, signal).finally(() => {
        if (this.inFlight.get(i) === request) this.inFlight.delete(i)
      })
      this.inFlight.set(i, request)
      pending = request
    }
    return pending
  }

  private async fetchChunk(i: number, signal: AbortSignal): Promise<void> {
    const range = `bytes=${i * CHUNK}-${Math.min(this.size, (i + 1) * CHUNK) - 1}`
    try {
      const res = await fetch(this.url, { headers: { Range: range }, signal })
      if (res.status !== 206) throw new Error(`range request failed: ${res.status}`)
      const data = await res.arrayBuffer()
      if (!signal.aborted) this.chunks.set(i, data)
    } catch (error) {
      if (!signal.aborted) throw error
    }
  }
}
```

The caller handles the error: retry on the next CDN, or resolve again after a `403`.

### Crossfade in the browser

With audio you can decode yourself, Web Audio schedules a sample-accurate, equal-power crossfade:

```javascript title="crossfade.js"
// outgoing: { source, gain } for the track now playing
function crossfade(ctx, outgoing, nextBuffer, seconds) {
  const start = ctx.currentTime
  const source = new AudioBufferSourceNode(ctx, { buffer: nextBuffer })
  const gain = new GainNode(ctx, { gain: 0 })
  source.connect(gain).connect(ctx.destination)

  const fadeIn = Float32Array.from({ length: 64 }, (_, i) => Math.sin((i / 63) * (Math.PI / 2)))
  const fadeOut = fadeIn.slice().reverse()
  gain.gain.setValueCurveAtTime(fadeIn, start, seconds)
  outgoing.gain.gain.setValueCurveAtTime(fadeOut, start, seconds)

  source.start(start)
  outgoing.source.stop(start + seconds)
  return { source, gain }
}
```

Two limits. An `AudioBuffer` holds decoded samples, so three minutes of 44.1 kHz stereo is about 63 MB per track. And DRM-protected media played through Encrypted Media Extensions does not hand samples to page script, so a protected web player has to crossfade by ramping the volume of two media elements.

### Mobile constraints

| Constraint | Mitigation |
| :--- | :--- |
| Battery | Fetch in bursts so the radio can sleep; use hardware-friendly codecs where possible |
| Data usage | Adapt quality, default downloads to Wi-Fi |
| Memory | Bound the buffer, lazy-load images |
| Background playback | iOS background audio mode; Android foreground service |
| Offline | SQLite for metadata, encrypted files for audio |

## Infrastructure

### A Google Cloud mapping

This maps the design onto Google Cloud services. It is not Spotify's architecture diagram.

```mermaid
flowchart TB
    LB[Cloud Load Balancing] --> GKE["Services on GKE"]
    GKE --> SP[("Spanner<br/>accounts, entitlements")]
    GKE --> BT[("Bigtable<br/>features, history")]
    GKE --> GCS[("Cloud Storage<br/>audio")]
    GKE --> PS[Pub/Sub]
    PS --> DF[Dataflow]
    DF --> BQ[(BigQuery)]
    BQ --> TR[Model training]
    TR --> SERVE[Model serving]
```

| Service | Used for | Why this one |
| :--- | :--- | :--- |
| GKE | Stateless services | Autoscaling and one deployment model |
| Spanner | Data that must be correct everywhere | Strong consistency across regions |
| Bigtable | Features and time series | High write rate, low-latency key reads |
| Cloud Storage | Audio and event partitions | Durable, cheap, CDN-friendly |
| Pub/Sub and Dataflow | Events | Managed fan-out and stream or batch processing |
| BigQuery | Analytics | Large scans with no cluster to run |

### Multi-region

Serve from at least three geographies, for example one region each in the Americas, Europe and Asia-Pacific. Decide per data type what consistency is worth:

| Data | Replication | Trade-off |
| :--- | :--- | :--- |
| Audio and artwork | Multi-region storage behind the CDN | Immutable, so replication is easy |
| Account and subscription | Multi-region, strongly consistent | Slower writes, but nobody loses Premium by changing region |
| Playlists and history | Asynchronous, written in the home region | Fast writes, briefly stale elsewhere |
| Analytics | One region per dataset, copied as needed | Cross-region scans are slow and costly |

Active-active for reads is straightforward. For writes, give each user a home region and fail it over deliberately, so that two regions never accept conflicting edits by accident.

### The real migration

Spotify [announced the move to Google Cloud in February 2016](https://cloud.google.com/blog/products/gcp/spotify-chooses-google-cloud-platform-to-power-data-infrastructure), with a [reported \$450 million commitment over three years](https://www.computerworld.com/article/1655983/how-spotify-migrated-everything-from-on-premise-to-google-cloud-platform.html). That 2018 account of the teams' conference talk is worth reading for the method:

- **Services.** Nearly 1,200 microservices moved in week-long sprints of 50 to 70. Moving the services and moving user traffic were separate roadmaps, so traffic could shift gradually. The migration team induced failures in the new environment to check that owners noticed.
- **Data.** About 20,000 daily jobs, too entangled for one cutover: even at 160 Gbps, copying the Hadoop cluster would have taken two months. Teams copied their inputs, ported the job, and copied outputs back while downstream consumers were still on premises.
- **Forklift or rewrite.** Teams could lift and shift or rewrite. Partway through they were told to stop rewriting and just migrate.
- **Result.** All users were on Google Cloud by December 2017, and the last data centres were due to close by the end of 2018. The account puts BigQuery use at 10 million queries and scheduled jobs a month, processing 500 petabytes.

For events, the same pattern applied: run the new delivery system beside the old one, compare completeness, then switch.

### Developer platform

With hundreds of squads, finding out who owns a service is itself a system. Spotify [open-sourced its developer portal, Backstage, in March 2020](https://backstage.io/blog/2020/03/16/announcing-backstage/). It joined the CNCF that September and reached [incubating status in March 2022](https://www.cncf.io/projects/backstage/). It provides:

- a **software catalogue** of services, owners and dependencies;
- **TechDocs**, documentation kept with the code and shown next to the service;
- **software templates** that scaffold new services along a supported path;
- **plugins** for CI, monitoring, cost and the rest.

By April 2025 Spotify said [more than 3,000 companies had adopted it](https://engineering.atspotify.com/2025/4/celebrating-five-years-of-backstage), and it also sells a hosted edition, Spotify Portal for Backstage.

## Failure modes

| Failure | Detection | Response in this design |
| :--- | :--- | :--- |
| One CDN degraded in a region | Per-CDN latency and error reports from players | Client takes the next CDN in its ranked list; cap retries |
| Bad configuration on all CDNs or a bad certificate | Synthetic probes from many regions | Roll back; keep playing from device cache and downloads |
| Origin overloaded after a purge or a big release | Origin request rate, shield hit ratio | Request coalescing at the shield; pre-warm known releases |
| Licence service down | Key request errors | Cached keys and downloads keep working; new plays fail unless the key was prefetched |
| Recommendation pipeline late | Freshness metrics per surface | Serve the last good result; re-run incrementally |
| Event ingestion backed up | Queue age per event type | Delay low-importance types first; buffer on the client |
| Mesh control plane unavailable | Configuration staleness, sudden RPC errors across services | Clients keep the last good endpoints; freeze deploys; fall back to DNS |
| Everyone reconnects at once | Request rate spike after recovery | Jittered backoff, load shedding, staged restore |

## Outages Spotify has written up

Real incident reports are a good check on a design-time table like the one above. The common thread is shared infrastructure that every request depends on.

### 8 March 2022: service discovery

Some Spotify services used Google Cloud Traffic Director, an xDS control plane, for discovery. It [had an outage of its own](https://status.cloud.google.com/incidents/LuGcJVjNTeC5Sb9pSJ9o): a code change assumed a configuration data migration had finished when it had not, and configurations were deleted. Combined with a bug in the gRPC client library, this [logged users out and stopped them logging back in](https://engineering.atspotify.com/2022/03/incident-report-spotify-outage-on-march-8). Spotify reverted the affected services to DNS-based discovery; the incident ran from about 18:12 to 20:35 UTC.

The old mechanism was the escape hatch. Keep one until the new mechanism has earned its place.

### 16 April 2025: the perimeter

Spotify changed the order of its custom Envoy filters and, judging the change low-risk, [applied it to all regions at once](https://engineering.atspotify.com/2025/5/incident-report-spotify-outage-on-april-16-2025). The new order triggered a filter bug that crashed every Envoy instance. Client retries then flooded the restarting proxies, whose maximum heap size was set higher than their Kubernetes memory limit, so they were killed and restarted in a loop. Asia-Pacific survived because it was a quiet time of day there. The fix was more perimeter capacity, and the outage lasted from about 12:20 to 15:45 UTC.

There is no such thing as a low-risk change that ships everywhere simultaneously.

### 29 September 2026: autoscaling

Two independently tested changes to the deployment system conflicted, and Argo CD began [resetting replica counts to their configured minimum on every sync](https://engineering.atspotify.com/2026/11/september-29-outage-incident-report-what-we-learnt), overriding the autoscaler. A service critical to keeping users logged in was among those scaled down. Apps then needed new access tokens all at once, and at the start of recovery the login system was handling 200 times its normal traffic. Errors began at 13:45 UTC; all-clear came at 19:34.

Check what your minimum replica count would do if it suddenly became your replica count.

## Decisions worth remembering

| Decision | Gain | Cost |
| :--- | :--- | :--- |
| Whole files with range requests, no segments | Simple cache and client, fast start | Client needs seek tables and its own adaptation logic |
| Several CDNs | Survive a vendor failure, price leverage | Colder caches, configuration drift |
| Download and cache on device | Instant replays, offline use, less egress | Key management, sync, eviction |
| Events isolated by type and importance | Critical data survives noisy neighbours | Many pipelines to operate |
| Precomputed recommendations | Cheap serving, graceful staleness | Slow to react to the current session |
| Proxyless mesh | No sidecar overhead | Library bugs reach every service |

A Spotify-shaped design earns its complexity when audio is served to hundreds of millions of people, personalisation is a main reason to choose the product, and licensing demands protected offline playback. With one of those missing, drop the corresponding machinery: one CDN, one database and a popularity-based shelf go a long way.

## References

- [Smoother Streaming with BBR](https://engineering.atspotify.com/2018/08/smoother-streaming-with-bbr), Spotify Engineering, 2018
- [How Spotify Aligned CDN Services](https://engineering.atspotify.com/2020/02/how-spotify-aligned-cdn-services-for-a-lightning-fast-streaming-experience), Spotify Engineering, 2020
- [Spotify: Large Scale, Low Latency, P2P Music-on-Demand Streaming](https://doi.org/10.1109/p2p.2010.5569963), Kreitz and Niemelä, IEEE P2P 2010
- [How We Moved Spotify to a Proxyless gRPC Service Mesh](https://www.youtube.com/watch?v=2_ECK6v_yXc), KubeCon talk, 2025
- Event delivery: [the road to the cloud](https://engineering.atspotify.com/2016/02/spotifys-event-delivery-the-road-to-the-cloud-part-i) (2016) and [life in the cloud](https://engineering.atspotify.com/2019/11/spotifys-event-delivery-life-in-the-cloud) (2019)
- [Personalization at Spotify using Cassandra](https://engineering.atspotify.com/2015/1/personalization-at-spotify-using-cassandra), 2015
- [Introducing Voyager](https://engineering.atspotify.com/2023/10/introducing-voyager-spotifys-new-nearest-neighbor-search-library), 2023
- [Generative recommendation inference](https://engineering.atspotify.com/2026/10/advancing-generative-recommendation-inference-our-collaboration-with-nvidia-on-tensorrt-llm), 2026
- Incident reports: [March 2022](https://engineering.atspotify.com/2022/03/incident-report-spotify-outage-on-march-8) and [April 2025](https://engineering.atspotify.com/2025/5/incident-report-spotify-outage-on-april-16-2025)
- [September 2026 incident report](https://engineering.atspotify.com/2026/11/september-29-outage-incident-report-what-we-learnt)
- Spotify support: [audio quality](https://support.spotify.com/us/article/audio-quality/), [offline listening](https://support.spotify.com/us/article/listen-offline/)
- Spotify for Developers: [Connect basics](https://developer.spotify.com/documentation/commercial-hardware/implementation/guides/connect-basics), [ZeroConf API](https://developer.spotify.com/documentation/commercial-hardware/implementation/guides/zeroconf)
- [Developer tier changes](https://developer.spotify.com/blog/2026-12-08-updates-to-spotify-for-developers), December 2026
- [Spotify Q3 2026 results](https://newsroom.spotify.com/2026-10-22/spotify-q3-2026-earnings/)
