---
id: t16690-private-copies
tasks: [T16690]
kind: fix
summary: The side-file hook copies less, and its copies stay on this computer. Nothing is stored from a folder git ignores or whose name begins with a dot, from a folder in sideFiles.exclude, or in observe mode; notes outside a repository are only counted. cleo save --list and cleo resume show what agents saved themselves first and the hook's copies apart, one for each file. cleo save --forget and --forget-folder remove copies, also those an earlier version put into the store; they remove nothing from a store with a change journal for sync, which would keep the text, and say so.
---
