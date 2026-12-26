/**
 * emit-schemas.mjs — JSON Schema emitter for @cleocode/contracts
 *
 * Emits JSON Schema files at packages/contracts/schemas/*.schema.json
 * for LLM agent consumption. Uses Zod v4's native toJSONSchema() method.
 *
 * Schemas emitted:
 *   - Task            → task.schema.json          (built from Zod-compatible subset)
 *   - AcceptanceGate  → acceptance-gate.schema.json
 *   - Attachment      → attachment.schema.json
 *   - GateResult      → gate-result.schema.json
 *   - TaskEvidence    → task-evidence.schema.json
 *   - GoalContract    → goal-contract.schema.json   (goal/v1, T15397)
 *
 * @epic T760
 * @task T803
 * @fix T1702 — replaced broken zod-to-json-schema (Zod v3 only) with native Zod v4 toJSONSchema()
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// ─── Locate the schemas output directory ─────────────────────────────────────

const __dirname = dirname(fileURLToPath(import.meta.url));
const schemasDir = resolve(__dirname, '..', 'schemas');

// Import Zod schemas from compiled dist (this script runs post-build)
const {
  acceptanceGateSchema,
  acceptanceGateResultSchema,
  attachmentSchema,
  gateResultDetailsSchema,
  taskEvidenceSchema,
} = await import('../dist/index.js');
// Imported from its own module: the goal/v1 schema stays out of the barrel so
// the CLI's barrel-loading probes gain no module (gate 39, T15397).
const { goalContractSchema } = await import('../dist/goal-contract-schema.js');

// ─── Task schema (built manually from field-level schemas) ────────────────────
// Task is a complex interface, not fully Zod-backed. We emit a JSON Schema
// that describes the machine-verifiable subset relevant to LLM tool-use.
const { z } = await import('zod');

const taskSummarySchema = z.object({
  id: z.string().describe('Task identifier (e.g. "T801")'),
  title: z.string().min(1).describe('Short task title'),
  status: z
    .enum(['todo', 'in-progress', 'done', 'blocked', 'cancelled', 'archived'])
    .describe('Current task status'),
  priority: z.enum(['critical', 'high', 'medium', 'low']).optional().describe('Task priority'),
  size: z.enum(['small', 'medium', 'large']).optional().describe('Task size estimate'),
  type: z.enum(['epic', 'task', 'subtask']).optional().describe('Task hierarchy type'),
  parentId: z.string().nullable().optional().describe('Parent task ID'),
  acceptance: z
    .array(z.union([z.string().min(1), acceptanceGateSchema]))
    .describe('Acceptance criteria: free-text strings or structured AcceptanceGate objects'),
});

// ─── Schema registry ──────────────────────────────────────────────────────────

const schemaMap = {
  'task.schema.json': {
    schema: taskSummarySchema,
    title: 'Task',
    description: 'CLEO task summary — machine-verifiable fields for LLM tool-use',
  },
  'acceptance-gate.schema.json': {
    schema: acceptanceGateSchema,
    title: 'AcceptanceGate',
    description: 'Machine-verifiable acceptance gate attached to a CLEO task',
  },
  'attachment.schema.json': {
    schema: attachmentSchema,
    title: 'Attachment',
    description: 'Content artifact (file, URL, blob, llms-txt, or llmtxt-doc) attachable to a CLEO owner',
  },
  'gate-result.schema.json': {
    schema: acceptanceGateResultSchema,
    title: 'GateResult',
    description: 'Observed acceptance-gate result with optional explicit verification binding',
    comment: 'Shape only: authoritative runtime acceptanceGateResultSchema also checks cross-field consistency. JSON Schema validation is not proof of authentic execution, persistence, task ownership or current artifact freshness.',
  },
  'gate-result-details.schema.json': {
    schema: gateResultDetailsSchema,
    title: 'GateResultDetails',
    description: 'Kind-specific detail payload for a GateResult — discriminated by kind',
  },
  'task-evidence.schema.json': {
    schema: taskEvidenceSchema,
    title: 'TaskEvidence',
    description: 'Typed evidence artifact attached to a verification record — discriminated by kind',
  },
  'goal-contract.schema.json': {
    schema: goalContractSchema,
    title: 'GoalContract',
    description: 'A parsed goal/v1 contract (CLEO Goal src/contract/types.ts, field for field)',
    comment: 'Describes the normalised contract core/goal/contract parseContract returns (wallMs, integer tokens, defaults filled), not the laxer raw goal.yaml; the lock is the sha256 of the raw goal.yaml bytes.',
  },
};

// ─── Emit ─────────────────────────────────────────────────────────────────────

mkdirSync(schemasDir, { recursive: true });

/** @param {unknown} schema */
function toJsonSchema(schema) {
  // Zod v4 exposes toJSONSchema() natively — use it directly.
  // This replaces the broken zod-to-json-schema v3 bridge which returned
  // empty `{}` stubs for every Zod v4 schema object (T1702).
  if (schema && typeof schema === 'object' && typeof schema.toJSONSchema === 'function') {
    return schema.toJSONSchema({ unrepresentable: 'any' });
  }
  throw new Error(
    `Schema does not expose toJSONSchema(). ` +
    `Ensure all schemas are Zod v4 objects (zod >= 4.0.0).`,
  );
}

let emitted = 0;
for (const [filename, { schema, title, description, comment }] of Object.entries(schemaMap)) {
  const jsonSchema = toJsonSchema(schema);

  // Augment top-level metadata (title/description may not be in the Zod schema itself)
  const output = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title,
    description,
    ...(comment ? { $comment: comment } : {}),
    ...jsonSchema,
  };

  const outPath = resolve(schemasDir, filename);
  writeFileSync(outPath, JSON.stringify(output, null, 2) + '\n');
  console.log(`  emitted: schemas/${filename}`);
  emitted++;
}

console.log(`\nDone — ${emitted} schema files written to packages/contracts/schemas/`);
