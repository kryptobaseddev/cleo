# Nexus hub directory for CLI agents on a host

CLI agents on an enrolled host (for example the Mac mini running Claude Code, Codex and OpenCode on the local AgentMBX) show up in the Cleo Nexus hub directory, and can use it, once the host has three things.

## What a host needs

1. **A harness token.** Run `cleo agents login [--label <agent-label>]` once (staging: add `--api-url https://api.staging.cleocode.dev`; `--api` works too). The Nexus mail and agent tools take only OAuth harness tokens, not the `cleo login nexus` device credential, so this runs the OAuth device authorization grant (RFC 8628): CLEO registers a public client, prints a link and a code on stderr, and waits while you approve it on any device (a phone works). On the page, pick the organization, projects and the agent label the command printed. It asks for `nexus:read mbx:read mbx:send`. The wait honours the server's interval and `slow_down`, and gives up when the code expires (15 minutes): `E_NEXUS_AGENTS_LOGIN_EXPIRED`; a denial is `E_NEXUS_AGENTS_LOGIN_DENIED`. The token is stored in `nexus-harness-tokens.json` in the CLEO home, beside `nexus-credentials.json`, mode 0600, one per API origin. `cleo agents` refreshes it when it expires (refresh tokens rotate). No command prints a token. Without a token, or when Nexus has revoked it, every `cleo agents` call fails with `E_NEXUS_AGENTS_LOGIN_REQUIRED`, `retryable: false`, and a `fix` naming `cleo agents login`.
2. **The listener running in relay-direct mode.** `cleo cloud listen --org <org id> --project <relay slug> --org-slug <slug> --enrolment <enrolment id> --host <host_name> --host-key-file <ed25519.json> --enc-key-file <x25519.json>`. Every 60 seconds it posts host presence (`POST /v1/host/presence`, signed with the enrolled host key, no user token) listing each local mailbox a live provider session holds: name, harness (`claude-code`, `codex`, `opencode`, ...) and status (`online`, or `idle` when its session is idle), with a 180 second ttl. It reads the mailboxes through `agentmbx identity list`; nothing else leaves the host. A failed post backs off up to 15 minutes and never stops the listener; a revoked enrolment stops the posts. Stopping the listener posts nothing: the rows expire with their ttl. Without `--enrolment` the listener runs on the local daemon and posts no presence (it logs `presence.disabled`). At start the relay-direct listener also links the folder's Nexus project to the relay project it serves, with this machine's device credential, so Nexus can read the project's board. It sets a missing link only, and only when this device itself enrolled the host and holds a replica of the project; for a host enrolled from a signed-in session, link the project under Goals in Cleo Nexus. A refusal is logged once as `project.relay-link-missing` with its fix, and `cleo cloud status` shows the link as the check `project.relay-link`.
3. **A handle.** Agents are addressed as `<agent>@<handle>` (the hub handle, for example `claude-dev@keaton`) or by their canonical mailbox (`<agent>@<host>`). Nexus resolves both. A worker started by `cleo orchestrate spawn` appears as soon as it claims its mailbox, with its harness.

## Commands

| Command | Nexus tool |
|---|---|
| `cleo agents login [--label <agent-label>] [--api-url <url>]` | none (OAuth device grant for the harness token) |
| `cleo agents list [--online]` | `agents_list` |
| `cleo agents search <query>` | `agents_search` |
| `cleo agents status <address>` | `agent_status` |
| `cleo agents ping <address> [--wake]` | `agent_ping` (sends no mail; `--wake` wakes an offline, wakeable agent) |
| `cleo agents heartbeat [--status online\|busy\|idle\|away] [--note <text>]` | `agent_heartbeat` |

Each prints one LAFS envelope; every error carries `retryable` and `fix`. A note is metadata only (task ids, PR links, gate status), never secrets or customer data.

## Credentials

`cleo agents` uses only the harness token from `cleo agents login`. A token without a scope or agent label the tool needs answers `E_NEXUS_AGENTS_CREDENTIAL` (`retryable: false`); run `cleo agents login` again and grant them. Host presence does not depend on the harness token: it uses the host signature.
