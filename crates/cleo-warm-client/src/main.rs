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
        if let Some(code) = warm(args, started_ms, &mut prime) {
            return ExitCode::from(code);
        }
    }
    direct(prime)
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
            timestamp: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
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

    let verb = args.first()?;
    if !WARM_COMMANDS.contains(&verb.as_str())
        || args.iter().skip(1).any(|a| a == "--help" || a == "-h")
    {
        return None;
    }
    let run_dir = cleo_home()?.join("run");
    let socket_path = run_dir.join("warm.sock");
    if socket_path.as_os_str().len() > MAX_SOCKET_PATH {
        return None;
    }
    let token_path = run_dir.join("warm.token");
    if !token_path.is_file() {
        *prime = !token_path.exists();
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
                *prime = true;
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

/// Preserve the launcher's heap cap and skip a second socket attempt.
fn direct(prime: bool) -> ExitCode {
    let dir = bin_dir();
    let Some(dir) = dir else {
        eprintln!("[cleo] cannot locate the cleo package for the direct path");
        return ExitCode::from(1);
    };
    let mut cmd = std::process::Command::new("node");
    if let Ok(heap) = std::env::var("CLEO_WARM_HEAP_MB") {
        cmd.arg(format!("--max-old-space-size={heap}"))
            .arg("--disable-warning=ExperimentalWarning");
    }
    cmd.arg(dir.join("cleo.js"))
        .args(std::env::args_os().skip(1))
        .env_remove("CLEO_WARM_DIRECT")
        .env_remove("CLEO_WARM_HEAP_MB");
    // Only a missing token or dead listener may reach the JS client's guarded autostart.
    if !prime {
        cmd.env("CLEO_WARM", "0");
    }
    #[cfg(unix)]
    {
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
    use super::read_frame;

    #[test]
    fn rejects_truncated_and_oversized_frames() {
        assert_eq!(
            read_frame(&mut &[3, 0, 0, 0, 1, 48][..]),
            Some((3, vec![48]))
        );
        assert!(read_frame(&mut &[1, 0, 0, 0, 1][..]).is_none());
        assert!(read_frame(&mut &[1, 255, 255, 255, 255][..]).is_none());
    }
}
