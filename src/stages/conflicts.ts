import { promises as fsp } from 'node:fs';
import { join } from 'node:path';

/** Where a developer notes a reviewer request that an acceptance check forbids (one `- ` line each). */
export const CONFLICTS_FILE = 'conflicts.md';

const MAX_LINES = 10;
const MAX_LINE_CHARS = 300;

/** The lines a developer wrote about requests it could not apply, capped. Written by an agent, so untrusted text. */
export async function readConflicts(jobDir: string): Promise<string[]> {
  let text: string;
  try {
    text = await fsp.readFile(join(jobDir, CONFLICTS_FILE), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return text.split('\n').map((l) => l.replace(/^\s*[-*]\s*/, '').trim()).filter(Boolean)
    .slice(0, MAX_LINES).map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS - 3)}...` : l));
}
