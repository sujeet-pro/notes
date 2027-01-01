import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const EXCLUDED_DIRS = new Set(['_site', '.git', '.github', '.agents', 'node_modules']);
const RASTER = /\.(png|jpe?g|webp)$/i;
const DISPLAY_WIDTH = 1600;
export const PUBLIC_PREFIX = 'note-images';

function findImages(dir, out = [], inAssets = false) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || EXCLUDED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) findImages(full, out, inAssets || entry.name === '_assets');
    else if (inAssets && RASTER.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * For every `_assets/` image: copies the original (the zoom view and fallback) and writes an AVIF
 * display copy into `public/`. Returns a map of source path to the URLs and dimensions.
 */
export async function buildNoteImages(repoRoot, publicDir) {
  const outRoot = path.join(publicDir, PUBLIC_PREFIX);
  const images = new Map();

  for (const source of findImages(repoRoot)) {
    const rel = path.relative(repoRoot, source).split(path.sep).join('/');
    const avifRel = `${rel}.avif`;
    const original = path.join(outRoot, rel);
    const avif = path.join(outRoot, avifRel);
    const { mtimeMs } = fs.statSync(source);

    fs.mkdirSync(path.dirname(original), { recursive: true });
    if (!fs.existsSync(avif) || fs.statSync(avif).mtimeMs < mtimeMs) {
      fs.copyFileSync(source, original);
      await sharp(source)
        .rotate()
        .resize({ width: DISPLAY_WIDTH, withoutEnlargement: true })
        .avif({ quality: 60, effort: 5 })
        .toFile(avif);
    }

    const { width, height } = await sharp(avif).metadata();
    images.set(source, {
      original: `/${PUBLIC_PREFIX}/${encodeURI(rel)}`,
      avif: `/${PUBLIC_PREFIX}/${encodeURI(avifRel)}`,
      width,
      height,
    });
  }

  return images;
}
