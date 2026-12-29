import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const navigation = vi.hoisted(() => ({
  reviewId: "review-1",
  router: { replace: vi.fn(), refresh: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: navigation.reviewId }),
  useRouter: () => navigation.router,
}));

const reviewExports = vi.hoisted(() => ({
  single: vi.fn().mockResolvedValue("作文批改-为自己鼓掌-小明.pdf"),
  legacy: vi.fn().mockResolvedValue("旧版批改.pdf"),
}));
const browserWindow: Window = window;
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");

vi.mock("../../lib/review-export", () => ({
  downloadReview: reviewExports.single,
  downloadLegacyCachedPdf: reviewExports.legacy,
}));

vi.mock("../../components/ParagraphCropPreview", () => ({
  ParagraphCropPreview: ({ paragraphNumber }: { paragraphNumber: number }) => (
    <div data-testid={`page-crop-${paragraphNumber}`}>第 {paragraphNumber} 段原文裁图</div>
  ),
}));

import ReviewPage from "./ReviewPage";

const parentFeedbacks = [
  { style: "warm" as const, title: "亲切详细", content: "家长您好，孩子这次作文选材真实，第三段可以补清事情的起因。" },
  { style: "professional" as const, title: "专业清晰", content: "家长您好，本次作文选材切题；建议第三段补足冲突起因。" },
  { style: "concise" as const, title: "简短微信版", content: "家长您好，作文选材真实，第三段再补清事情起因。" },
];

const review = {
  id: "review-1",
  status: "ready_for_review",
  revision: 1,
  teacherReviewedAt: null,
  studentName: "",
  config: { title: "为自己鼓掌", templateType: "custom" },
  images: [{ id: 1, position: 0, originalName: "作文.jpg", mimeType: "image/jpeg", width: 100, height: 100, rotation: 0, crop: null }],
  annotations: [],
  report: {
    themeFit: "fits",
    themeReason: "切题",
    personalizedComment: "真诚",
    painPoints: ["结尾快"], commonIssues: ["句式单一"], revisionSuggestions: ["补感受"],
    scores: { themeIntent: 8, contentSelection: 8, structure: 7, languageExpression: 7, writingConventions: 3, total: 33, level: "二类作文" },
    sampleParagraphs: [{ title: "示范段", text: "示范正文", suggestion: "修改建议" }],
    parentFeedbacks,
  },
  ocr: {
    version: 2 as const,
    ocrRevision: 1,
    editedAt: null,
    pages: [{ pageIndex: 0, text: "我为自己鼓掌。", readable: true, warnings: [] }],
    paragraphs: [{
      id: "paragraph-1",
      paragraphIndex: 0,
      text: "我为自己鼓掌。",
      segments: [{ pageIndex: 0, x: 0.1, y: 0.2, width: 0.5, height: 0.08 }],
    }],
  },
  reportStale: false,
  hasPdf: false,
  pdfFilename: null,
  expiresAt: "2026-08-19T08:00:00.000Z",
};

const paragraphReview = {
  ...review,
  studentName: "小明",
  report: {
    version: 2 as const,
    themeFit: "fits" as const,
    themeReason: "切题",
    personalizedComment: "选材真实",
    painPoints: [],
    commonIssues: [],
    revisionSuggestions: [],
    grade: "A-" as const,
    diagnostics: {
      authenticityAndRelevance: { finding: "真实", action: "保留" },
      materialAndDetails: { finding: "细节少", action: "补动作" },
      structure: { finding: "完整", action: "保留" },
      language: { finding: "普通", action: "改具体" },
    },
    paragraphReviews: [{
      paragraphId: "paragraph-1",
      suggestions: [{ problem: "描写普通", advice: "补充听觉", example: "我听见呼吸声。" }],
      revisedText: "我为自己鼓掌。",
    }],
    parentFeedbacks,
  },
};

function json(data: unknown, status = 200) {
  return Promise.resolve(new Response(JSON.stringify(status < 400 ? { ok: true, data } : { ok: false, error: data }), {
    status,
    headers: { "content-type": "application/json" },
  }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("复核页", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    delete (URL as unknown as { createObjectURL?: unknown }).createObjectURL;
    delete (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL;
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("后台失败任务刷新回包不会覆盖正在输入的教师指导", async () => {
    const late = deferred<Response>();
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: { id: "failed-job", reviewId: "review-1", status: "failed", progressStage: "saving_result", message: "失败", createdAt: new Date().toISOString(), finishedAt: new Date().toISOString() } }))
      .mockImplementationOnce(() => late.promise);
    const user = userEvent.setup();
    render(<ReviewPage />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await user.type(screen.getByLabelText("老师补充观点"), "刚输入的新要求");
    await act(async () => { late.resolve(await json({ ...paragraphReview, teacherGuidance: "旧要求" })); });
    expect(screen.getByLabelText("老师补充观点")).toHaveValue("刚输入的新要求");
    expect(screen.getByRole("button", { name: "保存复核" })).toBeEnabled();
  });

  it("识别结果带模型警告时，复核页顶部提示先校对识别原文并可切换到识别原文", async () => {
    const warned = { ...paragraphReview, ocr: { ...paragraphReview.ocr, pages: [{ ...paragraphReview.ocr.pages[0], warnings: ["结尾两行有遮挡"] }] } };
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(warned))
      .mockImplementationOnce(() => json({ job: null }));
    const user = userEvent.setup();
    render(<ReviewPage />);
    const banner = await screen.findByRole("alert", { name: "请先校对识别原文" });
    expect(banner).toHaveTextContent("模型警告：结尾两行有遮挡");
    await user.click(screen.getByRole("button", { name: "去校对识别原文" }));
    expect(screen.getByRole("tab", { name: "识别原文" })).toHaveAttribute("aria-selected", "true");
  });

  it("识别正常时复核页不提示校对", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }));
    render(<ReviewPage />);
    await screen.findByLabelText("老师补充观点");
    expect(screen.queryByRole("alert", { name: "请先校对识别原文" })).not.toBeInTheDocument();
  });

  it("清空已有生成指导后保存空草稿，刷新不得复活旧指导", async () => {
    const loaded = { ...paragraphReview, teacherGuidance: "旧五段式" };
    const saved = { ...paragraphReview, revision: 2, teacherGuidance: "", report: { ...paragraphReview.report, teacherGuidanceDraft: "" } };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(loaded))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(saved));
    const user = userEvent.setup();
    render(<ReviewPage />);
    const guidance = await screen.findByLabelText("老师补充观点");
    await user.clear(guidance);
    await user.click(screen.getByRole("button", { name: "保存复核" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).report.teacherGuidanceDraft).toBe("");
    expect(guidance).toHaveValue("");
  });

  it("教师指导保存到报告，刷新后恢复且仍可继续编辑", async () => {
    const saved = { ...paragraphReview, revision: 2, report: { ...paragraphReview.report, teacherGuidanceDraft: "本轮严格三段" } };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(saved))
      .mockImplementationOnce(() => json(saved))
      .mockImplementationOnce(() => json({ job: null }));
    const user = userEvent.setup();
    const view = render(<ReviewPage />);
    await user.type(await screen.findByLabelText("老师补充观点"), "本轮严格三段");
    await user.click(screen.getByRole("button", { name: "保存复核" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body)).report.teacherGuidanceDraft).toBe("本轮严格三段");
    view.unmount();
    render(<ReviewPage />);
    expect(await screen.findByLabelText("老师补充观点")).toHaveValue("本轮严格三段");
  });

  it("逐段报告可编辑、保存并且不受旧示范段落数量限制", async () => {
    const saved = { ...paragraphReview, revision: 2 };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(saved));
    const user = userEvent.setup();
    render(<ReviewPage />);

    expect(await screen.findByRole("heading", { name: "逐段修改" })).toBeInTheDocument();
    expect(screen.getByTestId("page-crop-1")).toBeInTheDocument();
    const revised = screen.getByLabelText("第 1 段改后全段");
    await user.clear(revised);
    await user.type(revised, "我听见自己的呼吸声，然后走上台。");
    await user.click(screen.getByRole("button", { name: "保存复核" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2][0]).toBe("/api/reviews/review-1");
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toMatchObject({
      report: {
        version: 2,
        paragraphReviews: [{
          paragraphId: "paragraph-1",
          revisedText: "我听见自己的呼吸声，然后走上台。",
        }],
      },
    });
    expect(screen.queryByText(/示范作文段落数/u)).not.toBeInTheDocument();
  });

  it("单段重写发送当前全部逐段草稿并只更新目标段", async () => {
    const rewritten = {
      ...paragraphReview.report.paragraphReviews[0],
      revisedText: "我听见急促的呼吸声，终于走上台。",
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(rewritten));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.type(await screen.findByLabelText("第 1 段 AI 修改要求"), "补充听觉细节");
    await user.click(screen.getByRole("button", { name: "按要求重写第 1 段" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2][0])
      .toBe("/api/reviews/review-1/paragraph-reviews/paragraph-1");
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toEqual({
      paragraphReviews: paragraphReview.report.paragraphReviews,
      instruction: "补充听觉细节",
      teacherGuidance: "",
    });
    expect(screen.getByLabelText("第 1 段改后全段")).toHaveValue(rewritten.revisedText);
  });

  it("结构段归组后编辑与单段重写均实时同步完整范文与改后全段", async () => {
    const essay = ["我为自己鼓掌。天很蓝。", "我明白了。"];
    const grouped = {
      ...paragraphReview,
      ocr: {
        ...paragraphReview.ocr,
        paragraphs: [
          paragraphReview.ocr.paragraphs[0],
          {
            id: "paragraph-2",
            paragraphIndex: 1,
            text: "天很蓝。",
            segments: [{ pageIndex: 0, x: 0.1, y: 0.4, width: 0.5, height: 0.08 }],
          },
          {
            id: "paragraph-3",
            paragraphIndex: 2,
            text: "我明白了。",
            segments: [{ pageIndex: 0, x: 0.1, y: 0.6, width: 0.5, height: 0.08 }],
          },
        ],
      },
      report: {
        ...paragraphReview.report,
        rewrittenEssay: essay,
        paragraphReviews: [
          {
            paragraphId: "paragraph-1",
            sourceParagraphStart: 1,
            sourceParagraphEnd: 2,
            suggestions: [{ advice: "合并前两段。" }],
            revisedText: essay[0],
          },
          {
            paragraphId: "paragraph-3",
            sourceParagraphStart: 3,
            sourceParagraphEnd: 3,
            suggestions: [{ advice: "保留结尾。" }],
            revisedText: essay[1],
          },
        ],
      },
    };
    const rewritten = {
      paragraphId: "paragraph-1",
      suggestions: [{ advice: "写得更具体。" }],
      revisedText: "我听见呼吸声，为自己鼓掌。天很蓝。",
    };
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(grouped))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(rewritten));
    const user = userEvent.setup();
    render(<ReviewPage />);

    expect(await screen.findByText("对应原文第 1–2 段")).toBeInTheDocument();
    expect(screen.getByText("对应原文第 3 段")).toBeInTheDocument();
    expect(screen.getAllByRole("textbox", { name: /第 \d+ 段改后全段/u })).toHaveLength(2);
    expect(screen.queryByLabelText("第 3 段改后全段")).not.toBeInTheDocument();
    expect(screen.getByTestId("page-crop-1")).toBeInTheDocument();
    expect(screen.getByTestId("page-crop-2")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("完整范文第 2 段"), { target: { value: "结尾改了。" } });
    expect(screen.getByLabelText("完整范文第 2 段")).toHaveValue("结尾改了。");
    expect(screen.getByLabelText("第 2 段改后全段")).toHaveValue("结尾改了。");
    expect(screen.getByLabelText("第 1 段改后全段")).toHaveValue(essay[0]);
    expect(screen.queryByText("与逐段不一致")).not.toBeInTheDocument();
    expect(screen.queryByText(/不能审核通过|不一致，不能/u)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "重新生成第 1 段" }));

    expect(await screen.findByLabelText("第 1 段改后全段")).toHaveValue(rewritten.revisedText);
    expect(screen.getByLabelText("完整范文第 1 段")).toHaveValue(rewritten.revisedText);
    expect(screen.getByLabelText("完整范文第 2 段")).toHaveValue("结尾改了。");
    expect(screen.getByLabelText("第 2 段改后全段")).toHaveValue("结尾改了。");
    expect(screen.queryByText("与逐段不一致")).not.toBeInTheDocument();
    expect(screen.getByText("对应原文第 1–2 段")).toBeInTheDocument();
  });

  it("逐段报告整篇重生成使用当前 OCR 的 content_only 模式", async () => {
    const queuedJob = {
      id: "job-1", reviewId: "review-1", status: "queued", progressStage: "queued",
      message: null, createdAt: new Date().toISOString(), finishedAt: null,
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(queuedJob));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: "重新生成整篇批改" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2][0]).toBe("/api/reviews/review-1/analyze");
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toEqual({
      mode: "content_only",
    });
  });

  it("复核与导出入口显示长期保留说明", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }));
    render(<ReviewPage />);

    expect(await screen.findByRole("note")).toHaveTextContent("作文图片与批改文件会长期保留，老师可在历史记录中手动永久删除");
    expect(screen.queryByText(/30 天|到期|自动永久删除/u)).not.toBeInTheDocument();
  });

  it("已完成教师复核的详情显示已复核标记", async () => {
    const reviewed = { ...review, teacherReviewedAt: "2026-08-22T06:00:00.000Z" };
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(reviewed))
      .mockImplementationOnce(() => json({ job: null }));
    render(<ReviewPage />);

    expect(await screen.findByText("已复核", { selector: ".status-badge" })).toBeInTheDocument();
    expect(screen.queryByText("待复核", { selector: ".status-badge" })).not.toBeInTheDocument();
  });

  it.each([review, { ...review, report: { ...review.report, parentFeedbacks: undefined } }])(
    "复核页不显示家长反馈区域，保留作文复核编辑器 %#",
    async (detail) => {
      vi.spyOn(globalThis, "fetch")
        .mockImplementationOnce(() => json(detail))
        .mockImplementationOnce(() => json({ job: null }));
      render(<ReviewPage />);

      expect(await screen.findByRole("region", { name: "作文复核工作区" })).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "给家长的反馈" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "复制反馈" })).not.toBeInTheDocument();
      expect(screen.queryByText("暂无家长反馈，请重新分析作文后生成。")).not.toBeInTheDocument();
      expect(screen.getByLabelText("优点一")).toHaveValue("真诚");
    },
  );

  it("重新分析时把老师观点一并提交", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ id: "job-1", status: "queued", progressStage: "queued", message: null }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.type(await screen.findByLabelText("老师补充观点"), "请重点看结尾是否扣题");
    await user.click(screen.getByRole("button", { name: /重新分析$/u }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toEqual({
      mode: "full",
      teacherGuidance: "请重点看结尾是否扣题",
    });
  });

  it.each([
    { button: "重新分析", mode: "full" },
    { button: "重新生成整篇批改", mode: "content_only" },
  ])("新版报告支持输入老师观点并通过 $mode 模式提交", async ({ button, mode }) => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ id: "job-1", status: "queued", progressStage: "queued", message: null }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    const guidance = await screen.findByLabelText("老师补充观点");
    expect(guidance).toBeEnabled();
    await user.type(guidance, "请重点看结尾是否扣题");
    expect(guidance).toHaveValue("请重点看结尾是否扣题");
    await user.click(screen.getByRole("button", { name: button }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2][0]).toBe("/api/reviews/review-1/analyze");
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toEqual({
      mode,
      teacherGuidance: "请重点看结尾是否扣题",
    });
    expect(guidance).toBeDisabled();
  });

  it("识图成功但批改失败后重新分析会复用当前 OCR", async () => {
    const failedReview = {
      ...paragraphReview,
      status: "failed" as const,
      report: null,
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(failedReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ id: "job-1", status: "queued", progressStage: "queued", message: null }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: "重新分析" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toEqual({
      mode: "content_only",
    });
  });

  it("分析失败时显示中文原因，原始信息可以展开", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({
        job: {
          id: "job-failed",
          reviewId: "review-1",
          status: "failed",
          progressStage: "reading_images",
          message: "模型或代理返回 502，停在「读取图片」，请稍后重新分析",
          detail: "upstream 502",
          createdAt: "2026-08-22T06:00:00.000Z",
          finishedAt: "2026-08-22T06:01:00.000Z",
        },
      }));
    render(<ReviewPage />);

    expect(await screen.findByText(/模型或代理返回 502，停在「读取图片」/)).toBeInTheDocument();
    expect(screen.getByText("upstream 502")).not.toBeVisible();
    expect(screen.getByText("查看原始信息")).toBeInTheDocument();
  });

  it("同页从 OCR v2 版本 0 重新分析后，编辑器立即切换到新版原文", async () => {
    const initial = { ...paragraphReview, imageRevision: 3, ocr: { ...review.ocr, ocrRevision: 0 } };
    const latest = {
      ...initial, revision: initial.revision + 1,
      ocr: { ...review.ocr, paragraphs: [{ ...review.ocr.paragraphs[0], text: "重新识别的原文。" }] },
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(initial))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ id: "job-2", status: "queued", progressStage: "queued" }))
      .mockImplementationOnce(() => json({ job: { id: "job-2", status: "succeeded", progressStage: "saving_result" } }))
      .mockImplementationOnce(() => json(latest))
      .mockImplementationOnce(() => json({ ...latest, reportStale: true }));
    const user = userEvent.setup();
    render(<ReviewPage />);
    await user.click(await screen.findByRole("tab", { name: "识别原文" }));
    expect(screen.getByLabelText("第 1 段识别原文")).toHaveValue("我为自己鼓掌。");
    await user.click(screen.getByRole("button", { name: "重新分析" }));
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toMatchObject({ mode: "full" });
    fireEvent(document, new Event("visibilitychange"));
    const editor = await screen.findByDisplayValue("重新识别的原文。");
    expect(editor).toBeVisible();
    const save = screen.getByRole("button", { name: "保存识别原文" });
    expect(save).toBeDisabled();
    fireEvent.change(editor, { target: { value: "重新识别的原文，已校正。" } });
    await user.click(save);
    const patch = fetchMock.mock.calls.find(([, init]) => init?.method === "PATCH");
    expect(patch?.[0]).toBe("/api/reviews/review-1/ocr");
    const patchBody = JSON.parse(String(patch?.[1]?.body)) as Record<string, unknown>;
    expect(patchBody).toEqual({
      expectedOcrRevision: 1,
      paragraphs: [{ paragraphId: "paragraph-1", text: "重新识别的原文，已校正。" }],
    });
    expect(patchBody).not.toHaveProperty("expectedImageRevision");
    expect(new Headers(patch?.[1]?.headers).get("x-expected-image-revision")).toBe("3");
  });

  it("识别原文保存后保留旧报告并提示重新生成", async () => {
    const staleReview = {
      ...review,
      ocr: {
        ...review.ocr,
        ocrRevision: 2,
        paragraphs: [{ ...review.ocr.paragraphs[0], text: "老师修正后的作文。" }],
      },
      reportStale: true,
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, imageRevision: 3 }))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(staleReview));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("tab", { name: "识别原文" }));
    const editor = screen.getByRole("textbox", { name: "第 1 段识别原文" });
    await user.clear(editor);
    await user.type(editor, "老师修正后的作文。");
    await user.click(screen.getByRole("button", { name: "保存识别原文" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("批改报告基于旧版识别原文");
    const savedInit = fetchMock.mock.calls[2][1];
    const savedBody = JSON.parse(String(savedInit?.body)) as Record<string, unknown>;
    expect(savedBody).toEqual({
      expectedOcrRevision: 1,
      paragraphs: [{ paragraphId: "paragraph-1", text: "老师修正后的作文。" }],
    });
    expect(savedBody).not.toHaveProperty("expectedImageRevision");
    expect(new Headers(savedInit?.headers).get("x-expected-image-revision")).toBe("3");
    await user.click(screen.getByRole("tab", { name: "批改报告" }));
    expect(screen.getByLabelText("优点一")).toHaveValue("真诚");
  });

  it("退回后重分析失败时说明旧报告仅供查看，不误称原文已更新", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...paragraphReview, status: "failed", reportStale: true }))
      .mockImplementationOnce(() => json({ job: null }));
    render(<ReviewPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("旧报告仅供查看，请重新生成批改后再审核。");
    expect(screen.getByRole("button", { name: "重新生成批改" })).toBeEnabled();
  });

  it("从过期提示重新生成时只提交 content_only，失败仍保留旧报告", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, reportStale: true }))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ code: "AI_REQUEST_FAILED", message: "内容模型暂时不可用" }, 502));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: "重新生成批改" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toEqual({
      mode: "content_only",
    });
    expect(await screen.findByText("内容模型暂时不可用")).toBeInTheDocument();
    expect(screen.getByLabelText("优点一")).toHaveValue("真诚");
  });

  it("保存时 PATCH 完整 report 与 annotations", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ ...review, revision: 7 }))
      .mockImplementationOnce(() => json({ ...review, revision: 8 }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("优点一"));
    await user.type(screen.getByLabelText("优点一"), "观察细致，继续保持");
    await user.click(screen.getByRole("button", { name: "保存复核" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const request = fetchMock.mock.calls[2];
    expect(request[0]).toBe("/api/reviews/review-1");
    expect(JSON.parse((request[1] as RequestInit).body as string)).toMatchObject({
      expectedRevision: 1,
      report: { personalizedComment: "观察细致，继续保持" }, annotations: [],
    });
    expect(screen.getByAltText("第 1 页作文")).toHaveAttribute(
      "src",
      "/api/reviews/review-1/files?imageId=1&variant=annotation",
    );

    await user.clear(screen.getByLabelText("优点一"));
    await user.type(screen.getByLabelText("优点一"), "第二次保存");
    await user.click(screen.getByRole("button", { name: "保存复核" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(JSON.parse((fetchMock.mock.calls[3][1] as RequestInit).body as string)).toMatchObject({
      expectedRevision: 7,
    });
  });

  it("保存前指出具体的空白报告字段，不发送无效 PATCH", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("主题判断依据"));
    await user.click(screen.getByRole("button", { name: "保存复核" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("主题判断依据不能为空");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("结构诊断为空时使用通用结构要求文案", async () => {
    const currentReview = {
      ...review,
      report: {
        ...review.report,
        scores: undefined,
        grade: "B" as const,
        diagnostics: {
          authenticityAndRelevance: { finding: "事件真实。", action: "保留真实细节。" },
          materialAndDetails: { finding: "细节具体。", action: "继续写清动作。" },
          structure: { finding: "结构完整。", action: "保持段落顺序。" },
          language: { finding: "表达通顺。", action: "精简重复句。" },
        },
      },
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(currentReview))
      .mockImplementationOnce(() => json({ job: null }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("前后逻辑与结构精准定位"));
    await user.click(screen.getByRole("button", { name: "保存复核" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("结构要求的精准定位不能为空");
    expect(screen.queryByText(/五段结构/u)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("保存被 Worker 拒绝时使用安全字段路径显示具体问题", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({
        code: "VALIDATION_ERROR",
        message: "请求参数无效",
        details: { path: ["report", "sampleParagraphs", 0, "text"] },
      }, 400));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.type(await screen.findByRole("textbox", { name: "学生姓名" }), "小明");
    await user.click(screen.getByRole("button", { name: "保存复核" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("示范文第 1 段的示范正文不能为空");
  });

  it("支持填写并保存学生姓名", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({
        ...review,
        revision: 2,
        studentName: "张小明",
      }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    const input = await screen.findByRole("textbox", { name: "学生姓名" });
    await user.type(input, "张小明");
    await user.click(screen.getByRole("button", { name: "保存复核" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toMatchObject({
      expectedRevision: 1,
      studentName: "张小明",
    });
    expect(input).toHaveValue("张小明");
  });

  it("保存进行时禁用保存、分析和替换，避免同页写入重叠", async () => {
    const saved = deferred<Response>();
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => saved.promise);
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("优点一"));
    await user.type(screen.getByLabelText("优点一"), "待保存内容");
    await user.click(screen.getByRole("button", { name: "保存复核" }));

    expect(screen.getByRole("button", { name: "保存中…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: /重新分析$/u })).toBeDisabled();
    expect(screen.getByLabelText("替换/重拍作文图片")).toBeDisabled();

    saved.resolve(await json({ ...review, revision: 2 }));
  });

  it("有未保存修改时选择 Word 会保存当前内容并按最新详情下载", async () => {
    const reviewed = {
      ...paragraphReview,
      revision: 2,
      teacherReviewedAt: "2026-08-23T08:00:00.000Z",
      report: { ...paragraphReview.report, personalizedComment: "导出时保存的修改" },
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(reviewed))
      .mockImplementationOnce(() => json({ ...reviewed, status: "exported" }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    const exportButton = await screen.findByRole("button", { name: "导出" });
    await user.clear(screen.getByLabelText("第 1 段改后全段"));
    await user.type(screen.getByLabelText("第 1 段改后全段"), "导出时保存的修改");

    expect(exportButton).toBeEnabled();
    await user.click(exportButton);
    await user.click(screen.getByRole("menuitem", { name: "Word (.docx)" }));

    await waitFor(() => expect(reviewExports.single).toHaveBeenCalledWith("review-1", "docx"));
    expect(fetchMock.mock.calls[2][0]).toBe("/api/reviews/review-1/teacher-review");
    expect(JSON.parse(String((fetchMock.mock.calls[2][1] as RequestInit).body))).toMatchObject({
      expectedRevision: 1,
      report: { paragraphReviews: [{ revisedText: "导出时保存的修改" }] },
    });
  });

  it("未复核记录选择 PDF 时先保存为教师已复核再下载", async () => {
    const reviewed = {
      ...paragraphReview,
      revision: 2,
      teacherReviewedAt: "2026-08-23T08:00:00.000Z",
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(reviewed))
      .mockImplementationOnce(() => json({ ...reviewed, status: "exported" }));
    const open = vi.spyOn(window, "open");
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: "导出" }));
    await user.click(screen.getByRole("menuitem", { name: "PDF" }));
    await waitFor(() => expect(reviewExports.single).toHaveBeenCalledWith("review-1", "pdf"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/reviews/review-1/teacher-review",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          expectedRevision: 1,
          studentName: "小明",
          report: paragraphReview.report,
          annotations: [],
        }),
      }),
    );
    expect(reviewExports.single).toHaveBeenCalledWith("review-1", "pdf");
    expect(open).not.toHaveBeenCalled();
  });

  it("已复核且没有修改时直接下载，不重复提交教师复核", async () => {
    const reviewed = {
      ...paragraphReview,
      teacherReviewedAt: "2026-08-23T08:00:00.000Z",
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(reviewed))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ ...reviewed, status: "exported" }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: "导出" }));
    await user.click(screen.getByRole("menuitem", { name: "PDF" }));

    await waitFor(() => expect(reviewExports.single).toHaveBeenCalledWith("review-1", "pdf"));
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith("/teacher-review"))).toBe(false);
  });

  it("导出前教师复核保存失败时保留当前修改且不下载", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ message: "保存失败，请重试" }, 500));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("第 1 段改后全段"));
    await user.type(screen.getByLabelText("第 1 段改后全段"), "需要保留的修改");
    await user.click(screen.getByRole("button", { name: "导出" }));
    await user.click(screen.getByRole("menuitem", { name: "PDF" }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("保存失败，请重试"));
    expect(reviewExports.single).not.toHaveBeenCalled();
    expect(screen.getByLabelText("第 1 段改后全段")).toHaveValue("需要保留的修改");
    expect(screen.getByRole("button", { name: "导出" })).toBeEnabled();
  });

  it("旧报告有缓存时只提供独立的旧版 PDF 下载", async () => {
    const legacyWithPdf = { ...review, hasPdf: true, pdfFilename: "旧版批改.pdf" };
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(legacyWithPdf))
      .mockImplementationOnce(() => json({ job: null }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: "下载已生成的旧版 PDF" }));

    expect(reviewExports.legacy).toHaveBeenCalledWith(legacyWithPdf);
    expect(screen.queryByRole("button", { name: "导出" })).not.toBeInTheDocument();
  });

  it("旧报告没有缓存时不显示导出菜单并明确要求完整重新分析", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({
        id: "job-full",
        reviewId: "review-1",
        status: "queued",
        progressStage: "queued",
        message: null,
        createdAt: "2026-08-28T08:00:00.000Z",
        finishedAt: null,
      }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    expect(await screen.findByRole("button", { name: "完整重新分析" })).toBeVisible();
    expect(screen.getByText("旧版示范段落报告需要完整重新分析后才能导出新格式")).toBeVisible();
    expect(screen.queryByRole("button", { name: "导出" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "下载已生成的旧版 PDF" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "完整重新分析" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2][0]).toBe("/api/reviews/review-1/analyze");
    expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({ mode: "full" });
  });

  it("缺少裁图的新报告显示具体禁用原因", async () => {
    const missingCrop = {
      ...paragraphReview,
      teacherReviewedAt: "2026-08-23T08:00:00.000Z",
      ocr: { ...paragraphReview.ocr, paragraphs: [{ ...paragraphReview.ocr.paragraphs[0], segments: [] }] },
    };
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(missingCrop))
      .mockImplementationOnce(() => json({ job: null }));
    render(<ReviewPage />);

    expect(await screen.findByRole("button", { name: "导出" })).toBeDisabled();
    expect(screen.getByText("第 1 段没有可用于导出的裁图区域")).toBeVisible();
  });

  it("替换图片控件使用 file-label 显示键盘焦点", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }));

    render(<ReviewPage />);

    const fileInput = await screen.findByLabelText("替换/重拍作文图片");
    expect(fileInput.closest("label")).toHaveClass("file-label");
  });

  it("有未保存修改时重新分析先确认，取消后不发请求", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("优点一"));
    await user.type(screen.getByLabelText("优点一"), "本地未保存内容");
    await user.click(screen.getByRole("button", { name: /重新分析$/u }));

    expect(confirm).toHaveBeenCalledWith("当前复核内容尚未保存，重新分析会覆盖这些修改。确定继续吗？");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("优点一")).toHaveValue("本地未保存内容");
  });

  it("冲突不会覆盖脏的本地草稿，链接离开仍会确认", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ code: "ANALYSIS_CONFLICT", message: "冲突" }, 409))
      .mockImplementationOnce(() => json({
        ...review,
        report: { ...review.report, personalizedComment: "服务端内容" },
      }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("优点一"));
    await user.type(screen.getByLabelText("优点一"), "本地草稿");
    await user.click(screen.getByRole("button", { name: "保存复核" }));
    await screen.findByRole("alert");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByLabelText("优点一")).toHaveValue("本地草稿");
    fireEvent.click(screen.getByRole("link", { name: "新建作文批改" }));
    expect(confirm).toHaveBeenCalledWith("复核内容尚未保存，确定离开吗？");
  });

  it("替换图片前确认脏草稿，取消后不上传也不清空本地内容", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("优点一"));
    await user.type(screen.getByLabelText("优点一"), "替换前本地草稿");
    await user.upload(
      screen.getByLabelText("替换/重拍作文图片"),
      new File(["image"], "replacement.jpg", { type: "image/jpeg" }),
    );

    expect(confirm).toHaveBeenCalledWith("当前复核内容尚未保存，替换图片会清空这些修改。确定继续吗？");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("优点一")).toHaveValue("替换前本地草稿");
  });

  it("保存 409 提供确认后的放弃本地修改并刷新动作", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ code: "ANALYSIS_CONFLICT", message: "冲突" }, 409))
      .mockImplementationOnce(() => json({
        ...review,
        report: { ...review.report, personalizedComment: "服务端最新内容" },
      }));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.clear(await screen.findByLabelText("优点一"));
    await user.type(screen.getByLabelText("优点一"), "会被放弃的本地草稿");
    await user.click(screen.getByRole("button", { name: "保存复核" }));
    const abandon = screen.queryByRole("button", { name: "放弃本地修改并刷新" });
    expect(abandon).toBeInTheDocument();
    if (!abandon) return;
    await user.click(abandon);

    expect(confirm).toHaveBeenCalledWith("将放弃当前未保存的复核修改并加载服务器最新内容，确定继续吗？");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(screen.getByLabelText("优点一")).toHaveValue("服务端最新内容");
  });

  it("提交分析后立即显示任务进度并锁定复核操作", async () => {
    const queuedJob = {
      id: "job-1", reviewId: "review-1", status: "queued", progressStage: "queued",
      message: null, createdAt: new Date().toISOString(), finishedAt: null,
    };
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(queuedJob));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: /重新分析$/u }));

    expect(await screen.findByText("AI 分析：排队中")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重新分析$/u })).toBeDisabled();
    expect(screen.getByLabelText("替换/重拍作文图片")).toBeDisabled();
  });

  it("任务状态更新后移除提交时的排队提示", async () => {
    const queuedJob = {
      id: "job-1", reviewId: "review-1", status: "queued", progressStage: "queued",
      message: null, createdAt: new Date().toISOString(), finishedAt: null,
    };
    const runningJob = {
      ...queuedJob, status: "running", progressStage: "generating_review",
    };
    const intervals: Array<() => void> = [];
    vi.spyOn(window, "setInterval").mockImplementation((callback, delay) => {
      if (delay === 1500) intervals.push(callback as () => void);
      return (intervals.length || 1) as never;
    });
    vi.spyOn(window, "clearInterval").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json(queuedJob))
      .mockImplementationOnce(() => json({ job: runningJob }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: /重新分析$/u }));
    expect(await screen.findByText("AI 分析已提交：排队中")).toBeInTheDocument();
    await waitFor(() => expect(intervals).toHaveLength(1));
    intervals[0]();

    expect(await screen.findByText("AI 分析：正在生成批改内容")).toBeInTheDocument();
    expect(screen.queryByText("AI 分析已提交：排队中")).not.toBeInTheDocument();
  });

  it("新任务提交后忽略较早发出的空任务状态响应", async () => {
    const pendingStatus = deferred<Response>();
    const queuedJob = {
      id: "job-1", reviewId: "review-1", status: "queued", progressStage: "queued",
      message: null, createdAt: new Date().toISOString(), finishedAt: null,
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => pendingStatus.promise)
      .mockImplementationOnce(() => json(queuedJob));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: /重新分析$/u }));
    expect(await screen.findByText("AI 分析：排队中")).toBeInTheDocument();
    await act(async () => {
      pendingStatus.resolve(await json({ job: null }));
      await pendingStatus.promise;
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByText("AI 分析：排队中")).toBeInTheDocument();
  });

  it("新建作文已有分析任务时显示等待进度，不再提示手动开始", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, status: "analyzing", report: null, ocr: null }))
      .mockImplementationOnce(() => json({ job: {
        id: "job-new", reviewId: "review-1", status: "queued", progressStage: "queued",
        message: null, createdAt: new Date().toISOString(), finishedAt: null,
      } }));
    render(<ReviewPage />);
    expect(await screen.findByRole("heading", { name: "AI 正在细读作文" })).toBeInTheDocument();
    expect(screen.getByText("AI 分析：排队中")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "开始 AI 分析" })).not.toBeInTheDocument();
  });

  it("刷新时恢复仍在排队的任务并锁定编辑与上传", async () => {
    const queuedJob = {
      id: "job-1", reviewId: "review-1", status: "queued", progressStage: "queued",
      message: null, createdAt: new Date().toISOString(), finishedAt: null,
    };
    const intervals: Array<() => void> = [];
    vi.spyOn(window, "setInterval").mockImplementation((callback, delay) => {
      if (delay === 1500) intervals.push(callback as () => void);
      return (intervals.length || 1) as never;
    });
    vi.spyOn(window, "clearInterval").mockImplementation(() => undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: queuedJob }));
    render(<ReviewPage />);

    expect(await screen.findByText("AI 分析：排队中")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重新分析$/u })).toBeDisabled();
    expect(screen.getByLabelText("替换/重拍作文图片")).toBeDisabled();
    await waitFor(() => expect(intervals).toHaveLength(1));
    expect(fetchMock.mock.calls[1][0]).toBe("/api/reviews/review-1/analyze/status");
  });

  it("初始作文读取与任务完成竞争时只刷新一次最终批改", async () => {
    const finishedJob = {
      id: "job-1", reviewId: "review-1", status: "succeeded", progressStage: "saving_result",
      message: null, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, status: "analyzing" as const }))
      .mockImplementationOnce(() => json({ job: finishedJob }))
      .mockImplementationOnce(() => json({
        ...review,
        revision: 2,
        report: { ...review.report, personalizedComment: "最终批改已保存" },
      }));
    render(<ReviewPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[1][0]).toBe("/api/reviews/review-1/analyze/status");
    expect(fetchMock.mock.calls[2][0]).toBe("/api/reviews/review-1");
    expect(await screen.findByLabelText("优点一")).toHaveValue("最终批改已保存");
    await Promise.resolve();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("OCR 版本从 v1 切换到同 revision 的 v2 时重挂编辑器状态", async () => {
    const finishedJob = {
      id: "job-1", reviewId: "review-1", status: "succeeded", progressStage: "saving_result",
      message: null, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    };
    const v1Review = {
      ...review,
      status: "analyzing" as const,
      ocr: {
        version: 1 as const,
        ocrRevision: 0,
        editedAt: null,
        pages: [{ pageIndex: 0, text: "旧版逐页原文", readable: true, warnings: [] }],
      },
    };
    const v2Review = {
      ...review,
      ocr: {
        ...review.ocr,
        ocrRevision: 0,
        paragraphs: [{ ...review.ocr.paragraphs[0], text: "v2 自然段原文" }],
      },
    };
    const finalReview = deferred<Response>();
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(v1Review))
      .mockImplementationOnce(() => json({ job: finishedJob }))
      .mockImplementationOnce(() => finalReview.promise);
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("tab", { name: "识别原文" }));
    expect(screen.getByText("旧版逐页原文")).toBeInTheDocument();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await act(async () => finalReview.resolve(await json(v2Review)));

    expect(await screen.findByRole("textbox", { name: "第 1 段识别原文" }))
      .toHaveValue("v2 自然段原文");
  });

  it("任务完成后拉取最终批改遇到短暂断线时自动重试", async () => {
    const finishedJob = {
      id: "job-1", reviewId: "review-1", status: "succeeded", progressStage: "saving_result",
      message: null, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    };
    const retryTimers: Array<() => void> = [];
    const setTimeout = browserWindow.setTimeout.bind(browserWindow);
    vi.spyOn(browserWindow, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if (delay === 1500 && typeof callback === "function") {
        retryTimers.push(() => callback(...args));
        return retryTimers.length || 1;
      }
      return setTimeout(callback, delay, ...args);
    });
    vi.spyOn(window, "clearTimeout").mockImplementation(() => undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, status: "analyzing" as const }))
      .mockImplementationOnce(() => json({ job: finishedJob }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockImplementationOnce(() => json({
        ...review,
        revision: 2,
        report: { ...review.report, personalizedComment: "断线恢复后的最终批改" },
      }));
    render(<ReviewPage />);

    expect(await screen.findByText("AI 分析已完成，正在加载批改结果。")).toBeInTheDocument();
    await waitFor(() => expect(retryTimers).toHaveLength(1));
    expect(screen.queryByText("Failed to fetch")).not.toBeInTheDocument();
    await act(async () => retryTimers[0]());

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(await screen.findByLabelText("优点一")).toHaveValue("断线恢复后的最终批改");
    expect(screen.queryByText("AI 分析：正在保存结果")).not.toBeInTheDocument();
    expect(screen.queryByText("AI 分析已完成，正在加载批改结果。")).not.toBeInTheDocument();
  });

  it("最终批改不存在时停止自动重试并提供手动重新加载", async () => {
    const finishedJob = {
      id: "job-1", reviewId: "review-1", status: "succeeded", progressStage: "saving_result",
      message: null, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    };
    const retryTimers: Array<() => void> = [];
    const setTimeout = browserWindow.setTimeout.bind(browserWindow);
    vi.spyOn(browserWindow, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if ((delay === 1500 || delay === 3000 || delay === 6000) && typeof callback === "function") {
        retryTimers.push(() => callback(...args));
        return retryTimers.length || 1;
      }
      return setTimeout(callback, delay, ...args);
    });
    vi.spyOn(window, "clearTimeout").mockImplementation(() => undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, status: "analyzing" as const }))
      .mockImplementationOnce(() => json({ job: finishedJob }))
      .mockImplementationOnce(() => json({ code: "NOT_FOUND", message: "批改记录不存在" }, 404))
      .mockImplementationOnce(() => json({
        ...review,
        revision: 2,
        report: { ...review.report, personalizedComment: "手动恢复后的最终批改" },
      }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("批改结果加载失败，请重新加载。");
    expect(retryTimers).toHaveLength(0);
    expect(screen.getByRole("button", { name: /重新分析$/u })).toBeEnabled();
    expect(screen.queryByText("AI 分析：正在保存结果")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "重新加载结果" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(await screen.findByLabelText("优点一")).toHaveValue("手动恢复后的最终批改");
  });

  it("手动重新加载最终批改前保护未保存的本地修改", async () => {
    const finishedJob = {
      id: "job-1", reviewId: "review-1", status: "succeeded", progressStage: "saving_result",
      message: null, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    };
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, status: "analyzing" as const }))
      .mockImplementationOnce(() => json({ job: finishedJob }))
      .mockImplementationOnce(() => json({ code: "NOT_FOUND", message: "批改记录不存在" }, 404));
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const user = userEvent.setup();
    render(<ReviewPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("批改结果加载失败，请重新加载。");
    await user.clear(screen.getByLabelText("优点一"));
    await user.type(screen.getByLabelText("优点一"), "尚未保存的本地评语");
    await user.click(screen.getByRole("button", { name: "重新加载结果" }));

    expect(confirm).toHaveBeenCalledWith("将放弃当前未保存的复核修改并加载服务器最新内容，确定继续吗？");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(screen.getByLabelText("优点一")).toHaveValue("尚未保存的本地评语");
  });

  it("结果加载失败后重新分析会清除旧的手动加载状态", async () => {
    const finishedJob = {
      id: "job-1", reviewId: "review-1", status: "succeeded", progressStage: "saving_result",
      message: null, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    };
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, status: "analyzing" as const }))
      .mockImplementationOnce(() => json({ job: finishedJob }))
      .mockImplementationOnce(() => json({ code: "NOT_FOUND", message: "批改记录不存在" }, 404))
      .mockImplementationOnce(() => json({ code: "ANALYSIS_CONFLICT", message: "冲突" }, 409));
    const user = userEvent.setup();
    render(<ReviewPage />);

    expect(await screen.findByRole("button", { name: "重新加载结果" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /重新分析$/u }));

    expect(await screen.findByRole("alert")).toHaveTextContent("分析结果与当前内容冲突，请刷新后重试。");
    expect(screen.queryByRole("button", { name: "重新加载结果" })).not.toBeInTheDocument();
  });

  it("最终批改连续断线时按上限退避重试后解除锁定", async () => {
    const finishedJob = {
      id: "job-1", reviewId: "review-1", status: "succeeded", progressStage: "saving_result",
      message: null, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString(),
    };
    const retryTimers: Array<{ callback: () => void; delay: number }> = [];
    const setTimeout = browserWindow.setTimeout.bind(browserWindow);
    vi.spyOn(browserWindow, "setTimeout").mockImplementation((callback, delay, ...args) => {
      if ((delay === 1500 || delay === 3000 || delay === 6000) && typeof callback === "function") {
        retryTimers.push({ callback: () => callback(...args), delay });
        return retryTimers.length || 1;
      }
      return setTimeout(callback, delay, ...args);
    });
    vi.spyOn(window, "clearTimeout").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, status: "analyzing" as const }))
      .mockImplementationOnce(() => json({ job: finishedJob }))
      .mockRejectedValue(new TypeError("Failed to fetch"));
    render(<ReviewPage />);

    await waitFor(() => expect(retryTimers.map(({ delay }) => delay)).toEqual([1500]));
    await act(async () => retryTimers[0].callback());
    await waitFor(() => expect(retryTimers.map(({ delay }) => delay)).toEqual([1500, 3000]));
    await act(async () => retryTimers[1].callback());
    await waitFor(() => expect(retryTimers.map(({ delay }) => delay)).toEqual([1500, 3000, 6000]));
    await act(async () => retryTimers[2].callback());

    expect(await screen.findByRole("alert")).toHaveTextContent("网络连接不稳定，批改结果暂时无法加载。");
    expect(screen.getByRole("button", { name: /重新分析$/u })).toBeEnabled();
    expect(screen.getByRole("button", { name: "重新加载结果" })).toBeInTheDocument();
  });

  it("刷新后按后台任务状态轮询，并在完成时刷新批改结果", async () => {
    const runningJob = {
      id: "job-1", reviewId: "review-1", status: "running", progressStage: "generating_review",
      message: null, createdAt: new Date().toISOString(), finishedAt: null,
    };
    const doneJob = { ...runningJob, status: "succeeded", progressStage: "saving_result", finishedAt: new Date().toISOString() };
    const intervals: Array<() => void> = [];
    vi.spyOn(window, "setInterval").mockImplementation((callback, delay) => {
      if (delay === 1500) intervals.push(callback as () => void);
      return (intervals.length || 1) as never;
    });
    vi.spyOn(window, "clearInterval").mockImplementation(() => undefined);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json({ ...review, status: "analyzing" as const }))
      .mockImplementationOnce(() => json({ job: runningJob }))
      .mockImplementationOnce(() => json({ job: doneJob }))
      .mockImplementationOnce(() => json({ ...review, revision: 2 }));
    render(<ReviewPage />);

    expect(await screen.findByText("AI 分析：正在生成批改内容")).toBeInTheDocument();
    await waitFor(() => expect(intervals).toHaveLength(1));
    intervals[0]();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(fetchMock.mock.calls[1][0]).toBe("/api/reviews/review-1/analyze/status");
    expect(fetchMock.mock.calls[2][0]).toBe("/api/reviews/review-1/analyze/status");
    expect(fetchMock.mock.calls[3][0]).toBe("/api/reviews/review-1");
  });

  it("卸载时中止挂起的任务状态请求且不触发状态更新警告", async () => {
    const pending = deferred<Response>();
    let signal: AbortSignal | undefined;
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce((_input, init) => {
        signal = (init as RequestInit | undefined)?.signal as AbortSignal | undefined;
        return pending.promise;
      });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { unmount } = render(<ReviewPage />);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    unmount();

    expect(signal?.aborted).toBe(true);
    pending.resolve(await json({ job: null }));
    await Promise.resolve();
    await Promise.resolve();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("分析遇到 409 时提示刷新后重试", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(review))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ code: "ANALYSIS_CONFLICT", message: "冲突" }, 409));
    const user = userEvent.setup();
    render(<ReviewPage />);

    await user.click(await screen.findByRole("button", { name: /重新分析$/u }));

    expect(await screen.findByRole("alert")).toHaveTextContent("分析结果与当前内容冲突，请刷新后重试。");
  });

  it("需重拍时可直接选择 1 至 4 张图片替换作文", async () => {
    const unreadable = { ...review, status: "needs_better_images" as const, report: null };
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(unreadable))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({ images: [{ id: 8, position: 0, originalName: "重拍.jpg", mimeType: "image/jpeg", width: 100, height: 120, rotation: 0, crop: null }], revision: 2 }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    expect(await screen.findByRole("alert")).toHaveTextContent("图片暂时无法辨认");
    await user.upload(
      screen.getByLabelText("替换/重拍作文图片"),
      new File(["image"], "重拍.jpg", { type: "image/jpeg" }),
    );

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(fetchMock.mock.calls[2][0]).toBe("/api/reviews/review-1/images");
    expect(fetchMock.mock.calls[2][1]).toMatchObject({ method: "POST" });
    expect(((fetchMock.mock.calls[2][1] as RequestInit).body as FormData).get("expectedRevision")).toBe("1");
    expect(await screen.findByRole("status")).toHaveTextContent("作文图片已压缩优化并替换，可重新开始 AI 分析。");
  });

  it("新版逐段批改报告同样允许修改并保存学生姓名", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => json(paragraphReview))
      .mockImplementationOnce(() => json({ job: null }))
      .mockImplementationOnce(() => json({
        ...paragraphReview,
        revision: 2,
        studentName: "李小红",
      }));
    const user = userEvent.setup();
    render(<ReviewPage />);

    const input = await screen.findByRole("textbox", { name: "学生姓名" });
    expect(input).not.toBeDisabled();
    await user.clear(input);
    await user.type(input, "李小红");
    await user.click(screen.getByRole("button", { name: "保存复核" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toMatchObject({
      expectedRevision: 1,
      studentName: "李小红",
    });
    expect(input).toHaveValue("李小红");
  });
});
