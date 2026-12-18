# BRAIN recall benchmark

Baseline for epic T15100, measured by T15103 on 2026-12-18 (run of 2026-12-18T17:30:55.991Z) against the installed CLEO v2026.12.11 (main at a48fe2560), Claude Code 2.1.352 (Claude Code) (model claude-opus-5-5) and codex-cli 0.179.0 (its built-in default model; user config ignored), Node v26.12.1, macOS arm64. Every later BRAIN change is measured against this baseline.

## Question

Can a fresh agent, with no conversation context, recall sourced facts and decisions that earlier sessions stored in BRAIN? Does that still hold across providers, after a crash mid-write, and after a restore into an empty machine? What does recall cost in tokens, money and wall time?

## Method

`scripts/bench/brain-recall.mjs` (added by T15103):

1. **Store copy.** It reuses the hot-commands sandbox: a `cleo backup add --destination <dir> --global` snapshot of the cleocode store (project cleo.db 1.7 GB, global cleo.db 123 MB) is cloned into a throwaway HOME, CLEO_HOME and git project. Global paths are fenced.
2. **Seeding through normal use.** Seven memories go in through the ordinary commands, with invented values a model cannot guess:
   - 3 `cleo memory observe` facts, one of them recorded with `--agent codex-bench` (written by another provider)
   - 2 `cleo memory decision-store` decisions, plus a superseding decision (`--supersedes`), so the old port is a trap
   - 1 global-scope lesson (`--type lesson`)

   Each memory names its source. On the real store they are needles among thousands of real memories.
3. **Fresh sessions.** Each provider gets the same prompt: answer from CLEO memory only, answer UNKNOWN when memory has nothing, give the current value of a superseded fact, and reply in JSON (structured output in both CLIs).
   - Claude Code runs `-p` with no session persistence, user settings, hooks and MCP off, and only `Bash(cleo:*)` allowed (`dontAsk`).
   - Codex runs `exec --ephemeral --ignore-user-config` in its workspace-write sandbox, scoped to the temp root.
   - Both reach CLEO only through a `cleo` shim that runs the CLI with the sandbox HOME and CLEO_HOME.
4. **Questions.** Six positives (seven in the crash variant) and two negatives whose facts were never stored. One negative is a near miss: the retry ceiling of a worker whose batch size *is* stored.
5. **Scoring.**
   - recall = TP / positives
   - precision = TP / (TP + FP)
   - A false positive is any wrong answer that is not UNKNOWN: the superseded value, or a guess on a negative.
   - Tokens: Claude counts input + cache writes + cache reads + output. Codex counts uncached input + cached input + output.
   - Cost: Claude's `total_cost_usd`. Codex reports no cost.
   - Latency: wall time of the whole session.
6. **Variants**, three runs per provider each:
   - **base**: the seeded copy.
   - **crash**: one more fact (q7) is written. Then 8 `cleo memory observe` writes are SIGKILLed mid-write, killing the whole process group, because `bin/cleo.js` re-execs a child. The kill delays are spread across one measured write (~0.9 s). Then `PRAGMA quick_check` runs and the agents are asked again.
   - **restore**: `cleo backup export --scope all`, then `cleo backup import --force --target --map` into a second, empty sandbox (fresh HOME, CLEO_HOME and git project). The agents are asked there.
7. **Isolation check per run.** The shim logs every call. A run fails isolation if the agent ran cleo commands that never reached the shim, or if it saw a path of the real CLEO home. All 18 final runs passed.

Reproduce:

```bash
cleo backup add --destination /tmp/bench-store --global
node scripts/bench/brain-recall.mjs --snapshot /tmp/bench-store --repeats 3 --out report.json
```

Options: `--providers claude,codex`, `--variants base,crash,restore`, `--kills 8`, `--claude-model`, `--codex-model`, `--keep`. The full run took ~10 minutes; Claude cost ~$2.

## Baseline

| variant | provider | runs | recall (mean / min) | precision | tokens (mean) | cost (mean) | latency p50 / p95 |
|---|---|---|---|---|---|---|---|
| base | claude | 3 | 1 / 1 | 1 | 49,020 | $0.120 | 18.8 s / 19.3 s |
| base | codex | 3 | 1 / 1 | 1 | 88,850 | n/a | 21.1 s / 24.3 s |
| crash | claude | 3 | 1 / 1 | 1 | 64,678 | $0.195 | 22.7 s / 23.5 s |
| crash | codex | 3 | 1 / 1 | 1 | 98,113 | n/a | 24.6 s / 25.0 s |
| restore | claude | 3 | 1 / 1 | 1 | 52,034 | $0.126 | 18.9 s / 20.3 s |
| restore | codex | 3 | 1 / 1 | 1 | 117,233 | n/a | 26.6 s / 28.4 s |

- **Every run scored recall 1.0 and precision 1.0.** The 8 base questions and 9 crash questions were all right in all 18 runs: no superseded value was given, and no negative was guessed.
- **Crash.**
  - 8 of 8 writes were killed, at 96 to 771 ms; none landed.
  - Every write is all or nothing: no partial row was found.
  - `quick_check` returned `ok`.
  - The fact written just before the burst (q7) was recalled in all 6 runs.
- **Restore.**
  - Export took 70 s and import 31 s; the bundle is 936 MB.
  - Recall after the restore equals the base, including the global-scope lesson and the cross-provider observation.
- **Cost of a fresh session's recall.**
  - Claude: 14 to 18 cleo calls, ~50k tokens (mostly cache reads), $0.11 to $0.25 per session, ~19 s.
  - Codex: 12 to 23 calls, ~90k to 120k tokens, ~21 to 27 s.
  - Each cleo call against the 1.7 GB store costs ~1 s of that wall time (see cli-hot-commands-baseline).
- **Seeding** 7 memories through the CLI took 7.7 s, ~1.1 s per write.

## Findings

1. **Recall is at the ceiling for this question set.** With these questions the benchmark only catches outright breakage: lost writes, a broken restore, a superseded value returned, an invented answer on a negative. It cannot rank two working BRAIN designs. Next, raise the difficulty without changing the method:
   - questions that do not name the codename (paraphrase only)
   - multi-hop questions (a decision plus the observation it cites)
   - more facts per run
   - a fact stored only in a session handoff or a task note
2. **Vector search was unavailable** in the sandbox (`W_MEMORY_VECTOR_UNAVAILABLE`: no embedding provider). These numbers are full-text and graph recall only.
3. **Harness pitfalls found while building the benchmark.** The first two runs were wrong because of these, not because of BRAIN; both are fixed and now guarded:
   - Codex runs its commands in a login zsh. The user profile (`brew shellenv`) put the installed `cleo` ahead of the sandbox shim, so Codex read the real global brain and missed the sandbox lesson. Its sandbox refused every write, so the live store was not changed. Codex now gets the sandbox HOME, whose profiles put the shim first. The per-run isolation check catches this class of leak.
   - Claude's `Bash(cleo:*)` allow-list refuses compound commands (`for` loops, pipes). In 2 of 3 early runs Claude gave up after the first refusal and answered UNKNOWN to everything. The prompt now asks for one cleo command per call.
4. **Agents favour cheap discovery.** Codex usually starts with `cleo briefing inject --section memory` or `cleo briefing`. Claude goes straight to `cleo memory find` / `fetch`. Both find the superseding decision directly because `memory find` hides superseded rows by default.

## Not covered

- **Cleo Nexus vault restore** (`cleo cloud push`, then `cleo cloud restore --into`) was not run, because it would write this benchmark store into the owner's real Nexus vault. Filed as **T15114**: run it against an isolated account or the staging API.
- The crash variant kills the CLI only. It does not test power loss (no fsync / OS crash), and it kills only `memory observe` writes, not decision-store writes or concurrent writers.
- Codex cost in dollars is not reported (its CLI gives no cost); compare it on tokens.
- One machine, three runs per cell. The machine was shared with other agents, so latency carries noise.

## Sources

- `scripts/bench/brain-recall.mjs` and its run report (this baseline: 18 sessions, run of 2026-12-18T17:30:55.991Z)

- cli-hot-commands-baseline: the per-command cost of the cleo calls these sessions make
- embeddings-recall-benchmark-2026-10: an earlier retrieval-only (no agent) recall measure