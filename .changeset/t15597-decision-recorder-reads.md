---
id: t15597-decision-recorder-reads
tasks: [T15597]
kind: feat
summary: "cleo ask show and cleo memory decision-get read one owner question or decision by id, with the session and agent that recorded it"
---

A goal verifier could not read who recorded a decision, or how an owner answer
arrived, without parsing prose.

- `cleo ask show <id>` returns the question, its options, the answer, and how
  it arrived (`answeredBy`, `via`, `source`, `answeredAt`, `sessionId`). When
  the stored text does not say exactly how it arrived, `answeredBy` is null.
- `cleo memory decision-get <id>` returns one decision with
  `recorder {sessionId, agentId}`; `--scope global` reads the main brain.
- `brain_decisions` gains `recorder_session_id` and `recorder_agent_id`
  (forward-only migrations, NULL for every existing row). An unbound call
  records a null session; an unset `CLEO_AGENT_ID` records a null agent.
- Storing an existing decision again with a confirmation state now applies that
  state, the task, the decider and the recorder together. Without one, the state
  is kept, and the recorder becomes null if another call rewrote the rationale.
- A replaced or swept decision reads as `superseded`.
- The agent id is a same-user convention, not an attestation, until per-agent
  keys exist (T15383).
