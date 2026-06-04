---
name: postflight
description: Use when the user invokes /postflight — typically at the end of a session or after a non-trivial task. Captures gotchas, surprises, mistakes, and learnings into docs/postflights/, then cross-checks against prior postflights and calls out which findings are genuinely new.
---

# Postflight

## Overview

Write a session postflight: a structured record of what was surprising, painful, or newly learned during the work — the "I wish I'd known this before I started" stuff that would otherwise be lost when the conversation ends.

Then compare against every existing postflight and explicitly mark which findings are genuinely new versus already documented.

## When to Use

- User invokes `/postflight`
- End of a session, after a non-trivial task, or before context compaction
- After hitting a gnarly bug, an unexpected behavior, or a workflow gotcha worth recording

## Procedure

### 1. Mine the current session for findings

Walk back through the conversation and collect:

- **Gotchas** — non-obvious traps you hit (build cache invalidation, lock contention, hidden coupling, silent failures)
- **Surprises** — things that worked or broke differently than expected
- **Mistakes** — wrong assumptions made and how they were corrected
- **Codebase learnings** — invariants, conventions, dependencies that aren't obvious from reading the code
- **Workflow learnings** — tooling quirks, faster paths, prerequisites that bit you

Skip the routine stuff. If it's already in `CLAUDE.md` or obvious from reading the code, don't write it down. Postflights are for tacit knowledge, not restatements.

### 2. Run verification-before-completion and surface loose ends

Invoke the `superpowers:verification-before-completion` skill and walk through its checklist against the session's work. Then collect anything that qualifies as a **loose end**:

- Uncommitted or unpushed changes that should be committed/pushed
- Tests that were skipped, are failing, or were never run for new code
- Claims made earlier in the session that weren't actually verified (e.g. "this should work" without running it)
- Half-finished refactors, dangling TODOs introduced this session, or files left in inconsistent state
- Documentation that drifted from the code change (CLAUDE.md, docs/, README sections)
- Scheduled work or follow-ups the user mentioned but you didn't capture anywhere

If the verification skill flags anything as "not verified" or "not run," that's a loose end.

### 3. Ask the operator what to do with the loose ends

If you found loose ends in step 2, present the list to the operator and ask whether to clean them up now or just document them in the postflight. Use `AskUserQuestion` with two options: **"Clean up now"** and **"Document only"**. For multiple distinct loose ends, ask once with `multiSelect: true` listing each end as an option, plus a "Document the rest" implicit fallback — or ask per-item if the items are heterogeneous and the answer might differ.

- **Clean up now** → do the work (commit, run the test, fix the doc), then continue. Note in the postflight that the loose end was caught and resolved during the postflight.
- **Document only** → continue without cleanup. The loose end goes into a dedicated **"Loose ends"** section of the postflight so it's not lost.

If there are no loose ends, skip this step and say so to the operator before proceeding.

### 4. Read every existing postflight

```bash
ls docs/postflights/ 2>/dev/null | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}-.+\.md$'
```

Only files matching `YYYY-MM-DD-<slug>.md` are postflights. Skip `CLAUDE.md`, `README.md`, and any other meta files — those are convention docs, not findings to cross-check against.

If the directory doesn't exist, create it — every finding in the first postflight is new. If the directory exists but contains no postflight-named files, treat it the same way.

Otherwise, read every matching file. You cannot mark findings as new without knowing what's already documented. Don't skim filenames — read contents. A postflight named `2026-02-14-auth.md` may contain the exact DB gotcha you're about to "discover."

### 5. Write the postflight

**Filename:** `docs/postflights/YYYY-MM-DD-<slug>.md`

`<slug>` is a short kebab-case summary of the session's main work (e.g. `2026-06-04-whatsapp-voice-transcription`). Use today's date from the environment context, not a guess.

**Structure:**

```markdown
# <Title — what this session was about>

Date: YYYY-MM-DD
Session focus: <1-2 sentences>

## Gotchas
- <specific, actionable finding with file:line if relevant>

## Surprises
- ...

## Mistakes & corrections
- **Assumed:** ...
  **Reality:** ...

## Codebase learnings
- ...

## Workflow learnings
- ...

## Loose ends
- **<thing>** — <what's left to do, and why the operator chose to defer it>

## New findings (not in prior postflights)
- <finding> — not covered by any prior postflight
- <finding> — extends `2026-05-12-foo.md` which only covered the read path
```

Omit any section that has no entries — don't pad. The "New findings" section is required even if empty (say so explicitly).

### 6. Cross-check against priors

For each finding in the body, scan the prior postflights you read in step 4. A finding is **new** only if no prior postflight covers the same fact, gotcha, or learning — even phrased differently.

In the "New findings" section:

- List only items not covered by any prior postflight
- For each, include a one-line reason it's new (or which prior it extends/contradicts)
- If a finding is a stronger/contradicting version of a prior, list it as new and reference the prior: "Extends `2026-03-01-x.md` which said Y; this session showed Z"
- If everything was already documented, write: `No new findings — all observations are covered by: <list of prior postflight filenames>`

### 7. Offer to ingest learnings into CLAUDE.md

After the postflight is written, ask the operator whether to run `/ingest-learnings` now. Use `AskUserQuestion` with **"Run /ingest-learnings now"** vs **"Skip — I'll run it later"**. If the postflight has zero new findings, skip this step entirely (nothing to ingest).

If the operator chooses "Run now," invoke the `ingest-learnings` skill via the `Skill` tool. That skill takes over from there — it reads all postflights, picks promotable findings, edits `CLAUDE.md`, marks the source postflights, and runs `/claude-md-improver` to verify.

## Quality bar

- **Specific and actionable.** "DB stuff is weird" is useless. "Container session DBs require `journal_mode=DELETE` for cross-mount visibility; WAL silently fails — see `container/agent-runner/src/db/connection.ts:14`" is useful.
- **Include file paths and line numbers** when a finding points to a specific spot.
- **State the finding, don't editorialize.** No "this was really hard" or "took forever to figure out."
- **When in doubt about novelty, write it.** Then in the cross-check, demote it to the body section and reference the prior postflight that covers it.

## Don't

- Don't write up routine successful work. "Implemented feature X as planned" is not a postflight finding.
- Don't summarize the diff. `git log` already does that.
- Don't include conversation transcript snippets. Distill the lesson.
- Don't skip the cross-check. The "New findings" section is the highest-value part — it tells the user what they're genuinely learning over time vs. re-learning each session.
- Don't invent findings to fill sections. An empty postflight ("nothing surprising this session") is a valid result and worth recording.
