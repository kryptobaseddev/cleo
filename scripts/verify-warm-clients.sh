#!/usr/bin/env bash
# Refuse a native client bundle unless all five platforms are there and each
# client carries the given source hash (T16070).
# Usage: verify-warm-clients.sh <bundle dir> <source hash>
set -euo pipefail
dir="$1"
hash="$2"
[[ "$hash" =~ ^[0-9a-f]{64}$ ]] || { echo "::error::'$hash' is not a native source hash"; exit 1; }
for platform in darwin-arm64 darwin-x64 linux-arm64 linux-x64 win32-x64; do
  file="$dir/warm-$platform/cleo-warm"
  if [[ "$platform" == win32-* ]]; then file="$file.exe"; fi
  test -s "$file" || { echo "::error::missing or empty $file"; exit 1; }
  LC_ALL=C grep -aqF "$hash" "$file" || { echo "::error::$file was not built from native source $hash"; exit 1; }
  echo "OK: $file"
done
