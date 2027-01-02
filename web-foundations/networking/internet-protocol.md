---
title: Internet Protocol (IP)
description: "How IP moves datagrams between hosts: addressing and CIDR, forwarding, the IPv4 header, fragmentation and path MTU, ICMP, NAT, and what IPv6 changes."
date: 2023-08-28
lastVerified: 2027-01-02
tags: ["web-foundations", networking]
---
# Internet Protocol (IP)

IP does one job: take a datagram and move it, hop by hop, from a source address to a destination address. It promises nothing else. Packets can be lost, duplicated, reordered or delayed, and IP will not tell you. Reliability, ordering and ports all belong to the layer above (see [TCP and UDP](tcp-and-udp-protocols.md)), and that division of labour is the reason the same protocol runs over fibre, Wi-Fi and mobile radio. For where IP sits in the stack, see the [network model](network-model.md).

## Addresses and prefixes

An IPv4 address is 32 bits, written as four decimal octets. It has two parts: a **network prefix** shared by everything on the same network, and a **host part** that identifies one interface within it.

### CIDR notation

`a.b.c.d/x` means the first `x` bits are the prefix and the remaining `32 − x` bits number the hosts ([CIDR, RFC 4632](https://www.rfc-editor.org/rfc/rfc4632)). Take `192.168.254.0/24`:

- The first 24 bits (3 bytes) name the network; the last 8 bits are for hosts.
- The **subnet mask** is `255.255.255.0`.
- There are 2⁸ = 256 addresses. Two are reserved: `.0` names the network and `.255` is the broadcast address, which leaves 254 usable hosts.

| Prefix | Addresses | Typical use |
| :----- | --------: | :---------- |
| `/32` | 1 | A single host, for example in a firewall rule |
| `/31` | 2 | Point-to-point links, both addresses usable ([RFC 3021](https://www.rfc-editor.org/rfc/rfc3021)) |
| `/30` | 4 | Older point-to-point links (2 usable) |
| `/24` | 256 | A common LAN or cloud subnet |
| `/16` | 65,536 | A common private network or VPC |
| `/8` | 16,777,216 | The largest private block |

Cloud providers usually reserve a few more addresses per subnet than the two above, so check before sizing small ones.

### Special-purpose ranges

| Range | Meaning |
| :---- | :------ |
| `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` | Private networks ([RFC 1918](https://www.rfc-editor.org/rfc/rfc1918)), not routed on the public internet |
| `100.64.0.0/10` | Shared space for carrier-grade NAT ([RFC 6598](https://www.rfc-editor.org/rfc/rfc6598)) |
| `127.0.0.0/8` | Loopback |
| `169.254.0.0/16` | Link-local, self-assigned when nothing else hands out an address ([RFC 3927](https://www.rfc-editor.org/rfc/rfc3927)) |
| `224.0.0.0/4` | Multicast |

If a machine shows a `169.254.x.x` address, DHCP almost certainly failed.

## Forwarding

Every host makes the same decision for each packet: is the destination inside my subnet?

```mermaid
flowchart TD
    A[Packet for destination IP] --> B{Destination inside<br/>my subnet?}
    B -- yes --> C[ARP for the destination MAC]
    B -- no --> D[ARP for the gateway MAC]
    C --> E[Send frame directly]
    D --> F[Send frame to the gateway,<br/>IP destination unchanged]
```

Hosts on the same subnet talk directly. Everything else goes to the **default gateway**, a router with an interface, and an address, on each network it connects.

Routers repeat the decision with a bigger table. When several routes match, the **longest prefix wins**: a route for `10.1.2.0/24` beats one for `10.0.0.0/8`, and `0.0.0.0/0`, the default route, matches only when nothing more specific does. Between networks run by different organisations, those routes are exchanged with BGP.

## The IPv4 header

The header is 20 bytes, or up to 60 with options ([RFC 791](https://www.rfc-editor.org/rfc/rfc791)).

| Field | Bits | Purpose |
| :---- | ---: | :------ |
| Version | 4 | `4` for IPv4 |
| IHL | 4 | Header length in 32-bit words; above 5 means options are present |
| DSCP | 6 | Traffic class for quality of service ([RFC 2474](https://www.rfc-editor.org/rfc/rfc2474)) |
| ECN | 2 | Congestion signalling |
| Total length | 16 | Header plus data, so at most 65,535 bytes |
| Identification | 16 | Groups the fragments of one datagram |
| Flags | 3 | Includes Don't Fragment and More Fragments |
| Fragment offset | 13 | Position of this fragment, in units of 8 bytes |
| Time to live | 8 | Hop limit |
| Protocol | 8 | What the payload is: 1 ICMP, 6 TCP, 17 UDP |
| Header checksum | 16 | Covers the header only, recomputed at every hop |
| Source address | 32 | Sender |
| Destination address | 32 | Receiver |
| Options | 0–320 | Rare; many networks drop packets that carry them |

### Time to live

The sender sets a counter, each router decrements it, and a router that takes it to zero drops the packet and reports back with an ICMP *Time Exceeded* message. This stops routing loops from circulating packets forever.

`traceroute` turns the safety net into a tool: send a probe with TTL 1, then 2, then 3, and each router along the path identifies itself as it discards one. Silent hops usually mean a router that does not send, or rate-limits, those replies, not a broken path.

### Explicit Congestion Notification

Without ECN, a router signals congestion by dropping packets. With [ECN (RFC 3168)](https://www.rfc-editor.org/rfc/rfc3168), a router whose queue is building can mark the packet *Congestion Experienced* instead:

1. The sender marks packets as ECN-capable.
2. A congested router rewrites the mark to *Congestion Experienced*.
3. The receiver sees the mark and echoes it back in the transport layer (the `ECE` flag in TCP).
4. The sender slows down as it would after a loss, and confirms with `CWR`.

Both ends and the routers in between have to take part, and nothing is retransmitted.

## MTU, fragmentation and path MTU discovery

The **maximum transmission unit** (MTU) is the largest IP packet a link can carry, commonly 1,500 bytes on Ethernet. A datagram can be far larger than that, up to 65,535 bytes, but then it has to be split.

In IPv4, a router may fragment an oversized packet unless the Don't Fragment flag is set, and only the destination reassembles. Fragmentation is best avoided: losing one fragment loses the whole datagram, and later fragments carry no port numbers, which confuses firewalls and load balancers.

So most stacks set Don't Fragment and use **path MTU discovery** ([RFC 1191](https://www.rfc-editor.org/rfc/rfc1191)):

```mermaid
sequenceDiagram
    participant H as Host
    participant R as Router with a smaller next link
    participant S as Server
    H->>R: 1500-byte packet, Don't Fragment set
    R-->>H: ICMP Fragmentation Needed, next-hop MTU 1400
    H->>R: 1400-byte packet
    R->>S: Forwarded
```

When a firewall drops that ICMP message, you get a **path MTU black hole**: the TCP handshake and small requests work, then the first full-size packet vanishes and the connection hangs. Tunnels and VPNs are the usual culprits because they add headers. The fixes are to stop filtering *Fragmentation Needed*, to clamp the TCP maximum segment size at the tunnel, or to let the transport probe sizes itself ([RFC 4821](https://www.rfc-editor.org/rfc/rfc4821), [RFC 8899](https://www.rfc-editor.org/rfc/rfc8899)).

## ICMP

The Internet Control Message Protocol ([RFC 792](https://www.rfc-editor.org/rfc/rfc792)) is how the network reports problems. It is carried directly inside IP, has no ports, and needs no listening application.

| Message | IPv4 type | Seen when |
| :------ | --------: | :-------- |
| Echo request / reply | 8 / 0 | `ping` |
| Destination unreachable | 3 | No route, host unreachable, port unreachable, fragmentation needed |
| Time exceeded | 11 | TTL ran out, used by `traceroute` |

Blocking all ICMP "for security" mostly breaks diagnostics and path MTU discovery. Rate-limit it instead.

## NAT

Private addresses cannot appear on the public internet, so a **network address translator** rewrites them on the way out. The common form also rewrites ports ([RFC 3022](https://www.rfc-editor.org/rfc/rfc3022)), letting many hosts share one public address:

| Inside | Outside | Destination |
| :----- | :------ | :---------- |
| `192.168.1.10:51000` | `203.0.113.7:40001` | `198.51.100.20:443` |
| `192.168.1.11:51000` | `203.0.113.7:40002` | `198.51.100.20:443` |

The translator holds this table in memory, which has two consequences. Unsolicited inbound connections have no entry and are dropped, so peer-to-peer protocols need tricks such as STUN and relays. And idle entries expire, so long-lived connections need keepalives.

## IPv6

IPv4's free address pool ran out at IANA in 2011. IPv6 ([RFC 8200](https://www.rfc-editor.org/rfc/rfc8200)) uses 128-bit addresses and cleans up the header while it is there.

| | IPv4 | IPv6 |
| :-- | :--- | :--- |
| Address size | 32 bits | 128 bits |
| Header | 20–60 bytes | Fixed 40 bytes, plus optional extension headers |
| Header checksum | Yes | No; upper layers checksum |
| Fragmentation | Sender and routers | Sender only |
| Minimum link MTU | 68 bytes | 1,280 bytes |
| Neighbour lookup | ARP | Neighbor Discovery over ICMPv6 ([RFC 4861](https://www.rfc-editor.org/rfc/rfc4861)) |
| Autoconfiguration | DHCP | SLAAC ([RFC 4862](https://www.rfc-editor.org/rfc/rfc4862)) or DHCPv6 |
| Broadcast | Yes | No; multicast instead |

Addresses are written as eight groups of hex digits. Leading zeros are dropped and one run of all-zero groups collapses to `::` ([RFC 5952](https://www.rfc-editor.org/rfc/rfc5952)), so `2001:0db8:0000:0000:0000:0000:0000:0001` becomes `2001:db8::1`. The ranges worth recognising are `::1` (loopback), `fe80::/10` (link-local, present on every interface) and `fc00::/7` (unique local, the rough equivalent of private space).

Because IPv6 depends on ICMPv6 for neighbour discovery and path MTU, filtering ICMPv6 carelessly breaks the network outright.

## Looking at it yourself

```bash
ip addr                      # interfaces and prefixes (Linux)
ip route get 1.1.1.1         # which route and gateway a packet would take
ping -M do -s 1472 1.1.1.1   # Linux: 1472 + 8 ICMP + 20 IP = 1500, no fragmentation
ping -D -s 1472 1.1.1.1      # the same on macOS
traceroute 1.1.1.1
```

Lower the `-s` value until the ping succeeds and you have found the path MTU.

## References

- [RFC 791: Internet Protocol](https://www.rfc-editor.org/rfc/rfc791)
- [RFC 792: Internet Control Message Protocol](https://www.rfc-editor.org/rfc/rfc792)
- [RFC 1122: Requirements for Internet Hosts, Communication Layers](https://www.rfc-editor.org/rfc/rfc1122)
- [RFC 4632: Classless Inter-domain Routing](https://www.rfc-editor.org/rfc/rfc4632)
- [RFC 8200: Internet Protocol, Version 6](https://www.rfc-editor.org/rfc/rfc8200)
- [IANA protocol numbers](https://www.iana.org/assignments/protocol-numbers/protocol-numbers.xhtml)
