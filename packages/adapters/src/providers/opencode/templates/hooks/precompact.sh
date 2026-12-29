#!/usr/bin/env bash
# CLEO PreCompact Hook — OpenCode compaction note shim
#
# OpenCode is a plugin-based hook provider (.opencode/plugins/) whose canonical
# event `PreCompact` maps to the native event `experimental.session.compacting`.
# OpenCode's handler type is `plugin` (JavaScript) — this shell script is
# invoked from the JS plugin wrapper as a child process.
#
# INSTALLATION (OpenCode):
#   1. Copy this file to .opencode/plugins/hooks/precompact.sh (alongside
#      cleo-precompact-core.sh).
#   2. Register a JS plugin that spawns this shim on the canonical event.
#      See packages/adapters/src/providers/opencode/install.ts for the
#      generated wrapper that wires `experimental.session.compacting` to
#      this script via `child_process.spawn`.
#
# The universal note + flush sequence lives in cleo-precompact-core.sh.
# This shim only adds an OpenCode-flavoured banner.
#
# @task T1013
# @provider opencode

set -euo pipefail

# Source the shared CLEO core helper. Installed alongside this shim.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=../../../shared/templates/hooks/cleo-precompact-core.sh
# shellcheck disable=SC1091
source "${SCRIPT_DIR}/cleo-precompact-core.sh"

# Run the universal note + flush sequence.
cleo_core_run_precompact "precompact-emergency"

# OpenCode-specific status banner (only when the note was stored).
if [[ -n "${CLEO_PRECOMPACT_NOTED:-}" ]]; then
    echo ""
    echo "[CLEO] Compaction noted at OpenCode experimental.session.compacting."
    echo "       The CLEO session stays open. Read the note: cleo briefing --field /data/sessionNotes"
fi
