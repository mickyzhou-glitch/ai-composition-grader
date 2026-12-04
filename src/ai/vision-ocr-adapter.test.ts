// @vitest-environment node

import { describe, expect, it, vi } from "vitest";

import type { OpenAIClientFactory, OpenAICompatibleClient } from "./openai-review-adapter";
import { VisionOcrAdapter } from "./vision-ocr-adapter";

function setup(response: unknown) {
  const create = vi.fn(async (input: unknown) => {
    void input;
    return {
      choices: [{ message: { content: JSON.stringify(response) } }],
    };
  });
  const factory = vi.fn((options: Parameters<OpenAIClientFactory>[0]): OpenAICompatibleClient => {
    void options;
    return { chat: { completions: { create } } };
  });
  const settings = {
    getRuntimeConfig: vi.fn(async () => ({
      baseUrl: "https://vision.example/v1",
      model: "vision-model",
      apiKey: "vision-secret",
    })),
  };
  return { create, factory, settings, adapter: new VisionOcrAdapter(settings, { clientFactory: factory }) };
}

function page(pageIndex: number, text: string) {
  return {
    pageIndex,
    text,
    readable: true,
    warnings: [],
    blocks: [{ text, x: 0.1, y: 0.1, width: 0.8, height: 0.1 }],
  };
}

function paragraph(
  paragraphIndex = 0,
  text = "我终于明白了。",
  overrides: Record<string, unknown> = {},
) {
  return {
    paragraphIndex,
    text,
    segments: [{ pageIndex: 0, text, x: 0.2, y: 0.4, width: 0.3, height: 0.05 }],
    ...overrides,
  };
}

function validSinglePageResponse() {
  return {
    pages: [page(0, "我终于明白了。")],
    paragraphs: [paragraph()],
  };
}

async function expectInvalidResponse(response: unknown, imageCount = 1) {
  const harness = setup(response);

  await expect(harness.adapter.recognize({
    imageUrls: Array.from(
      { length: imageCount },
      (_, index) => `data:image/jpeg;base64,page-${index}`,
    ),
  })).rejects.toMatchObject({ code: "AI_INVALID_RESPONSE" });
}

describe("VisionOcrAdapter", () => {
  it("asks the vision model to return only composition paragraphs without review suggestions", async () => {
    const harness = setup(validSinglePageResponse());

    await harness.adapter.recognize({
      imageUrls: ["data:image/jpeg;base64,eA=="],
    });

    expect(harness.settings.getRuntimeConfig).toHaveBeenCalledWith("vision");
    const serialized = JSON.stringify(harness.create.mock.calls[0][0]);
    expect(serialized).toContain("data:image/jpeg;base64,eA==");
    expect(serialized).toContain("不要把作文图片裁成一段一段再识别");
    expect(serialized).toContain("只把作文正文自然段写入 paragraphs");
    expect(serialized).toContain("不得合并");
    expect(serialized).toContain("跨页延续使用同一个 paragraphIndex");
    expect(serialized).not.toContain("修改建议");
  });

  it("看不清的字逐字用□占位，不得补成通顺句子或编造情节人物学科，病句照写", async () => {
    const harness = setup(validSinglePageResponse());
    await harness.adapter.recognize({ imageUrls: ["data:image/jpeg;base64,eA=="] });
    const system = JSON.stringify(harness.create.mock.calls[0][0]);
    expect(system).toContain("看不清、无法确认的字一律用「□」占位，每个看不清的字写一个「□」");
    expect(system).toContain("不得根据上下文把看不清的地方补成通顺的句子");
    expect(system).toMatch(/不得编造或替换原文的情节、人物.*学科/u);
    expect(system).toContain("病句、错别字、重复、漏字和不通顺之处照原样写");
  });

  it("returns pages and recognized paragraph regions for one page", async () => {
    const response = validSinglePageResponse();
    const harness = setup(response);

    await expect(harness.adapter.recognize({
      imageUrls: ["data:image/jpeg;base64,eA=="],
    })).resolves.toEqual(response);
  });

  it("returns one paragraph whose source regions continue across pages", async () => {
    const response = {
      pages: [page(0, "跨页段落的上半部"), page(1, "与下半部。")],
      paragraphs: [paragraph(0, "跨页段落的上半部与下半部。", {
        segments: [
          { pageIndex: 0, text: "跨页段落的上半部", x: 0.1, y: 0.86, width: 0.7, height: 0.08 },
          { pageIndex: 1, text: "与下半部。", x: 0.1, y: 0.04, width: 0.5, height: 0.08 },
        ],
      })],
    };
    const harness = setup(response);

    await expect(harness.adapter.recognize({
      imageUrls: ["data:image/jpeg;base64,page-0", "data:image/jpeg;base64,page-1"],
    })).resolves.toEqual(response);
  });

  it("原文有 5 个自然段而模型合并成 3 段时仍返回 5 段", async () => {
    const lines = ["第一段。", "第二段。", "第三段。", "第四段。", "第五段。"];
    const harness = setup({
      pages: [page(0, lines.join("\n"))],
      paragraphs: [
        paragraph(0, "第一段。第二段。"),
        paragraph(1, "第三段。"),
        paragraph(2, "第四段。第五段。"),
      ],
    });

    const recognized = await harness.adapter.recognize({
      imageUrls: ["data:image/jpeg;base64,eA=="],
    });

    expect(recognized.paragraphs.map((item) => item.text)).toEqual(lines);
    expect(recognized.paragraphs).toHaveLength(5);
    expect(recognized.pages).toHaveLength(1);
  });

  it("rejects a response whose page count differs from the supplied images", async () => {
    await expectInvalidResponse({
      pages: [page(0, "第一页"), page(1, "第二页")],
      paragraphs: [paragraph()],
    });
  });

  it("rejects a response without recognized paragraphs", async () => {
    await expectInvalidResponse({ pages: [page(0, "无正文")], paragraphs: [] });
  });

  it("rejects discontinuous paragraph indexes", async () => {
    await expectInvalidResponse({
      pages: [page(0, "正文")],
      paragraphs: [paragraph(1, "正文")],
    });
  });

  it("rejects paragraph regions outside their page", async () => {
    await expectInvalidResponse({
      ...validSinglePageResponse(),
      paragraphs: [paragraph(0, "正文", {
        segments: [{ pageIndex: 0, text: "正文", x: 0.8, y: 0.4, width: 0.3, height: 0.05 }],
      })],
    });
  });

  it("rejects paragraph regions that reference a missing page", async () => {
    await expectInvalidResponse({
      ...validSinglePageResponse(),
      paragraphs: [paragraph(0, "正文", {
        segments: [{ pageIndex: 1, text: "正文", x: 0.2, y: 0.4, width: 0.3, height: 0.05 }],
      })],
    });
  });

  it("rejects paragraph text that differs from its normalized segment text", async () => {
    await expectInvalidResponse({
      ...validSinglePageResponse(),
      paragraphs: [paragraph(0, "模型篡改后的正文", {
        segments: [{ pageIndex: 0, text: "忠实转写的正文", x: 0.2, y: 0.4, width: 0.3, height: 0.05 }],
      })],
    });
  });

  it("rejects paragraph segments outside reading order", async () => {
    await expectInvalidResponse({
      ...validSinglePageResponse(),
      paragraphs: [paragraph(0, "后面前面", {
        segments: [
          { pageIndex: 0, text: "后面", x: 0.1, y: 0.7, width: 0.3, height: 0.05 },
          { pageIndex: 0, text: "前面", x: 0.1, y: 0.3, width: 0.3, height: 0.05 },
        ],
      })],
    });
  });

  it("rejects overlapping regions from different paragraphs on one page", async () => {
    await expectInvalidResponse({
      pages: [page(0, "第一段第二段")],
      paragraphs: [
        paragraph(0, "第一段", {
          segments: [{ pageIndex: 0, text: "第一段", x: 0.1, y: 0.2, width: 0.5, height: 0.1 }],
        }),
        paragraph(1, "第二段", {
          segments: [{ pageIndex: 0, text: "第二段", x: 0.5, y: 0.25, width: 0.4, height: 0.1 }],
        }),
      ],
    });
  });

  it("rejects model-provided paragraph ids at the response boundary", async () => {
    await expectInvalidResponse({
      ...validSinglePageResponse(),
      paragraphs: [{ ...paragraph(), id: "model-controlled-id" }],
    });
  });

  it("auto-repairs minor 1%-3% bounding-box overshoot, slight adjacent-paragraph border touch, and punctuation-only segment drift", async () => {
    const harness = setup({
      pages: [{
        pageIndex: 0,
        text: "第一段正文！\n第二段正文。",
        readable: true,
        warnings: [],
        blocks: [{ text: "整页块", x: -0.01, y: 0.02, width: 1.02, height: 0.99 }],
      }],
      paragraphs: [
        paragraph(0, "“第一段正文！”", {
          segments: [{ pageIndex: 0, text: "第一段正文", x: 0.04, y: 0.12, width: 0.98, height: 0.21 }],
        }),
        paragraph(1, "第二段正文。", {
          segments: [{ pageIndex: 0, text: "第二段正文。", x: 0.04, y: 0.315, width: 0.97, height: 0.24 }],
        }),
      ],
    });

    const result = await harness.adapter.recognize({
      imageUrls: ["data:image/jpeg;base64,page-0"],
    });

    expect(result.paragraphs).toHaveLength(2);
    expect(result.paragraphs[0].segments[0].x + result.paragraphs[0].segments[0].width).toBeLessThanOrEqual(1);
    expect(result.paragraphs[0].segments[0].y + result.paragraphs[0].segments[0].height)
      .toBeLessThan(result.paragraphs[1].segments[0].y);
    expect(harness.create).toHaveBeenCalledTimes(1);
  });

  it("retries once with max_tokens and repair hint when first vision output is truncated or structurally invalid", async () => {
    const valid = validSinglePageResponse();
    const create = vi.fn()
      .mockResolvedValueOnce({
        choices: [{ message: { content: "{\"pages\":[{\"pageIndex\":0" }, finish_reason: "length" }],
      })
      .mockResolvedValueOnce({
        choices: [{ message: { content: JSON.stringify(valid) }, finish_reason: "stop" }],
      });
    const factory: OpenAIClientFactory = () => ({ chat: { completions: { create } } });
    const settings = {
      getRuntimeConfig: vi.fn(async () => ({
        baseUrl: "https://vision.example/v1",
        model: "vision-model",
        apiKey: "vision-secret",
      })),
    };
    const adapter = new VisionOcrAdapter(settings, { clientFactory: factory });

    const recognized = await adapter.recognize({ imageUrls: ["data:image/jpeg;base64,page-0"] });
    expect(recognized).toEqual(valid);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).toMatchObject({ max_tokens: 8192 });
  });

  it("omits OpenAI image_url detail field and uses higher retry token cap on Gemini endpoints", async () => {
    const valid = validSinglePageResponse();
    const create = vi.fn()
      .mockResolvedValueOnce({
        choices: [{ message: { content: "{\"pages\":[{\"pageIndex\":0" }, finish_reason: "length" }],
      })
      .mockResolvedValueOnce({
        choices: [{ message: { content: JSON.stringify(valid) }, finish_reason: "stop" }],
      });
    const factory: OpenAIClientFactory = () => ({ chat: { completions: { create } } });
    const settings = {
      getRuntimeConfig: vi.fn(async () => ({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-3.8-flash",
        apiKey: "gemini-secret",
      })),
    };
    const adapter = new VisionOcrAdapter(settings, { clientFactory: factory });

    const recognized = await adapter.recognize({ imageUrls: ["data:image/jpeg;base64,page-0"] });
    expect(recognized).toEqual(valid);
    expect(JSON.stringify(create.mock.calls[0][0])).not.toContain("\"detail\"");
    expect(create.mock.calls[0][0]).toMatchObject({ max_tokens: 32768, reasoning_effort: "low" });
    expect(create.mock.calls[1][0]).toMatchObject({ max_tokens: 32768 });
  });

  it("falls back cleanly on first call when an older provider rejects reasoning_effort or max_tokens with HTTP 400", async () => {
    const valid = validSinglePageResponse();
    const { AiAdapterError } = await import("./openai-review-adapter");
    const create = vi.fn()
      .mockRejectedValueOnce(new AiAdapterError("AI_REQUEST_FAILED", "reasoning_effort unsupported", 502, 400))
      .mockResolvedValueOnce({
        choices: [{ message: { content: JSON.stringify(valid) }, finish_reason: "stop" }],
      });
    const factory: OpenAIClientFactory = () => ({ chat: { completions: { create } } });
    const settings = {
      getRuntimeConfig: vi.fn(async () => ({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-2.0-flash",
        apiKey: "gemini-secret",
      })),
    };
    const adapter = new VisionOcrAdapter(settings, { clientFactory: factory });
    await expect(adapter.recognize({ imageUrls: ["data:image/jpeg;base64,page-0"] })).resolves.toEqual(valid);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0]).not.toHaveProperty("reasoning_effort");
  });
});
