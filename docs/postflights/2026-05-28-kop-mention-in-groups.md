# Why @-tagging Kop in WhatsApp groups silently does nothing

Date: 2026-05-28
Session focus: Traced "tagging Kop in groups produces no response and no auth card in my DM" to the router's `isMention` gate, the WhatsApp adapter's strict `isBotMentionedInGroup` check, and the self-mention dead-end (you can't @-pick yourself in WhatsApp). Session ended after the operator asked for option C (code change to treat operator-typed `@kop` as a virtual mention when `fromMe===true`) but before the code change was implemented.

## Gotchas

- **WhatsApp group mentions only count when the platform sets `contextInfo.mentionedJid`.** `src/channels/whatsapp.ts:235` `isBotMentionedInGroup` matches against the bot's phone JID *and* LID (modern clients emit the LID even when the human typed a phone-number mention), pulling from `extendedTextMessage`/`imageMessage`/`videoMessage`/`documentMessage` `contextInfo`. Typing the literal string `@kop` (or any other text) in the message body ~~never sets that field — so `computeIsMention` (`src/channels/whatsapp.ts:264`) returns `undefined`, and the message looks like an un-mentioned group message.~~
  > [Verified incorrect 2026-06-04: this was fixed in commit e699d35. `src/channels/whatsapp.ts:273` now defines `isAssistantNameInText`, and the inbound construction at `:825` ORs `isBotMentionedInGroup(...) || isAssistantNameInText(content, ASSISTANT_NAME)` before passing into `computeIsMention` (now at `:289`, not `:264`). Typed `@kop` IS now treated as a mention. The Option C loose end is closed.]
- **Router short-circuits on un-mentioned group messages with no `messaging_groups` row** at `src/router.ts:184` (`if (!isMention) return;`). The drop is silent: no row created, no `pending_channel_approvals` insert, no DM card, not even an `unregistered_senders` entry (that path is gated on `agentCount === 0 && isMention === true`). DMs sidestep this because `computeIsMention` unconditionally returns `true` for non-group messages.
- **You cannot self-bootstrap a new WhatsApp group with a self-@.** WhatsApp's contact picker does not list the operator's own number — so the "use a real @-mention to fire the approval card" workaround is impossible for a single-operator install. The only paths are: (a) pre-wire by `ncl wirings create`, (b) get another participant to @-tag the bot, or (c) ship code that treats certain text patterns as virtual mentions.
- **`engage_pattern` lives downstream of routing.** A wiring with `engage_pattern: '@[Kk][Oo][Pp]'` runs in `evaluateEngage` (`src/router.ts:281`, ~~def at `src/router.ts:367`~~) — that's the agent fan-out step, after the messaging-group row exists. It does nothing for an unwired group; the message has already been dropped by `isMention` before engage_pattern is consulted.
  > [Verified incorrect 2026-06-04: `evaluateEngage` definition is at `src/router.ts:364`, not `:367`. Call site at `:281` is correct.]
- **`pending_channel_approvals` dedupes per messaging-group.** Two stale approval cards (Sarah's DM + a `17732662600` DM with an image) were sitting unanswered; new mentions from the same MGs were treated as in-flight and dropped (`hasInFlightChannelApproval`, ~~`src/modules/permissions/channel-approval.ts:141`~~). If a user reports "the bot stopped asking about new chats", check this table before debugging routing.
  > [Verified incorrect 2026-06-04: call is at `src/modules/permissions/channel-approval.ts:142`, off by 1.]
- **`logs/nanoclaw.error.log` is dominated by libsignal "Bad MAC" stack traces from Baileys** — they are noise from messages the bot can't decrypt (sessions out of sync, joining encrypted groups mid-conversation). Ignore them when diagnosing routing.

## Surprises

- **7,109 group messages received in ~5h → 0 routed → 3 messaging-group rows created (all DMs).** The drop rate for groups is 100% in any install without manual wirings. Group routing is opt-in, not "show up in the chat and get noticed". The architecture is by-design — but its silence is what makes the bug indistinguishable from a crash for the operator.
- **`ASSISTANT_HAS_OWN_NUMBER` is a real config knob with real branching** (`src/config.ts:21`, ~~`src/channels/whatsapp.ts:714`, `src/channels/whatsapp.ts:755`~~). In shared-number mode, every `fromMe===true` is the operator typing, and the adapter relies on the `<ASSISTANT_NAME>:` content prefix as the bot-echo marker. In dedicated-number mode every `fromMe` is the bot. This branching matters for any code that wants to treat operator-typed messages as a signal.
  > [Verified incorrect 2026-06-04: file drifted ~25 lines since postflight (commit e699d35 added voice transcription + text-mention detection). Current usages: `whatsapp.ts:739, 780, 786, 792, 965`. `:714` and `:755` no longer point at `ASSISTANT_HAS_OWN_NUMBER`.]
- **Two `pending_channel_approvals` rows were sitting for ~hours** unanswered. The system has no nag/timeout, and the operator hadn't noticed them. Worth a dashboard view or a "X cards waiting since Y" reminder in the DM if this is a recurring failure mode.

## Mistakes & corrections

- **Assumed:** Recommending the operator "tap @ in the group and pick yourself" was a viable bootstrap path.
  **Reality:** WhatsApp doesn't list yourself in the @ picker. Wasted one round-trip of operator time and a `pending_channel_approvals` cleanup. Verify with the platform's UX before recommending a self-test.
- **Assumed:** Tagging in a group with an existing `engage_pattern` wiring would route even without `isMention`.
  **Reality:** `engage_pattern` only runs after the messaging-group row exists *and* an agent is wired to it. The `isMention` gate fires before engage_pattern can ever see the text. Engage-pattern is a fan-out filter, not a routing entry-condition.

## Codebase learnings

- **Routing entry condition for groups:** `src/router.ts:184` and `:211`. Both branches require `isMention===true` to proceed when the messaging group is new or has no agents. This is the choke point — there's no other path into channel-approval for a group.
- **Two distinct un-routed-drop reasons:** `'no_agent_wired'` (`src/router.ts:226`, group has a row but no agents) vs. silent early return (`:184`, no row exists yet). Only the first is recorded in `dropped_messages`; the second leaves no trace at all.
- **Channel-approval gate registration:** `src/router.ts:135-144` exposes `setChannelRequestGate(fn)`. ~~`src/modules/permissions/channel-approval.ts:138`~~ `requestChannelApproval` is the registered impl. Without the permissions module loaded, group mentions for new MGs are silently dropped with `reason='no_agent_wired'`.
  > [Verified incorrect 2026-06-04: `requestChannelApproval` is at `src/modules/permissions/channel-approval.ts:139`, off by 1.]
- **Approval card UI options** (~~`src/modules/permissions/channel-approval.ts:95-114`~~): `Connect new agent`, `Choose existing → <agent>` (when applicable), `Reject`. Card text varies by group vs DM (~~`buildQuestionText` at `:117`~~).
  > [Verified incorrect 2026-06-04: option-building runs from `:89-115` (inside `buildApprovalOptions`); `buildQuestionText` is at `:118`. The labels listed match current code.]
- **`DEFAULT_TRIGGER` = `@${ASSISTANT_NAME}`** (`src/config.ts:62`). `TRIGGER_PATTERN` is the regex form. These feed `engage_pattern` defaults but do NOT participate in `isMention` calculation — they're a separate layer.
- **Bot identity in WhatsApp adapter:** phone JID + LID are both checked in `isBotMentionedInGroup`. Forgetting LID would miss every modern-client mention even when the platform marks it correctly.
- **Sender JID translation in groups:** ~~`src/channels/whatsapp.ts:749-752`~~ — `msg.key.participant` may be an LID; `translateJid` resolves it via `participantAlt`. Relevant any time we want to act on operator-typed group messages.
  > [Verified incorrect 2026-06-04: now at `src/channels/whatsapp.ts:773-777` after commit e699d35 added ~24 lines upstream. Helper definitions unchanged: `translateJid` at `:377`.]

## Workflow learnings

- **Counting routed-vs-received from `logs/nanoclaw.log` is the fastest diagnosis for "bot doesn't respond in groups."** A one-liner: `grep -c "@g.us" logs/nanoclaw.log` (received) vs `grep -c "Message routed" logs/nanoclaw.log` (routed) vs `grep -c "Auto-created messaging group" logs/nanoclaw.log` (new MGs created). If received >> routed and auto-created is all DMs, the `isMention` gate is the culprit.
- **`pnpm exec tsx scripts/q.ts <db> "<sql>"`** is the right tool for ad-hoc inspection and mutation of the central DB from inside a session — `sqlite3` CLI isn't installed on this host (intentional, per `setup/verify.ts`). Worked for both inspection and the `DELETE FROM pending_channel_approvals` cleanup.
- **`pending_channel_approvals` is a load-bearing table for "why isn't my bot asking about new chats?"** Empty it (or selectively clear stale rows) before re-testing channel registration.
- **The systematic-debugging skill's Phase 1 (root cause before fix)** paid off here — first instinct was "fix isMention to accept text"; instead, walking the router → adapter → channel-approval chain surfaced that *self-bootstrap is impossible at the platform level*, which reframed the whole solution space (options A/B/C) instead of just shipping a code patch.

## Loose ends

- ~~**Option C code change not implemented.**~~ Operator picked option 3 (operator-only sentinel: when `fromMe===true` and the message contains the assistant-name trigger, treat it as a virtual mention purely to fire the channel-approval gate). Session ended after locating `computeIsMention`, `ASSISTANT_NAME`/`ASSISTANT_HAS_OWN_NUMBER`, and `DEFAULT_TRIGGER` but before writing the test or the patch. ~~Pickup point: a couple lines in `computeIsMention` (`src/channels/whatsapp.ts:264`) + plumb `fromMe` through the call site at the inbound construction (around line 754) + a vitest case in a new `src/channels/whatsapp.test.ts`.~~
  > [Verified incorrect 2026-06-04: this loose end was closed by commit e699d35 ("feat(whatsapp): voice transcription, text-mention detection, per-group assistant name"). The implementation took a different shape than predicted: a new exported helper `isAssistantNameInText` (`src/channels/whatsapp.ts:273`) is OR'd with `isBotMentionedInGroup` at the inbound construction site (`:825`) and not gated on `fromMe`. `computeIsMention` (now at `:289`) was not modified.]
- **Two stale `pending_channel_approvals` rows cleared.** Sarah's DM ("Can you come pick me up", 2026-05-28 18:18) and `17732662600` with an image — both deleted to unstick dedup. If those senders matter, no notification was sent back to them.
- **No dashboard for "stale approval cards."** Easy to lose track; would benefit from a CLI command (`ncl approvals list --age`) or a periodic DM nag. Not in scope for this session.
- **The 1 `UNIQUE constraint failed: messages_in.id` at 17:48:51** in the log was noted as unrelated and not investigated further. Single occurrence, but worth flagging if it recurs.

## New findings (not in prior postflights)

All findings above are new — the three prior postflights (all dated 2026-06-04) cover postflight skill creation, the gabai-core plugin hook quoting bug, and the `/run-gabai` driver. None touch WhatsApp routing, `isMention` semantics, `engage_pattern` vs routing layering, or the channel-approval flow.

Specifically worth promoting if the pattern recurs:

- **"Group mentions only count when the platform sets `mentionedJid` — typed `@name` is silently dropped"** — this is a core invariant of WhatsApp routing and a recurring confusion point for any operator new to the channel adapter. Candidate for `CLAUDE.md`'s entity-model or channel section, or `docs/isolation-model.md`.
- **"`engage_pattern` is a fan-out filter, not a routing entry-condition"** — the layering distinction between `isMention` (entry gate) and `engage_pattern` (post-routing trigger) is not obvious from reading the schema. Candidate for `docs/architecture.md` or `CLAUDE.md` routing section.
- **"WhatsApp does not show yourself in the @-picker → self-bootstrap a new group requires CLI wiring or a code change"** — a UX fact about the platform, but a real constraint on any single-operator install. Worth a note in setup docs.
- **"Stale `pending_channel_approvals` rows silently dedupe new mentions from the same MG"** — operational gotcha; warrants either a `ncl approvals` surface or a nag mechanism.

## Promoted to CLAUDE.md
- 2026-06-09: DMs sidestep the `!isMention` router short-circuit because `computeIsMention` returns `true` unconditionally for non-group messages → `mention` responds to everything in a DM; tag-only needs `pattern` + `@[Kk][Oo][Pp]` → `Routing — the silent accumulate trap`.
