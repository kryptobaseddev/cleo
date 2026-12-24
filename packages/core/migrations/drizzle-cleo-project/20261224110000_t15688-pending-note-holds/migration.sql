-- Only the task ids needing extraction, never a second copy of the notes.
-- Derived-maintenance triggers stay active on replay, including a keepVersion write.
CREATE TABLE IF NOT EXISTS tasks_pending_note_holds (
  task_id TEXT PRIMARY KEY NOT NULL REFERENCES tasks_tasks(id) ON DELETE CASCADE
);
--> statement-breakpoint
INSERT INTO tasks_pending_note_holds(task_id)
SELECT id FROM tasks_tasks WHERE notes_json IS NOT NULL AND notes_json <> '[]'
ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS tasks_note_holds_ai AFTER INSERT ON tasks_tasks
WHEN NEW.notes_json IS NOT NULL AND NEW.notes_json <> '[]'
BEGIN
  INSERT INTO tasks_pending_note_holds(task_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS tasks_note_holds_au AFTER UPDATE OF notes_json ON tasks_tasks
WHEN NEW.notes_json IS NOT OLD.notes_json
BEGIN
  INSERT INTO tasks_pending_note_holds(task_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
END;
