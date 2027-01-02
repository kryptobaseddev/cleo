/**
 * Unit tests for T363: cleo backup inspect subcommand.
 *
 * Builds real (but minimal) `.cleobundle.tar.gz` fixtures in a tmp directory
 * using Node.js built-in `zlib` and manual tar block construction.  No real
 * production SQLite or CLEO project directories are touched. Exact-record cases
 * use synthetic SQLite files and the real argument parser, service and renderer.
 *
 * Test matrix:
 *   - Inspect on unencrypted bundle prints manifest contents.
 *   - Inspect on encrypted bundle without CLEO_BACKUP_PASSPHRASE prints the
 *     "encrypted" advisory and exits 0.
 *   - Inspect on encrypted bundle with CLEO_BACKUP_PASSPHRASE decrypts and
 *     reads the manifest.
 *   - Inspect on non-existent bundle sets exitCode=4.
 *   - Inspect never writes any file to the project or global tier.
 *
 * @task T363
 * @epic T311
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { ExitCode } from '@cleocode/contracts';
import { runCommand } from 'citty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setFormatContext } from '../../format-context.js';
import { setOutputMode } from '../../output-context.js';
import { backupCommand } from '../backup.js';

// ---------------------------------------------------------------------------
// Capture the actual renderer streams and resolve output mode explicitly
// ---------------------------------------------------------------------------

let stdoutParts: string[] = [];
let stderrParts: string[] = [];

beforeEach(() => {
  stdoutParts = [];
  stderrParts = [];
  setFormatContext({ format: 'human', source: 'default', quiet: false });
  setOutputMode('envelope');
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdoutParts.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderrParts.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
    return true;
  });
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  setFormatContext({ format: 'json', source: 'default', quiet: false });
  setOutputMode('envelope');
  process.exitCode = undefined;
  delete process.env['CLEO_BACKUP_PASSPHRASE'];
});

// ---------------------------------------------------------------------------
// Tar / bundle construction helpers
// ---------------------------------------------------------------------------

const TAR_BLOCK = 512;

/**
 * Builds a single POSIX tar header block for a regular file entry.
 *
 * @param name - Entry name (e.g. `"manifest.json"`).
 * @param size - Byte size of the file content.
 * @returns 512-byte Buffer containing the tar header.
 */
function buildTarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(TAR_BLOCK, 0);
  header.write(name.slice(0, 100), 0, 'utf8'); // name
  header.write('0000644\0', 100, 'utf8'); // mode
  header.write('0000000\0', 108, 'utf8'); // uid
  header.write('0000000\0', 116, 'utf8'); // gid
  const sizeOctal = size.toString(8).padStart(11, '0') + '\0';
  header.write(sizeOctal, 124, 'utf8'); // size
  header.write('00000000000\0', 136, 'utf8'); // mtime
  header.fill(0x20, 148, 156); // checksum placeholder (spaces)
  header.write('0', 156, 'utf8'); // type flag: regular file
  header.write('ustar  \0', 257, 'utf8'); // magic

  // Compute and write checksum.
  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK; i++) {
    checksum += header[i] ?? 0;
  }
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 'utf8');

  return header;
}

/**
 * Builds a minimal tar.gz buffer containing a single file (`manifest.json`).
 *
 * @param manifestObj - Object to serialize as `manifest.json`.
 * @returns Gzip-compressed tar buffer.
 */
function buildTarGz(manifestObj: Record<string, unknown>): Buffer {
  const content = Buffer.from(JSON.stringify(manifestObj), 'utf8');
  const header = buildTarHeader('manifest.json', content.length);

  // Pad content to a 512-byte boundary.
  const contentPadded = Buffer.alloc(Math.ceil(content.length / TAR_BLOCK) * TAR_BLOCK, 0);
  content.copy(contentPadded);

  // Two zero blocks mark end of archive.
  const eof = Buffer.alloc(TAR_BLOCK * 2, 0);

  const tar = Buffer.concat([header, contentPadded, eof]);
  return zlib.gzipSync(tar);
}

/**
 * Builds a minimal manifest object with a valid `integrity.manifestHash`.
 *
 * @param overrides - Optional fields to merge into the manifest.
 * @returns Manifest object with a correct `integrity.manifestHash`.
 */
function buildManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const base: Record<string, unknown> = {
    $schema: './schemas/manifest-v1.json',
    manifestVersion: '1.0.0',
    backup: {
      createdAt: '2026-04-13T09:14:55Z',
      createdBy: 'cleo v2026.4.13',
      scope: 'project',
      projectName: 'cleotest',
      projectFingerprint: 'a'.repeat(64),
      machineFingerprint: 'b'.repeat(64),
      cleoVersion: '2026.4.13',
      encrypted: false,
    },
    databases: [
      {
        name: 'tasks',
        filename: 'databases/tasks.db',
        size: 5242880,
        sha256: '1'.repeat(64),
        schemaVersion: '20260327000000',
        rowCounts: { tasks: 312, sessions: 14 },
      },
    ],
    json: [
      {
        filename: 'json/config.json',
        size: 2048,
        sha256: '2'.repeat(64),
      },
    ],
    globalFiles: [],
    integrity: {
      algorithm: 'sha256',
      checksumsFile: 'checksums.sha256',
      manifestHash: '',
    },
    ...overrides,
  };

  // Compute and inject the real manifestHash.
  const forHashing = JSON.stringify(base);
  const hash = crypto.createHash('sha256').update(forHashing).digest('hex');
  (base['integrity'] as Record<string, unknown>)['manifestHash'] = hash;

  return base;
}

/**
 * Writes a minimal unencrypted bundle to a tmp file and returns its path.
 *
 * @param tmpDir - Directory for the file.
 * @param overrides - Optional manifest field overrides.
 * @returns Absolute path to the created `.cleobundle.tar.gz` file.
 */
function writeBundleFile(tmpDir: string, overrides: Record<string, unknown> = {}): string {
  const manifest = buildManifest(overrides);
  const buf = buildTarGz(manifest);
  const bundlePath = path.join(tmpDir, 'test.cleobundle.tar.gz');
  fs.writeFileSync(bundlePath, buf);
  return bundlePath;
}

// ---------------------------------------------------------------------------
// Action invoker helper
// ---------------------------------------------------------------------------

/**
 * Invoke the citty inspect subcommand's run handler with the given bundle path.
 *
 * @param bundlePath - Path to the bundle file.
 */
async function runInspect(bundlePath: string, flags: string[] = []): Promise<void> {
  await runCommand(backupCommand, { rawArgs: ['inspect', bundlePath, ...flags] });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('T363 cleo backup inspect', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cleo-inspect-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Non-existent bundle
  // -------------------------------------------------------------------------

  describe('non-existent bundle', () => {
    it('sets exitCode=4 and outputs an error when bundle does not exist', async () => {
      setFormatContext({ format: 'json', source: 'default', quiet: false });
      await runInspect('/tmp/does-not-exist-cleo-T363.cleobundle.tar.gz');

      expect(process.exitCode).toBe(4);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
        success: false,
        error: { code: 4 },
      });
    });
  });

  // -------------------------------------------------------------------------
  // Unencrypted bundle
  // -------------------------------------------------------------------------

  it.each([
    false,
    true,
  ])('T15965 streams portable manifests without reading the archive into a buffer (encrypted %s)', async (encrypted) => {
    const { encryptFileStream } = await import('@cleocode/core/store/backup-crypto.js');
    const manifest = buildManifest({
      manifestVersion: '2.0.0',
      format: 'cleo-portable-bundle',
      projects: [{ databases: [{}, {}], files: [{ relPath: 'private-path' }] }],
      global: null,
    });
    const source = path.join(tmpDir, 'plain.tar.gz');
    const bundle = encrypted ? path.join(tmpDir, 'sealed.tar.gz') : source;
    fs.writeFileSync(source, buildTarGz(manifest));
    if (encrypted) {
      process.env['CLEO_BACKUP_PASSPHRASE'] = 'fixture';
      await encryptFileStream(source, bundle, 'fixture');
    }
    const read = vi.spyOn(fs, 'readFileSync');
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    await runInspect(bundle);
    expect(read.mock.calls.some(([name]) => name === bundle)).toBe(false);
    expect(process.exitCode).toBe(0);
    const text = stdoutParts.join('');
    expect(text).not.toContain('private-path');
    expect(JSON.parse(text)).toMatchObject({
      success: true,
      data: {
        manifestVersion: '2.0.0',
        scope: 'project',
        encrypted,
        projects: 1,
        sections: 1,
        databases: 2,
        files: 1,
        manifestHashMatches: true,
        payloadVerified: false,
      },
    });
  });

  it.each([
    '',
    'plain text',
  ])('T15965 refuses non-gzip input %j before listing entries', async (input) => {
    const file = path.join(tmpDir, 'invalid.tar.gz');
    fs.writeFileSync(file, input);
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    await runInspect(file);
    expect(process.exitCode).toBe(71);
    expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
      error: {
        codeName: 'E_DECOMPRESS_FAILED',
        message: expect.stringMatching(/not a gzip bundle/i),
      },
    });
  });

  it.each([
    'payload',
    'manifest.json',
  ])('T15965 bounds compressed reads for a large %s', async (name) => {
    const file = path.join(tmpDir, 'compressed.tar.gz');
    const block = Buffer.alloc(1024 * 1024);
    const end =
      name === 'payload' ? zlib.gunzipSync(buildTarGz(buildManifest())) : Buffer.alloc(1024);
    await pipeline(
      [buildTarHeader(name, 129 * block.length), ...Array(129).fill(block), end],
      zlib.createGzip({ level: 1 }),
      fs.createWriteStream(file),
    );
    expect(fs.statSync(file).size).toBeLessThan(block.length);
    const reads = vi.spyOn(fs, 'read');
    setFormatContext({ format: 'json', source: 'default', quiet: false });
    await runInspect(file);
    const result = JSON.parse(stdoutParts.join(''));
    if (name === 'payload') {
      expect(result).toMatchObject({ success: true, data: { manifestHashMatches: true } });
    } else {
      expect(process.exitCode).toBe(71);
      expect(result.error.message).toMatch(/^Bundle manifest exceeds .*size limit/);
      expect(result.error.fix).toContain('128 MiB');
    }
    // The inflater can expand each compressed read in one turn. Assert the input bound, not machine-specific RSS.
    const sizes = reads.mock.calls.map(([, buf]) => (Buffer.isBuffer(buf) ? buf.length : 0));
    expect(Math.max(...sizes)).toBeGreaterThan(0);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(64 * 1024);
  });

  describe('unencrypted bundle', () => {
    it('prints manifest contents including scope, databases, json files', async () => {
      const bundlePath = writeBundleFile(tmpDir);
      await runInspect(bundlePath);

      const out = stdoutParts.join('\n');
      // Bundle header
      expect(out).toContain('Bundle:');
      expect(out).toContain('test.cleobundle.tar.gz');
      // Scope and creation info
      expect(out).toContain('project');
      expect(out).toContain('cleo v2026.4.13');
      // Databases section
      expect(out).toContain('tasks.db');
      expect(out).toContain('tasks: 312');
      // JSON files section
      expect(out).toContain('config.json');
      // Integrity
      expect(out).toContain('[OK]');
      // exitCode not set to an error value
      expect(process.exitCode).toBe(0);
    });

    it('reports [TAMPERED] when manifest hash does not match', async () => {
      const manifest = buildManifest();
      // Corrupt the manifestHash field after computing it.
      (manifest['integrity'] as Record<string, unknown>)['manifestHash'] =
        'dead' + 'beef'.repeat(15);
      const buf = buildTarGz(manifest);
      const bundlePath = path.join(tmpDir, 'tampered.cleobundle.tar.gz');
      fs.writeFileSync(bundlePath, buf);

      await runInspect(bundlePath);

      const out = stdoutParts.join('\n');
      expect(out).toContain('[TAMPERED]');
      // Still exits 0 per spec §5.3 step 3
      expect(process.exitCode).toBe(0);
    });

    it('sets exitCode=74 when manifest.json is absent from the tarball', async () => {
      // Build a tar.gz with a different filename — not manifest.json.
      const content = Buffer.from('{"not":"manifest"}', 'utf8');
      const header = buildTarHeader('other-file.json', content.length);
      const contentPadded = Buffer.alloc(TAR_BLOCK, 0);
      content.copy(contentPadded);
      const eof = Buffer.alloc(TAR_BLOCK * 2, 0);
      const tar = Buffer.concat([header, contentPadded, eof]);
      const gz = zlib.gzipSync(tar);
      const bundlePath = path.join(tmpDir, 'nomanifest.cleobundle.tar.gz');
      fs.writeFileSync(bundlePath, gz);

      await runInspect(bundlePath);

      expect(process.exitCode).toBe(74);
      expect(stderrParts.join('\n')).toContain('manifest.json not found');
    });
  });

  // -------------------------------------------------------------------------
  // Encrypted bundle — no passphrase
  // -------------------------------------------------------------------------

  describe('encrypted bundle without passphrase', () => {
    it('prints encryption advisory and exits 0 without reading manifest', async () => {
      // Build an encrypted bundle using encryptBundle from core.
      const { encryptBundle } = await import('@cleocode/core/internal');
      const manifest = buildManifest();
      const tarGzBuf = buildTarGz(manifest);
      const encBuf = encryptBundle(tarGzBuf, 'test-passphrase-T363');
      const bundlePath = path.join(tmpDir, 'test.enc.cleobundle.tar.gz');
      fs.writeFileSync(bundlePath, encBuf);

      delete process.env['CLEO_BACKUP_PASSPHRASE'];

      await runInspect(bundlePath);

      const out = stdoutParts.join('\n');
      expect(out).toContain('encrypted');
      expect(out).toContain('CLEO_BACKUP_PASSPHRASE');
      // Must NOT reveal manifest contents
      expect(out).not.toContain('tasks.db');
      expect(process.exitCode).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // Encrypted bundle — with passphrase
  // -------------------------------------------------------------------------

  describe('encrypted bundle with CLEO_BACKUP_PASSPHRASE', () => {
    it('decrypts and prints manifest contents when passphrase is correct', async () => {
      const { encryptBundle } = await import('@cleocode/core/internal');
      const manifest = buildManifest();
      const tarGzBuf = buildTarGz(manifest);
      const encBuf = encryptBundle(tarGzBuf, 'my-secret-T363');
      const bundlePath = path.join(tmpDir, 'test.enc.cleobundle.tar.gz');
      fs.writeFileSync(bundlePath, encBuf);

      process.env['CLEO_BACKUP_PASSPHRASE'] = 'my-secret-T363';

      await runInspect(bundlePath);

      const out = stdoutParts.join('\n');
      expect(out).toContain('tasks.db');
      expect(out).toContain('project');
      expect(out).toContain('[OK]');
      expect(process.exitCode).toBe(0);
    });

    it('sets exitCode=70 and prints error when passphrase is wrong', async () => {
      const { encryptBundle } = await import('@cleocode/core/internal');
      const manifest = buildManifest();
      const tarGzBuf = buildTarGz(manifest);
      const encBuf = encryptBundle(tarGzBuf, 'correct-passphrase');
      const bundlePath = path.join(tmpDir, 'test.enc.cleobundle.tar.gz');
      fs.writeFileSync(bundlePath, encBuf);

      process.env['CLEO_BACKUP_PASSPHRASE'] = 'wrong-passphrase';
      setFormatContext({ format: 'json', source: 'default', quiet: false });

      await runInspect(bundlePath);

      expect(process.exitCode).toBe(70);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
        success: false,
        error: { code: 70 },
      });
    });
  });

  describe('exact snapshot record CLI', () => {
    let snapshotPath: string;
    beforeEach(() => {
      snapshotPath = path.join(tmpDir, 'tasks-20260919-120000.db');
      const db = new DatabaseSync(snapshotPath);
      try {
        db.exec(
          "CREATE TABLE brain_observations(id TEXT PRIMARY KEY, narrative TEXT, project_id TEXT); INSERT INTO brain_observations VALUES ('O-exact', 'authentic | payload', 'project-B');",
        );
      } finally {
        db.close();
      }
      setFormatContext({ format: 'json', source: 'default', quiet: false });
    });

    it('parses actual flags and emits one authentic source-provenance envelope', async () => {
      const original = fs.readFileSync(snapshotPath);
      const before = fs.statSync(snapshotPath, { bigint: true });
      await runInspect(snapshotPath, [
        '--record-id',
        'O-exact',
        '--expected-project-id',
        'project-B',
        '--label',
        'legacy tasks snapshot',
        '--max-snapshot-bytes',
        String(original.length),
        '--max-payload-bytes',
        '4096',
      ]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(stderrParts).toEqual([]);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
        success: true,
        data: {
          status: 'found',
          recordId: 'O-exact',
          source: {
            label: 'legacy tasks snapshot',
            sha256: crypto.createHash('sha256').update(original).digest('hex'),
          },
          projectIdentity: { status: 'matched', recorded: 'project-B' },
          record: {
            table: 'brain_observations',
            payload: {
              narrative: {
                type: 'text',
                bytesBase64: Buffer.from('authentic | payload').toString('base64'),
              },
            },
          },
        },
      });
      const after = fs.statSync(snapshotPath, { bigint: true });
      expect([after.atimeNs, after.mtimeNs, after.ctimeNs]).toEqual([
        before.atimeNs,
        before.mtimeNs,
        before.ctimeNs,
      ]);
      expect(fs.readFileSync(snapshotPath)).toEqual(original);
    });

    it('accepts a snapshot reached through a symlinked directory but still refuses a symlinked file', async () => {
      const aliasDir = path.join(tmpDir, 'alias-dir');
      fs.symlinkSync(tmpDir, aliasDir, 'dir');
      await runInspect(path.join(aliasDir, path.basename(snapshotPath)), [
        '--record-id',
        'O-exact',
      ]);
      expect(process.exitCode ?? 0).toBe(0);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
        success: true,
        data: { status: 'found', source: { path: snapshotPath } },
      });

      stdoutParts.length = 0;
      const aliasFile = path.join(tmpDir, 'alias.db');
      fs.symlinkSync(snapshotPath, aliasFile);
      await runInspect(aliasFile, ['--record-id', 'O-exact']);
      expect(process.exitCode).toBe(ExitCode.VALIDATION_ERROR);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
        success: false,
        error: { codeName: 'E_BACKUP_INSPECT_UNSUPPORTED_SOURCE' },
      });
    });

    it('returns scoped absence without inventing a payload', async () => {
      await runInspect(snapshotPath, ['--record-id', 'O-exac']);
      expect(process.exitCode ?? 0).toBe(0);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
        success: true,
        data: { status: 'not-found', record: null, inspectedTables: ['brain_observations'] },
      });
    });

    it.each([
      '1.5',
      '-1',
      '0',
      'NaN',
      'Infinity',
      '2000suffix',
      '9007199254740992',
    ])('rejects actual numeric flag %s without reading the source', async (raw) => {
      const before = fs.statSync(snapshotPath, { bigint: true });
      await runInspect(snapshotPath, ['--record-id', 'O-exact', '--max-snapshot-bytes', raw]);
      expect(process.exitCode).toBe(ExitCode.VALIDATION_ERROR);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
        success: false,
        error: { codeName: 'E_BACKUP_INSPECT_INVALID_INPUT' },
      });
      expect(fs.statSync(snapshotPath, { bigint: true }).atimeNs).toBe(before.atimeNs);
    });

    it.each([
      'json',
      'human',
      'silent',
      'count',
      'table',
      'id',
    ] as const)('refuses conflicting provenance unsuccessfully in %s output', async (mode) => {
      setFormatContext({
        format: mode === 'human' ? 'human' : 'json',
        source: 'default',
        quiet: false,
      });
      if (mode !== 'json' && mode !== 'human') setOutputMode(mode);
      await runInspect(snapshotPath, [
        '--record-id',
        'O-exact',
        '--expected-project-id',
        'project-A',
      ]);
      expect(process.exitCode).toBe(ExitCode.VALIDATION_ERROR);
      // ADR-086 §2.2 (T16627): only the JSON output keeps its envelope on stdout.
      if (mode !== 'json') expect(stdoutParts).toEqual([]);
      if (mode === 'human' || mode === 'silent')
        expect(stderrParts.join('')).toContain('conflicts');
      else
        expect(JSON.parse((mode === 'json' ? stdoutParts : stderrParts).join(''))).toMatchObject({
          success: false,
          error: { codeName: 'E_BACKUP_INSPECT_PROJECT_MISMATCH' },
        });
    });

    it('rejects snapshot-only flags without an exact identity', async () => {
      await runInspect(snapshotPath, ['--max-payload-bytes', '4096']);
      expect(process.exitCode).toBe(ExitCode.VALIDATION_ERROR);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({
        success: false,
        error: { codeName: 'E_BACKUP_INSPECT_INVALID_INPUT' },
      });
    });
  });

  // -------------------------------------------------------------------------
  // No disk writes
  // -------------------------------------------------------------------------

  describe('zero disk writes', () => {
    it('does not create any new files in tmpDir during inspect', async () => {
      const bundlePath = writeBundleFile(tmpDir);
      const filesBefore = fs.readdirSync(tmpDir);

      await runInspect(bundlePath);

      // The bundle file itself is present; no additional files should appear.
      const filesAfter = fs.readdirSync(tmpDir);
      expect(filesAfter).toEqual(filesBefore);
    });

    it('does not write any files to os.tmpdir() during unencrypted inspect', async () => {
      const bundlePath = writeBundleFile(tmpDir);
      const tmpBefore = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('cleo-inspect-'));

      await runInspect(bundlePath);

      const tmpAfter = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith('cleo-inspect-'));
      expect(tmpAfter.length).toBe(tmpBefore.length);
    });
  });
});
