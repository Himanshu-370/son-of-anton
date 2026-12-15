import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CONFLICTS_FILE, readConflicts } from '../../src/stages/conflicts.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'anton-conflicts-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('readConflicts', () => {
  it('is empty when nothing was written', async () => {
    expect(await readConflicts(dir)).toEqual([]);
  });

  it('returns the bullet lines without markers, skips blanks, caps 10 lines of 300 characters', async () => {
    const many = Array.from({ length: 14 }, (_, i) => `- request ${i}`).join('\n');
    await writeFile(join(dir, CONFLICTS_FILE), `\n* first\n\n${many}\n- ${'x'.repeat(400)}\n`);
    const lines = await readConflicts(dir);
    expect(lines).toHaveLength(10);
    expect(lines[0]).toBe('first');
    expect(lines[1]).toBe('request 0');
    await writeFile(join(dir, CONFLICTS_FILE), `- ${'x'.repeat(400)}\n`);
    const [long] = await readConflicts(dir);
    expect(long).toHaveLength(300);
    expect(long!.endsWith('...')).toBe(true);
  });
});
