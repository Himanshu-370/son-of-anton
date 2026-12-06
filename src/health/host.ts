import Anthropic from '@anthropic-ai/sdk';
import { readdir, stat, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { budgetSettings, loadAntonConfig } from '../core/anton-config.js';
import { keychainHasAnthropicKey } from '../core/api-key.js';
import { readRegularFile } from '../core/atomic.js';
import { defaultExec } from '../core/exec.js';
import { currentJobId } from '../core/job.js';
import { isRunning } from '../core/lock.js';
import { antonHome, jobDir } from '../core/paths.js';
import { listProjects } from '../core/registry.js';
import { activeMonthlyCap, readMonthlySpend } from '../core/spend-log.js';
import { loadSlackConfig, loadSlackCredentials } from '../slack/config.js';
import { slackSetupApi } from '../slack/setup-api.js';
import { loadState } from '../core/state.js';
import { kitImageTag, packageVersion } from '../docker/container.js';
import { fallbackKit } from '../kits/fallback/index.js';
import { webKit } from '../kits/web/index.js';
import type { HealthDeps, KeyTest, ProjectHealth } from './checks.js';

/** The real effects for `anton doctor` and `anton init`. */

const exists = (path: string) => stat(path).then(() => true, () => false);

/** One-token request to the cheapest model. Costs a fraction of a cent. */
export async function testApiKey(env: NodeJS.ProcessEnv = process.env): Promise<KeyTest> {
  try {
    await new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: 15_000 }).messages.create({
      model: 'claude-haiku-5-5',
      max_tokens: 1,
      messages: [{ role: 'user', content: 'hi' }],
    });
    return { ok: true };
  } catch (e) {
    const err = e as { status?: number; message?: string };
    return { ok: false, ...(err.status === undefined ? {} : { status: err.status }), message: err.message };
  }
}

async function newestLogAgeMinutes(dir: string, now: number): Promise<number | undefined> {
  try {
    const logs = join(dir, 'logs');
    const times = await Promise.all((await readdir(logs)).map(async (f) => (await stat(join(logs, f))).mtimeMs));
    return times.length === 0 ? undefined : Math.floor((now - Math.max(...times)) / 60_000);
  } catch {
    return undefined;
  }
}

async function projectHealth(now: number): Promise<ProjectHealth[]> {
  const out: ProjectHealth[] = [];
  for (const p of await listProjects()) {
    try {
      const dir = jobDir(p.repoPath, await currentJobId(p.repoPath));
      const s = await loadState(dir);
      const running = (await isRunning(p.repoPath)).running;
      out.push({
        name: p.name,
        stage: s.stage,
        running,
        ...(s.pauseReason ? { pauseReason: s.pauseReason } : {}),
        ...(running ? { silentMinutes: await newestLogAgeMinutes(dir, now) } : {}),
      });
    } catch {
      // A project doctor cannot read is left to `anton status`, which names the error.
    }
  }
  return out;
}

export function hostHealthDeps(env: NodeJS.ProcessEnv = process.env, home = antonHome()): HealthDeps {
  return {
    platform: process.platform,
    nodeVersion: process.versions.node,
    version: packageVersion(),
    uid: process.getuid?.(),
    freeDiskGb: async () => {
      try {
        const s = await statfs(home).catch(() => statfs(homedir()));
        return Math.floor((s.bavail * s.bsize) / 1e9);
      } catch {
        return undefined;
      }
    },
    exec: defaultExec,
    expectedImages: async () => {
      try {
        return { fallback: (await kitImageTag(fallbackKit)).tag, web: (await kitImageTag(webKit)).tag };
      } catch {
        return undefined;
      }
    },
    hasApiKey: async () => Boolean(env.ANTHROPIC_API_KEY) || keychainHasAnthropicKey({ env }),
    keyTest: () => testApiKey(env),
    loadConfig: async () => { await loadAntonConfig(home); },
    spend: async () => {
      const cap = await activeMonthlyCap(budgetSettings(await loadAntonConfig(home)).monthlyUsd, home);
      const { settledUsd, reservedUsd } = await readMonthlySpend(new Date().toISOString().slice(0, 7), home);
      return { settledUsd, reservedUsd, ...(cap === undefined ? {} : { capUsd: cap }) };
    },
    slackInstalled: () => exists(join(home, 'slack', 'config.json')),
    slackHealth: async () => {
      const raw = await readRegularFile(join(home, 'slack', 'service-health.json'));
      try {
        return raw ? (JSON.parse(raw) as { roles?: Record<string, string> }).roles : undefined;
      } catch {
        return undefined;
      }
    },
    slackChannels: async () => {
      try {
        const [config, creds] = await Promise.all([loadSlackConfig(home), loadSlackCredentials(home)]);
        const token = creds?.pm?.botToken;
        if (!config || !token) return undefined;
        // Project channels leave an outbox file named outbox-<team>-<channel>.json.
        const fromOutbox = (await readdir(join(home, 'slack'))).flatMap((f) => /^outbox-[A-Z0-9]+-([CG][A-Z0-9]+)\.json$/.exec(f)?.[1] ?? []);
        const ids = [...new Set([config.channelId, ...fromOutbox])];
        const out: Array<{ id: string; archived: boolean }> = [];
        for (const id of ids) {
          const info = await slackSetupApi.channelInfo(token, id).catch(() => undefined);
          if (info) out.push({ id, archived: info.isArchived });
        }
        return out;
      } catch {
        return undefined;
      }
    },
    projects: () => projectHealth(Date.now()),
  };
}
