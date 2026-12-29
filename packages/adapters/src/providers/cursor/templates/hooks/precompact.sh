#!/usr/bin/env bash
# CLEO PreCompact Hook — Cursor compaction note shim
#
# Cursor is a config-based hook provider (.cursor/hooks.json) whose canonical
# event `PreCompact` maps to the native event `preCompact`. Handler types
# supported: `command`, `prompt`. This file targets `command` handlers.
#
# INSTALLATION (Cursor):
#   Copy to .cursor/hooks/precompact.sh (alongside cleo-precompact-core.sh)
#   and add the following to .cursor/hooks.json:
#
#   {
#     "hooks": {
#       "preCompact": [{
#         "type": "command",
#         "command": "./.cursor/hooks/precompact.sh",
#         "timeout": 30
#       }]
#     }
#   }
#
# The universal note + flush sequence is implemented in the shared helper
# cleo-precompact-core.sh. This shim only adds a Cursor-flavoured banner.
#
# @task T1013
# @provider cursor

set -euo pipefail

# Source the shared CLEO core helper. Installed alongside this shim.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../../shared/templates/hooks/cleo-precompact-core.sh
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/cleo-precompact-core.sh"

# Run the universal note + flush sequence.
cleo_core_run_precompact "precompact-emergency"

# Cursor-specific status banner (only when the note was stored).
if [[ -n "${CLEO_PRECOMPACT_NOTED:-}" ]]; then
    echo ""
    echo "[CLEO] Compaction noted at Cursor preCompact."
    echo "       The CLEO session stays open. Read the note: cleo briefing --field /data/sessionNotes"
fi
