"""The CleoDocs side of a Council run: put a document, read it back, list what is there.

Every function returns a result instead of raising: a Council run is valid
with or without CLEO, so a missing binary, a refusal or a timeout is a reason
to report, never a crash.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
from pathlib import Path

CLEO_TIMEOUT_SEC = 60
DOC_KIND = "council-run"
TRANSCRIPT_SUFFIX = "-transcript"


def sha256_text(text: str) -> str:
    """Hash of the UTF-8 bytes, the key the document store uses."""
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def slug_for(run_id: str) -> str:
    """Slug of the run's record and verdict."""
    return f"council-run-{run_id}"


def cleo(args: list[str], *, cwd: Path | None = None, content: str | None = None,
         owner: str | None = None) -> tuple[bool, str]:
    """Run one `cleo` command. Returns (ok, stdout) or (False, reason)."""
    env = dict(os.environ)
    if owner and owner.startswith("ses_"):
        env["CLEO_SESSION_ID"] = owner
    try:
        r = subprocess.run(["cleo", *args], input=content, capture_output=True, text=True,
                           encoding="utf-8", env=env, cwd=cwd, timeout=CLEO_TIMEOUT_SEC)
    except subprocess.TimeoutExpired:
        return False, f"cleo {args[0]} gave no answer in {CLEO_TIMEOUT_SEC} s"
    except OSError as e:
        return False, f"cleo is not available: {e}"
    if r.returncode != 0:
        return False, (r.stdout + r.stderr).strip() or f"exit {r.returncode}"
    return True, r.stdout


def bound_session(cwd: Path | None = None) -> str | None:
    """The session the CLI binds to, or None."""
    ok, out = cleo(["session", "status", "--field", "/data/session/session/id", "--quiet"], cwd=cwd)
    sid = out.strip()
    return sid if ok and sid.startswith("ses_") else None


def resolve_owner(task: str | None, cwd: Path | None = None) -> str | None:
    """Owner of the documents: the task, else CLEO_SESSION_ID, else the bound session."""
    return task or os.environ.get("CLEO_SESSION_ID") or bound_session(cwd)


def read_document(slug: str, cwd: Path | None = None) -> str | None:
    """The text of a stored document, or None."""
    ok, out = cleo(["docs", "fetch", slug, "--content"], cwd=cwd)
    return out if ok else None


def put_document(slug: str, title: str, desc: str, content: str, owner: str,
                 cwd: Path | None = None) -> str | None:
    """Add the document, or update the one with this slug, then read it back.

    Returns None when the stored text is the text given, else the reason. A
    killed or hung write may still have landed, so the read decides, not the
    exit code.
    """
    if read_document(slug, cwd) == content:
        return None
    ok, out = cleo(["docs", "add", owner, "--content", "-", "--type", DOC_KIND, "--slug", slug,
                    f"--title={title}", f"--desc={desc}", "--attached-by", "council", "--json"],
                   cwd=cwd, content=content, owner=owner)
    if not ok and "E_SLUG_RESERVED" in out:
        ok, out = cleo(["docs", "update", slug, "--content", "-", "--message",
                        f"council run {slug} stored again", "--json"],
                       cwd=cwd, content=content, owner=owner)
    if read_document(slug, cwd) == content:
        return None
    return out.splitlines()[0][:400] if not ok else f"{slug} was written but does not read back the same"


def list_documents(cwd: Path | None = None, kind: str | None = None) -> list[dict] | None:
    """Rows of `cleo docs list`, or None when CLEO does not answer."""
    args = ["docs", "list", "--limit", "0", "--json"] + (["--type", kind] if kind else [])
    ok, out = cleo(args, cwd=cwd)
    if not ok:
        return None
    try:
        return json.loads(out)["data"]["attachments"]
    except (ValueError, KeyError, TypeError):
        return None


def parse_record(verdict_doc: str) -> dict | None:
    """The record at the top of a verdict document."""
    start = verdict_doc.find("```json\n")
    end = verdict_doc.find("\n```", start + 8)
    if start < 0 or end < 0:
        return None
    try:
        record = json.loads(verdict_doc[start + 8:end])
    except ValueError:
        return None
    return record if isinstance(record, dict) else None


def load_records(cwd: Path | None = None) -> list[dict] | None:
    """Records of all stored runs, oldest first, or None when CLEO does not answer."""
    rows = list_documents(cwd, DOC_KIND)
    if rows is None:
        return None
    records = []
    for row in rows:
        slug = row.get("slug") or ""
        if slug and not slug.endswith(TRANSCRIPT_SUFFIX):
            record = parse_record(read_document(slug, cwd) or "")
            if record:
                records.append(record)
    return sorted(records, key=lambda r: r.get("timestamp") or "")
