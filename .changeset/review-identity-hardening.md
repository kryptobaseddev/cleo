---
id: review-identity-hardening
tasks: [T14852]
kind: fix
summary: A review verdict is recorded as the bound session's own agent; CLEO_AGENT_ID cannot override it, unidentified reviewers are refused, and look-alike letters compare equal
---

A review verdict took the reviewer's agent from `CLEO_AGENT_ID`, which any caller can set, so a
claimed author could review its own task by naming another agent, and a reviewer with no agent
id at all was recorded with a null identity. The reviewer's agent is now the handle (else the
identifier) its bound session registered under, with `CLEO_AGENT_ID` only as the fallback for a
session that carries neither. When `CLEO_AGENT_ID` names a different agent than the session
handle, the verdict is refused, and so is a reviewer with no resolvable identity.

The author/reviewer comparison key (`identityKey`) now applies NFKC and folds Cyrillic and Greek
look-alike letters to Latin, so full-width or look-alike spellings of an author's name are still
recognized as that author. It is used both when a verdict is recorded and when verdicts are judged.

`cleo add --acceptance` and `cleo update --acceptance` already keep a pipe inside a criterion
(`\|`, a quoted span, a JSON array, or repeated `--acceptance`); their help now says so.
