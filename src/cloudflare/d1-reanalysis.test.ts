import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";

import { guidanceForPrompt, readReviewGuidance } from "../grading-opinions/review-guidance";
import {
  D1Reanalysis,
  D1ReanalysisBatchError,
  type D1ReanalysisStatement,
} from "./d1-reanalysis";

const OWNER = "teacher-1";
const REVIEW = "review-1";
const ASSIGNMENT = "assignment-1";
const CHECKPOINT = JSON.stringify({
  version: 1,
  sourceRevision: 4,
  ocrRevision: 2,
  editedAt: null,
  pages: [{ pageIndex: 0, text: "原文", readable: true, warnings: [], blocks: [] }],
});
const V2_CHECKPOINT = JSON.stringify({
  version: 2,
  sourceRevision: 4,
  ocrRevision: 2,
  editedAt: null,
  pages: [{
    pageIndex: 0,
    text: "原文",
    readable: true,
    warnings: [],
    blocks: [{ text: "原文", x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
  }],
  paragraphs: [{
    id: "paragraph-1",
    paragraphIndex: 0,
    text: "原文",
    segments: [{ pageIndex: 0, text: "原文", x: 0.1, y: 0.1, width: 0.3, height: 0.1 }],
  }],
});
const PARAGRAPH_REPORT = JSON.stringify({
  version: 2,
  themeFit: "fits",
  themeReason: "切题",
  personalizedComment: "真实",
  painPoints: [],
  commonIssues: [],
  revisionSuggestions: [],
  grade: "A-",
  diagnostics: {
    authenticityAndRelevance: { finding: "真实", action: "保留" },
    materialAndDetails: { finding: "具体", action: "补写" },
    structure: { finding: "完整", action: "强化" },
    language: { finding: "自然", action: "精简" },
  },
  paragraphReviews: [{
    paragraphId: "paragraph-1",
    suggestions: [{ problem: "保留", advice: "保留原句", example: "原文" }],
    revisedText: "原文",
  }],
  parentFeedbacks: [],
});

function statement(
  sql: string,
  handlers: Partial<Record<"all" | "first" | "run", unknown>> = {},
) {
  const value = {
    sql,
    bindings: [] as unknown[],
    bind(...args: unknown[]) {
      (this as unknown as { bindings: unknown[] }).bindings = args;
      return this;
    },
    all: handlers.all ?? vi.fn(async () => ({ results: [] })),
    first: handlers.first ?? vi.fn(async () => null),
    run: handlers.run ?? vi.fn(async () => ({ meta: { changes: 0 } })),
  } as unknown as D1ReanalysisStatement & { sql: string; bindings: unknown[] };
  return value;
}

function reviewRow(overrides: Record<string, unknown> = {}) {
  return {
    id: REVIEW,
    status: "ready_for_review",
    student_name: "小明",
    config: JSON.stringify({
      title: "  春天  ",
      grade: "六年级",
      writingRequirements: "写一件事",
      targetCharacters: 600,
      structureRequirements: "完整",
      scoringFocus: "细节",
      templateType: "custom",
    }),
    revision: 3,
    image_revision: 4,
    ocr_checkpoint: CHECKPOINT,
    deleting_at: null,
    image_count: 1,
    report: JSON.stringify({ sampleParagraphs: [{ title: "旧示例", text: "原文", suggestion: "修改" }] }),
    ...overrides,
  };
}

describe("D1Reanalysis", () => {
  it("完全不能用只更新作文状态，不插入分析任务", async () => {
    const statements: Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }> = [];
    const database = {
      prepare: vi.fn((sql: string) => {
        const prepared = statement(sql, {
          first: vi.fn(async () => reviewRow()),
          run: vi.fn(async () => ({ meta: { changes: 1 } })),
        }) as D1ReanalysisStatement & { sql: string; bindings: unknown[] };
        statements.push(prepared);
        return prepared;
      }),
      batch: vi.fn(),
    } as unknown as D1Database;

    await expect(new D1Reanalysis(database).rejectReview(OWNER, REVIEW, {
      expectedRevision: 3,
      reason: "  离题  ",
      changeRequest: "   ",
    })).resolves.toEqual({
      id: REVIEW,
      status: "rejected",
      revision: 4,
      rejectionReason: "离题",
      rejectionChangeRequest: null,
    });

    expect(database.batch).not.toHaveBeenCalled();
    expect(statements.some(({ sql }) => /INSERT INTO analysis_jobs/iu.test(sql))).toBe(false);
    const update = statements.find(({ sql }) => /UPDATE reviews SET status = 'rejected'/u.test(sql));
    expect(update?.sql).toContain("analysis_run_id = NULL");
    expect(update?.bindings.slice(0, 2)).toEqual(["离题", null]);
  });

  it("预览只使用 all，跨 owner 只返回安全的 REVIEW_NOT_FOUND", async () => {
    const calls: string[] = [];
    const database = {
      prepare: vi.fn((sql: string) => {
        calls.push(sql);
        if (sql.includes("FROM reviews")) {
          return statement(sql, { all: vi.fn(async () => ({ results: [reviewRow()] })) });
        }
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM saved_assignments")) {
          return statement(sql, {
            all: vi.fn(async () => ({ results: [{
              id: ASSIGNMENT,
              title: " 春天 ",
              updated_at: 1_700_000_000_000,
            }] })),
          });
        }
        return statement(sql, { all: vi.fn(async () => ({ results: [] })) });
      }),
      batch: vi.fn(),
      exec: vi.fn(),
    } as unknown as D1Database;

    const result = await new D1Reanalysis(database).preview(OWNER, [REVIEW, "other-owner-review"]);

    expect(result.matched).toEqual([expect.objectContaining({
      reviewId: REVIEW,
      studentName: "小明",
      title: "春天",
      expectedRevision: 3,
      assignmentId: ASSIGNMENT,
      assignmentUpdatedAt: new Date(1_700_000_000_000).toISOString(),
    })]);
    expect(result.skipped).toEqual([{
      reviewId: "other-owner-review",
      code: "REVIEW_NOT_FOUND",
      reason: "作文不存在或已不可用",
    }]);
    expect(database.batch).not.toHaveBeenCalled();
    expect(database.exec).not.toHaveBeenCalled();
    expect(calls.every((sql) => !/^\s*(UPDATE|INSERT|DELETE)/iu.test(sql))).toBe(true);
  });

  it("并发保存导致建单失败时，本篇及长期规则都不得生效", async () => {
    const sqlite = new Database(":memory:");
    sqlite.exec(`CREATE TABLE analysis_jobs (id TEXT, owner_id TEXT, review_id TEXT);
      CREATE TABLE grading_opinions (id TEXT, owner_id TEXT, body TEXT, reason TEXT, change_request TEXT, paragraph_label TEXT, category TEXT, scope TEXT, source_review_id TEXT, source_job_id TEXT, source_student_name TEXT, source_class_name TEXT, source_title TEXT, created_at INTEGER, updated_at INTEGER);`);
    const database = {
      prepare: (sql: string) => statement(sql, { first: async () => reviewRow() }),
      batch: async (items: Array<{ sql: string; bindings: unknown[] }>) => items.map((item) => ({ meta: {
        changes: item.sql.includes("INSERT INTO grading_opinions") ? sqlite.prepare(item.sql).run(...item.bindings).changes : 0,
      } })),
    } as unknown as D1Database;
    try {
      await expect(new D1Reanalysis(database).requestRevision(OWNER, REVIEW, {
        expectedRevision: 3, commonIssue: "结尾留白", contentSuggestion: "补动作", commonIssueScope: "standing",
      })).rejects.toMatchObject({ code: "REVISION_CONFLICT" });
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM grading_opinions").get()).toEqual({ count: 0 });
    } finally { sqlite.close(); }
  });

  it.each(["essay", "standing"] as const)("旧报告退回排 full 任务并按明确范围 %s 归档", async (scope) => {
    const statements: Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }> = [];
    const database = {
      prepare: vi.fn((sql: string) => {
        const prepared = statement(sql, {
          first: vi.fn(async () => reviewRow()),
        }) as D1ReanalysisStatement & { sql: string; bindings: unknown[] };
        statements.push(prepared);
        return prepared;
      }),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) =>
        batchStatements.map(() => ({ meta: { changes: 1 } }))),
    } as unknown as D1Database;
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-1");

    const result = await new D1Reanalysis(database).requestRevision(OWNER, REVIEW, {
      expectedRevision: 3,
      commonIssue: "重新关注结尾",
      commonIssueScope: scope,
      contentSuggestion: "补一件事",
    });

    expect(database.batch).toHaveBeenCalledOnce();
    expect(statements.filter(({ sql }) => /UPDATE reviews/iu.test(sql))).toHaveLength(1);
    expect(statements.filter(({ sql }) => /INSERT INTO analysis_jobs/iu.test(sql))).toHaveLength(1);
    const update = statements.find(({ sql }) => /UPDATE reviews/iu.test(sql))!;
    const insert = statements.find(({ sql }) => /INSERT INTO analysis_jobs/iu.test(sql))!;
    expect(update.sql).toContain("deleting_at IS NULL");
    expect(update.sql).toContain("teacher_reviewed_at = NULL");
    expect(update.sql).toContain("pdf_filename = NULL");
    expect(insert.sql).toContain("SELECT");
    expect(insert.sql).toContain("analysis_run_id = ?");
    expect(result).toMatchObject({
      newlyQueued: true,
      job: { id: "job-1", reviewId: REVIEW, mode: "full", status: "queued" },
    });
    expect(update.sql).not.toContain("sourceRevision");
    expect(insert.bindings).toContain("full");
    expect(insert.bindings).toContainEqual(expect.stringContaining("重新关注结尾"));
    expect(insert.bindings).toContainEqual(expect.stringContaining("补一件事"));
    const archived = statements.filter(({ sql }) => /INSERT INTO grading_opinions/u.test(sql));
    expect(archived).toHaveLength(scope === "standing" ? 3 : 2);
    if (scope === "standing") expect(archived.shift()?.bindings).toContain("standing");
    expect(archived[0]?.bindings).toEqual(expect.arrayContaining(["重新关注结尾", "结构", "essay", "小明", "春天", "job-1"]));
    expect(archived[1]?.bindings).toEqual(expect.arrayContaining(["补一件事", "内容", "essay", "job-1"]));
  });

  it("逐段报告与 OCR v2 单篇退回排 content_only", async () => {
    const statements: Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }> = [];
    const database = {
      prepare: vi.fn((sql: string) => {
        const prepared = statement(sql, {
          first: vi.fn(async () => reviewRow({
            ocr_checkpoint: V2_CHECKPOINT,
            report: PARAGRAPH_REPORT,
          })),
        }) as D1ReanalysisStatement & { sql: string; bindings: unknown[] };
        statements.push(prepared);
        return prepared;
      }),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) =>
        batchStatements.map(() => ({ meta: { changes: 1 } }))),
    } as unknown as D1Database;
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-v2");

    const result = await new D1Reanalysis(database).requestRevision(OWNER, REVIEW, {
      expectedRevision: 3,
      commonIssue: "重新关注结尾",
      contentSuggestion: "补一件事",
    });

    expect(result.job).toMatchObject({ mode: "content_only" });
    expect(statements.find(({ sql }) => /UPDATE reviews/iu.test(sql))?.sql)
      .toContain("sourceRevision");
    expect(statements.find(({ sql }) => /INSERT INTO analysis_jobs/iu.test(sql))?.bindings)
      .toContain("content_only");
  });

  function commitHarness(options: { assignmentUpdatedAt?: number; essayRows?: Array<Record<string, unknown>> } = {}) {
    const batches: Array<Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }>> = [];
    let assignmentReads = 0;
    const database = {
      prepare: vi.fn((sql: string) => {
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM saved_assignments")) assignmentReads += 1;
        return statement(sql, {
          first: vi.fn(async () => reviewRow({ report: "old-report" })),
          all: vi.fn(async () => sql.includes("FROM saved_assignments") ? {
            results: [{ id: ASSIGNMENT, title: " 春天 ", config: reviewRow().config, updated_at: options.assignmentUpdatedAt ?? 1_700_000_000_000 }],
          } : sql.includes("scope = 'essay'") ? { results: options.essayRows ?? [] } : { results: [] }),
        });
      }),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) => {
        batches.push(batchStatements as Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }>);
        return batchStatements.map(() => ({ meta: { changes: 1 } }));
      }),
    } as unknown as D1Database;
    return { database, batches, assignmentReads: () => assignmentReads };
  }
  const commitItem = {
    reviewId: REVIEW,
    expectedRevision: 3,
    assignmentId: ASSIGNMENT,
    expectedAssignmentUpdatedAt: new Date(1_700_000_000_000).toISOString(),
  };

  it("批量确认默认不覆盖 reviews.config，逐项独立 batch 且保留旧报告", async () => {
    const harness = commitHarness();
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-batch");

    const result = await new D1Reanalysis(harness.database).commitBatch(OWNER, [commitItem]);

    expect(harness.batches).toHaveLength(1);
    expect(harness.batches[0][0].sql).toContain("revision = revision + 1");
    expect(harness.batches[0][0].sql).not.toContain("saved_assignments");
    expect(harness.batches[0][0].sql).not.toMatch(/\bconfig\s*=/u);
    expect(harness.batches[0][0].sql).not.toContain("report = NULL");
    expect(harness.assignmentReads()).toBe(0);
    expect(harness.batches[0].find(({ sql }) => /INSERT INTO analysis_jobs/iu.test(sql))?.bindings)
      .toContain("full");
    expect(result).toEqual({
      submitted: [{ reviewId: REVIEW, jobId: "job-batch", revision: 4 }],
      skipped: [],
    });
  });

  it("不覆盖框架时，预览后框架被修改也不拒绝", async () => {
    const harness = commitHarness({ assignmentUpdatedAt: 1_800_000_000_000 });
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-batch");
    await expect(new D1Reanalysis(harness.database).commitBatch(OWNER, [commitItem], { applyCurrentFramework: false }))
      .resolves.toMatchObject({ submitted: [{ reviewId: REVIEW }], skipped: [] });
  });

  it("applyCurrentFramework=true 时读取数据库 assignment.config 覆盖，并在框架变动时跳过", async () => {
    const harness = commitHarness();
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-batch");
    await new D1Reanalysis(harness.database).commitBatch(OWNER, [commitItem], { applyCurrentFramework: true });
    expect(harness.batches[0][0].sql).toContain("SELECT config FROM saved_assignments");
    expect(harness.batches[0][0].bindings.slice(0, 4)).toEqual([ASSIGNMENT, OWNER, 1_700_000_000_000, "春天"]);

    const changed = commitHarness({ assignmentUpdatedAt: 1_800_000_000_000 });
    await expect(new D1Reanalysis(changed.database).commitBatch(OWNER, [commitItem], { applyCurrentFramework: true }))
      .resolves.toMatchObject({ submitted: [], skipped: [{ reviewId: REVIEW, code: "FRAMEWORK_CHANGED" }] });
    expect(changed.batches).toHaveLength(0);
  });

  it("批量确认与单篇退回使用同一合并：章皓轩的本篇意见全部有效且无重复", async () => {
    const row = (text: string, beijing: string) => ({ text, paragraphLabel: null, category: "内容", sourceReviewId: REVIEW, updatedAt: Date.parse(`${beijing.replace(" ", "T")}+08:00`) });
    const essayRows = [
      row("这个主人公是数学老师，男的，姓金。时间是请他们吃炸鸡\n这个老师是数学老师，金老师\n名人名言不合适，字数不够", "2026-11-05 10:14:01"),
      row("这个主人公是数学老师，男的，姓金。时间是请他们吃炸鸡\n这个老师是数学老师，金老师\n名人名言不合适", "2026-11-05 10:01:58"),
      row("这个主人公是数学老师，男的，姓金。时间是请他们吃炸鸡", "2026-10-28 15:57:35"),
      row("这个老师是数学老师，金老师", "2026-10-28 15:32:32"),
      row("名人名言不合适", "2026-10-28 15:32:32"),
    ];
    const batch = commitHarness({ essayRows });
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-batch");
    await new D1Reanalysis(batch.database).commitBatch(OWNER, [commitItem]);
    const batchGuidance = batch.batches[0][1].bindings[3] as string;
    expect(readReviewGuidance(batchGuidance).history.split("\n")).toEqual([
      "[2026-11-05] 这个主人公是数学老师，男的，姓金。",
      "[2026-11-05] 时间是请他们吃炸鸡",
      "[2026-11-05] 这个老师是数学老师，金老师",
      "[2026-11-05] 名人名言不合适，字数不够",
    ]);
    expect(guidanceForPrompt(batchGuidance)).toContain("以下全部有效；同一事项前后矛盾时以日期较新的为准");

    const single = commitHarness({ essayRows });
    await new D1Reanalysis(single.database).requestRevision(OWNER, REVIEW, { expectedRevision: 3, commonIssue: "", contentSuggestion: "结尾再点题" });
    const singleGuidance = single.batches[0][1].bindings[3] as string;
    expect(readReviewGuidance(singleGuidance).history).toBe(readReviewGuidance(batchGuidance).history);
    expect(readReviewGuidance(singleGuidance).current).toBe("[内容建议]\n结尾再点题");
  });

  it("Queue 投递补偿只处理仍 queued 且仍由目标 job 占用的记录", async () => {
    const statements: Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }> = [];
    const database = {
      prepare: vi.fn((sql: string) => {
        const prepared = statement(sql) as D1ReanalysisStatement & { sql: string; bindings: unknown[] };
        statements.push(prepared);
        return prepared;
      }),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) =>
        batchStatements.map(() => ({ meta: { changes: 1 } }))),
    } as unknown as D1Database;

    await new D1Reanalysis(database).markDispatchFailed(OWNER, ["job-1"]);

    expect(database.batch).toHaveBeenCalledOnce();
    expect(statements[0].sql).toContain("status = 'queued'");
    expect(statements[0].sql).toContain("QUEUE_DISPATCH_FAILED");
    expect(statements[1].sql).toContain("analysis_run_id = ?");
    expect(statements[1].sql).toContain("status = 'analyzing'");
  });

  it("识别原文缺失或失效但原图还在时仍可重新分析", async () => {
    const database = {
      prepare: vi.fn((sql: string) => {
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM reviews")) {
          return statement(sql, { all: vi.fn(async () => ({ results: [reviewRow({
            ocr_checkpoint: JSON.stringify({ sourceRevision: 3 }),
          })] })) });
        }
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM saved_assignments")) {
          return statement(sql, {
            all: vi.fn(async () => ({ results: [{
              id: ASSIGNMENT,
              title: " 春天 ",
              updated_at: 1_700_000_000_000,
            }] })),
          });
        }
        return statement(sql, { all: vi.fn(async () => ({ results: [] })) });
      }),
    } as unknown as D1Database;

    await expect(new D1Reanalysis(database).preview(OWNER, [REVIEW])).resolves.toEqual({
      matched: [expect.objectContaining({ reviewId: REVIEW, expectedRevision: 3 })],
      skipped: [],
    });
  });

  it("原图也没有时跳过并说明原因", async () => {
    const database = {
      prepare: vi.fn((sql: string) => {
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM reviews")) {
          return statement(sql, { all: vi.fn(async () => ({ results: [reviewRow({
            image_count: 0,
            ocr_checkpoint: null,
          })] })) });
        }
        return statement(sql, { all: vi.fn(async () => ({ results: [] })) });
      }),
    } as unknown as D1Database;

    await expect(new D1Reanalysis(database).preview(OWNER, [REVIEW])).resolves.toEqual({
      matched: [],
      skipped: [{
        reviewId: REVIEW,
        studentName: "小明",
        title: "春天",
        code: "IMAGES_MISSING",
        reason: "原始图片不存在，无法重新识别",
      }],
    });
  });

  it("没有当前识别原文时单篇退回仍排 full，SQL 不再要求 checkpoint", async () => {
    const statements: Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }> = [];
    const database = {
      prepare: vi.fn((sql: string) => {
        const prepared = statement(sql, {
          first: vi.fn(async () => reviewRow({ ocr_checkpoint: null, status: "failed", report: null })),
        }) as D1ReanalysisStatement & { sql: string; bindings: unknown[] };
        statements.push(prepared);
        return prepared;
      }),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) =>
        batchStatements.map(() => ({ meta: { changes: 1 } }))),
    } as unknown as D1Database;
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-missing-ocr");

    const result = await new D1Reanalysis(database).requestRevision(OWNER, REVIEW, {
      expectedRevision: 3,
      commonIssue: "分析失败",
      contentSuggestion: "从原图重新识别",
    });

    expect(result.job).toMatchObject({ mode: "full" });
    expect(statements.find(({ sql }) => /UPDATE reviews/iu.test(sql))?.sql).not.toContain("sourceRevision");
  });

  it("活动任务唯一竞态映射为 ANALYSIS_ACTIVE，而不是向上暴露 D1 错误", async () => {
    const database = {
      prepare: vi.fn((sql: string) => statement(sql, {
        first: vi.fn(async () => reviewRow()),
      })),
      batch: vi.fn(async () => {
        throw Object.assign(new Error("UNIQUE constraint failed: analysis_jobs.review_id"), { code: "D1_ERROR" });
      }),
    } as unknown as D1Database;

    await expect(new D1Reanalysis(database).requestRevision(OWNER, REVIEW, {
      expectedRevision: 3,
      commonIssue: "原因",
      contentSuggestion: "要求",
    })).rejects.toMatchObject({ code: "ANALYSIS_ACTIVE" });
  });

  it("批量项分别 batch，第一项成功时第二项冲突仍返回 partial success", async () => {
    let reviewReads = 0;
    let assignmentReads = 0;
    let batchCalls = 0;
    const database = {
      prepare: vi.fn((sql: string) => {
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM saved_assignments")) {
          assignmentReads += 1;
          return statement(sql, {
            all: vi.fn(async () => ({ results: [{
              id: ASSIGNMENT,
              title: " 春天 ",
              config: reviewRow().config,
              updated_at: 1_700_000_000_000,
            }] })),
          });
        }
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM reviews")) {
          reviewReads += 1;
          return statement(sql, {
            first: vi.fn(async () => reviewReads < 3 ? reviewRow() : reviewRow({ revision: 4 })),
          });
        }
        return statement(sql);
      }),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) => {
        batchCalls += 1;
        return batchStatements.map(() => ({ meta: { changes: batchCalls === 1 ? 1 : 0 } }));
      }),
    } as unknown as D1Database;
    let nextJob = 0;
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `job-${++nextJob}`);

    await expect(new D1Reanalysis(database).commitBatch(OWNER, [
      {
        reviewId: REVIEW,
        expectedRevision: 3,
        assignmentId: ASSIGNMENT,
        expectedAssignmentUpdatedAt: new Date(1_700_000_000_000).toISOString(),
      },
      {
        reviewId: "review-2",
        expectedRevision: 3,
        assignmentId: ASSIGNMENT,
        expectedAssignmentUpdatedAt: new Date(1_700_000_000_000).toISOString(),
      },
    ], { applyCurrentFramework: true })).resolves.toEqual({
      submitted: [{ reviewId: REVIEW, jobId: "job-1", revision: 4 }],
      skipped: [{
        reviewId: "review-2",
        studentName: "小明",
        title: "春天",
        code: "REVISION_CONFLICT",
        reason: "作文已更新，请重新预览",
      }],
    });
    expect(batchCalls).toBe(2);
    expect(assignmentReads).toBe(1);
  });

  it("未知 D1 错误中止批量并携带此前已提交的 jobIds 与结果", async () => {
    let reviewReads = 0;
    let batchCalls = 0;
    const database = {
      prepare: vi.fn((sql: string) => {
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM saved_assignments")) {
          return statement(sql, {
            all: vi.fn(async () => ({ results: [{
              id: ASSIGNMENT,
              title: " 春天 ",
              config: reviewRow().config,
              updated_at: 1_700_000_000_000,
            }] })),
          });
        }
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM reviews")) {
          reviewReads += 1;
          return statement(sql, { first: vi.fn(async () => reviewRow()) });
        }
        return statement(sql);
      }),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) => {
        batchCalls += 1;
        if (batchCalls === 2) throw new Error("D1 raw internal details");
        return batchStatements.map(() => ({ meta: { changes: 1 } }));
      }),
    } as unknown as D1Database;
    let nextJob = 0;
    vi.spyOn(globalThis.crypto, "randomUUID").mockImplementation(() => `job-${++nextJob}`);

    const promise = new D1Reanalysis(database).commitBatch(OWNER, [
      {
        reviewId: REVIEW,
        expectedRevision: 3,
        assignmentId: ASSIGNMENT,
        expectedAssignmentUpdatedAt: new Date(1_700_000_000_000).toISOString(),
      },
      {
        reviewId: "review-2",
        expectedRevision: 3,
        assignmentId: ASSIGNMENT,
        expectedAssignmentUpdatedAt: new Date(1_700_000_000_000).toISOString(),
      },
    ]);

    await expect(promise).rejects.toBeInstanceOf(D1ReanalysisBatchError);
    await expect(promise).rejects.toMatchObject({
      message: "D1_REANALYSIS_BATCH_FAILED",
      jobIds: ["job-1"],
      submitted: [{ reviewId: REVIEW, jobId: "job-1", revision: 4 }],
    });
    expect(reviewReads).toBe(2);
    expect(batchCalls).toBe(2);
  });

  it("首次分析识图已产出可读 v2 缓存但正文失败（report=null）时，重批直接排 content_only", async () => {
    const batches: Array<Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }>> = [];
    const database = {
      prepare: vi.fn((sql: string) => statement(sql, {
        first: vi.fn(async () => reviewRow({
          status: "failed",
          ocr_checkpoint: V2_CHECKPOINT,
          report: null,
        })),
        all: vi.fn(async () => ({ results: [] })),
      })),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) => {
        batches.push(batchStatements as Array<D1ReanalysisStatement & { sql: string; bindings: unknown[] }>);
        return batchStatements.map(() => ({ meta: { changes: 1 } }));
      }),
    } as unknown as D1Database;
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-regrade-v2");

    await expect(new D1Reanalysis(database).commitBatch(OWNER, [{
      reviewId: REVIEW,
      expectedRevision: 3,
    }])).resolves.toEqual({
      submitted: [{ reviewId: REVIEW, jobId: "job-regrade-v2", revision: 4 }],
      skipped: [],
    });
    expect(batches[0]?.find(({ sql }) => /INSERT INTO analysis_jobs/iu.test(sql))?.bindings)
      .toContain("content_only");
  });

  it("requireSavedFramework=false 允许内置题目或已删模板的失败作文预览与提交，applyCurrentFramework=true 缺模板时安全跳过", async () => {
    const database = {
      prepare: vi.fn((sql: string) => {
        if (/^\s*SELECT/iu.test(sql) && sql.includes("FROM reviews")) {
          return statement(sql, {
            all: vi.fn(async () => ({ results: [reviewRow({ status: "failed", report: null })] })),
            first: vi.fn(async () => reviewRow({ status: "failed", report: null })),
          });
        }
        return statement(sql, { all: vi.fn(async () => ({ results: [] })) });
      }),
      batch: vi.fn(async (batchStatements: D1ReanalysisStatement[]) =>
        batchStatements.map(() => ({ meta: { changes: 1 } }))),
    } as unknown as D1Database;
    vi.spyOn(globalThis.crypto, "randomUUID").mockReturnValue("job-preset");

    const preview = await new D1Reanalysis(database).preview(OWNER, [REVIEW], { requireSavedFramework: false });
    expect(preview).toEqual({
      matched: [{
        reviewId: REVIEW,
        studentName: "小明",
        title: "春天",
        expectedRevision: 3,
      }],
      skipped: [],
    });

    await expect(new D1Reanalysis(database).commitBatch(OWNER, [{
      reviewId: REVIEW,
      expectedRevision: 3,
    }], { applyCurrentFramework: false })).resolves.toEqual({
      submitted: [{ reviewId: REVIEW, jobId: "job-preset", revision: 4 }],
      skipped: [],
    });

    await expect(new D1Reanalysis(database).commitBatch(OWNER, [{
      reviewId: REVIEW,
      expectedRevision: 3,
    }], { applyCurrentFramework: true })).resolves.toEqual({
      submitted: [],
      skipped: [{
        reviewId: REVIEW,
        studentName: "小明",
        title: "春天",
        code: "FRAMEWORK_NOT_FOUND",
        reason: "没有找到同名的已保存题目框架",
      }],
    });
  });
});
