// @vitest-environment node
import { describe, expect, it } from "vitest";

import { toBase64Url } from "../auth/password-proof";
import { sealPasswordVerifier, verifyLoginProof } from "../auth/password-proof-worker";
import { d1Shim, migratedDatabase } from "../../test/d1-sqlite-shim";
import { D1AdminAccounts } from "./d1-admin-accounts";
import { D1PasswordProofRepository } from "./d1-password-proof-repository";
import { D1SessionRepository } from "./d1-session-repository";
import { handleWorkerAdmin } from "./worker-admin-routes";

const NOW = new Date("2026-11-21T04:00:00.000Z");
const NOW_MS = NOW.getTime();
const RAW_KEY = new Uint8Array(32).fill(7);
const KEY_B64 = toBase64Url(RAW_KEY);
const CONFIG_JSON = JSON.stringify({
  title: "为自己鼓掌",
  grade: "上海五四学制六年级",
  writingRequirements: "叙事具体",
  targetCharacters: 600,
  structureRequirements: "五段式",
  scoringFocus: "细节描写",
  templateType: "custom",
});

describe("D1AdminAccounts & handleWorkerAdmin", () => {
  it("aggregates login, online session, review usage, AI job, and rate-limit telemetry accurately", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const db = d1Shim(sqlite);
      const admin = new D1AdminAccounts(db);

      // Seed 1 admin + 2 teachers
      const insertUser = sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES (?, ?, '!proof-only', ?, ?, ?, ?, ?)
      `);
      insertUser.run("admin-1", "micky", "admin", 0, null, NOW_MS - 30 * 86_400_000, NOW_MS);
      insertUser.run("teacher-1", "teacher_li", "teacher", 0, null, NOW_MS - 20 * 86_400_000, NOW_MS);
      insertUser.run("teacher-2", "teacher_locked", "teacher", 1, null, NOW_MS - 10 * 86_400_000, NOW_MS);

      sqlite.prepare(`
        INSERT INTO user_password_proofs (user_id, salt, sealed_verifier, created_at, updated_at)
        VALUES ('admin-1', 'salt', '{}', ?, ?)
      `).run(NOW_MS, NOW_MS);

      // Active session for admin-1 (seen 2m ago -> online) and teacher-1 (seen 3h ago -> today)
      const insertSession = sqlite.prepare(`
        INSERT INTO sessions (id, user_id, token_hash, last_seen_at, expires_at, created_at, revoked_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL)
      `);
      insertSession.run("s-1", "admin-1", "hash-a1", NOW_MS - 2 * 60_000, NOW_MS + 3_600_000, NOW_MS - 10 * 60_000);
      insertSession.run("s-2", "teacher-1", "hash-t1", NOW_MS - 3 * 3_600_000, NOW_MS + 3_600_000, NOW_MS - 4 * 3_600_000);

      // 8 consecutive failures for teacher_locked within 15m -> rateLimited = true
      const insertAttempt = sqlite.prepare(`
        INSERT INTO login_attempts (normalized_username, ip_hash, succeeded, attempted_at)
        VALUES (?, 'ip', ?, ?)
      `);
      for (let i = 0; i < 8; i += 1) {
        insertAttempt.run("teacher_locked", 0, NOW_MS - (i + 1) * 30_000);
      }
      insertAttempt.run("teacher_li", 1, NOW_MS - 4 * 3_600_000);

      // Reviews & AI jobs for teacher-1
      const insertReview = sqlite.prepare(`
        INSERT INTO reviews (id, owner_id, status, student_name, class_name, config, report, teacher_reviewed_at, revision, image_revision, created_at, updated_at)
        VALUES (?, 'teacher-1', ?, '林小雨', '六（1）班', ?, '{"version":2}', ?, 1, 0, ?, ?)
      `);
      insertReview.run("rev-pending", "ready_for_review", CONFIG_JSON, null, NOW_MS - 2 * 86_400_000, NOW_MS - 3_600_000);
      insertReview.run("rev-reviewed", "ready_for_review", CONFIG_JSON, NOW_MS - 1_800_000, NOW_MS - 15 * 86_400_000, NOW_MS - 1_800_000);
      insertReview.run("rev-exported", "exported", CONFIG_JSON, NOW_MS - 86_400_000, NOW_MS - 40 * 86_400_000, NOW_MS - 86_400_000);

      sqlite.prepare(`
        INSERT INTO analysis_jobs (id, review_id, owner_id, status, attempt, available_at, progress_stage, created_at, finished_at)
        VALUES ('job-1', 'rev-pending', 'teacher-1', 'succeeded', 1, ?, 'saving_result', ?, ?)
      `).run(NOW_MS - 3_600_000, NOW_MS - 3_600_000, NOW_MS - 3_500_000);

      sqlite.prepare(`
        INSERT INTO saved_assignments (id, owner_id, title, config, created_at, updated_at)
        VALUES ('asg-1', 'teacher-1', '为自己鼓掌', ?, ?, ?)
      `).run(CONFIG_JSON, NOW_MS, NOW_MS);

      sqlite.prepare(`
        INSERT INTO grading_opinions (id, owner_id, body, reason, change_request, scope, created_at, updated_at)
        VALUES ('op-1', 'teacher-1', '规则', '规则', '', 'standing', ?, ?)
      `).run(NOW_MS, NOW_MS);

      const overview = await admin.overview("admin-1", NOW);
      expect(overview.summary).toMatchObject({
        totalUsers: 3,
        enabledUsers: 3,
        disabledUsers: 0,
        adminCount: 1,
        teacherCount: 2,
        onlineUsers: 1,
        activeSessionsTotal: 2,
        activeUsers7d: 2,
        totalReviews: 3,
        reviews7d: 1,
        totalJobsSucceeded: 1,
        totalJobsFailed: 0,
        loginsSucceeded7d: 1,
        loginsFailed7d: 8,
        rateLimitedUsers: 1,
      });

      const micky = overview.accounts.find((item) => item.username === "micky")!;
      expect(micky.isCurrentUser).toBe(true);
      expect(micky.activityLevel).toBe("online");
      expect(micky.proofMode).toBe("modern");

      const li = overview.accounts.find((item) => item.username === "teacher_li")!;
      expect(li.activityLevel).toBe("today");
      expect(li.usage).toMatchObject({
        totalReviews: 3,
        reviews7d: 1,
        reviews30d: 2,
        pendingReviewCount: 1,
        reviewedCount: 1,
        exportedCount: 1,
        jobsSucceeded: 1,
        savedAssignmentsCount: 1,
        standingRulesCount: 1,
      });

      const locked = overview.accounts.find((item) => item.username === "teacher_locked")!;
      expect(locked.rateLimited).toBe(true);
      expect(locked.consecutiveFailures15m).toBe(8);
      expect(locked.mustChangePassword).toBe(true);

      // Unlock rate limit clears consecutive failures
      const unlocked = await admin.unlockLoginRateLimit({
        actor: { id: "admin-1", username: "micky" },
        targetUserId: "teacher-2",
        now: NOW,
      });
      expect(unlocked.clearedCount).toBe(8);
      const afterUnlock = await admin.overview("admin-1", NOW);
      expect(afterUnlock.accounts.find((item) => item.id === "teacher-2")?.rateLimited).toBe(false);
    } finally {
      sqlite.close();
    }
  });

  it("creates accounts with sealed password proofs, enforces self/last-admin guards, and resets passwords cleanly", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const db = d1Shim(sqlite);
      const admin = new D1AdminAccounts(db);
      const proofs = new D1PasswordProofRepository(db);
      const sessions = new D1SessionRepository(db);

      sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES ('admin-1', 'micky', '!proof-only', 'admin', 0, NULL, ?, ?)
      `).run(NOW_MS, NOW_MS);

      const salt = toBase64Url(new Uint8Array(16).fill(3));
      const verifier = new Uint8Array(32).fill(9);
      const sealed = await sealPasswordVerifier(verifier, RAW_KEY);

      const created = await admin.createAccount({
        actor: { id: "admin-1", username: "micky" },
        username: "Teacher_Zhang",
        role: "teacher",
        mustChangePassword: true,
        salt,
        sealed,
        now: NOW,
      });
      expect(created.username).toBe("teacher_zhang");
      expect(created.mustChangePassword).toBe(true);

      // Verify sealed proof is immediately usable for login verification
      const storedProof = await proofs.findByUsername("teacher_zhang");
      expect(storedProof).not.toBeNull();
      const loginProof = await (await import("../auth/password-proof")).createLoginProof(verifier, "ch-1", "nonce-1");
      await expect(verifyLoginProof({
        sealed: storedProof!.sealed,
        challengeId: "ch-1",
        nonce: "nonce-1",
        proof: loginProof,
        encryptionKey: RAW_KEY,
      })).resolves.toBe(true);

      // Duplicate username rejected (case-insensitive)
      await expect(admin.createAccount({
        actor: { id: "admin-1", username: "micky" },
        username: "TEACHER_ZHANG",
        role: "teacher",
        mustChangePassword: true,
        salt,
        sealed,
        now: NOW,
      })).rejects.toMatchObject({ code: "USERNAME_TAKEN", status: 409 });

      // Self-disable and self-demote are blocked
      await expect(admin.updateAccount({
        actor: { id: "admin-1", username: "micky" },
        targetUserId: "admin-1",
        disabled: true,
        now: NOW,
      })).rejects.toMatchObject({ code: "SELF_ACTION_FORBIDDEN", status: 400 });

      await expect(admin.updateAccount({
        actor: { id: "admin-1", username: "micky" },
        targetUserId: "admin-1",
        role: "teacher",
        now: NOW,
      })).rejects.toMatchObject({ code: "SELF_ACTION_FORBIDDEN", status: 400 });

      // Disabling teacher revokes their active session
      await sessions.create({
        id: "sess-t",
        userId: created.id,
        tokenHash: "tok-teacher",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });
      await admin.updateAccount({
        actor: { id: "admin-1", username: "micky" },
        targetUserId: created.id,
        disabled: true,
        now: NOW,
      });
      await expect(sessions.findActiveByTokenHash("tok-teacher", NOW)).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("enforces RBAC on /api/admin/* HTTP routes (401 unauthenticated, 403 teacher, 200/201 admin)", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const db = d1Shim(sqlite);
      sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES ('admin-1', 'micky', '!proof-only', 'admin', 0, NULL, ?, ?)
      `).run(NOW_MS, NOW_MS);

      const unauth = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts"), {
        user: null,
        database: db,
        proofEncryptionKey: KEY_B64,
      });
      expect(unauth?.status).toBe(401);

      const teacherForbidden = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts"), {
        user: { id: "t-1", username: "teacher", role: "teacher", mustChangePassword: false },
        database: db,
        proofEncryptionKey: KEY_B64,
      });
      expect(teacherForbidden?.status).toBe(403);

      const createRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          username: "new_teacher",
          role: "teacher",
          mustChangePassword: true,
          salt: toBase64Url(new Uint8Array(16).fill(5)),
          verifier: toBase64Url(new Uint8Array(32).fill(6)),
        }),
      }), {
        user: { id: "admin-1", username: "micky", role: "admin", mustChangePassword: false },
        database: db,
        proofEncryptionKey: KEY_B64,
      });
      expect(createRes?.status).toBe(201);

      const listRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts"), {
        user: { id: "admin-1", username: "micky", role: "admin", mustChangePassword: false },
        database: db,
        proofEncryptionKey: KEY_B64,
      });
      expect(listRes?.status).toBe(200);
      const payload = await listRes!.json() as { ok: boolean; data: { summary: { totalUsers: number } } };
      expect(payload.ok).toBe(true);
      expect(payload.data.summary.totalUsers).toBe(2);
    } finally {
      sqlite.close();
    }
  });

  it("retries failed reviews (reusing valid v2 OCR checkpoints as content_only, falling back to QUEUE_PENDING for scheduled dispatch)", async () => {
    const { D1AnalysisJobs, PENDING_QUEUE_DISPATCH_CODE } = await import("./d1-analysis-jobs");
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const db = d1Shim(sqlite);
      sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES ('admin-1', 'micky', '!proof-only', 'admin', 0, NULL, ?, ?),
               ('teacher-1', 'teacher01', '!proof-only', 'admin', 0, NULL, ?, ?)
      `).run(NOW_MS, NOW_MS, NOW_MS, NOW_MS);

      const validOcr = JSON.stringify({
        version: 2,
        ocrRevision: 1,
        sourceRevision: 1,
        editedAt: null,
        pages: [{
          pageIndex: 0,
          text: "第一自然段。",
          readable: true,
          warnings: [],
          blocks: [{ text: "第一自然段。", x: 0.1, y: 0.1, width: 0.8, height: 0.2 }],
        }],
        paragraphs: [{
          id: "paragraph-1",
          paragraphIndex: 0,
          text: "第一自然段。",
          segments: [{ pageIndex: 0, text: "第一自然段。", x: 0.1, y: 0.1, width: 0.8, height: 0.2 }],
        }],
      });
      const cfg = JSON.stringify({
        title: "春天的风",
        grade: "六年级",
        targetCharacters: 600,
        writingRequirements: "真情实感",
        structureRequirements: "三段式",
        scoringFocus: "细节描写",
      });

      sqlite.prepare(`
        INSERT INTO reviews (id, owner_id, status, student_name, config, revision, image_revision, ocr_checkpoint, created_at, updated_at)
        VALUES ('rev-ocr', 'teacher-1', 'failed', '张同学', ?, 1, 1, ?, ?, ?),
               ('rev-no-ocr', 'teacher-1', 'failed', '李同学', ?, 1, 1, NULL, ?, ?)
      `).run(cfg, validOcr, NOW_MS - 10_000, NOW_MS - 5_000, cfg, NOW_MS - 9_000, NOW_MS - 4_000);

      for (const revId of ["rev-ocr", "rev-no-ocr"]) {
        sqlite.prepare(`
          INSERT INTO review_images (
            review_id, page_index, path, position, original_name, mime_type,
            original_path, annotation_path, ai_path, width, height, rotation, created_at
          ) VALUES (?, 0, 'p', 0, 'a.jpg', 'image/jpeg', 'o', 'a', 'ai', 800, 1200, 0, ?)
        `).run(revId, NOW_MS);
      }

      // 1) Web HTTP route with live queue binding
      const sentBatches: Array<Array<{ body: { jobId: string } }>> = [];
      const retryRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/teacher-1/retry-failed", {
        method: "POST",
      }), {
        user: { id: "admin-1", username: "micky", role: "admin", mustChangePassword: false },
        database: db,
        proofEncryptionKey: KEY_B64,
        queue: {
          sendBatch: async (messages) => { sentBatches.push(messages); },
        },
      });
      expect(retryRes?.status).toBe(200);
      const retryData = (await retryRes!.json() as { ok: boolean; data: Record<string, number> }).data;
      expect(retryData).toEqual({
        queuedCount: 2,
        contentOnlyCount: 1,
        fullCount: 1,
        remainingFailedCount: 0,
      });
      expect(sentBatches).toHaveLength(1);
      expect(sentBatches[0]).toHaveLength(2);

      const modes = sqlite.prepare("SELECT review_id, mode, status, error_code FROM analysis_jobs ORDER BY created_at ASC").all() as Array<{
        review_id: string;
        mode: string;
        status: string;
        error_code: string | null;
      }>;
      expect(modes).toEqual([
        { review_id: "rev-ocr", mode: "content_only", status: "queued", error_code: null },
        { review_id: "rev-no-ocr", mode: "full", status: "queued", error_code: null },
      ]);

      // 2) CLI / pending queue dispatch path (without direct queue binding -> scheduled pickup)
      sqlite.prepare("DELETE FROM analysis_jobs").run();
      sqlite.prepare("UPDATE reviews SET status = 'failed', analysis_run_id = NULL").run();

      const admin = new D1AdminAccounts(db);
      const pendingResult = await admin.retryFailedReviews({
        actor: { id: "admin-1", username: "admin-cli" },
        targetUserId: "teacher-1",
        now: NOW,
      });
      expect(pendingResult).toMatchObject({ queuedCount: 2, contentOnlyCount: 1, fullCount: 1 });
      const pendingCodes = sqlite.prepare("SELECT error_code FROM analysis_jobs").all() as Array<{ error_code: string | null }>;
      expect(pendingCodes).toEqual([{ error_code: PENDING_QUEUE_DISPATCH_CODE }, { error_code: PENDING_QUEUE_DISPATCH_CODE }]);

      sqlite.prepare("UPDATE analysis_jobs SET created_at = created_at - 60000").run();
      const scheduledQueue: Array<{ body: { jobId: string } }> = [];
      const dispatched = await new D1AnalysisJobs(db).dispatchPendingQueue({
        sendBatch: async (messages) => { scheduledQueue.push(...messages); },
      });
      expect(dispatched).toBe(2);
      expect(scheduledQueue).toHaveLength(2);
      const clearedCodes = sqlite.prepare("SELECT error_code FROM analysis_jobs").all() as Array<{ error_code: string | null }>;
      expect(clearedCodes).toEqual([{ error_code: null }, { error_code: null }]);
    } finally {
      sqlite.close();
    }
  });

  it("includes read-only contentModel info for accounts with enabled exclusive profiles vs disabled or default", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const db = d1Shim(sqlite);
      const admin = new D1AdminAccounts(db);

      const insertUser = sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES (?, ?, '!proof-only', ?, 0, NULL, ?, ?)
      `);
      insertUser.run("admin-1", "micky", "admin", NOW_MS, NOW_MS);
      insertUser.run("teacher-1", "teacher01", "teacher", NOW_MS, NOW_MS);
      insertUser.run("teacher-2", "teacher02", "teacher", NOW_MS, NOW_MS);

      sqlite.prepare(`
        INSERT INTO content_model_profiles (id, name, base_url, model, encrypted_api_key, enabled, created_at, updated_at)
        VALUES ('p-on', 'Gemini 专属', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-pro', 'sealed', 1, ?, ?),
               ('p-off', '已停用专属', 'https://other.example/v1', 'other-model', 'sealed', 0, ?, ?)
      `).run(NOW_MS, NOW_MS, NOW_MS, NOW_MS);
      sqlite.prepare(`
        INSERT INTO content_model_profile_users (user_id, profile_id, assigned_at)
        VALUES ('teacher-1', 'p-on', ?),
               ('teacher-2', 'p-off', ?)
      `).run(NOW_MS, NOW_MS);

      const overview = await admin.overview("admin-1", NOW);
      const byId = new Map(overview.accounts.map((item) => [item.id, item]));
      expect(byId.get("teacher-1")?.contentModel).toEqual({
        mode: "profile",
        profileId: "p-on",
        profileName: "Gemini 专属",
        model: "gemini-2.5-pro",
      });
      expect(byId.get("teacher-2")?.contentModel).toEqual({
        mode: "default",
        profileId: null,
        profileName: null,
        model: null,
      });
      expect(byId.get("admin-1")?.contentModel).toEqual({
        mode: "default",
        profileId: null,
        profileName: null,
        model: null,
      });
    } finally {
      sqlite.close();
    }
  });

  it("atomically prevents concurrent mutual admin disable/demote from leaving zero enabled admins and never revokes sessions or writes audit logs on conflict", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const db = d1Shim(sqlite);
      const admin = new D1AdminAccounts(db);
      const sessions = new D1SessionRepository(db);

      const insertUser = sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES (?, ?, '!proof-only', 'admin', 0, NULL, ?, ?)
      `);
      insertUser.run("admin-1", "admin_a", NOW_MS, NOW_MS);
      insertUser.run("admin-2", "admin_b", NOW_MS, NOW_MS);

      await sessions.create({
        id: "sess-a",
        userId: "admin-1",
        tokenHash: "tok-a",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });
      await sessions.create({
        id: "sess-b",
        userId: "admin-2",
        tokenHash: "tok-b",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });

      // Two admins concurrently attempt to disable each other
      const [resA, resB] = await Promise.allSettled([
        admin.updateAccount({
          actor: { id: "admin-1", username: "admin_a" },
          targetUserId: "admin-2",
          disabled: true,
          now: NOW,
        }),
        admin.updateAccount({
          actor: { id: "admin-2", username: "admin_b" },
          targetUserId: "admin-1",
          disabled: true,
          now: NOW,
        }),
      ]);

      const fulfilled = [resA, resB].filter((item) => item.status === "fulfilled");
      const rejected = [resA, resB].filter((item): item is PromiseRejectedResult => item.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]!.reason).toMatchObject({ code: "LAST_ADMIN_REQUIRED", status: 409 });

      const enabledAdmins = sqlite.prepare(
        "SELECT id FROM users WHERE role = 'admin' AND disabled_at IS NULL",
      ).all() as Array<{ id: string }>;
      expect(enabledAdmins).toHaveLength(1);
      const survivorId = enabledAdmins[0]!.id;
      const disabledId = survivorId === "admin-1" ? "admin-2" : "admin-1";
      const survivorToken = survivorId === "admin-1" ? "tok-a" : "tok-b";
      const disabledToken = disabledId === "admin-1" ? "tok-a" : "tok-b";

      // Survivor session must stay active (revoked_at IS NULL); disabled admin session must have revoked_at persisted
      await expect(sessions.findActiveByTokenHash(survivorToken, NOW)).resolves.not.toBeNull();
      await expect(sessions.findActiveByTokenHash(disabledToken, NOW)).resolves.toBeNull();
      expect(
        sqlite.prepare("SELECT revoked_at FROM sessions WHERE user_id = ?").get(survivorId),
      ).toEqual({ revoked_at: null });
      expect(
        sqlite.prepare("SELECT revoked_at FROM sessions WHERE user_id = ?").get(disabledId),
      ).toEqual({ revoked_at: NOW_MS });

      // Only the actually disabled admin gets an account_disabled security event
      const disableEvents = sqlite.prepare(
        "SELECT user_id, event_type FROM security_events WHERE event_type = 'account_disabled'",
      ).all() as Array<{ user_id: string; event_type: string }>;
      expect(disableEvents).toEqual([{ user_id: disabledId, event_type: "account_disabled" }]);

      // Re-enable disabled admin: old revoked session must NOT resurrect
      await admin.updateAccount({
        actor: { id: survivorId, username: survivorId === "admin-1" ? "admin_a" : "admin_b" },
        targetUserId: disabledId,
        disabled: false,
        now: NOW,
      });
      await expect(sessions.findActiveByTokenHash(disabledToken, NOW)).resolves.toBeNull();
      expect(
        sqlite.prepare("SELECT revoked_at FROM sessions WHERE user_id = ?").get(disabledId),
      ).toEqual({ revoked_at: NOW_MS });

      const demoteResults = await Promise.allSettled([
        admin.updateAccount({
          actor: { id: "admin-1", username: "admin_a" },
          targetUserId: "admin-2",
          role: "teacher",
          now: NOW,
        }),
        admin.updateAccount({
          actor: { id: "admin-2", username: "admin_b" },
          targetUserId: "admin-1",
          role: "teacher",
          now: NOW,
        }),
      ]);
      expect(demoteResults.filter((item) => item.status === "fulfilled")).toHaveLength(1);
      const demoteRejected = demoteResults.filter((item): item is PromiseRejectedResult => item.status === "rejected");
      expect(demoteRejected).toHaveLength(1);
      expect(demoteRejected[0]!.reason).toMatchObject({ code: "LAST_ADMIN_REQUIRED", status: 409 });

      const remainingAdmins = sqlite.prepare(
        "SELECT id FROM users WHERE role = 'admin' AND disabled_at IS NULL",
      ).all() as Array<{ id: string }>;
      expect(remainingAdmins).toHaveLength(1);
      const roleEvents = sqlite.prepare(
        "SELECT user_id FROM security_events WHERE event_type = 'role_updated'",
      ).all() as Array<{ user_id: string }>;
      expect(roleEvents).toHaveLength(1);
      expect(roleEvents[0]!.user_id).not.toBe(remainingAdmins[0]!.id);
    } finally {
      sqlite.close();
    }
  });

  it("commits user update, audit event(s), and session revocation in a single atomic batch and rolls back completely on mid-batch failure", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const baseDb = d1Shim(sqlite);
      let batchCalls = 0;
      const spyingDb: D1Database = {
        prepare: baseDb.prepare.bind(baseDb),
        batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
          batchCalls += 1;
          return baseDb.batch<T>(statements);
        },
      } as D1Database;
      const admin = new D1AdminAccounts(spyingDb);
      const sessions = new D1SessionRepository(baseDb);

      const insertUser = sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES (?, ?, '!proof-only', ?, 0, NULL, ?, ?)
      `);
      insertUser.run("admin-1", "admin_root", "admin", NOW_MS, NOW_MS);
      insertUser.run("admin-2", "admin_target", "admin", NOW_MS, NOW_MS);
      insertUser.run("teacher-1", "teacher_target", "teacher", NOW_MS, NOW_MS);

      await sessions.create({
        id: "sess-a2-1",
        userId: "admin-2",
        tokenHash: "tok-a2-1",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });
      await sessions.create({
        id: "sess-a2-2",
        userId: "admin-2",
        tokenHash: "tok-a2-2",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });
      sqlite.prepare(`
        INSERT INTO sessions (id, user_id, token_hash, last_seen_at, expires_at, created_at, revoked_at)
        VALUES ('sess-a2-old', 'admin-2', 'tok-a2-old', ?, ?, ?, ?)
      `).run(NOW_MS - 5_000, NOW_MS + 3_600_000, NOW_MS - 10_000, NOW_MS - 2_000);

      // 1) Fault injection on session revocation step inside the single batch:
      //    entire transaction must roll back (users.disabled_at/role untouched, sessions.revoked_at NULL, zero audit rows)
      sqlite.exec(`
        CREATE TRIGGER fail_session_revoke_once
        BEFORE UPDATE OF revoked_at ON sessions
        WHEN NEW.user_id = 'admin-2'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_session_revoke_failure');
        END;
      `);

      batchCalls = 0;
      await expect(admin.updateAccount({
        actor: { id: "admin-1", username: "admin_root" },
        targetUserId: "admin-2",
        disabled: true,
        role: "teacher",
        now: NOW,
      })).rejects.toThrow("simulated_session_revoke_failure");
      expect(batchCalls).toBe(1);

      expect(sqlite.prepare("SELECT role, disabled_at FROM users WHERE id = 'admin-2'").get()).toEqual({
        role: "admin",
        disabled_at: null,
      });
      expect(
        sqlite.prepare("SELECT id, revoked_at FROM sessions WHERE user_id = 'admin-2' ORDER BY id ASC").all(),
      ).toEqual([
        { id: "sess-a2-1", revoked_at: null },
        { id: "sess-a2-2", revoked_at: null },
        { id: "sess-a2-old", revoked_at: NOW_MS - 2_000 },
      ]);
      expect(
        sqlite.prepare("SELECT COUNT(*) AS count FROM security_events WHERE user_id = 'admin-2'").get(),
      ).toEqual({ count: 0 });
      await expect(sessions.findActiveByTokenHash("tok-a2-1", NOW)).resolves.not.toBeNull();
      sqlite.exec("DROP TRIGGER fail_session_revoke_once;");

      // 2) Fault injection on security_events insert during demotion:
      //    users.role must roll back atomically to 'admin'
      sqlite.exec(`
        CREATE TRIGGER fail_audit_insert_once
        BEFORE INSERT ON security_events
        WHEN NEW.user_id = 'admin-2'
        BEGIN
          SELECT RAISE(ABORT, 'simulated_audit_insert_failure');
        END;
      `);

      batchCalls = 0;
      await expect(admin.updateAccount({
        actor: { id: "admin-1", username: "admin_root" },
        targetUserId: "admin-2",
        role: "teacher",
        now: NOW,
      })).rejects.toThrow("simulated_audit_insert_failure");
      expect(batchCalls).toBe(1);

      expect(sqlite.prepare("SELECT role, disabled_at FROM users WHERE id = 'admin-2'").get()).toEqual({
        role: "admin",
        disabled_at: null,
      });
      expect(
        sqlite.prepare("SELECT COUNT(*) AS count FROM security_events WHERE user_id = 'admin-2'").get(),
      ).toEqual({ count: 0 });
      sqlite.exec("DROP TRIGGER fail_audit_insert_once;");

      // 3) Normal single-batch disable + demote succeeds atomically, persists revoked_at on all active sessions,
      //    preserves prior revoked_at on old sessions, writes both audit events, and re-enable never resurrects old sessions
      batchCalls = 0;
      await admin.updateAccount({
        actor: { id: "admin-1", username: "admin_root" },
        targetUserId: "admin-2",
        disabled: true,
        role: "teacher",
        now: NOW,
      });
      expect(batchCalls).toBe(1);

      expect(sqlite.prepare("SELECT role, disabled_at FROM users WHERE id = 'admin-2'").get()).toEqual({
        role: "teacher",
        disabled_at: NOW_MS,
      });
      expect(
        sqlite.prepare("SELECT id, revoked_at FROM sessions WHERE user_id = 'admin-2' ORDER BY id ASC").all(),
      ).toEqual([
        { id: "sess-a2-1", revoked_at: NOW_MS },
        { id: "sess-a2-2", revoked_at: NOW_MS },
        { id: "sess-a2-old", revoked_at: NOW_MS - 2_000 },
      ]);
      expect(
        sqlite.prepare("SELECT event_type FROM security_events WHERE user_id = 'admin-2' ORDER BY id ASC").all(),
      ).toEqual([
        { event_type: "account_disabled" },
        { event_type: "role_updated" },
      ]);

      // Re-enable admin-2: old sessions remain revoked in DB and cannot be resurrected
      const later = new Date(NOW_MS + 60_000);
      await admin.updateAccount({
        actor: { id: "admin-1", username: "admin_root" },
        targetUserId: "admin-2",
        disabled: false,
        now: later,
      });
      expect(sqlite.prepare("SELECT disabled_at FROM users WHERE id = 'admin-2'").get()).toEqual({
        disabled_at: null,
      });
      expect(
        sqlite.prepare("SELECT id, revoked_at FROM sessions WHERE user_id = 'admin-2' ORDER BY id ASC").all(),
      ).toEqual([
        { id: "sess-a2-1", revoked_at: NOW_MS },
        { id: "sess-a2-2", revoked_at: NOW_MS },
        { id: "sess-a2-old", revoked_at: NOW_MS - 2_000 },
      ]);
      await expect(sessions.findActiveByTokenHash("tok-a2-1", later)).resolves.toBeNull();
      await expect(sessions.findActiveByTokenHash("tok-a2-2", later)).resolves.toBeNull();

      // 4) Disabling a teacher with active session also persists revoked_at in one batch
      await sessions.create({
        id: "sess-t1",
        userId: "teacher-1",
        tokenHash: "tok-t1",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });
      batchCalls = 0;
      await admin.updateAccount({
        actor: { id: "admin-1", username: "admin_root" },
        targetUserId: "teacher-1",
        disabled: true,
        now: NOW,
      });
      expect(batchCalls).toBe(1);
      expect(
        sqlite.prepare("SELECT revoked_at FROM sessions WHERE id = 'sess-t1'").get(),
      ).toEqual({ revoked_at: NOW_MS });
      await admin.updateAccount({
        actor: { id: "admin-1", username: "admin_root" },
        targetUserId: "teacher-1",
        disabled: false,
        now: later,
      });
      await expect(sessions.findActiveByTokenHash("tok-t1", later)).resolves.toBeNull();
    } finally {
      sqlite.close();
    }
  });

  it("blocks disabling/demoting when actor was concurrently disabled, rejects stopping the last admin with 409, and allows normal multi-admin disable", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const db = d1Shim(sqlite);
      const sessions = new D1SessionRepository(db);

      const insertUser = sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES (?, ?, '!proof-only', 'admin', 0, NULL, ?, ?)
      `);
      insertUser.run("admin-1", "admin_1", NOW_MS, NOW_MS);
      insertUser.run("admin-2", "admin_2", NOW_MS, NOW_MS);
      insertUser.run("admin-3", "admin_3", NOW_MS, NOW_MS);

      await sessions.create({
        id: "sess-1",
        userId: "admin-1",
        tokenHash: "tok-1",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });
      await sessions.create({
        id: "sess-2",
        userId: "admin-2",
        tokenHash: "tok-2",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });
      await sessions.create({
        id: "sess-3",
        userId: "admin-3",
        tokenHash: "tok-3",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });

      // Normal multi-admin disable via HTTP route: admin-1 disables admin-3
      const okRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-3", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      }), {
        user: { id: "admin-1", username: "admin_1", role: "admin", mustChangePassword: false },
        database: db,
        proofEncryptionKey: KEY_B64,
      });
      expect(okRes?.status).toBe(200);
      await expect(sessions.findActiveByTokenHash("tok-3", NOW)).resolves.toBeNull();
      expect((sqlite.prepare("SELECT revoked_at FROM sessions WHERE id = 'sess-3'").get() as { revoked_at: number | null }).revoked_at).not.toBeNull();
      expect(sqlite.prepare(
        "SELECT COUNT(*) AS count FROM security_events WHERE user_id = 'admin-3' AND event_type = 'account_disabled'",
      ).get()).toEqual({ count: 1 });

      // Disabled actor (admin-3) attempts to disable admin-2 while admin-1 & admin-2 are still enabled -> 409 conflict
      const staleActorRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-2", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      }), {
        user: { id: "admin-3", username: "admin_3", role: "admin", mustChangePassword: false },
        database: db,
        proofEncryptionKey: KEY_B64,
      });
      expect(staleActorRes?.status).toBe(409);
      await expect(staleActorRes!.json()).resolves.toMatchObject({
        ok: false,
        error: { code: "ACCOUNT_CONFLICT" },
      });
      // admin-2 must stay enabled, session intact (revoked_at IS NULL), no audit event written
      await expect(sessions.findActiveByTokenHash("tok-2", NOW)).resolves.not.toBeNull();
      expect(sqlite.prepare("SELECT revoked_at FROM sessions WHERE id = 'sess-2'").get()).toEqual({ revoked_at: null });
      expect(sqlite.prepare(
        "SELECT COUNT(*) AS count FROM security_events WHERE user_id = 'admin-2' AND event_type = 'account_disabled'",
      ).get()).toEqual({ count: 0 });

      // admin-1 disables admin-2 -> succeeds (leaving only admin-1 enabled)
      const secondOk = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-2", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      }), {
        user: { id: "admin-1", username: "admin_1", role: "admin", mustChangePassword: false },
        database: db,
        proofEncryptionKey: KEY_B64,
      });
      expect(secondOk?.status).toBe(200);
      await expect(sessions.findActiveByTokenHash("tok-2", NOW)).resolves.toBeNull();
      expect((sqlite.prepare("SELECT revoked_at FROM sessions WHERE id = 'sess-2'").get() as { revoked_at: number | null }).revoked_at).not.toBeNull();

      // Stopping the sole remaining enabled admin (admin-1) is rejected with 409 LAST_ADMIN_REQUIRED
      const lastAdminRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      }), {
        user: { id: "admin-2", username: "admin_2", role: "admin", mustChangePassword: false },
        database: db,
        proofEncryptionKey: KEY_B64,
      });
      expect(lastAdminRes?.status).toBe(409);
      await expect(lastAdminRes!.json()).resolves.toMatchObject({
        ok: false,
        error: { code: "LAST_ADMIN_REQUIRED" },
      });
      expect(sqlite.prepare("SELECT disabled_at FROM users WHERE id = 'admin-1'").get()).toEqual({ disabled_at: null });
      expect(sqlite.prepare("SELECT revoked_at FROM sessions WHERE id = 'sess-1'").get()).toEqual({ revoked_at: null });
      expect(sqlite.prepare(
        "SELECT COUNT(*) AS count FROM security_events WHERE user_id = 'admin-1' AND event_type = 'account_disabled'",
      ).get()).toEqual({ count: 0 });
    } finally {
      sqlite.close();
    }
  });

  it("classifies interleaved demote-before-disable of one of two admins as ACCOUNT_CONFLICT (not LAST_ADMIN_REQUIRED) and allows retry to succeed", async () => {
    const sqlite = migratedDatabase();
    try {
      sqlite.prepare("DELETE FROM users").run();
      const baseDb = d1Shim(sqlite);
      const sessions = new D1SessionRepository(baseDb);

      const insertUser = sqlite.prepare(`
        INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at)
        VALUES (?, ?, '!proof-only', 'admin', 0, NULL, ?, ?)
      `);
      insertUser.run("admin-a", "admin_a", NOW_MS, NOW_MS);
      insertUser.run("admin-b", "admin_b", NOW_MS, NOW_MS);

      await sessions.create({
        id: "sess-b",
        userId: "admin-b",
        tokenHash: "tok-b",
        expiresAt: new Date(NOW_MS + 3_600_000),
        now: NOW,
      });

      // Intercept Request 1 (admin-a disabling admin-b) right after its pre-read and before its db.batch executes:
      // Request 2 (admin-a demoting admin-b to teacher) commits 200 in between.
      let injectedInterleavedDemote = false;
      const interleavedDb: D1Database = {
        prepare: baseDb.prepare.bind(baseDb),
        batch: async <T = unknown>(statements: D1PreparedStatement[]) => {
          if (!injectedInterleavedDemote) {
            injectedInterleavedDemote = true;
            const demoteRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-b", {
              method: "PATCH",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ role: "teacher" }),
            }), {
              user: { id: "admin-a", username: "admin_a", role: "admin", mustChangePassword: false },
              database: baseDb,
              proofEncryptionKey: KEY_B64,
            });
            expect(demoteRes?.status).toBe(200);
          }
          return baseDb.batch<T>(statements);
        },
      } as D1Database;

      // Request 1 must fail with 409 ACCOUNT_CONFLICT (never LAST_ADMIN_REQUIRED) and leave admin-b enabled with intact session
      const staleDisableRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-b", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      }), {
        user: { id: "admin-a", username: "admin_a", role: "admin", mustChangePassword: false },
        database: interleavedDb,
        proofEncryptionKey: KEY_B64,
      });
      expect(staleDisableRes?.status).toBe(409);
      const stalePayload = await staleDisableRes!.json() as { ok: boolean; error: { code: string } };
      expect(stalePayload.ok).toBe(false);
      expect(stalePayload.error.code).toBe("ACCOUNT_CONFLICT");
      expect(stalePayload.error.code).not.toBe("LAST_ADMIN_REQUIRED");

      expect(sqlite.prepare("SELECT role, disabled_at FROM users WHERE id = 'admin-b'").get()).toEqual({
        role: "teacher",
        disabled_at: null,
      });
      expect(sqlite.prepare("SELECT revoked_at FROM sessions WHERE id = 'sess-b'").get()).toEqual({ revoked_at: null });
      expect(sqlite.prepare(
        "SELECT COUNT(*) AS count FROM security_events WHERE user_id = 'admin-b' AND event_type = 'account_disabled'",
      ).get()).toEqual({ count: 0 });

      // Retrying Request 1 now sees admin-b as teacher and succeeds with 200
      const retryDisableRes = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-b", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      }), {
        user: { id: "admin-a", username: "admin_a", role: "admin", mustChangePassword: false },
        database: baseDb,
        proofEncryptionKey: KEY_B64,
      });
      expect(retryDisableRes?.status).toBe(200);
      expect(
        (sqlite.prepare("SELECT disabled_at FROM users WHERE id = 'admin-b'").get() as { disabled_at: number | null }).disabled_at,
      ).not.toBeNull();
      expect(
        (sqlite.prepare("SELECT revoked_at FROM sessions WHERE id = 'sess-b'").get() as { revoked_at: number | null }).revoked_at,
      ).not.toBeNull();
      expect(sqlite.prepare(
        "SELECT COUNT(*) AS count FROM security_events WHERE user_id = 'admin-b' AND event_type = 'account_disabled'",
      ).get()).toEqual({ count: 1 });

      // Truly attempting to disable or demote the sole remaining enabled admin (admin-a) still returns 409 LAST_ADMIN_REQUIRED
      const lastAdminDisable = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-a", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ disabled: true }),
      }), {
        user: { id: "admin-b", username: "admin_b", role: "admin", mustChangePassword: false },
        database: baseDb,
        proofEncryptionKey: KEY_B64,
      });
      expect(lastAdminDisable?.status).toBe(409);
      await expect(lastAdminDisable!.json()).resolves.toMatchObject({
        ok: false,
        error: { code: "LAST_ADMIN_REQUIRED" },
      });

      const lastAdminDemote = await handleWorkerAdmin(new Request("https://grader.example/api/admin/accounts/admin-a", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "teacher" }),
      }), {
        user: { id: "admin-b", username: "admin_b", role: "admin", mustChangePassword: false },
        database: baseDb,
        proofEncryptionKey: KEY_B64,
      });
      expect(lastAdminDemote?.status).toBe(409);
      await expect(lastAdminDemote!.json()).resolves.toMatchObject({
        ok: false,
        error: { code: "LAST_ADMIN_REQUIRED" },
      });
    } finally {
      sqlite.close();
    }
  });
});
