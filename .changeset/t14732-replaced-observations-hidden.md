---
id: t14732-replaced-observations-hidden
tasks: [T14732]
kind: fix
summary: "An observation that names its replacement no longer shows as current memory, and restoring one no longer brings a replaced row back"
---

Replaced observations were hidden only by `invalid_at`. A row that kept
`superseded_by` but lost `invalid_at` came back as current. That happens when one
device replaces an observation while another restores it, because sync merges the
two columns separately.

- One rule now hides an observation with `superseded_by`, as it already did for
  decisions. `cleo memory find`, the briefing and spawn context, `digest`,
  `recent`, `diary`, `watch`, `pending-verify`, tier counts, lessons, the task
  code footprint and the memory bridge leave such rows out. Some counts may drop.
- The memory bridge and Studio's blocker trace also leave out replaced decisions.
- A replaced row can no longer be promoted to a higher tier or verified.
- The rows stay readable with `cleo memory fetch`, in the timeline and in a
  search that includes history.
- Storing a text again that only a replaced row holds makes a new current row.
  It no longer merges into the hidden one.
- Restoring quarantined observations skips rows replaced since. The reported
  count is lower by those rows. A knowledge repair rollback that includes such a
  row is refused.
- `cleo doctor knowledge` lists observations, in the project and the global
  store, whose replacements loop or end in a missing row. They are hidden, as
  decisions are, and nothing repairs them automatically. To use such a text
  again, read it with `cleo memory fetch` and store it with `cleo memory observe`.
- With more than 2000 decisions and observations in the project, the default
  doctor run skips this check. `cleo doctor knowledge --budget-ms 30000` runs it.
- Task proposals from cited observations no longer use retired rows.
- The AKB memory pilot (off by default) also exports a row with an empty successor as
  replaced. Export files made before are outdated and refused; export again.
