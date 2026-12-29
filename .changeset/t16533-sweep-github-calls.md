---
id: t16533-sweep-github-calls
tasks: [T16533, T16543]
kind: fix
summary: 'The merge sweep closes the tasks of a new merge first and uses far fewer GitHub requests. All tasks of a pull request share an answer from GitHub for at most two minutes, also the answer that the CI run is not finished. It reads the status of all open pull requests in one request, and a waiting pull request only when it has time to judge it. A pull request with many tasks goes on where the last sweep stopped, with any line added since, and a sweep that is stopped leaves its pull requests due for the next one.'
---
