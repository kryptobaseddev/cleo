# Remote test runs

Run tests, the type check, a build or a command for an exact commit on a runner host instead of the
development machine. Each run gets a virtual machine of its own, which is deleted at the end, also
after a timeout or a kill. Only committed work is tested: commit first, then run.

```bash
scripts/remote/run --as <name> --test packages/core/src/tasks/__tests__/x.test.ts   # repeat --test for more files
scripts/remote/run --sha <commit> --typecheck
scripts/remote/run --build --cmd 'node packages/cleo/dist/cli/index.js version'
scripts/remote/run --help                                                           # every option
```

The command waits, prints the result and exits with it: 0 every step passed, 1 a step failed, 2 usage
error, 3 the commit did not reach the host, 75 the host's CI needed the room (run it again), 124 over
45 minutes. `--no-wait` returns at once; `scripts/remote/run wait <job>` collects the result later.
`scripts/remote/run capacity` shows whether each host would start a job now.

## Results

`.cleo-remote/<job>/` in the checkout holds:

- `manifest.json`: the commit (checked inside the machine), the files and steps, every exit code, the
  sha256 of every log, the test counts, tracked files a step changed, and whether the machine was deleted;
- `results/`: one log per step, and `vitest.json`;
- `host.log`: queue wait, start and stop.

A named test file that did not run makes the run fail. `results/vitest.json` uses paths relative to the
repository, the form a `test-run:` evidence atom reads. CLEO checks that report, not the manifest.

## Private commits

A commit GitHub does not have goes only to the host, into a repository of that one job. It is deleted
when the job ends, and its build output is never cached. The logs are deleted from the host once
`run` or `run wait` has fetched them; a job nobody waits for is swept after 7 days, on the next run.

## Sharing the hosts

The queue, the slots and the limits belong to the hosts and are shared with other projects and with
their CI, which goes first. A run waits for its turn; the wait does not count against the 45 minutes.
More than 8 GiB (`--mem`) takes both slots of a host, so use it only when 8 GiB is not enough.

## Setting up a host

Host addresses are not in this repository. They come from `GCI_HOSTS="name=user@address=..."` in the
file `$CLEO_REMOTE_CONFIG` names. Each host needs `/srv/cleo` with `mirror.git` (a bare mirror of the
public repository: branches and pull request heads, `gc.auto=0`), empty `cache` and `jobs` folders,
and `host.env` with `VM_IMAGE`, `AGENT_LOCK`, `CAPACITY_COMMAND` and, where the host has a queue
program, `QUEUE_PROGRAM` and `QUEUE_DIR`. The scripts travel with every job, so there is nothing to
update on the host.
