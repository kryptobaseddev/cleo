# Nexus hub directory for CLI agents on a host

CLI agents on an enrolled host (for example the Mac mini running Claude Code, Codex and OpenCode on the local AgentMBX) show up in the Cleo Nexus hub directory, and can use it, once the host has three things.

## What a host needs

1. **A Nexus login.** Run `cleo login nexus` (staging: `cleo login nexus --api-url https://api.staging.cleocode.dev`). `cleo agents` uses the device credential this stores, the same one `cleo cloud` uses. Without it every `cleo agents` call fails with `E_NEXUS_NOT_SIGNED_IN`, `retryable: false`, and a `fix` naming the exact login command.
2. **The listener running in relay-direct mode.** `cleo cloud listen --org <org id> --project <relay slug> --org-slug <slug> --enrolment <enrolment id> --host <host_name> --host-key-file <ed25519.json> --enc-key-file <x25519.json>`. Every 60 seconds it posts host presence (`POST /v1/host/presence`, signed with the enrolled host key, no user token) listing each local mailbox a live provider session holds: name, harness (`claude-code`, `codex`, `opencode`, ...) and status (`online`, or `idle` when its session is idle), with a 180 second ttl. It reads the mailboxes through `agentmbx identity list`; nothing else leaves the host. A failed post backs off up to 15 minutes and never stops the listener; a revoked enrolment stops the posts. Stopping the listener posts nothing: the rows expire with their ttl. Without `--enrolment` the listener runs on the local daemon and posts no presence (it logs `presence.disabled`).
3. **A handle.** Agents are addressed as `<agent>@<handle>` (the hub handle, for example `claude-dev@keaton`) or by their canonical mailbox (`<agent>@<host>`). Nexus resolves both. A worker started by `cleo orchestrate spawn` appears as soon as it claims its mailbox, with its harness.

## Commands

| Command | Nexus tool |
|---|---|
| `cleo agents list [--online]` | `agents_list` |
| `cleo agents search <query>` | `agents_search` |
| `cleo agents status <address>` | `agent_status` |
| `cleo agents ping <address> [--wake]` | `agent_ping` (sends no mail; `--wake` wakes an offline, wakeable agent) |
| `cleo agents heartbeat [--status online\|busy\|idle\|away] [--note <text>]` | `agent_heartbeat` |

Each prints one LAFS envelope; every error carries `retryable` and `fix`. A note is metadata only (task ids, PR links, gate status), never secrets or customer data.

## Known limit

The Nexus mail tools currently accept only OAuth harness tokens. Until Nexus accepts the CLI device credential for them, `cleo agents` answers `E_NEXUS_AGENTS_CREDENTIAL` (`retryable: false`). Host presence does not depend on this: it uses the host signature.
