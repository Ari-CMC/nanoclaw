# Calendar + Gmail for Kop via gws (after OneCLI dashboard dead-ended)

Date: 2026-06-09
Session focus: Add Google Calendar (then Gmail read-only) to Kop. The OneCLI dashboard route from the 2026-06-04 session got blocked at the web-UI auth layer; pivoted to a surgical install of the `gws` (Google Workspace CLI) and two headless OAuth flows.

## Gotchas

- **OneCLI's web-UI auth mode is decided solely by `NEXTAUTH_SECRET`.** In the built dashboard middleware: `authMode = NEXTAUTH_SECRET ? "oauth" : "local"`; `oauth-misconfigured` fires when `NEXTAUTH_SECRET` is set AND `GOOGLE_CLIENT_ID` is not. So "fixing" an empty secret by setting one flips a single-user self-host into broken team-OAuth mode. The intended self-host config is **`NEXTAUTH_SECRET` empty** → `local` mode → auto-admin `admin@localhost`, no login screen. (The `Unauthorized` the user originally saw was `MissingSecret` from NextAuth routes, but setting the secret was the wrong fix.)
- **OneCLI's port bind is env-driven and resets to `127.0.0.1` on any `docker compose up`.** `~/.onecli/docker-compose.yml` uses `${ONECLI_API_BIND_HOST:-${ONECLI_BIND_HOST:-127.0.0.1}}:10254` and `${ONECLI_GATEWAY_BIND_HOST:-…}:10255`. The original `172.17.0.1` bind came from a shell-only env var at first `up` that was never persisted — so recreating the container silently rebound to `127.0.0.1`, which breaks agent credential injection (host `ONECLI_URL` + CLI `api-host` both target `172.17.0.1:10254`; agents hit the gateway at `172.17.0.1:10255`). Fixed durably by pinning `ONECLI_API_BIND_HOST=172.17.0.1` + `ONECLI_GATEWAY_BIND_HOST=172.17.0.1` in `~/.onecli/.env` (the compose-project dotenv used for `${}` interpolation — distinct from the `env_file ../.env` = `/home/ubuntu/.env`). Postgres left on `127.0.0.1` (onecli reaches it over the compose network by name, so its host port is irrelevant).
- **`SECRET_ENCRYPTION_KEY` is loaded at runtime from the `app-data` volume and is NOT visible via `docker exec onecli env`** (that spawns a fresh shell with only the base/compose env). It looked "missing" mid-session and nearly triggered a wrong fix. The vault key persists in the volume; never regenerate it.
- **`pkill -f "<string that appears in your own command>"` run from a Bash tool call kills the harness shell itself** (the wrapper's process args contain the command text, so `-f` matches it) → exit 144, no output. Hit this trying to `pkill -f "gws auth login"` before launching gws. There was no stale process anyway.
- **An agent's `CLAUDE.local.md` overrides a freshly-installed skill.** Kop's container was perfect (gws authenticated, mounted, skill symlinked) but it still pushed the dead OneCLI connect link, because `groups/whatsapp_main/CLAUDE.local.md` had a "route Google Calendar through OneCLI" section. The container was right; the agent's memory was steering it. Lesson: when an agent ignores a new capability, check its `CLAUDE.local.md`/instructions, not just the container.
- **The gabai `skill/google-workspace` branch is welded to ~89 commits of ChabadLabs `main`** (emacs channel, credential-proxy, apple-container, core `index.ts`/`router.ts`/`container-runtime.ts` rewrites). The documented install (`git merge chabadlabs/skill/google-workspace`) would drag all of that into a behind-by-N fork. A diverged production fork needs a **surgical** install (cherry-pick just the gws files), not the merge.
- **gws's `SKILL.md` explicitly says "Do not use for Gmail / use the gmail skill instead."** That directly contradicts using gws for Gmail-read. Had to add an explicit override in `CLAUDE.local.md` ("for this install gws IS the Gmail path, read-only").

## Surprises

- **`gws auth login` uses a loopback server on a RANDOM port — not the paste-the-code OOB flow the setup gist claimed.** It binds `127.0.0.1:0`, prints an auth URL containing `redirect_uri=http://localhost:<randomport>`, and blocks on the callback. So headless auth still needs an SSH `-L <randomport>:localhost:<randomport>` tunnel, set up *after* reading the port from the printed URL. (Verified in `crates/google-workspace-cli/src/auth_commands.rs` on the v0.22.5 build.)
- **OneCLI's `google-calendar` is in MANAGED mode (its own OAuth client), not BYOC.** `onecli apps get --provider google-calendar` → `hasCredentials: true` just means OneCLI's *managed* client is configured; there's no user-created client. So nothing the user did for OneCLI transferred to gws — gws needed its own Desktop client from scratch. (The 2026-06-04 postflight assumed/used BYOC; this install is actually managed.)
- **OneCLI `local` mode auto-admins page requests but app-connect API routes still require a real NextAuth session.** `/api/auth/session` returns `admin@localhost` (200) in local mode, but the connect endpoint's resolver falls through to `getServerSession()` (NextAuth), which returns null without a secret/cookie → `Unauthorized`. Net: **you cannot connect an OAuth app via the OneCLI dashboard in local mode on this v1.18.3 build.** Setting a secret to fix that flips to oauth-misconfigured (catch-22).
- **Version skew: OneCLI server image is v1.18.3, the local `onecli` CLI is v1.4.1.** Latest server is v1.35.1; CLI releases are confusingly split (`onecli/onecli-cli` v2.2.4, `withoneai/cli` v1.44.2). A "just upgrade" would be a 17-minor-version jump on the live vault against a host SDK pinned at `@onecli-sh/sdk ^0.5.0` — real risk to the running bot. Chose gws instead precisely because it's isolated from the vault.
- **The container image build tags per-install, not `nanoclaw-agent:latest`.** `./container/build.sh` built `nanoclaw-agent-v2-9de89ba0:latest` (install slug); testing `nanoclaw-agent:latest` showed a stale 6-week-old image with no gws and almost sent me debugging a non-problem. Always verify against the slug-tagged image (`config.ts` `getDefaultContainerImage`).

## Mistakes & corrections

- **Assumed:** The original `Unauthorized` was a missing-NextAuth-secret bug; setting `AUTH_SECRET`/`NEXTAUTH_SECRET` would fix the dashboard login.
  **Reality:** A non-empty `NEXTAUTH_SECRET` is exactly what flips OneCLI into team/OAuth mode (`authMode` ternary), producing `oauth-misconfigured`. The intended self-host mode is empty secret = `local`. Reverted.
- **Assumed:** Recreating the `onecli` container with `docker compose up -d` was a safe no-op for networking.
  **Reality:** It rebound the ports from `172.17.0.1` to `127.0.0.1` (lost shell-only bind env), cutting agents off from the credential gateway. Caught via `docker port onecli`; fixed by pinning in `~/.onecli/.env`.
- **Assumed:** `gws auth login` would offer a paste-the-code headless flow (per the setup gist).
  **Reality:** Loopback-only with a random port; needed a second SSH tunnel mid-auth.
- **Assumed:** Installing the gws skill = `git merge` the skill branch (as the SKILL.md documents).
  **Reality:** On a fork behind ChabadLabs main, that merge pulls ~89 unrelated commits. Did a surgical port instead.

## Codebase learnings

- **OneCLI compose layout on this install:** `~/.onecli/docker-compose.yml`; interpolation dotenv `~/.onecli/.env`; container `env_file` is `../.env` = `/home/ubuntu/.env`. `environment:` block entries override `env_file` entries; `env_file` keys are injected wholesale into the container. `APP_URL`/`NEXT_PUBLIC_APP_URL` derive from the same bind-host interpolation, so they track the port bind (→ the `172.17.0.1` vs `localhost` redirect/address-bar issue).
- **`onecli apps` has no OAuth-consent verb.** Verbs are list/get/configure(BYOC client creds)/remove/disconnect. The connect endpoint refuses API-key auth (`"Provider google-calendar does not support API key connections"`), so consent can only happen via the web UI. `/api/auth/cli-session` is NOT a real route here — the dashboard only has `[...nextauth]` and a custom `session` route; the 400 was NextAuth's catch-all, not a CLI-session minting endpoint.
- **gws install surface (surgical):** `container/Dockerfile` — pinned `gws v0.22.5` x86_64-musl binary (sha256 `4db473dd…e920`) → `/usr/local/bin/gws-bin` + `COPY skills/google-workspace/gws /usr/local/bin/gws`; `container/skills/google-workspace/{SKILL.md,gws}`; `src/config.ts` `GWS_CREDENTIALS_PATH`; `src/container-runner.ts` `buildMounts` mounts `~/.config/gws` → `/home/node/.config/gws` RO **only when `agentGroup.folder === 'whatsapp_main'`**. The wrapper self-gates on `credentials.enc` presence and sets `GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file`.
- **This fork has no "main group" concept** that the gabai skill assumes; folder-name gating (`whatsapp_main`) substitutes. gws read verbs: calendar `+agenda`/`events list`/`calendarList list`; gmail `+triage`/`+read`/`users messages list` (Gmail `q` search syntax).
- **`/add-gcal-tool` left two pieces of cruft in Kop's `container_configs`** even though it was never completed: an MCP server named `calendar` (`google-calendar-mcp`, dead OneCLI stub) and an `additionalMounts` entry `~/.calendar-mcp` → `.calendar-mcp`. Both removed this session.

## Workflow learnings

- **Headless gws OAuth recipe:** place Desktop-app `client_secret.json` at `~/.config/gws/client_secret.json`; run `GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file gws auth login --scopes <comma-list>` (background); read `redirect_uri=http://localhost:<port>` from the printed URL; have the user open `ssh -L <port>:localhost:<port> ...` then the auth URL; gws writes `credentials.enc` + `.encryption_key`. `--services calendar` scopes to calendar; `--scopes <a,b>` for an exact custom set (used `calendar,gmail.readonly`). `--readonly` would downgrade ALL services, so use explicit `--scopes` to keep calendar read/write while adding gmail-readonly.
- **To extend an existing gws grant, re-run `gws auth login --scopes <full list>` and `ncl groups restart` the group** — the wrapper copies `credentials.enc` at container start, so a running container caches the old token until respawn.
- **`docker port <name>` is the fastest check that a OneCLI recreate didn't move the bind.** After any `docker compose up` on OneCLI, confirm `10254/10255 -> 172.17.0.1`.
- **Verify gws-in-image against the install-slug tag**, e.g. `docker run --rm --entrypoint sh nanoclaw-agent-v2-<slug>:latest -c 'gws-bin --version'`, not `nanoclaw-agent:latest`.
- **`scp` from Windows to land in `$HOME` then `mv` server-side beats a long destination path** — keeps the command short enough to survive PowerShell's paste-wrap, and the IP form (`ubuntu@3.148.235.201`) is shorter than the EC2 DNS name.

## Loose ends

- None outstanding. Both loose ends found during postflight were resolved here: ran `pnpm test` (34 files / 362 tests pass), and removed the leftover `~/.calendar-mcp` `additionalMounts` entry from Kop's container config (then respawned Kop clean). gws code is committed + pushed to the fork (`ecbb44c`); `CLAUDE.local.md` changes are install-local (gitignored), persisted on disk.

## New findings (not in prior postflights)

- **`NEXTAUTH_SECRET` is OneCLI's auth-mode switch (`authMode = NEXTAUTH_SECRET ? "oauth" : "local"`); empty = single-user local mode** — not in priors. The 2026-06-04 postflight never got the web UI working; this is the actual self-host login model.
- **OneCLI port bind is env-driven and reverts to `127.0.0.1` on `docker compose up`, breaking agent injection; pin in `~/.onecli/.env`** — extends `2026-06-04-onecli-calendar-safety-check.md`, which recorded "binds to `172.17.0.1`" as a fixed fact but didn't know it's fragile/env-driven or that recreating resets it.
- **OneCLI `local` mode can't connect OAuth apps via the dashboard (connect API needs a NextAuth session local mode doesn't mint)** — not in priors; this is why the dashboard calendar-connect was unreachable.
- **`SECRET_ENCRYPTION_KEY` loads at runtime from the volume and is invisible to `docker exec … env`** — not in priors; a real diagnostic trap.
- **OneCLI `google-calendar` is MANAGED mode here, not BYOC** — corrects the 2026-06-04 assumption of BYOC; nothing the user set up for OneCLI transfers.
- **`onecli apps` has no consent verb; connect refuses API-key auth; no real `cli-session` route** — not in priors.
- **gws (`googleworkspace/cli` v0.22.5) auth is loopback-on-random-port, not paste-code; needs `GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file` for headless** — not in priors.
- **The gabai `skill/google-workspace` branch carries ~89 unrelated ChabadLabs-main commits; surgical install required on a diverged fork** — not in priors; general lesson for installing any gabai skill branch onto a behind fork.
- **An agent's `CLAUDE.local.md` silently overrides a newly-installed skill** (Kop kept pushing the OneCLI link until the memory was edited) — not in priors; distinct from the 2026-06-04 "onecli-gateway skill misleads" finding (that was a skill misleading; this is *memory* beating a *skill*).
- **`pkill -f "<own-command-substring>"` from a Bash tool call kills the harness shell (exit 144)** — not in priors; tooling gotcha.
- **Container image is built under the install-slug tag, not `nanoclaw-agent:latest`** — not in priors; verifying the wrong tag wastes time.

Not new (already covered):

- OneCLI binds to `172.17.0.1:10254`, connect URL uses the bind address (localhost address-bar swap), PowerShell wraps long pasted commands, `ssh -L` from inside the server hits the wrong machine, the `~/.calendar-mcp` mount from `/add-gcal-tool`, and the `onecli-gateway` skill misleading the agent — all in `2026-06-04-onecli-calendar-safety-check.md` (the gateway-skill point was promoted to CLAUDE.md).

## Promoted to CLAUDE.md
- 2026-06-09: OneCLI self-hosted bind host is env-driven and resets to `127.0.0.1` on `docker compose up` (breaks agent injection); pin `172.17.0.1` in `~/.onecli/.env`, verify `docker port onecli`; dashboard is at `172.17.0.1:10254` not `127.0.0.1` → `Secrets / Credentials / OneCLI` (new "self-hosted OneCLI" gotcha + corrected two `127.0.0.1:10254` refs).
- 2026-06-09: web-UI auth mode = `NEXTAUTH_SECRET` (empty=local/no-login; set=team-OAuth→needs `GOOGLE_CLIENT_ID`); local mode can't connect OAuth apps via dashboard → same gotcha.
- 2026-06-09: `SECRET_ENCRYPTION_KEY` loads at runtime from the `app-data` volume, invisible to `docker exec onecli env`; never regenerate → same gotcha.
