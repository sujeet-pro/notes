---
title: "Web Components: Custom Elements, Shadow DOM, and practical boundaries"
description: "Custom Elements, Shadow DOM, templates and slots, lifecycle, styling and accessibility at the encapsulation boundary, form association and framework interop, with criteria for when native components earn their complexity."
date: 2026-03-20
lastVerified: 2027-01-02
tags: ["web-platform", "custom-elements", "shadow-dom", accessibility]
---
# Web Components: Custom Elements, Shadow DOM, and practical boundaries

Web Components are not a single API. They are a **composition of browser standards** — primarily [Custom Elements](https://html.spec.whatwg.org/multipage/custom-elements.html), [Shadow DOM](https://dom.spec.whatwg.org/#shadow-trees), and [HTML `<template>`](https://html.spec.whatwg.org/multipage/scripting.html#the-template-element) with [`<slot>`](https://html.spec.whatwg.org/multipage/scripting.html#the-slot-element) — that let you define reusable, encapsulated elements that work without a specific framework runtime. That portability is the headline benefit; the engineering cost is learning where the encapsulation boundary sits and how consumers (including frameworks) are supposed to cross it safely.

This article stays practical: mental model first, then lifecycle and styling APIs, then accessibility and forms, then interoperability and adoption heuristics. For a broader platform overview, the MDN guide [Web Components](https://developer.mozilla.org/en-US/docs/Web/API/Web_components) remains the best consolidated entry point.

```mermaid
%% Diagram: Wc Boundaries And Interop
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
  subgraph Consumer["App and framework layer"]
    FW["UI framework"]
    PageCSS["Global CSS and tokens"]
    A11y["Focus, labels, landmarks"]
  end

  subgraph CE["Custom element public surface"]
    Host["Host attributes, properties, events, CSS variables"]
    Parts["part export via exportparts"]
  end

  subgraph Internal["Shadow internals"]
    Shadow["Shadow tree"]
    Slots["Slots"]
  end

  FW --> Host
  PageCSS --> Host
  A11y --> Host
  Host --> Shadow
  Shadow --> Slots
  Parts -.-> Shadow
```

*Diagram: framework and page concerns connect to the custom element host; shadow tree and slots stay internal unless part APIs expose them.*

## The three pillars (and the boundary they create)

1. **Custom Elements** — JavaScript classes registered with [`customElements.define()`](https://html.spec.whatwg.org/multipage/custom-elements.html#dom-customelementregistry-define), instantiated by the parser or `document.createElement()`.
2. **Shadow DOM** — an attached shadow tree with its own [style and DOM encapsulation](https://dom.spec.whatwg.org/#concept-shadow-tree) rules (with deliberate escape hatches).
3. **Templates and slots** — inert markup in [`<template>`](https://html.spec.whatwg.org/multipage/scripting.html#the-template-element) and [composed tree projection](https://dom.spec.whatwg.org/#concept-slot) via [`<slot>`](https://html.spec.whatwg.org/multipage/scripting.html#the-slot-element).

Together, they create a **hard boundary** between what you promise as a public surface (attributes, properties, events, CSS custom properties, and opt-in styling hooks) and what you treat as private implementation (nodes and selectors inside the shadow tree).

## Custom Elements: registration, attributes, and properties

You register a tag with a hyphen in the name (a requirement of the [valid custom element name](https://html.spec.whatwg.org/multipage/custom-elements.html#valid-custom-element-name) algorithm):

```js
class MyCard extends HTMLElement {
  connectedCallback() {
    this.textContent = this.getAttribute("title") ?? "";
  }
}

customElements.define("my-card", MyCard);
```

Two details trip up even experienced teams:

- **Attributes versus properties** — HTML attributes are strings; element state often is not. Frameworks and DOM APIs frequently set **properties**; your element should usually implement reflection patterns (or explicit setters) rather than assuming `attributeChangedCallback` alone will fire. The HTML spec’s notes on [reflecting IDL attributes](https://html.spec.whatwg.org/multipage/common-dom-interfaces.html#reflecting-content-attributes-in-idl-attributes) are the authoritative background.
- **`observedAttributes` is a filter** — [`attributeChangedCallback`](https://html.spec.whatwg.org/multipage/custom-elements.html#custom-element-reactions) only runs for attributes listed in `static observedAttributes`. Changes to any other attribute are ignored.

### Autonomous vs customized built-ins

Most examples use **autonomous** custom elements (`extends HTMLElement`). The platform also supports **customized built-ins** (`extends HTMLButtonElement`, etc.), which use `customElements.define(..., { extends: "button" })` and the `is=""` attribute. Cross-engine support is uneven and unlikely to converge soon: Chromium and Firefox implement them, but [WebKit opposes them](https://github.com/WebKit/standards-positions/issues/97). An alternative, [platform-provided behaviors](https://github.com/WebKit/standards-positions/issues/642), has been proposed, but there is no signal that Safari will ship `is=""`. Design systems therefore default to autonomous custom elements, and scoped registries (below) refuse `extends` entirely.

## Shadow DOM: open, closed, and what “encapsulation” means

`attachShadow({ mode: "open" | "closed" })` creates a shadow root. [`mode: "open"`](https://dom.spec.whatwg.org/#dom-element-attachshadow) allows `element.shadowRoot` for debugging, testing, and tooling; [`closed`](https://dom.spec.whatwg.org/#shadowrootmode-closed) hides that handle — which is **not a security boundary** (callers with script access can still wrap or proxy your element), but it does communicate “hands off” to well-behaved code.

```mermaid
%% Diagram: Shadow Dom Encapsulation
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
  subgraph Page["Document (light DOM)"]
    Host["Host: my-card"]
    Light["Light DOM children"]
    ExtCSS["Page CSS / selectors"]
  end

  subgraph Shadow["Shadow tree (scoped)"]
    SR["Shadow root"]
    IntCSS["Internal styles"]
    Slots["slot insertion points"]
  end

  Host --> SR
  Light -.->|"projection (composed tree)"| Slots
  ExtCSS -.->|"default: no pierce"| SR
  IntCSS --> Slots
```

*Diagram: host connects to shadow root; light DOM children project into slots; page CSS does not pierce the shadow boundary by default.*

**Declarative Shadow DOM** ([HTML template element with `shadowrootmode`](https://html.spec.whatwg.org/multipage/scripting.html#attr-template-shadowrootmode)) matters for SSR and static HTML. As of 2024 it is [Baseline newly available](https://web.dev/articles/declarative-shadow-dom) across Chrome 111+, Safari 16.4+, and Firefox 123+, so server-rendered shadow roots are a realistic option for component libraries that need first paint without a runtime. You still need a coherent story for hydration and progressive enhancement — see [Declarative Shadow DOM](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/template#declarative_shadow_dom) on MDN. Watch out for the legacy `shadowroot` attribute; the standardized name is `shadowrootmode` and older renderers may emit the deprecated form.

### Slots and composition

Named and default slots let consumers pass **light DOM** children that render **as if** they lived inside your component, while still participating in the [composed tree](https://dom.spec.whatwg.org/#composed-tree) for events and hit testing. Listen for [`slotchange`](https://html.spec.whatwg.org/multipage/scripting.html#event-slotchange) when you need to react to what actually got assigned (especially for lazy or conditional slotted content).

Two slot assignment modes exist: the default **named** mode (children with a matching `slot=""` attribute project automatically) and **manual** mode, opted into via `attachShadow({ slotAssignment: "manual" })`, which makes you call [`HTMLSlotElement.assign()`](https://developer.mozilla.org/en-US/docs/Web/API/HTMLSlotElement/assign) explicitly. Manual mode is useful when the child element shouldn't carry a `slot` attribute or when you assemble the DOM in a non-template language ([slot assignment in DOM](https://dom.spec.whatwg.org/#slot-assignment)). Most libraries start with the declarative form.

## Lifecycle: constructor discipline and document moves

```mermaid
%% Diagram: Custom Element Lifecycle
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
  direction TB
  [*] --> Constructed: new or upgrade
  Constructed --> Connected: connectedCallback
  Connected --> Connected: connectedMoveCallback (moveBefore)
  Connected --> Disconnected: disconnectedCallback
  Disconnected --> Connected: connectedCallback again
  Disconnected --> Disconnected: adoptedCallback (new document)
  Disconnected --> [*]: garbage collected when unreachable
```

*Connection is not one-way: an element can be removed, moved to another document and inserted again. `attributeChangedCallback` is left out because it can fire in any of these states.*

The [custom element reactions](https://html.spec.whatwg.org/multipage/custom-elements.html#custom-element-reactions) you reach for most often are:

| Callback | When it runs | Typical use |
| --- | --- | --- |
| `constructor` | Creation or upgrade | Call `super()`; **avoid** reading attributes or children, which may not exist yet. |
| `connectedCallback` | Inserted into a document | Wire observers, start timers, render. |
| `disconnectedCallback` | Removed from a document | Tear down listeners and timers; undo side effects. |
| `attributeChangedCallback` | An observed attribute changes | Sync attributes into shadow state. |
| `adoptedCallback` | Moved to a new document (for example, into an iframe) | Reset document-scoped handles. |
| `connectedMoveCallback` | Moved with [`moveBefore()`](https://developer.mozilla.org/en-US/docs/Web/API/Element/moveBefore) | Runs instead of the disconnect/connect pair, so focus, animations and `<iframe>` state survive. Chromium 133+ and Firefox 144+; not yet Safari. |

> [!TIP]
> If you need one-time setup that depends on layout, combine `connectedCallback` with `requestAnimationFrame` or [`ResizeObserver`](https://developer.mozilla.org/en-US/docs/Web/API/ResizeObserver) rather than measuring in the constructor. `connectedCallback` can run more than once, so guard anything that must happen only once.

There is **no built-in “render scheduling”** like a framework’s batching. If `attributeChangedCallback` can fire in bursts, coalesce updates in a microtask to avoid redundant layout work.

## Styling across the boundary: shadow-safe defaults and opt-in escape hatches

Shadow DOM scopes selectors by default: **outside CSS does not match inside**, and **inside CSS does not leak out** ([shadow tree style scoping](https://dom.spec.whatwg.org/#shadow-tree-style-scoping)). Cross-boundary styling is intentional and versioned:

| Mechanism | Role | Notes |
| --- | --- | --- |
| [CSS custom properties](https://developer.mozilla.org/en-US/docs/Web/CSS/Using_CSS_custom_properties) | Theming tokens | Inherit through the boundary; prefer this for colors, spacing, and typography contracts. |
| [`:host` / `:host(...)`](https://developer.mozilla.org/en-US/docs/Web/CSS/:host) | Style the custom element itself | Primary surface for layout (`display`, sizing) on the host. |
| [`::slotted(...)`](https://developer.mozilla.org/en-US/docs/Web/CSS/::slotted) | Style **light DOM** nodes assigned to slots | Limited selector syntax; you are still styling consumer-owned nodes — treat it as a compatibility surface, not a private implementation detail. |
| [`::part(...)`](https://developer.mozilla.org/en-US/docs/Web/CSS/::part) + [`part` / `exportparts`](https://developer.mozilla.org/en-US/docs/Web/HTML/Global_attributes/part) | Opt-in styling of **internal** shadow nodes | Stable only if you treat `part` names as semver API. |

> [!IMPORTANT]
> [`:host-context(...)`](https://developer.mozilla.org/en-US/docs/Web/CSS/:host-context) is **not portable**: Firefox and Safari do not implement it, and [the CSS Working Group resolved to drop it](https://github.com/mdn/content/issues/38960). Theme with **custom properties** set on ancestors, or with explicit host attributes.

### Constructible stylesheets and shared rules

Inlining the same `<style>` into every shadow root is fine for one or two elements, but it scales badly: each instance pays a parse and a memory cost. Constructible stylesheets fix this by letting you build a `CSSStyleSheet` once and adopt it into many shadow roots:

```js title="my-card.js"
const sheet = new CSSStyleSheet();
sheet.replaceSync(`
  :host { display: block; }
  .body { padding: var(--card-padding, 12px); }
`);

class MyCard extends HTMLElement {
  constructor() {
    super();
    const root = this.attachShadow({ mode: "open" });
    root.adoptedStyleSheets = [sheet];
    root.innerHTML = `<div class="body"><slot></slot></div>`;
  }
}
customElements.define("my-card", MyCard);
```

The same `CSSStyleSheet` instance can be assigned to `document.adoptedStyleSheets` and to any number of `ShadowRoot.adoptedStyleSheets` arrays; mutations via `replaceSync()`/`replace()` propagate to every adopter ([MDN: `Document.adoptedStyleSheets`](https://developer.mozilla.org/en-US/docs/Web/API/Document/adoptedStyleSheets)). Browser support is broad: Chrome 73+, Firefox 101+, Safari 16.4+.

[CSS module scripts](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Statements/import/with) (`import sheet from "./card.css" with { type: "css" }`) give every importer the same sheet object. Natively that works in Chrome 123+ and Firefox 147+ but not Safari, so most projects still rely on a bundler.

## Accessibility: own the host contract

Assistive technologies generally interact with the **flattened tree** and focus navigation across shadow roots, but **ARIA semantics you care about usually need a clear owner**. Patterns that work well:

- Put **roles, names, and states** on the **host** when the host is the control (`button`-like widgets, switches, tabs). See the [ARIA Authoring Practices](https://www.w3.org/WAI/ARIA/apg/practices/) and [ARIA in HTML](https://w3c.github.io/html-aria/).
- For rich content inside shadow DOM, ensure **focusable elements** have labels and that **keyboard order** matches visual order; `tabindex` gymnastics on slotted content are a smell that the component contract is unclear.
- Remember **ARIA state is strings** — mirror boolean state to `aria-checked`, `aria-expanded`, etc., when you expose toggles or disclosure regions.

Instead of setting `aria-*` attributes on the host yourself (and risking clobbering what the page author set), [`ElementInternals` exposes the `ARIAMixin` accessibility properties](https://html.spec.whatwg.org/multipage/custom-elements.html#elementinternals) (`role`, `ariaLabel`, `ariaChecked`, …) that act as **default semantics**. The browser uses them unless the page author sets the matching attribute on the host:

```js title="my-switch.js"
class MySwitch extends HTMLElement {
  static observedAttributes = ["checked"];

  constructor() {
    super();
    this._internals = this.attachInternals();
    this._internals.role = "switch";
    this._internals.ariaChecked = "false";
  }

  attributeChangedCallback(name, _old, value) {
    if (name === "checked") {
      this._internals.ariaChecked = value !== null ? "true" : "false";
    }
  }
}
customElements.define("my-switch", MySwitch);
```

This works in Chromium, Firefox 119+ and Safari 16.4+ ([WebKit: ElementInternals and Form-Associated Custom Elements](https://webkit.org/blog/13711/elementinternals-and-form-associated-custom-elements/)). It covers semantics only: a real switch also needs `tabindex`, click and keyboard handling, and a name.

### ID references stop at the boundary

`<label for>`, `aria-labelledby` and friends look up IDs only within their own tree, so a page label cannot point at an input inside your shadow root. Two features help:

- **Element reflection.** Properties such as `ariaLabelledByElements` take element objects instead of IDs, so an element inside a shadow root can point _out_ at elements in an enclosing tree. Chrome 135+, Firefox 136+, Safari 16.4+.
- **[Reference Target](https://github.com/WICG/webcomponents/issues/1111).** The other direction: the shadow root names an internal element (`root.referenceTarget = "field"`, or `shadowrootreferencetarget` on the template), and references to the host are forwarded to it. It [shipped in Chrome 152](https://developer.chrome.com/release-notes/152); Firefox and Safari still have it behind flags.

Web Components do not remove the need for accessibility testing. Test the component as assembled on a page, not just its shadow tree.

## Form-associated custom elements

To participate in `<form>` submission, constraint validation, and the [`FormData`](https://developer.mozilla.org/en-US/docs/Web/API/FormData) lifecycle, autonomous custom elements can opt in via [`ElementInternals`](https://html.spec.whatwg.org/multipage/custom-elements.html#the-elementinternals-interface):

```js
class MyField extends HTMLElement {
  static formAssociated = true;

  constructor() {
    super();
    this._internals = this.attachInternals();
    this.attachShadow({ mode: "open" }).innerHTML =
      `<input aria-label="Value" />`;
    this._input = this.shadowRoot.querySelector("input");
    this._input.addEventListener("input", () => {
      this._internals.setFormValue(this._input.value);
      this._internals.setValidity({});
    });
  }

  formResetCallback() {
    this._input.value = "";
    this._internals.setFormValue("");
  }
}

customElements.define("my-field", MyField);
```

The host needs a `name` attribute for its value to be submitted. The HTML specification’s [form-associated custom element example](https://html.spec.whatwg.org/multipage/custom-elements.html#custom-elements-face-example) covers the rest: form owner, submission value, and reset and restore callbacks via `formAssociated` and [`attachInternals()`](https://html.spec.whatwg.org/multipage/custom-elements.html#dom-attachinternals).

## Framework interoperability: properties, events, and SSR

Frameworks do not “special case” Web Components uniformly. The stable integration contract is boring on purpose:

- **Pass complex data via properties**, not only string attributes — many frameworks need [custom property descriptors](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_custom_elements#setting_a_custom_elements_properties_in_javascript) or thin wrappers.
- **Communicate outward with DOM events** ([`CustomEvent`](https://developer.mozilla.org/en-US/docs/Web/API/CustomEvent/CustomEvent) with `composed: true` when you intend the event to escape shadow DOM — see [`Event.composed`](https://dom.spec.whatwg.org/#dom-event-composed)).
- **Avoid breaking SSR** — mismatched HTML, forgotten declarative shadow roots, or client-only constructors that assume `window` are common failure modes.

Before version 19, React treated unrecognised props on custom elements as attributes, so passing objects or listening for custom events needed refs. **React 19** added [custom element support](https://react.dev/blog/2024/12/05/react-19#support-for-custom-elements): on the client, a prop is set as a property when the instance has one, otherwise as an attribute. Custom events attach with `on` plus the [exact, case-sensitive event name](https://react.dev/reference/react-dom/components#custom-html-elements) (`onsay-hi` for `say-hi`). During SSR, strings, numbers and `true` become attributes, while objects, functions and `false` are omitted. Vue provides [`defineCustomElement`](https://vuejs.org/guide/extras/web-components.html) for publishing Vue SFCs as standards elements. Regardless of stack, **treat your Web Component like a mini-library** with semver, docs, and explicit supported usage.

## Scoped custom element registries

The original `customElements.define()` writes into a single page-wide registry, which makes name collisions a hard error: two libraries that both claim `<x-dropdown>` cannot coexist on the same page. [Scoped custom element registries](https://developer.chrome.com/blog/scoped-registries) fix this by letting you instantiate `new CustomElementRegistry()` and bind it to a shadow root, a document, or a single created element. Inside that subtree, the same tag name can resolve to a different definition.

```js title="register-scoped.js"
const local = new CustomElementRegistry();
local.define("x-dropdown", AppDropdown);

const root = host.attachShadow({ mode: "open", customElementRegistry: local });
root.innerHTML = `<x-dropdown>...</x-dropdown>`;
```

Support and limits:

- **Safari 26.0**, **Chrome and Edge 146** ([announcement](https://developer.chrome.com/blog/scoped-registries)) and **[Firefox 159](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/159)** ship scoped registries.
- The `extends` option is **not supported** on scoped registries — if you rely on customized built-ins, stay on the global `customElements`.
- Declarative shadow DOM has a matching `shadowrootcustomelementregistry` attribute on `<template>` for SSR-built scoped trees ([MDN: `CustomElementRegistry`](https://developer.mozilla.org/en-US/docs/Web/API/CustomElementRegistry)).

For now, treat scoped registries as the answer to **"what if two design systems land on the same page"**, but do not depend on them as the *only* mechanism for embedding. Firefox support arrived late in 2026, so keep your library installable into the global registry as a fallback.

## When Web Components are a strong fit — and when they are not

**Strong fit**

- **Design systems and embeddable widgets** consumed across multiple stacks (micro-frontends, CMS themes, partner pages).
- **Long-lived leaf components** where shadow style encapsulation removes accidental global CSS coupling.
- **Progressive enhancement** paths where a small surface area upgrades static HTML.

**Weaker fit**

- **Application-wide orchestration** where you already depend on a framework’s reactivity, data loaders, and router — duplicating that inside shadow roots rarely pays off.
- **Frequent cross-cutting visual changes** without a disciplined `::part` / token story — you will fight your own boundary.
- **Teams without test discipline** for accessibility and focus — the platform gives primitives, not guarantees.

## Further reading

- [WHATWG HTML — Custom elements](https://html.spec.whatwg.org/multipage/custom-elements.html)
- [WHATWG DOM — Shadow trees](https://dom.spec.whatwg.org/#shadow-trees)
- [MDN — Web Components](https://developer.mozilla.org/en-US/docs/Web/API/Web_components)
- [web.dev — Custom elements v1](https://web.dev/articles/custom-elements-v1) (still useful for mental models)

If you adopt Web Components, adopt them as **versioned platform APIs**: document the host contract, test across engines, and treat every `::part` name like an exported symbol — because to your consumers, it is.
