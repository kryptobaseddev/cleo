---
id: t16179-memory-store-doc
tasks: [T16179]
kind: feat
summary: cleo memory store takes --doc, so a learning or pattern is linked to the document it came from
---

`cleo memory store --type learning|pattern --doc <slug|id|sha256>` links the entry to that document. An unknown document is refused and nothing is stored. Gateway and SDK clients send the same reference as `linkedDoc` on `memory.learning.store` and `memory.pattern.store`; it used to be dropped without a word. A `linkedDoc` that is not a string, or an `examples` or `applicableTypes` that is not a list of strings, is refused with `E_INVALID_INPUT` before anything is stored; that includes `null` for `examples` and `applicableTypes`, which used to count as not given. The result contracts name `originLinks`. The command refuses a repeated `--doc` or `--linked-task`, of which only the last used to count, and an empty `--linked-task`, which used to be ignored.
