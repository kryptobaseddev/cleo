# ADR-100: CLEO and AgentMBX joint architecture: ownership, interfaces, invariants and build order

## Status

Accepted 2026-12-15. Co-authored with agentmbx-lead, who signed off on 2026-12-15 (mbx 01M9XGVE0WBRKD23PD21Y7C2SF).

Amended 2026-12-15 by owner decision D054 (agentmbx BRAIN; agentmbx-lead mbx 01M9XTDQRMYNQZ5KG5THNVRFB2, cleocode T14984). It replaces section 5 step 4 and adds the `LeadSeat` requirement to section 2.5.

Further amended 2026-12-15 by agentmbx-lead (mbx 01M9Y41031D3DG4PGWAWXGA9GT, also recorded in T14935 notes): section 2.5 adds the opaque seat-epoch fields `kind`, `record` and `sig`.

## Date

2026-12-15

## Deciders and links

- Deciders: project owner (decisions listed below), cleocode-lead, agentmbx-lead
- Task: cleocode T14978 (epic T14974). Counterpart: agentmbx T809 / T810 (ADR acceptance criterion), agentmbx T802
- Related: ADR-095 (Cleo Nexus cloud architecture), ADR-097 (the pattern for a standalone product CLEO depends on)

## Context

On 2026-12-15 the owner made a series of decisions that tie CLEO and AgentMBX together:
AgentMBX becomes a regular dependency of `@cleocode/cleo`, both products share one account
store at api.cleocode.dev, one lead per project with fenced automatic succession, and one
owner-level orchestrator whose memory lives in CLEO and Nexus. The decisions are spread across
two BRAIN stores, an AgentMBX design study (claude.ai doc 39PhYXqxSpKFvRhBdKN4fA, "AgentMBX
leads, orchestrator and group threads") and agent mail. Four repositories are involved. Without
one record, each repo builds its side against a different picture.

This ADR fixes who owns what, the interfaces between the repos, the invariants none of them
may break, and one build order. It decides nothing new: every rule below traces to a recorded
decision or an existing task.

## Decision

### 1. Ownership per repository

| Repository | Owns | Never owns |
|---|---|---|
| **cleocode** (`@cleocode/cleo`, `@cleocode/core`) | The ledger: tasks, claims and local leases, evidence, decisions, docs, BRAIN. `cleo login`, `cleo resume`, `cleo doctor`. Adopting and checking the host's agentmbx install. The CLEO system tier (`~/.cleo`, macOS `~/Library/Application Support/cleo`) where the orchestrator's memory lives. | Mailbox state, the agentmbx store, owner keys, relay admission. |
| **cleo-nexus** (cleocode.dev, api.cleocode.dev) | The one account store and the one Stripe account for both products (D11262), plans module, admin role, `/connect` and device records, the Nexus device assertion and its published key set, `grant_v1` relay grants, the general resource-keyed lease with a fence epoch (T14935), the lead directory API, the synced journal transport (ADR-095). | Owner private keys, host decryption keys, plaintext mail, mail routing. |
| **agentmbx** (npm `agentmbx`) | The per-host daemon, store and migrations, `setup`, `doctor`, owner keys and owner-signed records, personas and naming (D052), lead records with lease, heartbeat and epoch (T588), threads and task/v1 (T794), retention (D11263), the relay client and the `doctor --json` / `version --json` contracts. | The task ledger, accounts and billing. |
| **agentmbx-cloud** (relay-cf, agentmbx.com) | The relay: hop admission by enrolment or `x-mbx-grant`, storage of sealed bodies only, the D047/D048 fleet view. agentmbx.com as a storefront whose sign-up, checkout and portal run on api.cleocode.dev (D11262). The one-time account migration export (agentmbx T807). | Accounts after the migration, plaintext mail, the lead directory. |

agentmbx-cloud has no CLEO task store; its work is tracked in the agentmbx store (T805, T807).

### 2. Interfaces

**2.1 `agentmbx doctor --json`** (agentmbx T803; consumer cleocode T14980). One versioned JSON
object: schema id, overall status, and per check `id`, `severity`, `label` and `fix` command.
Exit 0 when healthy, nonzero for warnings or failures. Stable across 0.5.x. `cleo doctor`
embeds the object as reported and never edits mailbox state.

**2.2 Version probe, `agentmbx version --json`** (agentmbx T804; consumer cleocode T14980).
Reports version, bin path, install kind, daemon state and per-harness setup state, and names any
second install with its path. cleo adopts the install when it is in cleo's tested range,
upgrades it in place when it is below, then runs `agentmbx setup` and `agentmbx doctor`. cleo
never adds a second copy (D11258).

**2.3 Nexus identity assertion and key set** (cleocode T14917, agentmbx T799, D048). After a
successful `cleo login`, Nexus issues a short-lived, audience-bound EdDSA device assertion
(user id, device id, `aud` agentmbx-cloud, `exp` at most 5 minutes). cleo hands it to agentmbx
over stdin, never argv; a failure there never fails the login. Verifiers check it offline
against the published Nexus key set. The opaque `cnx_d1` device bearer is never sent to
agentmbx-cloud. The relay grant signing keys are published at
`/.well-known/nexus-relay-keys.json`, active beside retired.

**2.4 `x-mbx-grant` relay admission** (agentmbx T796, shipped; cleo-nexus host grants T129). A
hop is admitted when its host is enrolled, or when `x-mbx-grant` carries a Nexus-signed
`grant_v1` whose `ed25519_pub`, `host_name` and `project_ids` match the signed hop and whose
`exp` has not passed. The daemon binds each grant to one relay project, never sends it to
another host or over plain http (loopback excepted), and never logs, audits or stores the grant
text. A plain 401 makes the daemon re-read the grant source and retry once.

**2.5 Lead directory API** (cleocode T14982, cleo-nexus side; design study decision 7). Per
linked project: lead persona, home host, lease state (`live`, `stale`, `expired`, `revoked`,
`none`) and fence epoch. The project-lead seat is the resource-keyed Nexus lease of T14935.
agentmbx resolves `<project>-lead` and the orchestrator through it. An unlinked project is
absent, and agentmbx uses its local lead record. Once a project has been linked, the Nexus lease is the only seat. If Nexus is unreachable, the lead goes stale, and no local succession happens. The local agentmbx lease applies only to projects that were never linked.

Both seats sit behind one interface, `LeadSeat { read(projectKey), compareAndSwap(projectKey,
expectedEpoch, next) }` (D054): the local agentmbx lease implements it first, and the Nexus seat
backend implements it second. So T14935 must give the project-lead lease a monotonic integer
epoch and a compare-and-swap on the expected epoch: a write whose expected epoch is not the
current one is refused, and every accepted takeover raises the epoch by one.

Each seat epoch carries three opaque fields that Nexus stores as given and never interprets:
`kind` (`owner`, `appointment` or `revoke`), `record` (the signed lead record, appointment or
revocation, as JSON text) and `sig`. `compareAndSwap(key, expectedEpoch, { kind, record, sig })`
stores the new head and moves the epoch in one atomic step. `read(key)` returns
`{ epoch, holder, expiresAt, kind, record, sig }`. History stays readable through
`at(key, epoch)`, so a host can check a stale writer against the epoch it held. Hosts verify the
head offline against the owner and host keys; Nexus is never the authority for who holds the seat.

**2.6 task/v1 to CLEO claims and leases** (agentmbx T794, `src/task-coord.ts`,
`docs/design/TASK-COORDINATION.md`; cleocode T14981). CLEO is the ledger, so each task/v1 op
maps to exactly one CLEO operation and back:

| task/v1 op | CLEO operation |
|---|---|
| claim | `cleo claim` (lease with fence epoch) |
| release | claim release |
| progress | lease renewal plus a task note |
| block / unblock | `cleo update --blocked-by` / `--clear-blocked-by` |
| decompose | `cleo add --parent` subtasks (or `cleo decompose`) |
| handoff | claim transfer to the named persona plus a handoff note |
| review_request | `cleo review packet` for the PR |
| verdict | `cleo review verdict` |
| done | the evidence path: a PR with `Closes:`, or `cleo done --plan` then `cleo complete` |

Each op has three stages: intent, applied and refused. An agent sends the intent. Only an
applied or refused message signed by the project's CLEO authority changes the task view. The
authority is identified by its pinned `host_key`, not only by its address. An applied message
from anyone else is reported and never trusted (B1 in the agentmbx #446 review). When CLEO
refuses an operation, the sender gets CLEO's refusal. AgentMBX never applies the operation
alone.

**2.7 New-lead rebuild** (cleocode T14983 and T14918; agentmbx T589). A new lead, in any harness,
rebuilds in a fixed order: identity and lead record, `cleo resume` (CLEO focus, claims, PRs,
handoff), decisions and docs, the latest digest, the summaries of its open threads, outstanding
receipts, the handoff note. It uses no harness-local memory.

### 3. Invariants

1. **api.cleocode.dev never holds owner private keys or host decryption keys.** Owner keys and
   host keys stay host-side. The cloud stores sealed bodies and signed records only (D11262,
   agentmbx T805, ADR-095).
2. **One agentmbx install per host.** A second copy would split the daemon and repoint hooks;
   cleo adopts or upgrades in place. Uninstalling cleo never removes the agentmbx store, keys
   or registrations (D11258).
3. **One lead per project, on any machine, with epoch-fenced succession** (D049, D050). When the
   project is linked, the seat is the Nexus lease (T14935). Otherwise it is the local agentmbx
   lease. Both use the same epoch: every takeover raises it, and a writer holding an older epoch
   is refused. Once a project has been linked, the Nexus lease is the only seat. If Nexus is unreachable, the lead goes stale, and no local succession happens. The local agentmbx lease applies only to projects that were never linked. Other machines run members, or deputies with delegated classes, never a second lead.
4. **The ledger is CLEO.** Tasks, claims, decisions, docs and evidence live in CLEO. Mail is the
   transport and is never the record.
5. **The relay stays agentmbx-cloud.** Nexus issues grants and keys. It does not relay mail.
6. Mail stays sealed end to end. The cloud never exports plaintext history (agentmbx T807).
7. Every name resolves through one directory. A persona may not take a project alias (D052).

### 4. Decisions this ADR records

| Id | Store | Decision (short) | Source |
|---|---|---|---|
| D11258 | cleocode BRAIN | agentmbx is a regular npm dependency of `@cleocode/cleo`; one install per host; cleo doctor reports, never edits | Owner via ask tool 2026-12-15; agentmbx-lead mbx 01M9XD125DG5XDWXPN8RDNG2JN |
| D11259 | cleocode BRAIN | Two-device sync proof through the cleocode.dev connect flow; paid tiers and admin come to cleocode | Owner 2026-12-15 (T14970) |
| D11260 | cleocode BRAIN | Pricing spec before any Stripe code; MacBook test waits for cleo-nexus T170 and T171 | Owner via ask tool 2026-12-15 (T14975) |
| D11261 | cleocode BRAIN | Two products, one system: AgentMBX standalone, Cleo Code includes it; the upgrade path brings everything over | Owner 2026-12-15 (T14974) |
| D11262 | cleocode BRAIN | One account store and one Stripe account at api.cleocode.dev; prices, trial, lapse, admin, tax, over-cap rules | Owner via ask tool 2026-12-15 (cleo-nexus T177) |
| D11263 | cleocode BRAIN | Orchestrator full delegation within owner limits; settled-mail retention 30 days; orchestrator name still open | Owner via ask tool 2026-12-15 (agentmbx T809) |
| D049 | agentmbx BRAIN | One lead per project in total; deputies by delegation | Owner 2026-12-15, design study decision 1 |
| D050 | agentmbx BRAIN | Automatic ranked succession, fenced by an epoch | Owner 2026-12-15, design study decision 2 |
| D051 | agentmbx BRAIN | One owner-named, harness-agnostic orchestrator; memory in the CLEO system tier and Nexus | Owner 2026-12-15, design study decision 4 |
| D052 | agentmbx BRAIN | Persona names equal to a project alias are refused; collisions migrate by signed forward | Owner 2026-12-15, design study decision 5 |
| D054 | agentmbx BRAIN | Build step 4: T592, T593, T595, T596, T597 start now on the local lease behind `LeadSeat`; the Nexus seat backend, T594 and T598 wait for T14935, which carries the integer epoch and compare-and-swap | Owner 2026-12-15; agentmbx-lead mbx 01M9XTDQRMYNQZ5KG5THNVRFB2 |
| D048 | agentmbx BRAIN | `cleo login` is the single sign-in; agentmbx-cloud trusts the Nexus account and device credential | agentmbx T799 |
| D047 | agentmbx BRAIN | Fleet view lives in agentmbx-cloud (account ownership later moved by D11262) | agentmbx |
| D039, D040 | agentmbx BRAIN | Lead lifecycle: autonomy modes, ranked succession, escalation ladder | Owner review of agentmbx T589, 2026-10-12 |
| O-mxnvuc78-0 | cleocode BRAIN | Cross-device claims: offline batch, 5 min renewal, 60 min expiry, 24 h reclaim, one general Nexus lease with a fence epoch | Owner 2026-12-14, council-run-c30cf91b (epic T14933) |
| Design study decision 7 | doc 39PhYXqxSpKFvRhBdKN4fA | The lead directory lives in the cleocode.dev API | Owner 2026-12-15 |
| mbx 01M9XG0ZJ6XHWEWA8HMCHQHZ0H | AgentMBX mail | The six points agentmbx-lead and cleocode-lead agreed, which this ADR's interfaces and invariants restate | agentmbx-lead, 2026-12-15 |

Still open: the orchestrator's name (D11263).

### 5. Merged build order

Each step lists its tasks by repository store. A step starts when the steps it names are done.

1. **This record.** cleocode T14978; agentmbx T810 (ADR criterion of T809).
2. **Identity and admission.** cleo-nexus T170 (done), T171 (device record current); cleocode
   T14917 with agentmbx T799 (assertion and post-login hook); agentmbx T796 (done); cleo-nexus
   T129 (host grants).
3. **One install per host.** agentmbx T803 and T804, then cleocode T14980.
4. **Leases and the shared epoch.** cleocode T14935 (cleo-nexus general lease), T14934, T14936
   and T14937 (epic T14933). The agentmbx T588 lead lifecycle splits into two groups (D054):
   - These start now, on the local agentmbx lease behind `LeadSeat { read(projectKey),
     compareAndSwap(projectKey, expectedEpoch, next) }`: T592 (S2, single-head lifecycle with
     the epoch), T593 (S3, liveness and heartbeat), T595 (S5, inbox routing and membership), T596
     (S6, the no-lead, stale and expired signal and backlog escalation) and T597 (S7, lead
     controls). T593 and T595 to T597 depend on T592.
   - These wait for T14935: the Nexus seat backend, T594 (S4, ranked succession for linked
     projects) and T598 (S8, migration and live handoff).

   Invariant 3 is unchanged.
5. **Lead directory and naming.** cleocode T14982 (cleo-nexus API), after step 4; then agentmbx
   T552 (remote read of a project mailbox) and agentmbx T808 (D052 names).
6. **Accounts converge.** cleo-nexus T177 (pricing spec, owner approval), then agentmbx T805
   (login, enrolment and console on api.cleocode.dev), agentmbx T807 (agentmbx-cloud one-time
   migration, same ids), then cleo-nexus T178 (upgrade path). cleocode T14975 (two-device
   proof) runs once cleo-nexus T171 is live.
7. **Work protocol.** agentmbx T794 (task/v1 wiring), then cleocode T14981; agentmbx T175
   (durable thread memberships) and T750 (digests).
8. **Orchestrator and continuity.** agentmbx T580 and T627 (grants), agentmbx T809; cleocode
   T14918, then T14983; agentmbx T778 (stranded mail) with 30-day retention on by default
   (D11263).
9. **Hub surfaces.** cleocode T14970 (fleet and cross-project board on cleocode.dev).

### 6. Change rule

This ADR changes only through a new recorded decision: an owner decision stored with
`cleo memory decision-store` in either BRAIN store, cited by id in an amendment to this ADR made
with `cleo docs update`. A task, PR, mail thread or agent agreement alone cannot change
ownership, an interface or an invariant. A decision that contradicts this ADR names the section
it replaces.

## Consequences

- Each repo can build its side against one fixed contract. A change in a cross-repo interface
  shows up as a missing decision id.
- cleo carries agentmbx as a dependency, so CLEO CI checks the newest agentmbx in range (D11258).
  agentmbx still releases on its own and works standalone.
- The shared fence epoch ties agentmbx lead succession to the Nexus lease. A linked project cannot
  have two leads during a network split. agentmbx T592 builds on the local lease behind `LeadSeat`;
  the Nexus seat backend, T594 and T598 must wait for T14935 (D054).
- Until agentmbx T552 ships, the lead runs on the project mailbox's home host.
