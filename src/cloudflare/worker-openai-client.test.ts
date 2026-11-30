import { describe, expect, it, vi } from "vitest";

import { createWorkerOpenAIClient } from "./worker-openai-client";

describe("createWorkerOpenAIClient", () => {
  it("只发送 OpenAI 兼容网关所需的认证与 JSON 请求头", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "{}" } }],
    }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({ apiKey: "server-key", baseURL: "http://gateway.test/v1", timeout: 1, maxRetries: 1 });
    await expect(client.chat.completions.create({ model: "vision-model", messages: [] })).resolves.toEqual({
      choices: [{ message: { content: "{}" } }],
    });

    expect(fetchMock).toHaveBeenCalledWith("http://gateway.test/v1/chat/completions", expect.objectContaining({
      method: "POST",
      headers: { authorization: "Bearer server-key", "content-type": "application/json" },
    }));
    vi.unstubAllGlobals();
  });

  it("为 MiMo Chat Completions 同时带上官方 api-key 认证头", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "{}" } }],
    }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({ apiKey: "mimo-key", baseURL: "https://api.xiaomimimo.com/v1", timeout: 1, maxRetries: 1 });
    await client.chat.completions.create({ model: "mimo-v2.5", messages: [] });

    expect(fetchMock).toHaveBeenCalledWith("https://api.xiaomimimo.com/v1/chat/completions", expect.objectContaining({
      headers: {
        authorization: "Bearer mimo-key",
        "content-type": "application/json",
        "api-key": "mimo-key",
      },
    }));
    vi.unstubAllGlobals();
  });

  it("失败响应带上状态、错误码和上游说明，供批改任务展示原因", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: { message: "Unknown model grok-4.7", type: "invalid_request_error" },
    }), { status: 400, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({ apiKey: "server-key", baseURL: "https://api.x.ai/v1", timeout: 900_000, maxRetries: 1 });
    await expect(client.chat.completions.create({ model: "grok-4.7", messages: [] })).rejects.toMatchObject({
      message: "AI upstream request failed",
      status: 400,
      code: "invalid_request_error",
      error: { message: "Unknown model grok-4.7" },
    });
    vi.unstubAllGlobals();
  });

  it("交给适配器之前去掉上游说明里的密钥", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      error: { message: "bad Bearer sk-abcdefghijklmnop xai-SecretKey123456", code: "invalid_request_error" },
    }), { status: 401, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({ apiKey: "server-key", baseURL: "https://api.x.ai/v1", timeout: 900_000, maxRetries: 1 });
    const error = await client.chat.completions.create({ model: "grok-4.7", messages: [] }).then(() => {
      throw new Error("expected upstream failure");
    }, (reason: unknown) => reason) as { error?: { message?: string } };
    expect(error.error?.message).toContain("[密钥]");
    expect(error.error?.message).not.toContain("sk-abcdefghijklmnop");
    expect(error.error?.message).not.toContain("xai-SecretKey123456");
    vi.unstubAllGlobals();
  });

  it("把客户端超时时间传给上游 fetch", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({
      choices: [{ message: { content: "{}" } }],
    }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({ apiKey: "server-key", baseURL: "https://gateway.test/v1", timeout: 180_000, maxRetries: 1 });
    await client.chat.completions.create({ model: "content-model", messages: [] });

    const init = fetchMock.mock.calls[0][1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    vi.unstubAllGlobals();
  });

  it("遇到 429 或 503 临时故障时按 maxRetries 自动重试，400 参数错误不重试", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "0" },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: "{\"ok\":true}" } }],
      }), { headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({ apiKey: "server-key", baseURL: "https://gateway.test/v1", timeout: 10, maxRetries: 1 });
    await expect(client.chat.completions.create({ model: "content-model", messages: [] })).resolves.toEqual({
      choices: [{ message: { content: "{\"ok\":true}" } }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockClear();
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ error: { message: "bad request" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    }));
    await expect(client.chat.completions.create({ model: "content-model", messages: [] })).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it("解析 Gemini OpenAI 兼容端点返回的数组包裹错误对象并脱敏 AIza 密钥", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify([{
      error: {
        code: 403,
        message: "API key AIzaSyD1234567890abcdefghijklmno_pqrstuv lacks permission",
        status: "PERMISSION_DENIED",
      },
    }]), { status: 403, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({
      apiKey: "gemini-key",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      timeout: 240_000,
      maxRetries: 0,
    });
    await expect(client.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).rejects.toMatchObject({
      status: 403,
      code: "PERMISSION_DENIED",
      error: { message: "API key [密钥] lacks permission" },
    });

    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify([{
      error: {
        code: "AIzaSyD1234567890abcdefghijklmno_pqrstuv",
        message: "Invalid credential custom-unprefixed-secret-value",
      },
    }]), { status: 401, headers: { "content-type": "application/json" } }));
    const customClient = createWorkerOpenAIClient({
      apiKey: "custom-unprefixed-secret-value",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      timeout: 240_000,
      maxRetries: 0,
    });
    await expect(customClient.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).rejects.toMatchObject({
      status: 401,
      code: undefined,
      error: { message: "Invalid credential [密钥]" },
    });

    fetchMock.mockResolvedValueOnce(new Response("x".repeat(80_000), {
      status: 502,
      headers: { "content-type": "text/html" },
    }));
    await expect(customClient.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).rejects.toMatchObject({
      status: 502,
      code: undefined,
    });
    vi.unstubAllGlobals();
  });

  it("默认启用 SSE 流式请求防止 Cloudflare 524 首包超时，正确拼接跨包多字节中文与 finish_reason", async () => {
    const encoder = new TextEncoder();
    const rawSse = [
      ": keep-alive\r\n\r\n",
      "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\"}}]}\n\n",
      "data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"msg\\\":\\\"春风又绿江南岸\"}}]}\n\n",
      "data: {\"choices\":[{\"delta\":{\"content\":\"，明月何时照我还\\\"}\"},\"finish_reason\":\"stop\"}]}\n\n",
      "data: {\"choices\":[],\"usage\":{\"total_tokens\":42}}\n\n",
      "data: [DONE]\n\n",
    ].join("");
    const fullBytes = encoder.encode(rawSse);
    // 故意在中文 UTF-8 多字节中间切包，验证增量解码不产生乱码替换符
    const splitPoint = rawSse.indexOf("春风") + 8;
    const chunks = [fullBytes.slice(0, splitPoint), fullBytes.slice(splitPoint, splitPoint + 5), fullBytes.slice(splitPoint + 5)];
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({
      apiKey: "gemini-key",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      timeout: 240_000,
      maxRetries: 1,
    });
    const result = await client.chat.completions.create({ model: "gemini-4-carbon", messages: [] });
    expect(result).toEqual({
      choices: [{
        message: { content: "{\"msg\":\"春风又绿江南岸，明月何时照我还\"}" },
        finish_reason: "stop",
      }],
    });
    const sentBody = JSON.parse((fetchMock.mock.calls[0]?.[1] as RequestInit).body as string) as { stream?: boolean };
    expect(sentBody.stream).toBe(true);
    vi.unstubAllGlobals();
  });

  it("遇到 HTTP 524 或 SSE 半截断流按 maxRetries 自动重试，网关不支持 stream 时自动回退非流式", async () => {
    const encoder = new TextEncoder();
    const okSse = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"ok\\\":1}\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } });

    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("A timeout occurred", { status: 524, headers: { "content-type": "text/plain" } }))
      .mockResolvedValueOnce(okSse());
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({ apiKey: "gemini-key", baseURL: "https://generativelanguage.googleapis.com/v1beta/openai", timeout: 10, maxRetries: 1 });
    await expect(client.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).resolves.toMatchObject({
      choices: [{ message: { content: "{\"ok\":1}" }, finish_reason: "stop" }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 半截断流（无 finish_reason 且无 [DONE]）自动重试恢复
    fetchMock.mockClear();
    fetchMock
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"half\"}}]}\n\n"));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }))
      .mockResolvedValueOnce(okSse());
    await expect(client.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).resolves.toMatchObject({
      choices: [{ message: { content: "{\"ok\":1}" } }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 上游明确报 stream 参数不支持时自动回退为非流式 JSON 请求
    fetchMock.mockClear();
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({
        error: { message: "Unsupported parameter: stream is not allowed for this model" },
      }), { status: 400, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: "{\"fallback\":true}" } }],
      }), { status: 200, headers: { "content-type": "application/json" } }));
    await expect(client.chat.completions.create({ model: "legacy-model", messages: [] })).resolves.toEqual({
      choices: [{ message: { content: "{\"fallback\":true}" } }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = JSON.parse((fetchMock.mock.calls[1]?.[1] as RequestInit).body as string) as Record<string, unknown>;
    expect(secondBody).not.toHaveProperty("stream");

    // SSE 流内返回 Gemini 错误对象时正确解包、脱敏，并对可重试状态码重试
    fetchMock.mockClear();
    fetchMock
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: [{\"error\":{\"code\":503,\"message\":\"Temporarily overloaded\",\"status\":\"UNAVAILABLE\"}}]\n\n"));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }))
      .mockResolvedValueOnce(okSse());
    await expect(client.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).resolves.toMatchObject({
      choices: [{ message: { content: "{\"ok\":1}" } }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("data: [{\"error\":{\"code\":403,\"message\":\"Denied AIzaSyD1234567890abcdefghijklmno_pqrstuv\",\"status\":\"PERMISSION_DENIED\"}}]\n\n"));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    await expect(client.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).rejects.toMatchObject({
      status: 403,
      code: "PERMISSION_DENIED",
      error: { message: "Denied [密钥]" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // JSON 事件中途断流（EOF 时尚未闭合 JSON）归为临时断流并按 maxRetries 自动重试恢复
    fetchMock.mockClear();
    fetchMock
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"{\\\"cut_mid_json"));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }))
      .mockResolvedValueOnce(okSse());
    await expect(client.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).resolves.toMatchObject({
      choices: [{ message: { content: "{\"ok\":1}" } }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // 超长无换行 SSE 数据受缓冲区上限保护，立即中止且不重试
    fetchMock.mockClear();
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${"x".repeat(600_000)}`));
        controller.close();
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    await expect(client.chat.completions.create({ model: "gemini-4-carbon", messages: [] })).rejects.toMatchObject({
      code: "invalid_response",
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
