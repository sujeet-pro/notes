---
title: md2cf
description: "md2cf is a CLI and Node.js library that publishes Markdown to Confluence Cloud as Atlassian Document Format: how the pipeline works, and where version 1.0.1 can surprise you."
date: 2026-02-16
lastVerified: 2027-01-02
tags: ["[cli", confluence, markdown, typescript, "developer-tools", "docs-as-code]"]
---
# md2cf

Markdown lives next to the code, diffs cleanly in pull requests and opens in any editor. Many organisations still want documentation in Confluence. [md2cf](https://github.com/sujeet-pro/markdown-to-confluence-sync) closes that gap: it converts Markdown to Atlassian Document Format (ADF), the JSON document model of the Confluence Cloud editor, and publishes it through the REST API, so nobody has to paste and re-format by hand.

It runs as a CLI or as a Node.js library, takes a local file, a URL or a whole folder, and fits in a CI job. This note covers version 1.0.1 on npm, including two behaviours to know about before pointing it at a space you care about.

## The pipeline

```mermaid
flowchart LR
    SRC["File, URL or folder"] --> READ[Read Markdown]
    READ --> MMD["Render Mermaid<br/>(single file only)"]
    MMD --> ADF["Convert to ADF<br/>(marklassian)"]
    ADF --> API["Create or update page<br/>(REST API v2)"]
    API --> ATT["Upload PNGs<br/>(REST API v1)"]
    ATT --> FINAL["Second page update<br/>with image nodes"]
```

*A single file with diagrams is written twice: once to have a page to attach images to, and once to place them.*

### Markdown to ADF

The conversion itself is done by [marklassian](https://github.com/jamsinclair/marklassian). md2cf adds the parts that need Confluence: titles, page routing, attachments and diagrams.

Producing ADF means there is no intermediate Confluence Storage Format (the XHTML-like markup of the older editor) to be converted again on the server.

### Mermaid diagrams

Confluence does not render fenced `mermaid` blocks on its own, so md2cf turns them into images:

1. Each block is found with a regular expression and rendered to PNG by `mmdc` from [`@mermaid-js/mermaid-cli`](https://github.com/mermaid-js/mermaid-cli), a dependency of md2cf.
2. The block is replaced with a placeholder string, and the page is created or updated.
3. The PNGs are uploaded as attachments. This uses the v1 attachment endpoint, because the [v2 API](https://developer.atlassian.com/cloud/confluence/rest/v2/intro/) has none. A duplicate upload returns HTTP 400, and the client then updates the existing attachment.
4. A second update swaps each placeholder for an image node, followed by a collapsible block with the Mermaid source.

Three failure modes follow from this design:

- If some diagrams fail to render, the failed ones keep their source in a collapsible block. If **every** diagram fails, the second update never happens and the page keeps the raw placeholder strings.
- Version 1.0.1 looks for `mmdc` next to the invoked script, in `./node_modules/.bin`, then on `PATH`. A global install may therefore miss the bundled copy; the tool then warns and leaves the diagrams as code blocks.
- Folder sync does not render diagrams at all.

### Where a page goes

The URL and the `--create` flag decide the action. There is no local state file.

| URL given | Without `--create` | With `--create` |
| :--- | :--- | :--- |
| `/wiki/spaces/KEY/pages/ID` | Update that page | Create a child page |
| `/wiki/spaces/KEY/folder/ID` | Use for folder sync | Create a page in the folder |
| `/wiki/spaces/KEY` | Not valid for a single file | Create a page in the space |

The title comes from `--title`, then the first H1, then the file name in title case. An update sends that title too, so it can rename the existing page.

An update reads the current version number and writes `version + 1`, after asking for confirmation (`--yes` skips the prompt).

### Folder sync

Pointing md2cf at a directory walks it recursively, skipping dot directories and `node_modules`. Sub-directories become container pages and Markdown files become content pages below them.

Pages are matched **by title across the whole space**, not by position in the tree. Consequences:

- A file titled "Overview" or "Getting Started" can overwrite an unrelated page with the same title elsewhere in the space.
- Two files with the same first heading end up as one page.
- There is no confirmation prompt.

### Dry runs

> [!CAUTION]
> In 1.0.1, `--dry-run` works for single files only. **Folder sync ignores the flag and creates and updates real pages.** Try a new folder in a scratch space first.

A single-file dry run writes nothing to Confluence, but it is not offline: it checks API access and renders any diagrams.

## Using it

Install globally (Node.js 24 or later) and configure credentials:

```bash
npm install -g md2cf
md2cf config
```

`md2cf config` asks for your Atlassian email, an [API token](https://id.atlassian.com/manage/api-tokens) and the site's base URL. They are stored as plain JSON in `~/.md2cf/config.json`, so treat that file like any other secret. The same command manages single values:

```bash
md2cf config set baseUrl https://company.atlassian.net
md2cf config get token   # printed masked
md2cf config list
md2cf config path
md2cf config reset
```

```bash
# Update an existing page
md2cf ./README.md https://company.atlassian.net/wiki/spaces/ENG/pages/12345

# Create a new page in a space
md2cf ./docs/guide.md https://company.atlassian.net/wiki/spaces/ENG --create

# Sync a folder under a parent page (writes immediately)
md2cf ./docs/ https://company.atlassian.net/wiki/spaces/ENG/pages/12345

# Preview a single-file update
md2cf ./README.md https://company.atlassian.net/wiki/spaces/ENG/pages/12345 --dry-run
```

A URL source is fetched as it is, with no credentials, so point it at the raw file (for GitHub, a `raw.githubusercontent.com` address), not the page that displays it.

`--install-skill claude` (or `codex`, `gemini`) installs a `SKILL.md` so a coding agent knows how to call the tool.

### As a library

The conversion and the API client are exported, which is the way to build routing rules the CLI does not have:

```typescript title="publish.ts"
import { ConfluenceClient, convertMarkdownToAdf, extractTitle, readMarkdownSource } from "md2cf"

const { CONFLUENCE_URL, CONFLUENCE_EMAIL, CONFLUENCE_TOKEN } = process.env
const client = new ConfluenceClient(CONFLUENCE_URL!, CONFLUENCE_EMAIL!, CONFLUENCE_TOKEN!)
const markdown = await readMarkdownSource("./docs/guide.md")
const adf = convertMarkdownToAdf(markdown)

const space = await client.getSpace("ENG")
await client.createPage(space.id, extractTitle(markdown) ?? "Guide", adf)
```

Mermaid handling is not part of `convertMarkdownToAdf`; it is a separate pass (`processMermaidBlocks`, then `injectMermaidAdf` once the images are uploaded).

## Not in 1.0.1

The repository is ahead of the npm release, so behaviour depends on how you install it. A table of contents section (headed "Table of Contents", "TOC" or "Contents") is replaced with Confluence's TOC macro only in the repository build.

The repository build also has a `--skip-mermaid` flag and a better `mmdc` lookup, and there a failed diagram aborts the sync. Newer commits add a `read` command (page back to Markdown), merge strategies for updates and GitHub-style alerts as Confluence panels. Folder sync still ignores `--dry-run`.

## Under the hood

The code is strict TypeScript (ESM only), built with Vite into a CLI and a library entry point. It uses Commander.js for the command line, Zod to validate configuration, `@inquirer/prompts` for prompts and Vitest for tests.

## References

- [md2cf on npm](https://www.npmjs.com/package/md2cf)
- [Source repository](https://github.com/sujeet-pro/markdown-to-confluence-sync)
- [Project documentation](https://sujeet-pro.github.io/markdown-to-confluence-sync/)
- [Confluence REST API v2](https://developer.atlassian.com/cloud/confluence/rest/v2/intro/)
- [Atlassian Document Format](https://developer.atlassian.com/cloud/jira/platform/apis/document/structure/)
- [marklassian](https://github.com/jamsinclair/marklassian)
