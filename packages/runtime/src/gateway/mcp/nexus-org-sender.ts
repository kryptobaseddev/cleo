/**
 * G11 (T14903): the org policy for the senders a `cleo cloud listen` host trusts.
 *
 * One Nexus deployment publishes relay keys that may be bound to an org (`org_id`), so a host serving org A must not
 * trust a key bound to org B. Three places enforce it, all built here so the CLI wires one object:
 * - `allowedSenderKeyIds`: the list the handler matches a sender key id against (org-filtered, or the operator's pins);
 * - `senderKeyIdOf`: the agentmbx row's signer, checked against the signing key's binding (org, and for a per-org key
 *   the `nexus-<org_slug>` host) at the moment the mail is opened, the live path of {@link verifiedCloudSigner};
 * - `keyIdForOrg`: the same org check for a bare key id (a mailbox with no envelope, e.g. relay-direct).
 *
 * Pins (`--signer-key`) replace the key-set-derived list but NOT the org check: a pinned key that Nexus publishes bound
 * to another org is refused; a pinned key Nexus does not publish is trusted because the operator named it. A key-set
 * outage throws (the mail stays unacked and is retried) rather than trusting a pin unchecked.
 *
 * A key with no `org_id` counts as the deployment's shared key. That is correct because a Nexus that predates G11
 * published only deployment-wide keys (no per-org key has ever existed), and a Nexus with per-org keys always publishes
 * `org_id` on them (it publishes `*` on the shared one); absence can therefore never mean "bound".
 */
import { type AgentMbxRpcMessageRow, verifiedCloudSigner } from './cleo-rpc-agentmbx.js';
import { type NexusCleoRpcVerifiers, nexusKeyBoundToOrg } from './nexus-jwks.js';

/** What the policy needs from the Nexus verifiers. */
export type NexusOrgKeySource = Pick<
  NexusCleoRpcVerifiers,
  'getSenderKeyIds' | 'getSenderKeyBinding'
>;

/** The org-bound sender policy of one host. */
export interface NexusOrgSenderPolicy {
  /** Key ids the handler accepts (pins, else the published keys not bound to another org). */
  allowedSenderKeyIds(): Promise<string[]> | string[];
  /** The verified signer key id of an agentmbx row, or null when its key may not speak for this org / host. */
  senderKeyIdOf(row: AgentMbxRpcMessageRow): Promise<string | null>;
  /** A bare key id, or null when its key may not speak for this org. */
  keyIdForOrg(keyId: string | null): Promise<string | null>;
}

/**
 * Build the org-bound sender policy.
 *
 * @param nexus - The Nexus key source.
 * @param o - The org this host serves and the operator's pinned signer keys, if any.
 * @returns The policy.
 */
export function createNexusOrgSenderPolicy(
  nexus: NexusOrgKeySource,
  o: { orgId: string; pins?: readonly string[] | undefined },
): NexusOrgSenderPolicy {
  const pins = o.pins ? new Set(o.pins) : null;
  return {
    allowedSenderKeyIds: () => (o.pins ? [...o.pins] : nexus.getSenderKeyIds({ orgId: o.orgId })),
    async senderKeyIdOf(row) {
      const signer = verifiedCloudSigner(row);
      if (!signer) return null;
      const keyBinding = await nexus.getSenderKeyBinding(signer.keyId);
      if (!keyBinding && pins?.has(signer.keyId)) return signer.keyId;
      return verifiedCloudSigner(row, { expectedOrgId: o.orgId, keyBinding })?.keyId ?? null;
    },
    async keyIdForOrg(keyId) {
      if (!keyId) return null;
      const b = await nexus.getSenderKeyBinding(keyId);
      if (!b && pins?.has(keyId)) return keyId;
      return nexusKeyBoundToOrg(b ?? undefined, o.orgId) ? keyId : null;
    },
  };
}
