import { isLegacyEvaluationReport } from "@/src/domain/contracts";

import { ApiError, apiFetch } from "./api";
import type { ReviewView } from "./types";

export type ExportFormat = "pdf" | "docx";

const MEMORY_ERROR_MESSAGE = "生成文件时内存不足，请减少单次批量数量后重试";
const EXPORT_CONCURRENCY = 4;
const EXPORT_CHECK_BATCH_SIZE = 20;

async function loadPdfDownloadModule() {
  return import("./pdf-download");
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await worker(items[currentIndex]!, currentIndex);
      }
    }),
  );
  return results;
}

function safeFilenamePart(value: string, fallback: string): string {
  return value
    .replace(/[\\/:*?"<>|]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 60) || fallback;
}

export function reviewFilename(review: ReviewView, format: ExportFormat): string {
  const title = safeFilenamePart(review.config.title, "未命名作文");
  const student = safeFilenamePart(review.studentName, "未填写学生姓名");
  if (format === "pdf") return `${student}${title}.pdf`;
  return `作文批改-${title}-${student}.${format}`;
}

export function archiveFilename(format: ExportFormat): string {
  return `作文批改批量导出-${format === "pdf" ? "PDF" : "Word"}.zip`;
}

function uniqueArchiveEntry(filename: string, used: Set<string>): string {
  if (!used.has(filename)) {
    used.add(filename);
    return filename;
  }
  const extensionIndex = filename.lastIndexOf(".");
  const stem = extensionIndex > 0 ? filename.slice(0, extensionIndex) : filename;
  const extension = extensionIndex > 0 ? filename.slice(extensionIndex) : "";
  let sequence = 2;
  let candidate = `${stem}-${sequence}${extension}`;
  while (used.has(candidate)) {
    sequence += 1;
    candidate = `${stem}-${sequence}${extension}`;
  }
  used.add(candidate);
  return candidate;
}

async function fetchReview(reviewId: string): Promise<ReviewView> {
  return apiFetch<ReviewView>(`/api/reviews/${encodeURIComponent(reviewId)}`);
}

async function assertReviewsExportable(reviews: ReviewView[]): Promise<void> {
  for (let offset = 0; offset < reviews.length; offset += EXPORT_CHECK_BATCH_SIZE) {
    const batch = reviews.slice(offset, offset + EXPORT_CHECK_BATCH_SIZE);
    await apiFetch<{ exportable: true }>("/api/reviews/export-check", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        reviews: batch.map(({ id, revision }) => ({ id, revision })),
      }),
    });
  }
}

async function createExportFile(review: ReviewView, format: ExportFormat): Promise<Blob> {
  if (format === "pdf") {
    const { createReviewPdf } = await loadPdfDownloadModule();
    return createReviewPdf(review);
  }
  const { createReviewDocx } = await import("./docx-download");
  return createReviewDocx(review);
}

function isMemoryFailure(error: unknown): boolean {
  return error instanceof RangeError
    || (error instanceof Error
      && /out of memory|allocation failed|array buffer|array length|typed array/iu.test(error.message));
}

async function withMemoryErrorMessage<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (isMemoryFailure(error)) throw new Error(MEMORY_ERROR_MESSAGE, { cause: error });
    throw error;
  }
}

export interface DownloadReviewExportOptions {
  expectedRevisions?: ReadonlyMap<string, number>;
}

function assertExpectedRevision(
  review: ReviewView,
  options?: DownloadReviewExportOptions,
): void {
  const expectedRevision = options?.expectedRevisions?.get(review.id);
  if (expectedRevision !== undefined && review.revision !== expectedRevision) {
    throw new Error("待导出作文内容或班级已发生变更，请刷新清单后重新导出");
  }
}

async function downloadAndMark(blob: Blob, filename: string, reviews: ReviewView[]) {
  const { triggerFileDownload, markReviewExported } = await loadPdfDownloadModule();
  triggerFileDownload(blob, filename);
  const outcomes = await mapWithConcurrency(reviews, EXPORT_CONCURRENCY, async ({ id, revision, studentName }) => {
    try {
      await markReviewExported(id, revision);
      return null;
    } catch (error) {
      return {
        conflict: error instanceof ApiError && error.status === 409,
        label: studentName ? `${studentName}（${id}）` : id,
      };
    }
  });
  const conflicts = outcomes.flatMap((item) => item?.conflict ? [item.label] : []);
  const unconfirmed = outcomes.filter((item) => item && !item.conflict).length;
  const warning = unconfirmed ? `${unconfirmed} 篇的导出状态未确认，请刷新查看。` : "";
  if (conflicts.length) {
    const message = `已下载的是旧版，以下 ${conflicts.length} 篇作文已更新，请重新导出。`;
    throw new Error([message, conflicts.join("、"), warning].filter(Boolean).join("\n"));
  }
  if (warning) throw new Error(`文件已下载。${warning}`);
}

export async function downloadReview(
  reviewId: string,
  format: ExportFormat,
  options?: DownloadReviewExportOptions,
): Promise<string> {
  return withMemoryErrorMessage(async () => {
    const review = await fetchReview(reviewId);
    assertExpectedRevision(review, options);
    await assertReviewsExportable([review]);
    const filename = reviewFilename(review, format);
    const blob = await createExportFile(review, format);
    await downloadAndMark(blob, filename, [review]);
    return filename;
  });
}

export async function downloadReviewArchive(
  reviewIds: string[],
  format: ExportFormat,
  options?: DownloadReviewExportOptions,
): Promise<string> {
  if (reviewIds.length === 0) throw new Error("请先选择批改记录");
  if (reviewIds.length === 1) return downloadReview(reviewIds[0], format, options);

  return withMemoryErrorMessage(async () => {
    const reviews = await mapWithConcurrency(
      reviewIds,
      EXPORT_CONCURRENCY,
      async (reviewId) => {
        const loaded = await fetchReview(reviewId);
        assertExpectedRevision(loaded, options);
        return loaded;
      },
    );
    await assertReviewsExportable(reviews);

    const { default: JSZip } = await import("jszip");
    const archive = new JSZip();
    const archiveEntries = new Set<string>();
    for (const review of reviews) {
      archive.file(
        uniqueArchiveEntry(reviewFilename(review, format), archiveEntries),
        await createExportFile(review, format),
        { compression: "STORE" },
      );
    }
    const filename = archiveFilename(format);
    const blob = await archive.generateAsync({ type: "blob", compression: "STORE" });
    await downloadAndMark(blob, filename, reviews);
    return filename;
  });
}

function responseFilename(response: Response, fallback: string): string {
  const disposition = response.headers.get("content-disposition") ?? "";
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/iu.exec(disposition)?.[1];
  if (encoded) {
    try {
      return decodeURIComponent(encoded.replace(/^"|"$/gu, ""));
    } catch {
      // Fall back to the persisted server filename when the header is malformed.
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"/iu.exec(disposition)?.[1];
  return plain?.trim() || fallback;
}

export async function downloadLegacyCachedPdf(
  review: Pick<ReviewView, "id" | "hasPdf" | "pdfFilename"> & {
    report?: ReviewView["report"];
    isLegacyReport?: boolean;
  },
): Promise<string> {
  const isLegacy = typeof review.isLegacyReport === "boolean"
    ? review.isLegacyReport
    : Boolean(review.report && isLegacyEvaluationReport(review.report));
  if (
    !isLegacy
    || review.hasPdf !== true
    || !review.pdfFilename?.trim()
  ) {
    throw new Error("没有可下载的旧版 PDF");
  }
  const response = await fetch(`/api/reviews/${encodeURIComponent(review.id)}/pdf`);
  if (!response.ok) throw new Error(`旧版 PDF 下载失败（${response.status}）`);
  const filename = responseFilename(response, review.pdfFilename);
  const blob = await response.blob();
  const { triggerFileDownload } = await loadPdfDownloadModule();
  triggerFileDownload(blob, filename);
  return filename;
}
