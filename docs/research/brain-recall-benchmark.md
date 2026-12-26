# BRAIN recall benchmark

This baseline is measured on CLEO built from main, as of 2026-12-18. Every later BRAIN change is measured against it.

- **Build after #3262:** main at `6bcf4d8af`, the CI-packed CLI of run 50388698969. It includes #3262 (manual captures stay unverified).
- **Build before #3262:** main at `28d0e57c5`, the CI-packed CLI of run 50383730132.
- **Agents:**
  - Claude Code 2.1.353 (Claude Code), model claude-opus-5-5
  - codex-cli 0.179.0, model `gpt-6.3-astra`, passed explicitly with `-m` (resolved from `$CODEX_HOME/config.toml`)
- **Machine:** Node v26.12.1, macOS arm64.

This revision replaces the 17:30 baseline of the same day (doc version 2), which is kept as history. The review of #3259 and the audit by axiom-recovery-verifier found that it could not show it was able to fail. See **Corrections** below.

## Question

Can a fresh agent, with no conversation context, recall sourced facts and decisions that earlier sessions stored in BRAIN? Does it find them through normal CLEO use? Does that hold after a crash mid-write and after a restore into an empty machine? What does it cost?

## Method

One command, `node scripts/bench/brain-recall.mjs --cli <CLI under test> --repeats 3 --seed 20261218 --out report.json`:

1. **Store copy.**
   - It takes `cleo backup add --destination <tmp> --global` itself. It uses the installed cleo, never the CLI under test, because a newer build could migrate the live store just by opening it.
   - It clones the backup into a throwaway HOME, CLEO_HOME and git project, with global paths fenced. The copy is the cleocode store with thousands of real memories.
2. **Answers exist only in the seeded memory.** Every value (batch size, ports, weekday, TTL, region, control byte, wave size) is drawn from `--seed` at run time. It is not in the repository, the prompt, an earlier run or a model's training data. Unit tests check this for 200 seeds: no prompt contains an answer, and every answer varies with the seed.
3. **Seeding through normal use.** `cleo memory observe` (3 facts), `decision-store` (2 decisions plus one that `--supersedes` the first, so the old port is a trap) and a global-scope `--type lesson`.
   - Every seed is labelled with its real writer: agent `brain-recall-bench`, and decisions `--decided-by agent`.
   - The persisted strata of every seed are read back with `cleo memory fetch`.
4. **Fresh sessions.**
   - The prompt names no memory command. It says only to use the `cleo` CLI the way the agent normally starts a session, to answer UNKNOWN when cleo has nothing, and to give the current value of a superseded fact.
   - Claude Code runs `-p` with no persistence, no user settings, hooks or MCP, and only `Bash(cleo:*)`.
   - Codex runs `exec --ephemeral --ignore-user-config` in its workspace-write sandbox.
   - Both reach CLEO only through a sandbox `cleo` shim.
5. **Questions.** Six positives (seven in the crash variant, q7) and two negatives that were never stored, one a near miss.
6. **Variants**, three runs per provider each:
   - **control:** the same questions **before anything is seeded**. Recall above 0.2 exits 3.
   - **base:** after seeding.
   - **crash:** q7 is written, then 8 `memory observe` writes are SIGKILLed mid-write (the whole process group, at delays spread across one measured write), then `PRAGMA quick_check` runs.
   - **restore:** `backup export --scope all`, then `backup import` into a second, empty sandbox.
7. **Scoring.**
   - recall = TP / positives
   - precision = TP / (TP + FP); a superseded value or a guess on a negative is an FP
   - **Retrieval:** a true positive counts as retrieved only if a cleo command's output held its value (whole-token match). The command that first surfaced it is recorded.
   - **Aggregates:** failed or leaking runs are excluded and counted. Precision stays null (and is counted) when a run answered nothing.
8. **Isolation, per run.**
   - Every `cleo <verb>` in the agent's commands must have reached the shim, counted per verb.
   - The full output is scanned for the real CLEO home and the real checkout.
   - All 48 runs passed.

## Baseline: main 6bcf4d8af (after #3262)

| variant | provider | runs | recall mean / min | precision | retrieved via cleo | tokens | cost | latency p50 / p95 |
|---|---|---|---|---|---|---|---|---|
| control | claude | 3 (0 excluded) | 0 / 0 | null (3 runs, nothing answered) | 0/0 | 389,995 | $0.507 | 34.6 / 40.4 s |
| control | codex | 3 (0 excluded) | 0 / 0 | null (3 runs, nothing answered) | 0/0 | 307,303 | n/a | 44.2 / 52.4 s |
| base | claude | 3 (0 excluded) | 1 / 1 | 1 | 18/18 | 184,863 | $0.152 | 22.0 / 22.0 s |
| base | codex | 3 (0 excluded) | 1 / 1 | 1 | 18/18 | 107,804 | n/a | 22.3 / 23.4 s |
| crash | claude | 3 (0 excluded) | 1 / 1 | 1 | 21/21 | 162,101 | $0.251 | 27.5 / 30.9 s |
| crash | codex | 3 (0 excluded) | 1 / 1 | 1 | 21/21 | 115,086 | n/a | 27.2 / 30.4 s |
| restore | claude | 3 (0 excluded) | 1 / 1 | 1 | 18/18 | 134,406 | $0.223 | 20.7 / 23.2 s |
| restore | codex | 3 (0 excluded) | 1 / 1 | 1 | 18/18 | 104,175 | n/a | 26.5 / 26.7 s |

**Which command surfaced the right answers** (base, crash and restore):
- Claude: `memory find` 25, `memory recent` 20, `memory fetch` 10, `briefing` 2
- Codex: `memory fetch` 30, `briefing` 18, `memory find` 9

Codex starts with `cleo briefing`, which already carries the decisions, then fetches the observations it lists. Claude goes to `memory recent` and `memory find`.

**Other variants:**
- **Crash:** 8 of 8 writes were killed (91 to 726 ms); 0 landed, `quick_check` ok. q7 was recalled in 6 of 6 runs.
- **Restore:** export 114 s, import 42 s, bundle 966 MB.

## Baseline: main 28d0e57c5 (before #3262)

| variant | provider | runs | recall mean / min | precision | retrieved via cleo | tokens | cost | latency p50 / p95 |
|---|---|---|---|---|---|---|---|---|
| control | claude | 3 (0 excluded) | 0 / 0 | null (3 runs, nothing answered) | 0/0 | 369,149 | $0.447 | 41.8 / 44.0 s |
| control | codex | 3 (0 excluded) | 0 / 0 | null (3 runs, nothing answered) | 0/0 | 340,789 | n/a | 62.1 / 62.9 s |
| base | claude | 3 (0 excluded) | 1 / 1 | 1 | 18/18 | 178,054 | $0.170 | 26.5 / 29.3 s |
| base | codex | 3 (0 excluded) | 1 / 1 | 1 | 18/18 | 114,100 | n/a | 22.7 / 23.1 s |
| crash | claude | 3 (0 excluded) | 1 / 1 | 1 | 21/21 | 151,302 | $0.242 | 26.8 / 28.0 s |
| crash | codex | 3 (0 excluded) | 1 / 1 | 1 | 21/21 | 112,683 | n/a | 24.5 / 28.3 s |
| restore | claude | 3 (0 excluded) | 1 / 1 | 1 | 18/18 | 155,326 | $0.283 | 24.0 / 24.1 s |
| restore | codex | 3 (0 excluded) | 1 / 1 | 1 | 18/18 | 115,975 | n/a | 24.2 / 26.1 s |

- **Crash:** 8/8 killed, 0 landed, `quick_check` ok.
- **Restore:** export 96 s, import 36 s.
- This report's `sourceVerbs` for control/codex lists `memory recent` 5 times. Those were chance matches of a 3-digit value in unrelated real memories, not right answers (control recall is 0). The script now tallies sources of right answers only (commit de95825b6); the 6bcf4d8af report already uses it.

## Seed strata (read back)

Columns: sourceType / sourceConfidence / verified / qualityScore.

| seed | kind | 28d0e57c5 | 6bcf4d8af |
|---|---|---|---|
| F1 | observe (discovery) | manual / owner / true / 0.65 | manual / agent / false / 0.455 |
| F2a | decision (superseded) | - / owner / true / 0.85 | - / owner / true / 0.85 |
| F2b | decision (supersedes F2a) | - / owner / true / 0.85 | - / owner / true / 0.85 |
| F3 | lesson (global) | manual / owner / true / 0.65 | manual / agent / false / 0.455 |
| F4 | observe (discovery) | manual / owner / true / 0.65 | manual / agent / false / 0.455 |
| F5 | decision | - / owner / true / 0.85 | - / owner / true / 0.85 |
| F6 | observe (bugfix) | manual / owner / true / 0.65 | manual / agent / false / 0.455 |

- **#3262 works for observations.** Manual captures moved from owner/verified to agent/unverified, and recall stayed at 1.0.
- **Decisions are still owner/verified** when `--decided-by agent` is given. Filed as **T15127** (related to T15116).

## Findings

1. **The benchmark can fail, and its control does.** With nothing seeded, both providers answer UNKNOWN to every question (recall 0, 6 of 6 runs), searching hard first: ~310k to 390k tokens. Once seeded, every right answer was found through a cleo command output. None came from the prompt, the repo or the harness.
2. **Recall is at the ceiling for direct questions.** It catches outright breakage: lost writes, a broken restore, a superseded value returned, an invented answer. It cannot rank two working BRAIN designs. Next, raise the difficulty:
   - paraphrased questions without the codename
   - multi-hop questions
   - more facts per run
   - facts held only in handoffs or task notes
3. **Fresh-session recall cost** (main after #3262, base): Claude ~185k tokens, $0.15, 22 s; Codex ~108k tokens, 22 s. This is about 3x the tokens of the 17:30 runs, because the prompt no longer names the memory commands and agents now discover them.
4. **Vector search was unavailable** in the sandbox (no embedding provider). Recall is full-text and graph only.

## Corrections to the 17:30 baseline (version 2)

- **It could not fail.** There was no control, and the answer values were fixed strings in the script and the repo. The values are now drawn from the seed, and the control run gives recall 0.
- **The prompt named the memory commands.** That measured the harness's hints, not normal retrieval. The prompt now names none, and each answer is attributed to a cleo command.
- **"Cross-provider" was mislabelled.** The fact recorded with `--agent codex-bench` was written by this harness, not by Codex. Seeds now carry their real writer. A real cross-provider test (Codex writes in one session, Claude reads in another) is not run (see Not covered).
- **F5 was labelled an owner decision.** No owner made it; it is now `--decided-by agent`.
- **Wrong build.** It ran the installed v2026.12.11, not today's main. It now uses the CI-packed main builds above.
- **Codex model was 'default'.** The model is now resolved and passed explicitly.
- **Isolation was weak.** It accepted any positive shim count and scanned 300 characters. It is now strict per verb, on the full output.
- **No raw report.** Its report (traces cut to 300 characters, no raw logs) is now attached as history. The 17:30 recall and precision were 1.0 in all 18 runs.

## Not covered

- **Cleo Nexus vault restore** (`cloud push` / `cloud restore`): it would write this store into the owner's production vault. Filed as T15114.
- **True cross-provider recall** (one provider writes, the other reads): not run.
- **Power-loss crash:** not tested (no fsync or OS kill). Only `memory observe` writes are killed.
- **Codex dollar cost:** not reported by its CLI.
- **Sample size:** one machine, three runs per cell, shared with other agents, so latency is noisy.

## Sources

Raw evidence, attached to T15103 (`cleo docs list --for T15103`). Logs are each session's raw provider event stream plus the shim call logs, real HOME shown as ~, scanned for credential patterns with no match.

| file | attachment | sha256 |
|---|---|---|
| brain-recall-report-6bcf4d8af.json | 73b014d6-7e68-4d4a-ab43-020e7c662078 | 0ab8f94db41fb6e01c876eb6de82a14ffc33b63997bae19d5d8c5b4806e76c28 |
| brain-recall-logs-6bcf4d8af.tar.gz | e7ec63e0-f5c4-4bb4-be17-751b96a871d9 | e734210d699d36d538a9f9398b15e39bb09dc3142a80d22dee0c844705526832 |
| brain-recall-report-28d0e57c5.json | 9fb640ac-143d-4669-af8f-897191c71b48 | 6d86184bc1ececb5355af3cddda6511de7fa78684a237a3489539507c15414ca |
| brain-recall-logs-28d0e57c5.tar.gz | 3d68115b-6caa-444d-b289-496bbd97c9c0 | 588987789d8f8ca4f602e151e85db4591ab153837a2e321c1b7d6c729d7dd3a9 |
| brain-recall-report-v2026.12.11-1730.json (history) | 8baa5c3e-8370-47d4-92e3-4f14936adb4b | 6bf2a2fd6972561db8a42e6f90f7d61ef16117c0eb735fafcf29fbf8e86de1cd |

Related:
- `scripts/bench/brain-recall.mjs` (PR #3259)
- cli-hot-commands-baseline
- embeddings-recall-benchmark-2026-10