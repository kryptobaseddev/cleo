// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Native thin client of the warm CLI daemon (T15090 prototype).
//!
//! Speaks the protocol of `packages/cleo/src/cli/warm/protocol.ts`: one JSON
//! request line (token, version, argv, cwd, env, ppid and its start time, TTY
//! flags), then frames
//! of `[kind u8][len u32 BE][payload]` back: 1 stdout, 2 stderr, 3 exit code,
//! 4 refusal before any output.
//!
//! Whenever the warm path cannot answer before the first output byte (no
//! daemon, no token, a refusal, an unbindable socket path, no first frame in
//! time, a non-UTF-8 argument or variable) it `exec`s the direct path,
//! `node <dir>/cleo.js <args>` (only dead listeners allow autostart). The caller sees
//! the same bytes and exit code either way. `<dir>` is this binary's own
//! directory (it is installed beside `bin/cleo.js`), or `CLEO_WARM_DIRECT`.
//!
//! The socket lives at `<cleoHome>/run/warm.sock`. `<cleoHome>` is
//! `CLEO_HOME`, else the platform data directory `@cleocode/paths` resolves
//! (macOS `~/Library/Application Support/cleo`, Linux
//! `${XDG_DATA_HOME:-~/.local/share}/cleo`). A mismatch only means no socket is
//! found, which falls back.

use std::io::{Read, Write};
use std::path::PathBuf;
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
        if warm_enabled()
            && let Some(code) = warm(args, started_ms, &mut prime)
        {
            return ExitCode::from(code);
        }
    }
    direct(prime)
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

/// Format a UTC `SystemTime` as `YYYY-MM-DDTHH:MM:SS.mmmZ` without linking
/// `chrono` / `iana-time-zone` (which pulls `CoreFoundation` and `libiconv` on macOS).
fn utc_rfc3339_millis(time: std::time::SystemTime) -> String {
    let dur = time
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default();
    let secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (secs / 86_400) as i64;
    let sod = secs % 86_400;
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;
    // Howard Hinnant's civil_from_days (days since 1970-01-01).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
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

/// Run the command through the daemon; None means "use the direct path".
#[cfg(unix)]
fn warm(args: &[String], started_ms: u128, prime: &mut bool) -> Option<u8> {
    use std::os::unix::net::UnixStream;
    use std::time::Duration;

    if !warm_enabled() {
        return None;
    }
    let verb = args.first()?;
    if !WARM_COMMANDS.contains(&verb.as_str())
        || args.iter().skip(1).any(|a| a == "--help" || a == "-h")
    {
        return None;
    }
    let can_prime = verb != "--version" && verb != "--help";
    let run_dir = cleo_home()?.join("run");
    let socket_path = run_dir.join("warm.sock");
    if socket_path.as_os_str().len() > MAX_SOCKET_PATH {
        return None;
    }
    let token_path = run_dir.join("warm.token");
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

    // A full Unix socket backlog can block even connect(). Only the main thread
    // writes output, so a timeout can safely exec the direct CLI.
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new()
        .spawn(move || {
            let mut stream = match UnixStream::connect(socket_path) {
                Ok(stream) => stream,
                Err(e) => {
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                    ) {
                        let _ = tx.send(None);
                    }
                    return;
                }
            };
            if stream.write_all(request.as_bytes()).is_err() {
                return;
            }
            while let Some(frame) = read_frame(&mut stream) {
                let done = frame.0 >= 3;
                if tx.send(Some(frame)).is_err() || done {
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
            Ok(Some(frame)) => frame,
            Ok(None) => {
                *prime = can_prime;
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
    use super::{read_frame, utc_rfc3339_millis};
    use std::time::{Duration, UNIX_EPOCH};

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
}
