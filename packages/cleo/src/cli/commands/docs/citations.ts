/**
 * `cleo docs citations` CLI command — the citation lint (T15039).
 *
 *   cleo docs citations <file>            — lint a file (a handoff, a note)
 *   cleo docs citations --doc <slug>      — lint a stored doc
 *   cleo docs citations --content <text>  — lint inline text
 *
 * Flags every citation that does not stand: a task id no task carries, a
 * procedure placed in a task that has no runbook, a `cleo docs fetch` slug
 * no doc has, a backticked repository path that does not exist. Exits 2 when
 * it finds any. Thin glue over `@cleocode/core/docs/citation-check.js`.
 *
 * @task T15039
 */

import { defineCommand } from '../../lib/define-cli-command.js';
import { cliError, cliOutput } from '../../renderers/index.js';

/** `cleo docs citations` — flag citations of things that are not there; exit 2 on any. */
export const citationsCommand = defineCommand({
  meta: {
    name: 'citations',
    description:
      'Citation lint (T15039): flag text that cites a task, doc or path that is not there, ' +
      'or places a query, command or schedule in a task that carries no runbook. ' +
      'Lints a file, --doc <slug> or --content <text>; exits 2 on any finding.',
  },
  args: {
    file: { type: 'positional', description: 'File to lint', required: false },
    doc: { type: 'string', description: 'Slug of a stored doc to lint (a handoff, note, …)' },
    content: { type: 'string', description: 'Inline text to lint' },
  } as const,
  async run({ args }) {
    const { getProjectRoot } = await import('@cleocode/core/project-scope');
    const { lintCitations } = await import('@cleocode/core/docs/citation-check');
    const { CleoError } = await import('@cleocode/core/errors');
    try {
      const result = await lintCitations(getProjectRoot(), {
        ...(typeof args.file === 'string' ? { file: args.file } : {}),
        ...(typeof args.doc === 'string' ? { doc: args.doc } : {}),
        ...(typeof args.content === 'string' ? { content: args.content } : {}),
      });
      cliOutput(result, { command: 'docs citations', message: result.summary });
      if (result.findings.length > 0) process.exitCode = 2;
    } catch (error) {
      if (!(error instanceof CleoError)) throw error;
      cliError(error.message, error.code, { fix: error.fix });
      process.exitCode = error.code;
    }
  },
});
