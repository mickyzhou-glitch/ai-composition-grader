import type { UserRole } from "../auth/auth-types";

const MAX_PROFILE_NAME_CHARS = 60;
const MAX_ASSIGNED_USERS_PER_PROFILE = 500;
const USER_LOOKUP_CHUNK_SIZE = 80;

export interface ContentModelProfileView {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  keyConfigured: boolean;
  enabled: boolean;
  userIds: string[];
  updatedAt: string;
}

export interface AssignableAccountView {
  id: string;
  username: string;
  role: UserRole;
  enabled: boolean;
}

export interface StoredContentModelProfile {
  id: string;
  name: string;
  base_url: string;
  model: string;
  encrypted_api_key: string | null;
  enabled: number;
  created_at: number;
  updated_at: number;
}

export class ContentModelProfileError extends Error {
  constructor(
    readonly code: "VALIDATION_ERROR" | "AI_SETTINGS_INCOMPLETE" | "PROFILE_NOT_FOUND",
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "ContentModelProfileError";
  }
}

export function normalizeProfileName(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new ContentModelProfileError("VALIDATION_ERROR", "请填写 1 至 60 字的专属规则名称", 400);
  }
  const trimmed = raw.trim();
  const charLength = Array.from(trimmed).length;
  if (charLength < 1 || charLength > MAX_PROFILE_NAME_CHARS) {
    throw new ContentModelProfileError("VALIDATION_ERROR", "请填写 1 至 60 字的专属规则名称", 400);
  }
  return trimmed;
}

export function normalizeProfileUserIds(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new ContentModelProfileError("VALIDATION_ERROR", "适用账号列表格式无效", 400);
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new ContentModelProfileError("VALIDATION_ERROR", "适用账号列表格式无效", 400);
    }
    const trimmed = item.trim();
    if (!trimmed) {
      throw new ContentModelProfileError("VALIDATION_ERROR", "适用账号列表包含无效账号", 400);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      unique.push(trimmed);
    }
  }
  if (unique.length > MAX_ASSIGNED_USERS_PER_PROFILE) {
    throw new ContentModelProfileError("VALIDATION_ERROR", `单条规则最多关联 ${MAX_ASSIGNED_USERS_PER_PROFILE} 个账号`, 400);
  }
  return unique;
}

export class D1ContentModelProfiles {
  constructor(private readonly database: D1Database) {}

  async listProfiles(): Promise<ContentModelProfileView[]> {
    const [profileRows, bindingRows] = await Promise.all([
      this.database.prepare(`
        SELECT id, name, base_url, model, encrypted_api_key, enabled, created_at, updated_at
        FROM content_model_profiles
        ORDER BY created_at ASC, id ASC
      `).all<StoredContentModelProfile>(),
      this.database.prepare(`
        SELECT user_id, profile_id
        FROM content_model_profile_users
        ORDER BY assigned_at ASC, user_id ASC
      `).all<{ user_id: string; profile_id: string }>(),
    ]);

    const usersByProfile = new Map<string, string[]>();
    for (const row of bindingRows.results ?? []) {
      const list = usersByProfile.get(row.profile_id) ?? [];
      list.push(row.user_id);
      usersByProfile.set(row.profile_id, list);
    }

    return (profileRows.results ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      baseUrl: row.base_url,
      model: row.model,
      keyConfigured: Boolean(row.encrypted_api_key),
      enabled: row.enabled === 1,
      userIds: usersByProfile.get(row.id) ?? [],
      updatedAt: new Date(row.updated_at).toISOString(),
    }));
  }

  async listAssignableAccounts(): Promise<AssignableAccountView[]> {
    const { results = [] } = await this.database.prepare(`
      SELECT id, username, role, disabled_at
      FROM users
      ORDER BY
        CASE WHEN disabled_at IS NULL THEN 0 ELSE 1 END ASC,
        CASE WHEN role = 'teacher' THEN 0 ELSE 1 END ASC,
        username ASC
    `).all<{
      id: string;
      username: string;
      role: UserRole;
      disabled_at: number | null;
    }>();

    return results.map((row) => ({
      id: row.id,
      username: row.username,
      role: row.role,
      enabled: row.disabled_at === null,
    }));
  }

  async findById(id: string): Promise<StoredContentModelProfile | null> {
    return this.database.prepare(`
      SELECT id, name, base_url, model, encrypted_api_key, enabled, created_at, updated_at
      FROM content_model_profiles
      WHERE id = ?
    `).bind(id).first<StoredContentModelProfile>();
  }

  async assertUsersExist(userIds: string[]): Promise<void> {
    if (userIds.length === 0) return;
    let foundCount = 0;
    for (let offset = 0; offset < userIds.length; offset += USER_LOOKUP_CHUNK_SIZE) {
      const chunk = userIds.slice(offset, offset + USER_LOOKUP_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const { results = [] } = await this.database.prepare(
        `SELECT id FROM users WHERE id IN (${placeholders})`,
      ).bind(...chunk).all<{ id: string }>();
      foundCount += results.length;
    }
    if (foundCount !== userIds.length) {
      throw new ContentModelProfileError("VALIDATION_ERROR", "所选账号中包含不存在的用户，请刷新后重试", 400);
    }
  }

  async create(input: {
    name: string;
    baseUrl: string;
    model: string;
    encryptedApiKey: string;
    enabled: boolean;
    userIds: string[];
    now?: Date;
  }): Promise<ContentModelProfileView> {
    await this.assertUsersExist(input.userIds);
    const nowMs = (input.now ?? new Date()).getTime();
    const id = crypto.randomUUID();
    const statements: D1PreparedStatement[] = [
      this.database.prepare(`
        INSERT INTO content_model_profiles (
          id, name, base_url, model, encrypted_api_key, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        id,
        input.name,
        input.baseUrl,
        input.model,
        input.encryptedApiKey,
        input.enabled ? 1 : 0,
        nowMs,
        nowMs,
      ),
    ];

    for (const userId of input.userIds) {
      statements.push(
        this.database.prepare(`
          INSERT INTO content_model_profile_users (user_id, profile_id, assigned_at)
          VALUES (?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            profile_id = excluded.profile_id,
            assigned_at = excluded.assigned_at
        `).bind(userId, id, nowMs),
      );
    }

    await this.database.batch(statements);
    return {
      id,
      name: input.name,
      baseUrl: input.baseUrl,
      model: input.model,
      keyConfigured: true,
      enabled: input.enabled,
      userIds: [...input.userIds],
      updatedAt: new Date(nowMs).toISOString(),
    };
  }

  async update(
    id: string,
    input: {
      name: string;
      baseUrl: string;
      model: string;
      encryptedApiKey: string;
      enabled: boolean;
      userIds?: string[];
      now?: Date;
    },
  ): Promise<ContentModelProfileView> {
    const nowMs = (input.now ?? new Date()).getTime();
    const updateStatement = this.database.prepare(`
      UPDATE content_model_profiles
      SET name = ?, base_url = ?, model = ?, encrypted_api_key = ?, enabled = ?, updated_at = ?
      WHERE id = ?
    `).bind(
      input.name,
      input.baseUrl,
      input.model,
      input.encryptedApiKey,
      input.enabled ? 1 : 0,
      nowMs,
      id,
    );

    if (input.userIds === undefined) {
      const results = await this.database.batch([
        updateStatement,
        this.database.prepare(`
          SELECT user_id
          FROM content_model_profile_users
          WHERE profile_id = ?
          ORDER BY assigned_at ASC, user_id ASC
        `).bind(id),
      ]);
      if (Number(results[0]?.meta?.changes ?? 0) === 0) {
        throw new ContentModelProfileError("PROFILE_NOT_FOUND", "专属分析模型规则不存在", 404);
      }
      const currentUserIds = ((results[1]?.results ?? []) as Array<{ user_id: string }>).map((row) => row.user_id);
      return {
        id,
        name: input.name,
        baseUrl: input.baseUrl,
        model: input.model,
        keyConfigured: Boolean(input.encryptedApiKey),
        enabled: input.enabled,
        userIds: currentUserIds,
        updatedAt: new Date(nowMs).toISOString(),
      };
    }

    await this.assertUsersExist(input.userIds);
    const statements: D1PreparedStatement[] = [
      updateStatement,
      this.database.prepare(`
        DELETE FROM content_model_profile_users WHERE profile_id = ?
      `).bind(id),
    ];

    for (const userId of input.userIds) {
      statements.push(
        this.database.prepare(`
          INSERT INTO content_model_profile_users (user_id, profile_id, assigned_at)
          VALUES (?, ?, ?)
          ON CONFLICT(user_id) DO UPDATE SET
            profile_id = excluded.profile_id,
            assigned_at = excluded.assigned_at
        `).bind(userId, id, nowMs),
      );
    }

    const results = await this.database.batch(statements);
    if (Number(results[0]?.meta?.changes ?? 0) === 0) {
      throw new ContentModelProfileError("PROFILE_NOT_FOUND", "专属分析模型规则不存在", 404);
    }

    return {
      id,
      name: input.name,
      baseUrl: input.baseUrl,
      model: input.model,
      keyConfigured: Boolean(input.encryptedApiKey),
      enabled: input.enabled,
      userIds: [...input.userIds],
      updatedAt: new Date(nowMs).toISOString(),
    };
  }

  async delete(id: string): Promise<boolean> {
    const results = await this.database.batch([
      this.database.prepare("DELETE FROM content_model_profile_users WHERE profile_id = ?").bind(id),
      this.database.prepare("DELETE FROM content_model_profiles WHERE id = ?").bind(id),
    ]);
    return Number(results[1]?.meta?.changes ?? 0) > 0;
  }
}
