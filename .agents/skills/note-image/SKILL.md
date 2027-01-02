---
name: note-image
description: >-
  Optional: creates an image for a note when Mermaid cannot express the idea, using Antigravity
  generate_image (Nano Banana) in the cloud or a local ComfyUI, and saves it under _assets/. Use only when
  asked for a generated image.
---

# note-image

Follow [visuals](../../guidelines/visuals.md). Try Mermaid first.

1. Write the prompt to `<folder>/_assets/<note>.prompt.md`: subject, layout, exact labels, and
   "no other text". Use a flat, light background and high contrast.
2. Generate:
   - **Cloud (Antigravity):** call `generate_image` with that prompt and `aspect_ratio: "16:9"`,
     then `node .agents/scripts/image.mjs import <generated-file> <folder>/<note>.md`.
   - **Local (ComfyUI, same setup as sujeet.pro):**
     `node .agents/scripts/image.mjs comfy <folder>/<note>.md`.
     For diagrams with exact text, prefer Nano Banana or the sujeet.pro HTML templates.
3. Look at the image. Reject misspelled or invented labels and wrong arrows.
4. Reference it with alt text, plus an italic "About the diagram:" paragraph if needed.
5. Run `node .agents/scripts/notes.mjs check <file>`.

Use `--name <slug>` for a second image in the same note.
