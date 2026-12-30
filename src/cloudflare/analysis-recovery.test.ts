// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeSchema } from "../db/init";
import { D1AnalysisJobs, MAX_CLOUD_ANALYSIS_QUEUE_WAIT_MS, MAX_CLOUD_ANALYSIS_RUN_MS, STAGE_LEASE_MS } from "./d1-analysis-jobs";
import { D1OcrCheckpointRepository } from "./d1-ocr-checkpoint";
import { CompositionReviewAdapter } from "../ai/composition-review-adapter";
import { d1Shim } from "../../test/d1-sqlite-shim";
import { VisionOcrAdapter } from "../ai/vision-ocr-adapter";
import worker, { savePipelineResult, saveUnreadableResult } from "../../worker/index";

const NOW = 1_790_000_000_000;
const TIMEOUT = MAX_CLOUD_ANALYSIS_RUN_MS;
const config = { title: "春天", grade: "六年级", writingRequirements: "叙事", targetCharacters: 600, structureRequirements: "完整", scoringFocus: "细节", templateType: "custom" };
const recognized = {
  pages: [{ pageIndex: 0, text: "原文", readable: true, warnings: [], blocks: [] }],
  paragraphs: [{ paragraphIndex: 0, text: "原文", segments: [{ pageIndex: 0, text: "原文", x: 0, y: 0, width: 1, height: 1 }] }],
};

function fixture() {
  const sqlite = new Database(":memory:");
  initializeSchema(sqlite);
  for (const owner of ["owner-1", "owner-2"]) {
    sqlite.prepare("INSERT INTO users VALUES (?, ?, 'hash', 'teacher', 0, NULL, 1, 1)").run(owner, owner);
  }
  const database = d1Shim(sqlite);
  function seed(id: string, options: { owner?: string; status?: string; startedAt?: number | null; createdAt?: number } = {}) {
    const owner = options.owner ?? "owner-1";
    const status = options.status ?? "running";
    const started = options.startedAt === undefined ? NOW - TIMEOUT - 1 : options.startedAt;
    const created = options.createdAt ?? NOW - TIMEOUT - 10_000;
    sqlite.prepare(`INSERT INTO reviews (id, owner_id, status, config, report, revision,
      image_revision, ocr_checkpoint, report_ocr_revision, analysis_run_id, created_at, updated_at)
      VALUES (?, ?, 'analyzing', ?, '{"saved":"teacher edits"}', 5, 1, '{"saved":"ocr"}', 2, ?, ?, ?)`)
      .run(id, owner, JSON.stringify(config), `job-${id}`, created, created);
    sqlite.prepare(`INSERT INTO analysis_jobs (id, review_id, owner_id, mode, status, attempt,
      available_at, progress_stage, created_at, started_at) VALUES (?, ?, ?, 'full', ?, 0, ?, 'generating_review', ?, ?)`)
      .run(`job-${id}`, id, owner, status, created, created, started);
    sqlite.prepare(`INSERT INTO review_images (review_id, page_index, path, position, original_name, original_path, ai_path, annotation_path,
      mime_type, width, height, rotation, created_at) VALUES (?, 0, 'original', 0, 'page.jpg', 'original', 'ai', 'annotation', 'image/jpeg', 10, 10, 0, ?)`)
      .run(id, created);
  }
  const job = (id: string) => sqlite.prepare("SELECT * FROM analysis_jobs WHERE id = ?").get(`job-${id}`) as Record<string, unknown>;
  const review = (id: string) => sqlite.prepare("SELECT * FROM reviews WHERE id = ?").get(id) as Record<string, unknown>;
  return { sqlite, database, seed, job, review };
}

describe("abandoned cloud analysis recovery", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { vi.spyOn(Date, "now").mockReturnValue(NOW); f = fixture(); });
  afterEach(() => { f.sqlite.close(); vi.restoreAllMocks(); });

  it("scheduled recovery ends abandoned jobs without changing saved reports or healthy/queued jobs", async () => {
    f.seed("stale");
    f.seed("healthy", { startedAt: NOW - TIMEOUT + 1 });
    f.seed("queued", { status: "queued", startedAt: null });
    f.seed("stale-queued", { status: "queued", startedAt: null, createdAt: NOW - MAX_CLOUD_ANALYSIS_QUEUE_WAIT_MS - 1 });
    f.seed("done", { status: "succeeded" });
    const before = f.review("stale");
    await worker.scheduled({} as ScheduledController, { DB: f.database } as never);
    expect(f.job("stale")).toMatchObject({ status: "failed", error_code: "ANALYSIS_TIMEOUT", finished_at: NOW });
    expect(f.review("stale")).toEqual({ ...before, status: "failed", analysis_run_id: null, updated_at: NOW });
    expect(f.job("stale-queued")).toMatchObject({ status: "failed", error_code: "ANALYSIS_TIMEOUT", finished_at: NOW });
    expect(f.review("stale-queued")).toMatchObject({ status: "failed", analysis_run_id: null });
    expect(f.job("healthy").status).toBe("running");
    expect(f.job("queued").status).toBe("queued");
    expect(f.job("done").status).toBe("succeeded");
    await worker.scheduled({} as ScheduledController, { DB: f.database } as never);
    expect(f.review("stale").revision).toBe(5);
  });

  it("polling recovers legacy jobs with no start timestamp, scoped to the owning teacher", async () => {
    f.seed("stale", { startedAt: null, createdAt: NOW - TIMEOUT });
    f.seed("other", { owner: "owner-2" });
    const jobs = new D1AnalysisJobs(f.database);
    expect(await jobs.latest("owner-2", "stale")).toBeNull();
    expect(f.job("stale").status).toBe("running");
    await expect(jobs.latest("owner-1", "stale")).resolves.toMatchObject({
      status: "failed", message: "分析在「生成批改」步骤超时或被中止，请重新分析", finishedAt: new Date(NOW).toISOString(),
    });
    expect(f.job("other").status).toBe("running");
  });

  it("a retry creates a fresh job instead of reusing the abandoned running job", async () => {
    f.seed("stale");
    const result = await new D1AnalysisJobs(f.database).enqueue("owner-1", "stale");
    expect(result.newlyQueued).toBe(true);
    expect(result.job).toMatchObject({ status: "queued" });
    expect(f.job("stale").status).toBe("failed");
    expect(f.review("stale").analysis_run_id).not.toBe("job-stale");
    expect(f.review("stale").report).toBe('{"saved":"teacher edits"}');
  });

  it("a duplicate delivery waits for a healthy running job instead of discarding its recovery message", async () => {
    f.seed("healthy", { startedAt: NOW - 60_000 });
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue({ messages: [{ body: { jobId: "job-healthy" }, ack, retry }] } as never, { DB: f.database } as never);
    expect(retry).toHaveBeenCalledWith({ delaySeconds: 30 });
    expect(ack).not.toHaveBeenCalled();
    expect(f.job("healthy").status).toBe("running");
  });

  it("a redelivery releases an abandoned job without starting another AI request", async () => {
    f.seed("stale");
    const ack = vi.fn();
    const retry = vi.fn();
    await worker.queue({ messages: [{ body: { jobId: "job-stale" }, ack, retry }] } as never, { DB: f.database } as never);
    expect(f.job("stale")).toMatchObject({ status: "failed", error_code: "ANALYSIS_TIMEOUT" });
    expect(f.review("stale")).toMatchObject({ status: "failed", analysis_run_id: null });
    expect(ack).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  it("recovery cannot release a newer job's ownership", async () => {
    f.seed("stale");
    f.sqlite.prepare("UPDATE reviews SET analysis_run_id = 'new-job' WHERE id = 'stale'").run();
    const before = f.review("stale");
    await new D1AnalysisJobs(f.database).latest("owner-1", "stale");
    expect(f.job("stale").status).toBe("failed");
    expect(f.review("stale")).toEqual(before);
  });

  it("a storage failure rolls back both the review release and the job failure", async () => {
    f.seed("stale");
    const before = f.review("stale");
    f.sqlite.exec(`CREATE TRIGGER fail_recovery BEFORE UPDATE ON analysis_jobs
      WHEN NEW.error_code = 'ANALYSIS_TIMEOUT' BEGIN SELECT RAISE(ABORT, 'storage failure'); END`);
    await expect(new D1AnalysisJobs(f.database).latest("owner-1", "stale")).rejects.toThrow("storage failure");
    expect(f.job("stale").status).toBe("running");
    expect(f.review("stale")).toEqual(before);
  });

  it.each(["content_only", "full"] as const)("completes a %s delivery including a reclaimed reading_images job", async (mode) => {
    f.seed("fresh", { status: "queued", startedAt: null, createdAt: NOW });
    const vision = vi.spyOn(VisionOcrAdapter.prototype, "recognize").mockResolvedValue(recognized);
    if (mode === "full") {
      f.sqlite.exec(`UPDATE review_images SET original_path = 'images/sample.jpg';
        UPDATE analysis_jobs SET status = 'running', progress_stage = 'reading_images',
        started_at = ${NOW - 90_000}, lease_expires_at = ${NOW}`);
      const retry = vi.fn();
      await worker.queue({ messages: [{ body: { jobId: "job-fresh" }, retry, ack: vi.fn() }] } as never, { DB: f.database } as never);
      expect(retry).toHaveBeenCalledOnce();
      expect(f.job("fresh")).toMatchObject({ status: "queued", attempt: 1, mode, error_code: "QUEUE_PENDING" });
    } else {
      f.sqlite.exec("UPDATE analysis_jobs SET mode = 'content_only'");
    }
    const diagnostic = { finding: "观察具体", action: "保留细节" };
    const report: Awaited<ReturnType<CompositionReviewAdapter["analyzeText"]>>["report"] = {
      version: 2 as const, themeFit: "fits" as const, themeReason: "切题", personalizedComment: "真实",
      painPoints: [], commonIssues: [], revisionSuggestions: [], grade: "A" as const,
      diagnostics: { authenticityAndRelevance: diagnostic, materialAndDetails: diagnostic, structure: diagnostic, language: diagnostic },
      paragraphReviews: [{ paragraphId: "paragraph-1", suggestions: [{ problem: "保留", advice: "保留细节", example: "原文" }], revisedText: "原文" }],
      parentFeedbacks: [],
    };
    vi.spyOn(CompositionReviewAdapter.prototype, "analyzeText").mockResolvedValue({ report, annotationAnchors: [] });
    await new D1OcrCheckpointRepository(f.database).saveRecognized("owner-1", "fresh", 1, recognized);
    const ack = vi.fn();
    const env = { DB: f.database, FILES: { get: async () => ({ size: 1, arrayBuffer: async () => new ArrayBuffer(1) }) } };
    const deliver = () => worker.queue({ messages: [{ body: { jobId: "job-fresh" }, ack, retry: vi.fn() }] } as never, env as never);
    await deliver();
    await deliver();
    expect(vision).toHaveBeenCalledTimes(mode === "full" ? 1 : 0);
    expect(CompositionReviewAdapter.prototype.analyzeText).toHaveBeenCalledOnce();
    expect(CompositionReviewAdapter.prototype.analyzeText).toHaveBeenCalledWith(expect.objectContaining({
      deadlineMs: NOW + 14 * 60_000 - (mode === "full" ? 90_000 : 0),
    }));
    expect(f.job("fresh").status).toBe("succeeded");
    expect(f.review("fresh")).toMatchObject({ status: "ready_for_review", analysis_run_id: null, revision: 6 });
    expect(JSON.parse(String(f.review("fresh").report))).toEqual(report);
    expect(ack).toHaveBeenCalledTimes(2);
  });

  it("late OCR and report responses from the expired job cannot overwrite a retry", async () => {
    f.seed("stale");
    await new D1AnalysisJobs(f.database).enqueue("owner-1", "stale");
    const before = f.review("stale");
    await expect(new D1OcrCheckpointRepository(f.database).saveRecognized(
      "owner-1", "stale", 1, recognized, { id: "job-stale", attempt: 0 },
    )).rejects.toMatchObject({ code: "IMAGE_REVISION_CONFLICT" });
    await expect(savePipelineResult(f.database, {
      id: "job-stale", attempt: 0, ownerId: "owner-1", reviewId: "stale", mode: "full", imageRevision: 1, config: config as never,
    }, { report: { overwritten: true }, annotations: [], ocrRevision: 2 })).rejects.toMatchObject({ code: "ANALYSIS_CONFLICT" });
    expect(f.review("stale")).toEqual(before);
  });

  it("recovers crashed running jobs once their per-stage lease expires without waiting 16 minutes", async () => {
    f.seed("lease-expired", { startedAt: NOW - STAGE_LEASE_MS - 1_000, createdAt: NOW - STAGE_LEASE_MS - 2_000 });
    f.sqlite.prepare("UPDATE analysis_jobs SET lease_expires_at = ? WHERE id = 'job-lease-expired'").run(NOW - 1);
    f.seed("lease-healthy", { startedAt: NOW - 60_000, createdAt: NOW - 60_000 });
    f.sqlite.prepare("UPDATE analysis_jobs SET lease_expires_at = ? WHERE id = 'job-lease-healthy'").run(NOW + STAGE_LEASE_MS);

    await worker.scheduled({} as ScheduledController, { DB: f.database } as never);
    expect(f.job("lease-expired")).toMatchObject({ status: "queued", attempt: 1, error_code: "QUEUE_PENDING", lease_expires_at: null });
    const sendBatch = vi.fn();
    await worker.scheduled({ scheduledTime: 60_000 } as ScheduledController, { DB: f.database, ANALYSIS_QUEUE: { sendBatch } } as never);
    expect(sendBatch).toHaveBeenCalledWith([{ body: { jobId: "job-lease-expired" } }]);
    expect(f.job("lease-expired").error_code).toBeNull();
    f.sqlite.prepare("UPDATE analysis_jobs SET status = 'running', lease_expires_at = ? WHERE attempt = 1").run(NOW);
    await new D1AnalysisJobs(f.database).latest("owner-1", "lease-expired");
    expect(f.job("lease-expired")).toMatchObject({ status: "failed", attempt: 1, error_code: "ANALYSIS_TIMEOUT" });
    expect(f.review("lease-expired")).toMatchObject({ status: "failed", analysis_run_id: null });
    expect(f.job("lease-healthy").status).toBe("running");
  });

  it.each(["saved", "previous", "wrong revision", "invalid"] as const)("only reuses this run's committed v2 OCR (%s)", async (kind) => {
    f.seed("ocr", { startedAt: NOW - 90_000 });
    f.sqlite.exec(`UPDATE analysis_jobs SET lease_expires_at = ${NOW}, progress_stage = 'saving_ocr'`);
    const repo = new D1OcrCheckpointRepository(f.database);
    await repo.saveRecognized("owner-1", "ocr", 1, recognized, kind === "previous" ? undefined : { id: "job-ocr", attempt: 0 });
    if (kind === "wrong revision") f.sqlite.exec("UPDATE reviews SET image_revision = 2");
    if (kind === "invalid") f.sqlite.exec(`UPDATE reviews SET ocr_checkpoint = '{"version":2,"sourceRevision":1}'`);
    const jobs = new D1AnalysisJobs(f.database);
    await Promise.all([jobs.latest("owner-1", "ocr"), jobs.recoverExpired()]);
    expect(f.job("ocr")).toMatchObject({ status: "queued", attempt: 1, mode: kind === "saved" ? "content_only" : "full" });
    expect(f.review("ocr").analysis_run_id).toBe("job-ocr");
  });

  it("does not restart the 14-minute AI budget when recovering or waiting to reclaim", async () => {
    f.seed("expired", { startedAt: NOW - 14 * 60_000 });
    f.seed("waiting", { startedAt: NOW - 14 * 60_000 + 1 });
    f.sqlite.exec(`UPDATE analysis_jobs SET lease_expires_at = ${NOW}`);
    const jobs = new D1AnalysisJobs(f.database);
    await jobs.recoverExpired();
    expect(f.job("expired")).toMatchObject({ status: "failed", error_code: "ANALYSIS_TIMEOUT" });
    expect(f.job("waiting")).toMatchObject({ status: "queued", attempt: 1 });
    vi.mocked(Date.now).mockReturnValue(NOW + 1);
    const ack = vi.fn();
    await worker.queue({ messages: [{ body: { jobId: "job-waiting" }, ack, retry: vi.fn() }] } as never, { DB: f.database } as never);
    expect(f.job("waiting")).toMatchObject({ status: "failed", error_code: "ANALYSIS_TIMEOUT" });
    expect(ack).toHaveBeenCalledOnce();
  });

  it("does not consume a renewed lease between the recovery scan and the CAS", async () => {
    f.seed("renewed", { startedAt: NOW - 90_000 });
    f.sqlite.exec(`UPDATE analysis_jobs SET lease_expires_at = ${NOW}`);
    const batch = f.database.batch.bind(f.database);
    vi.spyOn(f.database, "batch").mockImplementationOnce((statements) => {
      f.sqlite.exec(`UPDATE analysis_jobs SET lease_expires_at = ${NOW + 90_000}`);
      return batch(statements);
    });
    expect(await new D1AnalysisJobs(f.database).recoverExpired()).toBe(0);
    expect(f.job("renewed")).toMatchObject({ status: "running", attempt: 0, lease_expires_at: NOW + 90_000 });
  });

  it("keeps the retry marker across a delayed original send and a failed cron dispatch", async () => {
    f.seed("pending", { startedAt: NOW - 90_000 });
    f.sqlite.exec(`UPDATE analysis_jobs SET lease_expires_at = ${NOW}, progress_stage = 'reading_images'`);
    const jobs = new D1AnalysisJobs(f.database);
    await jobs.dispatchQueued(["job-pending"], () => jobs.latest("owner-1", "pending"));
    const sendBatch = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
    await expect(jobs.dispatchPendingQueue({ sendBatch })).rejects.toThrow("offline");
    expect(f.job("pending")).toMatchObject({ status: "queued", attempt: 1, error_code: "QUEUE_PENDING" });
    expect(await jobs.dispatchPendingQueue({ sendBatch })).toBe(1);
    expect(f.job("pending").error_code).toBeNull();
  });

  it("an uncertain claim cannot fail another consumer running the same attempt", async () => {
    f.seed("claim", { status: "queued", startedAt: null, createdAt: NOW });
    const prepare = f.database.prepare.bind(f.database);
    vi.spyOn(f.database, "prepare").mockImplementation((sql) => {
      if (sql.includes("UPDATE analysis_jobs SET status = 'running'")) {
        f.sqlite.exec("UPDATE analysis_jobs SET status = 'running'");
        throw new Error("claim unavailable");
      }
      return prepare(sql);
    });
    const deliver = worker.queue({ messages: [{ body: { jobId: "job-claim" }, ack: vi.fn(), retry: vi.fn() }] } as never, { DB: f.database } as never);
    await expect(deliver).rejects.toThrow("claim unavailable");
    expect(f.job("claim").status).toBe("running");
    expect(f.review("claim").status).toBe("analyzing");
  });

  it("fences late heartbeat, stage, OCR, report, unreadable and failure writes after takeover", async () => {
    vi.useFakeTimers({ now: NOW });
    try {
      f.seed("race", { status: "queued", createdAt: NOW, startedAt: null });
      f.sqlite.exec("UPDATE reviews SET report = NULL; UPDATE analysis_jobs SET mode = 'content_only'");
      const repo = new D1OcrCheckpointRepository(f.database);
      const checkpoint = await repo.saveRecognized("owner-1", "race", 1, recognized);
      const deferred = Promise.withResolvers<Awaited<ReturnType<CompositionReviewAdapter["analyzeText"]>>>();
      const analyze = vi.spyOn(CompositionReviewAdapter.prototype, "analyzeText").mockReturnValue(deferred.promise);
      const pending = worker.queue({ messages: [{ body: { jobId: "job-race" }, ack: vi.fn(), retry: vi.fn() }] } as never, { DB: f.database } as never);
      await vi.advanceTimersByTimeAsync(0);
      expect(analyze).toHaveBeenCalledOnce();
      await new D1AnalysisJobs(f.database).recoverExpired(NOW + 90_000);
      expect(f.job("race")).toMatchObject({ status: "queued", attempt: 1 });
      f.sqlite.exec(`UPDATE analysis_jobs SET status = 'running', progress_stage = 'reading_images', lease_expires_at = ${NOW + 180_000}`);
      const before = [f.job("race"), f.review("race")];
      const old = { id: "job-race", attempt: 0, ownerId: "owner-1", reviewId: "race", mode: "full" as const, imageRevision: 1, config: config as never };
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(repo.saveRecognized(old.ownerId, old.reviewId, 1, recognized, old)).rejects.toMatchObject({ code: "IMAGE_REVISION_CONFLICT" });
      await expect(saveUnreadableResult(f.database, old, checkpoint.ocrRevision)).rejects.toMatchObject({ code: "ANALYSIS_CONFLICT" });
      await expect(savePipelineResult(f.database, old, { report: {}, annotations: [], ocrRevision: checkpoint.ocrRevision })).rejects.toMatchObject({ code: "ANALYSIS_CONFLICT" });
      deferred.resolve({ report: {} as never, annotationAnchors: [] });
      await pending;
      expect([f.job("race"), f.review("race")]).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });
});
