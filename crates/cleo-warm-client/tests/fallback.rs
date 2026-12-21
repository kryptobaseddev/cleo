// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! The native warm client runs the direct path (`node <dir>/cleo.js <args>`
//! with retries disabled on refusal or timeout) whenever the daemon cannot answer before any
//! output: no daemon, a refusal, or no first frame in time; and relays the
//! daemon's bytes and exit code when it does answer (T15090).
//!
//! A fake `node` on PATH stands in for the direct path: it prints its
//! arguments and `CLEO_WARM`, and exits 7.
#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread::JoinHandle;

static NEXT: AtomicUsize = AtomicUsize::new(0);

/// A fresh CLEO home with a fake direct path beside it.
struct Fixture {
    root: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let n = NEXT.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("cwc-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("home/run")).unwrap();
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::create_dir_all(root.join("pkg-bin")).unwrap();
        std::fs::write(root.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();
        let node = root.join("bin/node");
        std::fs::write(
            &node,
            "#!/bin/sh\necho \"direct $*\"\necho \"CLEO_WARM=${CLEO_WARM-unset}\"\nexit 7\n",
        )
        .unwrap();
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(root.join("home/run/warm.token"), "token").unwrap();
        Fixture { root }
    }

    fn socket(&self) -> PathBuf {
        self.root.join("home/run/warm.sock")
    }

    /// Run `cleo-warm <args>` against this home (testing the warm-daemon path).
    fn run(&self, args: &[&str]) -> Output {
        let path = format!(
            "{}:{}",
            self.root.join("bin").display(),
            std::env::var("PATH").unwrap_or_default()
        );
        Command::new(env!("CARGO_BIN_EXE_cleo-warm"))
            .args(args)
            .env("CLEO_HOME", self.root.join("home"))
            .env("CLEO_WARM_DIRECT", self.root.join("pkg-bin"))
            .env("CLEO_WARM_FIRST_FRAME_MS", "200")
            .env("CLEO_WARM", "1")
            .env("CLEO_NATIVE", "0")
            .env("PATH", path)
            .output()
            .unwrap()
    }

    /// A daemon that reads one request line, then answers with `frames` (or holds the connection).
    fn daemon(&self, frames: Option<Vec<u8>>) -> JoinHandle<String> {
        let listener = UnixListener::bind(self.socket()).unwrap();
        std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            match frames {
                Some(bytes) => {
                    (&stream).write_all(&bytes).unwrap();
                }
                None => {
                    // Silent: hold the connection until the client hangs up.
                    let mut rest = String::new();
                    let _ = reader.read_line(&mut rest);
                }
            }
            line
        })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn frame(kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = vec![kind];
    out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    out.extend_from_slice(payload);
    out
}

fn assert_direct(out: &Output, cleo_js: &Path) {
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert_eq!(out.status.code(), Some(7), "stdout: {stdout}");
    assert_eq!(
        stdout,
        format!("direct {} show T1\nCLEO_WARM=0\n", cleo_js.display())
    );
}

#[test]
fn stale_token_and_dead_listener_allow_guarded_autostart() {
    let f = Fixture::new();
    for stale_socket in [false, true] {
        if stale_socket {
            drop(UnixListener::bind(f.socket()).unwrap());
        }
        let out = f.run(&["show", "T1"]);
        assert_eq!(out.status.code(), Some(7));
        assert_eq!(
            String::from_utf8(out.stdout).unwrap(),
            format!(
                "direct {} show T1\nCLEO_WARM=1\n",
                f.root.join("pkg-bin/cleo.js").display()
            )
        );
    }
}

#[test]
fn falls_back_when_the_daemon_refuses() {
    let f = Fixture::new();
    let daemon = f.daemon(Some(frame(4, b"E_WARM_VERSION")));
    assert_direct(&f.run(&["show", "T1"]), &f.root.join("pkg-bin/cleo.js"));
    let request = daemon.join().unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&request).unwrap();
    assert_eq!(parsed["version"], "1.0.0");
    assert_eq!(parsed["token"], "token");
    assert_eq!(parsed["v"], 2);
    assert!(request.contains("\"ppidStart\":\""), "{request}");
}

#[test]
fn falls_back_when_the_daemon_never_answers() {
    let f = Fixture::new();
    let _daemon = f.daemon(None);
    assert_direct(&f.run(&["show", "T1"]), &f.root.join("pkg-bin/cleo.js"));
}

#[test]
fn never_sends_a_verb_the_daemon_does_not_serve() {
    let f = Fixture::new();
    let out = f.run(&["add", "x"]);
    assert_eq!(out.status.code(), Some(7));
    assert!(!f.socket().exists());
}

#[test]
fn relays_the_daemons_bytes_and_exit_code() {
    let f = Fixture::new();
    let mut frames = frame(1, b"{\"success\":false}\n");
    frames.extend(frame(2, b"note\n"));
    frames.extend(frame(3, b"4"));
    let daemon = f.daemon(Some(frames));
    let out = f.run(&["show", "T1"]);
    daemon.join().unwrap();
    assert_eq!(out.status.code(), Some(4));
    assert_eq!(
        String::from_utf8_lossy(&out.stdout),
        "{\"success\":false}\n"
    );
    assert_eq!(String::from_utf8_lossy(&out.stderr), "note\n");
}

#[test]
fn never_replays_partial_output() {
    let f = Fixture::new();
    let daemon = f.daemon(Some(frame(1, b"partial")));
    let out = f.run(&["list"]);
    daemon.join().unwrap();
    assert_eq!(out.status.code(), Some(1));
    assert_eq!(out.stdout, b"partial");
}

#[test]
fn launcher_probes_are_offline_and_ci_reads_require_opt_in() {
    let f = Fixture::new();
    std::fs::copy(
        env!("CARGO_BIN_EXE_cleo-warm"),
        f.root.join("bin/cleo-warm"),
    )
    .unwrap();
    std::fs::write(
        f.root.join("bin/help.txt"),
        "CLEO (cleo v1.0.0)\nUSAGE cleo\n",
    )
    .unwrap();
    let run = |verb: &str, enabled: &str| {
        Command::new("/bin/sh")
            .env("CLEO_HOME", f.root.join("home"))
            .env("CLEO_PKG_DIR", &f.root)
            .env("PATH", f.root.join("bin"))
            .env("CI", "true")
            .env("CLEO_SESSION_ID", "session")
            .env("CLEO_EXECUTION_SESSION_ID", "execution")
            .env("CLEO_ORIGIN_SESSION_ID", "origin")
            .env("CLEO_WORKTREE_ROOT", f.root.join("worktree"))
            .env("HOME", &f.root)
            .env("CLEO_WARM", enabled)
            .env_remove("CLEO_WARM_AUTOSTART")
            .args(["../../packages/cleo/bin/launcher.sh", verb])
            .output()
            .unwrap()
    };
    let version = run("--version", "");
    assert!(version.status.success());
    let envelope: serde_json::Value = serde_json::from_slice(&version.stdout).unwrap();
    let meta = &envelope["meta"];
    assert_eq!(
        String::from_utf8(version.stdout).unwrap(),
        format!(
            r#"{{"success":true,"data":{{"version":"1.0.0"}},"meta":{{"operation":"cli.output","requestId":{},"duration_ms":0,"timestamp":{},"sessionId":"session","originSessionId":"origin","executionSessionId":"execution","projectRoot":"~/worktree"}}}}
"#,
            meta["requestId"], meta["timestamp"]
        )
    );
    assert!(run("--help", "").stdout.ends_with(b"USAGE cleo\n"));

    // Start the live daemon BEFORE testing CI / CLEO_WARM=0 gating so broken
    // gating hits the daemon (returning "ok" / exit 0) and fails the test.
    let mut frames = frame(1, b"ok");
    frames.extend(frame(3, b"0"));
    let daemon = f.daemon(Some(frames));

    let ci_list = run("list", "");
    assert_eq!(ci_list.status.code(), Some(7));
    assert_ne!(ci_list.stdout, b"ok");

    let disabled_list = run("list", "0");
    assert_eq!(disabled_list.status.code(), Some(7));
    assert_ne!(disabled_list.stdout, b"ok");

    // Missing help.txt makes offline --help miss; it must NOT contact the live
    // daemon under CI or CLEO_WARM=0.
    std::fs::remove_file(f.root.join("bin/help.txt")).unwrap();
    let ci_help_miss = run("--help", "");
    assert_eq!(ci_help_miss.status.code(), Some(7));
    assert_ne!(ci_help_miss.stdout, b"ok");

    let disabled_help_miss = run("--help", "0");
    assert_eq!(disabled_help_miss.status.code(), Some(7));
    assert_ne!(disabled_help_miss.stdout, b"ok");

    // Explicit opt-in MUST reach the live daemon and be the single request it served.
    let out = run("list", "1");
    assert_eq!(out.stdout, b"ok");
    assert!(out.status.success());
    let served_request = daemon.join().unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&served_request).unwrap();
    assert_eq!(parsed["argv"], serde_json::json!(["list"]));
}

#[test]
fn offline_miss_never_contacts_daemon_when_ci_or_disabled() {
    let f = Fixture::new();
    let mut frames = frame(1, b"from-daemon\n");
    frames.extend(frame(3, b"0"));
    let daemon = f.daemon(Some(frames));
    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    // Direct invocation with CI=true (no CLEO_WARM=1) and no help.txt: must fall back, never hit daemon.
    let ci_out = Command::new(env!("CARGO_BIN_EXE_cleo-warm"))
        .arg("--help")
        .env("CLEO_HOME", f.root.join("home"))
        .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
        .env("CI", "true")
        .env_remove("CLEO_WARM")
        .env_remove("CLEO_WARM_AUTOSTART")
        .env("PATH", &path)
        .output()
        .unwrap();
    assert_eq!(ci_out.status.code(), Some(7));
    assert_ne!(ci_out.stdout, b"from-daemon\n");

    // Direct invocation with CLEO_WARM=0 and no help.txt: must fall back, never hit daemon.
    let off_out = Command::new(env!("CARGO_BIN_EXE_cleo-warm"))
        .arg("--help")
        .env("CLEO_HOME", f.root.join("home"))
        .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
        .env("CLEO_WARM", "0")
        .env("PATH", &path)
        .output()
        .unwrap();
    assert_eq!(off_out.status.code(), Some(7));
    assert_ne!(off_out.stdout, b"from-daemon\n");

    // Confirm the daemon is still untouched and answers an opted-in request.
    let opted_in = f.run(&["list"]);
    assert!(opted_in.status.success());
    assert_eq!(opted_in.stdout, b"from-daemon\n");
    let req = daemon.join().unwrap();
    let parsed: serde_json::Value = serde_json::from_str(&req).unwrap();
    assert_eq!(parsed["argv"], serde_json::json!(["list"]));
}

#[test]
fn supervised_fallback_reports_sigabrt_as_cli_aborted_envelope() {
    let f = Fixture::new();
    let node = f.root.join("bin/node");
    std::fs::write(&node, "#!/bin/sh\nkill -ABRT $$\n").unwrap();
    std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let out = Command::new(env!("CARGO_BIN_EXE_cleo-warm"))
        .args(["show", "T1"])
        .env("CLEO_HOME", f.root.join("home"))
        .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
        .env("CLEO_LAUNCH_HEAP_MB", "512")
        .env("CLEO_WARM", "0")
        .env("CLEO_NATIVE", "0")
        .env("PATH", path)
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(1));
    let envelope: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(envelope["success"], false);
    assert_eq!(envelope["error"]["codeName"], "E_CLI_ABORTED");
    assert!(
        envelope["error"]["message"]
            .as_str()
            .unwrap()
            .contains("512 MB")
    );
    assert!(
        String::from_utf8_lossy(&out.stderr)
            .trim()
            .starts_with("cleo: E_CLI_ABORTED:")
    );
}

#[test]
fn help_matches_colour_policy() {
    let f = Fixture::new();
    for (name, prefix) in [("help.txt", ""), ("help-color.txt", "\x1b[90m")] {
        std::fs::write(
            f.root.join("pkg-bin").join(name),
            format!("{prefix}CLEO (cleo v0)\n"),
        )
        .unwrap();
    }
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_cleo-warm"));
    cmd.arg("--help")
        .env_clear()
        .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"));
    assert_eq!(cmd.output().unwrap().stdout, b"CLEO (cleo v1.0.0)\n");
    assert_eq!(
        cmd.env("FORCE_COLOR", "1").output().unwrap().stdout,
        b"\x1b[90mCLEO (cleo v1.0.0)\n"
    );
    assert_eq!(
        cmd.env("NO_COLOR", "yes").output().unwrap().stdout,
        b"CLEO (cleo v1.0.0)\n"
    );
}

#[test]
fn native_show_falls_back_on_unsupported_flags_disabled_corrupt_or_missing_db() {
    let f = Fixture::new();
    let project = f.root.join("proj");
    std::fs::create_dir_all(project.join(".cleo")).unwrap();
    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let run_native = |args: &[&str], extra_env: &[(&str, &str)]| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_cleo-warm"));
        cmd.args(args)
            .current_dir(&project)
            .env("CLEO_HOME", f.root.join("home"))
            .env("CLEO_ROOT", &project)
            .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
            .env("CLEO_WARM", "0")
            .env("PATH", &path);
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        cmd.output().unwrap()
    };

    // 1. Missing cleo.db -> falls back to direct node (exit 7).
    let missing = run_native(&["show", "T1"], &[]);
    assert_eq!(missing.status.code(), Some(7));

    // 2. Corrupt cleo.db -> falls back cleanly to direct node (exit 7).
    std::fs::write(project.join(".cleo/cleo.db"), b"not-a-sqlite-file").unwrap();
    let corrupt = run_native(&["show", "T1"], &[]);
    assert_eq!(corrupt.status.code(), Some(7));

    // 3. Unsupported flags & verbs -> fall back cleanly to direct node (exit 7).
    for args in [
        &["show", "T1", "--human"][..],
        &["show", "T1", "--history"][..],
        &["show", "T1", "T2"][..],
        &["list"][..],
    ] {
        let out = run_native(args, &[]);
        assert_eq!(out.status.code(), Some(7), "expected fallback for {args:?}");
    }

    // 4. CLEO_NATIVE=0 -> falls back cleanly to direct node (exit 7).
    let disabled = run_native(&["show", "T1"], &[("CLEO_NATIVE", "0")]);
    assert_eq!(disabled.status.code(), Some(7));
}
