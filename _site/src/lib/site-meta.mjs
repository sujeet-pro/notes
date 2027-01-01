export const DOMAIN_META = {
  'system-design': {
    label: 'System Design',
    desc: 'Fundamentals, distributed systems, frontend design, case studies, and full design problems.',
  },
  'web-foundations': {
    label: 'Web Foundations',
    desc: 'Networking, DNS, HTTP caching, security, browser APIs, and accessibility.',
  },
  'frontend-engineering': {
    label: 'Frontend Engineering',
    desc: 'Architecture, React internals, design systems, and web performance.',
  },
  'computer-science': {
    label: 'Computer Science',
    desc: 'Algorithms, data structures, and design patterns.',
  },
  'browser-internals': {
    label: 'Browser Internals',
    desc: 'Critical rendering path, JavaScript event loop, V8, Node.js, and libuv.',
  },
  'platform-engineering': {
    label: 'Platform Engineering',
    desc: 'Delivery pipelines, media systems, observability, and experimentation.',
  },
  'leadership-and-career': {
    label: 'Leadership & Career',
    desc: 'Engineering management notes, architecture writing, and interview prep.',
  },
  'developer-experience': {
    label: 'Developer Experience',
    desc: 'Personal projects, specs, and macOS/editor setup notes.',
  },
  'research-and-reference': {
    label: 'Research & Reference',
    desc: 'Paper summaries, math formulas, public APIs, and glossary.',
  },
  'ai-and-tools': {
    label: 'AI & Tools',
    desc: 'Local AI workflows, models, and tooling experiments.',
  },
};

const WORD_OVERRIDES = {
  ai: 'AI',
  api: 'API',
  apis: 'APIs',
  ci: 'CI',
  cd: 'CD',
  css: 'CSS',
  dsa: 'DSA',
  js: 'JS',
  ui: 'UI',
};

export function formatDomainLabel(slug) {
  return DOMAIN_META[slug]?.label ?? formatSlugLabel(slug);
}

export function formatSlugLabel(slug) {
  return slug
    .split('-')
    .map((word) => WORD_OVERRIDES[word.toLowerCase()] ?? (word.charAt(0).toUpperCase() + word.slice(1)))
    .join(' ');
}
