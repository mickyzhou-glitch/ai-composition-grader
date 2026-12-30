import { composeReviewGuidance } from "../grading-opinions/review-guidance";
import { opinionSourceTitle } from "../grading-opinions/grading-opinion-repository";
import { listD1EssayOpinions, listD1StandingOpinions } from "./d1-grading-opinions";
import { describePublicAnalysisFailure } from "../jobs/public-analysis-failure";
import { MAX_ANALYSIS_TEACHER_GUIDANCE_CHARS } from "../reanalysis/contracts";
import { analysisModeForCheckpoint } from "../ocr/analysis-mode";
import { ocrCheckpointSchema, type OcrCheckpoint } from "../ocr/contracts";
import { enqueueReportStateSql } from "./review-summary-state";
import type { AnalysisJobMode } from "./cloud-analysis-pipeline";

// Allow recovery one extra minute beyond the 15-minute consumer limit.
// The consumer has a separate, shorter deadline for upstream calls.
export const MAX_CLOUD_ANALYSIS_RUN_MS = 16 * 60_000;
export const ANALYSIS_AI_BUDGET_MS = 14 * 60_000;
/** Per-stage lease renewed on stage transitions and periodic heartbeats so crashed isolates recover faster than 16 minutes without killing long content runs. */
export const STAGE_LEASE_MS = 90_000;
export const STAGE_HEARTBEAT_INTERVAL_MS = 30_000;
// Platform loss and upstream retries share a single extra execution.
export const MAX_ANALYSIS_RETRIES = 1;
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
  attempt?: number;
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
    const scoped = scope ? "AND analysis_jobs.owner_id = ? AND analysis_jobs.review_id = ?" : "";
    const scopeArgs = scope ? [scope.ownerId, scope.reviewId] : [];
    const owned = `reviews.id = analysis_jobs.review_id AND reviews.owner_id = analysis_jobs.owner_id
      AND reviews.analysis_run_id = analysis_jobs.id AND reviews.status = 'analyzing'
      AND reviews.deleting_at IS NULL`;
    const budgetCutoff = now - ANALYSIS_AI_BUDGET_MS;
    const firstStart = "COALESCE(analysis_jobs.started_at, analysis_jobs.created_at)";
    const recoverable = `analysis_jobs.status = 'running' AND analysis_jobs.attempt < ${MAX_ANALYSIS_RETRIES}
      AND analysis_jobs.lease_expires_at <= ? AND ${firstStart} > ?`;
    // Bound checkpoint parsing per cron tick. Jobs outside this page stay eligible
    // for the next tick, never falling through to the terminal timeout sweep.
    const { results } = await this.database.prepare(`
      SELECT analysis_jobs.id, attempt, lease_expires_at, progress_stage, image_revision, ocr_revision_cached,
        CASE WHEN progress_stage IN ('generating_review','mapping_annotations','validating_result','saving_result')
          THEN ocr_checkpoint END AS checkpoint
      FROM analysis_jobs JOIN reviews ON ${owned}
      WHERE ${recoverable} ${scoped}
      ORDER BY lease_expires_at, analysis_jobs.id LIMIT 10
    `).bind(now, budgetCutoff, ...scopeArgs).all<{
      id: string; attempt: number; lease_expires_at: number; progress_stage: string;
      image_revision: number; ocr_revision_cached: number | null; checkpoint: string | null;
    }>();
    const retries = results.map((row) => {
      const ocr = parseOcr(row.checkpoint);
      const reuse = ocr?.version === 2 && ocr.sourceRevision === row.image_revision
        && ocr.ocrRevision === row.ocr_revision_cached;
      return this.database.prepare(`
        UPDATE analysis_jobs SET status = 'queued', progress_stage = 'queued', attempt = attempt + 1,
          available_at = ?, started_at = ${firstStart}, lease_expires_at = NULL, error_code = ?,
          mode = CASE WHEN ? THEN 'content_only' ELSE mode END
        WHERE id = ? AND ${recoverable} AND attempt = ? AND lease_expires_at = ? AND progress_stage = ?
          AND EXISTS (SELECT 1 FROM reviews WHERE ${owned} AND image_revision = ? AND ocr_revision_cached IS ?)
      `).bind(now, PENDING_QUEUE_DISPATCH_CODE, Number(reuse), row.id, now, budgetCutoff, row.attempt,
        row.lease_expires_at, row.progress_stage, row.image_revision, row.ocr_revision_cached);
    });
    const expired = `(
        (analysis_jobs.status = 'running' AND (
          (analysis_jobs.lease_expires_at <= ? AND (analysis_jobs.attempt >= ${MAX_ANALYSIS_RETRIES}
            OR ${firstStart} <= ? OR NOT EXISTS (SELECT 1 FROM reviews WHERE ${owned})))
          OR ${firstStart} <= ?
        ))
        OR (analysis_jobs.status = 'queued' AND (
          COALESCE(analysis_jobs.available_at, analysis_jobs.created_at) <= ?
          OR (analysis_jobs.attempt > 0 AND analysis_jobs.started_at <= ?)
        ))
      ) ${scoped}`;
    const bindings = [now, budgetCutoff, now - MAX_CLOUD_ANALYSIS_RUN_MS,
      now - MAX_CLOUD_ANALYSIS_QUEUE_WAIT_MS, budgetCutoff, ...scopeArgs];
    // D1 batch is atomic. Only release the review still owned by this job;
    // reports, OCR, annotations, and review revisions stay untouched.
    const outcomes = await this.database.batch([
      ...retries,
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
    const requeued = outcomes.slice(0, retries.length).reduce((count, row) => count + row.meta.changes, 0);
    return requeued + (outcomes.at(-1)?.meta.changes ?? 0);
  }

  async enqueue(
    ownerId: string,
    reviewId: string,
    input?: unknown,
  ): Promise<{ job: unknown; newlyQueued: boolean }> {
    const options = normalizeEnqueueInput(input);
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
          id, reviewId, ownerId, mode, now, PENDING_QUEUE_DISPATCH_CODE, storedGuidance, now,
          reviewId, ownerId, review.revision, id,
        ),
      ]);
    } catch (error) {
      const raced = await this.active(ownerId, reviewId);
      if (raced) return { job: raced, newlyQueued: raced.id === id && raced.status === "queued" };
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
            AND NOT EXISTS (SELECT 1 FROM analysis_jobs WHERE id = reviews.analysis_run_id)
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
      if (raced) return { job: raced, newlyQueued: raced.id === id && raced.status === "queued" };
      throw new D1AnalysisEnqueueConflictError();
    }
    const job = view({
      id, review_id: reviewId, mode, status: "queued", progress_stage: "queued",
      error_code: PENDING_QUEUE_DISPATCH_CODE, created_at: now, finished_at: null,
    });
    return { job, newlyQueued: true };
  }

  private async active(ownerId: string, reviewId: string): Promise<ReturnType<typeof view> | null> {
    const query = this.database.prepare(`
      SELECT id, review_id, mode, status, progress_stage, error_code, message, created_at, available_at, attempt, started_at, lease_expires_at, finished_at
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
      SELECT id, review_id, mode, status, progress_stage, error_code, message, created_at, available_at, attempt, started_at, lease_expires_at, finished_at FROM analysis_jobs
      WHERE owner_id = ? AND review_id = ? ORDER BY created_at DESC, id DESC LIMIT 1
    `).bind(ownerId, reviewId);
    let row = await query.first<JobRow>();
    if (row && isExpired(row)) {
      await this.recoverExpired(Date.now(), { ownerId, reviewId });
      row = await query.first<JobRow>();
    }
    return row ? view(row) : null;
  }

  // Leave the durable marker in place through the send. If clearing it fails,
  // redelivery is safe because only one consumer can claim a queued attempt.
  async dispatchQueued(
    ids: readonly (string | { id: string; attempt: number })[],
    send: () => Promise<unknown>,
  ): Promise<void> {
    if (!ids.length) return;
    await send();
    await this.database.batch(ids.map((entry) => {
      const { id, attempt } = typeof entry === "string" ? { id: entry, attempt: 0 } : entry;
      return this.database.prepare(`
        UPDATE analysis_jobs SET error_code = NULL
        WHERE id = ? AND status = 'queued' AND error_code = ? AND attempt = ?
      `).bind(id, PENDING_QUEUE_DISPATCH_CODE, attempt);
    }));
  }

  async dispatchPendingQueue(
    queue: { sendBatch(messages: Array<{ body: { jobId: string } }>): Promise<unknown> },
    limit = 50,
  ): Promise<number> {
    const { results = [] } = await this.database.prepare(`
      SELECT id, attempt FROM analysis_jobs
      WHERE status = 'queued' AND error_code = ? AND (attempt > 0 OR created_at <= ?) AND available_at <= ?
      ORDER BY created_at ASC, id ASC
      LIMIT ?
    `).bind(PENDING_QUEUE_DISPATCH_CODE, Date.now() - 60_000, Date.now(), limit).all<{ id: string; attempt: number }>();
    for (let offset = 0; offset < results.length; offset += QUEUE_SEND_BATCH_MAX) {
      const chunk = results.slice(offset, offset + QUEUE_SEND_BATCH_MAX);
      await this.dispatchQueued(chunk, () => queue.sendBatch(chunk.map(({ id }) => ({ body: { jobId: id } }))));
    }
    return results.length;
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
    return (row.available_at ?? row.created_at) <= now - MAX_CLOUD_ANALYSIS_QUEUE_WAIT_MS
      || ((row.attempt ?? 0) > 0 && row.started_at != null && row.started_at <= now - ANALYSIS_AI_BUDGET_MS);
  }
  return false;
}

export class InvalidAnalysisInputError extends TypeError {}

function normalizeEnqueueInput(input: unknown): { mode: AnalysisJobMode; teacherGuidance: string | null } {
  const object = typeof input === "object" && input !== null ? input as Record<string, unknown> : null;
  const mode = object?.mode === undefined ? "full" : object.mode;
  if (mode !== "full" && mode !== "content_only") throw new InvalidAnalysisInputError("Invalid analysis mode");
  const rawGuidance = object ? object.teacherGuidance : input;
  if (rawGuidance === undefined || rawGuidance === null || rawGuidance === "") {
    return { mode, teacherGuidance: null };
  }
  if (
    typeof rawGuidance !== "string"
    || rawGuidance.trim().length > MAX_ANALYSIS_TEACHER_GUIDANCE_CHARS
  ) {
    throw new InvalidAnalysisInputError(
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
