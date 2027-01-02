---
title: Network Model (OSI and TCP/IP)
description: "The OSI, TCP/IP and five-layer models side by side, how data is encapsulated on the way down the stack, what happens on a real request, and where the layers leak."
date: 2022-04-12
lastVerified: 2027-01-02
tags: ["web-foundations", networking]
---
# Network Model (OSI and TCP/IP)

Networking is split into layers so that each one can ignore how the others work. A browser does not care whether the bytes cross copper or radio, and a network card does not care that they are HTML. The models below name those layers. They are a shared vocabulary ("that is a layer 4 load balancer") and a debugging order, not a law that real protocols obey.

## Three models, one stack

| OSI (7 layers) | Five-layer teaching model | Original TCP/IP (4 layers) |
| :------------- | :------------------------ | :------------------------- |
| 7. Application | Application | Application |
| 6. Presentation | Application | Application |
| 5. Session | Application | Application |
| 4. Transport | Transport | Transport |
| 3. Network | Network | Internet |
| 2. Data link | Data link | Link |
| 1. Physical | Physical | Link |

The [OSI reference model](https://www.itu.int/rec/T-REC-X.200) is the seven-layer one from the standards bodies. The TCP/IP model in [RFC 1122](https://www.rfc-editor.org/rfc/rfc1122) describes what the internet actually runs and folds the top three OSI layers into "application". The five-layer version is the usual compromise: TCP/IP, with "internet" renamed to "network" and the link layer split into data link and physical. Layer numbers in everyday talk ("L4", "L7") are OSI numbers.

## What each layer does

| Layer | Job | Unit | Addresses by | Protocols | Devices |
| :---- | :-- | :--- | :----------- | :-------- | :------ |
| Application | The meaning of the data | Message or data | Names, URLs | HTTP, SMTP, DNS | Proxies, API gateways |
| Transport | Delivery between processes | Segment (TCP) or datagram (UDP) | Port numbers | TCP, UDP | L4 load balancers |
| Network | Delivery between hosts across networks | Packet | IP addresses | IP, ICMP | Routers |
| Data link | Delivery across one link | Frame | MAC addresses | Ethernet, Wi-Fi (802.11) | Switches, bridges |
| Physical | Bits on a medium | Bit or symbol | None | Ethernet PHYs, radio | Cables, transceivers, hubs |

A network interface card straddles the bottom two: it handles both the signalling and the MAC layer.

## Encapsulation

On the way down, each layer wraps what it received with its own header. On the way up, each layer strips its header and hands the rest on.

```mermaid
flowchart TB
    A["Application: data"] --> T["Transport: TCP header + data"]
    T --> N["Network: IP header + TCP header + data"]
    N --> L["Data link: Ethernet header + IP packet + frame check sequence"]
    L --> P["Physical: bits on the wire"]
```

| Header added by | Key contents | Typical size |
| :-------------- | :----------- | :----------- |
| TCP | Source and destination ports, sequence numbers | 20 bytes without options |
| IPv4 | Source and destination IP addresses, TTL, protocol | 20 bytes without options |
| Ethernet | Source MAC, next-hop MAC, payload type | 14 bytes, plus a 4-byte trailer |

**Why does the data link layer add a trailer as well as a header?** The header says where the frame is going. The trailer is a checksum (a CRC-32 *frame check sequence*) over the frame. It sits at the end so that hardware can compute it while the bytes stream out and append the result, without buffering the whole frame first. A receiver that gets a mismatch throws the frame away; recovering it is a job for a higher layer.

With a 1,500-byte Ethernet payload limit, 20 bytes of IPv4 and 20 bytes of TCP leave 1,460 bytes for application data per segment. That figure is the usual TCP **maximum segment size**.

## A request, end to end

Loading `https://example.com` touches every layer:

```mermaid
sequenceDiagram
    participant H as Your machine
    participant G as Default gateway
    participant D as DNS resolver
    participant S as Web server
    H->>G: ARP: who has the gateway IP?
    G-->>H: gateway MAC address
    H->>D: DNS query for example.com
    D-->>H: IP address
    H->>S: TCP handshake
    H->>S: TLS handshake
    H->>S: HTTP request
    S-->>H: HTTP response
```

The DNS and web server traffic passes through the gateway; the diagram leaves that hop out after the first step.

One detail explains a lot of routing behaviour: **MAC addresses change at every hop, IP addresses do not**. Each router strips the frame, looks at the destination IP, and builds a new frame addressed to the next hop. (Network address translation is the exception that rewrites IP addresses and ports.)

### Address Resolution Protocol

IP knows *which host*; Ethernet needs *which MAC address on this link*. [ARP (RFC 826)](https://www.rfc-editor.org/rfc/rfc826) bridges the two by broadcasting "who has this IP address?" and caching the answer. Entries are either learned dynamically or configured statically.

```bash
arp -a       # show the ARP cache
ip neigh     # the Linux equivalent, covering IPv6 neighbours too
```

For destinations outside your subnet, you ARP for the gateway, not for the far-away host. IPv6 replaces ARP with Neighbor Discovery.

### DNS resolution

Turning a name into IP addresses happens at the application layer, although everything else depends on it. The full path is covered in [the network path: DNS, TLS, HTTP](network-path-dns-tls-http.md).

## Where the layers leak

- **TLS** sits between transport and application. It is often filed under OSI 5 or 6, and fits neither neatly.
- **QUIC** is a transport built on top of UDP, runs in user space, and carries TLS 1.3 inside it ([RFC 9000](https://www.rfc-editor.org/rfc/rfc9000)). One protocol now covers what used to be two or three layers.
- **ARP** translates between layers 3 and 2 and belongs cleanly to neither.
- **NAT** is a layer 3 function that rewrites layer 4 port numbers.
- **"Layer 4" and "layer 7" load balancers** differ in what they read: the first picks a backend from addresses and ports, the second parses the request and can route on path or header.

## Debugging by layer

Working from the bottom up avoids chasing an HTTP bug that is really an unplugged cable.

| Question | Layer | Tool |
| :------- | :---- | :--- |
| Is the interface up and connected? | Physical, data link | `ip link`, link lights |
| Do I see the gateway's MAC? | Data link | `arp -a`, `ip neigh` |
| Do I have an address and a route? | Network | `ip addr`, `ip route`, `ping` |
| Does the name resolve? | Application (DNS) | `dig` |
| Is the port open? | Transport | `nc -vz host 443`, `ss -tan` |
| Does TLS negotiate and HTTP answer? | Above transport | `curl -v` |

## References

- [ITU-T X.200: the OSI basic reference model](https://www.itu.int/rec/T-REC-X.200)
- [RFC 1122: Requirements for Internet Hosts, Communication Layers](https://www.rfc-editor.org/rfc/rfc1122)
- [RFC 826: An Ethernet Address Resolution Protocol](https://www.rfc-editor.org/rfc/rfc826)
- [Internet Protocol (IP)](internet-protocol.md) and [TCP and UDP](tcp-and-udp-protocols.md)
