#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKIP = new Set(['_site', '_assets', 'node_modules']);
const ROOT_DOCS = new Set(['README.md', 'AGENTS.md']);
const FRESH_DAYS = 7;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.name.endsWith('.md') && !(dir === root && ROOT_DOCS.has(e.name))) out.push(full);
  }
  return out;
}

const today = () => {
  const d = new Date();
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
};

function parse(file) {
  const text = fs.readFileSync(file, 'utf8');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  const front = m ? m[1] : '';
  const field = (k) => front.match(new RegExp(`^${k}:[ \\t]*(.*)$`, 'm'))?.[1].trim().replace(/^(["'])(.*)\1$/, '$2');
  return { text, match: m, body: m ? text.slice(m[0].length) : text, field };
}

function isStale(file) {
  const v = parse(file).field('lastVerified');
  if (!v) return true;
  const age = (Date.parse(today()) - Date.parse(v)) / 86_400_000;
  return !(age >= 0 && age < FRESH_DAYS);
}

/** Lines outside fenced code, with their line numbers; fences are kept as a marker so sections count as filled. */
function prose(body) {
  const out = [];
  let fence = null;
  body.split('\n').forEach((line, i) => {
    const m = line.match(/^\s{0,3}(?:>\s*)*(`{3,}|~{3,})/);
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null;
    } else if (m) {
      fence = m[1];
      out.push({ n: i + 1, line: '\u0000code' });
    } else out.push({ n: i + 1, line });
  });
  return { lines: out, unclosed: fence !== null };
}

/** GitHub-style heading anchors, as the site generates them. */
function anchors(file) {
  const seen = new Map();
  const out = new Set();
  for (const { line } of prose(parse(file).body).lines) {
    const h = line.match(/^#{1,6}\s+(.*?)\s*#*$/);
    if (!h) continue;
    const text = h[1].replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '');
    const base = text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, '').replace(/ /g, '-');
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.add(n ? `${base}-${n}` : base);
  }
  return out;
}

function check(file) {
  const { match, body, field } = parse(file);
  const issues = [];
  if (!match) return ['missing frontmatter'];
  for (const k of ['title', 'description', 'date', 'tags']) if (!field(k)) issues.push(`missing ${k}`);

  const { lines, unclosed } = prose(body);
  if (unclosed) issues.push('unclosed code fence');
  const headings = [];
  lines.forEach(({ n, line }, i) => {
    const h = line.match(/^(#{1,6})\s+(.*?)\s*#*$/);
    if (h) headings.push({ i, n, depth: h[1].length, text: h[2] });
  });

  const h1 = headings.filter((h) => h.depth === 1);
  if (h1.length !== 1) issues.push(`expected one H1, found ${h1.length}`);
  else if (h1[0].text.replace(/[`*_]/g, '') !== (field('title') ?? '').replace(/[`*_]/g, '')) issues.push('H1 differs from title');

  headings.forEach((h, idx) => {
    const prev = headings[idx - 1];
    if (prev && h.depth > prev.depth + 1) issues.push(`line ${h.n}: heading level jumps from H${prev.depth} to H${h.depth}`);
    const next = headings[idx + 1];
    const between = lines.slice(h.i + 1, next ? next.i : undefined);
    if (!between.some((l) => l.line.trim()) && !(next && next.depth > h.depth)) issues.push(`line ${h.n}: empty section "${h.text}"`);
  });

  for (const { n, line } of lines) {
    const clean = line.replace(/`[^`]*`/g, '');
    if (/\b(TODO|TBD|FIXME)\b/.test(clean)) issues.push(`line ${n}: placeholder`);
    for (const [, bang, alt, url] of clean.matchAll(/(!?)\[((?:[^\]\\]|\\.)*)\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/g)) {
      if (bang && !alt.trim()) issues.push(`line ${n}: image without alt text`);
      if (/^(https?:|mailto:|\/|data:)/i.test(url)) continue;
      const [to, anchor] = url.split('#');
      const target = to ? path.resolve(path.dirname(file), decodeURIComponent(to)) : file;
      if (!fs.existsSync(target)) issues.push(`line ${n}: broken link ${url}`);
      else if (anchor && target.endsWith('.md') && !anchors(target).has(decodeURIComponent(anchor))) issues.push(`line ${n}: broken anchor ${url}`);
    }
  }
  return issues;
}

function stamp(file) {
  const { text, match } = parse(file);
  if (!match) throw new Error(`${file}: missing frontmatter`);
  const line = `lastVerified: ${today()}`;
  let front = match[1];
  if (/^lastVerified:.*$/m.test(front)) front = front.replace(/^lastVerified:.*$/m, line);
  else if (/^date:.*$/m.test(front)) front = front.replace(/^date:.*$/m, (d) => `${d}\n${line}`);
  else front = `${front}\n${line}`;
  fs.writeFileSync(file, text.replace(match[1], () => front));
}

const label = (slug) => slug.split('-').map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');

/** Regenerates the counts and the note list in README.md; the text above "## Contents" is kept. */
function index() {
  const readme = path.join(root, 'README.md');
  const tree = new Map();
  for (const file of walk(root).sort()) {
    const [domain, folder, name] = rel(file).split(path.sep);
    if (!name) continue;
    const folders = tree.get(domain) ?? tree.set(domain, new Map()).get(domain);
    const notes = folders.get(folder) ?? folders.set(folder, []).get(folder);
    const { field } = parse(file);
    notes.push(`- [${field('title')}](${domain}/${folder}/${name}) — \`${field('date')}\``);
  }
  const count = (folders) => [...folders.values()].reduce((sum, notes) => sum + notes.length, 0);
  const domains = [...tree.keys()].sort();
  const total = domains.reduce((sum, d) => sum + count(tree.get(d)), 0);
  const folderTotal = domains.reduce((sum, d) => sum + tree.get(d).size, 0);

  const head = fs
    .readFileSync(readme, 'utf8')
    .split('## Contents')[0]
    .replace(/\*\*\d+ notes\*\* across \*\*\d+ domains\*\* and \*\*\d+ folders\*\*/, `**${total} notes** across **${domains.length} domains** and **${folderTotal} folders**`);
  const toc = domains.map((d) => `- [${label(d)}](#${d}) (${count(tree.get(d))})`);
  const body = domains.map((d) => {
    const folders = [...tree.get(d).keys()].sort().map((f) => `### ${label(f)}\n\n${tree.get(d).get(f).join('\n')}`);
    return `## ${label(d)}\n\n${folders.join('\n\n')}`;
  });
  fs.writeFileSync(readme, `${head}## Contents\n\n${toc.join('\n')}\n\n${body.join('\n\n')}\n`);
  console.log(`indexed ${total} notes`);
}

const [command, ...rest] = process.argv.slice(2);
const force = rest.includes('--force');
const named = rest.filter((a) => !a.startsWith('--')).map((f) => path.resolve(f));
const files = named.length ? named : walk(root).sort();
const rel = (f) => path.relative(root, f);

if (command === 'check') {
  let bad = 0;
  for (const file of files) {
    const issues = check(file);
    if (issues.length) {
      bad++;
      console.log(`${rel(file)}\n${issues.map((i) => `  ${i}`).join('\n')}`);
    }
  }
  console.log(`${files.length} checked, ${bad} with issues`);
  process.exitCode = bad ? 1 : 0;
} else if (command === 'stale') {
  const due = force ? files : files.filter(isStale);
  for (const file of due) console.log(rel(file));
  console.error(`${due.length} of ${files.length} due${force ? ' (forced)' : ''}`);
} else if (command === 'verified' && named.length) {
  named.forEach(stamp);
  console.log(`stamped ${named.length} note(s) with ${today()}`);
} else if (command === 'index') {
  index();
} else {
  console.error('usage: notes.mjs check [file…] | stale [--force] [file…] | verified <file…> | index');
  process.exitCode = 2;
}
