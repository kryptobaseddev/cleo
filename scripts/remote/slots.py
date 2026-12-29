#!/usr/bin/env python3
"""CLEO's own VM slots on a host whose first job is CI. host.sh uses it when host.env sets OWN_SLOTS.

slots.py run <job> <vm> <GiB> <short: 0|1> <minutes> <command...>    wait for a slot, then run the command in it
slots.py check <vm>                                              exit 3 when this VM has to make room
slots.py capacity                                                one line: would a job start now?
slots.py free <who> | resume                                     stop our VMs and start none | start again

Limits come from the environment (host.env). A lock lives as long as the process that holds it, so a
killed job frees its slot without any cleanup. Our VMs follow each other for at most BLOCK_MINUTES, then the
host is left to others for GAP_MINUTES. <minutes> is what must be left of a running block for the job to start;
until then later jobs that fit go ahead, and in a new block the job that came first is first again.
OWN_SLOT_DIR/first, one job id per line, is the operator's list of jobs that go before all others.
"""
import contextlib
import fcntl
import json
import os
import re
from pathlib import Path
import signal
import subprocess
import sys
import time

# host.sh: before a test or command of the job ran, the VM failed (76) or had to make room (77).
NOT_STARTED, MADE_ROOM = 76, 77
ATTEMPTS = 3  # for a VM that fails; making room for others is no fault and does not count
SHORT_JOB_HEAD_START = 7200  # seconds: a short job may pass a long one, but not for ever


def gib(text):
    if not (isinstance(text, str) and text.endswith("GiB")):
        raise ValueError(f"unknown memory limit {text}")
    return float(text[:-3])


def committed(vms, ours):
    """GiB that all VMs may use, counting ours from the moment they own a slot."""
    listed = {vm["name"] for vm in vms}
    return sum(vm["limit"] for vm in vms) + sum(mem for name, mem in ours.items() if name not in listed)


def busy_ci(vms, conf):
    """How many CI machines count as busy: all but one that matches the idle machine of host.env in name and
    size. Whatever does not match exactly, and every further one, counts."""
    ci = [vm for vm in vms if vm["name"].startswith("ci-")]
    try:
        idle = any(re.fullmatch(conf["idle_name"], vm["name"]) and f"{vm['limit']:g}" == conf["idle_gib"] for vm in ci)
    except re.error:
        idle = False
    return len(ci) - idle


def refusal(vms, ours, mem, available, shared_held, conf):
    """Why a VM of mem GiB may not start now, or an empty string."""
    used = {vm["name"]: vm["used"] for vm in vms}
    ci = busy_ci(vms, conf)
    others = [vm for vm in vms if not vm["name"].startswith("ci-") and vm["name"] not in ours]
    if shared_held and not others:
        return "a job of the shared agent slot goes first"
    if 0 <= conf["max_ci"] < ci:
        return f"CI is busy: {ci} VMs"
    if committed(vms, ours) + mem > conf["total"]:
        return f"all VMs together would pass {conf['total']} GiB"
    # A VM takes its memory step by step: what ours have not touched yet is not free.
    free = available - sum(size - used.get(name, 0) for name, size in ours.items()) - mem
    return "" if free >= conf["start_free"] else f"only {free:.0f} GiB would stay free"


def must_stop(vm, vms, ours, starts, available, conf):
    """CI goes first: the newest of our VMs makes room, one at a time."""
    pressed = committed(vms, ours) > conf["total"] or available < conf["min_available"]
    return pressed and vm in starts and starts[vm] == max(starts.values())


def order(job, ticket, first, left=0):
    """Sort key: jobs whose VM failed, the operator's list, then short jobs, then arrival. A new block (left is None) opens with the
    job that came first: behind a short one, a job that needs most of a block would never fit."""
    head_start = SHORT_JOB_HEAD_START if ticket["short"] and left is not None else 0
    place = -1 if ticket.get("again") else first.index(job) if job in first else len(first)
    return (place, ticket["at"] - head_start)


def fits(ticket, left):
    """Whether the job can start in what is left of the block. A ticket of an older version has no minutes."""
    return left is None or ticket.get("minutes", 0) * 60 <= left


def available_gib():
    line = next(l for l in Path("/proc/meminfo").read_text().splitlines() if l.startswith("MemAvailable:"))
    return int(line.split()[1]) / 1048576


def list_vms():
    out = subprocess.run(["incus", "list", "--format", "json"], stdin=subprocess.DEVNULL,
                         capture_output=True, text=True, timeout=60, check=True).stdout
    return [{"name": vm["name"], "limit": gib((vm.get("expanded_config") or {}).get("limits.memory")),
             "used": (((vm.get("state") or {}).get("memory") or {}).get("usage") or 0) / 2**30} for vm in json.loads(out)]


def held(path):
    with path.open("a+") as probe:
        try:
            fcntl.flock(probe, fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            return True
    return False


class Slots:
    def __init__(self, env):
        self.root = Path(env.get("OWN_SLOT_DIR", "/srv/cleo/slots"))
        self.root.mkdir(parents=True, exist_ok=True)
        self.count = int(env["OWN_SLOTS"])
        self.shared = Path(env["AGENT_LOCK"])
        self.gap = int(env.get("GAP_MINUTES", 0)) * 60
        self.block = int(env.get("BLOCK_MINUTES", 60)) * 60
        self.block_start = self.root / "block"
        self.hold = self.root / "hold"
        self.conf = {"total": int(env["TOTAL_LIMIT_GIB"]), "start_free": int(env["START_FREE_GIB"]),
                     "max_ci": int(env.get("ADMIT_MAX_CI_VMS", -1)),
                     "idle_name": env.get("CI_IDLE_VM_NAME", ""), "idle_gib": env.get("CI_IDLE_VM_GIB", ""),
                     "min_available": int(env.get("WATCHDOG_MIN_AVAIL_GIB", 0))}

    @contextlib.contextmanager
    def guard(self):
        with (self.root / "admit.lock").open("a+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            yield

    def running(self):
        infos = [json.loads((self.root / f"{n}.json").read_text()) for n in range(self.count) if held(self.root / f"{n}.lock")]
        return {i["vm"]: i["mem"] for i in infos}, {i["vm"]: i["at"] for i in infos}

    def waiting(self):
        """Tickets in their order; those that do not fit into the running block come after all others."""
        left = self.block_left() if self.gap else 0
        live = {}
        for path in self.root.glob("*.ticket"):
            if held(path):
                live[path] = json.loads(path.read_text())
            else:
                path.unlink()
        first = self.root / "first"
        first = first.read_text().split() if first.exists() else []
        return sorted(live, key=lambda path: (self.gap > 0 and not fits(live[path], left), *order(path.stem, live[path], first, left)))

    def last_end(self):
        """When our last VM ended. A slot whose job was killed ends when we see it."""
        ends = [0]
        for n in range(self.count):
            info = self.root / f"{n}.json"
            if info.exists() and not held(self.root / f"{n}.lock"):
                last = json.loads(info.read_text())
                if "end" not in last:
                    last["end"] = time.time()
                    info.write_text(json.dumps(last))
                ends.append(last["end"])
        return max(ends)

    def block_left(self):
        """Seconds left of the running block, or None when a new one may begin."""
        if not self.gap or (not self.running()[0] and time.time() - self.last_end() >= self.gap):
            return None
        start = float(self.block_start.read_text()) if self.block_start.exists() else 0
        return start + self.block - time.time()

    def why_not(self, mem, minutes):
        if self.hold.exists():
            hours = (time.time() - self.hold.stat().st_mtime) / 3600
            return f"kept free by {self.hold.read_text().strip() or 'an operator'} for {hours:.0f} h, until: run resume"
        ours, _ = self.running()
        if len(ours) >= self.count:
            return f"all {self.count} slots are taken"
        left = self.block_left()
        if left is not None and left < minutes * 60:
            return "the gap for other projects' jobs"
        try:
            return refusal(list_vms(), ours, mem, available_gib(), held(self.shared), self.conf)
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            return f"cannot read the VM list: {error}"

    def take(self, ticket, vm, mem, minutes):
        """Reserve a slot: (open lock, "") or (None, reason)."""
        with self.guard():
            if self.waiting()[0] != ticket:
                return None, "earlier jobs wait"
            why = self.why_not(mem, minutes)
            if why:
                return None, why
            if self.block_left() is None:
                self.block_start.write_text(str(time.time()))
            n = next(n for n in range(self.count) if not held(self.root / f"{n}.lock"))
            (self.root / f"{n}.json").write_text(json.dumps({"vm": vm, "mem": mem, "at": time.time()}))
            slot = (self.root / f"{n}.lock").open("a+")
            fcntl.flock(slot, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return slot, ""

    def run(self, job, vm, mem, short, minutes, command):
        path = self.root / f"{job}.ticket"
        at = time.time()

        def queue(again):
            ticket = path.open("w+")  # one that a killed process left is replaced
            json.dump({"at": at, "short": short, "minutes": minutes, "again": again}, ticket)
            ticket.flush()
            fcntl.flock(ticket, fcntl.LOCK_EX)
            return ticket

        with self.guard():
            ticket = queue(False)
        child, stopped = None, 0

        def stop(signum, _frame):
            nonlocal stopped
            stopped = signum
            if child:
                child.terminate()

        for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(sig, stop)
        attempt = 1
        while True:
            slot = last = None
            while not stopped and not slot:
                slot, why = self.take(path, vm, mem, minutes)
                if not slot:
                    if why != last:
                        print("WAIT", why, flush=True)
                    last = why
                    time.sleep(3)
            path.unlink(missing_ok=True)
            ticket.close()
            if stopped:
                if slot:
                    slot.close()
                return 128 + stopped
            child = subprocess.Popen(command, stdin=subprocess.DEVNULL, pass_fds=(slot.fileno(),))
            if stopped:
                child.terminate()
            code = child.wait()
            child = None
            again = not stopped and (code == MADE_ROOM or (code == NOT_STARTED and attempt < ATTEMPTS))
            with self.guard():
                if again:
                    ticket = queue(True)  # before the slot is free, so that nobody passes
                slot.close()
                self.last_end()  # notes it
            if not again:
                return code
            attempt += code == NOT_STARTED
            print(f"AGAIN attempt {attempt} of {ATTEMPTS}", flush=True)


def main(argv):
    slots = Slots(os.environ)
    if argv[0] == "run":
        return slots.run(argv[1], argv[2], int(argv[3]), argv[4] == "1", int(argv[5]), argv[6:])
    with slots.guard():
        if argv[0] == "free":
            slots.hold.write_text(argv[1] if len(argv) > 1 else "")
            return 0
        if argv[0] == "resume":
            slots.hold.unlink(missing_ok=True)
            return 0
        if argv[0] == "check":
            left = slots.block_left()
            if slots.hold.exists() or (left is not None and left < 60):  # the last minute is for the clean-up
                return 3
            ours, starts = slots.running()
            return 3 if must_stop(argv[1], list_vms(), ours, starts, available_gib(), slots.conf) else 0
        ours, waiting = slots.running()[0], len(slots.waiting())
        why = slots.why_not(int(os.environ["SLOT_MEM_GIB"]), 25) or ("earlier jobs wait" if waiting else "")
        print(f"ADMIT={int(not why)} RUNNING={len(ours)}/{slots.count} WAITING={waiting} WHY={why or 'ready'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
