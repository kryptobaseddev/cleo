#!/bin/sh
# Stands in front of the CLEO under test in the cold test of the side-file hooks (T16578).
#
# Copy it to $R/bin/cleo of the temporary home, with
#   $R/bin/cleo-under-test   a link to the CLEO being tested
#   $R/events/               where the events are kept
# For the hooks it keeps what the program sent, what CLEO answered, the exit code and the
# time, and passes everything on unchanged. Every other command goes straight through.
#
# $R/fault, one line, breaks the hooks on purpose: "sleep 60" waits first, "exit 1" fails.

here=$(cd "$(dirname "$0")" && pwd)
root=$(dirname "$here")
real=$here/cleo-under-test

case "$1 $2" in
  "hook side-file" | "hook stop" | "hook session-end") ;;
  *) exec "$real" "$@" ;;
esac

event=$(mktemp -d "$root/events/$2.XXXXXX") || exec "$real" "$@"
printf '%s\n' "$*" >"$event/arguments"
cat >"$event/input.json"

fault=$(cat "$root/fault" 2>/dev/null)
case "$fault" in
  "sleep "*) sleep "${fault#sleep }" ;;
  "exit "*)
    echo "${fault#exit }" >"$event/exit"
    exit "${fault#exit }"
    ;;
esac

/usr/bin/time -p -o "$event/time" "$real" "$@" <"$event/input.json" >"$event/output" 2>"$event/errors"
code=$?
echo "$code" >"$event/exit"
cat "$event/errors" >&2
cat "$event/output"
exit "$code"
