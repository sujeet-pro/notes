---
title: Design a Data Grid
description: "How high-performance data grids work: headless, full-featured, canvas and React-integrated architectures, virtualization, pinning, editing, accessibility, clipboard, undo and paint performance."
date: 2026-07-06
lastVerified: 2027-01-02
tags: [frontend, "system-design", architecture]
---

# Design a Data Grid

Users expect a data grid with tens of thousands or millions of rows to scroll smoothly, sort quickly and behave like a spreadsheet under the keyboard. This note covers how the four mainstream architectures (headless, full-featured, canvas-based and React-integrated) get there, where each one breaks, and how to choose.

The forcing function is simple: browsers slow down quickly past a few thousand DOM nodes, and Lighthouse's classic DOM-size audit already raised an "excessive DOM" error at ~1,400 body nodes ([web.dev](https://web.dev/articles/dom-size-and-interactivity), [Chrome Lighthouse](https://developer.chrome.com/docs/lighthouse/performance/dom-size); [Lighthouse 13](https://github.com/GoogleChrome/lighthouse/blob/main/changelog.md) replaced that audit with a DOM-size insight based on slow style and layout work). A naive 100,000-row × 20-column grid would mint 2 million cells; every serious grid library exists to keep the working set far smaller than that without lying to the user about the dataset size.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Data["Data layer"]
        DS["Data source"] --> T["Sort, filter, group"]
    end
    subgraph Virtual["Virtualization layer"]
        ST["Scroll position"] --> VR["Visible range"]
    end
    subgraph Render["Render layer"]
        H["Header"]
        B["Body and pinned columns"]
    end
    T --> VR
    VR --> B
    T --> H
```

*Three layers: data, virtualization and rendering. Only the visible slice reaches the DOM.*

## Why grids are hard

### Browser constraints

Grids stress browsers along axes most UIs never touch:

| Constraint    | Practical limit                                                                                                                                            | Impact on grids                                                          |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| DOM nodes     | Classic Lighthouse audit: warns >800 body nodes, errors >1,400 ([Chrome Lighthouse](https://developer.chrome.com/docs/lighthouse/performance/dom-size))       | 100 rows × 20 columns already exceeds the error threshold                |
| Frame budget  | 16.6 ms per frame at 60 Hz ([web.dev RAIL](https://web.dev/articles/rail))                                                                                 | Scroll handlers + layout + paint must fit                                |
| Style + layout| DevTools/Lighthouse flag style recalcs >40 ms over >300 elements, or layouts >40 ms over >100 objects ([insight source](https://github.com/ChromeDevTools/devtools-frontend/blob/main/front_end/models/trace/insights/DOMSize.ts)) | Column resize and sort easily blow this budget on wide grids             |
| Memory        | No fixed number; it depends on the device                                                                                                  | Each row carries data, DOM nodes and event listeners, so measure on your weakest target |
| Scroll events | Coalesced to ~one per frame in modern browsers ([Nolan Lawson](https://nolanlawson.com/2019/08/14/browsers-input-events-and-frame-throttling/))            | Per-event handler still has to finish in well under 16 ms                |

The 16 ms budget evaporates fast: a single forced reflow during scroll can blow the frame all by itself, before you have written a single cell.

### Scale factors

| Factor           | Small scale | Large scale  | Architectural impact            |
| ---------------- | ----------- | ------------ | ------------------------------- |
| Row count        | <1,000      | >100,000     | Client-side vs server-side data |
| Column count     | <10         | >50          | Column virtualization required  |
| Cell complexity  | Text only   | Rich editors | Render cost per cell            |
| Update frequency | Static      | Real-time    | Batch updates, dirty checking   |
| Selection scope  | Single row  | Multi-range  | Selection state management      |

### User expectations

- **Perceived latency.** Scroll must feel instant. Users notice >100 ms of delay on direct manipulation ([web.dev RAIL](https://web.dev/articles/rail)).
- **Sort/filter responsiveness.** Aim for under 500 ms for in-memory operations; show progressive feedback for server calls.
- **Edit feedback.** Cell changes must reflect immediately; reconcile server sync asynchronously.
- **Keyboard navigation.** Power users expect Excel-style movement without leaving the keyboard, which is also what the [WAI-ARIA Grid pattern](https://www.w3.org/WAI/ARIA/apg/patterns/grid/) prescribes.

## Three layers

1. **Data layer.** Owns the source of truth (in memory, fetched or streamed) and the transforms on it: sort, filter, group, aggregate.
2. **Virtualization layer.** Turns scroll position into the small set of rows that should exist in the DOM right now, and recycles nodes.
3. **Render layer.** A fixed header, a scrollable body and up to two pinned column regions that share vertical scroll with the body.

Every grid is some version of these three. What differs is **which layers the library owns** and which it hands to you:

- TanStack Table owns the data layer and hands you the rest.
- AG Grid and MUI X DataGrid own all three, rendering DOM nodes for visible cells.
- Canvas grids own all three and replace the render layer with a `<canvas>`.

## Four architectures

### Headless: TanStack Table

TanStack Table (v9, stable since August 2026; v8 was the rewrite of what was formerly React Table) ships table logic — state, row models, sorting, filtering, grouping, pagination — without any rendering. The core (`@tanstack/table-core`) is framework-agnostic; thin adapters wrap it for React, Vue, Solid, Svelte, Angular, Lit and others (the Qwik adapter is still on v8) ([Migrating to v9](https://tanstack.com/table/latest/docs/framework/react/guide/migrating)).

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Core["@tanstack/table-core"]
        State[Table State]
        RowModel[Row Models]
        Features[Features API]
    end

    subgraph Adapter["Framework Adapter"]
        React["@tanstack/react-table"]
        Vue["@tanstack/vue-table"]
        Solid["@tanstack/solid-table"]
    end

    subgraph Your["Your Code"]
        UI[Custom UI Components]
        Styles[Your Styles]
        Virtual[Virtualization Layer]
    end

    Core --> Adapter
    Adapter --> Your
```

*TanStack Table layers: a framework-agnostic core feeds per-framework adapters that hand off to your custom UI.*

**How it works.**

The React adapter exposes `useTable` (v8's `useReactTable`), which returns a table instance. You call methods like `getHeaderGroups()`, `getRowModel()`, and `getVisibleCells()` to build your own markup. Sorting, filtering, and pagination are opt-in features and row models that you register with `tableFeatures()`.

```tsx title="TanStack Table v9 setup" collapse={1-10}
import {
  useTable,
  tableFeatures,
  rowSortingFeature,
  columnVisibilityFeature,
  createSortedRowModel,
  sortFns,
  flexRender,
} from "@tanstack/react-table"
import { useState } from "react"

// v9: register only the features and row models you use
const features = tableFeatures({
  rowSortingFeature,
  columnVisibilityFeature, // provides row.getVisibleCells()
  sortedRowModel: createSortedRowModel(),
  sortFns,
})

function Grid({ data, columns }) {
  const [sorting, setSorting] = useState([])
  const table = useTable({
    features,
    data,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
  })

  return (
    <table>
      <tbody>
        {table.getRowModel().rows.map((row) => (
          <tr key={row.id}>
            {row.getVisibleCells().map((cell) => (
              <td key={cell.id}>{flexRender(cell.column.columnDef.cell, cell.getContext())}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  )
}
```

**Best for:**

- Teams wanting full control over markup and styling.
- Design systems with non-negotiable HTML structure.
- Apps where bundle size is a hard constraint — `@tanstack/react-table` 9 is about 12 KB minified + gzipped with sorting only, and about 29 KB with every feature (`stockFeatures`), measured with esbuild with React excluded ([@tanstack/react-table](https://bundlephobia.com/package/@tanstack/react-table)).
- Projects already using a virtualization library (`react-window`, `@tanstack/react-virtual`).

**Implementation complexity:**

| Aspect             | Effort                                  |
| ------------------ | --------------------------------------- |
| Initial setup      | Medium — you build the UI from scratch  |
| Feature additions  | Low — APIs are composable               |
| Performance tuning | High — virtualization is your problem   |
| Testing            | Medium — test your rendering layer too  |

**Trade-offs:**

- Pros: smallest core bundle, full markup control, framework-agnostic engine.
- Cons: no built-in virtualization, more code to write, accessibility lives entirely with you.

### Full-featured: AG Grid

AG Grid bundles virtualization, sorting, filtering, grouping, pivoting, Excel export, and an enterprise feature set on top of a vanilla-JS core wrapped per framework.

**How it works.**

AG Grid ships four row models for different scale and update profiles ([AG Grid Row Models](https://www.ag-grid.com/javascript-data-grid/row-models/)):

1. **Client-Side Row Model** (Community, default). All data into memory. Full sort, filter, group, aggregate in the browser. Comfortable to roughly 100K rows as a rule of thumb; row width and memory decide.
2. **Infinite Row Model** (Community). Lazy-loads blocks of rows as the user scrolls. Best for large flat datasets where loading the whole set into the client is impractical. AG Grid recommends Enterprise users prefer Server-Side instead.
3. **Server-Side Row Model** (Enterprise). Extends infinite scrolling with server-driven grouping and aggregation. Handles millions of rows by fetching grouped data on demand ([Server-Side docs](https://www.ag-grid.com/javascript-data-grid/server-side-model/)).
4. **Viewport Row Model** (Enterprise). The server controls exactly which rows are visible — useful when the data is updated faster than the client could render the full set, e.g. tick-by-tick market data ([Viewport docs](https://www.ag-grid.com/javascript-data-grid/viewport/)).

Row models are about where the data lives. Separately, there are three *delivery* modes, which are easy to conflate:

| Mode               | Trigger                  | Total count         | Backpressure                         | Best fit                                      |
| ------------------ | ------------------------ | ------------------- | ------------------------------------ | --------------------------------------------- |
| Pagination         | Page click               | Known up-front      | Trivial — one request per page       | Operational lists, exports, audit logs        |
| Infinite scroll    | Scroll near bottom       | Often unknown       | Block cache; cancel stale requests    | Feeds, search, flat catalogues                |
| Streaming / push   | Server WebSocket / SSE   | Open-ended          | rAF coalescing, drop-oldest buffer   | Tick data, telemetry, live dashboards          |

The server-side row model layers grouping and aggregation on top of paged delivery; the viewport row model is push delivery scoped to the visible window.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    actor User
    participant Grid as Grid (viewport)
    participant DS as ServerSide Datasource
    participant API as App API
    participant DB as Database / OLAP

    User->>Grid: scroll / sort / filter / expand group
    Grid->>DS: getRows({ startRow, endRow, sortModel, filterModel, groupKeys })
    DS->>API: POST /rows (request body)
    API->>DB: SELECT ... ORDER BY ... WHERE ... GROUP BY ...
    DB-->>API: page slice + lastRow + aggregates
    API-->>DS: rowData + rowCount
    DS-->>Grid: success(rowData, rowCount)
    Grid-->>User: render block, update aria-rowcount and aria-rowindex

    Note over Grid,DB: Block cache keyed on sortModel + filterModel + groupKeys
```

*Server-side row model: client sends viewport + sort/filter/group params; server returns a page slice with totals.*

```ts title="AG Grid with the server-side row model" collapse={1-3, 23-27}
import { AgGridReact } from "ag-grid-react"
import { ModuleRegistry } from "ag-grid-community"
import { ServerSideRowModelModule } from "ag-grid-enterprise"

// AG Grid 33+: register the modules you use; the default Theming API needs no CSS import
ModuleRegistry.registerModules([ServerSideRowModelModule])

const gridOptions = {
  rowModelType: "serverSide",
  serverSideDatasource: {
    getRows: (params) => {
      // Server handles sorting, filtering, grouping
      fetch("/api/rows", {
        method: "POST",
        body: JSON.stringify({
          startRow: params.request.startRow,
          endRow: params.request.endRow,
          sortModel: params.request.sortModel,
          filterModel: params.request.filterModel,
          groupKeys: params.request.groupKeys,
        }),
      })
        .then((res) => (res.ok ? res.json() : Promise.reject(res)))
        .then((data) => params.success({ rowData: data.rows, rowCount: data.total }))
        .catch(() => params.fail())
    },
  },
}
```

**Best for:**

- Enterprise applications with complex requirements (pivoting, Excel export, range selection).
- Teams that prefer configuration over hand-rolled UI.
- Applications that need server-side data operations out of the box.
- Financial and analytics dashboards with continuous updates.

**Implementation complexity:**

| Aspect             | Effort                                |
| ------------------ | ------------------------------------- |
| Initial setup      | Low — works out of the box            |
| Feature additions  | Low — most features are config flags  |
| Performance tuning | Medium — pick row model + tune caches |
| Testing            | Low — well-documented behavior        |

> [!NOTE]
> Bundle size is the price of "everything in the box". In AG Grid 37, registering `AllCommunityModule` costs about 385 KB minified + gzipped and `AllEnterpriseModule` about 840 KB (esbuild, React excluded; see also [Bundlephobia](https://bundlephobia.com/package/ag-grid-community) and [AG Grid bundle-size guidance](https://www.ag-grid.com/blog/minimising-bundle-size/)). Registering only the modules you use is how you keep the production bundle under control.

**Trade-offs:**

- Pros: comprehensive feature set, excellent docs, battle-tested at scale.
- Cons: large bundle even after tree-shaking, theming requires understanding their architecture, enterprise license cost.

### Canvas rendering: custom or specialized

Canvas grids draw cells directly to a `<canvas>` 2D context, bypassing the DOM for the cell area. This removes per-cell layout cost, at the price of re-implementing text rendering, selection, scrollbars, hit-testing, copy/paste and find-in-page. [Glide Data Grid](https://github.com/glideapps/glide-data-grid) is an open-source React example.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Data["Data Model"]
        Cells[Cell Data]
        Viewport[Viewport State]
        Selection[Selection State]
    end

    subgraph Render["Canvas Render Loop"]
        RAF[requestAnimationFrame]
        Draw[Draw Visible Cells]
        Overlay[Draw Selection / Borders]
    end

    subgraph Input["Input Handling"]
        Mouse[Mouse Events to Cell Coords]
        Keyboard[Keyboard Events]
        Touch[Touch Events]
    end

    Viewport --> RAF
    Data --> Draw
    RAF --> Draw
    Draw --> Overlay
    Input --> Data
```

*Canvas-based grid: viewport state drives a requestAnimationFrame draw loop; input is hit-tested back to cell coordinates.*

**How it works.**

The render loop runs on `requestAnimationFrame`. On each frame:

1. Calculate which rows and columns are visible from the scroll position.
2. Clear the canvas (or just the dirty regions).
3. Draw cell backgrounds, then text, then borders.
4. Draw selection overlays.
5. Schedule the next frame if scrolling.

Text input requires overlay `<input>` elements positioned over the canvas. Mouse interaction requires hit-testing coordinates against cell boundaries. Accessibility requires a parallel DOM structure that mirrors what the canvas paints.

**Best for:**

- Spreadsheet apps that redraw many thousands of dense visible cells at once.
- Apps where DOM performance has been *measured* as the bottleneck.
- Teams with prior graphics-programming experience.
- Custom in-cell visualizations (sparklines, heatmaps, waveforms).

**Implementation complexity:**

| Aspect             | Effort                                  |
| ------------------ | --------------------------------------- |
| Initial setup      | Very high — you build everything        |
| Feature additions  | High — no abstractions to lean on       |
| Performance tuning | Medium — canvas itself is fast          |
| Testing            | High — visual + coordinate-math testing |

**Trade-offs:**

- Pros: best raw rendering throughput, full visual control, no DOM-node ceiling.
- Cons: accessibility is hard, every browser feature (find, copy, translate, IME) must be re-implemented, large engineering investment.

### React component with built-in virtualization: MUI X DataGrid

MUI X DataGrid keeps real DOM elements but renders only those for visible cells, limiting node count while keeping DOM-based accessibility.

**How it works.**

Row virtualization renders only rows in the viewport plus a configurable pixel-buffer overscan. Column virtualization renders columns within a similar pixel buffer. The grid maintains scroll position with a combination of:

- Absolute positioning of the visible rows
- A spacer element sized to the total scrollable height
- Transform translations for smooth updates during scroll

The current API uses **pixel-based** buffer props (`rowBufferPx`, `columnBufferPx`); these replaced the older count-based `rowBuffer` / `columnBuffer` props ([MUI X virtualization docs](https://mui.com/x/react-data-grid/virtualization/)).

```ts title="MUI X DataGrid configuration"
import { DataGrid } from "@mui/x-data-grid"

// Virtualization is on by default; tune the overscan buffers in pixels.
const dataGridProps = {
  rows,
  columns,
  // Pixel-based buffers above and below / left and right of the viewport.
  rowBufferPx: 200,
  columnBufferPx: 150,
  // Disable only for tests (e.g. jsdom); destroys performance on real data.
  // disableVirtualization: true,
}
```

> [!IMPORTANT]
> The Community (free) tier caps row virtualization at 100 rows; Pro and Premium remove the cap ([MUI X virtualization docs](https://mui.com/x/react-data-grid/virtualization/)). The free grid also limits pages to 100 rows, so larger datasets work but only paginated. If you need to scroll more than 100 rows in one view (or pin columns), you are evaluating the paid tier.

**Best for:**

- React applications already on Material UI.
- Teams that want virtualization without writing it.
- Medium-scale grids — thousands to tens of thousands of rows.
- Apps that want sane defaults more than maximum customization.

**Implementation complexity:**

| Aspect             | Effort                                |
| ------------------ | ------------------------------------- |
| Initial setup      | Low — install and configure           |
| Feature additions  | Low to medium — props for most things |
| Performance tuning | Low — virtualization is built in      |
| Testing            | Low — documented component API        |

**Trade-offs:**

- Pros: balanced features and bundle, virtualization included, React-idiomatic API.
- Cons: tied to the MUI ecosystem, Community tier has hard limits, less customizable than headless.

### Decision matrix

| Factor             | Headless (TanStack)       | Full-Featured (AG Grid)   | Canvas-Based   | React-Integrated (MUI X)            |
| ------------------ | ------------------------- | ------------------------- | -------------- | ----------------------------------- |
| Bundle size        | ~12-29 KB gz by features  | ~385 KB gz all community; ~840 KB all enterprise | Custom | ~140 KB gz, excluding Material UI core and Emotion |
| Max rows (client)  | Depends on virtualization | 100K+ (client-side model) | Limited by memory | Paginated ≤100/page (MIT); virtual scroll in Pro |
| Rendering control  | Full                      | Limited                   | Full           | Limited                             |
| Virtualization     | DIY                       | Built in                  | Native         | Built in                            |
| Accessibility      | DIY                       | Good                      | Very difficult | Good                                |
| Learning curve     | Medium                    | Low                       | Very high      | Low                                 |
| Styling freedom    | Full                      | Moderate (themes)         | Full           | Material-themed                     |

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Start[Need a data grid] --> Size{Dataset size?}
    Size -->|a few hundred rows or fewer| Simple[Plain semantic table]
    Size -->|up to 100K| Mid{Control requirements?}
    Size -->|over 100K| Large{Update frequency?}

    Mid -->|Full control| TanStack[TanStack Table plus react-virtual]
    Mid -->|Quick setup| MUI[MUI X DataGrid]
    Mid -->|Enterprise features| AG[AG Grid]

    Large -->|Static or paginated| ServerSide[Server-side row model]
    Large -->|Real-time updates| Canvas[Canvas-based or AG Grid Viewport]
```

*Grid library decision tree: dataset size first, then control vs feature requirements, then update frequency.*

## Virtualization

Every architecture above rests on some form of virtualization. The variants differ in how they turn scroll position into a visible range and how they recycle the DOM.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    actor User
    participant Container as Scroll Container
    participant Calc as Visible Range Calculator
    participant Pool as DOM Node Pool
    participant Body as Rendered Body

    User->>Container: scroll wheel / touch
    Container-->>Calc: scrollTop, clientHeight
    Calc->>Calc: derive [startIndex, endIndex] (+ overscan)
    Calc-->>Pool: requested row indices
    Pool->>Pool: recycle off-screen rows, hydrate new ones
    Pool-->>Body: positioned absolute rows
    Body-->>User: paint within next frame
    Note over Calc,Body: Total budget: 16 ms per frame at 60 Hz
```

*Virtualized scroll loop: scroll event → derive visible range → recycle node pool → paint within the next frame.*

### Fixed row height

When all rows have identical height, the visible-range math is constant time:

```ts title="Fixed-height position calculation"
const itemHeight = 35 // pixels
const scrollTop = 1500
const containerHeight = 500

const startIndex = Math.floor(scrollTop / itemHeight)
const endIndex = Math.min(
  startIndex + Math.ceil(containerHeight / itemHeight) + 1,
  totalRows,
)

const visibleRows = rows.slice(startIndex, endIndex)
const offsetY = startIndex * itemHeight
```

Scrolling stays cheap because:

- No DOM measurement during scroll
- Direct index calculation, no binary search
- A single, stable total-height calculation

**Use when:** log viewers, data tables with uniform content, lists of records of the same shape.

### Variable row height

Real content varies. Social feeds, rich-text editors, expandable rows, and any cell with wrapped text need dynamic-height handling:

```ts title="Variable-height with measurement caching"
const heightCache = new Map<number, number>()
const estimatedHeight = 50

function getRowOffset(index: number): number {
  let offset = 0
  for (let i = 0; i < index; i++) {
    offset += heightCache.get(i) ?? estimatedHeight
  }
  return offset
}

// Last row that starts at or above scrollTop, i.e. the row crossing the top edge.
// getRowOffset is O(n) here; use prefix sums or a Fenwick tree for O(log n) lookups.
function findStartIndex(scrollTop: number): number {
  let low = 0,
    high = totalRows - 1
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (getRowOffset(mid) <= scrollTop) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return low
}
```

The challenges:

1. **Scroll jump.** When estimates are wrong, the total scrollable height changes as items render, and the scrollbar visibly jumps.
2. **Measurement timing.** You cannot measure until you render, but you need heights to know what to render.
3. **Memory overhead.** The height cache grows with the dataset.

**Mitigations:**

- **Overscan.** Render extra rows above and below the viewport so newly visible rows are already measured.
- **Estimate refinement.** Update the running estimate as you measure more items.
- **Anchor preservation.** When the total height changes, adjust scroll position to keep the visually anchored content stable.
- **`ResizeObserver`-driven re-measurement.** TanStack Virtual exposes `virtualizer.measureElement` (attached to each row's `ref`) which observes the rendered element via `ResizeObserver` and rewrites the height cache without a layout thrash ([TanStack Virtual API](https://tanstack.com/virtual/latest/docs/api/virtualizer)). `react-window` 2.x takes a `rowHeight` number or function on `List`, or a `useDynamicRowHeight` cache that measures rows with `ResizeObserver` (the 1.x `VariableSizeList` and `resetAfterIndex` API is gone).

> [!TIP]
> Position virtualized rows with `transform: translate3d(0, ${start}px, 0)` rather than `top`. The transform stays on the compositor thread and avoids a per-frame layout pass; `top` triggers layout for every changed row ([web.dev: Stick to compositor-only properties](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count)).

### Column virtualization

Wide grids need horizontal virtualization. MUI X DataGrid renders columns within a configurable pixel buffer (`columnBufferPx`, default 150 px) of the visible region:

```ts title="Column visibility calculation"
const scrollLeft = container.scrollLeft
const containerWidth = container.clientWidth

const visibleStart = scrollLeft - columnBuffer
const visibleEnd = scrollLeft + containerWidth + columnBuffer

const visibleColumns = columns.filter((col, index) => {
  const colStart = getColumnOffset(index)
  const colEnd = colStart + col.width
  return colEnd >= visibleStart && colStart <= visibleEnd
})
```

Column virtualization composes with pinned columns: pinned columns are always rendered regardless of horizontal scroll position.

### Overscan

Overscan renders items beyond the visible region to mask blank flashes during fast scrolling:

| Overscan amount | Trade-off                                       |
| --------------- | ----------------------------------------------- |
| 0               | Minimal DOM, visible flashing on fast scroll    |
| 1-3 rows        | Good balance for most use cases                 |
| 5-10 rows       | Smooth scroll, larger initial render            |
| 20+ rows        | Costs more render time than it hides            |

`react-window` 2.x exposes `overscanCount` (default 3) ([react-window list props](https://github.com/bvaughn/react-window?tab=readme-ov-file#list)). MUI X exposes `rowBufferPx` and `columnBufferPx` in pixels ([MUI X virtualization](https://mui.com/x/react-data-grid/virtualization/)).

## Columns and rows

### Sorting

Client-side sorting is straightforward but blocks the main thread:

```ts title="Synchronous sort blocks the main thread" mark={3-5}
function sortRows(rows: Row[], sortKey: string, direction: "asc" | "desc") {
  return [...rows].sort((a, b) => {
    // 100K rows means ~1.5M comparisons: tens to hundreds of milliseconds
    const comparison = a[sortKey] > b[sortKey] ? 1 : a[sortKey] < b[sortKey] ? -1 : 0
    return direction === "asc" ? comparison : -comparison
  })
}
```

For large datasets, push the work into a Web Worker:

```ts title="Web Worker sort" collapse={1-8, 23-31}
// worker.ts
self.onmessage = (e) => {
  const { rows, sortKey, direction } = e.data
  const sorted = [...rows].sort((a, b) => {
    const comparison = a[sortKey] > b[sortKey] ? 1 : a[sortKey] < b[sortKey] ? -1 : 0
    return direction === "asc" ? comparison : -comparison
  })
  self.postMessage(sorted)
}

// main.ts
// postMessage copies the rows each way; for very large sets, keep the data inside the worker
const worker = new Worker(new URL("./worker.ts", import.meta.url), { type: "module" })

function sortAsync(rows: Row[], sortKey: string, direction: SortDirection): Promise<Row[]> {
  return new Promise((resolve) => {
    worker.onmessage = (e) => resolve(e.data)
    worker.postMessage({ rows, sortKey, direction })
  })
}

sortAsync(largeDataset, "name", "asc").then(setSortedRows)
```

**Server-side sorting** is required when the data does not fit in memory. The grid sends sort parameters; the server returns sorted pages.

### Frozen rows and columns

Pinning is two-dimensional. Pinned (a.k.a. frozen) columns keep identity columns and action columns visible during horizontal scroll; pinned rows keep the header and totals visible during vertical scroll. The fully general layout is a 3 × 3 grid of regions sharing scroll axes:

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Grid["Data Grid"]
        direction TB
        subgraph TopRow["Top Pinned Rows (sticky header + frozen rows)"]
            TL[TL: pinned-left x pinned-top]
            TC[TC: scroll-x x pinned-top]
            TR[TR: pinned-right x pinned-top]
        end
        subgraph MidRow["Scrollable Body"]
            ML[ML: pinned-left x scroll-y]
            MC[MC: scroll-x x scroll-y]
            MR[MR: pinned-right x scroll-y]
        end
        subgraph BotRow["Bottom Pinned Rows (totals / footer)"]
            BL[BL: pinned-left x pinned-bottom]
            BC[BC: scroll-x x pinned-bottom]
            BR[BR: pinned-right x pinned-bottom]
        end
    end

    TC <-->|"shared scrollLeft"| MC
    MC <-->|"shared scrollLeft"| BC
    ML <-->|"shared scrollTop"| MC
    MR <-->|"shared scrollTop"| MC
```

*Frozen rows and columns produce a nine-region layout sharing scrollLeft across the centre column and scrollTop across the middle row.*

With no pinned rows this collapses to three regions: pinned-left and pinned-right share `scrollTop` with the body.

Implementation requirements:

1. **Scroll sync.** Centre-column regions (TC, MC, BC) share `scrollLeft`; middle-row regions (ML, MC, MR) share `scrollTop`. The four corner regions are anchored to no scroll axis.
2. **Independent virtualization windows.** Each scrollable region runs its own visible-range calculator; the centre region runs both row and column virtualization.
3. **Shadow indicators.** Visual cues (drop shadows or 1 px borders) showing content beneath the pinned regions.
4. **Selection continuity.** Selection spans all nine regions; range selection has to walk across the seam without losing the anchor cell.
5. **Sticky positioning vs separate panes.** `position: sticky` cells inside one scroll container give the simplest focus model. Separate panes with synced scroll give more control over performance and overflow, at the cost of keeping them in step.

Practical defaults:

- Limit left-pinned width to 200-300 px (identity columns).
- Limit right-pinned width to 100-150 px (action buttons).
- Pin at most one or two top rows (header + filter row) and one bottom row (totals).
- Unpin responsively if pinned columns exceed ~60% of grid width.

### Row grouping and tree data

Row grouping turns flat data into a hierarchical view:

```ts title="Row grouping data structure"
interface GroupedRow {
  type: "group"
  groupKey: string
  groupValue: unknown
  children: (GroupedRow | DataRow)[]
  aggregates: Record<string, number>
  isExpanded: boolean
}

interface DataRow {
  type: "data"
  data: Record<string, unknown>
}

const grouped: GroupedRow = {
  type: "group",
  groupKey: "department",
  groupValue: "Engineering",
  isExpanded: true,
  aggregates: { salary: 2_500_000, headcount: 50 },
  children: [
    { type: "data", data: { name: "Alice", salary: 150_000 } },
    { type: "data", data: { name: "Bob", salary: 140_000 } },
  ],
}
```

Client-side grouping works for moderate datasets. Server-side row models (e.g. AG Grid Enterprise) fetch grouped data on demand — expanding a group triggers a request for its children.

## Cell editing

Choose two orthogonal axes: *trigger* and *commit boundary*.

| Trigger        | UX                          | Implementation                       |
| -------------- | --------------------------- | ------------------------------------ |
| Click-to-edit  | Click cell → editor appears | Replace cell renderer with input     |
| Double-click   | Double-click → editor       | Same, different trigger              |
| Always-editing | Cells are always inputs     | Higher memory, keyboard challenges   |
| Modal editing  | Click → popup form          | Separate form-state management       |

| Commit boundary    | When mutation fires                                           | Use when                                          |
| ------------------ | ------------------------------------------------------------- | ------------------------------------------------- |
| Cell-level commit  | Each cell on `Enter` / `Tab` / blur                           | Each field is independently valid; spreadsheets   |
| Row-level commit   | Whole row on row-leave or explicit "Save row"                 | Cross-field validation; ledger entries            |
| Full-form commit   | Whole grid on a save action                                   | Bulk imports, configuration sheets                |

The full lifecycle is a small state machine — getting it wrong is how you lose user edits:

```mermaid
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> Viewing: focus cell
    Viewing --> Viewing: arrow keys move focus
    Viewing --> Editing: F2, Enter, double-click or typing
    Editing --> Viewing: Escape, restore original
    Editing --> Validating: blur, Tab or Enter
    Validating --> Editing: invalid, show error
    Validating --> Pending: valid
    Pending --> Committed: server ack or local write
    Pending --> Reverted: server rejects
    Committed --> Viewing
    Reverted --> Viewing: restore and notify
```

*Edit-commit lifecycle: viewing, editing, validating, pending, then committed or reverted.*

```ts title="Inline cell-edit state" collapse={1-5, 18-25}
interface CellEditState {
  rowId: string
  columnId: string
  originalValue: unknown
  currentValue: unknown
  isValid: boolean
}

function handleCellEdit(rowId: string, colId: string) {
  setEditState({
    rowId,
    columnId: colId,
    originalValue: getCellValue(rowId, colId),
    currentValue: getCellValue(rowId, colId),
    isValid: true,
  })
}

function commitEdit() {
  if (!editState.isValid) return // stay in edit mode and show the error
  updateCell(editState.rowId, editState.columnId, editState.currentValue)
  setEditState(null)
}

function cancelEdit() {
  setEditState(null)
}
```

Keyboard conventions combine spreadsheet habits with the [WAI-ARIA Grid pattern](https://www.w3.org/WAI/ARIA/apg/patterns/grid/): `F2` enters edit mode on the focused cell, `Enter` commits and moves down, `Tab` commits and moves across, and `Escape` restores the original value.

## Accessibility

### ARIA grid pattern

The [WAI-ARIA Authoring Practices](https://www.w3.org/WAI/ARIA/apg/patterns/grid/) define the grid pattern for two-dimensional tabular widgets. Required structure:

```html title="ARIA grid structure"
<div role="grid" aria-label="Employee data" aria-rowcount="1000" aria-colcount="10">
  <div role="rowgroup">
    <div role="row" aria-rowindex="1">
      <div role="columnheader" aria-colindex="1" aria-sort="ascending">Name</div>
      <div role="columnheader" aria-colindex="2">Department</div>
    </div>
  </div>
  <div role="rowgroup">
    <div role="row" aria-rowindex="2">
      <div role="gridcell" aria-colindex="1">Alice</div>
      <div role="gridcell" aria-colindex="2">Engineering</div>
    </div>
  </div>
</div>
```

Critical attributes when virtualizing ([Grid and Table Properties](https://www.w3.org/WAI/ARIA/apg/practices/grid-and-table-properties/)):

- `aria-rowcount` / `aria-colcount` — total count for the entire dataset, not just rendered rows. Set to `-1` if unknown.
- `aria-rowindex` / `aria-colindex` — **1-based** position within the dataset; must be updated as virtualized rows scroll into view.
- `aria-sort` — `ascending`, `descending`, or `none` on the active sorted column header.
- `aria-selected` — for selectable cells or rows.

> [!WARNING]
> Missing or stale `aria-rowindex` values silently break screen-reader table navigation — it is one of the most common a11y bugs in virtualized grids ([Grid and Table Properties](https://www.w3.org/WAI/ARIA/apg/practices/grid-and-table-properties/)).

### Keyboard navigation

The Grid pattern expects the grid to be a single tab stop, managed with roving tabindex (exactly one cell in the tab sequence) or `aria-activedescendant`; arrow keys move focus inside the grid ([WAI-ARIA Grid pattern](https://www.w3.org/WAI/ARIA/apg/patterns/grid/)).

| Key             | Action                              |
| --------------- | ----------------------------------- |
| Arrow keys      | Move focus one cell in direction    |
| Home / End      | First / last cell in row            |
| Ctrl+Home / End | First / last cell in grid           |
| Page Up / Down  | Move focus by visible page height   |
| Ctrl+Space      | Select column                       |
| Shift+Space     | Select row                          |
| F2              | Enter edit mode                     |
| Escape          | Exit edit mode                      |

```ts title="Keyboard navigation handler" collapse={1-3, 25-35}
function handleKeyDown(e: KeyboardEvent, currentRow: number, currentCol: number) {
  switch (e.key) {
    case "ArrowRight":
      e.preventDefault()
      focusCell(currentRow, Math.min(currentCol + 1, colCount - 1))
      break
    case "ArrowLeft":
      e.preventDefault()
      focusCell(currentRow, Math.max(currentCol - 1, 0))
      break
    case "ArrowDown":
      e.preventDefault()
      focusCell(Math.min(currentRow + 1, rowCount - 1), currentCol)
      break
    case "ArrowUp":
      e.preventDefault()
      focusCell(Math.max(currentRow - 1, 0), currentCol)
      break
    case "Home":
      e.preventDefault()
      if (e.ctrlKey) {
        focusCell(0, 0)
      } else {
        focusCell(currentRow, 0)
      }
      break
    // ...
  }
}
```

### Screen readers

Virtualization creates three problems:

1. **Rows that do not exist yet.** Screen readers cannot read a cell that has not been rendered. Maintain accurate `aria-rowcount`, and use `aria-rowindex` so the user knows where they are in the dataset.
2. **Focus management on swap.** When the row pool recycles, focus must move to the newly rendered cell at the same index, not stay attached to a node that is about to disappear.
3. **Live regions for status.** Use a polite `aria-live` region for sort, filter, and pagination announcements.

```html title="Status announcements"
<div aria-live="polite" aria-atomic="true" class="sr-only">
  Sorted by Name, ascending. Showing 1 to 50 of 1,000 rows.
</div>
```

Canvas-based grids are the worst offenders here: by default the canvas content is invisible to assistive tech, so the app has to expose a separate accessible representation.

## Performance

### Memoization

React grids benefit heavily from memoization:

```ts title="Memoizing row components" collapse={1-5, 18-25}
// Without memoization: every row re-renders on any state change
const Row = ({ data, columns }) => (
  <tr>
    {columns.map((col) => (
      <td key={col.id}>{data[col.field]}</td>
    ))}
  </tr>
)

// With memoization: rows only re-render when their data changes
const MemoRow = React.memo(
  ({ data, columns }) => (
    <tr>
      {columns.map((col) => (
        <td key={col.id}>{data[col.field]}</td>
      ))}
    </tr>
  ),
  (prev, next) => prev.data === next.data && prev.columns === next.columns,
)
```

Common memoization defeats:

- New objects passed as props (`style={{ margin: 10 }}`) — reference identity changes each render.
- Inline callbacks (`onClick={() => handleClick(id)}`) — defeat `React.memo`.
- Unstable column definitions — define columns outside the component or memoize them.

[React Compiler](https://react.dev/blog/2025/10/07/react-compiler-1) inserts much of this memoization at build time. Profile either way: it cannot make an expensive cell renderer cheap.

### Batching updates

Multiple rapid updates should batch into a single render:

```ts title="Batching cell updates"
// React 18+ already batches these into 1 render, but runs N updaters (and N copies).
// Updates arriving in separate tasks (e.g. socket messages) can still render once each.
updates.forEach((update) => {
  setData((prev) => updateCell(prev, update))
})

// Better: one updater
setData((prev) => {
  let next = prev
  updates.forEach((update) => {
    next = updateCell(next, update)
  })
  return next
})
```

For real-time data (WebSocket feeds, market data), buffer updates and flush them on `requestAnimationFrame`. This is the standard rAF-coalescing pattern: callbacks queued during a frame run before the next paint, so flushing once per frame guarantees the work aligns with the display refresh ([web.dev: Jank busting](https://web.dev/articles/speed-rendering)).

```ts title="rAF-batched updates" collapse={1-5, 18-26}
const updateBuffer: Update[] = []
let rafScheduled = false

function queueUpdate(update: Update) {
  updateBuffer.push(update)
  if (!rafScheduled) {
    rafScheduled = true
    requestAnimationFrame(flushUpdates)
  }
}

function flushUpdates() {
  rafScheduled = false
  if (updateBuffer.length > 0) {
    const batch = updateBuffer.splice(0) // drain outside the updater, which must stay pure
    setData((prev) => applyUpdates(prev, batch))
  }
}
```

### Paint cost: transform, containment, `content-visibility`

Frame cost is dominated by style, layout, and paint — not script. Three CSS-level levers move the needle:

1. **Composite-only positioning.** Move rows with `transform: translate3d(0, ${y}px, 0)` (and `will-change: transform` while a scroll is in flight). The transform stays on the compositor thread; switching to `top` forces layout for every row that moves ([web.dev: Stick to compositor-only properties](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count)).
2. **CSS containment per row.** `contain: layout paint` on the row element tells the engine the subtree's layout and paint do not affect the rest of the document, letting it skip large chunks of the render pipeline when a single cell changes ([CSS Containment Module Level 2](https://www.w3.org/TR/css-contain-2/)).
3. **`content-visibility: auto` for off-viewport sub-trees.** Combined with `contain-intrinsic-size`, the browser skips style, layout, and paint for elements outside the viewport while keeping them in the accessibility tree and find-in-page index ([web.dev: `content-visibility`](https://web.dev/articles/content-visibility), Baseline since 2025). In an already virtualized grid the gain is limited to the overscan rows; it matters more for large non-virtualized sections.

```css title="Per-row containment for a virtualized grid"
.grid-row {
  position: absolute;
  inset-inline: 0;
  height: var(--row-h, 32px);
  transform: translate3d(0, var(--row-y), 0);
  contain: layout paint;
  content-visibility: auto;
  contain-intrinsic-size: auto var(--row-h, 32px);
}
```

> [!CAUTION]
> `content-visibility: auto` skips style and layout for off-screen content. Calling geometry APIs such as `getBoundingClientRect` on elements inside a skipped subtree still returns correct values, but forces the rendering work you were trying to avoid; `IntersectionObserver` treats skipped contents as never intersecting and `ResizeObserver` sees no size changes in them ([CSS Containment Level 2](https://www.w3.org/TR/css-contain-2/)). Use `contentvisibilityautostatechange` if you need a callback when a row becomes relevant.

### Memory

Large grids consume memory in multiple ways:

| Source           | Mitigation                            |
| ---------------- | ------------------------------------- |
| Row data         | Paginate or virtualize data fetching  |
| Height cache     | Use a `Map` with bounded eviction     |
| Event listeners  | Share handlers via event delegation   |
| Undo history     | Limit depth, compress states          |

For grids with 100K+ rows:

- Push filtering and sorting to the server — do not load all rows.
- Fetch rows lazily as they enter the viewport (cursor-based pagination).
- Treat the client cache as a sliding window, not an indefinite store.

## Clipboard: copy and paste

Excel-style copy/paste inside a custom widget means intercepting the native `copy`, `cut`, and `paste` events while the grid owns focus. The grid serializes its current selection (or active cell) into the clipboard payload and parses incoming text — typically TSV — back into a transactional update.

| Concern              | Implementation                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Wire format          | Tab-separated columns, newline-separated rows — the de-facto Excel interchange format. Add `text/html` for rich paste. |
| Cell coercion        | Run pasted strings through the same value parsers used for editing; reject and surface invalid cells per cell.         |
| Range vs row paste   | Paste either anchors at the active cell (overflow ignored) or fills the current selected range (clamped or repeated).  |
| Permissions          | The async `Clipboard API` requires a user gesture and `clipboard-write` / `clipboard-read` permissions in some browsers ([MDN: Clipboard API](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard_API)). |
| Accessibility        | Hook the native `copy`, `cut` and `paste` events rather than only key combinations, so menu and assistive-tech commands work too. |

AG Grid documents this surface explicitly (an Enterprise feature): `processCellForClipboard` and `processDataFromClipboard` hook the serialization and the inverse parse, while `cellSelection` enables the Excel-compatible TSV copy of a range ([AG Grid Clipboard](https://www.ag-grid.com/javascript-data-grid/clipboard/)). Canvas grids have no native text selection to copy from and commonly focus a hidden `<textarea>` to receive clipboard events.

## Undo and redo

Inline editing without undo is a footgun. The minimum viable model is two stacks of *commands*, not snapshots:

```ts title="Command-based undo/redo"
type EditCommand = {
  apply: () => void
  invert: () => void
  label: string
}

const undo: EditCommand[] = []
const redo: EditCommand[] = []

function dispatch(cmd: EditCommand) {
  cmd.apply()
  undo.push(cmd)
  redo.length = 0
}

function undoOnce() {
  const cmd = undo.pop()
  if (!cmd) return
  cmd.invert()
  redo.push(cmd)
}

function redoOnce() {
  const cmd = redo.pop()
  if (!cmd) return
  cmd.apply()
  undo.push(cmd)
}
```

Rules that matter:

- **Cap depth.** Bound the stack to keep memory in check; AG Grid defaults `undoRedoCellEditingLimit` to 10 ([AG Grid Undo / Redo Edits](https://www.ag-grid.com/javascript-data-grid/undo-redo-edits/)).
- **Clear on order changes.** Sort, filter, group, and column-reorder operations invalidate row indices and must clear both stacks (or remap them) — AG Grid clears them.
- **Coalesce paste batches.** A single paste of *N* cells should be one undo entry, not *N*. Use a transaction wrapper that records one composite command.
- **Server-side editing.** When mutations go through `cellEditRequest` (read-only data), the grid is *not* the source of truth — the server is. Local undo must trigger a compensating server call, not just flip a local cache.
- **Ctrl+Z bindings only inside the grid.** Capture undo/redo only while focus is inside the grid; release to the browser otherwise so users do not lose form text outside the grid.

## Canvas and streaming in practice

### Canvas in Google Docs and Sheets

Google Docs moved its document rendering from DOM to canvas in 2021 to improve performance and make output consistent across platforms ([Workspace Updates](https://workspaceupdates.googleblog.com/2021/05/Google-Docs-Canvas-Based-Rendering-Update.html)). Google Sheets also renders its content on canvas ([The New Stack](https://thenewstack.io/google-docs-switches-to-canvas-rendering-sidelining-the-dom)).

Google's announcement says supported screen readers, braille devices and magnification were not affected, without describing how. A canvas grid has to build that layer itself, along with its own find dialog (native browser search does not see canvas content) and clipboard handling from the data model.

### Streaming market data with AG Grid

Live price grids map well onto AG Grid's row models:

- The viewport row model tells the server exactly which rows are visible, so it can stream updates for those rows only.
- Custom cell renderers handle conditional formatting (red and green ticks).
- Hundreds of updates a second can be batched with async transactions (`applyTransactionAsync`, flushed every 50 ms by default) instead of one DOM update per tick ([High-frequency updates](https://www.ag-grid.com/javascript-data-grid/data-update-high-frequency/)).

Dozens of continuously updating columns stay manageable because only visible cells touch the DOM and aggregation can stay on the server.

## Takeaways

1. **Virtualize both axes past a few hundred rows.** A 20-column grid passes Lighthouse's classic 1,400-node threshold at about 70 rows.
2. **Match the row model to scale and delivery mode.** Pagination, infinite scroll and streaming have different backpressure stories.
3. **Treat pinning and editing as state problems.** Selection and focus have to cross pinned regions; every edit needs a path for cancel, validation failure and server rejection.
4. **Budget for accessibility, clipboard and undo.** Virtualization breaks default screen-reader behavior, and power users judge the grid by copy, paste and undo.
5. **Canvas is a last resort.** The throughput is real, and so are the accessibility, find-in-page, clipboard and input-method costs. Reach for it when measurement, not intuition, says you must.

## References

- [WAI-ARIA Grid Pattern](https://www.w3.org/WAI/ARIA/apg/patterns/grid/) — definitive accessibility specification for data grids.
- [WAI-ARIA Grid and Table Properties](https://www.w3.org/WAI/ARIA/apg/practices/grid-and-table-properties/) — `aria-rowcount`, `aria-rowindex`, virtualization rules.
- [TanStack Table — Migrating to v9](https://tanstack.com/table/latest/docs/framework/react/guide/migrating) — `useTable`, `tableFeatures`, tree-shaking.
- [TanStack Table v8 — Migrating to v8](https://tanstack.com/table/v8/docs/guide/migrating) — headless rewrite rationale and API.
- [TanStack Virtual — `Virtualizer` API](https://tanstack.com/virtual/latest/docs/api/virtualizer) — `measureElement`, `ResizeObserver`-driven dynamic sizing, transform positioning.
- [AG Grid Row Models](https://www.ag-grid.com/javascript-data-grid/row-models/) — client-side, infinite, server-side, and viewport row models.
- [AG Grid Clipboard](https://www.ag-grid.com/javascript-data-grid/clipboard/) — `processCellForClipboard`, `processDataFromClipboard`, range copy.
- [AG Grid Undo / Redo Edits](https://www.ag-grid.com/javascript-data-grid/undo-redo-edits/) — `undoRedoCellEditing`, stack-clear semantics on sort/filter.
- [AG Grid Bundle Size guidance](https://www.ag-grid.com/blog/minimising-bundle-size/) — module-based imports for production bundles.
- [MUI X DataGrid Virtualization](https://mui.com/x/react-data-grid/virtualization/) — `rowBufferPx`, `columnBufferPx`, Community-tier 100-row cap.
- [react-window](https://github.com/bvaughn/react-window) — lightweight virtualization library by Brian Vaughn.
- [web.dev: Virtualize Long Lists](https://web.dev/articles/virtualize-long-lists-react-window/) — Google's guide to windowing with `react-window` (uses the 1.x API).
- [web.dev: `content-visibility`](https://web.dev/articles/content-visibility) — skip rendering work for off-screen sub-trees.
- [web.dev: Stick to compositor-only properties](https://web.dev/articles/stick-to-compositor-only-properties-and-manage-layer-count) — why `transform` beats `top` for moving rows.
- [W3C CSS Containment Module Level 2](https://www.w3.org/TR/css-contain-2/) — `contain` and `content-visibility` semantics.
- [web.dev: DOM size and interactivity](https://web.dev/articles/dom-size-and-interactivity) — how DOM size impacts INP.
- [Chrome Lighthouse: Avoid an Excessive DOM Size](https://developer.chrome.com/docs/lighthouse/performance/dom-size) — concrete thresholds (800/1,400 nodes).
- [web.dev: RAIL](https://web.dev/articles/rail) — frame budget and perceived-latency targets.
- [web.dev: Jank busting for better rendering performance](https://web.dev/articles/speed-rendering) — `requestAnimationFrame` and rendering pipeline.
- [MDN: Clipboard API](https://developer.mozilla.org/en-US/docs/Web/API/Clipboard_API) — async clipboard reads/writes, permissions model.
- [Google Workspace Updates: Canvas-based rendering for Docs](https://workspaceupdates.googleblog.com/2021/05/Google-Docs-Canvas-Based-Rendering-Update.html) — official announcement of the DOM → canvas migration.
- [Glide Data Grid](https://github.com/glideapps/glide-data-grid) — open-source canvas grid for React.
- [The New Stack: Google Docs switches to canvas rendering](https://thenewstack.io/google-docs-switches-to-canvas-rendering-sidelining-the-dom).
- [MDN: ARIA grid role](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Roles/grid_role) — role reference.
