import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { Role } from '../core/config.js';
import { antonHome } from '../core/paths.js';

/** The four Slack bots. Several pipeline roles post through one bot (see `slackRoleFor`). */
export const SLACK_ROLES = ['pm', 'builder', 'qa', 'reviewer'] as const;

export type SlackRole = typeof SLACK_ROLES[number];

/** Which bot speaks for a pipeline role. */
export function slackRoleFor(role: Role): SlackRole {
  switch (role) {
    case 'tech_lead': case 'infra': case 'backend': case 'frontend': return 'builder';
    case 'code_reviewer': case 'security_reviewer': return 'reviewer';
    case 'qa': return 'qa';
    default: return 'pm';
  }
}

/**
 * Names used before the nine bots became four. Saved config, credentials, queued messages and cards still
 * hold them: the old Tech Lead app is now the Builder, the old Code Reviewer app is the Reviewer, and the
 * five others are retired (null).
 */
export const LEGACY_SLACK_ROLES: Record<string, SlackRole | null> = {
  tech_lead: 'builder', code_reviewer: 'reviewer',
  frontend: null, backend: null, infra: null, security_reviewer: null, coach: null,
};

/** A saved role name as a current role; a retired bot's name becomes the PM (its old messages are the PM's now). */
export function currentSlackRole(name: string): SlackRole | undefined {
  if ((SLACK_ROLES as readonly string[]).includes(name)) return name as SlackRole;
  if (name in LEGACY_SLACK_ROLES) return LEGACY_SLACK_ROLES[name] ?? 'pm';
  return undefined;
}

/** A role name from a saved file: current names pass, nine-bot names are mapped (a bad schema here would make a whole file unreadable). */
export const slackRoleSchema = z.preprocess(
  (value) => (typeof value === 'string' ? currentSlackRole(value) ?? value : value),
  z.enum(SLACK_ROLES),
) as z.ZodType<SlackRole>;

/** Saved per-role records from the nine-bot days: keep the ones that map to a current bot, drop the retired ones. */
export function migrateRoleRecord(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(value)) {
    if ((SLACK_ROLES as readonly string[]).includes(name)) out[name] = entry;
  }
  for (const [name, entry] of Object.entries(value)) {
    const mapped = name in LEGACY_SLACK_ROLES ? LEGACY_SLACK_ROLES[name] : undefined;
    if (mapped && !(mapped in out)) out[mapped] = entry;
  }
  return out;
}

export const teamIdSchema = z.string().regex(/^T[A-Z0-9]+$/);
export const userIdSchema = z.string().regex(/^[UW][A-Z0-9]+$/);
export const appIdSchema = z.string().regex(/^A[A-Z0-9]+$/);
export const channelIdSchema = z.string().regex(/^[CG][A-Z0-9]+$/);
export const roleIdentitySchema = z.strictObject({ appId: appIdSchema, botUserId: userIdSchema });
export const roleCredentialsSchema = z.strictObject({
  appToken: z.string().regex(/^xapp-[^\s\p{Cc}]+$/u),
  botToken: z.string().regex(/^xoxb-[^\s\p{Cc}]+$/u),
});

const configSchema = z.strictObject({
  teamId: teamIdSchema,
  ownerId: userIdSchema,
  channelId: channelIdSchema,
  roles: z.preprocess(migrateRoleRecord, z.record(z.enum(SLACK_ROLES), roleIdentitySchema)),
}).refine(({ roles, ownerId }) => {
  const entries = Object.values(roles);
  return new Set(entries.map(({ appId }) => appId)).size === SLACK_ROLES.length
    && new Set(entries.map(({ botUserId }) => botUserId)).size === SLACK_ROLES.length
    && entries.every(({ botUserId }) => botUserId !== ownerId);
});

const credentialsSchema = z.preprocess(migrateRoleRecord, z.record(z.enum(SLACK_ROLES), roleCredentialsSchema)) as z.ZodType<Record<SlackRole, z.infer<typeof roleCredentialsSchema>>>;

export type SlackConfig = z.infer<typeof configSchema>;
export type SlackCredentials = z.infer<typeof credentialsSchema>;
type SlackFile = 'config.json' | 'credentials.json' | 'setup.json' | 'setup-credentials.json' | 'actions.json' | 'chat-budget.json';
const dir = (home: string) => join(home, 'slack');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export async function slackDirectory(home: string, create = false): Promise<string | undefined> {
  const path = dir(home);
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path).catch((error: unknown) => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (!info) return undefined;
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o700) {
    throw new Error('The Slack directory must be owned by you, have permissions 0700, and be a real directory.');
  }
  return path;
}

export async function readSlackFile<T>(home: string, name: SlackFile, schema: z.ZodType<T>): Promise<T | undefined> {
  const folder = await slackDirectory(home);
  if (!folder) return undefined;
  const handle = await open(join(folder, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch((error: unknown) => {
      if (missing(error)) return undefined;
      throw new Error(`Cannot safely open Slack ${name}.`);
    });
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o7777) !== 0o600) {
      throw new Error(`Slack ${name} must be a regular file owned by you with permissions 0600.`);
    }
    try {
      return schema.parse(JSON.parse(await handle.readFile('utf8')));
    } catch {
      throw new Error(`Cannot read valid data from Slack ${name}.`);
    }
  } finally {
    await handle.close();
  }
}

/** The generic atomic writer uses the default file mode. These files must be private from creation. */
export async function writeSlackFile(home: string, name: SlackFile, data: unknown): Promise<void> {
  const folder = (await slackDirectory(home, true))!;
  const path = join(folder, name);
  const tmp = join(folder, `.${name}.${randomUUID()}.tmp`);
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(JSON.stringify(data, null, 2) + '\n');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
    const directory = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

export function loadSlackConfig(home = antonHome()): Promise<SlackConfig | undefined> {
  return readSlackFile(home, 'config.json', configSchema);
}

export function loadSlackCredentials(home = antonHome()): Promise<SlackCredentials | undefined> {
  return readSlackFile(home, 'credentials.json', credentialsSchema);
}
