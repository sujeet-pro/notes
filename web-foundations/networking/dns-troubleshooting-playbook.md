---
title: DNS Troubleshooting Playbook
description: "Symptom-driven decision trees for diagnosing SERVFAIL, NXDOMAIN, timeouts, and propagation delays — with dig/delv/kdig command recipes, DNSSEC debugging workflows, and layer-by-layer isolation techniques."
date: 2026-04-27
lastVerified: 2027-01-02
tags: [networking, http, dns, tls]
---
# DNS Troubleshooting Playbook

DNS incidents look chaotic until you isolate the layer they live in. This playbook gives you a symptom-first triage tree, a small but precise tool kit (`dig`, `delv`, `kdig`, `drill`), and concrete recovery patterns for the failure modes that drive most production outages — DNSSEC validation breakage, lame delegation, stale caches, and CDN/GeoDNS surprises.

It is the operations companion to [DNS Resolution Path](network-path-dns-tls-http.md), [DNS Records, TTL, and Cache Behavior](dns-records-ttl-and-caching.md), and [DNS Security: DNSSEC, DoH, and DoT](dns-security-doh-dot-dnssec.md). Read those for the protocol mechanics; read this when something is on fire.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Symptoms["1. Symptom"]
        S1["No answers from any resolver"]
        S2["SERVFAIL"]
        S3["NXDOMAIN for a known name"]
        S4["Intermittent / regional"]
        S5["Slow first byte (DNS time)"]
    end

    subgraph Probes["2. Diagnostic probe"]
        D1["dig @ns1 NAME +norecurse<br/>check AA flag, RCODE"]
        D2["dig NAME +cd<br/>+ read EDE in OPT"]
        D3["dig NAME @auth +norecurse<br/>vs cached resolver"]
        D4["for ns in NS list:<br/>dig @ns SOA +short<br/>dig @8.8.8.8 +nsid"]
        D5["dig +trace +stats<br/>delv +rtrace"]
    end

    subgraph Layers["3. Layer at fault"]
        R1["Authoritative reachability<br/>or lame delegation"]
        R2["DNSSEC validation<br/>(zone or chain)"]
        R3["Negative cache or<br/>parent delegation gone"]
        R4["Replication / anycast /<br/>upstream packet loss"]
        R5["Long delegation, retries,<br/>or DNSKEY/DS fetches"]
    end

    S1 --> D1 --> R1
    S2 --> D2 --> R2
    S3 --> D3 --> R3
    S4 --> D4 --> R4
    S5 --> D5 --> R5
```

*DNS triage flow: a symptom picks a probe; the probe localizes the failure to authoritative, DNSSEC, cache, replication, or resolver.*

## Mental model

DNS resolution traverses three failure domains in series. A bad answer at the top hides everything below it, so always isolate top-down:

1. **Authoritative infrastructure** — the zone's own nameservers and the data they publish. Symptoms surface as wrong answers, missing records, or no AA flag.
2. **The delegation chain** — root → TLD → zone, plus DNSSEC trust from `.` down. Symptoms surface as `+trace` stalls, lame delegation, or `SERVFAIL` with EDE 6/9/10 ([RFC 8914 §4](https://www.rfc-editor.org/rfc/rfc8914#section-4)).
3. **Recursive resolvers and client caches** — public/ISP resolvers, OS stubs, browser caches. Symptoms surface as one resolver disagreeing with another, "propagation" lag after a TTL expires, or stale records served per [RFC 8767](https://www.rfc-editor.org/rfc/rfc8767).

Four reflexes drive the rest of the playbook:

- **`dig +cd` first when you see `SERVFAIL`.** If `+cd` succeeds the failure is DNSSEC validation, not the zone. CD is the [RFC 4035](https://www.rfc-editor.org/rfc/rfc4035) Checking Disabled bit.
- **Distinguish NXDOMAIN from NODATA.** NXDOMAIN means the name does not exist; NODATA means the name exists but has no records of the requested type — `NOERROR` with an empty answer section ([RFC 2308 §2](https://www.rfc-editor.org/rfc/rfc2308#section-2)).
- **"Propagation" is cache expiry, not active distribution.** Old answers persist for the record's remaining TTL; negative answers persist for `min(SOA.MINIMUM, SOA TTL)` ([RFC 2308 §5](https://www.rfc-editor.org/rfc/rfc2308#section-5)).
- **Lame delegation is silent.** A nameserver that does not consider itself authoritative for the zone returns answers without the `aa` flag, or `REFUSED` ([RFC 1034 §4.2.2](https://www.rfc-editor.org/rfc/rfc1034#section-4.2.2)). Always check the AA flag, never assume.

## Diagnostic tool kit

Different tools expose different layers. Keep all four in muscle memory; they are not interchangeable.

| Tool    | Source                                                   | Best for                                                              |
| ------- | -------------------------------------------------------- | --------------------------------------------------------------------- |
| `dig`   | [BIND 9](https://bind9.readthedocs.io/)                  | General-purpose query inspection, header flags, RCODEs, EDE.          |
| `delv`  | [BIND 9](https://bind9.readthedocs.io/)                  | Local DNSSEC validation with chain traces (`+rtrace`, `+vtrace`).     |
| `kdig`  | [Knot DNS](https://www.knot-dns.cz/docs/latest/html/man_kdig.html) | DoT, DoH, and DoQ end-to-end testing.                          |
| `drill` | [NLnet Labs ldns](https://nlnetlabs.nl/projects/ldns/about/) | Walking the DNSSEC chain by hand (`-TD`, `-SD`).                      |

### dig: the primary tool

Reading `dig` flags and headers fluently pays for itself in the first incident.

**Essential flags:**

| Flag         | Purpose                           | When to Use                                      |
| ------------ | --------------------------------- | ------------------------------------------------ |
| `+trace`     | Iterate from root downward        | Identify which NS in the chain fails             |
| `+norecurse` | Skip recursion, query directly    | Test an authoritative server's own answer        |
| `+cd`        | Checking Disabled (bypass DNSSEC) | Confirm a `SERVFAIL` is DNSSEC-related           |
| `+dnssec`    | Set the DO bit, request RRSIGs    | Verify signatures and DNSKEY records exist       |
| `+nsid`      | Request the Name Server ID        | Identify which anycast instance answered         |
| `+subnet`    | Send EDNS Client Subnet           | Reproduce GeoDNS answers from a target subnet    |
| `+short`     | Concise output                    | Quick answer verification, scripting             |
| `+tcp`       | Force TCP transport               | Test when UDP responses are truncated or dropped |
| `+bufsize=N` | Set advertised EDNS UDP bufsize   | Force truncation (`+bufsize=512`) or test Flag Day default (`1232`) |
| `+cookie`    | Send DNS Cookies (RFC 7873)       | Off-path-spoofing test; on by default in modern dig |
| `+noedns`    | Strip the EDNS OPT RR             | Detect EDNS-stripping middleboxes                |
| `-4` / `-6`  | Force IPv4/IPv6                   | Isolate address-family-specific issues           |

These are documented in the BIND 9 ARM under `dig` and `delv` ([BIND 9 manpages](https://bind9.readthedocs.io/en/latest/manpages.html)).

**Interpreting dig output:**

```bash collapse={1-2}
# Illustrative output
$ dig example.com

; <<>> DiG 9.18.18 <<>> example.com
;; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 54321
;; flags: qr rd ra ad; QUERY: 1, ANSWER: 1, AUTHORITY: 0, ADDITIONAL: 1

;; ANSWER SECTION:
example.com.        300     IN  A   192.0.2.10

;; Query time: 23 msec
;; SERVER: 8.8.8.8#53(8.8.8.8)
```

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Header["Header line"]
        H1["status: NOERROR / SERVFAIL / NXDOMAIN / REFUSED"]
        H2["flags: qr rd ra aa ad cd"]
    end

    subgraph Sections["Message sections"]
        Q["QUESTION<br/>name, class, type"]
        A["ANSWER<br/>RRs that satisfy the query"]
        AU["AUTHORITY<br/>NS / SOA — referrals or NODATA proof"]
        AD["ADDITIONAL<br/>glue A/AAAA, OPT pseudo-RR"]
    end

    subgraph OPT["OPT pseudo-section (EDNS0)"]
        O1["bufsize — negotiated UDP size"]
        O2["EDE: code (text) — RFC 8914 reason"]
        O3["NSID — anycast site identifier"]
        O4["COOKIE — RFC 7873 client/server cookies"]
    end

    H1 -. "drives triage" .-> A
    H2 -. "aa → authoritative<br/>ad → DNSSEC validated<br/>cd → validation skipped" .-> A
    AU -. "SOA + no A in ANSWER<br/>= NODATA" .-> AU
    AD -. "missing glue → resolver<br/>cannot reach in-bailiwick NS" .-> AD
    O2 -. "explains SERVFAIL<br/>without a packet capture" .-> H1
```

*Anatomy of a dig response: which flag or section answers which triage question.*

**Header flags decoded** ([RFC 1035 §4.1.1](https://www.rfc-editor.org/rfc/rfc1035#section-4.1.1) and [RFC 4035 §3.2](https://www.rfc-editor.org/rfc/rfc4035#section-3.2)):

| Flag | Meaning                                                                         |
| ---- | ------------------------------------------------------------------------------- |
| `qr` | Query Response — message is a response, not a query                             |
| `rd` | Recursion Desired — the client asked for full resolution                        |
| `ra` | Recursion Available — the responder offers recursion                            |
| `aa` | Authoritative Answer — answer comes from the zone's nameserver                  |
| `ad` | Authenticated Data — DNSSEC validation succeeded at this resolver               |
| `cd` | Checking Disabled — client requested validation be skipped                      |

**RCODE values** (full list in the [IANA DNS Parameters registry](https://www.iana.org/assignments/dns-parameters/dns-parameters.xhtml#dns-parameters-6)):

| Status     | Meaning            | Common Causes                                              |
| ---------- | ------------------ | ---------------------------------------------------------- |
| `NOERROR`  | Success            | Query succeeded; may be NODATA if the answer section is empty |
| `SERVFAIL` | Server failure     | DNSSEC validation, upstream timeout, lame delegation       |
| `NXDOMAIN` | Name doesn't exist | Domain not registered, typo, deleted record                |
| `REFUSED`  | Query refused      | ACL, rate limiting, server not authoritative               |
| `FORMERR`  | Format error       | Malformed query (rare; usually a buggy stub or middlebox)  |

### delv: local DNSSEC validation

`delv` ships with BIND and reuses `named`'s validator, so it can prove validation locally — independent of the resolver you queried. Use it whenever `dig +cd` succeeds but plain `dig` returns `SERVFAIL`.

```bash collapse={1-2}
# Illustrative output
$ delv example.com

; fully validated
example.com.        300     IN  A   192.0.2.10
```

**Key delv flags** ([BIND 9 ARM — delv](https://bind9.readthedocs.io/en/latest/manpages.html)):

| Flag         | Purpose                                                                       |
| ------------ | ----------------------------------------------------------------------------- |
| `+rtrace`    | Resolver fetch logging — every query delv issues to build the chain           |
| `+vtrace`    | Validation trace — every signature it checks against the trust anchor         |
| `+mtrace`    | Message trace — full responses received                                       |
| `-i`         | Insecure mode (disable validation; for plain lookups, prefer `dig +cd`)       |
| `+multiline` | Wrap RRSIG, DNSKEY, and SOA records into a readable form                      |

When validation fails, `delv` prints the broken hop:

```bash
$ delv dnssec-failed.org
;; resolution failed: SERVFAIL
;; DNSSEC validation failure
```

> [!NOTE]
> `delv -i` does **not** set `CD` on upstream queries. If your forwarder is itself validating, it will withhold bogus data and `delv` will time out. To examine bogus data, use `dig +cd` — never `delv -i`. ([BIND 9 ARM — delv](https://bind9.readthedocs.io/en/latest/manpages.html))

### kdig: encrypted DNS testing

`kdig` from Knot DNS speaks DoT ([RFC 7858](https://www.rfc-editor.org/rfc/rfc7858)), DoH ([RFC 8484](https://www.rfc-editor.org/rfc/rfc8484)), and DoQ ([RFC 9250](https://www.rfc-editor.org/rfc/rfc9250)) out of the box. It is the right tool when you suspect TLS handshake failures, ALPN mismatches, or DoH path/method differences:

```bash
kdig @1.1.1.1 example.com +tls
kdig @1.1.1.1 example.com +https
kdig @1.1.1.1 example.com +quic

kdig @8.8.8.8 +https +tls-hostname=dns.google +fastopen example.com
```

The full option set is in the [kdig manpage](https://www.knot-dns.cz/docs/latest/html/man_kdig.html); particularly useful for triage are `+tls-hostname`, `+tls-pin`, `+keepopen`, and `+padding`.

### drill: DNSSEC chain tracing

`drill` from NLnet Labs ships with `ldns` and is a compact way to walk the DNSSEC chain by hand:

```bash
drill -TD example.com    # trace from the root, showing DNSSEC records
drill -SD example.com    # chase signatures from the name back up
```

`-T` and `-S` are separate modes, so run them one at a time; `-D` sets the DNSSEC OK (DO) bit ([`drill(1)`](https://manpages.debian.org/bookworm/ldnsutils/drill.1.en.html)). Use them to spot missing `RRSIG` or `DS` records before reaching for [DNSViz](https://dnsviz.net/).

## Symptom-driven triage

Pick the entry point matching what users (or your synthetic monitor) reported, then drill down. None of the steps below mutate state — they are safe to run in production at any time.

### Complete resolution failure

**Symptom:** All queries to a domain fail across multiple resolvers — no responses, or every response is an error.

```bash
dig example.com NS +short
# Returns: ns1.example.com, ns2.example.com

dig @ns1.example.com example.com A +norecurse
dig @ns2.example.com example.com A +norecurse

dig ns1.example.com A +short
# Returns: 192.0.2.1

nc -zv 192.0.2.1 53   # checks TCP only
```

**Failure patterns:**

| Pattern                      | Likely Cause                                            |
| ---------------------------- | ------------------------------------------------------- |
| No response from any NS      | Authoritative servers down or unreachable               |
| Response but no AA flag      | Lame delegation — NS does not serve this zone           |
| Response but `REFUSED`       | ACL blocking your source IP, or zone not loaded         |
| Timeout to NS but ICMP works | Firewall blocking UDP/TCP 53, or DNS-over-something only |

**Lame delegation check.** A nameserver that is listed in the parent's NS records but does not consider itself authoritative for the zone is a lame delegation:

```bash
dig @ns1.example.com example.com SOA +norecurse

# Healthy: status: NOERROR, flags include 'aa'
# Lame:    REFUSED, SERVFAIL, or NOERROR without the 'aa' flag
```

This is one of the oldest and most common DNS failure modes. The classic reference is [RFC 1912 §2.8](https://www.rfc-editor.org/rfc/rfc1912#section-2.8); modern resolvers downrank lame nameservers automatically, which makes intermittent breakage hard to spot.

### SERVFAIL responses

**Symptom:** A resolver returns `SERVFAIL` for a domain that should resolve.

`SERVFAIL` is a catch-all the resolver returns whenever it cannot produce a trustworthy answer. The usual causes:

1. DNSSEC validation failure.
2. All authoritative servers unreachable from the resolver.
3. Lame delegation.
4. Resolver-side timeout or upstream loop detection.

Resolvers also cache failures. [RFC 9520](https://www.rfc-editor.org/rfc/rfc9520) requires them to do so for at least 1 second and no more than 5 minutes, so you may keep seeing `SERVFAIL` for a short while after fixing the source.

**Decision tree.** Always start by ruling DNSSEC in or out:

```bash
dig example.com +cd

# If +cd succeeds and plain dig fails → DNSSEC problem
# If both fail                        → authoritative or network problem
```

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["SERVFAIL observed at resolver"])
    CD{"dig +cd succeeds?"}
    NotDNSSEC["Not DNSSEC.<br/>Suspect authoritative<br/>or network.<br/>Use +trace and +norecurse."]
    EDE{"EDE present in response?<br/>(dig OPT pseudo-section)"}
    DELV["Run delv +rtrace<br/>and delv +vtrace<br/>for chain detail."]
    Code{"INFO-CODE value?"}
    E7["EDE 7 — Signature Expired.<br/>Re-sign zone; check<br/>auto-resigner / scheduler."]
    E8["EDE 8 — Signature Not Yet Valid.<br/>Check inception time,<br/>signer clock skew."]
    E9["EDE 9 — DNSKEY Missing.<br/>No DNSKEY matches<br/>the parent DS."]
    E10["EDE 10 — RRSIGs Missing.<br/>Zone served unsigned<br/>or partial sign."]
    E6["EDE 6 — DNSSEC Bogus.<br/>Compare DS at parent<br/>vs DNSKEY at child."]
    DS{"DS at parent matches<br/>active KSK at child?"}
    FixDS["Update DS at registrar.<br/>RFC 6781 §4.1 KSK rollover."]
    Probe["Check DNSViz<br/>to localize broken hop."]

    Start --> CD
    CD -- "no" --> NotDNSSEC
    CD -- "yes" --> EDE
    EDE -- "no" --> DELV --> Probe
    EDE -- "yes" --> Code
    Code -- "6" --> E6 --> DS
    Code -- "7" --> E7
    Code -- "8" --> E8
    Code -- "9" --> E9
    Code -- "10" --> E10
    DS -- "no" --> FixDS
    DS -- "yes" --> Probe
```

*DNSSEC SERVFAIL decision tree, branching on dig +cd, EDE INFO-CODE, and DS-vs-DNSKEY mismatch.*

**Extended DNS Errors (EDE).** [RFC 8914](https://www.rfc-editor.org/rfc/rfc8914) defines an EDNS0 OPT field carrying an `INFO-CODE` that explains the underlying reason for a `SERVFAIL` (or any other RCODE). Most major recursors emit it; Cloudflare's "[Unwrap the SERVFAIL](https://blog.cloudflare.com/unwrap-the-servfail/)" post documents their adoption.

```bash
dig @1.1.1.1 example.com

;; OPT PSEUDOSECTION:
; EDE: 6 (DNSSEC Bogus)
```

The codes most often seen in the wild ([IANA Extended DNS Errors registry](https://www.iana.org/assignments/dns-parameters/dns-parameters.xhtml#extended-dns-error-codes)):

| Code | Name                       | Meaning                                                                   |
| ---: | -------------------------- | ------------------------------------------------------------------------- |
|    6 | DNSSEC Bogus               | Validation failed — chain or signature inconsistency                      |
|    7 | Signature Expired          | RRSIG inception/expiration window has passed; re-sign the zone            |
|    8 | Signature Not Yet Valid    | RRSIG inception is in the future; usually clock skew on the signer        |
|    9 | DNSKEY Missing             | A DS exists at the parent, but no supported DNSKEY matches it             |
|   10 | RRSIGs Missing             | The zone is signed but a queried RRset has no RRSIG                       |
|   11 | No Zone Key Bit Set        | A DNSKEY does not have the Zone Key flag set                              |
|   12 | NSEC Missing               | Negative answer cannot be authenticated — denial-of-existence chain broken |

**Trace to find the failing hop:**

```bash
dig +trace example.com
```

The last successful referral identifies the layer immediately above the failure.

### Intermittent failures

**Symptom:** Queries succeed sometimes and fail other times, often correlated with location or time of day.

| Cause                              | How to detect                                                                                |
| ---------------------------------- | -------------------------------------------------------------------------------------------- |
| Inconsistent authoritative servers | Different answers / SOA serials per NS                                                       |
| Anycast routing instability        | Same NS IP, different `+nsid` instances, different latencies                                 |
| Partial outage                     | Some NS instances respond, others time out                                                   |
| Network path issues                | Packet loss to specific NS IPs; UDP fragmentation past the [EDNS bufsize](https://www.rfc-editor.org/rfc/rfc6891) |

**Compare authoritative responses:**

```bash
for ns in $(dig example.com NS +short); do
    echo "=== $ns ==="
    dig @$ns example.com A +norecurse +short
done

for ns in $(dig example.com NS +short); do
    echo "$ns: $(dig @$ns example.com SOA +short | awk '{print $3}')"
done
```

Different SOA serials across nameservers indicate a zone-transfer problem (AXFR/IXFR ACLs, NOTIFY drops, signer not pushing) rather than an answer problem.

**Anycast instance identification:**

```bash
dig +nsid @1.1.1.1 example.com

;; OPT PSEUDOSECTION:
; NSID: 4c 41 58 ("LAX" = Los Angeles instance)
```

NSID is defined by [RFC 5001](https://www.rfc-editor.org/rfc/rfc5001) and is widely supported by the major public resolvers; vendors document their site code conventions in their resolver docs.

### Slow resolution

**Symptom:** Queries take seconds when they should take milliseconds.

| Cause                                | Detection signal                                                |
| ------------------------------------ | --------------------------------------------------------------- |
| Cache miss on a long delegation chain | Normal on the first query; subsequent queries should be fast    |
| Per-NS timeout before failover       | Latency clusters near the resolver's `query-timeout`            |
| Lame delegation requiring retries    | `+trace` shows retries, several seconds spent at one hop        |
| DNSSEC adds DNSKEY/DS fetches        | Chain queries visible in `delv +rtrace`                         |

```bash
dig example.com | grep "Query time"

dig +trace +stats example.com

dig @8.8.8.8 example.com | grep -E "^example.com.*IN"
# example.com.        142   IN  A  ...
# TTL 142 means the record was fetched ~158 seconds ago (original 300)
```

The remaining TTL is your free side-channel for "how cached is this answer?" — useful when comparing resolvers without flushing them.

### Unexpected NXDOMAIN

**Symptom:** A domain you know exists returns `NXDOMAIN`.

| Cause                            | Verification                                                                |
| -------------------------------- | --------------------------------------------------------------------------- |
| Record actually deleted          | Authoritative NS also returns NXDOMAIN                                      |
| Negative cache                   | Authoritative answers correctly; resolver returns NXDOMAIN until TTL expires |
| Split-horizon DNS                | Public resolvers see NXDOMAIN; internal resolvers see the record            |
| Registry / registrar removal     | Parent zone has no NS for the domain                                        |

```bash
dig @ns1.example.com api.example.com A +norecurse

dig example.com NS @$(dig com NS +short | head -1)

whois example.com
```

**Negative cache duration** is governed by [RFC 2308 §5](https://www.rfc-editor.org/rfc/rfc2308#section-5):

```bash
dig example.com SOA +short
# ns1.example.com. hostmaster.example.com. 2024011501 7200 3600 1209600 3600
#                                                                        ^^^^
# Last value (MINIMUM, here 3600) bounds negative cache TTL.
# Effective negative TTL = min(SOA.MINIMUM, SOA RR TTL).
```

Resolvers may also cap negative TTLs themselves. Failure caching (`SERVFAIL`, timeouts) is a separate mechanism with its own limits ([RFC 9520](https://www.rfc-editor.org/rfc/rfc9520)).

## Resolver vs authoritative isolation

### Testing authoritative servers

Always verify authoritative servers before blaming a resolver. Resolvers are usually right; zones often are not.

```bash
dig example.com NS +short

dig @ns1.example.com example.com A +norecurse

# Healthy:
# - status: NOERROR
# - flags include 'aa'
# - Answer section contains the record
```

**Red flags in the authoritative response:**

| Issue                               | Meaning                                                                             |
| ----------------------------------- | ----------------------------------------------------------------------------------- |
| No `aa` flag                        | Server does not consider itself authoritative — lame delegation                     |
| `REFUSED`                           | ACL blocking the query, or zone not loaded                                          |
| `SERVFAIL`                          | Zone load failure (syntax error, missing file, signing pipeline crash)              |
| Different answers from different NS | Replication broken — AXFR/IXFR failure or out-of-band edits to one server only      |

### Glue records and in-bailiwick NS

When a zone's nameservers live **inside** the zone (`ns1.example.com` for `example.com`), the parent zone must publish **glue** A/AAAA records in the delegation, otherwise resolvers face a chicken-and-egg lookup ([RFC 1034 §4.2.1](https://www.rfc-editor.org/rfc/rfc1034#section-4.2.1)). Missing or stale glue is silent — the resolver simply gives up and the zone "intermittently disappears" for cold caches.

```bash
dig com. NS @a.root-servers.net +norecurse
dig example.com. NS @a.gtld-servers.net +norecurse
# Look in ADDITIONAL section for A/AAAA glue.
# Empty ADDITIONAL + in-bailiwick NS = broken delegation.
```

| Symptom                                | Likely cause                                                            |
| -------------------------------------- | ----------------------------------------------------------------------- |
| Cold-cache resolvers SERVFAIL          | Glue missing or stale at the registry; primed caches still work         |
| Glue IPs differ from in-zone A records | Operator updated the in-zone record but not the registrar's glue        |
| IPv6-only resolvers fail               | AAAA glue missing while A glue is present (or vice versa)               |

Update glue at the registrar in the same change set as any NS IP change, and verify with `dig @<TLD-NS> <zone> NS +norecurse` rather than trusting your own resolver.

### Comparing public resolvers

Different resolvers cache differently and apply different policies. Querying several in parallel triangulates whether the issue is global or local:

```bash
echo "Google:     $(dig @8.8.8.8 example.com +short)"
echo "Cloudflare: $(dig @1.1.1.1 example.com +short)"
echo "Quad9:      $(dig @9.9.9.9 example.com +short)"
echo "OpenDNS:    $(dig @208.67.222.222 example.com +short)"
```

| Result               | Meaning                                                       |
| -------------------- | ------------------------------------------------------------- |
| All match            | Likely correct; check authoritative if the answer is unexpected |
| One differs          | That resolver has stale cache or a different policy            |
| All differ           | Authoritative inconsistency — check zone replication           |
| Some return SERVFAIL | DNSSEC issue, EDE often present, or resolver-specific problem  |

**Resolver-specific behaviors:**

| Resolver             | DNSSEC validation | EDE | EDNS Client Subnet | Notes |
| -------------------- | ----------------- | --- | ------------------ | ----- |
| Google (8.8.8.8)     | Yes               | Yes | [Sent by default, truncated to /24 for IPv4](https://developers.google.com/speed/public-dns/docs/ecs) | |
| Cloudflare (1.1.1.1) | Yes               | Yes | [Not sent](https://developers.cloudflare.com/1.1.1.1/faq/), except to an Akamai debugging domain | |
| Quad9 (9.9.9.9)      | Yes               | Yes | Not sent (the 9.9.9.11 variant sends it) | Blocks known-malicious names, which then look like `NXDOMAIN` |

### Tracing the resolution path

`dig +trace` performs iterative resolution from your machine, showing each referral. It bypasses your configured resolver entirely, so it catches local resolver bugs that other tools miss:

```bash collapse={1-3}
# Illustrative output
$ dig +trace api.example.com

.                       518400  IN  NS  a.root-servers.net.
.                       518400  IN  NS  b.root-servers.net.
;; Received 239 bytes from 192.168.1.1#53(192.168.1.1) in 12 ms

com.                    172800  IN  NS  a.gtld-servers.net.
com.                    172800  IN  NS  b.gtld-servers.net.
;; Received 772 bytes from 198.41.0.4#53(a.root-servers.net) in 24 ms

example.com.            172800  IN  NS  ns1.example.com.
example.com.            172800  IN  NS  ns2.example.com.
;; Received 112 bytes from 192.5.6.30#53(a.gtld-servers.net) in 32 ms

api.example.com.        300     IN  A   192.0.2.50
;; Received 56 bytes from 192.0.2.1#53(ns1.example.com) in 45 ms
```

Read the trace as a sequence of referrals; the final section should answer with the `aa` flag set. If the trace stalls, the layer above the stall is where to look first.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    Stub["Stub resolver<br/>(your machine)"]
    Root["Root NS<br/>(a-m.root-servers.net)"]
    TLD["TLD NS<br/>(e.g. a.gtld-servers.net)"]
    Auth["Zone NS<br/>(ns1.example.com)"]
    Answer(["Answer with AA flag"])

    Stub -->|"NS ."| Root
    Root -->|"NS com."| TLD
    TLD -->|"NS example.com."| Auth
    Auth -->|"A example.com."| Answer

    Stub -. "no root NS reply" .-> F1["Local network or<br/>port 53 blocked"]
    Root -. "no TLD reply" .-> F2["TLD servers<br/>unreachable"]
    TLD -. "no NS for zone" .-> F3["Delegation missing<br/>at registry"]
    Auth -. "no AA flag" .-> F4["Lame delegation —<br/>NS not loaded"]
    Auth -. "SERVFAIL" .-> F5["Zone load error<br/>or DNSSEC bogus"]
```

*dig +trace failure points by hop, showing the root → TLD → zone path with annotated failure modes.*

| Pattern                   | Cause                                       |
| ------------------------- | ------------------------------------------- |
| Stops at TLD              | Delegation not registered or NS unreachable |
| `SERVFAIL` at zone NS     | Zone not loaded or DNSSEC bogus             |
| Timeout at one NS         | That instance is down; failover should mask it |
| Loop in referrals         | Misconfigured delegation (sibling NS records pointing at each other) |

> [!TIP]
> `dig +trace` does not perform DNSSEC validation. To trace **and** validate, combine `delv +rtrace` (validates) with `drill -TD` (shows each delegation's DNSSEC records).

## DNSSEC troubleshooting

### Validation failure workflow

When validation fails, resolvers return `SERVFAIL` to the client and (if EDE-aware) attach an INFO-CODE. The decision diagram above maps the common path. The command sequence:

```bash
dig example.com +cd       # Should succeed (validation disabled)
dig example.com           # Fails with SERVFAIL → DNSSEC

dig @1.1.1.1 example.com  # Look for "EDE: N (...)" in OPT pseudo-section

delv example.com +rtrace  # Detailed validation trace from local validator

# Visualize the chain:
# https://dnsviz.net/d/example.com/analyze/
```

DNSViz is the standard chain visualizer; it surfaces missing DS records, algorithm rollovers, and partial signing in one view. For a shell-only workflow, the [`dnsviz`](https://github.com/dnsviz/dnsviz) command-line tool's `probe` step emits the analysis as JSON. The [Verisign DNSSEC Debugger](https://dnssec-debugger.verisignlabs.com/) is a quick second opinion when DNSViz reports a lattice of warnings — it focuses on the chain-of-trust pass/fail at each tier.

### Common DNSSEC failures

**Expired signatures (EDE 7).**

```bash
dig example.com RRSIG +dnssec +multiline

example.com.  300 IN RRSIG A 13 2 300 (
                20240215000000 20240115000000 12345 example.com.
                abc123...signature... )
#               ^^^^^^^^^^^^^^
#               Signature expires 2024-02-15
```

Re-sign the zone. Check that automatic resigning (BIND `inline-signing`, PowerDNS LIVE-signed zones, Knot DNS automatic-policy) is running and that the signer's clock is correct.

**DS / DNSKEY mismatch (EDE 6 or 9).** The DS record in the parent zone must match the active KSK in your DNSKEY RRset:

```bash
dig example.com DS @$(dig com NS +short | head -1)

dig @ns1.example.com example.com DNSKEY +dnssec
```

The DS is a hash of one of your DNSKEYs (typically the KSK). After a key rollover the parent must publish a DS that matches the new key **before** the old one is removed.

**Unsupported algorithm.** The [IANA DNSSEC algorithm registry](https://www.iana.org/assignments/dns-sec-alg-numbers/dns-sec-alg-numbers.xhtml) (see [RFC 9904](https://www.rfc-editor.org/rfc/rfc9904)) says which algorithms implementations must support. For the common ones:

| ID  | Name            | Use for signing | Use for validation | Implementation |
| --- | --------------- | --------------- | ------------------ | -------------- |
| 8   | RSASHA256       | RECOMMENDED     | RECOMMENDED        | MUST           |
| 13  | ECDSAP256SHA256 | RECOMMENDED     | RECOMMENDED        | MUST           |
| 14  | ECDSAP384SHA384 | MAY             | RECOMMENDED        | Optional for signing |
| 15  | Ed25519         | RECOMMENDED     | RECOMMENDED        | RECOMMENDED    |

Under [RFC 4035 §5.2](https://www.rfc-editor.org/rfc/rfc4035#section-5.2), a validator that supports none of the algorithms in a zone's `DS` set treats the zone as insecure, not bogus. If an old or broken validator returns `SERVFAIL` instead, `dig +cd` through it will still succeed.

**Chain of trust broken.** Use [DNSViz](https://dnsviz.net/) for visual analysis. Most chain breaks come from either a DS record at the parent that does not match any current DNSKEY, or a DNSKEY RRset that is not signed by the KSK referenced in the DS.

### Key rollover issues

Key rollovers are a classic source of DNSSEC outages. [RFC 6781 §4.1](https://www.rfc-editor.org/rfc/rfc6781#section-4.1) describes the safe patterns: **pre-publish** for ZSKs, and for KSKs either **double-signature** (the simpler one, with a single exchange with the parent) or **double-DS**.

**ZSK pre-publish rollover:**

1. Generate `ZSK_new`.
2. Publish the DNSKEY RRset with both `ZSK_old` and `ZSK_new`, still signing with `ZSK_old`.
3. Wait at least the DNSKEY TTL so resolvers cache both keys.
4. Re-sign the zone with `ZSK_new`.
5. Wait at least the longest record TTL so old signatures leave caches.
6. Remove `ZSK_old`.

**KSK double-signature rollover:** publish both KSKs and sign the DNSKEY RRset with both, ask the parent to replace the old `DS` with the new one, wait at least the parent's `DS` TTL, then remove the old key.

**KSK double-DS rollover:**

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Signer as Zone signer
    participant Reg as Registrar / parent
    participant Res as Validating resolvers

    Signer->>Reg: Submit DS for KSK_new
    Reg->>Reg: Publish DS_old and DS_new
    Note over Reg,Res: Wait at least the parent DS TTL
    Signer->>Signer: Swap KSK_old for KSK_new in DNSKEY and re-sign it
    Note over Signer,Res: Wait at least the DNSKEY TTL
    Signer->>Reg: Request removal of DS_old
    Reg->>Reg: Publish DS_new only
```

*Double-DS: the parent lists both keys first, then the child swaps them. Skipping a wait means `SERVFAIL`.*

| Failure symptom                      | Cause                                                  | Recovery                                                   |
| ------------------------------------ | ------------------------------------------------------ | ---------------------------------------------------------- |
| `SERVFAIL` right after the key swap  | Resolvers still hold a DS set without the new key      | Put the old KSK back; wait at least the parent DS TTL      |
| `SERVFAIL` after publishing new keys | Records signed with a key resolvers cannot yet see     | Publish the DNSKEY well before signing with it             |
| Intermittent `SERVFAIL` (EDE 9)      | Some caches still hold an old DNSKEY or DS set         | Wait out the TTL; do not roll the zone again               |
| `SERVFAIL` during an algorithm change | Steps out of order: signatures, keys and DS disagree  | Follow [RFC 6781 §4.1.4](https://www.rfc-editor.org/rfc/rfc6781#section-4.1.4): signatures first, then DNSKEY, then DS |

> [!CAUTION]
> Never collapse two state changes into one step. The fastest safe recovery from a botched rollover is often to restore the previous DS at the registrar and let caches drain.

## Transport-layer issues: EDNS0, cookies and TCP fallback

DNSSEC is not the only common SERVFAIL source. The transport layer — EDNS0 buffer-size negotiation, UDP fragmentation, TCP fallback, and DNS Cookies — produces its own confusing class of failures, because errors usually surface as plain timeouts.

### EDNS0 buffer size and DNS Flag Day 2020

EDNS0 ([RFC 6891](https://www.rfc-editor.org/rfc/rfc6891)) lets a stub or resolver advertise the largest UDP response it is willing to accept. In 2020, the DNS community standardized on a default of **1232 bytes** ([DNS Flag Day 2020](https://www.dnsflagday.net/2020/)), derived from the IPv6 minimum MTU (1280) minus IPv6 + UDP headers. The change closes a long-standing class of UDP-fragmentation attacks and middlebox failures, and moves large responses (typically DNSSEC signatures and DNSKEY sets) onto TCP.

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant Stub as Stub / Resolver
    participant Auth as Authoritative NS
    participant Path as IP Path (MTU)

    Stub->>Auth: UDP query, EDNS bufsize=1232 (DNS Flag Day 2020)
    alt Response ≤ 1232 bytes
        Auth-->>Stub: UDP response, fits one datagram
    else Response > 1232 bytes
        Auth-->>Stub: UDP response with TC=1 (truncated)
        Note over Stub,Auth: RFC 1035 §4.2.1 truncation signal.<br/>This avoids IP fragmentation.
        Stub->>Auth: Retry over TCP/53 (or TCP/853 for DoT)
        Auth-->>Stub: Full response over TCP
    end

    Note over Stub,Path: If TCP/53 is firewalled,<br/>large responses (DNSKEY, RRSIG)<br/>silently fail → SERVFAIL or timeout.
    Note over Stub,Auth: Diagnose with:<br/>dig +bufsize=512 NAME DNSKEY +dnssec (force TC=1)<br/>dig +tcp NAME (verify TCP path).
```

*EDNS0 negotiation and the truncation and TCP fallback path.*

Two failure modes dominate:

1. **TCP/53 (or TCP/853 for DoT) firewalled.** Truncated responses cannot be retried, and large RRsets fail intermittently — usually for DNSSEC-signed zones, and above all the DNSKEY RRset. Symptoms: timeouts only on certain query types; small queries succeed.
2. **Middlebox strips EDNS or rewrites bufsize.** Some legacy CPE devices and load balancers either drop EDNS OPT RRs or claim a bufsize the path cannot carry. Symptoms: `FORMERR`, persistent UDP timeouts despite TCP working.

```bash
dig +bufsize=512 example.com DNSKEY +dnssec   # Force truncation on signed zones
dig +tcp example.com DNSKEY           # Verify TCP/53 reachability end-to-end
dig +bufsize=1232 example.com DNSKEY  # The Flag Day default

dig +noedns example.com               # EDNS-stripping middlebox check
```

ISC's [DNS Flag Day 2020 announcement](https://www.isc.org/blogs/dns-flag-day-2020/) and the [APNIC measurement study](https://blog.apnic.net/2020/12/14/measuring-the-impact-of-dns-flag-day-2020/) cover the operational rationale and the long tail of broken networks.

### DNS cookies and BADCOOKIE

DNS Cookies ([RFC 7873](https://www.rfc-editor.org/rfc/rfc7873), updated by [RFC 9018](https://www.rfc-editor.org/rfc/rfc9018)) provide a lightweight off-path-spoofing defense and a way for servers to soft-rate-limit unknown clients. `dig` sends the COOKIE option by default; the relevant flags:

| Flag           | Effect                                                                              |
| -------------- | ----------------------------------------------------------------------------------- |
| `+cookie`      | Send the COOKIE option (default)                                                    |
| `+nocookie`    | Suppress the COOKIE option — useful when testing legacy resolvers                   |
| `+nobadcookie` | Disable the automatic retry when the server returns RCODE 23 `BADCOOKIE`            |

A `BADCOOKIE` (RCODE 23) from a server you have not previously contacted is **not** an error — it is the server asking the client to retry with the issued server cookie. Resolvers handle this transparently; bare `dig` shows the retry. If you see `BADCOOKIE` *not* followed by a successful retry, suspect a stateful middlebox swallowing the second packet. ISC's [DNS Cookies in BIND 9](https://kb.isc.org/docs/aa-01387) describes the production interaction with Response-Rate Limiting.

### Wireshark and server-side captures

When `dig` cannot reproduce the failure, drop to packet capture. Wireshark's DNS dissector handles plain DNS, EDNS0 OPT records, DoT, and DoQ; the standard capture filters are `port 53` (Do53), `port 853` (DoT), and `port 443` for DoH (with a TLS keylog file to decrypt). On the server side:

```bash
sudo tcpdump -i any -nn -s0 -w dns.pcap '(port 53 or port 853)'
```

Then open `dns.pcap` in Wireshark and use display filters like `dns.flags.rcode != 0`, `dns.qry.name contains "example"`, or `dns.opt.code == 15` (the Extended DNS Errors option), with the code itself in `dns.opt.ext_error.info_code`. Wireshark's [DNS dissector documentation](https://www.wireshark.org/docs/dfref/d/dns.html) lists every available field reference.

### dnstap and resolver query logs

Text-format `query-log` in BIND or `unbound-control` log dumps are I/O-heavy and lose detail. **dnstap** ([dnstap.info](https://dnstap.info/)) — a Frame Streams + protobuf binary format — is supported by BIND, Unbound, Knot Resolver, CoreDNS, and dnsdist. It captures every authoritative or resolver-side message asynchronously, and `dnstap-read -y` decodes a `.tap` file to YAML for grep-friendly inspection.

```bind title="named.conf — BIND dnstap"
options {
    dnstap { all; };
    dnstap-output file "/var/named/dnstap.dtap";
};
```

```bash
dnstap-read -y /var/named/dnstap.dtap | less
```

dnstap is the right tool when the question is "what did *this* resolver actually do?" — it records the queries this resolver received and sent upstream, and the responses, with timing. Pair it with [`unbound-control dump_cache`](https://nlnetlabs.nl/documentation/unbound/unbound-control/) when you need to inspect a resolver's view of a name without restarting it.

## Cache and propagation debugging

### "DNS propagation" is cache expiry

DNS does not actively push updates. Changes take effect as cached records expire. Four caches matter:

1. **Record TTL** — how long any resolver may cache a successful answer ([RFC 1035 §3.2.1](https://www.rfc-editor.org/rfc/rfc1035#section-3.2.1)).
2. **Negative cache TTL** — how long NXDOMAIN/NODATA persists, bounded by `min(SOA.MINIMUM, SOA TTL)` ([RFC 2308 §5](https://www.rfc-editor.org/rfc/rfc2308#section-5)).
3. **Resolver policy** — some resolvers raise very low TTLs or cap very high ones, so do not count on an exact value.
4. **Browser and OS caches** — Chrome, Firefox, and the OS stub all cache independently, with their own (often shorter) TTLs.

**Propagation verification:**

```bash
dig @ns1.example.com example.com A +norecurse

dig @8.8.8.8 example.com +norecurse
# Empty answer → not cached; the next query will fetch fresh.
# Answer with TTL → cached; remaining TTL shows time-to-live.
# Best effort only: anycast instances keep separate caches.

dig @8.8.8.8 example.com
```

### Flushing caches

**Public resolver cache flush** (only flushes that resolver, not the internet):

| Resolver   | Method                                                                              |
| ---------- | ----------------------------------------------------------------------------------- |
| Google     | [Google Public DNS cache flush](https://developers.google.com/speed/public-dns/cache) |
| Cloudflare | [Cloudflare 1.1.1.1 purge cache](https://1.1.1.1/purge-cache/)                       |
| OpenDNS    | [OpenDNS cache check / flush](https://cachecheck.opendns.com/)                       |

**Browser cache flush:**

| Browser | Method                                           |
| ------- | ------------------------------------------------ |
| Chrome  | `chrome://net-internals/#dns` → Clear host cache |
| Firefox | `about:networking#dns` → Clear DNS Cache         |
| Edge    | `edge://net-internals/#dns` → Clear host cache   |
| Safari  | Clear via macOS system cache                     |

**Operating system cache flush:**

```bash
# macOS
sudo dscacheutil -flushcache
sudo killall -HUP mDNSResponder

# Linux (systemd-resolved)
sudo resolvectl flush-caches

# Windows
ipconfig /flushdns
```

The systemd-resolved command is documented in [`resolvectl(1)`](https://www.freedesktop.org/software/systemd/man/resolvectl.html); macOS requires both commands because `dscacheutil` only flushes the legacy DirectoryService cache and `mDNSResponder` holds the active stub cache.

### Pre-migration TTL strategy

Before changing any record that will be queried during a migration, lower its TTL to the migration window you can tolerate, then **wait for the old TTL to expire** before making the actual change:

```bash
dig example.com +short   # Note the current TTL

# 1. Lower TTL to 300 (or your migration TTL) at the provider
# 2. Wait at least the OLD TTL — if it was 86400, that is 24 hours
# 3. Verify the new TTL is in effect everywhere:
dig @8.8.8.8 example.com   # TTL should be ≤ 300
# 4. Make the actual change
# 5. After verification, restore the higher steady-state TTL
```

> [!WARNING]
> The most common DNS migration mistake is lowering TTL and immediately making the change. Resolvers still hold the old record at the old TTL — the new TTL only applies to the next refresh. Skip the wait and the change spreads at the old TTL, as if you had never lowered it.

## CDN and GeoDNS pitfalls

### Resolver location vs client location

Without EDNS Client Subnet, GeoDNS picks a region from the resolver's IP, not the end user's. When users on the same continent route through a public resolver in another region (or through corporate DNS in a far-away office), routing degrades silently.

**EDNS Client Subnet (ECS).** [RFC 7871](https://www.rfc-editor.org/rfc/rfc7871) lets a resolver forward a truncated client subnet so authoritative GeoDNS can localize the answer:

```bash
dig +subnet=203.0.113.0/24 example.com @8.8.8.8

dig +subnet=203.0.113.0/24 example.com @ns1.example-cdn.net
```

**ECS privacy stance varies:**

- Google Public DNS sends ECS by default ([Google Public DNS — ECS docs](https://developers.google.com/speed/public-dns/docs/ecs)).
- Cloudflare 1.1.1.1 does not send ECS to authoritative servers other than a single Akamai debug zone, by design ([Cloudflare 1.1.1.1 FAQ](https://developers.cloudflare.com/1.1.1.1/faq/)).
- Quad9 and most privacy-focused resolvers strip ECS entirely.

If your CDN relies on ECS for steering and your users go through a privacy resolver, you will see a population concentrate at whichever region is closest to the resolver's anycast PoP.

### Health check and failover delays

Clients can keep receiving an address that is no longer healthy when:

1. The health check has not yet detected failure.
2. The DNS TTL has not yet expired in downstream caches.
3. A resolver is intentionally serving stale data per [RFC 8767](https://www.rfc-editor.org/rfc/rfc8767) because the authoritative is unreachable.

```bash
dig @authoritative-ns.example.com www.example.com +short
dig @8.8.8.8 www.example.com +short
```

Mitigation:

- Use a low TTL (60–300s) for health-checked records.
- Tighten health-check intervals and failure thresholds.
- Prefer anycast at the IP layer — failover happens in BGP, not DNS — when sub-second cutover matters.

### CNAME flattening complications

A CNAME cannot sit at a zone apex, because it may not coexist with the SOA and NS records there ([RFC 1034 §3.6.2](https://www.rfc-editor.org/rfc/rfc1034#section-3.6.2)). Providers work around this with CNAME flattening or ALIAS records: the DNS provider resolves the target itself and serves A/AAAA records at the apex.

Side effects to remember when debugging:

1. **The target is invisible from outside.** `dig example.com CNAME` returns nothing, so check the provider's configuration.
2. **GeoDNS accuracy.** If the target is a third party's GeoDNS name, the answer may reflect where the provider resolved from, not where the user is.
3. **Verification tools.** Anything that expects to see a CNAME at that name will not find one.

## Incident playbook

### Initial triage script

A 30-second triage script you can paste into any production shell:

```bash title="dns-triage.sh" collapse={1-3}
#!/bin/bash
DOMAIN=${1:?Usage: $0 domain.com}

echo "=== DNS Triage for $DOMAIN ==="
echo ""

echo "--- Authoritative Nameservers ---"
dig $DOMAIN NS +short
echo ""

echo "--- Direct Query to Each NS ---"
for ns in $(dig $DOMAIN NS +short 2>/dev/null); do
    echo "$ns:"
    dig @$ns $DOMAIN A +norecurse +short 2>/dev/null || echo "  FAILED"
done
echo ""

echo "--- SOA Serial Consistency ---"
for ns in $(dig $DOMAIN NS +short 2>/dev/null); do
    serial=$(dig @$ns $DOMAIN SOA +short 2>/dev/null | awk '{print $3}')
    echo "$ns: $serial"
done
echo ""

echo "--- Public Resolver Comparison ---"
echo "Google 8.8.8.8:     $(dig @8.8.8.8 $DOMAIN A +short 2>/dev/null)"
echo "Cloudflare 1.1.1.1: $(dig @1.1.1.1 $DOMAIN A +short 2>/dev/null)"
echo "Quad9 9.9.9.9:      $(dig @9.9.9.9 $DOMAIN A +short 2>/dev/null)"
echo ""

echo "--- DNSSEC Status ---"
dig $DOMAIN +dnssec +short 2>/dev/null
echo ""
echo "With +cd (validation disabled):"
dig $DOMAIN +cd +short 2>/dev/null
echo ""

echo "--- TTL Check ---"
dig $DOMAIN | grep -E "^$DOMAIN.*IN" | head -1
```

### Escalation decision tree

| Finding                     | Escalation Path                                |
| --------------------------- | ---------------------------------------------- |
| All NS unreachable          | Infrastructure team / managed DNS provider     |
| Lame delegation             | DNS administrator (zone not loaded on the NS)  |
| DNSSEC validation failure   | DNSSEC key management team / registrar (DS)    |
| Resolver-specific issue     | Affected ISP / public resolver operator (rare) |
| Inconsistent NS responses   | Zone-transfer / replication owner              |
| Registry delegation missing | Registrar account or domain status (e.g. `clientHold`) |

### Rollback strategies

**Record change rollback:**

If you lowered TTL before the change, just revert the record — propagation is bounded by the new low TTL. If you did not lower TTL first, revert and either wait for the old TTL or flush major resolver caches (incomplete, but covers most user impact).

**Nameserver change rollback:** NS changes propagate slowly because TLD-served NS RRs typically have 48-hour TTLs. Three options, in increasing impact:

1. **Revert at the registrar** — easiest if no real traffic shifted yet.
2. **Keep new NS, fix the zone there** — usually faster than waiting for NS rollback to propagate.
3. **Run both old and new NS with consistent data** — gives the safest soft-cutover; leaves you free to revert at the registrar later.

**DNSSEC rollback:**

If DNSSEC is breaking resolution and you need traffic restored immediately:

1. **Emergency DS removal at the registrar.** Without a DS at the parent the zone is treated as unsigned and validators stop rejecting it.
2. **Wait out the DS TTL.** Resolvers keep using the cached DS until it expires; for `.com` that is up to a day (86400 seconds). This is not a quick undo. Flushing large public resolvers helps some users sooner.
3. **Re-enable DNSSEC** only after the signing pipeline is fixed and verified end to end.

### Postmortem checklist

- [ ] **Timeline.** When did the issue start? When was it detected? When was it resolved?
- [ ] **Symptoms.** What queries failed and from where? Which RCODE/EDE were users seeing?
- [ ] **Root cause.** Which specific misconfiguration, expired key, or replication failure?
- [ ] **Resolution.** Which change fixed it? Was a rollback necessary?
- [ ] **TTL impact.** How long were stale or NXDOMAIN-cached records served beyond the fix?
- [ ] **Detection gap.** Could synthetic monitoring or RUM have caught this earlier?
- [ ] **Prevention.** Which process change (rollover automation, DS-monitoring, signing observability) prevents recurrence?

## Takeaways

Troubleshooting DNS is mostly isolating layers. Check that the authoritative servers serve the right data, compare resolvers to spot stale or filtered answers, and trace the delegation to find the broken hop. `dig +norecurse`, `dig +trace` and `dig +cd` cover the authoritative, the chain and DNSSEC respectively.

"Propagation" is cache expiry: lower the TTL, wait out the **old** TTL, change, verify, restore. Flushing public resolvers shortens your own test loop, not the internet's. For DNSSEC, change one thing at a time and know that emergency DS removal takes as long as the parent's DS TTL. DNS is patient; your rollover plan should be too.

## Quick reference

- **`SERVFAIL` + `+cd` succeeds** → DNSSEC validation failure; read EDE, check signatures and DS.
- **`SERVFAIL` + `+cd` fails** → authoritative or network issue; query NS directly with `+norecurse`.
- **Intermittent failures** → compare NS responses, check SOA serial consistency, identify anycast instance with `+nsid`.
- **Slow resolution** → use `+trace +stats` to find the slow hop; check for lame delegation and DNSSEC fetch overhead.
- **Unexpected NXDOMAIN** → verify authoritative servers, then check negative cache (SOA `MINIMUM`).
- **Propagation delay** → verify authoritative has new data, wait for old TTL, flush downstream caches.
- **Key rollover failure** → ensure the DS at the parent matches a published KSK; change one thing per TTL; recover by restoring the previous state.
- **Large-response timeouts (DNSKEY)** → suspect TCP/53 firewalled or EDNS-stripping middlebox; verify with `dig +tcp` and `dig +bufsize=512 DNSKEY +dnssec`.
- **Cold-cache zone disappears** → check parent glue with `dig @<TLD-NS> <zone> NS +norecurse` and inspect the ADDITIONAL section.

## References

- [RFC 1034 — Domain Names: Concepts and Facilities](https://www.rfc-editor.org/rfc/rfc1034)
- [RFC 1035 — Domain Names: Implementation and Specification](https://www.rfc-editor.org/rfc/rfc1035)
- [RFC 1912 — Common DNS Operational and Configuration Errors](https://www.rfc-editor.org/rfc/rfc1912)
- [RFC 2308 — Negative Caching of DNS Queries (DNS NCACHE)](https://www.rfc-editor.org/rfc/rfc2308)
- [RFC 4033/4034/4035 — DNSSEC Introduction, Records, and Protocol](https://www.rfc-editor.org/rfc/rfc4035)
- [RFC 5001 — DNS Name Server Identifier (NSID) Option](https://www.rfc-editor.org/rfc/rfc5001)
- [RFC 6781 — DNSSEC Operational Practices, Version 2](https://www.rfc-editor.org/rfc/rfc6781)
- [RFC 6891 — Extension Mechanisms for DNS (EDNS(0))](https://www.rfc-editor.org/rfc/rfc6891)
- [RFC 7858 — DNS over TLS](https://www.rfc-editor.org/rfc/rfc7858)
- [RFC 7871 — Client Subnet in DNS Queries](https://www.rfc-editor.org/rfc/rfc7871)
- [RFC 7873 — DNS Cookies](https://www.rfc-editor.org/rfc/rfc7873)
- [RFC 8484 — DNS over HTTPS](https://www.rfc-editor.org/rfc/rfc8484)
- [RFC 8767 — Serving Stale Data to Improve DNS Resiliency](https://www.rfc-editor.org/rfc/rfc8767)
- [RFC 8914 — Extended DNS Errors](https://www.rfc-editor.org/rfc/rfc8914)
- [RFC 9018 — Interoperable DNS Server Cookies](https://www.rfc-editor.org/rfc/rfc9018)
- [RFC 9250 — DNS over Dedicated QUIC Connections](https://www.rfc-editor.org/rfc/rfc9250)
- [RFC 9520 — Negative Caching of DNS Resolution Failures](https://www.rfc-editor.org/rfc/rfc9520)
- [RFC 9904 — DNSSEC Cryptographic Algorithm Recommendation Update Process](https://www.rfc-editor.org/rfc/rfc9904)
- [IANA DNS Parameters Registry](https://www.iana.org/assignments/dns-parameters/dns-parameters.xhtml)
- [IANA DNS Security Algorithm Numbers](https://www.iana.org/assignments/dns-sec-alg-numbers/dns-sec-alg-numbers.xhtml)
- [BIND 9 Administrator Reference Manual](https://bind9.readthedocs.io/) — `dig`, `delv`, resolver configuration
- [Knot DNS — kdig manpage](https://www.knot-dns.cz/docs/latest/html/man_kdig.html)
- [NLnet Labs — ldns / drill](https://nlnetlabs.nl/projects/ldns/about/) and [`drill(1)`](https://manpages.debian.org/bookworm/ldnsutils/drill.1.en.html)
- [DNSViz](https://dnsviz.net/) — DNSSEC chain visualization
- [Verisign DNSSEC Debugger](https://dnssec-debugger.verisignlabs.com/) — alternative chain analyzer
- [DNS Flag Day 2020](https://www.dnsflagday.net/2020/) — EDNS buffer size 1232 to avoid UDP fragmentation
- [ISC — DNS Flag Day 2020](https://www.isc.org/blogs/dns-flag-day-2020/) — operator guidance
- [ISC — DNS Cookies in BIND 9](https://kb.isc.org/docs/aa-01387) — RFC 7873 in production
- [dnstap.info](https://dnstap.info/) — high-rate structured DNS logging
- [Wireshark DNS dissector reference](https://www.wireshark.org/docs/dfref/d/dns.html) — display-filter fields
- [Cloudflare — Unwrap the SERVFAIL](https://blog.cloudflare.com/unwrap-the-servfail/) — Extended DNS Errors in production
- [Cloudflare 1.1.1.1 FAQ](https://developers.cloudflare.com/1.1.1.1/faq/) — privacy stance and ECS handling
- [Google Public DNS — EDNS Client Subnet](https://developers.google.com/speed/public-dns/docs/ecs)
- [Julia Evans — How to use dig](https://jvns.ca/blog/2021/12/04/how-to-use-dig/) — practical dig usage guide
