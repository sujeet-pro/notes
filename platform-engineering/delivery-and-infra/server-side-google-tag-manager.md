---
title: "Using Server-Side Google Tag Manager"
description: "Move third-party tracking out of the browser and into a server container: how server-side GTM works, how to set it up with GA4, what it costs and what it does not fix."
date: 2024-01-26
lastVerified: 2027-01-02
tags: ["platform-engineering", "delivery-and-infra"]
---

# Using Server-Side Google Tag Manager

Instead of loading every vendor's script in the user's browser, send one stream of events to a server you control and let it forward them. That server is a Google Tag Manager (GTM) [server container](https://developers.google.com/tag-platform/tag-manager/server-side).

## Client-side vs server-side tagging

```mermaid
flowchart LR
    subgraph ClientSide["Client-side tagging"]
        B1["User browser"] --> T1["Vendor A"]
        B1 --> T2["Vendor B"]
        B1 --> T3["Vendor C"]
    end

    subgraph ServerSide["Server-side tagging"]
        B2["User browser (web container)"] -->|"One request per event"| SC["Server container (client, then tags)"]
        SC --> S1["Vendor A"]
        SC --> S2["Vendor B"]
        SC --> S3["Vendor C"]
    end
```

## How a server container works

| Part | Job |
| :--- | :--- |
| **Client** | Receives an incoming request and turns it into event data |
| **Trigger** | Decides which tags should run for that event |
| **Tag** | Sends the data to a destination |
| **Variable** | Reads or reshapes values for triggers and tags |

```mermaid
sequenceDiagram
    participant P as Page (Google tag)
    participant C as GA4 client
    participant T as Server tags
    participant V as Vendors

    P->>C: event request to your domain
    C->>T: event data
    T->>V: one call per triggered tag
    C-->>P: response, can set first-party cookies
```

Because the request passes through your code, you decide what each vendor receives. You can drop query parameters, strip the IP address or remove an email before anything leaves.

## Implementation

### 1. Web container with a GA4 tag

Set up a web container with a single GA4 tag (now called the Google tag). It sends the relevant events to the server container. In its configuration settings, point it at your server:

| Configuration parameter | Value |
| :--- | :--- |
| `server_container_url` | `https://track.example.com` |

Note down the tag ID, which may be needed later.

### 2. Server container

Create the server container and deploy it. Google's [Cloud Run setup](https://developers.google.com/tag-platform/tag-manager/server-side/cloud-run-setup-guide) is the recommended default, and [manual setup](https://developers.google.com/tag-platform/tag-manager/server-side/manual-setup-guide) allows other hosts. A production deployment includes:

- The tagging servers. Google recommends at least two instances to reduce the risk of data loss.
- A separate preview server, used by GTM's debug mode.

### 3. First-party domain

Serve the container from [your own domain](https://developers.google.com/tag-platform/tag-manager/server-side/custom-domain), not the default hosting URL. A subdomain such as `track.example.com` is the simple option. Routing a path on the main domain through your CDN or load balancer is the stronger one, because the server's cookies are then fully first-party and last longer in browsers that limit them.

### 4. Clients

For this case one client, GA4, is enough. The [default settings usually work](https://developers.google.com/tag-platform/tag-manager/server-side/send-data). A measurement ID (the tag ID from the web container) is needed only if the client should also serve `gtag.js` through your server.

### 5. Tags

Add a tag per destination. The community template gallery has templates for many analytics and advertising services.

If a vendor receives the same conversion from both the browser and the server, send a shared event ID so that it can deduplicate, following the vendor's documentation.

Since 2025 there is also [Google tag gateway for advertisers](https://developers.google.com/tag-platform/tag-manager/server-side/dependency-serving), which serves Google's own scripts from your domain, typically through a CDN. It complements a server container rather than replacing it.

## What you gain

| Benefit | How far it goes |
| :--- | :--- |
| Fewer third-party requests | One stream replaces several, for vendors that offer a server-side tag |
| Lighter pages | Only true where you actually delete browser scripts. Heatmaps, chat and replay tools still need to run in the page |
| Control over data | You can filter and redact before forwarding. Nothing is redacted unless you configure it |
| Custom logic | Enrich events from your own systems, or write your own templates |
| Better data quality | Fewer losses from browser quirks and unreliable connections to many vendors. Measure it, do not assume it |

## What it does not do

- **It does not remove the need for consent.** Moving a call to a server changes where it is made, not whether you may make it. The web container still collects consent and [passes it to the server container](https://developers.google.com/tag-platform/tag-manager/server-side/consent-mode), and non-Google tags need to check it explicitly.
- **It is not free.** Google estimates about 45 USD per month per Cloud Run instance, so a two-instance production setup starts around 90 USD before traffic, logging and network costs.
- **It is a service you now operate.** It needs monitoring, updates and access control. If it is down, every destination behind it loses data at once.
- **It is less visible.** Requests no longer show in the browser's network tab, so privacy reviews have to read the server container too.

## Checklist before switching over

1. Run browser and server tagging side by side and compare event counts.
2. Check consent states end to end, including "denied".
3. Remove the browser tags you replaced, or you will double count.
4. Measure page speed before and after.
5. Alert on error rate and request volume of the tagging servers.

## References

- [Google: server-side Tag Manager](https://developers.google.com/tag-platform/tag-manager/server-side)
- [Google: an introduction to server-side tagging](https://developers.google.com/tag-platform/tag-manager/server-side/intro)
- [Stape: improving page speed with server-side GTM](https://stape.io/blog/improving-website-page-speed-with-the-help-of-google-tag-manager-server-side-tracking)
- [Stape: client-side vs server-side tracking](https://stape.io/blog/server-side-tagging-versus-client-side-tagging)
