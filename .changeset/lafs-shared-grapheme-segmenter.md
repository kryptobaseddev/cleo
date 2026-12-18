---
id: lafs-shared-grapheme-segmenter
tasks: [T15071]
kind: perf
summary: "LAFS token estimation reuses one Intl.Segmenter and counts ASCII strings without it, cutting about 1.5 s of CPU from cleo briefing on a large store"
---

`countGraphemes` in `packages/lafs/src/tokenEstimator.ts` built a new
`Intl.Segmenter` and an array of segments for every string it measured. On
an 8000+ task store that was the hottest function of `cleo briefing` (1.3 to
1.6 s self time) and `cleo resume` (250 to 330 ms). It now uses one
module-level segmenter, counts pure-ASCII strings with a loop (CR LF counts as
one grapheme, as Intl.Segmenter does), and counts segments without
materialising them. Token counts are unchanged.
