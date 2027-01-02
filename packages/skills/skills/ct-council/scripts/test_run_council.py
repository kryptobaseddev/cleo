"""End-to-end tests of run_council.py against a fake `cleo` (T16893, T16881)."""

from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest
from itertools import combinations
from pathlib import Path
from unittest import mock

SCRIPTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPTS_DIR))
import analyze_runs  # noqa: E402
import council_store  # noqa: E402
import run_council  # noqa: E402

VALID = (SCRIPTS_DIR / "fixtures" / "valid.md").read_text(encoding="utf-8")


class FakeCleo:
    """Keeps documents like `cleo docs`; `broken` is how it refuses."""

    def __init__(self):
        self.docs: dict[str, dict] = {}
        self.calls: list[list[str]] = []
        self.broken: str | None = None

    def __call__(self, cmd, **kw):
        self.calls.append(cmd)
        if self.broken == "missing":
            raise OSError("No such file: cleo")
        if self.broken == "hung":
            raise subprocess.TimeoutExpired(cmd, 1)

        def done(code=0, out=""):
            return subprocess.CompletedProcess(cmd, code, stdout=out, stderr="")

        verb = cmd[1:3]
        if verb == ["session", "status"]:
            return done(out="")
        if verb == ["docs", "fetch"]:
            doc = self.docs.get(cmd[3])
            return done(out=doc["text"]) if doc else done(4, "E_NOT_FOUND")
        if verb == ["docs", "list"]:
            kind = cmd[cmd.index("--type") + 1] if "--type" in cmd else None
            rows = [{"id": s, "slug": s, "type": d["type"], "sha256": hashlib.sha256(d["text"].encode()).hexdigest()}
                    for s, d in self.docs.items() if kind in (None, d["type"])]
            return done(out=json.dumps({"data": {"attachments": rows}}))
        if self.broken == "refuses":
            return done(1, "E_BOOM")
        if verb == ["docs", "add"]:
            slug = cmd[cmd.index("--slug") + 1]
            if slug in self.docs:
                return done(1, "E_SLUG_RESERVED")
            title = next(a[8:] for a in cmd if a.startswith("--title="))
            self.docs[slug] = {"text": kw["input"], "type": cmd[cmd.index("--type") + 1], "owner": cmd[3], "title": title}
            return done()
        if verb == ["docs", "update"]:
            self.docs[cmd[3]]["text"] = kw["input"]
            return done()
        raise AssertionError(cmd)


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="council-test-")).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.cleo = FakeCleo()
        env = {k: v for k, v in os.environ.items() if k not in ("CLEO_SESSION_ID", "CLAUDE_CODE_SESSION_ID")}
        for p in (mock.patch.object(council_store.subprocess, "run", self.cleo),
                  mock.patch.object(run_council.tempfile, "gettempdir", return_value=str(self.tmp)),
                  mock.patch.dict(os.environ, env, clear=True)):
            p.start()
            self.addCleanup(p.stop)

    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.object(sys, "argv", ["run_council.py", *map(str, argv)]), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err), \
                self.assertRaises(SystemExit) as stop:
            run_council.main()
        text = out.getvalue()
        return stop.exception.code, json.loads(text) if text.startswith("{") else text, err.getvalue()

    def write_phases(self, run_dir, *, answered=True, headers=True):
        """Cut the valid fixture into phase files, as the agents write them."""
        def cut(start, *ends):
            body = VALID[VALID.index(start):]
            stops = [body.find(e, len(start)) for e in ends]
            body = body[: min([s for s in stops if s > 0], default=len(body))].strip()
            return body if headers else body.partition("\n")[2].strip()
        for _, header, names in run_council.phase_files(run_dir):
            if not header:
                text = VALID[: VALID.index("## Phase 1")].strip()
            elif header.startswith("###"):
                text = cut(header, "\n### Advisor:", "\n## Phase", *(f"\n### {a} reviewing" for a in run_council.ADVISORS))
            else:
                text = cut(header, "\n## Phase")
            (run_dir / names[0]).write_text(text, encoding="utf-8")
        if not answered:
            (run_dir / "phase2_5.md").write_text("## Phase 2.5 — Convergence check\n\nNo flag raised.\n", encoding="utf-8")
        else:
            rows = "\n".join(f"| {a} ~ {b} | different | other subject |" for a, b in combinations(run_council.ADVISORS, 2))
            (run_dir / "phase2_5.md").write_text(f"## Phase 2.5 — Convergence check\n\n{rows}\n", encoding="utf-8")

    def new_run(self, **kw):
        _, made, _ = self.run_cli("init", "Should we retry on timeout in the client?", "--task", "T1")
        run_dir = Path(made["runDir"])
        self.write_phases(run_dir, **kw)
        return made["runId"], run_dir


class TestFinish(Base):
    def test_stores_two_documents_and_removes_the_work_folder(self):
        rid, run_dir = self.new_run()
        self.assertNotIn(".cleo", run_dir.parts)
        code, result, _ = self.run_cli("finish", run_dir, "--decision", "D7")
        self.assertEqual((code, result["stored"]), (0, True))
        self.assertFalse(run_dir.exists())
        doc = self.cleo.docs[f"council-run-{rid}"]
        self.assertEqual((doc["type"], doc["owner"]), ("council-run", "T1"))
        record = council_store.parse_record(doc["text"])
        self.assertEqual((record["run_id"], record["task"], record["decision"]), (rid, "T1", "D7"))
        self.assertEqual(record["advisors"]["Contrarian"]["gate_pass_count"], 4)
        self.assertIs(record["convergence"]["flag"], False)
        self.assertIsNone(record["metrics"]["tokens"])
        self.assertTrue(record["recommendation"].startswith("Do not ship retries alone"))
        self.assertLess(doc["text"].index("### Recommendation"), doc["text"].index("## Record"))
        self.assertIn("task T1 · decision D7", doc["text"])
        self.assertIn("### Advisor: Executor", self.cleo.docs[record["transcript"]]["text"])

    def test_without_cleo_the_verdict_stands_and_a_later_finish_stores_it(self):
        for broken in ("missing", "hung", "refuses"):
            with self.subTest(broken):
                rid, run_dir = self.new_run()
                self.cleo.broken = broken
                code, result, err = self.run_cli("finish", run_dir)
                self.assertEqual((code, result["valid"], result["stored"]), (0, True, False))
                self.assertEqual(next(iter(result)), "warning")
                for text in (err, result["warning"]):
                    self.assertIn("NOT STORED IN CLEO", text)
                    self.assertIn(str(run_dir), text)
                    self.assertIn(result["storeLater"], text)
                self.assertTrue((run_dir / "output.md").is_file())
                self.assertIn("### Recommendation", Path(result["verdict"]).read_text(encoding="utf-8"))
                self.cleo.broken = None
                # The printed command itself, not one like it.
                code, result, _ = self.run_cli(*shlex.split(result["storeLater"])[2:])
                self.assertEqual((code, result["stored"]), (0, True))
                self.assertIn(f"council-run-{rid}", self.cleo.docs)

    def test_finish_twice_updates_the_same_documents(self):
        _, run_dir = self.new_run()
        self.run_cli("finish", run_dir, "--keep")
        code, result, _ = self.run_cli("finish", run_dir, "--keep", "--decision", "D9")
        self.assertEqual((code, result["stored"], len(self.cleo.docs)), (0, True, 2))
        self.assertEqual(council_store.parse_record(self.cleo.docs[result["slug"]]["text"])["decision"], "D9")

    def test_a_file_that_is_not_part_of_the_run_keeps_the_folder(self):
        _, run_dir = self.new_run()
        (run_dir / "research.md").write_text("mine", encoding="utf-8")
        _, result, _ = self.run_cli("finish", run_dir)
        self.assertEqual(result["notStored"], ["research.md"])
        self.assertTrue((run_dir / "research.md").is_file())

    def test_unanswered_pairs_stop_the_run(self):
        _, run_dir = self.new_run(answered=False)
        code, _, err = self.run_cli("finish", run_dir)
        self.assertEqual(code, 1)
        self.assertIn("Contrarian ~ First Principles", err)
        self.assertEqual(self.cleo.docs, {})
        code, _, _ = self.run_cli("convergence", run_dir)
        self.assertEqual(code, 0)
        self.assertEqual((run_dir / "phase2_5.md").read_text(encoding="utf-8").count(" ~ "), 10)

    def test_a_hand_edit_of_output_md_is_kept(self):
        rid, run_dir = self.new_run()
        self.run_cli("assemble", run_dir)
        output = run_dir / "output.md"
        output.write_text(output.read_text(encoding="utf-8") + "\nEdited by hand.\n", encoding="utf-8")
        self.run_cli("finish", run_dir)
        self.assertIn("Edited by hand.", self.cleo.docs[f"council-run-{rid}-transcript"]["text"])


class TestAssemble(Base):
    def test_phase_files_without_headers_do_not_leak_into_the_evidence_pack(self):
        _, run_dir = self.new_run(headers=False)
        text, missing = run_council.assemble(run_dir)
        self.assertEqual(missing, [])
        self.assertEqual([v.message for v in run_council.Validator(text).validate() if v.kind == "structural"], [])
        self.assertLessEqual(run_council.telemetry._extract_evidence_pack(text)["count"], 7)

    def test_a_missing_phase_file_is_named(self):
        _, run_dir = self.new_run()
        (run_dir / "phase1-outsider.md").unlink()
        code, _, err = self.run_cli("assemble", run_dir)
        self.assertEqual(code, 1)
        self.assertIn("phase1-outsider.md", err)


class TestUsage(Base):
    def test_tokens_come_from_the_agents_of_this_run_only(self):
        folder = self.tmp / "cfg" / "projects" / "p" / "s1" / "subagents"
        folder.mkdir(parents=True)
        def agent(name, prompt):
            usage = {"input_tokens": 1, "cache_creation_input_tokens": 10, "cache_read_input_tokens": 100, "output_tokens": 5}
            lines = [{"message": {"content": prompt}}] + [{"message": {"id": "m1", "usage": usage}}] * 2
            (folder / f"agent-{name}.jsonl").write_text("\n".join(map(json.dumps, lines)), encoding="utf-8")
        agent("a", "WRITE to /tmp/RUN-1/phase1-executor.md")
        agent("b", "WRITE to /tmp/OTHER/phase1-executor.md")
        with mock.patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(self.tmp / "cfg"), "CLAUDE_CODE_SESSION_ID": "s1"}):
            self.assertEqual(run_council.agent_usage("RUN-1"),
                             {"agents": 1, "input": 1, "cacheWrite": 10, "cacheRead": 100, "output": 5})
        self.assertIsNone(run_council.agent_usage("RUN-1"))


class TestImport(Base):
    def setUp(self):
        super().setUp()
        self.runs = self.tmp / "old"
        self.run = self.runs / "20260425T033945Z-57a941ca"
        (self.run / ".cleo").mkdir(parents=True)
        (self.run / ".cleo" / "tasks.db").write_bytes(b"db")
        (self.run / "output.md").write_text(VALID, encoding="utf-8")
        (self.run / "phase1-executor.md").write_text("### Advisor: Executor\n\nA line only the phase file has.\n", encoding="utf-8")
        (self.run / "research.md").write_text("notes", encoding="utf-8")
        (self.runs / "20260426T000000Z-aaaaaaaa").mkdir()

    def snapshot(self):
        return {str(p): (p.read_bytes(), p.stat().st_mtime_ns) for p in self.runs.rglob("*") if p.is_file()}

    def test_dry_run_lists_every_file_and_writes_nothing(self):
        self.cleo.docs["notes"] = {"text": "notes", "type": "note", "owner": "T9", "title": "n"}
        before = self.snapshot()
        code, result, _ = self.run_cli("import", self.runs)
        self.assertEqual((code, result["dryRun"], result["add"], result["skip"]), (0, True, 1, 1))
        files = {f["file"]: f for f in result["plans"][0]["files"]}
        self.assertEqual(files["research.md"]["storedAs"], ["notes"])
        self.assertIn("archive", files[os.path.join(".cleo", "tasks.db")]["use"])
        self.assertTrue(all(f["date"] and "bytes" in f for f in files.values()))
        self.assertEqual(result["plans"][0]["differingParts"], ["phase1-executor.md"])
        self.assertEqual(list(self.cleo.docs), ["notes"])
        self.assertEqual(self.snapshot(), before)

    def test_apply_stores_with_date_and_source_and_leaves_the_originals(self):
        before = self.snapshot()
        code, result, _ = self.run_cli("import", self.runs, "--apply", "--owner", "T2")
        self.assertEqual((code, result["plans"][0]["stored"]), (0, True))
        doc = self.cleo.docs["council-run-57a941ca"]
        record = council_store.parse_record(doc["text"])
        self.assertTrue(record["timestamp"].startswith("2026-04-25"))
        self.assertTrue(doc["text"].startswith("# Council 2026-04-25: "))
        self.assertEqual(record["metrics"]["source_path"], str(self.run))
        self.assertIs(record["convergence"]["flag"], False)
        self.assertIn("A line only the phase file has.", self.cleo.docs[record["transcript"]]["text"])
        self.assertEqual(self.snapshot(), before)
        self.assertEqual([r["run_id"] for r in council_store.load_records()], ["57a941ca"])
        self.assertEqual(analyze_runs.build_report(council_store.load_records())["n_runs"], 1)

    def test_nothing_is_planned_when_the_store_does_not_answer(self):
        self.cleo.broken = "missing"
        code, _, err = self.run_cli("import", self.runs)
        self.assertEqual(code, 1)
        self.assertIn("does not answer", err)


if __name__ == "__main__":
    unittest.main()
