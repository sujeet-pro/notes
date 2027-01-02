---
title: HTTP Security Principles
description: "Which HTTP response headers harden a web application, what each one actually stops, and how to roll out CSP, HSTS and framing protection without breaking the site."
date: 2022-04-17
lastVerified: 2027-01-02
tags: ["web-foundations", security]
---
# HTTP Security Principles

A browser will enforce a surprising amount of security policy on your behalf, but only if the server asks. The asking happens in response headers. They are cheap to add, they apply to every page at once, and they limit the damage when application code has a bug.

They do not fix that bug. A header is a seat belt, not a driving lesson.

## What each header is for

| Header | Stops or limits |
| :--- | :--- |
| `Strict-Transport-Security` | Plain-HTTP requests, and clicking through certificate errors |
| `Content-Security-Policy` | Execution of injected script, unwanted resource loads, framing |
| `X-Frame-Options` | Clickjacking (older mechanism) |
| `X-Content-Type-Options` | The browser guessing a different content type |
| `Referrer-Policy` | URLs leaking to other sites |
| `Permissions-Policy` | Pages and embeds using camera, microphone, location and so on |
| `Cross-Origin-*-Policy` | Cross-origin window access and side-channel leaks |

## HSTS: never speak plain HTTP again

Anything sent over an unencrypted connection can be read or rewritten by whoever sits on the path: a hostile Wi-Fi hotspot, a compromised router, an ISP with ideas. Redirecting HTTP to HTTPS is not enough, because the first request still leaves in the clear and an attacker can answer it instead of you.

HTTP Strict Transport Security ([RFC 6797](https://www.rfc-editor.org/rfc/rfc6797)) closes that gap. After the browser receives the header over HTTPS, it remembers the host for `max-age` seconds and upgrades every later request itself.

```mermaid
sequenceDiagram
    participant B as Browser
    participant S as example.com

    B->>S: GET http://example.com (first visit)
    S-->>B: 301 to https://example.com
    B->>S: GET https://example.com
    S-->>B: 200 with Strict-Transport-Security
    Note over B: Host stored until max-age expires
    B->>B: Later http:// link is rewritten to https://
    B->>S: GET https://example.com
```

```http
Strict-Transport-Security: max-age=31536000; includeSubDomains
```

| Directive | Meaning |
| :--- | :--- |
| `max-age` | How long to remember the rule, in seconds |
| `includeSubDomains` | Apply it to every subdomain too |
| `preload` | Not part of RFC 6797. Signals consent to be added to the browsers' built-in list |

HSTS also removes the "proceed anyway" button. If the certificate is expired or wrong, the connection simply fails. That is the point, and it is also why you want certificate renewal automated first.

### The first-visit gap and the preload list

The header cannot protect a visitor who has never been to your site, or whose stored entry has expired. The [HSTS preload list](https://hstspreload.org/), compiled into browsers, covers that case. To be accepted a domain needs a `max-age` of at least one year, `includeSubDomains` and `preload`, plus an HTTP-to-HTTPS redirect.

Treat preloading as close to irreversible. Removal takes months to reach users, and `includeSubDomains` covers that forgotten internal tool which only ever spoke HTTP. Roll out in stages: a `max-age` of five minutes, then a week, then a month, checking for breakage at each step, and only then consider preload.

Since [Chrome 154](https://developer.chrome.com/release-notes/154) (late 2026), Chrome also asks the user before connecting to a public site over plain HTTP. That helps visitors, but it is no reason to drop the header: HSTS is a promise about your site specifically, and it forbids the fallback.

## Content Security Policy

[CSP](https://www.w3.org/TR/CSP3/) tells the browser where a page may load scripts, styles, frames and other resources from, and what it may execute. Its main job is to be the second line of defence against cross-site scripting (XSS): if an injection gets through your output encoding, the browser still refuses to run it.

### Why a list of trusted hosts is not enough

The obvious policy is an allowlist: `script-src 'self' https://cdn.example.com`. A [2016 Google study of real-world policies](https://research.google/pubs/csp-is-dead-long-live-csp-on-the-insecurity-of-whitelists-and-the-future-of-content-security-policy/) found that most could be bypassed, largely because allowlisted hosts served something an attacker could abuse, such as a JSONP endpoint or an old framework.

A *strict* CSP trusts individual scripts instead of hosts. The server generates a random nonce for every response, puts it in the header and on its own `<script>` tags, and injected markup cannot guess it. Static pages can use script hashes in the same way.

```http
Content-Security-Policy:
  script-src 'nonce-{RANDOM}' 'strict-dynamic';
  object-src 'none';
  base-uri 'none';
  frame-ancestors 'none'
```

`'strict-dynamic'` lets a trusted script load further scripts, so you do not have to list every URL a bundle or tag loader pulls in. See [web.dev's strict CSP guide](https://web.dev/articles/strict-csp) for fallbacks for older browsers.

### Directives worth knowing

| Directive | Controls | Falls back to `default-src` |
| :--- | :--- | :---: |
| `default-src` | Everything fetch-related not listed separately | n/a |
| `script-src` | Script execution | Yes |
| `object-src` | Plugins (`<object>`, `<embed>`) | Yes |
| `base-uri` | What `<base>` may point to | No |
| `form-action` | Where forms may submit | No |
| `frame-ancestors` | Who may frame this page | No |
| `upgrade-insecure-requests` | Rewrites `http:` subresources to `https:` | n/a |
| `report-uri`, `report-to` | Where violation reports go | n/a |

The "No" rows surprise people: `default-src 'none'` on its own still lets anyone frame the page.

### Roll it out in report-only mode

Send `Content-Security-Policy-Report-Only` first. The browser reports what it *would* have blocked and blocks nothing. Fix the violations that are yours (inline event handlers are the usual culprits), ignore the ones caused by browser extensions, then switch to the enforcing header. The pipeline for collecting those reports is covered in [CSP violation reporting](../../platform-engineering/observability/csp-violation-reporting-pipeline.md).

### Trusted Types

A nonce does not help when your own trusted script writes attacker-controlled text into `innerHTML`. [Trusted Types](https://www.w3.org/TR/trusted-types/) addresses this DOM-based XSS: with `require-trusted-types-for 'script'`, dangerous sinks reject plain strings and accept only values produced by a policy you wrote.

Chromium shipped it first; Firefox 148 and Safari 26 have since followed, so it now works in all major browsers.

## Clickjacking: who may frame you

In a clickjacking attack your page is loaded in an invisible frame on a hostile site, positioned so that the user's click on "Play video" lands on your "Delete account" button. The user is logged in, the click is real, and no token check will notice.

Two headers prevent it:

```http
Content-Security-Policy: frame-ancestors 'none'
X-Frame-Options: DENY
```

| Goal | `frame-ancestors` | `X-Frame-Options` |
| :--- | :--- | :--- |
| Nobody may frame | `'none'` | `DENY` |
| Same origin only | `'self'` | `SAMEORIGIN` |
| Specific partners | `'self' https://partner.example` | No working option |

Points that matter:

- `frame-ancestors` is the replacement. When both are present, browsers that support CSP Level 2 ignore `X-Frame-Options`. Keep the old header only for old clients.
- `frame-ancestors` checks every ancestor in the chain. Some older browsers compared `SAMEORIGIN` with the top-level page only, so a hostile frame in the middle slipped through.
- `ALLOW-FROM` is obsolete and ignored by modern browsers. Partner allowlists need CSP.
- Neither works from a `<meta>` tag. Send real headers.

## X-XSS-Protection: retire it

Some browsers once shipped a heuristic filter for reflected XSS, controlled by this header. Chrome removed its XSS Auditor in version 78, Edge dropped its filter, Safari removed it in 15.4, and Firefox never had one. The filters could also be abused to switch off legitimate scripts or leak information.

[OWASP's advice](https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html) is to leave it unset or to send `X-XSS-Protection: 0`. XSS protection comes from output encoding and CSP.

## The small headers

### X-Content-Type-Options

`nosniff` stops the browser second-guessing your `Content-Type`. Without it, a user upload served as plain text might be interpreted as HTML or script. It only works if the declared type is right, so set that too.

### Referrer-Policy

URLs often contain search terms, record IDs and, on a bad day, reset tokens. `strict-origin-when-cross-origin` sends the full URL to your own origin, only the origin to other HTTPS sites, and nothing when downgrading to HTTP. Modern browsers default to it; setting it makes the behaviour explicit. Use `no-referrer` on sensitive pages.

### Permissions-Policy

Turns browser features off for your page and everything it embeds:

```http
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

An empty list means nobody. A compromised third-party widget then cannot ask your users for their camera in your name.

### Cross-origin isolation

| Header | Effect |
| :--- | :--- |
| `Cross-Origin-Opener-Policy: same-origin` | Cuts the `window.opener` link with cross-origin pages |
| `Cross-Origin-Embedder-Policy: require-corp` | Only loads cross-origin resources that opt in |
| `Cross-Origin-Resource-Policy: same-origin` | Stops other origins embedding this resource |

COOP plus COEP makes a page *cross-origin isolated*, which unlocks `SharedArrayBuffer` and precise timers. COEP breaks third-party embeds that have not opted in, so enable it only when you need isolation.

### Cache-Control

Personal data sitting in a shared cache is a breach with extra steps. Send `Cache-Control: no-store` on sensitive responses.

## Cookies are headers too

`Set-Cookie` attributes belong in the same review:

```http
Set-Cookie: __Host-session=...; Secure; HttpOnly; SameSite=Lax; Path=/
```

`Secure` keeps the cookie off plain HTTP, `HttpOnly` hides it from JavaScript, `SameSite` limits cross-site sending, and the `__Host-` prefix stops a subdomain from overwriting it. The details and the traps are in [CSRF and CORS Defense](csrf-and-cors-defense.md).

## A starting set

```http
Strict-Transport-Security: max-age=31536000; includeSubDomains
Content-Security-Policy: script-src 'nonce-{RANDOM}' 'strict-dynamic'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'
X-Content-Type-Options: nosniff
Referrer-Policy: strict-origin-when-cross-origin
Permissions-Policy: camera=(), microphone=(), geolocation=()
Cross-Origin-Opener-Policy: same-origin
```

Adjust before copying: `includeSubDomains` assumes every subdomain speaks HTTPS, the nonce needs a server that renders it, and `same-origin` opener policy breaks pop-up sign-in flows that rely on `window.opener` (`same-origin-allow-popups` is the softer option).

Set them in one place (the CDN, reverse proxy or a single middleware), then check what actually arrives with `curl -I` or the [HTTP Observatory](https://developer.mozilla.org/en-US/observatory). Headers that a proxy silently drops protect nobody.

## References

- [RFC 6797: HTTP Strict Transport Security](https://www.rfc-editor.org/rfc/rfc6797)
- [HSTS preload list submission](https://hstspreload.org/)
- [W3C Content Security Policy Level 3](https://www.w3.org/TR/CSP3/)
- [web.dev: Mitigate XSS with a strict CSP](https://web.dev/articles/strict-csp)
- [MDN: CSP frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors)
- [MDN: X-Frame-Options](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Frame-Options)
- [OWASP HTTP Headers Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/HTTP_Headers_Cheat_Sheet.html)
