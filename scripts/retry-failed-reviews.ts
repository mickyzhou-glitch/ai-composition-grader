import { pathToFileURL } from "node:url";

import { D1AdminAccounts, normalizeAccountUsername } from "../src/cloudflare/d1-admin-accounts";
import { createRemoteD1Adapter } from "./backfill-review-summaries";

export async function runRetryFailedReviewsCli(argv = process.argv.slice(2)): Promise<void> {
  const dryRun = argv.includes("--dry-run");
  const rawUsername = argv.find((arg) => !arg.startsWith("--"));
  if (!rawUsername) {
    throw new Error("用法：npm run cf:retry-failed -- <username> [--dry-run]");
  }
  const username = normalizeAccountUsername(rawUsername);
  const db = createRemoteD1Adapter(dryRun);
  const user = await db
    .prepare("SELECT id, username, disabled_at FROM users WHERE LOWER(TRIM(username)) = ?")
    .bind(username)
    .first<{ id: string; username: string; disabled_at: number | null }>();
  if (!user) {
    throw new Error(`未找到账号：${username}`);
  }
  if (dryRun) {
    const row = await db
      .prepare("SELECT COUNT(*) AS count FROM reviews WHERE owner_id = ? AND status = 'failed' AND deleting_at IS NULL")
      .bind(user.id)
      .first<{ count: number }>();
    process.stdout.write(JSON.stringify({
      dryRun: true,
      username: user.username,
      failedCount: Number(row?.count ?? 0),
    }, null, 2) + "\n");
    return;
  }

  const admin = new D1AdminAccounts(db);
  const result = await admin.retryFailedReviews({
    actor: { id: user.id, username: "admin-cli" },
    targetUserId: user.id,
  });
  process.stdout.write(JSON.stringify({
    ok: true,
    username: user.username,
    note: result.queuedCount > 0 ? "已标记 QUEUE_PENDING，线上定时任务将在 60 秒内推入 ANALYSIS_QUEUE 执行" : "无待重批失败作文",
    ...result,
  }, null, 2) + "\n");
}

const isDirectEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectEntry) {
  runRetryFailedReviewsCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
