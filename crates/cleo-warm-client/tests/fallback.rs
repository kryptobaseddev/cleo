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
    let abort = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_cleo-warm"))
            .args(args)
            .env_remove("NODE_OPTIONS")
            .env("CLEO_HOME", f.root.join("home"))
            .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
            .env("CLEO_LAUNCH_HEAP_MB", "512")
            .env("CLEO_WARM", "0")
            .env("CLEO_NATIVE", "0")
            .env("PATH", &path)
            .output()
            .unwrap()
    };
    // T16627: stdout made for a shell variable stays empty, the envelope goes to stderr.
    for form in [
        &["show", "T1", "--field", "/data/task/title"][..],
        &["show", "T1", "--output=id"][..],
        &["show", "T1", "--output", "silent"][..],
    ] {
        let out = abort(form);
        assert_eq!(out.status.code(), Some(1));
        assert_eq!(out.stdout, b"", "{form:?}");
        let stderr = String::from_utf8_lossy(&out.stderr);
        let envelope: serde_json::Value =
            serde_json::from_str(stderr.lines().next().unwrap()).unwrap();
        assert_eq!(envelope["error"]["codeName"], "E_CLI_ABORTED");
    }
    let out = abort(&["show", "T1"]);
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
        CREATE TABLE main.tasks_sessions (id TEXT PRIMARY KEY, status TEXT NOT NULL, grade_mode INTEGER, agent_handle TEXT, agent_identifier TEXT, started_at TEXT, last_activity TEXT);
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

/// Run `cleo-warm` (or `launcher.sh`) for `hook stop` with a fake `node` that
/// echoes its arguments and stdin bytes, proving both zero-Node native exits
/// and intact stdin replay on fallback (T15742).
struct StopFixture {
    root: PathBuf,
    real_home: PathBuf,
    home_link: PathBuf,
}

impl StopFixture {
    fn new() -> Self {
        let n = NEXT.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!("cwc-stop-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let real_home = root.join("real-home");
        let home_link = root.join("home-link");
        std::fs::create_dir_all(real_home.join(".cleo/goals")).unwrap();
        std::fs::create_dir_all(real_home.join(".opencode/goals")).unwrap();
        std::os::unix::fs::symlink(&real_home, &home_link).unwrap();
        std::fs::create_dir_all(root.join("bin")).unwrap();
        std::fs::create_dir_all(root.join("pkg-bin")).unwrap();
        std::fs::write(root.join("package.json"), r#"{"version":"1.0.0"}"#).unwrap();
        std::fs::copy(env!("CARGO_BIN_EXE_cleo-warm"), root.join("bin/cleo-warm")).unwrap();
        let node = root.join("bin/node");
        std::fs::write(
            &node,
            "#!/bin/sh\nprintf 'NODE_ARGS=%s\\nNODE_STDIN=' \"$*\"\ncat\nprintf '\\n'\nexit 7\n",
        )
        .unwrap();
        std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
        Self {
            root,
            real_home,
            home_link,
        }
    }

    fn run_stop(
        &self,
        args: &[&str],
        cwd: &Path,
        stdin_data: &str,
        extra_env: &[(&str, &str)],
    ) -> Output {
        use std::process::Stdio;
        let path = format!(
            "{}:{}",
            self.root.join("bin").display(),
            std::env::var("PATH").unwrap_or_default()
        );
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_cleo-warm"));
        cmd.args(args)
            .current_dir(cwd)
            .env("HOME", &self.real_home)
            .env("CLEO_WARM_DIRECT", self.root.join("pkg-bin"))
            .env("PATH", path)
            .env_remove("CLAUDE_PROJECT_DIR")
            .env_remove("CLEO_NATIVE")
            .env_remove("CLEO_ASK_ENFORCE")
            .env_remove("CLEO_GOAL_TICK")
            .env_remove("CLEO_AGENT_ROLE")
            .env_remove("CLEO_LAUNCH_HEAP_MB")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        let mut child = cmd.spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin_data.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    }
}

impl Drop for StopFixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

#[test]
fn native_stop_finishes_without_node_when_no_goal_workspace_exists() {
    let f = StopFixture::new();
    let plain = f.real_home.join("plain");
    let git_repo = plain.join("git-repo");
    let cleo_repo = plain.join("cleo-repo");
    std::fs::create_dir_all(git_repo.join(".git")).unwrap();
    std::fs::create_dir_all(cleo_repo.join(".cleo")).unwrap();

    // Symlinked and trailing-slash HOME must stop before ~/.cleo/goals and ~/.opencode/goals.
    let trailing_real = format!("{}/", f.real_home.display());
    let trailing_link = format!("{}/", f.home_link.display());
    let link_str = f.home_link.to_string_lossy().into_owned();
    for home in [&link_str, &trailing_real, &trailing_link] {
        for dir in [&plain, &git_repo, &cleo_repo, &f.real_home, &f.home_link] {
            let payload = serde_json::json!({
                "session_id": "s1",
                "cwd": dir,
                "last_assistant_message": "All checks passed cleanly."
            })
            .to_string();
            let out = f.run_stop(
                &["hook", "stop", "--provider", "claude-code"],
                &plain,
                &payload,
                &[("HOME", home)],
            );
            assert_eq!(
                out.status.code(),
                Some(0),
                "home={home} dir={} stdout={} stderr={}",
                dir.display(),
                String::from_utf8_lossy(&out.stdout),
                String::from_utf8_lossy(&out.stderr)
            );
            assert!(out.stdout.is_empty(), "must not invoke fake node");
            assert!(out.stderr.is_empty());
        }
    }
}

#[test]
fn native_stop_only_reports_a_fresh_t15942_reminder_for_its_own_session_once() {
    use sha2::{Digest, Sha256};
    use std::time::{SystemTime, UNIX_EPOCH};

    let f = StopFixture::new();
    let project = f.real_home.join("project");
    let notices = f.real_home.join("run/lead-reminders");
    std::fs::create_dir_all(project.join(".cleo")).unwrap();
    std::fs::create_dir_all(&notices).unwrap();
    let root = project.canonicalize().unwrap();
    let identity = [root.to_str().unwrap(), "claude-code", "native-id", "agent"].join("\0");
    let binding = format!("{:x}", Sha256::digest(identity));
    let path = notices.join(&binding);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let reminder = serde_json::json!({
        "binding": binding, "sessionId": "ses_lead", "issuedAt": now,
        "savedAt": null, "taskId": "T1", "pr": 430
    });
    let stop = |session: &str| {
        let out = f.run_stop(
            &["hook", "stop", "--provider", "claude-code"],
            &project,
            r#"{"session_id":"native-id","last_assistant_message":"Done."}"#,
            &[
                ("CLEO_HOME", f.real_home.to_str().unwrap()),
                ("CLEO_AGENT_ROLE", "lead"),
                ("CLEO_AGENT_ID", "agent"),
                ("CLEO_SESSION_ID", session),
                ("CLAUDE_CODE_SESSION_ID", "native-id"),
            ],
        );
        assert_eq!(out.status.code(), Some(0));
        String::from_utf8(out.stdout).unwrap()
    };
    assert!(stop("ses_lead").is_empty());
    for missing in ["savedAt", "taskId", "pr"] {
        let mut incomplete = reminder.clone();
        incomplete.as_object_mut().unwrap().remove(missing);
        std::fs::write(&path, incomplete.to_string()).unwrap();
        assert!(stop("ses_lead").is_empty());
    }
    for (field, value) in [
        ("binding", serde_json::json!("foreign")),
        ("pr", serde_json::json!(0)),
        ("savedAt", serde_json::json!(-1)),
        ("taskId", serde_json::json!("T1 && exit 7")),
        ("issuedAt", serde_json::json!(0)),
    ] {
        let mut bad = reminder.clone();
        bad[field] = value;
        std::fs::write(&path, bad.to_string()).unwrap();
        assert!(stop("ses_lead").is_empty());
    }
    std::fs::write(&path, reminder.to_string()).unwrap();
    assert!(stop("ses_other").is_empty());
    let line: serde_json::Value = serde_json::from_str(&stop("ses_lead")).unwrap();
    assert!(line.get("decision").is_none());
    assert!(
        line["systemMessage"]
            .as_str()
            .unwrap()
            .contains("cleo update T1 --checkpoint-pr 430 --note")
    );
    assert!(stop("ses_lead").is_empty());
    let mut undeclared = reminder;
    undeclared["taskId"] = serde_json::Value::Null;
    std::fs::write(&path, undeclared.to_string()).unwrap();
    let notice = stop("ses_lead");
    assert!(notice.contains("project.resumeAnchors"));
    assert!(notice.contains("cleo update <continuation-id>"));
}

#[test]
fn native_stop_falls_through_to_node_with_intact_stdin_when_goal_workspace_present() {
    let f = StopFixture::new();
    let plain = f.real_home.join("plain-goals");
    let cleo_goals = f.real_home.join("cleo-goals");
    let cleo_override = f.real_home.join("cleo-override");
    std::fs::create_dir_all(plain.join(".opencode/goals")).unwrap();
    std::fs::create_dir_all(cleo_goals.join(".cleo/goals")).unwrap();
    std::fs::create_dir_all(cleo_override.join(".cleo")).unwrap();
    std::fs::write(
        cleo_override.join(".cleo/goal-store.json"),
        r#"{"goalsDir":"x"}"#,
    )
    .unwrap();

    for (dir, extra_env) in [
        (&plain, vec![]),
        (&cleo_goals, vec![("CLEO_LAUNCH_HEAP_MB", "512")]),
        (&cleo_override, vec![("CLEO_LAUNCH_HEAP_MB", "512")]),
    ] {
        let payload = serde_json::json!({
            "session_id": "goal-s1",
            "cwd": dir,
            "last_assistant_message": "Completed slice."
        })
        .to_string();
        let out = f.run_stop(
            &["hook", "stop", "--provider", "claude-code"],
            dir,
            &payload,
            &extra_env,
        );
        assert_eq!(out.status.code(), Some(7), "must fall through to fake node");
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            stdout.contains(&format!("NODE_STDIN={payload}\n")),
            "expected intact stdin payload, got: {stdout}"
        );
    }
}

#[test]
fn native_stop_preserves_ask_enforce_and_flag_fallbacks_with_intact_stdin() {
    let f = StopFixture::new();
    let plain = f.real_home.join("plain-ask");
    std::fs::create_dir_all(&plain).unwrap();

    // 1. Prose question falls through to Node with exact stdin.
    let q_payload = serde_json::json!({
        "session_id": "s2",
        "cwd": plain,
        "last_assistant_message": "Tests pass. Should I merge it?"
    })
    .to_string();
    let out = f.run_stop(&["hook", "stop"], &plain, &q_payload, &[]);
    assert_eq!(out.status.code(), Some(7));
    assert!(String::from_utf8_lossy(&out.stdout).contains(&format!("NODE_STDIN={q_payload}\n")));

    // 2. Transcript-only question falls through to Node with exact stdin.
    let transcript = plain.join("transcript.jsonl");
    std::fs::write(
        &transcript,
        concat!(
            r#"{"type":"user","message":{"content":"ship it"}}"#,
            "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Please confirm before push."}]}}"#,
            "\n"
        ),
    )
    .unwrap();
    let t_payload = serde_json::json!({
        "session_id": "s3",
        "cwd": plain,
        "transcript_path": transcript
    })
    .to_string();
    let out_t = f.run_stop(&["hook", "stop"], &plain, &t_payload, &[]);
    assert_eq!(out_t.status.code(), Some(7));
    assert!(String::from_utf8_lossy(&out_t.stdout).contains(&format!("NODE_STDIN={t_payload}\n")));

    // 3. CLEO_ASK_ENFORCE=off, stop_hook_active=true, and codex outside CLEO stay native (no Node).
    let off = f.run_stop(
        &["hook", "stop"],
        &plain,
        &q_payload,
        &[("CLEO_ASK_ENFORCE", "off")],
    );
    assert_eq!(off.status.code(), Some(0));
    assert!(off.stdout.is_empty());

    let active_payload = serde_json::json!({
        "session_id": "s4",
        "cwd": plain,
        "stop_hook_active": true,
        "last_assistant_message": "Should I merge it?"
    })
    .to_string();
    let active = f.run_stop(&["hook", "stop"], &plain, &active_payload, &[]);
    assert_eq!(active.status.code(), Some(0));
    assert!(active.stdout.is_empty());

    let codex_outside = f.run_stop(
        &["hook", "stop", "--provider", "codex"],
        &plain,
        &q_payload,
        &[],
    );
    assert_eq!(codex_outside.status.code(), Some(0));
    assert!(codex_outside.stdout.is_empty());

    // 4. CLEO_NATIVE=0 and --refresh-lead-checkpoint fall through to Node with intact stdin.
    let disabled = f.run_stop(
        &["hook", "stop"],
        &plain,
        &q_payload,
        &[("CLEO_NATIVE", "0")],
    );
    assert_eq!(disabled.status.code(), Some(7));
    assert!(
        String::from_utf8_lossy(&disabled.stdout).contains(&format!("NODE_STDIN={q_payload}\n"))
    );

    let refresh = f.run_stop(
        &[
            "hook",
            "stop",
            "--provider",
            "claude-code",
            "--refresh-lead-checkpoint",
        ],
        &plain,
        "{}",
        &[],
    );
    assert_eq!(refresh.status.code(), Some(7));
}

#[test]
fn launcher_routes_hook_stop_natively_and_falls_through_on_goal_workspace() {
    use std::process::Stdio;
    let f = StopFixture::new();
    let plain = f.real_home.join("launcher-plain");
    let with_goal = f.real_home.join("launcher-goal");
    std::fs::create_dir_all(&plain).unwrap();
    std::fs::create_dir_all(with_goal.join(".cleo/goals")).unwrap();

    let launcher_sh =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/cleo/bin/launcher.sh");
    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let run_launcher = |dir: &Path, payload: &str| {
        let mut child = Command::new("/bin/sh")
            .env("HOME", &f.real_home)
            .env("CLEO_PKG_DIR", &f.root)
            .env("PATH", &path)
            .env_remove("CLAUDE_PROJECT_DIR")
            .env_remove("CLEO_NATIVE")
            .env_remove("CLEO_ASK_ENFORCE")
            .env_remove("CLEO_AGENT_ROLE")
            .current_dir(dir)
            .arg(&launcher_sh)
            .args(["hook", "stop", "--provider", "claude-code"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(payload.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    };

    let no_goal_payload = serde_json::json!({
        "session_id": "l1",
        "cwd": plain,
        "last_assistant_message": "Done."
    })
    .to_string();
    let out_plain = run_launcher(&plain, &no_goal_payload);
    assert_eq!(out_plain.status.code(), Some(0));
    assert!(out_plain.stdout.is_empty());

    let goal_payload = serde_json::json!({
        "session_id": "l2",
        "cwd": with_goal,
        "last_assistant_message": "Done."
    })
    .to_string();
    let out_goal = run_launcher(&with_goal, &goal_payload);
    assert_eq!(out_goal.status.code(), Some(7));
    assert!(
        String::from_utf8_lossy(&out_goal.stdout).contains(&format!("NODE_STDIN={goal_payload}\n"))
    );
}

#[test]
fn native_stop_falls_back_on_unpaired_surrogates_and_unparseable_stdin_or_transcript() {
    let f = StopFixture::new();
    let plain = f.real_home.join("plain-surrogate");
    let goal_proj = f.real_home.join("goal-surrogate");
    std::fs::create_dir_all(&plain).unwrap();
    std::fs::create_dir_all(goal_proj.join(".cleo/goals")).unwrap();

    // Repro A1: unpaired UTF-16 high surrogate (\ud83d) in Stop stdin JSON.
    // serde_json rejects it while Node's JSON.parse accepts it; native MUST fall
    // through to Node with the exact raw bytes so ask-enforce can block.
    let repro_a1 = format!(
        r#"{{"cwd":"{}","last_assistant_message":"Done \ud83d now. Should I merge it?"}}"#,
        plain.display()
    );
    let out_a1 = f.run_stop(&["hook", "stop"], &plain, &repro_a1, &[]);
    assert_eq!(
        out_a1.status.code(),
        Some(7),
        "unpaired surrogate in stdin must fall through to Node"
    );
    assert!(
        String::from_utf8_lossy(&out_a1.stdout).contains(&format!("NODE_STDIN={repro_a1}\n")),
        "stdout={}",
        String::from_utf8_lossy(&out_a1.stdout)
    );

    // Repro A2: valid outer stdin JSON pointing to a transcript whose last
    // assistant line contains an unpaired surrogate (\ud83d).
    let transcript = plain.join("surrogate-transcript.jsonl");
    std::fs::write(
        &transcript,
        concat!(
            r#"{"type":"user","message":{"content":"ship it"}}"#,
            "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Done \ud83d now. Should I merge it?"}]}}"#,
            "\n"
        ),
    )
    .unwrap();
    let repro_a2 = serde_json::json!({
        "session_id": "s-surr-t",
        "cwd": plain,
        "transcript_path": transcript
    })
    .to_string();
    let out_a2 = f.run_stop(&["hook", "stop"], &plain, &repro_a2, &[]);
    assert_eq!(
        out_a2.status.code(),
        Some(7),
        "unpaired surrogate in transcript line must fall through to Node"
    );
    assert!(
        String::from_utf8_lossy(&out_a2.stdout).contains(&format!("NODE_STDIN={repro_a2}\n")),
        "stdout={}",
        String::from_utf8_lossy(&out_a2.stdout)
    );

    // Repro B: --provider kimi, plain process cwd, payload cwd = dir with
    // .cleo/goals, unpaired low surrogate (\udc00) in last_assistant_message,
    // no CLAUDE_PROJECT_DIR -> MUST fall through to Node so the goal tick runs.
    let repro_b = format!(
        r#"{{"cwd":"{}","last_assistant_message":"Finished \udc00 cleanly."}}"#,
        goal_proj.display()
    );
    let out_b = f.run_stop(
        &["hook", "stop", "--provider", "kimi"],
        &plain,
        &repro_b,
        &[],
    );
    assert_eq!(
        out_b.status.code(),
        Some(7),
        "unpaired surrogate with goal cwd must fall through to Node"
    );
    assert!(
        String::from_utf8_lossy(&out_b.stdout).contains(&format!("NODE_STDIN={repro_b}\n")),
        "stdout={}",
        String::from_utf8_lossy(&out_b.stdout)
    );

    // Non-object JSON stdin (e.g. array/primitive) also falls through to Node
    // rather than failing closed into "no payload".
    let non_obj = "[1,2,3]";
    let out_non_obj = f.run_stop(&["hook", "stop"], &plain, non_obj, &[]);
    assert_eq!(out_non_obj.status.code(), Some(7));
    assert!(
        String::from_utf8_lossy(&out_non_obj.stdout).contains(&format!("NODE_STDIN={non_obj}\n"))
    );

    // Truly empty stdin stays native (no payload in either Rust or Node).
    let out_empty = f.run_stop(&["hook", "stop"], &plain, "", &[]);
    assert_eq!(out_empty.status.code(), Some(0));
    assert!(out_empty.stdout.is_empty());
}

/// Which session a Stop belongs to is Node's decision (T15876): native names none
/// in the refresh it starts, writes nothing, and starts none for a caller whose
/// conversation holds no session.
#[test]
fn native_stop_never_acts_on_a_session_the_caller_does_not_own() {
    let f = StopFixture::new();
    let project = f.real_home.join("owned-project");
    std::fs::create_dir_all(&project).unwrap();
    seed_valid_native_project(&project);
    let db_path = project.join(".cleo/cleo.db");
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    conn.execute_batch(
        "INSERT INTO main.tasks_sessions (id, status, agent_handle, started_at, last_activity) VALUES ('ses_owned', 'active', 'lead', '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z');
         INSERT INTO main.session_terminal_bindings VALUES
           ('env:CLAUDE_CODE_SESSION_ID=owner', 'CLAUDE_CODE_SESSION_ID', 'provider', 'ses_owned', 1),
           ('env:CLAUDE_CODE_SESSION_ID=owner|agent:lead', 'CLAUDE_CODE_SESSION_ID', 'agent', 'ses_owned', 1);",
    )
    .unwrap();
    drop(conn);
    let before = std::fs::read(&db_path).unwrap();
    let started = f.root.join("started.log");
    std::fs::write(
        f.root.join("bin/node"),
        format!(
            "#!/bin/sh\nshift\nprintf '%s env=%s\\n' \"$*\" \"$CLEO_SESSION_ID\" >> '{}'\n",
            started.display()
        ),
    )
    .unwrap();
    let payload = serde_json::json!({ "cwd": project, "last_assistant_message": "Done." });
    let stop = |env: &[(&str, &str)]| {
        let _ = std::fs::remove_file(&started);
        let mut child = Command::new(env!("CARGO_BIN_EXE_cleo-warm"))
            .args(["hook", "stop", "--provider", "claude-code"])
            .current_dir(&project)
            .env_clear()
            .env("HOME", &f.real_home)
            .env("CLEO_HOME", f.real_home.join("cleo-home"))
            .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
            .env(
                "PATH",
                format!("{}:/usr/bin:/bin", f.root.join("bin").display()),
            )
            .envs(env.iter().copied())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(payload.to_string().as_bytes())
            .unwrap();
        let out = child.wait_with_output().unwrap();
        assert_eq!(out.status.code(), Some(0), "{env:?}");
        assert!(out.stdout.is_empty(), "{env:?}");
        assert_eq!(std::fs::read(&db_path).unwrap(), before, "{env:?}");
        // The refresh is detached: give one that was started time to report itself.
        // The shell creates the file before it writes the line, so wait for the whole line.
        for _ in 0..40 {
            if std::fs::read_to_string(&started).is_ok_and(|line| line.ends_with('\n')) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        // `None`: never started. `Some("")`: started, but wrote nothing in time.
        std::fs::read_to_string(&started).ok()
    };
    let refresh = "hook stop --provider claude-code --refresh-lead-checkpoint env=";

    // The owner, and callers whose claim to the session native cannot prove: Node decides.
    let owner = ("CLAUDE_CODE_SESSION_ID", "owner");
    assert_eq!(stop(&[owner]), Some(format!("{refresh}\n")));
    for env in [
        vec![("CLAUDE_CODE_SESSION_ID", "other")],
        vec![owner, ("CLEO_AGENT_ID", "worker")],
    ] {
        let pinned = [env.as_slice(), &[("CLEO_SESSION_ID", "ses_owned")]].concat();
        assert_eq!(
            stop(&pinned),
            Some(format!("{refresh}ses_owned\n")),
            "{pinned:?}"
        );
        // Without the id, neither holds a session: nothing is started.
        assert_eq!(stop(&env), None, "{env:?}");
    }
}

#[test]
fn native_session_status_avoids_node_when_bound_and_falls_back_when_ineligible() {
    let f = Fixture::new();
    let project = f.root.join("proj");
    std::fs::create_dir_all(project.join(".cleo")).unwrap();
    std::fs::create_dir_all(project.join(".git")).unwrap();
    std::fs::write(
        project.join(".cleo/project-info.json"),
        r#"{"projectId":"proj_status_1"}"#,
    )
    .unwrap();
    std::fs::copy(
        env!("CARGO_BIN_EXE_cleo-warm"),
        f.root.join("bin/cleo-warm"),
    )
    .unwrap();

    let sid = "ses_20261225060017_19ab4e";
    let huge_sid = "ses_20261225050000_abcdef";
    {
        let conn = rusqlite::Connection::open(project.join(".cleo/cleo.db")).unwrap();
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
                status TEXT NOT NULL DEFAULT 'pending',
                claimed_by_session TEXT,
                lease_expires_at TEXT
            );
            CREATE TABLE main.tasks_schema_meta (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE main.tasks_audit_log (
                action TEXT, task_id TEXT, session_id TEXT, operation TEXT, success INTEGER
            );
            CREATE TABLE main.tasks_sessions (
                id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                status TEXT NOT NULL DEFAULT 'active',
                scope_json TEXT NOT NULL DEFAULT '{}',
                current_task TEXT,
                task_started_at TEXT,
                agent TEXT,
                notes_json TEXT DEFAULT '[]',
                tasks_completed_json TEXT DEFAULT '[]',
                tasks_created_json TEXT DEFAULT '[]',
                handoff_json TEXT,
                started_at TEXT NOT NULL,
                ended_at TEXT,
                previous_session_id TEXT,
                next_session_id TEXT,
                parent_session_id TEXT,
                spawned_by_session_id TEXT,
                agent_identifier TEXT,
                handoff_consumed_at TEXT,
                handoff_consumed_by TEXT,
                debrief_json TEXT,
                stats_json TEXT,
                resume_count INTEGER,
                grade_mode INTEGER,
                agent_handle TEXT,
                scope_kind TEXT,
                scope_id TEXT,
                last_activity TEXT,
                injection_version TEXT
            );
            CREATE TABLE main.session_terminal_bindings (
                binding_key TEXT PRIMARY KEY,
                key_source TEXT NOT NULL,
                key_kind TEXT NOT NULL,
                session_id TEXT NOT NULL,
                bound_by_provider INTEGER NOT NULL DEFAULT 0
            );",
        )
        .unwrap();
        for (name, hash) in cleo_store::schema_versions::PROJECT_REQUIRED_MIGRATIONS {
            conn.execute(
                "INSERT INTO main.__drizzle_migrations (hash, created_at, name) VALUES (?1, 1, ?2)",
                rusqlite::params![hash, name],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, status) VALUES ('T1', 'native focus task', 'pending')",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO main.tasks_schema_meta (key, value) VALUES (?1, '{\"currentTask\":\"T1\",\"sessionNotes\":[]}')",
            [format!("focus_state:{sid}")],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO main.tasks_sessions (id, name, status, scope_json, started_at)
             VALUES (?1, 'native-status', 'active', '{\"type\":\"global\"}', '2026-12-25T06:00:17.000Z')",
            [sid],
        )
        .unwrap();
        let big = format!("{{\"note\":\"{}\"}}", "z".repeat(9500));
        conn.execute(
            "INSERT INTO main.tasks_sessions (id, name, status, scope_json, started_at, ended_at, debrief_json)
             VALUES (?1, 'huge', 'ended', '{\"type\":\"global\"}', '2026-12-25T05:00:00.000Z', '2026-12-25T05:10:00.000Z', ?2)",
            rusqlite::params![huge_sid, big],
        )
        .unwrap();
    }

    let path = format!(
        "{}:{}",
        f.root.join("bin").display(),
        std::env::var("PATH").unwrap_or_default()
    );
    let run_status = |args: &[&str], extra_env: &[(&str, &str)]| {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_cleo-warm"));
        cmd.args(args)
            .current_dir(&project)
            .env("HOME", &f.root)
            .env("CLEO_HOME", &f.home)
            .env("CLEO_WARM_DIRECT", f.root.join("pkg-bin"))
            .env("CLEO_WARM", "0")
            .env("PATH", &path)
            .env_remove("CLEO_NATIVE")
            .env_remove("CLEO_DIR")
            .env_remove("CLEO_ROOT")
            .env_remove("CLEO_PROJECT_ROOT")
            .env_remove("CLEO_WORKTREE_ROOT")
            .env_remove("CLEO_SESSION_ID")
            .env_remove("CLEO_SESSION")
            .env_remove("CLAUDE_SESSION_ID")
            .env_remove("AIDER_SESSION_ID")
            .env_remove("CLEO_AGENT_ID")
            .env_remove("CLEO_SESSION_GRADE");
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        cmd.output().unwrap()
    };

    // 1. Explicitly bound active session answers natively (exit 0, never invokes fake node exit 7).
    let ok = run_status(&["session", "status"], &[("CLEO_SESSION_ID", sid)]);
    assert_eq!(
        ok.status.code(),
        Some(0),
        "stderr: {}",
        String::from_utf8_lossy(&ok.stderr)
    );
    let parsed: serde_json::Value = serde_json::from_slice(&ok.stdout).unwrap();
    assert_eq!(parsed["success"], true);
    assert_eq!(parsed["data"]["session"]["hasActiveSession"], true);
    assert_eq!(parsed["data"]["session"]["session"]["id"], sid);
    assert_eq!(parsed["data"]["session"]["bindingSource"], "env");
    assert_eq!(parsed["data"]["session"]["taskWork"]["currentTask"], "T1");
    assert_eq!(parsed["meta"]["operation"], "session.status");

    // 2. Launcher routes `session status` natively unless CLEO_NATIVE=0.
    let launcher_sh =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../packages/cleo/bin/launcher.sh");
    let launched = Command::new("/bin/sh")
        .current_dir(&project)
        .env("HOME", &f.root)
        .env("CLEO_HOME", &f.home)
        .env("CLEO_PKG_DIR", &f.root)
        .env("CLEO_WARM", "0")
        .env("CLEO_SESSION_ID", sid)
        .env("PATH", &path)
        .env_remove("CLEO_NATIVE")
        .env_remove("CLEO_DIR")
        .env_remove("CLEO_ROOT")
        .env_remove("CLEO_PROJECT_ROOT")
        .env_remove("CLEO_WORKTREE_ROOT")
        .env_remove("CLEO_AGENT_ID")
        .arg(&launcher_sh)
        .args(["session", "status"])
        .output()
        .unwrap();
    assert_eq!(launched.status.code(), Some(0));
    let launched_json: serde_json::Value = serde_json::from_slice(&launched.stdout).unwrap();
    assert_eq!(launched_json["data"]["session"]["session"]["id"], sid);

    // 3. Ineligible cases fall back cleanly to fake node (exit 7) before printing stdout.
    for (args, env) in [
        (
            &["session", "status"][..],
            vec![("CLEO_SESSION_ID", sid), ("CLEO_NATIVE", "0")],
        ),
        (
            &["session", "status", "--human"],
            vec![("CLEO_SESSION_ID", sid)],
        ),
        (
            &["session", "status", "--help"],
            vec![("CLEO_SESSION_ID", sid)],
        ),
        (&["session", "status"], vec![]), // unbound
        (&["session", "status"], vec![("CLEO_SESSION_ID", huge_sid)]), // ended caller
        (
            &["session", "status"],
            vec![("CLEO_SESSION_ID", sid), ("CLEO_AGENT_ID", "other-agent")],
        ),
        (
            &["session", "status", "--session", huge_sid],
            vec![("CLEO_SESSION_ID", sid)],
        ), // >8192 B cap
        (
            &["session", "status", "--session", "bad"],
            vec![("CLEO_SESSION_ID", sid)],
        ),
    ] {
        let out = run_status(args, &env);
        assert_eq!(
            out.status.code(),
            Some(7),
            "expected fallback for args={args:?} env={env:?}, got stdout={}",
            String::from_utf8_lossy(&out.stdout)
        );
    }
}
