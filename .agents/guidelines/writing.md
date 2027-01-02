# Writing a note

A note is a technical reference for a developer who wants depth. It should be correct, easy to scan
and pleasant to read.

## Frontmatter

```yaml
---
title: Caching strategies and their failure modes
description: "One or two complete sentences. Never cut off mid-sentence."
date: 2026-03-04          # when the note was first written; never changes
lastVerified: 2027-01-02  # when the claims were last checked
tags: [system-design, caching]
---
```

## Structure

- Exactly one H1, matching `title`.
- H2 for main sections, H3 inside them. Never skip a level. No bold text standing in for a heading.
- Open with what the note covers and why it matters, in a few lines. No generic preamble.
- Order sections so each builds on the one before.
- No empty sections, placeholders or TODOs. If a section matters, write it; if not, remove it.
- Use tables for comparisons, lists for parallel items, prose for reasoning.
- `$...$` is a formula. Write money as `\$15`, or two prices on a line are typeset as one formula.
- Cite a claim with a footnote (`[^id]`). The site lists footnotes under "Citations".
- Put sources that are not cited in the text under "Further reading" ("References" in a note without footnotes). Do not list a cited source twice.
- One name for each concept throughout. Numbers and claims must agree across sections and diagrams.

## Depth and length

Go deep: internals, trade-offs, failure modes, numbers with sources. Length is fine when every
section earns it. Cut filler, repeated summaries, restated tables, generic advice and detail that
does not help anyone understand or decide.

When trimming an existing note, remove duplication and unsupported material, never technical depth.
Internals, code examples, edge cases and failure modes stay unless they are wrong or repeated.

## Tone

Neutral and direct. A bit of wit is welcome when it helps the reader; forced jokes are not.
Avoid corporate and machine-sounding phrasing: "delve", "leverage", "robust", "seamless",
"in today's landscape", "it's worth noting", "in conclusion". Prefer short sentences and plain words.

## Originality

- Write in your own words. Do not paste or lightly reword articles, docs, books or course material.
- Direct quotes are verbatim, in quotation marks or a blockquote, with a link to the exact page.
- Restate exercise or problem statements in your own words and link the original.
- Do not copy third-party diagrams. Draw your own and cite the source of the idea.
- Attribute named techniques, benchmarks and findings to who produced them.

## Privacy

The site is public. No employer-internal architecture, system names, metrics or registry URLs.
No personal information about anyone else. No personal financial or HR detail.
