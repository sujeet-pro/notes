---
title: TCP and UDP Protocols
description: "How TCP and UDP differ, how TCP connects, recovers from loss and controls its sending rate, where QUIC fits, and which well-known protocols use which ports."
date: 2022-05-06
lastVerified: 2027-01-02
tags: ["web-foundations", networking]
---
# TCP and UDP Protocols

[IP](internet-protocol.md) delivers packets between hosts, with no promises. The transport layer adds **ports**, so the right process gets the data, and then chooses how much else to add. UDP adds almost nothing. TCP adds reliable, ordered delivery and a sending rate that adapts to the network.

| | UDP | TCP |
| :-- | :--- | :-- |
| Connection | None | Handshake before data |
| Delivery | Best effort | Retransmits until acknowledged |
| Ordering | None | Bytes arrive in order |
| Unit | Datagrams, boundaries preserved | A byte stream, no message boundaries |
| Flow and congestion control | None | Built in |
| Header | 8 bytes | 20 to 60 bytes |
| Multicast and broadcast | Yes | No |

## Ports and demultiplexing

One host runs many applications. The sender **multiplexes** them onto one network interface, and the receiver **demultiplexes** arriving data back to sockets using port numbers. A TCP connection is identified by the four-tuple of source address, source port, destination address and destination port, which is how one server port holds thousands of connections.

Clients use a temporary (*ephemeral*) source port. The [IANA registry](https://www.iana.org/assignments/service-names-port-numbers/service-names-port-numbers.xhtml) records the well-known destination ports.

## UDP

[UDP (RFC 768)](https://www.rfc-editor.org/rfc/rfc768) has four 16-bit header fields: source port, destination port, length and checksum. It is stateless: no prior communication, no memory of what was sent.

That is the right trade when:

- The exchange is one small question and answer (DNS, NTP), where a handshake would cost more than the request.
- Late data is worthless, as in voice, video calls and games. Resending a 300 ms old audio frame helps nobody.
- The sender needs broadcast or multicast, as DHCP does before it has an address.
- You want to build your own transport in user space, which is what QUIC and many VPNs do.

What you give up you may have to rebuild: retries, ordering, pacing and protection against spoofed source addresses. A UDP service that answers a small request with a large response is also a ready-made amplifier for denial-of-service attacks.

## TCP

TCP is specified in [RFC 9293](https://www.rfc-editor.org/rfc/rfc9293), which in August 2022 consolidated the 1981 original (RFC 793) and decades of corrections.

### Connection setup and teardown

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>S: SYN, seq=x
    S-->>C: SYN-ACK, seq=y, ack=x+1
    C->>S: ACK, ack=y+1
    C->>S: data
    S-->>C: ACK and data
    C->>S: FIN
    S-->>C: ACK
    S-->>C: FIN
    C->>S: ACK
    Note over C: TIME-WAIT
```

The handshake costs one round trip before any data flows, and exchanges the starting sequence numbers and options such as the maximum segment size, window scaling and selective acknowledgement. A TLS handshake comes on top of it.

The side that closes first waits in **TIME-WAIT**, so that stray segments from the old connection cannot be mistaken for a new one with the same four-tuple. On busy clients and proxies this can exhaust ephemeral ports; connection reuse is the usual cure.

### Reliability

- Every byte has a sequence number. The receiver acknowledges the next byte it expects.
- **Selective acknowledgement** ([RFC 2018](https://www.rfc-editor.org/rfc/rfc2018)) lets it also report later blocks that did arrive, so only the gaps are resent.
- A **retransmission timeout** derived from measured round-trip time ([RFC 6298](https://www.rfc-editor.org/rfc/rfc6298)) catches losses, and backs off exponentially when it fires repeatedly.
- **Fast retransmit** does not wait for the timer: three duplicate acknowledgements are taken as a sign of loss.

### Flow control and congestion control

These solve different problems and are often confused.

| | Protects | Mechanism |
| :-- | :------- | :-------- |
| Flow control | The receiver | The advertised **receive window**, extended by window scaling ([RFC 7323](https://www.rfc-editor.org/rfc/rfc7323)) |
| Congestion control | The network | The sender's own **congestion window**, never transmitted |

The sender may have at most the smaller of the two windows in flight, so throughput is roughly window size divided by round-trip time.

Congestion control starts with **slow start**: a small initial window (10 segments under [RFC 6928](https://www.rfc-editor.org/rfc/rfc6928)) that roughly doubles each round trip until loss or a threshold, then grows cautiously in **congestion avoidance** ([RFC 5681](https://www.rfc-editor.org/rfc/rfc5681)). The growth rule depends on the algorithm. Linux defaults to **CUBIC** ([RFC 9438](https://www.rfc-editor.org/rfc/rfc9438)), which is designed for fast, long paths. **BBR**, from Google, estimates bandwidth and round-trip time instead of treating every loss as congestion.

Slow start is why a fresh connection is slower than a warm one, and why the first round trips of a web page carry so little.

### Things that bite in production

- **Head-of-line blocking.** One lost segment holds back all data behind it, even if it belongs to an unrelated request multiplexed on the same connection.
- **Nagle and delayed ACK.** Nagle's algorithm holds small writes while data is unacknowledged; the receiver may delay its acknowledgement. Together they add mysterious pauses to chatty protocols. `TCP_NODELAY` turns Nagle off.
- **Silent idle drops.** NATs and firewalls forget idle connections. Use keepalives or application heartbeats.
- **No message boundaries.** One `write` is not one `read`. Frame your messages.

## QUIC

[QUIC (RFC 9000)](https://www.rfc-editor.org/rfc/rfc9000) is a newer transport that runs over UDP and does TCP's jobs itself, with TLS 1.3 built into the handshake. It carries independent streams, so a loss stalls only the stream it belongs to, and connections survive a change of IP address. HTTP over QUIC is HTTP/3, standardised as [RFC 9114](https://www.rfc-editor.org/rfc/rfc9114) in June 2022. The trade-offs are covered in [the network path note](network-path-dns-tls-http.md).

## Well-known protocols and ports

| Protocol | Transport | Port | Notes |
| :------- | :-------- | :--- | :---- |
| **Web** | | | |
| HTTP | TCP | 80 | Clear text |
| HTTPS | TCP, and UDP for HTTP/3 | 443 | Encrypted with TLS |
| **Discovery and infrastructure** | | | |
| DNS | UDP and TCP | 53 | TCP for large answers and zone transfers |
| DHCP | UDP | 67 (server), 68 (client) | Hands out address, subnet mask, default gateway and DNS servers |
| NTP | UDP | 123 | Time synchronisation |
| SNMP | UDP | 161, 162 (traps) | Collects data from routers, switches and other devices |
| LDAP | TCP (connectionless variant on UDP) | 389 | Directory access, including Active Directory; LDAPS uses 636 |
| **File transfer** | | | |
| FTP | TCP | 21 (control), 20 (data in active mode) | Username and password in clear text; passive mode uses a negotiated data port |
| TFTP | UDP | 69 | No authentication; used for network booting |
| SFTP | TCP | 22 | A file transfer subsystem of SSH, unrelated to FTP |
| **Remote access** | | | |
| SSH | TCP | 22 | Encrypted shell and tunnels |
| Telnet | TCP | 23 | Clear text; do not use |
| RDP | TCP and UDP | 3389 | Remote desktop |
| **Email** | | | |
| SMTP | TCP | 25 | Server to server, upgraded with STARTTLS where supported |
| SMTP submission | TCP | 587 (STARTTLS), 465 (TLS) | Mail clients sending ([RFC 8314](https://www.rfc-editor.org/rfc/rfc8314)) |
| IMAP4 | TCP | 143, 993 (TLS) | Mail stays on the server and clients sync a copy |
| POP3 | TCP | 110, 995 (TLS) | Client downloads mail, and commonly deletes it from the server |
| **Voice and video** | | | |
| SIP | UDP or TCP | 5060, 5061 (TLS) | Call setup |
| RTSP | TCP (UDP also registered) | 554 | Controls streams; the media usually travels over RTP on UDP |

The handshake in DHCP is known as **DORA**: Discover, Offer, Request, Acknowledge.

## Looking at connections

```bash
ss -tan                       # TCP sockets and their states (Linux)
ss -ti                        # per-connection congestion window and RTT
netstat -an | grep ESTABLISHED  # macOS
sudo tcpdump -nn port 53      # watch DNS over both transports
```

## References

- [RFC 768: User Datagram Protocol](https://www.rfc-editor.org/rfc/rfc768)
- [RFC 9293: Transmission Control Protocol](https://www.rfc-editor.org/rfc/rfc9293)
- [RFC 5681: TCP Congestion Control](https://www.rfc-editor.org/rfc/rfc5681)
- [RFC 6298: Computing TCP's Retransmission Timer](https://www.rfc-editor.org/rfc/rfc6298)
- [RFC 9000: QUIC](https://www.rfc-editor.org/rfc/rfc9000)
- [IANA service name and port number registry](https://www.iana.org/assignments/service-names-port-numbers/service-names-port-numbers.xhtml)
