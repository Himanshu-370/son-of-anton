import { describe, expect, it, vi } from 'vitest';
import { doctorCommand } from '../../src/cli/commands/doctor.js';
import type { HealthDeps } from '../../src/health/checks.js';

const ok = { exitCode: 0, stdout: '', stderr: '' };
const health = (over: Partial<HealthDeps> = {}): HealthDeps => ({
  platform: 'darwin', nodeVersion: '22.3.0', version: '0.1.0', freeDiskGb: async () => 50,
  exec: async (_c, args) => (args[0] === 'image' ? { ...ok, stdout: 'anton/kit-fallback:0.1.0-a\nanton/kit-web:0.1.0-b' } : ok),
  hasApiKey: async () => true, keyTest: async () => ({ ok: true }), loadConfig: async () => undefined,
  spend: async () => ({ settledUsd: 1, reservedUsd: 0, capUsd: 10 }),
  expectedImages: async () => undefined, slackInstalled: async () => false, slackHealth: async () => undefined, slackChannels: async () => undefined, projects: async () => [],
  ...over,
});
const run = async (opts: { json?: boolean }, h: HealthDeps) => {
  const lines: string[] = [];
  const ensureApiKey = vi.fn(async () => 'keychain' as const);
  const code = await doctorCommand(opts, { out: (l) => lines.push(l), err: (l) => lines.push(l), ensureApiKey }, h);
  return { code, lines, ensureApiKey };
};

describe('anton doctor', () => {
  it('exits 0 and says everything is healthy when no check fails', async () => {
    const { code, lines } = await run({}, health());
    expect(code).toBe(0);
    expect(lines.at(-1)).toBe('Everything looks healthy.');
  });
  it('exits 1 when a check fails, and prints the fix', async () => {
    const { code, lines } = await run({}, health({ hasApiKey: async () => false }));
    expect(code).toBe(1);
    expect(lines).toContain('  Fix: Run: anton init');
  });
  it('exits 0 for warnings only', async () => {
    const { code } = await run({}, health({ keyTest: async () => ({ ok: false, status: 429 }) }));
    expect(code).toBe(0);
  });
  it('loads a Keychain-only key before testing it', async () => {
    const { ensureApiKey } = await run({}, health());
    expect(ensureApiKey).toHaveBeenCalledOnce();
  });
  it('prints machine-readable results with --json', async () => {
    const { lines } = await run({ json: true }, health());
    const parsed = JSON.parse(lines.join('\n')) as Array<{ id: string; status: string }>;
    expect(parsed.map((r) => r.id)).toContain('docker');
    expect(parsed.every((r) => ['pass', 'warn', 'fail', 'skip'].includes(r.status))).toBe(true);
  });
  it('never prints an API key', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant-TESTSECRET');
    const { lines } = await run({}, health());
    vi.unstubAllEnvs();
    expect(lines.join('\n')).not.toContain('TESTSECRET');
  });
});
