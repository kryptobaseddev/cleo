#!/usr/bin/env bash
# Generate the two offline variants from the same built CLI that ships.
set -euo pipefail
NO_COLOR=1 node dist/cli/index.js --help > bin/help.txt
env -u CI -u NO_COLOR -u TEST TERM=xterm FORCE_COLOR=1 node dist/cli/index.js --help > bin/help-color.txt
grep -q 'USAGE cleo' bin/help.txt
grep -q $'\033' bin/help-color.txt
