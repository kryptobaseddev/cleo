-- T15771. The project brain already has this column (T13061).
-- Existing derivations cannot prove a replacement, so leave them unlinked.
-- The migration runner regenerates capture triggers for the new column.
ALTER TABLE main.brain_observations ADD COLUMN superseded_by TEXT;
