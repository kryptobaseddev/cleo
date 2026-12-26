/**
 * Parse loop — Phase 3 of the code intelligence ingestion pipeline.
 *
 * Supports two execution paths:
 *
 * **Parallel path** (Wave H, T540): When files >= 15 OR total bytes >= 512 KB,
 * spawns a worker pool (`pipeline/workers/worker-pool.ts`) to parse files in
 * parallel across multiple CPU cores. The worker script reads file content
 * and returns structured results via IPC (structured clone).
 *
 * **Sequential path** (fallback): Used when the file count is small, the
 * worker script is not available (e.g. running from source), or worker
 * creation fails. Parses files one-at-a-time in the calling thread.
 *
 * Both paths produce the same {@link ParseLoopResult} so callers are
 * unaffected by which path is chosen.
 *
 * Ported and adapted from GitNexus `src/core/ingestion/pipeline.ts`
 * (the sequential fallback path in `runChunkedParseAndResolve`).
 *
 * Key differences from GitNexus:
 * - TypeScript/JavaScript only — other languages are Wave I
 * - Uses CLEO's existing tree-sitter parser singleton from `code/parser.ts`
 * - Byte-budget chunking follows GitNexus's 20MB-per-chunk convention but
 *   is applied only for progress reporting; memory is still sequential in
 *   the sequential path
 * - Heritage edges are accumulated and emitted after the full loop so the
 *   implementor map has complete coverage before any edge is written
 *
 * @task T534
 * @task T540
 * @module pipeline/parse-loop
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { basename, extname } from 'node:path';
import { PerformanceObserver, constants as perfConstants } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { getHeapStatistics, type HeapInfo } from 'node:v8';
import type {
  GraphIndexFileReport,
  GraphNode,
  GraphNodeKind,
  GraphParseCacheEntry,
  GraphRelation,
  ParserExecutionLimits,
  ParserExecutionPort,
} from '@cleocode/contracts';
import type {
  GraphAnalysisCapability,
  GraphFileCapabilityCoverage,
  GraphFileClassification,
  GraphFileRole,
} from '@cleocode/contracts/graph';
import { confidenceLabelFromNumeric } from '@cleocode/contracts/graph.js';
import { type ParseError, parseTree, printParseErrorCode } from 'jsonc-parser';
import type Parser from 'tree-sitter';
import {
  type MissingGrammarReport,
  missingGrammarMessage,
  parseOriginalSourceWithRecovery,
  reportMissingGrammars,
} from '../code/parser.js';
import type { TreeSitterLanguage } from '../code/tree-sitter-languages.js';
import { extractGo } from './extractors/go-extractor.js';
import { extractPython } from './extractors/python-extractor.js';
import { extractRust } from './extractors/rust-extractor.js';
import { extractSql, linkSqlReferences, type SqlExtraction } from './extractors/sql-extractor.js';
import {
  type ExtractedCall,
  type ExtractedHeritage,
  type ExtractedReExport,
  extractTypeScript,
} from './extractors/typescript-extractor.js';
import type { ScannedFile } from './filesystem-walker.js';
import type {
  BarrelExportMap,
  ExtractedImport,
  ExtractedReExportRecord,
  ImportResolutionContext,
  NamedImportMap,
  TsconfigPaths,
} from './import-processor.js';
import { buildBarrelExportMap, processExtractedImports } from './import-processor.js';
import type { KnowledgeGraph } from './knowledge-graph.js';
import { detectLanguageFromPath } from './language-detection.js';
import { buildLexicalScopeModel } from './lexical-scope.js';
import {
  decodeExtraction,
  decodeExtractionHead,
  decodeExtractionSites,
  decodeParseFailure,
  type ExtractionHead,
  type ExtractionSites,
  encodeExtraction,
  encodeParseFailure,
  isCacheableParseFailure,
} from './parse-cache.js';
import { type ExtractedAccess, extractAccesses } from './processors/access-processor.js';
import type { SymbolTable } from './symbol-table.js';
import type { ParseWorkerInput, ParseWorkerResult } from './workers/parse-worker.js';
import { createWorkerPool } from './workers/worker-pool.js';

// ---------------------------------------------------------------------------
// Worker pool thresholds (Wave H — T540)
// ---------------------------------------------------------------------------

/**
 * Minimum file count to trigger parallel worker pool parsing.
 * Below this threshold the overhead of spawning workers exceeds the benefit.
 */
const WORKER_FILE_THRESHOLD = 15;

/**
 * Minimum total byte count to trigger parallel worker pool parsing.
 * 512 KB — matches GitNexus and the filesystem walker's single-file cap.
 */
const WORKER_BYTE_THRESHOLD = 512 * 1024;

// ---------------------------------------------------------------------------
// Tree-sitter native module loading (mirrors code/parser.ts pattern)
// ---------------------------------------------------------------------------

import { createRequire } from 'node:module';

const _require = createRequire(import.meta.url);

/** Minimal NativeParser shape — mirrors code/parser.ts internals. */
interface NativeParser extends Pick<Parser, 'parse' | 'reset' | 'setTimeoutMicros'> {
  setLanguage(lang: unknown): void;
}

type ParserConstructor = new () => NativeParser;

let _ParserClass: ParserConstructor | null = null;
let _parserInstance: NativeParser | null = null;
let _available: boolean | null = null;

/** Grammar object cache keyed by language key. */
const _grammarCache = new Map<string, unknown>();

interface GrammarSpec {
  pkg: string;
  prop?: string;
}

const GRAMMAR_SPECS: Record<string, GrammarSpec> = {
  typescript: { pkg: 'tree-sitter-typescript', prop: 'typescript' },
  tsx: { pkg: 'tree-sitter-typescript', prop: 'tsx' },
  javascript: { pkg: 'tree-sitter-javascript' },
  python: { pkg: 'tree-sitter-python' },
  go: { pkg: 'tree-sitter-go' },
  rust: { pkg: 'tree-sitter-rust' },
};

/**
 * Load the tree-sitter Parser constructor.
 * Returns null if the native module is unavailable.
 */
function getParserClass(): ParserConstructor | null {
  if (_available !== null) return _ParserClass;

  try {
    const mod = _require('tree-sitter') as ParserConstructor;
    _ParserClass = mod;
    _available = true;
  } catch {
    _available = false;
  }

  return _ParserClass;
}

/**
 * Get (or lazily create) the shared parser singleton.
 * Returns null if tree-sitter is unavailable.
 */
function getParser(): NativeParser | null {
  if (_parserInstance) return _parserInstance;
  const ParserClass = getParserClass();
  if (!ParserClass) return null;
  _parserInstance = new ParserClass();
  return _parserInstance;
}

/** Load and cache a tree-sitter grammar for the given language key. */
function loadGrammar(langKey: string): unknown | null {
  if (_grammarCache.has(langKey)) return _grammarCache.get(langKey) ?? null;

  const spec = GRAMMAR_SPECS[langKey];
  if (!spec) {
    _grammarCache.set(langKey, null);
    return null;
  }

  try {
    const mod = _require(spec.pkg) as Record<string, unknown>;
    const grammar = spec.prop ? mod[spec.prop] : mod;
    _grammarCache.set(langKey, grammar ?? null);
    return grammar ?? null;
  } catch {
    _grammarCache.set(langKey, null);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Language key mapping
// ---------------------------------------------------------------------------

/**
 * Map a canonical language name to the grammar key used in GRAMMAR_SPECS.
 * Returns null for unsupported languages.
 */
function grammarKeyForLanguage(language: string): TreeSitterLanguage | null {
  const SUPPORTED: Record<string, TreeSitterLanguage> = {
    typescript: 'typescript',
    javascript: 'javascript',
    python: 'python',
    go: 'go',
    rust: 'rust',
  };
  return SUPPORTED[language] ?? null;
}

// ---------------------------------------------------------------------------
// Language extractor dispatch
// ---------------------------------------------------------------------------

/**
 * Common extraction result shape shared across all language extractors.
 * Each extractor returns this interface so the parse loop can handle them uniformly.
 *
 * `reExports` is optional: only TypeScript/JavaScript extractors produce re-export
 * records. Python, Go, and Rust extractors omit this field.
 *
 * `accesses` is populated by the access-processor after the language extractor
 * runs. It is optional here so existing extractors need not be modified.
 */
export interface CommonExtractionResult {
  /** Original declarations and qualified graph identities. */
  definitions: GraphNode[];
  /** Imported bindings and source paths. */
  imports: ExtractedImport[];
  /** Type inheritance evidence. */
  heritage: ExtractedHeritage[];
  /** Static call evidence with unresolved references retained. */
  calls: ExtractedCall[];
  /** Optional barrel re-export bindings. */
  reExports?: ExtractedReExport[];
  /** Optional property access evidence. */
  accesses?: ExtractedAccess[];
  /**
   * Limitations of how the file was parsed, recorded on its report — for
   * example a `typeof import("…")` query masked around a grammar defect (T13379).
   */
  parseLimitations?: string[];
}

/**
 * Dispatch extraction to the correct language extractor based on the detected language.
 *
 * Falls back to TypeScript extractor for `typescript` and `javascript`.
 * Python, Go, and Rust use their dedicated extractors (Wave I — T541).
 *
 * @param language - Canonical language name from `detectLanguageFromPath`
 * @param rootNode - Parsed tree-sitter AST root node
 * @param filePath - File path relative to repo root
 * @param sourceGeneration - SHA-256 of original source bytes, distinct from publication identity.
 * @param publicationGeneration - Preallocated graph publication identity, when publishing.
 * @returns Uniform extraction result
 */
function runExtractor(
  language: string,
  rootNode: Parser.SyntaxNode,
  filePath: string,
  sourceGeneration: string,
  publicationGeneration?: string,
): CommonExtractionResult {
  const node = rootNode;
  const model =
    language === 'typescript' || language === 'javascript'
      ? buildLexicalScopeModel(
          rootNode,
          filePath,
          sourceGeneration,
          language,
          publicationGeneration,
        )
      : undefined;

  let result: CommonExtractionResult;

  switch (language) {
    case 'typescript':
    case 'javascript':
      result = extractTypeScript(node, filePath, language, model);
      break;
    case 'python':
      result = extractPython(node, filePath);
      break;
    case 'go':
      result = extractGo(node, filePath);
      break;
    case 'rust':
      result = extractRust(node, filePath);
      break;
    default:
      return { definitions: [], imports: [], heritage: [], calls: [], reExports: [], accesses: [] };
  }

  // Run access extraction on the parsed AST (Phase 3f — T1837).
  // Supports all languages with member_expression / attribute / field_expression /
  // selector_expression AST node types (TS, JS, Python, Go, Rust).
  result.accesses = extractAccesses(node, filePath, model);

  return result;
}

/**
 * Extract a file through the same native parser and language capabilities in either realm.
 * @param source - Original Unicode source text.
 * @param filePath - Repository-relative source path used for symbol identities.
 * @param limits - Native source-byte and synchronous parsing deadline limits.
 * @param publicationGeneration - Optional immutable publication identity passed by the pipeline.
 * @returns Declarations, references, imports, heritage and access evidence.
 * @remarks Static extraction does not establish complete runtime-call discovery.
 * @example
 * ```ts
 * const extracted = extractOriginalSource('export const 文 = 1;', 'source.ts');
 * ```
 */
export function extractOriginalSource(
  source: string,
  filePath: string,
  limits?: ParserExecutionLimits,
  publicationGeneration?: string,
): CommonExtractionResult {
  const language = detectLanguageFromPath(filePath);
  const grammarKey = pipelineGrammarFor(filePath);
  const parser = getParser();
  const grammar = grammarKey ? loadGrammar(grammarKey) : null;
  if (!language || !grammarKey) throw new Error('Unsupported source language');
  if (!parser) throw new Error('tree-sitter native module unavailable');
  if (!grammar) throw new Error(missingGrammarMessage(grammarKey));
  parser.setLanguage(grammar);
  const { tree, limitations } = parseOriginalSourceWithRecovery(parser, source, limits);
  return {
    ...runExtractor(
      language,
      tree.rootNode,
      filePath,
      createHash('sha256').update(source).digest('hex'),
      publicationGeneration,
    ),
    parseLimitations: limitations,
  };
}

// ---------------------------------------------------------------------------
// SymbolTable registration helpers
// ---------------------------------------------------------------------------

/**
 * Register extracted GraphNodes in the SymbolTable.
 *
 * Maps GraphNodeKind values to the SymbolTable `kind` parameter.
 * Only kinds that have SymbolTable equivalents are registered.
 */
function registerInSymbolTable(nodes: GraphNode[], symbolTable: SymbolTable): void {
  for (const node of nodes) {
    if (!node.name || !node.filePath) continue;

    symbolTable.add(node.filePath, node.name, node.id, node.kind, {
      parameterCount: node.parameters?.length,
      returnType: node.returnType,
      ownerId: node.parent,
    });
  }
}

// ---------------------------------------------------------------------------
// Defines edge emission helpers (T1836)
// ---------------------------------------------------------------------------

/**
 * Symbol kinds that qualify for a `defines` edge from their containing file.
 *
 * Mirrors the set emitted by GitNexus: every named, top-level or class-member
 * symbol that is directly declared in the source file. Structural containers
 * (file, folder, module, namespace) and synthetic graph nodes (community,
 * process, route, tool, section) are excluded.
 */
const DEFINES_SYMBOL_KINDS: ReadonlySet<GraphNodeKind> = new Set<GraphNodeKind>([
  'function',
  'method',
  'constructor',
  'class',
  'interface',
  'struct',
  'trait',
  'impl',
  'type_alias',
  'enum',
  'property',
  'constant',
  'variable',
  'static',
  'record',
  'delegate',
  'macro',
  'union',
  'typedef',
  'annotation',
  'template',
  'type', // legacy kind kept for T506 compatibility
]);

/**
 * Emit `defines` edges from the file node to every symbol node it declares.
 *
 * For each symbol whose kind is in {@link DEFINES_SYMBOL_KINDS} and whose
 * `filePath` matches `fileNodeId`, a directed edge of type `'defines'` is
 * added to the knowledge graph with confidence 1.0.
 *
 * This is the CLEO equivalent of the 223,627 DEFINES edges emitted by
 * GitNexus during `npx gitnexus analyze`. Closing the gap was tracked as
 * T1836 (T1042 audit gap T1844-1).
 *
 * @param fileNodeId - The file node ID (equals the relative file path)
 * @param symbols - Symbol nodes extracted from the file
 * @param graph - KnowledgeGraph to receive the new edges
 */
function emitDefinesEdges(
  fileNodeId: string,
  symbols: GraphNode[],
  graph: { addRelation(rel: GraphRelation): void },
): void {
  for (const sym of symbols) {
    if (!DEFINES_SYMBOL_KINDS.has(sym.kind)) continue;
    const confidence = 1.0;
    graph.addRelation({
      source: fileNodeId,
      target: sym.id,
      type: 'defines',
      confidence,
      confidenceLabel: confidenceLabelFromNumeric(confidence),
      reason: 'file declares symbol',
    });
  }
}

// ---------------------------------------------------------------------------
// Parse loop options
// ---------------------------------------------------------------------------

/** Options for the sequential parse loop. */
export interface ParseLoopOptions {
  /** Immutable graph publication identity shared by direct and worker extraction. */
  publicationGeneration?: string;
  /** Per-file native source/deadline limits and caller cancellation. */
  parserLimits?: ParserExecutionLimits;
  /** Existing runtime process containment; Nexus never imports core. */
  parserExecution?: ParserExecutionPort;
  /** Report extraction availability and failures for trustworthy graph publication. */
  onFileReport?: (report: GraphIndexFileReport) => void;

  /** Optional tsconfig path aliases for import resolution. */
  tsconfigPaths?: TsconfigPaths | null;
  /** Named import map to populate (for Tier 2a resolution in later waves). */
  namedImportMap?: NamedImportMap;
  /**
   * Progress callback: invoked after each file is parsed.
   * @param current - Files processed so far (1-based)
   * @param total - Total parseable files
   * @param filePath - Current file path being processed
   */
  onProgress?: (current: number, total: number, filePath: string) => void;
  /**
   * Parse-cache entries whose bytes and extractor build match, keyed by path
   * (T12315). A parseable file with an entry here is not re-parsed; its
   * extraction is decoded where re-parsing it would have been merged, so
   * resolution sees the same input. An undecodable entry is re-parsed.
   */
  reusedEntries?: ReadonlyMap<string, GraphParseCacheEntry>;
  /**
   * Called once per freshly parsed file with its parse-cache payload: the
   * compressed extraction ({@link encodeExtraction}), or for a file failing
   * with `E_PARSE_SYNTAX` the recorded failure ({@link encodeParseFailure}),
   * so the next run reports it again without re-parsing it (T12350).
   */
  onFileExtracted?: (path: string, payload: Uint8Array) => void;
  /**
   * Called as each file's extraction arrives from the parser, during the parse
   * pass rather than after it (T14009), so the caller can persist progress that
   * survives an aborted or killed run.
   */
  onFileParsed?: (path: string, payload: Uint8Array) => void;
}

/**
 * Result returned by the parse loop.
 *
 * Callers that perform Phase 3c (heritage), Phase 3e (call resolution),
 * and Phase 3f (access resolution) can consume the accumulated records
 * directly without re-reading the graph.
 */
export interface ParseLoopResult {
  /** All heritage records accumulated during the parse loop (for Phase 3c). */
  allHeritage: ExtractedHeritage[];
  /**
   * Every call expression record, in scan order (for Phase 3e). Re-iterable;
   * each iteration decodes one file at a time, so the records of the whole
   * repository are never held at once (T13656).
   */
  allCalls: Iterable<ExtractedCall>;
  /** All member-access records accumulated during the parse loop (for Phase 3f). */
  allAccesses: Iterable<ExtractedAccess>;
  /**
   * Barrel export map built from re-export statements (T617).
   * Used by the call resolution phase to trace imports through barrel index files.
   */
  barrelMap: BarrelExportMap;
  /** Parseable files handed to the parser this run. */
  parsedFileCount: number;
  /**
   * Parseable files served from {@link ParseLoopOptions.reusedEntries}: a cached
   * extraction, or a cached syntax failure reported again unparsed (T12350).
   */
  reusedFileCount: number;
  /** Paths of those files. */
  reusedPaths: Set<string>;
  /**
   * Grammars that did not load, each once with the files it kept out of the
   * index (T14665). Those files are reported failed and never handed to a parser.
   */
  missingGrammars: MissingGrammarGap[];
  /**
   * Milliseconds spent decoding reused extractions (T14014), so a cost
   * estimate's per-file parse rate counts parsing only.
   */
  reuseDecodeMs: number;
}

/** A grammar that did not load and the files that needed it (T14665). */
export interface MissingGrammarGap extends MissingGrammarReport {
  /** Repository-relative paths of the files that needed the grammar. */
  paths: string[];
}

/** Grammar the pipeline parses a file with, or null when it parses none. */
function pipelineGrammarFor(path: string): TreeSitterLanguage | null {
  const language = detectLanguageFromPath(path);
  if (!language) return null;
  return path.endsWith('.tsx') ? 'tsx' : grammarKeyForLanguage(language);
}

/**
 * Split off the files whose grammar does not load, so a missing grammar is
 * reported once with its package and fix instead of failing every file (T14665).
 *
 * @param files - Files about to be parsed
 * @returns Files to parse and one gap per missing grammar
 */
function withoutMissingGrammars(files: ScannedFile[]): {
  runnable: ScannedFile[];
  gaps: MissingGrammarGap[];
} {
  // Without tree-sitter itself every file fails one way; extraction reports that.
  if (files.length === 0 || !getParser()) return { runnable: files, gaps: [] };
  const needed = new Set<TreeSitterLanguage>();
  for (const file of files) {
    const grammar = pipelineGrammarFor(file.path);
    if (grammar) needed.add(grammar);
  }
  const gaps = new Map<TreeSitterLanguage, MissingGrammarGap>(
    reportMissingGrammars(needed).map((report) => [report.language, { ...report, paths: [] }]),
  );
  if (gaps.size === 0) return { runnable: files, gaps: [] };
  const runnable: ScannedFile[] = [];
  for (const file of files) {
    const grammar = pipelineGrammarFor(file.path);
    const gap = grammar ? gaps.get(grammar) : undefined;
    if (gap) gap.paths.push(file.path);
    else runnable.push(file);
  }
  return { runnable, gaps: [...gaps.values()] };
}

const EXECUTABLE_CAPABILITIES: GraphAnalysisCapability[] = [
  'file-evidence',
  'declarations',
  'imports',
  'call-references',
  'access-references',
  'type-heritage',
];
/** SQL capabilities the SQL extractor completes (T14383); literal and dynamic references stay limitations. */
const SQL_CAPABILITIES: GraphAnalysisCapability[] = [
  'file-evidence',
  'sql-schema-objects',
  'sql-migrations',
  'sql-triggers',
  'sql-constraints',
];
/** Limitations every SQL file carries: what the bounded SQL extractor does not assess. */
const SQL_LIMITATIONS = [
  'Literal SQL table references inside executable sources are not linked to SQL schema objects.',
  'Dynamic SQL references remain unresolved.',
  'DML statements, column types and SQL routines are not extracted; references to tables no indexed SQL file creates stay unlinked.',
];
const PARSEABLE_LANGUAGES = new Set(['typescript', 'javascript', 'python', 'go', 'rust']);

/**
 * Whether the parse loop extracts symbols from this path (its language has an
 * extractor), so a refresh estimate counts only files a run would parse
 * (T14014). Capability classification can still skip a file at run time.
 *
 * @param path - Repository-relative path.
 * @returns True for a parseable language.
 */
export function isParseablePath(path: string): boolean {
  return PARSEABLE_LANGUAGES.has(detectLanguageFromPath(path) ?? '');
}
const EXECUTABLE_LANGUAGES = new Set([
  ...PARSEABLE_LANGUAGES,
  'java',
  'kotlin',
  'c',
  'cpp',
  'csharp',
  'php',
  'ruby',
  'swift',
  'dart',
  'vue',
  'shell',
  'cobol',
]);
/** Executable source extensions without a language detector entry. */
const EXECUTABLE_EXTENSIONS = new Set([
  '.svelte',
  '.mdx',
  '.lua',
  '.pl',
  '.r',
  '.ps1',
  '.bat',
  '.cmd',
]);

/** Whether a path names executable source by its language, extension or filename. */
function isExecutablePath(path: string): boolean {
  return (
    EXECUTABLE_LANGUAGES.has(detectLanguageFromPath(path) ?? '') ||
    EXECUTABLE_EXTENSIONS.has(extname(path).toLowerCase()) ||
    /^(?:Makefile|Dockerfile)$/.test(basename(path))
  );
}

/** Build a role observation from independently stated requested capabilities. */
function roleCoverage(
  role: GraphFileRole,
  classification: GraphFileClassification,
  evidence?: GraphAnalysisCapability,
): GraphFileCapabilityCoverage {
  return {
    role,
    classification,
    // T14383: a SQL file requests exactly the capabilities the SQL extractor completes.
    requested:
      role === 'sql'
        ? [...SQL_CAPABILITIES]
        : role === 'executable' || role === 'unknown'
          ? [...EXECUTABLE_CAPABILITIES]
          : ['file-evidence', ...(evidence ? [evidence] : [])],
    completed: ['file-evidence', ...(evidence ? [evidence] : [])],
    limitations:
      role === 'sql'
        ? [...SQL_LIMITATIONS]
        : role === 'executable' || role === 'unknown'
          ? ['Static extraction cannot establish complete runtime-call discovery.']
          : [],
  };
}

/** Limitation recorded on a file too large to read (T13380). */
export const OVERSIZED_FILE_LIMITATION =
  'Exceeds the 512 KB scan limit and was not read; none of its capabilities were assessed.';

/**
 * Capability provenance for a file the walker refused to read as oversized (T13380).
 *
 * Without it the report carried no `capabilities`, and knowledge coverage
 * counted every such file of a fresh index as a "legacy report lacking role
 * and capability provenance" — 189 on a 5 357-file repository. The role comes
 * from the path alone, because the bytes were never read; nothing is completed.
 *
 * @param path - Repository-relative path of the oversized file.
 * @returns Path-based role, the capabilities that role requests, none completed.
 * @example
 * ```ts
 * const coverage = oversizedFileCoverage('src/generated/schema.ts');
 * ```
 */
export function oversizedFileCoverage(path: string): GraphFileCapabilityCoverage {
  const extension = extname(path).toLowerCase();
  const coverage = isExecutablePath(path)
    ? roleCoverage('executable', {
        basis: 'path',
        reason: `Recognized executable language or filename: ${path}; content not read`,
      })
    : extension === '.sql'
      ? roleCoverage('sql', { basis: 'path', reason: 'SQL source extension; content not read' })
      : roleCoverage('unknown', {
          basis: 'unknown',
          reason: 'Oversized file was not read, so its role is unobserved',
        });
  return {
    ...coverage,
    completed: [],
    limitations: [OVERSIZED_FILE_LIMITATION, ...coverage.limitations],
  };
}

/** Identify known binary resources from both their extension and observed bytes. */
function hasResourceSignature(extension: string, bytes: Buffer): boolean {
  if (extension === '.ico') return hasIconDirectory(bytes);
  const prefix = bytes.subarray(0, 12);
  if (extension === '.png')
    return prefix.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  if (extension === '.jpg' || extension === '.jpeg')
    return prefix.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  if (extension === '.gif') return /^GIF8[79]a/.test(prefix.toString('ascii'));
  if (extension === '.webp')
    return (
      prefix.subarray(0, 4).toString('ascii') === 'RIFF' &&
      prefix.subarray(8).toString('ascii') === 'WEBP'
    );
  if (extension === '.woff') return prefix.subarray(0, 4).toString('ascii') === 'wOFF';
  if (extension === '.woff2') return prefix.subarray(0, 4).toString('ascii') === 'wOF2';
  return false;
}

/** Verify an ICO directory and bounded, recognizable image payloads (T13103). */
function hasIconDirectory(bytes: Buffer): boolean {
  if (bytes.length < 6 || bytes.readUInt16LE(0) !== 0 || bytes.readUInt16LE(2) !== 1) return false;
  const count = bytes.readUInt16LE(4);
  const directoryEnd = 6 + count * 16;
  if (count === 0 || directoryEnd > bytes.length) return false;
  for (let index = 0; index < count; index++) {
    const entry = 6 + index * 16;
    const width = bytes[entry] || 256;
    const height = bytes[entry + 1] || 256;
    const size = bytes.readUInt32LE(entry + 8);
    const offset = bytes.readUInt32LE(entry + 12);
    if (
      bytes[entry + 3] !== 0 ||
      size < 40 ||
      offset < directoryEnd ||
      offset + size > bytes.length
    )
      return false;
    const image = bytes.subarray(offset, offset + size);
    if (hasResourceSignature('.png', image)) {
      if (
        size < 45 ||
        image.readUInt32BE(8) !== 13 ||
        image.toString('ascii', 12, 16) !== 'IHDR' ||
        image.readUInt32BE(16) !== width ||
        image.readUInt32BE(20) !== height ||
        image.readUInt32BE(size - 12) !== 0 ||
        image.toString('ascii', size - 8, size - 4) !== 'IEND' ||
        !hasBoundedIconPngChunks(image)
      )
        return false;
      continue;
    }
    const headerSize = image.readUInt32LE(0);
    const bits = image.readUInt16LE(14);
    if (
      bytes.readUInt16LE(entry + 4) !== 1 ||
      bytes.readUInt16LE(entry + 6) !== bits ||
      ![40, 108, 124].includes(headerSize) ||
      headerSize > size ||
      image.readInt32LE(4) !== width ||
      image.readInt32LE(8) !== height * 2 ||
      image.readUInt16LE(12) !== 1 ||
      ![1, 4, 8, 16, 24, 32].includes(bits) ||
      image.readUInt32LE(16) !== 0
    )
      return false;
    const colors = image.readUInt32LE(32) || (bits <= 8 ? 2 ** bits : 0);
    const pixelBytes = Math.ceil((width * bits) / 32) * 4 * height;
    const maskBytes = Math.ceil(width / 32) * 4 * height;
    if (headerSize + colors * 4 + pixelBytes + maskBytes > size) return false;
  }
  return true;
}

/** Require bounded PNG chunks and image data; this does not decode pixels or verify CRCs. */
function hasBoundedIconPngChunks(image: Buffer): boolean {
  let offset = 33; // Signature and the already checked 13-byte IHDR chunk.
  let dataBytes = 0;
  while (offset + 12 <= image.length) {
    const size = image.readUInt32BE(offset);
    const end = offset + 12 + size;
    if (end > image.length) return false;
    const type = image.toString('ascii', offset + 4, offset + 8);
    if (type === 'IHDR') return false;
    if (type === 'IDAT') dataBytes += size;
    if (type === 'IEND') return size === 0 && end === image.length && dataBytes > 0;
    offset = end;
  }
  return false;
}

/** Configuration paths whose documented syntax permits JSON comments and trailing commas. */
function isJsoncConfigurationPath(path: string): boolean {
  return (
    /^(?:tsconfig|jsconfig)(?:\.[\w-]+)*\.jsonc?$/.test(basename(path)) ||
    /(?:^|\/)\.vscode\/(?:settings|extensions|launch|tasks)\.jsonc?$/.test(path)
  );
}

/**
 * Classify only observed role evidence; unsupported or ambiguous code remains a gap.
 * A SQL file is extracted from the bytes read here and handed to `onSql` (T14383).
 */
async function classifyFileCapabilities(
  file: ScannedFile,
  repoPath: string,
  signal?: AbortSignal,
  onSql?: (extraction: SqlExtraction) => void,
): Promise<GraphIndexFileReport> {
  const path = file.path;
  const extension = extname(path).toLowerCase();
  const bytes = await fs.readFile(path.startsWith('/') ? path : `${repoPath}/${path}`, { signal });
  if (file.contentHash && createHash('sha256').update(bytes).digest('hex') !== file.contentHash)
    throw new Error('Source changed between scanning and capability classification');
  const report = (capabilities: GraphFileCapabilityCoverage): GraphIndexFileReport => ({
    path,
    status: capabilities.requested.every((capability) =>
      capabilities.completed.includes(capability),
    )
      ? 'analyzed'
      : 'unsupported',
    ...(capabilities.role === 'executable' || capabilities.role === 'unknown'
      ? {
          reason: 'Unsupported or unclassified executable capabilities require a symbol extractor',
        }
      : {}),
    capabilities,
  });
  if (hasResourceSignature(extension, bytes))
    return report(
      roleCoverage(
        'asset',
        {
          basis: 'path-and-content',
          reason: `Resource extension ${extension} agrees with its observed binary signature`,
        },
        'resource-evidence',
      ),
    );
  const content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/^\uFEFF?#!/.test(content))
    return report(
      roleCoverage('executable', {
        basis: 'content',
        reason: 'Observed executable shebang; an asset extension cannot override it',
      }),
    );
  if (isExecutablePath(path))
    return report(
      roleCoverage('executable', {
        basis: 'path',
        reason: `Recognized executable language or filename: ${path}`,
      }),
    );
  if (extension === '.sql') {
    const extraction = extractSql(path, content);
    onSql?.(extraction);
    const coverage = roleCoverage('sql', {
      basis: 'path',
      reason: 'SQL source extension; read by the bounded SQL DDL extractor',
    });
    if (extraction.problems.length === 0)
      return report({ ...coverage, completed: [...coverage.requested] });
    // Coverage honesty (T14383): a quote or block left open, or a statement no
    // form matched, means the sql-* capabilities did not complete for this file.
    const reason = `Partial SQL extraction: ${extraction.problems.join('; ')}`;
    return {
      ...report({ ...coverage, limitations: [...coverage.limitations, `${reason}.`] }),
      reason,
    };
  }
  if (extension === '.md' || extension === '.markdown')
    return report(
      roleCoverage(
        'documentation',
        {
          basis: 'path-and-content',
          reason: 'Readable documentary Markdown; embedded examples are not production callers',
        },
        'documentary-evidence',
      ),
    );
  if (isJsoncConfigurationPath(path)) {
    const errors: ParseError[] = [];
    const tree = parseTree(content, errors, { allowTrailingComma: true });
    if (errors.length > 0 || tree?.type !== 'object') {
      return {
        path,
        status: 'failed',
        reason: `Configuration evidence is malformed: ${errors.length ? errors.map((error) => `${printParseErrorCode(error.error)} at ${error.offset}`).join(', ') : 'Expected an object'}`,
        capabilities: {
          ...roleCoverage(
            'configuration',
            {
              basis: 'path-and-content',
              reason:
                'Recognized JSONC configuration path; its required object syntax did not validate',
            },
            'configuration-evidence',
          ),
          completed: ['file-evidence'],
        },
      };
    }
    return report(
      roleCoverage(
        'configuration',
        {
          basis: 'path-and-content',
          reason: `Recognized configuration path ${path} contains a valid JSONC object; it is not executed`,
        },
        'configuration-evidence',
      ),
    );
  }
  if (extension === '.json') {
    let value: object | string | number | boolean | null;
    try {
      value = JSON.parse(content);
    } catch (error) {
      return {
        path,
        status: 'failed',
        reason: `JSON evidence is malformed: ${error instanceof Error ? error.message : String(error)}`,
        capabilities: {
          ...roleCoverage(
            'data',
            {
              basis: 'path',
              reason:
                'JSON extension with invalid content; role-specific analysis did not complete',
            },
            'data-evidence',
          ),
          completed: ['file-evidence'],
        },
      };
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      if (
        '$schema' in value &&
        typeof value.$schema === 'string' &&
        /^https?:\/\/json-schema\.org\/(?:draft-0[467]|draft\/20\d\d-\d\d)\/schema#?$/.test(
          value.$schema,
        )
      )
        return report(
          roleCoverage(
            'schema',
            {
              basis: 'content',
              reason: `Valid JSON declares the JSON Schema dialect ${value.$schema}`,
            },
            'schema-evidence',
          ),
        );
      if (
        basename(path) === 'package-lock.json' &&
        'lockfileVersion' in value &&
        typeof value.lockfileVersion === 'number' &&
        'packages' in value &&
        value.packages !== null &&
        typeof value.packages === 'object' &&
        !Array.isArray(value.packages)
      )
        return report(
          roleCoverage(
            'generated-data',
            {
              basis: 'path-and-content',
              reason:
                'npm lockfile path with numeric lockfileVersion and packages map; generated data evidence only',
            },
            'data-evidence',
          ),
        );
      if (['package.json', 'composer.json', 'deno.json'].includes(basename(path)))
        return report(
          roleCoverage(
            'configuration',
            {
              basis: 'path-and-content',
              reason: `Recognized configuration path ${path} contains a valid JSON object; it is not executed`,
            },
            'configuration-evidence',
          ),
        );
    }
    return report(
      roleCoverage(
        'data',
        {
          basis: 'content',
          reason:
            'Valid ordinary JSON without positive configuration, schema or generated-data provenance',
        },
        'data-evidence',
      ),
    );
  }
  if (extension === '.snap') {
    const header = /^\/\/ (?:Vitest|Jest) Snapshot v1,[^\r\n]*\r?\n/.exec(content);
    const literal = String.raw`\x60(?:\\[\s\S]|[^\x60\\$]|\$(?!\{))*\x60`;
    if (
      header &&
      new RegExp(String.raw`^(?:\s*exports\[${literal}\]\s*=\s*${literal};\s*)+$`).test(
        content.slice(header[0].length),
      )
    )
      return report(
        roleCoverage(
          'generated-data',
          {
            basis: 'path-and-content',
            reason: 'Recognized generated snapshot header and literal-only snapshot assignments',
          },
          'data-evidence',
        ),
      );
  }
  return report(
    roleCoverage('unknown', {
      basis: 'unknown',
      reason: 'No positive role evidence; potentially executable content remains unassessed',
    }),
  );
}

// ---------------------------------------------------------------------------
// Extraction phase — produces per-file results, never merged across files
// ---------------------------------------------------------------------------

/** Per-file extraction outcomes produced by one extraction pass. */
interface ExtractionPass {
  /** Successful extractions keyed by path, compressed by {@link encodeExtraction}. */
  extracted: Map<string, Uint8Array>;
  /** Failure reports keyed by path; a file never appears in both maps. */
  failures: Map<string, GraphIndexFileReport>;
}

/** Normalize an extractor result so every per-file array is present. */
function completeExtraction(result: CommonExtractionResult): Required<CommonExtractionResult> {
  return {
    definitions: result.definitions,
    imports: result.imports,
    heritage: result.heritage,
    calls: result.calls,
    reExports: result.reExports ?? [],
    accesses: result.accesses ?? [],
    parseLimitations: result.parseLimitations ?? [],
  };
}

/** Error code raised when received parse results would exhaust the CLI's own heap. */
export const NEXUS_HEAP_EXHAUSTED = 'E_NEXUS_HEAP_EXHAUSTED';

/**
 * Share of the CLI's V8 heap limit that received parse results may fill
 * before the parse refuses with {@link NEXUS_HEAP_EXHAUSTED}.
 *
 * The remaining tenth is what the process needs to unwind and report; past
 * it, the next allocation is V8's fatal "Reached heap limit" abort, which no
 * caller can catch and which names neither the cause nor a remedy (T13325).
 */
const PARENT_HEAP_REFUSAL_RATIO = 0.9;

/** The two heap figures the guard compares. */
export type ParentHeapReading = Pick<HeapInfo, 'used_heap_size' | 'heap_size_limit'>;

/** Injectable observations for {@link createParentHeapGuard}; defaults read the live process. */
export interface ParentHeapGuardSources {
  /** Current heap statistics. */
  heap?: () => ParentHeapReading;
  /** Full (mark-compact) collections completed so far. */
  majorGcCount?: () => number;
}

/** A guard checked after each received result; dispose it when the parse ends. */
export interface ParentHeapGuard {
  /**
   * Refuse, with a named error and a remedy, before received results exhaust
   * the calling process's heap.
   * @param filesReceived - Files whose results the parent holds so far.
   * @param totalFiles - Files in this parse.
   * @throws {Error} `E_NEXUS_HEAP_EXHAUSTED` when the heap stays above the
   *   refusal share across a full collection.
   */
  check(filesReceived: number, totalFiles: number): void;
  /** Stop observing collections. */
  dispose(): void;
}

/**
 * Create the parse's heap guard.
 *
 * `used_heap_size` counts garbage a collection has not yet reclaimed, so one
 * reading above the refusal share does not prove the data is live: near the
 * cap it could refuse a run that would have fit. A breach therefore refuses
 * only when it is still present after a full mark-compact has completed since
 * the breach was first seen — the point at which what remains is live (T13325
 * review, T13332). A reading back under the share clears the breach.
 *
 * @param sources - Heap and collection observations; defaults read the live process.
 * @returns The guard.
 * @example
 * ```ts
 * const guard = createParentHeapGuard();
 * try { guard.check(received, total); } finally { guard.dispose(); }
 * ```
 */
export function createParentHeapGuard(sources: ParentHeapGuardSources = {}): ParentHeapGuard {
  let observedMajorGcs = 0;
  let observer: PerformanceObserver | undefined;
  if (!sources.majorGcCount) {
    observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        // A 'gc' entry carries NodeGCPerformanceDetail at runtime; the base
        // PerformanceEntry type does not declare it.
        const detail: unknown = Reflect.get(entry, 'detail');
        if (
          typeof detail === 'object' &&
          detail !== null &&
          'kind' in detail &&
          detail.kind === perfConstants.NODE_PERFORMANCE_GC_MAJOR
        )
          observedMajorGcs++;
      }
    });
    observer.observe({ entryTypes: ['gc'] });
  }
  const readHeap = sources.heap ?? getHeapStatistics;
  const majorGcs = sources.majorGcCount ?? ((): number => observedMajorGcs);
  // Collections completed when the current breach was first seen.
  let breachSeenAtGc: number | undefined;
  return {
    check(filesReceived, totalFiles) {
      const heap = readHeap();
      if (heap.used_heap_size <= heap.heap_size_limit * PARENT_HEAP_REFUSAL_RATIO) {
        breachSeenAtGc = undefined;
        return;
      }
      if (breachSeenAtGc === undefined || majorGcs() <= breachSeenAtGc) {
        breachSeenAtGc ??= majorGcs();
        return;
      }
      const mib = (bytes: number): number => Math.round(bytes / 1024 / 1024);
      throw new Error(
        `${NEXUS_HEAP_EXHAUSTED}: the CLI process holds ${mib(heap.used_heap_size)} MiB of its ` +
          `${mib(heap.heap_size_limit)} MiB V8 heap after receiving parse results for ` +
          `${filesReceived} of ${totalFiles} files, and a full collection did not free it, so ` +
          `finishing the index would abort the process. Nothing was published and the previous ` +
          `graph is retained. Run "cleo doctor" to check memory and store size, free memory on this ` +
          `machine and retry (CLEO sizes its own heap from available RAM), or index a narrower root.`,
      );
    },
    dispose() {
      observer?.disconnect();
    },
  };
}

/** Read one file's original source for a worker, refusing bytes that changed since the scan. */
async function readWorkerInput(
  file: ScannedFile,
  repoPath: string,
  options: ParseLoopOptions,
): Promise<ParseWorkerInput> {
  try {
    const absPath = file.path.startsWith('/') ? file.path : `${repoPath}/${file.path}`;
    options.parserLimits?.signal?.throwIfAborted();
    const bytes = await fs.readFile(absPath);
    if (file.contentHash && createHash('sha256').update(bytes).digest('hex') !== file.contentHash) {
      throw new Error('Source changed between scanning and parsing');
    }
    const { signal: _signal, ...limits } = options.parserLimits ?? {};
    return {
      path: file.path,
      content: bytes.toString('utf8'),
      limits,
      publicationGeneration: options.publicationGeneration,
    };
  } catch (error) {
    options.parserLimits?.signal?.throwIfAborted();
    throw new Error(
      `Parser input unavailable: ${file.path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Extract files through the worker pool (Wave H — T540).
 *
 * Results are received one sub-batch at a time and folded into the pass as
 * they arrive, and each file's source is read only when it is dispatched, so
 * the transient memory of the parse is bounded by the in-flight sub-batches
 * rather than by the repository (T13325).
 *
 * @returns Per-file outcomes, or `null` when the worker script is not built.
 */
async function extractInParallel(
  files: ScannedFile[],
  repoPath: string,
  options: ParseLoopOptions,
): Promise<ExtractionPass | null> {
  // Resolve the compiled worker script path (parallel to this file in dist/)
  let workerUrl: URL;
  try {
    workerUrl = new URL('./workers/parse-worker.js', import.meta.url);
    const { existsSync } = await import('node:fs');
    if (!existsSync(fileURLToPath(workerUrl))) return null; // not built — sequential fallback
  } catch {
    return null;
  }

  const total = files.length;
  const pass: ExtractionPass = { extracted: new Map(), failures: new Map() };
  const heapGuard = createParentHeapGuard();
  let received = 0;
  const pool = createWorkerPool(
    workerUrl,
    undefined,
    options.parserLimits,
    options.parserExecution,
  );
  try {
    await pool.dispatch<ScannedFile, ParseWorkerResult, ParseWorkerInput>(files, {
      prepare: (file) => readWorkerInput(file, repoPath, options),
      onResult: (result) => {
        // T12313: failures travel onward as reports; the publish step weighs how
        // much of the repository they affect instead of one chunk deciding alone.
        for (const report of result.reports) {
          if (report.status !== 'analyzed') pass.failures.set(report.path, report);
        }
        for (const file of result.files) {
          const payload = encodeExtraction(file.extraction);
          pass.extracted.set(file.path, payload);
          options.onFileParsed?.(file.path, payload);
        }
        received += result.reports.length;
        heapGuard.check(received, total);
      },
      onProgress: (filesProcessed) => {
        if (options.onProgress) {
          const lastFile = files[Math.min(filesProcessed, total) - 1];
          options.onProgress(filesProcessed, total, lastFile?.path ?? '');
        }
      },
    });
  } finally {
    heapGuard.dispose();
    await pool.terminate().catch(() => undefined);
  }
  if (!options.onProgress && total > 0) {
    process.stderr.write(`[nexus] Parsing: ${total}/${total} files (100%) [parallel]\n`);
  }
  return pass;
}

/** Extract files one at a time in the calling thread. */
async function extractSequentially(
  files: ScannedFile[],
  repoPath: string,
  options: ParseLoopOptions,
): Promise<ExtractionPass> {
  const pass: ExtractionPass = { extracted: new Map(), failures: new Map() };
  const fail = (path: string, reason: string): void => {
    pass.failures.set(path, { path, status: 'failed', reason });
  };
  const parser = getParser();
  if (!parser) {
    for (const file of files) fail(file.path, 'tree-sitter native module unavailable');
    process.stderr.write(
      '[nexus] WARNING: tree-sitter native module not available — parse loop skipped.\n',
    );
    return pass;
  }

  const total = files.length;
  let filesProcessed = 0;
  for (const file of files) {
    options.parserLimits?.signal?.throwIfAborted();
    filesProcessed++;
    if (
      options.onProgress &&
      (total <= 100 || filesProcessed % 10 === 0 || filesProcessed === total)
    ) {
      options.onProgress(filesProcessed, total, file.path);
    } else if (!options.onProgress && filesProcessed % 50 === 0) {
      const pct = Math.round((filesProcessed / total) * 100);
      process.stderr.write(`[nexus] Parsing: ${filesProcessed}/${total} files (${pct}%)...\n`);
    }

    const lang = detectLanguageFromPath(file.path);
    if (!lang) continue;
    const grammarKey = grammarKeyForLanguage(lang);
    if (!grammarKey) continue;
    const grammar = loadGrammar(grammarKey);
    if (!grammar) {
      fail(file.path, `No grammar for ${lang}`);
      process.stderr.write(`[nexus] SKIP: no grammar for ${lang} (file: ${file.path})\n`);
      continue;
    }

    let source: string;
    try {
      const absPath = file.path.startsWith('/') ? file.path : `${repoPath}/${file.path}`;
      const bytes = await fs.readFile(absPath);
      if (
        file.contentHash &&
        createHash('sha256').update(bytes).digest('hex') !== file.contentHash
      ) {
        throw new Error('Source changed between scanning and parsing');
      }
      source = bytes.toString('utf-8');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      fail(file.path, `read: ${msg}`);
      process.stderr.write(`[nexus] SKIP read error: ${file.path}: ${msg}\n`);
      continue;
    }

    let rootNode: Parser.SyntaxNode;
    let parseLimitations: string[];
    try {
      parser.setLanguage(grammar);
      const parsed = parseOriginalSourceWithRecovery(parser, source, options.parserLimits);
      rootNode = parsed.tree.rootNode;
      parseLimitations = parsed.limitations;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      fail(file.path, `parse: ${msg}`);
      options.parserLimits?.signal?.throwIfAborted();
      process.stderr.write(`[nexus] SKIP parse error: ${file.path}: ${msg}\n`);
      continue;
    }

    try {
      const extracted = runExtractor(
        lang,
        rootNode,
        file.path,
        createHash('sha256').update(source).digest('hex'),
        options.publicationGeneration,
      );
      const payload = encodeExtraction(completeExtraction({ ...extracted, parseLimitations }));
      pass.extracted.set(file.path, payload);
      options.onFileParsed?.(file.path, payload);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      fail(file.path, `extract: ${msg}`);
      process.stderr.write(`[nexus] SKIP extract error: ${file.path}: ${msg}\n`);
      continue;
    }

    // Yield to event loop periodically on large repos
    if (filesProcessed % 100 === 0) await Promise.resolve();
  }
  if (!options.onProgress && total > 0) {
    process.stderr.write(`[nexus] Parsing: ${total}/${total} files (100%)\n`);
  }
  return pass;
}

// ---------------------------------------------------------------------------
// Main parse loop entry point
// ---------------------------------------------------------------------------

/**
 * Phase 3: Parse loop (parallel or sequential), then merge.
 *
 * 1. Classify every scanned file's role from its bytes.
 * 2. Extract each parseable file that has no reusable cached extraction —
 *    through the worker pool when the file count or byte volume warrants it.
 * 3. Merge fresh and reused extractions **in scan order**: register symbols,
 *    add nodes, emit DEFINES edges, and collect imports, re-exports, heritage,
 *    calls and accesses. The merge order is the same whichever path produced
 *    an extraction, so first-wins deduplication in the graph cannot depend on
 *    which files happened to be re-parsed.
 * 4. Resolve all imports and build the barrel map over the merged input.
 *
 * Files that fail to parse are reported, not merged; the publish step decides
 * what a given share of failures means.
 *
 * @param files - All scanned files (non-parseable files are classified and reported only)
 * @param graph - Knowledge graph to add nodes and relations to
 * @param symbolTable - Symbol table to register extracted symbols in
 * @param importCtx - Pre-built import resolution context (from Phase 3a)
 * @param repoPath - Absolute path to the repository root (used to resolve relative paths)
 * @param options - Resolution inputs, reuse map, progress and report callbacks
 * @returns Accumulated heritage, call and access records plus the barrel map
 */
export async function runParseLoop(
  files: ScannedFile[],
  graph: KnowledgeGraph,
  symbolTable: SymbolTable,
  importCtx: ImportResolutionContext,
  repoPath: string,
  options: ParseLoopOptions = {},
): Promise<ParseLoopResult> {
  const { tsconfigPaths = null, namedImportMap = new Map() } = options;
  const reused = options.reusedEntries ?? new Map<string, GraphParseCacheEntry>();

  // Attach one capability contract to sequential and worker-returned reports.
  const callerReports = options.onFileReport;
  const classifications = new Map<string, GraphFileCapabilityCoverage>();
  const emitReport = (
    report: GraphIndexFileReport,
    parseLimitations: readonly string[] = [],
  ): void => {
    const coverage = classifications.get(report.path);
    if (!coverage) throw new Error(`Missing file capability classification: ${report.path}`);
    callerReports?.({
      ...report,
      capabilities: {
        ...coverage,
        requested: [...coverage.requested],
        completed:
          report.status === 'analyzed' && coverage.role === 'executable'
            ? [...coverage.requested]
            : [...coverage.completed],
        limitations: [...coverage.limitations, ...parseLimitations],
      },
    });
  };
  const parseableFiles: ScannedFile[] = [];
  const sqlExtractions: SqlExtraction[] = [];
  for (const file of files) {
    options.parserLimits?.signal?.throwIfAborted();
    let report: GraphIndexFileReport;
    try {
      report = await classifyFileCapabilities(file, repoPath, options.parserLimits?.signal, (sql) =>
        sqlExtractions.push(sql),
      );
    } catch (error) {
      options.parserLimits?.signal?.throwIfAborted();
      report = {
        path: file.path,
        status: 'failed',
        reason: `read: ${error instanceof Error ? error.message : String(error)}`,
        capabilities: {
          ...roleCoverage('unknown', {
            basis: 'unknown',
            reason: 'Role evidence unavailable because the source read failed',
          }),
          completed: [],
        },
      };
    }
    if (!report.capabilities) throw new Error(`Missing file capability assessment: ${file.path}`);
    classifications.set(file.path, report.capabilities);
    if (
      report.status !== 'failed' &&
      report.capabilities.role === 'executable' &&
      PARSEABLE_LANGUAGES.has(detectLanguageFromPath(file.path) ?? '')
    )
      parseableFiles.push(file);
    else emitReport(report);
  }

  const { runnable: toParse, gaps: missingGrammars } = withoutMissingGrammars(
    parseableFiles.filter((file) => !reused.has(file.path)),
  );
  for (const gap of missingGrammars) {
    process.stderr.write(
      `[nexus] WARNING: ${gap.paths.length} file(s) not parsed. ${gap.message}\n`,
    );
  }
  let pass: ExtractionPass = { extracted: new Map(), failures: new Map() };
  if (toParse.length > 0) {
    const totalBytes = toParse.reduce((acc, f) => acc + f.size, 0);
    const useWorkers =
      Boolean(options.parserExecution) ||
      toParse.length >= WORKER_FILE_THRESHOLD ||
      totalBytes >= WORKER_BYTE_THRESHOLD;
    let parallel: ExtractionPass | null = null;
    if (useWorkers && (options.parserExecution || !callerReports)) {
      process.stderr.write(
        `[nexus] Parallel parse: ${toParse.length} files, ${Math.round(totalBytes / 1024)}KB total — spawning worker pool\n`,
      );
      try {
        parallel = await extractInParallel(toParse, repoPath, options);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Parallel parser failed; generation not published: ${msg}`);
      }
      if (parallel === null) {
        if (options.parserExecution) throw new Error('Isolated parser executable unavailable');
        process.stderr.write('[nexus] Worker script not found — using sequential parse.\n');
      } else {
        process.stderr.write('[nexus] Parallel parse complete.\n');
      }
    }
    pass = parallel ?? (await extractSequentially(toParse, repoPath, options));
  }
  // Not cacheable: reinstalling with a toolchain restores the grammar.
  for (const gap of missingGrammars) {
    for (const path of gap.paths) {
      pass.failures.set(path, {
        path,
        status: 'failed',
        reason: `grammar ${gap.package} (${gap.language}) did not load`,
      });
    }
  }

  // Merge in scan order — identical whether an extraction was fresh or reused.
  // Each file is decoded alone and its calls and accesses are dropped: the
  // resolution phases decode them again one file at a time, so neither the
  // decoded extractions nor their sites are ever held for the whole repository
  // (T13656). Only the compressed payloads stay, outside the V8 heap.
  const allExtractedImports: ExtractedImport[] = [];
  const allReExports: ExtractedReExportRecord[] = [];
  const allHeritage: ExtractedHeritage[] = [];
  const staged: { payload: Uint8Array; generation?: string }[] = [];
  const reusedPaths = new Set<string>();
  let reparsedCount = 0;
  let reuseDecodeMs = 0;
  for (const file of parseableFiles) {
    let payload = pass.extracted.get(file.path);
    let extracted: ExtractionHead | undefined;
    let generation: string | undefined;
    const cached = payload ? undefined : reused.get(file.path);
    const cachedFailure = cached ? decodeParseFailure(cached.payload) : null;
    if (cachedFailure !== null) {
      // T12350: same bytes, same grammar, same syntax error; still reported as a gap.
      reusedPaths.add(file.path);
      emitReport({ path: file.path, status: 'failed', reason: cachedFailure });
      continue;
    }
    if (cached) {
      const decodeStart = performance.now();
      try {
        if (!cached.generation) throw new Error('Parse cache entry lacks its generation');
        // Decoded whole once, so an unreadable section is re-parsed now, not met in resolution.
        extracted = decodeExtraction(
          cached.payload,
          new Map(),
          cached.generation,
          options.publicationGeneration,
        );
        payload = cached.payload;
        generation = cached.generation;
        reusedPaths.add(file.path);
        reuseDecodeMs += performance.now() - decodeStart;
      } catch (error) {
        // An undecodable entry is re-parsed, never trusted.
        process.stderr.write(
          `[nexus] Incremental: cached extraction for ${file.path} is unreadable (${error instanceof Error ? error.message : String(error)}); re-parsing it.\n`,
        );
        const retry = await extractSequentially([file], repoPath, options);
        payload = retry.extracted.get(file.path);
        const failure = retry.failures.get(file.path);
        if (failure) pass.failures.set(file.path, failure);
        reparsedCount++;
      }
    }
    if (!payload) {
      const failure = pass.failures.get(file.path);
      // Unknown language/grammar keys are silently skipped exactly as before.
      if (failure) {
        if (isCacheableParseFailure(failure.reason))
          options.onFileExtracted?.(file.path, encodeParseFailure(failure.reason));
        emitReport(failure);
      }
      continue;
    }
    if (!reusedPaths.has(file.path)) options.onFileExtracted?.(file.path, payload);
    extracted ??= decodeExtractionHead(payload);
    emitReport({ path: file.path, status: 'analyzed' }, extracted.parseLimitations);
    registerInSymbolTable(extracted.definitions, symbolTable);
    for (const node of extracted.definitions) graph.addNode(node);
    emitDefinesEdges(file.path, extracted.definitions, graph);
    allExtractedImports.push(...extracted.imports);
    allReExports.push(...extracted.reExports);
    allHeritage.push(...extracted.heritage);
    staged.push({ payload, generation });
  }
  // T14383: SQL objects join the graph after every SQL file is read, so a
  // reference resolves to a table another migration created. They are never
  // registered in the symbol table: no code call can resolve to a SQL object.
  for (const sql of sqlExtractions) {
    for (const node of sql.nodes) graph.addNode(node);
    emitDefinesEdges(sql.filePath, sql.nodes, graph);
  }
  linkSqlReferences(sqlExtractions, graph);
  function* decodeStaged<K extends ExtractionSites>(
    sites: K,
  ): Generator<Required<CommonExtractionResult>[K][number]> {
    for (const entry of staged)
      yield* decodeExtractionSites(
        entry.payload,
        sites,
        entry.generation,
        options.publicationGeneration,
      );
  }

  // Batch-resolve all extracted imports (populates namedImportMap for Phase 3e)
  if (allExtractedImports.length > 0) {
    await processExtractedImports({
      imports: allExtractedImports,
      graph,
      importCtx,
      namedImportMap,
      tsconfigPaths,
    });
  }

  // Build barrel export map from collected re-export records (T617).
  // Runs AFTER processExtractedImports so the resolve cache is warmed up.
  const barrelMap = buildBarrelExportMap(allReExports, importCtx, tsconfigPaths);
  process.stderr.write(
    `[nexus] Barrel map: ${barrelMap.size} barrel files with re-export chains\n`,
  );

  return {
    allHeritage,
    allCalls: { [Symbol.iterator]: () => decodeStaged('calls') },
    allAccesses: { [Symbol.iterator]: () => decodeStaged('accesses') },
    barrelMap,
    parsedFileCount: toParse.length + reparsedCount,
    reusedFileCount: reusedPaths.size,
    reuseDecodeMs: Math.round(reuseDecodeMs),
    reusedPaths,
    missingGrammars,
  };
}
