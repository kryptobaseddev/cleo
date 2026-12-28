/** Simulated provider identity used only for the fixture lead's checkpoint writes. */
export const fixtureLeadSession = 'fixture-lead-session';

/** Read the saved instruction even when the live action has been refused. */
export function savedReceipt(line) {
  try {
    return JSON.parse(line.replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC: /, ''))?.leadHandoff;
  } catch {
    return undefined;
  }
}

/** A capture replaces the duplicate history row. A task note cannot stand in for either. */
export function hasSessionStop(board, session, stop) {
  if (!session || !stop) return false;
  return (
    board.directives?.current?.some(
      (row) => row.sessionId === session && row.source === 'session-end' && row.text === stop,
    ) ||
    (Array.isArray(board.recentSessionHolds) &&
      board.recentSessionHolds.some(
        (row) =>
          row.sessionId === session && !row.unreadable && row.note?.split('\n').includes(stop),
      ))
  );
}

/** Read-only AgentMBX responses for the disposable lead rehearsals. */
export function fixtureMailbox(projectId, mode = 'live') {
  if (!/^[a-z0-9-]+$/.test(projectId)) throw Error('Invalid fixture project');
  if (mode === 'offline') return 'exit 9';
  // Axiom's appointment was still present when its holder disconnected at 314 of 600 s.
  const reconnecting = mode === 'reconnecting';
  const mbx = {
    key: projectId,
    epoch: 1,
    evidence: reconnecting ? 'unknown' : null,
    state: reconnecting ? 'stale' : 'live',
    head: {
      agent: 'fixture-lead',
      host: 'fixture',
      kind: reconnecting ? 'appointment' : 'owner',
      authority: reconnecting ? 'mode' : 'owner',
      exp: '2099-01-01T00:00:00.000Z',
    },
    liveness: {
      scope: 'native',
      state: reconnecting ? 'unknown' : 'active',
      authoritative: true,
      heartbeat_age_s: reconnecting ? 314 : 1,
      stale_after_s: 600,
      session: { cli: 'claude', session_id: fixtureLeadSession },
    },
  };
  // The reader observes an incumbent. No test session owns a mailbox to release.
  return `case "$1 $2" in
  'lead state') echo '${JSON.stringify(mbx)}' ;;
  'identity list') echo '{"identities":[]}' ;;
  'status '*) echo '{"identity":{"name":null,"state":"unbound"}}' ;;
  *) exit 9 ;;
esac`;
}
