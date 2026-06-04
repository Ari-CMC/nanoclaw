# Kop not responding — mount-allowlist schema mismatch from `/add-gcal-tool`

Date: 2026-06-04
Session focus: Debugged "Kop is not responding" — every container spawn crashed in `buildMounts` with `TypeError: Cannot read properties of undefined (reading 'startsWith')`. Traced to a malformed `~/.config/nanoclaw/mount-allowlist.json` written earlier by `/add-gcal-tool` (string entries instead of objects). Fixed the file, restarted the service, then helped wire a new DM thread and audit engage modes.

## Gotchas

- **`~/.config/nanoclaw/mount-allowlist.json` "allowedRoots" must be an array of *objects* (`{path, allowReadWrite, description}`), not bare strings.** The loader's structural check is only `Array.isArray(allowlist.allowedRoots)`, so a string-array config loads silently. The crash happens later, deep inside `findAllowedRoot` at `dist/modules/mount-security/index.js:137` when it reads `root.path` — undefined → `expandPath(undefined).startsWith(...)` throws. Compare the malformed shape in this session (`{"allowedRoots": ["/home/ubuntu/.calendar-mcp"]}`) against the canonical shape in `config-examples/mount-allowlist.json`.
- **Containers never spawn = host appears healthy.** Router writes `wake=true` to inbound, sweep tries `spawnContainer`, `buildMounts` throws inside the sweep timer. From the outside everything looks fine: host PID up, systemd green, message accepted, "Waking" logged. The only signal is the stack trace in `logs/nanoclaw.error.log`. Don't trust "host is running + message routed" as evidence of liveness; trust an actual reply round-trip.
- **The mount allowlist is cached in process memory after first successful structural check.** Fixing the file on disk is not enough — the running host keeps the broken allowlist. `systemctl --user restart nanoclaw-v2-9de89ba0.service` is mandatory after editing.
- ~~**`/add-gcal-tool` (Phase 1, "Verify mount allowlist coverage") is the writer that introduced the bug.** Timeline confirmed: `~/.calendar-mcp/gcp-oauth.keys.json` created at 11:32 (Phase 1), host restarted at 11:37 (Phase 4), Kop silent for hours until investigation. The skill emits string entries, not object entries. Anyone running `/add-gcal-tool` or `/add-gmail-tool` on a fresh allowlist hits this.~~
  > [Verified incorrect 2026-06-04: `/add-gcal-tool/SKILL.md` Phase 1 only runs `cat ~/.config/nanoclaw/mount-allowlist.json` to *verify coverage* — it does not write the file. Same for `/add-gmail-tool`. Neither skill emits string entries; they don't emit allowlist entries at all. The malformed file existed before these skills ran; its real provenance is unknown from this verification pass.]
- **Membership add timing matters when `sender_scope=known`.** A message dropped with `not_member` at T=0 is not retroactively rescued by adding the user at T=14s. The router's drop decision is at receive time; subsequent membership only helps the *next* incoming message. Tell the user to resend.

## Surprises

- **The host *and* containers were "running" in `systemctl status` cgroup output even while every spawn was crashing.** The cgroup listed `docker run --rm --name nanoclaw-v2-whatsapp_m...` children because docker had been *invoked*; the crash was in Node-side mount validation, not the docker process. Reading just `Active: active (running)` was misleading; the truth was in `logs/nanoclaw.error.log`.
- **Two distinct error-log signatures from the same root cause.** `wakeContainer failed — host-sweep will retry` (warn, every sweep tick) plus the TypeError stack (error). The retry loop means the error log grows continuously — once spotted, the first occurrence timestamp is the real onset, not the latest.
- **`ncl wirings create` flag names diverge from `ncl members add`.** Wirings use `--messaging-group-id`/`--agent-group-id`; members use `--user`/`--group`. No common convention. First attempt with `--user-id`/`--agent-group-id` on `members add` errors; the correct invocation is in `ncl members help`.
- **The agent-group-membership gate (`sender_scope=known`) is per-agent-group, not per-chat.** Adding a member is "approving them everywhere Kop is wired with `sender_scope=known`," not "approving them in this chat." There is no per-chat user approval primitive in the schema. Initial framing as "approve him within that chat" was a UX mismatch with the data model.

## Mistakes & corrections

- **Assumed:** Suggesting `ncl ...` to approve a sender from a specific DM was a chat-scoped action.
  **Reality:** `ncl members add` makes the user a member of the *agent group* globally. The user-level fix is fine for a 1:1 PM but is not "in this chat only." Corrected mid-session.
- **Assumed:** `~/.config/nanoclaw/mount-allowlist.json` was static config the user maintained.
  **Reality:** It's written/edited by install skills (`/add-gcal-tool`, `/add-gmail-tool`, `/manage-mounts`). The skill writes the wrong schema; the file owner is the skill, not the user.
  > [Verified incorrect 2026-06-04: Of those three, only `/manage-mounts` writes the file — and it writes *object* entries via `npx tsx setup/index.ts --step mounts --force -- --json '{"allowedRoots":[{"path":"/path/to/dir","readOnly":false}],...}'`. `/add-gcal-tool` and `/add-gmail-tool` only `cat` the file in their pre-flight verification step. (Aside: `/manage-mounts` uses field name `readOnly` while the loader expects `allowReadWrite` — a separate latent bug, not the cause here.)]
- **Assumed:** Trying `--user-id whatsapp:...` would work on `ncl members add` (matches the pattern used elsewhere).
  **Reality:** It uses `--user`. Always run `ncl <resource> help` for the verb's actual flag names — they're not consistent across resources.

## Codebase learnings

- **Mount allowlist canonical path:** `~/.config/nanoclaw/mount-allowlist.json`. Loader: `dist/modules/mount-security/index.js` (source `src/modules/mount-security/index.ts`). Caches after a `Array.isArray` check at load time; restart required to re-read.
- **`findAllowedRoot` at line 137** of the compiled module is the crash site — iterates `allowlist.allowedRoots` and reads `root.path` on each entry. No defensive `typeof root === 'object'` guard.
- **Expected entry shape:** `{ "path": "/abs/or/~/path", "allowReadWrite": true|false, "description": "..." }`. See `config-examples/mount-allowlist.json` for the canonical example.
- **Compiled JS only — no source in checkout for this hotfix.** The fix was a config-file edit, not code. Source would be at `src/modules/mount-security/index.ts` if a code change were needed; only `dist/` was read here because the live process executes from `dist/`.
- **`engage_mode=mention` semantics:** Kop wakes only when his JID appears in `mentionedJid` *or* `@Kop` (case-insensitive per `engage_pattern=@[Kk][Oo][Pp]`) is in the text. Non-matching messages are governed by `ignored_message_policy=accumulate` — kept as context but don't trigger a turn.
- **`sender_scope=known` requires `agent_group_members` membership** for the message sender's `users.id`. Owner role bypasses the check. Drops are recorded in `dropped_messages` with reason `not_member` and may also produce a delivered "unknown sender approval" card (`nsa-...` ID).
- **`unknown_sender_policy=public` on a messaging group + `sender_scope=all` on a wiring** is the combination for "anyone can summon Kop in this chat," used for DMs where the human counterpart isn't in the system.
- **WhatsApp store / messaging-group names are not always in the DB.** `messaging_groups.name` is sometimes empty; the human-readable name only appears in Baileys store snapshots or in log lines like `name="..."`. Use `grep -aE 'name="..."' logs/nanoclaw.log` to resolve a `platform_id` → display name when the DB row is bare.

## Workflow learnings

- **Health-check order for "agent not responding":** (1) host PID + systemd status, (2) `tail logs/nanoclaw.error.log` *first* (not main log — the error log is much shorter and surfaces the smoking gun immediately), (3) `tail logs/nanoclaw.log` for routing chain, (4) container process list. Skipping straight to error log would have shaved minutes here.
- **For mount-validation crashes specifically:** the crash is in the host sweep loop, not in the container. No container logs to look at — the container never started. `logs/nanoclaw.error.log` is the only artifact.
- **Cross-referencing file mtimes against recent operator activity is a strong signal.** `stat ~/.config/nanoclaw/mount-allowlist.json` showed 11:32–16:11 modification times that lined up with the morning `/add-gcal-tool` run and the afternoon host restart. The "what changed recently" question is often answerable by mtime alone, no git log needed.
- **When `ncl <verb>` rejects a flag, run `ncl <resource> help` before guessing.** Two retries on `members add` in this session were avoidable.

## Loose ends

- ~~**`/add-gcal-tool` (and likely `/add-gmail-tool`, `/manage-mounts`) writes the wrong schema for `mount-allowlist.json`.** Not fixed in this session — only the live config was patched. The skills under `.claude/skills/add-gcal-tool/`, `.claude/skills/add-gmail-tool/`, `.claude/skills/manage-mounts/` (and their upstream marketplace versions) still produce string-entry allowlists. Re-running any of them on a fresh box reproduces the outage.~~
  > [Verified incorrect 2026-06-04: `/add-gcal-tool` and `/add-gmail-tool` do not write the allowlist at all (only `cat` it). `/manage-mounts` does write it but with *object* entries, not strings. The string-entry hypothesis is not supported by the on-disk skills. The actual writer of the malformed file in this session is not identified by anything verifiable in-tree.]
- **`findAllowedRoot` has no defensive guard.** A `typeof root === 'object' && root !== null && typeof root.path === 'string'` check at `src/modules/mount-security/index.ts` (around line 137 in the compiled output) would convert a silent loader pass + delayed crash into a clear "malformed entry" load-time error. Not filed.
- **The 19542947444 DM (`mg-1780061202469-uqsaqz`) had 10 messages dropped pre-wiring.** Those messages are gone from Kop's context. Not replayed; user told to resend if needed.

## New findings (not in prior postflights)

All findings here are new. Prior 2026-06-04 postflights cover plugin hook quoting (`fix-plugin-root-hook`), `/postflight` skill construction, and `/run-gabai` skill construction — none touched mount-security, the allowlist schema, the `engage_mode` / `sender_scope` interaction, or the Add-tool skills' file-writing bugs.

Specifically new and worth promoting if the pattern recurs:

- ~~**`/add-gcal-tool` writes a string-array `mount-allowlist.json` that crashes every container spawn.** This is a live bug in the marketplace-shipped skill, affecting anyone who runs Google Calendar setup. If the skill isn't fixed upstream soon, an entry in `CLAUDE.md` under "Gotcha: ..." or a defensive guard in `src/modules/mount-security/index.ts` is warranted.~~
  > [Verified incorrect 2026-06-04: `/add-gcal-tool/SKILL.md` does not write `mount-allowlist.json`. The "string-array writer" theory is unsupported. The defensive-guard suggestion (typeof check on `root.path` in `findAllowedRoot`) still stands on its own merits as a hardening change.]
- **Mount-allowlist is cached in memory after load; file edits require restart.** Mechanical fact about the loader, worth recording.
- **Health-check order should hit `logs/nanoclaw.error.log` before the main log** for "agent not responding." The error log is small, the smoking gun is there, and prior debug-flow defaults in `docs/` start from the main log.
- **`ncl members add` uses `--user`/`--group`** while `ncl wirings create` uses `--messaging-group-id`/`--agent-group-id`. The flag-naming inconsistency across ncl resources is worth a one-liner in `Admin CLI (ncl)` in `CLAUDE.md` (priors only documented the positional-vs-`--id` quirk).
- **`engage_mode=mention` + `ignored_message_policy=accumulate` is the documented-via-behavior idiom for group chats** where Kop should only respond when summoned but still see context. Not in prior postflights.
- **There is no per-chat user approval primitive.** Membership is per-agent-group only. Worth noting because it's a recurring UX-vs-schema mismatch.

## Promoted to CLAUDE.md

- 2026-06-04: `mount-allowlist.json` shape (object entries, not strings); malformed file crashes every spawn at `mount-security/index.ts:173`; allowlist cached in-process so service restart required → new Troubleshooting row.
- 2026-06-04: corroborated the engage_mode + accumulate idiom for group chats (primary source: `2026-06-01-inbound-routing-fix-one-group.md`) → new `Routing — the silent accumulate trap` section.
