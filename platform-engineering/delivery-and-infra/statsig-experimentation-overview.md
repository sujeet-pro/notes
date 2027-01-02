---
title: "Statsig Experimentation Platform: SDK Architecture and Rollouts"
description: "How Statsig's SDKs evaluate feature flags and experiments — deterministic SHA-256 bucketing, the server vs. client evaluation split, bootstrap initialization, data adapters, and the cloud-vs-warehouse-native deployment trade-off."
date: 2026-05-17
lastVerified: 2027-01-02
tags: [experimentation, "feature-flags", testing, "platform-engineering"]
---

# Statsig Experimentation Platform: SDK Architecture and Rollouts

Statsig is one of the few feature-flagging vendors whose product surface — flags, experiments, product analytics, session replay — sits on a single ingestion and assignment pipeline. For an engineer integrating it, the interesting questions are mechanical: how a user is bucketed, where evaluation runs, what the SDK does on a cold start, how to keep evaluation alive when the Statsig API is unreachable, and how the deployment model (cloud vs. warehouse-native) shapes the rest of the system. This article walks through those mechanics, with links to the official docs and SDK source.

> [!NOTE]
> Ownership has changed: Statsig [agreed to join OpenAI](https://www.statsig.com/blog/openai-acquisition) in September 2025, and in May 2026 [Amplitude took over the Statsig brand, platform, and customers](https://amplitude.com/blog/amplitude-and-statsig-partnership), while the original team stayed at OpenAI. Factor that into any vendor decision.

```mermaid
%% Diagram: Statsig high-level architecture - server vs client evaluation paths
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Statsig["Statsig platform"]
        direction TB
        CDN[(api.statsigcdn.com<br/>download_config_specs)]
        Init[(api.statsig.com<br/>/initialize)]
        Events[(Event ingestion + metrics pipeline)]
    end

    subgraph Server["Server side"]
        direction TB
        SrvApp[Application servers]
        SrvSDK["Server Core SDK<br/>(@statsig/statsig-node-core, etc.)"]
        Adapter[(Optional DataAdapter<br/>Redis / Global Config)]
    end

    subgraph Client["Browser / mobile"]
        direction TB
        ClientApp[App / page]
        ClientSDK["@statsig/js-client<br/>iOS / Android SDKs"]
        Local[(localStorage cache)]
    end

    SrvApp --> SrvSDK
    SrvSDK -- "full spec" --> CDN
    SrvSDK <--> Adapter
    SrvSDK -- "exposures + custom events" --> Events

    ClientApp --> ClientSDK
    ClientSDK -- "user object" --> Init
    Init -- "pre-evaluated payload" --> ClientSDK
    ClientSDK <--> Local
    ClientSDK -- "exposures + custom events" --> Events

    SrvSDK -. "getClientInitializeResponse(user)" .-> ClientSDK
```

*Statsig high-level architecture: server SDKs pull config specs from the CDN and evaluate locally; client SDKs receive pre-evaluated payloads from /initialize.*

## TL;DR

- **Two evaluation models, one assignment algorithm.** Server SDKs download the full ruleset and evaluate locally; client SDKs receive pre-computed values for the current user from `/initialize`. Both produce the same bucket because both feed `SHA-256(salt + unitID)` into a `mod 10000` (experiments) or `mod 1000` (layers) bucket assignment ([How Evaluation Works](https://docs.statsig.com/sdks/how-evaluation-works)).
- **Deterministic, stateless.** SDKs do not persist `user → bucket` mappings. The hash is recomputed every check; the same user gets the same bucket as long as the rule's salt is unchanged ([How Evaluation Works](https://docs.statsig.com/sdks/how-evaluation-works)).
- **Bootstrap is the recommended pattern for SSR.** A server-side `getClientInitializeResponse(user)` produces a JSON payload you can inline into the page; the browser SDK then calls `initializeSync` with no network request, eliminating UI flicker ([Server Core docs](https://docs.statsig.com/server-core/node-core), [Client SDK docs](https://docs.statsig.com/client/javascript-sdk)).
- **Failure mode is "serve last known good."** Server SDKs keep evaluating from in-memory specs when the API is unreachable; new instances coming up during an outage need a `DataAdapter` (Redis, Vercel Global Config, your own table) to recover state ([DataAdapter docs](https://docs.statsig.com/server/concepts/data_store)).
- **Two deployment models.** Statsig Cloud is fully managed; Statsig Warehouse Native runs the Stats Engine inside your BigQuery / Snowflake / Redshift / Databricks. Pick by where your metric source-of-truth already lives, not by raw price ([WHN vs. Cloud](https://docs.statsig.com/statsig-warehouse-native/native-vs-cloud)).

## Mental model

Three concepts cover most of what follows; everything else is mechanics.

- **Config spec.** The serialized definition of every gate, experiment, layer, dynamic config, and ID list in a project. A version of this JSON document is what server SDKs download from the CDN; an evaluated projection of it is what client SDKs receive from `/initialize`.
- **Salt.** A stable, per-rule string. Combined with the user's `unitID` (e.g. `userID`, `stableID`, or any `customID`), it deterministically picks a bucket. Re-using the same rule keeps the same users in the same bucket; creating a new rule re-rolls them ([rollout-toggle FAQ](https://docs.statsig.com/sdks/how-evaluation-works)).
- **Exposure.** A logged event that says "user X was bucketed into variant Y at time T." Statistical analysis runs on exposures, not on rule definitions, so dropping or duplicating them silently corrupts experiment results.

> [!IMPORTANT]
> The package landscape is split across two SDK generations. The legacy Node SDK is `statsig-node` (class methods on a singleton: `await Statsig.initialize(key)`). The current generation is **Server Core** — `@statsig/statsig-node-core` — built on a Rust core, instantiated as `new Statsig(key, options); await statsig.initialize()`. The two surfaces are similar but not identical; the Vercel `EdgeConfigDataAdapter` example, in particular, still uses the legacy `statsig-node` package today. All examples below explicitly mark which generation they target.

## One pipeline for flags, experiments, and analytics

```mermaid
%% Diagram: Statsig unified platform - one ingestion pipeline for all surfaces
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Cfg["Configuration service<br/>serves the config spec"]
    SDK["SDKs<br/>flags and experiments"]
    PA[Product analytics]
    SR[Session replay]
    Pipe["Shared event pipeline<br/>one identity and metric model"]
    Stats["Stats Engine<br/>CUPED, sequential testing"]

    Cfg --> SDK
    SDK -- exposures --> Pipe
    PA --> Pipe
    SR --> Pipe
    Pipe --> Stats
```

*Flags, experiments, product analytics, and session replay share one ingestion path, so an exposure and the conversion event it caused share an identity model.*

The advantage of routing flags, experiments, and analytics through the same pipeline is practical. When the exposure that bucketed a user into variant `B` and the conversion event the user generated five minutes later are processed by the same identity model and the same metric definitions, you don't need to reconcile two pipelines to claim causality. That removes a class of integration bugs that show up as "the feature flag platform says +5% but the analytics dashboard says -2%."

The architecture decomposes into the usual pieces:

| Component | Responsibility |
| :--- | :--- |
| Assignment service | Bucketing and rule evaluation. SDKs do this in-process; the service mostly serves the spec. |
| Configuration service | Persists rule definitions; emits the `download_config_specs` payload consumed by every server SDK. |
| Metrics pipeline | Ingests, dedupes, and stages exposures and custom events. |
| Analysis service | Runs the Stats Engine — CUPED, sequential testing, etc. — against the staged metric data. |

The split matters for failure mode discussion later: a problem in the metrics pipeline shows up as bad analytics, while a problem in the configuration service shows up as stale flags — and the SDK's behavior in each case is different.

### What the Stats Engine actually does

The SDK's job ends once an exposure is logged; the Stats Engine takes over from there. The methodology is out of scope here, but the surface area matters when choosing the platform:

| Capability | What it does | Source |
| :--- | :--- | :--- |
| Frequentist, Bayesian, or SPRT analysis | Frequentist is the default; choose the analysis method per experiment based on the team's decision protocol. | [Statistical methods overview](https://docs.statsig.com/experiments/statistical-methods/introduction) |
| CUPED variance reduction | Automatically uses each user's 7-day pre-exposure data as a covariate to shrink confidence intervals. The technique is from Microsoft's WSDM 2013 paper by Deng, Xu, Kohavi, and Walker[^cuped]. | [Variance reduction docs](https://docs.statsig.com/experiments/statistical-methods/variance-reduction), [CUPED docs](https://docs.statsig.com/experiments/statistical-methods/methodologies/cuped) |
| Sequential testing | Opt-in mSPRT adjustment to p-values and confidence intervals so peeking does not inflate false positives. Needed if anyone acts on frequentist results before the planned end date. | [Sequential testing docs](https://docs.statsig.com/experiments/advanced-setup/sequential-testing) |
| SRM (sample ratio mismatch) checks | Chi-squared test against the planned allocation, run automatically on every experiment; flags assignment-pipeline bugs that silently bias results. | [SRM checks](https://docs.statsig.com/stats-engine/methodologies/srm-checks), [Statsig SRM primer](https://www.statsig.com/blog/sample-ratio-mismatch) |
| Guardrail metrics | Rollout Alerts that you configure on metrics such as latency, errors, or retention; evaluated every 24 hours on Statsig Cloud (on results load in Warehouse Native), so a regression is surfaced alongside the topline win. | [Rollout Alerts docs](https://docs.statsig.com/metrics/rollout-alerts) |

The two operational implications worth internalising up front:

- **SRM is a stop-the-experiment signal, not a warning.** A 50/50 split that arrives as 51/49 with significance is almost always a bug in your assignment plumbing — sticky session caches, downstream filtering, or a bot population landing in only one arm. CUPED will not fix it.
- **Sequential testing is opt-in for a reason.** It costs statistical power (wider intervals) in exchange for the freedom to peek. If your team genuinely commits to fixed-horizon analysis, frequentist with a power calc remains tighter; in practice most teams peek, and sequential is the honest default.

## Deterministic assignment

Hash-based assignment is what makes cross-platform consistency possible at all.

```mermaid
%% Diagram: Deterministic bucket assignment via SHA-256
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    UnitID["unitID<br/>(userID / stableID / customID)"]
    Salt["Per-rule salt"]
    Concat["concat(salt, unitID)<br/>dot-separated"]
    Hash["SHA-256 digest"]
    Reduce["Leading bytes to integer"]
    ModExp{"% 10000<br/>experiments"}
    ModLay{"% 1000<br/>layers"}
    Variant["Compare to allocation thresholds<br/>then map to variant"]

    UnitID --> Concat
    Salt --> Concat
    Concat --> Hash --> Reduce
    Reduce --> ModExp --> Variant
    Reduce --> ModLay --> Variant
```

*Deterministic assignment: SHA-256(salt + unitID) → leading bytes → modulo 10,000 (experiments) or 1,000 (layers) → bucket → variant.*

Per the [How Evaluation Works](https://docs.statsig.com/sdks/how-evaluation-works) doc:

1. Each gate or experiment rule generates a unique, stable salt.
2. The user's `unitID` is concatenated with that salt and run through SHA-256.
3. The resulting digest is reduced to an integer and taken modulo `10000` (for experiments) or `1000` (for layers).
4. That integer is the user's bucket; rule allocation thresholds determine which variant the bucket maps to.

```ts title="assignment-sketch.ts" wrap
// Conceptual sketch — the canonical implementation lives in
// https://github.com/statsig-io/node-js-server-sdk/blob/main/src/Evaluator.ts
// The legacy evaluator joins the parts with dots: for a gate's pass percentage
// it hashes `<configSalt>.<ruleSalt>.<unitID>`, so `salt` is the first two.
import { createHash } from "node:crypto"

export function bucket(unitID: string, salt: string, modulus: 10_000 | 1_000): number {
  const digest = createHash("sha256").update(`${salt}.${unitID}`).digest()
  // The exact byte slice the SDK uses to fold the digest into an integer
  // is an implementation detail; treat the open-source Evaluator as the source of truth.
  const head = digest.readBigUInt64BE(0)
  return Number(head % BigInt(modulus))
}
```

> [!NOTE]
> The public docs only say the digest is "subjected to a modulus operation"; they do not specify byte width or endianness. If you need bit-exact reproduction (say, your own assignment service that must match Statsig's), pin a version of the open-source `Evaluator.ts` and treat that as the contract, not this sketch.

The consequences of the algorithm are worth stating explicitly:

- **Cross-platform consistency.** A web client and a Node backend evaluating the same rule for the same user get the same bucket without any coordination, because both compute the same hash.
- **Temporal consistency under rollout changes.** Take a gate from 0% to 50%, back to 0%, and back to 50% again on the **same rule** and you re-expose the same 50% of users. Create a new rule and the salt changes, so the population re-rolls. This is the operational contract for safe canaries ([How Evaluation Works](https://docs.statsig.com/sdks/how-evaluation-works)).
- **No cached state.** SDKs do not store `user → bucket`. Statsig has written about customers who kept that state in Redis and ended up paying more for Redis than for Statsig itself; the deterministic hash is cheaper than caching it ([archived copy of How Evaluation Works](https://web.archive.org/web/20260211031914/https://docs.statsig.com/sdks/how-evaluation-works)).

## Server SDK: download and evaluate locally

```mermaid
%% Diagram: Server SDK lifecycle - download full config, evaluate locally
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Init["new Statsig(secretKey, options)<br/>await statsig.initialize()"]
    CDN[(api.statsigcdn.com<br/>/v1/download_config_specs)]
    Spec["In-memory config spec<br/>(gates, configs, layers, id_lists)"]
    Poller["Background poller<br/>specsSyncIntervalMs=10000 default"]
    Eval["checkGate / getExperiment / getDynamicConfig<br/>SHA-256(salt+unitID) % 10000<br/>target: sub-1ms"]

    Init -- "GET with secret key" --> CDN
    CDN -- "JSON spec" --> Spec
    Spec --> Eval
    Poller -- "company_lcut delta poll" --> CDN
    CDN -. "atomic swap" .-> Spec

    Caller["Application code"] --> Eval
```

*Server SDK lifecycle: at boot the SDK downloads the full config spec from the CDN, then evaluates everything in-memory; a background poller refreshes specs on a configurable interval (10s default).*

The server-side model is the simpler one to reason about: keep the project's specs in memory, evaluate locally on every check, refresh the specs in the background.

### Initialization (Server Core)

```ts title="server-init.ts" collapse={1-2}
import { Statsig, StatsigUser } from "@statsig/statsig-node-core"

const statsig = new Statsig(process.env.STATSIG_SECRET_KEY!, {
  environment: "production",
})

await statsig.initialize()

const user = new StatsigUser({ userID: "user_123" })
const isOn = statsig.checkGate(user, "new_homepage")
const config = statsig.getDynamicConfig(user, "pricing_tier")
const exp = statsig.getExperiment(user, "recommendation_algorithm")
```

Important deltas from the legacy `statsig-node` SDK ([migration notes](https://docs.statsig.com/server-core/node-core)):

- Construct an instance with `new Statsig(...)`, then `await initialize()`. There is no static `Statsig.initialize(...)` on Server Core.
- The Node Core package ships native binaries; if you use a frozen lockfile (Next.js / Docker multi-stage builds), include the platform-specific subpackages your build and runtime targets need.
- Mark `@statsig/statsig-node-core` as a `serverExternalPackages` entry in `next.config.js` to keep webpack from trying to bundle the native addon.

### Where the spec comes from

The server SDK pulls the project spec from the CDN at the documented endpoint ([CDN edge testing guide](https://docs.statsig.com/guides/cdn-edge-testing)):

```
GET https://api.statsigcdn.com/v1/download_config_specs/<SERVER_SDK_KEY>.json
```

The polling interval is configurable via `specsSyncIntervalMs` in Server Core (`rulesetsSyncIntervalMs` in the legacy SDKs); the default is 10 000 ms in both ([Server Core source](https://github.com/statsig-io/statsig-server-core/blob/main/statsig-rust/src/specs_adapter/statsig_http_specs_adapter.rs), [legacy C++ SDK docs](https://docs.statsig.com/server/cpp)). Updates use a `company_lcut` ("last config-update timestamp") so the SDK can ask the server "anything new since T?" rather than re-downloading the entire payload every cycle, and the in-memory store is swapped atomically once the new payload is parsed.

The shape of the spec — useful when reasoning about cache TTLs and DataAdapter contents:

```ts title="config-specs.ts"
// Simplified; not the exact wire format.
interface ConfigSpecs {
  feature_gates: Record<string, FeatureGateSpec>
  dynamic_configs: Record<string, DynamicConfigSpec>
  layer_configs: Record<string, LayerSpec>
  id_lists: Record<string, string[]>
  has_updates: boolean
  time: number
}
```

### Evaluation latency

Once the spec is in memory, `checkGate` / `getExperiment` / `getDynamicConfig` are synchronous. The Statsig docs target sub-millisecond latency for these calls, with no network involved after init ([How Evaluation Works](https://docs.statsig.com/sdks/how-evaluation-works)). Treat that as a guideline rather than a guarantee — actual latency depends on rule complexity (geo / segment lookups, custom IDs, ID-list segments) and host load.

## Client SDK: pre-computed values

```mermaid
%% Diagram: Client SDK lifecycle - pre-computed values from /initialize
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Init["new StatsigClient(clientKey, user, options)<br/>await client.initializeAsync()"]
    Endpoint[(api.statsig.com /initialize<br/>server-side evaluation)]
    Payload["Pre-computed JSON<br/>{gate, value, ruleId, exposures}<br/>filtered for this user"]
    Cache["localStorage cache<br/>keyed by (sdkKey, userKey)"]
    Calls["checkGate / getLayer / getDynamicConfig<br/>synchronous lookup"]

    Init -- "POST user object" --> Endpoint
    Endpoint -- "tailored payload" --> Payload
    Payload --> Cache
    Cache --> Calls
    Calls -. "details.reason: Network or Cache" .-> Calls

    OfflineNote["Offline / new session:<br/>initializeSync reads localStorage;<br/>NoValues -> code defaults"]
    Cache -.- OfflineNote
```

*Client SDK lifecycle: at boot the SDK sends the user to /initialize and receives a JSON payload of pre-evaluated values; subsequent checks are local, and a localStorage copy survives reloads.*

The browser SDK does not download the full ruleset. Two reasons:

- **Payload weight.** A non-trivial Statsig project has thousands of rules; shipping all of them to every browser session is wasteful.
- **Business-logic exposure.** Rules often encode targeting (paid users in EU, tier-1 customers, beta cohort) that you don't want to ship in plaintext to the client.

So `/initialize` accepts the user object, evaluates everything Statsig-side using the same algorithm a server SDK would, and returns a tailored payload of `{ gate → value, config → values, experiment → group }`.

### Modern `@statsig/js-client` API

```ts title="client-init.ts" collapse={1-2}
import { StatsigClient } from "@statsig/js-client"

const client = new StatsigClient(
  "client-xyz",
  { userID: "user_123", custom: { plan: "premium" } },
  { environment: { tier: "production" } },
)

await client.initializeAsync()

const showNewUI = client.checkGate("new_ui")
const layer = client.getLayer("homepage_promo")
const title = layer.get("title", "Welcome")
```

The constructor takes `(sdkKey, user, options?)`; `initializeAsync()` and `initializeSync()` need no arguments (both accept an optional options object). The `details` object on each result surfaces how the value was resolved (`Network:Recognized`, `Cache:Recognized`, `Bootstrap`, `Prefetch`, `NoValues`) — invaluable for debugging stale-flag reports ([Client SDK docs](https://docs.statsig.com/client/javascript-sdk)).

### Initialization strategies

| Strategy | When values arrive | Best for | Cost |
| :--- | :--- | :--- | :--- |
| `initializeAsync()` (awaited) | After network round-trip | Login flows where staleness is unacceptable | Adds RTT to time-to-interactive |
| `initializeAsync()` (not awaited) | Cache first, network in background | SPAs that can re-render when fresh values land | Mixed values during the bootstrap window |
| `initializeSync()` from cache | Synchronously, from `localStorage` | Repeat visits | Up to one-session staleness |
| **Bootstrap** (`dataAdapter.setData` + `initializeSync`) | Synchronously, from server-injected payload | SSR (Next.js, Remix) | Couples SSR and client init; needs the server payload to be available before render |

### Bootstrap for SSR

Bootstrap is the recommended pattern when SSR is available, because it removes both the UI flicker and the `/initialize` round-trip. The server evaluates the user with Server Core, inlines the result in the page, and the browser SDK starts from it synchronously.

```mermaid
%% Diagram: Bootstrap initialization flow for SSR (Next.js)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Browser
    participant Next as Next.js server
    participant Core as Statsig Server Core SDK
    participant Client as @statsig/js-client

    Browser->>Next: GET /page
    Next->>Core: getClientInitializeResponse(user, {hashAlgorithm:'djb2', filters})
    Note over Core: In-memory evaluation against<br/>cached config spec
    Core-->>Next: Bootstrap JSON (filtered)
    Next-->>Browser: HTML with inlined bootstrap JSON
    Browser->>Client: new StatsigClient(key, user)
    Browser->>Client: client.dataAdapter.setData(json)
    Browser->>Client: client.initializeSync()
    Note over Client: details.reason = 'Bootstrap'<br/>No /initialize round-trip
    Client-->>Browser: Synchronous checkGate / getExperiment
```

*Bootstrap initialization flow: server pre-computes per-user values, ships them in the HTML, and the client SDK initializes synchronously with no network round-trip.*

On the server, `getClientInitializeResponse` returns a JSON string. `hashAlgorithm: "djb2"` is the default and keeps the payload small ([Server Core docs](https://docs.statsig.com/server-core/node-core)).

```ts title="lib/statsig-server.ts" collapse={1-2}
import { Statsig, StatsigUser } from "@statsig/statsig-node-core"

// Cache the promise, not the instance, so concurrent cold-start requests all
// wait for initialize() to finish.
let instance: Promise<Statsig> | null = null

export function getStatsig(): Promise<Statsig> {
  instance ??= (async () => {
    const statsig = new Statsig(process.env.STATSIG_SECRET_KEY!)
    await statsig.initialize()
    return statsig
  })()
  return instance
}

export async function getBootstrapValues(args: { userID: string; custom?: Record<string, string> }) {
  const s = await getStatsig()
  return s.getClientInitializeResponse(new StatsigUser(args), {
    hashAlgorithm: "djb2",
    featureGateFilter: new Set(["new_homepage"]),
    experimentFilter: new Set(["pricing_v2"]),
  })
}
```

```tsx title="pages/index.tsx" wrap collapse={1-2}
import type { GetServerSideProps } from "next"
import { useClientBootstrapInit } from "@statsig/react-bindings"
import { getBootstrapValues } from "../lib/statsig-server"

export const getServerSideProps: GetServerSideProps = async ({ req }) => {
  const userID = (req.headers["x-user-id"] as string) ?? "anonymous"
  // The same user object goes to the server evaluation and to the browser.
  const user = { userID, custom: { source: "web" } }
  const bootstrapValues = await getBootstrapValues(user)
  return { props: { bootstrapValues, user } }
}

type Props = { bootstrapValues: string; user: { userID: string; custom: { source: string } } }

export default function Home({ bootstrapValues, user }: Props) {
  // Initializes during render, so the server HTML and the first client paint agree.
  const client = useClientBootstrapInit(process.env.NEXT_PUBLIC_STATSIG_CLIENT_KEY!, user, bootstrapValues)

  const showNewUI = client.checkGate("new_homepage")
  return showNewUI ? <NewHomepage /> : <ClassicHomepage />
}
```

The `next.config.js` needs `serverExternalPackages: ['@statsig/statsig-node-core']` so the native binary is not bundled.

Outside React, the same three calls apply: construct `StatsigClient` with the same user, pass the string to `client.dataAdapter.setData(...)`, then call `initializeSync()`.

> [!TIP]
> Use `featureGateFilter`, `experimentFilter` and `layerFilter` (options of `getClientInitializeResponse`) to ship only what the page needs. Without filters, the payload contains every gate, experiment and config evaluated for the user, which adds HTML weight and leaks the existence of in-progress experiments to the client.

## DataAdapter: the only resilience knob worth tuning

When Statsig's API is reachable, the SDKs work; when it's not, behavior depends entirely on whether you supplied a `DataAdapter`.

```mermaid
%% Diagram: DataAdapter single-writer / many-reader topology
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CDN[(Statsig CDN<br/>download_config_specs)]

    subgraph Writer["Single writer (cron or dedicated service)"]
        direction TB
        W[Writer SDK instance<br/>implements get + set]
    end

    Store[(Shared store<br/>Redis / Global Config / DB)]

    subgraph Readers["Webserver fleet (read-only DataAdapter)"]
        direction TB
        R1[Server SDK A<br/>set = no-op]
        R2[Server SDK B<br/>set = no-op]
        R3[Server SDK C<br/>set = no-op]
    end

    CDN -- "poll every 30 to 60s" --> W
    W -- "set(key, spec)" --> Store
    Store -- "get(key)" --> R1
    Store -- "get(key)" --> R2
    Store -- "get(key)" --> R3

    Note1["Key format:<br/>statsig|{path}|{format}|{djb2(sdkKey)}"]
    Store -.- Note1
```

*DataAdapter pattern: one writer keeps a shared store fresh; every webserver reads on cold start. This is the standard way to keep new instances functioning during a Statsig API outage.*

### The interface

The `DataAdapter` (also called `DataStore` in some SDK languages) is the SDK's pluggable cache for config specs. The shape is intentionally minimal ([DataAdapter docs](https://docs.statsig.com/server/concepts/data_store)):

```ts title="data-adapter-interface.ts"
interface DataAdapter {
  initialize(): Promise<void>
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  shutdown(): Promise<void>
  // Server Core adds:
  // supportPollingUpdatesFor?(key: string): Promise<boolean>
}
```

In Server Core, the cache key format is `statsig|{path}|{format}|{hashedSDKKey}`, where `path` is `/v1/download_config_specs` or `/v1/get_id_lists`, `format` is `plain_text`, and the SDK key is folded with `djb2` ([DataAdapter docs](https://docs.statsig.com/server/concepts/data_store)). Don't reconstruct these keys yourself unless you have to — the SDK handles them.

### The single most important rule

From the official docs, repeated here because mis-configuring it will silently degrade your platform:

> In most cases, your web servers should only implement the read path (`get`). Leaving the write path (`set`) empty is the best practice. If every SDK instance writes to the store on every update, this creates unnecessary contention and duplication. ([DataAdapter docs](https://docs.statsig.com/server/concepts/data_store))

The recommended topology:

- A single **writer** — either a dedicated microservice with the SDK, or a cron job that fetches `download_config_specs` from the CDN and writes the response into your store.
- Many **readers** — every webserver instance with the SDK and a read-only `DataAdapter` whose `set` is a no-op.

Polling for ongoing updates via the `DataAdapter` is currently supported in the Node.js, Ruby, Go, Java, and .NET SDKs ([DataAdapter docs](https://docs.statsig.com/server/concepts/data_store)). Other languages still need to fall back to the Statsig CDN once after cold start.

### Vercel Global Config, formerly Edge Config (the canonical hosted DataAdapter)

The Vercel adapter ships in `statsig-node-vercel` (note: not `@statsig/vercel-server`) and exposes `EdgeConfigDataAdapter` ([Vercel guide](https://vercel.com/docs/global-config/global-config-integrations/statsig-global-config), [GitHub source](https://github.com/statsig-io/vercel-data-adapter-node)). It targets the **legacy** `statsig-node` SDK today:

```ts title="vercel-edge-bootstrap.ts" wrap
import Statsig from "statsig-node"
import { createClient } from "@vercel/global-config"
import { EdgeConfigDataAdapter } from "statsig-node-vercel"

const edgeConfigClient = createClient(process.env.GLOBAL_CONFIG!)
const dataAdapter = new EdgeConfigDataAdapter({
  edgeConfigClient,
  edgeConfigItemKey: process.env.EDGE_CONFIG_ITEM_KEY!,
})

await Statsig.initialize("statsig-server-api-key-here", { dataAdapter })
```

The Statsig Vercel native integration pushes config updates into your Global Config item automatically, so the adapter's read-only `get` is enough for most setups.

### Redis (write-it-yourself)

The first-party Redis reference is `statsig-node-redis` ([repo](https://github.com/statsig-io/node-js-server-sdk-redis)). It targets the legacy SDK (its peer dependency is `statsig-node` 5.x), so with Server Core treat it as a reference and implement the interface yourself. The wiring follows the same shape; the only design decision is who owns the writer.

## Cloud vs. Warehouse Native

The deployment-model decision shapes everything downstream — what data you ship, what the latency budget for analysis looks like, who owns the metrics catalogue. The two options have meaningful trade-offs ([WHN vs. Cloud](https://docs.statsig.com/statsig-warehouse-native/native-vs-cloud), [WHN pipeline overview](https://docs.statsig.com/statsig-warehouse-native/analysis-tools/pipeline-overview), [decision guide](https://www.statsig.com/blog/deciding-cloud-hosted-versus-warehouse-native-experimentation-platforms)):

| Dimension | Statsig Cloud (managed) | Statsig Warehouse Native |
| :--- | :--- | :--- |
| Where data lives | Statsig's infrastructure | Your BigQuery / Snowflake / Redshift / Databricks |
| Where the Stats Engine runs | Statsig | Inside your warehouse, against your tables |
| Who owns metric definitions | SDK events autocreate metrics | You define metrics on top of warehouse tables |
| Setup effort | Drop in the SDK | Connect warehouse, model exposures, define metrics |
| Latency to results | Near real-time exposures | Bound by warehouse compute and refresh cadence |
| Egress / compliance | Data leaves your perimeter | Data stays in-warehouse |
| Best fit | Teams without a central warehouse, or teams that want speed-of-iteration over data control | Teams whose source-of-truth metrics already live in the warehouse, or who have egress / sovereignty constraints |

The WHN pipeline is materialized as a sequence of warehouse jobs: identify first exposures, annotate them against metric sources, build per-(metric, user, day) staging, and roll up to group-level summary statistics. It supports Full, Incremental, and Metric refreshes, and exposes job history and cost in the console ([WHN pipeline overview](https://docs.statsig.com/statsig-warehouse-native/analysis-tools/pipeline-overview)).

For the historical context on the engine: Statsig's own internal experiment pipeline migrated from Spark to BigQuery to escape pipeline error rates, storage limits, and Spark-cluster ops cost ([Google Cloud migration write-up](https://cloud.google.com/blog/products/data-analytics/how-statsig-migrated-to-bigquery-from-spark/)). That account covers Statsig's own hosted pipeline rather than the Warehouse Native product.

## Overrides: the testing escape hatch

Overrides skip rule evaluation entirely; the SDK returns the value you set ([Server Core overrides](https://docs.statsig.com/server-core/node-core)).

```ts title="overrides.ts"
statsig.overrideGate("new_ui", true)
statsig.overrideGate("new_ui", false, "user_123")
statsig.overrideExperimentByGroupName("pricing_v2", "treatment")
statsig.overrideDynamicConfig("homepage_copy", { title: "Hello" }, "user_123")
```

For tests that should never call out, disable networking (the Server Core counterpart of the legacy `localMode` option):

```ts title="local-mode-test.ts"
const statsig = new Statsig("secret-key", { disableNetwork: true })
await statsig.initialize()
```

## Failure modes

- **Statsig API outage, existing instances.** Server SDKs continue evaluating from the in-memory specs from the last successful poll; the SDK retries in the background and atomically swaps when a new payload arrives ([DataAdapter docs](https://docs.statsig.com/server/concepts/data_store)).
- **Statsig API outage, new instance cold start.** Without a `DataAdapter`, the SDK has no specs and `checkGate` returns the default-false. With a `DataAdapter` whose `get` returns the last cached spec, the new instance comes up fully evaluated. This is the only common scenario where a `DataAdapter` is non-optional.
- **Client browser offline.** `initializeSync` reads from `localStorage` and the SDK keeps serving the cached values. Reasons surface as `Cache:Recognized` so you can detect it; brand-new sessions with no cache return `NoValues` and fall to your code-defined defaults ([Client SDK docs](https://docs.statsig.com/client/javascript-sdk)).
- **Rule edits that re-bucket users.** Because evaluation is deterministic, the same user keeps the same bucket across rule changes that don't touch the salt. A genuinely new rule (or a salt change) re-rolls the population — desirable for a fresh experiment, dangerous if you didn't intend to.
- **Bootstrap drift.** If the payload was generated for a different user object, or from a different project or environment than the client's `client-xyz` key targets, `initializeSync` still serves the bootstrapped values and does not refetch in the background. A user mismatch is only visible in `details.reason` (for example `BootstrapPartialUserMatch`). Build both sides from the same user object, and match the keys to the same project and environment tier.
- **Sample ratio mismatch (SRM).** If the engine's chi-squared check flags an experiment whose realised allocation diverges from its planned split, treat it as a hard stop, not a curiosity ([SRM checks](https://docs.statsig.com/stats-engine/methodologies/srm-checks)). Common upstream causes are bot traffic landing in only one arm, asymmetric pre-bucketing filters, sticky session layers that cache one variant, and crash rates that prune one side. Variance reduction does not fix SRM — the assignment data is biased before any analysis runs.

## Operational guidance

A short list of opinionated defaults from running this in production:

- **Default to bootstrap for SSR apps.** It's the only initialization mode that gives you correct first-paint values without an extra round-trip. Filter the payload aggressively.
- **Run a single DataAdapter writer.** Don't let every webserver fight to update Redis. A cron job pulling the CDN every 30–60s is sufficient for most teams.
- **Log evaluation `details.reason` in your client telemetry.** It tells you cache vs network vs bootstrap and is the fastest path to debugging "why is this user seeing the wrong variant."
- **Match the SDK key to the bootstrap key.** A bootstrap payload generated against project A injected into a client running against project B fails silently — the client keeps serving those values without refetching, so results are wrong or unrecognized.
- **Don't memoize assignments yourself.** The deterministic hash is faster than a Redis lookup; the only reason to cache is the spec, not the assignment.
- **For warehouse-native, model exposures as a first-class table.** The pipeline assumes a clean exposure table with `(unitID, experiment, group, timestamp)` semantics; don't try to bolt experiment analysis onto a generic events table.

## Further reading

- [How Evaluation Works](https://docs.statsig.com/sdks/how-evaluation-works) — the canonical description of the SHA-256 + modulus algorithm and the determinism guarantees.
- [Node Server SDK (Server Core)](https://docs.statsig.com/server-core/node-core) — modern Node init, `getClientInitializeResponse`, override APIs, manual exposures.
- [JavaScript Client SDK (Web)](https://docs.statsig.com/client/javascript-sdk) — modern `@statsig/js-client` init, `details.reason`, `dataAdapter`.
- [Server Data Stores / Data Adapter](https://docs.statsig.com/server/concepts/data_store) — interface, cache key format, recommended single-writer topology.
- [CDN Edge Testing](https://docs.statsig.com/guides/cdn-edge-testing) — the `download_config_specs` URL form.
- [Using Global Config with Statsig (Vercel)](https://vercel.com/docs/global-config/global-config-integrations/statsig-global-config) — the canonical hosted `DataAdapter` example.
- [`statsig-io/node-js-server-sdk` Evaluator.ts](https://github.com/statsig-io/node-js-server-sdk/blob/main/src/Evaluator.ts) — open-source evaluation reference; the source of truth for byte-exact bucket reproduction.
- [Statsig Warehouse Native vs. Cloud](https://docs.statsig.com/statsig-warehouse-native/native-vs-cloud) — the deployment-model trade-off matrix.
- [WHN Pipeline Overview](https://docs.statsig.com/statsig-warehouse-native/analysis-tools/pipeline-overview) — what the warehouse-native pipeline actually computes.
- [How Statsig migrated to BigQuery from Spark](https://cloud.google.com/blog/products/data-analytics/how-statsig-migrated-to-bigquery-from-spark/) — migration write-up on the analysis backend.
- [Statistical methods overview](https://docs.statsig.com/experiments/statistical-methods/introduction) — the Stats Engine surface area: frequentist + Bayesian, CUPED, sequential testing, SRM checks, guardrail metrics.

[^cuped]: Alex Deng, Ya Xu, Ron Kohavi, Toby Walker. ["Improving the Sensitivity of Online Controlled Experiments by Utilizing Pre-Experiment Data"](https://www.exp-platform.com/Documents/2013-02-CUPED-ImprovingSensitivityOfControlledExperiments.pdf), WSDM 2013 (Microsoft). The foundational paper for CUPED, the variance-reduction technique Statsig and most modern experimentation platforms apply by default.
