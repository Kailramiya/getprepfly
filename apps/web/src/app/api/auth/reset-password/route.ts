import { NextRequest, NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "@/lib/db";
import { enforceRateLimit, clientIp } from "@/lib/rate-limit";
import { parseBody, passwordSchema } from "@/lib/validation";
import { __getPasswordUpdateFailureHook } from "@/lib/auth-utils";

const ResetSchema = z.object({
  token: z.string().min(1, "Token is required"),
  password: passwordSchema,
});

export async function POST(req: NextRequest) {
  // Per-IP throttle — prevents brute-forcing reset tokens.
  const limited = await enforceRateLimit("auth", clientIp(req));
  if (limited) return limited;

  const parsed = await parseBody(req, ResetSchema);
  if (!parsed.ok) return parsed.response;
  const { token, password } = parsed.data;

  // Hash password before transaction to avoid holding DB locks during CPU-heavy bcrypt
  const passwordHash = await bcrypt.hash(password, 12);

  try {
    const result = await db.$transaction(async (tx) => {
      // 1. Look up token to get email and check expiry
      const resetToken = await tx.passwordResetToken.findUnique({ where: { token } });
      if (!resetToken) {
        throw new Error("TOKEN_NOT_FOUND");
      }

      const now = new Date();
      if (resetToken.expiresAt <= now) {
        throw new Error("TOKEN_EXPIRED");
      }

      // 2. Atomically consume token (conditional delete)
      const deleteResult = await tx.passwordResetToken.deleteMany({
        where: {
          token,
          expiresAt: { gt: now },
        },
      });

      if (deleteResult.count !== 1) {
        throw new Error("TOKEN_ALREADY_USED");
      }

      // 3. Find corresponding user
      const user = await tx.user.findUnique({ where: { email: resetToken.email } });
      if (!user) {
        // Rollback token consumption if user does not exist, and don't reveal user existence
        throw new Error("USER_NOT_FOUND");
      }

      // Test seam hook for simulating password update failure & verifying rollback
      if (process.env.NODE_ENV !== "production") {
        const failureHook = __getPasswordUpdateFailureHook();
        if (failureHook) {
          failureHook();
        }
      }

      // 4. Update password and invalidate all sessions (force re-login)
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash, activeSessionId: null },
      });

      return { success: true };
    });

    return NextResponse.json(result);
  } catch (err: any) {
    if (err?.message === "TOKEN_EXPIRED") {
      // Best-effort cleanup of expired token outside the aborted transaction
      await db.passwordResetToken.deleteMany({ where: { token } }).catch(() => {});
      return NextResponse.json(
        { success: false, error: "Reset link has expired. Please request a new one." },
        { status: 400 }
      );
    }
    if (
      err?.message === "TOKEN_NOT_FOUND" ||
      err?.message === "TOKEN_ALREADY_USED" ||
      err?.message === "USER_NOT_FOUND"
    ) {
      return NextResponse.json(
        { success: false, error: "Invalid or expired reset link" },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: "Failed to reset password. Please try again." },
      { status: 500 }
    );
  }
}
