import { decideProposal, proposalRevision, readProposals } from '../../lessons/proposals.js';
import type { Operation } from '../actions.js';
import { clean, result, type OperationEntry } from './support.js';

/** Deciding a lesson proposal. It is only ever run from a lesson card, never from a Confirm card. */
export const lessonOperation: OperationEntry<Extract<Operation, { kind: 'lesson' }>> = {
  current: async () => false,
  describe: () => result('refused', 'Open the lesson card to decide.'),
  pending: async (op, { home }) => {
    const p = (await readProposals(home)).find((x) => x.id === op.proposal.id);
    return p !== undefined && proposalRevision(p) === op.proposal.revision;
  },
  ifUnknown: true,
  run: async (op, { home }) => {
    const r = await decideProposal({
      proposalId: op.proposal.id, decision: op.decision, revision: op.proposal.revision, ...(op.text ? { text: op.text } : {}),
    }, home);
    switch (r.status) {
      case 'accepted': return result('done', `Added ${r.id} to ${r.file}.md`);
      case 'duplicate': return result('done', `Already saved: ${r.id}`);
      case 'rejected': return result('done', 'Proposal rejected.');
      case 'plugin': return result('done', `To add it, run on the Mac: anton plugins add ${clean(r.plugin)}`);
      case 'stale': return result('stale', 'That proposal changed or was already decided.');
      case 'failed': return result('refused', `Not added: ${clean(r.message)}`);
    }
  },
};
