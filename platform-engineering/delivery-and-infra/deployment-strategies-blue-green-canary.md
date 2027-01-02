---
title: "Deployment Strategies: Blue-Green, Canary, and Rolling"
description: "Architectural trade-offs between blue-green, canary, and rolling deployments, covering traffic shifting mechanics, database migration coordination, automated rollback criteria, and operational failure modes encountered during incident response."
date: 2026-04-18
lastVerified: 2027-01-02
tags: ["platform-engineering", devops, infrastructure, cicd, "reliability-engineering", migrations]
---
# Deployment Strategies: Blue-Green, Canary, and Rolling

Production deployment strategies for balancing release velocity against blast radius. Covers the architectural trade-offs between blue-green, canary, and rolling deployments—with specific focus on traffic shifting mechanics, database migration coordination, automated rollback criteria, and operational failure modes that senior engineers encounter during incident response.

```mermaid
%% Diagram: Deployment strategy landscape — strategies connect to traffic management and data-layer concerns
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Strategies["Deployment Strategies"]
        direction TB
        BG["Blue-Green<br/>Instant switch<br/>2x infrastructure"]
        C["Canary<br/>Gradual traffic shift<br/>Metrics-gated"]
        R["Rolling<br/>Pod-by-pod replacement<br/>Native K8s"]
    end

    subgraph Controls["Release Controls"]
        FF["Feature Flags"]
        TM["Traffic Management"]
        AR["Automated Rollback"]
    end

    subgraph Data["Data Layer"]
        EC["Expand-Contract<br/>Schema Migration"]
        DW["Dual-Write<br/>Synchronization"]
    end

    BG --> TM
    C --> TM
    R --> TM
    TM --> FF
    TM --> AR
    BG --> EC
    C --> EC
    EC --> DW
```

*Each deployment strategy meets the user through traffic management and is constrained by data-layer compatibility. Blue-green and canary require explicit schema-migration coordination; rolling updates assume old and new versions are mutually compatible.*
## Strategy taxonomy

Before comparing trade-offs, fix the vocabulary. Practitioners conflate at least seven distinct patterns; the rest of this note uses these definitions.

| Pattern                     | Mechanism                                                                          | User exposure on bad version            | Rollback unit          |
| :-------------------------- | :--------------------------------------------------------------------------------- | :-------------------------------------- | :--------------------- |
| **Recreate**                | Stop old, start new                                                                | 100% after downtime window              | Redeploy old           |
| **Rolling update**          | Replace pods incrementally (Kubernetes default)                                    | Grows linearly during rollout           | Reverse rolling update |
| **Blue-Green**              | Two parallel environments, atomic router switch                                    | 100% after switch (0% before)           | Flip router back       |
| **Canary**                  | Small percentage of real traffic to new version, gated on metrics                  | Bounded to canary share (e.g. 1–25%)    | Stop traffic shift     |
| **Shadow / mirrored**       | Edge proxy or mesh duplicates requests to candidate; response discarded            | None (response not returned)            | Disable mirror policy  |
| **Dark launch**             | Code is in production but the user-visible path is gated by a flag                 | None (flag off) until enable            | Toggle flag off        |
| **Feature-flagged release** | Deployed code's user-visible behavior is conditional on a runtime flag             | Bounded by flag's targeting rule        | Toggle flag off        |

Shadow and dark launch are often conflated; the practical difference is where the new code runs and what happens to its output. Shadow traffic is request _mirroring_ at the proxy/mesh — Envoy's `request_mirror_policies` is the canonical primitive, and Google's CRE team calls the response-discarded variant a "[dark launch](https://cloud.google.com/blog/products/gcp/cre-life-lessons-what-is-a-dark-launch-and-what-does-it-do-for-me)". Dark launch in the feature-flag sense is application-layer: the new code runs inline but is gated behind a flag. Both leave user experience unchanged; only one duplicates load on the candidate.

```mermaid
%% Diagram: Shadow traffic vs dark launch — the response path is what differs
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Shadow["Shadow / mirrored traffic"]
        direction LR
        UserS["User"] --> EdgeS["Edge proxy / mesh<br/>request_mirror_policies"]
        EdgeS --> ProdS["Stable backend"]
        EdgeS -. mirror .-> ShadowS["Candidate backend<br/>response discarded"]
        ProdS --> UserS
    end

    subgraph Dark["Dark launch (feature-flag gated)"]
        direction LR
        UserD["User"] --> AppD["App with new code path<br/>flag OFF for users"]
        AppD --> NewD["New code path<br/>logs metrics, no UI change"]
        AppD --> UserD
    end
```

*Shadow traffic mirrors requests at the edge proxy and discards the candidate's response. Dark launch runs the new code path inline but keeps the user-visible behavior gated behind an off flag.*
## Mental model: blast radius, rollback, cost

Strategy selection reduces to three variables: **blast radius** (percentage of users exposed to failures), **rollback speed** (time to restore previous behavior), and **infrastructure cost** (resource overhead during deployment). A fourth variable, **operational complexity**, decides whether your team can actually run the strategy on a Tuesday at 4 p.m.

| Strategy                | Blast radius             | Rollback speed            | Infrastructure cost          | Complexity |
| :---------------------- | :----------------------- | :------------------------ | :--------------------------- | :--------- |
| **Recreate**            | 100% (with downtime)     | Slow (redeploy old)       | 1x (no parallel)             | Low        |
| **Rolling**             | Growing (during rollout) | Slow (reverse rollout)    | Minimal (surge capacity)     | Low        |
| **Blue-Green**          | 100% (after cutover)     | Instant (traffic switch)  | 2x (parallel environments)   | Moderate   |
| **Canary**              | Configurable (1–100%)    | Fast (stop traffic shift) | Minimal (small canary fleet) | High       |
| **Shadow / dark**       | None (no user impact)    | N/A (no user surface)     | Variable (replay overhead)   | High       |
| **Feature-flagged**     | Bounded by flag rule     | Milliseconds (toggle)     | Minimal                      | Moderate   |

**Key architectural insight**: The choice isn't which strategy is "best" — it's which failure mode is acceptable. Blue-green trades cost for instant rollback. Canary trades complexity for controlled exposure. Rolling trades rollback speed for simplicity. Recreate trades availability for everything else.

## Deployment vs release

The most useful lens here is Charity Majors' framing — first published as ["Deploys Are The Wrong Way To Change User Experience"](https://charity.wtf/p/deploys-are-the-wrong-way-to-change-user-experience) on the Honeycomb blog in 2023:

- A **deploy** is an engineering event: building, testing, and rolling out a new artifact to production. Deploys should be small, frequent, and ideally invisible to users.
- A **release** is a product event: the moment a user-visible behavior changes. Releases should be timed, targeted, and reversible without a redeploy.

Confusing the two is what makes "deploy on Friday" terrifying. Decoupling them — usually with a feature flag — turns rollback from a 3-hour rebuild into a millisecond toggle and lets a product manager run the launch instead of a release engineer. Every deployment strategy here should be evaluated against whether it preserves this decoupling: blue-green and canary control the **deploy** side, feature flags control the **release** side, and the strongest pipelines combine both.

> [!IMPORTANT]
> Almost every "instant rollback" promise from blue-green or canary tooling assumes the schema is backward-compatible **and** the user-visible behavior change is flag-gated. Strip either property and rollback silently degrades to redeploy-old-binary, which can take hours.

## Blue-Green Deployments

Blue-green deployment maintains two identical production environments. At any time, one ("blue") serves traffic while the other ("green") is idle or receiving the new release. Deployment completes with an atomic traffic switch.

### Architecture and Traffic Switching

The core requirement: a routing layer that can instantly redirect 100% of traffic between environments. Implementation options:

| Routing Method    | Switch Speed                 | Complexity | Use Case                      |
| ----------------- | ---------------------------- | ---------- | ----------------------------- |
| **Load balancer** | Seconds                      | Low        | AWS ALB/NLB target group swap |
| **DNS**           | Minutes (TTL-dependent)      | Low        | Global traffic management     |
| **Service mesh**  | Seconds                      | High       | Kubernetes with Istio/Linkerd |
| **CDN origin**    | Minutes (cache invalidation) | Moderate   | Static sites, CloudFront      |

**Why atomic switching matters**: Partial deployments create version skew—users might receive HTML from v2 but JavaScript from v1. Blue-green removes this server-side mixing because new requests hit one environment or the other. It does not remove client-side skew: a browser that loaded v1 HTML before the switch can still request v1 assets afterwards, so keep the old hashed assets available.

```mermaid
%% Diagram: Blue-green deployment sequence — atomic switch after health checks pass
%% Type: sequence
%%{init: {'htmlLabels': false}}%%
sequenceDiagram
    participant LB as Load Balancer
    participant Blue as Blue Environment
    participant Green as Green Environment
    participant Users

    Note over Blue: Currently serving traffic
    Users->>LB: Request
    LB->>Blue: Route to Blue
    Blue-->>Users: Response (v1)

    Note over Green: Deploy v2
    Green->>Green: Health checks pass

    Note over LB: Atomic switch
    LB->>LB: Update target group

    Users->>LB: Request
    LB->>Green: Route to Green
    Green-->>Users: Response (v2)

    Note over Blue: Available for rollback
```

*Blue-green sequence: green is fully provisioned and validated before the load balancer flips target groups. Blue stays warm so rollback is the same atomic operation in reverse.*
### AWS Implementation

Amazon ECS has [built-in blue/green](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-blue-green.html) deployments, plus [built-in linear and canary](https://aws.amazon.com/about-aws/whats-new/2025/10/amazon-ecs-built-in-linear-canary-deployments) strategies since October 2025, and AWS now recommends the built-in option over CodeDeploy. The CodeDeploy route is still supported; its traffic shifting options, from the [CodeDeploy blue/green documentation](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-bluegreen.html):

| Configuration                                       | Behavior                     |
| --------------------------------------------------- | ---------------------------- |
| `CodeDeployDefault.ECSAllAtOnce`                    | Immediate 100% switch        |
| `CodeDeployDefault.ECSLinear10PercentEvery1Minutes` | 10% increments every minute  |
| `CodeDeployDefault.ECSCanary10Percent5Minutes`      | 10% for 5 minutes, then 100% |

**Requirements**: Application Load Balancer (ALB) or Network Load Balancer (NLB) with two target groups. CodeDeploy manages the target group weights. With an NLB, only `CodeDeployDefault.ECSAllAtOnce` is supported.

```yaml title="appspec.yml" collapse={1-3}
# AWS CodeDeploy AppSpec for ECS blue-green deployment
# Defines task definition, container, and traffic routing configuration

version: 0.0
Resources:
  - TargetService:
      Type: AWS::ECS::Service
      Properties:
        TaskDefinition: "arn:aws:ecs:us-east-1:111122223333:task-definition/my-task:2"
        LoadBalancerInfo:
          ContainerName: "my-container"
          ContainerPort: 8080
```

### Kubernetes Implementation

Kubernetes doesn't provide native blue-green. Implementation requires managing two Deployments and switching Service selectors:

```yaml title="blue-green-service.yaml" collapse={1-5}
# Service selector determines which Deployment receives traffic
# Switch between blue and green by updating the 'version' label
# Requires manual or scripted selector update for traffic switch

apiVersion: v1
kind: Service
metadata:
  name: my-app
spec:
  selector:
    app: my-app
    version: blue # Change to 'green' for switch
  ports:
    - port: 80
      targetPort: 8080
```

**Operational pattern**:

1. Deploy green Deployment with `version: green` label
2. Verify green pods pass readiness probes
3. Update Service selector from `version: blue` to `version: green`
4. Keep blue Deployment for rollback window
5. Delete blue Deployment after confidence period

### Trade-offs and Failure Modes

**Cost**: 2x infrastructure during deployment window. For stateless services, this is the primary overhead. For stateful services with dedicated databases, costs compound.

**Session handling**: In-flight requests during switch may fail. Mitigations:

- Connection draining: ALB target groups wait for existing connections to complete via [`deregistration_delay.timeout_seconds`](https://docs.aws.amazon.com/elasticloadbalancing/latest/application/edit-target-group-attributes.html) (default 300 s, configurable 0–3600 s). Tune it down for short-RTT services or up for long-running connections.
- Session affinity: Sticky sessions prevent mid-session switches but complicate rollback because a sticky cookie may keep users pinned to the old environment.
- Stateless design: Store session state externally (Redis, DynamoDB, JWT). Removes the constraint entirely and is the only option that scales cleanly to canary and rolling.

**Database schema compatibility**: The critical constraint. If green requires schema changes incompatible with blue, rollback becomes impossible without data loss. See [Database Migration Coordination](#database-migration-coordination).

**Failure detection gap**: Blue-green exposes 100% of users immediately. If monitoring doesn't detect issues within minutes, all users experience the failure. Canary addresses this by limiting initial exposure.

## Canary Deployments

Canary deployment routes a small percentage of traffic to the new version while the majority continues hitting the stable version. Traffic shifts gradually based on metrics thresholds, with automatic rollback if metrics degrade.

The term originates from coal mining: canaries detected toxic gases before miners were affected. In deployment, the canary cohort detects issues before full rollout.

### Progressive Traffic Shifting

Traffic moves through predefined stages, for example 1%, 5%, 25%, 50% and 100%, with a metric gate of ten minutes or more after each step.

**Stage duration** balances detection speed against deployment velocity. Too short: insufficient data for statistical significance. Too long: slow releases.

Netflix [describes manual canary analysis](https://netflixtechblog.com/automated-canary-analysis-at-netflix-with-kayenta-3260bc7acc69) (hours of staring at graphs and logs) as neither scalable nor reliable, and [Google SRE Workbook Chapter 16](https://sre.google/workbook/canarying-releases/) frames canary evaluation as a comparison of canary metrics against a control. Automate that comparison.

```mermaid
%% Diagram: Canary progression with metric gates between weight steps
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    D[Deploy canary] --> W1[1% traffic]
    W1 --> E1{Metrics OK?}
    E1 -->|Yes| W2[5% traffic]
    E1 -->|No| RB[Rollback]
    W2 --> E2{Metrics OK?}
    E2 -->|Yes| W3[25% traffic]
    E2 -->|No| RB
    W3 --> E3{Metrics OK?}
    E3 -->|Yes| W4[50% traffic]
    E3 -->|No| RB
    W4 --> E4{Metrics OK?}
    E4 -->|Yes| FULL[100% traffic]
    E4 -->|No| RB
    FULL --> DONE[Promote]
    RB --> STABLE[Stable version]
```

*Canary progression with metric gates: every stage waits long enough to accumulate statistically meaningful samples, then either promotes or rolls the canary back to stable.*
### Metrics-Driven Release Gates

Effective canary analysis requires comparing canary cohort metrics against baseline (stable version) metrics, not absolute thresholds.

**Core metrics** (RED method):

- **Rate**: Request throughput—anomalies indicate routing issues or capacity problems
- **Errors**: Error rate comparison—canary error rate > baseline + threshold triggers rollback
- **Duration**: Latency percentiles (p50, p90, p99)—degradation indicates performance regression

**Threshold configuration example**:

| Metric      | Baseline | Canary Threshold | Action             |
| ----------- | -------- | ---------------- | ------------------ |
| Error rate  | 0.1%     | > 0.5%           | Rollback           |
| p99 latency | 200ms    | > 300ms          | Rollback           |
| p50 latency | 50ms     | > 75ms           | Pause, investigate |

**Statistical significance**: [Google Cloud's joint guidance with Waze](https://cloud.google.com/blog/products/devops-sre/canary-analysis-lessons-learned-and-best-practices-from-google-and-waze) — formalised in [Spinnaker's Kayenta best practices](https://spinnaker.io/docs/guides/user/canary/best-practices/) — recommends a minimum of 50 time-series data points per metric per canary run for the analysis to be statistically meaningful. Spinnaker's suggested starting `marginal` / `pass` thresholds are 75 and 95, with a canary lifetime of 3 hours split across three 1-hour runs. These are time-series points, not requests: at one point per minute a run needs at least 50 minutes, however much traffic the canary receives. Slow-burn issues like memory leaks or connection-pool exhaustion also need hours to manifest. Plan for a multi-stage canary that lasts hours, not minutes.

The same doc treats threshold tuning as iterative. Too strict causes false positives (unnecessary rollbacks); too loose misses real issues. When uncertain, err on the conservative side.

### Kayenta-style automated canary analysis

Netflix's [Kayenta](https://netflixtechblog.com/automated-canary-analysis-at-netflix-with-kayenta-3260bc7acc69) — open-sourced jointly with Google in 2018 and now the canary judge inside Spinnaker — is the canonical implementation of automated canary analysis (ACA). Two design choices in Kayenta have become industry defaults:

1. **Three clusters, not two.** Production runs the stable version at full scale. A separate **baseline** cluster is spun up on the same code as production but at the canary's size, and a **canary** cluster runs the candidate. Comparing canary-vs-baseline (instead of canary-vs-production) controls for cache warm-up, heap size, and the long-tail effects of long-running processes; the [Spinnaker best-practices doc](https://spinnaker.io/docs/guides/user/canary/best-practices/) gives the same advice.
2. **Mann-Whitney U judgment.** Each metric is classified `Pass`, `High`, or `Low` using the Mann-Whitney U test at 98% confidence; the canary's score is the ratio of `Pass` metrics. Spinnaker aborts as soon as a run scores below `marginal`, and promotes only if the final run scores at least `pass`.

```mermaid
%% Diagram: Kayenta-style automated canary analysis (ACA) loop
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    LB["Load balancer<br/>traffic split"]
    subgraph Clusters["Three clusters serving the same traffic"]
        direction TB
        Prod["Production cluster<br/>vN, majority traffic"]
        Base["Baseline cluster<br/>vN, small slice"]
        Can["Canary cluster<br/>vN+1, small slice"]
    end
    Metrics["Time-series store<br/>Atlas / Prometheus / Datadog"]
    Judge["Kayenta judge<br/>Mann-Whitney U, 98% CI"]
    Score["Score 0-100<br/>marginal 75 / pass 95"]
    Promote["Promote rollout"]
    Rollback["Abort + rollback"]

    LB --> Prod
    LB --> Base
    LB --> Can
    Prod --> Metrics
    Base --> Metrics
    Can --> Metrics
    Metrics --> Judge
    Judge --> Score
    Score -->|score >= pass| Promote
    Score -->|score < marginal| Rollback
```

*Kayenta-style ACA loop: production, baseline, and canary clusters all serve the same traffic at different shares; their metrics are compared by a Mann-Whitney judge whose 0–100 score drives promotion or rollback.*
> [!TIP]
> If false positives haunt you, run an "AA analysis" — point the canary judge at two slices of the **same** version and confirm the score sits at 100. A noisy AA result means your metrics, not your candidate, are the problem.

### Kubernetes Implementation with Argo Rollouts

[Argo Rollouts](https://argo-rollouts.readthedocs.io/en/stable/) extends Kubernetes Deployments with canary and blue-green strategies, including automated analysis.

```yaml title="canary-rollout.yaml" collapse={1-5}
# Argo Rollouts canary configuration with progressive traffic shifting
# Analysis runs starting at step 2 to evaluate metrics before each promotion
# Requires AnalysisTemplate for Prometheus metric evaluation

apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: my-app
spec:
  replicas: 10
  strategy:
    canary:
      steps:
        - setWeight: 5
        - pause: { duration: 10m }
        - setWeight: 20
        - pause: { duration: 10m }
        - setWeight: 50
        - pause: { duration: 10m }
        - setWeight: 80
        - pause: { duration: 10m }
      analysis:
        templates:
          - templateName: success-rate
        startingStep: 2
        args:
          - name: service-name
            value: my-app
```

**AnalysisTemplate** with Prometheus:

```yaml title="analysis-template.yaml" collapse={1-4}
# Prometheus-based analysis template for canary success rate
# Queries error rate and compares against threshold
# failureLimit: 3 allows transient failures before rollback

apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: success-rate
spec:
  args:
    - name: service-name
  metrics:
    - name: success-rate
      successCondition: result[0] >= 0.95
      failureLimit: 3
      interval: 60s
      provider:
        prometheus:
          address: http://prometheus:9090
          query: |
            sum(rate(http_requests_total{status!~"5.*",app="{{args.service-name}}"}[5m])) /
            sum(rate(http_requests_total{app="{{args.service-name}}"}[5m]))
```

### Service Mesh Traffic Splitting

Istio provides fine-grained traffic control via [VirtualService](https://istio.io/latest/docs/reference/config/networking/virtual-service/). The `networking.istio.io/v1` API was promoted to stable in [Istio 1.22](https://istio.io/latest/blog/2024/v1-apis/) and is now preferred over the older `v1beta1`:

```yaml title="istio-canary.yaml" collapse={1-4}
# Istio VirtualService for canary traffic splitting
# Routes 90% to stable, 10% to canary based on subset labels
# Requires a DestinationRule defining stable/canary subsets

apiVersion: networking.istio.io/v1
kind: VirtualService
metadata:
  name: my-app
spec:
  hosts:
    - my-app
  http:
    - route:
        - destination:
            host: my-app
            subset: stable
          weight: 90
        - destination:
            host: my-app
            subset: canary
          weight: 10
```

**Flagger** automates canary progression with Istio, Linkerd, or NGINX:

- Creates a `-primary` copy of your target Deployment to serve stable traffic; the target itself acts as the canary
- Manages VirtualService weights automatically
- Monitors Prometheus metrics for promotion/rollback decisions
- Supports webhooks for custom validation

### Trade-offs and Failure Modes

**Complexity**: Canary requires traffic splitting infrastructure (service mesh, ingress controller with weighted routing), metrics collection, and analysis automation. Blue-green is simpler.

**Consistent user experience**: Without session affinity, a user might hit canary on one request and stable on the next. For stateless APIs, this is acceptable. For stateful interactions (multi-step forms, shopping carts), implement sticky routing based on a hash of the user ID.

**Metric lag**: Some issues (memory leaks, connection pool exhaustion) take hours to manifest. Fast canary progression may promote before slow-burn issues appear. Mitigation: extend observation windows for critical releases, monitor resource metrics alongside request metrics.

**Insufficient traffic**: Low-traffic services may not generate enough requests during canary stages for statistical significance. Solutions:

- Extend stage durations
- Use synthetic traffic for baseline
- Accept higher uncertainty with manual review gates

## Rolling Updates

Rolling updates replace pods incrementally: terminate old pods and start new pods in controlled batches. Kubernetes Deployments use rolling updates by default.

### Kubernetes Rolling Update Mechanics

Two parameters control rollout pace:

| Parameter        | Description                      | Default | Effect                                    |
| ---------------- | -------------------------------- | ------- | ----------------------------------------- |
| `maxSurge`       | Max pods above desired count     | 25%     | Higher = faster rollout, more resources   |
| `maxUnavailable` | Max pods that can be unavailable | 25%     | Higher = faster rollout, reduced capacity |

**Configuration examples**:

```yaml title="rolling-update-configs.yaml"
# Conservative: no capacity loss, requires surge resources
spec:
  strategy:
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0

# Aggressive: faster rollout, temporary capacity reduction
spec:
  strategy:
    rollingUpdate:
      maxSurge: 50%
      maxUnavailable: 25%
```

**Rollout sequence** with `maxSurge: 1, maxUnavailable: 0` (10 replicas):

1. Create 1 new pod (11 total)
2. Wait for new pod readiness
3. Terminate 1 old pod (10 total)
4. Repeat until all pods updated

### Readiness Probes and Failure Detection

Kubernetes uses probes to determine pod health:

| Probe Type    | Purpose                    | Failure Action                     |
| ------------- | -------------------------- | ---------------------------------- |
| **Readiness** | Can pod receive traffic?   | Remove from Service endpoints      |
| **Liveness**  | Should pod be restarted?   | Kill and restart container         |
| **Startup**   | Has pod finished starting? | Disable other probes until success |

**Critical for rolling updates**: Readiness probe failures prevent traffic routing to unhealthy new pods and stall the rollout once the `maxSurge` / `maxUnavailable` budget is used up; after `progressDeadlineSeconds` (default 600 s) the Deployment is reported as failed, but it is not rolled back automatically. A pod that passes readiness but has application-level issues (returning errors, slow responses) will receive traffic.

```yaml title="probe-config.yaml" collapse={1-3}
# Readiness probe configuration for rolling update safety
# One success marks the pod ready; three consecutive failures mark it unready

spec:
  containers:
    - name: app
      readinessProbe:
        httpGet:
          path: /health
          port: 8080
        initialDelaySeconds: 5
        periodSeconds: 5
        successThreshold: 1
        failureThreshold: 3
      livenessProbe:
        httpGet:
          path: /health
          port: 8080
        initialDelaySeconds: 15
        periodSeconds: 10
        failureThreshold: 3
```

### Manual Rollback

Kubernetes maintains revision history for Deployments:

```bash
# Check rollout status
kubectl rollout status deployment/my-app

# View revision history
kubectl rollout history deployment/my-app

# Rollback to previous revision
kubectl rollout undo deployment/my-app

# Rollback to specific revision
kubectl rollout undo deployment/my-app --to-revision=2

# Pause rollout mid-progress
kubectl rollout pause deployment/my-app
```

**Limitation**: Native Kubernetes does not support automated metric-based rollback. If pods pass probes, rollout continues regardless of application metrics. Use Argo Rollouts or Flagger for automated rollback.

### Trade-offs and Failure Modes

**Version coexistence**: During rollout, both old and new versions serve traffic simultaneously. This requires:

- Backward-compatible APIs (new version must handle old client requests)
- Forward-compatible APIs (old version must handle new client requests during rollback)
- Schema compatibility for shared databases

**Rollback speed**: Reversing a rolling update requires another rolling update. For a 100-pod Deployment with conservative settings, full rollback may take 10+ minutes. Compare to blue-green's instant switch.

**Blast radius growth**: Unlike canary's controlled percentage, rolling update exposure grows linearly. With 10 replicas, updating 1 pod exposes 10% of traffic immediately. No pause for metric evaluation unless manually configured with `pause` in Argo Rollouts.

**No traffic control**: Rolling updates don't support routing specific users to new version. All traffic is distributed across available pods. Use canary or feature flags for targeted exposure.

## Feature Flags and Deployment Decoupling

Feature flags separate **deployment** (code reaching production) from **release** (users experiencing features). This enables deploying code with features disabled, then enabling gradually—independent of infrastructure changes.

### Architectural Pattern

```mermaid
%% Diagram: Feature Flag — Deploy vs Release Decoupling
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TB
    subgraph Deploy["Deployment - Infrastructure"]
        direction TB
        D1["v1.0 live"]
        D2["v1.1 in prod, flag OFF"]
        D1 --> D2
    end

    subgraph Release["Release - Application Layer"]
        direction TB
        F1["0% - internal only"]
        F2["1% - canary cohort"]
        F3["10% - early users"]
        F4["100% - all users"]
        F1 --> F2 --> F3 --> F4
    end

    subgraph Rollback["Rollback Path"]
        direction TB
        R1["Disable flag"]
        R2["Effective in milliseconds"]
        R1 --> R2
    end

    Deploy -.->|"decouple deploy from release"| Release
    Release -.->|"toggle anywhere in rollout"| Rollback
```

*Feature flags decouple deployment from release: code reaches production with the flag off, then a percentage rollout exposes users gradually. Rollback becomes a flag toggle in milliseconds rather than a redeploy.*
**Key insight**: Rollback becomes a flag toggle (milliseconds) rather than a deployment (minutes to hours). Even if the underlying deployment strategy is a rolling update, feature flags still provide instant rollback for the specific feature.

### Implementation Considerations

**Flag evaluation location**:

- **Server-side**: Either remote evaluation per request (higher latency, always current) or, as most server SDKs do, local in-memory evaluation against a ruleset streamed from the flag service.
- **Client-side SDK**: Flags cached locally, synced periodically. Lower latency, eventual consistency.
- **Edge**: Flags evaluated at CDN/load balancer. Zero application latency, limited context.

**Consistent assignment**: Users must receive the same flag value across requests for coherent experience. Implementation: hash the flag key and user ID into one of 100,000 buckets (0–99,999) and compare with the percentage threshold. Including the flag key matters: without it, the same users are first in line for every rollout.

```javascript title="flag-evaluation.js" collapse={1-4}
// Simplified percentage rollout evaluation
// Hash provides consistent assignment for same user across requests
// Production SDKs handle edge cases, caching, and fallbacks

function shouldEnableFeature(flagKey, userId, percentage) {
  const bucket = hash(`${flagKey}:${userId}`) % 100000 // hash() returns an unsigned integer
  return bucket < percentage * 1000 // percentage as 0-100
}
```

**Flag lifecycle management**: Technical debt accumulates if flags aren't cleaned up. Establish policy:

1. Feature fully rolled out → remove flag within 2 weeks
2. Feature abandoned → remove flag and code immediately
3. Long-lived flags (A/B tests, entitlements) → document and review quarterly

### Integration with Deployment Strategies

| Strategy       | Feature Flag Role                                                              |
| -------------- | ------------------------------------------------------------------------------ |
| **Blue-Green** | Instant rollback for specific features without environment switch              |
| **Canary**     | Additional blast radius control within canary cohort                           |
| **Rolling**    | Compensates for lack of traffic control—enable feature for percentage of users |

**LaunchDarkly progressive rollouts** from [their documentation](https://launchdarkly.com/docs/home/releases/progressive-rollouts): automatic percentage increase over time; attaching metrics makes it what LaunchDarkly calls a guarded rollout. Similar to canary, but at application layer rather than infrastructure.

## Database Migration Coordination

Database schema changes constrain all deployment strategies. If the new code version requires schema changes incompatible with the old version, rollback becomes impossible without data loss. Martin Fowler [calls this out explicitly in the original blue-green write-up](https://martinfowler.com/bliki/BlueGreenDeployment.html): "first apply a database refactoring to change the schema to support both the new and old version of the application, deploy that, check everything is working fine so you have a rollback point, then deploy the new version of the application."

### The compatibility problem

Consider adding a required column:

```sql
ALTER TABLE users ADD COLUMN email_verified BOOLEAN NOT NULL DEFAULT false;
```

**Timeline during blue-green deployment**:

1. Green code expects `email_verified` column
2. Switch traffic to green
3. Issue detected, switch back to blue
4. **Problem**: Blue code doesn't know about `email_verified`, may fail or ignore it

**Worse**: If green code wrote rows with `email_verified = true`, blue code can't interpret them correctly.

### Expand-Contract Pattern

The expand-contract pattern (also called parallel change), [described by Danilo Sato](https://martinfowler.com/bliki/ParallelChange.html) on Martin Fowler's site, solves this by splitting migrations into backward-compatible phases:

```mermaid
%% Diagram: Expand-contract migration phases — each phase is independently deployable and rollback-safe
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart LR
    subgraph Expand["Phase 1: Expand"]
        direction TB
        E1[Add new column NULLABLE]
        E2[Deploy dual-write code]
        E3[Backfill existing rows]
        E1 --> E2 --> E3
    end

    subgraph Migrate["Phase 2: Migrate"]
        direction TB
        M1[Verify new column populated]
        M2[Confirm data consistency]
        M1 --> M2
    end

    subgraph Contract["Phase 3: Contract"]
        direction TB
        C1[Deploy read-from-new-only code]
        C2[Add NOT NULL constraint]
        C3[Drop old column]
        C1 --> C2 --> C3
    end

    Expand --> Migrate --> Contract
```

*Expand-contract migration phases: each phase is independently deployable and rollback-safe. The contract phase only executes after the expand phase has been confirmed under real production load.*
**Phase 1 - Expand**:

1. Add new column as nullable (no constraint)
2. Deploy code that writes to both old and new columns (dual-write)
3. Backfill existing rows

```sql
-- Expand: Add nullable column
ALTER TABLE users ADD COLUMN email_verified BOOLEAN;

-- Application dual-write pseudocode
INSERT INTO users (name, is_verified, email_verified)
VALUES ('Alice', true, true);  -- Write both columns
```

**Phase 2 - Migrate**:

1. Verify all rows have new column populated
2. Monitor for any rows missing new column data

**Phase 3 - Contract**:

1. Deploy code that reads only from new column
2. Stop writing to old column
3. Add NOT NULL constraint
4. Drop old column

```sql
-- Contract: Add constraint after all rows populated
-- On a large PostgreSQL table, first add CHECK (email_verified IS NOT NULL) NOT VALID
-- and VALIDATE it, so SET NOT NULL can skip the full-table scan (PostgreSQL 12+)
ALTER TABLE users ALTER COLUMN email_verified SET NOT NULL;

-- Later: Drop old column
ALTER TABLE users DROP COLUMN is_verified;
```

**Rollback safety**: The previous code version keeps working as long as the old column is still being written. Once you stop writing it, rolling back to code that reads it is no longer safe, so do that only after no such version is a rollback target.

### Online Schema Migration Tools

Many `ALTER TABLE` operations on large tables rewrite or lock the table, causing downtime. (Some are now cheap, such as MySQL 8.0's `ALGORITHM=INSTANT` column adds and PostgreSQL 11+ columns with constant defaults.) Online schema migration tools cover the rest.

#### gh-ost (MySQL)

[gh-ost](https://github.com/github/gh-ost) from GitHub creates a "ghost" table, applies changes, then performs atomic swap:

1. Create ghost table with new schema
2. Stream binary log changes to ghost table
3. Copy existing rows in batches
4. Atomic table rename when caught up

**Key advantages over trigger-based tools**:

- No triggers on original table (triggers add write latency)
- Pausable and resumable
- Controllable cut-over timing

```bash
gh-ost \
  --host=replica.db.example.com \
  --database=mydb \
  --table=users \
  --alter="ADD COLUMN email_verified BOOLEAN" \
  --execute
```

**Requirement**: Row-based binary logs (gh-ost can [switch a replica to row-based](https://github.com/github/gh-ost/blob/master/doc/requirements-and-limitations.md) if the primary uses statement-based replication). Tables with foreign keys or triggers are not supported out of the box.

#### pt-online-schema-change (MySQL)

[Percona Toolkit](https://docs.percona.com/percona-toolkit/pt-online-schema-change.html) uses triggers to capture changes:

1. Create new table with desired schema
2. Create triggers on original to capture INSERT/UPDATE/DELETE
3. Copy rows in chunks
4. Swap tables atomically

```bash
pt-online-schema-change \
  --alter "ADD COLUMN email_verified BOOLEAN" \
  D=mydb,t=users \
  --execute
```

**Limitation**: Foreign keys require special handling (`--alter-foreign-keys-method`).

#### PostgreSQL: pgroll

[pgroll](https://github.com/xataio/pgroll) provides zero-downtime PostgreSQL migrations following expand-contract natively:

- Serves multiple schema versions simultaneously
- Automatic dual-write via triggers
- Versioned schema views for each application version

### Migration Timing and Deployment Coordination

**Rule**: Schema migration must complete before deploying code that depends on it.

**Deployment sequence**:

1. Run expand migration (add column, create table)
2. Deploy new code (dual-write enabled)
3. Run backfill (populate new column for existing rows)
4. Verify data consistency
5. Deploy contract code (read from new column only)
6. Run contract migration (add constraints, drop old columns)

**Rollback windows**: Each phase should allow rollback for at least 24 hours before proceeding to the next phase. This catches issues that appear under production load patterns.

## Automated Rollback Systems

Automated rollback reduces Mean Time to Recovery (MTTR) by eliminating human decision latency. The system monitors metrics and triggers rollback when thresholds are breached.

### Metric Selection and Thresholds

Effective automated rollback requires metrics that:

1. Correlate strongly with user-visible issues
2. Change quickly when problems occur
3. Have low false-positive rates

**Recommended metrics**:

| Metric      | Threshold Type    | Example                      |
| ----------- | ----------------- | ---------------------------- |
| Error rate  | Absolute increase | > 1% increase over baseline  |
| p99 latency | Relative increase | > 50% increase over baseline |
| p50 latency | Relative increase | > 50% increase over baseline |
| Apdex score | Absolute value    | < 0.85 ("Good" floor)        |

Apdex is a 0–1 score: satisfied requests plus half of the tolerating requests, divided by all requests. The standard Apdex bands ([apdex.org technical specification](https://www.apdex.org/wp-content/uploads/2020/09/Apdex_Technical_Specification.pdf)) place 0.85–0.93 in "Good" and 0.94–1.00 in "Excellent"; rolling back the moment a service drops below 0.85 catches regressions before they leak into the "Fair" band.

**Baseline comparison**: Compare canary/new version metrics against the stable version, not absolute thresholds. A service with a 1.2% baseline error rate triggering on > 1% absolute error rate will fire immediately; triggering on > 0.5% _increase_ relative to stable is appropriate.

### Argo Rollouts Analysis

Argo Rollouts integrates with Prometheus, Datadog, New Relic, and Wavefront for automated analysis:

```yaml title="analysis-run.yaml" collapse={1-5}
# AnalysisTemplate comparing canary error rate against stable baseline
# Uses Prometheus queries with args substitution
# successCondition evaluates query result against threshold

apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: error-rate-comparison
spec:
  args:
    - name: canary-hash
    - name: stable-hash
  metrics:
    - name: error-rate-comparison
      successCondition: result[0] <= 0.01 # Canary error rate <= 1% higher
      failureLimit: 3
      interval: 60s
      provider:
        prometheus:
          address: http://prometheus:9090
          query: |
            (
              (sum(rate(http_requests_total{status=~"5.*",rollouts_pod_template_hash="{{args.canary-hash}}"}[5m])) or vector(0))
              /
              sum(rate(http_requests_total{rollouts_pod_template_hash="{{args.canary-hash}}"}[5m]))
            )
            -
            (
              (sum(rate(http_requests_total{status=~"5.*",rollouts_pod_template_hash="{{args.stable-hash}}"}[5m])) or vector(0))
              /
              sum(rate(http_requests_total{rollouts_pod_template_hash="{{args.stable-hash}}"}[5m]))
            )
```

### Observability Integration

**Deployment tracking** in APM tools ties metric changes to releases. Datadog, for example, [describes](https://www.datadoghq.com/blog/datadog-deployment-tracking/) comparing each new version with earlier ones and using its Watchdog feature to flag faulty deployments.

**Prometheus alerting** for deployment health:

```yaml title="prometheus-alert.yaml" collapse={1-3}
# Prometheus alerting rule for deployment error rate spike
# Fires when error rate increases significantly after deployment

groups:
  - name: deployment-health
    rules:
      - alert: DeploymentErrorRateSpike
        expr: |
          (
            sum(rate(http_requests_total{status=~"5.*"}[5m]))
            /
            sum(rate(http_requests_total[5m]))
          ) > 0.05
        for: 2m
        labels:
          severity: critical
        annotations:
          summary: "Error rate exceeded 5% for 2 minutes"
```

### Rollback Trigger Design

**Avoid single-metric triggers**: Combine multiple signals to reduce false positives.

```yaml title="rollback-policy.yaml"
# Rollback when ANY of these conditions is true
conditions:
  - error_rate_increase > 1%
  - p99_latency_increase > 100ms
  - apdex < 0.85

# But suppress rollback if any of these gating exceptions hold
exceptions:
  - traffic_volume < 100_requests_per_minute # Insufficient data
  - baseline_error_rate > 5% # Already unhealthy
```

**Cooldown periods**: After rollback, wait before allowing re-promotion. Prevents flip-flopping between versions during transient issues.

**Notification and audit**: Log all automated rollback decisions with:

- Timestamp
- Triggering metric values
- Baseline comparison values
- Affected deployment/revision

## Operational Playbooks

### Pre-Deployment Checklist

| Check                         | Purpose                      | Automation                 |
| ----------------------------- | ---------------------------- | -------------------------- |
| Schema migration completed    | Prevent code/schema mismatch | CI pipeline gate           |
| Feature flags configured      | Enable targeted rollback     | Flag service API check     |
| Rollback procedure documented | Reduce MTTR                  | PR template requirement    |
| Monitoring dashboards ready   | Detect issues quickly        | Link in deployment ticket  |
| On-call engineer notified     | Human oversight              | PagerDuty/Slack automation |

### Deployment Monitoring

**First 5 minutes** (critical window):

- Error rate by endpoint
- Latency percentiles (p50, p90, p99)
- Throughput anomalies
- Pod restart count

**First hour**:

- Memory usage trends (leak detection)
- Connection pool utilization
- Downstream service error rates
- Business metrics (conversion, orders)

**First 24 hours**:

- Full traffic pattern coverage (peak hours)
- Long-running job completion
- Background worker health
- Cache hit rates

### Incident Response: Deployment-Related

**Symptoms suggesting bad deployment**:

- Metrics degraded immediately after deployment
- Only new pods showing errors (pod-specific issues)
- Errors correlate with traffic to new version (canary analysis)

**Immediate actions**:

1. **Pause rollout** (if in progress): `kubectl rollout pause deployment/my-app`
2. **Check recent deployments**: `kubectl rollout history deployment/my-app`
3. **Compare error rates** between old and new pods
4. **Rollback if confident**: `kubectl rollout undo deployment/my-app` (a paused Deployment cannot be rolled back: if you paused in step 1, run `kubectl rollout resume deployment/my-app` immediately before the undo)

**Rollback decision tree**:

```mermaid
%% Diagram: Rollback decision
%% Type: flowchart
%%{init: {'htmlLabels': false}}%%
flowchart TD
    Q{Caused by the deployment?}
    Q -->|Yes| A[Roll back immediately]
    Q -->|Unsure, deployment was recent| B[Roll back: the safe default]
    Q -->|No, unrelated| C[Keep troubleshooting]
```

**Post-incident**:

- Document what metrics detected the issue
- Determine if automated rollback should have triggered
- Adjust thresholds if false negative occurred
- Add regression test for the specific failure mode

## Choosing a strategy

Deployment strategy selection isn't about finding the "best" approach; it's about choosing which failure mode your organization can tolerate.

| Strategy | You get | You pay | Choose it when |
| :--- | :--- | :--- | :--- |
| **Blue-green** | Instant rollback | Double infrastructure during the window | Rollback speed is paramount |
| **Canary** | Controlled blast radius | Traffic splitting, metrics and analysis automation | You need gradual exposure with metric gates |
| **Rolling** | Simplicity | Slow rollback | Versions can coexist safely |
| **Feature flags** | Instant rollback of one feature | Flag lifecycle to manage | Always worth combining with the above |

Database migrations constrain all of them; expand-contract is what keeps rollback possible.

The mature approach is to combine strategies by change risk. Routine dependency updates roll. New features with uncertain impact go through a canary. Critical infrastructure changes use blue-green with extended observation.

## References

### Foundational Articles

- [Martin Fowler - Blue Green Deployment](https://martinfowler.com/bliki/BlueGreenDeployment.html) - Original definition and architecture, plus the database refactoring guidance
- [Danilo Sato - Canary Release](https://martinfowler.com/bliki/CanaryRelease.html) (martinfowler.com) - Progressive traffic shifting concept; also defines IMVU's "cluster immune system"
- [Danilo Sato - Parallel Change](https://martinfowler.com/bliki/ParallelChange.html) (martinfowler.com) - Expand–migrate–contract pattern (first documented by Joshua Kerievsky, 2006)
- [Google SRE Workbook - Canarying Releases](https://sre.google/workbook/canarying-releases/) - Canary versus control evaluation and metric selection
- [Charity Majors - Deploys Are The Wrong Way to Change User Experience](https://charity.wtf/p/deploys-are-the-wrong-way-to-change-user-experience) - The deploy-vs-release distinction and the "feature flags as scalpel" framing
- [Google CRE - What is a dark launch and what does it do for me?](https://cloud.google.com/blog/products/gcp/cre-life-lessons-what-is-a-dark-launch-and-what-does-it-do-for-me) - Dark launch as response-discarded mirroring

### Kubernetes Documentation

- [Kubernetes Deployments](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/) - Rolling update parameters
- [Kubernetes Probes](https://kubernetes.io/docs/tasks/configure-pod-container/configure-liveness-readiness-startup-probes/) - Liveness, readiness, startup configuration
- [kubectl rollout](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_rollout/) - Rollout management commands

### Progressive Delivery Tools

- [Argo Rollouts Canary](https://argo-rollouts.readthedocs.io/en/stable/features/canary/) - Kubernetes canary implementation
- [Argo Rollouts Analysis](https://argo-rollouts.readthedocs.io/en/stable/analysis/prometheus/) - Prometheus integration
- [Flagger](https://docs.flagger.app/) - Automated canary with service mesh integration
- [Istio Traffic Management](https://istio.io/latest/docs/concepts/traffic-management/) - VirtualService and DestinationRule
- [Istio v1 APIs (1.22)](https://istio.io/latest/blog/2024/v1-apis/) - `networking.istio.io/v1` promotion rationale
- [Spinnaker Canary Best Practices](https://spinnaker.io/docs/guides/user/canary/best-practices/) - 50 data points, marginal/pass thresholds, baseline-vs-canary
- [Netflix - Automated Canary Analysis with Kayenta](https://netflixtechblog.com/automated-canary-analysis-at-netflix-with-kayenta-3260bc7acc69) - Three-cluster model, Mann-Whitney judgment

### AWS Documentation

- [AWS ECS Blue/Green Deployments](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/deployment-type-bluegreen.html) - CodeDeploy integration
- [AWS Blue/Green Whitepaper](https://d1.awsstatic.com/whitepapers/AWS_Blue_Green_Deployments.pdf) - Architecture patterns

### Database Migration Tools

- [gh-ost](https://github.com/github/gh-ost) - GitHub's online schema migration for MySQL
- [pt-online-schema-change](https://docs.percona.com/percona-toolkit/pt-online-schema-change.html) - Percona Toolkit
- [pgroll](https://github.com/xataio/pgroll) - Zero-downtime PostgreSQL migrations

### Feature Flags

- [LaunchDarkly Progressive Rollouts](https://launchdarkly.com/docs/home/releases/progressive-rollouts) - Automated percentage increase
- [LaunchDarkly Deployment Strategies](https://launchdarkly.com/docs/guides/infrastructure/deployment-strategies) - Integration patterns

### Observability

- [Datadog Deployment Tracking](https://www.datadoghq.com/blog/datadog-deployment-tracking/) - Correlation and analysis
- [Google Cloud Canary Analysis](https://cloud.google.com/blog/products/devops-sre/canary-analysis-lessons-learned-and-best-practices-from-google-and-waze) - Threshold tuning guidance
