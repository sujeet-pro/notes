import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'astro/config';
import { unified } from '@astrojs/markdown-remark';
import sitemap from '@astrojs/sitemap';
import starlight from '@astrojs/starlight';
import remarkMath from 'remark-math';
import rehypeKatex from 'rehype-katex';
import { remarkRelativeMdLinks } from './src/plugins/remark-relative-md-links.mjs';
import { remarkStripLeadingH1 } from './src/plugins/remark-strip-leading-h1.mjs';
import { remarkGfmAlerts } from './src/plugins/remark-gfm-alerts.mjs';
import { remarkMermaid } from './src/plugins/remark-mermaid.mjs';
import { legacyRedirects } from './src/lib/legacy-redirects.mjs';
import { buildSidebar } from './src/lib/sidebar.mjs';
import { getDraftUrls } from './src/lib/drafts.mjs';
import { buildNoteImages } from './src/lib/note-images.mjs';
import { remarkNoteImages } from './src/plugins/remark-note-images.mjs';

const siteDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(siteDir, '..');
const draftUrls = getDraftUrls(repoRoot);
const buildDate = new Date().toISOString();
const noteImages = await buildNoteImages(repoRoot, path.join(siteDir, 'public'));

// U+FE0E keeps the back arrow as text; without it some systems draw an emoji
function footnoteBackContent(_, reference) {
  const arrow = { type: 'text', value: '\u21A9\uFE0E' };
  if (reference < 2) return [arrow];
  const sup = { type: 'element', tagName: 'sup', properties: {}, children: [{ type: 'text', value: String(reference) }] };
  return [arrow, sup];
}

export default defineConfig({
  site: 'https://notes.sujeet.pro',
  trailingSlash: 'always',
  redirects: {
    ...legacyRedirects,
    '/by-topic': '/topics/',
  },
  integrations: [
    sitemap({
      changefreq: 'daily',
      lastmod: new Date(buildDate),
      filter: (page) => {
        const pathname = new URL(page).pathname;
        if (pathname.startsWith('/architecture/')) return false;
        if (pathname === '/architecture') return false;
        if (draftUrls.has(pathname)) return false;
        return true;
      },
    }),
    starlight({
      title: "Sujeet's Notes",
      description:
        'Engineering notes, system design deep-dives, architecture case studies, and references by Sujeet Jaiswal. Maintained as an evolving Idea Ground with periodic fact-check passes.',
      favicon: '/favicon.svg',
      lastUpdated: true,
      pagefind: true,
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/sujeet-pro/notes',
        },
      ],
      head: [
        {
          tag: 'meta',
          attrs: { name: 'author', content: 'Sujeet Jaiswal' },
        },
        {
          tag: 'meta',
          attrs: { name: 'robots', content: 'index, follow' },
        },
        {
          tag: 'meta',
          attrs: { property: 'og:site_name', content: "Sujeet's Notes" },
        },
      ],
      customCss: ['katex/dist/katex.min.css', './src/styles/custom.css'],
      components: {
        Head: './src/components/Head.astro',
        PageTitle: './src/components/PageTitle.astro',
        EditLink: './src/components/EditLink.astro',
        LastUpdated: './src/components/LastUpdated.astro',
        Footer: './src/components/Footer.astro',
      },
      sidebar: buildSidebar(repoRoot),
    }),
  ],
  markdown: {
    processor: unified({
      remarkPlugins: [
        remarkStripLeadingH1,
        remarkGfmAlerts,
        [remarkRelativeMdLinks, { repoRoot }],
        remarkMermaid,
        [remarkNoteImages, { images: noteImages }],
        remarkMath,
      ],
      rehypePlugins: [rehypeKatex],
      // A visible heading, so numbered citations do not run into the list above them
      remarkRehype: {
        footnoteLabel: 'Citations',
        footnoteLabelProperties: {},
        footnoteBackContent,
      },
    }),
  },
});
