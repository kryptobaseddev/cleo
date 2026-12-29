---
id: t16481-doctor-exit
tasks: [T16481]
kind: fix
summary: 'cleo doctor now exits 2 when its overall result is error; it used to exit 0. Scripts that stop on a non-zero exit will notice. Warnings still exit 0.'
---

The same holds for `cleo admin health`. The report itself is unchanged, and Studio's Project Doctor still shows it on exit 2.
