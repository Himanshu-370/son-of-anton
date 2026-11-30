import { KEYCHAIN_SERVICE } from '../../core/api-key.js';
import { antonHome } from '../../core/paths.js';
import { SLACK_ROLES, loadSlackConfig, loadSlackCredentials } from '../../slack/config.js';
import { drainOutbox, inspectOutbox, resolveOutboxEntry, type OutboxResolution } from '../../slack/outbox.js';
import { reconcileCheckpoints } from '../../slack/reconcile.js';
import { cleanupAll, expirePreviews, hostPreviewDeps, PREVIEW_LIFETIME_MS } from '../../preview/sandbox.js';
import { publishMilestone } from '../../slack/events.js';
import { isCurrent } from '../../core/job-actions.js';
import { attachCardMessage, dispatchSlackAction, prepareCardModal, type DispatchDeps } from '../../slack/actions.js';
import { composeSlackMessage, remindPendingSpecs } from '../../slack/spec-session.js';
import { collectRetros } from '../../retro/run.js';
import { classifyIntent } from '../../slack/intent-router.js';
import { createInboundHandler } from '../../slack/inbound.js';
import { startSlackService } from '../../slack/service.js';
import { reconcileSpendOnce } from '../../slack/spend-migration.js';
import { publishDueSpendNotices } from '../../slack/spend-notices.js';
import { isRunning } from '../../core/lock.js';
import { listProjects } from '../../core/registry.js';
import { createSlackRuntime } from '../../slack/transport.js';
import { slackSetupApi } from '../../slack/setup-api.js';
import { guard, resolveDeps, type CliDeps } from '../deps.js';

/**
 * Retro collection runs beside delivery, never inside it: `tick` starts one collection when it is due and
 * none is running, and returns at once, so a slow or hung batch fetch cannot delay Slack messages or reminders.
 */
export function retroCollector(collect: () => Promise<unknown>, opts: { intervalMs?: number; now?: () => number } = {}) {
  const interval = opts.intervalMs ?? 15 * 60_000;
  const now = opts.now ?? Date.now;
  let next = 0;
  let running: Promise<void> | undefined;
  return {
    tick(): void {
      if (running || now() < next) return;
      next = now() + interval;
      running = Promise.resolve()
        .then(collect)
        .then(() => undefined, () => undefined)
        .finally(() => { running = undefined; });
    },
    running: () => running !== undefined,
    /** Wait for a running collection, at most `ms` (service stop). */
    async settle(ms: number): Promise<void> {
      if (running) await Promise.race([running, new Promise((r) => setTimeout(r, ms).unref())]);
    },
  };
}

export async function serveCommand(deps: CliDeps = {}): Promise<number> {
  const d = resolveDeps(deps);
  return guard(d, async () => {
    // A LaunchAgent starts with an empty environment: the key comes from the Keychain, held in this
    // process's environment only, so job runs and spec turns spawned from here inherit it.
    const source = await d.ensureApiKey();
    if (source === 'keychain') d.out('Anthropic API key: loaded from the macOS Keychain.');
    else if (!source) {
      d.err(`No Anthropic API key in the environment or the macOS Keychain (service ${KEYCHAIN_SERVICE}). Slack job controls and paid answers will not work.`);
    }
    const home = antonHome();
    const config = await loadSlackConfig(home);
    const credentials = config && await loadSlackCredentials(home);
    if (!config || !credentials) {
      d.err('Run anton slack setup before starting the Slack service.');
      return 1;
    }
    // Before any Slack worker runs: bring this month's earlier spend into the host ledger once, so the cap counts it.
    try {
      const line = await reconcileSpendOnce({
        home, now: new Date(), projects: await listProjects(), teamId: config.teamId, running: isRunning,
      });
      if (line) d.out(line);
    } catch (e) {
      d.err(`Monthly cap not active yet: spend could not be reconciled (${e instanceof Error ? e.message : String(e)}).`);
    }
    // Sandbox runs of deliveries belong to this service: none outlives it, and leftovers from a crash go now.
    const preview = hostPreviewDeps(home);
    await cleanupAll(preview).catch(() => d.err('Could not remove earlier sandbox runs.'));
    // Slack orders run the same job actions as the CLI, in this process, with its effects.
    // Spec turns (the PM in Docker) run here too, with the same effects as anton new and anton spec.
    const dispatchDeps: DispatchDeps = {
      config, home,
      jobs: {
        preflight: d.preflight, spawnRun: d.spawnRun, stopContainer: d.stopContainer, retro: d.retro, kill: d.kill, sleep: d.sleep,
        findRunContainer: d.findRunContainer, removeRunContainer: d.removeRunContainer,
      },
      spec: {
        home, preflight: d.preflight, ensureImage: d.ensureImage, startContainer: d.startContainer, stopContainer: d.stopContainer,
        runAgent: d.runAgent, ensureRepoMap: d.ensureRepoMap, listFiles: d.listFiles, readHistory: d.readHistory,
      },
      // Membership is read live with the PM's token (groups:read), by user ID. The token stays in this closure:
      // role Q&A and its model call never see a Slack credential.
      access: {
        channel: (channelId) => slackSetupApi.channelInfo(credentials.pm.botToken, channelId),
        members: (channelId) => slackSetupApi.channelMembers(credentials.pm.botToken, channelId),
      },
      chat: { home },
      classify: (input) => classifyIntent(input, { home }),
      intentSecrets: { slackBot: credentials.pm.botToken, slackApp: credentials.pm.appToken },
      preview,
    };
    const inbound = createInboundHandler({
      log: d.out,
      dispatch: (action) => dispatchSlackAction(action, dispatchDeps),
      prepareModal: (action) => prepareCardModal(action, dispatchDeps),
    });
    const runtime = createSlackRuntime(config, credentials, inbound);
    dispatchDeps.postIntentThreadMessage = runtime.postIntentThreadMessage;
    let reconcileAt = 0;
    // Finished Retros queue their proposals here, so the coach can post lesson cards without the CLI.
    // Collecting reads submitted batches; it starts no new model call.
    const retros = retroCollector(() => collectRetros({ ...d.retro, out: () => undefined }));
    const service = await startSlackService({
      home, roles: SLACK_ROLES, open: runtime.open, log: d.out,
      async drain(connected, signal, canDeliver) {
        if (signal.aborted) return;
        if (Date.now() >= reconcileAt) {
          await reconcileCheckpoints({ home, loadConfig: async () => config });
          await remindPendingSpecs({ home }).catch(() => undefined);
          await publishDueSpendNotices(home).catch(() => undefined);
          const previewCheckAt = preview.now();
          const stopped = await expirePreviews((r) => isCurrent({
            project: r.project, jobId: r.jobId, stage: 'awaiting_final_review', revision: r.revision,
          }), preview).catch(() => []);
          for (const r of stopped) {
            d.out(`Sandbox run of ${r.project} stopped.`);
            if (previewCheckAt - r.startedAt >= PREVIEW_LIFETIME_MS) {
              await publishMilestone({
                scope: 'job', source: 'factory', kind: 'preview-expired',
                project: r.project, jobId: r.jobId, occurrence: String(r.startedAt),
              }, { home, loadConfig: async () => config });
            }
          }
          reconcileAt = Date.now() + 60_000;
        }
        retros.tick();
        if (!connected.size) return;
        await drainOutbox({
          home, config, signal,
          canDeliver,
          transport: runtime.transport(signal),
          compose: (event, channelId) => composeSlackMessage(event, { config, home, channelId }),
          attachCards: async (tokens, channelId, ts) => {
            for (const token of tokens) {
              if (!(await attachCardMessage(token, channelId, ts, { home }))) throw new Error('card binding failed');
            }
          },
        });
      },
    });
    await new Promise<void>((resolve) => {
      const clean = () => {
        removeSigint();
        process.off('SIGTERM', clean);
        resolve();
      };
      const removeSigint = d.onSigint(clean);
      process.once('SIGTERM', clean);
    }).finally(async () => {
      await service.stop();
      // Let accepted actions finish their local work; their records make a redelivery safe either way.
      await inbound.idle();
      await cleanupAll(preview).catch(() => undefined);
      await retros.settle(5_000);
    });
    return 0;
  });
}

export async function slackOutboxStatusCommand(deps: CliDeps = {}): Promise<number> {
  const d = resolveDeps(deps);
  return guard(d, async () => {
    const config = await loadSlackConfig();
    if (!config) {
      d.err('Run anton slack setup first.');
      return 1;
    }
    const { entries } = await inspectOutbox({ config });
    for (const status of ['pending', 'sent', 'failed', 'review', 'skipped'] as const) {
      const matching = entries.filter((entry) => entry.status === status);
      d.out(`${status}: ${matching.length}`);
      if (status === 'failed' || status === 'review') {
        for (const { id, event, claim, reason } of matching) {
          const target = event.scope === 'job' ? `${event.project}/${event.jobId}` : '#anton';
          d.out(`- ${id} ${target} ${event.kind}${claim ? ` (${claim.kind})` : ''}${reason ? ` — ${reason}` : ''}`);
        }
      }
    }
    return 0;
  });
}

export async function slackOutboxResolveCommand(
  action: string, id: string, options: { channelId?: string; timestamp?: string }, deps: CliDeps = {},
): Promise<number> {
  const d = resolveDeps(deps);
  return guard(d, async () => {
    const { channelId, timestamp } = options;
    if (!['retry', 'recheck', 'discard', 'bind-channel', 'confirm-thread'].includes(action)) {
      throw new Error('Choose retry, recheck, discard, bind-channel or confirm-thread.');
    }
    const config = await loadSlackConfig();
    if (!config) throw new Error('Run anton slack setup first.');
    let resolution: OutboxResolution;
    if (action === 'retry') {
      resolution = { action, id };
    } else {
      const { entries } = await inspectOutbox({ config });
      const claim = entries.find((entry) => entry.id === id && entry.status === 'review')?.claim;
      if (!claim) throw new Error('No matching delivery is waiting for review.');
      const marker = claim.request.marker;
      if (action === 'bind-channel') {
        if (claim.kind !== 'channel' || !channelId || !/^[CG][A-Z0-9]{2,31}$/.test(channelId) || channelId === config.channelId) {
          throw new Error('Supply the intended private project channel ID for this channel creation.');
        }
        const credentials = await loadSlackCredentials();
        if (!credentials) throw new Error('Run anton slack setup first.');
        const { slackSetupApi } = await import('../../slack/setup-api.js');
        const token = credentials.pm.botToken;
        const channel = await slackSetupApi.channelInfo(token, channelId).catch(() => undefined);
        if (!channel || channel.id !== channelId || !channel.isPrivate || channel.isShared || channel.isArchived
          || channel.name !== claim.request.name || (channel.teamId !== undefined && channel.teamId !== config.teamId)) {
          throw new Error('Slack could not verify the requested private project channel.');
        }
        const members = await slackSetupApi.channelMembers(token, channelId).catch((): string[] => []);
        if (!members.includes(config.ownerId) || !members.includes(config.roles.pm.botUserId)) {
          throw new Error('The owner and Anton PM must already be members of that channel.');
        }
        resolution = { action: 'confirm', id, marker, receipt: { channelId } };
      } else if (action === 'confirm-thread') {
        if (claim.kind !== 'thread' || !timestamp) throw new Error('Supply the suspected parent message timestamp.');
        const credentials = await loadSlackCredentials();
        if (!credentials) throw new Error('Run anton slack setup first.');
        const transport = createSlackRuntime(config, credentials).transport(AbortSignal.timeout(20_000));
        const confirmed = await transport.confirmParent(claim.request, timestamp).catch(() => false);
        if (!confirmed) throw new Error('Slack could not verify the parent message, sender and delivery marker.');
        resolution = { action: 'confirm', id, marker, receipt: { ts: timestamp } };
      } else {
        resolution = { action: action === 'recheck' ? 'recheck' : 'discard', id, marker };
      }
    }
    const result = await resolveOutboxEntry(resolution, { config });
    if (result !== 'resolved') throw new Error('That update is missing or has changed. Check anton slack outbox.');
    d.out('Slack outbox updated.');
    return 0;
  });
}
