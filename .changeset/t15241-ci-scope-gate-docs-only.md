---
id: t15241-ci-scope-gate-docs-only
tasks: [T15241]
kind: feat
summary: "Add pinned always-running CI scope gate and signed-by-run manifest for docs-only PR closure"
---

Support app/workflow-pinned always-running CI scope gates and signed-by-run scope manifests across `pr:` and `ci:` evidence and the merge sweep, plus a reusable `ci-scope-gate.yml.tmpl` workflow template with a `workflow_dispatch` historical-SHA backfill entry point. Missing, failed, cancelled, pending, unreadable, classifier-error, code, mixed, code-root, and workflow-edit diffs remain strictly fail-closed.
