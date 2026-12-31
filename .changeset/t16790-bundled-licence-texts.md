---
id: t16790-bundled-licence-texts
tasks: [T16790]
kind: fix
summary: the CLI, Studio and adapters packages carry the licence texts of the third-party code they bundle
---

The bundles in `@cleocode/cleo` and `@cleocode/adapters` held code from other packages without its licence texts. Each build now writes `THIRD-PARTY-LICENSES.txt` beside its bundle: `dist/` and `studio-dist/` in `@cleocode/cleo`, `dist/` in `@cleocode/adapters`.

- The list comes from the bundler's module graph. It also covers fonts, packages named by the source map of a prebuilt file, and copyright comments inside one.
- The build fails when a bundled package has no licence text.
- The packed install smoke compares the texts with the package names and fonts in each packed tarball.

The native binaries in `@cleocode/cant`, `@cleocode/worktree` and `@cleocode/cleo` (`bin/cleo-warm`) are not covered.
