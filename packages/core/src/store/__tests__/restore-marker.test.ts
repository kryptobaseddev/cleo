/**
 * The restore-in-progress marker (T13258): while another live process holds
 * `<cleo.db>.restoring`, every store open refuses; the holder itself, a stale
 * marker (its process is gone) and a marker that clears in time do not block.
 *
 * @task T13258
 */

import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openCleoDbSnapshot } from '../open-cleo-db.js';
import {
  assertStoreNotRestoring,
  openUnlessRestoring,
  RESTORE_MARKER_MAX_AGE_MS,
  RESTORE_MARKER_SUFFIX,
  repairFileHash,
  writeRestoreMarker,
  writeStoreRestoreIntentMarker,
} from '../restore-marker.js';
import { openNativeDatabase } from '../sqlite-native.js';

let dir: string;
let db: string;

/** A marker as another process would write it. */
function markerOf(
  pid: number,
  extra: { host?: string; deviceId?: string; startedAt?: string } = {},
): void {
  writeFileSync(
    db + RESTORE_MARKER_SUFFIX,
    JSON.stringify({
      pid,
      host: extra.host ?? hostname(),
      ...(extra.deviceId ? { deviceId: extra.deviceId } : {}),
      startedAt: extra.startedAt ?? new Date().toISOString(),
      kind: 'restore',
    }),
  );
}

/** A pid that existed and is gone. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
  return Number(r.stdout.toString());
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'cleo-restore-marker-'));
  db = join(dir, 'cleo.db');
  vi.stubEnv('CLEO_RESTORE_WAIT_MS', '50');
  // The device id file lives under CLEO_HOME: never the real one.
  vi.stubEnv('CLEO_HOME', join(dir, 'home'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('restore-in-progress marker (T13258)', () => {
  it('no marker: nothing blocks', () => {
    expect(() => assertStoreNotRestoring(db)).not.toThrow();
  });

  it('another live process holds it: the guard and the store openers refuse', () => {
    markerOf(process.ppid);
    expect(() => assertStoreNotRestoring(db)).toThrow(/E_STORE_RESTORING/);
    expect(() => openNativeDatabase(db)).toThrow(/E_STORE_RESTORING/);
    expect(() => openCleoDbSnapshot(db)).toThrow(/E_STORE_RESTORING/);
    // Nothing was created beside the store.
    expect(existsSync(db)).toBe(false);
    expect(existsSync(`${db}-wal`)).toBe(false);
  });

  it('this process holds it (the restorer itself): allowed', () => {
    const release = writeRestoreMarker(db, 'restore');
    expect(() => assertStoreNotRestoring(db)).not.toThrow();
    release();
    expect(existsSync(db + RESTORE_MARKER_SUFFIX)).toBe(false);
  });

  it('a stale marker (its process is gone) is ignored, and a new restore replaces it', () => {
    markerOf(deadPid());
    expect(() => assertStoreNotRestoring(db)).not.toThrow();
    const release = writeRestoreMarker(db, 'vault');
    release();
  });

  it('a second restore refuses while a live one holds the marker', () => {
    markerOf(process.ppid);
    expect(() => writeRestoreMarker(db, 'restore')).toThrow(/E_STORE_RESTORING/);
  });

  it('an unreadable marker blocks', () => {
    writeFileSync(db + RESTORE_MARKER_SUFFIX, '{not json');
    expect(() => assertStoreNotRestoring(db)).toThrow(/E_STORE_RESTORING/);
  });

  it('an unreadable marker that nobody finished is ignored: its writer was killed', () => {
    const file = db + RESTORE_MARKER_SUFFIX;
    writeFileSync(file, '');
    expect(() => assertStoreNotRestoring(db)).toThrow(/E_STORE_RESTORING/);
    const past = new Date(Date.now() - 11_000);
    utimesSync(file, past, past);
    expect(() => assertStoreNotRestoring(db)).not.toThrow();
    writeRestoreMarker(db, 'restore')();
    expect(existsSync(file)).toBe(false);
  });

  describe('a restore killed inside its swap', () => {
    let aside: string;
    let said: string;

    beforeEach(() => {
      writeFileSync(db, 'live');
      aside = `${db}.restore-1-a.live-wal`;
      writeFileSync(aside, 'commits');
      writeFileSync(join(dir, 'restored'), 'restored');
      writeStoreRestoreIntentMarker({
        version: 1,
        target: db,
        state: 'prepared',
        intent: null,
        previous: null,
        mainSha256: repairFileHash(join(dir, 'restored')),
        previousMainSha256: repairFileHash(db),
        previousWalSha256: repairFileHash(aside),
      });
      markerOf(deadPid());
      said = '';
      vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
        said += String(text);
        return true;
      });
    });
    afterEach(() => vi.restoreAllMocks());

    it.each([
      ['open', () => assertStoreNotRestoring(db)],
      ['restore', () => writeRestoreMarker(db, 'restore')()],
    ])('before the rename: the next %s puts the WAL back and names it', (_name, next) => {
      writeFileSync(`${db}-wal`, ''); // as a read-only open leaves it
      next();
      expect(readFileSync(`${db}-wal`, 'utf8')).toBe('commits');
      expect(existsSync(aside)).toBe(false);
      expect(said).toContain(aside);
    });

    it('in a project that was copied or is opened through a link: the hashes decide', () => {
      const intent = `${db}.restore.intent.json`;
      writeFileSync(intent, readFileSync(intent, 'utf8').replaceAll(dir, '/elsewhere'));
      assertStoreNotRestoring(db);
      expect(readFileSync(`${db}-wal`, 'utf8')).toBe('commits');
    });

    it('after the rename: the WAL of the replaced store never goes back, and is named once', () => {
      writeFileSync(db, 'restored');
      assertStoreNotRestoring(db);
      expect(existsSync(`${db}-wal`)).toBe(false);
      const file = aside.replace('.live-', '.replaced-');
      expect(readFileSync(file, 'utf8')).toBe('commits');
      expect(said).toContain(file);
      said = '';
      assertStoreNotRestoring(db);
      expect(said).toBe('');
    });

    it.each([
      ['a foreign WAL, or one of an earlier restore', () => writeFileSync(aside, 'planted')],
      ['a store that changed since', () => writeFileSync(db, 'newer')],
      ['a WAL written since', () => writeFileSync(`${db}-wal`, 'newer')],
      ['no intent', () => rmSync(`${db}.restore.intent.json`)],
    ])('%s: refused, naming the file, and nothing is touched', (_name, change) => {
      change();
      const files = () =>
        [db, `${db}-wal`, aside].map((f) => (existsSync(f) ? readFileSync(f, 'utf8') : null));
      const before = files();
      expect(() => assertStoreNotRestoring(db)).toThrow(
        `left ${aside} aside: it is not known whether it belongs to this store`,
      );
      expect(files()).toEqual(before);
    });

    it('an older WAL left by a removed marker never goes onto the store of a later restore', () => {
      const old = `${db}.restore-0-a.live-wal`;
      writeFileSync(old, 'old commits');
      expect(() => assertStoreNotRestoring(db)).toThrow(old);
      expect(readFileSync(old, 'utf8')).toBe('old commits');
      rmSync(old);
      assertStoreNotRestoring(db);
      expect(readFileSync(`${db}-wal`, 'utf8')).toBe('commits');
    });

    it('while its process lives, however old the marker: refused, naming the file', () => {
      const old = new Date(Date.now() - RESTORE_MARKER_MAX_AGE_MS - 1_000).toISOString();
      markerOf(process.ppid, { startedAt: old });
      expect(() => assertStoreNotRestoring(db)).toThrow(aside);
      expect(readFileSync(aside, 'utf8')).toBe('commits');
    });

    it('the advice to remove the marker says first what to do with the WAL', () => {
      markerOf(process.ppid);
      expect(() => assertStoreNotRestoring(db)).toThrow(
        expect.objectContaining({
          fix: expect.stringContaining(
            `put it back: mv '${aside}' '${db}-wal'. Then remove ${db}${RESTORE_MARKER_SUFFIX}`,
          ),
        }),
      );
    });
  });

  it('a marker cleared while the open waits lets it through', () => {
    markerOf(process.ppid);
    // Another process clears it while this thread is blocked in the wait.
    const clearer = spawn(process.execPath, [
      '-e',
      `setTimeout(() => require('node:fs').rmSync(${JSON.stringify(db + RESTORE_MARKER_SUFFIX)}, { force: true }), 300)`,
    ]);
    try {
      expect(() => assertStoreNotRestoring(db, 10_000)).not.toThrow();
    } finally {
      clearer.kill();
    }
  });

  it('a dead holder on this machine is stale even when the hostname changed (device id; LOW-2)', () => {
    mkdirSync(join(dir, 'home'), { recursive: true });
    writeFileSync(join(dir, 'home', 'device-id'), 'this-device\n');
    markerOf(deadPid(), { host: 'renamed-by-dhcp.local', deviceId: 'this-device' });
    expect(() => assertStoreNotRestoring(db)).not.toThrow();
  });

  it('an open that meets a marker never writes: no device id is minted (read-only lookup)', () => {
    markerOf(process.ppid, { deviceId: 'some-device' });
    // No device-id file here: the hostname decides, and nothing is created.
    expect(() => assertStoreNotRestoring(db)).toThrow(/E_STORE_RESTORING/);
    expect(existsSync(join(dir, 'home', 'device-id'))).toBe(false);
    rmSync(db + RESTORE_MARKER_SUFFIX, { force: true });
    const release = writeRestoreMarker(db, 'restore');
    release();
    expect(existsSync(join(dir, 'home', 'device-id'))).toBe(false);
  });

  it('another machine: a fresh marker blocks; one older than the max age is stale', () => {
    markerOf(1, { host: 'elsewhere', deviceId: 'another-device' });
    expect(() => assertStoreNotRestoring(db)).toThrow(/E_STORE_RESTORING/);
    const old = new Date(Date.now() - RESTORE_MARKER_MAX_AGE_MS - 1000).toISOString();
    markerOf(1, { host: 'elsewhere', deviceId: 'another-device', startedAt: old });
    expect(() => assertStoreNotRestoring(db)).not.toThrow();
  });

  it('a marker written between the check and the open closes the handle and waits (LOW-3)', () => {
    let closes = 0;
    let opens = 0;
    expect(() =>
      openUnlessRestoring(db, () => {
        opens++;
        // The restore starts while this open is in flight.
        if (opens === 1) markerOf(process.ppid);
        return { close: () => closes++ };
      }),
    ).toThrow(/E_STORE_RESTORING/);
    expect(opens).toBe(1);
    expect(closes).toBe(1);
  });
});
