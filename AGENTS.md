# Notes: agent instructions

Public research notes at <https://notes.sujeet.pro>. They are deep dives the owner cites when writing posts.
Leadership-level posts live on <https://sujeet.pro>; **notes are the technical depth behind them**.

## Layout

| Path | What |
| :--- | :--- |
| `<domain>/<folder>/<note>.md` | One note. Plain GitHub Flavored Markdown plus Mermaid |
| `<domain>/<folder>/_assets/` | Images and prompt files for the notes in that folder |
| `_site/` | Astro Starlight site that renders the notes. Deployed to GitHub Pages on push to `main` |
| `.agents/` | Guidelines, skills and scripts |

## Skills

| Task | Skill |
| :--- | :--- |
| Write a new note | `note-create` |
| Research a topic in depth | `note-research` |
| Fact-check or update existing notes | `note-verify` |
| Add a generated image (optional) | `note-image` |

## Guidelines

- [Writing](.agents/guidelines/writing.md): structure, tone, depth, originality
- [Facts](.agents/guidelines/facts.md): sources, `lastVerified`, updates
- [Visuals](.agents/guidelines/visuals.md): Mermaid first, images, alt text

## Commands

Node only, no install needed.

```text
node .agents/scripts/notes.mjs check [file…]       # frontmatter, headings, empty sections, links, images
node .agents/scripts/notes.mjs stale [file…]       # notes not verified in the last 7 days
node .agents/scripts/notes.mjs verified <file…>    # stamp lastVerified with today
node .agents/scripts/notes.mjs index                # regenerate the list in README.md
cd _site && npm ci && npm run build                # build the site
```

## Hard rules

- Never invent facts, numbers, quotes, links or personal experience.
- Write in your own words. Quote only verbatim text, marked and attributed.
- The repo and site are public: no employer-internal detail, no one else's personal information.
- Mermaid is the default for diagrams. Generated images are optional.
- Run `notes.mjs check` on every note you touch.
- Commit or push only when the owner asks. A push to `main` publishes the site.
