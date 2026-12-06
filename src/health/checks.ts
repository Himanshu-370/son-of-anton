import type { ExecFn } from '../core/exec.js';

/*
 * Health checks for `anton doctor` and `anton init`. Each check is a pure function over injected effects, so tests
 * never touch Docker, the Keychain or the network. A check never changes anything and never spends more than the
 * one-token API test in keyTest.
 */

const KITS = ['fallback', 'web'] as const;

export type Status = 'pass' | 'warn' | 'fail' | 'skip';
export type CheckResult = { id: string; title: string; status: Status; message: string; fix?: string };
type Outcome = Omit<CheckResult, 'id' | 'title'>;

/** Result of one tiny request to the Messages API. `message` is for matching only and is never shown. */
export type KeyTest = { ok: true } | { ok: false; status?: number; message?: string };
export type ProjectHealth = {
  name: string;
  stage: string;
  running: boolean;
  pauseReason?: string;
  /** Minutes since the job's log last changed; only meaningful while it is running. */
  silentMinutes?: number;
};

export type HealthDeps = {
  platform: NodeJS.Platform;
  nodeVersion: string;
  /** The anton package version, the first part of a kit image tag. */
  version: string;
  uid?: number;
  freeDiskGb: () => Promise<number | undefined>;
  /** docker and launchctl; never a shell. */
  exec: ExecFn;
  /** The exact image tags this checkout expects, or undefined when they cannot be computed (not staged). */
  expectedImages: () => Promise<Record<(typeof KITS)[number], string> | undefined>;
  hasApiKey: () => Promise<boolean>;
  keyTest: () => Promise<KeyTest>;
  /** Throws with the reason when ~/anton/config.yaml cannot be used. */
  loadConfig: () => Promise<void>;
  spend: () => Promise<{ settledUsd: number; reservedUsd: number; capUsd?: number }>;
  slackInstalled: () => Promise<boolean>;
  slackHealth: () => Promise<Record<string, string> | undefined>;
  /** Slack channels Anton posts to, or undefined when they cannot be read. */
  slackChannels: () => Promise<Array<{ id: string; archived: boolean }> | undefined>;
  projects: () => Promise<ProjectHealth[]>;
};

const pass = (message: string): Outcome => ({ status: 'pass', message });
const money = (n: number) => `$${n.toFixed(2)}`;
export const SILENT_MINUTES = 10;
const SERVICE = 'com.son-of-anton.slack';

export async function machineCheck(d: HealthDeps): Promise<Outcome> {
  if (d.platform !== 'darwin') return { status: 'fail', message: 'Anton supports macOS only for now.' };
  if (Number(d.nodeVersion.split('.')[0]) < 22) {
    return { status: 'fail', message: `Node 22 or newer is needed. You have ${d.nodeVersion}.`, fix: 'Install it with: brew install node' };
  }
  const gb = await d.freeDiskGb();
  if (gb !== undefined && gb < 5) {
    return { status: 'fail', message: `Only ${gb} GB free. Anton needs about 10 GB for its Docker images.`, fix: 'Free some disk space and try again.' };
  }
  if (gb !== undefined && gb < 10) {
    return { status: 'warn', message: `Only ${gb} GB free. Anton needs about 10 GB for its Docker images.`, fix: 'Free some disk space.' };
  }
  return pass(`macOS, Node ${d.nodeVersion}${gb === undefined ? '' : `, ${gb} GB free`}.`);
}

export async function dockerCheck(d: HealthDeps): Promise<Outcome> {
  let result;
  try {
    result = await d.exec('docker', ['info']);
  } catch {
    return { status: 'fail', message: 'Docker Desktop is not installed.', fix: 'Get it from https://www.docker.com/products/docker-desktop' };
  }
  if (result.exitCode === 0) return pass('Docker is running.');
  return { status: 'fail', message: "Docker isn't running.", fix: 'Start Docker Desktop, wait for the whale icon to stop moving, then try again.' };
}

export async function apiKeyCheck(d: HealthDeps): Promise<Outcome> {
  return (await d.hasApiKey()) ? pass('An API key is saved.') : { status: 'fail', message: 'No API key found.', fix: 'Run: anton init' };
}

/** Maps the test call to a plain-English result. Error text from the API is matched, never repeated. */
export function classifyKeyTest(result: KeyTest): Outcome {
  if (result.ok) return pass('API key works.');
  if (result.status === 401) {
    return { status: 'fail', message: 'That API key was rejected.', fix: 'Check that you copied the whole key from console.anthropic.com/settings/keys.' };
  }
  if (result.status === 400 && /credit balance is too low/i.test(result.message ?? '')) {
    return { status: 'fail', message: 'The key is valid but your credit balance is too low.', fix: 'Add credit at console.anthropic.com/settings/billing, then try again.' };
  }
  if (result.status === 429) {
    return { status: 'warn', message: 'Anthropic is rate limiting this key.', fix: 'Wait a minute and try again.' };
  }
  if (result.status !== undefined) {
    return { status: 'warn', message: `Anthropic answered the test request with an error (status ${result.status}).`, fix: 'Try again in a minute.' };
  }
  return { status: 'warn', message: 'Could not reach api.anthropic.com.', fix: 'Check your internet connection.' };
}

export async function apiCreditCheck(d: HealthDeps): Promise<Outcome> {
  if (!(await d.hasApiKey())) return { status: 'skip', message: 'No API key to test.' };
  return classifyKeyTest(await d.keyTest());
}

export async function imagesCheck(d: HealthDeps): Promise<Outcome> {
  let listing;
  try {
    listing = await d.exec('docker', ['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}']);
  } catch {
    return { status: 'skip', message: 'Could not ask Docker for its images.' };
  }
  if (listing.exitCode !== 0) return { status: 'skip', message: 'Could not ask Docker for its images.' };
  const tags = listing.stdout.split('\n').map((l) => l.trim());
  // Exact tags include the content hash, so an image built from older files does not count as ready.
  const expected = await d.expectedImages().catch(() => undefined);
  const missing = KITS.filter((k) => expected ? !tags.includes(expected[k]) : !tags.some((t) => t.startsWith(`anton/kit-${k}:${d.version}-`)));
  if (missing.length === 0) return pass('Both kit images are ready.');
  const names = missing.join(' and ');
  return { status: 'fail', message: `The ${names} ${missing.length === 1 ? 'image is' : 'images are'} missing or out of date.`, fix: 'Run: anton init' };
}

export async function configCheck(d: HealthDeps): Promise<Outcome> {
  try {
    await d.loadConfig();
    return pass('config.yaml is valid.');
  } catch (e) {
    return { status: 'fail', message: `config.yaml has a problem: ${e instanceof Error ? e.message : String(e)}`, fix: 'Edit ~/anton/config.yaml and fix that line.' };
  }
}

export async function spendCheck(d: HealthDeps): Promise<Outcome> {
  const { settledUsd, reservedUsd, capUsd } = await d.spend();
  if (capUsd === undefined) return { status: 'skip', message: 'No monthly cap is set.' };
  const raise = 'Raise budget.monthlyUsd in ~/anton/config.yaml, or stop a running job.';
  if (settledUsd >= capUsd) return { status: 'fail', message: `You have spent ${money(settledUsd)} of your ${money(capUsd)} monthly cap.`, fix: raise };
  if (settledUsd + reservedUsd >= capUsd) {
    return {
      status: 'fail',
      message: `${money(reservedUsd)} of your ${money(capUsd)} monthly cap is held for jobs in progress or interrupted, so new jobs are blocked even though you have spent only ${money(settledUsd)}.`,
      fix: raise,
    };
  }
  if (settledUsd + reservedUsd >= capUsd * 0.8) {
    return { status: 'warn', message: `You have used ${money(settledUsd + reservedUsd)} of your ${money(capUsd)} monthly cap, including money held for jobs that are running or were interrupted.` };
  }
  return pass(`${money(settledUsd)} spent of your ${money(capUsd)} monthly cap.`);
}

export async function slackServiceCheck(d: HealthDeps): Promise<Outcome> {
  if (!(await d.slackInstalled())) return { status: 'skip', message: 'Slack is not set up.' };
  const printed = await d.exec('launchctl', ['print', `gui/${d.uid ?? 501}/${SERVICE}`]).catch(() => undefined);
  if (!printed || printed.exitCode !== 0 || !/state = running/.test(printed.stdout)) {
    return {
      status: 'fail',
      message: 'The Slack service is not running.',
      fix: `Start it with: launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/${SERVICE}.plist`,
    };
  }
  const bots = await d.slackHealth();
  const offline = Object.entries(bots ?? {}).filter(([, state]) => state !== 'connected').map(([role]) => role);
  if (offline.length > 0) {
    return { status: 'warn', message: `${offline.join(', ')} ${offline.length === 1 ? 'is' : 'are'} offline.`, fix: `Restart the service: launchctl kickstart -k gui/$(id -u)/${SERVICE}` };
  }
  return pass('The Slack service is running.');
}

export async function slackChannelsCheck(d: HealthDeps): Promise<Outcome> {
  if (!(await d.slackInstalled())) return { status: 'skip', message: 'Slack is not set up.' };
  const channels = await d.slackChannels();
  if (!channels) return { status: 'skip', message: 'Could not read the Slack channels.' };
  const archived = channels.filter((c) => c.archived);
  if (archived.length === 0) return pass('No archived channels.');
  return {
    status: 'fail',
    message: archived.map((c) => `Slack channel ${c.id} is archived, so Anton cannot post there.`).join(' '),
    fix: 'Unarchive the channel in Slack, or abandon its project: anton abandon <project>',
  };
}

export async function projectsCheck(d: HealthDeps): Promise<Outcome> {
  const projects = await d.projects();
  if (projects.length === 0) return { status: 'skip', message: 'No projects yet.' };
  const problems: Array<{ message: string; fix: string }> = [];
  for (const p of projects) {
    if (p.running && (p.silentMinutes ?? 0) > SILENT_MINUTES) {
      problems.push({
        message: `${p.name} has been in ${p.stage} for ${p.silentMinutes} minutes with no log activity. It may be stuck.`,
        fix: `If it stays quiet: anton stop ${p.name}, then anton resume ${p.name}`,
      });
    } else if (p.pauseReason) {
      problems.push({ message: `${p.name} is paused: ${p.pauseReason}.`, fix: `Run: anton resume ${p.name}` });
    }
  }
  if (problems.length === 0) return pass(`${projects.length} project${projects.length === 1 ? '' : 's'}, none stuck.`);
  return { status: 'warn', message: problems.map((p) => p.message).join(' '), fix: problems.map((p) => p.fix).join('; ') };
}

const CHECKS: Array<[string, string, (d: HealthDeps) => Promise<Outcome>]> = [
  ['machine', 'Machine', machineCheck],
  ['docker', 'Docker', dockerCheck],
  ['api-key', 'API key', apiKeyCheck],
  ['api-credit', 'API credit', apiCreditCheck],
  ['images', 'Images', imagesCheck],
  ['config', 'Config', configCheck],
  ['spend', 'Spend', spendCheck],
  ['slack', 'Slack service', slackServiceCheck],
  ['slack-channels', 'Slack channels', slackChannelsCheck],
  ['projects', 'Projects', projectsCheck],
];

/** Runs one check by id. A check that throws is reported as a failure, never a crash. */
export async function runCheck(id: string, d: HealthDeps): Promise<CheckResult> {
  const [, title, run] = CHECKS.find(([i]) => i === id)!;
  try {
    return { id, title, ...(await run(d)) };
  } catch (e) {
    return { id, title, status: 'fail', message: `Could not run this check: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export async function runChecks(d: HealthDeps): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const [id] of CHECKS) results.push(await runCheck(id, d));
  return results;
}

const MARK: Record<Status, string> = { pass: '✓', warn: '!', fail: '✗', skip: '-' };

export function formatReport(results: CheckResult[]): string[] {
  const lines: string[] = [];
  for (const r of results) {
    lines.push(`${MARK[r.status]} ${r.title}: ${r.message}`);
    if (r.fix) lines.push(`  Fix: ${r.fix}`);
  }
  const problems = results.filter((r) => r.status === 'fail').length;
  const warnings = results.filter((r) => r.status === 'warn').length;
  lines.push('');
  lines.push(
    problems + warnings === 0
      ? 'Everything looks healthy.'
      : `${problems} problem${problems === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}.`,
  );
  return lines;
}
