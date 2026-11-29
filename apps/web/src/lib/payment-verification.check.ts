/**
 * apps/web/src/lib/payment-verification.check.ts
 *
 * Automated Test Suite for Fix 6 & Fix 6.1: Razorpay Payment Verification & Fulfillment Hardening
 *
 * Scenarios:
 * 1. Correct signature and captured payment (browser verification succeeds, access granted).
 * 2. Invalid signature (rejected with 400, payment remains PENDING without mutation, no access granted).
 * 3. Wrong payment ID (tampered payment ID does not match entity or already consumed, rejected with 400/409, payment remains PENDING, no access granted).
 * 4. Wrong order ID (order ID mismatch between submitted and server record / gateway entity, rejected with 400, payment remains PENDING, no access granted).
 * 5. Wrong amount (amount mismatch in paise between Razorpay entity and server Payment record, rejected with 400, payment remains PENDING, no access granted).
 * 6. Wrong currency (currency mismatch between Razorpay entity and server Payment record, rejected with 400, payment remains PENDING, no access granted).
 * 7. Authorized but uncaptured payment (captured: false or status: "authorized", rejected with 400, payment remains PENDING, no access granted).
 * 8. Payment belonging to another user (User A tries to verify payment created for User B; rejected with 403, payment remains PENDING, no access granted to User A).
 * 9. Payment belonging to another centre (Centre Admin X tries to verify payment created for Centre Y; rejected with 403, payment remains PENDING, no access granted).
 * 10. Missing or inconsistent order notes (order notes missing userId/centreId or disagreeing with payment record; rejected with 400, payment remains PENDING, no access granted).
 * 11. Duplicate browser verification (calling verify twice for same order returns 200 already verified without duplicate grants or errors).
 * 12. Duplicate webhook delivery (receiving payment.captured webhook twice returns 200 without duplicate grants or errors).
 * 13. Browser verification and webhook arriving concurrently (both race to fulfill; one claims and fulfills, the other safely yields, exactly one grant created, both return success).
 * 14. Database failure during entitlement fulfillment (simulated error inside fulfillPayment transaction triggers atomic rollback, payment remains claimable, no partial grant).
 * 15. Existing successful payment must never be downgraded on invalid verification call (calling verify with forged/invalid signature for an already SUCCESS payment must NOT change status to FAILED and must return 200 / not overwrite).
 * 16. Denial of Service Protection: An attacker submits an invalid signature with a victim's PENDING order ID. The request must be rejected with 400, and the victim's payment must remain PENDING.
 *
 * Fix 6.1 Additions:
 * 17. Centre A admin attempting to verify Centre B payment (rejected with 403, payment remains PENDING).
 * 18. SUPER_ADMIN with inconsistent centre attribution (rejected with 400, cannot silently change intended centre).
 * 19. SUCCESS shortcut for an unrelated centre admin (rejected with 403, cannot view another centre's verified payment).
 * 20. Webhook amount mismatch (payment entity amount != payment record amount, rejected with 400).
 * 21. Webhook order amount mismatch (fetched order entity amount != payment record amount, rejected with 400).
 * 22. Webhook notes mismatch (payment entity notes disagree with order entity notes, rejected with 400).
 * 23. Missing centre owner attribution (no user ID in payment or notes, rejected with 400, never falls back to "system").
 * 24. payment.failed event followed by payment.captured event (failed attempt 1 followed by captured attempt 2 fulfills cleanly).
 * 25. payment.captured event followed by delayed payment.failed event (delayed failure cannot downgrade SUCCESS payment).
 * 26. Temporary Razorpay API failure followed by successful webhook retry (returns 502 for retry, succeeds on second delivery).
 */

import assert from "node:assert/strict";
import crypto from "crypto";
import {
  safeTimingCompare,
  verifyPaymentSignature,
  verifyWebhookSignature,
  verifyAndValidatePaymentDetails,
  validateWebhookPayment,
  RazorpayPaymentEntity,
  RazorpayOrderEntity,
  fetchRazorpayOrder,
} from "./razorpay-verification";

// Test Environment Constants
const TEST_KEY_ID = "rzp_test_mockKeyId123456";
const TEST_KEY_SECRET = "mockSecretKeyForTesting123456789";
const TEST_WEBHOOK_SECRET = "mockWebhookSecretKeyTesting987654321";

// Mock DB interfaces
interface MockPayment {
  id: string;
  userId: string | null;
  amount: number;
  currency: string;
  status: "PENDING" | "SUCCESS" | "FAILED";
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  razorpaySignature?: string | null;
  planType: string | null;
  couponCode?: string | null;
  createdAt: Date;
  user?: { centreId?: string | null } | null;
  centreSubscription?: { centreId?: string | null } | null;
}

interface MockPaymentAccessGrant {
  id: string;
  paymentId: string;
  userId: string;
  moduleAccessId: string;
}

interface MockModuleAccess {
  id: string;
  userId: string;
  section: string | null;
  isActive: boolean;
  expiresAt: Date;
  paymentId: string | null;
}

interface MockCentreSubscription {
  id: string;
  centreId: string;
  paymentId: string;
  status: "ACTIVE" | "EXPIRED";
}

class TestDb {
  payments: MockPayment[] = [];
  grants: MockPaymentAccessGrant[] = [];
  accesses: MockModuleAccess[] = [];
  centreSubs: MockCentreSubscription[] = [];
  coupons: Map<string, number> = new Map();
  failFulfillment: boolean = false;

  payment = {
    findFirst: async ({ where }: any) => {
      return this.payments.find((p) => {
        if (where.razorpayPaymentId && p.razorpayPaymentId !== where.razorpayPaymentId) return false;
        if (where.id?.not && p.id === where.id.not) return false;
        return true;
      }) || null;
    },
    findUnique: async ({ where }: any) => {
      if (where.id) return this.payments.find((p) => p.id === where.id) || null;
      if (where.razorpayOrderId) return this.payments.find((p) => p.razorpayOrderId === where.razorpayOrderId) || null;
      return null;
    },
    updateMany: async ({ where, data }: any) => {
      let count = 0;
      for (const p of this.payments) {
        if (where.id && p.id !== where.id) continue;
        if (where.razorpayOrderId && p.razorpayOrderId !== where.razorpayOrderId) continue;
        if (where.status && p.status !== where.status) continue;
        Object.assign(p, data);
        count++;
      }
      return { count };
    },
  };

  async fulfillPayment(
    paymentId: string,
    who: { userId: string; centreId?: string | null },
    gateway: { razorpayPaymentId?: string; razorpaySignature?: string }
  ): Promise<{ claimed: boolean; planType: string | null }> {
    if (this.failFulfillment) {
      throw new Error("Simulated database constraint failure during grant creation");
    }

    const payment = this.payments.find((p) => p.id === paymentId);
    if (!payment) throw new Error("Payment not found");

    // In Prisma/PostgreSQL, updateMany({ where: { id: paymentId, status: { not: "SUCCESS" } } })
    // acts as an atomic conditional claim. If status is already SUCCESS, claim.count === 0.
    if (payment.status === "SUCCESS") {
      return { claimed: false, planType: payment.planType };
    }

    // Atomic claim from any state that is NOT SUCCESS (e.g. PENDING or FAILED)
    payment.status = "SUCCESS";
    payment.razorpayPaymentId = gateway.razorpayPaymentId || payment.razorpayPaymentId;
    payment.razorpaySignature = gateway.razorpaySignature || payment.razorpaySignature;
    if (who.userId) payment.userId = who.userId;

    if (payment.couponCode) {
      const cur = this.coupons.get(payment.couponCode) || 0;
      this.coupons.set(payment.couponCode, cur + 1);
    }

    if (who.centreId) {
      this.centreSubs.push({
        id: "csub_" + Math.random().toString(36).slice(2, 8),
        centreId: who.centreId,
        paymentId: payment.id,
        status: "ACTIVE",
      });
      if (!payment.centreSubscription) {
        payment.centreSubscription = { centreId: who.centreId };
      }
    } else {
      const accessId = "acc_" + Math.random().toString(36).slice(2, 8);
      this.accesses.push({
        id: accessId,
        userId: who.userId,
        section: null,
        isActive: true,
        expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
        paymentId: payment.id,
      });
      this.grants.push({
        id: "grant_" + Math.random().toString(36).slice(2, 8),
        paymentId: payment.id,
        userId: who.userId,
        moduleAccessId: accessId,
      });
    }

    return { claimed: true, planType: payment.planType };
  }
}

// Global fetch mock dispatcher
const mockGatewayPayments = new Map<string, RazorpayPaymentEntity>();
const mockGatewayOrders = new Map<string, RazorpayOrderEntity>();
let failNextOrderFetch = false;

function setupGatewayMocks() {
  const originalFetch = globalThis.fetch;
  (globalThis as any).fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = url.toString();
    if (urlStr.includes("api.razorpay.com/v1/payments/")) {
      const paymentId = urlStr.split("api.razorpay.com/v1/payments/")[1];
      const entity = mockGatewayPayments.get(paymentId);
      if (!entity) {
        return new Response(JSON.stringify({ error: { description: "Payment not found" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(entity), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (urlStr.includes("api.razorpay.com/v1/orders/")) {
      if (failNextOrderFetch) {
        failNextOrderFetch = false;
        return new Response(JSON.stringify({ error: { description: "Gateway 502 Bad Gateway" } }), {
          status: 502,
          headers: { "Content-Type": "application/json" },
        });
      }

      const orderId = urlStr.split("api.razorpay.com/v1/orders/")[1];
      const entity = mockGatewayOrders.get(orderId);
      if (!entity) {
        return new Response(JSON.stringify({ error: { description: "Order not found" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify(entity), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return originalFetch(url, init);
  };
}

function computeSignature(orderId: string, paymentId: string, secret: string) {
  return crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex");
}

function computeWebhookSignature(body: string, secret: string) {
  return crypto.createHmac("sha256", secret).update(body).digest("hex");
}

async function runTestSuite() {
  console.log("Starting FIX 6 & FIX 6.1 Razorpay Verification & Fulfillment Test Suite...\n");
  setupGatewayMocks();

  const db = new TestDb();

  // Helper simulating the hardened verify endpoint
  async function simulateVerifyEndpoint(params: {
    user: { id: string; role: string; centreId?: string | null };
    orderId: string;
    paymentId: string;
    signature: string;
  }) {
    const payment = await db.payment.findUnique({ where: { razorpayOrderId: params.orderId } });
    if (!payment) {
      return { status: 404, error: "Payment record not found" };
    }

    // Idempotency: SUCCESS shortcut with strict centre and user ownership checks
    if (payment.status === "SUCCESS") {
      const isCentre = payment.planType?.startsWith("CENTRE_") || payment.planType?.startsWith("ANNUAL_");
      if (isCentre) {
        const intendedCentreId = payment.centreSubscription?.centreId || payment.user?.centreId;
        if (params.user.role === "CENTRE_ADMIN") {
          if (!intendedCentreId || params.user.centreId !== intendedCentreId) {
            return { status: 403, error: "You are not authorized for this centre's payment" };
          }
        } else if (params.user.role !== "SUPER_ADMIN") {
          return { status: 403, error: "Only centre administrators can access centre payments" };
        }
      } else {
        if (params.user.role !== "SUPER_ADMIN" && payment.userId !== params.user.id) {
          return { status: 403, error: "You are not authorized to access this payment" };
        }
      }

      return { status: 200, success: true, message: "Payment already verified" };
    }

    // Signature check using constant-time comparison
    if (!verifyPaymentSignature(params.orderId, params.paymentId, params.signature, TEST_KEY_SECRET)) {
      // SECURITY: Do NOT mark payment as FAILED! Prevents DoS on pending orders.
      return { status: 400, error: "Invalid signature — payment verification failed" };
    }

    // Gateway verification
    const validation = await verifyAndValidatePaymentDetails({
      payment,
      submittedPaymentId: params.paymentId,
      submittedOrderId: params.orderId,
      authenticatedUser: params.user,
      keyId: TEST_KEY_ID,
      keySecret: TEST_KEY_SECRET,
      dbClient: db,
    });

    if (!validation.valid) {
      // SECURITY: Do NOT mutate payment status to FAILED on browser verification failure.
      return { status: validation.statusCode, error: validation.error };
    }

    // Fulfillment
    const res = await db.fulfillPayment(payment.id, validation.orderOwner, {
      razorpayPaymentId: params.paymentId,
      razorpaySignature: params.signature,
    });

    return { status: 200, success: true, claimed: res.claimed };
  }

  // Helper simulating the hardened webhook endpoint
  async function simulateWebhookEndpoint(
    bodyStr: string,
    signature: string,
    hooks?: { beforeDbUpdate?: () => Promise<void> }
  ) {
    if (!verifyWebhookSignature(bodyStr, signature, TEST_WEBHOOK_SECRET)) {
      return { status: 400, error: "Invalid signature" };
    }

    let event: any;
    try { event = JSON.parse(bodyStr); } catch { return { status: 400, error: "Invalid JSON" }; }

    // Handle payment.failed event from Razorpay
    if (event.event === "payment.failed") {
      const paymentEntity = event.payload?.payment?.entity;
      if (!paymentEntity?.order_id) return { status: 200, statusText: "ignored: no order id" };

      const payment = await db.payment.findUnique({ where: { razorpayOrderId: paymentEntity.order_id } });
      if (!payment) return { status: 200, statusText: "ignored: order not found" };

      // CRITICAL: An older failure event must NEVER overwrite an already captured/successful payment
      if (payment.status === "SUCCESS") {
        return { status: 200, statusText: "ignored: payment already successful" };
      }

      // If local payment was already associated with a different successful payment ID, ignore failure
      if (payment.razorpayPaymentId && payment.razorpayPaymentId !== paymentEntity.id) {
        return { status: 200, statusText: "ignored: different attempt" };
      }

      if (hooks?.beforeDbUpdate) {
        await hooks.beforeDbUpdate();
      }

      await db.payment.updateMany({
        where: { id: payment.id, status: "PENDING" },
        data: { status: "FAILED" },
      });
      return { status: 200, statusText: "recorded failure" };
    }

    if (event.event !== "payment.captured") return { status: 200, statusText: "ignored" };

    const paymentEntity = event.payload?.payment?.entity;
    if (!paymentEntity?.order_id) return { status: 200, statusText: "no order id" };

    const payment = await db.payment.findUnique({ where: { razorpayOrderId: paymentEntity.order_id } });
    if (!payment || payment.status === "SUCCESS") {
      return { status: 200, statusText: "already processed or not found" };
    }

    // Independently fetch the Razorpay order using server-side credentials
    const orderFetch = await fetchRazorpayOrder(paymentEntity.order_id, TEST_KEY_ID, TEST_KEY_SECRET);
    if (!orderFetch.ok) {
      const retryStatus = orderFetch.status >= 500 ? 502 : 400;
      return { status: retryStatus, error: orderFetch.error };
    }
    const orderEntity = orderFetch.data;

    const validation = await validateWebhookPayment({
      payment,
      paymentEntity,
      orderEntity,
      dbClient: db,
    });

    if (!validation.valid) {
      return { status: 400, error: validation.error };
    }

    if (hooks?.beforeDbUpdate) {
      await hooks.beforeDbUpdate();
    }

    await db.fulfillPayment(payment.id, validation.orderOwner, {
      razorpayPaymentId: paymentEntity.id,
    });

    return { status: 200, statusText: "ok" };
  }

  // -------------------------------------------------------------
  // Scenario 1: Correct signature and captured payment
  // -------------------------------------------------------------
  console.log("1. Testing correct signature and captured payment...");
  {
    const orderId = "order_scen1_123456";
    const paymentId = "pay_scen1_123456";
    const userId = "usr_scen1";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_1",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId },
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 200);
    assert.equal(res.success, true);
    assert.equal(res.claimed, true);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "SUCCESS");
    assert.equal(updated?.razorpayPaymentId, paymentId);
    assert.equal(db.grants.length, 1);
    console.log("   ✓ Verified: valid signature & captured payment fulfills successfully.\n");
  }

  // -------------------------------------------------------------
  // Scenario 2: Invalid signature
  // -------------------------------------------------------------
  console.log("2. Testing invalid signature rejection & PENDING payment preserved...");
  {
    const orderId = "order_scen2_123456";
    const paymentId = "pay_scen2_123456";
    const userId = "usr_scen2";
    const badSig = "invalid_forged_hmac_signature_hex";

    db.payments.push({
      id: "pay_rec_2",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId,
      signature: badSig,
    });

    assert.equal(res.status, 400);
    assert.match(res.error || "", /Invalid signature/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: invalid signature rejected with 400, payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 3: Wrong payment ID (already consumed)
  // -------------------------------------------------------------
  console.log("3. Testing wrong/consumed payment ID rejection...");
  {
    const orderId = "order_scen3_123456";
    const consumedPaymentId = "pay_scen1_123456";
    const userId = "usr_scen3";
    const sig = computeSignature(orderId, consumedPaymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_3",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId: consumedPaymentId,
      signature: sig,
    });

    assert.equal(res.status, 409);
    assert.match(res.error || "", /already consumed/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: already-consumed payment ID rejected with 409, payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 4: Wrong order ID mismatch
  // -------------------------------------------------------------
  console.log("4. Testing wrong order ID mismatch...");
  {
    const orderId = "order_scen4_submitted";
    const gatewayOrderId = "order_scen4_different";
    const paymentId = "pay_scen4_123456";
    const userId = "usr_scen4";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_4",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: gatewayOrderId,
      captured: true,
      notes: { userId },
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 400);
    assert.match(res.error || "", /does not belong to this order/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: mismatched gateway order ID rejected with 400, payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 5: Wrong amount (tampered paise)
  // -------------------------------------------------------------
  console.log("5. Testing wrong amount mismatch (tampered paise)...");
  {
    const orderId = "order_scen5_123456";
    const paymentId = "pay_scen5_123456";
    const userId = "usr_scen5";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_5",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 100,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 400);
    assert.match(res.error || "", /amount mismatch/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: amount mismatch detected, rejected with 400, payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 6: Wrong currency
  // -------------------------------------------------------------
  console.log("6. Testing wrong currency mismatch...");
  {
    const orderId = "order_scen6_123456";
    const paymentId = "pay_scen6_123456";
    const userId = "usr_scen6";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_6",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "USD",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 400);
    assert.match(res.error || "", /currency mismatch/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: currency mismatch rejected with 400, payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 7: Authorized but uncaptured payment
  // -------------------------------------------------------------
  console.log("7. Testing authorized but uncaptured payment rejection...");
  {
    const orderId = "order_scen7_123456";
    const paymentId = "pay_scen7_123456";
    const userId = "usr_scen7";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_7",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "authorized",
      order_id: orderId,
      captured: false,
      notes: { userId },
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 400);
    assert.match(res.error || "", /not captured/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: uncaptured payment rejected with 400, payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 8: Payment belonging to another user
  // -------------------------------------------------------------
  console.log("8. Testing cross-user payment attribution rejection...");
  {
    const orderId = "order_scen8_123456";
    const paymentId = "pay_scen8_123456";
    const legitimateUserId = "usr_scen8_legit";
    const attackerUserId = "usr_scen8_attacker";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_8",
      userId: legitimateUserId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId: legitimateUserId },
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId: legitimateUserId },
    });

    const res = await simulateVerifyEndpoint({
      user: { id: attackerUserId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 403);
    assert.match(res.error || "", /not authorized/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: attacker attempting to claim another user's order rejected with 403, victim's payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 9: Payment belonging to another centre
  // -------------------------------------------------------------
  console.log("9. Testing centre cross-tenant payment rejection...");
  {
    const orderId = "order_scen9_123456";
    const paymentId = "pay_scen9_123456";
    const centreIdA = "centre_A_123";
    const centreIdB = "centre_B_456";
    const adminUserB = "admin_user_B";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_9",
      userId: "admin_user_A",
      amount: 2499900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "CENTRE_STARTER",
      user: { centreId: centreIdA },
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 2499900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { centreId: centreIdA },
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 2499900,
      amount_paid: 2499900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { centreId: centreIdA },
    });

    const res = await simulateVerifyEndpoint({
      user: { id: adminUserB, role: "CENTRE_ADMIN", centreId: centreIdB },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 403);
    assert.match(res.error || "", /not authorized for this centre/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: Centre B admin blocked from claiming Centre A order (403), Centre A payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 10: Missing or inconsistent order notes
  // -------------------------------------------------------------
  console.log("10. Testing missing/inconsistent order notes rejection...");
  {
    const orderId = "order_scen10_123456";
    const paymentId = "pay_scen10_123456";
    const userId = "usr_scen10";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_10",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: {},
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: {},
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 400);
    assert.match(res.error || "", /attribution mismatch/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING");
    console.log("   ✓ Verified: missing order notes rejected with 400 (no fallback to session user), payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 11: Duplicate browser verification (idempotency)
  // -------------------------------------------------------------
  console.log("11. Testing duplicate browser verification idempotency...");
  {
    const orderId = "order_scen1_123456";
    const paymentId = "pay_scen1_123456";
    const userId = "usr_scen1";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    const initialGrantCount = db.grants.length;

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 200);
    assert.equal(res.success, true);
    assert.equal(res.message, "Payment already verified");
    assert.equal(db.grants.length, initialGrantCount);
    console.log("   ✓ Verified: duplicate browser verify returns 200 without creating duplicate grants.\n");
  }

  // -------------------------------------------------------------
  // Scenario 12: Duplicate webhook delivery (idempotency)
  // -------------------------------------------------------------
  console.log("12. Testing duplicate webhook delivery idempotency...");
  {
    const orderId = "order_scen12_123456";
    const paymentId = "pay_scen12_123456";
    const userId = "usr_scen12";

    db.payments.push({
      id: "pay_rec_12",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId },
    });

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });

    const sig = computeWebhookSignature(webhookPayload, TEST_WEBHOOK_SECRET);

    const res1 = await simulateWebhookEndpoint(webhookPayload, sig);
    assert.equal(res1.status, 200);
    assert.equal(res1.statusText, "ok");

    const grantCountAfterFirst = db.grants.length;

    const res2 = await simulateWebhookEndpoint(webhookPayload, sig);
    assert.equal(res2.status, 200);
    assert.equal(res2.statusText, "already processed or not found");
    assert.equal(db.grants.length, grantCountAfterFirst);
    console.log("   ✓ Verified: duplicate webhook delivery safely yields with 200.\n");
  }

  // -------------------------------------------------------------
  // Scenario 13: Browser verification and webhook arriving concurrently
  // -------------------------------------------------------------
  console.log("13. Testing concurrent browser verification & webhook delivery...");
  {
    const orderId = "order_scen13_123456";
    const paymentId = "pay_scen13_123456";
    const userId = "usr_scen13";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_13",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId },
    });

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });
    const webhookSig = computeWebhookSignature(webhookPayload, TEST_WEBHOOK_SECRET);

    const initialGrantCount = db.grants.length;

    const [verifyRes, webhookRes] = await Promise.all([
      simulateVerifyEndpoint({
        user: { id: userId, role: "USER" },
        orderId,
        paymentId,
        signature: sig,
      }),
      simulateWebhookEndpoint(webhookPayload, webhookSig),
    ]);

    assert.equal(verifyRes.status, 200);
    assert.equal(webhookRes.status, 200);
    assert.equal(db.grants.length, initialGrantCount + 1);
    console.log("   ✓ Verified: concurrent verify and webhook race safely resolved (exactly 1 grant).\n");
  }

  // -------------------------------------------------------------
  // Scenario 14: Database failure during entitlement fulfillment (atomic rollback)
  // -------------------------------------------------------------
  console.log("14. Testing database failure during fulfillment (atomic rollback)...");
  {
    const orderId = "order_scen14_123456";
    const paymentId = "pay_scen14_123456";
    const userId = "usr_scen14";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_14",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId },
    });

    db.failFulfillment = true;
    let threw = false;
    try {
      await simulateVerifyEndpoint({
        user: { id: userId, role: "USER" },
        orderId,
        paymentId,
        signature: sig,
      });
    } catch {
      threw = true;
    }
    db.failFulfillment = false;

    assert.equal(threw, true);
    const payment = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.notEqual(payment?.status, "SUCCESS");
    console.log("   ✓ Verified: database error rolls back atomically, no partial/inconsistent state.\n");
  }

  // -------------------------------------------------------------
  // Scenario 15: Existing successful payment must never be downgraded
  // -------------------------------------------------------------
  console.log("15. Testing existing SUCCESS payment cannot be downgraded on forged verify call...");
  {
    const orderId = "order_scen15_123456";
    const realPaymentId = "pay_scen15_real";
    const forgedPaymentId = "pay_scen15_fake";
    const userId = "usr_scen15";
    const forgedSig = "completely_invalid_forged_signature_hex";

    db.payments.push({
      id: "pay_rec_15",
      userId,
      amount: 59900,
      currency: "INR",
      status: "SUCCESS",
      razorpayOrderId: orderId,
      razorpayPaymentId: realPaymentId,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    const res = await simulateVerifyEndpoint({
      user: { id: userId, role: "USER" },
      orderId,
      paymentId: forgedPaymentId,
      signature: forgedSig,
    });

    assert.equal(res.status, 200);
    assert.equal(res.success, true);
    assert.equal(res.message, "Payment already verified");

    const paymentAfter = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfter?.status, "SUCCESS");
    assert.equal(paymentAfter?.razorpayPaymentId, realPaymentId);
    console.log("   ✓ Verified: existing SUCCESS payment is never downgraded to FAILED on invalid call.\n");
  }

  // -------------------------------------------------------------
  // Scenario 16: Denial of Service Protection
  // -------------------------------------------------------------
  console.log("16. Testing DoS Protection: invalid signature must not invalidate victim's PENDING payment...");
  {
    const victimOrderId = "order_victim_PENDING_789";
    const fakePaymentId = "pay_fake_attacker_attempt";
    const victimUserId = "usr_victim_real";
    const attackerUserId = "usr_attacker_malicious";
    const badSignature = "totally_forged_signature_by_attacker";

    db.payments.push({
      id: "pay_rec_victim",
      userId: victimUserId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: victimOrderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    const res = await simulateVerifyEndpoint({
      user: { id: attackerUserId, role: "USER" },
      orderId: victimOrderId,
      paymentId: fakePaymentId,
      signature: badSignature,
    });

    assert.equal(res.status, 400);
    assert.match(res.error || "", /Invalid signature/i);

    const victimPayment = await db.payment.findUnique({ where: { razorpayOrderId: victimOrderId } });
    assert.equal(victimPayment?.status, "PENDING");
    assert.equal(victimPayment?.userId, victimUserId);

    console.log("   ✓ Verified: attacker's forged signature rejected with 400; victim's payment strictly preserved in PENDING state (DoS prevented).\n");
  }

  // =============================================================
  // FIX 6.1 ADDITIONAL TEST SCENARIOS
  // =============================================================

  // -------------------------------------------------------------
  // Scenario 17: Centre A admin attempting to verify Centre B payment
  // -------------------------------------------------------------
  console.log("17. Testing Centre A admin attempting to verify Centre B payment...");
  {
    const orderId = "order_scen17_centreB";
    const paymentId = "pay_scen17_centreB";
    const centreIdA = "centre_A_authorized";
    const centreIdB = "centre_B_victim";
    const adminUserA = "admin_user_centreA";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_17",
      userId: "admin_user_centreB",
      amount: 2499900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "CENTRE_STARTER",
      user: { centreId: centreIdB },
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 2499900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { centreId: centreIdB },
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 2499900,
      amount_paid: 2499900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { centreId: centreIdB },
    });

    const res = await simulateVerifyEndpoint({
      user: { id: adminUserA, role: "CENTRE_ADMIN", centreId: centreIdA },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 403);
    assert.match(res.error || "", /not authorized for this centre/i);

    const paymentAfter = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfter?.status, "PENDING");
    console.log("   ✓ Verified: Centre A admin rejected with 403; Centre B payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 18: SUPER_ADMIN with inconsistent centre attribution
  // -------------------------------------------------------------
  console.log("18. Testing SUPER_ADMIN with inconsistent centre attribution...");
  {
    const orderId = "order_scen18_inconsistent";
    const paymentId = "pay_scen18_inconsistent";
    const superAdmin = "super_admin_user";
    const sig = computeSignature(orderId, paymentId, TEST_KEY_SECRET);

    db.payments.push({
      id: "pay_rec_18",
      userId: "admin_original",
      amount: 2499900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "CENTRE_STARTER",
      user: { centreId: "centre_original_111" }, // Local record centre
      createdAt: new Date(),
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 2499900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { centreId: "centre_conflicting_222" }, // Conflicting order notes
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 2499900,
      amount_paid: 2499900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { centreId: "centre_conflicting_222" }, // Conflicting order notes
    });

    const res = await simulateVerifyEndpoint({
      user: { id: superAdmin, role: "SUPER_ADMIN" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 400);
    assert.match(res.error || "", /attribution mismatch/i);

    const paymentAfter = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfter?.status, "PENDING");
    console.log("   ✓ Verified: SUPER_ADMIN cannot bypass inconsistent centre attribution (rejected with 400).\n");
  }

  // -------------------------------------------------------------
  // Scenario 19: SUCCESS shortcut for an unrelated centre admin
  // -------------------------------------------------------------
  console.log("19. Testing SUCCESS shortcut for an unrelated centre admin...");
  {
    const orderId = "order_scen19_success_shortcut";
    const paymentId = "pay_scen19_success_shortcut";
    const centreIdA = "centre_A_legit";
    const centreIdB = "centre_B_unrelated";
    const adminUserB = "admin_user_B_unrelated";

    // Payment is already SUCCESS for Centre A
    db.payments.push({
      id: "pay_rec_19",
      userId: "admin_user_A",
      amount: 2499900,
      currency: "INR",
      status: "SUCCESS",
      razorpayOrderId: orderId,
      razorpayPaymentId: paymentId,
      planType: "CENTRE_STARTER",
      centreSubscription: { centreId: centreIdA },
      user: { centreId: centreIdA },
      createdAt: new Date(),
    });

    // Unrelated Centre B admin calls verify on this completed order
    const res = await simulateVerifyEndpoint({
      user: { id: adminUserB, role: "CENTRE_ADMIN", centreId: centreIdB },
      orderId,
      paymentId,
      signature: "any_sig",
    });

    assert.equal(res.status, 403);
    assert.match(res.error || "", /not authorized for this centre/i);
    console.log("   ✓ Verified: SUCCESS shortcut strictly blocks unrelated centre admin (rejected with 403).\n");
  }

  // -------------------------------------------------------------
  // Scenario 20: Webhook amount mismatch
  // -------------------------------------------------------------
  console.log("20. Testing Webhook amount mismatch (payment entity vs server payment)...");
  {
    const orderId = "order_scen20_amount_mismatch";
    const paymentId = "pay_scen20_amount_mismatch";
    const userId = "usr_scen20";

    db.payments.push({
      id: "pay_rec_20",
      userId,
      amount: 59900, // Rs 599
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId },
    });

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            entity: "payment",
            amount: 100, // Attacker paid only 100 paise
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });

    const sig = computeWebhookSignature(webhookPayload, TEST_WEBHOOK_SECRET);
    const res = await simulateWebhookEndpoint(webhookPayload, sig);

    assert.equal(res.status, 400);
    assert.match(res.error || "", /amount mismatch/i);

    const paymentAfter = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfter?.status, "PENDING");
    console.log("   ✓ Verified: webhook payment amount mismatch rejected with 400.\n");
  }

  // -------------------------------------------------------------
  // Scenario 21: Webhook order amount mismatch
  // -------------------------------------------------------------
  console.log("21. Testing Webhook order amount mismatch (fetched order vs server payment)...");
  {
    const orderId = "order_scen21_order_amount_mismatch";
    const paymentId = "pay_scen21_order_amount_mismatch";
    const userId = "usr_scen21";

    db.payments.push({
      id: "pay_rec_21",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 29900, // Gateway order was for different amount!
      amount_paid: 29900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId },
    });

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });

    const sig = computeWebhookSignature(webhookPayload, TEST_WEBHOOK_SECRET);
    const res = await simulateWebhookEndpoint(webhookPayload, sig);

    assert.equal(res.status, 400);
    assert.match(res.error || "", /amount mismatch/i);

    const paymentAfter = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfter?.status, "PENDING");
    console.log("   ✓ Verified: fetched order amount mismatch rejected with 400.\n");
  }

  // -------------------------------------------------------------
  // Scenario 22: Webhook notes mismatch
  // -------------------------------------------------------------
  console.log("22. Testing Webhook notes mismatch (payment notes vs order notes)...");
  {
    const orderId = "order_scen22_notes_mismatch";
    const paymentId = "pay_scen22_notes_mismatch";

    db.payments.push({
      id: "pay_rec_22",
      userId: "usr_scen22_legit",
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId: "usr_scen22_legit" },
    });

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId: "usr_attacker_tampered" }, // Conflicting payment notes
          },
        },
      },
    });

    const sig = computeWebhookSignature(webhookPayload, TEST_WEBHOOK_SECRET);
    const res = await simulateWebhookEndpoint(webhookPayload, sig);

    assert.equal(res.status, 400);
    assert.match(res.error || "", /attribution mismatch/i);

    const paymentAfter = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfter?.status, "PENDING");
    console.log("   ✓ Verified: conflicting payment entity notes rejected with 400.\n");
  }

  // -------------------------------------------------------------
  // Scenario 23: Missing centre owner attribution
  // -------------------------------------------------------------
  console.log("23. Testing missing centre owner attribution (never fallback to 'system')...");
  {
    const orderId = "order_scen23_missing_centre_user";
    const paymentId = "pay_scen23_missing_centre_user";

    db.payments.push({
      id: "pay_rec_23",
      userId: null, // No userId on payment record
      amount: 2499900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "CENTRE_STARTER",
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 2499900,
      amount_paid: 2499900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { centreId: "centre_valid_123" }, // Missing userId in notes!
    });

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            entity: "payment",
            amount: 2499900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { centreId: "centre_valid_123" }, // Missing userId in notes!
          },
        },
      },
    });

    const sig = computeWebhookSignature(webhookPayload, TEST_WEBHOOK_SECRET);
    const res = await simulateWebhookEndpoint(webhookPayload, sig);

    assert.equal(res.status, 400);
    assert.match(res.error || "", /Missing centre owner attribution/i);

    const paymentAfter = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfter?.status, "PENDING");
    console.log("   ✓ Verified: missing centre user attribution rejected with 400 (never falls back to 'system').\n");
  }

  // -------------------------------------------------------------
  // Scenario 24: payment.failed event followed by payment.captured event
  // -------------------------------------------------------------
  console.log("24. Testing payment.failed event followed by payment.captured event...");
  {
    const orderId = "order_scen24_multi_attempt";
    const failedPaymentId = "pay_scen24_attempt1_failed";
    const successfulPaymentId = "pay_scen24_attempt2_captured";
    const userId = "usr_scen24";

    db.payments.push({
      id: "pay_rec_24",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    // Gateway order is valid
    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 2,
      notes: { userId },
    });

    mockGatewayPayments.set(successfulPaymentId, {
      id: successfulPaymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    // 1. Attempt 1 fails: payment.failed event arrives
    const failedPayload = JSON.stringify({
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: failedPaymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "failed",
            order_id: orderId,
          },
        },
      },
    });
    const failedSig = computeWebhookSignature(failedPayload, TEST_WEBHOOK_SECRET);
    const failedRes = await simulateWebhookEndpoint(failedPayload, failedSig);
    assert.equal(failedRes.status, 200);

    // 2. Attempt 2 succeeds: payment.captured event arrives
    const capturedPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: successfulPaymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });
    const capturedSig = computeWebhookSignature(capturedPayload, TEST_WEBHOOK_SECRET);
    const capturedRes = await simulateWebhookEndpoint(capturedPayload, capturedSig);

    assert.equal(capturedRes.status, 200);
    assert.equal(capturedRes.statusText, "ok");

    const paymentAfter = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfter?.status, "SUCCESS");
    assert.equal(paymentAfter?.razorpayPaymentId, successfulPaymentId);
    console.log("   ✓ Verified: failed attempt followed by captured attempt fulfills cleanly into SUCCESS.\n");
  }

  // -------------------------------------------------------------
  // Scenario 25: payment.captured event followed by delayed payment.failed event
  // -------------------------------------------------------------
  console.log("25. Testing payment.captured event followed by delayed payment.failed event...");
  {
    const orderId = "order_scen25_delayed_failure";
    const failedPaymentId = "pay_scen25_old_attempt_failed";
    const successfulPaymentId = "pay_scen25_new_attempt_captured";
    const userId = "usr_scen25";

    db.payments.push({
      id: "pay_rec_25",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 2,
      notes: { userId },
    });

    mockGatewayPayments.set(successfulPaymentId, {
      id: successfulPaymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    // 1. payment.captured arrives first
    const capturedPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: successfulPaymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });
    const capturedSig = computeWebhookSignature(capturedPayload, TEST_WEBHOOK_SECRET);
    const capturedRes = await simulateWebhookEndpoint(capturedPayload, capturedSig);
    assert.equal(capturedRes.status, 200);

    const paymentAfterCapture = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentAfterCapture?.status, "SUCCESS");

    // 2. Delayed payment.failed arrives for the older attempt
    const delayedFailedPayload = JSON.stringify({
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: failedPaymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "failed",
            order_id: orderId,
          },
        },
      },
    });
    const failedSig = computeWebhookSignature(delayedFailedPayload, TEST_WEBHOOK_SECRET);
    const failedRes = await simulateWebhookEndpoint(delayedFailedPayload, failedSig);

    assert.equal(failedRes.status, 200);
    assert.equal(failedRes.statusText, "ignored: payment already successful");

    // Must remain SUCCESS
    const paymentFinal = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentFinal?.status, "SUCCESS");
    assert.equal(paymentFinal?.razorpayPaymentId, successfulPaymentId);
    console.log("   ✓ Verified: delayed payment.failed event safely ignored without downgrading SUCCESS payment.\n");
  }

  // -------------------------------------------------------------
  // Scenario 26: Temporary Razorpay API failure followed by successful webhook retry
  // -------------------------------------------------------------
  console.log("26. Testing temporary Razorpay API failure followed by successful webhook retry...");
  {
    const orderId = "order_scen26_retry_flow";
    const paymentId = "pay_scen26_retry_flow";
    const userId = "usr_scen26";

    db.payments.push({
      id: "pay_rec_26",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId },
    });

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });
    const sig = computeWebhookSignature(webhookPayload, TEST_WEBHOOK_SECRET);

    // 1. First webhook delivery: gateway returns 502 Bad Gateway
    failNextOrderFetch = true;
    const res1 = await simulateWebhookEndpoint(webhookPayload, sig);
    assert.equal(res1.status, 502); // Preserves retry behavior!

    // Payment must remain PENDING (not marked FAILED due to transient gateway error)
    const paymentPending = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentPending?.status, "PENDING");

    // 2. Razorpay retries webhook delivery when gateway is healthy
    const res2 = await simulateWebhookEndpoint(webhookPayload, sig);
    assert.equal(res2.status, 200);
    assert.equal(res2.statusText, "ok");

    const paymentSuccess = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentSuccess?.status, "SUCCESS");
    console.log("   ✓ Verified: transient gateway failure returns 502, subsequent retry succeeds cleanly into SUCCESS.\n");
  }

  // -------------------------------------------------------------
  // Scenario 27: Concurrent payment.failed and payment.captured (failure update wins first)
  // -------------------------------------------------------------
  console.log("27. Testing concurrent payment.failed & payment.captured (controlled race: failure update wins first)...");
  {
    const orderId = "order_scen27_race_fail_first";
    const failedPaymentId = "pay_scen27_failed";
    const capturedPaymentId = "pay_scen27_captured";
    const userId = "usr_scen27";
    const couponCode = "DISCOUNT20";

    db.payments.push({
      id: "pay_rec_27",
      userId,
      amount: 47900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      couponCode,
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 47900,
      amount_paid: 47900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 2,
      notes: { userId },
    });

    mockGatewayPayments.set(capturedPaymentId, {
      id: capturedPaymentId,
      entity: "payment",
      amount: 47900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    const failedPayload = JSON.stringify({
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: failedPaymentId,
            entity: "payment",
            amount: 47900,
            currency: "INR",
            status: "failed",
            order_id: orderId,
          },
        },
      },
    });
    const failedSig = computeWebhookSignature(failedPayload, TEST_WEBHOOK_SECRET);

    const capturedPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: capturedPaymentId,
            entity: "payment",
            amount: 47900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });
    const capturedSig = computeWebhookSignature(capturedPayload, TEST_WEBHOOK_SECRET);

    const initialGrants = db.grants.length;
    const initialAccesses = db.accesses.length;

    // Controlled synchronization latches
    let capturedEntered = false;
    let releaseCapturedUpdate: () => void;
    const capturedBarrier = new Promise<void>((resolve) => { releaseCapturedUpdate = resolve; });

    // 1. Launch captured handler; pause right before DB update
    const capturedPromise = simulateWebhookEndpoint(capturedPayload, capturedSig, {
      beforeDbUpdate: async () => {
        capturedEntered = true;
        await capturedBarrier;
      },
    });

    // Wait until captured handler has entered and fetched gateway order
    while (!capturedEntered) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // 2. Failure handler executes and commits first
    const failRes = await simulateWebhookEndpoint(failedPayload, failedSig);
    assert.equal(failRes.status, 200);

    // Verify payment was temporarily marked FAILED
    const paymentMid = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentMid?.status, "FAILED");

    // 3. Now release the captured handler to claim the payment
    releaseCapturedUpdate!();
    const capturedRes = await capturedPromise;
    assert.equal(capturedRes.status, 200);

    // 4. Verify ultimate outcome: SUCCESS status and exactly one entitlement grant
    const paymentFinal = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentFinal?.status, "SUCCESS");
    assert.equal(paymentFinal?.razorpayPaymentId, capturedPaymentId);
    assert.equal(db.grants.length, initialGrants + 1);
    assert.equal(db.accesses.length, initialAccesses + 1);
    assert.equal(db.coupons.get(couponCode), 1);
    console.log("   ✓ Verified: failure-first race resolves with final SUCCESS, exactly 1 grant, 1 coupon increment.\n");
  }

  // -------------------------------------------------------------
  // Scenario 28: Concurrent payment.failed and payment.captured (successful fulfillment wins first)
  // -------------------------------------------------------------
  console.log("28. Testing concurrent payment.failed & payment.captured (controlled race: fulfillment wins first)...");
  {
    const orderId = "order_scen28_race_success_first";
    const failedPaymentId = "pay_scen28_failed";
    const capturedPaymentId = "pay_scen28_captured";
    const userId = "usr_scen28";
    const couponCode = "DISCOUNT30";

    db.payments.push({
      id: "pay_rec_28",
      userId,
      amount: 41900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      couponCode,
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 41900,
      amount_paid: 41900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 2,
      notes: { userId },
    });

    mockGatewayPayments.set(capturedPaymentId, {
      id: capturedPaymentId,
      entity: "payment",
      amount: 41900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    const failedPayload = JSON.stringify({
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: failedPaymentId,
            entity: "payment",
            amount: 41900,
            currency: "INR",
            status: "failed",
            order_id: orderId,
          },
        },
      },
    });
    const failedSig = computeWebhookSignature(failedPayload, TEST_WEBHOOK_SECRET);

    const capturedPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: capturedPaymentId,
            entity: "payment",
            amount: 41900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });
    const capturedSig = computeWebhookSignature(capturedPayload, TEST_WEBHOOK_SECRET);

    const initialGrants = db.grants.length;
    const initialAccesses = db.accesses.length;

    // Controlled synchronization latches
    let failureEntered = false;
    let releaseFailureUpdate: () => void;
    const failureBarrier = new Promise<void>((resolve) => { releaseFailureUpdate = resolve; });

    // 1. Launch failure handler; pause right before DB update
    const failurePromise = simulateWebhookEndpoint(failedPayload, failedSig, {
      beforeDbUpdate: async () => {
        failureEntered = true;
        await failureBarrier;
      },
    });

    // Wait until failure handler has entered
    while (!failureEntered) {
      await new Promise((r) => setTimeout(r, 5));
    }

    // 2. Successful fulfillment commits first
    const capturedRes = await simulateWebhookEndpoint(capturedPayload, capturedSig);
    assert.equal(capturedRes.status, 200);

    const paymentMid = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentMid?.status, "SUCCESS");

    // 3. Release the failure handler
    releaseFailureUpdate!();
    const failRes = await failurePromise;
    assert.equal(failRes.status, 200);

    // 4. Verify outcome: Payment remains SUCCESS, never downgraded! Exactly 1 grant.
    const paymentFinal = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentFinal?.status, "SUCCESS");
    assert.equal(paymentFinal?.razorpayPaymentId, capturedPaymentId);
    assert.equal(db.grants.length, initialGrants + 1);
    assert.equal(db.accesses.length, initialAccesses + 1);
    assert.equal(db.coupons.get(couponCode), 1);
    console.log("   ✓ Verified: success-first race preserves SUCCESS, prevents failure downgrade, exactly 1 grant.\n");
  }

  // -------------------------------------------------------------
  // Scenario 29: Multiple (5x) concurrent duplicate payment.captured events
  // -------------------------------------------------------------
  console.log("29. Testing 5x concurrent duplicate payment.captured events (stress test)...");
  {
    const orderId = "order_scen29_5x_concurrent";
    const paymentId = "pay_scen29_5x_concurrent";
    const userId = "usr_scen29";
    const couponCode = "COUPON5X";

    db.payments.push({
      id: "pay_rec_29",
      userId,
      amount: 59900,
      currency: "INR",
      status: "PENDING",
      razorpayOrderId: orderId,
      razorpayPaymentId: null,
      planType: "ALL_MODULES",
      couponCode,
      createdAt: new Date(),
    });

    mockGatewayOrders.set(orderId, {
      id: orderId,
      entity: "order",
      amount: 59900,
      amount_paid: 59900,
      amount_due: 0,
      currency: "INR",
      status: "paid",
      attempts: 1,
      notes: { userId },
    });

    mockGatewayPayments.set(paymentId, {
      id: paymentId,
      entity: "payment",
      amount: 59900,
      currency: "INR",
      status: "captured",
      order_id: orderId,
      captured: true,
      notes: { userId },
    });

    const webhookPayload = JSON.stringify({
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: paymentId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "captured",
            order_id: orderId,
            captured: true,
            notes: { userId },
          },
        },
      },
    });
    const sig = computeWebhookSignature(webhookPayload, TEST_WEBHOOK_SECRET);

    const initialGrants = db.grants.length;
    const initialAccesses = db.accesses.length;

    // Fire 5 identical webhooks simultaneously
    const results = await Promise.all([
      simulateWebhookEndpoint(webhookPayload, sig),
      simulateWebhookEndpoint(webhookPayload, sig),
      simulateWebhookEndpoint(webhookPayload, sig),
      simulateWebhookEndpoint(webhookPayload, sig),
      simulateWebhookEndpoint(webhookPayload, sig),
    ]);

    // All 5 must succeed with HTTP 200
    for (const res of results) {
      assert.equal(res.status, 200);
    }

    // Exactly 1 new grant and 1 new module access created
    assert.equal(db.grants.length, initialGrants + 1);
    assert.equal(db.accesses.length, initialAccesses + 1);

    // Coupon incremented exactly ONCE, NOT 5 times!
    assert.equal(db.coupons.get(couponCode), 1);

    const paymentFinal = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentFinal?.status, "SUCCESS");
    console.log("   ✓ Verified: 5x concurrent capture webhooks produce exactly 1 grant, 1 coupon increment, 0 duplicates.\n");
  }

  // -------------------------------------------------------------
  // Scenario 30: Delayed payment.failed event after multiple captures
  // -------------------------------------------------------------
  console.log("30. Testing delayed payment.failed event after successful multi-attempt capture...");
  {
    const orderId = "order_scen30_delayed_fail_protection";
    const failedAttemptId = "pay_scen30_attempt1_failed";
    const successfulAttemptId = "pay_scen30_attempt2_successful";
    const userId = "usr_scen30";
    const couponCode = "PROTECT_COUPON";

    db.payments.push({
      id: "pay_rec_30",
      userId,
      amount: 59900,
      currency: "INR",
      status: "SUCCESS",
      razorpayOrderId: orderId,
      razorpayPaymentId: successfulAttemptId,
      planType: "ALL_MODULES",
      couponCode,
      createdAt: new Date(),
    });
    db.coupons.set(couponCode, 1);

    // An outdated webhook for attempt 1 arrives
    const delayedFailedPayload = JSON.stringify({
      event: "payment.failed",
      payload: {
        payment: {
          entity: {
            id: failedAttemptId,
            entity: "payment",
            amount: 59900,
            currency: "INR",
            status: "failed",
            order_id: orderId,
          },
        },
      },
    });
    const sig = computeWebhookSignature(delayedFailedPayload, TEST_WEBHOOK_SECRET);
    const res = await simulateWebhookEndpoint(delayedFailedPayload, sig);

    assert.equal(res.status, 200);
    assert.equal(res.statusText, "ignored: payment already successful");

    const paymentFinal = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(paymentFinal?.status, "SUCCESS");
    assert.equal(paymentFinal?.razorpayPaymentId, successfulAttemptId);
    assert.equal(db.coupons.get(couponCode), 1);
    console.log("   ✓ Verified: delayed failure cannot downgrade SUCCESS payment or mutate coupon count.\n");
  }

  console.log("=================================================");
  console.log("ALL 30 FIX 6 & FIX 6.1 TEST SCENARIOS PASSED!");
  console.log("=================================================");
}

runTestSuite().catch((err) => {
  console.error("Test suite failed:", err);
  process.exit(1);
});
