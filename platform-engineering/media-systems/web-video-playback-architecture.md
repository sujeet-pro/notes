---
title: "Web Video Playback Architecture: HLS, DASH, and Low Latency"
description: "The complete video delivery pipeline from codecs (H.264, HEVC, AV1) and containers to adaptive streaming with HLS and DASH, DRM fragmentation, and ultra-low latency techniques — including protocol internals, design trade-offs, and production failure modes."
date: 2025-02-20
lastVerified: 2027-01-02
tags: [media, architecture, networking, "web-platform", "platform-engineering"]
---
# Web Video Playback Architecture: HLS, DASH, and Low Latency

Playing video on the web means handing a browser a stream that survives bad networks, fussy decoders and three incompatible DRM systems. This note follows that stream from codec to `<video>` element: compression, packaging, HLS and DASH, DRM, low latency, client playback, and the ways it breaks in production.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Prep["Content Preparation"]
        direction TB
        SRC[Mezzanine Source] --> ENC["Encode<br/>H.264 / HEVC / AV1"]
        ENC --> PKG["Package<br/>fMP4 / CMAF"]
        PKG --> ENCRYPT["Encrypt<br/>CENC (cenc / cbcs)"]
    end

    subgraph Origin["Origin and Manifests"]
        direction TB
        STORE[(Object Store)]
        MAN["Manifest<br/>HLS .m3u8 / DASH .mpd"]
        STORE --- MAN
    end

    subgraph Edge["Delivery"]
        direction TB
        CDN["CDN PoPs"]
        LIC["DRM License<br/>Servers"]
    end

    subgraph Client["Playback"]
        direction TB
        ABR["ABR Logic<br/>(throughput + buffer)"]
        MSE["MSE / ManagedMediaSource"]
        CDM["CDM<br/>Widevine / FairPlay / PlayReady"]
        DEC[Decoder]
        OUT[HTMLMediaElement]
        ABR --> MSE --> DEC --> OUT
        CDM --> DEC
    end

    ENCRYPT --> STORE
    STORE --> CDN
    MAN --> CDN
    CDN --> ABR
    LIC --> CDM
```

*The pipeline: encode, package into CMAF segments, encrypt once, publish manifests, deliver through a CDN, and let the player choose quality.*

## The core model

The network is unpredictable, so **adaptive bitrate (ABR) streaming** encodes each video at several quality levels, cuts every level into short segments, and lets the player choose the level segment by segment.

- **Codecs** remove spatial and temporal redundancy. Better compression costs more compute and needs newer decoders.
- **Containers** package the compressed streams into addressable segments. CMAF (Common Media Application Format) lets HLS and DASH share them.
- **Manifests** list the segments and quality levels: `.m3u8` playlists in HLS, an XML MPD (Media Presentation Description) in DASH.
- **The client drives.** It watches buffer level, throughput and device capability, then requests segments. Apart from low-latency extensions, the server just serves files.
- **Latency is a dial.** Each step down costs some scale or resilience.
- **DRM is fragmented.** One encrypted file can serve several DRM systems, but each needs its own license exchange.

| Approach             | Typical latency | Why                                                         |
| -------------------- | --------------- | ----------------------------------------------------------- |
| Traditional HLS/DASH | 10-20 s         | Segment duration (4-6 s) × buffer depth, plus delivery      |
| LL-HLS / LL-DASH     | 2-5 s           | Partial segments or chunks sent before the segment is done  |
| WebRTC               | <500 ms         | UDP transport, minimal buffering, no HTTP request per chunk |

## From one file to adaptive streaming

The simplest approach serves one MP4. Browsers can start playing before the download finishes (progressive download), but the viewer is stuck with one quality, and seeking beyond what has arrived needs help.

That help is the HTTP Range request, which lets a player ask for specific bytes, so it can jump to a timestamp or resume after a dropped connection:

```http
GET /video.mp4 HTTP/1.1

HTTP/1.1 200 OK
Accept-Ranges: bytes
Content-Type: video/mp4
Content-Length: 158008374

GET /video.mp4 HTTP/1.1
Range: bytes=107380736-

HTTP/1.1 206 Partial Content
Content-Type: video/mp4
Content-Range: bytes 107380736-158008373/158008374
Content-Length: 50627638
```

Range requests are still a perfectly good answer for short clips, internal tools on predictable networks, upload previews and small audiences.

They cannot fix the single fixed bitrate. Even with several MP4 files at different bitrates, a player cannot switch cleanly mid-stream, because a timestamp does not map to the same byte offset in differently compressed files. One high-bitrate file means constant buffering on slow mobile networks, and wasted bandwidth when viewers leave early.

ABR inverts the model. The video is pre-processed into several renditions, each split into segments, and a manifest maps them all. The player picks the next segment based on what it measures.

Segments (typically 2-10 seconds) buy four things:

- **Quality switching** at segment boundaries, without seeking
- **CDN caching**, since each segment is an ordinary object with its own URL
- **Error recovery**, since a bad segment costs only a few seconds
- **Plain HTTP**, with no special server

The price is request volume and manifest overhead: a 2-hour film in 6-second segments is 1,200 segments per track.

## Codecs and compression

A codec (coder-decoder) is what makes video small enough to send. Three techniques do most of the work:

- **Intra-frame coding (I-frames)** compresses a frame on its own, using similarity between neighboring pixels.
- **Inter-frame coding (P/B-frames)** stores only the differences from other frames, using motion vectors.
- **Transform coding** converts pixel blocks to the frequency domain (a DCT or similar), quantizes, and entropy-codes the result.

Raw 1080p30 video is about 1.5 Gbps as 8-bit RGB, or about 750 Mbps with 4:2:0 chroma subsampling. A delivery codec brings that down to single-digit Mbps.

### Video codecs compared

The bitrates and efficiency figures are rules of thumb. Real results depend on content, encoder, preset and quality target.

| Attribute                 | H.264 (AVC)                   | H.265 (HEVC)              | AV1                           |
| ------------------------- | ----------------------------- | ------------------------- | ----------------------------- |
| Standardized              | 2003                          | 2013                      | 2018                          |
| Compression efficiency    | Baseline                      | ~50% better than H.264    | ~30% better than HEVC         |
| Typical bitrate (1080p30) | 5-10 Mbps                     | 3-5 Mbps                  | 2-3 Mbps                      |
| Best fit                  | Universal reach, live, ads    | 4K and HDR                | High-volume VOD               |
| Licensing                 | Patent pool                   | Patent pools              | Royalty-free by design, disputed |

#### H.264 (AVC)

H.264 (ITU-T H.264 | ISO/IEC 14496-10) is still the most widely deployed video codec, less because it compresses well than because nearly every device of the past two decades decodes it in hardware. It defines profiles (Baseline, Main, High) so that constrained hardware can decode the simple ones while capable decoders get better compression from High.

The AVC patent pool is run by Via LA (formerly MPEG LA), which introduced tiered fees for new streaming licensees from 2026.

> **Gotcha:** the `avc1` codec string in a manifest encodes profile and level (`avc1.640028` is High profile, level 4.0). A wrong codec string breaks playback even when the media itself is fine.

#### H.265 (HEVC)

HEVC (ITU-T H.265 | ISO/IEC 23008-2) was designed with 4K and HDR (High Dynamic Range) in mind. It gets its gains from larger coding tree units (up to 64×64, against H.264's 16×16 macroblocks) and richer prediction modes, and pays for them in encoder complexity. Hardware support is widespread across NVIDIA, AMD, Intel, Apple and Qualcomm silicon. Browser playback generally depends on that hardware or on the operating system's decoder.

Licensing was the sore point. Three pools (MPEG LA, HEVC Advance and Velos Media) with different terms pushed much of the industry toward AV1. The picture has since consolidated: Velos Media ended its pool in 2022, and Access Advance [took over administration of the Via LA (ex-MPEG LA) HEVC/VVC pool](https://accessadvance.com/2025/12/15/access-advance-and-via-licensing-alliance-announce-hevc-vvc-program-acquisition) in December 2025, although the two programs remain separate. Some patent holders sit outside every pool, so costing HEVC is still not simple.

#### AV1

AV1 comes from the Alliance for Open Media (AOM), whose members include Google, Netflix, Amazon, Microsoft and Meta. It was a direct response to HEVC licensing.

Where adoption stands:

- Over 75% of YouTube's catalog (weighted by watch time) is available in AV1, and YouTube began deploying software AV1 decode to mobile devices without hardware support in 2024.[^yt-av1]
- AV1 serves about 30% of Netflix streaming, and 88% of large-screen devices submitted for Netflix certification between 2021 and 2025 decode it in hardware.[^nflx-av1]
- Hardware decode arrived on Apple devices with the A17 Pro and M3 in 2023, and current Snapdragon flagships, Intel 11th-gen and later iGPUs, Intel Arc, and NVIDIA RTX 30-series and later also have it.

"Royalty-free" is contested. Sisvel, Avanci Video and Access Advance run licensing programs that cover AV1, and [Dolby sued Snap over AV1 and HEVC patents](https://arstechnica.com/gadgets/2026/03/av1s-open-royalty-free-promise-in-question-as-dolby-sues-snapchat-over-codec) in March 2026.

The other cost is compute. AV1 encoding needs far more work per frame than H.264, by a margin that depends heavily on the encoder and preset. Hardware encoders (NVIDIA NVENC, Intel Quick Sync) narrow the gap. AV1 pays off when one encode is amortized over many views; for low-latency live, plan on hardware encoding.

[^yt-av1]: [Video Streaming with the AV1 Video Codec in Mobile Devices (Meta white paper, September 2025)](https://engineering.fb.com/wp-content/uploads/2025/09/Meta-AV1-White-Paper-FINAL.pdf).
[^nflx-av1]: [AV1 — Now Powering 30% of Netflix Streaming (Netflix Tech Blog, December 2025)](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80).

### Browser support

Support as of January 2027, summarised from caniuse ([H.264](https://caniuse.com/mpeg4), [HEVC](https://caniuse.com/hevc), [AV1](https://caniuse.com/av1), [native HLS](https://caniuse.com/http-live-streaming), [MSE](https://caniuse.com/mediasource)). "Partial" usually means it depends on hardware or the operating system.

| Feature            | Chrome          | Firefox          | Safari (macOS)              | Safari (iOS)                                 |
| ------------------ | --------------- | ---------------- | --------------------------- | -------------------------------------------- |
| H.264              | Yes             | Yes              | Yes                         | Yes                                          |
| HEVC               | Partial, 107+   | Partial, 137+    | Yes, 13+                    | Yes, 11+                                     |
| AV1                | Yes, 70+        | Yes, 67+         | Hardware decode only, 17+   | Hardware decode only, 17+                    |
| Native HLS         | Yes, 142+       | No               | Yes                         | Yes                                          |
| Media Source (MSE) | Yes             | Yes              | Yes                         | iPad 13+; iPhone via ManagedMediaSource, 17.1+ |

No current mainstream browser plays DASH natively; it always goes through MSE. Treat the table as a starting point and feature-detect at runtime with `MediaSource.isTypeSupported()` or `navigator.mediaCapabilities.decodingInfo()`.

### Audio codecs

| Attribute         | AAC                                                          | Opus                                                               |
| ----------------- | ------------------------------------------------------------ | ------------------------------------------------------------------ |
| Standard          | MPEG-2 Part 7, MPEG-4 Part 3                                 | IETF RFC 6716                                                      |
| Typical use       | VOD and live streaming, music                                | WebRTC, VoIP, low-latency streaming                                |
| Low bitrates      | AAC-LC degrades noticeably; HE-AAC variants help             | Very good                                                          |
| Algorithmic delay | Higher; a poor fit for conversation                          | 26.5 ms at the default 20 ms frame size; 5-66.5 ms configurable    |
| Compatibility     | Near-universal                                               | All modern browsers, less hardware support                         |
| Licensing         | Via LA AAC patent pool                                       | Royalty-free; BSD-licensed reference implementation                |

**AAC-LC** (Low Complexity) is the common profile. **HE-AAC** adds spectral band replication for low bitrates, and **HE-AACv2** adds parametric stereo. **Opus** combines SILK (speech-oriented, from Skype) and CELT (for music and general audio), and the encoder can use either or both depending on the content.

## Packaging and segmentation

Compressed streams are wrapped in a container and cut into segments. The container choice decides whether you store your media once or twice.

### Containers

#### MPEG Transport Stream (.ts)

MPEG-TS is the original HLS container. It comes from digital broadcast, where small fixed-size packets with a sync byte (`0x47`) every 188 bytes let a receiver recover from transmission errors. It was built for continuous streams, not random access.

Over HTTP that resilience is mostly dead weight. The 4-byte packet headers alone cost about 2%, stuffing and PES headers add more, and every segment repeats its program tables. This is why new deployments prefer fMP4.

#### Fragmented MP4 (fMP4)

Fragmented MP4, a form of the ISO Base Media File Format (ISOBMFF, ISO/IEC 14496-12), is used by both DASH and, since 2016, HLS. The file is a sequence of boxes:

| Box               | Holds                                          | Appears                    |
| ----------------- | ---------------------------------------------- | -------------------------- |
| `ftyp`            | File type and compatibility brands             | Once, in the init segment  |
| `moov`            | Movie and track metadata, codec configuration  | Once, in the init segment  |
| `moof` (`traf`)   | Metadata for one fragment                      | In every media segment     |
| `mdat`            | The encoded samples for that fragment          | After each `moof`          |

The **initialization segment** (`ftyp` + `moov`) carries codec configuration and no samples. It is a few kilobytes, and the player must append it before any media segment. In a progressive MP4 the same idea is "fast start": `moov` placed before `mdat`, so playback can begin before the whole file arrives.

#### CMAF (Common Media Application Format)

CMAF (ISO/IEC 23000-19:2024) is not a new container but a constrained profile of fMP4 for streaming. Before it, reaching Apple devices (HLS with `.ts`) and everyone else (DASH with `.mp4`) meant packaging and storing two complete sets of media. Storage doubled, and CDN caches split because the same content lived under two sets of URLs.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Legacy["Legacy: dual storage"]
        direction TB
        SRC1[Mezzanine] --> TS["Package<br/>MPEG-TS .ts"]
        SRC1 --> MP4["Package<br/>fMP4 .mp4"]
        TS --> M3U["HLS playlist<br/>(.m3u8)"]
        MP4 --> MPD["DASH MPD<br/>(.mpd)"]
        M3U --> Apple1[Apple devices]
        MPD --> Other1[Other devices]
    end

    subgraph CMAF["CMAF: shared media segments"]
        direction TB
        SRC2[Mezzanine] --> CSEG["Package once<br/>CMAF (fMP4) segments"]
        CSEG --> M3U2["HLS playlist<br/>(.m3u8)"]
        CSEG --> MPD2["DASH MPD<br/>(.mpd)"]
        M3U2 --> Apple2[Apple devices]
        MPD2 --> Other2[Other devices]
    end
```

*Before CMAF, every rendition was stored twice. With CMAF, one set of segments serves both manifest formats.*

One set of segments with two manifests halves media storage and improves cache hit rates, which also cuts origin-to-edge traffic.

**CMAF chunks** are the low-latency piece: a chunk is a `moof` + `mdat` pair smaller than a segment, which can be sent with HTTP chunked transfer as soon as it is encoded. With one frame per chunk at 30 fps, the first bytes of a 4-second segment can leave after about 33 ms instead of 4 seconds.

### Encoding and packaging with ffmpeg

Three operations get confused, and they differ enormously in cost:

- **Encoding**: compressing raw frames into a bitstream (for example H.264).
- **Transcoding**: decoding existing video and re-encoding it to another codec, resolution or bitrate.
- **Transmuxing**: moving the same compressed streams into another container (MP4 to fMP4) without re-encoding.

This command produces three HLS renditions, a master playlist, and a media playlist plus segments for each:

```bash title="encode-hls.sh"
ffmpeg -i source.mp4 \
  -filter_complex "[0:v]split=3[v1][v2][v3]; \
                   [v1]scale=w=1920:h=1080[v1080]; \
                   [v2]scale=w=1280:h=720[v720];   \
                   [v3]scale=w=854:h=480[v480]" \
  -map "[v1080]" -c:v:0 libx264 -b:v:0 5000k -maxrate:v:0 5350k -bufsize:v:0 7500k \
  -map "[v720]"  -c:v:1 libx264 -b:v:1 2800k -maxrate:v:1 2996k -bufsize:v:1 4200k \
  -map "[v480]"  -c:v:2 libx264 -b:v:2 1400k -maxrate:v:2 1498k -bufsize:v:2 2100k \
  -map a:0 -c:a aac -b:a:0 128k -ac 2 \
  -map a:0       -b:a:1 128k -ac 2 \
  -map a:0       -b:a:2 96k  -ac 2 \
  -pix_fmt yuv420p -g 60 -keyint_min 60 -sc_threshold 0 \
  -hls_time 6 -hls_playlist_type vod \
  -hls_segment_type fmp4 -hls_flags independent_segments \
  -master_pl_name master.m3u8 \
  -var_stream_map "v:0,a:0 v:1,a:1 v:2,a:2" \
  out/stream_%v/playlist.m3u8
```

The parameters that matter:

| Parameter                        | Purpose                                                                                                          |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `split=3`                        | Splits the decoded video into N parallel filter chains, one per rendition                                        |
| `scale=w=W:h=H`                  | Resizes to the target rendition resolution                                                                       |
| `-c:v:N libx264 -b:v:N Xk`       | Sets the codec and target bitrate for output stream N                                                            |
| `-maxrate -bufsize`              | Caps the leaky-bucket peak bitrate so ABR rungs do not overshoot the rung above                                  |
| `-g 60 -keyint_min 60 -sc_threshold 0` | Forces a fixed 2-second GOP at 30 fps so every segment can begin on a keyframe and aligns across renditions |
| `-hls_time 6`                    | Target segment duration; the muxer cuts on the next keyframe after this time has passed                          |
| `-hls_segment_type fmp4`         | Emits CMAF-style fMP4 init + media segments instead of MPEG-TS                                                   |
| `-hls_flags independent_segments` | Each segment is independently decodable (no cross-segment frame dependencies)                                   |
| `-var_stream_map`                | Groups video and audio outputs into ABR variants in the master playlist                                          |
| `-master_pl_name`                | Filename for the generated master playlist that references all variants                                          |

To package **multiple audio languages** alongside the video ladder, encode each input audio track once and declare it as its own rendition in a shared HLS `AUDIO` group with `agroup`. These lines replace the three audio `-map` lines and the `-var_stream_map` above:

```bash
  -map 0:a:0 -map 0:a:1 -c:a aac -b:a 128k -ac 2 \
  -var_stream_map "v:0,agroup:aud v:1,agroup:aud v:2,agroup:aud a:0,agroup:aud,language:en,name:en,default:yes a:1,agroup:aud,language:fr,name:fr" \
```

**Gotcha: keyframe alignment.** Segments can only split at keyframes (I-frames). If you stream-copy (`-c copy`) a source that has keyframes every 10 seconds and request 6-second segments, actual segment duration will be ~10 seconds. Always set the keyframe interval at encode time (`-g`, `-keyint_min`, `-sc_threshold 0`). For low-latency, use a 1-2 second GOP so players get frequent independent LL-HLS parts to join or switch on.[^apple-hls-spec]

**Gotcha: segment duration.** The HLS spec requires every segment's `EXTINF` duration, rounded to the nearest integer, to be no greater than `EXT-X-TARGETDURATION`.[^rfc8216-target] Variable segment durations (common with scene-change keyframes when `-sc_threshold 0` is omitted) confuse player buffer models and can cause underruns near the live edge.

[^apple-hls-spec]: [HLS Authoring Specification for Apple Devices — Apple Developer](https://developer.apple.com/documentation/http-live-streaming/hls-authoring-specification-for-apple-devices).
[^rfc8216-target]: [RFC 8216 §4.3.3.1 — `EXT-X-TARGETDURATION`](https://datatracker.ietf.org/doc/html/rfc8216#section-4.3.3.1).

### Bitrate ladder

The ladder is the set of renditions the player can choose from. A bad one shows up as:

- **Wasted bandwidth**: rungs too close to look different
- **Oscillation and rebuffering**: rungs too far apart
- **Unwatchable mobile playback**: no low rung for constrained networks

**Example production ladder (1080p max):**

| Resolution | Bitrate  | Use Case                       |
| ---------- | -------- | ------------------------------ |
| 1920×1080  | 8 Mbps   | High-quality fixed connections |
| 1920×1080  | 5 Mbps   | Good broadband                 |
| 1280×720   | 3 Mbps   | Average broadband              |
| 1280×720   | 1.8 Mbps | Mobile on good LTE             |
| 854×480    | 1.1 Mbps | Mobile on average LTE          |
| 640×360    | 600 kbps | Constrained mobile             |
| 426×240    | 300 kbps | Edge case fallback             |

**Per-title encoding:** Advanced platforms analyze each video's complexity and generate custom ladders. A static talking-head video needs lower bitrates than an action scene. In Netflix's 2015 per-title example, the top 1080p rung for one title dropped from 5,800 to 4,640 kbps (20%) at the same visual quality; its later shot-based Dynamic Optimizer reported further savings (~28% for x264, ~34% for HEVC, versus fixed-QP encoding).[^nflx-per-title]

[^nflx-per-title]: [Per-Title Encode Optimization — Netflix Tech Blog (Dec 2015)](http://techblog.netflix.com/2015/12/per-title-encode-optimization.html). Later iterations are summarized by Netflix in [Optimized Shot-Based Encodes (2018)](https://netflixtechblog.com/optimized-shot-based-encodes-now-streaming-4b9464204830).

For codec settings, rate control and quality gates on the encoding side, see the [video transcoding pipeline note](./video-transcoding-pipeline.md).

## HLS and MPEG-DASH

Both protocols answer the same two questions: what does the manifest look like, and how are segments addressed?

### HLS (HTTP Live Streaming)

Created by Apple and documented in [RFC 8216](https://datatracker.ietf.org/doc/html/rfc8216), HLS is the most widely deployed streaming protocol. The specification is being revised in [draft-pantos-hls-rfc8216bis](https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/) (draft-22, May 2026, in the RFC Editor queue), which describes HLS protocol *version 13* and folds in everything that has been added since 2017 — fMP4, LL-HLS, content steering, interstitials. Much of its reach comes from Apple: HLS is the only adaptive protocol Safari plays natively. Desktop Chrome also added native HLS playback in [version 142](https://caniuse.com/http-live-streaming) (late 2025).

Segments are ordinary files and playlists are text, so any HTTP server or CDN can serve HLS unchanged.

#### Playlist hierarchy

HLS has two levels of playlist.

The **multivariant playlist** (long known as the master playlist) is the entry point and lists the variants:

```m3u8 title="master.m3u8"
#EXTM3U
#EXT-X-VERSION:7

#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aac",NAME="English",DEFAULT=YES,LANGUAGE="en",URI="audio/en/playlist.m3u8"

#EXT-X-STREAM-INF:BANDWIDTH=5350000,AVERAGE-BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aac"
video/1080p/playlist.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2996000,AVERAGE-BANDWIDTH=2800000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aac"
video/720p/playlist.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1498000,AVERAGE-BANDWIDTH=1400000,RESOLUTION=854x480,CODECS="avc1.64001e,mp4a.40.2",AUDIO="aac"
video/480p/playlist.m3u8
```

| Tag                 | Purpose                                                        |
| ------------------- | -------------------------------------------------------------- |
| `EXT-X-VERSION`     | HLS protocol version (3 is widely compatible; fMP4 needs 6+)   |
| `EXT-X-STREAM-INF`  | Describes a variant stream                                     |
| `BANDWIDTH`         | Peak bitrate in bits/second (used for ABR selection)           |
| `AVERAGE-BANDWIDTH` | Average bitrate (more accurate for buffer estimation)          |
| `CODECS`            | RFC 6381 codec string (critical for playback capability check) |

A **media playlist** lists the segments of one variant:

```m3u8 title="video/720p/playlist.m3u8"
#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-MAP:URI="init.mp4"

#EXTINF:6.000,
segment_00000.m4s
#EXTINF:6.000,
segment_00001.m4s
#EXTINF:5.840,
segment_00002.m4s
#EXTINF:6.000,
segment_00003.m4s
#EXT-X-ENDLIST
```

| Tag                    | Purpose                                                            |
| ---------------------- | ------------------------------------------------------------------ |
| `EXT-X-TARGETDURATION` | Maximum segment duration (player uses for buffer calculations)     |
| `EXT-X-MEDIA-SEQUENCE` | Sequence number of first segment (critical for live edge tracking) |
| `EXTINF`               | Actual segment duration                                            |
| `EXT-X-ENDLIST`        | Indicates VOD content (no more segments will be added)             |

For live streams, `EXT-X-ENDLIST` is absent. The player periodically re-fetches the playlist to discover new segments. Per RFC 8216, the player waits at least one target duration before reloading a playlist that had changed, and half a target duration before retrying one that had not.

**Gotcha: sequence numbers.** If the origin server restarts and resets `EXT-X-MEDIA-SEQUENCE` to 0, players may incorrectly seek to the wrong position or refuse to play. Production systems must persist sequence numbers across restarts.

### MPEG-DASH

Dynamic Adaptive Streaming over HTTP (DASH) is ISO/IEC 23009-1 (6th edition: 2026), developed through ISO rather than by one vendor. It is codec-agnostic: the standard defines the manifest and segment addressing and leaves the media format open. Its XML manifest is verbose but expressive, describing multiple periods, ad insertion, audio languages and accessibility tracks precisely.

#### MPD structure

```xml
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"
     mediaPresentationDuration="PT600S" minBufferTime="PT2S"
     profiles="urn:mpeg:dash:profile:isoff-live:2011">
  <Period duration="PT600S">
    <AdaptationSet contentType="video" mimeType="video/mp4" segmentAlignment="true">
      <Representation id="video-1080p" codecs="avc1.640028" bandwidth="5000000" width="1920" height="1080">
        <BaseURL>video/1080p/</BaseURL>
        <SegmentTemplate media="segment-$Number$.m4s" initialization="init.mp4" startNumber="1" duration="6" />
      </Representation>
      <Representation id="video-720p" codecs="avc1.64001f" bandwidth="2800000" width="1280" height="720">
        <BaseURL>video/720p/</BaseURL>
        <SegmentTemplate media="segment-$Number$.m4s" initialization="init.mp4" startNumber="1" duration="6" />
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" codecs="mp4a.40.2" lang="en">
      <Representation id="audio-en" bandwidth="128000">
        <BaseURL>audio/en/</BaseURL>
        <SegmentTemplate media="segment-$Number$.m4s" initialization="init.mp4" startNumber="1" duration="6" />
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>
```

The hierarchy is `MPD` → `Period` → `AdaptationSet` → `Representation`:

- **Period**: a stretch of the timeline (pre-roll ad, program, mid-roll ad), which is what makes ad insertion clean.
- **AdaptationSet**: encodings the player may switch between. All video renditions share one; each audio language gets its own.
- **Representation**: one specific rendition, such as 1080p H.264 at 5 Mbps.

Segments can be addressed three ways:

1. **SegmentTemplate** builds URLs from `$Number$` or `$Time$` patterns, with a fixed `duration` or a `SegmentTimeline` for varying ones. This is the common choice.
2. **SegmentList** enumerates segment URLs explicitly.
3. **SegmentBase** addresses byte ranges inside a single file through its `sidx` index, which suits VOD.

**Gotcha: period transitions.** Playback can stutter at a period boundary if the player has to reset its buffers. Signaling period continuity or connectivity in the MPD lets it append straight across, but very short periods on a slow network can still stall.

### HLS and DASH compared

| Aspect               | HLS                                         | MPEG-DASH                          |
| -------------------- | ------------------------------------------- | ---------------------------------- |
| Specification        | Apple; RFC 8216 and its successor draft     | ISO/IEC 23009-1                    |
| Manifest             | Text (`.m3u8`)                              | XML (`.mpd`)                       |
| Codecs               | Those the spec and Apple's rules allow      | Agnostic                           |
| Containers           | MPEG-TS, fMP4/CMAF                          | fMP4/CMAF, WebM                    |
| Usual DRM pairing    | FairPlay                                    | Widevine, PlayReady                |
| Safari and iOS       | Native                                      | Through MSE players only           |
| Expressiveness       | Simpler; advanced features arrive as tags   | Periods, segment timelines, events |
| Low-latency variant  | LL-HLS                                      | LL-DASH                            |

Most production systems publish both. CMAF lets them share media segments, so the choice is mostly about DRM and which devices you target.

## Digital rights management

Premium content is delivered encrypted, and a DRM system controls who gets the key and on what terms. This section covers what a playback engineer needs.

For key hierarchies, license server design and the threat model, see [DRM fundamentals for streaming](./drm-basics-for-streaming.md).

### Three DRM systems

| DRM system                | Browsers              | Mobile  | TV and set-top             |
| ------------------------- | --------------------- | ------- | -------------------------- |
| **Widevine** (Google)     | Chrome, Firefox, Edge | Android | Android TV, Chromecast     |
| **FairPlay** (Apple)      | Safari                | iOS     | Apple TV                   |
| **PlayReady** (Microsoft) | Edge                  | —       | Xbox, many smart TVs       |

There are three because each platform vendor controls the secure hardware on its devices, including the Trusted Execution Environment (TEE) that protects keys, and none relies on another's.

Each system grades how well the client protects keys and decoded frames:

- **Widevine L1**: decryption inside the TEE, typically required for HD and 4K. **L2** is a rare hybrid. **L3** is software only, and premium services cap its resolution, anywhere from SD to 1080p depending on the service and platform.
- **PlayReady SL3000**: hardware protection, introduced with PlayReady 3.0 in 2015. **SL2000** is the software level.
- **FairPlay**: uses Apple's hardware-backed media path on modern devices.

Premium services require L1 or SL3000 for 4K. Chrome on desktop Linux only has software Widevine, so it gets the lower cap.

### Common Encryption (CENC)

CENC (ISO/IEC 23001-7:2023) is what makes multi-DRM affordable:

1. Content is encrypted once with AES-128.
2. Each DRM system's signaling (a PSSH box) is added to the init segment.
3. The player picks whichever DRM system the platform offers and gets the key from that system's license server.

There are two main schemes:

- **`cenc`** (AES-CTR): the original Widevine and PlayReady scheme.
- **`cbcs`** (AES-CBC with pattern encryption): required by FairPlay. It encrypts only a pattern of blocks.

The two are not interchangeable. A single copy that serves all three DRM systems has to be `cbcs`, and older Widevine and PlayReady devices that only decrypt `cenc` need a second copy. For H.264 and HEVC, both use **subsample encryption**: NAL and slice headers stay in the clear so the stream can still be parsed, and only coded picture data is encrypted.

### EME: the browser API

[Encrypted Media Extensions](https://www.w3.org/TR/encrypted-media/) (EME) is the W3C Recommendation that connects JavaScript to the platform's Content Decryption Module (CDM). EME standardizes the *handshake*; the CDM and the underlying DRM (Widevine, FairPlay, PlayReady) standardize the *trust*.

```mermaid
sequenceDiagram
    participant V as HTMLMediaElement
    participant JS as Player (JS)
    participant CDM as CDM (Widevine / FairPlay / PlayReady)
    participant LS as License Server
    participant Origin as Origin / CDN

    Origin-->>V: init segment with PSSH box
    V->>JS: encrypted event (initData, initDataType)
    JS->>JS: navigator.requestMediaKeySystemAccess()
    JS->>CDM: createMediaKeys / createSession / generateRequest
    CDM-->>JS: message event (license challenge)
    JS->>LS: POST license challenge (auth, device cert)
    LS-->>JS: signed license response (content key)
    JS->>CDM: session.update(license)
    CDM->>V: decrypt sample data (in TEE for L1 / SL3000)
    V-->>JS: timeupdate, playback continues
    Note over JS,LS: Renew before expiry (e.g. at ~80%)<br/>to avoid mid-stream stall
```

*The init segment signals the DRM system, the CDM produces a license challenge, and the player relays it to the license server.*

In code the order is: catch the `encrypted` event, probe with `navigator.requestMediaKeySystemAccess()` (codec and robustness level), create `MediaKeys` and a session, call `generateRequest()` with the `initData`, send the CDM's message to your license server, and pass the response to `session.update()`. The page never sees the content key.

> [!IMPORTANT]
> EME is not DRM. EME is the JavaScript API; Widevine, FairPlay, and PlayReady are the DRM systems behind it. The same EME call sequence can resolve to a software CDM with no robustness guarantees (e.g. Widevine L3) or to a hardware-backed one (Widevine L1, PlayReady SL3000). License servers must consult the negotiated robustness level before issuing keys for premium tiers.

## Low latency

Ten to twenty seconds of delay is fine for a film and useless for an auction, and awkward for live sport when the neighbours cheer first. There are two ways down: low-latency variants of HLS and DASH (2-5 s, still HTTP), and WebRTC (under 500 ms, over UDP).

### Where latency comes from

These are indicative budgets to show where the time goes, not measurements.

| Component       | Traditional               | Low-latency                  | WebRTC                    |
| --------------- | ------------------------- | ---------------------------- | ------------------------- |
| Encoding        | 1-2 s (encoder/GOP delay) | 200-500 ms (partial segment) | 20-100 ms (per frame)     |
| Packaging       | ~1 s                      | <100 ms                      | N/A                       |
| CDN edge        | 1-2 s                     | 500 ms-1 s                   | N/A (SFU direct)          |
| Manifest update | 2-3 s                     | 200-500 ms (blocking reload) | N/A                       |
| Player buffer   | 6-12 s (2-3 segments)     | 1-3 s (parts + safety)       | 50-200 ms (jitter buffer) |
| **Total**       | **10-20 s**               | **2-5 s**                    | **100-500 ms**            |

### Low-Latency HLS (LL-HLS)

Apple introduced LL-HLS at [WWDC 2019](https://developer.apple.com/videos/play/wwdc2019/502/) to cut latency without giving up HTTP caching. Three mechanisms work together:

```mermaid
sequenceDiagram
    participant Enc as Encoder / Packager
    participant Origin as Origin
    participant CDN as CDN Edge
    participant Player as Player

    Player->>CDN: GET /playlist.m3u8?_HLS_msn=100&_HLS_part=3
    CDN->>Origin: forward (cache miss)
    Note over Origin: hold connection (blocking)
    Enc->>Origin: publish part 3 (~200-1000 ms)
    Origin-->>CDN: 200 + updated playlist (incl. PRELOAD-HINT for part 4)
    CDN-->>Player: playlist + part URIs
    Player->>CDN: GET segment100_part3.m4s
    CDN-->>Player: part 3
    Player->>CDN: GET segment100_part4.m4s (preload hint)
    Note over CDN,Origin: request held until part 4 is complete
    Enc->>Origin: publish part 4
    Origin-->>CDN: part 4 at full speed
    CDN-->>Player: part 4 at full speed
```

*The player asks for a playlist that does not exist yet, then for the next part before it exists. The server holds both requests.*

#### 1. Partial segments (parts)

Instead of waiting for a full 4-6 second segment, LL-HLS publishes smaller "parts" (Apple's authoring specification recommends a 1-second part target; deployments typically use 200 ms-1 s) as soon as they are encoded.[^apple-ll-hls]

[^apple-ll-hls]: [Enabling Low-Latency HTTP Live Streaming (HLS) — Apple Developer](https://developer.apple.com/documentation/http-live-streaming/enabling-low-latency-http-live-streaming-hls).

```m3u8
#EXTM3U
#EXT-X-VERSION:9
#EXT-X-TARGETDURATION:4
#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES,PART-HOLD-BACK=1.5
#EXT-X-PART-INF:PART-TARGET=0.5
#EXT-X-MEDIA-SEQUENCE:99
#EXT-X-MAP:URI="init.mp4"

#EXTINF:4.0,
segment99.m4s
#EXT-X-PART:DURATION=0.5,URI="segment100_part0.m4s",INDEPENDENT=YES
#EXT-X-PART:DURATION=0.5,URI="segment100_part1.m4s"
#EXT-X-PART:DURATION=0.5,URI="segment100_part2.m4s"
#EXT-X-PART:DURATION=0.5,URI="segment100_part3.m4s"
#EXT-X-PRELOAD-HINT:TYPE=PART,URI="segment100_part4.m4s"
```

Parts roll up into full segments. Legacy players ignore `EXT-X-PART` tags and fetch full segments. LL-HLS-aware players fetch parts for lower latency.

#### 2. Blocking playlist reload

Plain HLS polls for playlist updates, roughly once per segment duration, and a poll that just misses an update wastes most of an interval. LL-HLS long-polls instead: the player requests the playlist with query parameters naming the media sequence number (and part) it is waiting for. The server holds the connection until new content is available, then responds immediately.

```http
GET /playlist.m3u8?_HLS_msn=100&_HLS_part=3
```

The server blocks until segment 100, part 3 (or later) exists, then responds with the updated playlist.

#### 3. Preload hints

The playlist names the next part before it exists (the `EXT-X-PRELOAD-HINT` line above). The player requests it immediately, and the server holds the request until the part is ready, removing a round trip between "playlist updated" and "part requested".

The held part is sent only once it can go out at full link speed, not dribbled out as the encoder produces it. That [requirement](https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/) keeps the player's throughput estimate meaningful.

### Low-Latency DASH (LL-DASH)

LL-DASH reaches similar latency differently:

1. **CMAF chunked transfer**: each chunk goes out over HTTP chunked transfer as it is produced, so the client receives a segment while it is still being encoded.

2. **Service description**: the MPD states a target latency and how far the player may speed up or slow down to hold it:

```xml
<ServiceDescription>
  <Latency target="3500" min="2000" max="6000" />
  <PlaybackRate min="0.96" max="1.04" />
</ServiceDescription>
```

3. **CMSD (Common Media Server Data, CTA-5006)**: optional response headers through which origins and CDNs pass hints to the player, such as estimated throughput (`etp`) and a maximum suggested bitrate (`mb`). It is not specific to DASH.

The [6th edition of ISO/IEC 23009-1](https://www.iso.org/standard/89027.html), published in July 2026, significantly overhauls segment sequences for low-latency and low-delay applications, and adds List MPDs and Media Presentation Insertion events.[^dash-6th]

[^dash-6th]: [ISO/IEC 23009-1:2026 — Information technology — Dynamic adaptive streaming over HTTP (DASH) — Part 1](https://www.iso.org/standard/89027.html).

### WebRTC

WebRTC was built for two-way, real-time communication, and it shares little with HTTP streaming:

| Aspect           | HLS/DASH                   | WebRTC                        |
| ---------------- | -------------------------- | ----------------------------- |
| Transport        | TCP (HTTP)                 | UDP (SRTP)                    |
| Connection Model | Stateless request/response | Stateful peer connections     |
| Error Handling   | Retransmit on loss         | Skip or interpolate lost data |
| Buffering        | Seconds of buffer          | Milliseconds (jitter buffer)  |
| Scaling          | CDN (millions of viewers)  | Fleet of SFUs or MCUs         |

TCP retransmits and reorders, so one lost packet holds back everything behind it (head-of-line blocking). In a live conversation it is better to drop a frame than to delay the stream.

Group calls and broadcasts use a **Selective Forwarding Unit (SFU)**: each sender uploads once, and the SFU forwards without transcoding. That beats a mesh (connections grow with N²) and an MCU (which transcodes), but every viewer is still a stateful session on some server. An SFU instance handles hundreds to perhaps low thousands of viewers, depending on hardware and bitrate.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Http["HTTP / CMAF over CDN"]
        direction TB
        OriginH[Origin] --> EdgeA[CDN PoP A<br/>cache]
        OriginH --> EdgeB[CDN PoP B<br/>cache]
        OriginH --> EdgeC[CDN PoP C<br/>cache]
        EdgeA --> Va1[Viewer]
        EdgeA --> Va2[Viewer]
        EdgeA --> Va3[... thousands]
        EdgeB --> Vb1[Viewer]
        EdgeB --> Vb2[... thousands]
        EdgeC --> Vc1[... thousands]
    end

    subgraph Rtc["WebRTC over SFUs"]
        direction TB
        Pub[Publisher] --> SfuA[SFU A]
        SfuA --> SfuB[SFU B]
        SfuA --> SfuC[SFU C]
        SfuA --> P1[Peer]
        SfuA --> P2[Peer]
        SfuB --> P3[Peer]
        SfuC --> P4[Peer]
        SfuC --> P5[... ~hundreds per server]
    end
```

*A CDN edge caches one copy and serves many viewers. An SFU cannot cache, so capacity grows with the number of servers.*

### Choosing by use case

| Use Case           | Technology           | Latency | Trade-off                          |
| ------------------ | -------------------- | ------- | ---------------------------------- |
| VOD                | Traditional HLS/DASH | N/A     | Maximum compatibility, CDN caching |
| Live Sports        | LL-HLS/LL-DASH       | 2-5 s   | Scalable, some latency             |
| Live Auctions      | LL-HLS/LL-DASH, or WebRTC if bids depend on it | 2-5 s or <500 ms | Scale against fairness |
| Video Conferencing | WebRTC               | <500 ms | Requires SFU infrastructure        |
| Gaming/Interactive | WebRTC               | <200 ms | Limited scale per server           |

Hybrids are common too: WebRTC for ingest, LL-HLS for distribution, which pairs a fast first hop with CDN scale.

## Client-side playback

On its own, `<video>` handles progressive download and, in some browsers (Safari, Chrome 142+), native HLS. Everything else goes through Media Source Extensions (MSE), where your code chooses and feeds the segments.

### Media Source Extensions

[Media Source Extensions](https://www.w3.org/TR/media-source-2/) (MSE 1 is a 2016 W3C Recommendation; MSE 2 is a Working Draft) provides a JavaScript API to feed media data to `<video>`:

```javascript
const mediaSource = new MediaSource()
video.src = URL.createObjectURL(mediaSource)

mediaSource.addEventListener("sourceopen", () => {
  const sourceBuffer = mediaSource.addSourceBuffer('video/mp4; codecs="avc1.640028"')

  const append = async (url) => {
    const data = await (await fetch(url)).arrayBuffer()
    sourceBuffer.appendBuffer(data)
    await new Promise((resolve) => sourceBuffer.addEventListener("updateend", resolve, { once: true }))
  }

  // The initialization segment must be appended before any media segment
  append("init.mp4").then(() => append("segment.m4s"))
})
```

- **MediaSource** is the object attached to the media element.
- **SourceBuffer** accepts segments for a track; the browser parses and decodes what you append.
- **SourceBufferList** is the collection of buffers on a `MediaSource`.

### Buffer management

The buffer target is a three-way trade:

1. **Smooth playback** wants more (2-30 seconds, depending on the use case)
2. **Fast adaptation** wants less
3. **Memory** caps it (quotas are browser-specific; Chromium's desktop defaults are 150 MB for video and 12 MB for audio, with lower limits on constrained devices)

**ManagedMediaSource (Safari 17, 2023):** Apple shipped `ManagedMediaSource` in Safari 17 (macOS) and Safari 17.1 (iOS); it is currently the only browser implementation.[^mms] The browser owns buffer eviction; the player listens for `bufferedchange` to react. `ManagedMediaSource` only enters the `open` state if the page either provides an HLS AirPlay alternative or sets `video.disableRemotePlayback = true`.

[^mms]: [Managed Media Source — caniuse](https://caniuse.com/wf-managed-media-source).

**Gotcha: eviction.** If the player doesn't track eviction, it may request already-evicted segments, causing playback stalls. Production players must handle the `bufferedchange` event or implement their own eviction tracking.

### ABR decision loop

After each segment, the player updates its throughput estimate and picks the next rung from that estimate and the buffer level.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    A[Segment finished downloading] --> B[Update throughput estimate<br/>EWMA / harmonic mean]
    B --> C[Read buffer level]
    C --> D{Buffer below<br/>panic threshold?}
    D -- yes --> E[Drop to lowest<br/>safe variant]
    D -- no --> F{Throughput &gt;&gt;<br/>current bitrate?}
    F -- yes --> G[Step up one rung<br/>at next segment boundary]
    F -- no --> H{Throughput &lt;<br/>current bitrate?}
    H -- yes --> I[Step down to fit<br/>throughput - safety margin]
    H -- no --> J[Hold current variant]
    E --> K[Request next segment]
    G --> K
    I --> K
    J --> K
    K --> A
```

*The loop trusts the buffer first: below the panic threshold it drops quality regardless of the throughput estimate.*

Smoothing the estimate (with an exponentially weighted moving average or a harmonic mean) stops one fast or slow segment from causing a switch, and the safety margin absorbs what the estimate misses.

### Codec switching

`changeType()` switches codecs mid-stream without replacing the `SourceBuffer`:

```javascript
sourceBuffer.changeType('video/mp4; codecs="hev1.1.6.L93.B0"')
```

For example, start in H.264, which decodes everywhere, then move to HEVC to save bandwidth once the player has confirmed support.

### MSE failure modes

| Failure                | Symptom            | Cause                                      |
| ---------------------- | ------------------ | ------------------------------------------ |
| **QuotaExceededError** | appendBuffer fails | Buffer full; implement eviction            |
| **Decode error**       | Video freezes      | Corrupted segment or codec mismatch        |
| **Gap in timeline**    | Audio/video desync | Discontinuity not handled                  |
| **Infinite buffering** | Never starts       | Init segment missing or codec string wrong |

### Player libraries

Few teams should write the MSE and EME plumbing themselves. Three open-source players cover most needs:

| Library | Maintainer | Protocols | Engine model |
| :------ | :--------- | :-------- | :----------- |
| [hls.js](https://github.com/video-dev/hls.js) | video-dev community | HLS only (RFC 8216 + LL-HLS) | Dedicated, optimized for the HLS playlist tree; piped through MSE / ManagedMediaSource, with native HLS as the application's fallback where neither exists. |
| [dash.js](https://github.com/Dash-Industry-Forum/dash.js) | DASH Industry Forum | MPEG-DASH (incl. LL-DASH), plus optional Smooth Streaming | Reference player for the DASH-IF Implementation Guidelines; tracks the spec edits closely. |
| [shaka-player](https://github.com/shaka-project/shaka-player) | Google | DASH, HLS (incl. LL variants); MSS removed in v5.0 | Single engine that normalizes manifests into an internal model and re-emits MSE segment requests per protocol. |

All three have much the same parts inside:

1. **Manifest parser** — turns the playlist or MPD into an in-memory representation with periods, representations, and segment timelines.
2. **ABR controller** — owns rung selection, throughput estimation and switch-down recovery (the loop above).
3. **Stream controller / scheduler** — decides what to fetch next based on the current buffer goal and ABR rung.
4. **Loader / fetch layer** — issues the actual network requests, with retry, backoff, and CMSD parsing.
5. **Buffer controller** — owns one `SourceBuffer` per track, schedules `appendBuffer` and eviction, and reacts to `QuotaExceededError`.
6. **DRM controller** — wraps the EME handshake described above and routes license challenges to the configured server.
7. **Text / caption renderer** — for WebVTT, IMSC, or CEA-608/708 tracks the platform does not render natively.

**A rule of thumb:** for an HLS-only catalog, hls.js is the focused choice. For DASH-only with a need to track new spec features, dash.js. If both protocols are in scope, or Cast and smart TVs matter, shaka-player, whose single engine avoids running two ABR implementations that drift apart.

## Delivery and operations

### The CDN

At any real scale the CDN does nearly all the serving.

**Origin offload:** Without a CDN, a live stream to 1 million concurrent viewers at 5 Mbps requires 5 Tbps from origin. With a CDN, each edge PoP (Point of Presence) fetches once, caches, and serves thousands locally. Origin load drops to roughly PoPs × the summed ladder bitrate (100 PoPs × ~20 Mbps ≈ 2 Gbps), and an origin shield reduces it further.

**Latency:** distance sets a floor (about 1 ms per 200 km of fiber, each way), so a PoP near the viewer shortens every request.

**Manifest caching:** live manifests change every few seconds, so their TTL must be shorter than the update interval or viewers see stale playlists. A common pattern is a TTL of about 1 second, set by the origin through `Cache-Control`. Segments, which never change, can be cached for a long time.

### Monitoring

**Player-side metrics:**

- Startup time (time to first frame)
- Rebuffering ratio (time buffering / time playing)
- Average bitrate
- Quality switches per minute
- Error rate by type

**Server-side metrics:**

- Origin request rate and latency
- CDN cache hit ratio
- Manifest generation latency
- Segment availability latency (time from encode to CDN edge)

**Example alert thresholds** (starting points to tune against your own baseline):

- Rebuffering ratio > 1%: Investigate
- Startup time p95 > 3 seconds: Investigate
- CDN cache hit ratio < 90%: Check TTL configuration
- Origin 5xx rate > 0.1%: Incident

### Production failure modes

#### Subtitle drift

**Problem:** WebVTT captions appear early or late.

**Cause:** in HLS, the `X-TIMESTAMP-MAP` header maps cue times onto the media timeline, in 90 kHz ticks. Without it, the client assumes cue time 0 means media timestamp 0. A packager whose media starts elsewhere, or a missed 33-bit timestamp wrap in MPEG-TS, shifts every cue.

**Mitigation:** write the header into each WebVTT segment from the same timeline that stamps the media, and test across discontinuities and long-running streams. [The HLS specification](https://datatracker.ietf.org/doc/draft-pantos-hls-rfc8216bis/) also allows IMSC subtitles in fMP4, which carry timing in the container.

#### Manifest and segment races

**Problem:** the player requests a segment that does not exist yet.

**Cause:** a manifest TTL that is too long, or clock skew between origin and player.

**Mitigation:** keep the manifest TTL below the segment duration, publish a clock reference (`EXT-X-PROGRAM-DATE-TIME` in HLS, `UTCTiming` in DASH), and retry expected-but-missing segments with exponential backoff.

#### DRM license renewal

**Problem:** playback stops mid-stream.

**Cause:** the license expired because renewal was never triggered, or the request was blocked, for instance by an ad blocker.

**Mitigation:** renew well before expiry (at around 80% of the license duration), watch the session's `keystatuseschange` event for `expired` keys, and alert on license failures as a first-class metric.

#### Drift between devices

**Problem:** screens showing the same live stream slowly diverge.

**Cause:** clock drift, different network latency and different buffer depths.

**Mitigation:** anchor everyone to a shared wall clock (the same timing tags as above), compare periodically, and nudge playback rate or seek when a device leaves the tolerance window.

## Picture-in-Picture and remote playback

Two W3C APIs take playback off the page, into a floating window or onto another screen. A production player has to handle both.

### Picture-in-Picture

The [W3C Picture-in-Picture API](https://www.w3.org/TR/picture-in-picture/) (Working Draft, Media Working Group) extends `HTMLVideoElement` with `requestPictureInPicture()`, `enterpictureinpicture` / `leavepictureinpicture` events, and the boolean `disablePictureInPicture` attribute. The site asks for PiP; the user agent decides whether and how to grant a floating, always-on-top window.

```javascript
video.addEventListener("enterpictureinpicture", (event) => {
  // event.pictureInPictureWindow exposes width/height for resizing
})

pipButton.addEventListener("click", async () => {
  if (document.pictureInPictureEnabled) {
    await video.requestPictureInPicture()
  }
})
```

Rules that bite:

- The call must originate from a **user gesture** — a click handler, not a background timer.
- Only one PiP video per document. Calling `requestPictureInPicture()` again on the same video returns the existing window.
- Setting `disablePictureInPicture` is the right way to suppress the system PiP affordance for live ad creatives or DRM content where PiP would break the policy.

### Remote Playback API

The [W3C Remote Playback API](https://www.w3.org/TR/remote-playback/) (Candidate Recommendation Draft, Second Screen Working Group) extends `HTMLMediaElement` with a `remote` attribute (a `RemotePlayback` object) and a `disableRemotePlayback` attribute. It abstracts AirPlay, Chromecast (when surfaced through this API), and other vendor-specific cast affordances under a single observable surface:

```javascript
video.remote.watchAvailability((available) => {
  castButton.hidden = !available
})

castButton.addEventListener("click", () => {
  video.remote.prompt() // user agent picks the device
})
```

Two things interact with the rest of the pipeline:

- `ManagedMediaSource` (the eviction-aware MSE variant Safari shipped in 2023) only enters the `open` state if the page either provides an HLS AirPlay alternative **or** sets `video.disableRemotePlayback = true`. Players that rely on `ManagedMediaSource` must make this choice explicitly.[^mms]
- DRM policy travels with the stream, not the surface. A license issued for the local CDM is not automatically valid on the remote receiver; production players either re-acquire on remote start or disable remote playback for protected content via `disableRemotePlayback`.

## References

### Specifications

- [RFC 8216 - HTTP Live Streaming](https://datatracker.ietf.org/doc/html/rfc8216) - HLS protocol specification
- [draft-pantos-hls-rfc8216bis](https://datatracker.ietf.org/doc/html/draft-pantos-hls-rfc8216bis) - HLS protocol version 13 (in progress)
- [ISO/IEC 23009-1:2026 - MPEG-DASH](https://www.iso.org/standard/89027.html) - DASH specification (6th edition)
- [ISO/IEC 23000-19:2024 - CMAF](https://www.iso.org/standard/85623.html) - Common Media Application Format
- [ISO/IEC 23001-7:2023 - CENC](https://www.iso.org/standard/84637.html) - Common Encryption standard
- [ITU-T H.264](https://www.itu.int/rec/T-REC-H.264) - Advanced Video Coding specification
- [ITU-T H.265](https://www.itu.int/rec/T-REC-H.265) - High Efficiency Video Coding specification
- [RFC 6716 - Opus Audio Codec](https://datatracker.ietf.org/doc/html/rfc6716) - Opus codec specification
- [W3C Media Source Extensions](https://www.w3.org/TR/media-source-2/) - MSE API specification
- [W3C Encrypted Media Extensions](https://www.w3.org/TR/encrypted-media/) - EME API specification
- [W3C WebRTC](https://www.w3.org/TR/webrtc/) - WebRTC API specification
- [W3C Picture-in-Picture](https://www.w3.org/TR/picture-in-picture/) - Picture-in-Picture API for `HTMLVideoElement`
- [W3C Remote Playback API](https://www.w3.org/TR/remote-playback/) - Remote Playback API for `HTMLMediaElement`
- [WHATWG HTML — The `video` element](https://html.spec.whatwg.org/multipage/media.html#the-video-element) - HTML media element specification

### Documentation

- [Apple HLS Authoring Specification](https://developer.apple.com/documentation/http-live-streaming/hls-authoring-specification-for-apple-devices) - Apple's HLS requirements
- [Apple Low-Latency HLS](https://developer.apple.com/documentation/http-live-streaming/enabling-low-latency-http-live-streaming-hls) - LL-HLS implementation guide
- [DASH-IF Implementation Guidelines](https://dashif.org/guidelines/) - DASH interoperability guidelines
- [DASH-IF Timing Model](https://dashif.org/Guidelines-TimingModel/) - DASH timing and synchronization
- [Widevine DRM](https://www.widevine.com/) - Google's DRM documentation
- [FairPlay Streaming](https://developer.apple.com/streaming/fps/) - Apple's DRM documentation
- [MDN Media Source Extensions API](https://developer.mozilla.org/en-US/docs/Web/API/Media_Source_Extensions_API) - MSE developer reference

### Tools

- [FFmpeg Documentation](https://ffmpeg.org/documentation.html) - Video processing toolkit
- [Shaka Player](https://github.com/shaka-project/shaka-player) - Open-source DASH/HLS player
- [hls.js](https://github.com/video-dev/hls.js) - Open-source HLS player for MSE
- [dash.js](https://github.com/Dash-Industry-Forum/dash.js) - Reference DASH player
