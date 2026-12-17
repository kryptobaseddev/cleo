---
id: core-no-js-source-maps
tasks: [T15004]
kind: perf
summary: "@cleocode/core no longer ships .js.map source maps (about 14 MB of dist); the dist budget drops from 47 MB to 41 MB"
---

Core's `.js.map` files pointed at `../src/*.ts`, which the published package
does not include, so they resolved nothing for an npm consumer, and nothing in
the monorepo runs core with `--enable-source-maps` (tests run from source
through vitest). The core esbuild passes now set `sourcemap: false` and
`packages/core/tsconfig.json` sets `sourceMap: false`, the same reasoning
that dropped the declaration maps in T14339. The dist-tree budget in
`check-core-bundle-budget.mjs` is lowered to match (owner decision D11269).
