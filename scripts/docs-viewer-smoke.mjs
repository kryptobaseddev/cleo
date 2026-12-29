// Exercise the built CLI and viewer on an isolated project. No running Studio server is required.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { sandboxEnvironment, waitForSandboxProcesses } from './lib/sandbox-env.mjs';

const { chromium, expect } = createRequire(
  new URL('../packages/studio/package.json', import.meta.url),
)('@playwright/test');
const cli = join(import.meta.dirname, '../packages/cleo/dist/cli/index.js');
const root = realpathSync(mkdtempSync(join(tmpdir(), 'cleo-viewer-')));
const env = {
  ...sandboxEnvironment(root),
  CLEO_STEWARD_UNIT_DISABLE: '1',
  CLEO_DISABLE_AUTO_SYNC: '1',
  CLEO_WARM: '0',
};
const cwd = env.CLEO_ROOT;
const call = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, [cli, ...args, '--json'], {
      cwd,
      env,
      encoding: 'utf8',
      timeout: 30000,
    }),
  );

const assets = {
  'data/rows.json': 'data:application/json;base64,WzEyXQ==',
  'design.css':
    'data:text/css;base64,' + Buffer.from('button{color:rgb(17, 34, 51)}').toString('base64'),
};
const table = `<!--cleo-assets-v1 ${JSON.stringify(assets)}-->
<link rel="stylesheet" href="./design.css">
<table><tr><td>Sample count</td></tr></table>
<button id="counter">Count</button><output>Idle</output>
<script>
  document.querySelector("button").onclick=async()=>{
    const rows=await (await fetch("./data/rows.json")).json();
    document.querySelector("output").textContent=String(rows[0]);
  };
</script>`;
const hostile = `<output>Idle</output>
<script>
  (async()=>{
    const results=[];
    for(const read of [()=>parent.document.title,()=>localStorage.length,()=>document.cookie,()=>fetch("/api/docs"),()=>fetch("/api/docs/private-note")]) {
      try { await read();results.push("leak"); } catch { results.push("blocked"); }
    }
    document.querySelector("output").textContent=results.join(",");
  })();
</script>`;

let viewer;
let browser;
try {
  writeFileSync(
    join(env.CLEO_DIR, 'project-info.json'),
    JSON.stringify({ projectId: 'dedacedad015', projectHash: 'dedacedad015', name: 'orchard' }),
  );
  for (const [file, body] of [
    ['harvest-page.html', table],
    ['untrusted-page.html', hostile],
    [
      'navigation-page.html',
      '<output>Idle</output><script>location.replace("https://escape.invalid/page-probe")</script>',
    ],
    ['private-note.md', '# Private note\n\n[example](javascript:bad)\n'],
  ]) {
    writeFileSync(join(cwd, file), body);
    const slug = file.split('.')[0];
    const stored = call('docs', 'add', 'T100', file, '--slug', slug, '--type', 'note');
    assert(stored.success && stored.data.headVersionUid);
    const read = call('docs', 'fetch', slug);
    assert.equal(read.data.content, body);
    assert.equal(read.data.metadata.headVersionUid, stored.data.headVersionUid);
  }
  // Measure the complete on-disk pack and one cold, end-to-end CLI search outside the project.
  const pack = ['docs', 'llm-output', '--for', 'T100', '--mode', 'pack'];
  const path = join(root, 'notes.zst');
  const { data: savedPack } = call(...pack, '--out', path);
  assert.equal(savedPack.documents, 4);
  assert.equal(savedPack.packedBytes, statSync(path).size);
  assert(savedPack.indexBytes > 0);
  const offlineEnv = { ...env };
  for (const key of ['CLEO_ROOT', 'CLEO_PROJECT_ROOT', 'CLEO_DIR']) delete offlineEnv[key];
  const offline = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [cli, ...pack, '--in', 'notes.zst', ...args, '--json'], {
        cwd: root,
        env: offlineEnv,
        encoding: 'utf8',
        timeout: 30000,
      }),
    ).data;
  const start = performance.now();
  const result = offline('--query', 'Sample count');
  const queryMs = performance.now() - start;
  assert.deepEqual(
    result.hits.map((hit) => hit.slug),
    ['harvest-page'],
  );
  assert(result.decoded < savedPack.frames);
  assert.equal(offline('--slug', 'harvest-page').hits[0].content, table);
  const { sourceBytes, indexBytes, packedBytes, frames } = savedPack;
  process.stdout.write(
    'Synthetic Docs pack ' +
      JSON.stringify({
        sourceBytes,
        indexBytes,
        packedBytes,
        frames,
        decoded: result.decoded,
        coldCliQueryMs: queryMs,
      }) +
      '\n',
  );
  viewer = spawn(
    process.execPath,
    [cli, 'docs', 'viewer', 'start', '--port', '7801', '--end-port', '7899', '--json'],
    { cwd, env, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  let stdout = '';
  const {
    data: { port },
  } = await Promise.race([
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Viewer startup timed out')), 30000);
      timer.unref();
      viewer.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (!stdout.endsWith('\n')) return;
        try {
          resolve(JSON.parse(stdout));
          clearTimeout(timer);
        } catch {
          /* A formatted envelope can span several chunks. */
        }
      });
    }),
    once(viewer, 'exit').then(([code]) => {
      throw Error('Viewer exited before startup with code ' + code);
    }),
  ]);
  const origin = 'http://127.0.0.1:' + port;
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const ctx = await browser.newContext({ acceptDownloads: true });
  await ctx.addCookies([{ name: 'fake_session', value: 'unreadable', url: origin }]);
  const page = await ctx.newPage();
  const btn = (name) => page.getByRole('button', { name, exact: true });
  const frame = page.frameLocator('iframe');
  const output = frame.locator('output');
  const run = async () => {
    await expect(page.locator('iframe')).toHaveAttribute('sandbox', '');
    await expect(output).toHaveText('Idle');
    await btn('Run page').click();
    await expect(page.locator('iframe')).toHaveAttribute('sandbox', 'allow-scripts');
    await frame.locator('#counter').click();
    await expect(output).toHaveText('12');
    await expect(frame.locator('td')).toHaveText('Sample count');
    await expect(frame.locator('button')).toHaveCSS('color', 'rgb(17, 34, 51)');
    await btn('Stop scripts').click();
    await expect(output).toHaveText('Idle');
  };
  await page.goto(origin + '/docs/harvest-page');
  await run();
  const saved = join(root, 'harvest-offline.html');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    btn('Save offline').click(),
  ]);
  await download.saveAs(saved);
  await page.goto(origin + '/docs/untrusted-page');
  await expect(output).toHaveText('Idle');
  await btn('Run page').click();
  await expect(output).toHaveText('blocked,blocked,blocked,blocked,blocked');
  // A Page must not move its own frame off site, including after opting into scripts.
  let outbound = 0;
  await page.route('https://escape.invalid/**', (route) => {
    outbound++;
    return route.abort();
  });
  await page.goto(origin + '/docs/navigation-page');
  await expect(output).toHaveText('Idle');
  await page.evaluate(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      if (event.effectiveDirective === 'frame-src') document.body.dataset.navigationBlocked = 'yes';
    });
  });
  await btn('Run page').click();
  await expect(page.locator('body')).toHaveAttribute('data-navigation-blocked', 'yes');
  assert.equal(outbound, 0);
  await page.goto(origin + '/docs/private-note');
  await expect(page.locator('#doc-render h1')).toHaveText('Private note');
  await expect(page.locator('#doc-render a,iframe')).toHaveCount(0);
  await ctx.setOffline(true);
  await page.goto(pathToFileURL(saved).href);
  await run();
} finally {
  viewer?.kill();
  await browser?.close();
  if (waitForSandboxProcesses(root, { timeoutMs: 10000, requirePs: true }))
    rmSync(root, { recursive: true, force: true });
}
