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
    AncestorKind, ProcessRow, classify_ancestor_anchor, is_command_string_shell, program_name,
    resolve_env_terminal_keys, resolve_session_readonly_with_hooks,
};
use cleo_store::session_status::{SessionStatusRequest, execute_session_status_with_hooks};
use cleo_store::show::{
    ShowRequest, execute_show_with_all_hooks, execute_show_with_env, execute_show_with_hooks,
    normalize_task_id,
};
use cleo_store::{ProjectStore, StoreError, restore_marker_path, schema_versions, wal_path_for};
use rusqlite::Connection;
use std::path::Path;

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
            agent_identifier TEXT,
            started_at TEXT,
            last_activity TEXT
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
fn falls_back_when_a_goal_of_the_task_was_split() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(&cleo_dir)?;
    let db_path = cleo_dir.join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.execute_batch(
            r#"INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
             VALUES ('T1', 'Split', '', 'pending', 'medium', 'work', 'feature', '2026-12-30T00:00:00.000Z', 0),
                    ('T2', 'Whole', '', 'pending', 'medium', 'work', 'feature', '2026-12-30T00:00:00.000Z', 0);
             CREATE TABLE IF NOT EXISTS main.tasks_goal (goal_kind BLOB, run BLOB);
             INSERT INTO main.tasks_goal (goal_kind, run)
             VALUES (jsonb('{"kind":"contract","tasks":["T1"]}'), jsonb('{"became":["b"]}')),
                    (jsonb('{"kind":"contract","tasks":["T2"]}'), jsonb('{"status":"running"}'));"#,
        )?;
    }
    let store = ProjectStore::open_readonly(&db_path)?;
    let show = |id: &str| {
        execute_show_with_env(
            &store,
            &ShowRequest {
                raw_task_id: id,
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                cleo_dir: &cleo_dir,
                caller_worktree_root: None,
            },
            |_| None,
        )
    };
    assert!(matches!(
        show("T1"),
        Err(StoreError::Unsupported("goal-moves"))
    ));
    assert!(show("T2").is_ok());
    Ok(())
}

#[test]
fn falls_back_when_the_number_was_two_tasks() -> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(&cleo_dir)?;
    let db_path = cleo_dir.join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.execute_batch(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
             VALUES ('T1', 'Kept it', '', 'pending', 'medium', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0);
             CREATE TABLE main.tasks_display_id_aliases (
                uid TEXT PRIMARY KEY NOT NULL, entity_table TEXT NOT NULL, display_id TEXT NOT NULL,
                entity_uid TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL
             );
             INSERT INTO main.tasks_display_id_aliases (uid, entity_table, display_id, entity_uid, reason, created_at)
             VALUES ('alias-1', 'tasks_tasks', 'T1', 'other-task', 'collision-remint', '2026-12-21T00:00:00.000Z');",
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
        Some(StoreError::Unsupported("sync-number-collision"))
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
            ("ses_run", "active", Some("agent-2")),
        ] {
            conn.execute(
                "INSERT INTO main.tasks_sessions (id, status, grade_mode, agent_handle, started_at)
                 VALUES (?1, ?2, 0, ?3, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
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
            (
                "env:CLAUDE_CODE_SESSION_ID=claude-2|agent:agent-2".to_owned(),
                "CLAUDE_CODE_SESSION_ID",
                "agent",
                "ses_run",
                1,
            ),
            (
                "harness:claude:99998@Mon Dec 21 00:00:00 2026|env:CLAUDE_CODE_SESSION_ID=claude-2"
                    .to_owned(),
                "process",
                "harness",
                "ses_run",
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
            |_| ancestor,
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
                // T16276: without its conversation and a program on record, Node may ask for a resume.
                ("CLEO_SESSION_ID", "ses_run"),
                ("CLEO_AGENT_ID", "agent-2"),
                ("CLAUDE_CODE_SESSION_ID", "claude-2"),
            ],
            AncestorKind::None,
        )?
        .as_deref(),
        Some("ses_run")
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
        classify_ancestor_anchor(20, &[], false, &|pid| match pid {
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
        classify_ancestor_anchor(20, &[], false, &|pid| match pid {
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
    let walk = |harness: &str, launcher_pids: &[u32], any_harness: bool| {
        classify_ancestor_anchor(20, launcher_pids, any_harness, &|pid| match pid {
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
    let under = |harness: &str, launcher_pids: &[u32]| walk(harness, launcher_pids, false);
    assert_eq!(under("kimi-code", &[]), AncestorKind::Shell);
    // T15876: for a provider key, any harness above a shell may own the key.
    for harness in ["kimi-code", "opencode serve --service"] {
        assert_eq!(walk(harness, &[], true), AncestorKind::Harness, "{harness}");
    }
    assert_eq!(walk("launchd", &[], true), AncestorKind::None);
    for harness in ["kimi-code", "opencode --standalone", "agy --resume x"] {
        assert_eq!(under(harness, &[20]), AncestorKind::Harness, "{harness}");
    }
    for server in ["opencode serve --service", "agy server run"] {
        assert_eq!(under(server, &[20]), AncestorKind::None, "{server}");
    }

    Ok(())
}

/// T15876: a caller Node may refuse is never answered natively.
#[test]
fn unproven_callers_fall_back_to_node() -> Result<(), Box<dyn std::error::Error>> {
    const CLAUDE: (&str, &str) = ("CLAUDE_CODE_SESSION_ID", "a");
    const OTHER: (&str, &str) = ("CLAUDE_CODE_SESSION_ID", "b");
    const TAB: (&str, &str) = ("TERM_SESSION_ID", "tab");
    const FRESH: &str = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
    const IDLE: &str = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-61 minutes')";

    let dir = tempfile::tempdir()?;
    let db_path = dir.path().join("cleo.db");
    let wt = Path::new("/w/T1");
    let conn = seed_migrated_project_db(&db_path)?;
    // One session `s` named `alpha`, seen at `seen`, with (key, kind, bound_by_provider) rows.
    let ask = |env: &[(&str, &str)], worktree: Option<&Path>, ancestor: AncestorKind| {
        resolve_session_readonly_with_hooks(
            &conn,
            std::time::SystemTime::now(),
            "",
            worktree,
            &|k| {
                env.iter()
                    .find(|(name, _)| *name == k)
                    .map(|(_, v)| (*v).to_owned())
            },
            &|_| ancestor,
        )
        .map(|session| session.bound_session_id)
        .map_err(|e| e.to_string())
    };
    let resolve = |seen: &str,
                   rows: &[(&str, &str, i64)],
                   env: &[(&str, &str)],
                   worktree: Option<&Path>,
                   ancestor: AncestorKind|
     -> Result<Result<Option<String>, String>, rusqlite::Error> {
        conn.execute_batch(&format!(
            "DELETE FROM main.session_terminal_bindings;
             DELETE FROM main.tasks_sessions;
             INSERT INTO main.tasks_sessions (id, status, grade_mode, agent_identifier, started_at)
             VALUES ('s', 'active', 0, 'alpha', {seen});"
        ))?;
        for (key, kind, by_provider) in rows {
            conn.execute(
                "INSERT INTO main.session_terminal_bindings VALUES (?1, 'test', ?2, 's', ?3)",
                rusqlite::params![key, kind, by_provider],
            )?;
        }
        Ok(ask(env, worktree, ancestor))
    };
    let own = ("env:CLAUDE_CODE_SESSION_ID=a", "provider", 1);
    let alpha = ("env:CLAUDE_CODE_SESSION_ID=a|agent:alpha", "agent", 1);
    let starter = ("env:CLAUDE_CODE_SESSION_ID=a|agent:starter", "agent", 1);
    let beta = ("env:CLAUDE_CODE_SESSION_ID=a|agent:beta", "agent", 1);
    let tree = ("worktree:/w/T1", "worktree", 1);
    let by_id = ("CLEO_SESSION_ID", "s");
    let program = (
        "harness:claude:9@Mon|env:CLAUDE_CODE_SESSION_ID=a",
        "harness",
        1,
    );
    let none = AncestorKind::None;

    // The owner, on every tier, also when idle for a direct binding.
    type Case<'a> = (
        &'a str,
        &'a str,
        &'a [(&'a str, &'a str, i64)],
        &'a [(&'a str, &'a str)],
        Option<&'a Path>,
        AncestorKind,
    );
    let accepted: &[Case<'_>] = &[
        (
            "agent key",
            IDLE,
            &[alpha],
            &[CLAUDE, ("CLEO_AGENT_ID", "alpha")],
            None,
            none,
        ),
        ("conversation", IDLE, &[own], &[CLAUDE], None, none),
        ("worktree", IDLE, &[own, tree], &[CLAUDE], Some(wt), none),
        ("bare worktree", FRESH, &[tree], &[], Some(wt), none),
        ("explicit id", IDLE, &[own], &[CLAUDE, by_id], None, none),
        (
            "explicit id, its program on record",
            IDLE,
            &[own, program],
            &[CLAUDE, by_id],
            None,
            AncestorKind::Harness,
        ),
        (
            "explicit id nobody ran yet",
            IDLE,
            &[],
            &[CLAUDE, by_id],
            None,
            AncestorKind::Harness,
        ),
        (
            "explicit id, plain script",
            IDLE,
            &[own],
            &[by_id],
            None,
            none,
        ),
        (
            "human tab",
            IDLE,
            &[("env:TERM_SESSION_ID=tab", "terminal", 0)],
            &[TAB],
            None,
            none,
        ),
    ];
    for (label, seen, rows, env, worktree, ancestor) in accepted {
        let got = resolve(seen, rows, env, *worktree, *ancestor)?;
        assert_eq!(got, Ok(Some("s".to_owned())), "{label}");
    }

    let refused: &[Case<'_>] = &[
        (
            "starter under another name",
            IDLE,
            &[starter],
            &[CLAUDE, ("CLEO_AGENT_ID", "starter")],
            None,
            none,
        ),
        (
            "crossed agent key",
            FRESH,
            &[beta],
            &[CLAUDE, ("CLEO_AGENT_ID", "beta")],
            None,
            none,
        ),
        (
            "other conversation, explicit id",
            FRESH,
            &[own],
            &[OTHER, by_id],
            None,
            none,
        ),
        (
            "other conversation, worktree",
            FRESH,
            &[own, tree],
            &[OTHER],
            Some(wt),
            none,
        ),
        (
            "other conversation, agent key only",
            FRESH,
            &[alpha, tree],
            &[OTHER],
            Some(wt),
            none,
        ),
        (
            "conversation proof row",
            FRESH,
            &[
                ("env:CLAUDE_CODE_SESSION_ID=a|session:s", "provider", 1),
                tree,
            ],
            &[OTHER],
            Some(wt),
            none,
        ),
        ("idle worktree", IDLE, &[tree], &[], Some(wt), none),
        (
            "idle agent tab",
            IDLE,
            &[("env:TERM_SESSION_ID=tab", "terminal", 1)],
            &[TAB],
            None,
            none,
        ),
        (
            "idle adopted key",
            IDLE,
            &[("env:CLAUDE_CODE_SESSION_ID=a", "provider", 0)],
            &[CLAUDE],
            None,
            none,
        ),
        (
            "maybe another harness",
            FRESH,
            &[own],
            &[CLAUDE],
            None,
            AncestorKind::Harness,
        ),
        (
            "unreadable ancestry",
            FRESH,
            &[own],
            &[CLAUDE],
            None,
            AncestorKind::Unverifiable,
        ),
        (
            "recorded process",
            FRESH,
            &[
                alpha,
                (
                    "harness:claude:9@Mon#agent=alpha|env:CLAUDE_CODE_SESSION_ID=a",
                    "harness",
                    1,
                ),
            ],
            &[CLAUDE, ("CLEO_AGENT_ID", "alpha")],
            None,
            none,
        ),
        (
            "explicit id, agent program without a conversation",
            FRESH,
            &[own, program],
            &[by_id],
            None,
            AncestorKind::Harness,
        ),
        (
            "explicit id and name without a conversation",
            FRESH,
            &[alpha],
            &[("CLEO_AGENT_ID", "alpha"), by_id],
            None,
            none,
        ),
        (
            "explicit id and name, own conversation, no program on record",
            FRESH,
            &[own, alpha],
            &[CLAUDE, ("CLEO_AGENT_ID", "alpha"), by_id],
            None,
            none,
        ),
        (
            "explicit id, conversation without a program on record",
            FRESH,
            &[own],
            &[CLAUDE, by_id],
            None,
            AncestorKind::Harness,
        ),
        (
            "explicit id, only a program on record",
            FRESH,
            &[("harness:claude:9@Mon|session:s", "harness", 1)],
            &[CLAUDE, by_id],
            None,
            none,
        ),
        (
            "configured threshold",
            FRESH,
            &[tree],
            &[("CLEO_UNOWNED_AFTER_MINUTES", "1")],
            Some(wt),
            none,
        ),
    ];
    for (label, seen, rows, env, worktree, ancestor) in refused {
        let got = resolve(seen, rows, env, *worktree, *ancestor)?;
        assert!(got.is_err(), "{label}: {got:?}");
    }

    // Only an earlier session that is still active disputes the conversation.
    for (started, status, disputed) in [
        ("2020-01-01T00:00:00.000Z", "active", true),
        ("2020-01-01T00:00:00.000Z", "ended", false),
        ("2999-01-01T00:00:00.000Z", "active", false),
    ] {
        // Seeds `s` and clears the rest, so the earlier holder goes in after it.
        assert_eq!(
            resolve(IDLE, &[own], &[CLAUDE], None, none)?,
            Ok(Some("s".to_owned()))
        );
        conn.execute(
            "INSERT INTO main.tasks_sessions (id, status, started_at) VALUES ('lead', ?1, ?2)",
            [status, started],
        )?;
        conn.execute(
            "INSERT INTO main.session_terminal_bindings
             VALUES ('env:CLAUDE_CODE_SESSION_ID=a|session:lead', 'test', 'provider', 'lead', 1)",
            [],
        )?;
        let got = ask(&[CLAUDE], None, none);
        assert_eq!(got.is_err(), disputed, "{started} {status}: {got:?}");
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

/// Seed a temporary `SQLite` store by executing the real Drizzle project
/// migration SQL files in `packages/core/migrations/drizzle-cleo-project`
/// (catches twin-table drift such as `main.tasks_schema_meta` vs `schema_meta`).
fn seed_real_drizzle_project_db(path: &Path) -> Result<Connection, Box<dyn std::error::Error>> {
    let conn = Connection::open(path)?;
    conn.execute_batch(
        "CREATE TABLE main.__drizzle_migrations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            hash TEXT NOT NULL,
            created_at NUMERIC,
            name TEXT,
            applied_at TEXT
        );",
    )?;
    let migrations_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../packages/core/migrations/drizzle-cleo-project");
    for (name, hash) in schema_versions::PROJECT_REQUIRED_MIGRATIONS {
        let sql_path = migrations_dir.join(name).join("migration.sql");
        let sql = std::fs::read_to_string(&sql_path)
            .map_err(|e| format!("failed to read migration {}: {e}", sql_path.display()))?;
        for stmt in sql.split("--> statement-breakpoint") {
            let trimmed = stmt.trim();
            if !trimmed.is_empty() {
                conn.execute_batch(trimmed).map_err(|e| {
                    format!(
                        "migration {name} failed on `{}`: {e}",
                        &trimmed[..trimmed.len().min(120)]
                    )
                })?;
            }
        }
        conn.execute(
            "INSERT INTO main.__drizzle_migrations (hash, created_at, name) VALUES (?1, 1, ?2)",
            rusqlite::params![hash, name],
        )?;
    }
    Ok(conn)
}

#[test]
fn session_status_covers_bound_active_ended_focus_caps_and_write_guards()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(cleo_dir.join("audit"))?;
    let db_path = cleo_dir.join("cleo.db");
    let now = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_798_156_800);

    let active_id = "ses_20261225060017_19ab4e";
    let ended_id = "ses_20261225050000_abcdef";
    let huge_id = "ses_20261225040000_123456";
    let legacy_id = "ses_20261225030000_654321";

    {
        let conn = seed_real_drizzle_project_db(&db_path)?;
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
             VALUES ('T1', 'live task', 'live body', 'pending', 'medium', 'work', 'feature', '2026-12-25T00:00:00.000Z', 0)",
            [],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version, pipeline_stage)
             VALUES ('T2', 'done task', 'done body', 'done', 'medium', 'work', 'feature', '2026-12-25T00:00:00.000Z', 0, 'contribution')",
            [],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_sessions (
                id, name, status, scope_json, started_at, notes_json, tasks_completed_json,
                tasks_created_json, agent_handle, scope_kind
             ) VALUES (
                ?1, 'active-sess', 'active', '{\"type\":\"global\"}', '2026-12-25T06:00:17.000Z',
                '[\"note-1\"]', '[]', '[]', 'worker-a', 'global'
             )",
            [active_id],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_sessions (
                id, name, status, scope_json, started_at, ended_at, notes_json
             ) VALUES (
                ?1, 'ended-sess', 'ended', '{\"type\":\"global\"}', '2026-12-25T05:00:00.000Z',
                '2026-12-25T05:30:00.000Z', '[]'
             )",
            [ended_id],
        )?;
        let big_debrief = format!("{{\"handoff\":{{\"note\":\"{}\"}}}}", "x".repeat(9500));
        conn.execute(
            "INSERT INTO main.tasks_sessions (
                id, name, status, scope_json, started_at, ended_at, debrief_json
             ) VALUES (
                ?1, 'huge-sess', 'ended', '{\"type\":\"global\"}', '2026-12-25T04:00:00.000Z',
                '2026-12-25T04:30:00.000Z', ?2
             )",
            rusqlite::params![huge_id, big_debrief],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_sessions (
                id, name, status, scope_json, started_at
             ) VALUES (
                ?1, 'legacy-sess', 'active', '{\"type\":\"global\"}', '2026-12-25T03:00:00.000Z'
             )",
            [legacy_id],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_audit_log (id, action, task_id, session_id, operation, success) VALUES
             ('a1', 'task_created', 'T1', ?1, NULL, NULL),
             ('a2', 'task_created', 'T1', ?1, NULL, NULL),
             ('a3', 'task_completed', 'T2', ?1, NULL, NULL),
             ('a4', 'task_updated', 'T1', ?1, NULL, NULL),
             ('a5', 'task_updated', 'T1', ?1, NULL, NULL),
             ('a6', 'task_created', 'T2', ?1, 'add', NULL),
             ('a7', 'task_updated', 'T1', ?1, NULL, 1),
             ('a8', 'task_updated', 'T2', ?2, NULL, NULL)",
            [active_id, ended_id],
        )?;
        // Per-session focus in main.tasks_schema_meta (T12535 twin table):
        // active_id points to live T1; ended_id points to stale done T2.
        conn.execute(
            "INSERT INTO main.tasks_schema_meta (key, value) VALUES (?1, '{\"currentTask\":\"T1\",\"sessionNotes\":[]}')",
            [format!("focus_state:{active_id}")],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_schema_meta (key, value) VALUES (?1, '{\"currentTask\":\"T2\",\"sessionNotes\":[]}')",
            [format!("focus_state:{ended_id}")],
        )?;
        // Legacy global focus points to live T1 (triggers adoption fallback for legacy_id).
        conn.execute(
            "INSERT INTO main.tasks_schema_meta (key, value) VALUES ('focus_state', '{\"currentTask\":\"T1\"}')",
            [],
        )?;
        // Provider binding to active_id (`bound_by_provider = 1`) for recordHarness guard check.
        conn.execute(
            "INSERT INTO main.session_terminal_bindings (binding_key, key_source, key_kind, session_id, bound_by_provider)
             VALUES ('env:CLAUDE_CODE_SESSION_ID=prov-1', 'CLAUDE_CODE_SESSION_ID', 'provider', ?1, 1)",
            [active_id],
        )?;
    }

    std::fs::write(
        cleo_dir.join(format!("audit/session-override-count.{active_id}.json")),
        r#"{"sessionId":"ses_20261225060017_19ab4e","count":3}"#,
    )?;

    let store = ProjectStore::open_readonly(&db_path)?;

    // 1. Bound active session via CLEO_SESSION_ID.
    let active_res = execute_session_status_with_hooks(
        &store,
        &SessionStatusRequest {
            explicit_session_id: None,
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            project_root: dir.path(),
            caller_worktree_root: None,
        },
        now,
        &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
        &|_| AncestorKind::None,
    )?;
    assert_eq!(active_res.exit_code, 0);
    let parsed = OrderedJson::parse(&active_res.stdout)?;
    assert_eq!(
        extract_by_json_pointer(&parsed, "/data/session/hasActiveSession"),
        Some(&OrderedJson::Bool(true))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed, "/data/session/bindingSource"),
        Some(&OrderedJson::string("env"))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed, "/data/session/taskWork/currentTask"),
        Some(&OrderedJson::string("T1"))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed, "/data/session/overrideCount"),
        Some(&OrderedJson::uint(3))
    );
    let stats =
        extract_by_json_pointer(&parsed, "/data/session/session/stats").ok_or("missing stats")?;
    assert_eq!(stats.get("tasksCreated"), Some(&OrderedJson::uint(1)));
    assert_eq!(stats.get("tasksCompleted"), Some(&OrderedJson::uint(1)));
    assert_eq!(stats.get("tasksUpdated"), Some(&OrderedJson::uint(2)));
    assert_eq!(
        stats.get("taskCountCoverage"),
        Some(&OrderedJson::string("lower-bound"))
    );
    // Empty arrays are omitted (matching safeParseJsonArray); non-empty notes stay.
    assert_eq!(
        extract_by_json_pointer(&parsed, "/data/session/session/tasksCompleted"),
        None
    );
    assert_eq!(
        extract_by_json_pointer(&parsed, "/data/session/session/notes/0"),
        Some(&OrderedJson::string("note-1"))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed, "/meta/sessionId"),
        Some(&OrderedJson::string(active_id))
    );

    // A conflicting conversation must never receive the active session's status.
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: None,
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| match k {
                "CLEO_SESSION_ID" => Some(active_id.to_owned()),
                "CLAUDE_CODE_SESSION_ID" => Some("different".to_owned()),
                _ => None,
            },
            &|_| AncestorKind::None,
        ),
        Err(StoreError::Unsupported("caller-identity-check"))
    ));

    // 2. Explicit --session on ended row with stale focus pointer (T2 is done).
    let ended_res = execute_session_status_with_hooks(
        &store,
        &SessionStatusRequest {
            explicit_session_id: Some(ended_id),
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            project_root: dir.path(),
            caller_worktree_root: None,
        },
        now,
        &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
        &|_| AncestorKind::None,
    )?;
    let parsed_ended = OrderedJson::parse(&ended_res.stdout)?;
    assert_eq!(
        extract_by_json_pointer(&parsed_ended, "/data/session/hasActiveSession"),
        Some(&OrderedJson::Bool(false))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_ended, "/data/session/callerSessionId"),
        Some(&OrderedJson::string(active_id))
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_ended, "/data/session/bindingSource"),
        None
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_ended, "/data/session/taskWork/currentTask"),
        Some(&OrderedJson::Null)
    );
    assert_eq!(
        extract_by_json_pointer(&parsed_ended, "/data/session/staleFocus/status"),
        Some(&OrderedJson::string("done"))
    );

    let journal = cleo_dir.join("session-journals");
    std::fs::create_dir(&journal)?;
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: Some(ended_id),
                full: true,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
            &|_| AncestorKind::None,
        ),
        Err(StoreError::Unsupported("session-end-memory"))
    ));
    std::fs::remove_dir(journal)?;

    // 3. Oversized (> 8192 B) session falls back on default, succeeds with --full and --field.
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: Some(huge_id),
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
            &|_| AncestorKind::None,
        ),
        Err(StoreError::Unsupported("envelope-byte-cap"))
    ));
    let full_huge = execute_session_status_with_hooks(
        &store,
        &SessionStatusRequest {
            explicit_session_id: Some(huge_id),
            full: true,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            project_root: dir.path(),
            caller_worktree_root: None,
        },
        now,
        &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
        &|_| AncestorKind::None,
    )?;
    assert!(full_huge.stdout.len() > 9500);
    let field_huge = execute_session_status_with_hooks(
        &store,
        &SessionStatusRequest {
            explicit_session_id: Some(huge_id),
            full: false,
            field_pointer: Some("/data/session/session/id"),
            project_root_display: Some("~/fixture"),
            project_root: dir.path(),
            caller_worktree_root: None,
        },
        now,
        &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
        &|_| AncestorKind::None,
    )?;
    assert_eq!(field_huge.stdout, format!("{huge_id}\n"));

    // 4. Legacy focus adoption guard: legacy_id has no focus_state:<id> and legacy focus points to live T1.
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: None,
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| (k == "CLEO_SESSION_ID").then(|| legacy_id.to_owned()),
            &|_| AncestorKind::None,
        ),
        Err(StoreError::Unsupported("legacy-focus-adopt-write"))
    ));

    // 5. Unbound, missing, invalid (including multi-byte UTF-8), and harness-record-write-check fall back cleanly.
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: None,
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|_| None,
            &|_| AncestorKind::None,
        ),
        Err(StoreError::Unsupported("unbound-session"))
    ));
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: Some("bad"),
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
            &|_| AncestorKind::None,
        ),
        Err(StoreError::Unsupported("invalid-session-id"))
    ));
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: Some("ses_1234567890123é_abcde"),
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
            &|_| AncestorKind::None,
        ),
        Err(StoreError::Unsupported("invalid-session-id"))
    ));
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: Some("ses_20261225099999_000000"),
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| (k == "CLEO_SESSION_ID").then(|| active_id.to_owned()),
            &|_| AncestorKind::None,
        ),
        Err(StoreError::Unsupported("session-not-found"))
    ));
    assert!(matches!(
        execute_session_status_with_hooks(
            &store,
            &SessionStatusRequest {
                explicit_session_id: None,
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| (k == "CLAUDE_CODE_SESSION_ID").then(|| "prov-1".to_owned()),
            &|_| AncestorKind::Harness,
        ),
        Err(StoreError::Unsupported("provider-harness-check"))
    ));

    Ok(())
}

#[test]
fn session_status_falls_back_on_bare_schema_meta_drain_surrogates_and_unsafe_js_numbers()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(cleo_dir.join("audit"))?;
    let db_path = cleo_dir.join("cleo.db");
    let now = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_798_156_800);

    let clean_id = "ses_20261225060001_aaaaaa";
    let surr_notes_id = "ses_20261225060002_bbbbbb";
    let surr_stats_id = "ses_20261225060003_cccccc";
    let surr_focus_id = "ses_20261225060004_dddddd";
    let float_stats_id = "ses_20261225060005_eeeeee";
    let negzero_stats_id = "ses_20261225060006_ffffff";
    let big_int_stats_id = "ses_20261225060007_111111";
    let null_scope_id = "ses_20261225060008_222222";
    let bad_override_id = "ses_20261225060009_333333";
    let int_key_scope_id = "ses_20261225060010_444444";
    let int_key_notes_id = "ses_20261225060011_555555";
    let int_key_focus_id = "ses_20261225060012_666666";
    let non_str_focus_id = "ses_20261225060013_777777";

    {
        let conn = seed_real_drizzle_project_db(&db_path)?;
        let insert_sess = |id: &str, scope: &str, notes: &str, stats: Option<&str>| {
            conn.execute(
                "INSERT INTO main.tasks_sessions (
                    id, name, status, scope_json, started_at, notes_json, stats_json
                 ) VALUES (?1, ?1, 'active', ?2, '2026-12-25T06:00:00.000Z', ?3, ?4)",
                rusqlite::params![id, scope, notes, stats],
            )
        };
        insert_sess(clean_id, r#"{"type":"global"}"#, "[]", None)?;
        insert_sess(
            surr_notes_id,
            r#"{"type":"global"}"#,
            r#"["lone-\ud83d"]"#,
            None,
        )?;
        insert_sess(
            surr_stats_id,
            r#"{"type":"global"}"#,
            "[]",
            Some(r#"{"tag":"\udc00"}"#),
        )?;
        insert_sess(surr_focus_id, r#"{"type":"global"}"#, "[]", None)?;
        insert_sess(
            float_stats_id,
            r#"{"type":"global"}"#,
            "[]",
            Some(r#"{"ratio":0.000001}"#),
        )?;
        insert_sess(
            negzero_stats_id,
            r#"{"type":"global"}"#,
            "[]",
            Some(r#"{"z":-0}"#),
        )?;
        insert_sess(
            big_int_stats_id,
            r#"{"type":"global"}"#,
            "[]",
            Some(r#"{"big":9007199254740992}"#),
        )?;
        insert_sess(null_scope_id, "null", "[]", None)?;
        insert_sess(bad_override_id, r#"{"type":"global"}"#, "[]", None)?;
        insert_sess(
            int_key_scope_id,
            r#"{"type":"global","10":"x","2":"y"}"#,
            "[]",
            None,
        )?;
        insert_sess(
            int_key_notes_id,
            r#"{"type":"global"}"#,
            r#"[{"b":1,"7":2}]"#,
            None,
        )?;
        insert_sess(int_key_focus_id, r#"{"type":"global"}"#, "[]", None)?;
        insert_sess(non_str_focus_id, r#"{"type":"global"}"#, "[]", None)?;

        conn.execute(
            "INSERT INTO main.tasks_schema_meta (key, value) VALUES (?1, ?2)",
            rusqlite::params![
                format!("focus_state:{surr_focus_id}"),
                r#"{"currentTask":null,"sessionNotes":["\ud83d"]}"#
            ],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_schema_meta (key, value) VALUES (?1, ?2)",
            rusqlite::params![
                format!("focus_state:{int_key_focus_id}"),
                r#"{"currentTask":"T1","10":1,"2":2}"#
            ],
        )?;
        conn.execute(
            "INSERT INTO main.tasks_schema_meta (key, value) VALUES (?1, ?2)",
            rusqlite::params![
                format!("focus_state:{non_str_focus_id}"),
                r#"{"currentTask":5}"#
            ],
        )?;
    }

    std::fs::write(
        cleo_dir.join(format!(
            "audit/session-override-count.{bad_override_id}.json"
        )),
        r#"{"sessionId":"\ud83d","count":1}"#,
    )?;

    let run_for = |store: &ProjectStore, sid: &str| {
        execute_session_status_with_hooks(
            store,
            &SessionStatusRequest {
                explicit_session_id: None,
                full: false,
                field_pointer: None,
                project_root_display: Some("~/fixture"),
                project_root: dir.path(),
                caller_worktree_root: None,
            },
            now,
            &|k| (k == "CLEO_SESSION_ID").then(|| sid.to_owned()),
            &|_| AncestorKind::None,
        )
    };

    {
        let store = ProjectStore::open_readonly(&db_path)?;
        assert!(run_for(&store, clean_id).is_ok());
        assert!(matches!(
            run_for(&store, surr_notes_id),
            Err(StoreError::Unsupported("json-parse-fallback"))
        ));
        assert!(matches!(
            run_for(&store, surr_stats_id),
            Err(StoreError::Unsupported("json-parse-fallback"))
        ));
        assert!(matches!(
            run_for(&store, surr_focus_id),
            Err(StoreError::Unsupported("json-parse-fallback"))
        ));
        assert!(matches!(
            run_for(&store, float_stats_id),
            Err(StoreError::Unsupported("non-safe-js-number"))
        ));
        assert!(matches!(
            run_for(&store, negzero_stats_id),
            Err(StoreError::Unsupported("non-safe-js-number"))
        ));
        assert!(matches!(
            run_for(&store, big_int_stats_id),
            Err(StoreError::Unsupported("non-safe-js-number"))
        ));
        assert!(matches!(
            run_for(&store, null_scope_id),
            Err(StoreError::Unsupported("null-scope-json"))
        ));
        assert!(matches!(
            run_for(&store, bad_override_id),
            Err(StoreError::Unsupported("json-parse-fallback"))
        ));
        assert!(matches!(
            run_for(&store, int_key_scope_id),
            Err(StoreError::Unsupported("js-array-index-object-key"))
        ));
        assert!(matches!(
            run_for(&store, int_key_notes_id),
            Err(StoreError::Unsupported("js-array-index-object-key"))
        ));
        assert!(matches!(
            run_for(&store, int_key_focus_id),
            Err(StoreError::Unsupported("js-array-index-object-key"))
        ));
        assert!(matches!(
            run_for(&store, non_str_focus_id),
            Err(StoreError::Unsupported("non-string-focus-current-task"))
        ));
        assert!(matches!(
            execute_session_status_with_hooks(
                &store,
                &SessionStatusRequest {
                    explicit_session_id: None,
                    full: false,
                    field_pointer: Some(""),
                    project_root_display: Some("~/fixture"),
                    project_root: dir.path(),
                    caller_worktree_root: None,
                },
                now,
                &|k| (k == "CLEO_SESSION_ID").then(|| clean_id.to_owned()),
                &|_| AncestorKind::None,
            ),
            Err(StoreError::Unsupported("non-pointer-field"))
        ));
        assert!(matches!(
            execute_show_with_env(
                &store,
                &ShowRequest {
                    raw_task_id: "T1",
                    full: false,
                    field_pointer: Some(""),
                    project_root_display: Some("~/fixture"),
                    cleo_dir: &cleo_dir,
                    caller_worktree_root: None,
                },
                |_| None,
            ),
            Err(StoreError::Unsupported("legacy-field-name"))
        ));
    }

    // Non-carried `backfill:*` rows in bare main.schema_meta (seeded by legacy migrations)
    // do NOT force fallback; only uncollapsed carried rows do.
    {
        let conn = Connection::open(&db_path)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS main.schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
             INSERT INTO main.schema_meta (key, value) VALUES ('backfill:t877', '1');",
        )?;
    }
    let store_backfill = ProjectStore::open_readonly(&db_path)?;
    assert!(run_for(&store_backfill, clean_id).is_ok());

    // Uncollapsed carried row in bare main.schema_meta forces fallback so Node collapses it.
    {
        let conn = Connection::open(&db_path)?;
        conn.execute(
            "INSERT INTO main.schema_meta (key, value) VALUES ('focus_state', '{\"currentTask\":\"T1\"}')",
            [],
        )?;
    }
    let store_after = ProjectStore::open_readonly(&db_path)?;
    assert!(matches!(
        run_for(&store_after, clean_id),
        Err(StoreError::Unsupported("legacy-schema-meta-drain"))
    ));

    Ok(())
}
