---
title: "Chrome Developer Setup: Extensions, Profiles, and Shortcuts"
description: "Omnibox keyword shortcuts for instant Jira, Confluence, and AI tool access; profile isolation for multi-account workflows; browser-agnostic extensions; and what Manifest V3 changed for ad blockers — a Chrome configuration tuned for developer productivity in 2026."
date: 2026-01-28
lastVerified: 2027-01-02
tags: [productivity, "developer-experience", browser]
---
# Chrome Developer Setup: Extensions, Profiles, and Shortcuts

A Chrome configuration optimized for senior developers: omnibox keywords for instant navigation, browser-agnostic tooling for cross-browser testing, and profile isolation for multi-account workflows.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    autonumber
    participant U as User
    participant O as Omnibox
    participant Net as Browser nav

    U->>O: Type "j", space, then "123"
    O->>O: Lookup "j" in site-search registry
    O->>O: Match → Jira template, enter search mode
    U->>O: Press Enter
    O->>O: Substitute %s with "123"
    O->>Net: Navigate to resolved URL
    Net-->>U: Jira results or ticket page
```

*How a keyword like j 123 turns into a Jira URL — Chrome looks up the keyword, switches the omnibox into search mode, substitutes %s, and navigates.*

## The mental model

Chrome's omnibox functions as a command-line dispatcher when you wire it up with custom site search shortcuts. Each shortcut binds a keyword to a URL template containing `%s` as a query placeholder — typing `j 123` expands to `https://company.atlassian.net/secure/QuickSearch.jspa?searchString=123` and navigates there directly[^chrome-site-search].

The full setup boils down to five ideas:

1. **The omnibox is a dispatcher.** A keyword picks a URL template and the browser goes straight there, with no search results page in between.
2. **AI tool URL parameters are uneven.** As of late 2026, Perplexity's `?q=` submits the prompt; Claude's and ChatGPT's mostly just fill the box.
3. **Browser-agnostic tools mean portability.** Raindrop.io and Bitwarden follow you across Chrome, Firefox, Arc and Brave.
4. **Profiles separate contexts.** Each has its own cookies, extensions and search engines.
5. **Manifest V3 is here to stay.** Full-strength ad blocking now means Firefox, or an exception such as Brave.

The payoff: developers switch constantly between Jira, Confluence, AI tools and Google Workspace, and shortcuts turn each lookup into one keyboard action. The rest of this post is the catalogue I actually use, plus the trade-offs that come with the platform shifts of 2025–2026.

## Address bar keywords

Chrome's site search shortcuts (Settings → Search engine → Manage search engines and site search) let you define custom URL templates. Type the keyword followed by a space (or Tab), and Chrome enters "search mode" for that shortcut — your query replaces `%s` in the template[^chrome-site-search].

**Setup:** Navigate to `chrome://settings/searchEngines`, scroll to **Site search**, click **Add**.

Each shortcut stores three fields:

- **Name** — display label (for example, "Jira Quick Search").
- **Shortcut** — the keyword you type (`j`).
- **URL** — template with `%s` placeholder (`https://company.atlassian.net/secure/QuickSearch.jspa?searchString=%s`).

When you type `j 123` and press Enter, Chrome substitutes `123` for `%s` and navigates directly. The space after the keyword triggers search mode; Tab is an explicit alternative when the keyword overlaps with a domain.

> [!NOTE]
> **Site search shortcuts sync only as part of Chrome's settings sync.** Chromium syncs custom search engines under the **Settings** sync category[^chrome-sync], so they follow you when you are signed in with that category enabled; policy-managed and extension-controlled entries are not synced. There's no native export/import, so on devices outside your synced account you have to recreate them, or use a third-party shortcuts manager that supports JSON export.

### Development & work tools

> Replace `<your-company-name>` and `<your-project-code>` with your actual Jira/Atlassian values.

| Tool                    | Keyword | URL template                                                                                             | Example                                      |
| :---------------------- | :------ | :------------------------------------------------------------------------------------------------------- | :------------------------------------------- |
| **Jira (Smart Search)** | `j`     | `https://<your-company-name>.atlassian.net/secure/QuickSearch.jspa?searchString=%s`                      | `j PROJ-123` (jumps to ticket) or `j login bug` |
| **Jira (Project)**      | `jp`    | `https://<your-company-name>.atlassian.net/issues?jql=textfields~"%s" AND project="<your-project-code>"` | `jp checkout` (searches only this project)   |
| **Jira Ticket**         | `jt`    | `https://<your-company-name>.atlassian.net/browse/<your-project-code>-%s`                                | `jt 125` (opens ticket `<project-code>-125`) |
| **Confluence**          | `cf`    | `https://<your-company-name>.atlassian.net/wiki/search?text=%s`                                          | `cf onboarding`                              |
| **Bitbucket**           | `bb`    | `https://bitbucket.org/search?q=%s`                                                                      | `bb repo_name`                               |
| **Chrome Web Store**    | `ext`   | `https://chromewebstore.google.com/search/%s`                                                            | `ext json viewer`                            |

Jira's Smart Search (`QuickSearch.jspa`) is the high-leverage one: it accepts issue keys and free text, so `j PROJ-123` opens a ticket and `j login bug` searches across projects. The project-scoped `jp` shortcut adds a JQL `project="..."` filter to constrain results when you're heads-down on one codebase.

### AI tools

| Tool           | Keyword  | URL template                            | Status (late 2026)                                             |
| :------------- | :------- | :-------------------------------------- | :------------------------------------------------------------- |
| **Perplexity** | `p`      | `https://www.perplexity.ai/search?q=%s` | Works; auto-submits                                            |
| **Claude**     | `c`      | `https://claude.ai/new?q=%s`            | Pre-fills; does not auto-submit[^claude-q-broken]              |
| **ChatGPT**    | `gpt`    | `https://chatgpt.com/?q=%s`             | Pre-fills when signed in; auto-submit restricted since 2025    |
| **Gemini**     | `gemini` | Use `@gemini` in omnibox                | Native shortcut uses an internal header, not a URL parameter   |

The fragmentation matters because each tool has a different reason for being where it is:

- **Perplexity** still works as a one-shot research command — the `?q=` parameter both prefills *and* submits the query, so the result page renders without further interaction. It is the only one of these four where an omnibox query lands cleanly.
- **Claude.** `claude.ai/new?q=` stopped auto-submitting in early October 2025; users reported the change in a [GitHub bug report](https://github.com/anthropics/claude-code/issues/8827), which was closed as not planned because that repository only tracks Claude Code. In November 2026 third-party device tests, the parameter pre-filled the composer but did not send[^claude-q-broken], so you press Enter a second time.
- **ChatGPT.** Tenable published [TRA-2025-22](https://www.tenable.com/security/research/tra-2025-22) in July 2025: an attacker-controlled URL with `?q=` could one-click hijack a logged-in ChatGPT session via prompt injection. OpenAI's fix gates auto-submission on the `sec-fetch-site` header. In November 2026 third-party tests, a signed-in session only pre-filled the composer, while a signed-out web session still sent immediately[^claude-q-broken]. The behaviour is undocumented, so don't rely on it.
- **Gemini.** `gemini.google.com` does not honour `?q=` directly[^gemini-no-q]. Chrome's built-in `@gemini` shortcut works because the browser injects an internal `x-omnibox-gemini` header that the Gemini frontend respects; you trigger it by typing `@gemini`, then space or Tab. If you really want `?q=` semantics, the [Gemini URL Prompt extension](https://chromewebstore.google.com/detail/gemini-url-prompt-auto-prefill/gcooahlbfkojbacclfbofkcknbiopjan) injects the prompt into the input field client-side.

> [!TIP]
> Given the URL-parameter restrictions, I keep Perplexity as the default search engine on my personal profile and reach for `@gemini` or the Claude desktop app for everything else. The single omnibox is still the right interface — it's just that "auto-submit on `?q=`" is no longer a portable contract.

### Google Workspace

| Tool              | Keyword | URL template                                     | Example                 |
| :---------------- | :------ | :----------------------------------------------- | :---------------------- |
| **Google Sheets** | `sheet` | `https://docs.google.com/spreadsheets/u/0/?q=%s` | `sheet Q1 budget`       |
| **Google Docs**   | `doc`   | `https://docs.google.com/document/u/0/?q=%s`     | `doc meeting notes`     |
| **Google Drive**  | `dr`    | `https://drive.google.com/drive/search?q=%s`     | `dr project proposal`   |
| **Gmail**         | `gm`    | `https://mail.google.com/mail/u/0/#search/%s`    | `gm invoice from apple` |

The `/u/0/` segment selects the first logged-in Google account. `/u/1/` is the second, `/u/2/` the third, and so on; for multi-account workflows, create one shortcut per account index rather than swapping accounts in-app.

**Instant creation shortcuts:** Chrome recognises Google's `.new` TLDs natively. Type `sheet.new`, `doc.new`, `slides.new`, or `meet.new` directly in the omnibox to create a blank file or start a meeting — no custom shortcut required.

### Everything else

| Tool                | Keyword | URL template                                         | Example                |
| :------------------ | :------ | :--------------------------------------------------- | :--------------------- |
| **YouTube**         | `yt`    | `https://www.youtube.com/results?search_query=%s`    | `yt coding tutorial`   |
| **YouTube Music**   | `ym`    | `https://music.youtube.com/search?q=%s`              | `ym lo-fi beats`       |
| **Amazon**          | `az`    | `https://www.amazon.com/s?k=%s`                      | `az running shoes`     |
| **Google Maps**     | `map`   | `https://www.google.com/maps/search/%s`              | `map coffee near me`   |
| **Google Calendar** | `cal`   | `https://calendar.google.com/calendar/r/search?q=%s` | `cal standup`          |
| **Google Images**   | `img`   | `https://www.google.com/search?tbm=isch&q=%s`        | `img transparent logo` |
| **Define (Google)** | `def`   | `https://www.google.com/search?q=define+%s`          | `def esoteric`         |

`cal.new` creates a calendar event.

## Chrome profiles

Chrome profiles provide isolated browser environments — each profile carries its own cookies, history, extensions, bookmarks, and site search shortcuts. The isolation is what makes the rest of this setup work in practice for developers who:

- **Manage multiple accounts** — separate profiles for work Google account, personal account, and client accounts avoid the constant sign-in/sign-out churn that web apps inflict on shared sessions.
- **Test in clean environments** — a "testing" profile without extensions reveals how real users experience your site.
- **Maintain context boundaries** — work bookmarks, search engines, and extensions stay out of personal browsing.

**Creating profiles:** Click your profile avatar (top-right) → **Add** → sign in with a Google account, or use without an account for local-only profiles.

**Visual identification:** Assign distinct colours and names to each profile. Chrome paints the profile colour into the title bar so the active context is always visible.

**Profile sync:** When signed into a Google account, Chrome syncs bookmarks, history, passwords, and extensions across devices. Each profile syncs independently — work to work, personal to personal — with the carve-out from the [omnibox shortcut warning](#address-bar-keywords) above.

## Essential extensions

Browser-agnostic tools matter for anyone who tests across Chrome, Firefox, Arc, and Brave. The goal is to avoid lock-in while keeping a single workflow.

### Cross-browser sync

| Extension                               | Purpose                                                                                                                                                                                                       |
| :-------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **[Raindrop.io](https://raindrop.io/)** | Bookmark manager with browser extensions for Chrome, Firefox, Safari, and Edge. Syncs through Raindrop's servers (not browser-native sync), supports nested collections, tags, and full-text search.          |
| **[Bitwarden](https://bitwarden.com/)** | Open-source password manager with passkey storage. The browser extensions handle web autofill and sync through Bitwarden's servers (or a self-hosted server); the desktop app can pair with them for biometric unlock, but it is not a system-wide autofill tool. |

**Why Raindrop.io over browser bookmarks:** native bookmarks only sync within one browser ecosystem. Raindrop.io maintains a single library accessible from any browser — useful when you switch to Firefox to keep the original uBlock Origin or to Arc for its workspace features. The Chrome extension also supports Chrome's side panel, which keeps bookmarks one click away without leaving the current page.

**Important limitation:** Raindrop.io does not hook into the browser's built-in "Add bookmark" dialog; you save through Raindrop's own button or keyboard shortcut.

**Bitwarden passkey login (November 2025):** Bitwarden browser extensions for Chromium-based browsers can authenticate via WebAuthn PRF (Pseudo-Random Function), enabling phishing-resistant, passwordless login with a hardware key or platform authenticator. The PRF passkey extends to vault decryption, which makes "log in and unlock the vault in one tap" a real workflow. Up to five PRF-compatible passkeys per account, available on the free tier[^bw-passkey-login]. As of February 5, 2026, passkey vault unlock is generally available across the web app and Chromium-based browser extensions[^bw-passkey-unlock]. Since November 2026 the Windows 11 and macOS desktop apps can additionally register as native passkey providers (on Windows this needs the Microsoft Store build)[^bw-native-passkeys], so passkeys created or used outside the browser can route through Bitwarden too.

### React Developer Tools

[React Developer Tools](https://chromewebstore.google.com/detail/react-developer-tools/fmkadmapgofadopljbjfkapdkoienihi) adds **Components** and **Profiler** tabs to DevTools. What you actually use:

- **Components tab** — browse the component tree, inspect props/state, edit values in real time.
- **Profiler tab** — record render sessions, view flamegraphs showing which components rendered and how long each took.
- **Element sync** — selecting an element in the Elements panel highlights the corresponding React component.
- **Suspense / Server Components** — a "suspended by" view (added in 7.0) and the Suspense tab (on by default since 8.0) make Next.js / RSC suspension causes legible[^react-devtools-changelog].
- **React 19 hooks** — inspection support for `useOptimistic` and `useFormStatus` arrived in the 5.x line (2024)[^react-devtools-changelog].

The legacy Timeline profiler tab was removed in 8.0; use the browser's Performance panel, which includes React tracks[^react-devtools-changelog].

### Ad blocking under Manifest V3

[uBlock Origin Lite](https://chromewebstore.google.com/detail/ublock-origin-lite/ddkjiahejlhfcafbddmgiahcphecmpfh) is the MV3 successor to uBlock Origin in Chrome. It handles mainstream ads well and advanced trackers less well than the original.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph MV2["Manifest V2 (until Chrome 138)"]
        direction TB
        W2[webRequest API]
        W2 --> D2[Dynamic per-request decisions]
        D2 --> R2["Inject scriptlets, cosmetic filters,\ncustom rule sets"]
    end

    subgraph MV3["Manifest V3 (Chrome 139+)"]
        direction TB
        DNR[declarativeNetRequest API]
        DNR --> S3[Static rule declarations]
        S3 --> L3["~30k guaranteed enabled rules\n+ shared global pool"]
    end

    MV2 -. "July 2025 cutoff" .-> MV3
```

*Why uBlock Origin Lite is structurally weaker than the original — MV3 trades dynamic webRequest decisions for static DNR rules with a hard ceiling.*

Chrome 138 disabled Manifest V2 (MV2) extensions for all users in July 2025, and Chrome 139 (August 2025) removed the `ExtensionManifestV2Availability` enterprise policy that had previously kept MV2 alive[^mv2-timeline]. MV2 extensions on Chrome stable are disabled and cannot be re-enabled.

| Timeline                 | Event                                                                                |
| :----------------------- | :----------------------------------------------------------------------------------- |
| 2020                     | Manifest V3 introduced                                                               |
| October 2024             | Gradual MV2 disabling begins in Chrome stable                                        |
| Chrome 138 (June 2025)   | Last version that can run MV2, and from July 2025 only under the enterprise policy   |
| Chrome 139 (August 2025) | Enterprise policy removed; MV2 extensions stop working for all users                 |
| August 31, 2026          | Remaining MV2 extensions removed from the Chrome Web Store                           |

**Why MV3 limits ad blockers.** MV2's [`webRequest`](https://developer.chrome.com/docs/extensions/reference/api/webRequest) API let extensions intercept and modify network requests dynamically — that's how the original uBlock Origin made context-aware blocking decisions. MV3's [`declarativeNetRequest`](https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest) requires extensions to declare static filtering rules in advance: each extension is guaranteed 30,000 enabled static rules (`GUARANTEED_MINIMUM_STATIC_RULES`), with anything beyond that drawn from a shared global pool whose remaining capacity depends on what other installed extensions have already enabled. The result is that uBlock Origin Lite is, in the words of the uBlock Origin wiki, "a pared-down version of uBO with a best effort at converting filter lists" to an MV3-compliant approach[^ubo-lite-limits].

**Alternatives for full-fat blocking:**

- **Firefox** — Mozilla has stated it has no plans to deprecate MV2 and will give at least 12 months' notice if that ever changes; the original uBlock Origin still ships there[^firefox-mv2].
- **Brave** — since v1.81, Brave hosts MV2 builds of uBlock Origin, AdGuard, NoScript, and uMatrix on its own backend, installable from `brave://settings/extensions/v2`[^brave-mv2]. Brave Shields (the built-in Rust ad blocker) also runs independently of any extension API.
- **Opera** — said in September 2025 that existing MV2 extensions would keep working "for the foreseeable future"[^opera-mv2]. Treat this as a vendor commitment, not a guarantee, now that upstream Chromium has removed the MV2 code. Vivaldi, by contrast, signalled in mid-2026 that it was ending MV2 support[^vivaldi-mv2].

> [!CAUTION]
> "MV3 is fine for me" is a defensible position for casual browsing, but if your work depends on cosmetic filtering, scriptlet injection, or large custom rule sets (mainstream ad blockers ship lists in the hundreds of thousands), uBlock Origin Lite is structurally weaker. Plan for a second browser if you actually rely on those features.

### Claude in Chrome

[Claude in Chrome](https://claude.com/chrome) puts browser automation in a side panel: Claude can navigate, click, type, fill forms, read the DOM and console, and manage tabs.

It launched as a research preview for about 1,000 Max subscribers on August 25, 2025 ("[Piloting Claude for Chrome](https://claude.com/blog/claude-for-chrome)"), reached all paid plans in mid-December 2025, and became [generally available](https://claude.com/resources/articles/claude-in-chrome-generally-available) on August 26, 2026. As of late 2026 it supports[^claude-chrome-models]:

- **Multi-tab workflows:** group tabs so Claude can work across several pages.
- **Scheduled tasks:** browser tasks are now set up in Claude Desktop and need the computer awake with the app open.
- **Workflow recording:** record manual actions to teach a repeatable workflow (classic side panel only).
- **Permission modes:** "Manually approve" (formerly "Ask before acting"), "Automatically approve" (the default in the Cowork side panel, with a safety classifier checking each action) and "Skip all approvals"[^claude-chrome-permissions].
- **Claude Code integration:** Claude Code drives the same Chrome instance through Native Messaging, so you can build in the terminal and have Claude check the result in the browser. It needs extension version 1.0.36 or later[^claude-code-chrome].

It is included with every paid plan (Pro, Max, Ultra, Team and Enterprise) and not with Free, and it works with all public models[^claude-chrome-models].

> [!IMPORTANT]
> Claude in Chrome runs with your live browser session. Limit it to trusted sites, and switch to "Manually approve" until you have a sense of how a given site behaves. Prompt injection from page content is a real risk for any agent that controls a browser.

**My Claude workflow:**

| Surface                     | Use case                                                     |
| :-------------------------- | :----------------------------------------------------------- |
| **Desktop app** (`⌥ Space`) | Quick questions without context-switching                    |
| **Claude Code CLI + IDE**   | Coding tasks: debugging, refactoring, generation             |
| **Browser extension**       | Automation: filling forms, navigating sites, extracting data |

The split eliminates tool-switching: quick lookups in the desktop app, coding in the terminal, browser automation in Chrome.

## Takeaways

- Treat the omnibox as a command dispatcher, not a search bar. A few minutes of setup pays off on every lookup.
- Shortcuts travel only with Chrome's Settings sync and cannot be exported, so keep a copy of the templates.
- Use separate profiles for work, personal and testing.
- Keep bookmarks and passwords in tools that survive a change of browser.
- If you depend on full-strength content blocking, keep Firefox or Brave around.
- With any browser agent, the control that matters is the permission mode.

## References

- [Set default search engine and site search shortcuts](https://support.google.com/chrome/answer/95426), Chrome Help
- [Manage Chrome with multiple profiles](https://support.google.com/chrome/answer/2364824), Chrome Help
- [`chrome.declarativeNetRequest`](https://developer.chrome.com/docs/extensions/reference/api/declarativeNetRequest), Chrome for Developers
- [Resuming the transition to Manifest V3](https://developer.chrome.com/blog/resuming-the-transition-to-mv3), Chrome for Developers
- [React Developer Tools](https://react.dev/learn/react-developer-tools), React documentation
- [Log in with passkeys](https://bitwarden.com/help/login-with-passkeys/), Bitwarden Help
- [Firefox continues Manifest V2 support](https://www.bleepingcomputer.com/news/security/firefox-continues-manifest-v2-support-as-chrome-disables-mv2-ad-blockers/), BleepingComputer

[^chrome-site-search]: [Set default search engine and site search shortcuts](https://support.google.com/chrome/answer/95426) — Chrome Help Center.

[^chrome-sync]: [`user_selectable_type.cc`](https://github.com/chromium/chromium/blob/main/components/sync/base/user_selectable_type.cc) — Chromium source; the `kPreferences` (Settings) sync type includes `SEARCH_ENGINES`.

[^mv2-timeline]: [Manifest V2 support timeline](https://developer.chrome.com/docs/extensions/develop/migrate/mv2-deprecation-timeline) — Chrome for Developers; Chrome 138 was the final MV2-supporting version, Chrome 139 removed the `ExtensionManifestV2Availability` enterprise policy.

[^claude-q-broken]: [How to open ChatGPT, Claude, Gemini, Perplexity and Mistral with a prompt from a link](https://dev.to/davidgomezdev/how-to-open-chatgpt-claude-gemini-perplexity-and-mistral-with-a-prompt-from-a-link-tested-5db) — third-party device tests, November 2026 (undocumented behaviour); the October 2025 regression is reported in [anthropics/claude-code#8827](https://github.com/anthropics/claude-code/issues/8827).

[^gemini-no-q]: [Set prompt to AI Studio via URL query parameter](https://discuss.ai.google.dev/t/set-prompt-to-aistudio-via-url-query-parameter/77309) — Google AI Developers forum; Gemini relies on the `x-omnibox-gemini` header that Chrome injects when you trigger `@gemini`.

[^bw-passkey-login]: [Log into Bitwarden with a passkey](https://bitwarden.com/blog/log-into-bitwarden-with-a-passkey/): Bitwarden blog, updated November 18, 2025 (browser extension support, free plan, five passkeys); see also [Log in with passkeys](https://bitwarden.com/help/login-with-passkeys/).

[^bw-passkey-unlock]: [You can now unlock your vault with a passkey](https://community.bitwarden.com/t/you-can-now-unlock-your-vault-with-a-passkey/93556) — Bitwarden community announcement, February 5, 2026.

[^react-devtools-changelog]: [react-devtools CHANGELOG](https://github.com/facebook/react/blob/main/packages/react-devtools/CHANGELOG.md) — `useOptimistic` (5.0.1) and `useFormStatus` (5.2.0) support; "suspended by" (7.0.0, October 2025); Suspense tab on by default and Timeline tab removed (8.0.0, September 2026).

[^ubo-lite-limits]: [About Google Chrome's "This extension may soon no longer be supported"](https://github.com/gorhill/uBlock/wiki/About-Google-Chrome's-%22This-extension-may-soon-no-longer-be-supported%22) — uBlock Origin wiki.

[^firefox-mv2]: [Manifest V3 & Manifest V2 (March 2024 update)](https://blog.mozilla.org/addons/2024/03/13/manifest-v3-manifest-v2-march-2024-update/) — Mozilla Add-ons blog; reaffirmed indefinite MV2 support with at least 12 months' notice before any change.

[^brave-mv2]: [What Manifest V3 means for Brave Shields and the use of extensions in the Brave browser](https://brave.com/blog/brave-shields-manifest-v3/) — Brave; lists MV2 hosting for uBlock Origin, AdGuard, uMatrix, and NoScript, available at `brave://settings/extensions/v2` since v1.81.

[^claude-code-chrome]: [Use Claude Code with Chrome (beta)](https://code.claude.com/docs/en/chrome) — Claude Code docs; Native Messaging integration with version requirements.

[^claude-chrome-models]: [Get started with Claude in Chrome](https://support.claude.com/en/articles/12012173-get-started-with-claude-in-chrome) — Anthropic help centre; availability, capabilities, and model selection.

[^claude-chrome-permissions]: [Claude in Chrome permissions guide](https://support.claude.com/en/articles/12902446-claude-in-chrome-permissions-guide) — Anthropic help centre.

[^bw-native-passkeys]: [Integrate Bitwarden with Windows and macOS for native passkey creation and use](https://bitwarden.com/blog/integrate-bitwarden-native-passkeys/) — Bitwarden blog, November 18, 2026.

[^opera-mv2]: [Yes, you can still use MV2 extensions on Opera](https://blogs.opera.com/news/2025/09/mv2-extensions-opera/) — Opera, September 10, 2025.

[^vivaldi-mv2]: [Vivaldi clarifies what's happening to uBlock Origin and other MV2 extensions](https://piunikaweb.com/2026/07/13/vivaldi-ublock-origin-mv2-extensions-clarification) — PiunikaWeb, July 13, 2026 (reporting a Vivaldi team member's statement).
