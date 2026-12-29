---
id: t16535-catalog-files
tasks: [T16535, T16454, T15185]
kind: feat
summary: "The sync catalogue says which column of a table names a file: documents and their versions."
---

A server can now tell which files a project must have on it, and report the missing ones. A synced hash column that is neither marked as a file nor listed as not a file now fails the catalogue test.
