---
id: t16481-exit-codes-and-packaged-catalog
tasks: [T16481]
kind: fix
summary: Commands exit with the code they report, the package carries the model tables init reads, and brain.backend takes only sqlite or akb
---

- `cleo memory find` on a damaged store exits 3, the code in its error, instead of 1. The same holds for every command that reports a damaged store through the shared dispatch path.
- `cleo doctor` and `cleo admin health` exit 2 when the overall result is `error`; they exited 0. A script that ran them and ignored the report now sees the failure.
- The package carries `curated-catalog.json` and `curated-models.json`. `cleo init` seeds the models catalog instead of warning that the file is missing, and the packed install smoke test runs `cleo init` to check it.
- `cleo config set brain.backend` refuses any value but `sqlite` and `akb`, and `cleo config get brain.backend` shows `sqlite` while no config file sets it.
