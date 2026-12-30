---
id: t16683-plan-in-everyday-words
tasks: [T16683]
kind: fix
summary: cleo docs query ranks the current plan of the work first when it is asked for in everyday words
---

- "recover goals after a crash" now finds the plan "Goal recovery" first. Word endings and filler words no longer decide. A plan of unfinished work is lifted when two words of the question stand in its title or handle. A word the plan lacks never removes it. An exact title or handle still leads.
- `cleo docs query --type plan` gives every current plan that has a word of the question, before old versions. Rare words count more than common ones, and words in the title more than in the text.
