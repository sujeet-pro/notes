---
name: note-verify
description: >-
  Fact-checks and updates existing notes: claims, numbers, quotes, code, diagrams and links against
  primary sources. Skips notes verified in the last 7 days unless a re-check is requested. Use when asked
  to fact-check, refresh, review or fix broken links in notes.
---

# note-verify

Follow [facts](../../guidelines/facts.md) and [writing](../../guidelines/writing.md).

1. **Select.** Run `node .agents/scripts/notes.mjs stale [files]` and work only on what it lists.
   If the owner asked to re-check, add `--force`.
2. **Read** each note completely.
3. **Verify** claims, arithmetic, code, diagrams and links. Run code where it is cheap to do so.
4. **Fix** in place with targeted edits. Separate two kinds of fix in your report:
   - *error*: was never true;
   - *change*: was true, then changed (give the date of the change). Each gets its own commit.
5. **Lint and stamp:** `notes.mjs check <file>`, then `notes.mjs verified <file>`.
6. Report fixes with source URLs, and everything you could not verify.

For many notes, split them into batches of about 40,000 words and give each batch to a subagent.
