import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visit } from 'unist-util-visit';

/**
 * Rewrites relative links targeting .md files inside the parent repo
 * into clean trailing-slash site routes (preserving #anchors).
 *
 * Example:
 *   crp-paint.md -> /browser-internals/critical-rendering-path/crp-paint/
 *   ../../system-design/problems/url-redirection-service.md#stage-l3
 *     -> /system-design/problems/url-redirection-service/#stage-l3
 */
export function remarkRelativeMdLinks({ repoRoot }) {
  return (tree, file) => {
    const rawPath = file.path || file.history?.[0];
    if (!rawPath) return;
    const filePath = rawPath.startsWith('file://') ? fileURLToPath(rawPath) : rawPath;

    visit(tree, 'link', (node) => {
      const rawUrl = node.url;
      if (
        !rawUrl ||
        /^(https?:|mailto:|tel:|data:|#|\/)/i.test(rawUrl)
      ) {
        return;
      }

      const [pathPart, hashPart] = rawUrl.split('#', 2);
      if (!pathPart || !pathPart.toLowerCase().endsWith('.md')) {
        return;
      }

      const resolved = path.resolve(path.dirname(filePath), decodeURIComponent(pathPart));
      const rel = path.relative(repoRoot, resolved);

      // Ignore links escaping the repo root
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return;
      }

      const normalized = rel.split(path.sep).join('/').replace(/\.md$/i, '');
      if (normalized.toLowerCase() === 'readme') {
        node.url = hashPart ? `/#${hashPart}` : '/';
        return;
      }

      node.url = `/${normalized}/${hashPart ? `#${hashPart}` : ''}`;
    });
  };
}
