---
title: Accessibility Testing and Tooling Workflow
description: "A layered accessibility-testing workflow: what eslint-plugin-jsx-a11y, axe-core, Pa11y, Lighthouse, and screen-reader passes each catch, how to gate CI on them without flakes, and where human judgement is irreducible."
date: 2026-02-19
lastVerified: 2027-01-02
tags: [accessibility, testing, cicd, frontend]
---
# Accessibility Testing and Tooling Workflow

Most accessibility regressions ship not because tools are missing, but because teams treat one tool as the whole stack. Static lint rules catch the wrong half of issues to gate a deploy on; runtime engines like axe-core do the heavy lifting on rendered DOM but ignore questions of meaning; manual passes find what nothing else can but are too expensive to run on every PR. This article lays out a layered workflow — IDE → component → end-to-end → URL audit → manual — and is opinionated about which engine to put at each layer, how to wire it into CI without flakes, and which residue must always be tested by hand.

It is for people deciding what to instrument, not for learning what an `aria-label` is. The aim: pick a runner for each layer, write a CI gate that fails on real violations, and be able to say what manual testing still buys you.

```mermaid
%% Diagram: Layered accessibility testing workflow
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph DEV["Dev time"]
        direction TB
        Lint["jsx-a11y\n36 lint rules"]
    end

    subgraph CI["CI gate"]
        direction TB
        Comp["jest-axe\ncomponent"]
        E2E["Playwright\n+ axe-core"]
        Pa["Pa11y-CI\naxe + HTMLCS"]
        LH["Lighthouse CI\n~57 audits"]
        Comp --> E2E --> Pa --> LH
    end

    subgraph MAN["Manual"]
        direction TB
        KB["Keyboard pass\ntab, focus, SPA"]
        SR["Screen readers\nNVDA / JAWS / VO"]
        EXT["WAVE / axe IGT"]
        KB --> SR --> EXT
    end

    DEV --> CI --> MAN
```

*Each layer catches a different class of issue. Only the manual layer reaches the roughly 42% of WCAG 2.2 AA criteria that automation cannot detect.*

## Mental model: three coverage axes that do not collapse

Before picking tools, separate three axes that conversations routinely conflate.

1. **Criteria coverage** — what fraction of [WCAG 2.2's success criteria](https://www.w3.org/TR/WCAG22/) a tool can judge. This number is small. [Accessible.org's analysis](https://accessible.org/automated-scans-wcag/) of the 55 Level A and AA criteria puts it at roughly 13% flagged with mostly accurate detection, 45% partially detectable, and 42% not detectable at all.
2. **Issue volume** — what fraction of the _bugs that actually exist on real pages_ a tool catches. This is what the [Deque coverage report](https://www.deque.com/automated-accessibility-coverage-report/) measures: across 13,000+ pages and ~300,000 issues, axe-core flagged 57.38% of them.[^1]
3. **Engineering pipeline phase** — IDE, component test, E2E test, full-page audit, manual pass. Each phase has different blast radius and different latency budgets.

Treating "57%" and "13%" as contradictory is the most common confusion: they answer different questions. A small number of high-frequency problems (contrast, names and roles, structure) generate most of the volume in the wild — so a low fraction of criteria can still cover a high fraction of bugs.

> [!IMPORTANT]
> The 57% figure measures issue volume on a real corpus, not WCAG criteria coverage. Quoting it as "57% of WCAG" is wrong, and it is the misquote that gets product owners to over-trust automation.

| Layer of coverage                             | Catches                                                              | Notes                                                                                                                                                                                                                                                            |
| --------------------------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Static analysis** (eslint-plugin-jsx-a11y)  | Missing alt attributes, invalid ARIA roles/props, JSX semantic slips | 36 active rules in the v6.10 line (3 more deprecated), [`recommended` config](https://github.com/jsx-eslint/eslint-plugin-jsx-a11y); zero runtime cost.                                                                                                         |
| **Runtime automation** (axe-core, Pa11y)      | Contrast ratios, duplicate ARIA IDs, missing labels, ARIA state validity  | Engines test the rendered DOM. axe-core is built around the [_zero false positives_ manifesto](https://github.com/dequelabs/axe-core?tab=readme-ov-file#about-axe), so it is safe to gate CI on. Pa11y can run axe-core, HTML CodeSniffer, or both side by side. |
| **Manual testing** (keyboard, screen readers) | Focus order logic, content meaning, navigation consistency           | Roughly 42% of WCAG 2.2 AA criteria cannot be automated[^2]; focus order and alt-text quality are the canonical examples.                                                                                                                                        |

## What automation actually catches

The Deque corpus measures what tools _flag_, not what tools _understand_. When Accessible.org slices the same problem by criterion, the picture sharpens:[^2]

| Detectability | Share of WCAG 2.2 AA | Examples                                                  | What "detection" means                                                                |
| ------------- | -------------------- | --------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| **High**      | ~13%                 | Colour contrast, page title, page language                | Detection is mostly accurate. Safe for CI gates, though context still needs a look.   |
| **Partial**   | ~45%                 | Heading hierarchy, link purpose, error identification     | Tools detect _presence_ but not _semantic correctness_. Useful as a triage signal.    |
| **None**      | ~42%                 | Alt-text accuracy, focus-order logic, caption quality     | Require human judgement about purpose and context.                                    |

Two concrete examples make this tangible:

- [WCAG 1.4.3 Contrast (Minimum)](https://www.w3.org/TR/WCAG22/#contrast-minimum) requires 4.5:1 for normal text and 3:1 for large text (≥18pt, or ≥14pt bold). The math is closed-form, so axe-core gives a reliable answer.
- [WCAG 2.4.3 Focus Order](https://www.w3.org/TR/WCAG22/#focus-order) requires the tab sequence to "preserve meaning and operability." That demands knowing what the page _means_, which no engine can answer.

### Why axe-core's design makes it CI-safe

axe-core is opinionated about its error budget. From the project's manifesto:

> It returns zero false positives (bugs notwithstanding). [^3]

Together with the maintainers' stated mantra that "we will treat false positives as bugs"[^4], this is what makes the engine fit to be a deploy gate. The flip side is that anything axe-core is _unsure_ about lands in an `incomplete` bucket, and `incomplete` is easy to ignore in a CI pipeline.

A defensible WCAG 2.2 AA configuration looks like this:

```js title="axe-config.js"
const axeConfig = {
  runOnly: {
    type: "tag",
    values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
  },
  rules: {
    // `region` is a best-practice rule, so no WCAG tag selects it
    region: { enabled: true },
  },
}
```

Tags are not inherited: `wcag22aa` only selects the rules tagged `wcag22aa`, which in current releases is just `target-size`. List every level you care about, or you will run one rule and declare victory. Also note that the old `duplicate-id` rule is deprecated along with WCAG 4.1.1; only duplicate IDs referenced by ARIA or labels are still flagged.

## Tool deep-dive: axe-core

axe-core ([4.14 at the end of 2026](https://github.com/dequelabs/axe-core/releases)) ships about 105 rules: WCAG-mapped, best-practice, experimental, and a few deprecated ones. The set changes between releases, so query it with `axe.getRules()` and do not hard-code counts.

### Integration surface

**Playwright** uses [`@axe-core/playwright`](https://playwright.dev/docs/accessibility-testing) and a chainable builder:

```js title="checkout.spec.ts"
import { test, expect } from "@playwright/test"
import AxeBuilder from "@axe-core/playwright"

test("checkout flow accessibility", async ({ page }) => {
  await page.goto("/checkout")

  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .exclude(".third-party-widget")
    .analyze()

  expect(results.violations).toEqual([])

  if (results.incomplete.length > 0) {
    console.log("Manual review needed:", results.incomplete)
  }
})
```

**Cypress** has two distinct paths, and they report different things:

- [`cypress-axe`](https://github.com/component-driven/cypress-axe) — community plugin, in-test, exposes `cy.injectAxe()` / `cy.checkA11y()`. Free, runs on every test, adds latency.
- [Cypress Accessibility](https://docs.cypress.io/accessibility/get-started/introduction) — first-party Cypress Cloud product, out-of-test, runs axe against captured DOM snapshots after the fact. Paid, no in-test cost, separate dashboards.

```js title="contact-form.cy.ts"
const wcag22aa = {
  runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
}

describe("Contact form a11y", () => {
  beforeEach(() => {
    cy.visit("/contact")
    cy.injectAxe()
  })

  it("meets WCAG 2.2 AA", () => {
    cy.checkA11y(null, wcag22aa)
  })

  it("error states stay accessible", () => {
    cy.get("#email").type("invalid")
    cy.get("form").submit()
    cy.checkA11y(null, wcag22aa)
  })
})
```

**Component tests** run axe against a rendered component with [`jest-axe`](https://github.com/nickcolley/jest-axe) (or `vitest-axe`):

```jsx title="SignupForm.test.jsx"
import { render } from "@testing-library/react"
import { axe, toHaveNoViolations } from "jest-axe"
import { SignupForm } from "./SignupForm"

expect.extend(toHaveNoViolations)

test("signup form has no detectable violations", async () => {
  const { container } = render(<SignupForm />)
  expect(await axe(container)).toHaveNoViolations()
})
```

JSDOM does not do layout or paint, so colour-contrast checks [do not work there](https://github.com/nickcolley/jest-axe#checks-that-do-not-work-in-jest-axe). Contrast belongs in the browser-based layers.

For React 18 and later, do not reach for the old `@axe-core/react` development overlay: its [README](https://github.com/dequelabs/axe-core-npm/blob/develop/packages/react/README.md) says it does not support them.

### Result categories — and the trap

axe-core returns four buckets, and a CI integration that only consumes `violations` is leaving signal on the floor.

```mermaid
%% Diagram: axe-core result categories and what to do with each
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Run["axe.run() result"]
    Run --> V["violations\ndefinite failures"]
    Run --> P["passes\ndefinite passes"]
    Run --> I["incomplete\nrule could not decide,\nneeds human review"]
    Run --> N["inapplicable\nrule did not match\nanything on page"]

    V --> VA["Fail build\n(CI gate)"]
    P --> PA["Coverage telemetry\n(no action)"]
    I --> IA["Annotate PR /\nqueue for next\nmanual pass"]
    N --> NA["Wiring telemetry\n(no action)"]
```

*axe-core returns four buckets per run. A pipeline that only reads `violations` throws away the natural queue for manual review.*

| Category         | Meaning                                | Recommended CI action                       |
| ---------------- | -------------------------------------- | ------------------------------------------- |
| **violations**   | Definite failures                      | Fail build.                                 |
| **passes**       | Definite passes                        | None (useful as a coverage telemetry).      |
| **incomplete**   | Rule could not decide; needs a human   | Annotate PR, queue for next manual pass.    |
| **inapplicable** | Rule did not match anything on page    | None (telemetry that the rule was wired).   |

> [!TIP]
> Pipe `incomplete` results into a tracker (Linear / Jira label, or a Slack digest) instead of dropping them. These are exactly the items axe-core thinks _might_ be wrong; they are the highest-value queue for manual triage.

## Tool deep-dive: Pa11y and HTML CodeSniffer

[Pa11y](https://github.com/pa11y/pa11y) and [Pa11y-CI](https://github.com/pa11y/pa11y-ci) sit beside axe-core rather than replacing it. Their value is running two independent rule engines side by side: HTML CodeSniffer (the default) and axe-core. Pa11y 10 and Pa11y-CI 5, current at the end of 2026, need Node.js 22.13+ or 24+ and bundle axe-core 4.13.[^5]

### Why run two engines

| Aspect            | HTML CodeSniffer (Pa11y default)         | axe-core                                                     |
| ----------------- | ---------------------------------------- | ------------------------------------------------------------ |
| Result model      | Errors, warnings, notices                | Violations, passes, incomplete, inapplicable                 |
| Reported by Pa11y | Errors only, unless you opt in           | Critical and serious impact become errors                    |
| Standard setting  | Honours `standard` (`WCAG2AA` and so on) | Selected by axe's own tags                                   |

The two engines implement checks differently and will disagree on real pages. `runners: ['axe', 'htmlcs']` reports the union.

Watch the second row, because it differs from running axe directly. Pa11y maps axe's impact to its own levels: `moderate` violations become warnings and `minor` ones notices, both hidden by default. In the other direction, `incomplete` results with serious or critical impact surface as errors unless you cap them with `levelCapWhenNeedsReview`, which can be why a new gate is red on day one.

### Pa11y-CI as a deploy-time gate

```jsonc title=".pa11yci.json"
{
  "defaults": {
    "runners": ["axe", "htmlcs"],
    "standard": "WCAG2AA",
    "timeout": 30000,
    "wait": 1000,
    "reporters": ["cli", ["json", { "fileName": "./pa11y-ci-results.json" }]]
  },
  "urls": [
    "http://localhost:4321/",
    "http://localhost:4321/contact",
    "http://localhost:4321/checkout"
  ]
}
```

A minimal GitHub Actions wiring:

```yaml title=".github/workflows/a11y.yml"
name: Accessibility
on: [push, pull_request]

jobs:
  a11y:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npm ci
      - run: npm run build
      - run: npm run preview &
      - run: npx wait-on http://localhost:4321

      - name: Pa11y CI
        run: npx pa11y-ci

      - name: Upload results
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: pa11y-report
          path: pa11y-ci-results.json
```

Pa11y scans the rendered DOM, so the page must be ready before the scan. Use `wait` for a fixed delay or `actions` to drive the page to a meaningful state:

```jsonc title=".pa11yci.json"
{
  "urls": [
    {
      "url": "http://localhost:4321/login",
      "actions": [
        "set field #email to test@example.com",
        "set field #password to password123",
        "click element #submit",
        "wait for element #dashboard to be visible"
      ]
    }
  ]
}
```

## Static analysis: eslint-plugin-jsx-a11y

[`eslint-plugin-jsx-a11y`](https://github.com/jsx-eslint/eslint-plugin-jsx-a11y) (36 active rules in the 6.10 line, plus three deprecated ones: `accessible-emoji`, `label-has-for`, `no-onchange`) walks the JSX AST at lint time and catches the obvious mistakes _before_ they reach the test runner. No runtime cost, fast feedback in the editor. It is the cheapest part of the pipeline and easy to under-configure.

The recommended config buckets the rules:

| Bucket           | Representative rules                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Alternative text | `alt-text`, `img-redundant-alt`                                                                                                       |
| ARIA validity    | `aria-props`, `aria-proptypes`, `aria-role`, `aria-unsupported-elements`, `role-has-required-aria-props`, `role-supports-aria-props`  |
| Semantic HTML    | `anchor-has-content`, `anchor-is-valid`, `heading-has-content`                                                                        |
| Interaction      | `click-events-have-key-events`, `no-static-element-interactions`, `interactive-supports-focus`                                        |
| Labels           | `label-has-associated-control`, `control-has-associated-label`                                                                        |

A flat config that handles two common framework footguns (router `Link` components and conditional handlers):

```js title="eslint.config.mjs"
import js from "@eslint/js"
import jsxA11y from "eslint-plugin-jsx-a11y"

export default [
  js.configs.recommended,
  {
    files: ["**/*.{js,jsx}"],
    ...jsxA11y.flatConfigs.recommended,
  },
  {
    files: ["**/*.{js,jsx}"],
    rules: {
      "jsx-a11y/anchor-is-valid": ["error", { components: ["Link"], specialLink: ["to"] }],
      "jsx-a11y/no-static-element-interactions": [
        "error",
        { allowExpressionValues: true, handlers: ["onClick"] },
      ],
    },
  },
]
```

Use flat config: ESLint 10 [removed the `.eslintrc` format](https://eslint.org/docs/latest/use/migrate-to-10.0.0). Check the plugin's peer dependency before upgrading, too: 6.10.2 declares support up to ESLint 9.

### What lint cannot see

Static analysis works on _what is written_, not on _what renders_. The systematic blind spots are:

- **Runtime focus management** — focus moved by an effect, returned on close, trapped in modals.
- **Live-region behaviour** — `aria-live` polite-vs-assertive at runtime.
- **Dynamic content quality** — `alt={user.bio}` passes lint but says nothing if `user.bio === ""`.
- **Cross-component label associations** — `<Field label={...}/>` where the `for/id` wiring lives in another file.
- **Third-party components** — anything that renders outside JSX you control.

Treat lint as the _floor_, not the ceiling. Its job is to keep developers from spending CI cycles on issues caught at keystroke.

## Browser extensions: WAVE and axe DevTools

Browser extensions are interactive tools for humans, not pipeline components.

### WAVE

- The [extension](https://wave.webaim.org/extension/) runs entirely in the browser, so it works on intranet, password-protected and sensitive pages.
- A visual overlay annotates issues on the page, which helps non-engineering stakeholders.
- Many of its alerts need judgement; it is not a CI gate.
- Best use: developer education, and walking PMs and designers through real issues on their own pages.

### axe DevTools (browser extension)

- Built on the same engine as `@axe-core/playwright`. Results line up with CI when the axe versions and rule tags match.
- "Intelligent Guided Tests" walk you through semi-automated checks that rules alone cannot settle. Deque [claims](https://www.deque.com/axe/devtools/) up to 80% of issues can be identified with its tools.
- Best use: resolving an `incomplete` from CI, or debugging one violation in context.

## Lighthouse: useful, not authoritative

Lighthouse uses axe-core under the hood but runs a subset of its rules, around 50–60 weighted audits in recent releases[^6], weighted by axe's user-impact ratings. That makes it a health check, not a compliance signal:

- It runs fewer rules than axe-core.
- It audits one state of one page. Menus, dialogs and error states it never opens are never tested.
- The score is a weighted pass rate, so a high number can hide a complete barrier.

Use Lighthouse for the "is this page in the ballpark" question and as a Lighthouse CI assertion (see [Quality gates](#quality-gates)). Use axe-core directly when you need to trust the result.

## Manual testing: the irreducible ~42%

Roughly 42% of WCAG 2.2 AA criteria cannot be automated[^2]; the partially detectable bucket (~45%) still needs human judgement to interpret. Two passes carry most of the weight: keyboard navigation and screen readers.

### Keyboard navigation pass

Engines cannot tell you whether a tab order makes _sense_. The protocol is mechanical and short.

**Keys to exercise:**

- `Tab` / `Shift+Tab` — forward and backward through interactive elements.
- `Enter` / `Space` — activate buttons and links.
- Arrow keys — within widgets (menus, tabs, listbox, autocomplete).
- `Escape` — close modals, dropdowns, dismiss popovers.

**What to verify on every page:**

1. **Coverage** — every action you can complete with a mouse you can also complete with a keyboard.
2. **Order** — tab sequence follows visual layout (top-to-bottom, left-to-right in LTR).
3. **Visible indicator** — every focusable element has a visible focus style. The presence requirement is [WCAG 2.4.7 Focus Visible](https://www.w3.org/WAI/WCAG22/Understanding/focus-visible.html) (Level AA); shape and contrast thresholds (≥2 CSS-px equivalent perimeter, ≥3:1 contrast) live in [WCAG 2.4.13 Focus Appearance](https://www.w3.org/WAI/WCAG22/Understanding/focus-appearance.html) (Level AAA).
4. **Not entirely obscured** — sticky headers, cookie banners, and bottom sheets must not completely cover the focused element. This is [WCAG 2.4.11 Focus Not Obscured (Minimum)](https://www.w3.org/WAI/WCAG22/Understanding/focus-not-obscured-minimum.html), new in WCAG 2.2 at Level AA.
5. **No traps** — `Tab` always escapes; the [WCAG 2.1.2 No Keyboard Trap](https://www.w3.org/WAI/WCAG22/Understanding/no-keyboard-trap.html) bar.
6. **Modal focus** — focus moves into the modal on open, is trapped inside until close, returns to the trigger on close.

> [!CAUTION]
> The most common single bug in SPAs: route changes leave focus on the link that was clicked. Users hear nothing announced and must `Tab` through the entire previous page to reach new content. Move focus to the new view's main heading or main element after every navigation.

```js title="spa-route-focus.js"
function handleRouteChange() {
  const main = document.querySelector("main")
  if (!main) return
  main.setAttribute("tabindex", "-1")
  main.focus()
  main.addEventListener("blur", () => main.removeAttribute("tabindex"), { once: true })
}
```

### Screen reader pass

Screen readers reveal everything that the accessibility tree exposes — mislabelled fields, broken associations, missing live-region announcements. The matrix is platform-pinned.

| Surface | Screen reader | Share (WebAIM #11, 2026) | When to test                                            |
| ------- | ------------- | -----------------------: | ------------------------------------------------------- |
| Windows | JAWS          |            55.0% primary | Required. Largest desktop share.                        |
| Windows | NVDA          |            32.9% primary | Required. Free, and exposes structural defects.         |
| macOS   | VoiceOver     |             6.5% primary | Required for Apple-skewed audiences.                    |
| iOS     | VoiceOver     |      72.2% commonly used | Required for any consumer mobile flow.                  |
| Android | TalkBack      |      29.5% commonly used | Required for any consumer mobile flow.                  |

Source: [WebAIM Screen Reader User Survey #11](https://webaim.org/projects/screenreadersurvey11/) (July–August 2026, 1,780 responses). The desktop and mobile columns are on different bases: desktop is the one primary screen reader, mobile is every screen reader the respondent commonly uses. Regional splits are large; NVDA is far ahead of JAWS in Asia, for example.

> [!NOTE]
> NVDA and JAWS do not behave identically: JAWS applies more heuristics to fill in missing information, which can hide a defect that NVDA exposes. Test on both.

**Per-page protocol:**

1. Read the entire page in browse / reading mode (not just interactive elements).
2. Walk the primary user flow with the screen reader on (forms, checkout, search).
3. Verify dynamic content announces — live regions, error states, "loading" / "loaded" transitions.
4. Force errors and verify recovery: can the user understand the error and fix it without sighted help?

### Content quality assessment

These are the criteria where automation gives you nothing usable.

- **Alternative text** ([1.1.1](https://www.w3.org/WAI/WCAG22/Understanding/non-text-content.html)) — does the alt convey the image's _purpose in context_? "Graph" passes lint. "Sales rose 25% from Q1 to Q3" actually communicates.
- **Meaningful sequence** ([1.3.2](https://www.w3.org/WAI/WCAG22/Understanding/meaningful-sequence.html)) — when CSS positioning is ignored, is the DOM order still coherent? Screen readers follow DOM, not visual layout.
- **Link purpose** ([2.4.4](https://www.w3.org/WAI/WCAG22/Understanding/link-purpose-in-context.html)) — can a user understand each link out of context? "Click here" fails; "Download annual report (PDF, 2.4 MB)" succeeds.
- **Error suggestions** ([3.3.3](https://www.w3.org/WAI/WCAG22/Understanding/error-suggestion.html)) — does the error tell the user how to recover? "Invalid input" fails; "Email must contain @" succeeds.

## Triage and prioritisation

Not all violations are equal. The two axes that matter operationally are **user impact** and **WCAG conformance level**.

### Severity framework

| Severity     | Definition                                  | Examples                                                                | Response         |
| ------------ | ------------------------------------------- | ----------------------------------------------------------------------- | ---------------- |
| **Critical** | Complete barrier — task cannot be completed | No keyboard access to submit, missing form labels, keyboard trap        | Fix immediately  |
| **Serious**  | Major difficulty — task very hard          | Poor contrast, confusing focus order, missing error identification      | Fix this sprint  |
| **Moderate** | Inconvenience — task is harder              | Redundant alt, minor contrast issues, verbose labels                    | Fix this quarter |
| **Minor**    | Best practice — not a barrier               | Missing landmark roles, suboptimal heading levels                       | Backlog          |

axe-core attaches its own `impact` field (`minor` → `critical`); it is a defensible default seed for triage. Map it to the table above; do not invent a parallel severity scheme.

### WCAG level mapping

| WCAG level       | User impact                                | Legal exposure (typical)            |
| ---------------- | ------------------------------------------ | ----------------------------------- |
| **Level A**      | Complete barriers — assistive tech fails   | High; baseline conformance.         |
| **Level AA**     | Significant barriers — tasks very hard     | High; the regulatory target most jurisdictions adopt (EAA, ADA case law, Section 508 by reference). |
| **Level AAA**    | Maximum accessibility — specialised        | Low; not universally required.      |

### Issue documentation

Track issues with enough context that a developer can fix them without re-running the audit:

```markdown
## Issue: Missing label on email input

**Severity**: Critical (axe impact: critical)
**WCAG**: 1.3.1 Info and Relationships (Level A)
**Page**: /checkout
**Tool**: axe-core (violations[0])

### Description

Email input field has no programmatic label. Screen-reader users cannot identify the field's purpose.

### Current markup

`<input type="email" name="email" placeholder="Email">`

### Recommended fix

`<label for="checkout-email">Email address</label>`
`<input type="email" id="checkout-email" name="email">`

### Verification

- [ ] axe-core passes
- [ ] NVDA announces "Email address, edit"
- [ ] Label visible and associated
```

## CI/CD pipeline architecture

The shape that holds up in practice is a three-stage funnel. Each stage runs only what makes sense for its latency budget.

```mermaid
%% Diagram: Three-stage accessibility CI/CD funnel
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph S1["Stage 1 — pre-commit (sub-second)"]
        direction TB
        S1A["eslint-plugin-jsx-a11y\n(static AST)"]
    end

    subgraph S2["Stage 2 — pull request (seconds–minutes)"]
        direction TB
        S2A["jest-axe / vitest-axe\n(component)"]
        S2B["Playwright + @axe-core/playwright\n(E2E)"]
        S2A --> S2B
    end

    subgraph S3["Stage 3 — pre-deploy (minutes)"]
        direction TB
        S3A["Pa11y-CI\naxe + HTMLCS"]
        S3B["Lighthouse CI\ncategory score floor"]
        S3A --> S3B
    end

    subgraph OUT["Outputs"]
        direction TB
        VIO["violations\n→ fail build"]
        INC["incomplete\n→ tracker / digest"]
        TRI["manual triage queue"]
        VIO --> INC
        INC --> TRI
    end

    S1 --> S2
    S2 --> S3
    S3 --> OUT
```

*Three-stage accessibility funnel: each stage's tool is matched to its latency budget; outputs split into a build-failing `violations` lane and a manual-triage lane.*

### Stage 1 — pre-commit (development time)

With [Husky](https://typicode.github.io/husky/get-started.html) and lint-staged, the hook is a one-line file:

```bash title=".husky/pre-commit"
npx lint-staged
```

```jsonc title="package.json"
{
  "lint-staged": {
    "*.{js,jsx}": ["eslint --fix"]
  }
}
```

A pre-commit hook has to finish in seconds, so lint is the only accessibility check that belongs there.

### Stage 2 — pull request (automated tests)

```yaml title=".github/workflows/pr.yml"
name: PR Checks
on: pull_request

jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npm ci

      - name: Lint (includes a11y rules)
        run: npm run lint

      - name: Component + unit tests (jest-axe)
        run: npm test

      - name: E2E tests (Playwright + axe-core)
        run: npx playwright test
```

PR-time runs axe-core on the rendered DOM that your tests already exercise. This is where most regressions get caught. Keep the suite small enough that every PR runs it; expand only when you can hold it under the team's "PR feels fast" threshold.

### Stage 3 — pre-deploy (full audit)

```yaml title=".github/workflows/deploy.yml"
name: Deploy
on:
  push:
    branches: [main]

jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: "22"
      - run: npm ci
      - run: npm run build
      - run: npm run preview &
      - run: npx wait-on http://localhost:4321

      - name: Pa11y-CI (dual runner)
        run: npx pa11y-ci

      - name: Lighthouse CI
        run: npx lhci autorun

  deploy:
    needs: audit
    runs-on: ubuntu-latest
    steps:
      - name: Deploy to production
        run: ./deploy.sh
```

Pa11y-CI's dual-runner pass and Lighthouse-CI's accessibility category catch what unit-level axe-core invocations missed because their fixtures didn't exercise that path. This is also the natural place to archive the JSON reports for audit trail.

### Quality gates

Set thresholds that prevent regressions without forcing a perfection-or-block stance.

```js title="lighthouserc.js"
module.exports = {
  ci: {
    collect: {
      url: ["http://localhost:4321/", "http://localhost:4321/contact"],
    },
    assert: {
      assertions: {
        "categories:accessibility": ["error", { minScore: 0.9 }],
        "color-contrast": "error",
        "document-title": "error",
        "html-has-lang": "error",
        "meta-viewport": "error",
      },
    },
  },
}
```

Pa11y-CI's `threshold` works the same way: it is the issue count tolerated for each URL.

```jsonc title=".pa11yci.json"
{
  "defaults": {
    "threshold": 0
  }
}
```

Zero is the right target for new codebases. For legacy ones, snapshot today's count and ratchet down:

```jsonc
{
  "defaults": {
    "threshold": 15
  }
}
```

Drop the threshold by one every time you fix a violation; never raise it.

## Practical takeaways

- Do not mix up the numbers: Deque's 57% is issue volume; Accessible.org's 13/45/42% is a split of criteria; rule and audit counts say nothing about either.
- Use `eslint-plugin-jsx-a11y` as the floor. It is free in latency and catches the obvious mistakes that should never burn CI cycles.
- Use axe-core as the spine. Gate PR builds on `violations`, but pipe `incomplete` somewhere a human will read it.
- Use Pa11y-CI's dual-runner mode pre-deploy to recover the union of axe + HTMLCS coverage.
- Use Lighthouse for fast feedback and as a Lighthouse-CI score floor; do not treat it as compliance evidence.
- Manual keyboard and screen-reader passes are non-negotiable for every release. Define them as a checklist, time-box them, and assign them.
- Test JAWS, NVDA and VoiceOver on desktop, and VoiceOver and TalkBack on mobile. JAWS leads on desktop and VoiceOver leads on mobile.[^7]

## Terminology

- **axe-core** — open-source accessibility engine maintained by Deque; powers most modern integrations.
- **HTML CodeSniffer (HTMLCS)** — an independent rule engine, Pa11y's default runner.
- **AST (abstract syntax tree)** — the code representation that `eslint-plugin-jsx-a11y` walks.
- **incomplete (axe-core)** — a check the engine could not decide; not a definite violation.
- **Quality gate** — an automated check that blocks a merge or deploy when a threshold is breached.

## References

### Specifications

- [WCAG 2.2 W3C Recommendation](https://www.w3.org/TR/WCAG22/) — normative success criteria.
- [Understanding WCAG 2.2](https://www.w3.org/WAI/WCAG22/Understanding/) — techniques and intent for each criterion.
- [W3C ACT Rules](https://www.w3.org/WAI/standards-guidelines/act/rules/) — Accessibility Conformance Testing rules.
- [What's New in WCAG 2.2](https://www.w3.org/WAI/standards-guidelines/wcag/new-in-22/) — the nine new criteria and the 4.1.1 removal.

### Official documentation

- [axe-core GitHub repository](https://github.com/dequelabs/axe-core) — source, manifesto, release notes.
- [axe-core rule descriptions](https://dequeuniversity.com/rules/axe/html) — current rule list.
- [axe-core API documentation](https://www.deque.com/axe/core-documentation/api-documentation/) — `axe.run`, `getRules`, configuration shape.
- [Pa11y documentation](https://github.com/pa11y/pa11y) — runners, configuration, actions.
- [Pa11y-CI repository](https://github.com/pa11y/pa11y-ci) — CI integration and reporters.
- [eslint-plugin-jsx-a11y repository](https://github.com/jsx-eslint/eslint-plugin-jsx-a11y) — rule list and configs.
- [Playwright accessibility testing](https://playwright.dev/docs/accessibility-testing) — `@axe-core/playwright`.
- [Cypress Accessibility documentation](https://docs.cypress.io/accessibility/get-started/introduction) — the Cloud product.
- [Lighthouse accessibility scoring](https://developer.chrome.com/docs/lighthouse/accessibility/scoring) — weighting model.

### Research

- [Deque: Automated testing identifies 57% of issues](https://www.deque.com/blog/automated-testing-study-identifies-57-percent-of-digital-accessibility-issues/) — headline and synopsis.
- [The Automated Accessibility Coverage Report (Deque)](https://www.deque.com/automated-accessibility-coverage-report/) — full report.
- [Accessible.org: What percentage of WCAG can be automated?](https://accessible.org/automated-scans-wcag/) — criteria-level analysis.
- [WebAIM Screen Reader User Survey #11](https://webaim.org/projects/screenreadersurvey11/) — screen-reader usage.
- [WebAIM Million](https://webaim.org/projects/million/) — annual analysis of home-page accessibility.

### Tools

- [axe DevTools](https://www.deque.com/axe/devtools/) — interactive testing.
- [WAVE](https://wave.webaim.org/) — visual overlay.
- [NVDA](https://www.nvaccess.org/) — free Windows screen reader.
- [JAWS](https://www.freedomscientific.com/products/software/jaws/) — commercial Windows screen reader.

[^1]: The full report — *The Automated Accessibility Coverage Report* — analyzes anonymized audit data from 2,000+ audits across 13,000+ pages and ~300,000 issues, with axe-core as the engine. The headline figure is 57.38% of issues by volume. [Deque](https://www.deque.com/automated-accessibility-coverage-report/).

[^2]: [Accessible.org's analysis](https://accessible.org/automated-scans-wcag/) of WCAG 2.2 AA's 55 success criteria splits them into 7 (~13%) flagged with mostly accurate detection, 25 (~45%) partially detectable, and 23 (~42%) not detectable by automation.

[^3]: [axe-core README — About axe (manifesto)](https://github.com/dequelabs/axe-core?tab=readme-ov-file#about-axe).

[^4]: [Deque: axe-core 4.1 release notes](https://www.deque.com/blog/deque-releases-axe-core-4-1/). The post calls it "our well known mantra".

[^5]: [Pa11y-CI migration notes](https://github.com/pa11y/pa11y-ci/blob/main/MIGRATION.md) and [Pa11y migration notes](https://github.com/pa11y/pa11y/blob/main/MIGRATION.md).

[^6]: [DebugBear — Understanding Lighthouse accessibility audit reports](https://www.debugbear.com/blog/lighthouse-accessibility) and [Chrome for Developers — Lighthouse accessibility scoring](https://developer.chrome.com/docs/lighthouse/accessibility/scoring) describe the subset and the weighting. The audit count depends on the version.

[^7]: [WebAIM Screen Reader User Survey #11 (2026)](https://webaim.org/projects/screenreadersurvey11/). Primary desktop screen reader: JAWS 55.0%, NVDA 32.9%, VoiceOver 6.5%. Commonly used mobile screen readers: VoiceOver 72.2%, TalkBack 29.5%.
