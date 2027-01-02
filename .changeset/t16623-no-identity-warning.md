---
id: t16623-no-identity-warning
tasks: [T16623]
kind: fix
summary: cleo init and cleo doctor no longer ask for an identity file that CLEO stopped shipping
---

- `CLEOOS-IDENTITY.md` left the package with the starter bundle, yet `cleo init` still warned that it was missing and `cleo doctor` reported a failure whose fix could not work. The warning, the check and the upgrade step are gone. A file you wrote yourself is still read.
