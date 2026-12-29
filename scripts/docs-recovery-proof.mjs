// T16415. The private commands run on an isolated, offline copy only. No live-store mode.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sandboxEnvironment, waitForSandboxProcesses } from './lib/sandbox-env.mjs';

process.umask(0o077);
const [mode, workspace, mediaPath, receiptPath] = process.argv.slice(2);
const synthetic = mode === '--synthetic' || mode === '--fixture';
const cli = realpathSync(
  synthetic
    ? join(import.meta.dirname, '../packages/cleo/dist/cli/index.js')
    : process.env.CLEO_PROOF_CLI,
);
const load = (path) =>
  import(pathToFileURL(createRequire(cli).resolve('@cleocode/core/' + path + '.js')).href);
const digest = (value) => hash('sha256', value);
function check(ok, step) {
  if (!ok) throw new Error(step);
}
function summarize(rows) {
  const hashes = rows.map((row) => digest(JSON.stringify(row))).sort();
  return { count: hashes.length, sha256: digest(JSON.stringify(hashes)) };
}

function compareEvidence(actual, source) {
  for (const name of Object.keys(source)) {
    progress = 'compare restored ' + name;
    assert.deepEqual(actual[name], source[name]);
  }
  assert.deepEqual(Object.keys(actual).sort(), Object.keys(source).sort());
}
let progress = 'initialize private workspace';
function invoke(env, ...args) {
  progress = 'run ' + args.slice(0, 2).join(' ');
  const reply = JSON.parse(
    execFileSync(process.execPath, [cli, ...args, '--json'], {
      env,
      cwd: env.CLEO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 8 * 1024 * 1024,
    }),
  );
  check(reply.success, 'CLI refused ' + args.slice(0, 2).join(' '));
  return reply.data;
}

// Independent list: a backup that omits a source must not also remove it from this check.
const logs = [
  'docs-versioning.jsonl',
  'docs-audit.jsonl',
  'docs-publications-prune.jsonl',
  'docs-doctor-repairs.jsonl',
  'docs-new-because.jsonl',
];

function historyEvidence(dir, verifyBody) {
  const history = {};
  for (const name of logs) {
    const path = join(dir, 'audit', name);
    if (!lstatSync(path, { throwIfNoEntry: false })) {
      history[name] = null;
      continue;
    }
    const bytes = readFileSync(path);
    const lines = bytes.toString('utf8').split('\n');
    if (lines.at(-1) === '') lines.pop();
    history[name] = { lines: lines.length, sha256: digest(bytes) };
    if (name === logs[0] || name === logs[1]) {
      for (const line of lines) {
        if (!line.trim()) continue;
        const entry = JSON.parse(line);
        for (const event of [entry, ...(entry.revisions ?? [])]) {
          for (const sha of [event.sha256, event.previousSha256]) {
            if (sha != null) verifyBody(sha);
          }
        }
      }
    }
  }
  const files = [];
  const walk = (path, prefix) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      const label = prefix + entry.name;
      if (entry.isDirectory()) walk(child, label + '/');
      else {
        check(entry.isFile(), 'Unexpected history entry');
        const bytes = readFileSync(child);
        const sha = digest(bytes);
        if (/^[a-f0-9]{64}$/.test(entry.name)) check(sha === entry.name, 'Damaged undo body');
        files.push([label, bytes.length, sha]);
      }
    }
  };
  const undo = join(dir, 'modernize');
  if (lstatSync(undo, { throwIfNoEntry: false })) walk(undo, '');
  history.modernize = summarize(files);
  return history;
}

async function manifestEvidence(dir, verifyBody) {
  const path = join(dir, 'blobs', 'manifest.db');
  if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  const { openCleoDbSnapshot } = await load('store/open-cleo-db');
  const snapshot = openCleoDbSnapshot(path, { readOnly: true, applyPragmas: false });
  try {
    const rows = snapshot.db.prepare('SELECT * FROM blob_attachments').all();
    for (const row of rows) verifyBody(row.hash, row.size);
    return summarize(rows);
  } finally {
    snapshot.close();
  }
}

async function fixtureBlobs(env, callback) {
  const { CleoBlobStore } = await load('store/llmtxt-blob-adapter');
  const store = new CleoBlobStore({ projectRoot: env.CLEO_ROOT });
  await store.open();
  try {
    await callback(store);
  } finally {
    await store.close();
  }
}

// Each worker opens an independent SDK read snapshot in its own home.
async function evidence(env) {
  progress = 'open evidence snapshot';
  const { getDbPath } = await load('store/sqlite');
  const { openCleoDbSnapshot } = await load('store/open-cleo-db');
  const { loadNodeSqliteDrizzle } = await load('store/drizzle-node-sqlite');
  const { readVerifiedBlobBytes } = await load('store/blob-keep');
  const tables = {};
  for (const name of [
    'cleo-project/docs',
    'cleo-project/conduit',
    'cleo-project/audit',
    'memory-schema',
    'attachments',
  ]) {
    Object.assign(tables, await load('store/schema/' + name));
  }
  const file = getDbPath(env.CLEO_ROOT);
  check(dirname(realpathSync(file)) === env.CLEO_DIR, 'Unexpected store location');
  const view = openCleoDbSnapshot(file, { readOnly: true, applyPragmas: false });
  const verified = new Map();
  const result = {};
  try {
    view.db.exec('BEGIN');
    const db = loadNodeSqliteDrizzle()({ client: view.db });
    const versions = new Map();
    const identities = new Set();
    const heads = new Set();
    const parents = [];
    const missingBodies = new Set();
    const verifyBody = (sha, size) => {
      if (!verified.has(sha) && !missingBodies.has(sha)) {
        const bytes =
          typeof sha === 'string' &&
          /^[a-f0-9]{64}$/.test(sha) &&
          readVerifiedBlobBytes(env.CLEO_DIR, sha);
        if (!bytes || digest(bytes) !== sha) missingBodies.add(sha);
        else verified.set(sha, bytes.length);
      }
      if (size !== undefined && verified.get(sha) !== size) missingBodies.add(sha);
    };
    const names = new Set();
    const registrySlugs = new Set();
    let invalidHeads = 0;
    let brokenReferences = 0;
    for (const name of [
      'docsAttachments',
      'docsAttachmentRefs',
      'docsManifestEntries',
      'docsPipelineManifest',
      'docsPublications',
      'docsWikilinks',
      'conduitDocMigrationLedger',
      'conduitAttachments',
      'conduitAttachmentVersions',
      'conduitDocHeads',
      'conduitDocSlugAliases',
      'conduitAttachmentApprovals',
      'conduitAttachmentContributors',
      'sectionCrdtStates',
      'brainDecisions',
      'tasksArchitectureDecisions',
      'tasksAdrTaskLinks',
      'tasksAdrRelations',
      'decisionAdrLinks',
      'brainMemoryLinks',
      'brainPageEdges',
    ]) {
      progress = 'compare ' + name;
      check(tables[name], 'Missing SDK table ' + name);
      const hashes = [];
      for (let offset = 0; ; offset += 128) {
        const page = db.select().from(tables[name]).limit(128).offset(offset).all();
        for (const row of page) {
          hashes.push(digest(JSON.stringify(row)));
          const sha =
            name === 'docsAttachments'
              ? row.sha256
              : name === 'conduitAttachmentVersions'
                ? row.contentHash
                : null;
          if (name === 'docsAttachments' && row.slug) registrySlugs.add(row.slug);
          if (sha !== null) verifyBody(sha);
          if (name === 'conduitAttachments') {
            names.add(row.slug);
            if (!row.uid || identities.has(row.uid)) invalidHeads++;
            else identities.add(row.uid);
          }
          if (name === 'conduitAttachmentVersions') {
            if (!row.uid || versions.has(row.uid) || !identities.has(row.attachmentUid))
              brokenReferences++;
            versions.set(row.uid, row.attachmentUid);
            if (row.parentVersionUid) parents.push([row.parentVersionUid, row.attachmentUid]);
          }
          if (name === 'conduitDocHeads') {
            if (
              !identities.has(row.attachmentUid) ||
              versions.get(row.headVersionUid) !== row.attachmentUid
            )
              brokenReferences++;
            else heads.add(row.attachmentUid);
          }
          if (name === 'conduitDocSlugAliases') {
            names.add(row.slug);
            if (!identities.has(row.docUid)) brokenReferences++;
          }
          if (
            name === 'conduitAttachmentApprovals' &&
            versions.get(row.versionUid) !== row.attachmentUid
          )
            brokenReferences++;
        }
        if (page.length < 128) break;
      }
      result[name] = { count: hashes.length, sha256: digest(JSON.stringify(hashes.sort())) };
    }
    progress = 'verify external blob manifest and bodies';
    result.blobManifest = await manifestEvidence(env.CLEO_DIR, verifyBody);
    progress = 'verify pre-adoption histories and undo files';
    result.history = historyEvidence(env.CLEO_DIR, verifyBody);
    progress = 'verify all document heads, references and bodies';
    for (const [version, doc] of parents) if (versions.get(version) !== doc) brokenReferences++;
    const missingHeads =
      invalidHeads +
      identities.size -
      heads.size +
      [...registrySlugs].filter((slug) => !names.has(slug)).length;
    process.stderr.write(
      JSON.stringify({ missingBodies: missingBodies.size, missingHeads, brokenReferences }) + '\n',
    );
    check(
      verified.size && versions.size && !missingBodies.size && !missingHeads && !brokenReferences,
      'Empty or incomplete history',
    );
    result.bodies = summarize([...verified]);
    result.overCloudLimit = [...verified.values()].filter((n) => n > 64 * 1024 * 1024).length;
    result.bytes = [...verified.values()].reduce((sum, n) => sum + n, 0);
    return result;
  } finally {
    view.close();
  }
}

async function seed(env) {
  const root = env.CLEO_ROOT;
  writeFileSync(
    join(env.CLEO_DIR, 'project-info.json'),
    JSON.stringify({ projectId: 'orchard', projectHash: 'orchard', name: 'orchard' }),
    { flag: 'wx' },
  );
  const page = '<!doctype html>\r\n<title>Harvest</title><button>Count</button>';
  const guide = '\uFEFF# Ripeness\r\n\r\nPear harvest starts at dawn. 早上 🍐\r\n';
  const revision = guide + '\r\n[[bin-counter]]\r\nHumidity stays below 86%.';
  const previous = '# Previous guide\n\nSee [[pear-guide]].\n';
  const add = (slug, body, ext) => {
    const path = join(root, slug + ext);
    writeFileSync(path, body, { flag: 'wx' });
    const data = invoke(env, 'docs', 'add', 'T100', path, '--type', 'note', '--slug', slug);
    assert.equal(data.sha256, digest(body));
    return data;
  };
  add('bin-counter', page, '.html');
  const first = add('pear-guide', guide, '.md');
  add('obsolete-guide', previous, '.md');
  const { getDb, closeDb } = await load('store/sqlite');
  const { renameDocSlug, resolveDocRef } = await load('docs/slug-rename');
  const { recordConduitAttachmentApproval } = await load('store/conduit-doc-history');
  const { updateDocBySlug } = await load('docs/docs-update');
  const { supersedeDoc } = await load('docs/supersede');
  const { recordPublication } = await load('docs/docs-ops');
  await getDb(root);
  try {
    const ref = await resolveDocRef(root, 'pear-guide');
    check(ref?.docUid && ref.headVersionUid === first.headVersionUid, 'Initial identity missing');
    await recordConduitAttachmentApproval(root, {
      attachmentUid: ref.docUid,
      versionUid: ref.headVersionUid,
      versionReviewed: 1,
      reviewerAgentId: 'fixture-reviewer',
    });
    await renameDocSlug(root, {
      oldSlug: 'pear-guide',
      newSlug: 'field-guide',
      reason: 'fixture alias',
      authorAgentId: 'fixture',
    });
    const edit = await updateDocBySlug(root, {
      slug: 'field-guide',
      content: revision,
      attachedBy: 'fixture',
    });
    check(edit.ok && edit.result.sha256 === digest(revision), 'Revision mismatch');
    await supersedeDoc(root, {
      oldSlug: 'obsolete-guide',
      newSlug: 'field-guide',
      reason: 'fixture',
    });
    await recordPublication({
      ownerId: 'T100',
      blobName: 'bin-counter',
      publishedPath: 'example.html',
      lastBlobSha: digest(page),
      projectRoot: root,
    });
  } finally {
    closeDb();
  }
  const extra = 'Only in the external blob manifest.\n';
  await fixtureBlobs(env, async (store) => {
    const entry = await store.attach('T100', 'orphaned-guide', Buffer.from(extra), 'text/markdown');
    assert.equal(entry.sha256, digest(extra));
  });
  const original = 'Earlier text kept only for undo.\r\n';
  const undo = join(env.CLEO_DIR, 'modernize');
  mkdirSync(join(undo, 'run'), { recursive: true });
  writeFileSync(join(undo, 'run', digest(original)), original, { flag: 'wx' });
  writeFileSync(join(undo, 'run.ops.jsonl'), JSON.stringify({ body: digest(original) }) + '\n', {
    flag: 'wx',
  });
  writeFileSync(join(undo, 'run.json'), '{}', { flag: 'wx' });
  for (const name of logs.slice(2))
    writeFileSync(join(env.CLEO_DIR, 'audit', name), '{}\n', { flag: 'wx' });
  return [guide, revision, page, previous, extra].map((body) => [
    digest(body),
    Buffer.byteLength(body),
  ]);
}

// Do not follow links from a restored tree into the machine's other projects.
function rejectLinks(dir) {
  check(realpathSync(dir) === dir, 'Use a private, physical directory');
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    check(entry.isDirectory() || entry.isFile(), 'Unexpected link or special file');
    if (entry.isDirectory()) rejectLinks(join(dir, entry.name));
  }
}

// In place, a later log can even rewrite a line that was present at capture.
function verifyRollback(env, backupId, source) {
  const fetch = () => invoke(env, 'docs', 'fetch', 'field-guide').content;
  const old = fetch();
  for (let revision = 1; revision <= 3; revision++) {
    invoke(
      env,
      'docs',
      'update',
      'field-guide',
      '--content',
      old + '\n\nObservation ' + revision + '.',
    );
  }
  const current = fetch();
  assert.match(current, /Observation 3/);
  const latest = historyEvidence(env.CLEO_DIR, () => {});
  const restored = invoke(env, 'restore', 'backup', '--id', backupId);
  assert(restored.restored && !restored.partial && restored.kept?.backupId);
  assert.equal(fetch(), old);
  for (const name of logs.slice(0, 2)) {
    const local = 'audit/' + name;
    const copy = restored.docsBytes.historyCopies[local];
    assert.equal(copy, local + '.restored-' + backupId);
    assert.equal(digest(readFileSync(join(env.CLEO_DIR, copy))), source.history[name].sha256);
    assert.equal(digest(readFileSync(join(env.CLEO_DIR, local))), latest[name].sha256);
  }
  const undo = invoke(env, 'restore', 'backup', '--id', restored.kept.backupId);
  assert(undo.restored && !undo.partial);
  assert.equal(fetch(), current);
}

// Synthetic only. Pair two destination pools on the same project, keeping its database fixed.
function backupCost(env, root) {
  const undo = join(env.CLEO_DIR, 'modernize');
  for (let i = 0; i < 586; i++) {
    const body = ('Previous document ' + i + '\n').padEnd(4096, '.');
    writeFileSync(join(undo, 'run', digest(body)), body, { flag: 'wx' });
  }
  const history = [undo, ...logs.map((name) => join(env.CLEO_DIR, 'audit', name))];
  const size = (path) => {
    const info = statSync(path, { throwIfNoEntry: false });
    if (!info) return 0;
    return info.isDirectory()
      ? readdirSync(path).reduce((n, name) => n + size(join(path, name)), 0)
      : info.size;
  };
  const measure = (label) => {
    const dest = join(root, label);
    const before = size(dest);
    const start = performance.now();
    const backup = invoke(env, 'backup', 'add', '--destination', join(dest, 'sqlite'));
    const elapsedMs = Math.round(performance.now() - start);
    assert(backup.files.includes('cleo.db') && !backup.captureErrors?.length);
    const sidecar = JSON.parse(
      readFileSync(join(dest, 'sqlite', 'docs-bytes.json.' + backup.backupId), 'utf8'),
    );
    const n = sidecar.files.filter(
      (file) => file.path.startsWith('modernize/') || file.path.startsWith('audit/'),
    ).length;
    assert.equal(n, label === 'with-history' ? 594 : 0);
    return { elapsedMs, addedBytes: size(dest) - before };
  };
  const without = () => {
    for (const path of history) renameSync(path, join(root, path.split('/').at(-1)));
    try {
      return measure('baseline');
    } finally {
      for (const path of history) renameSync(join(root, path.split('/').at(-1)), path);
    }
  };
  const withHistory = () => measure('with-history');
  const cold = { baseline: without(), history: withHistory() };
  const warm = [
    { history: withHistory(), baseline: without() },
    { baseline: without(), history: withHistory() },
  ];
  const sourceBytes = history.reduce((sum, path) => sum + size(path), 0);
  process.stdout.write(
    'Synthetic Docs backup cost ' + JSON.stringify({ sourceBytes, cold, warm }) + '\n',
  );
}

async function run(action, root, media, receipt) {
  if (action === 'capture' && !synthetic) {
    assert.deepEqual(readdirSync(root), ['project']);
    assert.deepEqual(readdirSync(join(root, 'project')), ['.cleo']);
    rejectLinks(root);
  } else mkdirSync(root);
  const env = {
    ...sandboxEnvironment(root),
    CLEO_DISABLE_AUTO_SYNC: '1',
    CLEO_DAEMON_DISABLE: '1',
    CLEO_STEWARD_UNIT_DISABLE: '1',
    CLEO_WARM: '0',
    CLEO_MERGE_SWEEP_CLEANUP: '0',
  };
  if (!synthetic) delete env.CLEO_ALLOW_WORKTREE_BUILD_MIGRATIONS;
  process.chdir(env.CLEO_ROOT);
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  const version = invoke(env, '--version').version;
  if (!synthetic)
    check(
      /^\d{4}\.\d+\.\d+$/.test(version) &&
        version.localeCompare('2026.12.25', 'en', { numeric: true }) >= 0,
      'Unreleased or old CLI',
    );
  if (synthetic && action === 'cost') {
    await seed(env);
    return backupCost(env, root);
  }
  const projectFile = join(env.CLEO_DIR, 'project-info.json');
  let manifest;
  if (action === 'capture') {
    const expected = synthetic ? await seed(env) : null;
    const source = await evidence(env);
    if (expected) {
      assert.deepEqual(source.bodies, summarize(expected));
      assert(source.blobManifest.count > 0);
      assert.equal(source.history.modernize.count, 3);
      for (const name of logs) assert(source.history[name].lines > 0);
      assert.equal(source.conduitAttachmentVersions.count, 4);
      assert.equal(source.conduitDocHeads.count, 3);
      assert.equal(source.conduitAttachmentApprovals.count, 1);
      assert.equal(source.docsPublications.count, 1);
      assert(source.conduitDocSlugAliases.count > 0);
      assert(source.docsWikilinks.count > 0);
    }
    progress = 'bind project identity';
    const project = digest(readFileSync(projectFile));
    mkdirSync(media);
    // The pooled bodies are a sibling of sqlite, so keep the entire media directory.
    const backup = invoke(env, 'backup', 'add', '--destination', join(media, 'sqlite'));
    check(
      backup.backupId &&
        backup.files.includes('cleo.db') &&
        backup.files.includes('project-info.json') &&
        !backup.captureErrors?.length,
      'Incomplete project backup',
    );
    manifest = { version, backupId: backup.backupId, project, source };
    const after = await evidence(env);
    progress = 'verify source did not change';
    assert.deepEqual(after, source);
    assert.equal(digest(readFileSync(projectFile)), project);
    writeFileSync(receipt, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  } else {
    manifest = JSON.parse(readFileSync(receipt, 'utf8'));
    const { backupId, project, source } = manifest;
    check(
      version === manifest.version && /^[a-zA-Z0-9._-]+$/.test(backupId),
      'Wrong CLI or invalid backup identity',
    );
    rejectLinks(media);
    progress = 'stage the private offline snapshot';
    const backupDir = join(env.CLEO_DIR, 'backups', 'sqlite');
    cpSync(media, dirname(backupDir), { recursive: true, force: false, errorOnExist: true });
    const identity = readFileSync(join(backupDir, 'project-info.json.' + backupId));
    assert.equal(digest(identity), project);
    writeFileSync(projectFile, identity, { flag: 'wx' });
    const args = ['restore', 'backup', '--id', backupId];
    if (synthetic && (action === 'negative' || action === 'bad-body')) {
      const sidecar = join(backupDir, 'docs-bytes.json.' + backupId);
      if (action === 'negative') {
        renameSync(sidecar, sidecar + '.held');
        args.push('--dry-run');
      } else {
        const file = JSON.parse(readFileSync(sidecar, 'utf8')).files.find((entry) =>
          entry.path.startsWith('blobs/blobs/'),
        );
        assert.match(file.sha256, /^[a-f0-9]{64}$/);
        const path = join(dirname(backupDir), 'blobs', file.sha256);
        const bytes = readFileSync(path);
        assert(bytes.length);
        bytes[0] ^= 1;
        writeFileSync(path, bytes);
      }
      const refused = spawnSync(process.execPath, [cli, ...args, '--json'], {
        cwd: env.CLEO_ROOT,
        env,
        encoding: 'utf8',
      });
      assert.notEqual(refused.status, 0);
      assert.match(refused.stdout + refused.stderr, /E_RESTORE_PARTIAL/);
      if (action === 'bad-body') assert.match(refused.stdout + refused.stderr, /sha256 mismatch/);
      return;
    }
    const plan = invoke(env, ...args, '--dry-run');
    check(plan.dryRun && !plan.restored && !plan.partial, 'Incomplete dry run');
    const restored = invoke(env, ...args);
    check(
      restored.restored && !restored.partial && restored.docsBytes?.complete,
      'Partial restore',
    );
    if (source.history[logs[1]])
      check(
        restored.docsBytes.auditNotice?.includes('not been verified'),
        'Missing audit signature notice',
      );
    if (synthetic && action === 'bad-row') {
      const { recordPublication } = await load('docs/docs-ops');
      const { closeDb } = await load('store/sqlite');
      try {
        await recordPublication({
          ownerId: 'T100',
          blobName: 'bin-counter',
          publishedPath: 'example.html',
          lastBlobSha: digest('wrong revision'),
          projectRoot: env.CLEO_ROOT,
        });
      } finally {
        closeDb();
      }
    }
    const actual = await evidence(env);
    progress = 'compare restored identity and table digests';
    if (synthetic && action === 'bad-row') {
      assert.equal(actual.docsPublications.count, source.docsPublications.count);
      assert.notEqual(actual.docsPublications.sha256, source.docsPublications.sha256);
      assert.throws(() => compareEvidence(actual, source), { code: 'ERR_ASSERTION' });
      return;
    }
    assert.equal(digest(readFileSync(projectFile)), project);
    compareEvidence(actual, source);
    if (synthetic && action === 'rollback') {
      verifyRollback(env, backupId, source);
      return;
    }
    if (synthetic && action === 'first') {
      for (const name of logs.slice(0, 2)) {
        const file = join(env.CLEO_DIR, 'audit', name);
        renameSync(file, file + '.held');
        const missing = historyEvidence(env.CLEO_DIR, () => {});
        assert.equal(missing[name], null);
        assert.throws(() => compareEvidence({ ...actual, history: missing }, source), {
          code: 'ERR_ASSERTION',
        });
        renameSync(file + '.held', file);
      }
      await fixtureBlobs(env, async (store) => {
        assert(await store.get('T100', 'orphaned-guide'));
        await store.detach('T100', 'orphaned-guide');
      });
      const changed = await manifestEvidence(env.CLEO_DIR, () => {});
      assert.throws(() => compareEvidence({ ...actual, blobManifest: changed }, source), {
        code: 'ERR_ASSERTION',
      });
    }
    if (synthetic) {
      const content = invoke(env, 'docs', 'fetch', 'field-guide').content;
      assert.match(content, /Humidity stays below 86%/);
      assert.equal(invoke(env, 'docs', 'fetch', 'pear-guide').content, content);
      const { searchDocsFts } = await load('docs/docs-fts');
      const { closeDb } = await load('store/sqlite');
      try {
        assert.deepEqual(await searchDocsFts(env.CLEO_ROOT, 'Humidity', 5), ['field-guide']);
      } finally {
        closeDb();
      }
    }
  }
  process.stdout.write(
    JSON.stringify({
      action,
      countsAndDigests: manifest.source,
      checkpoint: digest(JSON.stringify(manifest)),
    }) + '\n',
  );
}

if (mode === '--fixture') {
  await run(process.argv[6], workspace, mediaPath, receiptPath);
} else if (synthetic) {
  check(!workspace, 'Synthetic mode takes no paths');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-restore-rehearsal-')));
  const media = join(dir, 'media');
  const receipt = join(dir, 'receipt.json');
  try {
    for (const step of [
      'capture',
      'first',
      'offline',
      'negative',
      'bad-body',
      'bad-row',
      'rollback',
      'cost',
    ]) {
      const root = join(dir, step);
      const test = spawnSync(
        process.execPath,
        [import.meta.filename, '--fixture', root, media, receipt, step],
        { stdio: 'inherit' },
      );
      assert.equal(test.status, 0, step);
      check(
        waitForSandboxProcesses(root, { requirePs: true, timeoutMs: 15000 }),
        'Unfinished fixture writer',
      );
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    process.chdir(import.meta.dirname);
    if (waitForSandboxProcesses(dir, { timeoutMs: 15000, requirePs: true }))
      rmSync(dir, { recursive: true, force: true });
  }
} else {
  check(
    ['capture', 'restore'].includes(mode) && process.env.CLEO_PROOF_OFFLINE === '1',
    'Private proof requires an isolated offline clone',
  );
  check(process.platform === 'darwin', 'Private recovery is local to the Mac');
  const paths = [workspace, mediaPath, receiptPath].map((path) => resolve(path));
  for (const path of paths)
    check(
      !paths.some((other) => other !== path && path.startsWith(other + '/')),
      'Use independent proof paths',
    );
  check(new Set(paths).size === 3, 'Use distinct proof paths');
  try {
    await run(mode, ...paths);
  } catch {
    process.stderr.write(
      'Recovery verification failed at ' + progress + '. Keep both copies private and stop.\n',
    );
    process.exitCode = 1;
  }
}
