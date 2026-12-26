---
id: confusables-generator-check
tasks: [T14885]
kind: fix
summary: "the confusables table test regenerates it from the vendored UTS 39 source and compares byte for byte; generate-confusables.mjs is in the CI code filter"
---

The review-verdict test now checks the committed confusables.generated.ts is exactly what scripts/generate-confusables.mjs renders (then biome-formatted) from the vendored confusables.txt, not just its metadata format. The generator exports renderConfusables and only runs as a command when invoked directly. scripts/generate-confusables.mjs is added to the code path filter in ci.yml and macos-main.yml, so a change to it runs the unit tests that import it.
