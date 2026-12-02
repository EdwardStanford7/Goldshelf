-- SQLite checks these child references even when deleting one entry by its ID.
CREATE INDEX idx_ranking_sessions_subject_entry ON ranking_sessions(subject_entry_id);
CREATE INDEX idx_repair_sessions_entry_a ON repair_sessions(entry_a_id) WHERE entry_a_id IS NOT NULL;
CREATE INDEX idx_repair_sessions_entry_b ON repair_sessions(entry_b_id) WHERE entry_b_id IS NOT NULL;
