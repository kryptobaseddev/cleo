#!/bin/bash
# Runs on a runner host as root. scripts/remote/run sends this file with every job, so nothing is
# installed on the host except the folder below. One job = one VM, deleted on every exit.
#
# <root>/host.env   facts of this host (queue program, lock file, limits); never in this repository
# <root>/mirror.git public GitHub mirror (branches and pull request heads)
# <root>/cache      downloads and build output of PUBLIC commits, mounted into the VM as /cache
# <root>/jobs/<id>/ spec, logs, results; a commit that is not on GitHub lives only in private.git here
#
# The queue, its locks and its limits belong to the host and are shared with other projects: this
# script only takes a place in them.
set -uo pipefail

ROOT=${CLEO_REMOTE_ROOT:-/srv/cleo}
MIRROR=$ROOT/mirror.git
CACHE=$ROOT/cache
RUN_TIMEOUT=2700
ADMIT_MIN_AVAIL_GIB=0 ADMIT_MAX_CI_VMS=-1 WATCHDOG_MIN_AVAIL_GIB=0 QEMU_OOM_SCORE_ADJ=0 MAX_AGENT_VMS=1
# shellcheck disable=SC1091
. "$ROOT/host.env" || exit 2

die() { echo "remote host: $*" >&2; exit 2; }
stamp() { date -u +%FT%TZ; }
avail_gib() { awk '/^MemAvailable:/ { printf "%d", $2 / 1048576 }' /proc/meminfo; }
vm_exists() { incus info "$1" </dev/null >/dev/null 2>&1; }

ACTION=${1:-} ID=${2:-}
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{2,60}$ ]] || die "bad job id"
DIR=$ROOT/jobs/$ID
[ -d "$DIR" ] || die "no job $ID on this host"
spec() { sed -n "s/^$1=//p" "$DIR/spec.env" | head -1; }
SHA=$(spec SHA) MEM=$(spec MEM_GIB) CPUS=$(spec CPUS)
[[ "$SHA" =~ ^[0-9a-f]{40}$ && "$MEM" =~ ^(8|9|1[0-6])$ && "$CPUS" =~ ^[1-8]$ ]] || die "bad job spec"

on_github() { git -C "$MIRROR" cat-file -e "$SHA^{commit}" 2>/dev/null; }

# PUBLIC when GitHub has the commit; otherwise an empty private repository waits for the push.
cmd_prepare() {
  umask 022 # the unprivileged user in the VM reads both repositories; the job folder itself stays closed
  find "$ROOT/jobs" -mindepth 1 -maxdepth 1 -type d -mtime +7 -exec rm -rf {} + 2>/dev/null
  on_github || flock "$MIRROR/fetch.lock" timeout -k 10 600 git -C "$MIRROR" fetch -q --prune origin </dev/null
  if on_github; then echo PUBLIC; return; fi
  git init -q --bare "$DIR/private.git" && echo "$MIRROR/objects" > "$DIR/private.git/objects/info/alternates" || die "no private repository"
  echo PRIVATE
}

cmd_status() {
  if [ -f "$DIR/manifest.json" ]; then echo "DONE $(jq -r .exitCode "$DIR/manifest.json")"
  elif [ -f "$DIR/running" ]; then echo "RUNNING $(cat "$DIR/running")"
  elif [ -f "$DIR/started" ]; then echo "QUEUED $(grep -a '^WAIT' "$DIR/host.log" 2>/dev/null | tail -1)"
  else echo "NOT_STARTED"; fi
}

cmd_start() {
  (set -o noclobber; stamp > "$DIR/started") 2>/dev/null || die "job $ID was already started"
  nohup setsid bash "$DIR/host.sh" __queued "$ID" > "$DIR/host.log" 2>&1 < /dev/null &
  echo "STARTED $ID"
}

manifest() { python3 -I "$DIR/manifest.py" "$DIR" "$@" || echo MANIFEST_FAILED; }

cmd_queued() {
  local t0 vm rc
  t0=$(date +%s); vm="agent-rv-${ID:0:40}-$t0"
  # The kill delay covers one VM start (300 s), which bash cannot interrupt, plus the cleanup.
  local job=(timeout -k 600 "$RUN_TIMEOUT" bash "$DIR/host.sh" __run "$ID" "$vm" "$t0")
  if [ -n "${QUEUE_PROGRAM:-}" ]; then
    export ADMIT_MIN_AVAIL_GIB ADMIT_MAX_CI_VMS
    python3 "$QUEUE_PROGRAM" --directory "$QUEUE_DIR" --lock "$AGENT_LOCK" --max-vms "$MAX_AGENT_VMS" \
      --mem "$MEM" run "$ID" "$vm" "${job[@]}"
  else
    [ "$MEM" -le 8 ] || { echo "SLOT_BUSY: this host has one 8 GiB slot"; manifest "$vm" true 75 "$t0"; return 75; }
    flock "$AGENT_LOCK" "${job[@]}"
  fi
  rc=$?
  [ -f "$DIR/manifest.json" ] || manifest "$vm" unknown "$rc" "$t0"
  rm -rf "$DIR/private.git"
  return "$rc"
}

# Hosts without a queue program: the same limits, checked while holding the lock.
admission_block() {
  local names nci
  names=$(timeout -k 5 60 incus list -c n --format csv </dev/null) || { echo "VM list unavailable"; return; }
  if printf '%s\n' "$names" | grep -vE '^(ci-|$)' | grep -q .; then echo "another agent VM runs"; return; fi
  nci=$(printf '%s\n' "$names" | grep -c '^ci-')
  if [ "$ADMIT_MAX_CI_VMS" -ge 0 ] && [ "$nci" -gt "$ADMIT_MAX_CI_VMS" ]; then echo "CI is busy: $nci VMs"; return; fi
  [ "$(avail_gib)" -ge "$ADMIT_MIN_AVAIL_GIB" ] || echo "memory: $(avail_gib) GiB available"
}

cmd_run() {
  local vm=$1 t0=$2 exec_pid="" result=99 deleted=unknown
  echo "HOST_START $(stamp) job=$ID sha=$SHA vm=$vm"

  # shellcheck disable=SC2329 # called by the trap
  cleanup() {
    trap - EXIT; trap '' TERM INT HUP
    [ -z "$exec_pid" ] || kill "$exec_pid" 2>/dev/null
    if vm_exists "$vm"; then
      timeout -k 5 60 incus exec "$vm" -- tar czf /root/results.tgz -C /root/results . </dev/null >/dev/null 2>&1
      timeout -k 5 60 incus file pull "$vm/root/results.tgz" "$DIR/results.tgz" </dev/null >/dev/null 2>&1 \
        && mkdir -p "$DIR/results" && tar xzf "$DIR/results.tgz" --no-same-owner -C "$DIR/results" && rm -f "$DIR/results.tgz"
    fi
    for pause in 5 10 20 0; do
      vm_exists "$vm" || break
      timeout -k 5 60 incus delete -f "$vm" </dev/null >/dev/null 2>&1
      vm_exists "$vm" || break
      sleep "$pause"
    done
    if vm_exists "$vm"; then deleted=false; echo "VM_DELETE_FAILED $vm"; else deleted=true; fi
    rm -rf "$DIR/private.git"
    echo "HOST_END $(stamp) exit=$result vmDeleted=$deleted"
    manifest "$vm" "$deleted" "$result" "$t0"
    rm -f "$DIR/running"
    exit "$result"
  }
  trap cleanup EXIT
  trap 'echo "STOPPED (timeout or kill)"; result=124; exit 124' TERM INT HUP

  if [ -z "${QUEUE_PROGRAM:-}" ]; then
    local why
    while why=$(admission_block); [ -n "$why" ]; do echo "WAIT $why"; sleep 30; done
  fi

  local source=$MIRROR public=1
  on_github || { source=$DIR/private.git public=0; }
  git -C "$source" cat-file -e "$SHA^{commit}" || { echo "COMMIT_MISSING"; result=3; exit 3; }

  # Ephemeral, and it powers itself off: a VM is removed even when this script is killed.
  local tb; tb=$(date +%s)
  if ! { timeout -k 5 300 incus init "$VM_IMAGE" "$vm" --vm --ephemeral -c limits.memory="${MEM}GiB" -c limits.cpu="$CPUS" </dev/null >/dev/null \
    && incus config device add "$vm" cache disk source="$CACHE" path=/cache </dev/null >/dev/null \
    && incus config device add "$vm" mirror disk source="$MIRROR" path="$MIRROR" readonly=true </dev/null >/dev/null; }; then
    echo BOOT_FAILED; result=4; exit 4
  fi
  if [ "$public" = 0 ]; then
    incus config device add "$vm" private disk source="$source" path="$source" readonly=true </dev/null >/dev/null || { echo BOOT_FAILED; result=4; exit 4; }
  fi
  timeout -k 5 300 incus start "$vm" </dev/null || { echo BOOT_FAILED; result=4; exit 4; }
  echo "$vm $(stamp)" > "$DIR/running"
  for _ in $(seq 1 90); do incus exec "$vm" -- true </dev/null >/dev/null 2>&1 && break; sleep 2; done
  incus exec "$vm" -- shutdown -h +60 </dev/null >/dev/null 2>&1 || { echo "BOOT_FAILED (no answer)"; result=4; exit 4; }
  echo "PHASE boot=$(( $(date +%s) - tb ))s"
  if [ "$QEMU_OOM_SCORE_ADJ" -ne 0 ]; then
    local qemu; qemu=$(incus info "$vm" </dev/null | awk '/^PID:/ { print $2 }')
    [ -z "$qemu" ] || echo "$QEMU_OOM_SCORE_ADJ" > "/proc/$qemu/oom_score_adj"
  fi

  incus exec "$vm" -- mkdir -p /root/job /root/results </dev/null
  local f
  for f in spec.env vm.sh test.txt cmd.sh; do
    [ ! -f "$DIR/$f" ] || incus file push --quiet "$DIR/$f" "$vm/root/job/$f" </dev/null
  done
  incus exec "$vm" -- bash /root/job/vm.sh "$source" "$public" </dev/null &
  exec_pid=$!
  while kill -0 "$exec_pid" 2>/dev/null; do
    if [ "$WATCHDOG_MIN_AVAIL_GIB" -gt 0 ] && [ "$(avail_gib)" -lt "$WATCHDOG_MIN_AVAIL_GIB" ]; then
      echo "WATCHDOG: CI needs the memory; run the job again"; result=75; exit 75
    fi
    sleep 5
  done
  wait "$exec_pid"; result=$?; exec_pid=""
  exit "$result"
}

case "$ACTION" in
  prepare) cmd_prepare ;;
  start) cmd_start ;;
  status) cmd_status ;;
  __queued) cmd_queued ;;
  __run) cmd_run "${3:?vm}" "${4:?start}" ;;
  *) die "unknown action" ;;
esac
