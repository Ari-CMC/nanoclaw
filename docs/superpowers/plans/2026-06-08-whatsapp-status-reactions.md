# WhatsApp Status Reactions Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add automatic forward-only status emojis (👀 arrived → 🔄 working → ✅ done / ❌ failed) on the user's WhatsApp message as the bot processes it, driven entirely host-side from signals the host already observes.

**Architecture:** A new host-side `StatusTracker` singleton (ported from v1 `src/status-tracker.ts`) holds an in-memory, disk-persisted, forward-only state machine per in-flight message. Three existing host seams drive it: the router fires `arrived` on a triggering message; the 1s delivery poll reads `processing_ack` and fires `working`/`done`/`failed`; the host-sweep fires `failed` when it reaps a crashed container. Reactions are sent by reusing the **existing** `operation:'reaction'` delivery path (no new adapter method). The on-demand `add_reaction` tool already exists and is out of scope.

**Tech Stack:** Node + TypeScript (host, `src/`), vitest, `better-sqlite3`. No container/Bun changes.

---

## Background facts the implementer MUST know

1. **The message id is namespaced.** `src/router.ts` writes `messages_in.id = messageIdForAgent(event.message.id, agentGroupId)` = `` `${rawPlatformId}:${agentGroupId}` ``. `processing_ack.message_id` therefore carries that **namespaced** id, NOT the raw WhatsApp `key.id`. The tracker keys its map by the namespaced id (router and poll both use it), but the **reaction target** must be the **raw** platform message id (`event.message.id`). The tracker stores both: namespaced id as the map key, raw id inside the react target captured at `arrived`.

2. **The reaction send path already exists.** `src/channels/whatsapp.ts:914-927` handles an outbound message whose `content.operation === 'reaction'` by calling `sock.sendMessage(jid, { react: { text: emoji, key: { remoteJid: platformId, id: content.messageId, fromMe: false } } })`. `src/channels/chat-sdk-bridge.ts:381` does the equivalent. The host reaches this via the delivery-adapter bridge built in `src/index.ts:144-172` (`deliveryAdapter.deliver(channelType, platformId, threadId, content, files)`).

3. **`processing_ack` statuses.** The container writes `processing` (claim), `completed` (turn done), `failed` (turn errored) into `outbound.db` (`container/agent-runner/src/db/messages-in.ts:99-129`). Schema in `src/db/schema.ts:240`.

4. **The poll cadence.** `src/delivery.ts` `pollActive()` runs every `ACTIVE_POLL_MS = 1000` over `getRunningSessions()`; `pollSweep()` runs every 60s over `getActiveSessions()`. **Both** call `deliverSessionMessages → drainSession`. Driving reactions inside `drainSession` (before its no-messages early-return) gives ≤1s latency on running sessions plus a 60s sweep backstop.

5. **Scope = everywhere the bot is active.** No group gating. The tracker only ever sees messages the host actually routes, so no `isRegisteredGroup` filter is needed.

6. **Only `arrived` fires for triggering messages.** The router calls `markArrived` only inside the `if (wake)` branch. Accumulated (`trigger=0`) messages get no entry; their later `processing_ack` rows hit `markWorking`/`markDone` which no-op (no tracked entry) — correct, they stay un-emojied.

---

## File structure

**New**
- `src/status-reactions.ts` — the `StatusTracker` class + module singleton accessor (`getStatusTracker` / `setStatusTracker`).
- `src/status-reactions.test.ts` — unit tests for the state machine.

**Modified**
- `src/index.ts` — construct the tracker, inject `sendReaction`, `recover()` on startup, `flush()` on shutdown, register the singleton.
- `src/router.ts` — fire `markArrived` in the `wake` branch.
- `src/delivery.ts` — `driveStatusReactions(outDb)` reading `processing_ack`, called at the top of `drainSession`.
- `src/host-sweep.ts` — fire `markFailed` for reaped stuck-`processing` rows in the crashed-container path.
- `src/channels/whatsapp.ts` — let the reaction branch honour optional `participant`/`fromMe` from content (group correctness).

---

## Task 1: Port the StatusTracker module (state machine + persistence)

**Files:**
- Create: `src/status-reactions.ts`
- Test: `src/status-reactions.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
// src/status-reactions.test.ts
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { StatusTracker, type ReactTarget } from './status-reactions.js';

function target(over: Partial<ReactTarget> = {}): ReactTarget {
  return {
    channelType: 'whatsapp',
    platformId: '123@s.whatsapp.net',
    rawMessageId: 'WAMSG1',
    fromMe: false,
    ...over,
  };
}

describe('StatusTracker', () => {
  let dir: string;
  let sent: Array<{ target: ReactTarget; emoji: string }>;
  let tracker: StatusTracker;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'statusreact-'));
    sent = [];
    tracker = new StatusTracker({
      persistDir: dir,
      sendReaction: async (t, emoji) => {
        sent.push({ target: t, emoji });
      },
      // zero delays so tests run fast and deterministically
      minTransitionDelayMs: 0,
      reactionBaseDelayMs: 0,
    });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('sends 👀 on arrived', async () => {
    tracker.markArrived('m1:ag', target());
    await tracker.flush();
    expect(sent.map((s) => s.emoji)).toEqual(['👀']);
    expect(sent[0].target.rawMessageId).toBe('WAMSG1');
  });

  it('advances 👀 → 🔄 → ✅ in order', async () => {
    tracker.markArrived('m1:ag', target());
    tracker.markWorking('m1:ag');
    tracker.markDone('m1:ag');
    await tracker.flush();
    expect(sent.map((s) => s.emoji)).toEqual(['👀', '🔄', '✅']);
  });

  it('is forward-only: a late markWorking after done does nothing', async () => {
    tracker.markArrived('m1:ag', target());
    tracker.markDone('m1:ag');
    expect(tracker.markWorking('m1:ag')).toBe(false);
    await tracker.flush();
    expect(sent.map((s) => s.emoji)).toEqual(['👀', '✅']);
  });

  it('first terminal wins: done then failed keeps ✅', async () => {
    tracker.markArrived('m1:ag', target());
    expect(tracker.markDone('m1:ag')).toBe(true);
    expect(tracker.markFailed('m1:ag')).toBe(false);
    await tracker.flush();
    expect(sent.map((s) => s.emoji)).toEqual(['👀', '✅']);
  });

  it('markWorking on an unknown id is a no-op', () => {
    expect(tracker.markWorking('ghost:ag')).toBe(false);
  });

  it('enforces the per-platformId cap', async () => {
    for (let i = 0; i < 20; i++) {
      expect(tracker.markArrived(`m${i}:ag`, target({ rawMessageId: `W${i}` }))).toBe(true);
    }
    // 21st on the same chat is rejected
    expect(tracker.markArrived('m20:ag', target({ rawMessageId: 'W20' }))).toBe(false);
    // a different chat is unaffected
    expect(
      tracker.markArrived('o0:ag', target({ platformId: 'other@s.whatsapp.net', rawMessageId: 'O0' })),
    ).toBe(true);
    await tracker.flush();
  });

  it('persists and recovers in-flight entries as failed', async () => {
    tracker.markArrived('m1:ag', target());
    tracker.markWorking('m1:ag');
    await tracker.flush();

    // New tracker over the same dir simulates a restart.
    const sent2: Array<{ target: ReactTarget; emoji: string }> = [];
    const t2 = new StatusTracker({
      persistDir: dir,
      sendReaction: async (t, emoji) => {
        sent2.push({ target: t, emoji });
      },
      minTransitionDelayMs: 0,
      reactionBaseDelayMs: 0,
    });
    await t2.recover();
    expect(sent2.map((s) => s.emoji)).toEqual(['❌']);
    expect(sent2[0].target.rawMessageId).toBe('WAMSG1');
  });
});
```

- [ ] **Step 2: Run the tests, verify they fail**

Run: `pnpm exec vitest run src/status-reactions.test.ts`
Expected: FAIL — `Cannot find module './status-reactions.js'`.

- [ ] **Step 3: Implement `src/status-reactions.ts`**

```ts
/**
 * Host-side automatic status reactions (v2 port of v1 src/status-tracker.ts).
 *
 * Forward-only emoji state machine stamped on the user's inbound message as the
 * bot processes it: 👀 arrived → 🔄 working → ✅ done / ❌ failed. Driven entirely
 * host-side — the router fires `arrived`, the delivery poll reads `processing_ack`
 * for working/done/failed, the host-sweep fires `failed` on a reaped crash.
 *
 * Keyed by the NAMESPACED messages_in id (`<rawId>:<agentGroupId>`), which the
 * router and the processing_ack rows share. The reaction TARGET stores the raw
 * platform message id captured at `arrived`, since that is what the platform
 * reaction API needs.
 */
import fs from 'fs';
import path from 'path';

import { log } from './log.js';

const ARRIVED_EMOJI = '\u{1F440}'; // 👀
const WORKING_EMOJI = '\u{1F504}'; // 🔄
const DONE_EMOJI = '\u{2705}'; // ✅
const FAILED_EMOJI = '\u{274C}'; // ❌

// Ranks: a transition sends only if strictly greater than the current rank.
const RANK_ARRIVED = 0;
const RANK_WORKING = 1;
const RANK_TERMINAL = 2;

const CLEANUP_DELAY_MS = 5000;
const REACTION_MAX_RETRIES = 3;
const MAX_TRACKED_PER_PLATFORM = 20;

/** Everything needed to send a reaction to the originating message. */
export interface ReactTarget {
  channelType: string;
  platformId: string; // chat jid (remoteJid)
  rawMessageId: string; // raw platform message id (e.g. Baileys key.id)
  fromMe: boolean;
  participant?: string; // group sender jid, when known
}

export interface StatusTrackerDeps {
  sendReaction: (target: ReactTarget, emoji: string) => Promise<void>;
  /** Override the persistence directory (defaults to DATA_DIR). */
  persistDir?: string;
  /** Test seams — default to production values. */
  minTransitionDelayMs?: number;
  reactionBaseDelayMs?: number;
}

interface PersistedEntry {
  trackingId: string;
  target: ReactTarget;
  rank: number;
  terminal: 'done' | 'failed' | null;
  trackedAt: number;
}

interface Tracked extends PersistedEntry {
  sendChain: Promise<void>;
}

export class StatusTracker {
  private tracked = new Map<string, Tracked>();
  private deps: StatusTrackerDeps;
  private persistPath: string;
  private minTransitionDelayMs: number;
  private reactionBaseDelayMs: number;
  private shuttingDown = false;

  constructor(deps: StatusTrackerDeps) {
    this.deps = deps;
    const dir = deps.persistDir ?? defaultDataDir();
    this.persistPath = path.join(dir, 'status-reactions.json');
    this.minTransitionDelayMs = deps.minTransitionDelayMs ?? 800;
    this.reactionBaseDelayMs = deps.reactionBaseDelayMs ?? 2000;
  }

  markArrived(trackingId: string, target: ReactTarget): boolean {
    if (this.tracked.has(trackingId)) return false;

    let nonTerminal = 0;
    for (const e of this.tracked.values()) {
      if (e.target.platformId === target.platformId && e.terminal === null) nonTerminal++;
    }
    if (nonTerminal >= MAX_TRACKED_PER_PLATFORM) {
      log.warn('Status reaction per-chat cap reached, skipping', {
        platformId: target.platformId,
        trackingId,
      });
      return false;
    }

    const entry: Tracked = {
      trackingId,
      target,
      rank: RANK_ARRIVED,
      terminal: null,
      trackedAt: Date.now(),
      sendChain: Promise.resolve(),
    };
    this.tracked.set(trackingId, entry);
    this.enqueue(entry, ARRIVED_EMOJI);
    this.persist();
    return true;
  }

  markWorking(trackingId: string): boolean {
    return this.advance(trackingId, RANK_WORKING, WORKING_EMOJI);
  }

  markDone(trackingId: string): boolean {
    return this.terminate(trackingId, 'done', DONE_EMOJI);
  }

  markFailed(trackingId: string): boolean {
    return this.terminate(trackingId, 'failed', FAILED_EMOJI);
  }

  private advance(trackingId: string, newRank: number, emoji: string): boolean {
    const e = this.tracked.get(trackingId);
    if (!e || e.terminal !== null || newRank <= e.rank) return false;
    e.rank = newRank;
    this.enqueue(e, emoji);
    this.persist();
    return true;
  }

  private terminate(trackingId: string, terminal: 'done' | 'failed', emoji: string): boolean {
    const e = this.tracked.get(trackingId);
    if (!e || e.terminal !== null) return false;
    e.rank = RANK_TERMINAL;
    e.terminal = terminal;
    this.enqueue(e, emoji);
    this.persist();
    this.scheduleCleanup(trackingId);
    return true;
  }

  private enqueue(entry: Tracked, emoji: string): void {
    entry.sendChain = entry.sendChain.then(async () => {
      for (let attempt = 1; attempt <= REACTION_MAX_RETRIES; attempt++) {
        try {
          await this.deps.sendReaction(entry.target, emoji);
          if (this.minTransitionDelayMs > 0) {
            await new Promise((r) => setTimeout(r, this.minTransitionDelayMs));
          }
          return;
        } catch (err) {
          if (attempt === REACTION_MAX_RETRIES || this.shuttingDown) {
            log.warn('Status reaction send failed, giving up', {
              trackingId: entry.trackingId,
              emoji,
              attempt,
              err,
            });
            return;
          }
          const delay = this.reactionBaseDelayMs * Math.pow(2, attempt - 1);
          if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        }
      }
    });
  }

  private scheduleCleanup(trackingId: string): void {
    setTimeout(() => {
      this.tracked.delete(trackingId);
      this.persist();
    }, CLEANUP_DELAY_MS);
  }

  /** Wait for all queued reaction sends to settle. */
  async flush(): Promise<void> {
    await Promise.allSettled(Array.from(this.tracked.values()).map((e) => e.sendChain));
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.flush();
  }

  /** Startup: any persisted non-terminal entry was interrupted → stamp ❌. */
  async recover(): Promise<void> {
    let entries: PersistedEntry[] = [];
    try {
      if (fs.existsSync(this.persistPath)) {
        const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf-8'));
        if (Array.isArray(parsed)) entries = parsed;
      }
    } catch (err) {
      log.warn('Failed to read status-reactions persistence', { err });
      return;
    }
    this.clearPersistence();

    for (const e of entries) {
      if (e.terminal !== null) continue;
      const entry: Tracked = { ...e, sendChain: Promise.resolve() };
      this.tracked.set(e.trackingId, entry);
      this.terminate(e.trackingId, 'failed', FAILED_EMOJI);
    }
    await this.flush();
    log.info('Status reactions recovery complete', {
      recovered: entries.filter((e) => e.terminal === null).length,
    });
  }

  private persist(): void {
    try {
      const out: PersistedEntry[] = Array.from(this.tracked.values()).map((e) => ({
        trackingId: e.trackingId,
        target: e.target,
        rank: e.rank,
        terminal: e.terminal,
        trackedAt: e.trackedAt,
      }));
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      fs.writeFileSync(this.persistPath, JSON.stringify(out));
    } catch (err) {
      log.warn('Failed to persist status-reactions', { err });
    }
  }

  private clearPersistence(): void {
    try {
      fs.writeFileSync(this.persistPath, '[]');
    } catch {
      // ignore
    }
  }
}

function defaultDataDir(): string {
  // Lazy import keeps the test path (which always passes persistDir) free of config side effects.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return (require('./config.js') as { DATA_DIR: string }).DATA_DIR;
}

// ----- module singleton -----
let singleton: StatusTracker | null = null;
export function setStatusTracker(t: StatusTracker | null): void {
  singleton = t;
}
export function getStatusTracker(): StatusTracker | null {
  return singleton;
}
```

> Note on `defaultDataDir()`: `src/config.js` reads env at import time. Tests always pass `persistDir`, so they never hit it. If `require` is unavailable under the project's ESM/`tsx` runtime, replace the body with a top-level `import { DATA_DIR } from './config.js';` and use `deps.persistDir ?? DATA_DIR` directly — verify which compiles by running Step 4.

- [ ] **Step 4: Run the tests, verify they pass**

Run: `pnpm exec vitest run src/status-reactions.test.ts`
Expected: PASS (7 tests). If `defaultDataDir`'s `require` fails to compile, apply the top-level-import fallback from the note and re-run.

- [ ] **Step 5: Typecheck**

Run: `pnpm exec tsc --noEmit`
Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add src/status-reactions.ts src/status-reactions.test.ts
git commit -m "feat(reactions): host-side StatusTracker state machine + tests"
```

---

## Task 2: Wire the tracker into startup and shutdown

**Files:**
- Modify: `src/index.ts` (around `:144-180` for startup, `:190-211` for shutdown)

- [ ] **Step 1: Add imports near the existing delivery import (`src/index.ts:16`)**

```ts
import { StatusTracker, setStatusTracker } from './status-reactions.js';
import { getDeliveryAdapter } from './delivery.js';
```

(If `getDeliveryAdapter` is already imported from `./delivery.js`, just add `StatusTracker, setStatusTracker` from `./status-reactions.js`.)

- [ ] **Step 2: Construct + recover the tracker immediately after `setDeliveryAdapter(deliveryAdapter);` (`src/index.ts:172`)**

```ts
  setDeliveryAdapter(deliveryAdapter);

  // Automatic status reactions (👀→🔄→✅/❌). Sends via the existing
  // operation:'reaction' delivery path on whatever adapter owns the chat.
  const statusTracker = new StatusTracker({
    sendReaction: async (target, emoji) => {
      const adapter = getDeliveryAdapter();
      if (!adapter) return;
      await adapter.deliver(target.channelType, target.platformId, null, {
        operation: 'reaction',
        messageId: target.rawMessageId,
        emoji,
        participant: target.participant,
        fromMe: target.fromMe,
      });
    },
  });
  await statusTracker.recover();
  setStatusTracker(statusTracker);
```

> Confirm the `deliveryAdapter.deliver` signature at `src/delivery.ts` (the `ChannelDeliveryAdapter` type) is `(channelType, platformId, threadId, content, files?)`. The bridge built at `src/index.ts:150-166` matches that. If the signature differs, adapt the call to it.

- [ ] **Step 3: Flush on shutdown — inside `shutdown()` (`src/index.ts:190`), before adapter teardown**

```ts
  await getStatusTracker()?.shutdown();
```

(Place it among the other stop/flush calls; import `getStatusTracker` alongside `setStatusTracker` in Step 1.)

- [ ] **Step 4: Typecheck + build**

Run: `pnpm exec tsc --noEmit && pnpm run build`
Expected: no errors.

- [ ] **Step 5: Commit**

```bash
git add src/index.ts
git commit -m "feat(reactions): construct StatusTracker at startup, flush on shutdown"
```

---

## Task 3: Fire `arrived` from the router

**Files:**
- Modify: `src/router.ts` (the `wake` branch after `writeSessionMessage`, ~`:480-490`)

- [ ] **Step 1: Add the import at the top of `src/router.ts`**

```ts
import { getStatusTracker } from './status-reactions.js';
```

- [ ] **Step 2: Fire `markArrived` inside the existing `if (wake) {` block, right after the wake succeeds**

Find (`src/router.ts`, the `if (wake)` block):

```ts
  if (wake) {
    startTypingRefresh(session.id, session.agent_group_id, event.channelType, event.platformId, event.threadId);
    const freshSession = getSession(session.id);
    if (freshSession) {
      const woke = await wakeContainer(freshSession);
      if (!woke) stopTypingRefresh(freshSession.id);
    }
  }
```

Insert, just before `startTypingRefresh(...)`:

```ts
    // 👀 the user's message the moment it is accepted for processing. Only on
    // triggering messages — accumulated (trigger=0) messages get no entry so
    // they never stick on 👀. Tracking id is the namespaced messages_in id;
    // the react target carries the RAW platform message id.
    getStatusTracker()?.markArrived(messageIdForAgent(event.message.id, agent.agent_group_id), {
      channelType: deliveryAddr.channelType,
      platformId: deliveryAddr.platformId,
      rawMessageId: event.message.id ?? '',
      fromMe: false,
      participant: undefined,
    });
```

> `messageIdForAgent` is already defined in this file (used by the preceding `writeSessionMessage`). `deliveryAddr`, `agent`, and `event` are all in scope here. Leave `participant: undefined` — see Task 6's verification before adding group-sender extraction.

- [ ] **Step 3: Typecheck + build**

Run: `pnpm exec tsc --noEmit && pnpm run build`
Expected: no errors.

- [ ] **Step 4: Run the existing router tests to confirm no regression**

Run: `pnpm exec vitest run src/router*.test.ts src/host-core.test.ts`
Expected: PASS (markArrived no-ops when no singleton is set, which is the case in those tests).

- [ ] **Step 5: Commit**

```bash
git add src/router.ts
git commit -m "feat(reactions): fire 👀 arrived from router on triggering messages"
```

---

## Task 4: Drive working/done/failed from the delivery poll

**Files:**
- Modify: `src/delivery.ts` (`drainSession`, `:165-233`)

- [ ] **Step 1: Add the import at the top of `src/delivery.ts`**

```ts
import { getStatusTracker } from './status-reactions.js';
```

- [ ] **Step 2: Add the driver function (place it just below `drainSession`)**

```ts
/**
 * Drive automatic status reactions from processing_ack. Forward-only + idempotent:
 * the tracker dedupes, so re-reading the same rows every poll tick is safe.
 * Reads outbound.db (container-owned, opened read-only by the caller).
 */
function driveStatusReactions(outDb: Database.Database): void {
  const tracker = getStatusTracker();
  if (!tracker) return;
  const rows = outDb
    .prepare('SELECT message_id, status FROM processing_ack')
    .all() as Array<{ message_id: string; status: string }>;
  for (const r of rows) {
    if (r.status === 'processing') tracker.markWorking(r.message_id);
    else if (r.status === 'completed') tracker.markDone(r.message_id);
    else if (r.status === 'failed') tracker.markFailed(r.message_id);
  }
}
```

- [ ] **Step 3: Call it at the top of `drainSession`, BEFORE the no-messages early-return**

In `drainSession`, the body currently opens `outDb`/`inDb` then does `const allDue = getDueOutboundMessages(outDb); if (allDue.length === 0) return;`. Insert the drive call immediately after the DBs are open and before reading due messages:

```ts
  try {
    // Status reactions must advance even when there is no outbound message yet
    // (🔄 working happens before any reply). Drive them before the early-return.
    driveStatusReactions(outDb);

    // Read all due messages from outbound.db (read-only)
    const allDue = getDueOutboundMessages(outDb);
    if (allDue.length === 0) return;
```

> Both `pollActive` (1s) and `pollSweep` (60s) call `drainSession`, so this gets prompt updates on running sessions and a sweep backstop for sessions whose container has exited.

- [ ] **Step 4: Write a wiring test**

Add to `src/delivery.test.ts` (or create `src/status-reactions-wiring.test.ts` if `delivery.test.ts` lacks a DB harness — check existing patterns first):

```ts
import { describe, it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { StatusTracker, setStatusTracker, type ReactTarget } from './status-reactions.js';
import { __test_driveStatusReactions as drive } from './delivery.js';

describe('driveStatusReactions', () => {
  it('maps processing_ack statuses to tracker transitions', async () => {
    const sent: string[] = [];
    const t = new StatusTracker({
      persistDir: '/tmp',
      minTransitionDelayMs: 0,
      reactionBaseDelayMs: 0,
      sendReaction: async (_t: ReactTarget, emoji: string) => {
        sent.push(emoji);
      },
    });
    const target: ReactTarget = {
      channelType: 'whatsapp',
      platformId: 'c@s.whatsapp.net',
      rawMessageId: 'W1',
      fromMe: false,
    };
    t.markArrived('m1:ag', target);
    setStatusTracker(t);

    const db = new Database(':memory:');
    db.exec('CREATE TABLE processing_ack (message_id TEXT, status TEXT, status_changed TEXT)');
    db.prepare('INSERT INTO processing_ack VALUES (?, ?, ?)').run('m1:ag', 'processing', '');
    drive(db);
    db.prepare("UPDATE processing_ack SET status = 'completed' WHERE message_id = 'm1:ag'").run();
    drive(db);

    await t.flush();
    expect(sent).toEqual(['👀', '🔄', '✅']);
    setStatusTracker(null);
  });
});
```

Export the driver for the test — add at the end of `src/delivery.ts`:

```ts
/** @internal test-only export */
export const __test_driveStatusReactions = driveStatusReactions;
```

- [ ] **Step 5: Run the test**

Run: `pnpm exec vitest run src/delivery.test.ts`
Expected: PASS.

- [ ] **Step 6: Typecheck + build**

Run: `pnpm exec tsc --noEmit && pnpm run build`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add src/delivery.ts src/delivery.test.ts
git commit -m "feat(reactions): drive 🔄/✅/❌ from processing_ack in the delivery poll"
```

---

## Task 5: Honour `participant`/`fromMe` in the WhatsApp reaction send

**Files:**
- Modify: `src/channels/whatsapp.ts` (`:914-927`, the `operation === 'reaction'` branch)

This makes group reactions correct: reacting to another participant's message in a group generally needs `participant` in the key. The host now passes it (currently `undefined`, becomes populated only if Task 6 finds it necessary), so the branch must read it without breaking the existing DM case.

- [ ] **Step 1: Update the reaction branch**

Replace (`src/channels/whatsapp.ts:914-927`):

```ts
        // Reaction → emoji on a message
        if (content.operation === 'reaction' && content.messageId && content.emoji) {
          try {
            await sock.sendMessage(platformId, {
              react: {
                text: content.emoji as string,
                key: { remoteJid: platformId, id: content.messageId as string, fromMe: false },
              },
            });
          } catch (err) {
            log.debug('Failed to send reaction', { platformId, err });
          }
          return;
        }
```

with:

```ts
        // Reaction → emoji on a message. messageId is the RAW platform message id.
        // Optional participant/fromMe support correct targeting of group messages
        // and the bot's own messages; both default to the prior DM behaviour.
        if (content.operation === 'reaction' && content.messageId && content.emoji) {
          try {
            const key: WAMessageKey = {
              remoteJid: platformId,
              id: content.messageId as string,
              fromMe: (content.fromMe as boolean) ?? false,
            };
            if (content.participant) key.participant = content.participant as string;
            await sock.sendMessage(platformId, {
              react: { text: content.emoji as string, key },
            });
          } catch (err) {
            log.debug('Failed to send reaction', { platformId, err });
          }
          return;
        }
```

> `WAMessageKey` is already imported at `src/channels/whatsapp.ts:40`. An empty `content.emoji` string removes a reaction (existing `add_reaction` behaviour); the `&& content.emoji` guard means the status tracker — which never sends empty — is unaffected.

- [ ] **Step 2: Typecheck + build**

Run: `pnpm exec tsc --noEmit && pnpm run build`
Expected: no errors.

- [ ] **Step 3: Run WhatsApp adapter tests**

Run: `pnpm exec vitest run src/channels/whatsapp.test.ts`
Expected: PASS (the change is additive; existing reaction-free tests are unaffected).

- [ ] **Step 4: Commit**

```bash
git add src/channels/whatsapp.ts
git commit -m "feat(reactions): honour optional participant/fromMe in WhatsApp reaction key"
```

---

## Task 6: Fire `failed` from the host-sweep crash path

**Files:**
- Modify: `src/host-sweep.ts` (the crashed-container branch, `:199-201`)

- [ ] **Step 1: Add the import at the top of `src/host-sweep.ts`**

```ts
import { getStatusTracker } from './status-reactions.js';
```

`getProcessingClaims` is already imported from `./db/session-db.js` (used by `enforceRunningContainerSla`). If not, add it to that import.

- [ ] **Step 2: Stamp ❌ for the rows the crashed-container path reaps**

Find (`src/host-sweep.ts:199-201`):

```ts
    if (!alive && outDb) {
      resetStuckProcessingRows(inDb, outDb, session, 'container not running');
    }
```

Replace with:

```ts
    if (!alive && outDb) {
      // Stamp ❌ on the user's message(s) before the stuck rows are reset for
      // retry. The tracker is forward-only, so this no-ops for messages that
      // already reached a terminal state (e.g. the container wrote 'failed').
      const tracker = getStatusTracker();
      if (tracker) {
        for (const claim of getProcessingClaims(outDb)) {
          tracker.markFailed(claim.message_id);
        }
      }
      resetStuckProcessingRows(inDb, outDb, session, 'container not running');
    }
```

> `getProcessingClaims(outDb)` returns rows still in `'processing'` with `message_id` (`src/db/session-db.ts:197-201`) — exactly the namespaced ids the tracker is keyed by.

- [ ] **Step 3: Typecheck + build**

Run: `pnpm exec tsc --noEmit && pnpm run build`
Expected: no errors.

- [ ] **Step 4: Run host-sweep tests**

Run: `pnpm exec vitest run src/host-sweep.test.ts`
Expected: PASS (no singleton set in tests → `markFailed` path is skipped).

- [ ] **Step 5: Commit**

```bash
git add src/host-sweep.ts
git commit -m "feat(reactions): stamp ❌ from host-sweep when reaping a crashed container"
```

---

## Task 7: Full test sweep, end-to-end smoke, and group verification

**Files:** none (verification only)

- [ ] **Step 1: Run the full host test suite**

Run: `pnpm test`
Expected: all pass. Investigate any failure before proceeding.

- [ ] **Step 2: Build and restart the running service**

```bash
pnpm run build
systemctl --user restart nanoclaw   # Linux (this host)
```

- [ ] **Step 3: CLI-channel smoke (proves no-op fallback + no regression)**

Run: `pnpm run chat "ping"`
Expected: a normal reply. The CLI adapter has no reaction support, and the tracker's `sendReaction` calls `deliver` with `operation:'reaction'` which the CLI adapter ignores — so the lifecycle must be entirely unaffected. Confirm no errors in `logs/nanoclaw.error.log`.

- [ ] **Step 4: Live WhatsApp DM verification**

From your phone, DM the bot. Watch the message you sent — it should gain 👀, then 🔄, then ✅ as the turn completes. Confirm with:

```bash
grep -i "status reaction\|markArrived\|StatusTracker\|recovery complete" logs/nanoclaw.log | tail -20
```

- [ ] **Step 5: Live WhatsApp GROUP verification (the open risk)**

In a group the bot is active in, send a triggering message. Confirm 👀→🔄→✅ appear **on your message**.
- If they appear correctly → the chat-level key suffices; **no further work**.
- If reactions do NOT attach in groups → the key needs `participant`. Implement the follow-up below.

- [ ] **Step 6 (CONDITIONAL — only if Step 5 fails): populate `participant` from the inbound message**

In `src/router.ts`, the group sender jid lives in the parsed inbound content. Extract it where `markArrived` is called and pass it as `participant`:

```ts
    let participant: string | undefined;
    if (event.message.isGroup) {
      try {
        const parsed = JSON.parse(event.message.content) as { senderJid?: string; sender?: string };
        participant = parsed.senderJid ?? parsed.sender ?? undefined;
      } catch {
        participant = undefined;
      }
    }
```

Then set `participant` (instead of `undefined`) in the `markArrived` target. Verify the actual sender field name first:

```bash
pnpm exec tsx scripts/q.ts data/v2-sessions/<agent>/<session>/inbound.db "SELECT content FROM messages_in ORDER BY seq DESC LIMIT 1"
```

Match the key name (`senderJid`/`sender`/etc.) to what the WhatsApp adapter actually writes (`src/channels/whatsapp.ts` inbound handler, ~`:774-852`). Rebuild, restart, re-test Step 5. Commit:

```bash
git add src/router.ts
git commit -m "fix(reactions): pass group sender as participant for group reaction targeting"
```

- [ ] **Step 7: Final commit if any verification notes/docs were added**

```bash
git status
# commit any remaining intentional changes; do NOT commit local config or session data
```

---

## Self-review notes (for the implementer)

- **Spec coverage:** Task 1 = StatusTracker module (spec "New: status-reactions.ts"). Tasks 3/4/6 = the three lifecycle wiring points (router/delivery/host-sweep). Task 2 = startup/shutdown. Task 5 = reuse + group-correct reaction send (spec REVISION: reuse `operation:'reaction'`, no new adapter method). On-demand tool + new MCP tool/delivery action = CANCELLED in the spec revision, correctly absent here.
- **Namespaced id consistency:** every transition is keyed by the namespaced `messages_in.id` — `markArrived` builds it via `messageIdForAgent(...)` (Task 3), `driveStatusReactions` reads `processing_ack.message_id` (Task 4), host-sweep reads `getProcessingClaims().message_id` (Task 6). All three are the same namespaced id. The raw platform id rides only inside `ReactTarget.rawMessageId`.
- **No new polls:** working/done/failed piggyback on the existing 1s `drainSession`; failed-on-crash on the existing sweep. Confirmed in Background fact #4.
- **YAGNI:** dropped v1's `markThinking` (3-step decision), `isMainGroup`/system `[system]` text messages, and `markAll*`/`sendMessage` deps — not requested.
