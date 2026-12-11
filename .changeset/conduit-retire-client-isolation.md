---
id: conduit-retire-client-isolation
tasks: [T13933]
kind: fix
summary: "The runtime poller and heartbeat no longer call Conduit, a client: true project is fenced to its own AgentMBX mailbox namespace, and packages/nexus is documented as the Code Graph"
---

`AgentPoller` polls only the injected transport and `HeartbeatService` is a retired no-op, so no runtime service calls `conduitFetch` any more (exports, config fields and the `RuntimeHandle` shape are unchanged; `handle.heartbeat` is always `null`). New `orchestrate.client` (default false) and `orchestrate.clientNamespace` config: for a client project the AgentMBX adapter refuses any send from or to a mailbox outside its own namespace with `E_CLIENT_ISOLATION`, and relaying an Orca worker report goes through that guard. `packages/nexus` docs now call it the Code Graph, distinct from the CLEO Nexus cloud; the package name is unchanged.
