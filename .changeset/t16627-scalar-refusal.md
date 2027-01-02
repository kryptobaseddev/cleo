---
id: t16627-scalar-refusal
tasks: [T16627]
kind: fix
summary: "A refused or failed command never leaves its error in a shell variable: with --field or --output id, count, table or silent stdout stays empty and the error goes to stderr; cleo add drops a waiver it does not need with a warning"
---

**Breaking for callers that read an error from stdout with a scalar form.** With `--field`, and with
`--output` `id`, `count`, `table` or `silent`, a refused or failed command prints nothing on stdout,
exits nonzero and writes the error envelope to stderr (`silent`: its one line). The default JSON output
is unchanged: the envelope stays on stdout. ADR-086 §2.2 and §2.7 name the exception and the reason.

`cleo add` drops a `--depends-waiver` given without `--priority critical`, with the warning
`W_DEPENDS_WAIVER_DROPPED`, instead of refusing the task. An empty waiver is still refused.

The one safe form for a new number is
`id=$(cleo add 'X' --acceptance "..." --field /data/created/0) || exit 1`.
