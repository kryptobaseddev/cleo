/**
 * Detached worker for the silent AgentMBX link (T15015), spawned by
 * `startAgentMbxLinkRefresh` (`cloud/agentmbx-link-refresh.ts`). Runs
 * {@link ensureAgentMbxLinked} once. No stdout: this process has no reader;
 * the outcome shows in `cleo cloud status` and `cleo doctor`.
 *
 * @task T15015
 */

import { ensureAgentMbxLinked } from './nexus-agentmbx-link.js';

await ensureAgentMbxLinked();
process.exit(0);
