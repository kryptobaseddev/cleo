---
id: t16791-akb-engine-in-origin
tasks: [T16791]
kind: fix
summary: "An export of the AKB memory pilot names the engine that made it, and no other engine answers from it"
---

Off by default, and no command reaches it. After a change of the pinned engine, an export of
the older one still counted as current, although its entries, keys or words may differ. Every
change in a file now names the SHA-256 of its engine. A file of another engine, or one that
names none, gives no answer, and the refusal is counted as `file of another engine`. Its rows
can still be taken back, and a new export replaces it. Its proof holds only if the file was made
by the plan rules of this version too, as only the engine is taken from the file: an export of an
earlier version is named as different in every row. A comparison is not
ok for such a file and says which engine made it.

The way back: a CLEO from before this change cannot read the origin of a file that names its
engine. It withholds the file as `file from elsewhere`, the proof of the file fails, and an
export does not replace it. After going back, move the file and its `.index.json` away by hand
and export again. No memory is lost: SQLite has them all, and the older version can still take
the rows back from the file.
