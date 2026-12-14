/**
 * #3150 review nits: the session docs must match 'cleo session start', where
 * --scope defaults to global and --name defaults to the --agent handle.
 *
 * @task T14864
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const read = (rel: string) => readFileSync(path.join(ROOT, rel), 'utf8');

describe('session start docs say the flags are optional (#3150 nits)', () => {
  it('CLEO-INJECTION.md no longer says both flags are REQUIRED, and names the defaults', () => {
    const doc = read('packages/core/templates/CLEO-INJECTION.md');
    expect(doc).not.toContain('both flags are REQUIRED');
    const row = doc.split('\n').find((l) => l.startsWith('| Start session |'));
    expect(row).toBeDefined();
    expect(row).toContain('default');
  });

  it.each([
    '.github/ISSUE_TEMPLATE/help_question.yml',
    'packages/core/templates/github/ISSUE_TEMPLATE/help_question.yml',
    'packages/core/templates/issue-templates/help_question.yml',
  ])('%s no longer describes a scope error from cleo session start', (rel) => {
    const doc = read(rel);
    expect(doc).not.toContain('got an error about scope');
    expect(doc).not.toContain('it asks for a scope');
  });

  it('the CLI itself defaults --scope and --name', () => {
    const cli = read('packages/cleo/src/cli/commands/session.ts');
    expect(cli).toContain('Default: global');
    expect(cli).toContain('Default: the --agent handle');
  });
});
