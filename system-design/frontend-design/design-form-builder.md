---
title: Design a Form Builder
description: "Schema-driven form generation with JSON Schema and TypeScript-first validators, the state, validation, conditional, and persistence patterns behind production form builders, and how Typeform, Form.io, JSON Forms, and the React Hook Form + Zod stack actually compose."
date: 2026-08-04
lastVerified: 2027-01-02
tags: [frontend, "system-design", architecture, react, typescript, accessibility]
---
# Design a Form Builder

A form builder is a schema-driven UI compiler: a declarative description of fields, types, validation, and conditional logic is consumed at runtime by a renderer that mounts components, manages state, validates input, and persists drafts. This article is for senior frontend and platform engineers shipping form-heavy products — internal tools, low-code platforms, application flows, surveys — where forms grow into the hundreds of fields, span multiple steps, depend on each other, and have to stay usable on flaky networks and assistive tech. It covers the schema, runtime, validation, persistence, and accessibility layers, the trade-offs between the dominant stacks, and the patterns Typeform, [Form.io][formio-os], [JSON Forms][jsonforms-arch], and the React Hook Form + Zod ecosystem use under the hood.

```mermaid
%% Diagram: Form builder architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Builder["Authoring (build time)"]
        Schema["Schema<br/>JSON Schema / Zod"]
        UISchema["UI hints<br/>widget + layout"]
        Logic["Logic rules<br/>conditions + jumps"]
    end

    subgraph Runtime["Runtime (in browser)"]
        Registry["Component<br/>registry"]
        Renderer["Schema<br/>renderer"]
        State["Form state<br/>(uncontrolled + subscriptions)"]
        Validator["Validation engine<br/>sync / async / cross-field"]
    end

    subgraph Storage["Persistence"]
        Draft["Draft store<br/>IndexedDB"]
        Submit["Submission API<br/>backend"]
    end

    Schema --> Renderer
    UISchema --> Renderer
    Logic --> Renderer
    Registry --> Renderer
    Renderer --> State
    State --> Validator
    Validator -->|errors| State
    State --> Draft
    State --> Submit
```

*Form builder architecture: schemas at build time, a renderer + state + validator at runtime, and a persistence layer for drafts and submissions.*
## Mental model

A form builder cleanly separates **what** (the schema) from **how** (the renderer):

1. **Schema layer.** A declarative description of fields, types, validation rules, and inter-field logic. The two dominant shapes are [JSON Schema][json-schema-spec] (data-portable, language-agnostic) and TypeScript-first schemas like [Zod][zod-api], [TypeBox][typebox-repo], or Valibot (type-inferring, JS-only).
2. **Runtime layer.** A component registry maps field types to UI components; a renderer walks the schema and mounts them; a state manager holds values, dirty state, and errors; a validation engine runs sync, async, and cross-field rules.
3. **Persistence layer.** Drafts auto-save into client-side storage (typically [IndexedDB][mdn-storage-quotas]); on submit, the validated payload goes to the backend and the draft is cleared.

The architectural decisions you make at each layer compound:

| Decision          | Options                                | Trade-off                                            |
| ----------------- | -------------------------------------- | ---------------------------------------------------- |
| Schema format     | JSON Schema vs Zod/TypeBox vs custom DSL | Cross-platform portability vs type-inference ergonomics |
| State approach    | Controlled vs uncontrolled             | Re-render granularity vs direct DOM ergonomics       |
| Validation timing | onChange vs onBlur vs onSubmit         | Responsiveness vs main-thread cost                   |
| Field rendering   | Eager vs section-lazy vs virtualized   | Implementation simplicity vs scale                   |

The rest of this article is the reasoning behind each axis.

## Designer and runtime: two halves of the same system

A "form builder" is two cooperating apps that share one contract — the schema document. The **designer** is an authoring app (drag-and-drop palette, canvas, field inspector, live preview) used by form authors; the **runtime** is the renderer end-users actually fill in. Both Form.io and JotForm ship this split commercially, and JSON Forms' core covers only the runtime half on the assumption you bring your own designer (its [editor](https://github.com/eclipsesource/jsonforms-editor) is an unmaintained proof of concept).

```mermaid
%% Diagram: Designer and runtime architecture
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Designer["Designer (authoring app)"]
        Palette["Field palette"]
        Canvas["Canvas + live preview"]
        Inspector["Field inspector<br/>(props, validation, logic)"]
    end

    subgraph Store["Schema store (versioned)"]
        SchemaDoc["fields + validation<br/>+ UI hints + logic<br/>+ schemaVersion"]
        History["Version history"]
    end

    subgraph Runtime["Runtime (end-user form)"]
        Renderer["Schema renderer<br/>(same engine as preview)"]
        State["Form state + validators"]
        API["Submission API"]
    end

    Palette -->|drag onto| Canvas
    Canvas -->|select field| Inspector
    Inspector -->|edit props| Canvas
    Canvas -->|emit| SchemaDoc
    SchemaDoc --> History
    SchemaDoc -.live preview.-> Renderer
    SchemaDoc -->|fetch by id+version| Renderer
    Renderer --> State
    State --> API
```

*Designer and runtime: the same renderer powers preview inside the designer and the live form, with a versioned schema store as the contract between them.*
Three rules keep this split honest:

1. **The same renderer powers preview and runtime.** If the designer's preview uses a different code path than the live form, authors will ship forms that look fine in preview and break in production.
2. **The schema is versioned and the version travels with submissions and drafts.** A form referenced by id alone drifts between authoring sessions; a form referenced by `(id, version)` is reproducible.
3. **The schema is the contract.** Anything the designer can express must be representable in the schema document, and anything the runtime can render must be present there — no implicit per-field code paths.

> [!IMPORTANT]
> The designer is the easy half to under-design. Treat the schema document as a public API: every change is a versioned migration, and the designer's "advanced" panel must round-trip cleanly to JSON or else authors will lose work.

## Why forms are non-trivial

Forms look like a thin UI problem and turn out to be a state-machine problem with strong UX, a11y, and persistence requirements layered on top. The non-obvious parts are the ones that decide whether a 200-field application form ships:

- **Field visibility is a function of other fields.** Conditional rendering and cascading dropdowns mean the form's shape changes mid-edit; stale dependent values silently corrupt submissions.
- **Validation rules cross field boundaries.** Cross-field constraints (`endDate > startDate`, "venue required if in-person") cannot live inside a single field's validator.
- **The performance budget is harsh.** A 60 Hz frame is a [16.67 ms wall][web-dev-rail], and the [RAIL model][web-dev-rail] asks for input to be processed within ~50 ms so the response is visible within 100 ms. A naive controlled form re-rendering 100 components per keystroke will miss it on a mid-tier mobile device.
- **Users expect autosave.** Losing a half-filled application is a worse failure than rejecting the submission. Production forms persist drafts behind the scenes.
- **Assistive tech matters.** Validation errors that are visually obvious are invisible to a screen reader without [ARIA live regions][mdn-live-regions], and dynamically appearing fields disrupt focus order.

### Browser constraints to budget against

| Constraint                              | Impact on a form                                | Mitigation                                          |
| --------------------------------------- | ----------------------------------------------- | --------------------------------------------------- |
| 16.67 ms frame budget at 60 Hz          | Sync validation on every keystroke can stall input | Debounce, defer to `onBlur`, or use Web Workers[^web-workers] |
| 50 ms long-task threshold[^long-tasks]  | Synchronous re-renders show up as long tasks    | Subscriptions, memoization, virtualization          |
| `localStorage` ~5 MiB per origin[^mdn-quotas] | Limits draft storage for non-trivial forms      | Use IndexedDB (browser-quota-managed)               |
| Re-render cost                          | Sluggish typing on large controlled forms       | Uncontrolled inputs or subscription-based selectors |

### Scale tiers

The right architecture changes with form size; these are the rough bands I plan against:

| Tier   | Fields | Nested depth | Conditional rules | What it takes |
| ------ | ------ | ------------ | ----------------- | ------------- |
| Small  | < 50   | 1–2 levels   | < 10              | Any of the stacks below. Optimize for developer ergonomics |
| Medium | 50–200 | 3–4 levels   | 10–50             | Subscription-based state, section-level lazy loading, per-field validation triggers. Profile before virtualizing |
| Large  | > 200  | 5+ levels    | > 50              | Virtualization, isolated field components, aggressive memoization, input latency tracked as a service-level indicator next to INP |

Tax software, insurance applications, and enterprise workflow forms sit firmly in the "large" band.

## Schema to mounted form: the rendering pipeline

Independent of the schema flavor, every renderer follows the same compile-then-mount pipeline. Understanding the steps is what lets you debug "why is my field blank on first paint" or "why is my conditional rule one keystroke behind":

```mermaid
%% Diagram: Schema to mounted form pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Schema["Schema document"] --> Parse["Parse + normalize<br/>(coerce shapes, defaults)"]
    Parse --> Resolve["Resolve $ref / inheritance"]
    Resolve --> Tree["Internal field tree"]
    Tree --> Walk["Walk tree"]
    Walk --> Lookup["Lookup component<br/>in registry by type"]
    Lookup --> Mount["Mount component"]
    Mount --> Wire["Wire state subscription<br/>+ field validator"]
    Wire --> Ready["Form ready"]
    Schema --> Compile["Compile validators<br/>(AJV / Zod / Yup)"]
    Compile --> Wire
    Schema --> Logic["Build conditional<br/>dependency graph"]
    Logic --> Wire
```

*Schema to mounted form: parse → normalize → tree → registry lookup → mount → wire state and validators; conditional rules build a dependency graph in parallel.*
The renderer's job is small but precise:

1. **Parse + normalize** — coerce shorthand to canonical form; apply defaults; collect `required`/`enum`/`title` per field.
2. **Resolve `$ref` and inheritance** — JSON Schema `$ref` and Zod composition both produce a flattened tree.
3. **Build the internal field tree** — the runtime walks this, not the original document.
4. **Compile validators** — once at mount, not per keystroke. AJV ships a code generator that compiles a schema to a closed-over function; Zod builds the parser tree at definition time.
5. **Build the conditional dependency graph** — see the [conditional engine section](#conditional-engine).
6. **Walk and mount** — for each node, look up the component in the registry and mount with state subscription and validator wiring.

Knowing this pipeline determines where to do the work: **schema-changing** ops (loading a draft against a new version, hot-swapping a layout) need a re-parse; **value-changing** ops do not — they just need a re-render of the subscribed slices.

## Schema layer: three viable shapes

### Path 1 — JSON Schema + UI Schema

```mermaid
%% Diagram: JSON Schema rendering pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    JS["JSON Schema<br/>(data shape + constraints)"] --> Validator["AJV / ajv-formats<br/>(runtime validator)"]
    JS --> Renderer["Renderer<br/>(JSON Forms / RJSF)"]
    UI["UI Schema<br/>(widgets + layout hints)"] --> Renderer
    Renderer --> Form["Rendered Form"]
    Form --> Data["Form Data"]
    Data --> Validator
    Validator -->|errors| Form
```

*JSON Schema rendering pipeline: schema + UI schema feed the renderer; the same schema validates submissions.*
[JSON Schema][json-schema-spec] (current dialect 2020-12; [`if`/`then`/`else`][json-schema-conditionals] arrived in Draft 7) defines the data shape and constraints in a portable JSON document. A separate **UI Schema** supplies rendering hints such as widgets, layout and field order; JSON Forms and react-jsonschema-form (RJSF) each have their own format, and the example below uses RJSF's. The renderer walks both and mounts components from a registry, and [AJV][ajv] validates the same schema on the server. Mind the dialect: Ajv's default export implements draft-07, and 2020-12 needs `ajv/dist/2020`.

```typescript title="schema-example.ts" collapse={1-2}
import type { JSONSchema7 } from "json-schema"

const schema: JSONSchema7 = {
  type: "object",
  required: ["email", "role"],
  properties: {
    email: { type: "string", format: "email", title: "Email Address" },
    role: { type: "string", enum: ["admin", "user", "guest"], title: "Role" },
    // checkboxes need a closed set of unique values
    permissions: {
      type: "array",
      items: { type: "string", enum: ["read", "write"] },
      uniqueItems: true,
      title: "Permissions",
    },
  },
}

const uiSchema = {
  email: { "ui:autofocus": true },
  role: { "ui:widget": "radio" },
  permissions: { "ui:widget": "checkboxes" },
}
```

**Best for**

- Forms whose definition is shared across systems (server, client, mobile, validators).
- Backend-generated forms where the server owns the schema and the client only renders.
- API-driven flows where the form is materialized from an OpenAPI spec.

**Trade-offs**

- ✅ Schema is data — it can be stored, versioned, diffed, and shared with non-JS validators.
- ✅ AJV is one of the fastest validators on Node and the browser; the [JSON Schema test suite][json-schema-tests] gives you confidence the rules behave the same everywhere.
- ❌ The UI Schema adds a parallel structure to maintain.
- ❌ Conditional logic in JSON Schema is verbose: nested `if`/`then`/`else`/`allOf` quickly out-grows what a non-author can read.

In production, [JSON Forms][jsonforms-arch] and [react-jsonschema-form][rjsf] are the two dominant stacks; both compose a JSON Schema + UI Schema with a pluggable renderer set (Material UI, Vuetify, Vanilla, …).

### Path 2 — TypeScript-first schema (Zod, TypeBox, Valibot)

```mermaid
%% Diagram: TypeScript-first schema pipeline
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    TS["TypeScript schema<br/>(Zod / TypeBox / Valibot)"] --> Types["Inferred types<br/>(z.infer&lt;typeof S&gt;)"]
    TS --> Validator["Runtime parser/validator"]
    Types --> Form["Type-safe form<br/>(RHF + zodResolver)"]
    Form --> Validator
    Validator -->|ZodError| Form
    Types -.shared.-> ServerHandler["Server handler<br/>(tRPC / Next.js / Remix)"]
    Validator -.shared.-> ServerHandler
```

*TypeScript-first pipeline: one schema, inferred types, and shared client/server validation.*
Define the schema in TypeScript with [Zod][zod-api], TypeBox, or Valibot. Types are inferred from the schema (`z.infer<typeof S>`), so write-once gives you both compile-time types and runtime validation, and the same schema can run on the server via [tRPC][trpc] or Remix/Next route handlers.

```typescript title="zod-schema.ts" collapse={1-3}
import { z } from "zod"

// Zod 4 prefers z.email(); z.string().email() still works but is deprecated
const userSchema = z
  .object({
    email: z.email("Invalid email format"),
    age: z.number().min(18, "Must be 18 or older"),
    role: z.enum(["admin", "user", "guest"]),
  })
  .refine((data) => data.role !== "admin" || data.age >= 21, {
    message: "Admins must be 21+",
    path: ["age"],
  })

type User = z.infer<typeof userSchema>

// Async refinements require parseAsync / safeParseAsync
const uniqueEmailSchema = z
  .email()
  .refine(
    async (email) => {
      const exists = await checkEmailExists(email)
      return !exists
    },
    { message: "Email already registered" },
  )
```

**Best for**

- TypeScript-heavy codebases where the type and the validator should not drift apart.
- Validation logic that is more readable as code than as nested JSON.
- React Hook Form via [`@hookform/resolvers/zod`][zod-resolver].

**Trade-offs**

- ✅ Single source of truth for types and runtime checks; `z.infer` removes the chance of drift.
- ✅ Async refinements, transforms, and coercion read naturally as TypeScript.
- ❌ Not portable to non-JS backends. If your Java or Go server has to validate the same payload, you either re-encode the rules or convert the schema (Zod 4 has built-in `z.toJSONSchema()`; the older `zod-to-json-schema` library is no longer maintained). Conversion is lossy: custom `refine` and `superRefine` rules have no JSON Schema equivalent and are silently left out.
- ❌ The schema is code, so it cannot be edited by non-developers in a database row the way JSON Schema can.

### Path 3 — Form state machine (XState)

```mermaid
%% Diagram: Multi-step wizard state machine
%% Type: state
%%{init: {'htmlLabels': false}}%%
stateDiagram-v2
    [*] --> step1
    step1 --> step2: NEXT [step 1 valid]
    step2 --> step1: BACK
    step2 --> submitting: NEXT [step 2 valid]
    submitting --> success: done
    submitting --> error: failed
    error --> submitting: RETRY
    success --> [*]
```

*Wizard state machine: states encode steps, guards encode validation, and submitting handles async with explicit retry.*
For multi-step wizards with branching, conditional skip-logic, and async submissions, model the form itself as a finite state machine with [XState][xstate]. Each step is a state, transitions are gated by guards, and the machine's context accumulates form data.

```typescript title="form-machine.ts" collapse={1-5, 45-60}
import { createMachine, assign } from "xstate"

type FormContext = {
  step1Data: { name: string } | null
  step2Data: { email: string } | null
  errors: Record<string, string>
}

// Guards, setError and the submitForm actor are supplied with formMachine.provide()
const formMachine = createMachine({
  id: "formWizard",
  initial: "step1",
  context: {
    step1Data: null,
    step2Data: null,
    errors: {},
  } as FormContext,
  states: {
    step1: {
      on: {
        NEXT: {
          target: "step2",
          guard: "isStep1Valid",
          actions: assign({ step1Data: ({ event }) => event.data }), // XState v5 signature
        },
      },
    },
    step2: {
      on: {
        NEXT: {
          target: "submitting",
          guard: "isStep2Valid",
          actions: assign({ step2Data: ({ event }) => event.data }),
        },
        BACK: "step1",
      },
    },
    submitting: {
      invoke: {
        src: "submitForm",
        input: ({ context }) => context,
        onDone: "success",
        onError: { target: "error", actions: "setError" },
      },
    },
    success: { type: "final" },
    error: { on: { RETRY: "submitting" } },
  },
})
```

**Best for**

- Multi-step wizards with non-linear branching (insurance quotes, KYC flows, checkouts).
- Forms with strict ordering rules ("you cannot reach review without completing step 3").
- Audit trails — the state graph is the spec.

**Trade-offs**

- ✅ Impossible transitions are ruled out by the state graph, with guards checking conditions at runtime.
- ✅ Async work (submission, I/O) sits inside `invoke` blocks with explicit `onDone`/`onError`.
- ❌ Two systems to maintain — the state machine and a per-step form library.
- ❌ Overkill for single-page forms.

### Decision matrix

| Factor             | JSON Schema                  | Zod / TypeBox / Valibot | XState              |
| ------------------ | ---------------------------- | ----------------------- | ------------------- |
| Type safety        | Medium (with inference libs) | Native                  | Medium              |
| Portability        | High (cross-platform)        | Low (JS/TS only)        | Low                 |
| Complex validation | Verbose (nested `if`/`then`) | Natural in code         | Via guards/services |
| Multi-step flows   | Manual                       | Manual                  | Built-in            |
| Learning curve     | Low                          | Low                     | Medium              |
| Best for           | API-driven / cross-language  | TS-first product apps   | Wizards / workflows |

In practice, the two patterns I see most often in 2026 codebases are **JSON Schema + JSON Forms / RJSF** for low-code or backend-generated forms, and **React Hook Form + Zod** for product-feature forms. XState is the right answer when the wizard graph itself is the product surface.

## State management

### Controlled vs uncontrolled

Every form-state library lives somewhere on the controlled–uncontrolled axis. The decision affects every render:

```typescript title="controlled.tsx"
const [value, setValue] = useState("");
<input value={value} onChange={(e) => setValue(e.target.value)} />;
```

- ✅ React owns the source of truth; derived values are easy.
- ❌ Every keystroke is a state update and a render. With naive composition, that render fans out to siblings.

```typescript title="uncontrolled.tsx" collapse={1-2}
import { useForm } from "react-hook-form";

const { register, handleSubmit } = useForm();
<input {...register("email")} />;
```

- ✅ The DOM holds the value; React reads on demand. Re-renders only happen on subscribed state.
- ✅ Better default scaling for large forms.
- ❌ Less direct control of intermediate values; integrating fully-controlled UI components requires `Controller` or `useController`[^rhf-controller].

The exact numbers below are illustrative — they depend heavily on the component tree, memoization, and React concurrent features — but the relative ordering is consistent across benchmarks I have run:

| Approach               | Re-renders per keystroke | Order of magnitude |
| ---------------------- | ------------------------ | ------------------ |
| Controlled (naive)     | All field components     | Slowest            |
| Controlled (memoized + selector) | One subscriber          | Fast              |
| Uncontrolled (RHF `register`)    | Zero (DOM holds value)  | Fastest            |

> [!TIP]
> Profile before optimizing. On a small form, the controlled path is often fast enough and easier to reason about; reach for uncontrolled state when a real-user-monitoring report or React Profiler shows the cost.

### Subscription-based updates

React Hook Form wraps form state in a Proxy and lets components subscribe only to the slices they read. The mechanism is documented in the [React Hook Form `formState` reference][rhf-formstate]: properties like `isDirty` and `errors` are tracked when you destructure them; never-read properties never re-trigger. React Final Form reaches a similar result with explicit `subscription` objects.

```typescript title="subscriptions.tsx" collapse={1-3}
import { useFormState, useWatch } from "react-hook-form"

// Reading isDirty and isValid is what subscribes this component to them
const { isDirty, isValid } = useFormState({ control })

const email = useWatch({ control, name: "email" })
```

This is structurally similar to selectors in Zustand or GraphQL field selection: the consumer declares what it cares about, and the framework only signals when that slice changes. It is the single biggest reason React Hook Form scales better than Formik on large forms — Formik's render-on-every-state-change default puts a controlled re-render on every keystroke unless you reach for `<FastField>`.

### Field-level vs form-level state

| Approach    | State lives in                   | Re-render scope | Use case        |
| ----------- | -------------------------------- | --------------- | --------------- |
| Form-level  | Single store / context           | Entire form     | Small forms     |
| Field-level | Per-field hook                   | One field       | Large forms     |
| Hybrid      | Form-level state + subscriptions | Subscribed only | Production apps |

Default to form-level state because it is the simplest mental model. Move to subscriptions or field-level state when profiling shows render cascades — typically past 50 fields or when you start computing values from the entire form on every keystroke.

### State dimensions every form library tracks

Form state is not just `{ values, errors }`. The libraries that scale expose much the same handful of orthogonal flags so the UI can answer "should I show the error yet?" without lying. The names below are generic; React Hook Form spells them `isDirty`/`dirtyFields`, `touchedFields`, `isSubmitting`, `submitCount`, `isValidating`[^rhf-formstate] and has no `visited` flag (Final Form does). Other libraries differ in spelling and coverage:

| Flag           | Becomes true when                              | Used to drive                            |
| -------------- | ---------------------------------------------- | ---------------------------------------- |
| `dirty`        | Value differs from the initial value           | Disable submit for unchanged forms; "unsaved changes" warnings |
| `touched`      | Field has lost focus at least once             | Suppress error display until first blur  |
| `visited`      | Field has received focus at least once         | Show contextual help only after engagement |
| `isSubmitting` | Submit handler is in flight                    | Disable inputs and the submit button     |
| `submitCount`  | Number of submit attempts                      | Switch to immediate `onChange` validation after first submit |
| `isValidating` | An async validator is running                  | Show inline spinners                     |

The classic UX guideline — *don't show field errors until the user has had a chance to finish typing* — is exactly "show errors only when `touched` or `submitCount > 0`". Designing the form library around these flags is what lets the UI stay quiet while the user is still typing and become assertive after they ask for the form to be checked.

## Validation architecture

Validation is not a single check on submit — it is a sequence of events spread across focus, typing, blur, submit, and the server response. The form library's job is to decide when each kind of validator runs, when its result becomes visible, and how server-side rejections re-enter the same flow:

```mermaid
%% Diagram: Validation event sequence per field
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant I as Input
    participant S as Form state
    participant V as Validator
    participant API as Server

    U->>I: focus
    I->>S: visited = true
    Note over S: error UI stays quiet

    loop typing
        U->>I: keystroke
        I->>S: value update
        S->>V: debounced onChange (async fields only)
        V-->>S: pending or valid or invalid
    end

    U->>I: blur
    I->>S: touched = true
    S->>V: run sync and async validators
    V-->>S: errors
    S-->>U: render error when touched and error

    U->>S: submit
    S->>S: increment submitCount and set isSubmitting
    S->>V: validate all fields
    alt client invalid
        V-->>S: errors
        S-->>U: focus first invalid and switch to onChange mode
    else client valid
        S->>API: POST with Idempotency-Key
        alt 422 application slash problem plus json
            API-->>S: errors with pointer and detail
            S->>S: setError per field path
            S-->>U: focus first server error
        else 2xx
            API-->>S: receipt
            S-->>U: success state
        end
    end
```

*Validation event sequence: focus → typing (debounced) → blur (touched) → submit (validate-all + Idempotency-Key) → server 422 maps pointers back to fields.*
### Validation timing

| Timing             | UX                         | Performance                 | Use case          |
| ------------------ | -------------------------- | --------------------------- | ----------------- |
| `onChange`         | Immediate feedback         | High (every keystroke)      | Critical fields   |
| `onBlur`           | Feedback on commit         | Low                         | Default choice    |
| `onSubmit`         | Batch validation           | Lowest                      | Simple forms      |
| Debounced `onChange` | Balanced                  | Medium                      | Async / network   |

A practical default: validate `onBlur`, plus debounced `onChange` for fields that talk to a network (username uniqueness, address lookup, gift-card balance). Reserve `onChange` validation for fields where the user has no useful next action without it (password strength meter).

```typescript title="debounced-validation.ts" collapse={1-5}
import { z } from "zod"

// lodash.debounce returns the *previous* result synchronously, so it cannot be
// awaited. This variant resolves every pending caller with the latest response.
function debounceAsync<A extends unknown[], R>(fn: (...args: A) => Promise<R>, ms: number) {
  let timer: ReturnType<typeof setTimeout>
  let waiting: Array<{ resolve: (r: R) => void; reject: (e: unknown) => void }> = []
  return (...args: A) =>
    new Promise<R>((resolve, reject) => {
      clearTimeout(timer)
      waiting.push({ resolve, reject })
      timer = setTimeout(() => {
        const batch = waiting
        waiting = []
        fn(...args).then(
          (r) => batch.forEach((w) => w.resolve(r)),
          (e) => batch.forEach((w) => w.reject(e)),
        )
      }, ms)
    })
}

const checkUsername = debounceAsync(async (username: string) => {
  const response = await fetch(`/api/check-username?q=${encodeURIComponent(username)}`)
  return (await response.json()) as { available: boolean }
}, 300)

const usernameSchema = z
  .string()
  .min(3, "Username too short")
  .refine(
    async (username) => {
      const { available } = await checkUsername(username)
      return available
    },
    { message: "Username taken" },
  )
```

### Cross-field validation

Fields that depend on other fields cannot be validated in isolation. In Zod, [`superRefine`][zod-superrefine] is the right tool because it lets you emit multiple issues with explicit paths and codes, where `refine` always emits a single `custom` issue:

```typescript title="cross-field.ts" collapse={1-2}
import { z } from "zod"

const passwordSchema = z
  .object({
    password: z.string().min(8),
    confirmPassword: z.string(),
  })
  .superRefine((data, ctx) => {
    if (data.password !== data.confirmPassword) {
      ctx.addIssue({
        code: "custom",
        message: "Passwords don't match",
        path: ["confirmPassword"],
      })
    }
  })

const eventSchema = z
  .object({
    eventType: z.enum(["online", "in-person"]),
    venue: z.string().optional(),
    meetingUrl: z.url().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.eventType === "in-person" && !data.venue) {
      ctx.addIssue({
        code: "custom",
        message: "Venue required for in-person events",
        path: ["venue"],
      })
    }
    if (data.eventType === "online" && !data.meetingUrl) {
      ctx.addIssue({
        code: "custom",
        message: "Meeting URL required for online events",
        path: ["meetingUrl"],
      })
    }
  })
```

### Validation execution order — and why object refinements can vanish

Zod parses the object's fields first and runs object-level refinements afterwards. If any field is missing or has the wrong type, the object-level refinement is skipped, so your cross-field check silently never fires. A field that has the right type but fails a check such as `.email()` or `.min()` does **not** block it (true of both Zod 3 and Zod 4 defaults). This is documented in the [Zod API reference][zod-api] and surfaces regularly in [issue threads][zod-short-circuit].

```typescript title="execution-order.ts"
const schema = z
  .object({ email: z.email(), confirmEmail: z.string() })
  .refine((data) => data.email === data.confirmEmail, { message: "Emails must match" })

schema.safeParse({ email: "nope", confirmEmail: "x" }) // both errors reported
schema.safeParse({ email: "a@b.co" }) // only the missing-field error; refine is skipped
```

> [!CAUTION]
> `superRefine` is skipped under the same conditions as `refine`. Form inputs usually submit empty strings rather than `undefined`, so this bites mostly with unregistered fields, unchecked radios, and number coercion. If a cross-field message must show regardless, check Zod 4's `when` option on `refine`, or run that check outside the object schema.

### Validation precedence: client is suggestive, server is authoritative

Client-side validation is a UX optimization; the server is the authority. Skipping the client costs nothing but a round-trip; skipping the server costs you data integrity. Design for both:

1. **Client validators run for fast feedback.** They stop obviously invalid input before the network call, but passing them proves nothing.
2. **The server runs the same rules** and is the only place that decides whether a submission is accepted. Ideally it runs the literal same schema: import the Zod module in a TypeScript server, or share a JSON Schema. If you generate the JSON Schema from Zod, remember that custom refinements do not survive the conversion.
3. **Server errors come back per field.** The standard envelope is [RFC 9457 Problem Details][rfc-9457] (which obsoletes RFC 7807) with an `errors[]` extension whose entries carry a JSON Pointer[^rfc-6901] into the payload and a human-readable `detail`.

```typescript title="server-error-mapping.ts"
type ProblemErrors = { errors?: Array<{ pointer: string; detail: string }> }

async function submitWithFieldErrors(
  payload: unknown,
  idempotencyKey: string, // one per logical attempt, reused on every retry
  setError: (path: string, error: { message: string }) => void,
) {
  const res = await fetch("/submit", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(payload),
  })
  if (res.ok) return res.json()
  if (res.status === 422) {
    const body = (await res.json()) as ProblemErrors
    for (const { pointer, detail } of body.errors ?? []) {
      const path = pointer
        .replace(/^#?\//, "")
        .split("/")
        .map((segment) => segment.replaceAll("~1", "/").replaceAll("~0", "~")) // RFC 6901 escapes
        .join(".")
      setError(path, { message: detail })
    }
  }
  throw new Error(`submit failed: ${res.status}`)
}
```

> [!WARNING]
> Server-only checks (uniqueness, payment authorization, business-rule guardrails) cannot be replicated on the client without leaking data or going stale. Treat the client as best-effort and always be prepared to surface a 422 by mapping its pointers back to fields and moving focus to the first one.

## Dynamic rendering

### Conditional engine

Conditional rules ("show `venue` when `eventType === 'in-person'`", "options for `city` depend on `state`") are not just `if (...) return null` sprinkled in JSX. They are a reactive subsystem with three responsibilities — and silently violating any one of them produces data-integrity bugs that survive validation.

```mermaid
%% Diagram: Conditional engine
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Build["Build phase"]
        Rules["Conditional rules<br/>(visibility, required, options)"] --> Graph["Dependency graph<br/>(field -> dependents)"]
    end

    subgraph Runtime["Per value change"]
        Change["Value change on field A"] --> Notify["Notify dependents of A"]
        Notify --> Eval["Evaluate predicate"]
        Eval -->|now visible| Mount["Mount field B"]
        Eval -->|now hidden| Unmount["Unmount field B<br/>+ reset stored value"]
        Mount --> Revalidate["Re-run cross-field validators"]
        Unmount --> Revalidate
    end

    Graph --> Notify
```

*Conditional engine: a build-time dependency graph routes value changes to predicate evaluation, mount/unmount, value reset, and re-validation.*
1. **Build a dependency graph from the rules.** Walk the schema once; for each predicate, record `field B depends on field A`. Without this, every keystroke evaluates every rule.
2. **On value change, notify only the dependents.** The graph turns the cost from "rules × keystrokes" into "dependents-of-this-field × keystrokes".
3. **When a field becomes hidden, reset its stored value.** A "city" left over from the previously selected state passes validation (it is still a non-empty string) but breaks downstream geocoding. Form.io exposes this as `clearOnHide` and React Hook Form as `shouldUnregister`; JSON Forms rules only change visibility and enablement, and RJSF's `omitExtraData` only drops data that no longer has a form field, so check what your stack actually does.

Resets cascade: clearing a hidden field is itself a value change, so run its dependents too, and reject cycles when you build the graph.

A minimal predicate evaluator is about two dozen lines:

```typescript title="conditional-engine.ts"
type Predicate = (values: Record<string, unknown>) => boolean
type Rule = { field: string; visible: Predicate; deps: string[] }

function buildEngine(rules: Rule[]) {
  const dependents = new Map<string, Rule[]>()
  for (const rule of rules) {
    for (const dep of rule.deps) {
      const list = dependents.get(dep) ?? []
      list.push(rule)
      dependents.set(dep, list)
    }
  }
  return function onChange(field: string, values: Record<string, unknown>) {
    const affected = dependents.get(field) ?? []
    return affected.map((rule) => ({
      field: rule.field,
      visible: rule.visible(values),
    }))
  }
}
```

In the JSON Schema world, the same idea is encoded with `if`/`then`/`else` (Draft 7+) and `dependentRequired`/`dependentSchemas` (Draft 2019-09+); the engine still has to walk the schema to discover the dependency edges. In code-first stacks (Zod + RHF), the dependency graph is implicit in `useWatch` calls — a fact that becomes a problem when a non-trivial form has dozens of `useWatch` subscribers and you cannot reason about why the form re-rendered.

### Component registry pattern

Map field types to UI components so the schema can stay implementation-agnostic:

```typescript title="registry.ts" collapse={1-8}
import type { ComponentType } from "react";

interface FieldProps {
  name: string;
  label: string;
  error?: string;
}

type FieldRegistry = Record<string, ComponentType<FieldProps>>;

const fieldRegistry: FieldRegistry = {
  text: TextInput,
  email: EmailInput,
  select: SelectField,
  checkbox: CheckboxField,
  date: DatePicker,
  file: FileUpload,
  address: AddressAutocomplete,
  phone: PhoneInput,
};

function renderField(field: SchemaField) {
  const Component = fieldRegistry[field.type];
  if (!Component) {
    console.warn(`Unknown field type: ${field.type}`);
    return null;
  }
  return <Component key={field.name} {...field} />;
}
```

The registry is what decouples a schema (`{ type: "date" }`) from a specific implementation (a native `<input type="date">` vs. a third-party date picker vs. a custom popover). Both [JSON Forms renderer sets][jsonforms-arch] and Form.io's `Formio.Components` registry follow this pattern.

### Conditional field rendering

Returning `null` only unmounts the inputs. With React Hook Form's default `shouldUnregister: false` their values stay in form state and are submitted, so pair the component below with `shouldUnregister: true` or an explicit reset.

```typescript title="conditional-fields.tsx" collapse={1-10}
import { useWatch } from "react-hook-form";

interface ConditionalFieldProps {
  watchField: string;
  condition: (value: unknown) => boolean;
  children: React.ReactNode;
}

function ConditionalField({
  watchField,
  condition,
  children,
}: ConditionalFieldProps) {
  const value = useWatch({ name: watchField });

  if (!condition(value)) {
    return null;
  }

  return <>{children}</>;
}

<SelectField name="employmentType" options={["employed", "self-employed", "unemployed"]} />

<ConditionalField
  watchField="employmentType"
  condition={(v) => v === "employed"}
>
  <TextInput name="employerName" label="Employer Name" />
  <TextInput name="jobTitle" label="Job Title" />
</ConditionalField>

<ConditionalField
  watchField="employmentType"
  condition={(v) => v === "self-employed"}
>
  <TextInput name="businessName" label="Business Name" />
</ConditionalField>
```

### Cascading dependencies

Dropdowns whose options come from previous selections need both fresh data and a reset on parent change:

```typescript title="cascading.tsx" collapse={1-15}
import { useEffect } from "react";
import { useWatch, useFormContext } from "react-hook-form";
import { useQuery } from "@tanstack/react-query";

function CitySelect() {
  const { setValue, watch } = useFormContext();
  const country = useWatch({ name: "country" });
  const state = useWatch({ name: "state" });

  useEffect(() => {
    // Clear only on user edits, not on mount, reset(), or draft restore
    const sub = watch((_, { name, type }) => {
      if (type === "change" && (name === "country" || name === "state")) setValue("city", "");
    });
    return () => sub.unsubscribe();
  }, [watch, setValue]);

  const { data: cities, isLoading } = useQuery({
    queryKey: ["cities", country, state],
    queryFn: () => fetchCities(country, state),
    enabled: Boolean(country && state),
  });

  if (!state) return null;

  return (
    <SelectField
      name="city"
      options={cities ?? []}
      disabled={isLoading}
      placeholder={isLoading ? "Loading cities..." : "Select city"}
    />
  );
}
```

> [!IMPORTANT]
> Always reset dependent fields when their parent changes. A "city" left over from the previously selected state is a silent data-integrity bug that survives validation (the value is a non-empty string) but breaks downstream geocoding.

## Nested and array fields

### Array operations

Repeatable sections (multiple phone numbers, line items, beneficiaries) need stable identity across reorders and removals — RHF's `useFieldArray` issues a stable `id` separate from the index for exactly this reason:

```typescript title="array-fields.tsx" collapse={1-6}
import { useFieldArray, useFormContext } from "react-hook-form";

interface PhoneEntry {
  type: "home" | "work" | "mobile";
  number: string;
}

function PhoneNumbers() {
  const { control } = useFormContext();
  const { fields, append, remove, move } = useFieldArray({
    control,
    name: "phones",
  });

  return (
    <div>
      {fields.map((field, index) => (
        <div key={field.id}>
          <SelectField
            name={`phones.${index}.type`}
            options={["home", "work", "mobile"]}
          />
          <TextInput name={`phones.${index}.number`} />
          <button type="button" onClick={() => remove(index)}>
            Remove
          </button>
        </div>
      ))}
      <button
        type="button"
        onClick={() => append({ type: "mobile", number: "" })}
      >
        Add Phone
      </button>
    </div>
  );
}
```

Using array index as the React `key` causes incorrect field associations whenever an item is reordered or removed — values bleed into the wrong row. Use the library-provided id.

### Nested validation

Deep validation falls naturally out of Zod's compositional API:

```typescript title="nested-validation.ts" collapse={1-2}
import { z } from "zod"

const orderSchema = z
  .object({
    customer: z.object({
      name: z.string().min(1),
      email: z.email(),
    }),
    items: z
      .array(
        z.object({
          productId: z.string(),
          quantity: z.number().min(1),
          options: z
            .array(
              z.object({
                name: z.string(),
                value: z.string(),
              }),
            )
            .optional(),
        }),
      )
      .min(1, "Order must have at least one item"),
  })
  .refine((order) => order.items.reduce((sum, item) => sum + item.quantity, 0) <= 100, {
    message: "Maximum 100 items per order",
    path: ["items"],
  })
```

### Performance with large arrays

Arrays of more than ~100 items need help:

| Technique         | What it does                                | Impact |
| ----------------- | ------------------------------------------- | ------ |
| Virtualization    | Render only visible rows                    | High   |
| Memoized rows     | `React.memo` on a per-row component         | Medium |
| Batch operations  | `replace()` instead of repeated `append()`  | Medium |
| Isolated state    | Per-row component reads only its own slice  | High   |

`remove` from `useFieldArray` keeps the same identity between renders, so pass it down as is. An inline `onRemove={() => remove(index)}` is a new function every time and defeats `memo`:

```typescript title="optimized-array.tsx" collapse={1-10}
import { memo } from "react";
import { useFormContext } from "react-hook-form";

interface ItemRowProps {
  index: number;
  remove: (index: number) => void;
}

const ItemRow = memo(function ItemRow({ index, remove }: ItemRowProps) {
  const { register } = useFormContext();

  return (
    <div>
      <input {...register(`items.${index}.name`)} />
      <input {...register(`items.${index}.quantity`)} type="number" />
      <button type="button" onClick={() => remove(index)}>Remove</button>
    </div>
  );
});

// In the parent
{fields.map((field, index) => (
  <ItemRow key={field.id} index={index} remove={remove} />
))}
```

## Persistence and draft recovery

```mermaid
%% Diagram: Draft autosave + recovery lifecycle
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant F as Form runtime
    participant W as Watcher (debounced)
    participant DB as IndexedDB
    participant API as Backend

    Note over F,DB: Page load — recovery phase
    F->>DB: get(formId)
    DB-->>F: { data, savedAt } or null
    alt draft exists and not stale
        F-->>U: prompt "Restore draft?"
        U->>F: restore | discard
    end

    Note over F,W: Editing phase — autosave
    loop on every keystroke
        U->>F: input
        F->>W: notify(values)
    end
    W-->>DB: put(formId, snapshot) (after 2s idle)

    Note over F,API: Submit phase
    U->>F: submit
    F->>API: POST submission
    API-->>F: 2xx
    F->>DB: delete(formId)
```

*Draft autosave + recovery: prompt on load, debounce while editing, clear on success.*
### Autosave strategy

The goal is "user never loses input", not "every keystroke hits storage". Debounce writes to a couple of seconds of inactivity:

```typescript title="autosave.ts" collapse={1-8}
import { useEffect, useMemo } from "react"
import { useFormState, useWatch } from "react-hook-form"
import debounce from "lodash.debounce"
import { openDB } from "idb"

const DRAFT_DB = "form-drafts"
const DRAFT_STORE = "drafts"

// Every open goes through here: opening without `upgrade` first would create
// an empty v1 database, and the object store would never be added.
function openDraftDb() {
  return openDB(DRAFT_DB, 1, {
    upgrade(db) {
      db.createObjectStore(DRAFT_STORE)
    },
  })
}

async function saveDraft(formId: string, data: unknown) {
  const db = await openDraftDb()
  await db.put(
    DRAFT_STORE,
    {
      data,
      savedAt: Date.now(),
    },
    formId,
  )
}

function useAutosave(formId: string, control: Control) {
  const formData = useWatch({ control })
  const { isDirty } = useFormState({ control })

  const debouncedSave = useMemo(
    () => debounce((data: unknown) => void saveDraft(formId, data), 2000),
    [formId],
  )

  useEffect(() => {
    if (isDirty) debouncedSave(formData) // don't overwrite a stored draft with untouched defaults
  }, [formData, isDirty, debouncedSave])

  // Flush, rather than drop, a pending write when the form unmounts
  useEffect(() => () => void debouncedSave.flush(), [debouncedSave])

  return { cancelAutosave: debouncedSave.cancel }
}
```

Closing the tab does not unmount React components, so also flush on `visibilitychange` when the page becomes hidden.

### Why IndexedDB for drafts

| Feature       | `localStorage`              | IndexedDB                                                 |
| ------------- | --------------------------- | --------------------------------------------------------- |
| Storage limit | ~5 MiB per origin[^mdn-quotas] | Browser-managed quota (typically a sizeable fraction of free disk)[^web-dev-storage] |
| API           | Synchronous (blocks the main thread) | Asynchronous                                              |
| Data shape    | Strings only                | Structured (objects, blobs, files)                        |
| Indexing      | Key–value                   | Object stores with secondary indexes                      |

The actual IndexedDB quota varies by browser — Chrome lets an origin use up to ~60% of total disk, Firefox limits best-effort storage per eTLD+1 group to the smaller of 10% of disk or 10 GiB, and Safari 17+ browser apps allow ~60% per origin (older Safari started around 1 GiB)[^mdn-quotas]. Use [`navigator.storage.estimate()`][mdn-storage-quotas] at runtime to read the real numbers, and call [`navigator.storage.persist()`][mdn-storage-quotas] when you need the browser to resist auto-eviction. For forms with file uploads or large datasets, IndexedDB is the only reasonable option.

### Draft recovery

Restore drafts on page load — but stale drafts are usually worse than none, so age-check them:

```typescript title="draft-recovery.ts" collapse={1-10}
import { useEffect, useState } from "react"
import { openDB } from "idb"

interface DraftData {
  data: unknown
  savedAt: number
}

const STALE_THRESHOLD = 24 * 60 * 60 * 1000

async function loadDraft(formId: string): Promise<DraftData | null> {
  const db = await openDraftDb()
  const draft = await db.get(DRAFT_STORE, formId)

  if (!draft) return null

  const age = Date.now() - draft.savedAt
  if (age > STALE_THRESHOLD) {
    await db.delete(DRAFT_STORE, formId)
    return null
  }

  return draft
}

function useDraftRecovery(formId: string, reset: UseFormReset) {
  const [hasDraft, setHasDraft] = useState(false)
  const [draftAge, setDraftAge] = useState<string>("")

  useEffect(() => {
    loadDraft(formId).then((draft) => {
      if (draft) {
        setHasDraft(true)
        setDraftAge(formatRelativeTime(draft.savedAt))
      }
    })
  }, [formId])

  const restoreDraft = async () => {
    const draft = await loadDraft(formId)
    if (draft) {
      reset(draft.data)
      setHasDraft(false)
    }
  }

  const discardDraft = async () => {
    const db = await openDraftDb()
    await db.delete(DRAFT_STORE, formId)
    setHasDraft(false)
  }

  return { hasDraft, draftAge, restoreDraft, discardDraft }
}
```

### Clear the draft on successful submit

```typescript title="clear-on-submit.ts"
async function onSubmit(data: FormData) {
  await submitToServer(data)

  cancelAutosave() // otherwise a pending write brings the deleted draft back
  const db = await openDraftDb()
  await db.delete(DRAFT_STORE, formId)
}
```

### Schema versioning and draft migration

Saved drafts outlive the schema they were authored against. A user starts a 50-field application on Monday, the schema gains three new required fields on Wednesday, and they return on Friday. Without a migration story, the draft either crashes the renderer or silently submits a payload the server now rejects.

The pattern that scales is the one MongoDB documents as the [Schema Versioning Pattern][mongo-versioning]. It answers the same question as `BACKWARD_TRANSITIVE` compatibility in Confluent's Schema Registry[^schema-evolution]: can today's reader handle every older version?

1. **Tag every saved draft with the `schemaVersion`** it was authored against.
2. **Define migration functions per version step**, each transforming `vN → vN+1` (drop removed fields, default new required fields, coerce changed types).
3. **On load, apply the migrations in order** until the draft matches the current schema.
4. **Tell the user when a migration changes the meaning of their input** (newly required field, dropped data, recoded enum) — silent migrations corrupt audit trails.

```typescript title="draft-migrate.ts" collapse={1-6}
type Draft<T> = { schemaVersion: number; data: T; savedAt: number }
type Migration = (data: any) => any

const migrations: Record<number, Migration> = {
  1: (d) => ({ ...d, region: d.region ?? "unknown" }),
  2: (d) => ({ ...d, phones: d.phones?.filter(Boolean) ?? [] }),
}

function migrateDraft<T>(draft: Draft<T>, currentVersion: number): Draft<T> {
  let data: any = draft.data
  for (let v = draft.schemaVersion + 1; v <= currentVersion; v++) {
    const step = migrations[v]
    if (!step) throw new Error(`No migration to v${v}`)
    data = step(data)
  }
  return { ...draft, data, schemaVersion: currentVersion }
}
```

The companion rule for the schema itself: prefer additive changes (new optional fields, widened enums, looser constraints) over breaking changes (renames, type changes, narrowed enums). When a breaking change is unavoidable, treat the new schema as a distinct id rather than bumping a version, so the renderer can pick a deliberately different code path for old drafts.

## Submission lifecycle

```mermaid
%% Diagram: Submission lifecycle
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant U as User
    participant F as Form runtime
    participant S as Server
    participant DB as Draft store

    U->>F: Submit
    F->>F: Run client validators (suggestive)
    alt client invalid
        F-->>U: Show errors, focus first
    else client valid
        F->>F: Generate Idempotency-Key (UUIDv4)
        F->>S: POST /submit + Idempotency-Key + payload
        alt 200 OK
            S-->>F: Receipt
            F->>DB: delete(formId)
            F-->>U: Success state
        else 422 application/problem+json
            S-->>F: { errors:[{ pointer, detail }] }
            F->>F: Map JSON Pointers to field paths
            F-->>U: Show server errors, focus first
        else 409 Conflict / network error
            F->>F: Backoff + retry with same key
            F->>S: POST /submit + same Idempotency-Key
        end
    end
```

*Submission lifecycle: client validate → POST with Idempotency-Key → 200 clears the draft, 422 maps server pointers to fields, 409 or network errors retry with the same key.*
A production submit handler does five things, in order:

1. **Run client validators.** Block on failure; focus the first invalid field.
2. **Generate an idempotency key.** A v4 UUID per submit attempt — the [IETF `Idempotency-Key` draft][idempotency-draft] and [Stripe's API][stripe-idempotency] both define this for `POST` and other non-idempotent methods. Without it, a network blip + user retry double-submits.
3. **POST the payload with the key in the request header.** Set `Content-Type: application/json` and `Idempotency-Key: <uuid>`. The same key must accompany every retry of the same logical attempt.
4. **Branch on the response.** `200`/`201` → success path: clear the draft, navigate or show the receipt. `422` with `application/problem+json` → map each `errors[].pointer` (a [JSON Pointer][rfc-6901]) back to a form field path and call `setError`. `409 Conflict` → the original request with this key is still being processed; back off and re-send with the same key. (The IETF draft also uses `422` for a key reused with a different payload.) Network failure → exponential backoff with jitter, again with the same key. The Stripe v1 convention is to retain the original status code and body for at least 24 hours so retries are deterministic[^stripe-idempotency].
5. **Update local state to reflect server reality.** On success, transition to a "submitted" state that disables further edits; on validation failure, the form returns to "editable" with server-attached errors.

> [!IMPORTANT]
> The single biggest mistake in submission flows is generating a fresh idempotency key per retry. A new key is not a retry — it is a new submission. The key must be generated once per logical attempt and reused across every network-level retry of that attempt.

### Optimistic vs pessimistic UI

For low-stakes forms (comments, edits to a single record), an optimistic UI — apply the change locally, send in the background, roll back on failure — is the right default. For high-stakes forms (payments, account creation, anything regulated), pessimistic is the right default: the user only sees the success state once the server has acknowledged it. A schema-driven form builder should expose this as a per-form flag, not a per-field one.

### File uploads

File inputs are submission's special case: the binary cannot live in `application/json`, and a 50 MB upload that loses its connection at 49 MB should not restart from zero. The pattern that has won in 2026 is direct-to-storage with presigned URLs: the form posts metadata to your API, the API responds with a short-lived presigned `PUT` URL pointing at S3 / GCS / Azure Blob, and the file bytes go straight from the browser to object storage. For files large enough to need resuming, use the storage provider's multipart or resumable upload (S3 multipart, GCS resumable) or run a [tus][tus] server in front of the bucket; both keep the API server out of the data path. [Design a File Uploader](./design-file-uploader.md) covers the details.

## Internationalization

A schema-driven form builder lives or dies by how cleanly it separates **structure** (in the schema) from **localized strings** (in i18n catalogs). Two practical patterns:

1. **Store i18n keys in the schema, resolve at render time.** Field `title`, `description`, and validator `message` slots hold translation keys; the renderer calls the host's `t()` to resolve them. Zod's [error-customization API][zod-errors] lets per-rule messages be either strings or keys; Zod 4 ships built-in locales under `zod/locales`, and [`zod-i18n-map`][zod-i18n-map] wires Zod into `i18next` (Zod 4 since version 3.0). RHF + Zod patterns commonly thread the `t` function into a schema factory so dynamic parts (e.g., `min: 8`) translate too.
2. **Always carry the locale into validators.** Number, date, and currency parsing must respect the user's locale rather than rely on naive `parseFloat` or `new Date()`: `parseFloat("1.234,56")` returns `1.234` without any error. `Intl` formats but does not parse, so derive the separators from `Intl.NumberFormat(locale).formatToParts()` and normalize before converting (or use a library that does).

For RTL (Arabic, Hebrew, Persian, Urdu): set `dir` on `<html>` from the active locale[^rtl-react], use CSS logical properties (`margin-inline-start`, `padding-inline-end`) instead of `left`/`right`, and verify that focus order, error icon placement, and input groups (e.g., currency-prefixed amounts) mirror correctly. Bidirectional text — an English address inside an Arabic form — needs `dir="auto"` or `unicode-bidi: plaintext` on the input itself, otherwise the cursor jumps unpredictably.

## Performance optimization

### Strategies for large forms

For forms with 100+ fields, three patterns do most of the work:

**1. Virtualization** — render only the rows on screen.

```typescript title="virtualized-form.tsx" collapse={1-5}
import { FixedSizeList } from "react-window"; // react-window v1 API; v2 replaced it with <List>

interface VirtualFieldListProps {
  fields: SchemaField[];
}

function VirtualFieldList({ fields }: VirtualFieldListProps) {
  const Row = ({ index, style }: { index: number; style: React.CSSProperties }) => (
    <div style={style}>
      {renderField(fields[index])}
    </div>
  );

  return (
    <FixedSizeList
      height={600}
      itemCount={fields.length}
      itemSize={80}
      width="100%"
    >
      {Row}
    </FixedSizeList>
  );
}
```

Rows that scroll out of view unmount their inputs. Keep `shouldUnregister: false` (the default) so values survive, expect `setFocus` on an unmounted field to do nothing (scroll to the row first), and remember that find-in-page cannot see what is not rendered. React Hook Form's [virtualized lists guide](https://react-hook-form.com/advanced-usage/virtualized-lists) covers the pattern.

**2. Section-based lazy loading** — split the form into chunks the user wades through one at a time.

```typescript title="lazy-sections.tsx" collapse={1-8}
import { lazy, Suspense } from "react";

const PersonalInfoSection = lazy(() => import("./sections/PersonalInfo"));
const EmploymentSection = lazy(() => import("./sections/Employment"));
const FinancialSection = lazy(() => import("./sections/Financial"));

function MultiSectionForm() {
  const [activeSection, setActiveSection] = useState(0);

  const sections = [
    { Component: PersonalInfoSection, title: "Personal" },
    { Component: EmploymentSection, title: "Employment" },
    { Component: FinancialSection, title: "Financial" },
  ];

  const { Component } = sections[activeSection];

  return (
    <Suspense fallback={<SectionSkeleton />}>
      <Component />
    </Suspense>
  );
}
```

**3. Targeted validation** — re-check only what a change can affect.

```typescript title="optimized-validation.tsx"
const { register, trigger } = useForm({ mode: "onBlur" });

// Changing the password can invalidate its confirmation
<input {...register("password", { onChange: () => trigger("confirmPassword") })} />;
```

With a schema resolver the whole schema still runs; what you save is re-rendering error state for fields you did not ask about. Pass handlers through `register`'s options, because a separate `onChange` or `onBlur` prop replaces React Hook Form's own.

### Profiling form performance

Treat form responsiveness as a first-class metric. Use the [Long Tasks API][long-tasks-w3c] to surface stalls during typing, and ship the data to your RUM:

```typescript title="performance-profiling.ts" collapse={1-4}
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    if (entry.entryType === "longtask" && entry.duration > 50) {
      console.warn("Long task during form interaction:", {
        duration: entry.duration,
        attribution: entry.attribution,
      })
    }
  }
})

observer.observe({ entryTypes: ["longtask"] })
```

Targets to anchor against (the harder numbers come from Core Web Vitals[^inp]):

| Metric                | Target                         | Degraded                |
| --------------------- | ------------------------------ | ----------------------- |
| Keystroke response    | < 16 ms (one frame)            | > 50 ms (long task)     |
| Field blur validation | < 50 ms                        | > 200 ms                |
| INP (page-level)      | ≤ 200 ms                       | > 500 ms (poor)         |
| Form submission       | < 100 ms (client work)         | > 500 ms (client work)  |

## Accessibility

### Error announcements

Use ARIA live regions to announce validation errors to assistive tech. The minimum-viable accessible error pattern is documented in [WCAG technique ARIA19][aria19] and the [MDN live regions guide][mdn-live-regions]:

```typescript title="accessible-errors.tsx" collapse={1-5}
interface ErrorMessageProps {
  fieldId: string;
  error?: string;
}

function ErrorMessage({ fieldId, error }: ErrorMessageProps) {
  return (
    <div
      id={`${fieldId}-error`}
      role="alert"
      aria-atomic="true"
    >
      {error && <span className="error-text">{error}</span>}
    </div>
  );
}

function TextField({ name, label, error }: TextFieldProps) {
  return (
    <div>
      <label htmlFor={name}>{label}</label>
      <input
        id={name}
        aria-describedby={error ? `${name}-error` : undefined}
        aria-invalid={Boolean(error)}
      />
      <ErrorMessage fieldId={name} error={error} />
    </div>
  );
}
```

> [!IMPORTANT]
> `role="alert"` is defined to imply both `aria-live="assertive"` and `aria-atomic="true"`[^mdn-alert-role]. Setting `role="alert"` *and* an explicit `aria-live="assertive"` can cause double announcements in iOS VoiceOver — pick one. WCAG ARIA19 specifically calls out `aria-atomic="true"` on the alert region as necessary for VoiceOver on iOS to read repeated error messages reliably.

When you do want a quieter notification (e.g. a "saved" toast), use a `polite` live region instead of `alert`; `polite` waits for a pause in screen-reader output before announcing.

### Focus management

On a failed submit, move focus to the first error so keyboard and screen reader users do not have to hunt for it. React Hook Form already does this for registered inputs (`shouldFocusError` is on by default). You still have to handle custom widgets that do not forward a `ref`, and errors that come back from the server:

```typescript title="focus-server-errors.ts"
// After a 422: mark every field, focus the first
problems.forEach(({ path, message }, i) => {
  setError(path, { type: "server", message }, { shouldFocus: i === 0 })
})
```

### Dynamic field visibility

Do not move focus just because a choice revealed new fields. Picking an option changes a setting, and a focus jump is a change of context, which [WCAG 3.2.2 On Input](https://www.w3.org/WAI/WCAG22/Understanding/on-input.html) rules out unless the user was warned beforehand. Put revealed fields directly after the control that reveals them, so the next `Tab` reaches them.

Moving focus is right when the user pressed a button to add something. `useFieldArray`'s `append` does that by default.

### Keyboard navigation

Support the patterns the platform already implies. The one common exception is shown below: long or multi-step forms often switch off implicit Enter-to-submit on inputs to prevent accidental submission.

| Key        | Action                           |
| ---------- | -------------------------------- |
| Tab        | Move to next field               |
| Shift+Tab  | Move to previous field           |
| Enter      | Submit form (when not in textarea) |
| Escape     | Close dropdowns / modals         |
| Arrow keys | Navigate options in select / radio |

```typescript title="keyboard-submit.tsx"
<form
  onKeyDown={(e) => {
    if (
      e.key === "Enter" &&
      e.target instanceof HTMLInputElement &&
      e.target.type !== "submit"
    ) {
      e.preventDefault();
    }
  }}
>
```

## Real-world implementations

### Typeform — conversational forms

Typeform is built around the principle of a single question on screen at a time, with ["Logic Jumps"][typeform-logic-jumps] that branch the conversation based on answers. The [Create API][typeform-create-api] is the source of truth: forms are JSON documents containing `fields`, `logic`, `welcome_screens`, and `thankyou_screens`, and any client (web, mobile, embed) renders against the same definition. It also offers [Multi-Question Pages](https://help.typeform.com/hc/en-us/articles/38099463383188) for cases where the strict one-at-a-time model gets in the way.

Trade-off: focused UX, but users cannot scan the whole form to understand scope before they start.

### Form.io — schema-driven enterprise builder

[Form.io][formio-os] is a JSON-driven form platform whose drag-and-drop builder produces a JSON schema document. The same schema then powers an embedded [Form Renderer SDK][formio-renderer] (vanilla JS with React, Angular, and Vue wrappers) and an auto-generated REST API for submissions. The architectural commitment is "the schema is the form": store JSON, render anywhere, validate on the server with the same shape.

Trade-off when self-hosted: operational cost in exchange for full data control.

### JSON Forms — framework-agnostic JSON Schema renderer

[JSON Forms][jsonforms-arch] takes the JSON Schema + UI Schema model and exposes it as a framework-agnostic core (`@jsonforms/core`) with bindings for React, Angular, and Vue and a plug-in renderer-set system (Material UI, Vuetify, Vanilla). It is the closest thing in the open-source world to a "JSON Schema → form" reference implementation.

Trade-off: depends on JSON Schema and a separate UI Schema; if you want one schema for everything, you also need to teach your team the layout DSL.

### React Hook Form + Zod — the modern product-feature stack

When the form lives in a TypeScript app, the dominant 2026 stack is React Hook Form + Zod (or Valibot) wired through the official Zod resolver:

1. **Uncontrolled by default** — minimal re-renders out of the box.
2. **Type inference** — the Zod schema is the type source.
3. **Resolver pattern** — pluggable validation; swap Zod for Yup, Joi, Valibot, or a custom resolver.
4. **Small surface** — RHF has zero runtime dependencies; `useForm` is ~17 kB min+gzip in 7.95, up from ~10 kB in 7.84[^rhf-size].

```typescript title="rhf-zod-integration.ts" collapse={1-4}
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";

const schema = z.object({
  email: z.email(),
  password: z.string().min(8),
});

type FormData = z.infer<typeof schema>;

function LoginForm() {
  const {
    register,
    handleSubmit,
    formState: { errors },
  } = useForm<FormData>({
    resolver: zodResolver(schema),
  });

  return (
    <form onSubmit={handleSubmit((data) => login(data))}>
      <input {...register("email")} />
      {errors.email && <span>{errors.email.message}</span>}
    </form>
  );
}
```

## References

- [JSON Schema specification (Draft 2020-12)][json-schema-spec] — data shape and validation constraints.
- [JSON Schema conditional validation][json-schema-conditionals] — `if` / `then` / `else` semantics.
- [Ajv JSON Schema validator][ajv] — fastest mainstream JSON Schema validator.
- [react-jsonschema-form (RJSF)][rjsf] — JSON Schema → React forms.
- [JSON Forms][jsonforms-arch] — framework-agnostic JSON Schema renderer.
- [React Hook Form][rhf] — uncontrolled-first React form library.
- [React Hook Form `formState`][rhf-formstate] — proxy-backed subscriptions.
- [React Hook Form advanced usage][rhf-advanced] — performance patterns.
- [Zod API][zod-api] — TypeScript-first schema validation.
- [Zod `superRefine`][zod-superrefine] — multi-issue cross-field validation.
- [TypeBox][typebox-repo] — JSON-Schema-shaped TypeScript schemas.
- [XState][xstate] — state machines for complex form flows.
- [Formik][formik] — controlled form library.
- [React Final Form subscriptions][rff-subs] — subscription-based state.
- [MDN — ARIA live regions][mdn-live-regions] — dynamic-content announcements.
- [W3C WCAG ARIA19][aria19] — using `role=alert` / live regions for errors.
- [Adrian Roselli — Exposing field errors][adrian-roselli] — accessible error patterns.
- [Smashing — accessible form validation guide][smashing-a11y] — WCAG-compliant validation patterns.
- [MDN — IndexedDB API][mdn-idb] — client-side storage for drafts.
- [MDN — Storage quotas and eviction][mdn-storage-quotas] — quota model and `navigator.storage`.
- [web.dev — Storage for the web][web-dev-storage] — practical quota numbers per browser.
- [web.dev — RAIL model][web-dev-rail] — the 16 ms / 50 ms / 100 ms budgets.
- [web.dev — Interaction to Next Paint][web-dev-inp] — current responsiveness Core Web Vital.
- [W3C — Long Tasks API][long-tasks-w3c] — surfacing tasks ≥ 50 ms.
- [web.dev — Web workers off the main thread][web-dev-workers] — moving validation off the UI thread.
- [`localForage`][localforage] — wrapper over IndexedDB.
- [`react-window`][react-window] — list virtualization.
- [Typeform Developer Platform][typeform-create-api] — Create API and Logic Jumps.
- [Form.io open source][formio-os] — schema-driven enterprise builder.
- [Form.io renderer guide][formio-renderer] — embedded JS SDK that consumes the schema.
- [RFC 9457 — Problem Details for HTTP APIs][rfc-9457] — server error envelope; obsoletes RFC 7807.
- [RFC 6901 — JSON Pointer][rfc-6901] — addressing nested fields in submissions and errors.
- [IETF `Idempotency-Key` header draft][idempotency-draft] — safe retries for `POST` submissions.
- [Stripe — Idempotent requests][stripe-idempotency] — production reference implementation.
- [WAI-ARIA Authoring Practices — Combobox][apg-combobox] — autocomplete, listbox, and search-in-select patterns.
- [Zod — Customizing errors][zod-errors] — per-rule messages, locales, and error maps.
- [zod-i18n-map][zod-i18n-map] — translate Zod's default messages with `i18next`.
- [MongoDB — Schema Versioning Pattern][mongo-versioning] — versioned documents in shared storage.
- [tus — resumable uploads protocol][tus] — open protocol for resumable file uploads.

[json-schema-spec]: https://json-schema.org/specification
[json-schema-conditionals]: https://json-schema.org/understanding-json-schema/reference/conditionals
[json-schema-tests]: https://github.com/json-schema-org/JSON-Schema-Test-Suite
[ajv]: https://ajv.js.org/
[rjsf]: https://github.com/rjsf-team/react-jsonschema-form
[jsonforms-arch]: https://jsonforms.io/docs/architecture
[rhf]: https://react-hook-form.com/
[rhf-formstate]: https://react-hook-form.com/docs/useform/formstate
[rhf-advanced]: https://react-hook-form.com/advanced-usage
[zod-api]: https://zod.dev/api
[zod-superrefine]: https://zod.dev/api?id=superrefine
[zod-short-circuit]: https://github.com/colinhacks/zod/issues/2524
[zod-resolver]: https://github.com/react-hook-form/resolvers
[typebox-repo]: https://github.com/sinclairzx81/typebox
[trpc]: https://trpc.io/
[xstate]: https://xstate.js.org/
[formik]: https://formik.org/
[rff-subs]: https://final-form.org/docs/react-final-form/examples/subscriptions
[mdn-live-regions]: https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Guides/Live_regions
[aria19]: https://www.w3.org/WAI/WCAG22/Techniques/aria/ARIA19
[adrian-roselli]: https://adrianroselli.com/2023/04/exposing-field-errors.html
[smashing-a11y]: https://www.smashingmagazine.com/2023/02/guide-accessible-form-validation/
[mdn-idb]: https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API
[mdn-storage-quotas]: https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria
[web-dev-storage]: https://web.dev/articles/storage-for-the-web
[web-dev-rail]: https://web.dev/articles/rail
[web-dev-inp]: https://web.dev/articles/inp
[web-dev-workers]: https://web.dev/articles/off-main-thread
[long-tasks-w3c]: https://www.w3.org/TR/longtasks-1/
[localforage]: https://localforage.github.io/localForage/
[react-window]: https://github.com/bvaughn/react-window
[typeform-create-api]: https://www.typeform.com/developers/create/
[typeform-logic-jumps]: https://help.typeform.com/hc/en-us/articles/360029116392-What-is-branching-logic
[formio-os]: https://form.io/open-source/
[formio-renderer]: https://help.form.io/dev/form-renderer
[rfc-9457]: https://www.rfc-editor.org/rfc/rfc9457.html
[rfc-6901]: https://www.rfc-editor.org/rfc/rfc6901
[idempotency-draft]: https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/
[stripe-idempotency]: https://docs.stripe.com/api/idempotent_requests
[apg-combobox]: https://www.w3.org/WAI/ARIA/apg/patterns/combobox/
[zod-errors]: https://zod.dev/error-customization
[zod-i18n-map]: https://github.com/aiji42/zod-i18n
[mongo-versioning]: https://www.mongodb.com/docs/manual/data-modeling/design-patterns/data-versioning/schema-versioning/
[tus]: https://tus.io/

[^web-workers]: [web.dev — Use web workers to run JavaScript off the browser's main thread](https://web.dev/articles/off-main-thread). Workers cannot touch the DOM but can run pure validators (Zod, AJV) without stalling input.
[^long-tasks]: [W3C — Long Tasks API Level 1](https://www.w3.org/TR/longtasks-1/). Tasks ≥ 50 ms are reported via `PerformanceObserver` with `entryType: "longtask"`.
[^mdn-quotas]: [MDN — Storage quotas and eviction criteria](https://developer.mozilla.org/en-US/docs/Web/API/Storage_API/Storage_quotas_and_eviction_criteria). `localStorage` is capped at 5 MiB per origin.
[^web-dev-storage]: [web.dev — Storage for the web](https://web.dev/articles/storage-for-the-web). Per-browser quota policies and the `navigator.storage` API.
[^rhf-controller]: [React Hook Form — `Controller`](https://react-hook-form.com/docs/usecontroller/controller). The escape hatch for fully-controlled UI components like MUI inputs and React Select.
[^inp]: [web.dev — Interaction to Next Paint (INP)](https://web.dev/articles/inp). "Good" is ≤ 200 ms, "poor" is > 500 ms; INP replaced FID as a Core Web Vital in March 2024.
[^mdn-alert-role]: [MDN — ARIA `alert` role](https://developer.mozilla.org/en-US/docs/Web/Accessibility/ARIA/Reference/Roles/alert_role). `role="alert"` is equivalent to setting `aria-live="assertive"` and `aria-atomic="true"`.
[^rhf-size]: Measured by bundling only `useForm` with esbuild (minified, React external) and gzipping the result. Check [Bundlephobia](https://bundlephobia.com/package/react-hook-form) for your version.
[^rfc-6901]: [RFC 6901 — JSON Pointer](https://www.rfc-editor.org/rfc/rfc6901). Addresses a node inside a JSON document; the canonical way to point at the offending field in a problem-details payload.
[^stripe-idempotency]: [Stripe — Idempotent requests](https://docs.stripe.com/api/idempotent_requests). For API v1, Stripe removes keys once they are at least 24 hours old; reusing a live key with different parameters is treated as an error.
[^schema-evolution]: [Confluent — Schema evolution and compatibility](https://docs.confluent.io/platform/current/schema-registry/fundamentals/schema-evolution.html). `BACKWARD_TRANSITIVE` compatibility ensures a new schema is readable against every prior version, not only the immediate predecessor.
[^rtl-react]: [LeanCode — Right-to-Left in React](https://leancode.co/blog/right-to-left-in-react). Set `dir` on the document root, prefer logical CSS properties, and verify focus order independently of `dir`.
