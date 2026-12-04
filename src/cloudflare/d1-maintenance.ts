export const EMPTY_DRAFT_TTL_MS = 24 * 60 * 60_000;
export const EXPIRED_SESSION_RETENTION_MS = 24 * 60 * 60_000;
export const CONSUMED_CHALLENGE_RETENTION_MS = 60 * 60_000;
export const LOGIN_ATTEMPTS_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const SECURITY_EVENTS_RETENTION_MS = 90 * 24 * 60 * 60_000;
export const SUPERSEDED_ANALYSIS_JOBS_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const MAX_SUPERSEDED_JOBS_PRUNE_BATCH = 500;

export interface CloudMaintenanceResult {
  emptyDraftsDeleted: number;
  loginChallengesDeleted: number;
  sessionsDeleted: number;
  loginAttemptsDeleted: number;
  securityEventsDeleted: number;
  supersededJobsDeleted: number;
}

const SUPERSEDED_TERMINAL_JOBS_CANDIDATE_SQL = `
  SELECT j.id, j.owner_id, j.status, j.created_at, j.started_at, j.finished_at
  FROM analysis_jobs AS j
  WHERE j.status NOT IN ('queued', 'running')
    AND j.created_at <= ?
    AND COALESCE(j.finished_at, j.created_at) <= ?
    AND NOT EXISTS (
      SELECT 1 FROM reviews
      WHERE reviews.status = 'analyzing' AND reviews.analysis_run_id = j.id
    )
    AND j.id <> COALESCE((
      SELECT latest.id FROM analysis_jobs AS latest
      WHERE latest.owner_id = j.owner_id AND latest.review_id = j.review_id
      ORDER BY latest.created_at DESC, latest.id DESC
      LIMIT 1
    ), '')
  ORDER BY j.created_at ASC, j.id ASC
  LIMIT ${MAX_SUPERSEDED_JOBS_PRUNE_BATCH}
`;

/**
 * Periodic D1 housekeeping:
 * - Removes empty drafts untouched for >= 24h (never touching reviews with images, OCR, reports, or active jobs).
 * - Removes expired or stale consumed login challenges.
 * - Removes expired or long-revoked sessions.
 * - Removes login_attempts older than 7 days.
 * - Removes security_events older than 90 days while keeping each user's latest login_succeeded event.
 * - Archives cumulative counts into analysis_job_stats_archive and removes up to 500 superseded terminal
 *   analysis_jobs older than 30 days (always retaining the newest job per review).
 */
export async function runCloudMaintenance(
  database: D1Database,
  now = Date.now(),
): Promise<CloudMaintenanceResult> {
  const draftCutoff = now - EMPTY_DRAFT_TTL_MS;
  const consumedChallengeCutoff = now - CONSUMED_CHALLENGE_RETENTION_MS;
  const sessionCutoff = now - EXPIRED_SESSION_RETENTION_MS;
  const attemptsCutoff = now - LOGIN_ATTEMPTS_RETENTION_MS;
  const securityEventsCutoff = now - SECURITY_EVENTS_RETENTION_MS;
  const supersededJobsCutoff = now - SUPERSEDED_ANALYSIS_JOBS_RETENTION_MS;

  const [drafts, challenges, sessions, attempts, securityEvents, , supersededJobs] = await database.batch([
    database.prepare(`
      DELETE FROM reviews
      WHERE status = 'draft'
        AND deleting_at IS NULL
        AND report IS NULL
        AND ocr_checkpoint IS NULL
        AND created_at <= ?
        AND updated_at <= ?
        AND NOT EXISTS (SELECT 1 FROM review_images WHERE review_images.review_id = reviews.id)
        AND NOT EXISTS (
          SELECT 1 FROM analysis_jobs
          WHERE analysis_jobs.review_id = reviews.id AND analysis_jobs.status IN ('queued', 'running')
        )
    `).bind(draftCutoff, draftCutoff),
    database.prepare(`
      DELETE FROM login_challenges
      WHERE expires_at <= ? OR (consumed_at IS NOT NULL AND consumed_at <= ?)
    `).bind(now, consumedChallengeCutoff),
    database.prepare(`
      DELETE FROM sessions
      WHERE expires_at <= ? OR (revoked_at IS NOT NULL AND revoked_at <= ?)
    `).bind(sessionCutoff, sessionCutoff),
    database.prepare(`
      DELETE FROM login_attempts
      WHERE attempted_at <= ?
    `).bind(attemptsCutoff),
    database.prepare(`
      DELETE FROM security_events
      WHERE created_at <= ?
        AND NOT (
          event_type = 'login_succeeded'
          AND user_id IS NOT NULL
          AND id = (
            SELECT latest_login.id FROM security_events AS latest_login
            WHERE latest_login.user_id = security_events.user_id
              AND latest_login.event_type = 'login_succeeded'
            ORDER BY latest_login.created_at DESC, latest_login.id DESC
            LIMIT 1
          )
        )
    `).bind(securityEventsCutoff),
    database.prepare(`
      INSERT INTO analysis_job_stats_archive (owner_id, jobs_succeeded, jobs_failed, last_job_at)
      SELECT cand.owner_id,
             COALESCE(SUM(CASE WHEN cand.status = 'succeeded' THEN 1 ELSE 0 END), 0),
             COALESCE(SUM(CASE WHEN cand.status = 'failed' THEN 1 ELSE 0 END), 0),
             MAX(COALESCE(cand.finished_at, cand.started_at, cand.created_at))
      FROM (${SUPERSEDED_TERMINAL_JOBS_CANDIDATE_SQL}) AS cand
      GROUP BY cand.owner_id
      ON CONFLICT(owner_id) DO UPDATE SET
        jobs_succeeded = analysis_job_stats_archive.jobs_succeeded + excluded.jobs_succeeded,
        jobs_failed = analysis_job_stats_archive.jobs_failed + excluded.jobs_failed,
        last_job_at = CASE
          WHEN analysis_job_stats_archive.last_job_at IS NULL THEN excluded.last_job_at
          WHEN excluded.last_job_at IS NULL THEN analysis_job_stats_archive.last_job_at
          ELSE MAX(analysis_job_stats_archive.last_job_at, excluded.last_job_at)
        END
    `).bind(supersededJobsCutoff, supersededJobsCutoff),
    database.prepare(`
      DELETE FROM analysis_jobs
      WHERE id IN (
        SELECT cand.id FROM (${SUPERSEDED_TERMINAL_JOBS_CANDIDATE_SQL}) AS cand
      )
    `).bind(supersededJobsCutoff, supersededJobsCutoff),
  ]);

  return {
    emptyDraftsDeleted: drafts?.meta.changes ?? 0,
    loginChallengesDeleted: challenges?.meta.changes ?? 0,
    sessionsDeleted: sessions?.meta.changes ?? 0,
    loginAttemptsDeleted: attempts?.meta.changes ?? 0,
    securityEventsDeleted: securityEvents?.meta.changes ?? 0,
    supersededJobsDeleted: supersededJobs?.meta.changes ?? 0,
  };
}
