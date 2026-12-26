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

fn warm_socket_key(socket_path: &Path) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(socket_path.to_string_lossy().as_bytes());
    let mut hash12 = String::with_capacity(12);
    for byte in &digest[..6] {
        use std::fmt::Write as _;
        let _ = write!(&mut hash12, "{byte:02x}");
    }
    hash12
}

/// Derive the hash-shortened warm socket path matching `@cleocode/paths` and `cleo-warm` (T15741).
fn derive_warm_socket(cleo_home: &Path) -> PathBuf {
    derive_warm_socket_with_xdg(cleo_home, std::env::var("XDG_RUNTIME_DIR").ok().as_deref())
}

fn derive_warm_socket_with_xdg(cleo_home: &Path, xdg_runtime_dir: Option<&str>) -> PathBuf {
    use sha2::{Digest, Sha256};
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
        if candidate.len() < 64 {
            return PathBuf::from(candidate);
        }
    }
    unsafe extern "C" {
        fn getuid() -> u32;
    }
    let uid = unsafe { getuid() };
    PathBuf::from(format!("/tmp/cleo-w-{uid}-{hash12}/warm.sock"))
}

/// A fresh CLEO home with a fake direct path beside it.
struct Fixture {
    root: PathBuf,
    home: PathBuf,
}

impl Fixture {
    fn new() -> Self {
        Self::with_home_suffix("home")
    }

    fn with_home_suffix(suffix: &str) -> Self {
        let n = NEXT.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("cwc-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let home = root.join(suffix);
        std::fs::create_dir_all(home.join("run")).unwrap();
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
        let sock = derive_warm_socket(&home);
        let token_name = format!("warm-{}.token", warm_socket_key(&sock));
        std::fs::write(home.join("run").join(token_name), "token").unwrap();
        if let Some(parent) = sock.parent() {
            let _ = std::fs::remove_dir_all(parent);
            std::fs::create_dir_all(parent).unwrap();
            std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        Fixture { root, home }
    }

    fn socket(&self) -> PathBuf {
        derive_warm_socket(&self.home)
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
            .env("CLEO_HOME", &self.home)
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
        if let Some(parent) = self.socket().parent() {
            let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
            let _ = std::fs::remove_dir_all(parent);
            let _ = std::fs::remove_file(parent);
        }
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
fn launcher_routes_only_passive_lead_reads_to_the_daemon() {
    let f = Fixture::new();
    std::fs::copy(
        env!("CARGO_BIN_EXE_cleo-warm"),
        f.root.join("bin/cleo-warm"),
    )
    .unwrap();
    let mut frames = frame(1, b"lead");
    frames.extend(frame(3, b"0"));
    let daemon = f.daemon(Some(frames));
    let cursor = format!("lead.{}", "a".repeat(43));
    for args in [
        &["session", "end"][..],
        &["session", "board"],
        &["session", "board", "--lead", "--prs"],
        &["session", "board", "--lead", "--cursor", "lead.short"],
        &["session", "board", "--lead", "--cursor", &cursor, "--help"],
    ] {
        assert_eq!(f.run(args).status.code(), Some(7), "{args:?}");
    }
    let args = [
        "session", "board", "--lead", "--no-mbx", "--cursor", &cursor,
    ];
    let out = Command::new("/bin/sh")
        .env("CLEO_HOME", f.root.join("home"))
        .env("CLEO_PKG_DIR", &f.root)
        .env("PATH", f.root.join("bin"))
        .env("CLEO_WARM", "1")
        .arg("../../packages/cleo/bin/launcher.sh")
        .args(args)
        .output()
        .unwrap();
    assert_eq!(out.stdout, b"lead");
    let request: serde_json::Value = serde_json::from_str(&daemon.join().unwrap()).unwrap();
    assert_eq!(request["argv"], serde_json::json!(args));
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
        .env_remove("NODE_OPTIONS")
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

fn seed_valid_native_project(project: &Path) {
    std::fs::create_dir_all(project.join(".cleo")).unwrap();
    std::fs::create_dir_all(project.join(".git")).unwrap();
    std::fs::write(
        project.join(".cleo/project-info.json"),
        r#"{"projectId":"proj_test_1"}"#,
    )
    .unwrap();
    let db_path = project.join(".cleo/cleo.db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "CREATE TABLE main.__drizzle_migrations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hash TEXT NOT NULL,
            created_at NUMERIC,
            name TEXT,
            applied_at TEXT
        );
        CREATE TABLE main.tasks_tasks (
            id TEXT PRIMARY KEY,
            title TEXT NOT NULL,
            description TEXT,
            status TEXT NOT NULL DEFAULT 'pending',
            priority TEXT NOT NULL DEFAULT 'medium',
            type TEXT,
            role TEXT NOT NULL DEFAULT 'work',
            scope TEXT NOT NULL DEFAULT 'feature',
            severity TEXT,
            parent_id TEXT,
            phase TEXT,
            size TEXT,
            position INTEGER,
            position_version INTEGER DEFAULT 0,
            labels_json TEXT DEFAULT '[]',
            notes_json TEXT DEFAULT '[]',
            acceptance_json TEXT DEFAULT '[]',
            files_json TEXT DEFAULT '[]',
            origin TEXT,
            blocked_by TEXT,
            epic_lifecycle TEXT,
            no_auto_complete INTEGER,
            created_at TEXT NOT NULL,
            updated_at TEXT,
            completed_at TEXT,
            cancelled_at TEXT,
            cancellation_reason TEXT,
            cancellation_kind TEXT,
            replaced_by TEXT,
            waiting_on TEXT,
            waiting_for TEXT,
            waiting_until TEXT,
            archived_at TEXT,
            archive_reason TEXT,
            cycle_time_days INTEGER,
            verification_json TEXT,
            created_by TEXT,
            modified_by TEXT,
            session_id TEXT,
            pipeline_stage TEXT,
            assignee TEXT,
            claimed_by_session TEXT,
            claimed_by_agent TEXT,
            claimed_at TEXT,
            lease_expires_at TEXT,
            claim_epoch INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE main.tasks_task_dependencies (task_id TEXT NOT NULL, depends_on TEXT NOT NULL, PRIMARY KEY (task_id, depends_on));
        CREATE TABLE main.tasks_task_relations (task_id TEXT NOT NULL, related_to TEXT NOT NULL, relation_type TEXT NOT NULL, reason TEXT);
        CREATE TABLE main.tasks_task_acceptance_criteria (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, ordinal INTEGER NOT NULL, text TEXT NOT NULL);
        CREATE TABLE main.docs_attachments (id TEXT PRIMARY KEY, attachment_json TEXT NOT NULL, slug TEXT, type TEXT);
        CREATE TABLE main.docs_attachment_refs (attachment_id TEXT NOT NULL, owner_type TEXT NOT NULL, owner_id TEXT NOT NULL);
        CREATE TABLE main.tasks_lifecycle_pipelines (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, current_stage_id TEXT);
        CREATE TABLE main.tasks_lifecycle_stages (id TEXT PRIMARY KEY, pipeline_id TEXT NOT NULL, stage_name TEXT NOT NULL, status TEXT NOT NULL);
        CREATE TABLE main.tasks_sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, grade_mode INTEGER, agent_handle TEXT, agent_identifier TEXT);
        CREATE TABLE main.session_terminal_bindings (binding_key TEXT PRIMARY KEY, key_source TEXT NOT NULL, key_kind TEXT NOT NULL, session_id TEXT NOT NULL, bound_by_provider INTEGER NOT NULL DEFAULT 0);
        INSERT INTO main.tasks_tasks (id, title, description, status, priority, type, role, scope, created_at, position_version)
        VALUES ('T1', 'Native fixture', 'Body', 'pending', 'medium', 'task', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0);",
    )
    .unwrap();
    for (name, hash) in cleo_store::schema_versions::PROJECT_REQUIRED_MIGRATIONS {
        conn.execute(
            "INSERT INTO main.__drizzle_migrations (hash, created_at, name) VALUES (?1, 1, ?2)",
            rusqlite::params![hash, name],
        )
        .unwrap();
    }
}

#[test]
fn native_show_falls_back_on_env_overrides_worktrees_tombstone_invalid_root_and_session_bindings() {
    let f = Fixture::new();
    let project = f.root.join("clean-proj");
    seed_valid_native_project(&project);

    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );

    let run_clean = |cwd: &Path, args: &[&str], extra_env: &[(&str, &str)]| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_cleo-warm"));
        cmd.args(args)
            .current_dir(cwd)
            .env_clear()
            .env("HOME", f.root.join("home"))
            .env("CLEO_HOME", f.root.join("home"))
            .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
            .env("CLEO_WARM", "0")
            .env("CLEO_NATIVE", "1")
            .env("PATH", &path);
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        cmd.output().unwrap()
    };

    // Baseline control: the clean project MUST answer natively (exit 0, not fallback 7).
    let baseline = run_clean(
        &project,
        &["show", "T1", "--field", "/data/task/title"],
        &[],
    );
    assert_eq!(baseline.status.code(), Some(0));
    assert_eq!(
        String::from_utf8_lossy(&baseline.stdout),
        "Native fixture\n"
    );

    // 1. Disallowed project env overrides MUST fall back to Node (exit 7).
    let proj_str = project.to_string_lossy().into_owned();
    let cleo_dir_str = project.join(".cleo").to_string_lossy().into_owned();
    for (var, val) in [
        ("CLEO_DIR", cleo_dir_str.as_str()),
        ("CLEO_ROOT", proj_str.as_str()),
        ("CLEO_PROJECT_ROOT", proj_str.as_str()),
    ] {
        let out = run_clean(&project, &["show", "T1"], &[(var, val)]);
        assert_eq!(
            out.status.code(),
            Some(7),
            "expected Node fallback when {var} is set"
        );
    }

    // 2. Unprovable session-binding env inputs MUST fall back to Node (exit 7).
    for (var, val) in [
        ("CLEO_AGENT_ID", "agent-1"),
        ("CLEO_SESSION_ID", "ses_does_not_exist"),
    ] {
        let out = run_clean(&project, &["show", "T1"], &[(var, val)]);
        assert_eq!(
            out.status.code(),
            Some(7),
            "expected Node fallback when {var} is set"
        );
    }

    // 3. Linked git worktree (.git file -> <main>/.git/worktrees/wt1) NOW answers natively (T15414).
    let linked_wt = f.root.join("linked-wt");
    std::fs::create_dir_all(linked_wt.join("sub")).unwrap();
    std::fs::create_dir_all(project.join(".git/worktrees/wt1")).unwrap();
    std::fs::write(
        linked_wt.join(".git"),
        format!("gitdir: {}\n", project.join(".git/worktrees/wt1").display()),
    )
    .unwrap();
    let linked_out = run_clean(
        &linked_wt.join("sub"),
        &["show", "T1", "--field", "/data/task/title"],
        &[],
    );
    assert_eq!(
        linked_out.status.code(),
        Some(0),
        "linked git worktree must answer natively (stderr={})",
        String::from_utf8_lossy(&linked_out.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&linked_out.stdout),
        "Native fixture\n"
    );

    // 3b. CLEO_WORKTREE_ROOT pointing at the linked worktree answers natively.
    let wt_str = linked_wt.to_string_lossy().into_owned();
    let wt_env_out = run_clean(
        &project,
        &["show", "T1", "--field", "/data/task/title"],
        &[("CLEO_WORKTREE_ROOT", wt_str.as_str())],
    );
    assert_eq!(wt_env_out.status.code(), Some(0));
    assert_eq!(
        String::from_utf8_lossy(&wt_env_out.stdout),
        "Native fixture\n"
    );

    // 3c. Unbound terminal-key env vars (Claude Code, tmux) answer natively with no sessionId.
    for (var, val) in [
        ("CLAUDE_CODE_SESSION_ID", "claude-sess-1"),
        ("TMUX_PANE", "%1"),
    ] {
        let out = run_clean(&project, &["show", "T1"], &[(var, val)]);
        assert_eq!(
            out.status.code(),
            Some(0),
            "expected native answer for unbound {var}"
        );
        let parsed: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        assert!(parsed["meta"].get("sessionId").is_none());
    }

    // 4. Bare-repo worktree (.git file -> <bare>.git/worktrees/wt1) MUST fall back.
    let bare_repo = f.root.join("app.git");
    std::fs::create_dir_all(bare_repo.join("worktrees/wt1")).unwrap();
    std::fs::create_dir_all(bare_repo.join("objects")).unwrap();
    std::fs::write(bare_repo.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    std::fs::write(bare_repo.join("config"), "[core]\n\tbare = true\n").unwrap();
    let bare_wt = f.root.join("bare-wt");
    std::fs::create_dir_all(&bare_wt).unwrap();
    std::fs::write(
        bare_wt.join(".git"),
        format!("gitdir: {}\n", bare_repo.join("worktrees/wt1").display()),
    )
    .unwrap();
    let bare_out = run_clean(&bare_wt, &["show", "T1"], &[]);
    assert_eq!(
        bare_out.status.code(),
        Some(7),
        "bare-repo worktree must fall back to Node"
    );

    // 5. Stray .cleo/ failing validateProjectRoot (no project-info.json, no .git/) MUST fall back.
    let stray = f.root.join("stray-proj");
    seed_valid_native_project(&stray);
    std::fs::remove_dir_all(stray.join(".git")).unwrap();
    std::fs::remove_file(stray.join(".cleo/project-info.json")).unwrap();
    let stray_out = run_clean(&stray, &["show", "T1"], &[]);
    assert_eq!(
        stray_out.status.code(),
        Some(7),
        "stray .cleo without project-info.json or .git must fall back to Node"
    );

    // 6. Relocation tombstone (.cleo-moved.json) MUST fall back.
    let tomb = f.root.join("tombstone-proj");
    seed_valid_native_project(&tomb);
    std::fs::write(
        tomb.join(".cleo-moved.json"),
        r#"{"projectId":"proj_test_1","movedTo":"/tmp/other","at":"2026-12-21T00:00:00.000Z"}"#,
    )
    .unwrap();
    let tomb_out = run_clean(&tomb, &["show", "T1"], &[]);
    assert_eq!(
        tomb_out.status.code(),
        Some(7),
        "project with .cleo-moved.json tombstone must fall back to Node"
    );

    // 7. Restore marker (<dbPath>.restoring) MUST fall back and create no -shm.
    let restoring = f.root.join("restoring-proj");
    seed_valid_native_project(&restoring);
    let db_path = restoring.join(".cleo/cleo.db");
    std::fs::write(cleo_store::restore_marker_path(&db_path), "{}").unwrap();
    let restoring_out = run_clean(&restoring, &["show", "T1"], &[]);
    assert_eq!(
        restoring_out.status.code(),
        Some(7),
        "project with cleo.db.restoring must fall back to Node"
    );
    assert!(!restoring.join(".cleo/cleo.db-shm").exists());
}

#[test]
fn long_cleo_home_engages_warm_path_under_64_bytes() {
    let f = Fixture::with_home_suffix(
        "Library/Application Support/cleo-very-long-nested-sandbox-directory-exceeding-103-bytes/home",
    );
    let legacy_len = f.home.join("run/warm.sock").as_os_str().len();
    assert!(
        legacy_len > 103,
        "test fixture legacy socket path must exceed macOS 103-byte limit (got {legacy_len})"
    );
    let sock = f.socket();
    assert!(
        sock.as_os_str().len() < 64,
        "hash-shortened warm socket must stay under 64 bytes (got {} for {})",
        sock.as_os_str().len(),
        sock.display()
    );
    let mut reply = frame(1, b"{\"warm\":true}\n");
    reply.extend_from_slice(&frame(3, b"0"));
    let daemon = f.daemon(Some(reply));
    let out = f.run(&["show", "T1"]);
    assert_eq!(out.status.code(), Some(0));
    assert_eq!(String::from_utf8_lossy(&out.stdout), "{\"warm\":true}\n");
    assert_eq!(String::from_utf8_lossy(&out.stderr), "");
    let _ = daemon.join().unwrap();
}

#[test]
fn unusable_socket_dir_reports_reason_once_on_stderr_and_falls_back() {
    let f = Fixture::new();
    let sock = f.socket();
    let parent = sock.parent().unwrap();
    std::fs::remove_dir_all(parent).unwrap();
    std::os::unix::fs::symlink(f.root.join("bin"), parent).unwrap();

    let out = f.run(&["show", "T1"]);
    assert_direct(&out, &f.root.join("pkg-bin/cleo.js"));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(
        stderr.matches("[cleo] warm socket unavailable").count(),
        1,
        "expected exactly one stderr warning, got: {stderr:?}"
    );
    assert!(stderr.contains("not a regular directory"), "{stderr}");
}

#[test]
fn loose_mode_socket_dir_refuses_without_connecting_or_sending_token() {
    let f = Fixture::new();
    let sock = f.socket();
    let parent = sock.parent().unwrap();
    std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o777)).unwrap();
    let listener = UnixListener::bind(&sock).unwrap();
    listener.set_nonblocking(true).unwrap();

    let out = f.run(&["show", "T1"]);
    assert_direct(&out, &f.root.join("pkg-bin/cleo.js"));
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert_eq!(
        stderr.matches("[cleo] warm socket unavailable").count(),
        1,
        "{stderr:?}"
    );
    assert!(stderr.contains("0700"), "{stderr}");
    // No connection may ever have been accepted (no token or env sent).
    assert!(
        matches!(listener.accept(), Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock),
        "client must never connect to a socket inside a 0777 directory"
    );
}

#[test]
fn missing_socket_dir_allows_autostart_and_missing_xdg_base_reports_unusable() {
    let f = Fixture::new();
    let sock = f.socket();
    let parent = sock.parent().unwrap();
    // 1. Missing socket dir under valid /tmp base: treated as not-running (allows guarded autostart, no error).
    std::fs::remove_dir_all(parent).unwrap();
    let out = f.run(&["show", "T1"]);
    assert_eq!(out.status.code(), Some(7));
    assert_eq!(
        String::from_utf8(out.stdout).unwrap(),
        format!(
            "direct {} show T1\nCLEO_WARM=1\n",
            f.root.join("pkg-bin/cleo.js").display()
        )
    );
    assert_eq!(String::from_utf8_lossy(&out.stderr), "");

    // 2. Missing XDG_RUNTIME_DIR base (/nope/1000): reported once on stderr, no autostart (CLEO_WARM=0).
    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let xdg_out = Command::new(env!("CARGO_BIN_EXE_cleo-warm"))
        .args(["show", "T1"])
        .env("CLEO_HOME", &f.home)
        .env("XDG_RUNTIME_DIR", "/nope/1000")
        .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
        .env("CLEO_WARM_FIRST_FRAME_MS", "200")
        .env("CLEO_WARM", "1")
        .env("CLEO_NATIVE", "0")
        .env("PATH", path)
        .output()
        .unwrap();
    assert_direct(&xdg_out, &f.root.join("pkg-bin/cleo.js"));
    let stderr = String::from_utf8_lossy(&xdg_out.stderr);
    assert_eq!(
        stderr.matches("[cleo] warm socket unavailable").count(),
        1,
        "{stderr:?}"
    );
    assert!(stderr.contains("/nope/1000"), "{stderr}");
}

#[test]
fn xdg_runtime_dir_uses_per_socket_token_file() {
    let f = Fixture::new();
    let xdg = std::env::temp_dir().join(format!(
        "cx-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = std::fs::remove_dir_all(&xdg);
    // Use a short /tmp path so `<xdg>/cleo-w-<hash12>/warm.sock` stays under 64 bytes on macOS too.
    let short_xdg = PathBuf::from(format!("/tmp/cx-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&short_xdg);
    std::fs::create_dir_all(&short_xdg).unwrap();
    std::fs::set_permissions(&short_xdg, std::fs::Permissions::from_mode(0o700)).unwrap();
    let xdg_sock = derive_warm_socket_with_xdg(&f.home, short_xdg.to_str());
    assert!(
        xdg_sock.starts_with(&short_xdg),
        "got {}",
        xdg_sock.display()
    );
    assert_ne!(xdg_sock, f.socket());
    let xdg_parent = xdg_sock.parent().unwrap();
    std::fs::create_dir_all(xdg_parent).unwrap();
    std::fs::set_permissions(xdg_parent, std::fs::Permissions::from_mode(0o700)).unwrap();
    let xdg_token_name = format!("warm-{}.token", warm_socket_key(&xdg_sock));
    std::fs::write(f.home.join("run").join(xdg_token_name), "xdg-token").unwrap();

    let listener = UnixListener::bind(&xdg_sock).unwrap();
    let handle = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let mut reply = frame(1, b"{\"xdg\":true}\n");
        reply.extend_from_slice(&frame(3, b"0"));
        stream.write_all(&reply).unwrap();
        line
    });

    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let out = Command::new(env!("CARGO_BIN_EXE_cleo-warm"))
        .args(["show", "T1"])
        .env("CLEO_HOME", &f.home)
        .env("XDG_RUNTIME_DIR", &short_xdg)
        .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
        .env("CLEO_WARM_FIRST_FRAME_MS", "500")
        .env("CLEO_WARM", "1")
        .env("CLEO_NATIVE", "0")
        .env("PATH", path)
        .output()
        .unwrap();
    assert_eq!(
        out.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&out.stdout), "{\"xdg\":true}\n");
    let req: serde_json::Value = serde_json::from_str(&handle.join().unwrap()).unwrap();
    assert_eq!(req["token"], "xdg-token");
    let _ = std::fs::remove_dir_all(&short_xdg);
    let _ = std::fs::remove_dir_all(&xdg);
}

#[test]
fn native_show_resolves_live_harness_binding_and_falls_back_on_dead_or_unset_home() {
    let f = Fixture::new();
    let project = f.root.join("harness-proj");
    seed_valid_native_project(&project);

    let wt_live = f.root.join("harness-wt-live");
    let wt_dead = f.root.join("harness-wt-dead");
    std::fs::create_dir_all(&wt_live).unwrap();
    std::fs::create_dir_all(&wt_dead).unwrap();
    std::fs::create_dir_all(project.join(".git/worktrees/hwt-live")).unwrap();
    std::fs::create_dir_all(project.join(".git/worktrees/hwt-dead")).unwrap();
    std::fs::write(
        wt_live.join(".git"),
        format!(
            "gitdir: {}\n",
            project.join(".git/worktrees/hwt-live").display()
        ),
    )
    .unwrap();
    std::fs::write(
        wt_dead.join(".git"),
        format!(
            "gitdir: {}\n",
            project.join(".git/worktrees/hwt-dead").display()
        ),
    )
    .unwrap();
    let wt_live_real = std::fs::canonicalize(&wt_live).unwrap();
    let wt_dead_real = std::fs::canonicalize(&wt_dead).unwrap();

    let self_pid = std::process::id();
    let self_lstart =
        cleo_store::session::read_ps_lstart(self_pid).expect("ps lstart must resolve for test pid");

    // Detect if the test runner itself runs inside a known harness (e.g. claude,
    // codex, agy) so we test the matching live OwnHarness path (direct child)
    // or matching NoHarness path (indirect ancestor through cargo/shell, or CI
    // runner with no harness ancestor) without tripping chooseProvider's
    // cross-harness mismatch guard.
    let provider_vars = [
        "CLAUDE_CODE_SESSION_ID",
        "CODEX_THREAD_ID",
        "GEMINI_SESSION_ID",
        "CURSOR_CONVERSATION_ID",
        "KIMI_CODE_SESSION_ID",
        "OPENCODE_SESSION_ID",
        "ANTIGRAVITY_CONVERSATION_ID",
    ];
    let (prov_var, live_harness_key) = provider_vars
        .into_iter()
        .find_map(
            |var| match cleo_store::session::detect_live_provider_harness(var) {
                cleo_store::session::ProviderHarnessProbe::OwnHarness {
                    program,
                    pid,
                    started_at: Some(ts),
                    ..
                } => Some((
                    var,
                    format!("harness:{program}:{pid}@{ts}|env:{var}=live-c1"),
                )),
                _ => None,
            },
        )
        .or_else(|| {
            provider_vars.into_iter().find_map(|var| {
                matches!(
                    cleo_store::session::detect_live_provider_harness(var),
                    cleo_store::session::ProviderHarnessProbe::NoHarness
                )
                .then(|| {
                    (
                        var,
                        format!("harness:claude:{self_pid}@{self_lstart}|env:{var}=live-c1"),
                    )
                })
            })
        })
        .unwrap_or_else(|| {
            (
                "CLAUDE_CODE_SESSION_ID",
                format!(
                    "harness:claude:{self_pid}@{self_lstart}|env:CLAUDE_CODE_SESSION_ID=live-c1"
                ),
            )
        });

    {
        let conn = rusqlite::Connection::open(project.join(".cleo/cleo.db")).unwrap();
        conn.execute_batch(&format!(
            "INSERT INTO main.tasks_sessions (id, status, grade_mode) VALUES
                ('ses_live_h', 'active', 0),
                ('ses_dead_h', 'active', 0),
                ('ses_recycled_h', 'active', 0),
                ('ses_wt_live_h', 'active', 0),
                ('ses_wt_dead_h', 'active', 0);
             INSERT INTO main.session_terminal_bindings
                (binding_key, key_source, key_kind, session_id, bound_by_provider) VALUES
                ('env:{prov_var}=live-c1', '{prov_var}', 'provider', 'ses_live_h', 1),
                ('{live_harness_key}', 'process', 'harness', 'ses_live_h', 1),
                ('env:{prov_var}=dead-c1', '{prov_var}', 'provider', 'ses_dead_h', 1),
                ('harness:claude:999999@Mon Dec 21 00:00:00 2026|env:{prov_var}=dead-c1', 'process', 'harness', 'ses_dead_h', 1),
                ('env:{prov_var}=recycled-c1', '{prov_var}', 'provider', 'ses_recycled_h', 1),
                ('harness:claude:{self_pid}@Mon Dec 21 00:00:00 2026|env:{prov_var}=recycled-c1', 'process', 'harness', 'ses_recycled_h', 1),
                ('worktree:{}', 'cwd', 'worktree', 'ses_wt_live_h', 1),
                ('harness:claude:{self_pid}@{self_lstart}|env:CLAUDE_CODE_SESSION_ID=wt-live', 'process', 'harness', 'ses_wt_live_h', 1),
                ('worktree:{}', 'cwd', 'worktree', 'ses_wt_dead_h', 1),
                ('harness:claude:999999@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=wt-dead', 'process', 'harness', 'ses_wt_dead_h', 1);",
            wt_live_real.display(),
            wt_dead_real.display(),
        ))
        .unwrap();
    }

    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let run_clean = |cwd: &Path, extra_env: &[(&str, &str)], unset_home: bool| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_cleo-warm"));
        cmd.args(["show", "T1"])
            .current_dir(cwd)
            .env_clear()
            .env("CLEO_HOME", f.root.join("home"))
            .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
            .env("CLEO_WARM", "0")
            .env("CLEO_NATIVE", "1")
            .env("PATH", &path);
        if !unset_home {
            cmd.env("HOME", f.root.join("home"));
        }
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        cmd.output().unwrap()
    };

    // 1. Live provider harness: process binding answers natively with sessionId=ses_live_h.
    let live_out = run_clean(&project, &[(prov_var, "live-c1")], false);
    assert_eq!(
        live_out.status.code(),
        Some(0),
        "live harness binding must answer natively (prov={prov_var} stderr={})",
        String::from_utf8_lossy(&live_out.stderr)
    );
    let live_json: serde_json::Value = serde_json::from_slice(&live_out.stdout).unwrap();
    assert_eq!(live_json["meta"]["sessionId"], "ses_live_h");

    // 2. Live worktree harness: process binding answers natively with sessionId=ses_wt_live_h.
    let wt_live_out = run_clean(&wt_live, &[], false);
    assert_eq!(
        wt_live_out.status.code(),
        Some(0),
        "live worktree harness binding must answer natively (stderr={})",
        String::from_utf8_lossy(&wt_live_out.stderr)
    );
    let wt_live_json: serde_json::Value = serde_json::from_slice(&wt_live_out.stdout).unwrap();
    assert_eq!(wt_live_json["meta"]["sessionId"], "ses_wt_live_h");

    // 3. Dead provider & worktree harness: process bindings (proven gone) fall back to Node (exit 7).
    let dead_out = run_clean(&project, &[(prov_var, "dead-c1")], false);
    assert_eq!(dead_out.status.code(), Some(7));
    let wt_dead_out = run_clean(&wt_dead, &[], false);
    assert_eq!(wt_dead_out.status.code(), Some(7));

    // 4. Recycled PID (live PID, wrong lstart) falls back to Node (exit 7).
    let recycled_out = run_clean(&project, &[(prov_var, "recycled-c1")], false);
    assert_eq!(recycled_out.status.code(), Some(7));

    // 5. Unset HOME and empty HOME="" fall back to Node (exit 7, T15427 AC3).
    let unset_home_out = run_clean(&project, &[], true);
    assert_eq!(unset_home_out.status.code(), Some(7));
    let empty_home_out = run_clean(&project, &[("HOME", "")], false);
    assert_eq!(empty_home_out.status.code(), Some(7));
}
