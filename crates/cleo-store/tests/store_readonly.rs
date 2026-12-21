// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Integration tests for `cleo-store` read-only enforcement, Drizzle migration
//! schema-version gating, ordered JSON pointer extraction, and `cleo show`.

use cleo_store::ordered_json::{OrderedJson, extract_by_json_pointer, serialize_pointer_value};
use cleo_store::show::{
    ShowRequest, execute_show_with_env, execute_show_with_hooks, normalize_task_id,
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
            lease_expires_at TEXT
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
fn falls_back_when_github_run_id_or_terminal_key_env_is_set()
-> Result<(), Box<dyn std::error::Error>> {
    let dir = tempfile::tempdir()?;
    let cleo_dir = dir.path().join(".cleo");
    std::fs::create_dir_all(&cleo_dir)?;
    let db_path = cleo_dir.join("cleo.db");
    {
        let conn = seed_migrated_project_db(&db_path)?;
        conn.execute(
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
             VALUES ('T1', 'CI env test', '', 'pending', 'medium', 'work', 'feature', '2026-12-21T00:00:00.000Z', 0)",
            [],
        )?;
    }
    let store = ProjectStore::open_readonly(&db_path)?;
    let req = ShowRequest {
        raw_task_id: "T1",
        full: false,
        field_pointer: None,
        project_root_display: Some("~/fixture"),
        cleo_dir: &cleo_dir,
    };

    // Node's terminal-identity.ts binds GITHUB_RUN_ID as a terminal key; native must fall back.
    let gh_err = execute_show_with_env(&store, &req, |k| {
        (k == "GITHUB_RUN_ID").then(|| "156859100814".to_owned())
    })
    .err();
    assert!(matches!(
        gh_err,
        Some(StoreError::Unsupported("terminal-key-env-present"))
    ));

    // CLEO_AGENT_ID also triggers fallback.
    let agent_err = execute_show_with_env(&store, &req, |k| {
        (k == "CLEO_AGENT_ID").then(|| "agent-1".to_owned())
    })
    .err();
    assert!(matches!(
        agent_err,
        Some(StoreError::Unsupported("agent-id-present"))
    ));

    // With terminal-key env vars cleared, the exact same store answers natively.
    let ok = execute_show_with_env(&store, &req, |_| None)?;
    assert_eq!(ok.exit_code, 0);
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
            "INSERT INTO main.tasks_tasks (id, title, description, status, priority, role, scope, created_at, position_version)
             VALUES ('T2', 'Archived task', '', 'archived', 'medium', 'work', 'feature', '2026-01-01T00:00:00.000Z', 0)",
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

    let missing = execute_show_with_env(
        &store,
        &ShowRequest {
            raw_task_id: "T999",
            full: false,
            field_pointer: None,
            project_root_display: Some("~/fixture"),
            cleo_dir: &cleo_dir,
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
