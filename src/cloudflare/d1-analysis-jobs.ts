import { composeReviewGuidance } from "../grading-opinions/review-guidance";
import { opinionSourceTitle } from "../grading-opinions/grading-opinion-repository";
import { listD1EssayOpinions, listD1StandingOpinions } from "./d1-grading-opinions";
import { describePublicAnalysisFailure } from "../jobs/public-analysis-failure";
import { MAX_ANALYSIS_TEACHER_GUIDANCE_CHARS } from "../reanalysis/contracts";
import { analysisModeForCheckpoint } from "../ocr/analysis-mode";
import { ocrCheckpointSchema, type OcrCheckpoint } from "../ocr/contracts";
import { enqueueReportStateSql } from "./review-summary-state";
import type { AnalysisJobMode } from "./cloud-analysis-pipeline";

// Queue consumers stop at 15 minutes of wall time. xAI content calls may use
// that whole window; leave one extra minute so a response that arrives just
// before the platform stops the consumer can still be saved, and so the
// scheduled recovery does not fail a run that is still executing.
export const MAX_CLOUD_ANALYSIS_RUN_MS = 16 * 60_000;
/** Per-stage lease renewed on stage transitions and periodic heartbeats so crashed isolates recover faster than 16 minutes without killing long content runs. */
export const STAGE_LEASE_MS = 8 * 60_000;
export const STAGE_HEARTBEAT_INTERVAL_MS = 2 * 60_000;
// A healthy batch of essays can wait in the queue while earlier essays finish.
// Only recover queued jobs that have been waiting far past normal batch latency
// (e.g. a dropped or never-dispatched queue message).
export const MAX_CLOUD_ANALYSIS_QUEUE_WAIT_MS = 2 * 60 * 60_000;
export const PENDING_QUEUE_DISPATCH_CODE = "QUEUE_PENDING";
const QUEUE_SEND_BATCH_MAX = 100;

const stages = new Set(["queued", "reading_images", "saving_ocr", "generating_review", "mapping_annotations", "validating_result", "saving_result"]);
const statuses = new Set(["queued", "running", "succeeded", "failed", "canceled"]);

interface JobRow {
  id: string;
  review_id: string;
  mode?: string;
  status: string;
  progress_stage: string;
  error_code: string | null;
  message?: string | null;
  created_at: number;
  available_at?: number | null;
  started_at?: number | null;
  lease_expires_at?: number | null;
  finished_at: number | null;
}

export class D1AnalysisEnqueueConflictError extends Error {
  readonly code = "ANALYSIS_CONFLICT";
  readonly status = 409;

  constructor() {
    super("ANALYSIS_CONFLICT");
    this.name = "D1AnalysisEnqueueConflictError";
  }
}

function titleFromStoredConfig(config: unknown): string {
  if (typeof config !== "string" || !config) return opinionSourceTitle(config);
  try {
    return opinionSourceTitle(JSON.parse(config));
  } catch {
    return "";
  }
}

function view(row: JobRow) {
  if (!statuses.has(row.status) || !stages.has(row.progress_stage)) throw new TypeError("Invalid analysis job");
  const failure = row.status === "failed"
    ? describePublicAnalysisFailure({
      errorCode: row.error_code,
      progressStage: row.progress_stage,
      rawMessage: row.message,
    })
    : null;
  return {
    id: row.id, reviewId: row.review_id, mode: row.mode === "content_only" ? "content_only" : "full", status: row.status, progressStage: row.progress_stage,
    message: failure?.summary ?? (row.status === "canceled" ? "作文已删除或已到期，分析已取消" : null),
    detail: failure?.detail ?? null,
    createdAt: new Date(row.created_at).toISOString(), finishedAt: row.finished_at === null ? null : new Date(row.finished_at).toISOString(),
  };
}

export class D1AnalysisJobs {
  constructor(private readonly database: D1Database) {}

  async recoverExpired(
    now = Date.now(),
    scope?: { ownerId: string; reviewId: string },
  ): Promise<number> {
    const expired = `(
        (analysis_jobs.status = 'running' AND (
          (analysis_jobs.lease_expires_at IS NOT NULL AND analysis_jobs.lease_expires_at <= ?)
          OR COALESCE(analysis_jobs.started_at, analysis_jobs.created_at) <= ?
        ))
        OR (analysis_jobs.status = 'queued' AND COALESCE(analysis_jobs.available_at, analysis_jobs.created_at) <= ?)
      )
      ${scope ? "AND analysis_jobs.owner_id = ? AND analysis_jobs.review_id = ?" : ""}`;
    const bindings = [
      now,
      now - MAX_CLOUD_ANALYSIS_RUN_MS,
      now - MAX_CLOUD_ANALYSIS_QUEUE_WAIT_MS,
      ...(scope ? [scope.ownerId, scope.reviewId] : []),
    ];
    // D1 batch is atomic. Only release the review still owned by this job;
    // reports, OCR, annotations, and review revisions stay untouched.
    const results = await this.database.batch([
      this.database.prepare(`
        UPDATE reviews SET status = 'failed', analysis_run_id = NULL, updated_at = ?,
          summary_state_key = CASE WHEN summary_state_key IS NULL THEN NULL ELSE (CAST(revision AS TEXT) || ':' || CAST(image_revision AS TEXT) || ':' || CAST(COALESCE(ocr_revision_cached, -1) AS TEXT) || ':' || CAST(COALESCE(report_ocr_revision, -1) AS TEXT) || ':failed:' || CAST(COALESCE(teacher_reviewed_at, -1) AS TEXT)) END
        WHERE status = 'analyzing' AND EXISTS (
          SELECT 1 FROM analysis_jobs WHERE ${expired}
            AND analysis_jobs.id = reviews.analysis_run_id
            AND analysis_jobs.review_id = reviews.id AND analysis_jobs.owner_id = reviews.owner_id
        )
      `).bind(now, ...bindings),
      this.database.prepare(`
        UPDATE analysis_jobs SET status = 'failed', error_code = 'ANALYSIS_TIMEOUT',
          lease_expires_at = NULL, finished_at = ? WHERE ${expired}
      `).bind(now, ...bindings),
    ]);
    return results[1]?.meta.changes ?? 0;
  }

  async enqueue(
    ownerId: string,
    reviewId: string,
    input?: unknown,
    internalOptions?: { pendingQueueDispatch?: boolean },
  ): Promise<{ job: unknown; newlyQueued: boolean }> {
    const options = normalizeEnqueueInput(input);
    const initialErrorCode = internalOptions?.pendingQueueDispatch ? PENDING_QUEUE_DISPATCH_CODE : null;
    const guidance = options.teacherGuidance;
    const mode = options.mode;
    const existing = await this.active(ownerId, reviewId);
    const review = await this.database.prepare(`
      SELECT reviews.id, reviews.revision, reviews.image_revision, reviews.ocr_checkpoint,
        reviews.config, reviews.status, reviews.teacher_reviewed_at, reviews.report_ocr_revision, reviews.updated_at,
        reviews.export_ready_version, reviews.export_blocked_reason, reviews.summary_state_key,
        COUNT(review_images.id) AS image_count
      FROM reviews LEFT JOIN review_images ON review_images.review_id = reviews.id
      WHERE reviews.id = ? AND reviews.owner_id = ? AND reviews.deleting_at IS NULL GROUP BY reviews.id
    `).bind(reviewId, ownerId).first<{
      id: string;
      revision: number;
      image_revision: number;
      ocr_checkpoint: string | null;
      config?: string | null;
      status: string;
      teacher_reviewed_at: number | null;
      report_ocr_revision: number | null;
      updated_at: number;
      export_ready_version?: string | null;
      export_blocked_reason?: string | null;
      summary_state_key?: string | null;
      image_count: number;
    }>();
    if (!review) return { job: null, newlyQueued: false };
    if (existing) return { job: existing, newlyQueued: false };
    if (review.image_count < 1 || review.image_count > 4) throw new Error("IMAGES_REQUIRED");
    if (mode === "content_only") {
      const parsed = parseOcr(review.ocr_checkpoint);
      if (!parsed) {
        analysisModeForCheckpoint(mode, null);
        throw new TypeError("unreachable");
      }
      if (parsed.sourceRevision !== review.image_revision) throw new Error("OCR_NOT_FOUND");
      const checkpoint = parsed;
      analysisModeForCheckpoint(mode, checkpoint);
    }
    const [standingOpinions, essayOpinions] = await Promise.all([
      listD1StandingOpinions(this.database, ownerId, titleFromStoredConfig(review.config)),
      listD1EssayOpinions(this.database, ownerId, reviewId),
    ]);
    const storedGuidance = composeReviewGuidance(guidance, standingOpinions, essayOpinions);
    const id = crypto.randomUUID();
    const now = Date.now();
    let outcomes: D1Result<unknown>[];
    try {
      outcomes = await this.database.batch([
        this.database.prepare(`
          UPDATE reviews SET status = 'analyzing', analysis_run_id = ?,
            teacher_reviewed_at = NULL, export_ready_version = NULL,
            export_blocked_reason = CASE WHEN summary_state_key IS NULL THEN export_blocked_reason ELSE '尚未经过老师审核' END,
            ${enqueueReportStateSql("single")},
            updated_at = ?
          WHERE id = ? AND owner_id = ? AND deleting_at IS NULL AND revision = ?
            AND analysis_run_id IS NULL AND status = ? AND report_ocr_revision IS ?
            AND NOT EXISTS (
              SELECT 1 FROM analysis_jobs
              WHERE review_id = ? AND status IN ('queued', 'running')
            )
        `).bind(id, now, reviewId, ownerId, review.revision, review.status, review.report_ocr_revision, reviewId),
        this.database.prepare(`
          INSERT INTO analysis_jobs (
            id, review_id, owner_id, mode, status, attempt, available_at,
            lease_expires_at, progress_stage, error_code, message,
            teacher_guidance, created_at, started_at, finished_at
          )
          SELECT ?, ?, ?, ?, 'queued', 0, ?, NULL, 'queued', ?, NULL, ?, ?, NULL, NULL
          WHERE EXISTS (
            SELECT 1 FROM reviews
            WHERE id = ? AND owner_id = ? AND deleting_at IS NULL
              AND revision = ? AND analysis_run_id = ? AND status = 'analyzing'
          )
        `).bind(
          id, reviewId, ownerId, mode, now, initialErrorCode, storedGuidance, now,
          reviewId, ownerId, review.revision, id,
        ),
      ]);
    } catch (error) {
      const raced = await this.active(ownerId, reviewId);
      if (raced) return { job: raced, newlyQueued: false };
      throw error;
    }
    if (
      (outcomes[0]?.meta.changes ?? 0) !== 1
      || (outcomes[1]?.meta.changes ?? 0) !== 1
    ) {
      if (
        (outcomes[0]?.meta.changes ?? 0) === 1
        && (outcomes[1]?.meta.changes ?? 0) !== 1
      ) {
        await this.database.prepare(`
          UPDATE reviews SET status = ?, analysis_run_id = NULL, report_ocr_revision = ?,
            teacher_reviewed_at = ?, export_ready_version = ?, export_blocked_reason = ?, summary_state_key = ?, updated_at = ?
          WHERE id = ? AND owner_id = ? AND analysis_run_id = ? AND revision = ?
        `).bind(
          review.status,
          review.report_ocr_revision,
          review.teacher_reviewed_at,
          review.export_ready_version ?? null,
          review.export_blocked_reason ?? null,
          review.summary_state_key ?? null,
          review.updated_at,
          reviewId,
          ownerId,
          id,
          review.revision,
        ).run();
      }
      const raced = await this.active(ownerId, reviewId);
      if (raced) return { job: raced, newlyQueued: false };
      throw new D1AnalysisEnqueueConflictError();
    }
    const job = await this.byId(ownerId, id);
    return { job, newlyQueued: true };
  }

  private async active(ownerId: string, reviewId: string): Promise<unknown | null> {
    const query = this.database.prepare(`
      SELECT id, review_id, mode, status, progress_stage, error_code, message, created_at, available_at, started_at, lease_expires_at, finished_at
      FROM analysis_jobs
      WHERE owner_id = ? AND review_id = ? AND status IN ('queued', 'running')
      ORDER BY created_at DESC, id DESC LIMIT 1
    `).bind(ownerId, reviewId);
    let row = await query.first<JobRow>();
    if (row && isExpired(row)) {
      await this.recoverExpired(Date.now(), { ownerId, reviewId });
      row = await query.first<JobRow>();
    }
    return row ? view(row) : null;
  }

  async latest(ownerId: string, reviewId: string): Promise<unknown | null> {
    const query = this.database.prepare(`
      SELECT id, review_id, mode, status, progress_stage, error_code, message, created_at, available_at, started_at, lease_expires_at, finished_at FROM analysis_jobs
      WHERE owner_id = ? AND review_id = ? ORDER BY created_at DESC, id DESC LIMIT 1
    `).bind(ownerId, reviewId);
    let row = await query.first<JobRow>();
    if (row && isExpired(row)) {
      await this.recoverExpired(Date.now(), { ownerId, reviewId });
      row = await query.first<JobRow>();
    }
    return row ? view(row) : null;
  }

  async markPendingQueueDispatch(jobIds: readonly string[]): Promise<void> {
    if (jobIds.length === 0) return;
    await this.database.batch(
      jobIds.map((id) =>
        this.database.prepare(
          "UPDATE analysis_jobs SET error_code = ? WHERE id = ? AND status = 'queued'",
        ).bind(PENDING_QUEUE_DISPATCH_CODE, id),
      ),
    );
  }

  async dispatchPendingQueue(
    queue: { sendBatch(messages: Array<{ body: { jobId: string } }>): Promise<unknown> },
    limit = 50,
  ): Promise<number> {
    const { results = [] } = await this.database.prepare(`
      SELECT id FROM analysis_jobs
      WHERE status = 'queued' AND error_code = ?
      ORDER BY created_at ASC, id ASC
      LIMIT ?
    `).bind(PENDING_QUEUE_DISPATCH_CODE, limit).all<{ id: string }>();
    if (results.length === 0) return 0;

    const outcomes = await this.database.batch(
      results.map(({ id }) =>
        this.database.prepare(`
          UPDATE analysis_jobs SET error_code = NULL
          WHERE id = ? AND status = 'queued' AND error_code = ?
        `).bind(id, PENDING_QUEUE_DISPATCH_CODE),
      ),
    );
    const claimedIds = results
      .filter((_, index) => (outcomes[index]?.meta.changes ?? 0) === 1)
      .map(({ id }) => id);
    if (claimedIds.length === 0) return 0;

    let sent = 0;
    for (let offset = 0; offset < claimedIds.length; offset += QUEUE_SEND_BATCH_MAX) {
      const chunk = claimedIds.slice(offset, offset + QUEUE_SEND_BATCH_MAX);
      try {
        await queue.sendBatch(chunk.map((jobId) => ({ body: { jobId } })));
        sent += chunk.length;
      } catch (error) {
        await this.markPendingQueueDispatch(claimedIds.slice(offset));
        throw error;
      }
    }
    return sent;
  }

  private async byId(ownerId: string, id: string): Promise<unknown> {
    const row = await this.database.prepare(`SELECT id, review_id, mode, status, progress_stage, error_code, message, created_at, finished_at FROM analysis_jobs WHERE id = ? AND owner_id = ?`).bind(id, ownerId).first<JobRow>();
    if (!row) throw new Error("JOB_NOT_FOUND");
    return view(row);
  }
}

export function isRunningJobExpired(
  row: { started_at?: number | null; created_at: number; lease_expires_at?: number | null },
  now = Date.now(),
): boolean {
  if (typeof row.lease_expires_at === "number" && row.lease_expires_at <= now) {
    return true;
  }
  return (row.started_at ?? row.created_at) <= now - MAX_CLOUD_ANALYSIS_RUN_MS;
}

function isExpired(row: JobRow): boolean {
  const now = Date.now();
  if (row.status === "running") {
    return isRunningJobExpired(row, now);
  }
  if (row.status === "queued") {
    return (row.available_at ?? row.created_at) <= now - MAX_CLOUD_ANALYSIS_QUEUE_WAIT_MS;
  }
  return false;
}

function normalizeEnqueueInput(input: unknown): { mode: AnalysisJobMode; teacherGuidance: string | null } {
  const object = typeof input === "object" && input !== null ? input as Record<string, unknown> : null;
  const mode = object?.mode === undefined ? "full" : object.mode;
  if (mode !== "full" && mode !== "content_only") throw new TypeError("Invalid analysis mode");
  const rawGuidance = object ? object.teacherGuidance : input;
  if (rawGuidance === undefined || rawGuidance === null || rawGuidance === "") {
    return { mode, teacherGuidance: null };
  }
  if (
    typeof rawGuidance !== "string"
    || rawGuidance.trim().length > MAX_ANALYSIS_TEACHER_GUIDANCE_CHARS
  ) {
    throw new TypeError(
      `teacherGuidance must be at most ${MAX_ANALYSIS_TEACHER_GUIDANCE_CHARS} characters`,
    );
  }
  return { mode, teacherGuidance: rawGuidance.trim() || null };
}

function parseOcr(raw: string | null | undefined): OcrCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed = ocrCheckpointSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
