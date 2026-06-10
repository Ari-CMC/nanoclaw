# Kop: missing-destination "reacts but never texts" bug + DM tag-only fix

Date: 2026-06-09
Session focus: One WhatsApp chat (Sruly) where Kop posted emoji reactions but never sent text even when tagged. Root-caused to a missing `agent_destinations` row, fixed by hand, then fixed the upstream cause: the channel-registration "Only when @-mentioned" choice produced `engage_mode='mention'`, which in a DM responds to *every* message. Shipped `tagOnlyEngage` so tag-only is real in DMs (commit `22e2763`, pushed to `Ari-CMC/GabAIv2`).

## Gotchas

- **A chat wired to an agent group but with NO `agent_destinations` row cannot be replied to — the agent silently mis-routes text to a *different* named destination.** The container reply path is 100% destination-name-based: `dispatchResultText` parses `<message to="NAME">`, resolves NAME via `findByName` against the `destinations` table, and `sendToDestination` writes the outbound row with **`dest.platformId`** — NOT `routing.platformId` (`container/agent-runner/src/poll-loop.ts:510-552`). `routing.platformId` (from `extractRouting`, the first inbound message's fields) is only used as a fallback `in_reply_to`. So the destination map is authoritative for *where the reply goes*.
- **The agent's "reply to where it came from" instruction depends on the inbound carrying a known `from` name.** `buildSystemPromptAddendum` (`container/agent-runner/src/destinations.ts:122-123`) tells the agent to "address the destination it came `from`." The `from` attribute is a reverse-lookup (`findByRouting`) of the inbound `(channel_type, platform_id)` against the destinations table. No matching destination → the inbound is tagged `from="unknown:whatsapp:<jid>"`, which is not a valid `to` name, so the agent picks some *other* destination (here a `@g.us` group) and the send fails with Baileys `item-not-found`.
- **`writeDestinations` projects ONLY `agent_destinations` rows into the container's `destinations` table — it does NOT auto-include the session's own messaging group** (`src/modules/agent-to-agent/write-destinations.ts:23-50`). So wiring a chat to an agent does not, by itself, create a reply destination for that chat. Channel-registration approval creates the wiring + (now) sets engage mode, but never an `agent_destinations` row — so this gap recurs on every newly-wired chat. Fix per chat: `ncl destinations add --agent-group-id <ag> --local-name <name> --target-type channel --target-id <mg-id>`; effective on the chat's next message (re-projected on wake), no restart.
- **Host status reactions reach a chat even when text can't.** The 👀🔄✅ lifecycle reactions are stamped host-side on the *raw* inbound message (`src/status-reactions.ts`, target captured at `arrived`), bypassing the destination map entirely. So "Kop reacts but never texts in this one chat" is the diagnostic signature of a missing destination: reactions use raw-message targeting, text needs a named destination.

## Surprises

- The session DB showed the agent *was* producing text replies the whole time (`messages_out` rows), all stamped with a `@g.us` group's `platform_id` while the inbound was a DM `@s.whatsapp.net`. The text was generated and "delivered" — just to the wrong chat, where it errored. `platformMsgId=undefined` on the delivery log line for the mis-addressed group send was the tell.

## Mistakes & corrections

- **Assumed:** the `19083972683` chat was the operator's ("Ari" in the `users.display_name`), so I named its destination `ari`.
  **Reality:** the operator calls it Lazer (number ending 2683); the stored display name was misleading. Operator chose to keep the destination named `ari` anyway. Lesson: reference chats by phone-number suffix, not stored display name.

## Codebase learnings

- **`tagOnlyEngage(isGroup, agentName)`** (`src/modules/permissions/index.ts`) is the new single source of truth for "only fire when addressed by name": groups → `mention`/null; DMs → `pattern` + `@<Name>` built by `buildNameMentionPattern` (case-insensitive char-class form, e.g. `@[Kk][Oo][Pp]`, because `evaluateEngage` compiles patterns without the `i` flag). Applied in both wiring-creation paths AND the engage-mode card's mention-only branch (which was previously a no-op).
- **The channel-registration responder lives in `src/modules/permissions/index.ts`** (two creation paths: connect-to-existing ~`:676` and create-new-agent ~`:794`), with the engage-mode follow-up card handled by `handleEngageModeResponse`. `channel-approval.ts` only *builds* the request card.

## Loose ends

None. Fix committed (`22e2763`), pushed to `origin` (`Ari-CMC/GabAIv2@main`), host rebuilt, service restarted (`nanoclaw-v2-9de89ba0`) at a quiet moment, and `tagOnlyEngage` confirmed present in the running `dist/`. All 362 host tests pass (updated the two `channel-approval.test.ts` cases that asserted the old behavior).

## New findings (not in prior postflights)

- **Missing `agent_destinations` row → agent cannot reply; text mis-routes to another named destination and fails `item-not-found`.** Not in any prior — `item-not-found` appears in zero prior postflights, and no prior mentions `writeDestinations`/`agent_destinations` projection, `sendToDestination`, or `from="unknown"`.
- **Reply destination is `dest.platformId`, not the inbound's `routing.platformId` (`poll-loop.ts:536-552`).** New — prior postflights only discussed engage/trigger routing, never the outbound destination-resolution path.
- **"Reacts but never texts in one chat" = missing-destination signature; reactions bypass the destination map (raw-message target) while text requires a named destination.** New — `2026-06-09-whatsapp-status-reactions.md:25` notes reactions bypass `deliverMessage`, but never connects that to the destination map or this failure signature.
- **`writeDestinations` does not auto-include the session's own messaging group.** New — the source-level cause of the recurring gap; not previously documented.
- **Extends `2026-06-01-inbound-routing-fix-one-group.md:49`** (which said engage patterns are per-wiring and "not derived from the agent's `assistant_name`): as of `22e2763`, NEW registrations DO derive `@<name>` from the agent group name via `tagOnlyEngage`/`buildNameMentionPattern`. Existing wirings still need a manual `ncl wirings update`.
- **Extends/contradicts `2026-06-01-inbound-routing-fix-one-group.md:70`** (which called the registration card's "Mention only" the "safe default"): it was a silent no-op leaving the wiring on `mention`, which for a DM means respond-to-everything — actively wrong, not safe. Now fixed to write DM-aware tag-only config.

Already documented (NOT new, for the record): DMs unconditionally count as mentions so `engage_mode='mention'` engages on every message in a DM/1-on-1 (`2026-05-28-botchikel-to-kop-rename.md:20-21`, `2026-05-28-kop-mention-in-groups.md:10`, upstream issue #2638); the `@[Kk][Oo][Pp]` char-class pattern and `ncl wirings update` toggle (`2026-06-01-inbound-routing-fix-one-group.md:48-49`); both registration handler branches hard-coding engage_mode (`2026-06-01:47`); running sessions cache the prompt and need a restart, systemd unit is `nanoclaw-v2-9de89ba0` (`2026-05-28-botchikel-to-kop-rename.md:19`, `2026-06-01:52`).

## Promoted to CLAUDE.md
- 2026-06-09: Missing `agent_destinations` row → wired chat with no reply destination → agent reacts but never texts (text mis-routes & fails `item-not-found`; reactions bypass the destination map). Includes reply-target-is-named-destination mechanism → `Routing — the silent accumulate trap`.
- 2026-06-09: `engage_mode='mention'` engages on every message in a DM (DMs are unconditionally mentions); tag-only in a DM needs `pattern` + `@[Kk][Oo][Pp]` → `Routing — the silent accumulate trap`.
