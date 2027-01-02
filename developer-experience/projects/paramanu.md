---
title: Paramanu
description: "Paramanu is an alpha design system where CSS is the source of truth: BEM classes and CSS Modules from the same components, layered design tokens and thin React adapters."
date: 2026-02-22
lastVerified: 2027-01-02
tags: ["[design-system", css, react, accessibility, theming, tokens, components, monorepo, storybook, wcag]
---
# Paramanu

Design systems tend to offer two choices: adopt a component library tied to one framework (Chakra UI, MUI and Radix Primitives are all React-first), or keep hand-written CSS that drifts between projects. [Paramanu](https://github.com/sujeet-pro/paramanu) tries a third: the styling lives entirely in CSS, and each framework gets a thin adapter that only works out class names.

It is an experiment at version `0.1.0-alpha.0`, organised as 22 packages under `@paramanu/*`. **None of them are on the npm registry yet**, so treat this note as a description of the design, not an install guide.

## The idea: CSS owns the styling

When styling logic lives in JavaScript, reusing it outside that framework (a server-rendered page, a static site, another UI library) means reverse-engineering the CSS out of the components. Paramanu turns this around:

- Components are CSS rules with [BEM](https://en.bem.info/methodology/) class names, and those class names are the public API.
- JavaScript "class builders" are typed functions from props to a class string. They contain no styling.

So a React app can render `<Btn>`, a server template can call `btnClasses()`, and a plain HTML page can write `class="pm-btn pm-btn--primary"`. All three get the same CSS.

## Package layout

Components are grouped by category. Each category is a `-js` package (CSS plus class builders) with a matching `-react` package.

```mermaid
flowchart BT
    T["tokens"]
    BASE["primitives, typography"] --> T
    UTIL["utilities"] --> T
    SIMPLE["buttons, disclosure"] --> T
    DD["data display"] --> BASE
    COMP["forms, navigation, feedback"] --> BASE
    COMP --> SIMPLE
    OVER["overlays"] --> BASE
    OVER --> SIMPLE
    OVER --> UTIL
```

*Arrows point from a package to what it depends on. `buttons` and `disclosure` need only the tokens; `overlays` sits on top of buttons and utilities.*

| Category | Components |
| :--- | :--- |
| primitives | `box`, `flex`, `grid`, `simple-grid`, `stack`, `wrap`, `group`, `center`, `container`, `float`, `bleed`, `spacer`, `divider`, `aspect-ratio`, `masonry`, `splitter`, `scroll-area`, `app-shell` |
| typography | `text`, `heading`, `prose`, `code`, `kbd`, `mark`, `highlight`, `blockquote`, `list`, `truncate` |
| utilities | `portal`, `presence`, `focus-trap`, `skip-nav`, `visually-hidden`, `show-hide`, `affix`, `client-only`, providers for theme, direction and locale, byte and number formatting |
| buttons | `button`, `icon-button`, `close-button`, `toggle-button`, `toggle-group`, `button-group`, `fab` |
| forms | text, number, password, PIN, search and tag inputs, `textarea`, `checkbox`, `radio`, `switch`, `slider`, `rating`, `select`, `multi-select`, `combobox`, `cascader`, date, time and colour pickers, `file-upload`, `dropzone`, `transfer`, `form`, `fieldset`, `label` |
| navigation | `navbar`, `sidebar`, `menu`, `menubar`, `dropdown-menu`, `context-menu`, `breadcrumbs`, `tabs`, `steps`, `pagination`, `tree-view`, `link`, `back-to-top` |
| data display | `data-table`, `data-grid`, `data-list`, `structured-list`, `card`, `tile`, `badge`, `tag`, `avatar`, `stat`, `timeline`, `image`, `embed`, `qr-code`, `clipboard`, `empty-state` |
| feedback | `alert`, `banner`, `toast`, `notification`, `spinner`, progress bar and circle, `skeleton`, `loading-overlay` |
| disclosure | `accordion`, `collapsible`, `carousel`, `tour` |
| overlays | `dialog`, `alert-dialog`, `drawer`, `sheet`, `popover`, `hover-card`, `tooltip`, `command-palette`, `backdrop` |

The remaining packages are `tokens` itself and `cdn`, which concatenates all the CSS for projects without a build step.

## Tokens

Tokens are JSON files in the style of the [Design Tokens Community Group format](https://www.designtokens.org/) (`$value`, `$type`), with a custom extension for light and dark pairs:

```json title="semantic/color.json"
{
  "bg": {
    "$type": "color",
    "$value": "{color.neutral.0}",
    "$extensions": {
      "pm.lightDark": { "light": "{color.neutral.0}", "dark": "{color.neutral.950}" }
    }
  }
}
```

There are three tiers:

| Tier | Holds | Example | Defined in |
| :--- | :--- | :--- | :--- |
| Primitive | Raw scales: colour, spacing, type, radius, shadow | `--pm-color-primary-500` | Token JSON |
| Semantic | Purpose | `--pm-bg`, `--pm-fg`, `--pm-border` | Token JSON |
| Component | One component's knobs | `--pm-btn-bg`, `--pm-btn-padding-x` | Component CSS |

The compiler is a TypeScript script of its own. It flattens each JSON path into a variable name, turns `{color.neutral.0}` references in light/dark pairs into `var(--pm-color-neutral-0)`, and writes:

- `primitives.css` and `semantic.css`, plus `tokens.css`, which holds both inside `@layer pm.tokens` with `.pm-light`, `.pm-dark` and `.pm-auto` classes;
- `properties.css`, with `@property` declarations for the typed primitive tokens;
- one `theme-*.css` per theme, containing only the tokens that theme overrides;
- JavaScript constants and type declarations that hold the variable names.

Semantic colours use [`light-dark()`](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/light-dark), so one declaration holds both values and `color-scheme` picks between them, with no duplicated media queries. Because the choice follows `color-scheme`, a single section of a page can be dark inside a light page.

Component tokens are declared in the component's own CSS, so a consumer can restyle a component without touching its rules:

```css
.danger-zone .pm-btn--primary {
  --pm-btn-bg: var(--pm-danger);
  --pm-btn-hover-bg: var(--pm-danger-hover);
}
```

## Two class APIs from one component

Each component ships a global stylesheet and a CSS Module, plus a builder for each. Abridged from the button:

```typescript title="button.classes.ts"
export function btnClasses(options: BtnClassesOptions = {}): string {
  const { variant = "primary", size = "md", loading = false } = options
  const classes = ["pm-btn", `pm-btn--${variant}`, `pm-btn--${size}`]
  if (loading) classes.push("pm-btn--loading")
  return classes.join(" ")
}

export function btnModuleClasses(
  classMap: Record<string, string>,
  options: BtnClassesOptions = {},
): string {
  const { variant = "primary", size = "md", loading = false } = options
  const classes = [classMap["pm-btn"], classMap[`pm-btn--${variant}`], classMap[`pm-btn--${size}`]]
  if (loading) classes.push(classMap["pm-btn--loading"])
  return classes.filter(Boolean).join(" ")
}

btnClasses({ variant: "danger", size: "lg" }) // "pm-btn pm-btn--danger pm-btn--lg"
```

The class map comes from the build: Lightning CSS processes each `.module.css` with the pattern `pm_[hash]_[local]`, and the script writes the resulting names to a JavaScript module with type declarations.

The React adapters are deliberately small: a `forwardRef` component that passes its props to the global builder, appends the caller's `className` and spreads the remaining attributes onto the element. The button also handles the loading state, setting `disabled` and `aria-busy` and swapping in a spinner. There are no Vue, Svelte or Angular adapters; the builders are what they would wrap.

## Cascade layers and themes

All styles sit in [cascade layers](https://developer.mozilla.org/en-US/docs/Web/CSS/@layer) in a fixed order:

```css title="layers.css"
@layer pm.reset, pm.tokens, pm.base, pm.components, pm.utilities;
```

Later layers win over earlier ones whatever the selector specificity, and a consumer's unlayered styles beat all of them. That holds for normal declarations; `!important` reverses the order.

A theme is another token set compiled into a class that re-declares the tokens it overrides. Five are included: Material, Ant Design, Bootstrap, Light Modern and Dark Modern. Put the class on the root element:

```html
<html class="pm-theme-antd">
  <body>
    <button class="pm-btn pm-btn--primary">Ant Design colours</button>
  </body>
</html>
```

### Why a theme does not fully nest

It is tempting to theme one `<section>`. Radius and type tokens work that way, because component rules read them on the component itself. Semantic colours do not:

```css
:root { --pm-primary: light-dark(var(--pm-color-primary-600), var(--pm-color-primary-500)); }
.pm-theme-antd { --pm-color-primary-600: #0958d9; }
```

A `var()` inside a custom property is substituted on the element that declares it, here `:root`, and descendants inherit the result. A theme class lower down changes the primitive scale but not the semantic colour already computed from it. Only Material, which also re-declares the `--pm-primary*` tokens, carries its primary colour into a subtree. The fix is to re-declare the semantic layer inside every theme class.

## Build

Turborepo builds the pnpm workspace in dependency order. Each component package has two steps: [Lightning CSS](https://lightningcss.dev/) minifies the CSS and generates the CSS Module maps, then tsup bundles the TypeScript to ESM. The `cdn` package runs last, producing `paramanu.css` and an IIFE script built with esbuild (which so far exposes only `btnClasses`).

## Tooling

| Concern | Choice |
| :--- | :--- |
| Language | TypeScript, strict |
| Monorepo | pnpm workspaces and Turborepo |
| CSS and bundles | Lightning CSS, tsup (ESM), esbuild (CDN IIFE) |
| Tests | Vitest 4 |
| Component playgrounds | Storybook 10, separate React (port 6006) and plain HTML (port 6007) instances |
| Docs | Astro 5 with Starlight |
| React support | 18 and 19 as peer dependencies |

## Accessibility

The target is [WCAG 2.2](https://www.w3.org/TR/WCAG22/) level AA. Components carry focus-ring styles, per-component tests check roles and ARIA attributes, and both Storybook instances run the accessibility add-on with the A and AA rule tags. There is no audit behind it, and automated rules catch only part of WCAG, so read AA as the goal rather than a certificate.

## Using it

From source, `pnpm install && pnpm build` produces every package. Once published, usage is intended to look like this:

```typescript title="main.ts"
import "@paramanu/tokens/css/layer-order" // must come first
import "@paramanu/tokens/css/reset"
import "@paramanu/tokens/css"
import "@paramanu/tokens/css/themes/material" // optional
import "@paramanu/buttons-js/css" // or one component: "@paramanu/buttons-js/css/button"
```

```tsx title="App.tsx"
import { Btn } from "@paramanu/buttons-react"

export const Actions = () => (
  <>
    <Btn variant="primary" size="lg">Save</Btn>
    <Btn variant="outline" leftIcon={<SearchIcon />}>Search</Btn>
    <Btn loading loadingText="Submitting...">Submit</Btn>
  </>
)
```

Without a bundler, link the built stylesheet and write the classes directly:

```html
<link rel="stylesheet" href="paramanu.min.css" />
<button class="pm-btn pm-btn--primary pm-btn--lg">Save</button>
```

## Known gaps

- Not published to npm.
- The CDN's combined theme file imports `theme-*.css`, while the copied files are named `paramanu-theme-*.css`. Link a single theme file instead.
- The CDN script covers buttons only.
- `@paramanu/buttons-js` exports the CSS Module class maps but not the hashed stylesheets they point to.
- The optional `properties.css` registers `px` tokens with `inherits: false`, so with it loaded a theme's radius stops reaching descendants of the themed element.
- While a React button is loading without `loadingText`, its label is hidden with `visibility: hidden`, which also removes the button's accessible name.
- Accessibility has not been audited by hand.

## References

- [Paramanu repository](https://github.com/sujeet-pro/paramanu)
- [Design Tokens Community Group](https://www.designtokens.org/)
- [`@layer` (MDN)](https://developer.mozilla.org/en-US/docs/Web/CSS/@layer)
- [`light-dark()` (MDN)](https://developer.mozilla.org/en-US/docs/Web/CSS/color_value/light-dark)
- [Lightning CSS](https://lightningcss.dev/)
- [WCAG 2.2](https://www.w3.org/TR/WCAG22/)
- [BEM methodology](https://en.bem.info/methodology/)
