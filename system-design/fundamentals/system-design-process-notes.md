---
title: System Design Process Notes
description: "A working checklist for readying a system for heavy traffic: audits, change freezes, graceful degradation, retries, cache TTLs, panic modes, multi-CDN and load generation."
date: 2025-01-20
lastVerified: 2027-01-02
tags: ["system-design", fundamentals]
---
# System Design Process Notes

A working checklist for getting a web system through a traffic peak you can see coming: a sale, a launch, a big broadcast. The theme is to find the weak points early, stop moving things, and decide in advance what to give up when something breaks.

## Audit every service

Each team audits its own services, and every external partner gets audited too. A dependency you do not run can still take you down.

For each dependency, write down:

| Question | Why it matters |
| :--- | :--- |
| What is its capacity or rate limit? | Your peak becomes their peak |
| What timeout and retry policy do we use? | Defaults are often far too generous |
| What happens to the user when it is slow or down? | "Slow" is usually worse than "down" |
| What is the fallback? | Cached data, a static default, or hiding the feature |
| Who do we call? | Finding out during the incident is too late |

Google's SRE book has a [launch checklist](https://sre.google/sre-book/reliable-product-launches/) that is a good source of further questions.

## Freeze changes

Change control sets a window before and during the event in which code, configuration and infrastructure do not change. Audits and fixes land before the freeze starts.

Decide ahead of time who can approve an exception, and keep the paths you will need during an incident (rollback, feature flags, capacity changes) outside the freeze.

## Audit the front end

- **Feature flags:** put ordinary features, not only new ones, behind flags so they can be switched off. Check that the "off" state actually works.
- **Network simulation:** [Charles Proxy](https://www.charlesproxy.com/documentation/proxying/throttling/) can throttle bandwidth and add latency. Its [Map Local](https://www.charlesproxy.com/documentation/tools/map-local/) and [Rewrite](https://www.charlesproxy.com/documentation/tools/rewrite/) tools can replace responses or change status codes.
- **Simulate failures:** for every API the page calls, make it slow, make it fail and return an empty or malformed body. Note what the user sees. A blank page because a recommendation call failed is a bug you can fix today.

## Plan for failure

### Graceful degradation

Rank features before the event, so that nobody has to argue about it during one.

| Tier | Example on a shop | Under stress |
| :--- | :--- | :--- |
| Must work | Product page, cart, checkout | Protect with capacity and priority |
| Nice to have | Recommendations, reviews, personalisation | Serve cached or generic content |
| Can wait | Analytics processing, emails, reports | Queue or pause |

Turning work away early is part of this: [load shedding](https://aws.amazon.com/builders-library/using-load-shedding-to-avoid-overload/) keeps a server doing useful work when demand exceeds capacity.

### Retries with exponential backoff

- **Exponential growth:** the delay between attempts doubles (1, 2, 4, 8 seconds).
- **Jitter:** delays are randomised so that clients do not retry in step and create a thundering herd.
- **Limit:** cap the number of attempts or the total time spent waiting.

```python
import random
import time

def exponential_backoff_retry(operation, max_retries=5, base_delay=1, max_delay=32):
    for attempt in range(max_retries):
        try:
            return operation()
        except (ConnectionError, TimeoutError):  # retry transient errors only
            if attempt == max_retries - 1:
                raise
            delay = min(base_delay * (2 ** attempt), max_delay)
            time.sleep(random.uniform(0, delay))  # "full jitter"
```

Full jitter picks a random delay between zero and the exponential value. AWS's [simulation of backoff strategies](https://aws.amazon.com/blogs/architecture/exponential-backoff-and-jitter/) shows why spreading retries out this much helps.

Backoff does not make retries safe by itself:

- Retry only operations that are idempotent, or that carry an idempotency key.
- Retry at **one layer**. Three layers that each try three times turn one request into 27 at the bottom.
- Give each client a **retry budget**, so retries stay a small fraction of traffic when everything is failing. See [Addressing Cascading Failures](https://sre.google/sre-book/addressing-cascading-failures/).

### Longer cache TTLs

Ask, per cached object: can the TTL go up for the duration of the event? A longer TTL means fewer origin requests in exchange for staler data.

HTTP also has `stale-while-revalidate` and `stale-if-error` ([RFC 5861](https://www.rfc-editor.org/rfc/rfc5861.html)), which let a cache serve an old copy while it refreshes or while the origin is failing. Check that your CDN honours them.

### Panic modes

A panic mode is a prepared switch that trades freshness and features for survival.

- Take a **snapshot** of what each system would serve: home page, category pages, configuration, key API responses.
- Put the snapshots in **static storage** behind the CDN, independent of the systems they replace.
- Make the switch a single, tested action, and define who can flip it and when.

```mermaid
flowchart LR
    N["Normal:<br/>live responses"] -->|"rising errors or latency"| D["Degraded:<br/>optional features off"]
    D -->|"origin cannot cope"| P["Panic:<br/>snapshots from static storage"]
    P -->|"origin healthy"| D
    D -->|"stable"| N
```

A snapshot goes stale, so refresh it on a schedule and make sure anything personal or price-sensitive is either excluded or handled separately.

## Scale down in steps

After the peak, remove capacity as a ladder, not a cliff. Drop one step, watch latency, errors and cache hit ratio for a while, then take the next. Traffic often has a second wave, and scaling back up takes longer than you would like with cold caches.

## Multi-CDN optimiser and cache offload

With more than one CDN, an optimiser steers traffic between them by health, performance or cost, and can move away from one that is struggling.

Watch **cache offload**, the share of requests or bytes the CDN serves without going to the origin. Splitting traffic across CDNs splits their caches as well, so offload can fall and origin load can rise. Check what a full failover to the other CDN does to the origin while its cache is cold.

## Load generation

Load tests need generators that are bigger than you expect, and more than one of them: large compute-optimised machines, outside the system under test.

- Watch the generator's CPU, memory, network bandwidth and open connections. A saturated generator looks exactly like a slow server. k6's guide to [running large tests](https://grafana.com/docs/k6/latest/testing-guides/running-large-tests/) lists the operating system limits to raise.
- Prefer an **open model**, where requests arrive at a set rate regardless of how fast the system answers. In a closed model, a slow system receives less load, which [hides the problem](https://grafana.com/docs/k6/latest/using-k6/scenarios/concepts/open-vs-closed/) (coordinated omission).
- Test the failure plans too: flip the flags and enter panic mode while the load is running.
