---
title: Bloom Filters as a Building Block
description: "A Bloom filter as a system design building block: what a 'definitely absent' answer buys you, how to size one, where it can live, what deletes cost, and how it goes wrong in production."
date: 2026-11-23
lastVerified: 2027-01-02
tags: ["bloom-filter"]
---
# Bloom Filters as a Building Block

A Bloom filter is a set that answers one question, "have I seen this key?", in a few bits per key. It can be wrong in one direction only. That makes it a cheap doorman in front of something expensive: a disk, a database, a network hop.

This note covers sizing it, placing it, and the ways it stops being correct once it leaves the whiteboard.

## What the answer means

| Filter says | Meaning | What you do |
| :--- | :--- | :--- |
| Absent | The key was never added. Certain. | Skip the lookup |
| Maybe present | The key was added, or this is a false positive | Do the real lookup |

There are **no false negatives** for keys the filter was built from. The price is a tunable rate of false positives, and in exchange the memory per key does not depend on how long the keys are.

```mermaid
flowchart LR
  R["Lookup key"] --> F{"Filter:<br/>maybe present?"}
  F -- "no" --> M["Miss"]
  F -- "yes" --> S{"Store:<br/>found?"}
  S -- "yes" --> H["Hit"]
  S -- "no: false positive" --> M
```

It only pays when a good share of lookups are for keys that are **not there**. If nearly every lookup hits, the filter says "maybe" nearly every time and you have added a step.

## How it works

The filter is an array of `m` bits, all zero, and `k` hash functions. Adding a key sets the `k` bits it hashes to. Checking a key reads the same `k` bits: if any is zero, the key was never added.

A toy filter with 10 bits and 3 hashes:

| Operation | Bits | Result |
| :--- | :--- | :--- |
| `add(alpha)` | 1, 4, 7 | Set |
| `add(beta)` | 4, 8, 9 | Set |
| `check(gamma)` | 1, 4, 9 | All set by others: **false positive** |
| `check(delta)` | 2, 4, 8 | Bit 2 is zero: **definitely absent** |

You do not need `k` unrelated hash functions. [Kirsch and Mitzenmacher](https://www.eecs.harvard.edu/~michaelm/postscripts/rsa2008.pdf) showed that deriving position `i` as `h1 + i · h2` from just two hashes costs nothing in asymptotic false-positive rate.

## Sizing it

For `n` keys in `m` bits with `k` hashes, the false-positive rate is about `(1 − e^(−kn/m))^k`. For a target rate `p`, the optimum is ([Broder and Mitzenmacher survey](https://www.eecs.harvard.edu/~michaelm/postscripts/im2005b.pdf)):

- Bits: `m = −n ln p / (ln 2)²`
- Hashes: `k = (m / n) ln 2`, rounded to an integer

| Target `p` | Bits per key | `k` | Size for 300k keys | Size for 10M keys |
| :--- | :--- | :--- | :--- | :--- |
| 10% | 4.8 | 3 | 0.18 MB | 6 MB |
| 1% | 9.6 | 7 | 0.36 MB | 12 MB |
| 0.1% | 14.4 | 10 | 0.54 MB | 18 MB |

Each extra factor of ten in accuracy costs about 4.8 more bits per key. Note what is missing from the table: key length. Ten million 100-byte URLs are a gigabyte of raw keys, and a 12 MB filter.

## A small implementation

Enough for a single process. It takes two 32-bit hashes from one SHA-256 digest and applies the double-hashing trick.

```ts title="bloom-filter.ts"
import { createHash } from "node:crypto"

export class BloomFilter {
  readonly m: number
  readonly k: number
  private bits: Uint8Array

  constructor(expectedKeys: number, targetRate: number) {
    this.m = Math.ceil((-expectedKeys * Math.log(targetRate)) / Math.LN2 ** 2)
    this.k = Math.max(1, Math.round((this.m / expectedKeys) * Math.LN2))
    this.bits = new Uint8Array(Math.ceil(this.m / 8))
  }

  add(key: string): void {
    for (const pos of this.positions(key)) this.bits[pos >>> 3] |= 1 << (pos & 7)
  }

  mightContain(key: string): boolean {
    return this.positions(key).every((pos) => (this.bits[pos >>> 3] & (1 << (pos & 7))) !== 0)
  }

  private positions(key: string): number[] {
    const digest = createHash("sha256").update(key).digest()
    const h1 = digest.readUInt32BE(0)
    const h2 = digest.readUInt32BE(4)
    return Array.from({ length: this.k }, (_, i) => (h1 + i * h2) % this.m)
  }
}
```

Built for 300,000 keys at 1%, this uses 359 KB, and in a test run 1.02% of 200,000 absent keys came back "maybe". A cryptographic hash is more than a filter needs; a faster non-cryptographic one works as long as it spreads well. Writer and readers must agree on the hash, `m` and `k`, so ship them with the bits.

## Choosing the false-positive rate

Price the mistake. A false positive costs one lookup you were trying to avoid, so the wasted load is:

`wasted reads per second = absent-key lookups per second × p`

At 1,000 absent lookups a second, 1% wastes 10 reads a second and 0.1% wastes 1. Going from the first to the second costs 50% more memory to save 9 reads a second. That is worth it when a read is a cross-region call or a disk seek, and not when it is another in-memory map.

## Where it earns its keep

| Use | What "absent" saves | Source |
| :--- | :--- | :--- |
| LSM-tree read path | Reading an SSTable that cannot hold the row | [Bigtable](https://research.google.com/archive/bigtable-osdi06.pdf), [Cassandra](https://cassandra.apache.org/doc/latest/cassandra/managing/operating/bloom_filters.html), [RocksDB](https://github.com/facebook/rocksdb/wiki/RocksDB-Bloom-Filter) |
| Cache admission | Writing objects to disk that will never be asked for again | [Akamai](https://people.cs.umass.edu/~ramesh/Site/PUBLICATIONS_files/CCRpaper_1.pdf), [TinyLFU](https://arxiv.org/abs/1512.00727) |
| Cooperating caches | Asking a peer proxy that does not have the page | [Survey](https://www.eecs.harvard.edu/~michaelm/postscripts/im2005b.pdf) (Summary Cache, Squid) |
| Long-tail lookups | A database read for a key that has no entry | Example below |

A few of these are worth a closer look:

- **LSM trees.** One read may have to consult many immutable files. A filter per file skips most of them. Cassandra's `bloom_filter_fp_chance` defaults to 0.01, or 0.1 with leveled compaction, and RocksDB's usual 10 bits per key gives roughly 1%.
- **One-hit wonders.** Akamai found that more than three quarters of the objects its servers saw were requested only once. Caching an object only on its second request, with a Bloom filter remembering the first, raised byte hit rate from about 74% to 83% and cut disk writes by 44% in their measurements. TinyLFU uses a similar "doorkeeper" filter so that rare keys never occupy a frequency counter.
- **Long-tail redirects.** In [Designing a URL Redirection Service](../../system-design/problems/url-redirection-service.md#l4-long-tail-lambdaedge--bloom-filter), a 300,000-key filter inside a Lambda@Edge function skips the DynamoDB read for about 99% of the misses that are not retired URLs. In that modelled scenario the money saved is tiny. The point is latency, and shielding the table from crawler bursts.

## Where it lives: memory vs edge limits

**In the process** that fronts the store is the default: no network hop, and a few hundred kilobytes to tens of megabytes is easy to hold. Every instance carries a copy and has to learn about updates.

**At the edge**, size limits decide:

| Place | Limit that matters | Fit |
| :--- | :--- | :--- |
| CloudFront KeyValueStore | 1 KB per value, 5 MB per store ([quotas](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html)) | Even 0.36 MB is far beyond one value; 12 MB exceeds the whole store |
| CloudFront Functions | 10 KB of code, 2 MB of memory (same page) | Too small |
| Lambda@Edge | Much larger packages and memory, but no KeyValueStore access ([comparison](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/edge-functions-choosing.html)) | Fits; costs more per request ([CloudFront Functions launched at about 1/6th the price](https://aws.amazon.com/blogs/aws/introducing-cloudfront-functions-run-your-code-at-the-edge-with-low-latency-at-any-scale/)) |

**In a shared cache**, every instance sees the same filter and writes are visible at once, for the price of a network round trip. Redis has [Bloom filter commands](https://redis.io/docs/latest/develop/data-types/probabilistic/bloom-filter/) (`BF.RESERVE`, `BF.ADD`, `BF.EXISTS`), and so does [Valkey](https://valkey.io/topics/bloomfilters/), which caps one filter at 128 MB by default. Amazon ElastiCache offers them on [Valkey 8.1 and later](https://docs.aws.amazon.com/AmazonElastiCache/latest/dg/BloomFilters.html), with the same 128 MB cap per filter.

## Deletes

A standard Bloom filter cannot remove a key. Clearing its bits may clear bits shared with other keys, which creates false negatives, the one thing the structure promised never to do. The options:

| Option | How deletes work | Cost |
| :--- | :--- | :--- |
| Periodic rebuild | Build a new filter from the source of truth and swap | Deleted keys linger as false positives until the next build |
| Counting Bloom filter | Each bit becomes a counter; delete decrements | Typically 4-bit counters, so about 4× the memory |
| [Cuckoo filter](https://www.cs.cmu.edu/~dga/papers/cuckoo-conext2014.pdf) | Removes the stored fingerprint | Smaller than Bloom below about 3% false positives; inserts can fail when full |
| [Quotient filter](https://vldb.org/pvldb/vol5/p1627_michaelabender_vldb2012.pdf) | Removes the stored fingerprint; filters can be merged | Better memory locality; usually more space than Bloom |

With counting, cuckoo and quotient filters, only delete keys you know were added. Removing one that was never there can erase evidence of a different key.

On counter size: the [survey](https://www.eecs.harvard.edu/~michaelm/postscripts/im2005b.pdf) bounds the chance that any 4-bit counter overflows at about `1.37 × 10^−15 × m`, so 4 bits is enough in practice.

Rebuild is the usual answer when the filter is derived from a database anyway. The URL redirection design above does that: each publish writes a new versioned filter, which warm instances pick up.

## Keeping it correct in production

### Stale filters are false negatives

"No false negatives" applies to the keys that went **into the filter**. A key written to the store after the last build is reported absent, and the request never reaches the store. This is the failure to design for.

- Add the key to the filter **before** the write is acknowledged. A filter that runs ahead of the store is only a false positive.
- If the filter is rebuilt offline, also keep a small exact set of recent keys, or accept and document the delay.
- During a rebuild, apply new writes to both the old and the new filter, or they vanish at the swap.

### Fail open, and size for it

If the filter cannot be loaded, treat every key as "maybe". Answers stay correct, but the store now takes the full load, including the traffic the filter was hiding. Check that it can, and alarm when it happens. An empty filter used by mistake is the opposite and worse: everything is "absent".

### Growth past `n`

Adding never fails. The error rate just climbs. For a filter sized at 1%:

| Keys, relative to plan | False-positive rate |
| :--- | :--- |
| 1× | 1% |
| 1.5× | about 6% |
| 2× | about 16% |

Track the key count and rebuild with a bigger `m` before this matters. Redis and Valkey can instead stack sub-filters as a filter fills, which keeps the rate in bounds but makes each check slower.

### Hostile keys

If attackers can work out your hash, they can craft absent keys that read as present and send every one to the store. When keys come from outside and that matters, use a keyed hash with a secret, and rate limit as you would without a filter.

Never treat "maybe present" as proof of anything, such as that a token is valid. It is a hint to go and look.

## Build or buy

- **Build** (the class above, or a library) when one process owns the filter and rebuilds it from its own data.
- **Use the cache's data type** when many writers and readers must share one filter.
- **Use the database's** where it has one: LSM stores already do this, and the work is choosing the rate.

## References

- Burton H. Bloom, [Space/time trade-offs in hash coding with allowable errors](https://dl.acm.org/doi/10.1145/362686.362692), CACM, 1970.
- Broder and Mitzenmacher, [Network Applications of Bloom Filters: A Survey](https://www.eecs.harvard.edu/~michaelm/postscripts/im2005b.pdf): sizing, counting filters and applications.
- Kirsch and Mitzenmacher, [Less Hashing, Same Performance](https://www.eecs.harvard.edu/~michaelm/postscripts/rsa2008.pdf).
- Fan, Andersen, Kaminsky and Mitzenmacher, [Cuckoo Filter: Practically Better Than Bloom](https://www.cs.cmu.edu/~dga/papers/cuckoo-conext2014.pdf), CoNEXT 2014.
- Bender et al., [Don't Thrash: How to Cache Your Hash on Flash](https://vldb.org/pvldb/vol5/p1627_michaelabender_vldb2012.pdf), VLDB 2012: quotient filters.
- Maggs and Sitaraman, [Algorithmic Nuggets in Content Delivery](https://people.cs.umass.edu/~ramesh/Site/PUBLICATIONS_files/CCRpaper_1.pdf), 2015.
- Einziger, Friedman and Manes, [TinyLFU: A Highly Efficient Cache Admission Policy](https://arxiv.org/abs/1512.00727).
