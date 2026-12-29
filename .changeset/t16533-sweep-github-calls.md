---
id: t16533-sweep-github-calls
tasks: [T16533]
kind: fix
summary: 'The merge sweep uses far fewer GitHub requests: it asks each question once per run, reads the status of all open pull requests in one request, and reads a waiting pull request only when it has time to judge it. When the list of open pull requests cannot be read, it posts no status.'
---
