---
id: t16537-mac-suite-on-joint-branch
tasks: [T16537]
kind: improvement
summary: The full macOS suite a release needs starts on the joint branch once its Linux tests are green, and only changes in packages/ and crates/ void an older green run
---

v2026.12.27 had to wait for a full macOS suite after its tag. The suite now runs before the merge, and the release accepts that run.
