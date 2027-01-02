---
name: ct-council
description: Convene "The Council" — a 5-advisor, shuffled gate-based peer-review, chairman-synthesis workflow for reviewing a plan, decision, architecture, or piece of work inside the current project. Use when the user says "convene the council" (or "counsel"), "get the council on this", "council review", "run the five advisors", "stress-test this", "get multiple perspectives", or asks for a rigorous multi-angle challenge of a proposal (Contrarian, First Principles, Expansionist, Outsider, Executor → shuffled peer review with pass/fail gates → convergence detector → Chairman verdict). Operates on the current codebase — each advisor grounds their analysis in actual files/commits before opining. Output is validated by scripts/validate.py.
metadata:
  version: 1.3.0
  tier: on-demand
  install: harness
  stability: stable
---

# The Council

## Overview

The Council reviews a proposal, plan, architecture decision, or existing implementation from five locked perspectives, cross-checks each perspective through a shuffled gate-based peer review, runs a convergence detector to catch frame drift, then has a Chairman synthesize one final verdict for the owner.

**Five advisors** → **Shuffled peer review (4 pass/fail gates per reviewee)** → **Convergence detector** → **Chairman synthesis** → **Single verdict to owner**.

Every Council run's output is validated by `scripts/validate.py` — structural failures are caught automatically.

## When to use

- Owner presents a plan, design, or existing implementation and wants it stress-tested from multiple angles.
- A decision is high-stakes enough that a single-perspective analysis feels thin.
- The user explicitly invokes the council ("convene the council", "council on X", "run the five", etc.).

Do NOT use for simple factual questions, routine implementation tasks, or anything the user wants a quick answer on. The Council is heavyweight by design.

## The five advisors

Each advisor has their own progressive-disclosure file with full persona, mandate, hard rules, and self-contained output template. When running an advisor pass, **load only that advisor's file** — this enforces frame integrity and works equally well in single-Claude mode (re-read per pass) and subagent mode (each subagent briefed with only their persona).

| Advisor | Frame | Produces | Persona file |
|---|---|---|---|
| Contrarian | Devil's advocate / risk analyst | Failure modes with trigger conditions | [references/contrarian.md](references/contrarian.md) |
| First Principles | Zero-based rebuilder | Atomic truths + reconstructed solution | [references/first-principles.md](references/first-principles.md) |
| Expansionist | Frame-expander / opportunity-spotter | Asymmetric upside + latent assets | [references/expansionist.md](references/expansionist.md) |
| Outsider | Cold-read stranger | Claim/reality gaps from the artifact alone | [references/outsider.md](references/outsider.md) |
| Executor | Action-only | Exactly one 60-minute action with expected outcome | [references/executor.md](references/executor.md) |

Each persona's "Your lane vs. other advisors' lanes" section enforces boundaries — frame bleed fails the G3 gate in peer review.

## Execution mode — subagents are the default

**Default: subagent mode.** Spawn five parallel `Agent` calls, one per advisor. Use the agent type `council-advisor` for advisors, reviewers and a Chairman agent: it starts without project rules, skills and unused tools. `cleo init` or `cleo upgrade` installs it; when the harness does not know it, use the general agent. Each subagent receives *only* the shared evidence pack and the path to their own persona file — nothing else. This is the only execution mode with true frame isolation, and it is the default for any non-trivial question.

**Exception: single-Claude mode** is permitted only when (a) the question is extremely narrow (single file, single function), or (b) subagent infrastructure is unavailable. In single-Claude mode, Claude re-reads each persona file before each pass and explicitly acknowledges the "Your lane vs." section. The convergence detector (Phase 2.5) is especially load-bearing in this mode.

## Files of a run

`run_council.py init` makes a work folder outside the project (in the system's temporary folder). Nothing is written into `.cleo`. **Each subagent writes its own file** and returns one line, so its text never fills the orchestrator's context. `finish` stores the run in CLEO and removes the folder.

| File in `<run-dir>` | Written by |
|---|---|
| `phase0.md` | Orchestrator: question and evidence pack |
| `phase1-<advisor>.md` (5) | Each advisor agent |
| `peer-<reviewer>-on-<reviewee>.md` (5) | Each reviewer agent |
| `phase2_5.md` | `run_council.py convergence`, then the orchestrator answers the ten pairs |
| `phase3.md` | Orchestrator, or a Chairman agent |
| `output.md`, `verdict.md` | `run_council.py finish` |

### Subagent briefing template — Phase 1 (advisor)

Pass this verbatim to each Agent call, substituting the bracketed values:

```
You are the <Advisor Name>. Read your persona, mandate, hard rules, and output
template at this path before producing any output:

  packages/skills/skills/ct-council/references/<advisor-slug>.md

The restated question is: <restated question from Phase 0>

The evidence pack is:
  1. <file:line | commit | symbol> — <rationale>
  2. ...

Produce exactly the output specified in your persona file's "Your output"
template. Do not break frame. Cite at least two items from the evidence pack.
Stay strictly in your lane — the "Your lane vs. other advisors' lanes" section
is enforced in peer review.

WRITE your full output to this exact path using the Write tool:

  <run-dir>/phase1-<advisor-slug>.md

After the file is written, return ONLY a one-line confirmation
(e.g. "Wrote phase1-contrarian.md, sharpest point: <one-clause summary>").
DO NOT include the full advisor analysis in your reply — the orchestrator reads
it back from the file at assembly time.
```

### Subagent briefing template — Phase 2 (peer review)

The peer-review briefing follows the fixed rotation (`Contrarian → First Principles`, etc.). Each reviewer reads three files: their own persona, the reviewee's persona (for the G3 lane check), and the reviewee's actual output.

```
You are <Reviewer> running a peer review of <Reviewee>. Read these files
in order before producing any output:

  1. packages/skills/skills/ct-council/references/<reviewer-slug>.md
     (your persona — stay in this frame)
  2. packages/skills/skills/ct-council/references/<reviewee-slug>.md
     (reviewee's persona — the "Your lane vs. other advisors' lanes" section
     is what G3 Frame integrity is enforced against)
  3. <run-dir>/phase1-<reviewee-slug>.md
     (the output you are evaluating)
  4. packages/skills/skills/ct-council/references/peer-review.md
     (gate format, output template, hard rules — the gate-line format is
     load-bearing; "G1 Rigor:" not "G1 Rigor gate:")

The shared evidence pack lives at: <run-dir>/phase0.md

Evaluate the reviewee against the four gates (G1 Rigor, G2 Evidence grounding,
G3 Frame integrity, G4 Actionability). Each gate is strictly PASS or FAIL —
no PARTIAL / MIXED. The verdict-line format MUST match exactly:

  - G1 Rigor: PASS|FAIL — <evidence>
  - G2 Evidence grounding: PASS|FAIL — <evidence>
  - G3 Frame integrity: PASS|FAIL — <evidence>
  - G4 Actionability: PASS|FAIL — <evidence>

Do NOT append "gate" to the verdict-line names (the validator regex rejects it).

WRITE your full peer-review output to this exact path using the Write tool:

  <run-dir>/peer-<reviewer-slug>-on-<reviewee-slug>.md

After the file is written, return ONLY a one-line confirmation including the
gate-pass count and disposition (e.g. "Wrote peer-contrarian-on-first-principles.md
— 4/4 PASS, Disposition: Accept"). DO NOT include the full peer review in your
reply — the orchestrator reads it back from the file.
```

## Phase ownership — who executes what

The skill uses a mix of orchestrator-owned and agent-owned phases. Know which is which before running:

| Phase | Owner | Writes file | Why |
|---|---|---|---|
| Phase 0 — evidence pack | **Orchestrator** | `phase0.md` | Needs codebase access + project memory; produces the shared pack distributed to all 5 advisors. |
| Phase 1 — 5 advisor passes | **Independent agents** | `phase1-<slug>.md` (each agent writes its own) | True frame isolation requires separate Claude instances; each agent writes directly to disk so the orchestrator never sees the full advisor text mid-flight. |
| Phase 2 — 5 peer reviews | **Independent agents** | `peer-<reviewer>-on-<reviewee>.md` (each agent writes its own) | Reviewer frame-integrity requires seeing only their own persona + reviewee's output + persona; agent writes the review file directly. |
| Phase 2.5 — convergence check | **Orchestrator** | `phase2_5.md` | Needs all 5 sharpest points at once; the script writes the ten pairs, the orchestrator answers them. |
| Phase 3 — Chairman verdict | **Orchestrator (default)** or 6th agent (optional) | `phase3.md` | Default: orchestrator reads all advisor + peer-review files directly. Optional: spawn Chairman as a 6th `Agent` call that writes `phase3.md` itself. |
| Assembly, record, storage | **Script** | `output.md`, `verdict.md` | `run_council.py finish`. |

**Chairman-as-agent is recommended when:**
- The decision is high-stakes and the orchestrator's context may be polluted by other work.
- The advisors produced genuinely contested verdicts (not just different angles on the same conclusion) that benefit from a fresh reader.
- You want the Chairman's verdict to be independently auditable (the 6th agent's briefing + output becomes its own reviewable artifact).

**Chairman-as-orchestrator is fine when:** the context is clean, the advisors converged through different routes, and you want lower token spend.

## Workflow

Four phases (Phase 0, Phase 1, Phase 2 + 2.5, Phase 3). Each phase finishes before the next begins. Phase 0 is validator-gated; Phase 2.5 may trigger a rerun.

### Phase 0 — Intake and ground-truthing (validator-gated)

Produce:
1. **A restated question** — one sentence, testable decision shape.
2. **Evidence pack** — 3–7 items, each with citation + one-line rationale.

The validator refuses to accept the output if either is missing or malformed. Phase 1 does not start until Phase 0 passes.

Full guidance, item types, and format → [references/evidence-pack.md](references/evidence-pack.md).

**For external docs / APIs / specs**, use the `llmtxt:<slug>[@<version>]` evidence-pack item type and fetch compressed overviews via `scripts/llmtxt_ref.py` (api.llmtxt.my). Anonymous reads work for public docs (60/min per IP; anonymous session cookie persisted locally); set `LLMTXT_API_KEY` for private/org docs. Cached under `~/.cache/council/llmtxt/` — indefinitely for pinned versions, 60s for `latest`.

### Phase 1 — Advisor analysis (5 parallel or sequential passes)

For each of the 5 advisors, produce one output section following the persona's output template exactly. Cite at least 2 items from the evidence pack.

Subagent mode: spawn 5 parallel `Agent` calls with the briefing template above.
Single-Claude mode: run 5 sequential passes, re-reading each persona file before each pass.

### Phase 2 — Shuffled gate-based peer review

Every advisor's output is reviewed by exactly one other advisor via the fixed rotation. No self-review, every advisor reviews once and is reviewed once:

```
Contrarian       → reviews → First Principles
First Principles → reviews → Expansionist
Expansionist     → reviews → Outsider
Outsider         → reviews → Executor
Executor         → reviews → Contrarian
```

The reviewer evaluates the reviewee against **4 pass/fail gates** (not numeric scores), each requiring quoted evidence:

- **G1 Rigor** — are findings specific and non-hedged?
- **G2 Evidence grounding** — does every finding cite from the evidence pack?
- **G3 Frame integrity** — does every finding stay in the reviewee's lane?
- **G4 Actionability** — does the verdict cash out to a decision?

Full gates, evidence requirements, and review template → [references/peer-review.md](references/peer-review.md).

### Phase 2.5 — Convergence detector (MANDATORY)

After all five peer reviews complete, before the Chairman synthesizes:

1. `python3 scripts/run_council.py convergence <run-dir>` writes the five sharpest points and a table of the ten pairs.
2. Answer each pair: `same`, `same subject` or `different`.
3. Three advisors pairwise `same` → **convergence flag**: rerun the one with the fewest passed gates with its lane section re-read, review it again, answer its pairs again. Repeat until the flag clears.
4. Three advisors on the `same subject` → no rerun; the Chairman counts it as independent confirmation.

Meaning of the answers → [references/peer-review.md](references/peer-review.md).

### Phase 3 — Chairman synthesis

The Chairman is a separate voice (not one of the five advisors). Reads all five advisor analyses + all five peer reviews (with gate results) + verifies Phase 0 and Phase 2.5 completed, then produces the final verdict.

Per-advisor weight is computed from gate-pass count (0–4). The verdict MUST:
- State a single clear recommendation (no fence-sitting).
- Include the full gate summary table.
- Reconcile contradictions explicitly.
- Carry forward the sharpest finding from each of the five advisors.
- End with the Executor's 60-minute action and a confidence rating.

Full synthesis protocol and verdict template → [references/chairman.md](references/chairman.md).

## Run it and keep it

```bash
python3 scripts/run_council.py init "<one-sentence question>" --task T1234
# Phase 0-2: evidence pack, five advisors, five reviews
python3 scripts/run_council.py convergence <run-dir>     # then answer the ten pairs
# Phase 3: write phase3.md
python3 scripts/run_council.py finish <run-dir>          # assemble, validate, store, read back
```

`finish` exits nonzero only when the run itself is incomplete; fix what it names and run it again. Its JSON has a short `tldr` for chats and PR comments.

**A run is two documents**, kind `council-run`, owned by the task:

| Document | Content |
|---|---|
| `council-run-<id>` | The full verdict, then the record (JSON: question, recommendation, gates, convergence, task, decision, time, tokens). **This is what you hand the owner.** |
| `council-run-<id>-transcript` | Evidence pack, advisors, reviews, verdict: what makes it checkable. |

| Need | Command |
|---|---|
| All runs, newest first | `cleo docs list --type council-run` |
| Runs of a task | `cleo docs list --task T1234` |
| A run by its words, run id or decision id | `cleo docs query "<words>" --type council-run` |
| Read the verdict | `cleo docs fetch council-run-<id> --content` |

**Link the decision.** A verdict is advice. When something is decided from it, store the decision with the command `finish` prints (`--decided-by council`, the run id in the rationale). If the decision id is known before, pass `finish --decision D1234`.

**Without CLEO.** When `cleo` is missing, refuses or hangs, the verdict stays valid: `finish` exits 0 but warns first, in its result and on stderr: not stored, why, where the files are, and the command that stores them later. Pass that warning on to the owner and run the command soon; the temporary folder does not live forever. `--no-store` skips storage on purpose.

**Old run folders.** `python3 scripts/run_council.py import .cleo/council-runs` lists what it would store; `--apply` stores it with its date and source. The originals stay.

## Worked example

A compact end-to-end golden run is in [references/examples.md](references/examples.md). Read it before your first council run so you have a concrete reference for what "good" looks like at each phase.

## Anti-patterns (reject any council run that does these)

- Skipping Phase 0 validator gate and opining from memory.
- Skipping Phase 2.5 convergence detector and letting a synthesized verdict cover convergent advisor outputs.
- Running an advisor pass without loading the persona file first — frame won't hold.
- Treating the 4 gates as numeric scores — they are pass/fail with quoted evidence required.
- Peer reviewer producing a second copy of their own analysis instead of evaluating the reviewee.
- Chairman writing "on one hand / on the other hand" — the Chairman decides.
- Five advisors reaching identical conclusions (Phase 2.5 should have caught this).
- Using the council for trivial questions where one clear answer already exists.

## Validation

The `scripts/validate.py` checker enforces:

- Phase 0 gate (restated question + 3–7 evidence items with rationales).
- All 5 advisor sections with required subsections.
- Executor produced exactly one action.
- Peer review rotation matches the fixed 5-cycle.
- Each peer review has 4 gates with PASS/FAIL and cited evidence.
- Phase 2.5 is there (`finish` also checks that all ten pairs are answered).
- Chairman verdict has all required subsections + gate summary.

Tests live in `scripts/test_validate.py`, `scripts/test_telemetry.py` and `scripts/test_run_council.py`; run them with `python3 -m unittest test_validate test_telemetry test_run_council` from the `scripts/` directory.

## Learn from the runs

`python3 scripts/analyze_runs.py` reads the records of all stored runs (`--log <file>` reads an old telemetry log) and reports gate-failure hotspots, dispositions, convergence, confidence and cost. A gate failing in two or more runs is systemic: harden the persona file, not the run. `--scenario` at `init` tags a run for this.

Tokens are counted from Claude Code's own session files. In another harness they stay `null`; pass `--tokens` only for a measured number.

## Invocation examples

- "Convene the council on whether we should migrate from SQLite to Postgres."
- "Council review of the T1140 worktree-by-default design."
- "Run the five advisors on this PR before I merge."
- "Stress-test this plan with the council."
