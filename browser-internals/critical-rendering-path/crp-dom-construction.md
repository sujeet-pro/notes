---
title: "Critical Rendering Path: DOM Construction"
description: "How the HTML parser's state machine builds the DOM tree, how it recovers from bad markup, and how scripts, stylesheets and the preload scanner decide how fast that happens."
date: 2023-08-07
lastVerified: 2027-01-02
tags: [browser, rendering, performance, dom, css]
---
# Critical Rendering Path: DOM Construction

How browsers parse HTML bytes into a Document Object Model (DOM) tree, why JavaScript loading strategies dictate performance, and how the preload scanner mitigates the cost of parser-blocking resources. This is the first construction stage of the [Critical Rendering Path](crp-rendering-pipeline-overview.md) series; the parallel CSS pipeline is covered in [CRP: CSSOM Construction](crp-cssom-construction.md).

```mermaid
%% Diagram: HTML parsing pipeline — bytes through tokenizer + tree construction to DOM, with preload scanner running in parallel
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Bytes["HTML bytes<br/>(stream)"]
    Tok["Tokenizer<br/>80+ states<br/>6 classic token types"]
    Tree["Tree construction<br/>21 insertion modes<br/>+ error recovery"]
    DOM["DOM tree"]
    PS["Preload scanner<br/>(lookahead)"]

    Bytes --> Tok --> Tree --> DOM
    Bytes -. "scan ahead<br/>link/script/img" .-> PS
```

*The HTML parsing pipeline: bytes flow through an 80+ state tokenizer into tree construction, which uses insertion modes and error recovery to build the DOM. The preload scanner runs ahead of the parser to discover resources early.*

## Abstract

The HTML parser is a **state machine with error recovery**—not a traditional parser that rejects malformed input. This design choice, mandated by the HTML5 specification, ensures every document produces a DOM tree regardless of syntax errors.

**Core mental model:**

- **Two parsers, one goal**: The primary parser builds the DOM sequentially; the preload scanner races ahead to discover resources while the primary parser is blocked on scripts.
- **Scripts block because they can write**: `document.write()` can inject content into the token stream mid-parse, forcing synchronous execution. Modern attributes (`defer`, `async`, `type="module"`) opt out of this legacy behavior.
- **CSS blocks scripts, not parsing**: The parser continues building the DOM while CSS loads, but script execution waits for CSSOM completion because scripts may query computed styles.

**The blocking chain:**

```mermaid
%% Diagram: Script and CSS blocking chain during HTML parsing
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant P as HTML Parser
    participant N as Network
    participant CSS as CSS / CSSOM
    participant JS as JS Engine

    P->>P: Parse <head>
    P->>N: Request stylesheet
    P->>P: Continue parsing (CSS does not block parser)
    P->>P: Encounter <script src="app.js">
    Note over P: Parser pauses
    P->>N: Request app.js
    N-->>P: app.js bytes
    Note over P,JS: Script ready, but CSSOM not complete
    N-->>CSS: stylesheet bytes
    CSS-->>CSS: Build CSSOM
    CSS-->>JS: CSSOM ready
    JS->>JS: Execute app.js
    Note over JS: May call getComputedStyle()<br/>or document.write()
    JS-->>P: Execution complete
    P->>P: Resume parsing
```

*The script-and-CSS blocking chain: an external script downloads in parallel with stylesheets but cannot execute until the CSSOM is ready, and the parser cannot resume until the script returns.*

The preload scanner exists because this chain is expensive; it is covered [below](#the-preload-scanner).

## The Parsing Pipeline

The HTML parser transforms raw bytes into a DOM tree. At a high level this follows four conceptual steps—**Conversion** (decoding raw bytes from disk or network into characters using the file's encoding, such as UTF-8), **Tokenizing** (matching character strings against HTML5 rules to emit tokens), **Lexing** (converting emitted tokens into node objects with properties and rules), and **DOM construction** (linking those objects into a parent-child tree)—implemented in the [WHATWG HTML specification](https://html.spec.whatwg.org/multipage/parsing.html) across two primary stages:

### Stage 1: Tokenization

The tokenizer is a state machine with **84 distinct states** in the current Living Standard (the processing-instruction states were added in 2026) ([§13.2.5 — Tokenization](https://html.spec.whatwg.org/multipage/parsing.html#tokenization)) that processes the input character stream and emits tokens. Key state categories:

| State Category           | Purpose                      | Example Transitions                      |
| ------------------------ | ---------------------------- | ---------------------------------------- |
| **Data states**          | Normal content parsing       | Data → Tag Open → Tag Name               |
| **Tag parsing**          | Element recognition          | `<` triggers Tag Open state              |
| **Attribute handling**   | Name/value extraction        | Attribute Name → Before Attribute Value  |
| **Script data**          | Special script content rules | Handles `</script>` detection in strings |
| **RCDATA / RAWTEXT**     | Title, textarea, style, xmp  | Tags treated as text until matching end  |
| **Character references** | Entity decoding              | `&amp;` → `&`                            |

The tokenizer emits **six classic token types**: DOCTYPE, start tag, end tag, comment, character, and end-of-file, plus the processing-instruction token added in 2026 ([§13.2.5 — Tokenization](https://html.spec.whatwg.org/multipage/parsing.html#tokenization)). Tokens are passed one-by-one to tree construction; tree construction may switch the tokenizer back into a different state (for example, the tree builder flips the tokenizer into `script data` when it sees a `<script>` start tag), which is why HTML tokenization is **not** a context-free state machine ([§13.2.6.2 — Parsing elements that contain only text](https://html.spec.whatwg.org/multipage/parsing.html#parsing-elements-that-contain-only-text)).

### Stage 2: Tree Construction

Tree construction uses **insertion modes** to determine how each token modifies the DOM. The [WHATWG specification §13.2.4.1](https://html.spec.whatwg.org/multipage/parsing.html#the-insertion-mode) defines **21 insertion modes**. (The former `in select` and `in select in table` modes were removed when `<select>` parsing was relaxed for customizable `<select>`.)

| Phase            | Modes                                                                                                              |
| ---------------- | ------------------------------------------------------------------------------------------------------------------ |
| Document prolog  | `initial`, `before html`, `before head`, `in head`, `in head noscript`, `after head`                               |
| Body content     | `in body`, `text`                                                                                                  |
| Tables           | `in table`, `in table text`, `in caption`, `in column group`, `in table body`, `in row`, `in cell`                 |
| Templates        | `in template`                                                                                                      |
| Document epilog  | `after body`, `in frameset`, `after frameset`, `after after body`, `after after frameset`                          |

A separate set of rules applies inside SVG and MathML subtrees ([§13.2.6.5 — The rules for parsing tokens in foreign content](https://html.spec.whatwg.org/multipage/parsing.html#parsing-main-inforeign)).

The key pieces of mutable parser state are ([§13.2.4 — Parse state](https://html.spec.whatwg.org/multipage/parsing.html#the-insertion-mode)):

1. **Insertion mode** — the current state-machine state.
2. **Original insertion mode** — saved when entering `text` mode so the parser knows where to return.
3. **Stack of open elements** — the current nesting context; `current node` is the top of this stack.
4. **List of active formatting elements** — drives the adoption agency algorithm for `<b>`, `<i>`, `<a>` across misnested tags.
5. **Stack of template insertion modes** — pushed/popped on entering/leaving each `<template>`.

```mermaid
%% Diagram: HTML5 tree-construction insertion modes (selected transitions)
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    direction TB
    [*] --> initial
    initial --> before_html : DOCTYPE
    before_html --> before_head : html start tag
    before_head --> in_head : head start tag
    in_head --> in_head_noscript : noscript start tag
    in_head_noscript --> in_head : noscript end tag
    in_head --> after_head : head end tag
    after_head --> in_body : body start tag

    in_body --> in_table : table start tag
    in_table --> in_caption : caption
    in_table --> in_column_group : colgroup
    in_table --> in_table_body : tbody/thead/tfoot
    in_table_body --> in_row : tr
    in_row --> in_cell : td/th
    in_cell --> in_row : end of cell
    in_row --> in_table_body : end of row
    in_table_body --> in_table : end of section
    in_table --> in_body : table end tag

    in_body --> in_template : template start tag
    in_template --> in_body : template end tag

    in_body --> in_foreign_content : svg/math start tag
    in_foreign_content --> in_body : leave foreign root

    in_body --> after_body : body end tag
    after_body --> after_after_body : html end tag
    after_after_body --> [*] : EOF

    in_body --> in_frameset : frameset start tag
    in_frameset --> after_frameset : frameset end tag
    after_frameset --> after_after_frameset : html end tag
    after_after_frameset --> [*] : EOF

    note right of in_body
        text and most flow content
        live here; unhandled tokens
        fall back to in body rules.
    end note
```

*Selected transitions across the 21 HTML insertion modes. Most flow content lives in `in body`; structural contexts like tables and templates switch the parser into purpose-built sub-machines that have their own insertion rules.*

For example, this document:

```html
<!doctype html>
<html>
  <head>
    <link href="app.css" rel="stylesheet" />
  </head>
  <body>
    <p>Ship <em>small</em> pages.</p>
  </body>
</html>
```

becomes this tree (whitespace-only text nodes left out):

```mermaid
%% Diagram: DOM tree constructed from the HTML snippet above
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Doc["Document"] --> HTML["html"]
    HTML --> Head["head"] --> Link["link (rel=stylesheet)"]
    HTML --> Body["body"] --> P["p"]
    P --> T1["text: 'Ship '"]
    P --> Em["em"] --> T2["text: 'small'"]
    P --> T3["text: ' pages.'"]
```

*Every element and run of text becomes a node; nesting in the markup becomes parent-child links.*

## HTML5 Error Recovery

Unlike XML parsers that reject malformed input, the HTML parser **always produces a DOM tree**. The specification defines exact error recovery behavior for every malformed pattern, ensuring consistent results across browsers.

### The Adoption Agency Algorithm

When formatting elements like `<b>` or `<i>` are improperly nested, the adoption agency algorithm restructures the DOM to match user intent:

```html
<!-- Input: misnested tags -->
<p>One <b>two <i>three</b> four</i> five</p>

<!-- Parsed result: algorithm "adopts" nodes to fix nesting -->
<p>One <b>two <i>three</i></b><i> four</i> five</p>
```

The [adoption agency algorithm](https://html.spec.whatwg.org/multipage/parsing.html#adoption-agency-algorithm) earns its name from the way nodes are "adopted" by new parents to produce a valid structure. The spec links to [Hixie's design notes](https://ln.hixie.ch/?start=1037910467&count=1) on the alternative approaches that were rejected.

### Foster Parenting

When content appears inside `<table>` where it's not allowed, the parser uses **foster parenting** to place it before the table:

```html
<!-- Input: text directly in table -->
<table>
  Some text
  <tr>
    <td>Cell</td>
  </tr>
</table>

<!-- Parsed result: text "fostered" before table -->
Some text
<table>
  <tbody>
    <tr>
      <td>Cell</td>
    </tr>
  </tbody>
</table>
```

The content is typically inserted into the table's parent, immediately before the table. This explains why stray text inside tables appears above them in the rendered output.

### Common Parse Errors

The specification defines [50+ named parse-error codes](https://html.spec.whatwg.org/multipage/parsing.html#parse-errors) for conformance checkers; user agents simply recover. Common scenarios:

| Error                       | Input                 | Recovery Behavior        |
| --------------------------- | --------------------- | ------------------------ |
| `duplicate-attribute`       | `<div id="a" id="b">` | Second attribute ignored |
| `end-tag-with-attributes`   | `</div class="x">`    | Attributes ignored       |
| `missing-end-tag-name`      | `</>`                 | Ignored entirely         |
| `unexpected-null-character` | `<div>\0</div>`       | NUL dropped in body text |

---

## Why Incremental Parsing Matters

Unlike [CSSOM construction](crp-cssom-construction.md), which is render-blocking and must complete before any paint, DOM construction is **streaming and incremental**. The browser starts building the tree as soon as bytes arrive and continues every time a new chunk lands. Three downstream optimizations depend on this:

- **Early resource discovery.** The preload scanner walks the byte stream ahead of tree construction to find `<link>`, `<script>`, and `<img>` resources well before the main parser reaches them.
- **Progressive rendering.** Once the parser has emitted enough of the tree to lay out an above-the-fold region, [style recalculation](crp-style-recalculation.md) and [layout](crp-layout.md) can run on that subtree without waiting for `</body>`.
- **Streaming HTML.** Chunked transfer encoding (or HTTP/2/3 framing) lets the server flush partial markup; the parser consumes each chunk into the same DOM tree without re-parsing earlier bytes. Frameworks that stream SSR (React 18 `renderToPipeableStream`, Next.js App Router, SvelteKit, Remix) lean on this directly.

The single thing that breaks incremental parsing is a parser-blocking script — and that is exactly why every loading-strategy decision in this article matters.

---

## Why JavaScript Blocks Parsing

By default, `<script>` tags block HTML parsing because scripts can modify the document during parsing via `document.write()` ([HTML spec §13.2.10.4 — Scripts that modify the page as it is being parsed](https://html.spec.whatwg.org/multipage/parsing.html#scripts-that-modify-the-page-as-it-is-being-parsed)). This legacy API injects content directly into the parser's input stream:

```html collapse={1-2,7-8}
<head>
  <script>
    // This writes tokens directly into the parser's input stream
    document.write('<link rel="stylesheet" href="injected.css">')
  </script>
</head>
```

Because the parser cannot predict what a script will write, it must pause, execute the script, then continue with any newly injected content. This is why scripts are **parser-blocking** by default.

### The Full Blocking Chain

1. HTML parser encounters a `<script>` tag
2. Parser pauses (cannot proceed—script might call `document.write()`)
3. Script downloads (if external)
4. If CSS is still loading, execution waits for CSSOM completion
5. Script executes (may inject content via `document.write()`)
6. Any written content is tokenized and processed
7. Parser resumes from where it paused

**Critical distinction**: CSS blocks JavaScript **execution**, not **download**. The browser fetches scripts in parallel but won't run them until pending stylesheets complete. This prevents scripts from reading incorrect computed styles via `getComputedStyle()`.

### Chrome's document.write() Intervention

> [!IMPORTANT]
> Since Chrome 55 (October 2016), Chrome blocks `document.write()`-injected scripts under specific conditions to protect users on slow connections. The intervention shipped for **2G** effective connection types; the original blog post flagged future expansion to slow 3G/Wi‑Fi as a possibility, not a shipped behavior.[^docwrite]

The intervention triggers when **all** of these conditions hold simultaneously:[^docwrite]

- User's effective connection type is 2G.
- Script is in the top-level document (not an iframe).
- Script is parser-blocking (no `async` / `defer`).
- Script is cross-site (different eTLD+1 from the page).
- Script is not already in the HTTP cache.
- The page load was not triggered by a reload (reload gestures suppress the intervention).

Chrome's 28-day, 1%-of-stable field trial on 2G users showed dramatic improvements: **10% more** page loads reached First Contentful Paint, the **mean time to FCP fell 21%** (over a second faster), and the **mean time to fully parsed dropped 38%** — nearly six seconds.[^docwrite]

**Recommendation:** Never use `document.write()` for loading scripts. Use `defer`, `async`, or DOM insertion methods (`appendChild`, `insertBefore`) instead.

---

## When CSS Blocks the Parser

CSS blocks rendering, not parsing: the cascade needs the whole rule set, so the browser waits rather than flash unstyled content (see [CSSOM Construction](crp-cssom-construction.md)). The parser only feels it through scripts.

CSS becomes parser-blocking whenever **any** script — external **or** inline — follows a pending stylesheet in the document. The HTML spec is explicit: a parser-inserted classic script that does not have `async` or `defer` set is blocked on every style sheet whose `<link>` element appeared earlier in the document, with the rules wired up under [HTML spec §13.2.6.4.8 — The "text" insertion mode (script handling)](https://html.spec.whatwg.org/multipage/parsing.html#parsing-main-incdata) and the per-script processing in [HTML spec §4.12.1 — The script element](https://html.spec.whatwg.org/multipage/scripting.html#the-script-element).

```html collapse={1}
<head>
  <link rel="stylesheet" href="styles.css" />
  <!-- Stylesheet is downloading... -->

  <script src="app.js"></script>
  <!-- Parser blocks here waiting for app.js AND styles.css -->

  <script>
    // Same blocking applies to inline scripts: this <script>
    // also waits for styles.css before executing, even though
    // there is nothing to download.
    document.body.classList.add("hydrated")
  </script>
</head>
```

The browser must wait for the stylesheet to finish so it can build a complete CSSOM **before** running the script, because the script might call `getComputedStyle()` or read layout-derived properties (`offsetWidth`, `getBoundingClientRect()`) whose values depend on the cascade ([CSSOM §extensions-to-the-window-interface](https://drafts.csswg.org/cssom/#extensions-to-the-window-interface)). Running the script against a partial CSSOM would return incorrect values and serialize layout bugs into application state.

The footgun: an inline script in `<head>` is often inserted "for free" by analytics snippets, A/B testing libraries, or CSP nonces, and it silently makes everything after it wait for every preceding stylesheet to arrive.

---

## JavaScript Loading Strategies

```mermaid
%% Diagram: defer vs async vs module execution timing relative to HTML parsing
%% Type: gantt
%%{init: {'htmlLabels': false}}%%
gantt
    title Script loading and execution relative to HTML parsing
    dateFormat X
    axisFormat %s

    section HTML parser
    Parse head            :p1, 0, 4
    Parse body            :p2, 4, 12
    DOMContentLoaded      :milestone, m1, 14, 0

    section Default script
    Download              :s1, 1, 5
    Execute (parser blocked) :crit, s2, 5, 7
    Parser resume         :milestone, s3, 7, 0

    section async script
    Download              :a1, 1, 7
    Execute when ready    :crit, a2, 7, 8

    section defer script
    Download              :d1, 1, 6
    Wait for parse end    :d2, 6, 12
    Execute in order      :d3, 12, 13

    section type=module
    Fetch module graph    :m2, 1, 9
    Wait for parse end    :m3, 9, 12
    Execute deferred      :m4, 12, 13
```

*Defer, async, and module timing relative to HTML parsing. Default scripts block; async interrupts whenever it lands; defer and modules wait until parsing is done and execute in document order.*

The semantics below are defined in [HTML spec §4.12.1 — The script element](https://html.spec.whatwg.org/multipage/scripting.html#the-script-element) (the `async`, `defer`, and `type` attributes) and in [§13.2.6.4.8 — The "text" insertion mode (script handling)](https://html.spec.whatwg.org/multipage/parsing.html#parsing-main-incdata).

### Default (Parser-Blocking)

```html
<script src="app.js"></script>
```

- Blocks HTML parsing until download and execution complete
- Preserves document order
- **Use for**: Legacy scripts that require `document.write()` (avoid if possible)

### Async

```html
<script src="analytics.js" async></script>
```

- Downloads in parallel with parsing
- Executes immediately upon download (interrupts parser briefly)
- **Order NOT preserved**—whichever script downloads first runs first
- **Use for**: Independent third-party scripts (analytics, ads, widgets)

**Edge case**: If an async script downloads before parsing reaches it, execution still interrupts the parser. This is why async scripts can cause unpredictable layout shifts if they modify the DOM.

### Defer

```html
<script src="app.js" defer></script>
```

- Downloads in parallel with parsing
- Executes after the DOM is fully parsed but before `DOMContentLoaded`
- **Order preserved**—scripts execute in document order regardless of download completion order
- **Use for**: Primary application scripts

**The DOMContentLoaded timing**: Deferred scripts execute in the gap between DOM completion and `DOMContentLoaded` firing. Event listeners for `DOMContentLoaded` will not run until all deferred scripts complete.

### Module Scripts

```html
<script type="module" src="app.js"></script>
```

- **Deferred by default** ([HTML spec — script type=module](https://html.spec.whatwg.org/multipage/scripting.html#attr-script-type)) — no need to add `defer`.
- Supports ES Module features: `import` / `export`, top-level `await`.
- Executes once per URL (singleton behavior) — importing the same module twice returns the same instance.
- **Strict mode always enabled** ([HTML spec — module scripts integration](https://html.spec.whatwg.org/multipage/webappapis.html#integration-with-the-javascript-module-system)).
- **CORS required** for cross-origin modules (unlike classic scripts).

Adding `async` to a module script makes it execute immediately when ready, like async classic scripts:

```html
<script type="module" async src="analytics-module.js"></script>
```

### Modulepreload

> [!NOTE]
> `<link rel="modulepreload">` reached [Baseline](https://web-platform-dx.github.io/web-features-explorer/features/modulepreload/) (newly available) on 2023-09-18 and became widely available in March 2026 — Chrome 66 (2018), Firefox 115 (2023), Safari 17 (2023).

`<link rel="modulepreload">` fetches an ES module and gets it ready to execute:

```html
<link rel="modulepreload" href="app.js" />
<link rel="modulepreload" href="utils.js" />
<script type="module" src="app.js"></script>
```

Unlike `rel="preload"`, modulepreload:

- **Can parse and compile** the module ahead of time (preload only caches bytes)
- **Uses correct credentials mode** (`same-origin` by default for modules)
- **Can optionally preload the dependency tree** (browser-dependent behavior)

**Best practice**: List all dependencies explicitly rather than relying on browser tree-walking, which varies by implementation.

### Summary Table

| Mode           | Parser Blocking | Order Preserved | When Executes         | Best For               |
| -------------- | --------------- | --------------- | --------------------- | ---------------------- |
| Default        | Yes             | Yes             | Immediately           | Legacy scripts (avoid) |
| `async`        | No              | No              | When downloaded       | Analytics, ads         |
| `defer`        | No              | Yes             | After DOM, before DCL | App scripts            |
| `module`       | No              | Yes             | After DOM, before DCL | Modern apps            |
| `module async` | No              | No              | When downloaded       | Independent ES modules |

### Choosing a Loading Strategy

```mermaid
%% Diagram: Decision tree for choosing a script loading strategy
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["Need to load a script?"]) --> Q1{"ES module?<br/>(import / export)"}
    Q1 -- "Yes" --> Q2{"Independent<br/>of app state?"}
    Q2 -- "Yes" --> ModAsync["type=module async"]
    Q2 -- "No" --> Module["type=module<br/>(deferred by default)"]
    Q1 -- "No" --> Q3{"Order matters<br/>vs other scripts?"}
    Q3 -- "Yes" --> Defer["defer"]
    Q3 -- "No" --> Q4{"Independent third-party<br/>(analytics, ads)?"}
    Q4 -- "Yes" --> Async["async"]
    Q4 -- "No" --> Q5{"Truly legacy:<br/>needs document.write?"}
    Q5 -- "Yes" --> Sync["default<br/>parser-blocking"]
    Q5 -- "No" --> Defer

```

*Decision tree for choosing a script loading strategy: route ES modules through type=module, prefer defer for ordered application scripts, use async only for independent third-party scripts, and reserve the default mode for legacy document.write() code.*

The defaults you should reach for: `defer` for first-party application code, `type="module"` for ES Module-based applications, `async` strictly for independent third-party scripts (analytics, ads, widgets), and the bare `<script>` form only when you are loading legacy code that genuinely depends on synchronous `document.write()`.

---

## The Preload Scanner

The **preload scanner** (also called "speculative parser" or "lookahead pre-parser") is one of the best returns on a small amount of browser code. When Mozilla, WebKit, and IE added preload scanners in 2008, a test of the Mozilla patch measured a **19% improvement** on a CNN.com homepage snapshot over a modelled EDGE network ([Bug 364315, comment 38](https://bugzilla.mozilla.org/show_bug.cgi?id=364315#c38)) and Google reported roughly 20% across the Alexa top 2,000 sites; both numbers are summarized in [Andy Davies' historical write-up](https://andydavies.me/blog/2013/10/22/how-the-browser-pre-loader-makes-pages-load-faster/) and re-explained in [Mozilla Hacks](https://hacks.mozilla.org/2017/09/building-the-dom-faster-speculative-parsing-async-defer-and-preload/).

### How It Works

When the main parser blocks on a script, a lightweight secondary parser scans ahead through the remaining HTML to discover external resources. It doesn't build a DOM — it only extracts resource URLs and initiates fetches. In Chromium it lives in [`HTMLPreloadScanner`](https://source.chromium.org/chromium/chromium/src/+/main:third_party/blink/renderer/core/html/parser/html_preload_scanner.h) and by default runs on the main thread ahead of tree construction (a background-thread variant sits behind the `ThreadedPreloadScanner` feature flag, which is off by default in source). Firefox runs its speculative parsing off the main thread ([Mozilla Hacks: Building the DOM faster — speculative parsing](https://hacks.mozilla.org/2017/09/building-the-dom-faster-speculative-parsing-async-defer-and-preload/)).

Two further optimizations layer on top of the scanner:

- **V8 streaming compilation.** Once the scanner discovers a `<script>` URL, V8 begins parsing and compiling the bytes off the main thread on a worker as they stream in over the network, so by the time the main parser reaches the tag and is ready to execute, much or all of the compilation may already be done ([V8 blog: Background compilation](https://v8.dev/blog/background-compilation)).
- **Resource reuse.** Resources fetched speculatively land in Blink's memory cache. When the main parser reaches the same tag it adopts the in-flight or completed request rather than starting a new one, so a "speculative" preload is never wasted bandwidth in the cache-hit case.

```mermaid
%% Diagram: Preload scanner racing ahead while the main parser is blocked
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Main as Main Parser
    participant Scan as Preload Scanner
    participant Net as Network

    Main->>Main: Parse <head>
    Main->>Net: Fetch app.js
    Note over Main: Parser blocked on app.js
    Scan->>Scan: Scan ahead through remaining HTML
    Scan->>Net: Fetch styles.css (link rel=stylesheet)
    Scan->>Net: Fetch hero.jpg (img src)
    Scan->>Net: Fetch analytics.js (script src)
    Note over Scan: Scanner only collects URLs<br/>does not build DOM
    Net-->>Main: app.js arrives
    Main->>Main: Execute and resume
    Note over Main: When parser reaches these tags,<br/>resources may already be in cache
```

*Preload scanner timeline: while the main parser is blocked on a script, the scanner walks ahead through the HTML and starts fetching subsequent stylesheets, images, and scripts in parallel.*

By the time the blocking script completes and the main parser reaches these resources, they may already be downloaded or in progress.

### What It Discovers

The preload scanner examines raw HTML markup for:

- `<link rel="stylesheet" href="...">`
- `<script src="...">`
- `<img src="...">` and `srcset` attributes
- `<link rel="preload" href="...">`
- `<link rel="modulepreload" href="...">`
- Inline `@import` rules in `<style>` blocks — with engine quirks documented in 2018: Blink/WebKit missed unquoted `url()` imports (use `@import url("a.css")`; a Chromium fix was already queued then), and Firefox and IE/Edge missed `@import`s placed after a `<script src>` or stylesheet link; see [CSS Wizardry's deep dive](https://csswizardry.com/2018/11/css-and-network-performance/).

### What It Misses

Resources invisible to the preload scanner become performance bottlenecks:

| Pattern                            | Why It's Invisible              | Alternative                               |
| ---------------------------------- | ------------------------------- | ----------------------------------------- |
| `document.createElement('script')` | Created by JS execution         | Use declarative `<script async>`          |
| CSS `background-image`             | Inside CSS files, not HTML      | Use `<link rel="preload">`                |
| CSS `@import` in external files    | Scanner doesn't parse CSS files | Inline critical `@import` or use `<link>` |
| Lazy-loaded images (`data-src`)    | Non-standard attribute          | Use native `loading="lazy"`               |
| SPA-rendered content               | Requires JS execution           | Use SSR/SSG for critical content          |
| Font files referenced in CSS       | Inside CSS files                | Use `<link rel="preload" as="font">`      |

### Anti-Patterns That Defeat the Scanner

**Injected scripts**: Creating scripts via JavaScript delays their discovery:

```js
// ❌ Hidden from preload scanner—downloads late
const script = document.createElement("script")
script.src = "/analytics.js"
document.head.appendChild(script)
```

```html
<!-- ✅ Visible to preload scanner—downloads immediately -->
<script src="/analytics.js" async></script>
```

The declarative approach allows parallel loading with CSS; the injected approach waits for preceding resources.

**Above-the-fold lazy loading**: Using JavaScript lazy-loading on viewport-visible images defeats the scanner and delays Largest Contentful Paint (LCP):

```html
<!-- ❌ Scanner sees data-src, not a real image URL -->
<img data-src="/hero.jpg" class="lazy" />

<!-- ✅ Scanner discovers immediately; lazy-load below-fold images only -->
<img src="/hero.jpg" />
```

### When to Use `rel="preload"` Hints

Use preload hints only when resources are genuinely hidden from the scanner:

```html
<head>
  <!-- Preload font referenced in CSS -->
  <link rel="preload" href="/fonts/main.woff2" as="font" type="font/woff2" crossorigin />

  <!-- Preload hero image referenced in CSS background-image -->
  <link rel="preload" href="/hero.jpg" as="image" />

  <link rel="stylesheet" href="/styles.css" />
</head>
```

**Caution**: Overusing preload can backfire. Preloaded resources compete for bandwidth with scanner-discovered resources. Only preload what's truly critical and invisible to the scanner.

### Refining Scanner Priorities with `fetchpriority`

The preload scanner assigns each discovered resource a default priority (in Chromium: early stylesheets at *Highest*, parser-blocking scripts in `<head>` at *High*, images at *Low* until layout shows they are in the viewport, with the first few large ones at *Medium*). The [`fetchpriority`](https://web.dev/articles/fetch-priority) attribute (Baseline 2024) lets you nudge that decision without changing what the scanner discovers:

```html
<!-- Tell the scanner to fetch the LCP image at High priority. -->
<img src="/hero.jpg" fetchpriority="high" alt="Hero" />

<!-- Demote a non-critical above-the-fold script. -->
<script src="/widget.js" async fetchpriority="low"></script>
```

`fetchpriority` does **not** make the scanner discover a resource it cannot see — it only re-prioritizes resources the scanner (or a `<link rel="preload">` hint) already found. Use it when the scanner has the right URL but the wrong urgency.

---

## Edge Cases and Gotchas

### Script Execution Order Complexities

When mixing loading strategies, execution order can be surprising:

```html
<script defer src="a.js"></script>
<!-- Executes 2nd -->
<script async src="b.js"></script>
<!-- Executes when ready (unpredictable) -->
<script src="c.js"></script>
<!-- Executes 1st (blocks parser) -->
<script defer src="d.js"></script>
<!-- Executes 3rd -->
```

The synchronous script (`c.js`) executes first because it blocks parsing. Deferred scripts maintain their order relative to each other. Async scripts race independently.

### Inline Scripts Cannot Be Deferred

`defer` and `async` have no effect on inline scripts:

```html
<!-- ❌ defer is ignored—executes synchronously -->
<script defer>
  console.log("This runs immediately, blocking the parser")
</script>
```

Module scripts are the exception—inline modules are deferred:

```html
<!-- ✅ This is deferred even though inline -->
<script type="module">
  console.log("This runs after DOM parsing completes")
</script>
```

### DOMContentLoaded Timing

`DOMContentLoaded` fires after:

1. HTML parsing completes
2. All deferred and (non-async) module scripts execute (one shared queue, in document order)

It does **not** wait for:

- Async scripts (may fire before or after)
- Stylesheets (unless they block a script that blocks DOMContentLoaded)
- Images, iframes, or other subresources

### Parser Reentrancy

A script can call `document.write()` during parsing, which injects tokens into the current position. This creates reentrancy:

```html
<script>
  document.write("<p>Injected</p>")
  // Parser processes <p>Injected</p> NOW, before continuing
</script>
```

If the injected content includes a script, that script runs before the outer script completes. The parser maintains a **script nesting level** to handle this complexity.

### Template Element Parsing

`<template>` elements have special parsing rules ([HTML spec — the template element](https://html.spec.whatwg.org/multipage/scripting.html#the-template-element)). Their content is parsed but not rendered — it lives in a separate **template contents document fragment** owned by an inert document, so scripts never run and resources never fetch until the fragment is cloned into the live document:

```html
<template id="my-template">
  <script>
    // This script does NOT execute during page load
    console.log("Template content script")
  </script>
</template>
```

Scripts inside templates only execute when the template is cloned and inserted into the main document.

---

## Conclusion

The parser never refuses a document; it streams, recovers and keeps going. What stops it is a script, and what stops the script is often a stylesheet. So use `defer` or `type="module"` for application code, `async` for independent third-party scripts, keep `document.write()` out of the codebase, and keep important resources visible in the markup where the preload scanner can find them.

The DOM tree built here is joined with the [CSSOM](crp-cssom-construction.md) in [style recalculation](crp-style-recalculation.md), which resolves a `ComputedStyle` for every element.

### Series navigation

- ← Series entry: [CRP: Rendering Pipeline Overview](crp-rendering-pipeline-overview.md)
- ↔ Parallel pipeline: [CRP: CSSOM Construction](crp-cssom-construction.md)
- → Next stage: [CRP: Style Recalculation](crp-style-recalculation.md)

---

## Appendix

### Prerequisites

- Understanding of HTTP request-response cycle
- Familiarity with the DOM and how JavaScript interacts with it
- Basic knowledge of CSS and the cascade

### Terminology

- **DOM (Document Object Model)**: Tree representation of HTML structure; nodes have properties and methods for manipulation
- **CSSOM (CSS Object Model)**: Tree representation of parsed CSS rules; required for style calculation
- **CRP (Critical Rendering Path)**: Sequence of steps from bytes to pixels: DOM → CSSOM → Style → Layout → Paint → Composite
- **FOUC (Flash of Unstyled Content)**: Visual artifact when content renders before CSS loads
- **Preload Scanner**: Secondary parser that discovers resources while the primary parser is blocked
- **Parser-Blocking**: Resource that halts HTML parsing (synchronous scripts)
- **Render-Blocking**: Resource that halts first paint (CSS)
- **Insertion Mode**: Parser state determining how tokens are processed during tree construction
- **Adoption Agency Algorithm**: Error recovery for misnested formatting elements like `<b>` and `<i>`
- **Foster Parenting**: Error recovery for content misplaced inside `<table>` elements
- **DCL (DOMContentLoaded)**: Event fired when HTML parsing and deferred scripts complete

### References

- [WHATWG HTML Spec: Parsing HTML documents](https://html.spec.whatwg.org/multipage/parsing.html) — canonical parsing algorithm, tokenization states, tree construction rules
- [WHATWG HTML Spec: Scripting](https://html.spec.whatwg.org/multipage/scripting.html) — script element behavior, async/defer/module semantics
- [Chrome for Developers: Intervening against `document.write()`](https://developer.chrome.com/blog/removing-document-write) — Chrome 55 intervention conditions and field-trial numbers
- [web.dev: Don't fight the browser preload scanner](https://web.dev/articles/preload-scanner) — preload scanner patterns and anti-patterns
- [web.dev: Modulepreload](https://web.dev/articles/modulepreload) — ES module preloading mechanics
- [Mozilla Hacks: Building the DOM faster — speculative parsing, async, defer and preload](https://hacks.mozilla.org/2017/09/building-the-dom-faster-speculative-parsing-async-defer-and-preload/) — engine-level view of speculative parsing
- [V8 blog: Background compilation](https://v8.dev/blog/background-compilation) — how V8 streams script parsing/compilation off the main thread
- [web.dev: Optimize resource loading with the Fetch Priority API](https://web.dev/articles/fetch-priority) — `fetchpriority` semantics and interaction with the preload scanner
- [Chromium source: `HTMLPreloadScanner`](https://source.chromium.org/chromium/chromium/src/+/main:third_party/blink/renderer/core/html/parser/html_preload_scanner.h) — implementation of the speculative parser in Blink
- [MDN: rel="modulepreload"](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Attributes/rel/modulepreload) — modulepreload attribute reference
- [Andy Davies: How the Browser Pre-loader Makes Pages Load Faster](https://andydavies.me/blog/2013/10/22/how-the-browser-pre-loader-makes-pages-load-faster/) — historical context on preload scanner implementations
- [CSS Wizardry: CSS and Network Performance](https://csswizardry.com/2018/11/css-and-network-performance/) — practitioner deep dive on `@import` and the preload scanner
- [web.dev: Constructing the Object Model](https://web.dev/articles/critical-rendering-path/constructing-the-object-model) — Conversion, Tokenizing, Lexing, and DOM tree construction overview
- [You Don't Need the DOM Ready Event](https://thanpol.as/javascript/you-dont-need-dom-ready) — script placement and DOM readiness trade-offs
- [CRP: Rendering Pipeline Overview](crp-rendering-pipeline-overview.md) — series entry point
- [CRP: CSSOM Construction](crp-cssom-construction.md) — the parallel CSS pipeline this stage feeds into

[^docwrite]: [Intervening against `document.write()` — Chrome for Developers](https://developer.chrome.com/blog/removing-document-write).
