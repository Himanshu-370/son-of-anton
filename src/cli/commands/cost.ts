import { budgetSettings, loadAntonConfig } from '../../core/anton-config.js';
import { averageJobCost, presetSummary, type Preset } from '../../core/cost-preview.js';
import { readMonthlySpend, readSpendLog } from '../../core/spend-log.js';
import { guard, resolveDeps, type CliDeps } from '../deps.js';

const money = (n: number) => `$${n.toFixed(2)}`;
const PRESET_NOTE: Record<Preset, string> = {
  economy: 'cheapest: the PM and tech lead use Sonnet',
  balanced: 'default: Opus plans, Sonnet builds',
  best: 'Opus also reviews code and security',
};

/** `anton cost`: what each model preset uses and costs per token, plus what your jobs have really cost. Read-only. */
export async function costCommand(deps: CliDeps = {}): Promise<number> {
  const d = resolveDeps(deps);
  return guard(d, async () => {
    const cfg = await loadAntonConfig();
    const current = cfg.models?.preset ?? 'balanced';
    d.out('Model presets (price per million tokens, input / output):');
    for (const p of ['economy', 'balanced', 'best'] as const) {
      d.out(`${p === current ? '*' : ' '} ${p}: ${PRESET_NOTE[p]}`);
      for (const m of presetSummary(p)) d.out(`    ${m.model} $${m.inPerM} / $${m.outPerM}  (${m.roles.join(', ')})`);
    }
    const overrides = Object.keys(cfg.models?.roles ?? {});
    if (overrides.length > 0) d.out(`Note: models.roles in your config overrides the preset for ${overrides.length} role${overrides.length === 1 ? '' : 's'} (${overrides.join(', ')}).`);
    d.out('');
    const { jobs, avgUsd } = averageJobCost((await readSpendLog()).entries);
    d.out(jobs === 0
      ? 'No finished jobs in your spend history yet.'
      : `Your ${jobs} past job${jobs === 1 ? '' : 's'} averaged ${money(avgUsd)} each (history, not a forecast).`);
    const cap = budgetSettings(cfg).monthlyUsd;
    const { settledUsd, reservedUsd } = await readMonthlySpend(new Date().toISOString().slice(0, 7));
    d.out(`This month: ${money(settledUsd)} spent, ${money(reservedUsd)} held${cap === undefined ? '' : `, of your ${money(cap)} cap`}.`);
    d.out('Change the preset in ~/anton/config.yaml under models.preset.');
    return 0;
  });
}
