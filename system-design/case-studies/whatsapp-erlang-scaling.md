---
title: "WhatsApp: 2 Million Connections Per Server with Erlang"
description: "How WhatsApp pushed Erlang and FreeBSD past 2 million connections per server, patched the VM where it ran out, and served 465 million users with about 32 engineers."
date: 2026-11-13
lastVerified: 2027-01-02
tags: ["case-study", "distributed-systems", "system-design", erlang, outages]
---
# WhatsApp: 2 Million Connections Per Server with Erlang

At the time Facebook agreed to buy it in February 2014, WhatsApp served about 465 million monthly users with around 32 engineers and 550 servers. It got there by packing as much as possible onto each machine, and by patching the Erlang runtime whenever the machine ran out before the hardware did. This note follows the technical story: the tuning, the VM patches, the application patterns, the storage design, the outage, and the later move into Facebook's data centers.

```mermaid
%% Diagram: WhatsApp architecture evolution
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Foundation["Foundation (2009-2011)"]
        EJ["ejabberd<br/>XMPP server"] --> ER["Erlang/OTP"] --> FB["FreeBSD"]
    end

    subgraph Scale["Scaling (2011-2014)"]
        BEAM["BEAM patches"]
        FX["FunXMPP<br/>binary protocol"]
        MN["Mnesia +<br/>offline file store"]
    end

    subgraph Meta["After the acquisition (2014+)"]
        E2E["End-to-end encryption<br/>2016"]
        DC["Facebook data centers,<br/>Linux"]
        MD["Multi-device<br/>2021"]
    end

    Foundation --> Scale --> Meta
```

*Three phases: an ejabberd and FreeBSD base, a scaling phase dominated by runtime patches, and life inside Facebook.*

## The short version

- **One Erlang process per connection.** BEAM processes are cheap (a few KB) and garbage-collected individually, so millions of them coexist on one host.
- **Fewer, bigger servers.** Operational complexity grows with node count more than with core count, so WhatsApp pushed per-server density first.
- **Patch whatever blocks.** Nearly every step from 200k to 2 million connections was a lock contention fix, and most needed changes inside the VM.
- **Serialise by hashing, not by locking.** Each record is owned by one process, so most of the system needs no transactions.
- **Messages are transient.** The server routes and stores-and-forwards. Delivered messages are deleted.
- **A small team that ran its own code.** About 10 people worked on the Erlang side and did both development and operations.

## Context

### The system

WhatsApp is a mobile messaging service: text, photos, video, voice messages and later calls. Every message passes through its servers, but is not kept after delivery.

The stack at the time of the acquisition, mostly from [Rick Reed's 2014 talk](https://github.com/reedr/reedr/blob/master/slides/efsf2014-whatsapp-scaling.pdf) ([summary](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/)):

- **Language**: Erlang/OTP R16B01 with custom patches
- **OS**: FreeBSD 9.2
- **Data**: Mnesia for accounts, profiles, push tokens, groups and multimedia metadata; a file-system store for undelivered messages. Early on, MySQL and PHP handled registration, status and sync before those moved to Erlang ([a former engineer on Hacker News](https://news.ycombinator.com/item?id=24657480))
- **Protocol**: FunXMPP, a binary encoding derived from XMPP
- **Web server**: YAWS, for multimedia
- **Hosting**: SoftLayer bare metal in two data centers
- **Hardware**: about 550 servers plus standby, more than 11,000 cores; dual Ivy Bridge E5-2690v2 machines with 64 to 512 GB of RAM

### Growth

| When | Milestone |
| :--- | :--- |
| Sep 2011 | [1 million connections on one server](https://blog.whatsapp.com/on-e-millio-n) |
| Jan 2012 | [More than 2 million connections on one server](https://blog.whatsapp.com/1-million-is-so-2011?lang=en) |
| Aug 2012 | 10 billion messages in a day |
| Dec 31, 2012 | [18 billion messages in a day](https://www.cnet.com/tech/services-and-software/whatsapp-processes-record-18b-messages-on-new-years-eve/) |
| Mar 2013 | About [35 employees, 20 of them engineers](https://pdincau.wordpress.com/2013/03/27/an-interview-with-eugene-fooksman-erlang/) |
| Dec 31, 2013 | [54 billion messages in a day](https://www.vox.com/2014/2/19/11623682/facebook-to-buy-whatsapp-for-16-billion) (18 billion in, 36 billion out) |
| Feb 19, 2014 | Facebook announces the acquisition (\$19 billion with restricted stock units) |
| Mar 2014 | 465M monthly users, 147M concurrent connections |
| Apr 2014 | [64 billion messages in a day](https://thenextweb.com/news/whatsapp-hits-new-record-handling-64-billion-messages-one-day) (20 billion in, 44 billion out) |
| Sep 2015 | [900M monthly users, about 50 engineers](https://www.wired.com/2015/09/whatsapp-serves-900-million-users-50-engineers/) |
| Feb 2016 | [1B monthly users, 57 engineers, 42B messages a day](https://www.forbes.com/sites/parmyolson/2016/02/02/whatsapp-1-billion-users) |
| Oct 2020 | [About 100B messages a day](https://techcrunch.com/2020/10/29/whatsapp-is-now-delivering-roughly-100-billion-messages-a-day/) |
| May 2025 | [More than 3B monthly users](https://techcrunch.com/2025/05/01/whatsapp-now-has-more-than-3-billion-users/) |

Outbound messages exceed inbound because one message to a group of ten counts once in and ten times out. Daily totals from different years are not all counted the same way, so compare them loosely.

Load at the March 2014 snapshot, from Reed's slides:

| Metric | Value |
| :--- | :--- |
| Messages per day | 19B in, 40B out |
| Peak logins per second | 230,000 |
| Peak messages per second | 342,000 in, 712,000 out |
| Peak concurrent connections | 147 million |
| Erlang messages between nodes | More than 70 million per second |

### Constraints

- **A very small team**, so anything that needed many operators was out.
- **Cheap phones on bad networks**: much of the audience was on 2G and feature phones, where bytes and battery matter.
- **No maintenance windows**: a global service is always in someone's daytime.
- **Money**: a venture-funded company on rented bare metal. A 2017 report put the footprint at more than 700 SoftLayer servers, with spend that at one point approached \$2 million a month ([CNBC](https://www.cnbc.com/2017/06/07/facebook-planning-to-move-whatsapp-off-ibms-public-cloud.html), from an unnamed source). Against the 1.2 billion users cited in the same report, that is under \$0.002 per user per month. Treat it as an order of magnitude.

## Why Erlang and FreeBSD

### Starting from ejabberd

WhatsApp did not so much choose Erlang as choose ejabberd, an open-source XMPP server written in it. Eugene Fooksman, an early engineer, said it was picked for "openness, great reviews by developers, ease of start and the promise of Erlang’s long term suitability for large communication system" ([interview](https://pdincau.wordpress.com/2013/03/27/an-interview-with-eugene-fooksman-erlang/)).

They then spent years rewriting it: XMPP was replaced by an in-house protocol, the code base was restructured, core components were redesigned, the storage backends changed, and the Erlang VM itself was modified. By 2014 the ancestry was visible but not much else.

### What Erlang gave them

1. **Lightweight processes.** A newly spawned process takes 327 words on a 64-bit emulator, about 2.6 KB, of which 233 words are the initial heap and stack ([Efficiency Guide](https://www.erlang.org/doc/system/eff_guide_processes.html)). Two million idle ones cost about 5 GB before any application state.
2. **Per-process garbage collection.** Each process has a private heap collected on its own ([GC docs](https://www.erlang.org/doc/apps/erts/garbagecollection.html)). One busy process does not pause the others.
3. **Preemptive scheduling.** Schedulers preempt a process after a budget of reductions, roughly function calls ([BEAM primer](https://www.erlang.org/blog/a-brief-beam-primer/)), so one heavy sender cannot starve everyone else.
4. **Supervision trees.** A crashed process is restarted by its supervisor according to a declared strategy ([OTP principles](https://www.erlang.org/doc/system/sup_princ.html)). One bad connection handler is not an incident.
5. **Hot code loading.** New module versions can be loaded into a running node ([docs](https://www.erlang.org/doc/system/code_loading.html)). WhatsApp could hot-patch, though by 2014 that was rare: the usual release was a rolling upgrade with restarts ([Reed 2014](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/)).

Rick Reed joined in 2011 after building high-performance messaging systems in C++ at Yahoo. He later said WhatsApp was hitting scalability goals on its hosts that they "only dreamed about at Yahoo!" ([interview](https://web.archive.org/web/20170627043518/http://mirkobonadei.com/blog/interview-with-rick-reed.html)).

### FreeBSD

The founders knew FreeBSD from Yahoo. Brian Acton put the choice in operational terms: "Linux is a beast of complexity", while FreeBSD is a single distribution on which they had very few OS-level problems ([WIRED, 2015](https://www.wired.com/2015/10/whatsapps-co-founder-on-how-the-iconoclastic-app-got-huge/)).

## From 200,000 to 2 million connections

When Reed joined, servers carried about 200,000 connections, growth forecasts were discouraging, and the cluster was brittle under failures and overload. The target became 1 million per server ([Reed 2012](https://www.erlang-factory.com/upload/presentations/558/efsf2012-whatsapp-scaling.pdf)).

### How they found the bottlenecks

- **Measure at every layer**: system activity monitoring, CPU performance counters (`pmcstat`), DTrace, kernel lock counting, `fprof`, and BEAM lock counting, which the slides call invaluable.
- **Synthetic load** only for subsystems with simple interfaces. It says little about a user-facing server.
- **Teed traffic**: copy production traffic to a test path where side effects can be contained.
- **Diverted traffic**: send extra real users to one server using DNS with extra IP aliases or IPFW forwarding. At very high connection counts this also found kernel panics.

The first bottlenecks appeared around 425k connections. One round of fixes reached 1 million, and about a month later they reached 2 million. A traffic event in February 2012 pushed one server to 2.8 million connections, 571k packets per second, before they intervened.

Their summary: everything between 200k and 2M was contention. Some of it was fixable in the application, much of it needed BEAM patches.

### The January 2012 box

| Component  | Specification                                                   |
| ---------- | --------------------------------------------------------------- |
| **CPU**    | Intel Xeon X5675 @ 3.07 GHz, 24 logical CPUs                    |
| **RAM**    | 103 GB                                                          |
| **OS**     | FreeBSD 8.2-STABLE (64-bit)                                     |
| **Erlang** | R14B03, 24 schedulers (`kernel-poll:false` in the posted string) |

Observed: 2,277,845 open sockets at 37.9% user, 13.6% system and 6.6% interrupt CPU, 41.9% idle, with 35 GB of memory active and 27 GB free ([blog post](https://blog.whatsapp.com/1-million-is-so-2011?lang=en)). That works out to roughly 15 KB of active memory per connection, well above the bare process cost.

The same post published the kernel limits:

| Parameter                  | Value     | Purpose                            |
| -------------------------- | --------- | ---------------------------------- |
| `kern.maxfiles`            | 3,000,000 | System-wide file descriptor limit  |
| `kern.maxfilesperproc`     | 2,700,000 | Per-process file descriptor limit  |
| `kern.ipc.maxsockets`      | 2,400,000 | Maximum socket count               |
| `net.inet.tcp.tcbhashsize` | 524,288   | TCP connection lookup hash size    |

Beyond sysctls, they backported a cheaper TSC-based kernel timecounter (making `gettimeofday` much less expensive) and a newer `igb` network driver, because the old one's MSI-X queues stalled.

### VM flags

| Flag | Why |
| :--- | :--- |
| `+swt low` | Stop schedulers going into permanent sleep |
| `+Mummc`, `+Mummmbc`, `+Mummsbc` at 99999 | Prefer `mseg` (mmap-based) allocation over `malloc` |
| `+Mut 24` | One allocator instance per scheduler |
| `+Mulmbcs 32767 +Mumbcgs 1 +Musmbcs 2047` | Large, 2 MB-aligned carriers, so FreeBSD promotes them to superpages |
| `+ssct 1` (patched in) | Scheduler spin count |
| Real-time OS priority | Keep the VM from being descheduled behind other work |

These are settings for R14 on that hardware. Treat them as history, not a recipe; modern `erl` defaults differ ([flags reference](https://www.erlang.org/doc/apps/erts/erl_cmd.html)).

### Why density mattered

A hundred servers with 2 million connections each is a smaller operational problem than a thousand with 200,000: fewer failure domains, fewer links to partition, fewer inter-node messages. This depends on the VM using all the cores, and once contention was fixed WhatsApp reported more than 85% CPU utilisation across 24 logical CPUs.

> [!NOTE]
> By 2014 they had deliberately backed off to about 1 million phones per chat server. Users sent more, used more features, and more functionality had moved onto those servers, so each connection cost more. Headroom for spikes was worth more than a density record ([Reed 2014](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/)).

## Patching the runtime

The patches come from Reed's [2012](https://www.erlang-factory.com/upload/presentations/558/efsf2012-whatsapp-scaling.pdf) and [2014](https://github.com/reedr/reedr/blob/master/slides/efsf2014-whatsapp-scaling.pdf) talks.

### Timers

Millions of connections each setting and resetting timers meant hundreds of thousands of timer operations per second against a single timer wheel with one lock. The first round of fixes reduced slot traversals, widened the BIF timer hash table, and eventually replaced BIF timers with `receive` timeouts. The second added **multiple timer wheels** to split the lock.

### Garbage collection with long mailboxes

With on-heap message queues, collecting a process also means traversing and copying everything waiting in its mailbox. A process that falls behind by millions of messages spends its time collecting rather than catching up, which makes it fall further behind. WhatsApp added **GC throttling when the queue is long**, trading memory for progress.

### Distribution buffers

The default inter-node distribution receive buffer was 4 KB. They raised it to 256 KB and made it configurable.

### Mnesia

- `mnesia_tm` pushed all `async_dirty` replication through one process. The patch dispatches to **separate per-table processes**, and later adds several senders, so replication runs in parallel.
- `mnesia_tm` is a selective receive loop. While tables were loading, its backlog could grow past the point of recovery, so incoming transactions were pulled aside to process later.
- Tables load from a **nearby node** rather than across the continent.
- The Mnesia directory can be split **across several drives**.
- A dump is not queued if one is already running, because pending dumps block schema operations.

### ETS hashing

A lovely bug. The account table had 512 fragments. Adding hosts made throughput *go down*, and `ets:info(stats)` showed hash chains longer than 2,000 against a target of 7. Mnesia chooses a fragment with `phash2`, and ETS hashed bucket positions in a way that coincided with it. All keys in one fragment therefore landed in a small subset of buckets, and since ETS splits on *average* chain length, it did not notice.

The fix gave ETS a different initial hash value: about two lines, and roughly four times the performance ([Reed 2014](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/)). A version was merged into OTP in 2021 ([erlang/otp#2979](https://github.com/erlang/otp/pull/2979)). The general lesson: two layers of hashing with correlated functions quietly turn a hash table into a list.

### Smaller fixes

Better `check_io` allocation scalability, fewer `setopts` calls when accepting connections, port reuse in `prim_file:write_file`, round-robin scheduling of async file I/O, a limit on run-queue task stealing, a `prepend` option for `erlang:send`, and `process_flag(flush_message_queue)` for operators digging out of a backlog.

### What made it upstream

One of the authors of that work, Maxim Fedorov, [summarised it in 2022](https://erlangforums.com/t/did-the-whatsapp-patches-mentioned-in-a-2014-conference-make-it-into-mainstream-erlang/958): the ETS hash salt was contributed; `pg2`, after patching "to no avail", was replaced by a new implementation, `pg`; most of the rest became unnecessary as OTP improved (NIF-based file I/O, off-heap message queues, better ETS scalability); a couple had not yet been contributed.

## Parallelising the application

### gen_server, gen_factory, gen_industry

A `gen_server` handles one message at a time ([docs](https://www.erlang.org/doc/apps/stdlib/gen_server.html)). For a service receiving traffic from hundreds of nodes, that single mailbox is the limit. WhatsApp built two layers on top.

```mermaid
%% Diagram: gen_server, gen_factory, gen_industry
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph GS["gen_server"]
        SP[One process]
    end

    subgraph GF["gen_factory"]
        FP[One dispatcher] --> FW1[Worker 1]
        FP --> FW2[Worker N]
    end

    subgraph GI["gen_industry"]
        IP1[Dispatcher 1] --> IW1[Worker 1]
        IP1 --> IW2[Worker N]
        IP2[Dispatcher M] --> IW1
        IP2 --> IW2
    end

    GS -->|"handler saturates"| GF
    GF -->|"dispatcher saturates"| GI
```

*Each step removes the serialisation point the previous one left behind.*

1. **gen_server**: fine until the handler cannot keep up.
2. **gen_factory**: one dispatcher spreads work over many workers. At high fan-in the dispatcher's own process locks become the bottleneck, not its CPU time, with distribution ports pushing from one side and the process draining from the other.
3. **gen_industry**: several dispatchers, so input is spread as well as work.

Workers are chosen in one of two ways, and the difference matters:

- **By key** for database work, so all operations on a record go to the same process.
- **From a FIFO queue** for I/O, where latency is unpredictable and a fixed assignment would let one slow operation block the ones behind it.

### Partitioning instead of locking

Services were split 2 to 32 ways, mostly 32, and addressed through `pg2` process groups, usually with a primary and secondary node per partition.

For data: a key hashes to a partition, which maps to a Mnesia fragment, which is served by one factory and one worker. **One record, one process.** The process is the lock, so transactions are unnecessary for single-record work. Where many processes did touch one ETS table or fragment, they tried to keep that number at 8 or fewer to control lock contention.

## Decoupling: keeping one slow thing from stalling everything

Much of the 2014 talk is about containment. The rules:

- **Avoid Mnesia transaction coupling**: use `async_dirty`.
- **Cast unless you need the answer.** Use `gen_server:call` only when returning data.
- **Calls use timeouts, not monitors**, which cuts distribution traffic and lock contention on the remote process.
- **`nosuspend` for best-effort casts.** Normally, a process sending into a full distribution buffer is suspended by the scheduler. One sick node can then freeze every process that talks to it. `nosuspend` drops instead of waiting.
- **Large distribution buffers** to absorb bursts.
- **Separate queues per destination node**, including inside Mnesia replication, so a bad link backs up only the traffic meant for it.
- **Separate read and write queues**, so write latency does not block reads.
- **Isolate non-essential downstream services** and neighbouring partitions, and keep as much throughput as possible while one part misbehaves.

Operationally, they collected metrics every second and every minute, watched for message queue backlog above all (alerting thresholds were typically 500k), and tried to remove back-pressure entirely, on the view that bottlenecks show up as backlog.

## The wire protocol: FunXMPP

XMPP is XML ([RFC 6120](https://datatracker.ietf.org/doc/html/rfc6120)). A short text message drags opening and closing tags, namespaces and attributes along with it, which is a poor trade on 2G.

An ordinary XMPP message looks like this (illustrative addresses):

```xml
<message to="15551234567@s.whatsapp.net" type="chat" id="abc123">
  <body>hello</body>
</message>
```

Five bytes of content, and most of the rest is structure the two ends already agree on. FunXMPP keeps the XMPP model (stanzas, presence, JIDs) and replaces the serialisation:

- **Tokens**: reserved words such as `message`, `from` and `body`, and common strings such as the `@s.whatsapp.net` suffix, become single bytes from a table shared by client and server. The table can only change in step with clients.
- **Counts instead of closing tags**: a structured element starts with a marker and the number of items that follow.
- **Length-prefixed literals**: anything not in the table, such as message text, is a length followed by raw bytes, with no escaping.

Schematically, the stanza above becomes:

```text
[list, N items]
  [token: message]
  [token: to]    [JID: literal "15551234567" + token "s.whatsapp.net"]
  [token: type]  [token: chat]
  [token: id]    [literal, len 6: "abc123"]
  [child list]
    [token: body] [literal, len 5: "hello"]
```

This shows the idea, not the real byte values or layout. The price of the scheme is that the token table is part of the protocol, so adding to it means coordinating client and server releases, and a packet capture is no longer readable without it.

Third-party accounts quote a 50–70% reduction for short messages, with an example of a stanza shrinking from about 180 bytes to about 20.[^funxmpp]

[^funxmpp]: The wire format is proprietary and WhatsApp has published no size comparison. These figures come from third-party write-ups such as [Stream's overview](https://getstream.io/blog/whatsapp-works/). Treat them as illustrative.

## Storage

### Mnesia

Mnesia, Erlang's built-in distributed database, held the metadata. The multimedia database is the one with published numbers. One of its 16 partitions, from the 2014 slides:

| Table | Records | Size |
| :--- | :--- | :--- |
| `mmd_ref3` (128 fragments) | 933 million | 168 GB |
| `mmd_obj2` (128 fragments) | 166 million | 32 GB |
| Others | 16 million | 4 GB |
| **Total per partition** | **1.1 billion** | **204 GB** |

Message bodies and media files were not in here: undelivered messages lived in the offline file store and media on the multimedia servers' disks. The database held information *about* media while it was in flight.

Across 16 partitions that is about 18 billion records, on hosts with up to 512 GB of RAM. The account table used 512 fragments.

The layout:

- **Islands**: small Mnesia clusters, usually 2 nodes, each holding a few partitions. Small islands make schema changes under load feasible (only two nodes must agree) and reduce coordination at load time.
- **One writer per fragment**: each fragment is read and written at application level on only one node, so replication flows one way. The peer takes over both shares if a node fails, and the damage stays within the users of that island's partitions.
- **`async_dirty` everywhere**, with consistency coming from the one-process-per-record rule.
- **Network partitions**: alert fast, keep running, reconcile by hand afterwards.

Mnesia's own limits shaped this: `ram_copies` and `disc_copies` tables live entirely in RAM, `disc_copies` must be loaded from disk at startup, and `disc_only_copies` is capped at 2 GB per table by DETS. Loading remained a pain in 2014, at around a million objects per second, with loads that failed outright after unrecoverable backlog.

### Store and forward

```mermaid
%% Diagram: Store-and-forward message flow
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant S as Sender
    participant C as Sender chat node
    participant RT as Routing (pg2 and wandist)
    participant R as Recipient chat node
    participant O as Offline store
    participant U as Recipient

    S->>C: message
    C->>RT: route to recipient
    alt recipient connected (same or remote cluster)
        RT->>R: forward in one hop
        R->>U: deliver
        U-->>R: ack
    else recipient offline
        RT->>O: enqueue
        U->>R: reconnect
        R->>O: drain queue
        O-->>R: queued messages
        R->>U: deliver
        U-->>R: ack
        R->>O: delete
    end
```

*Acknowledged messages are deleted. The server is a router with a buffer, not an archive.*

Undelivered messages are kept for [up to 30 days](https://web.archive.org/web/2016/https://www.whatsapp.com/legal/).

The offline store was a major bottleneck during load spikes: the file system could not absorb writes fast enough. The fixes ([Reed 2014](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/)):

- **A write-back cache with a variable sync delay.** Half of stored messages are picked up within 60 seconds, so many are delivered from memory. The cache hit rate was 98%. Under I/O overload the sync delay stretches and delivery carries on at full speed.
- **Round-robin async file I/O** (a BEAM patch), so a slow disk or huge mailbox no longer blocks the requests queued behind it.
- **Evicting very large mailboxes from the cache.** Members of many busy groups receive thousands of messages an hour and polluted it for everyone. Every system has its celebrities.

## Multimedia

### The rebuild

The old multimedia system was lighttpd and PHP, with DNS round-robin, no reference counting, time-based expiry and client-driven transcoding. The [2013 rebuild](http://www.erlang-factory.com/upload/presentations/752/reed-efsf2013-whatsapp.pdf) in Erlang added resumable uploads and downloads, reference counting, upload de-duplication and server-controlled transcoding.

Media travels separately from chat:

1. The client uploads over HTTPS to a YAWS server.
2. The server stores the file and returns an identifier.
3. The sender sends that identifier as an ordinary message.
4. The recipient downloads the media over HTTPS.

Chat servers never carry large payloads, and the two tiers scale independently. Files were stored one per object on UFS2, on directly attached disks (SSD for images, SATA for audio and video), in a hashed directory tree with under 1,000 files per leaf.

### Problems worth stealing solutions from

- **TLS handshakes** limited connection rate, so TLS termination moved to `stud` in front of YAWS.
- **`sendfile` with async threads** caused long BEAM stalls on FreeBSD. They disabled `sendfile` and ran with 1,024 async threads (`+A 1024`).
- **Table size**: packing record fields into integers and composite binary keys cut record storage by about 45%.
- **Slow reference checks**: `length(get_refs(Id)) == 0` is a poor way to ask whether any reference exists. With an ordered set keyed by `<<Id, RefId>>`, one `mnesia:next(Tab, Id)` answers it.
- **Huge `mnesia:select` results** in background jobs were replaced by select with a continuation.
- **Online record format migration**, done lazily. It is safe without transactions only because each key is handled by one process:

```text
read(k):    v = read(new, k);  if missing, read(old, k)
write(k,v): write(new, k, v);  delete(old, k)
delete(k):  delete(new, k);    delete(old, k)
finally:    batch-convert the rest, then drop the old path
```

### Scale at the end of 2013

| Metric | Per day | Holiday peak |
| :--- | :--- | :--- |
| Photos | 600 million | 2 billion downloads on New Year's Eve (46k per second) |
| Voice messages | 200 million | |
| Videos | 100 million | 360 million downloads on Christmas Eve |
| Outbound bandwidth | | 146 Gb/s on Christmas Eve |

One picture was downloaded 32 million times that New Year's Eve. By March 2014 there were about 250 multimedia servers against about 150 chat servers.

## Clusters and routing

Erlang distribution builds a full mesh, which does not stretch forever or across continents. WhatsApp's answer was **meta-clustering**:

- Limit the size of any one cluster. Each data center had a main cluster and a multimedia cluster, plus shared clusters such as accounts.
- Connect clusters with **`wandist`**, a distribution-like transport over `gen_tcp`, in a mesh of the groups that need to talk.
- Put a routing layer just above `pg2`, publishing local group members to the far end, so any message still takes a **single hop**.

```mermaid
%% Diagram: Meta-cluster topology across two data centers
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph DC1["Data center 1"]
        M1[Main chat cluster]
        MM1[Multimedia cluster]
    end
    subgraph DC2["Data center 2"]
        M2[Main chat cluster]
        MM2[Multimedia cluster]
    end
    G[Shared global clusters]

    M1 <-->|wandist| M2
    M1 <-->|wandist| MM1
    M2 <-->|wandist| MM2
    M1 <-->|wandist| G
    M2 <-->|wandist| G
```

*Each box is an ordinary Erlang cluster. Only the links that are needed exist between them (simplified from Reed's 2014 slides).*

## What broke: 22 February 2014

Three days after the acquisition announcement, WhatsApp was down for [210 minutes](https://techcrunch.com/2014/02/22/whatsapp-is-down-facebooks-new-acquisition-confirms/). It was not load ([Reed 2014](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/)):

1. A back-end router dropped a VLAN.
2. Large numbers of nodes disconnected and reconnected.
3. The cluster settled into an unstable state nobody had seen. With mass reconnects, `pg2` can fall into n³ messaging; its queues went from zero to 4 million within seconds.
4. Stabilising failed, so they stopped everything and restarted, for the first time in years. Bringing it down and back up took a while.
5. The restart exposed an overly coupled subsystem as well.

A `pg2` patch followed (they had already patched it once, in 2012, to denormalise group member lists for faster lookups). The real fix came later: `pg`, written by Fedorov, shipped in [OTP 23](https://www.erlang.org/patches/otp-23.0) in 2020, which deprecated `pg2`; OTP 24 removed it.

Steady-state tuning does not test reconnection storms. The code path that hurts is often the one that only runs when half the cluster comes back at once.

## After the acquisition

### Moving data centers

Between 2017 and 2019 WhatsApp moved its users from SoftLayer into Facebook's data centers. Several things changed at once: FreeBSD to Linux, Erlang R16 to R21, bare metal to containers, manual operations to automation, and some local storage to hosted database services ([Igors Istocniks, Code BEAM SF 2019](https://codebeamamerica.com/archives/sf_2019/assets/uploads/media/activity_slides/0001/01/f9539fb9fd3565db0de255bbbb0289ad5fe17414.pdf)). The stated reasons were integration with Facebook infrastructure and running hot in more than one data center, not a verdict against FreeBSD.

The method is the useful part. Business logic stayed the same and only the data access layer changed:

1. **Replicate** writes from the old data center to the new through a queue, so a slow link does not slow production.
2. **Repair** failures by key: note the key, re-read it locally and write it remotely, with rate limits, backoff and in-flight tracking for hot keys. Keys that cannot be repaired are recorded for inspection. Dirty-key logs cover lost queues and crashed nodes.
3. **Compare** the two sides, allowing for the fact that comparing live data is flaky.
4. **Crawl** offline data, copying and then validating it with the same repair and compare tools.
5. **Cut over one phone-number prefix at a time**: make the prefix read-only, drain repairs, move traffic, re-enable writes, reconcile stragglers by hand. Under 5 minutes per prefix.

Reaching Facebook's C++ services from Erlang had its own lessons. An Erlang-side gateway driving C++ processes through ports was hard to tune with two runtimes on one machine; a C++ gateway speaking a custom TCP protocol separated the concerns.

Istocniks's first learning: "data migration is (super) (very) HARD!", followed by the observation that being able to validate remote data is crucial.

### The runtime team

WhatsApp keeps a public fork of OTP, [WhatsApp/warts](https://github.com/WhatsApp/warts). At ElixirConf 2023, Andrew Bennett of its Erlang runtime team described clusters that had grown from hundreds to tens of thousands of servers, where "should these nodes all trust each other?" becomes a real question ([talk](https://www.youtube.com/watch?v=VLO0ma-1uD4)). Their answer is [`erldist_filter`](https://github.com/WhatsApp/erldist_filter), a NIF that decodes distribution traffic on the receiving side and can allow, drop or redirect it, to limit the blast radius of one node's mistake across the mesh.

### End-to-end encryption

WhatsApp finished rolling out the Signal Protocol to all message types and calls on [5 April 2016](https://signal.org/blog/whatsapp-complete/), after [announcing the partnership](https://signal.org/blog/whatsapp/) in November 2014. The server's job, route and buffer, did not change. It just could no longer read what it routed.

### Multi-device

[Multi-device support](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/) (2021) did change the server:

- Each device has its own identity key, where there used to be one per account.
- **Client fan-out**: the sender encrypts a message once per recipient device over pairwise Signal sessions.
- The server keeps the mapping from account to devices so senders can find them.
- A newly linked device receives an encrypted history bundle from the primary.
- Calls use a random SRTP master secret per recipient device.

## Why not something else?

This is my comparison, not a record of a formal evaluation. Acton said they came to Erlang "in a more indirect manner", through the server they started from.

| Concern | Erlang/ejabberd | Custom C++ | JVM of that era |
| :--- | :--- | :--- | :--- |
| Working starting point | An existing XMPP server | Build one | Build or adapt one |
| Per-connection unit | A process of a few KB | Hand-rolled state machines | Threads too costly; async framework needed |
| Pause behaviour | Per-process GC | No GC, manual memory | Shared heap with global pauses |
| Isolating a failing connection | Built in | Your job | Your job |

Anton Lavrik, a WhatsApp server engineer, put the C++ case this way: teams may choose it for the optimisation opportunities, "but then they have to implement half of Erlang by themselves" ([interview](https://www.erlang-solutions.com/blog/20-years-of-open-source-erlang-openerlang-interview-with-anton-lavrik-from-whatsapp/)). For what shared-heap pauses did to another system, see [Instagram's Rocksandra migration](instagram-cassandra-migration.md).

### Horizontal first, or microservices?

The other two roads were about shape rather than language.

**Many small servers** make per-box capacity planning easy and use commodity hardware. The cost is more nodes: more partitions to survive, more inter-node traffic and more machines for the same few people to watch. Once the VM could use all its cores, a bigger box was the cheaper kind of capacity.

**Microservices** would have bought isolation and independent deployment at the price of pipelines, network hops and operational surface for a team of about 32. BEAM already offers much of the isolation inside one node: a subsystem can run under its own supervision tree and fail without taking its neighbours along. WhatsApp did split its back end by function into separate clusters, so "monolith" would be the wrong word too.

## What carries over

- **Memory isolation matters more than throughput benchmarks for connection-heavy servers.** If tail latency follows GC pauses, or worsens for everyone as connections are added, look at how the runtime collects.
- **Fill a node before adding one**, if utilisation is low and incidents are mostly about communication between nodes. Keep headroom: WhatsApp halved its density when workload per user grew.
- **Own records by hashing them to a single writer.** It removes most locking, and it is what made lazy online migration safe.
- **Decide what happens when a buffer is full.** Blocking, dropping and queueing per destination have very different failure shapes.
- **Test the recovery storm**, not only the steady state.
- **Be willing to read your runtime's source.** The largest wins here (hashing, timers, GC) were invisible from application code. It is also a capability few teams have, and a forked VM is a long-term cost that WhatsApp paid until upstream caught up.
- **Start from something that works.** ejabberd gave them a running server on day one, and almost everything above the runtime was replaced later, piece by piece.
- **Let crashes be routine.** Supervisors deal with the "restart it" class of failure, which is work a small team then never has to do by hand. They do not help with a whole cluster misbehaving, as the outage showed.
- **Count protocol bytes where they cost something.** On mobile, IoT or metered links, overhead turns directly into battery, latency and money.
- **The team is part of the design.** Developers who operate their own code, a single product, and no advertising or feed to support made this ratio possible. Copying the technology without those conditions will not reproduce it.

## Checking your own system

This pattern is worth a look if you run a connection-heavy server (chat, WebSocket, MQTT, IoT gateway), connections are growing faster than the team, or latency must not depend on how many others are connected.

1. **Measure memory per connection**, idle and active. For reference, a bare BEAM process is about 2.6 KB, while WhatsApp's 2012 test box showed roughly 15 KB of active memory per open socket. Far more than tens of KB suggests your framework is carrying something it need not.
2. **Line up GC pauses against p99 latency.** If they move together, and adding connections hurts the ones already there, the collector is the problem rather than the load. A runtime that is slower per request but collects in small units may hold many more connections.
3. **Cost each node.** Add up monitoring, failover, upgrades and incident time per machine. Low CPU use plus incidents that are mostly about nodes talking to each other points to fewer, larger nodes.
4. **Find the single-box limit before adding boxes**, with synthetic load first and then teed or diverted production traffic. Expect the first limit to be a lock, not a core count.
5. **Rehearse the reconnect storm**: drop a large share of connections or nodes at once and watch the queues.

## Terminology

| Term             | Definition                                                                 |
| ---------------- | -------------------------------------------------------------------------- |
| **BEAM**         | The Erlang virtual machine                                                  |
| **OTP**          | Erlang's standard libraries and design behaviours                           |
| **ejabberd**     | Open-source XMPP server written in Erlang                                   |
| **FunXMPP**      | WhatsApp's token-based binary encoding of XMPP                              |
| **Mnesia**       | Erlang's built-in distributed database                                      |
| **ETS**          | Erlang Term Storage: in-memory tables shared between processes on one node  |
| **pg2 / pg**     | Distributed process groups; `pg` replaced `pg2`                             |
| **gen_factory**  | WhatsApp's behaviour with one dispatcher and many workers                   |
| **gen_industry** | WhatsApp's behaviour with many dispatchers and many workers                 |
| **XMPP**         | Extensible Messaging and Presence Protocol, an XML-based messaging standard |
| **YAWS**         | An HTTP server written in Erlang                                            |
| **wandist**      | WhatsApp's inter-cluster transport over TCP                                 |

## Further reading

### Talks and posts from the people involved

- [1 million is so 2011](https://blog.whatsapp.com/1-million-is-so-2011?lang=en), WhatsApp blog, January 2012.
- Rick Reed, [Scaling to Millions of Simultaneous Connections](https://www.erlang-factory.com/upload/presentations/558/efsf2012-whatsapp-scaling.pdf), Erlang Factory SF 2012.
- Rick Reed, [multimedia talk](http://www.erlang-factory.com/upload/presentations/752/reed-efsf2013-whatsapp.pdf), Erlang Factory SF 2013.
- Rick Reed, [That's 'Billion' with a 'B'](https://www.infoq.com/presentations/whatsapp-scalability/), Erlang Factory SF 2014 ([slides, mirror](https://github.com/reedr/reedr/blob/master/slides/efsf2014-whatsapp-scaling.pdf)).
- Igors Istocniks, [How WhatsApp Moved 1.5B Users Across Data Centers](https://codebeamamerica.com/archives/sf_2019/assets/uploads/media/activity_slides/0001/01/f9539fb9fd3565db0de255bbbb0289ad5fe17414.pdf), Code BEAM SF 2019.
- Meta Engineering, [How WhatsApp enables multi-device capability](https://engineering.fb.com/2021/07/14/security/whatsapp-multi-device/), 2021.
- [Interview with Eugene Fooksman](https://pdincau.wordpress.com/2013/03/27/an-interview-with-eugene-fooksman-erlang/), 2013.
- [Interview with Anton Lavrik](https://www.erlang-solutions.com/blog/20-years-of-open-source-erlang-openerlang-interview-with-anton-lavrik-from-whatsapp/), 2018.

### Erlang/OTP

- [Efficiency Guide: Processes](https://www.erlang.org/doc/system/eff_guide_processes.html)
- [Garbage Collector](https://www.erlang.org/doc/apps/erts/garbagecollection.html)
- [Supervision Principles](https://www.erlang.org/doc/system/sup_princ.html)
- [erlang/otp#2979](https://github.com/erlang/otp/pull/2979): ETS hash salt
- [Forum thread on which WhatsApp patches went upstream](https://erlangforums.com/t/did-the-whatsapp-patches-mentioned-in-a-2014-conference-make-it-into-mainstream-erlang/958)

### Secondary

- [How WhatsApp Grew to Nearly 500 Million Users](https://highscalability.com/how-whatsapp-grew-to-nearly-500-million-users-11000-cores-an/), High Scalability, 2014: the most detailed public summary of the 2014 talk.
- [The WhatsApp Architecture Facebook Bought for \$19 Billion](https://highscalability.com/the-whatsapp-architecture-facebook-bought-for-19-billion/), High Scalability, 2014.
