/**
 * MCP `tools/list` generation from the OPERATIONS registry.
 *
 * The MCP tool surface is **default-deny**: only {@link OperationDef} entries
 * that explicitly set `mcpExposed: true` are surfaced. This replaces the legacy
 * `@cleocode/mcp-adapter`'s hand-maintained `ALL_TOOLS` array with a single
 * generation point driven by the canonical registry — promoting a new tool is
 * now one `mcpExposed: true` edit in `@cleocode/contracts`, not a fork-and-copy
 * into a standalone adapter.
 *
 * @task T11448
 * @epic T11254
 * @saga T11243
 */

import type { JsonSchema, OperationDef } from '@cleocode/contracts';
import {
  tasksAddBatchInputContract,
  tasksAddInputContract,
  tasksUpdateInputContract,
} from '@cleocode/contracts/operations/tasks.js';
import { OPERATIONS } from '../registry.js';
import { operationToToolName } from './tool-naming.js';
import type { McpInputProperty, McpTool } from './types.js';

/**
 * The subset of OPERATIONS surfaced over MCP (default-deny `mcpExposed` filter).
 *
 * @returns Every {@link OperationDef} with `mcpExposed === true`, in registry
 *   order. Empty when no operation opts in.
 */
export function exposedOperations(): OperationDef[] {
  return OPERATIONS.filter((op) => op.mcpExposed === true);
}

/**
 * The subset of {@link exposedOperations} that stdio MCP serves and executes.
 *
 * Approval-gated ops ({@link OperationDef.mcpApprovalRequired}, e.g.
 * `tasks.delete`) need an arg-bound, owner-signed confirm ticket that stdio has
 * no way to carry, so they are neither listed nor callable here; they are only
 * reachable through the host-side `cleo-rpc` handler.
 *
 * @returns Every exposed op that is not approval-gated, in registry order.
 */
export function stdioOperations(): OperationDef[] {
  return exposedOperations().filter((op) => op.mcpApprovalRequired !== true);
}

/**
 * Preserve the item shape from the canonical task schemas. The relation batch
 * supports both edge aliases. The other untyped arrays contain strings.
 */
function arrayItems(op: OperationDef, name: string): JsonSchema {
  const key = op.domain + '.' + op.operation;
  const schema = [tasksAddInputContract, tasksAddBatchInputContract, tasksUpdateInputContract].find(
    (contract) => contract.operation === key,
  )?.schema;
  const record = (value: unknown): value is JsonSchema =>
    typeof value === 'object' && value !== null && !Array.isArray(value);
  const fields = schema?.['properties'];
  const field = record(fields) ? fields[name] : undefined;
  if (record(field) && record(field['items'])) return field['items'];
  return { type: key === 'tasks.relates.add-batch' ? 'object' : 'string' };
}

/**
 * Build the MCP `inputSchema` for a single operation from its `params`.
 *
 * Hidden params (`hidden: true`) are excluded from the public tool surface,
 * matching the JSON Schema generation policy declared on the operation.
 *
 * @param op - The exposed operation definition.
 * @returns A JSON Schema object describing the tool's input.
 */
function buildInputSchema(op: OperationDef): McpTool['inputSchema'] {
  const properties: Record<string, McpInputProperty> = {};
  const required: string[] = [];

  for (const param of op.params ?? []) {
    if (param.hidden === true) continue;
    const prop: McpInputProperty = {
      type: param.type,
      ...(param.type === 'array' ? { items: arrayItems(op, param.name) } : {}),
      description: param.description,
    };
    if (param.enum !== undefined && param.enum.length > 0) {
      prop.enum = param.enum;
    }
    properties[param.name] = prop;
    if (param.required) required.push(param.name);
  }

  const schema: McpTool['inputSchema'] = { type: 'object', properties };
  if (required.length > 0) schema.required = required;
  return schema;
}

/**
 * Convert a single exposed {@link OperationDef} into its MCP tool definition.
 *
 * @param op - An operation with `mcpExposed === true`.
 * @returns The MCP {@link McpTool} (name + description + inputSchema).
 */
export function operationToMcpTool(op: OperationDef): McpTool {
  return {
    name: operationToToolName(op),
    description: op.description,
    inputSchema: buildInputSchema(op),
  };
}

/**
 * Generate the full MCP `tools/list` payload from the registry.
 *
 * @returns Every stdio-servable exposed operation (approval-gated ops excluded)
 *   rendered as an {@link McpTool}, in registry order (stable across calls).
 */
export function buildToolsList(): McpTool[] {
  return stdioOperations().map(operationToMcpTool);
}
