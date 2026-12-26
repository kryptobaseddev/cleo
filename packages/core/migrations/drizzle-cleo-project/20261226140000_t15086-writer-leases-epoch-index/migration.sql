-- T15086: covering index on _writer_leases (scope, lane, epoch) so per-lane
-- MAX(epoch) claim lookups run in O(log n) via COVERING INDEX instead of
-- scanning all rows in the table.
CREATE INDEX IF NOT EXISTS `ix_writer_leases_scope_lane_epoch`
  ON `_writer_leases` (`scope`, `lane`, `epoch`);
