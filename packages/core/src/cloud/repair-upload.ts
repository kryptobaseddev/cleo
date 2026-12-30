/**
 * The writes of a repair, while Cleo Nexus holds the project for everyone else (T16391; contract:
 * doc `sync-repair-hold` in cleo-nexus). They carry the id of the hold this computer set. One refusal
 * stops the repair: no later write is sent, with the id or without it.
 *
 * @task T16391
 * @module cloud/repair-upload
 */

import type { NexusCloudStatus } from '@cleocode/contracts';
import { NexusError } from './http.js';
import { NexusAccountError } from './nexus-auth.js';

/** The header Cleo Nexus takes a repair's hold id in. */
export const NEXUS_REPAIR_HOLD_HEADER = 'x-cleo-repair-hold';

/** What to say for each reason Cleo Nexus stops a repair with. */
const STOPPED: ReadonlyMap<unknown, string> = new Map([
  ['repair-hold-disabled', 'this Cleo Nexus server does not enforce holds'],
  ['repair-owner-required', 'your account may not administer this project any more'],
  [
    'repair-hold-invalid',
    'the hold of this repair ended, was replaced, or was set by another computer or account',
  ],
]);

/** The error of a repair that must not go on. */
const stopped = (why: string): NexusAccountError =>
  new NexusAccountError(
    'E_NEXUS_SYNC_REFUSED',
    `the repair stopped: ${why}`,
    'your changes stay on this computer; see the hold with `cleo cloud status` before you go on',
  );

/** One repair's right to write to its held project. */
export class RepairUpload {
  /** Private to this object, so no log or JSON of it shows the id. */
  readonly #holdId: string;
  #stop: NexusAccountError | null = null;

  /**
   * @param holdId - The id this computer set the hold with.
   * @param since - The hold's date as Cleo Nexus answered it.
   */
  constructor(
    holdId: string,
    readonly since: string,
  ) {
    this.#holdId = holdId;
  }

  /** Throw when the repair was stopped before. */
  assertRunning(): void {
    if (this.#stop !== null) throw this.#stop;
  }

  /**
   * Stop the repair for good.
   *
   * @param why - The reason, for the person.
   * @returns The error to throw, also thrown by every later write.
   */
  stop(why: string): NexusAccountError {
    this.#stop ??= stopped(why);
    return this.#stop;
  }

  /**
   * Refuse to go on unless Cleo Nexus enforces this repair's own hold right now.
   *
   * @param status - Its status answer for the project.
   */
  assertHeld(status: NexusCloudStatus | null): void {
    this.assertRunning();
    const project = status?.project;
    if (project?.syncHoldEnforced !== true) {
      throw this.stop('Cleo Nexus does not say that it enforces the hold');
    }
    const hold = project.syncHold;
    if (
      !hold ||
      hold === 'unreadable' ||
      !hold.held ||
      hold.reason !== 'repair' ||
      hold.since !== this.since
    ) {
      throw this.stop('the hold it started with is not in force');
    }
  }

  /**
   * Send one write with the hold id. Any 403 stops the repair.
   *
   * @param request - Sends the write with the headers it is given.
   * @returns The answer.
   */
  async send<T>(request: (headers: Readonly<Record<string, string>>) => Promise<T>): Promise<T> {
    this.assertRunning();
    try {
      return await request({ [NEXUS_REPAIR_HOLD_HEADER]: this.#holdId });
    } catch (err) {
      if (!(err instanceof NexusError) || err.status !== 403) throw err;
      throw this.stop(
        STOPPED.get(err.details?.['reason']) ?? `Cleo Nexus refused it (${err.message})`,
      );
    }
  }
}
