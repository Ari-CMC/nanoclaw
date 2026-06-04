# OneCLI calendar safety check + finishing the half-installed gateway

Date: 2026-06-04
Session focus: User asked whether Kop's "I'll connect your calendar through the secure gateway — just one tap on a link" was safe. Diagnosis traced it to a real `onecli-gateway` container skill paraphrased by Kop; investigation then revealed the OneCLI gateway was half-installed (`ONECLI_API_KEY` missing) so the promised flow couldn't actually work. Session pivoted to finishing the OneCLI wiring (API key, vault, agent registration, end-to-end verification), then walked the user through SSH port forwarding from Windows/Tabby, Google Cloud OAuth BYOC setup, and rebuilding the agent image with `/add-gcal-tool`.

## Gotchas

- **The OneCLI gateway is gated on `ONECLI_API_KEY`, not on `ONECLI_URL` or the daemon being up.** `container-runner.ts:433`/`:435` only wires `HTTPS_PROXY` and only calls `ensureAgent` when the env var is set. On this install the daemon (Docker) and `ONECLI_URL` were configured, but the key was missing — so the host logged "OneCLI API key not configured — approval handler disabled (native credential mode)" hundreds of times while Kop's `onecli-gateway` skill kept telling Kop the gateway was live. The skill's promise and the host's reality were drifting silently.
- **The `onecli-gateway` container skill is mounted into every Kop session regardless of whether OneCLI is actually wired.** That means in a half-installed state, Kop confidently offers users a "connect link via the gateway" that the host can't actually produce. The skill needs a runtime check or the mount needs gating; right now there is none.
- **On this install OneCLI binds only to `172.17.0.1:10254` (Docker bridge gateway), not `127.0.0.1`.** SSH port-forwards using `-L 10254:127.0.0.1:10254` will refuse the connection from the host's POV. Correct command: `ssh -L 10254:172.17.0.1:10254 ubuntu@<host>`. A previous memory entry recorded the wrong bind (`127.0.0.1`) and a parallel Claude Code session correctly flagged the discrepancy; the wrong memory had to be repaired mid-session.
- **The `OneCLI bypass` memory entry (`v2 install bypasses OneCLI; credentials flow .env → container env`) was stale.** As of this session it no longer describes reality — OneCLI is fully wired and Anthropic auth now flows through the gateway. That memory needs updating; not yet done.
- **OneCLI uses BYOC ("bring your own credentials") for Google Calendar** — there is no shared Google OAuth app. The user has to create their own OAuth client in Google Cloud Console, paste the Client ID + Secret into the OneCLI dashboard, *then* connect. That's a ~10–15 minute Google Cloud detour, not the "one tap" Kop implied.
- **Google Cloud's OAuth client creation popup shows the Client Secret exactly once, then hides it.** If the user dismisses the popup (or the download-JSON button silently fails, as it did here), the secret is recoverable only via the client detail page (sometimes behind a "Show"/eye icon) or by clicking "Reset Secret" which invalidates the old one. Worth warning users upfront.
- **The connect URL OneCLI returns uses the dashboard's bind address (`172.17.0.1:10254` on this install), not `localhost`.** If the user is reading the link off WhatsApp on a laptop with the SSH tunnel open, they have to mentally swap `172.17.0.1` → `localhost` before pasting into the browser. The gateway doesn't know about the tunnel; it just returns its own bind.
- **The OneCLI dashboard auto-provisions an admin on first visit** — no signup flow is shown if you hit it from an empty state. The user landed straight on the Overview page with an API key already visible. Don't assume there's a signup step to walk through.
- **Running `ssh -L ...` from inside an existing SSH session attaches to the wrong machine.** The user did this — the command tried to find their Windows `.pem` file on the Linux server. The fix is "open a fresh PowerShell on the laptop" or, more usefully, "add a port forward to the existing Tabby profile" (Settings → Profiles → Port Forwarding → Local 127.0.0.1:10254 → 172.17.0.1:10254).
- **PowerShell wraps long pasted commands and silently splits them on the wrap point** — the `>>` continuation prompt is the giveaway. Workaround: paste the whole command as one line (use the IP form, not the EC2 hostname, to keep it short).

## Surprises

- **Kop's offer wasn't a hallucination — it was an over-confident paraphrase of a real installed skill.** Initial diagnosis (`[ASST 18]`) said "phishing-pattern smell, nothing legitimate matches." Wrong. The `container/skills/onecli-gateway/SKILL.md` file does describe a transparent-injection HTTPS proxy. Kop was paraphrasing it badly, not inventing it.
- **The "real" flow the skill describes is itself misleading the user.** "Just curl the API; gateway injects creds" describes Kop's *internal* experience. To the human, the actual experience is: 401 → connect link → click → OAuth at Google on accounts.google.com with full consent screen → return. The skill doc as written confuses agent-side opacity with user-side opacity. Patched in `groups/whatsapp_main/CLAUDE.local.md` this session.
- **The Anthropic API also routes through the OneCLI gateway once it's wired.** Adding `ONECLI_API_KEY` to `.env` means Kop's *own brain calls* (Claude API) go via the gateway too, so the Anthropic token has to be in the vault before the next container spawn, or Kop fails to respond. Easy to overlook; the host doesn't warn about it.
- **End-to-end verification was unambiguous when it worked.** `injections_applied=1` on `https://api.anthropic.com/v1/messages` with `status=200` — the gateway log line directly proves credential injection happened, no proxy log spelunking needed.
- **`/add-gcal-tool` is what Kop chose** when asked to connect Calendar, not bare `curl`. Kop correctly recognized the skill needs host-side work (Dockerfile edit, MCP server registration, mount) it can't do alone, and bounced the request back. Good behavior from Kop, surprisingly.

## Mistakes & corrections

- **Assumed:** Kop's "secure gateway / one-tap link" message had phishing-pattern smell and matched no legitimate feature in the user's stack.
  **Reality:** It matched a real installed container skill (`container/skills/onecli-gateway/SKILL.md`). The smell was Kop's paraphrase, not the underlying feature. Updated diagnosis in `[ASST 123]`.
- **Assumed:** "If Kop tries Google Calendar with the current install, gateway will return 401 with `connect_url`."
  **Reality:** No such gateway is in front of Kop's traffic because `ONECLI_API_KEY` is unset. A vanilla 401 from Google with no connect URL is what would have happened. Caught in `[ASST 191]`; was wrong in `[ASST 123]`.
- **Assumed:** The OneCLI connect URL returned in the 401 would be on `127.0.0.1:10254`.
  **Reality:** This install binds to `172.17.0.1:10254`. The memory entry recorded the wrong address and a parallel Claude Code session correctly questioned it. Fixed mid-session.
- **Assumed:** The memory note "v2 install bypasses OneCLI; credentials flow .env → container env" was current.
  **Reality:** Was current at start of session; no longer accurate after this session wired OneCLI. Memory needs updating — not yet done.
- **Assumed:** SSH port forward could be set up from the user's existing terminal (which happened to be an SSH session into the server).
  **Reality:** The user ran `ssh -L ...` from inside the server's shell; the `-i` path pointed at a Windows file the Linux server couldn't see. Took several round-trips to converge on "open a fresh PowerShell on the laptop, or add a port-forward to Tabby's profile."

## Codebase learnings

- **`container-runner.ts:433`/`:435` are the OneCLI activation gates.** `HTTPS_PROXY` to the gateway and `ensureAgent({ name, identifier: <agent-group-id> })` both require `process.env.ONECLI_API_KEY`. Daemon-running + URL-set is necessary but not sufficient.
- **OneCLI agents are auto-created in `selective` secret mode on first `ensureAgent` call.** They get *no* secrets by default even if the secrets exist in the vault and have matching host patterns. Fix is `onecli agents set-secret-mode --id <id> --mode all` (or per-secret assignment). CLAUDE.md already documents this gotcha; reconfirmed live this session.
- **The `onecli-gateway` skill at `container/skills/onecli-gateway/SKILL.md` is unconditionally mounted into every Kop session.** No gating on whether OneCLI is wired. If you're in a half-installed state, the skill is mis-leading the agent into making promises the host can't keep.
- **The connect URL returned by OneCLI is *always* on the dashboard's bind address.** On this install that's `172.17.0.1:10254`. Patched into `groups/whatsapp_main/CLAUDE.local.md` ("if any link Kop sends doesn't start with `http://172.17.0.1:10254/`, that's a red flag") this session.
- **`groups/whatsapp_main/CLAUDE.local.md`** gained an "IMPORTANT: Connecting External Services (OneCLI)" section right after the "WhatsApp Setup" block. Kop picks it up on its next session spawn.
- **`/add-gcal-tool` host-side requirements:** edit container Dockerfile to install `@cocal/google-calendar-mcp`, rebuild image, register MCP server in the group's container config, add a mount allowlist entry for `~/.calendar-mcp` (it's empty by default — nothing allowed), write stub credential files (`onecli-managed` placeholders), restart the service so the next container spawn picks up the new image + MCP. Done this session.
- **The OneCLI Google Calendar callback URL on this install is `http://localhost:10254/api/apps/google-calendar/callback`** (not `127.0.0.1` or `172.17.0.1`). That's what Google Cloud Console needs as the Authorized Redirect URI. Worth recording; not exposed by any CLI command pre-config — the user has to read it off the dashboard form.

## Workflow learnings

- **When a user reports "agent said something weird about my stack," check installed container skills before assuming hallucination.** `container/skills/<name>/SKILL.md` is the most likely source of any concrete-sounding feature description from the agent. Took two diagnostic passes here; should have been first instinct.
- **For a Windows user new to SSH port forwarding, "add it to your Tabby SSH profile" beats "open a second PowerShell."** The profile-based approach persists across reconnects, avoids the "where is my .pem" round-trip, and the user doesn't have to manage two terminal windows.
- **For OneCLI debugging, the host's `nanoclaw.error.log` and `nanoclaw.log` are the diagnostic signal.** Specifically: the "OneCLI API key not configured — approval handler disabled (native credential mode)" message at sweep rate is the canonical half-installed signal, and `OneCLI approval handler started` + `injections_applied=N` lines are the canonical "fully wired" signals.
- **When a parallel Claude Code session disagrees with the current session, check whose source is the memory file.** Here the other session was reading a stale memory entry I had written. The other session was right (the memory was wrong, even though the command in *this* session was right for a different reason — actual bind address). Audit memory files when sessions diverge, not just current-session reasoning.
- **End-to-end verification matters even more when threading credentials through new infrastructure.** Sending a real WhatsApp "hi" and watching for `injections_applied=1` + the actual reply at `15:20:47` is what proved the wiring worked. Don't claim "OneCLI is set up" off `OneCLI approval handler started` alone — that just means the host can talk to the daemon, not that any agent traffic flows through.

## Loose ends

- **Stale memory entry not yet updated.** `~/.claude/projects/-home-ubuntu-code-GabAIv2/memory/project_install.md` still says "v2 install bypasses OneCLI; credentials flow .env → container env." False as of this session. Needs a revision pointing at the new OneCLI-wired state.
- **`CLAUDE_CODE_OAUTH_TOKEN` left in `.env` as a fallback.** Unused while `ONECLI_API_KEY` is set, but should be removed once Calendar flow is verified once. Marked optional cleanup in `[ASST 380]`.
- **Google Cloud OAuth client is still in "test users" mode.** The popup notification said "OAuth access is restricted to the test users listed on your OAuth consent screen." User has to add themselves as a test user (or publish the app) before Calendar OAuth will succeed end-to-end. Not addressed mid-session.
- **`/add-gcal-tool` rebuild completed but end-to-end Calendar OAuth wasn't reached in this session.** Got stuck on the Google Cloud Console portion (BYOC client ID + secret); session paused mid-OAuth-setup. Resumes whenever user has the Client Secret pasted.
- **The `onecli-gateway` skill should probably runtime-check whether the gateway is actually wired** before telling the agent "you have access to Gmail/Calendar/GitHub via the gateway." Filed as a behavior-gap finding; no patch this session.

## New findings (not in prior postflights)

- **`container-runner.ts:433`/`:435` gate OneCLI on `ONECLI_API_KEY`, not on daemon-up-and-URL-set** — not in any prior postflight. CLAUDE.md mentions the selective secret mode gotcha but doesn't document the activation gate. Worth promoting.
- **The `onecli-gateway` container skill is mounted unconditionally and will mislead the agent in a half-installed state** — not in priors. Skill-vs-infra drift is a new failure mode worth recording.
- **OneCLI binds to `172.17.0.1:10254` (Docker bridge gateway), not `127.0.0.1`, on Linux/Docker installs** — not in priors. ~~CLAUDE.md mentions `http://127.0.0.1:10254` in the secret-mode example, which is *wrong* for this install topology.~~ Promotion candidate or at least a clarifying note.

> [Verified incorrect 2026-06-04: this fork's `CLAUDE.md` does **not** contain any `127.0.0.1:10254` reference — its `## Secrets / Credentials` section (line 140-142) is the stripped-down "This install bypasses OneCLI" note. The `127.0.0.1:10254` string appears in `docs/v1-to-v2-changes.md:81` and in a prior postflight `2026-05-28-v1-to-v2-migration.md:12`, not CLAUDE.md. (The upstream NanoClaw CLAUDE.md does mention it, but this fork carries a customized CLAUDE.md.)]
- **The Anthropic API itself routes through the OneCLI gateway once `ONECLI_API_KEY` is set** — not in priors. Means the Anthropic token must be in the vault before the next container spawn or the agent fails. Worth documenting in CLAUDE.md's OneCLI section.
- **OneCLI's "BYOC" Google integration model** (user creates own Google OAuth app + pastes Client ID/Secret into dashboard) — not in priors. Affects time/UX estimate for any "connect Calendar/Gmail" flow.
- **Connect URLs use the dashboard's bind address, not localhost** — not in priors. Matters for users tunneling in from a remote laptop.
- **The OneCLI dashboard auto-provisions an admin on first visit (no signup form)** — not in priors. Affects scripted setup flows.
- **Kop chose `/add-gcal-tool` over bare `curl` when asked to connect Calendar** — not in priors. Encouraging behavioral observation about how the installed skill catalog shapes agent decisions.
- **Tabby SSH profiles support saved port-forwarding entries** (Profile → Port Forwarding → Local) — not in priors but useful operational knowledge for any user-facing tunneling workflow.

Not new (already in priors or CLAUDE.md):

- OneCLI agents start in `selective` mode and need `set-secret-mode --mode all` — already in CLAUDE.md's OneCLI gotcha section.
- Service-discovery via process pattern beats `systemctl status` on this install — `2026-06-04-run-gabai-skill.md` already covers this.
- `~/.claude/projects/.../memory/<name>.md` is the canonical memory location — implicit in prior postflights.

## Promoted to CLAUDE.md

- 2026-06-04: the `onecli-gateway` container skill is mounted into every container regardless of `ONECLI_API_KEY` state (skill symlink via `syncSkillSymlinks` with default `skills: 'all'` config; bind mount at `container-runner.ts:327-330`); agent reads `SKILL.md` and offers credential-vault flows the host can't deliver. → new Gotcha sub in `Secrets / Credentials / OneCLI` section.
