import { describe, expect, it, vi } from 'vitest';
import { initCommand, type InitDeps } from '../../src/cli/commands/init.js';
import type { HealthDeps } from '../../src/health/checks.js';

const ok = { exitCode: 0, stdout: '', stderr: '' };
const READY = 'anton/kit-fallback:0.1.0-a\nanton/kit-web:0.1.0-b';

function setup(over: { health?: Partial<HealthDeps>; init?: Partial<InitDeps>; images?: string; answers?: string[] } = {}) {
  let images = over.images ?? '';
  const answers = [...(over.answers ?? [])];
  const lines: string[] = [];
  const calls: string[] = [];
  const health: HealthDeps = {
    platform: 'darwin', nodeVersion: '22.3.0', version: '0.1.0', freeDiskGb: async () => 50,
    expectedImages: async () => undefined,
    exec: async (_c, args) => (args[0] === 'image' ? { ...ok, stdout: images } : ok),
    hasApiKey: async () => false, keyTest: async () => ({ ok: true }), loadConfig: async () => undefined,
    spend: async () => ({ settledUsd: 0, reservedUsd: 0 }), slackInstalled: async () => false, slackHealth: async () => undefined,
    projects: async () => [],
    ...over.health,
  };
  const init: InitDeps = {
    health,
    env: {},
    prompt: vi.fn(async (q: string) => { calls.push(`prompt:${q}`); return answers.shift() ?? ''; }),
    confirm: vi.fn(async (q: string, def: boolean) => { calls.push(`confirm:${q}`); return def; }),
    saveKey: vi.fn(async () => { calls.push('saveKey'); }),
    buildImages: vi.fn(async () => { calls.push('buildImages'); images = READY; }),
    configExists: async () => false,
    writeConfig: vi.fn(async () => { calls.push('writeConfig'); }),
    runSmoke: vi.fn(async () => { calls.push('smoke'); return true; }),
    runSlackSetup: vi.fn(async () => { calls.push('slack'); return 0; }),
    ...over.init,
  };
  const ensureApiKey = vi.fn(async () => 'keychain' as const);
  const run = (opts: { yes?: boolean; skipSmoke?: boolean; slack?: boolean } = {}) =>
    initCommand(opts, { out: (l) => lines.push(l), err: (l) => lines.push(l), ensureApiKey }, init);
  return { run, lines, calls, init, health, ensureApiKey };
}

describe('writeInitConfig', () => {
  it('writes a config that anton can load, and keeps an existing one', async () => {
    const { mkdtemp, readFile, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { loadAntonConfig } = await import('../../src/core/anton-config.js');
    const { writeInitConfig } = await import('../../src/cli/commands/init.js');
    const home = await mkdtemp(join(tmpdir(), 'anton-init-'));
    try {
      await writeInitConfig({ monthlyUsd: 25, preset: 'economy' }, home);
      const cfg = await loadAntonConfig(home);
      expect(cfg.budget?.monthlyUsd).toBe(25);
      expect(cfg.models?.preset).toBe('economy');
      await writeFile(join(home, 'config.yaml'), 'budget:\n  monthlyUsd: 5\n');
      await writeInitConfig({ monthlyUsd: 99, preset: 'best' }, home);
      expect(await readFile(join(home, 'config.yaml'), 'utf8')).toContain('monthlyUsd: 5');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('anton init', () => {
  it('takes a clean machine to a finished setup, one step at a time', async () => {
    const t = setup({ answers: ['sk-ant-TESTSECRET', '', ''] });
    expect(await t.run()).toBe(0);
    expect(t.calls.filter((c) => !c.startsWith('prompt') && !c.startsWith('confirm'))).toEqual(['saveKey', 'buildImages', 'writeConfig', 'smoke']);
    expect(t.lines.at(-1)).toBe('Done. Try: anton new "a button that counts clicks, in the browser"');
  });
  it('loads a key that lives only in the Keychain before testing it', async () => {
    const t = setup({ images: READY, health: { hasApiKey: async () => true }, answers: ['', ''] });
    await t.run({ skipSmoke: true });
    expect(t.ensureApiKey).toHaveBeenCalledOnce();
  });
  it('never prints the API key', async () => {
    const t = setup({ answers: ['sk-ant-TESTSECRET', '', ''] });
    await t.run();
    expect(t.lines.join('\n')).not.toContain('TESTSECRET');
  });
  it('stops at Docker without asking for a key', async () => {
    const t = setup({ health: { exec: async () => ({ exitCode: 1, stdout: '', stderr: 'down' }) } });
    expect(await t.run()).toBe(1);
    expect(t.lines).toContain("✗ Docker: Docker isn't running.");
    expect(t.calls.some((c) => c.startsWith('prompt'))).toBe(false);
  });
  it('does not save a rejected key', async () => {
    const t = setup({ answers: ['sk-ant-BAD'], health: { keyTest: async () => ({ ok: false, status: 401 }) } });
    expect(await t.run()).toBe(1);
    expect(t.init.saveKey).not.toHaveBeenCalled();
    expect(t.lines).toContain('✗ API key: That API key was rejected.');
  });
  it('saves a valid key with no credit, skips the test project, and carries on', async () => {
    const t = setup({ answers: ['sk-ant-OK', '', ''], health: { keyTest: async () => ({ ok: false, status: 400, message: 'credit balance is too low' }) } });
    expect(await t.run()).toBe(0);
    expect(t.init.saveKey).toHaveBeenCalledOnce();
    expect(t.init.runSmoke).not.toHaveBeenCalled();
    expect(t.lines.some((l) => /credit balance is too low/.test(l))).toBe(true);
  });
  it('is safe to run again: nothing to save, nothing to build', async () => {
    const t = setup({ images: READY, health: { hasApiKey: async () => true }, answers: ['', ''] });
    expect(await t.run({ skipSmoke: true })).toBe(0);
    expect(t.init.saveKey).not.toHaveBeenCalled();
    expect(t.init.buildImages).not.toHaveBeenCalled();
    expect(t.lines).toContain('✓ Images: Both kit images are ready.');
  });
  it('--yes needs the key in the environment, and never prompts', async () => {
    const t = setup();
    expect(await t.run({ yes: true })).toBe(1);
    expect(t.lines).toContain('✗ API key: No API key found.');
    expect(t.lines).toContain('  Fix: With --yes, set ANTHROPIC_API_KEY first, or run: anton init');
    expect(t.calls.some((c) => c.startsWith('prompt'))).toBe(false);
  });
  it('--yes accepts every default and skips Slack', async () => {
    const t = setup({ health: { hasApiKey: async () => true }, images: READY });
    expect(await t.run({ yes: true })).toBe(0);
    expect(t.init.writeConfig).toHaveBeenCalledWith({ monthlyUsd: 10, preset: 'balanced' });
    expect(t.init.runSlackSetup).not.toHaveBeenCalled();
    expect(t.calls.some((c) => c.startsWith('prompt') || c.startsWith('confirm'))).toBe(false);
  });
  it('writes the cap and preset the user typed', async () => {
    const t = setup({ images: READY, health: { hasApiKey: async () => true }, answers: ['25', 'economy'] });
    await t.run({ skipSmoke: true });
    expect(t.init.writeConfig).toHaveBeenCalledWith({ monthlyUsd: 25, preset: 'economy' });
  });
  it('asks again-free: a bad cap or preset falls back to the default and says so', async () => {
    const t = setup({ images: READY, health: { hasApiKey: async () => true }, answers: ['lots', 'turbo'] });
    await t.run({ skipSmoke: true });
    expect(t.init.writeConfig).toHaveBeenCalledWith({ monthlyUsd: 10, preset: 'balanced' });
    expect(t.lines.some((l) => /not a number/.test(l))).toBe(true);
    expect(t.lines.some((l) => /not a preset/.test(l))).toBe(true);
  });
  it('leaves an existing config alone, says so, and does not ask the questions', async () => {
    const t = setup({ images: READY, health: { hasApiKey: async () => true }, init: { configExists: async () => true } });
    await t.run({ skipSmoke: true });
    expect(t.init.writeConfig).not.toHaveBeenCalled();
    expect(t.calls.some((c) => c.startsWith('prompt'))).toBe(false);
    expect(t.lines.some((l) => /already exists/.test(l))).toBe(true);
  });
  it('reports a failed test project and points at doctor', async () => {
    const t = setup({ images: READY, health: { hasApiKey: async () => true }, answers: ['', ''], init: { runSmoke: vi.fn(async () => false) } });
    expect(await t.run()).toBe(1);
    expect(t.lines.some((l) => /anton doctor/.test(l))).toBe(true);
  });
  it('starts Slack setup only when the user says yes', async () => {
    const yes = setup({ images: READY, health: { hasApiKey: async () => true }, answers: ['', ''], init: { confirm: vi.fn(async (q: string) => q.includes('Slack')) } });
    await yes.run({ skipSmoke: true });
    expect(yes.init.runSlackSetup).toHaveBeenCalledOnce();
    const no = setup({ images: READY, health: { hasApiKey: async () => true }, answers: ['', ''] });
    await no.run({ skipSmoke: true });
    expect(no.init.runSlackSetup).not.toHaveBeenCalled();
    expect(no.lines.some((l) => /anton slack setup/.test(l))).toBe(true);
  });
  it('--no-slack never asks about Slack', async () => {
    const t = setup({ images: READY, health: { hasApiKey: async () => true }, answers: ['', ''] });
    await t.run({ skipSmoke: true, slack: false });
    expect(t.calls.some((c) => c.includes('Slack'))).toBe(false);
  });
});
