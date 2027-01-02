---
title: Video Transcoding Pipeline Design
description: "Pipeline architecture for scalable video transcoding — covering codec selection, rate control strategies, chunked parallel encoding, per-title bitrate ladders, VMAF quality validation, and the compute/storage/egress cost trade-offs behind production video platforms."
date: 2026-04-20
lastVerified: 2027-01-02
tags: [media, "platform-engineering", "system-design", architecture]
---

# Video Transcoding Pipeline Design

Building scalable video transcoding pipelines requires orchestrating CPU/GPU-intensive encoding jobs across distributed infrastructure while optimizing for quality, cost, and throughput. This article covers pipeline architecture patterns, codec selection, rate control strategies, job orchestration with chunked parallel processing, quality validation, and failure handling for production video platforms.

```mermaid
%% Diagram: End-to-end transcoding pipeline overview
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Pre["Pre-encode"]
        direction LR
        SRC[Source<br/>upload] --> ING[Ingest<br/>validate + store]
        ING --> ORCH[Orchestrate<br/>queue + schedule]
    end

    subgraph Encode["Distributed encode"]
        direction LR
        CHUNK[Chunk<br/>at GOPs] --> POOL[Worker pool<br/>parallel encode]
        POOL --> MERGE[Merge]
    end

    subgraph Post["Post-encode"]
        direction LR
        QC[QC<br/>VMAF gate] --> PKG[Package<br/>HLS / DASH] --> CDN[CDN]
    end

    Pre --> Encode --> Post
```

*End-to-end transcoding pipeline: source ingestion → orchestration → chunked encoding → quality check → packaging → CDN.*

## The mental model

A video transcoding pipeline transforms source video into multiple renditions optimized for adaptive streaming. The core challenge: encoding is computationally expensive (a 4K video can take 10-100x real-time on CPU), yet platforms need to process thousands of hours daily with predictable latency.

1. **Encoding is the bottleneck.** Everything else (upload, packaging, CDN propagation) takes seconds; encoding takes minutes to hours. Pipeline design optimizes encoding throughput.

2. **Parallelization happens at two levels:** across videos (horizontal scaling via job queues) and within a video (chunked encoding). The first scales linearly with workers; the second reduces wall-clock time for individual jobs.

3. **Rate control determines quality-to-size trade-off.** CRF (Constant Rate Factor) targets quality, CBR (Constant Bitrate) targets file size. Streaming uses constrained VBR (Variable Bitrate)—CRF with bitrate caps—to balance quality consistency with bandwidth predictability.

4. **The bitrate ladder maps quality to network conditions.** Static ladders (one-size-fits-all) waste bits on simple content and starve complex content. Per-title encoding builds content-specific ladders via convex hull optimization; savings of around 20% or more are often cited, but they vary widely by content.

5. **Quality validation closes the loop.** VMAF (Video Multi-Method Assessment Fusion) correlates with human perception better than PSNR/SSIM (Peak Signal-to-Noise Ratio / Structural Similarity Index). Automated quality gates prevent shipping degraded encodes.

6. **Cost splits three ways:** compute (encoding), storage (renditions × retention), egress (CDN delivery). At scale, egress dominates—efficient codecs (AV1, HEVC) reduce storage and egress at the cost of higher compute.

**Cost trade-off summary:**

| Cost Factor | Optimization Lever                 | Trade-off               |
| ----------- | ---------------------------------- | ----------------------- |
| Compute     | GPU encoding, parallel chunking    | Higher infra complexity |
| Storage     | Fewer renditions, efficient codecs | Playback compatibility  |
| Egress      | Better compression, regional CDN   | Compute cost increase   |

## Pipeline Stages

A transcoding pipeline processes videos through distinct stages, each with specific failure modes and scaling characteristics.

### Stage 1: Ingestion and Validation

Before encoding begins, the pipeline validates source files to fail fast on corrupt or unsupported content.

**Validation checks:**

| Check            | Purpose                     | Failure Mode           |
| ---------------- | --------------------------- | ---------------------- |
| Container format | Ensure demuxable            | Corrupt file header    |
| Codec probe      | Verify decoder availability | Unsupported codec      |
| Duration         | Detect truncation           | Incomplete upload      |
| Resolution/FPS   | Enforce limits              | Exceeds max (e.g., 8K) |
| Audio streams    | Map language tracks         | Missing audio          |

**Design decision: Probe vs. full decode.** FFprobe reads metadata in milliseconds; full decode verification takes minutes. Production pipelines typically probe only, accepting that rare corrupt files will fail during encoding. The trade-off: faster validation vs. later failures requiring reprocessing.

```bash title="validation.sh" collapse={1-2, 8-20}
#!/bin/bash
# Probe source file for validation

ffprobe -v error \
  -show_entries format=duration,size,bit_rate \
  -show_entries stream=codec_type,codec_name,width,height,r_frame_rate \
  -of json \
  "$INPUT_FILE"

# Output example:
# {
#   "format": {
#     "duration": "3600.123",
#     "size": "4294967296",
#     "bit_rate": "9534567"
#   },
#   "streams": [
#     {"codec_type": "video", "codec_name": "h264", "width": 1920, "height": 1080, "r_frame_rate": "30000/1001"},
#     {"codec_type": "audio", "codec_name": "aac"}
#   ]
# }
```

**Gotcha: Variable frame rate (VFR).** Some sources (screen recordings, phone videos) have variable frame rates. FFprobe reports average FPS, masking the issue. VFR causes A/V sync drift in HLS/DASH. Mitigation: force constant frame rate during encoding with `-fps_mode cfr` (the older `-vsync` option is deprecated).

### Stage 2: Job Queue and Scheduling

Encoding jobs enter a queue for processing by worker pools. The queue provides decoupling (producers and consumers scale independently), persistence (jobs survive worker crashes), and prioritization (premium content before UGC).

**Queue architecture patterns:**

| Pattern                | Technology                   | Best For                         |
| ---------------------- | ---------------------------- | -------------------------------- |
| Simple FIFO            | SQS, Redis Lists             | Uniform priority, moderate scale |
| Priority queues        | Redis Sorted Sets, RabbitMQ  | Mixed content tiers              |
| Workflow orchestration | AWS Step Functions, Temporal | Complex multi-stage pipelines    |
| Event-driven           | SQS + Lambda/ECS             | Serverless, bursty workloads     |

**Design rationale for SQS:** SQS provides at-least-once delivery with automatic retries, visibility timeout for in-flight job protection, and dead-letter queues (DLQ) for failed jobs. The trade-off: no strict ordering (which transcoding doesn't need) in exchange for high availability.

**Job message structure:**

```json title="job-message.json"
{
  "jobId": "uuid-v4",
  "sourceUrl": "s3://input-bucket/source.mp4",
  "outputPrefix": "s3://output-bucket/encoded/",
  "profile": "hls-h264-ladder",
  "priority": 1,
  "metadata": {
    "title": "Example Video",
    "contentId": "12345"
  },
  "createdAt": "2025-01-15T10:30:00Z"
}
```

**Visibility timeout tuning:** Too short, and a job becomes visible again mid-encode and runs twice. Too long, and a crashed worker's job waits needlessly before retry. Rather than guessing one large value, set a few minutes and have the worker extend it with `ChangeMessageVisibility` as a heartbeat while FFmpeg is still making progress. SQS caps the total at 12 hours, which is one more reason to chunk long encodes.

### Stage 3: Chunked Parallel Encoding

The key to reducing wall-clock time for individual videos: split the source into chunks, encode in parallel, then merge. This is distinct from multi-bitrate encoding (which parallelizes across renditions).

**Why chunking works:** suppose one worker needs 60 minutes for a file. Cut it into 10 equal chunks and give them to 6 workers: each chunk takes 6 minutes, the work finishes in two rounds, and wall-clock time drops to about 12 minutes plus split and merge overhead. With 10 workers it would be about 6.

**Chunking constraints:**

1. **Chunks must start at keyframes (I-frames).** Video codecs use inter-frame compression; P/B-frames reference previous frames. Cutting mid-GOP (Group of Pictures) produces undecodable output.

2. **GOP alignment must be consistent.** If source has irregular keyframe intervals, re-encode to fixed GOP first, or accept variable chunk sizes.

3. **Audio requires independent chunking.** Audio frames don't align with video GOPs. Either:
   - Encode audio once, full-file (audio encoding is fast)
   - Split at packet boundaries and accept minor gaps at chunk joins

**Distributed chunking workflow (fan-out/fan-in):**

```mermaid
%% Diagram: Chunked Parallel Encoding (fan-out / fan-in)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    SRC[Source Video] --> SPLIT[Split at GOP boundaries<br/>ffmpeg -f segment]
    SPLIT --> C1[Chunk 1]
    SPLIT --> C2[Chunk 2]
    SPLIT --> CN[Chunk N]
    C1 --> W1[Worker 1<br/>encode]
    C2 --> W2[Worker 2<br/>encode]
    CN --> WN[Worker N<br/>encode]
    W1 --> CONCAT[Concatenate<br/>ffmpeg -f concat]
    W2 --> CONCAT
    WN --> CONCAT
    CONCAT --> OUT[Final encoded output]
```

*Chunked parallel encoding: split source at GOP boundaries, fan out to workers, then concatenate.*

**Splitting at keyframes:**

```bash title="split-chunks.sh" collapse={1-2}
#!/bin/bash
# Split video into chunks at keyframe boundaries

ffmpeg -i source.mp4 \
  -c copy \
  -f segment \
  -segment_time 60 \
  -reset_timestamps 1 \
  -map 0:v:0 \
  chunk_%03d.mp4
```

**Concatenating encoded chunks:**

```bash title="concat-chunks.sh" collapse={1-5}
#!/bin/bash
# Concatenate encoded chunks back together

# Create file list
echo "file 'encoded_chunk_000.mp4'" > chunks.txt
echo "file 'encoded_chunk_001.mp4'" >> chunks.txt
# ... repeat for all chunks

ffmpeg -f concat -safe 0 -i chunks.txt -c copy output.mp4
```

**Gotcha: Timestamp discontinuities.** Concatenated chunks may have timestamp gaps. Use `-reset_timestamps 1` during split and verify PTS (Presentation Timestamp) continuity after merge. Players handle small gaps (<100ms) but larger discontinuities cause seeks or stalls.

**Production implementation pattern (AWS):**

1. Upload triggers S3 event → Lambda
2. Lambda splits source into chunks, uploads to S3
3. Lambda enqueues N encoding jobs (one per chunk) to SQS
4. ECS Fargate workers pull jobs, encode, upload results
5. DynamoDB tracks chunk completion status
6. When all chunks complete, Step Functions triggers concatenation
7. Final output uploaded to CDN origin

The fine-grained version of this pattern was pioneered by Stanford's [ExCamera (NSDI '17)](https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/fouladi), which split encoding into thousands of tiny tasks on AWS Lambda, each starting from about a quarter-second (six frames) of video, and reported running about 60× faster than multi-threaded `vpxenc` on a 128-core machine at similar quality and bitrate[^excamera]. Production systems rarely run that fine-grained — most pipelines settle for 10-60 second chunks on long-running workers because the orchestration overhead of thousands-way parallelism outweighs the wall-clock win above a certain chunk count.

[^excamera]: Fouladi et al., ["Encoding, Fast and Slow: Low-Latency Video Processing Using Thousands of Tiny Threads"](https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/fouladi), NSDI '17.

## Codec Selection and Rate Control

Codec choice determines compression efficiency, hardware compatibility, and compute cost. Rate control determines quality consistency and file size predictability.

### Codec Comparison for Transcoding

| Codec         | Encode time vs x264 | Bitrate at similar quality | Playback support | Use case |
| ------------- | ------------- | ------------- | ---------------- | ---------------- |
| H.264 (x264)  | 1x            | Baseline      | Universal        | Default, live    |
| H.265 (x265)  | 5-10x         | ~25-50% below H.264 | ~95% of browsers (mostly hardware-dependent) | 4K/HDR VOD |
| AV1 (SVT-AV1) | 10-20x        | ~30% below H.265, ~50% below H.264 | 88% of TVs/STBs submitted to Netflix certification, 2021–25 | High-volume VOD |
| VP9           | ~5x           | Close to H.265 | Chrome, Android | YouTube fallback |

The speed and bitrate figures are rough, commonly cited ranges. Both move a lot with preset, content and encoder version, so measure on your own catalogue.

**Design rationale for codec ladder:** Start with H.264 for universal reach. Add HEVC/AV1 for bandwidth savings on compatible devices. The player negotiates codec via manifest `CODECS` attribute.

**SVT-AV1 adoption note (as of late 2025):** [Netflix reports AV1 now powers 30% of its streaming](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80) and is its second most-used codec, on track to become the primary format. [SVT-AV1 2.0.0 shipped in March 2024](https://www.phoronix.com/news/Intel-SVT-AV1-2.0) with substantial speedups (up to ~100% on the higher-quality "MR" presets) and 1-4% better compression on M9-M13. The Intel/Netflix collaboration produced a production-ready encoder with multi-dimensional parallelism (frame, tile, segment, and SIMD).

### Rate Control Strategies

**CRF (Constant Rate Factor):** Targets perceptual quality. Higher CRF = lower quality, smaller file. The encoder varies bitrate to maintain quality.

| Codec   | CRF Range | Default | "Visually Lossless" |
| ------- | --------- | ------- | ------------------- |
| x264    | 0-51      | 23      | ~18                 |
| x265    | 0-51      | 28      | ~24                 |
| SVT-AV1 | 1-70 (FFmpeg `-crf`: 0-63) | 35 | ~23         |

**Gotcha: CRF produces unpredictable file sizes.** A static scene might encode at 1 Mbps; an action sequence at 15 Mbps. For streaming with bandwidth constraints, use constrained CRF.

**Constrained CRF (Capped VBR):** Combines quality targeting with bitrate limits. Essential for streaming where buffer underruns must be avoided.

```bash title="constrained-crf.sh" collapse={1-2}
#!/bin/bash
# H.264 encoding with capped CRF for streaming

ffmpeg -i source.mp4 \
  -c:v libx264 \
  -preset slow \
  -crf 23 \
  -maxrate 5M \
  -bufsize 10M \
  -profile:v high \
  -level 4.1 \
  output.mp4
```

**Parameter explanation:**

| Parameter         | Purpose                                   |
| ----------------- | ----------------------------------------- |
| `-crf 23`         | Target quality (lower = better)           |
| `-maxrate 5M`     | Peak bitrate cap                          |
| `-bufsize 10M`    | VBV buffer (2x maxrate typical)           |
| `-profile:v high` | H.264 profile (compression features)      |
| `-level 4.1`      | Compatibility level (decoder constraints) |

**CBR (Constant Bitrate):** Forces exact bitrate, padding if necessary. Required only for broadcast/satellite where fixed bitrate is mandated. Wastes bits on simple scenes.

**2-Pass VBR:** First pass analyzes content complexity; second pass allocates bits optimally. Produces best quality-per-bit but needs two passes over the source (x264 runs a faster first pass by default, so the total is less than double). Use for premium VOD where encoding cost amortizes across millions of views.

```bash title="two-pass.sh" collapse={1-2}
#!/bin/bash
# 2-pass encoding for optimal bitrate distribution

# Pass 1: Analysis (no output file)
ffmpeg -i source.mp4 \
  -c:v libx264 -preset slow -b:v 5M \
  -pass 1 -f null /dev/null

# Pass 2: Encode with analysis data
ffmpeg -i source.mp4 \
  -c:v libx264 -preset slow -b:v 5M \
  -pass 2 output.mp4
```

### Preset Trade-offs

Encoder presets trade encoding time for compression efficiency. Slower presets try more encoding options, finding better compression.

Rough rules of thumb for x264:

| Preset    | Encode time (relative) | File size | Use case |
| --------- | ---------- | --------- | -------------- |
| ultrafast | 1x         | +50-100%  | Testing only   |
| veryfast  | 2x         | +20-30%   | Live streaming |
| medium    | 4x         | Baseline  | Default        |
| slow      | 8x         | -5-10%    | VOD            |
| veryslow  | 16x        | -10-15%   | Premium VOD    |

**Production recommendation:** Use `-preset slow` for VOD. `veryslow` typically saves only a further single-digit percentage of file size at matched VMAF, while encoding time roughly doubles. The sweet spot is `slow` for quality-sensitive content, `medium` for high-volume UGC, and never `placebo` outside benchmarks.

## Bitrate Ladder Design

The bitrate ladder defines which resolution/bitrate combinations are offered for adaptive streaming. Poor ladder design causes wasted bandwidth or quality oscillations.

### Static vs. Per-Title Encoding

**Static ladder (one-size-fits-all):** Same renditions for all content. Simple to implement but inefficient.

```
Example static ladder (H.264):
1920x1080 @ 8 Mbps
1920x1080 @ 5 Mbps
1280x720  @ 3 Mbps
1280x720  @ 1.8 Mbps
854x480   @ 1.1 Mbps
640x360   @ 600 kbps
426x240   @ 300 kbps
```

**Problem:** A static talking-head video achieves excellent quality at 1.5 Mbps 1080p. An action sequence needs 8 Mbps. Static ladders either waste bandwidth on simple content or under-serve complex content.

**Per-title encoding:** Analyze each video's complexity and generate a custom ladder. [Netflix described this approach in 2015](https://netflixtechblog.com/per-title-encode-optimization-7e99442b62a2); in one of its examples (*Orange Is the New Black*) the top 1080p rung dropped from 5800 to 4640 kbps, 20% less at the same visual quality.

**Convex hull optimization:** Encode at many bitrate/resolution combinations, measure quality (VMAF), plot the rate-distortion curve. Select the Pareto-optimal points (convex hull) where quality improvements justify bitrate increases.

```mermaid
%% Diagram: Convex hull bitrate ladder construction
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Encode["Exhaustive Encoding"]
        direction TB
        E1[1080p @ 8M]
        E2[1080p @ 5M]
        E3[1080p @ 3M]
        E4[720p @ 3M]
        E5[720p @ 1.5M]
        E6[480p @ 1M]
    end

    M[VMAF scoring<br/>per encode]
    H[Pareto-optimal<br/>convex hull]

    E1 --> M
    E2 --> M
    E3 --> M
    E4 --> M
    E5 --> M
    E6 --> M
    M --> H
```

*Convex hull bitrate ladder: encode many candidates, score with VMAF, keep only the Pareto-optimal rate-distortion points.*

**Per-shot encoding (advanced):** Netflix's [Dynamic Optimizer](https://netflixtechblog.com/dynamic-optimizer-a-perceptual-video-encoding-optimization-framework-e19f1e3a277f) varies encoding parameters per shot within a video, not just per title. Shot-change detection segments the source so that each shot is encoded at the bitrate/resolution that lies on its own rate-distortion convex hull, with a Trellis-based search picking the cross-shot mix that minimizes total bitrate at a target quality. Crucially, the system aligns IDR frames to shot boundaries so that ABR clients can still switch representations seamlessly. This now powers [4K shot-based encodes](https://netflixtechblog.com/optimized-shot-based-encodes-for-4k-now-streaming-47b516b10bbb) and Netflix's HDR catalog.

**Implementation cost:** Per-title encoding requires encoding many variants to find the optimal ladder—typically 50-100 encodes per video. This is practical only when:

1. Content will be viewed millions of times (VOD catalog)
2. Bandwidth savings exceed additional compute cost
3. Pipeline can tolerate longer encoding latency

For UGC (User-Generated Content) with limited views, static ladders remain cost-effective.

### Resolution Capping

**Insight:** Below certain bitrates, lower resolution at higher quality beats higher resolution at lower quality. A crisp 720p image looks better than a blocky 1080p image.

**Resolution cap guidelines:**

| Bitrate  | Max Resolution     |
| -------- | ------------------ |
| < 1 Mbps | 480p               |
| 1-2 Mbps | 720p               |
| 2-5 Mbps | 1080p              |
| > 5 Mbps | 4K (with HEVC/AV1) |

These thresholds vary by content type. Animation tolerates lower bitrates than live action; sports require higher bitrates than drama.

## Quality Validation

Quality validation ensures encoded output meets standards before publishing. Manual QC doesn't scale; automated metrics enable continuous validation.

### Quality Metrics

**VMAF (Video Multi-Method Assessment Fusion):** Machine-learning model trained on human perception scores. [Developed by Netflix with USC (Prof. C.-C. Jay Kuo), Université de Nantes (Prof. Patrick Le Callet), and UT Austin (Prof. Alan Bovik)](https://netflixtechblog.com/vmaf-the-journey-continues-44b51ee9ed12); the work was among the open perceptual metrics honoured with a [Technology & Engineering Emmy announced in January 2021](https://deadline.com/2021/01/technology-and-engineering-emmys-2020-winners-list-1234681167/). VMAF correlates better with human judgment than traditional metrics, especially for compression artefacts that PSNR cannot see.

| VMAF Score | Interpretation                |
| ---------- | ----------------------------- |
| 93+        | Excellent (reference quality) |
| 80-93      | Good (broadcast quality)      |
| 70-80      | Fair (acceptable mobile)      |
| < 70       | Poor (visible artifacts)      |

**PSNR (Peak Signal-to-Noise Ratio):** Classic metric measuring pixel-level differences. Fast to compute but poorly correlates with perception. A PSNR of 40 dB is generally considered good, but the same PSNR can look different depending on content.

**SSIM (Structural Similarity Index):** Measures structural similarity, luminance, and contrast. Better than PSNR but still limited. Values range 0-1; above 0.95 is typically acceptable.

**Production recommendation:** Use VMAF as primary metric with PSNR/SSIM as supplementary. VMAF requires reference video (full-reference metric), making it suitable for VOD but not live.

### Automated Quality Gates

```bash title="quality-check.sh" collapse={1-2}
#!/bin/bash
# Calculate VMAF score using FFmpeg's libvmaf (distorted first, reference second).
# Scale lower-resolution renditions up to the source resolution before comparing.

ffmpeg -i encoded.mp4 -i source.mp4 \
  -lavfi "libvmaf=model=version=vmaf_v0.6.1:log_path=vmaf.json:log_fmt=json" \
  -f null -

# Parse VMAF score from JSON output
VMAF_SCORE=$(jq '.pooled_metrics.vmaf.mean' vmaf.json)

# Quality gate
if (( $(echo "$VMAF_SCORE < 80" | bc -l) )); then
  echo "VMAF score $VMAF_SCORE below threshold, failing job"
  exit 1
fi
```

**VMAF model selection:**

| Model          | Use Case                             |
| -------------- | ------------------------------------ |
| vmaf_v0.6.1    | Default, trained on 1080p TV viewing |
| vmaf_4k_v0.6.1 | 4K content                           |
| vmaf_v0.6.1neg | No Enhancement Gain (NEG) mode: compare encoders without rewarding sharpening or contrast boosts |

**GPU-accelerated VMAF:** [NVIDIA's VMAF-CUDA (shipping in VMAF 3.0 and FFmpeg 6.1+)](https://developer.nvidia.com/blog/calculating-video-quality-using-nvidia-gpus-and-vmaf-cuda/) reports a ~2.5-2.8× per-stream throughput improvement and ~6× system-level throughput at the same power draw (8× L4 vs dual Xeon 8480) compared with CPU `libvmaf`. Use when quality validation becomes a bottleneck — and pair it with NVDEC decoding so the pipeline is fully GPU-resident.

### A/B Testing Quality Configurations

Quality metrics don't capture all perceptual effects. Production systems A/B test encoding configurations:

1. Encode subset with configuration A and B
2. Serve randomly to user cohorts
3. Measure engagement metrics (rebuffer rate, abandonment, watch time)
4. Statistical significance determines winner

This closed-loop approach catches issues metrics miss, such as encoding artifacts that correlate with content type.

## Failure Handling and Resilience

Transcoding pipelines face failures at every stage: corrupt inputs, encoder crashes, resource exhaustion, network errors. Robust error handling is essential.

### Failure Taxonomy

| Failure Type    | Example           | Recovery Strategy         |
| --------------- | ----------------- | ------------------------- |
| Transient       | Network timeout   | Retry with backoff        |
| Resource (OOM)  | Encoder OOM       | Retry with more resources |
| Non-idempotent  | Side effect already published | Fail, don't retry blindly |
| Permanent       | Unsupported codec | Dead-letter queue         |
| Data corruption | Truncated source  | Fail, alert               |

**Critical rule:** Make stages idempotent, and do not blindly retry the ones that are not. Queues such as SQS deliver at least once, so a chunk job will sometimes run twice. Derive output keys from the job and chunk IDs, write to a temporary key, and publish the manifest only after every chunk has been verified. A retry then overwrites identical work instead of producing duplicate or half-written output.

```mermaid
%% Diagram: Failure handling decision tree for transcoding jobs
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    F[Job failure] --> Q1{Failure class?}
    Q1 -->|Transient| R1[Retry w/ backoff]
    Q1 -->|Resource OOM| R2[Retry on larger box]
    Q1 -->|Permanent| DLQ[Dead-letter queue]
    Q1 -->|Non-idempotent| FAIL[Fail - do not retry]
    R1 --> Q2{Attempts left?}
    R2 --> Q2
    Q2 -->|Yes| RUN[Re-enqueue]
    Q2 -->|No| DLQ
    DLQ --> ALERT[Alert + manual triage]
    FAIL --> ALERT
```

*Failure-handling decision tree for transcoding jobs: classify, then retry / re-route / alert.*

### Retry with Exponential Backoff

```typescript title="retry.ts" collapse={1-6}
// Retry with exponential backoff and jitter
interface RetryConfig {
  maxAttempts: number
  baseDelayMs: number
  maxDelayMs: number
}

async function withRetry<T>(operation: () => Promise<T>, config: RetryConfig): Promise<T> {
  let lastError: Error | undefined

  for (let attempt = 0; attempt < config.maxAttempts; attempt++) {
    try {
      return await operation()
    } catch (error) {
      lastError = error as Error

      // Don't retry client errors (4xx equivalent)
      if (isClientError(error)) {
        throw error
      }

      if (attempt === config.maxAttempts - 1) break

      // Exponential backoff with jitter
      const delay = Math.min(config.maxDelayMs, config.baseDelayMs * Math.pow(2, attempt) * (0.5 + Math.random()))

      await sleep(delay)
    }
  }

  throw lastError
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// Bad input will not get better on retry.
const isClientError = (error: unknown) => {
  const status = (error as { status?: number }).status ?? 0
  return status >= 400 && status < 500 && status !== 429
}
```

**Backoff parameters for encoding:**

| Parameter   | Value | Rationale                             |
| ----------- | ----- | ------------------------------------- |
| maxAttempts | 3     | Encoding is expensive; limit attempts |
| baseDelayMs | 5000  | Allow transient issues to resolve     |
| maxDelayMs  | 60000 | Cap wait time at 1 minute             |

### Circuit Breaker Pattern

When a downstream dependency (encoder service, storage) fails repeatedly, stop calling it. This prevents cascading failures and allows recovery.

**Circuit breaker states:**

1. **Closed:** Normal operation, requests pass through
2. **Open:** Failure threshold exceeded, requests fail immediately
3. **Half-open:** After timeout, allow test requests to check recovery

**Thresholds for encoding pipelines:**

| Metric      | Threshold           | Action          |
| ----------- | ------------------- | --------------- |
| Error rate  | > 50% in 10s window | Open circuit    |
| Latency p99 | > 3x baseline       | Shed load       |
| Queue depth | > 10x capacity      | Reject new jobs |

### Dead-Letter Queues

Jobs that fail all retries go to a DLQ for investigation. DLQ messages include:

- Original job payload
- Failure reason and stack trace
- Attempt count and timestamps
- Worker instance ID

**DLQ processing:**

1. Alert on DLQ depth (any message is abnormal)
2. Manual investigation for patterns
3. Fix root cause, reprocess if possible
4. Purge after resolution

### Monitoring and Alerting

**Key metrics:**

| Metric                | Target   | Alert Threshold |
| --------------------- | -------- | --------------- |
| Encoding success rate | > 99.5%  | < 99%           |
| Queue depth           | < 1000   | > 5000          |
| p50 encoding time     | Baseline | > 2x baseline   |
| p99 encoding time     | Baseline | > 5x baseline   |
| VMAF score mean       | > 85     | < 80            |
| DLQ depth             | 0        | > 0             |

**Structured logging:**

```json title="log-entry.json"
{
  "timestamp": "2025-01-15T10:35:42Z",
  "level": "info",
  "jobId": "abc-123",
  "stage": "encoding",
  "codec": "h264",
  "resolution": "1080p",
  "duration_ms": 183000,
  "vmaf_score": 87.3,
  "output_size_bytes": 524288000
}
```

Structured logs enable querying: "Show all jobs with VMAF < 80 in the last hour" or "Average encoding time by codec."

## Cost Optimization

Video transcoding costs split across compute, storage, and egress. At scale, the distribution shifts—what seems negligible at prototype scale dominates at production scale.

### Cost Components

All prices below are AWS US on-demand list prices as of early 2026. The encode speeds are assumptions for the arithmetic, not benchmarks; treat the results as order-of-magnitude.

**Compute costs (rough comparison for 1080p H.264 batch encoding):**

| Instance Type     | Cost/hr | Approx. encode speed | Cost / hr of video |
| ----------------- | ------- | -------------------- | ------------------ |
| c6i.4xlarge (CPU) | $0.68   | ~1× real-time        | $0.68              |
| g4dn.xlarge (GPU) | $0.526  | ~4× real-time        | $0.13              |
| vt1.3xlarge (VPU) | $0.65   | ~8× real-time        | $0.08              |

**Storage costs (S3 Standard):**

| Retention                                                | Cost to keep for 1 year   |
| -------------------------------------------------------- | ------------------------- |
| Standard tier                                            | ~$276 / TB                |
| Source + 7 renditions (upper bound: each one source-sized) | ~$2,208 per TB of source |

**Egress costs (AWS to internet):**

| Volume/month   | Cost/GB |
| -------------- | ------- |
| First 10 TB    | $0.09   |
| Next 40 TB     | $0.085  |
| Next 100 TB    | $0.07   |
| Beyond 150 TB  | $0.05   |

At 1 PB/month sustained egress on the standard public-internet path, AWS bills at the list tiers above land at roughly **$54-56k a month, or ~$0.65-0.7M/year**; some providers list far lower per-GB prices, and committed-use CDN contracts are negotiated well below these tiers. Price your own volume before assuming the list rate.

### Optimization Strategies

**1. Right-size compute:** [AWS benchmarks NVENC at 73% better price/performance than CPU for H.264 and 82% for H.265](https://aws.amazon.com/blogs/compute/optimizing-video-encoding-with-ffmpeg-using-nvidia-gpu-based-amazon-ec2-instances/). Trade-off: GPU encoders produce slightly larger files at the same quality (lower compression efficiency than `x264`/`x265` `slow`/`veryslow`), so the storage and egress savings of a smarter CPU encode can offset the compute win on long-tail VOD. Use GPU for volume and live; use CPU for quality-critical premium VOD where bits ship millions of times.

**2. Reduce rendition count:** Each rendition multiplies storage. Analyze actual device distribution—if 95% of views are 1080p or below, don't encode 4K. Per-title encoding naturally reduces renditions by selecting only necessary quality steps.

**3. Aggressive codec migration:** AV1 typically targets ~30% less bitrate than HEVC and ~50% less than H.264 at matched quality (figures vary by content and preset; these are commonly cited ranges, with 4K/HDR seeing the largest gains). Every percentage point of bitrate reduction directly reduces egress cost; the higher encoding cost amortizes across views, so AV1 is overwhelmingly justified for high-view VOD and increasingly for default streaming once devices support it.

**4. CDN cache efficiency:** CMAF (`fMP4`) lets HLS and DASH share a single set of segment files instead of maintaining `.ts` + `.fmp4` duplicates, removing a full duplicate copy of the media segments from storage and origin (and avoiding double-cache pressure on the CDN). Higher cache hit ratio reduces origin egress. Monitor cache hit rate; sustained < 90% indicates TTL, query-string fragmentation, or segmentation issues.

**5. Regional encoding:** Encode near where content will be consumed. Uploading source to the US, encoding there, then serving an Asian audience adds long-haul transfer and origin-fill latency. Regional encoding pipelines keep data in-region.

### Cost Modeling Example

**Scenario:** 1,000 hours of video/month, 100M views, average 30 minutes watch time

| Component        | Calculation          | Monthly Cost |
| ---------------- | -------------------- | ------------ |
| Encoding (GPU)   | 1,000 hrs × $0.13 per hour of video, per rendition | $130 |
| Storage (one month's output) | 8 TB × $23/TB-month | $184 |
| Egress           | 50 PB × $0.05/GB (top list tier)     | $2,500,000   |

**Insight:** Egress dominates. A 10% compression improvement saves $250,000/month—far exceeding any encoding cost increase from using slower presets or better codecs.

## Security and Content Protection

Video transcoding pipelines handle valuable content and must protect against theft, tampering, and unauthorized distribution.

### Encryption at Rest and Transit

**Storage encryption:** Enable server-side encryption (SSE-S3, SSE-KMS) for all buckets. Source files, intermediates, and outputs should all be encrypted.

**Transit encryption:** All API calls and data transfers over HTTPS/TLS. Inter-service communication within VPC can use internal TLS or rely on VPC isolation.

**Key management:** Use AWS KMS or equivalent for encryption keys. Rotate keys periodically. Separate keys by content classification if required by content agreements.

### DRM Integration

DRM encryption happens during packaging, not encoding. The transcoding pipeline still has to:

1. Maintain chain of custody from source to packager
2. Pass content keys securely to the packaging stage
3. Leave no unencrypted intermediates behind

**CENC (Common Encryption)** with the `cbcs` scheme lets one encrypted output work with Widevine, FairPlay, and PlayReady; only license acquisition differs. See [DRM fundamentals for streaming media](./drm-basics-for-streaming.md).

### Forensic Watermarking

Forensic watermarks embed invisible identifiers (user or session) so that a leak can be traced. The constraint for a transcoding pipeline is that encoding a separate copy per viewer does not scale.

| Approach      | When applied        | Trade-off                             |
| ------------- | ------------------- | ------------------------------------- |
| Pre-encode    | During transcoding  | One full variant per recipient; only viable for small sets such as screeners |
| Session-based | During CDN delivery | Needs watermarking support in packaging or at the edge, for example choosing between pre-encoded A/B segment variants |
| Client-side   | In the player       | Cheap, but can be stripped            |

Whatever the approach, the mark has to survive re-encoding, cropping and scaling. Making it more robust tends to make it more visible.

### Access Control

Give encoding workers read access to the source bucket, write access to the output bucket and nothing else. Run them in private subnets, reach AWS services through VPC endpoints, and alert on unusual access patterns in CloudTrail.

## Conclusion

Building a video transcoding pipeline requires balancing competing concerns: encoding quality vs. speed, compute cost vs. egress cost, simplicity vs. optimization depth. The decisions that matter:

1. **Chunked parallel encoding** reduces wall-clock time for individual jobs. Essential for user-facing latency requirements (e.g., VOD available within hours of upload).

2. **Per-title encoding** with convex hull optimization can deliver bandwidth savings of around 20% or more, depending on content. Worth the complexity for high-view content; overkill for UGC.

3. **Constrained CRF rate control** balances quality consistency with bandwidth predictability. The right choice for streaming; pure CRF for archival.

4. **VMAF-based quality gates** catch encoding issues before they reach users. Automate quality validation; manual QC doesn't scale.

5. **Egress dominates cost at scale.** Efficient codecs (AV1, HEVC) trade higher encoding cost for lower storage and delivery cost—a trade-off that improves with view count.

## Terminology

| Term            | Definition                                                                             |
| --------------- | -------------------------------------------------------------------------------------- |
| **ABR**         | Adaptive Bitrate—streaming technique that switches quality based on network conditions |
| **CBR**         | Constant Bitrate—rate control that maintains fixed bitrate throughout video            |
| **CMAF**        | Common Media Application Format—unified fMP4 container for HLS and DASH                |
| **Convex hull** | Set of Pareto-optimal bitrate/quality points for a video                               |
| **CRF**         | Constant Rate Factor—rate control targeting perceptual quality                         |
| **DLQ**         | Dead Letter Queue—holding area for failed messages                                     |
| **GOP**         | Group of Pictures—sequence from one I-frame to the next                                |
| **HLS**         | HTTP Live Streaming—Apple's adaptive streaming protocol                                |
| **I-frame**     | Intra-frame—independently decodable keyframe                                           |
| **NVENC**       | NVIDIA Video Encoder—hardware encoder on NVIDIA GPUs                                   |
| **Per-title**   | Content-aware encoding that customizes parameters per video                            |
| **PSNR**        | Peak Signal-to-Noise Ratio—pixel-level quality metric                                  |
| **PTS**         | Presentation Timestamp—when a frame should be displayed                                |
| **SSIM**        | Structural Similarity Index—perceptual quality metric                                  |
| **SVT-AV1**     | Scalable Video Technology for AV1—Intel/Netflix encoder                                |
| **VBR**         | Variable Bitrate—rate control allowing bitrate to vary                                 |
| **VBV**         | Video Buffering Verifier—model for constraining bitrate peaks                          |
| **VMAF**        | Video Multi-Method Assessment Fusion—ML-based quality metric                           |
| **VOD**         | Video on Demand—pre-recorded content (vs. live)                                        |
| **VPU**         | Video Processing Unit—specialized video encoding hardware                              |

## References

### Specifications

- [ITU-T H.264](https://www.itu.int/rec/T-REC-H.264) - Advanced Video Coding specification
- [ITU-T H.265](https://www.itu.int/rec/T-REC-H.265) - High Efficiency Video Coding specification
- [ISO/IEC 23000-19 CMAF](https://www.iso.org/standard/85623.html) - Common Media Application Format
- [RFC 8216 - HTTP Live Streaming](https://datatracker.ietf.org/doc/html/rfc8216) - HLS protocol specification

### Official Documentation

- [FFmpeg Documentation](https://ffmpeg.org/documentation.html) - Video processing toolkit
- [x264 Documentation](https://www.videolan.org/developers/x264.html) - H.264 encoder
- [SVT-AV1 GitHub](https://github.com/AOMediaCodec/SVT-AV1) - AV1 encoder by Intel/Netflix
- [AWS MediaConvert](https://aws.amazon.com/mediaconvert/) - Managed transcoding service
- [VMAF GitHub](https://github.com/Netflix/vmaf) - Netflix's quality metric

### Technical References

- [Netflix: AV1 Now Powering 30% of Netflix Streaming](https://netflixtechblog.com/av1-now-powering-30-of-netflix-streaming-02f592242d80) - AV1 adoption (Dec 2025)
- [Netflix: Per-Title Encode Optimization](https://netflixtechblog.com/per-title-encode-optimization-7e99442b62a2) - Original per-title encoding write-up
- [Netflix: Dynamic Optimizer](https://netflixtechblog.com/dynamic-optimizer-a-perceptual-video-encoding-optimization-framework-e19f1e3a277f) - Per-shot encoding framework
- [Netflix: VMAF — The Journey Continues](https://netflixtechblog.com/vmaf-the-journey-continues-44b51ee9ed12) - VMAF model evolution and collaborators
- [NVIDIA: Calculating Video Quality with VMAF-CUDA](https://developer.nvidia.com/blog/calculating-video-quality-using-nvidia-gpus-and-vmaf-cuda/) - GPU VMAF benchmarks
- [Fouladi et al., ExCamera (NSDI '17)](https://www.usenix.org/conference/nsdi17/technical-sessions/presentation/fouladi) - Fine-grained chunked encoding on serverless
- [Phoronix: Intel Releases SVT-AV1 2.0](https://www.phoronix.com/news/Intel-SVT-AV1-2.0) - SVT-AV1 2.0.0 (March 2024) performance notes
- [AWS: Optimizing Video Encoding with FFmpeg on GPU](https://aws.amazon.com/blogs/compute/optimizing-video-encoding-with-ffmpeg-using-nvidia-gpu-based-amazon-ec2-instances/) - GPU encoding price/performance
- [Understanding Rate Control Modes](https://slhck.info/video/2017/03/01/rate-control.html) - CRF, CBR, VBR explained
- [Temporal: Error Handling in Distributed Systems](https://temporal.io/blog/error-handling-in-distributed-systems) - Retry and circuit breaker patterns
