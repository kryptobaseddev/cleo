/**
 * The inputs, events, limits and sealed form of the split model: types and const data.
 *
 * Part of the pure, inert split model: see `nexus-device-split.ts`, which
 * re-exports the public surface. This file reads no file, opens no socket
 * and reads no clock.
 *
 * What this model is NOT yet bound to. It is an INERT model: nothing calls it.
 * `idempotentIntent`, `issuanceGeneration` and the mixed-version fence are
 * plain values the CALLER supplies; there is no signed server binding behind
 * them yet, so each must stay false (the fence: not cleared) until the frozen
 * server contract (revision 5) is implemented. An intent status carries no
 * signed owner, origin, revision or generation binding either. A purge cannot
 * succeed against today's server and must not be wired. "Verified" means
 * verified against the modelled shape; parity with the wire is provided only
 * through the key adapter (`nexusDeviceSplitKeyFingerprint`,
 * `nexusDeviceSplitWhoamiKeyFingerprints`). Sealed storage and the provenance
 * of a restored record belong to a separate later module.
 *
 * @task T16823
 * @task T14975
 */

import type {
  NexusDeviceSplitKeyFingerprints,
  NexusDeviceSplitServerContract,
  NexusDeviceSplitServerRefusal,
  NexusDeviceSplitState,
  NexusDeviceSplitTimestamps,
} from '@cleocode/contracts/nexus-device-split.js';
import type {
  NexusDeviceCurrentCredential,
  NexusDeviceEntry,
  NexusDeviceKeys,
} from './nexus-device.js';

/** How old each kind of observation may be, and how far two clocks may differ. */
export interface NexusDeviceSplitLimits {
  /** An E1 is not sent on a session this old or older (the server refuses one older than this). */
  readonly enrolSessionMaxAgeMs: number;
  /** The received error that showed the copied credential dead. */
  readonly oldCredentialObservationMaxAgeMs: number;
  /** The owner's assertion that this home is a copy. */
  readonly copyEvidenceMaxAgeMs: number;
  /** The owner's device list. */
  readonly deviceListMaxAgeMs: number;
  /** An enrolment intent status. */
  readonly intentStatusMaxAgeMs: number;
  /** An E2 answer for the new credential. */
  readonly whoamiMaxAgeMs: number;
  /** The device reads of a reconciliation. */
  readonly reconciliationMaxAgeMs: number;
  /** How far the server's clock may differ from the local one. */
  readonly serverClockSkewToleranceMs: number;
}

/** The default limits. Pass `{ limits }` to a function to narrow or widen one. */
export const NEXUS_DEVICE_SPLIT_LIMITS: NexusDeviceSplitLimits = Object.freeze({
  enrolSessionMaxAgeMs: 15 * 60_000,
  oldCredentialObservationMaxAgeMs: 5 * 60_000,
  copyEvidenceMaxAgeMs: 15 * 60_000,
  deviceListMaxAgeMs: 5 * 60_000,
  intentStatusMaxAgeMs: 2 * 60_000,
  whoamiMaxAgeMs: 2 * 60_000,
  reconciliationMaxAgeMs: 2 * 60_000,
  serverClockSkewToleranceMs: 5 * 60_000,
});

/** Options of the model's functions. */
export interface NexusDeviceSplitOptions {
  /** Limits that replace the defaults. */
  readonly limits?: Partial<NexusDeviceSplitLimits>;
}

/** Version of {@link NexusDeviceSplitPlain}. */
export const NEXUS_DEVICE_SPLIT_RECORD_VERSION = 1;

/** The literal a caller passes to assert it means to destroy the quarantined copy. */
export const NEXUS_DEVICE_SPLIT_PURGE_ASSERTION = 'destroy-quarantined-copied-credential';

/** The device file's entries, by origin then account, as the store holds them. */
export type NexusDeviceSplitDevices = Readonly<
  Record<string, Readonly<Record<string, NexusDeviceEntry>>>
>;

/**
 * The canonical slot of the account, as read under the store's lock. An
 * absent slot is its own variant; anything else that is not a verified read
 * is refused, never treated as empty.
 */
export type NexusDeviceSplitSlot =
  | {
      /** The store holds no entry for the origin and account. */
      readonly kind: 'absent';
      /** The read happened under the store's lock. */
      readonly readUnderLock: true;
    }
  | {
      /** The store holds this entry. */
      readonly kind: 'present';
      /** The read happened under the store's lock. */
      readonly readUnderLock: true;
      /** The entry, verbatim. */
      readonly entry: NexusDeviceEntry;
    };

/** What the server reports about one device to its owner's session. */
export interface NexusDeviceSplitDeviceFacts {
  /** The device id. */
  readonly deviceId: string;
  /** Its state. */
  readonly state: 'active' | 'signed-out' | 'revoked';
  /** Fingerprints of its keys. */
  readonly keys: NexusDeviceSplitKeyFingerprints;
  /** Its current credential's access, or `null` when it is not signed in. */
  readonly access: {
    /** The credential's profile. */
    readonly profile: string;
    /** The credential's scopes. */
    readonly scopes: readonly string[];
    /** The credential's server issuance time. */
    readonly signedInAt: string;
    /** When it expires if left idle. */
    readonly idleExpiresAt: string;
  } | null;
  /** The server's generation or issuance identifier, `null` when it supplies none. */
  readonly generation: string | null;
}

/**
 * What is known about the copied credential, and HOW it became known. Only
 * an error the client already received, carrying an explicit reason, lets a
 * split start.
 */
export type NexusDeviceSplitOldCredentialObservation =
  | {
      /** A 401 this home already received in ordinary use. */
      readonly source: 'received-error';
      /** When it was received. */
      readonly observedAt: string;
      /** 401 `credential-revoked`. */
      readonly kind: 'revoked';
      /** Its `revokedReason`. */
      readonly revokedReason: 'reenrolled' | 'rotated' | 'signed-out' | 'revoked';
    }
  | {
      /** A session-authenticated read of the copied device. Not sufficient alone. */
      readonly source: 'session-read';
      /** When it was read. */
      readonly observedAt: string;
      /** What the server reported. */
      readonly device: NexusDeviceSplitDeviceFacts;
    }
  | {
      /** A new call made with the copied credential. Always refused. */
      readonly source: 'probe-with-old-credential';
    }
  | {
      /** Nothing was observed. */
      readonly source: 'none';
      /** Why. */
      readonly cause:
        | 'io-error'
        | 'corrupt-read'
        | 'unsafe-read'
        | 'network-failure'
        | 'untyped-refusal';
    };

/** Trusted evidence, separate from the credential's state, that this home is a physical copy. */
export interface NexusDeviceSplitCopyEvidence {
  /** The owner explicitly asserted it. */
  readonly ownerAsserted: true;
  /** The attempt the assertion is bound to. */
  readonly attemptId: string;
  /** When the owner asserted it. */
  readonly assertedAt: string;
  /** Whether this computer's physical identity differs from the device's recorded one. */
  readonly physicalIdentity: 'mismatch' | 'unknown' | 'match';
}

/** The owner's devices, as a session-authenticated list gave them. */
export interface NexusDeviceSplitExistingDevices {
  /** How the list was obtained. */
  readonly source: 'session-device-list';
  /** When. */
  readonly observedAt: string;
  /** Every device of the account. */
  readonly devices: ReadonlyArray<{
    /** The device id. */
    readonly deviceId: string;
    /** Fingerprints of its keys. */
    readonly keys: NexusDeviceSplitKeyFingerprints;
  }>;
}

/** The compare-and-swap precondition on the copied entry. */
export interface NexusDeviceSplitExpected {
  /** The copied device id. */
  readonly oldDeviceId: string;
  /** Server id of the copied credential. */
  readonly oldCredentialId: string;
}

/** What {@link prepareNexusDeviceSplit} and {@link planNexusDeviceSplit} take. */
export interface NexusDeviceSplitPrepareInput {
  /** Local id of the attempt: a lowercase UUID, minted by the caller once. */
  readonly attemptId: string;
  /** API origin: `https://host[:port]`, lowercase, nothing else. */
  readonly origin: string;
  /** The account's id: a lowercase UUID, as the server mints it. */
  readonly userId: string;
  /** The account's canonical slot, read under the store's lock. */
  readonly currentSlot: NexusDeviceSplitSlot;
  /** The copied identity the caller expects to find. */
  readonly expected: NexusDeviceSplitExpected;
  /** The device id the caller independently read from the local store. */
  readonly observedLocalDeviceId: string;
  /** What is known about the copied credential, and how. */
  readonly oldCredential: NexusDeviceSplitOldCredentialObservation;
  /** Evidence that this home is a physical copy. */
  readonly copyEvidence: NexusDeviceSplitCopyEvidence;
  /** The owner's devices: the new identity must differ from every one. */
  readonly existingDevices: NexusDeviceSplitExistingDevices;
  /** The new device id, minted by the caller once. */
  readonly newDeviceId: string;
  /** The new key pairs, minted by the caller once. */
  readonly newKeys: NexusDeviceKeys;
  /** Now (ISO 8601). */
  readonly at: string;
}

/** Whether another binary version may act on the same CLEO home. Only an explicit `false` clears it. */
export interface NexusDeviceSplitMixedVersionFence {
  /** `true` when an older or newer binary may read or write this home. */
  readonly otherVersionsMayAct: boolean;
}

/**
 * E2 (`GET /v1/whoami`) made with the NEW credential: the fields of the
 * server's answer that verification reads, under the server's own names. The
 * answer also carries `organizations`, `entitlement`, the user's `email` and
 * `name`, the credential's `lastUsedAt` and `idleExpiresAt`, and more of the
 * device view; none of those is read.
 *
 * Where each compared fact comes from: the credential id, its issuance time,
 * profile and scopes, and the device's PUBLIC KEYS, state and `current` flag
 * all come from this answer, which only the new device credential can
 * obtain. Key FINGERPRINTS are never taken from here: they come from the
 * session-authenticated detail read ({@link NexusDeviceSplitDeviceFacts}) or
 * are computed from keys this home holds. Nothing is ever read with the
 * copied credential.
 */
export interface NexusDeviceSplitWhoami {
  /** How it was obtained: a call authenticated by the new device credential. */
  readonly source: 'whoami-new-credential';
  /** When the answer arrived (local clock). */
  readonly observedAt: string;
  /** The answer's `serverTime`. */
  readonly serverTime: string;
  /** `user`: the account the credential belongs to. */
  readonly user: {
    /** The account id. */
    readonly id: string;
  };
  /** `credential`: the caller. A session caller has `credentialId`, `profile` and `createdAt` null. */
  readonly credential: {
    /** What kind of caller the server saw. */
    readonly kind: 'device' | 'session' | 'oauth';
    /** The credential's id. */
    readonly credentialId: string | null;
    /** Its profile, as the device's policy leaves it. */
    readonly profile: string | null;
    /** Its scopes. */
    readonly scopes: readonly string[];
    /** Its server issuance time. */
    readonly createdAt: string | null;
  };
  /** `device`: the calling device's view, `null` unless a device credential called. */
  readonly device: {
    /** The device id. */
    readonly deviceId: string;
    /** Its Ed25519 public key (base64). */
    readonly signingPublicKey: string;
    /** Its X25519 public key (base64). */
    readonly encryptionPublicKey: string;
    /** Its state. */
    readonly state: 'active' | 'signed-out' | 'revoked';
    /** The profile of its current credential, `null` when it is not active. */
    readonly profile: string | null;
    /** Whether it is the device whose credential made the call. */
    readonly current: boolean;
  } | null;
}

/** An authoritative reconciliation: session-authenticated device reads and a fresh E2. */
export interface NexusDeviceSplitReconciliation {
  /** How the device facts were obtained. */
  readonly source: 'session-device-detail';
  /** When they were read. */
  readonly observedAt: string;
  /** The NEW device as the server reports it. */
  readonly newDevice: NexusDeviceSplitDeviceFacts;
  /** The COPIED device as the server reports it; needed only to purge. */
  readonly oldDevice: NexusDeviceSplitDeviceFacts | null;
  /** E2 with the new credential. */
  readonly whoami: NexusDeviceSplitWhoami;
}

/** What an idempotent enrolment intent or status says about this attempt. */
export type NexusDeviceSplitIntentStatus =
  | {
      /** The server committed an enrolment for the attempt. */
      readonly kind: 'committed';
      /** When the status was read. */
      readonly observedAt: string;
      /** The attempt it is keyed by. */
      readonly attemptId: string;
      /** The device it enrolled. */
      readonly deviceId: string;
      /** Fingerprints of the keys it enrolled. */
      readonly keys: NexusDeviceSplitKeyFingerprints;
      /** The id of the credential it committed. */
      readonly credentialId: string;
      /** That credential's server issuance time. */
      readonly issuedAt: string | null;
      /** The credential itself, when the status returns it. */
      readonly credential: NexusDeviceCurrentCredential | null;
    }
  | {
      /** The server committed nothing for the attempt. */
      readonly kind: 'not-committed';
      /** When the status was read. */
      readonly observedAt: string;
      /** The attempt it is keyed by. */
      readonly attemptId: string;
    }
  | {
      /** No answer. */
      readonly kind: 'unknown';
    };

/** The outcome of one E1 for the new id. */
export type NexusDeviceSplitEnrolOutcome =
  | {
      /** E1 answered 200 or 201 with a credential. */
      readonly kind: 'issued';
      /** The device id the answer names. */
      readonly deviceId: string;
      /** The issued credential, `createdAt` being the server's issuance time. */
      readonly credential: NexusDeviceCurrentCredential;
    }
  | {
      /** A timeout, a network error or a 5xx: the server may or may not have committed. */
      readonly kind: 'unknown';
    }
  | {
      /** The server rejected the session itself; this send committed nothing. */
      readonly kind: 'session-rejected';
    }
  | {
      /** A definitive refusal of the new id. */
      readonly kind: 'refused';
      /** HTTP status, 400 to 499. */
      readonly status: number;
      /** `details.reason`; mapped to a closed code, its text is not kept. */
      readonly reason: string | null;
    };

/** The outcome of E2 with the new credential. */
export type NexusDeviceSplitVerifyOutcome =
  | {
      /** E2 answered 200. */
      readonly kind: 'confirmed';
      /** The answer. */
      readonly whoami: NexusDeviceSplitWhoami;
    }
  | {
      /** No answer, or a refusal that states no reason. */
      readonly kind: 'unconfirmed';
      /** Which. */
      readonly cause: 'no-answer' | 'untyped-refusal';
    }
  | {
      /** 401 `credential-revoked` with an explicit reason: authoritative. */
      readonly kind: 'revoked';
      /** The reason. */
      readonly revokedReason: 'reenrolled' | 'rotated' | 'signed-out' | 'revoked';
    };

/** What {@link installNexusDeviceSplit} takes. */
export interface NexusDeviceSplitInstallInput {
  /** Now. */
  readonly at: string;
  /** The account's canonical slot, read under the SAME lock the write will hold. */
  readonly currentSlot: NexusDeviceSplitSlot;
  /** The authoritative reconciliation. */
  readonly reconciliation: NexusDeviceSplitReconciliation | null;
  /** What the server can state. */
  readonly serverContract: NexusDeviceSplitServerContract;
}

/** The install event: see {@link installNexusDeviceSplit}. */
export interface NexusDeviceSplitInstallEvent extends NexusDeviceSplitInstallInput {
  /** Make the new identity the canonical one. */
  readonly type: 'install';
}

/** What a purge must prove, beside its reconciliation. */
export interface NexusDeviceSplitPurgeProof {
  /** The caller's explicit assertion: {@link NEXUS_DEVICE_SPLIT_PURGE_ASSERTION}. */
  readonly assertion: typeof NEXUS_DEVICE_SPLIT_PURGE_ASSERTION;
  /** The copied identity, compared again. */
  readonly expected: NexusDeviceSplitExpected;
}

/**
 * An event of one split attempt. Every event names the send or the
 * credential it is about, so repeating it is a no-op, and carries the time
 * it happened at.
 */
export type NexusDeviceSplitEvent =
  | {
      /** E1 for the new id is about to be dispatched; record this BEFORE sending. */
      readonly type: 'send';
      /** 1 for the first dispatch, then one more each time. */
      readonly sendNumber: number;
      /** When the device-flow session used for this dispatch began. */
      readonly enrolSessionStartedAt: string;
      /** Now. */
      readonly at: string;
      /** What the server can state. A second send needs `idempotentIntent`. */
      readonly serverContract: NexusDeviceSplitServerContract;
      /** Whether another binary version may act on this home. */
      readonly mixedVersionFence: NexusDeviceSplitMixedVersionFence;
    }
  | {
      /** The enrol session of the latest send reached its age limit with no answer. */
      readonly type: 'expire-session';
      /** The latest send. */
      readonly sendNumber: number;
      /** Now. */
      readonly at: string;
    }
  | {
      /** E1 ended. */
      readonly type: 'response';
      /** The send this outcome belongs to. */
      readonly sendNumber: number;
      /** Now. */
      readonly at: string;
      /** What happened. */
      readonly outcome: NexusDeviceSplitEnrolOutcome;
    }
  | {
      /** Reconcile an unknown E1 outcome against what the server can state. */
      readonly type: 'reconcile';
      /** Now. */
      readonly at: string;
      /** What the server can state. */
      readonly serverContract: NexusDeviceSplitServerContract;
      /** The intent status; trusted only under `idempotentIntent`. */
      readonly status: NexusDeviceSplitIntentStatus;
    }
  | {
      /** E2 with the new credential ended. */
      readonly type: 'verify';
      /** Now. */
      readonly at: string;
      /** What happened. */
      readonly outcome: NexusDeviceSplitVerifyOutcome;
    }
  | NexusDeviceSplitInstallEvent
  | {
      /** Destroy the quarantined copy. Sends nothing. */
      readonly type: 'purge';
      /** Now. */
      readonly at: string;
      /** What the server can state. A purge needs `issuanceGeneration`. */
      readonly serverContract: NexusDeviceSplitServerContract;
      /** A current reconciliation covering BOTH devices. */
      readonly reconciliation: NexusDeviceSplitReconciliation | null;
      /** The assertion and the CAS. */
      readonly proof: NexusDeviceSplitPurgeProof;
    };

/**
 * A split record as plain data, SECRETS INCLUDED: the strict schema a later
 * stage seals to disk. No other key is allowed. Never print or log one.
 */
export interface NexusDeviceSplitPlain {
  /** {@link NEXUS_DEVICE_SPLIT_RECORD_VERSION}. */
  readonly version: 1;
  /** Local id of the attempt. */
  readonly attemptId: string;
  /** Normalized API origin. */
  readonly origin: string;
  /** The account's opaque id. */
  readonly userId: string;
  /** Digest binding the attempt to its account and to both identities as prepared. */
  readonly binding: string;
  /** The copied device id (canonical lowercase). */
  readonly oldDeviceId: string;
  /** Server id of the copied credential. */
  readonly oldCredentialId: string;
  /** Fingerprints of the copied keys. */
  readonly oldKeyFingerprints: NexusDeviceSplitKeyFingerprints;
  /** The copied entry, verbatim: an opaque secret. `null` once purged. */
  readonly quarantined: NexusDeviceEntry | null;
  /** The device id read from the local store when the attempt was prepared. */
  readonly observedLocalDeviceId: string;
  /** How the copied credential was shown to be displaced. */
  readonly displaced: {
    /** The `revokedReason` received. */
    readonly reason: 'reenrolled' | 'rotated';
    /** Always an error already received, never a new call. */
    readonly source: 'received-error';
    /** When it was received. */
    readonly observedAt: string;
  };
  /** The evidence that this home is a copy. */
  readonly copyEvidence: {
    /** When the owner asserted it. */
    readonly assertedAt: string;
    /** Always a mismatch. */
    readonly physicalIdentity: 'mismatch';
  };
  /** The one new device id of this attempt. */
  readonly newDeviceId: string;
  /** The new identity's key pairs, private keys included. */
  readonly newKeys: NexusDeviceKeys;
  /** Fingerprints of the new keys. */
  readonly newKeyFingerprints: NexusDeviceSplitKeyFingerprints;
  /** The server's credential for the new id, token included; `null` until held. */
  readonly newCredential: NexusDeviceCurrentCredential | null;
  /** The credential identity an authoritative status named, if any. */
  readonly reconciled: {
    /** Its id. */
    readonly credentialId: string;
    /** Its server issuance time. */
    readonly issuedAt: string;
  } | null;
  /** The server contract last recorded; `null` before the first send. */
  readonly serverContract: NexusDeviceSplitServerContract | null;
  /** Where the attempt stands. */
  readonly state: NexusDeviceSplitState;
  /** E1 dispatches so far. */
  readonly sendCount: number;
  /** When the enrol session last used began; `null` before the first send. */
  readonly enrolSessionStartedAt: string | null;
  /** The definitive refusal, in state `refused`. */
  readonly serverRefusal: NexusDeviceSplitServerRefusal | null;
  /** Step times. */
  readonly timestamps: NexusDeviceSplitTimestamps;
}

/** The server and home facts a plan is drawn under. */
export interface NexusDeviceSplitPlanFacts {
  /** What the server can state. */
  readonly serverContract: NexusDeviceSplitServerContract;
  /** Whether another binary version may act on this home. */
  readonly mixedVersionFence: NexusDeviceSplitMixedVersionFence;
}
