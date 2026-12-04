-- 纯增量维护归档统计与清理索引迁移：
-- 仅新建 analysis_job_stats_archive 累计归档表与增量查询索引，不删除、不重建任何已有表。
CREATE TABLE IF NOT EXISTS analysis_job_stats_archive (
  owner_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  jobs_succeeded INTEGER NOT NULL DEFAULT 0,
  jobs_failed INTEGER NOT NULL DEFAULT 0,
  last_job_at INTEGER
);

CREATE INDEX IF NOT EXISTS security_events_created_at_idx
  ON security_events(created_at);

CREATE INDEX IF NOT EXISTS security_events_user_login_idx
  ON security_events(user_id, created_at DESC, id DESC)
  WHERE event_type = 'login_succeeded' AND user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS analysis_jobs_terminal_cleanup_idx
  ON analysis_jobs(created_at, id)
  WHERE status NOT IN ('queued', 'running');
