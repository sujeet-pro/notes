---
title: "The network path: DNS, TLS 1.3, HTTP/2, HTTP/3"
description: "The web request path end to end: DNS resolution and caching, TCP and TLS 1.3 with 0-RTT, HTTP/2 and HTTP/3 over QUIC, with failure modes, rollout and monitoring."
date: 2023-09-01
lastVerified: 2027-01-02
tags: [foundations, networking, dns, tls, http, quic]
---
# The network path: DNS, TLS 1.3, HTTP/2, HTTP/3

Before your server does any work, an uncached HTTPS request has already paid several round trips: one lookup to find the address, one handshake to open a path, another to secure it, and only then the request itself. This note walks that path layer by layer, with the parts that tend to break.

It stops at the edge. Caching and CDN invalidation have [their own note](http-caching-cdns-and-invalidation.md), and service-to-service traffic inside a data centre is out of scope.

## The path at a glance

```mermaid
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant B as Browser
    participant R as Recursive resolver
    participant A as Authoritative DNS
    participant E as Edge server
    B->>R: Where is api.example.com?
    R->>A: Iterative queries (if not cached)
    A-->>R: Address
    R-->>B: Address
    B->>E: TCP handshake
    B->>E: TLS 1.3 handshake, ALPN picks HTTP version
    B->>E: Request
    E-->>B: Response
```

With HTTP/3 the TCP and TLS steps merge into one QUIC handshake.

| Layer | Job | What breaks in production |
| :--- | :--- | :--- |
| DNS | Turn a name into addresses and connection hints | Stale caches at cutover, long negative TTLs, DNSSEC expiry |
| Transport (TCP or QUIC) | Reachability, loss recovery, congestion control | Head-of-line blocking, slow start, blocked UDP/443 |
| TLS 1.3 | Authenticate the server, encrypt, negotiate the protocol | 0-RTT replay, expired or incomplete certificate chains |
| HTTP | Map requests onto connections and streams | Stream floods, parser ambiguity, too many connections |

### Counting round trips

Milliseconds depend on geography and luck, so compare round trips (RTT). These are the round trips before the request can leave, on a new connection, with the DNS answer already cached:

| Stack | First visit | Resumed | Resumed with 0-RTT |
| :--- | :--- | :--- | :--- |
| HTTP/1.1 over TLS 1.2 | 3 (1 TCP + 2 TLS) | 2 | Not available |
| HTTP/2 over TLS 1.3 | 2 (1 TCP + 1 TLS) | 2 | 1 (TCP only) |
| HTTP/3 over QUIC | 1 | 1 | 0 |

Add one more for the response. A common surprise: resuming a TLS 1.3 session on a new TCP connection still costs two round trips. It saves CPU and certificate bytes, not a trip, unless you use 0-RTT.

### Worked example: Northloom

**Northloom** is a fictional online shop used here for sizing. Every number is made up: 20,000 page views a minute on average, a peak of 100,000, 30% of views arriving on a cold connection, and six requests to the same origin per view.

| Per minute | Average | Peak | Calculation |
| :--- | :--- | :--- | :--- |
| Page views | 20,000 (333 a second) | 100,000 (1,667 a second) | Peak is five times average |
| Cold page views | 6,000 | 30,000 | views × 30% |
| Same-origin sub-requests | 120,000 | 600,000 | views × 6 |
| Handshakes on HTTP/1.1, six connections each | 36,000 | 180,000 | cold views × 6 |
| Handshakes on HTTP/2 or HTTP/3, one connection each | 6,000 | 30,000 | cold views × 1 |

Six times the handshakes, and six separate slow starts, is the case for multiplexing in one table.

## DNS

DNS ([RFC 1034](https://www.rfc-editor.org/rfc/rfc1034), [RFC 1035](https://www.rfc-editor.org/rfc/rfc1035)) is a hierarchical, eventually consistent key-value store. Nothing "propagates": authoritative changes are live at once, and callers wait for every cache in between to expire.

### Caches before the first packet

| Order | Layer | Notes |
| :--- | :--- | :--- |
| 1 | Browser cache (inspect at `chrome://net-internals/#dns` or `about:networking#dns`) | Chrome keeps a system-resolver answer for 60 s and [raises shorter TTLs to 60 s](https://chromium.googlesource.com/chromium/src/+/HEAD/net/dns/host_resolver_manager_job.cc) in its own DNS client |
| 2 | `hosts` file | `/etc/hosts` (lookup order set in `/etc/nsswitch.conf` on Linux), or `%SystemRoot%\System32\drivers\etc\hosts` on Windows; skips DNS entirely |
| 3 | Multicast DNS | Resolves `.local` names on the local link over UDP 5353, to `224.0.0.251` or `ff02::fb` ([RFC 6762](https://www.rfc-editor.org/rfc/rfc6762)); no recursive resolver is involved |
| 4 | OS resolver cache | `systemd-resolved`, `mDNSResponder`, Windows DNS Client |
| 5 | Stub resolver | The OS library behind `getaddrinfo`; sends a query with recursion desired (`RD=1`) to the configured resolvers |

### How a lookup is resolved

A recursive resolver answers your **recursive** query (`RD=1`) by making **iterative** ones (`RD=0`) of its own, following referrals:

1. **Root.** It starts from built-in root hints and refreshes them by asking a root server for `. NS` (*priming*). There are 13 root server names (`a` to `m`), a limit inherited from the 512-byte UDP packet, run by 12 organisations and served from [many anycast instances](https://root-servers.org/). With [query name minimisation](https://www.rfc-editor.org/rfc/rfc9156) it sends only as much of the name as this hop needs (`com`), not the full hostname, and gets a referral.
2. **TLD.** It asks the `.com` servers about `example.com` and gets the zone's nameservers.
3. **Authoritative.** It asks those for `api.example.com` and receives an answer with the `AA` (authoritative) flag.

Priming has its own specification, [RFC 9609](https://www.rfc-editor.org/rfc/rfc9609).

When a zone's nameservers live inside the zone itself, the referral must also carry their addresses (**glue**), or the lookup would chase its own tail. [RFC 9471](https://www.rfc-editor.org/rfc/rfc9471) requires all of that in-domain glue, or the truncation bit set so the resolver retries over TCP.

### UDP, TCP and packet size

DNS starts on UDP. [EDNS(0)](https://www.rfc-editor.org/rfc/rfc6891) lifts the old 512-byte limit, and [DNS Flag Day 2020](https://www.dnsflagday.net/2020/) recommends advertising 1232 bytes to avoid IP fragmentation. Larger answers come back truncated and are retried over TCP, which [RFC 7766](https://www.rfc-editor.org/rfc/rfc7766) requires implementations to support. A firewall that blocks TCP/53 breaks large DNSSEC answers in a very confusing way.

### TTLs and caching

- **TTL** is how long, in seconds, an answer may be cached. Authoritative servers send the configured value; caches count it down; `0` means use it once and do not cache.
- **Negative answers** (`NXDOMAIN`, or a name with no record of that type) are cached for the smaller of the SOA's TTL and its `MINIMUM` field ([RFC 2308](https://www.rfc-editor.org/rfc/rfc2308)). A day-long value means a typo stays broken for a day; 300 to 3600 seconds is a sensible range. [RFC 8020](https://www.rfc-editor.org/rfc/rfc8020) adds that `NXDOMAIN` for a name means nothing exists below it either.
- **Failures** (`SERVFAIL`, timeouts, validation errors) are cached too, and briefly. [RFC 9520](https://www.rfc-editor.org/rfc/rfc9520) requires at least 1 second and at most 5 minutes.
- **Serve-stale** ([RFC 8767](https://www.rfc-editor.org/rfc/rfc8767)) lets a resolver hand out an expired record while the authoritative servers are unreachable. It suggests a 30-second TTL on the stale answer and keeping stale data for one to three days.
- **Prefetch** refreshes popular records just before they expire. In [BIND](https://bind9.readthedocs.io/en/latest/reference.html#namedconf-statement-prefetch), by default, a query arriving with 2 seconds or less left triggers it, for records whose original TTL was at least 9 seconds.

More on choosing TTLs: [DNS records, TTLs and caching](dns-records-ttl-and-caching.md).

### Records on the request path

| Record | Rule that matters |
| :--- | :--- |
| `A`, `AAAA` | IPv4 and IPv6 addresses |
| `CNAME` | An alias; cannot sit at the zone apex beside `NS` and `SOA` |
| `ALIAS` or CNAME flattening | A provider feature that resolves the target and returns addresses at the apex ([Cloudflare](https://developers.cloudflare.com/dns/cname-flattening/), [Route 53](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-choosing-alias-non-alias.html)) |
| `SVCB` (64), `HTTPS` (65) | Advertise protocols, port, address hints and ECH keys before connecting; alias mode works at the apex |
| `NS` | Delegation; in-zone targets need glue |
| `CAA` | Limits which certificate authorities may issue |

`MX` and `SRV` targets must be names with address records, never a `CNAME`, and each string in a `TXT` record is limited to 255 bytes.

The `HTTPS` and `SVCB` records are specified in [RFC 9460](https://www.rfc-editor.org/rfc/rfc9460).

### Anycast, client subnet and Happy Eyeballs

- **Anycast.** Root servers, public resolvers (`1.1.1.1`, `8.8.8.8`, `9.9.9.9`) and managed DNS such as Route 53 announce one address from many sites. "Nearest" is decided by routing, not geography, and each site has its own cache, so miss rates are higher than a single shared cache would suggest.
- **DNS steering is coarse.** A weighted or geographic answer is chosen once per resolver cache miss, and shared by everyone behind that cache. Steer to regions with DNS and balance individual requests with load balancers.
- **EDNS Client Subnet** ([RFC 7871](https://www.rfc-editor.org/rfc/rfc7871)) passes part of the client address (typically a `/24` for IPv4 or `/56` for IPv6) to the authoritative server for better geographic answers, at a cost in privacy and cache efficiency, since answers are then cached per subnet scope. Google Public DNS sends it; Cloudflare's 1.1.1.1 does not.
- **Happy Eyeballs** ([RFC 8305](https://www.rfc-editor.org/rfc/rfc8305)). Dual-stack clients query `AAAA` and `A` together, give IPv6 a short head start (50 ms if `A` arrives first) and then stagger connection attempts (250 ms recommended).

### Authenticity and privacy

These are two different problems:

- **DNSSEC** ([RFC 4033](https://www.rfc-editor.org/rfc/rfc4033) to 4035) signs record sets (`RRSIG`), checked against `DNSKEY` records whose hashes sit in the parent's `DS`, up to the root trust anchor. A validating resolver sets the `AD` flag; a client can set `CD` to skip validation. It detects forged answers, such as cache poisoning of the Kaminsky (2008) or SAD DNS (2020) kind, and hides nothing. Proof that a name does not exist uses `NSEC`, which lets anyone walk the zone, or hashed `NSEC3`, best run with zero extra iterations ([RFC 9276](https://www.rfc-editor.org/rfc/rfc9276)). Automate `DS` updates with `CDS`/`CDNSKEY` ([RFC 7344](https://www.rfc-editor.org/rfc/rfc7344), [RFC 8078](https://www.rfc-editor.org/rfc/rfc8078)) where your registry supports it. [RFC 9615](https://www.rfc-editor.org/rfc/rfc9615) adds authenticated bootstrapping for newly signed zones.
- **Cheaper anti-spoofing** comes from source port randomisation and [DNS Cookies](https://www.rfc-editor.org/rfc/rfc7873).
- **Encrypted transports** hide queries between you and your resolver, not between the resolver and authoritative servers. Message sizes still leak a little, which [padding](https://www.rfc-editor.org/rfc/rfc7830) reduces ([policy](https://www.rfc-editor.org/rfc/rfc8467)).

| Transport | Standard | Port | In practice |
| :--- | :--- | :--- | :--- |
| DoT | [RFC 7858](https://www.rfc-editor.org/rfc/rfc7858) | TCP 853 | Easy to identify and filter; used by Android Private DNS and `systemd-resolved` |
| DoH | [RFC 8484](https://www.rfc-editor.org/rfc/rfc8484) | 443 | `application/dns-message` over HTTPS; blends with web traffic; built into browsers and Windows 11, where it can bypass split-horizon DNS |
| DoQ | [RFC 9250](https://www.rfc-editor.org/rfc/rfc9250) | UDP 853 | QUIC without TCP head-of-line blocking; easy to block |
| Oblivious DoH | [RFC 9230](https://www.rfc-editor.org/rfc/rfc9230) (Experimental) | 443 via a proxy | The proxy sees who, the resolver sees what |

The [DNS security note](dns-security-doh-dot-dnssec.md) goes further.

### Diagnostic commands

```bash
dig api.example.com                      # status, flags, TTL, query time
dig +trace api.example.com               # walk root -> TLD -> authoritative
dig +norecurse @8.8.8.8 api.example.com  # is it already cached?
dig +dnssec +multi example.com           # signatures and the AD flag
dig +cd example.com                      # skip validation, to isolate DNSSEC faults
dig HTTPS example.com                    # ALPN, address hints, ECH
```

## Transport and TLS 1.3

### TCP and slow start

A new TCP connection costs one round trip (`SYN`, `SYN-ACK`, `ACK`) before TLS can begin. It then starts cautiously: the initial window is typically **10 segments**, about 14,600 bytes at a 1,460-byte segment size ([RFC 6928](https://www.rfc-editor.org/rfc/rfc6928)), and roughly doubles each round trip during slow start. A large response, or bulky uncompressed headers, waits for extra round trips.

TCP is also hard to change. Middleboxes drop unfamiliar options, which is why [TCP Fast Open](https://www.rfc-editor.org/rfc/rfc7413), data in the `SYN`, never became dependable on the open internet.

### The TLS 1.3 handshake

TLS 1.3 is specified in [RFC 9846](https://www.rfc-editor.org/rfc/rfc9846), which replaced RFC 8446 in 2026; the section links below point at the original.

TLS 1.2 needs two round trips. TLS 1.3 needs one, because the client guesses the key exchange group and sends its key share in the first message (usually X25519 or P-256; a wrong guess costs an extra `HelloRetryRequest` round trip).

| Phase | Messages | Protection |
| :--- | :--- | :--- |
| Key exchange | `ClientHello` (`supported_versions` 0x0304, `key_share`, ALPN), `ServerHello` | Plaintext, including server name, ALPN list and groups unless ECH is used |
| Parameters | `EncryptedExtensions`, including the chosen protocol (plaintext in TLS 1.2) | Handshake keys |
| Authentication | `Certificate`, `CertificateVerify` (proves key ownership over the transcript hash), `Finished` | Handshake keys |
| Application | HTTP | Application keys, derived separately with HKDF |

[TLS 1.3 removed](https://www.rfc-editor.org/rfc/rfc8446#section-1.2) a catalogue of past trouble: static RSA and static Diffie-Hellman key exchange (no forward secrecy), arbitrary server-chosen DH groups (Logjam), compression (CRIME), renegotiation, RC4 and CBC-mode suites (padding oracles), DSA, and MD5 or SHA-1 handshake signatures. Full handshakes are therefore forward secret.

A cipher suite now names only the AEAD and hash; key exchange (`supported_groups`) and signatures (`signature_algorithms`) are negotiated separately. There are five:

- `TLS_AES_128_GCM_SHA256`, the usual choice where AES hardware exists
- `TLS_AES_256_GCM_SHA384`
- `TLS_CHACHA20_POLY1305_SHA256`, fast without AES hardware
- `TLS_AES_128_CCM_SHA256` and `TLS_AES_128_CCM_8_SHA256`, mainly for constrained devices

### Resumption and 0-RTT

After a handshake the server can send `NewSessionTicket` messages. A ticket lasts [at most 7 days](https://www.rfc-editor.org/rfc/rfc8446#section-4.6.1) (604,800 seconds). Resumption in `psk_dhe_ke` mode uses the ticket for authentication and mixes in a fresh (EC)DHE exchange, so it keeps forward secrecy and is not replayable.

**0-RTT** goes further: the client sends request data with its first message, protected only by the old session's key. That has [two costs](https://www.rfc-editor.org/rfc/rfc8446#section-2.3):

1. **No forward secrecy** for the early data: whoever obtains the pre-shared key or the server's ticket encryption key can decrypt captured early data.
2. **Replay.** Someone who captures it can send it again. That is tolerable for reading a page and much less so for `POST /transfer`.

Defences, mostly from [RFC 8470](https://www.rfc-editor.org/rfc/rfc8470):

- Accept early data only for safe, idempotent requests, usually `GET`.
- Intermediaries that forward it add `Early-Data: 1`. CDNs set their own rules about which requests may arrive early, so check yours ([Cloudflare's](https://developers.cloudflare.com/speed/optimization/protocol/0-rtt-connection-resumption/)).
- Origins answer `425 Too Early` to anything risky, and the client retries after the handshake.
- Use server-side anti-replay measures ([RFC 8446 §8](https://www.rfc-editor.org/rfc/rfc8446#section-8)): single-use tickets, recording `ClientHello`s, or freshness checks on the ticket age. Remember that even a replayed `GET` can burn a rate limit or inflate a counter.

### HTTPS hardening

| Control | What it does | The catch |
| :--- | :--- | :--- |
| **HSTS and preload** ([RFC 6797](https://www.rfc-editor.org/rfc/rfc6797), [preload list](https://hstspreload.org/)) | Stops downgrade to HTTP, for example `max-age=63072000; includeSubDomains; preload` | Without preload the first visit is exposed; removal from the list is slow, so check every subdomain |
| **Certificate Transparency** ([RFC 6962](https://www.rfc-editor.org/rfc/rfc6962)) | Append-only public logs and signed certificate timestamps make mis-issued certificates visible; version 2 is [RFC 9162](https://www.rfc-editor.org/rfc/rfc9162) (Experimental) | Detects rather than prevents, and logging may lag by up to the maximum merge delay; watch the logs (crt.sh, Cert Spotter) |
| **CAA** ([RFC 8659](https://www.rfc-editor.org/rfc/rfc8659)) | Limits which authorities may issue | Affects future issuance only; revokes nothing |
| **OCSP** ([RFC 6960](https://www.rfc-editor.org/rfc/rfc6960)) | Checks revocation, optionally stapled into the handshake ([RFC 6066](https://www.rfc-editor.org/rfc/rfc6066)) | Browsers generally carry on if the check fails, which an attacker can arrange |
| **Encrypted ClientHello** ([RFC 9849](https://www.rfc-editor.org/rfc/rfc9849)) | Encrypts the real `ClientHello` with [HPKE](https://www.rfc-editor.org/rfc/rfc9180), using a key published in the `HTTPS` record | Needs encrypted DNS, and many sites behind the same front to hide among |

Let's Encrypt [shut down its OCSP responders](https://letsencrypt.org/2025/08/06/ocsp-service-has-reached-end-of-life) in August 2025; rely on short certificate lifetimes and automated renewal.

Public certificates are also getting shorter: the [CA/Browser Forum rules](https://github.com/cabforum/servercert/blob/main/docs/BR.md) cap them at 200 days since 15 March 2026, then 100 days from March 2027 and 47 from March 2029. Renewing by hand is a hobby with a deadline.

## HTTP/1.1, HTTP/2 and HTTP/3

### HTTP/1.1

HTTP/1.1 ([RFC 9112](https://www.rfc-editor.org/rfc/rfc9112)) handles one exchange at a time on each connection. Pipelining never worked out, because responses had to return in order and proxies broke it. So:

- Browsers open up to about **six connections per origin**, a convention rather than a rule, each with its own handshake and slow start.
- Domain sharding raised that limit at the price of more DNS, TCP and TLS setup; it works against HTTP/2.
- Text framing with `\r\n` delimiters and chunked encoding leaves room for parsers to disagree, which is the root of [request smuggling](https://www.rfc-editor.org/rfc/rfc9112#section-11.2).
- Headers such as cookies are resent in full on every request.

### HTTP/2 and HPACK

HTTP/2 ([RFC 9113](https://www.rfc-editor.org/rfc/rfc9113), which replaced RFC 7540 and 8740) sends binary frames over one connection, multiplexing many streams. Each frame has a 9-byte header: 24-bit length, 8-bit type, 8-bit flags, one reserved bit and a 31-bit stream ID.

- **Negotiation** is by ALPN (`h2`, [RFC 7301](https://www.rfc-editor.org/rfc/rfc7301)) during TLS, at no extra round trip. The cleartext `h2c` `Upgrade` path is obsolete; cleartext backends start with [prior knowledge](https://www.rfc-editor.org/rfc/rfc9113#section-3.3) and the 24-byte preface `PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`.
- **Streams** opened by the client have odd IDs, by the server even ones, up to 2^31 − 1; stream 0 carries connection control (`SETTINGS`, `PING`, `GOAWAY`).
- **Defaults:** `SETTINGS_INITIAL_WINDOW_SIZE` 65,535 bytes, `SETTINGS_MAX_FRAME_SIZE` 16,384 (can be raised to 16,777,215), `SETTINGS_HEADER_TABLE_SIZE` 4,096.
- **HPACK** ([RFC 7541](https://www.rfc-editor.org/rfc/rfc7541)) compresses headers with a 61-entry static table, a per-direction dynamic table (each entry costs name + value + 32 bytes) and static Huffman coding, avoiding the DEFLATE behaviour that CRIME exploited. Send secrets such as `Authorization` and `Cookie` as [never-indexed literals](https://www.rfc-editor.org/rfc/rfc7541#section-6.2.3).
- **Priorities:** the original dependency tree is deprecated in favour of the `Priority` header (urgency `u=0` to `7`, incremental `i`) and the `PRIORITY_UPDATE` frame ([RFC 9218](https://www.rfc-editor.org/rfc/rfc9218)).
- **Server Push** (`PUSH_PROMISE`) often sent what the browser already had, and raced the browser's own requests. [Chrome disabled it by default](https://developer.chrome.com/blog/removing-push) in version 106 (2022). Use `103 Early Hints` ([RFC 8297](https://www.rfc-editor.org/rfc/rfc8297)) with `rel=preload` instead.

Firefox followed in [version 132](https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/132) (October 2024).

**What HTTP/2 did not fix:** in the words of [RFC 9113](https://www.rfc-editor.org/rfc/rfc9113#section-1), "TCP head-of-line blocking is not addressed by this protocol." One lost segment stalls every stream behind it. On a lossy link, six HTTP/1.1 connections can beat one HTTP/2 connection.

### HTTP/3 and QUIC

HTTP/3 ([RFC 9114](https://www.rfc-editor.org/rfc/rfc9114)) keeps HTTP's meaning and swaps TCP for **QUIC** ([RFC 9000](https://www.rfc-editor.org/rfc/rfc9000)), a transport over UDP with TLS 1.3 built in.

| | HTTP/2 over TCP | HTTP/3 over QUIC |
| :--- | :--- | :--- |
| Where it runs | Kernel TCP | User space, shipped with the browser or server |
| New connection, round trips to response | 3 | 2 |
| Resumed, no early data | 3 | 2 |
| With 0-RTT | 2 | 1 |
| Packet loss | Stalls all streams | Stalls only the affected stream |
| Header compression | HPACK (61 static entries, indexed from 1) | QPACK ([RFC 9204](https://www.rfc-editor.org/rfc/rfc9204), 99 static entries, indexed from 0) |
| Client changes network | Connection dies | Connection can migrate |
| Visible to middleboxes | TCP headers | Very little |

### QUIC details that affect operations

- **Layering.** A UDP datagram carries one or more QUIC packets: long headers for Initial, 0-RTT, Handshake and Retry, a short header for 1-RTT. Protected packets carry frames such as `STREAM`, `ACK`, `CRYPTO`, `NEW_CONNECTION_ID`, `CONNECTION_CLOSE`, `PATH_CHALLENGE` (0x1a) and `PATH_RESPONSE` (0x1b).
- **Four encryption levels:** Initial, 0-RTT, Handshake and 1-RTT ([RFC 9001 §4](https://www.rfc-editor.org/rfc/rfc9001#section-4)).
- **Frames, not packets, are retransmitted.** Packet numbers only go up, so there is no ambiguity about whether an acknowledgement refers to the original or the retry. A packet is declared lost once a packet sent 3 or more later is acknowledged (`kPacketThreshold`) or a time threshold passes, with a probe timeout (PTO) as backstop ([RFC 9002](https://www.rfc-editor.org/rfc/rfc9002)).
- **Initial packets are not secret.** Their keys derive from public values ([RFC 9001 §5.2](https://www.rfc-editor.org/rfc/rfc9001#section-5.2)), so an observer can read the `ClientHello`, server name included, unless ECH is used.
- **Connection IDs** identify a connection instead of the address and port pair, so it can survive a move from Wi-Fi to mobile data or a NAT rebinding. The new path is validated by echoing 8 random bytes (`PATH_CHALLENGE`, `PATH_RESPONSE`). Load balancers must route by connection ID (the IETF's QUIC-LB work), or a migrated client lands on a server that has never heard of it. An endpoint should not migrate towards a peer that asked for a [zero-length connection ID](https://www.rfc-editor.org/rfc/rfc9000#section-9.5).
- **QPACK** exists because HPACK assumes in-order delivery. QPACK sends dynamic table updates on a separate encoder stream and acknowledgements on a decoder stream, so a stream waits only if it references an entry that has not arrived. `SETTINGS_QPACK_MAX_TABLE_CAPACITY` and `SETTINGS_QPACK_BLOCKED_STREAMS` tune it; zero blocked streams trades some compression for no blocking.
- **Congestion control** is pluggable. The RFC describes a NewReno-style algorithm; implementations often use CUBIC or BBR. [ECN](https://www.rfc-editor.org/rfc/rfc3168) is [validated per path](https://www.rfc-editor.org/rfc/rfc9000#section-13.4.2) and switched off where middleboxes mangle the marks.
- **Anti-ossification.** QUIC deliberately varies values ([RFC 9287](https://www.rfc-editor.org/rfc/rfc9287), and [QUIC version 2](https://www.rfc-editor.org/rfc/rfc9369)) so that middleboxes cannot come to depend on them.

### Two kinds of stream number

Easy to confuse when reading logs:

| QUIC stream ID, low two bits | Meaning | IDs |
| :--- | :--- | :--- |
| `00` | Client-initiated, bidirectional (HTTP requests) | 0, 4, 8, … |
| `01` | Server-initiated, bidirectional | 1, 5, 9, … |
| `10` | Client-initiated, unidirectional | 2, 6, 10, … |
| `11` | Server-initiated, unidirectional | 3, 7, 11, … |

Separately, HTTP/3 writes a **stream type** as the first value inside each unidirectional stream: `0x00` control, `0x01` push, `0x02` QPACK encoder, `0x03` QPACK decoder ([RFC 9114 §6.2](https://www.rfc-editor.org/rfc/rfc9114#section-6.2), [RFC 9204 §4.2](https://www.rfc-editor.org/rfc/rfc9204#section-4.2)). HTTP/3 asks servers to allow [at least 100 concurrent request streams](https://www.rfc-editor.org/rfc/rfc9114#section-6.1).

## Discovering HTTP/3 and falling back

A client cannot assume UDP/443 works, so it needs to learn that HTTP/3 exists and have somewhere to go when it does not.

1. **DNS `HTTPS` record**, discovered before any connection:

   ```dns
   example.com. 3600 IN HTTPS 1 . alpn="h3,h2" port=443 ipv4hint=192.0.2.1 ipv6hint=2001:db8::1
   ```

2. **`Alt-Svc` header** ([RFC 7838](https://www.rfc-editor.org/rfc/rfc7838)) on an HTTP/2 response, used for later requests:

   ```http
   Alt-Svc: h3=":443"; ma=86400
   ```

   `Alt-Svc: clear` withdraws it.
3. **Race and fallback.** Browsers race QUIC against TCP with TLS, and fall back when UDP is blocked or throttled, as it often is on corporate networks and VPNs, remembering for a while that HTTP/3 failed. Never switch off HTTP/2 on TCP/443.

| Server or platform | HTTP/3 support |
| :--- | :--- |
| Managed CDN (Cloudflare, Fastly, Akamai, CloudFront) | The easy first step: it handles UDP defence, routing and library patching |
| [nginx](https://nginx.org/en/docs/quic.html) | Since 1.25.0, with `--with-http_v3_module` and `listen 443 quic reuseport`; `quic_retry on` enables address validation |
| [Envoy](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/http/http3) | Downstream and upstream support |
| [Caddy](https://caddyserver.com/docs/caddyfile/options#protocols) | On by default (`protocols h1 h2 h3`) |
| [HAProxy](https://www.haproxy.com/blog/announcing-haproxy-2-6) | Introduced as experimental in 2.6, with `quic4@` bind addresses ([configuration manual](https://docs.haproxy.org/2.8/configuration.html)) |
| [Apache HTTP Server](https://httpd.apache.org/docs/2.4/mod/) | No HTTP/3 module in 2.4; terminate it in front |

HTTP/3 helps most on lossy mobile networks, long-distance links and short visits. On a clean data-centre link, or one long download, expect little difference.

## Failure modes

| Failure | What happens | Mitigation |
| :--- | :--- | :--- |
| **TTL not lowered before a cutover** | Traffic splits between old and new origins for up to the old TTL, plus browser caching | Lower in steps (86400, 3600, 300 s), wait at least the old TTL, verify across resolvers, then raise it again |
| **Long negative TTL** | One early lookup caches `NXDOMAIN` for hours | Keep `SOA.MINIMUM` modest |
| **0-RTT replay** | An on-path attacker re-sends captured early data and a write runs again | Safe methods only, `425 Too Early`, idempotency keys |
| **HTTP/2 Rapid Reset** ([CVE-2023-44487](https://nvd.nist.gov/vuln/detail/CVE-2023-44487)) | Streams are opened and at once cancelled with `RST_STREAM`, dodging `SETTINGS_MAX_CONCURRENT_STREAMS` while the server still does work; [Cloudflare](https://blog.cloudflare.com/technical-breakdown-http2-rapid-reset-ddos-attack/) saw 201 million requests a second and [Google](https://cloud.google.com/blog/products/identity-security/how-it-works-the-novel-http2-rapid-reset-ddos-attack) 398 million | Patch, limit resets per connection, send `GOAWAY` |
| **Blocked UDP/443 or mangled ECN** | HTTP/3 fails or degrades on some networks | Keep TCP available; validate ECN per path |
| **QUIC migration behind a naive load balancer** | A client changes address and hits a server without its state | Route by connection ID before offering HTTP/3 on a multi-node fleet |
| **Expired DNSSEC signatures** | Validating resolvers return `SERVFAIL` | Automate signing and monitor expiry |
| **Expired certificate or missing intermediate** | Handshakes fail (a missing intermediate only for clients that cannot fetch it), with no bypass on HSTS sites | Automate renewal, send the full chain, alert on expiry |
| **Missing glue or lame delegation** | Lookups fail or time out | `dig +trace` after every registrar change |

Resolvers can be the weak link too. On 4 October 2023, [Cloudflare's 1.1.1.1 returned `SERVFAIL` for valid names](https://blog.cloudflare.com/1-1-1-1-lookup-failures-on-october-4th-2023/) after its software failed to parse a new record type, `ZONEMD`, in the root zone and carried on with an old copy. When that copy's DNSSEC signatures expired, `SERVFAIL` peaked at 15% of queries.

## Rolling it out

### Which stack

| Option | Round trips before request | Loss affects | Effort | Verdict for Northloom |
| :--- | :--- | :--- | :--- | :--- |
| HTTP/1.1 with TLS 1.2 | 3 per connection | One connection | Lowest | No: slow setup, weak header handling |
| HTTP/2 with TLS 1.3 | 2 | All streams | Low, a CDN or proxy setting | The baseline, and the fallback for everything above it |
| HTTP/3 through a CDN, with HTTP/2 fallback | 1 | One stream | Medium: UDP/443, discovery, 0-RTT policy, monitoring | The target |
| Self-hosted QUIC at the origin | 1 | One stream | High: QUIC stack, connection-ID load balancing, UDP DDoS defence | Later, only with a measured reason |

Staying on HTTP/2 is reasonable if most traffic crosses clean private links, or your users sit behind networks that block UDP.

### Phases

| Phase | Do | Deliberately later | Move on when |
| :--- | :--- | :--- | :--- |
| **0. Hygiene** | TTL discipline, complete certificate chain with automated renewal, HSTS without preload, CAA, TCP/53 open | HTTP/3, 0-RTT, ECH, preload | No certificate or DNS alerts for 30 days; `dig +trace` clean |
| **1. TLS 1.3 and HTTP/2** | Enable both on TCP/443, ticket lifetime within 7 days, no Server Push; Early Hints if useful | 0-RTT, QUIC | Most connections negotiate TLS 1.3 |
| **2. HTTP/3 through the CDN** | `Alt-Svc`, `HTTPS` records, keep TCP, measure fallback | Origin-side QUIC, 0-RTT, ECH | HTTP/3 latency and fallback rate are stable |
| **3. Selective 0-RTT and hardening** | 0-RTT for safe requests with `Early-Data` and `425` handling; HSTS preload once every subdomain is HTTPS; consider ECH | Self-hosted QUIC | No replay side effects; few `425`s |

### Rollback

- **HTTP/3:** disable it at the edge, send `Alt-Svc: clear`, and remove `h3` from the `HTTPS` record. Leave HTTP/2 alone.
- **0-RTT:** switch it off at the edge (for nginx, `ssl_early_data off`), with no DNS wait; clients fall back to a normal resumed handshake.
- **DNS cutover:** restore the old target, which is quick only if the TTL was lowered first.

## Metrics and alerts

Illustrative starting points; replace them with thresholds from your own baseline.

| Signal | Suggested alert | First check |
| :--- | :--- | :--- |
| Authoritative `SERVFAIL` and `NXDOMAIN` rates | `SERVFAIL` over 0.1% for 5 minutes | `dig +cd`, `dig +trace` (DNSSEC expiry, lame delegation, cached typo) |
| Certificate lifetime remaining | under a third of the total (under 14 days for 90-day certificates at the latest) | Renewal logs, CAA |
| TLS handshake errors | 0.5 points above baseline for 10 minutes | Client type and network; cipher mismatch, chain, ECH breakage |
| TCP retransmission rate | sustained above 1 to 2% | Affected networks, HTTP/3 share there |
| HTTP/3 fallback rate | 5 points above baseline | UDP/443 reachability by network; `Alt-Svc`; edge UDP saturation |
| Early data and `425` responses | any unsafe method reaching the origin as early data | Method allowlist, ticket rotation, clock skew; disable 0-RTT if violated |
| `RST_STREAM` per HTTP/2 connection | 10 times the usual 99th percentile | Reset limits and rate limiting |

## Takeaways

- Count round trips before buying milliseconds. Connection reuse beats most clever tricks.
- DNS changes are cache expiry problems; plan them a TTL ahead.
- Turn on TLS 1.3 and HTTP/2 first, HTTP/3 with fallback second, 0-RTT last and carefully.

## References

- **DNS:** [RFC 1034](https://www.rfc-editor.org/rfc/rfc1034), [RFC 1035](https://www.rfc-editor.org/rfc/rfc1035), [RFC 2181](https://www.rfc-editor.org/rfc/rfc2181), [RFC 2308](https://www.rfc-editor.org/rfc/rfc2308), [RFC 6762](https://www.rfc-editor.org/rfc/rfc6762), [RFC 7871](https://www.rfc-editor.org/rfc/rfc7871), [RFC 8020](https://www.rfc-editor.org/rfc/rfc8020), [RFC 9230](https://www.rfc-editor.org/rfc/rfc9230), [RFC 6891](https://www.rfc-editor.org/rfc/rfc6891), [RFC 7766](https://www.rfc-editor.org/rfc/rfc7766), [RFC 7858](https://www.rfc-editor.org/rfc/rfc7858), [RFC 8305](https://www.rfc-editor.org/rfc/rfc8305), [RFC 8484](https://www.rfc-editor.org/rfc/rfc8484), [RFC 8767](https://www.rfc-editor.org/rfc/rfc8767), [RFC 9156](https://www.rfc-editor.org/rfc/rfc9156), [RFC 9250](https://www.rfc-editor.org/rfc/rfc9250)
- **TLS and certificates:** [RFC 8446](https://www.rfc-editor.org/rfc/rfc8446), [RFC 8470](https://www.rfc-editor.org/rfc/rfc8470), [RFC 6797](https://www.rfc-editor.org/rfc/rfc6797), [RFC 7301](https://www.rfc-editor.org/rfc/rfc7301), [RFC 8659](https://www.rfc-editor.org/rfc/rfc8659), [RFC 9180](https://www.rfc-editor.org/rfc/rfc9180)
- **HTTP and QUIC:** [RFC 9000](https://www.rfc-editor.org/rfc/rfc9000), [RFC 9001](https://www.rfc-editor.org/rfc/rfc9001), [RFC 9002](https://www.rfc-editor.org/rfc/rfc9002), [RFC 9110](https://www.rfc-editor.org/rfc/rfc9110), [RFC 9112](https://www.rfc-editor.org/rfc/rfc9112), [RFC 9113](https://www.rfc-editor.org/rfc/rfc9113), [RFC 9114](https://www.rfc-editor.org/rfc/rfc9114), [RFC 9204](https://www.rfc-editor.org/rfc/rfc9204), [RFC 9218](https://www.rfc-editor.org/rfc/rfc9218), [RFC 6928](https://www.rfc-editor.org/rfc/rfc6928), [RFC 7541](https://www.rfc-editor.org/rfc/rfc7541), [RFC 7838](https://www.rfc-editor.org/rfc/rfc7838), [RFC 8297](https://www.rfc-editor.org/rfc/rfc8297)
- **Further reading:** Ilya Grigorik, [*High Performance Browser Networking*](https://hpbn.co/); Cricket Liu and Paul Albitz, *DNS and BIND* (O'Reilly)
- **Related notes:** [DNS records and TTLs](dns-records-ttl-and-caching.md), [DNS security](dns-security-doh-dot-dnssec.md), [DNS troubleshooting](dns-troubleshooting-playbook.md), [TCP and UDP](tcp-and-udp-protocols.md)
