---
id: t16536-readable-pull
tasks: [T16536]
kind: feat
summary: Taking over the changes of a readable cloud stream in one local step; nothing uses it yet
---

The pages of a pull are stored first and applied together, so a stop leaves the
store as it was. Changes not sent yet stay, and what this version cannot store
is kept with its reason and tried again. No command calls this yet, and today's
encrypted sync is unchanged.
