-- T15770. A project can open the consolidated store before its first
-- BRAIN access. Declare the pointer here too. The migration reconciler
-- recognizes the existing column on projects already upgraded by T13061.
ALTER TABLE main.brain_observations ADD COLUMN superseded_by TEXT;
