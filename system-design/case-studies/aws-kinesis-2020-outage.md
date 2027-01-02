---
title: "AWS Kinesis 2020 Outage: Thread Limits, Thundering Herds, and Hidden Dependencies"
description: "A deep-dive into the 2020 AWS Kinesis outage where a routine capacity addition hit an OS thread limit, cascading through CloudWatch, Lambda, and Cognito for 17 hours due to O(N^2) scaling and hidden dependencies."
date: 2026-06-17
lastVerified: 2027-01-02
tags: ["case-study", reliability, outages]
---
# AWS Kinesis 2020 Outage: Thread Limits, Thundering Herds, and Hidden Dependencies

How a routine capacity addition to Amazon Kinesis Data Streams in US-EAST-1 exceeded an OS thread limit on every front-end server, triggering a 17-hour cascading failure that took down CloudWatch, Lambda, Cognito, and many other AWS services on November 25, 2020—the day before Thanksgiving. Every timeline, root cause, and corrective action below is grounded in [AWS's official post-event summary](https://aws.amazon.com/message/11201/); this article reconstructs the failure chain, draws out the structural patterns (O(N²) thread fan-out, untested failsafes, monitoring that shares fate with the services it monitors), and translates them into checks you can run against your own systems.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Trigger["Trigger: Capacity Addition"]
        ADD["New servers added\nto front-end fleet"]
    end

    subgraph FE["Front-End Fleet (monolithic)"]
        direction TB
        THREAD["Each server creates\n1 OS thread per peer"]
        LIMIT["Thread count exceeds\nOS configuration limit"]
        SHARD["Shard-map cache\nconstruction fails"]
        ROUTE["Servers cannot route\nrequests to back-end"]
        THREAD --> LIMIT --> SHARD --> ROUTE
    end

    subgraph Cascade["Cascading Failures"]
        KIN["Kinesis API errors"]
        CW["CloudWatch\n(metrics + alarms down)"]
        COG["Cognito\n(buffer blocks webservers)"]
        LAM["Lambda\n(memory contention)"]
        AS["AutoScaling\n(blind to metrics)"]
        DASH["Status Dashboard\n(can't post updates)"]
        KIN --> CW & COG
        CW --> AS & LAM
        COG --> DASH
    end

    subgraph Recovery["Recovery: 17 Hours"]
        RESTART["Controlled restart\n(few hundred servers/hour)"]
        HERD["Why so slow: a fast restart\nrisked a thundering herd"]
    end

    ADD --> FE
    FE --> Cascade
    Cascade --> Recovery
```

*The failure chain: a capacity addition pushed per-server thread counts past the OS limit and took out the monolithic front-end fleet. Recovery was deliberately slow to avoid a thundering herd.*

## The incident in three stages

| Stage | What Happened | Why It Was Hard to Fix |
|-------|--------------|----------------------|
| **Trigger** | Adding servers to the front-end fleet pushed per-server OS thread count past the configured limit | Thread-per-peer gossip protocol scaled O(N) per server, O(N²) aggregate—the limit was latent until capacity growth crossed it |
| **Cascade** | Kinesis front-end servers could not build shard-map caches, killing request routing for the entire fleet | The front-end was monolithic (not cellularized)—every server depended on every other server, so the failure was fleet-wide |
| **Recovery** | Restarting servers competed for CPU/memory between shard-map construction and request processing | Restarting too fast risked a thundering herd: slow servers could be deemed unhealthy and removed, setting back recovery. Only a few hundred servers per hour could safely rejoin |

The secondary failures are equally instructive: CloudWatch depended on Kinesis for metric ingestion, so monitoring went blind. Cognito's "graceful degradation" buffer had a latent bug that caused webservers to block on backlogged buffers as the outage extended[^aws-pes]. The Service Health Dashboard could not post updates because its publishing tool authenticated through Cognito. Each layer of supposed fault isolation turned out to share a common dependency.

## Context

### The System

Amazon Kinesis Data Streams is AWS's managed service for real-time data streaming. The architecture relevant to this incident has two layers[^aws-pes]:

- **Front-end fleet**: many thousands of servers responsible for authentication, throttling, and routing requests to the correct back-end cluster. Each front-end server maintains a **shard-map cache** — a routing table containing fleet membership, shard ownership, and back-end health data.
- **Back-end clusters**: a cell-based architecture where individual cell-clusters own subsets of shards. The back-end was already cellularized at the time of the incident, providing isolation between cells.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    CLIENT["Kinesis API clients\n(PutRecord / GetRecords)"]

    subgraph FE["Front-End Fleet (monolithic, many thousands of servers)"]
        direction LR
        FE1["Front-end server"]
        FE2["Front-end server"]
        FEN["Front-end server"]
        FE1 <-. "thread-per-peer\nshard-map gossip\n(O(N) per server)" .-> FE2
        FE2 <-. " " .-> FEN
        FE1 <-. " " .-> FEN
    end

    subgraph SOURCES["Shard-map cache sources"]
        direction LR
        MS["Membership\nmicroservice"]
        DDB["DynamoDB\n(authoritative\nconfig)"]
        PEERS["Peer messages\nfrom other\nfront-end servers"]
    end

    subgraph BE["Back-End (already cell-based)"]
        direction LR
        C1["Cell-cluster A\n(shards 1..k)"]
        C2["Cell-cluster B\n(shards k+1..m)"]
        C3["Cell-cluster N\n(shards m+1..n)"]
    end

    CLIENT --> FE
    FE --> SOURCES
    FE --> BE
```

*Kinesis architecture in US-EAST-1 on 2020-11-25: monolithic front-end fleet with thread-per-peer gossip, shard-map cache fed from a membership microservice / DynamoDB / peers, and a cellularized back-end.*

The shard-map cache on each front-end server is populated from three sources[^aws-pes]:

1. A **microservice** that vends fleet membership information
2. **DynamoDB** for authoritative configuration
3. **Continuous processing of messages from other front-end servers** (a gossip-like protocol)

The critical architectural detail: each front-end server **creates OS threads for each of the other servers in the front-end fleet**[^aws-pes]. This is used for the inter-server communication that propagates shard-map updates, cluster health information, and administrative changes. In a fleet of N servers, each server requires on the order of N-1 peer threads, plus threads for request processing and cache construction. AWS does not publish the fleet size or the thread count; what matters structurally is that per-server thread count grows with fleet size.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph BEFORE["Before capacity addition (N servers)"]
        direction TB
        B1["Per-server threads ≈ (N-1) gossip\n+ request-handling threads"]
        B2["Headroom remaining\nunder OS thread limit"]
        B1 --> B2
    end

    subgraph AFTER["After capacity addition (N + ΔN servers)"]
        direction TB
        A1["Per-server threads ≈ (N + ΔN - 1) gossip\n+ request-handling threads"]
        A2["Per-server threads\nEXCEED OS limit"]
        A3["Shard-map construction\nfails → 'useless' maps"]
        A1 --> A2 --> A3
    end

    NOTE["Aggregate threads across the fleet ≈ N·(N-1) → O(N²).\nEach server has a fixed ceiling, so adding capacity makes every server worse off."]

    BEFORE --> AFTER
    AFTER --> NOTE
```

*Why a small capacity addition crossed the limit: per-server threads grow linearly with fleet size while the ceiling on each server stays put, so adding capacity makes every server worse off.*

### The Trigger

**November 25, 2020, 2:44 AM PST**: A "relatively small addition of capacity" to the Kinesis front-end fleet begins; the addition completes at 3:47 AM PST [^aws-pes]. AWS does not state the motivation; the day-before-Thanksgiving timing is suggestive but not confirmed. The capacity-addition mechanism itself is normal — what makes it the *trigger* (not the *cause*) is that existing front-end servers take "up to an hour" to learn of the new participants and start opening per-peer threads to them [^aws-pes], so the thread pressure builds gradually after the new instances are online.

### Constraints

- **Fleet size**: "many thousands of servers" in the US-EAST-1 front-end fleet
- **Thread scaling**: threads per server grow linearly with fleet size
- **Propagation time**: existing servers take up to an hour to learn of new ones
- **Restart rate**: only "a few hundred servers per hour" could be brought back safely

## The Problem

### Symptoms

The new capacity was added between 2:44 and 3:47 AM PST, and it takes up to an hour for an existing front-end server to learn of new participants[^aws-pes]. As each existing server discovered new peers, it attempted to create additional OS threads. This pushed the total thread count on every front-end server past the maximum allowed by the operating system configuration.

When thread creation failed:

1. Shard-map cache construction could not complete
2. Front-end servers were left with incomplete ("useless") shard-maps
3. Servers could no longer route requests to the correct back-end clusters
4. Kinesis put/get API calls began failing fleet-wide

At **5:15 AM PST**, the first alarms fired for Kinesis read/write errors.

### Incident Timeline

| Time (PST) | Event | Action |
|------------|-------|--------|
| 2:44 AM | Capacity addition to front-end fleet begins | Automated routine operation |
| 3:47 AM | Capacity addition completes | — |
| Before 5:15 AM | Thread limits exceeded; shard-map construction fails | AWS does not publish when the limit was first crossed |
| **5:15 AM** | First Kinesis error alarms fire; EventBridge begins experiencing API errors | Team paged |
| 6:15 AM | Lambda invocation errors begin (memory contention from CloudWatch metric buffering) | Investigation ongoing |
| **7:51 AM** | Root cause narrowed to a couple of candidates | Full fleet restart judged necessary |
| **9:39 AM** | Root cause confirmed: OS thread limit exceeded on all front-end servers | ~4.5 hours after first alarm |
| 10:07 AM | First front-end servers successfully return to handling traffic | ~2 hours after restart decision |
| 10:15 AM | Cognito mitigation deployment begins | — |
| 10:36 AM | Lambda error rates resolved | — |
| 12:15 PM | Cognito shows significant improvement | — |
| 2:18 PM | Cognito returns to normal | ~9 hours after first alarm |
| 4:15 PM | Majority of ECS/EKS issues resolved | ~11 hours after first alarm |
| 5:47 PM | CloudWatch errors begin declining | — |
| **10:23 PM** | Kinesis fully recovered | **~17 hours after first alarm** |
| 10:31 PM | CloudWatch fully recovered; metric data backfill begins | — |

### Root Cause Analysis

**Investigation process:**

1. **5:15–7:51 AM**: The team investigated multiple hypotheses. The underlying cause—thread exhaustion—was not immediately obvious: errors appeared in many different calls from both existing and new front-end members, which made it hard to separate side effects from the root cause. One leading candidate was an issue that appeared to be creating memory pressure[^aws-pes].
2. **7:51 AM**: The team narrowed the root cause to a couple of candidates. Any of the likely causes would require a full restart of the front-end fleet, and they did not want to restart twice by guessing wrong.
3. **9:39 AM**: Root cause confirmed—the OS thread limit had been exceeded on every front-end server.

**The actual root cause** [^aws-pes]: the thread-per-peer inter-server messaging created O(N) thread usage per server. The added capacity pushed every server in the fleet past the OS-configured maximum. Cache construction then failed to complete, and servers ended up with "useless shard-maps" that left them unable to route requests to back-end clusters [^aws-pes].

> [!NOTE]
> AWS uses the phrase "continuous processing of messages from other Kinesis front-end servers" rather than "gossip" in its post-event summary. The pattern is functionally gossip-like (every node communicates state with every other node, full mesh, O(N) per node), so this article uses *gossip* as the conventional term. The thread-per-peer detail is verbatim from AWS.

### The Specific OS Thread Limit

AWS only described the cap as "the maximum number of threads allowed by an operating system configuration" without naming a value [^aws-pes]. On Linux, the relevant ceilings are:

- **`/proc/sys/kernel/pid_max`** — caps the maximum PID value (and therefore the count of live tasks, since each thread consumes a PID). The kernel default `PID_MAX_DEFAULT` is 32,768; on 64-bit systems it can be raised up to `PID_MAX_LIMIT` (4,194,304) [^kernel-pid-max].
- **`/proc/sys/kernel/threads-max`** — system-wide thread cap, derived from RAM at boot.
- **`ulimit -u` (`RLIMIT_NPROC`)** — per-user cap on processes/threads.
- **cgroup `pids.max`** — per-cgroup (for example, per-container) cap, if the fleet ran its processes under one [^cgroup-pids].

[The Downtime Project podcast](https://downtimeproject.com/podcast/kinesis-hits-the-thread-limit/) and other community write-ups speculate the threshold was the default ~32K range; AWS has not confirmed which limit was hit. The precise number matters less than the structural property: any thread-per-peer design has a hard ceiling that gets closer as the fleet grows, so adding capacity makes each server *worse* off, not better.

### Why It Wasn't Obvious

- **The capacity addition was small**: This was not a dramatic change. The fleet was already near the thread limit; the addition simply crossed it.
- **The failure was latent**: The limit was crossed only as existing servers learned of the new ones (up to an hour), not at the instant of the capacity change. The first alarms came ~2.5 hours after the addition began.
- **The symptoms were indirect**: The visible failure was unusable shard-maps and a variety of request errors, not an obvious "out of threads" signal.
- **The monitoring system was also affected**: CloudWatch—the primary observability tool—depended on Kinesis, creating a partial blindness during investigation.

### Detection Gap

**Why it took ~2.5 hours to detect** (2:44 AM trigger → 5:15 AM first alarm):

The capacity addition itself was a normal operation, and the thread pressure built as new peers were discovered. AWS's summary does not analyze the detection gap; the likely contributors, inferred from it, are:

1. No fine-grained alarm on per-server thread consumption (AWS added one afterwards)
2. Nothing paged until customer-facing put and get errors appeared at 5:15 AM
3. CloudWatch, the monitoring service, itself depended on Kinesis

**Detection improvements AWS committed to in the post-event summary** [^aws-pes]:

- Fine-grained alarming on thread consumption inside the service
- Testing an increase in the OS thread limit configuration to add headroom
- Moving the front-end server cache to a dedicated fleet, and partitioning a few large internal customers (notably CloudWatch) onto their own front-end fleet so monitoring no longer shares fate with the rest of Kinesis

## Recovery

### Why Initial Recovery Was Difficult

The recovery was constrained by a fundamental resource contention problem. On each front-end server, the resources used to **construct the shard-map cache** compete with the resources used to **process incoming requests**. When a server restarts:

1. It must build a fresh shard-map by querying DynamoDB and communicating with peers
2. While building the map, it must also handle incoming traffic
3. If too many servers restart simultaneously, shard-map construction consumes most CPU and memory
4. Servers that cannot process requests quickly enough could be marked **unhealthy** by health checks
5. Unhealthy servers would be **removed from the fleet**
6. That sets back recovery—a classic thundering herd loop

AWS describes this as the risk that forced a slow restart, not as something that happened during it[^aws-pes].

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    A["Restart\nservers"] --> B["Shard-map\nconstruction\nconsumes CPU"]
    B --> C["Few resources\nfor requests"]
    C --> D["Health checks\nfail"]
    D --> E["Servers removed\nfrom fleet"]
    E --> A
```

*The thundering herd loop that constrained recovery speed. Restarting too many servers at once risked health check failures that would remove servers from the fleet and set back recovery.*

### Recovery Strategy

The team implemented a controlled, multi-step recovery [^aws-pes]:

1. **Rolled back the capacity addition** — the team began removing the new servers as a precaution while still investigating. Once the cause was confirmed, that removal meant the fleet was back under the thread limit, so they could restart without raising an untested OS limit.
2. **Changed the metadata-fetching strategy** — added a configuration so front-end servers fetched shard-map data directly from the authoritative metadata store during bootstrap, instead of relying on neighbor messages. This both speeds cold start and reduces inter-server thread pressure during the recovery window.
3. **Controlled rolling restart** — brought servers back at "a few hundred per hour". AWS does not publish batch sizes or health-check thresholds.
4. **10:07 AM PST**: First servers back on traffic (~2 hours 16 minutes after the 7:51 AM decision).
5. **Progressive improvement through the day**: error rate "steadily dropping from noon onward."
6. **10:23 PM PST**: Full Kinesis recovery — about 12.5 hours after restarts began.

### Bigger servers, then cells

AWS's first short-term fix was "moving to larger CPU and memory servers, reducing the total number of servers and, hence, threads required by each server" [^aws-pes]:

- Fewer servers carry the same load, so each has fewer peers and needs fewer threads.
- Each has more CPU and memory, so shard-map construction and request processing contend less.

This buys headroom but leaves the full mesh in place. The structural fix is cellularization, which bounds how large any one mesh can get. AWS said that work was already under way for the front-end fleet but not yet complete, and committed to accelerating it. It also committed to moving the front-end cache to a dedicated fleet and giving large AWS consumers such as CloudWatch their own partitioned front-end.

## Dependent Services Impact

The Kinesis outage revealed a hidden dependency graph across AWS. Services that used Kinesis internally — often for analytics, logging, or event routing — experienced cascading failures with distinct failure modes.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    KIN["Kinesis Data Streams\n(US-EAST-1 front-end fleet)"]

    KIN --> CW["CloudWatch\nmetric + log ingestion"]
    KIN --> COG["Cognito\nanalytics buffer\n(latent block-on-full bug)"]
    KIN --> EVB["CloudWatch Events /\nEventBridge"]

    CW --> AS["AutoScaling\n(reactive policies stalled)"]
    CW --> LAM["Lambda invoke hosts\n(metric buffer →\nmemory contention)"]
    CW --> ALARM["Customer alarms\n→ INSUFFICIENT_DATA"]

    COG --> AUTH["External user auth /\ntemporary AWS credentials"]
    COG --> SHD["Service Health Dashboard\npublishing tool\n(operators couldn't post)"]

    EVB --> ECS["ECS / EKS workflows\n(provision, scale,\nde-provision)"]
```

*How a single Kinesis outage rippled across CloudWatch, Cognito, and EventBridge, and through them to Lambda, AutoScaling, ECS/EKS, and even AWS' own Service Health Dashboard publishing tool.*

### CloudWatch: The Monitoring System Goes Blind

**How it depended on Kinesis**: CloudWatch uses Kinesis Data Streams for "the processing of metric and log data" [^aws-pes].

**Impact** [^aws-pes]:

- `PutMetricData` and `PutLogEvents` API calls returned elevated errors and latencies starting 5:15 AM PST.
- CloudWatch Alarms transitioned to **INSUFFICIENT_DATA** because the vast majority of metrics could not be processed.
- Reactive AutoScaling policies that consumed CloudWatch metrics were delayed (they have nothing to react to until metrics resume flowing).
- "Both internal and external clients were unable to persist all metric data" — visible to customers as gaps in their CloudWatch metrics for the duration.

**The meta-irony**: the system designed to detect failures was itself impaired by the failure. Operators had degraded ability to observe what was happening across their infrastructure during exactly the window when observability mattered most.

**Recovery** [^aws-pes]: early signs of recovery at 5:47 PM PST; full recovery (metrics + alarms) at 10:31 PM PST; delayed metric and log backfill completed in the subsequent hours.

**Post-incident change** [^aws-pes]: AWS deployed a **3-hour local metrics data store** in US-EAST-1 (with global rollout planned at the time of the post-event summary) so CloudWatch users — and downstream consumers like AutoScaling — can read recent metric data directly from CloudWatch even when the Kinesis-backed pipeline is unavailable.

### Cognito: The Latent Buffer Bug

**How it depended on Kinesis**: Amazon Cognito uses Kinesis Data Streams "to collect and analyze API access patterns" — explicitly framed as a best-effort, non-critical analytics path, with a local buffer designed to absorb latency or short outages of Kinesis [^aws-pes].

**The failure** [^aws-pes]: a *latent bug* in that buffering code caused Cognito webservers to **block on the backlogged buffers** as the Kinesis outage extended. The result was elevated API failures and latencies on Cognito User Pools and Identity Pools, which prevented external users from authenticating or obtaining temporary AWS credentials. Initial Cognito mitigations (adding capacity to enlarge the buffer) helped briefly, but error rates increased significantly at 7:01 AM PST.

This is a textbook untested failsafe. The buffer was designed for Kinesis unavailability, but a *prolonged, complete* Kinesis failure had never been exercised. A simpler design that simply dropped analytics events on overflow would have kept authentication healthy.

**Recovery** [^aws-pes]: a Cognito-side change to reduce dependency on Kinesis began deploying at 10:15 AM PST; error rates significantly reduced by 12:15 PM PST; normal operations at 2:18 PM PST.

**Post-incident change** [^aws-pes]: Cognito webservers modified so they can sustain Kinesis API errors without exhausting their buffers.

### Lambda: Memory Contention from Metric Buffering

**How it depended on Kinesis**: indirectly, through CloudWatch. Lambda function invocations require publishing metric data to CloudWatch as part of invocation. Lambda's metric agents buffer that data locally if CloudWatch is unavailable [^aws-pes].

**The failure** [^aws-pes]: as the Kinesis outage extended, that local buffering grew large enough to cause memory contention on the Lambda invocation hosts, crowding out function execution resources and producing elevated invocation errors starting at 6:15 AM PST.

**Recovery** [^aws-pes]: engineers mitigated the memory contention by 10:36 AM PST.

### EventBridge: Event Processing Delays

**How it depended on Kinesis** [^aws-pes]: CloudWatch Events and EventBridge depend on Kinesis for the event-processing pipeline. Increased API errors and event delivery delays began at 5:15 AM PST. This cascaded into ECS and EKS, which use EventBridge to drive internal workflows for cluster provisioning, scaling, and task de-provisioning.

**Recovery** [^aws-pes]: the majority of ECS/EKS impact was resolved by 4:15 PM PST (~11 hours after the first errors).

### The Service Health Dashboard: Can't Report the Outage

**How it depended on Kinesis**: indirectly, through Cognito. The tool AWS operators use to post updates to the public Service Health Dashboard authenticates through Cognito [^aws-pes]. With Cognito impaired, operators could not post updates through the primary tool.

AWS already had a backup tool with minimal service dependencies, and it worked as expected — but it is "more manual and less familiar" to support operators, so updates through it were delayed [^aws-pes]. To bridge the gap, support used the Personal Health Dashboard to notify impacted customers directly and posted a global banner on the Service Health Dashboard.

**Post-incident change** [^aws-pes]: AWS changed support training so operators are regularly drilled on the backup Service Health Dashboard tool. The lesson here is *not* "build a backup tool" (one already existed) but "rehearse the backup tool so the team can use it under pressure."

### Other Affected Services

AWS's status updates during the event also listed the following as affected, among others ([as quoted on 25 November 2020](https://github.com/aws-amplify/aws-sdk-android/issues/2266)). The post-event summary does not explain their dependency paths:

| Area | Services listed |
|---------|----------------|
| APIs and applications | ACM, Amplify Console, API Gateway, AppSync, Amazon Connect, Lex |
| Data and ML | Athena, DynamoDB, SageMaker |
| Operations and management | CloudFormation, CloudTrail, Resource Groups, Support Console |
| Other | AppStream 2.0, IoT Services, Managed Blockchain, WorkSpaces |

## Lessons Learned

### 1. Full meshes have a deadline

When every node talks to every other node, aggregate cost grows as O(N²) and each node's cost grows as O(N). The fleet works until a per-node limit is reached, and then every node reaches it together. Service mesh sidecars, gossip layers and application fleets that each hold connections to every database node all have this shape.

Warning signs:

- A per-node resource (threads, connections, file descriptors) grows with cluster size. Alarm on it well below the limit.
- Adding capacity raises resource use on the nodes that were already there.
- A limit that was comfortably far away at a smaller scale has not been re-checked since.

### 2. An untested failsafe can be worse than none

Cognito's buffer existed to ride out Kinesis trouble. Under a long, complete failure it blocked the webservers instead. Dropping analytics events on overflow would have kept sign-in working. Fallbacks need exercising under sustained failure, and best-effort buffers need a bound and a non-blocking overflow path.

The same trap waits in circuit breakers that have never tripped, retry policies never tested against a long outage, and degradation logic that passed code review but was never fault-injected. A useful tell is a fallback path with no production metrics: no hit rate, no latency, no error rate.

### 3. Monitoring must not depend on what it monitors

CloudWatch needed Kinesis, so operators and customers lost visibility exactly when they needed it. The same applies to alerting that travels through the queue it watches, health checks that share a load balancer with the traffic they judge, logging pipelines that fail silently and status pages that authenticate through production. Unexplained gaps in telemetry during past incidents are a good place to start looking.

### 4. Cells bound the blast radius

The cellularized back-end was not the problem. The front-end was one big cell, so its failure was fleet-wide. A cell also keeps each component inside a size range that has actually been tested, which protects against limits nobody knows about yet.

### 5. Control plane actions must not starve the data plane

Adding capacity is a control plane operation, and it took down request processing because both drew on the same per-server resource: threads. Look for the same sharing wherever administrative work runs on serving instances, such as schema changes or replication starving database queries, or partition rebalancing slowing message delivery.

### 6. Know your recovery rate before you need it

A few hundred servers per hour, across many thousands of servers, made for a recovery measured in half a day. Restart one instance and time it to healthy, find the safe restart batch size, and do the multiplication in advance. If the answer is unacceptable, invest in faster cold start, cache warming or smaller cells before the incident.

### 7. Rehearse the backup tool

AWS had a second way to post to the Service Health Dashboard, and it worked. Operators just did not know it well enough to use it quickly.

## A checklist for your own system

- [ ] Which per-node resources grow with fleet size, and how much headroom is left?
- [ ] Does your monitoring pipeline share any component with production?
- [ ] What happens when each "non-critical" dependency is down for two hours, not two seconds?
- [ ] How long does a full fleet restart take, and does that fit your recovery objective?
- [ ] Do your status and incident tools work when your core services are down?
- [ ] Can a control plane action, such as adding capacity, exhaust a resource the data plane needs?

## Takeaway

Each decision here was defensible on its own: a thread per peer, one front-end fleet, a local analytics buffer, CloudWatch built on Kinesis. The failure came from how they were coupled. A routine capacity addition could therefore exhaust threads on every front-end server, blind monitoring, block sign-in and slow the status updates about all of it. The useful exercise is to find that coupling before a capacity change does.

## References

- [Summary of the Amazon Kinesis Event in the Northern Virginia (US-EAST-1) Region](https://aws.amazon.com/message/11201/) — AWS Official Post-Event Summary, November 2020. Primary source for all timeline, root cause, and corrective action details.
- [AWS Post-Event Summaries](https://aws.amazon.com/premiumsupport/technology/pes/) — AWS index of all public post-event summaries.
- [Guidance for Cell-Based Architecture on AWS](https://aws.amazon.com/solutions/guidance/cell-based-architecture-on-aws/) — AWS architectural guidance on the cellularization pattern referenced in the corrective actions.
- [Lessons from the AWS Kinesis Outage](https://www.evanjones.ca/kinesis-outage.html) — Evan Jones. Analysis of O(N²) scaling, recovery constraints, and Cognito's untested failsafe.
- [AWS Kinesis Outage](https://linuxczar.net/blog/2020/12/07/aws-kinesis-outage/) — LinuxCzar. Analysis of Linux kernel thread limits and symptom-based vs. cause-based alerting.
- [Kinesis Hits the Thread Limit](https://downtimeproject.com/podcast/kinesis-hits-the-thread-limit/) — The Downtime Project podcast. Detailed architectural reconstruction of the gossip protocol and thread model.
- [AWS Kinesis Outage Analysis](https://ryanfrantz.com/posts/aws-kinesis-outage-analysis.html) — Ryan Frantz. Analysis of dependency chains and the coupling of CloudWatch with EventBridge.
- [AWS reveals it broke itself by exceeding OS thread limits](https://www.theregister.com/2020/11/30/aws_outage_explanation/) — The Register. Reporting on the AWS postmortem with customer impact context.
- [AWS admits to 'severely impaired' services in US-EAST-1](https://www.theregister.com/2020/11/25/aws_down/) — The Register. Day-of reporting with affected service list and customer impact.

[^aws-pes]: [Summary of the Amazon Kinesis Event in the Northern Virginia (US-EAST-1) Region](https://aws.amazon.com/message/11201/) — AWS official post-event summary, November 2020. Authoritative source for every timestamp, root cause, and corrective action in this article.
[^kernel-pid-max]: [`proc(5)` — `/proc/sys/kernel/pid_max`](https://man7.org/linux/man-pages/man5/proc_sys_kernel.5.html), Linux man-pages. Documents `PID_MAX_DEFAULT` (32,768) and the `PID_MAX_LIMIT` of 4,194,304 on 64-bit platforms.
[^cgroup-pids]: [Linux kernel — Process Number Controller (`pids`)](https://www.kernel.org/doc/html/latest/admin-guide/cgroup-v2.html#pid). The `pids.max` interface caps the number of tasks (processes + threads) per cgroup.
