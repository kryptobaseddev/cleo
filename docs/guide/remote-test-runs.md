# Remote test runs

Run tests, the type check, a build or a command for an exact commit on a runner host instead of the
development machine. Each run gets a virtual machine of its own, which is deleted at the end, also
after a timeout or a kill. Only committed work is tested: commit first, then run.

```bash
scripts/remote/run --as <name> --test packages/core/src/tasks/__tests__/x.test.ts   # repeat --test for more files
scripts/remote/run --sha <commit> --typecheck
scripts/remote/run --build --cmd 'node packages/cleo/dist/cli/index.js version'
scripts/remote/run --studio --cmd '<command that needs Studio>' --minutes 20
scripts/remote/run --help                                                           # every option
```

The command waits, prints the result and exits with it: 0 every step passed, 1 a step failed, 2 usage
error, 3 the job did not reach the host, 4 the result could not be fetched (ask again with `wait`), 5 the
machine failed three times before a test or command of the job ran, which says nothing about the commit, 75 the host needed the room (run it again), 124 over
its time. `--no-wait` returns at once; `scripts/remote/run wait <job>` collects the result later.
A machine that fails, or has to make room, before a test or command of the job ran costs the job nothing: it
gets a new machine before all waiting jobs, up to three when machines fail. Making room does not count.
When a waiting command is stopped, the job goes on and keeps its place: use `wait` again.
`scripts/remote/run cancel <job>` stops a waiting or running job; cancel only your own.
`scripts/remote/run capacity` shows whether each host would start a job now.

`--studio` builds Studio too, with the steps of the release build in `ci.yml`; a plain build leaves it out.
`--minutes` (5 to 45, default 45) ends the run after that time, counted from the start of its machine, so
install and build are included. State it with `--cmd`: the run then starts sooner, see below.

## Results

`.cleo-remote/<job>/` in the checkout holds:

- `manifest.json`: the commit (checked inside the machine), the files and steps, every exit code, the
  sha256 of every log, the test counts, tracked files a step changed, and whether the machine was deleted;
- `results/`: one log per step, and `vitest.json`;
- `host.log`: queue wait, start and stop.

A named test file that did not run makes the run fail. `results/vitest.json` uses paths relative to the
repository, the form a `test-run:` evidence atom reads. CLEO checks that report, not the manifest.

## Private commits

A commit GitHub does not have goes only to the host, into a repository of that one job. The job's folder
is in the memory of the host, so a restart clears it. The commit is deleted when the job ends, and its
build output is never stored for later jobs.

The disk of the job's machine holds a clone of the commit, and a restart does not clear that. So the name
of the machine is recorded in `/srv/cleo/vms` before it is created. The record, the job's folder and its
timer stay until a list of machines, really read from the host, no longer has it. Until then the host tries
again: every minute by the job's timer, and every 5 minutes by `host.sh reap`, also after a restart. That
clean-up runs with every new job too, and `run` does not report a job as removed before it is.

Logs quote code, so they go too: right after `run` or `run wait` has a complete, readable copy. If that
never happens, the host removes the folder by itself. A timer of the job checks every minute whether a
process of the job still lives:

| What happened | When the host removes everything |
|---|---|
| The push or the start failed | at once, by the command; after 15 minutes if the command was killed |
| The job was killed on the host | within about a minute |
| Nobody fetched the result | 2 hours after the job ended |

## Sharing the hosts

The first host in the list is the default; a job waits for its turn there. Another host is used only with
`--host`. The host's CI goes first everywhere: when it needs the room, a run is stopped with exit 75.
Waiting for a turn never counts against the time of a run.

A host works in one of two ways:

- **Shared queue.** The slot, its lock and its limits belong to other projects too. A run takes one place
  in their queue, and a slot has 8 GiB.
- **Own slots** (`OWN_SLOTS` in `host.env`). CLEO has its own locks and up to `OWN_SLOTS` machines at a
  time. One starts only when all of this holds: a slot is free, at most `ADMIT_MAX_CI_VMS` CI machines run,
  the memory limits of all machines together stay within `TOTAL_LIMIT_GIB`, at least `START_FREE_GIB`
  stay free, and no job of the shared slot waits for the host. When CI grows past the total or free memory
  falls below `WATCHDOG_MIN_AVAIL_GIB`, the newest CLEO machine is stopped. CLEO's machines
  follow each other for at most `BLOCK_MINUTES` (60), then the host is left to others for `GAP_MINUTES`. A job
  starts in a running block only when 25 minutes of it are left. A job with `--minutes` needs that time and 5
  minutes more, and one with `--cmd` alone needs 50. A job that does not fit lets later ones that fit go
  ahead. What still runs at the end of the block is stopped with exit 75. One CI machine may be left out of the count of
  `ADMIT_MAX_CI_VMS`: the small one that CI keeps running all the time. The project that runs CI agreed to this
  only while that machine keeps its size, and takes it back if its jobs start to queue because of it. So
  `CI_IDLE_VM_NAME` and `CI_IDLE_VM_GIB` name it by name and size. One machine at most is left out, one that does
  not match both counts, and its memory always counts. To take it back, delete the two lines from
  `host.env`. `scripts/remote/run free` stops our machine within seconds and starts
  none until `scripts/remote/run resume`.

Short jobs go first: those whose build is stored already, and those that only name test files. They may
pass jobs that came up to 2 hours earlier, but a new block opens with the job that came first. The operator can put job ids in `/srv/cleo/slots/first`, one per
line, to run them before all others. Do not send whole test shards: GitHub runs those.

## Stored downloads and builds

A job sees the host's `cache` folder read-only; what it writes there stays in its own machine. The host
stores the build of a public commit before any test or command of the job runs. Native addons are stored
only from commits on `main`, and only a plain `--build` or `--typecheck` of a commit on `main` can add
downloads. So nothing a test, a command or a pull request does can reach a job of another commit.

## Setting up

The addresses are not in this repository. Put them in `~/.config/cleo/remote.env`, or in the file
`$CLEO_REMOTE_CONFIG` names:

```bash
CLEO_REMOTE_HOSTS="name=user@address other=user@address"
```

Each host needs `/srv/cleo` with `mirror.git` (a bare mirror of the public repository: branches and pull
request heads, `gc.auto=0`), empty `cache` and `jobs` folders, and `host.env`. The scripts travel with
every job, and every job refreshes `/srv/cleo/host.sh`, the copy for the clean-up. Install that clean-up
once per host, as `/etc/cron.d/cleo-remote`:

```
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
*/5 * * * * root bash /srv/cleo/host.sh reap >/dev/null 2>&1
```

Without it, machines left behind by a restart stay until the next job is sent. `host.env` sets:

| Name | Meaning |
|---|---|
| `VM_IMAGE` | image of the machine |
| `AGENT_LOCK` | lock file of the slot shared with other projects |
| `CAPACITY_COMMAND` | prints whether the shared queue would start a job now |
| `QUEUE_PROGRAM`, `QUEUE_DIR`, `MAX_AGENT_VMS` | the shared queue, where the host has a queue program |
| `ADMIT_MIN_AVAIL_GIB`, `ADMIT_MAX_CI_VMS` | shared slot without a queue program: free memory needed, and CI machines allowed, at the start |
| `WATCHDOG_MIN_AVAIL_GIB` | a run is stopped when less memory is free (0: never) |
| `QEMU_OOM_SCORE_ADJ` | above 0: the kernel ends our machine before CI's when memory runs out |
| `CI_IDLE_VM_NAME`, `CI_IDLE_VM_GIB` | own slots: pattern for the whole name, and size, of the one CI machine that is not counted; unset: all count |
| `OWN_SLOTS`, `SLOT_MEM_GIB`, `TOTAL_LIMIT_GIB`, `START_FREE_GIB`, `BLOCK_MINUTES`, `GAP_MINUTES` | own slots, see above |
