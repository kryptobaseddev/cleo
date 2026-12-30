// Packs every published package so that `npm install -g cleo.tgz` takes the others from this build
// too: a global install knows no overrides, so each dependency on a sibling names its tarball.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [out, at] = process.argv.slice(2); // where to write, and where the tarballs will lie
const dest = resolve(out);
mkdirSync(dest, { recursive: true });
const packages = readdirSync('packages', { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap(({ name }) => {
    try {
      const pkg = JSON.parse(readFileSync(join('packages', name, 'package.json'), 'utf8'));
      return pkg.private || !pkg.name?.startsWith('@cleocode/') ? [] : [{ dir: name, name: pkg.name }];
    } catch {
      return [];
    }
  });
const tarball = (name) => `${name.slice('@cleocode/'.length)}.tgz`;
const ours = new Map(packages.map(({ name }) => [name, `file:${join(at, tarball(name))}`]));
for (const { dir, name } of packages) {
  const work = join(dest, `work-${dir}`);
  mkdirSync(work);
  execFileSync('pnpm', ['pack', '--pack-destination', work], {
    cwd: join('packages', dir),
    env: { ...process.env, npm_config_ignore_scripts: 'true' },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const [packed] = readdirSync(work);
  execFileSync('tar', ['-xzf', packed], { cwd: work });
  const file = join(work, 'package', 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const kind of ['dependencies', 'optionalDependencies', 'peerDependencies'])
    for (const dependency of Object.keys(pkg[kind] ?? {}))
      if (ours.has(dependency)) pkg[kind][dependency] = ours.get(dependency);
  writeFileSync(file, JSON.stringify(pkg, null, 2));
  execFileSync('tar', ['-czf', join(dest, tarball(name)), 'package'], { cwd: work });
  rmSync(work, { recursive: true });
  console.log(`packed ${name}@${pkg.version}`);
}
