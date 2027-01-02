---
title: "OAuth 2.0 and OIDC Flows: Authorization Code to PKCE"
description: "Walk through OAuth 2.0 authorization flows and OpenID Connect from first principles — covering PKCE, token lifecycle, client types, and why the implicit flow is deprecated in OAuth 2.1."
date: 2026-04-03
lastVerified: 2027-01-02
tags: [security, authentication, "web-security"]
---
# OAuth 2.0 and OIDC Flows: Authorization Code to PKCE

OAuth 2.0 is an authorization-delegation framework; OpenID Connect (OIDC) layers identity on top. This article walks the canonical OAuth 2.1 flow set — Authorization Code + PKCE, Device Authorization Grant, Client Credentials — explains how OIDC ID tokens, refresh-token rotation, DPoP, and the BFF pattern fit on top, and pins each design choice to the specific RFC or attack it answers, so a senior engineer can pick a flow, validate a token, and harden a deployment without re-deriving the threat model.

```mermaid
%% Diagram: Authorization Code + PKCE + OIDC end-to-end flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant User as User (Browser)
    participant Client as Client App
    participant AuthZ as Authorization Server
    participant API as Resource Server

    User->>Client: 1. Initiate login
    Client->>Client: Generate state, nonce, PKCE
    Client->>User: 2. Redirect to AuthZ
    User->>AuthZ: 3. Authorization request + PKCE challenge
    AuthZ->>User: 4. Authenticate & consent
    User->>Client: 5. Redirect with code + state
    Client->>AuthZ: 6. Exchange code + PKCE verifier
    AuthZ->>Client: 7. Access token + ID token + Refresh token
    Client->>API: 8. API request with access token
    API->>Client: 9. Protected resource
```

*End-to-end Authorization Code + PKCE + OIDC flow: the client generates state, nonce and PKCE values, the user authenticates and consents at the authorization server, and the client exchanges the code for access, refresh and ID tokens.*

## The model at a glance

OAuth 2.0 is an **authorization delegation framework**—it lets users grant applications limited access to their resources without sharing credentials. OIDC (OpenID Connect) is an **identity layer on top of OAuth**—it proves _who_ the user is via ID tokens. Four artefacts carry the whole model:

```mermaid
%% Diagram: OAuth 2.0 + OIDC token relationships
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph "Authorization (OAuth 2.0)"
        AC[Authorization Code]
        AT[Access Token]
        RT[Refresh Token]
        AC -->|Token Exchange| AT
        AT -->|Expired| RT
        RT -->|Rotation| AT
    end

    subgraph "Authentication (OIDC)"
        ID[ID Token]
        UI[UserInfo Endpoint]
    end

    AC -->|OIDC Extension| ID
    AT -->|Fetch Claims| UI
```

*How OAuth 2.0 authorization tokens (code, access, refresh) relate to the OIDC identity layer (ID token, UserInfo)—and how each one moves through the system.*

| Component              | Purpose                                     | Lifetime     | Audience              |
| ---------------------- | ------------------------------------------- | ------------ | --------------------- |
| **Authorization Code** | One-time credential for token exchange      | ~10 minutes  | Authorization server  |
| **Access Token**       | Resource access credential                  | 5-60 minutes | Resource server (API) |
| **Refresh Token**      | Long-lived credential for new access tokens | Days/weeks   | Authorization server  |
| **ID Token**           | Identity proof (JWT with user claims)       | Minutes      | Client application    |

### Key Design Principles

- **PKCE is the default** for all clients (OAuth 2.1)—prevents authorization code interception and injection
- **Tokens are bearer credentials**—possession equals authorization; protect accordingly
- **State prevents CSRF**; **nonce prevents replay**; **PKCE binds the code to the client**. They overlap (enforced PKCE also blocks CSRF), and sending all three is the safe habit
- **The implicit flow is gone** from OAuth 2.1—tokens in URLs leak via history, scripts and logs
- **Access tokens are for APIs; ID tokens are for clients**—never use ID tokens to call APIs

## OAuth 2.0 Core Architecture

### Four Defined Roles

OAuth 2.0 (RFC 6749) defines four roles that interact during authorization:

| Role                     | Description                                                 | Example               |
| ------------------------ | ----------------------------------------------------------- | --------------------- |
| **Resource Owner**       | Entity granting access to protected resources               | End user              |
| **Resource Server**      | Server hosting protected resources, validates access tokens | API server            |
| **Client**               | Application requesting access on behalf of resource owner   | Web/mobile app        |
| **Authorization Server** | Issues tokens after authenticating the resource owner       | Auth0, Okta, Keycloak |

**Design rationale**: OAuth separates the client from the resource owner. Instead of the client storing user credentials (the pre-OAuth antipattern), the client obtains tokens with specific scope and lifetime. This enables revocable, scoped access without credential exposure.

### Client Types

Clients are classified by their ability to maintain credential confidentiality:

| Type             | Can Store Secrets? | Examples                | Token Strategy        |
| ---------------- | ------------------ | ----------------------- | --------------------- |
| **Confidential** | Yes                | Server-side web apps    | Client secret + PKCE  |
| **Public**       | No                 | SPAs, mobile apps, CLIs | PKCE only (no secret) |

> **OAuth 2.1 (draft)**: The distinction matters less now, because clients of both types are expected to use PKCE ([§4.1.1][oauth21-pkce]). Confidential clients still use secrets (or, preferably, `private_key_jwt` / mTLS) for client authentication, but a secret alone does not stop a stolen code being injected into another session.

### Protocol Endpoints

| Endpoint            | Purpose                          | HTTP Method |
| ------------------- | -------------------------------- | ----------- |
| **Authorization**   | Obtain user consent via redirect | GET         |
| **Token**           | Exchange grants for tokens       | POST        |
| **Revocation**      | Invalidate tokens                | POST        |
| **Introspection**   | Validate token metadata          | POST        |
| **UserInfo** (OIDC) | Fetch user profile claims        | GET/POST    |

### Picking a flow

OAuth 2.1 narrows the canonical flow set to three, plus refresh tokens for session continuity. Everything else (Implicit, Resource Owner Password Credentials) is removed.[^oauth21-removed]

```mermaid
%% Diagram: OAuth 2.1 flow selection decision tree
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Start{Who is acting?}
    Start -->|End user present| HasUI{Can the device<br/>render a browser?}
    Start -->|No user — service to service| CC[Client Credentials<br/>RFC 6749 section 4.4]

    HasUI -->|Yes — browser, mobile,<br/>desktop, SPA| AC[Authorization Code<br/>+ PKCE<br/>RFC 6749 section 4.1 plus RFC 7636]
    HasUI -->|No / input-constrained<br/>TV, CLI, IoT| DC[Device Authorization Grant<br/>RFC 8628]

    AC --> Refresh{Need long-lived<br/>session?}
    DC --> Refresh
    Refresh -->|Yes| RT[Refresh Token + rotation<br/>or sender-constraint<br/>OAuth 2.1]
    Refresh -->|No| Done([Issue access token only])

    AC -. Identity needed .-> OIDC[Add openid scope —<br/>OIDC Core 1.0 ID Token]
    DC -. Identity needed .-> OIDC

    Implicit[Implicit grant]
    ROPC[Resource Owner Password]
    Implicit -.->|Removed in OAuth 2_1| AC
    ROPC -.->|Removed in OAuth 2_1| AC

    classDef removed stroke:#c33,stroke-width:2px,stroke-dasharray: 4 2
    class Implicit,ROPC removed
```

*Flow-selection decision tree: Authorization Code + PKCE when there is an end user and a browser, Device Authorization Grant for input-constrained devices, Client Credentials for service-to-service. OAuth 2.1 drops the implicit and password grants.*

| Caller                   | Device capability                | Canonical flow                                          | Identity layer                  |
| ------------------------ | -------------------------------- | ------------------------------------------------------- | ------------------------------- |
| End user                 | Browser-capable (web, SPA, mobile, desktop) | **Authorization Code + PKCE** ([RFC 6749 §4.1][rfc6749-4-1], [RFC 7636][rfc7636]) | Add `openid` scope for OIDC     |
| End user                 | Input-constrained (smart TV, CLI, IoT, kiosk) | **Device Authorization Grant** ([RFC 8628][rfc8628])    | Add `openid` scope for OIDC     |
| Workload (no end user)   | Server-to-server                | **Client Credentials** ([RFC 6749 §4.4][rfc6749-4-4])    | None — no user identity exists  |
| Any flow needing session | —                                | **Refresh token** with rotation or sender-constraint ([OAuth 2.1 §4.3][oauth21-rt]) | —                               |

[^oauth21-removed]: The [OAuth 2.1 draft, §10][oauth21-diff] ("Differences from OAuth 2.0") omits the Implicit grant (`response_type=token`) and the Resource Owner Password Credentials grant.

[rfc6749-4-1]: https://datatracker.ietf.org/doc/html/rfc6749#section-4.1
[rfc6749-4-4]: https://datatracker.ietf.org/doc/html/rfc6749#section-4.4
[rfc7636]: https://datatracker.ietf.org/doc/html/rfc7636
[rfc8628]: https://datatracker.ietf.org/doc/html/rfc8628
[oauth21-rt]: https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-18#section-4.3
[oauth21-pkce]: https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-18#section-4.1.1
[oauth21-diff]: https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-18#section-10

---

## Authorization Code Flow with PKCE

The Authorization Code flow with PKCE (Proof Key for Code Exchange) is the flow for **every client type with a user at a browser** in OAuth 2.1.

### Step 1: Generate Security Parameters

Before initiating the flow, the client generates three security parameters:

```javascript title="pkce-generation.js"
import crypto from "crypto"

// PKCE: code_verifier (43-128 chars, cryptographically random)
const codeVerifier = crypto.randomBytes(32).toString("base64url")
// e.g., "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

// PKCE: code_challenge (SHA256 hash of verifier)
const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url")
// e.g., "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"

// CSRF protection
const state = crypto.randomBytes(16).toString("hex")

// OIDC replay protection
const nonce = crypto.randomBytes(16).toString("hex")

// Store in session for validation
session.oauthParams = { codeVerifier, state, nonce }
```

**Why three parameters?**

| Parameter                        | Protects Against                              | Validated By                          |
| -------------------------------- | --------------------------------------------- | ------------------------------------- |
| `state`                          | CSRF attacks (forged authorization responses) | Client (callback)                     |
| `nonce`                          | ID token replay attacks                       | Client (ID token validation)          |
| `code_verifier`/`code_challenge` | Authorization code interception               | Authorization server (token endpoint) |

### Step 2: Authorization Request

The client redirects the user to the authorization server:

```http
GET /authorize?
  response_type=code
  &client_id=CLIENT_ID
  &redirect_uri=https://client.example/callback
  &scope=openid profile email
  &state=abc123xyz
  &nonce=def456uvw
  &code_challenge=E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM
  &code_challenge_method=S256
HTTP/1.1
Host: auth.example.com
```

**Required parameters:**

| Parameter               | Purpose                             | Requirement                   |
| ----------------------- | ----------------------------------- | ----------------------------- |
| `response_type=code`    | Request authorization code          | REQUIRED                      |
| `client_id`             | Client identifier                   | REQUIRED                      |
| `redirect_uri`          | Callback URL (exact match required) | OPTIONAL in OAuth 2.1 if only one is registered; send it anyway |
| `code_challenge`        | PKCE challenge                      | REQUIRED in OAuth 2.1 (narrow exception below) |
| `code_challenge_method` | `S256` (`plain` is forbidden by OAuth 2.1) | REQUIRED with a challenge |
| `state`                 | CSRF protection                     | OPTIONAL in the spec; send it anyway |
| `scope`                 | Requested permissions               | RECOMMENDED                   |
| `nonce`                 | Replay protection (OIDC)            | OPTIONAL in the OIDC code flow; send it anyway |

### Step 3: User Authentication and Consent

The authorization server:

1. Authenticates the user (login if no session)
2. Displays consent screen with requested scopes
3. Records user's decision

### Step 4: Authorization Response

On approval, the authorization server redirects back with the authorization code:

```http
HTTP/1.1 302 Found
Location: https://client.example/callback?
  code=SplxlOBeZQQYbYS6WxSbIA
  &state=abc123xyz
  &iss=https://auth.example.com
```

**Security validation (client-side):**

```javascript title="callback-validation.js"
// Express callback handler
app.get("/callback", async (req, res, next) => {
  const { code, state, iss, error } = req.query
  const pending = req.session.oauthParams

  // Validate state first (CSRF protection), even on error responses
  if (!pending || state !== pending.state) {
    return res.status(400).json({ error: "State mismatch" })
  }

  // Validate issuer (mix-up protection, for servers that support RFC 9207)
  if (iss !== EXPECTED_ISSUER) {
    return res.status(400).json({ error: "Issuer mismatch" })
  }

  if (error) {
    return res.status(400).json({ error: "Authorization failed" })
  }

  const tokens = await exchangeCodeForTokens(code, pending.codeVerifier)
  const claims = await validateIdToken(tokens.id_token, {
    clientId: CLIENT_ID,
    nonce: pending.nonce,
    accessToken: tokens.access_token,
  })

  // New session ID at login; tokens stay on the server
  req.session.regenerate((err) => {
    if (err) return next(err)
    req.session.userId = claims.sub
    req.session.tokens = tokens
    res.redirect("/")
  })
})
```

> **RFC 9207**: The `iss` parameter in the authorization response prevents mix-up attacks when clients use multiple authorization servers. Always validate it matches the expected issuer.

### Step 5: Token Exchange

The client exchanges the authorization code for tokens at the token endpoint:

```http
POST /token HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=authorization_code
&code=SplxlOBeZQQYbYS6WxSbIA
&redirect_uri=https://client.example/callback
&client_id=CLIENT_ID
&code_verifier=dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk
```

**For confidential clients**, add client authentication:

```http
POST /token HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded
Authorization: Basic base64(client_id:client_secret)

grant_type=authorization_code
&code=SplxlOBeZQQYbYS6WxSbIA
&redirect_uri=https://client.example/callback
&code_verifier=dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk
```

OAuth 2.1 removes `redirect_uri` from the token request, but OAuth 2.0 and OIDC servers require it when it was in the authorization request, so most clients still send it.

**PKCE server validation:**

```javascript title="pkce-validation.js"
// Authorization server validates PKCE. OAuth 2.1 allows S256 only
function validatePKCE(codeChallenge, codeVerifier, method) {
  if (method !== "S256") return false
  const computedChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url")
  return computedChallenge === codeChallenge
}
```

### Step 6: Token Response

```json
{
  "access_token": "eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9...",
  "token_type": "Bearer",
  "expires_in": 900,
  "refresh_token": "8xLOxBtZp8",
  "scope": "openid profile email",
  "id_token": "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9..."
}
```

---

## PKCE Deep Dive

PKCE (Proof Key for Code Exchange, RFC 7636) prevents authorization code interception attacks.

### The Attack PKCE Prevents

```mermaid
%% Diagram: Authorization code interception attack (no PKCE)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant User
    participant LegitApp as Legitimate App
    participant MalApp as Malicious App
    participant AuthZ as Authorization Server

    User->>LegitApp: 1. Start login
    LegitApp->>AuthZ: 2. Authorization request
    AuthZ->>User: 3. Authenticate
    Note over AuthZ,MalApp: Without PKCE, code returns via redirect
    AuthZ-->>MalApp: 4. Malicious app intercepts code<br/>(same custom URI scheme)
    MalApp->>AuthZ: 5. Exchange code for tokens
    AuthZ->>MalApp: 6. Tokens issued to attacker!
```

*Authorization code interception: a malicious app registered for the same custom URI scheme receives the redirect and exchanges the code for tokens. PKCE breaks this because only the legitimate app holds the verifier.*

**Attack scenario**: On mobile platforms, multiple apps can register the same custom URI scheme (`com.example.app://`). A malicious app intercepts the redirect containing the authorization code and exchanges it for tokens.

**With PKCE**: The authorization server binds the code to the `code_challenge`. Without the `code_verifier` (which only the legitimate app possesses), the malicious app cannot complete the exchange.

### Code Verifier Requirements (RFC 7636)

| Requirement       | Value                                           |
| ----------------- | ----------------------------------------------- |
| **Entropy**       | 256 bits (32 random bytes) RECOMMENDED          |
| **Character set** | `[A-Z] / [a-z] / [0-9] / "-" / "." / "_" / "~"` |
| **Length**        | 43-128 characters                               |
| **Generation**    | Cryptographic random number generator           |

### Challenge Methods

| Method  | Algorithm                          | Recommendation                 |
| ------- | ---------------------------------- | ------------------------------ |
| `S256`  | `BASE64URL(SHA256(code_verifier))` | Clients that can MUST use it   |
| `plain` | `code_challenge = code_verifier`   | RFC 7636 fallback; OAuth 2.1 forbids it |

**Design rationale**: `S256` is preferred because even if the `code_challenge` is leaked (e.g., in browser history), the original `code_verifier` cannot be derived. With `plain`, leaking the challenge equals leaking the verifier.

### PKCE in OAuth 2.1

> **OAuth 2.1 [draft-18, §4.1.1][oauth21-pkce]**: "Clients MUST use code_challenge and code_verifier and authorization servers MUST enforce their use except under the conditions described in Section 7.5.1. Even in this case, using and enforcing code_challenge and code_verifier as described above is still RECOMMENDED."

The exception is narrow: a confidential client that reliably uses the OIDC `nonce` may rely on that instead. Everyone else, public or confidential, uses PKCE. This acknowledges that:

1. Client secrets can leak (supply chain attacks, compromised dependencies)
2. PKCE provides defense-in-depth even when secrets are used
3. A single secure pattern simplifies implementation

---

## Client Credentials Flow (Machine-to-Machine)

The Client Credentials grant ([RFC 6749 §4.4](https://datatracker.ietf.org/doc/html/rfc6749#section-4.4)) is the only flow with no end user: the client is acting on its own behalf, typically a backend service calling another backend service. There is no authorization code, no redirect, no refresh token, and no ID token — there is no user to identify.

```mermaid
%% Diagram: Client Credentials grant (machine-to-machine)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client as Client Service
    participant AuthZ as Authorization Server
    participant API as Resource Server

    Note over Client: No end user. Client owns the credentials.
    Client->>AuthZ: POST /token<br/>grant_type=client_credentials<br/>scope=...<br/>client auth: secret, private_key_jwt, or mTLS
    AuthZ->>AuthZ: Authenticate client, evaluate scope
    AuthZ->>Client: access_token (no refresh_token, no id_token)
    Client->>API: Request + Authorization: Bearer / DPoP
    API->>AuthZ: (optional) introspect or verify JWT signature via JWKS
    API->>Client: Protected resource
```

*Client Credentials grant: workload-to-workload. The client authenticates itself (shared secret, private_key_jwt, or mTLS) and receives an access token only — no refresh token, no ID token, no user identity.*
```http
POST /token HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded
Authorization: Basic base64(client_id:client_secret)

grant_type=client_credentials
&scope=invoices:read invoices:write
```

### When to use it

| Use case                                         | Notes                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Backend service calling another backend's API    | The canonical case. Scopes scope what the **service** can do, not what users can do. |
| Cron job, batch worker, daemon                   | Use a private key (`private_key_jwt`) or mTLS instead of a shared secret when possible. |
| CI / CD pipelines calling deployment APIs        | Mint short-lived tokens per pipeline run; never bake long-lived tokens into images.  |

### What to avoid

> [!CAUTION]
> Do not use Client Credentials to act on behalf of an end user. The token has no `sub` for a human, no consent record, and no scoping to that user. If you need to act for a user, use Authorization Code + PKCE; if the call must be background, exchange a refresh token or use [Token Exchange (RFC 8693)](https://datatracker.ietf.org/doc/html/rfc8693).

- A refresh token **SHOULD NOT** be issued for the Client Credentials grant ([RFC 6749 §4.4.3](https://datatracker.ietf.org/doc/html/rfc6749#section-4.4.3)). When the access token expires, the client just re-authenticates.
- Prefer [`private_key_jwt`](https://datatracker.ietf.org/doc/html/rfc7523#section-2.2) or [mTLS client authentication (RFC 8705)](https://datatracker.ietf.org/doc/html/rfc8705) over `client_secret_basic`/`client_secret_post`. Shared secrets sit in env vars and leak through logs, configs, and container images. With `private_key_jwt`, set the assertion's audience to the authorization server's issuer identifier, as [RFC 10070](https://www.rfc-editor.org/rfc/rfc10070.html) now requires.
- Combine with **DPoP** ([RFC 9449](https://datatracker.ietf.org/doc/html/rfc9449)) or **mTLS sender-constraint** so a stolen token cannot be replayed by a different caller.

---

## Device Authorization Grant

The Device Authorization Grant ([RFC 8628](https://datatracker.ietf.org/doc/html/rfc8628)) covers input-constrained devices — smart TVs, set-top boxes, CLIs, IoT devices, kiosks — where typing a password or rendering a full login UI is impractical. The user authenticates on a secondary device (phone or laptop) while the device polls for the result.

```mermaid
%% Diagram: Device Authorization Grant (RFC 8628)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Device as Device (TV / CLI)
    participant AuthZ as Authorization Server
    participant Browser as User Browser
    participant User

    Device->>AuthZ: POST /device_authorization<br/>client_id, scope
    AuthZ->>Device: device_code, user_code,<br/>verification_uri[_complete],<br/>expires_in, interval
    Device->>User: Display user_code + verification_uri<br/>(or QR for verification_uri_complete)

    par User-side approval
        User->>Browser: Open verification_uri,<br/>enter user_code
        Browser->>AuthZ: Authenticate + consent
    and Device polling
        loop Until approved / expired
            Device->>AuthZ: POST /token<br/>grant_type=urn:ietf:params:oauth:grant-type:device_code<br/>device_code, client_id
            AuthZ-->>Device: 400 authorization_pending<br/>or slow_down (back off +5s)
        end
    end

    AuthZ->>Device: access_token, refresh_token,<br/>(id_token if openid scope)
```

*Device Authorization Grant (RFC 8628): the device gets a short user code and a verification URI, the user approves on a phone or laptop, and the device polls the token endpoint, backing off on `slow_down`, until it receives tokens or the code expires.*

### Step 1: Device authorization request

```http
POST /device_authorization HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded

client_id=CLIENT_ID&scope=openid profile offline_access
```

### Step 2: Authorization server response

```json
{
  "device_code": "GmRhmhcxhwAzkoEqiMEg_DnyEysNkuNhszIySk9eS",
  "user_code": "WDJB-MJHT",
  "verification_uri": "https://auth.example.com/device",
  "verification_uri_complete": "https://auth.example.com/device?user_code=WDJB-MJHT",
  "expires_in": 1800,
  "interval": 5
}
```

The device displays `user_code` and `verification_uri` (or a QR code for `verification_uri_complete`) and starts polling.

### Step 3: Polling the token endpoint

```http
POST /token HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:device_code
&device_code=GmRhmhcxhwAzkoEqiMEg_DnyEysNkuNhszIySk9eS
&client_id=CLIENT_ID
```

The client **MUST** respect the `interval` and **MUST** back off when it receives `slow_down` ([RFC 8628 §3.5](https://datatracker.ietf.org/doc/html/rfc8628#section-3.5)):

| Error                   | Meaning                                                       | Client action                                       |
| ----------------------- | ------------------------------------------------------------- | --------------------------------------------------- |
| `authorization_pending` | User has not yet approved.                                    | Continue polling at the current interval.           |
| `slow_down`             | Polling too fast.                                             | Increase the interval by **5 seconds** and retry.   |
| `access_denied`         | User declined.                                                | Stop polling; surface a "rejected" message.         |
| `expired_token`         | `device_code` lifetime exceeded `expires_in`.                 | Stop polling; restart from step 1 if needed.        |

> [!WARNING]
> The Device Code flow is phishable: an attacker can initiate a device flow against a target and trick the victim into approving the attacker's `user_code` (consent phishing). See [RFC 8628 §5.4](https://datatracker.ietf.org/doc/html/rfc8628#section-5.4) and the cross-device security BCP, [RFC 10027](https://www.rfc-editor.org/rfc/rfc10027.html). In practice: tell the user on the verification page which device and client is asking and for what, keep codes short-lived, rate-limit attempts, and treat unsolicited approvals as a signal in account-takeover detection.

---

## OpenID Connect (OIDC) Identity Layer

OIDC extends OAuth 2.0 to provide **authentication** (proving _who_ the user is) in addition to OAuth's **authorization** (proving _what_ the user can access).

### ID Token Structure

The ID token is a JWT containing identity claims about the authenticated user:

```json
{
  "iss": "https://auth.example.com",
  "sub": "user_12345",
  "aud": "CLIENT_ID",
  "exp": 1704153600,
  "iat": 1704150000,
  "auth_time": 1704149900,
  "nonce": "def456uvw",
  "acr": "urn:mace:incommon:iap:silver",
  "amr": ["pwd", "mfa"],
  "at_hash": "x4Q8HQ2_VFbP...",
  "name": "Jane Doe",
  "email": "jane@example.com",
  "email_verified": true
}
```

### ID Token Claims

**Required claims (per OIDC Core 1.0):**

| Claim | Description                                        | Validation                      |
| ----- | -------------------------------------------------- | ------------------------------- |
| `iss` | Issuer identifier (HTTPS URL)                      | MUST match expected issuer      |
| `sub` | Subject identifier (max 255 chars, locally unique) | Unique user ID within issuer    |
| `aud` | Audience—MUST contain `client_id`                  | Reject if client_id not present |
| `exp` | Expiration time                                    | Reject if current time > exp    |
| `iat` | Issued at time                                     | Used for clock validation       |

**Contextually required claims:**

| Claim       | Description                            | When Required                           |
| ----------- | -------------------------------------- | --------------------------------------- |
| `nonce`     | Replay protection value                | MUST be present if sent in request      |
| `auth_time` | Time of authentication                 | When `max_age` requested                |
| `acr`       | Authentication Context Class Reference | When requested as Essential             |
| `amr`       | Authentication Methods References      | Indicates methods used (pwd, otp, etc.) |
| `at_hash`   | Access token hash                      | Required in some implicit/hybrid responses; optional in code flow |
| `azp`       | Authorized party                       | Optional; meaningful mainly with extensions |

### ID Token Validation (Mandatory Steps)

```javascript title="id-token-validation.js"
import crypto from "node:crypto"
import { createRemoteJWKSet, jwtVerify } from "jose"

const ISSUER = "https://auth.example.com"

// Discover the key set once from your configured issuer, never from the token
const metadata = await fetch(`${ISSUER}/.well-known/openid-configuration`).then((r) => r.json())
if (metadata.issuer !== ISSUER) throw new Error("Issuer mismatch in discovery document")
const jwks = createRemoteJWKSet(new URL(metadata.jwks_uri))

export async function validateIdToken(idToken, { clientId, nonce, accessToken, maxAge }) {
  // 1-3. Signature, issuer, audience and expiry. The allowed algorithms come
  // from your configuration, not from the token header
  const { payload, protectedHeader } = await jwtVerify(idToken, jwks, {
    algorithms: ["RS256"],
    issuer: ISSUER,
    audience: clientId,
    requiredClaims: ["sub", "exp", "iat"],
  })

  // 4. Nonce (replay protection)
  if (payload.nonce !== nonce) {
    throw new Error("Nonce mismatch - potential replay attack")
  }

  // 5. auth_time, required when max_age was sent
  if (maxAge !== undefined) {
    const authAge = Math.floor(Date.now() / 1000) - payload.auth_time
    if (!(authAge <= maxAge)) throw new Error("Authentication too old")
  }

  // 6. at_hash, if present, binds the ID token to the access token
  if (payload.at_hash && payload.at_hash !== computeAtHash(accessToken, protectedHeader.alg)) {
    throw new Error("Access token hash mismatch")
  }

  return payload
}

// at_hash (OIDC Core 3.1.3.6): left half of the hash that matches the JWS alg
// ({RS,ES,PS}{256,384,512} -> sha-{256,384,512})
function computeAtHash(accessToken, alg) {
  const bits = alg.match(/(256|384|512)$/)?.[1]
  if (!bits) throw new Error(`Unsupported alg for at_hash: ${alg}`)
  const hash = crypto.createHash(`sha${bits}`).update(accessToken).digest()
  return hash.subarray(0, hash.length / 2).toString("base64url")
}
```

### ID Token vs Access Token vs Refresh Token

| Aspect         | ID Token                 | Access Token              | Refresh Token            |
| -------------- | ------------------------ | ------------------------- | ------------------------ |
| **Protocol**   | OIDC only                | OAuth 2.0 / OIDC          | OAuth 2.0 / OIDC         |
| **Purpose**    | Prove user identity      | Authorize API access      | Obtain new access tokens |
| **Format**     | Always JWT               | JWT or opaque             | Typically opaque         |
| **Audience**   | Client application       | Resource server (API)     | Authorization server     |
| **Validation** | Client validates locally | Resource server validates | Auth server only         |
| **Lifetime**   | Short (minutes)          | Short (5-60 min)          | Long (days/weeks)        |
| **Contains**   | User identity claims     | Scopes, permissions       | Token family reference   |

**Critical distinction**: ID tokens prove _who_ the user is (for the client). Access tokens prove _what_ the user can do (for the API). Never use an ID token to call APIs—it's semantically wrong and often insecure (audience mismatch).

### UserInfo Endpoint

The UserInfo endpoint returns claims about the authenticated user:

```http
GET /userinfo HTTP/1.1
Host: auth.example.com
Authorization: Bearer <access_token>
```

```json
{
  "sub": "user_12345",
  "name": "Jane Doe",
  "given_name": "Jane",
  "family_name": "Doe",
  "email": "jane@example.com",
  "email_verified": true,
  "picture": "https://example.com/jane.jpg"
}
```

**When to use UserInfo vs ID Token**:

- **ID Token**: Get claims at authentication time (single request)
- **UserInfo**: Fetch additional claims later, refresh claims without re-authentication

Check that the `sub` returned by UserInfo equals the `sub` in the ID token before using any of its claims.

---

## Refresh Tokens and Rotation

Refresh tokens enable long-lived sessions without long-lived access tokens.

### Refresh Token Grant

```http
POST /token HTTP/1.1
Host: auth.example.com
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token
&refresh_token=8xLOxBtZp8
&client_id=CLIENT_ID
&scope=openid profile
```

**Response (with rotation):**

```json
{
  "access_token": "new_access_token...",
  "token_type": "Bearer",
  "expires_in": 900,
  "refresh_token": "new_refresh_token",
  "scope": "openid profile"
}
```

### Refresh Token Rotation

Rotation issues a new refresh token with each use, invalidating the previous one:

```mermaid
%% Diagram: Refresh token rotation
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client
    participant AuthZ as Authorization Server

    Note over Client,AuthZ: Initial grant
    AuthZ->>Client: refresh_token_1

    Note over Client,AuthZ: First refresh
    Client->>AuthZ: refresh_token_1
    AuthZ->>AuthZ: Invalidate refresh_token_1
    AuthZ->>Client: access_token_2, refresh_token_2

    Note over Client,AuthZ: Second refresh
    Client->>AuthZ: refresh_token_2
    AuthZ->>AuthZ: Invalidate refresh_token_2
    AuthZ->>Client: access_token_3, refresh_token_3
```

*Refresh token rotation: every successful refresh exchange invalidates the previous refresh token and issues a fresh one, so each token can be used once. If a thief and the owner both use the same one, the second use gives the theft away.*

### Reuse Detection

If a previously-used refresh token is presented, it indicates token theft:

```mermaid
%% Diagram: Refresh token reuse detection (token-family revocation)
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Attacker
    participant LegitClient as Legitimate Client
    participant AuthZ as Authorization Server

    Note over LegitClient,AuthZ: Attacker steals refresh_token_1
    LegitClient->>AuthZ: refresh_token_1
    AuthZ->>LegitClient: refresh_token_2

    Note over Attacker,AuthZ: Attacker tries stolen token
    Attacker->>AuthZ: refresh_token_1 (already used!)
    AuthZ->>AuthZ: Detect reuse → Revoke entire token family
    AuthZ-->>Attacker: 400 invalid_grant
    Note over LegitClient: refresh_token_2 also revoked
```

*Reuse detection: when a rotated refresh token is replayed, the authorization server treats it as theft and revokes the whole token family, forcing the legitimate client to re-authenticate.*

**Implementation considerations:**

```javascript title="refresh-reuse-detection.js"
const GRACE_PERIOD_MS = 5000 // tolerate duplicate requests

async function handleRefreshToken(refreshToken, clientId) {
  // Store only a hash of each refresh token
  const record = await db.findRefreshToken(sha256(refreshToken))

  if (!record || record.clientId !== clientId || record.expiresAt < Date.now()) {
    throw new OAuthError("invalid_grant", "Unknown or expired refresh token")
  }

  // Atomic compare-and-set (UPDATE ... WHERE used_at IS NULL),
  // so only one of two concurrent requests can win
  const claimed = await db.markUsedIfUnused(record.id, Date.now())

  if (!claimed) {
    const { usedAt } = await db.findRefreshTokenById(record.id)
    // Outside the grace period this is potential theft
    if (Date.now() - usedAt > GRACE_PERIOD_MS) {
      await db.revokeTokenFamily(record.familyId)
    }
    throw new OAuthError("invalid_grant", "Refresh token already used")
  }

  return issueTokens(record.userId, record.scopes, record.familyId)
}
```

A duplicate inside the grace period is refused but does not revoke the family. A client that lost the response altogether has to sign in again.

**Trade-offs of rotation:**

| Benefit                     | Cost                                |
| --------------------------- | ----------------------------------- |
| Stolen tokens expire faster | Database write on every refresh     |
| Reuse detection possible    | Network failures can lock out users |
| Limits attacker window      | More complex state management       |

**Alternative: Sender-constrained tokens (DPoP/mTLS)** avoid rotation overhead by binding tokens to cryptographic keys.

---

## Token Storage by Platform

### Web Applications (Browser-Based)

| Storage            | What injected script can do                   | Recommendation                 |
| ------------------ | --------------------------------------------- | ------------------------------ |
| `localStorage`     | Read the token at any time                    | Avoid for tokens               |
| `sessionStorage`   | Read the token while the tab lives            | Avoid for tokens               |
| JavaScript memory  | Only intercept it by hooking the running page | Acceptable for access tokens   |
| `HttpOnly` cookies | Not read it, but still send requests with it  | Preferred for refresh tokens   |

**Backend-for-Frontend (BFF) Pattern** (most secure for SPAs):

```mermaid
%% Diagram: Backend-for-Frontend (BFF) pattern for SPAs
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Browser
        SPA[SPA Client]
    end

    subgraph Backend
        BFF[BFF Server]
        Session[(Session Store)]
    end

    subgraph External
        AuthZ[Auth Server]
        API[Resource Server]
    end

    SPA -->|Session cookie| BFF
    BFF -->|OAuth flow| AuthZ
    BFF -->|Store tokens| Session
    BFF -->|Access token| API
```

*Backend-for-Frontend (BFF): the SPA holds only an HttpOnly session cookie; the BFF terminates the OAuth flow, stores access and refresh tokens server-side, and proxies API calls so tokens never touch JavaScript.*

- Browser never sees OAuth tokens
- BFF maintains server-side session
- Session ID in `HttpOnly`, `Secure`, `SameSite=Strict` cookie
- BFF proxies API requests with access token
- [RFC 10017](https://www.rfc-editor.org/rfc/rfc10017.html) (OAuth 2.0 for Browser-Based Applications) strongly recommends this architecture for business and sensitive applications

### Mobile Applications

| Platform    | Recommended Storage        | Notes                               |
| ----------- | -------------------------- | ----------------------------------- |
| **iOS**     | Keychain Services          | Encrypted, hardware-backed          |
| **Android** | Storage encrypted with a Keystore key | `EncryptedSharedPreferences` is deprecated |
| **Both**    | Secure Enclave / TEE       | Holds keys, not tokens: use it for the encryption or DPoP key |

```swift title="ios-keychain-storage.swift"
// iOS: Store refresh token in Keychain
import Foundation
import Security

func storeRefreshToken(_ token: String, for userId: String) -> Bool {
    let item: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrAccount as String: userId,
        kSecAttrService as String: "oauth-refresh-token"
    ]

    // Delete any existing item (match on identity, not on the value)
    SecItemDelete(item as CFDictionary)

    var attributes = item
    attributes[kSecValueData as String] = Data(token.utf8)
    attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly

    return SecItemAdd(attributes as CFDictionary, nil) == errSecSuccess
}
```

### Native Apps (RFC 8252)

RFC 8252 defines OAuth for native applications:

| Requirement                              | Rationale                               |
| ---------------------------------------- | --------------------------------------- |
| Use external user-agent (system browser) | Enables SSO, prevents credential theft  |
| MUST NOT use embedded WebViews           | Host app can inject JS, capture cookies |
| PKCE is mandatory                        | Multiple apps can claim same URI scheme |

**Redirect URI options:**

| Type               | Format                             | Platform                               |
| ------------------ | ---------------------------------- | -------------------------------------- |
| Claimed HTTPS      | `https://app.example.com/oauth`    | iOS Universal Links, Android App Links |
| Loopback           | `http://127.0.0.1:{port}/callback` | Desktop apps (any port)                |
| Private URI scheme | `com.example.app:/callback`        | Mobile apps                            |

---

## DPoP: Demonstrating Proof of Possession

DPoP (RFC 9449) sender-constrains tokens to prevent stolen tokens from being usable by attackers.

### How DPoP Works

```mermaid
%% Diagram: DPoP sender-constrained token flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Client
    participant AuthZ as Authorization Server
    participant API as Resource Server

    Note over Client: Generate ephemeral key pair
    Client->>Client: Create DPoP proof JWT<br/>(signed with private key)

    Client->>AuthZ: Token request + DPoP header
    AuthZ->>AuthZ: Bind token to public key
    AuthZ->>Client: DPoP-bound access token<br/>(cnf claim with JWK thumbprint)

    Client->>Client: Create new DPoP proof<br/>(includes access token hash)
    Client->>API: API request + DPoP header
    API->>API: Verify proof signature matches token binding
    API->>Client: Protected resource
```

*DPoP (RFC 9449): the authorization server binds the access token to the client's public key (`cnf` claim with a JWK thumbprint). The client signs a fresh proof for every API call, so a stolen token alone is useless.*

### DPoP Proof JWT Structure

**Header:**

```json
{
  "typ": "dpop+jwt",
  "alg": "ES256",
  "jwk": {
    "kty": "EC",
    "crv": "P-256",
    "x": "l8tFrhx-34tV3hRICRDY9zCkDlpBhF42UQUfWVAWBFs",
    "y": "9VE4jf_Ok_o64tbkMYAPVS-9hQp9A7v9oy_A9C1_2RY"
  }
}
```

**Payload (for token request):**

```json
{
  "jti": "e7d7c7a9-1234-5678-abcd-ef0123456789",
  "htm": "POST",
  "htu": "https://auth.example.com/token",
  "iat": 1704150000
}
```

**Payload (for resource request):**

```json
{
  "jti": "f8e8d8b9-2345-6789-bcde-f01234567890",
  "htm": "GET",
  "htu": "https://api.example.com/resource",
  "iat": 1704150100,
  "ath": "fUHyO2r2Z3DZ53EsNrWBb0xWXoaNy59IiKCAqksmQEo"
}
```

### DPoP Claims

| Claim   | Description                         | When Required           |
| ------- | ----------------------------------- | ----------------------- |
| `jti`   | Unique identifier (UUID v4)         | Always                  |
| `htm`   | HTTP method                         | Always                  |
| `htu`   | HTTP target URI (no query/fragment) | Always                  |
| `iat`   | Issued at timestamp                 | Always                  |
| `ath`   | Access token hash                   | For resource requests   |
| `nonce` | Server-provided nonce               | When required by server |

**Security benefit**: Even if an attacker steals the access token, they cannot use it without the private key that signed the DPoP proofs. It does not stop script already running in your page from asking that key to sign.

---

## Security Pitfalls and Mitigations

### Authorization Code Interception

**Attack**: Malicious app intercepts authorization code via shared redirect URI.

**Mitigation**: PKCE (mandatory in OAuth 2.1).

### CSRF via Forged Authorization Response

**Attack**: Attacker tricks the user's browser into completing a flow with the attacker's code, signing the victim in to the attacker's account.

**Mitigation**: PKCE, plus a `state` value that must match the one sent in the request.

### ID Token Replay

**Attack**: Attacker replays captured ID token to authenticate as victim.

**Mitigation**: `nonce` parameter—include in request, validate in ID token.

### Mix-Up Attack

**Attack**: When a client supports several authorization servers, a malicious one tricks the client into sending it a code issued by an honest one.

**Mitigation**:

- Validate `iss` parameter in authorization response (RFC 9207)
- Validate `iss` claim in ID token matches expected issuer
- Use distinct `redirect_uri` per authorization server

### Loose redirect_uri Matching

**Attack**: The attacker crafts an authorization request with a `redirect_uri` they control. If the server accepts partial matches or wildcards (say, any subdomain), the authorization code is delivered to them.

**Mitigation**: Exact string matching. [RFC 9700 §2.1](https://datatracker.ietf.org/doc/html/rfc9700#section-2.1): "authorization servers MUST utilize exact string matching except for port numbers in `localhost` redirection URIs of native apps."

```javascript title="redirect-uri-validation.js"
// Registration: Store exact URIs only
const registeredRedirectUris = ["https://client.example.com/callback", "https://client.example.com/oauth/callback"]

// Validation: Exact string match
function validateRedirectUri(requestedUri) {
  // MUST be exact match - no wildcards, patterns, or normalization
  return registeredRedirectUris.includes(requestedUri)
}

// MUST NOT allow:
// - https://client.example.com/* (wildcard)
// - https://*.example.com/callback (subdomain wildcard)
// - Pattern matching or regex
```

### Token Leakage from URLs

**Attack**: Tokens or codes placed in URLs end up in browser history and are visible to scripts on the page. Query strings also reach server logs and can leak through the `Referer` header; fragments are never sent in `Referer`.

**Mitigation**:

- Use Authorization Code flow (not Implicit)
- Set `Referrer-Policy: no-referrer` on the callback page
- Use `response_mode=form_post` to keep the code out of the URL

---

## OAuth 2.1 Key Changes

OAuth 2.1 (an Internet-Draft, [draft-18](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-18) as of December 2026, not yet an RFC) consolidates OAuth 2.0 with security best practices from [RFC 9700](https://datatracker.ietf.org/doc/html/rfc9700) (January 2025).

### Removed Flows

| Flow                                    | Reason for Removal                                                         |
| --------------------------------------- | -------------------------------------------------------------------------- |
| **Implicit** (`response_type=token`)    | Tokens in URL fragments leak via history, referrer, logs                   |
| **Resource Owner Password Credentials** | Violates OAuth's core principle—never share credentials with third parties |

### Mandatory Requirements

| Requirement                                 | OAuth 2.0     | OAuth 2.1                                        |
| ------------------------------------------- | ------------- | ------------------------------------------------ |
| PKCE for public clients                     | Not in RFC 6749 (added by RFC 7636) | MUST ([§4.1.1][oauth21-pkce])  |
| PKCE for confidential clients               | Not mentioned | MUST, except the `nonce` case in §7.5.1          |
| PKCE `plain` method                         | Allowed by RFC 7636 | Forbidden                                  |
| Exact redirect URI matching                 | Loosely specified | MUST                                         |
| Bearer tokens in query strings              | Discouraged   | Not allowed                                      |
| Refresh token sender-constraint or rotation | Not specified | MUST (public clients)                            |
| Plain `http` redirect URIs                  | Discouraged   | Loopback only                                    |

### Migration Checklist

1. **Implement PKCE** for all clients, including confidential
2. **Remove Implicit flow** support; migrate to Authorization Code + PKCE
3. **Remove ROPC** if implemented; migrate to proper redirect flow
4. **Enforce exact redirect URI matching**—no wildcards
5. **Implement refresh token rotation** or DPoP for public clients
6. **Never send tokens in query strings**—use headers or POST body

---

## Beyond OAuth 2.1: Hardening Profiles and Extensions

OAuth 2.1 is the floor; high-assurance deployments — banking, healthcare, government, regulated APIs — layer additional specs on top. The pieces worth knowing:

| Spec                                                                                                                              | What it does                                                                                                                                       | When to reach for it                                                                                            |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| **[RFC 9068][rfc9068]** — JWT Profile for OAuth 2.0 Access Tokens                                                                 | Standardises JWT access-token shape: `typ: "at+jwt"` header; required `iss`, `exp`, `aud`, `sub`, `client_id`, `iat`, `jti`; optional `scope`, `roles`, `groups`, `entitlements`. | When you want resource servers to validate access tokens locally via JWKS instead of calling introspection.    |
| **[RFC 9126][rfc9126]** — Pushed Authorization Requests (PAR)                                                                     | Client POSTs the authorization-request parameters to a `/par` endpoint, gets back a single-use `request_uri`, and uses that in the redirect.        | When request parameters carry sensitive data (RAR objects, large `claims`), or when integrity of the request matters. |
| **[RFC 9101][rfc9101]** — JWT-Secured Authorization Request (JAR)                                                                 | Sign (and optionally encrypt) the authorization request as a JWT (`request` or `request_uri` parameter).                                            | When the channel between client and authorization server cannot be trusted to preserve parameter integrity.     |
| **[JARM][jarm]** — JWT Secured Authorization Response Mode                                                                        | Returns the authorization response as a signed JWT (`response_mode=jwt`/`query.jwt`/`fragment.jwt`/`form_post.jwt`), binding `iss`, `aud`, `exp`.    | Closes the same integrity gap as JAR but on the response side; complements JAR/PAR.                             |
| **[RFC 9396][rfc9396]** — Rich Authorization Requests (RAR)                                                                       | Replaces coarse `scope` strings with a structured `authorization_details` JSON array (`type`, `actions`, `locations`, `datatypes`, …).               | When scopes are too coarse — payment initiation ("transfer £100 to IBAN X"), per-record consent, fine-grained API authorization. |
| **[RFC 9449][rfc9449]** — DPoP                                                                                                    | Sender-constrains tokens via a per-request signed proof JWT bound to a public key (`cnf` thumbprint).                                                | Public clients (SPAs, mobile) that need sender-constraint without mTLS infrastructure. Already covered above.   |
| **[RFC 8705][rfc8705]** — Mutual-TLS Client Authentication and Certificate-Bound Tokens                                            | Sender-constrains tokens to the TLS client certificate (`cnf.x5t#S256`).                                                                            | Backend / FAPI deployments where you already have a PKI and can terminate mTLS at the edge.                     |
| **[RFC 9207][rfc9207]** — Authorization Server Issuer Identification                                                              | Returns `iss` in the authorization response so clients can defend against mix-up attacks across multiple authorization servers.                      | Always, when you talk to more than one authorization server. Already covered in the callback validation above.   |
| **[FAPI 2.0 Security Profile][fapi2]** (OIDF, Final, Feb 2025)                                                                    | Combines PAR + PKCE + sender-constrained tokens (mTLS or DPoP) + `private_key_jwt` / mTLS client auth + asymmetric signing into a single profile.    | Open Banking, Open Finance, Open Healthcare, government identity, any "high" assurance API.                     |

[rfc9068]: https://datatracker.ietf.org/doc/html/rfc9068
[rfc9126]: https://datatracker.ietf.org/doc/html/rfc9126
[rfc9101]: https://datatracker.ietf.org/doc/html/rfc9101
[jarm]: https://openid.net/specs/oauth-v2-jarm-final.html
[rfc9396]: https://datatracker.ietf.org/doc/html/rfc9396
[rfc9449]: https://datatracker.ietf.org/doc/html/rfc9449
[rfc8705]: https://datatracker.ietf.org/doc/html/rfc8705
[rfc9207]: https://datatracker.ietf.org/doc/html/rfc9207
[fapi2]: https://openid.net/specs/fapi-security-profile-2_0-final.html

> [!TIP]
> If you are designing a new high-assurance deployment, do not hand-pick from this menu. Adopt **FAPI 2.0** as the target profile — it bundles PAR, PKCE, sender-constrained tokens, and asymmetric client authentication into a single conformance-tested package, with [Conformance Suite](https://openid.net/certification/) certification available.

---

## Conclusion

OAuth 2.0 and OIDC provide a robust framework for authorization and authentication, but secure implementation requires understanding the threat model and applying defense-in-depth:

1. **Pick the right flow first.** Authorization Code + PKCE for any user-facing client; Device Authorization Grant for input-constrained devices; Client Credentials for service-to-service. Implicit and ROPC are gone.
2. **ID tokens prove identity** (for clients); **access tokens prove authorization** (for APIs)—never confuse them.
3. **State, nonce, and PKCE** work together—send all three on user-facing flows.
4. **Token storage** must match platform capabilities—HttpOnly cookies (or BFF) for web, Keychain/Keystore for mobile, never `localStorage`.
5. **Refresh token rotation** or sender-constraining (**DPoP** / **mTLS**) is mandatory for public clients in OAuth 2.1; both is better.
6. **OAuth 2.1 is the floor, not the ceiling.** For high-assurance APIs, adopt **FAPI 2.0** (PAR + PKCE + sender-constrained tokens + asymmetric client auth) as a single bundle.

The complexity exists because the threat model is real. Authorization code interception, CSRF, replay attacks, and token theft are documented, exploited vulnerabilities. Every security parameter exists because of a specific attack it prevents.

## Appendix

### Prerequisites

- HTTP fundamentals (cookies, headers, redirects, CORS)
- Cryptographic basics (symmetric vs asymmetric, hashing, JWTs)
- Session management patterns

### Terminology

| Term                   | Definition                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------- |
| **Authorization Code** | Short-lived credential exchanged for tokens; single-use, bound to client and PKCE     |
| **CSRF**               | Cross-Site Request Forgery—attack forcing user to execute unwanted actions            |
| **DPoP**               | Demonstrating Proof of Possession—mechanism for sender-constraining tokens (RFC 9449) |
| **ID Token**           | JWT containing identity claims about the authenticated user (OIDC)                    |
| **OIDC**               | OpenID Connect—identity layer on OAuth 2.0 for authentication                         |
| **PKCE**               | Proof Key for Code Exchange—prevents authorization code interception (RFC 7636)       |
| **Refresh Token**      | Long-lived credential for obtaining new access tokens without user interaction        |
| **Sender-Constraint**  | Binding a token to the client that requested it, preventing use by others             |

### Further reading

**Core specifications:**

- [RFC 6749: OAuth 2.0 Authorization Framework](https://datatracker.ietf.org/doc/html/rfc6749) — core grants and roles.
- [RFC 6750: Bearer Token Usage](https://datatracker.ietf.org/doc/html/rfc6750) — `Authorization: Bearer` semantics.
- [RFC 7636: PKCE](https://datatracker.ietf.org/doc/html/rfc7636) — Proof Key for Code Exchange.
- [RFC 8628: OAuth 2.0 Device Authorization Grant](https://datatracker.ietf.org/doc/html/rfc8628) — input-constrained devices.
- [RFC 9068: JWT Profile for OAuth 2.0 Access Tokens](https://datatracker.ietf.org/doc/html/rfc9068) — `at+jwt` shape.
- [OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html) — identity layer (also published as ISO/IEC 26131:2024).
- [OpenID Connect Discovery 1.0](https://openid.net/specs/openid-connect-discovery-1_0.html) — `/.well-known/openid-configuration`.
- [OAuth 2.1, draft-18](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-18) — IETF Internet-Draft, December 2026.

**Security and hardening:**

- [RFC 6819: OAuth 2.0 Threat Model](https://datatracker.ietf.org/doc/html/rfc6819) — original threat model.
- [RFC 9700: OAuth 2.0 Security Best Current Practice](https://datatracker.ietf.org/doc/html/rfc9700) — January 2025; updates 6749 / 6750 / 6819.
- [RFC 9207: Authorization Server Issuer Identification](https://datatracker.ietf.org/doc/html/rfc9207) — `iss` in authorization response (mix-up defence).
- [RFC 9449: DPoP](https://datatracker.ietf.org/doc/html/rfc9449) — sender-constrained tokens via proof-of-possession JWTs.
- [RFC 10017: OAuth 2.0 for Browser-Based Applications](https://www.rfc-editor.org/rfc/rfc10017.html) — BFF, token-mediating backend and browser-only patterns.
- [RFC 10027: Cross-Device Flows Security BCP](https://www.rfc-editor.org/rfc/rfc10027.html) — device and QR-code flow threats.
- [RFC 8705: Mutual-TLS Client Authentication and Certificate-Bound Tokens](https://datatracker.ietf.org/doc/html/rfc8705) — mTLS sender-constraint.
- [RFC 9126: Pushed Authorization Requests (PAR)](https://datatracker.ietf.org/doc/html/rfc9126) — push request parameters via back channel.
- [RFC 9101: JWT-Secured Authorization Request (JAR)](https://datatracker.ietf.org/doc/html/rfc9101) — sign authorization requests.
- [JARM Final](https://openid.net/specs/oauth-v2-jarm-final.html) — JWT Secured Authorization Response Mode.
- [RFC 9396: Rich Authorization Requests (RAR)](https://datatracker.ietf.org/doc/html/rfc9396) — structured `authorization_details`.
- [FAPI 2.0 Security Profile (OIDF, Final, Feb 2025)](https://openid.net/specs/fapi-security-profile-2_0-final.html) — high-assurance bundle.

**Implementation guidance:**

- [RFC 8252: OAuth for Native Apps (BCP 212)](https://datatracker.ietf.org/doc/html/rfc8252) — system browsers, claimed HTTPS, loopback, private URI schemes.
- [RFC 7523: JWT Profile for Client Authentication](https://datatracker.ietf.org/doc/html/rfc7523) — `private_key_jwt`.
- [RFC 10070: Audience values in JWT client authentication](https://www.rfc-editor.org/rfc/rfc10070.html) — updates RFC 7523.
- [RFC 8693: OAuth 2.0 Token Exchange](https://datatracker.ietf.org/doc/html/rfc8693) — delegation and impersonation patterns.
- [OWASP OAuth2 Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/OAuth2_Cheat_Sheet.html) — implementation security guidance.
