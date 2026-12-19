---
id: config-resume-anchors
tasks: [T15144]
kind: feat
summary: "cleo config set/get with --scope project now author and read project.resumeAnchors in .cleo/project.json through the identity-bound manifest writer"
---

`project.resumeAnchors` is a reserved config key. Its value lives in the tracked
`.cleo/project.json` manifest, never in a runtime `config.json`.

- `cleo config set project.resumeAnchors '{"expectedProjectId":"<id>","anchors":{...}}' --scope project --type json`
  replaces the declaration; `"anchors": null` clears it. The request must carry
  exactly those two keys, and `expectedProjectId` must match the manifest id.
  The result is the writer's committed readback: project root, expected and actual
  id, manifest file, sha256 of the committed bytes, and the declaration.
- `cleo config get project.resumeAnchors --scope project` reads the manifest only.
- Global and merged scopes, nested or parent keys, `config unset`, and the
  legacy cascade reader are refused with exit code 6 (the CLI reports 1). No runtime
  config shadow is read, written or unset, and malformed unrelated config cannot
  hide a committed manifest write.
- A valid declaration attests syntax and project identity only, not that the
  referenced tasks, decisions or documents exist or carry owner authority.
