// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Native CLI front door (`cleo-native` / `cleo-warm`, ADR-101 Stage 1).
//!
//! 1. Answers `--version` and `--help` offline with zero daemon and zero Node.
//! 2. Serves read-only `cleo show <id>` (plus `--full`/`--verbose` and
//!    `--field <ptr>`) directly through `cleo-store` (`SQLITE_OPEN_READONLY`,
//!    zero daemon, zero Node boot), unless `CLEO_NATIVE=0` or a schema-version
//!    mismatch / unsupported flag / native error occurs.
//! 3. Speaks the warm daemon protocol (`packages/cleo/src/cli/warm/protocol.ts`)
//!    for remaining warm-eligible reads when a warm daemon is listening.
//! 4. Falls back transparently to `node <dir>/cleo.js <args>` before emitting
//!    any stdout bytes on any unsupported verb/flag, mismatch, or error.
//!
//! The socket lives under a hash-shortened runtime directory derived identically
//! to `getWarmSocketPath` in `@cleocode/paths` (always under 64 bytes on every
//! platform, avoiding macOS's 104-byte `sun_path` limit). Token, lock, state,
//! and log files remain in `<cleoHome>/run/`. `<cleoHome>` is `CLEO_HOME`, else
//! the platform data directory `@cleocode/paths` resolves (macOS
//! `~/Library/Application Support/cleo`, Linux `${XDG_DATA_HOME:-~/.local/share}/cleo`).

use cleo_store::ordered_json::is_json_pointer;
use cleo_store::project::resolve_project_paths;
use cleo_store::session::AncestorKind;
use cleo_store::session_status::{SessionStatusRequest, execute_session_status_with_hooks};
use cleo_store::show::{ShowRequest, execute_show};
use cleo_store::{ProjectStore, utc_rfc3339_millis};
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

/// Must equal WARM_PROTOCOL_VERSION in protocol.ts.
const PROTOCOL_VERSION: u32 = 2;
/// Must equal WARM_COMMANDS in protocol.ts.
const WARM_COMMANDS: [&str; 7] = [
    "show",
    "find",
    "next",
    "current",
    "list",
    "--version",
    "--help",
];
/// Longest Unix socket path every supported platform binds.
const MAX_SOCKET_PATH: usize = 103;
/// Strict upper bound (bytes) on every hash-shortened warm socket path (T15741).
#[cfg(unix)]
const WARM_SOCKET_MAX_BYTES: usize = 64;

fn main() -> ExitCode {
    // With the pid, identifies this process even after its pid is recycled.
    let started_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let args: Option<Vec<String>> = std::env::args_os()
        .skip(1)
        .map(|a| a.into_string().ok())
        .collect();
    let mut prime = false;
    if let Some(args) = &args {
        if args.len() == 1
            && let Some(output) = offline(&args[0])
        {
            return ExitCode::from(std::io::stdout().write_all(output.as_bytes()).is_err() as u8);
        }
        if native_enabled()
            && let Some(code) = try_native(args)
        {
            return ExitCode::from(code);
        }
        if warm_enabled()
            && let Some(code) = warm(args, started_ms, &mut prime)
        {
            return ExitCode::from(code);
        }
    }
    direct(prime)
}

/// Whether the native read-only hot path is enabled.
/// `CLEO_NATIVE=0` always disables it and forces fallback to warm/Node.
fn native_enabled() -> bool {
    std::env::var_os("CLEO_NATIVE").as_deref() != Some(std::ffi::OsStr::new("0"))
}

/// Parsed CLI arguments for native `cleo show`.
#[derive(Debug, PartialEq, Eq)]
struct NativeShowArgs<'a> {
    raw_task_id: &'a str,
    full: bool,
    field_pointer: Option<&'a str>,
}

/// Parse `cleo show` arguments strictly: return `None` on any unsupported verb,
/// flag, extra positional ID, or non-pointer `--field`, so Node handles it.
fn parse_native_show_args(args: &[String]) -> Option<NativeShowArgs<'_>> {
    if args.first()?.as_str() != "show" {
        return None;
    }
    let mut raw_task_id: Option<&str> = None;
    let mut full = false;
    let mut field_pointer: Option<&str> = None;
    let mut idx = 1;

    while idx < args.len() {
        let arg = args[idx].as_str();
        match arg {
            "--full" | "--verbose" => full = true,
            "--json" => {}
            "--field" => {
                let val = args.get(idx + 1)?.as_str();
                if field_pointer.is_some() || val.is_empty() || !is_json_pointer(val) {
                    return None;
                }
                field_pointer = Some(val);
                idx += 1;
            }
            _ if arg.starts_with("--field=") => {
                let val = arg.strip_prefix("--field=")?;
                if field_pointer.is_some() || val.is_empty() || !is_json_pointer(val) {
                    return None;
                }
                field_pointer = Some(val);
            }
            _ if arg.starts_with('-') => return None,
            _ => {
                if raw_task_id.is_some() {
                    return None;
                }
                raw_task_id = Some(arg);
            }
        }
        idx += 1;
    }

    Some(NativeShowArgs {
        raw_task_id: raw_task_id?,
        full,
        field_pointer,
    })
}

/// Parsed CLI arguments for native `cleo session status` (T15801).
#[derive(Debug, PartialEq, Eq)]
struct NativeSessionStatusArgs<'a> {
    explicit_session_id: Option<&'a str>,
    full: bool,
    field_pointer: Option<&'a str>,
}

/// Parse `cleo session status` arguments strictly: return `None` on any
/// unsupported subcommand, flag (`--human`, `--help`, `--describe`, `--output`,
/// etc.), duplicate selector, non-pointer `--field`, or unexpected positional
/// argument so Node handles it unchanged.
fn parse_native_session_status_args(args: &[String]) -> Option<NativeSessionStatusArgs<'_>> {
    if args.first()?.as_str() != "session" || args.get(1)?.as_str() != "status" {
        return None;
    }
    let mut explicit_session_id: Option<&str> = None;
    let mut full = false;
    let mut field_pointer: Option<&str> = None;
    let mut idx = 2;

    while idx < args.len() {
        let arg = args[idx].as_str();
        match arg {
            "--full" | "--verbose" => full = true,
            "--json" => {}
            "--session" => {
                let val = args.get(idx + 1)?.as_str();
                if explicit_session_id.is_some() {
                    return None;
                }
                explicit_session_id = Some(val);
                idx += 1;
            }
            _ if arg.starts_with("--session=") => {
                let val = arg.strip_prefix("--session=")?;
                if explicit_session_id.is_some() {
                    return None;
                }
                explicit_session_id = Some(val);
            }
            "--field" => {
                let val = args.get(idx + 1)?.as_str();
                if field_pointer.is_some() || val.is_empty() || !is_json_pointer(val) {
                    return None;
                }
                field_pointer = Some(val);
                idx += 1;
            }
            _ if arg.starts_with("--field=") => {
                let val = arg.strip_prefix("--field=")?;
                if field_pointer.is_some() || val.is_empty() || !is_json_pointer(val) {
                    return None;
                }
                field_pointer = Some(val);
            }
            _ => return None,
        }
        idx += 1;
    }

    Some(NativeSessionStatusArgs {
        explicit_session_id,
        full,
        field_pointer,
    })
}

/// Fast ancestor anchor classifier: uses `proc_pidinfo` + `sysctl(KERN_PROCARGS2)`
/// on macOS (zero `/bin/ps` forks) and `cleo_store::session::detect_live_ancestor_anchor`
/// on Linux/Windows.
fn detect_fast_ancestor_anchor() -> AncestorKind {
    #[cfg(target_os = "macos")]
    {
        let ppid = std::os::unix::process::parent_id();
        let launcher_pids: Vec<u32> = std::env::var("CLEO_LAUNCHER_PIDS")
            .unwrap_or_default()
            .split_whitespace()
            .filter_map(|pid| pid.parse().ok())
            .collect();
        cleo_store::session::classify_ancestor_anchor(ppid, &launcher_pids, &read_macos_process_row)
    }
    #[cfg(not(target_os = "macos"))]
    {
        cleo_store::session::detect_live_ancestor_anchor()
    }
}

#[cfg(target_os = "macos")]
fn read_macos_process_row(pid: u32) -> Option<cleo_store::session::ProcessRow> {
    const PROC_PIDTBSDINFO: i32 = 3;
    const CTL_KERN: i32 = 1;
    const KERN_PROCARGS2: i32 = 49;

    #[repr(C)]
    struct ProcBsdInfo {
        pbi_flags: u32,
        pbi_status: u32,
        pbi_xstatus: u32,
        pbi_pid: u32,
        pbi_ppid: u32,
        pbi_uid: u32,
        pbi_gid: u32,
        pbi_ruid: u32,
        pbi_rgid: u32,
        pbi_svuid: u32,
        pbi_svgid: u32,
        rfu_1: u32,
        pbi_comm: [u8; 16],
        pbi_name: [u8; 32],
        pbi_nfiles: u32,
        pbi_pgid: u32,
        pbi_pjobc: u32,
        e_tdev: u32,
        e_tpgid: u32,
        pbi_nice: i32,
        pbi_start_tvsec: u64,
        pbi_start_tvusec: u64,
    }

    unsafe extern "C" {
        fn proc_pidinfo(
            pid: i32,
            flavor: i32,
            arg: u64,
            buffer: *mut std::ffi::c_void,
            buffersize: i32,
        ) -> i32;
        fn sysctl(
            name: *mut i32,
            namelen: u32,
            oldp: *mut std::ffi::c_void,
            oldlenp: *mut usize,
            newp: *mut std::ffi::c_void,
            newlen: usize,
        ) -> i32;
    }

    let pid_i32 = i32::try_from(pid).ok()?;
    let mut info = std::mem::MaybeUninit::<ProcBsdInfo>::zeroed();
    let expected_size = i32::try_from(std::mem::size_of::<ProcBsdInfo>()).ok()?;
    // SAFETY: `info` is a properly sized, zeroed `ProcBsdInfo` buffer matching `PROC_PIDTBSDINFO`.
    let rc = unsafe {
        proc_pidinfo(
            pid_i32,
            PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            expected_size,
        )
    };
    if rc != expected_size {
        return None;
    }
    // SAFETY: `proc_pidinfo` returned `expected_size`, initializing the struct.
    let info = unsafe { info.assume_init() };
    let cstr_field = |bytes: &[u8]| -> String {
        let len = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        String::from_utf8_lossy(&bytes[..len]).into_owned()
    };
    let comm = {
        let name = cstr_field(&info.pbi_name);
        if name.is_empty() {
            cstr_field(&info.pbi_comm)
        } else {
            name
        }
    };

    let mut mib = [CTL_KERN, KERN_PROCARGS2, pid_i32];
    let mut len: usize = 0;
    let args = {
        // SAFETY: querying buffer size with null `oldp` and valid `mib`/`len`.
        let size_rc = unsafe {
            sysctl(
                mib.as_mut_ptr(),
                3,
                std::ptr::null_mut(),
                &raw mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if size_rc == 0 && (4..=1024 * 1024).contains(&len) {
            let mut buf = vec![0u8; len];
            // SAFETY: `buf` has length `len` matching `oldlenp`.
            let read_rc = unsafe {
                sysctl(
                    mib.as_mut_ptr(),
                    3,
                    buf.as_mut_ptr().cast(),
                    &raw mut len,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if read_rc == 0 && len >= 4 {
                buf.truncate(len);
                let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
                if argc > 0 {
                    let mut pos = 4usize;
                    while pos < buf.len() && buf[pos] != 0 {
                        pos += 1;
                    }
                    while pos < buf.len() && buf[pos] == 0 {
                        pos += 1;
                    }
                    let mut parts = Vec::new();
                    for _ in 0..argc {
                        if pos >= buf.len() {
                            break;
                        }
                        let start = pos;
                        while pos < buf.len() && buf[pos] != 0 {
                            pos += 1;
                        }
                        let part = String::from_utf8_lossy(&buf[start..pos]).into_owned();
                        if !part.is_empty() {
                            parts.push(part);
                        }
                        pos += 1;
                    }
                    (!parts.is_empty()).then(|| parts.join(" "))
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    };

    let base_name = |token: &str| -> String {
        token
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(token)
            .trim_start_matches('-')
            .to_ascii_lowercase()
    };
    let command = args
        .as_deref()
        .and_then(|a| a.split_whitespace().next())
        .map(base_name)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| base_name(&comm));
    Some(cleo_store::session::ProcessRow {
        ppid: info.pbi_ppid,
        command,
        args,
    })
}

/// Attempt to serve the command natively via `cleo-store`.
/// Returns `None` before writing any output whenever fallback is required.
fn try_native(args: &[String]) -> Option<u8> {
    let debug = std::env::var_os("CLEO_NATIVE_DEBUG").as_deref() == Some(std::ffi::OsStr::new("1"));
    if let Some(parsed) = parse_native_session_status_args(args) {
        return try_native_session_status(&parsed, debug);
    }
    let parsed = parse_native_show_args(args)?;
    let paths = resolve_project_paths()?;
    let db_path = paths.cleo_dir.join("cleo.db");
    let store = match ProjectStore::open_readonly(&db_path) {
        Ok(store) => store,
        Err(err) => {
            if debug {
                eprintln!("[cleo-native] fallback on open: {err}");
            }
            return None;
        }
    };
    let req = ShowRequest {
        raw_task_id: parsed.raw_task_id,
        full: parsed.full,
        field_pointer: parsed.field_pointer,
        project_root_display: paths.display_root.as_deref(),
        cleo_dir: &paths.cleo_dir,
        caller_worktree_root: paths.caller_worktree_root.as_deref(),
    };
    let response = match execute_show(&store, &req) {
        Ok(response) => response,
        Err(err) => {
            if debug {
                eprintln!("[cleo-native] fallback on show: {err}");
            }
            return None;
        }
    };
    // Final post-read, pre-stdout restore-race guard: verify the restore marker
    // is still absent and neither `cleo.db` nor `-wal` changed inode before
    // emitting any bytes to stdout.
    if let Err(err) = store.verify_unchanged() {
        if debug {
            eprintln!("[cleo-native] fallback before stdout: {err}");
        }
        return None;
    }
    if std::io::stdout()
        .write_all(response.stdout.as_bytes())
        .is_err()
    {
        return Some(1);
    }
    Some(response.exit_code)
}

/// Serve eligible bound `cleo session status` reads natively via `cleo-store` (T15801).
fn try_native_session_status(parsed: &NativeSessionStatusArgs<'_>, debug: bool) -> Option<u8> {
    let paths = resolve_project_paths()?;
    let db_path = paths.cleo_dir.join("cleo.db");
    let store = match ProjectStore::open_readonly(&db_path) {
        Ok(store) => store,
        Err(err) => {
            if debug {
                eprintln!("[cleo-native] fallback on session status open: {err}");
            }
            return None;
        }
    };
    let req = SessionStatusRequest {
        explicit_session_id: parsed.explicit_session_id,
        full: parsed.full,
        field_pointer: parsed.field_pointer,
        project_root_display: paths.display_root.as_deref(),
        project_root: &paths.project_root,
        caller_worktree_root: paths.caller_worktree_root.as_deref(),
    };
    let response = match execute_session_status_with_hooks(
        &store,
        &req,
        std::time::SystemTime::now(),
        &|k| std::env::var(k).ok(),
        &detect_fast_ancestor_anchor,
    ) {
        Ok(response) => response,
        Err(err) => {
            if debug {
                eprintln!("[cleo-native] fallback on session status: {err}");
            }
            return None;
        }
    };
    if let Err(err) = store.verify_unchanged() {
        if debug {
            eprintln!("[cleo-native] fallback before session status stdout: {err}");
        }
        return None;
    }
    if std::io::stdout()
        .write_all(response.stdout.as_bytes())
        .is_err()
    {
        return Some(1);
    }
    Some(response.exit_code)
}

/// Mirror `warmEnabled` in `packages/cleo/bin/warm-client.js`:
/// CI and test runners must explicitly opt in, and `CLEO_WARM=0` always disables warm reads.
fn warm_enabled() -> bool {
    if std::env::var_os("CLEO_WARM").as_deref() == Some(std::ffi::OsStr::new("0")) {
        return false;
    }
    let is_one = |key: &str| std::env::var_os(key).as_deref() == Some(std::ffi::OsStr::new("1"));
    if is_one("CLEO_WARM") || is_one("CLEO_WARM_AUTOSTART") {
        return true;
    }
    let non_empty = |key: &str| std::env::var_os(key).is_some_and(|v| !v.is_empty());
    !(non_empty("CI")
        || non_empty("VITEST")
        || non_empty("NODE_TEST_CONTEXT")
        || non_empty("JEST_WORKER_ID")
        || std::env::var_os("NODE_ENV").as_deref() == Some(std::ffi::OsStr::new("test")))
}

/// Mirror createCliMeta's project disclosure without opening a store.
fn project_root() -> Option<String> {
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let mut root = ["CLEO_WORKTREE_ROOT", "CLEO_ROOT", "CLEO_PROJECT_ROOT"]
        .into_iter()
        .find_map(|k| std::env::var_os(k).filter(|v| !v.is_empty()))
        .map(PathBuf::from)
        .or_else(|| {
            let mut dir = PathBuf::from(std::env::var_os("CLEO_DIR")?);
            if dir.ends_with(".cleo") {
                dir.pop();
            }
            dir.is_absolute().then_some(dir)
        });
    if root.is_none() {
        for dir in std::env::current_dir().ok()?.ancestors() {
            if dir.parent().is_none() || Some(dir) == home.as_deref() {
                break;
            }
            let git = dir.join(".git");
            if git.is_file() {
                let marker = std::fs::read_to_string(git).ok()?;
                let link = dir.join(marker.strip_prefix("gitdir:")?.trim());
                let worktrees = link.parent()?;
                if worktrees.ends_with("worktrees") {
                    let main = worktrees.parent()?.parent()?;
                    if main.join(".cleo").is_dir() {
                        root = Some(main.canonicalize().ok()?);
                        break;
                    }
                }
            } else if git.is_dir() {
                root = dir.join(".cleo").is_dir().then(|| dir.to_owned());
                break;
            } else if let Ok(info) = std::fs::read(dir.join(".cleo/project-info.json"))
                && serde_json::from_slice::<serde_json::Value>(&info)
                    .ok()
                    .and_then(|v| v["projectId"].as_str().map(|s| !s.is_empty()))
                    == Some(true)
            {
                root = Some(dir.to_owned());
                break;
            }
        }
    }
    let root = root?;
    if let Some(home) = home
        && !home.as_os_str().is_empty()
        && root != home
        && let Ok(rest) = root.strip_prefix(home)
    {
        return Some(format!("~/{}", rest.to_str()?));
    }
    root.into_os_string().into_string().ok()
}

/// Serialize in the same field order as core/output.ts, including optional session metadata.
fn version_line() -> Option<String> {
    use serde::Serialize;
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Meta {
        operation: &'static str,
        request_id: String,
        #[serde(rename = "duration_ms")]
        duration_ms: u32,
        timestamp: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        origin_session_id: String,
        execution_session_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        project_root: Option<String>,
    }
    #[derive(Serialize)]
    struct Envelope {
        success: bool,
        data: serde_json::Value,
        meta: Meta,
    }
    let session_id = [
        "CLEO_SESSION_ID",
        "CLEO_SESSION",
        "CLAUDE_SESSION_ID",
        "AIDER_SESSION_ID",
    ]
    .into_iter()
    .find_map(|key| std::env::var(key).ok().filter(|s| !s.is_empty()));
    let execution_session_id = std::env::var("CLEO_EXECUTION_SESSION_ID")
        .or_else(|_| std::env::var("CLEO_SESSION_EXECUTION_ID"))
        .unwrap_or_else(|_| uuid::Uuid::new_v4().to_string());
    let origin_session_id = std::env::var("CLEO_ORIGIN_SESSION_ID")
        .or_else(|_| std::env::var("CLEO_SESSION_ORIGIN_ID"))
        .unwrap_or_else(|_| {
            session_id
                .clone()
                .unwrap_or_else(|| execution_session_id.clone())
        });
    let envelope = Envelope {
        success: true,
        data: serde_json::json!({"version": package_version()?}),
        meta: Meta {
            operation: "cli.output",
            request_id: uuid::Uuid::new_v4().to_string(),
            duration_ms: 0,
            timestamp: utc_rfc3339_millis(std::time::SystemTime::now()),
            session_id,
            origin_session_id,
            execution_session_id,
            project_root: project_root(),
        },
    };
    Some(serde_json::to_string(&envelope).ok()? + "\n")
}

/// Root probes need neither a listening daemon nor Node.
fn offline(arg: &str) -> Option<String> {
    match arg {
        "--version" => version_line(),
        "--help" => {
            let enabled = |key| std::env::var_os(key).is_some_and(|s| !s.is_empty());
            let colour = (std::io::IsTerminal::is_terminal(&std::io::stdout())
                || std::env::var("FORCE_COLOR").as_deref() == Ok("1"))
                && !enabled("NO_COLOR")
                && !enabled("TEST")
                && !enabled("CI")
                && std::env::var("TERM").as_deref() != Ok("dumb");
            let file = if colour { "help-color.txt" } else { "help.txt" };
            let help = std::fs::read_to_string(bin_dir()?.join(file)).ok()?;
            // The same release build serves the candidate and stable npm versions.
            let (title, rest) = help.split_once("(cleo v")?;
            let (_, rest) = rest.split_once(')')?;
            Some(format!("{title}(cleo v{}){rest}", package_version()?))
        }
        _ => None,
    }
}

/// Only the passive lead view is eligible within the session family (T15594).
/// Match bin/warm-commands.js, including the fixed-size base64url digest.
#[cfg(unix)]
fn is_warm_lead_read(args: &[String]) -> bool {
    let [verb, board, lead, rest @ ..] = args else {
        return false;
    };
    if verb != "session" || board != "board" || lead != "--lead" {
        return false;
    }
    let rest = match rest {
        [flag, tail @ ..] if flag == "--no-mbx" => tail,
        _ => rest,
    };
    match rest {
        [] => true,
        [flag, cursor] if flag == "--cursor" => {
            cursor.strip_prefix("lead.").is_some_and(|digest| {
                digest.len() == 43
                    && digest
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
            })
        }
        _ => false,
    }
}

#[cfg(unix)]
fn current_uid() -> u32 {
    unsafe extern "C" {
        fn getuid() -> u32;
    }
    // SAFETY: getuid(2) has no preconditions and is always safe to call.
    unsafe { getuid() }
}

/// Derive the hash-shortened warm socket path, matching `getWarmSocketPath` in
/// `@cleocode/paths` byte-for-byte (strictly under 64 bytes on every platform, T15741).
#[cfg(unix)]
fn warm_socket_path(cleo_home: &Path, xdg_runtime_dir: Option<&str>, uid: Option<u32>) -> PathBuf {
    let raw = cleo_home.to_string_lossy();
    let trimmed = if raw.len() > 1 {
        raw.trim_end_matches(['/', '\\'])
    } else {
        raw.as_ref()
    };
    let normalized = if trimmed.is_empty() {
        raw.as_ref()
    } else {
        trimmed
    };
    let digest = Sha256::digest(normalized.as_bytes());
    let mut hash12 = String::with_capacity(12);
    for byte in &digest[..6] {
        use std::fmt::Write as _;
        let _ = write!(&mut hash12, "{byte:02x}");
    }
    if let Some(raw_xdg) = xdg_runtime_dir
        && raw_xdg.starts_with('/')
    {
        let xdg = if raw_xdg.len() > 1 {
            raw_xdg.trim_end_matches('/')
        } else {
            raw_xdg
        };
        let candidate = format!("{xdg}/cleo-w-{hash12}/warm.sock");
        if candidate.len() < WARM_SOCKET_MAX_BYTES {
            return PathBuf::from(candidate);
        }
    }
    if let Some(uid) = uid {
        let candidate = format!("/tmp/cleo-w-{uid}-{hash12}/warm.sock");
        if candidate.len() < WARM_SOCKET_MAX_BYTES {
            return PathBuf::from(candidate);
        }
    }
    PathBuf::from(format!("/tmp/cleo-w-{hash12}/warm.sock"))
}

/// Derive a 12-character lowercase hex key identifying a warm socket path,
/// matching `getWarmSocketKey` in `@cleocode/paths` byte-for-byte (T15741).
#[cfg(unix)]
fn warm_socket_key(socket_path: &Path) -> String {
    let digest = Sha256::digest(socket_path.to_string_lossy().as_bytes());
    let mut hash12 = String::with_capacity(12);
    for byte in &digest[..6] {
        use std::fmt::Write as _;
        let _ = write!(&mut hash12, "{byte:02x}");
    }
    hash12
}

/// Result of inspecting a Unix warm socket and its runtime directory before
/// connecting or sending credentials (T15741).
#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
enum SocketCheck {
    /// Directory is a non-symlink `0700` dir owned by `uid`, and socket is a non-symlink Unix socket.
    Ready,
    /// Base runtime directory is accessible and writable, but the socket dir or socket does not exist yet.
    NotRunning,
    /// Path, base directory, runtime directory, or socket entry cannot be safely used.
    Unusable(String),
}

#[cfg(unix)]
fn dir_is_writable_searchable(dir: &Path) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    const W_OK: i32 = 2;
    const X_OK: i32 = 1;
    unsafe extern "C" {
        fn access(path: *const std::ffi::c_char, mode: i32) -> i32;
    }
    let c_path = CString::new(dir.as_os_str().as_bytes())
        .map_err(|_| "path contains interior NUL byte".to_owned())?;
    // SAFETY: c_path is a valid NUL-terminated path string; access(2) reads it only.
    let rc = unsafe { access(c_path.as_ptr(), W_OK | X_OK) };
    if rc == 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error().to_string())
    }
}

/// Validate that a Unix socket path and its runtime directory can be safely
/// used before connecting or sending credentials (T15741).
#[cfg(unix)]
fn inspect_socket_path(socket_path: &Path, uid: u32) -> SocketCheck {
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    let byte_len = socket_path.as_os_str().as_encoded_bytes().len();
    if byte_len > MAX_SOCKET_PATH {
        return SocketCheck::Unusable(format!(
            "path length {byte_len} exceeds {MAX_SOCKET_PATH}-byte Unix socket limit"
        ));
    }
    let Some(parent) = socket_path.parent() else {
        return SocketCheck::Unusable("socket path has no parent directory".to_owned());
    };
    match std::fs::symlink_metadata(parent) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return SocketCheck::Unusable(
                    "socket runtime directory is not a regular directory".to_owned(),
                );
            }
            if meta.uid() != uid {
                return SocketCheck::Unusable(
                    "socket runtime directory is owned by another user".to_owned(),
                );
            }
            let perms = meta.mode() & 0o777;
            if perms != 0o700 {
                return SocketCheck::Unusable(format!(
                    "socket runtime directory permissions 0{perms:o} must be 0700"
                ));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if let Some(base) = parent.parent() {
                match std::fs::metadata(base) {
                    Ok(meta) if meta.is_dir() => {
                        if let Err(access_err) = dir_is_writable_searchable(base) {
                            return SocketCheck::Unusable(format!(
                                "socket base directory is unavailable ({access_err}): {}",
                                base.display()
                            ));
                        }
                    }
                    Ok(_) => {
                        return SocketCheck::Unusable(format!(
                            "socket base directory is not a directory: {}",
                            base.display()
                        ));
                    }
                    Err(base_err) => {
                        return SocketCheck::Unusable(format!(
                            "socket base directory is unavailable ({base_err}): {}",
                            base.display()
                        ));
                    }
                }
            }
            return SocketCheck::NotRunning;
        }
        Err(err) => {
            return SocketCheck::Unusable(format!("cannot inspect socket directory: {err}"));
        }
    }
    match std::fs::symlink_metadata(socket_path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_socket() {
                return SocketCheck::Unusable("warm socket path is not a Unix socket".to_owned());
            }
            SocketCheck::Ready
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => SocketCheck::NotRunning,
        Err(err) => SocketCheck::Unusable(format!("cannot inspect warm socket: {err}")),
    }
}

/// Report an unusable warm socket once on stderr before falling back (T15741).
#[cfg(unix)]
fn report_socket_unavailable(socket_path: &Path, reason: &str) {
    eprintln!(
        "[cleo] warm socket unavailable ({reason}): {}; falling back to direct CLI",
        socket_path.display()
    );
}

/// Run the command through the daemon; None means "use the direct path".
#[cfg(unix)]
fn warm(args: &[String], started_ms: u128, prime: &mut bool) -> Option<u8> {
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    if !warm_enabled() {
        return None;
    }
    let verb = args.first()?;
    if (!WARM_COMMANDS.contains(&verb.as_str()) && !is_warm_lead_read(args))
        || args.iter().skip(1).any(|a| a == "--help" || a == "-h")
    {
        return None;
    }
    let can_prime = verb != "--version" && verb != "--help";
    let home = cleo_home()?;
    let run_dir = home.join("run");
    let uid = current_uid();
    let xdg_runtime_dir = std::env::var("XDG_RUNTIME_DIR").ok();
    let socket_path = warm_socket_path(&home, xdg_runtime_dir.as_deref(), Some(uid));
    let socket_key = warm_socket_key(&socket_path);
    match inspect_socket_path(&socket_path, uid) {
        SocketCheck::Unusable(reason) => {
            report_socket_unavailable(&socket_path, &reason);
            *prime = false;
            return None;
        }
        SocketCheck::NotRunning => {
            *prime = can_prime;
            return None;
        }
        SocketCheck::Ready => {}
    }
    let token_path = run_dir.join(format!("warm-{socket_key}.token"));
    if !token_path.is_file() {
        *prime = can_prime && !token_path.exists();
        return None;
    }
    let token = std::fs::read_to_string(token_path).ok()?;
    let version = package_version()?;
    let cwd = std::env::current_dir()
        .ok()?
        .into_os_string()
        .into_string()
        .ok()?;
    let mut env = std::collections::BTreeMap::new();
    for (k, v) in std::env::vars_os() {
        env.insert(k.into_string().ok()?, v.into_string().ok()?);
    }
    env.remove("CLEO_WARM_DIRECT");
    env.remove("CLEO_WARM_HEAP_MB");
    env.remove("CLEO_LAUNCH_HEAP_MB");
    if let Some(marker) = env.remove("CLEO_CLI_UV_THREADPOOL_SIZE")
        && env.get("UV_THREADPOOL_SIZE") == Some(&marker)
    {
        env.remove("UV_THREADPOOL_SIZE");
    }
    let mut request = serde_json::json!({
        "v": PROTOCOL_VERSION, "token": token, "version": version, "argv": args,
        "cwd": cwd, "env": env, "ppid": std::process::id(), "ppidStart": started_ms.to_string(),
        "stdoutIsTTY": is_tty(1), "stderrIsTTY": is_tty(2),
    })
    .to_string();
    request.push('\n');
    let timeout = Duration::from_millis(
        std::env::var("CLEO_WARM_FIRST_FRAME_MS")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(3000u64)
            .clamp(1, 30000),
    );

    enum WarmEvent {
        Frame((u8, Vec<u8>)),
        NotRunning,
        Unusable(String),
    }

    // A full Unix socket backlog can block even connect(). Only the main thread
    // writes output, so a timeout can safely exec the direct CLI.
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let connect_path = socket_path.clone();
    std::thread::Builder::new()
        .spawn(move || {
            let mut stream = match UnixStream::connect(&connect_path) {
                Ok(stream) => stream,
                Err(e) => {
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                    ) {
                        let _ = tx.send(WarmEvent::NotRunning);
                    } else {
                        let _ = tx.send(WarmEvent::Unusable(e.to_string()));
                    }
                    return;
                }
            };
            if stream.write_all(request.as_bytes()).is_err() {
                return;
            }
            while let Some(frame) = read_frame(&mut stream) {
                let done = frame.0 >= 3;
                if tx.send(WarmEvent::Frame(frame)).is_err() || done {
                    break;
                }
            }
        })
        .ok()?;
    let mut out = std::io::stdout().lock();
    let mut err = std::io::stderr().lock();
    let mut started = false;
    loop {
        let wait = if started {
            Duration::from_secs(30)
        } else {
            timeout
        };
        let (kind, payload) = match rx.recv_timeout(wait) {
            Ok(WarmEvent::Frame(frame)) => frame,
            Ok(WarmEvent::NotRunning) => {
                *prime = can_prime;
                return None;
            }
            Ok(WarmEvent::Unusable(reason)) => {
                report_socket_unavailable(&socket_path, &reason);
                *prime = false;
                return None;
            }
            Err(_) => return lost(started, &mut err),
        };
        match kind {
            1 | 2 => {
                started = true;
                let sink: &mut dyn Write = if kind == 1 { &mut out } else { &mut err };
                if sink.write_all(&payload).is_err() {
                    return Some(1);
                }
            }
            3 => {
                let _ = out.flush();
                let _ = err.flush();
                return std::str::from_utf8(&payload)
                    .ok()
                    .and_then(|s| s.parse().ok())
                    .or_else(|| lost(started, &mut err));
            }
            _ => return lost(started, &mut err),
        }
    }
}

#[cfg(unix)]
fn read_frame(stream: &mut impl Read) -> Option<(u8, Vec<u8>)> {
    let mut head = [0u8; 5];
    stream.read_exact(&mut head).ok()?;
    let len = u32::from_be_bytes(head[1..].try_into().ok()?) as usize;
    if len > 64 * 1024 * 1024 {
        return None;
    }
    let mut payload = vec![0; len];
    stream.read_exact(&mut payload).ok()?;
    Some((head[0], payload))
}

#[cfg(not(unix))]
fn warm(_args: &[String], _started_ms: u128, _prime: &mut bool) -> Option<u8> {
    None
}

/// A broken stream: before output, fall back; after it, report and fail.
fn lost(started: bool, err: &mut dyn Write) -> Option<u8> {
    if !started {
        return None;
    }
    let _ = err.write_all(b"[cleo] warm daemon connection lost before the command finished\n");
    Some(1)
}

fn bin_dir() -> Option<PathBuf> {
    std::env::var_os("CLEO_WARM_DIRECT")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok()?.parent().map(PathBuf::from))
}

/// Resolve the V8 heap cap using the same precedence as `bin/launcher.sh`:
/// operator's `NODE_OPTIONS`, then `CLEO_MAX_OLD_SPACE_MB`, then install-time cap.
fn resolve_launch_heap_mb(default_mb: &str) -> String {
    if let Ok(opts) = std::env::var("NODE_OPTIONS") {
        for tok in opts.split_whitespace() {
            if let Some(val) = tok.strip_prefix("--max-old-space-size=")
                && !val.is_empty()
            {
                return val.to_owned();
            }
        }
    }
    if let Ok(raw) = std::env::var("CLEO_MAX_OLD_SPACE_MB")
        && !raw.is_empty()
        && raw.bytes().all(|b| b.is_ascii_digit())
        && raw.parse::<u64>().is_ok_and(|n| n > 0)
    {
        return raw;
    }
    if default_mb.is_empty() {
        "1536".to_owned()
    } else {
        default_mb.to_owned()
    }
}

/// Preserve the launcher's heap cap and skip a second socket attempt.
///
/// When `CLEO_LAUNCH_HEAP_MB` is set (the installed launcher `exec`'d this
/// binary directly, skipping `launcher.sh`), supervise the fallback `node`
/// child: set the default libuv threadpool, forward `SIGINT`/`SIGTERM`/`SIGHUP`,
/// and turn a `SIGABRT` heap abort into the `E_CLI_ABORTED` envelope.
fn direct(prime: bool) -> ExitCode {
    let dir = bin_dir();
    let Some(dir) = dir else {
        eprintln!("[cleo] cannot locate the cleo package for the direct path");
        return ExitCode::from(1);
    };
    let launch_default = std::env::var("CLEO_LAUNCH_HEAP_MB").ok();
    let heap = if let Ok(explicit) = std::env::var("CLEO_WARM_HEAP_MB") {
        Some(explicit)
    } else {
        launch_default.as_deref().map(resolve_launch_heap_mb)
    };
    let mut cmd = std::process::Command::new("node");
    if let Some(ref mb) = heap {
        cmd.arg(format!("--max-old-space-size={mb}"))
            .arg("--disable-warning=ExperimentalWarning");
    }
    cmd.arg(dir.join("cleo.js"))
        .args(std::env::args_os().skip(1))
        .env_remove("CLEO_WARM_DIRECT")
        .env_remove("CLEO_WARM_HEAP_MB")
        .env_remove("CLEO_LAUNCH_HEAP_MB");
    if launch_default.is_some()
        && std::env::var_os("UV_THREADPOOL_SIZE").is_none_or(|v| v.is_empty())
    {
        cmd.env("UV_THREADPOOL_SIZE", "64")
            .env("CLEO_CLI_UV_THREADPOOL_SIZE", "64");
    }
    // Only a missing token or dead listener may reach the JS client's guarded autostart.
    if !prime {
        cmd.env("CLEO_WARM", "0");
    }
    #[cfg(unix)]
    {
        if let Some(ref mb) = heap
            && launch_default.is_some()
        {
            return supervise_direct(cmd, mb);
        }
        use std::os::unix::process::CommandExt;
        let error = cmd.exec();
        eprintln!("[cleo] could not start node: {error}");
        ExitCode::from(1)
    }
    #[cfg(not(unix))]
    {
        match cmd.status() {
            Ok(s) => ExitCode::from(s.code().unwrap_or(1) as u8),
            Err(_) => ExitCode::from(1),
        }
    }
}

#[cfg(unix)]
mod unix_supervise {
    use std::sync::atomic::{AtomicI32, Ordering};

    pub const SIGHUP: i32 = 1;
    pub const SIGINT: i32 = 2;
    pub const SIGABRT: i32 = 6;
    pub const SIGTERM: i32 = 15;

    pub static CHILD_PID: AtomicI32 = AtomicI32::new(0);
    pub static PENDING_SIG: AtomicI32 = AtomicI32::new(0);

    unsafe extern "C" {
        pub fn kill(pid: i32, sig: i32) -> i32;
        pub fn signal(sig: i32, handler: Option<extern "C" fn(i32)>) -> usize;
    }

    pub extern "C" fn forward_signal(sig: i32) {
        let pid = CHILD_PID.load(Ordering::SeqCst);
        if pid > 0 {
            // SAFETY: kill(2) is async-signal-safe and pid is a live child pid.
            unsafe {
                kill(pid, sig);
            }
        } else {
            PENDING_SIG.store(sig, Ordering::SeqCst);
        }
    }
}

/// Supervise the fallback `node` process so `exec cleo-warm` keeps full
/// signal-forwarding and `E_CLI_ABORTED` parity with `bin/launcher.sh`.
#[cfg(unix)]
fn supervise_direct(mut cmd: std::process::Command, heap_mb: &str) -> ExitCode {
    use std::os::unix::process::ExitStatusExt;
    use std::sync::atomic::Ordering;
    use unix_supervise::{
        CHILD_PID, PENDING_SIG, SIGABRT, SIGHUP, SIGINT, SIGTERM, forward_signal,
    };

    for sig in [SIGINT, SIGTERM, SIGHUP] {
        // SAFETY: forward_signal is an extern "C" fn calling only async-signal-safe primitives.
        unsafe {
            unix_supervise::signal(sig, Some(forward_signal));
        }
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(error) => {
            eprintln!("[cleo] could not start node: {error}");
            return ExitCode::from(1);
        }
    };
    let pid = child.id() as i32;
    CHILD_PID.store(pid, Ordering::SeqCst);
    let pending = PENDING_SIG.swap(0, Ordering::SeqCst);
    if pending > 0 {
        // SAFETY: pid is the live child we just spawned.
        unsafe {
            unix_supervise::kill(pid, pending);
        }
    }
    let status = match child.wait() {
        Ok(status) => status,
        Err(error) => {
            eprintln!("[cleo] failed waiting for node: {error}");
            return ExitCode::from(1);
        }
    };
    CHILD_PID.store(0, Ordering::SeqCst);
    if let Some(sig) = status.signal() {
        if sig == SIGABRT {
            let msg = format!(
                "the CLI process (pid {pid}) aborted. If the output above reads \"Reached heap limit\", it exhausted its {heap_mb} MB V8 heap cap (chosen from this machine's RAM)."
            );
            let fix = "Run \"cleo doctor\" to check the project store size; if it reports a bloated store, run \"cleo session archive\" to move old session payloads out of the database (reversible with \"cleo session archive-restore <file>\"), then retry.";
            let envelope = serde_json::json!({
                "success": false,
                "error": {
                    "code": 1,
                    "codeName": "E_CLI_ABORTED",
                    "message": msg,
                    "fix": fix,
                    "retryable": false,
                }
            });
            println!("{envelope}");
            eprintln!("cleo: E_CLI_ABORTED: {msg} {fix}");
            return ExitCode::from(1);
        }
        // SAFETY: None is SIG_DFL (0); restore default disposition and re-raise.
        unsafe {
            unix_supervise::signal(sig, None);
            unix_supervise::kill(std::process::id() as i32, sig);
        }
        return ExitCode::from(128u8.saturating_add(sig as u8));
    }
    ExitCode::from(status.code().unwrap_or(1) as u8)
}

/// The CLEO home `@cleocode/paths` resolves (CLEO_HOME, else the platform data dir).
fn cleo_home() -> Option<PathBuf> {
    let value = std::env::var_os("CLEO_HOME").unwrap_or_default();
    let value = value.to_str()?.trim();
    if std::path::Path::new(value).is_absolute() {
        return Some(PathBuf::from(value));
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    if !home.is_absolute() {
        return None;
    }
    // Relative overrides resolve under HOME, never under an untrusted checkout.
    if !value.is_empty() {
        let relative = std::path::Path::new(value);
        return Some(home.join(relative.strip_prefix("~").unwrap_or(relative)));
    }
    if cfg!(target_os = "macos") {
        return Some(home.join("Library/Application Support/cleo"));
    }
    let data = std::env::var_os("XDG_DATA_HOME")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"));
    data.is_absolute().then(|| data.join("cleo"))
}

/// Use the installed CLI version, including release candidate suffixes.
fn package_version() -> Option<String> {
    let text = std::fs::read(bin_dir()?.join("../package.json")).ok()?;
    let pkg: serde_json::Value = serde_json::from_slice(&text).ok()?;
    Some(pkg["version"].as_str()?.to_owned())
}

#[cfg(unix)]
fn is_tty(fd: i32) -> bool {
    unsafe extern "C" {
        fn isatty(fd: i32) -> i32;
    }
    // SAFETY: isatty only inspects the descriptor.
    unsafe { isatty(fd) == 1 }
}

#[cfg(all(test, unix))]
mod tests {
    use super::{
        NativeSessionStatusArgs, NativeShowArgs, SocketCheck, WARM_SOCKET_MAX_BYTES,
        inspect_socket_path, parse_native_session_status_args, parse_native_show_args, read_frame,
        utc_rfc3339_millis, warm_socket_key, warm_socket_path,
    };
    use std::path::Path;
    use std::time::{Duration, UNIX_EPOCH};

    #[test]
    fn parses_only_supported_native_show_invocations() {
        let s = |xs: &[&str]| xs.iter().map(|v| (*v).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            parse_native_show_args(&s(&["show", "T15412"])),
            Some(NativeShowArgs {
                raw_task_id: "T15412",
                full: false,
                field_pointer: None,
            })
        );
        assert_eq!(
            parse_native_show_args(&s(&["show", "T15412", "--full"])),
            Some(NativeShowArgs {
                raw_task_id: "T15412",
                full: true,
                field_pointer: None,
            })
        );
        assert_eq!(
            parse_native_show_args(&s(&["show", "T15412", "--field", "/data/task/title"])),
            Some(NativeShowArgs {
                raw_task_id: "T15412",
                full: false,
                field_pointer: Some("/data/task/title"),
            })
        );
        assert_eq!(
            parse_native_show_args(&s(&["show", "--field=/data/task/title", "T15412"])),
            Some(NativeShowArgs {
                raw_task_id: "T15412",
                full: false,
                field_pointer: Some("/data/task/title"),
            })
        );
        // Unsupported verbs, flags, batch IDs, and legacy non-pointer --field fall back to Node.
        assert_eq!(parse_native_show_args(&s(&["find", "T15412"])), None);
        assert_eq!(parse_native_show_args(&s(&["show", "T1", "T2"])), None);
        assert_eq!(parse_native_show_args(&s(&["show", "T1", "--human"])), None);
        assert_eq!(
            parse_native_show_args(&s(&["show", "T1", "--history"])),
            None
        );
        assert_eq!(
            parse_native_show_args(&s(&["show", "T1", "--relations"])),
            None
        );
        assert_eq!(
            parse_native_show_args(&s(&["show", "T1", "--output", "id"])),
            None
        );
        assert_eq!(
            parse_native_show_args(&s(&["show", "T1", "--field", "title"])),
            None
        );
        assert_eq!(parse_native_show_args(&s(&["show", "--help"])), None);
    }

    #[test]
    fn parses_only_supported_native_session_status_invocations() {
        let s = |xs: &[&str]| xs.iter().map(|v| (*v).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status"])),
            Some(NativeSessionStatusArgs {
                explicit_session_id: None,
                full: false,
                field_pointer: None,
            })
        );
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status", "--json", "--full"])),
            Some(NativeSessionStatusArgs {
                explicit_session_id: None,
                full: true,
                field_pointer: None,
            })
        );
        assert_eq!(
            parse_native_session_status_args(&s(&[
                "session",
                "status",
                "--session",
                "ses_20261225060017_19ab4e",
                "--field",
                "/data/session/session/status"
            ])),
            Some(NativeSessionStatusArgs {
                explicit_session_id: Some("ses_20261225060017_19ab4e"),
                full: false,
                field_pointer: Some("/data/session/session/status"),
            })
        );
        assert_eq!(
            parse_native_session_status_args(&s(&[
                "session",
                "status",
                "--session=ses_20261225060017_19ab4e",
                "--field=/data/session/hasActiveSession"
            ])),
            Some(NativeSessionStatusArgs {
                explicit_session_id: Some("ses_20261225060017_19ab4e"),
                full: false,
                field_pointer: Some("/data/session/hasActiveSession"),
            })
        );
        // Unsupported subcommands, flags, duplicates, and non-pointer --field fall back to Node.
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "list"])),
            None
        );
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status", "--human"])),
            None
        );
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status", "--help"])),
            None
        );
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status", "--describe"])),
            None
        );
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status", "--field", "session"])),
            None
        );
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status", "--field", ""])),
            None
        );
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status", "--field="])),
            None
        );
        assert_eq!(
            parse_native_show_args(&s(&["show", "T1", "--field", ""])),
            None
        );
        assert_eq!(
            parse_native_show_args(&s(&["show", "T1", "--field="])),
            None
        );
        assert_eq!(
            parse_native_session_status_args(&s(&["session", "status", "extra"])),
            None
        );
        assert_eq!(
            parse_native_session_status_args(&s(&[
                "session",
                "status",
                "--session",
                "ses_20261225060017_19ab4e",
                "--session",
                "ses_20261225060018_19ab4e"
            ])),
            None
        );
    }

    #[test]
    fn rejects_truncated_and_oversized_frames() {
        assert_eq!(
            read_frame(&mut &[3, 0, 0, 0, 1, 48][..]),
            Some((3, vec![48]))
        );
        assert!(read_frame(&mut &[1, 0, 0, 0, 1][..]).is_none());
        assert!(read_frame(&mut &[1, 255, 255, 255, 255][..]).is_none());
    }

    #[test]
    fn formats_utc_rfc3339_millis_across_leap_years() {
        assert_eq!(utc_rfc3339_millis(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        // 2000-02-29T12:34:56.789Z (leap day on 400-year boundary)
        assert_eq!(
            utc_rfc3339_millis(UNIX_EPOCH + Duration::new(951_827_696, 789_000_000)),
            "2000-02-29T12:34:56.789Z"
        );
        // 2024-02-29T23:59:59.999Z
        assert_eq!(
            utc_rfc3339_millis(UNIX_EPOCH + Duration::new(1_709_251_199, 999_000_000)),
            "2024-02-29T23:59:59.999Z"
        );
        // 2026-12-20T09:46:02.952Z
        assert_eq!(
            utc_rfc3339_millis(UNIX_EPOCH + Duration::new(1_797_759_962, 952_000_000)),
            "2026-12-20T09:46:02.952Z"
        );
    }

    #[test]
    fn warm_socket_path_stays_under_64_bytes_and_matches_paths_package() {
        let long_macos_home = Path::new(
            "/Users/some-very-long-username/Library/Application Support/cleo/nested/worktree/sandbox/home",
        );
        let mac = warm_socket_path(long_macos_home, None, Some(501));
        assert!(
            mac.as_os_str().len() < WARM_SOCKET_MAX_BYTES,
            "expected < {WARM_SOCKET_MAX_BYTES} bytes, got {}",
            mac.display()
        );
        assert!(mac.to_string_lossy().starts_with("/tmp/cleo-w-501-"));
        assert!(mac.to_string_lossy().ends_with("/warm.sock"));

        // Trailing slash normalizes to the same hash.
        let with_slash = warm_socket_path(
            Path::new(
                "/Users/some-very-long-username/Library/Application Support/cleo/nested/worktree/sandbox/home/",
            ),
            None,
            Some(501),
        );
        assert_eq!(mac, with_slash);

        // Short XDG_RUNTIME_DIR is used when result stays under 64 bytes.
        let xdg_short = warm_socket_path(long_macos_home, Some("/run/user/1000"), Some(1000));
        assert!(xdg_short.as_os_str().len() < WARM_SOCKET_MAX_BYTES);
        assert!(
            xdg_short
                .to_string_lossy()
                .starts_with("/run/user/1000/cleo-w-")
        );

        // Overlong XDG_RUNTIME_DIR falls back to /tmp so length stays under 64 bytes.
        let xdg_long = warm_socket_path(
            long_macos_home,
            Some("/var/folders/very-long-prefix/xxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/T"),
            Some(501),
        );
        assert_eq!(xdg_long, mac);

        // inspect_socket_path rejects overlong Unix socket paths with a clear reason.
        let too_long = Path::new("/tmp/").join("a".repeat(110)).join("warm.sock");
        match inspect_socket_path(&too_long, 501) {
            SocketCheck::Unusable(err) => assert!(err.contains("103-byte"), "{err}"),
            other => panic!("expected Unusable, got {other:?}"),
        }

        // inspect_socket_path treats a missing XDG_RUNTIME_DIR base as Unusable, never silent.
        let bad_base = Path::new("/nonexistent-xdg-base-t15741/cleo-w-0123456789ab/warm.sock");
        match inspect_socket_path(bad_base, 501) {
            SocketCheck::Unusable(err) => assert!(err.contains("base directory"), "{err}"),
            other => panic!("expected Unusable for missing base dir, got {other:?}"),
        }

        // warm_socket_key produces a deterministic 12-char hex digest.
        let key1 = warm_socket_key(&mac);
        let key2 = warm_socket_key(&xdg_short);
        assert_eq!(key1.len(), 12);
        assert_ne!(key1, key2);
    }
}
