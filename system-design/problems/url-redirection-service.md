---
title: Designing a URL Redirection Service
description: "Redirects, rewrites and 410s decided before an SSR origin parses the path: a design that grows from a middleware map to a CloudFront edge matcher and a long-tail tier, with costs and failure modes."
date: 2026-11-23
lastVerified: 2027-01-02
tags: ["system-design", redirects, edge, aws, cloudfront, seo, ssr]
---
# Designing a URL Redirection Service

A product page at `/p/<product-name>` no longer exists. Left alone, the SSR origin parses the path, tries to render a PDP, fetches data for a product that is gone, and returns its own 404. Product wants one of three things instead: a 30x to a similar collection, a rewrite that serves the page from somewhere else with no client redirect (for example every PDP moving from `/p/*` to `/pdp/*`), or a 410 Gone. A redirection layer makes that call before the origin parses the path.

This is not a URL shortener. A shortener owns its domain and maps opaque keys, so a redirect object per key works. This layer fronts one existing domain and has to reason about the site's real paths and, sometimes, its query parameters.

| | URL shortener | Redirection layer for an existing site |
| :--- | :--- | :--- |
| Domain | Owns a short domain | One existing source domain |
| Input | Opaque key (`/aB3x`) | Real site paths, optionally query params |
| Position | Is the origin, or fronts static objects | Between requester and an SSR origin; decides before the origin parses the path |
| Actions | 301/302 to a long URL | 30x, rewrite, 410, or pass-through when nothing matches |
| Hard part | Key generation, lookup scale | Precedence, query semantics, no loops, SEO, never breaking a live page |

- **Prices:** AWS list prices for `us-east-1`, gross of free tiers. Invalidation pricing (\$0.005 per path after 1,000 free) is on the CloudFront pricing page [^cloudfront-pay-as-you]; the CloudWatch Logs rate of \$0.50 per GB is taken from the pricing page's examples [^amazon-cloudwatch-pricing-logs], S3 GET price from [^amazon-s3-pricing-get].
- **Scenario figures:** site traffic, redirect share, cache miss rates and rule counts are modelled scenarios, not measurements. Anything not taken from a cited page is marked ASSUMPTION. Cost figures are incremental to the site's own CloudFront and SSR bill.

## Requirements from product

| # | Use case | Behaviour | Why it is not trivial |
| :--- | :--- | :--- | :--- |
| U1 | A retired PDP has a close equivalent | 301 to the matching collection | A loosely related target risks soft-404 treatment; Google advises against redirecting removed pages to unrelated pages [^google-search-central-troubleshoot] |
| U2 | Bulk move `/p/*` to `/pdp/*` | One pattern rule: 301 with the product name carried over | Tens of thousands of URLs, one rule; must not shadow other `/p/` paths |
| U3 | Serve moved pages without a client redirect | Rewrite: same URL in the browser, content from `/pdp/*` or another origin | Viewer-request only; the matched cache behaviour does not change [^cloudfront-functions-event-structure][^cloudfront-functions-origin-modification] |
| U4 | A retired PDP has no equivalent | 410 with a small body | Keeps SSR from rendering a page it knows is gone. Google treats 404 and 410 alike [^google-search-central-http]; the reason is semantics and origin work |
| U5 | Campaign link for a fixed window | 302/307 with start and end dates | Temporary statuses send no canonical signal [^google-search-central-redirects]; the compiler must enforce expiry |
| U6 | Legacy `?id=123` URL, plus tracking junk | Match on a query param, keep `utm_*` and `gclid` | Match modes, a forwarding policy, and a stable cache key (see the rule model) |

## Rule model

One rule has a **match** (path, optionally query) and an **action**. There is no regex: matching is defined by a small set of forms the compiler can enumerate, check for overlap, and test. The reasoning is at L3.

| Part | Options | Notes |
| :--- | :--- | :--- |
| Path match | `exact`, `prefix`, `pattern` | Pattern segments: `:name` (one segment, captured), `*` (rest of path); must start with a literal segment |
| Query match | `ignore` (default), `exact`, `subset` | `exact`: the request's params, after removing the attribution set (`utm_*`, `gclid`, `fbclid`, configured once), equal the rule's. `subset`: all rule params present, extras allowed (duck typing). Matched params are consumed, not forwarded, unless the rule keeps them |
| Redirect | status 301/302/303/307/308, target template, query policy | `forward-all` (default), `drop-all`, `allowlist`, `denylist` for the params that did not match; the target's own params win |
| Rewrite | new path, or another origin | No client redirect; viewer-request only [^cloudfront-functions-origin-modification] |
| Gone | 410, optional body | For retired URLs with no equivalent |
| Methods | `GET` and `HEAD` by default | Other methods (POST, OPTIONS preflight) pass through unless a rule opts in; HEAD returns the same status without a body |
| Metadata | id, owner, start, expiry | Enforced by the compiler, not by convention |

**Precedence** (most specific wins, deterministic):

1. Exact path with exact query signature (from L3; L2 keys are exact paths only)
2. Exact path with `subset` query rules, more required params first
3. Exact path, query `ignore`
4. Longest prefix: start at the deepest prefix depth the compiler knows (the maximum over all prefix rules) and walk up one segment at a time
5. Segment pattern, more literal segments first

Two rules that can match the same URL at equal specificity are rejected at compile time, not resolved by declaration order. nginx's `location` selection follows a similar ladder: exact match, longest prefix, then regular expressions in order [^nginx-ngx-http-core].

**Normalization** happens before any lookup:

| Step | Rule | Source |
| :--- | :--- | :--- |
| Dot segments | Remove `.` and `..` segments with `remove_dot_segments`, then 301 if the path changed | RFC 3986 §6.2.2.3 [^rfc-3986-uri-generic] |
| Percent-encoding hex case | Upper-case the hex digits (`%2f` becomes `%2F`) | RFC 3986 §6.2.2.1 [^rfc-3986-uri-generic] |
| Percent-encoding of unreserved characters | Decode encoded unreserved characters; keep reserved ones encoded | RFC 3986 §6.2.2.2 [^rfc-3986-uri-generic] |
| Encoded slash | `%2F` is never treated as a segment separator; no rule can match across it | Design decision |
| Double slashes | Collapse `//` to `/` in the match key and 301 to the canonical form | Design decision |
| Non-ASCII paths | UTF-8 percent-encoding; the edge receives UTF-8, and ISO-8859-1 input is converted before the function sees it | [^cloudfront-restrictions-all-edge] |
| Empty path | Treat as `/` | [^rfc-3986-uri-generic] |
| Trailing slash | One canonical form chosen once; 301 the other | Google: slash and no-slash are different URLs [^google-search-central-blog] |
| Case | Do not fold the path; only scheme and host are case-insensitive | [^rfc-3986-uri-generic][^google-search-central-url] |
| Query | Sort names and values to build a signature; do not fold names | Duplicate params arrive as a multi-value array at the edge [^cloudfront-functions-event-structure] |

The compiler normalizes every rule key with the same function the edge runs, from one shared module, so a rule is never keyed differently from the request it targets.

**Compile-time validation** on every publish:

| Check | Catches | From |
| :--- | :--- | :--- |
| Loops and chains | A to B to A; chains flattened to one hop | L1 |
| Overlap | Two rules matching one URL at equal specificity | L1 |
| Live targets | Targets that do not return 200 | L1 |
| Key size | Keys over the store's 512 B limit | L2 |
| Expiry | Expired rules fail the compile, not the request | L1 |
| Wildcard start | Patterns that start with a wildcard | L3 |
| Pattern ∩ tail key | An edge pattern, prefix or rewrite that would match a long-tail key: the key is promoted to the hot set as an exact entry, or the pattern is demoted to the tail tier (held in memory by the tail resolver) | L4 |
| Pattern spans tail and non-tail behaviours | A pattern that must be demoted but can match paths outside the tail behaviours' path patterns (for example `/p/*` and `/pdp/*`): reject at publish, split it | L4 |
| Tail rule on `/pdp/*` uses a param outside its cache key | A tail rule that matches on or forwards a parameter the behaviour's cache key does not include: reject at publish | L4 |
| Edge rewrite target is a tail key or matches a demoted pattern | The tail would answer it: reject. Retired targets are already caught by live targets; a rewrite to a live `/pdp/blue-mug` stays valid. The tail decides on the URI it received, which is also the cache key | L4 |

```ts
type QueryMode = 'ignore' | 'exact' | 'subset';
type QueryPolicy =
  | { kind: 'forward-all' } // default: keeps utm_*, gclid
  | { kind: 'drop-all' }
  | { kind: 'allowlist'; params: string[] }
  | { kind: 'denylist'; params: string[] };

interface Rule {
  id: string;
  owner: string;
  methods?: ('GET' | 'HEAD' | 'POST' | 'OPTIONS')[]; // default GET and HEAD; others pass through
  startsAt?: string; // ISO 8601, enforced by the compiler
  expiresAt?: string;
  match: {
    path: { exact: string } | { prefix: string } | { pattern: string }; // '/p/:name'
    query?: { mode: QueryMode; params?: Record<string, string | string[] | '*'> }; // exact ignores the attribution set
  };
  action:
    | { type: 'redirect'; status: 301 | 302 | 303 | 307 | 308; target: string; query?: QueryPolicy; keepMatched?: boolean } // matched params consumed unless true
    | { type: 'rewrite'; path?: string; originId?: string }
    | { type: 'gone'; body?: string }; // 410
}
```

## Query parameters

The request `/product?id=123&utm_source=mail&color=red` against a rule whose params are `{ id: 123 }`:

| Mode | Matches? | Why |
| :--- | :--- | :--- |
| `ignore` | Yes | The query is not looked at; every `/product` hit gets this rule |
| `exact` | No | After removing the attribution set, `{ id, color }` is not `{ id }`: `color` is not attribution. Without `color`, `/product?id=123&utm_source=mail` would match |
| `subset` | Yes | `id=123` is present; extras are allowed |

Matched params are consumed: when the rule above redirects to `/pdp/blue-mug`, `id` is not forwarded (set `keepMatched` or reference it in the target template to keep it). `exact` is keyed in the store by path plus a sorted signature of the request's params minus the attribution set (`/product?id=123`). `subset` cannot be keyed that way, because extras are allowed, so the path record lists its subset rules and the function checks them in code. Duplicate params (`tag=a&tag=b`) keep both values in the signature.

For `/p/blue-mug?utm_source=mail&sessionid=abc&ref=nav&src=ad` redirected to `/pdp/blue-mug?src=legacy`, the unmatched-param policy decides what survives. The target's own `src` always wins over the request's. A global default denylist (`sessionid`, `sid`, `token` and similar) is applied on top of every policy, so session identifiers never travel to a target.

| Policy | Result | Use when |
| :--- | :--- | :--- |
| `forward-all` (default) | `/pdp/blue-mug?ref=nav&src=legacy&utm_source=mail` | Attribution (utm, gclid) must survive; the default |
| `drop-all` | `/pdp/blue-mug?src=legacy` | Params are meaningless at the target, or a canonical URL is wanted |
| `allowlist` (`utm_*`) | `/pdp/blue-mug?src=legacy&utm_source=mail` | Only known-good params may pass |
| `denylist` (`ref`) | `/pdp/blue-mug?src=legacy&utm_source=mail` | Forward most, strip the ones you name |

Forward-all sits awkwardly with Google's warning that parameters can create "unnecessarily high numbers of URLs" [^google-search-central-url]. The mitigations are a `rel=canonical` on every target page that points at the parameter-free URL, and the default denylist above. Without them, attribution would multiply crawlable URLs.

Why query support is the expensive feature: a rule on `exact` needs one store entry per combination; every extra parameter value Google sees can create "unnecessarily high numbers of URLs" [^google-search-central-url]; and a custom cache policy lists at most 10 query strings by default, adjustable [^cloudfront-quotas-functions-keyvaluestore]. A Lambda@Edge origin-request function sees the query string only if the cache policy or origin request policy forwards All query strings [^cloudfront-restrictions-all-edge]; the L4 `/p/*` tail behaviour does exactly that. Keep `ignore` the default and use `exact` and `subset` for the few legacy URLs that need them.

## Patterns, not regex

A pattern is a literal first segment, then `:name` and `*` segments [^whatwg-url-pattern-standard]. That is enough for `/p/:name` to `/pdp/:name`. Regex was considered and rejected: ReDoS needs only nested repetition or overlapping alternation, for example `(a+)+$` [^owasp-regular-expression-denial]; the edge's time limit is an opaque compute utilization figure [^cloudfront-functions-restrictions-compute]; and an unbounded matcher cannot be exhaustively tested against 100k URLs. Linear-time engines such as RE2 remove the backtracking risk but not the overlap and testing problem [^re2-linear-time-matching]. Vendors price or gate the feature the same way: Akamai says regex is often 100 times more expensive [^akamai-edge-redirector-cost], and Cloudflare restricts it to Business and Enterprise plans [^cloudflare-ruleset-engine-operators].

## Architecture evolution

The design evolves across six stages (L0–L5), starting from an in-repo SSR middleware map and introducing a compiler, edge evaluation, pattern matching, a long-tail Bloom filter + Lambda@Edge tier, and shadow-replay governance only when concrete thresholds are crossed. The Mode column says whether a stage extends the previous one or replaces part of it.

| Level | Stage | Mode | Trigger | Modelled Scale | Incremental List Cost (`us-east-1`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L0** | Redirect map in SSR middleware | `baseline` | Replatform launch: ~300 legacy URLs | 10M req/mo, 2% redirects (0.2M), ~300 rules | \$0.00/mo |
| **L1** | Rules DB, admin UI and compiler | `extend` | Merchandising needs self-service | 20M req/mo, 3% redirects (0.6M), ~2k–5k rules | \$0.01/mo |
| **L2** | Edge evaluation (CF Function + KVS) | `replace` | Crawlers and scanners hammer retired URLs | 100M req/mo, 3% redirects (3M), `<5 MB` store | \$13.21/mo |
| **L3** | Patterns, query modes and rewrites | `extend` | Catalogue migration: `/p/*` moves to `/pdp/*` | 100M req/mo, 5% redirects (5M), 100k+ URLs via ~20 patterns | \$26.11/mo |
| **L4** | Long tail: Lambda@Edge + Bloom filter | `extend` | ~300k retired PDPs exceed the 5 MB store | 100M req/mo, 6% redirects (6M), 25% miss rate | \$53.33/mo |
| **L5** | Governance: shadow replay and rule analytics | `extend` | Many teams edit rules; SEO risk | 100M req/mo, 6% redirects (6M), 3+ teams | \$54.47/mo |

> [!NOTE]
> Cost figures above are incremental to the site's own CloudFront and SSR bill, based on AWS `us-east-1` list prices (gross of free tiers and of any negotiated discount). Traffic, redirect shares, and cache miss rates are modelled scenarios.

```mermaid
flowchart LR
    Client["Client (Browser / Bot)"] -->|resolve| DNS["Anycast DNS (Route 53)"]
    DNS -->|route| CDN["Edge CDN (CloudFront)"]
    CDN -->|viewer req| EdgeFn["Edge Rule Evaluator (CF Function + KVS)"]
    EdgeFn -->|pass through| SSR["SSR Origin (ECS / Lambda)"]
    CDN -->|miss on tail behaviours| LAE["Tail Resolver + Bloom Filter (Lambda@Edge)"]
    LAE -->|GetItem| TailTbl["Tail Serving Table (DynamoDB)"]
    LAE -->|no match| SSR

    Admin["Admin UI + CSV Import"] -->|edit / CSV| RulesDB["Rules Database (DynamoDB)"]
    RulesDB -->|rules| Compiler["Rule Compiler / Validator"]
    Compiler -->|UpdateKeys| EdgeFn
    Compiler -->|write| TailTbl
    Compiler -->|snapshot + filter| Snapshot["Versioned Snapshot (S3)"]
    Snapshot -->|filter + demoted patterns| LAE

    CDN -->|access + hit logs| Logs["Hit Logs & Analytics (CW Logs + S3 / Athena)"]
    Logs -->|sampled paths| Shadow["Shadow Replay Verifier (CI job)"]
    Shadow -->|publish gate| Compiler
    Logs -->|404 proposals| Admin
```

### L0: Redirect map in SSR middleware

- **Trigger:** The storefront moves to a new SSR framework. About 300 legacy URLs (old PDPs, category pages, a few campaign paths) must answer correctly on day one. Without a rule the framework treats `/p/<product-name>` as a page route, tries to render a PDP, and returns its own 404.
- **Requirements:** ~300 legacy URLs; exact rules plus a few prefixes; 301 and 410; changes go through a pull request.
- **Topology:** Adds Client, Anycast DNS (`Route 53`), Edge CDN (`CloudFront`), SSR Origin (`ECS / Lambda`), and Redirect Map in Middleware (evaluated inside SSR before page routing).

#### Key decisions

- Put the map in the SSR framework's middleware, evaluated before page routing. The decision is made before any data fetch or render: a retired `/p/<name>` gets a 301 or a 410, not a rendered 404 page. Next.js documents the same ordering for its redirects: they run before the proxy layer [^next-js-redirects-next][^next-js-guide-redirecting].
- Match on a normalized path: remove dot segments, upper-case percent-encoding hex, decode encoded unreserved characters, one canonical trailing-slash form (301 the other, per Google's guidance), and no case folding. RFC 3986 treats paths as case-sensitive and Google treats `/APPLE` and `/apple` as different URLs [^rfc-3986-uri-generic][^google-search-central-url][^google-search-central-blog]. Rules apply to `GET` and `HEAD`; other methods pass through.
- Three behaviours only: 301 for a permanent move, 410 when there is no real successor, and a few prefixes for whole retired sections. Google treats 404 and 410 the same [^google-search-central-http]; 410 is chosen for its semantics and because SSR never renders a page it already knows is gone, not for faster de-indexing.
- Set `Cache-Control` on every generated response. CloudFront caches an origin redirect with a 24-hour default TTL when none is given [^cloudfront-request-response-behaviour], and 301/308/410 are heuristically cacheable by browsers and shared caches [^rfc-9110-http-semantics], so a wrong 301 outlives its fix.
- 300 rules do not justify a vendor feature. Next.js `redirects()` cannot return 410 and is capped at 1,024 redirects on Vercel [^next-js-redirects-next][^next-js-guide-redirecting]; Cloudflare Bulk Redirects and Akamai Edge Redirector only help if that vendor is already your CDN [^cloudflare-bulk-redirects-parameters][^akamai-edge-redirector-cost].

#### Build vs. buy

- **Chosen:** Middleware map in the repo, reviewed as code.
- **Alternatives:** Framework redirect config (`Next.js redirects()`: permanent gives 308, otherwise 307; no 410; 1,024 cap on Vercel [^next-js-guide-redirecting]); CDN-native bulk redirects (Cloudflare Bulk Redirects, Akamai Edge Redirector: only if that vendor already fronts the site).
- **Rationale:** A few hundred rules and a PR flow need no new infrastructure. Configure what the framework already runs. The 410 requirement alone rules out redirect-only config.

#### Deferred

- Self-service editing, bulk CSV, scheduled campaigns — until more than 10 open redirect-change requests wait on engineering review, or one campaign start is missed for lack of a deploy (assumed threshold).
- Edge evaluation (CloudFront Function + KeyValueStore) — until redirects and 410s answered by SSR exceed 5% of origin requests, or far-Region redirect p95 is 2x the home-Region p95 (assumed thresholds).
- Pattern rules, rewrites and query-aware rules — until a migration needs thousands of URLs mapped by one transformation, or a legacy URL's meaning lives in a query parameter.

#### Incremental cost (10M page requests/mo, 0.2M redirects)

| Component | AWS Service | Monthly List USD | Notes / Assumptions |
| :--- | :--- | :--- | :--- |
| SSR middleware map | Existing SSR origin | \$0.00 | ASSUMPTION: 10M page requests/month × 2% redirect/410 share = 0.2M. An in-process map lookup adds no billed component; SSR capacity used is excluded at every level. |
| **Total** | | **\$0.00** | |

#### Exit criteria

- More than 10 redirect-change requests are open, or a campaign start was missed because a deploy was the only way to publish (assumed threshold).
- One retirement batch of 1,000+ URLs arrives as a spreadsheet and cannot be reviewed line by line in a PR (assumed threshold).

### L1: Rules DB, admin UI and compiler

- **Trigger:** Merchandisers retire products every week, want to upload a CSV of discontinued SKUs, and schedule a campaign redirect to start Friday at midnight. Every one of those goes through an engineer and a deploy. A hand-edited map also makes loops and chains easy to introduce.
- **Requirements:** ~2k–5k rules; merchandising authors them; 301, 302, 307 and 410; publish in minutes.
- **Topology:** Adds Rules Database (`DynamoDB`), Admin UI / CSV Import, Rule Compiler / Validator, and Versioned Snapshot (`S3`); updates Redirect Map in Middleware to hot-reload the S3 snapshot.

#### Key decisions

- Split authoring from serving. DynamoDB holds rules (match, action, owner, start, end); the admin UI and CSV import write to it; nothing serves requests from it, at this level or any later one. Request paths read compiled artifacts only.
- The compiler is the product. On every publish it rejects loops (A to B to A), flattens chains to one hop (Googlebot follows about 10 hops [^google-search-central-http], but each hop is a full request), rejects overlapping rules, and fetches every target to confirm it returns 200. Output: one versioned, immutable snapshot in S3.
- Middleware hot-reloads the newest snapshot on a timer and keeps the previous good one if the new file fails to load. A bad publish is a rollback to the prior version, not an incident.
- Permanent moves use 301/308; campaigns use 302/307 with start and end dates. Google reads 301/308 as a canonical signal and 302/307 as not [^google-search-central-redirects]; 307/308 preserve the request method, 301/302 allow clients to switch POST to GET [^rfc-9110-http-semantics].
- Redirecting a removed PDP to a loosely related collection risks being treated as a soft 404; Google advises against redirecting removed pages to unrelated pages such as the home page [^google-search-central-troubleshoot]. When no real equivalent exists the compiler proposes 410.

#### Build vs. buy

- **Chosen:** DynamoDB rules + admin UI on an existing internal-tools stack + compiler.
- **Alternatives:** Rules in the SSR app's existing relational database (fine if one already exists); Cloudflare Bulk Redirects (static list, no regex, query string dropped unless `preserve_query_string` is set; needs Cloudflare as the CDN [^cloudflare-bulk-redirects-parameters]).
- **Rationale:** The compiler's invariants (no loops, one hop, no overlaps, live targets) are specific to this site's URL space and nothing off the shelf validates against your catalogue. Buy the store, build the compiler.

#### Deferred

- Edge evaluation — until middleware-served redirects and 410s exceed 5% of SSR requests, or far-Region redirect p95 is 2x home-Region p95 (assumed thresholds).
- Pattern rules, rewrites and query modes — until a catalogue migration needs one transformation across thousands of URLs.
- Shadow replay and rule-hit analytics — until more than one team publishes rules, or SEO asks for pre-publish proof.

#### Incremental cost (20M page requests/mo, 0.6M redirects)

| Component | AWS Service | Monthly List USD | Notes / Assumptions |
| :--- | :--- | :--- | :--- |
| DynamoDB rules table (on-demand) | Amazon DynamoDB | \$0.01 | ASSUMPTION: 20k rule writes/month × 1 WRU × \$0.625/1M = \$0.0125; ~2 MB (2,000 rules × 1 KB) = 0.002 GB × \$0.25 = \$0.0005; total \$0.013. Reads only at compile time (negligible). 20M × 3% = 0.6M redirects. |
| S3 snapshot + compiler job | Amazon S3 | \$0.00 | ASSUMPTION: a snapshot of a few MB, a few hundred PUT/GET requests a month (cents at S3 list prices; compiler runs in existing CI or a small scheduled job, not priced). |
| **Total** | | **\$0.01** | |

#### Exit criteria

- Redirects and 410s answered by the SSR fleet exceed 5% of origin requests, or far-Region redirect p95 is 2x the home-Region p95 (assumed thresholds).
- A corrected rule keeps serving the old target to some viewers because CloudFront or browsers cached the earlier 301.

### L2: Edge evaluation (replace: evaluator moves from SSR to the edge)

- **Trigger:** Crawlers re-check old PDPs and scanners probe for paths. Each unique URL or query-string variant that misses the CDN cache runs the middleware in the home Region, and far-Region viewers pay that round trip. A corrected rule can also be shadowed by redirects that CloudFront already cached.
- **Requirements (assumed):** 100M page requests a month; 3% redirects; rules under 5 MB; answered at the edge.
- **Topology:** Adds Edge Rule Evaluator (`CF Function + KVS`); removes Redirect Map in Middleware; updates Edge CDN, Rule Compiler, and Versioned Snapshot (which now remains as audit, rollback, and rebuild source).

#### Key decisions

- A CloudFront viewer-request Function reads CloudFront KeyValueStore and answers 301/302/410 itself, from exact path keys only. The L0/L1 prefixes are expanded by the compiler into exact keys from the legacy URL inventory; an unknown URL under a retired prefix still reaches SSR until L3. A generated response is returned without checking the cache or contacting the origin and is not cached [^cloudfront-functions-choose-purpose], so a rule change is live once the store update lands. Rules apply to `GET` and `HEAD`; other methods pass through, and `HEAD` gets the same status without a body.
- The cost shape flips: the Function runs on every request, cache hits included, so the bill scales with total page traffic, not redirects. At 100M page requests: \$10.00 of invocations plus \$3.00 of reads across 100M requests (one path-key read each; 3M of them are redirects) [^cloudfront-pay-as-you]. Attach it to the page behaviour only, not static assets. A cache behaviour has one function per event type [^cloudfront-restrictions-all-edge]: host canonicalization (`www` and apex), cache-key normalization and any other viewer logic share this function's 10 KB and compute budget.
- Limits: key 512 B, value 1 KB, store 5 MB, 50 keys or 3 MB per update call, one store per function, 10 KB of code [^cloudfront-quotas-functions-keyvaluestore]. S3 import works only when the store is created [^cloudfront-create-key-value][^cloudfront-import-key-value]; later changes use `UpdateKeys`, so a publish is many calls and not atomic. Order the writes: targets and exceptions before sources, deletions last. A versioned key prefix with one pointer key flipped last is atomic, but needs about 2x the store headroom against 5 MB and one more read per request (+\$3.00 per 100M); adopt it only if a half-published state is unacceptable. AWS does not publish propagation time [^cloudfront-keyvaluestore-functions]: measure publish and rollback time with a canary key before cutover.
- Replace, and remove the middleware rather than keep it as a fail-safe: two evaluators for one rule language drift, and from L3 the edge does things the origin cannot. The function wraps `kvs.get` in `try/catch` (it throws on a missing key [^cloudfront-functions-helper-methods]) and returns the request unchanged on error, so SSR answers with its own 404 during a store fault. A function that exceeds its compute limit most likely surfaces as a CloudFront 5xx (assumed): AWS expresses the limit only as a 0–100 utilization figure [^cloudfront-functions-restrictions-compute], and above 70 CloudFront is likely to throttle it [^cloudfront-functions-test-functions]. The S3 snapshot stays as audit, rollback and rebuild source.
- Normalization is one shared function: the compiler normalizes every rule key with the same code the edge runs, so a rule can never be keyed differently from the request it targets. Non-ASCII paths arrive UTF-8 encoded (ISO-8859-1 input is converted) [^cloudfront-restrictions-all-edge]; rules are stored percent-encoded.

#### Cutover and ownership

- **Shadow first.** The function computes its answer while SSR still serves, and logs every mismatch. Flip only when mismatches are explained.
- **SEO sign-off.** Statuses and targets must not change at cutover. A 302 that turns into a 301 changes what search engines treat as canonical [^google-search-central-redirects].
- **Staged rollout.** Test with `TestFunction` against saved events and watch compute utilization; promote the function from `DEVELOPMENT` to `LIVE` [^cloudfront-functions-test-functions]. For the distribution change, CloudFront continuous deployment routes a weighted share, or requests carrying an `aws-cf-cd-` header, to a staging distribution; it does not share a cache with the primary [^cloudfront-continuous-deployment-staging].
- **Cache headers.** Set an explicit `Cache-Control` on every generated response. Generated responses are not cached by CloudFront (Functions [^cloudfront-functions-choose-purpose]; Lambda@Edge viewer-request responses likewise [^lambda-edge-generating-http]), but browsers and downstream caches still read the headers.
- **Publish and rollback.** Writes go targets and exceptions first, sources next, deletions last. Rollback is a publish of the previous snapshot and takes as long as a publish; AWS does not publish propagation time [^cloudfront-keyvaluestore-functions], so measure both before cutover.
- **Ownership.** The platform team owns the function and the publish path; merchandising owns the rules. Write that split down before the first incident.

#### Build vs. buy

- **Chosen:** CloudFront Functions + KeyValueStore.
- **Alternatives:** Lambda@Edge viewer-request (\$0.60 vs \$0.10 per 1M requests, no KeyValueStore [^cloudfront-pay-as-you][^cloudfront-choosing-between-functions]); Cloudflare Workers/Bulk Redirects or Akamai Edge Redirector when that vendor is the CDN (Akamai: up to 5,000 rules; over 1,000 typically exceeds the cost limit [^akamai-edge-redirector-cost]).
- **Rationale:** The edge store is a managed primitive; configure it. The engineering is the compiler's publish path to `UpdateKeys` and a reconciler that proves store and snapshot agree.

#### Deferred

- Pattern tier, query match modes and rewrites — until a migration or locale move needs one transformation across thousands of URLs.
- Long-tail store outside KVS — until the compiled rule set passes 70% of the 5 MB store (assumed threshold).
- Rule-hit analytics and shadow replay — until more than one team publishes rules.

#### Incremental cost (100M page requests/mo, 3M redirects)

| Component | AWS Service | Monthly List USD | Notes / Assumptions |
| :--- | :--- | :--- | :--- |
| CloudFront Function invocations | Amazon CloudFront | \$10.00 | 100M page requests × \$0.10/1M. Generated responses are not cached, so it runs on cache hits too. ASSUMPTION: page behaviour only (static assets excluded). |
| KeyValueStore reads | Amazon CloudFront | \$3.00 | ASSUMPTION: exact path keys only, 1 read per request: 100M × \$0.03/1M (3M are redirects). Missing-key reads assumed billed like hits. |
| KeyValueStore API calls (`UpdateKeys`) | Amazon CloudFront | \$0.20 | ASSUMPTION: 200 calls/month (publishes, ETag lookups, bulk loads) × \$1/1,000 calls. Up to 50 keys or 3 MB per call. |
| DynamoDB rules table (on-demand) | Amazon DynamoDB | \$0.01 | Carried from L1. |
| S3 snapshot + compiler job | Amazon S3 | \$0.00 | Carried from L1. |
| **Total** | | **\$13.21** | |

#### Exit criteria

- A catalogue migration or locale move must map thousands of URLs by one transformation, which exact keys would turn into thousands of entries.
- Product asks for rewrites (serve from elsewhere, no client redirect) or rules that depend on query parameters beyond an exact signature.
- The function's 10 KB and compute budget is spent: host canonicalization, cache-key normalization and the matcher share one viewer-request function, and compute utilization trends above 70 [^cloudfront-functions-test-functions].

### L3: Patterns, query modes and rewrites

- **Trigger:** All PDPs move from `/p/<name>` to `/pdp/<name>` and the locale prefix changes. External links, sitemaps and email campaigns keep the old forms. Some legacy URLs carry the product in a query (`?id=123&ref=nav`) and add tracking parameters you must not lose.
- **Requirements (counts assumed):** 100k+ legacy URLs; ~20 pattern rules; redirect, rewrite and gone actions; no regex.
- **Topology:** Same topology as L2; updates Edge Rule Evaluator, Rule Compiler, Rules Database, and Admin UI (adds pattern/query rules and a rule tester).

#### Key decisions

- Three matching tiers with fixed precedence: exact (path plus optional query signature), then longest prefix, then segment patterns with named captures (`:name`, `*`), URLPattern-style [^whatwg-url-pattern-standard]. The prefix walk starts at the deepest prefix depth the compiler knows (the maximum over all prefix rules) and climbs one segment at a time. Patterns must start with a literal segment so the compiler can bucket them per first segment; two patterns that can match one URL at equal specificity are a compile error. Exact query-signature matching and the prefix walk arrive here, at their cost.
- Three actions: redirect (status, target template, query policy), rewrite, gone. Rewrite changes `request.uri`, or selects another origin with `cf.updateRequestOrigin` / `selectRequestOriginById`, viewer-request only [^cloudfront-functions-origin-modification]. The client sees no redirect. For an edge rewrite the cache key uses the rewritten URI, so rewritten and direct requests share one entry; changing the URI does not change which cache behaviour or origin was matched [^cloudfront-functions-event-structure]. A rewrite demoted to the tail at L4 behaves differently (see there). The origin switch is not in the cache key: invalidate the affected paths when an origin-switch rule changes. The SSR page at the new path emits `rel=canonical`; the edge cannot edit bodies.
- Query support is per rule: match mode `ignore` (default), `exact` or `subset`, and an unmatched-parameter policy of `forward-all` (default), `drop-all`, `allowlist` or `denylist`. Matched parameters are consumed, not forwarded; `exact` compares the request's parameters after removing the attribution set (`utm_*`, `gclid`, `fbclid`). The target's own parameters win on conflict. Detail and examples are in the section above.
- No regex, by design. ReDoS comes from nested repetition and overlapping alternation [^owasp-regular-expression-denial]; the edge exposes only an opaque compute utilization limit [^cloudfront-functions-restrictions-compute] and the runtime has no documented backtracking guard [^cloudfront-functions-javascript-runtime]; 10 KB of code [^cloudfront-quotas-functions-keyvaluestore]; overlap and shadowing cannot be checked cheaply. Akamai calls regex often 100 times more expensive [^akamai-edge-redirector-cost]; Cloudflare gates regex to Business and Enterprise [^cloudflare-ruleset-engine-operators].
- Sequential reads are the price: issuing `kvs.get` calls through promise combinators does not make them faster and can use a lot of memory [^cloudfront-functions-helper-methods]. Path, a signature read for requests that carry a query, the prefix walk to the maximum prefix depth (3, assumed) and a pattern bucket average 5.3 reads (assumed): \$15.90 per 100M page requests vs \$3.00 at L2.

#### Build vs. buy

- **Chosen:** Own matcher: exact, prefix, named-capture patterns compiled into KVS buckets.
- **Alternatives:** nginx-style `location` selection (exact, longest prefix, then regex in order) [^nginx-ngx-http-core][^nginx-ngx-http-rewrite]: wrong runtime, right precedence; Cloudflare Single Redirects (wildcard with `${1}` replacement, 10 to 300 rules per zone by plan [^cloudflare-ruleset-engine-operators]).
- **Rationale:** No CDN rule language offers this precedence with query modes and a rewrite action on CloudFront. The matcher is small and fully enumerable, which is what makes it testable. Build it, and keep it regex-free.

#### Deferred

- Regex matching — until more than 2% of rules still cannot be written as literal segments plus named captures after review (assumed threshold).
- First-segment index key (one read for most requests) — until KVS reads or function compute utilization become the largest line item or nearest limit.
- Long-tail store outside KVS — until the compiled rule set passes 70% of the 5 MB store (assumed threshold).
- Shadow replay and rule-hit analytics — until more than one team publishes rules.

#### Incremental cost (100M page requests/mo, 5M redirects)

| Component | AWS Service | Monthly List USD | Notes / Assumptions |
| :--- | :--- | :--- | :--- |
| CloudFront Function invocations | Amazon CloudFront | \$10.00 | 100M page requests × \$0.10/1M (page behaviour only). |
| KeyValueStore reads | Amazon CloudFront | \$15.90 | ASSUMPTION: an unmatched request walks tiers sequentially: 1 path + 0.3 signature (30% carry query) + 3 prefix walk (depth 3 assumed) + 1 pattern bucket = 5.3 reads × 100M = 530M × \$0.03/1M. 100M × 5% = 5M redirects. |
| KeyValueStore API calls (`UpdateKeys`) | Amazon CloudFront | \$0.20 | ASSUMPTION: 200 calls/month × \$1/1,000 calls. |
| DynamoDB rules table (on-demand) | Amazon DynamoDB | \$0.01 | Carried from L1. |
| S3 snapshot + compiler job | Amazon S3 | \$0.00 | Carried from L1. |
| **Total** | | **\$26.11** | |

#### Exit criteria

- The compiled rule set passes 70% of the 5 MB store (assumed threshold), because retired PDPs must each be listed.
- Retired PDPs number in the hundreds of thousands: a set that no pattern can describe.

### L4: Long tail: Lambda@Edge + Bloom filter

- **Trigger:** Catalogue history leaves about 300k retired PDPs that each need a 410 or a specific redirect. At an assumed ~180 B per KVS entry (key plus value) that is about 54 MB, 10.8x the 5 MB store, and no pattern can express "these slugs are gone".
- **Requirements:** ~300k retired PDPs (assumed); KVS hot set under 5 MB; 1% Bloom false-positive rate; 25% cache miss rate (assumed).
- **Topology:** Adds Tail Resolver + Bloom Filter (`Lambda@Edge`) on origin-request for dedicated tail behaviours (`/p/*`, `/pdp/*`) and Tail Serving Table (`DynamoDB`); updates Edge CDN, Edge Rule Evaluator (hot set only), Rule Compiler, Rules Database, and Versioned Snapshot (now also stores the versioned Bloom filter + demoted patterns artifact).

Related: [Bloom Filter](../../computer-science/data-structures/bloom-filter.md)

#### Key decisions

- Two tiers. The hot set (patterns, campaign rules, recent retirements, within 5 MB) stays in KVS. The long tail lives in a compiler-written, versioned DynamoDB serving table (the authoring table never serves requests), read by a Lambda@Edge origin-request function, the tail resolver, that runs only on cache misses [^lambda-edge-trigger-events]. Attach it only to dedicated cache behaviours for the tail namespaces (for example `/p/*` and `/pdp/*`), never the default behaviour, so pages outside the tail behaviours never depend on it; live PDP cache misses on `/pdp/*` do (a platform fault is a 5xx there, and each miss pays the resolver's extra ~2 ms plus cold starts); a CloudFront Function and an origin-request Lambda@Edge function can share a behaviour [^cloudfront-restrictions-all-edge]. Its generated responses are cached [^lambda-edge-generating-http], so publish order matters: write the serving table, verify the write with a strongly consistent read in the table's home Region, and only then invalidate the changed tail paths (\$0.005 per path after the first 1,000 a month [^cloudfront-pay-as-you]; quota 150 paths per second [^cloudfront-quotas-functions-keyvaluestore]). Invalidate first and a miss right after it can re-cache the old answer for the whole `s-maxage`. Two things still bound the residue: an eventually consistent read (the resolver's default) can lag a completed write [^dynamodb-read-consistency-eventually], and a warm instance keeps its old artifact until its next version check. Hence a short tail `s-maxage` (300 s, assumed).
- Edge runs before tail, so the compiler enforces three invariants at publish. (1) No edge rule may shadow a tail key: a shadowed key is promoted into KVS as an exact entry (exact beats pattern at the edge). (2) If promotions would exceed the KVS budget, the pattern is demoted to the tail tier. This is the case for `/p/:name` to `/pdp/:name`, which shadows ~300k retired `/p/` keys. Only a pattern whose matches lie entirely inside the tail behaviours' path patterns (`/p/*`, `/pdp/*`) is demoted; one that spans tail and non-tail paths is rejected, so split it. (3) An edge rewrite is rejected if its target is a tail key or matches a demoted pattern; the existing live-targets check covers retired targets, and a rewrite to a live `/pdp/*` page (for example `/pdp/blue-mug`) stays valid. So an edge rewrite never lands on a path the tail would answer. The cache key is the URI the behaviour received, so the tail decides on exactly that URI and decisions and cached answers stay consistent; no original-URI header is needed.
- The Bloom filter lets the function skip DynamoDB for ~99% of the misses that are not tail URLs (at a 1% false-positive rate): 300,000 keys × 9.585 bits = 2.88 Mbit, about 0.36 MB, k = 7 [^broder-mitzenmacher-network-applications]. No false negatives for the keys it was built from. It fits Lambda@Edge (128 MB viewer, up to 10,240 MB origin, 50 MB package [^cloudfront-choosing-between-functions][^lambda-edge-function-restrictions]) but not a function (10 KB of code) or one KVS value (1 KB) [^cloudfront-quotas-functions-keyvaluestore]; chunked across KVS it would cost up to 7 more sequential reads on every request. Staleness: each publish writes a new artifact version (filter plus demoted patterns) and a small version object. Warm containers re-check that object at most every 60 s (assumed) and reload; until then "no exact tail key" is not final for keys published after the load, and a new or changed demoted pattern is not yet live. The hot set answers new retirements meanwhile, and the compiler demotes a key from KVS only after two check intervals. Bundling the filter with the function avoids the polling but costs a new Lambda version and a distribution update per publish, and replication can take up to 15 minutes [^lambda-edge-test-debug].
- Failure mode. Lambda@Edge platform faults (execution errors, throttling at the Region's concurrency quota, timeouts) and an uncaught filter-load failure at init surface as a CloudFront 5xx for every request that reaches the trigger [^lambda-edge-test-debug]. Code can only fail open on errors it catches: a caught DynamoDB error or a caught filter-load failure passes the request to SSR, so tail and legacy URLs get SSR's own 404 until the artifact loads. Catch the load, fail open, and alarm on it. Hence the dedicated behaviours: blast radius is the cache misses on `/p/*` and `/pdp/*`. Alarm on the Lambda@Edge error and throttle graphs and the `result-type` fields in the logs [^cloudfront-edge-function-logs]. Size against the quotas: 1,000 concurrent executions per Region (adjustable, shared with every function there), each instance up to 10 RPS, 10,000 RPS per Region [^cloudfront-quotas-functions-keyvaluestore]. A crawler burst of 2,000 cache-missing RPS needs at least 200 concurrent instances.
- Economics and latency. At 25M cache misses a month the filter saves about \$1.44 of DynamoDB reads (an eventually consistent `GetItem` is 0.5 RRU [^dynamodb-read-write-operations]); its case is latency: about 8% of invocations still read DynamoDB, half of them cross-Region at ~120 ms (assumed), so the average duration is ~7.3 ms against ~67 ms without the filter, and it shields the table from crawler bursts: new on-demand tables start at 12,000 reads per second and can throttle past double the previous peak within 30 minutes [^dynamodb-demand-capacity-mode].

#### Where can a ~0.36 MB filter live?

Sizing assumes 300,000 retired PDPs and a 1% false-positive rate, or 9.585 bits per key [^broder-mitzenmacher-network-applications].

- KVS value, 1 KB: no.
- Whole KeyValueStore, 5 MB: it fits in chunks, but a lookup touches k = 7 bit positions, so up to 7 more sequential `kvs.get` calls on every request, not only on misses [^cloudfront-functions-helper-methods].
- Inside a CloudFront Function, 10 KB of code: no [^cloudfront-quotas-functions-keyvaluestore].
- Lambda@Edge origin-request, 50 MB package: yes, loaded at cold start and refreshed by a version check [^lambda-edge-function-restrictions]. Chosen.
- No filter at all, with the function calling a lookup origin (`cf.fetch`, [added to CloudFront Functions in November 2026](https://aws.amazon.com/about-aws/whats-new/2026/11/cloudfront-functions-network-calls/)): possible, but a viewer-request function runs before the cache, so every request on the behaviour pays the lookup, cache hits included. One call per invocation, a 1 s timeout, uncached responses, no WAF inspection, and no support with continuous deployment [^cloudfront-quotas-functions-keyvaluestore][^cloudfront-functions-helper-methods-network]. Not chosen.

The tail resolver evaluates, in order: the exact tail key (the filter says definitely absent, or maybe present and one read of the serving table decides); then the demoted patterns and prefixes held in memory, compiled into the same versioned artifact as the filter; then pass through to SSR. "Absent" means "no exact tail key", not "go to SSR": SSR has had no map since L2, so a live legacy URL such as `/p/blue-mug` would otherwise never get its redirect. The filter skips DynamoDB for about 99% of the misses that are not tail URLs, at a 1% false-positive rate; a demoted-pattern match is an in-memory comparison and costs no read. Query strings differ per behaviour: `/p/*` (legacy-only) keys on all of them, `/pdp/*` (live) keeps the site's normal cache key, and tail rules there see only those params.

#### Why the tier is built this way

| Decision | Reason |
| :--- | :--- |
| Lambda@Edge on a dedicated behaviour (`/p/*`, `/pdp/*`), never the default | Platform faults surface as 5xx for every request that reaches the trigger [^lambda-edge-test-debug]; pages outside these behaviours never depend on it, but live PDP cache misses on `/pdp/*` do: a fault is a 5xx there and each miss pays the resolver's extra ~2 ms plus cold starts |
| Compiler-written serving table | The authoring rules table never serves requests; the serving table is versioned and rebuildable |
| Edge rule may not shadow a tail key | Edge viewer-request runs before the tail's origin-request; shadowed keys are promoted to KVS or the pattern is demoted to the tail, and only if every match lies inside the tail behaviours' paths |
| Edge rewrites may not target a tail key or demoted pattern | The cache key is the received URI, so the tail decides on that URI; a rewrite never lands on a path the tail would answer, while live `/pdp/*` targets stay valid. No original-URI header is needed |
| `/p/*` keys on all query strings | Legacy-only after the migration: the origin-request function sees the query, demoted redirects keep forward-all (utm and gclid survive), and a cached answer cannot leak one viewer's parameters to another. Fragmentation is cheap because only legacy traffic hits it [^cloudfront-cache-policies-query][^cloudfront-restrictions-all-edge] |
| `/pdp/*` forwards only its cache-key params | The origin request policy there forwards only the params in the cache key; otherwise the resolver would see params outside the key and a cached Location could leak one viewer's utm to others. At runtime the rule's query policy is restricted to those params: forward-all becomes "forward the allowlisted cache-key params". See the next row |
| `/pdp/*` keeps the site's normal cache policy | It is the live PDP namespace, so utm and gclid must not fragment it. Tail rules there see only the cache-key params (for example an allowlist of the PDP's own): a retired `/pdp/x` is decided on path plus those params, and unlisted attribution params are not carried on its tail redirects. Rules needing full query semantics on a live namespace belong in the KVS hot set, which sees the full query at viewer-request |
| Demoted rewrites share no cache entry with direct requests | A rewrite at the tail changes the origin-request URI or origin; its cache key is the original, received URI. Only edge rewrites share an entry with direct requests |
| Write and verify the serving table, then invalidate changed tail paths; short `s-maxage` | Origin-request responses are cached [^lambda-edge-generating-http]. Invalidating first lets a miss re-cache the old answer. A strongly consistent read in the home Region confirms the write; eventually consistent reads can still lag it [^dynamodb-read-consistency-eventually] |

#### Build vs. buy

- **Chosen:** Lambda@Edge + DynamoDB + in-memory Bloom filter.
- **Alternatives:** SSR tombstone lookup that returns 410 for retired SKUs (no new infrastructure, but SSR does a lookup per request and the work stays at the origin); Cloudflare Bulk Redirects (10k to 1M entries by plan [^cloudflare-bulk-redirects-parameters]) or Akamai Edge Redirector (5,000 rules [^akamai-edge-redirector-cost]), only when that vendor is the CDN.
- **Rationale:** If SSR load is not the problem, the tombstone lookup is the cheaper answer. The tail tier is justified only when the point is keeping retired-URL traffic off the origin. Buy the store, build the tail resolver, and budget for the ongoing invalidation, filter-versioning and promotion logic.

#### Deferred

- Counting (deletable) Bloom filter — until full filter rebuild no longer fits inside the publish time you promise authors.
- Multi-Region replicas of the tail table — until an SLO requires tail lookups to survive loss of the table's Region, or far-Region tail p95 (the cross-Region read on the ~8% DynamoDB path) exceeds the latency budget.
- Shadow replay and rule-hit analytics — until more than one team publishes rules, or SEO asks for pre-publish proof.

#### Incremental cost (100M page requests/mo, 6M redirects)

| Component | AWS Service | Monthly List USD | Notes / Assumptions |
| :--- | :--- | :--- | :--- |
| CloudFront Function invocations | Amazon CloudFront | \$10.00 | 100M page requests × \$0.10/1M (default + `/p/*`, `/pdp/*` behaviours; static assets excluded). |
| KeyValueStore reads | Amazon CloudFront | \$15.90 | Same 5.3-read walk as L3. 100M × 6% = 6M redirects: ASSUMPTION 40% (2.4M) from KVS hot set, 60% (3.6M) from tail. |
| KeyValueStore API calls (`UpdateKeys`) | Amazon CloudFront | \$0.20 | ASSUMPTION: 200 calls/month × \$1/1,000 calls. |
| Lambda@Edge requests | AWS Lambda@Edge | \$15.00 | ASSUMPTION: 25% miss rate × 100M = 25M origin-request invocations × \$0.60/1M (deliberately high bound; attached only to `/p/*`, `/pdp/*`). |
| Lambda@Edge duration | AWS Lambda@Edge | \$1.14 | ASSUMPTION: 25M invocations; 91.9% finish in ~2 ms; 8.1% (2.03M) read DynamoDB (~67 ms avg). Avg 7.28 ms at 128 MB = 22,750 GB-s × \$0.00005001 (1 ms granularity, no free tier). |
| CloudFront invalidations (changed tail paths) | Amazon CloudFront | \$10.00 | ASSUMPTION: 3,000 changed live/cached tail paths/month; first 1,000 free, 2,000 × \$0.005 [^cloudfront-pay-as-you]. Quota: 150 paths/s [^cloudfront-quotas-functions-keyvaluestore]. |
| DynamoDB authoring rules + serving table | Amazon DynamoDB | \$0.21 | ASSUMPTION: 2.032M eventually consistent `GetItem` reads (0.5 RRU × \$0.125/1M = \$0.127) + 70k writes (\$0.044) + ~0.152 GB (\$0.038). Without filter: ~\$1.56 in reads (saves ~\$1.44/mo). |
| S3 snapshot, Bloom filter + compiler job | Amazon S3 | \$0.00 | ASSUMPTION: ~0.36 MB per Bloom filter version plus snapshot (cents at S3 prices). |
| S3 Bloom filter version checks | Amazon S3 | \$0.88 | ASSUMPTION: ~50 warm instances checking a small version object every 60 s = 2.19M GETs × \$0.0004/1,000 [^amazon-s3-pricing-get] (upper bound). |
| **Total** | | **\$53.33** | |

#### Exit criteria

- At least one rollback in a quarter was caused by rule semantics (a shadowing pattern, a wrong target), not syntax (assumed threshold).
- More than one team holds publish rights, or SEO asks for a top-404 report and a pre-publish diff.

### L5: Governance: shadow replay and rule analytics

- **Trigger:** Merchandising, localization and campaign teams all publish rules. One shadowing pattern can redirect thousands of URLs wrongly, and the damage shows up weeks later as lost organic traffic. Nobody can say which of the thousands of rules still fire.
- **Requirements:** three or more publishing teams (assumed); every match logged by rule; a shadow-replay publish gate; an owner for every rule.
- **Topology:** Adds Hit Logs and Analytics (`CW Logs + S3 > Athena`) and Shadow Replay Verifier (`CI job`); updates Edge CDN, Edge Rule Evaluator, Rule Compiler, Tail Resolver, and Admin UI (404 proposals and replay gate).

#### Key decisions

- Shadow replay before publish: replay sampled real paths through the candidate ruleset and the live one, list every URL whose status or target changes, and block publish on any unexplained difference. Replay input comes from CloudFront standard logs to S3, which carry every request URI; delivery to S3 has no additional charge, only storage and access [^cloudfront-standard-logging-v2]. Chains and loops are re-checked nightly against live targets.
- Rule-hit analytics, three pipelines:
  - **(a) `console.log(ruleId)` to CloudWatch Logs** (best-effort [^cloudfront-edge-function-logs]): A CloudFront Function's lines always land in `us-east-1` whatever the edge location; Lambda@Edge writes log streams in the Regions where it was invoked, in a log group named `/aws/lambda/us-east-1.<function>` [^cloudfront-edge-function-logs], so tail hits must be read per Region. 4.2M matched requests is ~1.7 GB at \$0.50/GB (the pricing page's example rate; per-Region rates are not checked), about \$0.84 a month [^amazon-cloudwatch-pricing-logs].
  - **(b) Real-time logs with `cf.logCustomData(ruleId)`** (800 B field [^cloudfront-real-time-logs]) to Kinesis: provisioned, one shard is \$0.015 per shard-hour, about \$10.95 a month, plus \$0.014 per million 25 KB PUT units [^kinesis-data-streams-pricing]; on-demand Standard charges \$0.040 per stream-hour, a \$29.20 a month floor before any data [^kinesis-data-streams-pricing]; On-demand Advantage has no stream-hour fee but an account-level minimum charge for 25 MB/s ingested and 25 MB/s retrieved, and the page recommends it from about 10 MB/s of aggregate ingest [^kinesis-data-streams-pricing], far above this workload.
  - **(c) Standard logs plus Athena**: no `rule-id` field. Lines in (a) are logged only for matches the function or Lambda answers (demoted-pattern matches included); cached tail hits show up in standard logs only.
- Choice, honestly: (a) plus standard logs and Athena. At this volume the stream floor of (b) dwarfs the data it moves, and sampling hides rare rules: a rule with 100 hits a month yields about 1 sampled hit at 1%. Take (b) when you need near-real-time alerting or request-level joins. Logging every match adds compute to a function that already shares 10 KB and a compute budget; load-test it.
- Governance in the data model: owner per rule, SEO approval for permanent redirects, start and expiry enforced by the compiler, and the top 404s turned into rule proposals reviewed in the admin UI. "No hits" is a reason to propose expiry, not proof the rule is dead.
- AI-era lens: rule compilers, CSV or LLM-assisted mapping suggestions and replay verifiers are cheap to build now (days, not quarters; assumed). SEO sign-off, ownership and cutover timing are not. LLM-suggested targets go through the same compiler, health check and replay as human ones.

#### Cutover runbook

- **Shadow-replay.** Replay a day of sampled real paths through the live and candidate rulesets; block publish on any unexplained diff. A compiler that rejects overlaps catches conflicts before replay has to.
- **Cutover.** Move one rule family at a time (for example `/p/*` first), watch Search Console crawl stats and 404/410 counts, keep the old rules live until the new ones have run clean.
- **SEO sign-off.** Permanent redirects need an approver from SEO. Chains over 10 hops are not followed by Googlebot [^google-search-central-http], and a chain is a bug anyway.
- **Ownership.** Each rule family has a named owner. The platform team owns precedence semantics and the compiler. Cheaper tooling does not shorten these conversations.

#### Build vs. buy

- **Chosen:** Build shadow replay on the compiler; function logs to CloudWatch Logs, standard logs to S3 + Athena.
- **Alternatives:** Real-time logs to Kinesis (provisioned ~\$10.95/mo, on-demand Standard \$29.20 stream-hour floor), Firehose, S3, Athena: sampled, request-level, near-real-time [^kinesis-data-streams-pricing][^amazon-data-firehose-pricing]; Standard logs to S3 + Athena only: no additional log delivery charge [^cloudfront-standard-logging-v2] but no documented `rule-id` field [^cloudfront-real-time-logs]; third-party SEO or redirect-monitoring tool (not evaluated).
- **Rationale:** The verifier reuses the compiler's matcher, so it is a thin build. The cheapest rule-level attribution is the function's own log line to CloudWatch Logs; the Kinesis pipelines are configuration of managed services, worth their fixed fee only for alerting or request-level joins.

#### Deferred

- Auto-applying suggested rules — until reviewers accept at least 95% of 200 sampled proposals over two consecutive months (assumed threshold).
- Multiple source domains in one rule set — until a second domain onboards with its own owners and statuses.
- Multi-Region replicas of the tail table — until an SLO requires tail lookups to survive loss of the table's Region, or far-Region tail p95 exceeds the latency budget.

#### Incremental cost (100M page requests/mo, 6M redirects)

| Component | AWS Service | Monthly List USD | Notes / Assumptions |
| :--- | :--- | :--- | :--- |
| L4 baseline components | CloudFront, KVS, Lambda@Edge, DynamoDB, S3 | \$53.33 | Unchanged from L4 (Functions \$10.00 + KVS reads \$15.90 + KVS API \$0.20 + Lambda@Edge requests \$15.00 + duration \$1.14 + invalidations \$10.00 + DynamoDB \$0.21 + S3 version checks \$0.88). |
| CloudWatch Logs ingestion (rule-hit lines) | Amazon CloudWatch Logs | \$0.84 | ASSUMPTION: `console.log(ruleId)` on 4.2M matches (2.4M hot set in `us-east-1` + 1.8M tail in invoked Regions) × ~0.4 KB = 1.68 GB × \$0.50/GB [^amazon-cloudwatch-pricing-logs]. Cached tail hits and no-match requests are not logged here. |
| Athena queries (replay samples, top-404 reports) | Amazon Athena | \$0.30 | ASSUMPTION: CloudFront standard logs to S3 queried with date partitions: 30 queries × ~2 GB = 60 GB (0.06 TB) × \$5/TB [^amazon-athena-pricing]. |
| S3 log storage + replay job | Amazon S3 | \$0.00 | ASSUMPTION: ~60 GB/mo standard logs (~0.6 KB × 100M); S3 storage not priced (understates total by ~\$1–2/mo); replay runs in existing CI. |
| **Total** | | **\$54.47** | |

## Component failure modes & blast radius

| Component | Outage / Fault Blast Radius | 10× Latency Impact | Fallback |
| :--- | :--- | :--- | :--- |
| **Anycast DNS** (`Route 53`) | New sessions cannot resolve; cached answers keep working until TTL expires | Slower first connection; warm connections unaffected | Resolver caches ride out short outages |
| **Edge CDN** (`CloudFront`) | POP outage shifts viewers to other edge locations | Every request slows; nothing behind the CDN can hide it | Other edge locations absorb traffic |
| **Edge Rule Evaluator** (`CF Function + KVS`) | Caught store/function errors pass through unchanged so SSR returns its 404 for retired URLs while live pages keep serving; uncaught compute-limit platform faults likely surface as CloudFront 5xx (assumed) | Runs on every request, cache hits included, so every page view slows | Fail open to origin; S3 snapshot rebuilds the store |
| **Tail Resolver + Bloom Filter** (`Lambda@Edge`) | Platform faults (`LambdaExecutionError`, `LambdaLimitExceeded`, timeouts) and uncaught init filter-load failures surface as 5xx on cache misses for tail behaviours (`/p/*`, `/pdp/*`); caught DynamoDB or filter-load errors fail open to SSR | Every cache miss on tail behaviours slows; cache hits unaffected | Catch DynamoDB and filter-load errors (including at init) and pass through to SSR; alarm on error/throttle logs |
| **Tail Serving Table** (`DynamoDB`) | Exact tail lookups fail; Lambda@Edge still checks in-memory demoted patterns, then passes through to SSR (404 for retired tail keys). Hot set, cached answers, and live pages keep working | The ~8% of misses that read it slow down, more so cross-Region | Pass through to SSR on read errors; compiler rebuilds from authoring rules |
| **SSR Origin** (`ECS / Lambda`) | Pages stop rendering; from L2 onward, edge-answered redirects/410s and cached responses keep working (at L0–L1 the middleware fails with SSR) | Every page miss slows (and L0–L1 redirect checks slow with it) | From L2, edge-answered redirects and 410s survive an origin outage |
| **Rules Database / Admin UI** (`DynamoDB / Admin`) | Authoring and publishing stop; serving is unaffected (runs from snapshot, KVS, serving table, and cache) | Publishes lag; serving unaffected | Serve last published snapshot and edge store |
| **Rule Compiler / Replay Verifier** (`Compiler / CI`) | Publishes stop or block while gate is down; last good snapshot and edge store keep serving | Publishes wait | Roll back to previous snapshot version, or manual approval with rule diff |
| **Versioned Snapshot** (`S3`) | Warm Lambda@Edge instances keep loaded Bloom filter; new instances cannot load until S3 is back; KVS serving unaffected | Cold-start reloads wait | Keep last loaded copy |
| **Hit Logs & Analytics** (`CW Logs + S3 / Athena`) | Best-effort rule-hit data and replay samples stop; redirects unaffected | Reports and 404 proposals go stale | Serving unaffected |

## Production checklist

| Concern | Decision |
| :--- | :--- |
| Loops and chains | Compiler rejects loops and flattens chains to one hop; nightly job re-resolves every target against the live site |
| Method semantics | 301/302 allow clients to switch POST to GET; use 307/308 where the method must survive [^rfc-9110-http-semantics]. Rules apply to GET and HEAD; POST and OPTIONS preflight pass through unless a rule opts in |
| Fragments | Not sent to the server; a 3xx without a fragment inherits the original's [^rfc-9110-http-semantics] |
| Scheme and host | HTTP to HTTPS and `www` canonicalization belong in the CDN, not the rule set. At the edge they run in the same viewer-request function as the matcher (one function per event type [^cloudfront-restrictions-all-edge]), so they share its 10 KB and compute budget |
| Cache headers | Explicit `Cache-Control` on every generated response; CloudFront's default for an origin redirect is 24 h [^cloudfront-request-response-behaviour] |
| Rollback | Every publish is a versioned snapshot; rollback is re-publishing the previous one. KVS propagation time is unpublished [^cloudfront-keyvaluestore-functions]: measure rollback time |
| Observability | Rule id in every log line from L5; before that, status and path in CloudFront logs |
| Testing | Golden-file tests per rule; the replay verifier at L5 |
| Expiry | Campaign rules carry an end date; expired rules fail the compile, not the request |
| Failure mode | Errors the edge function catches fail open to the origin: an SSR 404 for retired URLs during the fault. Platform faults (compute limit, Lambda@Edge throttling) and an uncaught init-time filter-load failure surface as 5xx for requests that reach the trigger [^lambda-edge-test-debug]; a caught load failure fails open (pass through) |

## Status code cheat sheet

| Code | Use when | Notes | Source |
| :--- | :--- | :--- | :--- |
| 301 | Permanent move with a real equivalent | Clients may change POST to GET; heuristically cacheable; Google treats it as a canonical signal | [^rfc-9110-http-semantics][^google-search-central-redirects] |
| 302 | Temporary move (campaign) | Clients may change POST to GET; not heuristically cacheable; no canonical signal | [^rfc-9110-http-semantics][^google-search-central-redirects] |
| 303 | Client retrieves the Location with GET/HEAD; the new URI is not equivalent to the original. Primarily used to redirect after a POST | Rare on a storefront: form/checkout flows, never for retired pages | [^rfc-9110-http-semantics] |
| 307 | Temporary, method must be kept | Must not change the method | [^rfc-9110-http-semantics] |
| 308 | Permanent, method must be kept | Method-preserving counterpart of 301 | [^rfc-9110-http-semantics] |
| 410 | Gone, no equivalent | Heuristically cacheable; Google treats 4xx alike, so it is not faster than 404 | [^rfc-9110-http-semantics][^google-search-central-http] |

## Further reading

- [RFC 9111: HTTP Caching (heuristic freshness)](https://www.rfc-editor.org/rfc/rfc9111.html)
- [Cloudflare: URL forwarding availability](https://developers.cloudflare.com/rules/url-forwarding/)
- [Akamai: Edge Redirector match rules](https://techdocs.akamai.com/cloudlets/reference/match-rules)
- [CloudFront: how HTTP status codes are cached](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/HTTPStatusCodes.html)
- [DynamoDB on-demand pricing](https://aws.amazon.com/dynamodb/pricing/on-demand/)

[^rfc-9110-http-semantics]: [RFC 9110: HTTP Semantics (redirection §15.4, 410 §15.5.11, cacheability §15.1)](https://www.rfc-editor.org/rfc/rfc9110.html)
[^rfc-3986-uri-generic]: [RFC 3986: URI Generic Syntax (§6.2.2.1-6.2.2.3 normalization, case sensitivity)](https://www.rfc-editor.org/rfc/rfc3986.html)
[^google-search-central-redirects]: [Google Search Central: redirects and Google Search](https://developers.google.com/search/docs/crawling-indexing/301-redirects)
[^google-search-central-http]: [Google Search Central: HTTP status codes, network and DNS errors (10 redirect hops, 4xx treated alike)](https://developers.google.com/search/docs/crawling-indexing/http-network-errors)
[^google-search-central-troubleshoot]: [Google Search Central: troubleshoot crawling errors (removed pages)](https://developers.google.com/search/docs/crawling-indexing/troubleshoot-crawling-errors)
[^google-search-central-url]: [Google Search Central: URL structure (case sensitivity, parameters)](https://developers.google.com/search/docs/crawling-indexing/url-structure)
[^google-search-central-blog]: [Google Search Central blog: to slash or not to slash](https://developers.google.com/search/blog/2010/04/to-slash-or-not-to-slash)
[^next-js-redirects-next]: [Next.js: redirects in next.config.js](https://nextjs.org/docs/app/api-reference/config/next-config-js/redirects)
[^next-js-guide-redirecting]: [Next.js: guide to redirecting](https://nextjs.org/docs/app/guides/redirecting)
[^cloudflare-bulk-redirects-parameters]: [Cloudflare: Bulk Redirects parameters](https://developers.cloudflare.com/rules/url-forwarding/bulk-redirects/reference/parameters/)
[^cloudflare-ruleset-engine-operators]: [Cloudflare: ruleset engine operators (regex plans, wildcard)](https://developers.cloudflare.com/ruleset-engine/rules-language/operators/)
[^akamai-edge-redirector-cost]: [Akamai: Edge Redirector cost limit](https://techdocs.akamai.com/cloudlets/docs/cost-limit)
[^nginx-ngx-http-core]: [nginx: ngx_http_core_module, location matching order](https://nginx.org/en/docs/http/ngx_http_core_module.html#location)
[^owasp-regular-expression-denial]: [OWASP: Regular expression Denial of Service](https://community.owasp.org/attacks/Regular_expression_Denial_of_Service_-_ReDoS)
[^re2-linear-time-matching]: [RE2 (linear-time matching)](https://github.com/google/re2)
[^whatwg-url-pattern-standard]: [WHATWG URL Pattern Standard](https://urlpattern.spec.whatwg.org/)
[^cloudfront-quotas-functions-keyvaluestore]: [CloudFront quotas: Functions, KeyValueStore, Lambda@Edge concurrency, invalidations, cache-policy query strings](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html)
[^cloudfront-create-key-value]: [CloudFront: create a key value store (S3 import at creation)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/kvs-with-functions-create.html)
[^cloudfront-import-key-value]: [CloudFront: import key-value pairs from S3](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/kvs-with-functions-create-s3-kvp.html)
[^cloudfront-keyvaluestore-functions]: [CloudFront: KeyValueStore with Functions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/kvs-with-functions.html)
[^cloudfront-functions-helper-methods]: [CloudFront Functions: helper methods for KeyValueStore](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-custom-methods.html)
[^cloudfront-functions-choose-purpose]: [CloudFront Functions: choose a purpose (generated responses are not cached)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/function-code-choose-purpose.html)
[^cloudfront-functions-event-structure]: [CloudFront Functions: event structure (query string, multiValue)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-event-structure.html)
[^cloudfront-functions-origin-modification]: [CloudFront Functions: origin modification helpers](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/helper-functions-origin-modification.html)
[^cloudfront-functions-javascript-runtime]: [CloudFront Functions: JavaScript runtime 2.0](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-javascript-runtime-20.html)
[^cloudfront-functions-restrictions-compute]: [CloudFront Functions: restrictions (compute utilization)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-function-restrictions.html)
[^cloudfront-real-time-logs]: [CloudFront: real-time logs (sampling, custom log data)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/real-time-logs.html)
[^cloudfront-request-response-behaviour]: [CloudFront: request and response behaviour for custom origins (redirect caching)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/RequestAndResponseBehaviorCustomOrigin.html)
[^cloudfront-cache-policies-query]: [CloudFront: cache policies (query strings)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cache-key-understand-cache-policy.html)
[^lambda-edge-trigger-events]: [Lambda@Edge: trigger events (origin-request runs on misses)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-cloudfront-trigger-events.html)
[^lambda-edge-generating-http]: [Lambda@Edge: generating HTTP responses](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-generating-http-responses.html)
[^cloudfront-choosing-between-functions]: [CloudFront: choosing between Functions and Lambda@Edge](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html)
[^lambda-edge-function-restrictions]: [Lambda@Edge: function restrictions](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-at-edge-function-restrictions.html)
[^cloudfront-pay-as-you]: [CloudFront pay-as-you-go pricing](https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/)
[^dynamodb-demand-capacity-mode]: [DynamoDB on-demand capacity mode](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/on-demand-capacity-mode.html)
[^kinesis-data-streams-pricing]: [Kinesis Data Streams pricing (on-demand and provisioned)](https://aws.amazon.com/kinesis/data-streams/pricing/)
[^amazon-data-firehose-pricing]: [Amazon Data Firehose pricing](https://aws.amazon.com/firehose/pricing/)
[^amazon-athena-pricing]: [Amazon Athena pricing](https://aws.amazon.com/athena/pricing/)
[^broder-mitzenmacher-network-applications]: [Broder & Mitzenmacher, "Network Applications of Bloom Filters: A Survey"](https://www.eecs.harvard.edu/~michaelm/postscripts/im2005b.pdf)
[^cloudfront-restrictions-all-edge]: [CloudFront: restrictions on all edge functions (one function per event type, query strings, URI, UTF-8 encoding)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-function-restrictions-all.html)
[^lambda-edge-test-debug]: [Lambda@Edge: test and debug (execution errors, throttling, replication time)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-edge-testing-debugging.html)
[^cloudfront-edge-function-logs]: [CloudFront: edge function logs (CloudWatch Logs Regions, console.log, result-type fields)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-logs.html)
[^dynamodb-read-write-operations]: [DynamoDB: read and write operations (eventually consistent read = 0.5 RRU)](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/read-write-operations.html)
[^cloudfront-functions-test-functions]: [CloudFront Functions: test functions (TestFunction, compute utilization)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/test-function.html)
[^cloudfront-continuous-deployment-staging]: [CloudFront: continuous deployment (staging distribution)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/understanding-continuous-deployment.html)
[^amazon-cloudwatch-pricing-logs]: [Amazon CloudWatch pricing (Logs ingestion)](https://aws.amazon.com/cloudwatch/pricing/)
[^amazon-s3-pricing-get]: [Amazon S3 pricing (GET requests)](https://aws.amazon.com/s3/pricing/)
[^dynamodb-read-consistency-eventually]: [DynamoDB: read consistency (eventually and strongly consistent reads)](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.ReadConsistency.html)
[^cloudfront-functions-helper-methods-network]: [CloudFront Functions: helper methods for network calls](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/helper-functions-network-calls.html)
[^cloudfront-standard-logging-v2]: [CloudFront: standard logging (v2)](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/standard-logging.html)
[^nginx-ngx-http-rewrite]: [nginx: ngx_http_rewrite_module](https://nginx.org/en/docs/http/ngx_http_rewrite_module.html)
