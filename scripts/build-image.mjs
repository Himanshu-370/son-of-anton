// Stages the kit files (scripts/stage-kit.mjs), builds the fallback image, then the web kit image on top of it.
// Run via `npm run build:image` (which runs `npm run build` first).
// The image tag includes a hash of the Dockerfile + .stage/, so any change produces a new tag.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureImage } from '../dist/docker/container.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
await import('./stage-kit.mjs');
const kitDir = join(root, 'src', 'kits', 'fallback');

const fallback = { name: 'fallback', dockerfile: join(kitDir, 'Dockerfile') };
console.log(await ensureImage(fallback));
console.log(await ensureImage({ name: 'web', dockerfile: join(root, 'src', 'kits', 'web', 'Dockerfile'), base: fallback }));
