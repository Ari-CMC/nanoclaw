# WhatsApp automatic status reactions (👀→🔄→✅/❌) — build + live debug

Date: 2026-06-09
Session focus: Designed, built (brainstorm → spec → plan → subagent-driven TDD), and shipped a host-side automatic status-emoji feature for WhatsApp; then live-debugged why reactions sent "OK" but never rendered, root-caused to reconstructed Baileys keys, and fixed by caching the real inbound key. Merged to main and pushed to fork.

## Gotchas
- **A reconstructed Baileys reaction key is accepted by `sock.sendMessage` but silently NOT applied.** We built the react key as `{ remoteJid: <translated phone JID>, id, fromMe: false }`. `sendMessage` resolved cleanly ("Reaction sent ok") yet nothing appeared. The real inbound key for these messages carries `fromMe: true` and `participant: <…@lid>`. Mismatched key → WhatsApp drops it. Fix: cache the full inbound `msg.key` (keyed by the emitted message id) and react with it verbatim; reconstruct only on cache miss. `src/channels/whatsapp.ts` (`inboundKeyCache`, reaction branch).
- **The reaction-branch failure was logged at `debug`, and success wasn't logged at all** — so the silent no-op was invisible at the default `info` level. Promoted the catch to `log.warn`. Until then, "no emoji, no error" looked like the state machine wasn't firing when it actually was.
- **Message ids are namespaced by the router.** `messageIdForAgent(event.message.id, agentGroupId)` → `` `<rawPlatformId>:<agentGroupId>` `` is what lands in `messages_in.id` (`src/router.ts`). Therefore `processing_ack.message_id` is the *namespaced* id, but a platform reaction needs the *raw* id. The status tracker keys its map by the namespaced id (router + poll agree) and stores the raw id separately in the react target.
- **The on-demand `add_reaction` tool resolves a message by seq → `messages_in.id` (namespaced), so it fed the namespaced id to the reaction send** → cache miss → broken targeting. Fixed by de-namespacing (`strip ':<session.agent_group_id>' suffix`) in `deliverMessage` right before `deliveryAdapter.deliver` (`src/delivery.ts`). Channel-agnostic (suffix strip, not split-on-colon — safe for Telegram-style `chat:msg` ids).

## Surprises
- **The on-demand reaction half already shipped in v2.** `add_reaction` MCP tool (`container/agent-runner/src/mcp-tools/core.ts`) + the `operation:'reaction'` delivery branch in `src/channels/whatsapp.ts` and `chat-sdk-bridge.ts` were already present. Only the *automatic lifecycle tracker* was missing. The audit cut the planned build scope roughly in half (no new adapter method, no new MCP tool, no new delivery action).
- **The live host runs as systemd user unit `nanoclaw-v2-9de89ba0.service`, not `nanoclaw.service`** (the latter is masked → `/dev/null`). It runs the compiled `dist/index.js` (no hot-reload), so changes need `pnpm run build` + `systemctl --user restart nanoclaw-v2-9de89ba0.service`. `systemctl --user start nanoclaw` fails with "Unit is masked." Confirmed via `/proc/<pid>/cgroup`.
- **This is a busy multi-group install**, not the "personal DM assistant" framing — dozens of active groups. "Everywhere the bot is active" features have real, immediate blast radius across group chats on restart.

## Mistakes & corrections
- **Assumed:** the service was offline (systemd `nanoclaw.service` inactive, no `tsx`/`pnpm dev` in a quick `ps` grep).
  **Reality:** it was running as `node dist/index.js` under a differently-named systemd unit (`nanoclaw-v2-…`), actively processing traffic. Lesson: `ps aux` full + `/proc/<pid>/cgroup` over a too-narrow grep; check the cgroup to find the real unit.
- **Assumed:** "Reaction sent ok" (clean `sendMessage` return) meant the reaction rendered.
  **Reality:** Node-layer success ≠ server applied it — the exact silent-ACK trap already documented in `2026-05-28-v1-to-v2-migration.md`. Held the later "groups work" claim to the render bar (human confirmation), not the log bar.

## Codebase learnings
- **The delivery-adapter bridge signature** (`src/index.ts`, object passed to `setDeliveryAdapter`) is `deliver(channelType, platformId, threadId, kind, content, files?, agentGroupId?)` where `content` is a **JSON string** that the bridge `JSON.parse`s before handing to the channel adapter. The plan had assumed a bare content object; the implementer adapted with `JSON.stringify(...)` and `kind:'action'`.
- **Status reactions bypass `deliverMessage`.** The host-side tracker calls the bridge `deliver` directly, so it is unaffected by `deliverMessage`'s system-action routing / de-namespacing. Only `messages_out`-originated reactions (the `add_reaction` tool) traverse `deliverMessage`.
- **Both delivery polls drive the tracker.** `driveStatusReactions(outDb)` runs inside `drainSession`, which both `pollActive` (~1s) and `pollSweep` (~60s) call — prompt updates plus a sweep backstop for the ✅ when a container exits between active ticks. `src/delivery.ts`.

## Loose ends
- **On-demand `add_reaction` fix not separately live-tested.** The de-namespace commit (`550c138`) is unit-test-covered and the automatic status reactions are confirmed live in DMs and groups, but "react with 👍 on demand" wasn't exercised after the fix. Operator chose to defer (closing out the session).
- **Spec/plan doc drift.** `docs/superpowers/specs/2026-06-08-whatsapp-reactions-design.md` and the plan describe the participant fix as a *router-populates-participant* change. The actual root cause/fix was the *cached-inbound-key* approach (which subsumes participant). Docs not updated to reflect the final implementation. Deferred.

## New findings (not in prior postflights)
- **Reactions need the full cached inbound `msg.key`, not a reconstructed one** — NEW for the reaction path. It is a concrete instance of the silent-ACK gotcha in `2026-05-28-v1-to-v2-migration.md` (Baileys success at Node layer ≠ delivered) and the LID/PN format-mismatch finding there; this session pins it specifically to *outbound reactions* and gives the fix (cache `msg.key`).
- **The on-demand reaction primitive (`add_reaction` + `operation:'reaction'`) already exists in v2** — NEW; corrects `2026-06-01-aifs-whatsapp-group-debug.md`, which concluded "reactions feature not installed." The kitchen-sink `skill/reactions` branch is still un-mergeable (that prior stands), but the on-demand capability was already in trunk independently of that branch.
- **Router message-id namespacing (`<rawId>:<agentGroupId>`) and its consequence for reaction targeting / `processing_ack` keys** — NEW; not covered by any prior. Includes the `add_reaction` de-namespace requirement.
- **Live host unit is `nanoclaw-v2-9de89ba0.service` (runs `dist/`, no hot-reload); `nanoclaw.service` is masked** — NEW workflow learning; not in any prior (also saved to auto-memory `reference_service_unit`).
- Already-covered (not new): un-mergeable `skill/reactions` kitchen-sink branch (`2026-06-01-aifs`); Baileys `silent`/low log level hiding server NACKs and the general LID/PN mismatch class (`2026-05-28-v1-to-v2-migration`); LID handling in mentions/`translateJid` (`2026-05-28-kop-mention-in-groups`).

## Promoted to CLAUDE.md
- 2026-06-09: Message-id namespacing (`messages_in.id` / `processing_ack.message_id` = `<raw>:<agent_group_id>`; strip the suffix to target the platform message) → `Routing — the silent accumulate trap`
- Not promoted (intentionally): reaction cached-key gotcha & `add_reaction`-exists (channel-specific — belong in code/postflight, not trunk CLAUDE.md); service unit name (install-specific — in auto-memory only).
