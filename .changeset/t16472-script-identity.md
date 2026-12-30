---
id: t16472-script-identity
tasks: [T16472]
kind: fix
summary: 'A caller with the conversation ids of two agent programs counts as a script of the program holding a session only when it names that session with CLEO_SESSION_ID. A script whose parent programs ps cannot read is told to run the command again instead of to work in a session of its own.'
---
