/**
 * Shell text that ends a worker with everything it started, after a time or on demand (T16869).
 *
 * It runs beside the harness, in the process group of the worker, so it works whoever started the
 * worker and whether or not that one still lives; while it runs, the system gives the number of that
 * group to nobody else. A harness starts its commands in groups of their own, and a command can
 * outlive the one that started it. So what belongs to the worker is found in three ways: it descends
 * from a process of the worker, it is in a group of one, or it has the worker's mark in its
 * environment. It is asked for again right before every signal, with the start times, because a
 * number can be given to another process.
 *
 * Services that CLEO and AgentMBX start once for everybody on the computer are not the worker's.
 *
 * @module providers/shared/worker-watch
 * @task T16869
 */

import { WORKER_OUTPUT_FILES } from '@cleocode/contracts/spawn.js';

/** In the environment of everything a limited worker starts; its value is the output folder. */
const MARK = 'CLEO_LIMITED_WORKER';

/** So long may what a worker leaves behind go on after it, never past the time limit. */
const LEFT_BEHIND_SECONDS = 60;

/** One line of `ps` that is a service for the whole computer. */
const SERVICE = [
  '^ *[0-9]+ +[0-9]+ +[0-9]+ +[^:]*:[0-9:]+ +[0-9]+ +[^ ]*node( --[^ ]+)* ',
  '(-e import[^ ]*signing-broker|[^ ]*/(daemon-entry|warm-daemon)[.]js|',
  '[^ ]*/(cleo|index|agentmbx)[.]js daemon( |$))',
].join('');

/**
 * Reads the process table and prints `ok`, then `number@second-of-day` for each process of the
 * worker and `g<number>` for each of its groups. It prints nothing when it could not read the table.
 * Start times may differ by two seconds: Linux works them out anew each time.
 */
const FAMILY = `
$1 ~ /^[0-9]+$/ && $7 ~ /^[0-9]+:[0-9]+:[0-9]+$/ {
  up[$1] = $2; group[$1] = $3; split($7, t, ":"); at[$1] = t[1] * 3600 + t[2] * 60 + t[3]
  if ($0 ~ service) no[$1]
  if (index($0, mark)) ours[$1]
}
END {
  if (!(me in up) || ((root in up) && group[root] != root)) exit
  if (known == "" && (root in up)) ours[root]
  n = split(known, k, " ")
  for (i = 1; i <= n; i++) {
    if (k[i] ~ /^g/) { g = substr(k[i], 2); if (!(g in up)) own[g]; continue }
    split(k[i], a, "@"); d = at[a[1]] - a[2]; if (d < 0) d = -d
    if ((a[1] in up) && (d < 3 || d > 86397)) ours[a[1]]
  }
  n = split(marked, k, " ")
  for (i = 1; i <= n; i++) if (k[i] in up) ours[k[i]]
  no[me]; delete no[root]
  do { more = 0; for (p in up) if (p != root && !(p in no) && (up[p] in no)) { no[p]; more = 1 } } while (more)
  for (p in no) delete ours[p]
  do {
    more = 0
    for (p in ours) own[group[p]]
    for (p in up) if (!(p in ours) && !(p in no) && ((up[p] in ours) || (group[p] in own))) { ours[p]; more = 1 }
  } while (more)
  delete own
  printf "ok"
  for (p in ours) { printf " %s@%s", p, at[p]; own[group[p]] }
  for (g in own) printf " g%s", g
}`;

/**
 * For the start gate: takes `limit` in seconds and the folder `out`, and refuses the start when the
 * process does not lead a group of its own or the process table cannot be read: such a worker could
 * not be ended.
 */
export const WATCH_CHECK = `
export ${MARK}="$out"
look() {
  all=; marked=
  if [ -r /proc/self/environ ]; then marked=$(grep -lasF "${MARK}=$out" /proc/[0-9]*/environ | tr -dc '0-9\\n' | tr '\\n' ' ')
  elif [ "$(uname)" = Darwin ]; then all=E; fi
  seen=$(LC_ALL=C ps "-Aww$all" -o pid=,ppid=,pgid=,lstart=,command= | LC_ALL=C awk -v me="$me" -v root="$$" -v known="$known" -v marked="$marked" -v mark="${MARK}=$out" -v service='${SERVICE}' '${FAMILY}')
  case $seen in ok*) known=\${seen#ok};; *) return 1;; esac
}
me=$$; known=; look && [ -n "$known" ] || exit 75
`;

/**
 * For the start gate, after {@link WATCH_CHECK} and right before the harness takes over the process.
 * It first asks the harness to end its turn, which lets it print its cost, then tells everything that
 * belongs to the worker to leave, then kills it.
 */
export const WATCH = `
( trap '' INT TERM HUP; exec </dev/null >/dev/null 2>&1
me=$(exec sh -c 'echo "$PPID"'); known=; n=0; end=$limit; alone=; how=asked
here() { kill -0 "$$"; }
tell() { look; for k in $known; do case $k in g*) ;; *) kill -s "$1" "\${k%@*}";; esac; done; }
none() { look && [ -z "$known" ] && ! here; }
bye() { echo "$how" > "$out/${WORKER_OUTPUT_FILES.ended}"; exit; }
look
while [ "$n" -lt "$end" ] && [ ! -e "$out/${WORKER_OUTPUT_FILES.end}" ]; do
  sleep 1; n=$((n+1))
  if here; then [ $((n%5)) -ne 0 ] || look; continue; fi
  if none; then bye; fi
  if [ -z "$alone" ]; then alone=1; [ $((n+${LEFT_BEHIND_SECONDS})) -ge "$end" ] || end=$((n+${LEFT_BEHIND_SECONDS})); fi
done
look
if here; then
  [ -e "$out/${WORKER_OUTPUT_FILES.end}" ] || echo "$limit" > "$out/${WORKER_OUTPUT_FILES.overTime}"
  kill -s INT "$$"; i=0
  while [ "$i" -lt 10 ] && here; do sleep 1; i=$((i+1)); done
fi
tell TERM; i=0
while [ "$i" -lt 3 ] && ! none; do sleep 1; i=$((i+1)); done
if here; then how=killed; fi
i=0
while [ "$i" -lt 5 ] && ! none; do tell KILL; sleep 1; i=$((i+1)); done
if none; then bye; fi
) &
`;
