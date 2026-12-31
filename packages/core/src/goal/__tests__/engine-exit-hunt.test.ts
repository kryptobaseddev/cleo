/**
 * Proof branch of T16775, never to be merged: how often the published engine hangs at the end of
 * an export, and which signal ends it. Every test fails on purpose, so that its text is in the log.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const HUNT =
  "import { spawn, spawnSync, execFileSync } from 'node:child_process';\nimport { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';\nimport { join, dirname } from 'node:path';\nimport { tmpdir } from 'node:os';\nimport { createRequire } from 'node:module';\nconst RUNS = Number(process.argv[2]), WIDTH = Number(process.argv[3]);\nconst END = Date.now() + 9 * 60_000;\nconst cli = join(dirname(createRequire(join(process.cwd(), 'packages/core/package.json')).resolve('@cleocode/goal/status')), 'cli.js');\nconst dir = mkdtempSync(join(tmpdir(), 'hunt-')), p = join(dir, 'p');\nmkdirSync(join(p, '.cleo/goals/ship-a'), { recursive: true }); mkdirSync(join(dir, 'home'));\nexecFileSync('git', ['init', '-q', p]);\nwriteFileSync(join(p, '.cleo/goals/ship-a/goal.yaml'), `schema: goal/v1\nid: ship-a\ntitle: Ship A\nintent: {verbatim: Ship A}\noutcome: done.txt exists\nnon_goals: [anything else]\ncriteria:\n  - {id: C1, statement: done.txt exists, check: {kind: file, path: done.txt}}\nverification: {mode: host}\n`);\nconst env = { PATH: process.env.PATH, HOME: join(dir, 'home'), XDG_CACHE_HOME: join(dir, 'cache') };\nconst sleep = (ms) => new Promise((r) => setTimeout(r, ms));\nconst st = spawnSync(process.execPath, [cli, 'start', 'ship-a', '--session', 'aaaaaaaa-1111-4111-8111-111111111111', '--json'], { cwd: p, env, encoding: 'utf8' });\nconsole.log('node', process.version, 'start', st.stdout.slice(0, 120), st.stderr.slice(0, 200));\nconst look = (pid) => { try {\n  const s = readFileSync(`/proc/${pid}/status`, 'utf8').split('\\n').filter((l) => /^(State|Threads|SigQ|SigPnd|ShdPnd|SigBlk|SigIgn|SigCgt|VmRSS)/.test(l)).join(' ; ').replace(/\\t/g, ' ');\n  const t = readdirSync(`/proc/${pid}/task`).map((x) => readFileSync(`/proc/${pid}/task/${x}/comm`, 'utf8').trim() + ':' + readFileSync(`/proc/${pid}/task/${x}/wchan`, 'utf8').trim()).join(',');\n  return s + ' ; threads ' + t;\n} catch (e) { return 'gone ' + e.code; } };\nlet n = 0, hung = 0, deadByTerm = 0, max = 0;\nasync function lane(args, flags) { while (n < RUNS && Date.now() < END) { n++;\n  const t0 = Date.now();\n  const c = spawn(process.execPath, [...flags, cli, ...args], { cwd: p, env, stdio: ['pipe', 'pipe', 'pipe'] });\n  let out = 0, done = false; c.stdout.on('data', (d) => (out += d.length)); c.stderr.resume(); c.stdin.end();\n  const exit = new Promise((r) => c.on('exit', (code, sig) => { done = true; r([code, sig]); }));\n  await Promise.race([exit, sleep(20000)]);\n  if (done) { max = Math.max(max, Date.now() - t0); continue; }\n  hung++;\n  console.log(`HUNG run ${n} pid ${c.pid} stdout ${out} bytes: ${look(c.pid)}`);\n  if (hung <= 1) { const g = spawnSync('sudo', ['-n', 'gdb', '-p', String(c.pid), '-batch', '-ex', 'thread apply all bt 12'], { encoding: 'utf8', timeout: 60000, killSignal: 'SIGKILL' }); console.log((g.stdout || String(g.error || g.stderr)).split('\\n').filter((l) => /^(#|Thread)/.test(l)).join('\\n').split('\\n').slice(0, 24).map((l) => l.slice(0, 150)).join('\\n')); }\n  c.kill('SIGTERM'); await Promise.race([exit, sleep(8000)]);\n  if (done) deadByTerm++; else { console.log(`  still alive 8 s after SIGTERM: ${look(c.pid)}`); c.kill('SIGKILL'); await exit; console.log('  ended by SIGKILL'); }\n} }\nconst mode = process.argv[4] === 'fixed' ? ['--no-concurrent-sparkplug', '--no-maglev'] : [];\nawait Promise.all(Array.from({ length: WIDTH }, () => lane(['export', '--json', '--slug', 'ship-a'], mode)));\nconsole.log(`RESULT ${process.argv[4] ?? 'stock'}: ${n} runs, ${hung} hung, ${deadByTerm} of them ended by SIGTERM, slowest good run ${max} ms`);\nrmSync(dir, { recursive: true, force: true });\n";
const CHILD =
  "// Flags: --stress-concurrent-allocation\n'use strict';\n\n\n\n// Regression test for https://github.com/nodejs/node/issues/64274.\n// process.exit() joined the V8 platform workers while one was parked\n// waiting for a GC that the main thread no longer performs.\n\nconst { pbkdf2, pbkdf2Sync } = require('crypto');\nconst password = 'top secret';\nconst salt = '0123456789abcdef';\n\n// A small live set keeps the old generation limit low.\nprocess.stdout.write('answer\\n');\nconst keep = [];\nfor (let i = 0; i < 1e5; i++) keep.push({ i });\n\n// Pick an iteration count that keeps the threadpool busy for about a second.\nconst probeIterations = 2e5;\nconst start = process.hrtime.bigint();\npbkdf2Sync(password, salt, probeIterations, 64, 'sha512');\nconst nsPerIteration = Number(process.hrtime.bigint() - start) /\n  probeIterations;\nconst iterations = Math.ceil(1e9 / nsPerIteration);\n\nsetTimeout(() => {\n  // uv_library_shutdown() waits for this job, so the main thread stays out of\n  // JS and cannot serve the GC that the stress allocation task asks for.\n  pbkdf2(password, salt, iterations, 64, 'sha512', () => {});\n  // Use up the old generation budget, so that the next background allocation\n  // fails and parks that task in CollectionBarrier.\n  for (let i = 0; i < 40; i++) new Array(1e5).fill(i);\n  process.exit(0);\n}, 300);\n";
const PARENT =
  "const {spawnSync}=require('child_process');\nfor (const killSignal of ['SIGTERM','SIGKILL']) {\n const t=Date.now();\n const r=spawnSync(process.execPath,['--stress-concurrent-allocation','child.js'],{timeout:6000,killSignal,encoding:'utf8'});\n console.log(killSignal,Date.now()-t,'ms',r.status,r.signal,r.error&&r.error.code,JSON.stringify(r.stdout));\n}\n";
const repo = join(dirname(fileURLToPath(import.meta.url)), '../../../../..');

function report(cwd: string, args: string[], minutes: number): never {
  const r = spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    timeout: minutes * 60_000,
    killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  const lines = r.stdout.split('\n');
  const said = lines.filter((l) => /^(RESULT|SIG|node )/.test(l)).join(' | ');
  const first = `PROOF ${r.signal ?? r.status} ${said || 'no result'}`;
  throw new Error([first, ...lines.slice(0, 40), r.stderr.slice(0, 600)].join('\n'));
}

it('the known hang of node, made on purpose', () => {
  const dir = mkdtempSync(join(tmpdir(), 'exit-'));
  writeFileSync(join(dir, 'child.js'), CHILD);
  writeFileSync(join(dir, 'parent.js'), PARENT);
  report(dir, ['parent.js'], 2);
}, 180_000);

it.each(['stock 1', 'stock 2', 'fixed 1', 'fixed 2'])('500 real exports, %s', (part) => {
  const file = join(mkdtempSync(join(tmpdir(), 'hunt-')), 'hunt.mjs');
  writeFileSync(file, HUNT);
  expect(repo).toBeTruthy();
  report(repo, [file, '500', '4', part.split(' ')[0] ?? ''], 12);
}, 780_000);
