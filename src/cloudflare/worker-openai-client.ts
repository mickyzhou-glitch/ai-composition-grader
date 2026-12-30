import { isGeminiBaseUrl, isSafeProviderErrorCode, redactAiSecrets } from "../ai/ai-client-options";
import type { OpenAIClientFactory, OpenAIClientOptions, OpenAICompatibleClient } from "../ai/openai-review-adapter";
import { aiRequestHeaders } from "./ai-request-headers";

function unwrapErrorEntry(payload: unknown): unknown {
  return Array.isArray(payload) ? payload[0] : payload;
}

export function safeProviderCode(payload: unknown, literalSecret?: string): string | undefined {
  const root = unwrapErrorEntry(payload);
  const error = typeof root === "object" && root !== null && "error" in root ? root.error : root;
  if (typeof error !== "object" || error === null) return undefined;
  const value = "code" in error && typeof error.code === "string"
    ? error.code
    : "type" in error && typeof error.type === "string"
      ? error.type
      : "status" in error && typeof error.status === "string"
        ? error.status
        : undefined;
  return isSafeProviderErrorCode(value, literalSecret) ? value : undefined;
}

const MAX_ERROR_BODY_BYTES = 65_536;

export async function readBoundedJson(response: Response, maxBytes = MAX_ERROR_BODY_BYTES): Promise<unknown> {
  if (!response.body) return undefined;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (error) {
      // Error payloads are best-effort: never mask the actual HTTP status.
      if (!response.ok) return undefined;
      if (isAbortOrTimeoutError(error)) throw error;
      throw new TransientStreamError("AI upstream JSON stream interrupted");
    }
    if (chunk.done) break;
    total += chunk.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(chunk.value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(merged));
  } catch {
    return undefined;
  }
}

async function responsePayload(response: Response): Promise<unknown> {
  if (!response.ok) return readBoundedJson(response);
  try { return await response.json(); } catch { return undefined; }
}

const UPSTREAM_DETAIL_LIMIT = 500;

export function upstreamErrorDetail(
  payload: unknown,
  limit = UPSTREAM_DETAIL_LIMIT,
  literalSecret?: string,
): string | undefined {
  const root = unwrapErrorEntry(payload);
  if (typeof root !== "object" || root === null) return undefined;
  const body = root as { error?: unknown; message?: unknown };
  const nested = body.error;
  const detail = typeof nested === "string"
    ? nested
    : typeof nested === "object" && nested !== null && "message" in nested && typeof nested.message === "string"
      ? nested.message
      : typeof body.message === "string"
        ? body.message
        : "";
  const compact = redactAiSecrets(detail, literalSecret).replace(/\s+/gu, " ").trim();
  if (!compact) return undefined;
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact;
}

const RETRYABLE_UPSTREAM_STATUSES = new Set([429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 3_000;
const MAX_STREAM_CONTENT_CHARS = 2_000_000;
const MAX_FLASH_JSON_BYTES = 2 * 1024 * 1024;
const MAX_SSE_BUFFER_CHARS = 524_288;
const MAX_SSE_EVENT_LINES = 64;

class TransientStreamError extends Error {
  readonly code = "stream_incomplete";

  constructor(message: string) {
    super(message);
    this.name = "TransientStreamError";
  }
}

function retryDelayMs(response: Response | null, attempt: number, timeoutMs: number): number {
  if (timeoutMs <= 20) return 0;
  const header = response?.headers.get("retry-after")?.trim();
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_DELAY_MS, Math.round(seconds * 1_000));
    }
  }
  return Math.min(MAX_RETRY_DELAY_MS, DEFAULT_RETRY_DELAY_MS * (attempt + 1));
}

function isAbortOrTimeoutError(error: unknown): boolean {
  return !!error && typeof error === "object" && "name" in error
    && (error.name === "TimeoutError" || error.name === "AbortError");
}

function isTransientFetchFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError" || error.name === "TimeoutError") return false;
  return error instanceof TypeError || error instanceof TransientStreamError;
}

function isStreamUnsupportedError(payload: unknown): boolean {
  const detail = upstreamErrorDetail(payload, 300) ?? "";
  return /\bstream(?:ing)?\b/iu.test(detail);
}

type GeminiThinkingMode = "full" | "thoughts_only" | "none";

interface GeminiContentPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
}

function extractMessageText(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const parts: string[] = [];
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null) return null;
    const item = entry as { type?: unknown; text?: unknown };
    if (item.type !== "text" || typeof item.text !== "string") return null;
    parts.push(item.text);
  }
  return parts.join("\n");
}

function parseBase64ImageDataUrl(rawUrl: string): { mimeType: string; data: string } | null {
  const marker = ";base64,";
  const markerIdx = rawUrl.indexOf(marker);
  if (markerIdx <= 5 || !rawUrl.slice(0, 5).toLowerCase().startsWith("data:")) return null;
  const rawMime = rawUrl.slice(5, markerIdx).trim().toLowerCase();
  if (!/^image\/[a-z0-9.+-]+$/u.test(rawMime)) return null;
  const mimeType = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  const rawData = rawUrl.slice(markerIdx + marker.length);
  if (!rawData || /[^A-Za-z0-9+/=\s]/u.test(rawData)) return null;
  const data = rawData.replace(/\s+/gu, "");
  return data.length > 0 ? { mimeType, data } : null;
}

function convertGeminiMessageParts(content: unknown): GeminiContentPart[] | null {
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content)) return null;
  const parts: GeminiContentPart[] = [];
  for (const entry of content) {
    if (typeof entry !== "object" || entry === null) return null;
    const item = entry as { type?: unknown; text?: unknown; image_url?: { url?: unknown } };
    if (item.type === "text" && typeof item.text === "string") {
      parts.push({ text: item.text });
      continue;
    }
    if (item.type === "image_url" && typeof item.image_url?.url === "string") {
      const parsedImage = parseBase64ImageDataUrl(item.image_url.url);
      if (!parsedImage) return null;
      parts.push({ inlineData: parsedImage });
      continue;
    }
    return null;
  }
  return parts.length > 0 ? parts : null;
}

function buildGeminiNativeStreamSpec(
  baseURL: string,
  apiKey: string,
  requestObject: Record<string, unknown> | null,
  thinkingMode: GeminiThinkingMode,
): { url: string; headers: Record<string, string>; body: string } | null {
  if (!requestObject || !isGeminiBaseUrl(baseURL) || requestObject.stream === false) return null;
  if (typeof requestObject.model !== "string" || !requestObject.model.trim()) return null;
  if (!Array.isArray(requestObject.messages) || requestObject.messages.length === 0) return null;

  const systemTexts: string[] = [];
  const contents: Array<{ role: "user" | "model"; parts: GeminiContentPart[] }> = [];
  for (const rawMsg of requestObject.messages) {
    if (typeof rawMsg !== "object" || rawMsg === null) return null;
    const msg = rawMsg as { role?: unknown; content?: unknown };
    if (msg.role === "system" || msg.role === "developer") {
      const text = extractMessageText(msg.content);
      if (text === null) return null;
      if (text.trim().length > 0) systemTexts.push(text);
      continue;
    }
    if (msg.role === "user" || msg.role === "assistant") {
      const parts = convertGeminiMessageParts(msg.content);
      if (!parts) return null;
      const role: "user" | "model" = msg.role === "assistant" ? "model" : "user";
      const previous = contents.at(-1);
      if (previous && previous.role === role) {
        previous.parts.push(...parts);
      } else {
        contents.push({ role, parts });
      }
      continue;
    }
    return null;
  }
  if (contents.length === 0) return null;

  const parsedBase = new URL(baseURL);
  const apiVersion = (/^\/(v1alpha|v1beta|v1)(?:\/|$)/iu.exec(parsedBase.pathname)?.[1] ?? "v1beta").toLowerCase();
  const cleanModel = requestObject.model.trim().replace(/^models\//iu, "");
  if (!cleanModel) return null;
  const url = `${parsedBase.origin}/${apiVersion}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;

  const rawMaxTokens = requestObject.max_tokens ?? requestObject.max_completion_tokens;
  const maxOutputTokens = typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0
    ? Math.trunc(rawMaxTokens)
    : undefined;
  const responseFormat = typeof requestObject.response_format === "object" && requestObject.response_format !== null
    ? (requestObject.response_format as { type?: unknown }).type
    : undefined;
  const rawEffort = typeof requestObject.reasoning_effort === "string"
    ? requestObject.reasoning_effort.trim().toLowerCase()
    : "";
  const thinkingConfig = thinkingMode === "full"
    ? {
      includeThoughts: true,
      ...(rawEffort ? { thinkingLevel: rawEffort } : {}),
    }
    : thinkingMode === "thoughts_only"
      ? { includeThoughts: true }
      : undefined;

  const generationConfig: Record<string, unknown> = {
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(responseFormat === "json_object" ? { responseMimeType: "application/json" } : {}),
    ...(thinkingConfig ? { thinkingConfig } : {}),
  };

  const payload: Record<string, unknown> = {
    ...(systemTexts.length > 0 ? { systemInstruction: { parts: [{ text: systemTexts.join("\n\n") }] } } : {}),
    contents,
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  };

  return {
    url,
    headers: {
      "x-goog-api-key": apiKey,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  };
}

function normalizeGeminiFinishReason(raw: string): string {
  const upper = raw.toUpperCase();
  if (upper === "MAX_TOKENS") return "length";
  if (upper === "STOP") return "stop";
  return raw.toLowerCase();
}

function nextGeminiThinkingFallback(
  current: GeminiThinkingMode,
  payload: unknown,
): GeminiThinkingMode | null {
  if (current === "none") return null;
  const detail = upstreamErrorDetail(payload, 300) ?? "";
  if (/maxOutputTokens|max_tokens/iu.test(detail) && !/thinking|includeThoughts|include_thoughts/iu.test(detail)) {
    return null;
  }
  if (
    current === "full"
    && /thinkingLevel|thinking_level|thinking\s+level/iu.test(detail)
    && !/includeThoughts|include_thoughts|thinking is not supported/iu.test(detail)
  ) {
    return "thoughts_only";
  }
  if (/thinking|includeThoughts|include_thoughts/iu.test(detail)) {
    return "none";
  }
  return null;
}

async function readSseChatCompletion(
  response: Response,
  literalSecret?: string,
): Promise<{ choices: Array<{ message: { content: string | null }; finish_reason?: string | null }> }> {
  if (!response.body) {
    throw new TransientStreamError("AI upstream stream had no body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let lineBuffer = "";
  let eventDataLines: string[] = [];
  let eventDataChars = 0;
  const contentParts: string[] = [];
  let contentLength = 0;
  let finishReason: string | undefined;
  let sawChoice = false;
  let sawDone = false;

  const consumeEventData = (rawData: string, atEof = false): void => {
    const trimmed = rawData.trim();
    if (!trimmed) return;
    if (trimmed === "[DONE]") {
      sawDone = true;
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (atEof && !sawDone) {
        throw new TransientStreamError("AI upstream stream ended mid-event");
      }
      throw Object.assign(new Error("AI upstream response was invalid"), { code: "invalid_response" });
    }
    const unwrapped = unwrapErrorEntry(parsed);
    const unwrappedRecord = typeof unwrapped === "object" && unwrapped !== null
      ? (unwrapped as Record<string, unknown>)
      : null;
    const hasChoices = unwrappedRecord !== null
      && Array.isArray(unwrappedRecord.choices)
      && unwrappedRecord.choices.length > 0;
    if (unwrappedRecord && unwrappedRecord.error && !hasChoices) {
      const errRecord = typeof unwrappedRecord.error === "object" && unwrappedRecord.error !== null
        ? (unwrappedRecord.error as Record<string, unknown>)
        : null;
      const status = typeof errRecord?.code === "number" && errRecord.code >= 400 && errRecord.code < 600
        ? errRecord.code
        : undefined;
      const detail = upstreamErrorDetail(parsed, UPSTREAM_DETAIL_LIMIT, literalSecret);
      throw Object.assign(new Error("AI upstream request failed"), {
        ...(status !== undefined ? { status } : {}),
        code: safeProviderCode(parsed, literalSecret),
        ...(detail ? { error: { message: detail } } : {}),
      });
    }
    if (typeof parsed === "object" && parsed !== null && ("candidates" in parsed || "promptFeedback" in parsed)) {
      const gemini = parsed as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: unknown; thought?: unknown }> };
          finishReason?: unknown;
        }>;
        promptFeedback?: { blockReason?: unknown };
      };
      if (Array.isArray(gemini.candidates) && gemini.candidates.length > 0) {
        sawChoice = true;
        const candidate = gemini.candidates[0];
        const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
        for (const part of parts) {
          if (part && part.thought === true) continue;
          const piece = typeof part?.text === "string" ? part.text : "";
          if (piece.length > 0) {
            contentLength += piece.length;
            if (contentLength > MAX_STREAM_CONTENT_CHARS) {
              throw Object.assign(new Error("AI upstream response exceeded limit"), { code: "output_truncated" });
            }
            contentParts.push(piece);
          }
        }
        if (
          typeof candidate?.finishReason === "string"
          && candidate.finishReason.length > 0
          && candidate.finishReason.toUpperCase() !== "FINISH_REASON_UNSPECIFIED"
        ) {
          finishReason = normalizeGeminiFinishReason(candidate.finishReason);
        }
        return;
      }
      if (typeof gemini.promptFeedback?.blockReason === "string" && gemini.promptFeedback.blockReason.length > 0) {
        sawChoice = true;
        finishReason = "content_filter";
        return;
      }
    }
    if (typeof parsed !== "object" || parsed === null || !("choices" in parsed) || !Array.isArray(parsed.choices)) {
      return;
    }
    if (parsed.choices.length === 0) return;
    sawChoice = true;
    const first = parsed.choices[0] as {
      delta?: { content?: unknown };
      message?: { content?: unknown };
      finish_reason?: unknown;
    } | undefined;
    const piece = typeof first?.delta?.content === "string"
      ? first.delta.content
      : first?.delta === undefined && typeof first?.message?.content === "string"
        ? first.message.content
        : "";
    if (piece.length > 0) {
      contentLength += piece.length;
      if (contentLength > MAX_STREAM_CONTENT_CHARS) {
        throw Object.assign(new Error("AI upstream response exceeded limit"), { code: "output_truncated" });
      }
      contentParts.push(piece);
    }
    if (typeof first?.finish_reason === "string" && first.finish_reason.length > 0) {
      finishReason = first.finish_reason;
    }
  };

  const flushEvent = (atEof = false): void => {
    if (eventDataLines.length === 0) return;
    const joined = eventDataLines.join("\n");
    eventDataLines = [];
    eventDataChars = 0;
    consumeEventData(joined, atEof);
  };

  const canFlushStandaloneData = (): boolean => {
    if (eventDataLines.length === 0) return false;
    const joined = eventDataLines.join("\n").trim();
    if (joined === "[DONE]") return true;
    if (!joined.startsWith("{") && !joined.startsWith("[")) return false;
    try {
      JSON.parse(joined);
      return true;
    } catch {
      return false;
    }
  };

  const processLine = (rawLine: string, atEof = false): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      flushEvent(atEof);
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("data:")) {
      if (canFlushStandaloneData()) flushEvent(false);
      const afterColon = line.slice(5);
      const payloadLine = afterColon.startsWith(" ") ? afterColon.slice(1) : afterColon;
      eventDataChars += payloadLine.length;
      if (eventDataChars > MAX_SSE_BUFFER_CHARS || eventDataLines.length >= MAX_SSE_EVENT_LINES) {
        throw Object.assign(new Error("AI upstream response was invalid"), { code: "invalid_response" });
      }
      eventDataLines.push(payloadLine);
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        lineBuffer += decoder.decode();
        if (lineBuffer.length > MAX_SSE_BUFFER_CHARS) {
          throw Object.assign(new Error("AI upstream response was invalid"), { code: "invalid_response" });
        }
        if (lineBuffer.length > 0) {
          const remainingLines = lineBuffer.split("\n");
          lineBuffer = "";
          for (let idx = 0; idx < remainingLines.length; idx += 1) {
            processLine(remainingLines[idx]!, idx === remainingLines.length - 1);
          }
        }
        flushEvent(true);
        break;
      }
      if (!value || value.byteLength === 0) continue;
      lineBuffer += decoder.decode(value, { stream: true });
      let newlineIdx = lineBuffer.indexOf("\n");
      if (newlineIdx === -1 && lineBuffer.length > MAX_SSE_BUFFER_CHARS) {
        throw Object.assign(new Error("AI upstream response was invalid"), { code: "invalid_response" });
      }
      while (newlineIdx !== -1) {
        if (newlineIdx > MAX_SSE_BUFFER_CHARS) {
          throw Object.assign(new Error("AI upstream response was invalid"), { code: "invalid_response" });
        }
        const line = lineBuffer.slice(0, newlineIdx);
        lineBuffer = lineBuffer.slice(newlineIdx + 1);
        processLine(line, false);
        if (sawDone) break;
        newlineIdx = lineBuffer.indexOf("\n");
      }
      if (lineBuffer.length > MAX_SSE_BUFFER_CHARS) {
        throw Object.assign(new Error("AI upstream response was invalid"), { code: "invalid_response" });
      }
      if (sawDone) {
        eventDataLines = [];
        eventDataChars = 0;
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }

  if (!sawChoice || (!sawDone && !finishReason)) {
    throw new TransientStreamError("AI upstream stream ended prematurely");
  }
  return {
    choices: [{
      message: { content: contentParts.join("") },
      ...(finishReason !== undefined ? { finish_reason: finishReason } : {}),
    }],
  };
}

/**
 * Uses the same minimal HTTP contract as the successful connection test, while
 * requesting SSE streaming by default so long reasoning runs flush response
 * headers immediately instead of hitting Cloudflare's ~100-120s HTTP 524 wall.
 */
export const createWorkerOpenAIClient: OpenAIClientFactory = (options) => createClient(options, false);
export const createQueueOpenAIClient = (options: OpenAIClientOptions, ownership?: AbortSignal) =>
  createClient(options, true, ownership);

const createClient = (options: OpenAIClientOptions, queue: boolean, ownership?: AbortSignal): OpenAICompatibleClient => ({
  chat: {
    completions: {
      async create(input: unknown) {
        const openAiUrl = `${options.baseURL.replace(/\/+$/u, "")}/chat/completions`;
        const openAiHeaders = aiRequestHeaders(options.baseURL, options.apiKey);
        const requestObject = typeof input === "object" && input !== null && !Array.isArray(input)
          ? (input as Record<string, unknown>)
          : null;
        // 队列只消费最终结果。直连 Flash 的非流式接口用空行保活，可省去逐 token
        // 唤醒 Worker 和解析 SSE 的 CPU 开销。其他网关仍依赖 SSE 防止 524。
        const flashJson = queue && requestObject?.model === "deepseek-flash"
          && requestObject.stream === undefined
          && new URL(options.baseURL).origin === "https://api.deepseek.com";
        let useStream = !flashJson && requestObject !== null && requestObject.stream === undefined;
        let geminiThinkingMode: GeminiThinkingMode = "full";
        const maxRetries = Math.max(0, Math.trunc(options.maxRetries ?? 0));

        // 所有 HTTP 重试、流式降级与退避共用本次调用的截止时间。
        const start = Date.now();
        const end = Math.min(start + options.timeout, options.deadlineMs ?? Infinity);
        const expired = () => ownership?.aborted
          ? new DOMException("Analysis no longer owned", "AbortError")
          : new DOMException("AI request deadline exceeded", "TimeoutError");
        if (end <= start) throw expired();
        const timeout = AbortSignal.timeout(end - start);
        const signal = ownership ? AbortSignal.any([ownership, timeout]) : timeout;
        let lastRetryableUpstreamError: unknown;
        const isRetryableUpstreamStatusError = (error: unknown): boolean => {
          if (!error || typeof error !== "object") return false;
          const status = "status" in error ? (error as { status?: unknown }).status : undefined;
          return typeof status === "number" && RETRYABLE_UPSTREAM_STATUSES.has(status);
        };
        const buildUpstreamError = async (response: Response) => {
          const payload = await responsePayload(response);
          const detail = upstreamErrorDetail(payload, UPSTREAM_DETAIL_LIMIT, options.apiKey);
          return Object.assign(new Error("AI upstream request failed"), {
            status: response.status,
            code: safeProviderCode(payload, options.apiKey),
            ...(detail ? { error: { message: detail } } : {}),
          });
        };
        const waitForRetry = async (response: Response | null, attempt: number, retryError: unknown) => {
          if (isRetryableUpstreamStatusError(retryError)) {
            lastRetryableUpstreamError = retryError;
          }
          const delay = retryDelayMs(response, attempt, options.timeout);
          if (signal.aborted || Date.now() + delay >= end) throw lastRetryableUpstreamError ?? expired();
          if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
          if (signal.aborted || Date.now() >= end) throw lastRetryableUpstreamError ?? expired();
        };
        for (let attempt = 0; ; attempt += 1) {
          if (signal.aborted || (attempt > 0 && Date.now() >= end)) {
            throw lastRetryableUpstreamError ?? expired();
          }
          const geminiSpec = useStream
            ? buildGeminiNativeStreamSpec(options.baseURL, options.apiKey, requestObject, geminiThinkingMode)
            : null;
          const url = geminiSpec ? geminiSpec.url : openAiUrl;
          const headers = geminiSpec ? geminiSpec.headers : openAiHeaders;
          const body = geminiSpec
            ? geminiSpec.body
            : JSON.stringify((useStream || flashJson) && requestObject ? { ...requestObject, stream: useStream } : input);
          let response: Response;
          try {
            response = await fetch(url, {
              method: "POST",
              headers,
              body,
              signal,
            });
          } catch (error) {
            if (isAbortOrTimeoutError(error) || signal.aborted) {
              throw lastRetryableUpstreamError ?? (isAbortOrTimeoutError(error) ? error : expired());
            }
            if (attempt < maxRetries && isTransientFetchFailure(error)) {
              await waitForRetry(null, attempt, error);
              continue;
            }
            throw error;
          }

          if (!response.ok && attempt < maxRetries && RETRYABLE_UPSTREAM_STATUSES.has(response.status)) {
            const upstreamError = await buildUpstreamError(response);
            await waitForRetry(response, attempt, upstreamError);
            if (flashJson && !useStream && response.status === 524) {
              console.warn(JSON.stringify({ event: "analysis_flash_sse_fallback", status: 524, retry: attempt + 1 }));
              useStream = true;
            }
            continue;
          }

          if (!response.ok) {
            const payload = await responsePayload(response);
            if (geminiSpec && response.status === 400) {
              const nextMode = nextGeminiThinkingFallback(geminiThinkingMode, payload);
              if (nextMode !== null) {
                geminiThinkingMode = nextMode;
                attempt -= 1;
                continue;
              }
            }
            if (!flashJson && useStream && response.status === 400 && isStreamUnsupportedError(payload)) {
              useStream = false;
              attempt -= 1;
              continue;
            }
            const detail = upstreamErrorDetail(payload, UPSTREAM_DETAIL_LIMIT, options.apiKey);
            throw Object.assign(new Error("AI upstream request failed"), {
              status: response.status,
              code: safeProviderCode(payload, options.apiKey),
              ...(detail ? { error: { message: detail } } : {}),
            });
          }

          const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
          const isSse = contentType.includes("text/event-stream");
          let payload: unknown;
          try {
            if (isSse) {
              return await readSseChatCompletion(response, options.apiKey);
            }
            payload = flashJson ? await readBoundedJson(response, MAX_FLASH_JSON_BYTES) : await responsePayload(response);
          } catch (error) {
            if (isAbortOrTimeoutError(error) || signal.aborted) {
              throw lastRetryableUpstreamError ?? (isAbortOrTimeoutError(error) ? error : expired());
            }
            const retryable = isSse
              ? isTransientFetchFailure(error) || isRetryableUpstreamStatusError(error)
              : error instanceof TransientStreamError;
            if (attempt < maxRetries && retryable) {
              await waitForRetry(isSse ? null : response, attempt, error);
              continue;
            }
            throw error;
          }
          if (typeof payload !== "object" || payload === null || !("choices" in payload) || !Array.isArray(payload.choices)) {
            if (signal.aborted) throw lastRetryableUpstreamError ?? expired();
            throw Object.assign(new Error("AI upstream response was invalid"), { code: "invalid_response" });
          }
          return payload as { choices: Array<{ message: { content: string | null } }> };
        }
      },
    },
  },
});
