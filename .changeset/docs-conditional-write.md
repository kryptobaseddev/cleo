---
id: docs-conditional-write
tasks: [T15960]
kind: fix
summary: "Check whole-document saves under the same lock that commits the revision and body"
---

Studio and CLI can prevent a stale draft from silently replacing a newer edit. The new update flag `--if-match` accepts a version UID or SHA-256. The CLI returns `E_DOC_CHANGED` for a stale draft. Studio signals a precondition failure and retains the draft. An update using only `--base-version-uid` still uses section merging.
