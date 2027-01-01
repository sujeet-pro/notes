import fs from 'node:fs';
import path from 'node:path';
import { DOMAIN_META, formatDomainLabel, formatSlugLabel } from './site-meta.mjs';

const EXCLUDED_DIRS = new Set(['_site', '.git', '.github', 'node_modules', '_assets']);

function readFrontmatterTitle(filePath, fallbackSlug) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fmMatch) {
      const titleMatch = fmMatch[1].match(/^title:\s*(.+)$/m);
      if (titleMatch) {
        let raw = titleMatch[1].trim();
        if (
          (raw.startsWith('"') && raw.endsWith('"')) ||
          (raw.startsWith("'") && raw.endsWith("'"))
        ) {
          raw = raw.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\'", "'");
        }
        if (raw.length > 0) return raw;
      }
    }
  } catch {
    // Fall back to formatted slug
  }
  return formatSlugLabel(fallbackSlug);
}

/**
 * Generates an explicit multi-level Starlight sidebar directly from the parent
 * repo's folder tree (since Starlight's `autogenerate` only scans src/content/docs).
 */
export function buildSidebar(repoRoot) {
  const domainDirs = fs
    .readdirSync(repoRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !EXCLUDED_DIRS.has(d.name))
    .map((d) => d.name);

  const order = Object.keys(DOMAIN_META);
  domainDirs.sort((a, b) => {
    const ai = order.indexOf(a);
    const bi = order.indexOf(b);
    if (ai !== -1 || bi !== -1) {
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    }
    return a.localeCompare(b);
  });

  const sidebar = [
    {
      label: 'Browse',
      items: [
        { label: 'All Articles', link: '/articles/' },
        { label: 'Topics', link: '/topics/' },
      ],
    },
  ];

  for (const domain of domainDirs) {
    const domainPath = path.join(repoRoot, domain);
    const folderDirs = fs
      .readdirSync(domainPath, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && !EXCLUDED_DIRS.has(d.name))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));

    const domainItems = [
      { label: 'Overview', link: `/${domain}/` },
    ];

    for (const folder of folderDirs) {
      const folderPath = path.join(domainPath, folder);
      const mdFiles = fs
        .readdirSync(folderPath, { withFileTypes: true })
        .filter((f) => f.isFile() && f.name.toLowerCase().endsWith('.md'))
        .map((f) => {
          const slug = f.name.replace(/\.md$/i, '');
          const title = readFrontmatterTitle(path.join(folderPath, f.name), slug);
          return {
            label: title,
            link: `/${domain}/${folder}/${slug}/`,
          };
        })
        .sort((a, b) => a.label.localeCompare(b.label));

      if (mdFiles.length === 0) continue;

      domainItems.push({
        label: formatSlugLabel(folder),
        collapsed: true,
        items: [
          { label: `All ${formatSlugLabel(folder)}`, link: `/${domain}/${folder}/` },
          ...mdFiles,
        ],
      });
    }

    if (domainItems.length > 1) {
      sidebar.push({
        label: formatDomainLabel(domain),
        collapsed: true,
        items: domainItems,
      });
    }
  }

  return sidebar;
}
