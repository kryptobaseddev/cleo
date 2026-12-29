/**
 * CLI safestop command - graceful shutdown for agents approaching context limits.
 * Ported from scripts/safestop.sh
 *
 * @task T4551
 * @epic T4545
 * @task T4904
 */

import { defineCommand, showUsage } from 'citty';
import { dispatchFromCli } from '../../dispatch/adapters/cli.js';
import { negatedFlag } from '../lib/negated-flag.js';

/**
 * cleo safestop — graceful shutdown for agents approaching context limits.
 *
 * Saves session state, optionally commits pending changes, and ends the
 * current session with a handoff note.
 */
export const safestopCommand = defineCommand({
  meta: {
    name: 'safestop',
    description: 'Graceful shutdown for agents approaching context limits',
  },
  args: {
    reason: {
      type: 'string',
      description: 'Reason for stopping, repeated in the reply (default: Manual safestop)',
      required: false,
    },
    commit: {
      type: 'boolean',
      description: 'Commit pending git changes with WIP message',
      default: false,
    },
    handoff: {
      type: 'string',
      description:
        'Note for the next session, stored as cleo session end --note stores it; with --no-session-end, added to the notes of the open session (use - to print the handoff document instead)',
    },
    'no-session-end': {
      type: 'boolean',
      description: 'Do not end the session; read a --handoff note with cleo session show <id>',
      default: false,
    },
    'dry-run': {
      type: 'boolean',
      description: 'Show actions without executing',
      default: false,
    },
  },
  async run({ args, cmd }) {
    const noSessionEnd = negatedFlag(args, 'session-end');
    // Only a call that asks for nothing shows help; it must not end the session (T863, T16408).
    if (
      args.reason === undefined &&
      args.handoff === undefined &&
      !args.commit &&
      !args['dry-run'] &&
      !noSessionEnd
    ) {
      await showUsage(cmd);
      return;
    }
    await dispatchFromCli(
      'mutate',
      'admin',
      'safestop',
      {
        reason: args.reason,
        commit: args.commit,
        // The parser gives `true` for --handoff without a value: a blank note, which is refused.
        handoff: args.handoff && typeof args.handoff !== 'string' ? '' : args.handoff,
        noSessionEnd,
        dryRun: args['dry-run'],
      },
      { command: 'safestop', operation: 'admin.safestop' },
    );
  },
});
