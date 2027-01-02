#!/usr/bin/env python3
"""Blind comparison of two Council versions: `pack` the verdicts, `score` the answers. See README.md."""

from __future__ import annotations

import argparse
import json
import random
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ARMS = ("A", "C")
JUDGES = 3


def blind(verdict: str) -> str:
    """Take out what tells the arm: gate table, weights, gate and run ids, reviewers."""
    text = re.sub(r"(?ms)^### Gate summary.*?(?=^### |\Z)", "", verdict)
    text = re.sub(r"(?m)^#{1,2} .*\n", "", text)
    text = re.sub(r"\b(?:peer-[\w-]+|phase\d[\w-]*)(?:\.md)?", "a reviewer", text)
    text = re.sub(r"\bcouncil-run-[0-9a-f]{8}\b|\b\d{8}T\d{6}Z-[0-9a-f]{8}\b", "this run", text)
    text = re.sub(r"(?i)\s*\((?:[^()]*\b(?:weight|gates?|G[1-4]|PASS|FAIL)\b[^()]*)\)", "", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def pack(work: Path, seed: int | None) -> int:
    rng = random.Random(seed)
    brief = (HERE / "judge.md").read_text(encoding="utf-8")
    out, key = work / "judges", {}
    questions = json.loads((HERE / "questions.json").read_text(encoding="utf-8"))
    missing = [str(work / q["id"] / f"{a}.md") for q in questions for a in ARMS if not (work / q["id"] / f"{a}.md").is_file()]
    if missing:
        print("Missing verdicts:\n" + "\n".join(missing), file=sys.stderr)
        return 1
    if (work / "key.json").exists():
        print("key.json exists; packing again would break answers already given.", file=sys.stderr)
        return 1
    out.mkdir(exist_ok=True)
    for q in questions:
        texts = {a: blind((work / q["id"] / f"{a}.md").read_text(encoding="utf-8")) for a in ARMS}
        # Each order at least once, so a liking for the first text shows.
        orders = [list(ARMS), list(reversed(ARMS)), rng.sample(ARMS, 2)]
        rng.shuffle(orders)
        for n, order in enumerate(orders, 1):
            name = f"{q['id']}-{n}"
            key[name] = dict(zip("XY", order))
            facts = "\n".join(f"{i}. {f}" for i, f in enumerate(q["must_find"], 1))
            (out / f"{name}.md").write_text(
                f"{brief}\n# Question\n\n{q['question']}\n\nScope: {q['scope']}\n\n"
                f"# X\n\n{texts[order[0]]}\n\n# Y\n\n{texts[order[1]]}\n\n"
                f"# Known later\n\nDecided: {q['decided']}\n\nFacts (`must_find`, in this order):\n{facts}\n", encoding="utf-8")
    (work / "key.json").write_text(json.dumps(key, indent=2), encoding="utf-8")
    print(f"{len(key)} judge files in {out}")
    return 0


def score(work: Path) -> int:
    key = json.loads((work / "key.json").read_text(encoding="utf-8"))
    total = {a: {"recommendation": 0, "false_claims": 0, "must_find": 0, "next_step": 0} for a in ARMS}
    missing = []
    for name, order in key.items():
        path = work / "judges" / f"{name}.json"
        if not path.is_file():
            missing.append(path.name)
            continue
        answer = json.loads(path.read_text(encoding="utf-8"))
        for label, arm in order.items():
            a = answer[label]
            total[arm]["recommendation"] += a["recommendation"]
            total[arm]["next_step"] += a["next_step"]
            total[arm]["false_claims"] += len(a["false_claims"])
            total[arm]["must_find"] += sum(map(bool, a["must_find"]))
    if missing:
        print(f"No result: answers missing: {', '.join(missing)}", file=sys.stderr)
        return 1
    a, c = total["A"], total["C"]
    passed = (c["recommendation"] >= a["recommendation"] - 1 and c["false_claims"] <= a["false_claims"]
              and c["must_find"] >= a["must_find"] - 1)
    print(json.dumps({"answers": len(key), "totals": total, "qualityPassed": passed,
                      "stillToCheck": "C costs at most half of A"}, indent=2))
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("pack")
    p.add_argument("work", type=Path)
    p.add_argument("--seed", type=int)
    sub.add_parser("score").add_argument("work", type=Path)
    args = parser.parse_args()
    sys.exit(pack(args.work, args.seed) if args.cmd == "pack" else score(args.work))


if __name__ == "__main__":
    main()
