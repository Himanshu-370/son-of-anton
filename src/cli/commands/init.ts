import { mkdir, stat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { KEYCHAIN_SERVICE } from '../../core/api-key.js';
import { writeFileAtomic } from '../../core/atomic.js';
import { defaultExec } from '../../core/exec.js';
import { antonHome } from '../../core/paths.js';
import { ensureImage } from '../../docker/container.js';
import { classifyKeyTest, formatReport, runCheck, type CheckResult, type HealthDeps } from '../../health/checks.js';
import { hostHealthDeps } from '../../health/host.js';
import { fallbackKit } from '../../kits/fallback/index.js';
import { webKit } from '../../kits/web/index.js';
import { guard, resolveDeps, type CliDeps } from '../deps.js';
import { slackSetupCommand } from './slack.js';

export const PRESETS = ['economy', 'balanced', 'best'] as const;
export type InitSettings = { monthlyUsd: number; preset: (typeof PRESETS)[number] };
const DEFAULT_CAP = 10;

/** Every effect `anton init` has. The defaults are the real ones; tests pass fakes. */
export type InitDeps = {
  health: HealthDeps;
  /** Where a typed key is kept for this run only; never written to disk by init. */
  env: NodeJS.ProcessEnv;
  prompt: (question: string, o?: { hidden?: boolean }) => Promise<string>;
  confirm: (question: string, defaultYes: boolean) => Promise<boolean>;
  saveKey: (key: string) => Promise<void>;
  buildImages: () => Promise<void>;
  configExists: () => Promise<boolean>;
  writeConfig: (s: InitSettings) => Promise<void>;
  /** Free check that the built image starts. */
  runSmoke: () => Promise<boolean>;
  runSlackSetup: () => Promise<number>;
};

/** Writes ~/anton/config.yaml unless one exists. Never edits a file the user already has. */
export async function writeInitConfig(s: InitSettings, home = antonHome()): Promise<'written' | 'kept'> {
  const path = join(home, 'config.yaml');
  if (await stat(path).then(() => true, () => false)) return 'kept';
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFileAtomic(path, `budget:\n  monthlyUsd: ${s.monthlyUsd}\nmodels:\n  preset: ${s.preset}\n`);
  return 'written';
}

async function ask(question: string, hidden: boolean): Promise<string> {
  if (!process.stdin.isTTY) throw new Error('Run anton init in an interactive terminal, or use --yes with ANTHROPIC_API_KEY set.');
  // Hidden input keeps readline's line editing but gives it nowhere to echo.
  const rl = createInterface({ input: process.stdin, output: hidden ? undefined : process.stdout, terminal: true, historySize: 0 });
  try {
    if (hidden) {
      process.stdout.write(`${question} (input hidden): `);
      return await new Promise((resolve) => { rl.once('line', resolve); rl.once('close', () => resolve('')); });
    }
    return await rl.question(`${question} `);
  } finally {
    rl.close();
    if (hidden) process.stdout.write('\n');
  }
}

export function hostInitDeps(env: NodeJS.ProcessEnv = process.env): InitDeps {
  return {
    health: hostHealthDeps(env),
    env,
    prompt: (q, o) => ask(q, o?.hidden ?? false).then((a) => a.trim()),
    confirm: async (q, def) => {
      const a = (await ask(`${q} ${def ? '[Y/n]' : '[y/N]'}`, false)).trim().toLowerCase();
      return a === '' ? def : a.startsWith('y');
    },
    // The key is passed to `security` as an argument, so it is visible to other processes on this Mac for a moment.
    saveKey: async (key) => {
      const r = await defaultExec('/usr/bin/security', ['add-generic-password', '-a', userInfo().username, '-s', KEYCHAIN_SERVICE, '-w', key, '-U']);
      if (r.exitCode !== 0) throw new Error('Could not save the key to the macOS Keychain.');
    },
    buildImages: async () => {
      // ANTON_IMAGE_REGISTRY (for example ghcr.io/<owner>) makes init pull published images before building them.
      const registry = env.ANTON_IMAGE_REGISTRY || undefined;
      await ensureImage(webKit, undefined, { registry });
      await ensureImage(fallbackKit, undefined, { registry });
    },
    configExists: () => stat(join(antonHome(), 'config.yaml')).then(() => true, () => false),
    writeConfig: async (s) => { await writeInitConfig(s); },
    runSmoke: async () => {
      const tag = await ensureImage(fallbackKit, undefined, { registry: env.ANTON_IMAGE_REGISTRY || undefined });
      return (await defaultExec('docker', ['run', '--rm', tag, 'node', '--version'])).exitCode === 0;
    },
    runSlackSetup: () => slackSetupCommand(),
  };
}

/** `anton init`: takes a Mac from nothing to a checked, working setup. Safe to run again. */
export async function initCommand(
  opts: { yes?: boolean; skipSmoke?: boolean; slack?: boolean },
  deps: CliDeps = {},
  init: InitDeps = hostInitDeps(),
): Promise<number> {
  const d = resolveDeps(deps);
  return guard(d, async () => {
    const h = init.health;
    const show = (r: CheckResult) => { for (const l of formatReport([r]).slice(0, -2)) d.out(l); };

    for (const id of ['machine', 'docker']) {
      const r = await runCheck(id, h);
      show(r);
      if (r.status === 'fail') return 1;
    }

    // API key: use the one that is there (loading a Keychain-only key into memory), or ask for one and save it only if it works.
    await d.ensureApiKey();
    let typed: string | undefined;
    if (!(await h.hasApiKey())) {
      if (opts.yes) {
        show({ id: 'api-key', title: 'API key', status: 'fail', message: 'No API key found.', fix: 'With --yes, set ANTHROPIC_API_KEY first, or run: anton init' });
        return 1;
      }
      typed = await init.prompt('Paste your Anthropic API key', { hidden: true });
      if (!typed) {
        show({ id: 'api-key', title: 'API key', status: 'fail', message: 'No key was entered.', fix: 'Run: anton init' });
        return 1;
      }
      init.env.ANTHROPIC_API_KEY = typed;
    }
    const test = await h.keyTest();
    const verdict = classifyKeyTest(test);
    const creditLow = !test.ok && test.status === 400 && verdict.status === 'fail' && /credit balance/.test(verdict.message);
    show({ id: 'api-key', title: 'API key', ...verdict });
    if (!test.ok && !creditLow) return 1;
    if (typed) {
      await init.saveKey(typed);
      d.out('✓ API key: Saved to the macOS Keychain.');
    }

    // Images: build only what is missing.
    let images = await runCheck('images', h);
    if (images.status !== 'pass') {
      d.out('Building the Docker images. This takes a few minutes.');
      try {
        await init.buildImages();
      } catch (e) {
        show({ id: 'images', title: 'Images', status: 'fail', message: `Could not build the Docker images: ${e instanceof Error ? e.message : String(e)}`, fix: 'From the anton folder, run: npm run build:image' });
        return 1;
      }
      images = await runCheck('images', h);
    }
    show(images);
    if (images.status === 'fail') return 1;

    // Settings: never touch a config the user already has.
    if (await init.configExists()) {
      d.out('✓ Settings: ~/anton/config.yaml already exists, so I left it alone.');
    } else {
      let monthlyUsd = DEFAULT_CAP;
      let preset: InitSettings['preset'] = 'balanced';
      if (!opts.yes) {
        const cap = await init.prompt(`Monthly spending cap in dollars [${DEFAULT_CAP}]:`);
        if (cap !== '') {
          const n = Number(cap);
          if (Number.isFinite(n) && n > 0) monthlyUsd = n;
          else d.out(`"${cap}" is not a number, so I used $${DEFAULT_CAP}.`);
        }
        const p = await init.prompt('Model preset: economy (cheapest), balanced, or best [balanced]:');
        if (p !== '') {
          if ((PRESETS as readonly string[]).includes(p)) preset = p as InitSettings['preset'];
          else d.out(`"${p}" is not a preset, so I used balanced.`);
        }
      }
      await init.writeConfig({ monthlyUsd, preset });
      d.out(`✓ Settings: monthly cap $${monthlyUsd}, ${preset} models.`);
    }

    // Free check that the image starts. Skipped when there is no credit to run anything anyway.
    if (!opts.skipSmoke && !creditLow) {
      if (opts.yes || (await init.confirm('Check that the Docker image starts? It is free.', true))) {
        if (await init.runSmoke()) d.out('✓ Image test: the Docker image starts.');
        else {
          d.out('✗ Image test: the Docker image did not start.');
          d.out('  Fix: Run: anton doctor');
          return 1;
        }
      }
    }

    if (opts.slack !== false && !opts.yes) {
      if (await init.confirm('Set up the Slack team now? You can do it later with: anton slack setup', false)) {
        const code = await init.runSlackSetup();
        if (code !== 0) return code;
      } else {
        d.out('- Slack: skipped. Add it later with: anton slack setup');
      }
    }

    d.out('Done. Try: anton new "a button that counts clicks, in the browser"');
    return 0;
  });
}
