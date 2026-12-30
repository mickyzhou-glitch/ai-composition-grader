// @vitest-environment node
import { composeReviewGuidance } from "../grading-opinions/review-guidance";
import { afterEach, describe, expect, it, vi } from "vitest";

import { d1Shim, migratedDatabase } from "../../test/d1-sqlite-shim";
import worker, { savePipelineResult } from "../../worker/index";
import { CompositionReviewAdapter } from "../ai/composition-review-adapter";
import { VisionOcrAdapter } from "../ai/vision-ocr-adapter";
import { D1AnalysisJobs } from "./d1-analysis-jobs";
import { sessionTokenHashFromRequest } from "./worker-auth-routes";
import { D1ImageWriter } from "./d1-image-writer";
import { D1OcrCheckpointRepository } from "./d1-ocr-checkpoint";
import { D1Reanalysis } from "./d1-reanalysis";
import { D1ReviewReader } from "./d1-review-reader";
import { D1ReviewWriter } from "./d1-review-writer";

const config = JSON.stringify({
  title: "我的老师", grade: "六年级", writingRequirements: "叙事", targetCharacters: 600,
  structureRequirements: "完整", scoringFocus: "细节", templateType: "custom",
});

const checkpointV2 = JSON.stringify({
  version: 2,
  sourceRevision: 3,
  ocrRevision: 1,
  editedAt: "2026-08-27T08:00:00.000Z",
  pages: [{
    pageIndex: 0,
    text: "老师修正后的第一段。",
    readable: true,
    warnings: [],
    blocks: [{ text: "原始分块", x: 0.1, y: 0.2, width: 0.5, height: 0.08 }],
  }],
  paragraphs: [{
    id: "paragraph-1",
    paragraphIndex: 0,
    text: "老师修正后的第一段。",
    segments: [{
      pageIndex: 0,
      text: "原始分段文字",
      x: 0.1,
      y: 0.2,
      width: 0.5,
      height: 0.08,
    }],
  }],
});

const paragraphReport = JSON.stringify({
  version: 2,
  themeFit: "fits",
  themeReason: "紧扣主题。",
  personalizedComment: "文章真诚。",
  painPoints: [],
  commonIssues: [],
  revisionSuggestions: [],
  grade: "A",
  diagnostics: {
    authenticityAndRelevance: { finding: "真实。", action: "保留。" },
    materialAndDetails: { finding: "细节充分。", action: "保留。" },
    structure: { finding: "结构完整。", action: "保留。" },
    language: { finding: "语言通顺。", action: "保留。" },
  },
  paragraphReviews: [{
    paragraphId: "paragraph-1",
    suggestions: [{ problem: "保留", advice: "保留原文", example: "保留。" }],
    revisedText: "老师修正后的第一段。",
  }],
  parentFeedbacks: [],
});

function database(): D1Database {
  return {
    prepare(query: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async all() {
              if (query.includes("FROM reviews WHERE owner_id")) return { results: [{
                id: "r1", status: "draft", student_name: "小明", config, report: null, revision: 2,
                image_revision: 3, ocr_checkpoint: null, report_ocr_revision: null,
                pdf_filename: null, pdf_path: null, pdf_revision: null, exported_at: null,
                teacher_reviewed_at: null, expires_at: null,
                created_at: 1_700_000_000_000, updated_at: 1_700_000_100_000,
              }] };
              if (query.includes("FROM review_images")) return { results: [{
                id: 7, review_id: "r1", position: 0, original_name: "essay.jpg", mime_type: "image/jpeg",
                original_path: "images/original.jpg", annotation_path: "images/annotation.jpg", ai_path: "images/ai.jpg",
                width: 100, height: 200, rotation: 0, crop: null,
              }] };
              if (query.includes("FROM annotations")) return { results: [] };
              return { results: [] };
            },
            async first() {
              if (!query.includes("INNER JOIN reviews")) return null;
              expect(args).toEqual([7, "r1", "teacher-1"]);
              return { original_path: "images/original.jpg", annotation_path: "images/annotation.jpg", ai_path: "images/ai.jpg", mime_type: "image/jpeg" };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
}

describe("D1ReviewReader", () => {
  it("returns the existing page data shape and keeps R2 keys scoped to the owner", async () => {
    const reader = new D1ReviewReader(database());
    await expect(reader.list("teacher-1")).resolves.toEqual([expect.objectContaining({
      id: "r1", status: "draft", hasPdf: false, ocr: null, reportStale: false,
      teacherReviewedAt: null,
      images: [expect.objectContaining({ id: 7, rotation: 0 })],
    })]);
    await expect(reader.imageObjectKey("teacher-1", "r1", 7, "annotation")).resolves.toEqual({
      key: "users/teacher-1/reviews/r1/images/annotation.jpg", contentType: "image/jpeg",
    });
  });

  it("returns a lightweight oldest-first queue scoped to unreviewed ready reports", async () => {
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        all: vi.fn().mockResolvedValue({ results: [{
          id: "ready-1",
          class_name: "六（1）班",
          student_name: "张小明",
          config,
          status: "ready_for_review",
          revision: 3,
          created_at: 1_700_000_000_000,
        }] }),
      })),
    }));

    await expect(new D1ReviewReader({ prepare } as unknown as D1Database).queue("teacher-1"))
      .resolves.toEqual([{
        id: "ready-1",
        className: "六（1）班",
        studentName: "张小明",
        title: "我的老师",
        status: "ready_for_review",
        revision: 3,
        createdAt: new Date(1_700_000_000_000).toISOString(),
      }]);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("teacher_reviewed_at IS NULL"));
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("ORDER BY created_at ASC"));
  });

  it.each([
    { jobGuidance: null, draft: undefined, expected: "" },
    { jobGuidance: composeReviewGuidance(null, [], [{ text: "旧五段式", createdAt: 1 }]), draft: undefined, expected: "" },
    { jobGuidance: "旧要求", draft: "", expected: "" },
    { jobGuidance: "生成时指导", draft: "尚未生成的指导草稿", expected: "尚未生成的指导草稿" },
  ])("hydrates current draft independently of job/history $expected", async ({ jobGuidance, draft, expected }) => {
    const review = {
      id: "r1",
      status: "ready_for_review",
      student_name: "小明",
      config,
      report: JSON.stringify({ ...JSON.parse(paragraphReport), ...(draft !== undefined ? { teacherGuidanceDraft: draft } : {}) }),
      teacher_guidance: jobGuidance,
      revision: 2,
      image_revision: 3,
      ocr_checkpoint: checkpointV2,
      report_ocr_revision: 1,
      pdf_filename: null,
      pdf_path: null,
      pdf_revision: null,
      exported_at: null,
      teacher_reviewed_at: null,
      expires_at: null,
      created_at: 1_700_000_000_000,
      updated_at: 1_700_000_100_000,
    };
    const database = {
      prepare(query: string) {
        return {
          bind() {
            return {
              async all() {
                if (query.includes("FROM review_images")) return { results: [] };
                if (query.includes("FROM annotations")) return { results: [] };
                return { results: [] };
              },
              async first() {
                return query.includes("FROM reviews WHERE id") ? review : null;
              },
            };
          },
        };
      },
    } as unknown as D1Database;

    const hydrated = await new D1ReviewReader(database).get("teacher-1", "r1");

    expect(hydrated).toMatchObject({
      teacherGuidance: expected,
      report: { version: 2, paragraphReviews: [{ paragraphId: "paragraph-1" }] },
      ocr: {
        version: 2,
        paragraphs: [{
          id: "paragraph-1",
          text: "老师修正后的第一段。",
          segments: [{ pageIndex: 0, x: 0.1, y: 0.2, width: 0.5, height: 0.08 }],
        }],
      },
    });
    expect(JSON.stringify(hydrated)).not.toContain("blocks");
    expect(JSON.stringify(hydrated)).not.toContain("原始分段文字");
  });

  it("requires every requested revision to be current and teacher reviewed before export", async () => {
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        all: vi.fn().mockResolvedValue({ results: [{ id: "ready-1", revision: 3 }] }),
      })),
    }));
    const reader = new D1ReviewReader({ prepare } as unknown as D1Database);

    await expect(reader.checkExportable("teacher-1", [
      { id: "ready-1", revision: 3 },
      { id: "not-reviewed", revision: 2 },
    ])).resolves.toBe(false);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("owner_id = ?"));
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("ocr_checkpoint"));
  });

  it("parses report and OCR and requires every requested entry to pass the shared gate", async () => {
    const prepare = vi.fn((query: string) => ({
      bind: vi.fn(() => ({
        all: vi.fn().mockResolvedValue(query.includes("FROM review_images")
          ? { results: [{ position: 0, width: 1000, height: 1500 }] }
          : { results: [{
              id: "ready-1", revision: 3, report: paragraphReport,
              image_revision: 3, ocr_checkpoint: checkpointV2, report_ocr_revision: 1,
              teacher_reviewed_at: Date.parse("2026-08-27T09:00:00.000Z"),
            }] }),
      })),
    }));

    await expect(new D1ReviewReader({ prepare } as unknown as D1Database).checkExportable(
      "teacher-1",
      [{ id: "ready-1", revision: 3 }],
    )).resolves.toBe(true);
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("batches images, annotations, and failure queries in list() instead of N+1 queries per review", async () => {
    const prepare = vi.fn((query: string) => ({
      bind: vi.fn(() => ({
        all: vi.fn().mockImplementation(async () => {
          if (query.includes("FROM reviews WHERE owner_id")) {
            return {
              results: [
                {
                  id: "r1", status: "draft", student_name: "小明", class_name: "六1", config, report: null, revision: 1,
                  image_revision: 1, ocr_checkpoint: null, report_ocr_revision: null,
                  pdf_filename: null, pdf_path: null, pdf_revision: null, exported_at: null,
                  teacher_reviewed_at: null, rejection_reason: null, rejection_change_request: null, expires_at: null,
                  created_at: 1_700_000_000_000, updated_at: 1_700_000_200_000,
                },
                {
                  id: "r2", status: "failed", student_name: "小红", class_name: "六1", config, report: null, revision: 2,
                  image_revision: 1, ocr_checkpoint: null, report_ocr_revision: null,
                  pdf_filename: null, pdf_path: null, pdf_revision: null, exported_at: null,
                  teacher_reviewed_at: null, rejection_reason: null, rejection_change_request: null, expires_at: null,
                  created_at: 1_700_000_000_000, updated_at: 1_700_000_100_000,
                },
                {
                  id: "r3", status: "ready_for_review", student_name: "小刚", class_name: "六2", config, report: paragraphReport, revision: 3,
                  image_revision: 3, ocr_checkpoint: checkpointV2, report_ocr_revision: 1,
                  pdf_filename: null, pdf_path: null, pdf_revision: null, exported_at: null,
                  teacher_reviewed_at: null, rejection_reason: null, rejection_change_request: null, expires_at: null,
                  created_at: 1_700_000_000_000, updated_at: 1_700_000_050_000,
                },
              ],
            };
          }
          if (query.includes("FROM review_images")) {
            return {
              results: [
                {
                  id: 11, review_id: "r1", position: 0, original_name: "a.jpg", mime_type: "image/jpeg",
                  original_path: "images/a.jpg", annotation_path: "images/a.jpg", ai_path: "images/a.jpg",
                  width: 100, height: 200, rotation: 0, crop: null,
                },
                {
                  id: 12, review_id: "r3", position: 0, original_name: "c.jpg", mime_type: "image/jpeg",
                  original_path: "images/c.jpg", annotation_path: "images/c.jpg", ai_path: "images/c.jpg",
                  width: 100, height: 200, rotation: 0, crop: null,
                },
              ],
            };
          }
          if (query.includes("FROM annotations")) {
            return {
              results: [
                {
                  review_id: "r3", position: 0, page_index: 0, x: 0.2, y: 0.3,
                  category: "highlight", anchor_text: "好句", comment: "生动", is_highlight: 1,
                },
              ],
            };
          }
          if (query.includes("FROM analysis_jobs")) {
            return {
              results: [
                { review_id: "r2", error_code: "ANALYSIS_TIMEOUT", progress_stage: "generating_review", message: null },
                { review_id: "r2", error_code: "AI_REQUEST_FAILED", progress_stage: "reading_images", message: null },
              ],
            };
          }
          return { results: [] };
        }),
      })),
    }));

    const list = await new D1ReviewReader({ prepare } as unknown as D1Database).list("teacher-1") as Array<Record<string, unknown>>;
    expect(list).toHaveLength(3);
    // 1 reviews query + 1 batched images query + 1 batched annotations query + 1 batched failures query = 4 total (not 1 + 3*2 + 1 = 8)
    expect(prepare).toHaveBeenCalledTimes(4);
    expect(list[0]).toMatchObject({ id: "r1", images: [expect.objectContaining({ id: 11 })], annotations: [] });
    expect(list[1]).toMatchObject({
      id: "r2",
      images: [],
      analysisFailure: expect.objectContaining({ summary: expect.stringContaining("超时") }),
    });
    expect(list[2]).toMatchObject({
      id: "r3",
      images: [expect.objectContaining({ id: 12 })],
      annotations: [expect.objectContaining({ anchorText: "好句" })],
    });
  });

  it("batches image lookups in checkExportable across multiple reviews", async () => {
    const prepare = vi.fn((query: string) => ({
      bind: vi.fn(() => ({
        all: vi.fn().mockResolvedValue(query.includes("FROM review_images")
          ? {
              results: [
                { review_id: "ready-1", position: 0, width: 1000, height: 1500 },
                { review_id: "ready-2", position: 0, width: 1000, height: 1500 },
              ],
            }
          : {
              results: [
                {
                  id: "ready-1", revision: 3, report: paragraphReport,
                  image_revision: 3, ocr_checkpoint: checkpointV2, report_ocr_revision: 1,
                  teacher_reviewed_at: Date.parse("2026-08-27T09:00:00.000Z"),
                },
                {
                  id: "ready-2", revision: 4, report: paragraphReport,
                  image_revision: 3, ocr_checkpoint: checkpointV2, report_ocr_revision: 1,
                  teacher_reviewed_at: Date.parse("2026-08-27T09:00:00.000Z"),
                },
              ],
            }),
      })),
    }));

    await expect(new D1ReviewReader({ prepare } as unknown as D1Database).checkExportable(
      "teacher-1",
      [{ id: "ready-1", revision: 3 }, { id: "ready-2", revision: 4 }],
    )).resolves.toBe(true);
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("queries only requested review IDs when list() receives an ids filter", async () => {
    const boundArgs: unknown[][] = [];
    const prepare = vi.fn((query: string) => ({
      bind: vi.fn((...args: unknown[]) => {
        boundArgs.push([query, ...args]);
        return {
          all: vi.fn().mockImplementation(async () => {
            if (query.includes("FROM reviews WHERE owner_id") && query.includes("id IN (")) {
              return {
                results: [{
                  id: "r-analyzing", status: "ready_for_review", student_name: "小林", class_name: "六1", config, report: paragraphReport, revision: 2,
                  image_revision: 3, ocr_checkpoint: checkpointV2, report_ocr_revision: 1,
                  pdf_filename: null, pdf_path: null, pdf_revision: null, exported_at: null,
                  teacher_reviewed_at: null, rejection_reason: null, rejection_change_request: null, expires_at: null,
                  created_at: 1_700_000_000_000, updated_at: 1_700_000_300_000,
                }],
              };
            }
            return { results: [] };
          }),
        };
      }),
    }));

    const reader = new D1ReviewReader({ prepare } as unknown as D1Database);
    await expect(reader.list("teacher-1", { ids: [] })).resolves.toEqual([]);
    expect(prepare).not.toHaveBeenCalled();

    const items = await reader.list("teacher-1", { ids: ["r-analyzing", "r-analyzing"] }) as Array<{ id: string; status: string }>;
    expect(items).toMatchObject([{ id: "r-analyzing", status: "ready_for_review" }]);
    expect(boundArgs[0]?.slice(1)).toEqual(["teacher-1", "r-analyzing"]);
  });

  it("queries only reviewed unexported records when list() uses pending_export scope", async () => {
    const prepare = vi.fn(() => ({
      bind: vi.fn(() => ({
        all: vi.fn().mockResolvedValue({ results: [] }),
      })),
    }));
    await expect(new D1ReviewReader({ prepare } as unknown as D1Database).list("teacher-1", { scope: "pending_export" }))
      .resolves.toEqual([]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("teacher_reviewed_at IS NOT NULL"));
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining("status <> 'exported'"));
  });

  it("paginates summaries on real migrated SQLite, filters by class/status/name, and keeps first-page payload small at semester scale", async () => {
    const sqlite = migratedDatabase();
    try {
      const db = d1Shim(sqlite);
      const largeParagraphText = "春风吹绿了操场边的柳树，同学们在跑道上奋力奔跑。".repeat(12);
      const heavyReportObj = {
        ...JSON.parse(paragraphReport),
        paragraphReviews: Array.from({ length: 5 }, (_, index) => ({
          paragraphId: `paragraph-${index + 1}`,
          suggestions: [{ advice: `第${index + 1}段补充动作与神态细节` }],
          revisedText: largeParagraphText,
        })),
        rewrittenEssay: Array.from({ length: 5 }, () => largeParagraphText),
      };
      const heavyCheckpointObj = {
        version: 2,
        sourceRevision: 1,
        ocrRevision: 0,
        editedAt: null,
        pages: [{
          pageIndex: 0,
          text: largeParagraphText,
          readable: true,
          warnings: [],
          blocks: [{ text: largeParagraphText, x: 0.1, y: 0.1, width: 0.6, height: 0.08 }],
        }],
        paragraphs: Array.from({ length: 5 }, (_, index) => ({
          id: `paragraph-${index + 1}`,
          paragraphIndex: index,
          text: largeParagraphText,
          segments: [{ pageIndex: 0, text: largeParagraphText, x: 0.1, y: 0.1 * (index + 1), width: 0.6, height: 0.08 }],
        })),
      };

      const insertReview = sqlite.prepare(`
        INSERT INTO reviews (
          id, owner_id, status, student_name, class_name, config, report, revision, image_revision,
          ocr_checkpoint, report_ocr_revision, exported_at, teacher_reviewed_at,
          has_report, summary_title, summary_grade, summary_is_legacy,
          ocr_revision_cached, export_ready_version, export_blocked_reason, summary_state_key,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 3, 1, ?, ?, ?, ?, ?, '我的老师', ?, 0, ?, ?, ?, ?, ?, ?)
      `);
      const insertImage = sqlite.prepare(`
        INSERT INTO review_images (
          review_id, page_index, path, position, original_name, mime_type,
          original_path, annotation_path, ai_path, width, height, rotation, created_at
        ) VALUES (?, 0, 'images/p.jpg', 0, 'p.jpg', 'image/jpeg', 'images/p.jpg', 'images/p.jpg', 'images/p.jpg', 1200, 1600, 0, 1)
      `);
      const insertFailedJob = sqlite.prepare(`
        INSERT INTO analysis_jobs (
          id, review_id, owner_id, mode, status, attempt, available_at, progress_stage, error_code, created_at, finished_at
        ) VALUES (?, ?, ?, 'full', 'failed', 1, 1, 'generating_review', 'ANALYSIS_TIMEOUT', 10, 20)
      `);

      sqlite.prepare("INSERT INTO users (id, username, password_hash, role, must_change_password, created_at, updated_at) VALUES ('u-small', 'small', 'x', 'teacher', 0, 1, 1)").run();

      const seedOwner = (ownerId: string, count: number) => {
        const tx = sqlite.transaction(() => {
          for (let idx = 0; idx < count; idx += 1) {
            const id = `${ownerId}-sem-${idx + 1}`;
            const isPendingExport = idx === 0 || idx === 35;
            const isFailed = idx === 1 || idx === 42;
            const status = isFailed
              ? "failed"
              : isPendingExport
                ? "ready_for_review"
                : idx < 10
                  ? "ready_for_review"
                  : "exported";
            const reviewedAt = (isPendingExport || status === "exported") ? 1_700_000_400_000 : null;
            const exportedAt = status === "exported" ? 1_700_000_500_000 : null;
            const hasReport = isFailed ? 0 : 1;
            const ocrRev = isFailed ? null : 0;
            const readyVer = (isPendingExport || status === "exported") ? "3:1:0:0" : null;
            const blockedReason = isFailed
              ? "批改报告尚未完成"
              : readyVer
                ? null
                : "尚未经过老师审核";
            const stateKey = `3:1:${ocrRev ?? -1}:${ocrRev ?? -1}:${status}:${reviewedAt ?? -1}`;
            insertReview.run(
              id,
              ownerId,
              status,
              idx % 2 === 0 ? `陈虚构${idx + 1}` : `林测试${idx + 1}`,
              idx % 3 === 0 ? "六（1）班" : "六（2）班",
              config,
              isFailed ? null : JSON.stringify(heavyReportObj),
              isFailed ? null : JSON.stringify(heavyCheckpointObj),
              ocrRev,
              exportedAt,
              reviewedAt,
              hasReport,
              isFailed ? null : "A",
              ocrRev,
              readyVer,
              blockedReason,
              stateKey,
              1_700_000_000_000 + idx * 1000,
              1_700_100_000_000 - idx * 1000,
            );
            insertImage.run(id);
            if (isFailed) {
              insertFailedJob.run(`job-${id}`, id, ownerId);
            }
          }
        });
        tx();
      };

      seedOwner("u-small", 5);
      seedOwner("u1", 160);

      const reader = new D1ReviewReader(db);
      const smallSummaryBytes = Buffer.byteLength(JSON.stringify(await reader.summaryPage("u-small", { page: 1, pageSize: 20 })));
      const semesterFullListBytes = Buffer.byteLength(JSON.stringify(await reader.list("u1")));
      const semesterFirstPage = await reader.summaryPage("u1", { page: 1, pageSize: 20 });
      const semesterSummaryBytes = Buffer.byteLength(JSON.stringify(semesterFirstPage));

      expect(semesterFirstPage.items).toHaveLength(20);
      expect(semesterFirstPage.stats.total).toBe(160);
      expect(semesterFirstPage.stats.reviewed).toBe(2);
      expect(semesterFirstPage.exportableReviewedIds).toEqual(["u1-sem-1", "u1-sem-36"]);
      expect(semesterFirstPage.matchingFailed.map(({ id }) => id)).toEqual(["u1-sem-2", "u1-sem-43"]);
      expect(semesterFirstPage.classes).toEqual(["六（1）班", "六（2）班"]);
      expect(JSON.stringify(semesterFirstPage.items)).not.toContain(largeParagraphText);
      expect(semesterSummaryBytes).toBeLessThan(semesterFullListBytes * 0.05);
      expect(smallSummaryBytes).toBeLessThan(semesterSummaryBytes);

      const filteredPage = await reader.summaryPage("u1", {
        page: 1,
        pageSize: 20,
        classFilter: "六（1）班",
        statusFilter: "reviewed",
        studentSearch: "陈虚构",
      });
      expect(filteredPage.totalFiltered).toBe(1);
      expect(filteredPage.items.map(({ id }) => id)).toEqual(["u1-sem-1"]);
    } finally {
      sqlite.close();
    }
  });

  it("bounds D1 work when 60+ approved pending-export essays exist and search matches 1 essay: zero report/ocr_checkpoint/review_images reads", async () => {
    const sqlite = migratedDatabase();
    try {
      const baseDb = d1Shim(sqlite);
      const writer = new D1ReviewWriter(baseDb);
      const imageWriter = new D1ImageWriter(baseDb);
      const ocrRepo = new D1OcrCheckpointRepository(baseDb);
      const parsedConfig = JSON.parse(config);
      const parsedReport = JSON.parse(paragraphReport);

      // 通过真实业务写入器创建 61 篇已复核待导出（其中第 61 篇随后修改 OCR 使报告过期）+ 40 篇已导出
      const createdIds: string[] = [];
      for (let i = 0; i < 101; i += 1) {
        const studentName = i === 25 ? "陈目标唯一" : `李常规${i + 1}`;
        const created = await writer.create("u1", {
          config: parsedConfig,
          studentName,
          className: "六（1）班",
        });
        createdIds.push(created.id);
        const replaced = await imageWriter.replace("u1", created.id, created.revision, [{
          originalName: "page1.jpg",
          mimeType: "image/jpeg",
          width: 1200,
          height: 1600,
          path: "images/page1.jpg",
        }], true);
        const jobId = `job-${i + 1}`;
        sqlite.prepare(`
          UPDATE reviews SET status = 'analyzing', analysis_run_id = ? WHERE id = ?
        `).run(jobId, created.id);
        sqlite.prepare(`
          INSERT INTO analysis_jobs (id, review_id, owner_id, mode, status, attempt, available_at, progress_stage, created_at)
          VALUES (?, ?, 'u1', 'full', 'running', 1, 1, 'generating_review', 1)
        `).run(jobId, created.id);
        const savedOcr = await ocrRepo.saveRecognized("u1", created.id, 1, {
          pages: [{
            pageIndex: 0,
            text: "老师修正后的第一段。",
            readable: true,
            warnings: [],
            blocks: [{ text: "老师修正后的第一段。", x: 0.1, y: 0.2, width: 0.5, height: 0.08 }],
          }],
          paragraphs: [{
            paragraphIndex: 0,
            text: "老师修正后的第一段。",
            segments: [{ pageIndex: 0, text: "老师修正后的第一段。", x: 0.1, y: 0.2, width: 0.5, height: 0.08 }],
          }],
        }, { id: jobId, attempt: 1 });
        await savePipelineResult(baseDb, {
          attempt: 1,
          id: jobId,
          reviewId: created.id,
          ownerId: "u1",
          mode: "full",
          imageRevision: 1,
          config: parsedConfig,
        }, {
          report: parsedReport,
          annotations: [],
          ocrRevision: savedOcr.ocrRevision,
        });
        await writer.completeTeacherReview("u1", created.id, {
          expectedRevision: replaced.revision + 1,
          studentName,
          report: parsedReport,
          annotations: [],
        });
        if (i >= 61) {
          await writer.markExported("u1", created.id);
        }
      }

      // 将第 61 篇（index 60）修改 OCR 原文，使其报告过期，不应再进入 exportableReviewedIds
      await ocrRepo.editParagraphTexts("u1", createdIds[60]!, 0, [{
        paragraphId: "paragraph-1",
        text: "老师事后修改了识别原文，批改报告已过期。",
      }]);

      const executedQueries: Array<{ sql: string; rowCount: number }> = [];
      const instrumentedDb: D1Database = {
        prepare(sql: string) {
          const inner = baseDb.prepare(sql);
          return {
            bind(...args: unknown[]) {
              const bound = inner.bind(...args);
              return {
                async all<T = Record<string, unknown>>() {
                  const res = await bound.all<T>();
                  executedQueries.push({ sql, rowCount: res.results?.length ?? 0 });
                  return res;
                },
                async first<T = unknown>() {
                  const row = await bound.first<T>();
                  executedQueries.push({ sql, rowCount: row ? 1 : 0 });
                  return row;
                },
                run: () => bound.run(),
              } as unknown as D1PreparedStatement;
            },
          } as unknown as D1PreparedStatement;
        },
        batch: (stmts: D1PreparedStatement[]) => baseDb.batch(stmts),
      } as unknown as D1Database;

      const reader = new D1ReviewReader(instrumentedDb);
      const result = await reader.summaryPage("u1", {
        page: 1,
        pageSize: 20,
        classFilter: "六（1）班",
        studentSearch: "陈目标唯一",
      });

      // 60 篇有效待导出全部识别，第 61 篇 OCR 过期被排除；搜索仅命中 1 篇
      expect(result.stats.total).toBe(101);
      expect(result.stats.reviewed).toBe(61);
      expect(result.stats.exported).toBe(40);
      expect(result.exportableReviewedIds).toHaveLength(60);
      expect(result.exportableReviewedIds).not.toContain(createdIds[60]);
      expect(result.totalFiltered).toBe(1);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        id: createdIds[25],
        studentName: "陈目标唯一",
        grade: "A",
        exportEligibility: { eligible: true },
      });

      // 核心数据库工作量断言：全程不读 reviews.report、reviews.ocr_checkpoint、reviews.config、review_images，且分页查询仅返回 1 行
      for (const { sql } of executedQueries) {
        expect(sql).not.toMatch(/\breport\b/u);
        expect(sql).not.toMatch(/\bocr_checkpoint\b/u);
        expect(sql).not.toMatch(/\bconfig\b/u);
        expect(sql).not.toMatch(/\breview_images\b/u);
      }
      const pageQuery = executedQueries.find(({ sql }) => sql.includes("LIMIT ? OFFSET ?"));
      expect(pageQuery).toBeDefined();
      expect(pageQuery?.rowCount).toBe(1);

      // 进一步验证：已审核 v2 记录通过 D1ReviewWriter.update 修改报告后，summary_state_key 不会置空，且 pendingExportSummaries 同样零大字段读取
      const targetId = createdIds[25]!;
      const updated = await writer.update("u1", targetId, {
        expectedRevision: 3,
        report: {
          ...parsedReport,
          grade: "A+",
        },
      });
      expect(updated?.revision).toBe(4);
      const stateKeyRow = sqlite.prepare("SELECT summary_state_key, export_ready_version, summary_grade FROM reviews WHERE id = ?").get(targetId) as {
        summary_state_key: string | null;
        export_ready_version: string | null;
        summary_grade: string | null;
      };
      expect(stateKeyRow.summary_state_key).not.toBeNull();
      expect(stateKeyRow.export_ready_version).toBe("4:1:0:0");
      expect(stateKeyRow.summary_grade).toBe("A+");

      executedQueries.length = 0;
      const pendingSummaries = await reader.pendingExportSummaries("u1");
      expect(pendingSummaries).toHaveLength(61);
      expect(pendingSummaries.find((s) => s.id === targetId)).toMatchObject({
        grade: "A+",
        exportEligibility: { eligible: true },
        diagnostics: {
          authenticityAndRelevance: { finding: "真实。", action: "保留。" },
          structure: { finding: "结构完整。", action: "保留。" },
        },
      });
      for (const { sql } of executedQueries) {
        expect(sql).not.toMatch(/\breport\b/u);
        expect(sql).not.toMatch(/\bocr_checkpoint\b/u);
        expect(sql).not.toMatch(/\bconfig\b/u);
        expect(sql).not.toMatch(/\breview_images\b/u);
        expect(sql).not.toMatch(/\bannotations\b/u);
      }

      // 极端容错边界：即便手工把 45 条历史记录的 summary_state_key 置空，backfillReviewSummaryBatch 与 summaryPage 均严格封顶单次 <= 20 条，且暴露剩余待回填篇数防止漏导
      sqlite.prepare("UPDATE reviews SET summary_state_key = NULL, export_ready_version = NULL WHERE id IN (" + createdIds.slice(0, 45).map(() => "?").join(",") + ")").run(...createdIds.slice(0, 45));
      executedQueries.length = 0;
      const partialPage1 = await reader.summaryPage("u1", { page: 1, pageSize: 20 });
      const backfillReads = executedQueries.filter(({ sql }) => /\breport\b/u.test(sql));
      expect(backfillReads.length).toBeLessThanOrEqual(1);
      expect(backfillReads[0]?.rowCount ?? 0).toBe(20);
      expect(partialPage1.summaryBackfillPending).toBe(25);

      const partialPage2 = await reader.summaryPage("u1", { page: 1, pageSize: 20 });
      expect(partialPage2.summaryBackfillPending).toBe(5);

      const settledPage = await reader.summaryPage("u1", { page: 1, pageSize: 20 });
      expect(settledPage.summaryBackfillPending).toBeUndefined();
      expect(settledPage.exportableReviewedIds).toHaveLength(60);

      // Major 2A 并发回归：摘要回填读取快照后、写入前，真实 OCR 写入器将 ocrRevision 从 0 改为 1 -> 摘要资格与最终门禁必须一致为不可导出
      const raceBackfillId = createdIds[0]!;
      sqlite.prepare("UPDATE reviews SET summary_state_key = NULL, export_ready_version = NULL WHERE id = ?").run(raceBackfillId);
      let injectedBackfillOcrEdit = false;
      const racingBackfillDb: D1Database = {
        prepare(sql: string) {
          const inner = baseDb.prepare(sql);
          return {
            bind(...args: unknown[]) {
              const bound = inner.bind(...args);
              return {
                async all<T = Record<string, unknown>>() {
                  const res = await bound.all<T>();
                  if (!injectedBackfillOcrEdit && sql.includes("FROM reviews") && sql.includes("summary_state_key")) {
                    injectedBackfillOcrEdit = true;
                    await ocrRepo.editParagraphTexts("u1", raceBackfillId, 0, [{
                      paragraphId: "paragraph-1",
                      text: "回填并发瞬间老师修正了识别原文。",
                    }]);
                  }
                  return res;
                },
                first: <T = unknown>() => bound.first<T>(),
                run: () => bound.run(),
              } as unknown as D1PreparedStatement;
            },
          } as unknown as D1PreparedStatement;
        },
        batch: (stmts: D1PreparedStatement[]) => baseDb.batch(stmts),
      } as unknown as D1Database;

      const afterBackfillRace = await new D1ReviewReader(racingBackfillDb).summaryPage("u1", { page: 1, pageSize: 20 });
      expect(injectedBackfillOcrEdit).toBe(true);
      const dbAfterBackfillRace = sqlite.prepare("SELECT revision, ocr_checkpoint, ocr_revision_cached, export_ready_version FROM reviews WHERE id = ?").get(raceBackfillId) as {
        revision: number;
        ocr_checkpoint: string;
        ocr_revision_cached: number | null;
        export_ready_version: string | null;
      };
      expect(JSON.parse(dbAfterBackfillRace.ocr_checkpoint).ocrRevision).toBe(1);
      expect(dbAfterBackfillRace.ocr_revision_cached).toBe(1);
      expect(dbAfterBackfillRace.export_ready_version).toBeNull();
      expect(afterBackfillRace.exportableReviewedIds).not.toContain(raceBackfillId);
      await expect(new D1ReviewReader(baseDb).checkExportable("u1", [
        { id: raceBackfillId, revision: dbAfterBackfillRace.revision },
      ])).resolves.toBe(false);

      // Major 2B 并发回归：仅改姓名/班级/批注的 D1ReviewWriter.update 读取快照后、写入前，OCR 修正并发把 ocrRevision 从 0 改为 1
      const raceUpdateId = createdIds[1]!;
      const beforeUpdateRow = sqlite.prepare("SELECT revision FROM reviews WHERE id = ?").get(raceUpdateId) as { revision: number };
      let injectedUpdateOcrEdit = false;
      const racingWriterDb: D1Database = {
        prepare(sql: string) {
          const inner = baseDb.prepare(sql);
          return {
            bind(...args: unknown[]) {
              const bound = inner.bind(...args);
              return {
                all: <T = Record<string, unknown>>() => bound.all<T>(),
                async first<T = unknown>() {
                  const row = await bound.first<T>();
                  if (!injectedUpdateOcrEdit && sql.startsWith("SELECT student_name")) {
                    injectedUpdateOcrEdit = true;
                    await ocrRepo.editParagraphTexts("u1", raceUpdateId, 0, [{
                      paragraphId: "paragraph-1",
                      text: "改名并发瞬间老师修正了识别原文。",
                    }]);
                  }
                  return row;
                },
                run: () => bound.run(),
              } as unknown as D1PreparedStatement;
            },
          } as unknown as D1PreparedStatement;
        },
        batch: (stmts: D1PreparedStatement[]) => baseDb.batch(stmts),
      } as unknown as D1Database;

      const updatedAfterOcrRace = await new D1ReviewWriter(racingWriterDb).update("u1", raceUpdateId, {
        expectedRevision: beforeUpdateRow.revision,
        studentName: "并发改名学生",
        className: "六（1）班",
        annotations: [],
      });
      expect(injectedUpdateOcrEdit).toBe(true);
      expect(updatedAfterOcrRace).toEqual({ revision: beforeUpdateRow.revision + 1 });

      const dbAfterUpdateRace = sqlite.prepare("SELECT revision, ocr_checkpoint, ocr_revision_cached, export_ready_version FROM reviews WHERE id = ?").get(raceUpdateId) as {
        revision: number;
        ocr_checkpoint: string;
        ocr_revision_cached: number | null;
        export_ready_version: string | null;
      };
      expect(JSON.parse(dbAfterUpdateRace.ocr_checkpoint).ocrRevision).toBe(1);
      expect(dbAfterUpdateRace.ocr_revision_cached).toBe(1);
      expect(dbAfterUpdateRace.export_ready_version).toBeNull();

      const finalSummaryPage = await new D1ReviewReader(baseDb).summaryPage("u1", { page: 1, pageSize: 20 });
      expect(finalSummaryPage.exportableReviewedIds).not.toContain(raceUpdateId);
      await expect(new D1ReviewReader(baseDb).checkExportable("u1", [
        { id: raceUpdateId, revision: dbAfterUpdateRace.revision },
      ])).resolves.toBe(false);

      // 第 5 轮 Major 并发回归：两次带批注保存读到同一 revision 且在同一毫秒生成 updated_at，冲突失败方绝不能覆盖胜出方的批注
      const sameMsTargetId = createdIds[2]!;
      const sameMsBefore = sqlite.prepare("SELECT revision FROM reviews WHERE id = ?").get(sameMsTargetId) as { revision: number };
      const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_760_000_000_123);
      try {
        let injectedWinner = false;
        const interleavedDb: D1Database = {
          prepare(sql: string) {
            const inner = baseDb.prepare(sql);
            return {
              bind(...args: unknown[]) {
                const bound = inner.bind(...args);
                return {
                  all: <T = Record<string, unknown>>() => bound.all<T>(),
                  async first<T = unknown>() {
                    const row = await bound.first<T>();
                    if (!injectedWinner && sql.startsWith("SELECT student_name")) {
                      injectedWinner = true;
                      // 请求甲在同一毫秒抢先完成更新并写入甲的批注
                      await new D1ReviewWriter(baseDb).update("u1", sameMsTargetId, {
                        expectedRevision: sameMsBefore.revision,
                        studentName: "甲胜出学生",
                        annotations: [{
                          pageIndex: 0,
                          x: 0.2,
                          y: 0.3,
                          category: "highlight",
                          anchorText: "第一段",
                          comment: "甲老师的成功批注",
                          isHighlight: true,
                        }],
                      });
                    }
                    return row;
                  },
                  run: () => bound.run(),
                } as unknown as D1PreparedStatement;
              },
            } as unknown as D1PreparedStatement;
          },
          batch: (stmts: D1PreparedStatement[]) => baseDb.batch(stmts),
        } as unknown as D1Database;

        // 请求乙携带同一 expectedRevision 与同一毫秒时间戳尝试写入乙的批注，必须报版本冲突且零副作用
        await expect(new D1ReviewWriter(interleavedDb).update("u1", sameMsTargetId, {
          expectedRevision: sameMsBefore.revision,
          studentName: "乙失败学生",
          annotations: [{
            pageIndex: 0,
            x: 0.5,
            y: 0.6,
            category: "typo",
            anchorText: "错字",
            comment: "乙老师的冲突批注（绝不能入库）",
            isHighlight: false,
          }],
        })).rejects.toMatchObject({ name: "RevisionConflictError" });

        const savedReviewAfterConflict = sqlite.prepare("SELECT student_name, revision FROM reviews WHERE id = ?").get(sameMsTargetId) as {
          student_name: string;
          revision: number;
        };
        const savedAnnotationsAfterConflict = sqlite.prepare("SELECT comment, category FROM annotations WHERE review_id = ?").all(sameMsTargetId) as Array<{
          comment: string;
          category: string;
        }>;
        expect(savedReviewAfterConflict).toEqual({
          student_name: "甲胜出学生",
          revision: sameMsBefore.revision + 1,
        });
        expect(savedAnnotationsAfterConflict).toEqual([{
          comment: "甲老师的成功批注",
          category: "highlight",
        }]);

        // 同毫秒并发 completeTeacherReview：乙失败同样绝不能覆盖甲在审核通过时写入的批注
        const sameMsReviewApproveId = createdIds[3]!;
        const approveBefore = sqlite.prepare("SELECT revision FROM reviews WHERE id = ?").get(sameMsReviewApproveId) as { revision: number };
        let injectedApproveWinner = false;
        const interleavedApproveDb: D1Database = {
          prepare(sql: string) {
            const inner = baseDb.prepare(sql);
            return {
              bind(...args: unknown[]) {
                const bound = inner.bind(...args);
                return {
                  all: <T = Record<string, unknown>>() => bound.all<T>(),
                  async first<T = unknown>() {
                    const row = await bound.first<T>();
                    if (!injectedApproveWinner && sql.startsWith("SELECT config, status, revision")) {
                      injectedApproveWinner = true;
                      await new D1ReviewWriter(baseDb).completeTeacherReview("u1", sameMsReviewApproveId, {
                        expectedRevision: approveBefore.revision,
                        studentName: "甲审核胜出",
                        report: parsedReport,
                        annotations: [{
                          pageIndex: 0,
                          x: 0.1,
                          y: 0.2,
                          category: "highlight",
                          anchorText: "佳句",
                          comment: "甲审核批注保留",
                          isHighlight: true,
                        }],
                      });
                    }
                    return row;
                  },
                  run: () => bound.run(),
                } as unknown as D1PreparedStatement;
              },
            } as unknown as D1PreparedStatement;
          },
          batch: (stmts: D1PreparedStatement[]) => baseDb.batch(stmts),
        } as unknown as D1Database;

        await expect(new D1ReviewWriter(interleavedApproveDb).completeTeacherReview("u1", sameMsReviewApproveId, {
          expectedRevision: approveBefore.revision,
          studentName: "乙审核冲突",
          report: parsedReport,
          annotations: [{
            pageIndex: 0,
            x: 0.7,
            y: 0.8,
            category: "typo",
            anchorText: "错词",
            comment: "乙审核冲突批注",
            isHighlight: false,
          }],
        })).rejects.toMatchObject({ name: "RevisionConflictError" });

        expect(sqlite.prepare("SELECT comment, category FROM annotations WHERE review_id = ?").all(sameMsReviewApproveId)).toEqual([{
          comment: "甲审核批注保留",
          category: "highlight",
        }]);
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      sqlite.close();
    }
  });

  it("4096 字合法超长题目在创建后、教师审核通过后与批量重批提交后，分页摘要标题始终保持 200 码点硬封顶而详情 config.title 完整保留全文", async () => {
    const sqlite = migratedDatabase();
    try {
      const baseDb = d1Shim(sqlite);
      const writer = new D1ReviewWriter(baseDb);
      const imageWriter = new D1ImageWriter(baseDb);
      const ocrRepo = new D1OcrCheckpointRepository(baseDb);
      const reanalysis = new D1Reanalysis(baseDb);
      const reader = new D1ReviewReader(baseDb);

      const full4096Title = `秋日记事${"长".repeat(4_092)}`;
      expect(Array.from(full4096Title)).toHaveLength(4_096);
      const expectedTruncatedTitle = `${Array.from(full4096Title).slice(0, 199).join("")}…`;
      expect(Array.from(expectedTruncatedTitle)).toHaveLength(200);

      const longConfig = {
        ...JSON.parse(config),
        title: full4096Title,
      };
      const parsedReport = JSON.parse(paragraphReport);
      const createdIds: string[] = [];

      // 1) 通过真实写入器创建 20 篇 4096 字合法题目记录，完成分析并逐篇执行真实 completeTeacherReview
      for (let i = 0; i < 20; i += 1) {
        const created = await writer.create("u1", {
          config: longConfig,
          studentName: `虚构生${i + 1}`,
          className: "六（1）班",
        });
        createdIds.push(created.id);
        await imageWriter.replace("u1", created.id, created.revision, [{
          originalName: "page1.jpg",
          mimeType: "image/jpeg",
          width: 1200,
          height: 1600,
          path: "images/page1.jpg",
        }], true);
        const jobId = `long-title-job-${i + 1}`;
        sqlite.prepare("UPDATE reviews SET status = 'analyzing', analysis_run_id = ? WHERE id = ?").run(jobId, created.id);
        sqlite.prepare(`
          INSERT INTO analysis_jobs (id, review_id, owner_id, mode, status, attempt, available_at, progress_stage, created_at)
          VALUES (?, ?, 'u1', 'full', 'running', 1, 1, 'generating_review', 1)
        `).run(jobId, created.id);
        const savedOcr = await ocrRepo.saveRecognized("u1", created.id, 1, {
          pages: [{
            pageIndex: 0,
            text: "老师修正后的第一段。",
            readable: true,
            warnings: [],
            blocks: [{ text: "老师修正后的第一段。", x: 0.1, y: 0.2, width: 0.5, height: 0.08 }],
          }],
          paragraphs: [{
            paragraphIndex: 0,
            text: "老师修正后的第一段。",
            segments: [{ pageIndex: 0, text: "老师修正后的第一段。", x: 0.1, y: 0.2, width: 0.5, height: 0.08 }],
          }],
        }, { id: jobId, attempt: 1 });
        await savePipelineResult(
          baseDb,
          { id: jobId, attempt: 1, reviewId: created.id, ownerId: "u1", mode: "full", imageRevision: 1, config: longConfig },
          { report: parsedReport, annotations: [], ocrRevision: savedOcr.ocrRevision },
        );
        const readyRow = sqlite.prepare("SELECT revision FROM reviews WHERE id = ?").get(created.id) as { revision: number };
        await writer.completeTeacherReview("u1", created.id, {
          expectedRevision: readyRow.revision,
          studentName: `虚构生${i + 1}`,
          report: parsedReport,
          annotations: [],
        });
      }

      // 2) 教师审核通过后：首页分页摘要 20 条标题全部严格为 200 码点（整页 JSON < 25KB，待回填数 = 0），单篇详情仍完整保留 4096 码点
      const pageAfterApprove = await reader.summaryPage("u1", { page: 1, pageSize: 20 });
      expect(pageAfterApprove.items).toHaveLength(20);
      expect(pageAfterApprove.summaryBackfillPending).toBeUndefined();
      for (const item of pageAfterApprove.items) {
        expect(item.config.title).toBe(expectedTruncatedTitle);
        expect(Array.from(item.config.title)).toHaveLength(200);
      }
      expect(Buffer.byteLength(JSON.stringify(pageAfterApprove), "utf8")).toBeLessThan(25_000);

      for (const id of createdIds) {
        const detailAfterApprove = (await reader.get("u1", id)) as { config: { title: string } };
        expect(detailAfterApprove.config.title).toBe(full4096Title);
        expect(Array.from(detailAfterApprove.config.title)).toHaveLength(4_096);
      }

      // 3) 批量重批（含 applyCurrentFramework: true）提交后：分页摘要标题仍然严格为 200 码点（整页 JSON < 25KB），全部 20 篇详情题目仍完整保留 4096 码点
      const preview = await reanalysis.preview("u1", createdIds);
      expect(preview.matched).toHaveLength(20);
      const committed = await reanalysis.commitBatch(
        "u1",
        preview.matched.map((item) => ({
          reviewId: item.reviewId,
          expectedRevision: item.expectedRevision,
          assignmentId: item.assignmentId,
          expectedAssignmentUpdatedAt: item.assignmentUpdatedAt,
        })),
        { applyCurrentFramework: true },
      );
      expect(committed.submitted).toHaveLength(20);

      const pageAfterReanalysis = await reader.summaryPage("u1", { page: 1, pageSize: 20 });
      expect(pageAfterReanalysis.items).toHaveLength(20);
      expect(pageAfterReanalysis.summaryBackfillPending).toBeUndefined();
      for (const item of pageAfterReanalysis.items) {
        expect(item.config.title).toBe(expectedTruncatedTitle);
        expect(Array.from(item.config.title)).toHaveLength(200);
      }
      expect(Buffer.byteLength(JSON.stringify(pageAfterReanalysis), "utf8")).toBeLessThan(25_000);

      for (const id of createdIds) {
        const detailAfterReanalysis = (await reader.get("u1", id)) as { config: { title: string } };
        expect(detailAfterReanalysis.config.title).toBe(full4096Title);
        expect(Array.from(detailAfterReanalysis.config.title)).toHaveLength(4_096);
      }
    } finally {
      sqlite.close();
    }
  });
});

describe("重新分析与旧报告保护", () => {
  const image = { originalName: "page.jpg", mimeType: "image/jpeg" as const, width: 1200, height: 1600, path: "images/page.jpg" };
  const text = "老师修正后的第一段。";
  const block = { text, x: 0.1, y: 0.2, width: 0.5, height: 0.08 };
  const page = { pageIndex: 0, text, readable: true, warnings: [], blocks: [block] };
  const recognized = {
    pages: [page],
    paragraphs: [{ paragraphIndex: 0, text, segments: [{ pageIndex: 0, ...block }] }],
  };
  const unreadable = { ...recognized, pages: [{ ...page, readable: false, warnings: ["请重拍"] }] };
  let sqlite: ReturnType<typeof migratedDatabase>;

  afterEach(() => {
    sqlite.close();
    vi.restoreAllMocks();
  });

  async function setup() {
    sqlite = migratedDatabase();
    const db = d1Shim(sqlite);
    const writer = new D1ReviewWriter(db);
    const images = new D1ImageWriter(db);
    const reader = new D1ReviewReader(db);
    const ocr = new D1OcrCheckpointRepository(db);
    const jobs = new D1AnalysisJobs(db);
    const created = await writer.create("u1", { config: JSON.parse(config), studentName: "测试" });
    const id = created.id;
    const { revision } = await images.replace("u1", id, created.revision, [image], true);
    const enqueue = async () => {
      const { job } = await jobs.enqueue("u1", id, { mode: "full" });
      return (job as { id: string }).id;
    };
    const consume = async (jobId: string) => {
      const ack = vi.fn();
      const get = async () => ({ arrayBuffer: async () => new Uint8Array([0xff, 0xd8, 0xff]).buffer });
      await worker.queue({ messages: [{ body: { jobId }, ack, retry: vi.fn() }] } as never,
        { DB: db, FILES: { get } } as never);
      expect(ack).toHaveBeenCalledOnce();
    };
    return { writer, reader, images, ocr, jobs, db, id, revision, enqueue, consume };
  }

  async function sessionHeaders() {
    const headers = { cookie: "__Host-zuowen_session=ocr-test", "content-type": "application/json" };
    const hash = await sessionTokenHashFromRequest(new Request("https://grader.workers.dev/", { headers }));
    sqlite.prepare("INSERT INTO sessions (id, user_id, token_hash, last_seen_at, expires_at, created_at) VALUES ('s', 'u1', ?, ?, ?, ?)")
      .run(hash, Date.now(), Date.now() + 60_000, Date.now());
    return headers;
  }

  it("全量识别原子递增并同步摘要，PATCH 拒绝过期、分析中和换图后的请求，兼容旧页面", async () => {
    const { db, id, revision, ocr, images, enqueue } = await setup();
    const headers = await sessionHeaders();
    const url = `https://grader.workers.dev/api/reviews/${id}/ocr`;
    const patch = (expectedOcrRevision: number, expectedImageRevision?: number | string) =>
      worker.fetch(new Request(url, {
        method: "PATCH",
        headers: expectedImageRevision === undefined
          ? headers
          : { ...headers, "X-Expected-Image-Revision": String(expectedImageRevision) },
        body: JSON.stringify({
          expectedOcrRevision,
          paragraphs: [{ paragraphId: "paragraph-1", text: "教师修订。" }],
        }),
      }), { DB: db } as never);

    expect((await ocr.saveRecognized("u1", id, 1, recognized)).ocrRevision).toBe(0);
    expect((await ocr.saveRecognized("u1", id, 1, recognized)).ocrRevision).toBe(1);
    sqlite.prepare("UPDATE reviews SET ocr_revision_cached = NULL WHERE id = ?").run(id);
    expect((await ocr.saveRecognized("u1", id, 1, recognized)).ocrRevision).toBe(2);
    expect(sqlite.prepare("SELECT ocr_revision_cached, summary_state_key FROM reviews WHERE id = ?").get(id))
      .toEqual({ ocr_revision_cached: 2, summary_state_key: `${revision}:1:2:-1:draft:-1` });
    expect((await patch(0, 1)).status).toBe(409);
    for (const invalidHeader of ["", "-1", "1.5", "01", "abc", "9007199254740992"]) {
      const invalidRes = await patch(2, invalidHeader);
      expect(invalidRes.status).toBe(400);
      await expect(invalidRes.json()).resolves.toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    }
    const legacy = await patch(2);
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toMatchObject({ data: { imageRevision: 1, ocr: { ocrRevision: 3 } } });
    expect((await ocr.saveRecognized("u1", id, 1, recognized)).ocrRevision).toBe(4);
    await enqueue();
    expect((await patch(4, 1)).status).toBe(409);
    await images.replace("u1", id, revision, [image], true);
    expect((await patch(0, 1)).status).toBe(409);
    await ocr.saveRecognized("u1", id, 2, recognized);
    expect((await patch(0, 1)).status).toBe(409);
    expect((await patch(0, 2)).status).toBe(200);
  });

  async function setupReport() {
    const context = await setup();
    const { db, id, ocr, enqueue } = context;
    const initial = await enqueue();
    sqlite.prepare("UPDATE analysis_jobs SET status = 'running', created_at = 1 WHERE id = ?").run(initial);
    await ocr.saveRecognized("u1", id, 1, recognized, { id: initial, attempt: 0 });
    const report = JSON.parse(paragraphReport);
    await savePipelineResult(db, {
      attempt: 0, id: initial, reviewId: id, ownerId: "u1", mode: "full", imageRevision: 1, config: JSON.parse(config),
    }, { report, annotations: [], ocrRevision: 0 });
    const headers = await sessionHeaders();
    const approveViaApi = (expectedRevision: number, submittedReport = report) =>
      worker.fetch(new Request(`https://grader.workers.dev/api/reviews/${id}/teacher-review`, {
        method: "POST", headers,
        body: JSON.stringify({ expectedRevision, studentName: "测试", report: submittedReport, annotations: [] }),
      }), { DB: db } as never);
    return { ...context, headers, report, approveViaApi, reanalysis: new D1Reanalysis(db) };
  }

  async function imageUpload() {
    const { id, db, revision } = await setup();
    const headers = await sessionHeaders();
    const objects = new Set([`users/u1/reviews/${id}/images/page.jpg`]);
    const files = {
      put: vi.fn(async (key: string) => { objects.add(key); }),
      delete: vi.fn(async (keys: string[]) => { keys.forEach((key) => objects.delete(key)); }),
    };
    const upload = (expectedRevision = revision) => {
      const form = new FormData();
      form.set("expectedRevision", String(expectedRevision));
      form.set("privacyConfirmed", "true");
      form.set("privacyNoticeVersion", "2026-07-22");
      form.set("imageMeta", JSON.stringify([{ width: 800, height: 1000 }]));
      form.append("images", new File([new Uint8Array([0xff, 0xd8, 0xff])], "page.jpg", { type: "image/jpeg" }));
      return worker.fetch(new Request(`https://grader.workers.dev/api/reviews/${id}/images`, {
        method: "POST", headers: { cookie: headers.cookie }, body: form,
      }), { DB: db, FILES: files } as never);
    };
    const liveKeys = () => sqlite.prepare("SELECT path FROM review_images WHERE review_id = ?").all(id)
      .map((row) => `users/u1/reviews/${id}/${(row as { path: string }).path}`);
    return { db, files, objects, upload, liveKeys, revision };
  }

  it("同毫秒两次换图均通过预读，只有胜者能写子表，冲突方只删除自己的新图", async () => {
    const { db, files, objects, upload, liveKeys } = await imageUpload();
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const original = db.batch.bind(db);
    let reached!: () => void;
    let resume!: () => void;
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    const released = new Promise<void>((resolve) => { resume = resolve; });
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      reached();
      await released;
      return original(statements);
    });
    const loser = upload();
    await paused;
    const winner = await upload();
    resume();
    expect(winner.status).toBe(200);
    expect((await loser).status).toBe(409);
    const [[lost], [won]] = files.put.mock.calls;
    expect(liveKeys()).toEqual([won]);
    expect([...objects]).toEqual([won]);
    expect(files.delete).toHaveBeenCalledWith([lost]);
  });

  it("换图已提交但响应丢失，D1 仍引用的新图不会被删除", async () => {
    const { db, files, objects, upload, liveKeys } = await imageUpload();
    const original = db.batch.bind(db);
    vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      await original(statements);
      throw new Error("lost response");
    });
    expect((await upload()).status).toBe(500);
    const key = files.put.mock.calls[0][0];
    expect(liveKeys()).toEqual([key]);
    expect(objects.has(key)).toBe(true);
    expect(files.delete).not.toHaveBeenCalled();
  });

  it("换图遇到未知 D1 瞬时异常时，即使当前 D1 暂无引用也不删新图，消除晚提交误删窗口", async () => {
    const { db, files, objects, upload, liveKeys } = await imageUpload();
    vi.spyOn(db, "batch").mockRejectedValueOnce(new Error("D1 network timeout"));
    expect((await upload()).status).toBe(500);
    const key = files.put.mock.calls[0][0];
    expect(liveKeys()).not.toContain(key);
    expect(objects.has(key)).toBe(true);
    expect(files.delete).not.toHaveBeenCalled();
  });

  it.each([true, false])("换图冲突只在明确无引用时清理上传，回查失败=%s", async (fail) => {
    const { db, files, objects, upload, revision } = await imageUpload();
    const prepare = db.prepare.bind(db);
    vi.spyOn(db, "prepare").mockImplementation((sql) => {
      if (fail && sql.includes("AS unreferenced")) throw new Error("D1 unavailable");
      return prepare(sql);
    });
    expect((await upload(revision - 1)).status).toBe(409);
    const key = files.put.mock.calls[0][0];
    expect(objects.has(key)).toBe(fail);
    expect(files.delete).toHaveBeenCalledTimes(fail ? 0 : 1);
  });

  it.each([
    ["analyze", false], ["revision-request", false], ["batch-reanalysis", false],
    ["revision-request", true], ["batch-reanalysis", true],
  ] as const)("%s 入库即待派发，发送失败满一分钟后补发，成功才清标记（入库响应丢失=%s）", async (entry, lost) => {
    const { db, id, revision, jobs, headers } = await setupReport();
    const original = db.batch.bind(db);
    if (lost) vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      await original(statements);
      throw new Error("lost response");
    });
    const expectedRevision = revision + 1;
    const batch = entry === "batch-reanalysis";
    const path = batch ? entry : `${id}/${entry}`;
    const body = batch ? { items: [{ reviewId: id, expectedRevision }] }
      : entry === "analyze" ? {} : { expectedRevision, commonIssue: "", contentSuggestion: "修改开头" };
    const pending = () => sqlite.prepare("SELECT id, error_code, created_at FROM analysis_jobs WHERE status = 'queued'").get() as
      { id: string; error_code: string | null; created_at: number };
    const markers: Array<string | null> = [];
    const fail = vi.fn(async () => {
      markers.push(pending().error_code);
      throw new Error("queue unavailable");
    });
    const response = await worker.fetch(new Request(`https://grader.workers.dev/api/reviews/${path}`, {
      method: "POST", headers, body: JSON.stringify(body),
    }), { DB: db, ANALYSIS_QUEUE: { send: fail, sendBatch: fail } } as never);
    expect(response.status).toBe(batch ? 200 : 202);
    expect(markers).toEqual(["QUEUE_PENDING"]);
    const job = pending();
    const now = vi.spyOn(Date, "now").mockReturnValue(job.created_at + 59_999);
    expect(await jobs.dispatchPendingQueue({ sendBatch: fail })).toBe(0);
    expect(fail).toHaveBeenCalledOnce();
    now.mockReturnValue(job.created_at + 60_000);
    await expect(jobs.dispatchPendingQueue({ sendBatch: fail })).rejects.toThrow("queue unavailable");
    expect(markers).toEqual(["QUEUE_PENDING", "QUEUE_PENDING"]);
    expect(await jobs.dispatchPendingQueue({ sendBatch: async (messages) => {
      expect(messages).toEqual([{ body: { jobId: job.id } }]);
      expect(pending().error_code).toBe("QUEUE_PENDING");
    } })).toBe(1);
    expect(pending().error_code).toBeNull();
  });

  it.each(["完整", "丢失", "部分缺失"])("单篇入队不另查新任务，异常时识别自身并派发（响应%s）", async (outcome) => {
    const { db, id } = await setup();
    const headers = await sessionHeaders();
    const prepare = vi.spyOn(db, "prepare");
    const original = db.batch.bind(db);
    if (outcome !== "完整") vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
      const result = await original(statements);
      if (outcome === "部分缺失") return result.slice(0, 1);
      throw new Error("lost response");
    });
    const send = vi.fn().mockResolvedValue(undefined);
    const submit = () => worker.fetch(new Request(`https://grader.workers.dev/api/reviews/${id}/analyze`, {
      method: "POST", headers, body: "{}",
    }), { DB: db, ANALYSIS_QUEUE: { send } } as never);
    const response = await submit();
    expect(response.status).toBe(202);
    const { data } = await response.json() as { data: { id: string } };
    expect(send).toHaveBeenCalledWith({ jobId: data.id });
    expect(sqlite.prepare("SELECT id, error_code FROM analysis_jobs").get()).toEqual({ id: data.id, error_code: null });
    expect(sqlite.prepare("SELECT analysis_run_id FROM reviews WHERE id = ?").get(id)).toEqual({ analysis_run_id: data.id });
    if (outcome === "完整") {
      expect(prepare.mock.calls.filter(([sql]) => /^\s*SELECT[\s\S]*FROM analysis_jobs/iu.test(sql))).toHaveLength(1);
    }
    expect((await submit()).status).toBe(202);
    expect(send).toHaveBeenCalledOnce();
  });

  it("消费者认领即清待派发标记，重复投递只执行一次", async () => {
    const { enqueue, consume } = await setup();
    const id = await enqueue();
    const states: unknown[] = [];
    const recognize = vi.spyOn(VisionOcrAdapter.prototype, "recognize").mockImplementation(async () => {
      states.push(sqlite.prepare("SELECT status, error_code FROM analysis_jobs WHERE id = ?").get(id));
      return unreadable;
    });
    await consume(id);
    await consume(id);
    expect(states).toEqual([{ status: "running", error_code: null }]);
    expect(recognize).toHaveBeenCalledOnce();
  });

  it.each([false, true])("导出 rev7 后改为 rev8，拒绝标记新版，兼容无版本旧请求（写入前竞态=%s）", async (race) => {
    const { id, db, headers, revision, approveViaApi } = await setupReport();
    expect((await approveViaApi(revision + 1)).status).toBe(200);
    sqlite.prepare("UPDATE reviews SET revision = 7 WHERE id = ?").run(id);
    const mark = (expectedRevision?: number) => worker.fetch(new Request(
      `https://grader.workers.dev/api/reviews/${id}/exported`, {
        method: "POST", headers, body: expectedRevision === undefined ? undefined : JSON.stringify({ expectedRevision }),
      }), { DB: db } as never);
    const change = () => sqlite.prepare("UPDATE reviews SET revision = 8 WHERE id = ?").run(id);
    if (race) {
      const prepare = db.prepare.bind(db);
      vi.spyOn(db, "prepare").mockImplementation((sql) => {
        if (sql.includes("UPDATE reviews SET status = 'exported'")) change();
        return prepare(sql);
      });
    } else change();
    const conflict = await mark(7);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({
      error: { code: "REVISION_CONFLICT", details: { conflictIds: [id], conflictCount: 1 } },
    });
    expect(sqlite.prepare("SELECT revision, status, exported_at FROM reviews WHERE id = ?").get(id))
      .toEqual({ revision: 8, status: "ready_for_review", exported_at: null });
    expect((await mark(-1)).status).toBe(400);
    expect((await mark(race ? 8 : undefined)).status).toBe(200);
    expect(sqlite.prepare("SELECT status FROM reviews WHERE id = ?").get(id)).toEqual({ status: "exported" });
  });

  it.each(["单篇退回", "批量退回", "提交后台修改"])("%s 后任务失败，旧报告不能回队、审核或导出", async (entry) => {
    const { id, revision, reanalysis, enqueue, consume, reader, writer, approveViaApi } = await setupReport();
    let expectedRevision = revision + 1;
    let jobId: string;
    if (entry === "提交后台修改") {
      const { job } = await reanalysis.requestRevision("u1", id, {
        expectedRevision, commonIssue: "", contentSuggestion: "修改开头",
      });
      jobId = job.id;
    } else {
      const rejected = await reanalysis.rejectReview("u1", id, { expectedRevision, reason: "", changeRequest: "" });
      expectedRevision = rejected.revision;
      if (entry === "批量退回") {
        const { submitted } = await reanalysis.commitBatch("u1", [{ reviewId: id, expectedRevision }]);
        jobId = submitted[0].jobId;
        expectedRevision = submitted[0].revision;
      } else {
        jobId = await enqueue();
      }
    }
    const state = () => sqlite.prepare("SELECT report_ocr_revision, summary_state_key FROM reviews WHERE id = ?").get(id);
    expect(state()).toEqual({ report_ocr_revision: null, summary_state_key: `${expectedRevision}:1:0:-1:analyzing:-1` });
    vi.spyOn(VisionOcrAdapter.prototype, "recognize").mockRejectedValue(new Error("AI_REQUEST_FAILED"));
    vi.spyOn(CompositionReviewAdapter.prototype, "analyzeText").mockRejectedValue(new Error("AI_REQUEST_FAILED"));
    await consume(jobId);
    expect(state()).toEqual({ report_ocr_revision: null, summary_state_key: `${expectedRevision}:1:0:-1:failed:-1` });
    expect(await reader.get("u1", id)).toMatchObject({
      status: "failed", revision: expectedRevision, reportStale: true, report: { grade: "A" }, ocr: { ocrRevision: 0 },
    });
    expect(await reader.queue("u1")).toEqual([]);
    expect((await approveViaApi(expectedRevision)).status).toBe(409);
    expect(await reader.checkExportable("u1", [{ id, revision: expectedRevision }])).toBe(false);
    expect(await writer.markExported("u1", id)).toBe(false);
  });

  it.each(["审核不通过", "提交后台修改"])("%s 后成功保存新报告，恢复审核和导出", async (entry) => {
    const { id, revision, report, reanalysis, consume, reader, writer, approveViaApi } = await setupReport();
    let jobId: string;
    if (entry === "审核不通过") {
      const rejected = await reanalysis.rejectReview("u1", id, {
        expectedRevision: revision + 1, reason: "修改结尾", changeRequest: "",
      });
      const { submitted } = await reanalysis.commitBatch("u1", [{ reviewId: id, expectedRevision: rejected.revision }]);
      jobId = submitted[0].jobId;
    } else {
      const { job } = await reanalysis.requestRevision("u1", id, {
        expectedRevision: revision + 1, commonIssue: "", contentSuggestion: "修改结尾",
      });
      jobId = job.id;
    }
    const replacement = { ...report, grade: "B" };
    vi.spyOn(CompositionReviewAdapter.prototype, "analyzeText").mockResolvedValue({ report: replacement, annotationAnchors: [] });
    await consume(jobId);
    const expectedRevision = revision + (entry === "审核不通过" ? 4 : 2);
    expect(await reader.get("u1", id)).toMatchObject({ reportStale: false, report: { grade: "B" } });
    expect(await reader.queue("u1")).toMatchObject([{ id, revision: expectedRevision, status: "ready_for_review" }]);
    expect((await approveViaApi(expectedRevision, replacement)).status).toBe(200);
    expect(await writer.markExported("u1", id)).toBe(true);
  });

  it("单篇入队未插入任务时恢复入队前的退回状态、报告关联和摘要", async () => {
    const { id, revision, reanalysis, enqueue } = await setupReport();
    await reanalysis.rejectReview("u1", id, { expectedRevision: revision + 1, reason: "", changeRequest: "" });
    const snapshot = () => sqlite.prepare("SELECT * FROM reviews WHERE id = ?").get(id);
    const before = snapshot();
    sqlite.exec("CREATE TRIGGER ignore_job BEFORE INSERT ON analysis_jobs BEGIN SELECT RAISE(IGNORE); END");
    await expect(enqueue()).rejects.toMatchObject({ code: "ANALYSIS_CONFLICT" });
    expect(snapshot()).toEqual(before);
  });

  it("全量 OCR 已递增但内容批改失败，旧报告不能回队或审核", async () => {
    const { id, revision, enqueue, consume, reader, writer, approveViaApi } = await setupReport();
    vi.spyOn(VisionOcrAdapter.prototype, "recognize").mockResolvedValue(recognized);
    const content = vi.spyOn(CompositionReviewAdapter.prototype, "analyzeText").mockRejectedValue(new Error("AI_REQUEST_FAILED"));
    const start = Date.now();
    await consume(await enqueue());
    expect(content).toHaveBeenCalledOnce();
    expect(content.mock.calls[0][0].deadlineMs).toBeGreaterThanOrEqual(start + 14 * 60_000);
    expect(content.mock.calls[0][0].deadlineMs).toBeLessThanOrEqual(Date.now() + 14 * 60_000);
    expect(await reader.get("u1", id)).toMatchObject({ status: "failed", reportStale: true, ocr: { ocrRevision: 1 } });
    expect(await reader.queue("u1")).toEqual([]);
    expect((await approveViaApi(revision + 1)).status).toBe(409);
    expect(await writer.markExported("u1", id)).toBe(false);
  });

  it("失败状态下只让有效逐段格式的报告进入队列", async () => {
    const { id, reader, consume, enqueue } = await setupReport();
    vi.spyOn(VisionOcrAdapter.prototype, "recognize").mockRejectedValue(new Error("AI_REQUEST_FAILED"));
    await consume(await enqueue());
    expect(await reader.queue("u1")).toMatchObject([{ id }]);
    for (const invalid of [
      "{", '{"sampleParagraphs":[]}', '{"version":2,"paragraphReviews":[]}',
      JSON.stringify({ ...JSON.parse(paragraphReport), paragraphReviews: [{}] }),
    ]) {
      sqlite.prepare("UPDATE reviews SET report = ? WHERE id = ?").run(invalid, id);
      expect(await reader.queue("u1")).toEqual([]);
    }
  });

  it.each(["识别失败", "图片不可读", "原文已变"])("%s 后仅原文匹配的旧报告可以再次审核并导出", async (scenario) => {
    const { id, revision, report, writer, reader, ocr, jobs, enqueue, consume } = await setupReport();
    const approve = (expectedRevision: number) => writer.completeTeacherReview("u1", id, {
      expectedRevision, studentName: "测试", report: { ...report, personalizedComment: "教师手工修改。" }, annotations: [],
    });
    await approve(revision + 1);
    expect(await writer.markExported("u1", id)).toBe(true);
    // 即使旧审核时间仍在，活跃任务也不能被旧页面抢占或标为已导出。
    if (scenario === "识别失败") {
      sqlite.prepare("UPDATE reviews SET analysis_run_id = 'active' WHERE id = ?").run(id);
      await expect(approve(revision + 2)).rejects.toMatchObject({ name: "RevisionConflictError" });
      expect(await reader.checkExportable("u1", [{ id, revision: revision + 2 }])).toBe(false);
      expect(await writer.markExported("u1", id)).toBe(false);
      sqlite.prepare("UPDATE reviews SET analysis_run_id = NULL WHERE id = ?").run(id);
    }
    const snapshot = () => sqlite.prepare("SELECT report, ocr_checkpoint, report_ocr_revision FROM reviews WHERE id = ?").get(id);
    const before = snapshot();
    if (scenario === "原文已变") {
      await ocr.editParagraphTexts("u1", id, 0, [{ paragraphId: "paragraph-1", text: "已变化。" }]);
    }
    const jobId = await enqueue();
    expect(sqlite.prepare("SELECT teacher_reviewed_at FROM reviews WHERE id = ?").get(id)).toEqual({ teacher_reviewed_at: null });
    await expect(approve(revision + 2)).rejects.toMatchObject({ name: "RevisionConflictError" });
    expect(await writer.markExported("u1", id)).toBe(false);
    const vision = vi.spyOn(VisionOcrAdapter.prototype, "recognize");
    if (scenario === "图片不可读") vision.mockResolvedValue(unreadable);
    else vision.mockRejectedValue(new Error("AI_REQUEST_FAILED"));
    await consume(jobId);
    expect(vision).toHaveBeenCalledOnce();
    expect(await jobs.latest("u1", id)).toMatchObject({ id: jobId, status: "failed" });
    expect(await reader.get("u1", id)).toMatchObject({ status: "failed", reportStale: scenario === "原文已变" });
    if (scenario === "原文已变") {
      expect(await reader.queue("u1")).toEqual([]);
      await expect(approve(revision + 2)).rejects.toMatchObject({ name: "RevisionConflictError" });
      expect(await writer.markExported("u1", id)).toBe(false);
      return;
    }
    if (scenario === "图片不可读") expect(await jobs.latest("u1", id)).toMatchObject({ message: expect.stringContaining("重拍") });
    expect(snapshot()).toEqual(before);
    expect(await reader.queue("u1")).toMatchObject([{ id, status: "failed" }]);
    await approve(revision + 2);
    expect(await reader.checkExportable("u1", [{ id, revision: revision + 3 }])).toBe(true);
    expect(await writer.markExported("u1", id)).toBe(true);
  });

  it("首次识别不可读仍写入检查点并提示重拍", async () => {
    const { id, reader, jobs, enqueue, consume } = await setup();
    vi.spyOn(VisionOcrAdapter.prototype, "recognize").mockResolvedValue(unreadable);
    await consume(await enqueue());
    expect(await jobs.latest("u1", id)).toMatchObject({ status: "succeeded" });
    expect(await reader.get("u1", id)).toMatchObject({
      status: "needs_better_images", report: null, ocr: { pages: [{ readable: false }] },
    });
  });

  it("班级 + 非空题目组合筛选命中 0016 三列复合索引，且空/非空班级 × NULL/空串/非空题目列表与计数完全准确", async () => {
    const localSqlite = migratedDatabase();
    try {
      const baseTime = 1_700_000_000_000;
      const insertReview = localSqlite.prepare(`
        INSERT INTO reviews (
          id, owner_id, status, student_name, class_name, config, report,
          revision, image_revision, has_report, summary_title, summary_grade,
          summary_is_legacy, ocr_revision_cached, report_ocr_revision,
          export_ready_version, summary_state_key, teacher_reviewed_at,
          created_at, updated_at
        ) VALUES (
          ?, 'u1', 'ready_for_review', ?, ?, ?, ?,
          1, 1, 1, ?, 'A',
          0, 0, 0,
          '1:1:0:0', ?, ?,
          ?, ?
        )
      `);
      const seed = (id: string, studentName: string, className: string, summaryTitle: string | null, offsetSec: number) => {
        const reviewedAt = baseTime + offsetSec * 1000;
        const rowConfig = JSON.stringify({
          title: summaryTitle ?? "",
          grade: "六年级",
          writingRequirements: "叙事",
          targetCharacters: 600,
          structureRequirements: "完整",
          scoringFocus: "细节",
          templateType: "custom",
        });
        insertReview.run(
          id,
          studentName,
          className,
          rowConfig,
          paragraphReport,
          summaryTitle,
          `1:1:0:0:ready_for_review:${reviewedAt}`,
          reviewedAt,
          baseTime + offsetSec * 1000,
          baseTime + offsetSec * 1000,
        );
      };

      // 6-cell matrix: className ∈ {"", "六（1）班"} × summary_title ∈ {NULL, "", "春天的风"}
      seed("r-empty-null", "甲一", "", null, 1);
      seed("r-empty-blank", "甲二", "", "", 2);
      seed("r-empty-titled", "甲三", "", "春天的风", 3);
      seed("r-c1-null", "乙一", "六（1）班", null, 4);
      seed("r-c1-blank", "乙二", "六（1）班", "", 5);
      seed("r-c1-titled", "乙三", "六（1）班", "春天的风", 6);
      // Extra noise rows to ensure query planner prefers indexes
      seed("r-c2-other", "丙一", "六（2）班", "秋天的雨", 7);

      const db = d1Shim(localSqlite);
      const capturedQueries: Array<{ sql: string; params: unknown[] }> = [];
      const spyingDb: D1Database = {
        prepare(sql: string) {
          const prepared = db.prepare(sql);
          return {
            ...prepared,
            bind(...params: unknown[]) {
              capturedQueries.push({ sql, params });
              return prepared.bind(...params);
            },
          } as D1PreparedStatement;
        },
        batch: db.batch.bind(db),
      } as D1Database;
      const reader = new D1ReviewReader(spyingDb);

      // 1. 班级 + 非空题目：验证列表、计数、可导出与交齐比对 SQL 全部命中 0016 三列复合索引
      const combo = await reader.summaryPage("u1", {
        classFilter: "六（1）班",
        titleFilter: "春天的风",
        page: 1,
        pageSize: 20,
      });
      expect(combo.totalFiltered).toBe(1);
      expect(combo.items.map((item) => item.id)).toEqual(["r-c1-titled"]);
      expect(combo.exportableReviewedIds).toEqual(["r-c1-titled"]);
      expect(combo.titleSubmissions?.map((item) => item.id)).toEqual(["r-c1-titled"]);

      const explainPlan = (query: { sql: string; params: unknown[] } | undefined, label: string): string => {
        expect(query, `expected captured SQL for ${label}`).toBeDefined();
        const plan = localSqlite.prepare(`EXPLAIN QUERY PLAN ${query!.sql}`).all(...query!.params) as Array<{ detail: string }>;
        return plan.map((row) => row.detail).join(" | ");
      };

      const comboQueries = capturedQueries.filter(
        ({ sql }) => sql.includes("class_name = ?") && sql.includes("summary_title = ?"),
      );
      // 逐条断言 5 条组合筛选查询（可导出、计数、匹配失败、交齐比对、分页列表）各自命中 0016 三列复合索引
      expect(comboQueries).toHaveLength(5);
      const comboNamed = {
        exportable: comboQueries.find(({ sql }) => sql.includes("export_ready_version =")),
        totalFiltered: comboQueries.find(({ sql }) => sql.includes("COUNT(*) AS total_filtered")),
        matchingFailed: comboQueries.find(({ sql }) => sql.includes("AND status = 'failed'")),
        titleSubmissions: comboQueries.find(({ sql }) => sql.includes("LIMIT 1001")),
        pageList: comboQueries.find(({ sql }) => sql.includes("LIMIT ? OFFSET ?")),
      };
      for (const [label, query] of Object.entries(comboNamed)) {
        expect(explainPlan(query, `combo:${label}`)).toContain("reviews_owner_class_title_updated_idx");
      }

      // 2. 仅非空题目（不限班级）：逐条验证 5 条查询命中 reviews_owner_title_updated_idx
      capturedQueries.length = 0;
      const titleOnly = await reader.summaryPage("u1", {
        classFilter: null,
        titleFilter: "春天的风",
        page: 1,
        pageSize: 20,
      });
      expect(titleOnly.totalFiltered).toBe(2);
      expect(titleOnly.items.map((item) => item.id)).toEqual(["r-c1-titled", "r-empty-titled"]);
      expect(titleOnly.exportableReviewedIds).toEqual(["r-c1-titled", "r-empty-titled"]);
      const titleOnlyQueries = capturedQueries.filter(
        ({ sql }) => !sql.includes("class_name = ?") && sql.includes("summary_title = ?"),
      );
      expect(titleOnlyQueries).toHaveLength(5);
      const titleOnlyNamed = {
        exportable: titleOnlyQueries.find(({ sql }) => sql.includes("export_ready_version =")),
        totalFiltered: titleOnlyQueries.find(({ sql }) => sql.includes("COUNT(*) AS total_filtered")),
        matchingFailed: titleOnlyQueries.find(({ sql }) => sql.includes("AND status = 'failed'")),
        titleSubmissions: titleOnlyQueries.find(({ sql }) => sql.includes("LIMIT 1001")),
        pageList: titleOnlyQueries.find(({ sql }) => sql.includes("LIMIT ? OFFSET ?")),
      };
      for (const [label, query] of Object.entries(titleOnlyNamed)) {
        expect(explainPlan(query, `titleOnly:${label}`)).toContain("reviews_owner_title_updated_idx");
      }

      // 3. 空班级 × 非空题目
      const emptyClassTitled = await reader.summaryPage("u1", {
        classFilter: "",
        titleFilter: "春天的风",
        page: 1,
        pageSize: 20,
      });
      expect(emptyClassTitled.totalFiltered).toBe(1);
      expect(emptyClassTitled.items.map((item) => item.id)).toEqual(["r-empty-titled"]);
      expect(emptyClassTitled.exportableReviewedIds).toEqual(["r-empty-titled"]);

      // 4. 空班级 × 空题目（同时命中 NULL 与 ''）
      const emptyClassUntitled = await reader.summaryPage("u1", {
        classFilter: "",
        titleFilter: "",
        page: 1,
        pageSize: 20,
      });
      expect(emptyClassUntitled.totalFiltered).toBe(2);
      expect(emptyClassUntitled.items.map((item) => item.id)).toEqual(["r-empty-blank", "r-empty-null"]);
      expect(emptyClassUntitled.exportableReviewedIds).toEqual(["r-empty-blank", "r-empty-null"]);

      // 5. 非空班级 × 空题目（同时命中 NULL 与 ''）
      const c1Untitled = await reader.summaryPage("u1", {
        classFilter: "六（1）班",
        titleFilter: "",
        page: 1,
        pageSize: 20,
      });
      expect(c1Untitled.totalFiltered).toBe(2);
      expect(c1Untitled.items.map((item) => item.id)).toEqual(["r-c1-blank", "r-c1-null"]);
      expect(c1Untitled.exportableReviewedIds).toEqual(["r-c1-blank", "r-c1-null"]);

      // 6. 不限班级 × 空题目（跨班级命中全部 NULL 与 ''）
      const allUntitled = await reader.summaryPage("u1", {
        classFilter: null,
        titleFilter: "",
        page: 1,
        pageSize: 20,
      });
      expect(allUntitled.totalFiltered).toBe(4);
      expect(allUntitled.items.map((item) => item.id)).toEqual([
        "r-c1-blank",
        "r-c1-null",
        "r-empty-blank",
        "r-empty-null",
      ]);
      expect(allUntitled.exportableReviewedIds).toEqual([
        "r-c1-blank",
        "r-c1-null",
        "r-empty-blank",
        "r-empty-null",
      ]);
    } finally {
      localSqlite.close();
    }
  });
});
