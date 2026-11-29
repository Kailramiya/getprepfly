import { NextRequest, NextResponse } from "next/server";
import { syncExpiredAccess } from "@/lib/access-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function isCronAuthed(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false; // Fail closed if secret is missing
  return req.headers.get("authorization") === `Bearer ${secret}`;
}

async function handleSync(req: NextRequest) {
  if (!isCronAuthed(req)) {
    return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 });
  }

  const now = new Date();
  try {
    const results = await syncExpiredAccess(undefined, now);
    console.log("[cron/sync-expired-access] Synchronized expired access records:", results);

    return NextResponse.json({
      success: true,
      timestamp: now.toISOString(),
      results,
    });
  } catch (err: any) {
    console.error("[cron/sync-expired-access] Failed to synchronize expired access:", err?.message || "Internal error");
    return NextResponse.json(
      { success: false, error: "Failed to synchronize expired access records" },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return handleSync(req);
}

export async function POST(req: NextRequest) {
  return handleSync(req);
}
