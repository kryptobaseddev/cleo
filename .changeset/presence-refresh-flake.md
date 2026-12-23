---
id: presence-refresh-flake
tasks: [T15577]
kind: test
summary: "The presence refresh concurrency test waits for both requests to be open instead of a 30 ms overlap"
---

Each presence send probes git in child processes before its request, so on a
busy runner the two requests could start more than 30 ms apart. The first stub
request had then already finished, and the test counted one request in flight
instead of two (gh#3472).

The stub now holds every answer until both requests are open. Sends made one
after the other never get an answer, so the test still fails if the refresh
stops sending to every origin at once. No product code changed.
