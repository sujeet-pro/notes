---
title: "DNS Security and Privacy: DNSSEC, DoH, and DoT"
description: "Two orthogonal layers of DNS security explained — DNSSEC for cryptographic authenticity (chain of trust, keys, NSEC vs NSEC3) and DoH/DoT/DoQ plus ECH for confidentiality, with deployment trade-offs, current adoption numbers, and enterprise patterns."
date: 2026-03-30
lastVerified: 2027-01-02
tags: [networking, http, dns, tls, security]
---
# DNS Security and Privacy: DNSSEC, DoH, and DoT

Plaintext DNS over UDP/53 ([RFC 1035](https://datatracker.ietf.org/doc/html/rfc1035)) is both spoofable and visible to every on-path observer. Two distinct defences exist: **DNSSEC** ([RFC 4033–4035](https://datatracker.ietf.org/doc/html/rfc4033)) gives responses cryptographic authenticity through a chain of trust rooted at the IANA-managed root zone, and **DoH** ([RFC 8484](https://datatracker.ietf.org/doc/html/rfc8484)) / **DoT** ([RFC 7858](https://datatracker.ietf.org/doc/html/rfc7858)) / **DoQ** ([RFC 9250](https://www.rfc-editor.org/rfc/rfc9250.html)) give the stub-to-recursive hop confidentiality. They are independent — a zone can be DNSSEC-signed but reached over plaintext, and DoH happily transports unsigned answers — and hiding which site you then visit also needs **Encrypted ClientHello** ([RFC 9849](https://www.rfc-editor.org/rfc/rfc9849.html)) on the TLS connection that follows.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph traditional["Traditional DNS — Insecure"]
        direction LR
        T1["Stub Resolver"]
        T2["Recursive Resolver"]
        T3["Authoritative Server"]
        T1 -->|"UDP/53\nplaintext, spoofable"| T2
        T2 -->|"UDP/53\nplaintext, spoofable"| T3
    end

    subgraph encrypted["Confidentiality only — DoH/DoT/DoQ"]
        direction LR
        E1["Stub Resolver"]
        E2["Recursive Resolver"]
        E3["Authoritative Server"]
        E1 -->|"DoH 443 / DoT 853\nTLS or QUIC"| E2
        E2 -->|"UDP/53\nstill plaintext"| E3
    end

    subgraph signed["Authenticity only — DNSSEC"]
        direction LR
        S1["Stub Resolver"]
        S2["Validating Resolver"]
        S3["Signed Authoritative"]
        S1 -->|"any transport"| S2
        S2 -->|"query + DO bit"| S3
        S3 -->|"answer + RRSIG"| S2
        S2 -->|"AD flag if valid\nSERVFAIL if bogus"| S1
    end

    subgraph combined["Full stack — DNSSEC + DoH/DoT + ECH"]
        direction LR
        C1["Stub Resolver"]
        C2["Validating Resolver"]
        C3["Signed Authoritative"]
        C1 -->|"DoH/DoT\nencrypted"| C2
        C2 -->|"validates RRSIGs"| C3
    end
```

*DNS security layers — encrypted transport hides the stub-to-resolver path while DNSSEC authenticates the resolver-to-authoritative path; full protection requires both plus ECH for the TLS handshake that follows.*

This article is the security entry in the DNS series — see also [DNS Resolution Path](network-path-dns-tls-http.md), [DNS Records, TTL, and Caching](dns-records-ttl-and-caching.md), and the [DNS Troubleshooting Playbook](dns-troubleshooting-playbook.md) for adjacent ground.

## Mental model

DNS security splits cleanly along two axes; conflating them is the most common reasoning mistake.

| Axis                 | Protects against                                              | Mechanism                                                           |
| -------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------- |
| **Authenticity**     | Cache poisoning, on-path forgery, malicious authoritative     | DNSSEC — signed RRsets verified along a chain rooted at the IANA KSK |
| **Confidentiality**  | Passive ISP/coffee-shop surveillance of *what* you query      | DoH / DoT / DoQ — TLS or QUIC between stub and recursive            |
| **Hostname privacy** | TLS SNI in the *next* connection leaking the destination name | ECH — encrypts the inner ClientHello using a key fetched from DNS   |

A useful analogy: DNSSEC is a notarised letter (anyone reads it, but you can verify the sender); DoH/DoT/DoQ is a sealed envelope (the carrier sees only the address); ECH closes the last gap by encrypting the recipient name on the TLS envelope as well.

| Goal                           | DNSSEC                  | DoH                       | DoT                     | DoQ                       | ECH                          |
| ------------------------------ | ----------------------- | ------------------------- | ----------------------- | ------------------------- | ---------------------------- |
| Detects forged responses       | Yes                     | No                        | No                      | No                        | No                           |
| Hides queries from on-path     | No                      | Yes                       | Yes                     | Yes                       | n/a                          |
| Hides destination hostname     | No                      | No                        | No                      | No                        | Yes (TLS SNI)                |
| Indistinguishable from web     | n/a                     | Yes (port 443, HTTP)      | No (port 853)           | No (UDP 853)              | Partial (cover SNI is fixed) |
| Operationally manageable       | Hard (key + sig timing) | Hard at edge (port 443)   | Easy (port 853)         | Medium (QUIC ACLs)        | Hard (DNS dependency)        |
| Mature browser/OS support      | Validating resolvers    | Firefox, Chrome, Edge     | Android 9+, iOS profile | AdGuard, dnsdist, libs    | Chrome 117+, Firefox 119+    |

## DNSSEC: cryptographic authentication

### Chain of trust

DNSSEC signs every RRset (resource-record set) inside a zone and ties zones together with hashes published in the parent. The validator anchors at one pre-configured key — the root KSK — and walks down [^rfc4033].

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant V as Validating Resolver
    participant R as Root (.)
    participant T as TLD (com)
    participant Z as Zone (example.com)

    Note over V: Pre-configured trust anchor:\nroot KSK public key (RFC 5011)
    V->>R: DNSKEY .
    R-->>V: root DNSKEY + RRSIG (signed by root KSK)
    V->>V: Verify root DNSKEY against trust anchor
    V->>R: DS com.
    R-->>V: DS com. + RRSIG (signed by root ZSK)
    V->>T: DNSKEY com.
    T-->>V: com DNSKEY + RRSIG (signed by com KSK)
    V->>V: Verify com KSK hash matches root's DS for com
    V->>T: DS example.com.
    T-->>V: DS example.com + RRSIG (signed by com ZSK)
    V->>Z: DNSKEY example.com.
    Z-->>V: example.com DNSKEY + RRSIG (signed by zone KSK)
    V->>V: Verify zone KSK hash matches com's DS
    V->>Z: A example.com
    Z-->>V: A RRset + RRSIG (signed by zone ZSK)
    V->>V: Verify A RRset signature with zone ZSK
    Note over V: Chain validated — set AD flag.\nAny break → SERVFAIL + EDE 6 (Bogus)
```

*DNSSEC chain of trust — the validator verifies every link from the root trust anchor through TLD DS records down to the answer's RRSIG.*

A signed zone uses three record types beyond the regular A, AAAA and MX:

| Record   | Contains                                                         | Lives in       |
| -------- | ---------------------------------------------------------------- | -------------- |
| `DNSKEY` | Public keys (one or more KSKs, one or more ZSKs)                 | The zone       |
| `RRSIG`  | Signature over a single RRset, made with the matching ZSK or KSK | Beside the RRset |
| `DS`     | Hash of the child zone's KSK                                     | The parent zone |

The root KSK is the only key that must be trusted out-of-band — every other public key is reached via a `DS` published by its parent. Validating resolvers refresh the trust anchor via [RFC 5011](https://datatracker.ietf.org/doc/html/rfc5011) so a planned KSK rollover does not require manual reconfiguration.

> [!IMPORTANT]
> The successor key, **KSK-2024** (generated in April 2024 and published in the root zone in January 2025), has signed the root zone since **11 October 2026**. KSK-2017 is due to be revoked on 11 January 2027 ([IANA trust anchors](https://www.iana.org/dnssec/files)).

ICANN's plan to move the root from RSA/SHA-256 to ECDSA P-256 went through public comment in early 2026, and in May 2026 ICANN [said it intends to proceed](https://itp.cdn.icann.org/en/files/domain-name-system-dns-engineering/summary-report-proposed-root-ksk-algorithm-rollover-04-05-2026-en.pdf): the ECDSA key is to be generated in 2027 and RSA retired in 2029.

### Key types: KSK and ZSK

| Key                     | Signs                | Rollover impact                  | Typical validity |
| ----------------------- | -------------------- | -------------------------------- | ---------------- |
| **KSK** (Key Signing)   | The zone's `DNSKEY` RRset | Requires DS update at parent zone | 1–2 years        |
| **ZSK** (Zone Signing)  | All other RRsets     | No parent interaction            | 1–3 months       |

Splitting the role lets the ZSK rotate often — limiting exposure if it leaks — without dragging the parent registrar into every change. The KSK signs only the `DNSKEY` RRset, so it can sit in an HSM or offline ceremony and roll on a multi-year cadence. [RFC 7583](https://datatracker.ietf.org/doc/html/rfc7583) covers the timing constraints: during a rollover both keys must be visible long enough for every cache to see them, and signature validity must overlap so resolvers with either key still validate.

### Algorithms

Algorithm recommendations live in the [IANA DNSSEC algorithm registry](https://www.iana.org/assignments/dns-sec-alg-numbers/dns-sec-alg-numbers.xhtml), as arranged by [RFC 9904](https://www.rfc-editor.org/rfc/rfc9904), which replaced RFC 8624. Pick by what validators support, not by what your signer can produce.

| Algorithm           | ID  | Use for signing | Use for validation | Notes                                                    |
| ------------------- | --- | --------------- | ------------------ | -------------------------------------------------------- |
| **RSASHA256**       | 8   | RECOMMENDED     | RECOMMENDED        | Used by the root today; larger keys and signatures       |
| **RSASHA512**       | 10  | NOT RECOMMENDED | RECOMMENDED        | Do not choose it for new zones                           |
| **ECDSAP256SHA256** | 13  | RECOMMENDED     | RECOMMENDED        | 64-byte signatures; the usual choice for new zones       |
| **ECDSAP384SHA384** | 14  | MAY             | RECOMMENDED        | Higher security margin; rarely needed                    |
| **ED25519**         | 15  | RECOMMENDED     | RECOMMENDED        | Small, deterministic signatures; support is less uniform |
| **ED448**           | 16  | MAY             | RECOMMENDED        | Rarely seen                                              |

Implementations **must** support signing and validating with algorithms 8 and 13. The practical default for a new zone is ECDSA P-256: universally implemented, and its short signatures keep responses small, which means less truncation and TCP fallback than RSA. Ed25519 is attractive, but check validator support among your audience first.

### Authenticated denial: NSEC vs NSEC3

When a name does not exist, a signed zone must still *prove* it does not exist — otherwise an attacker could forge `NXDOMAIN` and break a query without leaving a trace.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph nsec["NSEC (RFC 4034) — clear-text chain"]
        direction TB
        N1["Zone names sorted in canonical order"]
        N2["alpha → beta → gamma → ..."]
        N3["Query nonexistent name →\nNSEC reveals neighbour names"]
        N4["Walker iterates the chain →\nfull zone enumeration"]
        N1 --> N2 --> N3 --> N4
    end

    subgraph nsec3["NSEC3 (RFC 5155) — hashed chain"]
        direction TB
        H1["Names hashed with salt + iterations"]
        H2["1AVVQN... → J8DF92... → ..."]
        H3["Query nonexistent name →\nNSEC3 reveals hashed neighbours"]
        H4["Walker must crack hashes →\nfeasible for short labels"]
        H5["RFC 9276 (BCP 236):\niterations = 0, empty salt"]
        H1 --> H2 --> H3 --> H4
        H4 -.-> H5
    end

    subgraph dos["NSEC3 footgun: CVE-2023-50868"]
        direction TB
        D1["Authoritative sets iterations >> 0"]
        D2["Validator computes\nN × SHA-1 per query"]
        D3["Random-subdomain attack →\nresolver CPU exhaustion"]
        D4["Validators treat high\niteration counts as insecure"]
        D1 --> D2 --> D3 --> D4
    end

    nsec -.->|"replaced by"| nsec3
    nsec3 -.->|"misconfigured →"| dos
```

*NSEC vs NSEC3 — NSEC chains plaintext names so walkers enumerate the zone trivially; NSEC3 hashes names but creates a CPU footgun if iterations are non-zero.*

**NSEC** ([RFC 4034](https://datatracker.ietf.org/doc/html/rfc4034#section-4)) returns the canonically adjacent existing names:

```dns
alpha.example.com.    NSEC    beta.example.com. A AAAA RRSIG NSEC
```

A "no name exists between alpha and beta" proof. Replay it for every gap and you trivially **walk the zone** — every hostname becomes public.

**NSEC3** ([RFC 5155](https://datatracker.ietf.org/doc/html/rfc5155)) hashes names with SHA-1 plus a salt and (optionally) `iterations` extra rounds, ordering on the hash:

```dns
1AVVQN7M7RBL98TR3NBLTI3BNDQR0OQU.example.com.   NSEC3   J8DF92KL9PORK10VC...
```

You now have to reverse the hash to walk the zone — feasible for short labels with rainbow tables, much harder for high-entropy names.

> [!WARNING]
> **NSEC3 iterations are a footgun, not a security feature.** [RFC 9276](https://datatracker.ietf.org/doc/html/rfc9276) (BCP 236, August 2022) recommends `iterations=0` and **empty salt**: extra iterations add no real defence against attackers willing to spend compute, but they amplify CPU cost on every validating resolver. [CVE-2023-50868](https://nvd.nist.gov/vuln/detail/CVE-2023-50868) (CVSS 7.5) demonstrated a denial-of-service on validators by issuing random-subdomain queries against zones with high iteration counts, forcing each query into N × SHA-1 hashes.

Modern validators enforce a hard ceiling regardless of zone configuration:

| Validator            | Iteration ceiling | Above the ceiling                          |
| -------------------- | ----------------- | ------------------------------------------ |
| BIND 9.16.16 to 9.18 | 150               | Treated as **insecure** (not validated) [^isc-150] |
| BIND 9.20 and later  | 50                | Treated as **insecure** [^isc-150]         |
| Unbound, by default  | 150               | Treated as **insecure**; configurable [^unbound-conf] |

If you run a signed zone, set `iterations 0` with an empty salt in BIND's `dnssec-policy` or your signer's equivalent. Older advice to use a high iteration count is wrong.

### Validation behaviour and Extended DNS Errors

When validation fails, the resolver returns `SERVFAIL`. That is the *same* code as a network timeout, an unreachable authoritative, and a dozen other failures, which is why DNSSEC outages historically looked invisible from the client side. [RFC 8914](https://www.rfc-editor.org/rfc/rfc8914.html) added the **Extended DNS Errors (EDE)** option to disambiguate; the codes most relevant here:

| EDE | Meaning                          | Likely cause                                       |
| --- | -------------------------------- | -------------------------------------------------- |
| 6   | DNSSEC Bogus                     | A signature failed verification                    |
| 7   | Signature Expired                | RRSIG `inception/expiration` window passed          |
| 8   | Signature Not Yet Valid          | Inception in the future — clock skew on signer or validator |
| 9   | DNSKEY Missing                   | Zone delegated DS but no DNSKEY present             |
| 10  | RRSIGs Missing                   | Authoritative dropped signatures (e.g. forwarder strip) |
| 27  | Unsupported NSEC3 Iterations     | Iteration count above validator's RFC 9276 ceiling  |

Recent versions of `dig` and `kdig` print EDE codes inline; expose them in your monitoring so an expiring signature surfaces as code 7 rather than as a generic SERVFAIL. The `AD` flag is the positive counterpart — set on a successful chain validation, useful for stub resolvers that trust their recursive operator. Setting `CD` ("Checking Disabled") on a query asks the resolver to skip validation; in practice, comparing `dig name` and `dig name +cd` is the fastest way to isolate a DNSSEC-only failure.

### Adoption and operational reality

DNSSEC adoption splits sharply between *validation* (resolvers checking signatures) and *signing* (zones publishing them).

[APNIC Labs measurements](https://stats.labs.apnic.net/dnssec) put about 41% of measured users behind a validating resolver in December 2026, with Europe at about 45%.

Zone signing trails badly. In 2023, [APNIC reported](https://blog.apnic.net/2023/09/18/measuring-the-use-of-dnssec/) about 4.3% of `.com` and 5.3% of `.net` second-level domains as signed. Some country-code TLDs do far better, and `.nl` registry SIDN argues that [adoption depends heavily on incentives and active promotion](https://www.sidn.nl/en/news-and-blogs/dnssec-adoption-heavily-dependent-on-incentives-and-active-promotion). That fits the economics: the zone owner carries the key management and the risk of an outage, while the benefit is invisible to users.

> [!CAUTION]
> A classic DNSSEC outage involves no attacker at all: an **expired RRSIG**. Validating resolvers reject signatures past their expiration, so a missed re-signing run takes the zone dark for their users while everyone else carries on happily. Alert when the earliest signature has less than a few days left, and re-sign well inside the validity window.

### Provisioning automation: CDS, CDNSKEY, and CSYNC

KSK rollovers used to require an out-of-band ticket to the registrar to update the parent's `DS` record — exactly the kind of manual step that breeds expired-signature outages. [RFC 7344](https://datatracker.ietf.org/doc/html/rfc7344) (elevated to Standards Track by [RFC 8078](https://datatracker.ietf.org/doc/html/rfc8078)) defines two child-side records that flip the polarity:

| Record     | Carries                                  | Parent action                                             |
| ---------- | ---------------------------------------- | --------------------------------------------------------- |
| `CDS`      | The `DS` the child wants in the parent  | Poll the child, validate via DNSSEC, publish as `DS`     |
| `CDNSKEY`  | The full `DNSKEY` the child wants signed | Same, with the parent computing the digest itself         |
| Delete     | `CDS 0 0 0 00` / `CDNSKEY 0 3 0 AA==`   | Remove the `DS` (RFC 8078 §4 — opt-out path)             |

RFC 8078 also covers bootstrapping a newly signed child, where there is no chain of trust yet. Parents that accept this wait for the records to stay consistent; the [`.se` policy](https://internetstiftelsen.se/domaner/domannamnsbranschen/teknik/policy-and-guidelines-for-automated-dnssec-provisioning/), for example, requires more than 72 consecutive hours. [RFC 9615](https://www.rfc-editor.org/rfc/rfc9615) adds an authenticated alternative that uses signalling records published under the nameservers' already-signed zone.

Several country-code registries, including `.ch`, `.li`, `.cz` and `.se`, act on `CDS` records [^cds-deployment]; `.com` did not as of early 2026, so large `.com` operators still need a registrar integration. [RFC 7477 `CSYNC`](https://datatracker.ietf.org/doc/html/rfc7477) does the equivalent job for parent-side NS and glue.

### Complementary defence: DNS cookies

Encryption is the heavyweight answer; [DNS cookies (RFC 7873)](https://datatracker.ietf.org/doc/html/rfc7873), updated by [RFC 9018](https://datatracker.ietf.org/doc/html/rfc9018), are the lightweight one. Each side echoes a 64-bit pseudorandom token, so an off-path attacker has to guess a value they cannot see before they can spoof a response or poison a cache. Cookies are cheap (one EDNS option, no key material) and supported in BIND, Unbound, Knot, and PowerDNS, but they buy nothing against an on-path attacker who can read the cookie in flight, and they are not a substitute for DNSSEC's response authenticity. They are a useful hardening step for the recursive-to-authoritative hop, which is hard to encrypt.

## DoH — DNS over HTTPS

DoH ([RFC 8484](https://datatracker.ietf.org/doc/html/rfc8484)) wraps DNS messages in HTTP/2 (or HTTP/3) on port 443. The wire format is unchanged binary DNS; the framing is HTTP. Two encodings:

```http title="DoH GET — wire format, base64url-encoded query string"
GET /dns-query?dns=AAABAAABAAAAAAAAA3d3dwdleGFtcGxlA2NvbQAAAQAB HTTP/1.1
Host: cloudflare-dns.com
Accept: application/dns-message
```

```http title="DoH POST — wire format in body, used for cache-hostile queries"
POST /dns-query HTTP/1.1
Host: cloudflare-dns.com
Content-Type: application/dns-message
Content-Length: 32

[binary DNS query]
```

A non-standard JSON encoding (`application/dns-json`) is offered by Google and Cloudflare for browser/SDK convenience [^doh-json] but is not part of RFC 8484; do not depend on it for anything beyond demos.

**HTTP semantics that matter for DNS:**

- **Cache layering.** The HTTP freshness lifetime should not exceed the smallest TTL in the answer. RFC 8484 explicitly recommends that clients send DNS ID `0` so HTTP caches can reuse responses across requests for the same name.
- **Method choice.** GET enables HTTP intermediate caches to share results; POST avoids URL-bound caching for queries you would rather not log. The query name is still visible in the HTTP request itself either way.
- **Connection reuse.** One HTTP/2 connection carries many queries, each on its own stream, which spreads the cost of the TCP and TLS handshake across all of them.

### Browser behaviour

Browsers ship two distinct DoH strategies, and the difference matters operationally.

| Browser       | Default DoH                                                | Resolver chosen                              | Enterprise control                |
| ------------- | ---------------------------------------------------------- | -------------------------------------------- | --------------------------------- |
| **Firefox**   | On in US since 2020, enabled regionally elsewhere [^moz-doh] | Cloudflare 1.1.1.1 (Trusted Recursive Resolver) | `network.trr.mode` pref, GPO, [canary domain](https://support.mozilla.org/en-US/kb/canary-domain-use-application-dnsnet) |
| **Chrome**    | "Auto-upgrade" — keeps the user's existing DNS server, switches to DoH if that server publishes a DoH endpoint [^chrome-doh] | System resolver (auto-upgraded)              | `DnsOverHttpsMode` policy         |
| **Edge**      | Same auto-upgrade model as Chrome                           | System resolver                              | Group Policy                      |
| **Safari**    | No built-in toggle                                          | Configured via system DNS profile            | MDM profile                       |

The **canary domain** `use-application-dns.net` is Mozilla's signal: if a recursive returns `NXDOMAIN` for it, Firefox disables automatic DoH on that network — the conventional way for an enterprise to prevent surprise off-network DNS. It only blocks the *automatic* path; a user who manually configures DoH bypasses it.

Chrome's auto-upgrade preserves split-horizon DNS and corporate logging — at the cost of leaving the existing resolver as your privacy posture. Firefox's default-to-Cloudflare gives a stronger privacy posture against the local ISP but hands all queries to one operator and breaks any internal resolution that depended on the original DNS server.

### Privacy reality check

DoH gives confidentiality between client and resolver, not unconditional privacy:

- **The resolver still sees every query.** Centralising DNS at Cloudflare/Google/Quad9 just changes who that operator is.
- **The IP destination still leaks.** Once DNS resolves, the client connects to a target IP that is visible to every on-path observer.
- **TLS SNI still leaks the hostname** until ECH is deployed (see [the ECH section](#ech--encrypted-clienthello)).
- **Traffic-analysis fingerprints DoH itself.** The resolver IP and TLS handshake pattern identify DoH usage; in censorship contexts that is sometimes enough.

### Oblivious DoH (RFC 9230)

ODoH inserts a privacy proxy between client and resolver so neither party holds both pieces of information:

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant P as Proxy\n(sees client IP only)
    participant T as Target Resolver\n(sees query only)

    Note over C,T: Unlinkability requires proxy and target are not the same operator
    Note over C: Client already holds the target's HPKE public key
    C->>C: HPKE-encrypt DNS query with target pubkey
    C->>P: HTTPS POST encrypted query\n(client IP visible)
    P->>T: Forward encrypted query\n(target sees proxy IP, not client)
    T->>T: HPKE-decrypt, resolve, encrypt response
    T-->>P: Encrypted response
    P-->>C: Encrypted response
    C->>C: HPKE-decrypt response
    Note over P,T: Proxy never sees plaintext query.\nTarget never sees client IP.\nCollusion of both reverses unlinkability.
```

*Oblivious DoH — the proxy sees the client IP but not the query, the target sees the query but not the client IP.*

The query is encrypted to the *target's* HPKE public key, wrapped in an HTTPS request to the proxy, and forwarded. Cloudflare runs an ODoH target, and Apple's iCloud Private Relay resolves names with ODoH [^icloud-pr].

> [!NOTE]
> [RFC 9230](https://datatracker.ietf.org/doc/rfc9230/) is an Independent Submission with **Experimental** status: published outside the IETF standards process, and not a candidate for any level of Internet Standard.

ODoH costs an extra hop in latency and assumes the proxy and target are operated by genuinely independent parties — collusion (or a single legal jurisdiction compelling both) reverses the privacy property.

## DoT — DNS over TLS

DoT ([RFC 7858](https://datatracker.ietf.org/doc/html/rfc7858)) is the simpler relative: TLS on a dedicated port (853), then DNS messages prefixed with a 2-byte length field. There is no HTTP layer; framing is essentially "DNS over TCP, but encrypted". RFC 7858 deliberately mandates port 853 *and* prohibits cleartext DNS on it, so the port itself becomes a policy lever — operators can allow or block DoT independently of HTTPS.

[RFC 8310](https://datatracker.ietf.org/doc/html/rfc8310) defines two usage profiles:

- **Opportunistic privacy:** Try DoT, fall back to cleartext DNS if 853 is blocked or the TLS handshake fails. Defends against passive attackers; trivially defeated by an active downgrade.
- **Strict privacy:** Require an authenticated DoT connection (typically via DNS-based pin or hostname verification). No fallback — DNS fails closed.

Android's Private DNS (version 9 and later) shows both: its default "Automatic" setting is opportunistic, and entering a provider hostname makes it strict.

### DoH vs DoT trade-off

| Aspect                  | DoT                                       | DoH                                          |
| ----------------------- | ----------------------------------------- | -------------------------------------------- |
| Port                    | 853, dedicated TCP (and UDP for DoQ)      | 443, shared with web traffic                 |
| Network visibility      | Identifiable as DNS by port               | Indistinguishable from HTTPS                 |
| Block-ability           | Block port 853 or filter by IP            | Requires breaking HTTPS or deep inspection   |
| Multiplexing            | One stream per TLS connection, with pipelining | HTTP/2 streams over one TLS connection      |
| HTTP-cache reuse        | None                                      | Enabled (RFC 8484 GET, ID = 0)               |
| Enterprise stance       | Manageable, often *preferred* for visibility | Harder to govern, often blocked at edge      |
| Censorship resistance   | Lower (port-based fingerprint)            | Higher (blends with HTTPS)                   |
| Common support          | Android 9+ (Private DNS), Apple configuration profiles | Browsers, Apple configuration profiles, Windows 11 |

The choice often follows the threat model: a corporate environment that wants visibility-with-encryption prefers DoT; a user trying to circumvent censorship prefers DoH (or DoQ) precisely because it is harder to single out.

## DoQ — DNS over QUIC

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph dot["DoT — RFC 7858 (TCP/853)"]
        direction TB
        DOT_DNS["DNS wire format\n(2-byte length prefix)"]
        DOT_TLS["TLS 1.3"]
        DOT_TCP["TCP — port 853"]
        DOT_IP["IP"]
        DOT_DNS --> DOT_TLS --> DOT_TCP --> DOT_IP
    end

    subgraph doh["DoH — RFC 8484 (TCP/443)"]
        direction TB
        DOH_DNS["DNS wire format\nin HTTP body"]
        DOH_HTTP["HTTP/2 or HTTP/3"]
        DOH_TLS["TLS 1.3 (or QUIC TLS)"]
        DOH_TCP["TCP — port 443\n(UDP/443 for HTTP/3)"]
        DOH_IP["IP"]
        DOH_DNS --> DOH_HTTP --> DOH_TLS --> DOH_TCP --> DOH_IP
    end

    subgraph doq["DoQ — RFC 9250 (UDP/853)"]
        direction TB
        DOQ_DNS["DNS wire format\nper QUIC stream"]
        DOQ_QUIC["QUIC streams\n(per-query, no HoL block)"]
        DOQ_TLS["TLS 1.3 inside QUIC"]
        DOQ_UDP["UDP — port 853"]
        DOQ_IP["IP"]
        DOQ_DNS --> DOQ_QUIC --> DOQ_TLS --> DOQ_UDP --> DOQ_IP
    end

    subgraph props["Operational properties"]
        direction TB
        P1["DoT: 2-RTT new (TCP + TLS),\nidentifiable by port 853"]
        P2["DoH: 2–3 RTT (TCP + TLS + HTTP),\nblends with web traffic on 443"]
        P3["DoQ: 1-RTT new, 0-RTT resumed,\nconnection migration, port-tagged"]
    end

    dot -.-> P1
    doh -.-> P2
    doq -.-> P3
```

*Encrypted DNS transport stacks — DoT layers DNS directly over TLS on port 853, DoH adds an HTTP framing on port 443, and DoQ replaces TCP+TLS with QUIC on UDP port 853.*

[RFC 9250](https://www.rfc-editor.org/rfc/rfc9250.html) (May 2022, Standards Track) runs DNS over QUIC on **UDP port 853** — same number as DoT, different protocol. The properties carry over from QUIC itself ([RFC 9000](https://www.rfc-editor.org/rfc/rfc9000.html)):

- **Combined transport + crypto handshake:** 1-RTT new connections, **0-RTT** for resumed sessions.
- **No head-of-line blocking:** independent QUIC streams, so a lost UDP datagram delays only the affected query.
- **Connection migration:** the QUIC connection ID survives an IP change (Wi-Fi to cellular).

Measurements are encouraging. An IMC 2022 study found DoQ up to **10% faster than DoH** and only **about 2% slower than plain UDP DNS** for simple page loads [^doq-imc]. A PAM 2026 study comparing DoQ with DoH over HTTP/3 found the two comparable, with DoQ slightly ahead, and differences from plain DNS within about ±1% of page load time [^doq-pam].

Deployment is still thin. AdGuard DNS runs a public DoQ resolver, and tools such as dnsdist, Technitium and dnspython support it, but no major browser had shipped it as of early 2026.

## ECH — Encrypted ClientHello

Even after DoH/DoT/DoQ encrypts the resolution, the very next thing the client does is open a TLS connection — and the original TLS ClientHello carries the destination hostname in the **SNI extension** in plaintext. That is what most national-firewall systems actually filter on. **Encrypted ClientHello** ([RFC 9849](https://www.rfc-editor.org/rfc/rfc9849.html), March 2026) closes that gap.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant C as Client
    participant Resolver as DoH/DoT Resolver
    participant CDN as Server (shared frontend)
    participant App as Origin (example.com)

    C->>Resolver: HTTPS / SVCB query for example.com (over DoH/DoT)
    Resolver-->>C: HTTPS RR + ECHConfigList (target HPKE pubkey)
    Note over C: Tampered DNS strips ECHConfig →\nencrypted-DNS dependency is mandatory
    C->>CDN: TLS ClientHelloOuter\nSNI = public_name (e.g. cloudflare-ech.com)\necho_outer_extensions = [...]
    Note right of C: ClientHelloInner is HPKE-encrypted with ECHConfig:\nSNI = example.com, ALPN, etc.
    CDN->>CDN: HPKE-decrypt ClientHelloInner using private key
    CDN->>App: Route request to inner SNI = example.com
    CDN-->>C: ServerHello + cert for example.com
    Note over C,CDN: On-path observer sees TLS to public_name only.\nIf decryption fails → ECH retry_configs in extension.
```

*Encrypted ClientHello — the visible outer ClientHello uses a generic public name; the real SNI travels encrypted in the inner ClientHello, using a key published in the HTTPS DNS record.*

The mechanics:

1. The client resolves the destination via DoH/DoT and gets back an `HTTPS` (SVCB) record containing an **`ECHConfig`** with the server's HPKE public key.
2. The client sends a TLS `ClientHelloOuter` with a generic *public name* in the SNI (e.g. `cloudflare-ech.com`) plus an `encrypted_client_hello` extension carrying the HPKE-encrypted `ClientHelloInner`.
3. The server (which holds the HPKE private key) decrypts the inner ClientHello, extracts the real SNI, and continues the handshake for the actual destination.

> [!IMPORTANT]
> **ECH has a hard DNS dependency.** If an attacker can rewrite the `HTTPS` record (because DNS is plaintext), they can strip the `ECHConfig`, forcing the client to fall back to the cleartext outer SNI. ECH's privacy property therefore *requires* the DNS lookup itself to be encrypted and ideally validated — DoH or DoT plus DNSSEC. Without that, ECH is theatre.

**Support:** Chrome shipped ECH in version 117 and Firefox enabled it in version 119, both in 2023. Cloudflare [enables it by default on Free zones](https://developers.cloudflare.com/ssl/edge-certificates/ech/).

**Censorship pushback:** in early November 2024, Russia began blocking TLS ClientHellos that carry both the ECH extension and the SNI `cloudflare-ech.com` [^russia-ech]. Research presented at FOCI 2025 found that China and Iran mostly go after ECH indirectly, by blocking the encrypted DNS it depends on. One very popular outer name is also a very convenient thing to filter.

## Enterprise deployment

Encrypted DNS is a policy minefield: it removes a long-standing observability and control point. The NSA's January 2021 guidance ["Adopting Encrypted DNS in Enterprise Environments"](https://media.defense.gov/2021/Jan/14/2002564889/-1/-1/0/CSI_ADOPTING_ENCRYPTED_DNS_U_OO_102904_21.PDF) lays out the dominant pattern: route *all* enterprise DNS — encrypted or not — through a designated internal resolver, and block external encrypted DNS at the egress.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    q1{"Internal zones?"} -- "Yes" --> internal["Internal recursive resolver\nwith DoH/DoT"]
    q1 -- "No" --> q2{"Devices managed?"}
    internal --> q2
    q2 -- "Yes" --> policy["Pin endpoint via\nMDM / GPO"]
    q2 -- "No" --> canary["Canary domain →\nNXDOMAIN"]
    policy --> q3{"Egress filter?"}
    canary --> q3
    q3 -- "Yes" --> block["Block 853,\nallowlist DoH/443"]
    q3 -- "No" --> allow["DoH/443\nunblockable"]
    block --> done(["Log EDE, RRSIG TTL,\nAD-flag rate"])
    allow --> done
```

*Enterprise encrypted-DNS decision tree — resolver placement, device management, egress filtering and observability.*

### Split-horizon breakage

The first thing that breaks when a managed laptop turns on Firefox's default-Cloudflare DoH is split-horizon (split-brain) DNS. Internal names like `payroll.corp.example.com` are not in the public zone; Cloudflare returns `NXDOMAIN`, the laptop fails to find the internal app, and your security team loses DNS-based egress logging in the same step.

Mitigations, in increasing order of strength:

| Approach                          | Mechanism                                                | Trade-off                                              |
| --------------------------------- | -------------------------------------------------------- | ------------------------------------------------------ |
| **Canary domain**                 | Internal resolver returns `NXDOMAIN` for `use-application-dns.net` | Only disables Firefox *auto*-DoH; manual config bypasses |
| **Block port 853**                | Firewall outbound TCP/UDP 853                            | Stops DoT and DoQ; useless against DoH on 443          |
| **Block known DoH endpoints**     | IP / SNI deny-list for known public resolvers            | Cat-and-mouse; new endpoints appear constantly         |
| **Internal encrypted resolver**   | Run BIND/Unbound with DoH/DoT, push as the configured resolver | Requires infrastructure but preserves logs and split-horizon |
| **Endpoint policy (MDM/GPO)**     | `DnsOverHttpsMode` / `network.trr.mode` policy           | Requires managed devices                                |

The defensible default is "internal encrypted resolver + MDM-pushed policy + canary domain", with port 853 firewalled and DoH on port 443 left open because trying to block it without breaking the web is hopeless.

### Resolver selection cheat-sheet

| Use case                          | Resolver                          | Why                                                                |
| --------------------------------- | --------------------------------- | ------------------------------------------------------------------ |
| Enterprise managed devices        | Internal recursive with DoH/DoT   | Preserves split-horizon, logging, EDE pass-through                 |
| Privacy-first individual          | Cloudflare 1.1.1.1 or Quad9 9.9.9.9 | Both publish privacy commitments; neither sends ECS by default |
| CDN-routing-sensitive workloads   | Google 8.8.8.8 with EDNS Client Subnet | ECS lets the authoritative pick a closer CDN POP                 |
| Malware/threat filtering          | Quad9 9.9.9.9                     | Threat intel feed blocks known-bad domains                          |

EDNS Client Subnet ([RFC 7871](https://datatracker.ietf.org/doc/html/rfc7871)) trades privacy for routing accuracy: by sending an anonymised client prefix to the authoritative server, GeoDNS routing can pick a regionally optimal answer — but the authoritative now learns roughly where you are. Cloudflare deliberately omits ECS; Google sends it. For most consumer users the latency win is real and the privacy loss minor; for sensitive workloads, prefer the operator that does not.

## Operational verification

### DNSSEC checks

```bash title="DNSSEC sanity checks with dig and delv"
dig example.com DNSKEY +dnssec
dig example.com +dnssec
dig example.com +cd
delv example.com +vtrace
```

Interpretation:

- `flags: ... ad` in the response header means the resolver verified the chain and you can trust the answer.
- `SERVFAIL` from `dig example.com` *and* a clean answer from `dig example.com +cd` is the unambiguous DNSSEC signature — the chain is broken.
- Both commands failing points at an authoritative or network problem, not DNSSEC.
- `delv` with `+vtrace` walks each link and prints which one failed; pair it with `dnsviz.net/d/<name>/analyze/` for a visual chain map.

### DoH / DoT / DoQ checks

```bash title="Probing each encrypted-transport variant"
kdig @1.1.1.1 example.com +tls
kdig @1.1.1.1 example.com +https
kdig @dns.adguard-dns.com example.com +quic

curl -H 'accept: application/dns-message' \
  --data-binary @- \
  -X POST 'https://cloudflare-dns.com/dns-query' < query.bin | xxd | head
```

For ECH a contemporary `curl` (`curl --ech true ...`) or a browser network log will tell you whether the negotiated handshake actually used the encrypted inner SNI.

### What to monitor

These are starting points, not standards; tune them to your own traffic.

| Metric                                 | Healthy band         | Alert threshold        |
| -------------------------------------- | -------------------- | ---------------------- |
| DNSSEC validation success rate         | ≥ 99.9%              | < 99% sustained        |
| RRSIG time-to-expiry on owned zones    | > 7 days             | < 3 days               |
| `DS` ↔ child `DNSKEY` digest match     | 100%                 | Any mismatch (instant page) |
| DoH/DoT connection failure rate        | < 1%                 | > 5% sustained         |
| EDE codes 6/7/8/27 frequency           | Near zero            | Any sustained increase |
| Outbound queries to non-approved DoH endpoints | 0                | Any                    |

```bash title="One-liner to surface RRSIG expiry on an owned zone"
dig example.com RRSIG +dnssec +multiline | grep -A1 "RRSIG"
```

## Practical takeaways

- DNSSEC and encrypted DNS solve **different** problems; you need both for end-to-end protection, and neither hides the destination IP.
- For a new signed zone, default to **ECDSA P-256 (algorithm 13)**, **NSEC3 with iterations = 0 and empty salt**, automated re-signing tighter than the validity window, and RRSIG-expiry alerts.
- For client-side privacy, prefer DoH (or DoQ where available); accept that it concentrates queries at one operator.
- For enterprise rollouts, run an internal recursive resolver that supports DoH/DoT, push it with MDM/GPO, return `NXDOMAIN` for `use-application-dns.net`, block outbound 853, and accept that DoH on 443 is unblockable without breaking HTTPS.
- For full hostname privacy, layer **ECH** over DoH/DoT — with the explicit caveat that ECH's privacy property is only as good as the DNS lookup that fetched its key.
- Treat root key changes as planned events: the KSK rollover happened in October 2026, KSK-2017 is due to be revoked in January 2027, and an RSA to ECDSA algorithm change is planned after that. Validators with stale trust anchors answer `SERVFAIL`.

## References

- [RFC 4033 — DNSSEC Introduction and Requirements](https://datatracker.ietf.org/doc/html/rfc4033)
- [RFC 4034 — DNSSEC Resource Records](https://datatracker.ietf.org/doc/html/rfc4034)
- [RFC 4035 — DNSSEC Protocol Modifications](https://datatracker.ietf.org/doc/html/rfc4035)
- [RFC 5011 — Automated Updates of DNSSEC Trust Anchors](https://datatracker.ietf.org/doc/html/rfc5011)
- [RFC 5155 — DNSSEC NSEC3 Hashed Authenticated Denial of Existence](https://datatracker.ietf.org/doc/html/rfc5155)
- [RFC 7344 — Automating DNSSEC Delegation Trust Maintenance (CDS / CDNSKEY)](https://datatracker.ietf.org/doc/html/rfc7344)
- [RFC 7477 — Child-to-Parent Synchronization in DNS (CSYNC)](https://datatracker.ietf.org/doc/html/rfc7477)
- [RFC 7583 — DNSSEC Key Rollover Timing Considerations](https://datatracker.ietf.org/doc/html/rfc7583)
- [RFC 7858 — DNS over TLS (DoT)](https://datatracker.ietf.org/doc/html/rfc7858)
- [RFC 7871 — Client Subnet in DNS Queries (ECS)](https://datatracker.ietf.org/doc/html/rfc7871)
- [RFC 7873 — DNS Cookies](https://datatracker.ietf.org/doc/html/rfc7873) / [RFC 9018 — Interoperable DNS Server Cookies](https://datatracker.ietf.org/doc/html/rfc9018)
- [RFC 8078 — Managing DS Records via CDS / CDNSKEY](https://datatracker.ietf.org/doc/html/rfc8078)
- [RFC 8310 — Usage Profiles for DNS over TLS and DNS over DTLS](https://datatracker.ietf.org/doc/html/rfc8310)
- [RFC 8484 — DNS Queries over HTTPS (DoH)](https://datatracker.ietf.org/doc/html/rfc8484)
- [RFC 8914 — Extended DNS Errors (EDE)](https://www.rfc-editor.org/rfc/rfc8914.html)
- [RFC 9230 — Oblivious DNS over HTTPS (ODoH)](https://datatracker.ietf.org/doc/rfc9230/)
- [RFC 9250 — DNS over Dedicated QUIC Connections (DoQ)](https://www.rfc-editor.org/rfc/rfc9250.html)
- [RFC 9276 — Guidance for NSEC3 Parameter Settings (BCP 236)](https://datatracker.ietf.org/doc/html/rfc9276)
- [RFC 9849 — TLS Encrypted Client Hello (ECH)](https://www.rfc-editor.org/rfc/rfc9849.html)
- [RFC 9904 — DNSSEC Cryptographic Algorithm Recommendation Update Process](https://www.rfc-editor.org/rfc/rfc9904)
- [ICANN Root KSK Rollover programme](https://www.icann.org/resources/pages/ksk-rollover) and [IANA DNSSEC Trust Anchors](https://www.iana.org/dnssec/files)
- [APNIC DNSSEC validation measurement](https://stats.labs.apnic.net/dnssec)
- [NSA — Adopting Encrypted DNS in Enterprise Environments (Jan 2021)](https://media.defense.gov/2021/Jan/14/2002564889/-1/-1/0/CSI_ADOPTING_ENCRYPTED_DNS_U_OO_102904_21.PDF)
- [DNSViz — DNSSEC visualisation and analysis](https://dnsviz.net/)

[^rfc4033]: [RFC 4033 §3](https://datatracker.ietf.org/doc/html/rfc4033#section-3) — chain-of-trust definition; trust anchor configured at the validating resolver.
[^isc-150]: [ISC — DNSSEC signed zones: best-practice guidance for NSEC3 iterations](https://kb.isc.org/docs/dnssec-signed-zones-best-practice-guidance-for-nsec3-iterations) — BIND 9.16.16 / 9.16.19 and onward treat zones with NSEC3 iterations above 150 as insecure; BIND 9.20 lowered the limit to 50.
[^unbound-conf]: [Unbound `example.conf.in` — `val-nsec3-keysize-iterations`](https://github.com/NLnetLabs/unbound/blob/master/doc/example.conf.in) — default table caps iterations at 150 across key sizes; zones above the cap are validated as insecure.
[^moz-doh]: [Mozilla — Firefox DNS-over-HTTPS](https://support.mozilla.org/en-US/kb/firefox-dns-over-https) — TRR rollout, Cloudflare default in the US, regional expansion thereafter.
[^chrome-doh]: [Chrome Enterprise policy list: `DnsOverHttpsMode`](https://chromeenterprise.google/policies/#DnsOverHttpsMode) and the [Chrome blog on Secure DNS](https://blog.chromium.org/2020/05/a-safer-and-more-private-browsing-DoH.html) — the auto-upgrade behaviour preserves the user's chosen DNS server.
[^doh-json]: [Google Public DNS — DNS-over-HTTPS JSON API](https://developers.google.com/speed/public-dns/docs/doh/json) and [Cloudflare docs — DoH JSON format](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/) — both predate and sit outside RFC 8484.
[^icloud-pr]: [Apple — iCloud Private Relay overview (Dec 2021)](https://www.apple.com/icloud/docs/iCloud_Private_Relay_Overview_Dec2021.pdf) §"Domain name resolution" — DNS uses ODoH.
[^doq-imc]: Kosek et al., "DNS Privacy with Speed? Evaluating DNS over QUIC and its Impact on Web Performance", [ACM IMC 2022](https://dl.acm.org/doi/abs/10.1145/3517745.3561445) — DoQ up to 10% faster than DoH and about 2% slower than UDP DNS for simple page loads.
[^doq-pam]: Bielefeld et al., "The Future of DNS Privacy: A Comparison of DNS over QUIC and DNS over HTTP/3", [PAM 2026](https://vaibhavbajpai.com/documents/papers/proceedings/2026-pam-doq-doh3.pdf).
[^russia-ech]: [net4people/bbs #417 — Blocking of Cloudflare ECH in Russia, 2024-11-05](https://github.com/net4people/bbs/issues/417) and the [PETS FOCI 2025 paper on ECH censorship](https://www.petsymposium.org/foci/2025/foci-2025-0016.pdf) — the Russian block and other censorship approaches.
[^cds-deployment]: [APNIC — DNSSEC provisioning automation with CDS/CDNSKEY in the real world (Nov 2021)](https://blog.apnic.net/2021/11/02/dnssec-provisioning-automation-with-cds-cdnskey-in-the-real-world/) and the [Internetstiftelsen automated DNSSEC provisioning policy](https://internetstiftelsen.se/domaner/domannamnsbranschen/teknik/policy-and-guidelines-for-automated-dnssec-provisioning/) for `.se`.
