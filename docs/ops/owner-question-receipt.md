# Detached owner-question receipt contract

**Status: detached local request and receipt transaction draft, not a working mobile or native-answer route.** Existing
CLEO work: T14459 AC2–4 (owner-question route, park independent work, authenticated
correlation), T14302 (park-and-continue), T15989 (exact task block), T15699 (native
wait lifecycle), T16696 (multiple questions), T16821 AC6–7 (deduplicated escalation
and opaque events). This is a partial implementation; those acceptance criteria are not closed. CI, independent review and real staged lead/mobile acceptance remain gates.

## Known gap

At the reviewed main `600f7dbf`, `owner-ask.ts:805` reads an AgentMBX message by
ID and checks its displayed OWNER authority header. It does not correlate the
body to the particular decision or selected option, bind the originating provider
session generation, establish a current project owner's separate explicit answer
signature, or atomically consume a nonce. A previously valid unrelated owner
message is not a valid answer. Native AskUserQuestion already has separate
pre/post-hook handling; recording a ledger decision is not proof of a native
provider response or resume.

## Contract and implementation stages

1. Use existing `cleo ask <task>` to persist/park the explicit question. The
   `cleo ask relay <decisionId>` local preparation entrypoint verifies the exact active admitted lead session,
   exact proposed D-record, project ID/owner enrollment, provider/generation,
   offered options and matching task hold. Persist a random UUID request ID,
   immutable request hash, issue/expiry (at most 24h), and pending state before
   sending anything. One current request per question; re-render identical
   pending request rather than minting duplicate notices. If the actual native
   provider is waiting, record that separately; don't claim detached resume
   support. This first route accepts only the actual orchestrator-admitted detached Claude lead: the adapter launches `--print --tools ""`, the unique explicit local admission record names its exact CLEO/provider session and process birth, and AgentMBX verifies the current lead role, mailbox holder and pinned generation/seat epoch. Interactive, unknown, ambiguous, stale process/lease, worker and malformed records refuse. The source checks the live holder outside the DB transaction, then rechecks the exact local record/pin and session generation inside it. The remote holder observation is statement-time evidence, not an atomic cross-service lease lock. Generic persisted provider labels or missing native lifecycle metadata are not detached proof. Existing wait rows use the strict actual lifecycle schema. Continue unrelated work only where the harness supports it.
2. Publish an opaque event/locally authenticated encrypted AgentMBX owner
   question. Do not include question text in public wake payloads. Owner UI
   resolves the current request using authenticated owner identity, displays
   exact labels/descriptions, allows explicit choice, signs the exact answer
   bytes with the confirmed enrolled project-owner key, and returns it in a
   directly OWNER-signed envelope. Agent text, delegated authority by itself,
   generic approval, and an arbitrary trust label cannot substitute.
3. The helper in `owner-question-receipt.ts` supplies fixed-order request hash
   and answer bytes with domain separation, strict receipt shape, exact
   decision/project/session/generation/admitted-detached-proof/nonce/option/expiry matching and actual
   Ed25519 verification. It receives current trusted owner key and current
   persisted request from the local authority layer, never from caller-supplied
   answer metadata. The local consumer separately reads the exact source through AgentMBX CLI and checks direct OWNER trust,
   matching framed boundary and exact pinned AgentMBX 0.5.132 local/verified-paired-host direct OWNER trust (never legacy unsigned or delegated), no unrelated/external taint (including a separate origin header), strict structured
   body. Do not parse untrusted content as header.
4. The local consumer uses the project transaction to re-read
   current request and expiry, current owner key and session generation, exact
   question/option snapshot, native wait state, and atomically compare-and-set
   unused nonce. Store signed choice and provenance, close only that question
   and release only its own task block; leave unrelated/newer task holds intact.
   Reject replay, replacement, revocation, changed generation or expired request
   without any ledger write. Crash before commit should leave the receipt retryable. After commit the signed body, source, verified time and accepted D-record result are durable; matching replay by the original bound courier returns that exact result without rereading the mailbox or applying twice. The current project owner and ledger provenance are rechecked; a mismatch refuses. No database transaction held over AgentMBX network reads.
5. Ledger response says owner choice recorded and `nativeResolution: not-proven`.
   Native adapter may independently establish an exact prompt ID/generation
   acknowledgement, only using a supported provider mechanism from an explicit
   owner choice. Otherwise the native prompt remains pending and user-facing
   status says so. No simulated keypress, default choice, fabricated provider ACK,
   or unrelated approval action.

## Gates before release

- Real local project DB fixture with authorized synthetic owner key; unrelated
  signed owner notice and valid receipt for another question/project/session/
  generation, forged body, expired receipt, replay, concurrent consumers, and
  cold restart. Exactly one durable accepted answer; no task change for invalid
  receipts.
- Preserve later unrelated task block and other open question; check generation
  change or key revocation between transport read and ledger commit; transaction
  rolls back nonce and ledger on injected failure.
- Native pending and provider unsupported explicitly refuse remote native
  resolution. Verify independent work continues when supported, without prompt
  input. Actual native hook response is a distinct test.
- Existing `--via mbx-owner` now requires a prepared exact receipt in this draft, not header-only authority. Prepared requests must not be bypassable with manually asserted `--via ask-tool`;
  actual native hook matching stays explicit. Document behavior to both agents
  and owner; never default a choice.
- The paired no-hands runner source accepts only `cleo ask request <taskId> --request <json>`, `cleo ask relay <decisionId>`, and `cleo ask answer <decisionId> --via mbx-owner --source <id> --option <label>`. It verifies the active admitted lead, current holder and own epic/decision before process start; the local transaction repeats scope and receipt checks. No other args, global flags, paths, manual ask-tool or local-owner modes are allowed on these verbs. A real launched detached lead is still a staged acceptance gate. Owner mobile signer, event delivery/ack, and native acknowledgement are still missing. The local consumer calls the existing enrolled-owner authority resolver; real enrollment and transaction behavior require CI fixtures and staged acceptance. No live owner prompt, grant, mail, or task has been changed.

## Cryptographic fixture

The included Vitest fixture uses real generated Ed25519 owner/foreign keys and
signed exact/incorrect claims; it covers mismatched binding, altered options,
wrong owner, expiry, unrelated notice and tampering. It does **not** prove the native provider path. The isolated DB tests exercise concurrent exact receipt application/cold recovery, rollback, prepared ask-tool bypass, and synthetic admitted lead records with actual process birth and mocked holder/enrollment. A real staged lead, owner mobile signer and remote provider acknowledgement remain separate gates.

Focused isolated Vitest run: 38 owner-ask DB tests and 15 receipt crypto tests passed (53/53). The owner enrollment and AgentMBX holder/frame are synthetic fixtures; actual process birth and project SQLite transactions are real. No claim of a live owner receipt or staged provider run.

The no-hands agent should park the dependent task, send the exact prepared request to the encrypted owner mailbox only, and continue unrelated tasks. If the owner signer or holder proof is unavailable, leave the question parked: generic owner headers and unrelated approvals are not valid choices, and retry loops do not help. Interactive native prompt guidance is unchanged.

Paired runner source focused tests: 88 runner tests (including exact fake-exec captures), 39 project SQLite owner-ask tests, and 15 receipt cryptography tests all passed (142/142); the detached prompt contract passed separately (1/1, other lead tests not run). These are isolated synthetic runtime fixtures, not a live launched lead or owner signer.
