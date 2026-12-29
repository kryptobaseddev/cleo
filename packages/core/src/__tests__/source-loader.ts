/**
 * Loads current TypeScript source in a child process, for tests that kill one.
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

/**
 * Write the loader into `dir`. The installed compiler loads the source, so no build is needed.
 *
 * @param dir - An existing scratch directory.
 * @returns The path to pass to `node --import`.
 */
export function writeSourceLoader(dir: string): string {
  const loader = join(dir, 'loader.mjs');
  writeFileSync(
    loader,
    `
    import { registerHooks } from 'node:module';
    import { pathToFileURL } from 'node:url';
    import ts from ${JSON.stringify(createRequire(import.meta.url).resolve('typescript'))};
    import { readFileSync } from 'node:fs';
    let workspaceResolve = () => null;
    registerHooks({
      resolve(specifier, context, next) {
        const mapped = workspaceResolve(specifier);
        if (mapped) return next(pathToFileURL(mapped).href, context);
        try { return next(specifier, context); }
        catch (error) {
          if ((specifier.startsWith('.') || specifier.startsWith('file:')) && specifier.endsWith('.js')) return next(specifier.slice(0,-3)+'.ts', context);
          throw error;
        }
      },
      load(url, context, next) {
        if (url.endsWith('.ts')) return {format:'module', shortCircuit:true, source:ts.transpileModule(readFileSync(new URL(url),'utf8'),{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText};
        return next(url, context);
      }
    });
    const {cleoWorkspaceSubpathAliases} = await import(${JSON.stringify(new URL('../../../../vitest-workspace-resolver.ts', import.meta.url).href)});
    workspaceResolve = cleoWorkspaceSubpathAliases()[0].customResolver;
  `,
  );
  return loader;
}
