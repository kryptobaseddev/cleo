// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Read-only bound session resolution for `cleo-store` (ADR-101 Stage 1).
//!
//! Mirrors the provable read-only paths of
//! `packages/core/src/sessions/terminal-identity.ts` (`TERMINAL_KEY_SOURCES`,
//! `resolveTerminalKeys`, `resolveAncestor`, `programName`,
//! `isCommandStringShell`), `packages/core/src/store/session-store.ts`
//! (`resolveBoundSession`, `splitTerminalKeys`, `resolveTerminalBinding`,
//! `sessionHoldsStaleClaim`), and
//! `packages/cleo/src/dispatch/middleware/session-resolver.ts` without writing
//! any binding row, heartbeat, or audit record:
//!
//! 1. Explicit env session ID (`CLEO_SESSION_ID` & co.) found in
//!    `main.tasks_sessions` (with no `CLEO_AGENT_ID` mismatch, no grade mode,
//!    and no stale claim lease due for renewal).
//! 2. Read-only `main.session_terminal_bindings` lookup following the exact
//!    `terminal-identity.ts` + `splitTerminalKeys` precedence:
//!    - `agent` (`<provider|worktree>|agent:<CLEO_AGENT_ID>`)
//!    - `worktree` (`worktree:<realpath>`)
//!    - `provider` (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`,
//!      `GEMINI_SESSION_ID`, `CURSOR_CONVERSATION_ID`, `KIMI_CODE_SESSION_ID`,
//!      `OPENCODE_SESSION_ID`, `ANTIGRAVITY_CONVERSATION_ID`)
//!    - `pane` (`TMUX_PANE`, `ZELLIJ_PANE_ID`, `WEZTERM_PANE`)
//!    - `tab` (`WT_SESSION`, `ITERM_SESSION_ID`, `TERM_SESSION_ID`,
//!      `KITTY_WINDOW_ID`, `GNOME_TERMINAL_SCREEN`, `KONSOLE_DBUS_SESSION`,
//!      `GITHUB_RUN_ID`, `CI_JOB_ID`, `SSH_TTY`)
//!
//! Every case that could mutate the DB (provider adoption write, crash-resume
//! audit receipt, claim-lease heartbeat) or depend on process-table state that
//! cannot be proven equal to Node (`CLEO_AGENT_ID` without provider/worktree,
//! `KNOWN_HARNESSES` ancestor shadowing a coarse pane/tab key, sessions with
//! process-anchored bindings, `process`/`ppid` binding rows, unknown env
//! session ID, grade mode) falls back to Node cleanly before any stdout bytes
//! are emitted. So does every caller Node may refuse (T15876): another agent
//! name or conversation, an exported id that may need an explicit resume
//! (T16276), an indirect binding to an idle session, and a provider ID that may
//! belong to an outer harness.

use crate::{StoreError, utc_rfc3339_millis};
use rusqlite::{Connection, OptionalExtension};
use std::path::Path;
use std::time::{Duration, SystemTime};

/// Default task claim lease duration (30 minutes), matching
/// `DEFAULT_TASK_CLAIM_LEASE_MS` in `packages/core/src/store/task-claim.ts`.
const DEFAULT_CLAIM_LEASE_MS: u64 = 30 * 60 * 1000;

/// Idle time after which only a direct binding resolves a session, matching
/// `DEFAULT_UNOWNED_AFTER_MINUTES` in `packages/core/src/store/task-claim.ts`.
const DEFAULT_UNOWNED_AFTER_MS: u64 = 60 * 60 * 1000;

/// Maximum ancestor depth walked by `resolveAncestor` (`PPID_CHAIN_MAX_DEPTH`
/// in `packages/core/src/sessions/terminal-identity.ts`).
const PPID_CHAIN_MAX_DEPTH: usize = 12;

/// Environment keys consulted for an explicit CLEO session ID, in precedence
/// order (`SESSION_ENV_KEY_PRECEDENCE` in `packages/core/src/sessions/session-id.ts`).
const SESSION_ENV_KEYS: [&str; 4] = [
    "CLEO_SESSION_ID",
    "CLEO_SESSION",
    "CLAUDE_SESSION_ID",
    "AIDER_SESSION_ID",
];

/// Category of an environment-derived terminal identity key
/// (`TerminalKeySource.kind` in `packages/core/src/sessions/terminal-identity.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TerminalKeyKind {
    /// Agent harness session (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, ...).
    Provider,
    /// Terminal multiplexer pane (`TMUX_PANE`, `ZELLIJ_PANE_ID`, `WEZTERM_PANE`).
    Multiplexer,
    /// Terminal tab, CI job, or SSH login (`ITERM_SESSION_ID`, `TERM_SESSION_ID`, `GITHUB_RUN_ID`, ...).
    Terminal,
}

/// One row of `TERMINAL_KEY_SOURCES` (`packages/core/src/sessions/terminal-identity.ts`).
#[derive(Debug, Clone, Copy)]
struct TerminalKeySource {
    env_var: &'static str,
    kind: TerminalKeyKind,
    qualifiers: &'static [&'static str],
}

/// Exact mirror of `TERMINAL_KEY_SOURCES` in
/// `packages/core/src/sessions/terminal-identity.ts`, in precedence order.
const TERMINAL_KEY_SOURCES: [TerminalKeySource; 19] = [
    TerminalKeySource {
        env_var: "CLAUDE_CODE_SESSION_ID",
        kind: TerminalKeyKind::Provider,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "CODEX_THREAD_ID",
        kind: TerminalKeyKind::Provider,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "GEMINI_SESSION_ID",
        kind: TerminalKeyKind::Provider,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "CURSOR_CONVERSATION_ID",
        kind: TerminalKeyKind::Provider,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "KIMI_CODE_SESSION_ID",
        kind: TerminalKeyKind::Provider,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "OPENCODE_SESSION_ID",
        kind: TerminalKeyKind::Provider,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "ANTIGRAVITY_CONVERSATION_ID",
        kind: TerminalKeyKind::Provider,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "TMUX_PANE",
        kind: TerminalKeyKind::Multiplexer,
        qualifiers: &["TMUX"],
    },
    TerminalKeySource {
        env_var: "ZELLIJ_PANE_ID",
        kind: TerminalKeyKind::Multiplexer,
        qualifiers: &["ZELLIJ_SESSION_NAME"],
    },
    TerminalKeySource {
        env_var: "WEZTERM_PANE",
        kind: TerminalKeyKind::Multiplexer,
        qualifiers: &["WEZTERM_UNIX_SOCKET"],
    },
    TerminalKeySource {
        env_var: "WT_SESSION",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "ITERM_SESSION_ID",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "TERM_SESSION_ID",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "KITTY_WINDOW_ID",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &["KITTY_PID"],
    },
    TerminalKeySource {
        env_var: "GNOME_TERMINAL_SCREEN",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "KONSOLE_DBUS_SESSION",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &["KONSOLE_DBUS_SERVICE"],
    },
    TerminalKeySource {
        env_var: "GITHUB_RUN_ID",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &["GITHUB_RUN_ATTEMPT", "GITHUB_JOB"],
    },
    TerminalKeySource {
        env_var: "CI_JOB_ID",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &[],
    },
    TerminalKeySource {
        env_var: "SSH_TTY",
        kind: TerminalKeyKind::Terminal,
        qualifiers: &["SSH_CONNECTION"],
    },
];

/// Exact mirror of `KNOWN_HARNESSES` in `terminal-identity.ts`.
const KNOWN_HARNESSES: [&str; 10] = [
    "claude",
    "codex",
    "aider",
    "gemini",
    "kimi",
    "kimi-code",
    "cursor-agent",
    "amp",
    "opencode",
    "agy",
];

/// Mirror of `isSharedServer` (`SHARED_SERVER_MODES`) in `terminal-identity.ts`:
/// a harness program running as a server several agents share (T15662).
fn is_shared_server(program: &str, args: Option<&str>) -> bool {
    let modes: &[&str] = match program {
        "opencode" => &["serve", "web", "acp"],
        "agy" => &["server", "acp", "agentview", "--hub"],
        _ => return false,
    };
    args.is_none_or(|a| a.split_whitespace().any(|t| modes.contains(&t)))
}

/// `LAUNCHER_PIDS_ENV` in `terminal-identity.ts`: the pids of CLEO's own
/// launcher shells, which are never the caller (T15661).
const LAUNCHER_PIDS_ENV: &str = "CLEO_LAUNCHER_PIDS";

/// Exact mirror of `OWNER_PROCESS_SHELLS` in `terminal-identity.ts`.
const OWNER_PROCESS_SHELLS: [&str; 12] = [
    "sh",
    "bash",
    "zsh",
    "dash",
    "fish",
    "ksh",
    "tcsh",
    "csh",
    "pwsh",
    "powershell",
    "nu",
    "xonsh",
];

/// Exact mirror of `ANCESTOR_WRAPPERS` in `terminal-identity.ts`.
const ANCESTOR_WRAPPERS: [&str; 23] = [
    "env",
    "timeout",
    "gtimeout",
    "nohup",
    "nice",
    "time",
    "xargs",
    "stdbuf",
    "sudo",
    "doas",
    "npm",
    "npm-cli",
    "npx",
    "npx-cli",
    "pnpm",
    "pnpx",
    "yarn",
    "bunx",
    "corepack",
    "mise",
    "cleo",
    "cleo-warm",
    "opencode-pty",
];

/// Exact mirror of `INIT_PROCESSES` in `terminal-identity.ts`.
const INIT_PROCESSES: [&str; 3] = ["launchd", "systemd", "init"];

/// Shell options whose next token is their argument (`SHELL_OPTIONS_WITH_ARGUMENT`).
const SHELL_OPTIONS_WITH_ARGUMENT: [&str; 6] = ["-o", "+o", "-O", "+O", "--rcfile", "--init-file"];

/// `PowerShell` command-string switches (`PWSH_COMMAND_SWITCHES`).
const PWSH_COMMAND_SWITCHES: [&str; 7] = [
    "-c",
    "-command",
    "-commandwithargs",
    "-cwa",
    "-e",
    "-ec",
    "-encodedcommand",
];

/// Resolved session identity and lineage inputs for LAFS envelope `meta`.
#[derive(Debug, Clone)]
pub struct ResolvedSession {
    /// Bound session ID validated against `main.tasks_sessions` (if any).
    pub bound_session_id: Option<String>,
    /// Raw env session ID from `SESSION_ENV_KEYS` (used by `createCliMeta`).
    pub env_session_id: Option<String>,
    /// Explicit `CLEO_ORIGIN_SESSION_ID` / `CLEO_SESSION_ORIGIN_ID` override.
    pub origin_override: Option<String>,
    /// Explicit `CLEO_EXECUTION_SESSION_ID` / `CLEO_SESSION_EXECUTION_ID` override.
    pub execution_override: Option<String>,
}

/// One process-table entry used by the read-only ancestor guard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessRow {
    /// Parent process ID.
    pub ppid: u32,
    /// Executable base name (without leading `-`).
    pub command: String,
    /// Full command line, if readable.
    pub args: Option<String>,
}

/// Classification of the caller's ancestor anchor when `CLEO_AGENT_ID` is unset.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AncestorKind {
    /// No anchor (init, generic host like `node`/`vitest`, or Windows).
    None,
    /// A long-lived interactive or script shell (`zsh`, `bash`, ...).
    Shell,
    /// A recognized single-agent harness (`claude`, `codex`, `kimi`, ...).
    Harness,
    /// Process table could not be inspected reliably -> must fall back.
    Unverifiable,
}

/// Read the first non-empty env var from `keys` without trimming
/// (matching `resolveSessionIdFromEnv` in `packages/core/src/sessions/session-id.ts`).
fn first_env<F>(keys: &[&str], get_env: &F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    keys.iter()
        .find_map(|key| get_env(key).filter(|v| !v.is_empty()))
}

/// Read a trimmed, non-empty env var value (matching `envValue` in
/// `packages/core/src/sessions/terminal-identity.ts`).
fn env_value<F>(key: &str, get_env: &F) -> Option<String>
where
    F: Fn(&str) -> Option<String>,
{
    get_env(key)
        .map(|v| v.trim().to_owned())
        .filter(|v| !v.is_empty())
}

/// Derive all environment-backed terminal identity keys in exact
/// `TERMINAL_KEY_SOURCES` precedence order.
#[must_use]
pub fn resolve_env_terminal_keys<F>(get_env: &F) -> Vec<(TerminalKeyKind, String)>
where
    F: Fn(&str) -> Option<String>,
{
    let mut keys = Vec::new();
    for source in TERMINAL_KEY_SOURCES {
        let Some(value) = env_value(source.env_var, get_env) else {
            continue;
        };
        let mut parts: Vec<String> = source
            .qualifiers
            .iter()
            .filter_map(|q| env_value(q, get_env))
            .collect();
        parts.push(value);
        keys.push((
            source.kind,
            format!("env:{}={}", source.env_var, parts.join("|")),
        ));
    }
    keys
}

/// Base name of a path-like token without a leading login-shell `-`.
fn base_name(token: &str) -> &str {
    let name = token.rsplit('/').next().unwrap_or(token);
    name.strip_prefix('-').unwrap_or(name)
}

/// Mirror `RUNTIME_PATTERN` in `terminal-identity.ts`:
/// `/^(node|nodejs|bun|deno|python[0-9.]*|pypy[0-9.]*|ruby|java|php|perl)$/`.
fn is_runtime_name(head: &str) -> bool {
    if matches!(
        head,
        "node" | "nodejs" | "bun" | "deno" | "ruby" | "java" | "php" | "perl"
    ) {
        return true;
    }
    for prefix in ["python", "pypy"] {
        if let Some(rest) = head.strip_prefix(prefix)
            && rest.bytes().all(|b| b.is_ascii_digit() || b == b'.')
        {
            return true;
        }
    }
    false
}

/// Strip `.js`, `.cjs`, `.mjs`, `.ts`, `.cts`, `.mts`, or `.py` suffix.
fn strip_script_ext(name: &str) -> &str {
    for ext in [".cjs", ".mjs", ".cts", ".mts", ".js", ".ts", ".py"] {
        if let Some(stem) = name.strip_suffix(ext) {
            return stem;
        }
    }
    name
}

/// Mirror `programName` in `packages/core/src/sessions/terminal-identity.ts`.
#[must_use]
pub fn program_name(command_line: &str) -> String {
    let tokens: Vec<&str> = command_line.split_whitespace().collect();
    let head = base_name(tokens.first().copied().unwrap_or(""));
    if !is_runtime_name(head) {
        return head.to_owned();
    }
    let mut i = 1;
    while i < tokens.len() {
        let token = tokens[i];
        if token == "-m" {
            let next = tokens.get(i + 1).copied().unwrap_or(head);
            return next.split('.').next().unwrap_or(head).to_owned();
        }
        if token.starts_with('-') {
            i += 1;
            continue;
        }
        return strip_script_ext(base_name(token)).to_owned();
    }
    head.to_owned()
}

/// Mirror `isCommandStringShell` in `packages/core/src/sessions/terminal-identity.ts`.
#[must_use]
pub fn is_command_string_shell(args: &str) -> bool {
    let tokens: Vec<&str> = args.split_whitespace().collect();
    let shell = program_name(args);
    let mut first = 1usize;
    if is_runtime_name(base_name(tokens.first().copied().unwrap_or(""))) {
        while first < tokens.len() && tokens[first].starts_with('-') {
            first += 1;
        }
        first += 1;
    }
    let rest = tokens.get(first..).unwrap_or(&[]);
    if shell == "pwsh" || shell == "powershell" {
        return rest
            .iter()
            .any(|t| PWSH_COMMAND_SWITCHES.contains(&t.to_ascii_lowercase().as_str()));
    }
    let mut i = 0;
    while i < rest.len() {
        let token = rest[i];
        if token == "--" {
            return false;
        }
        if token == "--command" || token == "--commands" {
            return true;
        }
        if SHELL_OPTIONS_WITH_ARGUMENT.contains(&token) {
            i += 2;
            continue;
        }
        if token.starts_with("--") {
            i += 1;
            continue;
        }
        let bytes = token.as_bytes();
        if bytes.len() < 2
            || (bytes[0] != b'-' && bytes[0] != b'+')
            || !bytes[1..].iter().all(u8::is_ascii_alphabetic)
        {
            return false;
        }
        if bytes[0] == b'-' && token[1..].contains('c') {
            return true;
        }
        i += 1;
    }
    false
}

/// Classify the caller's ancestor anchor (when `CLEO_AGENT_ID` is unset).
///
/// The process-row reader is injectable so tests can exercise every branch
/// deterministically. `launcher_pids` are CLEO's own launcher shells, which are
/// skipped (T15661).
///
/// `any_harness` answers for a provider key instead: like `chooseProvider`, the
/// walk passes shells and unknown programs, and any known harness above the
/// caller (a shared server too) is reported, since only Node decides whether
/// that harness exported the key.
#[must_use]
pub fn classify_ancestor_anchor<F>(
    start_ppid: u32,
    launcher_pids: &[u32],
    any_harness: bool,
    read_row: &F,
) -> AncestorKind
where
    F: Fn(u32) -> Option<ProcessRow>,
{
    let mut pid = start_ppid;
    for depth in 0..PPID_CHAIN_MAX_DEPTH {
        if pid <= 1 {
            return AncestorKind::None;
        }
        let Some(row) = read_row(pid) else {
            // If we cannot inspect even our immediate parent on Unix, we cannot
            // prove no harness sits above us -> fall back conservatively.
            return if depth == 0 || any_harness {
                AncestorKind::Unverifiable
            } else {
                AncestorKind::None
            };
        };
        let program = program_name(row.args.as_deref().unwrap_or(&row.command));
        if INIT_PROCESSES.contains(&program.as_str())
            || INIT_PROCESSES.contains(&row.command.as_str())
        {
            return AncestorKind::None;
        }
        if any_harness {
            if KNOWN_HARNESSES.contains(&program.as_str()) {
                return AncestorKind::Harness;
            }
        } else if OWNER_PROCESS_SHELLS.contains(&program.as_str()) {
            let Some(ref args) = row.args else {
                return AncestorKind::None;
            };
            if !launcher_pids.contains(&pid) && !is_command_string_shell(args) {
                return AncestorKind::Shell;
            }
        } else if !ANCESTOR_WRAPPERS.contains(&program.as_str()) {
            // Reached only without a provider key, so a shared server names nobody.
            if KNOWN_HARNESSES.contains(&program.as_str())
                && !is_shared_server(&program, row.args.as_deref())
            {
                return AncestorKind::Harness;
            }
            return AncestorKind::None;
        }
        pid = row.ppid;
    }
    AncestorKind::None
}

/// Read one process-table row natively on Linux via `/proc/<pid>/stat` and
/// `/proc/<pid>/cmdline` (zero spawns, zero `unsafe`).
#[cfg(target_os = "linux")]
fn read_live_process_row(pid: u32) -> Option<ProcessRow> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if close <= open {
        return None;
    }
    let comm = base_name(&stat[open + 1..close]).to_owned();
    let after = stat.get(close + 1..)?.trim_start();
    let mut fields = after.split_whitespace();
    let _state = fields.next()?;
    let ppid: u32 = fields.next()?.parse().ok()?;
    let args = std::fs::read(format!("/proc/{pid}/cmdline"))
        .ok()
        .and_then(|bytes| {
            let trimmed = bytes.strip_suffix(b"\0").unwrap_or(&bytes);
            if trimmed.is_empty() {
                return None;
            }
            let joined = trimmed
                .split(|&b| b == 0)
                .filter(|part| !part.is_empty())
                .map(|part| String::from_utf8_lossy(part).into_owned())
                .collect::<Vec<_>>()
                .join(" ");
            (!joined.is_empty()).then_some(joined)
        });
    let command = args
        .as_deref()
        .and_then(|a| a.split_whitespace().next())
        .map(|t| base_name(t).to_owned())
        .unwrap_or(comm);
    Some(ProcessRow {
        ppid,
        command,
        args,
    })
}

/// Read one process-table row on non-Linux Unix (e.g. macOS) via `ps` with the
/// exact pinned locale used by `terminal-identity.ts`. Only consulted on the
/// coarse (`pane`/`tab`) fallback tier when no worktree or provider key resolved.
#[cfg(all(unix, not(target_os = "linux")))]
fn read_live_process_row(pid: u32) -> Option<ProcessRow> {
    let output = std::process::Command::new("ps")
        .args(["-o", "ppid=", "-o", "args=", "-p", &pid.to_string()])
        .env("LC_ALL", "C")
        .env("TZ", "UTC")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let first_ws = trimmed.find(char::is_whitespace);
    let (ppid_str, args_str) = match first_ws {
        Some(idx) => (&trimmed[..idx], trimmed[idx..].trim()),
        None => (trimmed, ""),
    };
    let ppid: u32 = ppid_str.parse().ok()?;
    let args = (!args_str.is_empty()).then(|| args_str.to_owned());
    let command = args
        .as_deref()
        .and_then(|a| a.split_whitespace().next())
        .map(|t| base_name(t).to_owned())
        .unwrap_or_default();
    Some(ProcessRow {
        ppid,
        command,
        args,
    })
}

/// Inspect the live process's ancestor anchor (zero spawns on Linux via
/// `/proc`, `AncestorKind::None` on Windows matching Node's `win32` return).
/// `any_harness` as in [`classify_ancestor_anchor`].
#[must_use]
#[cfg_attr(not(unix), allow(unused_variables))]
pub fn detect_live_ancestor_anchor(any_harness: bool) -> AncestorKind {
    #[cfg(unix)]
    {
        let ppid = std::os::unix::process::parent_id();
        let launcher_pids: Vec<u32> = std::env::var(LAUNCHER_PIDS_ENV)
            .unwrap_or_default()
            .split_whitespace()
            .filter_map(|pid| pid.parse().ok())
            .collect();
        classify_ancestor_anchor(ppid, &launcher_pids, any_harness, &read_live_process_row)
    }
    #[cfg(not(unix))]
    {
        // Matches `if (process.platform === 'win32') return null` in terminal-identity.ts.
        AncestorKind::None
    }
}

/// Resolve the configured claim lease length in milliseconds.
fn claim_lease_ms<F>(get_env: &F) -> u64
where
    F: Fn(&str) -> Option<String>,
{
    if let Some(raw) = get_env("CLEO_CLAIM_LEASE_MINUTES")
        && !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit())
        && let Ok(minutes) = raw.parse::<u64>()
        && minutes > 0
    {
        return minutes.saturating_mul(60_000);
    }
    DEFAULT_CLAIM_LEASE_MS
}

/// Compute `now + half_lease` as ISO-8601 UTC millisecond string.
fn half_lease_cutoff_iso<F>(now: SystemTime, get_env: &F) -> String
where
    F: Fn(&str) -> Option<String>,
{
    let half_ms = claim_lease_ms(get_env) / 2;
    let cutoff = now
        .checked_add(Duration::from_millis(half_ms))
        .unwrap_or(now);
    utc_rfc3339_millis(cutoff)
}

/// Session row fields consulted during read-only session resolution.
struct SessionMetaRow {
    status: String,
    grade_mode: bool,
    agent_handle: Option<String>,
    agent_identifier: Option<String>,
    started_at: Option<String>,
    last_activity: Option<String>,
}

/// Look up a session row by id in `main.tasks_sessions`.
fn load_session_meta(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<SessionMetaRow>, StoreError> {
    let row = conn
        .query_row(
            "SELECT status, COALESCE(grade_mode, 0), agent_handle, agent_identifier,
                    started_at, last_activity
             FROM main.tasks_sessions
             WHERE id = ?1
             LIMIT 1",
            [session_id],
            |r| {
                let status: String = r.get(0)?;
                let grade_mode: i64 = r.get(1)?;
                let agent_handle: Option<String> = r.get(2)?;
                let agent_identifier: Option<String> = r.get(3)?;
                Ok(SessionMetaRow {
                    status,
                    grade_mode: grade_mode != 0,
                    agent_handle,
                    agent_identifier,
                    started_at: r.get(4)?,
                    last_activity: r.get(5)?,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// One row from `main.session_terminal_bindings`.
struct BindingRow {
    session_id: String,
    bound_by_provider: bool,
}

/// Read one terminal binding row by `binding_key`.
fn read_binding(conn: &Connection, binding_key: &str) -> Result<Option<BindingRow>, StoreError> {
    let row = conn
        .query_row(
            "SELECT session_id, COALESCE(bound_by_provider, 0)
             FROM main.session_terminal_bindings
             WHERE binding_key = ?1
             LIMIT 1",
            [binding_key],
            |r| {
                let session_id: String = r.get(0)?;
                let bound_by_provider: i64 = r.get(1)?;
                Ok(BindingRow {
                    session_id,
                    bound_by_provider: bound_by_provider != 0,
                })
            },
        )
        .optional()?;
    Ok(row)
}

/// Whether `session_id` has any process-anchored binding row (`harness:...`,
/// `proc:...`, or `ppid:...`). When `false`, `isSessionProvenGone(session_id)`
/// is provably `false` without querying the OS process table.
fn session_has_process_binding(conn: &Connection, session_id: &str) -> Result<bool, StoreError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.session_terminal_bindings
             WHERE session_id = ?1
               AND (
                 binding_key LIKE 'harness:%'
                 OR binding_key LIKE 'proc:%'
                 OR binding_key LIKE 'ppid:%'
               )
             LIMIT 1",
            [session_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(exists.is_some())
}

/// Whether an earlier session, still active, also names this conversation
/// (T15649 kept its row). Node decides whether it disputes the binding (T15876).
fn has_earlier_holder(
    conn: &Connection,
    provider_key: &str,
    session_id: &str,
) -> Result<bool, StoreError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.session_terminal_bindings b
             JOIN main.tasks_sessions s ON s.id = b.session_id
             WHERE instr(b.binding_key, ?1 || '|session:') = 1
               AND b.bound_by_provider = 1
               AND b.session_id <> ?2
               AND s.status = 'active'
               AND s.started_at < (SELECT started_at FROM main.tasks_sessions WHERE id = ?2)
             LIMIT 1",
            [provider_key, session_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(exists.is_some())
}

/// The provider conversation keys among the caller's terminal identity keys.
fn provider_keys(keys: &[(TerminalKeyKind, String)]) -> Vec<&str> {
    keys.iter()
        .filter(|(kind, _)| *kind == TerminalKeyKind::Provider)
        .map(|(_, key)| key.as_str())
        .collect()
}

/// Whether `matchesCaller` in `session-store.ts` provably accepts this caller:
/// its agent name is the session's (Node alone judges a starter's other name), and every
/// provider conversation bound to the session is the caller's only one.
/// `false` means "let Node decide", not "refused".
fn caller_matches(
    conn: &Connection,
    session_id: &str,
    meta: &SessionMetaRow,
    agent_id: Option<&str>,
    provider_keys: &[&str],
) -> Result<bool, StoreError> {
    let name = [&meta.agent_identifier, &meta.agent_handle]
        .into_iter()
        .find_map(|n| n.as_deref().filter(|n| !n.is_empty()));
    if let (Some(aid), Some(name)) = (agent_id, name)
        && name != aid
    {
        return Ok(false);
    }
    if provider_keys.is_empty() {
        return Ok(true);
    }
    Ok(bound_conversations(conn, session_id)?
        .iter()
        .all(|key| provider_keys == [key]))
}

/// The provider conversations bound to a session (`boundConversations` in `session-store.ts`).
fn bound_conversations(conn: &Connection, session_id: &str) -> Result<Vec<String>, StoreError> {
    let mut stmt = conn.prepare(
        "SELECT binding_key
         FROM main.session_terminal_bindings
         WHERE session_id = ?1 AND COALESCE(bound_by_provider, 0) != 0",
    )?;
    let keys = stmt
        .query_map([session_id], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(keys
        .iter()
        .flat_map(|key| key.split('|'))
        .filter(|part| is_conversation(part))
        .map(str::to_owned)
        .collect())
}

/// Whether Node may refuse the exported id until an explicit resume (`needsHandover`, T16276).
/// Call it for a caller that `caller_matches` accepts; `true` means "let Node decide".
fn handover_possible<FAncestor>(
    conn: &Connection,
    session_id: &str,
    meta: &SessionMetaRow,
    agent_id: Option<&str>,
    provider_keys: &[&str],
    detect_ancestor: &FAncestor,
) -> Result<bool, StoreError>
where
    FAncestor: Fn(bool) -> AncestorKind,
{
    let named = [&meta.agent_identifier, &meta.agent_handle]
        .into_iter()
        .flatten()
        .any(|name| !name.is_empty());
    if meta.status != "active" || (!named && agent_id.is_none()) {
        return Ok(false);
    }
    let conversation = !bound_conversations(conn, session_id)?.is_empty();
    let process = session_has_process_binding(conn, session_id)?;
    // Nobody ran the session yet, or the caller's own conversation is on record beside a program.
    if (!conversation && !process) || (conversation && process && !provider_keys.is_empty()) {
        return Ok(false);
    }
    // A recorded program may be gone. With an agent name, any host program counts as the caller's
    // own, which the probe below does not report.
    if (process && !provider_keys.is_empty()) || agent_id.is_some() {
        return Ok(true);
    }
    // What is left concerns a caller that an agent program runs.
    Ok(!matches!(
        detect_ancestor(true),
        AncestorKind::None | AncestorKind::Shell
    ))
}

/// Whether one `|`-separated part of a binding key names a provider conversation.
fn is_conversation(part: &str) -> bool {
    part.strip_prefix("env:")
        .and_then(|rest| rest.split_once('='))
        .is_some_and(|(var, _)| {
            TERMINAL_KEY_SOURCES
                .iter()
                .any(|s| s.kind == TerminalKeyKind::Provider && s.env_var == var)
        })
}

/// Whether the session was provably seen within the default unowned threshold.
/// A configured threshold or a timestamp in another format is left to Node.
fn seen_recently<F>(meta: &SessionMetaRow, now: SystemTime, get_env: &F) -> bool
where
    F: Fn(&str) -> Option<String>,
{
    if get_env("CLEO_UNOWNED_AFTER_MINUTES").is_some() {
        return false;
    }
    let Some(cutoff) = now.checked_sub(Duration::from_millis(DEFAULT_UNOWNED_AFTER_MS)) else {
        return false;
    };
    let cutoff = utc_rfc3339_millis(cutoff);
    [&meta.started_at, &meta.last_activity]
        .into_iter()
        .flatten()
        .any(|at| at.len() == cutoff.len() && at.ends_with('Z') && *at > cutoff)
}

/// Check whether `main.session_terminal_bindings` contains any row at all.
fn has_any_terminal_binding_row(conn: &Connection) -> Result<bool, StoreError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.session_terminal_bindings
             LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(exists.is_some())
}

/// Check whether `main.session_terminal_bindings` contains any `process` or
/// legacy `ppid` binding row that a bare shell anchor could match.
fn has_any_process_binding_row(conn: &Connection) -> Result<bool, StoreError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.session_terminal_bindings
             WHERE key_kind IN ('process', 'ppid')
                OR binding_key LIKE 'proc:%'
                OR binding_key LIKE 'ppid:%'
             LIMIT 1",
            [],
            |r| r.get(0),
        )
        .optional()?;
    Ok(exists.is_some())
}

/// Check whether `session_id` holds a task claim lease that is >50% elapsed or
/// already lapsed/null, matching `sessionHoldsStaleClaim` in
/// `packages/core/src/store/session-store.ts` (T14546).
fn has_stale_claim_lease(
    conn: &Connection,
    session_id: &str,
    half_cutoff_iso: &str,
) -> Result<bool, StoreError> {
    let due: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.tasks_tasks
             WHERE claimed_by_session = ?1
               AND (lease_expires_at IS NULL OR lease_expires_at < ?2)
             LIMIT 1",
            rusqlite::params![session_id, half_cutoff_iso],
            |r| r.get(0),
        )
        .optional()?;
    Ok(due.is_some())
}

/// Load the session row for a binding when it exists and has `status == "active"`.
fn load_active_session(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<SessionMetaRow>, StoreError> {
    Ok(load_session_meta(conn, session_id)?.filter(|meta| meta.status == "active"))
}

/// Check whether this caller might hold an active bound session in `conn` (T15742).
///
/// Returns `false` when `conn` has no active session or the caller is provably
/// unbound / bound to a non-active session; returns `true` when a detached
/// `--refresh-lead-checkpoint` child is worth spawning.
#[must_use]
pub fn has_bound_active_session_candidate_with_ancestor<FAncestor>(
    conn: &Connection,
    now: SystemTime,
    now_iso: &str,
    caller_worktree_root: Option<&Path>,
    detect_ancestor: &FAncestor,
) -> bool
where
    FAncestor: Fn(bool) -> AncestorKind,
{
    let has_active = conn
        .query_row(
            "SELECT 1 FROM main.tasks_sessions WHERE status = 'active' LIMIT 1",
            [],
            |_| Ok(true),
        )
        .optional()
        .ok()
        .flatten()
        .unwrap_or(false);
    if !has_active {
        return false;
    }
    match resolve_session_readonly_with_hooks(
        conn,
        now,
        now_iso,
        caller_worktree_root,
        &|k| std::env::var(k).ok(),
        detect_ancestor,
    ) {
        Ok(resolved) => match resolved.bound_session_id {
            None => false,
            Some(ref sid) => load_active_session(conn, sid).ok().flatten().is_some(),
        },
        // Unprovable binding (process anchor, provider crash-resume, etc.): let
        // Node's detached refresh decide rather than skipping a real lead.
        Err(_) => true,
    }
}

/// Check whether this caller might hold an active bound session in `conn` (T15742).
#[must_use]
pub fn has_bound_active_session_candidate(
    conn: &Connection,
    now: SystemTime,
    now_iso: &str,
    caller_worktree_root: Option<&Path>,
) -> bool {
    has_bound_active_session_candidate_with_ancestor(
        conn,
        now,
        now_iso,
        caller_worktree_root,
        &detect_live_ancestor_anchor,
    )
}

/// Resolve the caller's session strictly read-only, falling back to Node
/// whenever any session-binding input or side effect cannot be proven
/// identical to Node.
///
/// # Errors
///
/// Returns `StoreError::Unsupported` when grade mode, an unprovable agent/
/// process/crash-resume/adoption binding case, an unknown env session ID, or a
/// due claim-lease heartbeat requires the Node pipeline; returns
/// `StoreError::Sqlite` on `SQLite` query failure.
pub fn resolve_session_readonly(
    conn: &Connection,
    now: SystemTime,
    now_iso: &str,
    caller_worktree_root: Option<&Path>,
) -> Result<ResolvedSession, StoreError> {
    resolve_session_readonly_with_hooks(
        conn,
        now,
        now_iso,
        caller_worktree_root,
        &|k| std::env::var(k).ok(),
        &detect_live_ancestor_anchor,
    )
}

/// Same as [`resolve_session_readonly`], injecting an explicit environment
/// reader (using the live ancestor probe when needed) for tests.
///
/// # Errors
///
/// Same as [`resolve_session_readonly`].
pub fn resolve_session_readonly_with_env<F>(
    conn: &Connection,
    now: SystemTime,
    now_iso: &str,
    caller_worktree_root: Option<&Path>,
    get_env: &F,
) -> Result<ResolvedSession, StoreError>
where
    F: Fn(&str) -> Option<String>,
{
    resolve_session_readonly_with_hooks(
        conn,
        now,
        now_iso,
        caller_worktree_root,
        get_env,
        &detect_live_ancestor_anchor,
    )
}

/// Same as [`resolve_session_readonly`], injecting both the environment reader
/// and ancestor anchor classifier for deterministic, runner-independent tests.
///
/// # Errors
///
/// Same as [`resolve_session_readonly`].
pub fn resolve_session_readonly_with_hooks<FEnv, FAncestor>(
    conn: &Connection,
    now: SystemTime,
    _now_iso: &str,
    caller_worktree_root: Option<&Path>,
    get_env: &FEnv,
    detect_ancestor: &FAncestor,
) -> Result<ResolvedSession, StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
    FAncestor: Fn(bool) -> AncestorKind,
{
    if get_env("CLEO_SESSION_GRADE").as_deref() == Some("true") {
        return Err(StoreError::Unsupported("grade-mode"));
    }

    let env_session_id = first_env(&SESSION_ENV_KEYS, get_env);
    let agent_id = env_value("CLEO_AGENT_ID", get_env);
    let origin_override = first_env(
        &["CLEO_ORIGIN_SESSION_ID", "CLEO_SESSION_ORIGIN_ID"],
        get_env,
    );
    let execution_override = first_env(
        &["CLEO_EXECUTION_SESSION_ID", "CLEO_SESSION_EXECUTION_ID"],
        get_env,
    );

    let (bound_session_id, grade_mode) = if let Some(ref env_id) = env_session_id {
        // Tier 1: Explicit env session ID (`CLEO_SESSION_ID` & co.).
        // Matches `resolveBoundSession` in session-store.ts:2061.
        let Some(meta) = load_session_meta(conn, env_id)? else {
            return Err(StoreError::Unsupported("env-session-not-found"));
        };
        if let Some(ref aid) = agent_id {
            let by_env_agent = meta
                .agent_handle
                .as_deref()
                .filter(|s| !s.is_empty())
                .or_else(|| meta.agent_identifier.as_deref().filter(|s| !s.is_empty()));
            if by_env_agent != Some(aid.as_str()) {
                // Mismatched CLEO_AGENT_ID can redirect to a child agent
                // session via terminal bindings — fall back to Node.
                return Err(StoreError::Unsupported("agent-id-redirect-check"));
            }
        }
        let env_keys = resolve_env_terminal_keys(get_env);
        let providers = provider_keys(&env_keys);
        if !caller_matches(conn, env_id, &meta, agent_id.as_deref(), &providers)? {
            return Err(StoreError::Unsupported("caller-identity-check"));
        }
        let agent = agent_id.as_deref();
        if handover_possible(conn, env_id, &meta, agent, &providers, detect_ancestor)? {
            return Err(StoreError::Unsupported("session-handover-check"));
        }
        (Some(env_id.clone()), meta.grade_mode)
    } else {
        // Tier 2: Read-only `session_terminal_bindings` lookup matching
        // `resolveTerminalKeys` + `splitTerminalKeys` + `resolveTerminalBinding`.
        resolve_terminal_binding_readonly(
            conn,
            now,
            caller_worktree_root,
            agent_id.as_deref(),
            get_env,
            detect_ancestor,
        )?
    };

    if grade_mode {
        return Err(StoreError::Unsupported("grade-mode"));
    }

    // Preserve read-side claim-lease heartbeat (T14546): if this session holds
    // a lease whose remaining lifetime is < half the lease TTL (or null/lapsed),
    // let Node run one read to renew it so the claim does not lapse silently.
    if let Some(ref sid) = bound_session_id {
        let half_cutoff = half_lease_cutoff_iso(now, get_env);
        if has_stale_claim_lease(conn, sid, &half_cutoff)? {
            return Err(StoreError::Unsupported("claim-heartbeat-due"));
        }
    }

    Ok(ResolvedSession {
        bound_session_id,
        env_session_id,
        origin_override,
        execution_override,
    })
}

/// Mirror `resolveTerminalBinding` (`packages/core/src/store/session-store.ts`)
/// strictly read-only. Returns `Ok((Some(session_id), grade_mode))` when
/// provably bound, `Ok((None, false))` when provably unbound, or
/// `Err(StoreError::Unsupported(_))` whenever Node must handle the case.
fn resolve_terminal_binding_readonly<FEnv, FAncestor>(
    conn: &Connection,
    now: SystemTime,
    caller_worktree_root: Option<&Path>,
    agent_id: Option<&str>,
    get_env: &FEnv,
    detect_ancestor: &FAncestor,
) -> Result<(Option<String>, bool), StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
    FAncestor: Fn(bool) -> AncestorKind,
{
    let env_keys = resolve_env_terminal_keys(get_env);
    // T15661: harnesses nested in one another leave several provider ids set and
    // only the nearest harness's is the caller's (`chooseProvider` in
    // terminal-identity.ts, a process-table walk) — let Node decide. A single id
    // whose session recorded its harness process reaches Node below as well.
    let providers = provider_keys(&env_keys);
    if providers.len() > 1 {
        return Err(StoreError::Unsupported("nested-harness-keys"));
    }
    let provider_key = providers.first().copied();
    let multiplexer_key = env_keys
        .iter()
        .find(|(k, _)| *k == TerminalKeyKind::Multiplexer)
        .map(|(_, v)| v.as_str());
    let terminal_key = env_keys
        .iter()
        .find(|(k, _)| *k == TerminalKeyKind::Terminal)
        .map(|(_, v)| v.as_str());

    let worktree_key = match caller_worktree_root {
        Some(wt) => {
            let wt_str = wt
                .to_str()
                .ok_or(StoreError::Unsupported("non-utf8-worktree-root"))?;
            Some(format!("worktree:{wt_str}"))
        }
        None => None,
    };

    // T15876: name a session only when Node provably accepts this caller. A
    // `direct` binding (the caller's own key) also resolves an idle session.
    let accept = |row: BindingRow, meta: &SessionMetaRow, direct: bool| {
        if !direct && !seen_recently(meta, now, get_env) {
            return Err(StoreError::Unsupported("idle-session-check"));
        }
        if !caller_matches(conn, &row.session_id, meta, agent_id, &providers)? {
            return Err(StoreError::Unsupported("caller-identity-check"));
        }
        if provider_key.is_some() {
            if session_has_process_binding(conn, &row.session_id)? {
                return Err(StoreError::Unsupported("provider-crash-resume-check"));
            }
            match detect_ancestor(true) {
                AncestorKind::None | AncestorKind::Shell => {}
                AncestorKind::Harness => {
                    return Err(StoreError::Unsupported("provider-harness-check"));
                }
                AncestorKind::Unverifiable => {
                    return Err(StoreError::Unsupported("ancestor-probe-unavailable"));
                }
            }
        }
        Ok((Some(row.session_id), meta.grade_mode))
    };

    // 0a. Explicit `CLEO_AGENT_ID` tier (T14269).
    //     When a provider or worktree key exists, Node builds
    //     `<provider|worktree>|agent:<id>` deterministically (independent of
    //     the ancestor walk) and NEVER falls through to shared keys.
    //     Without a provider or worktree key, `resolveAnchor` anchors on any
    //     non-wrapper ancestor (`harness:<prog>:<pid>@<lstart>#agent=<id>`),
    //     so fall back to Node.
    if let Some(aid) = agent_id {
        let shared = provider_key.or(worktree_key.as_deref());
        let Some(shared_key) = shared else {
            return Err(StoreError::Unsupported(
                "agent-id-without-provider-or-worktree",
            ));
        };
        let agent_key = format!("{shared_key}|agent:{aid}");
        let Some(row) = read_binding(conn, &agent_key)? else {
            return Ok((None, false));
        };
        let Some(meta) = load_active_session(conn, &row.session_id)? else {
            return Ok((None, false));
        };
        return accept(row, &meta, true);
    }

    // 0b. Linked worktree tier (T14869): outranks provider/pane/tab when bound
    //     to an active session that is not proven gone; falls through when
    //     unbound or bound to an ended session.
    if let Some(ref wt_key) = worktree_key
        && let Some(row) = read_binding(conn, wt_key)?
        && let Some(meta) = load_active_session(conn, &row.session_id)?
    {
        if session_has_process_binding(conn, &row.session_id)? {
            return Err(StoreError::Unsupported("session-has-process-binding"));
        }
        let direct = provider_key.is_some() && row.bound_by_provider;
        return accept(row, &meta, direct);
    }

    // 1. Provider tier (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, ...).
    //    When a provider key is set, `resolveEnvAndAncestorKeys` only appends
    //    a `harnessProcess` record (never a pane/tab override), so coarse
    //    resolution uses `multiplexer_key ?? terminal_key` directly.
    if let Some(prov_key) = provider_key {
        if let Some(row) = read_binding(conn, prov_key)?
            && let Some(meta) = load_active_session(conn, &row.session_id)?
        {
            if has_earlier_holder(conn, prov_key, &row.session_id)? {
                return Err(StoreError::Unsupported("disputed-conversation"));
            }
            let direct = row.bound_by_provider;
            return accept(row, &meta, direct);
        }
        // Unbound (or ended) provider falls through to `coarse = pane ?? tab`.
        if let Some(coarse_key) = multiplexer_key.or(terminal_key)
            && let Some(row) = read_binding(conn, coarse_key)?
            && !row.bound_by_provider
            && load_active_session(conn, &row.session_id)?.is_some()
        {
            // Node may adopt the human tab/pane session AND write a provider
            // binding row (`upsertBinding(..., false)`). Fall back so native
            // stays strictly read-only without dropping Node's write.
            return Err(StoreError::Unsupported("provider-adoption-write"));
        }
        return Ok((None, false));
    }

    // 2 & 3. Coarse tier (`pane ?? tab`, no provider key).
    //        A `KNOWN_HARNESSES` ancestor (e.g. `kimi` inside `tmux`) would
    //        produce a `harness:...` pane key that shadows `multiplexer`/`tab`,
    //        so verify via the ancestor guard before trusting coarse env keys.
    if let Some(coarse_key) = multiplexer_key.or(terminal_key) {
        match detect_ancestor(false) {
            AncestorKind::None | AncestorKind::Shell => {}
            AncestorKind::Harness => {
                return Err(StoreError::Unsupported("harness-ancestor-present"));
            }
            AncestorKind::Unverifiable => {
                return Err(StoreError::Unsupported("ancestor-probe-unavailable"));
            }
        }
        let Some(row) = read_binding(conn, coarse_key)? else {
            return Ok((None, false));
        };
        let Some(meta) = load_active_session(conn, &row.session_id)? else {
            return Ok((None, false));
        };
        let direct = !row.bound_by_provider;
        return accept(row, &meta, direct);
    }

    // 4. No env keys at all (and worktree absent or unbound).
    if !has_any_terminal_binding_row(conn)? {
        return Ok((None, false));
    }
    match detect_ancestor(false) {
        AncestorKind::None => Ok((None, false)),
        AncestorKind::Shell => {
            if has_any_process_binding_row(conn)? {
                Err(StoreError::Unsupported("process-binding-lookup"))
            } else {
                Ok((None, false))
            }
        }
        AncestorKind::Harness => Err(StoreError::Unsupported("harness-ancestor-present")),
        AncestorKind::Unverifiable => Err(StoreError::Unsupported("ancestor-probe-unavailable")),
    }
}
