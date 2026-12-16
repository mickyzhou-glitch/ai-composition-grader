// @vitest-environment node
import { describe, expect, it } from "vitest";

import { migratedDatabase } from "../../test/d1-sqlite-shim";
import { summarizeMigrationAudit } from "./migration-audit";

describe("migration audit", () => {
  it("reports database counts and missing registered files without exposing their paths", () => {
    expect(summarizeMigrationAudit([["users", 3], ["reviews", 30]], [true, false, true]))
      .toEqual({ tables: { users: 3, reviews: 30 }, files: { registered: 3, present: 2, missing: 1 } });
  });

  it("applies 0018 content_model_profiles migration with single-profile-per-user and cascade semantics", () => {
    const sqlite = migratedDatabase();
    try {
      const now = Date.now();
      sqlite.prepare(`
        INSERT INTO content_model_profiles (id, name, base_url, model, encrypted_api_key, enabled, created_at, updated_at)
        VALUES ('p1', 'Gemini 专属', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-pro', 'sealed', 1, ?, ?),
               ('p2', 'Claude 专属', 'https://api.example.com/v1', 'claude-model', 'sealed', 1, ?, ?)
      `).run(now, now, now, now);

      sqlite.prepare(`
        INSERT INTO content_model_profile_users (user_id, profile_id, assigned_at)
        VALUES ('u1', 'p1', ?)
      `).run(now);

      // user_id 为主键，同一账号不允许同时绑定两套规则
      expect(() => {
        sqlite.prepare(`
          INSERT INTO content_model_profile_users (user_id, profile_id, assigned_at)
          VALUES ('u1', 'p2', ?)
        `).run(now);
      }).toThrow();

      // 删除规则自动级联解绑
      sqlite.prepare("DELETE FROM content_model_profiles WHERE id = 'p1'").run();
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM content_model_profile_users WHERE user_id = 'u1'").get())
        .toEqual({ count: 0 });

      // 删除用户自动级联解绑
      sqlite.prepare("INSERT INTO content_model_profile_users (user_id, profile_id, assigned_at) VALUES ('u1', 'p2', ?)").run(now);
      sqlite.prepare("DELETE FROM users WHERE id = 'u1'").run();
      expect(sqlite.prepare("SELECT COUNT(*) AS count FROM content_model_profile_users WHERE profile_id = 'p2'").get())
        .toEqual({ count: 0 });
    } finally {
      sqlite.close();
    }
  });
});
