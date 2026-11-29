import { NextRequest, NextResponse } from "next/server";
import { db } from "@/lib/db";
import { fulfillPayment } from "@/lib/access";
import {
  verifyWebhookSignature,
  validateWebhookPayment,
} from "@/lib/razorpay-verification";

// POST /api/payments/webhook — Razorpay server-side webhook
// Handles payment.captured event to grant access even if client disconnects
export async function POST(req: NextRequest) {
  const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return NextResponse.json({ error: "Webhook secret not configured" }, { status: 500 });
  }

  const body = await req.text();
  const signature = req.headers.get("x-razorpay-signature") || "";

  // Verify webhook signature using constant-time comparison
  if (!verifyWebhookSignature(body, signature, webhookSecret)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  let event: any;
  try {
    event = JSON.parse(body);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  // Handle gateway-confirmed payment failure from Razorpay
  if (event.event === "payment.failed") {
    const paymentEntity = event.payload?.payment?.entity;
    if (paymentEntity?.order_id) {
      // Mark as FAILED only if currently PENDING (never downgrade an already SUCCESS payment)
      await db.payment.updateMany({
        where: { razorpayOrderId: paymentEntity.order_id, status: "PENDING" },
        data: { status: "FAILED" },
      });
    }
    return NextResponse.json({ status: "recorded failure" });
  }

  if (event.event !== "payment.captured") {
    return NextResponse.json({ status: "ignored" });
  }

  const paymentEntity = event.payload?.payment?.entity;
  const orderEntity = event.payload?.order?.entity;

  if (!paymentEntity || !paymentEntity.order_id) {
    return NextResponse.json({ status: "no order id" });
  }

  const payment = await db.payment.findUnique({
    where: { razorpayOrderId: paymentEntity.order_id },
  });

  if (!payment || payment.status === "SUCCESS") {
    return NextResponse.json({ status: "already processed or not found" });
  }

  // Validate payment entity, capture status, amount, currency, notes, and ownership
  const validation = await validateWebhookPayment({
    payment,
    paymentEntity,
    orderEntity,
  });

  if (!validation.valid) {
    console.error("[Razorpay Webhook Validation Error]", validation.logMessage);
    // Do NOT mutate payment status to FAILED on mismatch; reject the event safely
    return NextResponse.json({ error: validation.error }, { status: 400 });
  }

  try {
    await fulfillPayment(
      payment.id,
      validation.orderOwner,
      { razorpayPaymentId: paymentEntity.id }
    );
  } catch (err) {
    // Return 500 so Razorpay retries webhook delivery; fulfillPayment atomically rolls back.
    console.error("[Webhook Fulfillment Error]", err);
    return NextResponse.json({ error: "fulfilment failed" }, { status: 500 });
  }

  return NextResponse.json({ status: "ok" });
}
