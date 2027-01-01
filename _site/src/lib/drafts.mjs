import fs from 'node:fs';
import path from 'node:path';

const EXCLUDED_DIRS = new Set(['_site', '.git', '.github', 'node_modules', '_assets']);

function isDraftFrontmatter(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!match) return false;
    return /^(?:draft|isDraft):\s*true\b/im.test(match[1]);
  } catch {
    return false;
  }
}

/**
 * Returns normalized trailing-slash URL paths (e.g. `/domain/folder/slug/`)
 * for every markdown note marked `draft: true` or `isDraft: true`.
 */
export function getDraftUrls(repoRoot) {
  const urls = new Set();

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || EXCLUDED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const rel = path.relative(repoRoot, fullPath).split(path.sep).join('/');
        if (rel.toLowerCase() === 'readme.md') continue;
        if (isDraftFrontmatter(fullPath)) {
          urls.add(`/${rel.replace(/\.md$/i, '')}/`);
        }
      }
    }
  }

  walk(repoRoot);
  return urls;
}
