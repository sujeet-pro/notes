---
title: "SLOs, SLIs, and Error Budgets"
description: "The SLO reliability framework from Google's SRE practice — defining user-centric SLIs, setting meaningful targets, calculating error budgets, implementing multi-window multi-burn-rate alerting, and using budget policies to balance feature velocity with reliability investment."
date: 2026-03-19
lastVerified: 2027-01-02
tags: ["platform-engineering", devops, infrastructure, reliability, "reliability-engineering"]
---
# SLOs, SLIs, and Error Budgets

"Be more reliable" is not a plan. Google's SRE practice replaces it with three things: **Service Level Indicators (SLIs)** that measure what users experience, **Service Level Objectives (SLOs)** that set a target on those measurements, and **error budgets** that turn the gap between the target and 100% into something a team can spend on releases, experiments and incidents.

The premise is that **100% is almost never the right target**: each extra nine costs far more than the last and buys users less, while starving the feature work they also want.[^sre-book-slo] This note covers how to choose SLIs and targets, the arithmetic of burn-rate alerting, and the policy that decides whether any of it changes behavior or just decorates a dashboard.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Measurement["Measurement Layer"]
        Events["Valid Events<br/>(requests, operations)"]
        Good["Good Events<br/>(successful, fast)"]
    end

    subgraph SLI["SLI Calculation"]
        Ratio["SLI = Good / Valid × 100%"]
    end

    subgraph Target["Target Definition"]
        SLO["SLO: 99.9%<br/>(over 30 days)"]
    end

    subgraph Budget["Error Budget"]
        Allowed["Error Budget = 1 - SLO<br/>= 0.1% allowable failures"]
        Consumed["Budget Consumed<br/>(actual failures)"]
    end

    subgraph Decision["Operational Decisions"]
        direction LR
        Release["Release Velocity"]
        Reliability["Reliability Investment"]
    end

    Events --> Good
    Good --> Ratio
    Events --> Ratio
    Ratio --> SLO
    SLO --> Allowed
    Allowed --> Consumed
    Consumed --> Release
    Consumed --> Reliability
```

*Events feed an SLI, the SLI is judged against an SLO, and the remaining budget steers release pace against reliability work.*

## SLI, SLO and SLA

Three terms get conflated constantly:

| Term    | What it is                                       | Audience              | Consequence of violation                                          |
| ------- | ------------------------------------------------ | --------------------- | ----------------------------------------------------------------- |
| **SLI** | A measurement (`good / valid` ratio)             | Internal, on every dashboard | None directly — it's just data                              |
| **SLO** | An internal target on an SLI over a window       | Internal (eng + product) | Triggers an internal policy (release freeze, postmortem)      |
| **SLA** | A contractual commitment with a customer         | External (legal + sales) | Service credits, refunds, legal exposure                      |

**SLOs should be tighter than SLAs**, so that a missed SLO is an internal alarm long before a penalty becomes a customer conversation.[^google-cloud-slos] Many teams set the SLO where they expect to miss it occasionally and the SLA where they expect never to miss it.

The rest of this note is about SLIs and SLOs. SLAs are a contract conversation; the engineering conversation happens around the SLO.

## Defining SLIs

An SLI measures service behavior from the user's side. The SRE Workbook and the Art of SLOs handbook express it as a ratio:[^art-of-slos]

$$
\text{SLI} = \frac{\text{good events}}{\text{valid events}} \times 100\%
$$

Where:

- **Good events** are outcomes that satisfy user requirements (HTTP 2xx, response under a latency threshold, durable write).
- **Valid events** are all countable transactions in scope. Health checks, internal traffic, and synthetic-only requests are typically excluded from the denominator because they are not what users see.

### User-centric, not system-centric

Traditional monitoring tracks CPU, memory and network throughput. None of these says what users experienced:

| System metric         | User reality                                                     |
| --------------------- | ---------------------------------------------------------------- |
| 99.99% server uptime  | Users seeing 100% errors because the load balancer is misconfigured |
| 50ms average latency  | P99 users waiting 30 seconds — outliers invisible in averages    |
| All processes healthy | Users unable to complete checkout because an upstream is down    |

A good test: if the SLI is met, a typical user is happy; if it is missed, they are not.[^sre-book-slo] Follow the user journey, not the infrastructure topology.

### SLI types by service

Different services need different SLI shapes. The SRE Workbook distinguishes three component types (request-driven, pipeline, and storage); scheduled jobs are a useful fourth:[^sre-workbook-implementing]

| Service type                   | Primary SLIs                       | Example                                                                          |
| ------------------------------ | ---------------------------------- | -------------------------------------------------------------------------------- |
| **Request-driven** (APIs, web) | Availability, latency, throughput  | 99.9% of requests return 2xx in < 200 ms                                         |
| **Storage systems**            | Durability, availability, latency  | 99.999999999% (eleven nines) annual object durability; AWS S3's design target[^aws-s3-durability] |
| **Data pipelines**             | Freshness, correctness, throughput | Data arrives within 5 min of ingestion; 99.9% of records processed correctly     |
| **Scheduled jobs**             | Success rate, completion time      | 99% of daily jobs complete within their SLA window                               |

### Latency SLIs: ratios, not averages

Averages hide the worst-affected users — the same users who churn:

```text
Average latency: 100 ms
P50 (median):     50 ms
P95:             200 ms
P99:           2,000 ms   ← 1 in 100 users waiting 20× the average
```

Express a latency SLI as the ratio of fast-enough requests to total requests, not as a target on an average:

$$
\text{Latency SLI} = \frac{|\text{requests with latency} \leq \text{threshold}|}{|\text{total requests}|} \times 100\%
$$

Which percentile to watch (rules of thumb, not a standard):

- **P50** — typical user experience; track for regressions but rarely the right SLO target.
- **P95** — a common SLO target; the "typical worst case".
- **P99** — high-value transactions (checkout, login); catches tail latency that drives churn.
- **P99.9** — latency-sensitive systems (trading, ad bidding) where the long tail is the product.

> [!CAUTION]
> A high percentile needs volume. With 100 requests a day, P99 is decided by a single request. For low-traffic services use a coarser percentile, a longer window or synthetic probes; see [Low-traffic services](#low-traffic-services).

### What counts as a bad event

The ratio is only as honest as its classification, so write it down. The SRE Workbook's example availability SLI counts **5XX responses against the SLO and treats every other response as successful**.[^sre-workbook-implementing] That is a sensible default: a `404` for a mistyped URL or a `401` for an expired session is the service working correctly.

It is also where real failures hide. Decide explicitly about:

- **`429 Too Many Requests`**: fine if a client broke its quota, a failure if you are shedding load because you are short of capacity.
- **A sudden rise in `4xx`**: a deploy that breaks routing or authentication returns `404`s and `401`s that this SLI happily counts as success. Alert on the shift separately.
- **Client timeouts and abandoned requests**: the server may log success, or nothing, while the user saw a failure.
- **`200` with an error in the body**: count it as bad, or fix the status code.

### Where to measure

Closer to the user catches more kinds of failure, and costs more to instrument.

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart LR
    User(("User")) --> CDN["CDN / edge"] --> LB["Load balancer"] --> Svc["Service"] --> DB[("Database")]
    User -.->|"beacon"| RUM["Real User Monitoring"]
```

| Measurement point      | Sees                                          | Misses                              |
| :--------------------- | :-------------------------------------------- | :---------------------------------- |
| Client (RUM)           | The whole path, rendering and script errors   | Little, but the data is noisy       |
| CDN or edge            | Everything from the edge inwards              | The client and the last mile        |
| Load balancer          | Service errors, timeouts, unreachable backends | DNS, CDN and network problems      |
| Inside the service     | Application errors and processing time        | Requests that never arrived         |

Most teams start at the load balancer or in the service, because it is cheap, and add Real User Monitoring (RUM) for critical journeys once there is a baseline. RUM needs client instrumentation, reliable beacon delivery and bot filtering before you can trust it; see [client performance monitoring](./performance-monitoring-client.md).

## Defining SLOs

An SLO combines an SLI with a target and a compliance period:

```text
SLO = SLI ≥ target over compliance_period

Example: 99.9% of HTTP requests return 2xx in < 200 ms over a rolling 30-day window
```

### What each nine costs

Allowable downtime over 30 days collapses fast. This is plain arithmetic; the Art of SLOs handbook tabulates the same for 28-day, quarterly and yearly windows.[^art-of-slos] The right-hand column is a typical picture, not a requirement.

| Target  | Error budget | Downtime / 30 days | Engineering implications                                       |
| ------- | ------------ | ------------------ | -------------------------------------------------------------- |
| 99%     | 1%           | 7.2 hours          | Standard deployments, basic redundancy                         |
| 99.9%   | 0.1%         | ~43 minutes        | Blue-green deploys, automated rollback, on-call rotation       |
| 99.99%  | 0.01%        | ~4.3 minutes       | Multi-region active-active, chaos engineering, fast failover   |
| 99.999% | 0.001%       | ~26 seconds        | Extreme redundancy, dedicated reliability team, restricted release cadence |

Users rarely tell 99.99% from 99.999% apart, not least because their own network fails more often than that, yet the extra nine needs a different architecture and operating model.[^sre-book-slo] Do not pay for nines users cannot perceive.

Choosing a target:

1. **Anchor on historical data**. A target above what you achieve today is violated from day one, or forces a reliability project before the SLO can ship. A target far below it never tells you anything.
2. **Respect dependencies**. Your SLO cannot meaningfully exceed the SLOs of hard dependencies that have no fallback, redundancy, or cache. If your database commits to 99.9%, your service cannot honestly promise 99.99% — that extra nine is fiction the moment the database wobbles.
3. **Align with business value**. Premium / paid features may warrant tighter targets; experimental features may tolerate looser ones.
4. **Start conservative**. It is easier to tighten a target than to relax one once users have built expectations.

### Rolling or calendar windows

**Rolling windows** (for example, the last 30 days):

- Update continuously as new data enters and old data exits.
- Provide daily compliance measurements that align with user experience — a user does not "forget" an outage because the calendar flipped.
- Better for operational decision-making (release gates, deployment freezes).

**Calendar windows** (e.g., monthly):

- Reset at period boundaries; full error budget on day 1.
- Better for external SLA reporting and finance / billing cycles.
- Favor service providers — incidents on day 30 are "forgotten" on day 1.

Window length changes what a single outage can do. For a 99% SLO:

- 24-hour window: maximum 14.4 minutes of continuous downtime.
- 30-day window: maximum 7.2 hours of continuous downtime — concentrated incidents are absorbed by the budget.

Shorter windows force failures to be distributed; longer windows tolerate concentrated incidents.

A reasonable split: rolling windows for internal SLOs (operational decisions), calendar windows for external SLAs (contractual reporting). Many teams run both side by side, computed from the same SLI.

## Error budgets

The error budget is the complement of the SLO target:

$$
\text{Error budget} = 1 - \text{SLO target}
$$

For a 99.9% SLO the budget is 0.1% — explicit permission for 0.1% of events to fail without violating the objective.

### A budget you spend

Turn the percentage into a count and the conversation changes:

```text
SLO:                99.9%
Compliance period:  30 days
Request volume:     10,000,000 requests/day × 30 = 300,000,000 requests/window

Error budget = 0.001 × 300,000,000 = 300,000 allowable failed requests
```

That budget is a finite resource spent on:

- **Planned risk** — deployments, migrations, experiments, load tests.
- **Unplanned incidents** — outages, regressions, dependency failures.
- **Maintenance** — upgrades, configuration changes, schema migrations.

### Tracking consumption

Track consumption continuously, not just at window boundaries:

$$
\text{Budget consumed \%} = \frac{\text{failed events}}{\text{error budget}} \times 100\%
$$

Example consumption over a 30-day period (request-driven service, 99.9% SLO, 10M requests/day):

| Day | Daily failures    | Cumulative failures | Budget consumed |
| --- | ----------------- | ------------------- | --------------- |
| 1   | 500               | 500                 | 0.17%           |
| 5   | 200               | 1,500               | 0.50%           |
| 10  | 50,000 (incident) | 52,000              | 17.3%           |
| 15  | 300               | 54,000              | 18.0%           |
| 30  | 400               | 75,000              | 25.0%           |

At 25% consumption with 75% remaining, the team can keep shipping; the incident on day 10 was paid for from budget that existed for exactly that purpose.

## Burn rate

Burn rate measures how quickly the error budget is being consumed relative to the rate at which it would be exhausted exactly at the end of the window:[^sre-workbook-alerting]

$$
\text{Burn rate} = \frac{\text{observed error rate}}{\text{tolerable error rate}}, \quad \text{where tolerable error rate} = 1 - \text{SLO target}
$$

| Burn rate | Meaning                                                                  |
| --------- | ------------------------------------------------------------------------ |
| 1.0       | Consuming budget at exactly the planned rate; budget exhausts at window end |
| < 1.0     | Under-consuming; budget remains at window end                            |
| > 1.0     | Over-consuming; budget exhausts before window end                        |
| 14.4      | 2% of a 30-day budget gone in 1 hour; all of it in about 2 days         |

A worked example:

```text
SLO: 99.9%   →   tolerable error rate = 0.1%
Current error rate over the last 1 hour: 0.5%
Burn rate = 0.5% / 0.1% = 5.0

At burn rate 5.0, a 30-day budget exhausts in 30 / 5 = 6 days.
```

### Why not raw error rate

Burn rate normalizes across services with different SLO targets, so a single dashboard can compare them honestly:[^datadog-burn-rate]

| Service     | SLO    | Current error rate | Burn rate       |
| ----------- | ------ | ------------------ | --------------- |
| Payment API | 99.99% | 0.01%              | 1.0 (on target) |
| Search      | 99.9%  | 0.01%              | 0.1 (excellent) |
| Analytics   | 99%    | 0.5%               | 0.5 (healthy)   |

Raw error rate would suggest Payment API and Search are equally healthy. Burn rate reveals Payment API is at its limit while Search has 10× of headroom.

## Multi-window, multi-burn-rate alerting

Simple alerting falls into one of three traps:

- **Single short window** — temporary spikes trigger false alarms; alert fatigue.
- **Single long window** — slow degradation is detected long after the budget is gone.
- **Static error-rate threshold** — either too sensitive (constant noise) or too lenient (real incidents missed).

The SRE Workbook's recommendation is to combine several burn rates, each checked over a long and a short window. For a 99.9% SLO over 30 days it suggests two paging tiers and one ticket tier:[^sre-workbook-alerting]

| Severity | Long window | Short window | Burn rate | Budget consumed in long window |
| -------- | ----------- | ------------ | --------- | ------------------------------ |
| **Page** | 1 hour      | 5 minutes    | 14.4×     | 2%                             |
| **Page** | 6 hours     | 30 minutes   | 6×        | 5%                             |
| **Ticket** | 3 days    | 6 hours      | 1×        | 10%                            |

> [!IMPORTANT]
> Both 14.4× and 6× page someone. The ticket tier is the 1× / 3-day alert, which catches drift too slow to look like an incident but fast enough to eat the month's budget. It is easy to leave out, and should not be. As a rule of thumb, a ticket means someone fixes it during working hours, not overnight.

### Why two windows

Each alert fires only when **both** windows exceed the threshold:

```text
Page-fast fires IF:
  burn_rate(1h) > 14.4   AND   burn_rate(5m) > 14.4

Page-slow fires IF:
  burn_rate(6h) > 6      AND   burn_rate(30m) > 6

Ticket fires IF:
  burn_rate(3d) > 1      AND   burn_rate(6h) > 1
```

The long window stops a 30-second blip from waking anyone. The short window makes the alert resolve within minutes of recovery, although the long window stays elevated for hours.[^sre-workbook-alerting]

### Looser SLOs need different numbers

These thresholds suit SLOs around 99.9%.[^sre-workbook-alerting] At looser targets they stop making sense: at 90%, the error rate cannot exceed 100%, so the burn rate never exceeds 10 and the 14.4× page can never fire. Work backwards from how much budget you are willing to lose before someone is paged.

### Prometheus rules

The three tiers for a 99.9% SLO, assuming a counter `http_errors_total` that counts the bad events defined above:

```yaml title="slo-alerts.yaml"
# Page-fast: 2% of 30-day budget in 1 hour
- alert: ErrorBudgetBurnPageFast
  expr: |
    (
      sum(rate(http_errors_total[1h])) / sum(rate(http_requests_total[1h]))
    ) > 0.001 * 14.4
    and
    (
      sum(rate(http_errors_total[5m])) / sum(rate(http_requests_total[5m]))
    ) > 0.001 * 14.4
  labels:
    severity: page
  annotations:
    summary: "Fast burn: 14x error budget rate"

# Page-slow: 5% of 30-day budget in 6 hours
- alert: ErrorBudgetBurnPageSlow
  expr: |
    (
      sum(rate(http_errors_total[6h])) / sum(rate(http_requests_total[6h]))
    ) > 0.001 * 6
    and
    (
      sum(rate(http_errors_total[30m])) / sum(rate(http_requests_total[30m]))
    ) > 0.001 * 6
  labels:
    severity: page
  annotations:
    summary: "Slow burn: 6x error budget rate sustained"

# Ticket: 10% of 30-day budget in 3 days
- alert: ErrorBudgetBurnTicket
  expr: |
    (
      sum(rate(http_errors_total[3d])) / sum(rate(http_requests_total[3d]))
    ) > 0.001 * 1
    and
    (
      sum(rate(http_errors_total[6h])) / sum(rate(http_requests_total[6h]))
    ) > 0.001 * 1
  labels:
    severity: ticket
  annotations:
    summary: "Sustained budget drift: 10% consumed over 3 days"
```

There are no `for:` clauses, on purpose. The Workbook advises against them: they delay detection by the same amount however severe the incident, and the timer resets if the error rate dips briefly. The two windows already filter transients.[^sre-workbook-alerting]

## Error budget policies

A policy is what turns SLO numbers into decisions. While the budget is healthy, ship, take risks, deploy on Friday if you must. When it runs out, something has to change, and that something is best agreed while everyone is calm. Without a written policy each exhaustion becomes a negotiation under stress, usually won by whoever pushes hardest.[^sre-workbook-policy]

### A default to start from

Adapted from the SRE Workbook's example policy. The five-day postmortem deadline is an addition.[^sre-workbook-policy]

| Trigger                                                          | Response                                                                                          |
| :--------------------------------------------------------------- | :------------------------------------------------------------------------------------------------ |
| Budget for the preceding four weeks exceeded                     | Halt all changes and releases except P0 fixes and security patches until back within the SLO      |
| One incident consumes more than 20% of the budget (four weeks)   | Postmortem within 5 business days, with at least one P0 action item on the root cause             |
| One class of outage consumes more than 20% over a quarter        | A P0 item in the next quarter's plan                                                              |

```mermaid
%%{init: {'htmlLabels': false}}%%
flowchart TB
    Start(["Budget review"]) --> Q1{"Budget<br/>exhausted?"}
    Q1 -- "no" --> Ship["Keep shipping"]
    Q1 -- "yes" --> Q2{"Cause listed<br/>as an exception?"}
    Q2 -- "yes" --> Exempt["Features may continue<br/>document why"]
    Q2 -- "no" --> Halt["Freeze releases<br/>work on reliability"]
    Q2 -- "disputed" --> Decide["Escalate to the<br/>named decision maker"]
```

*The freeze decision. Postmortem and quarterly-planning rules apply separately, whatever the outcome.*

When a freeze starts, tell product and leadership straight away, so that roadmap commitments can be re-planned rather than quietly missed.

### Exceptions

Not all budget consumption is equal, and a policy should say so in advance. The Workbook's example lets feature work continue when the miss was caused by a company-wide network problem, by another team's service (if that team has frozen its own releases), by traffic outside the SLO's scope such as load or penetration tests, or by miscategorized errors that no user felt. It *requires* reliability work when a bug or procedural error in the service caused the miss, when a postmortem finds a hard dependency that could be softened, or when miscategorized errors have been hiding real failures.[^sre-workbook-policy]

Exempt or not, the failures still count against the SLO. The user experience was the same.

### Who decides

Three parties have to agree to the SLO and the policy before either means anything:[^sre-workbook-implementing]

1. **Product** agrees the target is good enough for users, and that missing it is worth engineering time.
2. **Development** agrees to act to reduce risk when the budget is gone, not negotiate around it.
3. **SRE or operations** agrees the target is defensible without heroics, toil or burnout.

Name who settles disagreements. In the Workbook's example it is the CTO.[^sre-workbook-policy] If the parties cannot agree to enforce the policy, the Workbook's advice is to go back and revise the SLIs and SLOs until they can.[^sre-workbook-implementing]

### Introducing one

The objections are predictable, so settle them in the policy:

| Objection                                | Answer                                                                                              |
| :--------------------------------------- | :-------------------------------------------------------------------------------------------------- |
| "A freeze will block an important launch" | Decide now who may grant an exception, and have each one recorded with its reason                  |
| "That outage was not our fault"          | List which causes are exempt; anything else goes to the decision maker                              |
| "The number is wrong"                    | Change it through review, not in the middle of an incident                                          |
| "This will be used to judge people"      | State that the policy is not a punishment, and keep SLOs out of performance reviews                 |

A practical way in: publish the SLO and budget for a while before the freeze rule takes effect, so the first argument is about the measurement rather than about a blocked release.

## Reviewing and changing SLOs

SLOs are not static. Review them on a cadence, and change them on evidence rather than post-incident emotion.

### Review cadence

**Quarterly** — assess SLO targets against actual performance:

- Is the target achievable? (Constant violation suggests it is too aggressive — or that reliability investment is overdue.)
- Is the target meaningful? (Never-violated suggests it is too lenient and the framework is decorative.)
- Has user expectation changed? (New competitors, new product surface area.)

**Annually** — business alignment review:

- Do SLOs reflect current product priorities?
- Has competitive pressure changed reliability requirements?
- Is reliability investment proportional to business value?

### When to change

**Tighten** when:

- The team consistently exceeds the target with margin.
- User feedback indicates higher expectations.
- Business criticality has increased (e.g., a previously experimental feature is now in the critical path).

**Relax** when:

- The target is unachievable with current architecture and the cost to reach it is disproportionate.
- A dependency's reliability constrains the achievable level (you cannot exceed your weakest critical dependency).
- The cost of additional nines exceeds the business value of having them.

**Change the measurement** when:

- The SLI no longer reflects user experience (e.g., the user journey now goes through a CDN that the service-side SLI cannot see).
- The architecture changed and the old measurement point is no longer the right one.
- New failure modes need coverage.

### Audit trail

Every SLO change deserves an entry in a change log so that future reviewers can reconstruct intent:

```markdown title="docs/slo-changes.md (illustrative)"
## SLO Change Log

### 2026-03-15: Payment API Availability

- **Previous**: 99.9% over 30-day rolling window
- **New**: 99.95% over 30-day rolling window
- **Justification**: 12 months of 99.97% actual performance; payment-flow criticality warrants tighter target.
- **Approved by**: [Product Owner], [Engineering Lead], [SRE Lead]
```

The audit trail is the antidote to the most common gaming pattern — quietly relaxing a target because the team is failing it — by making target changes visible and attributable.

## Failure modes of SLO programs

### Choosing badly

- **The "number of nines" problem** — setting 99.999% with no historical data or architectural support. Each nine costs exponentially more; unsupported targets create constant violation and team cynicism.
- **Measuring what's easy, not what matters** — starting from available metrics rather than user experience. CPU utilization is easy to measure but does not capture user-facing failures. Resist.
- **Too many SLOs** — more than ~5 SLOs per service dilutes focus. Teams cannot prioritize when everything is an SLO; pick the SLIs that map to the user's critical journeys.
- **Misaligned incentives** — SLOs created without product involvement become engineering metrics disconnected from business value.

### Low-traffic services

With little traffic, single failures swing everything. The Workbook's example: at 10 requests an hour, one failure is a 10% hourly error rate, which against a 99.9% SLO pages immediately and consumes 13.9% of the 30-day budget, since only seven failures are allowed in the window.[^sre-workbook-alerting] (By the formula above that is a burn rate of 100.)

Percentiles suffer the same way. This is how few requests sit above P99:

| Requests per day | Requests slower than P99 per day | Aggregation window to start with |
| ---------------- | -------------------------------- | -------------------------------- |
| 1,000            | 10                               | Weekly                           |
| 10,000           | 100                              | Daily                            |
| 1,000,000        | 10,000                           | Hourly                           |

The window column is a rule of thumb, not a standard: at the low end a handful of slow requests moves the number, so give it longer to average out. For low-traffic alerting, the Workbook recommends:[^sre-workbook-alerting]

1. **Synthetic monitoring** — augment real traffic with probes from independent locations to raise the signal frequency.
2. **Lower SLOs or longer windows** — if a handful of failures does not justify a page, set the target or alerting window to match the real user impact.
3. **Reducing the impact of a single failure** — client retries with backoff and jitter, or fallback paths that capture the request for later execution.
4. **Service consolidation** — combine SLIs across related microservices that share a failure domain (e.g., the same database) into a single higher-level SLO.

A common additional guard, not part of that chapter, is a minimum absolute error count (e.g., ≥10 failures) before alerting, so a single failed probe does not page.

> [!WARNING]
> If you have to use synthetic probes, mark them as a separate event class so you can audit them independently. Probes can fail for reasons unrelated to the service (probe network, monitoring deploy, expired credentials), so you may want the option to remove their failures from the budget calculation. Their successes can also mask errors that only real users hit.[^sre-workbook-alerting]

### Gaming

Common manipulations:

- **Adjusting targets during difficult periods** — the audit trail above is the structural defense.
- **Narrowing SLI scope to exclude problematic components** — peer review the SLI definition, not just the target.
- **Manipulating measurement to inflate compliance** — counting only health checks, excluding the slow endpoints, etc.

Prevention is structural, not motivational:

- Require stakeholder approval and an audit-trail entry for every SLO or SLI change.
- Cross-functional review of SLI definitions, not just targets.
- Never tie SLO performance to individual performance reviews — that is the single most reliable way to corrupt the numbers.

## References

- [Google SRE Book — Service Level Objectives](https://sre.google/sre-book/service-level-objectives/) — foundational definitions and philosophy.
- [Google SRE Workbook — Implementing SLOs](https://sre.google/workbook/implementing-slos/) — practical implementation guidance, SLI menu by service type.
- [Google SRE Workbook — Alerting on SLOs](https://sre.google/workbook/alerting-on-slos/) — multi-window multi-burn-rate alerting mathematics, three-tier table.
- [Google SRE Workbook — Error Budget Policy](https://sre.google/workbook/error-budget-policy/) — policy framework, governance, and a reusable example.
- [The Art of SLOs — Participant Handbook (Google SRE)](https://sre.google/static/pdf/art-of-slos-handbook-a4.pdf) — workshop handbook with the canonical SLI formula and outage-math tables.
- [Google Cloud — SRE fundamentals: SLI vs SLO vs SLA](https://cloud.google.com/blog/products/devops-sre/sre-fundamentals-sli-vs-slo-vs-sla) — concise framing of the three terms and how SLOs sit tighter than SLAs.
- [AWS — S3 Data Protection (durability)](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DataDurability.html) — canonical eleven-nines durability example for storage SLIs.
- [Google Cloud — SLO Monitoring](https://cloud.google.com/stackdriver/docs/solutions/slo-monitoring) — cloud-native SLO implementation reference.
- [Datadog — Burn rate is a better error rate](https://www.datadoghq.com/blog/burn-rate-is-better-error-rate/) — burn rate vs. raw error rate framing for cross-service dashboards.

[^sre-book-slo]: Google SRE Book, ["Service Level Objectives"](https://sre.google/sre-book/service-level-objectives/) — the chapter that formally introduces SLIs, SLOs, and the principle that 100% is rarely the right reliability target.
[^sre-workbook-alerting]: Google SRE Workbook, ["Alerting on SLOs"](https://sre.google/workbook/alerting-on-slos/) — multi-window multi-burn-rate alerting, the three-tier "Recommended parameters for a 99.9% SLO alerting configuration" table (Table 5-8 in the published edition), and guidance on low-traffic services.
[^sre-workbook-policy]: Google SRE Workbook, ["Error Budget Policy"](https://sre.google/workbook/error-budget-policy/) — example policy with thresholds, escalation, and governance.
[^sre-workbook-implementing]: Google SRE Workbook, ["Implementing SLOs"](https://sre.google/workbook/implementing-slos/) — SLI types by component, the 5XX classification example and stakeholder agreement.
[^art-of-slos]: Google SRE, [Art of SLOs participant handbook](https://sre.google/static/pdf/art-of-slos-handbook-a4.pdf) — canonical "good events / valid events" SLI formula, outage-math tables for the nines.
[^aws-s3-durability]: AWS Documentation, [Data protection in Amazon S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/DataDurability.html) — Standard storage class is designed for 99.999999999% (eleven nines) durability across ≥3 Availability Zones.
[^google-cloud-slos]: Google Cloud, [SRE fundamentals: SLI vs SLO vs SLA](https://cloud.google.com/blog/products/devops-sre/sre-fundamentals-sli-vs-slo-vs-sla) — explicit framing that SLOs should be tighter than SLAs, with internal headroom.
[^datadog-burn-rate]: Datadog Engineering, [Burn rate is a better error rate](https://www.datadoghq.com/blog/burn-rate-is-better-error-rate/) — practical framing of burn rate as a normalizing metric across services with different SLO targets.
