import { NextResponse, type NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { drainCleanupObjects } from "@/lib/storage/cleanup";
import { audit } from "@/lib/audit";

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== "Bearer " + secret) return new NextResponse("Unauthorized", { status: 401 });
  const cloudflareCron = request.headers.get("X-Turnitout-Cron");
  try {
    const db = createAdminClient();
    const { error: holds } = await db.rpc("reap_report_rewrite_holds");
    if (holds) throw new Error("Could not recover expired reservations");
    const { data, error } = await db.rpc("run_retention_batch");
    if (error) throw new Error("Could not complete retention");
    const files = await drainCleanupObjects();
    const result = { ...data, ...files };
    await audit(files.pending ? "retention_retry" : "retention_run", { detail: { ...result, cloudflareCron }, required: true });
    return NextResponse.json(result, { status: files.pending ? 503 : 200 });
  } catch (error) {
    await audit("retention_failed", { detail: { cloudflareCron } });
    throw error;
  }
}
