# AIFS WhatsApp group not getting Kop responses (+ model bump, reactions/gcal triage)

Date: 2026-06-01
Session focus: Root-caused AIFS group's silent Kop (stale `@Botchikel` engage_pattern on one wiring), changed model from Sonnet 4.6 → Opus 4.7 → Opus 4.8, evaluated `gabai-core:add-reactions` (deferred — kitchen-sink branch), explained `/add-gcal-tool` vs `/add-google-workspace`, and discovered OneCLI is installed-but-not-initialized on this host.

## Gotchas

- **`Message routed … wake=false` in `logs/nanoclaw.log` is the post-fan-out engage-pattern miss.** The router still emits a "Message routed" log line for messages that match a wiring's `messaging_group_id` but fail the wiring's `engage_pattern`. `wake=false` means "no agent woken" — the symptom for a wiring whose engage_pattern doesn't match the bot's current name. Compare side-by-side: working group line had `wake=true`, AIFS group line had `wake=false`. Both `engage_mode="pattern"`. (`logs/nanoclaw.log` 22:03:36 vs 21:22:43.)
- **`ncl wirings list --json` is the only way to enumerate engage_patterns across all wirings.** No `--filter` flag for a regex search by pattern value. Pipe through `python3 -c "import json,sys; d=json.load(sys.stdin); ..."` to scan; see line 120 of the session for the exact one-liner. Useful any time a name change leaves stale patterns behind.
- **`ncl groups config get <id>` returning `"model": null` does NOT mean "agent has no model";** it means "agent inherits Claude Code's default" — which is currently `claude-sonnet-4-6` (confirmed from the most recent session JSONL under `data/v2-sessions/<group>/.claude-shared/projects/-workspace-agent/<uuid>.jsonl`'s `"model":"..."` field). `null` is silent inheritance.
- **`claude-opus-4-8` is a real model as of 2026-06-01** even though my knowledge cutoff (Jan 2026) doesn't list it. Setting it via `ncl groups config update --id … --model claude-opus-4-8` succeeded and the next API response in the session JSONL came back as `"model":"claude-opus-4-8"`. Don't refuse to set a model name on the basis of training-data cutoff — verify by setting it and watching the session JSONL.
- **Agents are unreliable narrators about their own config.** After setting model to `claude-opus-4-8`, Kop's reply claimed `model=null/default`. The DB had it set explicitly. Verify model claims against `ncl groups config get` and the session JSONL `"model":"..."` field, not against what the agent says.

## Surprises

- **`ChabadLabs/GabAI`'s `skill/reactions` branch is a kitchen-sink integration branch, not a clean skill branch.** Diff to local main: **63 files / +10,578 lines**, bundling qmd, ollama, emacs, credential-proxy etc. alongside reactions. The actual reactions feature is one commit (`11acd5c skill/reactions: emoji status reactions for message lifecycle`, ~1.4K lines). A bare `git merge chabadlabs/skill/reactions` on Ari's main would have absorbed all the extra changes silently. The `gabai-core:add-reactions` SKILL.md docs the merge without warning about this.
- **`/add-gcal-tool` is already in the local repo (`.claude/skills/add-gcal-tool/`) — no install merge needed**, just invoke the skill. It's complementary to `gabai-core:add-google-workspace` (Calendar via MCP container server) not redundant (which covers Drive/Docs/Sheets/Slides/Contacts via `gws` CLI). Both can coexist.
- **OneCLI is installed on this host but never initialized for host use.** Daemon listens on `172.17.0.1:10254` (Docker bridge), Postgres backend running (`onecli-postgres-1`), but `~/.config/onecli/` does not exist — no client auth, no vault populated. The running nanoclaw host logs `Anthropic credentials passed via env (native mode)`, so OneCLI is sitting unused. Required if/when `/add-gcal-tool` runs (gcal needs OneCLI-managed OAuth).

## Mistakes & corrections

- **Assumed:** `ncl wirings update <id> --engage-pattern …` (positional id) would work.
  **Reality:** Same positional-id quirk as other verbs — `ncl` concatenates the id into the verb name and reports `no command "wirings-update-7eabafae-…"`. Use `--id`. (Independently rediscovered here on 2026-06-01; the `/run-gabai` postflight from 2026-06-04 documents it for `groups`.)
- **Assumed:** `claude-opus-4-8` doesn't exist and the next API call would fail.
  **Reality:** It does exist; session JSONL came back fine. Knowledge-cutoff bias — don't refuse silently-valid actions on that basis when verification takes one round-trip.
- **Assumed early:** "Message routed" appearing in logs means the agent was woken.
  **Reality:** "Message routed" is emitted regardless; the `wake=` field on the same line tells the truth. Look for `wake=true` specifically.

## Codebase learnings

- **Two-gate engage check.** Mention/router gate runs first (uses `messaging_group_id`-level rules), and *if it passes*, the per-wiring `engage_pattern` is then evaluated. A message can route to a session and still not wake the agent if the engage_pattern doesn't match the text. Combination of the two gates: stale engage_pattern → message visible in router logs but agent stays asleep.
- **`engage_pattern` is read from the DB per-message — no container restart needed after an update.** Confirmed: after the AIFS wiring was updated to `@[Kk][Oo][Pp]`, the next `@Kop` message in the group woke the agent without a restart.
- **The default install's three baseline wirings all use `engage_pattern = '.'`** (always-on for that messaging group). The two `@[Kk][Oo][Pp]` patterns are the user-added WhatsApp group wirings. The lone outlier was AIFS's `@[Bb][Oo][Tt][Cc][Hh][Ii][Cc]?[Kk][Ee][Ll]` — a fossil from the agent's previous name "Botchikel"/"Botchickel". Renaming an agent does NOT rewrite engage_patterns across existing wirings — those must be hand-updated.
- **Session JSONL location for verifying actual model in use:** `data/v2-sessions/<agent-group>/.claude-shared/projects/-workspace-agent/<uuid>.jsonl`. Sort by mtime to find the latest, then `grep -oE '"model":"[^"]+"' <file> | sort -u`. This is ground truth for "what model is the container actually talking to?"
- **OneCLI runs as `docker compose` stack at `~/.onecli/`** (compose file + Postgres container `onecli-postgres-1` + app container `onecli`). Host-side init is separate from daemon-running — daemon being up is necessary but not sufficient.

## Workflow learnings

- **For "bot stopped responding" reports, the right first probe is `ncl wirings list --messaging-group <id> --json` for the affected group.** It shows engage_mode and engage_pattern at a glance — both required to wake an agent. Skipping straight to logs/sessions wastes time when the issue is a per-wiring config.
- **When evaluating a "skill install" that merges a remote branch, always check `git diff --stat <local>...<remote>` first.** A skill labeled "add reactions" can ship 63 files of unrelated changes. Look for: (a) commit count on the branch (`git log --oneline local..remote`), (b) whether the feature is one commit or many, and (c) whether the feature commit can be cherry-picked instead of merging the branch.
- **Refusing to act on a knowledge-cutoff hunch costs little (one verification round-trip), but accepting the wrong answer to be safe costs the user.** When the user names a model/version newer than your cutoff, set it and verify, don't preemptively refuse.

## Loose ends

- **Reactions feature not installed.** User said "leave it" after seeing the kitchen-sink diff. The cherry-pick path (`git cherry-pick 11acd5c`) was identified but not exercised; conflicts against `src/channels/whatsapp.ts` (voice transcription, mention detection) and `src/index.ts` (mnemon hooks) are likely.
- **`chabadlabs` git remote remains added** (`https://github.com/ChabadLabs/GabAI.git`). User said "leave it" — no immediate consequence, but plugin-update flows pulling from `chabadlabs` is now possible.
- **`/add-gcal-tool` install was attempted but blocked on (a) OneCLI not initialized and (b) `~/.config/nanoclaw/mount-allowlist.json` having empty `allowedRoots`.** Session ended mid-investigation of the OneCLI initialization state — see transcript at line ~386 onward.
- **OneCLI Postgres has zero users.** Daemon is running but the vault is empty / unprovisioned. Initialization (e.g. `/init-onecli`) was identified but not invoked.

## New findings (not in prior postflights)

- **`wake=false` in router log lines as the diagnostic signal for engage_pattern miss** — not in any prior postflight; concrete diagnostic line worth surfacing whenever a "bot didn't respond" report comes in.
- **`engage_pattern` is read per-message; no container restart after update** — invariant, not previously documented.
- **`claude-opus-4-8` exists despite Jan 2026 training cutoff; verify-via-JSONL** — workflow note, not previously recorded.
- **Agents hallucinate their own `model` config field** — first observation of this specific introspection failure pattern in postflights. (`/run-gabai`'s postflight notes agent-name memory drift, but not config self-reports.)
- **`ChabadLabs/GabAI`'s `skill/*` branches can be integration branches, not clean skill branches** — `skill/reactions` is 63 files / +10K lines including unrelated upstream merges. Future `gabai-core:add-*` skills that merge a branch need a pre-merge `git diff --stat` check. Not previously documented.
- **Session JSONL path for ground-truth model verification** (`data/v2-sessions/<group>/.claude-shared/projects/-workspace-agent/<uuid>.jsonl`) — file:line pattern not in prior postflights.
- **OneCLI daemon-up-but-vault-empty is a real on-host state.** Daemon Postgres running, no `~/.config/onecli/`, host in native credential mode. Affects every "install a tool that needs OneCLI" workflow on this box. Not previously documented.

**Overlaps with sibling postflight `2026-06-01-inbound-routing-fix-one-group.md` (concurrently written):**

- The AIFS stale engage_pattern root cause itself, the `ncl wirings update --id` positional-vs-flag quirk, and the agent-rename-leaves-stale-patterns invariant. If the sibling captures those, this postflight's first half is mostly cross-reference; the value here is the downstream stretch (model bump, reactions/gcal triage, OneCLI state).

## Promoted to CLAUDE.md

- 2026-06-04: corroborated the engage_mode + accumulate trap (primary source: `2026-06-01-inbound-routing-fix-one-group.md`) → new `Routing — the silent accumulate trap` section.
