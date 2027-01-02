---
title: Design a Drag and Drop System
description: "Browser APIs, architectural patterns, and accessibility requirements behind production drag-and-drop systems. Covers HTML5 DnD quirks, Pointer Events unification, keyboard alternatives, and how libraries like dnd-kit and react-dnd differ."
date: 2026-07-16
lastVerified: 2027-01-02
tags: [frontend, "system-design", architecture]
---
# Design a Drag and Drop System

Drag and drop looks like the simplest interaction there is: grab an element, move it, let go. Production versions have to cope with several input APIs, an HTML5 Drag and Drop API full of sharp edges, a keyboard path and a single-pointer path for accessibility, and feedback that keeps up with the pointer. This note covers the browser APIs, the design decisions that separate the library approaches, and what can be learned from Trello, Notion, Figma and VS Code.

```mermaid
%% Diagram: Drag and drop system architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Input["Input sources"]
        direction TB
        Mouse[Mouse]
        Touch[Touch]
        Pointer[Pointer]
        Keyboard[Keyboard]
    end

    subgraph DragSystem["Drag system"]
        direction TB
        Sensor[Sensor layer]
        DragState[Drag state manager]
        DropTargets[Drop target registry]
        Preview[Drag preview]
    end

    subgraph Visual["Visual feedback"]
        direction TB
        Ghost[Ghost element]
        DropIndicator[Drop indicators]
        Placeholder[Placeholder gap]
    end

    Input --> Sensor
    Sensor --> DragState
    DragState --> DropTargets
    DragState --> Preview
    DropTargets --> DropIndicator
    Preview --> Ghost
    DragState --> Placeholder
```

*Multiple input sources (mouse, touch, pointer, keyboard) feed a sensor layer that manages drag state, drop-target hit-testing, and visual feedback.*

## Mental model

A drag and drop system has to unify several input models and still offer a way to do the same thing without dragging.

- **Native HTML5 DnD was designed for the mouse.** The [WHATWG Drag and Drop API](https://html.spec.whatwg.org/multipage/dnd.html) gets you OS-level features (cross-window drag, file drops), but touch support is uneven[^touch-dnd], the `DataTransfer` object has a strict three-mode lifecycle[^datastore], and drag images behave differently across engines.
- **Pointer Events unify input devices.** [Pointer Events Level 3](https://www.w3.org/TR/pointerevents3/) gives one event stream for mouse, touch and pen. Libraries built on it (dnd-kit) skip HTML5 DnD entirely, and lose the OS-level features with it.
- **The camps split on the browser API, not the framework.** HTML5 DnD wrappers (react-dnd, Sortable.js, Pragmatic drag and drop, React Aria) inherit native cross-window drag and file drops, and native quirks. React Aria layers its own keyboard and screen reader path on top. Pointer Events implementations behave consistently on touch and ship keyboard sensors, but cannot accept files dragged from the OS without a separate native code path.
- **Accessibility means a single-pointer alternative, not just keyboard support.** [WCAG 2.5.7 Dragging Movements](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html) (Level AA) and [WCAG 2.1.1 Keyboard](https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html) are separate requirements, and you need both.

| Approach                      | Browser API foundation         | Touch          | OS-level features (cross-window, files) | Built-in keyboard a11y | Notes                                     |
| ----------------------------- | ------------------------------ | -------------- | --------------------------------------- | ---------------------- | ----------------------------------------- |
| Native HTML5 DnD wrapper      | HTML5 DnD                      | Uneven (see above) | Yes                                 | Manual (React Aria: built-in) | react-dnd, Sortable.js, Pragmatic, React Aria |
| Pointer Events implementation | Pointer Events                 | Built-in       | No                                      | Usually built-in       | dnd-kit, custom                           |
| Both                          | HTML5 DnD + Pointer/Touch glue | Yes            | Yes                                     | Manual                 | Sortable.js fallback mode, custom touch backends |

## Constraints

### Three input APIs

- **HTML5 Drag and Drop** (WHATWG HTML): `dragstart`, `drag`, `dragenter`, `dragover`, `dragleave`, `drop`, `dragend`. A `DataTransfer` object carries data from source to target.
- **Touch Events** (now legacy): `touchstart`, `touchmove`, `touchend`, `touchcancel`, with multi-touch through `TouchList` collections.
- **Pointer Events**: mouse-like events with a `pointer` prefix, where `pointerType` says whether the device is a `"mouse"`, `"touch"` or `"pen"`.

The awkward part: HTML5 Drag and Drop grew up on the desktop, and touch support arrived late and unevenly. iOS/iPadOS Safari 15+ and Chrome on Android support it; Firefox for Android and (per Can I use) Samsung Internet do not[^touch-dnd]. If your audience includes those browsers, you need a second code path or a polyfill such as [drag-drop-touch-js/dragdroptouch](https://github.com/drag-drop-touch-js/dragdroptouch).

### Touch

Touch differs from the mouse in ways that matter for dragging:

- **No hover.** The preview has to follow the finger; there is no hover state to hint that something is draggable.
- **Scroll conflicts.** A finger moving across the screen scrolls by default. Dragging has to block that without blocking intentional scrolls.
- **Gesture ambiguity.** Tap, scroll or drag? An activation delay or distance threshold separates them.
- **Extra fingers.** Decide what a second touch does mid-drag. Ignoring it is the usual answer.

### Accessibility requirements

[WCAG 2.5.7 Dragging Movements](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html) (Level AA, added in WCAG 2.2) is the normative bar:

> "All functionality that uses a dragging movement for operation can be achieved by a single pointer without dragging, unless dragging is essential or the functionality is determined by the user agent and not modified by the author."

**Why dragging is problematic**:

- Users with motor impairments may not be able to hold and move simultaneously.
- Head pointers, eye-gaze systems, and trackballs make sustained drags difficult or impossible.
- Screen reader users cannot perceive spatial relationships through visual feedback.

> [!IMPORTANT]
> Read 2.5.7 narrowly: it specifically requires a **single-pointer (click/tap)** alternative. Keyboard support is required by [WCAG 2.1.1 Keyboard](https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html), but a keyboard-only alternative does **not** satisfy 2.5.7 on its own[^wcag-257-test]. You need both.

**Acceptable single-pointer (2.5.7) alternatives**:

- Click-based "move": click item, then click destination slot.
- Move menu invoked by right-click or long-press, with a list of valid destinations.
- Up/down arrow buttons next to each item for list reordering.
- Numeric position field where users type the new position.

**Keyboard (2.1.1) alternative** — required in addition to the above:

- Tab to focus the item, Enter or Space to grab, Arrow keys to move, Enter or Space to drop, Escape to cancel.

### Scale factors

The right drag-drop approach depends on use case complexity:

| Factor      | Simple          | Complex                  |
| ----------- | --------------- | ------------------------ |
| Items       | < 20 sortable   | 1000+ virtualized        |
| Containers  | Single list     | Multiple connected lists |
| Drop zones  | Item positions  | Nested hierarchies       |
| Constraints | Any position    | Rules-based acceptance   |
| Feedback    | Basic indicator | Rich preview, animations |

## Browser APIs

### HTML5 Drag and Drop

The native API gives you OS-level integration: dragging files from the desktop, dragging between tabs and windows, and a browser-drawn preview.

#### Event sequence

For a successful drop, the [drag-and-drop processing model](https://html.spec.whatwg.org/multipage/dnd.html#drag-and-drop-processing-model) fires:

1. `dragstart` on the source, then `drag` on the source repeatedly.
2. `dragenter` on a target, then `dragover` on it repeatedly.
3. `drop` on the target, then `dragend` on the source.

```mermaid
%% Diagram: HTML5 drag-and-drop event flow
%% Type: sequenceDiagram
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    actor User
    participant Source as Source element
    participant Target as Drop target
    participant DT as DataTransfer

    User->>Source: mousedown + drag
    Source->>DT: dragstart (read/write)
    Note over DT: setData / setDragImage<br/>only chance to write
    Source-->>Source: drag (repeats)

    User->>Target: pointer enters
    Target->>DT: dragenter (protected)
    Note over Target: preventDefault to accept

    loop while over target
        Target->>DT: dragover (protected)
        Note over Target: preventDefault every time<br/>set dropEffect
    end

    alt user releases over target
        Target->>DT: drop (read-only)
        Note over DT: getData reads payload
        Source->>Source: dragend
    else user releases off-target or Esc
        Source->>Source: dragend
        Note over Source: dropEffect = none
    end
```

*HTML5 DnD events are a sequence over the source plus a loop over the target; only `dragstart` can write to DataTransfer and only `drop` can read its payload.*

#### `drop`, then `dragend`

The [WHATWG drag-and-drop processing model](https://html.spec.whatwg.org/multipage/dnd.html#drag-and-drop-processing-model) fires `drop` at the target and then `dragend` at the source[^drop-order]. Defensively, still treat them as a commit/cleanup *pair*: `dragend` also fires when there was no `drop` (Escape, release off-target). Write idempotent handlers, and never gate `drop`'s persistence on state mutated in `dragend`.

#### The drag data store

`DataTransfer` is governed by a three-mode lifecycle. The [WHATWG drag data store mode](https://html.spec.whatwg.org/multipage/dnd.html#concept-dnd-rw) is, in order:

| Mode             | Active during                           | What you can do                                                                              |
| ---------------- | --------------------------------------- | -------------------------------------------------------------------------------------------- |
| **read/write**   | `dragstart`                             | Add data with `setData()`, set drag image, configure `effectAllowed`                         |
| **protected**    | `drag`, `dragenter`, `dragover`, `dragleave`, `dragend` | Read `dataTransfer.types` (format names) but **not** payloads; calls to `setData`/`getData` are silently ignored |
| **read-only**    | `drop`                                  | Call `getData()` to read payloads; `setData()` is ignored                                    |

Practically, this means: set everything you need in `dragstart`, gate drop targets in `dragover` by inspecting `dataTransfer.types`, and read payloads in `drop`. The protected mode exists to stop a malicious page from spying on data the user is dragging in from another origin or another application[^datastore].

```mermaid
%% Diagram: DataTransfer mode lifecycle
%% Type: stateDiagram
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> ReadWrite: dragstart fires
    ReadWrite: read/write mode
    ReadWrite: setData() OK
    ReadWrite: setDragImage() OK
    ReadWrite: effectAllowed OK

    ReadWrite --> Protected: dragstart returns
    Protected: protected mode
    Protected: types readable
    Protected: payloads hidden
    Protected: setData / getData ignored

    Protected --> Protected: drag / dragenter / dragover / dragleave
    Protected --> ReadOnly: drop fires
    Protected --> [*]: dragend with no drop

    ReadOnly: read-only mode
    ReadOnly: getData() OK
    ReadOnly: setData() ignored

    ReadOnly --> [*]: drop returns
```

*WHATWG DataTransfer drag data store transitions through three modes; only dragstart can write, only drop can read payloads.*

#### Drag images

By default the browser snapshots the dragged element. `setDragImage()` swaps in your own, and engines differ in what they accept:

- Firefox accepts any DOM element.
- Chrome accepts an `<img>`, or another element only if it is attached to the DOM **and inside the viewport** ([Can I use notes](https://caniuse.com/dragndrop)).
- Safari cancels the drag if the preview element is completely off-screen, according to a comment in [Pragmatic drag and drop's preview helper](https://github.com/atlassian/pragmatic-drag-and-drop/blob/main/packages/core/src/public-utils/element/custom-native-drag-preview/set-custom-native-drag-preview.ts).

The old trick of parking the preview at `left: -9999px` is therefore a liability. Render it in the viewport, on top, and remove it on the next frame, after the browser has taken its snapshot:

```typescript collapse={1-6}
interface DragSourceOptions {
  element: HTMLElement
  data: Record<string, string>
  createPreview?: () => HTMLElement
}

function setupNativeDrag({ element, data, createPreview }: DragSourceOptions): void {
  element.draggable = true

  element.addEventListener("dragstart", (e) => {
    // dragstart is the only chance to write
    Object.entries(data).forEach(([type, value]) => {
      e.dataTransfer?.setData(type, value)
    })

    if (createPreview) {
      const preview = createPreview()
      Object.assign(preview.style, {
        position: "fixed",
        top: "0",
        left: "0",
        zIndex: "2147483647",
        pointerEvents: "none",
      })
      document.body.appendChild(preview)
      e.dataTransfer?.setDragImage(preview, 20, 20) // cursor offset inside the image
      requestAnimationFrame(() => preview.remove())
    }
  })
}
```

#### Wiring a source and a target

A target accepts a drop only if it calls `preventDefault()` on `dragenter` and `dragover`. `dragleave` also fires when the pointer moves between a target's own children, so check `relatedTarget` before removing the highlight.

```typescript collapse={1-5, 35-45}
// Complete native drag implementation
function createDragSource(element: HTMLElement, itemId: string): void {
  element.draggable = true

  element.addEventListener("dragstart", (e) => {
    e.dataTransfer!.effectAllowed = "move"
    e.dataTransfer!.setData("application/x-item-id", itemId)
    e.dataTransfer!.setData("text/plain", itemId) // Fallback for external drops

    element.classList.add("dragging")
  })

  element.addEventListener("dragend", () => {
    element.classList.remove("dragging")
  })
}

function createDropTarget(element: HTMLElement, onDrop: (itemId: string, position: "before" | "after") => void): void {
  element.addEventListener("dragenter", (e) => {
    e.preventDefault() // Required to allow drop
    element.classList.add("drop-target")
  })

  element.addEventListener("dragover", (e) => {
    e.preventDefault() // Required for every dragover
    e.dataTransfer!.dropEffect = "move"
  })

  element.addEventListener("dragleave", (e) => {
    if (!element.contains(e.relatedTarget as Node | null)) {
      element.classList.remove("drop-target")
    }
  })

  element.addEventListener("drop", (e) => {
    e.preventDefault()
    const itemId = e.dataTransfer!.getData("application/x-item-id")
    const rect = element.getBoundingClientRect()
    const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after"
    onDrop(itemId, position)
    element.classList.remove("drop-target")
  })
}
```

#### Effects

`effectAllowed` (set by the source) and `dropEffect` (set by the target) negotiate what the drop will do and which cursor the user sees. If the target's `dropEffect` is not permitted by `effectAllowed`, the drop is rejected and `drop` never fires.

| effectAllowed | dropEffect | Result           |
| ------------- | ---------- | ---------------- |
| `move`        | `move`     | Move icon cursor |
| `copy`        | `copy`     | Plus icon cursor |
| `link`        | `link`     | Link icon cursor |
| `all`         | any        | Target chooses   |
| `none`        | -          | No drop allowed  |

### Pointer Events

[Pointer Events Level 3](https://www.w3.org/TR/pointerevents3/) became a W3C Recommendation on 30 June 2026; [Level 4](https://www.w3.org/TR/pointerevents/) is a Working Draft. The spec defines a pointer as "a hardware-agnostic representation of input devices that can target a specific coordinate (or set of coordinates) on a screen". One API covers mouse, touch, and pen, with multi-pointer tracking via `pointerId`.

**Key properties beyond mouse events**:

| Property          | Type    | Description                              |
| ----------------- | ------- | ---------------------------------------- |
| `pointerId`       | number  | Unique ID for multi-pointer tracking     |
| `pointerType`     | string  | `"mouse"`, `"pen"`, `"touch"`, or empty  |
| `isPrimary`       | boolean | Is this the primary pointer of its type? |
| `pressure`        | number  | 0-1, normalized pressure                 |
| `width`, `height` | number  | Contact geometry in CSS pixels           |
| `tiltX`, `tiltY`  | number  | Pen angle, -90 to 90 degrees             |

**Pointer capture**: Redirect all pointer events to a specific element, even when pointer moves outside. Critical for drag operations.

```typescript collapse={1-5, 40-50}
// Pointer Events drag implementation
interface PointerDragState {
  pointerId: number
  startX: number
  startY: number
  currentX: number
  currentY: number
  element: HTMLElement
}

let dragState: PointerDragState | null = null

function setupPointerDrag(element: HTMLElement): void {
  element.addEventListener("pointerdown", (e) => {
    // Only handle primary pointer
    if (!e.isPrimary) return

    // Capture pointer to receive events even outside element
    element.setPointerCapture(e.pointerId)

    dragState = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      currentX: e.clientX,
      currentY: e.clientY,
      element,
    }

    element.classList.add("dragging")
  })

  element.addEventListener("pointermove", (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return

    dragState.currentX = e.clientX
    dragState.currentY = e.clientY

    // Update visual position
    const deltaX = dragState.currentX - dragState.startX
    const deltaY = dragState.currentY - dragState.startY
    element.style.transform = `translate(${deltaX}px, ${deltaY}px)`
  })

  element.addEventListener("pointerup", (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return

    element.releasePointerCapture(e.pointerId)
    element.classList.remove("dragging")
    element.style.transform = ""

    // The dragged element is under the pointer too, so skip it and its children
    const dropTarget = document.elementsFromPoint(e.clientX, e.clientY).find((el) => !element.contains(el))
    // Handle drop logic...

    dragState = null
  })

  // Cancel on pointer lost (e.g., touch cancelled by palm rejection)
  element.addEventListener("pointercancel", (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return

    element.releasePointerCapture(e.pointerId)
    element.classList.remove("dragging")
    element.style.transform = ""
    dragState = null
  })
}
```

**`touch-action`** decides which touch gestures the browser handles and which reach your code. Set it in CSS before the gesture starts; changing it mid-gesture has no effect on that gesture.

```css
.draggable {
  /* Disable browser touch handling - we'll manage it */
  touch-action: none;
}

.scrollable-container {
  /* Allow vertical scroll, we handle horizontal drag */
  touch-action: pan-y;
}
```

### Touch Events (legacy)

[Touch Events Level 2](https://www.w3.org/community/reports/touchevents/CG-FINAL-touch-events-20240704/) was published as a Community Group Final Report in 2024. The group calls it a legacy API and says authors are "strongly encouraged to adopt Pointer Events instead". It still matters for multi-touch code that wants touch lists directly, and for browsers that predate Pointer Events.

**TouchList collections**:

- `touches`: All current touch points on screen
- `targetTouches`: Touch points on the event target element
- `changedTouches`: Touch points that changed in this event

```typescript collapse={1-3, 30-40}
// Touch-based drag with scroll prevention
function setupTouchDrag(element: HTMLElement): void {
  let startTouch: Touch | null = null

  element.addEventListener(
    "touchstart",
    (e) => {
      // Use first touch only
      if (e.touches.length !== 1) return
      startTouch = e.touches[0]

      element.classList.add("dragging")
    },
    { passive: false },
  )

  element.addEventListener(
    "touchmove",
    (e) => {
      if (!startTouch) return

      // Prevent scrolling during drag
      e.preventDefault()

      const touch = e.touches[0]
      const deltaX = touch.clientX - startTouch.clientX
      const deltaY = touch.clientY - startTouch.clientY

      element.style.transform = `translate(${deltaX}px, ${deltaY}px)`
    },
    { passive: false },
  ) // Must be non-passive to preventDefault

  element.addEventListener("touchend", (e) => {
    if (!startTouch) return

    const touch = e.changedTouches[0]
    element.classList.remove("dragging")
    element.style.transform = ""

    // Find the drop target underneath the dragged element
    const dropTarget = document.elementsFromPoint(touch.clientX, touch.clientY).find((el) => !element.contains(el))
    // Handle drop...

    startTouch = null
  })

  element.addEventListener("touchcancel", () => {
    element.classList.remove("dragging")
    element.style.transform = ""
    startTouch = null
  })
}
```

**Passive event listener caveat**: Browsers default `touchstart` and `touchmove` listeners to passive when they are attached to `window`, `document`, or `body` ([Chrome's intervention](https://developer.chrome.com/blog/scrolling-intervention)). Element-level listeners are not affected, but setting `{ passive: false }` explicitly documents that you intend to `preventDefault()` and keeps delegated handlers working. `touch-action` in CSS is usually the better tool for blocking scroll.

## Design paths

### Path 1: native HTML5 DnD with a touch fallback

Use HTML5 DnD where the browser supports it and add a touch or pointer path where it does not. Both paths share one registry of drop targets.

- **Best for:** cross-tab or cross-window dragging, file drops from the desktop, simple list reordering.
- **Gains:** native OS integration and a browser-managed preview.
- **Costs:** two code paths to test, `DataTransfer` quirks, and no touch dragging on some mobile browsers without help.
- **Example:** [Sortable.js](https://github.com/SortableJS/Sortable), which uses native DnD where it works and a fallback elsewhere. No framework dependency.

### Path 2: custom Pointer Events implementation

Bypass native DnD and build on Pointer Events:

1. Listen for `pointerdown` on draggable elements.
2. Capture the pointer so events keep arriving outside the element.
3. Move the preview on `pointermove`.
4. Hit-test drop targets (see [Drop-target hit testing](#drop-target-hit-testing)).
5. Commit on `pointerup`; abandon on `pointercancel` or Escape.

- **Best for:** identical behaviour across input types, nested lists and kanban boards, fine-grained control.
- **Gains:** one code path, full control over preview and feedback, no `DataTransfer` restrictions.
- **Costs:** no cross-window drag, file drops need a separate native path, and you own far more code.
- **Example:** [dnd-kit](https://dndkit.com/). Its [sensors](https://dndkit.com/extend/sensors/pointer-sensor) (`PointerSensor`, `MouseSensor`, `TouchSensor`, `KeyboardSensor`) abstract input types, and it ships keyboard navigation and screen reader announcements. The names and code in this note are the `@dnd-kit/core` API, which the project now documents as "Legacy"; the newer `@dnd-kit/react` and `@dnd-kit/dom` packages are still at 0.x.

### Path 3: a library that hides the backend

Wrap elements in the library's components or hooks, register drop targets with acceptance rules, and render from the drag state it hands you. This is the fastest route to production and usually the right one. You pay in bundle size, in less control over edge cases, and in learning one library's model.

| Aspect                 | Native + touch fallback      | Custom Pointer Events | Library                  |
| ---------------------- | ---------------------------- | --------------------- | ------------------------ |
| Initial setup          | Medium                       | High                  | Low                      |
| Touch support          | Separate path where needed   | Same code path        | Usually built in         |
| Keyboard accessibility | Manual                       | Manual                | Built in or configurable |
| Cross-browser testing  | High                         | Low                   | Low                      |

### Library comparison

Sizes are min+gzip, measured by bundling each package's exports with esbuild (React excluded). Treat them as orders of magnitude: what you ship depends on what you import.

| Library | Browser API | Approach | Size | Accessibility | Framework |
| --- | --- | --- | --- | --- | --- |
| [react-dnd](https://react-dnd.github.io/react-dnd/) | HTML5 DnD (default) | Pluggable backends (HTML5, touch) | ~14 kB with the HTML5 backend | Manual | React |
| [dnd-kit](https://dndkit.com/) | Pointer Events | Sensors | ~15 kB core, ~18 kB with sortable and modifiers | [Keyboard sensor and announcements](https://docs.dndkit.com/api-documentation/sensors/keyboard) | React (`@dnd-kit/core`); 0.x packages add Vue, Svelte, Solid |
| [Sortable.js](https://github.com/SortableJS/Sortable) | HTML5 DnD + fallback | Moves DOM nodes | ~13 kB | Manual | Vanilla |
| [Pragmatic drag and drop](https://atlassian.design/components/pragmatic-drag-and-drop) | HTML5 DnD | Thin native wrappers and adapters | ~4.7 kB core (the project's figure), optional packages on top | Optional [accessibility packages and guidelines](https://atlassian.design/components/pragmatic-drag-and-drop/accessibility-guidelines) | Any |
| [React Aria](https://react-aria.adobe.com/dnd) | HTML5 DnD + its own keyboard path | Hooks | Not measured | Built in | React |

> [!NOTE]
> Two common misreadings: (1) Pragmatic Drag and Drop is *built on the native HTML5 Drag and Drop API* — that is the whole point of "pragmatic", which is why it gets cross-window drag and file drops for free. It is not a Pointer-Events implementation. (2) React Aria's drag and drop also uses native HTML DnD under the hood for pointer/touch and only owns the keyboard/screen reader path itself — see Adobe's ["Taming the dragon" write-up](https://react-aria.adobe.com/blog/drag-and-drop).

> [!WARNING]
> [`react-beautiful-dnd` was archived on 2025-08-18](https://github.com/atlassian/react-beautiful-dnd/issues/2672) and now logs a deprecation warning at install. Atlassian routes new work to Pragmatic Drag and Drop; the community-maintained fork [`@hello-pangea/dnd`](https://github.com/hello-pangea/dnd) is the drop-in option for code that genuinely cannot migrate. Do not start a new project on `react-beautiful-dnd`.

### Choosing a library

```mermaid
%% Diagram: Library Decision Tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
graph TD
    A[Need drag and drop] --> B{Cross-window drag<br/>or OS file drop?}
    B -->|Yes| C[Need native HTML5 DnD]
    C --> D[react-dnd or React Aria<br/>or Pragmatic DnD<br/>or Sortable.js]
    B -->|No| G{Accessibility critical<br/>WCAG 2.2 AA?}
    G -->|Yes| H[React Aria DnD<br/>or dnd-kit<br/>or Pragmatic + a11y]
    G -->|Nice to have| K{Framework?}
    K -->|React| L[dnd-kit]
    K -->|Vanilla / other| O[Sortable.js<br/>or Pragmatic]
```

*Decision tree for picking a library: cross-window drag or file drop first, then accessibility and framework.*

## Core patterns

### List reordering

The most common drag-drop pattern: reorder items within a single list.

Track the source index and the hovered index, and compute the new order when the drag ends. A `dropEffect` of `none` means the drag was cancelled.

```typescript collapse={1-8, 45-55}
interface SortableListState<T> {
  items: T[]
  dragIndex: number | null
  hoverIndex: number | null
}

function useSortableList<T extends { id: string }>(
  initialItems: T[],
): {
  items: T[]
  dragHandlers: (index: number) => DragHandlers
  dropHandlers: (index: number) => DropHandlers
} {
  const [state, setState] = useState<SortableListState<T>>({
    items: initialItems,
    dragIndex: null,
    hoverIndex: null,
  })

  const dragHandlers = (index: number) => ({
    onDragStart: () => {
      setState((s) => ({ ...s, dragIndex: index }))
    },
    onDragEnd: (e: React.DragEvent) => {
      const cancelled = e.dataTransfer.dropEffect === "none" // Escape or released off-target
      setState((s) => {
        if (cancelled || s.dragIndex === null || s.hoverIndex === null) {
          return { ...s, dragIndex: null, hoverIndex: null }
        }

        // Reorder items
        const newItems = [...s.items]
        const [removed] = newItems.splice(s.dragIndex, 1)
        newItems.splice(s.hoverIndex, 0, removed)

        return { items: newItems, dragIndex: null, hoverIndex: null }
      })
    },
  })

  const dropHandlers = (index: number) => ({
    onDragEnter: () => {
      setState((s) => ({ ...s, hoverIndex: index }))
    },
    onDragOver: (e: React.DragEvent) => e.preventDefault(), // accept the drop
  })

  return { items: state.items, dragHandlers, dropHandlers }
}
```

Draw the drop indicator between items, not on them: compare the pointer with the item's midpoint.

```typescript
function getDropIndicatorPosition(e: PointerEvent, element: HTMLElement): "before" | "after" {
  const rect = element.getBoundingClientRect()
  const midpoint = rect.top + rect.height / 2
  return e.clientY < midpoint ? "before" : "after"
}
```

### Drop-target hit testing

Outside HTML5 DnD, where the browser hit-tests for you, the code has to decide which droppable the drag is "over". There are three candidate strategies with very different cost and precision.

```mermaid
%% Diagram: drop-target detection strategies
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Pointer["pointermove (clientX, clientY)"]

    subgraph EFP["elementFromPoint"]
        EFP1["Topmost element under pointer"]
        EFP2["Walk up to nearest droppable"]
        EFP3["Pros: cheap, browser hit-test<br/>Cons: only one element"]
    end

    subgraph Rect["getBoundingClientRect intersection"]
        R1["Cache rects on dragstart"]
        R2["Per move: test pointer or<br/>active rect vs each droppable"]
        R3["Pros: closestCenter, closestCorners<br/>Cons: O(N) per move, layout reads"]
    end

    subgraph IO["IntersectionObserver"]
        I1["Observer per droppable"]
        I2["Async callback on viewport intersect"]
        I3["Pros: scroll/visibility<br/>Cons: not designed for two<br/>moving elements; brittle for DnD"]
    end

    Pointer --> EFP1
    EFP1 --> EFP2 --> EFP3

    Pointer --> R1
    R1 --> R2 --> R3

    Pointer -.not recommended.-> I1
    I1 --> I2 --> I3
```

*Three drop-target detection strategies. dnd-kit defaults to rectangle intersection over cached rects; its `pointerWithin` alternative tests the pointer coordinates against those same rects (no `elementFromPoint`).*
| Strategy                              | Cost per move                                  | Precision                            | Notes                                                                                                                       |
| ------------------------------------- | ---------------------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| `document.elementFromPoint(x, y)`     | O(1) — one browser hit-test                    | Top-most element only                | Cheap and accurate, but you have to walk up to the nearest droppable, overlapping droppables are hidden, and a drag preview without `pointer-events: none` is returned instead of the target. `elementsFromPoint` (note the plural) returns the full stack and is well-supported in modern engines. |
| Cached `getBoundingClientRect()` intersection | O(N) over N droppables, but rects are cached on `dragstart` | Full control — supports `rectIntersection`, `closestCenter`, `closestCorners`, area-overlap | What [dnd-kit's collision detection](https://docs.dndkit.com/api-documentation/context-provider/collision-detection-algorithms) ships by default. The cost knob is *cache invalidation*: scroll, resize, and layout shift during a drag invalidate cached rects. |
| `IntersectionObserver`                | Async (computed during rendering)              | Only viewport / ancestor intersection| Designed for visibility, not collision between two moving elements. Workarounds (probe elements per droppable) tend to be brittle — avoid for the active drag, but useful for *registering* what is currently in-viewport before you cache rects. |

> [!TIP]
> Cache `getBoundingClientRect()` for every registered droppable when the drag starts, and re-measure on scroll and resize. The usual bug is not slow collision maths but a stale cache: shifting items to open a gap moves the very rects you cached.

### Cross-container dragging

Kanban boards and multi-column layouts add two things: tracking which container the item is over, and letting each container accept or reject it.

```typescript collapse={1-15, 50-60}
interface Container {
  id: string
  accepts: (item: DragItem) => boolean
}

interface DragItem {
  id: string
  type: string
  sourceContainerId: string
  status?: string
}

interface CrossContainerState {
  containers: Map<string, Container>
  activeItem: DragItem | null
  overContainerId: string | null
  overIndex: number | null
}

function handleCrossContainerDrop(
  state: CrossContainerState,
  sourceItems: Map<string, unknown[]>,
  setItems: (containerId: string, items: unknown[]) => void,
): void {
  const { activeItem, overContainerId, overIndex } = state
  if (!activeItem || !overContainerId || overIndex === null) return

  const targetContainer = state.containers.get(overContainerId)
  if (!targetContainer?.accepts(activeItem)) return

  // Remove from source
  const sourceList = [...(sourceItems.get(activeItem.sourceContainerId) ?? [])]
  const sourceIndex = sourceList.findIndex((item: any) => item.id === activeItem.id)
  if (sourceIndex === -1) return // deleted mid-drag; splice(-1, 1) would remove the last item
  const [removed] = sourceList.splice(sourceIndex, 1)
  setItems(activeItem.sourceContainerId, sourceList)

  // Add to target (reuse the trimmed list when reordering within one container)
  const targetList =
    overContainerId === activeItem.sourceContainerId ? sourceList : [...(sourceItems.get(overContainerId) ?? [])]
  targetList.splice(overIndex, 0, removed)
  setItems(overContainerId, targetList)
}
```

Acceptance rules are plain predicates:

```typescript
const containers: Container[] = [
  {
    id: "todo",
    accepts: (item) => item.type === "task",
  },
  {
    id: "done",
    accepts: (item) => item.type === "task" && item.status !== "blocked",
  },
  {
    id: "archive",
    accepts: () => true, // Accepts anything
  },
]
```

### Tree reordering

File trees and nested lists have three drop positions per row (before, after, as a child), need the depth read from the pointer position, and must reject dropping a node into itself or its own descendants.

```typescript collapse={1-10, 55-65}
interface TreeNode {
  id: string
  children: TreeNode[]
  parentId: string | null
}

type TreeDropPosition =
  | { type: "before"; targetId: string }
  | { type: "after"; targetId: string }
  | { type: "child"; parentId: string }

function getTreeDropPosition(e: PointerEvent, element: HTMLElement, depthIndicatorWidth: number): TreeDropPosition {
  const rect = element.getBoundingClientRect()
  const relativeY = e.clientY - rect.top
  const relativeX = e.clientX - rect.left

  const nodeId = element.dataset.nodeId!
  const currentDepth = parseInt(element.dataset.depth ?? "0")

  // Top quarter: drop before
  if (relativeY < rect.height * 0.25) {
    return { type: "before", targetId: nodeId }
  }

  // Bottom quarter: drop after
  if (relativeY > rect.height * 0.75) {
    return { type: "after", targetId: nodeId }
  }

  // Middle: check horizontal position for nesting
  const hoverDepth = Math.floor(relativeX / depthIndicatorWidth)
  if (hoverDepth > currentDepth) {
    return { type: "child", parentId: nodeId }
  }

  return { type: "after", targetId: nodeId }
}

function isDescendant(tree: TreeNode[], nodeId: string, potentialAncestorId: string): boolean {
  const findNode = (nodes: TreeNode[], id: string): TreeNode | null => {
    for (const node of nodes) {
      if (node.id === id) return node
      const found = findNode(node.children, id)
      if (found) return found
    }
    return null
  }

  const ancestor = findNode(tree, potentialAncestorId)
  if (!ancestor) return false

  return findNode(ancestor.children, nodeId) !== null
}
```

### Virtualized lists

With windowing, rows outside the viewport do not exist in the DOM, so there is nothing to hit-test. Compute the target index from the pointer and scroll offset instead, render some overscan, and auto-scroll near the edges.

Two traps:

- If the virtualizer unmounts the source row mid-drag, pointer capture is released and delegated `dragend` handlers never see the event. Pin the dragged row in the rendered range.
- A pointer held still near an edge fires no `pointermove`. Drive auto-scroll from a `requestAnimationFrame` loop while the drag is active.

```typescript collapse={1-10, 45-55}
interface VirtualListDragConfig {
  itemHeight: number
  totalItems: number
  viewportHeight: number
  scrollContainerRef: React.RefObject<HTMLElement>
}

function getVirtualDropIndex(clientY: number, config: VirtualListDragConfig): number {
  const { itemHeight, totalItems, scrollContainerRef } = config
  const container = scrollContainerRef.current
  if (!container) return 0

  const containerRect = container.getBoundingClientRect()
  const relativeY = clientY - containerRect.top + container.scrollTop // read live: it changes while auto-scrolling
  const index = Math.floor(relativeY / itemHeight)

  return Math.max(0, Math.min(totalItems - 1, index))
}

function handleAutoScroll(clientY: number, config: VirtualListDragConfig): void {
  const container = config.scrollContainerRef.current
  if (!container) return

  const rect = container.getBoundingClientRect()
  const edgeThreshold = 50 // pixels
  const scrollSpeed = 10

  if (clientY < rect.top + edgeThreshold) {
    // Near top edge - scroll up
    container.scrollTop -= scrollSpeed
  } else if (clientY > rect.bottom - edgeThreshold) {
    // Near bottom edge - scroll down
    container.scrollTop += scrollSpeed
  }
}
```

## Drag preview and visual feedback

### Native or custom preview

With HTML5 DnD the browser draws a snapshot taken at `dragstart` (see [Drag images](#drag-images)); you cannot update it during the drag.

With Pointer Events you render the preview yourself and move it with the pointer. Move it with `transform`, which the compositor can handle without layout, not with `left`/`top`.

```typescript collapse={1-8, 35-45}
interface DragPreviewState {
  isDragging: boolean;
  item: unknown;
  x: number;
  y: number;
}

function DragPreview({ state }: { state: DragPreviewState }) {
  if (!state.isDragging) return null;

  return (
    <div
      style={{
        position: 'fixed',
        left: 0,
        top: 0,
        pointerEvents: 'none', // Don't block hit testing
        transform: `translate3d(${state.x}px, ${state.y}px, 0) translate(-50%, -50%) rotate(3deg)`,
        opacity: 0.9,
        zIndex: 9999
      }}
    >
      <ItemCard item={state.item} />
    </div>
  );
}
```

### Drop indicators

A **line indicator** sits between items:

```css
.drop-indicator {
  position: absolute;
  left: 0;
  right: 0;
  height: 2px;
  background: var(--color-accent);
  pointer-events: none;
}

.drop-indicator--before {
  top: -1px;
}

.drop-indicator--after {
  bottom: -1px;
}
```

A **placeholder gap** reserves the space where the item will land:

```typescript
function renderItems(items: Item[], dragIndex: number | null, hoverIndex: number | null) {
  return items.map((item, index) => {
    const isDragging = index === dragIndex;
    const showGapBefore = hoverIndex === index && dragIndex !== null && dragIndex > index;
    const showGapAfter = hoverIndex === index && dragIndex !== null && dragIndex < index;

    return (
      <Fragment key={item.id}>
        {showGapBefore && <div className="drop-gap" />}
        <ItemCard
          item={item}
          style={{ opacity: isDragging ? 0.5 : 1 }}
        />
        {showGapAfter && <div className="drop-gap" />}
      </Fragment>
    );
  });
}
```

### Animation

Shift the other items out of the way with transforms:

```css
.sortable-item {
  transition: transform 200ms ease;
}

.sortable-item--shifted-down {
  transform: translateY(var(--item-height));
}

.sortable-item--shifted-up {
  transform: translateY(calc(-1 * var(--item-height)));
}
```

Then settle the dropped item into its final position:

```typescript
async function animateDrop(
  element: HTMLElement,
  from: { x: number; y: number },
  to: { x: number; y: number },
): Promise<void> {
  const deltaX = to.x - from.x
  const deltaY = to.y - from.y
  if (!deltaX && !deltaY) return // no movement means no transitionend

  // Start at drag position
  element.style.transform = `translate(${-deltaX}px, ${-deltaY}px)`
  element.style.transition = "none"

  // Force reflow
  element.offsetHeight

  // Animate to final position
  element.style.transition = "transform 200ms ease-out"
  element.style.transform = ""

  return new Promise((resolve) => {
    element.addEventListener("transitionend", () => resolve(), { once: true })
  })
}
```

## Accessibility implementation

### Keyboard interaction

The conventional pattern:

1. Focus item with Tab
2. Press Enter/Space to "pick up" item
3. Arrow keys to move between positions
4. Enter/Space to "drop" or Escape to cancel

```mermaid
%% Diagram: Keyboard drag state machine
%% Type: stateDiagram
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Idle
    Idle: focused item
    Idle: announce instructions on focus
    Idle --> Grabbed: Enter or Space
    Grabbed: target = current index
    Grabbed: announce "Grabbed item N of M"
    Grabbed --> Grabbed: ArrowUp / ArrowDown / ArrowLeft / ArrowRight
    Grabbed --> Idle: Escape
    Grabbed --> Dropped: Enter or Space
    Dropped: commit reorder fromIndex to toIndex
    Dropped: announce "Dropped at position N"
    Dropped --> Idle
```

*Keyboard drag and drop is a small state machine: Enter grabs, arrows move, Enter drops, Escape cancels.*

```typescript collapse={1-15, 60-75}
interface KeyboardDragState {
  isActive: boolean
  activeItemId: string | null
  targetIndex: number | null
}

function useKeyboardDrag(items: Item[], onReorder: (fromIndex: number, toIndex: number) => void) {
  const [state, setState] = useState<KeyboardDragState>({
    isActive: false,
    activeItemId: null,
    targetIndex: null,
  })

  const handleKeyDown = (e: KeyboardEvent, itemId: string, currentIndex: number) => {
    if (!state.isActive) {
      // Not dragging - Enter starts drag
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault()
        setState({
          isActive: true,
          activeItemId: itemId,
          targetIndex: currentIndex,
        })
        announceToScreenReader(`Grabbed ${items[currentIndex].name}. Use arrow keys to move.`)
      }
      return
    }

    // Currently dragging
    switch (e.key) {
      case "ArrowUp":
      case "ArrowLeft":
        e.preventDefault()
        if (state.targetIndex! > 0) {
          const newIndex = state.targetIndex! - 1
          setState((s) => ({ ...s, targetIndex: newIndex }))
          announceToScreenReader(`Position ${newIndex + 1} of ${items.length}`)
        }
        break

      case "ArrowDown":
      case "ArrowRight":
        e.preventDefault()
        if (state.targetIndex! < items.length - 1) {
          const newIndex = state.targetIndex! + 1
          setState((s) => ({ ...s, targetIndex: newIndex }))
          announceToScreenReader(`Position ${newIndex + 1} of ${items.length}`)
        }
        break

      case "Enter":
      case " ":
        e.preventDefault()
        const fromIndex = items.findIndex((i) => i.id === state.activeItemId)
        onReorder(fromIndex, state.targetIndex!)
        setState({ isActive: false, activeItemId: null, targetIndex: null })
        announceToScreenReader(`Dropped at position ${state.targetIndex! + 1}`)
        break

      case "Escape":
        e.preventDefault()
        setState({ isActive: false, activeItemId: null, targetIndex: null })
        announceToScreenReader("Drag cancelled")
        break
    }
  }

  return { state, handleKeyDown }
}
```

### Screen reader announcements

Announce state changes through an ARIA live region. Create the region when the drag UI mounts, not at the moment of the first message: a region that appears together with its text is often [not announced](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions).

```typescript
function announceToScreenReader(message: string): void {
  let announcer = document.getElementById("drag-announcer")

  if (!announcer) {
    announcer = document.createElement("div")
    announcer.id = "drag-announcer"
    announcer.setAttribute("aria-live", "assertive")
    announcer.setAttribute("aria-atomic", "true")
    announcer.style.cssText = `
      position: absolute;
      width: 1px;
      height: 1px;
      padding: 0;
      margin: -1px;
      overflow: hidden;
      clip: rect(0, 0, 0, 0);
      white-space: nowrap;
      border: 0;
    `
    document.body.appendChild(announcer)
  }

  // Clear and set to ensure announcement
  announcer.textContent = ""
  requestAnimationFrame(() => {
    announcer!.textContent = message
  })
}
```

What to say, and when:

| Event           | Announcement                                                                    |
| --------------- | ------------------------------------------------------------------------------- |
| Drag start      | "Grabbed [item name]. Use arrow keys to move, Enter to drop, Escape to cancel." |
| Position change | "Position [n] of [total]" or "[item name] moved before [other item]"            |
| Drop            | "Dropped [item name] at position [n]"                                           |
| Cancel          | "Drag cancelled. [item name] returned to position [n]"                          |
| Invalid drop    | "[target] does not accept [item type]"                                          |

### Markup

Put a real button on each item as the drag handle, point it at written instructions, and give people who cannot drag a button that does the job (WCAG 2.5.7):

```html
<ul aria-label="Tasks">
  <li>
    <button type="button" aria-describedby="drag-instructions">Reorder: write report</button>
    <span>Write report</span>
    <button type="button" aria-label="Move write report up">↑</button>
    <button type="button" aria-label="Move write report down">↓</button>
  </li>
</ul>

<p id="drag-instructions" class="sr-only">
  Press Enter to grab. Use arrow keys to move. Press Enter to drop or Escape to cancel.
</p>
```

> [!WARNING]
> [`aria-grabbed`](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-grabbed) and [`aria-dropeffect`](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Attributes/aria-dropeffect) still turn up in older tutorials. They were [deprecated in WAI-ARIA 1.1](https://www.w3.org/WAI/ARIA/track/actions/1672); a [proposal to delete them in ARIA 1.3](https://github.com/w3c/aria/issues/1447) was closed in April 2021 with a decision to keep them as deprecated for now. Assistive technology support has always been poor. Rely on focus management and live region announcements instead.

## Persisting the order

Storing positions as `1, 2, 3` means a single move can rewrite every row after it. The usual fix is **fractional indexing**: give each item a sortable key and set a moved item's key between its new neighbours'.

```typescript
function positionBetween(before: number | null, after: number | null): number {
  const STEP = 16_384
  if (before === null) return after === null ? STEP : after / 2
  if (after === null) return before + STEP
  return (before + after) / 2
}
```

One move is one write. The catch is the key type:

- **Floating-point numbers** run out of precision after enough inserts into the same gap, so you need a renumbering pass when neighbours get too close.
- **Arbitrary-precision fractions or strings** never run out, but keys grow. Figma [describes](https://www.figma.com/blog/realtime-editing-of-ordered-sequences/) fractions between 0 and 1, encoded as base-95 strings, and notes that concurrent inserts into the same gap can interleave.

Either way the server should own the final value, since two clients can compute the same midpoint.

## Real-world implementations

### Trello: kanban board

Cards are dragged within and between lists, and other people's moves show up live. Atlassian's [Pragmatic drag and drop README](https://github.com/atlassian/pragmatic-drag-and-drop) lists Trello among the products the library powers.

The ordering model is the interesting part, and it is public:

- Each card has a [`pos` attribute in the REST API](https://developer.atlassian.com/cloud/trello/rest/api-group-cards/#api-cards-id-put).
- A Trello engineer [described it in 2016](https://news.ycombinator.com/item?id=10957165) as a 64-bit float. Appending adds 16384 to the last card's value, prepending halves the first card's, and inserting averages the two neighbours.
- When two values get too close (around `0.0001` apart), those cards and some nearby ones are renumbered.
- Trello's [tech stack post](https://www.atlassian.com/blog/trello/the-trello-tech-stack), an old one, describes the server pushing other people's changes to browsers over WebSockets.

### Notion: block reordering

Every piece of content (text, image, database, embed) is a draggable, nestable block. A drag handle appears on hover, `Shift`+click [selects a range of blocks](https://www.notion.com/help/keyboard-shortcuts), `Option`/`Alt`+drag duplicates, and horizontal position during the drag sets the nesting depth.

**Architecture** (from [Notion's "data model behind Notion" post](https://www.notion.com/blog/data-model-behind-notion)):

- Every piece of content is a *block* with a UUID, a `parent` pointer, and an ordered list of `content` (child block IDs). Blocks form a render tree.
- User actions are encoded as discrete operations against that tree, batched into transactions, committed (or rejected) by the server as a group, and pushed to other clients over WebSockets.
- The server is the serialization point for those transactions. Since offline mode, pages marked as available offline are migrated to a CRDT data model for conflict resolution[^notion-collab].

**Key insight**: Notion's drag operates on block identity, not DOM nodes. Reparenting is just a server operation that updates `parent` and rewrites the source and destination `content` arrays, which is why drags survive page reloads and collaborator edits without bespoke client code.

### Figma: canvas objects

Objects are dragged on a zoomable canvas with precise positioning and multi-select, which takes DOM-based drag libraries out of the picture for the canvas itself.

- The editor engine is C++ compiled to WebAssembly, drawing to a `<canvas>` with WebGL and now [WebGPU where supported](https://www.figma.com/blog/figma-rendering-powered-by-webgpu/).
- The surrounding UI is React and TypeScript ([Pragmatic Engineer interview with the Figma Slides team](https://newsletter.pragmaticengineer.com/p/building-figma-slides-with-noah-finer)).
- Hit testing has to run against the scene graph, because the canvas knows nothing about DOM elements.
- Layer order is stored as fractional indexes, as described in [Persisting the order](#persisting-the-order).

**Key insight**: for canvas apps, no off-the-shelf drag library covers the core path. The renderer owns coordinates and the engine owns hit testing; a library is only useful for the panels around them.

### VS Code: file tree and tabs

Files and editors are dragged between the explorer, editor groups and terminals, and files can be dropped in from the OS. The [source](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/browser/dnd.ts) shows how:

- Drags are native HTML5 drags, which is the only way to receive files from the OS.
- Inside the window, a [`LocalSelectionTransfer`](https://github.com/microsoft/vscode/blob/main/src/vs/platform/dnd/browser/dnd.ts) singleton holds the typed payload in memory, so a target can inspect it during `dragover` without being blocked by the protected data store.
- Typed identifiers such as `DraggedEditorIdentifier` and `DraggedEditorGroupIdentifier` say what is being dragged.
- Extensions get the `TreeDragAndDropController` and `DocumentDropEditProvider` APIs, which wrap a smaller `vscode.DataTransfer`.

**Key insight**: run two channels in parallel, an in-memory typed one for in-app drags and `DataTransfer` for OS interop. It is a good pattern for any desktop-class web app.

## Performance and platform limits

### Main-thread budget

Drag handlers run on the main thread. At 60 fps a frame is about 16 ms, so keep the handler well under half of that to leave room for rendering.

- Read dimensions when the drag starts and cache them, to avoid layout thrashing.
- Coalesce moves to one update per frame. A time-based throttle can drop the final position; scheduling on `requestAnimationFrame` does not.

```typescript
let pending: { x: number; y: number } | null = null

function handlePointerMove(e: PointerEvent): void {
  const scheduled = pending !== null
  pending = { x: e.clientX, y: e.clientY } // always keep the latest position
  if (scheduled) return
  requestAnimationFrame(() => {
    updateDragPosition(pending!.x, pending!.y)
    pending = null
  })
}
```

### Tap delay and gesture conflicts

The classic 300ms tap delay is essentially gone on modern mobile browsers as long as you ship a proper viewport meta tag (`<meta name="viewport" content="width=device-width">`) or apply `touch-action: manipulation` to interactive elements. Chrome documented the change in ["300ms tap delay, gone away"](https://developer.chrome.com/blog/300ms-tap-delay-gone-away); legacy polyfills like FastClick are no longer needed and may even hurt. Touch gestures (pan, pinch, double-tap-to-zoom) still conflict with drag, so you still need `touch-action` and activation constraints.

Activation constraints prevent accidental drags:

```typescript
interface ActivationConstraint {
  delay?: number // ms to hold before drag starts
  distance?: number // px to move before drag starts
  tolerance?: number // px of movement allowed during delay
}

// dnd-kit sensor configuration
const pointerSensor = useSensor(PointerSensor, {
  activationConstraint: {
    delay: 250, // Hold 250ms before drag activates
    tolerance: 5, // Allow 5px movement during delay
  },
})
```

### Cleanup

Every way a drag can end (drop, cancel, Escape, unmount) has to clear highlights, remove global listeners, reset transforms and discard cached rects.

```typescript
function cleanupDragState(): void {
  // Reset all visual states
  document.querySelectorAll(".drop-target-active").forEach((el) => {
    el.classList.remove("drop-target-active")
  })

  // Clear cached data
  dropTargetRects.clear()

  // Remove global listeners
  document.removeEventListener("pointermove", handleGlobalMove)
  document.removeEventListener("pointerup", handleGlobalUp)
}
```

## Common pitfalls

### 1. Missing `preventDefault` in `dragover`

**The mistake**: Only calling `preventDefault()` in `drop` handler.

```typescript
// Broken - drop never fires
element.addEventListener("drop", (e) => {
  e.preventDefault()
  handleDrop(e)
})
```

**Why it fails**: Browser requires `preventDefault()` in `dragenter` AND `dragover` to mark element as valid drop target. Without it, `drop` event never fires.

**The fix**:

```typescript
element.addEventListener("dragenter", (e) => e.preventDefault())
element.addEventListener("dragover", (e) => e.preventDefault())
element.addEventListener("drop", (e) => {
  e.preventDefault()
  handleDrop(e)
})
```

### 2. Drag image not visible

**The mistake**: passing `setDragImage` an element that is not in the DOM, or parking it far off-screen.

```typescript
// Broken in Chrome: the element was never attached
element.addEventListener("dragstart", (e) => {
  const img = document.createElement("div")
  img.textContent = "Dragging"
  e.dataTransfer?.setDragImage(img, 0, 0)
})
```

**The fix**: attach it inside the viewport, then remove it on the next frame, as in [Drag images](#drag-images).

### 3. Touch drag not firing

**The mistake**: Assuming HTML5 DnD works on every touch device.

```typescript
// Silently does nothing on browsers without native touch drag
element.draggable = true
element.addEventListener("dragstart", handleDragStart)
// Touch users see nothing
```

**Why it fails**: Native touch drag is not universal. Firefox for Android (among others) never fires drag events for touch, even though iOS 15+ Safari and Chrome on Android do.

**The fix**: Use Pointer Events or add explicit touch handling:

```typescript
element.addEventListener("pointerdown", handlePointerDown)
// OR
element.addEventListener("touchstart", handleTouchStart, { passive: false })
```

### 4. Passive listeners ignoring `preventDefault`

**The mistake**: Touch events added without `{ passive: false }`.

```typescript
// preventDefault has no effect on window, document, or body listeners
document.addEventListener("touchmove", (e) => {
  e.preventDefault() // Ignored! Scrolls anyway
  handleDrag(e)
})
```

**Why it fails**: Browsers make root-level (`window`, `document`, `body`) touch listeners passive by default for scroll performance. Passive listeners cannot `preventDefault()`.

**The fix**:

```typescript
document.addEventListener(
  "touchmove",
  (e) => {
    e.preventDefault()
    handleDrag(e)
  },
  { passive: false },
)
```

### 5. Optimistic updates drifting from the server

**The mistake**: Updating UI before server confirms, then not handling failures.

```typescript
// Optimistic update without rollback
function handleDrop(fromIndex: number, toIndex: number): void {
  setItems(reorder(items, fromIndex, toIndex))
  api.updateOrder(items.map((i) => i.id)) // Fire and forget
}
```

**Why it fails**: Server rejection leaves UI in wrong state. Network failure loses the change.

**The fix**:

```typescript
function handleDrop(fromIndex: number, toIndex: number): void {
  const previousItems = items
  const newItems = reorder(items, fromIndex, toIndex)

  setItems(newItems) // Optimistic

  api
    .updateOrder(newItems.map((i) => i.id))
    .then((serverOrder) => setItems(serverOrder)) // Reconcile against canonical state
    .catch(() => {
      setItems(previousItems) // Rollback
      showError("Failed to save order")
    })
}
```

```mermaid
%% Diagram: optimistic update with server reconciliation
%% Type: sequenceDiagram
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    actor User
    participant UI as UI / store
    participant API as Server
    participant DB as Source of truth

    User->>UI: drop (drag commit)
    UI->>UI: snapshot prevState
    UI->>UI: apply optimistic reorder
    UI-->>User: render new order

    UI->>API: PATCH /items {newOrder}
    API->>DB: persist + validate
    alt success
        DB-->>API: ok (canonical pos)
        API-->>UI: 200 + canonical order
        UI->>UI: reconcile (replace optimistic<br/>state with server response)
    else conflict / 4xx / 5xx / network
        API-->>UI: error or timeout
        UI->>UI: rollback to prevState
        UI-->>User: toast "Failed to save"
    end

    Note over UI,API: Conflict resolution = server wins.<br/>Concurrent edits land via WS broadcast.
```

*Drag commit, optimistic state update, server mutation, then either reconcile against the canonical response or rollback to the pre-drag snapshot.*
> [!IMPORTANT]
> "Reconcile" is not "do nothing on success". The server's response is the canonical order: after a renumbering or a concurrent edit it may differ from what you computed, so replace the optimistic state with it, or drift builds up silently. Also note that rolling back to a snapshot discards any later drag made while the first request was in flight. Queue order writes, or revert only the failed move.

## Conclusion

Pick by which browser API you need underneath. Native HTML5 DnD if you need file drops or cross-window drag; Pointer Events if you need consistent behaviour across devices and no OS integration. Many applications want both behind a small adapter. That choice flows into everything else, including how much accessibility code you write yourself.

Use a library by default: dnd-kit for Pointer-Events-first React stacks, React Aria for accessibility-first components on native DnD, Pragmatic drag and drop for framework-agnostic native work, Sortable.js for small vanilla apps, and react-dnd in the code nobody is rewriting. Write your own only for unusual cases such as canvas rendering, multi-pointer gestures or extreme bundle budgets.

And build the single-pointer alternative from the start. It is the requirement that is easiest to forget.

## References

- [WHATWG HTML: Drag and drop](https://html.spec.whatwg.org/multipage/dnd.html): the normative API, including the drag data store modes.
- [Pointer Events Level 3](https://www.w3.org/TR/pointerevents3/) (Recommendation) and [Level 4](https://www.w3.org/TR/pointerevents/) (Working Draft).
- [Touch Events Level 2, Community Group Final Report](https://www.w3.org/community/reports/touchevents/CG-FINAL-touch-events-20240704/).
- [WCAG 2.5.7 Dragging Movements](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html) and [WCAG 2.1.1 Keyboard](https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html).
- [MDN: HTML Drag and Drop API](https://developer.mozilla.org/en-US/docs/Web/API/HTML_Drag_and_Drop_API) and [MDN: Pointer events](https://developer.mozilla.org/en-US/docs/Web/API/Pointer_events).
- [dnd-kit documentation](https://docs.dndkit.com/) and [pointer sensor reference](https://dndkit.com/extend/sensors/pointer-sensor).
- [react-dnd documentation](https://react-dnd.github.io/react-dnd/docs/overview).
- [Pragmatic drag and drop](https://atlassian.design/components/pragmatic-drag-and-drop) and [Atlassian's "Designed for delight, built for performance"](https://www.atlassian.com/blog/design/designed-for-delight-built-for-performance).
- [React Aria: drag and drop](https://react-aria.adobe.com/dnd) and ["Taming the dragon"](https://react-aria.adobe.com/blog/drag-and-drop).
- [Figma: Realtime editing of ordered sequences](https://www.figma.com/blog/realtime-editing-of-ordered-sequences/).
- [Notion: The data model behind Notion](https://www.notion.com/blog/data-model-behind-notion).

[^touch-dnd]: Support data from [Can I use: Drag and Drop](https://caniuse.com/dragndrop): iOS Safari 15+ and Chrome for Android (Android 7+) support it; Firefox for Android does not. Older write-ups such as ["HTML5 Drag & Drop — Not the API You're Looking For" (sam.today)](https://www.sam.today/blog/html5-dnd-the-api-that-is-gaslighting-you) predate this. The [Pragmatic drag and drop README](https://github.com/atlassian/pragmatic-drag-and-drop) claims full native-DnD feature support on iOS and Android, and [React Aria](https://react-aria.adobe.com/blog/drag-and-drop) uses native DnD for both mouse and touch.

[^datastore]: See ["Working with the drag data store" — MDN](https://developer.mozilla.org/en-US/docs/Web/API/HTML_Drag_and_Drop_API/Drag_data_store) for the user-facing summary and the [WHATWG drag data store mode definition](https://html.spec.whatwg.org/multipage/dnd.html#concept-dnd-rw) for the normative description of read/write, protected, and read-only modes.

[^drop-order]: In the [WHATWG drag-and-drop processing model](https://html.spec.whatwg.org/multipage/dnd.html#drag-and-drop-processing-model), a successful drag fires `drop` at the current target element before `dragend` at the source node. A cancelled drag fires `dragleave` and `dragend` with no `drop`.

[^wcag-257-test]: See the [W3C Understanding 2.5.7 document](https://www.w3.org/WAI/WCAG22/Understanding/dragging-movements.html): keyboard equivalence does not automatically meet this criterion unless the equivalent operation also provides controls that can be clicked or tapped with a pointer.

[^notion-collab]: Transactions, `/saveTransactions`, and the WebSocket update service are described in Notion's [data model post](https://www.notion.com/blog/data-model-behind-notion) (2021); the CRDT migration for offline pages is described in [How we made Notion available offline](https://www.notion.com/blog/how-we-made-notion-available-offline) (December 2025).
