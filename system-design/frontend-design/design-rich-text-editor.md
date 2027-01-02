---
title: Design a Rich Text Editor
description: "How modern rich text editors actually work — document models (ProseMirror, Slate, Lexical, Quill), contentEditable trade-offs, IME-safe input handling, and real-time collaboration via OT and CRDTs, with the production patterns used by Google Docs, Figma, Notion, Linear, and Meta."
date: 2026-08-26
lastVerified: 2027-01-02
tags: [frontend, "system-design", architecture, "state-management", accessibility]
---
# Design a Rich Text Editor

A web rich text editor is the place where browser quirks, IME composition, accessibility, and distributed systems all collide inside a single `<div contenteditable>`. This article unpacks the four design axes that decide everything else — document model, rendering surface, input pipeline, and collaboration architecture — and grounds them in how Google Docs, Figma, Notion, Linear, and Meta's own editors actually work today.

```mermaid
%% Diagram: Rich Text Editor Architecture Input Events Flow Through The Transaction Engine U
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    INPUT["Input\nKeyboard / Mouse / IME / Paste"]
    Schema["Schema"]
    State["Editor State"]
    Trans["Transaction Engine"]
    History["Undo/Redo"]
    DOM["DOM Reconciler"]
    Cursor["Selection"]
    Decorations["Marks"]
    Local["Local Ops"]
    Sync["Sync"]
    Remote["Remote Ops"]

    INPUT --> Trans
    Trans --> State
    State --> History
    Schema --> State
    State --> DOM
    DOM --> Cursor
    DOM --> Decorations
    Local --> Sync --> Remote
    Trans <--> Local
```

*Anatomy of a modern editor: input events fan into a transaction engine, the engine produces immutable state, the reconciler syncs the DOM, and the collaboration layer rides on the same transaction stream.*
## Mental model

Every modern editor reduces to the same five-piece pipeline:

1. **Input surface** — `contentEditable`, hidden `<textarea>`, or synthetic event capture. Owns IME, paste, drag-and-drop.
2. **Transaction engine** — turns input events into atomic, reversible operations against a typed schema.
3. **Document model** — a flat operation log (Quill Delta) or a hierarchical tree of nodes with inline marks (ProseMirror, Slate, Lexical).
4. **Reconciler** — projects model state to the DOM, then maps DOM selection back to model positions.
5. **Collaboration layer** — rebases local transactions against remote ones using Operational Transform (OT) or a Conflict-free Replicated Data Type (CRDT).

The interesting design decisions live at the boundaries: how much of the input pipeline you delegate to the browser, whether the model is linear or hierarchical, and which collaboration model your transaction shape can support.

## Why rich text on the web is hard

`contentEditable` grew out of browser vendors' editing modes and was specified after the fact, so engines disagree on the details. The four sharp edges every editor has to handle:

- **`contentEditable` inconsistency.** Identical user gestures produce different DOM mutations across Chrome, Firefox, and Safari (e.g., the markup the browser inserts when you press <kbd>Enter</kbd> in an empty heading varies between `<div>`, `<p>`, and `<br>`).
- **IME composition.** Input Method Editors for CJK and many other scripts compose characters across many keystrokes; the editor must allow composition to commit through the browser, not block it.
- **Selection edge cases.** Cursor placement at zero-width block boundaries, triple-click semantics, and selection across nested blocks have no fully spec-defined behavior.
- **Undo granularity.** What counts as one undoable action — a keystroke, a word boundary, a formatting change, a transaction batch — is a product decision the browser will not make for you.

`document.execCommand` — the only standardized rich-text formatting API — is now formally deprecated; the W3C Editing Working Group's draft explicitly tells authors to use a JavaScript editor library instead and that the spec is incomplete and "it is not expected that it will advance beyond draft status"[^execcommand]. The intended successors are split: [**Input Events Level 2**](https://www.w3.org/TR/input-events-2/) for intercepting edits, and the **EditContext API** ([W3C WD](https://www.w3.org/TR/edit-context/), shipped in Chromium 121 in January 2024) for decoupling editing state from the DOM and giving custom-rendered editors (canvas, virtualized lists) first-class IME support[^editcontext]. Cross-browser EditContext support is still partial (Firefox and Safari do not implement it), so editors that target every engine still build their command layer on `contentEditable` and `beforeinput`.

[^execcommand]: [W3C Editing Working Group — execCommand draft](https://w3c.github.io/editing/docs/execCommand/) ("This spec is incomplete and it is not expected that it will advance beyond draft status") and [MDN: Document.execCommand()](https://developer.mozilla.org/en-US/docs/Web/API/Document/execCommand).
[^editcontext]: [W3C EditContext API Working Draft](https://www.w3.org/TR/edit-context/) and [Chrome for Developers — Introducing the EditContext API](https://developer.chrome.com/blog/introducing-editcontext-api).

> [!TIP]
> If you only need a plain-text input that grows with its content, `<div contenteditable="plaintext-only">` reached [Baseline (Newly available) in March 2025](https://web.dev/blog/contenteditable-plaintext-only-baseline). It strips formatting from paste, disables `execCommand` style commands, and keeps you out of the rich-text rabbit hole entirely.

### Browser constraints worth budgeting for

| Constraint                          | Impact                                                     | Mitigation                                  |
| ----------------------------------- | ---------------------------------------------------------- | ------------------------------------------- |
| 16ms frame budget at 60fps          | Heavy DOM mutation blocks typing                           | Transaction batching, incremental rendering |
| DOM mutation overhead               | Frequent updates cause layout thrashing                    | Virtual DOM or custom reconciler            |
| Selection API gaps                  | Cannot programmatically place cursor in some empty states  | Shadow / virtual selection tracking         |
| `execCommand` deprecation           | No standard formatting API                                 | Custom command system per editor framework  |
| `beforeinput` IME exception         | `insertCompositionText` events are not cancelable          | Allow composition; commit at `compositionend` |

### Scale factors that change the architecture

| Factor             | Small Scale   | Large Scale                          |
| ------------------ | ------------- | ------------------------------------ |
| Document size      | < 1,000 words | > 100,000 words                      |
| Concurrent editors | 1–2           | 50+                                  |
| Nesting depth      | 2–3 levels    | Unlimited (outliners, nested tables) |
| Update frequency   | < 1 / sec     | > 10 / sec per user                  |

Large documents force virtualization (rendering only visible blocks) and efficient position mapping. High concurrency demands robust conflict resolution — and that is the point at which your model choice locks you in.

## Document model representations

The model is the highest-leverage decision in the architecture. Three shapes dominate; everything else is a variation on them.

```mermaid
%% Diagram: Document model comparison — Delta vs Marks-on-tree vs Custom node tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Delta["Quill Delta — linear ops"]
        D1["{ insert: 'Hello ' }"]
        D2["{ insert: 'World',\nattributes: { bold: true } }"]
        D3["{ insert: '\\n' }"]
        D1 --> D2 --> D3
    end

    subgraph PM["ProseMirror — node tree + flat marks"]
        P1["doc"]
        P2["paragraph"]
        P3["text 'Hello '"]
        P4["text 'World' marks=[bold]"]
        P1 --> P2
        P2 --> P3
        P2 --> P4
    end

    subgraph LX["Lexical / Slate — typed node tree"]
        L1["RootNode"]
        L2["ParagraphNode"]
        L3["TextNode 'Hello '"]
        L4["TextNode 'World' format=BOLD"]
        L5["DecoratorNode (mention, embed)"]
        L1 --> L2
        L2 --> L3
        L2 --> L4
        L2 --> L5
    end
```

*Three document model shapes for the same content. Delta is a linear op log; ProseMirror is a node tree with marks held flat on inline runs; Lexical and Slate are typed node trees with decorator nodes for arbitrary emb...*
The model dictates everything downstream. Linear ops compose under OT but make non-linear structure (nested tables, columns, pivot blocks) painful. Tree+marks make structural edits cheap but require a normalization or schema layer to stay valid. Typed node trees with decorators (Lexical, Slate) give you the most freedom — and the most rope.

## The two axes that pick your editor

The first decision is the **document model**: a linear sequence of operations, or a hierarchical tree of typed nodes with marks. The second is **who drives the DOM**: let the browser edit a `contentEditable` element and read back what it did, or intercept input and render from your own model. Together they give three common paths.

| Who drives the DOM                         | Linear (Delta)     | Hierarchical (node tree)    |
| ------------------------------------------ | ------------------ | --------------------------- |
| Browser edits, editor observes             | Quill              | (rare)                      |
| Schema-driven view over `contentEditable`  | (rare)             | ProseMirror, Tiptap         |
| Own reconciler over `contentEditable`      | (rare)             | Lexical, Slate              |

Replacing `contentEditable` altogether, with a hidden input or EditContext and your own rendering, is a fourth path. It is what canvas editors such as Google Docs take, and it means rebuilding selection, IME and accessibility yourself.

### Path 1 — `contentEditable` over a linear delta (Quill)

**How it works.** Quill renders into a `contentEditable` element, observes mutations, and translates them into [Delta operations](https://quilljs.com/docs/delta/) — a sequence of `insert`, `retain`, and `delete` ops with attribute payloads. The Delta itself is your document.

```ts title="quill-delta-example.ts"
import Quill from "quill"

const doc = {
  ops: [
    { insert: "Hello " },
    { insert: "World", attributes: { bold: true } },
    { insert: "\n" },
  ],
}

const formatBold = {
  ops: [
    { retain: 6 },
    { retain: 5, attributes: { bold: true } },
  ],
}
```

**Best for.** Comment composers, chat boxes, blog post editors. Slack is among the products listed as Quill users[^slack-quill]; the format is OT-friendly and the browser gives you native typing feel and IME for free.

[^slack-quill]: [Liveblocks' 2025 comparison of rich text editor frameworks](https://liveblocks.io/blog/which-rich-text-editor-framework-should-you-choose-in-2025).

**Trade-offs.**

- ✅ Fast time to ship, native typing feel, native spell check and IME.
- ✅ Linear ops compose cleanly under OT.
- ❌ Browser inconsistencies leak through anywhere the model deviates from "paragraph of styled inline text".
- ❌ Tables, nested lists, and arbitrary block embeds are awkward — you are continually fighting the browser to enforce structure.

### Path 2 — Hierarchical model with controlled `contentEditable` (ProseMirror, Tiptap)

**How it works.** Define a strict `Schema` that names every node and mark and constrains valid nesting. All edits flow through `Transaction` objects against an immutable `EditorState`; a `view` keeps `contentEditable` in sync with state and parses unexpected mutations back into transactions[^pm-guide].

[^pm-guide]: [ProseMirror Guide — Documents](https://prosemirror.net/docs/guide/) and [ProseMirror Guide — Collab](https://prosemirror.net/docs/guide/#collab).

```ts title="prosemirror-schema.ts" collapse={1-1}
import { Schema, NodeSpec, MarkSpec } from "prosemirror-model"

const nodes: Record<string, NodeSpec> = {
  doc: { content: "block+" },
  paragraph: {
    content: "inline*",
    group: "block",
    parseDOM: [{ tag: "p" }],
    toDOM: () => ["p", 0],
  },
  heading: {
    attrs: { level: { default: 1 } },
    content: "inline*",
    group: "block",
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    })),
    toDOM: (node) => [`h${node.attrs.level}`, 0],
  },
  text: { group: "inline" },
}

const marks: Record<string, MarkSpec> = {
  bold: {
    parseDOM: [{ tag: "strong" }, { tag: "b" }],
    toDOM: () => ["strong", 0],
  },
  link: {
    attrs: { href: {} },
    parseDOM: [{ tag: "a[href]", getAttrs: (dom) => ({ href: (dom as HTMLElement).getAttribute("href") }) }],
    toDOM: (node) => ["a", { href: node.attrs.href }, 0],
  },
}

const schema = new Schema({ nodes, marks })
```

```ts title="prosemirror-transaction.ts"
import { EditorState, Transaction } from "prosemirror-state"

function applyBold(state: EditorState): Transaction {
  const { from, to } = state.selection
  return state.tr.addMark(from, to, schema.marks.bold.create())
}

const newState = state.apply(applyBold(state))
```

**Best for.** CMS authoring, documentation tools, and anywhere editorial structure must be enforced. The New York Times' newsroom CMS, Oak, is built on ProseMirror[^nyt-oak]; the team has since open-sourced [`@nytimes/react-prosemirror`](https://github.com/nytimes/react-prosemirror) for React-first rendering (active development moved to [`@handlewithcare/react-prosemirror`](https://github.com/handlewithcarecollective/react-prosemirror) in January 2025).

[^nyt-oak]: [NYT Open — Building a Text Editor for a Digital-First Newsroom](https://open.nytimes.com/building-a-text-editor-for-a-digital-first-newsroom-f1cb8367fc21) (Sophia Ciocca, NYT engineering blog).

**Trade-offs.**

- ✅ Schema rejects invalid documents at the boundary; you cannot nest a heading inside a paragraph by accident.
- ✅ Transactions are atomic and serializable; collab, undo, and time-travel debugging fall out of the same primitive.
- ✅ Mature collaboration via `prosemirror-collab`.
- ❌ Steep learning curve; the API surface is large and intentionally minimal at the same time.
- ❌ Still relies on `contentEditable`, so you inherit the browser's behavior in the corners ProseMirror does not patch.

### Path 3 — Own reconciler (Lexical, Slate)

**How it works.** Slate renders its node tree through React and intercepts edits on the `contentEditable` root. Lexical also attaches to a single `contentEditable` element, but reconciles the DOM itself rather than letting React (or any UI framework) drive updates — Meta's stated goal is lower latency and full control over keystroke-to-pixel time[^lexical-intro]. Mutations only happen inside `editor.update(() => …)` callbacks; reads use `editor.read()`. State is a tree of typed nodes (paragraph, text, custom decorator) with their own `createDOM` / `updateDOM` / `decorate` methods.

[^lexical-intro]: [Lexical — Introduction](https://lexical.dev/docs/intro). Describes the core/package split and notes that Lexical began at Meta and powers text editing in Meta's web products and at Bloomberg.

```ts title="lexical-state.ts"
import { $getRoot, $createParagraphNode, $createTextNode } from "lexical"

editor.update(() => {
  const root = $getRoot()
  const paragraph = $createParagraphNode()
  const text = $createTextNode("Hello World")
  paragraph.append(text)
  root.append(paragraph)
})

editor.getEditorState().read(() => {
  const root = $getRoot()
  console.log(root.getTextContent())
})
```

The `$`-prefix convention is deliberate: `$getRoot()`, `$getSelection()`, and the rest only work inside an `update` or `read` context — analogous to React Hooks, calling them outside throws.

**Best for.** Pixel-perfect rendering, complex inline embeds (mentions, polls, attachments), and anywhere you need a modular core with a plugin-driven feature set. Meta uses Lexical for text editing across its web products[^lexical-intro].

**Trade-offs.**

- ✅ Complete control; framework-agnostic core; explicit reconciliation.
- ✅ Headless: bring your own React / Vue / Svelte / vanilla bindings.
- ✅ Modular core — but it is not tiny: `lexical` 0.54 measures roughly 74 KB min+gzip for the full production build, and realistic editors pull in list, link, history, and rich-text packages on top.
- ❌ IME composition still goes through the browser's `contentEditable`, but your reconciler and custom nodes must not disturb the DOM node being composed into.
- ❌ Custom nodes are your accessibility responsibility: `contentEditable` covers plain text, but decorator UI needs its own roles, names and keyboard handling.

### Choosing among them

Use the decision tree below as a starting point. The collaboration question (offline-first versus server-coordinated real-time) tends to dominate any other factor.

```mermaid
%% Diagram: Editor framework decision tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Start[/Need a rich text editor/]
    Start --> Q1{Hierarchy beyond paragraphs and lists?}

    Q1 -- "No" --> Q2{Need real-time collab?}
    Q2 -- "No" --> Quill["Quill\nLinear ops, contentEditable\nFastest path to ship"]
    Q2 -- "Yes, OT-friendly" --> Quill

    Q1 -- "Yes" --> Q3{Need a custom reconciler and framework-agnostic core?}
    Q3 -- "Yes" --> Lexical["Lexical\nCustom reconciler\nMeta scale, headless"]
    Q3 -- "No" --> Q4{Schema-enforced model?}
    Q4 -- "Yes" --> ProseMirror["ProseMirror\nSchema + Steps + StepMap\nMature collab via prosemirror-collab"]
    Q4 -- "No, schemaless flexibility" --> Slate["Slate\nNormalization-based\nReact-first"]

    ProseMirror --> Collab1{Need offline-first collab?}
    Lexical --> Collab2{Need offline-first collab?}
    Slate --> Collab3{Need offline-first collab?}

    Collab1 -- "Yes" --> Yjs["Add Yjs via y-prosemirror"]
    Collab2 -- "Yes" --> Yjs2["Add Yjs via @lexical/yjs"]
    Collab3 -- "Yes" --> Yjs3["Add Yjs via slate-yjs"]
```

*A first-cut decision tree for picking among Quill, ProseMirror, Slate, and Lexical, then layering Yjs for offline-first collaboration.*
| Factor              | Quill (`contentEditable`) | ProseMirror (controlled)             | Lexical (custom)                   | Slate (custom + plugins)        |
| ------------------- | ------------------------- | ------------------------------------ | ---------------------------------- | ------------------------------- |
| Bundle size         | ~57 KB gzip (Quill 2.x)   | ~50 KB+ gzip (model+state+view core) | ~74 KB gzip (0.54); plugins extra  | ~50 KB+ gzip (with `slate-react`) |
| Complex structures  | Limited                   | Full (schema-enforced)               | Full (custom nodes)                | Full (schemaless, normalized)   |
| IME handling        | Native                    | Native                               | Native input, custom reconcile     | Native input, React reconcile   |
| Accessibility       | Native                    | Native + ARIA augmentation           | Native base + ARIA augmentation    | Native base + ARIA augmentation |
| Collaboration       | OT-friendly (Delta)       | OT (`prosemirror-collab`) or Yjs     | Yjs via `@lexical/yjs`             | Yjs via `slate-yjs`             |
| Extensibility       | Plugins                   | Schema + plugins                     | Nodes + commands + plugins         | Plugins as editor decorators    |

> [!NOTE]
> Bundle sizes are indicative of the **core** package only. Real editors layer toolbars, history, code blocks, lists, links, tables, and serializers on top, so measure your own build rather than comparing cores.

## Document models, in depth

### ProseMirror — flat marks over a node tree

ProseMirror's document is a tree of block-level nodes, but inline content inside each block is a **flat sequence of text spans with a set of `Mark` annotations**, not a nested DOM-style tree[^pm-marks]. Bold + italic text is one text run with `marks: [bold, italic]`, not `<strong><em>…</em></strong>`. This is the design choice that makes everything else easier:

[^pm-marks]: [ProseMirror Guide — Documents](https://prosemirror.net/docs/guide/#doc) and the [Rationale for marks](https://discuss.prosemirror.net/t/rationale-for-marks/379) thread by Marijn Haverbeke.

- Toggling a format never restructures the tree.
- Overlapping ranges (partial bold, partial italic) are trivially representable.
- Document positions are simple integer offsets into the document's flat token sequence — not tree paths — which makes position mapping cheap.
- Marks are merged when applied twice; they do not nest in the model even though `toDOM` may render them as nested elements.

Position mapping is the foundation of `prosemirror-collab`:

```ts title="prosemirror-position-mapping.ts"
import { Mapping, StepMap } from "prosemirror-transform"

// StepMap ranges come in triples: [oldStart, oldSize, newSize].
// "At position 3, replace 0 chars with 5 chars."
const map = new StepMap([3, 0, 5])
const newPos = map.map(10) // 15
```

### Slate — schemaless, normalized

Slate inverts ProseMirror's stance: there is no schema. The document is a recursive tree of `Element` and `Text` nodes, and you enforce structure through **normalization** — a function that runs after every change and either fixes one invariant or no-ops[^slate-norm].

[^slate-norm]: [Slate — Normalizing](https://docs.slatejs.org/concepts/11-normalizing).

```ts title="slate-normalizer.ts"
import { Editor, Transforms, Element, Node } from "slate"

const withParagraphsNormalized = (editor: Editor): Editor => {
  const { normalizeNode } = editor

  editor.normalizeNode = ([node, path]) => {
    if (Element.isElement(node) && node.type === "paragraph") {
      for (const [child, childPath] of Node.children(editor, path)) {
        if (Element.isElement(child) && !editor.isInline(child)) {
          Transforms.unwrapNodes(editor, { at: childPath })
          return // one fix per pass
        }
      }
    }
    normalizeNode([node, path])
  }

  return editor
}
```

The "return after one fix" idiom matters: Slate re-runs `normalizeNode` after each change until the document stabilizes. Returning early keeps each fix atomic and avoids infinite loops. For multi-step edits where intermediate states would fail normalization, wrap with `Editor.withoutNormalizing(editor, () => …)` and pay one normalization at the end.

### Quill Delta — linear, OT-native

[Delta](https://quilljs.com/docs/delta/) represents a document as the result of `insert` / `retain` / `delete` operations applied to an empty document. The same data structure represents both documents and edits, which is why Delta is a natural fit for OT.

```ts title="quill-delta-operations.ts"
const doc = {
  ops: [
    { insert: "Hello " },
    { insert: "World", attributes: { bold: true } },
    { insert: "\n" },
  ],
}

const edit = {
  ops: [
    { retain: 6 },
    { insert: "Beautiful " },
  ],
}

// Composed: "Hello Beautiful World\n"
```

Concurrent edits are reconciled with [`transform`](https://github.com/slab/delta#transform). Its boolean `priority` argument breaks ties, and the two sides must pass opposite values:

```ts title="quill-delta-transform.ts"
import Delta from "quill-delta"

const base = new Delta().insert("AC\n")
const a = new Delta().retain(1).insert("X")
const b = new Delta().retain(1).insert("Y")

// a.transform(b, true): rewrite b to apply after a, with a winning the tie
base.compose(a).compose(a.transform(b, true)) // "AXYC\n"
base.compose(b).compose(b.transform(a, false)) // "AXYC\n"
```

Pass the same priority on both sides and the replicas end up with `XY` on one and `YX` on the other.

### Lexical — nodes plus commands

Lexical splits the model surface into three concerns[^lexical-cmds]:

[^lexical-cmds]: [Lexical — Commands](https://lexical.dev/docs/concepts/commands) and [Lexical — Nodes](https://lexical.dev/docs/concepts/nodes).

1. **Nodes.** `RootNode`, `ParagraphNode`, `TextNode`, plus app-defined ones extending `ElementNode`, `TextNode`, or `DecoratorNode`.
2. **Commands.** Typed objects made with `createCommand()` and dispatched via `editor.dispatchCommand(COMMAND, payload)`; built-ins include `FORMAT_TEXT_COMMAND`, `INSERT_PARAGRAPH_COMMAND`, and the cursor / selection commands.
3. **Listeners.** Registered via `editor.registerCommand(COMMAND, listener, priority)`. Returning `true` stops propagation; priorities (`COMMAND_PRIORITY_EDITOR` through `COMMAND_PRIORITY_CRITICAL`) let plugins layer behavior cleanly.

`DecoratorNode` is the escape hatch for embedding arbitrary UI (mentions, polls, image attachments, code blocks rendered with Shiki) — you return a host element from `createDOM()`, and the React bindings render whatever your `decorate()` returns into it via `React.createPortal`.

```tsx title="lexical-mention-node.tsx" collapse={1-7}
import {
  DecoratorNode,
  NodeKey,
  SerializedLexicalNode,
  Spread,
} from "lexical"

type SerializedMentionNode = Spread<
  { userId: string; displayName: string },
  SerializedLexicalNode
>

export class MentionNode extends DecoratorNode<JSX.Element> {
  __userId: string
  __displayName: string

  static getType(): string {
    return "mention"
  }

  static clone(node: MentionNode): MentionNode {
    return new MentionNode(node.__userId, node.__displayName, node.__key)
  }

  constructor(userId: string, displayName: string, key?: NodeKey) {
    super(key)
    this.__userId = userId
    this.__displayName = displayName
  }

  createDOM(): HTMLElement {
    const span = document.createElement("span")
    span.className = "mention"
    return span
  }

  updateDOM(): false {
    return false
  }

  decorate(): JSX.Element {
    return <MentionComponent userId={this.__userId} name={this.__displayName} />
  }

  static importJSON(serialized: SerializedMentionNode): MentionNode {
    return new MentionNode(serialized.userId, serialized.displayName)
  }

  exportJSON(): SerializedMentionNode {
    return {
      type: "mention",
      version: 1,
      userId: this.__userId,
      displayName: this.__displayName,
    }
  }
}
```

## Input handling

A keystroke is the start of a longer pipeline. The browser fires `beforeinput`; the editor maps it to a command, the command produces a transaction, the transaction lands on a new immutable state, and the reconciler diffs that state into the DOM. The collaboration plugin and the history plugin both observe the same transaction stream.

```mermaid
%% Diagram: Transaction pipeline — beforeinput keystroke to reconciled DOM
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    KS["Keystroke / paste / IME"]
    BI["beforeinput\n(inputType, data)"]
    CMD["Command dispatch\n(e.g. FORMAT_TEXT, INSERT_PARAGRAPH)"]
    TR["Transaction\n(steps + selection + meta)"]
    SCH["Schema validation\n/ normalization"]
    APP["state.apply(tr)\n→ new immutable EditorState"]
    HIST["History plugin\n(coalesce undo batch)"]
    REC["Reconciler\n(diff prev vs next)"]
    DOM["DOM mutation\n+ selection sync"]
    COL["Collab plugin\nrebase + ship steps"]

    KS --> BI --> CMD --> TR --> SCH --> APP
    APP --> HIST
    APP --> REC --> DOM
    APP --> COL
```

*Every keystroke flows through the same pipeline: beforeinput → command → transaction → schema-validated state.apply → reconciler. History and collab are plugins that ride on the transaction stream, not separate code p...*
### Input Events Level 2 and `beforeinput`

The W3C [Input Events Level 2](https://www.w3.org/TR/input-events-2/) Working Draft defines `beforeinput`, fired before the browser modifies the DOM and (for almost every `inputType`) cancelable. This is the single best interception point for a custom editor.

```ts title="beforeinput-handling.ts"
element.addEventListener("beforeinput", (e: InputEvent) => {
  switch (e.inputType) {
    case "insertText":
      e.preventDefault()
      insertText(e.data!)
      break

    case "insertParagraph":
      e.preventDefault()
      insertParagraph()
      break

    case "deleteContentBackward":
      e.preventDefault()
      deleteBackward()
      break

    case "insertFromPaste": {
      e.preventDefault()
      const html = e.dataTransfer?.getData("text/html")
      const text = e.dataTransfer?.getData("text/plain")
      handlePaste(html ?? text ?? "")
      break
    }

    case "insertCompositionText":
      // Spec: not cancelable during IME composition. Sync at compositionend.
      break
  }
})
```

The most useful `inputType` values (the [spec has the full list](https://www.w3.org/TR/input-events-2/#interface-InputEvent-Attributes)):

| `inputType`               | Trigger      | Cancelable                  |
| ------------------------- | ------------ | --------------------------- |
| `insertText`              | Typing       | Yes                         |
| `insertParagraph`         | Enter        | Yes                         |
| `insertLineBreak`         | Shift+Enter  | Yes                         |
| `deleteContentBackward`   | Backspace    | Yes                         |
| `deleteContentForward`    | Delete       | Yes                         |
| `insertFromPaste`         | Paste        | Yes                         |
| `insertCompositionText`   | IME          | **No** (during composition) |
| `historyUndo`             | Ctrl/Cmd+Z   | Yes                         |
| `historyRedo`             | Ctrl/Cmd+Y   | Yes                         |

### IME composition — the rule that breaks naive editors

Input Method Editors compose characters across many keystrokes. Pinyin-to-hanzi, Japanese kana-to-kanji, Korean hangul jamo composition, and many Indic scripts all flow through this state machine. The single rule the spec is unambiguous about: **`beforeinput` events with `inputType="insertCompositionText"` are not cancelable**[^input-events-2]. Calling `preventDefault` on them has no effect, and mutating the DOM around an active composition to compensate breaks the IME UI.

[^input-events-2]: [W3C Input Events Level 2 — `inputType` attribute](https://www.w3.org/TR/input-events-2/#interface-InputEvent-Attributes). The cancelability table explicitly lists composition events as non-cancelable.

```mermaid
%% Diagram: IME composition sequence
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    actor User as User (CJK keyboard)
    participant IME as OS IME
    participant DOM as contentEditable
    participant Editor as Editor state

    User->>IME: keystroke
    IME->>DOM: compositionstart
    DOM->>Editor: mark isComposing = true
    loop one or more updates
        IME->>DOM: beforeinput insertCompositionText
        Note right of DOM: NOT cancelable
        IME->>DOM: compositionupdate (provisional text)
        DOM->>Editor: show preview only
        DOM->>DOM: native DOM update
        DOM->>Editor: input event fires
    end
    User->>IME: confirm candidate
    IME->>DOM: compositionend (final text)
    DOM->>Editor: commit text + clear isComposing
```

*The IME composition sequence: track isComposing between compositionstart and compositionend; never preventDefault the insertCompositionText beforeinput events; commit text on compositionend.*
```ts title="ime-handling.ts"
let isComposing = false

element.addEventListener("compositionstart", () => {
  isComposing = true
  // Snapshot selection so we can restore on cancel
})

element.addEventListener("compositionupdate", (e: CompositionEvent) => {
  showCompositionPreview(e.data) // provisional only
})

element.addEventListener("compositionend", (e: CompositionEvent) => {
  isComposing = false
  commitText(e.data) // final committed text
  clearCompositionPreview()
})

element.addEventListener("beforeinput", (e: InputEvent) => {
  if (e.inputType === "insertCompositionText") {
    return // let the browser drive composition
  }
  // handle other input types as above
})
```

The pattern: **let the browser own the composition lifecycle, sync your model only at `compositionend`**, and treat your model as out-of-sync with the DOM between `compositionstart` and `compositionend`.

Keyboard shortcuts need the same guard. The <kbd>Enter</kbd> that confirms a candidate must not send a chat message, so ignore `keydown` while composing. Check `keyCode === 229` too: `compositionend` can fire before the closing `keydown`, [leaving `isComposing` false](https://developer.mozilla.org/en-US/docs/Web/API/Element/keydown_event):

```ts title="ime-safe-submit.ts"
element.addEventListener("keydown", (e) => {
  if (e.isComposing || e.keyCode === 229) return
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault()
    send()
  }
})
```

### Selection and Range

The Selection API is your bidirectional bridge between DOM coordinates (containers + offsets) and model positions.

```ts title="selection-management.ts"
const selection = window.getSelection()
if (!selection || selection.rangeCount === 0) return
const range = selection.getRangeAt(0)

const { startContainer, startOffset, endContainer, endOffset } = range
const isCollapsed = range.collapsed

const rect = range.getBoundingClientRect()
positionToolbar(rect.left, rect.top - 40)

const newRange = document.createRange()
newRange.setStart(textNode, 5)
newRange.setEnd(textNode, 10)
selection.removeAllRanges()
selection.addRange(newRange)
```

Selections that span block boundaries make `range.commonAncestorContainer` resolve to the nearest shared parent — usually the editor root. To enumerate selected nodes you walk the tree between `startContainer` and `endContainer`, which is one of the more bug-prone parts of any editor.

### Paste sanitization

Paste is the editor's largest XSS surface. The clipboard payload arrives as `DataTransfer` on `beforeinput` with `inputType: "insertFromPaste"` (or as a `paste` event when `beforeinput` is preempted), and `text/html` from a hostile site is unrestricted HTML — `<script>`, `<iframe>`, `<img onerror=…>`, `javascript:` URLs, all of it. Inserting that into the editor DOM via `innerHTML` would be a stored XSS the moment another viewer loads the document.

```mermaid
%% Diagram: Paste sanitizer pipeline — clipboard payload to schema-validated insert
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIP["beforeinput insertFromPaste\nDataTransfer { text/html, text/plain, files }"]
    PICK{"Pick best payload"}
    HTML["text/html (rich source)"]
    TEXT["text/plain (fallback)"]
    FILE["files (image upload path)"]

    CLIP --> PICK
    PICK -->|"prefer"| HTML
    PICK -->|"fallback"| TEXT
    PICK -->|"images"| FILE

    PARSE["DOMParser.parseFromString\n(detached document)"]
    STRIP["Strip Office / Google Docs cruft\n(mso-* classes, conditional comments,\nspans-around-everything)"]
    PURIFY["DOMPurify.sanitize\n(drop <script>, javascript: URLs,\nevent handlers, srcdoc)"]
    SCHEMA["Editor schema parser\n(ProseMirror DOMParser /\nLexical $generateNodesFromDOM)"]
    NORM["Normalize / coerce\nto valid node tree"]
    TR["Transaction insert\nat current selection"]

    HTML --> PARSE --> STRIP --> PURIFY --> SCHEMA --> NORM --> TR
    TEXT --> NORM
    FILE --> TR
```

*The minimum-viable paste pipeline: parse in a detached DOMParser, strip vendor cruft, run through DOMPurify, then funnel through the editor's own schema parser before the transaction lands.*
The minimum-viable pipeline:

1. **Read the best payload** from `DataTransfer`. Prefer `text/html` for rich sources, fall back to `text/plain`, special-case `files` for image upload.
2. **Parse in a detached document.** `new DOMParser().parseFromString(html, "text/html")` — this never executes scripts, never loads images, and never runs CSS the way `innerHTML` would.
3. **Strip vendor cruft.** Microsoft Word and Google Docs wrap pasted text in large amounts of `mso-*` styling, conditional comments, and nested spans. Drop them before the schema sees them.
4. **Run [DOMPurify](https://github.com/cure53/DOMPurify)**[^dompurify] (or the built-in [HTML Sanitizer API](https://developer.mozilla.org/en-US/docs/Web/API/HTML_Sanitizer_API), `Element.setHTML()`, available in Chrome 146+ and Firefox 148+, not Safari) to strip `<script>`, `<iframe>`, `on*` event handlers, `javascript:` / `data:` URLs in attributes that take URLs, and SVG event handlers. Use a default-deny allowlist; do not try to blocklist tags.
5. **Pass through the editor schema parser.** ProseMirror exposes `transformPastedHTML`, `clipboardParser`, and `transformPasted` to inject sanitization at three points in its pipeline; Lexical exposes `$generateNodesFromDOM`. The schema parser drops any node that does not match the allowed node spec, which is your second line of defense.
6. **Apply as a transaction**, not a direct DOM insert. The transaction goes through the same reconciler, undo, and collab paths as a keystroke.

[^dompurify]: [Cure53 — DOMPurify](https://github.com/cure53/DOMPurify) and [DOMPurify — Security Goals & Threat Model](https://github.com/cure53/DOMPurify/wiki/Security-Goals-&-Threat-Model).

> [!CAUTION]
> A restrictive `Content-Security-Policy` (e.g., `style-src 'self'`) on the parent document is inherited by `DOMParser` in Chromium, so inline styles from Google Docs and Word paste are silently dropped — Lexical issue [#4051](https://github.com/meta/lexical/issues/4051) documents the resulting formatting loss (closed without a library-side fix). If your editor depends on round-tripping inline styles from Office paste, allow `'unsafe-inline'` for `style-src` only on the editor route, or strip-and-rebuild styles inside the sanitizer.

> [!IMPORTANT]
> Client-side sanitization is a defense in depth, not a substitute for server-side validation. Re-sanitize on the server before persisting and again before rendering to other viewers. The `text/html` paste payload is attacker-controlled the moment a hostile page is the source.

## Collaboration architectures

The choice between Operational Transform and CRDT is rarely about which is "better" in the abstract; it is about whether you can guarantee a central authority for ordering. The trade is exactly that: server authority versus offline correctness.

```mermaid
%% Diagram: OT vs CRDT — concurrent insert at the same position
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start["Initial: 'AC'\nUsers A and B both online"]
    Start --> OT
    Start --> CRDT

    subgraph OT["Operational Transform — central server orders ops"]
        OT_A["A: insert 'X' at index 1"]
        OT_B["B: insert 'Y' at index 1"]
        OT_S["Server picks A first then transform B"]
        OT_R["Result: 'AXYC'\nDeterministic via tie-break rule"]
        OT_A --> OT_S
        OT_B --> OT_S
        OT_S --> OT_R
    end

    subgraph CRDT["CRDT — every op carries a unique ID"]
        CRDT_A["A: insert (idA, 'X') after id_of_A"]
        CRDT_B["B: insert (idB, 'Y') after id_of_A"]
        CRDT_M["Merge by sorting on (idA, idB) tie-break"]
        CRDT_R["Result: 'AXYC' or 'AYXC'\nDeterministic by ID order"]
        CRDT_A --> CRDT_M
        CRDT_B --> CRDT_M
        CRDT_M --> CRDT_R
    end
```

*Two users insert at the same position. OT depends on the server picking an order then transforming the second op; CRDT uses unique IDs and a deterministic tie-break, so peer-to-peer merge converges with no server.*
### Operational Transform

OT lets two clients apply local operations optimistically; the server orders the operations and broadcasts a transform that mutates each operation as if it had been applied after the others. A central server is the source of truth for ordering.

```ts title="ot-transform.ts"
type Op =
  | { type: "insert"; pos: number; text: string; clientId: string }
  | { type: "delete"; pos: number; len: number; clientId: string }

// Rewrite op1 so it can be applied after op2 (both made against the same document)
function transform(op1: Op, op2: Op): Op {
  if (op1.type === "insert" && op2.type === "insert") {
    // Same position needs a tie-break that every replica computes identically
    const op1First = op1.pos < op2.pos || (op1.pos === op2.pos && op1.clientId < op2.clientId)
    return op1First ? op1 : { ...op1, pos: op1.pos + op2.text.length }
  }

  if (op1.type === "insert" && op2.type === "delete") {
    if (op1.pos <= op2.pos) return op1
    if (op1.pos >= op2.pos + op2.len) return { ...op1, pos: op1.pos - op2.len }
    return { ...op1, pos: op2.pos }
  }

  // delete/insert and delete/delete: a delete can split in two or shrink to nothing,
  // which is where most real implementations get their bugs
  throw new Error("not shown")
}
```

ProseMirror sidesteps the combinatorial explosion of "transform every op type against every op type" by transforming **positions through `StepMap`s** rather than transforming ops against ops directly:

```ts title="prosemirror-collab.ts"
import { sendableSteps, receiveTransaction } from "prosemirror-collab"

// Apply remote steps (server is authority on ordering)
const tr = receiveTransaction(state, remoteSteps, remoteClientIDs)
const newState = state.apply(tr)

// Send local steps (the server rejects stale versions; the client receives the
// newer steps, rebases its own, and resends)
const sendable = sendableSteps(state)
if (sendable) {
  socket.send({
    version: sendable.version,
    steps: sendable.steps.map((s) => s.toJSON()),
    clientID: sendable.clientID,
  })
}
```

**Operational profile.**

- ✅ Battle-tested at Google Docs scale.
- ✅ Server is the single source of truth — easy to reason about consistency, undo, history, and access control.
- ❌ The server is a hard dependency and a coordination bottleneck.
- ❌ Long offline sessions need careful rebase logic; in some OT models, very stale clients have to be force-reset.

### CRDTs (Yjs / YATA)

CRDTs embed enough metadata in the data structure that concurrent operations always converge without a coordinator. Yjs implements an optimized variant of YATA (Yet Another Transformation Approach), assigning each item a unique `(clientID, clock)` ID and using tombstones for deletions[^yjs-internals].

[^yjs-internals]: [Yjs Docs — Internals](https://docs.yjs.dev/api/internals).

```ts title="yjs-prosemirror.ts" collapse={1-3}
import * as Y from "yjs"
import { WebsocketProvider } from "y-websocket"
import { ySyncPlugin, yCursorPlugin, yUndoPlugin } from "y-prosemirror"

const ydoc = new Y.Doc()
const provider = new WebsocketProvider("wss://collab.example.com", "doc-room", ydoc)
const yXmlFragment = ydoc.getXmlFragment("prosemirror")

const plugins = [
  ySyncPlugin(yXmlFragment),
  yCursorPlugin(provider.awareness),
  yUndoPlugin(),
]
```

Conceptually, inserting `'X'` after the item with id `id3`:

```
"Hello" → [(id1,'H'), (id2,'e'), (id3,'l'), (id4,'l'), (id5,'o')]

A: insert (idA, 'X', after: id3)
B: delete id4 (mark as tombstone)

Merge: append (idA, 'X') after id3, hide id4 → "HelXo"
```

**Operational profile.**

- ✅ No coordinator — peers can sync directly or through a relay; offline-first comes for free.
- ✅ Simpler mental model than OT for arbitrary structures (maps, arrays, text, XML).
- ❌ Per-character metadata costs: CRDT state can be several times the size of the visible text, depending on editing history and encoding.
- ❌ Tombstones accumulate. Yjs amortizes this with garbage collection of fully-deleted runs and binary encoding, but it is still an operational concern.
- ❌ Some "concurrent insert at same position" outcomes are determined by ID order, not user intent — usually fine for prose, occasionally surprising for tabular data.

### How production systems do it

The OT versus CRDT framing is much cleaner than what production systems ship. Many large editors are hybrids.

| Product     | Architecture                                                                                   | Source                                                                                                                                                                        |
| ----------- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Google Docs | Server-authoritative OT with optimistic local apply                                             | [What's different about the new Google Docs: Conflict resolution](https://drive.googleblog.com/2010/09/whats-different-about-new-google-docs_22.html) (2010)                   |
| Figma       | Centralised and CRDT-inspired: the server orders events, last-writer-wins per property          | [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/) (Evan Wallace, 2019)                                            |
| Notion      | Block tree; client-side transaction queue; server pushes version updates over WebSocket         | [The data model behind Notion](https://www.notion.com/blog/data-model-behind-notion) (2021)                                                                                    |
| Linear      | Own sync engine, not Yjs; server-ordered, last-writer-wins by default, CRDTs for long text only | [Scaling the Linear Sync Engine](https://linear.app/now/scaling-the-linear-sync-engine) and a [community reverse-engineering write-up](https://www.fujimon.com/blog/linear-sync-engine) |

**Google Docs.** The editing user sees changes instantly while the server transforms and broadcasts the canonical operation order. OT was the mature option when Docs was rebuilt around it in 2010, and it avoids per-character CRDT metadata. The second point is an inference, not a rationale Google has published.

**Figma.** The team evaluated OT, judged it overkill for design objects, and built a central server that borrows ideas from CRDT research without implementing any one CRDT[^figma]. In the 2019 design a text value is just another property, so concurrent edits to the same text resolve last-writer-wins instead of merging. That is acceptable for a design tool and would not be for a text editor.

[^figma]: [How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/). The popular "Figma moved from OT to CRDTs" story is wrong: it adopted neither as-is.

**Notion.** Every piece of content is a **block** (paragraph, image, page, database, embed) keyed by a UUIDv4 and arranged in a tree via `parent` and `content` pointers[^notion]. As described in 2021, edits become operations against a local `RecordCache`, queue in a persisted `TransactionQueue`, and flush to `/saveTransactions`. The server commits them and notifies a `MessageStore`, which pushes version updates over WebSocket; clients then fetch changed records with `syncRecordValues`. The `parent` chain also gives permission inheritance.

[^notion]: [The data model behind Notion's flexibility](https://www.notion.com/blog/data-model-behind-notion).

**Linear.** The client keeps a normalised object graph in memory (MobX), persists it to IndexedDB, and applies server changes tagged with monotonic IDs. Conflicts default to last-writer-wins, with CRDTs reported only for collaborative text such as issue descriptions[^linear].

[^linear]: [Scaling the Linear Sync Engine](https://linear.app/now/scaling-the-linear-sync-engine) and the [community write-up](https://www.fujimon.com/blog/linear-sync-engine).

## Performance for large documents

### Virtualization and chunking

Virtualising an editor is much harder than virtualising a list. Selections span blocks, so unmounting one can destroy the selection or an active IME composition, and browser find no longer sees the whole document. Code editors do it anyway: [CodeMirror 6](https://codemirror.net/docs/guide/) renders only the viewport plus a margin and keeps estimated heights for everything else, which works because it owns selection drawing and position lookup.

For rich text, try cheaper options first: CSS [`content-visibility: auto`](https://web.dev/articles/content-visibility) on top-level blocks skips layout and paint for off-screen content while keeping it in the DOM.

```css title="editor-blocks.css"
.editor > * {
  content-visibility: auto;
  contain-intrinsic-size: auto 2em; /* placeholder, then the last rendered height */
}
```

Slate attacks the React side of the cost with an experimental chunking API in `slate-react`: assign `editor.getChunkSize` and pass `renderChunk` to `<Editable />`[^slate-perf]. Chunking only works when a node's children are all blocks (not inline runs), so it is best applied at the editor root.

[^slate-perf]: [Slate — Improving Performance](https://docs.slatejs.org/walkthroughs/09-performance).

```ts title="slate-chunking.ts" collapse={1-3}
import { Editor, Node } from "slate"

const withChunking = (editor: Editor): Editor => {
  editor.getChunkSize = (node: Node) => (Editor.isEditor(node) ? 1000 : null)
  return editor
}

// In your component:
// <Editable renderChunk={renderChunk} ... />
```

### Memory budget

For very large documents the dominant techniques and their trade-offs:

| Technique           | Use case                          | Trade-off                                  |
| ------------------- | --------------------------------- | ------------------------------------------ |
| Piece tables        | Text-heavy documents              | Complex range queries; tricky to serialize |
| Lazy node loading   | Outline / tree views              | Latency on expand                          |
| `WeakMap` caches    | Computed values per node          | GC unpredictability                        |
| LRU eviction        | Undo history, decoration cache    | Lost undo steps                            |
| CRDT GC + binary    | Long-lived collaborative docs     | Periodic pause for compaction              |

## Accessibility floor

### ARIA contracts

A `contentEditable` element gives you implicit text-input semantics, but assistive tech still benefits from explicit role and labeling. For a multiline editor:

```html title="aria-editor.html"
<div
  role="textbox"
  aria-multiline="true"
  aria-label="Document editor"
  contenteditable="true"
></div>
```

Lexical and Slate still render into `contentEditable`, so they keep the browser's text semantics. A fully synthetic surface such as canvas rendering, which [Google Docs moved to in 2021](https://workspaceupdates.googleblog.com/2021/05/Google-Docs-Canvas-Based-Rendering-Update.html), does not: you have to build a parallel accessible representation and **reimplement the keyboard behaviour the browser gave you for free**, including cursor movement and selection extension. The [ARIA Authoring Practices Guide](https://www.w3.org/WAI/ARIA/apg/) is the authoritative reference for the role/state combinations.

### Keyboard contract

Minimum keyboard support:

| Key                     | Action                                  |
| ----------------------- | --------------------------------------- |
| Arrow keys              | Move cursor                             |
| Shift + Arrow           | Extend selection                        |
| Ctrl/Cmd + A            | Select all                              |
| Ctrl/Cmd + Z / Y / Shift+Z | Undo / redo                          |
| Ctrl/Cmd + B / I / U    | Bold / italic / underline               |
| Tab                     | Indent (in lists) or focus next element |
| Escape                  | Exit nested block / dismiss popover     |

### Screen reader matrix

Test against the actual combinations users run, not just one screen reader on one OS.

| Screen reader | Browser         | Platform   |
| ------------- | --------------- | ---------- |
| NVDA          | Firefox, Chrome | Windows    |
| JAWS          | Chrome, Edge    | Windows    |
| VoiceOver     | Safari          | macOS, iOS |
| TalkBack      | Chrome          | Android    |

Custom-rendered editors are particularly fragile here: any change to the DOM the screen reader is reading from can be reported as a stream of insert / delete events instead of a coherent edit. Test before you ship.

## Common footguns

### Fighting `contentEditable`

**Symptom.** Pressing <kbd>Enter</kbd> in a heading spawns a `<div>` instead of a `<p>`. Backspace at the start of a list item deletes random structure. **Fix.** Stop trying to enforce structure inside the browser's editing handler. Use ProseMirror or Tiptap to control the structure, or Lexical to replace the editing handler entirely.

### Single-keystroke undo granularity

**Symptom.** Each character is its own undo step; a one-line edit takes 40 undos to revert.

```ts title="undo-debounce.ts"
let undoTimeout: number | null = null

function onInput() {
  if (undoTimeout) clearTimeout(undoTimeout)
  applyChangeWithoutUndoEntry()
  undoTimeout = window.setTimeout(() => {
    createUndoEntry()
    undoTimeout = null
  }, 500)
}
```

ProseMirror's history plugin and Lexical's history plugin both batch by time and op type out of the box; if you are rolling your own, debounce by ~500 ms and break the batch on word boundaries, formatting changes, and selection-only events.

### Memory growth under long collab sessions

**Symptom.** Memory creeps up over an 8-hour editing session. **Fix.** Garbage-collect CRDT tombstones periodically, cap undo history depth, and disconnect inactive presence cursors. Yjs documents the GC controls explicitly; OT-based systems must implement equivalent cleanup themselves.

### Selection lost across async work

**Symptom.** After a paste or async lookup, content lands in the wrong place. **Fix.** A saved selection is only a pair of positions, and they go stale if the user or a collaborator edits while you wait. Hold a reference that the editor maps through later operations:

```ts title="selection-restoration.ts"
async function handlePaste(html: string) {
  if (!editor.selection) return
  const ref = Editor.rangeRef(editor, editor.selection) // follows subsequent edits
  const fragment = await processHtml(html)
  const range = ref.unref()
  if (range) {
    Transforms.insertFragment(editor, fragment, { at: range })
  }
}
```

ProseMirror gets the same effect by mapping the saved positions through the mappings of later transactions.

## Practical takeaways

1. **For comment composers and chat input** — Quill. Accept the browser inconsistencies; lean on Delta and OT.
2. **For CMS / documentation editors with strong editorial structure** — ProseMirror (or Tiptap on top of it). The schema pays for itself the first time it rejects an invalid document.
3. **For pixel-perfect rendering, custom embeds, and a modular core** — Lexical. Budget for IME and accessibility work.
4. **For schemaless, plugin-first authoring on top of React** — Slate. Use normalization aggressively and `Editor.withoutNormalizing` for batched edits.
5. **For offline-first or peer-to-peer** — layer Yjs on whichever editor framework gives you the right authoring shape (`y-prosemirror`, `slate-yjs`, `@lexical/yjs`).
6. **Do not roll your own.** Building an editor framework from scratch means signing up for a multi-year backlog of IME, accessibility and selection bugs. Start from one of the four above.

## Appendix

### Terminology

| Term                 | Definition                                                                                      |
| -------------------- | ----------------------------------------------------------------------------------------------- |
| `contentEditable`    | HTML attribute that makes any element host native browser text editing                          |
| IME                  | Input Method Editor — system component for composing characters in CJK and many other scripts   |
| OT                   | Operational Transform — algorithm for transforming concurrent operations to maintain consistency |
| CRDT                 | Conflict-free Replicated Data Type — data structure with metadata that enables coordinator-free merge |
| Transaction          | Atomic, reversible bundle of changes against editor state (ProseMirror / Lexical)               |
| Schema               | Definition of the valid node and mark types and their nesting (ProseMirror)                     |
| Mark                 | Inline annotation (bold, italic, link) applied to text without changing the structural tree     |
| Node                 | Structural element in the document tree (paragraph, heading, list item, …)                      |
| Step / StepMap       | ProseMirror's atomic change, and the map from positions before it to positions after it         |
| Tombstone            | Marker for a deleted item in a CRDT — preserves intent but accumulates memory                   |

### References

- [W3C Input Events Level 2](https://www.w3.org/TR/input-events-2/) — authoritative `beforeinput` reference, including the `inputType` enum and IME cancelability rules.
- [W3C EditContext API](https://www.w3.org/TR/edit-context/) and [Chrome for Developers — Introducing the EditContext API](https://developer.chrome.com/blog/introducing-editcontext-api) — the long-term replacement for `contentEditable`-only editing on Chromium.
- [W3C Editing — execCommand draft](https://w3c.github.io/editing/docs/execCommand/) — the explicit "do not use this; we will not advance this spec" notice.
- [MDN: `beforeinput` event](https://developer.mozilla.org/en-US/docs/Web/API/Element/beforeinput_event) and [MDN: `Document.execCommand()`](https://developer.mozilla.org/en-US/docs/Web/API/Document/execCommand).
- [Cure53 — DOMPurify](https://github.com/cure53/DOMPurify) and [MDN: HTML Sanitizer API](https://developer.mozilla.org/en-US/docs/Web/API/HTML_Sanitizer_API) — paste sanitization references.
- [ProseMirror Guide](https://prosemirror.net/docs/guide/) — the Documents and Collab sections in particular.
- [Marijn Haverbeke — Collaborative Editing in ProseMirror](https://marijnhaverbeke.nl/blog/collaborative-editing.html) — design rationale for the `Step`/`StepMap` rebasing model.
- [Lexical — Introduction](https://lexical.dev/docs/intro) and [Lexical — Commands](https://lexical.dev/docs/concepts/commands).
- [Slate — Normalizing](https://docs.slatejs.org/concepts/11-normalizing) and [Slate — Improving Performance](https://docs.slatejs.org/walkthroughs/09-performance).
- [Quill — Delta format](https://quilljs.com/docs/delta/).
- [Yjs — Internals](https://docs.yjs.dev/api/internals).
- [Notion — The data model behind Notion's flexibility](https://www.notion.com/blog/data-model-behind-notion).
- [Quill Delta — `transform`](https://github.com/slab/delta#transform).
- [CodeMirror system guide](https://codemirror.net/docs/guide/) — viewport rendering.
- [Figma — How Figma's multiplayer technology works](https://www.figma.com/blog/how-figmas-multiplayer-technology-works/).
- [Linear — Scaling the Linear Sync Engine](https://linear.app/now/scaling-the-linear-sync-engine).
- [NYT Open — Building a Text Editor for a Digital-First Newsroom](https://open.nytimes.com/building-a-text-editor-for-a-digital-first-newsroom-f1cb8367fc21).
- [web.dev — `content-visibility: the new CSS property that boosts your rendering performance`](https://web.dev/articles/content-visibility).
