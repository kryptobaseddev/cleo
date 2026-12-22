CREATE TABLE tasks_task_v1_outbox (
  request_id TEXT PRIMARY KEY,
  sender TEXT NOT NULL,
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sent_message_id TEXT
);
--> statement-breakpoint
CREATE UNIQUE INDEX uq_tasks_task_v1_outbox_sender_task_seq
  ON tasks_task_v1_outbox(sender, task_id, seq);
--> statement-breakpoint
CREATE INDEX idx_tasks_task_v1_outbox_pending
  ON tasks_task_v1_outbox(sender, sent_message_id, seq);
