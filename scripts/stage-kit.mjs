// Stages the compiled agent entry and the locked dependency files into the fallback kit's build context (.stage/).
// Run by `npm run build:image` and by `prepack`, so a published package carries the files the image hash is computed from.
// Dependencies are pinned: the repo's own package.json + package-lock.json are staged, so the image's
// `npm ci --omit=dev` installs exactly the locked versions (including the linux SDK binary).
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const stage = join(root, 'src', 'kits', 'fallback', '.stage');

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const f of ['entry.js', 'pricing.js', 'protocol.js']) cpSync(join(root, 'dist', 'agent', f), join(stage, f));
for (const f of ['package.json', 'package-lock.json']) cpSync(join(root, f), join(stage, f));
