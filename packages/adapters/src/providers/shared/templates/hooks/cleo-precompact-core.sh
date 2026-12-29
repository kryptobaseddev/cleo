#!/usr/bin/env bash
# CLEO PreCompact Core — Shared universal logic (provider-neutral)
#
# This helper performs the provider-agnostic work for a pre-compact hook:
#   1. Locate the CLEO project directory (walks up from $PWD looking for .cleo/)
#   2. Resolve the `cleo` CLI binary
#   3. Invoke `cleo safestop --no-session-end --handoff "<note>"`: a note on the
#      caller's open session, which `cleo briefing` shows. The session is not
#      ended: the agent goes on in it after the compaction (T16411)
#   4. Invoke `cleo memory precompact-flush` to drain pending observations + checkpoint WAL
#
# The `cleo` CLI finds the session itself, from the conversation id the harness
# exports (CLAUDE_CODE_SESSION_ID, ...), and refuses a session of another caller.
# Without a session of its own the hook does nothing and prints nothing.
#
# This script is intentionally INVOKED via the CLEO CLI only — it never
# reaches into core internals. Provider-specific hook shims (Claude Code's
# `precompact-safestop.sh`, Cursor's `precompact.sh`, etc.) source this file
# and then perform any provider-specific banner/exit handling.
#
# INSTALLATION:
#   Provider-specific installers copy this file alongside the provider shim
#   to the target hooks directory. See:
#     - packages/adapters/src/providers/claude-code/templates/hooks/
#     - packages/adapters/src/providers/cursor/templates/hooks/
#     - packages/adapters/src/providers/opencode/templates/hooks/
#
# Exit code: always 0 (hook must never block the provider's compaction path).
#
# Environment overrides:
#   CLEO_PROJECT_DIR  — absolute path to .cleo/ (skips upward search)
#   CLEO_HOME         — CLEO install root (controls default cleo binary lookup)
#
# @task T1013

set -euo pipefail

# ---------------------------------------------------------------------------
# 1. Locate the CLEO project directory
# ---------------------------------------------------------------------------
cleo_core_find_dir() {
    local dir="$PWD"
    while [[ "$dir" != "/" ]]; do
        # ~/.cleo is CLEO's own home, not a project.
        if [[ -d "$dir/.cleo" && "$dir" != "$HOME" ]]; then
            echo "$dir/.cleo"
            return 0
        fi
        dir="$(dirname "$dir")"
    done
    echo ""
}

# ---------------------------------------------------------------------------
# 2. Resolve the cleo CLI binary
# ---------------------------------------------------------------------------
cleo_core_find_cli() {
    local candidate="${CLEO_HOME:-$HOME/.cleo}/bin/cleo"
    if [[ -x "$candidate" ]]; then
        echo "$candidate"
        return 0
    fi
    command -v cleo 2>/dev/null || echo ""
}

# ---------------------------------------------------------------------------
# 3. Append a timestamped log line to ${CLEO_DIR}/safestop.log (best-effort)
# ---------------------------------------------------------------------------
cleo_core_log() {
    local message="$1"
    local log_file="$2"
    local timestamp
    timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    echo "[$timestamp] $message" >> "$log_file" 2>/dev/null || true
    echo "[CLEO] $message" >&2
}

# ---------------------------------------------------------------------------
# 4. Main entrypoint — notes the compaction, then flushes
#
# Usage: cleo_core_run_precompact "<reason>"
#        Sets `$CLEO_PRECOMPACT_NOTED` in the caller's shell to 1 when the note
#        was stored, else to the empty string. Prints nothing to stdout, which
#        some harnesses pass on to the compaction.
# ---------------------------------------------------------------------------
cleo_core_run_precompact() {
    local reason="${1:-precompact-emergency}"
    local cleo_dir="${CLEO_PROJECT_DIR:-$(cleo_core_find_dir)}"
    local log_file="${cleo_dir}/safestop.log"
    local input="" cleo_cmd answer status=0

    CLEO_PRECOMPACT_NOTED=""
    [[ -n "$cleo_dir" ]] || return 0

    # A subagent shares the environment of its parent, whose session is not being compacted.
    [[ -t 0 ]] || IFS= read -r -d '' -t 2 input || true
    if [[ "$input" =~ \"agent_id\":[[:space:]]*\"[^\"] ]]; then
        return 0
    fi

    cleo_cmd=$(cleo_core_find_cli)
    if [[ -z "$cleo_cmd" ]] || [[ ! -x "$cleo_cmd" ]]; then
        cleo_core_log "ERROR: cleo command not found — the compaction was not noted" "$log_file"
        return 0
    fi

    answer=$("$cleo_cmd" safestop --reason "$reason" --no-session-end --handoff \
        "The context was compacted here and the session stayed open. Details may be missing from the summary: check the task and git before going on." \
        2>/dev/null) || status=$?
    case "$status" in
        0) CLEO_PRECOMPACT_NOTED=1 ;;
        # E_SESSION_UNBOUND, E_SESSION_NOT_FOUND: this caller has no session.
        24 | 31) return 0 ;;
        *)
            cleo_core_log "ERROR: the compaction was not noted (exit $status): $answer" "$log_file"
            return 0
            ;;
    esac
    cleo_core_log "PreCompact: noted on the open session (reason=$reason)" "$log_file"

    # Flush in-flight observations + checkpoint the WAL: cleo memory precompact-flush (T1004).
    "$cleo_cmd" memory precompact-flush >>"$log_file" 2>&1 || true
    return 0
}
