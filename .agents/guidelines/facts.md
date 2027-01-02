# Facts, sources and updates

## Sources

Prefer, in this order: specifications, official documentation, source code, the original paper,
engineering blog or postmortem, regulator filings (for example SEC filings for company statements).
Secondary write-ups are leads, not proof.

- Open every URL before you cite it. Never guess one.
- Check numbers, dates, defaults, limits, versions, quotes and attributions against the source.
- If you cannot verify something, say so in the text, soften it or remove it. Do not present a guess as fact.
- Label assumptions and made-up design scenarios as such, and check their arithmetic.

## Broken links

Replace with the best live official source. If there is none, use an archived copy. If the claim
cannot be sourced at all, remove the link and, if it no longer stands up, the claim.

## `lastVerified`

The date the note's claims were last checked.

- A note verified in the **last 7 days is skipped** by fact-check runs, unless the owner asks to re-check.
- `node .agents/scripts/notes.mjs stale` lists what is due.
- After checking a note, run `node .agents/scripts/notes.mjs verified <file>`.
- Editing prose or layout does not change it. Adding or changing claims means checking them first.

## Updating a note when the world changes

The history of a note should show what changed and when.

- Keep `date`. It records when the note was first written.
- One commit per factual change, separate from style or formatting edits.
- Message: `notes(<domain>): update <slug> - <what changed>`.
- State the change in the text where it helps: "Since Chrome 122, commit is mostly non-blocking."
- Backdate a commit only when the owner asks. Date it after the change it describes.
