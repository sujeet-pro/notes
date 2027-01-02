---
title: Design System Implementation and Scaling
description: "The engineering side of running a design system: architecture, tree-shakeable packaging, CI gates, codemods and deprecation, version drift across applications, and measuring real usage from code."
date: 2026-04-12
lastVerified: 2027-01-02
tags: [react, "design-systems", frontend, components]
---
# Design System Implementation and Scaling

Shipping the first components is the easy part of a design system. The cost shows up later, when thirty applications sit on different versions, an upgrade takes a sprint per team, and nobody can say which components are actually used. This note covers the engineering that keeps those costs down: how to build and package the system, how to change it without stranding consumers, and how to see what they really do with it.

It assumes the organisational side (funding, team shape, governance, champions, adoption metrics) is handled. That is the subject of [Design System Adoption: Foundations and Governance](design-system-adoption-foundations.md).

```mermaid
flowchart TB
    A["Architecture\ntokens, primitives, wrappers"]
    D["Distribution\npackages, exports, shared assets"]
    O["Operations\nCI gates, deprecation, usage data"]

    A -->|"ships through"| D
    D -->|"is consumed and measured by"| O
    O -.->|"decides what changes next"| A
```

*Three concerns that feed each other: architecture limits what distribution can do, and usage data should drive the next architectural change.*

## Architecture

### Framework strategy

| Approach | Gains | Costs |
| :--- | :--- | :--- |
| **Framework-specific** (React, Angular, Vue) | Idiomatic API, best developer experience | Tied to one framework; other stacks are left out or need a second implementation |
| **Framework-agnostic** (Web Components) | One implementation for every stack | Weaker framework integration (SSR, forms, typing) |
| **Hybrid** | Shared tokens and guidelines, idiomatic wrappers per framework | Several implementations to keep in step |

The hybrid approach fits most organisations with more than one stack. Tokens, design principles and accessibility requirements are platform-neutral and form the source of truth; each framework gets components that consume them and behave the way that framework's developers expect. It is also the part that survives a framework migration.

Decide this before building components. Changing it afterwards means rewriting them. Prototype the serious candidates with a small team and try the winner in two or three real applications before committing, because the theoretical advantages do not all survive contact with production.

Check the choice against a few signals once the pilots run: how long it takes to integrate a component into an existing project, what it does to bundle size and rendering time, which browsers in your support matrix misbehave, and how long common UI patterns take to build. A high integration cost usually means the architecture does not match how the teams work.

### Token pipeline

Design tokens encode design decisions as data. Taxonomy, naming and theming are covered in [Design Tokens and Theming Architecture](design-tokens-and-theming.md); what matters for scaling is that there is one source and one interchange format.

That format is the Design Tokens Community Group (DTCG) specification. It reached its [first stable version, 2025.10, on 28 October 2025](https://www.w3.org/community/design-tokens/2025/10/28/design-tokens-specification-reaches-first-stable-version/), as a [Final Community Group Report](https://www.designtokens.org/TR/2025.10/format/). It is _not_ a W3C Recommendation, but it is stable enough to build on. It standardises the JSON shape (`$value`, `$type`, `$description`), adds modern colour spaces such as Oklch and Display P3, and defines how tokens reference each other, so tools can exchange files without custom translation. Treat anything in your pipeline that cannot read or write it as a temporary adapter.

```mermaid
flowchart TB
    FIGMA["Figma variables\nor Tokens Studio"]
    DTCG["DTCG JSON\n$value, $type, $description"]
    SD["Style Dictionary"]
    TZ["Terrazzo"]
    WEB["Web: CSS variables, JS modules"]
    MOBILE["iOS Swift, Android resources"]

    FIGMA --> DTCG
    DTCG --> SD
    DTCG --> TZ
    SD --> WEB
    SD --> MOBILE
    TZ --> WEB
```

*The JSON file is the contract: design tooling and build tooling can change independently on either side of it.*

| Engine | Best for | Trade-off |
| :--- | :--- | :--- |
| **[Style Dictionary](https://styledictionary.com/)** | Multi-platform output (web, iOS, Android) with mature transforms | DTCG support landed in v4; v5 (current) still [lacks full `2025.10` parity](https://styledictionary.com/info/dtcg/) |
| **[Terrazzo](https://terrazzo.app/)** | DTCG-first, web-centred projects, including Tailwind output | Smaller plugin ecosystem; its [Swift and Android plugins](https://terrazzo.app/docs/) are newer than Style Dictionary's native transforms |

Style Dictionary is the usual default for multi-platform work; a working configuration is in the [tokens note](design-tokens-and-theming.md#style-dictionary-configuration). If you are still on v3, the [v4 migration](https://styledictionary.com/versions/v4/migration/) is the big step:

| Change | v3 | v4 and later | Why it matters |
| :--- | :--- | :--- | :--- |
| Token format | `value` / `type` | DTCG `$value` / `$type` as first-class | Interoperability with design tools |
| Classification | Category-Type-Item path | `$type` | Names no longer have to follow a fixed hierarchy |
| Transforms | [Transitive](https://styledictionary.com/reference/hooks/transforms/#transitive-transforms), synchronous | Transitive, optionally async | Multi-step alias chains with slow or remote work |
| Module and API | CommonJS, `extend()` | ESM, `new StyleDictionary(config)`, async `buildAllPlatforms()` | Build scripts need rewriting; runs in browsers |
| Extensions | Registered ad hoc | Grouped under `hooks` (`transforms`, `formats`, `actions`) | Clearer plugin surface |

Keep the tiers few. Primitives and semantic tokens are enough for most systems. Component tokens multiply maintenance (a 200-token semantic layer can grow into a few thousand tokens once every variant has its own bindings), so add them only when multi-brand or white-label work needs per-component control.

## Component layer

Component API design, versioning and contribution workflows are covered in [Component Library Architecture and Governance](component-library-architecture-and-governance.md). This section sticks to the decisions that affect scaling.

### Headless accessibility primitives

Focus management, keyboard interaction and ARIA wiring are easy to get subtly wrong, so build on a library that already does them.

| Library | Approach | Good fit |
| :--- | :--- | :--- |
| **[Radix Primitives](https://www.radix-ui.com/primitives)** | Unstyled components, with Radix Themes as an optional styled layer | Teams that want full styling control |
| **[React Aria](https://react-spectrum.adobe.com/react-aria/)** | Hooks plus unstyled components (`react-aria-components`) | Complex widgets, internationalisation, right-to-left |
| **[Headless UI](https://headlessui.com/)** | Small component set from the Tailwind team | Tailwind-based teams with modest needs |

Choose on accessibility coverage and API shape, not download counts. Wrap the library so that your public API does not expose its package layout: Radix, for one, now ships both a single `radix-ui` package and the granular `@radix-ui/react-*` packages.

### The server/client boundary

The App Router, where Server Components are the default, has been stable since [Next.js 13.4](https://nextjs.org/blog/next-13-4), and [Next.js 15](https://nextjs.org/blog/next-15) and later ship on React 19. A design system has to say which of its modules can render on the server.

```tsx title="interactive-button.tsx"
// Stateful wrappers live behind an explicit client boundary.
"use client"

import { useState, type ComponentProps } from "react"
import { Button } from "@company/design-system/button"

export function PendingButton({ action, ...props }: ComponentProps<typeof Button> & { action: () => Promise<void> }) {
  const [pending, setPending] = useState(false)

  async function run() {
    setPending(true)
    try {
      await action()
    } finally {
      setPending(false)
    }
  }

  return <Button {...props} disabled={pending} onClick={run} />
}
```

Keep presentational pieces free of state, effects and browser APIs so they stay server-safe. How much JavaScript this saves depends entirely on how much of the page can stay on the server, so measure it per application instead of promising a percentage.

An alternative distribution model sidesteps part of the problem: [shadcn/ui](https://ui.shadcn.com/docs) copies component _source_ into the consuming repository with a CLI, and describes itself as a code distribution platform, not a component library. Consumers get full control and pay for it with upgrades they now own. A reasonable split is packages for stable primitives and copyable recipes for higher-level patterns that teams will fork anyway.

### Compound components

Compound components avoid a growing pile of configuration props. Export the parts for flexibility and a preset for the common case.

```tsx title="dialog.tsx" collapse={1-3}
import * as RadixDialog from "@radix-ui/react-dialog"
import type { ReactNode } from "react"
import styles from "./dialog.module.css"

export const Dialog = {
  Root: RadixDialog.Root,
  Trigger: RadixDialog.Trigger,
  Portal: RadixDialog.Portal,
  Overlay: (props: RadixDialog.DialogOverlayProps) => (
    <RadixDialog.Overlay {...props} className={styles.overlay} />
  ),
  Content: (props: RadixDialog.DialogContentProps) => (
    <RadixDialog.Content {...props} className={styles.content} />
  ),
  Title: RadixDialog.Title,
  Description: RadixDialog.Description,
  Close: RadixDialog.Close,
}

export function ConfirmDialog(props: {
  trigger: ReactNode
  title: string
  description: string
  onConfirm: () => void
}) {
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>{props.trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay />
        <Dialog.Content>
          <Dialog.Title>{props.title}</Dialog.Title>
          <Dialog.Description>{props.description}</Dialog.Description>
          <Dialog.Close>Cancel</Dialog.Close>
          <Dialog.Close onClick={props.onConfirm}>Confirm</Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
```

### Storybook

Storybook is the common development and documentation environment for component libraries. Storybook 11 is current. The parts that matter for a design system:

- **Autodocs** generates API pages from component metadata for stories tagged [`autodocs`](https://storybook.js.org/docs/writing-docs/autodocs).
- The **a11y addon** runs axe against each story.
- The **Vitest addon** runs stories as interaction and accessibility tests in CI.
- The **Chromatic addon** adds visual regression review inside Storybook.

```typescript title=".storybook/main.ts"
import type { StorybookConfig } from "@storybook/react-vite"

const config: StorybookConfig = {
  stories: ["../src/**/*.stories.@(ts|tsx)"],
  addons: [
    "@storybook/addon-docs", // controls and actions are built in since 9
    "@storybook/addon-a11y",
    "@storybook/addon-vitest",
    "@chromatic-com/storybook",
  ],
  framework: "@storybook/react-vite",
}

export default config
```

Organise stories by what the component is for (forms, navigation, feedback), and give each component four kinds of story:

1. **Default**: typical use with sensible props.
2. **Variants**: every visual variant side by side.
3. **Interactive**: controls for the props.
4. **Edge cases**: loading, error, empty, very long text.

## Packaging and distribution

### Monorepo tooling

| Tool | Best fit | Watch out for |
| :--- | :--- | :--- |
| **[Turborepo](https://turborepo.com/)** | Frontend-heavy monorepos that want little configuration | No opinion on generators, module boundaries or releases; you assemble those |
| **[Nx](https://nx.dev/)** | Larger JS/TS monorepos that want affected-graph CI, generators, boundary lint rules and `nx release` | More conventions to learn |
| **[Bazel](https://bazel.build/)** or **[Pants](https://www.pantsbuild.org/)** | Polyglot monorepos already on them, with reproducible builds at very large scale | JavaScript support (Bazel's `rules_js`) is less ergonomic; rarely worth adopting for a library alone |

The choice matters less than **remote caching**. Without it, CI rebuilds and retests every package on every pull request, and the design system grows into the slowest pipeline in the company. With it, an unchanged `Button` restores its previous result in seconds.

### Package topology

| Topology | Consumer import | Release tooling | When it fits |
| :--- | :--- | :--- | :--- |
| **Single package** | `import { Button } from '@company/ds'` | One version | Small libraries where lockstep versions are fine |
| **Single package with subpath exports** | `import { Button } from '@company/ds/button'` | One version, several entry points | The sensible default |
| **One package per component** | `import { Button } from '@company/button'` | Independent versions per component | Large libraries with several contributing teams, or consumers that must pin individual components |

Subpath exports keep one version line while making the public API explicit in the `exports` map, so consumers do not depend on their bundler's tree-shaking heuristics. Move to per-component packages only when independent release cadence is worth the tooling.

### Library build

[Vite 8](https://vite.dev/blog/announcing-vite8) library mode builds with Rolldown, which accepts Rollup-style plugins. Plain Rollup is still a fine choice.

```typescript title="vite.config.ts"
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import dts from "vite-plugin-dts"
import { resolve } from "node:path"

export default defineConfig({
  plugins: [react(), dts()],
  build: {
    lib: {
      entry: resolve(__dirname, "src/index.ts"),
      formats: ["es", "cjs"],
      // use entryName: a fixed "index" collides once preserveModules emits many files
      fileName: (format, entryName) => `${entryName}.${format === "es" ? "mjs" : "cjs"}`,
    },
    rolldownOptions: {
      external: [/^react($|\/)/, /^react-dom($|\/)/, /^@radix-ui\//],
      output: {
        preserveModules: true, // one output file per source module
        preserveModulesRoot: "src",
      },
    },
  },
})
```

```json title="package.json"
{
  "name": "@company/design-system",
  "type": "module",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.mjs",
      "require": "./dist/index.cjs"
    },
    "./button": {
      "types": "./dist/button/index.d.ts",
      "import": "./dist/button/index.mjs",
      "require": "./dist/button/index.cjs"
    },
    "./styles.css": "./dist/styles.css"
  },
  "sideEffects": ["*.css"]
}
```

Dual ESM and CommonJS output has a typing trap: in a `"type": "module"` package a `.d.ts` file describes ESM, so a TypeScript consumer that `require`s the package under `nodenext` resolution gets the wrong types. Emit separate `.d.cts` declarations for the `require` branch, or ship ESM only if your consumers allow it. [Are The Types Wrong?](https://arethetypeswrong.github.io/) catches this in CI.

### CSS strategy

| Option | What you get | What it costs |
| :--- | :--- | :--- |
| One bundled CSS file | Simple for consumers | Unused styles ship too |
| Runtime CSS-in-JS (styled-components, Emotion) | Styles travel with components | Runtime overhead, awkward with Server Components |
| Build-time extraction (vanilla-extract, Linaria) | Per-component CSS without runtime cost | Needs compatible build tooling |

Bundled CSS with explicit [cascade layers](https://www.w3.org/TR/css-cascade-5/#layering) (`@layer reset, tokens, components, utilities`) is hard to beat for maintainability: consumers override by writing into a later layer instead of fighting specificity.

### Versioning and publishing

[Changesets](https://github.com/changesets/changesets) suits design systems. Contributors describe each change in a small Markdown file in the pull request; a bot collects them into a "Version Packages" pull request; merging it bumps versions, writes changelogs and publishes. Unlike `semantic-release`, which publishes on every merge, it lets you hold related changes for one coordinated release.

- Publish to a private registry (GitHub Packages, Artifactory, Verdaccio) from CI only.
- Declare React and other framework packages as [`peerDependencies`](https://docs.npmjs.com/cli/v10/configuring-npm/package-json#peerdependencies), so the application's copy is the one that runs. Too wide a range lets in incompatible majors; too narrow a range blocks consumers' upgrades.
- Mark peers needed by only some components, such as an animation library, with [`peerDependenciesMeta.optional`](https://docs.npmjs.com/cli/v10/configuring-npm/package-json#peerdependenciesmeta).
- Follow semantic versioning and publish the tested version matrix (React, TypeScript, Node, browsers).

## CI and release gates

The pipeline is part of the public contract: consumers learn what is guaranteed from what it catches.

```mermaid
flowchart TB
    PR((Pull request)) --> FAST["Lint, typecheck,\nunit and interaction tests"]
    FAST --> VR["Visual regression"]
    FAST --> A11Y["Accessibility"]
    FAST --> SIZE["Size budgets"]
    FAST --> BUILD["Library build"]
    VR & A11Y & SIZE & BUILD -->|"merge to main"| REL["Version Packages PR,\nthen publish"]
```

- **Fast feedback first.** A first stage measured in minutes keeps contributors from wandering off.
- **Independent gates run in parallel.** They do not depend on each other.
- **One release path.** A manual "just this hotfix" publish becomes the normal path if it exists.

### Visual regression

| Tool | Baselines | Flake handling | Best for |
| :--- | :--- | :--- | :--- |
| **[Chromatic](https://www.chromatic.com/)** | Hosted, branch-aware | Renders in a controlled cloud environment | Storybook-driven libraries |
| **[Percy](https://percy.io/)** | Hosted, branch-aware | Automated diff filtering | Cross-browser and full-page checks |
| **[Playwright `toHaveScreenshot`](https://playwright.dev/docs/test-snapshots)** | Image files in the repository | Yours to solve: mask dynamic regions, freeze animation, pin the OS and fonts | Self-hosted setups that treat baselines as code |

Chromatic's [TurboSnap](https://www.chromatic.com/docs/turbosnap/) uses the dependency graph to snapshot only stories affected by a change, which stops the bill growing with every component. Trigger Chromatic on `push` rather than `pull_request`: its [GitHub Actions docs](https://www.chromatic.com/docs/github-actions/) warn that baselines can be lost with `pull_request` events.

### Accessibility

Automated tools catch a useful share of problems, not all of them. Deque, which makes axe, reports that automated testing found [about 57% of issues by volume](https://www.deque.com/automated-accessibility-coverage-report/) in its audit data. The rest needs a person.

| Layer | Catches | Misses |
| :--- | :--- | :--- |
| **[axe-core](https://github.com/dequelabs/axe-core)** per story, via [`@storybook/addon-a11y`](https://storybook.js.org/addons/@storybook/addon-a11y) | Contrast, missing labels, ARIA misuse | Tab order, focus traps, whether the announcement makes sense |
| **[Pa11y CI](https://github.com/pa11y/pa11y-ci)** against the deployed Storybook | The same class of problems on real pages (set `runners: ["axe"]`; the default runner is HTML_CodeSniffer) | Interaction states unless scripted |
| **[Lighthouse CI](https://github.com/GoogleChrome/lighthouse-ci)** on the docs site | Page-level accessibility, performance and SEO regressions | Anything at component level |
| **Keyboard and screen reader pass** before each major release | What the tools cannot judge | Nothing you remember to test |

Run stories through the Vitest addon with [`parameters.a11y.test = 'error'`](https://storybook.js.org/docs/writing-tests/accessibility-testing) so violations fail the build.

> [!IMPORTANT]
> Automated checks set the floor, not the ceiling. A component that passes axe can still be unusable with a screen reader. Put the manual pass on the major-release checklist and keep it there.

### Size and performance budgets

A 2 KB regression in a button is paid by every application that ships it. Per-component budgets make that visible before release.

[`size-limit`](https://github.com/ai/size-limit) measures Brotli-compressed size by default (`gzip: true` switches); [`bundlewatch`](https://bundlewatch.io/) is an alternative.

```json title=".size-limit.json"
[
  { "name": "Button", "path": "dist/button/index.mjs", "limit": "3 kB", "ignore": ["react", "react-dom"] },
  { "name": "Dialog", "path": "dist/dialog/index.mjs", "limit": "8 kB", "ignore": ["react", "react-dom"] },
  { "name": "Everything", "path": "dist/index.mjs", "limit": "60 kB", "ignore": ["react", "react-dom"] }
]
```

Ignore peer dependencies, or you are charting React's size. Keep the budgets in the repository so raising one shows up in code review.

Size does not capture slow renders. For the heavy components (tables, comboboxes, date pickers), add a timing check with the [React Profiler](https://react.dev/reference/react/Profiler) or inside a Storybook play function. CI machines are noisy, so treat it as a smoke alarm for order-of-magnitude regressions, not a benchmark.

## Migration and change

### Adopting into existing applications

- **Greenfield first.** New projects adopt without changing working code, and produce the evidence that persuades the others.
- **Parallel development.** Replace legacy features one at a time, validate each in production, and decommission the old code only when the last one is done.
- **Strangler fig.** Martin Fowler's [name](https://martinfowler.com/bliki/StranglerFigApplication.html), from 2004, for growing a new system around an old one until the old one can be removed; the image comes from [strangler figs seen in Queensland](https://martinfowler.com/bliki/OriginalStranglerFigApplication.html). For UI, a router or feature flag decides per page whether the legacy or the new implementation renders.

```mermaid
flowchart TB
    REQ((Request)) --> ROUTER{"Route or flag"}
    ROUTER -->|"not yet migrated"| OLD["Legacy UI\n(shrinks)"]
    ROUTER -->|"migrated"| NEW["Design system UI\n(grows)"]
```

*Both systems run side by side until the legacy branch has no routes left.*

The strangler approach keeps risk low and costs you two systems for the duration, including the work of keeping shared state consistent between them. It is the wrong tool when the application is small enough to replace outright, when no routing or flag layer can sit in front of both, or when nobody will commit to the long tail. [AWS](https://docs.aws.amazon.com/prescriptive-guidance/latest/cloud-design-patterns/strangler-fig.html) and [Microsoft](https://learn.microsoft.com/en-us/azure/architecture/patterns/strangler-fig) describe the backend version of the same pattern.

Either way, start with one or two applications that are representative and have willing teams, and expect large ones to take months, not a sprint. Track the share of UI surface on the new components, and watch that the migration does not lose features, slow pages down or annoy users on the way.

### Codemods

Manual upgrades are why teams stay on old majors. A codemod is a script that rewrites their source for them, and [jscodeshift](https://github.com/facebook/jscodeshift) is the usual toolkit.

The trap is matching too much. This transform renames the design system's old `type="primary"` prop to `variant`, but `type="submit"` is a real HTML attribute, and an application may have its own `Button`. So it checks both the import and the value.

```typescript title="codemods/v3-to-v4/rename-button-variant.ts"
import type { API, FileInfo } from "jscodeshift"

const VARIANTS = new Set(["primary", "secondary", "danger"])

export const parser = "tsx"

export default function transformer(file: FileInfo, api: API) {
  const j = api.jscodeshift
  const root = j(file.source)

  // Local names under which the design system's Button is imported
  const buttons = new Set<string>()
  root
    .find(j.ImportDeclaration, { source: { value: "@company/design-system" } })
    .find(j.ImportSpecifier, { imported: { name: "Button" } })
    .forEach((path) => buttons.add(String(path.node.local?.name ?? "Button")))

  root
    .find(j.JSXOpeningElement)
    .filter((path) => path.node.name.type === "JSXIdentifier" && buttons.has(path.node.name.name))
    .forEach((path) => {
      for (const attr of path.node.attributes ?? []) {
        if (attr.type !== "JSXAttribute" || attr.name.name !== "type") continue
        const value = attr.value && "value" in attr.value ? attr.value.value : undefined
        if (typeof value === "string" && VARIANTS.has(value)) attr.name.name = "variant"
      }
    })

  return root.toSource({ quote: "single" })
}
```

It leaves expressions (`type={kind}`), spreads and subpath imports alone. A production codemod should at least report those so someone can check them.

Test codemods like components, with before and after fixtures:

```typescript title="codemods/v3-to-v4/__tests__/rename-button-variant.test.ts"
import { defineTest } from "jscodeshift/src/testUtils"

// Compares __testfixtures__/rename-button-variant/basic.input.tsx with basic.output.tsx
defineTest(__dirname, "rename-button-variant", null, "rename-button-variant/basic", { parser: "tsx" })
```

Publish them as their own package with a small CLI, one folder per migration:

```text
@company/design-system-codemods/
├── dist/           # compiled CLI
├── codemods/
│   ├── v2-to-v3/
│   │   ├── index.ts
│   │   └── transforms/
│   └── v3-to-v4/
│       ├── index.ts
│       └── transforms/
└── package.json
```

```bash
# all v3 to v4 transforms
npx @company/design-system-codemods v3-to-v4 ./src

# a single transform
npx @company/design-system-codemods v3-to-v4 ./src --transform rename-button-variant
```

| Change | Codemod value | Why |
| :--- | :--- | :--- |
| Component or prop rename, removed deprecated API | High | Mechanical and common |
| Changed prop values, restructured API | Medium | Needs context the script may not have |
| Changed behaviour | Low | Needs human judgement |

### Deprecation

A deprecation policy that only lives on a docs page gets ignored. It needs signals in the code and the tooling, and a calendar.

```mermaid
flowchart LR
    STABLE["Stable"] --> DEP["Deprecated\nwarnings, codemod ships"]
    DEP --> SUNSET["Sunset window\nchase remaining users"]
    SUNSET --> REMOVED["Removed\nin a major release"]
```

| Stage | Code signal | Docs signal | Tooling signal |
| :--- | :--- | :--- | :--- |
| **Stable** | None | Listed normally | None |
| **Deprecated** | `@deprecated` JSDoc, development-only `console.warn` | Badge with a one-line replacement | Codemod released at the same time |
| **Sunset** | Unchanged | Moved to a "Deprecated" page | Usage tracked; remaining teams contacted |
| **Removed** | Source deleted | Archived under "Removed in vX" | Codemod still installable for late upgraders; Figma component marked as removed |

Two rules do most of the work. Ship the codemod _with_ the deprecation, not later. State the sunset window in versions or dates, not "eventually".

Public examples to borrow from: [Polaris React's deprecation guidelines](https://github.com/Shopify/polaris-react-archive/blob/main/documentation/Deprecation%20guidelines.md) (deprecate now, remove in the next major; the repository is now archived), [Primer's component status](https://primer.style/product/getting-started/component-status/), and the [USWDS component lifecycle](https://designsystem.digital.gov/components/lifecycle/), with its four phases: Proposal, Development, Released and Deprecated.

### Visual refreshes without breaking changes

A redesign does not have to be a major version. If components read only semantic tokens, a new palette, radius or type scale is a remap of semantic tokens to new primitives, and consumers pick it up by upgrading. Version the tokens, ship a migration note for the places where the look changes meaningfully, and A/B test large visual changes before rolling them out to everyone. The same split protects you from framework churn: tokens, principles and accessibility requirements carry over even when every component has to be rewritten.

### A public example: SWAN

Vista publishes the documentation for its [SWAN design system](https://vista.design/swan/), which makes it a handy reference for what ships alongside the components: ESLint and Stylelint plugins, a Figma UI kit, a [live playground](https://vista.design/swan/tools/playground/) built on React Live, and [codemods](https://vista.design/swan/tools/codemods/) run through its own CLI. The codemod page makes a distinction worth copying: codemods shipped with a major version are breaking and safe to run only once, while those shipped with minor versions are idempotent and can be re-run.

Domain-specific components live outside the core in [Expansion Packs](https://vista.design/swan/get-started/expansion-packs/): owned by other teams, built on SWAN tokens and components so that system updates flow through, each with its own Storybook that a central documentation hub compiles together. It is a useful middle path between "the core team builds everything" and "every team forks".

Its [deprecation policy](https://vista.design/swan/get-started/deprecation/) has since moved away from the textbook lifecycle above. SWAN no longer waits for a major version to remove deprecated items: they are announced in a minor release, get a migration window of about six months, and are removed in a later minor once usage on the company's main website reaches zero. The docs say plainly that SWAN therefore does not follow semantic versioning, and tell applications outside that website to pin an exact version. That is a fair trade when one team can see and chase every consumer that matters, and a bad one when it cannot.

## Running across many applications

### Shared static assets

When several applications use the same fonts, icons and base CSS, each one serving its own copy means repeated downloads:

- `app-a.example.com/fonts/opensans.woff2`
- `app-b.example.com/fonts/opensans.woff2`
- `checkout.example.com/fonts/opensans.woff2`

The HTTP cache is keyed by URL, so three URLs are three cache entries, however identical the bytes. Serving them from one versioned location fixes that:

```text
https://assets.example.com/design-system/3.5.2/
├── fonts/
├── icons/sprite.svg
└── base.css
```

Applications then import from there:

```css title="app.css"
@import url("https://assets.example.com/design-system/3.5.2/base.css");

@font-face {
  font-family: "Open Sans";
  src: url("https://assets.example.com/design-system/3.5.2/fonts/opensans-regular.woff2") format("woff2");
}
```

A new release goes to a new path while applications that have not upgraded keep requesting the old one, so a rollout never causes a mass invalidation and each application moves at its own pace. One origin also means one place to set cache headers, audit and allow-list in CSP.

Know what the shared URL does and does not buy. Browser caches are _partitioned_: Chrome [keys its cache by the top-level site and frame site](https://developer.chrome.com/blog/http-cache-partitioning), and other engines apply similar [storage partitioning](https://privacycg.github.io/storage-partitioning/). A _site_ is the scheme plus registrable domain, so `app-a`, `app-b` and `checkout.example.com` are same-site and do share a cached copy; a different registrable domain does not. A public CDN no longer gives cross-site cache reuse.

Serve versioned paths with `Cache-Control: public, max-age=31536000, immutable`. [`immutable`](https://datatracker.ietf.org/doc/html/rfc8246) stops revalidation on an ordinary reload (a forced reload still refetches). Use it only where the bytes never change: put the full version or a content hash in the path. A major-only path such as `/v3/` served as `immutable` would never deliver patches to returning users.

For CORS, note that `Access-Control-Allow-Origin` [accepts one origin or `*`](https://fetch.spec.whatwg.org/#http-access-control-allow-origin), not a pattern such as `*.example.com`. Reflect an allow-listed origin and send `Vary: Origin`, or use `*` for assets that are truly public.

### Version drift

Different applications will run different versions. A made-up but typical case: the marketing site is on 3.2, the product application on 3.5, and checkout is still on 3.0 because it is also embedded in a native app's webview and cannot move until the native release does. Users see buttons and spacing change as they move between them.

- **Keep minor releases visually quiet.** Breaking visual changes go in majors, so minors can be taken without a design review.
- **Set a support window.** For example, production applications stay within three minors of the latest; fixes are not backported beyond it.
- **Make the version visible** (below). It turns "the design system is broken" into a reproducible report.
- **Keep baselines per supported version**, so a visual bug is compared with what that version should look like.
- **Share a shell.** Where applications must look like one product, keep header, navigation and footer on a single version and let the content inside vary.
- **Watch production.** Run visual comparisons of the same components across applications to see divergence before users report it.
- **For webviews, pin deliberately.** Keep `/checkout` current and `/checkout-legacy` pinned for older app builds, or have the native app send the version it expects in a header or query parameter. Give the pin an end date.

```html
<meta name="design-system-version" content="3.5.2" />
```

```javascript
// set by the package at runtime, for support and feature detection
window.__DESIGN_SYSTEM_VERSION__ // "3.5.2"
```

### Micro-frontends

Independently deployed applications on one page need a shared design system, and the tension is structural: sharing it gives visual consistency and smaller bundles but couples releases; bundling it per application gives independence at the price of duplicate code and visual drift. Micro-frontends solve an organisational problem (independent release cycles), so a team small enough to deploy together usually pays more for them than it gets back. The wider architecture is covered in [Micro-Frontends Architecture](../architecture/micro-frontends-architecture.md).

For runtime sharing, Module Federation's [Vite plugin](https://module-federation.io/integrations/build-tool/vite) is maintained by the Module Federation project; the older [`@originjs/vite-plugin-federation`](https://github.com/originjs/vite-plugin-federation) has had no npm release since April 2025. [Native Federation](https://native-federation.com/), with an [Angular adapter](https://github.com/native-federation/angular-adapter), builds the same idea on ES modules and [import maps](https://html.spec.whatwg.org/multipage/webappapis.html#import-maps).

```javascript title="module-federation-shared.js"
new ModuleFederationPlugin({
  name: "shell",
  shared: {
    react: { singleton: true, requiredVersion: "^19.0.0" },
    "react-dom": { singleton: true, requiredVersion: "^19.0.0" },
    "@company/design-system": { singleton: true, requiredVersion: "^3.0.0" },
  },
})
```

`singleton: true` means one copy is loaded, the [highest version on offer](https://webpack.js.org/plugins/module-federation-plugin/#singleton). A micro-frontend built against an older major gets the newer one and a console warning (or an error with `strictVersion`). So a major upgrade has to wait until every participant is tested against it, and one slow team holds everyone. Libraries between you and the application tighten the knot: if two SDKs both peer-depend on `^3`, both must release before anyone moves to 4.

Ways to loosen it (as long as a release stays backward compatible, the shell can upgrade the shared copy and micro-frontends pick it up without code changes):

- Components depend on interfaces for routing, analytics and state, injected through React context, never on the shell directly. This also makes them testable in isolation.
- Lint the layer boundaries: primitives import nothing from applications, business components import primitives, pages compose them.
- Allow deliberate duplication where isolation is worth the bytes: a payment flow with pinned dependencies, a legacy application that cannot upgrade, an experiment that needs another version. Track each one and give it an end date.

## Measuring adoption from code

Download counts and surveys say little about usage. The source code does.

### Finding who uses it

A scheduled job clones each repository, reads the dependency and, where present, analyses the code. The repository list lives in a config file, with the branch overridable because not everything is on `main`:

```yaml title="repo-config.yaml"
defaults:
  branch: main

repositories:
  - name: marketing-website
    team: growth
    url: https://github.com/company/marketing-website.git

  - name: legacy-checkout
    team: payments
    url: https://github.com/company/legacy-checkout.git
    branch: master
```

```mermaid
flowchart LR
    A["List repositories"] --> B["Clone"]
    B --> C["Read package.json"]
    C --> D["Analyse imports"]
    D --> E["Load into a warehouse"]
    E --> F["Dashboards and priorities"]
```

```typescript title="scan-repository.ts"
import { execFile } from "node:child_process"
import { glob, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { analyzeSource } from "./analyze-source"

const run = promisify(execFile)
const PKG = "@company/design-system"

export async function scanRepository(repo: { name: string; team: string; url: string; branch: string }) {
  const dir = await mkdtemp(join(tmpdir(), "ds-scan-"))
  try {
    await run("git", ["clone", "--depth=1", `--branch=${repo.branch}`, repo.url, dir])
    const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"))
    const range: string | null = manifest.dependencies?.[PKG] ?? manifest.devDependencies?.[PKG] ?? null

    const usages: ReturnType<typeof analyzeSource> = []
    if (range) {
      for await (const file of glob("src/**/*.{js,jsx,ts,tsx}", { cwd: dir })) {
        usages.push(...analyzeSource(await readFile(join(dir, file), "utf8"), file))
      }
    }

    return { repo: repo.name, team: repo.team, declaredRange: range, scannedAt: new Date().toISOString(), usages }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
```

Two things to add before trusting the numbers: read the lockfile, because a declared range is not the installed version, and walk workspaces, because a monorepo has many `package.json` files and source roots.

Run it on a schedule. The token needs read access to every repository on the list.

```yaml title=".github/workflows/repo-scanner.yml"
name: Design system adoption scan

on:
  schedule:
    - cron: "0 6 * * 1" # Mondays, 06:00 UTC
  workflow_dispatch:

jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "24"
      - run: npm ci
      - name: Let git clone private repositories
        run: git config --global url."https://x-access-token:${TOKEN}@github.com/".insteadOf "https://github.com/"
        env:
          TOKEN: ${{ secrets.REPO_SCANNER_TOKEN }}
      - name: Scan and load results
        run: npx tsx scripts/repo-scanner/index.ts
        env:
          WAREHOUSE_URL: ${{ secrets.WAREHOUSE_URL }}
```

### How they use it

Parse the source and count what is imported from the design system, which props are passed and where styling is overridden.

```typescript title="analyze-source.ts"
import { parse } from "@babel/parser"
import traverse from "@babel/traverse"
import { detectOverrides } from "./detect-overrides"

const PKG = "@company/design-system"

export function analyzeSource(code: string, file: string) {
  // JSX syntax in a plain .ts file would clash with <T> type assertions
  const ast = parse(code, {
    sourceType: "module",
    plugins: file.endsWith(".ts") ? ["typescript"] : ["jsx", "typescript"],
  })
  const imported = new Map<string, string>() // local name -> exported name
  const usages: { file: string; component: string; props: string[]; overrides: string[] }[] = []

  traverse(ast, {
    ImportDeclaration({ node }) {
      const source = node.source.value
      if (source !== PKG && !source.startsWith(`${PKG}/`)) return
      for (const s of node.specifiers) {
        if (s.type === "ImportSpecifier" && s.imported.type === "Identifier") {
          imported.set(s.local.name, s.imported.name)
        }
      }
    },
    JSXOpeningElement(path) {
      const { name, attributes } = path.node
      if (name.type !== "JSXIdentifier") return
      const component = imported.get(name.name)
      if (!component) return
      const props = attributes.map((a) => (a.type === "JSXAttribute" ? String(a.name.name) : "...spread"))
      usages.push({ file, component, props, overrides: detectOverrides(path) })
    },
  })

  return usages
}
```

Overrides are the most useful signal, because each one is a place where the API did not fit. Record which kind it was:

```typescript title="detect-overrides.ts"
import type { NodePath } from "@babel/traverse"
import type { JSXOpeningElement } from "@babel/types"

// Layout utilities that consumers are allowed to add
const ALLOWED_CLASS = /^(ds|u)-/

export function detectOverrides(path: NodePath<JSXOpeningElement>): string[] {
  const found: string[] = []

  for (const attr of path.node.attributes) {
    if (attr.type !== "JSXAttribute") continue
    if (attr.name.name === "style") found.push("inline-style")
    if (attr.name.name === "className") {
      const allowed =
        attr.value?.type === "StringLiteral" &&
        attr.value.value.split(/\s+/).every((c) => ALLOWED_CLASS.test(c))
      if (!allowed) found.push("custom-class")
    }
  }

  // path.parentPath is this element itself; the wrapper is one level further up
  const wrapper = path.parentPath.parentPath
  if (wrapper?.isJSXElement()) {
    const styled = wrapper.node.openingElement.attributes.some(
      (a) => a.type === "JSXAttribute" && a.name.name === "style",
    )
    if (styled) found.push("styled-wrapper")
  }

  return found
}
```

Static analysis still misses `styled(Button)`, CSS aimed at internal class names, namespace imports, re-exports and anything spread into props. Treat the counts as a lower bound.

### Loading the results

BI tools query a database; they do not collect rows themselves. Flatten the scan into one row per usage and load it into your warehouse.

```typescript title="upload-results.ts"
import type { scanRepository } from "./scan-repository"

type Warehouse = { insert(table: string, rows: object[]): Promise<void> }

export async function uploadResults(warehouse: Warehouse, results: Awaited<ReturnType<typeof scanRepository>>[]) {
  const rows = results.flatMap((r) =>
    r.usages.map((u) => ({
      scanned_at: r.scannedAt,
      repo: r.repo,
      team: r.team,
      version: r.declaredRange,
      file: u.file,
      component: u.component,
      props: JSON.stringify(u.props),
      overrides: u.overrides.join(","),
    })),
  )
  await warehouse.insert("design_system_usage", rows)
}
```

Useful views on top of that table:

- **Adoption**: repositories using the system, version spread and the trend.
- **Component popularity**: most used, and never used.
- **Override hotspots**: components and props that teams work around.
- **Team health**: version currency and override rate per team.
- **Codemod impact**: old API usages before and after a migration ships.

### What to do with it

| Metric | Question | Use |
| :--- | :--- | :--- |
| Usage per component | What matters most? | Where to spend stability and documentation effort |
| Prop frequency | Which options are used? | Simplify the API; question unused props |
| Override rate | Where does the component not fit? | Candidate variants or API changes |
| Version distribution | How far behind are consumers? | Which codemod to invest in |
| Zero-usage components | What is dead? | Deprecation candidates |

Some typical readings:

| Signal | Action |
| :--- | :--- |
| A heavily used component with a high override rate | Add variants or API for what people are overriding |
| A component with no usages anywhere | Deprecate it in the next major |
| A prop that almost nobody passes | Check the default, consider removing it |
| A large share of repositories two majors behind | Fix the codemod and talk to those teams |
| One team overriding far more than the rest | Find out whether it is an API gap or missing guidance |

Report by team, not by person, let teams see their own data, and ask "what is missing?" before "why aren't you compliant?". Otherwise the dashboard reads as surveillance.

### Discovery

Storybook shows what a component looks like and the docs site explains when to use it. Neither helps a developer who does not know the system exists. An internal developer portal such as [Backstage](https://backstage.io/) does: register the design system as a `Component` with `spec.type: library`, link its Storybook and docs, name the owning team, and record which applications depend on it. Link from the portal; do not rebuild Storybook inside it.

## Rollout and support

Team models, governance and champion networks are in the [adoption note](design-system-adoption-foundations.md). The mechanics that touch engineering:

- **Pilot with one or two willing teams**, and tell them the system is still maturing. Fix their problems fast; unresolved pilot issues become the stories other teams hear.
- **Ship the docs before the components.** Each component needs live examples, install and integration steps per framework, design rationale and troubleshooting. A question asked twice is a missing paragraph.
- **Separate announcements from help.** A read-only channel for releases and deprecations, a help channel, office hours, and a tracked intake form so requests do not vanish into chat history.
- **Rank requests by impact and effort**, weighted by how many teams ask and what the business needs next, and leave room for the system's own technical debt.

Usage data says whether the system is adopted, not whether it helps. Take a baseline before launch for the things you will later claim to improve:

| Area | Measures |
| :--- | :--- |
| Adoption | UI coverage, active teams, detachment and override rates |
| Efficiency | Time to build common features, UI bug count, onboarding time |
| Quality | Accessibility conformance, visual consistency audits, bundle size and load time |
| People | Internal user satisfaction, support volume and response time |

## Failure modes

The thresholds are starting points for alerts, not research findings.

| Failure | What it looks like | Likely cause | Early signal |
| :--- | :--- | :--- | :--- |
| **Frozen system** | No release for months; bug reports dry up | No funded owner | Release cadence |
| **Detachment cascade** | Teams treat the system as a starter kit | API gaps | Override rate above about 25% |
| **Version cliff** | A new major stalls below half of consumers | No codemod, or a weak one | Version share two months after the codemod ships |
| **CI theatre** | Gates are green, production has visual and a11y bugs | Stale baselines, default states only, generous budgets | Compare escaped bugs with what CI checked |
| **Token sprawl** | Thousands of tokens nobody can choose between | Component tokens added by default | Token count growth; require a reason per component token |
| **Micro-frontend deadlock** | One application blocks an upgrade for months | Singleton sharing with no window or exit | Age of the oldest participant's version |
| **The wrapped component** | One team wraps `Button` in its own styled version everywhere | API gap, or a surface with different needs | One component and team pair with mostly overridden usages |
| **Documentation rot** | Examples no longer compile | Docs built separately from the package | Build the docs against the published package |

All of these are visible in data, but only if the data is being collected before the problem starts.

## Summary

- Share tokens and principles across frameworks; write idiomatic components per framework.
- One DTCG source, transformed per platform.
- Build accessibility on an existing primitive library, and still test by hand.
- One package with subpath exports until release cadences really diverge.
- Gate visual changes, accessibility and size in CI; publish only from CI.
- Ship every deprecation with its codemod and an end date.
- Expect version drift; set a window and make versions visible.
- Measure usage from source code, and let it set the roadmap.

## References

**Specifications**

- [Design Tokens Format Module 2025.10](https://www.designtokens.org/TR/2025.10/format/)
- [RFC 8246: HTTP Immutable Responses](https://datatracker.ietf.org/doc/html/rfc8246)
- [Fetch: `Access-Control-Allow-Origin`](https://fetch.spec.whatwg.org/#http-access-control-allow-origin)
- [Semantic Versioning](https://semver.org/)

**Tools**

- [Style Dictionary](https://styledictionary.com/) and [Terrazzo](https://terrazzo.app/)
- [Radix Primitives](https://www.radix-ui.com/primitives), [React Aria](https://react-spectrum.adobe.com/react-aria/), [Headless UI](https://headlessui.com/)
- [Storybook](https://storybook.js.org/), [Chromatic](https://www.chromatic.com/), [Playwright visual comparisons](https://playwright.dev/docs/test-snapshots)
- [jscodeshift](https://github.com/facebook/jscodeshift), [Changesets](https://github.com/changesets/changesets), [size-limit](https://github.com/ai/size-limit)
- [axe-core](https://github.com/dequelabs/axe-core), [Pa11y CI](https://github.com/pa11y/pa11y-ci)

**Practice**

- [Martin Fowler: Strangler Fig Application](https://martinfowler.com/bliki/StranglerFigApplication.html)
- [Nathan Curtis: Team Models for Scaling a Design System](https://medium.com/eightshapes-llc/team-models-for-scaling-a-design-system-2cf9d03be6a0)
- [Vista SWAN](https://vista.design/swan/) and [Shopify Polaris](https://shopify.dev/docs/api/polaris): public design system documentation

**Related notes**

- [Design System Adoption: Foundations and Governance](design-system-adoption-foundations.md)
- [Design Tokens and Theming Architecture](design-tokens-and-theming.md)
- [Component Library Architecture and Governance](component-library-architecture-and-governance.md)
