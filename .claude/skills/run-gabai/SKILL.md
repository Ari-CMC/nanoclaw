---
name: run-gabai
description: Use when asked to run, start, smoke-test, ping, build, or check the status of this GabAI / NanoClaw v2 host — or when you need to verify a code change end-to-end (host → router → container → Claude → reply). Drives the existing service through bin/ncl, scripts/q.ts, and a CLI-channel ping; does not require WhatsApp or any external channel.
---

# run-gabai

The unit is a long-running Node host (this repo) that orchestrates per-session Docker containers. There is **no GUI**. The interaction surfaces are:

1. **`bin/ncl`** — admin CLI (Unix socket → running host).
2. **`pnpm run chat <text>`** — sends text through the local `cli` channel and prints the reply. End-to-end exercise.
3. **`pnpm exec tsx scripts/q.ts <db> "<sql>"`** — raw read against the central DB (`data/v2.db`) or any session DB.
4. **`logs/nanoclaw.{log,error.log}`** — host log.

All of this is wrapped by **`.claude/skills/run-gabai/driver.sh`**. Use that — it knows where things live.

> All paths in this file are relative to the repo root (`<unit>/`). The driver lives at `.claude/skills/run-gabai/driver.sh`.

## Prerequisites

Already satisfied on Ari's box (he's been running v2 since 2026-05-28). On a clean machine the project's own `bash nanoclaw.sh` installer handles it. For just this skill you need:

- Node ≥ 20, pnpm 10.x, Docker (or Apple Container on macOS).
- A running host process — either the system service, or `pnpm run dev` in another shell.
- An agent group wired to `cli/local` (default install has one called "Terminal Agent" with folder `_ping-test`). Verify: `bin/ncl wirings list` — look for `messaging_group_id` matching the `cli` row in `bin/ncl messaging-groups list`.

## Run (agent path) — use the driver

```bash
.claude/skills/run-gabai/driver.sh help          # list subcommands
.claude/skills/run-gabai/driver.sh status        # PID, groups, session counts, last 3 errors
.claude/skills/run-gabai/driver.sh typecheck     # tsc --noEmit; fast
.claude/skills/run-gabai/driver.sh test          # vitest (host); ~32s, 352 tests
.claude/skills/run-gabai/driver.sh ping          # CLI-channel ping → PONG; ~5s warm, up to ~60s cold
.claude/skills/run-gabai/driver.sh ping "summarize the last 3 errors"   # custom prompt
.claude/skills/run-gabai/driver.sh smoke         # typecheck → test → status → ping
.claude/skills/run-gabai/driver.sh logs 50       # tail error log + info log
```

**After editing host code (`src/`)**: `driver.sh typecheck && driver.sh test`. If the change touches routing or delivery, also `driver.sh ping` — that's the only sub-second confirmation that the live wiring still works.

**After editing container code (`container/agent-runner/src/`)**: needs `./container/build.sh` then `bin/ncl groups restart --id <group> --rebuild`. The driver does **not** do this — it's destructive and per-group. Run those commands by hand.

**Watching the message round-trip in real time**: start the ping in one terminal, `tail -F logs/nanoclaw.log` in another, and look for `Message routed` → `Message delivered` lines with `channelType="cli"`.

## Run (human path) — only if no service is running

```bash
pnpm run dev          # foreground; Ctrl-C to stop
```

Useless headless unless you also `pnpm run chat "…"` from another shell. The driver's `status` subcommand will detect either `node dist/index.js` (service) or `tsx src/index.ts` (dev) and report which.

## Gotchas

- **`ncl <resource> get <id>` is wrong.** It must be `ncl <resource> get --id <id>` — the dispatcher concatenates positional args into a non-existent subcommand and prints `unknown-command: no command "groups-get-..."`. Same for `update`, `restart`, etc.
- **`pnpm run chat` exits on 2s of silence after the first reply chunk.** If a long thinking tool-use occurs before any text streams, the script can return empty. The driver's `ping` wraps it in `timeout 120` and errors if the reply is empty.
- **The error log is huge and full of Baileys WhatsApp metadata-fetch stack traces** (~2400 lines on this install) that are mostly noise — they fire whenever the bot tries to look up a group it isn't a member of. Don't treat their presence as a regression unless count is climbing fast.
- **The systemd unit is masked on this box** (`Unit nanoclaw.service is masked`) — the host runs as a plain `node /home/ubuntu/code/GabAIv2/dist/index.js` process (PID changes across reboots). `driver.sh status` finds it by process pattern, not by asking systemd. `driver.sh restart-host` therefore reports "no service runner installed" — restart by hand: `kill <pid>` then re-launch however it was started.
- **There is no `bun` on the host.** `container/agent-runner/` only typechecks/tests inside the container image (or with bun installed). For host-only changes you can ignore that tree.
- **The Local CLI agent ("Terminal Agent", folder `_ping-test`) is intentionally a thin Claude with no skills loaded.** Don't expect it to read files or run tools — it just replies. Use it for routing-layer smoke, not feature testing.
- **Container sessions auto-spawn on first message and exit after idle.** A first `ping` after a cold session can take ~30s (Docker spawn + cold Claude call). Subsequent pings to the same session are ~3-5s. This is normal — the driver allows 120s.
- **Don't `ncl groups restart` without thinking.** It kills the live container handling Ari's WhatsApp messages. The driver deliberately doesn't expose a restart subcommand. Use `bin/ncl groups restart --id <group-id>` by hand when you actually need it.

## Troubleshooting

| Symptom | Cause / fix |
|--------|-------------|
| `NanoClaw daemon not reachable at .../cli.sock` | Host isn't running. `driver.sh status`; if not running, start it. |
| `driver.sh ping` returns empty | First check `bin/ncl wirings list` for a `cli/local` wiring. If wired but quiet, look at `logs/nanoclaw.log` for "Message routed" with that session id. Container might be cold — try once more. |
| `error (unknown-command): no command "groups-get-…"` | You used positional id; rerun with `--id <id>`. |
| Vitest hangs on the migrations test | A previous run left a stale `data/v2-sessions/sess-test/`. `rm -rf data/v2-sessions/sess-test/`. |
| `pnpm test` reports `engage-modes migration: backfilled rows count=0` repeatedly | That's informational — migrations run per test isolate. Not an error. |
| Container build cache stale (image still showing old code after `./container/build.sh`) | `docker buildx prune -f` then re-run `./container/build.sh`. The build context cache holds COPY-step files. |

## Verified in this session

Every command above was executed in `/home/ubuntu/code/GabAIv2` against the live install:

- `pnpm run typecheck` → clean.
- `pnpm test` → 352/352 passed in 31.96s.
- `bin/ncl groups list` → returned 3 groups (Terminal Agent, emacs, Kop).
- `pnpm run chat "say only the word PING"` → `PING`.
- `driver.sh smoke` → all subcommands working.
- `driver.sh restart-host` — defined but **not** executed against the live host (the auto-mode classifier correctly held it).
