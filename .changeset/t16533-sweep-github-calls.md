---
id: t16533-sweep-github-calls
tasks: [T16533, T16543]
kind: fix
summary: 'The merge sweep closes the tasks of a new merge first and uses far fewer GitHub requests. When the CI run of the merge commit is not finished, it finds that out for the first task and lets the other tasks with the same open gates wait without asking again. It shares an answer for at most two minutes, and never one about a run still going. It reads the status of all open pull requests in one request, and a waiting pull request only when it has time to judge it. A pull request with many tasks goes on where the last sweep stopped, with any line added since, and a sweep that is stopped leaves its pull requests due for the next one.'
---
