---
title: Design a Time Series Database
description: "Designing a time-series database for metrics and monitoring — LSM-style block storage, Gorilla compression at ~1.37 bytes/sample, inverted-index label lookup, cardinality control, tiered retention, and distributed query fanout."
date: 2026-10-05
lastVerified: 2027-01-02
tags: ["system-design", "interview-prep", databases, storage, "distributed-systems", reliability]
---
# Design a Time Series Database

A time-series database (TSDB) for metrics and monitoring has to absorb millions of samples per second, answer dashboard queries quickly, keep months of history at an affordable cost, and survive the day someone adds a request ID as a label. This design uses an LSM-style block engine modelled on [Prometheus](https://prometheus.io/docs/prometheus/latest/storage/), [Gorilla-style compression](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf) inside the chunks, and a sharded, replicated layer on top in the style of [Cortex](https://cortexmetrics.io/docs/architecture/) and [Mimir](https://grafana.com/docs/mimir/latest/get-started/about-grafana-mimir-architecture/).

```mermaid
flowchart TB
    Agents["Agents and collectors"] --> LB["Load balancer"] --> Dist["Distributors"]
    subgraph Write["Write path"]
        Dist --> WAL[("Write-ahead log")] --> Head["Ingester head and index"]
    end
    subgraph Storage["Storage"]
        Blocks[("Blocks: chunks and index")]
        Compactor["Compactor, downsampler, retention"] <--> Blocks
    end
    Head -->|"flush every 2h"| Blocks
    subgraph Read["Query path"]
        Query["Query engine"] <--> Cache[("Result cache")]
    end
    Query -->|"recent data"| Head
    Query -->|"older data"| Blocks
```

## Scope and scale

The workload is **append-only writes and time-range reads**. Samples arrive roughly in timestamp order, are almost never updated, and are read back as ranges selected by labels. Every design choice below exploits that.

### Requirements

| Capability | Priority | Depth here |
| :--- | :--- | :--- |
| Metric ingestion (push) | Core | Full |
| Range queries by time | Core | Full |
| Label-based filtering | Core | Full |
| Aggregations (`sum`, `avg`, `max`, p99) | Core | Full |
| Downsampling and rollups | Core | Full |
| Retention policies | Core | Full |
| Distributed queries | Core | Full |
| Cardinality management | Core | Full |
| Alerting integration | High | Only where it affects storage |
| Multi-tenancy | High | Overview |
| Exemplar storage (links to traces) | Medium | Brief |
| Anomaly detection | Low | Out of scope |

Design targets (assumptions for this exercise, not measurements):

| Property | Target | Why |
| :--- | :--- | :--- |
| Write throughput | 1M+ samples/s per node | Telemetry volume grows with the fleet |
| Query latency, recent data | p99 < 100 ms | Dashboard refresh and alert evaluation |
| Query latency, old data | p99 < 5 s | Historical analysis can wait a little |
| Storage | < 2 bytes per sample | Makes months of retention affordable |
| Availability | 99.9% | Monitoring has to survive partial outages, which is when it is read |
| Durability of acknowledged samples | 99.999% | Metrics are evidence after an incident |
| Retention | raw 15 days, rollups up to 2 years | Granularity against cost |

### Scale estimate

Assume 100,000 hosts (servers, containers, VMs), 500 metrics each, collected every 10 seconds.

- **Active series:** 100,000 × 500 = 50 million
- **Ingest rate:** 50M / 10 s = 5M samples/s, with an assumed 2x burst during deployments
- **Samples per day:** 5M × 86,400 = 4.32 × 10¹¹
- **Uncompressed:** 16 bytes per sample (timestamp plus double) gives 6.9 TB/day

Retention cost is where intuition goes wrong. The table assumes every stored number costs Gorilla's 1.37 bytes, which is optimistic for noisy data, and ignores indexes and replicas. A rollup keeps four numbers per interval (min, max, sum, count).

| Tier | Resolution | Retention | Stored values per series per day | Per day | Total |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Raw | 10 s | 15 days | 8,640 | 592 GB | 8.9 TB |
| Rollup | 1 min | 90 days | 1,440 × 4 = 5,760 | 395 GB | 36 TB |
| Rollup | 1 h | 2 years | 24 × 4 = 96 | 6.6 GB | 4.8 TB |

The 1-minute tier is four times the size of the raw data it summarises. It has a sixth of the timestamps but four values per timestamp, and it lives six times longer. Keeping it for 2 years would take about 290 TB. Downsampling mainly buys **query speed**; the savings come from *expiring* the finer tiers. The [Thanos compactor documentation](https://thanos.io/tip/components/compact.md/) makes the same warning: keeping all its resolutions can grow storage about 3x.

## Three architectures

### In memory first: Gorilla and Atlas

**Best when** the last few hours matter most, the memory budget is known, and reads must be very fast.

- Active series live in memory as compressed append-only blocks
- Disk is for recovery, not for serving queries
- Older data is handed to a separate long-term store

Facebook's [Gorilla](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf) held the most recent 26 hours in memory as a write-through cache in front of an HBase store, and wrote each series to hosts in two regions without trying to keep them consistent[^gorilla-paper]. Netflix's [Atlas](https://netflix.github.io/atlas-docs/overview/) also keeps data in memory, and controls cost by rolling up older data, mostly by dropping the per-node dimension.

Trade-offs: predictable, very low latency; retention of hours to days; memory cost that grows linearly with series count; and a second system for everything older.

### Local blocks: Prometheus and InfluxDB TSM

**Best when** retention stretches from weeks to months, queries mix recent and old ranges, and storage cost matters.

- A write-ahead log for durability
- An in-memory buffer for the newest window
- Periodic flush to immutable, time-partitioned files, merged in the background
- Optionally, object storage for old blocks

This is the shape of a [log-structured merge tree](https://en.wikipedia.org/wiki/Log-structured_merge-tree), partitioned by time. Prometheus cuts 2-hour blocks and merges them into blocks of up to 31 days[^prom-storage]. InfluxDB's TSM engine (v1) groups data into shards whose duration depends on the retention policy[^influx-tsm].

Trade-offs: cheap long retention and good compression, at the price of background CPU, write amplification, slower reads of old data, and one node's disk and failure domain.

### Distributed: M3, Cortex and Mimir

**Best when** one node cannot keep up, tenants must be isolated, or queries span regions.

- Stateless distributors hash each series onto a ring of stateful ingesters
- Each tenant has its own WAL, head and index
- Query front ends split and fan out queries, then merge and aggregate
- Long-term blocks live in object storage

[Uber's M3](https://www.uber.com/blog/m3/) reported in 2018 that it held 6.6 billion series, aggregating 500 million metrics per second and persisting 20 million of them[^uber-billion]. [Cortex](https://cortexmetrics.io/) and [Grafana Mimir](https://grafana.com/blog/announcing-grafana-mimir/), which grew out of Grafana Labs' work on Cortex, are multi-tenant, Prometheus-compatible stores that keep Prometheus-format blocks in object storage.

Since version 3.0, Mimir's [preferred architecture](https://grafana.com/docs/mimir/latest/get-started/about-grafana-mimir-architecture/about-ingest-storage-architecture/) puts Kafka between distributors and ingesters. A write succeeds once Kafka has persisted it, and ingesters consume from partitions, so heavy queries can no longer stall ingestion. The older "classic" design, where distributors write straight to a quorum of ingesters, is still supported.

Trade-offs: horizontal scale and tenant isolation, against rings or a message log to operate, rebalancing, a network hop on every query, and consistency surprises while scaling up or down.

### Choosing

| | In memory | Local blocks | Distributed |
| :--- | :--- | :--- | :--- |
| Recent-data latency (rough assumption) | Sub-millisecond | 10-100 ms | 50-500 ms |
| Practical retention | Hours to days | Weeks to months | Years, in object storage |
| Storage | Compressed, in RAM | Compressed, on disk | Compressed, in object storage, per tenant |
| Cardinality limit | RAM | RAM for the head, disk for blocks | Add nodes; limit per tenant |
| Operating cost | Low, but needs a long-term store | Low | High: rings or Kafka, compaction, rebalancing |
| Best for | Live operational dashboards | Single-cluster monitoring | Shared, multi-tenant platforms |

This design takes **local blocks as the storage engine** and wraps it in the distributed layer. Both halves are useful on their own.

Other engines make different bets. [VictoriaMetrics](https://github.com/VictoriaMetrics/VictoriaMetrics/blob/master/lib/encoding/encoding.go) turns values into integers, applies delta or delta-of-delta, then ZSTD. [InfluxDB 3](https://docs.influxdata.com/influxdb3/core/) writes Parquet files to object storage or local disk. [TimescaleDB](https://www.tigerdata.com/docs/learn/hypertables/understand-hypertables) (from Tiger Data) partitions PostgreSQL tables by time, and [QuestDB](https://questdb.com/docs/architecture/questdb-architecture/) is column-oriented.

## Service architecture

Five roles, which can be one process on a small installation and separate deployments on a large one.

| Role | State | Responsibilities |
| :--- | :--- | :--- |
| Distributor | None | Parse and validate the wire format; extract metric name, labels, timestamp and value; hash the canonical series for routing; forward to replica ingesters; shed load when they cannot keep up |
| Ingester | WAL, head, local blocks | Log every batch before acknowledging; buffer samples per series; index active series; cut a block every 2 hours |
| Compactor | None of its own | Merge small blocks into larger ones; drop deleted and duplicate samples; rebuild the index; delete blocks past retention |
| Query engine | Caches | Parse the query (PromQL here; InfluxQL or SQL in other systems); pick the blocks that overlap the time range; resolve selectors through the index; fetch, decompress and aggregate; return results and any exemplars |
| Lifecycle manager | Policies | Per-tenant retention; downsampling jobs (raw to 1 minute to 1 hour); moving blocks between storage tiers; per-tenant usage for quotas and billing |

## Data model and API

### Series and samples

A **series** is a metric name plus a set of labels. A **sample** is a `(timestamp, value)` pair belonging to one series.

```typescript
interface Sample {
  timestamp: number // Unix milliseconds
  value: number // IEEE 754 double
}

interface Series {
  labels: Record<string, string> // includes __name__
  samples: Sample[]
}
```

```text
http_requests_total{method="GET", status="200"}
  labels sorted by name: __name__="http_requests_total", method="GET", status="200"
```

Sort the labels before hashing, with a separator byte that cannot appear in the strings, so that the same series always gets the same hash whatever order the client sent. That keeps routing to the same replicas stable and lets duplicates be found. The hash is not an identity: on a match, compare the labels too, or one collision silently merges two series. The [index code](#inverted-index) below does both.

### Conceptual schema

A TSDB does not keep samples in relational tables. The model is still easier to reason about in SQL: which things are unique, what is looked up by what, and what query planning prunes on.

```sql
-- Series registry: what the inverted index answers
CREATE TABLE series (
    id          BIGSERIAL PRIMARY KEY,
    labels_hash BIGINT NOT NULL,           -- lookup key, not identity
    labels      JSONB  NOT NULL UNIQUE,    -- identity, including __name__
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_series_hash   ON series (labels_hash);
CREATE INDEX idx_series_labels ON series USING GIN (labels);

-- Samples: in a real TSDB these are compressed chunks, not rows
CREATE TABLE samples (
    series_id BIGINT NOT NULL REFERENCES series (id),
    timestamp TIMESTAMPTZ NOT NULL,
    value     DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (series_id, timestamp)
);

-- Block metadata: what query planning prunes on
CREATE TABLE blocks (
    ulid        TEXT PRIMARY KEY,
    min_time    TIMESTAMPTZ NOT NULL,
    max_time    TIMESTAMPTZ NOT NULL,
    num_samples BIGINT  NOT NULL,
    num_series  INTEGER NOT NULL,
    level       INTEGER NOT NULL DEFAULT 1,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_blocks_time ON blocks (min_time, max_time);
```

The GIN index answers equality matchers written as containment, `labels @> '{"status": "500"}'`, but does nothing for regex matchers. A TSDB's posting lists handle both.

### Write API

`POST /api/v1/write` accepts [Prometheus Remote-Write](https://prometheus.io/docs/specs/prw/remote_write_spec/), a Snappy-compressed protobuf. [InfluxDB line protocol](https://docs.influxdata.com/influxdb/v1/write_protocols/line_protocol_tutorial/) and [OTLP](https://opentelemetry.io/docs/specs/otlp/) can be translated into the same internal form at the distributor.

The same three samples in two text formats people send (Prometheus exposition timestamps are milliseconds, line protocol defaults to nanoseconds):

```text
# Prometheus exposition format
http_requests_total{method="GET",status="200"} 1234 1704067200000
http_requests_total{method="POST",status="500"} 5 1704067200000
cpu_usage{host="server-1",core="0"} 0.75 1704067200000

# InfluxDB line protocol
http_requests,method=GET,status=200 total=1234 1704067200000000000
http_requests,method=POST,status=500 total=5 1704067200000000000
cpu,host=server-1,core=0 usage=0.75 1704067200000000000
```

Remote-Write itself is binary:

```protobuf
message WriteRequest {
  repeated TimeSeries timeseries = 1;
  // Field 2 is reserved. Prometheus also sends metric metadata:
  repeated MetricMetadata metadata = 3;
}

message TimeSeries {
  repeated Label labels = 1;    // sorted by name, including __name__
  repeated Sample samples = 2;  // in timestamp order
}

message Label {
  string name = 1;
  string value = 2;
}

message Sample {
  double value = 1;
  int64 timestamp = 2;  // Unix milliseconds
}
```

[Remote-Write 2.0](https://prometheus.io/docs/specs/prw/remote_write_spec_2_0/), still marked experimental, interns strings in a symbol table and adds metadata, exemplars, start timestamps and native histograms.

The status code is part of the design, because it controls what senders retry:

| Response | Meaning | Sender behaviour under Remote-Write |
| :--- | :--- | :--- |
| `2xx` (usually `204`) | Stored | Move on |
| `400` | Invalid, or over a series limit | Must not retry |
| `429` | Rate limited | May retry |
| `5xx` | Overloaded or broken | Must retry with backoff |

#### Push or pull

| | Push (chosen here) | Pull (Prometheus scraping) |
| :--- | :--- | :--- |
| Client | Simple: send to one address | Must expose an endpoint |
| Network | Outbound only, which firewalls tolerate | The server must reach every target |
| Scaling ingestion | Stateless distributors behind a load balancer | Targets have to be shared out between scrapers |
| Discovery and health | A silent client looks like no data | Needs service discovery, and a dead target is obvious |
| Interval | Up to each client | Set by the server |

Prometheus deliberately [pulls](https://prometheus.io/docs/introduction/faq/#why-do-you-pull-rather-than-push). Remote-Write gives a hybrid: a local Prometheus scrapes, then pushes to the central store.

### Query API

Following the [Prometheus HTTP API](https://prometheus.io/docs/prometheus/latest/querying/api/) gets existing dashboards working for free.

#### Range queries

`GET /api/v1/query_range` (or `POST`, for long expressions):

| Parameter | Type | Meaning |
| :--- | :--- | :--- |
| `query` | string | PromQL expression |
| `start` | RFC 3339 or Unix seconds | Start of the range, inclusive |
| `end` | RFC 3339 or Unix seconds | End of the range, inclusive |
| `step` | duration or seconds | Distance between evaluated points |

```text
GET /api/v1/query_range?query=rate(http_requests_total{status="500"}[5m])&start=1704067200&end=1704153600&step=60
```

```json
{
  "status": "success",
  "data": {
    "resultType": "matrix",
    "result": [
      {
        "metric": { "method": "GET", "status": "500", "instance": "server-1:9090" },
        "values": [
          [1704067200, "0.5"],
          [1704067260, "0.7"],
          [1704067320, "0.3"]
        ]
      }
    ]
  }
}
```

Two details of that contract matter. Values are strings, because JSON has no `NaN` or `Inf`. And the metric name is gone from the labels, because `rate()` returns something that is no longer that metric.

#### Label and series endpoints

| Endpoint | Returns |
| :--- | :--- |
| `GET /api/v1/labels` | Label names |
| `GET /api/v1/label/<name>/values` | Values of one label, for dashboard drop-downs |
| `GET /api/v1/series?match[]=` | Series matching a selector, for cardinality debugging |

```text
GET /api/v1/series?match[]=http_requests_total{status=~"5.."}
```

The first two are answered from the inverted index alone.

#### Query limits

Every read API needs bounds, or one careless regex takes the cluster down:

- **Points per series.** The `step` parameter is the cheapest protection. There is no point returning more points than the chart has pixels, and Prometheus rejects range queries over [11,000 points per series](https://github.com/prometheus/prometheus/blob/main/web/api/v1/api.go) (enough for a week at 60 s).
- **Work per query.** Prometheus's [defaults](https://prometheus.io/docs/prometheus/latest/command-line/prometheus/) are a 2-minute timeout, 20 concurrent queries and 50 million samples loaded per query.
- **Share per tenant.** As a starting assumption: 100 queries a minute and 10 concurrent, tuned from real traffic.

## Write path

```mermaid
sequenceDiagram
    participant A as Agent
    participant D as Distributor
    participant I as Ingesters (3 replicas)
    participant S as Object storage

    A->>D: POST /api/v1/write
    D->>D: Validate, hash labels
    D->>I: Send to the replicas for each series
    I->>I: Check limits, append to WAL
    I->>I: Apply to head
    I-->>D: Ack
    D-->>A: 204 once 2 of 3 have acked
    Note over I,S: Every 2 hours
    I->>S: Cut a block and upload it
```

### Sharding and replication

The distributor places ingesters on a hash ring and sends each series to three of them. The write succeeds when two acknowledge. Reads ask enough replicas to overlap with that write quorum and deduplicate, so one slow or dead node costs nothing visible. This is the classic Cortex and Mimir design, where [each series goes to three ingesters by default](https://grafana.com/docs/mimir/latest/get-started/about-grafana-mimir-architecture/about-classic-architecture/). Each replica also produces its own blocks, and the compactor removes the duplicates later.

This is quorum replication, not consensus: there is no leader and no agreed order between series. A replica that missed a write stays behind for that sample, and the quorum read covers for it. Samples are immutable and keyed by series and timestamp, so merging replicas is a deduplication rather than a conflict resolution.

With a Kafka-style log instead, replication and durability of the write move into the log, and ingesters become consumers that can be rebuilt by replaying it.

### Write-ahead log

The head lives in memory, so every accepted write is first appended to a log. The interesting decision is **when to call `fsync`**.

| Policy | Survives a process crash | Survives power loss on one node | Cost |
| :--- | :--- | :--- | :--- |
| `write()` only, `fsync` when a segment is finished | Yes | No, the tail can be lost | Lowest |
| `fsync` on a timer (group commit) | Yes | All but the last interval | Low |
| `fsync` before every ack | Yes | Yes | A disk flush in every write's latency |

Prometheus is in the first row: a commit [writes the records to the OS](https://github.com/prometheus/prometheus/blob/main/tsdb/wlog/wlog.go) without an `fsync`, and segments are synced as they are rotated. M3DB lets you [choose between syncing every write and batching](https://m3db.io/docs/architecture/m3db/engine/). With three replicas on separate failure domains, group commit is a reasonable default.

#### What goes in the log

Prometheus's [WAL format](https://github.com/prometheus/prometheus/blob/main/tsdb/docs/format/wal.md) borrows from LevelDB and RocksDB:

- Segments are written in 32 KB pages. A record that does not fit is split into fragments, each with a 7-byte header: type, length and CRC32.
- A **series** record stores a series' labels once, with a numeric ID.
- A **samples** record refers to series by that ID, with IDs and timestamps stored as deltas from the first entry.
- A **tombstones** record holds `(series, min time, max time)` ranges that were deleted.

Writing labels once and IDs afterwards is what keeps the log small enough to sit in the write path.

#### An implementation

This version shows the parts that are easy to get wrong: framing with checksums, group commit, telling a torn tail apart from corruption, and checkpoints that survive a crash halfway through. It skips paging and compression.

```typescript
import { mkdir, open, readdir, readFile, rename, truncate, unlink, type FileHandle } from "node:fs/promises"
import { join } from "node:path"
import { crc32 } from "node:zlib"

export const RECORD = { series: 1, samples: 2, tombstones: 3 } as const
export type WALRecord = { type: (typeof RECORD)[keyof typeof RECORD]; data: Uint8Array }

const HEADER = 9 // type (1 byte), length (4), CRC32 of type and data (4)
const checksum = (type: number, data: Uint8Array) => crc32(data, crc32(Uint8Array.of(type)))
const segmentName = (id: number) => String(id).padStart(8, "0")

function frame(records: WALRecord[]): Buffer {
  return Buffer.concat(
    records.flatMap(({ type, data }) => {
      const header = Buffer.alloc(HEADER)
      header.writeUInt8(type, 0)
      header.writeUInt32BE(data.length, 1)
      header.writeUInt32BE(checksum(type, data), 5)
      return [header, data]
    }),
  )
}

/** Decodes records until the end of the buffer or the first one that is incomplete or damaged. */
function parse(buf: Buffer): { records: WALRecord[]; validBytes: number } {
  const records: WALRecord[] = []
  let at = 0
  while (at + HEADER <= buf.length) {
    const type = buf.readUInt8(at)
    const end = at + HEADER + buf.readUInt32BE(at + 1)
    if (end > buf.length) break // torn write
    const data = buf.subarray(at + HEADER, end)
    if (checksum(type, data) !== buf.readUInt32BE(at + 5)) break
    records.push({ type: type as WALRecord["type"], data })
    at = end
  }
  return { records, validBytes: at }
}

export class WriteAheadLog {
  private segment!: FileHandle
  private segmentId = 0
  private size = 0
  private queue: Promise<unknown> = Promise.resolve()
  private group: Promise<void> | null = null
  private readonly dir: string
  private readonly maxSegmentSize: number
  private readonly syncDelayMs: number

  constructor(dir: string, maxSegmentSize = 128 * 1024 * 1024, syncDelayMs = 5) {
    this.dir = dir
    this.maxSegmentSize = maxSegmentSize
    this.syncDelayMs = syncDelayMs
  }

  /** Replays everything on disk, repairs a torn tail, then starts a fresh segment. */
  async open(apply: (record: WALRecord) => void): Promise<void> {
    await mkdir(this.dir, { recursive: true })
    const { checkpoint, segments } = await this.list()
    const files = [...(checkpoint ? [checkpoint.file] : []), ...segments.map(segmentName)]

    for (const [i, file] of files.entries()) {
      const path = join(this.dir, file)
      const buf = await readFile(path)
      const { records, validBytes } = parse(buf)
      if (validBytes < buf.length) {
        // Only the tail of the newest file can be half-written. Anything else is corruption.
        if (i !== files.length - 1) throw new Error(`corrupt WAL file ${file} at byte ${validBytes}`)
        await truncate(path, validBytes)
      }
      records.forEach(apply)
    }
    await this.startSegment(Math.max(checkpoint?.id ?? 0, segments.at(-1) ?? 0) + 1)
  }

  /** Resolves once the records are on stable storage. */
  async append(records: WALRecord[]): Promise<void> {
    const encoded = frame(records)
    await this.serialise(async () => {
      if (this.size > 0 && this.size + encoded.length > this.maxSegmentSize) await this.rotate()
      await this.segment.writeFile(encoded)
      this.size += encoded.length
    })
    await this.groupCommit()
  }

  /** Rewrites the older two thirds of closed segments, keeping what `keep` returns, then deletes them. */
  async checkpoint(keep: (record: WALRecord) => WALRecord | null): Promise<void> {
    const { checkpoint, segments } = await this.list()
    const closed = segments.filter((id) => id < this.segmentId)
    const old = closed.slice(0, Math.floor((closed.length * 2) / 3))
    if (old.length === 0) return

    const inputs = [...(checkpoint ? [checkpoint.file] : []), ...old.map(segmentName)]
    const kept: WALRecord[] = []
    for (const file of inputs) {
      for (const record of parse(await readFile(join(this.dir, file))).records) {
        const result = keep(record)
        if (result) kept.push(result)
      }
    }

    const target = join(this.dir, `checkpoint-${segmentName(old.at(-1)!)}`)
    const tmp = await open(`${target}.tmp`, "w")
    await tmp.writeFile(frame(kept))
    await tmp.sync()
    await tmp.close()
    await rename(`${target}.tmp`, target) // atomic: the checkpoint exists completely or not at all
    await this.syncDir()
    await Promise.all(inputs.map((file) => unlink(join(this.dir, file))))
  }

  async close(): Promise<void> {
    await this.queue
    await this.segment.sync()
    await this.segment.close()
  }

  /** Every append that arrives within the delay shares one fsync. */
  private groupCommit(): Promise<void> {
    this.group ??= new Promise((resolve) => setTimeout(resolve, this.syncDelayMs)).then(() => {
      this.group = null // later appends must wait for the next flush
      return this.serialise(() => this.segment.sync())
    })
    return this.group
  }

  private async rotate(): Promise<void> {
    await this.segment.sync()
    await this.segment.close()
    await this.startSegment(this.segmentId + 1)
  }

  private async startSegment(id: number): Promise<void> {
    this.segment = await open(join(this.dir, segmentName(id)), "a")
    this.segmentId = id
    this.size = 0
    await this.syncDir() // make the new file name itself durable
  }

  private async syncDir(): Promise<void> {
    const dir = await open(this.dir, "r")
    await dir.sync()
    await dir.close()
  }

  private async list() {
    const names = await readdir(this.dir)
    const last = names.filter((n) => /^checkpoint-\d+$/.test(n)).sort().at(-1)
    const checkpoint = last ? { file: last, id: Number(last.split("-")[1]) } : undefined
    const segments = names
      .filter((n) => /^\d+$/.test(n))
      .map(Number)
      .filter((id) => id > (checkpoint?.id ?? 0)) // older ones are leftovers of an interrupted checkpoint
      .sort((a, b) => a - b)
    return { checkpoint, segments }
  }

  /** File operations must not interleave. */
  private serialise<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task)
    this.queue = result.catch(() => {})
    return result
  }
}
```

The caller owns the meaning of records. For a checkpoint, `keep` retains series records for series still in the head and samples newer than the last block, and drops the rest.

#### Sizing and restart time

Prometheus's settings are a good starting point[^prom-storage]:

- 128 MB segments, at least three retained, and enough to cover two hours of raw data
- Compression (`--storage.tsdb.wal-compression`), on by default since 2.20, which roughly halves the log
- Periodic checkpoints that [rewrite the older two thirds of segments](https://github.com/prometheus/prometheus/blob/main/tsdb/head.go)

Size the WAL disk from the head window, not from the steady-state write rate. Replaying the log dominates restart time on a large node, and Prometheus has an optional [memory snapshot on shutdown](https://prometheus.io/docs/prometheus/latest/feature_flags/) to shorten it.

### The head block

The head is the mutable part of the database: one object per active series, plus the inverted index.

- Samples are appended to a compressed chunk per series. Prometheus targets [120 samples per chunk](https://github.com/prometheus/prometheus/blob/main/tsdb/head.go).
- Full chunks are written out and [memory-mapped](https://github.com/prometheus/prometheus/blob/main/tsdb/docs/format/head_chunks.md), leaving mostly the open chunk on the heap.
- Once the head spans three hours (1.5 × the block range), the oldest two hours become an immutable block. The extra hour leaves room for late samples.

Append-only compression wants samples in order. Remote-Write requires senders to keep each series in timestamp order, and Prometheus rejects older samples by default. Accepting late data needs a separate out-of-order buffer and its own log, enabled in Prometheus with [`out_of_order_time_window`](https://prometheus.io/docs/prometheus/latest/configuration/configuration/).

## Chunk compression

Gorilla took 16-byte points down to an average of 1.37 bytes on Facebook's data[^gorilla-paper]. It rests on two observations: samples arrive at regular intervals, and neighbouring values are similar.

### Timestamps: delta of delta

With scrapes every 10 seconds, the deltas are `10, 10, 10, 11, 9` and the differences between deltas are `0, 0, 1, -2`. Store those, with short codes for small numbers:

| Gorilla (seconds) | Prometheus XOR chunk (milliseconds) | Bits written |
| :--- | :--- | :--- |
| `0` | `0` | 1 |
| `10` + 7 bits, for [-63, 64] | `10` + 14 bits | 9 or 16 |
| `110` + 9 bits, for [-255, 256] | `110` + 17 bits | 12 or 20 |
| `1110` + 12 bits, for [-2047, 2048] | `1110` + 20 bits | 16 or 24 |
| `1111` + 32 bits | `1111` + 64 bits | 36 or 68 |

About 96% of Gorilla's timestamps took the single-bit path. Prometheus uses [wider buckets](https://github.com/prometheus/prometheus/blob/main/tsdb/chunkenc/xor.go) because it counts in milliseconds, where the same jitter produces much larger numbers.

### Values: XOR

XOR each float with the previous one. Similar values share the sign, exponent and top of the mantissa, so the result is mostly zeros with a short run of meaningful bits in the middle.

- XOR is zero: write `0`. This was 51% of Gorilla's values.
- The meaningful bits fit inside the previous **window** (at least as many leading and trailing zeros): write `10` and only the window's bits. 30% of values, 26.6 bits on average.
- Otherwise: write `11`, 5 bits of leading-zero count, 6 bits of length, then the bits. This starts a new window. 19% of values, 36.9 bits on average.

Three details break naive implementations. The first non-zero XOR has no previous window, so it must take the `11` path. The 5-bit field holds at most 31 leading zeros, so larger counts are clamped. A length of 64 does not fit in 6 bits, so it is written as 0 (no real length is 0).

### A working encoder and decoder

The decoder is the useful half: it shows that every width it needs is either fixed or already in the stream. This follows the paper's layout with timestamps in whole seconds, except that it stores the first timestamp in full instead of using an aligned block header. It favours clarity over speed, reading and writing one bit at a time.

```typescript
class BitWriter {
  bytes: number[] = []
  length = 0 // in bits

  write(value: bigint, width: number): void {
    for (let i = width - 1; i >= 0; i--) {
      if (this.length % 8 === 0) this.bytes.push(0)
      if ((value >> BigInt(i)) & 1n) this.bytes[this.bytes.length - 1] |= 0x80 >> (this.length % 8)
      this.length++
    }
  }
}

class BitReader {
  private pos = 0
  private readonly bytes: number[]
  constructor(bytes: number[]) {
    this.bytes = bytes
  }

  read(width: number): bigint {
    let out = 0n
    for (let i = 0; i < width; i++, this.pos++) {
      const bit = (this.bytes[this.pos >> 3] >> (7 - (this.pos % 8))) & 1
      out = (out << 1n) | BigInt(bit)
    }
    return out
  }
}

// Delta-of-delta buckets from the Gorilla paper: [-(2^(w-1) - 1), 2^(w-1)] in w bits.
const BUCKETS = [
  { prefix: 0b10n, prefixBits: 2, width: 7 },
  { prefix: 0b110n, prefixBits: 3, width: 9 },
  { prefix: 0b1110n, prefixBits: 4, width: 12 },
]

const view = new DataView(new ArrayBuffer(8))
const toBits = (v: number): bigint => (view.setFloat64(0, v), view.getBigUint64(0))
const fromBits = (b: bigint): number => (view.setBigUint64(0, b), view.getFloat64(0))

const clz64 = (x: bigint): number => 64 - x.toString(2).length
const ctz64 = (x: bigint): number => (x & -x).toString(2).length - 1

type Sample = [timestamp: number, value: number] // timestamp in seconds

export function encode(samples: Sample[]) {
  const out = new BitWriter()
  let prevTime = 0
  let prevDelta = 0
  let prevBits = 0n
  let window: { leading: number; trailing: number } | null = null

  samples.forEach(([time, value], i) => {
    const bits = toBits(value)

    if (i === 0) {
      out.write(BigInt(time), 64)
      out.write(bits, 64)
    } else {
      const delta = time - prevTime

      if (i === 1) {
        if (delta < 0 || delta >= 1 << 14) throw new RangeError("first delta needs 14 bits")
        out.write(BigInt(delta), 14)
      } else {
        const dod = delta - prevDelta
        const bucket = BUCKETS.find(({ width }) => dod > -(1 << (width - 1)) && dod <= 1 << (width - 1))

        if (dod === 0) {
          out.write(0n, 1)
        } else if (bucket) {
          out.write(bucket.prefix, bucket.prefixBits)
          out.write(BigInt(dod + (1 << (bucket.width - 1)) - 1), bucket.width) // biased, never negative
        } else {
          if ((dod | 0) !== dod) throw new RangeError("delta-of-delta needs more than 32 bits")
          out.write(0b1111n, 4)
          out.write(BigInt.asUintN(32, BigInt(dod)), 32) // two's complement
        }
      }
      prevDelta = delta

      const xor = bits ^ prevBits
      if (xor === 0n) {
        out.write(0n, 1)
      } else {
        const leading = Math.min(clz64(xor), 31) // the field is only 5 bits wide
        const trailing = ctz64(xor)

        if (window && leading >= window.leading && trailing >= window.trailing) {
          out.write(0b10n, 2)
          out.write(xor >> BigInt(window.trailing), 64 - window.leading - window.trailing)
        } else {
          const length = 64 - leading - trailing
          out.write(0b11n, 2)
          out.write(BigInt(leading), 5)
          out.write(BigInt(length % 64), 6) // 64 does not fit in 6 bits, so it is written as 0
          out.write(xor >> BigInt(trailing), length)
          window = { leading, trailing }
        }
      }
    }

    prevTime = time
    prevBits = bits
  })

  return { bytes: out.bytes, bitLength: out.length, count: samples.length }
}

export function decode({ bytes, count }: { bytes: number[]; count: number }): Sample[] {
  const input = new BitReader(bytes)
  const samples: Sample[] = []
  let time = 0
  let delta = 0
  let bits = 0n
  let leading = 0
  let trailing = 0

  for (let i = 0; i < count; i++) {
    if (i === 0) {
      time = Number(input.read(64))
      bits = input.read(64)
    } else {
      if (i === 1) {
        delta = Number(input.read(14))
      } else {
        let ones = 0
        while (ones < 4 && input.read(1) === 1n) ones++

        if (ones === 4) {
          delta += Number(BigInt.asIntN(32, input.read(32)))
        } else if (ones > 0) {
          const { width } = BUCKETS[ones - 1]
          delta += Number(input.read(width)) - ((1 << (width - 1)) - 1)
        }
      }
      time += delta

      if (input.read(1) === 1n) {
        if (input.read(1) === 1n) {
          leading = Number(input.read(5))
          const length = Number(input.read(6)) || 64
          trailing = 64 - leading - length
        }
        bits ^= input.read(64 - leading - trailing) << BigInt(trailing)
      }
    }
    samples.push([time, fromBits(bits)])
  }

  return samples
}
```

### Edge cases and block size

- **Staleness markers.** Prometheus marks a series that has disappeared with one particular NaN, [`0x7ff0000000000002`](https://github.com/prometheus/prometheus/blob/main/model/value/value.go). The codec has to preserve all 64 bits, and tests have to compare bits, since `NaN != NaN`. JavaScript does not promise to keep a NaN's payload in a `number`, so a port that must keep the marker should pass values as raw bits.
- **Sparse series.** 14 bits hold a first delta of a little over four hours in seconds. Prometheus writes it as a variable-length integer instead.
- **Decoding is sequential.** Each sample depends on the one before, so reading the last point of a chunk means decoding all of it. The Gorilla authors found that blocks longer than two hours [gain little compression](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf) while making short reads pay for more decoding.

### What ratio to expect

1.37 bytes is a property of Facebook's data as much as of the algorithm. Running the code above on 720 synthetic samples at a steady 10-second interval (two hours):

| Values | Bytes per sample |
| :--- | :--- |
| Constant | 0.27 |
| Small integer random walk | 0.75 |
| Counter growing by 0 to 20 per sample | 1.85 |
| Random gauge with two decimals | 8.21 |

Two-decimal gauges look small to humans and look like noise in binary. Uber saw 2.42 bytes per sample with standard Gorilla-style compression on its production data, and 1.45 with [M3TSZ](https://m3db.io/docs/architecture/m3db/engine/), its variant. InfluxDB's TSM uses [Gorilla's XOR for floats but run-length and simple8b encoding for timestamps](https://docs.influxdata.com/influxdb/v1/concepts/storage_engine/). Measure your own data before sizing the disks.

## Blocks, index and compaction

### Block layout

A block is a directory holding everything needed to query one time window[^prom-storage]:

```text
<ulid>/
├── meta.json     # time range, counts, compaction history
├── index         # symbol table, series, posting lists
├── chunks/
│   ├── 000001    # segment files of compressed chunks, up to 512 MB each
│   └── 000002
└── tombstones    # deletions not yet applied
```

```json
{
  "ulid": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  "minTime": 1704067200000,
  "maxTime": 1704074400000,
  "stats": { "numSamples": 72000000, "numSeries": 100000, "numChunks": 600000 },
  "compaction": { "level": 1, "sources": ["01ARZ3NDEKTSV4RRFFQ69G5FAV"] },
  "version": 1
}
```

Immutability is what makes the rest easy. Blocks can be uploaded, cached, merged and deleted without locks on their contents. Deleting series only writes a tombstone; the space comes back when the block is next rewritten.

### Inverted index

To answer `http_requests_total{method="GET", status="500"}`, the index maps each label pair to a sorted **posting list** of series IDs, and each series to its chunks:

```text
__name__="http_requests_total" → [1, 2, 3, 4, 5, 6, 7, 8, 9]
method="GET"                   → [1, 3, 5, 7, 9]
status="500"                   → [7, 8, 9]
intersection                   → [7, 9]
```

On disk, the [Prometheus index](https://github.com/prometheus/prometheus/blob/main/tsdb/docs/format/index.md) is laid out like this:

- A **symbol table** stores each label string once; everything else refers to it.
- Each **series entry** holds its labels as symbol references, then one `(min time, max time, chunk reference)` triple per chunk. Chunks outside the query range are skipped without being read.
- A **chunk reference** packs the segment file number into the upper 4 bytes and the [offset in that file](https://github.com/prometheus/prometheus/blob/main/tsdb/docs/format/chunks.md) into the lower 4.
- Series are stored sorted by label set and the series ID is derived from the entry's position, so a sorted posting list is also in label order.
- A **postings offset table** finds the list for a given label pair.

The file is read through `mmap`, so the operating system's page cache decides what stays in memory.

The head keeps the same structure in memory, as maps. Equality matchers intersect lists. A regex matcher first takes the union of the lists for every matching value, which is why a regex over a high-cardinality label is slow. Negative matchers subtract. Merging sorted lists is linear, and starting from the shortest keeps intermediate results small.

```typescript
type SeriesID = number
type Labels = Record<string, string>
type Matcher =
  | { op: "=" | "!="; name: string; value: string }
  | { op: "=~" | "!~"; name: string; value: RegExp } // anchored: ^(?:...)$

/** FNV-1a, 64 bit. 0xff never appears in UTF-8, so it separates strings unambiguously. */
export function hashLabels(labels: Labels): bigint {
  let hash = 0xcbf29ce484222325n
  const mix = (byte: number) => (hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n))
  const encoder = new TextEncoder()
  for (const name of Object.keys(labels).sort()) {
    for (const text of [name, labels[name]]) {
      encoder.encode(text).forEach(mix)
      mix(0xff)
    }
  }
  return hash
}

const sameLabels = (a: Labels, b: Labels) =>
  Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((name) => a[name] === b[name])

export class InMemoryIndex {
  // label name -> label value -> series IDs, ascending because IDs only grow
  private postings = new Map<string, Map<string, SeriesID[]>>()
  private series = new Map<SeriesID, Labels>()
  private byHash = new Map<bigint, SeriesID[]>()
  private nextID: SeriesID = 1

  getOrCreate(labels: Labels): SeriesID {
    const hash = hashLabels(labels)
    const candidates = this.byHash.get(hash) ?? []
    // Equal hashes are not proof of equal series.
    const existing = candidates.find((id) => sameLabels(this.series.get(id)!, labels))
    if (existing !== undefined) return existing

    const id = this.nextID++
    this.byHash.set(hash, [...candidates, id])
    this.series.set(id, labels)

    for (const [name, value] of Object.entries(labels)) {
      const values = this.postings.get(name) ?? new Map<string, SeriesID[]>()
      this.postings.set(name, values)
      const list = values.get(value) ?? []
      values.set(value, list)
      list.push(id)
    }
    return id
  }

  // Real PromQL also treats a missing label as "", which this sketch ignores.
  select(matchers: Matcher[]): SeriesID[] {
    const include: SeriesID[][] = []
    const exclude: SeriesID[][] = []

    for (const m of matchers) {
      const values = this.postings.get(m.name) ?? new Map<string, SeriesID[]>()
      const list = typeof m.value === "string" ? (values.get(m.value) ?? []) : union(values, m.value)
      ;(m.op === "=" || m.op === "=~" ? include : exclude).push(list)
    }

    include.sort((a, b) => a.length - b.length) // start with the most selective
    let result = include[0] ?? [...this.series.keys()]
    for (let i = 1; i < include.length && result.length > 0; i++) result = intersect(result, include[i])
    return exclude.reduce(subtract, result)
  }
}

function union(values: Map<string, SeriesID[]>, pattern: RegExp): SeriesID[] {
  const lists = [...values].filter(([value]) => pattern.test(value)).map(([, ids]) => ids)
  return lists.flat().sort((a, b) => a - b)
}

// Sorted-merge intersection and difference: each walks both lists once, O(n + m).
function intersect(a: SeriesID[], b: SeriesID[]): SeriesID[] {
  const out: SeriesID[] = []
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (a[i] === b[j]) out.push(a[i]), i++, j++
    else if (a[i] < b[j]) i++
    else j++
  }
  return out
}

function subtract(a: SeriesID[], b: SeriesID[]): SeriesID[] {
  const out: SeriesID[] = []
  for (let i = 0, j = 0; i < a.length; i++) {
    while (j < b.length && b[j] < a[i]) j++
    if (b[j] !== a[i]) out.push(a[i])
  }
  return out
}
```

Regex matching is anchored in PromQL, so `status=~"5.."` means `^5..$`.

### Compaction

A query over 30 days of 2-hour blocks would open 360 indexes. Compaction merges adjacent blocks into larger aligned windows. Prometheus's ranges grow by a factor of three (2 h, 6 h, 18 h, 54 h and so on), [capped at 31 days or 10% of retention](https://github.com/prometheus/prometheus/blob/main/cmd/prometheus/main.go), whichever is smaller. With the default 15-day retention the cap is 36 hours, so the largest level actually used is 18 h.

```mermaid
flowchart LR
    subgraph L1["2h blocks"]
        A["00-02"]
        B["02-04"]
        C["04-06"]
    end
    subgraph L2["6h blocks"]
        D["00-06"]
        E["06-12"]
        F["12-18"]
    end
    A --> D
    B --> D
    C --> D
    D --> G["18h block 00-18"]
    E --> G
    F --> G
```

The planner merges a window once it is full, or once newer data has moved past it. It leaves the newest block alone, which gives backup tools time to copy it. This sketch follows [`selectDirs`](https://github.com/prometheus/prometheus/blob/main/tsdb/compact.go), without overlap or tombstone handling:

```typescript
const HOUR = 3_600_000
const RANGES = [6 * HOUR, 18 * HOUR] // the levels above 2h that fit under the cap for 15d retention

type Block = { minTime: number; maxTime: number } // [minTime, maxTime)

/** Returns the next group of blocks to merge, or [] if there is nothing to do. */
export function plan(blocks: Block[]): Block[] {
  const sorted = [...blocks].sort((a, b) => a.minTime - b.minTime)
  sorted.pop() // never touch the block just cut from the head
  const latest = sorted.at(-1)
  if (!latest) return []

  for (const range of RANGES) {
    const windows = Map.groupBy(
      sorted.filter((b) => b.maxTime <= (Math.floor(b.minTime / range) + 1) * range),
      (b) => Math.floor(b.minTime / range),
    )
    for (const group of windows.values()) {
      const full = group.at(-1)!.maxTime - group[0].minTime === range
      const closed = group.at(-1)!.maxTime <= latest.minTime // newer data is already past it
      if (group.length > 1 && (full || closed)) return group
    }
  }
  return []
}
```

#### Merging and publishing

Choosing blocks is the easy half. The merge has to apply tombstones, remove duplicates from overlapping blocks (replicas, backfills), and swap the result in so that a crash at any point loses nothing and double-counts nothing.

Each block records the **parents** it was built from. The new block is written under a temporary name and renamed into place, and only then are the parents deleted. If the process dies in between, the next start finds blocks that are listed as parents and [removes them](https://github.com/prometheus/prometheus/blob/main/tsdb/db.go).

This sketch works on decoded samples and stores JSON in place of the index and chunk files. A real compactor can copy chunks that do not overlap or contain deletions without re-encoding them.

```typescript
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

type Sample = [ms: number, value: number]
type Block = {
  meta: { ulid: string; minTime: number; maxTime: number; level: number; parents: string[] }
  series: Map<string, Sample[]> // key: canonical label string
  tombstones: Map<string, [from: number, to: number][]>
}

export function merge(sources: Block[], ulid: string): Block {
  const ordered = [...sources].sort((a, b) => a.meta.minTime - b.meta.minTime)
  const keys = [...new Set(ordered.flatMap((b) => [...b.series.keys()]))].sort() // the index wants sorted series
  const series = new Map<string, Sample[]>()

  for (const key of keys) {
    const byTime = new Map<number, number>() // overlapping blocks (replicas, backfill) collapse here
    for (const block of ordered) {
      const deleted = block.tombstones.get(key) ?? []
      for (const [ms, value] of block.series.get(key) ?? []) {
        if (!deleted.some(([from, to]) => ms >= from && ms <= to)) byTime.set(ms, value)
      }
    }
    if (byTime.size > 0) series.set(key, [...byTime].sort((a, b) => a[0] - b[0]))
  }

  return {
    meta: {
      ulid,
      minTime: Math.min(...ordered.map((b) => b.meta.minTime)),
      maxTime: Math.max(...ordered.map((b) => b.meta.maxTime)),
      level: Math.max(...ordered.map((b) => b.meta.level)) + 1,
      parents: ordered.map((b) => b.meta.ulid),
    },
    series,
    tombstones: new Map(), // applied
  }
}

/** Makes the merged block visible atomically. A real writer also fsyncs every file and directory. */
export async function publish(dataDir: string, block: Block): Promise<void> {
  const final = join(dataDir, block.meta.ulid)
  const tmp = `${final}.tmp`
  await mkdir(tmp, { recursive: true })
  await writeFile(join(tmp, "series.json"), JSON.stringify([...block.series]))
  await writeFile(join(tmp, "meta.json"), JSON.stringify(block.meta))
  await rename(tmp, final)
  await cleanUp(dataDir)
}

/** Safe to run after a crash at any point: drops unfinished blocks and parents that have a child. */
export async function cleanUp(dataDir: string): Promise<void> {
  const names = await readdir(dataDir)
  const unfinished = names.filter((n) => n.endsWith(".tmp"))
  const replaced = new Set<string>()
  for (const name of names.filter((n) => !n.endsWith(".tmp"))) {
    const meta = JSON.parse(await readFile(join(dataDir, name, "meta.json"), "utf8"))
    for (const parent of meta.parents) replaced.add(parent)
  }
  const doomed = [...unfinished, ...names.filter((n) => replaced.has(n))]
  await Promise.all(doomed.map((n) => rm(join(dataDir, n), { recursive: true, force: true })))
}
```

#### Costs and deletes

- **Write amplification.** A sample is written when the head is flushed and again at each level it climbs: up to three times with 2, 6 and 18-hour blocks.
- **Disk headroom.** Sources and result coexist until the swap, so leave room for both.
- **Retention granularity.** Retention deletes whole blocks, and only when every sample in a block has expired. A 30-day block under 15-day retention keeps data for up to 45 days. That is why block size is capped relative to retention.

## Query path

```mermaid
sequenceDiagram
    participant C as Client
    participant Q as Query engine
    participant I as Ingesters
    participant B as Blocks
    participant R as Result cache

    C->>Q: query_range(expr, start, end, step)
    Q->>R: Look up settled time splits
    alt Everything cached
        R-->>Q: Result
    else Something missing
        par Recent data
            Q->>I: Matchers and time range
            I-->>Q: Matching series and chunks
        and Older data
            Q->>B: Read indexes of overlapping blocks
            B-->>Q: Matching chunks
        end
        Q->>Q: Deduplicate, decode, evaluate per step
        Q->>R: Store the settled splits
    end
    Q-->>C: Result
```

Planning is mostly pruning: skip blocks outside the time range using `meta.json`, then use the index to skip series, and only then decompress chunks.

Caching needs one precaution. A range that ends "now" is still filling in, so split queries on time boundaries, cache the settled parts and recompute the recent tail.

Aggregations over many series stay expensive whatever the storage does. [Recording rules](https://prometheus.io/docs/prometheus/latest/configuration/recording_rules/) precompute the ones dashboards ask for repeatedly.

## Downsampling and retention

Long-range queries cannot afford to scan years of 10-second samples, so precompute coarser copies and send each query to the cheapest one that can answer it.

```mermaid
flowchart LR
    subgraph Hot["Hot: local NVMe"]
        Raw["Raw 10s, 15 days, 8.9 TB"]
    end
    subgraph Warm["Warm: networked SSD"]
        M["1-minute, 90 days, 36 TB"]
    end
    subgraph Cold["Cold: object storage"]
        H["1-hour, 2 years, 4.8 TB"]
    end
    Raw -->|downsample| M -->|downsample| H
    Raw -->|"after 15 days"| X(("delete"))
    M -->|"after 90 days"| X
    H -->|"after 2 years"| X
```

Where each kind of data lives follows its access pattern (sizes are per copy, from the estimate above):

| Data | Medium | Why |
| :--- | :--- | :--- |
| Head chunks | Memory, with full chunks memory-mapped | Newest data is written constantly and read most |
| WAL | Local SSD | Sequential appends that must be durable |
| Recent blocks | Local SSD | Frequent random reads |
| Older blocks | Networked SSD or object storage with a cache | Read rarely; cost matters more than latency |
| Oldest rollups | Object storage | Lowest cost per GB |
| Inverted index | Memory for the head, memory-mapped files for blocks | Every query starts here |

That is the layout for a self-contained deployment. A [distributed one](#aws-reference-layout) usually puts all three tiers in object storage and relies on caches. Either way, two rules keep it safe:

- Build the rollup **before** the source expires. Thanos warns that a [retention shorter than the downsampling delay](https://thanos.io/tip/components/compact.md/) deletes data before it can be summarised.
- Keep old blocks in a storage class the query engine can read directly. S3's Glacier Flexible Retrieval and Deep Archive classes are [not available for real-time access](https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-class-intro.html): objects must be restored first, which no dashboard will wait for.

Late data is the awkward case. A sample that arrives after its window has been rolled up leaves the rollup wrong until that block is downsampled again, so the downsampler should wait at least as long as the out-of-order window.

### What rollups cannot answer

- **Percentiles.** A p99 cannot be recovered from min, max, sum and count. Record latencies as histograms, whose buckets can be added across series and time. [Native histograms](https://prometheus.io/docs/specs/native_histograms/) (stable since Prometheus 3.8) store a whole histogram as one sample.
- **Counter rates.** Counters reset when processes restart, and min/max/sum lose where that happened. Thanos keeps a [separate counter aggregate](https://thanos.io/tip/components/compact.md/) for `rate()` and `increase()`.

### Rollups and tier selection

A rollup keeps `min`, `max`, `sum` and `count` per window; the average is derived at query time. Those four merge exactly, so the 1-hour tier can be built from the 1-minute tier without going back to raw data.

Choosing a tier by the length of the query alone is a common bug: a one-hour query about last month is short, and the raw data for it is gone. Select on the **age of the start time** and the requested **step**.

```typescript
type Rollup = { start: number; min: number; max: number; sum: number; count: number }

const DAY = 86_400_000

export const TIERS = [
  { name: "raw", resolutionMs: 10_000, retentionMs: 15 * DAY, source: null },
  { name: "1m", resolutionMs: 60_000, retentionMs: 90 * DAY, source: "raw" },
  { name: "1h", resolutionMs: 3_600_000, retentionMs: 730 * DAY, source: "1m" },
]

/** Merges rollups into wider windows: how the 1h tier is built from the 1m tier. */
export function coarsen(input: Rollup[], windowMs: number): Rollup[] {
  const out = new Map<number, Rollup>()
  for (const r of input) {
    const start = Math.floor(r.start / windowMs) * windowMs
    const acc = out.get(start)
    if (!acc) out.set(start, { ...r, start })
    else {
      acc.min = Math.min(acc.min, r.min)
      acc.max = Math.max(acc.max, r.max)
      acc.sum += r.sum
      acc.count += r.count // store sum and count, never avg: averages of averages are wrong
    }
  }
  return [...out.values()]
}

/** A raw sample is a rollup of one. */
export function rollup(samples: [ms: number, value: number][], windowMs: number): Rollup[] {
  return coarsen(
    samples.map(([start, v]) => ({ start, min: v, max: v, sum: v, count: 1 })),
    windowMs,
  )
}

export function selectTier(startMs: number, stepMs: number, nowMs: number) {
  const alive = TIERS.filter((t) => nowMs - startMs <= t.retentionMs) // finest first
  // The coarsest tier that still resolves the step, else the finest one that has the data.
  return alive.findLast((t) => t.resolutionMs <= stepMs) ?? alive[0]
}
```

## Cardinality

Cardinality, the number of distinct series, is what usually breaks a TSDB. Each series costs head memory, an index entry and at least one chunk, so 50 million quiet series are far more expensive than one million busy ones. A single unbounded label (`request_id`, `user_id`, a raw URL with its query string, an error message) can create millions in minutes.

The usual offenders are `request_id`, `trace_id`, `user_id`, raw URLs with query strings, IP addresses, UUIDs and free-form error messages. Put those values in logs or traces, and link from a metric to a trace with an [exemplar](https://prometheus.io/docs/prometheus/latest/feature_flags/#exemplars-storage). Then enforce limits, because someone will do it anyway.

Three rules make a limiter useful: never reject a series that already exists (or hitting the limit blanks working dashboards), record a series only after all checks pass, and say which limit was hit. Dropping silently is far harder to debug than an error that names the metric and label.

```typescript
type Labels = Record<string, string>
type Limits = { totalSeries: number; seriesPerMetric: number; valuesPerLabel: number }
type CardinalityError = {
  type: "total_series" | "metric_series" | "label_values"
  current: number
  limit: number
  metric?: string
  label?: string
}

export class CardinalityTracker {
  private series = new Set<string>()
  private perMetric = new Map<string, number>()
  private values = new Map<string, Set<string>>() // "metric/label" -> distinct values
  private limits: Limits

  constructor(limits: Limits) {
    this.limits = limits
  }

  /** Returns null if the sample may be written, otherwise the limit it would break. */
  admit(labels: Labels): CardinalityError | null {
    const names = Object.keys(labels).sort()
    const key = JSON.stringify(names.map((n) => [n, labels[n]]))
    if (this.series.has(key)) return null // existing series always get through

    const metric = labels.__name__
    const inMetric = this.perMetric.get(metric) ?? 0
    const { totalSeries, seriesPerMetric, valuesPerLabel } = this.limits
    if (this.series.size >= totalSeries) {
      return { type: "total_series", current: this.series.size, limit: totalSeries }
    }
    if (inMetric >= seriesPerMetric) {
      return { type: "metric_series", metric, current: inMetric, limit: seriesPerMetric }
    }
    for (const label of names) {
      const seen = this.values.get(`${metric}/${label}`)
      if (seen && !seen.has(labels[label]) && seen.size >= valuesPerLabel) {
        return { type: "label_values", metric, label, current: seen.size, limit: valuesPerLabel }
      }
    }

    // Record only after every check has passed.
    this.series.add(key)
    this.perMetric.set(metric, inMetric + 1)
    for (const label of names) {
      const id = `${metric}/${label}`
      this.values.set(id, (this.values.get(id) ?? new Set()).add(labels[label]))
    }
    return null
  }

  /** Which labels are blowing up? This is what an operator asks first. */
  highCardinalityLabels(threshold: number): { label: string; cardinality: number }[] {
    return [...this.values]
      .filter(([, values]) => values.size > threshold)
      .map(([label, values]) => ({ label, cardinality: values.size }))
      .sort((a, b) => b.cardinality - a.cardinality)
  }
}
```

A real limiter also expires idle series, uses counters or sketches instead of exact sets where memory is tight, and counts where the series live (the ingesters) so that replicas and shards agree closely enough.

Size the limits from the estimate, not from habit. If all hosts here report the same 500 metrics, each metric has at least 100,000 series, one per host, so a familiar-looking cap such as "10,000 values per label" would reject the `host` label on day one.

## Dashboards and client rendering

Dashboards are the heaviest readers, and much of what makes them fast happens before a query reaches the database.

A dashboard with 20 panels showing a week at 1-minute resolution asks for 20 × 10,080 = 201,600 points even if every panel is a single series, which is far more than the screen can show.

### Shaping the queries

- **Derive the step from the panel width**, not from the storage resolution. A week across 1,000 pixels is a step of 605 s, which the 1-minute tier can serve.
- **Align `start` and `end` to the step**, so that successive refreshes ask for the same timestamps and can be cached.
- **Run panels in parallel, with a cap**, and render each as it arrives. Identical expressions need only one request.
- **Cancel superseded requests.** Uber found its query service spending much of its time on results nobody was waiting for any more, and [propagated client disconnects](https://www.uber.com/blog/billion-data-point-challenge/) through the query path.
- **Cache on the server.** A CDN helps only for dashboards that may be shared between users.
- **Use a stream for live tails** (server-sent events or WebSocket) and plain HTTP for history.

```typescript
type Panel = { id: string; expr: string }
type Render = (panelId: string, result: unknown) => void

/** One step per horizontal pixel at most, with bounds snapped so that refreshes hit the cache. */
export function alignRange(from: number, to: number, widthPx: number, minStep = 10) {
  const step = Math.max(minStep, Math.ceil((to - from) / widthPx))
  return { start: Math.floor(from / step) * step, end: Math.floor(to / step) * step, step }
}

export function dashboardLoader(baseUrl: string, fetchImpl: typeof fetch = fetch, concurrency = 6) {
  let current: AbortController | undefined

  return async function load(panels: Panel[], from: number, to: number, widthPx: number, render: Render) {
    current?.abort() // a newer refresh makes the old queries worthless
    const { signal } = (current = new AbortController())
    const { start, end, step } = alignRange(from, to, widthPx)
    const queue = [...Map.groupBy(panels, (p) => p.expr)] // identical expressions run once

    async function worker() {
      for (let next = queue.shift(); next && !signal.aborted; next = queue.shift()) {
        const [query, sharing] = next
        const params = new URLSearchParams({ query, start: `${start}`, end: `${end}`, step: `${step}` })
        let result: unknown
        try {
          const response = await fetchImpl(`${baseUrl}/api/v1/query_range?${params}`, { signal })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)
          result = (await response.json()).data.result
        } catch (error) {
          result = error // one failed panel must not blank the dashboard
        }
        if (!signal.aborted) for (const panel of sharing) render(panel.id, result)
      }
    }

    await Promise.all(Array.from({ length: concurrency }, worker))
  }
}
```

### Time ranges

- Relative ranges (`last 1 hour`, `last 7 days`) for monitoring; absolute ones for investigating an incident, so a shared link shows what its author saw
- Auto-refresh scaled to the range: there is no point refreshing a 30-day view every 5 seconds
- Query in UTC, display in the reader's time zone

### Rendering

A `<canvas>` a few hundred or thousand pixels wide cannot show 10,000 points per series. Averaging them down hides exactly the spikes people are looking for, so keep the minimum and maximum of each pixel column:

```typescript
type Point = [t: number, v: number]

/** Keeps the lowest and highest point of each pixel column, in time order, so spikes survive. */
export function minMaxDecimate(points: Point[], from: number, to: number, widthPx: number): Point[] {
  const columns = new Map<number, { min: Point; max: Point }>()
  for (const p of points) {
    const x = Math.min(widthPx - 1, Math.floor(((p[0] - from) / (to - from)) * widthPx))
    const column = columns.get(x)
    if (!column) columns.set(x, { min: p, max: p })
    else if (p[1] < column.min[1]) column.min = p
    else if (p[1] > column.max[1]) column.max = p
  }
  return [...columns.values()].flatMap(({ min, max }) =>
    min === max ? [min] : min[0] < max[0] ? [min, max] : [max, min],
  )
}
```

Server-side alternatives include [LTTB](https://www.uber.com/blog/billion-data-point-challenge/) (largest triangle three buckets), which M3 adopted because it keeps the shape of a line and returns only points that exist in the data. On the client:

- Use a canvas chart library such as [uPlot](https://github.com/leeoniya/uPlot), which [Grafana depends on](https://github.com/grafana/grafana/blob/main/package.json); reach for WebGL only when density demands it
- Render panels as they scroll into view
- Debounce zoom and pan, which otherwise issue a query per frame
- Draw gaps as gaps: a line across missing data invents measurements

## Infrastructure and availability

### Components and requirements

| Component | Needs | Options |
| :--- | :--- | :--- |
| Distributors, query engines | Stateless, autoscaled | Kubernetes Deployment, ECS service |
| Ingesters | Stateful, fast local disk, stable identity | StatefulSet with local volumes |
| Hot blocks | High IOPS, low latency | Local NVMe, EBS gp3, persistent disks |
| Old blocks | Cheap, durable | S3, GCS, MinIO |
| Ring membership | Small, highly available key-value data | Gossip ([memberlist](https://grafana.com/docs/mimir/latest/references/architecture/key-value-store/), Mimir's default), Consul, etcd |

### Capacity check

Mimir publishes [rules of thumb](https://grafana.com/docs/mimir/latest/manage/run-production-environment/planning-capacity/) for its classic architecture. Applied to this estimate (3 replicas, 150 million in-memory series):

| Component | Rule of thumb | This design |
| :--- | :--- | :--- |
| Distributors | 1 core and 1 GB per 25,000 samples/s | 200 cores and 200 GB at 5M/s, double at peak |
| Ingesters, CPU | 1 core per 300,000 series | 500 cores |
| Ingesters, memory | 2.5 GB per 300,000 series | 1.25 TB, before the recommended 50% headroom |
| Ingesters, disk | 5 GB per 300,000 series | 2.5 TB |

These are another system's numbers, so treat them as order-of-magnitude. The lesson holds: **ingesters are sized by series count, not by write rate**. This is a fleet, not the "three beefy nodes" that a per-node write target suggests, and halving cardinality saves far more than halving the scrape rate.

### AWS reference layout

```mermaid
flowchart TB
    NLB["Network Load Balancer"] --> Dist["Distributors"]
    subgraph EKS["EKS cluster, three zones"]
        Dist --> Ing["Ingesters: StatefulSet on local NVMe"]
        Query["Query engines"]
        Comp["Compactor"]
    end
    Comp <--> S3[("S3: blocks and rollups")]
    Ing --> S3
    Query --> Ing
    Query --> S3
    Query <--> Redis[("ElastiCache: result cache")]
```

| Component | Service | Starting size (assumption to load-test) |
| :--- | :--- | :--- |
| Load balancer | NLB | TCP, cross-zone |
| Distributors | EKS on Fargate | 50 pods of 4 vCPU / 8 GB, scaling to 100 at peak |
| Ingesters | EKS on EC2 | 33 × `i4i.4xlarge` (16 vCPU, 128 GiB, 3.75 TB NVMe), 11 per zone |
| Query engines | EKS on Fargate | 2 to 10 pods of 4 vCPU / 8 GB, driven by query load |
| Compactor | EKS on EC2 | Separate nodes with scratch disk |
| Result cache | ElastiCache for Redis | `cache.r6g.large`, cluster mode |
| Block storage | S3 | Standard; colder class for blocks rarely read |
| Ring membership | memberlist | No extra service |

The ingester count is CPU-bound: treating one Mimir core as one vCPU, 500 cores at 16 per node is 32, rounded to 33 for three zones. Memory alone would need only 15. The [instance sizes](https://aws.amazon.com/ec2/instance-types/i4i/) are AWS's; the per-series costs behind the count come from the table above.

Three details that bite:

- An NLB balances **connections**, not requests. Remote-Write senders hold connections open, so load can settle unevenly on distributors.
- The etcd behind EKS belongs to the control plane. Workloads cannot use it as their key-value store.
- S3 Standard-IA bills a [minimum of 30 days and 128 KB per object](https://docs.aws.amazon.com/AmazonS3/latest/userguide/storage-class-intro.html). Do not put fresh blocks there: compaction deletes them within days.

#### Self-hosted equivalents

| Managed | Self-hosted | Reason to switch |
| :--- | :--- | :--- |
| ElastiCache | Redis or memcached on your own nodes | Cost, specific modules |
| S3 | MinIO | On-premises, data sovereignty |
| EKS | k3s or Kubernetes on EC2 | Cost, full control |

### Replication and consistency

- Every series is written to three ingesters in different zones, and a write needs two.
- Reads merge replicas and drop duplicate samples. One replica may lag on recent data; the quorum hides it.
- Durability before upload rests on three WALs on three machines; after upload, on object storage.
- Losing one zone leaves two of three replicas, enough for both reads and writes. Losing two does not.

### Failure modes

| Failure | Behaviour |
| :--- | :--- |
| One ingester crashes | The other two replicas keep accepting writes and serving reads. The restarted node replays its WAL |
| Two of three replicas down | Writes for those series fail with `5xx`; senders retry |
| Write path unavailable | Prometheus retries from its own WAL, but data still unsent after about [2 hours is lost](https://prometheus.io/docs/practices/remote_write/) |
| Object storage unavailable | Recent queries still work from ingesters; older ranges fail with a clear error. Ingesters keep blocks locally until upload succeeds |
| Query engine crashes | Stateless; the load balancer routes to another instance |
| Distributor cannot reach ingesters | It cannot form a quorum, so it returns `5xx`; health checks take it out of rotation and senders retry |
| One tenant floods the system | Per-tenant rate limits answer `429` before shared ingesters suffer |
| Cardinality explosion | Limits reject new series with `400`; existing series continue |

## Limitations and open problems

- **Queries across many series** stay expensive. Recording rules, or continuous aggregates in relational engines, trade freshness and storage for speed.
- **Exemplars and traces.** Linking a sample to a trace needs its own storage. Prometheus keeps exemplars in a [fixed-size circular buffer](https://prometheus.io/docs/prometheus/latest/feature_flags/#exemplars-storage), roughly 100 bytes each for one carrying only a trace ID, and also appends them to the WAL.
- **Multi-tenancy.** Isolation takes more than separate indexes: per-tenant ingest limits, query queueing so one tenant cannot occupy every worker, and usage metering if anyone is charged.

## Takeaways

- Append-only, time-ordered data rewards immutable time-partitioned blocks: cheap writes, cheap expiry, easy distribution.
- Delta-of-delta plus XOR can average under 2 bytes per sample, but the ratio belongs to your data.
- Posting lists make label queries a matter of merging sorted arrays.
- Rollups buy query speed. Storage falls only when finer tiers expire.
- Cardinality, not write rate, sets the memory bill.

## References

- [Gorilla: A Fast, Scalable, In-Memory Time Series Database](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf): Facebook, VLDB 2015
- [InfluxDB storage engine](https://docs.influxdata.com/influxdb/v1/concepts/storage_engine/): TSM and the series index
- [PromQL basics](https://prometheus.io/docs/prometheus/latest/querying/basics/): selectors, matchers and staleness
- [Prometheus storage documentation](https://prometheus.io/docs/prometheus/latest/storage/): blocks, WAL, compaction, retention
- [Prometheus TSDB format documents](https://github.com/prometheus/prometheus/blob/main/tsdb/docs/format/index.md): index, with [chunk encodings](https://github.com/prometheus/prometheus/blob/main/tsdb/docs/format/chunks.md) alongside
- [Grafana Mimir architecture](https://grafana.com/docs/mimir/latest/get-started/about-grafana-mimir-architecture/) and [Cortex architecture](https://cortexmetrics.io/docs/architecture/)
- [M3: Uber's metrics platform](https://www.uber.com/blog/m3/) and [The Billion Data Point Challenge](https://www.uber.com/blog/billion-data-point-challenge/), on its query engine
- [Thanos compactor](https://thanos.io/tip/components/compact.md/): downsampling and retention in practice

[^gorilla-paper]: Pelkonen et al., [Gorilla: A Fast, Scalable, In-Memory Time Series Database](https://www.vldb.org/pvldb/vol8/p1816-teller.pdf), VLDB 2015.
[^prom-storage]: Prometheus project, [Storage documentation](https://prometheus.io/docs/prometheus/latest/storage/).
[^influx-tsm]: InfluxData, [shard group duration](https://docs.influxdata.com/influxdb/v1/query_language/manage-database/): by default 1 hour for retention under 2 days, 1 day from 2 days to 6 months, and 7 days beyond that.
[^uber-billion]: Uber Engineering, [M3](https://www.uber.com/blog/m3/) for the ingest figures. On the read side, [a later post](https://www.uber.com/blog/billion-data-point-challenge/) reports about 2,500 queries and 8.5 billion data points returned per second as of November 2018.
