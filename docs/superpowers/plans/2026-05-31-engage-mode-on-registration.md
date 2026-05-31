# Engage-mode on registration — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a second approval card after channel registration that lets the approver pick `mention` (default) or `pattern='.'` (always-on) for the new wiring, with safe fallback if the host restarts before the card is answered.

**Architecture:** All changes scoped to `src/modules/permissions/index.ts` (the channel-approval response handler + create-new interceptor) and its test file. A new module-level `awaitingEngageMode` Map (same pattern as the existing `awaitingNameInput`) holds per-approver state with a 5-minute TTL. A new response handler claims any `questionId` prefixed `engage:` and either patches the wiring via `updateMessagingGroupAgent` (+ `wakeContainer` so accumulated replay fires) or no-ops with a confirmation DM.

**Tech Stack:** TypeScript (Node host), vitest, better-sqlite3, the existing chat-sdk `ask_question` delivery payload.

**Spec:** `docs/superpowers/specs/2026-05-31-engage-mode-on-registration-design.md`

---

## File Structure

| File | Role |
|---|---|
| `src/modules/permissions/index.ts` | Card-2 delivery helper, `awaitingEngageMode` map + TTL, response handler, wire-up at end of both branches. ~80 LOC added. |
| `src/modules/permissions/channel-approval.test.ts` | Six new test cases. ~250 LOC added. |
| `src/modules/permissions/channel-approval.ts` | One stale-comment fix in the header docstring (lines ~22–24). |

No new files. No DB migration. No router or adapter change.

---

## Task 1: Card 2 delivery in the connect-to-existing branch

**Files:**
- Modify: `src/modules/permissions/index.ts` (imports near top, new helper + constants near the existing `awaitingNameInput`, new code at end of connect branch around line 518)
- Test: `src/modules/permissions/channel-approval.test.ts` (new `describe` block at end of file)

### Step 1: Write the failing test

Append a new `describe` block to the test file. (The existing `describe('unknown-channel registration flow', ...)` closes around the end of the file — add a new top-level describe after its closing brace.)

```ts
describe('engage-mode follow-up card', () => {
  async function approveConnect(messagingGroupId: string, agentId = 'ag-1') {
    const { getResponseHandlers } = await import('../../response-registry.js');
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: messagingGroupId,
        value: `connect:${agentId}`,
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }
  }

  it('delivers an engage-mode card after connect-to-existing', async () => {
    const { routeInbound } = await import('../../router.js');
    await routeInbound(groupMention('chat-engage-1'));
    await new Promise((r) => setTimeout(r, 10));

    const { getDb } = await import('../../db/connection.js');
    const pending = getDb()
      .prepare('SELECT messaging_group_id FROM pending_channel_approvals')
      .get() as { messaging_group_id: string };

    deliverMock.mockClear();
    await approveConnect(pending.messaging_group_id);
    await new Promise((r) => setTimeout(r, 10));

    // Card 2 should have been delivered to owner's DM as a chat-sdk ask_question.
    const card2Call = deliverMock.mock.calls.find(([, , , kind, content]) => {
      if (kind !== 'chat-sdk') return false;
      try {
        const payload = JSON.parse(content as string);
        return payload.type === 'ask_question' && String(payload.questionId).startsWith('engage:');
      } catch {
        return false;
      }
    });
    expect(card2Call).toBeDefined();

    const [, platformId, , , content] = card2Call!;
    expect(platformId).toBe('dm-owner');
    const payload = JSON.parse(content as string);
    expect(payload.title).toBe('⚙️ Trigger mode');
    expect(payload.options).toHaveLength(2);
    expect(payload.options[0].value).toBe('engage:mention');
    expect(payload.options[1].value).toBe('engage:always');
  });
});
```

### Step 2: Run the test to verify it fails

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "engage-mode follow-up card"`

Expected: FAIL — `card2Call` is `undefined` because no engage-mode card is delivered today.

### Step 3: Add imports, constants, map, helper, and connect-branch wire-up

In `src/modules/permissions/index.ts`, add to the existing import block at the top:

```ts
import { updateMessagingGroupAgent } from '../../db/messaging-groups.js';
import { findSessionForAgent } from '../../db/sessions.js';
import { wakeContainer } from '../../container-runner.js';
```

(Confirm `getDeliveryAdapter`, `ensureUserDm`, `log`, `registerResponseHandler`, `ResponsePayload`, and `MessagingGroupAgent` type are already imported — they are, since the existing channel-approval flow uses them.)

Add near the other module-level state (just above or below the `awaitingNameInput` Map, around line 60–80):

```ts
// ── Engage-mode follow-up (Card 2) ──

interface PendingEngageMode {
  mgaId: string;
  agentGroupId: string;
  messagingGroupId: string;
  dmChannelType: string;
  dmPlatformId: string;
  ttlTimer: NodeJS.Timeout;
}

const awaitingEngageMode = new Map<string /* approverUserId */, PendingEngageMode>();
const ENGAGE_MODE_TTL_MS = 5 * 60 * 1000;
const ENGAGE_QUESTION_PREFIX = 'engage:';
const ENGAGE_MENTION_VALUE = 'engage:mention';
const ENGAGE_ALWAYS_VALUE = 'engage:always';

async function deliverEngageModeCard(
  approverUserId: string,
  entry: Omit<PendingEngageMode, 'ttlTimer'>,
): Promise<void> {
  const adapter = getDeliveryAdapter();
  if (!adapter) {
    log.error('engage-mode card: no delivery adapter', { mgaId: entry.mgaId });
    return;
  }

  // Replace any pre-existing pending entry for this approver.
  const prior = awaitingEngageMode.get(approverUserId);
  if (prior) clearTimeout(prior.ttlTimer);

  const ttlTimer = setTimeout(() => {
    awaitingEngageMode.delete(approverUserId);
    log.info('engage-mode card: pending entry TTL expired', {
      approverUserId,
      mgaId: entry.mgaId,
    });
  }, ENGAGE_MODE_TTL_MS);

  awaitingEngageMode.set(approverUserId, { ...entry, ttlTimer });

  try {
    await adapter.deliver(
      entry.dmChannelType,
      entry.dmPlatformId,
      null,
      'chat-sdk',
      JSON.stringify({
        type: 'ask_question',
        questionId: `${ENGAGE_QUESTION_PREFIX}${entry.mgaId}`,
        title: '⚙️ Trigger mode',
        question: 'When should I respond in this chat?',
        options: [
          {
            label: 'Only when @-mentioned',
            value: ENGAGE_MENTION_VALUE,
            selectedLabel: 'Set to mention-only',
          },
          {
            label: 'Every message',
            value: ENGAGE_ALWAYS_VALUE,
            selectedLabel: 'Set to always-on',
          },
        ],
      }),
    );
  } catch (err) {
    log.error('engage-mode card delivery failed', { mgaId: entry.mgaId, err });
  }
}
```

Now wire it into the connect branch. In `handleChannelApprovalResponse`, just before the final `return true` of the connect-existing path (after the `await routeInbound(event)` block, around line 518), insert:

```ts
const approverDm = await ensureUserDm(approverId);
if (approverDm) {
  await deliverEngageModeCard(approverId, {
    mgaId,
    agentGroupId: targetAgentGroupId,
    messagingGroupId: row.messaging_group_id,
    dmChannelType: approverDm.channel_type,
    dmPlatformId: approverDm.platform_id,
  });
} else {
  log.warn('engage-mode card skipped — no DM for approver', { approverId, mgaId });
}
```

### Step 4: Run the test to verify it passes

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "engage-mode follow-up card"`

Expected: PASS — the engage-mode card payload is delivered to `dm-owner`.

Also run the full file to confirm no regression:

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts`

Expected: All existing tests still pass (the `expect(mga.engage_mode).toBe('mention')` assertions are unaffected — wiring is still created with `mention`).

### Step 5: Commit

```bash
git add src/modules/permissions/index.ts src/modules/permissions/channel-approval.test.ts
git commit -m "feat(permissions): deliver engage-mode card after connect-to-existing

After the approver picks an agent on the channel-registration card, send
a second card asking whether the wiring should respond to every message
or only mentions. State is held in an in-memory Map with a 5-minute TTL.
This commit wires the connect-to-existing branch only; create-new and
the response handler come in follow-ups."
```

---

## Task 2: Card 2 delivery in the create-new branch

**Files:**
- Modify: `src/modules/permissions/index.ts` (end of the `setMessageInterceptor` for `awaitingNameInput`, around line 638)
- Test: `src/modules/permissions/channel-approval.test.ts` (add a test to the engage-mode describe block)

### Step 1: Write the failing test

Add inside the `describe('engage-mode follow-up card', ...)` block:

```ts
it('delivers an engage-mode card after create-new agent', async () => {
  const { routeInbound } = await import('../../router.js');
  const { getResponseHandlers } = await import('../../response-registry.js');

  await routeInbound(groupMention('chat-engage-2'));
  await new Promise((r) => setTimeout(r, 10));

  const { getDb } = await import('../../db/connection.js');
  const pending = getDb()
    .prepare('SELECT messaging_group_id FROM pending_channel_approvals')
    .get() as { messaging_group_id: string };

  // Click "Create new agent".
  for (const handler of getResponseHandlers()) {
    const claimed = await handler({
      questionId: pending.messaging_group_id,
      value: 'new_agent',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });
    if (claimed) break;
  }
  await new Promise((r) => setTimeout(r, 10));

  // Reply with the agent name via the message interceptor.
  deliverMock.mockClear();
  await routeInbound({
    channelType: 'telegram',
    platformId: 'dm-owner',
    threadId: null,
    message: {
      id: 'name-reply-1',
      kind: 'chat' as const,
      content: JSON.stringify({ senderId: 'owner', senderName: 'Owner', text: 'Bookkeeper' }),
      timestamp: now(),
      isMention: true,
    },
  });
  await new Promise((r) => setTimeout(r, 10));

  // Card 2 should have been delivered after the agent was created and wired.
  const card2Call = deliverMock.mock.calls.find(([, , , kind, content]) => {
    if (kind !== 'chat-sdk') return false;
    try {
      const payload = JSON.parse(content as string);
      return payload.type === 'ask_question' && String(payload.questionId).startsWith('engage:');
    } catch {
      return false;
    }
  });
  expect(card2Call).toBeDefined();
});
```

### Step 2: Run the test to verify it fails

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "delivers an engage-mode card after create-new agent"`

Expected: FAIL — no `engage:` card is delivered in the create-new branch.

### Step 3: Add the wire-up in the create-new interceptor

In `src/modules/permissions/index.ts`, locate the create-new branch's tail (around line 638, just after the `adapter.deliver(... '✅ Agent "..." created and connected.' ...).catch(() => {})` block). Insert before `return true;`:

```ts
const dmForCard = await ensureUserDm(row.approver_user_id);
if (dmForCard) {
  await deliverEngageModeCard(userId, {
    mgaId,
    agentGroupId: ag.id,
    messagingGroupId: row.messaging_group_id,
    dmChannelType: dmForCard.channel_type,
    dmPlatformId: dmForCard.platform_id,
  });
} else {
  log.warn('engage-mode card skipped — no DM for approver', { approverId: userId, mgaId });
}
```

(`userId`, `mgaId`, `ag`, and `row` are already in scope inside the interceptor; `ensureUserDm` is already imported.)

### Step 4: Run the test to verify it passes

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "delivers an engage-mode card after create-new agent"`

Expected: PASS.

Then the full file:

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts`

Expected: All tests pass.

### Step 5: Commit

```bash
git add src/modules/permissions/index.ts src/modules/permissions/channel-approval.test.ts
git commit -m "feat(permissions): deliver engage-mode card after create-new agent

Mirrors the connect-to-existing wire-up: once the new agent is created
and the original event is replayed, fire the engage-mode card to the
approver's DM."
```

---

## Task 3: Response handler — "Every message" branch patches the wiring and wakes

**Files:**
- Modify: `src/modules/permissions/index.ts` (add `handleEngageModeResponse` and register it)
- Test: `src/modules/permissions/channel-approval.test.ts` (add to the engage-mode describe)

### Step 1: Write the failing test

Add inside the engage-mode describe block:

```ts
it('engage:always response patches wiring to pattern=. and wakes container', async () => {
  const { routeInbound } = await import('../../router.js');
  const { getResponseHandlers } = await import('../../response-registry.js');
  const { wakeContainer } = await import('../../container-runner.js');
  const { getDb } = await import('../../db/connection.js');

  // Auto-create + connect → wiring + Card 2 emitted.
  await routeInbound(groupMention('chat-engage-3'));
  await new Promise((r) => setTimeout(r, 10));
  const pending1 = getDb()
    .prepare('SELECT messaging_group_id FROM pending_channel_approvals')
    .get() as { messaging_group_id: string };
  await approveConnect(pending1.messaging_group_id);
  await new Promise((r) => setTimeout(r, 10));

  const mga = getDb()
    .prepare('SELECT id, engage_mode FROM messaging_group_agents WHERE messaging_group_id = ?')
    .get(pending1.messaging_group_id) as { id: string; engage_mode: string };
  expect(mga.engage_mode).toBe('mention');

  (wakeContainer as unknown as ReturnType<typeof vi.fn>).mockClear();

  // Approver taps "Every message" on Card 2.
  for (const handler of getResponseHandlers()) {
    const claimed = await handler({
      questionId: `engage:${mga.id}`,
      value: 'engage:always',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });
    if (claimed) break;
  }

  const patched = getDb()
    .prepare('SELECT engage_mode, engage_pattern FROM messaging_group_agents WHERE id = ?')
    .get(mga.id) as { engage_mode: string; engage_pattern: string };
  expect(patched.engage_mode).toBe('pattern');
  expect(patched.engage_pattern).toBe('.');
  expect(wakeContainer).toHaveBeenCalled();
});
```

### Step 2: Run the test to verify it fails

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "engage:always response"`

Expected: FAIL — `patched.engage_mode` is still `'mention'` because no handler claims `engage:` questions yet.

### Step 3: Add the response handler

In `src/modules/permissions/index.ts`, below the `deliverEngageModeCard` function, add:

```ts
async function handleEngageModeResponse(payload: ResponsePayload): Promise<boolean> {
  if (!payload.questionId.startsWith(ENGAGE_QUESTION_PREFIX)) return false;

  const clickerId = payload.userId
    ? payload.userId.includes(':')
      ? payload.userId
      : `${payload.channelType}:${payload.userId}`
    : null;
  if (!clickerId) return true; // claim silently — no identifiable clicker

  const pending = awaitingEngageMode.get(clickerId);
  if (!pending) {
    log.warn('engage-mode card: no pending entry (host restart or TTL)', {
      clickerId,
      questionId: payload.questionId,
    });
    const adapter = getDeliveryAdapter();
    if (adapter) {
      const mgaId = payload.questionId.slice(ENGAGE_QUESTION_PREFIX.length);
      adapter
        .deliver(
          payload.channelType,
          payload.platformId,
          null,
          'chat-sdk',
          JSON.stringify({
            text: `Couldn't apply that choice — host probably restarted. Run \`ncl wirings update --id ${mgaId} --engage-mode pattern --engage-pattern .\` to flip to always-on, or leave it on mention-only.`,
          }),
        )
        .catch(() => {});
    }
    return true;
  }

  clearTimeout(pending.ttlTimer);
  awaitingEngageMode.delete(clickerId);

  const adapter = getDeliveryAdapter();

  if (payload.value === ENGAGE_ALWAYS_VALUE) {
    try {
      updateMessagingGroupAgent(pending.mgaId, {
        engage_mode: 'pattern',
        engage_pattern: '.',
      });
      log.info('engage-mode card: set to always-on', {
        mgaId: pending.mgaId,
        approverId: clickerId,
      });
    } catch (err) {
      log.error('engage-mode update failed', { mgaId: pending.mgaId, err });
      if (adapter) {
        adapter
          .deliver(
            pending.dmChannelType,
            pending.dmPlatformId,
            null,
            'chat-sdk',
            JSON.stringify({
              text: `Couldn't update the wiring — please run \`ncl wirings update --id ${pending.mgaId} --engage-mode pattern --engage-pattern .\` manually.`,
            }),
          )
          .catch(() => {});
      }
      return true;
    }

    const session = findSessionForAgent(pending.agentGroupId, pending.messagingGroupId, null);
    if (session) {
      try {
        await wakeContainer(session);
      } catch (err) {
        log.warn('engage-mode wake-after-patch failed; next inbound will engage', {
          sessionId: session.id,
          err,
        });
      }
    }

    if (adapter) {
      adapter
        .deliver(
          pending.dmChannelType,
          pending.dmPlatformId,
          null,
          'chat-sdk',
          JSON.stringify({ text: `✅ Set to always-on — I'll respond to every message in this chat.` }),
        )
        .catch(() => {});
    }
    return true;
  }

  // ENGAGE_MENTION_VALUE (default / explicit pick) — no DB write, just confirm.
  log.info('engage-mode card: kept mention-only', {
    mgaId: pending.mgaId,
    approverId: clickerId,
  });
  if (adapter) {
    adapter
      .deliver(
        pending.dmChannelType,
        pending.dmPlatformId,
        null,
        'chat-sdk',
        JSON.stringify({ text: `✅ Set to mention-only — @-mention me to wake me up.` }),
      )
      .catch(() => {});
  }
  return true;
}

registerResponseHandler(handleEngageModeResponse);
```

### Step 4: Run the test to verify it passes

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "engage:always response"`

Expected: PASS — wiring is patched to `pattern='.'` and `wakeContainer` was called.

Run the full file:

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts`

Expected: All tests pass.

### Step 5: Commit

```bash
git add src/modules/permissions/index.ts src/modules/permissions/channel-approval.test.ts
git commit -m "feat(permissions): handle engage-mode card response

Add handleEngageModeResponse: claims any questionId prefixed 'engage:',
patches the wiring to pattern='.' when the approver picks 'Every message',
wakes the container so the accumulated replay fires, and sends a
confirmation DM. Mention-only branch is a no-op + confirm. No-pending
fallback DM in place for host-restart-mid-flow."
```

---

## Task 4: Response handler — "Only when @-mentioned" branch is a no-op + confirmation

**Files:**
- Test only: `src/modules/permissions/channel-approval.test.ts`

(The handler code from Task 3 already covers this branch — Task 4 is just locking in the regression test.)

### Step 1: Write the failing test (will pass immediately if Task 3 was done right)

Add inside the engage-mode describe block:

```ts
it('engage:mention response leaves wiring unchanged and confirms', async () => {
  const { routeInbound } = await import('../../router.js');
  const { getResponseHandlers } = await import('../../response-registry.js');
  const { getDb } = await import('../../db/connection.js');

  await routeInbound(groupMention('chat-engage-4'));
  await new Promise((r) => setTimeout(r, 10));
  const pending1 = getDb()
    .prepare('SELECT messaging_group_id FROM pending_channel_approvals')
    .get() as { messaging_group_id: string };
  await approveConnect(pending1.messaging_group_id);
  await new Promise((r) => setTimeout(r, 10));

  const mga = getDb()
    .prepare('SELECT id, engage_mode FROM messaging_group_agents WHERE messaging_group_id = ?')
    .get(pending1.messaging_group_id) as { id: string; engage_mode: string };

  deliverMock.mockClear();

  for (const handler of getResponseHandlers()) {
    const claimed = await handler({
      questionId: `engage:${mga.id}`,
      value: 'engage:mention',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });
    if (claimed) break;
  }

  const unchanged = getDb()
    .prepare('SELECT engage_mode, engage_pattern FROM messaging_group_agents WHERE id = ?')
    .get(mga.id) as { engage_mode: string; engage_pattern: string | null };
  expect(unchanged.engage_mode).toBe('mention');
  expect(unchanged.engage_pattern).toBeNull();

  // A confirmation DM should have been sent (plain chat-sdk text).
  const confirm = deliverMock.mock.calls.find(([, , , kind, content]) => {
    if (kind !== 'chat-sdk') return false;
    try {
      const payload = JSON.parse(content as string);
      return typeof payload.text === 'string' && payload.text.includes('mention-only');
    } catch {
      return false;
    }
  });
  expect(confirm).toBeDefined();
});
```

### Step 2: Run the test to verify it passes (or fails meaningfully)

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "engage:mention response"`

Expected: PASS straight through (handler from Task 3 already implements this branch). If it fails, fix the handler — the confirmation text must literally include the word `mention-only` for the assertion to match.

### Step 3: No new implementation needed

The handler from Task 3 already covers the mention branch. If the test passed in Step 2, skip to Step 4.

### Step 4: Run the full file

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts`

Expected: All tests pass.

### Step 5: Commit

```bash
git add src/modules/permissions/channel-approval.test.ts
git commit -m "test(permissions): lock in engage-mode mention-branch behavior

Regression test verifying that a 'mention' answer to the engage-mode
card leaves the wiring untouched and sends the confirmation DM."
```

---

## Task 5: Fallback when no pending entry (host restart or TTL)

**Files:**
- Test only: `src/modules/permissions/channel-approval.test.ts`

(Handler code already covers this; this task locks in the regression.)

### Step 1: Write the failing test (will pass if Task 3 was correct)

Add inside the engage-mode describe block:

```ts
it('engage-mode response with no pending entry sends fallback DM', async () => {
  const { getResponseHandlers } = await import('../../response-registry.js');

  deliverMock.mockClear();

  // Simulate a Card-2 click for an mgaId we never registered (host-restart
  // analogue: the awaitingEngageMode Map is empty for this approver).
  for (const handler of getResponseHandlers()) {
    const claimed = await handler({
      questionId: 'engage:mga-stale-xyz',
      value: 'engage:always',
      userId: 'owner',
      channelType: 'telegram',
      platformId: 'dm-owner',
      threadId: null,
    });
    if (claimed) break;
  }

  // No DB row, no crash; one DM with the ncl escape-hatch message.
  const fallback = deliverMock.mock.calls.find(([, , , kind, content]) => {
    if (kind !== 'chat-sdk') return false;
    try {
      const payload = JSON.parse(content as string);
      return typeof payload.text === 'string' && payload.text.includes('ncl wirings update');
    } catch {
      return false;
    }
  });
  expect(fallback).toBeDefined();
});
```

### Step 2: Run the test

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "no pending entry"`

Expected: PASS (handler already implements the fallback DM with the `ncl wirings update` instruction).

### Step 3: No new implementation needed

### Step 4: Run the full file

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts`

Expected: All tests pass.

### Step 5: Commit

```bash
git add src/modules/permissions/channel-approval.test.ts
git commit -m "test(permissions): lock in engage-mode no-pending fallback behavior

Regression test verifying that a Card-2 tap with no pending Map entry
(host restart / TTL'd) logs warn and sends the ncl escape-hatch DM."
```

---

## Task 6: TTL behavior

**Files:**
- Test only: `src/modules/permissions/channel-approval.test.ts`

(TTL code already in `deliverEngageModeCard` from Task 1; this task verifies it with fake timers.)

### Step 1: Write the failing test

Add inside the engage-mode describe block:

```ts
it('pending engage-mode entry is cleared after the TTL expires', async () => {
  vi.useFakeTimers();
  try {
    const { routeInbound } = await import('../../router.js');
    const { getResponseHandlers } = await import('../../response-registry.js');
    const { getDb } = await import('../../db/connection.js');

    await routeInbound(groupMention('chat-engage-ttl'));
    await vi.advanceTimersByTimeAsync(10);
    const pending1 = getDb()
      .prepare('SELECT messaging_group_id FROM pending_channel_approvals')
      .get() as { messaging_group_id: string };
    await approveConnect(pending1.messaging_group_id);
    await vi.advanceTimersByTimeAsync(10);

    const mga = getDb()
      .prepare('SELECT id FROM messaging_group_agents WHERE messaging_group_id = ?')
      .get(pending1.messaging_group_id) as { id: string };

    // Fast-forward past the 5-min TTL.
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 100);

    deliverMock.mockClear();

    // Now tap Card 2 — should hit the fallback path because TTL purged the entry.
    for (const handler of getResponseHandlers()) {
      const claimed = await handler({
        questionId: `engage:${mga.id}`,
        value: 'engage:always',
        userId: 'owner',
        channelType: 'telegram',
        platformId: 'dm-owner',
        threadId: null,
      });
      if (claimed) break;
    }

    // Wiring stays mention because the patch path was never entered.
    const after = getDb()
      .prepare('SELECT engage_mode FROM messaging_group_agents WHERE id = ?')
      .get(mga.id) as { engage_mode: string };
    expect(after.engage_mode).toBe('mention');

    // Fallback DM was sent.
    const fallback = deliverMock.mock.calls.find(([, , , kind, content]) => {
      if (kind !== 'chat-sdk') return false;
      try {
        const payload = JSON.parse(content as string);
        return typeof payload.text === 'string' && payload.text.includes('ncl wirings update');
      } catch {
        return false;
      }
    });
    expect(fallback).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});
```

### Step 2: Run the test

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts -t "after the TTL expires"`

Expected: PASS (Task 1 already set up the `setTimeout` cleanup).

### Step 3: No new implementation needed

### Step 4: Run the full file

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts`

Expected: All tests pass.

### Step 5: Commit

```bash
git add src/modules/permissions/channel-approval.test.ts
git commit -m "test(permissions): verify engage-mode pending entry TTL"
```

---

## Task 7: Fix the stale header comment in channel-approval.ts

**Files:**
- Modify: `src/modules/permissions/channel-approval.ts:22-24`

### Step 1: Read the current header

Open `src/modules/permissions/channel-approval.ts` and confirm lines ~22–24 contain:

```ts
 *   - Create `messaging_group_agents` with defaults
 *     (mention-sticky for groups / pattern='.' for DMs,
 *      sender_scope='known', ignored_message_policy='accumulate')
```

### Step 2: Replace with the accurate description

Edit those lines to:

```ts
 *   - Create `messaging_group_agents` with defaults
 *     (engage_mode='mention' for both groups and DMs; the approver gets
 *      a follow-up "Trigger mode" card to flip to pattern='.' if they
 *      want always-on. sender_scope='known', ignored_message_policy='accumulate'.)
```

### Step 3: Verify nothing else changed

Run: `git diff src/modules/permissions/channel-approval.ts`

Expected: Only the 3-line comment is changed; no code modifications.

### Step 4: Run the full test suite to confirm no regressions

Run: `pnpm exec vitest run src/modules/permissions/channel-approval.test.ts`

Expected: All tests still pass.

### Step 5: Commit

```bash
git add src/modules/permissions/channel-approval.ts
git commit -m "docs: correct stale wiring-default comment in channel-approval.ts

The header described defaults as mention-sticky/pattern='.', but the
code has hard-coded 'mention' for both groups and DMs since the
channel-approval flow shipped. With the new engage-mode card the
approver can override to pattern='.' on demand; the comment now
reflects that."
```

---

## Task 8: Full project verification

**Files:** none (verification only).

### Step 1: Run the entire host test suite

Run: `pnpm test`

Expected: All vitest specs pass, including the six new engage-mode cases.

### Step 2: Run host typecheck

Run: `pnpm run build`

Expected: TypeScript compilation succeeds with no errors. (`build` runs `tsc` for the host.)

### Step 3: Run prettier check

Run: `pnpm exec prettier --check "src/**/*.ts"`

Expected: All files clean. If prettier complains, run `pnpm run format:fix` and inspect the diff before committing.

### Step 4: Inspect commit log

Run: `git log --oneline ca76e07..HEAD`

Expected: Seven new commits (Tasks 1–7), each scoped to one logical change.

### Step 5: No commit — verification task only

Plan complete.

---

## Self-Review

**Spec coverage:**
- §1 Architecture & state (Map + helper + handler + register) → Task 1 (helper + Map), Task 3 (handler register).
- §2 Card 2 spec (questionId prefix, title, options) → Task 1 (delivery payload).
- §3 Data flow (connect branch, create-new branch, response handling) → Task 1, Task 2, Task 3.
- §4 Edge cases (host restart, TTL, delivery fail, update fail, wake fail, mention-default branch) → Task 3 (handler covers all), Task 5 (fallback test), Task 6 (TTL test).
- Testing (6 cases) → Tasks 1–6.
- Stale comment fix → Task 7.

**Placeholder scan:** No "TBD", no "implement appropriate error handling", no "similar to Task N". Every code block is complete.

**Type consistency:** `PendingEngageMode` defined once in Task 1; all references use the same field names (`mgaId`, `agentGroupId`, `messagingGroupId`, `dmChannelType`, `dmPlatformId`). `ENGAGE_QUESTION_PREFIX`, `ENGAGE_MENTION_VALUE`, `ENGAGE_ALWAYS_VALUE` constants defined in Task 1 and referenced consistently in Task 3.
