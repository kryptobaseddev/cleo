---
id: dream-path-project-store
tasks: [T13066]
kind: fix
summary: "the dream cycle now reads and writes the store of the project it runs for, even when more than one project is open"
---

The dream path looked its brain store up without naming the project. With two
or more projects open, as in the sentient daemon, that lookup returns nothing,
so the volume and idle triggers saw no observations and the dreamer upgrade
(surprisal scoring, tree build and specialists) skipped every step.

- The volume and idle triggers, `cleo memory dream --status` and the dreamer
  upgrade now resolve the store from the project root they were given.
- The surprisal, surprisal-tree and specialist helpers no longer fall back to
  the ambient store: callers pass the project's store handle.
