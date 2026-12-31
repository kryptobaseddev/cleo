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
 *   - Inspect on a bundle made by `cleo backup export`, encrypted or not (T16801).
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

    it('writes nothing to disk while it reads an encrypted bundle (T16795)', async () => {
      const { encryptBundle } = await import('@cleocode/core/internal');
      const bundlePath = path.join(tmpDir, 'test.enc.cleobundle.tar.gz');
      fs.writeFileSync(bundlePath, encryptBundle(buildTarGz(buildManifest()), 'pw'));
      process.env['CLEO_BACKUP_PASSPHRASE'] = 'pw';
      const before = fs.readdirSync(tmpDir);
      // A temp folder that is not there: whoever writes into it fails.
      for (const name of ['TMPDIR', 'TEMP', 'TMP'])
        vi.stubEnv(name, path.join(tmpDir, 'no-temp-folder'));
      try {
        await runInspect(bundlePath);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(stdoutParts.join('\n')).toContain('tasks.db');
      expect(process.exitCode).toBe(0);
      expect(fs.readdirSync(tmpDir)).toEqual(before);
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

  // -------------------------------------------------------------------------
  // Today's bundles, made by `cleo backup export` (T16801)
  // -------------------------------------------------------------------------

  describe('bundle made by cleo backup export', () => {
    /** Export a project with two tasks through the real command. */
    async function exportBundle(encrypt: boolean): Promise<string> {
      const project = path.join(tmpDir, 'demo');
      fs.mkdirSync(path.join(project, '.cleo'), { recursive: true });
      fs.writeFileSync(path.join(project, '.cleo', 'config.json'), '{}');
      const db = new DatabaseSync(path.join(project, '.cleo', 'cleo.db'));
      db.exec(
        "CREATE TABLE tasks_tasks (id TEXT PRIMARY KEY); INSERT INTO tasks_tasks VALUES ('T1'), ('T2')",
      );
      db.close();
      const out = path.join(tmpDir, 'demo.cleobundle.tar.gz');
      vi.stubEnv('CLEO_ROOT', project);
      vi.stubEnv('CLEO_BACKUP_PASSPHRASE', 'pw');
      await runCommand(backupCommand, {
        rawArgs: ['export', 'demo', '--scope', 'project', '--out', out].concat(
          encrypt ? ['--encrypt'] : [],
        ),
      });
      expect(fs.existsSync(out), stderrParts.join('') + stdoutParts.join('')).toBe(true);
      stdoutParts = [];
      process.exitCode = undefined;
      return out;
    }

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each([true, false])('shows scope, sections and counts, encrypted: %s', async (encrypt) => {
      const bundlePath = await exportBundle(encrypt);
      const before = fs.readdirSync(tmpDir);
      // A temp folder that is not there: whoever writes into it fails.
      for (const name of ['TMPDIR', 'TEMP', 'TMP'])
        vi.stubEnv(name, path.join(tmpDir, 'no-temp-folder'));

      await runInspect(bundlePath);

      const out = stdoutParts.join('');
      expect(out).toMatch(/Scope: +project/);
      expect(out).toMatch(new RegExp(`Encrypted: +${encrypt ? 'yes' : 'no'}`));
      expect(out).toContain('Project demo');
      expect(out).toMatch(/cleo\.db .*tasks_tasks: 2/);
      expect(out).toContain('Files: 1 (2 B)');
      expect(out).toContain('[OK]');
      expect(process.exitCode).toBe(0);
      expect(fs.readdirSync(tmpDir)).toEqual(before);
    });

    it('answers a manifest without its sections with an error, not a crash', async () => {
      const bundlePath = path.join(tmpDir, 'broken.cleobundle.tar.gz');
      const manifest = buildManifest({ format: 'cleo-portable-bundle' });
      fs.writeFileSync(bundlePath, buildTarGz(manifest));
      setFormatContext({ format: 'json', source: 'default', quiet: false });

      await runInspect(bundlePath);

      expect(process.exitCode).toBe(71);
      expect(JSON.parse(stdoutParts.join(''))).toMatchObject({ error: { code: 71 } });
    });

    it('goes by the file, not by the manifest, and prints no terminal control', async () => {
      const bundlePath = path.join(tmpDir, 'foreign.cleobundle.tar.gz');
      const manifest = buildManifest({
        format: 'cleo-portable-bundle',
        global: null,
        projects: [
          { name: 'x\u001b[2J\nForged: line', originalRoot: '/p', databases: [], files: [] },
        ],
        skippedProjects: [],
      });
      manifest['backup'] = { scope: 'project', encrypted: true };
      fs.writeFileSync(bundlePath, buildTarGz(manifest));

      await runInspect(bundlePath);

      const out = stdoutParts.join('');
      expect(process.exitCode).toBe(0);
      expect(out).toMatch(/Encrypted: +no/);
      expect(out).toContain('Project x Forged: line (/p)');
      expect(out).not.toContain('\u001b');
    });

    it.each([
      ['a wrong passphrase', 'wrong', (_file: string) => {}],
      [
        'one changed byte at the end of the bundle',
        'pw',
        (file: string) => {
          const bytes = fs.readFileSync(file);
          // The last byte before the 16-byte tag: far behind the manifest.
          const at = bytes.length - 17;
          bytes[at] = (bytes[at] ?? 0) ^ 1;
          fs.writeFileSync(file, bytes);
        },
      ],
    ])('refuses %s and shows nothing of the content', async (_name, passphrase, change) => {
      const bundlePath = await exportBundle(true);
      change(bundlePath);
      vi.stubEnv('CLEO_BACKUP_PASSPHRASE', passphrase);
      setFormatContext({ format: 'json', source: 'default', quiet: false });

      await runInspect(bundlePath);

      expect(process.exitCode).toBe(70);
      const out = stdoutParts.join('');
      expect(JSON.parse(out)).toMatchObject({ success: false, error: { code: 70 } });
      expect(out).toContain('authentication failed');
      expect(out).not.toContain('tasks_tasks');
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
