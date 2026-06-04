# Fixing the gabai-core SessionStart hook (`${CLAUDE_PLUGIN_ROOT}` not expanding)

Date: 2026-06-04
Session focus: Debugged `bash: ${CLAUDE_PLUGIN_ROOT}/hooks/check-updates.sh: No such file or directory` shown on every Claude Code session start, traced to single-quoted variable in `gabai-core/hooks/hooks.json`, fixed both the marketplace clone and the cache, set up Ari's personal fork of `ChabadLabs/GabAIskills`, and pushed the fix to fork main.

## Gotchas

- **Plugin hooks invoking `${CLAUDE_PLUGIN_ROOT}` must use double quotes, JSON-escaped as `\"...\"`.** Single quotes block bash variable expansion silently; bash then tries to open a file literally named `${CLAUDE_PLUGIN_ROOT}/hooks/foo.sh`. Compare to superpowers' working hook (`/home/ubuntu/.claude/plugins/cache/claude-plugins-official/superpowers/5.1.0/hooks/hooks.json`) which uses `\"${CLAUDE_PLUGIN_ROOT}/hooks/run-hook.cmd\"` correctly.
- **A NanoClaw plugin lives in two places that both have to be patched for an immediate fix.** The marketplace clone (`~/.claude/plugins/marketplaces/<src>/plugins/<plugin>/...`, git-tracked) is the canonical source — commits go there. The cache (`~/.claude/plugins/cache/<src>/<plugin>/<version>/...`, NOT git-tracked) is what Claude Code actually reads at SessionStart. Patching only the marketplace clone leaves the bug live until the cache is refreshed; patching only the cache fixes it now but gets overwritten on the next plugin sync.
- **`gh repo fork <repo>` with no remote/clone flags creates the GitHub fork silently and doesn't touch local git remotes at all.** You think you have a fork wired up; you don't. Wire `origin` (fork) and `upstream` (source) manually after.
- **The marketplace clone has no git identity configured by default.** Global `user.email` exists but not `user.name`, so `git commit` fails with "empty ident name." Set repo-locally (`git config user.name/email` without `--global`) — matches existing project identity and doesn't touch global config.
- **Swapping the marketplace clone's `origin` to a personal fork changes plugin-update semantics.** `gabai-core:update` and any marketplace sync will now pull from the fork, not upstream. Standard fork workflow, but Ari must periodically sync `upstream` → fork to get new ChabadLabs content.

## Surprises

- **The bash error message preserved the literal `${CLAUDE_PLUGIN_ROOT}` text** rather than expanding it to empty. That's the diagnostic signal: if it had been double-quoted but the env var was unset, the error would read `bash: /hooks/check-updates.sh: No such file or directory` instead. Literal `${...}` in the error == single-quoted in the source.
- **Auto-mode classifier blocked `git fetch + git push -u origin main` when chained.** Splitting the fetch and the push into separate commands let the fetch through; the push to fork main still needed explicit user authorization. The denial reasoning was bundled-with-push, not fetch itself.
- **After `gh repo fork`, the GitHub fork's `main` points at upstream HEAD, which can be ahead of the local marketplace clone** (the clone may not be fully up-to-date with upstream). Required `git rebase origin/main` before push.

## Mistakes & corrections

- **Assumed:** `CLAUDE_PLUGIN_ROOT=val bash "${CLAUDE_PLUGIN_ROOT}/foo.sh"` would test the single-vs-double-quote hypothesis.
  **Reality:** Parent shell expands `${CLAUDE_PLUGIN_ROOT}` (still empty in the parent) BEFORE the `CLAUDE_PLUGIN_ROOT=val` assignment takes effect on the child. Need `env CLAUDE_PLUGIN_ROOT=val bash -c 'bash "${CLAUDE_PLUGIN_ROOT}/foo.sh"'` (or `export` first) for the assignment to outlive the parent's expansion pass.

## Codebase learnings

- Marketplace clone for ChabadLabs/GabAIskills lives at `/home/ubuntu/.claude/plugins/marketplaces/gabai-skills/`; plugin sources are under `plugins/<plugin>/`. After this session its remotes are `origin` = `Ari-CMC/GabAIskills`, `upstream` = `ChabadLabs/GabAIskills`.
- Installed plugin cache lives at `/home/ubuntu/.claude/plugins/cache/<marketplace>/<plugin>/<version>/`. For gabai-core: `/home/ubuntu/.claude/plugins/cache/gabai-skills/gabai-core/1.0.0/`.
- Ari's preference for fork hygiene: direct push to fork `main` (no feature branch, no PR), captured in [feedback_commit_push_fork.md](../../../../home/ubuntu/.claude/projects/-home-ubuntu-code-GabAIv2/memory/feedback_commit_push_fork.md). Auto-mode classifier may push back; user authorizes per-action.

## Workflow learnings

- **Triggering a fresh SessionStart hook from inside an existing Claude Code session:** `timeout 60 claude -p "<short prompt>" --output-format json` spawns a fresh non-interactive session, which runs the hook. The new session's jsonl appears at `~/.claude/projects/<proj-slug>/<session-id>.jsonl` (session-id is in the JSON output). Grep that file for `hook_non_blocking_error` — count of 0 + `"exitCode":0` on the SessionStart entry == hook clean.
- **Locating a Claude Code hook config from just its error message:** the source command and the original error text are recorded as `attachment.command` and `attachment.stderr` entries inside `~/.claude/projects/*/*.jsonl` and `~/.claude/history.jsonl`. Grep there first before guessing which settings file or which plugin's `hooks.json` owns the hook.

## Loose ends

- **Upstream PR to `ChabadLabs/GabAIskills` not opened.** Anyone else on a gabai-core install hits the same SessionStart error until Ari pushes the fix upstream (or the upstream maintainers independently find it). User chose document-only — defer to future session.
- **Marketplace clone's `origin` → fork swap awareness.** Plugin-update flows (`gabai-core:update`, marketplace refresh) now pull from `Ari-CMC/GabAIskills` instead of `ChabadLabs/GabAIskills`. Periodic `git fetch upstream && git merge upstream/main` (or equivalent on GitHub) needed to absorb new ChabadLabs content. Not broken; just a behavior change to keep in mind.

## New findings (not in prior postflights)

All findings above are new. The only prior postflight (`2026-06-04-postflight-skill-creation.md`) covers postflight-skill construction and the GabAIv2 project's git remote layout (`origin` = Ari-CMC/GabAIv2, etc.) — those don't overlap with this session's findings about plugin hook quoting, the marketplace-clone vs cache duality, or the marketplace-clone remotes (a separate repo at `~/.claude/plugins/marketplaces/gabai-skills/`, not the GabAIv2 project).

Specifically new and worth promoting if the pattern recurs:

- "Plugin hooks must double-quote `${CLAUDE_PLUGIN_ROOT}`" — could become a check in any future `add-*` or `customize` skill that writes a `hooks.json`.
- "Marketplace clone vs cache duality" — relevant any time a plugin file is being patched locally.
- "Literal `${var}` in a shell error == single-quoted source" — a general bash-debugging tell, but worth recording.
