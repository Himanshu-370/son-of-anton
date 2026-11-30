import { z } from 'zod';
import { PRICES } from '../agent/pricing.js';
import type { AntonConfig } from '../core/anton-config.js';
import { usd } from '../core/budget.js';
import { ROLE_MODELS, type Role } from '../core/config.js';
import { resolveModel } from '../core/model-settings.js';
import { readSettingsHistory, type SettingsHistoryEntry } from '../core/settings-history.js';
import { forecastSpend, spendTotals } from '../core/spend-insights.js';
import { readMonthlySpend, readSpendLog, spendReconciled, type SpendEntry } from '../core/spend-log.js';

/*
 * Plain-English control of spend limits and models. The router only picks an intent and its fields; this module
 * checks them against the real config, builds the preview text (every figure computed here from the config and
 * the host spend log, never by a model) and returns an operation for the confirm card. Applying it goes through
 * applySettingsChange, which keeps comments, records history and refuses a config that changed in between.
 */

const ROLE_NAMES = Object.keys(ROLE_MODELS) as [Role, ...Role[]];
const PRESETS = ['economy', 'balanced', 'best'] as const;
type Preset = (typeof PRESETS)[number];

export const settingsFields = {
  limit: z.enum(['overall', 'chat', 'job_default']),
  amountUsd: z.number().min(0).max(5000),
  role: z.enum(ROLE_NAMES),
  model: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,60}$/),
  effort: z.enum(['low', 'medium', 'high']),
  preset: z.enum(PRESETS),
};
type SettingsArgs = Partial<{ [K in keyof typeof settingsFields]: z.infer<(typeof settingsFields)[K]> }> & { project?: string };

export const settingsRegistry = {
  set_limit: {
    description: 'Change a spending limit. limit is overall (the monthly cap across everything), chat (the monthly Slack answer pool) or job_default (the budget new jobs start with). amountUsd is the new amount.',
    fields: ['limit', 'amountUsd'],
  },
  set_model: {
    description: 'Change the model or effort for one role. Extract the role, and the model (haiku, sonnet, opus or a full model id) and/or the effort.',
    fields: ['role', 'model', 'effort'],
  },
  set_preset: { description: 'Switch every role to a model preset: economy, balanced or best.', fields: ['preset'] },
  undo_setting: { description: 'Undo the latest change the Owner made to a limit, model or preset.', fields: [] },
  settings_history: { description: 'Show the recent changes to limits, models and presets.', fields: [] },
  spend_query: { description: 'Answer how much was spent. Optionally for one project or role.', fields: ['project', 'role'] },
} as const;
export type SettingsIntentName = keyof typeof settingsRegistry;
export const isSettingsIntent = (name: string): name is SettingsIntentName => Object.hasOwn(settingsRegistry, name);

export type SettingEditValue = { path: string[]; value?: unknown };
export type SettingOperation =
  | { kind: 'setting'; intent: string; edits: SettingEditValue[]; expectedHash: string; summary: string; effects: string }
  | { kind: 'undo-setting'; undoId: string; expectedHash: string; summary: string; effects: string };

export type SettingsResolution =
  | { kind: 'read-only'; intent: 'settings_history' | 'spend_query'; project?: string; role?: Role }
  | { kind: 'operation'; operation: SettingOperation }
  | { kind: 'clarification' | 'refused'; text: string };

const LIMITS = {
  overall: { label: 'the overall monthly cap', path: ['budget', 'monthlyUsd'], min: 0, max: 5000 },
  chat: { label: 'the Slack chat pool', path: ['chat', 'monthlyUsd'], min: 0, max: 5000 },
  job_default: { label: 'the default job budget', path: ['budget', 'defaultUsd'], min: 0.5, max: 500 },
} as const;

function limitValue(config: AntonConfig, limit: keyof typeof LIMITS): number {
  if (limit === 'overall') return config.budget?.monthlyUsd ?? NaN;
  if (limit === 'chat') return config.chat?.monthlyUsd ?? 5;
  return config.budget?.defaultUsd ?? 10;
}

/** haiku, sonnet and opus resolve to the newest verified id of that family. */
function canonicalModel(model: string): string | undefined {
  if (Object.hasOwn(PRICES, model)) return model;
  return Object.keys(PRICES).find((id) => id.includes(`-${model}-`));
}

const MODEL_NOTES: [string, string][] = [
  ['haiku', 'Haiku: much cheaper, less careful on long or tricky work.'],
  ['sonnet', 'Sonnet: balanced cost and care.'],
  ['opus', 'Opus: the most capable, and the most expensive.'],
];
const noteFor = (model: string) => MODEL_NOTES.find(([family]) => model.includes(`-${family}-`))?.[1] ?? '';
const priceSum = (model: string) => (PRICES[model]?.inPerM ?? 0) + (PRICES[model]?.outPerM ?? 0);

const monthOf = (now: Date) => now.toISOString().slice(0, 7);
const inMonth = (entries: readonly SpendEntry[], now: Date) => entries.filter(({ at }) => at.startsWith(monthOf(now)));

async function limitEffects(limit: keyof typeof LIMITS, amount: number, home: string, now: Date): Promise<string> {
  if (limit === 'job_default') return 'New jobs start with this budget. Jobs already running keep theirs.';
  if (limit === 'chat') return 'Slack answers and the plain-English router share this pool. At the limit they fall back to status and the exact commands.';
  const { entries } = await readSpendLog(home);
  const { settledUsd, reservedUsd } = await readMonthlySpend(monthOf(now), home);
  const { thisMonthUsd } = spendTotals(entries, now);
  const { projectedUsd } = forecastSpend(thisMonthUsd, now);
  const lines = [
    amount === 0 ? 'A $0.00 cap stops all paid work.' : 'At the cap, running builds pause, Slack answers fall back to status, and calls will not start.',
    `This month: ${usd(settledUsd + reservedUsd)} counted so far, on pace for ${usd(projectedUsd)}.`,
  ];
  if (!(await spendReconciled(home))) lines.push('The cap starts counting once anton serve has reconciled this month, at its next start.');
  return lines.join(' ');
}

function rolesChanged(before: AntonConfig, after: AntonConfig): string[] {
  return ROLE_NAMES.flatMap((role) => {
    const a = resolveModel(before, role);
    const b = resolveModel(after, role);
    return a.model === b.model && a.effort === b.effort ? [] : [`${role}: ${a.model} → ${b.model}`];
  });
}

export async function resolveSettingsIntent(
  name: SettingsIntentName, args: SettingsArgs, home: string, now = new Date(),
): Promise<SettingsResolution> {
  const { hash, config, history } = await readSettingsHistory(home);
  if (name === 'settings_history') return { kind: 'read-only', intent: name };
  if (name === 'spend_query') return { kind: 'read-only', intent: name, project: args.project, role: args.role };

  if (name === 'undo_setting') {
    const target = history.findLast(({ source }) => source === 'slack');
    if (!target) return { kind: 'refused', text: 'There is no setting change to undo.' };
    return {
      kind: 'operation',
      operation: {
        kind: 'undo-setting', undoId: target.id, expectedHash: hash,
        summary: `Undo the latest setting change (${target.intent}).`,
        effects: `${describeChanges(target)} Applies from the next run.`,
      },
    };
  }

  if (name === 'set_limit') {
    if (!args.limit) return { kind: 'clarification', text: 'Which limit: the overall monthly cap, the Slack chat pool, or the default job budget?' };
    const limit = LIMITS[args.limit];
    if (args.amountUsd === undefined) return { kind: 'clarification', text: `What amount in USD for ${limit.label}?` };
    if (args.amountUsd < limit.min || args.amountUsd > limit.max) {
      return { kind: 'refused', text: `${limit.label} must be between ${usd(limit.min)} and ${usd(limit.max)}.` };
    }
    const before = limitValue(config, args.limit);
    if (before === args.amountUsd) return { kind: 'refused', text: `${limit.label} is already ${usd(before)}.` };
    return {
      kind: 'operation',
      operation: {
        kind: 'setting', intent: 'set_limit', expectedHash: hash,
        edits: [{ path: [...limit.path], value: args.amountUsd }],
        summary: `Change ${limit.label} from ${Number.isNaN(before) ? 'no cap' : usd(before)} to ${usd(args.amountUsd)}.`,
        effects: await limitEffects(args.limit, args.amountUsd, home, now),
      },
    };
  }

  if (name === 'set_preset') {
    if (!args.preset) return { kind: 'clarification', text: 'Which preset: economy, balanced or best?' };
    const current: Preset = config.models?.preset ?? 'balanced';
    if (current === args.preset) return { kind: 'refused', text: `The ${current} preset is already in use.` };
    const changed = rolesChanged(config, { ...config, models: { ...config.models, preset: args.preset } });
    return {
      kind: 'operation',
      operation: {
        kind: 'setting', intent: 'set_preset', expectedHash: hash, edits: [{ path: ['models', 'preset'], value: args.preset }],
        summary: `Switch the model preset from ${current} to ${args.preset}.`,
        effects: `${changed.length ? `Changes: ${changed.join('; ')}.` : 'No role changes model; per-role overrides still apply.'} Applies from the next run.`,
      },
    };
  }

  // set_model
  if (!args.role) return { kind: 'clarification', text: 'Which role should change?' };
  if (!args.model && !args.effort) return { kind: 'clarification', text: `Which model or effort for ${args.role}?` };
  const model = args.model ? canonicalModel(args.model) : undefined;
  if (args.model && !model) {
    const known = Object.keys(PRICES).join(', ');
    return { kind: 'refused', text: `${args.model} has no verified price here, so spend could not be tracked. Known models: ${known}.` };
  }
  const now_ = resolveModel(config, args.role);
  const next = { model: model ?? now_.model, effort: args.effort ?? now_.effort };
  if (next.model === now_.model && next.effort === now_.effort) return { kind: 'refused', text: `${args.role} already uses ${now_.model} at ${now_.effort} effort.` };
  const existing = config.models?.roles?.[args.role] ?? {};
  const value = { ...existing, ...(model ? { model } : {}), ...(args.effort ? { effort: args.effort } : {}) };
  const { entries } = await readSpendLog(home);
  const monthRole = inMonth(entries, now).filter((e) => e.role === args.role).reduce((sum, e) => sum + e.usd, 0);
  const ratio = priceSum(now_.model) > 0 ? priceSum(next.model) / priceSum(now_.model) : 1;
  const estimate = monthRole > 0 && next.model !== now_.model
    ? ` At this month's usage (${usd(monthRole)} for ${args.role}) that is roughly ${usd(monthRole * ratio)}.` : '';
  return {
    kind: 'operation',
    operation: {
      kind: 'setting', intent: 'set_model', expectedHash: hash, edits: [{ path: ['models', 'roles', args.role], value }],
      summary: `Change ${args.role} from ${now_.model} (${now_.effort}) to ${next.model} (${next.effort}).`,
      effects: `${next.model !== now_.model ? noteFor(next.model) : ''}${estimate} Applies from the next run; running jobs keep their models.`.trim(),
    },
  };
}

function describeChanges(entry: SettingsHistoryEntry): string {
  const show = (v: unknown) => (v === undefined ? 'unset' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return entry.changes.map(({ path, before, after }) => `${path.join('.')}: ${show(after)} → ${show(before)}.`).join(' ');
}

/** The last few setting changes, newest first. */
export async function settingsHistoryText(home: string, limit = 5): Promise<string> {
  const { history } = await readSettingsHistory(home);
  if (!history.length) return 'No setting changes recorded yet.';
  const show = (v: unknown) => (v === undefined ? 'unset' : typeof v === 'object' ? JSON.stringify(v) : String(v));
  return history.slice(-limit).reverse().map((e) => {
    const what = e.changes.map(({ path, before, after }) => `${path.join('.')} ${show(before)} → ${show(after)}`).join('; ');
    const how = e.source === 'file' ? 'edited by hand' : e.source === 'auto' ? 'automatic' : e.undoOf ? 'undo' : 'from Slack';
    return `${e.at.slice(0, 16).replace('T', ' ')} UTC · ${how} · ${what}`;
  }).join('\n');
}

const top = (values: Map<string, number>, n = 5) =>
  [...values].sort(([, a], [, b]) => b - a).slice(0, n).map(([key, cost]) => `${key} ${usd(cost)}`).join(' · ') || 'none';

/** Spend answered straight from the host ledger. The numbers are computed here; no model writes them. */
export async function spendAnswer(home: string, now: Date, filter: { project?: string; role?: Role } = {}): Promise<string> {
  const { entries: all, skipped } = await readSpendLog(home);
  const entries = all.filter((e) => (!filter.project || e.project === filter.project) && (!filter.role || e.role === filter.role));
  const { thisMonthUsd, lastMonthUsd, by } = spendTotals(entries, now);
  const weekStart = now.getTime() - 7 * 86_400_000;
  const week = entries.reduce((sum, e) => (Date.parse(e.at) >= weekStart && Date.parse(e.at) <= now.getTime() ? sum + e.usd : sum), 0);
  const scope = [filter.project, filter.role].filter(Boolean).join(' / ');
  const { projectedUsd } = forecastSpend(thisMonthUsd, now);
  const lines = [
    `${scope ? `${scope}: ` : ''}${usd(thisMonthUsd)} this month (last month ${usd(lastMonthUsd)}), ${usd(week)} in the last 7 days.`,
    `On pace for ${usd(projectedUsd)} this month.`,
  ];
  if (!filter.project) lines.push(`By project: ${top(by.project)}`);
  if (!filter.role) lines.push(`By role: ${top(by.role)}`);
  lines.push(`By source: ${top(by.source)}`);
  if (skipped) lines.push(`${skipped} unreadable spend log ${skipped === 1 ? 'line' : 'lines'} were skipped.`);
  return lines.join('\n');
}
