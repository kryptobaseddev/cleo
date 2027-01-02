#!/usr/bin/env python3
"""
run_council.py — the script side of a Council run. It starts no agents.

  init "<question>" [--task T1234]   make a work folder outside .cleo
  convergence <run-dir>              write phase2_5.md with the ten pairs to answer
  assemble <run-dir>                 build output.md from the phase files
  validate <run-dir>                 check output.md
  finish <run-dir> [--task T1234]    assemble, validate, store in CLEO, read back,
                                     then remove the work folder
  import <runs-dir> [--apply]        take old run folders into the store (dry run
                                     without --apply; the originals stay)

A run is two documents in the CLEO store: `council-run-<id>` (record and
verdict) and `council-run-<id>-transcript` (everything). Find them with
`cleo docs list --type council-run`, `cleo docs list --task <id>` and
`cleo docs query "<words>" --type council-run`.

Without CLEO, or when it refuses, the verdict is still valid: `finish` says
`stored: false` with the reason and keeps the folder for a later `finish`.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import hashlib
import json
import os
import re
import shlex
import shutil
import sys
import tempfile
from dataclasses import asdict
from itertools import combinations
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))
import council_store as store  # noqa: E402
import telemetry  # noqa: E402
from validate import ADVISORS, PEER_REVIEW_ROTATION, Validator, report  # noqa: E402

TITLE_MAX_LEN = 110
SLUGS = telemetry.ADVISOR_FILE_SLUGS

PHASE0_TEMPLATE = """# The Council — {question}

## Evidence pack

<!-- 3–7 items: `path:line | symbol | sha | URL` — one-line rationale. -->

1. ``
2. ``
3. ``
"""


def work_root() -> Path:
    """Where work folders are made: outside every project."""
    return Path(tempfile.gettempdir()).resolve() / "cleo-council"


def _now() -> _dt.datetime:
    return _dt.datetime.now(tz=_dt.timezone.utc)


def _short_id(question: str) -> str:
    """Eight hex characters with a letter in them, so no slug reads as a date."""
    n = 0
    while True:
        rid = hashlib.sha256(f"{question}{_now().isoformat()}{n}".encode()).hexdigest()[:8]
        if re.search("[a-f]", rid):
            return rid
        n += 1


def _read_json(path: Path) -> dict:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _print(result: dict) -> None:
    print(json.dumps(result, indent=2, ensure_ascii=False))


# ─── phase files → output.md ────────────────────────────────────────────────


def phase_files(run_dir: Path) -> list[tuple[str, str, list[str]]]:
    """(group header, section header, accepted file names) in transcript order."""
    parts = [("", "", ["phase0.md"])]
    for a in ADVISORS:
        parts.append(("## Phase 1 — Advisor analyses", f"### Advisor: {a}", [f"phase1-{SLUGS[a]}.md"]))
    for r, e in PEER_REVIEW_ROTATION:
        parts.append(("## Phase 2 — Shuffled peer reviews", f"### {r} reviewing {e}",
                      [f"peer-{SLUGS[r]}-on-{SLUGS[e]}.md", f"phase2-{SLUGS[r]}-reviewing-{SLUGS[e]}.md"]))
    parts.append(("", "## Phase 2.5 — Convergence check", ["phase2_5.md", "phase2-5-convergence.md"]))
    parts.append(("", "## Phase 3 — Chairman's verdict", ["phase3.md", "phase3-chairman.md"]))
    return parts


def assemble(run_dir: Path) -> tuple[str | None, list[str]]:
    """Build the transcript from the phase files. Returns (text, missing files).

    The canonical headers are written here, whatever header a phase file has
    itself, so a numbered list of an advisor never counts as evidence (T15245).
    """
    out: list[str] = []
    missing: list[str] = []
    last_group = ""
    for group, header, names in phase_files(run_dir):
        path = next((run_dir / n for n in names if (run_dir / n).is_file()), None)
        if path is None:
            missing.append(names[0])
            continue
        text = path.read_text(encoding="utf-8").strip()
        if group and group != last_group:
            out.append(group)
        last_group = group
        if header:
            first, _, rest = text.partition("\n")
            wanted = re.sub(r"[^a-z0-9.]+", " ", header.lower()).strip()
            if first.startswith("#") and re.sub(r"[^a-z0-9.]+", " ", first.lower()).strip() == wanted:
                text = rest.strip()
            out.append(header)
        out.append(text)
    return (None, missing) if missing else ("\n\n".join(out) + "\n", [])


# ─── record and verdict document ────────────────────────────────────────────


def _skill_version() -> str | None:
    m = re.search(r"^\s+version:\s*(\S+)", (SCRIPT_DIR.parent / "SKILL.md").read_text(encoding="utf-8"), re.M)
    return m.group(1) if m else None


def agent_usage(run_name: str) -> dict | None:
    """Tokens of the agents of this run, from Claude Code's own session files.

    None when they cannot be found (another harness, no session id): a number
    nobody measured is never written down.
    """
    session = os.environ.get("CLAUDE_CODE_SESSION_ID")
    if not session or not re.fullmatch(r"[\w-]+", session):
        return None
    root = Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude") / "projects"
    marker = re.compile(re.escape(run_name) + r"[/\\]+(phase1|peer|phase3)-?[\w-]*\.md")
    total = {"agents": 0, "input": 0, "cacheWrite": 0, "cacheRead": 0, "output": 0}
    for path in root.glob(f"*/{session}/subagents/agent-*.jsonl"):
        try:
            lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        except OSError:
            continue
        if not lines or not marker.search(lines[0]):
            continue
        usage: dict[str, dict] = {}
        for line in lines:
            if '"usage"' not in line:
                continue
            try:
                message = json.loads(line).get("message")
            except ValueError:
                continue
            if isinstance(message, dict) and isinstance(message.get("usage"), dict):
                usage[message.get("id") or str(len(usage))] = message["usage"]
        total["agents"] += 1
        for u in usage.values():
            total["input"] += u.get("input_tokens") or 0
            total["cacheWrite"] += u.get("cache_creation_input_tokens") or 0
            total["cacheRead"] += u.get("cache_read_input_tokens") or 0
            total["output"] += u.get("output_tokens") or 0
    return total if total["agents"] else None


def build_record(transcript: str, meta: dict, *, task: str | None, decision: str | None,
                 tokens: int | None, wall_clock: float | None, usage: dict | None,
                 finished: str | None) -> dict:
    """The telemetry record plus what ties the run to its task and decision."""
    if tokens is None and usage:
        tokens = usage["input"] + usage["cacheWrite"] + usage["output"]
    record = asdict(telemetry.extract_record(
        transcript, tokens=tokens or None, wall_clock=wall_clock or None,
        extra={"usage": usage, "source_path": meta.get("source")}))
    record["run_id"] = meta["run_id"]
    record["timestamp"] = meta.get("created_at") or finished or record["timestamp"]
    chairman = telemetry._extract_chairman_section(transcript) or ""
    record.update({
        "task": task,
        "decision": decision,
        "finished": finished,
        "scenario": meta.get("scenario"),
        "skill_version": meta.get("skill_version"),
        "recommendation": telemetry._first_paragraph(
            telemetry._extract_phase3_subsection(chairman, "Recommendation") or ""),
        "transcript": store.slug_for(meta["run_id"]) + store.TRANSCRIPT_SUFFIX,
    })
    return record


def doc_title(record: dict) -> str:
    """Date and question. CLEO lists a document by its first heading, so this is that heading."""
    return f"Council {record['timestamp'][:10]}: {' '.join(record['question'].split())}"


def doc_facts(record: dict) -> str:
    """What one searches a run by, in words: `cleo docs query` reads text, not fields."""
    tokens = record["metrics"]["tokens"]
    return " · ".join(filter(None, [
        f"Run {record['run_id']}",
        f"task {record['task']}" if record["task"] else None,
        f"decision {record['decision']}" if record["decision"] else None,
        f"confidence {record['chairman']['confidence']}",
        f"{tokens} tokens" if tokens else None,
        f"transcript {record['transcript']}",
    ]))


def render_document(record: dict, transcript: str) -> str:
    """Facts, verdict, then the record for scripts."""
    body = telemetry.render_verdict(transcript).partition("\n")[2].strip()
    block = json.dumps(record, indent=1, ensure_ascii=False).replace("```", "`\\u0060`")
    return f"# {doc_title(record)}\n\n{doc_facts(record)}\n\n{body}\n\n{store.RECORD_HEAD}{block}\n```\n"


def store_run(record: dict, transcript: str, owner: str, cwd: Path | None) -> str | None:
    """Store both documents. None when both read back the same, else the reason."""
    slug = store.slug_for(record["run_id"])
    title = doc_title(record)[:TITLE_MAX_LEN]
    # Transcript first: a stored verdict then never points at a missing one.
    return (store.put_document(slug + store.TRANSCRIPT_SUFFIX, f"{title} (transcript)",
                               f"Full transcript of {slug}", transcript, owner, cwd)
            or store.put_document(slug, title, doc_facts(record), render_document(record, transcript), owner, cwd))


# ─── commands ───────────────────────────────────────────────────────────────


def cmd_init(args) -> int:
    rid = _short_id(args.question)
    now = _now()
    run_dir = (Path(args.runs_dir) if args.runs_dir else work_root()) / f"{now:%Y%m%dT%H%M%SZ}-{rid}"
    run_dir.mkdir(parents=True)
    (run_dir / "phase0.md").write_text(PHASE0_TEMPLATE.format(question=args.question), encoding="utf-8")
    (run_dir / "run.json").write_text(json.dumps({
        "run_id": rid,
        "created_at": now.isoformat(timespec="seconds"),
        "question": args.question,
        "scenario": args.scenario,
        "task": args.task,
        "project": str(Path.cwd()),
        "skill_version": _skill_version(),
    }, indent=2), encoding="utf-8")
    _print({"runId": rid, "runDir": str(run_dir), "next": f"write the evidence pack into {run_dir / 'phase0.md'}"})
    return 0


def cmd_convergence(args) -> int:
    run_dir = Path(args.run_dir)
    found = telemetry.extract_phase_2_5(run_dir)
    if found["missing_advisors"]:
        print(f"No sharpest point from: {', '.join(found['missing_advisors'])}", file=sys.stderr)
        return 1
    rows = "\n".join(f"| {a} ~ {b} |  |  |" for a, b in combinations(ADVISORS, 2))
    points = "\n".join(f"- **{p['advisor']}:** {p['sentence']}" for p in found["sharpest_points"])
    (run_dir / "phase2_5.md").write_text(
        f"## Phase 2.5 — Convergence check\n\n{points}\n\n| Pair | Answer | Why |\n|---|---|---|\n{rows}\n",
        encoding="utf-8")
    _print({"file": str(run_dir / "phase2_5.md"),
            "next": "answer each pair: same | same subject | different, and say why in a few words"})
    return 0


def _load_transcript(run_dir: Path) -> tuple[str | None, list[str]]:
    """The newer of output.md and the phase files, so no hand edit is lost."""
    output = run_dir / "output.md"
    if output.is_file():
        written = output.stat().st_mtime
        names = {n for _, _, ns in phase_files(run_dir) for n in ns}
        if all((run_dir / n).stat().st_mtime <= written for n in names if (run_dir / n).is_file()):
            return output.read_text(encoding="utf-8"), []
    return assemble(run_dir)


def cmd_assemble(args) -> int:
    run_dir = Path(args.run_dir)
    text, missing = assemble(run_dir)
    if text is None:
        print(f"Missing phase files: {', '.join(missing)}", file=sys.stderr)
        return 1
    (run_dir / "output.md").write_text(text, encoding="utf-8")
    print(run_dir / "output.md")
    return 0


def cmd_validate(args) -> int:
    path = Path(args.run_dir) / "output.md"
    if not path.is_file():
        print(f"{path} not found. Run assemble first.", file=sys.stderr)
        return 2
    violations = Validator(path.read_text(encoding="utf-8")).validate()
    print(report(violations, as_json=args.json))
    return int(any(v.kind == "structural" for v in violations))


def _own_files(run_dir: Path) -> set[str]:
    names = {n for _, _, ns in phase_files(run_dir) for n in ns}
    return names | {"output.md", "verdict.md", "run.json", ".DS_Store"}


def cmd_finish(args) -> int:
    run_dir = Path(args.run_dir).resolve()
    meta = _read_json(run_dir / "run.json")
    if not meta.get("run_id"):
        print(f"{run_dir / 'run.json'} has no run_id. Make the folder with init.", file=sys.stderr)
        return 2
    transcript, missing = _load_transcript(run_dir)
    if transcript is None:
        print(f"Missing phase files: {', '.join(missing)}", file=sys.stderr)
        return 1
    (run_dir / "output.md").write_text(transcript, encoding="utf-8")
    violations = Validator(transcript).validate()
    if any(v.kind == "structural" for v in violations):
        print(report(violations), file=sys.stderr)
        return 1
    convergence = telemetry._extract_convergence(transcript)
    if convergence["unanswered"]:
        print("Phase 2.5: these pairs have no answer (same | same subject | different): "
              + "; ".join(convergence["unanswered"])
              + f"\nWrite the table with: run_council.py convergence {run_dir}", file=sys.stderr)
        return 1

    project = Path(meta["project"]) if meta.get("project") and Path(meta["project"]).is_dir() else None
    task = args.task or meta.get("task")
    wall = args.wall_clock
    finished = _now()
    if wall is None and meta.get("created_at"):
        wall = (finished - _dt.datetime.fromisoformat(meta["created_at"])).total_seconds()
    record = build_record(transcript, meta, task=task, decision=args.decision, tokens=args.tokens,
                          wall_clock=wall, usage=agent_usage(run_dir.name),
                          finished=finished.isoformat(timespec="seconds"))
    (run_dir / "verdict.md").write_text(render_document(record, transcript), encoding="utf-8")

    slug = store.slug_for(record["run_id"])
    result = {"valid": True, "stored": False, "runId": record["run_id"],
              "convergenceFlag": convergence["flag"], "sharedSubject": convergence["shared_subject"],
              "tldr": telemetry.render_tldr(transcript)}
    if args.no_store:
        reason = "--no-store"
    else:
        owner = store.resolve_owner(task, project)
        reason = ("no owner: pass --task <id> or start a cleo session" if owner is None
                  else store_run(record, transcript, owner, project))
    if reason is not None:
        later = shlex.join(["python3", str(Path(__file__).resolve()), "finish", str(run_dir)]
                           + (["--task", task] if task else []))
        warning = (f"THIS RUN IS NOT STORED IN CLEO. Reason: {reason}\n"
                   f"Its files: {run_dir} (a temporary folder is cleaned up by the system)\n"
                   f"Store it later with: {later}")
        # First in the result and on stderr: exit code 0 says only that the verdict is valid.
        result = {"warning": warning, **result, "reason": reason, "runDir": str(run_dir),
                  "verdict": str(run_dir / "verdict.md"), "storeLater": later}
        print(warning, file=sys.stderr)
        _print(result)
        return 0

    result.update({"stored": True, "slug": slug, "transcript": slug + store.TRANSCRIPT_SUFFIX,
                   "read": f"cleo docs fetch {slug} --content"})
    if task and not args.decision:
        result["decide"] = (f"cleo memory decision-store --decided-by council --linked-task {task} "
                            f"--decision \"<what was decided>\" --rationale \"{slug}: <why>\"")
    extra = sorted(str(p.relative_to(run_dir)) for p in run_dir.rglob("*")
                   if p.is_file() and str(p.relative_to(run_dir)) not in _own_files(run_dir))
    if args.keep or extra or run_dir.parent != work_root():
        result["runDir"] = str(run_dir)
        if extra:
            result["notStored"] = extra
    else:
        shutil.rmtree(run_dir)
    _print(result)
    return 0


# ─── old run folders (T16881) ───────────────────────────────────────────────


def _missing_parts(run_dir: Path, transcript: str) -> list[tuple[str, str]]:
    """Phase files with a line the transcript does not have."""
    lines = {line.strip() for line in transcript.splitlines()}
    return [(p.name, p.read_text(encoding="utf-8"))
            for p in (next((run_dir / n for n in names if (run_dir / n).is_file()), None)
                      for _, _, names in phase_files(run_dir))
            if p and any(line.strip() and line.strip() not in lines and not line.startswith("#")
                         for line in p.read_text(encoding="utf-8").splitlines())]


def plan_import(run_dir: Path, index: dict, stored: dict[str, list[dict]], tasks: dict) -> dict:
    """What the import of one folder would store. Reads only."""
    meta = {**index, **_read_json(run_dir / "run.json")}
    rid = meta.get("run_id") or run_dir.name.split("-")[-1]
    plan: dict = {"runId": rid, "folder": str(run_dir), "files": [], "action": "skip"}
    for p in sorted(x for x in run_dir.rglob("*") if x.is_file() and not x.is_symlink()):
        rel = p.relative_to(run_dir)
        data = p.stat()
        row = {"file": str(rel), "bytes": data.st_size,
               "date": _dt.datetime.fromtimestamp(data.st_mtime, _dt.timezone.utc).isoformat(timespec="seconds")}
        if rel.parts[0] == ".cleo":
            row["use"] = "not a document: leave for the archive"
        else:
            same = stored.get(hashlib.sha256(p.read_bytes()).hexdigest(), [])
            row["storedAs"] = [d.get("slug") or d["id"] for d in same]
            known = str(rel) in _own_files(run_dir) or rel.name == "tldr.md"
            row["use"] = ("part of the run" if known else "stored already" if same
                          else "not part of the run: store it on its own")
        plan["files"].append(row)
    output = run_dir / "output.md"
    if not output.is_file():
        plan["reason"] = "no output.md: the run was not finished"
        return plan
    transcript = output.read_text(encoding="utf-8")
    if any(v.kind == "structural" for v in Validator(transcript).validate()):
        plan["reason"] = "output.md is not a complete run"
        return plan
    started = _dt.datetime.strptime(run_dir.name.split("-")[0], "%Y%m%dT%H%M%SZ").replace(tzinfo=_dt.timezone.utc)
    meta.update({"run_id": rid, "source": str(run_dir),
                 "created_at": started.isoformat(timespec="seconds")})
    record = build_record(transcript, meta, task=tasks.get(rid), decision=None, tokens=meta.get("tokens"),
                          wall_clock=meta.get("wall_clock_seconds"), usage=None, finished=meta.get("ingested_at"))
    differing = _missing_parts(run_dir, transcript)
    if differing:
        transcript = transcript.rstrip("\n") + "\n\n## Phase files that differ from the text above\n" + "".join(
            f"\n### {name}\n\n{text.strip()}\n" for name, text in differing)
    slug = store.slug_for(rid)
    held = {d.get("slug"): d for rows in stored.values() for d in rows}
    kind = (held.get(slug) or {}).get("type")
    plan.update({
        "action": "update" if slug in held else "add", "slug": slug, "title": doc_title(record),
        "task": tasks.get(rid), "differingParts": [n for n, _ in differing],
        "verdictBytes": len(render_document(record, transcript).encode()),
        "transcriptBytes": len(transcript.encode()),
    })
    if kind and kind != store.DOC_KIND:
        plan["note"] = f"the slug holds a {kind}; its text stays as an older version and the kind stays {kind}"
    plan["_record"], plan["_transcript"] = record, transcript
    return plan


def cmd_import(args) -> int:
    runs_dir = Path(args.runs_dir)
    folders = sorted(d for d in runs_dir.iterdir()
                     if d.is_dir() and re.fullmatch(r"\d{8}T\d{6}Z-[0-9a-f]{8}", d.name)) if runs_dir.is_dir() else []
    if not folders:
        print(f"No run folders in {runs_dir}", file=sys.stderr)
        return 1
    rows = store.list_documents()
    if rows is None:
        print("CLEO does not answer, so what is stored already is unknown. Nothing done.", file=sys.stderr)
        return 1
    stored: dict[str, list[dict]] = {}
    for row in rows:
        stored.setdefault(row.get("sha256", ""), []).append(row)
    index = {}
    if (runs_dir / "INDEX.jsonl").is_file():
        for line in (runs_dir / "INDEX.jsonl").read_text(encoding="utf-8").splitlines():
            try:
                entry = json.loads(line)
                index[entry["run_id"]] = entry
            except (ValueError, KeyError, TypeError):
                print(f"INDEX.jsonl: unreadable line {line[:80]}", file=sys.stderr)
    tasks = _read_json(Path(args.tasks)) if args.tasks else {}
    plans = [plan_import(d, index.get(d.name.split("-")[-1], {}), stored, tasks) for d in folders]
    failed = 0
    for plan in plans:
        record, transcript = plan.pop("_record", None), plan.pop("_transcript", None)
        if not args.apply or record is None:
            continue
        owner = plan["task"] or args.owner
        reason = store_run(record, transcript, owner, None) if owner else "no task in --tasks and no --owner"
        plan["stored"] = reason is None
        if reason:
            plan["reason"] = reason
            failed += 1
    _print({"dryRun": not args.apply, "runs": len(plans),
            "add": sum(p["action"] == "add" for p in plans),
            "update": sum(p["action"] == "update" for p in plans),
            "skip": sum(p["action"] == "skip" for p in plans), "failed": failed, "plans": plans})
    return int(failed > 0)


def main() -> None:
    parser = argparse.ArgumentParser(description="Council run driver.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("init", help="Make a work folder for a run.")
    p.add_argument("question", help="Restated question (one sentence).")
    p.add_argument("--task", help="Task the run belongs to; owns the stored documents.")
    p.add_argument("--scenario", default="baseline", help="Tag for analyze_runs.py.")
    p.add_argument("--runs-dir", help="Another parent folder; finish then keeps the run folder.")
    p.set_defaults(func=cmd_init)

    for name, func, text in (("convergence", cmd_convergence, "Write phase2_5.md with the ten pairs to answer."),
                             ("assemble", cmd_assemble, "Build output.md from the phase files."),
                             ("validate", cmd_validate, "Check output.md.")):
        p = sub.add_parser(name, help=text)
        p.add_argument("run_dir")
        if name == "validate":
            p.add_argument("--json", action="store_true")
        p.set_defaults(func=func)

    p = sub.add_parser("finish", aliases=["ingest"], help="Assemble, validate, store, read back.")
    p.add_argument("run_dir")
    p.add_argument("--task", "--owner", dest="task", help="Task the run belongs to (default: the one of init).")
    p.add_argument("--decision", help="Decision id (D1234) this verdict led to.")
    p.add_argument("--tokens", type=int, help="Only when measured; read from Claude Code's files by default.")
    p.add_argument("--wall-clock", type=float, help="Seconds (default: since init).")
    p.add_argument("--no-store", action="store_true", help="Do not write to CLEO; keep the folder.")
    p.add_argument("--keep", action="store_true", help="Keep the work folder after storing.")
    p.set_defaults(func=cmd_finish)

    p = sub.add_parser("import", help="Take old run folders into the store (dry run by default).")
    p.add_argument("runs_dir")
    p.add_argument("--tasks", help="JSON file {run id: task id}.")
    p.add_argument("--owner", help="Owner for runs without a task in --tasks.")
    p.add_argument("--apply", action="store_true", help="Store them. The originals are never changed.")
    p.set_defaults(func=cmd_import)

    args = parser.parse_args()
    sys.exit(args.func(args))


if __name__ == "__main__":
    main()
