#!/usr/bin/env bash
# CLEO PreCompact Hook — Claude Code compaction note shim
#
# Triggers when Claude Code's auto-compact fires (at 95% context usage).
# Claude Code is a config-based hook provider (~/.claude/settings.json)
# whose canonical event `PreCompact` maps to the native event `PreCompact`.
#
# INSTALLATION (Claude Code):
#   Copy to ~/.claude/hooks/ (alongside cleo-precompact-core.sh) or
#   configure the installer to write this block to ~/.claude/settings.json:
#
#   {
#     "hooks": {
#       "PreCompact": [{
#         "type": "command",
#         "command": "~/.claude/hooks/precompact-safestop.sh",
#         "timeout": 30
#       }]
#     }
#   }
#
# This shim is the Claude-Code-specific banner wrapper around the universal
# CLEO compaction sequence. The actual note + flush logic lives in the
# shared helper at cleo-precompact-core.sh (provider-neutral).
#
# The agent goes on in the same conversation after the compaction, so the hook
# leaves a note on its CLEO session and never ends it (T16411).
#
# @task T1013
# @provider claude-code

set -euo pipefail

# Source the shared CLEO core helper. Installed alongside this shim.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../../shared/templates/hooks/cleo-precompact-core.sh
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/cleo-precompact-core.sh"

# Run the universal note + flush sequence.
cleo_core_run_precompact "precompact-emergency"

# Claude-Code-specific status banner (only when the note was stored).
if [[ -n "${CLEO_PRECOMPACT_NOTED:-}" ]]; then
    echo ""
    echo "[CLEO] Compaction noted at PreCompact."
    echo "       The CLEO session stays open. Read the note: cleo briefing --field /data/sessionNotes"
fi
