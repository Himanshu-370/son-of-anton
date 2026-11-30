import { applySettingsChange, readSettingsHistory, SettingsConflict, type SettingEdit } from '../../core/settings-history.js';
import type { Operation } from '../actions.js';
import type { ConfirmationPayload } from '../card-store.js';
import { result, type Ctx, type OperationEntry } from './support.js';

/** Changing a setting from Slack, and undoing the last change. Both are guarded by the settings hash. */
type Of<K extends Operation['kind']> = Extract<Operation, { kind: K }>;

const common = {
  current: async (op: { expectedHash: string }, _payload: ConfirmationPayload, { home }: Ctx) => op.expectedHash === (await readSettingsHistory(home)).hash,
  describe: (op: { summary: string; effects: string }) => ({ description: op.summary, effects: op.effects }),
  // If the change landed, a retry is refused as stale by the hash; if not, retrying is safe.
  pending: async () => true,
  ifUnknown: true,
};

export const settingOperations: { setting: OperationEntry<Of<'setting'>>; 'undo-setting': OperationEntry<Of<'undo-setting'>> } = {
  setting: { ...common, run: (op, { home }) => applySetting(op, home) },
  'undo-setting': { ...common, run: (op, { home }) => applySetting(op, home) },
};

async function applySetting(op: Of<'setting'> | Of<'undo-setting'>, home: string) {
  try {
    const entry = await applySettingsChange(op.kind === 'undo-setting'
      ? { expectedHash: op.expectedHash, undoId: op.undoId }
      : { expectedHash: op.expectedHash, intent: op.intent, edits: op.edits as SettingEdit[] }, home);
    if (!entry) return result('done', 'Nothing needed changing.');
    const undo = op.kind === 'undo-setting' ? ' Say "undo that" to put it back.' : ' Say "undo that" to revert it.';
    return result('done', `${op.summary} Done. It applies from the next run.${undo}`);
  } catch (e) {
    if (e instanceof SettingsConflict) return result('stale', 'The settings changed since this card was shown. Nothing was changed. Ask again.');
    throw e;
  }
}
