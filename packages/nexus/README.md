# @cleocode/nexus

> Part of [CLEO](https://github.com/kryptobaseddev/cleo#readme). Start with the root README; run `cleo <command> --help` for any command.

CLEO's local **Code Graph**: project registry and code intelligence — the unified code-intelligence package.

> **Naming: Code Graph vs CLEO Nexus.** This package (`@cleocode/nexus`, `packages/nexus`) is the **Code Graph**: a local, on-disk code-intelligence index (tree-sitter symbols, outlines, search) plus the project registry. It is **not** the cloud. **CLEO Nexus** is the cloud layer: the control plane at `api.cleocode.dev` (accounts, orgs, projects, devices, sync) and the AgentMBX relay data plane at `relay.cleocode.dev`. The npm package name and imports stay `@cleocode/nexus` for now, so nothing that depends on it changes; only the docs use the Code Graph name. See the cloud client under `packages/core/src/cloud/`.

## Overview

`@cleocode/nexus` provides tree-sitter powered code analysis and project registry services for the CLEO ecosystem. It enables symbol extraction, structural outlines, codebase search, and single-symbol unfold across multiple languages.

## Features

- **Code Analysis** — Tree-sitter powered AST analysis for symbol extraction and structural outlines
- **Multi-language Support** — JavaScript, TypeScript, Python, Go, Rust, Java, C, C++, Ruby
- **Smart Search** — Codebase search with relevance ranking
- **Schema** — Drizzle SQLite schema for the persistent code symbol index

## Installation

```bash
npm install @cleocode/nexus
```

```bash
pnpm add @cleocode/nexus
```

## Usage

```typescript
import { detectLanguage, parseFile, smartSearch } from '@cleocode/nexus';

// Detect language from file extension
const lang = detectLanguage('src/index.ts');

// Parse a file into an AST
const result = await parseFile('src/index.ts');

// Search the codebase
const matches = await smartSearch({ query: 'authentication', dir: './src' });
```

## License

MIT — see [LICENSE](./LICENSE)
