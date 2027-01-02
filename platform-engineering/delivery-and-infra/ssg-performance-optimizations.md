---
title: "SSG Performance on AWS: Atomic Deploys, Edge Functions, and Pre-Compression"
description: "Production static site delivery on S3 + CloudFront — atomic versioned deploys, CloudFront Functions vs Lambda@Edge, Continuous Deployment for blue/green, Brotli pre-compression with edge content negotiation, and CLS budget mechanics."
date: 2024-01-21
lastVerified: 2027-01-02
tags: ["platform-engineering", devops, infrastructure, performance, "web-vitals", cicd]
---

# SSG Performance on AWS: Atomic Deploys, Edge Functions, and Pre-Compression

Static site generation (SSG) only looks like "compile, upload, done" until the second time you have to roll back at 02:00 with traffic on top of half-cached assets. This article is the production playbook for serving an SSG build through Amazon S3 and CloudFront: how to lay out atomic versioned deploys, when to choose CloudFront Functions over Lambda@Edge, how to pre-compress with Brotli without breaking content negotiation, how to use the native [CloudFront Continuous Deployment](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/continuous-deployment.html) feature for blue/green releases, and what an SSG site can actually do about Cumulative Layout Shift.

```mermaid
%% Diagram: SSG on CloudFront — overview
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph build["Build phase"]
        sources["Content sources\nMD, CMS, JSON"]
        templates["Templates\nReact, Astro, Liquid"]
        ssg["SSG engine\nNext, Astro, Hugo, 11ty"]
        compress["Pre-compress\nBrotli Q11 + Gzip -9"]
        sources --> ssg
        templates --> ssg
        ssg --> compress
    end

    subgraph aws["AWS edge plane"]
        s3["S3 versioned prefix\n/build_NNN/"]
        edgefn["CloudFront Function\nor Lambda@Edge"]
        cf["CloudFront distribution\nOrigin Shield, cache policy"]
        compress --> s3
        s3 --> cf
        edgefn -.viewer/origin event.-> cf
    end

    subgraph serve["Edge delivery"]
        pop["CloudFront POPs and\nregional edge caches"]
        users["Browsers worldwide"]
        cf --> pop
        pop --> users
    end
```

*Build phase, S3 versioned origin, CloudFront with optional edge function, and global edge delivery — the surface area covered in this article.*

## The three decisions that matter

Three architectural decisions compound to determine an SSG site's TTFB, blast radius, and cost:

1. **Where the work happens.** Build-time rendering moves database queries, template expansion, and asset minification out of the request path. Origin servers shrink to file delivery and the CDN does the rest.
2. **How releases are structured.** Versioned, immutable build prefixes in S3 make rollback a configuration change instead of a redeploy. Object-level S3 Versioning is the wrong tool for application rollback.
3. **Where logic lives at the edge.** [CloudFront Functions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html) at \$0.10 per 1M handle viewer-side rewrites; [Lambda@Edge](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-at-the-edge.html) at \$0.60 per 1M handles anything that needs general network access or the request body. Picking the wrong one wastes money or boxes you out of capabilities you'll need.

| Decision                        | Optimizes for                                  | You give up                                                                                |
| ------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Pre-compress at build (Brotli Q11) | Roughly 15–20% smaller bytes than Gzip -9 for text assets[^brotli] | Build CPU (seconds per file at Q11) and content-negotiation complexity                     |
| Lambda@Edge over CloudFront Functions | General network access, request-body access, longer compute (up to 30 s) | 6× per-invocation cost and a `us-east-1`-only deployment surface[^lambda-edge-restrict]   |
| Versioned-prefix atomic deploys | Instant rollback, no partial state             | Storage for retained versions and a tiny CloudFront config-change loop                     |
| CloudFront Continuous Deployment | Native blue/green and canary, observable in CloudWatch | Single-distribution constraint and limited traffic-split granularity[^cd]                  |
| Origin Shield                   | Higher cache hit ratio, request collapsing     | Per-request surcharge and a second hop on cache misses                                     |

[Core Web Vitals](https://web.dev/articles/defining-core-web-vitals-thresholds) "good" thresholds at the 75th percentile, as of 2026: **LCP ≤ 2.5 s**, **CLS ≤ 0.1**, **INP ≤ 200 ms** (INP replaced FID on 2024-03-12[^inp]). These are the floor an SSG architecture should aim past, not the ceiling.

## SSG vs SSR vs ISR vs CSR

Few products need one rendering mode everywhere: modern frameworks (Next.js 16, Astro 7, SvelteKit) let you mix per route. Pick the mode by data freshness and personalization cost, not by ideology.

| Property                        | SSG                                | SSR                            | ISR (revalidate)                                | CSR                                              |
| ------------------------------- | ---------------------------------- | ------------------------------ | ----------------------------------------------- | ------------------------------------------------ |
| Where HTML is built             | CI build                           | Per request on origin          | First request after `revalidate` window         | Browser, after JS executes                       |
| TTFB at edge cache hit          | Tens of ms                         | n/a (always origin round-trip) | Same as SSG between revalidations               | Fast HTML, slow meaningful content               |
| Personalization                 | None at HTML layer                 | Full                           | Limited (per-page, not per-user)                | Full (after hydration)                           |
| SEO                             | Strong — full HTML                 | Strong — full HTML             | Strong — usually fresh enough                   | Weak unless paired with prerender or SSR shell   |
| Cost shape                      | Bandwidth-only                     | Bandwidth + per-request compute | Bandwidth + occasional regeneration             | Bandwidth + API backend                          |
| Failure surface during traffic  | CDN only                           | Origin + framework runtime     | Origin during regeneration windows              | API backend                                      |

In Next.js, per-route ISR is the `revalidate` route segment config[^next-isr].

Under the Cache Components model in Next.js 16 it is expressed with `cacheLife({ revalidate, expire, stale })` instead[^next-cache].

Astro mixes static HTML with hydrated islands[^astro].

Since Astro 5, Server Islands also let a static marketing page stream in a personalized header without rendering the whole page on demand[^server-islands].

Everything from here on assumes pure SSG output served from S3 + CloudFront with optional edge functions. Hybrid frameworks plug in cleanly because the deployment substrate is the same.

## Atomic, versioned deployments

> [!IMPORTANT]
> S3 Object Versioning tracks per-object history. It is not deployment versioning. Restoring a deploy that touched 500 files via S3 Versioning means 500 individual `CopyObject` calls — operationally infeasible during an incident.

The pattern that actually works in production: every CI build uploads to a unique prefix in the bucket, and CloudFront points at that prefix.

```text
s3://my-site/
├── build_001/
│   ├── index.html
│   └── assets/...
├── build_002/
│   ├── index.html
│   └── assets/...
└── build_003/
    ├── index.html
    └── assets/...
```

You can index by semver, by release tag, or by the short Git SHA — the only requirement is uniqueness and immutability. Once `build_002/` is closed, you never overwrite an object inside it. Rollback is a change to which prefix CloudFront resolves.

There are two ways to wire CloudFront to a prefix:

1. **Origin path.** Set the distribution's origin path to `/build_002`. Update via `UpdateDistribution`. This is the simplest pattern and works on a single distribution.
2. **Custom origin header + edge function.** Send a header like `x-build-version: build_002` from the origin configuration; an edge function rewrites the request URI to `/${header}/${path}`. This indirection separates routing from the origin definition: the function can override the header value for A/B testing and gradual rollouts, although changing the default version is still a distribution config update.

The second pattern is more flexible but adds a function and the failure modes that come with it. For most SSG sites the origin path is enough; reach for the header indirection when you actually need cookie- or weight-based routing.

```mermaid
%% Diagram: Atomic deployment and rollback via versioned S3 prefix
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant CI as CI/CD
    participant S3 as S3
    participant CF as CloudFront
    participant U as User

    Note over CI,CF: Forward deploy
    CI->>S3: PutObject build_002/*
    CI->>CF: Update origin path → /build_002
    CF-->>CI: ETag (InProgress)
    CI->>CF: Invalidate /*
    CF-->>CI: InProgress
    Note over CF: Propagates to every POP

    Note over CI,CF: Rollback — no rebuild
    CI->>CF: Update origin path → /build_001
    CI->>CF: Invalidate /*
    CF-->>CI: InProgress
    U->>CF: GET /
    CF-->>U: build_001 (edge cache)
```

*Forward deploy and rollback: both are CloudFront UpdateDistribution + CreateInvalidation; no rebuild on rollback.*

### Cache invalidation cost mechanics

CloudFront prices invalidation by **paths submitted per month**, not by objects matched. The first 1,000 paths per month are free; beyond that each path is \$0.005, and a wildcard like `/*` counts as one path regardless of how many objects it expands to[^invalidation]. A team deploying three times a day with a single `/*` invalidation per release submits 90 paths/month — comfortably inside the free tier.

The trap is doing fine-grained invalidations because "wildcard feels too broad". At the same three deploys a day, submitting 500 explicit paths per deploy is about 45,000 paths a month and exceeds the free tier on the first day.

> [!WARNING]
> Invalidations are eventually consistent across [CloudFront's POPs](https://aws.amazon.com/cloudfront/features/) and take time to reach all of them. Plan your release window for that gap, and do not declare success until the invalidation reports `Completed`.

### Lifecycle and storage cost

Retain the last *N* versions you might roll back to (5–10 is normal), then expire the rest with an S3 lifecycle rule. A two-week trailing window covers nearly all "we need to revert that release" cases. For compliance-driven retention, ship the long tail to Glacier — never leave it in `STANDARD`. Lifecycle expiry is age-based, so a blanket rule will also delete the live prefix if nothing ships within the window: scope the rule with an object tag applied only to superseded builds, or delete old prefixes from the deploy pipeline.

## Edge logic: CloudFront Functions vs Lambda@Edge

The two AWS edge compute primitives look interchangeable on a slide. They are not — one runs on every POP for sub-millisecond rewrites, the other ferries arbitrary Node/Python code to a smaller pool of regional caches[^edge-functions].

| Capability             | CloudFront Functions               | Lambda@Edge                                    |
| ---------------------- | ---------------------------------- | ---------------------------------------------- |
| Execution location     | Every CloudFront POP (750+ globally) | 15 regional edge caches[^cf-features]        |
| Trigger points         | Viewer request and viewer response | All four (viewer + origin, request + response) |
| Max execution time     | < 1 ms                             | 30 s (viewer and origin)                       |
| Per-request peak scale | Millions/sec                       | Thousands/sec/region                           |
| Memory                 | 2 MB                               | 128 MB viewer / 128 MB – 10,240 MB origin[^lambda-edge-quotas] |
| Code package           | 10 KB                              | 50 MB compressed (viewer and origin)[^lambda-edge-quotas] |
| Languages              | JavaScript (`cloudfront-js-2.0`: ES 5.1 + selected ES6–ES12; `1.0`: ES 5.1)[^cff-runtime] | Node.js, Python                                |
| Network access         | One call per invocation, to an origin on the same distribution (Nov 2026)[^cff-network] | Yes, any destination |
| Body access            | No request body                    | Request body; can replace, but not read, the origin response body |
| Pricing                | \$0.10 / 1M invocations             | \$0.60 / 1M + \$0.00005001 / GB-second           |
| Free tier              | 2M invocations/month               | None                                           |

A 6× cost gap may be invisible at 10M req/month (\$1 vs \$6 plus duration) but it shows up at 10B. More importantly, the capability split is asymmetric: anything that needs more than one network call, a destination that is not an origin on the distribution (a DynamoDB read through the SDK), or the request body forces Lambda@Edge. Neither option can read the response body returned by the origin.

```mermaid
%% Diagram: CloudFront Functions vs Lambda@Edge decision tree
%% Type: flowchart
%%{init: {'htmlLabels': false, 'flowchart': {'htmlLabels': false}}}%%
flowchart TB
    entry(["Edge logic"])
    q1{"General network\naccess?"}
    q2{"Body access?"}
    q3{"> 1 ms or\nnon-JS?"}
    cff["CloudFront Functions\n0.10 USD/1M\nsub-ms, JS, every POP"]
    le["Lambda@Edge\n0.60 USD/1M + GB-s\nNode or Python\nregional edge caches"]

    entry --> q1
    q1 -- yes --> le
    q1 -- no --> q2
    q2 -- yes --> le
    q2 -- no --> q3
    q3 -- yes --> le
    q3 -- no --> cff
```

*If the logic needs general network access, body access, or non-JS runtimes, you need Lambda@Edge. Otherwise CloudFront Functions wins on cost, latency, and footprint.*

### Operational footguns

> [!CAUTION]
> Lambda@Edge functions deploy only to `us-east-1` and replicate from there to the regional caches. CloudFront associations must reference a numbered version, not `$LATEST` or a Lambda alias[^lambda-edge-restrict]. Plan IaC and access control around that fact: the function must be created in US East (N. Virginia), whatever Region the rest of your stack lives in.

Other watchouts:

- **CloudWatch logs land in the executing region**, not in `us-east-1`. Centralize log aggregation up front or you'll hunt for logs Region by Region during incident triage.
- **Cold starts are real** for Lambda@Edge but bounded — replicas warm quickly under steady traffic. Build the cold-start latency into your p99 budget, not just p50.
- **CloudFront Functions runs a restricted JavaScript runtime.** `cloudfront-js-2.0` adds `let`, `const`, arrow functions, template literals, `async`/`await` (inside `async` functions), `Object.assign`, `globalThis`, `atob`/`btoa`, and the `Buffer` module on top of ES 5.1; `cloudfront-js-1.0` is ES 5.1 plus a small ES6–ES9 sliver (including template literals and arrow functions) and lacks `let`/`const`, `async`/`await`, `atob`/`btoa`, and `Buffer`. Pin the runtime in your function metadata and lint against the documented feature list — there is no file system and no `setTimeout`/`setInterval` in either version, and network access is limited to the 2.0 `cf.fetch()`/`cf.beacon()` helpers[^cff-runtime][^cff-network].

### Build-version routing example

CloudFront allows only one function per event type on a cache behaviour. The viewer-request examples in this article (encoding negotiation, canary bucketing, redirects) are shown separately, but in one behaviour they have to be merged into a single function.

```javascript title="build-version-router.js" collapse={1-5}
// Lambda@Edge — origin-request trigger.
// Reads the x-build-version header injected by CloudFront's origin
// configuration and rewrites the URI into the corresponding S3 prefix.

exports.handler = (event, _context, callback) => {
  const request = event.Records[0].cf.request
  // Custom origin headers are exposed on the origin object, not on request.headers.
  const headers = request.origin.s3.customHeaders
  const version = headers["x-build-version"]?.[0]?.value || "build_004"

  const path = request.uri.endsWith("/") ? `${request.uri}index.html` : request.uri
  request.uri = `/${version}${path}`
  callback(null, request)
}
```

Pair this with a deploy script that updates the custom origin header on the distribution config:

```bash title="set-build-version.sh" collapse={1-6}
#!/usr/bin/env bash
# Usage: ./set-build-version.sh build_003 E1234567890ABCD
set -euo pipefail
version="$1"
distribution_id="$2"

etag=$(aws cloudfront get-distribution-config --id "$distribution_id" --query 'ETag' --output text)
aws cloudfront update-distribution \
  --id "$distribution_id" \
  --distribution-config "file://dist-config-${version}.json" \
  --if-match "$etag"
aws cloudfront wait distribution-deployed --id "$distribution_id"
aws cloudfront create-invalidation --distribution-id "$distribution_id" --paths "/*"
```

The same shape underpins blue/green and canary patterns later — a single header drives the routing.

### Origin Shield: when the second hop pays for itself

[Origin Shield](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/origin-shield.html) inserts a centralized regional cache between the regional edge caches and your origin. When ten POPs miss the same uncached object simultaneously, Origin Shield collapses them into a single origin fetch, then fans the response back out.

Enable when:

- Your traffic is global enough that simultaneous-miss thundering herds reach S3.
- Your origin sees enough request volume that S3 GET costs are noticeable.
- Cache hit ratio is < 90% and you've already exhausted cache-policy and TTL tuning.

Skip when traffic is regional or origin cost is dominated by data transfer (Origin Shield doesn't change egress).

## Pre-compression: serving Brotli without breaking caches

CloudFront will compress on the fly. The catch list is long enough that pre-compressing at build time is the durable answer for any non-trivial SSG site.

### CloudFront automatic compression — the catch list

[CloudFront's edge compression](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/ServingCompressedFiles.html) is governed by enough rules that it silently fails for plenty of real assets:

- **Object size:** only **1 KB to 10 MB** is compressed. Outside that range CloudFront serves identity, full stop.
- **Origin headers:** if your origin already sets `Content-Encoding`, CloudFront assumes the object is pre-compressed and never re-compresses.
- **HTTPS-only Brotli:** browsers send `Accept-Encoding: br` only over HTTPS. Plain HTTP gets gzip at best[^brotli-https].
- **HTTP/1.0:** CloudFront strips `Accept-Encoding` for HTTP/1.0 viewer requests, disabling compression entirely.
- **Status codes:** only `200`, `403`, and `404` responses are eligible.
- **Cache key:** you must use a cache policy with `EnableAcceptEncodingGzip` and `EnableAcceptEncodingBrotli` set to `true`; legacy cache settings cannot select Brotli.
- **TTL > 0:** disabled cache means no compression.
- **Best effort under load:** CloudFront documents that it may skip compression when stressed.
- **No retroactive compression:** objects already in the cache are not compressed when you flip the toggle. You must invalidate them.

Brotli vs Gzip in real numbers: in Cloudflare's published example, Brotli 11 produced a file **19% smaller** than Gzip -9[^brotli]. Expect roughly 15–20% on JS, HTML, and CSS, varying with content, with comparable decompression speed[^brotli-cf]. About 97% of browsers accept `br`[^brotli-caniuse], and the long tail still falls back to gzip.

Do not expect a multiple: text-heavy bundles shrink several-fold under either codec, and moving from Gzip -9 to Brotli Q11 adds the last 15–20%. On a page with 500 KB of gzipped text that is about 75–100 KB less on the wire per cold load.

### Build-time pipeline

Compress in CI to the maximum quality your build budget allows. Q11 on a 1.6 MB JS bundle is on the order of 1–2 seconds; that's a one-time cost amortized across every viewer.

```bash title="compress-assets.sh"
# Run after the bundler emits final assets; produces sibling .br and .gz files.
find dist -type f \( -name "*.js" -o -name "*.css" -o -name "*.html" -o -name "*.svg" -o -name "*.json" \) -print0 |
  while IFS= read -r -d '' f; do
    brotli -q 11 -k -o "${f}.br" "$f"
    gzip   -9  -k          "$f"
  done
```

Upload each variant with the right `Content-Encoding` so CloudFront does not re-encode:

```bash title="upload-assets.sh"
aws s3 cp dist/main.js     s3://bucket/build_007/main.js     --content-type application/javascript
aws s3 cp dist/main.js.br  s3://bucket/build_007/main.js.br  --content-type application/javascript --content-encoding br
aws s3 cp dist/main.js.gz  s3://bucket/build_007/main.js.gz  --content-type application/javascript --content-encoding gzip
```

> [!NOTE]
> A naïve `aws s3 sync` does not set `Content-Encoding`, and it guesses `Content-Type` from the filename — the browser then receives compressed bytes it does not know to decode. Always set `Content-Type` to the underlying media type and `Content-Encoding` to the wire format explicitly.

### Edge content negotiation

A small CloudFront Function on the viewer-request trigger picks the variant. CloudFront Functions handles this in microseconds at every POP for \$0.10/1M; Lambda@Edge would also work but is overkill.

```javascript title="negotiate-encoding.js"
// CloudFront Function — viewer-request trigger.
// Picks the best precomputed variant available based on the viewer's
// Accept-Encoding. The rewritten URI is part of the cache key, so each
// variant is cached separately.
function handler(event) {
  var req = event.request
  var ae = (req.headers["accept-encoding"] && req.headers["accept-encoding"].value) || ""
  // Without this, "/" would never match below and HTML would go out uncompressed.
  if (req.uri.endsWith("/")) req.uri += "index.html"
  if (!/\.(?:js|css|html|svg|json)$/.test(req.uri)) return req

  if (ae.indexOf("br") !== -1) {
    req.uri = req.uri + ".br"
  } else if (ae.indexOf("gzip") !== -1) {
    req.uri = req.uri + ".gz"
  }
  return req
}
```

CloudFront cache-policy configuration that pairs with this:

- Leave `Accept-Encoding` out of the cache key: the function rewrites the URI before the cache lookup, so the `.br`, `.gz`, and identity variants already get separate entries. Keying on the raw header only fragments the cache.
- Disable "Compress Objects Automatically" (you've taken over).
- Don't forward `Accept-Encoding` to S3; the object key already selects the variant.
- Add `Vary: Accept-Encoding` with a response headers policy, so downstream caches don't hand a Brotli body to a client that can't decode it.

```mermaid
%% Diagram: Pre-compression build → S3 → edge negotiation flow
%% Type: flowchart
%%{init: {'htmlLabels': false, 'flowchart': {'htmlLabels': false}}}%%
flowchart TB
    raw["Bundled asset\nmain.js"]
    br["Brotli Q11\nmain.js.br"]
    gz["Gzip -9\nmain.js.gz"]
    s3["S3 keys with\nContent-Encoding metadata"]
    viewer["Viewer request\nAccept-Encoding: br, gzip"]
    fn{"Edge function picks\nbr > gzip > identity"}
    cache["Edge cache\nkeyed on rewritten URI"]
    client["Browser\ndecompresses transparently"]

    raw --> br
    raw --> gz
    raw --> s3
    br --> s3
    gz --> s3
    viewer --> fn
    fn --> cache
    cache -->|miss| s3
    s3 --> cache
    cache --> client
```

*Build, store, and serve loop: variants live as separate S3 keys with explicit Content-Encoding; the edge function only rewrites the URI.*

## CloudFront Continuous Deployment for blue/green

For most blue/green rollouts on CloudFront, the right answer is no longer custom Lambda@Edge cookie routing. AWS shipped [CloudFront Continuous Deployment](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/continuous-deployment.html) in late 2022: a managed staging distribution paired with the primary distribution via a continuous deployment policy, with weight-based routing (up to 15% of traffic, with optional session stickiness) or header-based routing[^cd]. That removes a piece of custom code that was famously easy to break.

Use it when:

- You want to test a CloudFront configuration change (cache policy, origin, function association) on a slice of real traffic before promoting.
- You want session-sticky canaries so the same viewer keeps hitting the same distribution.
- You want native CloudWatch metrics on both distributions during the canary.

Don't use it for:

- Permanent multi-distribution traffic split (it's designed for promotion, not steady-state routing).
- Geographic or per-user routing — those still belong in edge functions or in DNS-level routing (Route 53 weighted records, Global Accelerator).
- Distributions with HTTP/3 enabled, which continuous deployment does not support. Functions that make `cf.fetch()` calls are not supported either.

CloudFront can also send all traffic to the primary during service-wide peak hours[^cd-quotas].

```mermaid
%% Diagram: CloudFront Continuous Deployment — staging distribution + traffic split
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    viewer(["Viewer request"])
    prim["Primary distribution\nproduction config"]
    policy{"Continuous deployment\npolicy"}
    stg["Staging distribution\ncandidate config"]
    s3prod["S3 origin\n/build_001/"]
    s3new["S3 origin\n/build_002/"]
    metrics["Monitor\n4xx, 5xx, latency, CWV"]
    promote["Promote staging\nto primary"]
    rollback["Discard staging\nkeep primary"]

    viewer --> policy
    policy -- "all other requests" --> prim
    policy -- "weight 5% (max 15%)\nor aws-cf-cd- header" --> stg
    prim --> s3prod
    stg --> s3new
    prim --> metrics
    stg --> metrics
    metrics -- healthy --> promote
    metrics -- regression --> rollback
```

*Primary distribution serves the bulk of traffic; staging distribution receives a weighted slice (optionally session-sticky) or header-selected requests. Promote on healthy metrics, discard on regression.*

### Lambda@Edge cookie routing — when you actually need it

The Lambda@Edge pattern is still the right call when:

- You need cookie- or header-driven routing **across more than two backends** (Continuous Deployment is two distributions only).
- You need cohort logic (geo, IP hash, account ID) that isn't expressible as a weight or sticky header.
- You're running a multi-tenant CDN where the routing logic is data-driven from a database.

Simple cookie- or header-based origin switching can also run in CloudFront Functions through [`cf.updateRequestOrigin()`](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/helper-functions-origin-modification.html). Whichever you use, whatever drives the routing must be part of the cache key, or the first cached response is served to both cohorts.

```javascript title="cookie-routing.js" collapse={1-4}
// Lambda@Edge — origin-request trigger.
// Routes between blue and green S3 origins based on a routing cookie.
const blue  = "site-blue.s3.amazonaws.com"
const green = "site-green.s3.amazonaws.com"

exports.handler = async (event) => {
  const request = event.Records[0].cf.request
  const cookies = request.headers.cookie || []
  const wantsGreen = cookies.some(c => c.value.includes("routing=green"))
  const target = wantsGreen ? green : blue

  request.origin.s3.domainName = target
  request.headers.host = [{ key: "Host", value: target }]
  return request
}
```

The cookie is set elsewhere — typically a CloudFront Function on the viewer-response of a "join the green canary" page, or a logged-in user setting via your application.

### Canary by IP hash

For percentage-based canaries with session stickiness, hash a stable identifier (the viewer IP, an account ID from a JWT) modulo 100 and route based on the bucket. Origin-request triggers run only on cache misses, so assign the cohort at viewer request and add the resulting `x-canary` header to the cache key:

```javascript title="canary-bucket.js"
// CloudFront Function — viewer-request trigger.
// Hashes the viewer IP (IPv4 or IPv6) into a cohort header.
var CANARY_PCT = 10

function handler(event) {
  var req = event.request
  var ip = event.viewer.ip
  var hash = 0
  for (var i = 0; i < ip.length; i++) hash = (hash * 31 + ip.charCodeAt(i)) % 100003
  req.headers["x-canary"] = { value: hash % 100 < CANARY_PCT ? "1" : "0" }
  return req
}
```

```javascript title="canary-router.js" collapse={1-4}
// Lambda@Edge — origin-request trigger.
// Routes the cohort chosen by canary-bucket.js; the same IP keeps landing
// on the same origin within the deployment window.
const PROD   = "prod-bucket.s3.amazonaws.com"
const CANARY = "canary-bucket.s3.amazonaws.com"

exports.handler = async (event) => {
  const request = event.Records[0].cf.request
  const isCanary = request.headers["x-canary"]?.[0]?.value === "1"
  const target = isCanary ? CANARY : PROD
  request.origin.s3.domainName = target
  request.headers.host = [{ key: "Host", value: target }]
  return request
}
```

Tie automatic rollback to a CloudWatch alarm on canary error rate or LCP regression — the human in the loop should be the exception, not the path.

## CLS budget on a static site

Raw delivery speed is a prerequisite, not the goal. Visual stability is what users perceive. CLS aggregates unexpected shifts during the page lifecycle; a fast page that pops and reflows is worse than a slightly slower page that doesn't.

### What actually shifts on a static page

Most CLS regressions on SSG sites trace to four sources:

1. **Images without intrinsic dimensions.** The browser reserves zero space until decode; everything below moves when the image arrives.
2. **Late-injected embeds.** Ads, social cards, YouTube iframes, cookie banners arrive after the first paint and push content down.
3. **Web font swap.** The fallback metric and the loaded font have different x-heights and advance widths, causing line-break reflows.
4. **Client hydration that mounts components only on the client.** Anything rendered with `client:only` (Astro) or `dynamic(... { ssr: false })` (Next) starts as a hole.

For attribution at runtime, the [Layout Instability API](https://wicg.github.io/layout-instability/) exposes `LayoutShift.sources` — an array of up to **five** `LayoutShiftAttribution` objects sorted by impact area; if more than five elements participated in a shift, the largest five are kept[^layout-shift-sources]. `sources[0]` is your worst offender.

### Mitigations

```html title="image with reserved space.html"
<img
  src="/assets/hero-1280.jpg"
  width="1280"
  height="720"
  alt="A close-up of a sleeping cat."
  style="width: 100%; height: auto;"
/>
```

The intrinsic `width` and `height` give the browser an aspect ratio it can reserve before the bytes land. `style="width: 100%; height: auto"` keeps it responsive without surrendering the reservation.

For variable-size embeds, reserve the most-common dimension with `min-height`:

```html title="ad slot reservation.html"
<div style="min-height: 250px;">
  <!-- Display ad mounts here after script loads -->
</div>
```

Fonts: preload the critical face and declare a fallback face whose metrics are adjusted to match it (`size-adjust`, `ascent-override`, `descent-override`, `line-gap-override` in `@font-face`). The override values below are illustrative; compute them for your own font pair:

```html title="critical font preload.html"
<link rel="preload" href="/fonts/inter-var.woff2" as="font" type="font/woff2" crossorigin>
<style>
  @font-face {
    font-family: "Inter";
    src: url("/fonts/inter-var.woff2") format("woff2");
    font-display: swap;
  }
  /* Overrides go on the fallback face so it occupies the same space as Inter. */
  @font-face {
    font-family: "Inter Fallback";
    src: local("Arial");
    size-adjust: 107%;
    ascent-override: 90%;
    descent-override: 22%;
    line-gap-override: 0%;
  }
  body {
    font-family: "Inter", "Inter Fallback", sans-serif;
  }
</style>
```

`font-display: swap` keeps text visible during font load (better LCP) at the cost of a swap-time shift; `optional` removes the shift but accepts that some viewers never see your font on the first visit. Pick based on the metric mismatch and how visible the typography is.

### Dual-build for divergent mobile/desktop layouts

Responsive CSS handles simple layout differences without extra builds, and rendering both mobile and desktop variants in the DOM while hiding one with CSS works when only a few components diverge. Once many components differ structurally, however, hiding the unused tree inflates DOM size, HTML payload, and initial hydration time.

When mobile and desktop layouts produce different above-the-fold heights or DOM structures, a single SSG build forces one of them to pay that hydration cost or shift on mount. Two builds — separate routes for `/mobile/*` and `/desktop/*` — let each viewer get the right pre-rendered HTML.

The routing belongs in an edge function and the cache key needs to include the device dimension:

```javascript title="device-router.js"
// Lambda@Edge — origin-request trigger.
// Routes /mobile/* or /desktop/* based on CloudFront's device header.
exports.handler = async (event) => {
  const req = event.Records[0].cf.request
  const isMobile = req.headers["cloudfront-is-mobile-viewer"]?.[0]?.value === "true"
  const prefix = isMobile ? "/mobile" : "/desktop"
  const path = req.uri.endsWith("/") ? `${req.uri}index.html` : req.uri
  req.uri = `${prefix}${path}`
  return req
}
```

The corresponding cache policy must include `CloudFront-Is-Mobile-Viewer` (and any other dimensions you route on) in the cache key, otherwise mobile and desktop variants collide. CloudFront's `CloudFront-Is-*-Viewer` headers normalize User-Agent into a small set of booleans precisely so device-aware caching doesn't shred your hit ratio[^header-caching].

> [!TIP]
> Skip the dual-build cost (2× CI time, 2× S3 storage) until you have measured CLS difference between mobile and desktop layouts in real RUM data. The mitigation here is more expensive than most teams realize.

## URL redirects at the edge

Three options, each with a sharp constraint:

| Option                    | Where it executes               | When to reach for it                                                |
| ------------------------- | ------------------------------- | ------------------------------------------------------------------- |
| Meta refresh              | Browser, after HTML download    | Almost never — full HTML download before redirect, weak SEO signal  |
| S3 routing rules          | Origin (S3 website endpoint)    | Tiny static sites that already use the public website endpoint      |
| CloudFront Function / Lambda@Edge | CloudFront edge                 | Default for anything serious — works with private S3 + OAC          |

S3's `RoutingRules` come with two structural limits that disqualify them for production SSG sites: **50 rules per bucket**[^s3-rules], and they only work with the public S3 website endpoint — the moment you adopt [Origin Access Control (OAC)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html) to lock the bucket down, you lose both routing rules and automatic `index.html` resolution[^oac-website].

For a small, static map of `/old → /new` redirects, a CloudFront Function is plenty:

```javascript title="redirect-map.js"
// CloudFront Function — viewer-request trigger.
// Issues a 301 from a static lookup table; falls through to the cache otherwise.
var REDIRECTS = {
  "/old-product": { to: "/new-product", code: 301 },
  "/promo":       { to: "/current-sale", code: 302 },
  "/legacy-docs": { to: "https://docs.example.com", code: 301 },
}

function handler(event) {
  var req = event.request
  var rule = REDIRECTS[req.uri]
  if (!rule) return req
  return {
    statusCode: rule.code,
    statusDescription: rule.code === 301 ? "Moved Permanently" : "Found",
    headers: {
      "location":      { value: rule.to },
      "cache-control": { value: "max-age=3600" },
    },
  }
}
```

When the map outgrows the 10 KB function limit, move it into [CloudFront KeyValueStore](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/kvs-with-functions.html) (up to 5 MB). Move to Lambda@Edge only when the lookup needs an external store such as DynamoDB; geo- and token-based redirects can also stay in CloudFront Functions.

### Non-edge fallback options

When CloudFront edge functions are unavailable or you are serving static output from another host:

- **Static `index.html` meta-refresh stub:** Generate an HTML page at the source path with `http-equiv="refresh"`, `noindex` to keep crawlers from indexing the stub, a `canonical` link to the destination, and a fallback anchor:

```html title="redirect-stub.html"
<!doctype html>
<html>
  <head>
    <title>Redirecting to https://path/to/redirect</title>
    <meta http-equiv="refresh" content="0;url=https://path/to/redirect" />
    <meta name="robots" content="noindex" />
    <link rel="canonical" href="https://path/to/redirect" />
  </head>
  <body>
    <a href="https://path/to/redirect">Redirect to https://path/to/redirect</a>
  </body>
</html>
```

- **Host `_redirects` file:** Providers such as Cloudflare Pages and Netlify support space-separated `from to` rules in a `_redirects` file at the publish root:

```txt title="_redirects"
/gh https://github.com/sujeet-pro
/in https://www.linkedin.com/in/sujeetkrjaiswal/
/x  https://twitter.com/sujeetpro
```

- **Nginx `rewrite` rules:** When self-hosting static files behind Nginx, handle redirects before static file lookup:

```nginx title="redirects.conf"
server {
  # Temporary (302) redirect
  rewrite ^/oldpage1$ https://www.example.com/newpage1 redirect;

  # Permanent (301) redirect
  rewrite ^/oldpage2$ https://www.example.com/newpage2 permanent;
}
```

## Operational defaults

Decisions worth making once and revisiting only on signal:

- **Versioned S3 prefix per build, lifecycle out at 14 days, retain last 5–10 explicitly.** Don't run application rollback through S3 Object Versioning.
- **Single CloudFront distribution** for the main site. Use Continuous Deployment for canaries; reach for a second distribution only when the routing genuinely doesn't fit a single config.
- **Pre-compress at build (Brotli Q11 + Gzip -9), serve via edge content negotiation.** CloudFront's automatic compression has too many silent skips for assets that matter.
- **Let the rewritten URI separate encoding variants; forward only what you actually use in the Origin Request Policy.** Every extra cache-key dimension is a hit-ratio loss.
- **Lambda@Edge functions are created in `us-east-1` but log in whichever Region executes them; centralize CloudWatch logs early.** Do not discover this during an incident.
- **Reserve dimensions for everything that loads asynchronously.** Images get `width`/`height`; ad slots get `min-height`; fonts get `size-adjust` overrides.
- **Wire automatic rollback to CloudWatch alarms on Lambda@Edge errors, CloudFront 5xx rate, and synthetic CWV regressions.** Manual rollback is the failure mode, not the goal.

[^brotli]: [Cloudflare — All the way up to 11: Serve Brotli from origin](https://blog.cloudflare.com/this-is-brotli-from-origin/) and [Paul Calvano — Choosing between gzip, Brotli and zStandard](https://paulcalvano.com/2024-03-19-choosing-between-gzip-brotli-and-zstandard-compression/). Cloudflare's example shows max-level Brotli output 19% smaller than max-level Gzip; actual savings vary by file.
[^lambda-edge-restrict]: [AWS docs — Restrictions on Lambda@Edge](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-at-edge-function-restrictions.html). Functions deploy to `us-east-1` and replicate; CloudFront associations must reference a numbered version.
[^cd]: [AWS docs — Use CloudFront continuous deployment to safely test CDN configuration changes](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/continuous-deployment.html) and [AWS Networking & Content Delivery Blog — Achieving zero-downtime deployments with Amazon CloudFront using blue/green continuous deployments](https://aws.amazon.com/blogs/networking-and-content-delivery/achieving-zero-downtime-deployments-with-amazon-cloudfront-using-blue-green-continuous-deployments/).
[^inp]: [web.dev — Interaction to Next Paint becomes a Core Web Vital on March 12](https://web.dev/blog/inp-cwv-march-12).
[^next-isr]: [Next.js docs — Incremental Static Regeneration](https://nextjs.org/docs/app/guides/incremental-static-regeneration).
[^next-cache]: [Next.js docs — `cacheLife`](https://nextjs.org/docs/app/api-reference/functions/cacheLife).
[^astro]: [Astro docs — Islands architecture](https://docs.astro.build/en/concepts/islands/).
[^server-islands]: [Astro 5 release notes](https://astro.build/blog/astro-5/).
[^invalidation]: [AWS docs — Pay for file invalidation](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/PayingForInvalidation.html). First 1,000 paths/month free, \$0.005 per path beyond, wildcards count as one path.
[^edge-functions]: [AWS docs — Differences between CloudFront Functions and Lambda@Edge](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html). Capability matrix and pricing.
[^cf-features]: [AWS — Amazon CloudFront features](https://aws.amazon.com/cloudfront/features/). The global footprint of POPs and regional edge caches.
[^brotli-https]: [AWS docs — Serve compressed files](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/ServingCompressedFiles.html). Browsers send `Accept-Encoding: br` only over HTTPS; HTTP/1.0 disables compression entirely; only 200/403/404 responses are eligible.
[^brotli-cf]: [Cloudflare — Results of experimenting with Brotli for dynamic web content](https://blog.cloudflare.com/results-experimenting-brotli/) (2015): max-level Brotli output averaged about 1.19× smaller than max-level zlib (1.38× for files under 1 KB).
[^brotli-caniuse]: [Can I use — Brotli Accept-Encoding/Content-Encoding](https://caniuse.com/brotli) reports ≈97% global support as of November 2026.
[^layout-shift-sources]: [web.dev — Debug layout shifts](https://web.dev/articles/debug-layout-shifts) explicitly documents the five-element cap and the ranking by impact area; the underlying interface is described in [MDN — `LayoutShiftAttribution`](https://developer.mozilla.org/en-US/docs/Web/API/LayoutShiftAttribution).
[^s3-rules]: [AWS docs — Configuring a webpage redirect](https://docs.aws.amazon.com/AmazonS3/latest/userguide/how-to-page-redirect.html). 50 routing rules per bucket; beyond that you need per-object `x-amz-website-redirect-location` metadata.
[^oac-website]: [Stack Overflow — Missing functionality of AWS OAC when hosting a static website from S3](https://stackoverflow.com/questions/76068611/missing-functionality-of-aws-oac-when-hosting-a-static-web-site-from-s3) cross-references the AWS docs on OAC and confirms loss of S3 website features (default index resolution, routing rules) when switching from the website endpoint to the REST endpoint with OAC.
[^header-caching]: [AWS docs — Cache content based on request headers](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/header-caching.html). Use `CloudFront-Is-*-Viewer` headers in the cache policy; never the raw `User-Agent` (it shreds the hit ratio).
[^cff-runtime]: [AWS docs — JavaScript runtime 2.0 features for CloudFront Functions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-20.html) and [JavaScript runtime 1.0 features](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-10.html). The `cloudfront-js-2.0` runtime is ES 5.1-compliant with selected ES6–ES12 features (notably `let`/`const`, arrow functions, template literals, `async`/`await`, `Object.assign`, numeric separators, `Buffer`); the `1.0` runtime is ES 5.1 with only a narrow ES6–ES9 sliver. Neither runtime exposes the file system, environment variables, or `setTimeout`/`setInterval`, and there is no general-purpose network access.
[^cff-network]: [AWS — CloudFront Functions now supports network calls](https://aws.amazon.com/about-aws/whats-new/2026/11/cloudfront-functions-network-calls/) and [helper methods for network calls](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/helper-functions-network-calls.html). Runtime 2.0 only; one call per invocation to an origin on the same distribution, 1 s timeout, +\$0.10 per 1M calls; not available on the free pricing plan or with continuous deployment.
[^cd-quotas]: [AWS docs — Quotas and other considerations for continuous deployment](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/continuous-deployment-quotas-considerations.html). 15% maximum weight, 300–3600 s session-stickiness idle duration, no HTTP/3.
[^lambda-edge-quotas]: [AWS docs — Quotas on Lambda@Edge](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html#limits-lambda-at-edge). Viewer-triggered functions are capped at 128 MB memory; origin-triggered functions allow standard Lambda memory (128 MB – 10,240 MB). Both allow a 50 MB compressed package and a 30 s timeout.
