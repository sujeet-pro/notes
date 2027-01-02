# Diagrams and images

## Mermaid first

Use a Mermaid block for flows, sequences, states, hierarchies, timelines and relationships.
It is text: reviewable, diffable and themed by the site.

- One idea per diagram. Aim for 15 nodes or fewer; split larger ones.
- Short plain labels. Quote labels containing punctuation.
- The prose around it must agree with it.
- Do not set custom colours; the site themes diagrams for light and dark.

## When to use an image

Only when it explains something Mermaid cannot: spatial layouts, memory or pixel layouts, visual
metaphors, annotated screenshots. No decorative images.

## Files

```text
<folder>/x.md
<folder>/_assets/x.webp            # the image (webp, jpeg or png)
<folder>/_assets/x.prompt.md       # optional: prompt and tool used
<folder>/_assets/x-write-path.webp # additional images: <note>-<slug>
```

- Commit the base image at up to 2400 px wide. The site build makes the AVIF version and keeps the
  original for click-to-zoom. Do not commit AVIF files.
- Reference it with a relative path: `![alt text](./_assets/x.webp)`.

## Alt text and explanations

- Alt text is required: one sentence saying what the image shows. No "image of".
- If a reader needs more than the alt text, add a short paragraph right after, in italics:
  `_About the diagram: the write path goes left to right; dashed arrows are asynchronous._`
- No separate description files.
- Every word inside a generated image must be spelled correctly and supported by the note.
