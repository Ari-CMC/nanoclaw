# Postflights

Session postflights — what was surprising, painful, or newly learned during a working session. The point is to capture tacit knowledge that would otherwise be lost when the conversation ends, and to make repeated re-learnings visible over time.

To write a new one, the operator invokes `/postflight`. Use that skill — don't hand-author postflights from scratch unless the operator explicitly asks for it. The skill enforces the verification-before-completion check, the loose-ends prompt, and the cross-check against priors.

## File convention

- **Path:** `docs/postflights/YYYY-MM-DD-<slug>.md`
- **Slug:** short kebab-case summary of the session's main work (e.g. `2026-06-04-whatsapp-voice-transcription`)
- **Date:** the day the session happened, from environment context — not a guess
- One postflight per session. If two distinct pieces of work happened in one session, write two postflights.

## File structure

Sections, in this order, omitting any that are empty:

1. **Title + frontmatter lines** — `Date:` and `Session focus:` (1–2 sentences)
2. **Gotchas** — non-obvious traps
3. **Surprises** — divergences from expectation
4. **Mistakes & corrections** — `Assumed: ... / Reality: ...` pairs
5. **Codebase learnings** — invariants and conventions not visible from the code
6. **Workflow learnings** — tooling quirks and prerequisites
7. **Loose ends** — work the operator chose to defer; each line says what's left and why
8. **New findings (not in prior postflights)** — required even if empty; says which priors cover everything if nothing is new

Findings should include file:line refs where relevant. State the finding, don't editorialize.

## Maintenance convention

**Don't edit findings into silence.** If a finding turns out to be wrong or outdated, don't delete it — strike it through and add a `[Superseded YYYY-MM-DD by <path-to-newer-postflight>:](...)` note underneath. The history of what was wrong is itself useful.

**Don't consolidate postflights.** They're a journal, not documentation. If you find yourself wanting to merge five postflights into one canonical doc, that's a signal the knowledge belongs in `CLAUDE.md` or `docs/<topic>.md` instead — promote it there and reference the postflight(s) it came from.

**Pruning is rare.** A postflight is only deletable if the entire session it documents was based on a misunderstanding that was never acted on. Even then, prefer marking the file with a `> SUPERSEDED:` line at the top.

**Repeat findings are signal.** If `/postflight` keeps surfacing the same gotcha across sessions, that's a prompt to promote it: either into `CLAUDE.md`, into the relevant doc under `docs/`, or into an automated check. The "New findings" section is what makes this visible — pay attention to a stretch of postflights where it's repeatedly "No new findings."

## When NOT to use /postflight

- Editing a single existing postflight for a typo or supersession note → just edit the file directly
- Promoting a finding into `CLAUDE.md` or `docs/` → do that work, then reference the postflight in the commit message; leave the postflight intact
- Asking "what have we learned about X?" → read the relevant postflights directly; this is what they're for
