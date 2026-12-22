import { z } from 'zod';

/** Host capabilities covered by the versioned host-plugin contract. */
export const HOST_CAPABILITY_IDS = [
  'tasks',
  'evidence',
  'goals',
  'identity',
  'presence',
  'hooks',
  'spawn',
  'resume',
  'context',
] as const;

/** One host capability identifier. */
export type HostCapabilityId = (typeof HOST_CAPABILITY_IDS)[number];

/** Zod schema for a host capability identifier. */
export const hostCapabilityIdSchema = z.enum(HOST_CAPABILITY_IDS);

/** Closed feature lists for every host capability. */
export const HOST_CAPABILITY_FEATURES = {
  tasks: ['cli', 'mcp', 'board-view'],
  evidence: ['worker-report', 'hook-receipt', 'goal-outcome'],
  goals: ['install', 'status', 'turn-end-tick', 'continuation'],
  identity: ['native-session-id', 'resumable-id', 'subagent-key', 'mailbox-claim'],
  presence: ['live-state', 'last-activity'],
  hooks: [
    'session-start',
    'prompt-submit',
    'pre-tool',
    'pre-tool-rewrite',
    'post-tool',
    'turn-end',
    'turn-end-block',
    'session-end',
    'subagent-start',
    'pre-compact',
  ],
  spawn: [
    'distinct-worker-session',
    'lead-tool-strip',
    'exact-stop',
    'observe',
    'mcp-profile',
    'model-choice',
    'parallel',
  ],
  resume: ['auto-deliver', 'after-compact'],
  context: [
    'instruction-file',
    'reference-expansion',
    'skills',
    'agent-definitions',
    'usage',
    'transcript',
  ],
} as const satisfies Record<HostCapabilityId, readonly string[]>;

/** A feature name from the closed list for a capability. */
export type HostCapabilityFeature<T extends HostCapabilityId = HostCapabilityId> =
  (typeof HOST_CAPABILITY_FEATURES)[T][number];

/** Zod schema for a provider detection pattern. */
export const hostDetectionPatternSchema = z.object({
  type: z.enum(['env', 'file', 'process', 'cli']),
  pattern: z.string().min(1),
  description: z.string().min(1),
});

/** Zod schema for one declared host capability. */
export const hostCapabilityDeclarationSchema = z.object({
  contracts: z.array(z.number().int().positive()),
  features: z.array(z.string().min(1)),
  reason: z.string().min(1).optional(),
  fallback: z.string().min(1).optional(),
  task: z
    .string()
    .regex(/^T\d+$/)
    .optional(),
});

/** A host's declared support for one capability. */
export type HostCapabilityDeclaration = z.infer<typeof hostCapabilityDeclarationSchema>;

/** Zod schema for the versioned host manifest. */
export const hostManifestSchema = z
  .object({
    schema: z.literal('cleo.host-manifest/v1'),
    hostId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
    kind: z.enum(['harness', 'workbench', 'goal-runtime']),
    lifecycle: z.enum(['active', 'frozen', 'discovery']),
    lifecycleReason: z.string().min(1).optional(),
    adapterVersion: z.string().min(1),
    testedHostVersions: z.string().min(1).nullable(),
    detection: z.array(hostDetectionPatternSchema),
    capabilities: z.record(hostCapabilityIdSchema, hostCapabilityDeclarationSchema),
  })
  .superRefine((manifest, context) => {
    if (manifest.lifecycle !== 'active' && !manifest.lifecycleReason) {
      context.addIssue({
        code: 'custom',
        path: ['lifecycleReason'],
        message: 'A frozen or discovery host must explain its lifecycle state',
      });
    }

    for (const capability of HOST_CAPABILITY_IDS) {
      const declaration = manifest.capabilities[capability];
      const allowed = HOST_CAPABILITY_FEATURES[capability] as readonly string[];
      const declared = new Set(declaration.features);
      for (const feature of declaration.features) {
        if (!allowed.includes(feature)) {
          context.addIssue({
            code: 'custom',
            path: ['capabilities', capability, 'features'],
            message: `Unknown ${capability} feature: ${feature}`,
          });
        }
      }
      const missing = allowed.filter((feature) => !declared.has(feature));
      if ((declaration.contracts.length === 0 || missing.length > 0) && !declaration.reason) {
        context.addIssue({
          code: 'custom',
          path: ['capabilities', capability, 'reason'],
          message: 'An unavailable or partial capability must explain its gap',
        });
      }
    }
  });

/** One versioned host manifest. */
export type HostManifest = z.infer<typeof hostManifestSchema>;

/** Zod schema for the result of probing one capability. */
export const hostCapabilityProbeSchema = z.object({
  status: z.enum(['passed', 'failed']),
  reason: z.string().min(1).optional(),
});

/** Observed result for one probed capability. */
export type HostCapabilityProbe = z.infer<typeof hostCapabilityProbeSchema>;

/** Zod schema for a read-only host probe. */
export const hostProbeResultSchema = z.object({
  hostPresent: z.boolean(),
  hostVersion: z.string().min(1).nullable(),
  versionTested: z.boolean(),
  probedAt: z.iso.datetime(),
  capabilities: z.partialRecord(hostCapabilityIdSchema, hostCapabilityProbeSchema),
});

/** Observed host facts used during negotiation. */
export type HostProbeResult = z.infer<typeof hostProbeResultSchema>;

/** Possible negotiated states for one host capability. */
export const hostNegotiationStateSchema = z.enum([
  'ready',
  'degraded',
  'unavailable',
  'unverified',
]);

/** Negotiated state for one host capability. */
export type HostNegotiationState = z.infer<typeof hostNegotiationStateSchema>;

/** Zod schema for one negotiated capability. */
export const hostCapabilityNegotiationSchema = z.object({
  state: hostNegotiationStateSchema,
  contract: z.number().int().positive().nullable(),
  missing: z.array(z.string().min(1)),
  reason: z.string().min(1).nullable(),
  fallback: z.string().min(1).nullable(),
  fix: z.string().min(1).nullable(),
});

/** Negotiated state and remediation for one capability. */
export type HostCapabilityNegotiation = z.infer<typeof hostCapabilityNegotiationSchema>;

/** Zod schema for a complete host negotiation report. */
export const hostNegotiationSchema = z.object({
  hostId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  hostVersion: z.string().min(1).nullable(),
  capabilities: z.record(hostCapabilityIdSchema, hostCapabilityNegotiationSchema),
  probedAt: z.iso.datetime(),
});

/** Complete versioned negotiation result for one host. */
export type HostNegotiation = z.infer<typeof hostNegotiationSchema>;
