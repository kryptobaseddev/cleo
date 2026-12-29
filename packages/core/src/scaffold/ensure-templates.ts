/**
 * Global template scaffolding: injection template deployment under the
 * global CLEO home.
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ScaffoldResult } from '@cleocode/contracts/scaffold-diagnostics';
import { getCleoHome } from '../paths.js';
import { getTemplateById } from '../templates/registry.js';

/**
 * Ensure the global CLEO injection template is installed.
 *
 * Idempotent: skips if the template already exists with correct content.
 *
 * @returns Scaffold result indicating the action taken
 */
export async function ensureGlobalTemplates(): Promise<ScaffoldResult> {
  const { getInjectionTemplateContent } = await import('../injection.js');

  // T9879: route through the SSoT registry entry for the global injection
  // template so the install path lives next to its source-of-truth source
  // path + update strategy declaration.
  const entry = getTemplateById('cleo-injection');
  if (entry === undefined) {
    throw new Error('SSoT registry missing cleo-injection template entry');
  }
  const injectionPath = join(getCleoHome(), entry.installPath);
  const templatesDir = dirname(injectionPath);

  await mkdir(templatesDir, { recursive: true });

  const templateContent = getInjectionTemplateContent();
  if (!templateContent) {
    return {
      action: 'skipped',
      path: injectionPath,
      details: 'Bundled injection template not found; skipped',
    };
  }

  if (existsSync(injectionPath)) {
    const existing = readFileSync(injectionPath, 'utf-8');
    if (existing === templateContent) {
      return { action: 'skipped', path: injectionPath, details: 'Template already current' };
    }
    await writeFile(injectionPath, templateContent, 'utf-8');
    return {
      action: 'repaired',
      path: injectionPath,
      details: 'Updated injection template to match bundled version',
    };
  }

  await writeFile(injectionPath, templateContent, 'utf-8');
  return { action: 'created', path: injectionPath };
}
