---
id: session-start-note-defaults
tasks: [T14864]
kind: feat
summary: "cleo session start takes --note, and --scope and --name become optional (global, then the agent handle)."
---

A bare "cleo session start" used to fail with "Missing required argument: scope". Now --scope defaults to global and --name to the --agent handle (then CLEO_AGENT_ID, then the generated name); explicit values win. New --note "text" records a note on the session when it starts (session.notes and the focus-state session notes). The same defaults apply to session.start over the dispatch API.
