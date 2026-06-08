# WhatsApp Reactions (v2 port) — Design

**Date:** 2026-06-08
**Status:** Approved design, pre-implementation
**Author:** Ari + Claude

## Summary

Port the v1 WhatsApp reactions feature to NanoClaw v2. Two capabilities:

1. **Automatic status emojis** — as the bot processes an incoming message, it stamps a
   forward-only progress reaction on that message: 👀 arrived → 🔄 working → ✅ done (or ❌ failed).
2. **On-demand reactions** — the agent can react to a message with any emoji when asked
   ("react with 👍 to that"), including removing its own reaction.

This is a **re-implementation**, not a merge. The v1 skill branch (`chabadlabs/skill/reactions`)
forks from a pre-v2 base (~1000 commits behind `main`), uses the v1 single-DB / IPC architecture
and `npm`, and cannot be merged into v2. The design below reuses v2's existing plumbing instead.

## REVISION 2026-06-08 — scope narrowed after code audit

A code audit during plan-writing found that **capability #2 (on-demand reactions) already exists
end-to-end in v2** and does **not** need to be built:

- **`add_reaction` MCP tool** — `container/agent-runner/src/mcp-tools/core.ts:222`. Takes a numeric
  message id + emoji, resolves the platform message id via `getMessageIdBySeq` (which handles
  inbound messages: "for inbound messages, the ID is already the platform message ID"), and writes
  an `operation: 'reaction'` outbound message.
- **Reaction delivery** — `src/channels/whatsapp.ts:914-927` and `src/channels/chat-sdk-bridge.ts:381`
  already turn `operation: 'reaction'` into a real Baileys/platform reaction:
  `sock.sendMessage(jid, { react: { text: emoji, key: { remoteJid, id, fromMe: false } } })`.

Therefore the build scope reduces to **capability #1 only — the host-side automatic StatusTracker.**
The following spec items are **CANCELLED** (already exist, do not build):

- ❌ New optional `sendReaction` method on `ChannelAdapter` — the existing `deliver()`
  `operation: 'reaction'` path is reused instead.
- ❌ New `react_to_message` MCP tool — `add_reaction` already covers it.
- ❌ New `react` delivery action handler — reaction delivery is already wired.
- ❌ New `container/skills/reactions/SKILL.md` for on-demand use — optional, nice-to-have only.

**How the StatusTracker sends reactions (revised):** the host already holds channel-adapter
references in the delivery layer. The injected `sendReaction(platformId, messageRef, emoji)`
callback calls `adapter.deliver(platformId, null, { kind: 'system', content: { operation: 'reaction',
messageId: messageRef, emoji } })` — the same path `add_reaction` outputs land on. No adapter
interface change.

**Open risk to verify during build:** the existing reaction key omits `participant`
(`{ remoteJid, id, fromMe: false }`). Confirm this reacts correctly to *other users'* messages in
**group** chats (status emojis are enabled in groups). If WhatsApp needs `participant` for group
targeting, add a small key-resolution fix in the adapter — out of scope to design now, flagged here.

Sections below are kept for context but read them through this revision: only the StatusTracker
module and its three lifecycle wiring points are in scope.

## Decisions (locked)

| Decision | Choice |
|----------|--------|
| Scope of automatic status emojis | **Everywhere the bot is active** (groups included) |
| On-demand react tool | **Included** |
| Progress granularity | **3 steps**: 👀 arrived → 🔄 working → ✅ done / ❌ failed |
| Channels | **WhatsApp only** for now (via an optional adapter method, so others can opt in later) |
| Driver | **Host-side**, from signals the host already observes (no in-container wiring for the automatic emojis) |

The v1 design was host-side too; this matches it. The one forced difference: v1 was a single
process and called its tracker inline; v2 splits host and container, so transitions are read from
`processing_ack` on the existing 1s delivery poll. Same state machine, different trigger wiring.

## Components

### New: `src/status-reactions.ts` — `StatusTracker`

Ported from v1 `src/status-tracker.ts`. Host-side, platform-agnostic.

- Forward-only state machine. States collapse to 3 ranks:
  `ARRIVED(0, 👀) → WORKING(1, 🔄) → DONE(2, ✅) | FAILED(2, ❌)`.
- A transition sends only if the new rank is **strictly greater** than the current rank.
  DONE and FAILED share rank 2 — whichever lands first wins; the other is dropped.
- Each tracked message keyed by `chatJid:messageId`.
- Persisted to `data/status-reactions.json`; `recover()` on host startup.
- Ports v1 safety features: per-JID cap (20 in-flight), retry-with-backoff,
  serialized per-message send-chain, minimum transition delay.
- Depends only on an injected `sendReaction(platformId, messageRef, emoji)` callback —
  never touches Baileys types.

### Changed: `src/channels/adapter.ts` — `ChannelAdapter`

Add one **optional** method:

```ts
/**
 * React to a previously-seen inbound message with an emoji.
 * Empty emoji string removes the bot's reaction.
 * `messageRef` is the host's internal message id; the adapter resolves it
 * to whatever platform-native handle the reaction API needs.
 * Adapters that don't support reactions omit this; callers treat absence as a no-op.
 */
sendReaction?(platformId: string, messageRef: string, emoji: string): Promise<void>;
```

Optional ⇒ every other channel compiles unchanged and the tracker no-ops on adapters
that don't implement it.

### Changed: `src/channels/whatsapp.ts` — implement `sendReaction`

- Implement via Baileys: `sock.sendMessage(remoteJid, { react: { text: emoji, key } })`.
- Resolve the Baileys message `key` (`{ remoteJid, id, fromMe, participant }`) from the
  adapter's existing inbound message cache (the file already ports v1's
  "getMessage fallback / message store").
- On every inbound message, store `our_message_id → Baileys key` in that cache (bounded LRU).
- Cache miss ⇒ log and skip. A missed status emoji is cosmetic, never blocking.

### Wiring into existing lifecycle points (no new poll loops)

| Transition | Fired from | Trigger |
|------------|-----------|---------|
| 👀 ARRIVED | `src/router.ts` | message **triggers a wake** (`wake=true`) and is written to `inbound.db` |

> **ARRIVED fires only for messages that trigger a wake.** Non-triggering "accumulated"
> messages (`trigger=0`, `wake=false` — see the silent-accumulate trap in CLAUDE.md) are
> **not** tracked. They never get their own `processing_ack` lifecycle on their own, so
> stamping 👀 on them would leave them stuck on 👀 forever. They still ride along as context
> on the next triggered wake; only the triggering message carries the status emojis.

| 🔄 WORKING | `src/delivery.ts` (existing 1s active poll) | `processing_ack` row → `processing` |
| ✅ DONE | `src/delivery.ts` (existing 1s active poll) | `processing_ack` row → `completed` |
| ❌ FAILED | `src/delivery.ts` (existing 1s active poll) | `processing_ack` row → `failed` |
| ❌ FAILED (crash backstop) | `src/host-sweep.ts` | session flagged stale/crashed (container never wrote `failed`) |

### On-demand reaction path

- **MCP tool** `react_to_message` in `container/agent-runner/src/mcp-tools/`.
  Params: `emoji` (string; empty = remove), optional `message_id`.
  Omitting `message_id` targets the **most recent inbound message** of the session.
- Writes a `react` **system action** to `outbound.db` (the container's only write surface):
  `{ action: 'react', emoji, message_id }`.
- **Delivery handler** registered via `registerDeliveryAction('react', …)`:
  resolves the session's own `platformId`, then calls `adapter.sendReaction(platformId, message_id, emoji)`.
- **Scope guard:** the handler uses the session's own `platformId` only — never an arbitrary
  one from the container — so the agent can only react in its own chat. Structural equivalent
  of v1's "Unauthorized IPC reaction attempt blocked".
- **Container skill** `container/skills/reactions/SKILL.md`: ported from v1, trimmed —
  drop the v1 `sqlite3 messages.db` lookup (no such DB in v2); document default-to-latest
  and a common-emoji table.

## Data flow (normal turn)

1. User sends a WhatsApp message. Adapter caches its Baileys `key`, hands it to the router.
2. Router writes to `inbound.db`, wakes container → `tracker.mark(jid, msgId, ARRIVED)` → 👀.
3. Container claims the message → `processing_ack = processing`.
4. Next 1s delivery poll → `tracker.mark(…, WORKING)` → 👀 becomes 🔄.
5. Container finishes → `processing_ack = completed`.
6. Next poll → `tracker.mark(…, DONE)` → 🔄 becomes ✅; entry scheduled for cleanup after a delay.

**Failure paths:** `processing_ack = failed` → ❌ on next poll; or silent crash → `host-sweep`
flags stale → ❌. Backstop guarantees a message never sticks on 👀/🔄 forever.

**Restart safety:** `recover()` reloads tracked messages from disk. The adapter's in-memory key
cache starts empty after restart, so a reaction for a pre-restart message cache-misses and is
skipped (logged). Acceptable: those are stale in-flight turns; host-sweep still resolves their
internal state. Baileys keys are deliberately **not** persisted to disk.

## Error handling

- **Cache miss on key resolution** → log + skip; never throws into the lifecycle path.
- **Reaction send failure** → retry with backoff (ported from v1), capped; give up + log after cap.
- **Per-JID cap exceeded** → overflow messages go un-emojied, logged. Protects against floods.
- **Adapter without `sendReaction`** (e.g. CLI channel) → tracker no-ops; lifecycle unaffected.
- **DONE/FAILED race** → forward-only rank check; first terminal wins, second dropped.

## Testing

- **`src/status-reactions.test.ts`** (vitest) — port v1 StatusTracker tests: forward-only
  enforcement, DONE/FAILED race, per-JID cap, retry/backoff, persist + `recover()`, with an
  injected fake `sendReaction` asserting the emoji sequence. Bulk of coverage; no container needed.
- **Delivery wiring test** — synthetic `processing_ack` rows (`processing`/`completed`/`failed`)
  drive the expected tracker transitions.
- **`src/channels/whatsapp.test.ts`** — `sendReaction` resolves a cached key → correct Baileys
  `react` payload; cache miss → no throw, logged skip.
- **Container tool test** (`bun test`) — `react_to_message` writes a well-formed `react` system
  action; empty emoji = remove.
- **End-to-end smoke** — `/run-gabai` / `pnpm run chat` confirms host→router→container→reply
  still works; CLI channel has no `sendReaction` so the tracker no-ops (proves the optional
  fallback). Real emoji verification needs a live WhatsApp message (manual).

## Out of scope (YAGNI)

- Reactions on channels other than WhatsApp (interface is ready; no implementations now).
- The 4-step 👀→💭→🔄→✅ progression (considered; 3-step chosen).
- Receiving/storing inbound reactions *from users* into a reactions table (v1 had this via
  `store/messages.db`; not requested for v2 and there is no equivalent DB).
- Per-group on/off toggle for status emojis (scope is "everywhere"; revisit if it gets noisy).

## Files touched

**New**
- `src/status-reactions.ts`
- `src/status-reactions.test.ts`
- `container/agent-runner/src/mcp-tools/react.ts` (or fold into existing mcp-tools barrel)
- `container/skills/reactions/SKILL.md`

**Changed**
- `src/channels/adapter.ts` — add optional `sendReaction`
- `src/channels/whatsapp.ts` — implement `sendReaction` + inbound key caching
- `src/channels/whatsapp.test.ts` — `sendReaction` tests
- `src/router.ts` — fire ARRIVED
- `src/delivery.ts` — read `processing_ack` transitions; register `react` delivery action
- `src/host-sweep.ts` — fire FAILED on stale/crash
- `src/index.ts` — construct `StatusTracker`, inject `sendReaction`, call `recover()` on startup
- container MCP tools barrel — register `react_to_message`
