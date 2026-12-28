---
id: t16169-signed-host-enrolment
tasks: [T16169]
kind: feat
summary: 'When cleo login connects a computer to Cleo Nexus, AgentMBX 0.5.125 or later now signs the request with the key of that computer. Public keys are public, so without the signature somebody who knows them could register the computer of another person. An older AgentMBX still connects without a signature; if Nexus needs one, cleo doctor names the version to install.'
---
