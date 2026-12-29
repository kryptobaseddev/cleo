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
  `recent`, `diary`, `watch`, `pending-verify`, tier counts, lessons and the
  memory bridge leave such rows out. Some counts may drop.
- The rows stay readable with `cleo memory fetch`, in the timeline and in a
  search that includes history.
- Storing a text again that only a replaced row holds makes a new current row.
  It no longer merges into the hidden one.
- Restoring quarantined observations skips rows replaced since. The reported
  count is lower by those rows. A knowledge repair rollback that includes such a
  row is refused.
- `cleo doctor knowledge` lists observations whose recorded replacement is
  themselves or missing. They are hidden, as decisions are, and nothing repairs
  them automatically.
- Task proposals from cited observations no longer use retired rows.
