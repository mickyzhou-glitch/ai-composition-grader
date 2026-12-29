import { PENDING_QUEUE_DISPATCH_CODE } from "./d1-analysis-jobs";
import { composeReviewGuidance } from "../grading-opinions/review-guidance";
import {
  listD1EssayOpinions,
  listD1EssayOpinionsByReview,
  listD1StandingOpinions,
  listD1StandingOpinionsByTitle,
} from "./d1-grading-opinions";
import { describeScopedOpinion, type OpinionScope, type StandingOpinionInput } from "../grading-opinions/standing-guidance";
import {
  assignmentConfigSchema,
  isParagraphEvaluationReport,
} from "../domain/contracts";
import { analysisModeForCheckpoint, type AnalysisMode } from "../ocr/analysis-mode";
import { readStoredOcrCheckpoint } from "../ocr/contracts";
import {
  enqueueReportStateSql,
  SUMMARY_TITLE_MAX_CHARS,
  truncateSummaryField,
} from "./review-summary-state";
import {
  formatRevisionTeacherGuidance,
  normalizeAssignmentTitle,
  REANALYSIS_SKIP_REASONS,
  type BatchReanalysisCommitItem,
  type BatchReanalysisCommitOptions,
  type BatchReanalysisCommitResult,
  type BatchReanalysisMatchedItem,
  type BatchReanalysisPreview,
  type BatchReanalysisSkippedItem,
  type BatchReanalysisSubmittedItem,
  type PublicAnalysisJobView,
  type ReanalysisSkipCode,
  type RejectReviewInput,
  type RejectReviewResult,
  type RevisionRequestInput,
  type RevisionRequestResult,
} from "../reanalysis/contracts";

export type D1ReanalysisStatement = D1PreparedStatement;

type D1Outcome = { meta?: { changes?: number } };

interface ReviewRow {
  id: string;
  status: string;
  student_name: string;
  class_name?: string | null;
  config: string;
  revision: number;
  image_revision: number;
  ocr_checkpoint: string | null;
  report: string | null;
  deleting_at: number | null;
  image_count: number;
  active_job?: number | boolean;
}

interface AssignmentRow {
  id: string;
  title: string;
  config?: string;
  updated_at: number | string;
}

const ANALYZABLE_STATUSES = ["draft", "ready_for_review", "exported", "failed", "rejected"] as const;

export class D1ReanalysisError extends Error {
  readonly code: ReanalysisSkipCode;
  readonly review?: { studentName: string; title: string };

  constructor(code: ReanalysisSkipCode, review?: { studentName: string; title: string }) {
    super(REANALYSIS_SKIP_REASONS[code]);
    this.name = "D1ReanalysisError";
    this.code = code;
    this.review = review;
  }
}

/** Internal failure boundary used to compensate jobs committed before a later item failed. */
export class D1ReanalysisBatchError extends Error {
  readonly submitted: BatchReanalysisSubmittedItem[];
  readonly jobIds: string[];
  readonly cause: unknown;

  constructor(submitted: BatchReanalysisSubmittedItem[], cause?: unknown) {
    super("D1_REANALYSIS_BATCH_FAILED");
    this.name = "D1ReanalysisBatchError";
    this.submitted = submitted.map((item) => ({ ...item }));
    this.jobIds = this.submitted.map(({ jobId }) => jobId);
    this.cause = cause;
  }
}

function skipped(
  reviewId: string,
  code: ReanalysisSkipCode,
  review?: { studentName: string; title: string },
): BatchReanalysisSkippedItem {
  return {
    reviewId,
    ...(review ? { studentName: review.studentName, title: review.title } : {}),
    code,
    reason: REANALYSIS_SKIP_REASONS[code],
  };
}

function resultRows<T>(result: { results?: T[] } | null | undefined): T[] {
  return result?.results ?? [];
}

function asEpoch(value: number | string): number {
  const epoch = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(epoch)) throw new TypeError("Invalid assignment timestamp");
  return epoch;
}

function asIso(value: number | string): string {
  return new Date(asEpoch(value)).toISOString();
}

function parsedReport(report: string | null): unknown {
  if (!report) return null;
  try {
    return JSON.parse(report);
  } catch {
    return null;
  }
}

function reanalysisMode(row: ReviewRow): AnalysisMode {
  const checkpoint = readStoredOcrCheckpoint(row.ocr_checkpoint, row.image_revision);
  const hasReadableV2Checkpoint = checkpoint?.version === 2
    && checkpoint.pages.length > 0
    && checkpoint.pages.every((page) => page.readable);
  const parsed = parsedReport(row.report);
  const requested = hasReadableV2Checkpoint && (row.report === null || isParagraphEvaluationReport(parsed))
    ? "content_only"
    : "full";
  return analysisModeForCheckpoint(requested, checkpoint);
}

function ocrGuard(mode: AnalysisMode): string {
  return mode === "content_only"
    ? `AND json_valid(ocr_checkpoint) = 1
          AND json_extract(ocr_checkpoint, '$.version') = 2
          AND json_extract(ocr_checkpoint, '$.sourceRevision') = image_revision`
    : "";
}

function configTitle(config: string): string {
  const value = typeof config === "string" ? JSON.parse(config) : config;
  return normalizeAssignmentTitle(assignmentConfigSchema.parse(value).title);
}

function safeTitle(config: string): string {
  try {
    return configTitle(config);
  } catch {
    return "";
  }
}

function publicReview(row: ReviewRow): { studentName: string; title: string } {
  return { studentName: row.student_name, title: configTitle(row.config) };
}

function isAnalyzable(status: string): boolean {
  return (ANALYZABLE_STATUSES as readonly string[]).includes(status);
}

function hasActiveJob(row: ReviewRow): boolean {
  return row.active_job === 1 || row.active_job === true;
}

function isActiveJobConflict(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = "code" in error ? String((error as Error & { code?: unknown }).code) : "";
  return (!code || code === "SQLITE_CONSTRAINT_UNIQUE" || code === "D1_ERROR" || code === "SQLITE_CONSTRAINT")
    && /UNIQUE constraint failed: analysis_jobs\.review_id|analysis_jobs_one_active_per_review_idx/iu.test(error.message);
}

function changes(outcome: D1Outcome | undefined): number {
  return outcome?.meta?.changes ?? 0;
}

function queuedJob(
  id: string,
  reviewId: string,
  now: number,
  mode: AnalysisMode,
): PublicAnalysisJobView {
  return {
    id,
    reviewId,
    mode,
    status: "queued",
    progressStage: "queued",
    message: null,
    createdAt: new Date(now).toISOString(),
    finishedAt: null,
  };
}

function inPlacePlaceholders(values: string[]): string {
  return values.map(() => "?").join(", ");
}

export class D1Reanalysis {
  constructor(private readonly database: D1Database) {}

  async preview(
    ownerId: string,
    reviewIds: string[],
    options: { requireSavedFramework?: boolean } = {},
  ): Promise<BatchReanalysisPreview> {
    if (reviewIds.length === 0) return { matched: [], skipped: [] };
    const requireSavedFramework = options.requireSavedFramework ?? true;
    const placeholders = inPlacePlaceholders(reviewIds);
    const reviewResult = await this.database.prepare(`
      SELECT reviews.id, reviews.status, reviews.student_name, reviews.config,
        reviews.revision, reviews.image_revision, reviews.ocr_checkpoint, reviews.report,
        reviews.deleting_at,
        COUNT(review_images.id) AS image_count
      FROM reviews
      LEFT JOIN review_images ON review_images.review_id = reviews.id
      WHERE reviews.owner_id = ? AND reviews.id IN (${placeholders})
      GROUP BY reviews.id
    `).bind(ownerId, ...reviewIds).all<ReviewRow>();
    const reviewsById = new Map(resultRows(reviewResult).map((row) => [row.id, row]));
    const ownedReviewIds = [...reviewsById.keys()];

    const activeReviewIds = new Set<string>();
    if (ownedReviewIds.length > 0) {
      const activeResult = await this.database.prepare(`
        SELECT review_id
        FROM analysis_jobs
        WHERE owner_id = ? AND review_id IN (${inPlacePlaceholders(ownedReviewIds)})
          AND status IN ('queued', 'running')
        GROUP BY review_id
      `).bind(ownerId, ...ownedReviewIds).all<{ review_id: string }>();
      for (const row of resultRows(activeResult)) activeReviewIds.add(row.review_id);
    }

    const assignmentResult = await this.database.prepare(`
      SELECT id, title, updated_at
      FROM saved_assignments
      WHERE owner_id = ?
      ORDER BY updated_at DESC, id DESC
    `).bind(ownerId).all<AssignmentRow>();
    const latestAssignmentByTitle = new Map<string, AssignmentRow>();
    for (const assignment of resultRows(assignmentResult)) {
      const title = normalizeAssignmentTitle(assignment.title);
      if (!latestAssignmentByTitle.has(title)) latestAssignmentByTitle.set(title, assignment);
    }

    const matched: BatchReanalysisMatchedItem[] = [];
    const skippedItems: BatchReanalysisSkippedItem[] = [];
    for (const reviewId of reviewIds) {
      const row = reviewsById.get(reviewId);
      if (!row) {
        skippedItems.push(skipped(reviewId, "REVIEW_NOT_FOUND"));
        continue;
      }
      const review = publicReview(row);
      let skipCode: ReanalysisSkipCode | null = null;
      if (row.deleting_at !== null) {
        skipCode = "REVIEW_UNAVAILABLE";
      } else if (Number(row.image_count) < 1) {
        skipCode = "IMAGES_MISSING";
      } else if (activeReviewIds.has(reviewId)) {
        skipCode = "ANALYSIS_ACTIVE";
      } else if (!isAnalyzable(row.status)) {
        skipCode = "REVIEW_UNAVAILABLE";
      }
      if (skipCode) {
        skippedItems.push(skipped(reviewId, skipCode, review));
        continue;
      }
      const assignment = latestAssignmentByTitle.get(review.title);
      if (!assignment && requireSavedFramework) {
        skippedItems.push(skipped(reviewId, "FRAMEWORK_NOT_FOUND", review));
        continue;
      }
      matched.push({
        reviewId,
        studentName: row.student_name,
        title: review.title,
        expectedRevision: row.revision,
        ...(assignment ? {
          assignmentId: assignment.id,
          assignmentUpdatedAt: asIso(assignment.updated_at),
        } : {}),
      });
    }
    return { matched, skipped: skippedItems };
  }

  async rejectReview(
    ownerId: string,
    reviewId: string,
    input: RejectReviewInput,
  ): Promise<RejectReviewResult> {
    const row = await this.readReview(ownerId, reviewId);
    this.assertRequestable(row, input.expectedRevision);
    const now = Date.now();
    const rejectionReason = input.reason.trim() || null;
    const rejectionChangeRequest = input.changeRequest.trim() || null;
    const updated = await this.database.prepare(`
      UPDATE reviews SET status = 'rejected',
        rejection_reason = ?, rejection_change_request = ?,
        analysis_run_id = NULL, teacher_reviewed_at = NULL,
        export_ready_version = NULL, export_blocked_reason = '审核不通过的作文不能导出',
        summary_state_key = CASE WHEN summary_state_key IS NULL THEN NULL ELSE (CAST(revision + 1 AS TEXT) || ':' || CAST(image_revision AS TEXT) || ':' || CAST(COALESCE(ocr_revision_cached, -1) AS TEXT) || ':' || CAST(COALESCE(report_ocr_revision, -1) AS TEXT) || ':rejected:-1') END,
        pdf_filename = NULL, pdf_path = NULL, pdf_revision = NULL, exported_at = NULL,
        revision = revision + 1, updated_at = ?
      WHERE id = ? AND owner_id = ? AND revision = ? AND deleting_at IS NULL
        AND status IN ('draft', 'ready_for_review', 'exported', 'failed', 'rejected')
        AND EXISTS (SELECT 1 FROM review_images WHERE review_id = reviews.id)
        AND NOT EXISTS (
          SELECT 1 FROM analysis_jobs
          WHERE review_id = reviews.id AND status IN ('queued', 'running')
        )
    `).bind(
      rejectionReason,
      rejectionChangeRequest,
      now,
      reviewId,
      ownerId,
      input.expectedRevision,
    ).run();
    if ((updated.meta?.changes ?? 0) !== 1) {
      await this.assertRequestable(await this.readReview(ownerId, reviewId), input.expectedRevision);
      throw new D1ReanalysisError("REVISION_CONFLICT");
    }
    return {
      id: reviewId,
      status: "rejected",
      revision: input.expectedRevision + 1,
      rejectionReason,
      rejectionChangeRequest,
    };
  }

  private async commitEnqueue(
    statements: D1ReanalysisStatement[],
    ownerId: string,
    reviewId: string,
    jobId: string,
    review?: D1ReanalysisError["review"],
  ): Promise<boolean> {
    try {
      const outcomes = await this.database.batch(statements);
      if (outcomes[0]?.meta && outcomes[1]?.meta) {
        return changes(outcomes[0]) === 1 && changes(outcomes[1]) === 1;
      }
      throw new Error("INCOMPLETE_BATCH_RESPONSE");
    } catch (error) {
      if (isActiveJobConflict(error)) throw new D1ReanalysisError("ANALYSIS_ACTIVE", review);
      // Only a lost response needs a second read. Never dispatch a competing job.
      const row = await this.database.prepare(`
        SELECT id FROM analysis_jobs WHERE id = ? AND owner_id = ? AND review_id = ? AND status = 'queued'
      `).bind(jobId, ownerId, reviewId).first<{ id: string }>();
      if (row?.id === jobId) return true;
      throw error;
    }
  }

  async requestRevision(
    ownerId: string,
    reviewId: string,
    input: RevisionRequestInput,
  ): Promise<RevisionRequestResult> {
    const row = await this.readReview(ownerId, reviewId);
    this.assertRequestable(row, input.expectedRevision);
    const jobId = crypto.randomUUID();
    const now = Date.now();
    const formattedGuidance = formatRevisionTeacherGuidance(input.commonIssue, input.contentSuggestion);
    const standingIssue = input.commonIssue ? describeScopedOpinion(input.commonIssue) : null;
    const essaySuggestion = input.contentSuggestion ? describeScopedOpinion(input.contentSuggestion) : null;
    const teacherGuidance = await this.mergedGuidance(ownerId, reviewId, configTitle(row!.config), formattedGuidance) ?? formattedGuidance;
    const mode = reanalysisMode(row!);
    const statements = this.requestStatements(
      ownerId,
      reviewId,
      input.expectedRevision,
      jobId,
      now,
      teacherGuidance,
      mode,
    );
    if (standingIssue) {
      // 本篇历史始终保留；教师在退回入口明确选择后才同时确认为同题长期规则。
      if (input.commonIssueScope === "standing") {
        statements.push(this.opinionStatement(ownerId, reviewId, row!, standingIssue, "standing", jobId, now));
      }
      statements.push(this.opinionStatement(ownerId, reviewId, row!, standingIssue, "essay", jobId, now));
    }
    if (essaySuggestion) {
      statements.push(this.opinionStatement(ownerId, reviewId, row!, essaySuggestion, "essay", jobId, now));
    }
    if (!await this.commitEnqueue(statements, ownerId, reviewId, jobId)) {
      await this.assertRequestable(await this.readReview(ownerId, reviewId), input.expectedRevision);
      throw new D1ReanalysisError("REVISION_CONFLICT");
    }
    return { newlyQueued: true, job: queuedJob(jobId, reviewId, now, mode) };
  }

  async commitBatch(
    ownerId: string,
    items: BatchReanalysisCommitItem[],
    options: BatchReanalysisCommitOptions = {},
  ): Promise<BatchReanalysisCommitResult> {
    if (items.length === 0) return { submitted: [], skipped: [] };
    const applyFramework = options.applyCurrentFramework === true;
    const submitted: BatchReanalysisCommitResult["submitted"] = [];
    const skippedItems: BatchReanalysisCommitResult["skipped"] = [];
    let preloaded: {
      assignments: AssignmentRow[];
      standingByTitle: Map<string, StandingOpinionInput[]>;
      essayByReview: Map<string, StandingOpinionInput[]>;
    };
    try {
      const [assignments, standingByTitle, essayByReview] = await Promise.all([
        applyFramework ? this.readAssignments(ownerId) : Promise.resolve([]),
        listD1StandingOpinionsByTitle(this.database, ownerId),
        listD1EssayOpinionsByReview(this.database, ownerId, items.map(({ reviewId }) => reviewId)),
      ]);
      preloaded = { assignments, standingByTitle, essayByReview };
    } catch (error) {
      throw new D1ReanalysisBatchError(submitted, error);
    }
    for (const item of items) {
      try {
        submitted.push(await this.commitOne(ownerId, item, applyFramework, preloaded));
      } catch (error) {
        if (error instanceof D1ReanalysisError) {
          skippedItems.push(skipped(item.reviewId, error.code, error.review));
          continue;
        }
        throw new D1ReanalysisBatchError(submitted, error);
      }
    }
    return { submitted, skipped: skippedItems };
  }

  async markDispatchFailed(ownerId: string, jobIds: string[]): Promise<void> {
    if (jobIds.length === 0) return;
    const now = Date.now();
    const statements: D1ReanalysisStatement[] = [];
    for (const jobId of jobIds) {
      statements.push(this.database.prepare(`
        UPDATE analysis_jobs
        SET status = 'failed', error_code = 'QUEUE_DISPATCH_FAILED', finished_at = ?
        WHERE id = ? AND owner_id = ? AND status = 'queued'
      `).bind(now, jobId, ownerId));
      statements.push(this.database.prepare(`
        UPDATE reviews
        SET status = 'failed', analysis_run_id = NULL, updated_at = ?,
          summary_state_key = CASE WHEN summary_state_key IS NULL THEN NULL ELSE (CAST(revision AS TEXT) || ':' || CAST(image_revision AS TEXT) || ':' || CAST(COALESCE(ocr_revision_cached, -1) AS TEXT) || ':' || CAST(COALESCE(report_ocr_revision, -1) AS TEXT) || ':failed:' || CAST(COALESCE(teacher_reviewed_at, -1) AS TEXT)) END
        WHERE owner_id = ? AND analysis_run_id = ? AND status = 'analyzing'
          AND EXISTS (
            SELECT 1 FROM analysis_jobs
            WHERE id = ? AND owner_id = ? AND review_id = reviews.id
              AND status = 'failed' AND error_code = 'QUEUE_DISPATCH_FAILED'
              AND finished_at = ?
          )
      `).bind(now, ownerId, jobId, jobId, ownerId, now));
    }
    await this.database.batch(statements);
  }

  private async commitOne(
    ownerId: string,
    item: BatchReanalysisCommitItem,
    applyFramework: boolean,
    preloaded?: {
      assignments: AssignmentRow[];
      standingByTitle: Map<string, StandingOpinionInput[]>;
      essayByReview: Map<string, StandingOpinionInput[]>;
    },
  ) {
    const row = await this.readReview(ownerId, item.reviewId);
    const review = this.assertCommitRequestable(row, item);
    if (applyFramework) {
      if (!item.assignmentId || !item.expectedAssignmentUpdatedAt) {
        throw new D1ReanalysisError("FRAMEWORK_NOT_FOUND", review);
      }
      const assignments = preloaded ? preloaded.assignments : await this.readAssignments(ownerId);
      const assignment = this.findAssignment(assignments, review.title);
      if (!assignment || assignment.id !== item.assignmentId || asIso(assignment.updated_at) !== item.expectedAssignmentUpdatedAt) {
        throw new D1ReanalysisError("FRAMEWORK_CHANGED", review);
      }
      if (assignment.config !== undefined) {
        assignmentConfigSchema.parse(JSON.parse(assignment.config));
      }
    }
    const assignmentUpdatedAt = applyFramework && item.expectedAssignmentUpdatedAt
      ? asEpoch(item.expectedAssignmentUpdatedAt)
      : null;
    const mode = reanalysisMode(row!);
    const jobId = crypto.randomUUID();
    const now = Date.now();
    const teacherGuidance = preloaded
      ? composeReviewGuidance(
          null,
          preloaded.standingByTitle.get(normalizeAssignmentTitle(review.title)) ?? [],
          preloaded.essayByReview.get(item.reviewId) ?? [],
        )
      : await this.mergedGuidance(ownerId, item.reviewId, review.title, null);
    const statements = this.commitStatements(
      ownerId,
      item,
      review.title,
      assignmentUpdatedAt,
      jobId,
      now,
      mode,
      teacherGuidance,
    );
    if (!await this.commitEnqueue(statements, ownerId, item.reviewId, jobId, review)) {
      await this.resolveCommitConflict(ownerId, item, applyFramework);
    }
    return { reviewId: item.reviewId, jobId, revision: row!.revision + 1 };
  }

  /**
   * requestRevision and commitBatch share this: every essay-scoped opinion of the review merged
   * old to new (all effective), the current submission last, plus standing rules of the same title.
   */
  private async mergedGuidance(ownerId: string, reviewId: string, title: string, current: string | null): Promise<string | null> {
    const [standing, essayOpinions] = await Promise.all([
      listD1StandingOpinions(this.database, ownerId, title),
      listD1EssayOpinions(this.database, ownerId, reviewId),
    ]);
    return composeReviewGuidance(current, standing, essayOpinions);
  }

  private async readReview(ownerId: string, reviewId: string): Promise<ReviewRow | null> {
    return this.database.prepare(`
      SELECT reviews.id, reviews.status, reviews.student_name, reviews.class_name, reviews.config,
        reviews.revision, reviews.image_revision, reviews.ocr_checkpoint, reviews.report,
        reviews.deleting_at,
        (SELECT COUNT(*) FROM review_images WHERE review_images.review_id = reviews.id) AS image_count,
        EXISTS (
          SELECT 1 FROM analysis_jobs
          WHERE analysis_jobs.review_id = reviews.id
            AND analysis_jobs.status IN ('queued', 'running')
        ) AS active_job
      FROM reviews
      WHERE reviews.id = ? AND reviews.owner_id = ?
    `).bind(reviewId, ownerId).first<ReviewRow>();
  }

  private async readAssignments(ownerId: string): Promise<AssignmentRow[]> {
    const result = await this.database.prepare(`
      SELECT id, title, config, updated_at
      FROM saved_assignments
      WHERE owner_id = ?
      ORDER BY updated_at DESC, id DESC
    `).bind(ownerId).all<AssignmentRow>();
    return resultRows(result);
  }

  private findAssignment(assignments: AssignmentRow[], title: string): AssignmentRow | undefined {
    return assignments.find((assignment) => normalizeAssignmentTitle(assignment.title) === title);
  }

  private assertRequestable(row: ReviewRow | null, expectedRevision: number): void {
    if (!row) throw new D1ReanalysisError("REVIEW_NOT_FOUND");
    if (row.deleting_at !== null) throw new D1ReanalysisError("REVIEW_UNAVAILABLE");
    if (row.revision !== expectedRevision) throw new D1ReanalysisError("REVISION_CONFLICT");
    if (Number(row.image_count) < 1) throw new D1ReanalysisError("IMAGES_MISSING");
    if (hasActiveJob(row)) throw new D1ReanalysisError("ANALYSIS_ACTIVE");
    if (!isAnalyzable(row.status)) throw new D1ReanalysisError("REVIEW_UNAVAILABLE");
  }

  private assertCommitRequestable(row: ReviewRow | null, item: BatchReanalysisCommitItem): { studentName: string; title: string } {
    if (!row) throw new D1ReanalysisError("REVIEW_NOT_FOUND");
    const review = publicReview(row);
    if (row.deleting_at !== null) throw new D1ReanalysisError("REVIEW_UNAVAILABLE", review);
    if (row.revision !== item.expectedRevision) throw new D1ReanalysisError("REVISION_CONFLICT", review);
    if (Number(row.image_count) < 1) throw new D1ReanalysisError("IMAGES_MISSING", review);
    if (hasActiveJob(row)) throw new D1ReanalysisError("ANALYSIS_ACTIVE", review);
    if (!isAnalyzable(row.status)) throw new D1ReanalysisError("REVIEW_UNAVAILABLE", review);
    return review;
  }

  private requestStatements(
    ownerId: string,
    reviewId: string,
    expectedRevision: number,
    jobId: string,
    now: number,
    teacherGuidance: string,
    mode: AnalysisMode,
  ): D1ReanalysisStatement[] {
    return [
      this.database.prepare(`
        UPDATE reviews SET status = 'analyzing', analysis_run_id = ?, teacher_reviewed_at = NULL,
          export_ready_version = NULL, export_blocked_reason = '尚未经过老师审核',
          ${enqueueReportStateSql("revisionRequest")},
          pdf_filename = NULL, pdf_path = NULL, pdf_revision = NULL, exported_at = NULL, updated_at = ?
        WHERE id = ? AND owner_id = ? AND revision = ? AND deleting_at IS NULL
          AND status IN ('draft', 'ready_for_review', 'exported', 'failed', 'rejected')
          AND EXISTS (SELECT 1 FROM review_images WHERE review_id = reviews.id)
          ${ocrGuard(mode)}
          AND NOT EXISTS (
            SELECT 1 FROM analysis_jobs
            WHERE review_id = reviews.id AND status IN ('queued', 'running')
          )
      `).bind(jobId, now, reviewId, ownerId, expectedRevision),
      this.database.prepare(`
        INSERT INTO analysis_jobs (
          id, review_id, owner_id, mode, status, attempt, available_at, lease_expires_at,
          progress_stage, error_code, message, teacher_guidance, created_at, started_at, finished_at
        )
        SELECT ?, reviews.id, reviews.owner_id, ?, 'queued', 0, ?, NULL,
          'queued', '${PENDING_QUEUE_DISPATCH_CODE}', NULL, ?, ?, NULL, NULL
        FROM reviews
        WHERE reviews.id = ? AND reviews.owner_id = ? AND reviews.analysis_run_id = ?
      `).bind(jobId, mode, now, teacherGuidance, now, reviewId, ownerId, jobId),
    ];
  }

  private commitStatements(
    ownerId: string,
    item: BatchReanalysisCommitItem,
    title: string,
    assignmentUpdatedAt: number | null,
    jobId: string,
    now: number,
    mode: AnalysisMode,
    teacherGuidance: string | null,
  ): D1ReanalysisStatement[] {
    // Only an explicit applyCurrentFramework overwrites reviews.config with the saved framework.
    const framework = assignmentUpdatedAt !== null;
    const configSet = framework
      ? `config = (
            SELECT config FROM saved_assignments
            WHERE id = ? AND owner_id = ? AND updated_at = ?
              AND TRIM(title) = TRIM(?)
            LIMIT 1
          ),`
      : "";
    const frameworkGuard = framework
      ? `AND EXISTS (
            SELECT 1 FROM saved_assignments
            WHERE id = ? AND owner_id = ? AND updated_at = ?
              AND TRIM(title) = TRIM(?)
          )`
      : "";
    const frameworkBindings = framework ? [item.assignmentId!, ownerId, assignmentUpdatedAt, title] : [];
    const summaryTitle = truncateSummaryField(title.trim(), SUMMARY_TITLE_MAX_CHARS);
    return [
      this.database.prepare(`
        UPDATE reviews SET
          ${configSet}
          summary_title = ?,
          revision = revision + 1, status = 'analyzing', analysis_run_id = ?,
          teacher_reviewed_at = NULL, export_ready_version = NULL,
          export_blocked_reason = '尚未经过老师审核',
          ${enqueueReportStateSql("batch")},
          pdf_filename = NULL, pdf_path = NULL,
          pdf_revision = NULL, exported_at = NULL, updated_at = ?
        WHERE id = ? AND owner_id = ? AND revision = ? AND deleting_at IS NULL
          AND status IN ('draft', 'ready_for_review', 'exported', 'failed', 'rejected')
          AND EXISTS (SELECT 1 FROM review_images WHERE review_id = reviews.id)
          ${ocrGuard(mode)}
          AND NOT EXISTS (
            SELECT 1 FROM analysis_jobs
            WHERE review_id = reviews.id AND status IN ('queued', 'running')
          )
          ${frameworkGuard}
      `).bind(
        ...frameworkBindings,
        summaryTitle,
        jobId,
        now,
        item.reviewId,
        ownerId,
        item.expectedRevision,
        ...frameworkBindings,
      ),
      this.database.prepare(`
        INSERT INTO analysis_jobs (
          id, review_id, owner_id, mode, status, attempt, available_at, lease_expires_at,
          progress_stage, error_code, message, teacher_guidance, created_at, started_at, finished_at
        )
        SELECT ?, reviews.id, reviews.owner_id, ?, 'queued', 0, ?, NULL,
          'queued', '${PENDING_QUEUE_DISPATCH_CODE}', NULL, ?, ?, NULL, NULL
        FROM reviews
        WHERE reviews.id = ? AND reviews.owner_id = ? AND reviews.analysis_run_id = ?
      `).bind(jobId, mode, now, teacherGuidance, now, item.reviewId, ownerId, jobId),
    ];
  }

  private opinionStatement(
    ownerId: string,
    reviewId: string,
    row: ReviewRow,
    opinion: NonNullable<ReturnType<typeof describeScopedOpinion>>,
    scope: OpinionScope,
    jobId: string,
    now: number,
  ): D1ReanalysisStatement {
    return this.database.prepare(`
      INSERT INTO grading_opinions (
        id, owner_id, body, reason, change_request, paragraph_label, category, scope,
        source_review_id, source_job_id, source_student_name, source_class_name, source_title,
        created_at, updated_at
      ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      WHERE EXISTS (
        SELECT 1 FROM analysis_jobs WHERE id = ? AND owner_id = ? AND review_id = ?
      )
    `).bind(
      crypto.randomUUID(),
      ownerId,
      opinion.body,
      "",
      opinion.text,
      opinion.paragraphLabel,
      opinion.category,
      scope,
      reviewId,
      jobId,
      row.student_name ?? "",
      row.class_name ?? "",
      safeTitle(row.config),
      now,
      now,
      jobId,
      ownerId,
      reviewId,
    );
  }

  private async resolveCommitConflict(ownerId: string, item: BatchReanalysisCommitItem, applyFramework: boolean): Promise<never> {
    const row = await this.readReview(ownerId, item.reviewId);
    this.assertCommitRequestable(row, item);
    const review = publicReview(row!);
    if (!applyFramework) throw new D1ReanalysisError("REVISION_CONFLICT", review);
    if (!item.assignmentId || !item.expectedAssignmentUpdatedAt) {
      throw new D1ReanalysisError("FRAMEWORK_NOT_FOUND", review);
    }
    const assignment = this.findAssignment(await this.readAssignments(ownerId), review.title);
    if (!assignment || assignment.id !== item.assignmentId || asIso(assignment.updated_at) !== item.expectedAssignmentUpdatedAt) {
      throw new D1ReanalysisError("FRAMEWORK_CHANGED", review);
    }
    throw new D1ReanalysisError("REVISION_CONFLICT", review);
  }
}
