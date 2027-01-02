---
title: "CSS Architecture Strategies: BEM, Utility-First, and CSS-in-JS"
description: "Comparing BEM, utility-first (Tailwind v4), CSS-in-JS, and CSS Modules as scaling strategies — analyzing their trade-offs around specificity, dead code, coupling, and how modern CSS features like @layer, @scope, and :has() are shifting the landscape."
date: 2026-03-07
lastVerified: 2027-01-02
tags: [css, frontend, architecture, patterns, "design-systems"]
---
# CSS Architecture Strategies: BEM, Utility-First, and CSS-in-JS

Every CSS architecture answers the same question: how do you organize styles so that a growing team can ship changes without breaking existing UI? The answer involves trade-offs between naming discipline, tooling overhead, runtime cost, and the dependency direction between markup and styles. This article dissects the three dominant paradigms — naming conventions (BEM and descendants), utility-first systems (Tailwind CSS, UnoCSS), and CSS-in-JS (runtime and zero-runtime variants) — then maps the modern CSS platform features that are collapsing the gaps between them.

```mermaid
%% Diagram: CSS architecture strategies overview
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Problem["The CSS Scaling Problem"]
        S["Specificity\nConflicts"]
        N["Naming\nCollisions"]
        D["Dead Code\nAccumulation"]
        C["Markup-Style\nCoupling"]
    end

    subgraph Strategies["Architecture Strategies"]
        BEM["Naming Conventions\nBEM, OOCSS, ITCSS"]
        UF["Utility-First\nTailwind, UnoCSS"]
        RT["Runtime CSS-in-JS\nstyled-components, Emotion"]
        ZR["Zero-Runtime CSS-in-JS\nvanilla-extract, StyleX, Panda"]
        CM["CSS Modules"]
    end

    subgraph Platform["Modern CSS Platform"]
        L["@layer Cascade Layers"]
        NS["Native Nesting"]
        SP["@scope"]
        H[":has() and custom properties"]
    end

    Problem --> Strategies
    Platform -.->|"reshape"| Strategies
```

*CSS architecture answers four scaling problems with three families of strategies. Modern platform features (@layer, native nesting, @scope, :has()) are absorbing problems each strategy was invented to solve.*

## Mental Model: Dependency Direction

CSS architecture is fundamentally about **dependency direction**: does CSS depend on HTML structure (semantic class names that mirror content), or does HTML depend on CSS (utility classes that compose pre-built style primitives)? This single axis — popularized by Adam Wathan in his 2017 essay [*CSS Utility Classes and Separation of Concerns*](https://adamwathan.me/css-utility-classes-and-separation-of-concerns/) and implicit in OOCSS a decade earlier — determines your specificity strategy, dead code story, refactoring cost, and team onboarding friction.

```mermaid
%% Diagram: Dependency direction across CSS strategies
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Semantic["Semantic / Naming Conventions"]
        SHTML["HTML\nclass='author-bio'"]
        SCSS["CSS\n.author-bio { ... }"]
        SHTML -. "names define" .-> SCSS
        SCSS -- "depends on\nmarkup structure" --> SHTML
    end

    subgraph Utility["Utility-First / Atomic"]
        UCSS["CSS primitives\n.p-4 .text-lg .bg-blue-500"]
        UHTML["HTML\nclass='p-4 text-lg bg-blue-500'"]
        UCSS -- "fixed vocabulary" --> UHTML
        UHTML -. "composes" .-> UCSS
    end

    subgraph Colocated["Co-located / CSS-in-JS / Modules"]
        CTS["Component file\nButton.tsx + button.module.css"]
        CTS --> CHTML["HTML output\nclass='button_x7f2a'"]
        CTS --> CCSS["CSS output\n.button_x7f2a { ... }"]
    end
```

*Three dependency directions. Semantic CSS mirrors markup, so refactoring markup means refactoring CSS. Utility classes are content-agnostic primitives that markup composes. Co-located strategies (CSS Modules, CSS-in-JS) let tooling generate the class names that bind the two.*

The three paradigms form a spectrum:

| Strategy                       | Dependency direction       | Scope mechanism                | Dead code story         | Runtime cost              |
| ------------------------------ | -------------------------- | ------------------------------ | ----------------------- | ------------------------- |
| **BEM / naming conventions**   | CSS mirrors HTML structure | Convention (human discipline)  | Manual auditing         | None                      |
| **Utility-first**              | HTML composes CSS classes  | Constraint (fixed token set)   | Build-time tree-shaking | None                      |
| **CSS-in-JS (runtime)**        | Co-located, JS emits CSS   | Automatic (hashed classes)     | Bundler tree-shaking    | Serialize at render, inject new rules |
| **CSS-in-JS (zero-runtime)**   | Co-located, build emits CSS | Automatic (hashed classes)    | Bundler tree-shaking    | None                      |
| **CSS Modules**                | Co-located, build hashes names | Automatic (hashed classes) | Per file (unused classes stay) | None               |

Modern CSS features — Cascade Layers (`@layer`), native nesting, `@scope`, and `:has()` — do not replace these paradigms but shift where their boundaries fall. `@layer` solves specificity wars that BEM was invented to avoid. Native nesting reduces the preprocessor dependency that naming conventions relied on. Atomic zero-runtime CSS-in-JS (StyleX, Panda CSS) converges with utility-first at the output level: both produce static atomic CSS.

## The CSS Scaling Problem

Before comparing strategies, it helps to name the four problems every CSS architecture must solve at scale.

### Specificity Conflicts

The CSS cascade resolves conflicts by [origin and importance, then layer order, specificity, and source order](https://www.w3.org/TR/css-cascade-5/#cascade). In a large codebase, uncoordinated selectors accumulate specificity that becomes unpredictable. The classic failure mode: developers reach for `!important` to win a local fight, which escalates the arms race. Many teams that have scaled global CSS have turned to utility classes to contain this kind of debt — Diana Mounter [describes how GitHub's Primer team added utilities](https://medium.com/@broccolini/design-systems-at-github-c8e5378d2542) so people had to write less new CSS.

The W3C [CSS Cascading and Inheritance Level 5](https://www.w3.org/TR/css-cascade-5/#layering) specification introduced Cascade Layers (`@layer`) specifically to address this. Layers are evaluated **before** specificity in the cascade algorithm, giving authors deterministic ordering without specificity hacks.

```mermaid
%% Diagram: CSS cascade order with @layer evaluation
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["Two rules match\nthe same element"]) --> Origin

    Origin{"Different origin or\n!important status?"} -->|"yes"| OriginWin["Origin + importance order\nnormal: UA < user < author\n!important: author < user < UA"]
    Origin -->|"no"| Layer

    Layer{"Different\n@layer?"} -->|"yes"| LayerOrder["Normal: later layer wins,\nunlayered beats all layers\n!important: order reversed"]
    Layer -->|"no"| Specificity

    Specificity{"Different\nspecificity?"} -->|"yes"| SpecWin["Higher specificity wins\n(0,0,1) vs (0,1,0) vs (1,0,0)"]
    Specificity -->|"no"| SourceOrder["Last rule in source order wins"]
```

*CSS Cascade Level 5 resolves conflicts in this order: origin and importance → @layer order → specificity → source order. @layer is checked before specificity, which is why, for normal declarations, a low-specificity rule in a later layer beats a higher-specificity rule in an earlier one.*

### Naming Collisions

Global CSS means every class name shares a single namespace. Two developers writing `.card` in different files will collide. BEM solves this through convention (`.block__element--modifier`). CSS Modules and CSS-in-JS solve it through tooling (hashed class names). Utility-first sidesteps it entirely — there is nothing to name because you compose existing classes.

### Dead Code Accumulation

CSS is append-only in practice. Removing a class requires proving no template references it — a whole-codebase search that most teams skip. Over years, stylesheets accumulate unused rules. The [HTTP Archive Web Almanac 2025 Page Weight chapter](https://almanac.httparchive.org/en/2025/page-weight) reports roughly 82 KB of CSS on the median desktop home page and 77 KB on mobile, and Lighthouse's unused-CSS audit commonly flags much of it on first load. Utility-first and CSS-in-JS both tie style generation to template usage, making dead code elimination automatic.

### Coupling Between Markup and Styles

Semantic CSS couples styles to content structure: `.author-bio` only makes sense in one context. Refactoring the markup means refactoring the CSS. Utility classes invert this — styles are content-agnostic. CSS-in-JS co-locates them, making the coupling explicit and local rather than implicit and distant.

## Naming Conventions: BEM and Its Descendants

The naming-convention family did not arrive in one piece. OOCSS, BEM and SMACSS each addressed a different scaling pain point around 2009–2011; ITCSS, Atomic CSS, CUBE, and the modern utility engines build on top of them. The lattice below is the lineage every team eventually has to reason about — even if their stack is "just Tailwind".

```mermaid
%% Diagram: CSS methodology lattice — historical lineage of naming and atomic systems
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    OOCSS["OOCSS (2009)\nNicole Sullivan\nstructure vs skin"]
    BEM["BEM (2010)\nYandex\nblock__element--modifier"]
    SMACSS["SMACSS (2011)\nJonathan Snook\nbase / layout / module / state / theme"]

    Atomic["Atomic CSS (2013+)\nThierry Koblentz\none class per declaration"]
    ITCSS["ITCSS (Harry Roberts)\nspecificity pyramid\nsettings to utilities"]

    Tachyons["Tachyons (2014)\nfunctional CSS"]
    Tailwind["Tailwind (2017)\nutility-first DSL\nv4 ships native @layer"]
    Uno["UnoCSS (2021)\nextensible atomic engine"]
    CUBE["CUBE CSS (2020)\nAndy Bell\nutilities + BEM exceptions"]

    Modules["CSS Modules (2015)\nlocal scope via hashing"]
    Styled["styled-components (2016)\nEmotion (2017)\nruntime CSS-in-JS"]
    ZeroRT["vanilla-extract (2021)\nStyleX (2023)\nPigment CSS (2024, on hold)\nzero-runtime extraction"]

    OOCSS --> Atomic
    OOCSS --> CUBE
    BEM --> ITCSS
    BEM --> CUBE
    SMACSS --> ITCSS
    Atomic --> Tachyons
    Tachyons --> Tailwind
    Tailwind --> Uno
    Modules --> ZeroRT
    Styled --> ZeroRT
```

*CSS methodology lineage. OOCSS, BEM, and SMACSS seeded the layered systems (ITCSS, Atomic CSS); the modern utility engines (Tailwind, UnoCSS, CUBE) and the tooling-enforced systems (CSS Modules, runtime and zero-runtime CSS-in-JS) followed.*

### BEM (Block Element Modifier)

[BEM (Block Element Modifier)](https://en.bem.info/methodology/), created by Yandex in 2005 and open-sourced in 2010, is a naming convention that encodes component structure into class names. The format `block__element--modifier` creates a flat specificity profile (single class selectors only) while communicating relationships.

```css title="BEM naming pattern"
/* Block: standalone component */
.search-form { }

/* Element: part of the block (double underscore) */
.search-form__input { }
.search-form__button { }

/* Modifier: variant or state (double hyphen) */
.search-form--dark { }
.search-form__button--disabled { }
```

**Design rationale.** BEM enforces single-class selectors, keeping specificity uniformly at `(0,1,0)`. No nesting, no combinators, no IDs. This means source order is the only tiebreaker — and since BEM components are self-contained, source order rarely matters within a component.

**Where BEM breaks down:**

- **Cross-component styling.** When a `.card` inside a `.sidebar` needs different spacing, BEM offers no clean mechanism. Teams resort to context-dependent modifiers (`.card--in-sidebar`) that violate the component isolation principle.
- **State management.** Interactive states like `.is-active` or `.is-open` require a separate convention that BEM does not prescribe, leading to inconsistent patterns across teams.
- **Verbose naming.** Deep component trees produce names like `.dashboard__sidebar__nav-item--active`, which is unwieldy. The BEM methodology itself rules out elements of elements (`block__elem1__elem2`); flatten to `block__element`.
- **No enforcement.** BEM is pure convention. Nothing prevents a developer from writing `.search-form .input` — a nested selector that defeats the entire purpose. Linting rules (e.g. [`stylelint-selector-bem-pattern`](https://github.com/simonsmith/stylelint-selector-bem-pattern)) help but require explicit adoption.

### OOCSS (Object-Oriented CSS)

[Nicole Sullivan introduced OOCSS](https://github.com/stubbornella/oocss/wiki) at Web Directions North in 2009 with two principles: **separate structure from skin** (layout vs. visual decoration) and **separate container from content** (a component should look the same regardless of where it appears).

OOCSS anticipated the utility-first movement. The `.media` object — a floated image beside text — was one of the first reusable CSS abstractions, appearing in Bootstrap's media component and countless design systems.

### SMACSS and ITCSS: Layered Organization

[SMACSS (Scalable and Modular Architecture for CSS)](http://smacss.com/), created by Jonathan Snook in 2011, categorizes rules into five types: Base, Layout, Module, State, and Theme. [ITCSS (Inverted Triangle CSS)](https://csswizardry.com/2018/11/itcss-and-skillshare/), created by Harry Roberts, orders CSS from generic to specific: Settings, Tools, Generic, Elements, Objects, Components, Utilities — a specificity pyramid where each layer has higher specificity than the one before it.

Both are organizational frameworks, not naming conventions. They prescribe *file structure and import order* to manage the cascade. ITCSS's insight is particularly relevant: by ordering imports from low to high specificity, later rules naturally override earlier ones without `!important`.

> [!NOTE]
> **Modern equivalent.** Tailwind CSS v4 uses native CSS `@layer` directives (`theme`, `base`, `components`, `utilities`) to achieve the same specificity ordering that ITCSS prescribed through file conventions. The platform now provides what ITCSS simulated — see [the v4 architecture notes](https://tailwindcss.com/blog/tailwindcss-v4#designed-for-the-modern-web).

### CUBE CSS: Convention Meets Utility

Andy Bell's [CUBE CSS (Composition Utility Block Exception)](https://cube.fyi/) is a hybrid methodology that embraces utility classes for the common case and reserves BEM-style blocks for exceptions — specific overrides that break the general pattern. The "Composition" layer handles layout using flow and spacing primitives rather than component-specific positioning.

CUBE represents the philosophical middle ground: use utilities where they suffice, fall back to named classes for genuinely unique styling.

### When Naming Conventions Still Make Sense

Naming conventions remain relevant when:

- **No build step is available** (static sites, CMS templates, email HTML).
- **Team has established BEM fluency** and the codebase is stable.
- **Third-party CSS integration** requires predictable class names for overrides.
- **Server-rendered content** where markup is generated by backend templates (Rails, Django, PHP) and component extraction is impractical.

The cost is perpetual vigilance: no tool enforces the convention, dead code accumulates, and specificity discipline depends entirely on code review.

## Utility-First CSS

### The Dependency Direction Insight

Adam Wathan's 2017 essay [*CSS Utility Classes and Separation of Concerns*](https://adamwathan.me/css-utility-classes-and-separation-of-concerns/) reframed the architecture debate. The traditional model — semantic class names that describe content — creates CSS that depends on HTML structure. Renaming a component means renaming its CSS. Wathan inverted this: utility classes are content-agnostic primitives that HTML composes, making the CSS reusable across any context.

The practical observation: "For the project you're working on, what would be more valuable: restyleable HTML, or reusable CSS?" For most component-driven applications, the answer is reusable CSS.

### Tailwind CSS v4 Architecture

Tailwind CSS v4.0 [shipped on January 22, 2025](https://tailwindcss.com/blog/tailwindcss-v4) and underwent a foundational rewrite:

**Oxide engine.** The framework was rewritten from the ground up, with the most expensive and parallelisable parts moved to Rust, integrating [Lightning CSS](https://lightningcss.dev/) for vendor prefixing and syntax transforms. The launch announcement reports full builds completing ~3.8× faster than v3.4 (378 ms → 100 ms median), incremental rebuilds with new CSS ~9× faster (44 ms → 5 ms), and incremental rebuilds with no new CSS over 100× faster — measured in microseconds (192 µs).

**CSS-first configuration.** The JavaScript `tailwind.config.js` is replaced by CSS-native [`@theme` directives](https://tailwindcss.com/docs/theme):

```css title="tailwind-v4-config.css" collapse={1-2}
@import "tailwindcss";

@theme {
  --color-primary: #2563eb;
  --color-surface: #fefefe;
  --font-sans: "Inter", system-ui, sans-serif;
  --breakpoint-lg: 64rem;
}
```

Tokens declared in `@theme` serve dual purpose: they generate utility classes (`bg-primary`, `text-surface`) **and** are available as CSS custom properties at runtime, eliminating the dual-maintenance problem of v3.

**Native Cascade Layers.** v4 uses real CSS `@layer` for `theme`, `base`, `components`, and `utilities`. This gives deterministic specificity ordering: utilities always override components regardless of source order — the exact problem ITCSS solved through file conventions.

**Automatic content detection.** No `content` paths configuration. The Oxide engine scans the project automatically, eliminating a common source of "missing class" bugs.

> [!NOTE]
> **Prior to v4:** Tailwind v3 used a JavaScript-based JIT compiler, required explicit `content` path configuration, and relied on PostCSS as its build pipeline. Configuration lived in `tailwind.config.js`, and design tokens had to be duplicated as CSS custom properties if runtime access was needed.

### Bundle Size and Tree-Shaking

Tailwind's Just-In-Time compiler ([on-demand mode introduced in v2.1](https://tailwindcss.com/blog/tailwindcss-2-1) and the default since v3.0) generates CSS only for classes found in templates. Production output is typically under 10 KB compressed. Per Tailwind's own [v3 optimisation docs](https://v3.tailwindcss.com/docs/optimizing-for-production), Netflix's *Top 10* site ships 6.5 KB of CSS using Tailwind.

A critical constraint: class names must be **statically extractable**. The JIT compiler scans files as strings — it does not evaluate JavaScript. Dynamic class construction like `` `text-${color}-500` `` breaks extraction. Complete class names must appear in source:

```ts title="dynamic-classes.ts"
// Breaks tree-shaking — class name is not statically extractable
const cls = `text-${color}-500`

// Works — complete class names are scannable
const colorMap = { red: "text-red-500", blue: "text-blue-500" }
const safeCls = colorMap[color]
```

### The @apply Tension

Tailwind provides `@apply` to extract utility patterns into named classes. The Tailwind team explicitly discourages heavy use: the [v3 docs](https://v3.tailwindcss.com/docs/reusing-styles) warn that if you use `@apply` for everything, "you are basically just writing CSS again and throwing away all of the workflow and maintainability advantages Tailwind gives you".

Valid `@apply` use cases are narrow:

- **CMS/WYSIWYG content** where you cannot control markup classes.
- **Third-party library overrides** where you must target specific selectors.
- **Template languages** (ERB, Twig, Jinja) where component extraction is impractical.

For component frameworks (React, Vue, Svelte, Astro), the component itself is the abstraction. A `<Button>` component encapsulates its utility classes; there is no duplication to extract.

### UnoCSS: The Extensible Alternative

Anthony Fu's [UnoCSS](https://unocss.dev/) (Vue/Vite core team) takes a different approach: an "instant atomic CSS engine" with a fully extensible preset system. It ships Tailwind-compatible, WindiCSS-compatible, and Attributify presets (utilities as HTML attributes like `<div text="lg" p="4">`).

Performance claims [in Anthony Fu's *Reimagine Atomic CSS* essay](https://antfu.me/posts/reimagine-atomic-css) are dramatic — up to 200× faster than Tailwind's v3 JIT in a 2021 benchmark against the v3 alpha, which predates the v4 rewrite — though the practical difference is negligible since both produce sub-second builds. The real differentiator is extensibility: UnoCSS lets teams define entirely custom utility systems, while Tailwind provides a fixed vocabulary with escape hatches.

### Utility-First Limitations

**HTML readability.** Utility-heavy markup is visually dense. A styled button can accumulate 10–15 classes. This is the most common criticism and the primary source of team resistance.

**Learning curve.** Developers must learn the utility vocabulary (Tailwind has hundreds of core utilities). The payoff is speed after the learning curve — but the curve is real.

**Design drift without tokens.** Arbitrary value syntax (`w-[137px]`) bypasses the design token system. Without team discipline or linting, arbitrary values proliferate and consistency degrades. The [`eslint-plugin-tailwindcss`](https://github.com/francoismassart/eslint-plugin-tailwindcss) plugin can help enforce token usage.

**Responsive and state complexity.** Variants stack: `sm:hover:dark:focus-visible:ring-2` is valid but difficult to parse visually. This compounds the readability issue for complex responsive designs.

## CSS-in-JS: Co-location with Trade-offs

CSS-in-JS (CSS-in-JavaScript) emerged from the React ecosystem's desire to co-locate styles with component logic. The approach eliminates naming collisions through generated class names and enables dynamic styling through JavaScript expressions.

### Runtime CSS-in-JS: styled-components and Emotion

[styled-components](https://styled-components.com/) (released 2016 by Max Stoiber and Glen Maddern) and [Emotion](https://emotion.sh/docs/introduction) (released 2017 by Kye Hohenberger) dominate the runtime category. Both generate CSS at render time and inject it into the document via `<style>` tags or CSSOM (CSS Object Model) APIs.

```tsx title="styled-components-example.tsx" collapse={1-3}
import styled from "styled-components"

// CSS is generated at runtime and injected into <style> tags
const Button = styled.button<{ $primary?: boolean }>`
  padding: 0.5rem 1rem;
  border-radius: 0.375rem;
  background: ${(props) => (props.$primary ? "#2563eb" : "transparent")};
  color: ${(props) => (props.$primary ? "white" : "#2563eb")};
  border: 1px solid #2563eb;
`
```

**The runtime cost is real.** Rendering a styled component means serialising and hashing its styles, and a new style also has to be injected and invalidates style calculation. Libraries cache aggressively (styled-components 6.4 skips style resolution on re-renders that don't change styling), but build-time strategies skip the work entirely:

```mermaid
%% Diagram: Runtime CSS-in-JS render path vs zero-runtime
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant React
    participant Comp as Styled Comp
    participant Lib as Runtime Lib
    participant CSSOM
    participant Layout

    Note over React,Layout: Runtime CSS-in-JS path  on render
    React->>Comp: render(props)
    Comp->>Lib: serialize and interpolate
    Lib->>Lib: hash class name
    Lib->>CSSOM: insert rule if new
    CSSOM-->>Layout: invalidate styles
    Layout-->>React: recalc plus paint

    Note over React,Layout: Zero-runtime, Modules, Tailwind  no per-render path
    React->>Comp: render(props)
    Comp-->>React: emit className
    Note right of Comp: No serialization or CSSOM mutation
```

*Runtime CSS-in-JS serialises and hashes styles during render and injects CSS into the CSSOM when a new style appears. Zero-runtime alternatives (vanilla-extract, StyleX, CSS Modules, Tailwind) skip this work entirely.*

Sam Magura's widely-cited 2022 analysis [*Why We're Breaking Up with CSS-in-JS*](https://dev.to/srmagura/why-were-breaking-up-wiht-css-in-js-4g9b) (written as an Emotion maintainer) measured the overhead directly: profiling Spot's "Member Browser" component on an M1 Max, Emotion rendered in 54.3 ms (average of the first 10 renders) versus 27.7 ms with Sass Modules — a 48% reduction (≈2× speed-up). The team chose Sass Modules as its styling system going forward.

Airbnb ran a similar migration from `react-with-styles` to Linaria and [published the A/B test results](https://medium.com/airbnb-engineering/airbnbs-trip-to-linaria-dc169230bd12): converting roughly 10% of homepage components delivered a +1.6% Total Blocking Time improvement (mean 1200 ms), a +0.54% First Contentful Paint improvement, and a +0.26% Page Performance Score improvement. Assuming linear scaling, full migration projected ≈+16% TBT, ≈+5.4% FCP, and ≈+2.6% Page Performance Score.

**Bundle size overhead.** Runtime libraries add non-trivial weight to the JavaScript bundle (approximate; the figure depends on what you import):

| Library                                  | Gzipped size | Runtime cost                                |
| ---------------------------------------- | ------------ | ------------------------------------------- |
| styled-components                        | ~11–14 KB    | Serialization at render, injection when new |
| Emotion (`@emotion/react` + `styled`)    | ~11–13 KB    | Serialization at render, injection when new |
| Linaria                                  | < 1 KB       | `cx` only; React `styled` adds ~3 KB        |
| vanilla-extract                          | 0 KB         | Build-time extraction, no runtime           |
| CSS Modules                              | 0 KB         | Build-time extraction, no runtime           |

**Server-Side Rendering (SSR) complications.** Runtime CSS-in-JS requires collecting generated styles during server rendering and injecting them into the HTML response to avoid a Flash of Unstyled Content (FOUC). styled-components' [`ServerStyleSheet`](https://styled-components.com/docs/advanced#server-side-rendering) and Emotion's [`extractCritical`](https://emotion.sh/docs/ssr) add complexity to the SSR pipeline. React 18's streaming SSR (`renderToPipeableStream`) compounds this: HTML is sent chunk by chunk, so a runtime library has to interleave its `<style>` tags with the streamed markup instead of collecting everything into `<head>`.

React 18 introduced [`useInsertionEffect`](https://react.dev/reference/react/useInsertionEffect) specifically for CSS-in-JS style injection, but mainline styled-components 6.x has not adopted it — Sanity published a drop-in fork, [`@sanity/styled-components`](https://www.sanity.io/blog/cut-styled-components-into-pieces-this-is-our-last-resort), and reported ≈40% faster renders for Linear with it.

**React Server Components (RSC) and the styling boundary.** Server Components in [RSC](https://react.dev/reference/rsc/server-components) cannot use Context, state, effects, or browser APIs. Classic runtime CSS-in-JS leans on them: Context for theming (`<ThemeProvider>`) and an injection step in the browser. Emotion has no first-class RSC story, so its styled UI has to live under `"use client"`, which defeats much of the RSC payload-shrinking benefit. styled-components is the exception since 6.3: its components [render in Server Components](https://styled-components.com/docs/advanced#nextjs) without `"use client"` by emitting inline `<style>` tags, but `ThemeProvider` is a pass-through there, so theming moves to CSS custom properties (`createTheme()` since 6.4), and the docs warn about `:nth-child()` collisions with the injected tags. Zero-runtime systems (StyleX, vanilla-extract, CSS Modules, Tailwind) emit static `.css` files at build time and cross the boundary freely.

```mermaid
%% Diagram: React Server Components style boundary
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Root["Layout Root\nCSS Custom Properties (--theme-*)"]

    subgraph Server["Server Components (no JS, Context, or hooks)"]
        Static["Static CSS Strategies\nTailwind, CSS Modules,\nvanilla-extract, StyleX"]
    end

    subgraph Client["'use client' Subtree (JS, Context, useInsertionEffect)"]
        Runtime["Runtime CSS-in-JS\nEmotion, ThemeProvider-based\nstyled-components"]
    end

    Root -->|"theming bus\n(static .css)"| Server
    Root -->|"theming bus\n(crosses boundary)"| Client
    Static -. "crosses boundary freely" .-> Client
```

*RSC style boundary: static CSS strategies (Tailwind, CSS Modules, vanilla-extract, StyleX) render server-side and cross the boundary freely, while runtime CSS-in-JS that depends on Context or browser injection belongs inside a `"use client"` subtree (styled-components 6.3+ can also render in Server Components). CSS custom properties set on the layout root bridge both sides as the theming bus.*

> [!IMPORTANT]
> **The ecosystem is rotating away from runtime CSS-in-JS.** styled-components [entered maintenance mode on March 17, 2025](https://github.com/orgs/styled-components/discussions/5568), although it has kept shipping since, including [native RSC support and `createTheme()`](https://styled-components.com/blog/celebrating-a-decade-of-styled-components). MUI [previewed Pigment CSS in May 2024](https://mui.com/blog/introducing-pigment-css/) as an [opt-in zero-runtime engine for Material UI v6](https://mui.com/material-ui/migration/migrating-to-pigment-css/), but has since [put it on hold](https://mui.com/blog/2026-and-beyond/#pigment-css), so do not plan around it. For new projects, runtime CSS-in-JS should be a deliberate choice rather than the default.

### Zero-Runtime CSS-in-JS: Build-Time Extraction

The "CSS-in-JS backlash" drove a new generation of tools that preserve co-location but eliminate runtime cost by extracting static CSS at build time.

**[vanilla-extract](https://vanilla-extract.style/)** (Mark Dalgleish, co-creator of CSS Modules) uses TypeScript files (`.css.ts`) that compile to static CSS. Styles are type-safe, locally scoped, and produce zero runtime JavaScript:

```ts title="button.css.ts" collapse={1-2}
import { style } from "@vanilla-extract/css"

export const button = style({
  padding: "0.5rem 1rem",
  borderRadius: "0.375rem",
  background: "#2563eb",
  color: "white",
  ":hover": { background: "#1d4ed8" },
})
```

The build step compiles this to a `.css` file with hashed class names. The exported `button` is just a string containing the generated class name. Zero runtime, full type safety.

**[StyleX](https://stylexjs.com/)** (Meta, [open-sourced 2023](https://stylexjs.com/blog/introducing-stylex)) takes co-location further with atomic CSS generation. Styles defined in JavaScript compile to single-property atomic classes, much like what Tailwind produces:

```tsx title="stylex-example.tsx" collapse={1-2}
import * as stylex from "@stylexjs/stylex"

const styles = stylex.create({
  button: {
    padding: "0.5rem 1rem",
    borderRadius: "0.375rem",
    backgroundColor: "#2563eb",
    color: "white",
  },
})

// Usage: <button {...stylex.props(styles.button)} />
```

Meta reports that StyleX's atomic classes [reduced CSS size by ~80%](https://engineering.fb.com/2025/11/11/web/stylex-a-styling-library-for-css-at-scale/) (a figure tied to its move off the earlier CSS-modules-like system used in the Facebook.com rebuild), and it is now the default styling system across Facebook, Instagram, WhatsApp, Messenger, and Threads. The key insight: atomic CSS growth is sub-linear. As the codebase grows, new components increasingly reuse existing atomic classes rather than generating new ones — total CSS size plateaus.

**[Panda CSS](https://panda-css.com/)** (Segun Adebayo, creator of Chakra UI) bridges the styled-components API with build-time extraction. It supports both the object syntax and a `styled` API but compiles to static atomic CSS. Panda also generates a type-safe token system from its configuration.

### CSS Modules: The Middle Ground

[CSS Modules](https://github.com/css-modules/css-modules) (Glen Maddern and Mark Dalgleish, 2015) provide local scoping through build-time class name hashing without requiring styles to be written in JavaScript. Styles stay in `.module.css` files; imports return an object mapping original class names to hashed versions.

```css title="button.module.css"
.primary {
  padding: 0.5rem 1rem;
  border-radius: 0.375rem;
  background: #2563eb;
  color: white;
}

.primary:hover {
  background: #1d4ed8;
}
```

```tsx title="button.tsx" collapse={1-2}
import styles from "./button.module.css"

// styles.primary → "button_primary_x7f2a" (hashed, unique)
export const Button = () => <button className={styles.primary}>Click</button>
```

**Why CSS Modules endure.** They solve scoping, and make dead styles easier to find and delete, without changing how you write CSS. No new syntax, no runtime, no framework lock-in. Vite, webpack, Next.js, and Astro all support them natively. When the Spot team [moved away from Emotion](https://www.spotvirtual.com/blog/why-were-breaking-up-with-css-in-js), they chose Sass Modules (CSS Modules written in Sass) to keep local scoping and co-location with essentially no runtime cost.

**Limitations.** CSS Modules do not support dynamic styles based on props (you need conditional `className` logic or CSS custom properties). They do not produce atomic CSS by default, so bundle size scales linearly with the number of unique style declarations.

## Modern CSS Platform Features

Several CSS specifications, now supported across all major browsers, are changing the architecture calculus.

### Cascade Layers (@layer)

The [CSS Cascading and Inheritance Level 5 specification](https://www.w3.org/TR/css-cascade-5/#layering) introduced `@layer`, [supported in all major browsers since March 2022](https://caniuse.com/css-cascade-layers) (Chrome 99, Firefox 97, Safari 15.4).

Cascade Layers are evaluated **before** specificity in the cascade algorithm. For normal declarations, a rule in a later-declared layer overrides a rule in an earlier layer, regardless of selector specificity (`!important` reverses the layer order, and normal unlayered styles beat every layer):

```css title="cascade-layers.css"
@layer base, components, utilities;

@layer base {
  button { color: gray; }       /* specificity: 0,0,1 */
}

@layer utilities {
  .text-blue { color: blue; }   /* specificity: 0,1,0 — but layer order wins */
}

/* .text-blue overrides button's color, even though
   element selectors and class selectors have different specificity,
   because 'utilities' is declared after 'base'. */
```

This eliminates the specificity wars that BEM and ITCSS were invented to manage. Tailwind CSS v4 uses `@layer` natively. Teams can now define explicit layer ordering for their CSS architecture without relying on file import order or naming discipline.

### Native CSS Nesting

[CSS Nesting](https://www.w3.org/TR/css-nesting-1/) reached cross-browser parity in late 2023 — [Chrome 120, Firefox 117, Safari 17.2](https://caniuse.com/css-nesting), with Chrome 120 enabling the [relaxed syntax that allows bare element selectors](https://developer.chrome.com/blog/css-nesting-relaxed-syntax-update) without a leading `&`. This brings Sass-style nesting to the platform:

```css title="native-nesting.css"
.card {
  padding: 1rem;
  border: 1px solid var(--color-border);

  & .title {
    font-weight: 600;
  }

  &:hover {
    border-color: var(--color-accent);
  }

  @media (width >= 768px) {
    padding: 1.5rem;
  }
}
```

Native nesting removes the primary reason most teams adopted Sass or Less. Combined with CSS custom properties for variables and `@layer` for organization, the preprocessor value proposition narrows to mixins and loops.

### @scope

The [`@scope` rule](https://www.w3.org/TR/css-cascade-6/#scoped-styles), defined in [CSS Cascading and Inheritance Level 6](https://www.w3.org/TR/css-cascade-6/), provides proximity-based scoping — styles apply based on DOM proximity to a scope root, not just selector matching:

```css title="css-scope.css"
@scope (.card) to (.card-footer) {
  /* Styles apply inside .card but stop at .card-footer */
  p { color: var(--color-text); }
}
```

This is different from Shadow DOM encapsulation (which creates a hard boundary) and CSS Modules (which hashes names). `@scope` provides soft, proximity-based containment that respects the cascade. It is particularly useful for component libraries that need scoped defaults without blocking overrides. Browser support: [Chrome 118+ and Edge 118+ since October 2023, Safari 17.4+ since March 2024, and Firefox 146+ since December 2025](https://caniuse.com/css-cascade-scope). It counts as Baseline 2026 (newly available); some WebKit edge cases were only fixed in Safari 26.4.

### :has() — The Parent Selector

The [`:has()` relational pseudo-class](https://www.w3.org/TR/selectors-4/#relational) — Safari 15.4 (March 2022), Chrome 105 (September 2022), [Firefox 121 (December 2023)](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/121) — enables selection based on descendants, effectively the "parent selector" CSS lacked for decades:

```css title="has-selector.css"
/* Style the form when it contains an invalid input */
.form:has(:invalid) {
  border-color: var(--color-error);
}

/* Style a card differently when it contains an image */
.card:has(img) {
  grid-template-rows: auto 1fr;
}
```

`:has()` reduces the need for JavaScript-driven state classes and eliminates patterns like adding `.has-image` via JS during rendering.

### Impact on Architecture Choices

These platform features do not make existing strategies obsolete, but they shift the cost-benefit analysis:

| Problem                  | Old solution                          | Platform solution                                 |
| ------------------------ | ------------------------------------- | ------------------------------------------------- |
| Specificity conflicts    | BEM flat selectors, ITCSS import order | `@layer` (deterministic cascade ordering)         |
| Preprocessor dependency  | Sass nesting, variables, imports      | Native nesting, CSS custom properties, `@import`  |
| Component scoping        | CSS Modules, Shadow DOM, CSS-in-JS    | `@scope` (proximity-based, cascade-aware)         |
| Parent selection         | JS class toggling, data attributes    | `:has()` pseudo-class                             |
| Design tokens            | Sass variables, JS config             | CSS custom properties (runtime-accessible)        |

Teams starting new projects in 2026 can rely on platform features that previously required tooling. The "no build step" option is more viable than it has been in a decade.

### CSS Containment and `content-visibility`

Architecture debates tend to skip the [CSS Containment Module Level 2](https://www.w3.org/TR/css-contain-2/), but `contain` and `content-visibility: auto` are the platform's answer to render-cost isolation that no methodology can solve. A scoped component can still trigger layout work far outside itself; `contain: layout style paint` limits how far internal changes propagate (add size containment if the element's own dimensions must not depend on its content), and `content-visibility: auto` lets the browser skip rendering entirely until the element is near the viewport. Both are orthogonal to BEM/Tailwind/CSS-in-JS — a healthy architecture treats them as the perf escape hatch for design-system primitives (cards, list items, virtualised feeds) rather than a global default.

> [!NOTE]
> **Spec drift.** Container queries were originally drafted in CSS Containment Level 3, but the CSS Working Group [migrated them into the CSS Conditional Rules Module Level 5](https://drafts.csswg.org/css-contain-3/). When you cite "container queries", cite Conditional Rules L5; when you cite `contain` and `content-visibility`, cite Containment L2.

## Design Tokens as the System Spine

The W3C Design Tokens Community Group's [Design Tokens Format Module](https://www.designtokens.org/tr/2025.10/format/) [reached its first stable version (2025.10) on 28 October 2025](https://www.w3.org/community/design-tokens/2025/10/28/design-tokens-specification-reaches-first-stable-version/). It is the missing layer in most CSS architecture debates: a vendor-neutral JSON format for the `color`, `dimension`, `typography`, `gradient`, `transition`, and composite values that every system reinvents on its own. Every architecture in this article eventually grows a token layer; standardising it lets the same source of truth feed Tailwind's `@theme`, StyleX's `defineVars`, vanilla-extract's `createThemeContract`, plain CSS custom properties, and the iOS/Android side of the product.

```mermaid
%% Diagram: Design tokens as the system spine — DTCG JSON to multi-platform outputs
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Figma["Figma variables\nTokens Studio plugin"]
    DTCG["W3C DTCG\nDesign Tokens Format Module 2025.10\ntokens.json"]
    Pipeline["Style Dictionary / Terrazzo\nresolves aliases, themes,\ncomposite tokens"]
    CSSVars["CSS custom properties\n--color-brand-primary\nruntime-themable"]
    TWTheme["Tailwind v4 @theme\n--color-* generates utilities"]
    StyleXVars["StyleX vars\nstylex.defineVars"]
    VEContract["vanilla-extract\ncreateThemeContract"]
    Native["iOS / Android tokens\nDart, Swift, XML"]

    Figma -- "export" --> DTCG
    DTCG --> Pipeline
    Pipeline --> CSSVars
    Pipeline --> TWTheme
    Pipeline --> StyleXVars
    Pipeline --> VEContract
    Pipeline --> Native
```

*Design tokens as the system spine. The W3C DTCG JSON file is the single source of truth co-owned by design and engineering. A build-time transform (Style Dictionary, Terrazzo) resolves aliases, themes, and composite tokens into per-platform outputs.*

Three architectural consequences:

1. **Tokens belong on CSS custom properties, not in the tool.** Whether you write Tailwind utilities, StyleX, or BEM, the runtime values should resolve through `var(--color-brand-primary)` rather than being baked into class names. This is what makes runtime theme switching (light/dark, multi-brand, density) a one-line change instead of a rebuild.
2. **The DTCG file is the contract between design and engineering.** Tools like [Tokens Studio for Figma](https://docs.tokens.studio/manage-settings/token-format) export DTCG; tools like [Style Dictionary (v4 and later)](https://styledictionary.com/info/dtcg/) consume it. Treating the JSON as the API removes the perennial "Figma says 16px, code says 14px" drift.
3. **Atomic CSS is a token-emitter, not a token-source.** Tailwind v4 generates a utility class per token value; StyleX hashes one atom per declaration. Both compress beautifully when the token vocabulary is finite. They both bloat catastrophically when arbitrary values (`w-[137px]`, inline pixel values) bypass the token system — which is the strongest practical argument for governance rules around the token layer.

## Governance and Failure Modes

CSS architectures fail in predictable ways. The failure mode is rarely the framework choice; it is the absence of a governance layer that prevents the strategy's escape hatches from becoming the default path.

| Strategy                | Most common failure mode                                                                       | Governance lever                                                                                                                |
| :---------------------- | :--------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| **BEM / ITCSS**         | Drift to nested selectors and `!important`; unbounded modifier explosion                       | `stylelint-selector-bem-pattern`, banned-selector lints, code-review checklist, hard cap on modifier count                      |
| **Utility-first**       | Arbitrary values (`w-[137px]`) bypass tokens; class-soup unreadable; dynamic class composition | `eslint-plugin-tailwindcss`, `tailwindcss/no-arbitrary-value`, component extraction policy, complete-class-name lint            |
| **CSS Modules**         | Linear bundle growth; duplicated declarations across modules                                   | Bundle-size budgets in CI, periodic dedup audits, shared token layer via CSS custom properties                                  |
| **Runtime CSS-in-JS**   | Render-tax invisible until profiled; SSR/hydration mismatches; RSC `"use client"` creep        | lab TBT and field INP budgets, zero-runtime adoption for new components, prefer CSS custom properties over prop interpolation             |
| **Zero-runtime CSS-in-JS** | Atomic explosion when token discipline slips; type-system overhead; build-time slowdown     | Token contracts (`createThemeContract`, `defineVars`), CI checks on emitted CSS size, build-time perf budget                    |

The non-obvious lesson: every viable strategy requires a *lint or budget* to stay in shape. BEM with no lint is a slow-motion `!important` archive; Tailwind without arbitrary-value rules ends up with a custom design system smuggled through `[]` syntax; CSS-in-JS without a render-cost budget regresses responsiveness (TBT/INP) without anyone noticing. Pick the strategy you can govern, not the one with the prettiest demo.

## Migration Strategies

### BEM to Utility-First

The most common migration path. Teams typically adopt an incremental approach:

1. **Introduce utilities alongside BEM.** Use `@layer` to ensure utilities override BEM styles: the existing BEM CSS must go into an earlier layer, because unlayered styles beat every layer. New components use utilities; existing components keep BEM until touched.
2. **Extract design tokens.** Map BEM variable values to CSS custom properties (or Tailwind `@theme` tokens). This ensures visual consistency during the transition.
3. **Convert on touch.** When a BEM component is modified for a feature or bug fix, convert it to utilities. This amortizes migration cost across feature work.
4. **Lint for convergence.** Add stylelint rules that warn on new BEM-style selectors in files outside a legacy directory. This prevents regression.

The risk: partial migration means two mental models coexist. Define a clear boundary (e.g. "all files in `src/components/` use utilities; legacy pages keep BEM") and enforce it.

### Runtime CSS-in-JS to Zero-Runtime or CSS Modules

This migration is driven by performance concerns, RSC compatibility, or both. The pattern that worked for [Spot](https://www.spotvirtual.com/blog/why-were-breaking-up-with-css-in-js) and [Airbnb](https://medium.com/airbnb-engineering/airbnbs-trip-to-linaria-dc169230bd12):

1. **Audit dynamic style usage.** Categorize styled-component instances as static (no prop interpolation) or dynamic. Static components are straightforward to convert; dynamic ones require CSS custom properties or conditional class names.
2. **Introduce CSS Modules (or vanilla-extract / StyleX) alongside the existing CSS-in-JS layer.** Both can coexist in the same project. New components use the new system; existing ones migrate on touch.
3. **Replace dynamic styles with CSS custom properties.** Instead of `` background: ${props => props.color} ``, use `style={{ '--btn-color': props.color }}` and `background: var(--btn-color)` in CSS. This preserves dynamic behaviour without runtime CSS generation.
4. **Remove the runtime.** Once all components are migrated, remove styled-components or Emotion from dependencies. Verify SSR/hydration behaviour — removing runtime CSS-in-JS often simplifies the SSR pipeline significantly.

### The Migration Anti-Pattern

Avoid "big bang" rewrites. CSS migrations that attempt to convert the entire codebase in one pass invariably introduce visual regressions that are difficult to catch without comprehensive visual regression testing (e.g. [Chromatic](https://www.chromatic.com/), [Percy](https://percy.io/), [BackstopJS](https://github.com/garris/BackstopJS), or [Happo](https://happo.io/)). Incremental migration with clear boundaries is always safer.

## Decision Framework

No CSS architecture is universally superior. The right choice depends on project constraints.

```mermaid
%% Diagram: Choosing a CSS architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["Choosing a CSS\narchitecture"]) --> Build

    Build{"Build step\navailable?"} -->|"no"| BEM["BEM / naming convention\n(only viable option)"]
    Build -->|"yes"| RSC

    RSC{"React Server\nComponents in scope?"} -->|"yes"| NoRuntime["Avoid runtime CSS-in-JS\n(Emotion has no RSC story;\nstyled-components 6.3+ has limits)"]
    RSC -->|"no"| Dynamic
    NoRuntime --> Dynamic

    Dynamic{"Heavy runtime-driven\nstyles? (themes, viz, DnD)"} -->|"yes"| Hybrid["CSS Modules + custom properties\nor zero-runtime CSS-in-JS\n(StyleX, vanilla-extract, Panda)"]
    Dynamic -->|"no"| Authoring

    Authoring{"Authoring preference"} -->|"in templates"| Util["Utility-first\n(Tailwind v4, UnoCSS)"]
    Authoring -->|"co-located TS"| Zero["Zero-runtime CSS-in-JS\n(StyleX, vanilla-extract)"]
    Authoring -->|"plain CSS files"| Modules["CSS Modules\n+ design tokens"]
```

*Decision flow for choosing a CSS architecture in 2026: branch on build-step availability, then React Server Components requirement, then dynamic styling needs, and finally authoring preference.*

### Primary Decision Factors

**Team composition and scale.** Naming conventions (BEM) have the lowest tooling barrier but the highest coordination cost — they depend on every developer following the convention. Utility-first has a learning curve (as a rule of thumb, a week or two for the Tailwind vocabulary) but enforces consistency through constrained choices. CSS-in-JS has the highest tooling complexity but the lowest coordination cost — scoping is automatic.

**Build pipeline tolerance.** If you cannot add build tooling (static HTML, email templates, CMS embeds), naming conventions are the only option. If you have a modern bundler (Vite, webpack, Turbopack, esbuild), all options are available.

**Dynamic styling requirements.** If components need styles driven by runtime data (user-configurable themes, data-driven visualizations, drag-and-drop positioning), CSS custom properties or CSS-in-JS are necessary. Utility classes handle responsive and state variants well but struggle with truly arbitrary runtime values.

**Framework alignment.** React projects align well with CSS-in-JS (co-location) or CSS Modules. Tailwind works across all frameworks but pairs especially well with component frameworks where the component is the deduplication mechanism. Server-first frameworks (Astro, 11ty) favor utility-first or CSS Modules since they avoid client-side runtime.

**Performance budget.** Runtime CSS-in-JS adds measurable overhead — Spot measured Emotion renders at about 2× the time of Sass Modules (54 ms vs 28 ms); Airbnb measured ~1.6% TBT improvement on a 10% migration. If your performance budget is tight — especially on mobile — zero-runtime solutions (CSS Modules, vanilla-extract, Tailwind, StyleX) are preferable.

### Decision Matrix

The onboarding and design-system rows are judgement calls, not measurements.

| Factor                  | BEM / Convention | Utility-First | CSS Modules | CSS-in-JS (Zero-RT)  | CSS-in-JS (Runtime) |
| ----------------------- | ---------------- | ------------- | ----------- | -------------------- | ------------------- |
| **Build step required** | No               | Yes           | Yes         | Yes                  | Yes                 |
| **Scoping mechanism**   | Convention       | N/A (no names) | Automatic   | Automatic            | Automatic           |
| **Dead code elimination** | Manual         | Automatic     | Per file    | Automatic            | Bundler-dependent   |
| **Dynamic styles**      | CSS variables    | CSS variables | CSS variables | CSS variables       | Native (JS)         |
| **Type safety**         | No               | No            | Partial     | Full (vanilla-extract / StyleX) | Partial   |
| **Runtime cost**        | None             | None          | None        | None                 | Moderate            |
| **RSC compatible**      | Yes              | Yes           | Yes         | Yes                  | Limited             |
| **Team onboarding**     | Low              | Medium        | Low         | High                 | Medium              |
| **Design system fit**   | Good             | Excellent     | Good        | Excellent            | Good                |

### The Convergence Trend

The boundaries between paradigms are blurring. StyleX generates atomic CSS from JavaScript — much the same output as Tailwind, from a CSS-in-JS authoring model. Tailwind v4 uses CSS-native configuration — closer to "just CSS" than any previous version. CSS Modules with CSS custom properties handle most dynamic styling needs that once required CSS-in-JS. And `@layer` provides the cascade ordering that BEM and ITCSS achieved through convention.

The direction is clear: **static CSS extraction with build-time optimization**. Whether you write `bg-blue-500` in a template, `style({ background: 'blue' })` in TypeScript, or `.button { background: blue }` in a CSS Module, the compiled output converges toward small, scoped, cacheable CSS. The authoring model is a team preference; the output is increasingly the same.

## Takeaways

- The underlying choice is dependency direction: CSS that mirrors HTML, HTML that composes CSS, or tooling that binds the two.
- Each approach charges its complexity somewhere: BEM in human discipline, utility-first in learning a vocabulary, CSS-in-JS in the build or the runtime.
- Start from constraints (build step, framework, dynamic styling), then pick the authoring model the team can sustain.
- `@layer`, nesting, `@scope` and `:has()` remove many of the reasons these strategies were invented; runtime style generation is under the most pressure.
- Put tokens in CSS custom properties, fed from one source of truth.
- Every strategy needs a lint rule or a budget on its escape hatch.

## References

- [W3C CSS Cascading and Inheritance Level 5](https://www.w3.org/TR/css-cascade-5/) — `@layer` specification
- [W3C CSS Nesting Module](https://www.w3.org/TR/css-nesting-1/) — Native nesting specification
- [W3C CSS Cascading and Inheritance Level 6](https://www.w3.org/TR/css-cascade-6/) — `@scope` specification
- [W3C Selectors Level 4](https://www.w3.org/TR/selectors-4/#relational) — `:has()` pseudo-class specification
- [W3C CSS Containment Module Level 2](https://www.w3.org/TR/css-contain-2/) — `contain` property and `content-visibility`
- [W3C CSS Custom Properties for Cascading Variables Module Level 1](https://www.w3.org/TR/css-variables-1/) — CSS custom properties spec
- [W3C DTCG Design Tokens Format Module 2025.10](https://www.designtokens.org/tr/2025.10/format/) — first stable design-token JSON spec
- [Pigment CSS — MUI introduction (May 2024)](https://mui.com/blog/introducing-pigment-css/) — MUI's zero-runtime engine and RSC rationale (project since put on hold)
- [styled-components advanced usage — RSC mode](https://styled-components.com/docs/advanced) — App Router compatibility caveats
- [Adam Wathan — CSS Utility Classes and Separation of Concerns (2017)](https://adamwathan.me/css-utility-classes-and-separation-of-concerns/) — Original utility-first argument
- [Tailwind CSS v4.0 Blog Post](https://tailwindcss.com/blog/tailwindcss-v4) — Oxide engine and CSS-first config
- [Tailwind CSS Documentation — Theme Configuration](https://tailwindcss.com/docs/theme) — `@theme` directive and design tokens
- [Tailwind CSS v3 — Optimizing for Production](https://v3.tailwindcss.com/docs/optimizing-for-production) — Netflix Top 10 case figure (6.5 KB CSS)
- [Sam Magura — Why We're Breaking Up with CSS-in-JS (2022)](https://dev.to/srmagura/why-were-breaking-up-wiht-css-in-js-4g9b) — Emotion maintainer's performance analysis
- [Airbnb Engineering — Airbnb's Trip to Linaria (2022)](https://medium.com/airbnb-engineering/airbnbs-trip-to-linaria-dc169230bd12) — Runtime to zero-runtime migration with A/B test data
- [Meta Engineering — StyleX: A Styling Library for CSS at Scale (2025)](https://engineering.fb.com/2025/11/11/web/stylex-a-styling-library-for-css-at-scale/) — Atomic CSS-in-JS at Meta scale
- [Sanity — styled-components maintenance mode: A 40% faster fork (2025)](https://www.sanity.io/blog/cut-styled-components-into-pieces-this-is-our-last-resort) — `useInsertionEffect` adoption analysis
- [styled-components Discussion #5568](https://github.com/orgs/styled-components/discussions/5568) — Maintenance-mode announcement (March 2025)
- [MUI — Migrating to Pigment CSS](https://mui.com/material-ui/migration/migrating-to-pigment-css/) — opt-in migration guide
- [MUI Update: What we've been working on (January 2026)](https://mui.com/blog/2026-and-beyond/) — Pigment CSS put on hold
- [vanilla-extract Documentation](https://vanilla-extract.style/) — Type-safe zero-runtime CSS-in-JS
- [CSS Modules](https://github.com/css-modules/css-modules) — Original CSS Modules specification
- [Andy Bell — CUBE CSS](https://cube.fyi/) — Composition Utility Block Exception methodology
- [Harry Roberts — ITCSS and Skillshare](https://csswizardry.com/2018/11/itcss-and-skillshare/) — Inverted Triangle CSS in production
- [Nicole Sullivan — OOCSS Wiki](https://github.com/stubbornella/oocss/wiki) — OOCSS principles
- [Anthony Fu — Reimagine Atomic CSS](https://antfu.me/posts/reimagine-atomic-css) — UnoCSS design rationale
- [HTTP Archive Web Almanac 2025 — Page Weight](https://almanac.httparchive.org/en/2025/page-weight) — CSS bytes per page
- [React — useInsertionEffect API reference](https://react.dev/reference/react/useInsertionEffect) — CSS-in-JS injection hook
