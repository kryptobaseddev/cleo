---
id: t16287-upload-candidate-at-once
tasks: [T16287]
kind: perf
summary: A stable release uploads its candidate packages at once and notices sooner when npm shows them
---

npm scans every version from its upload on, so 17 of the 18 candidate packages now upload
together instead of in five waves. The two waits for npm look every 15 seconds instead of
backing off to 60. Packages are published exactly as Build & Verify built them; four of them
used to rebuild themselves during the upload.
