// @vitest-environment node
import { describe, expect, it } from "vitest";

import { d1Shim, migratedDatabase } from "../../test/d1-sqlite-shim";
import { D1AdminAccounts } from "./d1-admin-accounts";
import {
  CONSUMED_CHALLENGE_RETENTION_MS,
  EMPTY_DRAFT_TTL_MS,
  EXPIRED_SESSION_RETENTION_MS,
  LOGIN_ATTEMPTS_RETENTION_MS,
  runCloudMaintenance,
  SECURITY_EVENTS_RETENTION_MS,
  SUPERSEDED_ANALYSIS_JOBS_RETENTION_MS,
} from "./d1-maintenance";

const NOW = 1_790_000_000_000;
const CONFIG = JSON.stringify({
  title: "春天",
  grade: "六年级",
  writingRequirements: "叙事",
  targetCharacters: 600,
  structureRequirements: "完整",
  scoringFocus: "细节",
  templateType: "custom",
});

describe("runCloudMaintenance", () => {
  it("cleans up 24h+ empty drafts, expired login challenges, and expired/revoked sessions while keeping active records", async () => {
    const sqlite = migratedDatabase();
    try {
      const db = d1Shim(sqlite);
      sqlite.prepare("INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at) VALUES (?, ?, 'hash', 'teacher', 0, NULL, 1, 1)")
        .run("teacher-1", "teacher-1");

      const insertReview = sqlite.prepare(`
        INSERT INTO reviews (id, owner_id, status, student_name, class_name, config, report, revision, image_revision, ocr_checkpoint, created_at, updated_at)
        VALUES (?, 'teacher-1', ?, '学生', '', ?, ?, 1, 0, ?, ?, ?)
      `);
      // 1) Old empty draft -> should be deleted
      insertReview.run("draft-old-empty", "draft", CONFIG, null, null, NOW - EMPTY_DRAFT_TTL_MS - 1_000, NOW - EMPTY_DRAFT_TTL_MS - 1_000);
      // 2) Recent empty draft (< 24h) -> must stay
      insertReview.run("draft-fresh-empty", "draft", CONFIG, null, null, NOW - EMPTY_DRAFT_TTL_MS + 60_000, NOW - EMPTY_DRAFT_TTL_MS + 60_000);
      // 3) Old draft WITH an image -> must stay
      insertReview.run("draft-old-with-image", "draft", CONFIG, null, null, NOW - EMPTY_DRAFT_TTL_MS - 1_000, NOW - EMPTY_DRAFT_TTL_MS - 1_000);
      sqlite.prepare(`
        INSERT INTO review_images (review_id, page_index, path, position, original_name, mime_type, original_path, annotation_path, ai_path, width, height, rotation, created_at)
        VALUES ('draft-old-with-image', 0, 'images/a.jpg', 0, 'a.jpg', 'image/jpeg', 'images/a.jpg', 'images/a.jpg', 'images/a.jpg', 100, 100, 0, ?)
      `).run(NOW - EMPTY_DRAFT_TTL_MS - 1_000);
      // 4) Old draft WITH a saved report -> must stay
      insertReview.run("draft-old-with-report", "draft", CONFIG, '{"version":2}', null, NOW - EMPTY_DRAFT_TTL_MS - 1_000, NOW - EMPTY_DRAFT_TTL_MS - 1_000);
      // 5) Old non-draft review -> must stay
      insertReview.run("ready-old", "ready_for_review", CONFIG, null, null, NOW - EMPTY_DRAFT_TTL_MS - 1_000, NOW - EMPTY_DRAFT_TTL_MS - 1_000);

      // Login challenges
      const insertChallenge = sqlite.prepare(`
        INSERT INTO login_challenges (id, normalized_username, salt, nonce, ip_hash, expires_at, consumed_at, created_at)
        VALUES (?, 'teacher-1', 'salt', 'nonce', 'iphash', ?, ?, ?)
      `);
      insertChallenge.run("ch-expired", NOW - 1, null, NOW - 10_000);
      insertChallenge.run("ch-old-consumed", NOW + 60_000, NOW - CONSUMED_CHALLENGE_RETENTION_MS - 1, NOW - CONSUMED_CHALLENGE_RETENTION_MS - 10_000);
      insertChallenge.run("ch-active", NOW + 60_000, null, NOW - 1_000);

      // Sessions
      const insertSession = sqlite.prepare(`
        INSERT INTO sessions (id, user_id, token_hash, last_seen_at, expires_at, created_at, revoked_at)
        VALUES (?, 'teacher-1', ?, ?, ?, ?, ?)
      `);
      insertSession.run("sess-expired", "tok-1", NOW - EXPIRED_SESSION_RETENTION_MS - 5_000, NOW - EXPIRED_SESSION_RETENTION_MS - 1, NOW - EXPIRED_SESSION_RETENTION_MS - 10_000, null);
      insertSession.run("sess-old-revoked", "tok-2", NOW - EXPIRED_SESSION_RETENTION_MS - 5_000, NOW + 60_000, NOW - EXPIRED_SESSION_RETENTION_MS - 10_000, NOW - EXPIRED_SESSION_RETENTION_MS - 1);
      insertSession.run("sess-active", "tok-3", NOW, NOW + 60_000, NOW - 1_000, null);
      insertSession.run("sess-recent-revoked", "tok-4", NOW, NOW + 60_000, NOW - 1_000, NOW - 1_000);

      // Login attempts
      sqlite.prepare("INSERT INTO login_attempts (normalized_username, ip_hash, succeeded, attempted_at) VALUES ('teacher-1', 'iphash', 0, ?)")
        .run(NOW - LOGIN_ATTEMPTS_RETENTION_MS - 1);
      sqlite.prepare("INSERT INTO login_attempts (normalized_username, ip_hash, succeeded, attempted_at) VALUES ('teacher-1', 'iphash', 0, ?)")
        .run(NOW - 60_000);

      // Security events: >90d superseded login & non-login events deleted, dormant user's latest login_succeeded preserved
      sqlite.prepare("INSERT INTO users (id, username, password_hash, role, must_change_password, disabled_at, created_at, updated_at) VALUES ('dormant-1', 'dormant-1', 'hash', 'teacher', 0, NULL, 1, 1)").run();
      sqlite.prepare("INSERT INTO security_events (user_id, event_type, metadata, created_at) VALUES ('teacher-1', 'login_succeeded', '{}', ?)")
        .run(NOW - SECURITY_EVENTS_RETENTION_MS - 5_000);
      sqlite.prepare("INSERT INTO security_events (user_id, event_type, metadata, created_at) VALUES ('teacher-1', 'password_changed', '{}', ?)")
        .run(NOW - SECURITY_EVENTS_RETENTION_MS - 1_000);
      sqlite.prepare("INSERT INTO security_events (user_id, event_type, metadata, created_at) VALUES ('teacher-1', 'login_succeeded', '{}', ?)")
        .run(NOW - 86_400_000);
      const dormantLoginAt = NOW - SECURITY_EVENTS_RETENTION_MS - 20_000;
      sqlite.prepare("INSERT INTO security_events (user_id, event_type, metadata, created_at) VALUES ('dormant-1', 'login_succeeded', '{}', ?)")
        .run(dormantLoginAt);

      // Analysis jobs on ready-old: old superseded terminal job deleted, latest old job kept (preserves teacher_guidance), recent superseded job kept
      const insertJob = sqlite.prepare(`
        INSERT INTO analysis_jobs (id, review_id, owner_id, mode, status, attempt, available_at, progress_stage, teacher_guidance, created_at, finished_at)
        VALUES (?, 'ready-old', 'teacher-1', 'full', ?, 0, ?, 'saving_result', ?, ?, ?)
      `);
      const oldTs = NOW - SUPERSEDED_ANALYSIS_JOBS_RETENTION_MS - 10_000;
      insertJob.run("job-superseded-old", "failed", oldTs, "早期指导", oldTs, oldTs);
      insertJob.run("job-latest-old", "succeeded", oldTs + 5_000, "最新有效指导", oldTs + 5_000, oldTs + 5_000);

      insertReview.run("recent-review", "ready_for_review", CONFIG, null, null, NOW - 10_000, NOW - 10_000);
      sqlite.prepare(`
        INSERT INTO analysis_jobs (id, review_id, owner_id, mode, status, attempt, available_at, progress_stage, created_at, finished_at)
        VALUES ('job-superseded-recent', 'recent-review', 'teacher-1', 'full', 'failed', 0, ?, 'saving_result', ?, ?),
               ('job-latest-recent', 'recent-review', 'teacher-1', 'full', 'succeeded', 0, ?, 'saving_result', ?, ?)
      `).run(NOW - 5_000, NOW - 5_000, NOW - 5_000, NOW - 1_000, NOW - 1_000, NOW - 1_000);

      const result = await runCloudMaintenance(db, NOW);
      expect(result).toEqual({
        emptyDraftsDeleted: 1,
        loginChallengesDeleted: 2,
        sessionsDeleted: 2,
        loginAttemptsDeleted: 1,
        securityEventsDeleted: 2,
        supersededJobsDeleted: 1,
      });

      // Verify Admin overview still reflects historical cumulative AI jobs (2 succeeded + 2 failed) and dormant user's lastLoginAt
      const overview = await new D1AdminAccounts(db).overview("teacher-1", new Date(NOW));
      const teacherView = overview.accounts.find((item) => item.id === "teacher-1")!;
      expect(teacherView.usage.jobsSucceeded).toBe(2);
      expect(teacherView.usage.jobsFailed).toBe(2);
      const dormantView = overview.accounts.find((item) => item.id === "dormant-1")!;
      expect(dormantView.login.lastLoginAt).toBe(new Date(dormantLoginAt).toISOString());

      // Verify EXPLAIN QUERY PLAN uses indexes without SCAN reviews or USE TEMP B-TREE
      const planRows = sqlite.prepare(`
        EXPLAIN QUERY PLAN
        DELETE FROM analysis_jobs
        WHERE id IN (
          SELECT j.id
          FROM analysis_jobs AS j
          WHERE j.status NOT IN ('queued', 'running')
            AND j.created_at <= ?
            AND COALESCE(j.finished_at, j.created_at) <= ?
            AND NOT EXISTS (
              SELECT 1 FROM reviews
              WHERE reviews.status = 'analyzing' AND reviews.analysis_run_id = j.id
            )
            AND j.id <> COALESCE((
              SELECT latest.id FROM analysis_jobs AS latest
              WHERE latest.owner_id = j.owner_id AND latest.review_id = j.review_id
              ORDER BY latest.created_at DESC, latest.id DESC
              LIMIT 1
            ), '')
          ORDER BY j.created_at ASC, j.id ASC
          LIMIT 500
        )
      `).all(NOW, NOW) as Array<{ detail: string }>;
      const planText = planRows.map((row) => row.detail).join("\n");
      expect(planText).not.toContain("SCAN reviews");
      expect(planText).not.toContain("USE TEMP B-TREE");

      const remainingReviews = sqlite.prepare("SELECT id FROM reviews ORDER BY id").all() as Array<{ id: string }>;
      expect(remainingReviews.map((row) => row.id)).toEqual([
        "draft-fresh-empty",
        "draft-old-with-image",
        "draft-old-with-report",
        "ready-old",
        "recent-review",
      ]);

      const remainingJobs = sqlite.prepare("SELECT id FROM analysis_jobs ORDER BY id").all() as Array<{ id: string }>;
      expect(remainingJobs.map((row) => row.id)).toEqual([
        "job-latest-old",
        "job-latest-recent",
        "job-superseded-recent",
      ]);

      const remainingChallenges = sqlite.prepare("SELECT id FROM login_challenges ORDER BY id").all() as Array<{ id: string }>;
      expect(remainingChallenges.map((row) => row.id)).toEqual(["ch-active"]);

      const remainingSessions = sqlite.prepare("SELECT id FROM sessions ORDER BY id").all() as Array<{ id: string }>;
      expect(remainingSessions.map((row) => row.id)).toEqual(["sess-active", "sess-recent-revoked"]);
    } finally {
      sqlite.close();
    }
  });
});
