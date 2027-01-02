---
title: "Multi-Tenant Pluggable Widget Framework"
description: "How to build a host application that loads per-tenant widgets at runtime: Module Federation, import maps and SystemJS for loading; Shadow DOM, iframes, Web Workers and WebAssembly for isolation; plus manifests, the host SDK and tenant orchestration."
date: 2026-10-12
lastVerified: 2027-01-02
tags: [frontend, "system-design", architecture, "shadow-dom", "web-security", patterns]
---

# Multi-Tenant Pluggable Widget Framework

A widget framework lets a host application load extensions at runtime, with the set chosen per tenant. VS Code extensions, Figma plugins and Shopify embedded apps are all versions of this. This note covers how remote code gets into the page, what can stop it from doing damage, and the registry, SDK and orchestration around both.

```mermaid
flowchart TB
    TM["Tenant config"] -->|tenant ID| WL["Widget loader"]
    WL -->|widget ID| WR["Widget registry"]
    WR -->|URLs and metadata| WL
    WL -->|load| WA["Widget A (iframe)"]
    WL -->|load| WB["Widget B (module)"]
    SDK["Host SDK"] <--> WA
    SDK <--> WB
    WA --> SLOTS["Slots in the host UI"]
    WB --> SLOTS
```

*The tenant configuration decides which widgets load. The registry turns IDs into URLs, the loader mounts each widget into a slot, and the SDK mediates what widgets may do.*

## Mental model

The shape is a **microkernel**: a small core plus extensions loaded on demand. Four decisions define it, and the first two are independent of each other.

1. **Loading**: how does remote code arrive? Module Federation, native import maps, SystemJS, or simply a URL in an iframe.
2. **Isolation**: what can that code touch? Nothing stops a module loaded into the host page. A cross-origin iframe, or a separate JavaScript engine, does.
3. **Extension points**: where may it appear? Named slots that widgets declare in a manifest.
4. **Multi-tenancy**: who gets what? Tenant configuration, registry resolution and feature flags.

Rough planning figures. These are assumptions to budget with, not measurements, so measure in your own product:

| Aspect                | Module in host page | iframe                   | JavaScript engine in Wasm      |
| --------------------- | ------------------- | ------------------------ | ------------------------------ |
| Load overhead         | Tens of ms          | ~100–200 ms (new context) | Tens of ms (engine init)       |
| Memory per widget     | Shared with host    | Separate heap, ~10–50 MB | Separate, a few MB and up      |
| Communication latency | Function call       | A few ms (`postMessage`) | Sub-ms per call plus copying   |
| Security boundary     | None                | Strong                   | Strong, only what you expose   |

## Requirements and constraints

**Extensibility without host deployments.** Third parties add features the core team never has to build. The VS Code Marketplace carries tens of thousands of extensions.

**Per-tenant customisation.** Enterprise customers want different workflows: widget A for tenant X, widget B for tenant Y, without forking the codebase.

**Untrusted code.** A third-party widget may be malicious or just buggy. Running in the host page, it can read anything the page's scripts can (`localStorage`, non-`HttpOnly` cookies), rewrite any DOM including login forms, send requests with the user's session, and crash the application.

| Threat            | Mitigation                                                  |
| ----------------- | ----------------------------------------------------------- |
| DOM manipulation  | Cross-origin iframe, or no DOM access at all (worker, Wasm) |
| CSS pollution     | Shadow DOM, iframe                                          |
| Data exfiltration | CSP, sandbox flags, host-mediated network access            |
| CPU exhaustion    | Worker or Wasm engine that the host can interrupt           |
| Memory leaks      | Lifecycle management, unload on deactivation                |

**Browser limits.** Widget start-up competes with the host for the main thread. Every iframe adds a JavaScript realm, which matters on phones. Widgets on other origins need their own connections and do not share an HTTP cache across sites.

**Scale** changes what is worth building:

| Factor               | Small         | Large                 |
| -------------------- | ------------- | --------------------- |
| Widgets per page     | 1–5           | 50–100                |
| Tenants              | 1–10          | 10,000+               |
| Registry size        | 10–20 widgets | 1,000+ widgets        |
| Update frequency     | Weekly        | Continuous            |
| Widget developers    | Internal team | Third-party ecosystem |

## Loading remote code

Both techniques in this section run widget code **in the host page, with the host's privileges**. Use them for code you trust.

### Module Federation

```mermaid
flowchart TB
    subgraph Host["Host (shell)"]
        HC["Host container"]
        SR["Shared React"]
    end
    subgraph RemoteA["Remote A"]
        RA["Exposes WidgetA"]
    end
    subgraph RemoteB["Remote B"]
        RB["Exposes WidgetB"]
    end
    HC -->|"import remoteA/WidgetA"| RA
    HC -->|"import remoteB/WidgetB"| RB
    SR <-.->|"shared singleton"| RA & RB
```

*Host and remotes are built separately and negotiate a single copy of React at runtime.*

Module Federation, introduced in [webpack 5](https://webpack.js.org/concepts/module-federation/), lets separate builds share code at runtime. The host declares **remotes** (builds it consumes) and **shared** dependencies (libraries to deduplicate). [Module Federation 2.0](https://module-federation.io/blog/), stable since February 2026, separates the runtime from the bundler, with plugins for webpack, [Rspack](https://rspack.rs/guide/features/module-federation), Rsbuild and [Vite](https://module-federation.io/). Check feature parity for your bundler before relying on it.

```typescript title="host/webpack.config.js" collapse={1-5, 25-30}
const { ModuleFederationPlugin } = require("webpack").container

module.exports = {
  // ... other config
  plugins: [
    new ModuleFederationPlugin({
      name: "host",
      remotes: {
        // Static remotes (known at build time)
        widgetA: "widgetA@https://cdn.example.com/widget-a/remoteEntry.js",
        // Dynamic remotes resolved at runtime
        widgetB: `promise new Promise(resolve => {
          const remoteUrl = window.__WIDGET_REGISTRY__["widgetB"];
          const script = document.createElement("script");
          script.src = remoteUrl;
          script.onload = () => resolve(window.widgetB);
          document.head.appendChild(script);
        })`,
      },
      shared: {
        react: { singleton: true, requiredVersion: "^18.0.0" },
        "react-dom": { singleton: true, requiredVersion: "^18.0.0" },
      },
    }),
  ],
}
```

```typescript title="widget-a/webpack.config.js" collapse={1-5, 20-25}
const { ModuleFederationPlugin } = require("webpack").container

module.exports = {
  plugins: [
    new ModuleFederationPlugin({
      name: "widgetA",
      filename: "remoteEntry.js",
      exposes: {
        "./Widget": "./src/Widget", // What this remote offers
      },
      shared: {
        react: { singleton: true, requiredVersion: "^18.0.0" },
        "react-dom": { singleton: true, requiredVersion: "^18.0.0" },
      },
    }),
  ],
}
```

A multi-tenant host does not know its remotes at build time. The 2.0 [runtime API](https://module-federation.io/guide/runtime/runtime-api) registers and loads them after the tenant configuration arrives:

```typescript title="host/src/federation.ts"
import React from "react"
import { createInstance } from "@module-federation/enhanced/runtime"

const federation = createInstance({
  name: "host",
  remotes: [],
  shared: {
    react: {
      version: React.version,
      lib: () => React,
      shareConfig: { singleton: true, requiredVersion: "^18.0.0" },
    },
  },
})

export async function loadFederatedWidget(name: string, manifestUrl: string) {
  federation.registerRemotes([{ name, entry: manifestUrl }]) // .../mf-manifest.json
  return federation.loadRemote<{ default: React.ComponentType }>(`${name}/Widget`)
}
```

**How sharing works:**

1. The host reads each remote's entry (`remoteEntry.js` or `mf-manifest.json`).
2. The remote registers what it exposes and which shared versions it can supply.
3. On import, the runtime looks in the shared scope.
4. A compatible version is reused; otherwise the remote loads its own copy.
5. `singleton: true` allows only one instance, which React context and hooks need.

**Use it for** first-party widgets from internal teams, micro-frontends on a shared design system, and cases where duplicated dependencies would be expensive.

**Trade-offs:**

- Savings from sharing depend on how much host and remotes overlap. Measure your own builds.
- Same JavaScript context: a remote can read and patch anything, including prototypes.
- Version mismatches surface at runtime. Set [`requiredVersion` and `strictVersion`](https://webpack.js.org/plugins/module-federation-plugin/) deliberately.
- Setup is more involved than the alternatives; adding the next widget is cheap.

ByteDance is a large user, described by Module Federation's creator Zack Jackson on the [Syntax podcast](https://syntax.fm/show/860/module-federation-microfrontends-with-bytedance-s-zack-jackson/transcript).

### Import maps and SystemJS

The standards-based alternative is to ship each widget as an ES module and let an [import map](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/script/type/importmap) say where bare specifiers live. The host generates the map per tenant, usually while rendering the HTML:

```html title="index.html"
<script type="importmap">
  {
    "imports": {
      "react": "https://cdn.example.com/vendor/react@18.3.1/index.js",
      "widget:video-player": "https://cdn.example.com/widgets/video-player/2.1.0/widget.js"
    },
    "scopes": {
      "https://cdn.example.com/widgets/legacy-chart/": {
        "react": "https://cdn.example.com/vendor/react@17.0.2/index.js"
      }
    }
  }
</script>
```

```typescript title="host/src/loadModuleWidget.ts"
export interface WidgetModule {
  mount(root: HTMLElement, sdk: HostSDK): () => void // returns unmount
}

export async function loadModuleWidget(id: string, root: HTMLElement, sdk: HostSDK) {
  const widget: WidgetModule = await import(/* @vite-ignore */ `widget:${id}`)
  return widget.mount(root, sdk)
}
```

What the platform gives you, and what it does not:

- **Sharing is just URL identity.** Every importer of `react` that resolves to the same URL gets the same module instance. Widgets must be built with shared libraries marked external.
- **No version negotiation.** Unlike Module Federation, whoever writes the map picks the versions. `scopes` gives one widget a different copy; two Reacts work only if that widget renders its own root.
- **You supply the ESM builds.** React 19, for example, ships no browser-ready bundle and [points to ESM CDNs such as esm.sh](https://react.dev/blog/2024/04/25/react-19-upgrade-guide); self-hosting means building the module files yourself.
- **Map before use.** An entry must be registered before anything resolves that specifier, and a resolved specifier cannot be remapped.
- **Support.** Import maps work in Chrome 89+, Firefox 108+ and Safari 16.4+. Adding several maps to one document works in Chrome 133+ and Safari 18.4+. Firefox added it in version 162, so older Firefox releases still need one complete map per page load.
- **Integrity.** The map's `integrity` key pins module hashes (Chrome 127+, Firefox 138+, Safari 18+).
- **No unloading.** The module map has no eviction API. Publish each version at a new URL and expect loaded widgets to stay in memory until the page reloads.

[SystemJS](https://github.com/systemjs/systemjs) is a hookable loader that provides the same workflow for the `System.register` format: build widgets with Rollup (`output.format: "system"`) or webpack, declare maps with `<script type="systemjs-importmap">`, and load with `System.import()`.

```javascript
System.addImportMap({ imports: { "widget:video-player": widgetUrl } })
const widget = await System.import("widget:video-player")
System.delete(System.resolve("widget:video-player")) // drop it from the registry
```

It earns its extra runtime when you must support browsers without native modules (back to IE11), when you need hooks into resolution and loading, or when you need to [remove or replace registry entries](https://github.com/systemjs/systemjs/blob/main/docs/api.md), which native modules cannot do. Like native import maps, it isolates nothing.

## Isolating widgets

### Shadow DOM: style isolation only

```mermaid
flowchart TB
    HD["Host document"] --> WC["widget-container element"]
    WC -->|attachShadow| SR["Shadow root"]
    SR --> WS["Widget styles"]
    SR --> WT["Widget markup"]
```

*The widget's DOM and styles are encapsulated. Its JavaScript still runs in the host context.*

A shadow root gives a DOM subtree its own style scope. Styles inside do not leak out and outside selectors do not match inside. Inherited properties (`font`, `color`) and CSS custom properties still cross.

```typescript title="host/src/WidgetContainer.ts"
class WidgetContainer extends HTMLElement {
  // "closed" hides shadowRoot from casual access. It is not a security boundary.
  private shadow = this.attachShadow({ mode: "closed" })

  async loadWidget(moduleUrl: string, styleUrl: string) {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(await (await fetch(styleUrl)).text())
    this.shadow.adoptedStyleSheets = [sheet]

    const root = document.createElement("div")
    this.shadow.append(root)

    // WARNING: no JS isolation. The module runs with the host's privileges.
    const widget: WidgetModule = await import(/* @vite-ignore */ moduleUrl)
    return widget.mount(root, window.hostSDK)
  }
}

customElements.define("widget-container", WidgetContainer)
```

Customisation goes through custom properties and `::part()`:

```css
/* inside the shadow root */
.button {
  background: var(--widget-primary, blue);
}
```

```css
/* in the host */
widget-container {
  --widget-primary: red;
}
```

Use it to stop trusted widgets from fighting over CSS. Add `:host { all: initial }` to cut inherited styles. It does nothing against hostile code.

### iframe sandbox

```mermaid
flowchart TB
    subgraph Host["Host page"]
        PM["postMessage handler"]
    end
    subgraph Frame["Sandboxed iframe"]
        WS["SDK shim"]
        WC["Widget code"]
    end
    WC --> WS
    WS <-->|postMessage| PM
```

*The widget runs in its own browsing context and can reach the host only by message.*

The [`sandbox` attribute](https://html.spec.whatwg.org/multipage/iframe-embed-object.html#attr-iframe-sandbox) starts with every restriction on: no scripts, no forms, no popups, no top-level navigation, and an opaque origin. Each token gives one capability back:

| Token                  | Grants                                               |
| ---------------------- | ---------------------------------------------------- |
| `allow-scripts`        | JavaScript execution                                 |
| `allow-same-origin`    | Keeps the document's real origin                     |
| `allow-forms`          | Form submission                                      |
| `allow-popups`         | `window.open()`, `target="_blank"`                   |
| `allow-modals`         | `alert()`, `confirm()`, `prompt()`                   |
| `allow-top-navigation` | Navigating the top-level page                        |

```html
<!-- widget.example.com is a different origin from the host -->
<iframe
  src="https://widget.example.com/widget-a"
  sandbox="allow-scripts allow-same-origin"
  allow="clipboard-read; clipboard-write"
  csp="script-src 'self'; style-src 'self' 'unsafe-inline'"
></iframe>
```

> [!WARNING]
> Never combine `allow-scripts` and `allow-same-origin` for content on the **host's own origin**. The script can reach the parent DOM, remove the `sandbox` attribute from its own `<iframe>` and reload unrestricted ([MDN](https://developer.mozilla.org/en-US/docs/Web/HTML/Element/iframe#sandbox)). Serve untrusted content from a separate origin.

> [!NOTE]
> The `csp` attribute (CSP Embedded Enforcement) is Chromium-only, and the framed document must opt in (a matching `Content-Security-Policy` or `Allow-CSP-From` response header) or it is blocked. Send the policy from the widget origin as well.

Dropping `allow-same-origin` is stricter but changes the programming model: `localStorage` and IndexedDB throw, requests carry `Origin: null`, and messages from the frame report the origin `"null"`. Widgets then persist data through the host SDK.

**Use it for** untrusted third-party widgets and for anything handling payments or credentials.

**Trade-offs:**

- The strongest isolation the browser offers for code that needs a DOM.
- A separate JavaScript heap per widget, and duplicated libraries.
- Every call crosses `postMessage`: asynchronous, structured-cloned, no functions or live objects.
- A cross-site frame often gets its own process on desktop, which contains CPU hogs and crashes. That is browser policy, not a guarantee.

The wire protocol and both ends of it are in [Host SDK](#host-sdk).

### Web Workers

A worker has its own thread and no DOM, and the host can kill a runaway one with `worker.terminate()`. It is **not** a security boundary by itself: a same-origin worker can still `fetch` with the user's cookies and open the origin's IndexedDB. Spawn it from inside a sandboxed, cross-origin frame when the code is untrusted.

The catch is UI. A worker can only describe what it wants rendered. Shopify's [checkout UI extensions](https://shopify.dev/docs/api/checkout-ui-extensions) run this way, in a Web Worker with a limited set of host components, and Shopify's [Remote DOM](https://github.com/Shopify/remote-dom) library mirrors a DOM tree built in a worker or hidden iframe into the real page.

### A JavaScript engine in WebAssembly

```mermaid
flowchart TB
    subgraph Host["Host main thread"]
        API["Plugin API"]
        subgraph Wasm["Wasm sandbox"]
            QJS["QuickJS engine"] --> PC["Plugin code"]
        end
    end
    UI["Plugin UI (iframe)"]
    API <-->|"calls across the Wasm boundary"| QJS
    UI <-.->|postMessage| API
```

*QuickJS compiled to WebAssembly runs the plugin logic. A separate iframe renders its UI.*

Compile a JavaScript engine such as [QuickJS](https://bellard.org/quickjs/) to WebAssembly and run plugin code inside it. The guest sees only the globals the host creates. Figma prototyped this with Duktape, shipped a Realms-shim sandbox instead, and [moved to QuickJS in 2019](https://www.figma.com/blog/an-update-on-plugin-security/) after vulnerabilities were found in the shim.[^figma-plugin-arch]

[^figma-plugin-arch]: [How plugins run](https://developers.figma.com/docs/plugins/how-plugins-run/) (Figma developer docs) and [How we built the Figma plugin system](https://www.figma.com/blog/how-we-built-the-figma-plugin-system/).

Why this works:

1. **No host `eval`.** The engine evaluates plugin source inside the Wasm module, so the host page needs no `eval()` or `new Function()`.
2. **Capability-based.** No DOM, `fetch` or browser API exists in the guest until the host wires one in.
3. **Small bridge.** Only copied values and explicit handles cross, which avoids the object-graph escapes a same-engine sandbox must defend against.
4. **Limits.** The host can cap memory and stack and interrupt long loops.

```typescript title="host/src/WasmSandbox.ts"
import {
  getQuickJS,
  shouldInterruptAfterDeadline,
  QuickJSContext,
  QuickJSRuntime,
} from "quickjs-emscripten"

class PluginSandbox {
  private runtime!: QuickJSRuntime
  private context!: QuickJSContext

  async initialize() {
    const QuickJS = await getQuickJS()
    this.runtime = QuickJS.newRuntime()
    this.runtime.setMemoryLimit(32 * 1024 * 1024)
    this.runtime.setMaxStackSize(512 * 1024)
    this.context = this.runtime.newContext()
    this.exposeHostAPI()
  }

  private exposeHostAPI() {
    const hostAPI = this.context.newObject()
    const showNotification = this.context.newFunction("showNotification", (msgHandle) => {
      const message = this.context.getString(msgHandle)
      window.hostNotifications.show(message)
      return this.context.undefined
    })

    this.context.setProp(hostAPI, "showNotification", showNotification)
    this.context.setProp(this.context.global, "figma", hostAPI)

    // handles are manually managed
    showNotification.dispose()
    hostAPI.dispose()
  }

  executePlugin(code: string): void {
    // evalCode is synchronous: without a deadline, while(true){} freezes the tab
    this.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + 100))
    const result = this.context.evalCode(code)
    if (result.error) {
      const error = this.context.dump(result.error)
      result.error.dispose()
      throw new Error(`Plugin error: ${JSON.stringify(error)}`)
    }
    result.value.dispose()
  }

  dispose() {
    this.context.dispose()
    this.runtime.dispose()
  }
}
```

Promises created by the plugin do not run until the host calls `runtime.executePendingJobs()`.

**Use it for** plugins that manipulate sensitive documents through an API you design, especially when they must run synchronously against it.

**Trade-offs:**

- The highest build cost: every capability must be exposed, and each one you publish is a commitment.
- Start-up is cheap on desktop: about 10 ms to instantiate the module and create a context with `quickjs-emscripten` 0.32 in Node, excluding the download.
- QuickJS is an interpreter. In a small array-and-integer loop run for this note (Node 26, desktop), it was about 30× slower than V8 with JIT and about 4× slower than V8 with `--jitless`. One loop is not a benchmark suite, but plan for plugins to be fine at calling APIs and poor at number crunching.
- [`quickjs-emscripten`](https://github.com/justjake/quickjs-emscripten) does the hard parts; do not compile your own first.

### Choosing

| Factor              | Module in page    | Shadow DOM   | iframe sandbox        | Wasm engine           |
| ------------------- | ----------------- | ------------ | --------------------- | --------------------- |
| JS isolation        | None              | None         | Strong                | Strong                |
| CSS isolation       | None              | Scoped       | Complete              | No DOM                |
| Shared dependencies | Yes               | Yes          | No                    | No                    |
| Communication       | Direct calls      | Direct calls | `postMessage`         | Bridge calls          |
| Trust required      | Full              | Full         | None                  | None                  |
| Main cost           | Version conflicts | None to speak of | Memory, async API | Building the API, speed |

```mermaid
flowchart TD
    A["New widget source"] --> B{"Is the author trusted?"}
    B -->|Yes| C{"Need independent builds to share libraries?"}
    C -->|"Yes, with version negotiation"| E["Module Federation"]
    C -->|"Yes, host picks versions"| F["Import maps or SystemJS"]
    B -->|No| D{"Needs synchronous access to a host API?"}
    D -->|Yes| G["Wasm engine, plus iframe for UI"]
    D -->|No| H["Sandboxed cross-origin iframe"]
```

*Trust decides the isolation; loading is a separate choice. Add Shadow DOM to trusted widgets when styles collide.*

## Manifest and registry

### Manifest structure

Every widget declares its capabilities, entry points, and requirements via a manifest file. This enables the host to:

- Validate widget compatibility before loading
- Render UI contributions without loading widget code
- Enforce permission boundaries

```json title="widget-a/manifest.json"
{
  "$schema": "https://widgets.example.com/manifest.schema.json",
  "id": "com.example.video-player",
  "name": "Premium Video Player",
  "version": "2.1.0",
  "description": "HD video player with adaptive streaming",
  "author": {
    "name": "Example Corp",
    "email": "widgets@example.com",
    "url": "https://example.com"
  },

  "host": {
    "range": ">=3.0.0 <5.0.0"
  },

  "main": "./dist/widget.js",
  "frame": "./dist/index.html",
  "styles": "./dist/widget.css",
  "remoteEntry": "./dist/remoteEntry.js",

  "contributes": {
    "slots": [
      {
        "id": "content-area",
        "component": "VideoPlayer",
        "props": {
          "defaultQuality": "auto"
        }
      }
    ],
    "commands": [
      {
        "id": "video-player.play",
        "title": "Play Video"
      },
      {
        "id": "video-player.pause",
        "title": "Pause Video"
      }
    ],
    "settings": [
      {
        "id": "video-player.autoplay",
        "type": "boolean",
        "default": false,
        "title": "Autoplay videos"
      }
    ]
  },

  "permissions": ["storage.local", "network.fetch", "ui.notifications"],

  "dependencies": {
    "react": "^18.0.0",
    "react-dom": "^18.0.0"
  },

  "activationEvents": ["onSlot:content-area", "onCommand:video-player.play"],

  "sandbox": {
    "allow": ["scripts", "forms"],
    "csp": "script-src 'self'; style-src 'self' 'unsafe-inline'"
  }
}
```

**Key manifest fields:**

| Field                  | Purpose                                              |
| ---------------------- | ---------------------------------------------------- |
| `id`                   | Globally unique identifier (reverse domain notation) |
| `host.range`           | Host versions the widget supports (semver range)     |
| `main`                 | ES module entry, for in-page widgets                 |
| `frame`                | HTML document, for iframe widgets                    |
| `remoteEntry`          | Module Federation entry (if applicable)              |
| `contributes.slots`    | UI contribution points                               |
| `contributes.commands` | Registered commands                                  |
| `permissions`          | Required host capabilities                           |
| `activationEvents`     | When to load the widget                              |
| `sandbox`              | Sandbox capabilities the widget **requests**         |

The manifest is written by the widget author, so treat it as a request. The host decides the isolation level from who published the widget.

### Contribution points (slots)

Contribution points are named locations in the host UI where widgets can render content. The host declares available slots; widgets register for slots they want to fill.

```typescript title="host/src/SlotRegistry.ts"
interface Slot {
  id: string
  multiple: boolean // Can multiple widgets contribute?
  props: Record<string, unknown> // Props passed to widget
}

interface SlotContribution {
  widgetId: string
  slotId: string
  component: string
  priority: number
}

class SlotRegistry {
  private slots = new Map<string, Slot>()
  private contributions = new Map<string, SlotContribution[]>()

  registerSlot(slot: Slot) {
    this.slots.set(slot.id, slot)
  }

  registerContribution(contribution: SlotContribution) {
    const existing = this.contributions.get(contribution.slotId) || []
    existing.push(contribution)
    existing.sort((a, b) => b.priority - a.priority)
    this.contributions.set(contribution.slotId, existing)
  }

  removeContributions(widgetId: string) {
    for (const [slotId, list] of this.contributions) {
      this.contributions.set(slotId, list.filter((c) => c.widgetId !== widgetId))
    }
  }

  getContributionsForSlot(slotId: string): SlotContribution[] {
    const slot = this.slots.get(slotId)
    if (!slot) return []

    const contributions = this.contributions.get(slotId) || []
    return slot.multiple ? contributions : contributions.slice(0, 1)
  }
}
```

```tsx title="host/src/ContributionPoint.tsx"
function ContributionPoint({ slotId }: { slotId: string }) {
  const contributions = useSlotContributions(slotId)

  return (
    <div className="contribution-point" data-slot={slotId}>
      {contributions.map((contribution) => (
        <WidgetRenderer
          key={contribution.widgetId}
          widgetId={contribution.widgetId}
          component={contribution.component}
        />
      ))}
    </div>
  )
}
```

**Slot patterns from VS Code:**

| Slot Type       | Example        | Behavior                      |
| --------------- | -------------- | ----------------------------- |
| `viewsContainers` | Sidebar panels | Multiple widgets, tabbed      |
| `views`           | Tree views     | Single widget per view        |
| `statusBarItem` (runtime API, not a contribution point) | Status bar | Multiple, ordered by priority |
| `menus`           | Context menus  | Multiple, grouped             |

### Widget registry

The registry is a service that maps widget IDs to their manifests and entry points. It handles:

- Widget discovery and search
- Version resolution
- Dependency validation
- URL resolution for loading

```typescript title="host/src/WidgetRegistry.ts"
interface RegistryEntry {
  id: string
  publisher: "first-party" | "third-party"
  manifest: WidgetManifest
  versions: {
    version: string
    url: string
    checksum: string
    publishedAt: Date
  }[]
}

interface ResolvedWidget {
  id: string
  version: string
  publisher: "first-party" | "third-party" // set by the registry at publish time
  manifestUrl: string
  moduleUrl: string
  frameUrl?: string // absent for widgets with no framed UI
  checksum: string
}

class WidgetRegistry {
  private baseUrl: string
  private cache = new Map<string, RegistryEntry>()

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl
  }

  async resolve(widgetId: string, versionConstraint: string = "latest"): Promise<ResolvedWidget> {
    // Fetch registry entry
    const entry = await this.fetchEntry(widgetId)

    // Resolve version constraint (semver)
    const version = this.resolveVersion(entry.versions, versionConstraint)
    if (!version) {
      throw new Error(`No version matching ${versionConstraint} for ${widgetId}`)
    }

    // Validate host compatibility
    const manifest = await this.fetchManifest(version.url)
    this.validateHostCompatibility(manifest)

    return {
      id: widgetId,
      version: version.version,
      publisher: entry.publisher,
      manifestUrl: `${version.url}/manifest.json`,
      moduleUrl: new URL(manifest.main, `${version.url}/`).href,
      frameUrl: manifest.frame && new URL(manifest.frame, `${version.url}/`).href,
      checksum: version.checksum,
    }
  }

  private async fetchEntry(widgetId: string): Promise<RegistryEntry> {
    if (this.cache.has(widgetId)) {
      return this.cache.get(widgetId)!
    }

    const response = await fetch(`${this.baseUrl}/widgets/${widgetId}`)
    if (!response.ok) {
      throw new Error(`Widget not found: ${widgetId}`)
    }

    const entry = await response.json()
    this.cache.set(widgetId, entry)
    return entry
  }

  private resolveVersion(
    versions: RegistryEntry["versions"],
    constraint: string,
  ): RegistryEntry["versions"][0] | undefined {
    if (constraint === "latest") {
      return versions[0] // Assumes sorted by version desc
    }

    // Semver matching
    return versions.find((v) => satisfies(v.version, constraint))
  }

  private validateHostCompatibility(manifest: WidgetManifest) {
    const hostVersion = getHostVersion()
    if (!satisfies(hostVersion, manifest.host.range)) {
      throw new Error(`Widget needs host ${manifest.host.range}, this is ${hostVersion}`)
    }
  }
}
```

**Registry API design:**

```http
GET /widgets                    # List all widgets (paginated)
GET /widgets/{id}               # Get widget metadata
GET /widgets/{id}/versions      # List versions
GET /widgets/{id}@{version}     # Get specific version
POST /widgets                   # Publish new widget (authenticated)
DELETE /widgets/{id}@{version}  # Unpublish version (admin)
```

A checksum helps only if something verifies it. For module widgets, put it in the import map's `integrity` key. Subresource Integrity cannot cover an iframe's document, so for framed widgets rely on immutable, versioned URLs that only your publish pipeline can write to.

## Host SDK

The SDK is both the stable contract widgets build on and the security boundary. Anything not in it does not exist for an isolated widget.

### API contract

```typescript title="host/src/HostSDK.ts"
interface HostSDK {
  // Lifecycle
  readonly version: string
  onActivate(callback: () => void): Disposable
  onDeactivate(callback: () => void): Disposable

  // UI
  showNotification(options: NotificationOptions): Promise<void>
  showModal(options: ModalOptions): Promise<ModalResult>
  registerCommand(id: string, handler: CommandHandler): Disposable

  // Data
  getData<T>(key: string): Promise<T | undefined>
  setData<T>(key: string, value: T): Promise<void>
  subscribeToData<T>(key: string, callback: (value: T) => void): Disposable

  // Storage (widget-scoped)
  storage: {
    get<T>(key: string): Promise<T | undefined>
    set<T>(key: string, value: T): Promise<void>
    delete(key: string): Promise<void>
  }

  // Network (proxied through host)
  fetch(url: string, options?: RequestInit): Promise<Response>

  // Events
  onEvent(eventType: string, handler: EventHandler): Disposable
  emitEvent(eventType: string, payload: unknown): void
}

interface Disposable {
  dispose(): void
}

interface NotificationOptions {
  type: "info" | "warning" | "error"
  message: string
  duration?: number
  actions?: { label: string; commandId: string }[] // functions cannot cross postMessage
}
```

### Wire protocol for framed widgets

Callbacks and live objects cannot be sent, so `registerCommand` and the `subscribe` methods become messages carrying an ID, and the host sends a message back when the command runs or the data changes. The request and response path looks like this:

```typescript title="sdk/protocol.ts"
export type SdkCall = { type: "SDK_CALL"; requestId: string; method: string; args: unknown[] }

export type SdkResponse = { type: "SDK_RESPONSE"; requestId: string } & (
  | { success: true; result: unknown }
  | { success: false; error: string }
)
```

### Host side

Three checks matter: who sent the message, what that widget is allowed to do, and what the host will do with its own privileges on the widget's behalf.

```typescript title="host/src/IframeSDKHost.ts"
import type { SdkCall, SdkResponse } from "../../sdk/protocol"

type Method = { permission: string; run: (args: any[]) => unknown }

class IframeSDKHost {
  private methods: Record<string, Method>

  constructor(
    private iframe: HTMLIFrameElement,
    private origin: string, // "null" for a frame without allow-same-origin
    private granted: Set<string>,
    private allowedFetchOrigins: Set<string>,
    services: HostServices, // already scoped to this tenant and widget
  ) {
    // Default deny: a method without an entry here cannot be called
    this.methods = {
      showNotification: { permission: "ui.notifications", run: ([o]) => services.notify(o) },
      getData: { permission: "data.read", run: ([k]) => services.getData(k) },
      setData: { permission: "data.write", run: ([k, v]) => services.setData(k, v) },
      "storage.get": { permission: "storage.local", run: ([k]) => services.storage.get(k) },
      "storage.set": { permission: "storage.local", run: ([k, v]) => services.storage.set(k, v) },
      "storage.delete": { permission: "storage.local", run: ([k]) => services.storage.delete(k) },
      fetch: { permission: "network.fetch", run: ([url, init]) => this.proxyFetch(url, init) },
    }
    window.addEventListener("message", this.handleMessage)
  }

  private handleMessage = async (event: MessageEvent<SdkCall>) => {
    // CRITICAL: check the sending window and its origin
    if (event.source !== this.iframe.contentWindow || event.origin !== this.origin) return
    if (event.data?.type !== "SDK_CALL") return
    const { requestId, method, args } = event.data

    try {
      if (!Object.hasOwn(this.methods, method)) throw new Error(`Unknown method: ${method}`)
      const { permission, run } = this.methods[method]
      if (!this.granted.has(permission)) throw new Error(`Permission denied: ${permission}`)
      this.respond({ type: "SDK_RESPONSE", requestId, success: true, result: await run(args) })
    } catch (error) {
      this.respond({ type: "SDK_RESPONSE", requestId, success: false, error: String(error) })
    }
  }

  // Without an allowlist this is a confused deputy: the host would fetch
  // anything, from its own origin, for any widget
  private async proxyFetch(url: string, init: RequestInit = {}) {
    const target = new URL(url)
    if (!this.allowedFetchOrigins.has(target.origin)) throw new Error("Origin not allowed")
    const res = await fetch(target, { ...init, credentials: "omit", redirect: "error" })
    // Response objects cannot be structured-cloned
    return { status: res.status, headers: [...res.headers], body: await res.text() }
  }

  private respond(response: SdkResponse) {
    // An opaque origin can only be addressed with "*"
    this.iframe.contentWindow?.postMessage(response, this.origin === "null" ? "*" : this.origin)
  }

  dispose() {
    window.removeEventListener("message", this.handleMessage)
  }
}
```

### Widget side

```typescript title="widget-sdk/src/index.ts"
import type { SdkCall, SdkResponse } from "../../sdk/protocol"

type Pending = {
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer: number
}

class WidgetSDK {
  private pending = new Map<string, Pending>()

  constructor() {
    window.addEventListener("message", this.handleResponse)
  }

  private handleResponse = (event: MessageEvent<SdkResponse>) => {
    if (event.source !== window.parent || event.data?.type !== "SDK_RESPONSE") return
    const pending = this.pending.get(event.data.requestId)
    if (!pending) return

    this.pending.delete(event.data.requestId)
    clearTimeout(pending.timer)
    if (event.data.success) pending.resolve(event.data.result)
    else pending.reject(new Error(event.data.error))
  }

  private call<T>(method: string, args: unknown[] = []): Promise<T> {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID()
      const timer = window.setTimeout(() => {
        this.pending.delete(requestId)
        reject(new Error(`SDK call timeout: ${method}`))
      }, 10_000)
      this.pending.set(requestId, { resolve, reject, timer })

      const message: SdkCall = { type: "SDK_CALL", requestId, method, args }
      // The shim may not know the host origin; put no secrets in requests
      window.parent.postMessage(message, "*")
    })
  }

  showNotification(options: NotificationOptions) {
    return this.call<void>("showNotification", [options])
  }

  getData<T>(key: string) {
    return this.call<T | undefined>("getData", [key])
  }

  async fetch(url: string, init?: RequestInit) {
    const r = await this.call<{ status: number; headers: [string, string][]; body: string }>("fetch", [url, init])
    const empty = [204, 205, 304].includes(r.status) // these statuses forbid a body
    return new Response(empty ? null : r.body, { status: r.status, headers: r.headers })
  }

  storage = {
    get: <T>(key: string) => this.call<T | undefined>("storage.get", [key]),
    set: <T>(key: string, value: T) => this.call<void>("storage.set", [key, value]),
    delete: (key: string) => this.call<void>("storage.delete", [key]),
  }
}

export const hostSDK = new WidgetSDK()
```

An alternative to checking `source` and `origin` on every message is a `MessageChannel`: after the frame loads, the host transfers one port to it, and all further traffic uses that private pipe. The handshake still has to be checked, and repeated if the frame navigates.

## Multi-tenant orchestration

### Tenant configuration

The tenant config service maps tenant identifiers to their widget configurations. This enables per-tenant customization without code changes.

```mermaid
sequenceDiagram
    participant User
    participant Host
    participant TenantConfig
    participant Registry
    participant CDN

    User->>Host: Load application
    Host->>TenantConfig: GET /tenants/acme/config
    TenantConfig-->>Host: { widgets: ["video-player-premium", "analytics-basic"] }

    loop For each widget ID
        Host->>Registry: Resolve widget URL
        Registry-->>Host: { url, manifest, checksum }
    end

    Host->>CDN: Load widget bundles
    CDN-->>Host: Widget code
    Host->>Host: Mount widgets in slots
    Host-->>User: Render complete
```

*Multi-tenant widget loading flow: tenant config determines widget IDs; registry resolves to URLs; CDN serves bundles.*

```typescript title="host/src/TenantConfig.ts"
interface TenantWidgetConfig {
  widgetId: string
  version?: string // Optional: defaults to "latest"
  slot: string
  config?: Record<string, unknown> // Widget-specific config
  enabled: boolean
}

interface TenantConfig {
  tenantId: string
  widgets: TenantWidgetConfig[]
  featureFlags: Record<string, boolean>
  theme?: ThemeConfig
}

class TenantConfigService {
  private configCache = new Map<string, TenantConfig>()
  private baseUrl: string

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl
  }

  async getConfig(tenantId: string): Promise<TenantConfig> {
    // Check cache first
    if (this.configCache.has(tenantId)) {
      return this.configCache.get(tenantId)!
    }

    const response = await fetch(`${this.baseUrl}/tenants/${tenantId}/config`)
    if (!response.ok) {
      // Fall back to default config
      return this.getDefaultConfig(tenantId)
    }

    const config = await response.json()
    this.configCache.set(tenantId, config)
    return config
  }

  private getDefaultConfig(tenantId: string): TenantConfig {
    return {
      tenantId,
      widgets: [], // No widgets by default
      featureFlags: {},
    }
  }

  async refreshConfig(tenantId: string): Promise<TenantConfig> {
    this.configCache.delete(tenantId)
    return this.getConfig(tenantId)
  }
}
```

### Loader orchestration

```typescript title="host/src/WidgetOrchestrator.ts"
interface LoadedWidget {
  id: string
  version: string
  slot: string
  instance: WidgetInstance
  state: "loading" | "active" | "error" | "inactive"
}

class WidgetOrchestrator {
  private tenantConfig: TenantConfigService
  private registry: WidgetRegistry
  private loadedWidgets = new Map<string, LoadedWidget>()
  private slotRegistry: SlotRegistry
  private policy: IsolationPolicy

  async initialize(tenantId: string) {
    // 1. Fetch tenant configuration
    const config = await this.tenantConfig.getConfig(tenantId)

    // 2. Filter enabled widgets
    const enabledWidgets = config.widgets.filter((w) => w.enabled)

    // 3. Resolve all widgets in parallel
    const resolutions = await Promise.allSettled(
      enabledWidgets.map((w) => this.registry.resolve(w.widgetId, w.version)),
    )

    // 4. Load whatever resolved, in parallel: one slow widget must not block the rest
    await Promise.allSettled(
      resolutions.map((resolution, i) => {
        if (resolution.status === "fulfilled") {
          return this.loadWidget(resolution.value, enabledWidgets[i])
        }
        console.error(`Failed to resolve ${enabledWidgets[i].widgetId}:`, resolution.reason)
      }),
    )
  }

  private async loadWidget(resolved: ResolvedWidget, config: TenantWidgetConfig) {
    const loadedWidget: LoadedWidget = {
      id: resolved.id,
      version: resolved.version,
      slot: config.slot,
      instance: null!,
      state: "loading",
    }

    this.loadedWidgets.set(resolved.id, loadedWidget)

    try {
      // Fetch the manifest for entry points and contributions
      const manifest = await this.fetchManifest(resolved.manifestUrl)

      // Load at the isolation level host policy requires
      const instance = await this.createWidgetInstance(manifest, resolved, config)

      loadedWidget.instance = instance
      loadedWidget.state = "active"

      // Register contribution points
      this.registerContributions(manifest, resolved.id)
    } catch (error) {
      loadedWidget.state = "error"
      console.error(`Failed to load widget ${resolved.id}:`, error)
    }
  }

  private async createWidgetInstance(
    manifest: WidgetManifest,
    resolved: ResolvedWidget,
    config: TenantWidgetConfig,
  ): Promise<WidgetInstance> {
    // Decided by host policy from the publisher, never by the widget's own manifest.
    // The default for anything unknown is the strictest option.
    switch (this.policy.isolationFor(resolved.publisher, resolved.id)) {
      case "federated":
        return this.createFederatedWidget(resolved, manifest, config)
      case "shadow-dom":
        return this.createShadowDomWidget(resolved, manifest, config)
      case "wasm":
        return this.createWasmWidget(resolved, manifest, config)
      default:
        return this.createIframeWidget(resolved, manifest, config)
    }
  }

  private async createIframeWidget(
    resolved: ResolvedWidget,
    manifest: WidgetManifest,
    config: TenantWidgetConfig,
  ): Promise<IframeWidgetInstance> {
    if (!resolved.frameUrl) throw new Error(`${resolved.id} has no framed entry point`)
    const iframe = document.createElement("iframe")

    // Requested capabilities are filtered against what the host is willing to grant
    const grantable = new Set(["scripts", "forms", "popups", "modals"])
    const tokens = (manifest.sandbox?.allow ?? []).filter((a) => grantable.has(a)).map((a) => `allow-${a}`)
    // setAttribute, not sandbox.add(): add() with no tokens creates no attribute,
    // which would leave the frame completely unsandboxed
    iframe.setAttribute("sandbox", tokens.join(" "))

    if (manifest.sandbox?.csp) {
      iframe.setAttribute("csp", manifest.sandbox.csp) // Chromium only
    }

    iframe.src = resolved.frameUrl
    return new IframeWidgetInstance(iframe, resolved.id, config.config)
  }

  async unloadWidget(widgetId: string) {
    const widget = this.loadedWidgets.get(widgetId)
    if (!widget) return

    widget.state = "inactive"

    // Cleanup instance
    await widget.instance.dispose()

    // Remove contributions
    this.slotRegistry.removeContributions(widgetId)

    this.loadedWidgets.delete(widgetId)
  }
}
```

### Feature flags

```typescript title="host/src/FeatureFlags.ts"
interface FeatureFlagService {
  isEnabled(flag: string, context: FlagContext): boolean
  getVariant<T>(flag: string, context: FlagContext): T | undefined
}

interface FlagContext {
  tenantId: string
  userId?: string
  environment: "production" | "staging" | "development"
}

class WidgetFeatureFlags {
  private flags: FeatureFlagService

  isWidgetEnabled(widgetId: string, tenantConfig: TenantWidgetConfig, context: FlagContext): boolean {
    // 1. Check tenant config first
    if (!tenantConfig.enabled) return false

    // 2. Check feature flag override
    const flagKey = `widget.${widgetId}.enabled`
    if (this.flags.isEnabled(flagKey, context) === false) {
      return false
    }

    // 3. Check rollout percentage
    const rolloutFlag = `widget.${widgetId}.rollout`
    const rollout = this.flags.getVariant<number>(rolloutFlag, context)
    if (rollout !== undefined) {
      // Salt with the widget ID, or the same users are early for every rollout
      return this.bucket(`${widgetId}:${context.userId ?? context.tenantId}`) < rollout
    }

    return true
  }

  // FNV-1a: stable across sessions, not cryptographic
  private bucket(key: string): number {
    let hash = 0x811c9dc5
    for (let i = 0; i < key.length; i++) {
      hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193)
    }
    return (hash >>> 0) % 100
  }
}
```

## Performance and resource budgets

### Main thread

A loader that fetches and initialises widgets one after another delays everything:

```mermaid
flowchart LR
    A[Host init] --> B[Fetch config] --> C[Fetch A] --> D[Run A] --> E[Fetch B] --> F[Run B] --> G[First paint]
```

Render the shell first, fetch in parallel, and paint each widget as it arrives:

```mermaid
flowchart LR
    A[Host init] --> B[Fetch config] --> S[Paint skeletons]
    S --> C[Fetch A] --> D[Run and paint A]
    S --> E[Fetch B] --> F[Run and paint B]
```

```typescript title="host/src/OptimizedLoader.ts"
async function loadWidgets(configs: TenantWidgetConfig[]) {
  renderSkeletons(configs)

  await Promise.allSettled(
    configs.map(async (config) => {
      const bundle = await fetchWidgetBundle(config.widgetId)
      await yieldToMain() // let input and rendering happen between initialisations
      await initializeWidget(bundle)
    }),
  )
}

function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as any).scheduler
  if (scheduler?.yield) return scheduler.yield()
  return new Promise((resolve) => setTimeout(resolve, 0))
}
```

[`scheduler.yield()`](https://developer.mozilla.org/en-US/docs/Web/API/Scheduler/yield) ships in Chromium 129+ and Firefox 142+ but not Safari, so the fallback still matters.[^scheduler-yield]

[^scheduler-yield]: [Use scheduler.yield() to break up long tasks](https://developer.chrome.com/blog/use-scheduler-yield), Chrome for Developers.

### Memory

Budgets to start from (assumptions; browsers publish no per-page heap limit you can rely on):

| Device class     | Page budget | Per widget |
| ---------------- | ----------- | ---------- |
| Low-end mobile   | 50–100 MB   | 5–10 MB    |
| Mid-range mobile | 200–300 MB  | 20–30 MB   |
| Desktop          | 500 MB–1 GB | 50–100 MB  |

You cannot reliably measure memory per widget. `performance.memory` is non-standard, Chromium-only and reports the whole heap. [`measureUserAgentSpecificMemory()`](https://developer.mozilla.org/en-US/docs/Web/API/Performance/measureUserAgentSpecificMemory) is also Chromium-only and needs a cross-origin isolated page. So budget by declared estimates and unload hidden widgets first:

```typescript title="host/src/WidgetBudget.ts"
type Live = { estimateMB: number; visible: boolean; lastSeen: number; instance: WidgetInstance }

class WidgetBudget {
  private live = new Map<string, Live>()

  constructor(private maxMB: number) {}

  async admit(id: string, widget: Live): Promise<boolean> {
    const used = () => [...this.live.values()].reduce((sum, w) => sum + w.estimateMB, 0)

    while (used() + widget.estimateMB > this.maxMB) {
      const victim = [...this.live]
        .filter(([, w]) => !w.visible)
        .sort((a, b) => a[1].lastSeen - b[1].lastSeen)[0]
      if (!victim) return false

      this.live.delete(victim[0])
      await victim[1].instance.dispose() // removing an iframe frees its realm; modules stay loaded
    }

    this.live.set(id, widget)
    return true
  }
}
```

### Storage

Widget storage comes out of some origin's quota. Data kept by the host counts against the host; a cross-origin frame gets its own partitioned storage, and a frame with an opaque origin gets none. Quota and eviction rules are covered in [Offline-First Architecture](./offline-first-architecture.md) and [MDN](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria).

For host-side storage, namespace by tenant and widget, using a compound key so that a widget cannot forge another's prefix:

```typescript title="host/src/WidgetStorage.ts"
class WidgetStorage {
  constructor(private db: IDBPDatabase, private tenantId: string, private widgetId: string) {}

  private key(key: string) {
    return [this.tenantId, this.widgetId, key]
  }

  get<T>(key: string): Promise<T | undefined> {
    return this.db.get("widget_storage", this.key(key))
  }

  async set(key: string, value: unknown) {
    await this.db.put("widget_storage", value, this.key(key))
  }

  delete(key: string) {
    return this.db.delete("widget_storage", this.key(key))
  }
}
```

(`IDBPDatabase` is from the [`idb`](https://github.com/jakearchibald/idb) wrapper.) Enforce a per-widget size cap in `set`, or one widget can fill the host's quota.

## Real-world implementations

### VS Code extensions

- Extensions run in a separate [**extension host**](https://code.visualstudio.com/api/advanced-topics/extension-host): a Node.js process, or a web worker in the browser.
- Custom UI uses [**webviews**](https://code.visualstudio.com/api/extension-guides/webview), iframe-like surfaces that talk to the extension by message.

| Decision            | Rationale                                                                                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Separate process    | A slow or crashing extension does not take the editor UI with it                                                                                            |
| Activation events   | Lazy loading; [since 1.74](https://code.visualstudio.com/api/references/activation-events), several are derived from `contributes` without being declared |
| Contribution points | Declarative UI integration through the manifest                                                                                                             |
| Sandboxed webviews  | HTML panels cannot reach the workbench DOM                                                                                                                  |

```json
{
  "name": "my-extension",
  "activationEvents": ["onLanguage:javascript"],
  "contributes": {
    "commands": [{ "command": "ext.doThing", "title": "Do Thing" }],
    "menus": {
      "editor/context": [{ "command": "ext.doThing" }]
    }
  }
}
```

Process separation buys stability, **not security**. The extension host [has the same permissions as VS Code itself](https://code.visualstudio.com/docs/configure/extensions/extension-runtime-security): an extension can read and write files, make network requests and run processes. The defence is Marketplace scanning and publisher trust, not a sandbox.

### Figma plugins

Plugins have two halves, as in the [Wasm diagram](#a-javascript-engine-in-webassembly): an iframe renders the plugin UI and has browser APIs but no document access; the logic runs in the sandbox on the main thread with the `figma` document API and no DOM. The two exchange messages. No single piece of plugin code has both the document and the network. The price is interpreter speed, which is tolerable because plugins mostly call into Figma.

### Shopify embedded apps

- An app runs in an **iframe** inside the Shopify admin.
- It talks to the admin through **App Bridge**, now [loaded from Shopify's CDN](https://shopify.dev/docs/api/app-bridge/migration-guide) and exposed as a global `shopify` object. The older `createApp` factory from `@shopify/app-bridge` is deprecated.

```html title="index.html"
<meta name="shopify-api-key" content="%SHOPIFY_API_KEY%" />
<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>
```

```typescript title="app.ts"
await shopify.toast.show("Order updated", { duration: 5000 })

open("shopify://admin/orders", "_top")

const idToken = await shopify.idToken()
await fetch("/api/orders", {
  headers: { Authorization: `Bearer ${idToken}` },
})
```

In React, [`useAppBridge`](https://shopify.dev/docs/api/app-bridge-library/react-hooks/useappbridge) returns the same global. UI such as `<s-modal>` and `<s-app-window>` ships as web components that the admin renders outside the app's frame.

Each store is a tenant. Apps are installed per store with OAuth scopes, and the backend identifies the store from the verified [ID token](https://shopify.dev/docs/apps/build/authentication-authorization/session-tokens) (`dest` claim), never from anything the client merely asserts.

### Salesforce Lightning Web Security

Salesforce runs components from multiple vendors on one page. Under [Lightning Web Security](https://developer.salesforce.com/docs/platform/lightning-components-security/guide/lws-intro.html), each namespace gets a dedicated JavaScript sandbox, and the architecture brokers calls so that components can still import from other namespaces as if they shared one environment. Globals are "distorted" to block dangerous behaviour, and Shadow DOM handles style encapsulation. Salesforce's open-source [near-membrane](https://github.com/salesforce/near-membrane) library shows the technique: connected JavaScript realms, with distortions supplying the security policy.

The trade-off is slightly different JavaScript semantics. Most code works unchanged; code that relies on unusual global behaviour needs adaptation.

## Common pitfalls

### 1. Loading all widgets eagerly

**The mistake:** Fetching and initializing all widgets on page load regardless of visibility.

**Example:** Dashboard with 20 widgets; user only sees 4 above the fold. Loading all 20 spends most of the start-up work on widgets nobody can see.

**Why it happens:** Simpler implementation; deferred loading requires tracking visibility.

**Solution:**

```typescript
class LazyWidgetLoader {
  private observer: IntersectionObserver
  private pendingWidgets = new Map<Element, string>()

  constructor() {
    this.observer = new IntersectionObserver(
      this.handleIntersection,
      { rootMargin: "100px" }, // Preload slightly before visible
    )
  }

  registerSlot(element: Element, widgetId: string) {
    this.pendingWidgets.set(element, widgetId)
    this.observer.observe(element)
  }

  private handleIntersection: IntersectionObserverCallback = (entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) {
        const widgetId = this.pendingWidgets.get(entry.target)
        if (widgetId) {
          this.loadWidget(widgetId, entry.target)
          this.pendingWidgets.delete(entry.target)
          this.observer.unobserve(entry.target)
        }
      }
    }
  }
}
```

### 2. Trusting any postMessage

**The mistake:** acting on a message without checking who sent it.

```typescript
// DANGEROUS
window.addEventListener("message", (event) => {
  if (event.data.type === "WIDGET_REQUEST") {
    handleWidgetRequest(event.data)
  }
})
```

**Impact:** any window holding a reference to yours (a page that framed or opened it, another widget's frame) can trigger actions with the user's credentials.

**Solution:** check `event.source` against the frame you created and `event.origin` against the origin you expect, as `IframeSDKHost` does. An origin allowlist alone lets one trusted widget impersonate another.

### 3. Shared dependency version conflicts

**The mistake:** Host uses React 18, widget bundled with React 17, both load.

**Impact:** Two React instances cause context mismatches, hooks fail mysteriously.

**Solution:**

```typescript
// webpack.config.js (host)
new ModuleFederationPlugin({
  shared: {
    react: {
      singleton: true,
      requiredVersion: "^18.0.0",
      strictVersion: true, // Fail if incompatible
    },
  },
})
```

Also validate in registry:

```typescript
function validateWidgetCompatibility(manifest: WidgetManifest) {
  const hostReact = "18.2.0"
  const widgetReact = manifest.dependencies?.react

  if (widgetReact && !satisfies(hostReact, widgetReact)) {
    throw new Error(`Widget requires React ${widgetReact}, host has ${hostReact}`)
  }
}
```

### 4. No lifecycle management

**The mistake:** Loading widgets but never unloading them when no longer needed.

**Impact:** Memory grows unbounded; 50 widgets loaded over time, only 5 visible.

**Solution:**

```typescript
interface WidgetInstance {
  activate(): Promise<void>
  deactivate(): Promise<void>
  dispose(): Promise<void>
}

class WidgetLifecycleManager {
  private activeWidgets = new Map<string, WidgetInstance>()
  private visibleWidgets = new Set<string>()

  async handleVisibilityChange(widgetId: string, visible: boolean) {
    const widget = this.activeWidgets.get(widgetId)
    if (!widget) return

    if (visible) {
      this.visibleWidgets.add(widgetId)
      await widget.activate()
    } else {
      this.visibleWidgets.delete(widgetId)
      await widget.deactivate()

      // Unload after period of invisibility
      setTimeout(() => {
        if (!this.visibleWidgets.has(widgetId)) {
          this.unloadWidget(widgetId)
        }
      }, 60000) // 1 minute
    }
  }

  private async unloadWidget(widgetId: string) {
    const widget = this.activeWidgets.get(widgetId)
    if (widget) {
      await widget.dispose()
      this.activeWidgets.delete(widgetId)
    }
  }
}
```

### 5. Blocking the main thread during start-up

**The mistake:** downloading a large bundle as text and running it with `new Function`, or activating every widget in one task.

**Impact:** the UI freezes while widgets parse and initialise.

**Solution:** load code as scripts or modules (`import()`), which lets the browser fetch, cache and often parse it off the main thread; yield between activations; move heavy computation into workers. You cannot chop a bundle into arbitrary pieces and parse them in idle time, so split it at build time.

## Decisions to make early

1. **Trust model.** Internal teams only, or an open marketplace? This changes everything else and is the hardest to change later.
2. **API surface.** What will widgets be able to do? Once third parties depend on it, removing anything is expensive.
3. **Versioning.** How do the host SDK, the manifest schema and shared libraries evolve?
4. **Failure handling.** What does the page look like when a widget fails to load, hangs or crashes?

Reasonable starting points:

| Scenario                    | Isolation                  | Loading                         | Registry                    |
| --------------------------- | -------------------------- | ------------------------------- | --------------------------- |
| Internal micro-frontends    | None needed                | Module Federation or import maps | Internal registry           |
| Third-party app marketplace | Cross-origin iframe        | Iframe URL                      | Custom registry, OAuth      |
| Plugins over sensitive data | Wasm engine, iframe for UI | Host fetches source             | Signed, reviewed manifests  |

Start with the tighter boundary. Granting more capabilities later is easy; taking them away breaks widgets.

## Appendix

### Terminology

| Term                   | Definition                                                                 |
| ---------------------- | -------------------------------------------------------------------------- |
| **Module Federation**  | Runtime code sharing between separately built applications                 |
| **Import map**         | JSON that maps module specifiers to URLs                                   |
| **Contribution point** | Named place in the host UI where widgets can appear                        |
| **Manifest**           | JSON file declaring a widget's metadata, contributions and requests        |
| **Activation event**   | Trigger that causes a widget to load (slot visible, command invoked)       |
| **Sandbox**            | Restricted execution environment                                           |
| **Shadow DOM**         | Encapsulated DOM subtree with its own style scope                          |
| **QuickJS**            | Small embeddable JavaScript engine that can be compiled to WebAssembly     |

### Further reading

**Loading:**

- [webpack: Module Federation](https://webpack.js.org/concepts/module-federation/)
- [Module Federation blog](https://module-federation.io/blog/) and [runtime API](https://module-federation.io/guide/runtime/runtime-api)
- [Rspack: Module Federation](https://rspack.rs/guide/features/module-federation)
- [MDN: import maps](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/script/type/importmap)
- [SystemJS](https://github.com/systemjs/systemjs) and its [API](https://github.com/systemjs/systemjs/blob/main/docs/api.md)

**Isolation:**

- [WHATWG HTML: `sandbox`](https://html.spec.whatwg.org/multipage/iframe-embed-object.html#attr-iframe-sandbox) and [MDN](https://developer.mozilla.org/en-US/docs/Web/HTML/Element/iframe#sandbox)
- [web.dev: Playing safely in sandboxed iframes](https://web.dev/articles/sandboxed-iframes)
- [MDN: Content Security Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/CSP)
- [MDN: Using shadow DOM](https://developer.mozilla.org/en-US/docs/Web/API/Web_components/Using_shadow_DOM)
- [MDN: `Window.postMessage`](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)

**Multi-tenancy:**

- [ConfigCat: targeting features by tenant](https://configcat.com/blog/how-to-target-features-by-tenants/)
- [AWS AppConfig for multi-tenant SaaS configuration](https://aws.amazon.com/blogs/mt/using-aws-appconfig-to-manage-multi-tenant-saas-configurations/)
