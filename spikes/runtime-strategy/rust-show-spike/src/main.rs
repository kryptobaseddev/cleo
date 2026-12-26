//! T15379 bounded spike: native Rust `show`, `find`, `--version`, and `store-bench`
//! over `rusqlite` (bundled SQLite) on an isolated or read-only copy of `cleo.db`.
//!
//! Safety: `show` and `find` ALWAYS open SQLite with `SQLITE_OPEN_READ_ONLY` +
//! `PRAGMA query_only = ON`. `store-bench` refuses to run unless the path is
//! inside `/tmp/` or `TMPDIR` so it can never touch a live `.cleo/cleo.db`.

use rusqlite::{Connection, OpenFlags, params};
use serde::Serialize;
use std::env;
use std::process::ExitCode;
use std::time::Instant;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskRow {
    id: String,
    title: String,
    description: Option<String>,
    status: String,
    priority: String,
    #[serde(rename = "type")]
    task_type: Option<String>,
    parent_id: Option<String>,
    size: Option<String>,
    created_at: String,
    updated_at: Option<String>,
    pipeline_stage: Option<String>,
    acceptance: Vec<String>,
    depends: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FindHit {
    id: String,
    title: String,
    status: String,
    priority: String,
    #[serde(rename = "type")]
    task_type: Option<String>,
    parent_id: Option<String>,
}

#[derive(Serialize)]
struct Meta {
    operation: &'static str,
    runtime: &'static str,
    duration_ms: f64,
}

#[derive(Serialize)]
struct Envelope<T: Serialize> {
    success: bool,
    data: T,
    meta: Meta,
}

fn open_readonly(db_path: &str) -> rusqlite::Result<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let conn = Connection::open_with_flags(db_path, flags)?;
    conn.execute_batch("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000;")?;
    Ok(conn)
}

fn cmd_version(t0: Instant) -> ExitCode {
    #[derive(Serialize)]
    struct VersionData {
        version: &'static str,
        sqlite: &'static str,
    }
    let env_out = Envelope {
        success: true,
        data: VersionData {
            version: "2026.12.14-rust-spike",
            sqlite: rusqlite::version(),
        },
        meta: Meta {
            operation: "cli.version",
            runtime: "rust-rusqlite",
            duration_ms: t0.elapsed().as_secs_f64() * 1000.0,
        },
    };
    match serde_json::to_string(&env_out) {
        Ok(s) => {
            println!("{s}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("serialize error: {e}");
            ExitCode::FAILURE
        }
    }
}

fn cmd_show(db_path: &str, task_id: &str, t0: Instant) -> ExitCode {
    let conn = match open_readonly(db_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("open error: {e}");
            return ExitCode::FAILURE;
        }
    };

    let row_res = conn.query_row(
        "SELECT id, title, description, status, priority, type, parent_id, size, \
         created_at, updated_at, pipeline_stage, acceptance_json \
         FROM tasks_tasks WHERE id = ?1",
        params![task_id],
        |r| {
            let acc_json: Option<String> = r.get(11)?;
            let acceptance: Vec<String> = acc_json
                .as_deref()
                .and_then(|s| serde_json::from_str(s).ok())
                .unwrap_or_default();
            Ok(TaskRow {
                id: r.get(0)?,
                title: r.get(1)?,
                description: r.get(2)?,
                status: r.get(3)?,
                priority: r.get(4)?,
                task_type: r.get(5)?,
                parent_id: r.get(6)?,
                size: r.get(7)?,
                created_at: r.get(8)?,
                updated_at: r.get(9)?,
                pipeline_stage: r.get(10)?,
                acceptance,
                depends: Vec::new(),
            })
        },
    );

    let mut task = match row_res {
        Ok(t) => t,
        Err(e) => {
            eprintln!("query error for {task_id}: {e}");
            return ExitCode::from(4);
        }
    };

    if let Ok(mut stmt) =
        conn.prepare("SELECT depends_on FROM tasks_task_dependencies WHERE task_id = ?1")
        && let Ok(rows) = stmt.query_map(params![task_id], |r| r.get::<_, String>(0))
    {
        task.depends = rows.filter_map(Result::ok).collect();
    }

    let mut ac_rows = Vec::new();
    if let Ok(mut stmt) = conn.prepare(
        "SELECT id, ordinal, text FROM tasks_task_acceptance_criteria \
         WHERE task_id = ?1 ORDER BY ordinal ASC",
    ) && let Ok(rows) = stmt.query_map(params![task_id], |r| {
        Ok(serde_json::json!({
            "id": r.get::<_, String>(0)?,
            "ordinal": r.get::<_, i64>(1)?,
            "text": r.get::<_, String>(2)?,
        }))
    }) {
        ac_rows = rows.filter_map(Result::ok).collect();
    }

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct ShowData {
        task: TaskRow,
        ac_rows: Vec<serde_json::Value>,
    }

    let out = Envelope {
        success: true,
        data: ShowData { task, ac_rows },
        meta: Meta {
            operation: "tasks.show",
            runtime: "rust-rusqlite",
            duration_ms: t0.elapsed().as_secs_f64() * 1000.0,
        },
    };
    match serde_json::to_string(&out) {
        Ok(s) => {
            println!("{s}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("serialize error: {e}");
            ExitCode::FAILURE
        }
    }
}

fn cmd_find(db_path: &str, query: &str, limit: i64, t0: Instant) -> ExitCode {
    let conn = match open_readonly(db_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("open error: {e}");
            return ExitCode::FAILURE;
        }
    };
    let pattern = format!("%{}%", query.to_lowercase());
    let mut stmt = match conn.prepare(
        "SELECT id, title, status, priority, type, parent_id \
         FROM tasks_tasks \
         WHERE status != 'archived' \
           AND (lower(title) LIKE ?1 OR lower(COALESCE(description, '')) LIKE ?1 OR lower(COALESCE(labels_json, '')) LIKE ?1) \
         ORDER BY updated_at DESC, id ASC LIMIT ?2",
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("prepare error: {e}");
            return ExitCode::FAILURE;
        }
    };
    let rows = match stmt.query_map(params![pattern, limit], |r| {
        Ok(FindHit {
            id: r.get(0)?,
            title: r.get(1)?,
            status: r.get(2)?,
            priority: r.get(3)?,
            task_type: r.get(4)?,
            parent_id: r.get(5)?,
        })
    }) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("query error: {e}");
            return ExitCode::FAILURE;
        }
    };
    let results: Vec<FindHit> = rows.filter_map(Result::ok).collect();
    let count = results.len();
    #[derive(Serialize)]
    struct FindData {
        results: Vec<FindHit>,
        returned: usize,
    }
    let out = Envelope {
        success: true,
        data: FindData {
            results,
            returned: count,
        },
        meta: Meta {
            operation: "tasks.find",
            runtime: "rust-rusqlite",
            duration_ms: t0.elapsed().as_secs_f64() * 1000.0,
        },
    };
    match serde_json::to_string(&out) {
        Ok(s) => {
            println!("{s}");
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("serialize error: {e}");
            ExitCode::FAILURE
        }
    }
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((sorted.len() as f64 - 1.0) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn cmd_store_bench(db_path: &str, iters: usize) -> ExitCode {
    if !db_path.starts_with("/tmp/") && !db_path.starts_with("/private/tmp/") {
        eprintln!("SAFETY REFUSAL: store-bench only writes inside /tmp/: got {db_path}");
        return ExitCode::from(2);
    }

    let mut open_ms = Vec::with_capacity(iters);
    let mut read_ms = Vec::with_capacity(iters);
    let mut write_ms = Vec::with_capacity(iters);

    for _ in 0..iters {
        let t = Instant::now();
        let conn = match Connection::open(db_path) {
            Ok(c) => c,
            Err(e) => {
                eprintln!("open error: {e}");
                return ExitCode::FAILURE;
            }
        };
        if let Err(e) = conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        ) {
            eprintln!("pragma error: {e}");
            return ExitCode::FAILURE;
        }
        open_ms.push(t.elapsed().as_secs_f64() * 1000.0);
        drop(conn);
    }

    let conn = match Connection::open(db_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("open error: {e}");
            return ExitCode::FAILURE;
        }
    };
    if let Err(e) = conn.execute_batch(
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    ) {
        eprintln!("pragma error: {e}");
        return ExitCode::FAILURE;
    }

    // Check extension loading capability (compare with Bun macOS SQLITE_OMIT_LOAD_EXTENSION)
    let ext_loading_supported = unsafe { conn.load_extension_enable().is_ok() };
    let _ = unsafe { conn.load_extension_disable() };

    let mut read_stmt =
        match conn.prepare("SELECT id, title, status, priority FROM tasks_tasks WHERE id = ?1") {
            Ok(s) => s,
            Err(e) => {
                eprintln!("prepare read error: {e}");
                return ExitCode::FAILURE;
            }
        };
    for _ in 0..iters {
        let t = Instant::now();
        let _: String = match read_stmt.query_row(params!["T003"], |r| r.get(1)) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("read error: {e}");
                return ExitCode::FAILURE;
            }
        };
        read_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }

    for i in 0..iters {
        let tid = format!("T99{i:04}");
        let uid = format!("00000000-0000-4000-8000-{i:012}");
        let t = Instant::now();
        let res: rusqlite::Result<()> = (|| {
            conn.execute_batch("BEGIN IMMEDIATE;")?;
            conn.execute(
                "INSERT INTO tasks_tasks (id, title, description, status, priority, type, role, scope, parent_id, size, position, labels_json, notes_json, acceptance_json, files_json, pipeline_stage, created_at, updated_at, uid) \
                 VALUES (?1, 'Bench write task', 'Disposable write', 'pending', 'medium', 'task', 'work', 'feature', 'T002', 'small', 999, '[]', '[]', '[\"AC1\"]', '[]', 'implementation', '2026-12-21T08:00:00.000Z', '2026-12-21T08:00:00.000Z', ?2)",
                params![tid, uid],
            )?;
            conn.execute(
                "UPDATE tasks_tasks SET title = 'Bench write task updated' WHERE id = ?1",
                params![tid],
            )?;
            conn.execute("DELETE FROM tasks_tasks WHERE id = ?1", params![tid])?;
            conn.execute_batch("COMMIT;")?;
            Ok(())
        })();
        if let Err(e) = res {
            let _ = conn.execute_batch("ROLLBACK;");
            eprintln!("write error: {e}");
            return ExitCode::FAILURE;
        }
        write_ms.push(t.elapsed().as_secs_f64() * 1000.0);
    }

    open_ms.sort_by(f64::total_cmp);
    read_ms.sort_by(f64::total_cmp);
    write_ms.sort_by(f64::total_cmp);

    let out = serde_json::json!({
        "driver": "rust-rusqlite-bundled",
        "sqliteVersion": rusqlite::version(),
        "extensionLoadingSupported": ext_loading_supported,
        "iters": iters,
        "openMs": { "p50": percentile(&open_ms, 0.50), "p95": percentile(&open_ms, 0.95) },
        "readMs": { "p50": percentile(&read_ms, 0.50), "p95": percentile(&read_ms, 0.95) },
        "writeTxnMs": { "p50": percentile(&write_ms, 0.50), "p95": percentile(&write_ms, 0.95) }
    });
    println!("{out}");
    ExitCode::SUCCESS
}

fn main() -> ExitCode {
    let t0 = Instant::now();
    let args: Vec<String> = env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("--version") => cmd_version(t0),
        Some("show") if args.len() >= 3 => cmd_show(&args[1], &args[2], t0),
        Some("find") if args.len() >= 3 => {
            let limit = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(20);
            cmd_find(&args[1], &args[2], limit, t0)
        }
        Some("store-bench") if args.len() >= 2 => {
            let iters = args.get(2).and_then(|s| s.parse().ok()).unwrap_or(50);
            cmd_store_bench(&args[1], iters)
        }
        _ => {
            eprintln!(
                "usage: cleo-rust-show-spike --version | show <db> <id> | find <db> <query> [limit] | store-bench <tmp-db> [iters]"
            );
            ExitCode::from(2)
        }
    }
}
