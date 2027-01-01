import { CONTINUE, SKIP, visit } from 'unist-util-visit';

const ALERT_TYPES = {
  NOTE: { cls: 'note', title: 'Note' },
  TIP: { cls: 'tip', title: 'Tip' },
  IMPORTANT: { cls: 'important', title: 'Important' },
  WARNING: { cls: 'caution', title: 'Warning' },
  CAUTION: { cls: 'danger', title: 'Caution' },
};

const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n|$)/i;

/**
 * Converts GitHub Flavored Markdown alerts (`> [!NOTE]`, `> [!TIP]`,
 * `> [!IMPORTANT]`, `> [!WARNING]`, `> [!CAUTION]`) into native Starlight
 * `<aside class="starlight-aside ...">` elements while preserving all inner
 * markdown (links, code, lists, math, tables).
 */
export function remarkGfmAlerts() {
  return (tree) => {
    visit(tree, 'blockquote', (node, index, parent) => {
      if (!parent || typeof index !== 'number' || !node.children?.length) {
        return CONTINUE;
      }

      const first = node.children[0];
      if (first?.type !== 'paragraph' || !first.children?.length) {
        return CONTINUE;
      }

      const firstInline = first.children[0];
      if (firstInline?.type !== 'text') {
        return CONTINUE;
      }

      const match = ALERT_RE.exec(firstInline.value);
      if (!match) {
        return CONTINUE;
      }

      const key = match[1].toUpperCase();
      const spec = ALERT_TYPES[key];
      if (!spec) {
        return CONTINUE;
      }

      // Strip the `[!TYPE]` marker line from the first text node
      const rest = firstInline.value.slice(match[0].length);
      const updatedFirstChildren = [...first.children];
      if (rest.length > 0) {
        updatedFirstChildren[0] = { ...firstInline, value: rest };
      } else {
        updatedFirstChildren.shift();
        // Also strip a leading hard break created by `> [!NOTE]\n> body`
        if (updatedFirstChildren[0]?.type === 'break') {
          updatedFirstChildren.shift();
        }
      }

      const bodyChildren = [...node.children];
      if (updatedFirstChildren.length > 0) {
        bodyChildren[0] = { ...first, children: updatedFirstChildren };
      } else {
        bodyChildren.shift();
      }

      const titleNode = {
        type: 'paragraph',
        data: {
          hName: 'p',
          hProperties: {
            className: ['starlight-aside__title'],
            'aria-hidden': 'true',
          },
        },
        children: [{ type: 'text', value: spec.title }],
      };

      const contentNode = {
        type: 'paragraph',
        data: {
          hName: 'div',
          hProperties: { className: ['starlight-aside__content'] },
        },
        children: bodyChildren,
      };

      const classes =
        spec.cls === 'important'
          ? ['starlight-aside', 'starlight-aside--note', 'starlight-aside--important']
          : ['starlight-aside', `starlight-aside--${spec.cls}`];

      parent.children[index] = {
        type: 'blockquote',
        data: {
          hName: 'aside',
          hProperties: {
            className: classes,
            'aria-label': spec.title,
          },
        },
        children: [titleNode, contentNode],
      };

      return SKIP;
    });
  };
}
