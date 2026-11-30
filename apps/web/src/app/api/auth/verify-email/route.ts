import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { enforceRateLimit, clientIp } from "@/lib/rate-limit";
import { parseBody } from "@/lib/validation";
import { __getUserVerificationFailureHook } from "@/lib/auth-utils";

const VerifySchema = z.object({ token: z.string().min(1, "Token is required") });

// POST /api/auth/verify-email — confirm an email-verification token
export async function POST(req: NextRequest) {
  const limited = await enforceRateLimit("auth", clientIp(req));
  if (limited) return limited;

  const parsed = await parseBody(req, VerifySchema);
  if (!parsed.ok) return parsed.response;
  const { token } = parsed.data;

  const now = new Date();

  try {
    const result = await db.$transaction(async (tx) => {
      // 1. Look up token to get email and check expiry
      const record = await tx.emailVerificationToken.findUnique({ where: { token } });
      if (!record) {
        throw new Error("TOKEN_NOT_FOUND");
      }

      if (record.expiresAt <= now) {
        throw new Error("TOKEN_EXPIRED");
      }

      // 2. Atomically consume token (conditional delete)
      const deleteResult = await tx.emailVerificationToken.deleteMany({
        where: {
          token,
          expiresAt: { gt: now },
        },
      });

      if (deleteResult.count !== 1) {
        throw new Error("TOKEN_ALREADY_USED");
      }

      // Test seam hook for simulating failure during user verification
      if (process.env.NODE_ENV !== "production") {
        const failureHook = __getUserVerificationFailureHook();
        if (failureHook) {
          failureHook();
        }
      }

      // 3. Update the matching user
      const updateResult = await tx.user.updateMany({
        where: { email: record.email },
        data: { emailVerified: now },
      });

      // Require exactly one user to be updated; if 0, roll back token consumption
      if (updateResult.count !== 1) {
        throw new Error("USER_NOT_FOUND");
      }

      // 4. Clean up any remaining verification tokens for this verified email
      await tx.emailVerificationToken.deleteMany({ where: { email: record.email } });

      return { success: true, message: "Email verified. You can now log in." };
    });

    return NextResponse.json(result);
  } catch (err: any) {
    if (err?.message === "TOKEN_EXPIRED") {
      // Best-effort cleanup of expired token outside the aborted transaction
      await db.emailVerificationToken.deleteMany({ where: { token } }).catch(() => {});
      return NextResponse.json(
        { success: false, error: "This verification link has expired. Please request a new one." },
        { status: 400 }
      );
    }
    if (
      err?.message === "TOKEN_NOT_FOUND" ||
      err?.message === "TOKEN_ALREADY_USED" ||
      err?.message === "USER_NOT_FOUND"
    ) {
      return NextResponse.json(
        { success: false, error: "Invalid or already-used verification link" },
        { status: 400 }
      );
    }
    return NextResponse.json(
      { success: false, error: "Failed to verify email. Please try again." },
      { status: 500 }
    );
  }
}
