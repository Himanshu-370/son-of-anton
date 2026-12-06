# One Slack app with personas (design, not built)

Status: design only. Nothing in `src/` changes yet. This needs a test Slack workspace to build safely.

## Problem
Setup creates nine Slack apps (one per role), each with its own app token, bot token and bot user. That is the longest part of setup and the main reason others struggle to use Anton.

## Idea
One app, one bot user. Each message is posted with `chat:write.customize` so Slack shows the role's name and icon (`username`, `icon_emoji`). Roles stay distinct in the channel; only one app is installed.

## What depends on nine identities today
These are the places that assume one bot user per role (found by reading the code, not by running it):
- `src/slack/config.ts`: the config schema requires nine distinct `appId` and `botUserId` values.
- `src/slack/setup.ts`: creates and verifies nine apps, one token pair each.
- `src/slack/outbox.ts` (lines ~25-27, 326-334, 413): a post is bound to `config.roles[role].botUserId`.
- `src/slack/actions.ts` (~520, 606-613, 820-825): mention routing decides which role was addressed by comparing mentioned bot user ids. With one bot, every mention is the same id, so routing must move to the message text (`@PM`-style prefix or a slash command) or to the thread's bound role.
- `src/slack/service.ts` and `src/slack/transport.ts`: open one Socket Mode connection per role. With one app there is one connection, and events must not be handled nine times.

## Proposed shape
1. Config v2: `{ teamId, ownerId, channelId, app: { appId, botUserId }, personas: Record<Role, { name, icon }> }`. Reading a v1 config keeps working; `anton init` offers a migration.
2. Manifest: one app named "Anton" with the PM's scopes plus `chat:write.customize` and `files:write`. Interactivity on.
3. Outbox: a request carries `role`; the sender adds `username` and `icon_emoji` from `personas[role]`. The destination check uses the single `botUserId`.
4. Routing: a thread or channel binds to a role (the intent router already tracks thread bindings in `intent-threads.json`). A mention of the bot goes to the PM unless the thread is bound to another role.
5. Service: one connection; the health file keeps the per-role keys, all showing the one connection's state, so `doctor` is unchanged.

## Migration
Keep v1 working. New installs use v2. An existing install keeps nine apps until the owner runs the migration, which creates the one app and rewrites the config (backup first).

## Risks and open questions
- Slack shows a "APP" tag and the persona name only on messages posted with the customize scope; confirm it also works in private channels and DMs.
- Mention routing is a behaviour change for users who `@`-mention individual role bots today.
- Role-only features (QA and Coach interactivity, file uploads) must be checked one by one.

## Test plan
Build in a throwaway workspace. Unit-test the config v1/v2 loader, the outbox persona fields and the routing rules with injected Slack clients first; then one manual run of a full job in the test workspace.
