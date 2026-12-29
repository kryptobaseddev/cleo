---
id: t16550-routine-decision
tasks: [T16550]
kind: feat
summary: 'An agent records a routine choice in one command, without the owner: `cleo ask <task> --request <question JSON> --decide <label> --reason "<why>"`. The question, the options, the choice and the reason are stored as an agent decision and the task is not parked. `cleo briefing` lists the newest three as `agentDecisions`, apart from owner decisions. A new choice on the same question replaces the earlier one.'
---
