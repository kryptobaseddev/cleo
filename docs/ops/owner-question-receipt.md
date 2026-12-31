# Detached owner-question receipt contract

**Status: verification foundation, not a working remote-answer route.** Existing
CLEO work: T14459 AC2–4 (owner-question route, park independent work, authenticated
correlation), T14302 (park-and-continue), T15989 (exact task block), T15699 (native
wait lifecycle), T16696 (multiple questions), T16821 AC6–7 (deduplicated escalation
and opaque events). This is a partial implementation; those acceptance criteria
are not closed.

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

1. Use existing `cleo ask <task>` to persist/park the explicit question. A
   new local preparation entrypoint must verify the active main bound session,
   exact proposed D-record, project ID/owner enrollment, provider/generation,
   offered options and matching task hold. Persist a random UUID request ID,
   immutable request hash, issue/expiry (at most 24h), and pending state before
   sending anything. One current request per question; re-render identical
   pending request rather than minting duplicate notices. If the actual native
   provider is waiting, record that separately; don't claim detached resume
   support. Continue unrelated work only where the harness supports it.
2. Publish an opaque event/locally authenticated encrypted AgentMBX owner
   question. Do not include question text in public wake payloads. Owner UI
   resolves the current request using authenticated owner identity, displays
   exact labels/descriptions, allows explicit choice, signs the exact answer
   bytes with the confirmed enrolled project-owner key, and returns it in a
   directly OWNER-signed envelope. Agent text, delegated authority by itself,
   generic approval, and an arbitrary trust label cannot substitute.
3. The helper in `owner-question-receipt.ts` supplies fixed-order request hash
   and answer bytes with domain separation, strict receipt shape, exact
   decision/project/session/generation/nonce/option/expiry matching and actual
   Ed25519 verification. It receives current trusted owner key and current
   persisted request from the local authority layer, never from caller-supplied
   answer metadata. Outer envelope verification remains a mandatory separate
   gate: run local AgentMBX CLI for exact source ID; verify direct OWNER trust,
   matching framed boundary, no unrelated/external taint, strict structured
   body. Do not parse untrusted content as header.
4. Consume only inside the durable current decision/task transaction: re-read
   current request and expiry, current owner key and session generation, exact
   question/option snapshot, native wait state, and atomically compare-and-set
   unused nonce. Store signed choice and provenance, close only that question
   and release only its own task block; leave unrelated/newer task holds intact.
   Reject replay, replacement, revocation, changed generation or expired request
   without any ledger write. Crash before commit leaves receipt retryable;
   crash/lost response after commit returns existing proof rather than applying
   again. No database transaction held over AgentMBX network reads.
5. Ledger response says owner choice recorded and `nativeResolution: not-proven`.
   Native adapter may independently establish an exact prompt ID/generation
   acknowledgement, only using a supported provider mechanism from an explicit
   owner choice. Otherwise the native prompt remains pending and user-facing
   status says so. No simulated keypress, default choice, fabricated provider ACK,
   or unrelated approval action.

## Gates before wiring any consumer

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
- Existing `--via mbx-owner` source gate must be replaced or disabled for
  arbitrary header-only answers when the structured receipt path ships. Prepared
  requests must not be bypassable with manually asserted `--via ask-tool`;
  actual native hook matching stays explicit. Document behavior to both agents
  and owner; never default a choice.
- Owner mobile signer, event delivery/ack, current owner enrollment resolution,
  idempotent ledger transaction, and native acknowledgement are not wired by
  this foundation. No live owner prompt, grant, mail, or task has been changed.

## Cryptographic fixture

The included Vitest fixture uses real generated Ed25519 owner/foreign keys and
signed exact/incorrect claims; it covers mismatched binding, altered options,
wrong owner, expiry, unrelated notice and tampering. It does **not** prove the
durable consume or native provider path. The helper intentionally remains pure
and has no call sites until the authority and transaction layer is implemented.
