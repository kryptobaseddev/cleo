---
id: docs-rename-retain-links
tasks: [T14231]
kind: fix
summary: "Preserve both names and the existing revision when a planned document has unchanged bytes"
---

Modernize verifies the live source and owner before renaming a document. The old slug stays resolvable and the receipt supports rollback. Missing survivors stop the file phase. For earlier skipped renames, review the current name and attachment ID in a store plan and apply the corrected name with the existing store-only rename operation.
