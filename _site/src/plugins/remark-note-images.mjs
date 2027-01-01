import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { visit } from 'unist-util-visit';

const escapeAttr = (str) => str.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** Renders `_assets/` images as AVIF with the original as fallback and click-to-zoom target. */
export function remarkNoteImages({ images }) {
  return (tree, file) => {
    const rawPath = file.path || file.history?.[0];
    if (!rawPath) return;
    const filePath = rawPath.startsWith('file://') ? fileURLToPath(rawPath) : rawPath;

    visit(tree, 'image', (node, index, parent) => {
      if (!parent || typeof index !== 'number' || /^([a-z]+:|\/)/i.test(node.url)) return;
      const image = images.get(path.resolve(path.dirname(filePath), decodeURIComponent(node.url)));
      if (!image) return;

      const alt = escapeAttr(node.alt ?? '');
      const picture = `<picture><source type="image/avif" srcset="${image.avif}"><img src="${image.original}" alt="${alt}" width="${image.width}" height="${image.height}" loading="lazy" decoding="async"></picture>`;
      parent.children[index] = {
        type: 'html',
        value: parent.type === 'link' ? picture : `<a class="note-image" href="${image.original}">${picture}</a>`,
      };
    });
  };
}
