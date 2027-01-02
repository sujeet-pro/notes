---
title: Component Library Architecture and Governance
description: "Compound component APIs, controlled/uncontrolled patterns, SemVer governance, federated contribution models, and quality gates for building React component libraries that teams actually adopt."
date: 2026-02-02
lastVerified: 2027-01-02
tags: [react, "design-systems", frontend, components]
---
# Component Library Architecture and Governance

A component library is a product with internal customers. It lives or dies on API stability, a workable contribution path and dull operational discipline. This note covers API design, packaging, theming, versioning, governance and quality gates. The examples are React, though most of it carries to other frameworks. Funding, team shape and rollout are covered in [Design System Adoption: Foundations and Governance](design-system-adoption-foundations.md).

```mermaid
%% Diagram: Library-as-product overview — API, governance, and operations layers
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph API["Component API Layer"]
        direction LR
        COMP[Compound Components]
        POLY[Polymorphic Props]
        A11Y[Built-in A11y]
    end

    subgraph GOV["Governance Layer"]
        direction LR
        RFC[RFC Process]
        CONTRIB[Contribution Model]
        REVIEW[Review Gates]
    end

    subgraph OPS["Operations Layer"]
        direction LR
        VER[Versioning]
        DOCS[Documentation]
        METRICS[Adoption Metrics]
    end

    API --> GOV
    GOV --> OPS
    OPS -->|Feedback| API
```

*Component libraries operate as products with three interconnected layers: API design shapes developer experience, governance manages change, and operations ensure sustainable adoption.*

## Component API Design Principles

API design determines whether teams adopt your library or route around it. The goal is flexibility without complexity—components that handle common cases simply while enabling advanced customization.

### Composition Patterns

The compound component pattern solves the "prop explosion" problem. Instead of passing every option to a single component, related pieces compose together:

```tsx title="Dialog compound components" collapse={1-4, 18-20}
import { Dialog } from "@acme/ui"

// Usage - explicit, composable structure
function ConfirmDialog({ onConfirm, onCancel }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger>Delete Item</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay />
        <Dialog.Content>
          <Dialog.Title>Confirm Deletion</Dialog.Title>
          <Dialog.Description>This action cannot be undone.</Dialog.Description>
          <Dialog.Close onClick={onCancel}>Cancel</Dialog.Close>
          <button onClick={onConfirm}>Confirm</button>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
```

The parent component (`Dialog.Root`) manages shared state via React Context. Child components access state through that context. This pattern provides explicit structure without prop drilling and enables consumers to omit pieces they don't need.

```mermaid
%% Diagram: Compound Component Context Flow
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph CONSUMER["Consumer JSX"]
        ROOT["Dialog.Root (provider)"]
        TRIG["Dialog.Trigger"]
        PORTAL["Dialog.Portal"]
        OVERLAY["Dialog.Overlay"]
        CONTENT["Dialog.Content"]
        TITLE["Dialog.Title"]
        CLOSE["Dialog.Close"]
    end

    subgraph CTX["Shared React Context"]
        STATE["open / setOpen"]
        IDS["aria ids"]
        REFS["focus refs"]
    end

    ROOT -- "provides" --> CTX
    TRIG -- "useDialogContext" --> CTX
    OVERLAY -- "useDialogContext" --> CTX
    CONTENT -- "useDialogContext" --> CTX
    TITLE -- "useDialogContext" --> CTX
    CLOSE -- "useDialogContext" --> CTX

    PORTAL -- "renders into document.body" --> CONTENT
```

*Compound components share state through a Context provider on the root; descendants read open state, ARIA ids, and focus refs without prop drilling.*

Radix UI, Headless UI, and Chakra UI all use this pattern. The alternative, a single `<Dialog>` component with 15+ props, is hard to learn, harder to type, and painful to extend.

**Trade-offs**: Compound components require more JSX to use correctly. Simple use cases take more lines than a single-component API. The explicit structure is worth it for complex components but overkill for primitives like `Button`.

### Controlled vs Uncontrolled Components

Components should support both controlled and uncontrolled modes. Controlled components receive state externally via props:

```tsx title="Controlled input" mark={3,5}
function ControlledExample() {
  const [value, setValue] = useState("")

  return <Input value={value} onChange={(e) => setValue(e.target.value)} />
}
```

Uncontrolled components manage state internally:

```tsx title="Uncontrolled input" mark={3}
function UncontrolledExample() {
  const inputRef = useRef<HTMLInputElement>(null)

  return <Input ref={inputRef} defaultValue="" />
}
```

**Design rule**: A component must not switch between controlled and uncontrolled modes during its lifetime. React will warn if `value` changes from `undefined` to a defined value, indicating the component switched modes.

Controlled mode enables validation on every keystroke and predictable state management. Uncontrolled mode works better for non-React integrations and reduces re-renders for large forms.

```mermaid
%% Diagram: Controlled vs Uncontrolled state ownership
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph CONTROLLED["Controlled mode"]
        direction TB
        APP1["Consumer state<br/>(useState)"]
        COMP1["<Input value onChange />"]
        APP1 -- "value prop" --> COMP1
        COMP1 -- "onChange event" --> APP1
    end

    subgraph UNCONTROLLED["Uncontrolled mode"]
        direction TB
        COMP2["<Input defaultValue ref />"]
        INTERNAL["Internal useState<br/>inside component"]
        APP2["Consumer ref<br/>(read on demand)"]
        COMP2 -- "owns" --> INTERNAL
        APP2 -. "ref.current.value" .-> COMP2
    end

    CONTROLLED ~~~ UNCONTROLLED
```

*Controlled vs uncontrolled state ownership. Mixing the two modes during a single component's lifetime is what triggers React's mode-switch warning.*

### Polymorphic Components

The `as` prop allows consumers to change the rendered element:

```tsx title="Polymorphic button usage"
<Button as="a" href="/dashboard">
  Go to Dashboard
</Button>
```

This keeps styling and behavior while rendering the appropriate semantic element. Chakra UI and Styled Components use this pattern extensively; MUI offers the same thing through its `component` prop.

Radix UI takes an alternative approach with `asChild`:

```tsx title="asChild pattern"
<Dialog.Trigger asChild>
  <Button variant="outline">Open Dialog</Button>
</Dialog.Trigger>
```

When `asChild={true}`, the component clones the child element instead of rendering its default DOM element. Props and behavior pass to the child. This keeps DOM semantics explicit—consumers see exactly what renders.

**TypeScript complexity**: Polymorphic components require advanced typing to infer the correct props for the `as` target. Maintaining the inference is non-trivial — Radix's own attempt at a shared utility (`@radix-ui/react-polymorphic`) was [sunsetted in April 2022](https://github.com/radix-ui/primitives/pull/1331) in favor of `asChild`-based composition powered by [`@radix-ui/react-slot`](https://www.radix-ui.com/primitives/docs/utilities/slot). Most libraries that still ship an `as` prop now hand-roll the generics inside their own component types instead of depending on a shared package.

`asChild` sidesteps the inference problem entirely: the child element is the source of truth for the rendered tag, and `Slot` only needs to merge props, refs, and event handlers onto whatever the consumer passed in. The trade-off is shape: consumers must always pass exactly one valid React element child, and class merging or focus behavior on the wrapped child becomes the consumer's concern.

### Accessibility Built Into APIs

Accessibility implementation belongs in the component library, not consumer code. Components should handle:

- **ARIA attributes**: `aria-expanded`, `aria-controls`, `aria-labelledby`
- **Focus management**: Trapping focus in modals, restoring focus on close
- **Keyboard navigation**: Arrow keys for menus, Escape to close
- **Role semantics**: Correct `role` attributes for custom widgets

[Radix Primitives](https://www.radix-ui.com/primitives) implements [WAI-ARIA Authoring Practices](https://www.w3.org/WAI/ARIA/apg/) for all components. [React Aria](https://react-spectrum.adobe.com/react-aria/) (Adobe) provides hooks and components with built-in behavior, adaptive interactions, and internationalization (i18n). The goal is zero-cost abstractions—accessibility without forcing styling opinions. Note that React Aria Components did **not** adopt a Radix-style `asChild`; instead every component takes a [`render` prop](https://react-aria.adobe.com/customization) for swapping the DOM element, alongside exported contexts and low-level hooks.[^react-aria-aschild]

**Why this matters**: implementing accessible dialogs, comboboxes, or disclosure widgets correctly is difficult. Getting focus management right requires handling edge cases most developers won't discover until production. Centralizing this logic in the library means fixing it once benefits everyone — and tracking the WAI-ARIA APG patterns directly is a more reliable target than individual product fixes.

[^react-aria-aschild]: Adobe maintainers argued in [issue #5321](https://github.com/adobe/react-spectrum/issues/5321) that `asChild` makes it too easy to break accessibility and behaviour; the `render` prop arrived in [PR #9499](https://github.com/adobe/react-spectrum/pull/9499) (January 2026).

## Packaging Topologies and Tree-Shaking

Packaging shape decides what consumers can actually leave out of their bundles. Three topologies dominate, and the right choice depends on how independently the components evolve, not on how many components exist.

```mermaid
%% Diagram: Packaging topologies for component libraries
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph SINGLE["Single package (@acme/ui)"]
        direction LR
        S_ENTRY["package.json<br/>main + module + exports['.']"]
        S_BARREL["src/index.ts<br/>(barrel)"]
        S_COMP["Button, Dialog,<br/>Input, Table, ..."]
        S_ENTRY --> S_BARREL --> S_COMP
        S_NOTE["Tree-shaking depends on<br/>sideEffects flag + ESM build"]
    end

    subgraph SUBPATH["Single package, subpath exports"]
        direction LR
        SP_ENTRY["package.json exports<br/>'.', './button', './dialog'"]
        SP_BTN["dist/button/*"]
        SP_DLG["dist/dialog/*"]
        SP_ROOT["dist/index.js<br/>(thin barrel)"]
        SP_ENTRY --> SP_BTN
        SP_ENTRY --> SP_DLG
        SP_ENTRY --> SP_ROOT
        SP_NOTE["Consumer:<br/>import { Button } from '@acme/ui/button'"]
    end

    subgraph PER["Per-component packages"]
        direction LR
        P_BTN["@acme/button"]
        P_DLG["@acme/dialog"]
        P_INPUT["@acme/input"]
        P_TOK["@acme/tokens"]
        P_NOTE["Independent versions<br/>+ explicit peer deps"]
    end

    SINGLE -. "scale up<br/>(many consumers, mixed needs)" .-> SUBPATH
    SUBPATH -. "scale up further<br/>(diverging cadences)" .-> PER
```

*Packaging topologies. The progression on the bottom is what teams typically grow into; do not start at the right.*

### Topology 1 — single package with a barrel

The default shape. One npm package (`@acme/ui`), one `src/index.ts` re-exporting every component, one `dist/` with both ESM and CJS builds. Consumers do `import { Button } from "@acme/ui"`.

This is the lowest-friction option for both library authors and consumers. The risk is that a naive barrel + CJS build defeats tree-shaking — every component the barrel touches lands in the consumer's bundle whether or not they use it.

### Topology 2 — single package with subpath exports

Same monolithic publish, but `package.json` exposes per-component entry points via the `exports` field:

```json title="package.json (subpath exports)" mark={3,8-13}
{
  "name": "@acme/ui",
  "sideEffects": ["**/*.css"],
  "type": "module",
  "main": "./dist/index.cjs",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js", "require": "./dist/index.cjs" },
    "./button": { "types": "./dist/button/index.d.ts", "import": "./dist/button/index.js" },
    "./dialog": { "types": "./dist/dialog/index.d.ts", "import": "./dist/dialog/index.js" },
    "./tokens.css": "./dist/tokens.css"
  }
}
```

Consumers can opt into per-component imports — `import { Button } from "@acme/ui/button"` — which gives them deterministic tree-shaking even when their bundler is conservative about the root barrel. Subpath exports also prevent deep imports into private internals (`@acme/ui/internal/use-controllable-state` is not in the map, so it cannot be imported).

### Topology 3 — per-component packages

Each component is its own npm package: [`@atlaskit/button`](https://atlaskit.atlassian.com/get-started), `@atlaskit/modal-dialog`, `@atlaskit/tokens`. Atlassian ships its design system this way; Carbon ships the opposite shape (a single [`@carbon/react`](https://carbondesignsystem.com/developing/frameworks/react/) plus auxiliary packages like `@carbon/icons-react`, `@carbon/elements`, and a separate `@carbon/ibm-products` library on top).

Per-component packages buy:

- Independent SemVer cadences. A bug-fix in `@acme/button` does not force every consumer to re-test `@acme/dialog`.
- Cleaner ownership boundaries when components are owned by different sub-teams.
- Smaller install graphs for consumers that only need a handful of components.

They cost:

- Cross-component refactors become coordinated multi-package releases.
- Peer-dependency drift across packages is a permanent maintenance tax.
- Toolchain complexity goes up — you almost certainly need a monorepo and a release tool (see below).

> [!TIP]
> Start at topology 1, evolve to topology 2 the moment you ship to more than one consumer with a real bundle-size budget, and only move to topology 3 when component cadences genuinely diverge or when ownership is so distributed that one shared release train hurts more than it helps.

### Tree-shaking and the `sideEffects` flag

Tree-shaking is the bundler's job, but library authors set the rules of engagement.

| Knob                            | What it does                                                                              | Default to ship                                                                            |
| :------------------------------ | :---------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------- |
| `"sideEffects": false`          | Tells the bundler that no module in the package mutates global state on import.[^webpack-side-effects] | Set it. List exceptions explicitly.                                                        |
| `"sideEffects": ["**/*.css", "./src/polyfill.ts"]` | Whitelists files the bundler must keep even if their exports look unused. | Use this when components inject CSS or set up a polyfill on import.                        |
| `"type": "module"` + `"exports"` | Routes ESM consumers to the ESM build.                                                    | Always; CJS tree-shakes poorly.                                                          |
| Preserve module shape on build  | Output one file per source module instead of one big bundle.                              | In Rollup: `output.preserveModules: true`. In Vite library mode: the same option under `build.rolldownOptions.output` (`rollupOptions` before Vite 8).  |
| Avoid default-export objects    | A default export of `{ Button, Dialog }` is opaque to most bundlers; named exports are not. | Always use named exports for components.                                                   |
| `/* @__PURE__ */` annotations   | Tells the bundler that a top-level call (`createComponent(...)`) is safe to drop if unused. | Use sparingly, only for `forwardRef` / `memo` wrappers and HOCs.                            |

[^webpack-side-effects]: The semantics and tree-shaking guarantees of `sideEffects` are normative in the [webpack tree-shaking guide](https://webpack.js.org/guides/tree-shaking/); Rollup reads the same field through `@rollup/plugin-node-resolve`, and Vite's built-in resolver honours it too.

CSS is the most common foot-gun: any component that does `import "./button.css"` for its side-effect-imported stylesheet **is** a side-effect for the bundler's purposes, and a blanket `"sideEffects": false` will silently strip those imports out of the consumer's bundle. The fix is the array form, not turning the flag off.

### Monorepo and release tooling

If the library spans more than a handful of packages or a single team, the build orchestration and release tooling stop being optional.

- **[Turborepo](https://turborepo.dev/)** — task graph + remote cache, minimal config. Pairs well with **[Changesets](https://github.com/changesets/changesets)** for SemVer + per-package release notes. The default for greenfield component libraries.
- **[Nx](https://nx.dev/)** — fuller-featured: code generators, module-boundary enforcement, `nx release`. Worth the ramp when you have non-trivial cross-package dependencies or want enforced architectural rules.
- **[Lerna](https://lerna.js.org/)** — historically the standard, now [maintained on top of Nx](https://lerna.js.org/docs/legacy-package-management) and pruned down to versioning + publishing (`lerna version`, `lerna publish`). Legacy `lerna bootstrap` / `lerna add` / `lerna link` were removed in favor of native pnpm / npm / yarn workspaces. Pick it specifically when its publish workflow is what you want; for build orchestration, Nx or Turborepo are the modern choices.

Whichever you pick, treat versioning as a build artifact: the release process should produce a changelog entry per package per change, not a hand-edited `CHANGELOG.md`.

## Theming and Tokens Architecture

Theming is the part of a component library that disappears when it works and goes loudly wrong when it doesn't. The architectural goal is to keep design decisions (color, spacing, typography, motion) **out** of component source and **in** a token pipeline that fans those decisions out to every consuming surface.

### Token tiers

Most mature systems organize tokens in three tiers, even when the spec doesn't formally name them:

| Tier         | Aliased to    | Examples                                              | Owned by             |
| :----------- | :------------ | :---------------------------------------------------- | :------------------- |
| Primitive    | Raw values    | `color.gray.700 = #2F2F33`, `space.4 = 16px`         | Brand / design lead  |
| Semantic     | Primitive     | `color.text.primary = {color.gray.900}`              | Design system core   |
| Component    | Semantic      | `button.primary.background = {color.background.brand}` | Component owner      |

Components depend on **component tokens**, which alias to **semantic tokens**, which alias to **primitive tokens**. Re-skinning the system means swapping the primitive layer; introducing a dark theme means swapping the semantic layer; product theming overrides land at the component layer. Adobe's [Spectrum](https://spectrum.adobe.com/page/design-tokens/) documents this split (primitive, semantic, and component-specific tokens), and advises keeping the component tier deliberately small.

### The W3C DTCG format

The [Design Tokens Community Group](https://www.w3.org/community/design-tokens/) hit its first stable revision — [Format Module 2025-10](https://www.designtokens.org/tr/2025.10/format/) — in October 2025. The spec defines the JSON shape (a token is `{ "$value": ..., "$type": ..., "$description": ... }`), aliasing syntax (`{group.token}`), value types (such as color and dimension, both object-valued), composite types (such as shadow and typography), and groupings.

```json title="tokens.json (DTCG)" mark={3,12,16}
{
  "color": {
    "$type": "color",
    "brand": {
      "primary": {
        "$value": { "colorSpace": "srgb", "components": [0.231, 0.51, 0.965], "hex": "#3b82f6" }
      }
    },
    "text": { "primary": { "$value": "{color.brand.primary}" } }
  },
  "space": {
    "$type": "dimension",
    "4": { "$value": { "value": 16, "unit": "px" } }
  },
  "button": {
    "primary": {
      "background": { "$value": "{color.brand.primary}", "$type": "color" }
    }
  }
}
```

The format is deliberately tooling-neutral: Figma variables, design tools (Tokens Studio, zeroheight), and build pipelines (Style Dictionary, Terrazzo, formerly Cobalt UI) are converging on the same JSON, though support for the 2025.10 revision is still uneven: Style Dictionary's [DTCG page](https://styledictionary.com/info/dtcg/) says full support is work in progress in v5. Treating DTCG as the interchange format — with Figma on one side and the build pipeline on the other — avoids the historical anti-pattern of designers and engineers maintaining parallel sources of truth.

### Style Dictionary as the build pipeline

[Style Dictionary](https://styledictionary.com/info/architecture/) is a widely used tool that turns DTCG JSON into platform outputs. The pipeline is linear and configurable at every step:

```mermaid
%% Diagram: Token transformation pipeline (DTCG -> Style Dictionary -> platform outputs)
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph SOURCE["Source of truth"]
        FIGMA["Figma variables<br/>(designer-owned)"]
        TOKENS["DTCG JSON tokens<br/>(.tokens.json)"]
        FIGMA -- "export plugin" --> TOKENS
    end

    subgraph SD["Style Dictionary pipeline"]
        direction TB
        PARSE["Parse + deep-merge<br/>token files"]
        PRE["Preprocessors<br/>(tier prefixes, theme split)"]
        TRANS["Transforms<br/>(color, dimension, name)"]
        ALIAS["Resolve aliases<br/>{color.brand.primary}"]
        FORMAT["Formatters<br/>(per platform)"]
        PARSE --> PRE --> TRANS --> ALIAS --> FORMAT
    end

    subgraph OUT["Platform outputs"]
        CSS["CSS custom properties<br/>(:root, [data-theme=dark])"]
        TS["TypeScript const<br/>+ d.ts"]
        IOS["iOS Swift / Android XML"]
        TW["Tailwind / Panda config"]
    end

    TOKENS --> PARSE
    FORMAT --> CSS
    FORMAT --> TS
    FORMAT --> IOS
    FORMAT --> TW

    CSS -. "consumed by" .-> LIB["Component library<br/>(theming + dark mode)"]
    TS -. "consumed by" .-> LIB
```

*DTCG tokens are the source of truth; Style Dictionary is the build pipeline. Components only ever consume the platform-specific outputs, never the raw JSON.*

The pipeline stages, from the official [Style Dictionary architecture docs](https://styledictionary.com/info/architecture/), are: parse config → load and merge token files → preprocess → transform values (color spaces, units, naming conventions) → resolve aliases → format per platform → run actions (asset copy, etc.).

The output you ship is the **artifact**, not the JSON. For a React library that usually means:

- A `tokens.css` with `:root { --color-text-primary: ...; }` and `[data-theme="dark"]` overrides for the runtime CSS variables.
- A `tokens.ts` with the same values typed as a `const` for places where the variable indirection isn't acceptable (RN, Canvas, charts).
- An optional Tailwind / Panda config so consumers using those engines pick up the token names directly.

Components reference variables, never literal values: `background: var(--color-button-primary-background)`. That single discipline is what makes runtime theming, dark mode, and per-product brand overrides possible without forking components.

## Versioning, Deprecation, and Upgrade Paths

Versioning signals stability to consumers. Get it wrong and teams will pin to old versions indefinitely rather than risk breakage.

### Semantic Versioning for Component Libraries

SemVer (Semantic Versioning) uses `MAJOR.MINOR.PATCH`:

- **Major**: Breaking changes to existing APIs
- **Minor**: New features without breaking existing functionality
- **Patch**: Bug fixes and documentation updates

This seems obvious, but the definition of "breaking change" matters. In component libraries, breaking changes include:

- Removing or renaming props
- Changing default values
- Altering event handler signatures
- Modifying DOM structure (affects selectors in tests)
- Changing TypeScript types

**Design decision**: some teams version the entire library (monolithic — all components at v3.2.1). Others version per-component (Button v2.1.0, Dialog v1.4.0). Independent package versioning raises overhead, but it can be worth it when large systems need different release cadences and clearer ownership boundaries. In a monorepo, [Changesets](https://github.com/changesets/changesets) is the most common way to drive per-package SemVer bumps from PR-attached intent files; `lerna version` and `nx release` cover the same ground inside their respective toolchains.

### Deprecation Patterns

Deprecation requires lead time. The standard flow:

1. Mark component as deprecated in code and design library
2. Issue a minor release with deprecation warnings (console warnings in development)
3. Document migration path—what replaces it, how to migrate
4. Maintain at least one minor release cycle before removal
5. Remove in the next major version

**Rolling deprecation** spreads impact over time. Instead of deprecating 10 components simultaneously, deprecate 2-3 per minor release. Teams can plan updates incrementally.

```mermaid
%% Diagram: Deprecation timeline across release cycles
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    V1["v3.4 — Card ships"] --> V2["v3.7 — deprecate\nconsole.warn + docs"]
    V2 --> V3["v3.8–3.10 — codemod\nchampions migrate"]
    V3 --> V4["v4.0 — Card removed"]
```

*A deprecation that gives consumers at least one minor cycle of overlap before removal. Skip any of these steps and you punish exactly the teams who upgrade fastest.*

```tsx title="Deprecation warning pattern" collapse={1-2, 9-12}
import { useEffect } from "react"

function DeprecatedCard(props) {
  useEffect(() => {
    console.warn(
      "[ACME UI] Card is deprecated and will be removed in v4.0. " +
        "Use Surface instead: https://acme.design/migration/card",
    )
  }, [])

  return <Surface {...props} />
}
```

### Codemods for Automated Migration

Codemods transform code programmatically using Abstract Syntax Tree (AST) manipulation. For breaking changes, they automate what would otherwise be manual find-and-replace across codebases.

jscodeshift is the primary tool. A codemod for renaming a prop:

```js title="Codemod: rename 'size' to 'scale'" collapse={1-2}
// Run: npx jscodeshift -t rename-size-prop.js --parser=tsx src/
export default function transformer(file, api) {
  const j = api.jscodeshift

  return j(file.source)
    .find(j.JSXAttribute, { name: { name: "size" } })
    .filter((path) => {
      // path.parent is the enclosing JSXOpeningElement
      return path.parent.node.name?.name === "Button"
    })
    .forEach((path) => {
      path.node.name.name = "scale"
    })
    .toSource()
}
```

**Real-world usage**: MUI provides codemods for API updates between major versions. Next.js ships codemods for async API transformations. React 19's upgrade guide includes codemods for deprecated patterns.

Codemods reduce migration burden and accelerate major version adoption. The investment pays off at scale—writing a codemod once saves hundreds of manual changes across consuming teams.

## Contribution and Review Workflows

Governance determines who can change what, how changes are proposed, and what quality bars must be met. The model you choose affects both quality and velocity.

### RFC Process for Substantial Changes

The RFC (Request for Comments) process formalizes design consensus before implementation. Large changes—new components, API overhauls, breaking changes—go through structured review.

A typical RFC workflow:

1. **Propose**: Author submits RFC document describing the problem, proposed solution, alternatives considered, and migration impact
2. **Discuss**: Core team and stakeholders comment, request changes, raise concerns
3. **Decide**: Core team approves, requests revision, or rejects
4. **Implement**: Approved RFCs move to implementation
5. **Document**: API documentation and migration guides accompany release

[React's RFC repository](https://github.com/reactjs/rfcs) is a good public model to copy: its template asks for motivation, detailed design, drawbacks, alternatives and an adoption strategy.

**Why RFCs matter**: They create a written record of design decisions. Six months later, when someone asks "why does this API work this way?", the RFC explains the reasoning and rejected alternatives.

### Federated vs Centralized Ownership

**Centralized model**: A single team makes all decisions and builds all components. This works for early-stage systems or organizations requiring strict brand consistency. The bottleneck is capacity—requests queue behind the core team's bandwidth.

**Federated model**: Multiple teams contribute under shared guidelines. A core team maintains standards, tooling, and governance. Product teams contribute domain-specific components. In practice, this often works best when teams also maintain a champion network or designated reviewers across product areas.

**Trade-offs**:

| Aspect       | Centralized               | Federated                              |
| ------------ | ------------------------- | -------------------------------------- |
| Consistency  | High (single team vision) | Requires active governance             |
| Velocity     | Limited by core capacity  | Scales with contributors               |
| Expertise    | Deep in core team         | Distributed across org                 |
| Coordination | Minimal                   | Requires clear processes               |
| Adoption     | Push model (core decides) | Pull model (teams request what's used) |

Most mature systems land on federated with strong governance. Large organizations often pair proposal templates with designated triage councils so contribution volume can grow without turning the library into a free-for-all.

```mermaid
%% Diagram: Centralized vs Federated ownership models
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph CENTRAL["Centralized model"]
        direction TB
        CORE1["Core team<br/>(designers + engineers)"]
        CORE1 --> LIB1["Component library"]
        LIB1 --> T1A["Product team A"]
        LIB1 --> T1B["Product team B"]
        LIB1 --> T1C["Product team C"]
        T1A -. "request queue" .-> CORE1
        T1B -. "request queue" .-> CORE1
        T1C -. "request queue" .-> CORE1
    end

    subgraph FED["Federated model"]
        direction TB
        CORE2["Core team<br/>(standards + tooling + RFCs)"]
        CORE2 --> LIB2["Component library"]
        T2A["Team A<br/>+ champion"] -- "PRs" --> LIB2
        T2B["Team B<br/>+ champion"] -- "PRs" --> LIB2
        T2C["Team C<br/>+ champion"] -- "PRs" --> LIB2
        CORE2 -. "RFC review<br/>quality gates" .-> T2A
        CORE2 -. "RFC review<br/>quality gates" .-> T2B
        CORE2 -. "RFC review<br/>quality gates" .-> T2C
    end

    CENTRAL ~~~ FED
```

*Centralized vs federated ownership. The core team's job changes from 'build everything' to 'set standards and review contributions'. Capacity scales with contributors, not with core headcount.*

### Inner-Source Practices

Inner-source applies open-source practices inside an organisation: any team can contribute to the library, subject to review. In practice it needs:

- **Visibility**: pull requests, issues, the roadmap and the backlog are open to everyone in the company.
- **Reviewed changes**: everything lands through pull requests with the same CI gates, whoever wrote it.
- **Written entry points**: a contributing guide, architecture decision records (ADRs) and API docs.
- **A path upstream**: teams may experiment in a fork or locally, but know how to bring the result back.

The payoff is reuse: people can see what exists before they build another one.

### Contribution Criteria

Clear criteria prevent scope creep. [Atlassian's design system](https://atlassian.design/contribution) is explicit that *only internal Atlassians* may contribute (and says contributing is currently difficult, which they are working on), and it spells out what is in scope:

- **Accepts** (from internal contributors): Fixes (code bugs, erroneous Figma components, documentation corrections) and small enhancements like adding an icon or a missing variant.
- **May be unable to accept**: Major enhancements (new component features, system-wide coordination changes) and brand-new components or patterns (for example, new data-visualization primitives).

External users get a feedback channel, not commit access. That is the model: the *boundary* between who can change what is itself a governance decision.

The underlying test, regardless of who is contributing, is the same: does this addition benefit multiple teams, or is it specific to one product? Components that generalize belong in the library. One-offs belong in product codebases.

## Documentation and Example Strategy

Documentation is a product feature. Undocumented components are undiscoverable. Poorly documented components generate support burden that scales with adoption.

### Storybook as Documentation

Storybook provides a UI development environment for isolated component development. It doubles as interactive documentation.

**Design tokens integration**: The `storybook-design-token` addon displays token documentation alongside components. Consumers see which tokens a component uses, enabling consistent customization.

**Story patterns**:

```tsx title="Button.stories.tsx" collapse={1-3, 10-20}
import type { Meta, StoryObj } from "@storybook/react-vite"
import { Button } from "./Button"

const meta: Meta<typeof Button> = {
  component: Button,
  tags: ["autodocs"],
}

export default meta
type Story = StoryObj<typeof Button>

export const Primary: Story = {
  args: { variant: "primary", children: "Primary Action" },
}

export const Disabled: Story = {
  args: { variant: "primary", disabled: true, children: "Cannot Click" },
}

export const AsLink: Story = {
  args: { as: "a", href: "/dashboard", children: "Navigate" },
}
```

The `autodocs` tag generates API documentation from TypeScript props. Custom doc blocks add prose explanations, usage guidelines, and accessibility notes.

### API Documentation Generation

TypeScript definitions are documentation. Tools like `react-docgen-typescript` extract props, descriptions, and types to generate API tables.

**Best practice**: Write JSDoc comments on prop interfaces:

```tsx title="Button.types.ts"
export interface ButtonProps {
  /**
   * Visual style variant.
   * @default 'primary'
   */
  variant?: "primary" | "secondary" | "ghost"

  /**
   * Prevents interaction and applies disabled styling.
   * Sets `aria-disabled` when true.
   */
  disabled?: boolean
}
```

These comments become the documentation. No separate doc maintenance required.

### Interactive Examples

Static code examples show syntax. Interactive examples demonstrate behavior. For complex components (data tables, rich text editors), interactive playgrounds let consumers experiment before integrating.

**Pattern**: Embed simplified versions of Storybook stories in documentation sites. Or use tools like Sandpack for editable, runnable examples directly in docs.

## Quality Gates: A11y, Performance, Testing

Quality gates automate enforcement. Manual review doesn't scale; automated checks catch regressions before merge.

```mermaid
%% Diagram: CI quality-gate pipeline for a component library PR
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    PR["Pull request"] --> LINT["Lint + types<br/>(eslint + tsc)"]
    LINT --> UNIT["Unit tests<br/>(vitest / jest)"]
    UNIT --> A11Y["A11y tests<br/>(jest-axe per story)"]
    A11Y --> VR["Visual regression<br/>(Chromatic / Percy)"]
    VR --> SIZE["Bundle size budget<br/>(size-limit)"]
    SIZE --> DOCS["Storybook build<br/>+ autodocs check"]
    DOCS --> REVIEW{"Human review<br/>+ owner approval"}
    REVIEW -- "approve" --> MERGE["Merge to main"]
    MERGE --> PUB["Changesets release<br/>+ codemod (if breaking)"]

    REVIEW -- "block" --> PR
    A11Y -- "fail" --> PR
    VR -- "needs approval" --> REVIEW
    SIZE -- "fail" --> PR
```

*A representative quality-gate pipeline for a component library PR. The job of the gate is not to replace review — it is to make sure review never spends time on regressions a machine could catch.*

### Accessibility Testing

**axe-core** scans for accessibility issues based on WCAG standards. Integration with Jest via `jest-axe`:

```tsx title="Button.a11y.test.tsx" collapse={1-4, 14-16}
import { render } from "@testing-library/react"
import { axe, toHaveNoViolations } from "jest-axe"
import { Button } from "./Button"

expect.extend(toHaveNoViolations)

describe("Button accessibility", () => {
  it("has no axe violations", async () => {
    const { container } = render(<Button>Click me</Button>)
    const results = await axe(container)
    expect(results).toHaveNoViolations()
  })
})
```

**Limitation**: `jest-axe` runs in JSDOM, where [color-contrast checks are turned off](https://github.com/nickcolley/jest-axe), so verify contrast in a real browser. More broadly, automated testing catches only a subset of accessibility issues. The number that gets quoted most often — [Deque's "57%"](https://www.deque.com/blog/automated-testing-study-identifies-57-percent-of-digital-accessibility-issues/), repeated in [`axe-core`'s README](https://github.com/dequelabs/axe-core) — is measured by **issue volume across audited pages**, not by WCAG Success Criterion coverage. Measured by criteria covered, the share is lower. Either way, manual audits, keyboard-only walkthroughs, and assistive-tech smoke tests remain mandatory for shipped components. Automated tests buy fast regression coverage on issues a tool *can* detect (missing labels, broken ARIA references, required-children violations, and contrast when run in a real browser), not full WCAG conformance. Track the [WAI-ARIA APG patterns](https://www.w3.org/WAI/ARIA/apg/patterns/) for the components you ship and write tests against the keyboard interaction model the APG defines, not just against a snapshot of axe-core findings.

### Visual Regression Testing

Visual regression testing compares screenshots between builds to detect unintended changes.

**Chromatic** (by Storybook maintainers):

- Integrates directly with Storybook
- Captures screenshots of every story
- Highlights pixel differences
- Requires approval for intentional changes
- Pricing and screenshot quotas vary by plan, so verify the current commercial limits before baking them into rollout assumptions

**Percy** (by BrowserStack):

- Framework-agnostic (works beyond Storybook)
- Cross-browser screenshot comparison
- Offers heuristics to reduce noise from browser rendering differences, but teams should still tune thresholds against their own UI and browser matrix

**When to use which**: Chromatic for component-focused workflows where Storybook is the source of truth. Percy for full-page validation across browsers and devices.

### Performance Budgets

As libraries grow, bundle size creeps up. Performance budgets enforce limits:

- **Per-component size**: Alert if a component exceeds N KB
- **Tree-shaking validation**: Ensure unused components don't end up in consumer bundles
- **CSS growth rate**: Track design system CSS impact on overall page weight

**Metrics worth tracking**:

| Metric                     | What it measures                                            |
| -------------------------- | ----------------------------------------------------------- |
| Component bundle size      | JS/CSS cost of individual components                        |
| Import cost                | Size added when a consumer imports a component              |
| Time to render             | Performance impact on consuming applications                |
| Design system CSS coverage | Percentage of page styles coming from system vs custom code |

Set thresholds and fail CI when exceeded. This forces conversations about whether new features are worth the size cost.

## Operating Model and Adoption

Side-of-desk libraries get side-of-desk results. Someone has to own the roadmap, API design, tooling, contribution triage and documentation, and design and content need seats next to engineering. Product-team contributors and champions extend that core; they do not replace it. Team models, funding and champion programmes are covered in the [adoption note](design-system-adoption-foundations.md).

### Adoption Measurement

Download counts measure distribution, not adoption. Better metrics:

**Code-based**:

- Dependency version freshness (how current are consumers?)
- Component import frequency (which components are actually used?)
- Custom component ratio (how much UI is system vs custom?)

**Contextual** (most valuable):

- Which teams use which components?
- What patterns correlate with successful adoption?
- Where do teams override or detach from system components?

Figma's Library Analytics tracks variable, style, and component usage across organizations. For code, tools like [Omlet](https://omlet.dev/blog/omlet-open-source) (open-sourced in 2026 after the company wound it down as a business) analyze production codebases to show actual component usage. The Pinterest Gestalt team takes this further: they pair a [`design-adoption` ratio computed from Figma file scans](https://www.figma.com/blog/how-pinterests-design-systems-team-measures-adoption/) (Gestalt-originated layers ÷ total layers, rolled up from individual frames) with a separate code-adoption metric, because code adoption alone only covered web. The point is not which exact tool you use — it is that adoption is measured against actual product surfaces, not download counts.

Outcome signals worth watching alongside usage: fewer custom one-off components, fewer accessibility audit findings, and shorter time to build a typical screen.

Documentation alone rarely gets a library adopted. Playbooks, office hours, sample migrations and champions turn "available" into "used".

## Where to start

Start with strong API conventions and a packaging shape that tree-shakes. Add RFCs and tiered review when contribution volume demands it, automate whatever a machine can check, and measure use in shipped products rather than downloads.

## References

- [WAI-ARIA Authoring Practices Guide](https://www.w3.org/WAI/ARIA/apg/) — canonical patterns for dialogs, comboboxes, menus, tabs.
- [Radix UI Primitives — Composition Guide](https://www.radix-ui.com/primitives/docs/guides/composition) — compound component patterns and `asChild`.
- [Radix Primitives Philosophy](https://github.com/radix-ui/primitives/blob/main/philosophy.md) — accessibility-first design principles.
- [`@radix-ui/react-slot`](https://www.radix-ui.com/primitives/docs/utilities/slot) — the Slot primitive that powers `asChild`.
- [React Aria Documentation](https://react-spectrum.adobe.com/react-aria/) — Adobe's accessibility hooks and components library.
- [Adobe Spectrum — Design Tokens](https://spectrum.adobe.com/page/design-tokens/) — tiered token architecture in production.
- [Headless UI](https://headlessui.com/) — Tailwind Labs' unstyled accessible components.
- [MUI API Design Guide](https://mui.com/material-ui/guides/api/) — prop spreading and polymorphic patterns.
- [Atlaskit Installation](https://atlaskit.atlassian.com/get-started) — per-component packaging in `@atlaskit/*`.
- [Carbon React Frameworks](https://carbondesignsystem.com/developing/frameworks/react/) — single-package shape of `@carbon/react`.
- [Carbon for IBM Products](https://github.com/carbon-design-system/ibm-products) — extension library on top of `@carbon/react`.
- [Salesforce Lightning Design Tokens](https://www.lightningdesignsystem.com/design-tokens/) — the SLDS 1 token catalogue (SLDS 2 moves to styling hooks).
- [Webpack Tree Shaking guide](https://webpack.js.org/guides/tree-shaking/) — normative semantics of `"sideEffects"`.
- [Node.js `package.json` `exports` field](https://nodejs.org/api/packages.html#package-entry-points) — subpath exports specification.
- [W3C Design Tokens Community Group](https://www.w3.org/community/design-tokens/) — DTCG charter and announcements.
- [DTCG Format Module 2025-10](https://www.designtokens.org/tr/2025.10/format/) — first stable revision of the token interchange format.
- [Style Dictionary Architecture](https://styledictionary.com/info/architecture/) — token build pipeline reference.
- [Turborepo](https://turborepo.dev/) and [Nx](https://nx.dev/) — monorepo build orchestration.
- [Changesets](https://github.com/changesets/changesets) — per-package SemVer + release notes.
- [Lerna](https://lerna.js.org/) — versioning + publishing on top of Nx.
- [Semantic Versioning Specification](https://semver.org/) — MAJOR.MINOR.PATCH semantics.
- [Versioning Design Systems](https://medium.com/eightshapes-llc/versioning-design-systems-48cceb5ace4d) — Nathan Curtis on monolithic vs per-component versioning.
- [Design System Governance Process](https://bradfrost.com/blog/post/a-design-system-governance-process/) — Brad Frost on RFC and review workflows.
- [React RFCs](https://github.com/reactjs/rfcs): a widely copied RFC template.
- [Atlassian Design System Contribution](https://atlassian.design/contribution/) — acceptance criteria for internal contributors.
- [Team Models for Scaling a Design System](https://medium.com/eightshapes-llc/team-models-for-scaling-a-design-system-2cf9d03be6a0) — Nathan Curtis on centralized vs federated teams.
- [What is InnerSource](https://about.gitlab.com/topics/version-control/what-is-innersource/): GitLab's guide to internal open-source practices.
- [axe-core Accessibility Engine](https://github.com/dequelabs/axe-core) — automated WCAG testing.
- [Deque "57%" study](https://www.deque.com/blog/automated-testing-study-identifies-57-percent-of-digital-accessibility-issues/) — what the often-quoted number actually measured.
- [jest-axe](https://www.npmjs.com/package/jest-axe) — Jest integration for accessibility testing.
- [Chromatic Visual Testing](https://www.chromatic.com/) — Storybook-native visual regression.
- [Percy Visual Testing](https://percy.io/) — cross-browser screenshot comparison.
- [Adopting Design Systems](https://medium.com/eightshapes-llc/adopting-design-systems-71e599ff660a) — playbooks and enablement strategies.
- [Measuring Design System Adoption](https://www.figma.com/blog/how-pinterests-design-systems-team-measures-adoption/) — Pinterest's contextual metrics approach.
