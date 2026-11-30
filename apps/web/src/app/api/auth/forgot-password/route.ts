import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { db } from "@/lib/db";
import { sendEmail, resetPasswordEmailTemplate } from "@/lib/email";
import { enforceRateLimit, clientIp } from "@/lib/rate-limit";
import { __getPasswordResetPreLockHook } from "@/lib/auth-utils";

export async function POST(req: NextRequest) {
  // Per-IP throttle — prevents reset-email flooding / enumeration probing.
  const limited = await enforceRateLimit("auth", clientIp(req));
  if (limited) return limited;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: "Invalid JSON" }, { status: 400 });
  }

  const { email } = body || {};

  if (!email || typeof email !== "string") {
    return NextResponse.json({ success: false, error: "Email is required" }, { status: 400 });
  }

  const normalizedEmail = email.toLowerCase().trim();

  // Always return success to prevent email enumeration
  const user = await db.user.findUnique({ where: { email: normalizedEmail } });
  if (!user) {
    return NextResponse.json({ success: true });
  }

  // Generate secure token — expires in 1 hour
  const token = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

  // Deterministic test hook before acquiring advisory lock
  if (process.env.NODE_ENV !== "production") {
    const preLockHook = __getPasswordResetPreLockHook();
    if (preLockHook) {
      await preLockHook({ email: normalizedEmail, token });
    }
  }

  // Atomically replace existing reset tokens under a transaction-scoped PostgreSQL advisory lock.
  // Lock is keyed by normalized email address so concurrent requests for different emails run concurrently.
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'reset:' + normalizedEmail}))`;

    // Delete all existing tokens for this email
    await tx.passwordResetToken.deleteMany({ where: { email: normalizedEmail } });

    // Create exactly one new token
    await tx.passwordResetToken.create({
      data: { email: normalizedEmail, token, expiresAt },
    });
  });

  const base = process.env.NEXTAUTH_URL || "http://localhost:3000";
  const resetUrl = `${base}/reset-password?token=${token}`;

  // Log in development so you don't need to configure an email provider to test it
  if (process.env.NODE_ENV !== "production") {
    console.log("[DEV] Password Reset URL:", resetUrl);
  }

  // Email dispatch is outside the database transaction so external network latency
  // does not hold the database advisory lock. Best-effort dispatch preserves token replacement.
  sendEmail({
    to: normalizedEmail,
    subject: "Reset your Prepfly password",
    html: resetPasswordEmailTemplate({ resetUrl, userName: user.name }),
  }).catch((err) => {
    console.error("[forgot-password] Failed to dispatch reset email:", err);
  });

  return NextResponse.json({ success: true });
}
