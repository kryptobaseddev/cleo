---
id: living-docs-contracts
tasks: [T15018]
kind: feat
summary: "Contracts for living docs: blocks, revs, guarded ops, anchors, threads, suggestions, widgets, share grants and doc events"
---

`@cleocode/contracts/docs/living` declares the wire shapes of the block-level doc engine (spec living-docs-engine): `DocBlock`, `DocRev`, the six `DocOp` kinds with block-id or quote targets, `DocGuard`, the six anchor surfaces, `DocThread`, `DocComment`, `DocSuggestion`, the chart, diagram, html and question widget specs, `DocShareGrant` and `DocEvent`. Every object schema is strict, so an unknown key is refused by name. Types and schemas only; the engine lands in core later.
