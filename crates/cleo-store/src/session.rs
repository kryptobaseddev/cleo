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
//! are emitted.

use crate::{StoreError, utc_rfc3339_millis};
use rusqlite::{Connection, OptionalExtension};
use std::collections::HashSet;
use std::path::Path;
use std::time::{Duration, SystemTime};

/// Default task claim lease duration (30 minutes), matching
/// `DEFAULT_TASK_CLAIM_LEASE_MS` in `packages/core/src/store/task-claim.ts`.
const DEFAULT_CLAIM_LEASE_MS: u64 = 30 * 60 * 1000;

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

/// Extended process-table entry carrying start time for live `harness:` binding checks (T15427).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessEntry {
    /// Parent process ID.
    pub ppid: u32,
    /// Executable base name (without leading `-`).
    pub command: String,
    /// Full command line, if readable.
    pub args: Option<String>,
    /// Start time formatted identically to `TZ=UTC LC_ALL=C ps -o lstart=` (single spaces).
    pub started_at: Option<String>,
    /// Start time as Unix epoch seconds (for the ±2 s `procps` drift guard).
    pub start_epoch_secs: Option<i64>,
}

/// Parsed fields of a process-anchored binding key (`harness:`, `proc:`, or `ppid:`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BindingProcess<'a> {
    /// Process ID recorded in the binding key.
    pub pid: u32,
    /// `ps -o lstart=` UTC timestamp (collapsed single spaces).
    pub started_at: &'a str,
    /// Optional scoping env key after `|`.
    pub under: Option<&'a str>,
}

/// Classification of the caller's ancestor chain under a single provider key (T15427).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProviderHarnessProbe {
    /// No `KNOWN_HARNESSES` ancestor (or stopped at a shell/host before one): `harnessProcess` is `None`.
    NoHarness,
    /// Caller runs directly under its own matching `KNOWN_HARNESSES` ancestor (`chooseProvider = own`).
    OwnHarness {
        /// Harness program name (e.g. `"claude"`, `"codex"`).
        program: String,
        /// Harness process ID.
        pid: u32,
        /// Start time formatted identically to `TZ=UTC LC_ALL=C ps -o lstart=`.
        started_at: Option<String>,
        /// Start time as Unix epoch seconds.
        start_epoch_secs: Option<i64>,
    },
    /// Inherited provider from an outer harness, ambiguous ancestry, or probe unavailable.
    Fallback,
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

/// Classify the caller's ancestor anchor when `CLEO_AGENT_ID` is unset.
///
/// Uses an injectable process-row reader so tests can exercise every branch
/// deterministically. `launcher_pids` are CLEO's own launcher shells, which are
/// skipped (T15661).
#[must_use]
pub fn classify_ancestor_anchor<F>(
    start_ppid: u32,
    launcher_pids: &[u32],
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
            return if depth == 0 {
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
        if OWNER_PROCESS_SHELLS.contains(&program.as_str()) {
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

/// Map a `KNOWN_HARNESSES` program name to the provider env var it exports.
///
/// Mirrors `providerVarOf` in `packages/core/src/sessions/terminal-identity.ts`.
#[must_use]
pub fn provider_var_of(program: &str) -> Option<&'static str> {
    match program {
        "claude" => Some("CLAUDE_CODE_SESSION_ID"),
        "codex" => Some("CODEX_THREAD_ID"),
        "gemini" => Some("GEMINI_SESSION_ID"),
        "cursor-agent" => Some("CURSOR_CONVERSATION_ID"),
        "kimi" | "kimi-code" => Some("KIMI_CODE_SESSION_ID"),
        "opencode" => Some("OPENCODE_SESSION_ID"),
        "agy" => Some("ANTIGRAVITY_CONVERSATION_ID"),
        _ => None,
    }
}

/// Parse a process-anchored terminal binding key (`harness:`, `proc:`, or `ppid:`).
///
/// Exact mirror of `bindingProcess` in `packages/core/src/sessions/terminal-identity.ts`.
#[must_use]
pub fn parse_binding_process(key: &str) -> Option<BindingProcess<'_>> {
    let rest = if let Some(after) = key.strip_prefix("harness:") {
        let colon = after.find(':')?;
        if colon == 0 {
            return None;
        }
        &after[colon + 1..]
    } else if let Some(after) = key.strip_prefix("proc:") {
        after
    } else if let Some(after) = key.strip_prefix("ppid:") {
        after
    } else {
        return None;
    };

    let at = rest.find('@')?;
    let pid_str = &rest[..at];
    if pid_str.is_empty() || !pid_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let pid: u32 = pid_str.parse().ok()?;
    let after_at = &rest[at + 1..];
    let (before_pipe, under) = match after_at.find('|') {
        Some(pipe) => {
            let scope = &after_at[pipe + 1..];
            if scope.is_empty() {
                return None;
            }
            (&after_at[..pipe], Some(scope))
        }
        None => (after_at, None),
    };
    let started_at = match before_pipe.find('#') {
        Some(hash) => &before_pipe[..hash],
        None => before_pipe,
    };
    if started_at.is_empty() {
        return None;
    }
    Some(BindingProcess {
        pid,
        started_at,
        under,
    })
}

/// Format Unix epoch seconds identically to `TZ=UTC LC_ALL=C ps -o lstart=`
/// with whitespace collapsed to single spaces (e.g. `"Sat Dec 5 04:01:02 2026"`).
#[must_use]
pub fn format_utc_lstart(epoch_secs: i64) -> Option<String> {
    const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let days = epoch_secs.div_euclid(86_400);
    let secs_of_day = epoch_secs.rem_euclid(86_400);
    let dow = DAYS[usize::try_from(days.rem_euclid(7)).ok()?];
    // Howard Hinnant's civil_from_days algorithm.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    let mon = MONTHS[usize::try_from(m - 1).ok()?];
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;
    Some(format!(
        "{dow} {mon} {d} {hour:02}:{min:02}:{sec:02} {year}"
    ))
}

/// Parse a UTC `ps -o lstart=` string (collapsed single spaces) back to Unix epoch seconds.
#[must_use]
pub fn parse_utc_lstart(text: &str) -> Option<i64> {
    let parts: Vec<&str> = text.split_whitespace().collect();
    if parts.len() != 5 {
        return None;
    }
    let month: i64 = match parts[1] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let day: i64 = parts[2].parse().ok()?;
    let year: i64 = parts[4].parse().ok()?;
    let mut hms = parts[3].split(':');
    let hour: i64 = hms.next()?.parse().ok()?;
    let min: i64 = hms.next()?.parse().ok()?;
    let sec: i64 = hms.next()?.parse().ok()?;
    if hms.next().is_some()
        || !(1..=31).contains(&day)
        || !(0..24).contains(&hour)
        || !(0..60).contains(&min)
        || !(0..60).contains(&sec)
    {
        return None;
    }
    // Howard Hinnant's days_from_civil algorithm.
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = if month > 2 { month - 3 } else { month + 9 };
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hour * 3600 + min * 60 + sec)
}

/// Classify the caller's ancestor chain under a single provider env var.
///
/// Combines `chooseProvider` and `resolveAncestor(..., { hasProvider: true })`
/// from `packages/core/src/sessions/terminal-identity.ts` in one walk.
#[must_use]
pub fn classify_provider_harness<F>(
    start_ppid: u32,
    launcher_pids: &[u32],
    prov_source: &str,
    read_entry: &F,
) -> ProviderHarnessProbe
where
    F: Fn(u32) -> Option<ProcessEntry>,
{
    let mut ancestor_stopped = false;
    let mut passed_unknown = false;
    let mut resolve_ancestor_harness: Option<(String, u32, Option<String>, Option<i64>)> = None;
    let mut choose_nearest_harness: Option<String> = None;

    let mut pid = start_ppid;
    for depth in 0..PPID_CHAIN_MAX_DEPTH {
        if pid <= 1 {
            break;
        }
        let Some(row) = read_entry(pid) else {
            if depth == 0 {
                return ProviderHarnessProbe::Fallback;
            }
            break;
        };
        let program = program_name(row.args.as_deref().unwrap_or(&row.command));
        if INIT_PROCESSES.contains(&program.as_str())
            || INIT_PROCESSES.contains(&row.command.as_str())
        {
            break;
        }

        if !ancestor_stopped {
            if OWNER_PROCESS_SHELLS.contains(&program.as_str()) {
                match row.args.as_deref() {
                    None => ancestor_stopped = true,
                    Some(args)
                        if !launcher_pids.contains(&pid) && !is_command_string_shell(args) =>
                    {
                        ancestor_stopped = true;
                    }
                    Some(_) => {}
                }
            } else if !ANCESTOR_WRAPPERS.contains(&program.as_str()) {
                if KNOWN_HARNESSES.contains(&program.as_str()) {
                    resolve_ancestor_harness = Some((
                        program.clone(),
                        pid,
                        row.started_at.clone(),
                        row.start_epoch_secs,
                    ));
                }
                ancestor_stopped = true;
            }
        }

        if KNOWN_HARNESSES.contains(&program.as_str()) {
            if choose_nearest_harness.is_none() {
                choose_nearest_harness = Some(program.clone());
            }
            if provider_var_of(&program) == Some(prov_source) {
                break;
            }
            if !passed_unknown {
                break;
            }
        } else if choose_nearest_harness.is_none()
            && !OWNER_PROCESS_SHELLS.contains(&program.as_str())
            && !ANCESTOR_WRAPPERS.contains(&program.as_str())
        {
            passed_unknown = true;
        }

        pid = row.ppid;
    }

    let Some(nearest_prog) = choose_nearest_harness else {
        return ProviderHarnessProbe::NoHarness;
    };
    if provider_var_of(&nearest_prog) != Some(prov_source) {
        return ProviderHarnessProbe::Fallback;
    }
    match resolve_ancestor_harness {
        Some((program, hpid, started_at, start_epoch_secs)) => ProviderHarnessProbe::OwnHarness {
            program,
            pid: hpid,
            started_at,
            start_epoch_secs,
        },
        None => ProviderHarnessProbe::NoHarness,
    }
}

/// Read `btime` (boot time in Unix epoch seconds) from `/proc/stat` on Linux.
#[cfg(target_os = "linux")]
fn read_linux_boot_time() -> Option<i64> {
    let stat = std::fs::read_to_string("/proc/stat").ok()?;
    for line in stat.lines() {
        if let Some(rest) = line.strip_prefix("btime ") {
            return rest.trim().parse().ok();
        }
    }
    None
}

/// Read one process-table entry with start time natively on Linux via `/proc`.
#[cfg(target_os = "linux")]
fn read_live_process_entry(pid: u32) -> Option<ProcessEntry> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let open = stat.find('(')?;
    let close = stat.rfind(')')?;
    if close <= open {
        return None;
    }
    let comm = base_name(&stat[open + 1..close]).to_owned();
    let after = stat.get(close + 1..)?.trim_start();
    let fields: Vec<&str> = after.split_whitespace().collect();
    let ppid: u32 = fields.get(1)?.parse().ok()?;
    // Field 22 of `/proc/<pid>/stat` is index 19 after `)` (`state`=0, `ppid`=1, ..., `starttime`=19).
    // Assumes Linux `USER_HZ` / `CLK_TCK = 100` (standard on Linux x86_64/arm64);
    // any clock/rounding divergence is caught by `compare_start_time_with_drift_guard`'s
    // ±2 s `ps -o lstart=` fallback.
    const LINUX_CLK_TCK: u64 = 100;
    let start_epoch_secs = fields
        .get(19)
        .and_then(|s| s.parse::<u64>().ok())
        .and_then(|ticks| {
            let btime = read_linux_boot_time()?;
            let secs = i64::try_from(ticks / LINUX_CLK_TCK).ok()?;
            Some(btime + secs)
        });
    let started_at = start_epoch_secs.and_then(format_utc_lstart);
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
    Some(ProcessEntry {
        ppid,
        command,
        args,
        started_at,
        start_epoch_secs,
    })
}

/// Read exact `TZ=UTC LC_ALL=C LANG=C ps -o lstart= -p <pid>` with collapsed spaces.
#[cfg(unix)]
#[must_use]
pub fn read_ps_lstart(pid: u32) -> Option<String> {
    if pid == 0 {
        return None;
    }
    let output = std::process::Command::new("ps")
        .args(["-o", "lstart=", "-p", &pid.to_string()])
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .env("TZ", "UTC")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let norm = String::from_utf8_lossy(&output.stdout)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!norm.is_empty()).then_some(norm)
}

/// Read one process-table entry with `lstart` on non-Linux Unix via `ps`.
#[cfg(all(unix, not(target_os = "linux")))]
fn read_live_process_entry(pid: u32) -> Option<ProcessEntry> {
    let output = std::process::Command::new("ps")
        .args([
            "-o",
            "ppid=",
            "-o",
            "lstart=",
            "-o",
            "args=",
            "-p",
            &pid.to_string(),
        ])
        .env("LC_ALL", "C")
        .env("LANG", "C")
        .env("TZ", "UTC")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let trimmed = text.trim();
    let mut parts = trimmed.split_whitespace();
    let ppid: u32 = parts.next()?.parse().ok()?;
    let d1 = parts.next()?;
    let d2 = parts.next()?;
    let d3 = parts.next()?;
    let d4 = parts.next()?;
    let d5 = parts.next()?;
    let started_at = format!("{d1} {d2} {d3} {d4} {d5}");
    let start_epoch_secs = parse_utc_lstart(&started_at);
    let rest: Vec<&str> = parts.collect();
    let args = (!rest.is_empty()).then(|| rest.join(" "));
    let command = args
        .as_deref()
        .and_then(|a| a.split_whitespace().next())
        .map(|t| base_name(t).to_owned())
        .unwrap_or_default();
    Some(ProcessEntry {
        ppid,
        command,
        args,
        started_at: Some(started_at),
        start_epoch_secs,
    })
}

/// Probe whether a process-anchored binding key (`harness:`, `proc:`, `ppid:`) still runs.
///
/// Exact mirror of `isBindingProcessLive` in `terminal-identity.ts`:
/// returns `false` when the PID is dead or its start time differs; returns `true`
/// when the PID is live with the matching `lstart` (or live with an unreadable start time).
#[must_use]
pub fn is_binding_process_live(key: &str) -> bool {
    is_binding_process_live_with_probe(key, &probe_live_process_matches_lstart)
}

/// Same as [`is_binding_process_live`], injecting the `(pid, recorded_started_at) -> bool` probe.
#[must_use]
pub fn is_binding_process_live_with_probe<F>(key: &str, matches_live: &F) -> bool
where
    F: Fn(u32, &str) -> bool,
{
    let Some(proc) = parse_binding_process(key) else {
        return false;
    };
    if proc.pid == 0 {
        return false;
    }
    matches_live(proc.pid, proc.started_at)
}

/// Compare a fast-path `(start_epoch_secs, started_at)` reading against `recorded_started_at`,
/// consulting `ps -o lstart=` only on the ±2 s boundary where `procps` rounding could differ.
#[cfg(unix)]
#[must_use]
pub fn compare_start_time_with_drift_guard(
    pid: u32,
    start_epoch_secs: Option<i64>,
    started_at: Option<&str>,
    recorded_started_at: &str,
) -> bool {
    if started_at == Some(recorded_started_at) {
        return true;
    }
    if let (Some(actual_sec), Some(recorded_sec)) =
        (start_epoch_secs, parse_utc_lstart(recorded_started_at))
        && (actual_sec - recorded_sec).abs() > 2
    {
        return false;
    }
    match read_ps_lstart(pid) {
        Some(actual) => actual == recorded_started_at,
        // Matches Node `entry === null || entry.startedAt === proc.startedAt` for a live PID.
        None => true,
    }
}

/// Default OS liveness probe for `is_binding_process_live`.
#[cfg(target_os = "linux")]
fn probe_live_process_matches_lstart(pid: u32, recorded_started_at: &str) -> bool {
    if !Path::new(&format!("/proc/{pid}")).exists() {
        return false;
    }
    match read_live_process_entry(pid) {
        Some(entry) => compare_start_time_with_drift_guard(
            pid,
            entry.start_epoch_secs,
            entry.started_at.as_deref(),
            recorded_started_at,
        ),
        None => match read_ps_lstart(pid) {
            Some(actual) => actual == recorded_started_at,
            None => Path::new(&format!("/proc/{pid}")).exists(),
        },
    }
}

/// Default OS liveness probe on non-Linux Unix (macOS falls back to `ps` unless
/// `cleo-warm-client` injects its zero-`ps` `proc_pidinfo` hook).
#[cfg(all(unix, not(target_os = "linux")))]
fn probe_live_process_matches_lstart(pid: u32, recorded_started_at: &str) -> bool {
    match read_ps_lstart(pid) {
        Some(actual) => actual == recorded_started_at,
        None => false,
    }
}

/// Non-Unix placeholder (process-binding checks fall back to Node on Windows).
#[cfg(not(unix))]
fn probe_live_process_matches_lstart(_pid: u32, _recorded_started_at: &str) -> bool {
    false
}

/// Detect the live caller's harness anchor under `prov_source`.
#[must_use]
pub fn detect_live_provider_harness(prov_source: &str) -> ProviderHarnessProbe {
    #[cfg(unix)]
    {
        let ppid = std::os::unix::process::parent_id();
        let launcher_pids: Vec<u32> = std::env::var(LAUNCHER_PIDS_ENV)
            .unwrap_or_default()
            .split_whitespace()
            .filter_map(|pid| pid.parse().ok())
            .collect();
        classify_provider_harness(ppid, &launcher_pids, prov_source, &read_live_process_entry)
    }
    #[cfg(not(unix))]
    {
        let _ = prov_source;
        ProviderHarnessProbe::NoHarness
    }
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
#[must_use]
pub fn detect_live_ancestor_anchor() -> AncestorKind {
    #[cfg(unix)]
    {
        let ppid = std::os::unix::process::parent_id();
        let launcher_pids: Vec<u32> = std::env::var(LAUNCHER_PIDS_ENV)
            .unwrap_or_default()
            .split_whitespace()
            .filter_map(|pid| pid.parse().ok())
            .collect();
        classify_ancestor_anchor(ppid, &launcher_pids, &read_live_process_row)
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
}

/// Look up a session row by id in `main.tasks_sessions`.
fn load_session_meta(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<SessionMetaRow>, StoreError> {
    let row = conn
        .query_row(
            "SELECT status, COALESCE(grade_mode, 0), agent_handle, agent_identifier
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

/// One full binding row of a session for `is_session_proven_gone_readonly`.
struct SessionBindingRow {
    binding_key: String,
    key_kind: String,
    bound_by_provider: bool,
}

/// Strip a trailing `|session:<id>` suffix from a kept owner binding key (T15649).
fn strip_kept_session_suffix(binding_key: &str) -> &str {
    if let Some(pos) = binding_key.rfind("|session:") {
        let suffix = &binding_key[pos + "|session:".len()..];
        if !suffix.contains('|') {
            return &binding_key[..pos];
        }
    }
    binding_key
}

/// Read-only exact mirror of `isSessionProvenGone` + `sessionsHeldByBindings`
/// (`{ judgeWorktreeByProcess: true }`) in `packages/core/src/store/session-store.ts`.
///
/// Assumes `session_id` has already been verified `status == 'active'`.
/// Returns `Ok(true)` ONLY when `session_id` recorded at least one process-anchored
/// binding, every recorded process binding is dead, and no remaining non-worktree
/// binding has unknown liveness.
fn is_session_proven_gone_readonly<FIsLive>(
    conn: &Connection,
    session_id: &str,
    is_key_live: &FIsLive,
) -> Result<bool, StoreError>
where
    FIsLive: Fn(&str) -> bool,
{
    let mut stmt = conn.prepare(
        "SELECT binding_key, key_kind, COALESCE(bound_by_provider, 0)
         FROM main.session_terminal_bindings
         WHERE session_id = ?1",
    )?;
    let rows = stmt
        .query_map([session_id], |r| {
            let binding_key: String = r.get(0)?;
            let key_kind: String = r.get(1)?;
            let bound_by_provider: i64 = r.get(2)?;
            Ok(SessionBindingRow {
                binding_key,
                key_kind,
                bound_by_provider: bound_by_provider != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut procs: Vec<(&str, BindingProcess<'_>)> = Vec::new();
    for row in &rows {
        if let Some(proc) = parse_binding_process(&row.binding_key) {
            procs.push((&row.binding_key, proc));
        }
    }
    if procs.is_empty() {
        return Ok(false);
    }
    if procs.iter().any(|(key, _)| is_key_live(key)) {
        return Ok(false);
    }

    let judged: HashSet<&str> = procs.iter().filter_map(|(_, proc)| proc.under).collect();
    let provider_bound: HashSet<&str> = rows
        .iter()
        .filter(|r| r.bound_by_provider)
        .map(|r| r.binding_key.as_str())
        .collect();
    let harness_recorded = judged.iter().any(|u| provider_bound.contains(u));

    let has_liveness_unknown = rows.iter().any(|r| {
        if parse_binding_process(&r.binding_key).is_some() {
            return false;
        }
        let stripped = strip_kept_session_suffix(&r.binding_key);
        !(judged.contains(stripped) || (harness_recorded && r.bound_by_provider))
            && r.key_kind != "worktree"
    });
    Ok(!has_liveness_unknown)
}

/// Check whether `conn` already holds a `harness:<program>:<pid>@<lstart>|<prov_key>`
/// binding row pointing at `session_id`, guarding against ±2 s `procps` start-time drift.
fn own_harness_binding_matches(
    conn: &Connection,
    session_id: &str,
    program: &str,
    pid: u32,
    started_at: Option<&str>,
    start_epoch_secs: Option<i64>,
    prov_key: &str,
) -> Result<bool, StoreError> {
    if let Some(ts) = started_at {
        let exact_key = format!("harness:{program}:{pid}@{ts}|{prov_key}");
        if let Some(row) = read_binding(conn, &exact_key)?
            && row.session_id == session_id
        {
            return Ok(true);
        }
    }
    // Check if any row for this exact `(program, pid, prov_key)` exists for `session_id`
    // (e.g. a ±1 s Linux `/proc` vs `ps -o lstart=` rounding difference).
    let prefix = format!("harness:{program}:{pid}@");
    let suffix = format!("|{prov_key}");
    let mut stmt = conn.prepare(
        "SELECT binding_key
         FROM main.session_terminal_bindings
         WHERE session_id = ?1
           AND binding_key LIKE 'harness:%'",
    )?;
    let candidates: Vec<String> = stmt
        .query_map([session_id], |r| r.get::<_, String>(0))?
        .collect::<Result<Vec<_>, _>>()?
        .into_iter()
        .filter(|k| k.starts_with(&prefix) && k.ends_with(&suffix))
        .collect();
    if candidates.is_empty() {
        return Ok(false);
    }
    #[cfg(unix)]
    {
        for cand in &candidates {
            if let Some(proc) = parse_binding_process(cand)
                && proc.pid == pid
                && compare_start_time_with_drift_guard(
                    pid,
                    start_epoch_secs,
                    started_at,
                    proc.started_at,
                )
            {
                return Ok(true);
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = start_epoch_secs;
    }
    Ok(false)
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

/// Whether another provider key (`binding_key != own_key`) explicitly owns
/// `session_id` (`key_kind = 'provider'` and `bound_by_provider = 1`).
fn owned_by_other_provider(
    conn: &Connection,
    session_id: &str,
    own_provider_key: &str,
) -> Result<bool, StoreError> {
    let exists: Option<i64> = conn
        .query_row(
            "SELECT 1
             FROM main.session_terminal_bindings
             WHERE session_id = ?1
               AND key_kind = 'provider'
               AND COALESCE(bound_by_provider, 0) != 0
               AND binding_key != ?2
             LIMIT 1",
            rusqlite::params![session_id, own_provider_key],
            |r| r.get(0),
        )
        .optional()?;
    Ok(exists.is_some())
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

/// Load an active session row for a binding, returning `Ok(Some((id, grade_mode)))`
/// when the session exists and has `status == "active"`, else `Ok(None)`.
fn load_active_session(
    conn: &Connection,
    session_id: &str,
) -> Result<Option<(String, bool)>, StoreError> {
    let Some(meta) = load_session_meta(conn, session_id)? else {
        return Ok(None);
    };
    if meta.status != "active" {
        return Ok(None);
    }
    Ok(Some((session_id.to_owned(), meta.grade_mode)))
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
    resolve_session_readonly_with_process_hooks(
        conn,
        now,
        now_iso,
        caller_worktree_root,
        &|k| std::env::var(k).ok(),
        &detect_live_ancestor_anchor,
        &detect_live_provider_harness,
        &is_binding_process_live,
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
    resolve_session_readonly_with_process_hooks(
        conn,
        now,
        now_iso,
        caller_worktree_root,
        get_env,
        &detect_live_ancestor_anchor,
        &detect_live_provider_harness,
        &is_binding_process_live,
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
    now_iso: &str,
    caller_worktree_root: Option<&Path>,
    get_env: &FEnv,
    detect_ancestor: &FAncestor,
) -> Result<ResolvedSession, StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
    FAncestor: Fn() -> AncestorKind,
{
    let probe_harness = |_prov_source: &str| match detect_ancestor() {
        AncestorKind::None | AncestorKind::Shell => ProviderHarnessProbe::NoHarness,
        AncestorKind::Harness | AncestorKind::Unverifiable => ProviderHarnessProbe::Fallback,
    };
    resolve_session_readonly_with_process_hooks(
        conn,
        now,
        now_iso,
        caller_worktree_root,
        get_env,
        detect_ancestor,
        &probe_harness,
        &is_binding_process_live,
    )
}

/// Same as [`resolve_session_readonly_with_hooks`], also injecting the provider
/// harness-ancestor classifier and process-binding liveness probe (T15427).
///
/// # Errors
///
/// Same as [`resolve_session_readonly`].
#[allow(clippy::too_many_arguments)]
pub fn resolve_session_readonly_with_process_hooks<FEnv, FAncestor, FHarness, FIsLive>(
    conn: &Connection,
    now: SystemTime,
    _now_iso: &str,
    caller_worktree_root: Option<&Path>,
    get_env: &FEnv,
    detect_ancestor: &FAncestor,
    probe_provider_harness: &FHarness,
    is_process_key_live: &FIsLive,
) -> Result<ResolvedSession, StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
    FAncestor: Fn() -> AncestorKind,
    FHarness: Fn(&str) -> ProviderHarnessProbe,
    FIsLive: Fn(&str) -> bool,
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
        (Some(env_id.clone()), meta.grade_mode)
    } else {
        // Tier 2: Read-only `session_terminal_bindings` lookup matching
        // `resolveTerminalKeys` + `splitTerminalKeys` + `resolveTerminalBinding`.
        resolve_terminal_binding_readonly(
            conn,
            caller_worktree_root,
            agent_id.as_deref(),
            get_env,
            detect_ancestor,
            probe_provider_harness,
            is_process_key_live,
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
fn resolve_terminal_binding_readonly<FEnv, FAncestor, FHarness, FIsLive>(
    conn: &Connection,
    caller_worktree_root: Option<&Path>,
    agent_id: Option<&str>,
    get_env: &FEnv,
    detect_ancestor: &FAncestor,
    probe_provider_harness: &FHarness,
    is_process_key_live: &FIsLive,
) -> Result<(Option<String>, bool), StoreError>
where
    FEnv: Fn(&str) -> Option<String>,
    FAncestor: Fn() -> AncestorKind,
    FHarness: Fn(&str) -> ProviderHarnessProbe,
    FIsLive: Fn(&str) -> bool,
{
    let env_keys = resolve_env_terminal_keys(get_env);
    // T15661: harnesses nested in one another leave several provider ids set and
    // only the nearest harness's is the caller's (`chooseProvider` in
    // terminal-identity.ts, a process-table walk) — let Node decide. A single id
    // whose session recorded its harness process reaches Node below as well.
    if env_keys
        .iter()
        .filter(|(k, _)| *k == TerminalKeyKind::Provider)
        .count()
        > 1
    {
        return Err(StoreError::Unsupported("nested-harness-keys"));
    }
    let provider_key = env_keys
        .iter()
        .find(|(k, _)| *k == TerminalKeyKind::Provider)
        .map(|(_, v)| v.as_str());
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
        let Some((sid, gm)) = load_active_session(conn, &row.session_id)? else {
            return Ok((None, false));
        };
        return Ok((Some(sid), gm));
    }

    // 0b. Linked worktree tier (T14869, T15427): outranks provider/pane/tab
    //     when bound to an active session that is not proven gone; falls back
    //     to Node when proven gone so crash-recovery / fallthrough runs.
    if let Some(ref wt_key) = worktree_key
        && let Some(row) = read_binding(conn, wt_key)?
        && let Some((sid, gm)) = load_active_session(conn, &row.session_id)?
    {
        if session_has_process_binding(conn, &sid)? {
            #[cfg(not(unix))]
            return Err(StoreError::Unsupported("session-has-process-binding"));
            #[cfg(unix)]
            if is_session_proven_gone_readonly(conn, &sid, is_process_key_live)? {
                return Err(StoreError::Unsupported("worktree-session-proven-gone"));
            }
        }
        return Ok((Some(sid), gm));
    }

    // 1. Provider tier (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`, ...).
    //    Resolves live `harness:` process bindings natively (T15427) while
    //    falling back to Node whenever `recordHarness` would write a new
    //    harness row, the session is proven gone (crash-resume / mismatch),
    //    or the provider key is inherited from an outer harness.
    if let Some(prov_key) = provider_key {
        let prov_source = prov_key
            .strip_prefix("env:")
            .and_then(|rest| rest.split('=').next())
            .unwrap_or("");
        if let Some(row) = read_binding(conn, prov_key)?
            && let Some((sid, gm)) = load_active_session(conn, &row.session_id)?
        {
            if row.bound_by_provider {
                let has_proc = session_has_process_binding(conn, &sid)?;
                #[cfg(not(unix))]
                if has_proc {
                    return Err(StoreError::Unsupported("provider-crash-resume-check"));
                }
                #[cfg(unix)]
                {
                    match probe_provider_harness(prov_source) {
                        ProviderHarnessProbe::OwnHarness {
                            program,
                            pid,
                            started_at,
                            start_epoch_secs,
                        } => {
                            // Live matching harness ancestor: if its exact `harness:` row is
                            // already recorded for `sid`, Node short-circuits `crashResumeOf`
                            // to `own` and `recordHarness` is a no-op (zero writes). Otherwise
                            // Node writes the new harness row (and crash-resume receipt if dead).
                            if !own_harness_binding_matches(
                                conn,
                                &sid,
                                &program,
                                pid,
                                started_at.as_deref(),
                                start_epoch_secs,
                                prov_key,
                            )? {
                                return Err(StoreError::Unsupported("harness-record-write"));
                            }
                        }
                        ProviderHarnessProbe::NoHarness => {
                            if has_proc
                                && is_session_proven_gone_readonly(conn, &sid, is_process_key_live)?
                            {
                                return Err(StoreError::Unsupported("provider-crash-resume-check"));
                            }
                        }
                        ProviderHarnessProbe::Fallback => {
                            return Err(StoreError::Unsupported("harness-provider-mismatch"));
                        }
                    }
                }
            }
            return Ok((Some(sid), gm));
        }
        // Unbound (or ended) provider falls through to `coarse = pane ?? tab`.
        if let Some(coarse_key) = multiplexer_key.or(terminal_key)
            && let Some(row) = read_binding(conn, coarse_key)?
            && !row.bound_by_provider
            && let Some((sid, _)) = load_active_session(conn, &row.session_id)?
            && !owned_by_other_provider(conn, &sid, prov_key)?
        {
            // Node would adopt the human tab/pane session AND write a provider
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
        match detect_ancestor() {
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
        let Some((sid, gm)) = load_active_session(conn, &row.session_id)? else {
            return Ok((None, false));
        };
        return Ok((Some(sid), gm));
    }

    // 4. No env keys at all (and worktree absent or unbound).
    if !has_any_terminal_binding_row(conn)? {
        return Ok((None, false));
    }
    match detect_ancestor() {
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
