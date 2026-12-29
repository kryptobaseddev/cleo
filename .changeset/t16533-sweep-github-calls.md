---
id: t16533-sweep-github-calls
tasks: [T16533, T16543]
kind: fix
summary: 'The merge sweep closes the tasks of a new merge first and uses far fewer GitHub requests. It asks each question once per run, reads the status of all open pull requests in one request, and reads a waiting pull request only when it has time to judge it. A pull request with many tasks goes on where the last sweep stopped, and a sweep that is stopped leaves its pull requests due for the next one.'
---
