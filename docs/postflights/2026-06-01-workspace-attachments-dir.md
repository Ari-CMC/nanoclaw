# `/workspace/attachments/` doesn't exist in the container — finding and fixing the missing mount

Date: 2026-06-01
Session focus: Kop (WhatsApp agent) claimed a "platform bug" — `/workspace/attachments/` doesn't exist. Traced to a real bug: host downloads inbound media to `data/attachments/` but `src/container-runner.ts` never bind-mounts that dir into the container, while `container/agent-runner/src/formatter.ts` cheerfully tells the agent the file is at `/workspace/attachments/<name>`. Patched the mount, verified end-to-end with a live WhatsApp CSV send, and upstreamed the fix as PR #2671.

## Gotchas

- **The formatter lies about the inbound-attachment path.** `container/agent-runner/src/formatter.ts:248-251` builds `/workspace/attachments/<filename>` from the file metadata and presents it to the agent as if mounted. There was no corresponding mount in `src/container-runner.ts` (which mounts `sessDir → /workspace` line 270, `groupDir → /workspace/agent` line 273, `globalDir → /workspace/global` line 301). Every agent that tried to read an inbound attachment by the path it was *told* failed silently.
- ~~**Stale JSDoc described intent, not behavior.** `src/channels/whatsapp.ts:480` carried `/** Download media from an inbound message, save to /workspace/attachments/. */` — but the function actually writes to the host's `data/attachments/`. The comment was written assuming a mount that never landed. JSDoc that describes the agent-visible path of a host-side function is a smell — the function can't know whether the mount exists.~~
  > [Verified incorrect 2026-06-04: the JSDoc on `src/channels/whatsapp.ts:480` has since been updated and now reads `/** Download inbound media. Saved to <DATA_DIR>/attachments/ on the host; visible to agents at /workspace/attachments/ via the bind mount in container-runner.ts. */` — it's no longer stale and correctly references the mount in container-runner.ts.]
- **A Docker bind-mount source dir must exist on the host before the container spawns**, or Docker silently creates an empty root-owned dir on the host as a side effect. Fix needs `fs.mkdirSync(..., { recursive: true })` before the mount.
- **The mount should be RO.** Outbound files flow through `message.files` in-memory (not back through this dir), so making the attachments mount writable would add no value and a small footgun (an agent could `rm` historical files for other sessions). `readonly: true` is correct.
- **Cross-mount path semantics:** the host writes attachments to a single `data/attachments/` (not per-session, not per-agent-group), so the same mount block exposes every session's history to every agent group's container. This worked out in this fix (Kop got retroactive access to ~25 historical files), but it's an isolation surface to track if multi-tenant usage ever matters.

## Surprises

- **Kop's observation was correct; his diagnosis was confabulation.** "The directory doesn't exist" was literally true. "Files aren't being written" was wrong — they were being written, just to a host path with no mount. The right diagnostic is "is the *path the formatter advertised* mounted?", not "did the upload work?"
- **Kop cherry-picked `find / -iname "*.csv"` instead of running the requested probes.** Uploaded files often land under hashed/UUID names with no extension, so `*.csv` returning empty was meaningless. The agent confirmed its own prior rather than running the test it was asked for. Pushback worked eventually but took two rounds.
- **A host service restart kills child agent containers.** After `systemctl --user restart nanoclaw-v2-9de89ba0`, the planned step 2 (`ncl groups restart --id ...`) was a no-op — no container was running to restart. The host restart already killed Kop's container as a child. The host re-attaches via session DBs, not via the spawned container processes, so this is fine — the next inbound message respawns a fresh container with the new mount logic.
- **The fix retroactively un-hid every prior attachment.** Once the mount went live, Kop could see ~25 historical files he'd never had access to. Worth a heads-up to the user — past "I can't find your file" interactions might be worth revisiting.
- **`Ari-CMC/GabAIv2` is not registered as a GitHub fork.** It was cloned + remote-added manually, so `parent: null` on the GitHub API. Combined with the repo being private, this means PRs to upstream are impossible from it — `gh pr create` errored. Required creating a separate `Ari-CMC/nanoclaw` public fork (via `gh repo fork nanocoai/nanoclaw`), adding it as a third remote (`fork`), and pushing the branch there.
- **Upstream is `nanocoai/nanoclaw` (public), not `nanocoai/GabAIv2`.** The fork-of-a-fork-of-a-rename chain matters when targeting PRs: `git remote -v` lists `upstream` correctly, but `gh repo fork` had to be aimed at the actual public upstream, not at the private downstream.

## Mistakes & corrections

- **Assumed:** Kop's "platform bug" claim was pure confabulation.
  **Reality:** The confabulation framing (`platform reports files saved but they're not actually written`) was wrong, but the underlying observation (`/workspace/attachments/` doesn't exist`) was correct and pointed at a real bug in `src/container-runner.ts`. Confabulating agents can still surface real bugs — the right move is to demand evidence (`ls /workspace/ /mnt/ /tmp/`, `find / -type f -newer /etc/hostname`), not to dismiss.
- **Assumed:** Both restart steps (host service, then container) were needed.
  **Reality:** Host restart killed the container as a child process. Step 2 was a no-op (`"restarted": 0`). The two-step plan was over-engineered; on this install one `systemctl restart` is sufficient because containers are spawned children, not detached.
- **Assumed:** The PR would go up via the existing `origin` (`Ari-CMC/GabAIv2`).
  **Reality:** Private repo + not-actually-a-fork blocked the PR. Required creating `Ari-CMC/nanoclaw` as a real public fork and pushing through a third remote.

## Codebase learnings

- **Inbound-attachment path today:** `src/channels/whatsapp.ts:509-513` writes files to `<DATA_DIR>/attachments/<filename>` on the host. With the fix from this session, that dir is RO-bind-mounted to `/workspace/attachments/` inside the container next to the other `/workspace/*` mounts in `src/container-runner.ts`.
- **The session dir doesn't have an `attachments/` subdir.** `data/v2-sessions/<agent-group>/<session>/` contains `inbound.db`, `outbound.db`, `agent/`, `group/`, `outbox/`, `.heartbeat`. Nothing else. So `/workspace/attachments/` cannot be auto-created via the sess-dir mount — it has to be its own mount.
- **`/workspace/*` mount layout inside the container** (from `src/container-runner.ts`):
  - `/workspace` = `sessDir` (line 270)
  - `/workspace/agent` = `groupDir` (line 273)
  - `/workspace/global` = `globalDir` (line 301)
  - `/workspace/attachments` = `path.join(DATA_DIR, 'attachments')` RO (added this session)
  > [Verified 2026-06-04: all four mounts present at the cited lines; the new attachments mount is actually at line 309 (RO), not the implied 308. Minor drift but the rest checks out.]
- **`src/channels/whatsapp.ts` is not on trunk** — it's installed by the `/add-whatsapp` skill from the `channels` sibling branch. Any fix to the WhatsApp adapter needs a separate PR against the `channels` branch, not against `main`. The JSDoc fix on line 480 had to be excluded from the upstream PR.
- **The current install has 3 install-specific commits ahead of `upstream/main` on `Ari-CMC/GabAIv2`'s `main`.** They're not bug fixes — they're install-state. Any PR off `origin/main` would carry them; PRs must originate from a worktree reset to `upstream/main`.
- **Test count delta is a useful sniff for branch state:** trunk = 332 tests, this install = 352. The 20-test delta is the install-specific commits (and skill-installed channels with their own test files). Hitting 332 in the worktree confirmed a clean trunk baseline before applying the fix.

## Workflow learnings

- **For an upstream PR, work in a worktree reset to `upstream/main`, not on `origin/main`.** `EnterWorktree` (native tool, preferred over `git worktree add` per `superpowers:using-git-worktrees`) created an isolated `.claude/worktrees/fix+inbound-attachments-mount/` with its own `node_modules`. Reset its branch to `upstream/main`, applied the same edit, ran build + tests (332/332), then pushed only that one commit. Install-state mods on the parent `main` never made it into the PR.
- **When a confabulating agent reports a path problem, the diagnostic is "is what the formatter advertised actually mounted?"** — verifiable from the host via `data/v2-sessions/<group>/<session>/`, `docker inspect`, or just reading `src/container-runner.ts`. Don't rely on the agent's own filesystem probes.
- **`systemctl --user restart` of the host kills children**; don't sequence a "restart host then restart container" plan as if they were independent. One restart, then the next inbound message respawns.
- **`/schedule` (RemoteTrigger) is the right tool for "check on a PR in a few days."** It spawns a remote agent on a cron with its own git clone — quiet heartbeat while the PR is open, full notification on merge/close/changes-requested. Cheaper than asking the user to come back, more reliable than a local cron.
- **Verify unit names from live state before issuing service commands.** Memory pointed at `nanoclaw-v2-9de89ba0`; that needed a `systemctl list-units` check before a restart was actually sent.

## Loose ends

- ~~**JSDoc fix on `src/channels/whatsapp.ts:480` not yet pushed.** It belongs on the `channels` branch (not trunk) and was deliberately excluded from PR #2671. Could be a follow-up PR against the channels branch via the `/add-whatsapp` install path.~~
  > [Verified incorrect 2026-06-04: as of 2026-06-04 the JSDoc on `src/channels/whatsapp.ts:480` is updated in this checkout. Whether the upstream `channels` branch has it merged is not verified here, but locally it's not a loose end.]
- **Worktree `.claude/worktrees/fix+inbound-attachments-mount/` left on disk** (a few hundred MB, mostly `node_modules`) until PR #2671 resolves. If maintainer requests changes, we re-enter; if merged as-is, `ExitWorktree` with `action: remove`. PR #2671 status watcher (`trig_01NNHLNxG15xM99wwbqRK6uL`) handles the notification loop.
- **Heads-up message to Yaz drafted but not sent.** PR #2671 affects `nanocoai/nanoclaw` mainline and downstream `yazbot/nanoclaw` / `ChabadLabs/GabAI` — Yaz might want to cherry-pick early rather than wait for an upstream merge. Draft is in the transcript; user to send.
- **Multi-tenant attachment-mount isolation not addressed.** The fix exposes `data/attachments/` (a single host-wide dir) to every container. Fine for this single-user install; would need rethinking if agent groups ever needed isolated attachment scopes.

## New findings (not in prior postflights)

All findings above are new — no prior postflight covers attachment handoff, container-runner mount semantics, or the confabulating-agent diagnostic pattern. The closest neighbor (`2026-06-04-run-gabai-skill.md`) covers the `ncl groups restart` flag conventions, which were used here without issue — not the same finding, but corroborates that `--id <id>` syntax (no positional) was required for the restart command in step 2.

Specifically new and worth promoting if the pattern recurs:

- **The formatter-advertises-path-without-checking-mount class of bug** — anywhere `container/agent-runner/src/formatter.ts` constructs a `/workspace/*` path, there must be a corresponding mount in `src/container-runner.ts`. Could become an invariant doc in `docs/api-details.md` or a test.
- **`Ari-CMC/GabAIv2` is private and not a registered fork of `nanocoai/nanoclaw`** — any future upstream PR needs the `Ari-CMC/nanoclaw` public-fork remote + worktree-off-`upstream/main` dance. Worth recording in CLAUDE.md's "PR Hygiene" section so the next session doesn't rediscover.
- **Host service restart kills child containers** — relevant any time a sequenced "restart host then restart container" plan looks needed.
- **The retroactive un-hide effect** of adding a previously-missing mount — old artifacts that were silently invisible become visible. Worth a heads-up on any similar "add a missing mount" PR.
- **Confabulating-agent diagnostic protocol:** demand the specific commands you asked for, treat agent-side filesystem nulls as evidence of "agent ran the wrong test," verify advertised paths against the host's mount layout. The agent's "platform bug" framing is almost always confabulation but the underlying observation may still be a real bug — both can be true.
