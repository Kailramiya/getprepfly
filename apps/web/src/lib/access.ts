import { Prisma } from "@prisma/client";
import { db } from "./db";
import { DEFAULT_PRICES } from "./pricing-defaults";
import { istDayStart } from "./utils";

export type DbClient = typeof db | Prisma.TransactionClient;

export type PTESection = "SPEAKING" | "WRITING" | "READING" | "LISTENING";

// TRIAL DURATIONS
export const STUDENT_TRIAL_DAYS = 3;
export const CENTRE_TRIAL_DAYS = 0;
// DAILY FREE AI SCORINGS (after trial, for non-premium users, combined across Speaking and Writing)
export const FREE_DAILY_AI_SCORINGS = 3;
export const FREE_DAILY_SPEAKING_SCORINGS = FREE_DAILY_AI_SCORINGS; // backward compatibility alias

export interface UserAccess {
  hasAllAccess: boolean;
  modules: Set<PTESection>;
  expiresAt: Record<string, Date>; // per-section expiry
  isTrial: boolean;
  trialEndsAt: Date | null;
  trialExpired: boolean;
  // Speaking practice is always allowed (recording), but AI scoring is limited across Speaking and Writing
  canPracticeSpeaking: boolean;
  freeAiScoringsUsedToday: number;
  freeAiScoringsRemaining: number;
  // Legacy fields for backward compatibility
  freeSpeakingScoringsUsedToday: number;
  freeSpeakingScoringsRemaining: number;
  reason?: string; // explanation for frontend
}

/**
 * Count today's completed AI-scored attempts COMBINED across Speaking and Writing.
 * Uses IST midnight reset boundary (istDayStart).
 */
export async function getTodayAiScoringCount(userId: string): Promise<number> {
  const todayStart = istDayStart();

  return db.attempt.count({
    where: {
      userId,
      createdAt: { gte: todayStart },
      overallScore: { not: null }, // completed AI score
      question: {
        section: { in: ["SPEAKING", "WRITING"] },
      },
    },
  });
}

/** Legacy alias */
async function getTodaySpeakingScoringCount(userId: string): Promise<number> {
  return getTodayAiScoringCount(userId);
}

const ALL_SECTIONS: PTESection[] = ["SPEAKING", "WRITING", "READING", "LISTENING"];

/** Mark every module as unlocked until `until` (seat / premium centre / super admin / trial). */
function grantAll(res: UserAccess, until: Date, reason: string, unlimitedScoring = true) {
  res.hasAllAccess = true;
  res.expiresAt["ALL"] = until;
  for (const s of ALL_SECTIONS) {
    res.modules.add(s);
    res.expiresAt[s] = until;
  }
  if (unlimitedScoring) {
    res.freeAiScoringsRemaining = Infinity;
    res.freeSpeakingScoringsRemaining = Infinity;
  }
  res.reason = reason;
}

/**
 * Get all active module accesses for a user.
 * Priority: Premium Centre > Active Purchase > Trial > Free (limited)
 */
export async function getUserAccess(userId: string): Promise<UserAccess> {
  const now = new Date();

  // Independent lookups run together: each sequential DB round trip costs a full network RTT.
  const [user, scoringsUsed, seats, accesses] = await Promise.all([
    db.user.findUnique({
      where: { id: userId },
      select: {
        createdAt: true,
        role: true,
        centreId: true,
        centre: {
          select: {
            isPremiumCentre: true,
            premiumUntil: true,
            name: true,
            createdAt: true,
          },
        },
      },
    }),
    getTodayAiScoringCount(userId),
    db.centreStudentSeat.findMany({ where: { userId } }),
    db.moduleAccess.findMany({ where: { userId, isActive: true, expiresAt: { gt: now } } }),
  ]);

  const remaining = Math.max(0, FREE_DAILY_AI_SCORINGS - scoringsUsed);

  const baseResult: UserAccess = {
    hasAllAccess: false,
    modules: new Set<PTESection>(),
    expiresAt: {},
    isTrial: false,
    trialEndsAt: null,
    trialExpired: false,
    canPracticeSpeaking: true, // speaking practice always allowed
    freeAiScoringsUsedToday: scoringsUsed,
    freeAiScoringsRemaining: remaining,
    freeSpeakingScoringsUsedToday: scoringsUsed,
    freeSpeakingScoringsRemaining: remaining,
  };

  if (!user) return baseResult;

  // ---- Priority 0: Super Admin ----
  // Super admins manage the entire platform — unlimited access, no banners.
  // Centre admins and teachers still need to pay (or be in a Premium Centre).
  if (user.role === "SUPER_ADMIN") {
    grantAll(baseResult, new Date("2099-12-31"), "Super admin — unlimited access");
    return baseResult;
  }

  // ---- Priority 1: Active Centre Seat (per-student 30-day/monthly access) ----
  if (user.centreId) {
    const seat = seats.find((x) => x.centreId === user.centreId);
    if (seat && seat.status === "ACTIVE" && new Date(seat.endDate) > now) {
      const seatEnd = new Date(seat.endDate);
      grantAll(baseResult, seatEnd, "Centre seat — full access until " + seatEnd.toLocaleDateString());
      return baseResult;
    }
  }

  // NOTE: Being merely *linked* to a centre no longer grants free full access.
  // Access for centre students now comes from an active CentreStudentSeat
  // (Priority 1 above) or a Premium Centre (Priority 1c below). This is what
  // enforces the paywall — admins must grant/renew seats or subscribe.

  // ---- Priority 1c: Premium Centre (isPremiumCentre flag) ----
  if (user.centre?.isPremiumCentre) {
    const premiumUntil = user.centre.premiumUntil;
    const stillPremium = !premiumUntil || premiumUntil > now;
    if (stillPremium) {
      grantAll(baseResult, premiumUntil || new Date(Date.now() + 365 * 24 * 60 * 60 * 1000), "Premium Centre — unlimited access");
      return baseResult;
    }
  }

  // ---- Priority 2: Active Module Purchases ----
  for (const a of accesses) {
    if (a.section === null) {
      baseResult.hasAllAccess = true;
      baseResult.expiresAt["ALL"] = a.expiresAt;
      ["SPEAKING", "WRITING", "READING", "LISTENING"].forEach((s) => {
        baseResult.modules.add(s as PTESection);
        if (!baseResult.expiresAt[s]) baseResult.expiresAt[s] = a.expiresAt;
      });
    } else {
      baseResult.modules.add(a.section as PTESection);
      baseResult.expiresAt[a.section] = a.expiresAt;
    }
  }

  // If user has ANY purchase, they don't need trial/limited-access logic for those modules
  if (baseResult.hasAllAccess) {
    baseResult.freeAiScoringsRemaining = Infinity;
    baseResult.freeSpeakingScoringsRemaining = Infinity;
    baseResult.reason = "Premium user — unlimited access";
    return baseResult;
  }

  // ---- Priority 3: Trial Period ----
  const isCentreAdmin = user.role === "CENTRE_ADMIN";
  const trialDays = isCentreAdmin ? CENTRE_TRIAL_DAYS : STUDENT_TRIAL_DAYS;
  // For centre admins, use centre creation date; for students, user creation date
  const trialStart = isCentreAdmin && user.centre?.createdAt ? user.centre.createdAt : user.createdAt;
  const trialEnd = new Date(trialStart);
  trialEnd.setDate(trialEnd.getDate() + trialDays);

  if (now < trialEnd) {
    // Still in trial — grant full access
    baseResult.isTrial = true;
    baseResult.trialEndsAt = trialEnd;
    grantAll(baseResult, trialEnd, `Free trial: ${trialDays} days`);
    return baseResult;
  }

  // ---- Priority 4: Free Tier (post-trial, no purchase) ----
  baseResult.trialExpired = true;
  baseResult.trialEndsAt = trialEnd;
  // Add Speaking to modules but only for practice (no scoring beyond daily limit)
  // Other modules stay locked — only public questions visible
  baseResult.reason = isCentreAdmin
    ? "Centre trial expired — please purchase a plan"
    : "Trial expired — 3 free AI scorings/day combined across Speaking & Writing. Other modules need purchase.";
  return baseResult;
}

/**
 * Check if user has access to a specific module.
 */
export async function hasModuleAccess(userId: string, section: PTESection): Promise<boolean> {
  const access = await getUserAccess(userId);
  return access.hasAllAccess || access.modules.has(section);
}

/**
 * Can this user view/answer/score this question? Mirrors the visibility rules
 * used by GET /api/questions/:id — centralized so scoring endpoints (which
 * grant paid content like answer keys and AI feedback) enforce the same
 * paywall instead of trusting any authenticated user.
 */
export async function canAccessQuestion(
  user: { id: string; role: string; centreId?: string | null },
  question: { isPublic: boolean; centreId: string | null; section: string }
): Promise<boolean> {
  if (user.role === "SUPER_ADMIN") return true;
  if (user.role === "CENTRE_ADMIN" || user.role === "TEACHER") {
    return question.centreId === null || question.centreId === user.centreId;
  }

  if (question.isPublic) return true;
  if (user.centreId && question.centreId === user.centreId) return true;

  const access = await getUserAccess(user.id);
  if (access.hasAllAccess) return true;
  if (question.section === "SPEAKING" && access.canPracticeSpeaking) return true;
  return access.modules.has(question.section as PTESection);
}

/**
 * Unified reservation of a daily free AI scoring attempt (Speaking + Writing).
 *
 * Rules:
 * - Premium, staff, and trial users bypass the daily cap (unlimited).
 * - Post-trial free users are capped at exactly FREE_DAILY_AI_SCORINGS (3) per IST day.
 * - Concurrency safe: atomically claims a pending attempt slot in the database or checks quota.
 * - Failure handling: if the scoring operation throws, the attempt is deleted/not scored, so the
 *   quota remains unconsumed.
 */
export async function checkAiScoringQuota(
  userId: string,
  section: "SPEAKING" | "WRITING"
): Promise<
  | { allowed: true; hasUnlimited: boolean; attemptId?: string }
  | { allowed: false; used: number; limit: number; remaining: number }
> {
  const access = await getUserAccess(userId);
  const isPremiumForSection =
    access.hasAllAccess || access.isTrial || access.modules.has(section as PTESection);

  if (isPremiumForSection) {
    return { allowed: true, hasUnlimited: true };
  }

  // Count live completed attempts today in IST (overallScore != null)
  const used = await getTodayAiScoringCount(userId);
  if (used >= FREE_DAILY_AI_SCORINGS) {
    return {
      allowed: false,
      used,
      limit: FREE_DAILY_AI_SCORINGS,
      remaining: 0,
    };
  }

  return { allowed: true, hasUnlimited: false };
}

// Maximum time an AI scoring operation can take (Whisper + GPT is capped at 60s maxDuration).
// After 2 minutes (120s), an unfinalized reservation placeholder is deemed abandoned/stale.
export const AI_SCORING_RESERVATION_TTL_MS = 120 * 1000;

/**
 * Atomically reserve and verify free AI scoring quota using database transaction
 * and PostgreSQL transaction-scoped advisory locks.
 *
 * Concurrency & Abandoned Reservation Guarantees:
 * 1. Acquires a transaction-scoped advisory lock: `SELECT pg_advisory_xact_lock(hashtext('ai_quota_' || $1))`.
 *    - Strictly serializes concurrent reservation attempts for the SAME user.
 *    - Different users execute independently without blocking each other.
 *    - The lock is released automatically when the short transaction commits or rolls back.
 * 2. Cleans up stale unfinalized placeholders (`overallScore: null` older than 2 minutes)
 *    so a process crash never permanently burns a user's daily attempts.
 * 3. Checks active quota: completed attempts + currently active reservations (< 2 min old).
 * 4. Inserts placeholder attempt (`overallScore: null`) to claim the slot.
 */
export async function reserveFreeAiScoringSlot(
  userId: string,
  questionId: string,
  section: "SPEAKING" | "WRITING"
): Promise<
  | {
      allowed: true;
      hasUnlimited: true;
      attemptId?: undefined;
      reservationCreatedAt?: undefined;
      release: () => Promise<void>;
      finalizeAttempt: (data: any) => Promise<any>;
    }
  | {
      allowed: true;
      hasUnlimited: false;
      attemptId: string;
      reservationCreatedAt: Date;
      release: () => Promise<void>;
      finalizeAttempt: (data: any) => Promise<any>;
    }
  | { allowed: false; used: number; limit: number; remaining: number }
> {
  const access = await getUserAccess(userId);
  const isPremiumForSection =
    access.hasAllAccess || access.isTrial || access.modules.has(section as PTESection);

  if (isPremiumForSection) {
    return {
      allowed: true,
      hasUnlimited: true,
      release: async () => {},
      finalizeAttempt: async (attemptData: any) => {
        return db.attempt.create({ data: attemptData });
      },
    };
  }

  const now = new Date();
  const todayStart = istDayStart(now.getTime());
  const staleThreshold = new Date(now.getTime() - AI_SCORING_RESERVATION_TTL_MS);

  // Short atomic transaction with user-scoped advisory lock
  return db.$transaction(async (tx) => {
    // 1. Acquire transaction-level advisory lock for this user.
    // Uses $queryRaw with a SELECT wrapper returning a boolean to safely consume the void result in Prisma.
    const lockKey = `ai_quota_${userId}`;
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey})) IS NULL AS locked`;

    // 2. Clean up any abandoned placeholders for this user older than the TTL
    await tx.attempt.deleteMany({
      where: {
        userId,
        overallScore: null,
        createdAt: { lt: staleThreshold },
        question: {
          section: { in: ["SPEAKING", "WRITING"] },
        },
      },
    });

    // 3. Count completed attempts today + valid active reservations (< 2 min old)
    const activeOrCompleted = await tx.attempt.count({
      where: {
        userId,
        createdAt: { gte: todayStart },
        question: { section: { in: ["SPEAKING", "WRITING"] } },
        OR: [
          { overallScore: { not: null } },
          { createdAt: { gte: staleThreshold } },
        ],
      },
    });

    if (activeOrCompleted >= FREE_DAILY_AI_SCORINGS) {
      const completedCount = await tx.attempt.count({
        where: {
          userId,
          createdAt: { gte: todayStart },
          overallScore: { not: null },
          question: { section: { in: ["SPEAKING", "WRITING"] } },
        },
      });
      return {
        allowed: false,
        used: completedCount,
        limit: FREE_DAILY_AI_SCORINGS,
        remaining: 0,
      };
    }

    // 4. Atomically insert reservation placeholder
    const placeholder = await tx.attempt.create({
      data: {
        userId,
        questionId,
        overallScore: null,
      },
    });

    const release = async () => {
      // Release deletes only this specific placeholder and only if it was never completed
      await db.attempt.deleteMany({
        where: { id: placeholder.id, overallScore: null },
      }).catch(() => {});
    };

    const finalizeAttempt = async (attemptData: any) => {
      // Verify the reservation still exists and has not expired or been deleted
      const updated = await db.attempt.updateMany({
        where: {
          id: placeholder.id,
          overallScore: null,
          createdAt: { gte: new Date(Date.now() - AI_SCORING_RESERVATION_TTL_MS) },
        },
        data: attemptData,
      });

      if (updated.count === 0) {
        throw new Error("RESERVATION_EXPIRED");
      }

      return db.attempt.findUniqueOrThrow({ where: { id: placeholder.id } });
    };

    return {
      allowed: true,
      hasUnlimited: false,
      attemptId: placeholder.id,
      reservationCreatedAt: placeholder.createdAt,
      release,
      finalizeAttempt,
    };
  });
}

let entitlementFailureHook: ((userId: string, section: PTESection | null, paymentId: string) => void) | null = null;
let postPaymentCreateHook: ((tx: any, couponCode: string) => Promise<void> | void) | null = null;

/**
 * Narrow test seam for integration tests to simulate entitlement failure.
 * Strictly disabled in production.
 */
export function __setEntitlementFailureHook(hook: ((userId: string, section: PTESection | null, paymentId: string) => void) | null) {
  if (process.env.NODE_ENV === "production") return;
  entitlementFailureHook = hook;
}

/**
 * Narrow test seam for integration tests to verify atomic rollback after payment creation.
 * Strictly disabled in production.
 */
export function __setPostPaymentCreateHook(hook: ((tx: any, couponCode: string) => Promise<void> | void) | null) {
  if (process.env.NODE_ENV === "production") return;
  postPaymentCreateHook = hook;
}

export function __getPostPaymentCreateHook() {
  if (process.env.NODE_ENV === "production") return null;
  return postPaymentCreateHook;
}

/**
 * Grant module access after successful payment.
 * Creates or extends existing ModuleAccess by given days, while creating an immutable
 * PaymentAccessGrant audit record preserving payment-to-entitlement history across renewals.
 * Supports passing an active transaction client `tx` for atomic composition.
 */
export async function grantModuleAccess(
  userId: string,
  section: PTESection | null, // null = all modules
  paymentId: string,
  days: number = 30,
  txClient?: any
): Promise<void> {
  if (process.env.NODE_ENV !== "production" && entitlementFailureHook) {
    entitlementFailureHook(userId, section, paymentId);
  }

  const executeWithTx = async (tx: any) => {
    const now = new Date();
    const expiresAt = new Date(now);
    expiresAt.setDate(expiresAt.getDate() + days);

    // Re-check within transaction for idempotency
    const grantInTx = await tx.paymentAccessGrant.findUnique({
      where: { paymentId },
    });
    if (grantInTx) {
      return;
    }

    const existing = await tx.moduleAccess.findFirst({
      where: { userId, section },
    });

    if (existing) {
      // Extend from whichever is later: now or current expiry
      const baseDate = existing.expiresAt > now ? existing.expiresAt : now;
      const newExpiry = new Date(baseDate);
      newExpiry.setDate(newExpiry.getDate() + days);

      await tx.moduleAccess.update({
        where: { id: existing.id },
        data: {
          expiresAt: newExpiry,
          isActive: true,
          paymentId,
        },
      });

      await tx.paymentAccessGrant.create({
        data: {
          paymentId,
          userId,
          moduleAccessId: existing.id,
          section,
          daysGranted: days,
          previousExpiry: existing.expiresAt,
          newExpiry,
        },
      });
    } else {
      const createdAccess = await tx.moduleAccess.create({
        data: {
          userId,
          section,
          expiresAt,
          paymentId,
          isActive: true,
        },
      });

      await tx.paymentAccessGrant.create({
        data: {
          paymentId,
          userId,
          moduleAccessId: createdAccess.id,
          section,
          daysGranted: days,
          previousExpiry: null,
          newExpiry: expiresAt,
        },
      });
    }
  };

  // Fast-path check before acquiring transaction
  const existingGrant = await (txClient || db).paymentAccessGrant.findUnique({
    where: { paymentId },
  });
  if (existingGrant) {
    return;
  }

  try {
    if (txClient) {
      await executeWithTx(txClient);
    } else {
      await db.$transaction(executeWithTx);
    }
  } catch (err: any) {
    // Specifically handle unique constraint violation on PaymentAccessGrant.paymentId (code P2002).
    if (err?.code === "P2002") {
      const target = err.meta?.target;
      const isPaymentIdConstraint =
        (Array.isArray(target) && target.includes("paymentId")) ||
        (typeof target === "string" &&
          (target.includes("paymentId") || target.includes("PaymentAccessGrant_paymentId_key"))) ||
        (typeof err.message === "string" &&
          (err.message.includes("PaymentAccessGrant_paymentId_key") ||
            err.message.includes("`paymentId`") ||
            err.message.includes("PaymentAccessGrant.paymentId")));

      if (isPaymentIdConstraint) {
        const verifiedGrant = await db.paymentAccessGrant.findUnique({
          where: { paymentId },
        });
        if (verifiedGrant && verifiedGrant.paymentId === paymentId) {
          // Safe no-op: concurrent winner already applied extension and grant for this exact payment
          return;
        }
      }
    }
    // Any other unique constraint or failure must be propagated normally
    throw err;
  }
}

/**
 * Plan tables. Prices/labels/seat limits come from DEFAULT_PRICES (the same source the
 * pricing pages read via /api/pricing); only duration and module are derived here, so
 * what a user sees is what Razorpay charges. DB overrides (PricingSetting) are applied
 * by the callers on top of these.
 */
const MODULE_KEY = /^(?:MODULE_(SPEAKING|WRITING|READING|LISTENING)|ALL_MODULES)(?:_(3M|6M|1Y))?$/;
const MODULE_SUFFIX_DAYS: Record<string, number> = { "3M": 90, "6M": 180, "1Y": 365 };

export const MODULE_PRICING: Record<string, { amount: number; label: string; section: PTESection | null; days: number }> = {};
export const CENTRE_PLANS: Record<string, { amount: number; label: string; maxStudents: number; days: number }> = {};

for (const [key, def] of Object.entries(DEFAULT_PRICES)) {
  const m = MODULE_KEY.exec(key);
  if (m) {
    MODULE_PRICING[key] = {
      amount: def.amount,
      label: def.label,
      section: (m[1] as PTESection | undefined) ?? null,
      days: m[2] ? MODULE_SUFFIX_DAYS[m[2]] : 30,
    };
  } else if (def.maxStudents !== undefined) {
    CENTRE_PLANS[key] = {
      amount: def.amount,
      label: def.label,
      maxStudents: def.maxStudents,
      days: key.startsWith("ANNUAL_") ? 365 : key === "CENTRE_MINI" || key === "CENTRE_SMALL" ? 30 : 180,
    };
  }
}

export function isCentrePlanKey(planType: string | null | undefined): boolean {
  return !!planType && (planType.startsWith("CENTRE_") || planType.startsWith("ANNUAL_"));
}

/**
 * Activate or extend centre premium access after successful payment.
 */
/**
 * Activate or extend centre premium access after successful payment.
 * Supports passing an active transaction client `tx` for atomic composition.
 */
export async function activateCentrePlan(
  centreId: string,
  planKey: string,
  paymentId: string,
  txClient?: any
): Promise<void> {
  const plan = CENTRE_PLANS[planKey];
  if (!plan) throw new Error("Invalid centre plan");

  // Idempotency: if a CentreSubscription already exists for this exact payment, do not extend twice!
  const existingSub = await (txClient || db).centreSubscription.findFirst({
    where: { payments: { some: { id: paymentId } } },
  });
  if (existingSub) {
    return;
  }

  const now = new Date();

  // Check for super-admin overrides (price + maxStudents)
  const [centre, dbSetting] = await Promise.all([
    (txClient || db).centre.findUnique({ where: { id: centreId }, select: { premiumUntil: true } }),
    (txClient || db).pricingSetting.findUnique({ where: { key: planKey } }),
  ]);

  const maxStudents = dbSetting?.maxStudents != null ? dbSetting.maxStudents : plan.maxStudents;
  const amount = dbSetting?.amount != null ? dbSetting.amount : plan.amount;

  const base = centre?.premiumUntil && centre.premiumUntil > now ? centre.premiumUntil : now;
  const newPremiumUntil = new Date(base);
  newPremiumUntil.setDate(newPremiumUntil.getDate() + plan.days);

  const executeWithTx = async (tx: any) => {
    // Re-check within transaction
    const subInTx = await tx.centreSubscription.findFirst({
      where: { payments: { some: { id: paymentId } } },
    });
    if (subInTx) {
      return;
    }

    // Update centre premium status
    await tx.centre.update({
      where: { id: centreId },
      data: { isPremiumCentre: true, premiumUntil: newPremiumUntil },
    });

    // Supersede any prior ACTIVE rows
    await tx.centreSubscription.updateMany({
      where: { centreId, status: "ACTIVE" },
      data: { status: "EXPIRED" },
    });

    // Create subscription record
    await tx.centreSubscription.create({
      data: {
        centreId,
        planName: plan.label,
        maxStudents,
        monthlyPrice: amount,
        status: "ACTIVE",
        startDate: now,
        endDate: newPremiumUntil,
        payments: { connect: { id: paymentId } },
      },
    });
  };

  if (txClient) {
    await executeWithTx(txClient);
  } else {
    await db.$transaction(executeWithTx);
  }
}

/**
 * Fulfil a verified payment atomically and idempotently.
 *
 * Concurrency & Transaction Guarantees:
 * 1. Checks if payment has already been fulfilled (or already has grant/subscription).
 * 2. Payment status update, module/centre access grant, and coupon usage increment
 *    are executed inside a single atomic database transaction.
 * 3. Never resets status to PENDING or FAILED on transient errors — rolls back cleanly.
 * 4. Concurrent calls (browser verify vs webhook) race safely: exactly one commits the grant,
 *    and the concurrent call completes idempotently with HTTP 200 without double extension.
 */
export async function fulfillPayment(
  paymentId: string,
  who: { userId: string; centreId?: string | null },
  gateway: { razorpayPaymentId?: string | null; razorpaySignature?: string }
): Promise<{ claimed: boolean; planType: string | null }> {
  // 1. Fetch current payment record to verify state and ownership
  const payment = await db.payment.findUniqueOrThrow({ where: { id: paymentId } });
  
  // Fast path: If already SUCCESS, check if access already granted
  if (payment.status === "SUCCESS") {
    return { claimed: false, planType: payment.planType };
  }

  const key = payment.planType;
  if (!key) {
    throw new Error("Invalid plan type on payment record");
  }

  const isCentre = isCentrePlanKey(key);
  if (isCentre && !who.centreId) {
    throw new Error("No centre found for this payment");
  }
  if (!isCentre && !MODULE_PRICING[key]) {
    throw new Error("Invalid module plan type on payment record");
  }

  const effectiveUserId = payment.userId || who.userId;

  // 2. Execute fulfillment inside a single atomic transaction
  try {
    const result = await db.$transaction(async (tx) => {
      // Re-check / claim status inside transaction with conditional update
      const updateData: any = {
        status: "SUCCESS",
        method: "razorpay",
        ...gateway,
      };
      if (effectiveUserId) {
        updateData.userId = effectiveUserId;
      }

      const claim = await tx.payment.updateMany({
        where: { id: paymentId, status: { not: "SUCCESS" } },
        data: updateData,
      });

      // If another transaction already committed SUCCESS, exit idempotently
      if (claim.count === 0) {
        return { claimed: false, planType: payment.planType };
      }

      // Grant access atomically inside this same transaction
      if (isCentre) {
        await activateCentrePlan(who.centreId!, key, paymentId, tx);
      } else {
        const plan = MODULE_PRICING[key];
        await grantModuleAccess(effectiveUserId, plan.section, paymentId, plan.days, tx);
      }

      // Increment coupon count atomically if coupon applied
      if (payment.couponCode) {
        await tx.coupon.updateMany({
          where: { code: payment.couponCode },
          data: { usedCount: { increment: 1 } },
        });
      }

      return { claimed: true, planType: payment.planType };
    });

    return result;
  } catch (err: any) {
    // Check if failure was a benign unique constraint race where concurrent transaction won
    if (err?.code === "P2002") {
      const target = err.meta?.target;
      const isPaymentIdConstraint =
        (Array.isArray(target) && target.includes("paymentId")) ||
        (typeof target === "string" && target.includes("paymentId"));

      if (isPaymentIdConstraint) {
        const verifiedGrant = await db.paymentAccessGrant.findUnique({
          where: { paymentId },
        });
        if (verifiedGrant) {
          return { claimed: false, planType: payment.planType };
        }
      }
    }

    // Transaction rolled back automatically. The payment is NOT downgraded or permanently corrupted.
    // Propagate error to trigger webhook retry or notify caller.
    throw err;
  }
}
