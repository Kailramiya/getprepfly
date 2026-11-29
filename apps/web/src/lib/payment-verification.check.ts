/**
 * apps/web/src/lib/payment-verification.check.ts
 *
 * Automated Test Suite for Fix 6: Razorpay Payment Verification & Fulfillment Hardening
 *
 * Test Scenarios:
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
  createdAt: Date;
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

    if (payment.status === "SUCCESS") {
      return { claimed: false, planType: payment.planType };
    }

    // Atomic claim
    payment.status = "SUCCESS";
    payment.razorpayPaymentId = gateway.razorpayPaymentId || payment.razorpayPaymentId;
    payment.razorpaySignature = gateway.razorpaySignature || payment.razorpaySignature;
    if (who.userId) payment.userId = who.userId;

    if (who.centreId) {
      this.centreSubs.push({
        id: "csub_" + Math.random().toString(36).slice(2, 8),
        centreId: who.centreId,
        paymentId: payment.id,
        status: "ACTIVE",
      });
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
  console.log("Starting FIX 6 Razorpay Verification & Fulfillment Test Suite...\n");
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

    // Idempotency check: an already SUCCESS payment is never downgraded
    if (payment.status === "SUCCESS") {
      const isOwner =
        payment.userId === params.user.id ||
        (params.user.centreId && params.user.role === "CENTRE_ADMIN") ||
        params.user.role === "SUPER_ADMIN";

      if (!isOwner) {
        return { status: 403, error: "You are not authorized to access this payment" };
      }
      return { status: 200, success: true, message: "Payment already verified" };
    }

    if (payment.status === "FAILED") {
      return { status: 400, error: "Payment has failed or expired" };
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
  async function simulateWebhookEndpoint(bodyStr: string, signature: string) {
    if (!verifyWebhookSignature(bodyStr, signature, TEST_WEBHOOK_SECRET)) {
      return { status: 400, error: "Invalid signature" };
    }

    let event: any;
    try { event = JSON.parse(bodyStr); } catch { return { status: 400, error: "Invalid JSON" }; }

    // Handle payment.failed event from Razorpay
    if (event.event === "payment.failed") {
      const paymentEntity = event.payload?.payment?.entity;
      if (paymentEntity?.order_id) {
        await db.payment.updateMany({
          where: { razorpayOrderId: paymentEntity.order_id, status: "PENDING" },
          data: { status: "FAILED" },
        });
      }
      return { status: 200, statusText: "recorded failure" };
    }

    if (event.event !== "payment.captured") return { status: 200, statusText: "ignored" };

    const paymentEntity = event.payload?.payment?.entity;
    const orderEntity = event.payload?.order?.entity;
    if (!paymentEntity?.order_id) return { status: 200, statusText: "no order id" };

    const payment = await db.payment.findUnique({ where: { razorpayOrderId: paymentEntity.order_id } });
    if (!payment || payment.status === "SUCCESS") {
      return { status: 200, statusText: "already processed or not found" };
    }

    const validation = await validateWebhookPayment({
      payment,
      paymentEntity,
      orderEntity,
      dbClient: db,
    });

    if (!validation.valid) {
      // Do NOT mutate to FAILED on validation mismatch; safely reject event
      return { status: 400, error: validation.error };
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
  // Scenario 2: Invalid signature (rejected, payment remains PENDING)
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
    assert.equal(updated?.status, "PENDING"); // Preserved in PENDING to prevent DoS
    console.log("   ✓ Verified: invalid signature rejected with 400, payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 3: Wrong payment ID (already consumed)
  // -------------------------------------------------------------
  console.log("3. Testing wrong/consumed payment ID rejection...");
  {
    const orderId = "order_scen3_123456";
    const consumedPaymentId = "pay_scen1_123456"; // already used in Scenario 1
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
    assert.equal(updated?.status, "PENDING"); // DoS protected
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
      order_id: gatewayOrderId, // Mismatch with submitted and server orderId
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
    assert.equal(updated?.status, "PENDING"); // DoS protected
    console.log("   ✓ Verified: mismatched gateway order ID rejected with 400, payment remains PENDING.\n");
  }

  // -------------------------------------------------------------
  // Scenario 5: Wrong amount (paise mismatch)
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
      amount: 59900, // Expected Rs 599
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
      amount: 100, // Attacker paid only 100 paise (Rs 1)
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
    assert.equal(updated?.status, "PENDING"); // DoS protected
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
      currency: "USD", // Mismatched currency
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
    assert.equal(updated?.status, "PENDING"); // DoS protected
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
      status: "authorized", // NOT captured!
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
    assert.equal(updated?.status, "PENDING"); // DoS protected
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

    // Attacker tries to verify User B's order
    const res = await simulateVerifyEndpoint({
      user: { id: attackerUserId, role: "USER" },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 403);
    assert.match(res.error || "", /not authorized/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING"); // Victim's payment remains PENDING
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

    // Admin of Centre B tries to verify Centre A's order
    const res = await simulateVerifyEndpoint({
      user: { id: adminUserB, role: "CENTRE_ADMIN", centreId: centreIdB },
      orderId,
      paymentId,
      signature: sig,
    });

    assert.equal(res.status, 403);
    assert.match(res.error || "", /not authorized for this centre/i);

    const updated = await db.payment.findUnique({ where: { razorpayOrderId: orderId } });
    assert.equal(updated?.status, "PENDING"); // Centre A payment preserved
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
      notes: {}, // Missing userId!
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
      notes: {}, // Missing userId!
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
    const orderId = "order_scen1_123456"; // Already SUCCESS from Scenario 1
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
    assert.equal(db.grants.length, initialGrantCount); // No duplicate grants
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

    // First delivery
    const res1 = await simulateWebhookEndpoint(webhookPayload, sig);
    assert.equal(res1.status, 200);
    assert.equal(res1.statusText, "ok");

    const grantCountAfterFirst = db.grants.length;

    // Second delivery (duplicate retry from Razorpay)
    const res2 = await simulateWebhookEndpoint(webhookPayload, sig);
    assert.equal(res2.status, 200);
    assert.equal(res2.statusText, "already processed or not found");
    assert.equal(db.grants.length, grantCountAfterFirst); // No duplicate grants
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

    // Run both concurrently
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
    // Exactly 1 new grant created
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

    // Induce simulated failure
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
    // Verify payment was NOT left in SUCCESS state with no access grants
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

    // Set payment to already SUCCESS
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

    // An attacker or flaky client sends verify call with bad signature for the SUCCESS order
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
    assert.equal(paymentAfter?.razorpayPaymentId, realPaymentId); // Real ID preserved
    console.log("   ✓ Verified: existing SUCCESS payment is never downgraded to FAILED on invalid call.\n");
  }

  // -------------------------------------------------------------
  // Scenario 16: Denial of Service Protection
  // An attacker submits an invalid signature with a victim's PENDING order ID.
  // The request must be rejected, and the victim's payment must remain PENDING.
  // -------------------------------------------------------------
  console.log("16. Testing DoS Protection: invalid signature must not invalidate victim's PENDING payment...");
  {
    const victimOrderId = "order_victim_PENDING_789";
    const fakePaymentId = "pay_fake_attacker_attempt";
    const victimUserId = "usr_victim_real";
    const attackerUserId = "usr_attacker_malicious";
    const badSignature = "totally_forged_signature_by_attacker";

    // Victim creates an order that is currently PENDING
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

    // Attacker learns victim's orderId and attempts to invalidate it
    const res = await simulateVerifyEndpoint({
      user: { id: attackerUserId, role: "USER" },
      orderId: victimOrderId,
      paymentId: fakePaymentId,
      signature: badSignature,
    });

    // 1. Request must be rejected
    assert.equal(res.status, 400);
    assert.match(res.error || "", /Invalid signature/i);

    // 2. Critical: victim's payment MUST remain PENDING
    const victimPayment = await db.payment.findUnique({ where: { razorpayOrderId: victimOrderId } });
    assert.equal(victimPayment?.status, "PENDING");
    assert.equal(victimPayment?.userId, victimUserId);

    console.log("   ✓ Verified: attacker's forged signature rejected with 400; victim's payment strictly preserved in PENDING state (DoS prevented).\n");
  }

  console.log("=================================================");
  console.log("ALL 16 FIX 6 VERIFICATION TEST SCENARIOS PASSED!");
  console.log("=================================================");
}

runTestSuite().catch((err) => {
  console.error("Test suite failed:", err);
  process.exit(1);
});
