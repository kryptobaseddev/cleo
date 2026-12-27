---
id: t15956-sync-linked-checkout
tasks: [T15956]
kind: fix
summary: "Automatic sync and cleo cloud sync now use the owning project's journal from a linked Git checkout."
---

Workers in a linked checkout could fail to sync project changes while global sync succeeded. Journal sync now follows the same Git link as the project store. The checkout keeps no separate database, and a mismatched replica is still refused.
