# Batch postflighting + verification + ingest of 2 weeks of past sessions

Date: 2026-06-04
Session focus: Ran `/postflight` retroactively against 20 past sessions (2026-05-21 → 06-04) from both `~/.claude/projects/-home-ubuntu/` and the GabAIv2 project, dispatched 9 verifier subagents in parallel to cross-check claims against the current code (sessions run at `~/` had no CLAUDE.md context, so claims were necessarily suspect), updated stale memory, ran `/ingest-learnings` to promote 4 findings into CLAUDE.md, then committed + pushed.

## Gotchas

- **HEAD-of-main can move during a long session and Edit tool won't tell you.** Mid-session, commit `13da69d` landed (parallel session pushed `/ingest-learnings` work from 6d9e6d36). My subsequent Edit operations on `CLAUDE.md` applied against the stale read I'd cached. Result at commit time: a working tree that would have *reverted* the STOP banner, CJK section, macOS launchd snippet, and `127.0.0.1` references. The give-away was `git diff --stat HEAD` showing **41 deletions** for what should have been an additions-only change. Recovery: `git checkout HEAD -- CLAUDE.md` + re-apply the intended 4 promotions cleanly. **Run `git diff --stat HEAD` *before* `git add`** in any session that's been running long enough for a sibling to push.
- **Subagent verifiers are good at mechanical claims, weak at causal attribution.** The `2026-06-04-kop-not-responding-jun4` postflight pinned a malformed `mount-allowlist.json` on `/add-gcal-tool`. The verifier confirmed every mechanical claim (crash site at `src/modules/mount-security/index.ts:173`, in-process cache, etc.) but found that *none* of the on-disk skills actually write string-array entries. Source of the bad file is unknown — could be an older skill version, a hand-edit, or migration artifact. Lesson: when a postflight attributes a bug to a specific component, verify the component actually produces the failing input shape, not just that the failure shape causes the crash.
- **AskUserQuestion `multiSelect` has a 4-option ceiling.** I had 5 promotion candidates from `/ingest-learnings` and had to drop one to fit. Worth knowing before drafting.
- **The Edit tool's "you must Read first" check is per-session.** I read several postflight files via `tail` in Bash to inspect their tails, then tried to Edit them — got `File has not been read yet`. The Read tool tracks file state independently of Bash output. Workaround: do a `Read` (even a tiny offset/limit slice) to register the file with the Edit tracker.
- **System-reminder mid-stream notifications about CLAUDE.md modification are easy to miss as actionable.** I got a `Note: /home/ubuntu/code/GabAIv2/CLAUDE.md was modified, either by the user or by a linter. This change was intentional...` reminder. The "intentional" framing made me skip rechecking the file. That's where the HEAD-drift snuck in — the modification was actually the parallel commit's diff being made visible, not a benign linter touch.

## Surprises

- **Postflights written by ~/-cwd sessions (no CLAUDE.md context) were mostly accurate.** I primed verifier subagents to be "skeptical" of those postflights; the verdict came back overwhelmingly "mostly accurate" or "substantively accurate" for all of them. Even `2026-05-28-kop-mention-in-groups` (deepest into v2 internals) had every symbol verified — just line-number drift after subsequent commits. The session agents apparently grounded themselves with `grep`/`Read` from outside the repo rather than hallucinating.
- **`claude-opus-4-8` is a real Anthropic model string with real API response signatures.** Verifier found base64-encoded `claude-opus-4-8` in actual response metadata inside `data/v2-sessions/*/.claude-shared/projects/*/*.jsonl`. Postdates my training cutoff. Already covered by `feedback_web_search_before_pushback.md` memory, but now with concrete artifact evidence.
- **`docs/postflights/CLAUDE.md`'s strike-through-with-supersession-note convention generalized well to "verifier finds claim wrong"**, not just "later session finds claim wrong." Verifier subagents naturally used `~~strike~~` + `> [Verified incorrect 2026-06-04: ...]` annotations from a single-paragraph instruction. The convention is robust.
- **My own session-start memory's `project_install.md` claim was stale within ~7 days.** Said "v2 install bypasses OneCLI; credentials flow .env → container env" — but verification (`onecli` binary present, daemon listening on `172.17.0.1:10254`, `ONECLI_API_KEY` set, `container-runner.ts:432` flips into gateway mode) showed OneCLI is fully active. The bypass had been reverted between the memory's authoring and this session.

## Mistakes & corrections

- **Assumed:** `git status` plus working-tree edits would map cleanly to my session's intended diff at commit time.
  **Reality:** A parallel session pushed mid-session. The right discipline is to `git diff --stat HEAD` and read for unexpected line counts *before* `git add`.
- **Assumed:** The postflight's causal claim ("`/add-gcal-tool` wrote the bad allowlist") was reliable because the rest of the postflight was mechanically correct.
  **Reality:** Mechanical accuracy of a bug postflight doesn't propagate to its *attribution*. Verifier independently checked the named skill's actual write paths and found the attribution unsupported. Apply the same "verify causal claims" pass to your own postflights.
- **Assumed:** Memory describing infrastructure state (OneCLI on/off) was still accurate enough to drive an update.
  **Reality:** The state had reverted in the days since the memory was written. The mid-session `feedback_verify_memory_file.md` memory the user added captures this rule going forward.

## Codebase learnings

- **The "Promoted to CLAUDE.md" footer convention is self-documenting** — `2026-06-04-postflight-skill-creation.md` and `2026-06-04-run-gabai-skill.md` already had footers from a prior `/ingest-learnings`, which is how I knew that round had promoted `ncl` flag conventions, dual sockets, smoke surface, and `format:fix`. Future `/ingest-learnings` runs can identify already-promoted findings without re-reading CLAUDE.md.
- **Several uncommitted CLAUDE.md improvements landed via 13da69d that aren't in any postflight footer** — the `127.0.0.1` references, the `(systemd)` qualifier in Service management, the dropping of `Apple containers` mentions in `src/container-runtime.ts`'s description. They came from `/ingest-learnings` of the earlier `/run-gabai`-skill session's findings (the run-gabai postflight does have `## Promoted to CLAUDE.md` listing 3 entries, but other diff-noise rode along). Lesson: `/ingest-learnings` commits sometimes carry adjacent edits beyond the listed promotions.

## Workflow learnings

- **Dispatch one verifier subagent per artifact, not one for all.** Nine parallel verifier subagents each had ~6 KB of postflight to focus on and could do deep verification. A single agent on all nine would have been hopeless.
- **In each verifier prompt, list "Particularly worth verifying for this one"** — specific anchor claims to drill into. Keeps the agent from doing exhaustive line-by-line audits of routine claims.
- **For retroactive postflights from JSONL transcripts, give the subagent a Python filter snippet** that extracts `type:user`/`type:assistant` text and skips `tool_result`/system-bookkeeping rows. JSONL files are 100KB-3.5MB; the Read tool can't slurp them whole, and reading raw JSON-per-line is wasteful. The filter pattern (with the `[USER N]`/`[ASST N]` format) makes the conversation skeleton readable in one Bash output.
- **Pre-allocate slugs in the dispatch table when batch-postflighting.** Same-date sessions need distinct slugs (2026-05-28 had 4 sessions, 2026-06-01 had 3). Hand each subagent its slug rather than letting them pick to avoid collisions.
- **`git diff --stat HEAD` before staging** is the cheap pre-commit save. Read the line-count deltas, not just file names. A `-41` for a doc-only change is a smoking gun.

## Loose ends

- **Two pre-existing CLAUDE.md currency issues** flagged by `claude-md-improver` were left untouched because they're outside `/ingest-learnings` scope:
  - Line 256 `systemctl --user start nanoclaw` will fail on this install (unit is `nanoclaw-v2-<hash>`; base name is masked). Source: `2026-06-04-run-gabai-skill.md`.
  - OneCLI section opening line says "Secrets are injected... none are passed in env vars" — but `container-runner.ts:432-454` has a fallback that does pass env vars when `ONECLI_API_KEY` is unset. Source: `2026-05-28-v1-to-v2-migration.md`.
- **`container/Dockerfile` is uncommitted** (`@cocal/google-calendar-mcp@2.6.1` install line, from a sibling session's `/add-gcal-tool` work). Deliberately not included in this commit since it's not this session's scope; user can decide separately.
- **The `feedback_verify_memory_file.md` memory** got added by the user mid-session in response to my project_install update workflow. Noted, no action needed.
- **Postflight strike-throughs**: 5 of the 9 verified postflights have `~~struck~~` text with `[Verified incorrect 2026-06-04: ...]` notes. They're committed; future `/ingest-learnings` runs should treat the strike-throughs as authoritative when picking promotable findings.

## New findings (not in prior postflights)

- **HEAD-drift during a long session can silently invert your diff** — not covered by any prior. The closest prior is `2026-06-04-postflight-skill-creation.md`'s "renumbering breaks cross-refs" gotcha (workflow rule about post-edit consistency), but that's about the same file's internal consistency, not vs HEAD.
- **Subagent confidence ≠ correctness for causal attribution** — extends `2026-06-01-workspace-attachments-dir.md`'s "confabulating-agent diagnostic protocol" finding (which was about a *different* agent confabulating a diagnosis in production). This finding is about *verifier* subagents in batch verification confidently misattributing a bug to a specific upstream cause.
- **AskUserQuestion `multiSelect` 4-option ceiling** — not covered. Small but actionable.
- **Edit tool's per-session Read tracking is independent of Bash output** — not covered. Workflow rule.
- **`git diff --stat HEAD` before `git add` as the cheap pre-commit save** — not covered. Workflow rule.
- **Dispatch-one-verifier-per-artifact + brief-with-suspects pattern** for batch verification work — not covered. Workflow rule applicable to any future batch audit.
- **Retroactive postflight workflow** (JSONL filter snippet, slug pre-allocation, GabAIv2 docs/postflights/ as the always-target regardless of source session cwd) — not covered. Worth recording if anyone batches-postflights again.

Already covered by priors (intentionally not repeated above):

- `claude-opus-4-8` postdates the harness cutoff — already in `2026-06-01-aifs-whatsapp-group-debug.md` (verified there with the same JSONL evidence).
- `pnpm format:fix` runs on every commit regardless of staged files — already in `2026-06-04-postflight-skill-creation.md` and `2026-06-04-run-gabai-skill.md`.
- Memory describing mutable state can drift — implicit in the new `feedback_verify_memory_file.md` user-memory; no prior postflight covers it.
