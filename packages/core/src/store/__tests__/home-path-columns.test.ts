/**
 * Every text column of the project store that travels has a decision about home
 * directories (T16413): rewritten (`HOME_PATH_TEXT` in the table registry),
 * marked as kept (`HOME_PATH_KEPT`), or named here with the reason why it
 * travels as it is. A new column fails here.
 *
 * @task T16413
 */

import { describe, expect, it } from 'vitest';
import { SYNC_CATALOG } from '../sync/merge/sync-catalog.js';
import { stripRulesOf } from '../sync/strip-values.js';

/**
 * Why a column that is not rewritten travels as it is. A key or a reference
 * needs no entry, unless it is a path: it has to be the same text on every device. The ids of memory
 * page nodes can hold a path; they are their owner's alone (T16087).
 */
const KEPT: Readonly<Record<string, readonly string[]>> = {
  'other rows point at it': [
    'brain_weight_history.edge_from_id',
    'brain_weight_history.edge_to_id',
    'brain_plasticity_events.source_node',
    'brain_plasticity_events.target_node',
  ],
  'ids and numbers only': ['tasks_saved_records.links_json'],
  'a hash or a fixed word': ['tasks_saved_records.digest', 'tasks_saved_records.visibility'],
  'a path inside the repository': ['tasks_commit_files.old_path', 'tasks_commit_files.path'],
};

/** Names of ids, hashes, people, versions, fixed words and lists of these. */
const NAMES_NO_PATH = new RegExp(
  `(^|_)(${[
    'id|ids|uid|uids|sha|sha256|hash|fp|fingerprint|jti|key|token|slug|slugs|number|ref|refs|origin_hlc|hlc',
    'by|agent|identifier|handle|actor|approver|author|login|email|name|owner|peer|reserved_for',
    'status|state|type|kind|class|tier|scope|role|mode|level|format|category|stage|phase|size|priority|severity|color|outcome|action|validation_status|confidence|transport|method|gateway|source|trigger|domain|operation|provider|model|scheme|channel|projection|impact|label|tag|tags_json|labels_json',
    'version|current_node|iteration_counts|keywords|topics|related_tasks|sections_modified|applicable_types_json|task_ids|prs|parent_shas|branch_at_commit|tasks_completed_json|tasks_created_json|entry_ids|source_ids|source_table|supersedes|replaced_by|archive_reason|waiting_on|network|origin|result|expired_at|until|timestamp|last_activity|current_task|blocked_by|epic_lifecycle|assignee|target_table|url',
  ].join('|')})$`,
);

describe('home directories in synced text (T16413)', () => {
  it('every text column that travels is rewritten or has a reason', () => {
    const kept = new Set(Object.values(KEPT).flat());
    const undecided: string[] = [];
    const rewritten: string[] = [];
    const marked: string[] = [];
    for (const [table, entry] of Object.entries(SYNC_CATALOG.project)) {
      if (entry.sync !== 'rows') continue;
      const keys = new Set([
        ...(entry.identity.kind === 'natural' ? entry.identity.key : []),
        ...(entry.uniqueKeys ?? []).flatMap((k) => k.columns),
        ...(entry.references ?? []).map((r) => r.column),
      ]);
      for (const [column, fact] of Object.entries(entry.columns)) {
        const name = `${table}.${column}`;
        const homes = fact.strip?.some((p) => p.homePaths === true) === true;
        if (homes) {
          rewritten.push(name);
          // A key has to be the same text on every device.
          expect(keys.has(column), `${name} is part of a key`).toBe(false);
          expect(kept.has(name), `${name} has two decisions`).toBe(false);
          continue;
        }
        if (fact.strip?.some((p) => p.homePaths === 'kept')) {
          marked.push(name);
          expect(stripRulesOf('project', table)?.has(column) ?? false, name).toBe(false);
          continue;
        }
        const plain =
          !/TEXT|CHAR|JSON|^$/i.test(fact.type) || fact.timestamp || fact.onWire === false;
        const isKey = keys.has(column) && !/(^|_)path$/.test(column);
        if (plain || isKey || kept.delete(name) || NAMES_NO_PATH.test(column)) continue;
        if (!fact.strip) undecided.push(name);
      }
    }
    expect(undecided).toEqual([]);
    expect([...kept], 'no such column').toEqual([]);
    // The catalog marks them; the device sends them as written.
    expect(marked.sort()).toEqual([
      'conduit_attachment_versions.patch_text',
      'docs_publications.published_path',
      'tasks_task_acceptance_criteria.text',
      'tasks_tasks.acceptance_json',
      'tasks_tasks.title',
    ]);
    expect(rewritten).toEqual(
      expect.arrayContaining([
        'tasks_audit_log.details_json',
        'tasks_sessions.handoff_json',
        'tasks_session_handoff_entries.handoff_json',
        'tasks_tasks.notes_json',
        'tasks_tasks.verification_json',
        'docs_attachments.attachment_json',
        'brain_observations.narrative',
        // Their names alone would pass as fixed words.
        'tasks_saved_records.source',
        'tasks_saved_records.origin_json',
      ]),
    );
  });
});
