import { NextRequest, NextResponse } from "next/server";
import { requireAuth } from "@/lib/auth-utils";
import { db } from "@/lib/db";
import { MODULE_PRICING, CENTRE_PLANS, fulfillPayment, isCentrePlanKey } from "@/lib/access";
import {
  verifyPaymentSignature,
  verifyAndValidatePaymentDetails,
} from "@/lib/razorpay-verification";

// POST /api/payments/verify — hardened Razorpay payment verification
export async function POST(req: NextRequest) {
  const { user, error } = await requireAuth();
  if (error) return error;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { success: false, error: "Invalid JSON payload" },
      { status: 400 }
    );
  }

  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body || {};

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return NextResponse.json(
      { success: false, error: "Missing payment verification fields" },
      { status: 400 }
    );
  }

  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) {
    return NextResponse.json(
      { success: false, error: "Payment gateway not configured" },
      { status: 500 }
    );
  }

  const payment = await db.payment.findUnique({
    where: { razorpayOrderId: razorpay_order_id },
    include: {
      user: { select: { centreId: true } },
      centreSubscription: { select: { centreId: true } },
    },
  });

  if (!payment) {
    return NextResponse.json(
      { success: false, error: "Payment record not found" },
      { status: 404 }
    );
  }

  // Idempotency: an already SUCCESS payment is never downgraded or re-verified.
  // The SUCCESS shortcut must verify the caller against the actual payment owner and intended centre.
  if (payment.status === "SUCCESS") {
    const isCentre = isCentrePlanKey(payment.planType);
    if (isCentre) {
      // Must verify caller against the actual intended centre from trusted DB records
      const intendedCentreId = payment.centreSubscription?.centreId || payment.user?.centreId;
      if (user!.role === "CENTRE_ADMIN") {
        if (!intendedCentreId || user!.centreId !== intendedCentreId) {
          return NextResponse.json(
            { success: false, error: "You are not authorized for this centre's payment" },
            { status: 403 }
          );
        }
      } else if (user!.role !== "SUPER_ADMIN") {
        return NextResponse.json(
          { success: false, error: "Only centre administrators can access centre payments" },
          { status: 403 }
        );
      }
    } else {
      // Individual student plan: caller must be payment owner or super admin
      if (user!.role !== "SUPER_ADMIN" && payment.userId !== user!.id) {
        return NextResponse.json(
          { success: false, error: "You are not authorized to access this payment" },
          { status: 403 }
        );
      }
    }

    return NextResponse.json({
      success: true,
      message: "Payment already verified",
      data: { planType: payment.planType },
    });
  }

  // Verify HMAC signature using constant-time comparison
  const isSignatureValid = verifyPaymentSignature(
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    keySecret
  );

  if (!isSignatureValid) {
    // SECURITY: Do NOT mark payment as FAILED! Return error without modifying payment status.
    // This prevents Denial of Service attacks where an attacker invalidates a victim's pending payment.
    return NextResponse.json(
      { success: false, error: "Invalid signature — payment verification failed" },
      { status: 400 }
    );
  }

  // Gateway API verification: status, captured, amount, currency, notes, ownership
  const validation = await verifyAndValidatePaymentDetails({
    payment,
    submittedPaymentId: razorpay_payment_id,
    submittedOrderId: razorpay_order_id,
    authenticatedUser: {
      id: user!.id,
      role: user!.role,
      centreId: user!.centreId ?? null,
    },
    keyId,
    keySecret,
  });

  if (!validation.valid) {
    console.error("[Razorpay Verify Error]", validation.logMessage);
    // SECURITY: Do NOT mutate payment status to FAILED on browser verification failure.
    // Preserves pending status so that legitimate retries or authoritative webhooks can succeed.
    return NextResponse.json(
      { success: false, error: validation.error },
      { status: validation.statusCode }
    );
  }

  const planType = payment.planType;
  try {
    const { claimed } = await fulfillPayment(
      payment.id,
      validation.orderOwner,
      { razorpayPaymentId: razorpay_payment_id, razorpaySignature: razorpay_signature }
    );
    if (!claimed) {
      return NextResponse.json({
        success: true,
        message: "Payment already verified",
        data: { planType },
      });
    }
  } catch (err) {
    console.error("[Payment Fulfillment Error]", err);
    return NextResponse.json(
      { success: false, error: "Could not activate your plan. Contact support." },
      { status: 500 }
    );
  }

  if (planType && isCentrePlanKey(planType)) {
    const centrePlan = CENTRE_PLANS[planType];
    return NextResponse.json({
      success: true,
      message: `${centrePlan?.label || planType} activated for your centre`,
      data: { planType, label: centrePlan?.label, daysGranted: centrePlan?.days, isCentrePlan: true },
    });
  }

  const plan = planType ? MODULE_PRICING[planType] : null;
  return NextResponse.json({
    success: true,
    message: `Access granted for ${plan?.label || planType}`,
    data: { planType, label: plan?.label, daysGranted: plan?.days, isCentrePlan: false },
  });
}
