---
id: t16790-bundled-licence-texts
tasks: [T16790]
kind: fix
summary: the CLI, Studio and adapters packages carry the licence texts of the third-party code they bundle
---

The bundles in `@cleocode/cleo` and `@cleocode/adapters` held code from other packages without its licence texts. Each build now writes `THIRD-PARTY-LICENSES.txt` beside its bundle: `dist/` and `studio-dist/` in `@cleocode/cleo`, `dist/` in `@cleocode/adapters`.

- The list comes from the bundler's module graph. It also covers fonts, packages named by the source map of a prebuilt file, and copyright comments inside one.
- A package that ships no licence text gets the one recorded for its version in `scripts/lib/bundled-license-texts`. The build fails when there is neither.
- Beside it the build writes `THIRD-PARTY-PACKAGES.json` with the names, versions and a SHA-256 of each text. The packed install smoke compares the two in each tarball, and checks the texts, the package names a bundler marked and the fonts.

A prebuilt file with neither a source map nor a copyright comment can hide the packages in it; `@sveltejs/adapter-node` is the one listed by hand. Libraries compiled into native code are not covered, and the notices say so (T16813).
