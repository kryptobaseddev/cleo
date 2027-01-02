#!/usr/bin/env bash
# Makes the parsers from the grammar sources beside this file.
#
#   generate.sh <tree-sitter>          writes the parsers and runs the examples
#   generate.sh <tree-sitter> --check  the same in a copy, and fails when a
#                                      committed parser does not come from its source
#
# <tree-sitter> is the command line tool, version 0.24.4: the one that made the
# parsers of the upstream release. Another version writes other files.
set -euo pipefail

tool="$(realpath "$1")"
check="${2:-}"
here="$(cd "$(dirname "$0")" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

version="$("$tool" --version)"
case "$version" in
  'tree-sitter 0.24.4'*) ;;
  *) echo "Need tree-sitter 0.24.4, this is: $version" >&2; exit 2 ;;
esac

cp -R "$here/typescript/." "$work"
mkdir -p "$work/node_modules"
cp -R "$here/javascript" "$work/node_modules/tree-sitter-javascript"

status=0
for dialect in typescript tsx; do
  (
    cd "$work/$dialect"
    "$tool" generate
    mkdir -p test
    cp -R ../corpus test/corpus
    "$tool" test
  )
  for file in parser.c tree_sitter/parser.h; do
    committed="$here/typescript/$dialect/src/$file"
    made="$work/$dialect/src/$file"
    # The header is the same for both and is kept once.
    [ "$dialect/$file" = 'tsx/tree_sitter/parser.h' ] && continue
    if [ "$check" != '--check' ]; then
      cp "$made" "$committed"
    elif ! cmp "$made" "$committed"; then
      echo "$dialect/src/$file does not come from its source. Run generate.sh." >&2
      status=1
    fi
  done
done
exit "$status"
