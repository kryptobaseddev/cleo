---
id: t16713-kept-backups
tasks: [T16713]
kind: feat
summary: "A backup you ask CLEO to keep survives every rotation until you release it"
---

`cleo backup add --keep "<why>"` and `cleo backup keep <id> --reason "<why>"` hold a backup back
from the count limit, the size limit and the cleanup commands. `cleo backup release <id> --reason
"<why>"` gives it back. `cleo backup list` shows the reason.

While a project has open sync conflicts, CLEO also keeps the newest readable copy from before the
first of them.

Kept backups take no room of the normal history. `cleo doctor` shows their number, size and oldest
date, and warns when they hold more than the limit of the normal history. Global copies can be kept
as well, with `--scope global`.
