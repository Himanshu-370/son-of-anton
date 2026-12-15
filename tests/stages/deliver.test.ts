import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StageCtx } from '../../src/agent/host-runner.js';
import { loadState, type JobState } from '../../src/core/state.js';
import type { CheckResult } from '../../src/kits/types.js';
import { runDeliver, serviceIsReal } from '../../src/stages/deliver.js';
import type { Plan } from '../../src/stages/plan.js';
import type { SpecDoc } from '../../src/stages/spec.js';

const spec: SpecDoc = {
  title: 'Sum CLI', summary: 'Prints the sum of its arguments.', outOfScope: [], kit: 'fallback', tech: [],
  acceptanceChecks: [{ id: 'AC-1', text: 'sums two numbers' }, { id: 'AC-2', text: 'rejects | junk' }],
};
const plan: Plan = {
  commands: { install: 'pip install -e .', test: 'pytest --junitxml="$ANTON_JUNIT"', run: 'sumcli 1 2' },
  tasks: [{ id: 'T1', title: 'x', acceptanceChecks: ['AC-1', 'AC-2'], instructions: 'y', area: 'backend' }],
};
let ctx: StageCtx;
beforeEach(async () => {
  const repo = await mkdtemp(join(tmpdir(), 'anton-deliver-'));
  const jobDir = join(repo, '.anton', 'jobs', 'j1');
  await mkdir(jobDir, { recursive: true });
  const state: JobState = {
    jobId: 'j1', project: 'p', stage: 'deliver', round: 2, maxRounds: 3, budgetUsd: 10, spentUsd: 1.5,
    warned80: false, completedTasks: ['T1'], updatedAt: 'x',
  };
  ctx = { project: 'p', repo, container: 'c', jobDir, stage: 'deliver', state };
});
const results: CheckResult[] = [
  { id: 'AC-1', status: 'pass', tests: ['AC-1: sums'] },
  { id: 'AC-2', status: 'pass', tests: ['AC-2: junk', 'AC-2: more'] },
];

describe('runDeliver', () => {
  it('a failing history append still lets deliver finish', async () => {
    const home = join(ctx.jobDir, 'not-a-dir');
    await writeFile(home, 'x'); // a file where the home folder should be
    const warn = vi.fn();
    ctx.warn = warn;
    const state = await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [], home });
    expect(state.stage).toBe('awaiting_final_review');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Could not record job history'));
  });

  it('deliver appends one history line without the description', async () => {
    // I6: stageUsd comes from host-owned state, never from container-writable cost.json.
    await writeFile(join(ctx.jobDir, 'cost.json'), JSON.stringify({ spec: 0.5, build: 1, weird: 'x', planted: 99 }));
    ctx.state = { ...ctx.state, kind: 'new', stageSpentUsd: { spec: 0.5, build: 1 } }; // fixture lacks the schema default
    const home = await mkdtemp(join(tmpdir(), 'anton-home-'));
    await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [], home });
    const lines = (await readFile(join(home, 'history.jsonl'), 'utf8')).trim().split('\n');
    expect(lines).toHaveLength(1);
    const h = JSON.parse(lines[0]!);
    expect(h).toMatchObject({ jobId: 'j1', project: 'p', kind: 'new', kit: 'fallback', checks: 2, spentUsd: 1.5, stageUsd: { spec: 0.5, build: 1 } });
    expect(h.stageUsd).toEqual({ spec: 0.5, build: 1 });
    expect(typeof h.at).toBe('string');
    expect(lines[0]).not.toContain('Prints the sum');
    expect(lines[0]).not.toContain('sums two numbers');
  });

  const deliverHist = async (state: Partial<JobState> = {}) => {
    ctx.state = { ...ctx.state, kind: 'new', ...state };
    const home = await mkdtemp(join(tmpdir(), 'anton-home-'));
    await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [], home });
    return JSON.parse((await readFile(join(home, 'history.jsonl'), 'utf8')).trim());
  };
  const round1 = (...status: string[]) =>
    mkdir(join(ctx.jobDir, 'evidence'), { recursive: true }).then(() =>
      writeFile(join(ctx.jobDir, 'evidence', 'results-verify-1.json'), JSON.stringify({ runOk: true, results: status.map((s, i) => ({ id: `AC-${i + 1}`, status: s, tests: [] })) })));

  it('history line has firstTryPass, rounds, rejects and lessons', async () => {
    await round1('pass', 'fail');
    await writeFile(join(ctx.jobDir, 'evidence', 'results-verify-5.json'), '{}');
    await writeFile(join(ctx.jobDir, 'run-record.json'), JSON.stringify({ lessons: ['L-1', 'L-2'] }));
    const h = await deliverHist({ rejects: 1, bench: 'fake-bench' });
    expect(h).toMatchObject({ firstTryPass: 0.5, rounds: 5, rejects: 1, lessons: ['L-1', 'L-2'], bench: 'fake-bench' });
  });

  it('history line has durationMs from startedAt, and none without it', async () => {
    const startedAt = new Date(Date.now() - 90_000).toISOString();
    const h = await deliverHist({ startedAt });
    expect(h.durationMs).toBeGreaterThanOrEqual(90_000);
    expect(h.durationMs).toBeLessThan(120_000);
    expect(await deliverHist({ startedAt: undefined })).not.toHaveProperty('durationMs');
  });

  it('firstTryPass reads round-1 results safely; missing file leaves it out', async () => {
    let h = await deliverHist();
    expect(h).not.toHaveProperty('firstTryPass');
    expect(h).not.toHaveProperty('lessons');
    expect(h.rejects).toBe(0);
    expect(h).not.toHaveProperty('bench');
    // a symlink in place of the file is refused, not followed
    await mkdir(join(ctx.jobDir, 'evidence'), { recursive: true });
    const outside = join(ctx.repo, 'outside.json');
    await writeFile(outside, JSON.stringify({ results: [{ id: 'AC-1', status: 'pass', tests: [] }] }));
    await symlink(outside, join(ctx.jobDir, 'evidence', 'results-verify-1.json'));
    h = await deliverHist();
    expect(h).not.toHaveProperty('firstTryPass');
  });

  it('deliver: REPORT.md lists requests a check forbids, and has no such section otherwise', async () => {
    const run = () => runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    await run();
    expect(await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8')).not.toContain('## Requests not applied');
    await writeFile(join(ctx.jobDir, 'conflicts.md'), '- Green page background: blocked by AC-10 (background is #fdf8f0)\n');
    await run();
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toContain('## Requests not applied');
    expect(md).toContain('- Green page background: blocked by AC-10 (background is #fdf8f0)');
  });

  it('deliver: REPORT.md contains the acceptance table with every AC id and the How to run section', async () => {
    await writeFile(join(ctx.jobDir, 'cost.json'), JSON.stringify({ spec: 0.5, plan: 0.25, build: 0.75 }));
    await writeFile(join(ctx.jobDir, 'questions.md'), '- Assumed integers only.\n');
    const tag = vi.fn(async () => {});
    const state = await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag, listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');

    expect(md).toMatch(/^# Sum CLI\n/);
    expect(md).toContain('Prints the sum of its arguments.');
    expect(md).toContain('| ID | Check | Status | Proven against | Tests | Evidence |');
    expect(md).toMatch(/\| AC-1 \| sums two numbers \| pass \| — \| AC-1: sums \| evidence\/test-output.txt \|/);
    expect(md).toContain('| AC-2 | rejects \\| junk | pass | — | AC-2: junk<br>AC-2: more |');
    expect(md).toContain('## How to run');
    expect(md).toContain('pip install -e .');
    expect(md).toContain('sumcli 1 2');
    expect(md).toContain('| build | $0.75 |');
    expect(md).toContain('| **Total** | **$1.50** |');
    expect(md).toContain('Time by stage: not recorded');
    expect(md).toContain('Assumed integers only.');
    expect(md).toMatch(/## Not done\n\nNothing/);

    const order = ['# Sum CLI', '## Acceptance checks', '## Questions and assumptions', '## Security', '## How to run', '## Cost and time by stage', '## Not done']
      .map((h) => md.indexOf(h));
    expect(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1]!))).toBe(true);

    expect(tag).toHaveBeenCalledWith(ctx.repo, 'anton/j1/delivered-1');
    expect(state.stage).toBe('awaiting_final_review');
    expect((await loadState(ctx.jobDir)).stage).toBe('awaiting_final_review');
  });

  it('report shows kit, browser column and screenshots', async () => {
    const web: SpecDoc = { ...spec, kit: 'web' };
    const res: CheckResult[] = [
      { id: 'AC-1', status: 'pass', tests: ['AC-1: page'], browser: { status: 'pass', note: 'ok', screenshot: join(ctx.jobDir, 'evidence', 'screens', 'AC-1.png') } },
      { id: 'AC-2', status: 'pass', tests: ['AC-2: x'], browser: { status: 'n/a', note: 'not visual' } },
    ];
    await runDeliver(ctx, web, plan, { results: res, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toContain('Kit: web');
    expect(md).toContain('| ID | Check | Status | Browser | Proven against | Tests | Evidence |');
    expect(md).toMatch(/\| AC-1 \| sums two numbers \| pass \| pass \|/);
    expect(md).toMatch(/\| AC-2 \| .* \| pass \| n\/a \|/);
    expect(md).toContain('## Screenshots');
    expect(md).toContain('- AC-1: evidence/screens/AC-1.png');
    expect(md).not.toContain('AC-2: evidence/screens');
  });

  it('web report shows - for a check the browser never reached', async () => {
    await runDeliver(ctx, { ...spec, kit: 'web' }, plan, { results, runOk: false }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toMatch(/\| AC-1 \| sums two numbers \| pass \| - \|/);
    expect(md).not.toContain('## Screenshots');
  });

  it('fallback report has no browser column', async () => {
    await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).not.toContain('Browser');
    expect(md).not.toContain('Screenshots');
    expect(md).not.toContain('Kit: web');
  });

  it('deliver after accept-as-is lists failing checks from the latest results.json under Not done', async () => {
    await mkdir(join(ctx.jobDir, 'evidence'), { recursive: true });
    const latest = {
      round: 3, runOk: false,
      results: [results[0], { id: 'AC-2', status: 'fail', reason: 'no_test', tests: [] }],
    };
    await writeFile(join(ctx.jobDir, 'evidence', 'results.json'), JSON.stringify(latest));
    const state = await runDeliver(ctx, spec, plan, undefined, { tag: async () => {}, listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toContain('| AC-2 | rejects \\| junk | fail (no_test) | — |');
    expect(md).toMatch(/## Not done\n\n- AC-2: rejects \| junk \(no_test\)\n- The smoke run command failed/);
    expect(md).not.toContain('## Questions and assumptions');
    expect(md).toContain('No cost recorded');
    expect(state.stage).toBe('awaiting_final_review');
  });

  it('deliver numbers the tag after existing delivered-* tags', async () => {
    const tag = vi.fn(async () => {});
    const listTags = vi.fn(async () => ['anton/j1/delivered-1']);
    await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag, listTags });
    expect(listTags).toHaveBeenCalledWith(ctx.repo, 'anton/j1/delivered-*');
    expect(tag).toHaveBeenCalledWith(ctx.repo, 'anton/j1/delivered-2');
  });

  describe('code review and security sections', () => {
    const sec = (id: string, severity: string, title: string) => ({
      id, severity, area: 'backend', file: 'src/a.ts', title, detail: 'd', source: 'review',
    });
    async function put(name: string, body: unknown) {
      await mkdir(join(ctx.jobDir, 'evidence'), { recursive: true });
      await writeFile(join(ctx.jobDir, 'evidence', name), JSON.stringify(body));
    }
    const deliver = async () => {
      await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: async () => {}, listTags: async () => [] });
      return readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    };

    it('Code review section says it did not run when results.json has no review section', async () => {
      const md = await deliver();
      expect(md).toMatch(/## Code review\n\nCode review did not run for this delivery\./);
    });

    it('Code review section says No findings. when the review ran and found nothing', async () => {
      await put('results.json', { round: 1, results, runOk: true, review: { findings: [] } });
      const md = await deliver();
      expect(md).toMatch(/## Code review\n\nNo findings\./);
    });

    it('Code review section lists findings', async () => {
      let md: string;
      await put('results.json', {
        round: 2, results, runOk: true,
        review: { findings: [{ id: 'CR-1', severity: 'non_blocking', area: 'frontend', file: 'ui.ts', line: 4, summary: 'Rename x' }] },
      });
      md = await deliver();
      expect(md).toContain('CR-1');
      expect(md).toContain('non_blocking');
      expect(md).toContain('frontend');
      expect(md).toContain('ui.ts');
      expect(md).toContain('Rename x');
      expect(md.indexOf('## Acceptance checks')).toBeLessThan(md.indexOf('## Code review'));
      expect(md.indexOf('## Security')).toBeLessThan(md.indexOf('## How to run'));
    });

    it('Security section lists accepted risk with reason', async () => {
      await put('results.json', {
        round: 2, results, runOk: true,
        security: { findings: [sec('SEC-aaaaaaaa', 'high', 'Weak hash'), sec('SEC-bbbbbbbb', 'low', 'Verbose errors')], unavailable: [] },
      });
      await put('accepted-risks.json', { risks: [{ id: 'SEC-aaaaaaaa', reason: 'internal tool only', acceptedAt: 'x' }] });
      const md = await deliver();
      expect(md).toContain('### high');
      expect(md).toContain('accepted — internal tool only');
      expect(md.indexOf('### high')).toBeLessThan(md.indexOf('### low'));
      const low = md.slice(md.indexOf('SEC-bbbbbbbb'));
      expect(low.split('\n')[0]).not.toContain('accepted');
    });

    const scn = (id: string, file: string, title: string) => ({ ...sec(id, 'high', title), file, source: 'scanner', tool: 'gitleaks' });

    it('a scanner finding gone from the latest verify is listed under "No longer reported"', async () => {
      await put('results-verify-1.json', { round: 1, security: { findings: [scn('SEC-11111111', 'src/x.ts', 'Leaked key')], unavailable: [] } });
      await put('results-verify-2.json', { round: 2, reviewedFiles: [], security: { findings: [], unavailable: [] } });
      await put('results.json', { round: 2, results, runOk: true, review: { findings: [] }, security: { findings: [], unavailable: [] } });
      const md = await deliver();
      expect(md).toContain('### No longer reported');
      expect(md).not.toContain('Fixed in earlier rounds');
      expect(md).toMatch(/SEC-11111111[^\n]*Leaked key/);
    });

    it('a review finding is listed only when its file appears in a later verify\'s diff', async () => {
      await put('results-verify-1.json', {
        round: 1,
        security: { findings: [sec('SEC-11111111', 'critical', 'SQL injection'), { ...sec('SEC-22222222', 'high', 'Open redirect'), file: 'src/r.ts' }], unavailable: [] },
      });
      await put('results-verify-2.json', { round: 2, reviewedFiles: ['src/a.ts'], security: { findings: [], unavailable: [] } });
      await put('results.json', { round: 2, results, runOk: true, review: { findings: [] }, security: { findings: [], unavailable: [] } });
      const md = await deliver();
      expect(md).toMatch(/SEC-11111111[^\n]*SQL injection/);
      expect(md).not.toContain('SEC-22222222');
    });

    it('a review finding whose file only changed in its own verify is not listed', async () => {
      await put('results-verify-1.json', { round: 1, reviewedFiles: ['src/a.ts'], security: { findings: [sec('SEC-11111111', 'critical', 'SQL injection')], unavailable: [] } });
      await put('results-verify-2.json', { round: 2, reviewedFiles: [], security: { findings: [], unavailable: [] } });
      await put('results.json', { round: 2, results, runOk: true, review: { findings: [] }, security: { findings: [], unavailable: [] } });
      const md = await deliver();
      expect(md).not.toContain('SEC-11111111');
      expect(md).not.toContain('No longer reported');
    });

    it('verify copies are ordered numerically (10 after 9)', async () => {
      for (let n = 1; n <= 9; n++) await put(`results-verify-${n}.json`, { round: 1, security: { findings: [], unavailable: [] } });
      await put('results-verify-9.json', { round: 1, security: { findings: [sec('SEC-33333333', 'high', 'XSS')], unavailable: [] } });
      await put('results-verify-10.json', { round: 2, reviewedFiles: ['src/a.ts'], security: { findings: [], unavailable: [] } });
      await put('results.json', { round: 2, results, runOk: true, security: { findings: [], unavailable: [] } });
      const md = await deliver();
      expect(md).toMatch(/SEC-33333333[^\n]*XSS/);
    });

    it('unavailable scanner noted', async () => {
      await put('results.json', { round: 1, results, runOk: true, security: { findings: [], unavailable: ['semgrep'] } });
      const md = await deliver();
      expect(md).toMatch(/Scanners unavailable[^\n]*semgrep/);
      expect(md).toContain('No findings.');
    });
  });
});

describe('runDeliver change jobs', () => {
  const deliver = async () => {
    await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: async () => {}, listTags: async () => [] });
    return readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
  };
  const put = async (name: string, body: unknown) => {
    await mkdir(join(ctx.jobDir, 'evidence'), { recursive: true });
    await writeFile(join(ctx.jobDir, 'evidence', name), JSON.stringify(body));
  };
  const asChange = () => { ctx.state = { ...ctx.state, kind: 'change', branch: 'anton/j1' }; };

  it('change job report names the branch and regressions', async () => {
    asChange();
    await put('failures.json', [
      { area: 'backend', kind: 'regression', id: 'REG-1', text: 'Regression: test "old works" passed before' },
      { area: 'backend', kind: 'check', id: 'AC-1:failing', text: 'x' },
    ]);
    const md = await deliver();
    expect(md).toContain('Branch to merge: anton/j1');
    expect(md).toMatch(/## Regressions\n\n- REG-1: Regression: test "old works" passed before\n/);
    expect(md).not.toContain('AC-1:failing');
  });

  it('change job with no regressions says None.', async () => {
    asChange();
    expect(await deliver()).toMatch(/## Regressions\n\nNone\./);
  });

  it('new job report has no branch line or Regressions section', async () => {
    const md = await deliver();
    expect(md).not.toContain('Branch to merge');
    expect(md).not.toContain('## Regressions');
  });

  it('pre-existing findings grouped', async () => {
    const f = (id: string, severity: string, preexisting?: boolean) => ({
      id, severity, area: 'backend', file: 'src/a.ts', title: `T-${id}`, detail: 'd', source: 'scanner', preexisting,
    });
    await put('results.json', {
      round: 1, results, runOk: true,
      security: { findings: [f('SEC-new00001', 'high', false), f('SEC-old00001', 'high', true), f('SEC-missing1', 'low')], unavailable: [] },
    });
    const md = await deliver();
    const pre = md.indexOf('### Pre-existing');
    expect(pre).toBeGreaterThan(0);
    expect(md.indexOf('SEC-old00001')).toBeGreaterThan(pre);
    expect(md.indexOf('SEC-new00001')).toBeLessThan(pre);
    expect(md.indexOf('SEC-missing1')).toBeLessThan(pre); // missing flag counts as new
  });
});

describe('runDeliver cost.json', () => {
  it('symlinked cost.json is refused in the report', async () => {
    const host = join(await mkdtemp(join(tmpdir(), 'anton-host-')), 'cost.json');
    await writeFile(host, '{"hostStage": 99}');
    await symlink(host, join(ctx.jobDir, 'cost.json'));
    await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).not.toContain('hostStage');
    expect(md).toContain('cost.json was refused (not a regular file).');
  });

  it('a cost.json that is not valid JSON does not fail deliver; the report notes it (F2)', async () => {
    await writeFile(join(ctx.jobDir, 'cost.json'), '{"build": 1');
    const state = await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    expect(state.stage).toBe('awaiting_final_review');
    expect(await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8')).toContain('cost.json was partly or wholly refused (not valid stage costs).');
  });

  it('non-number cost.json values are dropped from the report and noted (F2)', async () => {
    await writeFile(join(ctx.jobDir, 'cost.json'), JSON.stringify({ build: 0.75, plan: 'lots', qa: { x: 1 } }));
    await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toContain('| build | $0.75 |');
    expect(md).not.toContain('| plan |');
    expect(md).toContain('**Total** | **$0.75**');
    expect(md).toContain('cost.json was partly or wholly refused (not valid stage costs).');
  });
});

describe('runDeliver usage.json', () => {
  const deps = { tag: vi.fn(async () => {}), listTags: async () => [] };
  const u = (input: number, cacheRead: number, cacheWrite: number) => ({ input, output: 7, cacheRead, cacheWrite });
  it('report has a Cache hit column', async () => {
    await writeFile(join(ctx.jobDir, 'cost.json'), JSON.stringify({ plan: 0.25, build: 0.75 }));
    await writeFile(join(ctx.jobDir, 'usage.json'), JSON.stringify({ build: u(100, 620, 280), plan: u(0, 0, 0), constructor: 'x' }));
    await runDeliver(ctx, spec, plan, { results, runOk: true }, deps);
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toContain('| Stage | Cost | Cache hit |');
    expect(md).toContain('| build | $0.75 | 62% |');
    expect(md).toContain('| plan | $0.25 | - |');
    expect(md).toContain('| **Total** | **$1.00** | **62%** |');
    expect(md).not.toContain('constructor');
  });

  it('a symlinked usage.json is refused: cache cells show -', async () => {
    const host = join(await mkdtemp(join(tmpdir(), 'anton-host-')), 'usage.json');
    await writeFile(host, JSON.stringify({ build: u(0, 900, 100) }));
    await writeFile(join(ctx.jobDir, 'cost.json'), JSON.stringify({ build: 0.75 }));
    await symlink(host, join(ctx.jobDir, 'usage.json'));
    await runDeliver(ctx, spec, plan, { results, runOk: true }, deps);
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toContain('| build | $0.75 | - |');
    expect(md).toContain('usage.json was refused (not a regular file).');
  });
});

describe('runDeliver questions section', () => {
  const deps = { tag: vi.fn(async () => {}), listTags: async () => [] };
  it('report includes questions and assumptions', async () => {
    await writeFile(join(ctx.jobDir, 'questions.md'), '- Q: tabs? / Assumed: spaces.\n');
    await runDeliver(ctx, spec, plan, { results, runOk: true }, deps);
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toMatch(/## Questions and assumptions\n\n {4}- Q: tabs\? \/ Assumed: spaces\./);
    expect(md.indexOf('## Questions and assumptions')).toBeLessThan(md.indexOf('## Security'));
  });
  it('a heading line in questions.md does not become a REPORT heading', async () => {
    await writeFile(join(ctx.jobDir, 'questions.md'), '# Injected heading\n- Assumed spaces.\n');
    await runDeliver(ctx, spec, plan, { results, runOk: true }, deps);
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).not.toMatch(/^# Injected heading/m);
    expect(md).toContain('    # Injected heading');
  });
  it('a symlinked questions.md is refused, not read into the report', async () => {
    const host = join(await mkdtemp(join(tmpdir(), 'anton-host-')), 'notes.txt');
    await writeFile(host, 'HOST_ONLY_TEXT\n');
    await symlink(host, join(ctx.jobDir, 'questions.md'));
    await runDeliver(ctx, spec, plan, { results, runOk: true }, deps);
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).not.toContain('HOST_ONLY_TEXT');
    expect(md).toContain('questions.md was refused because it is not a regular file');
  });
  it('a symlinked job folder is refused before anything is read or written', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'anton-host-'));
    const linked = join(ctx.repo, '.anton', 'jobs', 'j2');
    await symlink(elsewhere, linked);
    await expect(runDeliver({ ...ctx, jobDir: linked }, spec, plan, { results, runOk: true }, deps)).rejects.toThrow(/not a real folder/);
    await expect(readFile(join(elsewhere, 'REPORT.md'), 'utf8')).rejects.toThrow();
  });
  it('no questions file: no section', async () => {
    await runDeliver(ctx, spec, plan, { results, runOk: true }, deps);
    expect(await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8')).not.toContain('## Questions and assumptions');
  });
  it('empty questions file: no section', async () => {
    await writeFile(join(ctx.jobDir, 'questions.md'), '\n  \n');
    await runDeliver(ctx, spec, plan, { results, runOk: true }, deps);
    expect(await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8')).not.toContain('## Questions and assumptions');
  });
});

describe('runDeliver redaction', () => {
  it('REPORT.md never contains the raw value', async () => {
    ctx.secrets = { TOKEN: 'FAKE_SECRET_VALUE_123' };
    await writeFile(join(ctx.jobDir, 'questions.md'), '- Assumed FAKE_SECRET_VALUE_123 works.\n');
    await runDeliver(ctx, spec, plan, { results, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).not.toContain('FAKE_SECRET_VALUE_123');
    expect(md).toContain('[REDACTED:TOKEN]');
  });

  it('REPORT shows labels and services', async () => {
    const withSvc: SpecDoc = { ...spec, services: [{ name: 'Stripe', envVars: ['STRIPE_KEY'] }, { name: 'Mailgun', envVars: ['MAILGUN_KEY'] }] };
    const res: CheckResult[] = [
      { id: 'AC-1', status: 'pass', tests: ['AC-1 [real] stripe charge'], evidence: 'real' },
      { id: 'AC-2', status: 'pass', tests: ['AC-2 mailgun stub'], evidence: 'stand-in' },
    ];
    await runDeliver(ctx, withSvc, plan, { results: res, runOk: true }, { tag: vi.fn(async () => {}), listTags: async () => [] });
    const md = await readFile(join(ctx.jobDir, 'REPORT.md'), 'utf8');
    expect(md).toContain('| pass | real | AC-1 [real] stripe charge |');
    expect(md).toContain('| pass | stand-in | AC-2 mailgun stub |');
    expect(md).toContain('- Stripe: real');
    expect(md).toContain('- Mailgun: stand-in only');
  });

  it('serviceIsReal matches the whole name on word boundaries', () => {
    expect(serviceIsReal('API', ['AC-1 [real] rapid send'])).toBe(false);
    expect(serviceIsReal('S3', ['AC-1 [real] stripe charge'])).toBe(false);
    expect(serviceIsReal('stripe', ['AC-1 [real] Stripe charge'])).toBe(true);
    expect(serviceIsReal('Mailgun API', ['AC-1 [real] Mailgun API send'])).toBe(true);
  });
});
