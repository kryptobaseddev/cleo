#!/usr/bin/env bash
# CLEO PreCompact Hook — Gemini CLI compaction note shim
#
# Gemini CLI is a config-based hook provider (~/.gemini/settings.json) whose
# canonical event `PreCompact` maps to the native event `PreCompress`.
# Handler type supported: `command`.
#
# INSTALLATION (Gemini CLI):
#   Copy to ~/.gemini/hooks/precompact.sh (alongside cleo-precompact-core.sh)
#   and add the following to ~/.gemini/settings.json:
#
#   {
#     "hooks": {
#       "PreCompress": [{
#         "type": "command",
#         "command": "~/.gemini/hooks/precompact.sh",
#         "timeout": 30
#       }]
#     }
#   }
#
# The universal note + flush sequence lives in cleo-precompact-core.sh.
# This shim only adds a Gemini-flavoured banner.
#
# @task T1013
# @provider gemini-cli

set -euo pipefail

# Source the shared CLEO core helper. Installed alongside this shim.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../../shared/templates/hooks/cleo-precompact-core.sh
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/cleo-precompact-core.sh"

# Run the universal note + flush sequence.
cleo_core_run_precompact "precompact-emergency"

# Gemini-CLI-specific status banner (only when the note was stored).
if [[ -n "${CLEO_PRECOMPACT_NOTED:-}" ]]; then
    echo ""
    echo "[CLEO] Compaction noted at Gemini CLI PreCompress."
    echo "       The CLEO session stays open. Read the note: cleo briefing --field /data/sessionNotes"
fi
