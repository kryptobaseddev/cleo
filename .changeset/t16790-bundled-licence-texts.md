---
id: t16790-bundled-licence-texts
tasks: [T16790]
kind: fix
summary: the CLI, Studio and adapters packages carry the licence texts of the third-party code they bundle
---

The bundles in `@cleocode/cleo` and `@cleocode/adapters` held code from other packages without its licence texts. Each build now writes `THIRD-PARTY-LICENSES.txt` beside its bundle: `dist/` and `studio-dist/` in `@cleocode/cleo`, `dist/` in `@cleocode/adapters`.

- The list comes from the bundler's module graph. It also covers fonts, packages named by the source map of a prebuilt file, and copyright comments inside one.
- A package that ships no licence text gets the one recorded for its version in `scripts/lib/bundled-license-texts`. The build fails when there is neither.
- The packed install smoke compares the texts with the package names and fonts in each packed tarball.

Libraries compiled into native code are not covered, and the notices say so (T16813).
