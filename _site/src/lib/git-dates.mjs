import { execFileSync } from 'node:child_process';

let cache = null;

/**
 * Loads the latest commit date for every tracked markdown file in a single
 * `git log` call (cached for the duration of the build).
 */
function loadCommitDates() {
  if (cache) return cache;
  cache = new Map();

  try {
    const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    }).trim();

    const out = execFileSync(
      'git',
      ['log', '--format=__COMMIT__%cI', '--name-only', '--', '*.md'],
      { cwd: repoRoot, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
    );

    let currentDate = null;
    for (const rawLine of out.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('__COMMIT__')) {
        const parsed = new Date(line.slice('__COMMIT__'.length));
        currentDate = Number.isNaN(parsed.getTime()) ? null : parsed;
        continue;
      }
      if (currentDate && !cache.has(line)) {
        cache.set(line, currentDate);
      }
    }
  } catch {
    // Graceful fallback if git history isn't available
  }

  return cache;
}

export function getGitLastUpdated(relPath) {
  return loadCommitDates().get(relPath);
}
