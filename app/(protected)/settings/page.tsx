"use client";

import { useEffect, useMemo, useState } from "react";

import type {
  AssignableAccountView,
  ContentModelProfileView,
} from "@/src/cloudflare/d1-content-model-profiles";
import { AdminSubnav } from "../../components/AdminSubnav";
import { AppHeader } from "../../components/AppHeader";
import { AsyncButton } from "../../components/AsyncButton";
import { ErrorBanner } from "../../components/ErrorBanner";
import { apiFetch, errorMessage } from "../../lib/api";

type ModelRole = "vision" | "content";
interface SettingsView { baseUrl: string; model: string; keyConfigured: boolean }
type SettingsByRole = Record<ModelRole, SettingsView>;

interface SettingsResponse extends Partial<SettingsByRole> {
  contentProfiles?: ContentModelProfileView[];
  assignableAccounts?: AssignableAccountView[];
}

interface EditableContentProfile {
  localKey: string;
  id: string | null;
  isNew: boolean;
  name: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  keyConfigured: boolean;
  enabled: boolean;
  userIds: string[];
  initialUserIds: string[];
}

const defaults: SettingsByRole = {
  vision: { baseUrl: "https://api.openai.com/v1", model: "gpt-5", keyConfigured: false },
  content: { baseUrl: "https://api.openai.com/v1", model: "gpt-5", keyConfigured: false },
};

const labels = {
  vision: {
    title: "拍照识图模型",
    prefix: "拍照识图",
    subtitle: "全员共用：用于手写作文拍照识别与版面定位",
  },
  content: {
    title: "作文内容模型",
    prefix: "作文内容",
    subtitle: "默认兜底：未单独指定专属模型的账号均使用此模型",
  },
} as const;

function toEditableProfile(profile: ContentModelProfileView): EditableContentProfile {
  return {
    localKey: profile.id,
    id: profile.id,
    isNew: false,
    name: profile.name,
    baseUrl: profile.baseUrl,
    model: profile.model,
    apiKey: "",
    keyConfigured: profile.keyConfigured,
    enabled: profile.enabled,
    userIds: [...profile.userIds],
    initialUserIds: [...profile.userIds],
  };
}

function sameUserIdSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const rightSet = new Set(right);
  return left.every((id) => rightSet.has(id));
}

let draftCounter = 0;

export default function SettingsPage() {
  const [settings, setSettings] = useState<SettingsByRole>(defaults);
  const [apiKeys, setApiKeys] = useState<Record<ModelRole, string>>({ vision: "", content: "" });
  const [profiles, setProfiles] = useState<EditableContentProfile[]>([]);
  const [savedProfiles, setSavedProfiles] = useState<ContentModelProfileView[]>([]);
  const [assignableAccounts, setAssignableAccounts] = useState<AssignableAccountView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");

  useEffect(() => {
    let active = true;
    void apiFetch<SettingsResponse>("/api/settings")
      .then((loaded) => {
        if (!active) return;
        setSettings({
          vision: loaded.vision ?? defaults.vision,
          content: loaded.content ?? defaults.content,
        });
        const loadedProfiles = Array.isArray(loaded.contentProfiles) ? loaded.contentProfiles : [];
        setSavedProfiles(loadedProfiles);
        setProfiles(loadedProfiles.map(toEditableProfile));
        setAssignableAccounts(Array.isArray(loaded.assignableAccounts) ? loaded.assignableAccounts : []);
      })
      .catch((caught) => { if (active) setError(errorMessage(caught)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const savedOwnerByUserId = useMemo(() => {
    const map = new Map<string, { profileId: string; profileName: string }>();
    for (const profile of savedProfiles) {
      for (const userId of profile.userIds) {
        map.set(userId, { profileId: profile.id, profileName: profile.name });
      }
    }
    return map;
  }, [savedProfiles]);

  async function submit(role: ModelRole, kind: "test" | "save") {
    setBusy(`${role}-${kind}`);
    setError("");
    setSuccess("");
    const body = {
      baseUrl: settings[role].baseUrl,
      model: settings[role].model,
      ...(apiKeys[role] ? { apiKey: apiKeys[role] } : {}),
    };
    try {
      const result = await apiFetch<SettingsView | { connected: true }>(
        `/api/settings/${role}${kind === "test" ? "/test" : ""}`,
        {
          method: kind === "test" ? "POST" : "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      if (kind === "save") {
        setSettings((current) => ({ ...current, [role]: result as SettingsView }));
        setApiKeys((current) => ({ ...current, [role]: "" }));
      }
      setSuccess(`${labels[role].title}${kind === "test" ? "连接成功" : "已保存"}`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  function update(role: ModelRole, next: Partial<SettingsView>) {
    setSettings((current) => ({ ...current, [role]: { ...current[role], ...next } }));
  }

  function addDraftProfile() {
    draftCounter += 1;
    setError("");
    setSuccess("");
    setProfiles((current) => [
      ...current,
      {
        localKey: `draft-${draftCounter}`,
        id: null,
        isNew: true,
        name: "",
        baseUrl: "",
        model: "",
        apiKey: "",
        keyConfigured: false,
        enabled: true,
        userIds: [],
        initialUserIds: [],
      },
    ]);
  }

  function updateProfile(localKey: string, next: Partial<EditableContentProfile>) {
    setProfiles((current) => current.map((item) => (item.localKey === localKey ? { ...item, ...next } : item)));
  }

  function toggleProfileUser(localKey: string, userId: string) {
    setProfiles((current) => current.map((item) => {
      if (item.localKey !== localKey) return item;
      const exists = item.userIds.includes(userId);
      return {
        ...item,
        userIds: exists
          ? item.userIds.filter((id) => id !== userId)
          : [...item.userIds, userId],
      };
    }));
  }

  function cancelDraftProfile(localKey: string) {
    setProfiles((current) => current.filter((item) => item.localKey !== localKey));
  }

  async function testProfile(profile: EditableContentProfile) {
    setBusy(`profile-test-${profile.localKey}`);
    setError("");
    setSuccess("");
    const trimmedKey = profile.apiKey.trim();
    try {
      await apiFetch<{ connected: true }>("/api/settings/content-profiles/test", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(profile.id ? { profileId: profile.id } : {}),
          baseUrl: profile.baseUrl,
          model: profile.model,
          ...(trimmedKey ? { apiKey: trimmedKey } : {}),
        }),
      });
      setSuccess(`专属分析模型「${profile.name.trim() || profile.model.trim() || "未命名规则"}」连接成功`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function saveProfile(profile: EditableContentProfile) {
    setBusy(`profile-save-${profile.localKey}`);
    setError("");
    setSuccess("");
    const trimmedKey = profile.apiKey.trim();
    const userIdsChanged = profile.isNew || !sameUserIdSet(profile.userIds, profile.initialUserIds);
    try {
      const saved = await apiFetch<ContentModelProfileView>(
        profile.id
          ? `/api/settings/content-profiles/${encodeURIComponent(profile.id)}`
          : "/api/settings/content-profiles",
        {
          method: profile.id ? "PUT" : "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: profile.name,
            baseUrl: profile.baseUrl,
            model: profile.model,
            ...(trimmedKey ? { apiKey: trimmedKey } : {}),
            enabled: profile.enabled,
            // 仅在新增规则或用户显式改动账号勾选时传数组；未改动账号时传 null，既让新版后端跳过归属表，也防止回滚到旧版后端时误将 undefined 当 [] 清空账号。
            userIds: userIdsChanged ? profile.userIds : null,
          }),
        },
      );
      const assignedSet = new Set(saved.userIds);
      setProfiles((current) => current.map((item) => {
        if (item.localKey === profile.localKey) {
          return toEditableProfile(saved);
        }
        return {
          ...item,
          userIds: item.userIds.filter((userId) => !assignedSet.has(userId)),
          initialUserIds: item.initialUserIds.filter((userId) => !assignedSet.has(userId)),
        };
      }));
      setSavedProfiles((current) => {
        const cleaned = current.map((item) => (
          item.id === saved.id
            ? saved
            : { ...item, userIds: item.userIds.filter((userId) => !assignedSet.has(userId)) }
        ));
        return cleaned.some((item) => item.id === saved.id) ? cleaned : [...cleaned, saved];
      });
      setSuccess(`专属分析模型「${saved.name}」已保存`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  async function deleteProfile(profile: EditableContentProfile) {
    if (!profile.id) {
      cancelDraftProfile(profile.localKey);
      return;
    }
    const label = profile.name.trim() || profile.model.trim() || "该规则";
    if (!window.confirm(`确认删除专属分析模型「${label}」？删除后其关联账号将自动恢复使用默认作文内容模型。`)) {
      return;
    }
    setBusy(`profile-delete-${profile.localKey}`);
    setError("");
    setSuccess("");
    try {
      await apiFetch<{ deleted: true }>(
        `/api/settings/content-profiles/${encodeURIComponent(profile.id)}`,
        { method: "DELETE" },
      );
      setProfiles((current) => current.filter((item) => item.localKey !== profile.localKey));
      setSavedProfiles((current) => current.filter((item) => item.id !== profile.id));
      setSuccess(`已删除专属分析模型「${label}」`);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="app-shell">
      <AppHeader compact />
      <main className="medium-page">
        <div className="page-title"><p className="eyebrow">管理员控制台 · 模型连接</p><h1>设置</h1><p>两个模型独立配置，密钥不会在页面回显；可切换至「账号与活跃监控」管理教师与管理员账号。</p></div>
        <AdminSubnav active="models" />
        {error ? <ErrorBanner message={error} /> : null}
        {success ? <div className="success-banner" role="status">{success}</div> : null}
        <div className="model-settings-grid">
          {(["vision", "content"] as const).map((role) => {
            const label = labels[role];
            const value = settings[role];
            return <form className="paper-card form-stack model-card" key={role} onSubmit={(event) => {
              event.preventDefault();
              void submit(role, "save");
            }}>
              <div className="model-card-header">
                <h2>{label.title}</h2>
                <span className={`status-badge ${value.keyConfigured ? "status-badge--ready_for_review" : "status-badge--draft"}`}>
                  {value.keyConfigured ? "已就绪" : "待配置"}
                </span>
              </div>
              <p className="model-card-subtitle">{label.subtitle}</p>
              <label>{label.prefix}服务地址<input aria-label={`${label.prefix}服务地址`} required type="url" value={value.baseUrl} disabled={loading} onChange={(event) => update(role, { baseUrl: event.target.value })} /></label>
              <label>{label.prefix}模型名称<input aria-label={`${label.prefix}模型名称`} required value={value.model} disabled={loading} onChange={(event) => update(role, { model: event.target.value })} /></label>
              <label>{label.prefix} API Key<input aria-label={`${label.prefix} API Key`} type="password" autoComplete="new-password" value={apiKeys[role]} disabled={loading} placeholder={value.keyConfigured ? "已配置，无需重复填写" : "请输入 API Key"} onChange={(event) => setApiKeys((current) => ({ ...current, [role]: event.target.value }))} /></label>
              <p className="field-help">{value.keyConfigured ? "密钥已配置，留空将继续使用原密钥" : "尚未配置密钥"}</p>
              <div className="form-actions">
                <AsyncButton className="button button--quiet" type="button" busy={busy === `${role}-test`} busyLabel="测试中…" disabled={busy !== null} onClick={() => void submit(role, "test")}>测试{label.title}</AsyncButton>
                <AsyncButton className="button button--primary" type="submit" busy={busy === `${role}-save`} busyLabel="保存中…" disabled={busy !== null}>保存{label.title}</AsyncButton>
              </div>
            </form>;
          })}
        </div>

        <section className="content-profiles-section" aria-labelledby="content-profiles-heading">
          <div className="content-profiles-header">
            <div>
              <h2 id="content-profiles-heading">按账号指定作文内容模型</h2>
              <p className="muted">
                为指定账号单独路由作文内容分析模型；启用中的专属模型若上游报错，将在重试后按原模型报错，不会静默降级至默认模型。停用或删除规则后自动恢复默认模型。
              </p>
            </div>
            <button
              className="button button--primary"
              type="button"
              disabled={loading || busy !== null}
              onClick={addDraftProfile}
            >
              新增专属分析模型
            </button>
          </div>

          {profiles.length === 0 ? (
            <div className="paper-card content-profiles-empty">
              <p className="muted">暂未配置账号专属分析模型，当前所有账号均使用上方默认的作文内容模型。</p>
            </div>
          ) : (
            <div className="content-profiles-list">
              {profiles.map((profile, index) => {
                const headingText = profile.name.trim() || `专属分析模型 #${index + 1}`;
                const reassignedAccounts = profile.userIds
                  .map((userId) => {
                    const owner = savedOwnerByUserId.get(userId);
                    if (!owner || owner.profileId === profile.id) return null;
                    const account = assignableAccounts.find((item) => item.id === userId);
                    return {
                      username: account?.username ?? userId,
                      fromProfileName: owner.profileName,
                    };
                  })
                  .filter((item): item is { username: string; fromProfileName: string } => item !== null);

                return (
                  <form
                    className="paper-card form-stack content-profile-card"
                    key={profile.localKey}
                    aria-label={`专属分析模型 ${headingText}`}
                    onSubmit={(event) => {
                      event.preventDefault();
                      void saveProfile(profile);
                    }}
                  >
                    <div className="model-card-header content-profile-card-header">
                      <div className="content-profile-title">
                        <h3>{headingText}</h3>
                        <span className={`status-badge ${profile.isNew ? "status-badge--draft" : profile.enabled ? "status-badge--ready_for_review" : "status-badge--failed"}`}>
                          {profile.isNew ? "未保存" : profile.enabled ? "已启用" : "已停用"}
                        </span>
                      </div>
                      <label className="profile-toggle">
                        <input
                          type="checkbox"
                          aria-label={`启用规则 ${headingText}`}
                          checked={profile.enabled}
                          disabled={busy !== null}
                          onChange={(event) => updateProfile(profile.localKey, { enabled: event.target.checked })}
                        />
                        <span>{profile.enabled ? "已启用" : "已停用"}</span>
                      </label>
                    </div>

                    <label>
                      规则名称
                      <input
                        aria-label="规则名称"
                        required
                        maxLength={60}
                        value={profile.name}
                        disabled={busy !== null}
                        placeholder="例如：Gemini 作文分析专属"
                        onChange={(event) => updateProfile(profile.localKey, { name: event.target.value })}
                      />
                    </label>

                    <div className="profile-two-col">
                      <label>
                        服务地址
                        <input
                          aria-label="专属服务地址"
                          required
                          type="url"
                          value={profile.baseUrl}
                          disabled={busy !== null}
                          placeholder="https://generativelanguage.googleapis.com/v1beta/openai"
                          onChange={(event) => updateProfile(profile.localKey, { baseUrl: event.target.value })}
                        />
                      </label>
                      <label>
                        模型名称
                        <input
                          aria-label="专属模型名称"
                          required
                          value={profile.model}
                          disabled={busy !== null}
                          placeholder="例如：gemini-2.5-pro"
                          onChange={(event) => updateProfile(profile.localKey, { model: event.target.value })}
                        />
                      </label>
                    </div>

                    <label>
                      API Key
                      <input
                        aria-label="专属 API Key"
                        type="password"
                        autoComplete="new-password"
                        required={profile.isNew}
                        value={profile.apiKey}
                        disabled={busy !== null}
                        placeholder={profile.keyConfigured ? "已配置，留空保持原密钥" : "请输入专属 API Key"}
                        onChange={(event) => updateProfile(profile.localKey, { apiKey: event.target.value })}
                      />
                    </label>
                    <p className="field-help">
                      {profile.keyConfigured
                        ? "专属密钥已配置，留空将沿用原密钥；更换服务地址时需重新填写"
                        : "尚未配置专属密钥，新建规则必须填写 API Key"}
                    </p>

                    <fieldset className="profile-accounts-field">
                      <legend>适用账号（已选 {profile.userIds.length} 个）</legend>
                      {assignableAccounts.length === 0 ? (
                        <p className="muted profile-accounts-empty">暂无可分配账号。</p>
                      ) : (
                        <div className="profile-account-grid">
                          {assignableAccounts.map((account) => {
                            const checked = profile.userIds.includes(account.id);
                            const savedOwner = savedOwnerByUserId.get(account.id);
                            const belongsToOther = Boolean(savedOwner && savedOwner.profileId !== profile.id);
                            return (
                              <label
                                className={`profile-account-option${checked ? " profile-account-option--selected" : ""}${belongsToOther && checked ? " profile-account-option--transfer" : ""}`}
                                key={account.id}
                              >
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={busy !== null}
                                  onChange={() => toggleProfileUser(profile.localKey, account.id)}
                                />
                                <span className="profile-account-main">
                                  <span className="profile-account-name-row">
                                    <strong>{account.username}</strong>
                                    <span className={account.role === "admin" ? "role-pill role-pill--admin" : "role-pill"}>
                                      {account.role === "admin" ? "管理员" : "教师"}
                                    </span>
                                    {!account.enabled ? <span className="meta-chip">已停用</span> : null}
                                  </span>
                                  {belongsToOther && savedOwner ? (
                                    <small className="profile-account-hint">
                                      {checked
                                        ? `保存后将从「${savedOwner.profileName}」移入当前规则`
                                        : `当前已绑：${savedOwner.profileName}`}
                                    </small>
                                  ) : null}
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      )}
                      {reassignedAccounts.length > 0 ? (
                        <p className="profile-transfer-notice">
                          注意：{reassignedAccounts.map((item) => `「${item.username}」（原属 ${item.fromProfileName}）`).join("、")} 保存后将自动移入当前规则。
                        </p>
                      ) : null}
                    </fieldset>

                    <div className="profile-actions-row">
                      {profile.isNew ? (
                        <button
                          className="button button--quiet"
                          type="button"
                          disabled={busy !== null}
                          onClick={() => cancelDraftProfile(profile.localKey)}
                        >
                          取消
                        </button>
                      ) : (
                        <AsyncButton
                          className="button button--danger-quiet"
                          type="button"
                          busy={busy === `profile-delete-${profile.localKey}`}
                          busyLabel="删除中…"
                          disabled={busy !== null}
                          onClick={() => void deleteProfile(profile)}
                        >
                          删除规则
                        </AsyncButton>
                      )}
                      <div className="form-actions">
                        <AsyncButton
                          className="button button--quiet"
                          type="button"
                          busy={busy === `profile-test-${profile.localKey}`}
                          busyLabel="测试中…"
                          disabled={busy !== null}
                          onClick={() => void testProfile(profile)}
                        >
                          测试连接
                        </AsyncButton>
                        <AsyncButton
                          className="button button--primary"
                          type="submit"
                          busy={busy === `profile-save-${profile.localKey}`}
                          busyLabel="保存中…"
                          disabled={busy !== null}
                        >
                          保存规则
                        </AsyncButton>
                      </div>
                    </div>
                  </form>
                );
              })}
            </div>
          )}
        </section>
      </main>
    </div>
  );
}
