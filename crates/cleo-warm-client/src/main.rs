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
//! `node <dir>/cleo.js <args>` with `CLEO_WARM` cleared, so the caller sees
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
    if let Some(args) = &args {
        if let Some(code) = warm(args, started_ms) {
            return ExitCode::from(code);
        }
    }
    direct()
}

/// Run the command through the daemon; None means "use the direct path".
#[cfg(unix)]
fn warm(args: &[String], started_ms: u128) -> Option<u8> {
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
    let token = std::fs::read_to_string(run_dir.join("warm.token")).ok()?;
    let version = package_version()?;
    let cwd = std::env::current_dir()
        .ok()?
        .into_os_string()
        .into_string()
        .ok()?;
    let mut env = String::new();
    let mut marker: Option<String> = None;
    let mut vars: Vec<(String, String)> = Vec::new();
    for (k, v) in std::env::vars_os() {
        vars.push((k.into_string().ok()?, v.into_string().ok()?));
    }
    for (k, v) in &vars {
        if k == "CLEO_CLI_UV_THREADPOOL_SIZE" {
            marker = Some(v.clone());
        }
    }
    for (k, v) in &vars {
        // The CLI drops the shim's marked UV_THREADPOOL_SIZE at startup; so do we.
        if k == "CLEO_CLI_UV_THREADPOOL_SIZE" || k == "CLEO_WARM_DIRECT" {
            continue;
        }
        if k == "UV_THREADPOOL_SIZE" && marker.as_deref() == Some(v.as_str()) {
            continue;
        }
        if !env.is_empty() {
            env.push(',');
        }
        env.push_str(&json_str(k));
        env.push(':');
        env.push_str(&json_str(v));
    }
    let argv: Vec<String> = args.iter().map(|a| json_str(a)).collect();
    let stdout_tty = is_tty(1);
    let request = format!(
        "{{\"v\":{PROTOCOL_VERSION},\"token\":{},\"version\":{},\"argv\":[{}],\"cwd\":{},\"env\":{{{}}},\"ppid\":{},\"ppidStart\":\"{}\",\"stdoutIsTTY\":{},\"stderrIsTTY\":{}}}\n",
        json_str(&token),
        json_str(&version),
        argv.join(","),
        json_str(&cwd),
        env,
        std::process::id(),
        started_ms,
        stdout_tty,
        is_tty(2),
    );

    let mut stream = UnixStream::connect(&socket_path).ok()?;
    stream.write_all(request.as_bytes()).ok()?;
    let first_frame_ms: u64 = std::env::var("CLEO_WARM_FIRST_FRAME_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3000);
    stream
        .set_read_timeout(Some(Duration::from_millis(first_frame_ms)))
        .ok()?;

    let mut out = std::io::stdout().lock();
    let mut err = std::io::stderr().lock();
    let mut started = false;
    loop {
        let mut head = [0u8; 5];
        if stream.read_exact(&mut head).is_err() {
            return lost(started, &mut err);
        }
        let len = u32::from_be_bytes([head[1], head[2], head[3], head[4]]) as usize;
        let mut payload = vec![0u8; len];
        if stream.read_exact(&mut payload).is_err() {
            return lost(started, &mut err);
        }
        match head[0] {
            1 | 2 => {
                if !started {
                    started = true;
                    stream.set_read_timeout(None).ok();
                }
                let sink: &mut dyn Write = if head[0] == 1 { &mut out } else { &mut err };
                if sink.write_all(&payload).is_err() {
                    return Some(1);
                }
            }
            3 => {
                let _ = out.flush();
                let _ = err.flush();
                let code: i64 = std::str::from_utf8(&payload)
                    .ok()?
                    .trim()
                    .parse()
                    .ok()
                    .unwrap_or(1);
                return Some((code & 0xff) as u8);
            }
            _ => return lost(started, &mut err),
        }
    }
}

#[cfg(not(unix))]
fn warm(_args: &[String], _started_ms: u128) -> Option<u8> {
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

/// Replace this process with `node <dir>/cleo.js <args>` (CLEO_WARM cleared).
fn direct() -> ExitCode {
    let dir = std::env::var_os("CLEO_WARM_DIRECT")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(PathBuf::from))
        });
    let Some(dir) = dir else {
        eprintln!("[cleo] cannot locate the cleo package for the direct path");
        return ExitCode::from(1);
    };
    let mut cmd = std::process::Command::new("node");
    cmd.arg(dir.join("cleo.js"))
        .args(std::env::args_os().skip(1))
        .env_remove("CLEO_WARM");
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
    if let Some(h) = std::env::var_os("CLEO_HOME").filter(|h| !h.is_empty()) {
        return Some(PathBuf::from(h));
    }
    let home = PathBuf::from(std::env::var_os("HOME")?);
    if cfg!(target_os = "macos") {
        return Some(home.join("Library/Application Support/cleo"));
    }
    let data = std::env::var_os("XDG_DATA_HOME")
        .filter(|d| !d.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".local/share"));
    Some(data.join("cleo"))
}

/// Version of the package this binary ships in (`<dir>/../package.json`), or CLEO_WARM_VERSION.
fn package_version() -> Option<String> {
    if let Ok(v) = std::env::var("CLEO_WARM_VERSION") {
        return Some(v);
    }
    let dir = std::env::var_os("CLEO_WARM_DIRECT")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok()?.parent().map(PathBuf::from))?;
    let text = std::fs::read_to_string(dir.join("../package.json")).ok()?;
    let at = text.find("\"version\"")?;
    let rest = &text[at + 9..];
    let start = rest.find('"')? + 1;
    let end = start + rest[start..].find('"')?;
    Some(rest[start..end].to_string())
}

/// JSON string literal for s.
fn json_str(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg(unix)]
fn is_tty(fd: i32) -> bool {
    unsafe extern "C" {
        fn isatty(fd: i32) -> i32;
    }
    // SAFETY: isatty only inspects the descriptor.
    unsafe { isatty(fd) == 1 }
}

#[cfg(test)]
mod tests {
    use super::json_str;

    #[test]
    fn escapes_json_strings() {
        assert_eq!(json_str("a\"b\\c\n\u{1}"), "\"a\\\"b\\\\c\\n\\u0001\"");
    }
}
