---
title: Tech Glossary
description: "Short working definitions of protocol terms: the OSI model, ALPN and the Redis serialization protocol (RESP)."
date: 2023-08-28
lastVerified: 2027-01-02
tags: ["research-and-reference", misc]
---
# Tech Glossary

Terms worth more than their acronym expansion, grouped by area.

## Networking

### OSI: Open Systems Interconnection model

A seven-layer reference model for describing network communication, standardised as [ITU-T X.200](https://www.itu.int/rec/T-REC-X.200) (also ISO/IEC 7498-1). Real stacks follow the TCP/IP model and do not map onto it cleanly, but the layer numbers survive in everyday speech: an "L4 load balancer" routes on TCP or UDP, an "L7" one understands HTTP.

| Layer | Name | Concern | Familiar examples |
| :--- | :--- | :--- | :--- |
| 7 | Application | What the programs say to each other | HTTP, DNS |
| 6 | Presentation | Data representation, encoding | Character sets, serialisation |
| 5 | Session | Managing a dialogue | Rarely a separate layer in practice |
| 4 | Transport | Process-to-process delivery | TCP, UDP |
| 3 | Network | Addressing and routing between networks | IP, ICMP |
| 2 | Data link | Framing on one link | Ethernet, Wi-Fi MAC |
| 1 | Physical | Bits on a medium | Cables, radio, optics |

TLS is the classic misfit: it runs above TCP and below HTTP, and people put it in layer 4, 5 or 6 depending on the argument they are having.

### ALPN: Application-Layer Protocol Negotiation

A TLS extension ([RFC 7301](https://www.rfc-editor.org/rfc/rfc7301.html)) that lets client and server agree on the application protocol during the handshake, with no extra round trip. It is how one port 443 can serve both HTTP/1.1 and HTTP/2.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: ClientHello with ALPN list (h2, http/1.1)
    Note over S: Picks one protocol it supports
    S->>C: Handshake reply naming the choice (h2)
    C->>S: Application data in HTTP/2
```

- The client offers a list of protocol IDs, such as `h2` or `http/1.1`. The server picks one.
- In TLS 1.2 the answer travels in the `ServerHello`. TLS 1.3 moved it to the encrypted `EncryptedExtensions` message.
- If nothing matches, the server should abort with a `no_application_protocol` alert.
- HTTP/3 uses the ID `h3`, negotiated inside the TLS handshake that QUIC carries.

## Protocols and tools

### RESP: Redis serialization protocol

The [wire protocol](https://redis.io/docs/latest/develop/reference/protocol-spec/) between Redis clients and servers. It is text-framed, length-prefixed and binary-safe: easy to read in a packet capture and cheap to parse. The first byte of each value gives its type, and `\r\n` ends each part.

| First byte | Type | Example |
| :--- | :--- | :--- |
| `+` | Simple string | `+OK\r\n` |
| `-` | Error | `-ERR unknown command\r\n` |
| `:` | Integer | `:42\r\n` |
| `$` | Bulk string (length, then bytes) | `$5\r\nhello\r\n` |
| `*` | Array (element count, then elements) | `*2\r\n$3\r\nGET\r\n$3\r\nfoo\r\n` |

A client sends every command as an array of bulk strings, so `GET foo` is the last row above.

There are two versions in use. RESP2 is the default. RESP3 adds richer types such as maps, sets, booleans, doubles, an explicit null and server push messages; a client opts in with the `HELLO 3` command.
