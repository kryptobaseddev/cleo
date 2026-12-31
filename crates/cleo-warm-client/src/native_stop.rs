// SPDX-License-Identifier: MIT
// Copyright (c) 2026 kryptobaseddev
//
//! Native no-goal Stop fast path (`cleo hook stop [--provider <p>]`, T15742).
//!
//! Decides no-goal Stops with pure `stat` calls before starting Node, mirroring
//! `hasGoalWorkspace`, `stopInsideCleoProject`, `askEnforce`, and detached
//! `refreshCheckpoint` in `packages/cleo/src/cli/stop-dispatch-entry.ts`:
//!
//! 1. Any goal workspace present (`.opencode/goals`, `.cleo/goals`, or
//!    `.cleo/goal-store.json` below realpath-normalized `HOME`, bounded by the
//!    nearest `.cleo` or `.git`) falls through to Node unchanged with the
//!    exact buffered stdin payload.
//! 2. Any Stop whose final assistant text could trigger `classifyOwnerAsk`
//!    (`?` or a written-decision cue, unless skipped by `CLEO_ASK_ENFORCE=off`,
//!    `stop_hook_active`, `loop_count >= 1`, or Codex outside a CLEO project)
//!    falls through to Node unchanged with the exact buffered stdin payload.
//! 3. Any Stop over 1 MiB, and any stdin that breaks off, is Node's to decide (T16789).
//! 4. Otherwise, exits `0` natively without starting Node (firing a detached
//!    `--refresh-lead-checkpoint` child only when `CLEO_AGENT_ROLE=lead` or an
//!    active bound session candidate exists in `.cleo/cleo.db`).

use cleo_store::project::resolve_project_paths;
use cleo_store::session::{AncestorKind, has_bound_active_session_candidate_with_ancestor};
use cleo_store::{ProjectStore, StoreError, utc_rfc3339_millis};
use serde_json::Value;
use std::io::{IsTerminal, Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, Instant};

/// Matches `MAX_STDIN_BYTES` in `packages/cleo/src/cli/hook-entry.ts`.
const MAX_STDIN_BYTES: usize = 1024 * 1024;
/// Most of an oversized Stop handed to Node. Matches `MAX_STOP_BYTES` in `hook-entry.ts`.
const MAX_STOP_BYTES: usize = 16 * 1024 * 1024;
/// Longest wait for the rest of an oversized Stop. Matches `STOP_REST_MS` in `hook-entry.ts`.
const STOP_REST_LIMIT: Duration = Duration::from_secs(2);
/// Matches `TRANSCRIPT_TAIL_BYTES` in `packages/cleo/src/cli/ask-enforce-entry.ts`.
const TRANSCRIPT_TAIL_BYTES: u64 = 256 * 1024;

/// Conservative lowercase substring superset of every `WRITTEN_DECISION` pattern
/// in `packages/core/src/harness/ask-enforce.ts` (plus `?` for `prose-question`).
/// Any match falls through to Node so JS runs the exact classifier and opt-out rules.
const ASK_ENFORCE_CUES: [&str; 11] = [
    "?",
    "let me know",
    "tell me",
    "please",
    "awaiting",
    "waiting",
    "your call",
    "decision",
    "need your",
    "needs your",
    "reply with",
];

/// Supported providers for `cleo hook stop` (`STOP_DISPATCH_PROVIDERS`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopProvider {
    ClaudeCode,
    Codex,
    Kimi,
}

impl StopProvider {
    fn from_str(raw: &str) -> Option<Self> {
        match raw {
            "claude-code" => Some(Self::ClaudeCode),
            "codex" => Some(Self::Codex),
            "kimi" => Some(Self::Kimi),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::ClaudeCode => "claude-code",
            Self::Codex => "codex",
            Self::Kimi => "kimi",
        }
    }
}

/// Outcome of attempting the native no-goal Stop fast path.
pub enum StopOutcome {
    /// Not a supported `hook stop` invocation; stdin was not touched.
    NotStop,
    /// Handled completely in Rust without starting Node (exit code).
    Handled(u8),
    /// Must fall through to Node with these exact buffered stdin bytes.
    Fallback(Vec<u8>),
}

/// Workspace probe result mirroring `hasGoalWorkspace` and `stopInsideCleoProject`.
#[derive(Debug, PartialEq, Eq)]
struct StopWorkspace {
    has_goal_workspace: bool,
    inside_cleo_project: bool,
    cleo_project_root: Option<PathBuf>,
}

/// Parse `cleo hook stop [--provider claude-code|codex|kimi]` strictly.
/// Returns `None` (without reading stdin) on `--help`, `-h`,
/// `--refresh-lead-checkpoint`, unknown flags, duplicate `--provider`, or
/// unknown providers so Node handles them unchanged.
pub fn parse_native_stop_args(args: &[String]) -> Option<StopProvider> {
    if args.first()?.as_str() != "hook" || args.get(1)?.as_str() != "stop" {
        return None;
    }
    let mut provider: Option<StopProvider> = None;
    let mut idx = 2;
    while idx < args.len() {
        let arg = args[idx].as_str();
        if arg == "--provider" {
            if provider.is_some() {
                return None;
            }
            let val = args.get(idx + 1)?.as_str();
            provider = Some(StopProvider::from_str(val)?);
            idx += 2;
        } else if let Some(val) = arg.strip_prefix("--provider=") {
            if provider.is_some() {
                return None;
            }
            provider = Some(StopProvider::from_str(val)?);
            idx += 1;
        } else {
            return None;
        }
    }
    Some(provider.unwrap_or(StopProvider::ClaudeCode))
}

/// Attempt to handle `cleo hook stop` natively with stat calls before booting Node.
pub fn try_native_stop(args: &[String], bin_dir: Option<&Path>) -> StopOutcome {
    let Some(provider) = parse_native_stop_args(args) else {
        return StopOutcome::NotStop;
    };

    let stdin_bytes = read_bounded_stdin();
    if stdin_bytes.len() > MAX_STDIN_BYTES {
        return StopOutcome::Fallback(read_rest_of_stdin(stdin_bytes));
    }
    let payload = {
        let Ok(stdin_text) = std::str::from_utf8(&stdin_bytes) else {
            return StopOutcome::Fallback(stdin_bytes);
        };
        if stdin_text.trim().is_empty() {
            None
        } else {
            // Never fail closed into "no payload": Node's JSON.parse accepts
            // inputs serde_json rejects (e.g. unpaired UTF-16 surrogate escapes
            // like \ud83d / \udc00). Hand the raw stdin bytes to Node unchanged.
            let Some(map) = parse_json_object(stdin_text) else {
                return StopOutcome::Fallback(stdin_bytes);
            };
            Some(map)
        }
    };

    let Ok(cwd) = std::env::current_dir() else {
        return StopOutcome::Fallback(stdin_bytes);
    };
    let Some(raw_home) = env_home_dir() else {
        return StopOutcome::Fallback(stdin_bytes);
    };

    let stop_dir = resolve_stop_directory(
        payload.as_ref(),
        std::env::var_os("CLAUDE_PROJECT_DIR").as_deref(),
        &cwd,
    );
    let norm_home = normalize_dir_for_compare(&cwd, &raw_home);
    let workspace = inspect_stop_workspace(&stop_dir, &norm_home, &cwd);

    // AC2: any goal workspace present falls through to the existing Node path unchanged.
    if workspace.has_goal_workspace {
        return StopOutcome::Fallback(stdin_bytes);
    }

    // Preserve ask-enforce parity: any turn that might block falls through to Node.
    if turn_may_need_ask_enforce(provider, workspace.inside_cleo_project, payload.as_ref()) {
        return StopOutcome::Fallback(stdin_bytes);
    }

    // Preserve detached lead-checkpoint refresh without blocking or starting Node for non-leads.
    if should_refresh_lead_checkpoint(
        workspace.inside_cleo_project,
        workspace.cleo_project_root.as_deref(),
    ) && let Some(dir) = bin_dir
    {
        if let Some(root) = workspace.cleo_project_root.as_deref()
            && let Some(message) = take_lead_reminder(root, provider, payload.as_ref())
        {
            println!("{}", serde_json::json!({ "systemMessage": message }));
        }
        spawn_detached_lead_checkpoint_refresh(dir, provider);
    }

    StopOutcome::Handled(0)
}

/// Read stdin up to `MAX_STDIN_BYTES + 1` bytes (empty when stdin is a terminal),
/// matching `readStopStream` in `packages/cleo/src/cli/hook-entry.ts`.
fn read_bounded_stdin() -> Vec<u8> {
    let stdin = std::io::stdin();
    if stdin.is_terminal() {
        return Vec::new();
    }
    let mut buf = Vec::new();
    let read = stdin
        .lock()
        .take((MAX_STDIN_BYTES + 1) as u64)
        .read_to_end(&mut buf);
    if read.is_err() && buf.is_empty() {
        // A failed read is no empty Stop: Node takes this for an input that broke off.
        buf.push(b'{');
    }
    buf
}

/// Read what follows an oversized `start` to its end, so the harness can finish its write (T16789).
/// Keeps up to `MAX_STOP_BYTES` and waits at most `STOP_REST_LIMIT`; the thread goes on reading
/// while Node runs.
fn read_rest_of_stdin(start: Vec<u8>) -> Vec<u8> {
    let (chunks, received) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut chunk = vec![0; 64 * 1024];
        loop {
            match stdin.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => drop(chunks.send(chunk[..n].to_vec())),
                Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
    });
    let mut kept = start;
    let deadline = Instant::now() + STOP_REST_LIMIT;
    // The clock is checked each time: a writer that never pauses always has a chunk ready.
    while let Some(left) = deadline.checked_duration_since(Instant::now())
        && let Ok(chunk) = received.recv_timeout(left)
    {
        if kept.len() < MAX_STOP_BYTES {
            kept.extend_from_slice(&chunk);
        }
    }
    kept
}

fn env_home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let var = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"));
    #[cfg(not(windows))]
    let var = std::env::var_os("HOME");
    var.filter(|v| !v.is_empty()).map(PathBuf::from)
}

fn parse_json_object(text: &str) -> Option<serde_json::Map<String, Value>> {
    match serde_json::from_str::<Value>(text).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

/// Match `stopDirectory` in `packages/cleo/src/cli/stop-dispatch-entry.ts`:
/// `CLAUDE_PROJECT_DIR`, else payload's `cwd`, else process `cwd`.
fn resolve_stop_directory(
    payload: Option<&serde_json::Map<String, Value>>,
    claude_project_dir: Option<&std::ffi::OsStr>,
    cwd: &Path,
) -> PathBuf {
    if let Some(dir) = claude_project_dir.filter(|v| !v.is_empty()) {
        return lexical_resolve(cwd, Path::new(dir));
    }
    if let Some(dir) = payload
        .and_then(|map| map.get("cwd"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        return lexical_resolve(cwd, Path::new(dir));
    }
    lexical_resolve(cwd, cwd)
}

/// Lexically resolve `path` against `base` (handling `.` and `..` without touching
/// the filesystem), matching Node's `path.resolve(base, path)`.
fn lexical_resolve(base: &Path, path: &Path) -> PathBuf {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    };
    let mut out = PathBuf::new();
    for comp in joined.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(seg) => out.push(seg),
        }
    }
    out
}

/// Canonicalize the deepest existing ancestor of `path` and re-attach any
/// non-existent trailing segments, matching `normalizeDirectoryForCompare` in
/// `packages/cleo/src/cli/stop-dispatch-entry.ts`.
fn normalize_dir_for_compare(base: &Path, path: &Path) -> PathBuf {
    let mut current = lexical_resolve(base, path);
    let mut missing = Vec::new();
    loop {
        if let Ok(real) = std::fs::canonicalize(&current) {
            let mut out = real;
            for seg in missing.into_iter().rev() {
                out.push(seg);
            }
            return out;
        }
        match (
            current.file_name().map(std::ffi::OsStr::to_os_string),
            current.parent(),
        ) {
            (Some(name), Some(parent)) if parent != current => {
                missing.push(name);
                current = parent.to_path_buf();
            }
            _ => {
                for seg in missing.into_iter().rev() {
                    current.push(seg);
                }
                return current;
            }
        }
    }
}

/// Walk from `stop_dir` upward below `norm_home` with pure `stat` calls,
/// matching `goalWorkspaceRoot` / `hasGoalWorkspace` and `stopInsideCleoProject`.
fn inspect_stop_workspace(stop_dir: &Path, norm_home: &Path, cwd: &Path) -> StopWorkspace {
    let mut has_goal_workspace = false;
    let mut goal_bounded = false;
    let mut inside_cleo_project = false;
    let mut cleo_project_root = None;

    let mut dir = stop_dir.to_path_buf();
    loop {
        if normalize_dir_for_compare(cwd, &dir) == norm_home {
            break;
        }
        if !goal_bounded {
            if dir.join(".opencode").join("goals").exists() {
                has_goal_workspace = true;
                goal_bounded = true;
            } else if dir.join(".cleo").exists() {
                let cleo = dir.join(".cleo");
                if cleo.join("goals").exists() || cleo.join("goal-store.json").exists() {
                    has_goal_workspace = true;
                }
                goal_bounded = true;
            } else if dir.join(".git").exists() {
                goal_bounded = true;
            }
        }
        if !inside_cleo_project && dir.join(".cleo").exists() {
            inside_cleo_project = true;
            cleo_project_root = Some(dir.clone());
        }
        if has_goal_workspace || (goal_bounded && inside_cleo_project) {
            break;
        }
        match dir.parent() {
            Some(parent) if parent != dir => dir = parent.to_path_buf(),
            _ => break,
        }
    }

    StopWorkspace {
        has_goal_workspace,
        inside_cleo_project,
        cleo_project_root,
    }
}

/// Return `true` if `askEnforce` might emit a non-empty block/warn response.
/// Returns `false` only when JS `askEnforce` is guaranteed to answer `""`.
fn turn_may_need_ask_enforce(
    provider: StopProvider,
    inside_cleo_project: bool,
    payload: Option<&serde_json::Map<String, Value>>,
) -> bool {
    if provider == StopProvider::Codex && !inside_cleo_project {
        return false;
    }
    if std::env::var("CLEO_ASK_ENFORCE")
        .ok()
        .is_some_and(|v| v.trim().eq_ignore_ascii_case("off"))
    {
        return false;
    }
    let Some(map) = payload else {
        return false;
    };
    if map.get("stop_hook_active") == Some(&Value::Bool(true)) {
        return false;
    }
    if map
        .get("loop_count")
        .and_then(Value::as_f64)
        .is_some_and(|n| n >= 1.0)
    {
        return false;
    }
    match extract_last_assistant_text(map) {
        TranscriptScan::Found(text) => text_may_trigger_ask_enforce(&text),
        TranscriptScan::None => false,
        TranscriptScan::Uncertain => true,
    }
}

/// Outcome of scanning a Stop payload / transcript tail for the final assistant message.
#[derive(Debug, PartialEq, Eq)]
enum TranscriptScan {
    Found(String),
    None,
    /// A non-empty transcript line failed to parse under `serde_json` (e.g. an
    /// unpaired UTF-16 surrogate escape accepted by Node's `JSON.parse`) or the
    /// tail could not be decoded cleanly as UTF-8. Fall through to Node.
    Uncertain,
}

#[derive(Debug, PartialEq, Eq)]
enum TranscriptReadError {
    NotFound,
    Uncertain,
}

/// Mirror `parseStopTurn`'s `lastAssistantText` precedence:
/// `last_assistant_message` ?? `prompt_response` ?? transcript tail scan.
fn extract_last_assistant_text(map: &serde_json::Map<String, Value>) -> TranscriptScan {
    if let Some(s) = map.get("last_assistant_message").and_then(Value::as_str) {
        return TranscriptScan::Found(s.to_owned());
    }
    if let Some(s) = map.get("prompt_response").and_then(Value::as_str) {
        return TranscriptScan::Found(s.to_owned());
    }
    let Some(transcript) = map
        .get("transcript_path")
        .and_then(Value::as_str)
        .or_else(|| map.get("transcriptPath").and_then(Value::as_str))
    else {
        return TranscriptScan::None;
    };
    if transcript.is_empty() {
        return TranscriptScan::None;
    }
    match read_transcript_tail(Path::new(transcript)) {
        Ok(tail) => scan_transcript_last_assistant_text(&tail),
        Err(TranscriptReadError::NotFound) => TranscriptScan::None,
        Err(TranscriptReadError::Uncertain) => TranscriptScan::Uncertain,
    }
}

/// Read at most `TRANSCRIPT_TAIL_BYTES` from the end of `path`, dropping any
/// partial first line when truncated, matching `readTranscriptTail`.
fn read_transcript_tail(path: &Path) -> Result<String, TranscriptReadError> {
    let mut file = match std::fs::File::open(path) {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(TranscriptReadError::NotFound);
        }
        Err(_) => return Err(TranscriptReadError::Uncertain),
    };
    let meta = file
        .metadata()
        .map_err(|_| TranscriptReadError::Uncertain)?;
    let size = meta.len();
    let length = size.min(TRANSCRIPT_TAIL_BYTES);
    let offset = size - length;
    file.seek(SeekFrom::Start(offset))
        .map_err(|_| TranscriptReadError::Uncertain)?;
    let mut buf = Vec::with_capacity(length as usize);
    file.take(length)
        .read_to_end(&mut buf)
        .map_err(|_| TranscriptReadError::Uncertain)?;
    let slice = if size > length
        && let Some(pos) = buf.iter().position(|&b| b == b'\n')
    {
        &buf[pos + 1..]
    } else {
        &buf[..]
    };
    std::str::from_utf8(slice)
        .map(str::to_owned)
        .map_err(|_| TranscriptReadError::Uncertain)
}

fn content_text(content: Option<&Value>) -> String {
    match content {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                let obj = item.as_object()?;
                if obj.get("type").and_then(Value::as_str) == Some("text") {
                    obj.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join("\n"),
        _ => String::new(),
    }
}

/// Scan transcript JSONL backwards to the last user prompt for the final
/// non-blank assistant message, matching `scanTranscriptTail` + `transcriptEntry`.
/// Returns `TranscriptScan::Uncertain` whenever a non-empty line fails to parse
/// so Node's `JSON.parse` (which accepts unpaired UTF-16 surrogates) handles it.
fn scan_transcript_last_assistant_text(tail: &str) -> TranscriptScan {
    for line in tail.lines().rev() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let raw = match serde_json::from_str::<Value>(trimmed) {
            Ok(Value::Object(map)) => map,
            Ok(_) => continue,
            Err(_) => return TranscriptScan::Uncertain,
        };
        if let Some(Value::Object(message)) = raw.get("message") {
            match raw.get("type").and_then(Value::as_str) {
                Some("assistant") => {
                    let text = content_text(message.get("content"));
                    if !text.trim().is_empty() {
                        return TranscriptScan::Found(text);
                    }
                    continue;
                }
                Some("user") => {
                    let content = message.get("content");
                    let is_tool_result = content.and_then(Value::as_array).is_some_and(|arr| {
                        arr.iter().any(|b| {
                            b.as_object()
                                .and_then(|o| o.get("type"))
                                .and_then(Value::as_str)
                                == Some("tool_result")
                        })
                    });
                    if !is_tool_result && !content_text(content).is_empty() {
                        break;
                    }
                    continue;
                }
                _ => {}
            }
        }
        if raw.get("type").and_then(Value::as_str) == Some("response_item")
            && let Some(Value::Object(payload)) = raw.get("payload")
            && payload.get("type").and_then(Value::as_str) == Some("message")
        {
            match payload.get("role").and_then(Value::as_str) {
                Some("user") => break,
                Some("assistant") => {
                    let text = payload
                        .get("content")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|b| {
                                    b.as_object()
                                        .and_then(|o| o.get("text"))
                                        .and_then(Value::as_str)
                                })
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .unwrap_or_default();
                    if !text.trim().is_empty() {
                        return TranscriptScan::Found(text);
                    }
                }
                _ => {}
            }
        }
    }
    TranscriptScan::None
}

/// Conservative pre-filter matching every possible block signal in `classifyOwnerAsk`.
/// Strips `*` and `_` (matching `sentences()`) and lowercases ASCII before cue matching.
fn text_may_trigger_ask_enforce(text: &str) -> bool {
    if text.trim().is_empty() {
        return false;
    }
    let normalized: String = text
        .chars()
        .filter(|&c| c != '*' && c != '_')
        .map(|c| c.to_ascii_lowercase())
        .collect();
    ASK_ENFORCE_CUES.iter().any(|cue| normalized.contains(cue))
}

/// Detect the live ancestor anchor without spawning `/bin/ps` on macOS
/// (uses `proc_pidinfo` + `sysctl(KERN_PROCARGS2)` in ~0.02 ms), delegating
/// to `cleo_store::session::detect_live_ancestor_anchor` on Linux/Windows.
/// `any_harness` as in `cleo_store::session::classify_ancestor_anchor`.
fn detect_fast_ancestor_anchor(any_harness: bool) -> AncestorKind {
    #[cfg(target_os = "macos")]
    {
        let ppid = std::os::unix::process::parent_id();
        let launcher_pids: Vec<u32> = std::env::var("CLEO_LAUNCHER_PIDS")
            .unwrap_or_default()
            .split_whitespace()
            .filter_map(|pid| pid.parse().ok())
            .collect();
        cleo_store::session::classify_ancestor_anchor(
            ppid,
            &launcher_pids,
            any_harness,
            &read_macos_process_row,
        )
    }
    #[cfg(not(target_os = "macos"))]
    {
        cleo_store::session::detect_live_ancestor_anchor(any_harness)
    }
}

#[cfg(target_os = "macos")]
fn read_macos_process_row(pid: u32) -> Option<cleo_store::session::ProcessRow> {
    const PROC_PIDTBSDINFO: i32 = 3;
    const CTL_KERN: i32 = 1;
    const KERN_PROCARGS2: i32 = 49;

    #[repr(C)]
    struct ProcBsdInfo {
        pbi_flags: u32,
        pbi_status: u32,
        pbi_xstatus: u32,
        pbi_pid: u32,
        pbi_ppid: u32,
        pbi_uid: u32,
        pbi_gid: u32,
        pbi_ruid: u32,
        pbi_rgid: u32,
        pbi_svuid: u32,
        pbi_svgid: u32,
        rfu_1: u32,
        pbi_comm: [u8; 16],
        pbi_name: [u8; 32],
        pbi_nfiles: u32,
        pbi_pgid: u32,
        pbi_pjobc: u32,
        e_tdev: u32,
        e_tpgid: u32,
        pbi_nice: i32,
        pbi_start_tvsec: u64,
        pbi_start_tvusec: u64,
    }

    unsafe extern "C" {
        fn proc_pidinfo(
            pid: i32,
            flavor: i32,
            arg: u64,
            buffer: *mut std::ffi::c_void,
            buffersize: i32,
        ) -> i32;
        fn sysctl(
            name: *mut i32,
            namelen: u32,
            oldp: *mut std::ffi::c_void,
            oldlenp: *mut usize,
            newp: *mut std::ffi::c_void,
            newlen: usize,
        ) -> i32;
    }

    let pid_i32 = i32::try_from(pid).ok()?;
    let mut info = std::mem::MaybeUninit::<ProcBsdInfo>::zeroed();
    let expected_size = i32::try_from(std::mem::size_of::<ProcBsdInfo>()).ok()?;
    // SAFETY: `info` is a properly sized, zeroed `ProcBsdInfo` buffer matching `PROC_PIDTBSDINFO`.
    let rc = unsafe {
        proc_pidinfo(
            pid_i32,
            PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            expected_size,
        )
    };
    if rc != expected_size {
        return None;
    }
    // SAFETY: `proc_pidinfo` returned `expected_size`, initializing the struct.
    let info = unsafe { info.assume_init() };
    let cstr_field = |bytes: &[u8]| -> String {
        let len = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        String::from_utf8_lossy(&bytes[..len]).into_owned()
    };
    let comm = {
        let name = cstr_field(&info.pbi_name);
        if name.is_empty() {
            cstr_field(&info.pbi_comm)
        } else {
            name
        }
    };

    let mut mib = [CTL_KERN, KERN_PROCARGS2, pid_i32];
    let mut len: usize = 0;
    let args = {
        // SAFETY: querying buffer size with null `oldp` and valid `mib`/`len`.
        let size_rc = unsafe {
            sysctl(
                mib.as_mut_ptr(),
                3,
                std::ptr::null_mut(),
                &raw mut len,
                std::ptr::null_mut(),
                0,
            )
        };
        if size_rc == 0 && (4..=1024 * 1024).contains(&len) {
            let mut buf = vec![0u8; len];
            // SAFETY: `buf` has length `len` matching `oldlenp`.
            let read_rc = unsafe {
                sysctl(
                    mib.as_mut_ptr(),
                    3,
                    buf.as_mut_ptr().cast(),
                    &raw mut len,
                    std::ptr::null_mut(),
                    0,
                )
            };
            if read_rc == 0 && len >= 4 {
                buf.truncate(len);
                let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
                if argc > 0 {
                    let mut pos = 4usize;
                    while pos < buf.len() && buf[pos] != 0 {
                        pos += 1;
                    }
                    while pos < buf.len() && buf[pos] == 0 {
                        pos += 1;
                    }
                    let mut parts = Vec::new();
                    for _ in 0..argc {
                        if pos >= buf.len() {
                            break;
                        }
                        let start = pos;
                        while pos < buf.len() && buf[pos] != 0 {
                            pos += 1;
                        }
                        let part = String::from_utf8_lossy(&buf[start..pos]).into_owned();
                        if !part.is_empty() {
                            parts.push(part);
                        }
                        pos += 1;
                    }
                    (!parts.is_empty()).then(|| parts.join(" "))
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        }
    };

    let base_name = |token: &str| -> String {
        token
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or(token)
            .trim_start_matches('-')
            .to_ascii_lowercase()
    };
    let command = args
        .as_deref()
        .and_then(|a| a.split_whitespace().next())
        .map(base_name)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| base_name(&comm));
    Some(cleo_store::session::ProcessRow {
        ppid: info.pbi_ppid,
        command,
        args,
    })
}

/// Environment keys that can bind a CLEO session (`SESSION_ENV_KEYS` +
/// `TERMINAL_KEY_SOURCES` + `CLEO_WORKTREE_ROOT`). When none are set and the
/// caller's ancestor anchor is `AncestorKind::None`, `resolveBoundSession` is
/// provably `null` without opening `cleo.db` (T15742).
const SESSION_OR_TERMINAL_ENV_KEYS: [&str; 24] = [
    "CLEO_SESSION_ID",
    "CLEO_SESSION",
    "CLAUDE_SESSION_ID",
    "AIDER_SESSION_ID",
    "CLEO_WORKTREE_ROOT",
    "CLAUDE_CODE_SESSION_ID",
    "CODEX_THREAD_ID",
    "GEMINI_SESSION_ID",
    "CURSOR_CONVERSATION_ID",
    "KIMI_CODE_SESSION_ID",
    "OPENCODE_SESSION_ID",
    "ANTIGRAVITY_CONVERSATION_ID",
    "TMUX_PANE",
    "ZELLIJ_PANE_ID",
    "WEZTERM_PANE",
    "WT_SESSION",
    "ITERM_SESSION_ID",
    "TERM_SESSION_ID",
    "KITTY_WINDOW_ID",
    "GNOME_TERMINAL_SCREEN",
    "KONSOLE_DBUS_SESSION",
    "GITHUB_RUN_ID",
    "CI_JOB_ID",
    "SSH_TTY",
];

fn has_any_session_or_terminal_env() -> bool {
    SESSION_OR_TERMINAL_ENV_KEYS
        .iter()
        .any(|k| std::env::var_os(k).is_some_and(|v| !v.is_empty()))
}

/// Answer the resolver from the anchor probed before opening the store. That probe
/// ran with `any_harness == false`; the other mode reads the chain differently, so
/// it always probes again (T15876).
fn reuse_anchor(
    probed: Option<AncestorKind>,
    any_harness: bool,
    probe: impl Fn(bool) -> AncestorKind,
) -> AncestorKind {
    match probed {
        Some(kind) if !any_harness => kind,
        _ => probe(any_harness),
    }
}

/// Decide whether a detached `--refresh-lead-checkpoint` child is needed,
/// avoiding both SQLite opens and Node startup on non-lead / unbound Stops.
fn should_refresh_lead_checkpoint(
    inside_cleo_project: bool,
    cleo_project_root: Option<&Path>,
) -> bool {
    let role = std::env::var("CLEO_AGENT_ROLE").unwrap_or_default();
    if !role.is_empty() {
        return role == "lead";
    }
    if !inside_cleo_project {
        return false;
    }
    let Some(root) = cleo_project_root else {
        return false;
    };
    // Zero-SQLite fast reject: if no session/terminal env key is set, we are not
    // in a linked worktree (`.git` file), and the caller has no shell/harness
    // ancestor anchor, `resolveBoundSession` is provably unbound without opening `cleo.db`.
    let has_env = has_any_session_or_terminal_env();
    let ancestor = if has_env || root.join(".git").is_file() {
        None
    } else {
        let kind = detect_fast_ancestor_anchor(false);
        if kind == AncestorKind::None {
            return false;
        }
        Some(kind)
    };
    let db_path = root.join(".cleo").join("cleo.db");
    let store = match ProjectStore::open_readonly(&db_path) {
        Ok(store) => store,
        Err(StoreError::NotFound(_)) => return false,
        Err(_) => return true,
    };
    let now = std::time::SystemTime::now();
    let now_iso = utc_rfc3339_millis(now);
    let caller_wt = resolve_project_paths().and_then(|p| p.caller_worktree_root);
    let detect = |any| reuse_anchor(ancestor, any, detect_fast_ancestor_anchor);
    has_bound_active_session_candidate_with_ancestor(
        store.connection(),
        now,
        &now_iso,
        caller_wt.as_deref(),
        &detect,
    )
}

/// A receipt from lead-checkpoint.ts, never a grant of authority or a saved action.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LeadReminder {
    binding: String,
    session_id: String,
    issued_at: u64,
    // Both fields must be present, even when null. Option<T> also accepts missing fields.
    saved_at: Value,
    task_id: Value,
    pr: Value,
}

/// Only a small, fresh, private notice can reach this conversation. Never relay file text.
fn take_lead_reminder(
    root: &Path,
    provider: StopProvider,
    payload: Option<&serde_json::Map<String, Value>>,
) -> Option<String> {
    use sha2::{Digest, Sha256};
    let key = match provider {
        StopProvider::ClaudeCode => "CLAUDE_CODE_SESSION_ID",
        StopProvider::Codex => "CODEX_THREAD_ID",
        StopProvider::Kimi => "KIMI_CODE_SESSION_ID",
    };
    let native = std::env::var(key).ok()?;
    if native.is_empty()
        || payload
            .and_then(|p| p.get("session_id"))
            .is_some_and(|id| id != &native)
    {
        return None;
    }
    let actor = std::env::var("CLEO_AGENT_ID").unwrap_or_default();
    let project = root.canonicalize().ok()?;
    let identity = [project.to_str()?, provider.as_str(), &native, &actor].join("\0");
    let binding = format!("{:x}", Sha256::digest(identity));
    let path = crate::cleo_home()?
        .join("run/lead-reminders")
        .join(&binding);
    let stat = path.symlink_metadata().ok()?;
    if !stat.is_file() || stat.len() > 1024 {
        return None;
    }
    let record: LeadReminder = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis();
    if binding != record.binding
        || record.session_id.is_empty()
        || std::env::var("CLEO_SESSION_ID")
            .is_ok_and(|id| !id.is_empty() && id != record.session_id)
        || now.checked_sub(record.issued_at.into())? >= 300_000
        || (!record.saved_at.is_null() && !record.saved_at.is_u64())
        || (!record.pr.is_null()
            && record.pr != "select"
            && record.pr.as_u64().is_none_or(|n| n == 0))
    {
        return None;
    }
    let state = if record.saved_at.is_u64() {
        "The saved lead action is stale."
    } else {
        "No saved lead action."
    };
    let (task, setup) = if !record.task_id.is_null() {
        let task = record.task_id.as_str()?;
        let digits = task.strip_prefix('T')?;
        if !(1..=16).contains(&digits.len()) || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        (task, "")
    } else {
        (
            "<continuation-id>",
            " Declare a continuation task in project.resumeAnchors first.",
        )
    };
    let target = match record.pr.as_u64() {
        Some(pr) => format!("--checkpoint-pr {pr}"),
        None if record.pr == "select" => "--checkpoint-pr <linked-number>".to_string(),
        None => "--checkpoint-task <open-unclaimed-id>".to_string(),
    };
    let message = format!(
        "{state}{setup} Keep all holds with --blocker. Save with cleo update {task} {target} --note \"<next action>\"."
    );
    std::fs::remove_file(path).ok()?;
    Some(message)
}

/// Start `node <dir>/cleo.js hook stop --provider <p> --refresh-lead-checkpoint`
/// detached with stdio ignored, matching `refreshLeadCheckpointDetached`.
fn spawn_detached_lead_checkpoint_refresh(bin_dir: &Path, provider: StopProvider) {
    let mut cmd = std::process::Command::new("node");
    cmd.arg(bin_dir.join("cleo.js"))
        .args([
            "hook",
            "stop",
            "--provider",
            provider.as_str(),
            "--refresh-lead-checkpoint",
        ])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .env_remove("CLEO_WARM_DIRECT")
        .env_remove("CLEO_WARM_HEAP_MB")
        .env_remove("CLEO_LAUNCH_HEAP_MB");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe extern "C" {
            fn setsid() -> i32;
        }
        // SAFETY: setsid(2) is async-signal-safe and detaches the child into
        // its own session, matching Node's `{ detached: true, stdio: 'ignore' }`.
        unsafe {
            cmd.pre_exec(|| {
                let _ = setsid();
                Ok(())
            });
        }
    }
    let _ = cmd.spawn();
}

#[cfg(test)]
mod tests {
    use super::{
        StopProvider, TranscriptScan, inspect_stop_workspace, normalize_dir_for_compare,
        parse_native_stop_args, reuse_anchor, scan_transcript_last_assistant_text,
        text_may_trigger_ask_enforce,
    };
    use cleo_store::session::{AncestorKind, ProcessRow, classify_ancestor_anchor};
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static TMP_SEQ: AtomicUsize = AtomicUsize::new(0);

    fn temp_dir(prefix: &str) -> std::path::PathBuf {
        let n = TMP_SEQ.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!("{prefix}-{}-{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_only_supported_hook_stop_invocations() {
        let s = |xs: &[&str]| xs.iter().map(|v| (*v).to_owned()).collect::<Vec<_>>();
        assert_eq!(
            parse_native_stop_args(&s(&["hook", "stop"])),
            Some(StopProvider::ClaudeCode)
        );
        assert_eq!(
            parse_native_stop_args(&s(&["hook", "stop", "--provider", "claude-code"])),
            Some(StopProvider::ClaudeCode)
        );
        assert_eq!(
            parse_native_stop_args(&s(&["hook", "stop", "--provider", "codex"])),
            Some(StopProvider::Codex)
        );
        assert_eq!(
            parse_native_stop_args(&s(&["hook", "stop", "--provider=kimi"])),
            Some(StopProvider::Kimi)
        );
        // Unsupported flags, help, checkpoint refresh, and other hooks fall through cleanly.
        assert_eq!(parse_native_stop_args(&s(&["hook", "heavy-command"])), None);
        assert_eq!(
            parse_native_stop_args(&s(&["hook", "stop", "--help"])),
            None
        );
        assert_eq!(parse_native_stop_args(&s(&["hook", "stop", "-h"])), None);
        assert_eq!(
            parse_native_stop_args(&s(&["hook", "stop", "--refresh-lead-checkpoint"])),
            None
        );
        assert_eq!(
            parse_native_stop_args(&s(&[
                "hook",
                "stop",
                "--provider",
                "claude-code",
                "--refresh-lead-checkpoint"
            ])),
            None
        );
        assert_eq!(
            parse_native_stop_args(&s(&["hook", "stop", "--provider", "unknown"])),
            None
        );
        assert_eq!(
            parse_native_stop_args(&s(&[
                "hook",
                "stop",
                "--provider",
                "codex",
                "--provider",
                "kimi"
            ])),
            None
        );
    }

    #[test]
    fn an_anchor_probed_in_one_mode_never_answers_the_other() {
        // An interactive shell below Codex: the shell anchors a caller without a
        // provider key, while a caller with one is under a harness.
        let row = |ppid, command: &str| {
            Some(ProcessRow {
                ppid,
                command: command.to_owned(),
                args: Some(command.to_owned()),
            })
        };
        let probe = |any_harness| {
            classify_ancestor_anchor(20, &[], any_harness, &|pid| match pid {
                20 => row(30, "zsh"),
                30 => row(1, "codex"),
                _ => None,
            })
        };
        let probed = Some(probe(false));
        assert_eq!(probed, Some(AncestorKind::Shell));
        for cached in [probed, None] {
            for _ in 0..2 {
                assert_eq!(reuse_anchor(cached, false, probe), AncestorKind::Shell);
                assert_eq!(reuse_anchor(cached, true, probe), AncestorKind::Harness);
            }
        }
        // The probe that was made is reused, not repeated.
        assert_eq!(
            reuse_anchor(probed, false, |_| unreachable!("probed again")),
            AncestorKind::Shell
        );
    }

    #[test]
    fn ask_enforce_prefilter_catches_all_question_and_written_decision_cues() {
        assert!(!text_may_trigger_ask_enforce(""));
        assert!(!text_may_trigger_ask_enforce("   "));
        assert!(!text_may_trigger_ask_enforce(
            "Merged PR #3556 and verified all tests pass."
        ));
        assert!(text_may_trigger_ask_enforce(
            "Tests pass. Should I merge it?"
        ));
        assert!(text_may_trigger_ask_enforce(
            "Let me know which option works."
        ));
        assert!(text_may_trigger_ask_enforce(
            "Please confirm before release."
        ));
        assert!(text_may_trigger_ask_enforce("Awaiting your approval."));
        assert!(text_may_trigger_ask_enforce("Waiting for your go-ahead."));
        assert!(text_may_trigger_ask_enforce("It is **your** call."));
        assert!(text_may_trigger_ask_enforce("Decision needed on rollout."));
        assert!(text_may_trigger_ask_enforce(
            "Need your input on the rollout."
        ));
        assert!(text_may_trigger_ask_enforce("Reply with A or B."));
    }

    #[test]
    fn scans_claude_and_codex_transcript_tails_backwards() {
        let claude = concat!(
            r#"{"type":"user","message":{"content":"first"}}"#,
            "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"earlier?"}]}}"#,
            "\n",
            r#"{"type":"user","message":{"content":"second"}}"#,
            "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Done cleanly."}]}}"#,
            "\n",
        );
        assert_eq!(
            scan_transcript_last_assistant_text(claude),
            TranscriptScan::Found("Done cleanly.".to_owned())
        );

        let codex = concat!(
            r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"go"}]}}"#,
            "\n",
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"Should I continue?"}]}}"#,
            "\n",
        );
        assert_eq!(
            scan_transcript_last_assistant_text(codex),
            TranscriptScan::Found("Should I continue?".to_owned())
        );

        // Unpaired UTF-16 surrogate escapes accepted by Node's JSON.parse must
        // yield TranscriptScan::Uncertain so the Stop falls through to Node.
        let surrogate = concat!(
            r#"{"type":"user","message":{"content":"go"}}"#,
            "\n",
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Done \ud83d now. Should I merge it?"}]}}"#,
            "\n",
        );
        assert_eq!(
            scan_transcript_last_assistant_text(surrogate),
            TranscriptScan::Uncertain
        );
    }

    #[cfg(unix)]
    #[test]
    fn workspace_walk_stops_at_symlinked_and_trailing_slash_home() {
        use std::os::unix::fs::symlink;
        let root = temp_dir("cwc-stop-ws");
        let real_home = root.join("real-home");
        let home_link = root.join("home-link");
        let plain = real_home.join("plain");
        std::fs::create_dir_all(real_home.join(".cleo/goals")).unwrap();
        std::fs::create_dir_all(real_home.join(".opencode/goals")).unwrap();
        std::fs::create_dir_all(&plain).unwrap();
        symlink(&real_home, &home_link).unwrap();

        for configured in [
            home_link.clone(),
            Path::new(&format!("{}/", real_home.display())).to_path_buf(),
            Path::new(&format!("{}/", home_link.display())).to_path_buf(),
        ] {
            let norm_home = normalize_dir_for_compare(&root, &configured);
            for dir in [&plain, &home_link.join("plain"), &real_home, &home_link] {
                let ws = inspect_stop_workspace(dir, &norm_home, &root);
                assert!(
                    !ws.has_goal_workspace,
                    "configured={} dir={}",
                    configured.display(),
                    dir.display()
                );
                assert!(!ws.inside_cleo_project);
            }
        }

        // Plain folder's own .opencode/goals still counts below home.
        std::fs::create_dir_all(plain.join(".opencode/goals")).unwrap();
        let norm_home = normalize_dir_for_compare(&root, &home_link);
        let ws = inspect_stop_workspace(&plain, &norm_home, &root);
        assert!(ws.has_goal_workspace);
        assert!(!ws.inside_cleo_project);

        // .git repo inside plain does not cross into parent's .opencode/goals.
        let repo = plain.join("repo");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join("sub")).unwrap();
        let ws_repo = inspect_stop_workspace(&repo.join("sub"), &norm_home, &root);
        assert!(!ws_repo.has_goal_workspace);
        assert!(!ws_repo.inside_cleo_project);

        // .cleo without goals does not count as goal workspace, but marks inside_cleo_project.
        std::fs::create_dir_all(repo.join(".cleo")).unwrap();
        let ws_cleo = inspect_stop_workspace(&repo.join("sub"), &norm_home, &root);
        assert!(!ws_cleo.has_goal_workspace);
        assert!(ws_cleo.inside_cleo_project);
        assert_eq!(ws_cleo.cleo_project_root.as_deref(), Some(repo.as_path()));

        // .cleo/goal-store.json counts as a goal workspace.
        std::fs::write(repo.join(".cleo/goal-store.json"), "{}").unwrap();
        let ws_override = inspect_stop_workspace(&repo.join("sub"), &norm_home, &root);
        assert!(ws_override.has_goal_workspace);
        assert!(ws_override.inside_cleo_project);

        let _ = std::fs::remove_dir_all(&root);
    }
}
