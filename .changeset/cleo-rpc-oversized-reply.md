---
id: cleo-rpc-oversized-reply
tasks: [T14886]
kind: fix
summary: "cleo-rpc listener: an oversized reply no longer stalls the inbox; it is replaced by a response-too-large error"
---

A cleo-rpc response larger than the 256 KiB relay body cap (for example a big
`cleo_tasks_saga_list`) made every reply attempt fail with "body must be a
string of at most 262144 bytes". The request stayed unacked and was retried
every minute, so every later RPC behind it timed out.

The host listener now replaces such a response with a small `status: error`,
`reason: response-too-large` reply carrying the rpc id, tool, byte size, cap
and a hint to narrow the query, then acks the request. A reply the transport
refuses for good (body validation) is logged `rpc.reply-dropped` and acked;
transient reply failures are still retried.
