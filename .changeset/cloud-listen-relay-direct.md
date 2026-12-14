---
id: cloud-listen-relay-direct
tasks: [T14851]
kind: feat
summary: "cleo cloud listen --enrolment serves cleo_* over relay-cf directly with a Nexus host grant (no AgentMBX daemon)"
---

relay-cf admits a CLEO host on a Nexus-grant project (NEXUS_PROJECTS on, RELAY_HOSTS_<ID> unset) only when every hop carries the host's grant_v1 in x-mbx-grant. The AgentMBX daemon never sends one, so Nexus's cleo_* requests ended in "target not enrolled". With --enrolment, --host, --host-key-file and --enc-key-file (and --relay-url), the listener now pulls, opens, replies and acks through the stateless agentmbx/relay client (agentmbx >= 0.5.65, loaded at run time; CLEO_AGENTMBX_RELAY overrides the path). The grant is fetched from Nexus with the host request signature and refreshed after refresh_after; an in-date grant keeps serving through a failed refresh. A sender key id is reported only when the envelope's sig.key is the fingerprint of the key relay-cf authenticated, so the Nexus relay key set (or --signer-key pins) stays the trust anchor. Relay acks are cumulative through the highest contiguous handled seq; unopenable items are quarantined and acked past. Replies are sealed to the requesting Nexus host's key and are idempotent per idempotency key. Without --enrolment nothing changes.
