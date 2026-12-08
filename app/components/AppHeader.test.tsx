import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppHeader } from "./AppHeader";
import { AuthUserProvider } from "./AuthUserContext";
import { PendingRulesProvider } from "./PendingRulesContext";

const navigation = vi.hoisted(() => ({
  replace: vi.fn(),
  refresh: vi.fn(),
}));

const documentNavigation = vi.hoisted(() => ({
  replace: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => navigation,
}));

vi.mock("../lib/document-navigation", () => ({
  replaceDocument: documentNavigation.replace,
}));

function renderHeader(role: "admin" | "teacher" = "teacher") {
  return render(
    <AuthUserProvider role={role}>
      <AppHeader />
    </AuthUserProvider>,
  );
}

describe("AppHeader", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    navigation.replace.mockReset();
    navigation.refresh.mockReset();
    documentNavigation.replace.mockReset();
  });

  it("显示青藤未来作文批改助手品牌名", () => {
    renderHeader();

    expect(screen.getByText("青藤未来作文批改助手")).toBeInTheDocument();
  });

  it("为教师和管理员提供退出入口并保留设置权限规则", () => {
    const teacher = renderHeader("teacher");
    expect(screen.getByRole("button", { name: "退出登录" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "长期批改规则" })).toHaveAttribute("href", "/opinions");
    expect(screen.queryByRole("link", { name: "设置" })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "账号管理" })).not.toBeInTheDocument();
    teacher.unmount();

    renderHeader("admin");
    expect(screen.getByRole("button", { name: "退出登录" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "账号管理" })).toHaveAttribute("href", "/settings/accounts");
    expect(screen.getByRole("link", { name: "设置" })).toBeInTheDocument();
  });

  it("退出期间禁用按钮，成功后整页替换到登录页", async () => {
    let resolveRequest!: (response: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () => new Promise<Response>((resolve) => { resolveRequest = resolve; }),
    );
    const user = userEvent.setup();
    renderHeader();

    await user.click(screen.getByRole("button", { name: "退出登录" }));
    expect(screen.getByRole("button", { name: "正在退出…" })).toBeDisabled();
    expect(fetch).toHaveBeenCalledWith("/api/auth/logout", { method: "POST" });

    resolveRequest(new Response(
      JSON.stringify({ ok: true, data: { loggedOut: true } }),
      { status: 200, headers: { "content-type": "application/json" } },
    ));
    await waitFor(() => expect(documentNavigation.replace).toHaveBeenCalledWith("/login"));
    expect(navigation.replace).not.toHaveBeenCalled();
    expect(navigation.refresh).not.toHaveBeenCalled();
  });

  it("退出失败时保留页面并显示服务端错误", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(
      JSON.stringify({ ok: false, error: { code: "UNAUTHENTICATED", message: "退出失败，请重试" } }),
      { status: 401, headers: { "content-type": "application/json" } },
    ));
    const user = userEvent.setup();
    renderHeader();

    await user.click(screen.getByRole("button", { name: "退出登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("退出失败，请重试");
    expect(screen.getByRole("button", { name: "退出登录" })).toBeEnabled();
    expect(navigation.replace).not.toHaveBeenCalled();
    expect(documentNavigation.replace).not.toHaveBeenCalled();
  });

  it("长期批改规则显示待审批数量小红点", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, data: { pending: 3 } }), { headers: { "content-type": "application/json" } }));
    render(
      <AuthUserProvider role="teacher">
        <PendingRulesProvider><AppHeader /></PendingRulesProvider>
      </AuthUserProvider>,
    );
    expect(await screen.findByRole("link", { name: "长期批改规则（3 条待审批）" })).toHaveTextContent("3");
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe("/api/rule-candidates?count=1");
    fetchMock.mockRestore();
  });

  it("没有待审批时不显示小红点", () => {
    renderHeader();
    expect(screen.getByRole("link", { name: "长期批改规则" })).not.toHaveTextContent(/\d/u);
  });

  it("测量顶栏高度并同步到根元素 --app-header-height，尺寸变化时自动更新", () => {
    document.documentElement.style.removeProperty("--app-header-height");
    const callbacks: ResizeObserverCallback[] = [];
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        callbacks.push(callback);
      }
      observe() {}
      unobserve() {}
      disconnect() {
        disconnect();
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    let currentHeight = 68.4;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 1200,
      bottom: currentHeight,
      width: 1200,
      height: currentHeight,
      toJSON: () => ({}),
    }));

    const view = renderHeader("admin");
    try {
      expect(document.documentElement.style.getPropertyValue("--app-header-height")).toBe("69px");

      currentHeight = 115.2;
      callbacks[0]?.([], {} as ResizeObserver);
      expect(document.documentElement.style.getPropertyValue("--app-header-height")).toBe("116px");

      view.unmount();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
      document.documentElement.style.removeProperty("--app-header-height");
    }
  });
});
