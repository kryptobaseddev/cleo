# CLEO single-process launcher (T15072). POSIX sh, sourced, never run alone.
#
# `bin/install-launcher.js` writes it into an installed `bin/cleo.js` on POSIX
# hosts as a two-line `#!/bin/sh` prelude that sets CLEO_PKG_DIR (resolved
# from $0 at run time) and CLEO_LAUNCH_HEAP_MB and sources this file; without
# this file the prelude falls back to `exec node bin/cleo.js`. Node strips the `#!` line and
# reads the second line as a string statement plus a comment, so `node
# bin/cleo.js` still runs the JS shim; only an exec of the file (the `cleo` on
# PATH) comes here.
#
# Why: the JS shim must boot node once just to start a second node with
# --max-old-space-size (a cap cannot be set after V8 starts, and
# `#!/usr/bin/env -S node …` breaks BusyBox, see bin/cleo.js). Here sh passes
# the cap, so the CLI runs in ONE node process. sh stays as the parent only to
# turn a V8 heap abort (SIGABRT, status 134) into the E_CLI_ABORTED envelope
# with exit 1, the same envelope bin/cleo.js prints, and to forward signals so
# the CLI never outlives it.

# Offline probes, native read-only show, native no-goal hook stop, and warm-eligible reads
# exec the native front door; cleo-warm handles native/warm gating and supervises any fallback Node child.
case ${1-} in
  --version|--help)
    if [ "$#" -eq 1 ] && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then
      CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="${CLEO_LAUNCH_HEAP_MB:-1536}" \
        exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"
    fi ;;
  hook)
    if [ "${2-}" = stop ] && [ "${CLEO_NATIVE-}" != 0 ] && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then
      CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="${CLEO_LAUNCH_HEAP_MB:-1536}" \
        exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"
    fi ;;
  show)
    if {
      [ "${CLEO_NATIVE-}" != 0 ] || {
        [ "${CLEO_WARM-}" != 0 ] && {
          [ "${CLEO_WARM-}" = 1 ] || [ "${CLEO_WARM_AUTOSTART-}" = 1 ] ||
          { [ -z "${CI-}${VITEST-}${NODE_TEST_CONTEXT-}${JEST_WORKER_ID-}" ] && [ "${NODE_ENV-}" != test ]; }
        }
      }
    } && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then
      CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="${CLEO_LAUNCH_HEAP_MB:-1536}" \
        exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"
    fi ;;
  find|current|next|list|session)
    # Match warmEnabled in warm-client.js. Missing token goes through the JS
    # client's guarded autostart so the first read can prime later calls.
    # Native read-only `session status` bypasses warm gating unless CLEO_NATIVE=0 (T15801);
    # the native client checks the complete lead arguments before connecting.
    if [ "$1" = session ] && [ "${2-}" = status ] && [ "${CLEO_NATIVE-}" != 0 ] &&
      [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then
      CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="${CLEO_LAUNCH_HEAP_MB:-1536}" \
        exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"
    fi
    if { [ "$1" != session ] || { [ "${2-}" = board ] && [ "${3-}" = --lead ]; }; } &&
      [ "${CLEO_WARM-}" != 0 ] && {
      [ "${CLEO_WARM-}" = 1 ] || [ "${CLEO_WARM_AUTOSTART-}" = 1 ] ||
      { [ -z "${CI-}${VITEST-}${NODE_TEST_CONTEXT-}${JEST_WORKER_ID-}" ] && [ "${NODE_ENV-}" != test ]; }
    } && [ -x "$CLEO_PKG_DIR/bin/cleo-warm" ]; then
      CLEO_WARM_DIRECT="$CLEO_PKG_DIR/bin" CLEO_LAUNCH_HEAP_MB="${CLEO_LAUNCH_HEAP_MB:-1536}" \
        exec "$CLEO_PKG_DIR/bin/cleo-warm" "$@"
    fi ;;
esac

# The cap: an operator's NODE_OPTIONS cap is kept (never lowered), then
# CLEO_MAX_OLD_SPACE_MB, then the cap chosen at install time (bin/heap-cap.js).
cleo_mb=${CLEO_LAUNCH_HEAP_MB:-1536}
case " ${NODE_OPTIONS-} " in
  *" --max-old-space-size="*)
    cleo_mb=${NODE_OPTIONS#*--max-old-space-size=}
    cleo_mb=${cleo_mb%% *}
    ;;
  *)
    case ${CLEO_MAX_OLD_SPACE_MB-} in
      '' | *[!0-9]*) ;;
      *) [ "$CLEO_MAX_OLD_SPACE_MB" -gt 0 ] && cleo_mb=$CLEO_MAX_OLD_SPACE_MB ;;
    esac
    ;;
esac

# Same libuv pool default and marker bin/cleo.js sets (T12348, T13122).
if [ -z "${UV_THREADPOOL_SIZE-}" ]; then
  UV_THREADPOOL_SIZE=64
  CLEO_CLI_UV_THREADPOOL_SIZE=64
  export UV_THREADPOOL_SIZE CLEO_CLI_UV_THREADPOOL_SIZE
fi

cleo_pid=
cleo_forward() {
  [ -n "$cleo_pid" ] && kill "-$1" "$cleo_pid" 2>/dev/null
}
trap 'cleo_forward INT' INT
trap 'cleo_forward TERM' TERM
trap 'cleo_forward HUP' HUP

# A background job's stdin is /dev/null unless redirected, so hand it ours.
# With the cap in execArgv, bin/cleo.js imports the CLI in-process.
# CLEO_LAUNCHER_PIDS names this shell (and any enclosing cleo's), so the CLI
# never takes it for the calling agent (T15661, core terminal-identity.ts).
# CLEO_LAUNCHER_PARENT names this shell's own parent, for when `ps` fails (T16024).
exec 3<&0
CLEO_LAUNCHER_PIDS="$$${CLEO_LAUNCHER_PIDS:+ $CLEO_LAUNCHER_PIDS}" CLEO_LAUNCHER_PARENT="$$:$PPID" \
  node "--max-old-space-size=$cleo_mb" --disable-warning=ExperimentalWarning \
  "$CLEO_PKG_DIR/bin/cleo.js" "$@" <&3 3<&- &
cleo_pid=$!
exec 3<&-

# A trapped signal interrupts wait (status > 128) while the CLI still runs.
# wait's stderr carries only the shell's job notice ("Abort trap: 6"); drop it.
wait "$cleo_pid" 2>/dev/null
cleo_rc=$?
while [ "$cleo_rc" -gt 128 ] && kill -0 "$cleo_pid" 2>/dev/null; do
  wait "$cleo_pid" 2>/dev/null
  cleo_rc=$?
done

if [ "$cleo_rc" -eq 134 ]; then
  # T14856: never hand an agent a bare SIGABRT / exit 134.
  cleo_msg="the CLI process (pid $cleo_pid) aborted. If the output above reads \\\"Reached heap limit\\\", it exhausted its $cleo_mb MB V8 heap cap (chosen from this machine's RAM)."
  cleo_fix='Run \"cleo doctor\" to check the project store size; if it reports a bloated store, run \"cleo session archive\" to move old session payloads out of the database (reversible with \"cleo session archive-restore <file>\"), then retry.'
  # ADR-086 §2.2 (T16627): with a scalar form stdout stays empty; the envelope goes to stderr.
  cleo_out=1
  cleo_prev=
  for cleo_arg in "$@"; do
    case "$cleo_prev$cleo_arg" in
      --) break ;;
      --field | --field=* | --output=id | --output=table | --output=count | --output=silent) cleo_out=2 ;;
    esac
    cleo_prev=
    [ "$cleo_arg" = --output ] && cleo_prev=--output=
  done
  printf '{"success":false,"error":{"code":1,"codeName":"E_CLI_ABORTED","message":"%s","fix":"%s","retryable":false}}\n' "$cleo_msg" "$cleo_fix" >&"$cleo_out"
  printf 'cleo: E_CLI_ABORTED: %s %s\n' "$cleo_msg" "$cleo_fix" | sed 's/\\"/"/g' >&2
  exit 1
fi
if [ "$cleo_rc" -gt 128 ]; then
  # The CLI died of a signal: die of the same one, never a clean exit.
  trap - INT TERM HUP
  kill "-$((cleo_rc - 128))" "$$"
fi
exit "$cleo_rc"
