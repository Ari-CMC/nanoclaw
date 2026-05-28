# NanoClaw v1 → v2 migration — 2026-05-28

## Migration script (deterministic)

`bash migrate-v2.sh` ran successfully on 2026-05-28 17:57 UTC.

| Step | Status |
|------|--------|
| 1a-env | success |
| 1b-db | success |
| 1c-groups | success |
| 1d-sessions | success |
| 1e-tasks | success |
| 2b-channel-auth | success (but see fix below) |
| 2c-install-whatsapp | success |
| 3e-build | success |

- v1 path: `/home/ubuntu/code/GabAI`
- v1 version: `1.2.53`
- Channels installed: `whatsapp`
- OneCLI: installed, gateway up (port 10254/10255)
- Service: `nanoclaw-v2-9de89ba0.service` (systemd-user)

## Manual fixes during `/migrate-from-v1`

### 1. WhatsApp auth state not copied

`channel-auth.ts` `CHANNEL_AUTH_REGISTRY.whatsapp.candidatePaths` did not include v1's actual auth path `store/auth/`. Fixed by copying manually:

```
cp -r /home/ubuntu/code/GabAI/store/auth /home/ubuntu/code/GabAIv2/store/auth
```

8878 files (creds.json + Signal Protocol prekeys/sessions). WhatsApp connected on next restart and synced 475 group metadata entries.

### 2. OneCLI vault uninitialized → switched to native credential mode

OneCLI gateway was installed but had no admin user (NextAuth signup is browser-only; postgres `users`, `accounts`, `api_keys` tables all empty). On a headless EC2 host the browser-only signup wasn't practical.

Switched v2 to read credentials from `.env` directly (v1 model). Code changes:

- `src/config.ts` — added `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY` to `readEnvFile()` so the systemd-user service picks them up from `.env`.
- `src/container-runner.ts:buildContainerArgs` — gated OneCLI gateway wiring on `ONECLI_API_KEY`; otherwise pass `CLAUDE_CODE_OAUTH_TOKEN`/`ANTHROPIC_API_KEY` as `-e` env vars to the container.
- `src/modules/approvals/onecli-approvals.ts:startOneCLIApprovalHandler` — early-return when `ONECLI_API_KEY` is empty.

The OneCLI containers (`onecli` + `onecli-postgres-1`) are still running on the host but unused by v2.

### 3. v1 service masked

Old `nanoclaw.service` (pointing at `/home/ubuntu/code/GabAI/dist/index.js`) was already disabled, but the unit file was preserved as `~/.config/systemd/user/nanoclaw.service.disabled-by-v2-migration` and a `mask` symlink (`→ /dev/null`) replaces it. Cannot be started until unmasked.

### 4. Default engage_mode for new wirings → `mention`

`src/modules/permissions/index.ts` previously defaulted new DM wirings to `engage_mode='pattern'` with `engage_pattern='.'` (respond to every message). Changed default to `'mention'` for both group and DM wirings so the bot only fires on `@<AssistantName>`. Existing wirings (Self DM, emacs, CLI) keep their permissive `pattern`/`.` setting from migration.

## Phase 1: Owner + access policy

Owner row inserted:

```sql
INSERT INTO user_roles (user_id, role, granted_at)
VALUES ('whatsapp:17326198829@s.whatsapp.net', 'owner', datetime('now'));
```

Unknown sender policy: `public` on all 3 messaging groups (Self DM, emacs, CLI).

## Phase 2: CLAUDE.local.md cleanup

- `groups/whatsapp_main/CLAUDE.local.md`: trimmed from 309 lines (v1 boilerplate verbatim) to 3 lines (identity only). v2 fragments now cover everything the old file repeated.
- `groups/main/`: removed entirely — orphaned, not referenced by any `agent_groups` row.

## Phase 3: container.json

Both live container.json files (`whatsapp_main`, `_ping-test`) have empty `mcpServers`, empty `packages`, empty `additionalMounts`. Nothing to fix.

## Phase 4: fork customizations

v1 was Ari's fork of `ChabadLabs/GabAI` with 200 commits ahead of upstream, mostly merge-forwards from chabadlabs feature branches (media-ingestion, message-search, container-hardening, lifecycle-hooks, ipc-handler-registry, task-scheduler-fixes, whatsapp-summary). v2 has equivalent installers under `/gabai-core:add-*`. Skipped manual porting — install on demand.

## Smoke test

Test message in WhatsApp Self DM:
- First message after restart: ~75s delay (Baileys finishing keystore sync + 475-group metadata after long offline).
- Container spawn → reply delivered: 5s end-to-end.

Subsequent messages should be near-instant.

## State after migration

- 3 agent groups: `Terminal Agent` (CLI), `emacs` (emacs), `Self` (WhatsApp DM).
- 3 messaging groups: all `unknown_sender_policy='public'`, all wired with `engage_mode='pattern'` + `engage_pattern='.'`.
- 1 owner role: `whatsapp:17326198829@s.whatsapp.net`.
- WhatsApp keystore: `store/auth/` (8878 files).
- Service: `nanoclaw-v2-9de89ba0.service`.
- Credentials: `CLAUDE_CODE_OAUTH_TOKEN` in `.env`, passed directly to container (no OneCLI).
