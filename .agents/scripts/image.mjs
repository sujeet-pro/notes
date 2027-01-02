#!/usr/bin/env node
// Optional image helper. `import` needs sharp (from _site/node_modules); `comfy` also needs a local ComfyUI
// with the same model files as the sujeet.pro pipeline.
import fs from 'node:fs';
import path from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(path.join(root, '_site', 'package.json'));
const COMFY = (process.env.COMFYUI_URL || 'http://127.0.0.1:8188').replace(/\/+$/, '');
const MODEL = {
  unet: process.env.COMFY_UNET || 'lustify-v10-krea-turbo-fp8.safetensors',
  clip: process.env.COMFY_CLIP || 'qwen3vl_4b_fp8_scaled.safetensors',
  vae: process.env.COMFY_VAE || 'qwen_image_vae.safetensors',
};

const graph = (prompt, seed) => ({
  1: { class_type: 'UNETLoader', inputs: { unet_name: MODEL.unet, weight_dtype: 'fp8_e4m3fn' } },
  2: { class_type: 'CLIPLoader', inputs: { clip_name: MODEL.clip, type: 'krea2', device: 'default' } },
  3: { class_type: 'VAELoader', inputs: { vae_name: MODEL.vae } },
  4: { class_type: 'ModelSamplingAuraFlow', inputs: { model: ['1', 0], shift: 4 } },
  5: { class_type: 'CLIPTextEncode', inputs: { clip: ['2', 0], text: prompt } },
  6: { class_type: 'ConditioningZeroOut', inputs: { conditioning: ['5', 0] } },
  7: { class_type: 'EmptyLatentImage', inputs: { width: 1360, height: 768, batch_size: 1 } },
  8: {
    class_type: 'KSampler',
    inputs: { model: ['4', 0], positive: ['5', 0], negative: ['6', 0], latent_image: ['7', 0], seed, steps: 8, cfg: 1, sampler_name: 'euler', scheduler: 'beta', denoise: 1 },
  },
  9: { class_type: 'VAEDecode', inputs: { samples: ['8', 0], vae: ['3', 0] } },
  10: { class_type: 'SaveImage', inputs: { images: ['9', 0], filename_prefix: 'notes' } },
});

async function request(pathname, body) {
  const res = await fetch(`${COMFY}${pathname}`, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
  if (!res.ok) throw new Error(`ComfyUI ${pathname}: HTTP ${res.status} ${(await res.text()).slice(0, 400)}`);
  return res;
}

async function render(prompt) {
  const { prompt_id: id } = await (await request('/prompt', { prompt: graph(prompt, randomInt(2 ** 47)), client_id: randomUUID() })).json();
  const deadline = Date.now() + 900_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    const entry = (await (await request(`/history/${id}`)).json())[id];
    if (!entry) continue;
    const image = Object.values(entry.outputs ?? {}).flatMap((o) => o.images ?? [])[0];
    if (!image) throw new Error('ComfyUI finished without an image; check its log');
    const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder ?? '', type: image.type ?? 'output' });
    return Buffer.from(await (await request(`/view?${query}`)).arrayBuffer());
  }
  throw new Error('ComfyUI render timed out');
}

async function save(source, note, slug) {
  const sharp = require('sharp');
  const stem = [path.basename(note, '.md'), slug].filter(Boolean).join('-');
  const dir = path.join(path.dirname(note), '_assets');
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${stem}.webp`);
  await sharp(source).resize({ width: 2400, withoutEnlargement: true }).webp({ quality: 90 }).toFile(out);
  console.log(`saved ${path.relative(root, out)}\n![<alt text>](./_assets/${stem}.webp)`);
}

const args = process.argv.slice(2);
const at = args.indexOf('--name');
const slug = at >= 0 ? args.splice(at, 2)[1] : undefined;
const [command, a, b] = args;

if (command === 'import' && a && b) {
  await save(a, b, slug);
} else if (command === 'comfy' && a) {
  const stem = [path.basename(a, '.md'), slug].filter(Boolean).join('-');
  const promptFile = path.join(path.dirname(a), '_assets', `${stem}.prompt.md`);
  if (!fs.existsSync(promptFile)) throw new Error(`write the prompt first: ${promptFile}`);
  await save(await render(fs.readFileSync(promptFile, 'utf8').trim()), a, slug);
} else {
  console.error('usage: image.mjs import <image> <note.md> [--name slug] | comfy <note.md> [--name slug]');
  process.exitCode = 2;
}
