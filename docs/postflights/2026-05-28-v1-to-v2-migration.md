# v1 → v2 migration finish + WhatsApp group-send debugging

Date: 2026-05-28
Session focus: Drove the `/migrate-from-v1` skill end-to-end after `bash migrate-v2.sh`: triaged missed migrator paths, abandoned OneCLI for the native credential proxy, applied three upstream WhatsApp bug fixes, then ran systematic-debugging to root-cause why bot replies never appeared in a LID-addressed group.

## Gotchas

- **Two systemd unit files coexist post-migration; `systemctl start nanoclaw` starts v1, not v2.** v1 is `nanoclaw.service` (pointing at `/home/ubuntu/code/GabAI/dist/index.js`); v2 is `nanoclaw-v2-9de89ba0.service`. Running both at once is destructive — WhatsApp permits only one active linked-device session, and a second instance silently steals it. The v1 unit needs `systemctl --user mask nanoclaw` (not just `disable`) so it physically cannot start.
- **Migrator's `candidatePaths` for WhatsApp didn't include v1's actual path.** v1 stores Baileys auth under `store/auth/`; migrator only checks legacy paths like `auth_info_baileys/` and `data/sessions/baileys/`. WhatsApp came up "credentials missing" after migration. Manual copy of 8878 keystore files into `store/auth/` resolved it. The `CHANNEL_AUTH_REGISTRY` needs the live path added.
- **`shouldReconnect` branch wipes auth on graceful shutdown.** ~~`src/channels/whatsapp.ts:556`~~ had `const shouldReconnect = !shuttingDown && reason !== DisconnectReason.loggedOut;`. On any clean SIGTERM, `shuttingDown=true` makes `shouldReconnect` false, falling into an else branch that nukes the 8878-file keystore. Every restart silently re-paired. Fix: only wipe auth on `DisconnectReason.loggedOut` explicitly, never as the default branch.
> [Verified incorrect 2026-06-04: line drifted — `shouldReconnect` is now at `src/channels/whatsapp.ts:611` (current form: `!shuttingDown && !loggedOut`, with the loggedOut-only auth wipe at :625-634). The fix landed in commit 7c11f9c.]
- **`use-native-credential-proxy` skill branch is stale (v1 architecture).** It references `GroupQueue`, `getNewMessages`, etc. that no longer exist in v2. `git merge origin/use-native-credential-proxy` will produce broken code that compiles but does nothing. Take the manual path: skip OneCLI in `src/container-runner.ts`, pass `CLAUDE_CODE_OAUTH_TOKEN` directly to the container env, ~~remove the `onecli-gateway` container skill~~, read the token from `.env`. Minimal change, restores v1's credential model.
> [Verified incorrect 2026-06-04: the `onecli-gateway` container skill was NOT actually removed — `container/skills/onecli-gateway/` is still present and `.env` still has `ONECLI_API_KEY` set, so the install is currently in OneCLI mode (per `src/container-runner.ts:433-441`), contradicting both this gotcha and the loose-end note below. The v1-fallback branch in container-runner.ts (lines 442-451) exists but is dormant.]
- **OneCLI first-admin setup is browser-only.** No CLI command and no API endpoint exists for `signup`; the Postgres rows span `users`, `accounts`, `account_members` plus a hashed API key. NextAuth flow is the only supported path. SSH-tunnel to `127.0.0.1:10254` or skip OneCLI entirely.
- **`getMessage` empty-Message fallback (`proto.Message.create({})`) silently strands recipients.** When recipients send retry receipts because their sender-key state is stale, the bot must return the original Message so Baileys can re-encrypt. The default empty-message stub leaves recipients seeing "Waiting for this message" forever. Wire a real `sentMessageCache` keyed by `key.id`, fall back to nothing only when truly absent.
- **Baileys' `level: 'silent'` logger hides server-side ACK errors that look like success at the Node API layer.** `sock.sendMessage` returned `{ key: { id: ... } }` cleanly, but the message never landed in WhatsApp because the server NACKed with `error="421" addressing_mode="lid"`. The error was logged by Baileys internally — invisible until we bumped the logger to `warn`. Default `silent` setting masks every Baileys server-error class. Keep it at `warn` going forward.
- **In shared-number WhatsApp mode, tap-mentioning your own contact is indistinguishable from someone-else mentioning your operator number.** The #2570 fix had to drop self-tap mentions to stop false-engages, so the operator must type `@Botchikel` literally — never tap-mention. Pair this with `engage_mode='pattern'` + a case-insensitive regex like `@[Bb][Oo][Tt][Cc][Hh][Ii][Kk][Ee][Ll]`; `engage_mode='mention'` (tap-mention only) is unusable in shared-number mode.
- **`bcc08df` (the comprehensive migration commit) bundles installation-specific outputs with bug fixes** — container skills copies, migration doc, deletions of upstream group templates. Cannot be cherry-picked upstream as-is. v1→v2 migration produces untracked files that resist clean separation; expect one chunky commit per migration session.
- **`origin` on a fresh v2 checkout points at canonical upstream (`nanocoai/nanoclaw.git`), not a personal fork.** First `git push` will be denied (no write access) — must create `Ari-CMC/GabAIv2`, rewire `origin` → fork, `upstream` → nanocoai. Auto-mode classifier will block GitHub repo creation unless the exact name + visibility is explicitly authorized.

## Surprises

- **Migrating v1 doesn't carry the v1 service config.** Despite the migration script being "deterministic," it leaves the v1 systemd unit pointing at the old path and creates a v2 unit with a hash suffix (`nanoclaw-v2-9de89ba0`). The plain `nanoclaw` name still resolves to v1.
- **WhatsApp adapter receives `messages.upsert` events for groups it isn't a member of.** Logs show ~2400 `Channel metadata discovered` lines per hour with no corresponding `Message routed`. Baileys floods the adapter with metadata for every group your account knows about, filtered later. This is the dominant log signal on a busy install.
- **Bot-to-group send returning a `key.id` does not mean delivery.** `sendMessage` assigns the id before encryption + transmission. Server ACK is the actual delivery signal, and Baileys' `silent` logger hides the NACK. Returning `key.id` from `sendMessage` is consistent with "stanza was queued for encryption" — not "WhatsApp accepted it."
- **WhatsApp error 421 with `addressing_mode="lid"` means participant-id format mismatch.** v2's `getNormalizedGroupMetadata` translated every LID participant to phone-JID before handing metadata to Baileys' `cachedGroupMetadata` callback. Baileys' encryption code then used `addressingMode="lid"` from the raw metadata but with PN-format participant IDs inside — a hard inconsistency. Fix: branch on `metadata.addressingMode`; if `lid`, leave participants in `@lid` form. (Now in `src/channels/whatsapp.ts`.)
- **Inbound messages from group members reached v2 promptly (~5s), but the post-restart catch-up window for self-inbound stretched to 75 seconds.** Same path, same chat, different latency profile. Baileys re-syncs the keystore + 475-group metadata before flushing buffered self-inbound — group-member inbound goes faster because it doesn't wait on self-sync.
- **`pnpm format:fix` ran on a doc-only commit and rewrote ~150 unrelated TypeScript files** (no semantic changes, just prettier formatting). Pre-commit Husky hook is unconditional — doc commits pay the same cost as code commits. (Already noted in `2026-06-04-postflight-skill-creation.md`; repeated here as it bit again.)

## Mistakes & corrections

- **Assumed:** `systemctl start nanoclaw` would start v2 because v1 was migrated.
  **Reality:** Migration adds v2 as a hash-suffixed unit (`nanoclaw-v2-9de89ba0.service`). The plain `nanoclaw` still resolves to v1 and started it alongside v2. Need to `mask` v1 before any restart.
- **Assumed:** Running `git merge use-native-credential-proxy` would cleanly switch off OneCLI.
  **Reality:** The skill branch references v1 architecture. Compiles fine but does nothing. Manual surgery on `src/container-runner.ts` and `src/config.ts` was needed instead.
- **Assumed:** Returning `key.id` from `sock.sendMessage` proves the message was delivered.
  **Reality:** It proves the message was assigned an id; encryption + transmission happen after that. Only the server ACK (or its absence — see #421/#479) proves delivery.
- **Assumed:** Baileys' empty-Message fallback in `getMessage` was a safe default.
  **Reality:** Without a real `sentMessageCache`, every group send that gets a retry receipt strands recipients indefinitely. The fallback is the bug, not a safety net.
- **Assumed:** v1 had `OPENAI_API_KEY` somewhere — voice-transcription skill was visible in `.claude/skills/`.
  **Reality:** The skill was discovered but never installed. No `transcription.ts`, no `openai` dep, no key in `.env`, vault, shell rc files, or systemd unit. The skill-file presence in `.claude/skills/` doesn't imply install.

## Codebase learnings

- **WhatsApp's `addressingMode` is per-group, not per-account.** Same bot can be in PN-addressed groups and LID-addressed groups concurrently. Any code that normalizes participant IDs across the metadata callback must branch on `metadata.addressingMode`. `src/channels/whatsapp.ts` (`getNormalizedGroupMetadata`).
- **`/workspace/agent` inside the container maps to host `groups/<folder>/`** (e.g. `groups/whatsapp_main/`). Useful for marker-file IPC between host scripts and the in-container agent without going through the DBs.
- **`engage_mode='mention'` requires WhatsApp's tap-mention API, not typed `@name` text.** For typed-mention support, use `engage_mode='pattern'` with a regex (case-insensitive recommended: `@[Bb][Oo][Tt]...`). Mention mode is unusable in shared-number mode anyway because of the #2570 fix.
- **`engage_pattern='.'` matches everything.** It's the "respond to all messages" toggle in pattern mode — typically what you want for personal DM channels but never for groups.
- **The host mounts `container/agent-runner/src/` into the running container at `/app/src` at runtime.** Edits to agent-runner TypeScript are live without rebuilding the image — but only the source, not deps (`bun.lock`). Useful for iterating on MCP tools without container rebuilds.
- **Migration produces a "v1 vs v2 dual install"**: `/home/ubuntu/code/GabAI/` (v1) and `/home/ubuntu/code/GabAIv2/` (v2) sit side-by-side, with their own `data/`, `dist/`, and systemd units. The `bash migrate-v2.sh` script copies forward but never deletes v1.
- **`unknown_sender_policy='public'` only gates whether unknown senders are *allowed in*.** It doesn't control whether the bot replies — `engage_mode` on each wiring does that. Easy to conflate.
- **The default `Self` agent group (and any agent group created by migration) loads its `CLAUDE.local.md` whole — even when 99% of it is v1 boilerplate redundant with v2's compositional fragments.** Trim aggressively post-migration; the only thing typically worth keeping is the agent's identity (~3 lines).

## Workflow learnings

- **For Baileys group-send debugging, the diagnostic chain is: bump logger to `warn` → instrument `sendMessage` with DIAG pre/post → instrument `getMessage` callback → watch for `received error in ack` lines.** Without the logger bump, the most informative errors are invisible. With it, the failure mode (421 vs 479, addressing_mode value, retry-receipt cache misses) is named in the log.
- **`Baileys returns key.id` is not "delivered" — wait for the `recv-ack` log line.** Adding a status-check after send is the only way to distinguish "WhatsApp accepted it" from "Baileys queued it and the server rejected."
- **Marker-file IPC between host and agent is a clean way to ask the agent to arbitrate a fuzzy input.** Used here for the OpenAI-key collection: agent chats with user, judges when the key is "final," writes it to a single-file marker at `/workspace/agent/.openai-key-pending`. Host watcher polls the file. Much more robust than regex-snagging `sk-...` from the inbound DB.
- **When the running `dist/` is stale relative to your edits, the next user test exercises the old code with all the bugs you just fixed.** `pnpm run build && systemctl --user restart nanoclaw-v2-<hash>` between changes — easy to forget when iterating on instrumentation.
- **Bash variable interpolation mangled an inbound DB injection containing `$0.006` and backticks.** Inserting via Node (`pnpm exec tsx -e '...'`) bypasses shell quoting entirely. Use Node for any inserts with dollar-prices, backticks, or special chars.
- **Background bash watcher process won't pick up edits to its script** — bash tokenizes the whole file at start. Edits require killing + restarting the watcher.

## Loose ends

- **`store/auth/` location not added to the migrator's `CHANNEL_AUTH_REGISTRY`.** Every future v1→v2 migration with WhatsApp will hit the same "credentials missing" symptom and require manual auth copy. Fix is one line; punted on at the time.
- ~~**`onecli-gateway` container skill removed locally, but no cleanup PR upstream.** Skill still ships and still tries to reach a non-existent gateway on any install that bypasses OneCLI.~~
> [Verified incorrect 2026-06-04: `container/skills/onecli-gateway/SKILL.md` and `instructions.md` are still present locally. The skill was never actually removed — the install runs with `ONECLI_API_KEY` set in `.env`, so it's currently using the OneCLI path (per `src/container-runner.ts:433`), not the native fallback the postflight claimed it switched to.]
- **Migration commit `bcc08df` not cherry-pickable.** Mixes migration outputs with the three bug fixes (#2499, #2569, #2570). Future-Ari may want to extract just the fixes for an upstream PR, but the dependency graph is tangled.
- **Voice-transcription skill: code wired, key collection in flight at session end.** Watcher polling for marker file; agent instructed; no end-to-end voice-note test run yet because the OpenAI key hadn't been provided.
- **Bot's outbound to LID groups now works for newly-joined sessions, but the lingering `smax-invalid (479)` warnings indicate some group members still have stale 1:1 Signal sessions with the bot's pre-pair identity.** Those members will need either a re-pair-side recovery or to have the bot send them a fresh session message. Not blocking; documented as a known partial state.
- **Migration doc `docs/migration-2026-05-28.md` written but not promoted to `docs/migration-dev.md` or referenced from CLAUDE.md.** Standalone artifact.

## New findings (not in prior postflights)

- **The whole "two systemd units coexist; plain `nanoclaw` starts v1" gotcha** — not in any prior. Prior postflights all live in v2 with v1 already retired; they don't surface the migration-window dual-install problem.
- **WhatsApp `addressingMode='lid'` + participant-id format mismatch → server error 421** — not in any prior. The fix in `src/channels/whatsapp.ts` is now load-bearing and worth promoting.
- **`shouldReconnect` else-branch wipes auth on graceful shutdown** — not in any prior. This is a behavioral bug, fixed in `7c11f9c`; the lesson "never default-wipe in a recovery branch" is generalizable.
- **Baileys `level: 'silent'` hides server NACKs that look like success at the Node layer** — not in any prior. The default logger is misleading; bump to `warn` permanently.
- **`getMessage` empty-Message fallback strands recipients** — not in any prior. The lesson: any "retry the original" callback must have a real cache; an empty stub is worse than nothing because it acknowledges the retry without honoring it.
- **`use-native-credential-proxy` skill branch references v1 architecture** — not in any prior. Skill branches age; merging blindly is unsafe.
- **OneCLI first-admin setup is browser-only; replicating in Postgres is fragile** — not in any prior. Extends `2026-06-04-run-gabai-skill.md`'s mention of OneCLI but specifically calls out that the signup flow is the dead-end.
- **`engage_pattern='.'` is the "respond to everything" toggle and conflict-prone in groups** — not in any prior, but related to the `2026-06-04-run-gabai-skill.md` note about engage patterns. Promoting "default new wirings to `mention`" came out of this session and is captured in `MEMORY.md`.
- **`/workspace/agent` ↔ `groups/<folder>/` host mapping is a clean marker-file IPC channel** — not in any prior. Useful pattern for any host-script ↔ agent coordination outside the message DBs.
- **The host mounts `container/agent-runner/src/` live into containers; edits don't require image rebuild** — not in any prior. Important for understanding when `./container/build.sh` is actually necessary vs. when a simple restart suffices.
- **Migrator's `CHANNEL_AUTH_REGISTRY` missed v1's actual WhatsApp path (`store/auth/`)** — not in any prior. Specific bug in the migration script that future migrations will rediscover.

Already covered by priors (not repeated above):

- `pnpm format:fix` mass-rewrite on every commit — covered by `2026-06-04-postflight-skill-creation.md`.
- `origin` on a fresh checkout points at upstream and needs fork rewiring — covered by `2026-06-04-postflight-skill-creation.md` for GabAIv2 and `2026-06-04-fix-plugin-root-hook.md` for GabAIskills; this session confirms the same pattern at v2 install time.
- Auto-mode classifier blocks GitHub repo creation absent explicit name+visibility — same shape as `2026-06-04-fix-plugin-root-hook.md`'s "auto-mode blocked chained git fetch+push."
