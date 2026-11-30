import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { requireAuth } from "@/lib/auth-utils";
import { db } from "@/lib/db";
import { MODULE_PRICING, CENTRE_PLANS, activateCentrePlan, grantModuleAccess, isCentrePlanKey, __getPostPaymentCreateHook } from "@/lib/access";
import { parseBody } from "@/lib/validation";

const CreateOrderSchema = z.object({
  planType: z.string().min(1, "planType is required").max(60),
  couponCode: z.string().trim().max(60).optional(),
  idempotencyKey: z.string().trim().max(100).optional(),
});

// Merge hardcoded plan metadata with DB-overridden amounts
async function resolvePlanAmount(planType: string): Promise<{ amount: number; label: string } | null> {
  // Check DB for a custom price first
  const dbPrice = await db.pricingSetting.findUnique({ where: { key: planType } });

  const hardcoded = isCentrePlanKey(planType) ? CENTRE_PLANS[planType] : MODULE_PRICING[planType];
  if (!hardcoded) return null;

  const amount = dbPrice ? dbPrice.amount : hardcoded.amount;
  const label = dbPrice ? dbPrice.label : hardcoded.label;
  return { amount, label };
}

export async function POST(req: NextRequest) {
  const { user, error } = await requireAuth();
  if (error) return error;

  const parsed = await parseBody(req, CreateOrderSchema);
  if (!parsed.ok) return parsed.response;
  const { planType, couponCode } = parsed.data;

  const isCentrePlan = isCentrePlanKey(planType);

  // Resolve plan details (DB price overrides hardcoded)
  const plan = await resolvePlanAmount(planType);
  if (!plan) {
    return NextResponse.json(
      { success: false, error: "Invalid plan type" },
      { status: 400 }
    );
  }

  // Centre plans can only be purchased by centre admins
  if (isCentrePlan) {
    if (user!.role !== "CENTRE_ADMIN" && user!.role !== "SUPER_ADMIN") {
      return NextResponse.json({ success: false, error: "Only centre admins can purchase centre plans" }, { status: 403 });
    }
    if (!user!.centreId) {
      return NextResponse.json({ success: false, error: "You are not associated with a centre" }, { status: 400 });
    }
  }

  let finalPrice = plan.amount;
  let appliedCoupon: string | null = null;
  let couponError: string | null = null;

  // Apply coupon (student plans only). An invalid/expired/exhausted coupon
  // used to fail silently — the student would just see full price with no
  // explanation. Now the reason comes back in the response.
  if (couponCode && !isCentrePlan) {
    const coupon = await db.coupon.findUnique({ where: { code: couponCode.toUpperCase() } });
    const now = new Date();
    if (!coupon) couponError = "Invalid coupon code";
    else if (!coupon.isActive) couponError = "This coupon is no longer active";
    else if (coupon.usedCount >= coupon.maxUses) couponError = "This coupon has reached its usage limit";
    else if (coupon.validFrom > now) couponError = "This coupon is not yet active";
    else if (coupon.validUntil <= now) couponError = "This coupon has expired";
    else {
      finalPrice = Math.round(plan.amount * (1 - coupon.discountPercent / 100));
      appliedCoupon = coupon.code; // persisted so usedCount is bumped on success
    }
  } else if (couponCode && isCentrePlan) {
    couponError = "Coupons apply to individual student plans only";
  }

  // If the price is exactly 0, completely bypass Razorpay and instantly grant access
  if (finalPrice === 0) {
    const rawIdemKey =
      req.headers.get("idempotency-key") ||
      req.headers.get("x-idempotency-key") ||
      parsed.data.idempotencyKey;

    // Scope explicit idempotency keys to the authenticated user, purchase type (centre vs b2c), and plan.
    // Stored deterministically in Payment.razorpayOrderId: "free_idem_<sha256(userId:targetId:planType:rawIdemKey)>" (74 chars, well within database limits).
    let scopedIdemOrderId: string | null = null;
    if (rawIdemKey) {
      const scopeTarget = isCentrePlan ? `centre:${user!.centreId}` : `user:${user!.id}`;
      const hash = crypto
        .createHash("sha256")
        .update(`${user!.id}:${scopeTarget}:${planType}:${rawIdemKey}`)
        .digest("hex");
      scopedIdemOrderId = `free_idem_${hash}`;
    }

    const lockKey = isCentrePlan
      ? `free_checkout:centre:${user!.centreId}:${planType}`
      : `free_checkout:user:${user!.id}:${planType}`;

    try {
      const result = await db.$transaction(
        async (tx) => {
          // 1. Transaction-scoped PostgreSQL advisory lock serializes concurrent free checkouts for this user/plan
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

          // 2. Idempotency & Duplicate Request Protection:
          // A. Explicit idempotency key (preferred):
          // If the caller provided an idempotency key and a matching SUCCESS payment exists for this exact scoped key,
          // verify checkout parameters match and return the existing payment idempotently.
          if (scopedIdemOrderId) {
            const existingByIdem = await tx.payment.findUnique({
              where: { razorpayOrderId: scopedIdemOrderId },
            });
            if (existingByIdem && existingByIdem.status === "SUCCESS") {
              const priorCoupon = existingByIdem.couponCode ?? null;
              const currentCoupon = appliedCoupon ?? null;
              if (existingByIdem.planType !== planType || priorCoupon !== currentCoupon) {
                throw new Error("IDEMPOTENCY_KEY_PARAM_MISMATCH");
              }
              return {
                isDuplicate: true,
                paymentId: existingByIdem.id,
                couponApplied: !!existingByIdem.couponCode,
              };
            }
          } else {
            // B. Safe fallback for legacy clients without an explicit idempotency key:
            // Deduplicate identical retries for the same user/centre, plan AND applied coupon code
            // within a 60-second window. A request with a different coupon or distinct intent proceeds.
            const recentCutoff = new Date(Date.now() - 60_000);
            const recentDuplicatePayment = await tx.payment.findFirst({
              where: {
                amount: 0,
                status: "SUCCESS",
                method: "free",
                planType,
                couponCode: appliedCoupon,
                ...(isCentrePlan
                  ? { centreSubscription: { centreId: user!.centreId! } }
                  : { userId: user!.id }),
                createdAt: { gte: recentCutoff },
              },
              orderBy: { createdAt: "desc" },
            });

            if (recentDuplicatePayment) {
              return {
                isDuplicate: true,
                paymentId: recentDuplicatePayment.id,
                couponApplied: !!recentDuplicatePayment.couponCode,
              };
            }
          }

          // 3. Create the Payment record inside the transaction
          // Always attribute userId on B2C payments (and set on centre admin if centre purchase)
          const payment = await tx.payment.create({
            data: {
              userId: !isCentrePlan ? user!.id : (user?.id ?? null),
              amount: 0,
              status: "SUCCESS",
              planType,
              couponCode: appliedCoupon,
              method: "free",
              razorpayOrderId: scopedIdemOrderId ?? undefined,
            },
          });

          // 4. Atomic conditional coupon usage increment with revalidation
          if (appliedCoupon) {
            const couponInTx = await tx.coupon.findUnique({
              where: { code: appliedCoupon },
            });
            const now = new Date();
            if (
              !couponInTx ||
              !couponInTx.isActive ||
              couponInTx.validFrom > now ||
              couponInTx.validUntil <= now ||
              couponInTx.usedCount >= couponInTx.maxUses
            ) {
              throw new Error("COUPON_LIMIT_REACHED");
            }

            // Test seam for integration tests to verify rollback after payment creation
            if (process.env.NODE_ENV !== "production") {
              const hook = __getPostPaymentCreateHook();
              if (hook) await hook(tx, appliedCoupon);
            }

            const updateCount = await tx.$executeRaw`
              UPDATE "Coupon"
              SET "usedCount" = "usedCount" + 1
              WHERE "code" = ${appliedCoupon}
                AND "isActive" = true
                AND "validFrom" <= NOW()
                AND "validUntil" > NOW()
                AND "usedCount" < "maxUses"
            `;
            if (updateCount !== 1) {
              throw new Error("COUPON_LIMIT_REACHED");
            }
          }

          // 5. Grant entitlement inside the SAME transaction (creating PaymentAccessGrant atomically)
          if (isCentrePlan) {
            await activateCentrePlan(user!.centreId!, planType, payment.id, tx);
          } else {
            const modPlan = MODULE_PRICING[planType];
            await grantModuleAccess(user!.id, modPlan.section as any, payment.id, modPlan.days, tx);
          }

          return {
            isDuplicate: false,
            paymentId: payment.id,
            couponApplied: !!appliedCoupon,
          };
        },
        { maxWait: 10000, timeout: 15000 }
      );

      return NextResponse.json({
        success: true,
        data: {
          orderId: "free_" + result.paymentId,
          amount: 0,
          currency: "INR",
          isFreeBypass: true, // Signals frontend to skip Razorpay modal
          planType,
          planLabel: plan.label,
          userName: user!.name,
          userEmail: user!.email,
          isCentrePlan,
          couponApplied: result.couponApplied,
          couponError,
        },
      });
    } catch (err: any) {
      if (err?.message === "IDEMPOTENCY_KEY_PARAM_MISMATCH") {
        return NextResponse.json(
          { success: false, error: "Idempotency key was already used with different request parameters" },
          { status: 409 }
        );
      }
      if (err?.message === "COUPON_LIMIT_REACHED") {
        return NextResponse.json(
          { success: false, error: "This coupon has reached its usage limit" },
          { status: 409 }
        );
      }
      return NextResponse.json(
        { success: false, error: "Payment fulfillment failed. Please try again." },
        { status: 500 }
      );
    }
  }

  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;

  if (!keyId || !keySecret) {
    return NextResponse.json({ success: false, error: "Payment gateway not configured. Contact support." }, { status: 500 });
  }

  try {
    const razorpayRes = await fetch("https://api.razorpay.com/v1/orders", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Basic " + Buffer.from(`${keyId}:${keySecret}`).toString("base64"),
      },
      body: JSON.stringify({
        amount: finalPrice,
        currency: "INR",
        receipt: `pf_${user!.id.slice(0, 8)}_${Date.now().toString().slice(-6)}`,
        notes: { userId: user!.id, planType, centreId: user!.centreId || "", userEmail: user!.email },
      }),
    });

    const order = await razorpayRes.json();
    if (!razorpayRes.ok) {
      return NextResponse.json({ success: false, error: order.error?.description || "Failed to create order" }, { status: 500 });
    }

    await db.payment.create({
      data: {
        userId: user!.id,
        amount: finalPrice,
        status: "PENDING",
        razorpayOrderId: order.id,
        planType,
        couponCode: appliedCoupon,
      },
    });

    return NextResponse.json({
      success: true,
      data: {
        orderId: order.id,
        amount: finalPrice,
        currency: "INR",
        keyId,
        planType,
        planLabel: plan.label,
        userName: user!.name,
        userEmail: user!.email,
        isCentrePlan,
        couponApplied: !!appliedCoupon,
        couponError,
      },
    });
  } catch {
    return NextResponse.json({ success: false, error: "Payment creation failed. Please try again." }, { status: 500 });
  }
}
