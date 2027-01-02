<!-- Open this PR as a draft and keep it one (T16451). A draft runs lint only. Its proof is the entry check:
     gh workflow run repeat-run.yml -f commit=<head sha> -f base=main
     Only joint branches (train/…) and PRs the lead names as exceptions leave draft and get the full run. -->

## Target branch

<!-- Check one -->

- [ ] `develop` — Normal feature/fix (default)
- [ ] `main` — Hotfix only (bypasses develop, requires back-merge to develop after)

## Process compliance (required)

- [ ] I did **not** push directly to a protected branch (`develop`/`main`)
- [ ] This PR comes from a feature/fix/docs/test/refactor/chore branch
- [ ] Commit messages use `<type>: <summary> (T####)`
- [ ] I will only tag/release from protected branch state after required checks pass

## Summary

<!-- What does this PR do? 1-3 bullet points. -->

-
-

## CLEO tasks

<!--
One line per task this PR delivers (T14101). After merge, with green CI on
this PR's head, CLEO records the PR's evidence and closes the task:
  Closes: T#### AC1,AC2   completes the task once merged PRs cover all its criteria
  Refs: T#### AC1         binds these criteria from a partial PR; the task stays open
List every criterion this PR delivers (no wildcard). Check before merging:
  cleo done --from-merge <this PR number> --dry-run
-->

Closes: T#### AC1,AC2

## Change type

<!-- Check all that apply -->

- [ ] Bug fix (non-breaking change that fixes an issue)
- [ ] New feature (non-breaking change that adds functionality)
- [ ] Breaking change (fix or feature that would cause existing functionality to change)
- [ ] Documentation update
- [ ] Refactoring (no functional changes)
- [ ] Test addition or update
- [ ] Chore (dependency update, CI config, etc.)

## Related issues

<!-- Link to GitHub issues this PR addresses. Use "Closes #123" to auto-close. -->

Closes #

## How was this tested?

<!-- Describe the tests you ran. Include commands if applicable. -->

- [ ] Ran `pnpm test` (Vitest)
- [ ] Ran `pnpm typecheck` (TypeScript)
- [ ] Ran `pnpm build`
- [ ] Tested manually with `cleo <command>` (describe below)
- [ ] Added new tests for this change

<!-- Manual testing steps (if any): -->

```bash
# Commands you ran to verify the change:

```

## CLEO-specific checklist

<!-- These are requirements from AGENTS.md. Check all that apply. -->

- [ ] Atomic operations: All writes use temp -> validate -> backup -> rename pattern
- [ ] Validation: Changes pass JSON Schema validation where applicable
- [ ] Error handling: New commands return proper exit codes and error JSON
- [ ] No time estimates: No hours/days/duration language added anywhere
- [ ] Commit messages: Using `<type>: <summary> (T####)` format (feat/fix/docs/test/refactor/chore)
- [ ] Verb standards: Using canonical verbs (add/show/find, not create/get/search)

## Environment

<!-- Run this and paste the output (optional but helpful for debugging): -->
<!-- echo "CLEO: $(cleo version)" && echo "Node: $(node --version)" && echo "OS: $(uname -srm)" -->

```
CLEO version:
Node version:
OS:
```

## AI agent disclosure

<!-- Check one -->

- [ ] This PR was written entirely by a human
- [ ] This PR was written with AI agent assistance (human reviewed)
- [ ] This PR was written primarily by an AI agent (human supervised)

## Screenshots / output

<!-- If applicable, paste command output or screenshots showing the change works. -->
