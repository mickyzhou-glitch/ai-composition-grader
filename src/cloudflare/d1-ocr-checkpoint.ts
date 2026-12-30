import type { VisionOcrResult } from "../ai/vision-ocr-adapter";
import {
  createOcrCheckpointV2,
  editOcrParagraphTexts,
  OcrCheckpointError,
  publicOcrView,
  readStoredOcrCheckpoint,
  type OcrCheckpoint,
  type OcrCheckpointV2,
  type OcrParagraphTextEdit,
  type PublicOcrView,
} from "../ocr/contracts";

export { OcrCheckpointError } from "../ocr/contracts";

interface OcrRow {
  image_revision: number;
  ocr_checkpoint: string | null;
  analysis_run_id: string | null;
}

export class D1OcrCheckpointRepository {
  constructor(private readonly database: D1Database) {}

  private readRow(ownerId: string, reviewId: string) {
    return this.database.prepare(
      "SELECT image_revision, ocr_checkpoint, analysis_run_id FROM reviews WHERE id = ? AND owner_id = ? AND deleting_at IS NULL",
    ).bind(reviewId, ownerId).first<OcrRow>();
  }

  async readInternal(ownerId: string, reviewId: string): Promise<OcrCheckpoint | null> {
    const row = await this.readRow(ownerId, reviewId);
    if (!row?.ocr_checkpoint) return null;
    return readStoredOcrCheckpoint(row.ocr_checkpoint, row.image_revision);
  }

  async saveRecognized(
    ownerId: string,
    reviewId: string,
    sourceRevision: number,
    result: VisionOcrResult,
    run?: { id: string; attempt: number },
  ): Promise<OcrCheckpointV2> {
    const checkpoint = createOcrCheckpointV2({
      sourceRevision,
      pages: result.pages,
      paragraphs: result.paragraphs,
    });
    // 在同一条 UPDATE 中读取旧版本并递增，避免并发识别或历史摘要未回填时复用版本号。
    const nextRevision = `(MAX(
      COALESCE(ocr_revision_cached, -1), COALESCE(report_ocr_revision, -1),
      CASE WHEN json_valid(ocr_checkpoint) THEN
        COALESCE(CAST(json_extract(ocr_checkpoint, '$.ocrRevision') AS INTEGER), -1)
      ELSE -1 END
    ) + 1)`;
    const unreadable = result.pages.some((page) => !page.readable);
    const save = this.database.prepare(`
      UPDATE reviews SET ocr_checkpoint = json_set(?, '$.ocrRevision', ${nextRevision}), report_ocr_revision = NULL,
        ocr_revision_cached = ${nextRevision}, export_ready_version = NULL,
        summary_state_key = CASE WHEN summary_state_key IS NULL THEN NULL ELSE (CAST(revision AS TEXT) || ':' || CAST(image_revision AS TEXT) || ':' || CAST(${nextRevision} AS TEXT) || ':-1:' || status || ':' || CAST(COALESCE(teacher_reviewed_at, -1) AS TEXT)) END
      WHERE id = ? AND owner_id = ? AND deleting_at IS NULL AND image_revision = ?
        ${unreadable ? "AND report IS NULL" : ""}
        ${!run ? "" : `AND analysis_run_id = ? AND EXISTS (
          SELECT 1 FROM analysis_jobs WHERE id = ? AND status = 'running' AND attempt = ?
            AND review_id = reviews.id AND owner_id = reviews.owner_id
        )`}
      RETURNING ocr_revision_cached
    `).bind(
      JSON.stringify(checkpoint), reviewId, ownerId, sourceRevision,
      ...(!run ? [] : [run.id, run.id, run.attempt]),
    );
    // Commit the post-OCR stage with the checkpoint. A crash between saving
    // and the next pipeline callback must not make an older OCR look current.
    type Saved = { ocr_revision_cached: number };
    const saved = !run ? await save.first<Saved>() : (await this.database.batch<Saved>([
      save,
      this.database.prepare(`
        UPDATE analysis_jobs SET progress_stage = ?
        WHERE id = ? AND attempt = ? AND status = 'running' AND review_id = ? AND owner_id = ?
          AND EXISTS (SELECT 1 FROM reviews WHERE id = analysis_jobs.review_id
            AND owner_id = analysis_jobs.owner_id AND analysis_run_id = analysis_jobs.id
            AND deleting_at IS NULL AND image_revision = ? ${unreadable ? "AND report IS NULL" : ""})
      `).bind(unreadable ? "saving_result" : "generating_review", run.id, run.attempt, reviewId, ownerId, sourceRevision),
    ]))[0].results[0];
    if (!saved) throw new OcrCheckpointError("IMAGE_REVISION_CONFLICT", 409);
    return { ...checkpoint, ocrRevision: saved.ocr_revision_cached };
  }

  async editParagraphTexts(
    ownerId: string,
    reviewId: string,
    expectedOcrRevision: number,
    edits: OcrParagraphTextEdit[],
    expectedImageRevision?: number,
  ): Promise<OcrCheckpointV2> {
    const row = await this.readRow(ownerId, reviewId);
    if (row && expectedImageRevision !== undefined && row.image_revision !== expectedImageRevision) {
      throw new OcrCheckpointError("IMAGE_REVISION_CONFLICT", 409);
    }
    if (row?.analysis_run_id != null) throw new OcrCheckpointError("OCR_REVISION_CONFLICT", 409);
    const current = row && readStoredOcrCheckpoint(row.ocr_checkpoint, row.image_revision);
    if (!current) throw new OcrCheckpointError("OCR_NOT_FOUND", 404);
    const next = editOcrParagraphTexts(
      current,
      expectedOcrRevision,
      edits,
      new Date().toISOString(),
    );
    const result = await this.database.prepare(`
      UPDATE reviews SET ocr_checkpoint = ?,
        ocr_revision_cached = ?,
        export_ready_version = NULL,
        export_blocked_reason = '批改报告基于旧版识别原文，请重新生成批改',
        summary_state_key = CASE WHEN summary_state_key IS NULL THEN NULL ELSE (CAST(revision AS TEXT) || ':' || CAST(image_revision AS TEXT) || ':' || CAST(CAST(? AS INTEGER) AS TEXT) || ':' || CAST(COALESCE(report_ocr_revision, -1) AS TEXT) || ':' || status || ':' || CAST(COALESCE(teacher_reviewed_at, -1) AS TEXT)) END
      WHERE id = ? AND owner_id = ? AND deleting_at IS NULL AND image_revision = ?
        AND analysis_run_id IS NULL AND json_extract(ocr_checkpoint, '$.ocrRevision') = ?
    `).bind(
      JSON.stringify(next), next.ocrRevision, next.ocrRevision, reviewId, ownerId, current.sourceRevision, expectedOcrRevision,
    ).run();
    if (result.meta.changes === 0) throw new OcrCheckpointError("OCR_REVISION_CONFLICT", 409);
    return next;
  }

  static publicView(checkpoint: OcrCheckpoint): PublicOcrView {
    return publicOcrView(checkpoint);
  }
}
