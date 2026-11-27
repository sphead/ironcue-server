import type { Env } from "./router.ts";

/** Largest compressed backup we accept (D1 rows are capped at 2 MB). Years of heavy training is ~100 KB. */
export const MAX_BACKUP_BYTES = 1_500_000;

export interface BackupMeta {
  version: number;
  updatedAt: number;
  size: number;
  platform: string;
  device: string;
}

export async function backupMeta(env: Env, userId: string): Promise<BackupMeta | null> {
  const row = await env.DB.prepare("SELECT version, updated_at, size, platform, device FROM backups WHERE user_id = ?")
    .bind(userId)
    .first<{ version: number; updated_at: number; size: number; platform: string; device: string }>();
  return row ? { version: row.version, updatedAt: row.updated_at, size: row.size, platform: row.platform, device: row.device } : null;
}

export async function backupData(env: Env, userId: string): Promise<{ version: number; data: ArrayBuffer } | null> {
  const row = await env.DB.prepare("SELECT version, data FROM backups WHERE user_id = ?").bind(userId).first<{ version: number; data: ArrayBuffer | number[] }>();
  if (!row) return null;
  const data = row.data instanceof ArrayBuffer ? row.data : new Uint8Array(row.data).buffer;
  return { version: row.version, data };
}

export type PutResult = { ok: true; version: number } | { ok: false; current: number };

/**
 * Stores a new backup if [expected] matches the stored version (0 = no backup yet).
 * Done in one statement, so two phones uploading at once can't both win.
 */
export async function putBackup(
  env: Env,
  userId: string,
  expected: number,
  data: ArrayBuffer,
  platform: string,
  device: string,
): Promise<PutResult> {
  const now = Date.now();
  const res =
    expected === 0
      ? await env.DB.prepare(
          "INSERT INTO backups (user_id, version, updated_at, size, platform, device, data) VALUES (?, 1, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO NOTHING",
        )
          .bind(userId, now, data.byteLength, platform, device, data)
          .run()
      : await env.DB.prepare(
          "UPDATE backups SET version = version + 1, updated_at = ?, size = ?, platform = ?, device = ?, data = ? WHERE user_id = ? AND version = ?",
        )
          .bind(now, data.byteLength, platform, device, data, userId, expected)
          .run();
  if (res.meta.changes === 1) return { ok: true, version: expected + 1 };
  const meta = await backupMeta(env, userId);
  return { ok: false, current: meta?.version ?? 0 };
}
