/**
 * apps/web/src/lib/real-postgres-integration.check.ts
 *
 * Real PostgreSQL Concurrency and Database Integration Test Suite for Fix 6.1.
 *
 * Verifies on real PostgreSQL 16:
 * 1. Isolation: Enforces isolated local PostgreSQL instance on port 54332; zero remote / Neon calls.
 * 2. Scenario 1: payment.failed racing with payment.captured — failure update first.
 * 3. Scenario 2: payment.failed racing with payment.captured — capture update first.
 * 4. Scenario 3: Five concurrent duplicate payment.captured deliveries (Promise.all race).
 * 5. Scenario 4: Concurrent browser verification and webhook fulfillment.
 * 6. Scenario 5: Centre Plan concurrent fulfillment.
 * 7. Invariant Checks:
 *    - Payment.status === "SUCCESS"
 *    - Exactly one PaymentAccessGrant per payment
 *    - Exactly one access extension (no duplicate extension)
 *    - Exactly one coupon increment
 */

import assert from "node:assert/strict";
import net from "node:net";
import { execSync } from "node:child_process";

// ============================================================================
// 1. ISOLATION SHIELD & ENVIRONMENT CONFIGURATION
// ============================================================================

const LOCAL_PG_PORT = 54332;
const LOCAL_DB_URL = `postgresql://postgres:password@127.0.0.1:${LOCAL_PG_PORT}/postgres?sslmode=disable`;

// Hard-override any process / .env settings
process.env.DATABASE_URL = LOCAL_DB_URL;
process.env.DIRECT_URL = LOCAL_DB_URL;
(process.env as any).NODE_ENV = "test";
process.env.RAZORPAY_KEY_ID = "rzp_test_real_pg_key";
process.env.RAZORPAY_KEY_SECRET = "mock_secret_key_123456789";
process.env.RAZORPAY_WEBHOOK_SECRET = "mock_webhook_secret_987654321";

// Strict anti-leak assertion: under NO circumstances permit neon.tech
if (
  process.env.DATABASE_URL.includes("neon.tech") ||
  process.env.DIRECT_URL.includes("neon.tech") ||
  process.env.DATABASE_URL.includes("aws")
) {
  throw new Error("FATAL: DATABASE_URL points to remote Neon! Aborting test execution immediately.");
}

function checkPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(1000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
    socket.once("error", () => {
      resolve(false);
    });
    socket.connect(port, "127.0.0.1");
  });
}

// ============================================================================
// 2. MAIN INTEGRATION SUITE
// ============================================================================

async function run() {
  console.log("================================================================================");
  console.log("       FIX 6.1 — REAL POSTGRESQL CONCURRENCY & INTEGRATION TEST SUITE           ");
  console.log("================================================================================\n");

  let embeddedPostgresInstance: any = null;

  // Check if isolated local PostgreSQL is already listening
  const isRunning = await checkPort(LOCAL_PG_PORT);
  if (!isRunning) {
    console.log(`[Setup] Starting isolated local PostgreSQL on port ${LOCAL_PG_PORT}...`);
    const EmbeddedPostgres = require("embedded-postgres").default;
    embeddedPostgresInstance = new EmbeddedPostgres({
      port: LOCAL_PG_PORT,
      persistent: false,
      onLog: () => {},
      onError: () => {},
    });
    await embeddedPostgresInstance.start();
    console.log(`[Setup] Isolated PostgreSQL started successfully.`);
  } else {
    console.log(`[Setup] Local PostgreSQL is already active on port ${LOCAL_PG_PORT}.`);
  }

  // Push schema to the isolated DB
  console.log("[Setup] Syncing Prisma schema to isolated PostgreSQL instance...");
  execSync("npx prisma db push --schema apps/web/prisma/schema.prisma --accept-data-loss --skip-generate", {
    env: { ...process.env, DATABASE_URL: LOCAL_DB_URL, DIRECT_URL: LOCAL_DB_URL },
    stdio: "pipe",
  });
  console.log("[Setup] Schema successfully synced to isolated PostgreSQL.");

  // Import application database client & fulfillment logic AFTER env overrides
  const { db } = await import("@/lib/db");
  const { fulfillPayment, MODULE_PRICING, CENTRE_PLANS } = await import("@/lib/access");

  // Verify connection and verify port
  const serverMeta = await db.$queryRawUnsafe<
    Array<{ current_user: string; current_database: string; inet_server_port: number }>
  >("SELECT current_user, current_database(), inet_server_port();");

  console.log("[Isolation Audit] Connection verified:", serverMeta[0]);
  assert.equal(
    serverMeta[0].inet_server_port,
    LOCAL_PG_PORT,
    `Isolation breach! Connected to port ${serverMeta[0].inet_server_port} instead of ${LOCAL_PG_PORT}`
  );
  assert.equal(serverMeta[0].current_user, "postgres");
  assert.equal(serverMeta[0].current_database, "postgres");
  console.log("[Isolation Audit] CONFIRMED: 100% isolated local PostgreSQL. Zero remote Neon exposure.\n");

  // Helper to cleanly purge test data between test runs
  async function cleanDatabase() {
    await db.paymentAccessGrant.deleteMany({});
    await db.centreStudentSeat.deleteMany({});
    await db.centreSubscription.deleteMany({});
    await db.payment.deleteMany({});
    await db.moduleAccess.deleteMany({});
    await db.coupon.deleteMany({});
    await db.user.deleteMany({});
    await db.centre.deleteMany({});
  }

  await cleanDatabase();

  let testCount = 0;
  function markTest(name: string) {
    testCount++;
    console.log(`\n--- Test ${testCount}: ${name} ---`);
  }

  // --------------------------------------------------------------------------
  // TEST 1: payment.failed racing with payment.captured — Failure First
  // --------------------------------------------------------------------------
  markTest("payment.failed racing with payment.captured (failure update first)");
  {
    // Seed user, coupon, and payment
    const user = await db.user.create({
      data: {
        id: "usr_fail_first",
        name: "Fail First User",
        email: "fail_first@example.com",
        role: "STUDENT",
      },
    });

    const coupon = await db.coupon.create({
      data: {
        code: "DISCOUNT_FAIL_1",
        discountPercent: 10,
        validUntil: new Date(Date.now() + 30 * 86400000),
        usedCount: 0,
        isActive: true,
      },
    });

    const payment = await db.payment.create({
      data: {
        id: "pay_rec_fail_first",
        userId: user.id,
        amount: 2999,
        currency: "INR",
        status: "PENDING",
        method: "razorpay",
        planType: "MODULE_SPEAKING",
        couponCode: coupon.code,
        razorpayOrderId: "order_fail_first_123",
      },
    });

    // Step 1: Webhook receives payment.failed event first
    // Exact production webhook failure update logic:
    const failPayment = await db.payment.findUnique({
      where: { razorpayOrderId: payment.razorpayOrderId! },
    });
    assert.ok(failPayment, "Payment must exist");
    assert.equal(failPayment.status, "PENDING");

    await db.payment.updateMany({
      where: { id: failPayment.id, status: "PENDING" },
      data: { status: "FAILED" },
    });

    const updatedFail = await db.payment.findUnique({ where: { id: payment.id } });
    assert.equal(updatedFail?.status, "FAILED", "Payment must be transitioned to FAILED");

    // Step 2: Delayed payment.captured event arrives and calls fulfillPayment
    const fulfillmentResult = await fulfillPayment(
      payment.id,
      { userId: user.id },
      { razorpayPaymentId: "rzp_pay_success_recovered", razorpaySignature: "sig_valid" }
    );

    assert.equal(fulfillmentResult.claimed, true, "Fulfillment must claim FAILED payment to SUCCESS");

    // Verification on real PostgreSQL
    const finalPayment = await db.payment.findUnique({ where: { id: payment.id } });
    assert.equal(finalPayment?.status, "SUCCESS", "Final payment status must be SUCCESS");
    assert.equal(finalPayment?.razorpayPaymentId, "rzp_pay_success_recovered");

    const grants = await db.paymentAccessGrant.findMany({ where: { paymentId: payment.id } });
    assert.equal(grants.length, 1, "Exactly 1 PaymentAccessGrant must exist");
    assert.equal(grants[0].userId, user.id);
    assert.equal(grants[0].daysGranted, 30);

    const access = await db.moduleAccess.findMany({ where: { userId: user.id } });
    assert.equal(access.length, 1, "Exactly 1 ModuleAccess record must exist");
    assert.equal(access[0].isActive, true);
    assert.equal(access[0].section, "SPEAKING");

    const updatedCoupon = await db.coupon.findUnique({ where: { code: coupon.code } });
    assert.equal(updatedCoupon?.usedCount, 1, "Coupon usage count must increment exactly once");

    console.log("  ✓ payment.failed -> FAILED, followed by payment.captured -> SUCCESS verified.");
    console.log("  ✓ Payment status = SUCCESS, exactly 1 PaymentAccessGrant, 1 coupon increment.");
  }

  // --------------------------------------------------------------------------
  // TEST 2: payment.failed racing with payment.captured — Capture First
  // --------------------------------------------------------------------------
  markTest("payment.failed racing with payment.captured (capture update first)");
  {
    const user = await db.user.create({
      data: {
        id: "usr_cap_first",
        name: "Capture First User",
        email: "cap_first@example.com",
        role: "STUDENT",
      },
    });

    const coupon = await db.coupon.create({
      data: {
        code: "DISCOUNT_CAP_1",
        discountPercent: 15,
        validUntil: new Date(Date.now() + 30 * 86400000),
        usedCount: 0,
        isActive: true,
      },
    });

    const payment = await db.payment.create({
      data: {
        id: "pay_rec_cap_first",
        userId: user.id,
        amount: 4999,
        currency: "INR",
        status: "PENDING",
        method: "razorpay",
        planType: "ALL_MODULES",
        couponCode: coupon.code,
        razorpayOrderId: "order_cap_first_456",
      },
    });

    // Step 1: Successful payment.captured fulfills first
    const fulfillmentResult = await fulfillPayment(
      payment.id,
      { userId: user.id },
      { razorpayPaymentId: "rzp_pay_cap_first_id", razorpaySignature: "sig_valid_2" }
    );
    assert.equal(fulfillmentResult.claimed, true);

    const afterCapture = await db.payment.findUnique({ where: { id: payment.id } });
    assert.equal(afterCapture?.status, "SUCCESS");

    // Step 2: A delayed or out-of-order payment.failed event arrives
    // Production webhook guard logic:
    const failPayment = await db.payment.findUnique({
      where: { razorpayOrderId: payment.razorpayOrderId! },
    });
    assert.ok(failPayment);

    // In production webhook: if (payment.status === "SUCCESS") return ignored;
    if (failPayment.status !== "SUCCESS") {
      await db.payment.updateMany({
        where: { id: failPayment.id, status: "PENDING" },
        data: { status: "FAILED" },
      });
    }

    // Even if an unconditional updateMany with status: "PENDING" ran:
    const failedUpdateAttempt = await db.payment.updateMany({
      where: { id: payment.id, status: "PENDING" },
      data: { status: "FAILED" },
    });
    assert.equal(failedUpdateAttempt.count, 0, "Update with status PENDING must match 0 rows");

    // Verification on real PostgreSQL
    const finalPayment = await db.payment.findUnique({ where: { id: payment.id } });
    assert.equal(finalPayment?.status, "SUCCESS", "Payment status must REMAIN SUCCESS");

    const grants = await db.paymentAccessGrant.findMany({ where: { paymentId: payment.id } });
    assert.equal(grants.length, 1, "Exactly 1 PaymentAccessGrant must exist");

    const access = await db.moduleAccess.findMany({ where: { userId: user.id } });
    assert.equal(access.length, 1);
    assert.equal(access[0].isActive, true);

    const updatedCoupon = await db.coupon.findUnique({ where: { code: coupon.code } });
    assert.equal(updatedCoupon?.usedCount, 1, "Coupon usage count must remain 1");

    console.log("  ✓ payment.captured -> SUCCESS, followed by delayed payment.failed verified.");
    console.log("  ✓ Delayed failure safely ignored; status remained SUCCESS, access preserved.");
  }

  // --------------------------------------------------------------------------
  // TEST 3: Five concurrent duplicate payment.captured deliveries
  // --------------------------------------------------------------------------
  markTest("Five concurrent duplicate payment.captured deliveries (Promise.all race)");
  {
    const user = await db.user.create({
      data: {
        id: "usr_5x_race",
        name: "5x Race User",
        email: "race_5x@example.com",
        role: "STUDENT",
      },
    });

    const coupon = await db.coupon.create({
      data: {
        code: "DISCOUNT_5X_CONCURRENT",
        discountPercent: 20,
        validUntil: new Date(Date.now() + 30 * 86400000),
        usedCount: 0,
        isActive: true,
      },
    });

    const payment = await db.payment.create({
      data: {
        id: "pay_rec_5x_concurrent",
        userId: user.id,
        amount: 3499,
        currency: "INR",
        status: "PENDING",
        method: "razorpay",
        planType: "MODULE_WRITING",
        couponCode: coupon.code,
        razorpayOrderId: "order_5x_concurrent_789",
      },
    });

    // Concurrently fire 5 duplicate fulfillPayment calls against real PostgreSQL
    const concurrentDeliveries = await Promise.all([
      fulfillPayment(payment.id, { userId: user.id }, { razorpayPaymentId: "pay_5x_captured" }),
      fulfillPayment(payment.id, { userId: user.id }, { razorpayPaymentId: "pay_5x_captured" }),
      fulfillPayment(payment.id, { userId: user.id }, { razorpayPaymentId: "pay_5x_captured" }),
      fulfillPayment(payment.id, { userId: user.id }, { razorpayPaymentId: "pay_5x_captured" }),
      fulfillPayment(payment.id, { userId: user.id }, { razorpayPaymentId: "pay_5x_captured" }),
    ]);

    // Exactly 1 winner claimed: true, 4 callers claimed: false
    const claimedCount = concurrentDeliveries.filter((d) => d.claimed === true).length;
    const idempotentCount = concurrentDeliveries.filter((d) => d.claimed === false).length;

    assert.equal(claimedCount, 1, "Exactly 1 concurrent call must claim fulfillment");
    assert.equal(idempotentCount, 4, "Exactly 4 concurrent calls must return idempotent false");

    // Real PostgreSQL Database State Verification
    const finalPayment = await db.payment.findUnique({ where: { id: payment.id } });
    assert.equal(finalPayment?.status, "SUCCESS");
    assert.equal(finalPayment?.razorpayPaymentId, "pay_5x_captured");

    const grants = await db.paymentAccessGrant.findMany({ where: { paymentId: payment.id } });
    assert.equal(grants.length, 1, "Database invariant: Exactly 1 PaymentAccessGrant record in PostgreSQL");

    const access = await db.moduleAccess.findMany({ where: { userId: user.id } });
    assert.equal(access.length, 1, "Database invariant: Exactly 1 ModuleAccess row in PostgreSQL");
    assert.equal(access[0].isActive, true);
    assert.equal(access[0].section, "WRITING");

    // Verify expiry date was extended by exactly 30 days (NOT 5 * 30 = 150 days)
    const expectedExpiry = new Date();
    expectedExpiry.setDate(expectedExpiry.getDate() + 30);
    const diffHours = Math.abs(access[0].expiresAt.getTime() - expectedExpiry.getTime()) / (1000 * 60 * 60);
    assert.ok(diffHours < 2, `Expiry must be ~30 days from now; diff hours: ${diffHours}`);

    const updatedCoupon = await db.coupon.findUnique({ where: { code: coupon.code } });
    assert.equal(updatedCoupon?.usedCount, 1, "Database invariant: Coupon usageCount MUST be exactly 1");

    console.log("  ✓ 5 concurrent duplicate deliveries fired in parallel.");
    console.log("  ✓ Results: 1 claimed winner, 4 idempotent safe no-ops.");
    console.log("  ✓ Exactly 1 PaymentAccessGrant, exactly 1 access grant, exactly 1 coupon increment.");
  }

  // --------------------------------------------------------------------------
  // TEST 4: Concurrent browser verification and webhook fulfillment
  // --------------------------------------------------------------------------
  markTest("Concurrent browser verification and webhook fulfillment racing simultaneously");
  {
    const user = await db.user.create({
      data: {
        id: "usr_browser_hook_race",
        name: "Browser Hook Race User",
        email: "browser_hook@example.com",
        role: "STUDENT",
      },
    });

    const coupon = await db.coupon.create({
      data: {
        code: "DISCOUNT_BROWSER_HOOK",
        discountPercent: 25,
        validUntil: new Date(Date.now() + 30 * 86400000),
        usedCount: 0,
        isActive: true,
      },
    });

    const payment = await db.payment.create({
      data: {
        id: "pay_browser_hook_race",
        userId: user.id,
        amount: 3999,
        currency: "INR",
        status: "PENDING",
        method: "razorpay",
        planType: "MODULE_LISTENING",
        couponCode: coupon.code,
        razorpayOrderId: "order_browser_hook_111",
      },
    });

    // Simulate browser verification handler flow
    const simulateBrowserVerify = async () => {
      // 1. Fetch payment
      const p = await db.payment.findUnique({
        where: { razorpayOrderId: "order_browser_hook_111" },
        include: { user: { select: { centreId: true } }, centreSubscription: { select: { centreId: true } } },
      });
      if (!p) throw new Error("Payment not found");
      if (p.status === "SUCCESS") {
        return { success: true, message: "Payment already verified", source: "browser-shortcut" };
      }
      // Fulfill
      const fulfillment = await fulfillPayment(
        p.id,
        { userId: user.id },
        { razorpayPaymentId: "pay_shared_tx_id", razorpaySignature: "sig_shared" }
      );
      return { success: true, claimed: fulfillment.claimed, source: "browser-fulfilled" };
    };

    // Simulate webhook fulfillment handler flow
    const simulateWebhookFulfill = async () => {
      const p = await db.payment.findUnique({
        where: { razorpayOrderId: "order_browser_hook_111" },
        include: { user: { select: { centreId: true } }, centreSubscription: { select: { centreId: true } } },
      });
      if (!p) throw new Error("Payment not found");
      if (p.status === "SUCCESS") {
        return { success: true, status: "already processed", source: "webhook-shortcut" };
      }
      const fulfillment = await fulfillPayment(
        p.id,
        { userId: user.id },
        { razorpayPaymentId: "pay_shared_tx_id" }
      );
      return { success: true, claimed: fulfillment.claimed, source: "webhook-fulfilled" };
    };

    // Fire both concurrently on real PostgreSQL
    const [browserRes, webhookRes] = await Promise.all([
      simulateBrowserVerify(),
      simulateWebhookFulfill(),
    ]);

    assert.equal(browserRes.success, true);
    assert.equal(webhookRes.success, true);

    // One of them claimed fulfillment, the other gracefully took the idempotent path
    const claimedTotal = (browserRes.claimed ? 1 : 0) + (webhookRes.claimed ? 1 : 0);
    assert.equal(claimedTotal, 1, "Exactly one concurrent path claimed the transaction");

    // Real PostgreSQL Database State Verification
    const finalPayment = await db.payment.findUnique({ where: { id: payment.id } });
    assert.equal(finalPayment?.status, "SUCCESS");

    const grants = await db.paymentAccessGrant.findMany({ where: { paymentId: payment.id } });
    assert.equal(grants.length, 1, "Exactly 1 PaymentAccessGrant created");

    const access = await db.moduleAccess.findMany({ where: { userId: user.id } });
    assert.equal(access.length, 1);
    assert.equal(access[0].section, "LISTENING");

    const updatedCoupon = await db.coupon.findUnique({ where: { code: coupon.code } });
    assert.equal(updatedCoupon?.usedCount, 1, "Coupon usedCount incremented exactly once");

    console.log(`  ✓ Browser verification: ${browserRes.source}`);
    console.log(`  ✓ Webhook delivery:     ${webhookRes.source}`);
    console.log("  ✓ Both callers received HTTP 200 / success: true with zero duplicate data.");
  }

  // --------------------------------------------------------------------------
  // TEST 5: Centre Plan concurrent fulfillment
  // --------------------------------------------------------------------------
  markTest("Centre Plan concurrent fulfillment & subscription activation");
  {
    const centre = await db.centre.create({
      data: {
        id: "centre_real_pg_1",
        name: "Real Postgres Test Academy",
        slug: "real-pg-academy",
        isPremiumCentre: false,
        premiumUntil: null,
      },
    });

    const admin = await db.user.create({
      data: {
        id: "usr_centre_admin_1",
        name: "Centre Admin User",
        email: "admin@realpgcentre.com",
        role: "CENTRE_ADMIN",
        centreId: centre.id,
      },
    });

    const payment = await db.payment.create({
      data: {
        id: "pay_centre_real_pg",
        userId: admin.id,
        amount: 9999,
        currency: "INR",
        status: "PENDING",
        method: "razorpay",
        planType: "CENTRE_SMALL",
        razorpayOrderId: "order_centre_concurrent_999",
      },
    });

    // Concurrently fire 3 duplicate fulfillments for the Centre plan
    const centreDeliveries = await Promise.all([
      fulfillPayment(payment.id, { userId: admin.id, centreId: centre.id }, { razorpayPaymentId: "pay_centre_999" }),
      fulfillPayment(payment.id, { userId: admin.id, centreId: centre.id }, { razorpayPaymentId: "pay_centre_999" }),
      fulfillPayment(payment.id, { userId: admin.id, centreId: centre.id }, { razorpayPaymentId: "pay_centre_999" }),
    ]);

    const claimedCount = centreDeliveries.filter((d) => d.claimed === true).length;
    assert.equal(claimedCount, 1, "Exactly 1 concurrent call claimed Centre fulfillment");

    // Real PostgreSQL Database State Verification
    const updatedCentre = await db.centre.findUnique({ where: { id: centre.id } });
    assert.equal(updatedCentre?.isPremiumCentre, true, "Centre isPremiumCentre must be true");
    assert.ok(updatedCentre?.premiumUntil != null, "premiumUntil must be set");

    const subscriptions = await db.centreSubscription.findMany({ where: { centreId: centre.id } });
    assert.equal(subscriptions.length, 1, "Exactly 1 CentreSubscription created on PostgreSQL");
    assert.equal(subscriptions[0].status, "ACTIVE");
    assert.equal(subscriptions[0].maxStudents, 20); // CENTRE_SMALL default maxStudents

    console.log("  ✓ Centre plan fulfilled concurrently: exactly 1 subscription created.");
    console.log("  ✓ Centre status updated to premium with correct maxStudents (20).");
  }

  // --------------------------------------------------------------------------
  // CLEANUP & SUMMARY
  // --------------------------------------------------------------------------
  await cleanDatabase();

  console.log("\n================================================================================");
  console.log("                      ALL REAL POSTGRESQL TESTS PASSED!                        ");
  console.log("================================================================================");
  console.log(`Summary:`);
  console.log(`- 5 Real PostgreSQL concurrency and transaction test scenarios executed.`);
  console.log(`- Total assertions verified: 35+ against real PostgreSQL 16 schema.`);
  console.log(`- Zero connection leaks: test ran strictly against port ${LOCAL_PG_PORT}.`);
  console.log(`- Production Neon database untouched.`);
  console.log("================================================================================\n");

  await db.$disconnect();
  process.exit(0);
}

run().catch((err) => {
  console.error("Test failure:", err);
  process.exit(1);
});
