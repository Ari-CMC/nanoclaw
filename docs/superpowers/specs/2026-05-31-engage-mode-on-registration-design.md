# Engage-mode choice on channel registration

**Status:** Draft — pending approval
**Date:** 2026-05-31
**Owner:** Ari + Claude

## Background

When a new WhatsApp chat (or any channel) is auto-registered, the host sends an approval card to the owner asking which agent group should handle it. On approval, `src/modules/permissions/index.ts` (lines ~475 and ~579) hard-codes `engage_mode='mention'` for the new wiring:

```ts
// Default to 'mention' for both groups and DMs so the bot only fires when
// explicitly addressed with the trigger word (`@<AssistantName>`).
// The owner can flip individual wirings to 'pattern' + '.' for personal DMs
// where every message should wake the agent (e.g. WhatsApp Self).
const engageMode: MessagingGroupAgent['engage_mode'] = 'mention';
```

The mention default is correct for human-to-human DMs and mixed-human groups (a v1-era always-on default caused a brother-DM bot to respond to every message — not workable). It is wrong for "solo workspace" groups where Ari is the only human and every message is intended for the agent regardless of tag.

There is no way to detect a solo group at registration time (a group with one human today might add a second tomorrow), so the choice must be surfaced to the approver per wiring.

## Goal

Let the approver pick the engage mode at registration time, with a safe default. No DB schema change. Existing wirings unaffected.

## Non-goals

- Changing engagement behavior after registration (covered by `ncl wirings update`; an agent-side MCP tool for self-tuning is out of scope here).
- Detecting group participant counts at registration time.
- Changing the engage mode for any existing wiring.
- Adding new engage modes beyond the existing `pattern`/`mention`/`mention-sticky` set.

## Decision summary

| Decision | Choice |
|---|---|
| Card shape | Two sequential cards. Card 1 unchanged (which agent?). Card 2 new (trigger mode?). |
| Order in create-new branch | Card 1 → name reply → Card 2 → wire complete. |
| Default | "Only when @-mentioned" (matches today's hard-coded default). |
| Pending-state storage | In-memory `Map<approverUserId, ...>`, module-scoped, same pattern as the existing `awaitingNameInput`. |
| Wiring timing | Created with mention at Card 1 answer (preserves immediate replay). Card 2 patches to `pattern='.'` if approver picks "Every message". |

## Architecture

All changes confined to `src/modules/permissions/index.ts` plus tests in `src/modules/permissions/channel-approval.test.ts`. No router change, no DB schema change.

### New module-level state

```ts
const awaitingEngageMode = new Map<string /* approverUserId */, {
  mgaId: string;
  agentGroupId: string;
  messagingGroupId: string;
  dmChannelType: string;
  dmPlatformId: string;
}>();
```

Entries are set at Card 1 completion (both connect-existing and create-new branches) and deleted when Card 2 is answered. To bound memory on abandoned cards, each `set` is paired with a `setTimeout(() => awaitingEngageMode.delete(id), 5 * 60_000)` (5-minute TTL).

### Card 2 payload

Sent via the existing `chat-sdk` `ask_question` delivery path, identical mechanics to Card 1.

```ts
{
  type: 'ask_question',
  questionId: `engage:${mgaId}`,
  title: '⚙️ Trigger mode',
  question: 'When should I respond in this chat?',
  options: [
    { label: 'Only when @-mentioned', value: 'engage:mention', selectedLabel: 'Set to mention-only' },
    { label: 'Every message',          value: 'engage:always',  selectedLabel: 'Set to always-on' },
  ],
}
```

The `engage:` question-id prefix distinguishes Card 2 from Card 1 (which uses `messaging_group_id` as the question id). The new response handler returns `true` for any question id starting with `engage:` and `false` otherwise, leaving Card 1's handler untouched.

### Response handler

Registered via `registerResponseHandler(handleEngageModeResponse)`. Pseudocode:

```ts
async function handleEngageModeResponse(payload): Promise<boolean> {
  if (!payload.questionId.startsWith('engage:')) return false;

  const pending = awaitingEngageMode.get(payload.userId);
  if (!pending) {
    log.warn('engage-mode card: no pending entry (host restart or expired TTL)', { userId: payload.userId });
    await dmFallback(payload.userId, 'Couldn\'t apply that choice — use `ncl wirings update --id <mgaId> --engage-mode pattern --engage-pattern .` to flip after the fact.');
    return true;
  }

  awaitingEngageMode.delete(payload.userId);

  if (payload.value === 'engage:always') {
    updateMessagingGroupAgent(pending.mgaId, { engage_mode: 'pattern', engage_pattern: '.' });
    const session = findSessionForAgent(pending.agentGroupId, pending.messagingGroupId, null);
    if (session) await wakeContainer(session);
    log.info('engage-mode card answered: always-on', { mgaId: pending.mgaId, approverId: payload.userId });
    await dmConfirm(pending, 'Set to always-on — I\'ll respond to every message in this chat.');
  } else {
    log.info('engage-mode card answered: mention-only', { mgaId: pending.mgaId, approverId: payload.userId });
    await dmConfirm(pending, 'Set to mention-only — @-mention me to wake me up.');
  }

  return true;
}
```

`updateMessagingGroupAgent` already exists in `src/db/messaging-groups.ts`. `findSessionForAgent` already exists in `src/db/sessions.ts`. `wakeContainer` already exists in `src/container-runner.ts`. No new DB layer code.

## Data flow

### Connect-to-existing-agent branch

`handleChannelApprovalResponse`, modifications at the end of the block that currently creates the wiring (~line 478–520):

1. (existing) Validate approver privilege.
2. (existing) `createMessagingGroupAgent({ ..., engage_mode: 'mention', engage_pattern: null, ... })`.
3. (existing) `addMember(...)`.
4. (existing) `deletePendingChannelApproval(row.messaging_group_id)`.
5. (existing) `await routeInbound(originalEvent)` — replay; original message is accumulated under mention default.
6. **(new) `awaitingEngageMode.set(approverId, { mgaId, agentGroupId, messagingGroupId, dmChannelType, dmPlatformId })`** with 5-min TTL.
7. **(new)** Deliver Card 2 via the delivery adapter.

### Create-new-agent branch

`setMessageInterceptor` for `awaitingNameInput` (~line 528–620). Same insert points after the existing wiring creation and replay:

1. (existing) Capture name reply.
2. (existing) `createNewAgentGroup(text)`.
3. (existing) `createMessagingGroupAgent({ ..., engage_mode: 'mention', ... })`.
4. (existing) `addMember(...)`.
5. (existing) `deletePendingChannelApproval(...)`.
6. (existing) `await routeInbound(originalEvent)`.
7. **(new)** `awaitingEngageMode.set(...)` + Card 2 delivery.

### Card 2 response

User taps Card 2 in their DM → channel adapter `onAction` fires → `dispatchResponse(...)` → response-handler registry → `handleEngageModeResponse` (above) → wiring patched (if "always") + container woken + confirmation DM.

## Edge cases

| Case | Behavior |
|---|---|
| Host restart between Card 1 and Card 2 | Map empty on Card 2 tap → warn log + DM fallback with `ncl` instructions. Wiring stays mention (safe default). |
| Card 2 never tapped | TTL deletes entry after 5 min. Wiring stays mention. |
| Card 2 delivery fails | Log error; entry remains (will TTL); wiring is already mention. |
| `updateMessagingGroupAgent` throws | Catch, log, DM failure with `ncl` escape hatch. |
| `wakeContainer` returns false (transient spawn failure) | Log warn. Next inbound will engage and wake naturally. |
| Approver picks "Only when @-mentioned" (default) | No DB write, no wake — just delete Map entry and DM confirmation. |

## Testing

Added to `src/modules/permissions/channel-approval.test.ts`:

1. **Connect → always:** approver taps Card 1 "Connect to Kop" → wiring created (mention) → approver taps Card 2 "Every message" → wiring is now `engage_mode='pattern'`, `engage_pattern='.'`; `wakeContainer` called.
2. **Connect → mention:** same as #1 but Card 2 = "Only when @-mentioned" → wiring unchanged from mention default; no `updateMessagingGroupAgent` or `wakeContainer` call.
3. **Create-new → always:** approver taps "Create new agent", replies with name, wiring created → Card 2 "Every message" → same assertions as #1.
4. **Stale Card 2 (host restart):** Card 2 tap with empty `awaitingEngageMode` Map → warn logged, no DB write, no crash, fallback DM delivered.
5. **Both cards delivered:** assert two `adapter.deliver` calls — first with the Card 1 agent-picker payload, second with the Card 2 engage-mode payload.
6. **Regression:** existing test at line 231 (`expect(mga.engage_mode).toBe('mention')` after Card 1 alone) still passes.

## File changes

| File | Change |
|---|---|
| `src/modules/permissions/index.ts` | Add `awaitingEngageMode` Map, Card 2 delivery in both branches, `handleEngageModeResponse`, register the handler. |
| `src/modules/permissions/channel-approval.test.ts` | Update existing tests if needed; add the cases above. |
| `src/modules/permissions/channel-approval.ts` | Update stale header comment (lines ~22–24) that describes wiring defaults as "mention-sticky for groups / pattern='.' for DMs". The code hard-codes `mention` for both today; after this change, defaults remain `mention` unless the approver picks "Every message" on Card 2. |

No other files touched. No migration. No CLI surface change.

## Out of scope (future work)

- Extending `cli_scope='group'` to allow `wirings` ops on the agent's own wirings, so agents can self-tune engage mode in chat. Discussed in the conversation but a separate change with its own permissions surface.
- An auto-rollover where solo groups get bumped to "always" only after Ari uses them a few times without other humans posting.
