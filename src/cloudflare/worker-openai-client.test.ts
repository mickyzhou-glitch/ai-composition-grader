import { describe, expect, it, vi } from "vitest";

import { createQueueOpenAIClient, createWorkerOpenAIClient } from "./worker-openai-client";

describe("队列直连 DeepSeek Flash 的响应开销", () => {
  const options = { apiKey: "test", baseURL: "https://api.deepseek.com/v1", timeout: 180_000, maxRetries: 1 };
  const input = { model: "deepseek-flash", response_format: { type: "json_object" }, messages: [] };

  it("识图和内容批改均只读一份带保活空行的 JSON，保留截断标记和原始请求", async () => {
    const content = JSON.stringify({ text: "合成样本".repeat(2048) });
    const result = { choices: [{ message: { content }, finish_reason: "length" }] };
    const fetchMock = vi.fn<typeof fetch>(async () => new Response("\n\n" + JSON.stringify(result)));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = createQueueOpenAIClient(options);
      for (const part of [
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AA==" } },
        { type: "text", text: "合成样本" },
      ]) {
        const request = { ...input, messages: [{ role: "user", content: [part] }] };
        await expect(client.chat.completions.create(request)).resolves.toEqual(result);
        expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({ ...request, stream: false });
        expect(request).not.toHaveProperty("stream");
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function broken(error: Error, status = 200) {
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('{"choices":')); },
      pull(controller) { controller.error(error); },
    }), { status, headers: { "retry-after": "0" } });
  }

  it("2xx 读到一半断连共用原信号与重试次数", async () => {
    const upstream = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(broken(new Error("network")))
      .mockResolvedValueOnce(Response.json({ choices: [] }))
      .mockImplementation(async () => broken(new TypeError("network")));
    try {
      const client = createQueueOpenAIClient(options);
      await expect(client.chat.completions.create(input)).resolves.toEqual({ choices: [] });
      expect(upstream.mock.calls[0][1]?.signal).toBe(upstream.mock.calls[1][1]?.signal);
      await expect(client.chat.completions.create(input)).rejects.toMatchObject({ code: "stream_incomplete" });
      expect(upstream).toHaveBeenCalledTimes(4);
    } finally {
      upstream.mockRestore();
    }
  });

  it("断流不能跨越总截止时间", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      now.mockReturnValue(200);
      return broken(new Error("network"));
    });
    try {
      await expect(createQueueOpenAIClient({ ...options, deadlineMs: 200 }).chat.completions.create(input))
        .rejects.toMatchObject({ name: "TimeoutError" });
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      upstream.mockRestore();
      now.mockRestore();
    }
  });

  it.each([
    [() => new Response("{"), { code: "invalid_response" }],
    [() => broken(new DOMException("stop", "AbortError")), { name: "AbortError" }],
    [() => broken(new DOMException("stop", "TimeoutError")), { name: "TimeoutError" }],
    [() => broken(new TypeError("network"), 403), { status: 403 }],
  ] as const)("无效 JSON、取消、超时、非 2xx 断流不重试 %#", async (response, error) => {
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => response());
    try {
      await expect(createQueueOpenAIClient(options).chat.completions.create(input)).rejects.toMatchObject(error);
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      upstream.mockRestore();
    }
  });

  it("读取前已经锁定的响应不是断流，不消耗重试", async () => {
    const response = Response.json({ choices: [] });
    const reader = response.body!.getReader();
    const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(response);
    try {
      await expect(createQueueOpenAIClient(options).chat.completions.create(input)).rejects.toBeInstanceOf(TypeError);
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      reader.releaseLock();
      upstream.mockRestore();
    }
  });

  it("失去任务所有权后即使连接抛出网络异常也不重发", async () => {
    const ownership = new AbortController();
    const upstream = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      ownership.abort();
      return broken(new TypeError("network"));
    });
    try {
      const client = createQueueOpenAIClient(options, ownership.signal);
      await expect(client.chat.completions.create(input)).rejects.toMatchObject({ name: "AbortError" });
      expect(upstream.mock.calls[0][1]?.signal?.aborted).toBe(true);
      expect(upstream).toHaveBeenCalledOnce();
    } finally {
      upstream.mockRestore();
    }
  });

  it("遇 524 只在原重试额度和同一截止时间内切回 SSE，不能再触发 400 降级", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status: 524, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(Response.json({ error: { message: "stream unsupported" } }, { status: 400 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = createQueueOpenAIClient({ ...options, deadlineMs: Date.now() + 10_000 });
      await expect(client.chat.completions.create(input)).rejects.toMatchObject({ status: 400 });
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).stream)).toEqual([false, true]);
      expect(fetchMock.mock.calls[0][1]?.signal).toBe(fetchMock.mock.calls[1][1]?.signal);
      expect(warn.mock.calls).toEqual([[JSON.stringify({ event: "analysis_flash_sse_fallback", status: 524, retry: 1 })]]);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("拒绝过大的完整 JSON 且不额外请求，重试额度为零时 524 也不会重发", async () => {
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ choices: [], padding: " ".repeat(2 * 1024 * 1024) }))
      .mockResolvedValueOnce(new Response("", { status: 524 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(createQueueOpenAIClient(options).chat.completions.create(input))
        .rejects.toMatchObject({ code: "invalid_response" });
      await expect(createQueueOpenAIClient({ ...options, maxRetries: 0 }).chat.completions.create(input))
        .rejects.toMatchObject({ status: 524 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("兼容网关、其他模型、交互请求和显式流式设置保持原协议", async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ choices: [] }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      await createQueueOpenAIClient({ ...options, baseURL: "https://api.deepseek.com.example.test" }).chat.completions.create(input);
      await createQueueOpenAIClient(options).chat.completions.create({ ...input, model: "other" });
      await createWorkerOpenAIClient(options).chat.completions.create(input);
      await createQueueOpenAIClient(options).chat.completions.create({ ...input, stream: true });
      await createQueueOpenAIClient(options).chat.completions.create({ ...input, stream: false });
      expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).stream)).toEqual([true, true, true, true, false]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("createWorkerOpenAIClient", () => {
  it("HTTP 重试共用一次超时，下一次调用只取剩余任务预算", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetchMock = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      now.mockReturnValue(180_000);
      return new Response("", { status: 503, headers: { "retry-after": "0" } });
    }).mockImplementation(async () => Response.json({ choices: [] }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = createWorkerOpenAIClient({
        apiKey: "test", baseURL: "https://gateway.test/v1", timeout: 180_000, deadlineMs: 182_000, maxRetries: 1,
      });
      await client.chat.completions.create({});
      expect(fetchMock.mock.calls[0][1]?.signal).toBe(fetchMock.mock.calls[1][1]?.signal);
      await client.chat.completions.create({});
      expect(timeout.mock.calls).toEqual([[180_000], [2_000]]);
      now.mockReturnValue(182_000);
      await expect(client.chat.completions.create({})).rejects.toMatchObject({ name: "TimeoutError" });
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      timeout.mockRestore();
      now.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("临近截止返回 503 或首次 524 后重试超时时保留上游状态码，无上游错误耗尽预算时才抛 TimeoutError", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const fetchMock = vi.fn<typeof fetch>()
      // ① 临近截止返回 503：剩余 200ms 不足默认 500ms 退避，必须抛回保留 503 的上游错误而非 TimeoutError
      .mockImplementationOnce(async () => {
        now.mockReturnValue(180_800);
        return new Response(JSON.stringify({
          error: { message: "Service temporarily overloaded", code: "overloaded" },
        }), { status: 503, headers: { "content-type": "application/json" } });
      })
      // ② 首次返回 524（仍有预算进入重试），但第二次请求命中截止时间抛出 TimeoutError -> 保留 524 供队列自动重试
      .mockImplementationOnce(async () => {
        now.mockReturnValue(100_000);
        return new Response("A timeout occurred", {
          status: 524,
          headers: { "content-type": "text/plain", "retry-after": "0" },
        });
      })
      .mockImplementationOnce(async () => {
        now.mockReturnValue(181_000);
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      })
      // ③-a 首次请求本身超时且无更早可重试上游错误时，仍抛 TimeoutError
      .mockImplementationOnce(async () => {
        now.mockReturnValue(181_000);
        throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
      });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = createWorkerOpenAIClient({
        apiKey: "test",
        baseURL: "https://gateway.test/v1",
        timeout: 180_000,
        deadlineMs: 200_000,
        maxRetries: 1,
      });

      await expect(client.chat.completions.create({})).rejects.toMatchObject({
        message: "AI upstream request failed",
        status: 503,
        code: "overloaded",
        error: { message: "Service temporarily overloaded" },
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000);
      await expect(client.chat.completions.create({})).rejects.toMatchObject({
        message: "AI upstream request failed",
        status: 524,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // ③ 无更早可重试上游错误时：请求本身超时或预算已耗尽均抛 TimeoutError
      now.mockReturnValue(1_000);
      await expect(client.chat.completions.create({})).rejects.toMatchObject({
        name: "TimeoutError",
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);

      now.mockReturnValue(200_000);
      await expect(client.chat.completions.create({})).rejects.toMatchObject({
        name: "TimeoutError",
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      now.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("无 HTTP 状态的网络错或 SSE 断流在退避越界截止时稳定抛出 TimeoutError，不误保留无状态错误", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>()
      // ① 剩余 501ms 时遇到 TypeError，进入 500ms 退避，唤醒时越过截止时间 -> 命中退避后截止退出点，必须抛 TimeoutError
      .mockImplementationOnce(async () => {
        vi.setSystemTime(180_499);
        setTimeout(() => vi.setSystemTime(181_001), 499);
        throw new TypeError("network reset");
      })
      // ② 剩余 400ms 不足 500ms 退避时遇到 TypeError -> 命中退避前截止退出点，直接抛 TimeoutError
      .mockImplementationOnce(async () => {
        vi.setSystemTime(180_600);
        throw new TypeError("socket hang up");
      })
      // ③ SSE 读取阶段遇到无 HTTP 状态网络断流，退避前越界截止 -> 必须抛 TimeoutError
      .mockImplementationOnce(async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          vi.setSystemTime(180_700);
          controller.error(new TypeError("stream connection reset"));
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }))
      // ④ SSE 读取阶段遇到半截断流（TransientStreamError，无 HTTP 状态），剩余 501ms 退避唤醒后越界 -> 必须抛 TimeoutError
      .mockImplementationOnce(async () => {
        const encoder = new TextEncoder();
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            vi.setSystemTime(180_499);
            setTimeout(() => vi.setSystemTime(181_001), 499);
            controller.enqueue(encoder.encode("data: {\"choices\":[{\"delta\":{\"content\":\"half\"}}]}\n\n"));
            controller.close();
          },
        }), { status: 200, headers: { "content-type": "text/event-stream" } });
      });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const client = createWorkerOpenAIClient({
        apiKey: "test",
        baseURL: "https://gateway.test/v1",
        timeout: 180_000,
        deadlineMs: 181_000,
        maxRetries: 1,
      });

      vi.setSystemTime(1_000);
      const pendingNetwork = client.chat.completions.create({}).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(500);
      await expect(pendingNetwork).resolves.toMatchObject({ name: "TimeoutError" });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      vi.setSystemTime(1_000);
      await expect(client.chat.completions.create({})).rejects.toMatchObject({ name: "TimeoutError" });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      vi.setSystemTime(1_000);
      await expect(client.chat.completions.create({ model: "m", messages: [] })).rejects.toMatchObject({
        name: "TimeoutError",
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);

      vi.setSystemTime(1_000);
      const pendingStream = client.chat.completions.create({ model: "m", messages: [] }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(500);
      await expect(pendingStream).resolves.toMatchObject({ name: "TimeoutError" });
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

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

  it("对 Gemini 真实消息请求自动走原生 streamGenerateContent?alt=sse 并开启 includeThoughts 心跳防 524，过滤 thought 分片只返回纯正文", async () => {
    const encoder = new TextEncoder();
    const geminiSse = [
      "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"先逐段审视原文结构与字数……\",\"thought\":true,\"thoughtSignature\":\"sig-1\"}]},\"finishReason\":\"FINISH_REASON_UNSPECIFIED\"}]}\n\n",
      "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"再核对第3段详写动作细节……\",\"thought\":true}]}}]}\n\n",
      "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"{\\\"report\\\":{\\\"grade\\\":\\\"A\\\"\" }]} }]}\n\n",
      "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"}} \"}]},\"finishReason\":\"STOP\"}]}\n\n",
    ].join("");
    const fetchMock = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(geminiSse));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8" } }))
      // 第二次测试：MAX_TOKENS 映射为 finish_reason: "length"
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"思考中\",\"thought\":true}]},\"finishReason\":\"MAX_TOKENS\"}]}\n\n",
          ));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }))
      // 第三次测试：旧模型不支持 thinkingLevel（自然语言空格格式）-> 自动回退仅保留 includeThoughts -> 再不支持 thinkingConfig -> 回退不带 thinkingConfig
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        error: { code: 400, message: "Thinking level MEDIUM is not supported for this model", status: "INVALID_ARGUMENT" },
      }]), { status: 400, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(JSON.stringify([{
        error: { code: 400, message: "Thinking is not supported for this model", status: "INVALID_ARGUMENT" },
      }]), { status: 400, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(
            "data: {\"candidates\":[{\"content\":{\"role\":\"model\",\"parts\":[{\"text\":\"{\\\"legacy\\\":true}\"}]},\"finishReason\":\"STOP\"}]}\n\n",
          ));
          controller.close();
        },
      }), { status: 200, headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetchMock);

    const client = createWorkerOpenAIClient({
      apiKey: "gemini-native-key",
      baseURL: "https://generativelanguage.googleapis.com/v1beta/openai",
      timeout: 300_000,
      maxRetries: 0,
    });

    const result = await client.chat.completions.create({
      model: "gemini-4-carbon",
      max_tokens: 32768,
      reasoning_effort: "medium",
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "你是语文老师。" },
        {
          role: "user",
          content: [
            { type: "text", text: "请识别并批改：" },
            { type: "image_url", image_url: { url: "data:image/jpg;base64,eA==" } },
          ],
        },
        { role: "user", content: "补充要求：注意分段。" },
      ],
    });

    expect(result).toEqual({
      choices: [{
        message: { content: "{\"report\":{\"grade\":\"A\"}} " },
        finish_reason: "stop",
      }],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse",
    );
    const firstInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect(firstInit.headers).toEqual({
      "x-goog-api-key": "gemini-native-key",
      "content-type": "application/json",
    });
    const firstPayload = JSON.parse(firstInit.body as string) as Record<string, unknown>;
    expect(firstPayload).toEqual({
      systemInstruction: { parts: [{ text: "你是语文老师。" }] },
      // 连续两条 user 消息自动合并进同一 user turn 的 parts，避免 Gemini 角色交替校验报错
      contents: [{
        role: "user",
        parts: [
          { text: "请识别并批改：" },
          { inlineData: { mimeType: "image/jpeg", data: "eA==" } },
          { text: "补充要求：注意分段。" },
        ],
      }],
      generationConfig: {
        maxOutputTokens: 32768,
        responseMimeType: "application/json",
        thinkingConfig: {
          includeThoughts: true,
          thinkingLevel: "medium",
        },
      },
    });

    const truncated = await client.chat.completions.create({
      model: "gemini-4-carbon",
      messages: [{ role: "user", content: "长文" }],
    });
    expect(truncated).toEqual({
      choices: [{ message: { content: "" }, finish_reason: "length" }],
    });

    const legacy = await client.chat.completions.create({
      model: "gemini-2.0-flash",
      reasoning_effort: "medium",
      messages: [{ role: "user", content: "你好" }],
    });
    expect(legacy).toEqual({
      choices: [{ message: { content: "{\"legacy\":true}" }, finish_reason: "stop" }],
    });
    const thoughtsOnlyPayload = JSON.parse((fetchMock.mock.calls[3]?.[1] as RequestInit).body as string) as {
      generationConfig?: { thinkingConfig?: unknown };
    };
    expect(thoughtsOnlyPayload.generationConfig?.thinkingConfig).toEqual({ includeThoughts: true });
    const noThinkingPayload = JSON.parse((fetchMock.mock.calls[4]?.[1] as RequestInit).body as string) as {
      generationConfig?: { thinkingConfig?: unknown };
    };
    expect(noThinkingPayload.generationConfig).toBeUndefined();
    vi.unstubAllGlobals();
  });
});
