---
id: docs-page-viewer
tasks: [T15962]
kind: fix
summary: "Open agent HTML Pages in the local Docs viewer and export a sandboxed offline copy"
---

Open a stored HTML document to see its presentation. Scripts stay off until you choose Run page. Stop scripts recreates a passive preview. Save offline includes the Page's declared asset data. Markdown stays in the document reader. Studio and the local viewer render HTML with the same restrictions.

For an agent-authored bundle, prefix the HTML with `<!--cleo-assets-v1 {"data/rows.json":"data:application/json;base64,WzEyXQ=="}-->`. The map contains up to 1,024 relative file names and base64 data URLs in a 16 MiB header. Quoted src, href and poster references expand up to 32 MiB. An opted-in script may call `fetch('./data/rows.json')`. The bundle never reads neighboring files or follows a network fallback.
