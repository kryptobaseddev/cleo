// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Integration tests for `cleo-store` read-only enforcement, Drizzle migration
//! schema-version gating, ordered JSON pointer extraction, and `cleo show`.

use cleo_store::ordered_json::{OrderedJson, extract_by_json_pointer, serialize_pointer_value};
use cleo_store::project::{
    linked_worktree_root_of, resolve_main_repo_from_gitlink, resolve_project_paths_with_env,
    validate_project_root,
};
use cleo_store::session::{
    AncestorKind, BindingProcess, ProcessEntry, ProcessRow, ProviderHarnessProbe,
    classify_ancestor_anchor, classify_provider_harness, format_utc_lstart,
    is_binding_process_live_with_probe, is_command_string_shell, parse_binding_process,
    parse_utc_lstart, program_name, provider_var_of, resolve_env_terminal_keys,
    resolve_session_readonly_with_process_hooks,
};
use cleo_store::show::{
    ShowRequest, execute_show_with_all_hooks, execute_show_with_env, execute_show_with_hooks,
    normalize_task_id,
};
use cleo_store::{ProjectStore, StoreError, restore_marker_path, schema_versions, wal_path_for};
use rusqlite::Connection;
use std::path::Path;
use std::time::SystemTime;

fn seed_migrated_project_db(path: &Path) -> Result<Connection, Box<dyn std::error::Error>> {
    let conn = Connection::open(path)?;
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
        CREATE TABLE main.tasks_task_dependencies (
            task_id TEXT NOT NULL,
            depends_on TEXT NOT NULL,
            PRIMARY KEY (task_id, depends_on)
        );
        CREATE TABLE main.tasks_task_relations (
            task_id TEXT NOT NULL,
            related_to TEXT NOT NULL,
            relation_type TEXT NOT NULL,
            reason TEXT
        );
        CREATE TABLE main.tasks_task_acceptance_criteria (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            ordinal INTEGER NOT NULL,
            text TEXT NOT NULL
        );
        CREATE TABLE main.docs_attachments (
            id TEXT PRIMARY KEY,
            attachment_json TEXT NOT NULL,
            slug TEXT,
            type TEXT
        );
        CREATE TABLE main.docs_attachment_refs (
            attachment_id TEXT NOT NULL,
            owner_type TEXT NOT NULL,
            owner_id TEXT NOT NULL
        );
        CREATE TABLE main.tasks_lifecycle_pipelines (
            id TEXT PRIMARY KEY,
            task_id TEXT NOT NULL,
            current_stage_id TEXT
        );
        CREATE TABLE main.tasks_lifecycle_stages (
            id TEXT PRIMARY KEY,
            pipeline_id TEXT NOT NULL,
            stage_name TEXT NOT NULL,
            status TEXT NOT NULL
        );
        CREATE TABLE main.tasks_sessions (
            id TEXT PRIMARY KEY,
            status TEXT NOT NULL,
            grade_mode INTEGER,
            agent_handle TEXT,
            agent_identifier TEXT
        );
        CREATE TABLE main.session_terminal_bindings (
            binding_key TEXT PRIMARY KEY,
            key_source TEXT NOT NULL,
            key_kind TEXT NOT NULL,
            session_id TEXT NOT NULL,
            bound_by_provider INTEGER NOT NULL DEFAULT 0
        );",
    )?;
    for (name, hash) in schema_versions::PROJECT_REQUIRED_MIGRATIONS {
        conn.execute(
            "INSERT INTO main.__drizzle_migrations (hash, created_at, name) VALUES (?1, 1, ?2)",
            rusqlite::params![hash, name],
        )?;
    }
    Ok(conn)
}

#[test]
fn opens_strictly_read_only_and_refuses_writes() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("cleo.db");
    {
        let _conn = seed_migrated_project_db(&db_path)?;
    }
    let store = ProjectStore::open_readonly(&db_path)?;
    let write_attempt = store.connection().execute(
        "INSERT INTO main.tasks_tasks (id, title, created_at) VALUES ('T1', 'x', '2026-01-01T00:00:00.000Z')",
        [],
    );
    assert!(
        write_attempt.is_err(),
        "read-only connection must refuse writes"
    );
    Ok(())
}

#[test]
fn refuses_restore_marker_without_creating_shm() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
    }
    // Remove any -shm/-wal left by seeding so we verify open_readonly creates neither.
    let shm_path = dir.path().join("cleo.db-shm");
    let wal_path = dir.path().join("cleo.db-wal");
    let _ = std::fs::remove_file(&shm_path);
    let _ = std::fs::remove_file(&wal_path);

    let marker = cleo_store::restore_marker_path(&db_path);
    std::fs::write(
        &marker,
        r#"{"pid":1,"startedAt":"2026-12-21T00:00:00.000Z"}"#,
    )?;

    let err = ProjectStore::open_readonly(&db_path).err();
    assert!(matches!(
        err,
        Some(StoreError::Unsupported("store-restoring"))
    ));
    assert!(
        !shm_path.exists(),
        "opening while .restoring marker is present must not create -shm"
    );
    assert!(
        !wal_path.exists(),
        "opening while .restoring marker is present must not create -wal"
    );

    // Removing the marker lets the read-only open succeed cleanly.
    std::fs::remove_file(&marker)?;
    let _store = ProjectStore::open_readonly(&db_path)?;
    Ok(())
}

#[test]
fn refuses_missing_unknown_null_or_nontimestamp_schema_migrations()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.execute(
            "DELETE FROM main.__drizzle_migrations WHERE name = ?1",
            [schema_versions::PROJECT_LATEST_MIGRATION],
        )?;
    }
    assert!(matches!(
        ProjectStore::open_readonly(&db_path).err(),
        Some(StoreError::SchemaVersionMismatch(_))
    ));

    // Restore head, then test three unknown-migration shapes:
    // (a) unknown future timestamp, (b) NULL name, (c) non-timestamp name with old/custom text.
    let (latest_name, latest_hash) = schema_versions::PROJECT_REQUIRED_MIGRATIONS
        .last()
        .copied()
        .ok_or("empty migrations")?;
    for (hash, name) in [
        ("deadbeef01", Some("20991231235959_future-schema")),
        ("deadbeef02", None),
        ("deadbeef03", Some("custom_non_timestamp_migration")),
        ("deadbeef04", Some("20200101000000_unknown-older-timestamp")),
    ] {
        let case_db = dir.path().join(format!("cleo-{hash}.db"));
        {
            let conn = seed_migrated_project_db(&case_db)?;
            let _ = (latest_name, latest_hash);
            conn.execute(
                "INSERT INTO main.__drizzle_migrations (hash, created_at, name) VALUES (?1, 1, ?2)",
                rusqlite::params![hash, name],
            )?;
        }
        assert!(
            matches!(
                ProjectStore::open_readonly(&case_db).err(),
                Some(StoreError::SchemaVersionMismatch(_))
            ),
            "expected SchemaVersionMismatch for hash={hash} name={name:?}"
        );
    }
    Ok(())
}

#[test]
fn falls_back_on_structured_or_malformed_acceptance_gates() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(&cleo_dir)?;
    let db_path = cleo_dir.join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        // Malformed test gate: has kind + description but lacks required command/expect.
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version, acceptance_json)
             VALUES ('T1', 'Malformed gate', '', 'pending', 'medium', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0, '[{\"kind\":\"test\",\"description\":\"missing command\"}]')",
            [],
        )?;
    }
    let store = ProjectStore::open_readonly(&db_path)?;
    let err = execute_show_with_env(
        &store,
        &ShowRequest {
            raw_task_id: "T1",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        },
        |_| None,
    )
    .err();
    assert!(matches!(
        err,
        Some(StoreError::Unsupported("structured-acceptance-gate"))
    ));
    Ok(())
}

#[test]
fn terminal_binding_precedence_and_fallbacks_match_node() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(&cleo_dir)?;
    let db_path = cleo_dir.join("cleo.db");
    let wt_path = dir.path().join("linked-wt");
    std::fs::create_dir_all(&wt_path)?;
    let wt_str = wt_path.to_string_lossy().into_owned();
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
             VALUES ('T1', 'Binding test', '', 'pending', 'medium', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0)",
            [],
        )?;
        for (sid, status, handle) in [
            ("ses_agent", "active", Some("agent-1")),
            ("ses_wt", "active", None),
            ("ses_claude", "active", None),
            ("ses_codex", "active", None),
            ("ses_tmux", "active", None),
            ("ses_iterm", "active", None),
            ("ses_term", "active", None),
            ("ses_gha", "active", None),
            ("ses_gitlab", "active", None),
            ("ses_ended", "ended", None),
            ("ses_proc", "active", None),
        ] {
            conn.execute(
                "INSERT INTO main.tasks_sessions (id, status, grade_mode, agent_handle)
                 VALUES (?1, ?2, 0, ?3)",
                rusqlite::params![sid, status, handle],
            )?;
        }
        let bindings = [
            (
                "env:CLAUDE_CODE_SESSION_ID=claude-1|agent:agent-1".to_owned(),
                "CLAUDE_CODE_SESSION_ID",
                "agent",
                "ses_agent",
                1,
            ),
            (format!("worktree:{wt_str}"), "cwd", "worktree", "ses_wt", 1),
            (
                "env:CLAUDE_CODE_SESSION_ID=claude-1".to_owned(),
                "CLAUDE_CODE_SESSION_ID",
                "provider",
                "ses_claude",
                1,
            ),
            (
                "env:CODEX_THREAD_ID=codex-1".to_owned(),
                "CODEX_THREAD_ID",
                "provider",
                "ses_codex",
                1,
            ),
            (
                "env:TMUX_PANE=/tmp/tmux-1,10,0|%3".to_owned(),
                "TMUX_PANE",
                "multiplexer",
                "ses_tmux",
                0,
            ),
            (
                "env:ITERM_SESSION_ID=iterm-1".to_owned(),
                "ITERM_SESSION_ID",
                "terminal",
                "ses_iterm",
                0,
            ),
            (
                "env:TERM_SESSION_ID=term-1".to_owned(),
                "TERM_SESSION_ID",
                "terminal",
                "ses_term",
                0,
            ),
            (
                "env:GITHUB_RUN_ID=2|test-job|9001".to_owned(),
                "GITHUB_RUN_ID",
                "terminal",
                "ses_gha",
                0,
            ),
            (
                "env:CI_JOB_ID=777".to_owned(),
                "CI_JOB_ID",
                "terminal",
                "ses_gitlab",
                0,
            ),
            (
                "env:CLAUDE_CODE_SESSION_ID=claude-proc".to_owned(),
                "CLAUDE_CODE_SESSION_ID",
                "provider",
                "ses_proc",
                1,
            ),
            (
                "harness:claude:99999@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=claude-proc"
                    .to_owned(),
                "process",
                "harness",
                "ses_proc",
                1,
            ),
        ];
        for (key, src, kind, sid, by_prov) in bindings {
            conn.execute(
                "INSERT INTO main.session_terminal_bindings (binding_key, key_source, key_kind, session_id, bound_by_provider)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![key, src, kind, sid, by_prov],
            )?;
        }
    }

    let store = ProjectStore::open_readonly(&db_path)?;
    let run_session = |wt: Option<&Path>,
                       env_pairs: &[(&str, &str)],
                       ancestor: AncestorKind|
     -> Result<Option<String>, StoreError> {
        let req = ShowRequest {
            raw_task_id: "T1",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: wt,
        };
        let resp = execute_show_with_all_hooks(
            &store,
            &req,
            |k| {
                env_pairs
                    .iter()
                    .find(|(ek, _)| *ek == k)
                    .map(|(_, v)| (*v).to_owned())
            },
            || ancestor,
            || {},
        )?;
        let parsed =
            OrderedJson::parse(&resp.stdout).map_err(|e| StoreError::Json(e.to_string()))?;
        Ok(extract_by_json_pointer(&parsed, "/meta/sessionId")
            .and_then(OrderedJson::as_str)
            .map(str::to_owned))
    };

    // 1. Agent key beats worktree, provider, pane, tab.
    assert_eq!(
        run_session(
            Some(&wt_path),
            &[
                ("CLEO_AGENT_ID", "agent-1"),
                ("CLAUDE_CODE_SESSION_ID", "claude-1"),
                ("TMUX_PANE", "%3"),
                ("TMUX", "/tmp/tmux-1,10,0"),
            ],
            AncestorKind::Shell,
        )?
        .as_deref(),
        Some("ses_agent")
    );
    // Unbound agent key NEVER falls through to shared provider/worktree session.
    assert_eq!(
        run_session(
            Some(&wt_path),
            &[
                ("CLEO_AGENT_ID", "agent-other"),
                ("CLAUDE_CODE_SESSION_ID", "claude-1"),
            ],
            AncestorKind::Shell,
        )?,
        None
    );

    // 2. Worktree beats provider, pane, tab.
    assert_eq!(
        run_session(
            Some(&wt_path),
            &[
                ("CLAUDE_CODE_SESSION_ID", "claude-1"),
                ("TMUX_PANE", "%3"),
                ("TMUX", "/tmp/tmux-1,10,0"),
            ],
            AncestorKind::Shell,
        )?
        .as_deref(),
        Some("ses_wt")
    );

    // 3. Provider > tmux > iTerm > Terminal > GHA > GitLab. Two provider ids mean
    //    nested harnesses, whose nearest one only Node resolves (T15661).
    assert!(matches!(
        run_session(
            None,
            &[
                ("CLAUDE_CODE_SESSION_ID", "claude-1"),
                ("CODEX_THREAD_ID", "codex-1"),
            ],
            AncestorKind::None,
        ),
        Err(StoreError::Unsupported("nested-harness-keys"))
    ));
    assert_eq!(
        run_session(
            None,
            &[
                ("CLAUDE_CODE_SESSION_ID", "claude-1"),
                ("TMUX_PANE", "%3"),
                ("TMUX", "/tmp/tmux-1,10,0"),
            ],
            AncestorKind::None,
        )?
        .as_deref(),
        Some("ses_claude")
    );
    assert_eq!(
        run_session(
            None,
            &[
                ("CODEX_THREAD_ID", "codex-1"),
                ("ITERM_SESSION_ID", "iterm-1"),
            ],
            AncestorKind::None,
        )?
        .as_deref(),
        Some("ses_codex")
    );

    // 4. Multiplexer (pane) beats terminal (tab); unbound pane NEVER falls through to tab.
    assert_eq!(
        run_session(
            None,
            &[
                ("TMUX_PANE", "%3"),
                ("TMUX", "/tmp/tmux-1,10,0"),
                ("ITERM_SESSION_ID", "iterm-1"),
            ],
            AncestorKind::Shell,
        )?
        .as_deref(),
        Some("ses_tmux")
    );
    assert_eq!(
        run_session(
            None,
            &[
                ("TMUX_PANE", "%99"),
                ("TMUX", "/tmp/tmux-1,10,0"),
                ("ITERM_SESSION_ID", "iterm-1"),
            ],
            AncestorKind::Shell,
        )?,
        None
    );

    // 5. Terminal tab precedence: iTerm > Terminal > GitHub Actions > GitLab CI.
    assert_eq!(
        run_session(
            None,
            &[
                ("ITERM_SESSION_ID", "iterm-1"),
                ("TERM_SESSION_ID", "term-1"),
                ("GITHUB_RUN_ID", "9001"),
                ("GITHUB_RUN_ATTEMPT", "2"),
                ("GITHUB_JOB", "test-job"),
            ],
            AncestorKind::Shell,
        )?
        .as_deref(),
        Some("ses_iterm")
    );
    assert_eq!(
        run_session(
            None,
            &[
                ("TERM_SESSION_ID", "term-1"),
                ("GITHUB_RUN_ID", "9001"),
                ("GITHUB_RUN_ATTEMPT", "2"),
                ("GITHUB_JOB", "test-job"),
            ],
            AncestorKind::Shell,
        )?
        .as_deref(),
        Some("ses_term")
    );
    assert_eq!(
        run_session(
            None,
            &[
                ("GITHUB_RUN_ID", "9001"),
                ("GITHUB_RUN_ATTEMPT", "2"),
                ("GITHUB_JOB", "test-job"),
                ("CI_JOB_ID", "777"),
            ],
            AncestorKind::None,
        )?
        .as_deref(),
        Some("ses_gha")
    );
    assert_eq!(
        run_session(None, &[("CI_JOB_ID", "777")], AncestorKind::None)?.as_deref(),
        Some("ses_gitlab")
    );

    // 6. Required fallbacks (AC4):
    // (a) CLEO_AGENT_ID without provider or worktree -> fallback.
    assert!(matches!(
        run_session(None, &[("CLEO_AGENT_ID", "agent-1")], AncestorKind::Shell),
        Err(StoreError::Unsupported(
            "agent-id-without-provider-or-worktree"
        ))
    ));
    // (b) Unbound provider over adoptable human tab/pane -> fallback (write side effect).
    assert!(matches!(
        run_session(
            None,
            &[
                ("CLAUDE_CODE_SESSION_ID", "claude-unbound"),
                ("ITERM_SESSION_ID", "iterm-1"),
            ],
            AncestorKind::Shell,
        ),
        Err(StoreError::Unsupported("provider-adoption-write"))
    ));
    // (c) Provider bound to a session with a process-anchored binding -> fallback (crash-resume check).
    assert!(matches!(
        run_session(
            None,
            &[("CLAUDE_CODE_SESSION_ID", "claude-proc")],
            AncestorKind::None,
        ),
        Err(StoreError::Unsupported("provider-crash-resume-check"))
    ));
    // (d) KNOWN_HARNESSES ancestor under coarse pane/tab (no provider key) -> fallback.
    assert!(matches!(
        run_session(
            None,
            &[("TMUX_PANE", "%3"), ("TMUX", "/tmp/tmux-1,10,0")],
            AncestorKind::Harness,
        ),
        Err(StoreError::Unsupported("harness-ancestor-present"))
    ));
    // (e) Unverifiable ancestor probe under coarse pane/tab -> fallback.
    assert!(matches!(
        run_session(
            None,
            &[("ITERM_SESSION_ID", "iterm-1")],
            AncestorKind::Unverifiable
        ),
        Err(StoreError::Unsupported("ancestor-probe-unavailable"))
    ));
    // (f) Explicit CLEO_SESSION_ID with matching CLEO_AGENT_ID answers natively; mismatched falls back.
    assert_eq!(
        run_session(
            None,
            &[
                ("CLEO_SESSION_ID", "ses_agent"),
                ("CLEO_AGENT_ID", "agent-1"),
            ],
            AncestorKind::None,
        )?
        .as_deref(),
        Some("ses_agent")
    );
    assert!(matches!(
        run_session(
            None,
            &[
                ("CLEO_SESSION_ID", "ses_agent"),
                ("CLEO_AGENT_ID", "agent-mismatch"),
            ],
            AncestorKind::None,
        ),
        Err(StoreError::Unsupported("agent-id-redirect-check"))
    ));

    // 7. Verify env-key formatting & ancestor helpers match terminal-identity.ts.
    let keys = resolve_env_terminal_keys(&|k| match k {
        "GITHUB_RUN_ID" => Some("42".to_owned()),
        "GITHUB_RUN_ATTEMPT" => Some("1".to_owned()),
        "GITHUB_JOB" => Some("ci".to_owned()),
        "SSH_TTY" => Some("/dev/pts/1".to_owned()),
        "SSH_CONNECTION" => Some("1.2.3.4 5 6.7.8.9 22".to_owned()),
        _ => None,
    });
    assert_eq!(keys.len(), 2);
    assert_eq!(keys[0].1, "env:GITHUB_RUN_ID=1|ci|42");
    assert_eq!(keys[1].1, "env:SSH_TTY=1.2.3.4 5 6.7.8.9 22|/dev/pts/1");

    assert_eq!(program_name("/usr/bin/python3.12 -m aider --yes"), "aider");
    assert_eq!(program_name("node /usr/local/bin/claude.mjs"), "claude");
    assert!(is_command_string_shell("/bin/bash -lc 'cleo show T1'"));
    assert!(!is_command_string_shell("-zsh"));
    assert_eq!(
        classify_ancestor_anchor(20, &[], &|pid| match pid {
            20 => Some(ProcessRow {
                ppid: 10,
                command: "bash".to_owned(),
                args: Some("/bin/bash -c cleo show T1".to_owned()),
            }),
            10 => Some(ProcessRow {
                ppid: 1,
                command: "kimi".to_owned(),
                args: Some("kimi --agent".to_owned()),
            }),
            _ => None,
        }),
        AncestorKind::Harness
    );
    assert_eq!(
        classify_ancestor_anchor(20, &[], &|pid| match pid {
            20 => Some(ProcessRow {
                ppid: 10,
                command: "bash".to_owned(),
                args: Some("/bin/bash -c cleo show T1".to_owned()),
            }),
            10 => Some(ProcessRow {
                ppid: 1,
                command: "zsh".to_owned(),
                args: Some("-zsh".to_owned()),
            }),
            _ => None,
        }),
        AncestorKind::Shell
    );

    // T15661: the launcher's own shell is skipped, a script shell is not.
    // T15662: a shared harness server names no single agent.
    let under = |harness: &str, launcher_pids: &[u32]| {
        classify_ancestor_anchor(20, launcher_pids, &|pid| match pid {
            20 => Some(ProcessRow {
                ppid: 10,
                command: "dash".to_owned(),
                args: Some("/bin/dash /opt/homebrew/bin/cleo show T1".to_owned()),
            }),
            10 => Some(ProcessRow {
                ppid: 1,
                command: "harness".to_owned(),
                args: Some(harness.to_owned()),
            }),
            _ => None,
        })
    };
    assert_eq!(under("kimi-code", &[]), AncestorKind::Shell);
    for harness in ["kimi-code", "opencode --standalone", "agy --resume x"] {
        assert_eq!(under(harness, &[20]), AncestorKind::Harness, "{harness}");
    }
    for server in ["opencode serve --service", "agy server run"] {
        assert_eq!(under(server, &[20]), AncestorKind::None, "{server}");
    }

    Ok(())
}

#[test]
fn project_resolution_handles_linked_worktrees_and_rejects_wrong_projects()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home)?;
    let main_repo = home.join("repo");
    std::fs::create_dir_all(main_repo.join(".cleo"))?;
    std::fs::create_dir_all(main_repo.join(".git/worktrees/wt1"))?;
    std::fs::write(
        main_repo.join(".cleo/project-info.json"),
        r#"{"projectId":"proj_1"}"#,
    )?;
    std::fs::write(main_repo.join(".cleo/cleo.db"), b"stub")?;

    let wt = home.join("wt1");
    std::fs::create_dir_all(wt.join("packages/core"))?;
    std::fs::write(
        wt.join(".git"),
        format!(
            "gitdir: {}\n",
            main_repo.join(".git/worktrees/wt1").display()
        ),
    )?;

    assert!(validate_project_root(&main_repo, false));
    assert!(!validate_project_root(&wt, false));
    assert_eq!(
        resolve_main_repo_from_gitlink(&wt, false),
        Some(main_repo.clone())
    );
    assert_eq!(
        linked_worktree_root_of(&wt.join("packages/core")),
        Some(std::fs::canonicalize(&wt)?)
    );

    // Linked worktree subdir resolves to main_repo/.cleo and displays ~/repo.
    let resolved =
        resolve_project_paths_with_env(&wt.join("packages/core"), Some(&home), &|_| None)
            .ok_or("expected linked worktree resolution")?;
    assert_eq!(resolved.cleo_dir, main_repo.join(".cleo"));
    assert_eq!(resolved.display_root.as_deref(), Some("~/repo"));
    assert_eq!(
        resolved.caller_worktree_root,
        Some(std::fs::canonicalize(&wt)?)
    );

    // CLEO_WORKTREE_ROOT pointing to linked worktree opens main_repo/.cleo and displays ~/wt1.
    let wt_str = wt.to_string_lossy().into_owned();
    let wt_env_resolved = resolve_project_paths_with_env(&main_repo, Some(&home), &|k| {
        (k == "CLEO_WORKTREE_ROOT").then(|| wt_str.clone())
    })
    .ok_or("expected CLEO_WORKTREE_ROOT resolution")?;
    assert_eq!(wt_env_resolved.cleo_dir, main_repo.join(".cleo"));
    assert_eq!(wt_env_resolved.display_root.as_deref(), Some("~/wt1"));
    assert_eq!(wt_env_resolved.caller_worktree_root, None);

    // CLEO_DIR always falls back.
    assert!(
        resolve_project_paths_with_env(&wt, Some(&home), &|k| {
            (k == "CLEO_DIR").then(|| main_repo.join(".cleo").to_string_lossy().into_owned())
        })
        .is_none()
    );

    // Relative gitdir inside linked worktree also resolves cleanly.
    let rel_wt = home.join("rel-wt");
    std::fs::create_dir_all(&rel_wt)?;
    std::fs::write(rel_wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt1\n")?;
    let rel_resolved = resolve_project_paths_with_env(&rel_wt, Some(&home), &|_| None)
        .ok_or("expected relative gitdir worktree resolution")?;
    assert_eq!(rel_resolved.cleo_dir, main_repo.join(".cleo"));

    // Bare repo worktree falls back.
    let bare = home.join("app.git");
    std::fs::create_dir_all(bare.join("worktrees/wt1"))?;
    std::fs::create_dir_all(bare.join("objects"))?;
    std::fs::write(bare.join("HEAD"), "ref: refs/heads/main\n")?;
    std::fs::write(bare.join("config"), "[core]\n\tbare = true\n")?;
    let bare_wt = home.join("bare-wt");
    std::fs::create_dir_all(&bare_wt)?;
    std::fs::write(
        bare_wt.join(".git"),
        format!("gitdir: {}\n", bare.join("worktrees/wt1").display()),
    )?;
    assert!(resolve_project_paths_with_env(&bare_wt, Some(&home), &|_| None).is_none());

    // Submodule gitlink falls back.
    let sub = home.join("sub");
    std::fs::create_dir_all(&sub)?;
    std::fs::write(
        sub.join(".git"),
        format!("gitdir: {}\n", main_repo.join(".git/modules/sub").display()),
    )?;
    assert!(resolve_project_paths_with_env(&sub, Some(&home), &|_| None).is_none());

    // Tombstone on main repo causes linked worktree to fall back.
    std::fs::write(main_repo.join(".cleo-moved.json"), "{}")?;
    assert!(resolve_project_paths_with_env(&wt, Some(&home), &|_| None).is_none());
    std::fs::remove_file(main_repo.join(".cleo-moved.json"))?;

    // Unrelated parent .cleo/ above a worktree without its own .cleo/ falls back.
    let foreign = home.join("foreign");
    std::fs::create_dir_all(foreign.join(".cleo"))?;
    let nested_wt = foreign.join("wt");
    std::fs::create_dir_all(&nested_wt)?;
    std::fs::write(
        nested_wt.join(".git"),
        format!(
            "gitdir: {}\n",
            main_repo.join(".git/worktrees/wt1").display()
        ),
    )?;
    assert!(resolve_project_paths_with_env(&nested_wt, Some(&home), &|_| None).is_none());

    Ok(())
}

#[test]
fn optimistic_read_falls_back_when_restore_marker_appears_between_read_and_emit()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(&cleo_dir)?;
    let db_path = cleo_dir.join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
             VALUES ('T1', 'Race task', 'Body', 'pending', 'medium', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0)",
            [],
        )?;
    }
    let marker = restore_marker_path(&db_path);

    // 1. Marker appears between read and emit on a FOUND task -> discard and fall back.
    {
        let store = ProjectStore::open_readonly(&db_path)?;
        let req = ShowRequest {
            raw_task_id: "T1",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        };
        let err = execute_show_with_hooks(
            &store,
            &req,
            |_| None,
            || {
                let _ = std::fs::write(&marker, r#"{"pid":999}"#);
            },
        )
        .err();
        assert!(matches!(
            err,
            Some(StoreError::Unsupported("store-restoring"))
        ));
    }
    std::fs::remove_file(&marker)?;

    // 2. Marker appears between read and emit on a NOT-FOUND task -> discard and fall back.
    {
        let store = ProjectStore::open_readonly(&db_path)?;
        let req = ShowRequest {
            raw_task_id: "T999",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        };
        let err = execute_show_with_hooks(
            &store,
            &req,
            |_| None,
            || {
                let _ = std::fs::write(&marker, r#"{"pid":999}"#);
            },
        )
        .err();
        assert!(matches!(
            err,
            Some(StoreError::Unsupported("store-restoring"))
        ));
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn optimistic_read_falls_back_when_db_or_wal_inode_swaps_between_read_and_emit()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(&cleo_dir)?;
    let db_path = cleo_dir.join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
             VALUES ('T1', 'Swap task', 'Body', 'pending', 'medium', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0)",
            [],
        )?;
    }

    // 1. Atomic swap of cleo.db (new inode) between read and emit -> must fall back.
    {
        let store = ProjectStore::open_readonly(&db_path)?;
        let req = ShowRequest {
            raw_task_id: "T1",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        };
        let tmp_db = cleo_dir.join("cleo.db.new");
        let err = execute_show_with_hooks(
            &store,
            &req,
            |_| None,
            || {
                let _ = std::fs::copy(&db_path, &tmp_db);
                let _ = std::fs::rename(&tmp_db, &db_path);
            },
        )
        .err();
        assert!(matches!(
            err,
            Some(StoreError::Unsupported("store-inode-changed"))
        ));
    }

    // 2. Keep an active -wal file present by holding a separate WAL writer open,
    //    then swap -wal (new inode) between read and emit -> must fall back.
    {
        let writer = Connection::open(&db_path)?;
        writer.pragma_update(None, "journal_mode", "WAL")?;
        writer.execute(
            "UPDATE main.tasks_tasks SET title = 'WAL active' WHERE id = 'T1'",
            [],
        )?;
        let wal_path = wal_path_for(&db_path);
        assert!(
            wal_path.is_file(),
            "expected -wal to exist while WAL writer is open"
        );

        let store = ProjectStore::open_readonly(&db_path)?;
        let req = ShowRequest {
            raw_task_id: "T1",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        };
        let tmp_wal = cleo_dir.join("cleo.db-wal.new");
        let err = execute_show_with_hooks(
            &store,
            &req,
            |_| None,
            || {
                let _ = std::fs::copy(&wal_path, &tmp_wal);
                let _ = std::fs::rename(&tmp_wal, &wal_path);
            },
        )
        .err();
        assert!(matches!(
            err,
            Some(StoreError::Unsupported("store-wal-changed"))
        ));
        drop(writer);
    }

    // 3. Companion -wal disappears (Some -> None) between read and emit -> must fall back.
    {
        let wal_path = wal_path_for(&db_path);
        let store = ProjectStore::open_readonly(&db_path)?;
        assert!(wal_path.is_file(), "SQLite initialized empty -wal sidecar");
        let req = ShowRequest {
            raw_task_id: "T1",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        };
        let err = execute_show_with_hooks(
            &store,
            &req,
            |_| None,
            || {
                let _ = std::fs::remove_file(&wal_path);
            },
        )
        .err();
        assert!(matches!(
            err,
            Some(StoreError::Unsupported("store-wal-changed"))
        ));
    }

    // 4. On a DELETE-journal DB (no -wal after open), companion -wal appearing
    //    between read and emit (None -> Some) -> must fall back.
    {
        let delete_dir = tempfile::tempdir()?;
        let delete_cleo = delete_dir.path().join(".cleo");
        std::fs::create_dir_all(&delete_cleo)?;
        let delete_db = delete_cleo.join("cleo.db");
        {
            let conn = seed_migrated_project_db(&delete_db)?;
            conn.pragma_update(None, "journal_mode", "DELETE")?;
            conn.execute(
                "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
                 VALUES ('T1', 'Delete journal task', 'Body', 'pending', 'medium', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0)",
                [],
            )?;
        }
        let wal_path = wal_path_for(&delete_db);
        let store = ProjectStore::open_readonly(&delete_db)?;
        assert!(!wal_path.exists());
        let req = ShowRequest {
            raw_task_id: "T1",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &delete_cleo,
            caller_worktree_root: None,
        };
        let err = execute_show_with_hooks(
            &store,
            &req,
            |_| None,
            || {
                let _ = std::fs::write(&wal_path, b"appeared-wal");
            },
        )
        .err();
        assert!(matches!(
            err,
            Some(StoreError::Unsupported("store-wal-changed"))
        ));
    }
    Ok(())
}

#[test]
fn ordered_json_preserves_insertion_order_and_pointer_extraction()
-> Result<(), Box<dyn std::error::Error>> {
    let raw = r#"{"passed":false,"round":1,"gates":{"implemented":false,"testsPassed":true},"lastAgent":null}"#;
    let parsed = OrderedJson::parse(raw)?;
    assert_eq!(parsed.to_compact_string()?, raw);
    let ptr = extract_by_json_pointer(&parsed, "/gates/testsPassed").ok_or("missing ptr")?;
    assert_eq!(serialize_pointer_value(ptr)?, "true");
    Ok(())
}

#[test]
fn show_handles_mvi_full_field_archived_and_not_found() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(&cleo_dir)?;
    let db_path = cleo_dir.join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, type, role, scope, created_at, position_version, acceptance_json)
             VALUES ('T1', 'Fixture task', 'Long description text', 'pending', 'high', 'task', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0, '[\"AC one\"]')",
            [],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_task_acceptance_criteria (id, task_id, ordinal, text)
             VALUES ('11111111-1111-1111-1111-111111111111', 'T1', 1, 'AC one')",
            [],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version, claimed_by_session, claimed_by_agent, claimed_at, lease_expires_at, claim_epoch)
             VALUES ('T2', 'Archived task', '', 'archived', 'medium', 'work', 'feature', '2026-01-01T00:00:00.000Z', 0, 'ses-fixture', 'agent-fixture', '2026-01-01T00:00:00.000Z', '2026-01-01T00:30:00.000Z', 7)",
            [],
        )?;
    }

    let store = ProjectStore::open_readonly(&db_path)?;

    let mvi = execute_show_with_env(
        &store,
        &ShowRequest {
            raw_task_id: "t1",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        },
        |_| None,
    )?;
    assert_eq!(mvi.exit_code, 0);
    let parsed_mvi = OrderedJson::parse(&mvi.stdout)?;
    assert_eq!(
        extract_by_json_pointer(&parsed_mvi, "/data/_withheld/acRows~1*~1id"),
        Some(&OrderedJson::uint(36))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_mvi, "/data/task/_withheld/description"),
        Some(&OrderedJson::uint(21))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_mvi, "/meta/projection"),
        Some(&OrderedJson::string("mvi"))
    );

    let field = execute_show_with_env(
        &store,
        &ShowRequest {
            raw_task_id: "T1",
            full: false,
            field_pointer: Some("/data/task/description"),
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        },
        |_| None,
    )?;
    assert_eq!(field.exit_code, 0);
    assert_eq!(field.stdout, "Long description text\n");

    let arch = execute_show_with_env(
        &store,
        &ShowRequest {
            raw_task_id: "T2",
            full: true,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        },
        |_| None,
    )?;
    assert_eq!(arch.exit_code, 0);
    let parsed_arch = OrderedJson::parse(&arch.stdout)?;
    assert_eq!(
        extract_by_json_pointer(&parsed_arch, "/data/task/status"),
        Some(&OrderedJson::string("archived"))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_arch, "/data/view/nextAction"),
        Some(&OrderedJson::string("already-complete"))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_arch, "/data/task/claim/epoch"),
        Some(&OrderedJson::uint(7))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_arch, "/data/task/claimEpoch"),
        None
    );

    let missing = execute_show_with_env(
        &store,
        &ShowRequest {
            raw_task_id: "T999",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
            caller_worktree_root: None,
        },
        |_| None,
    )?;
    assert_eq!(missing.exit_code, 4);
    let parsed_missing = OrderedJson::parse(&missing.stdout)?;
    assert_eq!(
        extract_by_json_pointer(&parsed_missing, "/error/codeName"),
        Some(&OrderedJson::string("E_CLEO_NOT_FOUND"))
    );
    assert_eq!(normalize_task_id("t042").ok().as_deref(), Some("T042"));
    assert!(normalize_task_id("T1000000").is_err());
    Ok(())
}

#[test]
fn harness_process_bindings_lstart_and_unset_home_match_node_rules()
-> Result<(), Box<dyn std::error::Error>> {
    // 1. `parse_binding_process` mirrors `bindingProcess` in terminal-identity.ts.
    assert_eq!(
        parse_binding_process(
            "harness:claude:4242@Fri Dec 25 21:21:47 2026|env:CLAUDE_CODE_SESSION_ID=c1"
        ),
        Some(BindingProcess {
            pid: 4242,
            started_at: "Fri Dec 25 21:21:47 2026",
            under: Some("env:CLAUDE_CODE_SESSION_ID=c1"),
        })
    );
    assert_eq!(
        parse_binding_process(
            "harness:codex:77@Sat Dec 5 04:01:02 2026#agent=w1|env:CODEX_THREAD_ID=x1"
        ),
        Some(BindingProcess {
            pid: 77,
            started_at: "Sat Dec 5 04:01:02 2026",
            under: Some("env:CODEX_THREAD_ID=x1"),
        })
    );
    assert_eq!(
        parse_binding_process("proc:999@Mon Dec 21 00:00:00 2026"),
        Some(BindingProcess {
            pid: 999,
            started_at: "Mon Dec 21 00:00:00 2026",
            under: None,
        })
    );
    assert_eq!(parse_binding_process("env:CLAUDE_CODE_SESSION_ID=c1"), None);
    assert_eq!(parse_binding_process("harness::123@t"), None);
    assert_eq!(parse_binding_process("harness:claude:123@t|"), None);

    // 2. UTC lstart formatting/parsing round-trip (single-digit and two-digit days).
    for (epoch, expected) in [
        (1_766_697_707_i64, "Thu Dec 25 21:21:47 2025"),
        (1_796_443_262_i64, "Sat Dec 5 04:01:02 2026"),
        (1_798_233_707_i64, "Fri Dec 25 21:21:47 2026"),
    ] {
        assert_eq!(format_utc_lstart(epoch).as_deref(), Some(expected));
        assert_eq!(parse_utc_lstart(expected), Some(epoch));
    }

    assert_eq!(provider_var_of("claude"), Some("CLAUDE_CODE_SESSION_ID"));
    assert_eq!(provider_var_of("codex"), Some("CODEX_THREAD_ID"));
    assert_eq!(provider_var_of("kimi-code"), Some("KIMI_CODE_SESSION_ID"));
    assert_eq!(provider_var_of("aider"), None);

    // 3. `classify_provider_harness` mirrors chooseProvider + resolveAncestor.
    let claude_entry = |pid: u32| -> Option<ProcessEntry> {
        match pid {
            30 => Some(ProcessEntry {
                ppid: 20,
                command: "bash".to_owned(),
                args: Some("/bin/bash -c cleo show T1".to_owned()),
                started_at: Some("Fri Dec 25 21:00:00 2026".to_owned()),
                start_epoch_secs: Some(1_798_232_400),
            }),
            20 => Some(ProcessEntry {
                ppid: 1,
                command: "claude".to_owned(),
                args: Some("claude --resume s1".to_owned()),
                started_at: Some("Fri Dec 25 20:00:00 2026".to_owned()),
                start_epoch_secs: Some(1_798_228_800),
            }),
            _ => None,
        }
    };
    assert_eq!(
        classify_provider_harness(30, &[], "CLAUDE_CODE_SESSION_ID", &claude_entry),
        ProviderHarnessProbe::OwnHarness {
            program: "claude".to_owned(),
            pid: 20,
            started_at: Some("Fri Dec 25 20:00:00 2026".to_owned()),
            start_epoch_secs: Some(1_798_228_800),
        }
    );
    // Inherited provider (e.g. CODEX_THREAD_ID while nearest harness is claude) -> Fallback.
    assert_eq!(
        classify_provider_harness(30, &[], "CODEX_THREAD_ID", &claude_entry),
        ProviderHarnessProbe::Fallback
    );
    // No harness ancestor (node test runner) -> NoHarness.
    assert_eq!(
        classify_provider_harness(30, &[], "CLAUDE_CODE_SESSION_ID", &|pid| match pid {
            30 => Some(ProcessEntry {
                ppid: 1,
                command: "node".to_owned(),
                args: Some("node scripts/bench/scorecard.mjs".to_owned()),
                started_at: None,
                start_epoch_secs: None,
            }),
            _ => None,
        }),
        ProviderHarnessProbe::NoHarness
    );

    // 4. `resolve_session_readonly_with_process_hooks`: live, dead, recycled, ended,
    //    liveness-unknown, own-harness-match, own-harness-write-fallback, and worktree.
    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("cleo.db");
    let conn = seed_migrated_project_db(&db_path)?;
    let now = SystemTime::now();
    let now_iso = "2026-12-25T21:25:00.000Z";

    conn.execute_batch(
        "INSERT INTO main.tasks_sessions (id, status, grade_mode) VALUES
            ('ses_live_claude', 'active', 0),
            ('ses_dead_claude', 'active', 0),
            ('ses_ended_claude', 'ended', 0),
            ('ses_human_keep', 'active', 0),
            ('ses_wt_live', 'active', 0),
            ('ses_wt_dead', 'active', 0);
         INSERT INTO main.session_terminal_bindings
            (binding_key, key_source, key_kind, session_id, bound_by_provider) VALUES
            ('env:CLAUDE_CODE_SESSION_ID=c_live', 'CLAUDE_CODE_SESSION_ID', 'provider', 'ses_live_claude', 1),
            ('harness:claude:20@Fri Dec 25 20:00:00 2026|env:CLAUDE_CODE_SESSION_ID=c_live', 'process', 'harness', 'ses_live_claude', 1),
            ('env:CLAUDE_CODE_SESSION_ID=c_dead', 'CLAUDE_CODE_SESSION_ID', 'provider', 'ses_dead_claude', 1),
            ('harness:claude:99@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=c_dead', 'process', 'harness', 'ses_dead_claude', 1),
            ('env:CLAUDE_CODE_SESSION_ID=c_ended', 'CLAUDE_CODE_SESSION_ID', 'provider', 'ses_ended_claude', 1),
            ('harness:claude:20@Fri Dec 25 20:00:00 2026|env:CLAUDE_CODE_SESSION_ID=c_ended', 'process', 'harness', 'ses_ended_claude', 1),
            ('env:CLAUDE_CODE_SESSION_ID=c_keep', 'CLAUDE_CODE_SESSION_ID', 'provider', 'ses_human_keep', 1),
            ('harness:claude:99@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=c_keep', 'process', 'harness', 'ses_human_keep', 1),
            ('env:ITERM_SESSION_ID=human-tab', 'ITERM_SESSION_ID', 'terminal', 'ses_human_keep', 0),
            ('worktree:/wt/live', 'cwd', 'worktree', 'ses_wt_live', 1),
            ('harness:claude:20@Fri Dec 25 20:00:00 2026|env:CLAUDE_CODE_SESSION_ID=wt1', 'process', 'harness', 'ses_wt_live', 1),
            ('worktree:/wt/dead', 'cwd', 'worktree', 'ses_wt_dead', 1),
            ('harness:claude:99@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=wt2', 'process', 'harness', 'ses_wt_dead', 1);",
    )?;

    let live_probe = |key: &str| {
        is_binding_process_live_with_probe(key, &|pid, ts| {
            pid == 20 && ts == "Fri Dec 25 20:00:00 2026"
        })
    };

    // 4a. Live harness row with NoHarness caller -> resolves natively.
    let res = resolve_session_readonly_with_process_hooks(
        &conn,
        now,
        now_iso,
        None,
        &|k| (k == "CLAUDE_CODE_SESSION_ID").then(|| "c_live".to_owned()),
        &|| AncestorKind::None,
        &|_| ProviderHarnessProbe::NoHarness,
        &live_probe,
    )?;
    assert_eq!(res.bound_session_id.as_deref(), Some("ses_live_claude"));

    // 4b. Live harness row matching OwnHarness ancestor -> resolves natively (no recordHarness write).
    let own_match = resolve_session_readonly_with_process_hooks(
        &conn,
        now,
        now_iso,
        None,
        &|k| (k == "CLAUDE_CODE_SESSION_ID").then(|| "c_live".to_owned()),
        &|| AncestorKind::Harness,
        &|_| ProviderHarnessProbe::OwnHarness {
            program: "claude".to_owned(),
            pid: 20,
            started_at: Some("Fri Dec 25 20:00:00 2026".to_owned()),
            start_epoch_secs: Some(1_798_228_800),
        },
        &live_probe,
    )?;
    assert_eq!(
        own_match.bound_session_id.as_deref(),
        Some("ses_live_claude")
    );

    // 4c. OwnHarness ancestor NOT yet recorded in DB (`claude --resume`) -> falls back for write.
    let own_new = resolve_session_readonly_with_process_hooks(
        &conn,
        now,
        now_iso,
        None,
        &|k| (k == "CLAUDE_CODE_SESSION_ID").then(|| "c_live".to_owned()),
        &|| AncestorKind::Harness,
        &|_| ProviderHarnessProbe::OwnHarness {
            program: "claude".to_owned(),
            pid: 555,
            started_at: Some("Fri Dec 25 21:10:00 2026".to_owned()),
            start_epoch_secs: Some(1_798_233_000),
        },
        &live_probe,
    );
    assert!(matches!(
        own_new,
        Err(StoreError::Unsupported("harness-record-write"))
    ));

    // 4d. Dead harness row (proven gone) -> falls back for crash-resume / mismatch.
    let dead = resolve_session_readonly_with_process_hooks(
        &conn,
        now,
        now_iso,
        None,
        &|k| (k == "CLAUDE_CODE_SESSION_ID").then(|| "c_dead".to_owned()),
        &|| AncestorKind::None,
        &|_| ProviderHarnessProbe::NoHarness,
        &live_probe,
    );
    assert!(matches!(
        dead,
        Err(StoreError::Unsupported("provider-crash-resume-check"))
    ));

    // 4e. Ended session with live harness row -> unbound (`None`) natively.
    let ended = resolve_session_readonly_with_process_hooks(
        &conn,
        now,
        now_iso,
        None,
        &|k| (k == "CLAUDE_CODE_SESSION_ID").then(|| "c_ended".to_owned()),
        &|| AncestorKind::None,
        &|_| ProviderHarnessProbe::NoHarness,
        &live_probe,
    )?;
    assert_eq!(ended.bound_session_id, None);

    // 4f. Dead harness row + unjudged human tab (`bound_by_provider=0`) -> liveness-unknown -> resolves natively.
    let kept = resolve_session_readonly_with_process_hooks(
        &conn,
        now,
        now_iso,
        None,
        &|k| (k == "CLAUDE_CODE_SESSION_ID").then(|| "c_keep".to_owned()),
        &|| AncestorKind::None,
        &|_| ProviderHarnessProbe::NoHarness,
        &live_probe,
    )?;
    assert_eq!(kept.bound_session_id.as_deref(), Some("ses_human_keep"));

    // 4g. Linked worktree with live harness row -> resolves natively; dead harness row -> falls back.
    let wt_live = resolve_session_readonly_with_process_hooks(
        &conn,
        now,
        now_iso,
        Some(Path::new("/wt/live")),
        &|_| None,
        &|| AncestorKind::None,
        &|_| ProviderHarnessProbe::NoHarness,
        &live_probe,
    )?;
    assert_eq!(wt_live.bound_session_id.as_deref(), Some("ses_wt_live"));

    let wt_dead = resolve_session_readonly_with_process_hooks(
        &conn,
        now,
        now_iso,
        Some(Path::new("/wt/dead")),
        &|_| None,
        &|| AncestorKind::None,
        &|_| ProviderHarnessProbe::NoHarness,
        &live_probe,
    );
    assert!(matches!(
        wt_dead,
        Err(StoreError::Unsupported("worktree-session-proven-gone"))
    ));

    // 5. AC3: unset or empty HOME falls back to Node.
    let proj = dir.path().join("proj");
    std::fs::create_dir_all(proj.join(".cleo"))?;
    std::fs::create_dir_all(proj.join(".git"))?;
    std::fs::write(proj.join(".cleo/project-info.json"), r#"{"projectId":"p"}"#)?;
    std::fs::write(proj.join(".cleo/cleo.db"), b"stub")?;
    assert!(resolve_project_paths_with_env(&proj, None, &|_| None).is_none());
    assert!(resolve_project_paths_with_env(&proj, Some(Path::new("")), &|_| None).is_none());

    Ok(())
}
