#!/usr/bin/env python3
"""Write <job>/manifest.json: which commit ran, what ran, every exit code and the sha256 of every log.

Usage: manifest.py <job dir> <vm> <vm deleted: true|false|unknown> <exit code> <start, unix seconds>
"""
import hashlib
import json
from pathlib import Path
import sys
import time

job, vm, deleted, code, start = Path(sys.argv[1]), sys.argv[2], sys.argv[3], int(sys.argv[4]), int(sys.argv[5])
results = job / "results"


def text(path):
    return path.read_text(errors="replace").strip() if path.exists() else None


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None


def utc(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))


spec = dict(line.split("=", 1) for line in (text(job / "spec.env") or "").splitlines() if "=" in line)
tests = (text(job / "test.txt") or "").splitlines()
steps = {
    path.stem: {"exit": int(text(path) or 99), "logSha256": sha256(path.with_suffix(".log"))}
    for path in sorted(results.glob("*.exit"))
}
counts = None
try:
    report = json.loads(text(results / "vitest.json") or "null")
    counts = report and {key: report[key] for key in ("numTotalTests", "numPassedTests", "numFailedTests", "numPendingTests")}
except (ValueError, KeyError):
    counts = None
requested = (["test"] if tests else []) + (["cmd"] if (job / "cmd.sh").exists() else [])
requested += [name for name, key in (("typecheck", "TYPECHECK"), ("build", "BUILD"), ("studio", "STUDIO")) if spec.get(key) == "1"]
# Exit 0 counts only when every requested step really left a result.
if code == 0 and not all(steps.get(name, {}).get("exit") == 0 for name in requested):
    code = 98

manifest = {
    "schema": "cleo-remote-run/v1",
    "job": job.name,
    "sha": spec.get("SHA"),
    "commitVerifiedInVm": text(results / "tree-sha.txt") == spec.get("SHA"),
    "trackedChangesAfterRun": (text(results / "tracked-changes.txt") or "").splitlines(),
    "frozenLock": text(results / "frozen-lock.txt") == "true",
    "requestedBy": spec.get("REQUESTED_BY"),
    "requested": requested,
    "testFiles": tests,
    "cmdSha256": sha256(job / "cmd.sh"),
    "steps": steps,
    "vitest": counts,
    "vitestReportSha256": sha256(results / "vitest.json"),
    "phases": (text(results / "phases.txt") or "").splitlines(),
    "fatal": text(results / "fatal.txt"),
    "runner": {name: sha256(job / name) for name in ("host.sh", "slots.py", "vm.sh", "manifest.py")},
    "vm": {"name": vm, "memGiB": spec.get("MEM_GIB"), "cpus": spec.get("CPUS"), "deleted": deleted == "true"},
    "commitRemoved": not (job / "private.git").exists(),
    "exitCode": code,
    "startedAt": utc(start),
    "endedAt": utc(time.time()),
}
part = job / "manifest.json.part"
part.write_text(json.dumps(manifest, indent=2) + "\n")
part.replace(job / "manifest.json")
