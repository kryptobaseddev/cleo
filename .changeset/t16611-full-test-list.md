---
id: t16611-full-test-list
tasks: [T16611]
kind: fix
summary: 'cleo complete judges a test run by every file in its report. A run of more than 200 test files was judged by the first 200 names, so a test that passed was called "not run"; this also corrects results recorded earlier. When the report is not on this device, the message says that the list was cut and what to do, and cleo verify warns to keep such a report.'
---
