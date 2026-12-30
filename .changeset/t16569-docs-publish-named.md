---
id: t16569-docs-publish-named
tasks: [T16569]
kind: fix
summary: "cleo docs publish --for <owner> --to <path> works as documented, and publishes the document you name"
---

`cleo docs publish --for <owner> --to <path>` ended with a missing-argument error. It now publishes the current version of the owner's only document. When the owner has several documents it refuses with `E_DOC_AMBIGUOUS`, lists their names and writes nothing; before, the newest one was taken.

A document named by slug, file name, attachment id or SHA-256 is now the one that is published. Before, `cleo docs publish <slug> --for <owner> --to <path>` ignored the name and published the newest document. Naming one document and passing another with `--attachment` is refused.

`cleo docs remove` now also removes the document from the owner's file list, so a removed document can no longer be published.
