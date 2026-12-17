---
id: default-envelope-byte-cap
tasks: [T15046]
kind: fix
summary: "cleo session start, cleo briefing and cleo memory find cap their default envelope at 8 KB, marking any cut and naming the full view; session start returns the session record unless --briefing; memory find gains --compact"
---

One default call could fill an agent's context: `cleo session start` embedded a briefing of over a million characters, `cleo briefing` reached 1.59 MB and `cleo memory find` 97 KB. The default `data` payload of these commands is now capped at 8192 UTF-8 bytes (`ENVELOPE_DATA_BYTE_CAP`). A cut payload carries `_truncated: true` and `_capped` with the cap, the original size, the trimmed paths and the command that prints the full view; `--full` or `--field` skips the cap, and `--full` skips the briefing token budget too, so the named full view returns the whole payload; `cleo memory stats` names `cleo memory stats --full` as its own full view, and the marker's `trimmedCount` counts every trimmed path when the list stops at 20. Where the token budget could not fit a briefing because the oversized value sat in a field it must keep, the cap now cuts inside that field instead of failing the call. `cleo session start` returns the session record only (with `_next.briefing`); `--briefing` embeds the briefing and the previous session's debrief or handoff. `cleo memory find --compact` returns each hit as id, type, title, date and its fetch command; the default stays 10 hits.
