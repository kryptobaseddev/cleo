#!/usr/bin/env node
/**
 * A plain store in a folder, as a program for knowledge-check.mjs (T16857).
 *
 * It offers all that a program can: saves in place, reads for a reader, earlier states, errors
 * told apart, and a lock that can be held. It is a pattern for other programs, and the control
 * that shows that the checks can be passed. It is not fast: it reads the whole store each time.
 *
 * The folder holds numbered files, one for each save, and together they are the "journal" of
 * knowledge-check.mjs. A save writes its file under another name and renames it, so it is
 * there as a whole or not at all. The lock is a file with the number of the process; the lock
 * of a process that is gone counts for nothing.
 *
 * Usage: see "As a program" in knowledge-check.mjs. --fault <name> breaks it on purpose.
 */
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { BASELINES } from './knowledge-check.mjs';
import { sha256 } from './knowledge-set.mjs';

const CODES = { damaged: 65, absent: 66, unavailable: 69, busy: 75 };
const { journal } = BASELINES;
const fail = (code, message) => Object.assign(new Error(message), { code });

const args = process.argv.slice(2);
const fault = args[0] === '--fault' ? args.splice(0, 2)[1] : null;
const [action, store, ...rest] = args;

/** Where the fault beside keeps what should be in the store. */
const beside = (name) =>
  join(rest[0] && action === 'pack' ? rest[0] : store, '..', '..', `beside-${name.trim()}`);

const partNames = () =>
  readdirSync(store)
    .filter((name) => /^\d{6}\.jsonl$/.test(name))
    .sort();
function load() {
  if (fault === 'names') {
    const parts = readdirSync(store).sort();
    return Buffer.from(parts.map((name) => name.slice(5)).join(''), 'base64url');
  }
  if (fault === 'beside')
    return readFileSync(beside(readFileSync(join(store, '000001.jsonl'), 'utf8')));
  const names = partNames();
  if (names.length === 0) throw fail('damaged', 'damaged: no part is here');
  return Buffer.concat(names.map((name) => readFileSync(join(store, name))));
}

/** Gives a fault time to be seen. */
const pause = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60);

/** Writes a file and waits until it is on the disk. */
function put(path, bytes) {
  const file = openSync(path, 'w');
  writeFileSync(file, bytes);
  fsyncSync(file);
  closeSync(file);
}
function putPart(number, bytes) {
  const path = join(store, `${String(number).padStart(6, '0')}.jsonl`);
  if (fault === 'steps') {
    // Two halves with a pause: whoever looks in between finds one of them.
    put(path, bytes.subarray(0, bytes.length >> 1));
    pause();
  }
  put(`${path}.new`, bytes);
  renameSync(`${path}.new`, path);
}

const isAlive = (pid) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};
/** Takes the lock, or says that the store is busy. */
function lock() {
  const path = join(store, 'lock');
  const mine = join(store, `lock.${process.pid}`);
  writeFileSync(mine, String(process.pid));
  const take = () => {
    try {
      // A link is made with its content, or not at all.
      linkSync(mine, path);
      return true;
    } catch {
      return false;
    }
  };
  try {
    if (take()) return () => rmSync(path, { force: true });
    const owner = Number(readFileSync(path, 'utf8'));
    if (fault !== 'lock' && !isAlive(owner)) {
      // Only one of those who find a dead lock can rename it away.
      renameSync(path, join(store, `lock.dead.${process.pid}`));
      rmSync(join(store, `lock.dead.${process.pid}`));
      if (take()) return () => rmSync(path, { force: true });
    }
  } catch {
    // The lock went away in between. Another try is up to the caller.
  } finally {
    rmSync(mine, { force: true });
  }
  throw fault === 'busy' ? fail('damaged', 'damaged') : fail('busy', 'busy');
}

const writeAll = (folder, files) => {
  for (const file of files) writeFileSync(join(folder, sha256(file)), file);
};
const tell = (read, written) => console.error(JSON.stringify({ read, written }));

const ACTIONS = {
  pack() {
    const files = readdirSync(store)
      .sort()
      .map((name) => readFileSync(join(store, name)));
    const [to] = rest;
    mkdirSync(to);
    const packed = journal.pack(files);
    if (fault === 'names') {
      const text = packed.toString('base64url');
      for (let at = 0; at < text.length; at += 200) {
        const number = String(at / 200).padStart(5, '0');
        writeFileSync(join(to, number + text.slice(at, at + 200)), '');
      }
    } else if (fault === 'beside') {
      const name = sha256(packed);
      writeFileSync(beside(name), packed);
      writeFileSync(join(to, '000001.jsonl'), `${name}\n`);
    } else writeFileSync(join(to, '000001.jsonl'), packed);
  },
  unpack: () => writeAll(rest[0], journal.unpack(load(), {})),
  get() {
    const { record, touched } = journal.get(load(), rest[0]);
    if (record === null) throw fail('absent', 'not here');
    writeFileSync(1, record);
    tell(touched, 0);
  },
  read() {
    const query = JSON.parse(readFileSync(rest[0], 'utf8'));
    let found;
    try {
      found = journal.read(load(), query);
    } catch (error) {
      if (query.reader === 'admin' || fault === 'why') throw fail('damaged', 'damaged');
      throw fail(
        'unavailable',
        error.message === 'not available' ? error.message : 'not available',
      );
    }
    if (found.record === null) throw fail('absent', 'nothing');
    writeFileSync(1, found.record);
    tell(found.touched, 0);
  },
  save() {
    const unlock = lock();
    try {
      if (fault === 'lock') pause();
      const before = load();
      const changes = JSON.parse(readFileSync(join(rest[0], 'changes.json'), 'utf8')).map(
        ({ base, file }) => ({ base, file: readFileSync(join(rest[0], file)) }),
      );
      const { store: after, read, written } = journal.save(before, changes);
      putPart(partNames().length + 1, after.subarray(before.length));
      tell(read, written);
    } finally {
      unlock();
    }
  },
  head: () => console.log(journal.head(load())),
  state: () => writeAll(rest[1], journal.state(load(), rest[0])),
  hold() {
    const unlock = lock();
    console.log('held');
    process.stdin.resume().on('end', unlock);
  },
};

try {
  if (!Object.hasOwn(ACTIONS, action)) throw new Error(`unknown action ${action}`);
  ACTIONS[action]();
} catch (error) {
  console.error(error.message);
  process.exitCode = CODES[error.code] ?? 1;
}
