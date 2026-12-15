import { createServer } from 'node:net';
import { join } from 'node:path';
import { z } from 'zod';
import { readRegularFile, writeFileAtomic } from '../core/atomic.js';
import { defaultExec, type ExecFn } from '../core/exec.js';
import { loadSecrets, redact, secretsEnvFile } from '../core/secrets.js';
import { ensureImage } from '../docker/container.js';
import { kitByName, type KitName } from '../kits/index.js';

/*
 * Run a delivered project so the Owner can try it before approving. The project's code was written by
 * agents, so it only ever runs inside its own container: no anton API key, no anton data, and a web port
 * published on 127.0.0.1 only. The host only runs fixed programs (docker, open, osascript) with arguments.
 */

export type PreviewCommands = { install: string; run?: string; serve?: string; url?: string; test?: string };
export type PreviewDeps = {
  /** docker, open and osascript; never a shell on the host. */
  exec: ExecFn;
  image: (kit: KitName) => Promise<string>;
  envFile: (slug: string) => Promise<string | undefined>;
  /** The project's secret values, redacted from install output before it reaches Slack. */
  secrets: (slug: string) => Promise<Record<string, string>>;
  portFree: (port: number) => Promise<boolean>;
  freePort: () => Promise<number>;
  reachable: (url: string) => Promise<boolean>;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  home: string;
};

const record = z.strictObject({
  project: z.string(), container: z.string(), jobId: z.string(), revision: z.string(),
  startedAt: z.number(), url: z.string().optional(),
});
export type PreviewRecord = z.infer<typeof record>;
const store = z.strictObject({ version: z.literal(1), runs: z.array(record) });

export const PREVIEW_LIFETIME_MS = 30 * 60_000;
const INSTALL_MS = 5 * 60_000;
const READY_MS = 60_000;
// Underscores: a build container is `anton-<slug>` and slugs never hold `_`, so no build can share a sandbox name.
const NAME = /^anton_preview_[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LABEL = 'anton.preview';
const CONTAINER_ID = /^[a-f0-9]{12,64}$/;

export function previewName(slug: string): string {
  const name = `anton_preview_${slug}`;
  if (!NAME.test(name) || name.length > 120) throw new Error(`Invalid preview container name for ${slug}`);
  return name;
}

const file = (home: string) => join(home, 'previews.json');
async function readRuns(home: string): Promise<PreviewRecord[]> {
  const raw = await readRegularFile(file(home));
  if (raw === undefined) return [];
  const parsed = store.safeParse(JSON.parse(raw));
  // A record with any other name is never removed by name: it could be someone else's container.
  return parsed.success ? parsed.data.runs.filter((r) => NAME.test(r.container)) : [];
}
const writeRuns = (home: string, runs: PreviewRecord[]) =>
  writeFileAtomic(file(home), JSON.stringify({ version: 1, runs }, null, 2) + '\n');

async function remove(container: string, deps: PreviewDeps): Promise<void> {
  if (!NAME.test(container)) throw new Error('Invalid preview container name.');
  // A second click (or Stop) while Docker is still removing the same sandbox gets "already in progress": wait it out.
  for (let attempt = 0; ; attempt++) {
    const removed = await deps.exec('docker', ['rm', '-f', container]);
    if (removed.exitCode === 0 || removed.stderr.includes(`No such container: ${container}`)) return;
    if (removed.stderr.includes('already in progress') && attempt < 10) {
      await deps.sleep(1000);
      continue;
    }
    // Docker's own reason, so a one-off failure is diagnosable. The Slack layer redacts secrets from error text.
    const why = removed.stderr.replace(/\s+/g, ' ').trim().slice(0, 160);
    throw new Error('Could not remove the sandbox container.' + (why ? ` Docker said: ${why}` : ''));
  }
}

/** Inside the container only: plan commands are untrusted text. */
const inBox = (name: string, cmd: string, deps: PreviewDeps, detach = false) =>
  deps.exec('docker', ['exec', ...(detach ? ['-d'] : []), name, 'sh', '-lc', cmd]);

function withTimeout<T>(p: Promise<T>, ms: number, deps: PreviewDeps): Promise<T | 'timeout'> {
  return Promise.race([p, deps.sleep(ms).then(() => 'timeout' as const)]);
}

export async function runPreview(
  input: { project: string; jobId: string; revision: string; repoPath: string; kit: KitName; commands: PreviewCommands },
  deps: PreviewDeps,
): Promise<{ ok: boolean; lines: string[] }> {
  const { project, repoPath, commands } = input;
  const name = previewName(project);
  if (!commands.run && !commands.serve) return { ok: false, lines: ['Nothing to run for this project.'] };
  // One run per project: an earlier one is replaced.
  await remove(name, deps);
  await writeRuns(deps.home, (await readRuns(deps.home)).filter((r) => r.project !== project));

  let appUrl: URL | undefined;
  let hostPort: number | undefined;
  if (commands.serve && commands.url) {
    appUrl = new URL(commands.url);
    const appPort = Number(appUrl.port || 80);
    hostPort = (await deps.portFree(appPort)) ? appPort : await deps.freePort();
  }
  const web = appUrl && hostPort;
  const hint = (commands.run ?? commands.test ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ');
  const terminalHint = 'You are inside the sandbox in the project folder.' + (hint ? ' Try: ' + hint : '');
  const envFile = await deps.envFile(project);
  const started = await deps.exec('docker', [
    'run', '-d', '--name', name, '--label', `${LABEL}=${project}`,
    '-v', `${repoPath}:/workspace`, '-w', '/workspace',
    ...(envFile ? ['--env-file', envFile] : []),
    // Servers that read HOST then listen on all interfaces, so the published port reaches them.
    ...(web ? ['--env', 'HOST=0.0.0.0'] : ['--env', 'ANTON_PREVIEW_HINT=' + terminalHint]),
    ...(appUrl && hostPort ? ['-p', `127.0.0.1:${hostPort}:${Number(appUrl.port || 80)}`] : []),
    await deps.image(input.kit), 'sleep', 'infinity',
  ]);
  if (started.exitCode !== 0) return { ok: false, lines: ['Docker could not start the sandbox.'] };

  // The project folder is mounted, so the build's node_modules is already there. Reinstalling would also redo the
  // test-only steps in `install` (a browser download for the tests), which can take minutes before the app starts.
  const hasModules = input.kit === 'web' && (await inBox(name, 'test -d node_modules/.bin', deps)).exitCode === 0;
  const installed = hasModules ? { exitCode: 0, stdout: '', stderr: '' } : await withTimeout(inBox(name, commands.install, deps), INSTALL_MS, deps);
  if (installed === 'timeout' || installed.exitCode !== 0) {
    await remove(name, deps);
    const secrets = await deps.secrets(project).catch(() => ({}));
    const output = installed === 'timeout' ? 'The install took longer than 5 minutes.' : `${installed.stdout}\n${installed.stderr}`;
    const last = redact(output, secrets).split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-20);
    return { ok: false, lines: ['Install failed. Last lines:', ...last] };
  }

  const run: PreviewRecord = { project, container: name, jobId: input.jobId, revision: input.revision, startedAt: deps.now() };
  if (appUrl && hostPort) {
    await inBox(name, commands.serve!, deps, true);
    const local = `http://localhost:${hostPort}${appUrl.pathname}${appUrl.search}`;
    const deadline = deps.now() + READY_MS;
    let ready = false;
    while (!ready && deps.now() < deadline) {
      ready = await deps.reachable(`http://127.0.0.1:${hostPort}${appUrl.pathname}`).catch(() => false);
      if (!ready) await deps.sleep(1000);
    }
    await writeRuns(deps.home, [...(await readRuns(deps.home)), { ...run, url: local }]);
    if (!ready) {
      return { ok: false, lines: [`The app did not answer at ${local} within 60 seconds. It may only listen inside its sandbox. Press Stop to end it.`] };
    }
    const browser = await deps.exec('open', [local]).catch(() => undefined);
    if (browser?.exitCode !== 0) {
      return { ok: false, lines: [`Could not open the browser. The sandbox is running at ${local}.`] };
    }
    return { ok: true, lines: [`Running at ${local}. It stops in 30 minutes, or press Stop.`] };
  }

  await writeRuns(deps.home, [...(await readRuns(deps.home)), run]);
  // The host script contains only the validated name. The container prints the hint as data.
  const shell = 'printf "%s\\n" "$ANTON_PREVIEW_HINT"; unset ANTON_PREVIEW_HINT; exec sh -l';
  const terminalCommand = "docker exec -it " + name + " sh -c '" + shell + "'";
  const script = [
    'tell application "Terminal" to do script ' + JSON.stringify(terminalCommand),
    'tell application "Terminal" to activate',
  ];
  const terminal = await deps.exec('osascript', script.flatMap((line) => ['-e', line])).catch(() => undefined);
  if (terminal?.exitCode !== 0) {
    return { ok: false, lines: ['Could not open Terminal. Press Stop to remove the sandbox.'] };
  }
  return { ok: true, lines: ['A Terminal window opened inside the sandbox.'] };
}

export async function stopPreview(project: string, deps: PreviewDeps): Promise<boolean> {
  const runs = await readRuns(deps.home);
  const mine = runs.filter((r) => r.project === project);
  for (const r of mine) await remove(r.container, deps);
  if (mine.length) await writeRuns(deps.home, runs.filter((r) => r.project !== project));
  return mine.length > 0;
}

/** Remove runs past their 30 minutes, or whose job is no longer at that delivery. Returns what was removed. */
export async function expirePreviews(stillCurrent: (r: PreviewRecord) => Promise<boolean>, deps: PreviewDeps): Promise<PreviewRecord[]> {
  const runs = await readRuns(deps.home);
  const gone: PreviewRecord[] = [];
  for (const r of runs) {
    if (deps.now() - r.startedAt >= PREVIEW_LIFETIME_MS || !(await stillCurrent(r).catch(() => false))) gone.push(r);
  }
  for (const r of gone) await remove(r.container, deps);
  if (gone.length) await writeRuns(deps.home, runs.filter((r) => !gone.includes(r)));
  return gone;
}

/** At service start and stop: no run outlives the service that started it. */
export async function cleanupAll(deps: PreviewDeps): Promise<void> {
  const runs = await readRuns(deps.home);
  for (const r of runs) await remove(r.container, deps);
  // Also any sandbox the records lost (two runs writing the file at once): found by its label.
  const listed = await deps.exec('docker', ['ps', '-aq', '--filter', `label=${LABEL}`]);
  for (const id of listed.exitCode === 0 ? listed.stdout.split('\n').map((l) => l.trim()) : []) {
    if (CONTAINER_ID.test(id)) await deps.exec('docker', ['rm', '-f', id]);
  }
  await writeRuns(deps.home, []);
}

/** Open the folder for reading, never running anything in it. */
export async function openFolder(repoPath: string, deps: Pick<PreviewDeps, 'exec'>): Promise<'vscode' | 'finder'> {
  const code = await deps.exec('open', ['-a', 'Visual Studio Code', repoPath]);
  if (code.exitCode === 0) return 'vscode';
  const finder = await deps.exec('open', [repoPath]);
  if (finder.exitCode !== 0) throw new Error('Could not open the project folder.');
  return 'finder';
}

/** The real effects, for anton serve. */
export function hostPreviewDeps(home: string): PreviewDeps {
  const listen = (port: number) => new Promise<number | undefined>((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(undefined));
    server.listen(port, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : undefined));
    });
  });
  return {
    exec: defaultExec,
    image: (kit) => ensureImage(kitByName(kit)),
    envFile: (slug) => secretsEnvFile(slug),
    secrets: (slug) => loadSecrets(slug),
    portFree: async (port) => (await listen(port)) === port,
    freePort: async () => {
      const port = await listen(0);
      if (!port) throw new Error('No free port on this Mac.');
      return port;
    },
    // Any HTTP answer means the app is up; only a failed connection means it is not.
    reachable: (url) => fetch(url, { signal: AbortSignal.timeout(2000) }).then(() => true, () => false),
    now: Date.now,
    sleep: (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref(); }),
    home,
  };
}
