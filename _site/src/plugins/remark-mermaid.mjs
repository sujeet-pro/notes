import { visit } from 'unist-util-visit';

function escapeHtml(str) {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Replaces fenced ```mermaid code blocks with raw containers before
 * Expressive Code / Shiki runs, so Mermaid can render SVGs cleanly on
 * the client and re-render automatically when dark/light theme changes.
 */
export function remarkMermaid() {
  return (tree) => {
    visit(tree, 'code', (node, index, parent) => {
      if (node.lang?.toLowerCase() !== 'mermaid' || !parent || typeof index !== 'number') {
        return;
      }

      const escaped = escapeHtml(node.value);
      parent.children[index] = {
        type: 'html',
        value: `<div class="mermaid-block" data-mermaid-source="${escaped}"><pre class="mermaid-fallback">${escaped}</pre></div>`,
      };
    });
  };
}
