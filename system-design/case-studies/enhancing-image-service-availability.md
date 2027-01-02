---
title: "Enhancing E-commerce Image Service Availability"
description: "Keeping a pre-generated set of image variants in S3 and using it as a CloudFront failover origin, so that an image service outage degrades image quality instead of breaking the site."
date: 2024-01-20
lastVerified: 2027-01-02
tags: ["system-design", "case-studies"]
---
# Enhancing E-commerce Image Service Availability

An e-commerce page is mostly images, each requested in many sizes and qualities. An image service (Cloudinary and similar) handles that well, but it is also one more dependency that can take the site's images down with it. This note designs a fallback for that: a small set of pre-generated variants in Amazon S3, served through CloudFront when the image service fails.

The arithmetic behind it: 10 services in series, each 99.99% available (about 52 minutes of outage a year), give a system that is 99.90% available (about 8 hours 45 minutes). Every dependency on the request path adds to the total, unless it has somewhere to fail over to.

## The failure to design for

Picture the image service going down, then staying slow for hours after it returns. A CDN in front of it, usually added to cut bandwidth and cost, keeps serving whatever is already cached. Anything not in the cache has nowhere to go.

## Fallback storage in S3

The image service transforms images on request, driven by query parameters. Reproducing that with static files raised three problems:

- S3 looks objects up by key. It cannot serve different files for different query parameters.
- The web application can ask for far too many variants to sync them all.
- Storage and sync time had to stay small.

### Turning query parameters into paths

A fixed naming pattern encodes the parameters in the object key:

```text
x.jpeg?w=1000&q=50&fm=webp   ->   x.jpeg/w_1000_q_50.webp
```

The sync job writes files under these keys. At request time, a Lambda@Edge origin request function rewrites the query string into the same path. CloudFront has to forward those query parameters to the function, and include them in the cache key.

### Limiting the variants

Support only two parameters, width and quality. Leave height automatic to keep the aspect ratio, and always use WebP. The Lambda@Edge function snaps a requested value to a supported one, so each image needs only a handful of variants (say 10), plus the original.

For example, with widths of 320px, 768px and 1024px, a request for 1000px gets the 1024px file: the nearest one that is not a downgrade. It costs a little more bandwidth than the image service would, and still looks right.

### Keeping the sync job small

A scheduled job syncs images incrementally from the CMS to the bucket. Two things keep it cheap: list what S3 already has and process only what is missing, and stream each download straight into the upload instead of buffering files in memory.

```js
// Illustrative: copy one variant from the image service to S3 as a stream
import { S3Client } from "@aws-sdk/client-s3"
import { Upload } from "@aws-sdk/lib-storage"
import axios from "axios"

const s3Client = new S3Client({})

export async function syncImage(sourceUrl, key, { format = "webp", width, quality = "50" } = {}) {
  const response = await axios.get(sourceUrl, { responseType: "stream" })

  const upload = new Upload({
    client: s3Client,
    params: {
      Bucket: process.env.AWS_S3_BUCKET,
      Key: key,
      Body: response.data,
      ContentType: `image/${format}`,
      Metadata: { format, width: String(width), quality: String(quality) },
    },
  })

  await upload.done()
}
```

## Failover in CloudFront

Configure the CDN in front of the image service with a CloudFront **origin group**: the image service as primary, the fallback storage as secondary.

```mermaid
flowchart LR
    Client["Client"] --> CF["CloudFront, origin group"]
    CF -->|"primary"| ImageService["Image service"]
    CF -.->|"on failure"| Fallback["CloudFront + Lambda@Edge"]
    Fallback --> S3["S3 bucket"]
```

How [origin failover](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/high_availability_origin_failover.html) behaves matters here:

- It is per request. Each cache miss tries the primary first, even if the previous request failed over.
- It triggers on the status codes you configure (such as 404, 500, 502, 503 or 504), and on connection failures or timeouts.
- It applies only to `GET`, `HEAD` and `OPTIONS`, which is fine for images.
- By default CloudFront can spend 30 seconds (three attempts of 10 seconds) trying to connect before failing over. Lower the timeouts and attempts, or users wait that long for the fallback.

## Trade-offs

| Gained | Paid |
| :--- | :--- |
| Images keep loading when the image service is down | A second copy of the catalogue and a sync job to operate |
| A small, predictable number of files | Only width and quality are honoured; transformations beyond that are lost in fallback |
| Static files served by a simpler path | New images are unprotected until the next sync |

A fallback that is never exercised tends to be broken when needed. Point a test distribution at a dead primary from time to time, and check that the sync job is still keeping up.

## References

- [Responsive images](https://developer.mozilla.org/en-US/docs/Web/HTML/Guides/Responsive_images), MDN
- [Lambda@Edge](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/lambda-at-the-edge.html), AWS documentation
- [CloudFront origin failover](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/high_availability_origin_failover.html), AWS documentation
- [uptime.is](https://uptime.is/), availability percentages to downtime
