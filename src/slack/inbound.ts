import { z } from 'zod';
import type { SlackRole } from './config.js';
import type { ActionResult, ModalDecision, SlackAction } from './actions.js';
import { MODAL_CALLBACK, readModalInput, type ModalView } from './views.js';
import { sanitizeSlackText } from './text.js';

/*
 * Socket Mode input, normalized from the fields Slack supplies. Identity comes only from Slack IDs.
 * Bots, edits, forwarded messages and subtype events never become orders.
 */

export { sanitizeSlackText } from './text.js';
export type Normalized = { kind: 'action'; action: SlackAction } | { kind: 'ignored'; reason: string };
const ignored = (reason: string): Normalized => ({ kind: 'ignored', reason });

const team = z.string().regex(/^T[A-Z0-9]{1,31}$/);
const user = z.string().regex(/^[UW][A-Z0-9]{1,31}$/);
const app = z.string().regex(/^A[A-Z0-9]{1,31}$/);
const channel = z.string().regex(/^[CDG][A-Z0-9]{1,31}$/);
const ts = z.string().regex(/^\d{1,16}\.\d{1,6}$/);

const commandBody = z.object({
  team_id: team, user_id: user, channel_id: channel, api_app_id: app,
  trigger_id: z.string().regex(/^[A-Za-z0-9.]{1,100}$/), command: z.literal('/anton'), text: z.string().max(4000).default(''),
  enterprise_id: z.undefined().optional(),
});

/** `/anton …`. Keyed by trigger ID, which Slack keeps on a retried delivery. */
/** `/anton new <idea>` leaves no message behind, so the reply repeats the idea before the work starts. */
function newProjectEcho(text: string | undefined): string {
  const idea = /^new\s+([\s\S]+)/i.exec(text ?? '')?.[1]?.trim();
  if (!idea) return '';
  return `New project request: ${idea.length > 300 ? `${idea.slice(0, 297)}...` : idea}\n`;
}

export function normalizeCommand(body: unknown, role: SlackRole): Normalized {
  const b = commandBody.safeParse(body);
  if (!b.success) return ignored('unreadable command');
  const d = b.data;
  return {
    kind: 'action',
    action: {
      via: 'command', key: `cmd:${d.team_id}:${d.trigger_id}`,
      actor: { teamId: d.team_id, userId: d.user_id, isBot: false },
      source: { appId: d.api_app_id, role, channelId: d.channel_id },
      // Room for a job description; the router limits each use further.
      text: sanitizeSlackText(d.text, 3000),
    },
  };
}

const blockActionBody = z.object({
  type: z.literal('block_actions'),
  team: z.object({ id: team }),
  user: z.object({ id: user, team_id: team.optional() }),
  api_app_id: app,
  channel: z.object({ id: channel }),
  container: z.object({ message_ts: ts }),
  actions: z.array(z.object({ action_id: z.string().max(255), value: z.string().regex(/^[a-f0-9]{32}$/), action_ts: ts })).length(1),
  trigger_id: z.string().regex(/^[A-Za-z0-9.]{1,100}$/).optional(),
  enterprise: z.null().optional(),
});

/** A button click. The value is only the card token; what it does comes from the stored card. */
export function normalizeBlockAction(body: unknown, role: SlackRole): Normalized {
  const b = blockActionBody.safeParse(body);
  if (!b.success) return ignored('unreadable interaction');
  const d = b.data;
  const act = d.actions[0]!;
  if (d.user.team_id !== undefined && d.user.team_id !== d.team.id) return ignored('foreign user');
  return {
    kind: 'action',
    action: {
      via: 'card', key: `card:${d.team.id}:${d.channel.id}:${d.container.message_ts}:${act.action_ts}`,
      actor: { teamId: d.team.id, userId: d.user.id, isBot: false },
      source: { appId: d.api_app_id, role, channelId: d.channel.id, messageTs: d.container.message_ts },
      token: act.value,
      ...(d.trigger_id ? { triggerId: d.trigger_id } : {}),
    },
  };
}

const viewBody = z.object({
  type: z.literal('view_submission'),
  team: z.object({ id: team }),
  user: z.object({ id: user, team_id: team.optional() }),
  api_app_id: app,
  view: z.object({
    id: z.string().regex(/^V[A-Z0-9]{1,31}$/),
    callback_id: z.literal(MODAL_CALLBACK),
    private_metadata: z.string().max(3000),
    state: z.object({ values: z.record(z.string(), z.unknown()) }),
  }),
  enterprise: z.null().optional(),
});
const modalMeta = z.strictObject({ token: z.string().regex(/^[a-f0-9]{32}$/), channelId: channel, messageTs: ts });

/**
 * A submitted card modal. The channel and message come from the private metadata Anton set when it opened the
 * view; the router still checks them against the stored card. Keyed by the view ID, which one submission keeps.
 */
export function normalizeViewSubmission(body: unknown, role: SlackRole): Normalized {
  const b = viewBody.safeParse(body);
  if (!b.success) return ignored('unreadable view');
  const d = b.data;
  if (d.user.team_id !== undefined && d.user.team_id !== d.team.id) return ignored('foreign user');
  let meta: z.infer<typeof modalMeta>;
  try {
    const parsed = modalMeta.safeParse(JSON.parse(d.view.private_metadata));
    if (!parsed.success) return ignored('unreadable view');
    meta = parsed.data;
  } catch {
    return ignored('unreadable view');
  }
  return {
    kind: 'action',
    action: {
      via: 'card', key: `card:${d.team.id}:view:${d.view.id}`,
      actor: { teamId: d.team.id, userId: d.user.id, isBot: false },
      source: { appId: d.api_app_id, role, channelId: meta.channelId, messageTs: meta.messageTs },
      token: meta.token,
      input: readModalInput(undefined, d.view.state.values),
    },
  };
}

const eventBody = z.object({
  team_id: team, api_app_id: app, event_id: z.string().regex(/^Ev[A-Za-z0-9]{1,40}$/),
  event: z.object({
    type: z.enum(['message', 'app_mention']),
    user: user.optional(), channel: channel, ts, thread_ts: ts.optional(), text: z.string().max(40_000).optional(),
    bot_id: z.unknown().optional(), subtype: z.unknown().optional(), edited: z.unknown().optional(),
    message: z.unknown().optional(), previous_message: z.unknown().optional(),
    attachments: z.array(z.record(z.string(), z.unknown())).optional(), user_team: z.string().optional(),
  }),
});

/** A message or mention. Owner intent routing and existing job-thread replies use the normalized event. */
export function normalizeEvent(body: unknown, role: SlackRole): Normalized {
  const b = eventBody.safeParse(body);
  if (!b.success) return ignored('unreadable event');
  const { event: e, ...d } = b.data;
  if (e.bot_id !== undefined) return ignored('bot');
  if (e.subtype !== undefined || e.message !== undefined || e.previous_message !== undefined) return ignored('subtype');
  if (e.edited !== undefined) return ignored('edit');
  if (e.attachments?.some((a) => a.is_share === true || a.is_msg_unfurl === true || a.original_url !== undefined)) return ignored('forward');
  if (!e.user) return ignored('no user');
  // A command answered in the channel shows up as the user's own message; the command already ran, so it is not a second request.
  if (/^\s*\/anton(\s|$)/i.test(e.text ?? '')) return ignored('command echo');
  if (e.user_team !== undefined && e.user_team !== d.team_id) return ignored('foreign user');
  // The users and bots mentioned, in order, from Slack's own mention syntax (the text itself is cleaned).
  const mentions = [...(e.text ?? '').matchAll(/<@([UW][A-Z0-9]{1,31})(?:\|[^>]*)?>/g)].map((m) => m[1]!).slice(0, 20);
  return {
    kind: 'action',
    action: {
      via: 'message', key: `event:${d.team_id}:${d.event_id}`, eventType: e.type, mentions,
      actor: { teamId: d.team_id, userId: e.user, isBot: false },
      source: { appId: d.api_app_id, role, channelId: e.channel, messageTs: e.ts, ...(e.thread_ts ? { threadTs: e.thread_ts } : {}) },
      text: sanitizeSlackText(e.text, 6001),
    },
  };
}

export type Reply =
  | { response_type: 'ephemeral' | 'in_channel'; text: string; replace_original?: false }
  /** Replaces the clicked card in place: its buttons are gone and the outcome shows on it. */
  | { replace_original: true; text: string; blocks: unknown[] };
type Ack = (reply?: Reply) => Promise<void>;
type Respond = (reply: Reply) => Promise<unknown>;

/** Post a private reply to the acting user (an ephemeral message), for inputs without a response URL. */
type Notify = (text: string) => Promise<unknown>;
type OpenView = (triggerId: string, view: ModalView) => Promise<unknown>;

export interface InboundHandler {
  command(body: unknown, role: SlackRole, ack: Ack, respond: Respond): Promise<void>;
  action(body: unknown, role: SlackRole, ack: Ack, respond: Respond, openView?: OpenView): Promise<void>;
  view(body: unknown, role: SlackRole, ack: () => Promise<void>, notify: (action: SlackAction) => Notify): Promise<void>;
  event(body: unknown, role: SlackRole, notify?: (action: SlackAction) => Notify): Promise<void>;
  /** Resolves when all accepted work has finished (service stop and tests). */
  idle(): Promise<void>;
}

/** The clicked message's blocks without its buttons, so a finished card keeps its content. */
function cardContent(body: unknown): unknown[] | undefined {
  const blocks = (body as { message?: { blocks?: unknown } } | undefined)?.message?.blocks;
  if (!Array.isArray(blocks)) return undefined;
  return blocks.filter((b) => !(b && typeof b === 'object' && (b as { type?: unknown }).type === 'actions')).slice(0, 48);
}

/** Plain, mention-free reply text. Denials carry only Anton's fixed lines, which say nothing about projects. */
export function renderResult(r: ActionResult): string {
  const lines = r.lines.map((l) => sanitizeSlackText(l, 500)).filter(Boolean).slice(0, 20);
  const fallback: Record<ActionResult['status'], string> = {
    done: 'Done.', duplicate: 'That was already handled.', 'in-progress': 'Already working on that.',
    denied: 'Only the Anton owner can do that here.', ignored: 'Nothing to do.', stale: 'That is out of date. Nothing was changed.',
    refused: 'Nothing was changed.', unsupported: 'Anton cannot do that from Slack yet.', failed: 'That did not work. Check the CLI.',
  };
  const text = lines.length ? lines.join('\n') : fallback[r.status];
  return text.slice(0, 3000);
}

/**
 * Acknowledge within Slack's three seconds, then run the action in the background. Idempotency lives in
 * the action store, so a redelivery during or after the work is answered without acting twice.
 */
export function createInboundHandler(deps: {
  dispatch(action: SlackAction): Promise<ActionResult>;
  /** Whether a card click opens a modal first. Fast and local: it runs before the trigger expires. */
  prepareModal?(action: Extract<SlackAction, { via: 'card' }>): Promise<ModalDecision>;
  log?: (message: string) => void;
  maxPending?: number;
  /** A card click still working after this long gets a private "still working" note (default 3 s). */
  slowNoticeMs?: number;
}): InboundHandler {
  const active = new Set<Promise<void>>();
  const max = deps.maxPending ?? 8;
  const log = deps.log ?? (() => {});

  function start(work: () => Promise<void>): void {
    const p: Promise<void> = Promise.resolve()
      .then(work)
      .catch(() => log('Slack action failed to complete.'))
      .finally(() => { active.delete(p); });
    active.add(p);
  }

  async function reply(respond: Respond, r: ActionResult, card?: unknown[]): Promise<void> {
    if (r.status === 'ignored') return;
    const text = renderResult(r);
    if (r.close && card) {
      const outcome = { type: 'context', elements: [{ type: 'plain_text', text: `${r.status === 'done' ? '✅' : '⚪'} ${text}`.slice(0, 2000), emoji: true }] };
      const replaced = await respond({ replace_original: true, text, blocks: [...card, outcome] }).then(() => true, () => false);
      if (replaced) return;
    }
    await respond({ response_type: 'ephemeral', text, replace_original: false }).catch(() => log('Slack reply failed.'));
  }

  async function interactive(
    n: Normalized, ack: Ack, respond: Respond, ackText: boolean, openView?: OpenView, card?: unknown[],
  ): Promise<void> {
    if (n.kind === 'ignored') {
      await ack(ackText ? { response_type: 'ephemeral', text: 'Anton could not read that.' } : undefined);
      return;
    }
    const busy = active.size >= max;
    if (ackText) {
      // A new project is posted to the channel (Slack also shows who ran the command), so the idea stays in the history.
      const echo = busy ? '' : newProjectEcho('text' in n.action ? n.action.text : undefined);
      await ack({
        response_type: echo ? 'in_channel' : 'ephemeral',
        text: busy ? 'Anton is busy. Try again in a moment.' : `${echo}Working on it.`,
      });
    }
    else await ack();
    if (busy) {
      if (!ackText) await reply(respond, { status: 'refused', lines: ['Anton is busy. Try again in a moment.'] });
      return;
    }
    const action = n.action;
    if (action.via === 'card' && deps.prepareModal) {
      // Open the modal at once (the trigger lasts three seconds); the submission does the work.
      const decision = await deps.prepareModal(action).catch((): ModalDecision => ({ kind: 'refused', result: { status: 'failed', lines: [] } }));
      if (decision.kind === 'modal') {
        if (!action.triggerId || !openView) return reply(respond, { status: 'refused', lines: ['Anton could not open the form. Try again.'] });
        await openView(action.triggerId, decision.view).catch((e: unknown) => {
          // Slack's error code only (for example expired_trigger_id or invalid_arguments), never the payload.
          const code = (e as { data?: { error?: unknown } })?.data?.error;
          log(`Slack form failed to open${typeof code === 'string' && /^[a-z_]{1,60}$/.test(code) ? `: ${code}` : '.'}`);
          return reply(respond, { status: 'refused', lines: ['Anton could not open the form. Try again.'] });
        });
        return;
      }
      if (decision.kind !== 'direct') return reply(respond, decision.result, card);
    }
    start(async () => {
      // A click on a card (Run installs for minutes) must never look like nothing happened.
      const slow = ackText ? undefined : setTimeout(() => {
        void respond({ response_type: 'ephemeral', text: 'Working on it. This can take a few minutes.', replace_original: false }).catch(() => undefined);
      }, deps.slowNoticeMs ?? 3000);
      try {
        await reply(respond, await deps.dispatch(action), card);
      } finally {
        clearTimeout(slow);
      }
    });
  }

  return {
    command: (body, role, ack, respond) => interactive(normalizeCommand(body, role), ack, respond, true),
    action: (body, role, ack, respond, openView) =>
      interactive(normalizeBlockAction(body, role), ack, respond, false, openView, cardContent(body)),
    async view(body, role, ack, notify) {
      // Closing the modal is the acknowledgement; the result arrives as a private message.
      await ack();
      const n = normalizeViewSubmission(body, role);
      if (n.kind === 'ignored') return;
      const action = n.action;
      const send = notify(action);
      if (active.size >= max) {
        await send('Anton is busy. Try again in a moment.').catch(() => log('Slack reply failed.'));
        return;
      }
      start(async () => {
        const r = await deps.dispatch(action);
        if (r.status !== 'ignored') await send(renderResult(r)).catch(() => log('Slack reply failed.'));
      });
    },
    async event(body, role, notify) {
      const n = normalizeEvent(body, role);
      if (n.kind === 'ignored' || active.size >= max) return;
      const action = n.action;
      start(async () => {
        const r = await deps.dispatch(action);
        if (r.status !== 'ignored' && notify) await notify(action)(renderResult(r)).catch(() => log('Slack reply failed.'));
      });
    },
    async idle() {
      while (active.size) await Promise.allSettled([...active]);
    },
  };
}
