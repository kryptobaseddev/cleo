---
id: review-verdict-idempotent
tasks: [T14865]
kind: fix
summary: Recording the same review verdict twice returns the first verdict and adds no row
---

A retried `cleo review verdict` used to append a second identical verdict row. When the reviewer's latest verdict on the same criterion and head already has the same outcome, packet, criterion text, --answers and kind, that verdict is now returned and nothing is written. A different outcome or head still records a new verdict that supersedes as before.
