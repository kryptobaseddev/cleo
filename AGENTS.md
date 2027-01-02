<!-- CAAMP:START -->
@~/.agents/AGENTS.md
@.cleo/project-context.json
# Run: cleo memory digest
<!-- CAAMP:END -->

# CLEO Project Rules (MANDATORY)

Rules below are NON-NEGOTIABLE for this repo. Protocol surface (sessions, tasks, memory, orchestration, evidence gates) is in CLEO-INJECTION.md and not duplicated here.

## Project reference sections (load on demand)

Detail moved out of this file lives in `AGENTS-REFERENCE.md`; the `cleo briefing inject --section <name>` commands below print one section each. If the installed CLI answers "not found" (2026.12.19 or older), read that section in the file. Never `@`-reference the file: that would load it into every session.

## Instruction architecture

Protocol source: `packages/core/templates/CLEO-INJECTION.md` (installed to the CLEO templates dir; `~/.agents/AGENTS.md` points there). This file owns repo rules; CAAMP owns managed blocks; provider adapters own delivery; `packages/skills/skills/` ct-* skills own workflow detail. A literal `@path` is not proof a file loaded — unverified delivery needs a self-contained managed bootstrap. Keep user text outside managed blocks unchanged. When changing instruction behavior, check packaged, installed, global, project, provider, skill, bridge and spawn surfaces, run command-existence and delivery regressions, and mark live Codex/Claude/Kimi evaluations unverified unless run.

## Code Quality

**Type safety (zero tolerance).** NEVER `any`, `unknown` as a shortcut, `as unknown as X` casting chains, or inline/mocked types. Use `packages/contracts/src/` — build new contracts if genuinely missing.

**DRY + SOLID.** Read existing code first. Search for existing utilities before writing new ones. Centralize shared logic into lib modules. Match existing style, naming, and structure. Keep imports sorted (biome enforces).

**Documentation.** Add TSDoc (`/** ... */`) on ALL exported functions, classes, types, constants. Update existing docs — never create new ones unless necessary. Validate with `forge-ts` when available.

**Anti-patterns (instant rejection).** Claiming "tests pass" without running them. Workarounds instead of root-cause fixes. Skipping biome/lint. Creating new files when extension would do. `catch (err: unknown)`. `console.log` in production. Imports without circular-dep check. Modifying test expectations to match broken code.

## Quality Gates (before completing)

```bash
pnpm biome check --write .                             # format + lint
cleo run --wait --class full-build -- pnpm run build   # build
cleo done <id> --plan                                  # tests: ZERO new failures
git diff --stat HEAD                                   # verify scope
```

Tests: record what `cleo done <id> --plan` names (`ci:<pr>`, `tool:test-affected` or a targeted `test-run:<json>`). While iterating, run single test files; never run a whole suite by hand.

ANY failure → fix before completing.

## Package Boundary (verify before creating/relocating files)

| Package | Purpose |
|---|---|
| `packages/core/` | SDK — runtime primitives, domain logic, store, memory, sentient, gc |
| `packages/cleo/` | CLI ONLY — thin dispatch + command handlers |
| `packages/contracts/` | Shared types — envelope, operations, errors |
| `packages/cleo-os/` | Harness — Pi/Claude-Code adapters, CleoOS runtime |
| `packages/caamp/` | Agent manifest packaging (CAAMP) |
| `packages/studio/` | Frontend Studio (SvelteKit) |
| `packages/lafs/` | LAFS envelope spec + validator |
| `packages/cant/` | .cant DSL + parser |
| `packages/llmtxt-core/` | llmtxt BlobOps/AgentSession primitives |

Anti-patterns: SDK code in `cleo/` because files exist there · cross-package types declared inline instead of in `contracts/` · harness-specific code in `core/` · CLI handlers reaching into OS concerns.

When introducing modules, include the acceptance criterion:
> "Code placed in `packages/xxx/` per Package-Boundary Check — verified against AGENTS.md"

Existing violations → separate relocation task, do not pile on.

## SSoT & Architectural Gates (Saga T9831 · SG-ARCH-SOLID · T9837)

`cleo check arch` runs every gate (regressions only) and MUST stay green before pushing; `--strict` fails today by design. Before editing code, and whenever a gate fails, read the full table (gate, script, baseline, rule, opt-out comments, DB-open allowlist, `SSoT-EXEMPT` format): `cleo briefing inject --section arch-gates --field /data/content`. Rationale per gate: `cleo docs fetch arch-gates-rationale`. A new gate needs a row in that table, an entry in `check.ts` and a workflow step (gate 20).

## Canonical Docs Routing (ADR-076 · T9796)

Canonical docs (adr, spec, plan, research, guide, concept, reference, migration, release-note, note, handoff) — find the existing doc first (`cleo docs query "<topic>"`) and update it; create via `cleo docs add` + `cleo docs publish` only when none exists, NEVER raw `Write`. One kind per folder under `docs/` (singular names: `docs/spec`, `docs/plan`, `docs/guide`, …); handoffs are store-only and never published. Routing registry: `.cleo/canon.yml` (schema `.cleo/canon.schema.json`). Per-DocKind fields: `canonicalHome` (`ssot` or `ssot-first`), `publishMirror`, `rawMdAllowed`. How-to: `docs/guide/cleo-documentation-sop.md`.

**Naming rule (T14107 · D11210):** every tracked `docs/**.md` name and every slug is lowercase kebab-case, at most 64 characters, with no task id, session id or date (ADR number and release version allowed). Task, decision and supersession links live in doc metadata, never in names. Rule: `packages/core/src/docs/doc-name-rule.ts`; pre-rule violators: `scripts/.docs-name-baseline.json` (shrink-only — a PR that renames or deletes one removes its entry).

CI gate: `cleo check canon docs` (the `Canon Drift Check (T9796)` step of `Post-build Checks`) — walks `git diff --diff-filter=A` PR-base→HEAD, flags new `*.md` bypassing the SSoT (forward-only; legacy files imported by T9791 never flagged), and enforces the naming rule against the baseline.

**LAFS envelope contract:** `docs/spec/lafs-envelope-contract.md` (SSoT slug `lafs-envelope-contract`, owner T11113).

**New doc kind:** add to `packages/contracts/src/docs-taxonomy.ts` (`BUILTIN_DOC_KINDS`) → add routing entry to `.cleo/canon.yml` → `pnpm --filter @cleocode/cleo run build`.

## Docs Storage Surfaces (T11052)

NEVER navigate, read or write `.cleo/attachments/`, `.cleo/blobs/` or the `docs_publications` ledger directly; use `cleo docs add|fetch|list|status|publish|generate|list-types`. What each surface holds: `cleo briefing inject --section docs-storage --field /data/content`.

## Worktree Subsystem (ADR-055 · T14803 · Saga T9800)

Worktrees live only under `~/Worktrees.noindex/<project>/<taskId>/`; make one with `cleo worktree create <taskId>`, never `git worktree add`. NEVER put one in the project root, a sibling directory, another worktree or any `.claude/` subdirectory. Adopt a Claude Code `isolation:worktree` spawn at once: `cleo worktree adopt .claude/worktrees/<sessionId>`. Paths per OS, enforcement, repair and `.worktreeinclude`: `cleo briefing inject --section worktree-rules --field /data/content`.

## Skill Maintenance (Saga T9799 · Epic T9960)

A PR that changes a path in a `ct-*` skill's `metadata.covers`, or `CLEO-INJECTION.md` / `CLEO-REFERENCE.md` (`ct-cleo`), must update that skill and bump the minor of its `metadata.version`, then regenerate the manifest with `node scripts/skills/generate-manifest.mjs` (gates 29, 32, 33). Core skills have no override. Core list, on-demand trailer and frontmatter fields: `cleo briefing inject --section skill-maintenance --field /data/content`.

## Release & Branching (ADR-065 · SPEC-T9345 · ADR-087)

PR-gated. **NO direct pushes to `main`.** Feature branches are `feat/T####-<slug>` or `task/T####-<slug>`; every PR targets `main` and merges serially once its own required `CI` is green (no merge queue). Admin merge without `CI` is the owner's escape hatch only. Release verbs: `plan` → `open` → `reconcile` (or `rollback`). Before releasing or touching branch protection, read the shipping commands and settings: `cleo briefing inject --section release-branching --field /data/content`.

## Runtime Data Safety (ADR-013 §9)

- **NEVER** `git add` `.cleo/cleo.db`, `.cleo/brain.db`, `.cleo/config.json` or `.cleo/project-info.json`: a branch switch would overwrite live data.
- `.cleo/project.json` and `.cleo/project-id` ARE tracked. Commit both; never edit or regenerate an id (`cleo doctor project-identity` checks it).
- The live store is `.cleo/cleo.db`; `tasks.db` and `tasks-*.db` are decoys (`cleo doctor superseded-store`). Snapshot with `cleo backup add`; restore with `cleo restore backup --id <backupId>` (`--dry-run` first).
- Tests you start outside `cleo run` / `cleo verify` get no CLEO memory bound.

Snapshots, identity repair, fresh clones and the memory guard: `cleo briefing inject --section runtime-data-safety --field /data/content`.
