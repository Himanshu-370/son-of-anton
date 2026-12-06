import { describe, expect, it } from 'vitest';
import {
  apiCreditCheck, apiKeyCheck, classifyKeyTest, configCheck, dockerCheck, formatReport, imagesCheck,
  machineCheck, projectsCheck, runChecks, slackChannelsCheck, slackServiceCheck, spendCheck, type HealthDeps,
} from '../../src/health/checks.js';

const ok = { exitCode: 0, stdout: '', stderr: '' };
const base = (over: Partial<HealthDeps> = {}): HealthDeps => ({
  platform: 'darwin',
  nodeVersion: '22.3.0',
  version: '0.1.0',
  freeDiskGb: async () => 50,
  exec: async () => ok,
  expectedImages: async () => undefined,
  hasApiKey: async () => true,
  keyTest: async () => ({ ok: true }),
  loadConfig: async () => undefined,
  spend: async () => ({ settledUsd: 1, reservedUsd: 0, capUsd: 10 }),
  slackInstalled: async () => true,
  slackHealth: async () => ({ pm: 'connected' }),
  slackChannels: async () => [{ id: 'C1', archived: false }],
  projects: async () => [],
  ...over,
});

describe('machineCheck', () => {
  it('passes on macOS with Node 22 and enough disk', async () => {
    expect((await machineCheck(base())).status).toBe('pass');
  });
  it('fails off macOS', async () => {
    const r = await machineCheck(base({ platform: 'linux' }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe('Anton supports macOS only for now.');
  });
  it('fails on an old Node with the version and the fix', async () => {
    const r = await machineCheck(base({ nodeVersion: '20.11.0' }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe('Node 22 or newer is needed. You have 20.11.0.');
    expect(r.fix).toBe('Install it with: brew install node');
  });
  it('fails when disk is nearly full, warns when it is low', async () => {
    expect((await machineCheck(base({ freeDiskGb: async () => 2 }))).status).toBe('fail');
    const low = await machineCheck(base({ freeDiskGb: async () => 8 }));
    expect(low.status).toBe('warn');
    expect(low.message).toBe('Only 8 GB free. Anton needs about 10 GB for its Docker images.');
  });
  it('does not fail when disk size cannot be read', async () => {
    expect((await machineCheck(base({ freeDiskGb: async () => undefined }))).status).toBe('pass');
  });
});

describe('dockerCheck', () => {
  it('passes when docker info works', async () => {
    expect((await dockerCheck(base())).status).toBe('pass');
  });
  it('fails with the Docker Desktop hint when the daemon is down', async () => {
    const r = await dockerCheck(base({ exec: async () => ({ exitCode: 1, stdout: '', stderr: 'Cannot connect to the Docker daemon' }) }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe("Docker isn't running.");
    expect(r.fix).toMatch(/Start Docker Desktop/);
  });
  it('says Docker is not installed when the binary is missing', async () => {
    const r = await dockerCheck(base({ exec: async () => { throw new Error('spawn docker ENOENT'); } }));
    expect(r.message).toBe('Docker Desktop is not installed.');
    expect(r.fix).toMatch(/docker\.com\/products\/docker-desktop/);
  });
});

describe('apiKeyCheck and apiCreditCheck', () => {
  it('fails with the init fix when there is no key', async () => {
    const r = await apiKeyCheck(base({ hasApiKey: async () => false }));
    expect(r.status).toBe('fail');
    expect(r.fix).toBe('Run: anton init');
  });
  it('passes when a key exists', async () => {
    expect((await apiKeyCheck(base())).status).toBe('pass');
  });
  it('is skipped (not tested) when there is no key to test', async () => {
    expect((await apiCreditCheck(base({ hasApiKey: async () => false }))).status).toBe('skip');
  });
  it.each([
    [{ ok: true }, 'pass', 'API key works.'],
    [{ ok: false, status: 401 }, 'fail', 'That API key was rejected.'],
    [{ ok: false, status: 400, message: 'Your credit balance is too low to access the Anthropic API.' }, 'fail', 'The key is valid but your credit balance is too low.'],
    [{ ok: false, status: 429 }, 'warn', 'Anthropic is rate limiting this key.'],
    [{ ok: false }, 'warn', 'Could not reach api.anthropic.com.'],
  ] as const)('maps %j to %s', async (result, status, message) => {
    const r = classifyKeyTest(result);
    expect(r.status).toBe(status);
    expect(r.message).toBe(message);
    expect((await apiCreditCheck(base({ keyTest: async () => result }))).status).toBe(status);
  });
  it('points a credit failure at the billing page', () => {
    const r = classifyKeyTest({ ok: false, status: 400, message: 'credit balance is too low' });
    expect(r.fix).toMatch(/console\.anthropic\.com\/settings\/billing/);
  });
  it('never puts error text from the API in the message', () => {
    const r = classifyKeyTest({ ok: false, status: 401, message: 'invalid x-api-key sk-ant-SECRET' });
    expect(JSON.stringify(r)).not.toContain('SECRET');
  });
});

describe('imagesCheck', () => {
  const listing = (...tags: string[]) => async () => ({ exitCode: 0, stdout: tags.join('\n'), stderr: '' });
  it('passes when both kit images for this version exist', async () => {
    const r = await imagesCheck(base({ exec: listing('anton/kit-fallback:0.1.0-aaa', 'anton/kit-web:0.1.0-bbb') }));
    expect(r.status).toBe('pass');
  });
  it('names the missing kit', async () => {
    const r = await imagesCheck(base({ exec: listing('anton/kit-fallback:0.1.0-aaa') }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe('The web image is missing or out of date.');
    expect(r.fix).toBe('Run: anton init');
  });
  it('treats an image from another version as missing', async () => {
    const r = await imagesCheck(base({ exec: listing('anton/kit-fallback:0.0.9-aaa', 'anton/kit-web:0.0.9-bbb') }));
    expect(r.message).toBe('The fallback and web images are missing or out of date.');
  });
  it('with exact expected tags, an older image of the same version does not count', async () => {
    const r = await imagesCheck(base({
      exec: listing('anton/kit-fallback:0.1.0-old', 'anton/kit-web:0.1.0-old'),
      expectedImages: async () => ({ fallback: 'anton/kit-fallback:0.1.0-new', web: 'anton/kit-web:0.1.0-new' }),
    }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe('The fallback and web images are missing or out of date.');
  });
  it('with exact expected tags, passes when both are present', async () => {
    const r = await imagesCheck(base({
      exec: listing('anton/kit-fallback:0.1.0-new', 'anton/kit-web:0.1.0-new'),
      expectedImages: async () => ({ fallback: 'anton/kit-fallback:0.1.0-new', web: 'anton/kit-web:0.1.0-new' }),
    }));
    expect(r.status).toBe('pass');
  });
  it('is skipped when Docker cannot be asked', async () => {
    expect((await imagesCheck(base({ exec: async () => ({ exitCode: 1, stdout: '', stderr: 'down' }) }))).status).toBe('skip');
  });
});

describe('configCheck', () => {
  it('passes for a good config', async () => {
    expect((await configCheck(base())).status).toBe('pass');
  });
  it('fails with the parser reason', async () => {
    const r = await configCheck(base({ loadConfig: async () => { throw new Error('budget.monthlyUsd: expected number'); } }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe('config.yaml has a problem: budget.monthlyUsd: expected number');
  });
});

describe('spendCheck', () => {
  it('passes with room under the cap', async () => {
    expect((await spendCheck(base())).status).toBe('pass');
  });
  it('is skipped when no cap is set', async () => {
    expect((await spendCheck(base({ spend: async () => ({ settledUsd: 1, reservedUsd: 0 }) }))).status).toBe('skip');
  });
  it('explains a cap blocked by job holds, not by spend', async () => {
    const r = await spendCheck(base({ spend: async () => ({ settledUsd: 1.2, reservedUsd: 8.85, capUsd: 10 }) }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe('$8.85 of your $10.00 monthly cap is held for jobs in progress or interrupted, so new jobs are blocked even though you have spent only $1.20.');
    expect(r.fix).toMatch(/budget\.monthlyUsd/);
  });
  it('says plainly when real spend reached the cap', async () => {
    const r = await spendCheck(base({ spend: async () => ({ settledUsd: 10, reservedUsd: 0, capUsd: 10 }) }));
    expect(r.message).toBe('You have spent $10.00 of your $10.00 monthly cap.');
  });
  it('warns above 80 percent', async () => {
    expect((await spendCheck(base({ spend: async () => ({ settledUsd: 8.5, reservedUsd: 0, capUsd: 10 }) }))).status).toBe('warn');
  });
});

describe('slackServiceCheck', () => {
  const launchctl = (stdout: string, exitCode = 0) => async () => ({ exitCode, stdout, stderr: '' });
  it('is skipped when Slack is not set up', async () => {
    expect((await slackServiceCheck(base({ slackInstalled: async () => false }))).status).toBe('skip');
  });
  it('passes when running and all bots are connected', async () => {
    const r = await slackServiceCheck(base({ exec: launchctl('state = running'), slackHealth: async () => ({ pm: 'connected', qa: 'connected' }) }));
    expect(r.status).toBe('pass');
  });
  it('fails with the bootstrap command when the service is not loaded', async () => {
    const r = await slackServiceCheck(base({ exec: launchctl('', 113) }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe('The Slack service is not running.');
    expect(r.fix).toMatch(/launchctl bootstrap gui\/\$\(id -u\) ~\/Library\/LaunchAgents\/com\.son-of-anton\.slack\.plist/);
  });
  it('names the offline bots', async () => {
    const r = await slackServiceCheck(base({ exec: launchctl('state = running'), slackHealth: async () => ({ pm: 'connected', qa: 'offline', infra: 'offline' }) }));
    expect(r.status).toBe('warn');
    expect(r.message).toBe('qa, infra are offline.');
  });
});

describe('slackChannelsCheck', () => {
  it('is skipped when Slack is not set up', async () => {
    expect((await slackChannelsCheck(base({ slackInstalled: async () => false }))).status).toBe('skip');
  });
  it('is skipped when the channels cannot be read', async () => {
    expect((await slackChannelsCheck(base({ slackChannels: async () => undefined }))).status).toBe('skip');
  });
  it('passes when no channel is archived', async () => {
    expect((await slackChannelsCheck(base())).status).toBe('pass');
  });
  it('fails and names an archived channel, because Anton cannot post there', async () => {
    const r = await slackChannelsCheck(base({ slackChannels: async () => [{ id: 'C1', archived: false }, { id: 'C9', archived: true }] }));
    expect(r.status).toBe('fail');
    expect(r.message).toBe('Slack channel C9 is archived, so Anton cannot post there.');
    expect(r.fix).toMatch(/Unarchive/);
  });
});

describe('projectsCheck', () => {
  it('is skipped when there are no projects', async () => {
    expect((await projectsCheck(base())).status).toBe('skip');
  });
  it('warns about a running job silent for over 10 minutes, and only warns', async () => {
    const r = await projectsCheck(base({ projects: async () => [{ name: 'a', stage: 'verify', running: true, silentMinutes: 14 }] }));
    expect(r.status).toBe('warn');
    expect(r.message).toBe('a has been in verify for 14 minutes with no log activity. It may be stuck.');
    expect(r.fix).toBe('If it stays quiet: anton stop a, then anton resume a');
  });
  it('does not flag a job that is logging', async () => {
    const r = await projectsCheck(base({ projects: async () => [{ name: 'a', stage: 'verify', running: true, silentMinutes: 2 }] }));
    expect(r.status).toBe('pass');
  });
  it('shows a paused job with its reason', async () => {
    const r = await projectsCheck(base({ projects: async () => [{ name: 'a', stage: 'paused', running: false, pauseReason: 'error' }] }));
    expect(r.status).toBe('warn');
    expect(r.message).toBe('a is paused: error.');
    expect(r.fix).toBe('Run: anton resume a');
  });
});

describe('runChecks and formatReport', () => {
  it('runs every check and turns a check that throws into a failure, not a crash', async () => {
    const results = await runChecks(base({ loadConfig: async () => undefined, freeDiskGb: async () => { throw new Error('boom'); } }));
    expect(results.map((r) => r.id)).toEqual(['machine', 'docker', 'api-key', 'api-credit', 'images', 'config', 'spend', 'slack', 'slack-channels', 'projects']);
    expect(results.find((r) => r.id === 'machine')?.status).toBe('fail');
  });
  it('prints one line per check, the fix under it, and a summary', () => {
    const lines = formatReport([
      { id: 'a', title: 'Docker', status: 'pass', message: 'Docker is running.' },
      { id: 'b', title: 'API key', status: 'fail', message: 'No API key found.', fix: 'Run: anton init' },
      { id: 'c', title: 'Slack', status: 'skip', message: 'Slack is not set up.' },
    ]);
    expect(lines).toEqual([
      '✓ Docker: Docker is running.',
      '✗ API key: No API key found.',
      '  Fix: Run: anton init',
      '- Slack: Slack is not set up.',
      '',
      '1 problem, 0 warnings.',
    ]);
  });
  it('says all clear when nothing is wrong', () => {
    expect(formatReport([{ id: 'a', title: 'Docker', status: 'pass', message: 'ok' }]).at(-1)).toBe('Everything looks healthy.');
  });
});
