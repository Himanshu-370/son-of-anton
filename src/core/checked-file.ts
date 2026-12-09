import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

/** Bounded, link-refusing file reads inside a job tree. Shared by the engine and the Slack artifact code. */

export const SPEC_LIMIT = 64 * 1024;
export const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function sameFile(a: { dev: number; ino: number }, b: { dev: number; ino: number }): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

export class ArtifactPreparationError extends Error {
  constructor(public readonly reason: 'artifact-invalid' | 'artifact-unavailable') {
    super(reason);
  }
}

export const invalid = () => new ArtifactPreparationError('artifact-invalid');
export const unavailable = () => new ArtifactPreparationError('artifact-unavailable');

/** Read only a bounded regular file inside the expected tree. Refuse links and directory replacement. */
export async function requireCheckedFile(root: string, parts: readonly string[], limit: number): Promise<Buffer> {
  try {
    if (!parts.length || parts.some((part) => !part || part === '.' || part === '..' || /[/\\\0]/.test(part))) throw invalid();
    const base = await realpath(root);
    if (!(await lstat(root)).isDirectory()) throw invalid();
    const parents = [];
    for (let i = 0; i < parts.length; i++) {
      const path = join(base, ...parts.slice(0, i));
      const info = await lstat(path);
      if (!info.isDirectory()) throw invalid();
      parents.push({ path, info });
    }
    const path = join(base, ...parts);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await handle.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw invalid();
      const bytes = Buffer.alloc(before.size + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      const after = await handle.stat();
      if (length !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw unavailable();
      if (await realpath(path) !== path || !sameFile(after, await lstat(path)) || await realpath(root) !== base) throw invalid();
      for (const parent of parents) {
        const current = await lstat(parent.path);
        if (!current.isDirectory() || !sameFile(current, parent.info)) throw invalid();
      }
      return bytes.subarray(0, length);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof ArtifactPreparationError) throw error;
    if (['ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw invalid();
    throw unavailable();
  }
}

export async function readCheckedFile(root: string, parts: readonly string[], limit: number): Promise<Buffer | undefined> {
  return requireCheckedFile(root, parts, limit).catch(() => undefined);
}

export async function specRevision(jobDir: string): Promise<string | undefined> {
  const bytes = await readCheckedFile(jobDir, ['spec.json'], SPEC_LIMIT);
  return bytes?.length ? hash(bytes) : undefined;
}
