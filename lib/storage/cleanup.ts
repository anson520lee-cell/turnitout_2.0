import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";

interface CleanupObject { bucket: string; object_path: string; attempt: string }

/** Storage and Postgres cannot share a transaction. Acknowledge each leased object only after Storage succeeds. */
export async function drainCleanupObjects(orderId: string | null = null) {
  const db = createAdminClient();
  const { data, error } = await db.rpc("claim_cleanup_objects", { p_order: orderId, p_limit: 100 });
  if (error) throw new Error("Could not read pending file cleanup");
  let pending = 0;
  let removed = 0;
  const rows = (data ?? []) as CleanupObject[];
  for (const bucket of new Set(rows.map((row) => row.bucket))) {
    const group = rows.filter((row) => row.bucket === bucket);
    const deletion = await db.storage.from(bucket).remove(group.map((row) => row.object_path));
    for (const row of group) {
      const ack = await db.rpc("ack_cleanup_object", { p_bucket: bucket, p_path: row.object_path, p_attempt: row.attempt, p_removed: !deletion.error });
      if (ack.error) throw new Error("Could not record file cleanup");
    }
    if (deletion.error) pending += group.length;
    else removed += group.length;
  }
  return { removed, pending };
}
