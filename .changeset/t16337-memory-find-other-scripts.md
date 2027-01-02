---
id: t16337-memory-find-other-scripts
tasks: [T16337]
kind: fix
summary: cleo memory find finds memories by words in Cyrillic, Greek, Arabic, Hebrew and other scripts
---

A search of the project memory dropped every word without a letter from A to Z, so a memory in Cyrillic or Greek could not be found by its words. A leading or trailing accented letter was cut off as well: `été` was not searched, and `café` was searched as `caf`. The same rule served `cleo memory find`, `cleo memory decision-find`, the memory of a briefing and the one of a context pull, and all four are repaired. The search of documents had its own rule, which already kept such words.

English questions are searched for exactly as before.

These limits remain:

- A script without spaces, such as Chinese or Japanese, is one word to the index up to the next punctuation mark. A search finds what such a run starts with: `部署决定` is found by `部署` and not by `决定`.
- A word of one character, such as `茶`, is not searched for and finds nothing.
- The index splits Hindi at its vowel signs and keeps only the letters between them, so `पानी` also finds `पुनः`.
- The main brain and lessons are searched without an index, by parts of words. The main brain tells capitals from small letters outside A to Z, so `йога` does not find `Йога` there.
