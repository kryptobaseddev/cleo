/**
 * Offline task handoff. One Zstandard frame per distinct head, then a compressed
 * directory in an RFC 8878 skippable frame. No project paths, executable code
 * loading, implicit extraction or calls into the active store while reading.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants, copyFile, type FileHandle, link, open, unlink } from 'node:fs/promises';
import { constants as codec, zstdDecompressSync } from 'node:zlib';
import { z } from 'zod';
import { createAttachmentStore } from '../store/attachment-store.js';
import { loadNodeSqliteDrizzle } from '../store/drizzle-node-sqlite.js';
import { openCleoDbSnapshot } from '../store/open-cleo-db.js';
import { getDbPath } from '../store/sqlite.js';
import { textAttachmentMime } from './docs-fts.js';
import { namedTextDoc } from './lineage.js';

const MiB = 1024 * 1024;
const frameLimit = 16 * MiB;
const totalLimit = 512 * MiB;
const magic = Buffer.from('CLEODOC1');
const trailer = 4 + 32 + magic.length;
const skip = 0x184d2a50;
const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest();
const directory = z.object({
  task: z.string().regex(/^T\d+$/),
  entries: z
    .array(
      z.object({
        slug: z.string().min(1).max(256),
        version: z.string().max(256).nullable(),
        mime: z.string().max(256),
        sha256: z.string().regex(/^[a-f0-9]{64}$/),
        size: z.int().min(0).max(frameLimit),
        offset: z.int().min(0).max(totalLimit),
        length: z
          .int()
          .positive()
          .max(frameLimit + MiB),
        filter: z.string().min(4).max(22000).base64(),
      }),
    )
    .min(1)
    .max(4096),
});
type Entry = z.infer<typeof directory>['entries'][number];

function requirePack(ok: boolean, message = 'Damaged or unsupported Docs pack'): asserts ok {
  if (!ok) throw new Error(message);
}

// A missing byte trigram proves absence. Collisions only cost an extra frame read.
// Short queries deliberately scan, and every reported hit is checked against the bytes.
function trigrams(bytes: Buffer, bits: Buffer, fill: boolean) {
  for (let i = 2; i < bytes.length; i++) {
    const key = bytes.readUIntBE(i - 2, 3);
    const position = Math.floor(
      ((Math.imul(key, 0x9e3779b1) >>> 0) / 0x100000000) * bits.length * 8,
    );
    const mask = 1 << (position & 7);
    if (fill) bits[position >>> 3] |= mask;
    else if (!(bits[position >>> 3] & mask)) return false;
  }
  return true;
}

function inflate(frame: Buffer, limit: number) {
  return zstdDecompressSync(frame, {
    maxOutputLength: Math.max(1, limit),
    params: { [codec.ZSTD_d_windowLogMax]: 24 },
  });
}

/** Export current, named task text to a private new file. Never overwrite an existing destination. */
export async function writeTaskPack(root: string, task: string, path: string) {
  requirePack(/^T\d+$/.test(task), 'Select one task with --for T123');
  const { zstdCompressBytes } = await import('llmtxt');
  const entries: Entry[] = [];
  const frames = new Map<string, Entry>();
  const temporary = path + '.' + randomUUID() + '.part';
  const output = await open(temporary, 'wx', 0o600);
  let position = 0;
  let sourceBytes = 0;
  try {
    const snapshot = openCleoDbSnapshot(getDbPath(root), { readOnly: true, applyPragmas: false });
    try {
      snapshot.db.exec('BEGIN');
      const db = loadNodeSqliteDrizzle()({ client: snapshot.db });
      const rows = await createAttachmentStore().listAllInProject(root, { ownerId: task }, db);
      for (const row of rows) {
        if (row.ownerType !== 'task' || !row.slug || row.lifecycleStatus === 'superseded') continue;
        if (!textAttachmentMime(JSON.stringify(row.metadata.attachment))) continue;
        const doc = await namedTextDoc(root, row.slug, db);
        if (!doc || doc.ref.ownRow.id !== row.metadata.id)
          throw new Error('Cannot verify current task document: ' + row.slug);
        const { ref, bytes } = doc;
        const mime = textAttachmentMime(ref.row.attachmentJson);
        if (!mime || bytes.includes(0)) throw new Error('Invalid text: ' + row.slug);
        sourceBytes += bytes.length;
        requirePack(
          bytes.length <= frameLimit && sourceBytes <= totalLimit && entries.length < 4096,
          'Pack limit is 4096 documents, 16 MiB per document and 512 MiB total',
        );
        utf8.decode(bytes);
        requirePack(digest(bytes).toString('hex') === ref.sha256, 'Document hash mismatch');
        const identity = { slug: row.slug, version: ref.headVersionUid, mime };
        const prior = frames.get(ref.sha256);
        if (prior) {
          entries.push({ ...prior, ...identity });
          continue;
        }
        const frame = zstdCompressBytes(bytes);
        const bits = Buffer.alloc(Math.min(4096, Math.max(16, Math.ceil(bytes.length / 12))));
        trigrams(bytes, bits, true);
        const entry = {
          ...identity,
          sha256: ref.sha256,
          size: bytes.length,
          offset: position,
          length: frame.length,
          filter: bits.toString('base64'),
        };
        await output.writeFile(frame);
        entries.push(entry);
        frames.set(ref.sha256, entry);
        position += frame.length;
      }
    } finally {
      snapshot.close();
    }
    requirePack(entries.length > 0, 'No named current text documents on ' + task);
    const index = Buffer.from(JSON.stringify(directory.parse({ task, entries })));
    requirePack(index.length <= frameLimit, 'Pack directory too large');
    const packed = zstdCompressBytes(index);
    const header = Buffer.alloc(8);
    header.writeUInt32LE(skip);
    header.writeUInt32LE(packed.length + trailer, 4);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(packed.length);
    const suffix = Buffer.concat([header, packed, length, digest(packed), magic]);
    requirePack(position + suffix.length <= totalLimit, 'Pack too large');
    await output.writeFile(suffix);
    await output.sync();
    await output.close();
    try {
      await link(temporary, path);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Match backup publication on filesystems without hard links. Never replace the target.
      // @sync-invariant none:local-only only retry unavailable hard links on the private export destination
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EXDEV' && code !== 'ENOSYS')
        throw err;
      await copyFile(temporary, path, constants.COPYFILE_EXCL);
    }
    return {
      task,
      path,
      documents: entries.length,
      frames: frames.size,
      sourceBytes,
      packedBytes: position + suffix.length,
      indexBytes: suffix.length,
    };
  } finally {
    await output.close();
    await unlink(temporary);
  }
}

async function readAt(file: FileHandle, position: number, length: number) {
  requirePack(position >= 0 && length > 0 && length <= frameLimit + MiB + 8);
  const bytes = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const result = await file.read(bytes, done, length - done, position + done);
    requirePack(result.bytesRead > 0);
    done += result.bytesRead;
  }
  return bytes;
}

/** List the directory, fetch a verified UTF-8 head or search for an exact, case-sensitive substring. */
export async function readTaskPack(path: string, task: string, slug?: string, query?: string) {
  requirePack(
    !(slug !== undefined && query !== undefined) && slug !== '' && query !== '',
    'Choose a nonempty --slug or --query, or omit both to list the pack',
  );
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    requirePack(stat.isFile() && stat.size <= totalLimit);
    const footer = await readAt(file, stat.size - trailer, trailer);
    requirePack(footer.subarray(36).equals(magic));
    const length = footer.readUInt32LE();
    const end = stat.size - trailer - length - 8;
    const index = await readAt(file, end, length + 8);
    requirePack(index.readUInt32LE() === skip && index.readUInt32LE(4) === length + trailer);
    const packed = index.subarray(8);
    requirePack(digest(packed).equals(footer.subarray(4, 36)));
    const parsed = directory.parse(JSON.parse(utf8.decode(inflate(packed, frameLimit))));
    requirePack(parsed.task === task, 'Task does not match the pack');
    const needle = query === undefined ? undefined : Buffer.from(query);
    const hits = [];
    let decoded = 0;
    let total = 0;
    const names = new Set<string>();
    for (const entry of parsed.entries) {
      const { offset, length, filter, ...meta } = entry;
      total += meta.size;
      requirePack(total <= totalLimit && offset + length <= end && !names.has(meta.slug));
      names.add(meta.slug);
      if (slug !== undefined && slug !== meta.slug) continue;
      if (needle && !trigrams(needle, Buffer.from(filter, 'base64'), false)) continue;
      if (slug === undefined && !needle) {
        hits.push(meta);
        continue;
      }
      const bytes = inflate(await readAt(file, offset, length), meta.size);
      decoded++;
      requirePack(bytes.length === meta.size && digest(bytes).toString('hex') === meta.sha256);
      if (!needle) hits.push({ ...meta, content: utf8.decode(bytes) });
      else if (bytes.includes(needle)) hits.push(meta);
    }
    requirePack(slug === undefined || hits.length === 1, 'No matching document in pack');
    return { task, decoded, hits };
  } finally {
    await file.close();
  }
}
