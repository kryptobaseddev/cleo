---
id: cloud-snapshot-streams
tasks: [T14977]
kind: fix
summary: "cloud push, pull, restore and verify stream the snapshot, so a store over 2 GiB backs up (ERR_FS_FILE_TOO_LARGE)"
---

`cleo cloud push` read the whole snapshot bundle into memory before encrypting
and uploading it, and pull, restore and verify downloaded and decrypted the
whole bundle in memory. Node refuses to read a file over 2 GiB into one buffer,
so a project whose bundle passed 2 GiB (a 3 GiB `cleo.db`) failed with
`ERR_FS_FILE_TOO_LARGE` and could not back up or restore.

The push now seals the bundle file to a sibling file chunk by chunk, hashing as
it goes, and uploads that file as a stream with an explicit Content-Length.
Pull, restore and verify download, hash and decrypt the snapshot chunk by chunk
into a file (verify discards it). The ciphertext is byte-for-byte the format
earlier versions wrote, so old and new clients read each other's snapshots.
The checks are unchanged and run in the same order: size, then hash, then the
AEAD tag. On any failure the partly written bundle is removed, so no
unauthenticated plaintext is left behind. Memory now stays bounded by a few
chunks, whatever the store size; a single snapshot blob is still capped at the
server's 5 GiB.

A snapshot transfer no longer fails merely for being slow: the 10-minute limit
on the whole upload or download is now an idle timeout (2 minutes with no bytes
moving) under a 12-hour hard ceiling, so a multi-GiB snapshot on a slow uplink
finishes while a stalled connection still fails promptly. A blob sent from memory (a journal
segment of up to 256 MiB) reports no progress while it uploads, so it keeps a
size-aware total instead: at least the old 10 minutes, more for a large blob
(64 KiB/s), so a slow link still finishes it.
