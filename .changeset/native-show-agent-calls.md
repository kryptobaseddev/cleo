---
id: native-show-agent-calls
tasks: [T15414]
kind: feat
summary: "Extend native read-only cleo show to linked git worktrees and terminal-bound agent sessions"
---

Implements ADR-101 Stage 1 slice 2:

- Adds worktree-aware project resolution in `crates/cleo-store/src/project.rs` matching Node's `project-scope.ts`, `paths.ts`, and `worktree-build-guard.ts` (`CLEO_WORKTREE_ROOT`, linked git worktrees including nested `.claude/worktrees` and relative `gitdir:` links, `validateProjectRoot`, `.cleo-moved.json` tombstones, bare-repo / submodule / `CLEO_DIR` fallbacks).
- Adds read-only `session_terminal_bindings` resolution in `crates/cleo-store/src/session.rs` following `terminal-identity.ts` precedence (`CLEO_AGENT_ID`, linked worktree, Claude Code, Codex, Gemini, Cursor, tmux, Zellij, WezTerm, Windows Terminal, iTerm, macOS Terminal, Kitty, GNOME Terminal, Konsole, GitHub Actions, GitLab CI, SSH), keeping strict Node fallback for provider-adoption writes, crash-resume / process-anchored bindings, harness-shadowed coarse keys, and stale claim heartbeats.
- Adds the agent-shaped linked-worktree + terminal-bound workload (`bare:show-agent` and `native:show-agent`) to `scripts/bench/scorecard.mjs` and expands `native-show-parity.test.ts` with byte-parity cases for linked worktrees and every terminal key environment.
