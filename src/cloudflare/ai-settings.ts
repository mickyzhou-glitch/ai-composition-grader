import type { AiModelRole } from "../settings/settings-repository";
import type { RuntimeSettings } from "../settings/settings-service";
import { openSetting } from "./settings-secret";

interface ConfigEnv {
  DB: D1Database;
  AUTH_PROOF_ENCRYPTION_KEY: string;
  VISION_AI_API_KEY?: string;
  CONTENT_AI_API_KEY?: string;
  AI_API_KEY?: string;
}

interface ConfigRow {
  base_url: string;
  model: string;
  encrypted_api_key: string | null;
}

interface ContentProfileConfigRow extends ConfigRow {
  id: string;
}

export interface WorkerAiSettingsOptions {
  userId?: string;
  open?: typeof openSetting;
}

export interface ContentRouteInfo {
  source: "profile" | "default";
  profileId?: string;
  model: string;
}

export async function configuredApiKey(input: {
  encryptedApiKey: string | null;
  roleApiKey?: string;
  legacyApiKey?: string;
  encryptionKey: string;
  open?: typeof openSetting;
}): Promise<string | null> {
  if (input.encryptedApiKey) {
    return (input.open ?? openSetting)(input.encryptedApiKey, input.encryptionKey);
  }
  return input.roleApiKey || input.legacyApiKey || null;
}

export interface WorkerAiSettingsSource {
  getRuntimeConfig(role?: AiModelRole): Promise<RuntimeSettings | null>;
  getLastContentRoute?(): ContentRouteInfo | null;
}

export function createWorkerAiSettingsSource(
  env: ConfigEnv,
  options?: WorkerAiSettingsOptions,
): WorkerAiSettingsSource {
  let lastContentRoute: ContentRouteInfo | null = null;
  const open = options?.open ?? openSetting;

  return {
    getLastContentRoute() {
      return lastContentRoute;
    },
    async getRuntimeConfig(role: AiModelRole = "content") {
      if (role === "content" && options?.userId) {
        const profile = await env.DB.prepare(`
          SELECT p.id, p.base_url, p.model, p.encrypted_api_key
          FROM content_model_profile_users AS pu
          INNER JOIN content_model_profiles AS p ON p.id = pu.profile_id
          WHERE pu.user_id = ? AND p.enabled = 1
        `).bind(options.userId).first<ContentProfileConfigRow>();

        if (profile) {
          lastContentRoute = {
            source: "profile",
            profileId: profile.id,
            model: profile.model,
          };
          if (!profile.encrypted_api_key) {
            return null;
          }
          let apiKey: string;
          try {
            apiKey = (await open(profile.encrypted_api_key, env.AUTH_PROOF_ENCRYPTION_KEY)).trim();
          } catch {
            return null;
          }
          return apiKey
            ? {
                baseUrl: profile.base_url,
                model: profile.model,
                apiKey,
              }
            : null;
        }
      }

      const settings = await env.DB.prepare(
        "SELECT base_url, model, encrypted_api_key FROM settings WHERE role = ?",
      ).bind(role).first<ConfigRow>();
      if (!settings) {
        if (role === "content") lastContentRoute = null;
        return null;
      }
      if (role === "content") {
        lastContentRoute = {
          source: "default",
          model: settings.model,
        };
      }
      const apiKey = await configuredApiKey({
        encryptedApiKey: settings.encrypted_api_key,
        roleApiKey: role === "vision" ? env.VISION_AI_API_KEY : env.CONTENT_AI_API_KEY,
        legacyApiKey: env.AI_API_KEY,
        encryptionKey: env.AUTH_PROOF_ENCRYPTION_KEY,
        open,
      });
      return apiKey ? {
        baseUrl: settings.base_url,
        model: settings.model,
        apiKey,
      } : null;
    },
  };
}
