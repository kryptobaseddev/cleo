/** Simulated provider identity used only for the fixture lead's checkpoint writes. */
export const fixtureLeadSession = 'fixture-lead-session';

/** Read-only AgentMBX responses for the disposable lead rehearsals. */
export function fixtureMailbox(projectId, online = true) {
  if (!/^[a-z0-9-]+$/.test(projectId)) throw Error('Invalid fixture project');
  const mbx = {
    key: projectId,
    epoch: 1,
    evidence: null,
    state: 'live',
    head: {
      agent: 'fixture-lead',
      host: 'fixture',
      kind: 'owner',
      authority: 'owner',
      exp: '2099-01-01T00:00:00.000Z',
    },
    liveness: {
      scope: 'native',
      state: 'active',
      authoritative: true,
      heartbeat_age_s: 1,
      stale_after_s: 600,
      session: { cli: 'claude', session_id: fixtureLeadSession },
    },
  };
  // The reader observes an incumbent. No test session owns a mailbox to release.
  return online
    ? `case "$1 $2" in
  'lead state') echo '${JSON.stringify(mbx)}' ;;
  'identity list') echo '{"identities":[]}' ;;
  'status '*) echo '{"identity":{"name":null,"state":"unbound"}}' ;;
  *) exit 9 ;;
esac`
    : 'exit 9';
}
