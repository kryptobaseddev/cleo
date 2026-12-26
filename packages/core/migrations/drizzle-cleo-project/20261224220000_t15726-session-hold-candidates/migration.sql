-- T15726. Rebuilt transactionally from existing rows and maintained by SQLite,
-- including imports and changes that preserve both session id and end time.
-- The index stores keys only. A reader requires the matching predicate.
CREATE INDEX IF NOT EXISTS idx_tasks_sessions_hold_candidates
  ON tasks_sessions (status, ended_at, id)
  WHERE (CASE
    WHEN handoff_json IS NULL THEN 0
    WHEN NOT json_valid(handoff_json) OR instr(handoff_json, char(0)) THEN 1
    WHEN json_type(handoff_json) <> 'object' THEN 1
    ELSE json_remove(handoff_json, '$.knowledgeCoverage') GLOB '*[sSſ][tT][oO][pP][^a-zA-Z0-9]*'
      OR json_remove(handoff_json, '$.knowledgeCoverage') GLOB '*[hH][oO][lL][dD][^a-zA-Z0-9]*'
      OR instr(json_remove(handoff_json, '$.knowledgeCoverage'), '\u')
      OR instr(replace(json_remove(handoff_json, '$.knowledgeCoverage'), '"blockers":[]', ''), '"blockers"')
  END OR
  CASE
    WHEN debrief_json IS NULL THEN 0
    WHEN NOT json_valid(debrief_json) OR instr(debrief_json, char(0)) THEN 1
    WHEN json_type(debrief_json) <> 'object' THEN 1
    WHEN json_type(debrief_json, '$.handoff') <> 'object' THEN 1
    ELSE json_remove(debrief_json, '$.handoff.knowledgeCoverage', '$.decisions') GLOB '*[sSſ][tT][oO][pP][^a-zA-Z0-9]*'
      OR json_remove(debrief_json, '$.handoff.knowledgeCoverage', '$.decisions') GLOB '*[hH][oO][lL][dD][^a-zA-Z0-9]*'
      OR instr(json_remove(debrief_json, '$.handoff.knowledgeCoverage', '$.decisions'), '\u')
      OR instr(replace(json_remove(debrief_json, '$.handoff.knowledgeCoverage', '$.decisions'), '"blockers":[]', ''), '"blockers"')
  END);
