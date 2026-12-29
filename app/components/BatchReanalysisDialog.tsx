"use client";

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";

import type {
  BatchReanalysisCommitItem,
  BatchReanalysisCommitResult,
  BatchReanalysisMatchedItem,
  BatchReanalysisPreview,
} from "../lib/types";

export interface BatchReanalysisDialogProps {
  open: boolean;
  preview: BatchReanalysisPreview | null;
  loading: boolean;
  submitting: boolean;
  error: string;
  result: BatchReanalysisCommitResult | null;
  onClose(): void;
  onConfirm(items: BatchReanalysisCommitItem[], options: { applyCurrentFramework: boolean }): void;
}

function groupMatchedItems(items: BatchReanalysisMatchedItem[]) {
  const groups = new Map<string, { key: string; title: string; updatedAt: string | null; items: BatchReanalysisMatchedItem[] }>();
  items.forEach((item) => {
    const key = item.assignmentId ?? `title:${item.title}`;
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, {
      key,
      title: item.title,
      updatedAt: item.assignmentUpdatedAt ?? null,
      items: [item],
    });
  });
  return [...groups.values()];
}

function formatUpdatedAt(value: string | null) {
  if (!value) return "沿用作文自身题目设置";
  const date = new Date(value);
  return Number.isNaN(date.valueOf())
    ? "更新时间未知"
    : `最后更新于 ${new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(date)}`;
}

export function BatchReanalysisDialog({
  open,
  preview,
  loading,
  submitting,
  error,
  result,
  onClose,
  onConfirm,
}: BatchReanalysisDialogProps) {
  const closeRef = useRef<HTMLButtonElement>(null);
  const [applyCurrentFramework, setApplyCurrentFramework] = useState(false);
  // Each opening starts from the safe default: keep every review's own question setup.
  function close() {
    setApplyCurrentFramework(false);
    onClose();
  }
  const groups = useMemo(() => groupMatchedItems(preview?.matched ?? []), [preview]);
  const hasResult = result !== null;
  const matchedCount = preview?.matched.length ?? 0;
  const skippedCount = preview?.skipped.length ?? 0;
  const submittedCount = result?.submitted.length ?? 0;
  const resultSkippedCount = result?.skipped.length ?? 0;

  useEffect(() => {
    if (open) closeRef.current?.focus();
  }, [open]);

  if (!open) return null;

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape" && !loading && !submitting) {
      event.preventDefault();
      close();
    }
  }

  const items: BatchReanalysisCommitItem[] = preview?.matched.map(({ reviewId, expectedRevision, assignmentId, assignmentUpdatedAt }) => ({
    reviewId,
    expectedRevision,
    ...(assignmentId && assignmentUpdatedAt ? {
      assignmentId,
      expectedAssignmentUpdatedAt: assignmentUpdatedAt,
    } : {}),
  })) ?? [];

  return (
    <div className="batch-reanalysis-backdrop" role="presentation">
      <div
        className="batch-reanalysis-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="batch-reanalysis-title"
        onKeyDown={handleKeyDown}
      >
        <div className="batch-reanalysis-heading">
          <div>
            <p className="eyebrow">批量操作</p>
            <h2 id="batch-reanalysis-title">按最新框架重新分析</h2>
          </div>
          <button ref={closeRef} type="button" className="button button--quiet" disabled={loading || submitting} onClick={close}>关闭</button>
        </div>

        {loading ? <div className="batch-reanalysis-loading" role="status">正在检查所选作文与最新框架…</div> : null}
        {error ? <p className="batch-reanalysis-error" role="alert">{error}</p> : null}

        {!loading && !hasResult && preview ? <div className="batch-reanalysis-body">
          <p className="batch-reanalysis-summary">
            共选择 {matchedCount + skippedCount} 篇，可重新分析 <strong>{matchedCount}</strong> 篇，跳过 <strong>{skippedCount}</strong> 篇。
          </p>
          {groups.length > 0 ? <div className="batch-reanalysis-groups">
            {groups.map((group) => <section className="batch-reanalysis-group" key={group.key}>
              <div className="batch-reanalysis-group-heading">
                <div><h3>{group.title}</h3><span>{formatUpdatedAt(group.updatedAt)}</span></div>
                <strong>{group.items.length} 篇</strong>
              </div>
              <ul>
                {group.items.map((item) => <li key={item.reviewId}><span>{item.studentName || "未填写学生"}</span><span>revision {item.expectedRevision}</span></li>)}
              </ul>
            </section>)}
          </div> : null}
          <label className="batch-reanalysis-option">
            <input type="checkbox" checked={applyCurrentFramework} disabled={submitting} onChange={(event) => setApplyCurrentFramework(event.target.checked)} />
            <span>同时用当前保存的题目框架覆盖这些作文的题目设置{applyCurrentFramework ? "（框架在预览后又被修改的作文会被跳过）" : "（默认不覆盖，沿用每篇作文原有的题目设置）"}</span>
          </label>
          {skippedCount > 0 ? <section className="batch-reanalysis-skipped" aria-labelledby="batch-reanalysis-skipped-title">
            <h3 id="batch-reanalysis-skipped-title">将跳过的作文</h3>
            <ul>{preview.skipped.map((item) => <li key={item.reviewId}><span>{item.studentName || "作文"}{item.title ? ` · ${item.title}` : ""}</span><span>{item.reason}</span></li>)}</ul>
          </section> : null}
        </div> : null}

        {hasResult && result ? <div className="batch-reanalysis-body" role="status">
          <p className="batch-reanalysis-summary">已提交 <strong>{submittedCount}</strong> 篇{submittedCount > 0 ? "，后台处理中" : ""}{resultSkippedCount > 0 ? `，${resultSkippedCount} 篇保留选择` : "。"}</p>
          {resultSkippedCount > 0 ? <section className="batch-reanalysis-skipped" aria-labelledby="batch-reanalysis-result-skipped-title">
            <h3 id="batch-reanalysis-result-skipped-title">未提交的作文</h3>
            <ul>{result.skipped.map((item) => <li key={item.reviewId}><span>{item.studentName || "作文"}{item.title ? ` · ${item.title}` : ""}</span><span>{item.reason}</span></li>)}</ul>
          </section> : null}
        </div> : null}

        <div className="batch-reanalysis-actions">
          {hasResult ? <button type="button" className="button button--primary" onClick={close}>完成</button> : <>
            <button type="button" className="button button--quiet" disabled={loading || submitting} onClick={close}>取消</button>
            <button type="button" className="button button--primary" disabled={loading || submitting || items.length === 0} onClick={() => onConfirm(items, { applyCurrentFramework })} aria-busy={submitting}>
              {submitting ? "正在提交…" : `确认重新分析 ${items.length} 篇`}
            </button>
          </>}
        </div>
      </div>
    </div>
  );
}
