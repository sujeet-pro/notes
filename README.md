# Notes

Unified engineering notes, architecture deep-dives, case studies, and references — stored as plain **GitHub Flavored Markdown (GFM)** with inline **Mermaid** diagrams and zero site framework.

- **227 notes** across **10 domains** and **28 folders** (max depth: 2)
- Git history follows the notes, not the clock: each note is committed on its `date`, and later factual changes are separate commits. These commits are backdated reconstructions
- `lastVerified` in each note's frontmatter records when its claims were last checked
- Writing standards and agent skills: [AGENTS.md](AGENTS.md)

## About these notes

These are research and study notes. Some are summaries or personal notes taken while reading blogs, documentation and papers, watching talks or taking a course.

Nothing here is meant to pass off someone else's work as mine. Sources are linked where known, and a lot of the text has been rewritten to keep it clear of the originals. That rewriting and the fact-checking were done with AI, and AI cannot guarantee the result: something may still sit too close to a source, miss a credit or be wrong.

If you have an objection to anything here, please reach out on [LinkedIn](https://www.linkedin.com/in/sujeetkrjaiswal/) or [open an issue](https://github.com/sujeet-pro/notes/issues), and it will be fixed or taken down.

## Contents

- [Ai And Tools](#ai-and-tools) (1)
- [Browser Internals](#browser-internals) (19)
- [Computer Science](#computer-science) (20)
- [Developer Experience](#developer-experience) (7)
- [Frontend Engineering](#frontend-engineering) (22)
- [Leadership And Career](#leadership-and-career) (13)
- [Platform Engineering](#platform-engineering) (17)
- [Research And Reference](#research-and-reference) (4)
- [System Design](#system-design) (99)
- [Web Foundations](#web-foundations) (25)

## Ai And Tools

### Local Ai

- [I Replaced Cloud Dictation With Two Local Models That Understand Hinglish](ai-and-tools/local-ai/private-local-dictation-mac.md) — `2026-12-28`

## Browser Internals

### Critical Rendering Path

- [Critical Rendering Path: Commit](browser-internals/critical-rendering-path/crp-commit.md) — `2026-06-03`
- [Critical Rendering Path: Compositing](browser-internals/critical-rendering-path/crp-composit.md) — `2026-06-09`
- [Critical Rendering Path: CSSOM Construction](browser-internals/critical-rendering-path/crp-cssom-construction.md) — `2023-08-08`
- [Critical Rendering Path: DOM Construction](browser-internals/critical-rendering-path/crp-dom-construction.md) — `2023-08-07`
- [Critical Rendering Path: Draw](browser-internals/critical-rendering-path/crp-draw.md) — `2026-06-10`
- [Critical Rendering Path: Layerize](browser-internals/critical-rendering-path/crp-layerize.md) — `2026-06-04`
- [Critical Rendering Path: Layout Stage](browser-internals/critical-rendering-path/crp-layout.md) — `2023-08-11`
- [Critical Rendering Path: Paint Stage](browser-internals/critical-rendering-path/crp-paint.md) — `2026-05-31`
- [Critical Rendering Path: Prepaint](browser-internals/critical-rendering-path/crp-prepaint.md) — `2026-05-29`
- [Critical Rendering Path: Rasterization](browser-internals/critical-rendering-path/crp-raster.md) — `2026-06-07`
- [Critical Rendering Path: Rendering Pipeline Overview](browser-internals/critical-rendering-path/crp-rendering-pipeline-overview.md) — `2023-08-06`
- [Critical Rendering Path: Style Recalculation](browser-internals/critical-rendering-path/crp-style-recalculation.md) — `2026-05-26`

### Javascript Runtime

- [Browser Event Loop: Tasks, Microtasks, Rendering, and Idle Time](browser-internals/javascript-runtime/browser-event-loop.md) — `2022-03-13`
- [Browser Architecture: Processes, Caching, and Extensions](browser-internals/javascript-runtime/browser-internals.md) — `2023-09-02`
- [JavaScript Event Loop: A Foundational Overview](browser-internals/javascript-runtime/js-event-loop.md) — `2026-01-24`
- [libuv Internals: Event Loop and Async I/O](browser-internals/javascript-runtime/libuv-event-loop-internals.md) — `2025-02-08`
- [Node.js Event Loop: Phases, Queues, and Process Exit](browser-internals/javascript-runtime/nodejs-event-loop.md) — `2025-02-07`
- [Node.js Runtime Architecture: Event Loop, Streams, and APIs](browser-internals/javascript-runtime/nodejs-runtime-architecture.md) — `2025-02-06`
- [V8 Engine Architecture: Parsing, Optimization, and JIT](browser-internals/javascript-runtime/v8-engine-architecture.md) — `2022-04-22`

## Computer Science

### Algorithms

- [DSA: Array Problems](computer-science/algorithms/dsa-arrays-problems.md) — `2022-06-12`
- [DSA: Dynamic Programming Problems](computer-science/algorithms/dsa-dynamic-programming-problems.md) — `2022-06-11`
- [DSA: Searching Problems](computer-science/algorithms/dsa-searching-problems.md) — `2022-06-21`
- [DSA: Sorting Problems](computer-science/algorithms/dsa-sorting-problems.md) — `2022-06-21`
- [DSA: String Problems](computer-science/algorithms/dsa-string-problems.md) — `2022-06-10`
- [K-Crystal Balls Problem: Drops, Floors, and the Optimal DP](computer-science/algorithms/k-crystal-balls-problem.md) — `2026-01-25`
- [Search Algorithms: Linear, Binary, and Graph Traversal](computer-science/algorithms/search-algorithms-guide.md) — `2026-03-01`
- [Sorting Algorithms: Complexity, Stability, and Use Cases](computer-science/algorithms/sorting-algorithms-guide.md) — `2026-04-04`

### Data Structures

- [Arrays and Hash Maps: Engine Internals and Performance Reality](computer-science/data-structures/arrays-and-hash-maps.md) — `2026-01-27`
- [Bloom Filters as a Building Block](computer-science/data-structures/bloom-filter.md) — `2026-11-23`
- [Heaps and Priority Queues: Internals, Trade-offs, and When Theory Breaks Down](computer-science/data-structures/heaps-and-priority-queues.md) — `2026-03-04`
- [Trees and Graphs: Traversals and Applications](computer-science/data-structures/trees-and-graphs.md) — `2026-04-06`

### Design Patterns

- [Async Queue Pattern in JavaScript](computer-science/design-patterns/async-queue-pattern.md) — `2025-01-23`
- [JavaScript Error Handling Patterns](computer-science/design-patterns/javascript-error-handling-patterns.md) — `2023-03-07`
- [JavaScript Polyfills and Utilities](computer-science/design-patterns/javascript-polyfills-and-utilities.md) — `2022-03-21`
- [JavaScript String Length: Graphemes, UTF-16, and Unicode](computer-science/design-patterns/javascript-string-length.md) — `2023-03-20`
- [Monads](computer-science/design-patterns/monads.md) — `2023-11-14`
- [Publish-Subscribe Pattern in JavaScript](computer-science/design-patterns/publish-subscribe-pattern.md) — `2023-03-01`
- [Singleton Pattern](computer-science/design-patterns/singleton-pattern.md) — `2023-12-12`
- [SOLID Principles](computer-science/design-patterns/solid-principles.md) — `2022-06-05`

## Developer Experience

### Projects

- [md2cf](developer-experience/projects/md2cf.md) — `2026-02-16`
- [Paramanu](developer-experience/projects/paramanu.md) — `2026-02-22`
- [StateLoom](developer-experience/projects/stateloom.md) — `2026-02-16`
- [Todo App Specification](developer-experience/projects/todo-app-spec.md) — `2022-06-05`

### Setup

- [Chrome Developer Setup: Extensions, Profiles, and Shortcuts](developer-experience/setup/chrome-developer-setup.md) — `2026-01-28`
- [macOS Developer Environment Setup](developer-experience/setup/editor-terminal-setup.md) — `2026-03-06`
- [macOS System Setup](developer-experience/setup/system-setup.md) — `2026-04-21`

## Frontend Engineering

### Architecture

- [Component Architecture Blueprint for Scalable UI](frontend-engineering/architecture/component-architecture-blueprint.md) — `2026-01-31`
- [CSS Architecture Strategies: BEM, Utility-First, and CSS-in-JS](frontend-engineering/architecture/css-architecture-strategies.md) — `2026-03-07`
- [Frontend Data Fetching Patterns and Caching](frontend-engineering/architecture/data-fetching-patterns.md) — `2026-04-09`
- [Frontend Architecture at Scale: Boundaries, Ownership, and Platform Governance](frontend-engineering/architecture/frontend-architecture-at-scale.md) — `2026-05-03`
- [Micro-Frontends Architecture: Composition, Isolation, and Delivery](frontend-engineering/architecture/micro-frontends-architecture.md) — `2023-01-29`
- [State Management Patterns: Boundaries, Ownership, and Consistency](frontend-engineering/architecture/state-management-patterns.md) — `2026-05-16`

### Design Systems

- [Component Library Architecture and Governance](frontend-engineering/design-systems/component-library-architecture-and-governance.md) — `2026-02-02`
- [Design System Adoption: Foundations and Governance](frontend-engineering/design-systems/design-system-adoption-foundations.md) — `2026-03-10`
- [Design System Implementation and Scaling](frontend-engineering/design-systems/design-system-implementation-scaling.md) — `2026-04-12`
- [Design Tokens and Theming Architecture](frontend-engineering/design-systems/design-tokens-and-theming.md) — `2026-05-06`

### Performance

- [Bundle Splitting Strategies](frontend-engineering/performance/bundle-splitting-strategies.md) — `2026-06-11`
- [Core Web Vitals: lab vs field data](frontend-engineering/performance/core-web-vitals.md) — `2022-03-29`
- [Image delivery and optimization](frontend-engineering/performance/image-delivery-and-optimization.md) — `2024-01-19`
- [Rendering strategies: CSR, SSR, SSG, ISR, streaming, islands](frontend-engineering/performance/rendering-strategies.md) — `2024-01-20`
- [CSS and Typography Performance Optimization](frontend-engineering/performance/web-performance-css-typography.md) — `2026-02-04`
- [Web Performance Infrastructure: DNS, HTTP/3, CDN, Compression, Origin](frontend-engineering/performance/web-performance-infrastructure-stack.md) — `2026-03-12`
- [JavaScript Performance Optimization for the Web](frontend-engineering/performance/web-performance-javascript-optimization.md) — `2026-04-15`
- [Web Performance Optimization: Overview and Playbook](frontend-engineering/performance/web-performance-overview.md) — `2022-04-25`

### React

- [React Hooks Advanced Patterns: Specialized Hooks and Composition](frontend-engineering/react/react-hooks-advanced-patterns.md) — `2026-02-07`
- [React Hooks Fundamentals: Rules, Core Hooks, and Custom Hooks](frontend-engineering/react/react-hooks-fundamentals.md) — `2026-03-14`
- [React Performance Patterns: Rendering, Memoization, and Scheduling](frontend-engineering/react/react-performance-patterns.md) — `2022-04-06`
- [React Rendering Architecture: Fiber, Lanes, Streaming SSR, and RSC](frontend-engineering/react/react-rendering-architecture.md) — `2022-04-28`

## Leadership And Career

### Engineering Management

- [The Software Architect Role](leadership-and-career/engineering-management/architects-notes.md) — `2022-06-03`
- [Food for Thought, Quotes, and Ideas](leadership-and-career/engineering-management/food-for-thought.md) — `2023-01-09`
- [Leadership Notes](leadership-and-career/engineering-management/leadership-notes.md) — `2023-01-09`
- [Storytelling Notes](leadership-and-career/engineering-management/storytelling.md) — `2023-01-09`
- [The Default Heuristic](leadership-and-career/engineering-management/the-default-heuristic.md) — `2023-11-05`
- [Total Addressable Market (TAM)](leadership-and-career/engineering-management/total-addressable-market.md) — `2023-01-09`

### Interviews

- [Problem Statement: Co-operative Scheduler](leadership-and-career/interviews/cooperative-scheduler-problem.md) — `2022-04-09`
- [Engineering Management Interview Questions](leadership-and-career/interviews/engineering-management-questions.md) — `2025-01-20`
- [Event Loop and Promise Interview Snippets](leadership-and-career/interviews/event-loop-and-promise-snippets.md) — `2022-04-30`
- [Problem Statement: Event Management API (RxJS-like)](leadership-and-career/interviews/event-management-api-problem.md) — `2022-05-19`
- [Frontend Interview Concepts](leadership-and-career/interviews/frontend-interview-concepts.md) — `2022-05-27`
- [Preparing for System Design Interviews](leadership-and-career/interviews/preparing-for-system-design-interviews.md) — `2023-11-17`
- [Problem Statement: Structured Clone Algorithm](leadership-and-career/interviews/structured-clone-problem.md) — `2022-05-30`

## Platform Engineering

### Delivery And Infra

- [Build Pipelines and CI/CD Architecture](platform-engineering/delivery-and-infra/build-pipelines-ci-cd.md) — `2026-02-08`
- [Zero-Downtime Data Migrations: Backfills, Dual Writes, and Safe Cutovers](platform-engineering/delivery-and-infra/data-migration-strategies.md) — `2026-03-15`
- [Deployment Strategies: Blue-Green, Canary, and Rolling](platform-engineering/delivery-and-infra/deployment-strategies-blue-green-canary.md) — `2026-04-18`
- [E-commerce SSG to SSR Migration: Strategy and Pitfalls](platform-engineering/delivery-and-infra/ecommerce-ssg-to-ssr-migration.md) — `2026-05-09`
- [Load testing and capacity planning](platform-engineering/delivery-and-infra/load-testing-and-capacity-planning.md) — `2023-11-19`
- [NGINX Proxy Cache Lock for SSR Cost Optimization](platform-engineering/delivery-and-infra/nginx-proxy-cache-lock-ssr.md) — `2024-01-18`
- [Using Server-Side Google Tag Manager](platform-engineering/delivery-and-infra/server-side-google-tag-manager.md) — `2024-01-26`
- [SSG Performance on AWS: Atomic Deploys, Edge Functions, and Pre-Compression](platform-engineering/delivery-and-infra/ssg-performance-optimizations.md) — `2024-01-21`
- [Statsig Experimentation Platform: SDK Architecture and Rollouts](platform-engineering/delivery-and-infra/statsig-experimentation-overview.md) — `2026-05-17`

### Media Systems

- [DRM Fundamentals for Streaming Media](platform-engineering/media-systems/drm-basics-for-streaming.md) — `2026-02-09`
- [Image Processing Service Design: CDN, Transforms, and APIs](platform-engineering/media-systems/image-processing-service-design.md) — `2026-03-18`
- [Video Transcoding Pipeline Design](platform-engineering/media-systems/video-transcoding-pipeline.md) — `2026-04-20`
- [Web Video Playback Architecture: HLS, DASH, and Low Latency](platform-engineering/media-systems/web-video-playback-architecture.md) — `2025-02-20`

### Observability

- [CSP Violation Reporting Pipeline at Scale](platform-engineering/observability/csp-violation-reporting-pipeline.md) — `2026-02-10`
- [Logging, Metrics, and Tracing Fundamentals](platform-engineering/observability/logging-metrics-tracing.md) — `2022-06-16`
- [Client Performance Monitoring](platform-engineering/observability/performance-monitoring-client.md) — `2026-06-14`
- [SLOs, SLIs, and Error Budgets](platform-engineering/observability/slos-slis-error-budgets.md) — `2026-03-19`

## Research And Reference

### Misc

- [Mathematical Formulas Reference](research-and-reference/misc/mathematical-formulas.md) — `2023-08-28`
- [Public APIs Reference](research-and-reference/misc/public-apis-reference.md) — `2023-11-22`
- [Tech Glossary](research-and-reference/misc/tech-glossary.md) — `2023-08-28`

### Papers

- [Paper Summary: Google File System (GFS)](research-and-reference/papers/google-file-system-paper-summary.md) — `2025-01-20`

## System Design

### Case Studies

- [AWS Kinesis 2020 Outage: Thread Limits, Thundering Herds, and Hidden Dependencies](system-design/case-studies/aws-kinesis-2020-outage.md) — `2026-06-17`
- [Discord: From Billions to Trillions of Messages — A Three-Database Journey](system-design/case-studies/discord-message-storage.md) — `2026-06-30`
- [Discord: Rewriting Read States from Go to Rust](system-design/case-studies/discord-rust-read-states.md) — `2026-10-15`
- [Dropbox Magic Pocket: Building Exabyte-Scale Blob Storage](system-design/case-studies/dropbox-magic-pocket.md) — `2026-10-16`
- [Enhancing E-commerce Image Service Availability](system-design/case-studies/enhancing-image-service-availability.md) — `2024-01-20`
- [Facebook 2021 Outage: BGP Withdrawal, DNS Collapse, and the Backbone That Disappeared](system-design/case-studies/facebook-2021-outage-analysis.md) — `2026-07-11`
- [Facebook TAO: The Social Graph's Distributed Cache](system-design/case-studies/facebook-tao-social-graph.md) — `2026-10-19`
- [Figma: Building Multiplayer Infrastructure for Real-Time Design Collaboration](system-design/case-studies/figma-multiplayer-infrastructure.md) — `2026-10-22`
- [GitHub: Scaling MySQL from One Database to 1,200+ Hosts](system-design/case-studies/github-mysql-migration.md) — `2026-07-21`
- [Instagram: From Redis to Cassandra and the Rocksandra Storage Engine](system-design/case-studies/instagram-cassandra-migration.md) — `2026-10-24`
- [LinkedIn and the Birth of Apache Kafka: Solving the O(N²) Data Integration Problem](system-design/case-studies/linkedin-kafka-origin.md) — `2026-10-26`
- [Netflix: From Monolith to Microservices — A 7-Year Architecture Evolution](system-design/case-studies/netflix-microservices-evolution.md) — `2026-10-29`
- [Pinterest: MySQL Sharding from Zero to Billions of Objects](system-design/case-studies/pinterest-mysql-sharding.md) — `2026-11-01`
- [Shopify: Pod Architecture for Multi-Tenant Isolation at Scale](system-design/case-studies/shopify-pod-architecture.md) — `2026-11-04`
- [Slack: Scaling a Real-Time Messaging Platform from Monolith to Distributed Architecture](system-design/case-studies/slack-distributed-architecture.md) — `2026-08-01`
- [Stripe: Idempotency for Payment Reliability](system-design/case-studies/stripe-idempotency-reliability.md) — `2026-11-05`
- [Twitter/X: Timeline Architecture and the Recommendation Algorithm](system-design/case-studies/twitter-timeline-architecture.md) — `2026-11-07`
- [Uber: From Monolith to Domain-Oriented Microservices](system-design/case-studies/uber-microservices-journey.md) — `2026-08-12`
- [Uber Schemaless: Building a Scalable Datastore on MySQL](system-design/case-studies/uber-schemaless-datastore.md) — `2026-11-10`
- [WhatsApp: 2 Million Connections Per Server with Erlang](system-design/case-studies/whatsapp-erlang-scaling.md) — `2026-11-13`
- [YouTube: Scaling MySQL to Serve Billions with Vitess](system-design/case-studies/youtube-vitess-scaling.md) — `2026-11-15`

### Distributed Systems

- [Change data capture](system-design/distributed-systems/change-data-capture.md) — `2026-06-19`
- [Consistency models and CAP, PACELC](system-design/distributed-systems/consistency-models-cap-pacelc.md) — `2023-11-24`
- [CRDTs for Collaborative Systems](system-design/distributed-systems/crdt-for-collaborative-systems.md) — `2026-07-03`
- [Database Migrations at Scale](system-design/distributed-systems/database-migrations-at-scale.md) — `2026-07-14`
- [Distributed consensus and locking](system-design/distributed-systems/distributed-consensus-and-locking.md) — `2026-07-23`
- [Event-driven architecture and event sourcing](system-design/distributed-systems/event-driven-and-event-sourcing.md) — `2026-08-02`
- [Failure modes: timeouts, retries, circuit breakers, and bulkheads](system-design/distributed-systems/failure-modes-and-resilience.md) — `2023-12-20`
- [Graceful Degradation](system-design/distributed-systems/graceful-degradation.md) — `2026-08-15`
- [Idempotency and exactly-once effects](system-design/distributed-systems/idempotency-and-exactly-once.md) — `2026-08-24`
- [Multi-Region Architecture](system-design/distributed-systems/multi-region-architecture.md) — `2026-09-01`
- [Operational Transformation](system-design/distributed-systems/operational-transformation.md) — `2026-09-08`
- [Queues, pub/sub, and backpressure](system-design/distributed-systems/queues-pubsub-and-backpressure.md) — `2026-02-12`
- [Rate limiting and load shedding](system-design/distributed-systems/rate-limiting-and-load-shedding.md) — `2026-03-22`
- [Time, ordering, and clocks](system-design/distributed-systems/time-ordering-and-clocks.md) — `2026-09-16`

### Frontend Design

- [Client State Management](system-design/frontend-design/client-state-management.md) — `2026-06-23`
- [Design a Data Grid](system-design/frontend-design/design-data-grid.md) — `2026-07-06`
- [Design a Drag and Drop System](system-design/frontend-design/design-drag-drop-system.md) — `2026-07-16`
- [Design a File Uploader](system-design/frontend-design/design-file-uploader.md) — `2026-07-26`
- [Design a Form Builder](system-design/frontend-design/design-form-builder.md) — `2026-08-04`
- [Design an Infinite Feed](system-design/frontend-design/design-infinite-feed.md) — `2026-08-16`
- [Design a Rich Text Editor](system-design/frontend-design/design-rich-text-editor.md) — `2026-08-26`
- [Offline-First Architecture](system-design/frontend-design/offline-first-architecture.md) — `2026-09-03`
- [Real-Time Sync Client](system-design/frontend-design/real-time-sync-client.md) — `2026-09-10`
- [Virtualization and Windowing](system-design/frontend-design/virtualization-and-windowing.md) — `2026-09-19`
- [Multi-Tenant Pluggable Widget Framework](system-design/frontend-design/widget-framework.md) — `2026-10-12`

### Fundamentals

- [About System Design](system-design/fundamentals/about-system-design.md) — `2023-11-29`
- [API Gateway Patterns: Routing, Auth, and Policies](system-design/fundamentals/api-gateway-patterns.md) — `2026-02-13`
- [Blob Storage Design](system-design/fundamentals/blob-storage-design.md) — `2026-06-26`
- [Caching strategies and their failure modes](system-design/fundamentals/caching-strategies-and-failure-modes.md) — `2022-06-13`
- [Choosing storage: SQL, document, key-value, wide-column](system-design/fundamentals/choosing-storage-sql-vs-nosql.md) — `2023-12-22`
- [Distributed Cache Design](system-design/fundamentals/distributed-cache-design.md) — `2023-11-20`
- [Distributed Logging System](system-design/fundamentals/distributed-logging-system.md) — `2026-07-07`
- [Distributed Monitoring Systems](system-design/fundamentals/distributed-monitoring.md) — `2026-07-19`
- [Distributed Search Engine](system-design/fundamentals/distributed-search-engine.md) — `2026-07-29`
- [Backend Communication Fundamentals](system-design/fundamentals/fundamentals-of-backend-engineering.md) — `2023-08-28`
- [Indexing and query optimization](system-design/fundamentals/indexing-and-query-optimization.md) — `2026-08-07`
- [Leaderboard Design](system-design/fundamentals/leaderboard-design.md) — `2026-08-19`
- [Load Balancer Architecture: L4 vs L7, Algorithms, and TLS](system-design/fundamentals/load-balancers-architecture.md) — `2023-12-27`
- [LRU Cache Design: Eviction Strategies and Trade-offs](system-design/fundamentals/lru-cache-design.md) — `2023-03-21`
- [Non-Functional System Characteristics](system-design/fundamentals/non-functional-system-characteristics.md) — `2022-06-13`
- [RPC and API Design](system-design/fundamentals/rpc-and-api-design.md) — `2026-08-29`
- [Service Discovery and Registry Patterns](system-design/fundamentals/service-discovery-and-registry.md) — `2026-03-23`
- [Sharded Counters](system-design/fundamentals/sharded-counters.md) — `2026-09-04`
- [Sharding and replication](system-design/fundamentals/sharding-and-replication.md) — `2026-04-21`
- [Software Quality Attributes](system-design/fundamentals/software-quality-attributes.md) — `2022-06-05`
- [System Design Process Notes](system-design/fundamentals/system-design-process-notes.md) — `2025-01-20`
- [Task Scheduler Design](system-design/fundamentals/task-scheduler-design.md) — `2026-09-13`
- [Transactions, isolation, and anomalies](system-design/fundamentals/transactions-isolation-and-acid.md) — `2023-12-30`
- [Unique ID Generation in Distributed Systems](system-design/fundamentals/unique-id-generation.md) — `2026-09-20`

### Problems

- [Design Amazon Shopping Cart](system-design/problems/design-amazon-shopping-cart.md) — `2026-06-29`
- [Design an API Rate Limiter: Distributed Throttling, Multi-Tenant Quotas, and Graceful Degradation](system-design/problems/design-api-rate-limiter.md) — `2026-07-10`
- [Design a Cookie Consent Service](system-design/problems/design-cookie-consent-service.md) — `2026-10-13`
- [Design a Distributed File System](system-design/problems/design-distributed-file-system.md) — `2026-07-20`
- [Design Dropbox File Sync](system-design/problems/design-dropbox-file-sync.md) — `2026-07-31`
- [Design an Email System](system-design/problems/design-email-system.md) — `2026-08-10`
- [Design a Flash Sale System](system-design/problems/design-flash-sale-system.md) — `2026-08-21`
- [Design Google Calendar](system-design/problems/design-google-calendar.md) — `2026-08-31`
- [Design Collaborative Document Editing (Google Docs)](system-design/problems/design-google-docs-collaboration.md) — `2026-02-16`
- [Design Google Maps](system-design/problems/design-google-maps.md) — `2026-09-07`
- [Design Google Search](system-design/problems/design-google-search.md) — `2026-09-15`
- [Design Instagram: Photo Sharing at Scale](system-design/problems/design-instagram-photo-sharing.md) — `2026-09-23`
- [Design an Issue Tracker (Jira/Linear)](system-design/problems/design-issue-tracker.md) — `2026-10-14`
- [Design a Distributed Key-Value Store](system-design/problems/design-key-value-store.md) — `2026-09-24`
- [Design Netflix Video Streaming](system-design/problems/design-netflix-streaming.md) — `2026-09-26`
- [Design a Notification System](system-design/problems/design-notification-system.md) — `2026-03-24`
- [Design Pastebin: Text Sharing, Expiration, and Abuse Prevention](system-design/problems/design-pastebin.md) — `2026-09-29`
- [Design a Payment System](system-design/problems/design-payment-system.md) — `2026-09-30`
- [Design Real-Time Chat and Messaging](system-design/problems/design-real-time-chat-messaging.md) — `2026-10-01`
- [Design Search Autocomplete: Prefix Matching at Scale](system-design/problems/design-search-autocomplete.md) — `2026-04-24`
- [Design a Social Feed (Facebook/Instagram)](system-design/problems/design-social-feed.md) — `2026-05-11`
- [Design Spotify Music Streaming](system-design/problems/design-spotify-music-streaming.md) — `2026-10-02`
- [Design a Time Series Database](system-design/problems/design-time-series-database.md) — `2026-10-05`
- [Design Uber-Style Ride Hailing](system-design/problems/design-uber-ride-hailing.md) — `2026-05-18`
- [Design a Web Crawler](system-design/problems/design-web-crawler.md) — `2026-10-08`
- [Design Yelp: Location-Based Business Discovery Platform](system-design/problems/design-yelp-proximity-service.md) — `2026-10-11`
- [Design a YouTube-Style Video Platform](system-design/problems/design-youtube-video-platform.md) — `2026-05-21`
- [Designing a URL Redirection Service](system-design/problems/url-redirection-service.md) — `2026-11-23`
- [Design a URL Shortener: IDs, Storage, and Scale](system-design/problems/url-shortener-design.md) — `2026-05-24`

## Web Foundations

### Accessibility

- [Accessibility Testing and Tooling Workflow](web-foundations/accessibility/accessibility-testing-tooling.md) — `2026-02-19`
- [WCAG 2.2: A Practical Guide for Senior Engineers](web-foundations/accessibility/wcag-2-2-practical-guide.md) — `2026-03-25`

### Browser Apis

- [DOM API Essentials: Structure, Events, Observers, Cancellation](web-foundations/browser-apis/dom-api-essentials.md) — `2026-02-21`
- [Fetch, Streams, and AbortController](web-foundations/browser-apis/fetch-and-streaming-apis.md) — `2026-03-27`
- [Intersection Observer API: visibility without scroll listeners](web-foundations/browser-apis/intersection-observer.md) — `2026-03-20`
- [Service Workers and Cache API](web-foundations/browser-apis/service-workers-and-cache-api.md) — `2026-04-26`
- [Browser Storage APIs: localStorage, IndexedDB, and Beyond](web-foundations/browser-apis/storage-apis-local-indexeddb.md) — `2026-05-14`
- [Web Components: Custom Elements, Shadow DOM, and practical boundaries](web-foundations/browser-apis/web-components.md) — `2026-03-20`
- [Web Workers and Worklets for Off-Main-Thread Work](web-foundations/browser-apis/web-workers-and-worklets.md) — `2026-05-19`

### Networking

- [DNS Records, TTL Strategy, and Cache Behavior](web-foundations/networking/dns-records-ttl-and-caching.md) — `2026-02-24`
- [DNS Security and Privacy: DNSSEC, DoH, and DoT](web-foundations/networking/dns-security-doh-dot-dnssec.md) — `2026-03-30`
- [DNS Troubleshooting Playbook](web-foundations/networking/dns-troubleshooting-playbook.md) — `2026-04-27`
- [HTTP caching, CDNs, and cache invalidation](web-foundations/networking/http-caching-cdns-and-invalidation.md) — `2023-12-04`
- [Internet Protocol (IP)](web-foundations/networking/internet-protocol.md) — `2023-08-28`
- [Network Model (OSI and TCP/IP)](web-foundations/networking/network-model.md) — `2022-04-12`
- [The network path: DNS, TLS 1.3, HTTP/2, HTTP/3](web-foundations/networking/network-path-dns-tls-http.md) — `2023-09-01`
- [TCP and UDP Protocols](web-foundations/networking/tcp-and-udp-protocols.md) — `2022-05-06`

### Security

- [Authentication Foundations: Sessions, Tokens, and Trust](web-foundations/security/auth-foundations-sessions-tokens.md) — `2023-08-28`
- [CSRF and CORS Defense for Modern Web Applications](web-foundations/security/csrf-and-cors-defense.md) — `2026-02-26`
- [HTTP Security Principles](web-foundations/security/http-security-principles.md) — `2022-04-17`
- [OAuth 2.0 and OIDC Flows: Authorization Code to PKCE](web-foundations/security/oauth-oidc-flow-guide.md) — `2026-04-03`
- [OWASP Top 10: Web Application Security Risks](web-foundations/security/owasp-top-10-guide.md) — `2026-06-01`
- [OWASP Vulnerability Notes](web-foundations/security/owasp-vulnerability-notes.md) — `2022-05-14`
- [Security Bugs and Incident Case Studies](web-foundations/security/security-incidents-and-cves.md) — `2022-05-25`
- [Web Application Security Architecture](web-foundations/security/web-app-security-architecture.md) — `2026-04-30`
