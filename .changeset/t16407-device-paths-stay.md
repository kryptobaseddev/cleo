---
id: t16407-device-paths-stay
tasks: [T16407]
kind: fix
summary: Sync, cloud backup and the memory export no longer send folder paths of your device
---

Task evidence stores where a check ran: the project folder, the working directory, the program and the files it read. These paths, the resolved path of each evidence file, the tree a note belongs to and a project's git address left the device with every sync, although they mean nothing elsewhere and can show a user name. They now stay on the device. Another device gets the file or folder name only, and paths inside the project as before.

Your own device keeps its full values, also for a completed task and after a restore. What an older release already sent is not changed on the server.
