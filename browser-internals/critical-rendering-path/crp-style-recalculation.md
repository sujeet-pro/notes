---
title: "Critical Rendering Path: Style Recalculation"
description: "How browsers resolve final CSS values for every element through rule indexing, right-to-left selector matching with Bloom filters, the CSS Cascade Level 5 algorithm, and value computation — plus optimization strategies to reduce recalc cost."
date: 2026-05-26
lastVerified: 2027-01-02
tags: [browser, rendering, performance, dom, css]
---
# Critical Rendering Path: Style Recalculation

Style recalculation works out the final value of every CSS property for the elements that need it. It runs once the [DOM](crp-dom-construction.md) and [CSSOM](crp-cssom-construction.md) exist, produces the `ComputedStyle` objects that [Layout](crp-layout.md) consumes, and is stage 2 of the [rendering pipeline](crp-rendering-pipeline-overview.md). In Chromium's Blink engine the work is led by `StyleResolver`, which leans on indexed rule sets, Bloom filters and invalidation sets to do as little of it as possible.

```mermaid
%% Diagram: Style Recalculation pipeline (Blink StyleResolver)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph inputs["Inputs"]
        direction TB
        DOM[DOM Tree]
        CSSOM[CSSOM Tree]
    end

    subgraph engine["Style Engine - Blink StyleResolver"]
        direction TB
        RI["Rule Indexing<br/>RuleSet partitions by ID, class, tag"]
        SM["Selector Matching<br/>Right-to-left + Bloom rejection"]
        CA["Cascade Algorithm<br/>Origin > Layer > Specificity > Order"]
        VC["Value Computation<br/>Relative units, inherit, currentcolor"]
        RI --> SM --> CA --> VC
    end

    subgraph output["Output"]
        direction TB
        CS["ComputedStyle per Element<br/>immutable after kStyleClean"]
        Layout["Layout Stage"]
        CS --> Layout
    end

    DOM --> RI
    CSSOM --> RI
    VC --> CS
```

*Rules are indexed, matched right to left, resolved by the cascade and turned into computed values. Layout reads the result.*

## Mental model

Four steps, in order:

1. **Index rules by rightmost selector** — Engines partition stylesheets into hash maps keyed by ID, class, and tag. This lets the matcher skip irrelevant rules entirely.
2. **Match selectors right-to-left** — Starting from the key selector (rightmost) and walking ancestors. Bloom filters enable fast rejection of impossible ancestor chains.
3. **Resolve conflicts via the Cascade** — Origin, encapsulation context, `!important`, layers, specificity, then source order. CSS Cascade Level 5 added `@layer` for explicit precedence control.
4. **Compute values**: resolve relative units such as `rem` and `vh`, and keywords such as `inherit` and `initial`. Percentages that depend on layout wait until later.

The cost scales with: (number of elements needing recalc) × (number of rules to consider per element) × (cascade complexity). Minimizing each factor is the optimization target.

## A pipeline stage of its own

Older browser documentation merged style computation with layout under the term **Render Tree construction**. Modern Chromium ([RenderingNG/BlinkNG](https://developer.chrome.com/docs/chromium/blinkng)) treats Style Recalculation as a discrete pipeline phase with strict lifecycle invariants. Under BlinkNG the `ComputedStyle` for an element reaches its final value during the style phase and is immutable thereafter — code paths that previously mutated it during layout were systematically refactored out.[^blinkng]

> **Why it matters:** before BlinkNG, mutating `ComputedStyle` after the style phase made it hard to reason about when style data was finalized and blocked features that depend on a strict style → layout → paint ordering, including [container queries](https://developer.chrome.com/blog/has-with-cq-m105) and [`@scope`](https://developer.chrome.com/docs/css-ui/at-scope).

Blink tracks the phase through [`DocumentLifecycle`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/dom/document_lifecycle.h): style is computed during `kInStyleRecalc` and is considered final once the lifecycle reaches `kStyleClean`. A `ComputedStyle` is not edited in place; Blink builds a new one through `ComputedStyleBuilder`.

[^blinkng]: Chrome for Developers, [RenderingNG deep-dive: BlinkNG](https://developer.chrome.com/docs/chromium/blinkng), section "Project Squad: Pipelining the style phase".

## How styles are computed

### 1. Rule Indexing

Before any matching occurs, the engine compiles and indexes all active stylesheets. In Blink, the `RuleSet` object partitions rules by their **rightmost compound selector** (the "key selector"):

- Rules ending in `#header` go into the `IdRules` map under key `"header"`
- Rules ending in `.nav-link` go into the `ClassRules` map under key `"nav-link"`
- Rules ending in `div` go into the `TagRules` map

This indexing happens via `FindBestBucketAndAdd()` during stylesheet parsing. When matching an element, the engine only considers rules from the relevant buckets—not the entire stylesheet.

**Design rationale:** Examining every rule for every element is O(elements × rules). Indexing reduces this to O(elements × relevant-rules), where relevant-rules is typically orders of magnitude smaller for well-structured CSS.

### 2. Selector Matching

The engine evaluates selectors **right to left**, starting from the key selector and walking up the ancestor chain.

> "A selector represents a particular pattern of element(s) in a tree structure." — [W3C Selectors Level 4](https://www.w3.org/TR/selectors-4/)

**Why right-to-left?** Consider `.container .nav .item`:

- **Left-to-right:** Find all `.container` elements, then check if any descendant is `.nav`, then `.item`. Requires traversing down potentially huge subtrees.
- **Right-to-left:** Find all `.item` elements (the key selector), then verify ancestors include `.nav` and `.container`. Most elements fail the key selector immediately—no ancestor traversal needed.

The rightmost selector acts as a filter. Since most rules don't match most elements, failing fast on the key selector avoids expensive ancestor walks.

#### Bloom Filters for Ancestor Matching

When a selector does require ancestor verification (descendant or child combinators), Blink consults a **Bloom-style ancestor filter** to fast-reject impossible matches before any ancestor walk. The implementation lives in [`SelectorFilter`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/css/selector_filter.h): a bitset filter, essentially a Bloom filter with only one hash function for cheaper lookups.

The Bloom filter is a probabilistic membership structure:

- **False positives are possible** — it may say "could be present" when it isn't.
- **False negatives are impossible** — if it says "not present," that is definitive.

A plain Bloom filter cannot remove entries. `SelectorFilter` records which bits each ancestor newly set, so it can add identifiers when it descends into a subtree and clear exactly those bits on backtrack, keeping the filter tight against the current ancestor chain instead of accumulating noise from siblings.

**Mechanism.** As the engine traverses the DOM, it pushes each ancestor's IDs, classes, and tag name into the filter. For a selector like `.container .nav .item`, when matching an `.item` element the engine first probes the filter for `.nav` and `.container`. If either probe returns "not present," the rule is rejected immediately — no parent-pointer walk required.

```mermaid
%% Diagram: Right-to-left selector matching with Bloom-filter rejection
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    start(["Element needs style"]) --> bucket["Look up rule buckets<br/>by ID, class, tag of element"]
    bucket --> rule{"Rule has<br/>ancestor combinator?"}
    rule -- "No" --> match["Compound match on element only"]
    match --> apply["Add matched declarations"]

    rule -- "Yes" --> bloom{"SelectorFilter Bloom<br/>holds all required<br/>ancestor IDs/classes/tags?"}
    bloom -- "Definitely no" --> reject["Reject rule<br/>no ancestor walk"]
    bloom -- "Maybe yes" --> walk["Walk ancestor chain<br/>to verify exact match"]
    walk -- "Match" --> apply
    walk -- "No match" --> reject

    apply --> next{"More candidate<br/>rules in buckets?"}
    reject --> next
    next -- "Yes" --> rule
    next -- "No" --> done(["Hand off to Cascade"])
```

*For each candidate rule, Blink probes the SelectorFilter; only ancestor combinators that survive the probe trigger the full ancestor walk.*

> "My view is that authors should not need to worry about optimizing selectors (and from what I see, they generally don't), that should be the job of the engine." — Antti Koivisto, on his WebKit selector-matching work (including the ancestor filter), quoted in [CSS Selector Performance has changed (for the better)](https://calendar.perfplanet.com/2011/css-selector-performance-has-changed-for-the-better/).

**Trade-off:** deep trees with many distinct IDs and classes fill the filter and raise the false-positive rate, and larger stylesheets mean more rules to probe. The filter accelerates rejection but every "maybe" still costs an exact ancestor traversal, so simpler key selectors and shorter combinator chains keep the win.

### 3. The Cascade Algorithm

When multiple declarations target the same property on the same element, the [CSS Cascade Level 5](https://www.w3.org/TR/css-cascade-5/#cascade-sort) algorithm picks a single winner by walking these criteria in descending priority. Each step is total-order; ties drop to the next step.

| Priority | Criterion                   | Resolution                                                                                              |
| -------- | --------------------------- | ------------------------------------------------------------------------------------------------------- |
| 1        | **Origin & Importance**     | Transition > `!important` UA > `!important` user > `!important` author > Animation > author > user > UA |
| 2        | **Encapsulation Context**   | For normal rules, outer (less encapsulated) context wins. For `!important`, inner context wins.         |
| 3        | **Element-Attached Styles** | Inline `style="..."` beats rule-based declarations of the same origin                                   |
| 4        | **Cascade Layers**          | For normal rules, later layers (and unlayered) win. For `!important`, earlier layers win.               |
| 5        | **Specificity**             | ID count → class/attribute/pseudo-class count → type/pseudo-element count                               |
| 6        | **Source Order**            | Last declaration in tree order wins                                                                     |

[Cascade Level 6](https://drafts.csswg.org/css-cascade-6/#cascade-sort) adds one more step for `@scope`: **scope proximity**, applied between specificity and source order.

#### Cascade Layers (`@layer`)

CSS Cascade Level 5 introduced `@layer` for explicit precedence control independent of specificity. Layers are ordered by first declaration:

```css
/* Layer order: reset < base < components < utilities */
/* Unlayered styles form an implicit final layer with highest normal priority */
@layer reset, base, components, utilities;

@layer reset {
  * {
    margin: 0;
    box-sizing: border-box;
  }
}

@layer components {
  .btn {
    padding: 8px 16px;
  } /* Lower precedence than unlayered */
}

/* Unlayered: wins over all layers for normal declarations */
.btn-override {
  padding: 12px 24px;
}
```

**Key inversion for `!important`:** For normal declarations, later layers win. For `!important` declarations, **earlier layers win**. This lets foundational layers (resets) use `!important` to enforce invariants without being overridden by component layers.

### 4. Value Computation

After cascade resolution, the engine computes absolute values. This involves:

- **Resolving relative units:** `2rem` → `32px` (if root font-size is 16px)
- **Resolving percentages:** `width: 50%` → computed value remains `50%`; the used value (after layout) becomes pixels
- **Applying keywords:** `inherit` copies parent's computed value; `initial` uses the property's initial value
- **Handling `currentcolor`:** The computed value stays the keyword `currentcolor`; it resolves to the element's `color` at used-value time

**Computed vs. Used vs. Resolved Values:**

| Value Type   | When Determined                   | Example                                                           |
| ------------ | --------------------------------- | ----------------------------------------------------------------- |
| **Computed** | After cascade, before layout      | `width: 50%` stays `50%`                                          |
| **Used**     | After layout                      | `width: 50%` becomes `400px`                                      |
| **Resolved** | What `getComputedStyle()` returns | Returns used value for dimensions if rendered; computed otherwise |

The CSSOM spec notes: "The concept of 'computed value' changed between revisions of CSS while the implementation of `getComputedStyle()` had to remain the same for compatibility." This is why `getComputedStyle()` returns **resolved values**, not strictly computed values.

## Keeping recalculation cheap

### Invalidation

When DOM changes (element added/removed, class toggled, attribute modified), the engine must determine which elements need style recalculation. Blink uses **InvalidationSets** to minimise this scope, as documented in [CSS Style Invalidation in Blink](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/css/style-invalidation.md).[^style-invalidation]

**How InvalidationSets work:**

1. During stylesheet compilation, every selector is analysed and recorded in a `RuleFeatureSet`. The rule `.c1 div.c2 { color: red }` produces a descendant invalidation set: "if `.c1` is added or removed on an ancestor, invalidate descendants matching `div.c2`."
2. DOM changes call into `StyleEngine::*ChangedForElement` (e.g. `ClassChangedForElement`), which routes to `PendingInvalidations::ScheduleInvalidationSetsForNode`. That call either marks the node with `SetNeedsStyleRecalc(kLocalStyleChange | kSubtreeStyleChange)` for an immediate hit, or appends pending sets to `PendingInvalidationsMap`.
3. When style is about to be read (typically `Document::UpdateStyleAndLayoutTree` ahead of the next frame), `StyleInvalidator::Invalidate` walks the tree depth-first and applies the pending sets to descendants whose IDs / classes / tags match.
4. Only nodes that end up dirty re-enter style recalculation; everything else reuses the cached `ComputedStyle`.

**Sibling and `:has()` propagation are separate paths.** Sibling invalidation (for `+`/`~` combinators) is documented in a separate Blink design doc and operates forward along the sibling chain; for `:has()`, Blink instead stores per-element bits in [`HasInvalidationFlags`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/dom/has_invalidation_flags.h) so it can decide whether a descendant mutation needs to bubble up to an ancestor at all (covered below).[^has-invalidation]

```mermaid
%% Diagram: InvalidationSet propagation in Blink
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    mut["DOM mutation<br/>class / attr / state change"] --> rfs["RuleFeatureSet lookup<br/>built from style rules"]
    rfs --> kind{"Self vs descendant<br/>criterion?"}

    kind -- "Self only" --> direct["SetNeedsStyleRecalc<br/>kLocalStyleChange"]
    kind -- "Descendant" --> pend["PendingInvalidationsMap<br/>append descendant set"]
    kind -- "Sibling +/~" --> sib["Sibling InvalidationSet<br/>schedule on later siblings"]
    kind -- "Has ancestor" --> hasflag["Probe HasInvalidationFlags<br/>walk up only when flag set"]

    pend --> read["Style about to be read"]
    sib  --> read
    hasflag --> read
    direct --> read

    read --> dfs["StyleInvalidator::Invalidate<br/>depth-first traversal"]
    dfs --> mark["Mark matching nodes dirty"]
    mark --> recalc["Recalc only dirty subtrees<br/>rest reuse cached ComputedStyle"]
```

*DOM mutations are translated into immediate invalidations or pending descendant / sibling / :has() sets, then applied depth-first before the next style read.*

**Design rationale:** Invalidating everything on every change is correct but expensive. InvalidationSets accept some over-invalidation (marking elements that didn't actually change) to avoid the cost of precise dependency tracking — the doc is explicit that they "err on the side of correctness."

[^style-invalidation]: Chromium, [`third_party/blink/renderer/core/css/style-invalidation.md`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/css/style-invalidation.md). The companion [`style-calculation.md`](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/css/style-calculation.md) explains how `ScopedStyleResolver` and `RuleSet` compile and index the rules that invalidation sets are derived from.
[^has-invalidation]: Byungwoo Lee (Igalia, Blink team), [How Blink invalidates styles when `:has()` in use?](https://blogs.igalia.com/blee/posts/2023/05/31/how-blink-invalidates-styles-when-has-in-use.html), 2023-05-31.

### The matched properties cache

Blink's `MatchedPropertiesCache` (MPC) avoids applying the same declarations twice. It is keyed on the set of declaration blocks that matched an element. On a hit, Blink can reuse the computed result, provided the parent's inherited values (custom properties included) are compatible. Lists, tables and repeated components benefit most.

Matching the same rules is not always enough. Blink [refuses to cache](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/css/resolver/matched_properties_cache.cc) results that depend on something about the element itself, such as `attr()`, `sibling-index()`, anchor functions, container-relative units or a non-default `zoom`.

### Selector cost

> "Roughly half of the time used in Blink (the rendering engine used in Chromium and derived browsers) to calculate the computed style for an element is used to match selectors, and the other half is used to construct the computed style representation from the matched rules." — Rune Lillesveen (then at Opera), quoted in [web.dev: Reduce the scope and complexity of style calculations](https://web.dev/articles/reduce-the-scope-and-complexity-of-style-calculations).

Selector cost depends on:

| Factor                       | Impact                                                          | Example                 |
| ---------------------------- | --------------------------------------------------------------- | ----------------------- |
| **Key selector specificity** | Classes/IDs are O(1) lookup; universal/tag are broader          | `.nav-link` vs `a`      |
| **Combinator chain length**  | Each combinator requires ancestor/sibling traversal             | `.a .b .c .d`           |
| **Attribute selectors**      | `[attr]` is fast; `[attr*="value"]` requires string scanning    | `[class*="icon-"]`      |
| **Pseudo-classes**           | `:nth-child()` requires sibling counting; `:has()` is expensive | `:nth-last-child(-n+1)` |

**Production measurement:** Edge DevTools (109+) includes **Selector Stats** showing elapsed time, match attempts, and match count per selector. Use this to identify expensive selectors rather than guessing.

#### `:has()` invalidation cost

`:has()` (CSS [Selectors Level 4 §4.5](https://www.w3.org/TR/selectors-4/#relational)) inverts the usual matching direction — a descendant change can affect an ancestor's style — which would naively force the engine to walk every mutation up the DOM. Blink avoids that with two pieces of pre-computed metadata, set when stylesheets are compiled:

- **`HasInvalidationFlags` bits** stored on every `Element` (e.g. `AffectedBySubjectHas`, `AncestorsOrAncestorSiblingsAffectedByHas`, `SiblingsAffectedByHas`). If no relevant bit is set on the mutated element or its neighbourhood (ancestors, siblings), no upward walk happens at all.
- **Per-class / per-attribute filters** derived from the `:has()` argument: a mutation only triggers `:has()` re-evaluation if the changed identifier appears inside some `:has(...)` selector that the document actually uses.

The combined effect: on a page that does not use `:has()`, the cost is zero; on a page that does, only mutations that touch identifiers referenced inside a `:has()` argument bubble up, and only along ancestor chains whose flags say a `:has()` subject sits above them.[^has-invalidation]

> [!WARNING]
> The cost still scales with the **size of the `:has()` argument**. Web Platform Tests' [`has-complexity.html`](https://github.com/web-platform-tests/wpt/blob/master/css/selectors/invalidation/has-complexity.html) explicitly stress-tests deep `:has(...)` arguments. Prefer `:has(.flag)` over `:has(.parent .child + .other)`, and prefer narrow class arguments over broad attribute selectors.

#### Container query cost

Container queries (originally drafted in [CSS Containment Level 3](https://www.w3.org/TR/css-contain-3/), now folded into [CSS Conditional Rules Module Level 5](https://drafts.csswg.org/css-conditional-5/)) introduce a second axis the engine must evaluate during recalc: `@container` rules whose match depends on an ancestor's resolved size or style. The `container-type` property is the explicit opt-in; for size queries it applies **size and style containment** and establishes an independent formatting context (the current spec no longer adds layout containment). Without size containment, a child changing size could resize its parent and trigger an infinite query/layout loop, so containment is a correctness requirement, not just a hint.[^container-queries]

Two concrete cost implications:

- **Scoped evaluation.** An `@container` rule is evaluated against the nearest ancestor with a suitable `container-type` (and matching `container-name`, if given). Blink [stores each query's result](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/css/container_query_evaluator.cc), so a size change that flips none of them does not restyle for the query itself. Container-relative units are the exception, since their values follow the size.
- **Forced style/layout interleaving.** Because container size depends on layout but feeds back into style, Chromium runs an interleaved style → layout pass for any subtree whose container size has changed. Deep `container-type: size` chains amplify that cost; `container-type: inline-size` is cheaper because only the inline axis participates.

> [!TIP]
> Prefer `container-type: inline-size` and a single `container-name` per logical component. Putting `container-type: size` on a generic wrapper forces the engine into block-axis containment for every descendant query, which is rarely what you want.

### Parallel style recalculation in Stylo

Style computation parallelises well, as long as parents are styled before their children. Stylo, the Servo engine that became Firefox's CSS engine in 2017 (project name *Quantum CSS*), exploits that with three techniques, described in [Inside a super fast CSS engine: Quantum CSS](https://hacks.mozilla.org/2017/08/inside-a-super-fast-css-engine-quantum-css-aka-stylo/):

- **Parallel pre-order traversal.** The DOM tree is split into work units and dispatched onto a [`rayon`](https://docs.rs/rayon) work-stealing thread pool — idle cores steal subtrees from busy cores' queues, so uneven trees don't serialize on a single hot branch.
- **Rule tree.** Selector match results for an element are recorded as a path in a shared trie keyed on (rule, specificity). On restyle, an element whose ancestor changed in a way that cannot affect rule matching keeps its existing path and skips selector matching entirely.
- **Style sharing cache.** Sibling-like elements with the same id/class/inline-style and the same parent computed-style pointer reuse one another's `ComputedStyle`. Stylo's variant additionally records a bit-vector of "weird selector" probes (e.g. `:nth-child`) so it does not have to give up the way Blink/WebKit historically did.

Blink does not parallelise the traversal. It removed its own style sharing cache (the Quantum CSS article mentions this) and relies on the matched properties cache and on sharing data between `ComputedStyle` objects.

```mermaid
%% Diagram: Stylo / Quantum CSS parallel style recalc with work stealing
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    root["DOM root<br/>pre-order traversal"] --> split["Split children into work units<br/>rayon work-stealing scheduler"]

    subgraph workers["Worker pool (one per core)"]
        direction LR
        w1["Worker 1<br/>subtree A"]
        w2["Worker 2<br/>subtree B"]
        w3["Worker 3<br/>subtree C"]
        w4["Worker 4<br/>idle - steals"]
    end

    split --> w1
    split --> w2
    split --> w3
    split --> w4

    w1 --> ssc["Style sharing cache<br/>same rules + parent style?"]
    w2 --> ssc
    w3 --> ssc
    w4 --> ssc

    ssc -- "hit" --> reuse["Reuse ComputedStyle<br/>share style structs"]
    ssc -- "miss" --> rt["Rule tree<br/>find or extend the matched-rule path"]
    rt --> compute["Compute final ComputedStyle<br/>for this element"]
    reuse --> done(["Element done<br/>yield work back to scheduler"])
    compute --> done
```

*Stylo splits the DOM into work units and dispatches them onto a rayon work-stealing pool; each worker consults the style sharing cache before falling back to the rule tree.*

### Style thrashing

Style Thrashing (also called *layout thrashing* or *forced synchronous layout*) occurs when JavaScript interleaves style reads (`getComputedStyle()`, `offsetWidth`, `getBoundingClientRect()`) with style writes (`element.style.width = ...`, class toggles), forcing the engine to synchronously flush pending style and layout each time a value is read:

```mermaid
%% Diagram: Layout thrashing - interleaved reads vs batched
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant JS as JavaScript
    participant Pending as Pending mutations
    participant Engine as Style + Layout

    Note over JS,Engine: BAD — interleaved read after write
    loop For each item N
        JS->>Engine: read offsetWidth
        Engine-->>JS: flushes pending styles + layout
        JS->>Pending: write item.style.width
    end

    Note over JS,Engine: GOOD — batch reads, then writes
    JS->>Engine: read offsetWidth once
    Engine-->>JS: single flush
    loop For each item N
        JS->>Pending: write item.style.width
    end
    Pending-->>Engine: flush at next frame boundary
```

*Each read after a write forces a synchronous flush of pending style and layout. Batching all reads first amortises the flush across N writes.*

```javascript title="style-thrashing.js"
const container = document.getElementById("container")
const items = document.querySelectorAll(".item")

// BAD: Interleaved Read/Write — forces recalc on every iteration
items.forEach((item) => {
  const width = container.offsetWidth // READ → Triggers Sync Recalc
  item.style.width = `${width}px` // WRITE → Invalidates styles
})

// GOOD: Batch Reads, then Batch Writes
const width = container.offsetWidth // Single READ
items.forEach((item) => {
  item.style.width = `${width}px` // WRITE (batched)
})
```

**Why it's expensive:** Each read after a write forces the engine to flush pending style changes to return accurate values. With N items, the bad pattern causes N recalculations; the good pattern causes 1.

### Measuring style recalculation

**Chrome/Edge DevTools:**

1. Open the **Performance** panel and click the **Capture settings** (gear) icon.
2. Tick **Enable CSS selector stats (slow)** — available in [Microsoft Edge 109+](https://learn.microsoft.com/en-us/microsoft-edge/devtools/performance/selector-stats) and Chrome DevTools.[^selector-stats-chrome]
3. Record an interaction; the purple **Recalculate Style** events now expose a **Selector Stats** tab in the bottom pane with elapsed time, match attempts, fast-reject count, and match count per selector.

[^selector-stats-chrome]: Chrome DevTools, [Analyze CSS selector performance during Recalculate Style events](https://developer.chrome.com/docs/devtools/performance/selector-stats). The Chrome implementation is upstreamed from Microsoft's original Edge work.

**Long Animation Frames (LoAF) API:** For production monitoring, the [`PerformanceLongAnimationFrameTiming`](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceLongAnimationFrameTiming) entry exposes `styleAndLayoutStart` (when the engine began the end-of-frame style + layout pass) and per-script `forcedStyleAndLayoutDuration` (time a script spent forcing synchronous style/layout from `getBoundingClientRect`, `offsetWidth`, etc.). The [`web-vitals`](https://github.com/GoogleChrome/web-vitals) library exposes these on its INP attribution entries (`longAnimationFrameEntries`, `totalStyleAndLayoutDuration`), so you can attribute slow interactions to either end-of-frame recalc or specific script-induced thrashing in the field.

**A worked example:** the Edge DevTools team's [photo gallery demo](https://microsoftedge.github.io/Demos/photo-gallery/) shows off Selector Stats, and the team's [write-up](https://blogs.windows.com/msedgedev/2023/01/17/the-truth-about-css-selector-performance/) shows a `Recalculate Style` block on that demo dropping from almost a second to around 300 ms (with CPU throttling) after the slowest selectors are rewritten. Reproduce the trace yourself before quoting numbers — the absolute values depend on hardware, viewport, and Chromium version.

## Practical takeaways

1. **Use class-based key selectors** and keep chains short. That makes indexing and fast rejection work for you.
2. **Keep `:has()` arguments tight** and set `container-type` deliberately, preferring `inline-size`.
3. **Batch reads before writes.** In the field, Long Animation Frames data shows which scripts still don't.
4. **Measure before optimising.** Selector Stats finds the expensive selectors; guessing mostly finds the ones you dislike.

The cascade is specified by the W3C. Everything else here (rule indexing, ancestor filters, invalidation sets, the caches) is an engine choice and can change between releases.

## References

- [W3C CSS Cascading and Inheritance Level 5](https://www.w3.org/TR/css-cascade-5/) — authoritative cascade algorithm and `@layer` semantics.
- [W3C Selectors Level 4](https://www.w3.org/TR/selectors-4/) — selector syntax, specificity, `:has()` definition.
- [W3C CSSOM](https://www.w3.org/TR/cssom-1/) — resolved / computed / used value definitions.
- [W3C CSS Containment Module Level 3](https://www.w3.org/TR/css-contain-3/) and [CSS Conditional Rules Module Level 5 (Editor's Draft)](https://drafts.csswg.org/css-conditional-5/) — container queries and `container-type`.
- [Chromium: CSS Style Calculation in Blink](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/css/style-calculation.md) — `RuleSet`, `ScopedStyleResolver`, `SelectorChecker`.
- [Chromium: CSS Style Invalidation in Blink](https://chromium.googlesource.com/chromium/src/+/HEAD/third_party/blink/renderer/core/css/style-invalidation.md) — `RuleFeatureSet`, `PendingInvalidationsMap`, `StyleInvalidator`.
- [Chrome for Developers: BlinkNG](https://developer.chrome.com/docs/chromium/blinkng) — rendering pipeline architecture and immutable `ComputedStyle`.
- [Mozilla Hacks: Inside a super fast CSS engine — Quantum CSS (Stylo)](https://hacks.mozilla.org/2017/08/inside-a-super-fast-css-engine-quantum-css-aka-stylo/) — parallel pre-order traversal, rule tree, style sharing cache.
- [Servo Book: Style*](https://book.servo.org/design-documentation/style.html) and [Servo wiki: Layout Overview](https://github.com/servo/servo/wiki/Layout-Overview) — Stylo design notes.
- [Igalia / Byungwoo Lee: How Blink invalidates styles when `:has()` in use?](https://blogs.igalia.com/blee/posts/2023/05/31/how-blink-invalidates-styles-when-has-in-use.html) — `HasInvalidationFlags` mechanics.
- [Microsoft Edge Blog: The Truth About CSS Selector Performance](https://blogs.windows.com/msedgedev/2023/01/17/the-truth-about-css-selector-performance/) — modern selector benchmarks and Selector Stats.
- [Chrome DevTools: Analyze CSS selector performance during Recalculate Style events](https://developer.chrome.com/docs/devtools/performance/selector-stats) — Selector Stats workflow.
- [web.dev: Reduce the scope and complexity of style calculations](https://web.dev/articles/reduce-the-scope-and-complexity-of-style-calculations) — practical optimisation guidance.
- [Performance Calendar: CSS Selector Performance Has Changed](https://calendar.perfplanet.com/2011/css-selector-performance-has-changed-for-the-better/) — WebKit's ancestor filter and other selector-matching optimisations, as of 2011.

[^container-queries]: Miriam Suzanne et al., [CSS Conditional Rules Module Level 5](https://drafts.csswg.org/css-conditional-5/) (Editor's Draft) and [CSS Containment Module Level 3](https://www.w3.org/TR/css-contain-3/). Chrome for Developers, [Container queries begin to land in stable browsers while the polyfill gets a big update](https://developer.chrome.com/blog/cq-polyfill), gives background on container query support.
