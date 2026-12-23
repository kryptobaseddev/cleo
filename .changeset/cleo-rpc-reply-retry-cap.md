---
id: cleo-rpc-reply-retry-cap
tasks: [T14899]
kind: fix
summary: "cleo-rpc listener: a reply that keeps failing is dropped after 5 attempts, and permanent reply errors are classified by error code"
---

A reply that failed transiently left its request unacked and was retried on
every poll with no limit. The host listener now counts failed reply attempts
per request; after `CLEO_RPC_LISTENER_MAX_REPLY_ATTEMPTS` (5) it logs
`rpc.reply-dropped` with reason `retry-cap` and acks the request, so the
inbox cannot stall. The count is in memory and starts over after a restart.

`isNonRetryableReplyError` now decides on the error's `code`
(`CLEO_RPC_NON_RETRYABLE_REPLY_CODES`); any other code is transient whatever
its message says. The message-text match remains only for errors with no code,
because agentmbx core refuses an oversized body with a plain `Error`.
