import { statSync } from 'node:fs';
import { dirname } from 'node:path';
import { readDeclaredProjectIdentity, resolveCanonicalCleoDir } from '@cleocode/paths';
import { tryResolveCleoDir } from '../paths.js';
import { openCleoDbSnapshot } from './open-cleo-db.js';
import { getDbPath } from './sqlite.js';

type Row = { id: string; taskId: string; status: string; stamp: string };

// UNION also terminates on malformed containment cycles. The root is always bound.
const subtree = `WITH RECURSIVE branch(id) AS (
  SELECT id FROM tasks_tasks WHERE id = ?
  UNION SELECT t.id FROM tasks_tasks t JOIN branch b ON t.parent_id = b.id
)`;

function openView(path: string, workers: boolean, root: string | null, taskId?: string) {
  const file = statSync(path);
  const handle = openCleoDbSnapshot(path, { readOnly: true, applyPragmas: false });
  try {
    const sql = workers
      ? `SELECT id, task_id AS taskId, status,
           json_array(stopped_at, json_extract(metadata_json, '$.execution.state'),
             json_extract(metadata_json, '$.exitStatus')) AS stamp
         FROM tasks_agent_instances WHERE agent_type = 'executor' AND task_id IS NOT NULL
           AND CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.kind') = 'worker' END`
      : `SELECT id, id AS taskId, status,
           json_array(uid, updated_at, title, parent_id, priority, position, position_version,
             assignee, claimed_by_agent, claim_epoch, blocked_by) AS stamp
         FROM tasks_tasks WHERE status != 'archived'`;
    const scoped =
      root === null
        ? sql
        : `${subtree} ${sql} AND ${workers ? 'task_id' : 'id'} IN (SELECT id FROM branch)`;
    const query = handle.db.prepare(taskId === undefined ? scoped : scoped + ' AND task_id = ?');
    const bindings = [root, taskId].filter((id): id is string => typeof id === 'string');
    const version = handle.db.prepare('PRAGMA data_version');
    let last: number | undefined;
    let rows = new Map<string, Row>();
    return {
      users: 0,
      close: () => handle.close(),
      read() {
        const current = statSync(path);
        if (current.dev !== file.dev || current.ino !== file.ino) {
          // @sync-invariant none:local-only do not follow a replacement store across a live subscription
          throw new Error('Project store changed during subscription');
        }
        const next = Number(version.get()?.['data_version']);
        if (last !== next) {
          const fresh = new Map<string, Row>();
          for (const value of query.iterate(...bindings)) {
            const row = value as Row;
            fresh.set(row.id, row);
          }
          rows = fresh;
          last = next;
        }
        return rows;
      },
    };
  } catch (err) {
    handle.close();
    throw err;
  }
}

/**
 * One read-only view per live scope, shared across clients of this gateway.
 * These are invalidations, not a journal. Changes between polls coalesce and
 * clients reload the board on reconnect or when a batch exceeds their limit.
 */
export function createProjectEvents(cwd?: string) {
  const dir = tryResolveCleoDir(cwd);
  const path = dir && getDbPath(cwd);
  const identity = () =>
    dir ? (readDeclaredProjectIdentity(dirname(dir))?.projectId ?? null) : null;
  const projectId = identity();
  const views = new Map<string, ReturnType<typeof openView>>();
  return {
    projectId,
    matchesProject(id: string) {
      return id === projectId || (!!dir && !!projectId && resolveCanonicalCleoDir(id) === dir);
    },
    open(domain: string, root: string | null, taskId?: string) {
      if (!path || identity() !== projectId) {
        // @sync-invariant none:local-only a missing or changed project has no safe live cursor
        throw new Error('Gateway project unavailable');
      }
      const workers = domain === 'orchestrate';
      const key = JSON.stringify([domain, root, taskId]);
      const view = views.get(key) ?? openView(path, workers, root, taskId);
      views.set(key, view);
      view.users++;
      let closed = false;
      function close() {
        if (closed) return;
        closed = true;
        if (--view.users === 0) {
          views.delete(key);
          view.close();
        }
      }
      let previous: Map<string, Row>;
      try {
        previous = view.read();
      } catch (err) {
        close();
        throw err;
      }
      return {
        close,
        changes(limit: number) {
          const before = previous;
          previous = view.read();
          const events: Record<string, string>[] = [];
          if (previous === before) return events;
          for (const [id, row] of previous) {
            const old = before.get(id);
            if (old?.stamp === row.stamp && old.status === row.status) continue;
            if (events.length >= limit) return null;
            const { taskId, status } = row;
            events.push(
              workers
                ? { event: old ? 'worker.updated' : 'worker.created', taskId, workerId: id, status }
                : { event: old ? 'updated' : 'created', taskId, status },
            );
          }
          for (const [id, row] of before) {
            if (previous.has(id)) continue;
            if (events.length >= limit) return null;
            events.push(
              workers
                ? { event: 'worker.removed', taskId: row.taskId, workerId: id }
                : { event: 'removed', taskId: row.taskId },
            );
          }
          return events;
        },
      };
    },
  };
}
