#!/bin/bash
# Runs on a runner host as root. scripts/remote/run sends this file with every job, so nothing is
# installed on the host except the folder below. One job = one VM, deleted on every exit.
#
# <root>/host.env   facts of this host (queue program, lock file, limits); never in this repository
# <root>/mirror.git public GitHub mirror (branches and pull request heads)
# <root>/cache      downloads and build output of PUBLIC commits. A job reads it and cannot change it:
#                   this script stores build output, and only a plain --build of main fills the rest.
# <root>/jobs/<id>/ spec, logs, results. For a commit that is not on GitHub this is a link into memory
#                   (/run): a restart clears it, and a timer of the job removes it (see cmd_sweep).
# <root>/vms/<id>   name of the job's VM. Its disk, with a clone of the commit, outlives a restart, so the
#                   record stays until the VM is proven gone; "host.sh reap" removes what a dead job left.
#
# Without OWN_SLOTS a job takes a place in the host's shared queue, whose program, locks and limits
# belong to other projects. With OWN_SLOTS it uses CLEO's own slots (slots.py).
set -uo pipefail

ROOT=${CLEO_REMOTE_ROOT:-/srv/cleo}
MIRROR=$ROOT/mirror.git
CACHE=$ROOT/cache
VMS=$ROOT/vms
RAM=${CLEO_REMOTE_RAM:-/run/cleo-remote}
PRIVATE_LOG_MINUTES=120 PRIVATE_START_MINUTES=15
# Exit codes inside this host: before a test or command of the job ran, the machine failed or had to make room.
NOT_STARTED=76 MADE_ROOM=77
READY_SECONDS=180
ADMIT_MIN_AVAIL_GIB=0 ADMIT_MAX_CI_VMS=-1 WATCHDOG_MIN_AVAIL_GIB=0 QEMU_OOM_SCORE_ADJ=0 MAX_AGENT_VMS=1
set -a # slots.py reads the limits from the environment
# shellcheck disable=SC1091
. "$ROOT/host.env" || exit 2
set +a
if [ -n "${OWN_SLOTS:-}" ]; then DEFAULT_MEM=$SLOT_MEM_GIB; else DEFAULT_MEM=8; fi

die() { echo "remote host: $*" >&2; exit 2; }
stamp() { date -u +%FT%TZ; }
avail_gib() { awk '/^MemAvailable:/ { printf "%d", $2 / 1048576 }' /proc/meminfo; }

# Deletes the VM recorded for job <id>. True only when a VM list that was really read does not have it.
drop_vm() {
  local record=$VMS/$1 vm list
  [ -e "$record" ] || return 0
  vm=$(cat "$record") && [ -n "$vm" ] || return 1
  timeout -k 5 60 incus delete -f "$vm" </dev/null >/dev/null 2>&1
  list=$(timeout -k 5 60 incus list -c n --format csv </dev/null 2>/dev/null) || return 1
  ! grep -qxF -- "$vm" <<< "$list" && rm -f "$record"
}

# After a start of the host, every few minutes and with every new job: VMs whose job has no process, and
# job folders whose client died before "prepare".
if [ "${1:-}" = reap ]; then
  for record in "$VMS"/*; do
    [ -e "$record" ] || continue
    id=${record##*/}
    if [ -e "$ROOT/jobs/$id/alive" ] && ! flock -x -n "$ROOT/jobs/$id/alive" true; then continue; fi
    drop_vm "$id" || echo "VM of $id is not proven gone"
  done
  find "$ROOT/jobs" -mindepth 1 -maxdepth 1 -type d -mmin +60 ! -exec test -e {}/started \; -exec rm -rf {} +
  exit 0
fi

ACTION=${1:-} ID=${2:-}
[[ "$ID" =~ ^[a-z0-9][a-z0-9-]{2,60}$ ]] || die "bad job id"
DIR=$ROOT/jobs/$ID
[ -d "$DIR" ] || die "no job $ID on this host"
spec() { sed -n "s/^$1=//p" "$DIR/spec.env" | head -1; }
SHA=$(spec SHA) MEM=$(spec MEM_GIB) CPUS=$(spec CPUS)
[ "$MEM" != 0 ] || MEM=$DEFAULT_MEM
[[ "$SHA" =~ ^[0-9a-f]{40}$ && "$MEM" =~ ^(8|9|1[0-6])$ && "$CPUS" =~ ^[1-8]$ ]] || die "bad job spec"

on_github() { git -C "$MIRROR" cat-file -e "$SHA^{commit}" 2>/dev/null; }

is_private() { [ -f "$DIR/private" ]; }
remove_job() {
  ! is_private || systemctl stop "cleo-remote-$ID.timer" 2>/dev/null
  rm -rf "${RAM:?}/$ID" "$DIR"
}

# PUBLIC when GitHub has the commit; otherwise an empty private repository waits for the push.
cmd_prepare() {
  umask 022 # the unprivileged user in the VM reads both repositories; the job folder itself stays closed
  find "$ROOT/jobs" -mindepth 1 -maxdepth 1 \( -xtype l -o -type d -mtime +7 \) -exec rm -rf {} + 2>/dev/null
  sed -i "s/^MEM_GIB=.*/MEM_GIB=$MEM/" "$DIR/spec.env"
  # The copy that cron runs (see the guide).
  cp "$DIR/host.sh" "$ROOT/host.sh.$ID" && mv "$ROOT/host.sh.$ID" "$ROOT/host.sh"
  bash "$ROOT/host.sh" reap >&2
  on_github || flock "$MIRROR/fetch.lock" timeout -k 10 600 git -C "$MIRROR" fetch -q --prune origin </dev/null
  if on_github; then echo PUBLIC; return; fi
  install -d -m 700 "$RAM" && cp -a "$DIR" "$RAM/$ID" && rm -rf "$DIR" && ln -s "$RAM/$ID" "$DIR" \
    && touch "$DIR/private" "$DIR/alive" \
    && systemd-run --quiet --collect --unit "cleo-remote-$ID" --on-active=60 --on-unit-active=60 \
      bash "$DIR/host.sh" __sweep "$ID" \
    && git init -q --bare "$DIR/private.git" && echo "$MIRROR/objects" > "$DIR/private.git/objects/info/alternates" \
    || { remove_job; die "no private repository"; }
  echo PRIVATE
}

# Every minute for a private job: nothing of it stays once no process of the job lives. An unstarted
# job gets the time of a push, finished logs the time to be fetched.
cmd_sweep() {
  is_private && flock -x -n "$DIR/alive" true && drop_vm "$ID" || return 0
  local keep=0 file=$DIR/private
  if [ -f "$DIR/manifest.json" ]; then keep=$PRIVATE_LOG_MINUTES file=$DIR/manifest.json
  elif [ ! -f "$DIR/started" ]; then keep=$PRIVATE_START_MINUTES; fi
  [ $(( $(date +%s) - $(stat -c %Y "$file") )) -ge $((keep * 60)) ] || return 0
  remove_job
}

# The client gave up before the start. A job that did start is left alone.
cmd_discard() {
  if (set -o noclobber; stamp > "$DIR/started") 2>/dev/null; then remove_job; echo REMOVED; else echo STARTED; fi
}

# Stops a waiting or running job. Every process that runs or guards its VM has "__run <id>" in its
# arguments; the VM's own process cleans up and writes the manifest.
cmd_cancel() {
  [ -f "$DIR/started" ] || { cmd_discard; return; }
  [ ! -f "$DIR/manifest.json" ] || { echo "already finished"; return; }
  pkill -TERM -f "host.sh __run $ID " && echo "CANCELLED $ID" || echo "no process of $ID"
}

# The client has the results.
cmd_release() {
  [ -f "$DIR/manifest.json" ] || die "job $ID is not finished"
  drop_vm "$ID" || die "the VM of $ID is not proven gone; the host tries again"
  if is_private; then remove_job; echo REMOVED; else echo KEPT; fi
}

cmd_status() {
  if [ -f "$DIR/manifest.json" ]; then echo "DONE $(jq -r .exitCode "$DIR/manifest.json")"
  elif [ -f "$DIR/running" ]; then echo "RUNNING $(cat "$DIR/running")"
  elif [ -f "$DIR/started" ]; then echo "QUEUED $(grep -a '^WAIT' "$DIR/host.log" 2>/dev/null | tail -1)"
  else echo "NOT_STARTED"; fi
}

cmd_start() {
  exec 9>>"$DIR/alive"; flock -s 9 # held by every process of the job
  (set -o noclobber; stamp > "$DIR/started") 2>/dev/null || die "job $ID was already started"
  nohup setsid bash "$DIR/host.sh" __queued "$ID" > "$DIR/host.log" 2>&1 < /dev/null &
  echo "STARTED $ID"
}

manifest() { python3 -I "$DIR/manifest.py" "$DIR" "$@" || echo MANIFEST_FAILED; }

# Waits for the host's turn; only the run itself is inside the time limit.
cmd_queued() {
  local t0 vm rc short=0 minutes=25 limit
  t0=$(date +%s); vm="agent-rv-${ID:0:40}-$t0"
  limit=$(spec MINUTES)
  # The kill delay covers one VM start (300 s), which bash cannot interrupt, plus the cleanup.
  local job=(timeout -k 600 "$((${limit:-45} * 60))" bash "$DIR/host.sh" __run "$ID" "$vm" "$t0")
  if [ -n "${OWN_SLOTS:-}" ]; then
    [ "$MEM" -le "$SLOT_MEM_GIB" ] || { echo "SLOT_BUSY: a slot has $SLOT_MEM_GIB GiB"; manifest "$vm" true 2 "$t0"; return 2; }
    # Short: the build is stored already, or only named test files run.
    if [ -f "$CACHE/build/$SHA.tgz" ] || { [ ! -s "$DIR/cmd.sh" ] && [ "$(spec TYPECHECK)$(spec BUILD)$(spec STUDIO)" = 000 ]; }; then short=1; fi
    # A command may use the whole time limit, plus 5 minutes to clean up; other steps usually end within 25.
    if [ -n "$limit" ] || [ -s "$DIR/cmd.sh" ]; then minutes=$((${limit:-45} + 5)); fi
    python3 -I "$DIR/slots.py" run "$ID" "$vm" "$MEM" "$short" "$minutes" "${job[@]}"
  elif [ -n "${QUEUE_PROGRAM:-}" ]; then
    python3 "$QUEUE_PROGRAM" --directory "$QUEUE_DIR" --lock "$AGENT_LOCK" --max-vms "$MAX_AGENT_VMS" \
      --mem "$MEM" run "$ID" "$vm" "${job[@]}"
  else
    [ "$MEM" -le 8 ] || { echo "SLOT_BUSY: the shared slot has 8 GiB"; manifest "$vm" true 2 "$t0"; return 2; }
    flock "$AGENT_LOCK" bash "$DIR/host.sh" __admit "$ID" "${job[@]}"
  fi
  rc=$?
  # slots.py has tried again already.
  [ "$rc" != "$MADE_ROOM" ] || rc=75 # cancelled at that moment, or a host without slots.py
  if [ "$rc" = "$NOT_STARTED" ]; then echo "NOT_STARTED: no test or command of this job ran"; rc=5; manifest "$vm" true "$rc" "$t0"; fi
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

cmd_admit() {
  local why
  while why=$(admission_block); [ -n "$why" ]; do echo "WAIT $why"; sleep 30; done
  "$@"
}

# True when this VM has to stop now: CI goes first, and a block of our VMs has an end.
make_room() {
  # Only exit 3 means stop: a VM list that cannot be read for a moment ends no job.
  if [ -n "${OWN_SLOTS:-}" ]; then python3 -I "$DIR/slots.py" check "$1" 2>/dev/null; [ $? = 3 ]
  else [ "$WATCHDOG_MIN_AVAIL_GIB" -gt 0 ] && [ "$(avail_gib)" -lt "$WATCHDOG_MIN_AVAIL_GIB" ]; fi
}

# One path, so that a changed Rust source or toolchain never meets an old addon.
native_key() {
  { git -C "$1" ls-tree -r "$SHA" -- crates Cargo.lock Cargo.toml rust-toolchain.toml .cargo packages/caamp/providers/hook-mappings.json
    git -C "$1" show "$SHA:packages/cant/package.json" | jq -c '[.napi, .scripts]'; } | sha256sum | cut -c1-40
}

cmd_run() {
  local vm=$1 t0=$2 exec_pid="" result=99 deleted=unknown evicted=0 steps=0
  exec 9>>"$DIR/alive"; flock -s 9
  mkdir -p "$VMS" && echo "$vm" > "$VMS/$ID" && sync "$VMS/$ID" || { echo "no VM record"; exit 4; }
  echo "HOST_START $(stamp) job=$ID sha=$SHA vm=$vm"

  # shellcheck disable=SC2329 # called by the trap
  cleanup() {
    trap - EXIT; trap '' TERM INT HUP
    [ -z "$exec_pid" ] || kill "$exec_pid" 2>/dev/null
    if [ "$evicted" = 0 ] && incus info "$vm" </dev/null >/dev/null 2>&1; then
      timeout -k 5 60 incus exec "$vm" -- tar czf /root/results.tgz -C /root/results . </dev/null >/dev/null 2>&1
      timeout -k 5 60 incus file pull "$vm/root/results.tgz" "$DIR/results.tgz" </dev/null >/dev/null 2>&1 \
        && mkdir -p "$DIR/results" && tar xzf "$DIR/results.tgz" --no-same-owner -C "$DIR/results" && rm -f "$DIR/results.tgz"
    fi
    deleted=false
    for pause in 0 5 10 20; do
      sleep "$pause"
      if drop_vm "$ID"; then deleted=true; break; fi
    done
    [ "$deleted" = true ] || echo "VM_DELETE_FAILED $vm"
    # Nothing of the job ran and its VM is gone: no result yet, the job gets another VM.
    if [ "$steps" = 0 ] && [ "$deleted" = true ] && [[ "$result" =~ ^(4|75|255)$ ]]; then
      echo "HOST_END $(stamp) exit=$result vmDeleted=true: not started"
      rm -rf "$DIR/running" "$DIR/results"
      [ "$evicted" = 0 ] || exit "$MADE_ROOM"
      exit "$NOT_STARTED"
    fi
    rm -rf "$DIR/private.git"
    echo "HOST_END $(stamp) exit=$result vmDeleted=$deleted"
    manifest "$vm" "$deleted" "$result" "$t0"
    rm -f "$DIR/running"
    exit "$result"
  }
  trap cleanup EXIT
  trap 'echo "STOPPED (timeout or kill)"; result=124; exit 124' TERM INT HUP

  local source=$MIRROR public=1 main=0 fills_cache=0 native f
  on_github || { source=$DIR/private.git public=0; }
  git -C "$source" cat-file -e "$SHA^{commit}" || { echo "COMMIT_MISSING"; result=3; exit 3; }
  native=$(native_key "$source")
  [ "$public" = 0 ] || ! git -C "$MIRROR" merge-base --is-ancestor "$SHA" refs/heads/main || main=1
  if [ "$main" = 1 ] && [ ! -s "$DIR/test.txt" ] && [ ! -s "$DIR/cmd.sh" ]; then fills_cache=1; fi
  local cache=(path=/cache-ro readonly=true); [ "$fills_cache" = 0 ] || cache=(path=/cache)

  # Ephemeral, and it powers itself off: a VM is removed even when this script is killed.
  local tb; tb=$(date +%s)
  if ! { timeout -k 5 300 incus init "$VM_IMAGE" "$vm" --vm --ephemeral -c boot.autostart=false -c limits.memory="${MEM}GiB" -c limits.cpu="$CPUS" </dev/null >/dev/null \
    && incus config device add "$vm" cache disk source="$CACHE" "${cache[@]}" </dev/null >/dev/null \
    && incus config device add "$vm" mirror disk source="$MIRROR" path="$MIRROR" readonly=true </dev/null >/dev/null; }; then
    echo BOOT_FAILED; result=4; exit 4
  fi
  if [ "$public" = 0 ]; then
    incus config device add "$vm" private disk source="$(readlink -f "$source")" path=/mnt/private.git readonly=true </dev/null >/dev/null || { echo BOOT_FAILED; result=4; exit 4; }
  fi
  timeout -k 5 300 incus start "$vm" </dev/null || { echo BOOT_FAILED; result=4; exit 4; }
  echo "$vm $(stamp)" > "$DIR/running"
  vm_ready "$vm" && incus exec "$vm" -- shutdown -h +60 </dev/null >/dev/null 2>&1 || { echo "BOOT_FAILED (not ready)"; result=4; exit 4; }
  echo "PHASE boot=$(( $(date +%s) - tb ))s"
  if [ "$QEMU_OOM_SCORE_ADJ" -ne 0 ]; then
    local qemu; qemu=$(incus info "$vm" </dev/null | awk '/^PID:/ { print $2 }')
    if [ -n "$qemu" ]; then
      echo "$QEMU_OOM_SCORE_ADJ" > "/proc/$qemu/oom_score_adj"
      for f in "/proc/$qemu/task/"*; do renice -n 10 -p "${f##*/}" >/dev/null 2>&1; done # CI's VMs get the processor first
    fi
  fi

  incus exec "$vm" -- mkdir -p /root/job /root/results </dev/null || { result=4; exit 4; }
  for f in spec.env vm.sh test.txt cmd.sh; do
    [ ! -f "$DIR/$f" ] || incus file push --quiet "$DIR/$f" "$vm/root/job/$f" </dev/null || { result=4; exit 4; }
  done
  [ "$public" = 1 ] || source=/mnt/private.git
  # The build output leaves the VM before a test or command of the job can touch it.
  phase prepare
  if [ "$public" = 1 ]; then store build.tgz "$CACHE/build/$SHA.tgz"; fi
  if [ "$main" = 1 ]; then store native.tgz "$CACHE/native/$native.tgz"; fi
  steps=1
  phase steps
  exit "$result"
}

# Waits until the VM has finished booting. Its agent answers earlier, also during the first boot, which ends in
# a restart, and a VM that got its first command then has switched itself off.
vm_ready() {
  local end=$(( $(date +%s) + READY_SECONDS ))
  while [ "$(date +%s)" -lt "$end" ]; do
    case "$(timeout -k 5 15 incus exec "$1" -- systemctl is-system-running </dev/null 2>/dev/null)" in
      running|degraded) return 0 ;;
    esac
    sleep 2
  done
  return 1
}

# phase <name>: one part of vm.sh; a failure or a stop ends the job. Uses the variables of cmd_run.
phase() {
  incus exec "$vm" -- bash /root/job/vm.sh "$1" "$source" "$native" </dev/null &
  exec_pid=$!
  while kill -0 "$exec_pid" 2>/dev/null; do
    if make_room "$vm"; then
      echo "STOPPED: the host needs the room; run the job again"; evicted=1 result=75; exit 75
    fi
    sleep 5
  done
  wait "$exec_pid"; result=$?; exec_pid=""
  [ "$result" = 0 ] || exit "$result"
}

store() { # store <file in the VM's outbox> <cache file>
  [ ! -e "$2" ] && incus exec "$vm" -- test -f "/home/runner/outbox/$1" </dev/null || return 0
  mkdir -p "${2%/*}" && incus file pull --quiet "$vm/home/runner/outbox/$1" "$2.$ID" </dev/null \
    && chmod 644 "$2.$ID" && mv "$2.$ID" "$2" || rm -f "$2.$ID"
}

case "$ACTION" in
  prepare) cmd_prepare ;;
  start) cmd_start ;;
  status) cmd_status ;;
  discard) cmd_discard ;;
  release) cmd_release ;;
  cancel) cmd_cancel ;;
  __sweep) cmd_sweep ;;
  __admit) shift 2; cmd_admit "$@" ;;
  __queued) cmd_queued ;;
  __run) cmd_run "${3:?vm}" "${4:?start}" ;;
  *) die "unknown action" ;;
esac
