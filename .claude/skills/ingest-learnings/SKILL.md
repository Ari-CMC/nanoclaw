---
name: ingest-learnings
description: Use when the operator invokes /ingest-learnings — typically at the tail of /postflight. Promotes generally-relevant findings from docs/postflights/ into CLAUDE.md, marks them as promoted in their source postflight, then runs /claude-md-improver to verify the changes landed cleanly.
---

# Ingest Learnings

## Overview

Postflights are a journal — they accumulate session-by-session and the most reusable findings get re-learned each time until promoted into the codebase's `CLAUDE.md`. This skill does that promotion in a structured way, then verifies via `/claude-md-improver`.

`CLAUDE.md` is loaded into every session's context. A finding belongs there only if it would help most future sessions working on this codebase. The bar is high.

## When to Use

- Operator invokes `/ingest-learnings`
- Tail of a `/postflight` run when the operator opts in
- After several postflights have accumulated and you notice the same finding is being re-learned

## Procedure

### 1. Read every postflight and CLAUDE.md

```bash
ls docs/postflights/ 2>/dev/null | grep -E '^[0-9]{4}-[0-9]{2}-[0-9]{2}-.+\.md$'
```

Read every matching file in full. Read the project's root `CLAUDE.md` in full. You need both to decide what's promotable and what's already covered.

If there are no postflights, tell the operator there's nothing to ingest and stop.

### 2. Identify promotable findings

A finding is **promotable** if **all** of the following are true:

- **Generally relevant.** Applies to most future sessions on this codebase, not a specific feature or task. Codebase invariants, build quirks, hidden dependencies, and workflow rules qualify. One-off session details do not.
- **Not already in CLAUDE.md.** Search the existing `CLAUDE.md` for the same fact (even phrased differently). If it's covered, skip.
- **Specific and actionable.** A future Claude could act on it without further explanation. Vague advice ("be careful with X") doesn't qualify; concrete rules ("X requires Y because Z; see file:line") do.
- **Stable.** The finding will still be true in three months. Don't promote facts about in-flight work or temporary state.

**Strong signal — repeated findings.** If the same finding (or close paraphrase) appears in ≥2 postflights, it's almost certainly promotable. Repeated re-learning is the loudest signal.

If a finding **enhances or contradicts** an existing CLAUDE.md entry, mark it for editing the entry in place rather than appending a new one.

### 3. Present the promotion list to the operator

Use `AskUserQuestion` with `multiSelect: true`. List each candidate finding with:

- A 1-line summary of the finding
- Where it would land in `CLAUDE.md` (which section, or "new section: <name>")
- Source postflight filename(s)
- Whether it's a new entry, an edit to an existing entry, or a contradiction

Operator selects which to promote. Skip the question and proceed if there's only one candidate and it's a clear repeat (≥2 postflights agree); say what you're doing.

If zero candidates pass the bar, tell the operator and stop — don't run the improver against an unchanged file.

### 4. Edit CLAUDE.md

For each approved finding:

- **New entry** → add to the most relevant existing section, or create a section if none fits. Match the surrounding style — section heading depth, bullet vs. prose, presence of file:line refs.
- **Edit existing entry** → rewrite the existing bullet/paragraph in place. Don't append "Update:" or duplicate.
- **Contradiction** → replace the wrong entry; do not leave the old text struck-through. The git history records the change.

Keep additions terse. `CLAUDE.md` lives in every context window — every word costs tokens forever.

### 5. Mark the source postflight(s) as promoted

For each postflight that contributed a promoted finding, append (or update if present) a footer section:

```markdown
## Promoted to CLAUDE.md
- YYYY-MM-DD: <one-line summary of the finding> → `<section name in CLAUDE.md>`
```

Today's date. This makes the journal self-documenting — future `/ingest-learnings` runs can see what's already been promoted from each postflight and skip it.

### 6. Invoke /claude-md-improver

Invoke the `claude-md-improver` skill via the `Skill` tool. Its job is to review the freshly-edited `CLAUDE.md` for clarity, redundancy with existing entries, and structural fit. Follow whatever it tells you to do.

If `claude-md-improver` flags an entry as redundant or unclear, **fix it** before completing. Don't ship a CLAUDE.md edit the verifier objected to.

### 7. Summarize

Tell the operator:

- Which findings were promoted (and to which CLAUDE.md sections)
- Which postflights now have a "Promoted to CLAUDE.md" footer
- What `claude-md-improver` flagged and what was changed in response
- Reminder: `CLAUDE.md` and the postflight footers are uncommitted — offer to commit + push if the operator wants

## Selection bar — what does NOT belong in CLAUDE.md

- "We hit bug X this session and fixed it" — that's a postflight finding, not a codebase rule
- Anything project-management-flavored ("we're planning to migrate Y")
- Findings about a specific feature's internals — those belong in `docs/<feature>.md` if anywhere
- Style preferences for one type of file when a linter could enforce them
- Editorializing ("be careful when…", "remember to…") without a concrete rule

## Don't

- Don't promote a finding without operator approval. CLAUDE.md is too high-impact.
- Don't promote findings that disagree with each other across postflights without surfacing the conflict to the operator first.
- Don't delete the original postflight finding when promoting — leave it in place and add the footer. The journal stays intact.
- Don't skip `/claude-md-improver`. The verification is the point of this skill being separate from a manual edit.
- Don't bloat CLAUDE.md. If you're about to add a 5-bullet sub-section, the finding probably belongs in `docs/` with a one-line CLAUDE.md pointer instead.
