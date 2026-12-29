import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }),
}));

import SettingsPage from "./page";

function response(body: unknown, status = 200) {
  return Promise.resolve(
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );
}

describe("设置页", () => {
  afterEach(() => vi.restoreAllMocks());

  it("只显示密钥已配置状态，不回显密钥", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(() =>
      response({
        ok: true,
        data: {
          vision: { baseUrl: "https://vision.example.com/v1", model: "vision-model", keyConfigured: true },
          content: { baseUrl: "https://content.example.com/v1", model: "writer-model", keyConfigured: true },
        },
      }),
    );

    render(<SettingsPage />);

    expect(await screen.findByRole("heading", { name: "拍照识图模型" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "作文内容模型" })).toBeInTheDocument();
    expect(screen.getByLabelText("拍照识图模型名称")).toHaveValue("vision-model");
    expect(screen.getByLabelText("作文内容模型名称")).toHaveValue("writer-model");
    expect(screen.getByLabelText("拍照识图 API Key")).toHaveValue("");
    expect(screen.getByLabelText("作文内容 API Key")).toHaveValue("");
    expect(screen.getAllByText("密钥已配置，留空将继续使用原密钥")).toHaveLength(2);
  });

  it("测试连接失败时展示服务端错误", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() =>
        response({
          ok: true,
          data: {
            vision: { baseUrl: "https://vision.example.com/v1", model: "vision", keyConfigured: false },
            content: { baseUrl: "https://content.example.com/v1", model: "grader", keyConfigured: false },
          },
        }),
      )
      .mockImplementationOnce(() =>
        response({ ok: false, error: { code: "CONNECTION_FAILED", message: "无法连接模型" } }, 502),
      );
    const user = userEvent.setup();
    render(<SettingsPage />);

    await screen.findByDisplayValue("grader");
    await user.type(screen.getByLabelText("作文内容 API Key"), "secret");
    await user.click(screen.getByRole("button", { name: "测试作文内容模型" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("无法连接模型");
  });

  it("保存内容模型时只发送 content 角色设置", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => response({ ok: true, data: {
        vision: { baseUrl: "https://vision.example.com/v1", model: "vision", keyConfigured: true },
        content: { baseUrl: "https://content.example.com/v1", model: "writer", keyConfigured: true },
      } }))
      .mockImplementationOnce(() => response({ ok: true, data: {
        baseUrl: "https://content.example.com/v1", model: "writer-2", keyConfigured: true,
      } }));
    const user = userEvent.setup();
    render(<SettingsPage />);

    const model = await screen.findByLabelText("作文内容模型名称");
    await user.clear(model);
    await user.type(model, "writer-2");
    await user.click(screen.getByRole("button", { name: "保存作文内容模型" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe("/api/settings/content");
    expect(JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string)).toEqual({
      baseUrl: "https://content.example.com/v1",
      model: "writer-2",
    });
  });

  it("支持新增专属分析模型、勾选账号、测试连接、保存、停用与删除", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          vision: { baseUrl: "https://vision.example.com/v1", model: "vision", keyConfigured: true },
          content: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", keyConfigured: true },
          contentProfiles: [],
          assignableAccounts: [
            { id: "teacher-1", username: "teacher01", role: "teacher", enabled: true },
            { id: "teacher-2", username: "teacher02", role: "teacher", enabled: true },
          ],
        },
      }))
      // 测试连接
      .mockImplementationOnce(() => response({ ok: true, data: { connected: true } }))
      // 新建保存
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          id: "prof-gemini",
          name: "Gemini 专属",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          model: "gemini-2.5-pro",
          keyConfigured: true,
          enabled: true,
          userIds: ["teacher-1"],
          updatedAt: "2026-12-16T09:00:00.000Z",
        },
      }, 201))
      // 停用保存
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          id: "prof-gemini",
          name: "Gemini 专属",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
          model: "gemini-2.5-pro",
          keyConfigured: true,
          enabled: false,
          userIds: ["teacher-1"],
          updatedAt: "2026-12-16T09:05:00.000Z",
        },
      }))
      // 删除规则
      .mockImplementationOnce(() => response({ ok: true, data: { deleted: true } }));

    const user = userEvent.setup();
    render(<SettingsPage />);

    expect(await screen.findByText(/默认兜底：未单独指定专属模型的账号均使用此模型/u)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "新增专属分析模型" }));

    await user.type(screen.getByLabelText("规则名称"), "Gemini 专属");
    await user.type(screen.getByLabelText("专属服务地址"), "https://generativelanguage.googleapis.com/v1beta/openai");
    await user.type(screen.getByLabelText("专属模型名称"), "gemini-2.5-pro");
    await user.type(screen.getByLabelText("专属 API Key"), "gemini-secret-key");
    await user.click(screen.getByLabelText(/teacher01/u));

    await user.click(screen.getByRole("button", { name: "测试连接" }));
    expect(await screen.findByRole("status")).toHaveTextContent("连接成功");
    expect(fetchMock.mock.calls[1][0]).toBe("/api/settings/content-profiles/test");
    expect(JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string)).toEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-pro",
      apiKey: "gemini-secret-key",
    });

    await user.click(screen.getByRole("button", { name: "保存规则" }));
    expect(await screen.findByRole("status")).toHaveTextContent("专属分析模型「Gemini 专属」已保存");
    expect(fetchMock.mock.calls[2][0]).toBe("/api/settings/content-profiles");
    expect((fetchMock.mock.calls[2][1] as RequestInit).method).toBe("POST");
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toEqual({
      name: "Gemini 专属",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-pro",
      apiKey: "gemini-secret-key",
      enabled: true,
      userIds: ["teacher-1"],
    });
    // 保存后 API Key 输入框应清空，不回显密钥
    expect(screen.getByLabelText("专属 API Key")).toHaveValue("");

    // 停用规则并再次保存（不传 apiKey）
    await user.click(screen.getByLabelText("启用规则 Gemini 专属"));
    await user.click(screen.getByRole("button", { name: "保存规则" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(fetchMock.mock.calls[3][0]).toBe("/api/settings/content-profiles/prof-gemini");
    expect((fetchMock.mock.calls[3][1] as RequestInit).method).toBe("PUT");
    expect(JSON.parse((fetchMock.mock.calls[3][1] as RequestInit).body as string)).toEqual({
      name: "Gemini 专属",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      model: "gemini-2.5-pro",
      enabled: false,
      userIds: null,
    });

    // 删除规则
    await user.click(screen.getByRole("button", { name: "删除规则" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
    expect(fetchMock.mock.calls[4][0]).toBe("/api/settings/content-profiles/prof-gemini");
    expect((fetchMock.mock.calls[4][1] as RequestInit).method).toBe("DELETE");
    expect(await screen.findByText(/暂未配置账号专属分析模型/u)).toBeInTheDocument();
  });

  it("勾选已绑定其他规则的账号时给出迁移提示，并在保存后自动从原规则解绑", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          vision: { baseUrl: "https://vision.example.com/v1", model: "vision", keyConfigured: true },
          content: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", keyConfigured: true },
          contentProfiles: [
            {
              id: "prof-a",
              name: "规则 A",
              baseUrl: "https://a.example.com/v1",
              model: "model-a",
              keyConfigured: true,
              enabled: true,
              userIds: ["teacher-1"],
              updatedAt: "2026-12-16T08:00:00.000Z",
            },
          ],
          assignableAccounts: [
            { id: "teacher-1", username: "teacher01", role: "teacher", enabled: true },
          ],
        },
      }))
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          id: "prof-b",
          name: "规则 B",
          baseUrl: "https://b.example.com/v1",
          model: "model-b",
          keyConfigured: true,
          enabled: true,
          userIds: ["teacher-1"],
          updatedAt: "2026-12-16T09:00:00.000Z",
        },
      }, 201));

    const user = userEvent.setup();
    render(<SettingsPage />);

    await screen.findByDisplayValue("规则 A");
    await user.click(screen.getByRole("button", { name: "新增专属分析模型" }));

    const cards = screen.getAllByRole("form");
    const draftCard = cards[1]!;
    const { within } = await import("@testing-library/react");
    const inDraft = within(draftCard);
    await user.type(inDraft.getByLabelText("规则名称"), "规则 B");
    await user.type(inDraft.getByLabelText("专属服务地址"), "https://b.example.com/v1");
    await user.type(inDraft.getByLabelText("专属模型名称"), "model-b");
    await user.type(inDraft.getByLabelText("专属 API Key"), "key-b");
    await user.click(inDraft.getByLabelText(/teacher01/u));

    expect(inDraft.getByText(/保存后将从「规则 A」移入当前规则/u)).toBeInTheDocument();
    await user.click(inDraft.getByRole("button", { name: "保存规则" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const cardA = within(screen.getByRole("form", { name: "专属分析模型 规则 A" }));
    expect(cardA.getByText("适用账号（已选 0 个）")).toBeInTheDocument();
  });

  it("仅修改规则名称时不传旧账号列表以防抢回已转移账号，显式清空或变更勾选时才提交 userIds 数组", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          vision: { baseUrl: "https://vision.example.com/v1", model: "vision", keyConfigured: true },
          content: { baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", keyConfigured: true },
          contentProfiles: [
            {
              id: "prof-1",
              name: "配置 1",
              baseUrl: "https://p1.example.com/v1",
              model: "model-1",
              keyConfigured: true,
              enabled: true,
              userIds: ["teacher-1"],
              updatedAt: "2026-12-16T08:00:00.000Z",
            },
            {
              id: "prof-2",
              name: "配置 2",
              baseUrl: "https://p2.example.com/v1",
              model: "model-2",
              keyConfigured: true,
              enabled: true,
              userIds: [],
              updatedAt: "2026-12-16T08:00:00.000Z",
            },
          ],
          assignableAccounts: [
            { id: "teacher-1", username: "teacher01", role: "teacher", enabled: true },
            { id: "teacher-2", username: "teacher02", role: "teacher", enabled: true },
          ],
        },
      }))
      // 模拟另一页面已把 teacher-1 转到配置 2 后，旧页面仅改配置 1 名称：后端保留归属并返回最新 userIds: []
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          id: "prof-1",
          name: "配置 1（重命名）",
          baseUrl: "https://p1.example.com/v1",
          model: "model-1",
          keyConfigured: true,
          enabled: true,
          userIds: [],
          updatedAt: "2026-12-16T09:00:00.000Z",
        },
      }))
      // 显式为配置 1 勾选 teacher-2
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          id: "prof-1",
          name: "配置 1（重命名）",
          baseUrl: "https://p1.example.com/v1",
          model: "model-1",
          keyConfigured: true,
          enabled: true,
          userIds: ["teacher-2"],
          updatedAt: "2026-12-16T09:05:00.000Z",
        },
      }))
      // 显式取消勾选清空为 []
      .mockImplementationOnce(() => response({
        ok: true,
        data: {
          id: "prof-1",
          name: "配置 1（重命名）",
          baseUrl: "https://p1.example.com/v1",
          model: "model-1",
          keyConfigured: true,
          enabled: true,
          userIds: [],
          updatedAt: "2026-12-16T09:10:00.000Z",
        },
      }));

    const user = userEvent.setup();
    render(<SettingsPage />);

    await screen.findByDisplayValue("配置 1");
    const { within } = await import("@testing-library/react");
    const card1 = within(screen.getByRole("form", { name: "专属分析模型 配置 1" }));
    const nameInput = card1.getByLabelText("规则名称");
    await user.clear(nameInput);
    await user.type(nameInput, "配置 1（重命名）");
    await user.click(card1.getByRole("button", { name: "保存规则" }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string)).toEqual({
      name: "配置 1（重命名）",
      baseUrl: "https://p1.example.com/v1",
      model: "model-1",
      enabled: true,
      userIds: null,
    });
    const renamedCard1 = within(screen.getByRole("form", { name: "专属分析模型 配置 1（重命名）" }));
    expect(renamedCard1.getByText("适用账号（已选 0 个）")).toBeInTheDocument();

    // 显式勾选 teacher02 保存
    await user.click(renamedCard1.getByLabelText(/teacher02/u));
    await user.click(renamedCard1.getByRole("button", { name: "保存规则" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)).toMatchObject({
      userIds: ["teacher-2"],
    });

    // 显式取消勾选清空全部账号保存 -> 必须发送 userIds: []
    await user.click(renamedCard1.getByLabelText(/teacher02/u));
    await user.click(renamedCard1.getByRole("button", { name: "保存规则" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    expect(JSON.parse((fetchMock.mock.calls[3][1] as RequestInit).body as string)).toMatchObject({
      userIds: [],
    });
  });
});
