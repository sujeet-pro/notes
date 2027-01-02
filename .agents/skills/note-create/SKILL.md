---
name: note-create
description: >-
  Writes a new deep-dive note in this repo from a topic, outline or rough thoughts: research, structure,
  Mermaid diagrams, fact-check and lint. Use when asked to add, draft or expand a note. Don't use for
  fact-checking existing notes (use note-verify).
---

# note-create

Read [writing](../../guidelines/writing.md), [facts](../../guidelines/facts.md) and
[visuals](../../guidelines/visuals.md) first.

1. **Place it.** Search the repo for overlap; extend an existing note rather than duplicating one.
   Path: `<domain>/<folder>/<kebab-case-name>.md`.
2. **Research** with the `note-research` skill.
3. **Outline** the H2/H3 sections around the questions a developer would ask: how it works, what the
   trade-offs are, how it fails, when not to use it.
4. **Write.** Keep the owner's own observations and opinions, and label them as such.
5. **Draw** Mermaid diagrams where structure or sequence matters. Images are optional (`note-image`).
6. **Check** every claim against its source, then run:
   `node .agents/scripts/notes.mjs check <file>` and `node .agents/scripts/notes.mjs verified <file>`.
7. Report what you could not verify. Do not commit unless asked.
