// T16415. The private commands run on an isolated, offline copy only. No live-store mode.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { hash } from 'node:crypto';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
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

function invoke(env, ...args) {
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

// Every worker opens a distinct home and an SDK read snapshot. No raw store paths or SQL.
async function evidence(env) {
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
      'decisionAdrLinks',
      'brainMemoryLinks',
      'brainPageEdges',
    ]) {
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
          if (sha !== null && !verified.has(sha)) {
            check(/^[a-f0-9]{64}$/.test(sha), 'Invalid body digest');
            const bytes = readVerifiedBlobBytes(env.CLEO_DIR, sha);
            check(bytes && digest(bytes) === sha, 'Missing or unverifiable body');
            verified.set(sha, bytes.length);
          }
          if (name === 'conduitAttachments') {
            check(row.uid && !identities.has(row.uid), 'Invalid document UID');
            identities.add(row.uid);
          }
          if (name === 'conduitAttachmentVersions') {
            check(
              row.uid && !versions.has(row.uid) && identities.has(row.attachmentUid),
              'Unbound revision',
            );
            versions.set(row.uid, row.attachmentUid);
            if (row.parentVersionUid) parents.push([row.parentVersionUid, row.attachmentUid]);
          }
          if (name === 'conduitDocHeads') {
            check(versions.get(row.headVersionUid) === row.attachmentUid, 'Unbound head');
            heads.add(row.attachmentUid);
          }
          if (name === 'conduitDocSlugAliases') check(identities.has(row.docUid), 'Unbound alias');
          if (name === 'conduitAttachmentApprovals')
            check(versions.get(row.versionUid) === row.attachmentUid, 'Unbound review');
        }
        if (page.length < 128) break;
      }
      result[name] = { count: hashes.length, sha256: digest(JSON.stringify(hashes.sort())) };
    }
    for (const [version, doc] of parents)
      check(versions.get(version) === doc, 'Unbound parent revision');
    check(
      verified.size && versions.size && heads.size === identities.size,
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
  return [guide, revision, page, previous].map((body) => [digest(body), Buffer.byteLength(body)]);
}

// Do not follow links from a restored tree into the machine's other projects.
function rejectLinks(dir) {
  check(realpathSync(dir) === dir, 'Use a private, physical directory');
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    check(entry.isDirectory() || entry.isFile(), 'Unexpected link or special file');
    if (entry.isDirectory()) rejectLinks(join(dir, entry.name));
  }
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
  const projectFile = join(env.CLEO_DIR, 'project-info.json');
  let manifest;
  if (action === 'capture') {
    const expected = synthetic ? await seed(env) : null;
    const source = await evidence(env);
    if (expected) {
      assert.deepEqual(source.bodies, summarize(expected));
      assert.equal(source.conduitAttachmentVersions.count, 4);
      assert.equal(source.conduitDocHeads.count, 3);
      assert.equal(source.conduitAttachmentApprovals.count, 1);
      assert.equal(source.docsPublications.count, 1);
      assert(source.conduitDocSlugAliases.count > 0);
      assert(source.docsWikilinks.count > 0);
    }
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
    assert.deepEqual(await evidence(env), source);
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
    const backupDir = join(env.CLEO_DIR, 'backups', 'sqlite');
    cpSync(media, dirname(backupDir), { recursive: true, force: false, errorOnExist: true });
    const identity = readFileSync(join(backupDir, 'project-info.json.' + backupId));
    assert.equal(digest(identity), project);
    writeFileSync(projectFile, identity, { flag: 'wx' });
    const args = ['restore', 'backup', '--id', backupId];
    if (synthetic && action === 'negative') {
      const sidecar = join(backupDir, 'docs-bytes.json.' + backupId);
      renameSync(sidecar, sidecar + '.held');
      const refused = spawnSync(process.execPath, [cli, ...args, '--dry-run', '--json'], {
        cwd: env.CLEO_ROOT,
        env,
        encoding: 'utf8',
      });
      assert.notEqual(refused.status, 0);
      assert.match(refused.stdout + refused.stderr, /E_RESTORE_PARTIAL/);
      return;
    }
    const plan = invoke(env, ...args, '--dry-run');
    check(plan.dryRun && !plan.restored && !plan.partial, 'Incomplete dry run');
    const restored = invoke(env, ...args);
    check(
      restored.restored && !restored.partial && restored.docsBytes?.complete,
      'Partial restore',
    );
    const actual = await evidence(env);
    assert.equal(digest(readFileSync(projectFile)), project);
    assert.deepEqual(actual, source);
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
    for (const step of ['capture', 'first', 'offline', 'negative']) {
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
    process.stderr.write('Recovery verification failed. Keep both copies private and stop.\n');
    process.exitCode = 1;
  }
}
