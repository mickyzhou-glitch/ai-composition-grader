// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

import { toBase64Url } from "../auth/password-proof";
import { d1Shim, migratedDatabase } from "../../test/d1-sqlite-shim";
import { configuredApiKey, createWorkerAiSettingsSource } from "./ai-settings";
import { sealSetting } from "./settings-secret";

const TEST_ENC_KEY = toBase64Url(new Uint8Array(32).fill(9));

describe("Cloudflare dual model settings", () => {
  it("uses the role secret before role env and legacy env", async () => {
    const open = vi.fn().mockResolvedValue("stored-secret");

    await expect(configuredApiKey({
      encryptedApiKey: "sealed",
      roleApiKey: "role-env",
      legacyApiKey: "legacy-env",
      encryptionKey: "proof-key",
      open,
    })).resolves.toBe("stored-secret");
    expect(open).toHaveBeenCalledWith("sealed", "proof-key");
  });

  it("falls back from the role env secret to the legacy secret", async () => {
    await expect(configuredApiKey({
      encryptedApiKey: null,
      roleApiKey: "content-env",
      legacyApiKey: "legacy-env",
      encryptionKey: "proof-key",
    })).resolves.toBe("content-env");
    await expect(configuredApiKey({
      encryptedApiKey: null,
      roleApiKey: undefined,
      legacyApiKey: "legacy-env",
      encryptionKey: "proof-key",
    })).resolves.toBe("legacy-env");
  });

  it("reads only the requested role configuration", async () => {
    const first = vi.fn().mockResolvedValue({
      base_url: "https://content.example/v1",
      model: "writer",
      encrypted_api_key: null,
    });
    const bind = vi.fn(() => ({ first }));
    const prepare = vi.fn(() => ({ bind }));
    const source = createWorkerAiSettingsSource({
      DB: { prepare } as unknown as D1Database,
      CONTENT_AI_API_KEY: "content-secret",
      AI_API_KEY: "legacy-secret",
      AUTH_PROOF_ENCRYPTION_KEY: "proof-key",
    });

    await expect(source.getRuntimeConfig("content")).resolves.toEqual({
      baseUrl: "https://content.example/v1",
      model: "writer",
      apiKey: "content-secret",
    });
    expect(bind).toHaveBeenCalledWith("content");
  });

  it("routes bound accounts to enabled exclusive content profile while keeping vision global", async () => {
    const sqlite = migratedDatabase();
    try {
      const db = d1Shim(sqlite);
      const now = Date.now();
      sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, created_at, updated_at)
        VALUES ('teacher01', 'teacher01', 'x', 'teacher', 0, ?, ?),
               ('teacher02', 'teacher02', 'x', 'teacher', 0, ?, ?),
               ('teacher03', 'teacher03', 'x', 'teacher', 0, ?, ?)
      `).run(now, now, now, now, now, now);

      const visionKey = await sealSetting("vision-global-key", TEST_ENC_KEY);
      const defaultContentKey = await sealSetting("deepseek-default-key", TEST_ENC_KEY);
      const geminiKey = await sealSetting("gemini-exclusive-key", TEST_ENC_KEY);

      sqlite.prepare(`
        INSERT INTO settings (role, base_url, model, updated_at, encrypted_api_key)
        VALUES ('vision', 'https://vision.example/v1', 'qwen-vl', ?, ?),
               ('content', 'https://api.deepseek.com/v1', 'deepseek-chat', ?, ?)
      `).run(now, visionKey, now, defaultContentKey);

      sqlite.prepare(`
        INSERT INTO content_model_profiles (id, name, base_url, model, encrypted_api_key, enabled, created_at, updated_at)
        VALUES ('prof-gemini', 'Gemini 专属', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-pro', ?, 1, ?, ?),
               ('prof-disabled', '停用规则', 'https://disabled.example/v1', 'disabled-model', ?, 0, ?, ?)
      `).run(geminiKey, now, now, geminiKey, now, now);

      sqlite.prepare(`
        INSERT INTO content_model_profile_users (user_id, profile_id, assigned_at)
        VALUES ('teacher01', 'prof-gemini', ?),
               ('teacher02', 'prof-disabled', ?)
      `).run(now, now);

      const env = {
        DB: db,
        AUTH_PROOF_ENCRYPTION_KEY: TEST_ENC_KEY,
        CONTENT_AI_API_KEY: "env-content-fallback",
        AI_API_KEY: "env-legacy-fallback",
      };

      // 1. teacher01 命中启用态专属规则
      const t1Source = createWorkerAiSettingsSource(env, { userId: "teacher01" });
      await expect(t1Source.getRuntimeConfig("content")).resolves.toEqual({
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-2.5-pro",
        apiKey: "gemini-exclusive-key",
      });
      expect(t1Source.getLastContentRoute?.()).toEqual({
        source: "profile",
        profileId: "prof-gemini",
        model: "gemini-2.5-pro",
      });

      // 2. vision 始终走全局识图模型
      await expect(t1Source.getRuntimeConfig("vision")).resolves.toEqual({
        baseUrl: "https://vision.example/v1",
        model: "qwen-vl",
        apiKey: "vision-global-key",
      });

      // 3. teacher02 绑定的规则已停用 -> 自动回落默认 content 模型
      const t2Source = createWorkerAiSettingsSource(env, { userId: "teacher02" });
      await expect(t2Source.getRuntimeConfig("content")).resolves.toEqual({
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        apiKey: "deepseek-default-key",
      });
      expect(t2Source.getLastContentRoute?.()).toEqual({
        source: "default",
        model: "deepseek-chat",
      });

      // 4. teacher03 未绑定任何专属规则 -> 走默认 content 模型
      const t3Source = createWorkerAiSettingsSource(env, { userId: "teacher03" });
      await expect(t3Source.getRuntimeConfig("content")).resolves.toEqual({
        baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat",
        apiKey: "deepseek-default-key",
      });
    } finally {
      sqlite.close();
    }
  });

  it("returns null instead of falling back to default or env key when enabled exclusive profile lacks a valid key", async () => {
    const sqlite = migratedDatabase();
    try {
      const db = d1Shim(sqlite);
      const now = Date.now();
      sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, created_at, updated_at)
        VALUES ('teacher-nokey', 'teacher_nokey', 'x', 'teacher', 0, ?, ?),
               ('teacher-badkey', 'teacher_badkey', 'x', 'teacher', 0, ?, ?)
      `).run(now, now, now, now);

      const defaultContentKey = await sealSetting("deepseek-default-key", TEST_ENC_KEY);
      sqlite.prepare(`
        INSERT INTO settings (role, base_url, model, updated_at, encrypted_api_key)
        VALUES ('content', 'https://api.deepseek.com/v1', 'deepseek-chat', ?, ?)
      `).run(now, defaultContentKey);

      sqlite.prepare(`
        INSERT INTO content_model_profiles (id, name, base_url, model, encrypted_api_key, enabled, created_at, updated_at)
        VALUES ('prof-nokey', '无密钥规则', 'https://exclusive.example/v1', 'exclusive-model', NULL, 1, ?, ?),
               ('prof-badkey', '坏密文规则', 'https://exclusive.example/v1', 'exclusive-model-2', 'not-valid-json', 1, ?, ?)
      `).run(now, now, now, now);

      sqlite.prepare(`
        INSERT INTO content_model_profile_users (user_id, profile_id, assigned_at)
        VALUES ('teacher-nokey', 'prof-nokey', ?),
               ('teacher-badkey', 'prof-badkey', ?)
      `).run(now, now);

      const env = {
        DB: db,
        AUTH_PROOF_ENCRYPTION_KEY: TEST_ENC_KEY,
        CONTENT_AI_API_KEY: "env-content-secret",
        AI_API_KEY: "env-legacy-secret",
      };

      const noKeySource = createWorkerAiSettingsSource(env, { userId: "teacher-nokey" });
      await expect(noKeySource.getRuntimeConfig("content")).resolves.toBeNull();
      expect(noKeySource.getLastContentRoute?.()).toEqual({
        source: "profile",
        profileId: "prof-nokey",
        model: "exclusive-model",
      });

      const badKeySource = createWorkerAiSettingsSource(env, { userId: "teacher-badkey" });
      await expect(badKeySource.getRuntimeConfig("content")).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });
});
