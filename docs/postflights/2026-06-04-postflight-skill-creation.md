# Creating the /postflight skill

Date: 2026-06-04
Session focus: Built the `/postflight` slash command from scratch, added a verification-before-completion + loose-ends step, wrote the `docs/postflights/CLAUDE.md` convention doc, then tested the skill end-to-end on this same session.

## Gotchas

- **Renumbering steps in a numbered procedure silently breaks internal cross-references.** After inserting two new steps into `.claude/skills/postflight/SKILL.md`, the line "scan the prior postflights you read in step 2" was wrong (it had become step 4). Caught only by re-reading the whole file post-edit. After any insertion into a numbered procedure, grep the file for `step \d` and fix every reference.
- **Iterating a content directory will slurp sibling meta-files.** Step 4 of the skill originally said "read every file in `docs/postflights/`" — that would have included the `CLAUDE.md` written two messages later and contaminated the "new findings" cross-check. Always filter by filename convention (regex on the date prefix) from the start, not as a fix-up.

## Surprises

- **The `Skill` tool returns skill content as a user-role message.** Loaded skill instructions arrive as conversational context, not a system inject. You respond to them like a directive in the transcript.
- **The pre-commit hook (`pnpm format:fix`) runs prettier over `src/**/*.ts` regardless of what's staged.** A two-file markdown commit outside `src/` still triggered the full sweep (~150 files, all "unchanged"). Doc-only commits still pay this cost.

## Mistakes & corrections

- **Assumed:** `~/.claude/skills/` was the right install location for a personal-workflow skill.
  **Reality:** On this machine `~/.claude/skills/` doesn't exist; skills live under the project's `.claude/skills/`. The new skill registered (appeared in the slash-command list in the next system-reminder) only after being written there.
- **Assumed:** `superpowers:writing-skills`' "Iron Law" of TDD-for-skills (baseline pressure-test with a subagent before writing) applies to every skill.
  **Reality:** For a personal-workflow technique skill in auto mode, the operator wants the skill shipped and will iterate. Skipped baseline testing deliberately. The Iron Law as written doesn't distinguish discipline-enforcing skills from technique skills.

## Codebase learnings

- Skills in this project live at `.claude/skills/<name>/SKILL.md` (project-local). Plugin-installed skills (`superpowers:*`, `gabai-core:*`) come from `~/.claude/plugins/cache/...` and aren't directly editable; project skills are.
- Git remotes here: `origin` = Ari-CMC/GabAIv2 (the user's GabAIv2 fork, push target for skill work); `upstream` = nanocoai/nanoclaw; `chabadlabs` = ChabadLabs/GabAI; `fork` = Ari-CMC/nanoclaw (separate repo, not the same as `origin`). "Push to the fork" per user memory means `git push origin main`.
- The pre-commit hook chain runs `pnpm format:fix` (prettier over `src/**/*.ts`) on every commit. Defined in `package.json` + a hook runner — confirm before adding commit-time tooling that overlaps.

## Workflow learnings

- When editing a numbered procedure, after each insert grep the file for `step \d+` cross-references and fix every one. The bug is silent — the doc still reads cleanly.
- When designing any skill that iterates a directory, specify a filename-convention filter (regex) in step one — don't wait until a `CLAUDE.md` appears in the directory to discover the bug.
- The `Skill` tool's loaded content arrives as a user-role transcript message. Plan your next response to treat it as instructions, not as a question to answer.

## New findings (not in prior postflights)

All findings above are new — this is the first postflight, so there are no priors to cross-check against. Future postflights should compare against this one for:

- The "renumbering breaks cross-refs" gotcha (workflow rule)
- The "iterating a directory will slurp meta-files" gotcha (skill-design rule)
- Skills-live-at-`.claude/skills/` (codebase fact)
- `format:fix` pre-commit sweep on every commit (codebase fact)
- The writing-skills Iron Law category gap (meta finding about a sibling skill)

## Promoted to CLAUDE.md

- 2026-06-04: Husky pre-commit runs `pnpm format:fix` over `src/**/*.ts` on every commit (corroborated by `2026-06-04-run-gabai-skill.md`) → `Development`
