/** AgentMBX recovery order (ADR-100 §2.7). No mailbox selection, replay or transfer. */
import { realpath } from 'node:fs/promises';
import type { ResumeBoard } from '@cleocode/contracts';
import { z } from 'zod';
import { runnerOf } from '../orchestrate/agentmbx.js';

type Mail = NonNullable<ResumeBoard['mail']>;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const aggregate = z
  .object({
    project: z.string(),
    deliveries: count,
    messages: count,
    urgent: count,
    unknownScope: count,
    digestCovered: count.nullable(),
    lead: z
      .object({
        officeUnread: count,
        forwardedUnread: count,
        stranded: count,
        strandedUrgent: count,
        unknownHolder: count,
      })
      .optional(),
  })
  .refine(
    (v) =>
      v.messages <= v.deliveries &&
      (v.messages === 0) === (v.deliveries === 0) &&
      v.urgent <= v.deliveries &&
      (v.digestCovered ?? 0) <= v.deliveries &&
      (!v.lead ||
        (v.digestCovered !== null &&
          v.lead.stranded + v.lead.unknownHolder <= v.deliveries &&
          v.lead.strandedUrgent <= v.lead.stranded &&
          v.lead.strandedUrgent <= v.urgent &&
          v.lead.stranded - v.lead.strandedUrgent <= v.deliveries - v.urgent)),
  );

async function readBacklog(root: string): Promise<Mail['backlog']> {
  const unavailable = { state: 'unknown', reason: 'unavailable' } as const;
  try {
    const folder = await realpath(root);
    // Let AgentMBX enforce the current provider lease and cwd. Never adopt the incumbent.
    const reply = await runnerOf()(['inbox', '--backlog', '--json', '--project', folder], {
      timeoutMs: 1500,
    });
    if (reply.missing) return unavailable;
    if (reply.exitCode === null) return { state: 'unknown', reason: 'timeout' };
    if (
      reply.exitCode === 1 &&
      /no current identity lease|IDENTITY_NO_CALLER_LEASE/i.test(reply.stderr)
    )
      return { state: 'unknown', reason: 'unbound' };
    if (reply.exitCode !== 0) return unavailable;
    const parsed = aggregate.safeParse(JSON.parse(reply.stdout));
    if (!parsed.success) return { state: 'unknown', reason: 'invalid' };
    const { project, lead, ...counts } = parsed.data;
    if (project !== folder) return { state: 'unknown', reason: 'project-mismatch' };
    return { state: 'available', ...counts, lead: lead ?? null };
  } catch (error) {
    // Neither an older CLI's output nor a rejected probe may expose mail on the board.
    return error instanceof SyntaxError ? { state: 'unknown', reason: 'invalid' } : unavailable;
  }
}

/** Return only validated counts and the fixed path to the caller's private context. */
export async function readResumeMail(root: string): Promise<Mail> {
  const backlog = await readBacklog(root);
  const unbound = backlog.state === 'unknown' && backlog.reason === 'unbound';
  // The MCP process may predate the CLI. 0.5.104 lists ledger and office only.
  const office = '{"view":"office"} for held leads';
  return {
    backlog,
    cli: unbound ? 'cleo session board --lead' : 'agentmbx lead context --no-cleo --json',
    mcp: unbound
      ? 'Caller mailbox unbound. Check mbx_whoami. Only an authorized unbound lead may reclaim via mbx_identity with the verified name and expected_epoch after holds clear.'
      : 'mbx_whoami then mbx_project ' +
        (backlog.state === 'available' ? '{"view":"context"} if listed, else ' + office : office),
    order: [
      'identity and lead',
      'focus, claims and PRs',
      'decisions and docs',
      'digest',
      'open threads',
      'receipts',
      'handoff',
    ],
  };
}
